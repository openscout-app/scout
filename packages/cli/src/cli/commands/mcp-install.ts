import { directScoutServers, pluginMcpOutcome } from "../mcp-install-wiring.ts";
import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { parseArgs } from "node:util";

import { deriveOpenScoutInstanceLayout } from "@openscout/runtime/config";
import {
  drainSharedMcpOptIn,
  probeSharedMcpServer,
  readSharedMcpOptIn,
  removeSharedMcpOptIn,
  resolveSharedMcpSupportDirectories,
  restoreSharedMcpOptIn,
  sharedMcpOptInPath,
  sharedMcpPort,
  sharedMcpUrl,
  writeSharedMcpOptIn,
  type SharedMcpListenerProbe,
} from "@openscout/runtime/extensions";

import type { ScoutCommandContext } from "../context.ts";
import {
  LEAN_PROFILE_TOOLS,
  selectedLocalMcpProfile,
  type LocalMcpProfile,
} from "../../mcp/local-tool-profile.ts";
import { ScoutCliError } from "../errors.ts";
import {
  claudeDesktopConfigPath,
  cursorMcpConfigPath,
  hermesConfigPath,
  openCodeConfigPath,
  planHermesMcpConfig,
  planJsonMcpServerEntry,
  t3SettingsPath,
  type ConfigEditPlan,
} from "./host-config-planners.ts";
import { planZedScoutContextServer, zedSettingsPath } from "./zed-settings.ts";

export type ScoutMcpInstallHost =
  | "claude"
  | "claude-desktop"
  | "codex"
  | "t3"
  | "cursor"
  | "opencode"
  | "hermes"
  | "zed"
  | "antigravity";

const SUPPORTED_HOSTS = [
  "codex",
  "claude",
  "claude-desktop",
  "t3",
  "cursor",
  "opencode",
  "hermes",
  "zed",
  "antigravity",
] as const;

const HOST_ALIASES: Record<string, ScoutMcpInstallHost> = {
  "t3-code": "t3",
  "claude-code": "claude",
  "agy": "antigravity",
};

const UI_MCP_APPS_DEFAULT_PROFILE = "default,chat,routing,operator,apps";
const CODING_AGENT_DEFAULT_PROFILE = "lean";
const CODEX_DEFAULT_PROFILE = "codex";

type ScoutMcpInstallOptions = {
  profile?: LocalMcpProfile;
  dryRun: boolean;
  force: boolean;
  shared: boolean;
  hosts: ScoutMcpInstallHost[];
};

type ScoutMcpLaunchCommand = {
  command: string;
  args: string[];
};

/** How a host reaches Scout MCP: its own stdio server, or the shared HTTP server. */
type ScoutMcpTransport =
  | ({ kind: "stdio"; profile?: string } & ScoutMcpLaunchCommand)
  | { kind: "http"; url: string };

type CommandResult = {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
};

type CommandRunner = (
  command: string,
  args: string[],
) => CommandResult;

type HostInstallOutcome =
  | {
      host: ScoutMcpInstallHost;
      status: "installed" | "already_installed" | "already_provided_by_plugin";
      detail: string;
    }
  | {
      host: ScoutMcpInstallHost;
      status: "skipped" | "failed";
      detail: string;
    };

const HELP_FLAGS = new Set(["--help", "-h"]);

function isExecutable(filePath: string | undefined | null): filePath is string {
  if (!filePath) {
    return false;
  }

  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveExecutableFromSearchPath(
  names: string[],
  env: NodeJS.ProcessEnv,
): string | null {
  const pathEntries = (env.PATH ?? "")
    .split(delimiter)
    .filter(Boolean);
  const commonDirectories = [
    join(homedir(), ".local", "bin"),
    join(homedir(), ".bun", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    "/Applications/Codex.app/Contents/Resources",
  ];

  for (const directory of [...pathEntries, ...commonDirectories]) {
    for (const name of names) {
      const candidate = join(directory, name);
      if (isExecutable(candidate)) {
        return candidate;
      }
    }
  }

  return null;
}

/**
 * Zed has no command for adding an MCP server, so Scout edits its user
 * settings file. Zed counts as installed when its config directory, its app,
 * or its CLI is present.
 */
function hasMacApp(appName: string, env: NodeJS.ProcessEnv): boolean {
  if (process.platform !== "darwin") return false;
  const home = env.HOME || homedir();
  return [join("/Applications", appName), join(home, "Applications", appName)].some((app) => existsSync(app));
}

function resolveZedSettingsPath(env: NodeJS.ProcessEnv): string | null {
  const settingsPath = zedSettingsPath(env);
  const installed = existsSync(dirname(settingsPath))
    || hasMacApp("Zed.app", env)
    || resolveExecutableFromSearchPath(["zed", "zeditor"], env) !== null;
  return installed ? settingsPath : null;
}

function resolveClaudeDesktopConfigPath(env: NodeJS.ProcessEnv): string | null {
  const configPath = claudeDesktopConfigPath(env);
  const installed = existsSync(configPath)
    || existsSync(dirname(configPath))
    || hasMacApp("Claude.app", env);
  return installed ? configPath : null;
}

function resolveT3SettingsPath(env: NodeJS.ProcessEnv): string | null {
  const settingsPath = t3SettingsPath(env);
  const home = env.HOME || homedir();
  const installed = existsSync(settingsPath)
    || existsSync(join(home, ".t3"))
    || hasMacApp("T3 Code.app", env)
    || resolveExecutableFromSearchPath(["t3", "t3code"], env) !== null;
  return installed ? settingsPath : null;
}

function resolveCursorMcpConfigPath(env: NodeJS.ProcessEnv): string | null {
  const configPath = cursorMcpConfigPath(env);
  const installed = existsSync(configPath)
    || existsSync(dirname(configPath))
    || hasMacApp("Cursor.app", env)
    || resolveExecutableFromSearchPath(["cursor"], env) !== null;
  return installed ? configPath : null;
}

function resolveOpenCodeConfigPath(env: NodeJS.ProcessEnv): string | null {
  const configPath = openCodeConfigPath(env);
  const installed = existsSync(configPath)
    || existsSync(dirname(configPath))
    || resolveExecutableFromSearchPath(["opencode"], env) !== null;
  return installed ? configPath : null;
}

function resolveHermesConfigPath(env: NodeJS.ProcessEnv): string | null {
  const configPath = hermesConfigPath(env);
  const installed = existsSync(configPath)
    || existsSync(dirname(configPath))
    || resolveExecutableFromSearchPath(["hermes"], env) !== null;
  return installed ? configPath : null;
}

/** The host's executable, or for config-file hosts its user config path. */
export function resolveHostPath(
  host: ScoutMcpInstallHost,
  env: NodeJS.ProcessEnv,
): string | null {
  if (host === "antigravity") return resolveExecutableFromSearchPath(["agy"], env);
  if (host === "codex") return resolveExecutableFromSearchPath(["codex"], env);
  if (host === "zed") return resolveZedSettingsPath(env);
  if (host === "claude-desktop") return resolveClaudeDesktopConfigPath(env);
  if (host === "t3") return resolveT3SettingsPath(env);
  if (host === "cursor") return resolveCursorMcpConfigPath(env);
  if (host === "opencode") return resolveOpenCodeConfigPath(env);
  if (host === "hermes") return resolveHermesConfigPath(env);
  return resolveExecutableFromSearchPath(["claude"], env);
}

export function resolveCurrentScoutMcpLaunchCommand(
  env: NodeJS.ProcessEnv,
): ScoutMcpLaunchCommand {
  const explicitCandidates = [
    env.OPENSCOUT_CLI_BIN,
    env.SCOUT_CLI_BIN,
    env.OPENSCOUT_SCOUT_BIN,
    env.SCOUT_BIN,
  ];
  for (const candidate of explicitCandidates) {
    if (isExecutable(candidate)) {
      return {
        command: candidate,
        args: ["mcp"],
      };
    }
  }

  const scoutExecutable = resolveExecutableFromSearchPath(["scout"], env);
  if (scoutExecutable) {
    return {
      command: scoutExecutable,
      args: ["mcp"],
    };
  }

  throw new ScoutCliError(
    "Could not resolve a stable Scout launcher. Install @openscout/scout globally or set OPENSCOUT_CLI_BIN; do not register a node_modules script.",
  );
}

function parseHostValue(value: string): ScoutMcpInstallHost {
  const normalized = HOST_ALIASES[value] ?? value;
  if ((SUPPORTED_HOSTS as readonly string[]).includes(normalized)) {
    return normalized as ScoutMcpInstallHost;
  }
  throw new ScoutCliError(
    `unsupported MCP host "${value}" (expected codex, claude, claude-desktop, t3, cursor, opencode, hermes, zed, or antigravity)`,
  );
}

export function renderMcpInstallHelp(): string {
  return [
    "Usage: scout mcp install [--profile <selection>] [--host <codex|claude|claude-desktop|t3|cursor|opencode|hermes|zed|antigravity>] [--shared] [--force] [--dry-run]",
    "",
    "Register the current Scout MCP server command with supported local hosts.",
    "",
    "Defaults to every detected host. Codex and Claude Code install via their",
    "native `mcp` commands; Antigravity installs via `agy mcp`; Claude Desktop,",
    "T3 Code (`t3` / `t3-code`), Cursor, OpenCode, Hermes, and Zed safely merge",
    "into their user config files and save a `.scout-backup` copy first.",
    "",
    "Codex stdio defaults to `codex` for Board, Radar, Peek and local Canvas review.",
    "Other coding-agent hosts (`claude`, `antigravity`, `opencode`, `hermes`,",
    `\`zed\`, and \`--shared\`) default to the ${LEAN_PROFILE_TOOLS.length}-tool \`lean\` profile (${LEAN_PROFILE_TOOLS.map((tool) => `\`${tool}\``).join(", ")})`,
    "unless `--profile` or `OPENSCOUT_MCP_PROFILE` is set (use `--profile default`,",
    "`lean,computer`, or `full` to widen the tool set).",
    "",
    "UI-capable hosts (`claude-desktop`, `t3`, `cursor`) default to the full",
    "SEP-1865 MCP Apps profile (`default,chat,routing,operator,apps`) unless",
    "an explicit `--profile` is provided.",
    "",
    "--shared turns on one shared Scout MCP server for every session on this",
    "host, run by scout-base at http://127.0.0.1:43115/mcp, and points Codex",
    "and Claude Code at it instead of starting a server per session. Other hosts",
    "keep their own stdio server. Run on the main instance only, since host",
    "configs are global.",
    "",
    "--force without --shared replaces existing entries with the per-session",
    "command, then turns the shared server off for new sessions.",
    "",
    "Examples:",
    "  scout mcp install",
    "  scout mcp install --host t3",
    "  scout mcp install --host claude-desktop",
    "  scout mcp install --host opencode --host hermes",
    "  scout mcp install --host codex --profile git,work --force",
    "  scout mcp install --host claude --dry-run",
    "  scout mcp install --shared",
  ].join("\n");
}

export function parseMcpInstallCommandOptions(
  args: string[],
  env: NodeJS.ProcessEnv,
): ScoutMcpInstallOptions {
  const { values } = parseArgs({ args, options: {
    profile: { type: "string" }, host: { type: "string", multiple: true },
    force: { type: "boolean" }, shared: { type: "boolean" }, "dry-run": { type: "boolean" },
  } });
  const profile = selectedLocalMcpProfile(values.profile, env);
  const resolvedHosts = values.host?.length
    ? new Set(values.host.map(parseHostValue))
    : SUPPORTED_HOSTS.filter((host) => resolveHostPath(host, env) !== null);

  return {
    profile,
    dryRun: Boolean(values["dry-run"]),
    force: Boolean(values.force),
    shared: Boolean(values.shared),
    hosts: [...resolvedHosts],
  };
}

function defaultCommandRunner(
  context: ScoutCommandContext,
): CommandRunner {
  return (command, args) => {
    const result = spawnSync(command, args, {
      cwd: context.cwd,
      env: context.env,
      encoding: "utf8",
      stdio: "pipe",
    });
    return {
      status: result.status,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
      error: result.error,
    };
  };
}

function commandFailed(result: CommandResult): boolean {
  return Boolean(result.error) || result.status !== 0;
}

type CliHost = "codex" | "claude";

const CLI_HOSTS: Record<CliHost, {
  label: string;
  remove: string[];
  add: (transport: ScoutMcpTransport) => string[];
}> = {
  codex: {
    label: "Codex",
    remove: ["mcp", "remove", "scout"],
    add: (transport) => transport.kind === "http"
      ? ["mcp", "add", "scout", "--url", transport.url]
      // Scout-managed Codex overrides command/args/cwd for its instance but
      // preserves the MCP entry's env. Keep the installed selection there.
      : ["mcp", "add", "scout", ...(transport.profile ? ["--env", `OPENSCOUT_MCP_PROFILE=${transport.profile}`] : []),
        "--", transport.command, ...transport.args],
  },
  claude: {
    label: "Claude Code",
    remove: ["mcp", "remove", "--scope", "user", "scout"],
    add: (transport) => transport.kind === "http"
      ? ["mcp", "add", "--scope", "user", "--transport", "http", "scout", transport.url]
      : ["mcp", "add", "--scope", "user", "scout", "--", transport.command, ...transport.args],
  },
};

/** Codex and Claude Code are installed through their own `mcp` commands. */
function installThroughHostCli(input: {
  host: CliHost;
  executablePath: string;
  transport: ScoutMcpTransport;
  explicitProfile?: boolean;
  force: boolean;
  dryRun: boolean;
  run: CommandRunner;
}): HostInstallOutcome {
  const { label, remove, add } = CLI_HOSTS[input.host];
  const existing = !input.dryRun && !commandFailed(input.run(input.executablePath, ["mcp", "get", "scout"]));
  if (existing && !input.force) {
    return {
      host: input.host,
      status: "already_installed",
      detail: `${label} already has a scout MCP entry.${input.explicitProfile ? " Rerun with --force to set its profile." : ""}`,
    };
  }

  const addArgs = add(input.transport);
  if (input.dryRun) {
    return {
      host: input.host,
      status: "installed",
      detail: `Would run: ${input.executablePath} ${addArgs.join(" ")}`,
    };
  }

  if (existing && input.force) {
    const removed = input.run(input.executablePath, remove);
    if (commandFailed(removed)) {
      return {
        host: input.host,
        status: "failed",
        detail: removed.stderr.trim() || removed.stdout.trim() || `Failed to replace existing ${label} MCP config.`,
      };
    }
  }

  const added = input.run(input.executablePath, addArgs);
  if (commandFailed(added)) {
    return {
      host: input.host,
      status: "failed",
      detail: added.stderr.trim() || added.stdout.trim() || `Failed to install scout MCP into ${label}.`,
    };
  }

  return {
    host: input.host,
    status: "installed",
    detail: input.transport.kind === "http"
      ? `Pointed scout MCP for ${label} at the shared server.`
      : `Installed scout MCP for ${label}.`,
  };
}

function installForZed(input: {
  settingsPath: string;
  launch: ScoutMcpLaunchCommand;
  force: boolean;
  dryRun: boolean;
}): HostInstallOutcome {
  let text = "";
  try {
    text = readFileSync(input.settingsPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return {
        host: "zed",
        status: "failed",
        detail: `Could not read ${input.settingsPath}: ${(error as Error).message}`,
      };
    }
  }

  let plan: ReturnType<typeof planZedScoutContextServer>;
  try {
    plan = planZedScoutContextServer(text, { command: input.launch.command, args: input.launch.args }, { force: input.force });
  } catch (error) {
    return {
      host: "zed",
      status: "failed",
      detail: `${(error as Error).message} (${input.settingsPath})`,
    };
  }

  if (plan.action === "unchanged") {
    return {
      host: "zed",
      status: "already_installed",
      detail: "Zed already has a scout MCP entry.",
    };
  }
  if (plan.action === "conflict") {
    return {
      host: "zed",
      status: "skipped",
      detail: `Zed has a different scout entry in ${input.settingsPath}. Rerun with --force to replace it.`,
    };
  }

  const change = plan.replaced ? "replace" : "add";
  if (input.dryRun) {
    return {
      host: "zed",
      status: "installed",
      detail: `Would ${change} context_servers.scout in ${input.settingsPath}: ${input.launch.command} ${input.launch.args.join(" ")}`,
    };
  }

  try {
    mkdirSync(dirname(input.settingsPath), { recursive: true });
    if (text !== "") {
      writeFileSync(`${input.settingsPath}.scout-backup`, text);
    }
    // writeFileSync follows a symlinked settings file instead of replacing it.
    writeFileSync(input.settingsPath, plan.text);
  } catch (error) {
    return {
      host: "zed",
      status: "failed",
      detail: `Could not write ${input.settingsPath}: ${(error as Error).message}`,
    };
  }

  return {
    host: "zed",
    status: "installed",
    detail: text === ""
      ? `Installed scout MCP for Zed in ${input.settingsPath}.`
      : `Installed scout MCP for Zed in ${input.settingsPath} (previous file saved as settings.json.scout-backup).`,
  };
}

type ConfigFileHost = "claude-desktop" | "t3" | "cursor" | "opencode" | "hermes";

const CONFIG_HOST_LABELS: Record<ConfigFileHost, string> = {
  "claude-desktop": "Claude Desktop",
  t3: "T3 Code",
  cursor: "Cursor",
  opencode: "OpenCode",
  hermes: "Hermes",
};

function installForConfigFileHost(input: {
  host: ConfigFileHost;
  configPath: string;
  launch: ScoutMcpLaunchCommand;
  profile?: string;
  force: boolean;
  dryRun: boolean;
}): HostInstallOutcome {
  const label = CONFIG_HOST_LABELS[input.host];
  let text = "";
  try {
    text = readFileSync(input.configPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return {
        host: input.host,
        status: "failed",
        detail: `Could not read ${input.configPath}: ${(error as Error).message}`,
      };
    }
  }

  const effectiveProfile =
    input.profile
    ?? (input.host === "claude-desktop" || input.host === "t3" || input.host === "cursor"
      ? UI_MCP_APPS_DEFAULT_PROFILE
      : CODING_AGENT_DEFAULT_PROFILE);

  let plan: ConfigEditPlan;
  try {
    if (input.host === "hermes") {
      plan = planHermesMcpConfig(
        text,
        {
          command: input.launch.command,
          args: input.launch.args,
          ...(effectiveProfile ? { env: { OPENSCOUT_MCP_PROFILE: effectiveProfile } } : {}),
        },
        { force: input.force },
      );
    } else if (input.host === "opencode") {
      const entry: Record<string, unknown> = {
        type: "local",
        command: [input.launch.command, ...input.launch.args],
        ...(effectiveProfile ? { environment: { OPENSCOUT_MCP_PROFILE: effectiveProfile } } : {}),
        enabled: true,
      };
      plan = planJsonMcpServerEntry(text, {
        rootKey: "mcp",
        serverKey: "scout",
        entry,
        force: input.force,
        schemaUrl: "https://opencode.ai/config.json",
      });
    } else {
      const entry: Record<string, unknown> = {
        command: input.launch.command,
        args: input.launch.args,
        ...(effectiveProfile ? { env: { OPENSCOUT_MCP_PROFILE: effectiveProfile } } : {}),
      };
      plan = planJsonMcpServerEntry(text, {
        rootKey: "mcpServers",
        serverKey: "scout",
        entry,
        force: input.force,
      });
    }
  } catch (error) {
    return {
      host: input.host,
      status: "failed",
      detail: `${(error as Error).message} (${input.configPath})`,
    };
  }

  const keyLabel = input.host === "opencode" ? "mcp.scout" : input.host === "hermes" ? "mcp_servers.scout" : "mcpServers.scout";
  if (plan.action === "unchanged") {
    return {
      host: input.host,
      status: "already_installed",
      detail: `${label} already has a scout MCP entry.`,
    };
  }
  if (plan.action === "conflict") {
    return {
      host: input.host,
      status: "skipped",
      detail: `${label} has a different scout entry in ${input.configPath}. Rerun with --force to replace it.`,
    };
  }

  const change = plan.replaced ? "replace" : "add";
  if (input.dryRun) {
    return {
      host: input.host,
      status: "installed",
      detail: `Would ${change} ${keyLabel} in ${input.configPath}: ${input.launch.command} ${input.launch.args.join(" ")}${effectiveProfile ? ` (profile: ${effectiveProfile})` : ""}`,
    };
  }

  try {
    mkdirSync(dirname(input.configPath), { recursive: true });
    if (text !== "") {
      writeFileSync(`${input.configPath}.scout-backup`, text);
    }
    writeFileSync(input.configPath, plan.text);
  } catch (error) {
    return {
      host: input.host,
      status: "failed",
      detail: `Could not write ${input.configPath}: ${(error as Error).message}`,
    };
  }

  const backupName = `${input.configPath.split("/").pop()}.scout-backup`;
  return {
    host: input.host,
    status: "installed",
    detail: text === ""
      ? `Installed scout MCP for ${label} in ${input.configPath}.`
      : `Installed scout MCP for ${label} in ${input.configPath} (previous file saved as ${backupName}).`,
  };
}

export function installScoutMcpForHosts(input: {
  profile?: LocalMcpProfile;
  env: NodeJS.ProcessEnv;
  hosts: ScoutMcpInstallHost[];
  force: boolean;
  dryRun: boolean;
  run?: CommandRunner;
  context?: ScoutCommandContext;
  resolveHostPath?: (host: ScoutMcpInstallHost, env: NodeJS.ProcessEnv) => string | null;
  resolveLaunchCommand?: (env: NodeJS.ProcessEnv) => ScoutMcpLaunchCommand;
  /** Point Codex and Claude Code at this shared server URL (replacing their entries); Zed is left alone. */
  sharedUrl?: string | null;
}): HostInstallOutcome[] {
  const sharedUrl = input.sharedUrl ?? null;
  let launch: ScoutMcpLaunchCommand | null = null;
  const resolvedExplicitProfile = sharedUrl
    ? input.profile
    : (input.profile ?? selectedLocalMcpProfile(undefined, input.env));
  const explicitProfileName = resolvedExplicitProfile?.name;
  const codingAgentProfileName = explicitProfileName ?? CODING_AGENT_DEFAULT_PROFILE;
  // Resolved only when a host needs the stdio command, so --shared works without a stable launcher.
  const stdioLaunch = (host: ScoutMcpInstallHost) => {
    launch ??= (input.resolveLaunchCommand ?? resolveCurrentScoutMcpLaunchCommand)(input.env);
    if (host === "codex") return launch;
    return { ...launch, args: [...launch.args, "--profile", codingAgentProfileName] };
  };
  const run = input.run
    ?? (input.context ? defaultCommandRunner(input.context) : undefined);
  const resolvePath = input.resolveHostPath ?? resolveHostPath;
  if (!run) {
    throw new ScoutCliError("A command runner or command context is required.");
  }

  return input.hosts.map((host): HostInstallOutcome => {
    const isConfigFileHost =
      host === "claude-desktop" || host === "t3" || host === "cursor" || host === "opencode" || host === "hermes";
    if (sharedUrl && (host === "antigravity" || host === "zed" || isConfigFileHost)) {
      return { host, status: "skipped", detail: `Skipped ${host}: it keeps its own Scout MCP server.` };
    }
    const plugin = pluginMcpOutcome(host, input.env);
    if (plugin) return plugin;
    const executablePath = resolvePath(host, input.env);
    if (!executablePath) {
      return {
        host,
        status: "skipped",
        detail: host === "zed"
          ? "Skipped zed: Zed not found."
          : isConfigFileHost
            ? `Skipped ${host}: ${CONFIG_HOST_LABELS[host]} not found.`
            : `Skipped ${host}: executable not found.`,
      };
    }
    if (!input.force && !sharedUrl && !isConfigFileHost && host !== "zed") {
      try {
        if (directScoutServers(host, executablePath, input.env)) {
          return { host, status: "already_installed", detail: "Scout MCP is already configured." };
        }
      } catch {
        return { host, status: "failed", detail: "Cannot read the host MCP configuration." };
      }
    }
    if (host === "antigravity") {
      if (!input.dryRun) {
        const listed = run(executablePath, ["mcp", "list"]);
        if (commandFailed(listed)) {
          return { host, status: "failed", detail: "Antigravity could not list its MCP servers." };
        }
        if (!input.force && /^\s*scout\s+(?:stdio|http)\b/m.test(listed.stdout)) {
          return { host, status: "already_installed", detail: `Antigravity already has a scout MCP entry.${explicitProfileName ? " Rerun with --force to set its profile." : ""}` };
        }
      }
      const launch = stdioLaunch(host);
      const args = ["mcp", "add", "--type", "stdio", "scout", launch.command, ...launch.args];
      if (input.dryRun) return { host, status: "installed", detail: `Would run: ${executablePath} ${args.join(" ")}` };
      const added = run(executablePath, args);
      return commandFailed(added)
        ? { host, status: "failed", detail: "Antigravity could not save the scout MCP entry." }
        : { host, status: "installed", detail: "Installed scout MCP for Antigravity." };
    }
    if (host === "zed") {
      return installForZed({
        settingsPath: executablePath,
        launch: stdioLaunch(host),
        force: input.force,
        dryRun: input.dryRun,
      });
    }
    if (isConfigFileHost) {
      launch ??= (input.resolveLaunchCommand ?? resolveCurrentScoutMcpLaunchCommand)(input.env);
      return installForConfigFileHost({
        host,
        configPath: executablePath,
        launch,
        profile: explicitProfileName,
        force: input.force,
        dryRun: input.dryRun,
      });
    }
    return installThroughHostCli({
      host,
      executablePath,
      transport: sharedUrl ? { kind: "http", url: sharedUrl } : { kind: "stdio", ...stdioLaunch(host), profile: host === "codex" ? explicitProfileName ?? CODEX_DEFAULT_PROFILE : codingAgentProfileName },
      explicitProfile: Boolean(explicitProfileName),
      // A shared install always replaces the per-session entry.
      force: input.force || sharedUrl !== null,
      dryRun: input.dryRun,
      run,
    });
  });
}

const SHARED_MCP_START_TIMEOUT_MS = 20_000;

/** True once the shared server confirms its profile at /stats; scout-base starts it within a reconcile tick. */
export async function waitForSharedMcpServer(port: number, profile: string, timeoutMs = SHARED_MCP_START_TIMEOUT_MS, supportDirectory?: string): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const probe = await probeSharedMcpServer(port, 1_000, supportDirectory);
    if (probe.reachable && probe.profile === profile) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

function renderHostOutcome(outcome: HostInstallOutcome) {
  const status = outcome.status === "already_provided_by_plugin" ? outcome.status + ": " : "";
  return `[${outcome.host}] ${status}${outcome.detail}`;
}

function hostFailed(outcomes: HostInstallOutcome[]): boolean {
  return outcomes.some((outcome) => outcome.status === "failed");
}

/**
 * `scout mcp install --shared`: leave the opt-in that makes scout-base run
 * the shared server, wait until it answers, then point the hosts at it. If
 * the server never answers, the opt-in this call wrote is taken back and no
 * host config changes.
 */
export async function enableSharedScoutMcp(input: {
  profile?: LocalMcpProfile;
  env: NodeJS.ProcessEnv;
  hosts: ScoutMcpInstallHost[];
  dryRun: boolean;
  run?: CommandRunner;
  context?: ScoutCommandContext;
  resolveHostPath?: (host: ScoutMcpInstallHost, env: NodeJS.ProcessEnv) => string | null;
  supportDirectory?: string;
  serviceSupportDirectory?: string | null;
  serviceSupportSource?: string | null;
  instance?: { name: string; isProd: boolean };
  port?: number;
  waitForServer?: (port: number, profile: string) => Promise<boolean>;
  probeServer?: (port: number) => Promise<SharedMcpListenerProbe>;
}): Promise<string[]> {
  const instance = input.instance ?? deriveOpenScoutInstanceLayout({ env: input.env });
  if (!instance.isProd) {
    throw new ScoutCliError(
      `scout mcp install --shared changes the global Codex and Claude Code configs, so it runs only on the main instance (this is "${instance.name}"). Run \`scout mcp serve\` to try the shared server here.`,
    );
  }
  const resolution = resolveSharedMcpSupportDirectories({
    env: input.env,
    supportDirectory: input.supportDirectory,
    serviceSupportDirectory: input.serviceSupportDirectory !== undefined
      ? input.serviceSupportDirectory
      : (input.supportDirectory ? null : undefined),
    serviceSupportSource: input.serviceSupportSource,
  });
  const supportDirectory = resolution.effectiveSupportDirectory;
  const optInPath = sharedMcpOptInPath(supportDirectory);
  const resolvedExplicitProfile = input.profile ?? selectedLocalMcpProfile(undefined, input.env);
  const previous = readSharedMcpOptIn(supportDirectory);
  const previousProfile = previous ? (previous.profile ?? "default") : null;
  const profile = resolvedExplicitProfile?.name ?? previousProfile ?? CODING_AGENT_DEFAULT_PROFILE;
  // An active or draining server still has clients. Never silently change
  // their tool surface, or register a URL serving a different selection.
  if (previousProfile !== null && profile !== previousProfile) {
    throw new ScoutCliError(`The shared server uses MCP profile "${previousProfile}". Run scout mcp install --force and let the old sessions exit before installing --shared --profile ${profile}.`);
  }
  const port = previous?.port ?? input.port ?? sharedMcpPort(input.env);
  const url = sharedMcpUrl(port);
  const mismatchLines: string[] = [];
  if (resolution.mismatch && resolution.serviceSupportDirectory) {
    const sourceSuffix = resolution.serviceSupportSource ? ` (${resolution.serviceSupportSource})` : "";
    mismatchLines.push(
      `State directory mismatch: CLI default is ${resolution.cliSupportDirectory}, while running service uses ${resolution.serviceSupportDirectory}${sourceSuffix}. Using ${supportDirectory}.`,
    );
    const otherDir = supportDirectory === resolution.cliSupportDirectory
      ? resolution.serviceSupportDirectory
      : resolution.cliSupportDirectory;
    const otherOptIn = readSharedMcpOptIn(otherDir);
    if (otherOptIn) {
      const watchedByService = otherDir === resolution.serviceSupportDirectory;
      mismatchLines.push(
        `Note: ${sharedMcpOptInPath(otherDir)} has state "${otherOptIn.state}" (profile: ${otherOptIn.profile ?? "default"}), which scout-base is ${watchedByService ? "watching" : "not watching"}.`,
      );
    }
  }
  const install = () => installScoutMcpForHosts({
    env: input.env,
    profile: resolvedExplicitProfile,
    hosts: input.hosts,
    force: true,
    dryRun: input.dryRun,
    run: input.run,
    context: input.context,
    resolveHostPath: input.resolveHostPath,
    sharedUrl: url,
  });
  const hostLines = (outcomes: HostInstallOutcome[]) => outcomes.map(renderHostOutcome);

  if (input.dryRun) {
    let statusLine: string;
    if (previous?.state === "on") {
      const probe = await (input.probeServer?.(port) ?? probeSharedMcpServer(port, 1_000, supportDirectory));
      if (probe.reachable && (!probe.profile || probe.profile === profile)) {
        statusLine = `The shared Scout MCP server is on and listening at ${url} (profile: ${profile}; opt-in: ${optInPath}).`;
      } else if (probe.reachable && probe.profile && probe.profile !== profile) {
        statusLine = `Opt-in file ${optInPath} says "on" (profile: ${profile}), but the listener at ${url} reports profile "${probe.profile}".`;
      } else {
        statusLine = `Opt-in file ${optInPath} says "on" (profile: ${profile}), but no shared Scout MCP server is listening at ${url}${probe.error ? ` (${probe.error})` : ""}.`;
      }
    } else {
      statusLine = `Would write ${optInPath}; scout-base then runs the shared Scout MCP server at ${url} (profile: ${profile}).`;
    }
    return [
      ...mismatchLines,
      statusLine,
      ...hostLines(install()),
    ];
  }

  if (previous?.state !== "on") writeSharedMcpOptIn(supportDirectory, { port, profile });
  const listening = await (input.waitForServer?.(port, profile)
    ?? waitForSharedMcpServer(port, profile, SHARED_MCP_START_TIMEOUT_MS, supportDirectory));
  if (!listening) {
    // Put the opt-in back as it was: gone, or still draining.
    if (!previous) removeSharedMcpOptIn(supportDirectory);
    else if (previous.state !== "on") restoreSharedMcpOptIn(supportDirectory, previous);
    const mismatchHint = resolution.mismatch && resolution.serviceSupportDirectory
      ? ` State directories differ (CLI default: ${resolution.cliSupportDirectory}; service: ${resolution.serviceSupportDirectory}).`
      : "";
    throw new ScoutCliError(
      `The shared Scout MCP server did not confirm profile "${profile}" at ${url} within ${SHARED_MCP_START_TIMEOUT_MS / 1000} s, so no host config was changed.${mismatchHint} Opt-in path: ${optInPath}. scout-base runs it only from a Scout version with this command; see ${join(supportDirectory, "logs", "base", "shared-mcp.stderr.log")}.`,
    );
  }

  const outcomes = install();
  return [
    ...mismatchLines,
    `The shared Scout MCP server is on at ${url}, run by scout-base (profile: ${profile}).`,
    ...hostLines(outcomes),
    hostFailed(outcomes)
      ? "A host was not switched; it keeps its own Scout MCP server. Rerun after fixing it, or run scout mcp install --force to switch every host back."
      : "New Codex and Claude Code sessions use it. Sessions that are already running keep their own server until they restart.",
  ];
}

export async function runMcpInstallCommand(
  context: ScoutCommandContext,
  args: string[],
): Promise<void> {
  if (args.some((arg) => HELP_FLAGS.has(arg))) {
    context.output.writeText(renderMcpInstallHelp());
    return;
  }

  const options = parseMcpInstallCommandOptions(args, context.env);
  if (options.shared) {
    const lines = await enableSharedScoutMcp({
      env: context.env,
      hosts: options.hosts,
      profile: options.profile,
      dryRun: options.dryRun,
      context,
    });
    context.output.writeText(lines.join("\n"));
    return;
  }
  if (options.hosts.length === 0) {
    context.output.writeText(
      "No supported hosts detected. Looked for codex, claude, claude-desktop, t3, cursor, opencode, hermes, zed, and antigravity.",
    );
    return;
  }

  const outcomes = installScoutMcpForHosts({
    env: context.env,
    hosts: options.hosts,
    profile: options.profile,
    force: options.force,
    dryRun: options.dryRun,
    context,
  });

  const lines = outcomes.map(renderHostOutcome);
  if (!options.dryRun && !options.profile && outcomes.some(o => o.host === "codex" && o.status === "installed")) {
    lines.push(
      "Open a new Codex session and try “Show this project’s plan in Scout Canvas and ask for feedback.”",
      "For Board, Radar and Peek, run `openscout-runtime broker` in a terminal if Scout is offline. Then ask “Show my Scout board.”",
      "Ask for a read-only Scout brief first. Delegating work with ask can launch an agent or contact a connected machine.",
    );
  }
  // --force puts the hosts back on their own server. The shared server
  // drains only once every detected Codex and Claude Code install was
  // switched back: sessions already using it keep it until they exit.
  const resolution = resolveSharedMcpSupportDirectories({ env: context.env });
  const supportDirectory = readSharedMcpOptIn(resolution.effectiveSupportDirectory)?.state === "on"
    ? resolution.effectiveSupportDirectory
    : resolution.cliSupportDirectory;
  if (options.force && readSharedMcpOptIn(supportDirectory)?.state === "on") {
    const switched = new Set(outcomes.filter((outcome) => outcome.status === "installed").map((outcome) => outcome.host));
    const pending = (Object.keys(CLI_HOSTS) as CliHost[])
      .filter((host) => !switched.has(host) && resolveHostPath(host, context.env) !== null);
    if (pending.length > 0) {
      lines.push(`The shared Scout MCP server stays on: ${pending.join(" and ")} may still point at it.`);
    } else if (options.dryRun) {
      lines.push(`Would turn the shared Scout MCP server off for new sessions (${sharedMcpOptInPath(supportDirectory)}); scout-base stops it once every session it served has exited.`);
    } else {
      drainSharedMcpOptIn(supportDirectory);
      lines.push("Turned the shared Scout MCP server off for new sessions. scout-base stops it once every session it served has exited.");
    }
  }
  context.output.writeText(lines.join("\n"));
}
