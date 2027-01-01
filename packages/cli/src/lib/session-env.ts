/**
 * Pure session-id and harness extraction from coding-agent / Scout environment
 * variables. Kept in a zero-dependency module so lightweight CLI commands
 * (such as `brief`, `show`, and `post`) do not pull the full runtime barrel.
 */

const TRUTHY = new Set(["1", "true", "yes", "on"]);
const FALSY = new Set(["0", "false", "no", "off"]);

export type CallerHarnessName =
  | "codex"
  | "claude"
  | "antigravity"
  | "opencode"
  | "grok"
  | "kimi"
  | "pi"
  | "flue"
  | "devin"
  | "hermes"
  | "cursor";

const HARNESS_ALIASES: Readonly<Record<string, CallerHarnessName>> = {
  codex: "codex",
  claude: "claude",
  "claude-code": "claude",
  antigravity: "antigravity",
  "antigravity-acp": "antigravity",
  agy: "antigravity",
  opencode: "opencode",
  "opencode-acp": "opencode",
  oc: "opencode",
  grok: "grok",
  "grok-acp": "grok",
  kimi: "kimi",
  "kimi-acp": "kimi",
  "kimi-code": "kimi",
  pi: "pi",
  flue: "flue",
  devin: "devin",
  "devin-acp": "devin",
  hermes: "hermes",
  cursor: "cursor",
  "cursor-acp": "cursor",
  "cursor-agent": "cursor",
};

function firstNonEmpty(env: NodeJS.ProcessEnv, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const value = env[key]?.trim();
    if (value) return value;
  }
  return undefined;
}

function isTruthyFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return Boolean(normalized && TRUTHY.has(normalized));
}

function isActiveFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return Boolean(normalized && !FALSY.has(normalized));
}

const HARNESS_SESSION_KEYS: Readonly<Record<CallerHarnessName, readonly string[]>> = {
  codex: ["CODEX_THREAD_ID", "OPENSCOUT_CODEX_THREAD_ID", "CODEX_SESSION_ID"],
  claude: ["CLAUDE_CODE_SESSION_ID", "CLAUDE_SESSION_ID", "CLAUDE_CODE_REMOTE_SESSION_ID"],
  antigravity: ["ANTIGRAVITY_CONVERSATION_ID", "SHELLEY_CONVERSATION_ID"],
  opencode: ["OPENCODE_SESSION_ID"],
  grok: ["GROK_SESSION_ID"],
  kimi: ["KIMI_SESSION_ID", "KIMI_CODE_SESSION_ID"],
  pi: ["PI_SESSION_ID"],
  flue: ["FLUE_SESSION_ID"],
  devin: ["DEVIN_SESSION_ID"],
  hermes: ["HERMES_SESSION_ID"],
  cursor: [],
};

const FALLBACK_SESSION_HARNESS_ORDER: readonly CallerHarnessName[] = [
  "codex",
  "claude",
  "antigravity",
  "opencode",
  "grok",
  "kimi",
  "pi",
  "flue",
  "devin",
  "hermes",
];

function detectActiveHarnessFlag(env: NodeJS.ProcessEnv): CallerHarnessName | undefined {
  if (isTruthyFlag(env.ANTIGRAVITY_AGENT)) return "antigravity";
  if (isActiveFlag(env.GROK_AGENT)) return "grok";
  if (isTruthyFlag(env.CURSOR_AGENT)) return "cursor";
  if (
    isTruthyFlag(env.CLAUDECODE)
    || isTruthyFlag(env.CLAUDE_CODE_CHILD_SESSION)
    || isTruthyFlag(env.CLAUDE_CODE_REMOTE)
  ) {
    return "claude";
  }
  if (isTruthyFlag(env.OPENCODE)) return "opencode";
  if (isActiveFlag(env.KIMI_AGENT)) return "kimi";
  if (isActiveFlag(env.PI_AGENT) || isActiveFlag(env.PI_CODING_AGENT)) return "pi";
  if (isActiveFlag(env.FLUE_AGENT)) return "flue";
  if (isActiveFlag(env.DEVIN_AGENT)) return "devin";
  if (isActiveFlag(env.HERMES_AGENT)) return "hermes";
  return undefined;
}

export function normalizeCallerHarness(raw: string | undefined): CallerHarnessName | undefined {
  const normalized = raw?.trim().toLowerCase();
  return normalized ? HARNESS_ALIASES[normalized] : undefined;
}

/**
 * Resolve the calling session's `{ sessionId, harness }` from process env.
 *
 * When Scout or the active harness explicitly identifies which harness runs
 * the turn (`OPENSCOUT_HARNESS` or an active harness flag like `CLAUDECODE=1`),
 * never pick a leaked session id belonging to a different harness (for example
 * `CODEX_THREAD_ID` inherited from an outer shell or pre-existing tmux server).
 */
export function resolveCallerSessionEnv(env: NodeJS.ProcessEnv): {
  sessionId?: string;
  harness?: CallerHarnessName;
} {
  const explicitScoutSession = env.OPENSCOUT_SESSION_ID?.trim() || undefined;
  const pinnedHarness = normalizeCallerHarness(env.OPENSCOUT_HARNESS);
  if (pinnedHarness) {
    const sessionId = explicitScoutSession ?? firstNonEmpty(env, HARNESS_SESSION_KEYS[pinnedHarness]);
    return {
      ...(sessionId ? { sessionId } : {}),
      harness: pinnedHarness,
    };
  }

  const activeHarness = detectActiveHarnessFlag(env);
  if (activeHarness) {
    const sessionId = explicitScoutSession ?? firstNonEmpty(env, HARNESS_SESSION_KEYS[activeHarness]);
    return {
      ...(sessionId ? { sessionId } : {}),
      harness: activeHarness,
    };
  }

  for (const harness of FALLBACK_SESSION_HARNESS_ORDER) {
    const nativeId = firstNonEmpty(env, HARNESS_SESSION_KEYS[harness]);
    if (nativeId) {
      return {
        sessionId: explicitScoutSession ?? nativeId,
        harness,
      };
    }
  }

  return explicitScoutSession ? { sessionId: explicitScoutSession } : {};
}

export function resolveExplicitSessionId(env: NodeJS.ProcessEnv): string | null {
  return resolveCallerSessionEnv(env).sessionId ?? null;
}

export type CallerHarnessClaim = { harness: CallerHarnessName; sessionId?: string };

/**
 * Every harness this environment speaks for, unlike `resolveCallerSessionEnv`,
 * which picks one. A harness started inside another inherits its parent's ids,
 * so more than one claim means the environment alone cannot say who is calling.
 */
export function callerHarnessClaims(env: NodeJS.ProcessEnv): {
  explicitSessionId?: string;
  pinnedHarness?: CallerHarnessName;
  claims: CallerHarnessClaim[];
} {
  const explicitSessionId = env.OPENSCOUT_SESSION_ID?.trim() || undefined;
  const pinnedHarness = normalizeCallerHarness(env.OPENSCOUT_HARNESS);
  const activeHarness = detectActiveHarnessFlag(env);
  const claims: CallerHarnessClaim[] = [];
  for (const harness of Object.keys(HARNESS_SESSION_KEYS) as CallerHarnessName[]) {
    const sessionId = firstNonEmpty(env, HARNESS_SESSION_KEYS[harness]);
    if (sessionId) claims.push({ harness, sessionId });
    else if (harness === pinnedHarness || harness === activeHarness) claims.push({ harness });
  }
  return {
    ...(explicitSessionId ? { explicitSessionId } : {}),
    ...(pinnedHarness ? { pinnedHarness } : {}),
    claims,
  };
}
