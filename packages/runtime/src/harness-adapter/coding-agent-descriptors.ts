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
