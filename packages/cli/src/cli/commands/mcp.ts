import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { SCOUT_MCP_LOCAL_DEFAULT_TOOLS } from "@openscout/protocol";
import type { ScoutCommandContext } from "../context.ts";
import { defaultScoutContextDirectory } from "../context.ts";
import {
  describeLocalMcpProfile,
  LEAN_PROFILE_TOOLS,
  LOCAL_MCP_TOOL_GROUPS,
  selectedLocalMcpProfile,
  type LocalMcpProfileDescription,
} from "../../mcp/local-tool-profile.ts";
import { renderMcpInstallHelp, runMcpInstallCommand } from "./mcp-install.ts";
import { ScoutCliError } from "../errors.ts";
import { hasHelpFlagBeforeSeparator } from "../help-flag.ts";

const serverFlags = {
  profile: { type: "string" },
  notifications: { type: "boolean" },
  "enable-notifications": { type: "boolean" },
} as const;

export function parseMcpCommandOptions(args: string[], defaultCurrentDirectory: string, env = process.env) {
  const { values } = parseArgs({
    args,
    options: {
      ...serverFlags,
      "context-root": { type: "string" },
      "direct-stdio": { type: "boolean" },
      bridge: { type: "boolean" },
    },
  });
  return {
    currentDirectory: values["context-root"] === undefined ? defaultCurrentDirectory : resolve(values["context-root"]),
    explicitContextRoot: values["context-root"] === undefined ? null : resolve(values["context-root"]),
    directStdio: Boolean(values["direct-stdio"]),
    forceBridge: Boolean(values.bridge),
    enableNotifications: Boolean(values.notifications || values["enable-notifications"]),
    profile: selectedLocalMcpProfile(values.profile, env),
  };
}

export function parseMcpServeCommandOptions(args: string[], env: NodeJS.ProcessEnv) {
  const { values } = parseArgs({ args, options: {
    ...serverFlags, host: { type: "string", default: "127.0.0.1" },
    port: { type: "string", default: "0" }, "idle-timeout": { type: "string" },
  } });
  // Identity comes from the local process on the other end of the socket.
  if (!["127.0.0.1", "localhost", "::1"].includes(values.host)) {
    throw new ScoutCliError("scout mcp serve listens on loopback only (127.0.0.1, localhost or ::1).");
  }
  return {
    host: values.host,
    port: Number(values.port),
    idleTimeoutMs: values["idle-timeout"] === undefined ? undefined : Number(values["idle-timeout"]) * 1000,
    notifications: Boolean(values.notifications || values["enable-notifications"]),
    profile: selectedLocalMcpProfile(values.profile, env),
  };
}

export function parseMcpDescribeCommandOptions(args: string[], env: NodeJS.ProcessEnv) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      profile: { type: "string" },
      shared: { type: "boolean" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    return { help: true as const };
  }
  if (positionals.length > 0) {
    throw new ScoutCliError(`Unexpected argument for scout mcp describe: ${positionals[0]}`);
  }
  return {
    help: false as const,
    description: describeLocalMcpProfile(values.profile, env, {
      transport: values.shared ? "shared" : "stdio",
    }),
  };
}

export function renderMcpDescribeOutput(description: LocalMcpProfileDescription): string {
  const groupLines = description.groups.map((group) => {
    const marker = !group.availableOnTransport
      ? "[stdio ]"
      : group.included
        ? "[active]"
        : "[opt-in]";
    const countLabel = `${group.toolCount} tool${group.toolCount === 1 ? "" : "s"}`;
    const suffix = group.availableOnTransport ? "" : " (stdio only; omitted on shared HTTP)";
    return `  ${marker} ${group.name.padEnd(13, " ")} (${countLabel.padStart(8, " ")})  ${group.description}${suffix}`;
  });
  const baseLines = description.baseProfiles.map(
    (base) => `  ${base.name.padEnd(13, " ")} (${String(base.toolCount).padStart(2, " ")} tools)  ${base.summary}`,
  );
  const omittedBoardGroup = description.groups.find((group) => !group.availableOnTransport);
  const omittedByTransport = omittedBoardGroup
    ? (description.profile === "full" || description.profile.split(",").includes(omittedBoardGroup.name)
      ? omittedBoardGroup.toolCount
      : 0)
    : 0;
  const transportNote = description.transport === "stdio"
    ? "Note: pass --shared to inspect the shared HTTP transport (omits stdio-only board viewer tools)."
    : omittedByTransport > 0
      ? `Note: shared HTTP omits ${omittedByTransport} stdio-only board viewer tools (${description.toolCount + omittedByTransport} on stdio -> ${description.toolCount} on shared).`
      : "Note: this profile has the same tool count on stdio and shared HTTP (no stdio-only board viewer tools are selected).";
  return [
    `MCP profile: ${description.profile} (source: ${description.source}; transport: ${description.transport}; ${description.toolCount} tools)`,
    transportNote,
    "",
    `Tools (${description.toolCount}):`,
    `  ${description.tools.join(", ")}`,
    "",
    `Base profiles (${description.transport}):`,
    ...baseLines,
    "",
    "Optional groups (compose with comma-separated --profile, e.g. --profile git,work or --profile coordination,query):",
    ...groupLines,
  ].join("\n");
}

export function renderMcpCommandHelp(): string {
  const summary = describeLocalMcpProfile(undefined, {});
  const baseLines = summary.baseProfiles.map(
    (base) => `  ${base.name.padEnd(13, " ")} (${String(base.toolCount).padStart(2, " ")} tools)  ${base.summary}`,
  );
  return [
    "Usage:",
    "  scout mcp [--profile <selection>] [--context-root <path>] [--notifications] [--bridge | --direct-stdio]",
    "  scout mcp serve [--profile <selection>] [--port <n>] [--host 127.0.0.1] [--idle-timeout <seconds>] [--notifications]",
    "  scout mcp describe [--profile <selection>] [--shared] [--json]",
    "  scout mcp install [--profile <selection>] [--host <codex|claude|claude-desktop|t3|cursor|opencode|hermes|zed|antigravity>] [--shared] [--force] [--dry-run]",
    "",
    "Run a local MCP server over stdio, use serve for one shared HTTP server, or",
    "inspect the exact tool list before startup with `scout mcp describe`.",
    "",
    "Base profiles:",
    ...baseLines,
    "",
    `Default tools (${SCOUT_MCP_LOCAL_DEFAULT_TOOLS.length}):`,
    `  ${SCOUT_MCP_LOCAL_DEFAULT_TOOLS.join(", ")}`,
    "",
    "--profile full restores all tools. To add only selected groups to the default,",
    "pass a comma-separated list, for example --profile git,work. Available groups:",
    `  ${Object.keys(LOCAL_MCP_TOOL_GROUPS).join(", ")}`,
    "The flag overrides OPENSCOUT_MCP_PROFILE. Use --profile default for no groups.",
    "--profile coordination serves coordination and inline app tools without scua_* (composes with computer or optional groups, e.g. coordination,query).",
    `--profile lean serves ${LEAN_PROFILE_TOOLS.length} minimal coordination tools (${LEAN_PROFILE_TOOLS.join(", ")}) with read-only metadata collapsed into query (composes with computer or optional groups).`,
    "--profile computer serves only the computer-use (scua_*) tools on its own, or composes with coordination/optional groups (e.g. coordination,computer).",
    "",
    "Route with tool fields, not quoted handles in the body. Use ask for tasks,",
    "ask with fyi=true for news, and reply by ref to answer an existing task.",
    "--notifications enables background MCP reply notifications.",
    "",
    renderMcpInstallHelp(),
  ].join("\n");
}

export async function runMcpCommand(
  context: ScoutCommandContext,
  args: string[],
): Promise<void> {
  const subcommand = args[0]?.trim() || "";

  if (subcommand === "describe") {
    const parsed = parseMcpDescribeCommandOptions(args.slice(1), context.env);
    if (parsed.help) {
      context.output.writeText(
        "Usage: scout mcp describe [--profile <selection>] [--shared] [--json]\n\nShow the resolved MCP profile, exact tool count, included tools, base profiles, and optional groups without starting a server.",
      );
      return;
    }
    context.output.writeValue(parsed.description, renderMcpDescribeOutput);
    return;
  }

  if (hasHelpFlagBeforeSeparator(args)) {
    context.output.writeText(renderMcpCommandHelp());
    return;
  }

  if (subcommand === "install") {
    await runMcpInstallCommand(context, args.slice(1));
    return;
  }

  if (subcommand === "serve") {
    const options = parseMcpServeCommandOptions(args.slice(1), context.env);
    const { runSharedScoutMcpServer } = await import("../../mcp/transport/shared-http.ts");
    await runSharedScoutMcpServer({ ...options, env: context.env });
    return;
  }

  const options = parseMcpCommandOptions(args, defaultScoutContextDirectory(context), context.env);
  if (options.enableNotifications) {
    context.env.OPENSCOUT_MCP_ENABLE_NOTIFICATIONS = "1";
  }
  const { runScoutMcpServer } = await import("../../mcp/scout-mcp.ts");
  await runScoutMcpServer({
    defaultCurrentDirectory: options.currentDirectory,
    explicitContextRoot: options.explicitContextRoot,
    // The shared daemon reads this session's launch environment, so a flag never reaches it.
    directStdio: options.directStdio || options.enableNotifications,
    forceBridge: options.forceBridge,
    profile: options.profile,
    env: context.env,
  });
}
