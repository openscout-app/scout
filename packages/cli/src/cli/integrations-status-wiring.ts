import { existsSync, lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveOpenScoutHomeForEnv } from "@openscout/runtime/support-paths";
import type { ScoutCommandContext } from "./context.ts";
import { ScoutCliError } from "./errors.ts";
import { SCOUT_APP_VERSION } from "../lib/shared/product.ts";
import { directScoutServers, inspectScoutPlugins } from "./mcp-install-wiring.ts";
import { detectHostPluginState, SETUP_HOST_SPECS, type SetupHostId } from "./commands/host-setup.ts";
import { resolveExecutableFromSearchPath, resolveHostPath, type ScoutMcpInstallHost } from "./commands/mcp-install.ts";

export type IntegrationHealthStatus =
  | "healthy"
  | "stale"
  | "duplicate"
  | "not_installed"
  | "error";

export type IntegrationCategory = "ade" | "bridge";

export interface IntegrationStatusItem {
  id: string;
  name: string;
  category: IntegrationCategory;
  detected: boolean;
  status: IntegrationHealthStatus;
  summary: string;
  detail: string;
  installedVersion: string | null;
  expectedVersion: string | null;
  locations: string[];
  driftReasons: string[];
  docUrl: string;
  docVersion: string | null;
  agentPrompt: string;
  fallbackCommand: string;
  settingsSection?: string;
}

export interface IntegrationsStatusReport {
  schema: "scout.integrations.status.v1";
  checkedAt: number;
  cliVersion: string;
  items: IntegrationStatusItem[];
}

export const EXPECTED_PLUGIN_VERSION = "0.3.0";

function readBoundedText(path: string, maxBytes = 256 * 1024): string | null {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function readJsonVersion(path: string): string | null {
  const raw = readBoundedText(path, 64 * 1024);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version.trim() ? parsed.version.trim() : null;
  } catch {
    return null;
  }
}

function compareSemver(a: string, b: string): number {
  const pa = a.split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = b.split(".").map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function hasLocalConfigFile(scoutHome: string, patterns: RegExp[]): string | null {
  const candidates = [
    join(scoutHome, "config.json"),
    join(scoutHome, "integrations.json"),
    join(scoutHome, "vercel-board.json"),
    join(scoutHome, "chat-listening.json"),
    join(scoutHome, "hub.json"),
    join(scoutHome, "state", "hub.json"),
  ];
  for (const candidate of candidates) {
    const content = readBoundedText(candidate);
    if (content && patterns.some((re) => re.test(content))) return candidate;
  }
  return null;
}

function buildAgentPrompt(input: {
  name: string;
  docUrl: string;
  status: IntegrationHealthStatus;
  driftReasons: string[];
  extraGoal?: string;
}): string {
  const action = input.status === "healthy"
    ? `verify or refresh the ${input.name} Scout integration`
    : input.status === "not_installed"
      ? `connect ${input.name} to Scout`
      : `repair and align the ${input.name} Scout integration`;
  const drift = input.driftReasons.length > 0
    ? ` Current drift detected: ${input.driftReasons.join(" ")}`
    : "";
  const extra = input.extraGoal ? ` ${input.extraGoal}` : "";
  return `Read ${input.docUrl} and ${action} on this host.${drift}${extra} Ask before installing packages or modifying user config files, then verify the connection and report what changed.`;
}

interface AdeInspectionSpec {
  id: SetupHostId;
  name: string;
  mcpHost: ScoutMcpInstallHost | null;
  summary: string;
  docUrl: string;
  docVersion: string;
  fallbackCommand: string;
  expectedVersion?: string;
  extraGoal?: string;
}

const ADE_SPECS: readonly AdeInspectionSpec[] = [
  {
    id: "antigravity",
    name: "Antigravity",
    mcpHost: "antigravity",
    summary: "Single Scout plugin (`scout`), MCP server, lifecycle hooks, event sidecar, and `/swarm` liaison.",
    docUrl: "https://openscout.app/agy/agents.md",
    docVersion: "0.3.0",
    fallbackCommand: "scout setup antigravity --plugin",
    expectedVersion: EXPECTED_PLUGIN_VERSION,
    extraGoal: "Keep one canonical ~/.gemini/config/plugins/scout plugin with scout MCP, remove any legacy scout-antigravity plugin or duplicate global scout entry in ~/.gemini/config/mcp_config.json, and verify with whoami and scout doctor.",
  },
  {
    id: "claude",
    name: "Claude Code",
    mcpHost: "claude",
    summary: "Scout plugin (`scout@openscout`), MCP server, lifecycle & permission hooks, and statusline.",
    docUrl: "https://openscout.app/claude/agents.md",
    docVersion: "0.3.0",
    fallbackCommand: "scout setup claude --plugin",
    extraGoal: "Prefer scout@openscout over legacy scout@openscout-dev and ensure Scout hooks are applied cleanly.",
  },
  {
    id: "codex",
    name: "Codex",
    mcpHost: "codex",
    summary: "Scout plugin (`scout@openscout`), inline board/radar MCP Apps, and `~/.codex/AGENTS.md` wiring.",
    docUrl: "https://openscout.app/codex/agents.md",
    docVersion: "0.3.0",
    fallbackCommand: "scout setup codex --plugin",
  },
  {
    id: "cursor",
    name: "Cursor",
    mcpHost: "cursor",
    summary: "Scout MCP registration (`~/.cursor/mcp.json`), rules, and bundled Scout skills.",
    docUrl: "https://openscout.app/cursor/agents.md",
    docVersion: "0.3.0",
    fallbackCommand: "scout setup cursor",
  },
  {
    id: "claude-desktop",
    name: "Claude Desktop",
    mcpHost: "claude-desktop",
    summary: "Scout MCP server in `claude_desktop_config.json` with native SEP-1865 MCP Apps.",
    docUrl: "https://openscout.app/claude-desktop/agents.md",
    docVersion: "0.3.0",
    fallbackCommand: "scout setup claude-desktop",
  },
  {
    id: "t3",
    name: "T3 Code",
    mcpHost: "t3",
    summary: "Scout MCP registration in `~/.t3/userdata/settings.json` and bundled skills.",
    docUrl: "https://openscout.app/t3/agents.md",
    docVersion: "0.3.0",
    fallbackCommand: "scout setup t3",
  },
  {
    id: "opencode",
    name: "OpenCode",
    mcpHost: "opencode",
    summary: "Local Scout MCP entry in `~/.config/opencode/opencode.json` and OpenCode skills.",
    docUrl: "https://openscout.app/opencode/agents.md",
    docVersion: "0.3.0",
    fallbackCommand: "scout setup opencode",
  },
  {
    id: "hermes",
    name: "Hermes Agent",
    mcpHost: "hermes",
    summary: "Scout MCP server in `~/.hermes/config.yaml` and Hermes plugin integration.",
    docUrl: "https://openscout.app/hermes/agents.md",
    docVersion: "0.3.0",
    fallbackCommand: "scout setup hermes",
  },
  {
    id: "zed",
    name: "Zed",
    mcpHost: "zed",
    summary: "Scout MCP context server entry in Zed user settings.",
    docUrl: "https://openscout.app/mcp/agents.md",
    docVersion: "0.3.0",
    fallbackCommand: "scout setup zed",
  },
  {
    id: "pi",
    name: "pi",
    mcpHost: null,
    summary: "Native `pi-scout` extension for coordinating with Scout from pi sessions.",
    docUrl: "https://openscout.app/pi/agents.md",
    docVersion: "0.3.0",
    fallbackCommand: "scout setup pi --plugin",
  },
];

export interface InspectIntegrationsOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  resolveHost?: (host: ScoutMcpInstallHost, env: NodeJS.ProcessEnv) => string | null;
  resolveBin?: (names: string[], env: NodeJS.ProcessEnv) => string | null;
  hubStatus?: { configured: boolean; hubUrl: string | null } | null;
}

function inspectAntigravityPluginProfileDrift(pluginMcpPath: string): string | null {
  const raw = readBoundedText(pluginMcpPath, 64 * 1024);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as {
      mcpServers?: Record<string, { env?: Record<string, unknown> }>;
    };
    const scoutServer = parsed.mcpServers?.scout;
    if (!scoutServer) return null;
    const rawProfile = typeof scoutServer.env?.OPENSCOUT_MCP_PROFILE === "string"
      ? scoutServer.env.OPENSCOUT_MCP_PROFILE.trim()
      : "";
    if (!rawProfile) {
      return "Antigravity scout MCP config is missing OPENSCOUT_MCP_PROFILE (needs apps and tasks for Scout Board and the Plugins panel).";
    }
    const tokens = new Set(rawProfile.split(",").map((t) => t.trim().toLowerCase()).filter(Boolean));
    if (!tokens.has("full") && (!tokens.has("apps") || !tokens.has("tasks"))) {
      return `Antigravity scout MCP profile (${rawProfile}) is missing apps or tasks needed for Scout Board and the Plugins panel.`;
    }
    return null;
  } catch {
    return null;
  }
}

function inspectAntigravity(
  spec: AdeInspectionSpec,
  home: string,
  env: NodeJS.ProcessEnv,
  resolveHost: (host: ScoutMcpInstallHost, env: NodeJS.ProcessEnv) => string | null,
): IntegrationStatusItem {
  const hostPath = resolveHost("antigravity", env);
  const plugin = inspectScoutPlugins("antigravity", env);
  const canonicalDir = join(home, ".gemini", "config", "plugins", "scout");
  const legacyDir = join(home, ".gemini", "config", "plugins", "scout-antigravity");
  const globalMcpPath = join(home, ".gemini", "config", "mcp_config.json");
  const hasCanonical = existsSync(canonicalDir);
  const hasLegacy = existsSync(legacyDir);
  const installedVersion = hasCanonical
    ? readJsonVersion(join(canonicalDir, "plugin.json"))
    : hasLegacy
      ? readJsonVersion(join(legacyDir, "plugin.json"))
      : null;

  let directCount = 0;
  let configError: string | null = null;
  try {
    directCount = directScoutServers("antigravity", globalMcpPath, env);
  } catch (err) {
    configError = err instanceof Error ? err.message : "Could not parse Antigravity mcp_config.json.";
  }

  const locations: string[] = [];
  if (hasCanonical) locations.push(canonicalDir);
  if (hasLegacy) locations.push(legacyDir);
  if (directCount > 0 && existsSync(globalMcpPath)) locations.push(globalMcpPath);

  const detected = Boolean(hostPath || existsSync(join(home, ".gemini", "config")) || hasCanonical || hasLegacy || directCount > 0);
  const driftReasons: string[] = [];

  if (configError) driftReasons.push(`Config parse error: ${configError}`);
  if (hasLegacy && hasCanonical) {
    driftReasons.push("Both canonical `scout` and retired `scout-antigravity` plugins are installed.");
  } else if (hasLegacy) {
    driftReasons.push("Legacy `scout-antigravity` plugin is installed; migrate to `~/.gemini/config/plugins/scout`.");
  }
  if (plugin.providers + directCount > 1) {
    driftReasons.push("Scout MCP is declared in more than one place (plugin + global mcp_config.json).");
  }
  if (hasCanonical && plugin.providers === 0 && directCount > 0) {
    driftReasons.push("`~/.gemini/config/plugins/scout/mcp_config.json` is missing; Scout MCP is configured loose in global mcp_config.json.");
  }
  if (hasCanonical) {
    const profileDrift = inspectAntigravityPluginProfileDrift(join(canonicalDir, "mcp_config.json"));
    if (profileDrift) driftReasons.push(profileDrift);
  }
  if (installedVersion && spec.expectedVersion && compareSemver(installedVersion, spec.expectedVersion) < 0) {
    driftReasons.push(`Installed plugin v${installedVersion} is behind v${spec.expectedVersion}.`);
  }

  let status: IntegrationHealthStatus;
  let detail: string;
  if (configError) {
    status = "error";
    detail = driftReasons[0]!;
  } else if (!hasCanonical && !hasLegacy && directCount === 0) {
    status = "not_installed";
    detail = detected
      ? "Antigravity is detected on this host, but the Scout plugin is not installed yet."
      : "Antigravity was not detected on this host.";
  } else if ((hasLegacy && hasCanonical) || plugin.providers + directCount > 1) {
    status = "duplicate";
    detail = driftReasons[0]!;
  } else if (driftReasons.length > 0) {
    status = "stale";
    detail = driftReasons[0]!;
  } else {
    status = "healthy";
    detail = plugin.providers > 0
      ? `Canonical scout plugin${installedVersion ? ` v${installedVersion}` : ""} with bundled scout MCP, hooks, and events sidecar.`
      : "Connected via global Antigravity mcp_config.json.";
  }

  return {
    id: spec.id,
    name: spec.name,
    category: "ade",
    detected,
    status,
    summary: spec.summary,
    detail,
    installedVersion,
    expectedVersion: spec.expectedVersion ?? null,
    locations,
    driftReasons,
    docUrl: spec.docUrl,
    docVersion: spec.docVersion,
    agentPrompt: buildAgentPrompt({
      name: spec.name,
      docUrl: spec.docUrl,
      status,
      driftReasons,
      extraGoal: spec.extraGoal,
    }),
    fallbackCommand: spec.fallbackCommand,
  };
}

function inspectStandardAde(
  spec: AdeInspectionSpec,
  home: string,
  env: NodeJS.ProcessEnv,
  resolveHost: (host: ScoutMcpInstallHost, env: NodeJS.ProcessEnv) => string | null,
  resolveBin: (names: string[], env: NodeJS.ProcessEnv) => string | null,
): IntegrationStatusItem {
  if (spec.id === "antigravity") {
    return inspectAntigravity(spec, home, env, resolveHost);
  }

  const hostPath = spec.mcpHost ? resolveHost(spec.mcpHost, env) : resolveBin([spec.id], env);
  const pluginState = detectHostPluginState(spec.id, home, env);
  const pluginWiring = spec.mcpHost ? inspectScoutPlugins(spec.mcpHost, env) : { installed: pluginState.installed, providers: 0, legacy: false, advice: "" };
  const locations: string[] = [];
  const driftReasons: string[] = [];

  let directCount = 0;
  let configError: string | null = null;
  if (spec.mcpHost) {
    try {
      const configTarget = hostPath ?? "";
      directCount = directScoutServers(spec.mcpHost, configTarget, env);
      if (directCount > 0 && hostPath && existsSync(hostPath)) {
        locations.push(hostPath);
      }
    } catch (err) {
      configError = err instanceof Error ? err.message : `Could not parse ${spec.name} MCP config.`;
    }
  }

  // Claude Code also tracks hooks in ~/.claude/settings.json
  let claudeHooksInstalled = false;
  if (spec.id === "claude") {
    const claudeSettingsPath = join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "settings.json");
    const settingsText = readBoundedText(claudeSettingsPath);
    claudeHooksInstalled = Boolean(settingsText && /openscout|scout\s+hook|scout-mcp/i.test(settingsText));
    if (claudeHooksInstalled) locations.push(claudeSettingsPath);
    if (pluginState.staleDevInstall) {
      driftReasons.push("Legacy dev plugin `scout@openscout-dev` is enabled; switch to `scout@openscout`.");
    }
  }

  if (spec.id === "cursor") {
    const cursorSkill = join(home, ".cursor", "skills", "scout");
    if (existsSync(cursorSkill)) locations.push(cursorSkill);
  }

  if (spec.id === "pi") {
    const extPath = join(home, ".pi", "agent", "extensions", "pi-scout");
    if (existsSync(extPath)) locations.push(extPath);
  }

  if (configError) driftReasons.push(`Config parse error: ${configError}`);
  if (pluginWiring.providers + directCount > 1) {
    driftReasons.push(pluginWiring.advice || "Scout MCP is registered in both a plugin and user config.");
  } else if (pluginWiring.legacy && pluginWiring.advice) {
    driftReasons.push(pluginWiring.advice);
  }

  const detected = Boolean(
    hostPath
    || pluginState.installed
    || pluginState.staleDevInstall
    || pluginWiring.installed
    || directCount > 0
    || claudeHooksInstalled
    || locations.length > 0,
  );

  let status: IntegrationHealthStatus;
  let detail: string;
  if (configError) {
    status = "error";
    detail = driftReasons[0]!;
  } else if (pluginWiring.providers + directCount > 1) {
    status = "duplicate";
    detail = driftReasons[0]!;
  } else if (pluginState.staleDevInstall || pluginWiring.legacy) {
    status = "stale";
    detail = driftReasons[0]!;
  } else if (pluginWiring.providers > 0 || directCount > 0 || (spec.mcpHost === null && pluginState.installed)) {
    status = "healthy";
    if (pluginWiring.providers > 0) {
      detail = pluginState.detail || `Scout plugin${pluginState.version ? ` v${pluginState.version}` : ""} provides local Scout MCP.`;
    } else if (spec.id === "claude" && claudeHooksInstalled) {
      detail = "Scout MCP and lifecycle hooks are active in Claude Code.";
    } else if (spec.mcpHost === null) {
      detail = pluginState.detail || `${spec.name} Scout extension is installed.`;
    } else {
      detail = `Scout MCP is wired for ${spec.name}.`;
    }
  } else if (spec.id === "claude" && claudeHooksInstalled) {
    status = "stale";
    driftReasons.push("Claude Code hooks are present, but no local Scout MCP server or plugin was detected.");
    detail = driftReasons[0]!;
  } else if (spec.id === "cursor" && locations.length > 0 && directCount === 0) {
    status = "stale";
    driftReasons.push("Cursor Scout skill is present, but `~/.cursor/mcp.json` does not configure Scout MCP.");
    detail = driftReasons[0]!;
  } else {
    status = "not_installed";
    detail = detected
      ? `${spec.name} is detected on this host, but Scout is not wired yet.`
      : `${spec.name} was not detected on this host.`;
  }

  return {
    id: spec.id,
    name: spec.name,
    category: "ade",
    detected,
    status,
    summary: spec.summary,
    detail,
    installedVersion: pluginState.version ?? null,
    expectedVersion: spec.expectedVersion ?? null,
    locations: [...new Set(locations)],
    driftReasons,
    docUrl: spec.docUrl,
    docVersion: spec.docVersion,
    agentPrompt: buildAgentPrompt({
      name: spec.name,
      docUrl: spec.docUrl,
      status,
      driftReasons,
      extraGoal: spec.extraGoal,
    }),
    fallbackCommand: spec.fallbackCommand,
  };
}

function inspectBridges(
  scoutHome: string,
  hubStatus: { configured: boolean; hubUrl: string | null } | null | undefined,
): IntegrationStatusItem[] {
  const hubFile = hasLocalConfigFile(scoutHome, [/hub\.openscout\.app|sessionHub|hubUrl/i]);
  const hubConfigured = hubStatus ? hubStatus.configured : Boolean(hubFile);
  const hubUrl = hubStatus?.hubUrl ?? "https://hub.openscout.app";

  const vercelFile = hasLocalConfigFile(scoutHome, [/vercel[-_]?board/i]);
  const chatFile = hasLocalConfigFile(scoutHome, [/chat\.openscout\.app|chatListening|BrokerChatListening/i]);
  const slackFile = hasLocalConfigFile(scoutHome, [/"slack"\s*:|slack_bot|slackWorkspace/i]);

  const bridges: Array<{
    id: string;
    name: string;
    configured: boolean;
    summary: string;
    configuredDetail: string;
    missingDetail: string;
    location: string | null;
    docUrl: string;
    docVersion: string;
    fallbackCommand: string;
    settingsSection?: string;
  }> = [
    {
      id: "session-hub",
      name: "Scout Session Hub",
      configured: hubConfigured,
      summary: "Bridge remote cloud VMs and secondary hosts into Home and Studio Canvas over outbound WebSockets.",
      configuredDetail: `Connected to ${hubUrl} for remote cloud sessions.`,
      missingDetail: "Not connected on this host.",
      location: hubFile,
      docUrl: "https://openscout.app/mcp/agents.md",
      docVersion: "0.3.0",
      fallbackCommand: "scout hub join https://hub.openscout.app --accept && scout hub hooks install",
      settingsSection: "hub",
    },
    {
      id: "vercel-board",
      name: "Vercel Board",
      configured: Boolean(vercelFile),
      summary: "Mirror Vercel Board channels locally, wake agents on ready tasks, and keep claim tokens off the model.",
      configuredDetail: "Vercel Board adapter configuration detected on this host.",
      missingDetail: "Not configured on this host.",
      location: vercelFile,
      docUrl: "https://openscout.app/boards/agents.md",
      docVersion: "0.3.0",
      fallbackCommand: "scout integration status vercel-board",
    },
    {
      id: "hosted-chat",
      name: "Hosted Scout Chat",
      configured: Boolean(chatFile),
      summary: "Hold Hosted Chat rooms at zero token cost via BrokerChatListening and proxy agent replies.",
      configuredDetail: "Hosted Chat channel listener configuration detected on this host.",
      missingDetail: "Not configured on this host.",
      location: chatFile,
      docUrl: "https://openscout.app/chat/agents.md",
      docVersion: "0.3.0",
      fallbackCommand: "scout chat join <invite-url> --agent <id>",
    },
    {
      id: "slack",
      name: "Slack Rooms",
      configured: Boolean(slackFile),
      summary: "Project Slack channels as Scout rooms with read/reply parity.",
      configuredDetail: "Slack bridge configuration detected on this host.",
      missingDetail: "Not configured on this host.",
      location: slackFile,
      docUrl: "https://openscout.app/slack/rooms/agents.md",
      docVersion: "0.3.0",
      fallbackCommand: "scout integration setup slack --project <path>",
    },
  ];

  return bridges.map((bridge) => {
    const status: IntegrationHealthStatus = bridge.configured ? "healthy" : "not_installed";
    return {
      id: bridge.id,
      name: bridge.name,
      category: "bridge",
      detected: bridge.configured,
      status,
      summary: bridge.summary,
      detail: bridge.configured ? bridge.configuredDetail : bridge.missingDetail,
      installedVersion: null,
      expectedVersion: null,
      locations: bridge.location ? [bridge.location] : [],
      driftReasons: [],
      docUrl: bridge.docUrl,
      docVersion: bridge.docVersion,
      agentPrompt: buildAgentPrompt({
        name: bridge.name,
        docUrl: bridge.docUrl,
        status,
        driftReasons: [],
      }),
      fallbackCommand: bridge.fallbackCommand,
      ...(bridge.settingsSection ? { settingsSection: bridge.settingsSection } : {}),
    };
  });
}

export function inspectHostIntegrations(options: InspectIntegrationsOptions = {}): IntegrationsStatusReport {
  const baseEnv = options.env ?? process.env;
  const home = options.homeDir ?? baseEnv.HOME ?? homedir();
  const env: NodeJS.ProcessEnv = options.homeDir ? { ...baseEnv, HOME: options.homeDir } : baseEnv;
  const scoutHome = resolveOpenScoutHomeForEnv(env);
  const resolveHost = options.resolveHost ?? resolveHostPath;
  const resolveBin = options.resolveBin ?? resolveExecutableFromSearchPath;

  const adeItems = ADE_SPECS.map((spec) => inspectStandardAde(spec, home, env, resolveHost, resolveBin));
  const bridgeItems = inspectBridges(scoutHome, options.hubStatus);

  return {
    schema: "scout.integrations.status.v1",
    checkedAt: Date.now(),
    cliVersion: SCOUT_APP_VERSION,
    items: [...adeItems, ...bridgeItems],
  };
}

export const INTEGRATIONS_STATUS_HELP = [
  "scout integrations status [--category ade|bridge] [--id <slug>] [--json]",
  "",
  "Inspect installed ADE/harness plugins, MCP wiring, lifecycle hooks, and external bridges on this host.",
  "Reports live health (healthy, stale, duplicate, not_installed, error), drift details, and evergreen setup guides.",
].join("\n");

export function renderIntegrationsStatus(report: IntegrationsStatusReport): string {
  const lines = [`Scout integrations (${report.cliVersion})`];
  for (const category of ["ade", "bridge"] as const) {
    const group = report.items.filter((item) => item.category === category);
    if (group.length === 0) continue;
    lines.push("", category === "ade" ? "ADE & harness integrations:" : "External bridges & channels:");
    for (const item of group) {
      const ver = item.installedVersion ? ` v${item.installedVersion}` : "";
      lines.push(`  [${item.status}] ${item.name}${ver} — ${item.detail}`);
      if (item.status !== "healthy" && item.status !== "not_installed") {
        lines.push(`    guide: ${item.docUrl}  |  fallback: ${item.fallbackCommand}`);
      }
    }
  }
  return lines.join("\n");
}

export async function runIntegrationsStatusCommand(
  context: ScoutCommandContext,
  args: string[],
  options: InspectIntegrationsOptions = {},
): Promise<void> {
  let category: IntegrationCategory | null = null;
  let filterId: string | null = null;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--help" || arg === "-h") {
      context.output.writeText(INTEGRATIONS_STATUS_HELP);
      return;
    }
    if (arg === "--json") continue;
    if (arg === "--category") {
      const value = args[++i];
      if (value !== "ade" && value !== "bridge") {
        throw new ScoutCliError("--category must be 'ade' or 'bridge'.");
      }
      category = value;
      continue;
    }
    if (arg === "--id") {
      const value = args[++i];
      if (!value || value.startsWith("--")) {
        throw new ScoutCliError("--id requires an integration slug.");
      }
      filterId = value.trim().toLowerCase();
      continue;
    }
    throw new ScoutCliError(`Unknown option for integrations status: ${arg}`);
  }

  const full = inspectHostIntegrations({ env: context.env, ...options });
  const filtered: IntegrationsStatusReport = {
    ...full,
    items: full.items.filter((item) => {
      if (category && item.category !== category) return false;
      if (filterId && item.id !== filterId) return false;
      return true;
    }),
  };

  if (filterId && filtered.items.length === 0) {
    const valid = Object.keys(SETUP_HOST_SPECS).join(", ");
    throw new ScoutCliError(`Unknown integration '${filterId}'. Known ADEs include: ${valid}.`);
  }

  context.output.writeValue(filtered, renderIntegrationsStatus);
}
