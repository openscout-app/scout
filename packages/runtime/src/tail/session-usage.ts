import { open, type FileHandle } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { resolveBillingMode } from "@openscout/agent-sessions/protocol/cost";
import type { BudgetBillingMode } from "@openscout/protocol";
import { redactSecrets } from "@openscout/agent-sessions/secret-redaction";

import {
  advanceResumePoint,
  offsetPastLastNewline,
  readAppended,
  readRange,
  resumePointAt,
  type ResumePoint,
} from "./transcript-files.js";
import { parsedEventsToArray, type AnyTranscriptSource as TranscriptSource, type DiscoveredTranscript, type TailContext, type TailEvent } from "./types.js";

/**
 * Lifetime token totals read from a session's own transcript. Every field
 * uses Claude's split: `input` is uncached input, and cache reads and writes
 * are counted apart from it (Codex reports cached input inside its input
 * total; it is moved to `cacheRead` here).
 */
export type TailSessionTokenTotals = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Reasoning output, already included in `output`. */
  reasoningOutput?: number;
};

export type TailSessionLastTurn = {
  kind: "user" | "assistant";
  /** Epoch ms of the turn, when the transcript records one. */
  at: number | null;
  /** The turn's text, redacted and clipped to 160 characters. */
  text: string;
};

export type TailSessionUsage = {
  billingMode?: BudgetBillingMode;
  sessionId: string;
  source: string;
  transcriptPath: string;
  /** The model of the newest assistant turn that named one. */
  model: string | null;
  /** Null when the source does not record usage (Grok, Kimi, Cursor, OpenCode, Devin) or none was seen yet. */
  tokens: TailSessionTokenTotals | null;
  /** The newest user or assistant turn; tool, system and harness-only turns are skipped. */
  lastTurn: TailSessionLastTurn | null;
  /**
   * How far into the transcript the token scan has read, and the size the file
   * had. A Codex scan starts near the end, because its totals are cumulative.
   */
  scannedBytes: number;
  size: number;
  /**
   * False while a large transcript is still being read: each request reads a
   * bounded slice, and totals cover only `scannedBytes`. Ask again to continue.
   */
  complete: boolean;
};

export type TailSessionUsageReply = {
  generatedAt: number;
  sessions: TailSessionUsage[];
  /** Requested refs that matched no discovered transcript. */
  missing: string[];
};

/** Most session refs one usage read accepts. */
export const TAIL_SESSION_USAGE_MAX_REFS = 50;

/** Most one transcript's scan reads in one request. */
export const TAIL_SESSION_USAGE_SCAN_BYTES = 16 * 1024 * 1024;
/** Most all scans together read in one request. */
export const TAIL_SESSION_USAGE_REQUEST_BYTES = 64 * 1024 * 1024;
const READ_CHUNK_BYTES = 1024 * 1024;
/** A line longer than this is skipped rather than buffered. */
const MAX_LINE_BYTES = 4 * 1024 * 1024;
/**
 * Codex records cumulative totals, so a new scan of a long rollout starts
 * this far from its end; it starts at the beginning only if no total is there.
 */
const CODEX_TAIL_START_BYTES = 4 * 1024 * 1024;
/** The newest turn is looked for in this much of the file's end. */
const TURN_TAIL_BYTES = 512 * 1024;
const TURN_TAIL_MAX_EVENTS = 400;
const TURN_TEXT_MAX_CHARS = 160;
/** Harness placeholders, not words: an empty block, a thinking or reasoning beat. */
const PLACEHOLDER_TURN = /^\[(?:assistant|thinking|reasoning)\](?:\s|$)/u;
const SCAN_STATE_LIMIT = 256;

type Totals = { input: number; output: number; cacheRead: number; cacheWrite: number; reasoningOutput: number };

type ScanState = {
  path: string;
  source: string;
  offset: number;
  /** The file scanned and the end of what was read, to tell a grown file from a replaced one. */
  file: { dev: number; ino: number } | null;
  scanned: ResumePoint | null;
  mtimeMs: number;
  carry: string;
  /** True while `carry` is the middle of an over-long line being skipped. */
  skippingLine: boolean;
  decoder: StringDecoder;
  totals: Totals;
  sawTokens: boolean;
  billingMode?: BudgetBillingMode;
  /** Claude repeats one message's usage on every content block; count each id once. */
  claudePending: { id: string; input: number; output: number; cacheRead: number; cacheWrite: number } | null;
  model: string | null;
  /** Set once a Codex scan that began at the tail has fallen back to the start. */
  codexFromStart: boolean;
  lastTurn: TailSessionLastTurn | null;
  /** The file size and mtime the newest turn was read at, and where the next look for one starts. */
  turnReadAt: { size: number; mtimeMs: number; resume: ResumePoint | null } | null;
  /** Bytes the latest scan read, for the caller's request budget. */
  lastReadBytes: number;
};

// scan/v1: only idle states are eviction candidates. Two active scans can
// each finish a maximum-length line without waiting on the other for space.
const CARRY_BUDGET = 16 * 1024 * 1024;
const SCAN_SLOTS = Math.floor(CARRY_BUDGET / (2 * MAX_LINE_BYTES));
const active = new Set<ScanState>();
const waiting: Array<() => void> = [];
let idleBytes = 0;
const scanStates = new Map<string, ScanState>();
const scansInFlight = new Map<string, Promise<ScanState>>();

function emptyTotals(): Totals {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoningOutput: 0 };
}

function newState(transcript: DiscoveredTranscript): ScanState {
  return {
    path: transcript.transcriptPath,
    source: transcript.source,
    offset: 0,
    file: null,
    scanned: null,
    mtimeMs: transcript.mtimeMs,
    carry: "",
    skippingLine: false,
    decoder: new StringDecoder("utf8"),
    totals: emptyTotals(),
    sawTokens: false,
    claudePending: null,
    model: null,
    codexFromStart: false,
    lastTurn: null,
    turnReadAt: null,
    lastReadBytes: 0,
  };
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function parseJson(line: string): Record<string, unknown> | null {
  try {
    return record(JSON.parse(line));
  } catch {
    return null;
  }
}

function commitClaudePending(state: ScanState): void {
  const pending = state.claudePending;
  if (!pending) return;
  state.totals.input += pending.input;
  state.totals.output += pending.output;
  state.totals.cacheRead += pending.cacheRead;
  state.totals.cacheWrite += pending.cacheWrite;
  state.claudePending = null;
}

// Keep only the normalized mode, never raw sign-in or quota metadata.
function observeBilling(state: ScanState, entry: Record<string, unknown>, usage?: Record<string, unknown> | null): void {
  const mode = usage?.billingMode ?? entry.billingMode;
  const plan = usage?.planType ?? entry.planType ?? entry.plan_type;
  const auth = entry.authMethodId ?? entry.apiKeySource ?? entry.authMode;
  const resolved = resolveBillingMode({
    billingMode: mode === "api" || mode === "subscription" || mode === "unknown" ? mode : undefined,
    provider: typeof entry.provider === "string" ? entry.provider : undefined,
    authMethod: typeof auth === "string" ? auth : undefined,
    usage: { planType: typeof plan === "string" ? plan : undefined },
  });
  if (resolved !== "unknown" || mode === "unknown") state.billingMode = resolved;
}

function applyClaudeLine(state: ScanState, line: string): void {
  if (!line.includes("\"usage\"") && !line.includes("\"model\"") && !line.includes("\"apiKeySource\"")) return;
  const entry = parseJson(line);
  if (entry?.subtype === "init") observeBilling(state, entry);
  const message = record(entry?.message);
  if (!message || message.role !== "assistant") return;
  const model = typeof message.model === "string" ? message.model.trim() : "";
  if (model && model !== "<synthetic>") state.model = model;
  const usage = record(message.usage);
  if (!usage) return;
  observeBilling(state, message, usage);
  const id = typeof message.id === "string" && message.id ? message.id : null;
  const next = {
    id: id ?? `line:${state.offset}`,
    input: num(usage.input_tokens),
    output: num(usage.output_tokens),
    cacheRead: num(usage.cache_read_input_tokens),
    cacheWrite: num(usage.cache_creation_input_tokens),
  };
  // Blocks of one message are adjacent; a repeat replaces the earlier reading.
  if (state.claudePending && state.claudePending.id !== next.id) commitClaudePending(state);
  state.claudePending = next;
  state.sawTokens = true;
}

function applyCodexLine(state: ScanState, line: string): void {
  if (line.includes("\"turn_context\"")) {
    const payload = record(parseJson(line)?.payload);
    const model = typeof payload?.model === "string" ? payload.model.trim() : "";
    if (model) state.model = model;
    return;
  }
  if (!line.includes("\"token_count\"")) return;
  const payload = record(parseJson(line)?.payload);
  if (payload?.type !== "token_count") return;
  observeBilling(state, record(payload.rate_limits) ?? payload);
  const total = record(record(payload.info)?.total_token_usage);
  if (!total) return;
  // total_token_usage is already cumulative for the session; the newest wins.
  const input = num(total.input_tokens);
  const cacheRead = num(total.cached_input_tokens);
  const cacheWrite = num(total.cache_write_input_tokens ?? total.cache_creation_input_tokens);
  state.totals = {
    input: Math.max(0, input - cacheRead - cacheWrite),
    output: num(total.output_tokens),
    cacheRead,
    cacheWrite,
    reasoningOutput: num(total.reasoning_output_tokens),
  };
  state.sawTokens = true;
}

function applyPiLine(state: ScanState, line: string): void {
  if (!line.includes("\"usage\"")) return;
  const message = record(parseJson(line)?.message);
  if (!message || message.role !== "assistant") return;
  const model = typeof message.model === "string" ? message.model.trim() : "";
  if (model) state.model = model;
  const usage = record(message.usage);
  if (!usage) return;
  observeBilling(state, message, usage);
  state.totals.reasoningOutput += num(usage.reasoningOutputTokens);
  state.totals.input += num(usage.input);
  state.totals.output += num(usage.output);
  state.totals.cacheRead += num(usage.cacheRead);
  state.totals.cacheWrite += num(usage.cacheWrite);
  state.sawTokens = true;
}

function applyAntigravityLine(state: ScanState, line: string): void {
  if (!line.includes("\"PLANNER_RESPONSE\"")) return;
  const entry = parseJson(line);
  if (!entry || entry.type !== "PLANNER_RESPONSE") return;
  const model = typeof entry.model === "string" ? entry.model.trim() : "";
  if (model) state.model = model;
  observeBilling(state, entry);
  const input = num(entry.input_tokens);
  const output = num(entry.output_tokens);
  const cacheRead = num(entry.cache_read_tokens);
  const cacheWrite = num(entry.cache_write_tokens);
  if (input > 0 || output > 0 || cacheRead > 0 || cacheWrite > 0) {
    state.totals.cacheWrite += cacheWrite;
    state.totals.reasoningOutput += num(entry.reasoning_output_tokens);
    state.totals.input += input;
    state.totals.output += output;
    state.totals.cacheRead += cacheRead;
    state.sawTokens = true;
  }
}

function applyUsageLine(state: ScanState, line: string): void {
  if (state.source === "claude") applyClaudeLine(state, line);
  else if (state.source === "codex") applyCodexLine(state, line);
  else if (state.source === "pi") applyPiLine(state, line);
  else if (state.source === "antigravity") applyAntigravityLine(state, line);
}

function clipText(text: string): string {
  const flat = text.replace(/\s+/gu, " ").trim();
  return flat.length <= TURN_TEXT_MAX_CHARS ? flat : `${flat.slice(0, TURN_TEXT_MAX_CHARS - 1)}…`;
}

/** The turn an event shows, or null for tool, system and harness-only events. */
export function turnFromEvent(event: TailEvent): TailSessionLastTurn | null {
  if (event.kind !== "user" && event.kind !== "assistant") return null;
  if (event.kind === "user" && event.prompt?.harnessOnly) return null;
  const raw = event.kind === "user" && event.prompt?.words ? event.prompt.words : event.summary;
  const text = clipText(redactSecrets(raw ?? ""));
  if (!text || PLACEHOLDER_TURN.test(text)) return null;
  return { kind: event.kind, at: Number.isFinite(event.ts) && event.ts > 0 ? event.ts : null, text };
}

function syntheticContext(transcript: DiscoveredTranscript, lineOffset: number): TailContext {
  return {
    process: {
      pid: 0,
      ppid: 0,
      command: `${transcript.source} transcript`,
      etime: "0",
      cwd: transcript.cwd,
      harness: transcript.harness,
      parentChain: [],
      source: transcript.source,
    },
    transcript,
    transcriptPath: transcript.transcriptPath,
    lineOffset,
    state: {},
  };
}

function newestTurn(source: TranscriptSource, transcript: DiscoveredTranscript, lines: string[]): TailSessionLastTurn | null {
  const stop = Math.max(0, lines.length - TURN_TAIL_MAX_EVENTS);
  for (let index = lines.length - 1; index >= stop; index -= 1) {
    const line = lines[index].trim();
    if (!line) continue;
    try {
      const events = parsedEventsToArray(source.parseLine(line, syntheticContext(transcript, index)));
      for (let i = events.length - 1; i >= 0; i--) {
        const turn = turnFromEvent(events[i]);
        if (turn) return turn;
      }
    } catch { /* An unreadable line does not hide the preceding turn. */ }
  }
  return null;
}

/**
 * The newest turn in the file's last TURN_TAIL_BYTES, whatever the scan has
 * reached. When an earlier read already covered the start of that range, only
 * the lines after it are read, and null means its answer still stands.
 */
async function readNewestTurn(
  handle: FileHandle,
  source: TranscriptSource,
  transcript: DiscoveredTranscript,
  resume: ResumePoint | null,
): Promise<{ turn: TailSessionLastTurn | null; resume: ResumePoint | null }> {
  let bytesStart = Math.max(0, transcript.size - TURN_TAIL_BYTES);
  const appended = resume && resume.offset > bytesStart
    ? await readAppended(handle, resume, transcript.size)
    : null;
  let bytes: Buffer;
  let from = 0;
  if (appended && resume) {
    ({ bytes, bytesStart } = appended);
    from = resume.anchor.length;
  } else {
    bytes = await readRange(handle, bytesStart, transcript.size);
    // A range that starts mid-file starts mid-line.
    if (bytesStart > 0) from = bytes.includes(10) ? bytes.indexOf(10) + 1 : bytes.length;
  }
  const turn = newestTurn(source, transcript, bytes.toString("utf8", from).split("\n"));
  // An untimed child-agent turn is timed by the file and by its place in the
  // whole range, so it is always looked for there.
  const timedByFile = Boolean(transcript.subagentId && turn?.at && turn.at >= transcript.mtimeMs);
  if (timedByFile && appended) return await readNewestTurn(handle, source, transcript, null);
  const offset = offsetPastLastNewline(bytes, bytesStart);
  return {
    turn,
    resume: timedByFile ? null : offset === null ? resume : resumePointAt(bytes, bytesStart, offset),
  };
}

/** False when the file no longer holds what the scan read before `state.offset`. */
async function scanStillApplies(
  handle: FileHandle,
  state: ScanState,
  transcript: DiscoveredTranscript,
  file: { dev: number; ino: number },
): Promise<boolean> {
  if (state.file && (state.file.dev !== file.dev || state.file.ino !== file.ino)) return false;
  if (transcript.size < state.offset || transcript.mtimeMs < state.mtimeMs) return false;
  if (!state.scanned || transcript.mtimeMs === state.mtimeMs) return true;
  return await readAppended(handle, state.scanned, state.scanned.offset) !== null;
}

async function advanceScan(
  state: ScanState,
  source: TranscriptSource,
  transcript: DiscoveredTranscript,
  maxBytes: number,
): Promise<ScanState> {
  const handle = await open(state.path, "r");
  try {
    const { dev, ino } = await handle.stat();
    if (!await scanStillApplies(handle, state, transcript, { dev, ino })) {
      // Truncated or replaced: start over.
      Object.assign(state, newState(transcript));
    }
    state.file = { dev, ino };
    if (state.source === "codex" && state.offset === 0 && !state.codexFromStart && transcript.size > CODEX_TAIL_START_BYTES) {
      state.offset = transcript.size - CODEX_TAIL_START_BYTES;
      state.skippingLine = true;
    }
    if (!state.turnReadAt || state.turnReadAt.size !== transcript.size || state.turnReadAt.mtimeMs !== transcript.mtimeMs) {
      const previous = state.turnReadAt;
      const point = previous && transcript.size > previous.size ? previous.resume : null;
      const { turn, resume } = await readNewestTurn(handle, source, transcript, point);
      if (turn) state.lastTurn = turn;
      state.turnReadAt = { size: transcript.size, mtimeMs: transcript.mtimeMs, resume };
    }
    const end = Math.min(transcript.size, state.offset + Math.max(0, maxBytes));
    const startedAt = state.offset;
    const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(0, end - state.offset)));
    while (state.offset < end) {
      const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, end - state.offset), state.offset);
      if (bytesRead <= 0) break;
      state.offset += bytesRead;
      state.scanned = advanceResumePoint(state.scanned, state.offset - bytesRead, buffer.subarray(0, bytesRead));
      const text = state.carry + state.decoder.write(buffer.subarray(0, bytesRead));
      const lines = text.split("\n");
      const carry = lines.pop() ?? "";
      for (const rawLine of lines) {
        if (state.skippingLine) {
          state.skippingLine = false;
          continue;
        }
        const line = rawLine.trim();
        if (!line) continue;
        applyUsageLine(state, line);
      }
      if (carry.length > MAX_LINE_BYTES) state.skippingLine = true;
      // A skipped line stays skipped through its newline, even across chunks.
      retainCarry(state, state.skippingLine ? "" : carry);
      // Yield between chunks so a long scan never holds the event loop.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    state.lastReadBytes = Math.max(0, state.offset - startedAt);
  } finally {
    await handle.close();
  }
  state.mtimeMs = transcript.mtimeMs;
  if (state.source === "codex" && !state.sawTokens && !state.codexFromStart && state.offset >= transcript.size) {
    // No cumulative total near the end: read the whole rollout from the start.
    Object.assign(state, {
      ...newState(transcript), codexFromStart: true, lastReadBytes: state.lastReadBytes,
      lastTurn: state.lastTurn, turnReadAt: state.turnReadAt,
    });
  }
  return state;
}

function removeIdle(state: ScanState): void {
  scanStates.delete(state.path);
  idleBytes -= 2 * state.carry.length;
}

function evictIdle(forCarry: boolean): void {
  // Reclaim EOF entries first. Among unfinished scans protect the furthest
  // progress, then the oldest on ties, so rotating batches can make progress.
  let victim: ScanState | undefined;
  for (const candidate of scanStates.values()) {
    if (forCarry && !candidate.carry.length) continue;
    if (candidate.offset >= (candidate.turnReadAt?.size ?? 0)) {
      victim = candidate;
      break;
    }
    if (!victim || candidate.offset <= victim.offset) victim = candidate;
  }
  if (!victim) throw new Error("No idle usage scan to evict");
  removeIdle(victim);
}

export function retainedCarryBytes(): number {
  let bytes = idleBytes;
  for (const state of active) bytes += 2 * state.carry.length;
  return bytes;
}

function retainCarry(state: ScanState, carry: string): void {
  const growth = 2 * (carry.length - state.carry.length);
  while (growth > 0 && retainedCarryBytes() + growth > CARRY_BUDGET) evictIdle(true);
  state.carry = carry;
}

function admitScans(): void {
  // Leave room for one unfinished checkpoint when batches rotate through
  // more files than fit. Otherwise two cold scans could repeatedly displace
  // both previous checkpoints before either gets its next slice.
  let slots = SCAN_SLOTS;
  if (waiting.length && idleBytes) {
    for (const state of scanStates.values()) {
      if (state.carry && state.offset < (state.turnReadAt?.size ?? 0)) {
        slots--;
        break;
      }
    }
  }
  while (waiting.length && active.size < slots) waiting.shift()?.();
}

function runScan(source: TranscriptSource, transcript: DiscoveredTranscript, maxBytes: number): Promise<ScanState> {
  // FIFO admission. Queued requests hold no decoder, offset or carry.
  return new Promise(resolve => {
    waiting.push(() => resolve(scanInSlot(source, transcript, maxBytes)));
    admitScans();
  });
}

async function scanInSlot(source: TranscriptSource, transcript: DiscoveredTranscript, maxBytes: number) {
  const cached = scanStates.get(transcript.transcriptPath);
  if (cached) removeIdle(cached);
  else if (scanStates.size + active.size >= SCAN_STATE_LIMIT) evictIdle(false);
  const state = cached ?? newState(transcript);
  active.add(state);
  try {
    await advanceScan(state, source, transcript, Math.min(maxBytes, TAIL_SESSION_USAGE_SCAN_BYTES));
    // Only publish successful scans; an I/O failure may have mutated the decoder.
    scanStates.set(state.path, state);
    idleBytes += 2 * state.carry.length;
    return state;
  } finally {
    active.delete(state);
    admitScans();
  }
}

function usageFromState(state: ScanState, transcript: DiscoveredTranscript): TailSessionUsage {
  const totals = { ...state.totals };
  const pending = state.claudePending;
  if (pending) {
    totals.input += pending.input;
    totals.output += pending.output;
    totals.cacheRead += pending.cacheRead;
    totals.cacheWrite += pending.cacheWrite;
  }
  return {
    sessionId: transcript.sessionId ?? transcript.transcriptPath,
    source: transcript.source,
    transcriptPath: transcript.transcriptPath,
    model: state.model,
    billingMode: state.billingMode,
    tokens: state.sawTokens
      ? {
        input: totals.input,
        output: totals.output,
        cacheRead: totals.cacheRead,
        cacheWrite: totals.cacheWrite,
        ...(totals.reasoningOutput > 0 ? { reasoningOutput: totals.reasoningOutput } : {}),
      }
      : null,
    lastTurn: state.lastTurn,
    scannedBytes: state.offset,
    size: transcript.size,
    complete: state.offset >= transcript.size,
  };
}

/**
 * Read a line-based transcript's usage, continuing from where the previous
 * read for the same file stopped. Concurrent reads of one file share a scan.
 */
export async function readLineTranscriptUsage(
  source: TranscriptSource,
  transcript: DiscoveredTranscript,
  maxBytes: number = TAIL_SESSION_USAGE_SCAN_BYTES,
): Promise<TailSessionUsage & { lastReadBytes: number }> {
  const path = transcript.transcriptPath;
  let scan = scansInFlight.get(path);
  if (!scan) {
    scan = runScan(source, transcript, maxBytes).finally(() => {
      scansInFlight.delete(path);
    });
    scansInFlight.set(path, scan);
  }
  const state = await scan;
  return { ...usageFromState(state, transcript), lastReadBytes: state.lastReadBytes };
}

/** For whole-file sources: no usage in the transcript, last turn from buffered events. */
export function usageFromEvents(transcript: DiscoveredTranscript, events: readonly TailEvent[]): TailSessionUsage {
  let lastTurn: TailSessionLastTurn | null = null;
  for (let index = events.length - 1; index >= 0 && !lastTurn; index -= 1) {
    lastTurn = turnFromEvent(events[index]);
  }
  return {
    sessionId: transcript.sessionId ?? transcript.transcriptPath,
    source: transcript.source,
    transcriptPath: transcript.transcriptPath,
    model: null,
    tokens: null,
    lastTurn,
    scannedBytes: 0,
    size: transcript.size,
    complete: true,
  };
}

export function resetSessionUsageForTest(): void {
  idleBytes = 0;
  scanStates.clear();
  scansInFlight.clear();
}
