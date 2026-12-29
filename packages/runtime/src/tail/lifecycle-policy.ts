import { SESSION_ACTIVE_HORIZON_MS, WHO_DEFAULT_PAGE_LIMIT } from "../local-config.js";
import type { DiscoveredProcess, DiscoveredTranscript, TailDiscoveryScope } from "./types.js";

export { SESSION_ACTIVE_HORIZON_MS, WHO_DEFAULT_PAGE_LIMIT };

/**
 * Shared, documented session discovery & lifecycle policy across all harness
 * tail sources (`antigravity`, `claude`, `codex`, `cursor`, `opencode`, `pi`,
 * `kimi`, `devin`, `grok`, `managed-agents`, `codex-cloud`), CLI listings, and
 * web agent/session views.
 *
 * Architectural contract:
 * 1. State visibility is projected strictly from on-disk files, SQLite stores,
 *    and OS file locks — never from live RPC/API polling.
 * 2. Live sessions (`in_turn`, `waiting`, or holding an `open` OS presence/fd
 *    lock) are exempt from time-window cutoffs and rank ahead of dormant
 *    history so active work never vanishes into an air pocket.
 * 3. Background watcher loops use bounded windows (`hot` 10m, `shallow` 24h,
 *    `deep` 48h), whereas full inventory scans (`scope === "all"`, `--all`)
 *    remove the age cliff completely (`null` = unbounded age).
 */

/** Fast 10-minute pulse window for high-frequency background refreshes. */
export const TAIL_HOT_DISCOVERY_WINDOW_MS = 10 * 60 * 1_000;

/** Default 24-hour working window for shallow scans. */
export const TAIL_SHALLOW_DISCOVERY_WINDOW_MS = 24 * 60 * 60 * 1_000;

/** Bounded 48-hour recovery window for hourly background watcher scans. */
export const TAIL_DEEP_DISCOVERY_WINDOW_MS = 48 * 60 * 60 * 1_000;

/**
 * Full inventory discovery (`scope === "all"`, `--all`) removes the time cliff
 * completely (`null` = unbounded age), while still honoring explicit env overrides.
 */
export const TAIL_ALL_DISCOVERY_WINDOW_MS: number | null = null;

/** Standard per-source discovery caps by scope when not overridden by env. */
export const TAIL_HOT_DISCOVERY_LIMIT = 96;
export const TAIL_SHALLOW_DISCOVERY_LIMIT = 256;
export const TAIL_DEEP_DISCOVERY_LIMIT = 512;
export const TAIL_ALL_DISCOVERY_LIMIT = 1_024;

/** Shared bounded LRU sizes for per-source transcript metadata & tool-call caches. */
export const TAIL_METADATA_CACHE_LIMIT = 512;
export const TAIL_TOOL_CALL_STATE_LIMIT = 512;

/** Documented default page limits for web `/agents` surfaces. */
export const AGENTS_DIRECTORY_PAGE_SIZE = 100;
export const AGENTS_HOME_FEED_RECENT_REPLY_LIMIT = 60;
export const AGENTS_HOME_FEED_RECENT_WINDOW_MS = TAIL_SHALLOW_DISCOVERY_WINDOW_MS;

export type ProjectedSessionLifecycle =
  | "in_turn"
  | "waiting"
  | "open"
  | "idle"
  | "done";

export function readPositiveIntEnvVars(
  names: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): number | null {
  for (const name of names) {
    const raw = env[name]?.trim();
    if (!raw) continue;
    const parsed = Number.parseInt(raw, 10);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return null;
}

/**
 * Resolve the discovery age window (in ms) for `scope`, or `null` when unbounded
 * (`scope === "all"` without an explicit `OPENSCOUT_TAIL_*_DISCOVERY_WINDOW_MS` override).
 */
export function resolveTailDiscoveryWindowMs(
  scope: TailDiscoveryScope = "shallow",
  defaults: { hot?: number; shallow?: number; deep?: number; all?: number | null } = {},
  env: NodeJS.ProcessEnv = process.env,
): number | null {
  const scopedEnv = `OPENSCOUT_TAIL_${scope.toUpperCase()}_DISCOVERY_WINDOW_MS`;
  const explicit = readPositiveIntEnvVars([scopedEnv, "OPENSCOUT_TAIL_DISCOVERY_WINDOW_MS"], env);
  if (explicit !== null) return explicit;
  if (scope === "hot") return defaults.hot ?? TAIL_HOT_DISCOVERY_WINDOW_MS;
  if (scope === "deep") return defaults.deep ?? TAIL_DEEP_DISCOVERY_WINDOW_MS;
  if (scope === "all") return defaults.all !== undefined ? defaults.all : TAIL_ALL_DISCOVERY_WINDOW_MS;
  return defaults.shallow ?? TAIL_SHALLOW_DISCOVERY_WINDOW_MS;
}

/**
 * Resolve an absolute mtime cutoff timestamp (in ms) for `scope`.
 * Returns `0` when the scope is unbounded (`windowMs === null`).
 */
export function resolveTailDiscoveryCutoffMs(
  scope: TailDiscoveryScope = "shallow",
  options: {
    now?: number;
    defaults?: { hot?: number; shallow?: number; deep?: number; all?: number | null };
    env?: NodeJS.ProcessEnv;
  } = {},
): number {
  const windowMs = resolveTailDiscoveryWindowMs(scope, options.defaults, options.env);
  if (windowMs === null) return 0;
  const now = options.now ?? Date.now();
  return Math.max(0, now - windowMs);
}

/**
 * Resolve the discovery row cap for `scope`, honoring `OPENSCOUT_TAIL_*_DISCOVERY_LIMIT`.
 */
export function resolveTailDiscoveryLimit(
  scope: TailDiscoveryScope = "shallow",
  defaults: { hot?: number; shallow?: number; deep?: number; all?: number } = {},
  env: NodeJS.ProcessEnv = process.env,
): number {
  const scopedEnv = `OPENSCOUT_TAIL_${scope.toUpperCase()}_DISCOVERY_LIMIT`;
  const explicit = readPositiveIntEnvVars([scopedEnv, "OPENSCOUT_TAIL_DISCOVERY_LIMIT"], env);
  if (explicit !== null) return explicit;
  if (scope === "hot") return defaults.hot ?? TAIL_HOT_DISCOVERY_LIMIT;
  if (scope === "deep") return defaults.deep ?? TAIL_DEEP_DISCOVERY_LIMIT;
  if (scope === "all") return defaults.all ?? TAIL_ALL_DISCOVERY_LIMIT;
  return defaults.shallow ?? TAIL_SHALLOW_DISCOVERY_LIMIT;
}

/**
 * Collect all native session IDs proven open by live processes (supporting both
 * single-session `nativeSessionId` and multi-lock `nativeSessionIds`).
 */
export function collectLiveProcessSessionIds(
  processes: readonly DiscoveredProcess[],
  source?: string,
): Set<string> {
  const ids = new Set<string>();
  for (const proc of processes) {
    if (source && proc.source !== source) continue;
    if (Array.isArray(proc.nativeSessionIds)) {
      for (const id of proc.nativeSessionIds) {
        if (typeof id === "string" && id.trim()) ids.add(id.trim());
      }
    }
    if (typeof proc.nativeSessionId === "string" && proc.nativeSessionId.trim()) {
      ids.add(proc.nativeSessionId.trim());
    }
  }
  return ids;
}

/**
 * Whether a session is actively executing, waiting on operator input, or held
 * open by a live OS process/presence lock — making it immune to age cutoffs.
 */
export function isTailSessionLiveOrOpen(input: {
  status?: DiscoveredTranscript["status"];
  isOpen?: boolean | null;
}): boolean {
  if (input.isOpen) return true;
  return input.status === "busy" || input.status === "waiting" || input.status === "shell";
}

/**
 * Check whether a transcript passes the discovery age window (`windowMs === null` means unbounded).
 * Live/open/waiting sessions always pass regardless of file mtime.
 */
export function passesTailDiscoveryWindow(input: {
  mtimeMs: number;
  windowMs: number | null;
  now?: number;
  status?: DiscoveredTranscript["status"];
  isOpen?: boolean | null;
}): boolean {
  if (isTailSessionLiveOrOpen(input)) return true;
  if (input.windowMs === null) return true;
  const now = input.now ?? Date.now();
  return input.mtimeMs >= now - input.windowMs;
}

/**
 * Classify a session into Scout's opinionated 5-tier lifecycle purely from
 * projected disk/trace evidence.
 */
export function classifyProjectedSessionLifecycle(input: {
  status?: DiscoveredTranscript["status"];
  isOpen?: boolean | null;
  mtimeMs: number;
  now?: number;
  activeHorizonMs?: number;
}): ProjectedSessionLifecycle {
  if (input.status === "waiting") return "waiting";
  if (input.status === "busy" || input.status === "shell") return "in_turn";
  if (input.isOpen) return "open";
  const now = input.now ?? Date.now();
  const horizon = input.activeHorizonMs ?? SESSION_ACTIVE_HORIZON_MS;
  return input.mtimeMs >= now - horizon ? "idle" : "done";
}

export function lifecycleSortRank(row: Pick<DiscoveredTranscript, "status" | "isOpen">): number {
  if (row.status === "waiting") return 0;
  if (row.status === "busy" || row.status === "shell") return 1;
  if (row.isOpen) return 2;
  return 3;
}

/**
 * Sort discovered transcripts so live (`waiting`, `busy`, `open`) rows always
 * precede dormant historical rows before applying `limit`.
 */
export function sortAndBoundDiscoveredTranscripts<T extends Pick<DiscoveredTranscript, "mtimeMs" | "status" | "isOpen">>(
  rows: readonly T[],
  limit: number,
): T[] {
  return [...rows]
    .sort((left, right) => {
      const rankDelta = lifecycleSortRank(left) - lifecycleSortRank(right);
      if (rankDelta !== 0) return rankDelta;
      return right.mtimeMs - left.mtimeMs;
    })
    .slice(0, limit);
}
