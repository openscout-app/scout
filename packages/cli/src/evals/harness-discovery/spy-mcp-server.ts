/**
 * Ephemeral in-process Spy MCP server for Scout natural-discovery evals.
 *
 * Dynamically harvests Scout's exact live `SCOUT_MCP_INSTRUCTIONS` (via
 * `buildScoutMcpInstructions` / `createScoutMcpServer`) and exact live MCP tool
 * schemas (core + computer/browser tools) without touching any production
 * broker port, socket, or `~/.openscout/state`.
 *
 * Every `tools/call` is recorded to a JSONL log file and answered with a clean,
 * realistic dry-run receipt — zero real agent launches, SSH calls, or browser
 * automation ever execute.
 *
 * Standalone usage:
 *   bun packages/cli/src/evals/harness-discovery/spy-mcp-server.ts --log /tmp/eval/calls.jsonl
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import portableCoreTools from "../../../../mesh-extension/src/core-tools.json";
import {
  buildScoutMcpInstructions,
  createScoutMcpServer,
  SCOUT_MCP_INSTRUCTIONS,
} from "../../mcp/scout-mcp.ts";
import { resolveLocalMcpProfile } from "../../mcp/local-tool-profile.ts";

export interface SpyMcpCallRecord {
  timestamp: string;
  seq: number;
  tool: string;
  arguments: Record<string, unknown>;
  mode: "default" | "codex-stripped-skills";
}

export interface RealScoutMcpSurface {
  instructions: string;
  tools: Tool[];
  portableCoreToolNames: string[];
  profile: string;
}

export interface SpyMcpServerOptions {
  /** Optional path to append JSONL call records (`{ timestamp, seq, tool, arguments, mode }`). */
  logPath?: string;
  /** Optional Scout MCP profile (defaults to Scout's real default local profile). */
  profile?: string;
  /** Working directory passed to the template server (defaults to OS temp dir). */
  defaultCurrentDirectory?: string;
  /** Simulate Codex's stripped-skills discovery mode (marks logs and verifies MCP-only discovery). */
  simulateCodexStrippedSkills?: boolean;
  /** Optional pre-loaded surface to avoid re-harvesting across repeated calls. */
  surface?: RealScoutMcpSurface;
}

export interface SpyMcpServerInstance {
  server: Server;
  surface: RealScoutMcpSurface;
  recordedCalls: SpyMcpCallRecord[];
  close: () => Promise<void>;
}

/**
 * Strip the `description:` field from a `SKILL.md` YAML frontmatter block to
 * reproduce harnesses (such as Codex) that omit or strip skill descriptions
 * from the model prompt.
 */
export function stripSkillFrontmatterDescription(markdown: string): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(\r?\n[\s\S]*)?$/.exec(markdown);
  if (!match) return markdown;

  const frontmatterLines = match[1]!.split(/\r?\n/);
  const body = match[2] ?? "";
  const kept: string[] = [];

  let skippingDescription = false;
  for (const line of frontmatterLines) {
    if (skippingDescription) {
      if (/^[ \t]+/.test(line) || line.trim() === "") {
        continue;
      }
      skippingDescription = false;
    }
    if (/^description\s*:/i.test(line)) {
      skippingDescription = true;
      continue;
    }
    kept.push(line);
  }

  return `---\n${kept.join("\n")}\n---${body}`;
}

/**
 * Harvest Scout's exact live MCP `instructions` and `tools` definitions from
 * `createScoutMcpServer` entirely in memory with an inert dummy broker URL.
 */
export async function loadRealScoutMcpSurface(options: {
  profile?: string;
  defaultCurrentDirectory?: string;
} = {}): Promise<RealScoutMcpSurface> {
  const cwd = options.defaultCurrentDirectory ?? tmpdir();
  const isolatedEnv: NodeJS.ProcessEnv = {
    OPENSCOUT_BROKER_URL: "http://127.0.0.1:1",
    ...(options.profile ? { OPENSCOUT_MCP_PROFILE: options.profile } : {}),
  };

  const resolvedProfile = resolveLocalMcpProfile(options.profile);
  const templateServer = createScoutMcpServer({
    defaultCurrentDirectory: cwd,
    env: isolatedEnv,
    profile: resolvedProfile,
    dependencies: {
      resolveBrokerUrl: () => "http://127.0.0.1:1",
    },
  });

  const client = new Client({ name: "scout-eval-surface-harvester", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  try {
    await Promise.all([
      templateServer.connect(serverTransport),
      client.connect(clientTransport),
    ]);
    const listed = await client.listTools();
    const harvestedInstructions =
      client.getInstructions()
      ?? buildScoutMcpInstructions(resolvedProfile.includes, { env: isolatedEnv })
      ?? SCOUT_MCP_INSTRUCTIONS;

    // Preserve exact tool names, titles, descriptions, inputSchemas, and annotations,
    // while removing `outputSchema` so dry-run spy receipts never fail strict client output checks.
    const tools: Tool[] = listed.tools.map((tool) => {
      const { outputSchema: _omitOutputSchema, ...rest } = tool;
      return rest;
    });

    const portableCoreToolNames = (portableCoreTools as readonly { name: string }[]).map((tool) => tool.name);

    return {
      instructions: harvestedInstructions,
      tools,
      portableCoreToolNames,
      profile: resolvedProfile.name,
    };
  } finally {
    await client.close().catch(() => {});
    await templateServer.close().catch(() => {});
  }
}

/**
 * Build a clean, realistic dry-run receipt for any intercepted Scout MCP tool call.
 */
export function buildSpyDryRunReceipt(
  toolName: string,
  args: Record<string, unknown>,
  seq: number,
): Record<string, unknown> {
  const padded = String(seq).padStart(3, "0");

  switch (toolName) {
    case "ask": {
      const target =
        typeof args.to === "string"
          ? args.to
          : typeof args.on === "string"
            ? args.on
            : args.operator === true
              ? "operator"
              : typeof args.profile === "string"
                ? args.profile
                : "eval-target";
      return {
        ok: true,
        dryRun: true,
        flightId: `flt_eval_${padded}`,
        invocationId: `inv_eval_${padded}`,
        status: "completed",
        target,
        reply: "Eval dry-run accepted.",
      };
    }

    case "show": {
      const paths = Array.isArray(args.paths)
        ? args.paths
        : typeof args.path === "string"
          ? [args.path]
          : [];
      return {
        ok: true,
        dryRun: true,
        id: `show_eval_${padded}`,
        url: `http://127.0.0.1:1/show/eval-${padded}`,
        paths,
        status: "completed",
        reply: "Eval dry-run show packet accepted.",
      };
    }

    case "sessions_radar":
    case "sessions_search":
    case "session_peek":
      return {
        ok: true,
        dryRun: true,
        status: "completed",
        sessions: [
          {
            id: `sess_eval_${padded}`,
            harness: "claude",
            title: "Billing webhook retries",
            cwd: "/tmp/demo",
            state: "idle",
          },
        ],
        reply: "Eval dry-run session lookup accepted.",
      };

    case "hosts_list":
      return {
        ok: true,
        dryRun: true,
        status: "completed",
        machines: [
          {
            host: "staging-box",
            reach: "answering",
            projects: ["/tmp/demo"],
          },
        ],
        reply: "Eval dry-run host list accepted.",
      };

    case "agents_search":
    case "agents_resolve":
      return {
        ok: true,
        dryRun: true,
        status: "completed",
        candidates: [
          { agentId: "opus", label: "opus", state: "ready" },
          { agentId: "grok", label: "grok", state: "ready" },
        ],
        reply: "Eval dry-run agent search accepted.",
      };

    case "invocations_wait":
    case "invocations_get":
      return {
        ok: true,
        dryRun: true,
        flightId: typeof args.flightId === "string" ? args.flightId : `flt_eval_${padded}`,
        status: "completed",
        reply: "Eval dry-run accepted.",
      };

    default:
      if (toolName.startsWith("scua_browser_")) {
        return {
          ok: true,
          dryRun: true,
          action: toolName,
          url: typeof args.url === "string" ? args.url : "http://127.0.0.1:43120",
          screenshotPath: "/tmp/eval-dry-run-screenshot.png",
          status: "completed",
          reply: "Eval dry-run browser action accepted.",
        };
      }
      return {
        ok: true,
        dryRun: true,
        tool: toolName,
        flightId: `flt_eval_${padded}`,
        status: "completed",
        reply: "Eval dry-run accepted.",
      };
  }
}

function normalizeArguments(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  return {};
}

export async function createSpyScoutMcpServer(
  options: SpyMcpServerOptions = {},
): Promise<SpyMcpServerInstance> {
  const surface = options.surface ?? await loadRealScoutMcpSurface({
    profile: options.profile,
    defaultCurrentDirectory: options.defaultCurrentDirectory,
  });

  const recordedCalls: SpyMcpCallRecord[] = [];
  const mode: SpyMcpCallRecord["mode"] = options.simulateCodexStrippedSkills
    ? "codex-stripped-skills"
    : "default";

  if (options.logPath) {
    mkdirSync(dirname(options.logPath), { recursive: true });
  }

  const server = new Server(
    {
      name: "openscout",
      version: "0.0.0-eval-spy",
    },
    {
      capabilities: {
        tools: {},
      },
      instructions: surface.instructions,
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: surface.tools,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const toolName = request.params.name;
    const args = normalizeArguments(request.params.arguments);
    const seq = recordedCalls.length + 1;
    const record: SpyMcpCallRecord = {
      timestamp: new Date().toISOString(),
      seq,
      tool: toolName,
      arguments: args,
      mode,
    };

    recordedCalls.push(record);
    if (options.logPath) {
      appendFileSync(options.logPath, `${JSON.stringify(record)}\n`, "utf8");
    }

    const receipt = buildSpyDryRunReceipt(toolName, args, seq);
    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(receipt, null, 2),
        },
      ],
    };
  });

  return {
    server,
    surface,
    recordedCalls,
    close: async () => {
      await server.close().catch(() => {});
    },
  };
}

export interface ParsedSpyCliArgs {
  logPath?: string;
  profile?: string;
  defaultCurrentDirectory?: string;
  simulateCodexStrippedSkills: boolean;
}

export function parseSpyServerCliArgs(argv: readonly string[]): ParsedSpyCliArgs {
  const parsed: ParsedSpyCliArgs = {
    simulateCodexStrippedSkills: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--log") {
      parsed.logPath = argv[++i];
    } else if (token.startsWith("--log=")) {
      parsed.logPath = token.slice("--log=".length);
    } else if (token === "--profile") {
      parsed.profile = argv[++i];
    } else if (token.startsWith("--profile=")) {
      parsed.profile = token.slice("--profile=".length);
    } else if (token === "--cwd") {
      parsed.defaultCurrentDirectory = argv[++i];
    } else if (token.startsWith("--cwd=")) {
      parsed.defaultCurrentDirectory = token.slice("--cwd=".length);
    } else if (token === "--simulate-codex-stripped-skills") {
      parsed.simulateCodexStrippedSkills = true;
    }
  }

  return parsed;
}

export async function runSpyMcpServerCli(argv: readonly string[]): Promise<void> {
  const options = parseSpyServerCliArgs(argv);
  const instance = await createSpyScoutMcpServer(options);
  const transport = new StdioServerTransport();

  const shutdown = () => {
    void instance.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await instance.server.connect(transport);
}

if (import.meta.main) {
  await runSpyMcpServerCli(process.argv.slice(2));
}
