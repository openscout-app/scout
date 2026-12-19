import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execute = promisify(execFile);

// Only fixed, non-sensitive messages from the policy checks reach doctor.
export class CodexPolicyMismatch extends Error {}

export type CodexProbe = {
  codexExecutable: string;
  currentDirectory: string;
  env?: Record<string, string | undefined>;
};

// Never include stderr, config, tool arguments or prompt contents in diagnostics.
// Codex may print credentials from an MCP transport even on successful reads.
async function readCodexProbe(probe: CodexProbe, args: string[]): Promise<string> {
  try {
    const { stdout } = await execute(probe.codexExecutable, args, {
      cwd: probe.currentDirectory, env: probe.env ?? process.env,
      timeout: 8_000, killSignal: "SIGKILL", maxBuffer: 4 * 1024 * 1024, encoding: "utf8",
    });
    return stdout;
  } catch {
    throw new Error("Codex inspection failed. Check the selected CLI version and configuration.");
  }
}

export async function readCodexJson(probe: CodexProbe, args: string[]): Promise<unknown> {
  const output = await readCodexProbe(probe, args);
  try { return JSON.parse(output); }
  catch { throw new Error("Codex returned invalid inspection data."); }
}

// The legacy flag still covers older clients. The model can select v2 even
// when both feature flags are false, and forced v2 overrides agents.enabled.
const restrictedCodexArgs = [
  "-c", "agents.enabled=false",
  ...["multi_agent", "multi_agent_v2", "plugins", "apps", "remote_plugin"]
    .flatMap(feature => ["-c", `features.${feature}=false`]),
];

export async function codexServers(probe: CodexProbe, overrides: string[]) {
  const rows = await readCodexJson(probe, [...overrides, "mcp", "list", "--json"]);
  if (!Array.isArray(rows)) throw new Error("Expected a Codex MCP server list.");
  return rows.map(row => {
    if (typeof row?.name !== "string" || typeof row.enabled !== "boolean") {
      throw new Error("Unrecognized Codex MCP server entry.");
    }
    return { name: row.name as string, enabled: row.enabled as boolean };
  });
}

/** Empty tables merge in Codex. Disable inherited entries individually, then
 * ask the same executable to resolve the final configuration before spawning. */
export async function restrictCodexMcp(probe: CodexProbe, roleArgs: string[], launchArgs: string[]) {
  const base = [...launchArgs, ...restrictedCodexArgs];
  const inherited = await codexServers(probe, base);
  const args = [...restrictedCodexArgs];
  for (const server of inherited) {
    if (roleArgs.length && server.name === "scout_role") {
      throw new CodexPolicyMismatch("The dedicated scout_role MCP name is already configured. Rename the existing entry.");
    }
    if (!server.enabled) continue;
    if (!/^[a-zA-Z0-9_-]+$/.test(server.name)) {
      throw new CodexPolicyMismatch("Cannot safely override a Codex MCP server name. Use letters, numbers, underscores or hyphens.");
    }
    args.push("-c", `mcp_servers.${server.name}.enabled=false`);
  }
  args.push(...roleArgs);
  const enabled = (await codexServers(probe, [...launchArgs, ...args])).filter(s => s.enabled);
  if (roleArgs.length ? enabled.length !== 1 || enabled[0]?.name !== "scout_role" : enabled.length !== 0) {
    throw new CodexPolicyMismatch("Codex MCP servers differ from the requested role. Refusing to start the restricted session.");
  }
  return args;
}

/** Inspect only tool declarations. Never infer a capability from prose in a
 * workspace instruction, which can mention any tool whether enabled or not. */
export function renderedCodexTools(input: unknown): string[] {
  if (!Array.isArray(input)) throw new Error("Missing Codex tool inventory.");
  const names = new Set<string>();
  function visit(tools: unknown, prefix = "") {
    if (!Array.isArray(tools)) throw new Error("Unknown Codex tool format.");
    for (const tool of tools) {
      if (typeof tool?.name !== "string" || !/^[\w.-]+$/.test(tool.name)) {
        throw new Error("Unknown Codex tool format.");
      }
      const name = prefix + tool.name;
      if (tool.type === "namespace") visit(tool.tools, name + ".");
      else {
        names.add(name);
        // Codex can put shell functions inside its JS tool. Only consume
        // declaration headings. Its examples mention even disabled functions.
        if (name === "functions.exec") {
          const description = typeof tool.description === "string" ? tool.description : "";
          const declarations = [...description.matchAll(/^### `([a-zA-Z0-9_-]+)`\s*$/gm)];
          if (!declarations.length) throw new Error("Missing nested Codex tool declarations.");
          for (const match of declarations) names.add(name + "." + match[1]);
        }
      }
    }
  }
  for (const item of input) {
    if (item?.type === "additional_tools" && item.role === "developer") visit(item.tools);
  }
  if (!names.size) throw new Error("Codex did not expose a structured tool inventory.");
  return [...names].sort();
}
