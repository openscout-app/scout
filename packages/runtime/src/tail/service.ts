import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { basename } from "node:path";
import { TailReplayBuffer, type TailReplayCapture } from "./replay-buffer.js";
import { TranscriptWatches } from "./transcript-files.js";
import { open, stat, type FileHandle } from "node:fs/promises";
import type { Stats } from "node:fs";
import { StringDecoder } from "node:string_decoder";

import { redactSecrets, redactSecretsDeep, registeredSecretCount } from "@openscout/agent-sessions/secret-redaction";

import {
  findAntigravityPendingToolCall,
  findClaudePendingToolCall,
  formatAntigravityWaitingFor,
} from "@openscout/agent-sessions";
import {
  readAntigravitySessionRecords,
  type AntigravitySessionRecord,
} from "../antigravity-session-records.js";
import { readClaudeSessionRecords, type ClaudeSessionRecord } from "../claude-session-records.js";

import { AntigravitySource, antigravityIdFromLogPath } from "./antigravity-source.js";
import { ClaudeSource } from "./claude-source.js";
import { withProcessListPass } from "./discover.js";
import {
  readLineTranscriptUsage,
  TAIL_SESSION_USAGE_MAX_REFS,
  TAIL_SESSION_USAGE_REQUEST_BYTES,
  usageFromEvents,
  type TailSessionUsage,
  type TailSessionUsageReply,
} from "./session-usage.js";
import { CodexSource, literalShellWrites } from "./codex-source.js";
import { CursorSource } from "./cursor-source.js";
import { DevinSource } from "./devin-source.js";
import { GrokSource } from "./grok-source.js";
import { KimiSource } from "./kimi-source.js";
import { OpenCodeTailSource } from "./opencode-source.js";
import { ManagedAgentsSource } from "./managed-agents-source.js";
import { CodexCloudSource } from "./codex-cloud-source.js";
import { PiSource } from "./pi-source.js";
import { compareTailTimes, normalizedFilterSet, tailEventMatchesSessionRef, tailLineKey } from "./recent-filter.js";
import { sessionRegistryKey } from "./registry.js";
import { replayTranscript, type KeptReplay, type TranscriptReplay } from "./transcript-replay.js";
import { parsedEventsToArray } from "./types.js";
import { joinSessionModels, withSessionModels } from "./session-model.js";
import type {
  DiscoveredProcess,
  DiscoveredTranscript,
  DiscoverySnapshot,
  TailDiscoveryOptions,
  TailDiscoveryScope,
  TailDiscoveryIssue,
  TailEvent,
  TailEventKind,
  TailContext,
  TailPendingToolCall,
  AnyTranscriptSource as TranscriptSource,
} from "./types.js";

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

const DEFAULT_TAIL_POLL_INTERVAL_MS = 10_000;
const DEFAULT_HOT_DISCOVERY_INTERVAL_MS = 60_000;
const TAIL_POLL_INTERVAL_MS = readPositiveIntEnv(
  "OPENSCOUT_TAIL_POLL_INTERVAL_MS",
  DEFAULT_TAIL_POLL_INTERVAL_MS,
);
const TAIL_FS_WATCH_DEBOUNCE_MS = readPositiveIntEnv(
  "OPENSCOUT_TAIL_FS_WATCH_DEBOUNCE_MS",
  100,
);
const TAIL_MAX_FS_WATCHERS = readPositiveIntEnv(
  "OPENSCOUT_TAIL_MAX_FS_WATCHERS",
  64,
);
// FSEvents can defer changes to an open rollout until close. Keep the
// existing limit of four visible writers. Their vnode notices
// wake the ordinary incremental reader without repeatedly checking metadata.
const OPEN_LOG_LIMIT = process.platform === "darwin" && process.versions.bun ? 4 : 0;
const TAIL_FS_WATCH_ENABLED = process.env.OPENSCOUT_TAIL_FS_WATCH !== "0";
const HOT_DISCOVERY_INTERVAL_MS = readPositiveIntEnv(
  "OPENSCOUT_TAIL_HOT_DISCOVERY_INTERVAL_MS",
  DEFAULT_HOT_DISCOVERY_INTERVAL_MS,
);
const DISCOVERY_CACHE_MAX_AGE_MS = readPositiveIntEnv(
  "OPENSCOUT_TAIL_DISCOVERY_CACHE_MAX_AGE_MS",
  HOT_DISCOVERY_INTERVAL_MS,
);
const SHALLOW_DISCOVERY_INTERVAL_MS = readPositiveIntEnv("OPENSCOUT_TAIL_SHALLOW_DISCOVERY_INTERVAL_MS", 10 * 60_000);
const DEEP_DISCOVERY_INTERVAL_MS = readPositiveIntEnv("OPENSCOUT_TAIL_DEEP_DISCOVERY_INTERVAL_MS", 60 * 60_000);
const PER_SESSION_BUFFER_LIMIT = 2_000;
/** Sessions that keep a buffer of their own. A quieter one has its transcript and the aggregate buffer. */
const SESSION_BUFFER_COUNT_LIMIT = readPositiveIntEnv("OPENSCOUT_TAIL_SESSION_BUFFER_LIMIT", 512);
/** Event ids one line watcher remembers. It reads each line once, so only a harness's own repeats matter. */
const WATCHER_EMITTED_ID_LIMIT = 20_000;
const AGGREGATE_BUFFER_LIMIT = 10_000;
// Assistant output drives the operator inbox. Keep it in an independent ring
// so a tool-heavy fleet cannot evict a completed reply from the generic tail.
const ASSISTANT_BUFFER_LIMIT = 10_000;
const QUIET_EVENT_COALESCE_WINDOW_MS = readPositiveIntEnv("OPENSCOUT_TAIL_QUIET_EVENT_COALESCE_WINDOW_MS", 5_000);
const QUIET_EVENT_COALESCE_MAX_KEYS = readPositiveIntEnv("OPENSCOUT_TAIL_QUIET_EVENT_COALESCE_MAX_KEYS", 2_000);
const RAW_MAX_DEPTH = 5;
const RAW_MAX_STRING_LEN = 1_000;
// Conversation turns (assistant replies and user prompts) read their full text
// from raw.content in Classic Sessions (tail-observe.ts), so give top-level
// message content a generous cap instead of chopping replies mid-paragraph at 1k.
const RAW_MAX_MESSAGE_CONTENT_LEN = 64_000;
const RAW_MAX_ARRAY_ITEMS = 25;
const RAW_MAX_OBJECT_KEYS = 50;
const RECENT_TRANSCRIPT_READ_BYTES = 512 * 1024;
const WATCHER_READ_BYTES = readPositiveIntEnv(
  "OPENSCOUT_TAIL_WATCHER_READ_BYTES",
  512 * 1024,
);
const WATCHER_DRAIN_BYTES = Math.max(
  WATCHER_READ_BYTES,
  readPositiveIntEnv("OPENSCOUT_TAIL_WATCHER_DRAIN_BYTES", 4 * 1024 * 1024),
);
const WATCHER_PUMP_CONCURRENCY = readPositiveIntEnv(
  "OPENSCOUT_TAIL_WATCHER_PUMP_CONCURRENCY",
  16,
);
const SESSION_TRANSCRIPT_READ_BYTES = 8 * 1024 * 1024;
// A completed reply can precede thousands of verbose tool-result records.
// Keep the cold inbox scan bounded, but large enough for 12k ~1 KiB records.
const RECENT_TRANSCRIPT_KIND_SCAN_READ_BYTES = 32 * 1024 * 1024;
const RECENT_TRANSCRIPT_LINES_PER_FILE = 200;
// A normal watched replay opens at most four 512 KiB windows at a time.
// Unwatched reads can grow to 8 MiB each. A targeted scan can reach 32 MiB.
const RECENT_WATCHED_BATCH = 4;
const RECENT_ARCHIVE_BATCH = 2;
const RECENT_TRANSCRIPT_MAX_FILES = readPositiveIntEnv("OPENSCOUT_TAIL_RECENT_TRANSCRIPT_MAX_FILES", 24);
// The broker's projection reducer needs a bounded catch-up after restart, but
// the public firehose must retain its live-only startup semantics. Reconcile a
// small newest-first slice per source directly to internal subscribers.
const INTERNAL_RECONCILE_SESSIONS_PER_SOURCE = readPositiveIntEnv(
  "OPENSCOUT_TAIL_INTERNAL_RECONCILE_SESSIONS_PER_SOURCE",
  12,
);
const INTERNAL_RECONCILE_LINES_PER_SESSION = readPositiveIntEnv(
  "OPENSCOUT_TAIL_INTERNAL_RECONCILE_LINES_PER_SESSION",
  128,
);
const INTERNAL_RECONCILE_READ_BYTES = readPositiveIntEnv(
  "OPENSCOUT_TAIL_INTERNAL_RECONCILE_READ_BYTES",
  256 * 1024,
);
// Internal materialization does not justify stat'ing every cold transcript at
// firehose cadence forever. Recently changing watchers stay hot; cold watchers
// are sampled in a bounded round-robin batch. Public subscribers retain the
// broad live view, but at the relaxed Tail cadence rather than a UI-frame pace.
const INTERNAL_HOT_WATCHER_WINDOW_MS = readPositiveIntEnv(
  "OPENSCOUT_TAIL_INTERNAL_HOT_WATCHER_WINDOW_MS",
  60_000,
);
const INTERNAL_IDLE_WATCHER_INTERVAL_MS = readPositiveIntEnv(
  "OPENSCOUT_TAIL_INTERNAL_IDLE_WATCHER_INTERVAL_MS",
  15_000,
);
const INTERNAL_IDLE_WATCHER_BATCH_SIZE = readPositiveIntEnv(
  "OPENSCOUT_TAIL_INTERNAL_IDLE_WATCHER_BATCH_SIZE",
  32,
);
const INTERNAL_ACTIVE_STALE_AFTER_MS = readPositiveIntEnv(
  "OPENSCOUT_TAIL_INTERNAL_ACTIVE_STALE_AFTER_MS",
  30 * 60_000,
);
const INTERNAL_STALE_CONFIRMATION_COUNT = 2;
const AUTHORITATIVE_MISSING_CONFIRMATION_COUNT = 2;
const INTERNAL_PERSISTED_OBSERVED_SEED_LIMIT = readPositiveIntEnv(
  "OPENSCOUT_TAIL_PERSISTED_OBSERVED_SEED_LIMIT",
  4_096,
);
const NATIVE_TAIL_SOURCES = new Set<TranscriptSource["name"]>(["grok", "kimi", "opencode", "cursor", "antigravity"]);
const TRANSCRIPT_REPLAY_MEMO_MAX_ENTRIES = readPositiveIntEnv("OPENSCOUT_TAIL_REPLAY_MEMO_MAX_ENTRIES", 256);
/** What all replay entries may hold together, in events; the entry count alone does not bound memory. */
const TRANSCRIPT_REPLAY_MEMO_MAX_EVENTS = readPositiveIntEnv("OPENSCOUT_TAIL_REPLAY_MEMO_MAX_EVENTS", 100_000);
const TRANSCRIPT_REPLAY_ACTIVE_GRACE_MS = readPositiveIntEnv("OPENSCOUT_TAIL_REPLAY_MEMO_ACTIVE_GRACE_MS", 2_000);

type TranscriptReplayMemo = {
  events: TailEvent[];
  fingerprint: string;
  staleSinceMs?: number;
  /** Parsed lines the next replay continues from, for a source that allows it. */
  kept: KeptReplay | null;
};
type TranscriptReplayDependencyFingerprint = {
  size: number;
  mtimeMs: number;
};
const transcriptReplayMemo = new Map<string, TranscriptReplayMemo>();
const transcriptReplayInFlight = new Map<string, Promise<TailEvent[]>>();

let transcriptReplayMemoEvents = 0;

/** A kept line without an event is a few numbers, so it counts for a small part of one. */
const KEPT_LINES_PER_EVENT = 16;

function transcriptReplayWeight(memo: TranscriptReplayMemo): number {
  return memo.events.length + Math.ceil((memo.kept?.lines.length ?? 0) / KEPT_LINES_PER_EVENT);
}

function forgetTranscriptReplay(cacheKey: string): void {
  const memo = transcriptReplayMemo.get(cacheKey);
  if (!memo) return;
  transcriptReplayMemoEvents -= transcriptReplayWeight(memo);
  transcriptReplayMemo.delete(cacheKey);
}

/** Keep a replay, dropping the oldest ones past either bound. The newest always stays. */
function rememberTranscriptReplay(cacheKey: string, memo: TranscriptReplayMemo): void {
  forgetTranscriptReplay(cacheKey);
  transcriptReplayMemo.set(cacheKey, memo);
  transcriptReplayMemoEvents += transcriptReplayWeight(memo);
  for (const oldest of transcriptReplayMemo.keys()) {
    if (
      transcriptReplayMemo.size <= TRANSCRIPT_REPLAY_MEMO_MAX_ENTRIES
      && transcriptReplayMemoEvents <= TRANSCRIPT_REPLAY_MEMO_MAX_EVENTS
    ) break;
    if (oldest === cacheKey) break;
    forgetTranscriptReplay(oldest);
  }
}

function resetTranscriptReplayMemo(): void {
  transcriptReplayMemo.clear();
  transcriptReplayMemoEvents = 0;
  transcriptReplayInFlight.clear();
}

type Subscriber = (event: TailEvent) => void;
type InternalSubscriber = (event: TailEvent) => void;

/** @internal Marker consumed only by the observed-session reducer. */
export const INTERNAL_TAIL_SESSION_OFFLINE_SUMMARY = "session lifecycle · confirmed offline";
/** @internal Marker consumed only by the observed-session reducer. */
export const INTERNAL_TAIL_SESSION_STALLED_SUMMARY = "session lifecycle · confirmed stale";

/**
 * Broker-projection identity used to restore lifecycle authority after a
 * runtime restart. Callers must supply the complete bounded set of persisted
 * transient-active observed rows, newest first or with `lastActivityAt` set.
 *
 * @internal This is projection reconciliation metadata, not a public tail API.
 */
export type PersistedActiveObservedSessionSeed = {
  source: string;
  sourceSessionId: string;
  lastActivityAt: number;
  project?: string | null;
  projectRoot?: string | null;
  cwd?: string | null;
};

export type PersistedObservedSessionSeedResult = {
  seeded: number;
  dropped: number;
};

type PersistedObservedSessionLifecycle = {
  seed: PersistedActiveObservedSessionSeed;
  missingAuthoritativePasses: number;
  lifecycleNotification: "none" | "stalled" | "offline";
};

type Watcher = {
  source: TranscriptSource;
  process: DiscoveredProcess;
  transcript: DiscoveredTranscript;
  transcriptPath: string;
  offset: number;
  lineCounter: number;
  carry: string;
  decoder: StringDecoder;
  emittedEventIds: Set<string>;
  state: Record<string, unknown>;
  lastPumpAt: number;
  lastAttemptAt: number;
  lastObservedChangeAt: number;
  lastKnownSize: number;
  lastKnownMtimeMs: number;
  missingAuthoritativePasses: number;
  staleObservations: number;
  lifecycleNotification: "none" | "stalled" | "offline";
  internalObserved: boolean;
  lastInternalEvent: TailEvent | null;
  pumpInFlight: Promise<void> | null;
  changedDuringPump?: boolean;
  openLogListener?: () => void;
  fsDebounceTimer: ReturnType<typeof setTimeout> | null;
  /** Set for a store-backed session: the file to watch in place of the transcript path. */
  storeWatchPath?: string | null;
  /** Set when initial internal reconciliation failed transiently and must retry as internal-only. */
  pendingInternalReconcile?: boolean;
};

// Each source's events carry the model its session runs (see session-model.ts).
const sources: TranscriptSource[] = [AntigravitySource, GrokSource, KimiSource, ClaudeSource, CodexSource, CursorSource, OpenCodeTailSource, PiSource, DevinSource, ManagedAgentsSource, CodexCloudSource]
  .map((source) => withSessionModels(source));

const watchers = new Map<string, Watcher>(); // key = `${source}:${transcriptPath}` (one watcher per file, regardless of how many processes share it)
const aggregateBuffer = new TailReplayBuffer(AGGREGATE_BUFFER_LIMIT);
const assistantBuffer: TailEvent[] = [];
const perSessionBuffer = new Map<string, TailEvent[]>();
const subscribers = new Set<Subscriber>();
// Broker-owned reducers consume the normalized stream independently of the
// demand-driven public firehose. Keep this listener set private to the runtime
// implementation: internal consumers must not affect public subscription
// counts, and public idle teardown must not stop their tail loop.
const internalSubscribers = new Set<InternalSubscriber>();
const watcherPumpQueue: Array<() => void> = [];
let activeWatcherPumps = 0;
const knownTranscripts = new Map<string, DiscoveredTranscript>();
// This registry is deliberately distinct from `watchers`: it is restored from
// SQLite projection rows and therefore retains lifecycle authority for a
// session whose transcript disappeared while the broker was offline.
const persistedObservedSessions = new Map<string, PersistedObservedSessionLifecycle>();
const quietEventLastSeen = new Map<string, number>();
let pollTimer: ReturnType<typeof setInterval> | null = null;
let stopDiscoveryPasses: (() => void) | undefined;
let discoveryInFlight: Promise<DiscoverySnapshot> | null = null;
let lastDiscovery: DiscoverySnapshot | null = null;
let readOnlyAllDiscoveryInFlight: Promise<DiscoverySnapshot> | null = null;
let lastReadOnlyAllDiscovery: DiscoverySnapshot | null = null;
const READ_ONLY_ALL_DISCOVERY_CACHE_TTL_MS = 5_000;
const fileWatches = new TranscriptWatches<Watcher>(TAIL_MAX_FS_WATCHERS, watcher => {
  // A parent notification may be a replacement. Transfer the open-file
  // observer to the current inode. The ordinary pump also handles deletion.
  if (watcher.openLogListener) {
    watchOpenLog(watcher, false);
    watchOpenLog(watcher, true);
  }
  scheduleFsTriggeredPump(watcher);
});

function watchOpenLog(watcher: Watcher, needed: boolean): void {
  if (needed === Boolean(watcher.openLogListener)) return;
  if (!needed) {
    watcher.openLogListener?.();
    watcher.openLogListener = undefined;
    return;
  }
  let stop: (() => void) | undefined;
  const release = () => stop?.();
  watcher.openLogListener = release;
  // Import the platform adapter only for a selected live file. The
  // public client and harness entry points also load this service.
  void import("./darwin-file-events.js").then(async ({ observeOpenWrites }) => {
    if (watcher.openLogListener !== release) return;
    const detach = await observeOpenWrites(watcher.transcriptPath, () => {
      if (watcher.openLogListener === release) scheduleFsTriggeredPump(watcher);
    });
    if (watcher.openLogListener === release) stop = detach;
    else detach();
  }).catch(() => {
    // A missing file or descriptor limit leaves normal recovery in place.
    if (watcher.openLogListener === release) watcher.openLogListener = undefined;
  });
}

function detachWatcherFsWatch(watcher: Watcher): void {
  watcher.changedDuringPump = false;
  watchOpenLog(watcher, false);
  if (watcher.fsDebounceTimer) {
    clearTimeout(watcher.fsDebounceTimer);
    watcher.fsDebounceTimer = null;
  }
  fileWatches.remove(watcher);
}

// A notification can arrive after the active read captured its file size.
// Coalesce the burst without letting a second read race the first one.
function pumpAfterChange(watcher: Watcher): void {
  if (watcher.pumpInFlight) watcher.changedDuringPump = true;
  else void pumpWatcher(watcher);
}

function scheduleFsTriggeredPump(watcher: Watcher): void {
  if (watcher.fsDebounceTimer) return;
  watcher.fsDebounceTimer = setTimeout(() => {
    watcher.fsDebounceTimer = null;
    if (publicSubscriberCount() === 0 && internalSubscribers.size === 0) return;
    pumpAfterChange(watcher);
  }, TAIL_FS_WATCH_DEBOUNCE_MS);
  watcher.fsDebounceTimer.unref?.();
}

function attachWatcherFsWatch(watcher: Watcher): void {
  if (TAIL_FS_WATCH_ENABLED) fileWatches.add(watcher);
}

function reconcileFsWatchers(): void {
  if (!TAIL_FS_WATCH_ENABLED) return;
  if (publicSubscriberCount() === 0 && internalSubscribers.size === 0) {
    for (const watcher of watchers.values()) detachWatcherFsWatch(watcher);
    return;
  }
  const ranked = [...watchers.values()].sort((left, right) => (
    right.lastObservedChangeAt - left.lastObservedChangeAt
    || right.lastKnownMtimeMs - left.lastKnownMtimeMs
  ));
  fileWatches.reconcile(ranked);
  let slots = publicSubscriberCount() ? Math.min(OPEN_LOG_LIMIT, TAIL_MAX_FS_WATCHERS) : 0;
  const hotSince = Date.now() - INTERNAL_HOT_WATCHER_WINDOW_MS;
  for (const watcher of ranked) {
    const needed = slots > 0 && watcher.source.name === "codex" && watcher.lastObservedChangeAt >= hotSince;
    watchOpenLog(watcher, needed);
    if (needed) slots--;
  }
}

function emptyDiscoverySnapshot(): DiscoverySnapshot {
  return {
    generatedAt: Date.now(),
    readStatus: { initialized: false, scope: null, sources: sources.map(source => ({ harness: source.name, availability: "not_scanned", processes: "not_scanned" })) },
    processes: [],
    transcripts: [],
    totals: {
      total: 0,
      scoutManaged: 0,
      hudsonManaged: 0,
      unattributed: 0,
      transcripts: 0,
    },
  };
}

const ATTRIBUTION_RANK: Record<DiscoveredProcess["harness"], number> = {
  "scout-managed": 3,
  "hudson-managed": 2,
  unattributed: 1,
};

/**
 * Pick the best-attributed process to represent a transcript file.
 * Prefer Scout-managed > Hudson-managed > native; tie-break by lowest pid
 * (typically the earliest/root process in a fanout).
 */
function pickPrimaryProcess(procs: DiscoveredProcess[]): DiscoveredProcess {
  return procs.reduce((best, candidate) => {
    const bestRank = ATTRIBUTION_RANK[best.harness] ?? 0;
    const candRank = ATTRIBUTION_RANK[candidate.harness] ?? 0;
    if (candRank > bestRank) return candidate;
    if (candRank === bestRank && candidate.pid < best.pid) return candidate;
    return best;
  });
}

function virtualPidForPath(path: string): number {
  let hash = 2166136261;
  for (let i = 0; i < path.length; i++) {
    hash ^= path.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return -((hash >>> 0) % 900_000 + 1_000);
}

function processMatchesTranscriptSession(proc: DiscoveredProcess, sessionId: string | null): boolean | undefined {
  if (Array.isArray(proc.nativeSessionIds)) {
    return sessionId !== null && proc.nativeSessionIds.includes(sessionId);
  }
  if (proc.nativeSessionId !== undefined) {
    return proc.nativeSessionId !== null && proc.nativeSessionId === sessionId;
  }
  return undefined;
}

function processForTranscript(
  transcript: DiscoveredTranscript,
  processes: DiscoveredProcess[],
): DiscoveredProcess {
  const cwd = transcript.cwd?.trim();
  const matches = processes.filter((proc) => {
    if (proc.source !== transcript.source) return false;
    const bySession = processMatchesTranscriptSession(proc, transcript.sessionId);
    return bySession !== undefined ? bySession : Boolean(cwd && proc.cwd === cwd);
  });
  if (matches.length > 0) return pickPrimaryProcess(matches);

  return {
    pid: virtualPidForPath(transcript.transcriptPath),
    ppid: 0,
    command: `${transcript.source} transcript`,
    etime: "0",
    cwd: transcript.cwd,
    harness: transcript.harness,
    parentChain: [],
    source: transcript.source,
  };
}

function trimRawString(value: string, maxLen = RAW_MAX_STRING_LEN): string {
  if (value.length <= maxLen) return value;
  return `${value.slice(0, maxLen)}... [truncated ${value.length - maxLen} chars]`;
}

function compactRawValue(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return trimRawString(redactSecrets(value));
  if (value == null || typeof value !== "object") return value;
  if (depth >= RAW_MAX_DEPTH) return "[truncated depth]";

  if (Array.isArray(value)) {
    const out = value.slice(0, RAW_MAX_ARRAY_ITEMS).map((entry) => compactRawValue(entry, depth + 1));
    if (value.length > RAW_MAX_ARRAY_ITEMS) {
      out.push(`[truncated ${value.length - RAW_MAX_ARRAY_ITEMS} items]`);
    }
    return out;
  }

  const entries = Object.entries(value as Record<string, unknown>);
  const out: Record<string, unknown> = {};
  for (const [key, entry] of entries.slice(0, RAW_MAX_OBJECT_KEYS)) {
    out[key] = compactRawValue(entry, depth + 1);
  }
  if (entries.length > RAW_MAX_OBJECT_KEYS) {
    out.__truncatedKeys = entries.length - RAW_MAX_OBJECT_KEYS;
  }
  return out;
}

function compactEventRaw(event: TailEvent): unknown {
  if (!event.raw) return event.raw;
  const raw = compactRawValue(event.raw);
  if (event.source === "codex" && event.kind === "tool-result" &&
      raw && typeof raw === "object" && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    // This field belongs to Scout. Never forward a transcript-provided hint.
    delete record.scoutShellWrites;
    const writes = literalShellWrites(event);
    if (writes.length) record.scoutShellWrites = writes;
  }
  if (
    (event.kind === "assistant" || event.kind === "user") &&
    typeof event.raw === "object" && !Array.isArray(event.raw) &&
    typeof (event.raw as Record<string, unknown>).content === "string" &&
    raw && typeof raw === "object" && !Array.isArray(raw)
  ) {
    (raw as Record<string, unknown>).content = trimRawString(
      redactSecrets((event.raw as Record<string, unknown>).content as string),
      RAW_MAX_MESSAGE_CONTENT_LEN,
    );
  }
  return raw;
}

function compactEvent(event: TailEvent, compactRaw: (event: TailEvent) => unknown = compactEventRaw): TailEvent {
  const summary = redactSecrets(event.summary);
  const base = event.prompt ? { ...event, prompt: redactSecretsDeep(event.prompt) } : event;
  if (!event.raw) return summary === event.summary ? base : { ...base, summary };
  return {
    ...base,
    summary,
    raw: compactRaw(event),
  };
}

const replayedRaws = new WeakMap<object, { kind: TailEventKind; secrets: number; raw: unknown }>();

/**
 * compactEventRaw for an event a replay keeps between reads, whose `raw` is
 * the same object each time. A credential registered since is still scrubbed.
 */
function compactReplayedRaw(event: TailEvent): unknown {
  if (!event.raw || typeof event.raw !== "object") return compactEventRaw(event);
  const secrets = registeredSecretCount();
  const known = replayedRaws.get(event.raw);
  if (known && known.kind === event.kind && known.secrets === secrets) return known.raw;
  const raw = compactEventRaw(event);
  replayedRaws.set(event.raw, { kind: event.kind, secrets, raw });
  return raw;
}

/**
 * Whole-file parsers (parseFile) bypass compactEvent; scrub registered
 * credentials from their events before they reach buffers and HTTP reads.
 */
function redactTailEvent(event: TailEvent): TailEvent {
  return {
    ...event,
    summary: redactSecrets(event.summary),
    ...(event.prompt ? { prompt: redactSecretsDeep(event.prompt) } : {}),
    ...(event.raw ? { raw: redactSecretsDeep(event.raw) } : {}),
  };
}

const GROK_QUIET_PHASES = new Set([
  "streaming_reasoning",
  "streaming_text",
  "tool_execution",
  "permission_prompt",
]);

function normalizedSummary(event: TailEvent): string {
  return event.summary.trim().toLowerCase();
}

function quietTailEventKey(event: TailEvent): string | null {
  const summary = normalizedSummary(event);
  if (!summary) return null;

  if (event.source === "grok") {
    if (summary === "first token") return `${event.source}:${event.sessionId}:first-token`;
    if (summary.startsWith("loop ")) return `${event.source}:${event.sessionId}:loop`;
    if (!summary.startsWith("phase ·")) return null;
    const phase = summary.slice("phase ·".length).trim();
    return GROK_QUIET_PHASES.has(phase)
      ? `${event.source}:${event.sessionId}:phase:${phase}`
      : null;
  }

  if (event.source !== "codex") return null;

  if (event.kind === "tool-result") {
    if (summary.startsWith("-> chunk id:")) return `${event.source}:${event.sessionId}:tool-result-chunk`;
    if (/^->\s+wall time:/u.test(summary)) return `${event.source}:${event.sessionId}:tool-result-wall-time`;
    if (summary.includes("_end ·")) return `${event.source}:${event.sessionId}:tool-result-end`;
    if (summary.startsWith("->")) return `${event.source}:${event.sessionId}:tool-result-arrow`;
    return null;
  }

  if (event.kind !== "system") return null;
  if (summary === "user_message") return `${event.source}:${event.sessionId}:user-message-meta`;
  if (summary === "agent_message") return `${event.source}:${event.sessionId}:agent-message-meta`;
  if (summary === "[reasoning]") return `${event.source}:${event.sessionId}:reasoning-marker`;
  if (summary.startsWith("turn context")) return `${event.source}:${event.sessionId}:turn-context`;
  if (summary.startsWith("tokens ·")) return `${event.source}:${event.sessionId}:tokens`;
  if (summary.startsWith("session ")) return `${event.source}:${event.sessionId}:session-meta`;
  return null;
}

function pruneQuietTailCoalescer(now: number): void {
  if (quietEventLastSeen.size <= QUIET_EVENT_COALESCE_MAX_KEYS) return;
  const cutoff = now - QUIET_EVENT_COALESCE_WINDOW_MS * 4;
  for (const [key, seenAt] of quietEventLastSeen) {
    if (seenAt < cutoff) quietEventLastSeen.delete(key);
  }
  if (quietEventLastSeen.size <= QUIET_EVENT_COALESCE_MAX_KEYS) return;
  for (const key of quietEventLastSeen.keys()) {
    quietEventLastSeen.delete(key);
    if (quietEventLastSeen.size <= QUIET_EVENT_COALESCE_MAX_KEYS) break;
  }
}

function shouldCoalesceQuietTailEvent(event: TailEvent): boolean {
  const key = quietTailEventKey(event);
  if (!key) return false;
  const now = Number.isFinite(event.ts) ? event.ts : Date.now();
  const lastSeenAt = quietEventLastSeen.get(key);
  if (lastSeenAt != null && now - lastSeenAt < QUIET_EVENT_COALESCE_WINDOW_MS) {
    return true;
  }
  quietEventLastSeen.set(key, now);
  pruneQuietTailCoalescer(now);
  return false;
}

function pushInternalEvent(rawEvent: TailEvent): TailEvent {
  const event = compactEvent(rawEvent);
  for (const subscriber of [...internalSubscribers]) {
    try {
      subscriber(event);
    } catch {
      /* isolate internal consumer failures from transcript tailing */
    }
  }
  return event;
}

function pushEvent(rawEvent: TailEvent): TailEvent {
  // Internal consumers receive every normalized, redacted event before the
  // presentation-oriented quiet-event coalescer. Their own bounded reducer is
  // responsible for deciding whether an observation changes material state.
  const event = pushInternalEvent(rawEvent);
  if (shouldCoalesceQuietTailEvent(event)) return event;
  if (!aggregateBuffer.publish(event)) return event;
  if (event.kind === "assistant") {
    assistantBuffer.push(event);
    if (assistantBuffer.length > ASSISTANT_BUFFER_LIMIT) {
      assistantBuffer.splice(0, assistantBuffer.length - ASSISTANT_BUFFER_LIMIT);
    }
  }
  const bucket = perSessionBuffer.get(event.sessionId) ?? [];
  // Set again on every event, so the first key is the session quiet the longest.
  perSessionBuffer.delete(event.sessionId);
  perSessionBuffer.set(event.sessionId, bucket);
  while (perSessionBuffer.size > SESSION_BUFFER_COUNT_LIMIT) {
    const quietest = perSessionBuffer.keys().next().value;
    if (quietest === undefined) break;
    perSessionBuffer.delete(quietest);
  }
  bucket.push(event);
  if (bucket.length > PER_SESSION_BUFFER_LIMIT) {
    bucket.splice(0, bucket.length - PER_SESSION_BUFFER_LIMIT);
  }
  for (const subscriber of [...subscribers]) {
    try {
      subscriber(event);
    } catch {
      /* swallow subscriber errors */
    }
  }
  return event;
}

function rememberWatcherEvent(
  watcher: Watcher,
  rawEvent: TailEvent,
  delivery: "all" | "internal",
): void {
  if (watcher.emittedEventIds.has(rawEvent.id)) return;
  watcher.emittedEventIds.add(rawEvent.id);
  // A whole-file source parses every event again on each change and needs them all.
  if (!watcher.source.parseFile && watcher.emittedEventIds.size > WATCHER_EMITTED_ID_LIMIT) {
    for (const oldest of watcher.emittedEventIds) {
      watcher.emittedEventIds.delete(oldest);
      break;
    }
  }
  const event = delivery === "all"
    ? pushEvent(rawEvent)
    : pushInternalEvent(rawEvent);
  watcher.internalObserved = true;
  watcher.lastInternalEvent = event;
  watcher.staleObservations = 0;
  watcher.lifecycleNotification = "none";
  const lifecycle = persistedObservedSessions.get(
    observedSessionLifecycleKey(watcher.source.name, event.sessionId),
  );
  if (lifecycle) {
    lifecycle.missingAuthoritativePasses = 0;
    lifecycle.lifecycleNotification = "none";
  }
}

function observedSessionLifecycleKey(source: string, sourceSessionId: string): string {
  return `${source.trim()}\u0000${sourceSessionId.trim()}`;
}

function persistedSeedEvent(seed: PersistedActiveObservedSessionSeed): TailEvent {
  const source = seed.source.trim();
  const sourceSessionId = seed.sourceSessionId.trim();
  const timestamp = Number.isFinite(seed.lastActivityAt) && seed.lastActivityAt > 0
    ? seed.lastActivityAt
    : 0;
  return {
    id: `tail-persisted-seed:${source}:${sourceSessionId}:${timestamp}`,
    ts: timestamp,
    source,
    sessionId: sourceSessionId,
    pid: virtualPidForPath(`${source}:${sourceSessionId}`),
    parentPid: null,
    project: seed.project?.trim() ?? "",
    cwd: seed.cwd?.trim() || seed.projectRoot?.trim() || "",
    harness: "unattributed",
    kind: "system",
    summary: "session lifecycle · restored persisted active identity",
    raw: { reason: "persisted_active_seed" },
  };
}

function applyPersistedObservedSeedToWatcher(watcher: Watcher): void {
  if (watcher.internalObserved) return;
  const sessionId = watcher.transcript.sessionId?.trim();
  if (!sessionId) return;
  const lifecycle = persistedObservedSessions.get(
    observedSessionLifecycleKey(watcher.source.name, sessionId),
  );
  if (!lifecycle) return;
  watcher.internalObserved = true;
  watcher.lastInternalEvent = persistedSeedEvent(lifecycle.seed);
  watcher.missingAuthoritativePasses = lifecycle.missingAuthoritativePasses;
  watcher.lifecycleNotification = lifecycle.lifecycleNotification;
}

/**
 * Replace the restart lifecycle seed set with the broker projection's complete
 * bounded set of transient-active observed rows.
 *
 * The seed is metadata-only: it does not replay a synthetic event or touch the
 * public firehose. It makes current and future watchers lifecycle-eligible and
 * lets successful inventories expire identities whose files vanished while
 * the process was down.
 *
 * @internal
 */
export function replacePersistedActiveObservedSessionSeeds(
  seeds: readonly PersistedActiveObservedSessionSeed[],
): PersistedObservedSessionSeedResult {
  const byKey = new Map<string, PersistedActiveObservedSessionSeed>();
  for (const candidate of seeds) {
    const source = candidate.source.trim();
    const sourceSessionId = candidate.sourceSessionId.trim();
    if (!source || !sourceSessionId) continue;
    const lastActivityAt = Number.isFinite(candidate.lastActivityAt)
      ? Math.max(0, candidate.lastActivityAt)
      : 0;
    const seed = { ...candidate, source, sourceSessionId, lastActivityAt };
    const key = observedSessionLifecycleKey(source, sourceSessionId);
    const current = byKey.get(key);
    if (!current || seed.lastActivityAt > current.lastActivityAt) {
      byKey.set(key, seed);
    }
  }

  const retained = [...byKey.entries()]
    .sort((left, right) => (
      right[1].lastActivityAt - left[1].lastActivityAt
      || left[0].localeCompare(right[0])
    ))
    .slice(0, INTERNAL_PERSISTED_OBSERVED_SEED_LIMIT);
  const next = new Map<string, PersistedObservedSessionLifecycle>();
  for (const [key, seed] of retained) {
    const current = persistedObservedSessions.get(key);
    const refreshed = current && seed.lastActivityAt > current.seed.lastActivityAt;
    next.set(key, {
      seed,
      missingAuthoritativePasses: refreshed ? 0 : current?.missingAuthoritativePasses ?? 0,
      lifecycleNotification: refreshed ? "none" : current?.lifecycleNotification ?? "none",
    });
  }
  persistedObservedSessions.clear();
  for (const [key, lifecycle] of next) persistedObservedSessions.set(key, lifecycle);
  for (const watcher of watchers.values()) applyPersistedObservedSeedToWatcher(watcher);
  return {
    seeded: persistedObservedSessions.size,
    dropped: Math.max(0, byKey.size - persistedObservedSessions.size),
  };
}

function watcherSessionId(watcher: Watcher): string | null {
  return watcher.lastInternalEvent?.sessionId.trim()
    || watcher.transcript.sessionId?.trim()
    || null;
}

function notifyWatcherLifecycle(
  watcher: Watcher,
  reason: "missing" | "stale",
  observedAt: number,
): void {
  const nextNotification = reason === "missing" ? "offline" : "stalled";
  const sessionId = watcherSessionId(watcher);
  if (!sessionId) return;
  const lifecycleKey = observedSessionLifecycleKey(watcher.source.name, sessionId);
  const persistedLifecycle = persistedObservedSessions.get(lifecycleKey);
  if (
    !watcher.internalObserved
    || watcher.lifecycleNotification === nextNotification
    || watcher.lifecycleNotification === "offline"
    || persistedLifecycle?.lifecycleNotification === nextNotification
    || persistedLifecycle?.lifecycleNotification === "offline"
  ) return;
  watcher.lifecycleNotification = nextNotification;
  if (persistedLifecycle) {
    persistedLifecycle.lifecycleNotification = nextNotification;
  }
  pushInternalEvent({
    id: `tail-lifecycle:${watcher.source.name}:${sessionId}:${nextNotification}:${observedAt}`,
    ts: observedAt,
    source: watcher.source.name,
    sessionId,
    pid: watcher.process.pid,
    parentPid: watcher.process.ppid || null,
    project: watcher.transcript.project,
    cwd: watcher.transcript.cwd ?? watcher.process.cwd ?? "",
    harness: watcher.transcript.harness,
    kind: "system",
    summary: reason === "missing"
      ? INTERNAL_TAIL_SESSION_OFFLINE_SUMMARY
      : INTERNAL_TAIL_SESSION_STALLED_SUMMARY,
    raw: { reason },
  });
  if (nextNotification === "offline") {
    persistedObservedSessions.delete(lifecycleKey);
  }
}

function observeWatcherStaleness(watcher: Watcher, observedAt: number): void {
  if (
    watcher.lifecycleNotification !== "none"
    || !watcher.internalObserved
    || observedAt - watcher.lastObservedChangeAt < INTERNAL_ACTIVE_STALE_AFTER_MS
  ) {
    watcher.staleObservations = 0;
    return;
  }
  watcher.staleObservations++;
  if (watcher.staleObservations >= INTERNAL_STALE_CONFIRMATION_COUNT) {
    notifyWatcherLifecycle(watcher, "stale", observedAt);
  }
}

async function readNew(
  handle: FileHandle,
  fromOffset: number,
  fileSize: number,
): Promise<{ bytes: Buffer; nextOffset: number }> {
  if (fileSize <= fromOffset) {
    return { bytes: Buffer.alloc(0), nextOffset: fromOffset };
  }
  const length = Math.min(fileSize - fromOffset, WATCHER_READ_BYTES);
  const buffer = Buffer.allocUnsafe(length);
  const { bytesRead } = await handle.read(buffer, 0, length, fromOffset);
  return {
    bytes: buffer.subarray(0, bytesRead),
    nextOffset: fromOffset + bytesRead,
  };
}

async function readTranscriptText(path: string, maxBytes = RECENT_TRANSCRIPT_READ_BYTES): Promise<string> {
  let handle: FileHandle | null = null;
  try {
    const stats = await stat(path);
    if (stats.size <= 0) return "";
    const start = Math.max(0, stats.size - maxBytes);
    const length = stats.size - start;
    const buffer = Buffer.alloc(length);
    handle = await open(path, "r");
    await handle.read(buffer, 0, length, start);
    return buffer.toString("utf8");
  } catch {
    return "";
  } finally {
    await handle?.close().catch(() => {});
  }
}

type TranscriptStatus = { size: number; mtimeMs: number; store: boolean; watchPath: string | null };

/**
 * Size and mtime for change detection. A store-backed session (one SQLite
 * file for every session) reports its own rows, so one session's write does
 * not look like another's and a WAL write is seen before a checkpoint. Null
 * when the store cannot be read now; a missing file throws, as stat does.
 */
async function transcriptStatus(
  source: TranscriptSource,
  transcript: DiscoveredTranscript,
  transcriptPath: string,
): Promise<TranscriptStatus | null> {
  const store = await source.readStoreState?.({ ...transcript, transcriptPath });
  if (store === null) return null;
  if (store) return { size: store.size, mtimeMs: store.mtimeMs, store: true, watchPath: store.watchPath ?? null };
  const stats = await stat(transcriptPath);
  return { size: stats.size, mtimeMs: stats.mtimeMs, store: false, watchPath: null };
}

/** Text for a whole-file parser; a store-backed source reads its own rows. */
async function wholeFileText(
  source: TranscriptSource,
  transcript: DiscoveredTranscript,
  transcriptPath: string,
  maxBytes: number,
): Promise<string | null> {
  const store = await source.readStoreState?.({ ...transcript, transcriptPath });
  if (store === null) return null;
  if (store) return "";
  const text = await readTranscriptText(transcriptPath, maxBytes);
  return text || null;
}

async function parseWholeFile(source: TranscriptSource, text: string, ctx: TailContext, store: boolean) {
  if (store && source.parseStore) return source.parseStore(ctx);
  return source.parseFile!(text, ctx);
}

async function runWatcherPump(watcher: Watcher, observedAt: number): Promise<void> {
  let handle: FileHandle | null = null;
  watcher.lastAttemptAt = observedAt;
  try {
    const stats = await transcriptStatus(watcher.source, watcher.transcript, watcher.transcriptPath);
    // A busy or locked store: skip this tick and keep the last fingerprint and
    // lastPumpAt so cold retries are not deferred by the idle cadence window.
    if (!stats) return;
    const changed = stats.size !== watcher.lastKnownSize
      || stats.mtimeMs !== watcher.lastKnownMtimeMs;
    if (stats.store && watcher.source.parseFile) {
      watcher.storeWatchPath = stats.watchPath;
      // Rows can be rewritten in place (a streaming turn), so any change to
      // the fingerprint reparses; offset 0 is a pending forced reparse.
      if (!changed && watcher.offset > 0) {
        watcher.lastPumpAt = observedAt;
        observeWatcherStaleness(watcher, observedAt);
        return;
      }
      const raw = await parseWholeFile(watcher.source, "", {
        process: watcher.process,
        transcript: watcher.transcript,
        transcriptPath: watcher.transcriptPath,
        lineOffset: watcher.lineCounter,
        state: watcher.state,
      }, true);
      if (raw === null) {
        // Store read failed transiently: leave fingerprint, offset, and
        // lastPumpAt untouched so the next tick retries without waiting.
        return;
      }
      const events = parsedEventsToArray(raw);
      watcher.lastPumpAt = observedAt;
      watcher.lastKnownSize = stats.size;
      watcher.lastKnownMtimeMs = stats.mtimeMs;
      if (changed) {
        watcher.lastObservedChangeAt = observedAt;
        watcher.staleObservations = 0;
        watcher.lifecycleNotification = "none";
      }
      watcher.offset = Math.max(1, stats.size);
      watcher.lineCounter += Math.max(1, events.length);
      const delivery = watcher.pendingInternalReconcile ? "internal" : "all";
      watcher.pendingInternalReconcile = false;
      for (const event of events) {
        rememberWatcherEvent(watcher, event, delivery);
      }
      return;
    }
    watcher.lastPumpAt = observedAt;
    watcher.lastKnownSize = stats.size;
    watcher.lastKnownMtimeMs = stats.mtimeMs;
    if (changed) {
      watcher.lastObservedChangeAt = observedAt;
      watcher.staleObservations = 0;
      watcher.lifecycleNotification = "none";
    }
    if (stats.size < watcher.offset) {
      // File was rotated/truncated; reset.
      watcher.offset = 0;
      watcher.carry = "";
      watcher.decoder = new StringDecoder("utf8");
      watcher.emittedEventIds.clear();
    }
    if (stats.size <= watcher.offset) {
      observeWatcherStaleness(watcher, observedAt);
      return;
    }
    if (watcher.source.parseFile) {
      const text = await readTranscriptText(watcher.transcriptPath);
      watcher.offset = stats.size;
      if (!text) return;
      const events = parsedEventsToArray(watcher.source.parseFile(text, {
        process: watcher.process,
        transcript: watcher.transcript,
        transcriptPath: watcher.transcriptPath,
        lineOffset: watcher.lineCounter,
        state: watcher.state,
      }));
      watcher.lineCounter += Math.max(1, events.length);
      for (const event of events) {
        rememberWatcherEvent(watcher, event, "all");
      }
      return;
    }
    const drainEnd = Math.min(stats.size, watcher.offset + WATCHER_DRAIN_BYTES);
    while (watcher.offset < drainEnd) {
      handle = await open(watcher.transcriptPath, "r");
      const { bytes, nextOffset } = await readNew(handle, watcher.offset, drainEnd);
      await handle.close();
      handle = null;
      if (nextOffset <= watcher.offset) break;
      watcher.offset = nextOffset;
      const text = watcher.decoder.write(bytes);
      if (!text) continue;
      const combined = watcher.carry + text;
      const lines = combined.split("\n");
      watcher.carry = lines.pop() ?? "";
      for (const line of lines) {
        if (!line) continue;
        const parsed = watcher.source.parseLine(line, {
          process: watcher.process,
          transcript: watcher.transcript,
          transcriptPath: watcher.transcriptPath,
          lineOffset: watcher.lineCounter,
          state: watcher.state,
        });
        watcher.lineCounter++;
        for (const event of parsedEventsToArray(parsed)) {
          rememberWatcherEvent(watcher, event, "all");
        }
      }
    }
    if (stats.size > watcher.offset) {
      const continuation = setTimeout(() => {
        void pumpWatcher(watcher);
      }, 0);
      continuation.unref?.();
    }
  } catch {
    // File may be missing momentarily — skip this tick.
  } finally {
    await handle?.close().catch(() => {});
  }
}

function scheduleWatcherPump(run: () => Promise<void>): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const start = () => {
      activeWatcherPumps++;
      void Promise.resolve().then(run).then(resolve, reject).finally(() => {
        activeWatcherPumps--;
        watcherPumpQueue.shift()?.();
      });
    };
    if (activeWatcherPumps < WATCHER_PUMP_CONCURRENCY) {
      start();
    } else {
      watcherPumpQueue.push(start);
    }
  });
}

function pumpWatcher(watcher: Watcher, observedAt = Date.now()): Promise<void> {
  if (watcher.pumpInFlight) {
    return watcher.pumpInFlight;
  }

  const request = scheduleWatcherPump(() => {
    // Changes while waiting for a scheduler slot are already covered.
    watcher.changedDuringPump = false;
    return runWatcherPump(watcher, observedAt);
  });
  watcher.pumpInFlight = request;
  void request.finally(() => {
    if (watcher.pumpInFlight === request) {
      watcher.pumpInFlight = null;
      if (watcher.changedDuringPump) void pumpWatcher(watcher);
    }
  }).catch(() => {});
  return request;
}

function selectWatchersForCurrentDemand(now = Date.now()): Watcher[] {
  const all = [...watchers.values()];
  if (publicSubscriberCount() > 0) return all;
  if (internalSubscribers.size === 0) return [];

  const hot: Watcher[] = [];
  const coldDue: Watcher[] = [];
  for (const watcher of all) {
    if (now - watcher.lastObservedChangeAt <= INTERNAL_HOT_WATCHER_WINDOW_MS) {
      hot.push(watcher);
    } else if (now - watcher.lastPumpAt >= INTERNAL_IDLE_WATCHER_INTERVAL_MS) {
      coldDue.push(watcher);
    }
  }
  coldDue.sort((left, right) => (
    left.lastAttemptAt - right.lastAttemptAt
    || left.lastPumpAt - right.lastPumpAt
  ));
  return [...hot, ...coldDue.slice(0, INTERNAL_IDLE_WATCHER_BATCH_SIZE)];
}

async function pumpWatchersForCurrentDemand(now = Date.now()): Promise<void> {
  const selected = selectWatchersForCurrentDemand(now);
  await Promise.allSettled(selected.map((watcher) => pumpWatcher(watcher, now)));
  reconcileFsWatchers();
}

async function seedTail(
  watcher: Watcher,
  options: { reconcileInternal: boolean } = { reconcileInternal: false },
): Promise<void> {
  // Seed the offset to the current end of the file so we don't replay a giant
  // historical transcript to public clients. Internal materialization may
  // replay only the bounded newest tail requested by the caller.
  let stats: TranscriptStatus | null;
  try {
    stats = await transcriptStatus(watcher.source, watcher.transcript, watcher.transcriptPath);
  } catch {
    stats = null;
  }
  if (!stats) {
    watcher.offset = 0;
    watcher.lastKnownSize = -1;
    watcher.lastKnownMtimeMs = 0;
    if (options.reconcileInternal) watcher.pendingInternalReconcile = true;
    return;
  }
  if (stats.store) watcher.storeWatchPath = stats.watchPath;

  const seededAt = Date.now();
  watcher.lastObservedChangeAt = Math.max(
    watcher.transcript.lastEventAt ?? 0,
    watcher.transcript.mtimeMs,
    stats.mtimeMs,
  );

  if (stats.store && watcher.source.parseFile) {
    if (!options.reconcileInternal) {
      watcher.offset = 0;
      watcher.lastPumpAt = seededAt;
      watcher.lastAttemptAt = seededAt;
      watcher.lastKnownSize = stats.size;
      watcher.lastKnownMtimeMs = stats.mtimeMs;
      return;
    }
    try {
      const raw = await parseWholeFile(watcher.source, "", {
        process: watcher.process,
        transcript: watcher.transcript,
        transcriptPath: watcher.transcriptPath,
        lineOffset: 0,
        state: watcher.state,
      }, true);
      if (raw === null) {
        // Transient store contention during initial reconciliation: keep offset
        // and fingerprint uncommitted so the next pump retries as internal-only.
        watcher.offset = 0;
        watcher.lastKnownSize = -1;
        watcher.lastKnownMtimeMs = 0;
        watcher.pendingInternalReconcile = true;
        return;
      }
      const events = parsedEventsToArray(raw);
      watcher.pendingInternalReconcile = false;
      watcher.offset = Math.max(1, stats.size);
      watcher.lastPumpAt = seededAt;
      watcher.lastAttemptAt = seededAt;
      watcher.lastKnownSize = stats.size;
      watcher.lastKnownMtimeMs = stats.mtimeMs;
      watcher.lineCounter = Math.max(1, events.length);
      for (const event of events) rememberWatcherEvent(watcher, event, "internal");
    } catch {
      watcher.offset = 0;
      watcher.lastKnownSize = -1;
      watcher.lastKnownMtimeMs = 0;
      watcher.pendingInternalReconcile = true;
    }
    return;
  }

  watcher.offset = options.reconcileInternal || !watcher.source.parseFile
    ? stats.size
    : 0;
  watcher.lastPumpAt = seededAt;
  watcher.lastAttemptAt = seededAt;
  watcher.lastKnownSize = stats.size;
  watcher.lastKnownMtimeMs = stats.mtimeMs;

  try {
    if (options.reconcileInternal && watcher.source.parseFile) {
      const text = await wholeFileText(
        watcher.source,
        watcher.transcript,
        watcher.transcriptPath,
        INTERNAL_RECONCILE_READ_BYTES,
      );
      if (text === null) return;
      const events = parsedEventsToArray(watcher.source.parseFile(text, {
        process: watcher.process,
        transcript: watcher.transcript,
        transcriptPath: watcher.transcriptPath,
        lineOffset: 0,
        state: watcher.state,
      }));
      watcher.lineCounter = Math.max(1, events.length);
      for (const event of events) rememberWatcherEvent(watcher, event, "internal");
      return;
    }

    const primeCalls = watcher.source.name === "codex" || watcher.source.name === "antigravity";
    if (!watcher.source.parseFile && (options.reconcileInternal || primeCalls)) {
      const lines = await readRecentTranscriptLines(
        watcher.transcriptPath,
        options.reconcileInternal
          ? INTERNAL_RECONCILE_LINES_PER_SESSION
          : RECENT_TRANSCRIPT_LINES_PER_FILE,
        options.reconcileInternal
          ? INTERNAL_RECONCILE_READ_BYTES
          : RECENT_TRANSCRIPT_READ_BYTES,
      );
      lines.forEach((line, index) => {
        const parsed = watcher.source.parseLine(line, {
          process: watcher.process,
          transcript: watcher.transcript,
          transcriptPath: watcher.transcriptPath,
          lineOffset: index,
          state: watcher.state,
        });
        if (options.reconcileInternal) {
          for (const event of parsedEventsToArray(parsed)) rememberWatcherEvent(watcher, event, "internal");
        }
      });
      watcher.lineCounter = lines.length;
    }
  } catch {
    // Recent-history priming is best-effort. Retain the successfully seeded
    // offset so one malformed historical record cannot trigger a full replay.
  }
}

function reconcileMissingWatchers(
  seenSessionKeys: ReadonlySet<string>,
  successfullyScannedSources: ReadonlySet<string>,
  observedAt: number,
): void {
  for (const [sessionKey, watcher] of watchers) {
    if (seenSessionKeys.has(sessionKey)) {
      watcher.missingAuthoritativePasses = 0;
      continue;
    }
    // A source discovery failure is not evidence that all of its sessions
    // disappeared. Only successful shallow/deep inventories count.
    if (!successfullyScannedSources.has(watcher.source.name)) continue;
    watcher.missingAuthoritativePasses++;
    if (watcher.missingAuthoritativePasses < AUTHORITATIVE_MISSING_CONFIRMATION_COUNT) {
      continue;
    }
    notifyWatcherLifecycle(watcher, "missing", observedAt);
    detachWatcherFsWatch(watcher);
    watchers.delete(sessionKey);
    knownTranscripts.delete(sessionKey);
  }
}

function reconcilePersistedObservedSessions(
  seenLifecycleKeys: ReadonlySet<string>,
  successfullyScannedSources: ReadonlySet<string>,
  observedAt: number,
): void {
  for (const [lifecycleKey, lifecycle] of persistedObservedSessions) {
    if (seenLifecycleKeys.has(lifecycleKey)) {
      lifecycle.missingAuthoritativePasses = 0;
      continue;
    }
    if (!successfullyScannedSources.has(lifecycle.seed.source)) continue;
    lifecycle.missingAuthoritativePasses++;
    if (
      lifecycle.missingAuthoritativePasses < AUTHORITATIVE_MISSING_CONFIRMATION_COUNT
      || lifecycle.lifecycleNotification === "offline"
    ) {
      continue;
    }
    lifecycle.lifecycleNotification = "offline";
    const seedEvent = persistedSeedEvent(lifecycle.seed);
    pushInternalEvent({
      ...seedEvent,
      id: `tail-lifecycle:${lifecycle.seed.source}:${lifecycle.seed.sourceSessionId}:offline:${observedAt}`,
      ts: observedAt,
      summary: INTERNAL_TAIL_SESSION_OFFLINE_SUMMARY,
      raw: { reason: "missing" },
    });
    // The projection transition is non-destructive. This process-local seed is
    // retired only to prevent repeated offline notifications; the row remains
    // broker-owned and may be seeded again if it becomes transient-active.
    persistedObservedSessions.delete(lifecycleKey);
  }
}

/** Join by native id, never cwd or pid; a newer pid record replaces all older status fields. */
export function joinClaudeRegistryStatus(
  transcripts: DiscoveredTranscript[],
  records: ClaudeSessionRecord[],
): DiscoveredTranscript[] {
  const newest = new Map<string, ClaudeSessionRecord>();
  for (const record of records) {
    const prior = newest.get(record.sessionId);
    const rank = (r: ClaudeSessionRecord) => r.statusUpdatedAt ?? r.updatedAt ?? 0;
    if (!prior || rank(record) > rank(prior)
      || (rank(record) === rank(prior) && record.pid > prior.pid)) newest.set(record.sessionId, record);
  }
  return transcripts.map((transcript) => {
    if (transcript.source !== "claude") return transcript;
    const record = transcript.sessionId ? newest.get(transcript.sessionId) : null;
    return {
      ...transcript,
      status: record?.status ?? null,
      statusUpdatedAt: record?.statusUpdatedAt ?? null,
      waitingFor: record?.waitingFor ?? null,
      attention: record?.waitingFor ? {
        kind: "ask" as const, source: "registry" as const,
        reason: record.waitingFor, since: record.statusUpdatedAt ?? record.updatedAt ?? null,
      } : null,
    };
  });
}

const ANTIGRAVITY_PENDING_SCAN_WINDOW_MS = 2 * 60 * 60_000;
const antigravityHookTools = new Map<string, AntigravitySessionRecord["toolCall"]>();

export function joinAntigravitySessionStatus(
  transcripts: DiscoveredTranscript[],
  records: AntigravitySessionRecord[],
): DiscoveredTranscript[] {
  const newest = new Map<string, AntigravitySessionRecord>();
  for (const record of records) {
    const prior = newest.get(record.sessionId);
    if (!prior || record.statusUpdatedAt > prior.statusUpdatedAt) {
      newest.set(record.sessionId, record);
    }
  }
  antigravityHookTools.clear();
  return transcripts.map((transcript) => {
    if (transcript.source !== "antigravity") return transcript;
    const record = transcript.sessionId ? newest.get(transcript.sessionId) : null;
    if (!record) return transcript;
    if (record.status === "waiting") {
      antigravityHookTools.set(transcript.transcriptPath, record.toolCall);
      return {
        ...transcript,
        cwd: transcript.cwd ?? record.cwd,
        project: transcript.project || (record.cwd ? basename(record.cwd) : ""),
        status: "waiting" as const,
        statusUpdatedAt: record.statusUpdatedAt,
        waitingFor: record.waitingFor ?? "Waiting for input",
        attention: {
          kind: "ask" as const,
          source: "registry" as const,
          reason: record.waitingFor ?? "Waiting for input",
          since: record.statusUpdatedAt,
        },
      };
    }
    if (record.statusUpdatedAt > (transcript.statusUpdatedAt ?? 0)) {
      return {
        ...transcript,
        status: record.status,
        statusUpdatedAt: record.statusUpdatedAt,
      };
    }
    return transcript;
  });
}

/** A waiting session's transcript tail is re-read only when the file changed. */
const PENDING_CALL_READ_BYTES = 256 * 1024;
const pendingCallReads = new Map<string, { size: number; mtimeMs: number; hookKey: string; pending: TailPendingToolCall | null }>();

/**
 * A native session waiting on its own prompt: the call or question it asks
 * about, read from the transcript once per transcript change.
 */
export async function withPendingToolCalls(
  transcripts: DiscoveredTranscript[],
  readTail: (path: string, maxBytes: number) => Promise<string> = readTranscriptText,
  statFile: (path: string) => Promise<{ size: number; mtimeMs: number } | null> = (path) => stat(path).catch(() => null),
): Promise<DiscoveredTranscript[]> {
  const tracked = new Set<string>();
  const nowMs = Date.now();
  const out = await Promise.all(transcripts.map(async (transcript) => {
    const isWaitingClaude = transcript.source === "claude" && Boolean(transcript.attention) && transcript.attention?.source === "registry";
    const isWaitingAntigravityHook = transcript.source === "antigravity" && Boolean(transcript.attention) && transcript.attention?.source === "registry";
    const isRecentAntigravity = transcript.source === "antigravity" && nowMs - transcript.mtimeMs <= ANTIGRAVITY_PENDING_SCAN_WINDOW_MS;
    if (!isWaitingClaude && !isWaitingAntigravityHook && !isRecentAntigravity) return transcript;

    tracked.add(transcript.transcriptPath);
    const now = await statFile(transcript.transcriptPath);
    if (!now) return transcript;
    const hookTool = transcript.source === "antigravity" ? antigravityHookTools.get(transcript.transcriptPath) ?? null : null;
    const sessionBusy = transcript.source === "antigravity" && transcript.status === "busy";
    const hookKey = `${hookTool ? `${hookTool.id ?? ""}:${hookTool.name}` : ""}:${sessionBusy ? "busy" : "idle"}`;
    let read = pendingCallReads.get(transcript.transcriptPath);
    if (!read || read.size !== now.size || read.mtimeMs !== now.mtimeMs || read.hookKey !== hookKey) {
      const tailText = await readTail(transcript.transcriptPath, PENDING_CALL_READ_BYTES);
      const pending = transcript.source === "claude"
        ? findClaudePendingToolCall(tailText)
        : findAntigravityPendingToolCall(tailText, {
            hookTool,
            workspaceRoot: transcript.cwd,
            sessionBusy,
            now: nowMs,
          });
      read = { size: now.size, mtimeMs: now.mtimeMs, hookKey, pending };
      pendingCallReads.set(transcript.transcriptPath, read);
    }
    if (!read.pending) return transcript;
    if (transcript.source === "antigravity" && !transcript.attention) {
      const reason = formatAntigravityWaitingFor(read.pending);
      return {
        ...transcript,
        status: "waiting" as const,
        statusUpdatedAt: read.pending.at ?? transcript.statusUpdatedAt ?? transcript.mtimeMs,
        waitingFor: reason,
        attention: {
          kind: "ask" as const,
          source: "registry" as const,
          reason,
          since: read.pending.at ?? transcript.mtimeMs,
          pending: read.pending,
        },
      };
    }
    return transcript.attention
      ? { ...transcript, attention: { ...transcript.attention, pending: read.pending } }
      : transcript;
  }));
  for (const path of pendingCallReads.keys()) if (!tracked.has(path)) pendingCallReads.delete(path);
  return out;
}

async function refreshDiscovery(
  scope: TailDiscoveryScope = "shallow",
  options: { pruneMissing: boolean } = { pruneMissing: scope !== "hot" },
  discoverySources: readonly TranscriptSource[] = sources,
): Promise<DiscoverySnapshot> {
  // Every source in one pass reads the same `ps` snapshot.
  return await withProcessListPass(() => refreshDiscoveryPass(scope, options, discoverySources));
}

async function refreshDiscoveryPass(
  scope: TailDiscoveryScope,
  options: { pruneMissing: boolean },
  discoverySources: readonly TranscriptSource[],
): Promise<DiscoverySnapshot> {
  const allProcesses: DiscoveredProcess[] = [];
  const cachedProcesses = lastDiscovery?.processes ?? [];
  const seenSessionKeys = new Set<string>();
  const seenObservedLifecycleKeys = new Set<string>();
  const successfullyScannedSources = new Set<string>();
  const sourceStatus: NonNullable<DiscoverySnapshot["readStatus"]>["sources"] = [];
  const discoveryIssues: TailDiscoveryIssue[] = [];
  const discoveryIssueKeys = new Set<string>();

  for (const source of discoverySources) {
    let processesAvailability: "available" | "unavailable" | "unknown" = "available";
    let remainingInternalReconciliations = internalSubscribers.size > 0
      ? INTERNAL_RECONCILE_SESSIONS_PER_SOURCE
      : 0;
    let processes: DiscoveredProcess[] = [];
    if (scope === "hot" && cachedProcesses.length > 0) {
      processes = cachedProcesses.filter((proc) => proc.source === source.name);
      const cachedState = lastDiscovery?.readStatus?.sources.find(status => status.harness === source.name)?.processes;
      processesAvailability = cachedState === "available" || cachedState === "unavailable" ? cachedState : "unknown";
    } else {
      try {
        processes = await source.discoverProcesses();
      } catch {
        processes = [];
        processesAvailability = "unavailable";
      }
    }
    allProcesses.push(...processes);

    let transcripts: DiscoveredTranscript[] = [];
    let transcriptAvailability: "available" | "unavailable" | "unknown" = "unavailable";
    try {
      transcripts = await source.discoverTranscripts(processes, scope);
      transcriptAvailability = source.discoveryAvailability?.() ?? "available";
      if (transcriptAvailability === "available") successfullyScannedSources.add(source.name);
    } catch {
      transcripts = [];
    }

    sourceStatus.push({ harness: source.name, availability: transcriptAvailability, processes: processesAvailability });

    for (const transcript of [...transcripts].sort((left, right) => right.mtimeMs - left.mtimeMs)) {
      const primary = processForTranscript(transcript, processes);
      const transcriptPath = transcript.transcriptPath;
      const sessionKey = sessionRegistryKey(transcript);
      seenSessionKeys.add(sessionKey);
      const sourceSessionId = transcript.sessionId?.trim();
      if (sourceSessionId) {
        seenObservedLifecycleKeys.add(
          observedSessionLifecycleKey(source.name, sourceSessionId),
        );
      }

      const prior = knownTranscripts.get(sessionKey);
      if (
        transcript.source !== "cursor"
        && prior
        && prior.transcriptPath !== transcriptPath
      ) {
        const issueKey = `${sessionKey}\u0000${prior.transcriptPath}\u0000${transcriptPath}`;
        if (!discoveryIssueKeys.has(issueKey)) {
          discoveryIssueKeys.add(issueKey);
          const kept = transcript.mtimeMs >= prior.mtimeMs ? transcriptPath : prior.transcriptPath;
          discoveryIssues.push({
            kind: "transcript_path_collision",
            sessionKey,
            message: `Session ${sessionKey} maps to multiple transcript files; tail is watching ${kept}.`,
            transcriptPaths: [prior.transcriptPath, transcriptPath],
          });
        }
      }
      if (!prior || transcript.mtimeMs >= prior.mtimeMs) {
        knownTranscripts.set(sessionKey, transcript);
      }

      let watcher = watchers.get(sessionKey);
      if (!watcher) {
        if (publicSubscriberCount() === 0 && internalSubscribers.size === 0) continue;
        watcher = {
          source,
          process: primary,
          transcript,
          transcriptPath,
          offset: 0,
          lineCounter: 0,
          carry: "",
          decoder: new StringDecoder("utf8"),
          emittedEventIds: new Set(),
          state: {},
          lastPumpAt: 0,
          lastAttemptAt: 0,
          lastObservedChangeAt: Math.max(transcript.lastEventAt ?? 0, transcript.mtimeMs),
          lastKnownSize: transcript.size,
          lastKnownMtimeMs: transcript.mtimeMs,
          missingAuthoritativePasses: 0,
          staleObservations: 0,
          lifecycleNotification: "none",
          internalObserved: false,
          lastInternalEvent: null,
          pumpInFlight: null,
          fsDebounceTimer: null,
        };
        const reconcileInternal = remainingInternalReconciliations > 0;
        if (reconcileInternal) remainingInternalReconciliations--;
        await seedTail(watcher, { reconcileInternal });
        applyPersistedObservedSeedToWatcher(watcher);
        watchers.set(sessionKey, watcher);
        attachWatcherFsWatch(watcher);
        continue;
      }

      if (watcher.transcriptPath !== transcriptPath) {
        detachWatcherFsWatch(watcher);
        watcher.transcriptPath = transcriptPath;
        watcher.lineCounter = 0;
        watcher.carry = "";
        watcher.decoder = new StringDecoder("utf8");
        watcher.emittedEventIds = new Set();
        watcher.state = {};
        watcher.internalObserved = false;
        watcher.lastInternalEvent = null;
        const reconcileInternal = remainingInternalReconciliations > 0;
        if (reconcileInternal) remainingInternalReconciliations--;
        await seedTail(watcher, { reconcileInternal });
      }
      applyPersistedObservedSeedToWatcher(watcher);
      if (transcript.mtimeMs > watcher.transcript.mtimeMs) {
        watcher.lastObservedChangeAt = Date.now();
        watcher.staleObservations = 0;
        watcher.lifecycleNotification = "none";
        // Whole-file sources may use a primary metadata file as a dependency
        // root while discovery's mtime includes sibling message/part files.
        // Force one bounded reparse when that aggregate fingerprint advances.
        if (watcher.source.parseFile && !(watcher.source.parseStore
          && watcher.lastKnownMtimeMs === transcript.mtimeMs && watcher.lastKnownSize === transcript.size)) {
          watcher.offset = 0;
        }
      }
      watcher.process = primary;
      watcher.transcript = transcript;
      watcher.missingAuthoritativePasses = 0;
    }
  }

  if (options.pruneMissing) {
    const observedAt = Date.now();
    reconcileMissingWatchers(
      seenSessionKeys,
      successfullyScannedSources,
      observedAt,
    );
    reconcilePersistedObservedSessions(
      seenObservedLifecycleKeys,
      successfullyScannedSources,
      observedAt,
    );
  }
  reconcileFsWatchers();

  const allTranscripts = joinSessionModels(await withPendingToolCalls(
    joinAntigravitySessionStatus(
      joinClaudeRegistryStatus(
        [...knownTranscripts.values()].sort((a, b) => b.mtimeMs - a.mtimeMs),
        await readClaudeSessionRecords().catch(() => []),
      ),
      await readAntigravitySessionRecords().catch(() => []),
    ),
  ));

  let scoutManaged = 0;
  let hudsonManaged = 0;
  let unattributed = 0;
  for (const proc of allProcesses) {
    if (proc.harness === "scout-managed") scoutManaged++;
    else if (proc.harness === "hudson-managed") hudsonManaged++;
    else unattributed++;
  }

  const snapshot: DiscoverySnapshot = {
    generatedAt: Date.now(),
    readStatus: { initialized: true, scope, sources: sourceStatus },
    processes: allProcesses,
    transcripts: allTranscripts,
    issues: discoveryIssues.length > 0 ? discoveryIssues : undefined,
    totals: {
      total: allProcesses.length,
      scoutManaged,
      hudsonManaged,
      unattributed,
      transcripts: allTranscripts.length,
    },
  };
  installDiscovery(snapshot, scope === "hot" && cachedProcesses.length > 0);
  return snapshot;
}

function runDiscovery(
  scope: TailDiscoveryScope,
  options: { pruneMissing: boolean } = { pruneMissing: scope !== "hot" },
  discoverySources: readonly TranscriptSource[] = sources,
): Promise<DiscoverySnapshot> {
  if (discoveryInFlight) return discoveryInFlight;
  discoveryInFlight = refreshDiscovery(scope, options, discoverySources)
    .finally(() => {
      discoveryInFlight = null;
    });
  return discoveryInFlight;
}

function scheduleDiscovery(
  scope: TailDiscoveryScope,
  options: { pruneMissing: boolean } = { pruneMissing: scope !== "hot" },
): void {
  void runDiscovery(scope, options).catch(() => {});
}

const discoveryLevels = ["hot", "shallow", "deep"] as const;
type DiscoveryLevel = typeof discoveryLevels[number];
type DiscoveryClock = {
  now(): number;
  after(ms: number, wake: () => Promise<void>): () => void;
};
const monotonic: DiscoveryClock = {
  now: () => performance.now(),
  after(ms, wake) {
    const timer = setTimeout(() => { void wake(); }, ms);
    return () => clearTimeout(timer);
  },
};

/**
 * One wakeup for the next due pass. A deeper scan covers the lighter
 * work due at the same time. A request already in progress can return a
 * narrower scope, so credit the pass actually completed. A failed pass
 * waits for its next deadline rather than retrying in a tight loop.
 */
function scheduleDiscoveryPasses(
  periods: Record<DiscoveryLevel, number>,
  run: (level: DiscoveryLevel) => Promise<TailDiscoveryScope>,
  clock: DiscoveryClock = monotonic,
): () => void {
  const started = clock.now();
  const jobs = discoveryLevels.map(level => ({ level, period: periods[level], due: started + periods[level] }));
  let cancel: (() => void) | undefined;
  let stopped = false;
  function arm() {
    const next = Math.min(...jobs.map(job => job.due));
    cancel = clock.after(Math.max(0, Math.ceil(next - clock.now())), wake);
  }
  async function wake() {
    if (stopped) return;
    cancel = undefined;
    const now = clock.now();
    const due = jobs.filter(job => job.due <= now).at(-1);
    if (due) {
      let completed: TailDiscoveryScope = due.level;
      try { completed = await run(due.level); } catch { /* wait for the next scheduled attempt */ }
      if (stopped) return;
      const end = clock.now();
      for (const job of jobs) {
        if (job.due <= end) job.due += (Math.floor((end - job.due) / job.period) + 1) * job.period;
        if (job.level === completed) break;
      }
    }
    arm();
  }
  arm();
  return () => { stopped = true; cancel?.(); };
}

function ensureLoopRunning(): void {
  if (!pollTimer) {
    pollTimer = setInterval(() => {
      void pumpWatchersForCurrentDemand();
    }, TAIL_POLL_INTERVAL_MS);
  }
  stopDiscoveryPasses ??= scheduleDiscoveryPasses({
    hot: HOT_DISCOVERY_INTERVAL_MS,
    shallow: SHALLOW_DISCOVERY_INTERVAL_MS,
    deep: DEEP_DISCOVERY_INTERVAL_MS,
  }, async scope => (await runDiscovery(scope)).readStatus?.scope ?? scope);
}

function stopLoopIfIdle(): void {
  if (publicSubscriberCount() > 0) return;
  if (internalSubscribers.size > 0) {
    for (const watcher of watchers.values()) watchOpenLog(watcher, false);
    return;
  }
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  stopDiscoveryPasses?.();
  stopDiscoveryPasses = undefined;
  for (const watcher of watchers.values()) detachWatcherFsWatch(watcher);
  watchers.clear();
  persistedObservedSessions.clear();
}

function normalizeTailDiscoveryOptions(
  input: boolean | TailDiscoveryOptions = false,
): Required<Pick<TailDiscoveryOptions, "force">> & Omit<TailDiscoveryOptions, "force"> {
  if (typeof input === "boolean") {
    return { force: input };
  }
  return { ...input, force: input.force === true };
}

/** The registered transcript source for a harness, or null when Scout has none. */
export function tailSourceFor(name: string): TranscriptSource | null {
  return sources.find((candidate) => candidate.name === name) ?? null;
}

/** Passive read: no scheduling, watcher pumping, scan or service startup. */
export function getCachedTailDiscovery(): DiscoverySnapshot {
  return lastDiscovery ?? emptyDiscoverySnapshot();
}

/**
 * Read-only full inventory scan (`scope === "all"`, or explicit scope) without
 * installing live file watchers on cold historical transcripts.
 */
export async function scanReadOnlyTailDiscovery(
  scope: TailDiscoveryScope = "all",
  options: { force?: boolean } = {},
): Promise<DiscoverySnapshot> {
  if (
    scope === "all"
    && !options.force
    && lastReadOnlyAllDiscovery
    && Date.now() - lastReadOnlyAllDiscovery.generatedAt <= READ_ONLY_ALL_DISCOVERY_CACHE_TTL_MS
  ) {
    return lastReadOnlyAllDiscovery;
  }
  if (scope === "all" && readOnlyAllDiscoveryInFlight) {
    return readOnlyAllDiscoveryInFlight;
  }

  const work = withProcessListPass(async (): Promise<DiscoverySnapshot> => {
    const allProcesses: DiscoveredProcess[] = [];
    const byKey = new Map<string, DiscoveredTranscript>();
    const sourceStatus: NonNullable<DiscoverySnapshot["readStatus"]>["sources"] = [];
    const discoveryIssues: TailDiscoveryIssue[] = [];
    const discoveryIssueKeys = new Set<string>();
    const freshCachedProcesses = lastDiscovery && Date.now() - lastDiscovery.generatedAt <= DISCOVERY_CACHE_MAX_AGE_MS
      ? lastDiscovery.processes
      : null;

    for (const source of sources) {
      let processesAvailability: "available" | "unavailable" | "unknown" = "available";
      let processes: DiscoveredProcess[] = [];
      if (freshCachedProcesses) {
        processes = freshCachedProcesses.filter((proc) => proc.source === source.name);
        const cachedState = lastDiscovery?.readStatus?.sources.find((s) => s.harness === source.name)?.processes;
        processesAvailability = cachedState === "available" || cachedState === "unavailable" ? cachedState : "available";
      } else {
        try {
          processes = await source.discoverProcesses();
        } catch {
          processes = [];
          processesAvailability = "unavailable";
        }
      }
      allProcesses.push(...processes);

      let transcripts: DiscoveredTranscript[] = [];
      let transcriptAvailability: "available" | "unavailable" | "unknown" = "unavailable";
      try {
        transcripts = await source.discoverTranscripts(processes, scope);
        transcriptAvailability = source.discoveryAvailability?.() ?? "available";
      } catch {
        transcripts = [];
      }
      sourceStatus.push({ harness: source.name, availability: transcriptAvailability, processes: processesAvailability });

      for (const transcript of transcripts) {
        const sessionKey = sessionRegistryKey(transcript);
        const prior = byKey.get(sessionKey);
        if (transcript.source !== "cursor" && prior && prior.transcriptPath !== transcript.transcriptPath) {
          const issueKey = `${sessionKey}\u0000${prior.transcriptPath}\u0000${transcript.transcriptPath}`;
          if (!discoveryIssueKeys.has(issueKey)) {
            discoveryIssueKeys.add(issueKey);
            const kept = transcript.mtimeMs >= prior.mtimeMs ? transcript.transcriptPath : prior.transcriptPath;
            discoveryIssues.push({
              kind: "transcript_path_collision",
              sessionKey,
              message: `Session ${sessionKey} maps to multiple transcript files; using ${kept}.`,
              transcriptPaths: [prior.transcriptPath, transcript.transcriptPath],
            });
          }
        }
        if (!prior || transcript.mtimeMs >= prior.mtimeMs) {
          byKey.set(sessionKey, transcript);
        }
      }
    }

    const allTranscripts = joinSessionModels(await withPendingToolCalls(
      joinAntigravitySessionStatus(
        joinClaudeRegistryStatus(
          [...byKey.values()].sort((a, b) => b.mtimeMs - a.mtimeMs),
          await readClaudeSessionRecords().catch(() => []),
        ),
        await readAntigravitySessionRecords().catch(() => []),
      ),
    ));

    let scoutManaged = 0;
    let hudsonManaged = 0;
    let unattributed = 0;
    for (const proc of allProcesses) {
      if (proc.harness === "scout-managed") scoutManaged++;
      else if (proc.harness === "hudson-managed") hudsonManaged++;
      else unattributed++;
    }

    const snapshot: DiscoverySnapshot = {
      generatedAt: Date.now(),
      readStatus: { initialized: true, scope, sources: sourceStatus },
      processes: allProcesses,
      transcripts: allTranscripts,
      issues: discoveryIssues.length > 0 ? discoveryIssues : undefined,
      totals: {
        total: allProcesses.length,
        scoutManaged,
        hudsonManaged,
        unattributed,
        transcripts: allTranscripts.length,
      },
    };
    if (scope === "all") {
      lastReadOnlyAllDiscovery = snapshot;
    }
    return snapshot;
  });

  if (scope === "all") {
    readOnlyAllDiscoveryInFlight = work.finally(() => {
      readOnlyAllDiscoveryInFlight = null;
    });
    return readOnlyAllDiscoveryInFlight;
  }
  return work;
}

export async function getTailDiscovery(
  options: boolean | TailDiscoveryOptions = false,
): Promise<DiscoverySnapshot> {
  const { force, scope, joinRefresh } = normalizeTailDiscoveryOptions(options);
  if (scope === "all") {
    return scanReadOnlyTailDiscovery("all", { force });
  }
  const discoveryScope: TailDiscoveryScope = scope ?? (force ? "deep" : "shallow");
  if (joinRefresh && discoveryInFlight) return discoveryInFlight;
  if (!force && lastDiscovery && Date.now() - lastDiscovery.generatedAt <= DISCOVERY_CACHE_MAX_AGE_MS) {
    return lastDiscovery;
  }
  if (joinRefresh) return runDiscovery(discoveryScope);
  scheduleDiscovery(discoveryScope, { pruneMissing: discoveryScope !== "hot" });
  return lastDiscovery ?? emptyDiscoverySnapshot();
}

export async function refreshTailDiscovery(
  scope: TailDiscoveryScope = "shallow",
): Promise<DiscoverySnapshot> {
  return runDiscovery(scope, { pruneMissing: scope !== "hot" });
}

function publicSubscriberCount(): number {
  return subscribers.size + aggregateBuffer.subscriberCount;
}

/** One epoch for the process-owned aggregate, shared by every listener. */
export function tailReplayEpoch(): string {
  return aggregateBuffer.epoch;
}

export { tailEventMatchesSessionRef };

/** Internal router seam: register, capture one replay image, then start shared demand. */
export function attachTailReplay(
  options: { limit: number; sources?: string[]; kinds?: string[]; sessionId?: string; signal?: AbortSignal },
  start: () => void = startTailLoopForSubscriber,
): TailReplayCapture {
  const sourceFilter = options.sources?.length ? new Set(options.sources) : null;
  const kindFilter = options.kinds?.length ? new Set(options.kinds) : null;
  const sessionFilter = options.sessionId?.trim() || null;
  const capture = aggregateBuffer.attach({
    ...options,
    accepts: (event) => (
      (!sourceFilter || sourceFilter.has(event.source))
      && (!kindFilter || kindFilter.has(event.kind))
      && (!sessionFilter || tailEventMatchesSessionRef(event.sessionId, sessionFilter))
    ),
    onClose: stopLoopIfIdle,
  });
  try {
    if (capture.check()) {
      start();
      if (sessionFilter) nudgeTailWatcher(sessionFilter);
    }
    return capture;
  } catch (error) {
    capture.close();
    throw error;
  }
}

export function subscribeTail(handler: Subscriber): () => void {
  subscribers.add(handler);
  startTailLoopForSubscriber();
  return () => {
    subscribers.delete(handler);
    stopLoopIfIdle();
  };
}

function startTailLoopForSubscriber(): void {
  ensureLoopRunning();
  // Kick one moderate inventory pass immediately so the new subscriber is live;
  // after that, slower timers discover new movers.
  if (watchers.size === 0) {
    void runDiscovery("shallow", { pruneMissing: true })
      .then(() => pumpWatchersForCurrentDemand())
      .catch(() => {});
  } else {
    void pumpWatchersForCurrentDemand();
  }
}

/**
 * Register a broker-internal consumer of normalized tail events.
 *
 * @internal This deliberately is not re-exported from `@openscout/runtime/tail`.
 * Internal listeners run before public quiet-event coalescing and keep the
 * singleton discovery/tailing loop alive even when no firehose client exists.
 */
export function subscribeTailInternal(handler: InternalSubscriber): () => void {
  internalSubscribers.add(handler);
  startTailLoopForSubscriber();
  return () => {
    internalSubscribers.delete(handler);
    stopLoopIfIdle();
  };
}

/** What the tail holds, for the memory guard's snapshot. Counts only: cheap enough to read under pressure. */
export function tailMemoryStats() {
  let emittedIds = 0, carryChars = 0, sessionEvents = 0, openLogWatchers = 0;
  for (const watcher of watchers.values()) {
    emittedIds += watcher.emittedEventIds.size;
    carryChars += watcher.carry.length;
    if (watcher.openLogListener) openLogWatchers++;
  }
  for (const bucket of perSessionBuffer.values()) sessionEvents += bucket.length;
  return {
    watchers: watchers.size,
    fsWatchers: fileWatches.size,
    openLogWatchers,
    knownTranscripts: knownTranscripts.size,
    emittedIds,
    carryChars,
    sessionBuffers: perSessionBuffer.size,
    sessionEvents,
    assistantEvents: assistantBuffer.length,
    publicSubscribers: publicSubscriberCount(),
    internalSubscribers: internalSubscribers.size,
    pumpsActive: activeWatcherPumps,
    pumpsQueued: watcherPumpQueue.length,
    persistedSessions: persistedObservedSessions.size,
  };
}

/**
 * Direct live ingestion seam for in-process programmatic harness adapters
 * (ACP, Claude stream-json, Codex app-server, Pi RPC) so managed turns stream
 * immediately without waiting for transcript flushes or poll ticks.
 */
export function ingestLiveTailEvent(rawEvent: TailEvent): TailEvent {
  const event = pushEvent(rawEvent);
  const now = Number.isFinite(event.ts) && event.ts > 0 ? event.ts : Date.now();
  const normalizedId = event.sessionId.trim();
  if (normalizedId) {
    for (const watcher of watchers.values()) {
      if (
        watcher.source.name === event.source
        && (watcher.transcript.sessionId?.trim() === normalizedId || watcher.lastInternalEvent?.sessionId.trim() === normalizedId)
      ) {
        watcher.lastObservedChangeAt = Math.max(watcher.lastObservedChangeAt, now);
        watcher.staleObservations = 0;
        watcher.lifecycleNotification = "none";
        attachWatcherFsWatch(watcher);
      }
    }
  }
  return event;
}

/**
 * Promptly pump any active watcher matching a session id or transcript path,
 * ensuring its FSEvents handle is attached.
 */
export function nudgeTailWatcher(sessionIdOrPath: string): boolean {
  const target = sessionIdOrPath.trim();
  if (!target) return false;
  const normalizedRef = normalizeTailSessionRef(target);
  let matched = false;
  for (const watcher of watchers.values()) {
    if (
      watcher.transcriptPath === target
      || (normalizedRef && transcriptMatchesSessionRef(watcher.transcript, normalizedRef))
      || watcher.lastInternalEvent?.sessionId.trim() === target
    ) {
      matched = true;
      attachWatcherFsWatch(watcher);
      pumpAfterChange(watcher);
    }
  }
  return matched;
}

// Key exact reads to the last publication, even if its source timestamp
// predates a buffered event. A busy sibling must not churn this session.
export function latestTailSessionEventId(sessionId: string): string | undefined {
  return perSessionBuffer.get(sessionId)?.at(-1)?.id;
}

export function snapshotRecentEvents(limit = 500): TailEvent[] {
  return aggregateBuffer.recent(limit);
}

async function installWatcherForTest(input: {
  source: TranscriptSource;
  process: DiscoveredProcess;
  transcript: DiscoveredTranscript;
  reconcileInternal?: boolean;
  attachFsWatch?: boolean;
}): Promise<string> {
  const sessionKey = sessionRegistryKey(input.transcript);
  const watcher: Watcher = {
    source: input.source,
    process: input.process,
    transcript: input.transcript,
    transcriptPath: input.transcript.transcriptPath,
    offset: 0,
    lineCounter: 0,
    carry: "",
    decoder: new StringDecoder("utf8"),
    emittedEventIds: new Set(),
    state: {},
    lastPumpAt: 0,
    lastAttemptAt: 0,
    lastObservedChangeAt: Math.max(
      input.transcript.lastEventAt ?? 0,
      input.transcript.mtimeMs,
    ),
    lastKnownSize: input.transcript.size,
    lastKnownMtimeMs: input.transcript.mtimeMs,
    missingAuthoritativePasses: 0,
    staleObservations: 0,
    lifecycleNotification: "none",
    internalObserved: false,
    lastInternalEvent: null,
    pumpInFlight: null,
    fsDebounceTimer: null,
  };
  await seedTail(watcher, { reconcileInternal: input.reconcileInternal === true });
  applyPersistedObservedSeedToWatcher(watcher);
  watchers.set(sessionKey, watcher);
  knownTranscripts.set(sessionKey, input.transcript);
  if (input.attachFsWatch) attachWatcherFsWatch(watcher);
  return sessionKey;
}

export const __testing = {
  scheduleDiscoveryPasses,
  redactTailEvent,
  installDiscovery,
  resetDiscovery: () => {
    lastReadOnlyAllDiscovery = null;
    installDiscovery(null);
  },
  runDiscovery: (testSources: readonly TranscriptSource[]) =>
    runDiscovery("shallow", { pruneMissing: false }, testSources),
  refreshDiscovery: (
    testSources: readonly TranscriptSource[],
    scope: TailDiscoveryScope = "hot",
    options: { pruneMissing: boolean } = { pruneMissing: false },
  ) => refreshDiscovery(scope, options, testSources),
  quietTailEventKey,
  resetQuietTailCoalescer: () => quietEventLastSeen.clear(),
  shouldCoalesceQuietTailEvent,
  transcriptReplayMemoSize: () => transcriptReplayMemo.size,
  resetTranscriptReplayMemo,
  memoizedTranscriptReplay,
  resetTailEventBuffers: () => {
    aggregateBuffer.reset();
    assistantBuffer.length = 0;
    perSessionBuffer.clear();
  },
  setSessionBuffer: (sessionId: string, events: TailEvent[]) => {
    perSessionBuffer.set(sessionId, [...events]);
  },
  pushEvent,
  pushInternalEvent,
  snapshotSessionEvents,
  observedSessionLifecycleKey,
  installWatcher: installWatcherForTest,
  pumpWatcher: (sessionKey: string, observedAt?: number) => {
    const watcher = watchers.get(sessionKey);
    return watcher ? pumpWatcher(watcher, observedAt) : Promise.resolve();
  },
  watcherOffset: (sessionKey: string) => watchers.get(sessionKey)?.offset,
  watcherLastPumpAt: (sessionKey: string) => watchers.get(sessionKey)?.lastPumpAt,
  watcherReadBytes: WATCHER_READ_BYTES,
  watcherDrainBytes: WATCHER_DRAIN_BYTES,
  watcherPumpConcurrency: WATCHER_PUMP_CONCURRENCY,
  scheduleWatcherPump,
  watcherPumpSchedulerState: () => ({
    active: activeWatcherPumps,
    queued: watcherPumpQueue.length,
  }),
  reconcileMissingWatchers,
  reconcilePersistedObservedSessions,
  observeWatcherStaleness: (sessionKey: string, observedAt: number) => {
    const watcher = watchers.get(sessionKey);
    if (watcher) observeWatcherStaleness(watcher, observedAt);
  },
  setWatcherCadence: (
    sessionKey: string,
    cadence: Partial<Pick<Watcher, "lastPumpAt" | "lastAttemptAt" | "lastObservedChangeAt">>,
  ) => {
    const watcher = watchers.get(sessionKey);
    if (!watcher) return;
    Object.assign(watcher, cadence);
    if (cadence.lastPumpAt !== undefined && cadence.lastAttemptAt === undefined) {
      watcher.lastAttemptAt = cadence.lastPumpAt;
    }
  },
  pumpWatchersForCurrentDemand,
  selectWatchersForCurrentDemand: (now?: number) => (
    selectWatchersForCurrentDemand(now).map((watcher) => sessionRegistryKey(watcher.transcript))
  ),
  addInternalSubscriberWithoutLoop: (handler: InternalSubscriber) => {
    internalSubscribers.add(handler);
    return () => internalSubscribers.delete(handler);
  },
  addPublicSubscriberWithoutLoop: (handler: Subscriber) => {
    subscribers.add(handler);
    return () => subscribers.delete(handler);
  },
  clearWatchers: () => {
    for (const watcher of watchers.values()) detachWatcherFsWatch(watcher);
    watchers.clear();
    knownTranscripts.clear();
    persistedObservedSessions.clear();
  },
  fsWatcherCount: () => fileWatches.size,
  reconcileFsWatchers,
  watcherCount: () => watchers.size,
  watcherInternalObserved: (sessionKey: string) => watchers.get(sessionKey)?.internalObserved,
  persistedObservedSessionCount: () => persistedObservedSessions.size,
  persistedObservedSeedLimit: INTERNAL_PERSISTED_OBSERVED_SEED_LIMIT,
  cadence: {
    hotWindowMs: INTERNAL_HOT_WATCHER_WINDOW_MS,
    idleIntervalMs: INTERNAL_IDLE_WATCHER_INTERVAL_MS,
    idleBatchSize: INTERNAL_IDLE_WATCHER_BATCH_SIZE,
    staleAfterMs: INTERNAL_ACTIVE_STALE_AFTER_MS,
  },
  defaultLoopCadence: {
    pumpIntervalMs: DEFAULT_TAIL_POLL_INTERVAL_MS,
    hotDiscoveryIntervalMs: DEFAULT_HOT_DISCOVERY_INTERVAL_MS,
  },
  tailLoopState: () => ({
    running: pollTimer !== null,
    publicSubscriberCount: publicSubscriberCount(),
    internalSubscriberCount: internalSubscribers.size,
  }),
};

export async function readRecentLiveEvents(
  limit = 500,
  options?: { kinds?: TailEventKind[]; sources?: string[]; sessionId?: string; accepts?: (event: TailEvent) => boolean },
): Promise<TailEvent[]> {
  // This is a snapshot read, not an ingestion trigger. The subscriber-owned
  // watcher loop keeps the event rings current through the bounded demand
  // selector, while getTailDiscovery/refreshTailDiscovery retain explicit
  // inventory-refresh semantics. Coupling every HTTP read to watcher pumping
  // made one `/tail/recent` request stat every retained transcript.
  const kinds = options?.kinds?.length ? new Set(options.kinds) : null;
  const sourceFilter = normalizedFilterSet(options?.sources);
  const sessionId = options?.sessionId?.trim();
  if (!kinds && !sourceFilter && !sessionId && !options?.accepts) return snapshotRecentEvents(limit);
  const source = kinds?.size === 1 && kinds.has("assistant")
    ? assistantBuffer
    : aggregateBuffer.recent(AGGREGATE_BUFFER_LIMIT);
  return source.filter((event) => (!kinds || kinds.has(event.kind))
    && (!sourceFilter || sourceFilter.has(event.source))
    && (!sessionId || event.sessionId === sessionId)
    && (!options?.accepts || options.accepts(event))).slice(-limit);
}

async function readRecentTranscriptLines(
  path: string,
  maxLines = RECENT_TRANSCRIPT_LINES_PER_FILE,
  maxBytes = RECENT_TRANSCRIPT_READ_BYTES,
): Promise<string[]> {
  let handle: FileHandle | null = null;
  try {
    const stats = await stat(path);
    if (stats.size <= 0) return [];
    const start = Math.max(0, stats.size - maxBytes);
    const length = stats.size - start;
    const buffer = Buffer.alloc(length);
    handle = await open(path, "r");
    await handle.read(buffer, 0, length, start);
    const lines = buffer.toString("utf8").split("\n");
    if (start > 0) {
      lines.shift();
    }
    return lines.filter(Boolean).slice(-maxLines);
  } catch {
    return [];
  } finally {
    await handle?.close().catch(() => {});
  }
}

function rememberTranscriptEvent(
  events: TailEvent[],
  seenEvents: Set<string>,
  event: TailEvent,
  dedupeKey?: string,
): void {
  const compacted = compactEvent(event, compactReplayedRaw);
  const key = dedupeKey ?? compacted.id;
  if (seenEvents.has(key)) return;
  seenEvents.add(key);
  events.push(compacted);
}

/**
 * Replay a transcript into events, memoising the parse keyed by path, parse
 * shape, primary-file stat, and any multi-file dependency fingerprint.
 * `variant` separates the bounded recent replay from
 * the larger session replay (and their line budgets), so a cheap list read can
 * never truncate a later detail view. Files touched within the active-grace
 * window fall back to the prior memo so a hot file does not trigger a re-read
 * on every poll; concurrent callers share one load. When the file did change,
 * `load` gets what the last replay kept, so it can parse only the new lines.
 */
async function memoizedTranscriptReplay(
  transcriptPath: string,
  variant: string,
  load: (kept: KeptReplay | null) => Promise<TailEvent[] | TranscriptReplay | null>,
  dependency?: TranscriptReplayDependencyFingerprint,
  skipActiveGrace = false,
): Promise<TailEvent[]> {
  const cacheKey = `${transcriptPath}\u0000${variant}`;
  let inFlight = transcriptReplayInFlight.get(cacheKey);
  while (inFlight) {
    if (!skipActiveGrace) return [...await inFlight];
    // The other reader may have used the old copy or started before
    // observation resumed. Recheck the fingerprint after it finishes.
    await inFlight;
    inFlight = transcriptReplayInFlight.get(cacheKey);
  }
  // Claim the read before stat yields. Otherwise two requests can both miss
  // the memo and start loading the same transcript.
  const promise = read();
  transcriptReplayInFlight.set(cacheKey, promise);
  try {
    return [...await promise];
  } finally {
    if (transcriptReplayInFlight.get(cacheKey) === promise) transcriptReplayInFlight.delete(cacheKey);
  }

  async function read(): Promise<TailEvent[]> {
    let stats: Stats;
    try {
      stats = await stat(transcriptPath);
    } catch {
      forgetTranscriptReplay(cacheKey);
      return [];
    }
    const fingerprint = [
      stats.size,
      stats.mtimeMs,
      dependency?.size ?? "",
      dependency?.mtimeMs ?? "",
    ].join(":");
    const effectiveMtimeMs = Math.max(stats.mtimeMs, dependency?.mtimeMs ?? 0);
    const cached = transcriptReplayMemo.get(cacheKey);
    const unchanged = cached && cached.fingerprint === fingerprint;
    if (unchanged) {
      cached.staleSinceMs = undefined;
      return cached.events;
    }
    const now = Date.now();
    if (!skipActiveGrace && cached && now - effectiveMtimeMs < TRANSCRIPT_REPLAY_ACTIVE_GRACE_MS) {
      cached.staleSinceMs ??= now;
      if (now - cached.staleSinceMs < TRANSCRIPT_REPLAY_ACTIVE_GRACE_MS) {
        return cached.events;
      }
    }
    const loaded = await load(cached?.kept ?? null);
    if (loaded === null) {
      // Never cache an unavailable read against this fingerprint; serve prior
      // cached events if available so a transient store lock self-heals next read.
      return cached?.events ?? [];
    }
    const { events, kept } = Array.isArray(loaded) ? { events: loaded, kept: null } : loaded;
    rememberTranscriptReplay(cacheKey, { events: [...events], fingerprint, kept });
    return events;
  }
}

// Replayed events carry the process and workspace discovered for this read.
// A client can resume or release a session without writing to its transcript.
function replayContextKey(transcript: DiscoveredTranscript, process: DiscoveredProcess): string {
  return JSON.stringify([sessionRegistryKey(transcript), process.pid, process.ppid, process.harness,
    process.cwd, transcript.cwd, transcript.project, transcript.harness]);
}

async function readWatcherTranscriptEvents(
  watcher: Watcher,
  options?: {
    skipActiveGrace?: boolean;
    perTranscriptLineLimit?: number;
    kinds?: Set<TailEventKind> | null;
    kindQuota?: number;
  },
): Promise<TailEvent[]> {
  const { source, transcript, process, transcriptPath } = watcher;
  if (source.parseFile) {
    const readBytes = options?.kinds?.size
      ? RECENT_TRANSCRIPT_KIND_SCAN_READ_BYTES
      : RECENT_TRANSCRIPT_READ_BYTES;
    const store = await source.readStoreState?.(transcript);
    if (store === null) return [];
    return memoizedTranscriptReplay(
      transcriptPath,
      `recent:file:${source.name}:${replayContextKey(transcript, process)}:${readBytes}:${[...(options?.kinds ?? [])].sort().join(",")}`,
      async () => {
        const text = store !== undefined
          ? ""
          : await wholeFileText(source, transcript, transcriptPath, readBytes);
        if (text === null) return null;
        const raw = await parseWholeFile(source, text, {
          process,
          transcript,
          transcriptPath,
          lineOffset: 0,
          state: {},
        }, store !== undefined);
        if (raw === null) return null;
        return parsedEventsToArray(raw);
      },
      store ?? { size: transcript.size, mtimeMs: transcript.mtimeMs },
      options?.skipActiveGrace,
    );
  }

  const lineLimit = options?.perTranscriptLineLimit ?? RECENT_TRANSCRIPT_LINES_PER_FILE;
  const kindKey = [...(options?.kinds ?? [])].sort().join(",");
  return memoizedTranscriptReplay(
    transcriptPath,
    `recent:lines:${source.name}:${replayContextKey(transcript, process)}:${lineLimit}:${RECENT_TRANSCRIPT_READ_BYTES}:${kindKey}:${options?.kindQuota ?? ""}`,
    (kept) => replayTranscript({
      source,
      transcriptPath,
      context: {
        process,
        transcript,
        transcriptPath,
        lineOffset: 0,
        state: {},
      },
      lineLimit,
      initialReadBytes: RECENT_TRANSCRIPT_READ_BYTES,
      maxReadBytes: options?.kinds?.size
        ? RECENT_TRANSCRIPT_KIND_SCAN_READ_BYTES
        : RECENT_TRANSCRIPT_READ_BYTES,
      kinds: options?.kinds,
      kindQuota: options?.kindQuota,
      compact: (event) => compactEvent(event),
    }, kept),
    undefined,
    options?.skipActiveGrace,
  );
}

type RecentTranscriptRead = {
  transcript: DiscoveredTranscript;
  read: () => Promise<TailEvent[]>;
  groupLines?: boolean;
};

// Child logs can contain events stamped with their parent's session ID.
// Those parsers inherit a shared model, so even parsing must stay ordered.
function independentReads(reads: RecentTranscriptRead[], start: number, width: number) {
  const sessions = new Set<string | null>();
  let end = start;
  for (; end < reads.length && end < start + width; end++) {
    const { sessionId, parentSessionId } = reads[end]!.transcript;
    if (sessions.has(sessionId) || (parentSessionId && sessions.has(parentSessionId))) break;
    sessions.add(sessionId);
    if (parentSessionId) sessions.add(parentSessionId);
  }
  return reads.slice(start, end);
}

export async function readRecentTranscriptEvents(
  limit = 50,
  options?: {
    discovery?: DiscoverySnapshot | null;
    sources?: string[];
    perTranscriptLineLimit?: number;
    kinds?: TailEventKind[];
    perTranscriptKindLimit?: number;
    /** A one-shot seed cannot wait for the next poll to notice new lines. */
    skipActiveGrace?: boolean;
    /** The session summary selects a fair slice before global recency can discard quiet logs. */
    selectWindow?: (oldestFirst: TailEvent[], limit: number) => TailEvent[];
    accepts?: (event: TailEvent) => boolean;
    since?: number;
  },
): Promise<TailEvent[]> {
  if (watchers.size === 0) {
    if (options?.discovery) {
      for (const transcript of options.discovery.transcripts) {
        knownTranscripts.set(sessionRegistryKey(transcript), transcript);
      }
    } else {
      scheduleDiscovery("shallow", { pruneMissing: true });
    }
  }
  const events: TailEvent[] = [];
  const seenEvents = new Set<string>();
  const seenSessionKeys = new Set<string>();

  const transcriptReadLimit = Math.min(RECENT_TRANSCRIPT_MAX_FILES, Math.max(12, limit));
  const lineLimit = options?.perTranscriptLineLimit ?? RECENT_TRANSCRIPT_LINES_PER_FILE;
  const kinds = options?.kinds?.length ? new Set(options.kinds) : null;
  const kindQuota = kinds
    ? Math.max(1, options?.perTranscriptKindLimit ?? limit)
    : undefined;
  const sourceFilter = normalizedFilterSet(options?.sources);
  const allowedSessionKeys = options?.discovery?.transcripts
    ? new Set(options.discovery.transcripts.map((transcript) => sessionRegistryKey(transcript)))
    : null;
  const activeWatchers = [...watchers.values()]
    .filter((watcher) => (
      (!sourceFilter || sourceFilter.has(watcher.source.name))
      && (!allowedSessionKeys || allowedSessionKeys.has(sessionRegistryKey(watcher.transcript)))
      && (options?.since === undefined || watcher.transcript.mtimeMs >= options.since)
    ))
    .sort((left, right) => right.transcript.mtimeMs - left.transcript.mtimeMs)
    .slice(0, transcriptReadLimit);

  const reads: RecentTranscriptRead[] = [];
  for (const watcher of activeWatchers) {
    seenSessionKeys.add(sessionRegistryKey(watcher.transcript));
    reads.push({
      transcript: watcher.transcript,
      read: () => readWatcherTranscriptEvents(watcher, {
        perTranscriptLineLimit: lineLimit, kinds, kindQuota, skipActiveGrace: options?.skipActiveGrace,
      }),
      // Antigravity numbers native steps independently of the reader offset.
      groupLines: !watcher.source.parseFile && watcher.source.name !== AntigravitySource.name,
    });
  }

  // Replay discovered transcripts that are not actively watched — Claude/Codex
  // archives often have no live watcher while Grok floods the firehose buffer.
  const discovery = options?.discovery;
  if (discovery?.transcripts?.length) {
    const discoveryTranscripts = [...discovery.transcripts]
      .filter((transcript) => (
        (!sourceFilter || sourceFilter.has(transcript.source))
        && !seenSessionKeys.has(sessionRegistryKey(transcript))
        && (options?.since === undefined || transcript.mtimeMs >= options.since)
      ))
      .sort((left, right) => right.mtimeMs - left.mtimeMs)
      .slice(0, Math.max(0, transcriptReadLimit - activeWatchers.length));

    for (const transcript of discoveryTranscripts) {
      const sessionKey = sessionRegistryKey(transcript);
      if (seenSessionKeys.has(sessionKey)) continue;
      seenSessionKeys.add(sessionKey);
      reads.push({
        transcript,
        read: () => parseTranscriptSessionEvents(transcript, discovery.processes, lineLimit, {
          kinds,
          kindQuota,
          initialReadBytes: RECENT_TRANSCRIPT_READ_BYTES,
          skipActiveGrace: options?.skipActiveGrace,
          accepts: options?.accepts,
        }),
      });
    }
  }

  // Overlap file waits, then fold each batch in discovery order. Completion
  // order must not decide duplicate winners or the order of timestamp ties.
  const serial = kinds !== null || options?.accepts !== undefined;
  for (let i = 0; i < reads.length;) {
    const watched = activeWatchers.length - i;
    const width = serial ? 1 : watched > 0 ? Math.min(watched, RECENT_WATCHED_BATCH) : RECENT_ARCHIVE_BATCH;
    const batch = independentReads(reads, i, width);
    const results = await Promise.all(batch.map(({ read }) => read()));
    for (const [index, parsed] of results.entries()) {
      for (const event of parsed) {
        if (kinds && !kinds.has(event.kind)) continue;
        const key = batch[index]!.groupLines
          ? [event.source, event.sessionId, event.kind, event.summary].join("\u0000")
          : undefined;
        rememberTranscriptEvent(events, seenEvents, event, key);
      }
    }
    i += batch.length;
  }

  const eligible = events.filter(event =>
    (!kinds || kinds.has(event.kind))
    && (options?.since === undefined || event.ts >= options.since)
    && (!options?.accepts || options.accepts(event)));
  if (options?.selectWindow) return options.selectWindow(eligible.sort(compareTailTimes), limit).reverse();
  return eligible.sort((left, right) => compareTailTimes(right, left)).slice(0, limit);
}

function normalizeTailSessionRef(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  const antigravityId = antigravityIdFromLogPath(trimmed);
  if (antigravityId) return antigravityId;
  const leaf = basename(trimmed);
  return leaf.endsWith(".jsonl") ? leaf.slice(0, -".jsonl".length) : leaf;
}

function transcriptMatchesSessionRef(
  transcript: DiscoveredTranscript,
  normalizedRef: string,
): boolean {
  return normalizeTailSessionRef(transcript.sessionId) === normalizedRef
    || normalizeTailSessionRef(transcript.transcriptPath) === normalizedRef;
}

// aliases/v1: snapshot identity, not its millisecond timestamp, is the generation.
// undefined = cold, null = too large; never retry an oversized build this pass.
let usageAliases: Map<string, DiscoveredTranscript> | null | undefined;
let usageLookupSeen = false;

let discoveryToken: string | null = null;
let processesScannedAt = -Infinity;

// Read the committed generation in the heartbeat, never compare the
// inventory per reader. Older clients still identify each individual pass.
let rowVersion: string | null = null;
let rowsUsed = false;
const discoveryReaders = new Set<() => void>();

export function observeDiscoveryCommits(receive: () => void) {
  discoveryReaders.add(receive);
  return () => { discoveryReaders.delete(receive); };
}

function sameDiscoveryRows(before: DiscoverySnapshot, next: DiscoverySnapshot) {
  // The observation time travels separately. Keep every other field in
  // the comparison, including ordering, limitations and source health.
  const { generatedAt: _previousTime, ...previous } = before;
  const { generatedAt: _newTime, ...current } = next;
  return isDeepStrictEqual(previous, current);
}

/** Report a fresh committed inventory, never an empty warmup, a previous
 * generation or progress on a socket. Hot passes may reuse processes until
 * the next shallow census. Do not let a stalled census appear healthy. */
export function tailDiscoveryRevision(snapshot = lastDiscovery, rows = false): string | null {
  if (!snapshot || snapshot !== lastDiscovery || !snapshot.readStatus?.initialized) return null;
  const now = Date.now();
  if (now - snapshot.generatedAt > DISCOVERY_CACHE_MAX_AGE_MS
      || now - processesScannedAt > SHALLOW_DISCOVERY_INTERVAL_MS) return null;
  if (rows) {
    rowsUsed = true;
    rowVersion ??= randomUUID();
    return "rows-v1/" + snapshot.generatedAt + "/" + rowVersion;
  }
  return discoveryToken;
}

function installDiscovery(snapshot: DiscoverySnapshot | null, reusedProcesses = false): void {
  if (!snapshot || !lastDiscovery || !rowsUsed || !sameDiscoveryRows(lastDiscovery, snapshot)) rowVersion = null;
  rowsUsed = false;
  lastDiscovery = snapshot;
  discoveryToken = snapshot ? randomUUID() : null;
  if (!reusedProcesses) processesScannedAt = snapshot?.generatedAt ?? -Infinity;
  usageAliases = undefined;
  usageLookupSeen = false;
  for (const receive of discoveryReaders) {
    try { receive(); } catch { discoveryReaders.delete(receive); }
  }
}

function buildUsageAliases(transcripts: readonly DiscoveredTranscript[]) {
  const aliases = new Map<string, DiscoveredTranscript>();
  let remaining = 4 * 1024 * 1024;
  for (const transcript of transcripts) {
    for (const raw of [transcript.sessionId, transcript.transcriptPath]) {
      const key = normalizeTailSessionRef(raw);
      if (!key || aliases.has(key)) continue;
      remaining -= 96 + key.length * 2; // estimated entry overhead plus UTF-16 key
      if (remaining < 0) return null;
      aliases.set(key, transcript);
    }
  }
  return aliases;
}

function resolveUsageRefs(discovery: DiscoverySnapshot, sessionRefs: readonly string[]) {
  const refs = new Map<string, string>();
  for (const ref of sessionRefs.slice(0, TAIL_SESSION_USAGE_MAX_REFS)) {
    const key = normalizeTailSessionRef(ref);
    if (key && !refs.has(key)) refs.set(key, ref);
  }
  const current = discovery === lastDiscovery;
  if (current && refs.size) {
    if (usageAliases === undefined && (usageLookupSeen || refs.size > 1)) {
      usageAliases = buildUsageAliases(discovery.transcripts);
    }
    usageLookupSeen = true;
  }
  // Resolve before any file I/O so a refresh can release the old index immediately.
  return Array.from(refs, ([normalizedRef, ref]) => ({
    normalizedRef,
    ref,
    transcript: current && usageAliases
      ? usageAliases.get(normalizedRef)
      : discovery.transcripts.find(candidate => transcriptMatchesSessionRef(candidate, normalizedRef)),
  }));
}

function snapshotSessionEvents(
  sessionId: string,
  source: string,
  limit: number,
  accepts?: (event: TailEvent) => boolean,
): TailEvent[] {
  const bucket = perSessionBuffer.get(sessionId);
  if (bucket?.length) {
    const sourceEvents = bucket.filter((event) => event.source === source && (!accepts || accepts(event)));
    if (sourceEvents.length > 0) return sourceEvents.slice(-limit);
  }
  return aggregateBuffer.recent(AGGREGATE_BUFFER_LIMIT)
    .filter((event) => event.sessionId === sessionId && event.source === source && (!accepts || accepts(event)))
    .slice(-limit);
}

async function parseTranscriptSessionEvents(
  transcript: DiscoveredTranscript,
  processes: DiscoveredProcess[],
  limit: number,
  options?: {
    kinds?: Set<TailEventKind> | null;
    kindQuota?: number;
    initialReadBytes?: number;
    skipActiveGrace?: boolean;
    accepts?: (event: TailEvent) => boolean;
  },
): Promise<TailEvent[]> {
  const source = sources.find((candidate) => candidate.name === transcript.source);
  if (!source) return [];

  const process = processForTranscript(transcript, processes);
  const ctxBase = {
    process,
    transcript,
    transcriptPath: transcript.transcriptPath,
    lineOffset: 0,
    state: {} as Record<string, unknown>,
  };
  const lineBudget = Math.max(limit, RECENT_TRANSCRIPT_LINES_PER_FILE);
  const kindKey = [...(options?.kinds ?? [])].sort().join(",");
  const maxReadBytes = options?.kinds?.size
    ? RECENT_TRANSCRIPT_KIND_SCAN_READ_BYTES
    : SESSION_TRANSCRIPT_READ_BYTES;
  const replayVariant = source.parseFile
    ? `session:file:${source.name}:${replayContextKey(transcript, process)}:${maxReadBytes}:${kindKey}`
    : `session:lines:${source.name}:${replayContextKey(transcript, process)}:${lineBudget}:${maxReadBytes}:${kindKey}:${options?.kindQuota ?? ""}`;

  const store = source.parseFile ? await source.readStoreState?.(transcript) : undefined;
  if (store === null) return [];
  const parsed = await memoizedTranscriptReplay(transcript.transcriptPath, replayVariant, async (kept) => {
    if (source.parseFile) {
      const text = store !== undefined
        ? ""
        : await wholeFileText(source, transcript, transcript.transcriptPath, maxReadBytes);
      if (text === null) return null;
      const raw = await parseWholeFile(source, text, ctxBase, store !== undefined);
      if (raw === null) return null;
      return parsedEventsToArray(raw)
        .map(redactTailEvent);
    }
    return replayTranscript({
      source,
      transcriptPath: transcript.transcriptPath,
      context: ctxBase,
      lineLimit: lineBudget,
      initialReadBytes: options?.initialReadBytes ?? SESSION_TRANSCRIPT_READ_BYTES,
      maxReadBytes,
      kinds: options?.kinds,
      kindQuota: options?.kindQuota,
      compact: (event) => compactEvent(event),
    }, kept);
  }, source.parseFile ? store ?? { size: transcript.size, mtimeMs: transcript.mtimeMs } : undefined, options?.skipActiveGrace);

  return parsed
    .filter((event) => (!options?.kinds?.size || options.kinds.has(event.kind)) && (!options?.accepts || options.accepts(event)))
    .sort(compareTailTimes)
    .slice(-limit);
}

export async function readTailEventsForSession(
  sessionRef: string,
  options?: {
    discovery?: DiscoverySnapshot;
    limit?: number;
    forceDiscovery?: boolean;
    sources?: string[];
    /** Exact Tail history also supports Claude/Codex; Observe keeps its own adapters. */
    includeAllSources?: boolean;
    accepts?: (event: TailEvent) => boolean;
  },
): Promise<{ transcript: DiscoveredTranscript; events: TailEvent[] } | null> {
  const normalizedRef = normalizeTailSessionRef(sessionRef);
  if (!normalizedRef) return null;

  const discovery = options?.discovery
    ?? await getTailDiscovery(options?.forceDiscovery ?? false);
  const sourceFilter = normalizedFilterSet(options?.sources);
  const allowsSource = (source: string) => (!sourceFilter || sourceFilter.has(source))
    && (Boolean(options?.includeAllSources) || NATIVE_TAIL_SOURCES.has(source));
  const transcript = discovery.transcripts.find(
    (candidate) => allowsSource(candidate.source)
      && transcriptMatchesSessionRef(candidate, normalizedRef),
  ) ?? locateTranscriptOutsideDiscovery(normalizedRef, sources.filter(source => allowsSource(source.name)));
  if (!transcript) return null;

  const limit = options?.limit ?? 2_000;
  const sessionId = transcript.sessionId?.trim() || normalizedRef;
  const buffered = snapshotSessionEvents(sessionId, transcript.source, limit, options?.accepts);
  // A line watcher seeds at EOF, and internal reconciliation marks earlier
  // whole-file/store turns emitted without populating the public session buffer,
  // so a partial live buffer must always merge with a bounded transcript replay.
  if (buffered.length >= limit) {
    return { transcript, events: buffered };
  }
  const replayed = await parseTranscriptSessionEvents(transcript, discovery.processes, limit, { accepts: options?.accepts });
  return { transcript, events: mergeSessionHistory(replayed, buffered, limit) };
}

/**
 * Token totals, model and newest turn for discovered sessions, read from each
 * transcript incrementally. Uses the cached discovery: a session outside it is
 * reported as missing rather than searched for.
 */
export async function readTailSessionUsage(sessionRefs: readonly string[]): Promise<TailSessionUsageReply> {
  const discovery = await getTailDiscovery(false);
  const sessions: TailSessionUsage[] = [];
  const missing: string[] = [];
  let budget = TAIL_SESSION_USAGE_REQUEST_BYTES;
  for (const { normalizedRef, ref, transcript } of resolveUsageRefs(discovery, sessionRefs)) {
    const source = transcript ? sources.find((candidate) => candidate.name === transcript.source) : undefined;
    if (!transcript || !source) {
      missing.push(ref);
      continue;
    }
    try {
      if (source.parseFile) {
        sessions.push(usageFromEvents(transcript, snapshotSessionEvents(transcript.sessionId?.trim() || normalizedRef, transcript.source, 200)));
        continue;
      }
      const usage = await readLineTranscriptUsage(source, transcript, budget);
      budget = Math.max(0, budget - usage.lastReadBytes);
      const { lastReadBytes: _lastReadBytes, ...wire } = usage;
      sessions.push(wire);
    } catch {
      missing.push(ref);
    }
  }
  return { generatedAt: Date.now(), sessions, missing };
}

const LOCATED_TRANSCRIPT_TTL_MS = 30_000;
/** Shorter for a miss: a just-started run writes its rollout a moment later. */
const LOCATED_TRANSCRIPT_MISS_TTL_MS = 10_000;
const LOCATED_TRANSCRIPT_LIMIT = 256;
const locatedTranscripts = new Map<string, { transcript: DiscoveredTranscript | null; checkedAt: number }>();

/**
 * Exact-session lookup past discovery. Discovery keeps only transcripts touched
 * within its window (a day) and the newest few hundred, so a task that finished
 * two days ago is not in it, however recently someone opens its page. Each
 * source that can find a transcript by id is asked directly. Answers are kept
 * briefly because an empty Task tail retries every few seconds.
 */
function locateTranscriptOutsideDiscovery(
  normalizedRef: string,
  candidates: TranscriptSource[],
): DiscoveredTranscript | null {
  const key = `${candidates.map(source => source.name).join(",")}\u0000${normalizedRef}`;
  const now = Date.now();
  const cached = locatedTranscripts.get(key);
  const ttl = cached?.transcript ? LOCATED_TRANSCRIPT_TTL_MS : LOCATED_TRANSCRIPT_MISS_TTL_MS;
  if (cached && now - cached.checkedAt < ttl) return cached.transcript;

  let transcript: DiscoveredTranscript | null = null;
  for (const source of candidates) {
    if (!source.findTranscript) continue;
    try {
      transcript = source.findTranscript(normalizedRef);
    } catch {
      transcript = null;
    }
    if (transcript) break;
  }
  locatedTranscripts.delete(key);
  locatedTranscripts.set(key, { transcript, checkedAt: now });
  while (locatedTranscripts.size > LOCATED_TRANSCRIPT_LIMIT) {
    const oldest = locatedTranscripts.keys().next().value;
    if (oldest === undefined) break;
    locatedTranscripts.delete(oldest);
  }
  return transcript;
}

/**
 * The watcher and a replay number lines from where each started reading, so
 * one transcript line arrives under two ids. Match on content (as the broker's
 * recent merge does); the buffered copy wins, and a line genuinely repeated
 * in the file survives as often as it appears.
 */
export function mergeSessionHistory(
  replayed: readonly TailEvent[],
  buffered: readonly TailEvent[],
  limit: number,
): TailEvent[] {
  const bufferedCounts = new Map<string, number>();
  for (const event of buffered) {
    const key = tailLineKey(event);
    bufferedCounts.set(key, (bufferedCounts.get(key) ?? 0) + 1);
  }
  const earlier: TailEvent[] = [];
  for (const event of replayed) {
    const key = tailLineKey(event);
    const count = bufferedCounts.get(key) ?? 0;
    if (count > 0) {
      bufferedCounts.set(key, count - 1);
      continue;
    }
    earlier.push(event);
  }
  return [...earlier, ...buffered]
    .sort(compareTailTimes)
    .slice(-limit);
}
