import type { RuntimeEnv } from "../portable-types.js";

const TRUTHY = new Set(["1", "true", "yes", "on"]);
const FALSY = new Set(["0", "false", "no", "off"]);

export const CODING_AGENT_HARNESSES = [
  "scout",
  "cursor",
  "claude",
  "codex",
  "grok",
  "devin",
  "kimi",
  "opencode",
  "flue",
  "pi",
  "antigravity",
  "hermes",
] as const;

export type CodingAgentHarness = typeof CODING_AGENT_HARNESSES[number];
export type VendorCodingAgentHarness = Exclude<CodingAgentHarness, "scout">;

export const CODING_AGENT_HARNESS_ALIASES: Readonly<Record<string, VendorCodingAgentHarness>> = {
  cursor: "cursor",
  "cursor-acp": "cursor",
  "cursor-agent": "cursor",
  claude: "claude",
  "claude-code": "claude",
  codex: "codex",
  grok: "grok",
  "grok-acp": "grok",
  devin: "devin",
  "devin-acp": "devin",
  kimi: "kimi",
  "kimi-acp": "kimi",
  "kimi-code": "kimi",
  opencode: "opencode",
  "opencode-acp": "opencode",
  oc: "opencode",
  flue: "flue",
  pi: "pi",
  antigravity: "antigravity",
  "antigravity-acp": "antigravity",
  agy: "antigravity",
  hermes: "hermes",
};

/** Default harness id for named Scout launch profiles. */
export const PROFILE_DEFAULT_HARNESS: Readonly<Record<string, string>> = {
  opus: "claude",
  fable: "claude",
  kimi: "kimi",
  grok: "grok",
  carbon: "antigravity",
  neon: "antigravity",
  antigravity: "antigravity",
  opencode: "opencode",
  oc: "opencode",
};

/** The harness whose model family names (`sonnet`) launch the newest model of that family. */
export const MODEL_FAMILY_ALIAS_HARNESS: CodingAgentHarness = "claude";

/** Harnesses that name the paying provider at the start of a model id. */
export const PROVIDER_IN_MODEL_ID_HARNESSES: ReadonlySet<string> = new Set<CodingAgentHarness>(["opencode", "pi"]);

export type CodingAgentHostSignalDescriptor = {
  harness: CodingAgentHarness;
  signal: string;
  matches: (env: RuntimeEnv) => boolean;
};

function isTruthyFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized ? TRUTHY.has(normalized) : false;
}

function isActiveAgentFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return Boolean(normalized && !FALSY.has(normalized));
}

function hasNonEmpty(value: string | undefined): boolean {
  return Boolean(value?.trim());
}

/**
 * Vendor-documented subprocess/host signals for the coding-agent harnesses Scout routes.
 * Order matters: Scout binding wins, then Herdr, then vendor-native signals, then OPENSCOUT_HARNESS.
 */
export const VENDOR_HARNESS_SIGNALS: readonly CodingAgentHostSignalDescriptor[] = [
  {
    harness: "antigravity",
    signal: "ANTIGRAVITY_AGENT",
    matches: (env) => isTruthyFlag(env.ANTIGRAVITY_AGENT),
  },
  {
    harness: "antigravity",
    signal: "ANTIGRAVITY_CONVERSATION_ID",
    matches: (env) => hasNonEmpty(env.ANTIGRAVITY_CONVERSATION_ID),
  },
  // Grok Bot (com.anysphere.sand) runs on an Anysphere/Cursor shell that sets
  // CURSOR_AGENT=1, so detect Grok signals before Cursor to avoid misattribution.
  {
    harness: "grok",
    signal: "GROK_AGENT",
    matches: (env) => isActiveAgentFlag(env.GROK_AGENT),
  },
  {
    harness: "grok",
    signal: "GROK_SESSION_ID",
    matches: (env) => hasNonEmpty(env.GROK_SESSION_ID),
  },
  {
    harness: "grok",
    signal: "__CFBundleIdentifier",
    matches: (env) => env.__CFBundleIdentifier?.trim().toLowerCase() === "com.anysphere.sand",
  },
  {
    harness: "cursor",
    signal: "CURSOR_AGENT",
    matches: (env) => isTruthyFlag(env.CURSOR_AGENT),
  },
  {
    harness: "claude",
    signal: "CLAUDECODE",
    matches: (env) => isTruthyFlag(env.CLAUDECODE),
  },
  {
    harness: "claude",
    signal: "CLAUDE_CODE_CHILD_SESSION",
    matches: (env) => isTruthyFlag(env.CLAUDE_CODE_CHILD_SESSION),
  },
  {
    harness: "claude",
    signal: "CLAUDE_CODE_REMOTE",
    matches: (env) => isTruthyFlag(env.CLAUDE_CODE_REMOTE),
  },
  {
    harness: "claude",
    signal: "CLAUDE_CODE_SESSION_ID",
    matches: (env) => hasNonEmpty(env.CLAUDE_CODE_SESSION_ID),
  },
  {
    harness: "claude",
    signal: "CLAUDE_SESSION_ID",
    matches: (env) => hasNonEmpty(env.CLAUDE_SESSION_ID),
  },
  {
    harness: "claude",
    signal: "CLAUDE_CODE_REMOTE_SESSION_ID",
    matches: (env) => hasNonEmpty(env.CLAUDE_CODE_REMOTE_SESSION_ID),
  },
  {
    harness: "codex",
    signal: "CODEX_THREAD_ID",
    matches: (env) => hasNonEmpty(env.CODEX_THREAD_ID),
  },
  {
    harness: "codex",
    signal: "OPENSCOUT_CODEX_THREAD_ID",
    matches: (env) => hasNonEmpty(env.OPENSCOUT_CODEX_THREAD_ID),
  },
  {
    harness: "codex",
    signal: "CODEX_CI",
    matches: (env) => isTruthyFlag(env.CODEX_CI),
  },
  {
    harness: "codex",
    signal: "CODEX_SANDBOX",
    matches: (env) => hasNonEmpty(env.CODEX_SANDBOX),
  },
  {
    harness: "opencode",
    signal: "OPENCODE",
    matches: (env) => isTruthyFlag(env.OPENCODE),
  },
  {
    harness: "opencode",
    signal: "OPENCODE_CLIENT",
    matches: (env) => hasNonEmpty(env.OPENCODE_CLIENT),
  },
  {
    harness: "opencode",
    signal: "OPENCODE_SESSION_ID",
    matches: (env) => hasNonEmpty(env.OPENCODE_SESSION_ID),
  },
  {
    harness: "kimi",
    signal: "KIMI_AGENT",
    matches: (env) => isActiveAgentFlag(env.KIMI_AGENT),
  },
  {
    harness: "kimi",
    signal: "KIMI_SESSION_ID",
    matches: (env) => hasNonEmpty(env.KIMI_SESSION_ID),
  },
  {
    harness: "kimi",
    signal: "KIMI_CODE_SESSION_ID",
    matches: (env) => hasNonEmpty(env.KIMI_CODE_SESSION_ID),
  },
  {
    harness: "pi",
    signal: "PI_AGENT",
    matches: (env) => isActiveAgentFlag(env.PI_AGENT),
  },
  {
    harness: "pi",
    signal: "PI_CODING_AGENT",
    matches: (env) => isActiveAgentFlag(env.PI_CODING_AGENT),
  },
  {
    harness: "pi",
    signal: "PI_SESSION_ID",
    matches: (env) => hasNonEmpty(env.PI_SESSION_ID),
  },
  {
    harness: "flue",
    signal: "FLUE_AGENT",
    matches: (env) => isActiveAgentFlag(env.FLUE_AGENT),
  },
  {
    harness: "flue",
    signal: "FLUE_SESSION_ID",
    matches: (env) => hasNonEmpty(env.FLUE_SESSION_ID),
  },
  {
    harness: "devin",
    signal: "DEVIN_AGENT",
    matches: (env) => isActiveAgentFlag(env.DEVIN_AGENT),
  },
  {
    harness: "devin",
    signal: "DEVIN_SESSION_ID",
    matches: (env) => hasNonEmpty(env.DEVIN_SESSION_ID),
  },
  {
    // Devin CLI exports CHISEL_SESSION_DB (its session database path) into the
    // shells it spawns. Require a devin-scoped value so an unrelated chisel
    // variable cannot misattribute the host.
    harness: "devin",
    signal: "CHISEL_SESSION_DB",
    matches: (env) => hasNonEmpty(env.CHISEL_SESSION_DB) && env.CHISEL_SESSION_DB!.includes("devin"),
  },
  {
    harness: "hermes",
    signal: "HERMES_AGENT",
    matches: (env) => isActiveAgentFlag(env.HERMES_AGENT),
  },
  {
    harness: "hermes",
    signal: "HERMES_SESSION_ID",
    matches: (env) => hasNonEmpty(env.HERMES_SESSION_ID),
  },
];

/**
 * Session and active-agent markers exported by coding-agent harnesses or a
 * Scout-managed parent turn into child shells. A fresh terminal or tmux pane
 * Scout opens is a new top-level session and must not inherit another
 * harness's identity from the spawning client or long-lived tmux server.
 */
export const INHERITED_HARNESS_SESSION_ENV_KEYS = [
  "CLAUDECODE",
  "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_SESSION_ID",
  "CLAUDE_SESSION_ID",
  "CLAUDE_CODE_REMOTE",
  "CLAUDE_CODE_REMOTE_SESSION_ID",
  "CLAUDE_PID",
  "CODEX_THREAD_ID",
  "CODEX_SESSION_ID",
  "OPENSCOUT_CODEX_THREAD_ID",
  "CODEX_CI",
  "CODEX_SANDBOX",
  "ANTIGRAVITY_AGENT",
  "ANTIGRAVITY_CONVERSATION_ID",
  "SHELLEY_CONVERSATION_ID",
  "GROK_AGENT",
  "GROK_SESSION_ID",
  "CURSOR_AGENT",
  "OPENCODE",
  "OPENCODE_CLIENT",
  "OPENCODE_SESSION_ID",
  "KIMI_AGENT",
  "KIMI_SESSION_ID",
  "KIMI_CODE_SESSION_ID",
  "PI_AGENT",
  "PI_CODING_AGENT",
  "PI_SESSION_ID",
  "FLUE_AGENT",
  "FLUE_SESSION_ID",
  "DEVIN_AGENT",
  "DEVIN_SESSION_ID",
  "CHISEL_SESSION_DB",
  "HERMES_AGENT",
  "HERMES_SESSION_ID",
  "OPENSCOUT_AGENT",
  "OPENSCOUT_MANAGED_AGENT",
  "OPENSCOUT_HARNESS",
  "OPENSCOUT_SESSION_ID",
  "OPENSCOUT_CREW_ROLE",
  "OPENSCOUT_REPLY_CONTEXT",
  "TRACEPARENT",
  "TRACESTATE",
] as const;
