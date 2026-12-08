import type { AgentHarness } from "./actors.js";

export type ScoutHostIntegrationRole =
  | "execution_harness"
  | "agent_host"
  | "mcp_host"
  | "terminal_host"
  | "orchestrator"
  | "agent_state_surface";

export type ScoutHostIntegrationId =
  | "claude-code"
  | "codex"
  | "cursor"
  | "antigravity"
  | "opencode"
  | "grok"
  | "pi"
  | "hermes"
  | "zed"
  | "herdr"
  | "orca"
  | "t3-orchestrator";

export interface ScoutHostIntegration {
  id: ScoutHostIntegrationId;
  label: string;
  roles: readonly ScoutHostIntegrationRole[];
  /**
   * Present only when this host is also a Scout execution harness. Hosts such
   * as Hermes and Herdr are first-class integrations without being valid
   * values for `execution.harness` or `--harness`.
   */
  harness?: AgentHarness;
  homepage?: string;
  repositoryUrl?: string;
  /** Canonical machine-readable agent setup guide URL (`https://openscout.app/<slug>/agents.md`). */
  agentGuideUrl?: string;
  /** Exact non-interactive CLI commands to install the host-specific Scout plugin, when supported. */
  pluginInstallCommands?: readonly string[];
  installHint?: string;
  summary: string;
}

export const SCOUT_HOST_INTEGRATIONS: readonly ScoutHostIntegration[] = [
  {
    id: "claude-code",
    label: "Claude Code",
    roles: ["execution_harness", "agent_host", "mcp_host"],
    harness: "claude",
    homepage: "https://claude.ai/claude-code",
    repositoryUrl: "https://github.com/openscout-app/claude-scout",
    agentGuideUrl: "https://openscout.app/claude/agents.md",
    pluginInstallCommands: ["claude plugin install --marketplace openscout-app/claude-scout scout"],
    installHint: "scout setup claude --plugin (or in Claude Code: /plugin marketplace add openscout-app/claude-scout && /plugin install scout@openscout)",
    summary: "Claude Code can run Scout-routed work as a harness and expose Scout through a host plugin.",
  },
  {
    id: "codex",
    label: "Codex",
    roles: ["execution_harness", "agent_host", "mcp_host"],
    harness: "codex",
    homepage: "https://github.com/openai/codex",
    repositoryUrl: "https://github.com/openscout-app/codex-scout",
    agentGuideUrl: "https://openscout.app/codex/agents.md",
    pluginInstallCommands: [
      "codex plugin marketplace add openscout-app/codex-scout",
      "codex plugin add scout@openscout",
    ],
    installHint: "scout setup codex --plugin (or /plugin marketplace add openscout-app/codex-scout)",
    summary: "Codex can run Scout-routed work as a harness and expose Scout through MCP/plugin surfaces.",
  },
  {
    id: "cursor",
    label: "Cursor",
    roles: ["execution_harness", "agent_host", "mcp_host"],
    harness: "cursor",
    repositoryUrl: "https://github.com/openscout-app/cursor-scout",
    agentGuideUrl: "https://openscout.app/cursor/agents.md",
    installHint: "scout setup cursor (see https://github.com/openscout-app/cursor-scout for host-specific extras)",
    summary: "Cursor is an agent host and execution target when routed through its supported CLI or MCP surfaces.",
  },
  {
    id: "antigravity",
    label: "Antigravity",
    roles: ["execution_harness", "agent_host", "mcp_host"],
    harness: "antigravity",
    homepage: "https://antigravity.google",
    repositoryUrl: "https://github.com/openscout-app/antigravity-scout",
    agentGuideUrl: "https://openscout.app/agy",
    pluginInstallCommands: ["agy plugin install https://github.com/openscout-app/antigravity-scout/tree/main/plugins/scout"],
    installHint: "scout setup antigravity --plugin (or agy plugin install https://github.com/openscout-app/antigravity-scout/tree/main/plugins/scout)",
    summary: "Antigravity runs Scout-routed work over ACP by default and gives sessions Scout's tools, skill, liaison subagent, and /swarm guidance through its plugin.",
  },
  {
    id: "opencode",
    label: "OpenCode",
    roles: ["execution_harness", "agent_host", "mcp_host"],
    harness: "opencode",
    homepage: "https://opencode.ai",
    agentGuideUrl: "https://openscout.app/opencode/agents.md",
    installHint: "scout setup opencode",
    summary: "OpenCode can run Scout-routed work as a harness and call Scout through its local MCP configuration and skills.",
  },
  {
    id: "grok",
    label: "Grok",
    roles: ["execution_harness", "agent_host"],
    harness: "grok",
    repositoryUrl: "https://github.com/openscout-app/grok-scout",
    agentGuideUrl: "https://openscout.app/grok/agents.md",
    installHint: "scout setup grok",
    summary: "Grok CLI runs Scout-routed work as a harness and uses the bundled Scout skills.",
  },
  {
    id: "pi",
    label: "pi",
    roles: ["execution_harness", "agent_host"],
    harness: "pi",
    repositoryUrl: "https://github.com/openscout-app/pi-scout",
    agentGuideUrl: "https://openscout.app/pi/agents.md",
    pluginInstallCommands: ["pi install git:github.com/openscout-app/pi-scout"],
    installHint: "scout setup pi --plugin (or pi install git:github.com/openscout-app/pi-scout)",
    summary: "pi can run Scout-routed work through its native extension model.",
  },
  {
    id: "hermes",
    label: "Hermes Agent",
    roles: ["agent_host", "mcp_host"],
    homepage: "https://hermes-agent.nousresearch.com/docs/",
    repositoryUrl: "https://github.com/openscout-app/hermes-scout",
    agentGuideUrl: "https://openscout.app/hermes/agents.md",
    installHint: "scout setup hermes (see https://github.com/openscout-app/hermes-scout for the Hermes plugin)",
    summary: "Hermes hosts Scout tools through its plugin and MCP system; it is not a Scout harness.",
  },
  {
    id: "zed",
    label: "Zed",
    roles: ["agent_host", "mcp_host"],
    homepage: "https://zed.dev",
    agentGuideUrl: "https://openscout.app/mcp/agents.md",
    installHint: "scout setup zed",
    summary: "Zed hosts its own agent and external ACP agents and gives them Scout's tools through its context_servers setting; it is not a Scout harness.",
  },
  {
    id: "herdr",
    label: "Herdr",
    roles: ["terminal_host", "agent_state_surface"],
    homepage: "https://herdr.dev/docs/",
    repositoryUrl: "https://github.com/ogulcancelik/herdr",
    installHint: "Install the Herdr integrations for the agent hosts you use, such as Claude, Codex, Hermes, or Cursor.",
    summary: "Herdr is a terminal host and agent-state surface for sessions Scout can observe or drive; it is not a Scout harness.",
  },
  {
    id: "orca",
    label: "Orca",
    roles: ["terminal_host", "agent_state_surface"],
    homepage: "https://onorca.dev",
    repositoryUrl: "https://github.com/stablyai/orca",
    installHint: "Install Orca (brew install --cask stablyai/orca/orca); its agent hooks report state for the sessions it runs.",
    summary: "Orca runs agent CLIs in terminals inside git worktrees; Scout reads its agent state and types into its terminals. It is not a Scout harness.",
  },
  {
    id: "t3-orchestrator",
    label: "T3 Orchestrator",
    roles: ["agent_host", "agent_state_surface", "orchestrator"],
    repositoryUrl: "https://github.com/leonaaardob/t3-orchestrator",
    installHint: "Configure a T3 connection on the Scout broker, then inspect or attach a T3 thread with scout integration t3.",
    summary: "T3 owns project boards, card workflows, and agent threads; Scout links that context and routes work through the thread's execution provider.",
  },
] as const;

export function scoutHostIntegrationById(
  id: string,
): ScoutHostIntegration | undefined {
  return SCOUT_HOST_INTEGRATIONS.find((host) => host.id === id);
}

export function scoutHostIntegrationHasRole(
  host: ScoutHostIntegration,
  role: ScoutHostIntegrationRole,
): boolean {
  return host.roles.includes(role);
}
