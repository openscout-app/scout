import { harnessAuthModel } from "@openscout/agent-sessions/auth";
import type {
  AgentHarness,
  InvocationExecutionPreference,
  ScoutReservedRuntimeProfileId,
} from "@openscout/protocol";

import type {
  HarnessCatalogEntry,
  HarnessCatalogSupport,
  HarnessReadinessConfig,
  HarnessRequirement,
} from "../harness-catalog.js";

export type DirectLocalAgentTransport =
  | "codex_app_server"
  | "claude_stream_json"
  | "pi_rpc"
  | "grok_acp"
  | "kimi_acp"
  | "cursor_acp"
  | "opencode_acp"
  | "antigravity_acp"
  | "devin_acp";

export const DIRECT_LOCAL_AGENT_TRANSPORTS: ReadonlySet<string> = new Set<DirectLocalAgentTransport>([
  "codex_app_server",
  "claude_stream_json",
  "pi_rpc",
  "grok_acp",
  "kimi_acp",
  "cursor_acp",
  "opencode_acp",
  "antigravity_acp",
  "devin_acp",
]);

export function isDirectLocalAgentTransport(
  transport: string | null | undefined,
): transport is DirectLocalAgentTransport {
  return typeof transport === "string" && DIRECT_LOCAL_AGENT_TRANSPORTS.has(transport);
}

/** Local agent harnesses supported by runtime routing without loading adapters. */
export const SUPPORTED_LOCAL_AGENT_HARNESS_IDS: readonly AgentHarness[] = [
  "claude",
  "codex",
  "grok",
  "grok-acp",
  "kimi",
  "pi",
  "cursor",
  "opencode",
  "devin",
  "antigravity",
];

export interface BrokerRuntimeProfile {
  /** A reserved profile id, or a user profile's id when `source` is `user`. */
  id: ScoutReservedRuntimeProfileId | (string & {});
  displayName: string;
  supportsReasoningEffort: boolean;
  /** `user` for a profile from the user's runtime presets; absent for reserved profiles. */
  source?: "user";
  execution: InvocationExecutionPreference & { session: "new" };
}

export const BROKER_RUNTIME_PROFILES: Readonly<
  Record<ScoutReservedRuntimeProfileId, BrokerRuntimeProfile>
> = {
  antigravity: {
    id: "antigravity",
    displayName: "Antigravity",
    supportsReasoningEffort: true,
    execution: { harness: "antigravity", session: "new" },
  },
  carbon: {
    id: "carbon",
    displayName: "Carbon",
    supportsReasoningEffort: true,
    execution: { harness: "antigravity", model: "gemini-4-carbon", session: "new" },
  },
  neon: {
    id: "neon",
    displayName: "Neon",
    supportsReasoningEffort: true,
    execution: { harness: "antigravity", model: "gemini-4-neon", session: "new" },
  },
  fable: {
    id: "fable",
    displayName: "Fable",
    supportsReasoningEffort: true,
    execution: { harness: "claude", model: "fable", session: "new" },
  },
  kimi: {
    id: "kimi",
    displayName: "Kimi",
    supportsReasoningEffort: false,
    execution: { harness: "kimi", session: "new" },
  },
  grok: {
    id: "grok",
    displayName: "Grok",
    supportsReasoningEffort: false,
    execution: { harness: "grok", session: "new" },
  },
  opus: {
    id: "opus",
    displayName: "Opus",
    supportsReasoningEffort: true,
    execution: { harness: "claude", model: "opus", session: "new" },
  },
  oc: {
    id: "oc",
    displayName: "OpenCode",
    supportsReasoningEffort: false,
    execution: { harness: "opencode", session: "new" },
  },
  opencode: {
    id: "opencode",
    displayName: "OpenCode",
    supportsReasoningEffort: false,
    execution: { harness: "opencode", session: "new" },
  },
  deepseek: {
    id: "deepseek",
    displayName: "DeepSeek Flash",
    supportsReasoningEffort: false,
    execution: { harness: "opencode", model: "opencode-go/deepseek-v4.1-flash", session: "new" },
  },
  dsf: {
    id: "dsf",
    displayName: "DeepSeek Flash",
    supportsReasoningEffort: false,
    execution: { harness: "opencode", model: "opencode-go/deepseek-v4.1-flash", session: "new" },
  },
};

export const CODEX_EXECUTABLE_BINARY_NAME = "codex";

export function usesCustomCodexExecutableInventory(entryName: string): boolean {
  return entryName === "codex";
}

export const DEFAULT_HARNESS_CATALOG_SUPPORT: HarnessCatalogSupport = {
  install: true,
  workspace: false,
  collaboration: false,
  browser: false,
  files: false,
  tunnels: false,
  onboarding: true,
};
const DEFAULT_SUPPORT = DEFAULT_HARNESS_CATALOG_SUPPORT;

/**
 * Derive a readiness config from the harness auth model
 * (`@openscout/agent-sessions/auth`), so credentials are declared once and
 * both readiness and redaction read the same list.
 */
function readinessFromAuthModel(harness: string): HarnessReadinessConfig | undefined {
  const model = harnessAuthModel(harness);
  if (!model) return undefined;

  const anyOf: HarnessRequirement[] = [];
  for (const credential of model.credentials) {
    if (credential.kind === "env") {
      if (credential.readinessSignal === false) continue;
      anyOf.push({ kind: "env", key: credential.key });
    } else if (credential.kind === "file") {
      anyOf.push({
        kind: "file",
        path: credential.path,
        label: credential.label ?? credential.path,
        ...(credential.fileType ? { fileType: credential.fileType } : {}),
      });
    }
  }
  if (anyOf.length === 0) return undefined;

  return {
    anyOf,
    ...(model.login ? { loginCommand: model.login.command } : {}),
    ...(model.notReadyMessage ? { notReadyMessage: model.notReadyMessage } : {}),
  };
}

export const BUILT_IN_HARNESS_CATALOG: HarnessCatalogEntry[] = [
  {
    name: "claude",
    harness: "claude",
    label: "Claude Code",
    description: "Anthropic's CLI coding agent",
    homepage: "https://claude.ai/claude-code",
    tags: ["coding", "cli", "anthropic"],
    featured: true,
    order: 1,
    support: {
      ...DEFAULT_SUPPORT,
      workspace: true,
      collaboration: true,
    },
    install: {
      binary: "claude",
      requires: ["node"],
      macos: "npm install -g @anthropic-ai/claude-code",
      linux: "npm install -g @anthropic-ai/claude-code",
      windows: "npm install -g @anthropic-ai/claude-code",
    },
    readiness: readinessFromAuthModel("claude"),
    resume: {
      command: "claude",
      sessionFlag: "--resume",
    },
    sessionDefaults: {
      defaultTransport: "tmux",
      fallbackTransports: ["claude_stream_json"],
    },
    capabilities: ["chat", "invoke", "deliver", "summarize", "review"],
  },
  {
    name: "grok",
    harness: "grok",
    label: "Grok CLI",
    description: "xAI's interactive Grok CLI coding agent",
    homepage: "https://grok.com",
    tags: ["coding", "cli", "xai", "grok"],
    featured: true,
    order: 2,
    support: {
      ...DEFAULT_SUPPORT,
      workspace: true,
      collaboration: true,
    },
    install: {
      binary: "grok",
      requires: ["curl"],
      macos: "curl -fsSL https://grok.com/install.sh | bash",
      linux: "curl -fsSL https://grok.com/install.sh | bash",
    },
    readiness: readinessFromAuthModel("grok"),
    resume: {
      command: "grok",
      sessionFlag: "--resume",
    },
    sessionDefaults: {
      defaultHarness: "grok-acp",
      defaultTransport: "grok_acp",
    },
    capabilities: ["chat", "invoke", "deliver", "summarize", "review"],
    metadata: {
      invocationModel: "tmux_interactive",
    },
  },
  {
    name: "codex",
    harness: "codex",
    label: "Codex",
    description: "OpenAI's CLI coding agent",
    homepage: "https://github.com/openai/codex",
    tags: ["coding", "cli", "openai"],
    featured: true,
    order: 3,
    support: {
      ...DEFAULT_SUPPORT,
      workspace: true,
      collaboration: true,
    },
    install: {
      binary: "codex",
      requires: ["node"],
      macos: "npm install -g @openai/codex",
      linux: "npm install -g @openai/codex",
      windows: "npm install -g @openai/codex",
    },
    readiness: {
      anyOf: [
        { kind: "env", key: "OPENAI_API_KEY" },
        { kind: "file", path: "~/.codex/auth.json", label: "~/.codex/auth.json", fileType: "file" },
      ],
      loginCommand: "codex login",
      notReadyMessage: "Codex is installed but not authenticated yet.",
    },
    resume: {
      command: "codex",
      sessionFlag: "resume",
      cwdFlag: "-C",
    },
    sessionDefaults: {
      defaultTransport: "codex_app_server",
    },
    capabilities: ["chat", "invoke", "deliver", "review", "execute"],
  },
  {
    name: "grok-acp",
    harness: "grok-acp",
    label: "Grok ACP",
    description: "xAI's Grok CLI coding agent over ACP",
    homepage: "https://docs.x.ai/build/overview",
    tags: ["coding", "cli", "xai", "acp"],
    featured: true,
    order: 3,
    support: {
      ...DEFAULT_SUPPORT,
      workspace: true,
      collaboration: true,
      files: true,
    },
    install: {
      binary: "grok",
      macos: "curl -fsSL https://x.ai/cli/install.sh | bash",
      linux: "curl -fsSL https://x.ai/cli/install.sh | bash",
      windows: "irm https://x.ai/cli/install.ps1 | iex",
    },
    readiness: readinessFromAuthModel("grok-acp"),
    sessionDefaults: {
      defaultTransport: "grok_acp",
    },
    capabilities: ["chat", "invoke", "deliver", "review", "execute"],
    metadata: {
      adapterType: "grok-acp",
      transport: "acp_stdio",
    },
  },
  {
    name: "kimi",
    harness: "kimi",
    label: "Kimi Code",
    description: "Kimi Code CLI coding agent over ACP",
    homepage: "https://www.kimi.com/code/docs/en/",
    tags: ["coding", "cli", "kimi", "moonshot", "acp"],
    featured: true,
    order: 4,
    support: {
      ...DEFAULT_SUPPORT,
      workspace: true,
      collaboration: true,
      files: true,
    },
    install: {
      binary: "kimi",
      requires: ["curl"],
      macos: "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash",
      linux: "curl -fsSL https://code.kimi.com/kimi-code/install.sh | bash",
      windows: "irm https://code.kimi.com/kimi-code/install.ps1 | iex",
    },
    readiness: {
      anyOf: [
        { kind: "file", path: "~/.kimi-code/credentials", label: "~/.kimi-code/credentials", fileType: "directory" },
      ],
      loginCommand: "kimi login",
      notReadyMessage: "Kimi Code is installed but still needs a cached login from kimi login.",
    },
    sessionDefaults: {
      defaultTransport: "kimi_acp",
    },
    capabilities: ["chat", "invoke", "deliver", "review", "execute"],
    metadata: {
      adapterType: "kimi-acp",
      transport: "acp_stdio",
    },
  },
  {
    name: "opencode",
    harness: "opencode",
    // `oc` is a short handle for this harness. `opencode2` is deliberately NOT
    // an alias: product-V2 is a breaking /api + SSE integration (separate
    // `opencode-v2` adapter against the registered `opencode2` service), not a
    // spelling of V1-over-ACP. A route asking for it must fail closed until V2
    // is a distinct, routable harness.
    aliases: ["oc"],
    label: "OpenCode",
    description: "OpenCode's coding agent over ACP, fronting many model vendors via OpenCode Zen",
    homepage: "https://opencode.ai/docs/",
    tags: ["coding", "cli", "opencode", "acp"],
    featured: true,
    order: 4,
    support: {
      ...DEFAULT_SUPPORT,
      workspace: true,
      collaboration: true,
      files: true,
    },
    install: {
      binary: "opencode",
      requires: ["curl"],
      macos: "curl -fsSL https://opencode.ai/install | bash",
      linux: "curl -fsSL https://opencode.ai/install | bash",
      windows: "irm https://opencode.ai/install.ps1 | iex",
    },
    readiness: readinessFromAuthModel("opencode"),
    resume: {
      command: "opencode",
      sessionFlag: "--session",
    },
    sessionDefaults: {
      defaultTransport: "opencode_acp",
    },
    capabilities: ["chat", "invoke", "deliver", "review", "execute"],
    metadata: {
      adapterType: "opencode-acp",
      transport: "acp_stdio",
    },
  },
  {
    name: "cursor",
    harness: "cursor",
    label: "Cursor CLI",
    description: "Cursor's coding agent over its official ACP stdio interface",
    homepage: "https://cursor.com/docs/cli/acp",
    tags: ["coding", "cli", "cursor", "acp"],
    featured: true,
    order: 4,
    support: {
      ...DEFAULT_SUPPORT,
      workspace: true,
      collaboration: true,
      files: true,
    },
    install: {
      binary: "cursor-agent",
      requires: ["curl"],
      macos: "curl -fsSL https://cursor.com/install | bash",
      linux: "curl -fsSL https://cursor.com/install | bash",
      windows: "irm 'https://cursor.com/install?win32=true' | iex",
      verify: "cursor-agent --version >/dev/null 2>&1",
    },
    readiness: {
      healthcheckCommand: "cursor-agent status >/dev/null 2>&1",
      loginCommand: "cursor-agent login",
      notReadyMessage: "Cursor CLI is installed but still needs cursor-agent login or CURSOR_API_KEY.",
    },
    sessionDefaults: {
      defaultTransport: "cursor_acp",
    },
    capabilities: ["chat", "invoke", "deliver", "review", "execute"],
    metadata: {
      adapterType: "cursor-acp",
      transport: "acp_stdio",
    },
  },
  {
    name: "antigravity",
    harness: "antigravity",
    aliases: ["agy", "antigravity-acp"],
    label: "Google Antigravity",
    description: "Google's Antigravity CLI over the Agent Client Protocol",
    homepage: "https://antigravity.google/docs/ide/extensions/acp",
    tags: ["coding", "cli", "google", "gemini", "acp"],
    featured: true,
    order: 4,
    support: { ...DEFAULT_SUPPORT, workspace: true, collaboration: true, files: true },
    install: {
      binary: "agy",
      macos: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
      linux: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
    },
    readiness: {
      loginCommand: "agy acp --login",
      healthcheckCommand: "agy models",
    },
    resume: {
      command: "agy",
      sessionFlag: "--resume",
    },
    // ACP is the primary blessed transport for Antigravity; tmux stays available on request.
    sessionDefaults: { defaultTransport: "antigravity_acp", fallbackTransports: ["tmux"] },
    capabilities: ["chat", "invoke", "deliver", "execute"],
    metadata: { adapterType: "antigravity-acp", transport: "acp_stdio" },
  },
  {
    name: "devin",
    harness: "devin",
    label: "Devin",
    description: "Cognition's Devin CLI coding agent over ACP",
    homepage: "https://docs.devin.ai/cli",
    tags: ["coding", "cli", "devin", "cognition", "acp"],
    featured: true,
    order: 4,
    support: {
      ...DEFAULT_SUPPORT,
      workspace: true,
      collaboration: true,
      files: true,
    },
    install: {
      binary: "devin",
      requires: ["curl"],
      macos: "brew install --cask devin-cli",
      linux: "curl -fsSL https://cli.devin.ai/install.sh | bash",
      windows: "irm https://cli.devin.ai/install.ps1 | iex",
      verify: "devin --version >/dev/null 2>&1",
    },
    readiness: readinessFromAuthModel("devin"),
    sessionDefaults: {
      defaultTransport: "devin_acp",
    },
    capabilities: ["chat", "invoke", "deliver", "review", "execute"],
    metadata: {
      adapterType: "devin-acp",
      transport: "acp_stdio",
    },
  },
  {
    name: "flue",
    harness: "flue",
    label: "Flue",
    description: "Agentic runtime and execution harness from the Astro ecosystem",
    tags: ["agent-runtime", "cli", "orchestration"],
    featured: true,
    order: 5,
    support: {
      ...DEFAULT_SUPPORT,
      workspace: true,
      collaboration: true,
      files: true,
    },
    install: {
      binary: "flue",
      requires: ["bun"],
    },
    readiness: {
      anyOf: [
        { kind: "env", key: "MINIMAX_API_KEY" },
        { kind: "env", key: "ANTHROPIC_API_KEY" },
        { kind: "env", key: "OPENAI_API_KEY" },
        { kind: "env", key: "OPENROUTER_API_KEY" },
      ],
      notReadyMessage: "Flue is installed but no provider API key is configured yet.",
    },
    capabilities: ["chat", "invoke", "deliver", "review", "execute"],
    metadata: {
      invocationModel: "runtime_managed",
    },
  },
  {
    name: "pi",
    harness: "pi",
    label: "Pi",
    description: "pi.dev's CLI coding agent with provider and extension support",
    homepage: "https://pi.dev/docs/latest/quickstart",
    tags: ["coding", "cli", "pi"],
    featured: true,
    order: 6,
    support: {
      ...DEFAULT_SUPPORT,
      workspace: true,
      collaboration: true,
      files: true,
    },
    install: {
      binary: "pi",
      requires: ["node"],
      macos: "npm install -g @earendil-works/pi-coding-agent",
      linux: "npm install -g @earendil-works/pi-coding-agent",
      windows: "npm install -g @earendil-works/pi-coding-agent",
    },
    readiness: {
      anyOf: [
        { kind: "file", path: "~/.pi/agent/auth.json", label: "~/.pi/agent/auth.json", fileType: "file" },
        { kind: "env", key: "ANTHROPIC_API_KEY" },
        { kind: "env", key: "OPENAI_API_KEY" },
        { kind: "env", key: "OPENROUTER_API_KEY" },
        { kind: "env", key: "XAI_API_KEY" },
        { kind: "env", key: "SCOUT_XAI_API_KEY" },
        { kind: "env", key: "MINIMAX_API_KEY" },
        { kind: "env", key: "GEMINI_API_KEY" },
      ],
      loginCommand: "pi /login",
      notReadyMessage: "Configure Pi with pi /login, a provider API key, or a provider extension; verify pi -p before retrying scout ask --harness pi.",
    },
    sessionDefaults: {
      defaultTransport: "pi_rpc",
    },
    resume: {
      command: "pi",
      sessionFlag: "--session",
    },
    capabilities: ["chat", "invoke", "deliver", "review", "execute"],
  },
];
