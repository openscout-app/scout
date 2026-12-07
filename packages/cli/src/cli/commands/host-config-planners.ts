import { homedir } from "node:os";
import { join } from "node:path";

export type ConfigEditPlan =
  | { action: "unchanged" }
  | { action: "conflict" }
  | { action: "write"; replaced: boolean; text: string };

export type StdioServerEntry = {
  command: string;
  args: string[];
  env?: Record<string, string>;
};

export function claudeDesktopConfigPath(env: NodeJS.ProcessEnv, platform = process.platform): string {
  const home = env.HOME || homedir();
  if (platform === "darwin") {
    return join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  }
  if (platform === "win32") {
    const appData = env.APPDATA || join(home, "AppData", "Roaming");
    return join(appData, "Claude", "claude_desktop_config.json");
  }
  const xdg = env.XDG_CONFIG_HOME || join(home, ".config");
  return join(xdg, "Claude", "claude_desktop_config.json");
}

export function t3SettingsPath(env: NodeJS.ProcessEnv): string {
  const home = env.HOME || homedir();
  return join(home, ".t3", "userdata", "settings.json");
}

export function cursorMcpConfigPath(env: NodeJS.ProcessEnv): string {
  const home = env.HOME || homedir();
  return join(home, ".cursor", "mcp.json");
}

export function openCodeConfigPath(env: NodeJS.ProcessEnv): string {
  const home = env.HOME || homedir();
  const xdg = env.XDG_CONFIG_HOME || join(home, ".config");
  return join(xdg, "opencode", "opencode.json");
}

export function hermesConfigPath(env: NodeJS.ProcessEnv): string {
  const home = env.HOME || homedir();
  return join(home, ".hermes", "config.yaml");
}

function stableEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Pure JSON config planner for hosts storing MCP servers under `<rootKey>.<serverKey>`
 * (Claude Desktop, T3 Code, Cursor: `mcpServers.scout`; OpenCode: `mcp.scout`).
 */
export function planJsonMcpServerEntry(
  existingText: string,
  options: {
    rootKey: "mcpServers" | "mcp";
    serverKey?: string;
    entry: Record<string, unknown>;
    force: boolean;
    schemaUrl?: string;
  },
): ConfigEditPlan {
  const serverKey = options.serverKey ?? "scout";
  let parsed: Record<string, unknown> = {};
  if (existingText.trim() !== "") {
    let raw: unknown;
    try {
      raw = JSON.parse(existingText);
    } catch (error) {
      throw new Error(`Could not parse JSON config safely: ${(error as Error).message}`);
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("Expected JSON config root to be an object.");
    }
    parsed = { ...(raw as Record<string, unknown>) };
  } else if (options.schemaUrl) {
    parsed.$schema = options.schemaUrl;
  }

  const existingSection = parsed[options.rootKey];
  if (existingSection !== undefined && (typeof existingSection !== "object" || existingSection === null || Array.isArray(existingSection))) {
    throw new Error(`Expected "${options.rootKey}" to be a JSON object.`);
  }

  const section: Record<string, unknown> = existingSection ? { ...(existingSection as Record<string, unknown>) } : {};
  const current = section[serverKey];
  if (current !== undefined) {
    if (stableEqual(current, options.entry)) {
      return { action: "unchanged" };
    }
    if (!options.force) {
      return { action: "conflict" };
    }
  }

  section[serverKey] = options.entry;
  parsed[options.rootKey] = section;
  return {
    action: "write",
    replaced: current !== undefined,
    text: JSON.stringify(parsed, null, 2) + "\n",
  };
}

function yamlQuote(value: string): string {
  return JSON.stringify(value);
}

function renderHermesScoutBlock(entry: StdioServerEntry, serverKey = "scout"): string[] {
  const lines: string[] = [
    `  ${serverKey}:`,
    `    command: ${yamlQuote(entry.command)}`,
    `    args: [${entry.args.map(yamlQuote).join(", ")}]`,
  ];
  const envEntries = Object.entries(entry.env ?? {});
  if (envEntries.length > 0) {
    lines.push("    env:");
    for (const [k, v] of envEntries) {
      lines.push(`      ${k}: ${yamlQuote(v)}`);
    }
  }
  lines.push("    timeout: 120");
  lines.push("    connect_timeout: 30");
  return lines;
}

/**
 * Pure YAML planner for Hermes `~/.hermes/config.yaml` (`mcp_servers.scout`).
 * Preserves existing YAML keys and comments outside the `mcp_servers.scout` block.
 */
export function planHermesMcpConfig(
  existingText: string,
  entry: StdioServerEntry,
  options: { force: boolean; serverKey?: string },
): ConfigEditPlan {
  const serverKey = options.serverKey ?? "scout";
  const blockLines = renderHermesScoutBlock(entry, serverKey);
  const blockText = blockLines.join("\n");

  if (existingText.trim() === "") {
    return {
      action: "write",
      replaced: false,
      text: `mcp_servers:\n${blockText}\n`,
    };
  }

  const lines = existingText.split(/\r?\n/);
  const sectionIdx = lines.findIndex((line) => /^mcp_servers:\s*(#.*)?$/.test(line));
  if (sectionIdx === -1) {
    const trimmed = existingText.replace(/\s+$/, "");
    return {
      action: "write",
      replaced: false,
      text: `${trimmed}\n\nmcp_servers:\n${blockText}\n`,
    };
  }

  // Find end of top-level `mcp_servers:` section (next non-empty, non-comment column-0 line).
  let sectionEnd = lines.length;
  for (let i = sectionIdx + 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "" || /^\s*#/.test(line)) continue;
    if (!/^\s/.test(line)) {
      sectionEnd = i;
      break;
    }
  }

  // Look for an existing `  <serverKey>:` child block inside `mcp_servers:`.
  const childRe = new RegExp(`^  ${serverKey}:\\s*(#.*)?$`);
  let childStart = -1;
  for (let i = sectionIdx + 1; i < sectionEnd; i++) {
    if (childRe.test(lines[i]!)) {
      childStart = i;
      break;
    }
  }

  if (childStart !== -1) {
    let childEnd = sectionEnd;
    for (let i = childStart + 1; i < sectionEnd; i++) {
      const line = lines[i]!;
      if (line.trim() === "" || /^\s*#/.test(line)) continue;
      const indent = line.match(/^(\s*)/)?.[1]?.length ?? 0;
      if (indent <= 2) {
        childEnd = i;
        break;
      }
    }
    const existingBlock = lines.slice(childStart, childEnd).join("\n").trimEnd();
    if (existingBlock === blockText.trimEnd()) {
      return { action: "unchanged" };
    }
    if (!options.force) {
      return { action: "conflict" };
    }
    const nextLines = [...lines.slice(0, childStart), ...blockLines, ...lines.slice(childEnd)];
    const out = nextLines.join("\n").replace(/\n*$/, "\n");
    return { action: "write", replaced: true, text: out };
  }

  // Insert right after the last non-blank line inside `mcp_servers:`.
  let insertAt = sectionEnd;
  while (insertAt > sectionIdx + 1 && lines[insertAt - 1]!.trim() === "") {
    insertAt -= 1;
  }
  const nextLines = [...lines.slice(0, insertAt), ...blockLines, ...lines.slice(insertAt)];
  const out = nextLines.join("\n").replace(/\n*$/, "\n");
  return { action: "write", replaced: false, text: out };
}
