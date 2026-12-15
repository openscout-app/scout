import type { RuntimeEnv } from "./portable-types.js";
import {
  CODING_AGENT_HARNESSES,
  CODING_AGENT_HARNESS_ALIASES,
  VENDOR_HARNESS_SIGNALS,
  type CodingAgentHarness,
  type VendorCodingAgentHarness,
} from "./harness-adapter/coding-agent-descriptors.js";

const TRUTHY = new Set(["1", "true", "yes", "on"]);

export { CODING_AGENT_HARNESSES, type CodingAgentHarness, type VendorCodingAgentHarness };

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

function isTruthyFlag(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized ? TRUTHY.has(normalized) : false;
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
