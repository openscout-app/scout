import { inspectScoutPlugins, pluginMcpOutcome } from "../mcp-install-wiring.ts";
import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

import { requestScoutBrokerJson } from "@openscout/runtime/client";
import { resolveBrokerControlUrl } from "@openscout/runtime/config";
import {
  installClaudeStatuslineTool,
  installScoutSkillToHarnesses,
  type ClaudeStatuslineInstallReport,
  type InstallScoutSkillOptions,
  type ScoutSkillInstallReport,
} from "@openscout/runtime/setup";

import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { runCodexAgentGuide, type AgentGuideResult } from "../../lib/core/setup/agent-guide.ts";
import {
  enableSharedScoutMcp,
  installScoutMcpForHosts,
  resolveExecutableFromSearchPath,
  type ScoutMcpInstallHost,
} from "./mcp-install.ts";

const execFileAsync = promisify(execFile);

export type SetupHostId =
  | "claude"
  | "codex"
  | "antigravity"
  | "cursor"
  | "opencode"
  | "hermes"
  | "pi"
  | "grok"
  | "zed"
  | "t3"
  | "claude-desktop"
  | "muse"
  | "openclaw";

const SETUP_HOST_ALIASES: Record<string, SetupHostId> = {
  claude: "claude",
  "claude-code": "claude",
  codex: "codex",
  antigravity: "antigravity",
  agy: "antigravity",
  cursor: "cursor",
  opencode: "opencode",
  hermes: "hermes",
  pi: "pi",
  grok: "grok",
  zed: "zed",
  t3: "t3",
  "t3-code": "t3",
  "claude-desktop": "claude-desktop",
  muse: "muse",
  openclaw: "openclaw",
};

export const ALL_AUTO_MCP_HOSTS: readonly ScoutMcpInstallHost[] = [
  "codex",
  "claude",
  "claude-desktop",
  "t3",
  "cursor",
  "opencode",
  "hermes",
  "zed",
  "antigravity",
];

type PluginCliStep = {
  command: string;
  args: string[];
  display: string;
};

type SetupHostPluginSpec = {
  pluginName: string;
  repositoryUrl: string;
  cliInstall?: readonly PluginCliStep[];
  interactiveCommands?: readonly string[];
  notes?: string;
};

type SetupHostSpec = {
  id: SetupHostId;
  label: string;
  mcpHost: ScoutMcpInstallHost | null;
  skillTargetIds: readonly string[];
  hookTarget: "claude" | "antigravity" | null;
  hasStatusline: boolean;
  agentGuideUrl: string;
  plugin?: SetupHostPluginSpec;
  externalSteps?: readonly string[];
};

export const SETUP_HOST_SPECS: Record<SetupHostId, SetupHostSpec> = {
  claude: {
    id: "claude",
    label: "Claude Code",
    mcpHost: "claude",
    skillTargetIds: ["claude"],
    hookTarget: "claude",
    hasStatusline: true,
    agentGuideUrl: "https://openscout.app/claude/agents.md",
    plugin: {
      pluginName: "scout@openscout",
      repositoryUrl: "https://github.com/openscout-app/claude-scout",
      cliInstall: [
        {
          command: "claude",
          args: ["plugin", "install", "--marketplace", "openscout-app/claude-scout", "scout"],
          display: "claude plugin install --marketplace openscout-app/claude-scout scout",
        },
      ],
      interactiveCommands: [
        "/plugin marketplace add openscout-app/claude-scout",
        "/plugin install scout@openscout",
      ],
    },
  },
  codex: {
    id: "codex",
    label: "Codex",
    mcpHost: "codex",
    skillTargetIds: ["codex"],
    hookTarget: null,
    hasStatusline: false,
    agentGuideUrl: "https://openscout.app/codex/agents.md",
    plugin: {
      pluginName: "scout@openscout",
      repositoryUrl: "https://github.com/openscout-app/codex-scout",
      cliInstall: [
        {
          command: "codex",
          args: ["plugin", "marketplace", "add", "openscout-app/codex-scout"],
          display: "codex plugin marketplace add openscout-app/codex-scout",
        },
        {
          command: "codex",
          args: ["plugin", "add", "scout@openscout"],
          display: "codex plugin add scout@openscout",
        },
      ],
      interactiveCommands: ["/plugin marketplace add openscout-app/codex-scout"],
    },
  },
  antigravity: {
    id: "antigravity",
    label: "Antigravity",
    mcpHost: "antigravity",
    skillTargetIds: ["codex"],
    hookTarget: "antigravity",
    hasStatusline: false,
    agentGuideUrl: "https://openscout.app/agy/agents.md",
    plugin: {
      pluginName: "scout",
      repositoryUrl: "https://github.com/openscout-app/antigravity-scout",
      cliInstall: [
        {
          command: "agy",
          args: ["plugin", "install", "https://github.com/openscout-app/antigravity-scout/tree/main/plugins/scout"],
          display: "agy plugin install https://github.com/openscout-app/antigravity-scout/tree/main/plugins/scout",
        },
      ],
    },
  },
  cursor: {
    id: "cursor",
    label: "Cursor",
    mcpHost: "cursor",
    skillTargetIds: ["cursor"],
    hookTarget: null,
    hasStatusline: false,
    agentGuideUrl: "https://openscout.app/cursor/agents.md",
    plugin: {
      pluginName: "cursor-scout",
      repositoryUrl: "https://github.com/openscout-app/cursor-scout",
      notes: "MCP and bundled skills are configured directly by `scout setup cursor`; see repository for optional Cursor plugin files.",
    },
  },
  opencode: {
    id: "opencode",
    label: "OpenCode",
    mcpHost: "opencode",
    skillTargetIds: ["opencode", "codex"],
    hookTarget: null,
    hasStatusline: false,
    agentGuideUrl: "https://openscout.app/opencode/agents.md",
  },
  hermes: {
    id: "hermes",
    label: "Hermes Agent",
    mcpHost: "hermes",
    skillTargetIds: [],
    hookTarget: null,
    hasStatusline: false,
    agentGuideUrl: "https://openscout.app/hermes/agents.md",
    plugin: {
      pluginName: "hermes-scout",
      repositoryUrl: "https://github.com/openscout-app/hermes-scout",
      notes: "MCP is configured directly by `scout setup hermes`; see repository for the Hermes plugin.",
    },
  },
  pi: {
    id: "pi",
    label: "pi",
    mcpHost: null,
    skillTargetIds: ["pi"],
    hookTarget: null,
    hasStatusline: false,
    agentGuideUrl: "https://openscout.app/pi/agents.md",
    plugin: {
      pluginName: "pi-scout",
      repositoryUrl: "https://github.com/openscout-app/pi-scout",
      cliInstall: [
        {
          command: "pi",
          args: ["install", "git:github.com/openscout-app/pi-scout"],
          display: "pi install git:github.com/openscout-app/pi-scout",
        },
      ],
    },
  },
  grok: {
    id: "grok",
    label: "Grok",
    mcpHost: null,
    skillTargetIds: ["grok"],
    hookTarget: null,
    hasStatusline: false,
    agentGuideUrl: "https://openscout.app/grok/agents.md",
    plugin: {
      pluginName: "grok-scout",
      repositoryUrl: "https://github.com/openscout-app/grok-scout",
      notes: "Bundled Scout skills are installed directly by `scout setup grok`.",
    },
  },
  zed: {
    id: "zed",
    label: "Zed",
    mcpHost: "zed",
    skillTargetIds: [],
    hookTarget: null,
    hasStatusline: false,
    agentGuideUrl: "https://openscout.app/mcp/agents.md",
  },
  t3: {
    id: "t3",
    label: "T3 Code",
    mcpHost: "t3",
    skillTargetIds: [],
    hookTarget: null,
    hasStatusline: false,
    agentGuideUrl: "https://openscout.app/mcp/agents.md",
  },
  "claude-desktop": {
    id: "claude-desktop",
    label: "Claude Desktop",
    mcpHost: "claude-desktop",
    skillTargetIds: [],
    hookTarget: null,
    hasStatusline: false,
    agentGuideUrl: "https://openscout.app/mcp/agents.md",
  },
  muse: {
    id: "muse",
    label: "Muse",
    mcpHost: null,
    skillTargetIds: [],
    hookTarget: null,
    hasStatusline: false,
    agentGuideUrl: "https://openscout.app/muse/agents.md",
    plugin: {
      pluginName: "scout-tailscale",
      repositoryUrl: "https://openscout.app/muse/agents.md",
      notes: "External personal assistant: pair directly over Tailscale (recommended) or use the separate remote Python client inside a cloud VM.",
    },
    externalSteps: [
      "Read the Muse agent guide: https://openscout.app/muse/agents.md",
      "Direct Tailscale pairing (recommended): install scout-tailscale with Python 3.14 / OpenSSL 3.5+ (`uv tool install --python 3.14 scout-tailscale`), pair as a mesh guest, and check status via `scout mesh guests list`",
      "Optional hosted gateway: inside Muse's cloud VM (not the local `scout` CLI), install the separate remote Python client from https://openscout.app/remote/install.sh and run its `scout login --as muse` flow",
    ],
  },
  openclaw: {
    id: "openclaw",
    label: "OpenClaw",
    mcpHost: null,
    skillTargetIds: [],
    hookTarget: null,
    hasStatusline: false,
    agentGuideUrl: "https://openscout.app/openclaw/agents.md",
    plugin: {
      pluginName: "openclaw-scout",
      repositoryUrl: "https://openscout.app/openclaw/agents.md",
      notes: "External personal assistant: connect OpenClaw over Tailscale or MCP using the OpenClaw agent guide.",
    },
    externalSteps: [
      "Read the OpenClaw agent guide: https://openscout.app/openclaw/agents.md",
      "Pair OpenClaw as a mesh guest over Tailscale and inspect paired guests via `scout mesh guests list`",
      "Optional hosted gateway: in a cloud VM without Tailscale, install the separate remote Python client from https://openscout.app/remote/install.sh",
    ],
  },
};

export function normalizeSetupHost(value: string | undefined): SetupHostId | null {
  if (!value) return null;
  return SETUP_HOST_ALIASES[value.trim().toLowerCase()] ?? null;
}

export type HostSetupOptions = {
  host: SetupHostId;
  plugin: boolean;
  shared: boolean;
  noHooks: boolean;
  force: boolean;
  dryRun: boolean;
  help: boolean;
};

export function parseHostSetupOptions(host: SetupHostId, args: string[]): HostSetupOptions {
  const options: HostSetupOptions = {
    host,
    plugin: false,
    shared: false,
    noHooks: false,
    force: false,
    dryRun: false,
    help: false,
  };
  for (const arg of args) {
    if (arg === "--help" || arg === "-h") {
      options.help = true;
      continue;
    }
    if (arg === "--json") continue;
    if (arg === "--plugin") {
      options.plugin = true;
      continue;
    }
    if (arg === "--shared") {
      options.shared = true;
      continue;
    }
    if (arg === "--no-hooks") {
      options.noHooks = true;
      continue;
    }
    if (arg === "--force") {
      options.force = true;
      continue;
    }
    if (arg === "--dry-run") {
      options.dryRun = true;
      continue;
    }
    throw new ScoutCliError(`unexpected argument for setup ${host}: ${arg}`);
  }
  return options;
}

export function renderHostSetupHelp(host: SetupHostId): string {
  const spec = SETUP_HOST_SPECS[host];
  const lines = [
    `scout setup ${host} — wire ${spec.label} to Scout in one step`,
    "",
    "Usage:",
    `  scout setup ${host} [--plugin] [--shared] [--no-hooks] [--force] [--dry-run] [--json]`,
    "",
    "What it configures:",
    ...(spec.skillTargetIds.length > 0
      ? ["  - Bundled Scout skills (scout, scout-computer, scout-skills, scout-swarm)"]
      : []),
    ...(spec.mcpHost ? [`  - Scout MCP server registration (${spec.label})`] : []),
    ...(spec.hasStatusline ? ["  - Claude Code statusline bridge"] : []),
    ...(spec.hookTarget ? [`  - Scout ${spec.label} hooks (via local runtime; skip with --no-hooks)`] : []),
    ...(spec.plugin
      ? [
          `  - Host plugin (${spec.plugin.pluginName} from ${spec.plugin.repositoryUrl}): status reported by default; pass --plugin to install`,
        ]
      : []),
    ...(spec.externalSteps?.length
      ? ["  - External assistant pairing steps (Tailscale mesh guest or remote Python client)"]
      : []),
    "",
    "Options:",
    "  --plugin    Run the host's native plugin installer when available.",
    "  --shared    Point supported CLI hosts (Claude Code, Codex) at the shared local MCP server.",
    "  --no-hooks  Skip applying runtime hooks.",
    "  --force     Replace an existing Scout MCP or plugin entry.",
    "  --dry-run   Preview every change without writing files or running installers.",
    "  --json      Emit a machine-readable scout.setup.host.v1 report.",
    "",
    `Agent guide: ${spec.agentGuideUrl}`,
  ];
  return lines.join("\n");
}

export type HostMcpSetupOutcome = {
  host: ScoutMcpInstallHost;
  status: "installed" | "already_installed" | "already_provided_by_plugin" | "skipped" | "failed";
  detail: string;
};

export type HostHooksSetupOutcome = {
  status: "applied" | "skipped" | "unavailable" | "failed";
  detail: string;
};

export type HostPluginSetupOutcome = {
  status: "installed" | "already_installed" | "available" | "skipped" | "failed";
  pluginName: string | null;
  repositoryUrl: string | null;
  installedVersion?: string | null;
  staleDevInstall?: boolean;
  detail: string;
  installCommands: string[];
  interactiveCommands: string[];
  applyCommand: string | null;
};

export type HostSetupReport = {
  schema: "scout.setup.host.v1";
  host: SetupHostId;
  label: string;
  dryRun: boolean;
  agentGuideUrl: string;
  skills: {
    status: "installed" | "skipped" | "failed";
    entries: ScoutSkillInstallReport["entries"];
  };
  mcp: HostMcpSetupOutcome | null;
  statusline: ClaudeStatuslineInstallReport | { status: "skipped"; detail: string } | null;
  hooks: HostHooksSetupOutcome | null;
  agentsMd?: AgentGuideResult | null;
  plugin: HostPluginSetupOutcome;
  nextSteps: string[];
  ready: boolean;
};

export type AsyncCommandResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

export type HostSetupDeps = {
  homeDirectory?: string;
  env?: NodeJS.ProcessEnv;
  installSkills?: (options: InstallScoutSkillOptions) => Promise<ScoutSkillInstallReport>;
  installMcp?: (input: {
    host: ScoutMcpInstallHost;
    env: NodeJS.ProcessEnv;
    force: boolean;
    dryRun: boolean;
    shared: boolean;
    context?: ScoutCommandContext;
  }) => Promise<HostMcpSetupOutcome>;
  installStatusline?: () => Promise<ClaudeStatuslineInstallReport>;
  applyHooks?: (input: {
    harness: "claude" | "antigravity";
    dryRun: boolean;
  }) => Promise<HostHooksSetupOutcome>;
  resolveExecutable?: (binary: string, env: NodeJS.ProcessEnv) => string | null;
  runCommand?: (
    command: string,
    args: readonly string[],
    env: NodeJS.ProcessEnv,
  ) => Promise<AsyncCommandResult>;
};

type PluginDetection = {
  installed: boolean;
  version: string | null;
  staleDevInstall: boolean;
  detail: string;
};

export function detectHostPluginState(host: SetupHostId, home: string, env: NodeJS.ProcessEnv = {}): PluginDetection {
  if (host === "claude") {
    const installedPath = join(env.CLAUDE_CONFIG_DIR || join(home, ".claude"), "plugins", "installed_plugins.json");
    if (!existsSync(installedPath)) {
      return { installed: false, version: null, staleDevInstall: false, detail: "Claude Scout plugin is not installed yet." };
    }
    try {
      const parsed = JSON.parse(readFileSync(installedPath, "utf8")) as {
        plugins?: Record<string, Array<{ version?: unknown }>>;
      };
      const plugins = parsed?.plugins ?? {};
      const prod = plugins["scout@openscout"];
      if (Array.isArray(prod) && prod.length > 0) {
        const version = typeof prod[0]?.version === "string" ? prod[0].version : null;
        return {
          installed: true,
          version,
          staleDevInstall: false,
          detail: `scout@openscout${version ? ` (${version})` : ""} is installed.`,
        };
      }
      const dev = plugins["scout@openscout-dev"];
      if (Array.isArray(dev) && dev.length > 0) {
        const version = typeof dev[0]?.version === "string" ? dev[0].version : null;
        return {
          installed: false,
          version,
          staleDevInstall: true,
          detail: `Only legacy dev plugin scout@openscout-dev${version ? ` (${version})` : ""} is installed; install scout@openscout for the maintained plugin.`,
        };
      }
    } catch {
      // Malformed file: treat as not installed.
    }
    return { installed: false, version: null, staleDevInstall: false, detail: "Claude Scout plugin is not installed yet." };
  }

  if (host === "antigravity" || host === "codex" || host === "cursor") {
    const plugin = inspectScoutPlugins(host, { ...env, HOME: home });
    return { installed: plugin.installed, version: null, staleDevInstall: plugin.legacy,
      detail: plugin.advice || (plugin.installed ? "Scout plugin is installed." : "Scout plugin is not installed yet.") };
  }

  if (host === "pi") {
    const extPath = join(home, ".pi", "agent", "extensions", "pi-scout");
    if (existsSync(extPath)) {
      return { installed: true, version: null, staleDevInstall: false, detail: `pi-scout extension found at ${extPath}.` };
    }
    return { installed: false, version: null, staleDevInstall: false, detail: "pi-scout extension is not installed yet." };
  }

  return { installed: false, version: null, staleDevInstall: false, detail: "" };
}

async function defaultRunCommand(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<AsyncCommandResult> {
  try {
    const { stdout, stderr } = await execFileAsync(command, [...args], {
      env,
      timeout: 60_000,
    });
    return { exitCode: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
  } catch (error) {
    const err = error as NodeJS.ErrnoException & { code?: number | string; stdout?: string; stderr?: string };
    return {
      exitCode: typeof err.code === "number" ? err.code : 1,
      stdout: String(err.stdout ?? ""),
      stderr: String(err.stderr ?? err.message ?? ""),
    };
  }
}

async function defaultApplyHooks(input: {
  harness: "claude" | "antigravity";
  dryRun: boolean;
}): Promise<HostHooksSetupOutcome> {
  try {
    const baseUrl = resolveBrokerControlUrl();
    await requestScoutBrokerJson<unknown>(baseUrl, "/v1/hooks/apply", {
      method: "POST",
      body: { harness: input.harness, dryRun: input.dryRun },
      signal: AbortSignal.timeout(8_000),
    });
    return {
      status: "applied",
      detail: input.dryRun
        ? `Would apply ${input.harness} hooks via local runtime.`
        : `Applied ${input.harness} hooks via local runtime.`,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      status: "unavailable",
      detail: `Skipped ${input.harness} hooks (local runtime unavailable: ${message}). Run \`scout hooks apply ${input.harness}\` once the runtime is up.`,
    };
  }
}

async function defaultInstallMcp(input: {
  host: ScoutMcpInstallHost;
  env: NodeJS.ProcessEnv;
  force: boolean;
  dryRun: boolean;
  shared: boolean;
  context?: ScoutCommandContext;
}): Promise<HostMcpSetupOutcome> {
  if (input.shared && (input.host === "claude" || input.host === "codex")) {
    const lines = await enableSharedScoutMcp({
      env: input.env,
      hosts: [input.host],
      dryRun: input.dryRun,
      context: input.context,
    });
    return {
      host: input.host,
      status: "installed",
      detail: lines.join(" ").trim() || `Configured shared Scout MCP for ${input.host}.`,
    };
  }
  const outcomes = installScoutMcpForHosts({
    env: input.env,
    hosts: [input.host],
    force: input.force,
    dryRun: input.dryRun,
    context: input.context,
  });
  return outcomes[0] ?? {
    host: input.host,
    status: "skipped",
    detail: `Skipped ${input.host}.`,
  };
}

export async function runHostSetup(
  options: HostSetupOptions,
  context?: ScoutCommandContext,
  deps: HostSetupDeps = {},
): Promise<HostSetupReport> {
  const spec = SETUP_HOST_SPECS[options.host];
  const env = deps.env ?? context?.env ?? process.env;
  const home = deps.homeDirectory ?? env.HOME?.trim() ?? homedir();
  const nextSteps: string[] = [];

  // 1. Bundled skills (scout, scout-computer, scout-skills, scout-swarm)
  let skillsResult: HostSetupReport["skills"];
  if (spec.skillTargetIds.length > 0) {
    const report = await (deps.installSkills ?? installScoutSkillToHarnesses)({
      targetIds: spec.skillTargetIds,
      dryRun: options.dryRun,
    });
    const hasErrors = report.entries.some((entry) => entry.status === "error");
    skillsResult = {
      status: hasErrors ? "failed" : report.entries.length > 0 ? "installed" : "skipped",
      entries: report.entries,
    };
  } else {
    skillsResult = { status: "skipped", entries: [] };
  }

  // 2. Claude statusline
  let statuslineOutcome: HostSetupReport["statusline"] = null;
  if (spec.hasStatusline) {
    if (options.dryRun) {
      statuslineOutcome = { status: "skipped", detail: "Would install Claude Code statusline bridge." };
    } else {
      statuslineOutcome = await (deps.installStatusline ?? installClaudeStatuslineTool)();
    }
  }

  // 3. Runtime hooks
  let hooksOutcome: HostHooksSetupOutcome | null = null;
  if (spec.hookTarget) {
    if (options.noHooks) {
      hooksOutcome = { status: "skipped", detail: "Skipped by --no-hooks." };
    } else {
      hooksOutcome = await (deps.applyHooks ?? defaultApplyHooks)({
        harness: spec.hookTarget,
        dryRun: options.dryRun,
      });
      if (hooksOutcome.status === "unavailable" || hooksOutcome.status === "failed") {
        nextSteps.push(`Apply hooks once runtime is running: scout hooks apply ${spec.hookTarget}`);
      }
    }
  }

  // 4. Codex global AGENTS.md block (~/.codex/AGENTS.md) so Codex sees Scout
  // capabilities & skill names even when SKILL.md descriptions are stripped.
  let agentsMdOutcome: AgentGuideResult | null = null;
  if (options.host === "codex") {
    agentsMdOutcome = runCodexAgentGuide({
      homeDirectory: home,
      dryRun: options.dryRun,
    });
  }

  // 5. Host-specific plugin discovery / optional installation
  let pluginOutcome: HostPluginSetupOutcome;
  if (!spec.plugin) {
    pluginOutcome = {
      status: "skipped",
      pluginName: null,
      repositoryUrl: null,
      detail: `${spec.label} needs no separate Scout plugin.`,
      installCommands: [],
      interactiveCommands: [],
      applyCommand: null,
    };
  } else {
    const detected = detectHostPluginState(options.host, home, env);
    const cliSteps = spec.plugin.cliInstall ?? [];
    const installCommands = cliSteps.map((step) => step.display);
    const interactiveCommands = [...(spec.plugin.interactiveCommands ?? [])];
    const applyCommand = cliSteps.length > 0 ? `scout setup ${options.host} --plugin` : null;

    if (detected.installed && !options.force) {
      pluginOutcome = {
        status: "already_installed",
        pluginName: spec.plugin.pluginName,
        repositoryUrl: spec.plugin.repositoryUrl,
        installedVersion: detected.version,
        staleDevInstall: detected.staleDevInstall,
        detail: detected.detail,
        installCommands,
        interactiveCommands,
        applyCommand,
      };
    } else if (options.plugin && cliSteps.length > 0) {
      const resolveBin = deps.resolveExecutable
        ?? ((binary: string, targetEnv: NodeJS.ProcessEnv) => resolveExecutableFromSearchPath([binary], targetEnv));
      const runCmd = deps.runCommand ?? defaultRunCommand;
      if (options.dryRun) {
        pluginOutcome = {
          status: "installed",
          pluginName: spec.plugin.pluginName,
          repositoryUrl: spec.plugin.repositoryUrl,
          installedVersion: detected.version,
          staleDevInstall: detected.staleDevInstall,
          detail: `Would run: ${installCommands.join(" && ")}`,
          installCommands,
          interactiveCommands,
          applyCommand,
        };
      } else {
        let failedStep: string | null = null;
        for (const step of cliSteps) {
          const binary = resolveBin(step.command, env);
          if (!binary) {
            failedStep = `${step.command} executable not found on PATH.`;
            break;
          }
          const result = await runCmd(binary, step.args, env);
          if (result.exitCode !== 0) {
            failedStep = result.stderr.trim() || result.stdout.trim() || `${step.display} exited with code ${result.exitCode}.`;
            break;
          }
        }
        if (failedStep) {
          pluginOutcome = {
            status: "failed",
            pluginName: spec.plugin.pluginName,
            repositoryUrl: spec.plugin.repositoryUrl,
            installedVersion: detected.version,
            staleDevInstall: detected.staleDevInstall,
            detail: failedStep,
            installCommands,
            interactiveCommands,
            applyCommand,
          };
          if (interactiveCommands.length > 0) {
            nextSteps.push(`Or install inside ${spec.label}: ${interactiveCommands.join(" && ")}`);
          } else if (installCommands.length > 0) {
            nextSteps.push(`Retry plugin install: ${installCommands.join(" && ")}`);
          }
        } else {
          pluginOutcome = {
            status: "installed",
            pluginName: spec.plugin.pluginName,
            repositoryUrl: spec.plugin.repositoryUrl,
            staleDevInstall: false,
            detail: `Installed ${spec.plugin.pluginName} via ${installCommands.join(" && ")}.`,
            installCommands,
            interactiveCommands,
            applyCommand,
          };
        }
      }
    } else {
      const detail = detected.detail || spec.plugin.notes || `Plugin ${spec.plugin.pluginName} is available at ${spec.plugin.repositoryUrl}.`;
      pluginOutcome = {
        status: "available",
        pluginName: spec.plugin.pluginName,
        repositoryUrl: spec.plugin.repositoryUrl,
        installedVersion: detected.version,
        staleDevInstall: detected.staleDevInstall,
        detail,
        installCommands,
        interactiveCommands,
        applyCommand,
      };
      if (applyCommand) {
        nextSteps.push(`Install ${spec.label} plugin (slash commands / channel): ${applyCommand}`);
      } else if (spec.plugin.repositoryUrl && spec.plugin.repositoryUrl !== spec.agentGuideUrl) {
        nextSteps.push(`Host plugin repo: ${spec.plugin.repositoryUrl}`);
      }
    }
  }

  // Inspect after the native installer so a newly installed plugin wins.
  let mcpOutcome: HostMcpSetupOutcome | null = null;
  if (spec.mcpHost) {
    try {
      mcpOutcome = pluginMcpOutcome(spec.mcpHost, { ...env, HOME: home }) ?? await (deps.installMcp ?? defaultInstallMcp)({
        host: spec.mcpHost,
        env: { ...env, HOME: home },
        force: options.force,
        dryRun: options.dryRun,
        shared: options.shared,
        context,
      });
    } catch (error) {
      mcpOutcome = {
        host: spec.mcpHost,
        status: "failed",
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    if (mcpOutcome.status === "failed") {
      nextSteps.push(`Retry MCP install: scout mcp install --host ${spec.mcpHost} --force`);
    }
  }

  if (spec.externalSteps?.length) {
    for (const step of spec.externalSteps) {
      nextSteps.push(step);
    }
  }

  const ready =
    skillsResult.status !== "failed"
    && mcpOutcome?.status !== "failed"
    && pluginOutcome.status !== "failed";

  return {
    schema: "scout.setup.host.v1",
    host: options.host,
    label: spec.label,
    dryRun: options.dryRun,
    agentGuideUrl: spec.agentGuideUrl,
    skills: skillsResult,
    mcp: mcpOutcome,
    statusline: statuslineOutcome,
    hooks: hooksOutcome,
    ...(agentsMdOutcome ? { agentsMd: agentsMdOutcome } : {}),
    plugin: pluginOutcome,
    nextSteps,
    ready,
  };
}

export function renderHostSetupReport(report: HostSetupReport): string {
  const lines = [
    `${report.dryRun ? "[dry-run] " : ""}Scout setup — ${report.label}`,
  ];

  const skillIds = [...new Set(report.skills.entries.map((entry) => entry.skillId).filter(Boolean))];
  if (report.skills.entries.length > 0) {
    const verb = report.dryRun ? "would install" : report.skills.status;
    lines.push(`  Skills:     ${verb} (${skillIds.join(", ")})`);
  } else {
    lines.push(`  Skills:     ${report.skills.status}`);
  }

  if (report.mcp) {
    lines.push(`  MCP:        ${report.mcp.status} — ${report.mcp.detail}`);
  }
  if (report.statusline) {
    const detail = "detail" in report.statusline
      ? report.statusline.detail
      : report.statusline.error ?? report.statusline.wrapperPath;
    lines.push(`  Statusline: ${report.statusline.status} — ${detail}`);
  }
  if (report.hooks) {
    lines.push(`  Hooks:      ${report.hooks.status} — ${report.hooks.detail}`);
  }
  if (report.agentsMd) {
    const verb = report.dryRun ? `would be ${report.agentsMd.change}` : report.agentsMd.change;
    lines.push(`  AGENTS.md:  ${verb} — ${report.agentsMd.path}`);
  }
  lines.push(`  Plugin:     ${report.plugin.status} — ${report.plugin.detail}`);
  if (report.plugin.status === "available" && report.plugin.interactiveCommands.length > 0) {
    lines.push(`              In ${report.label}: ${report.plugin.interactiveCommands.join("  |  ")}`);
  }
  lines.push(`  Guide:      ${report.agentGuideUrl}`);

  if (report.nextSteps.length > 0) {
    lines.push("", "Next:");
    for (const step of report.nextSteps) {
      lines.push(`  ${step}`);
    }
  }
  return lines.join("\n");
}

export type SetupHostHint = {
  host: SetupHostId;
  label: string;
  setupCommand: string;
  pluginCommand: string | null;
  agentGuideUrl: string;
};

export function buildSetupHostHints(mcpOutcomes: readonly HostMcpSetupOutcome[]): SetupHostHint[] {
  const seen = new Set<SetupHostId>();
  const hints: SetupHostHint[] = [];
  for (const outcome of mcpOutcomes) {
    if (outcome.status === "skipped") continue;
    const hostId = normalizeSetupHost(outcome.host);
    if (!hostId || seen.has(hostId)) continue;
    seen.add(hostId);
    const spec = SETUP_HOST_SPECS[hostId];
    hints.push({
      host: hostId,
      label: spec.label,
      setupCommand: `scout setup ${hostId}`,
      pluginCommand: spec.plugin?.cliInstall?.length ? `scout setup ${hostId} --plugin` : null,
      agentGuideUrl: spec.agentGuideUrl,
    });
  }
  return hints;
}

export async function runHostSetupCommand(
  context: ScoutCommandContext,
  host: SetupHostId,
  args: string[],
  deps?: HostSetupDeps,
): Promise<void> {
  const options = parseHostSetupOptions(host, args);
  if (options.help) {
    context.output.writeText(renderHostSetupHelp(host));
    return;
  }
  const report = await runHostSetup(options, context, deps);
  context.output.writeValue(report, renderHostSetupReport);
  if (!report.ready) process.exitCode = 1;
}
