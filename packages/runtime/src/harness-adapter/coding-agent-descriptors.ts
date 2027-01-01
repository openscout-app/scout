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

function signal(harness: CodingAgentHarness, key: string, test = hasNonEmpty): CodingAgentHostSignalDescriptor {
  return { harness, signal: key, matches: env => test(env[key]) };
}

/**
 * Vendor-documented subprocess/host signals for the coding-agent harnesses Scout routes.
 * Order matters: Scout binding wins, then Herdr, then vendor-native signals, then OPENSCOUT_HARNESS.
 */
export const VENDOR_HARNESS_SIGNALS: readonly CodingAgentHostSignalDescriptor[] = [
  signal("antigravity", "ANTIGRAVITY_AGENT", isTruthyFlag),
  signal("antigravity", "ANTIGRAVITY_CONVERSATION_ID"),
  // Grok Bot (com.anysphere.sand) runs on an Anysphere/Cursor shell that sets
  // CURSOR_AGENT=1, so detect Grok signals before Cursor to avoid misattribution.
  signal("grok", "GROK_AGENT", isActiveAgentFlag),
  signal("grok", "GROK_SESSION_ID"),
  {
    harness: "grok",
    signal: "__CFBundleIdentifier",
    matches: (env) => env.__CFBundleIdentifier?.trim().toLowerCase() === "com.anysphere.sand",
  },
  signal("cursor", "CURSOR_AGENT", isTruthyFlag),
  signal("claude", "CLAUDECODE", isTruthyFlag),
  signal("claude", "CLAUDE_CODE_CHILD_SESSION", isTruthyFlag),
  signal("claude", "CLAUDE_CODE_REMOTE", isTruthyFlag),
  signal("claude", "CLAUDE_CODE_SESSION_ID"),
  signal("claude", "CLAUDE_SESSION_ID"),
  signal("claude", "CLAUDE_CODE_REMOTE_SESSION_ID"),
  signal("codex", "CODEX_THREAD_ID"),
  signal("codex", "OPENSCOUT_CODEX_THREAD_ID"),
  signal("codex", "CODEX_CI", isTruthyFlag),
  signal("codex", "CODEX_SANDBOX"),
  signal("opencode", "OPENCODE", isTruthyFlag),
  signal("opencode", "OPENCODE_CLIENT"),
  signal("opencode", "OPENCODE_SESSION_ID"),
  signal("kimi", "KIMI_AGENT", isActiveAgentFlag),
  signal("kimi", "KIMI_SESSION_ID"),
  signal("kimi", "KIMI_CODE_SESSION_ID"),
  signal("pi", "PI_AGENT", isActiveAgentFlag),
  signal("pi", "PI_CODING_AGENT", isActiveAgentFlag),
  signal("pi", "PI_SESSION_ID"),
  signal("flue", "FLUE_AGENT", isActiveAgentFlag),
  signal("flue", "FLUE_SESSION_ID"),
  signal("devin", "DEVIN_AGENT", isActiveAgentFlag),
  signal("devin", "DEVIN_SESSION_ID"),
  {
    // Devin CLI exports CHISEL_SESSION_DB (its session database path) into the
    // shells it spawns. Require a devin-scoped value so an unrelated chisel
    // variable cannot misattribute the host.
    harness: "devin",
    signal: "CHISEL_SESSION_DB",
    matches: (env) => env.CHISEL_SESSION_DB?.includes("devin") ?? false,
  },
  signal("hermes", "HERMES_AGENT", isActiveAgentFlag),
  signal("hermes", "HERMES_SESSION_ID"),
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
