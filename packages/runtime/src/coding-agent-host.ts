import type { RuntimeEnv } from "./portable-types.js";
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

const CODING_AGENT_HARNESS_ALIASES: Readonly<Record<string, VendorCodingAgentHarness>> = {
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

/** Normalize any launchable harness id, alias, or open-standard slug (e.g. `claude-code_2.1_agent`) to its canonical coding-agent harness. */
export function normalizeCodingAgentHarness(
  value: string | null | undefined,
): VendorCodingAgentHarness | null {
  const normalized = value?.trim().toLowerCase();
  if (!normalized) return null;
  const direct = CODING_AGENT_HARNESS_ALIASES[normalized];
  if (direct) return direct;
  const stripped = normalized
    .replace(/\.(?:[cm]?js|ts)$/u, "")
    .replace(/(?:[_-]\d+(?:\.\d+)*)?[_-]agent$/u, "")
    .replace(/[_-]cli$/u, "");
  if (stripped && CODING_AGENT_HARNESS_ALIASES[stripped]) {
    return CODING_AGENT_HARNESS_ALIASES[stripped]!;
  }
  const head = stripped.split(/[\s/_]/u)[0];
  if (head && CODING_AGENT_HARNESS_ALIASES[head]) {
    return CODING_AGENT_HARNESS_ALIASES[head]!;
  }
  return null;
}

export type CodingAgentHostMatch = {
  harness: CodingAgentHarness;
  /** Env var or protocol field that triggered detection — shown in scout whoami for transparency. */
  signal: string;
};

export type CodingAgentDetectionHint = {
  standard: "env" | "osc7501" | "osc7577" | "scout";
  signal: string;
  example: string;
  detail: string;
};

/**
 * Actionable hints for coding-agent harnesses and terminal hosts.
 * Surfaced in `scout whoami --json` (and text output when a harness is not yet detected)
 * so new harnesses can adopt open standards without hardcoding Scout-specific logic.
 */
export const CODING_AGENT_DETECTION_HINTS: readonly CodingAgentDetectionHint[] = [
  {
    standard: "env",
    signal: "AI_AGENT / AGENT",
    example: "AI_AGENT=grok",
    detail: "Open environment convention: export AI_AGENT or AGENT with your harness slug (e.g. claude, codex, grok, opencode, kimi, pi, cursor, devin, antigravity, flue, hermes).",
  },
  {
    standard: "osc7501",
    signal: "OSC 7501 program_status (app=)",
    example: "ESC ] 7501 ; state=working:app=grok ESC \\",
    detail: "Open terminal program-status protocol (Rex and compatible terminals): emit app=<harness> so terminals and Scout detect the harness and working/blocked state cleanly.",
  },
  {
    standard: "osc7577",
    signal: "OSC 7577 program_resume",
    example: "ESC ] 7577 ; pid=<pid>:time=<unix>:argv=<b64>:mac=<sha256> ESC \\",
    detail: "Open terminal program-resume protocol: sign with OSC7577_TOKEN so terminals can restore the exact harness session across restarts.",
  },
  {
    standard: "scout",
    signal: "OPENSCOUT_HARNESS / OPENSCOUT_AGENT",
    example: "OPENSCOUT_HARNESS=grok OPENSCOUT_AGENT=<handle>",
    detail: "Scout-specific fallback when neither open env nor terminal status is available, plus optional explicit Scout sender handle.",
  },
] as const;

export type RexProgramStatusLike = {
  app?: string;
  state?: string;
  kind?: string;
};

export type RexProcessLike = {
  pid?: number;
  name?: string;
  invoked_path?: string;
  argv0?: string;
  script?: string;
};

export type RexBlockStatusLike = {
  programStatus?: readonly RexProgramStatusLike[] | null;
  foreground?: RexProcessLike | null;
  child?: RexProcessLike | null;
  ancestors?: readonly RexProcessLike[] | null;
};

function processBasename(value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  const parts = trimmed.split(/[\\/]/u);
  const last = parts[parts.length - 1]?.trim();
  return last || null;
}

/**
 * Detect a coding-agent harness from Rex open-standard block telemetry:
 * 1. OSC 7501 `program_status` records (`app=<harness>`), innermost/latest first.
 * 2. Rex block process inspection (`foreground`, `child`, `ancestors`).
 */
export function detectCodingAgentFromRexStatus(
  status: RexBlockStatusLike | null | undefined,
): CodingAgentHostMatch | null {
  if (!status) return null;
  const records = status.programStatus ?? [];
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const app = records[i]?.app;
    const harness = normalizeCodingAgentHarness(app);
    if (harness) {
      return { harness, signal: "REX_OSC7501_APP" };
    }
  }
  const processes: Array<RexProcessLike | null | undefined> = [
    status.foreground,
    status.child,
    ...(status.ancestors ?? []),
  ];
  for (const proc of processes) {
    if (!proc) continue;
    for (const candidate of [proc.invoked_path, proc.argv0, proc.script, proc.name]) {
      const base = processBasename(candidate);
      const harness = normalizeCodingAgentHarness(base);
      if (harness) {
        return { harness, signal: "REX_PROCESS" };
      }
    }
  }
  return null;
}

type HarnessSignal = {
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

function detectHerdrManagedHarness(env: RuntimeEnv): VendorCodingAgentHarness | null {
  if (
    !isTruthyFlag(env.HERDR_ENV)
    || !hasNonEmpty(env.HERDR_PANE_ID)
    || !hasNonEmpty(env.HERDR_AGENT_NAME)
  ) {
    return null;
  }
  return normalizeCodingAgentHarness(env.HERDR_AGENT);
}

/** Vendor-documented subprocess/host signals for the coding-agent harnesses Scout routes.
 *  Order matters: Scout binding wins, then Herdr, then vendor-native signals, then OPENSCOUT_HARNESS. */
const VENDOR_HARNESS_SIGNALS: HarnessSignal[] = [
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

/** Identify which coding-agent harness host spawned this shell, if any. */
export function detectCodingAgentHost(
  env: RuntimeEnv = process.env,
): CodingAgentHostMatch | null {
  if (hasNonEmpty(env.OPENSCOUT_AGENT)) {
    return { harness: "scout", signal: "OPENSCOUT_AGENT" };
  }
  if (isTruthyFlag(env.OPENSCOUT_MANAGED_AGENT)) {
    return { harness: "scout", signal: "OPENSCOUT_MANAGED_AGENT" };
  }
  const herdrHarness = detectHerdrManagedHarness(env);
  if (herdrHarness) {
    return { harness: herdrHarness, signal: "HERDR_AGENT_NAME" };
  }
  const openAiAgent = normalizeCodingAgentHarness(env.AI_AGENT);
  if (openAiAgent) {
    return { harness: openAiAgent, signal: "AI_AGENT" };
  }
  const openAgent = normalizeCodingAgentHarness(env.AGENT);
  if (openAgent) {
    return { harness: openAgent, signal: "AGENT" };
  }
  for (const entry of VENDOR_HARNESS_SIGNALS) {
    if (entry.matches(env)) {
      return { harness: entry.harness, signal: entry.signal };
    }
  }
  const scoutHarness = normalizeCodingAgentHarness(env.OPENSCOUT_HARNESS);
  if (scoutHarness) {
    return { harness: scoutHarness, signal: "OPENSCOUT_HARNESS" };
  }
  return null;
}

/** True when the current process looks like a coding-agent host rather than a
 *  human operator shell. */
export function isCodingAgentHost(env: RuntimeEnv = process.env): boolean {
  return detectCodingAgentHost(env) !== null;
}
