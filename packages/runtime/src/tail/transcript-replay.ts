import { open, type FileHandle } from "node:fs/promises";

import { registeredSecretCount } from "@openscout/agent-sessions/secret-redaction";

import { resolveTailThinkingMode } from "../user-config.js";
import { latestTailSessionModel, modelFromTailRaw, rememberTranscriptModel } from "./session-model.js";
import {
  offsetPastLastNewline,
  readAppended,
  readRange,
  resumePointAt,
  splitLineSpans,
  type LineSpan,
  type ResumePoint,
} from "./transcript-files.js";
import {
  parsedEventsToArray,
  type AnyTranscriptSource as TranscriptSource,
  type TailContext,
  type TailEvent,
  type TailEventKind,
} from "./types.js";

/**
 * Replays of a line transcript: its last `lineLimit` lines within its last
 * `readBytes` bytes, parsed in order from a fresh parser state.
 *
 * A live transcript is replayed on every poll and gains a few lines between
 * two of them. A replay therefore keeps its parsed lines, and the next one
 * parses only what the file gained. The result is the one a whole read gives,
 * field for field. Three things tie a line to the window it is read in, and
 * each is applied again as the window moves on: its offset (`atLineOffset`),
 * the earlier line it leaned on (`usesLine`), and the model it inherits.
 */

/** Most lines a replay looks back over for the kinds it was asked for. */
const KIND_SCAN_MAX_LINES = 65_536;

export type TranscriptReplayRequest = {
  source: TranscriptSource;
  transcriptPath: string;
  context: TailContext;
  lineLimit: number;
  initialReadBytes: number;
  maxReadBytes: number;
  /** Return only these kinds, and look further back until `kindQuota` are found. */
  kinds?: Set<TailEventKind> | null;
  kindQuota?: number;
  compact: (event: TailEvent) => TailEvent;
};

type ReplayLine = {
  start: number;
  end: number;
  /** Counts lines across every replay this one continues, so parser state can refer to a line by it. */
  sequence: number;
  /** Null when the line parsed to nothing, or to a kind the replay was not asked for. */
  event: TailEvent | null;
  /** The model this line names itself, and the session it names it for. */
  named: { model: string; sessionId: string } | null;
  /** The earliest line whose recorded state this one used. */
  leansOn: number | null;
};

/** What one replay leaves for the next. Never changed once returned. */
export type KeptReplay = {
  dev: number;
  ino: number;
  size: number;
  mtimeMs: number;
  settings: string;
  resume: ResumePoint;
  /** The window's terminated lines. */
  lines: ReplayLine[];
  /** True when `lines` starts at the file's first line. */
  fromFileStart: boolean;
  lineLimit: number;
  readBytes: number;
  parserState: Record<string, unknown>;
  events: TailEvent[];
};

export type TranscriptReplay = { events: TailEvent[]; kept: KeptReplay | null };

const UNREADABLE: TranscriptReplay = { events: [], kept: null };

/** Settings that change how a line reads; a kept line is only as good as these. */
function replaySettings(): string {
  return `${registeredSecretCount()}:${resolveTailThinkingMode()}`;
}

/**
 * Whether the next replay may build on this one. A transcript whose folder is
 * still unknown learns it from a line, so its lines are always read together.
 */
function canKeep(request: TranscriptReplayRequest): boolean {
  return Boolean(request.source.atLineOffset && request.context.transcript.cwd);
}

export async function replayTranscript(
  request: TranscriptReplayRequest,
  kept?: KeptReplay | null,
): Promise<TranscriptReplay> {
  let handle: FileHandle;
  try {
    handle = await open(request.transcriptPath, "r");
  } catch {
    return UNREADABLE;
  }
  try {
    const stats = await handle.stat();
    const file = { dev: stats.dev, ino: stats.ino, size: stats.size, mtimeMs: stats.mtimeMs, settings: replaySettings() };
    if (stats.size <= 0) return UNREADABLE;
    return (kept && canKeep(request) ? await continueReplay(handle, request, file, kept) : null)
      ?? await readReplay(handle, request, file);
  } finally {
    await handle.close().catch(() => {});
  }
}

type ReplayFile = Pick<KeptReplay, "dev" | "ino" | "size" | "mtimeMs" | "settings">;

async function continueReplay(
  handle: FileHandle,
  request: TranscriptReplayRequest,
  file: ReplayFile,
  kept: KeptReplay,
): Promise<TranscriptReplay | null> {
  if (file.settings !== kept.settings || file.dev !== kept.dev || file.ino !== kept.ino) return null;
  if (file.size === kept.size && file.mtimeMs === kept.mtimeMs) return { events: kept.events, kept };
  // Only growth is an append. A write that kept the size changed something else.
  if (file.size <= kept.size || file.size - kept.resume.offset > kept.readBytes) return null;

  let appended;
  try {
    appended = await readAppended(handle, kept.resume, file.size);
  } catch {
    return null;
  }
  if (!appended) return null;

  const spans = splitLineSpans(appended.bytes, appended.bytesStart, kept.resume.anchor.length);
  const inherited = inheritedModels(request, kept.lines);
  const parsed = parseLines(request, spans, kept.lines[kept.lines.length - 1].sequence + 1, kept.parserState);
  if (!parsed) return null;
  const lines = [...kept.lines, ...parsed];

  let { lineLimit, readBytes } = firstWindow(request);
  let from = windowStart(lines, file.size, lineLimit, readBytes);
  while (!windowSuffices(request, lines, from, file.size, lineLimit, readBytes)) {
    const wider = widerWindow(request, lineLimit, readBytes);
    if (!wider) break;
    // Lines before the kept window were let go; only a whole read has them.
    if (!kept.fromFileStart && (wider.lineLimit > kept.lineLimit || wider.readBytes > kept.readBytes)) return null;
    ({ lineLimit, readBytes } = wider);
    from = windowStart(lines, file.size, lineLimit, readBytes);
  }

  const window = await alignWindow(handle, request, lines.slice(from), inherited);
  if (!window) return null;
  return finishReplay(request, file, {
    window,
    unterminated: spans.at(-1)?.terminated === false,
    fromFileStart: kept.fromFileStart && from === 0,
    lineLimit,
    readBytes,
    parserState: kept.parserState,
    resume: resumeAfter(appended.bytes, appended.bytesStart) ?? kept.resume,
  });
}

async function readReplay(
  handle: FileHandle,
  request: TranscriptReplayRequest,
  file: ReplayFile,
): Promise<TranscriptReplay> {
  let { lineLimit, readBytes } = firstWindow(request);
  // Bytes from `bytesStart` on. A wider window adds only what precedes them.
  let bytes: Buffer = Buffer.alloc(0);
  let bytesStart = file.size;
  while (true) {
    const start = Math.max(0, file.size - readBytes);
    if (start < bytesStart) {
      try {
        const earlier = await readRange(handle, start, bytesStart);
        bytes = bytes.length > 0 ? Buffer.concat([earlier, bytes]) : earlier;
      } catch {
        return UNREADABLE;
      }
      bytesStart = start;
    }
    // A window that starts mid-file starts mid-line, as far as it can tell.
    const firstNewline = start > 0 ? bytes.indexOf(10) : -1;
    const spans = start > 0 && firstNewline < 0
      ? []
      : splitLineSpans(bytes, bytesStart, firstNewline + 1);
    const windowed = spans.slice(-lineLimit);

    const parserState: Record<string, unknown> = {};
    const parsed = parseLines(request, windowed, 0, parserState);
    const events = parsed ? [] : parseWithoutKeeping(request, windowed);
    const enough = parsed
      ? windowSuffices(request, parsed, 0, file.size, lineLimit, readBytes)
      : eventsSuffice(request, events, windowed.length, file.size, lineLimit, readBytes);
    const wider = enough ? null : widerWindow(request, lineLimit, readBytes);
    if (wider) {
      ({ lineLimit, readBytes } = wider);
      continue;
    }
    if (!parsed) return { events, kept: null };
    const resume = resumeAfter(bytes, bytesStart);
    return finishReplay(request, file, {
      window: parsed,
      unterminated: windowed.at(-1)?.terminated === false,
      fromFileStart: start === 0 && windowed.length === spans.length,
      lineLimit,
      readBytes,
      parserState,
      resume,
    });
  }
}

function finishReplay(
  request: TranscriptReplayRequest,
  file: ReplayFile,
  replay: Pick<KeptReplay, "fromFileStart" | "lineLimit" | "readBytes" | "parserState"> & {
    window: ReplayLine[];
    unterminated: boolean;
    resume: ResumePoint | null;
  },
): TranscriptReplay {
  const { window, unterminated, resume } = replay;
  const events = window.flatMap((line) => line.event ?? []);
  noteNewestModel(request, window);
  // A line still being written is parsed again once it ends.
  const lines = unterminated ? window.slice(0, -1) : window;
  if (!resume || lines.length === 0 || !canKeep(request)) return { events, kept: null };
  return {
    events,
    kept: {
      ...file,
      resume,
      lines,
      fromFileStart: replay.fromFileStart,
      lineLimit: replay.lineLimit,
      readBytes: replay.readBytes,
      parserState: replay.parserState,
      events,
    },
  };
}

function resumeAfter(bytes: Buffer, bytesStart: number): ResumePoint | null {
  const offset = offsetPastLastNewline(bytes, bytesStart);
  return offset === null ? null : resumePointAt(bytes, bytesStart, offset);
}

// ── Windows ──────────────────────────────────────────────────────────

function kindQuota(request: TranscriptReplayRequest): number | null {
  return request.kinds?.size ? Math.max(1, request.kindQuota ?? 1) : null;
}

function firstWindow(request: TranscriptReplayRequest): { lineLimit: number; readBytes: number } {
  return {
    lineLimit: Math.max(1, request.lineLimit),
    readBytes: Math.max(1, Math.min(request.initialReadBytes, request.maxReadBytes)),
  };
}

function widerWindow(
  request: TranscriptReplayRequest,
  lineLimit: number,
  readBytes: number,
): { lineLimit: number; readBytes: number } | null {
  const maxLines = Math.max(1, request.lineLimit, KIND_SCAN_MAX_LINES);
  const wider = {
    lineLimit: Math.min(maxLines, lineLimit * 2),
    readBytes: Math.min(request.maxReadBytes, readBytes * 2),
  };
  return wider.lineLimit === lineLimit && wider.readBytes === readBytes ? null : wider;
}

/** Index of the first line a whole read of the window would return. */
function windowStart(lines: readonly ReplayLine[], size: number, lineLimit: number, readBytes: number): number {
  const byteFrom = size - readBytes;
  let low = 0;
  if (byteFrom > 0) {
    let high = lines.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (lines[middle].start > byteFrom) high = middle;
      else low = middle + 1;
    }
  }
  return Math.max(low, lines.length - lineLimit);
}

function windowSuffices(
  request: TranscriptReplayRequest,
  lines: readonly ReplayLine[],
  from: number,
  size: number,
  lineLimit: number,
  readBytes: number,
): boolean {
  const quota = kindQuota(request);
  if (quota === null || (readBytes >= size && lines.length - from < lineLimit)) return true;
  let matching = 0;
  for (let index = lines.length - 1; index >= from; index -= 1) {
    if (lines[index].event && ++matching >= quota) return true;
  }
  return false;
}

function eventsSuffice(
  request: TranscriptReplayRequest,
  events: readonly TailEvent[],
  lineCount: number,
  size: number,
  lineLimit: number,
  readBytes: number,
): boolean {
  const quota = kindQuota(request);
  return quota === null || events.length >= quota || (readBytes >= size && lineCount < lineLimit);
}

// ── Lines ────────────────────────────────────────────────────────────

function wantedEvent(request: TranscriptReplayRequest, event: TailEvent): TailEvent | null {
  return !request.kinds?.size || request.kinds.has(event.kind) ? request.compact(event) : null;
}

/** Null when a line cannot be kept on its own terms: this source's lines are read together. */
function parseLines(
  request: TranscriptReplayRequest,
  spans: readonly LineSpan[],
  firstSequence: number,
  state: Record<string, unknown>,
): ReplayLine[] | null {
  if (!request.source.atLineOffset) return null;
  const lines: ReplayLine[] = [];
  for (const span of spans) {
    const line = parseLine(request, span, firstSequence + lines.length, state);
    if (!line) return null;
    lines.push(line);
  }
  return lines;
}

function parseLine(
  request: TranscriptReplayRequest,
  span: Pick<LineSpan, "start" | "end" | "text">,
  sequence: number,
  state: Record<string, unknown>,
): ReplayLine | null {
  let leansOn: number | null = null;
  const events = parsedEventsToArray(request.source.parseLine(span.text, {
    ...request.context,
    lineOffset: sequence,
    state,
    usesLine: (offset) => { leansOn = Math.min(leansOn ?? offset, offset); },
  }));
  if (events.length > 1) return null;
  const event = events[0];
  const model = event ? modelFromTailRaw(event.raw) : null;
  return {
    start: span.start,
    end: span.end,
    sequence,
    event: event ? wantedEvent(request, event) : null,
    named: model ? { model, sessionId: event.sessionId } : null,
    leansOn,
  };
}

function parseWithoutKeeping(request: TranscriptReplayRequest, spans: readonly LineSpan[]): TailEvent[] {
  const state: Record<string, unknown> = {};
  return spans.flatMap((span, index) => (
    parsedEventsToArray(request.source.parseLine(span.text, { ...request.context, lineOffset: index, state }))
      .flatMap((event) => wantedEvent(request, event) ?? [])
  ));
}

/** Make a window that has moved on read as if it had just been parsed whole. */
async function alignWindow(
  handle: FileHandle,
  request: TranscriptReplayRequest,
  lines: readonly ReplayLine[],
  inherited: (event: TailEvent) => string | null,
): Promise<ReplayLine[] | null> {
  if (!request.source.atLineOffset) return null;
  const first = lines[0]?.sequence ?? 0;
  const aligned: ReplayLine[] = [];
  for (const [index, kept] of lines.entries()) {
    let line = kept;
    if (line.leansOn !== null && line.leansOn < first && line.event) {
      // What it leaned on has left the window: read this one line on its own.
      let alone: ReplayLine | null;
      try {
        const text = (await readRange(handle, line.start, line.end)).toString("utf8");
        alone = parseLine(request, { start: line.start, end: line.end, text }, line.sequence, {});
      } catch {
        return null;
      }
      if (!alone) return null;
      line = alone;
    }
    const event = line.event
      ? request.source.atLineOffset(line.event, index, { ...request.context, lineOffset: index })
      : null;
    aligned.push(event === line.event ? line : { ...line, event });
  }
  return applyModels(aligned, inherited);
}

// ── Models ───────────────────────────────────────────────────────────

/**
 * The model a line inherits when none before it in the window names one: the
 * latest known for its session when the read began, so call this before parsing.
 */
function inheritedModels(
  request: TranscriptReplayRequest,
  kept: readonly ReplayLine[],
): (event: TailEvent) => string | null {
  const known = new Map<string, string | null>();
  const lookup = (sessionId: string): string | null => {
    if (!known.has(sessionId)) known.set(sessionId, latestTailSessionModel(request.source.name, sessionId));
    return known.get(sessionId) ?? null;
  };
  if (request.context.transcript.sessionId) lookup(request.context.transcript.sessionId);
  for (const line of kept) if (line.event) lookup(line.event.sessionId);
  return (event) => lookup(event.sessionId);
}

function applyModels(
  lines: readonly ReplayLine[],
  inherited: (event: TailEvent) => string | null,
): ReplayLine[] {
  let named: string | null = null;
  return lines.map((line) => {
    if (line.named) named = line.named.model;
    if (!line.event) return line;
    const model = named ?? inherited(line.event);
    if ((line.event.model ?? null) === model) return line;
    const { model: _previous, ...rest } = line.event;
    return { ...line, event: model ? { ...rest, model } : rest };
  });
}

/** Parsing records the newest model a transcript names; a kept line has to do the same. */
function noteNewestModel(request: TranscriptReplayRequest, lines: readonly ReplayLine[]): void {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const named = lines[index].named;
    if (!named) continue;
    rememberTranscriptModel(request.source.name, named.sessionId, named.model, request.context.transcript);
    return;
  }
}
