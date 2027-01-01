import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { projectCodexAssistantText } from "@openscout/agent-sessions/adapters/codex/host-metadata";
import { redactPreviewRecord, redactSessionText } from "./session-text-redaction.js";
import {
  NORMALIZED_SESSION_LIMITS,
  NORMALIZED_SESSION_SCHEMA,
  NormalizedSessionSchema,
  SESSION_RAW_SLICE_SCHEMA,
  SessionRawRefSchema,
  SessionRawSliceSchema,
  type NormalizedAgentReply,
  type NormalizedBlocker,
  type NormalizedSession,
  type NormalizedSessionState,
  type NormalizedToolCall,
  type NormalizedToolCallKind,
  type NormalizedTurn,
  type ObservedSessionIdentity,
  type SessionRawRef,
  type SessionRawSlice,
} from "@openscout/protocol";
import { ObservedSessionReadError } from "./broker-observed-sessions-read.js";
import {
  classifyToolAction,
  foldHomePrefix,
  projectTranscriptBrief,
  readBoundedTranscriptWindow,
  redactAndClip,
  resolveBriefTranscript,
  SESSION_BRIEF_ACTIVE_WINDOW_MS,
  readExactRange,
  type BoundedTranscriptWindow,
  SessionBriefError,
  type ProjectedTranscript,
  type SessionBriefReadDeps,
} from "./broker-session-brief-read.js";
import { detectEndOfTurnAsk, formatEndOfTurnAsk, type EndOfTurnAsk } from "./session-turn-ask.js";
import { CODEX_TRANSCRIPT_FORMAT } from "./harness-adapter/transcript-descriptors.js";
import { tailSourceFor } from "./tail/service.js";
import {
  parsedEventsToArray,
  type DiscoveredTranscript,
  type TailContext,
  type TailEvent,
  type AnyTranscriptSource,
} from "./tail/types.js";

/**
 * Normalized session reads (`GET /v1/observed-sessions/normalized`) and raw
 * slice reads (`GET /v1/observed-sessions/raw`). Both are local-only,
 * read-only, bounded and redacted. A raw ref never names a file: it resolves
 * through the session identity to the transcript Scout already discovered for
 * that session, so a caller cannot reach any other file.
 */

const MAX_CONCURRENT_READS = 4;
/** Harnesses whose transcripts the brief projection parses natively. */
const BRIEF_NATIVE_HARNESSES = new Set(["claude", "codex", "pi", "antigravity"]);
const MAX_RAW_REF_PARAM_CHARS = 2_048;
const QUESTION_TOOL_NAMES = new Set(["askuserquestion", "ask_question", "request_user_input"]);

type Span = { byteStart: number; byteEnd: number } | { recordId: string };

type LineWindow = {
  lines: Array<{ text: string; byteStart: number; byteEnd: number }>;
  truncated: boolean;
  bytesRead: number;
};

type Draft =
  | { type: "operator"; id: string; at: number | null; text: string; span: Span }
  | { type: "reply"; id: string; at: number | null; text: string; span: Span }
  | { type: "call"; callId: string; at: number | null; name: string; input: unknown; span: Span }
  | { type: "result"; callId: string; failed: boolean; at: number | null; span: Span };

type TurnBuild = {
  prompt: Extract<Draft, { type: "operator" }> | null;
  replies: Array<Extract<Draft, { type: "reply" }>>;
  calls: Array<{ draft: Extract<Draft, { type: "call" }>; status: NormalizedToolCall["status"]; resultSpan: Span | null }>;
  lastItem: "reply" | "call" | "result" | null;
  firstSpan: Span | null;
  lastSpan: Span | null;
  startedAt: number | null;
  endedAt: number | null;
};

class NormalizedReadError extends Error {
  constructor(public code: string, public status: number) {
    super(code);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function firstStr(record: Record<string, unknown> | null | undefined, keys: readonly string[]): string | null {
  if (!record) return null;
  for (const key of keys) {
    const value = str(record[key]);
    if (value) return value;
  }
  return null;
}

function textOfContent(content: unknown, types: ReadonlySet<string>): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === "string" && part.trim()) parts.push(part.trim());
    else if (isRecord(part) && typeof part.text === "string" && part.text.trim() && (!part.type || types.has(String(part.type)))) {
      parts.push(part.text.trim());
    }
  }
  return parts.join("\n").trim();
}

const TEXT_TYPES = new Set(["text", "output_text", "input_text"]);

/** Keep byte positions from the same bounded read used to determine state. */
function readLineWindow(window: BoundedTranscriptWindow): LineWindow {
  const { tailOffset: start, tailBytes: raw } = window;
  let cursor = 0;
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const lines: LineWindow["lines"] = [];
  while (cursor < raw.length) {
    const newline = raw.indexOf(0x0a, cursor);
    // An unterminated final line may still be mid-write; keep it only when it parses.
    const end = newline >= 0 ? newline : raw.length;
    const text = decoder.decode(raw.subarray(cursor, end));
    if (text.trim() && (newline >= 0 || isJsonLine(text))) {
      lines.push({ text, byteStart: start + cursor, byteEnd: start + (newline >= 0 ? newline + 1 : end) });
    }
    cursor = end + 1;
  }
  return { lines, truncated: window.headTailTruncated, bytesRead: window.transcriptBytes };
}

function isJsonLine(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

function wholeFileText(window: BoundedTranscriptWindow): string {
  if (window.headTailTruncated) throw new NormalizedReadError("session_source_too_large", 413);
  // Devin's tail parser retries invalid input from disk. Only pass a complete,
  // already bounded document so that fallback can never run on these routes.
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(window.tailBytes);
    const document: unknown = JSON.parse(text);
    if (isRecord(document) && Array.isArray(document.steps)) return text;
  } catch {
    // Do not echo parser messages or any part of an invalid transcript.
  }
  throw new NormalizedReadError("session_source_malformed", 422);
}

function syntheticContext(transcript: DiscoveredTranscript, lineOffset: number, state: Record<string, unknown>): TailContext {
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
    // Sources may fill in a missing cwd; never mutate the shared discovery record.
    transcript: { ...transcript },
    transcriptPath: transcript.transcriptPath,
    lineOffset,
    state,
  };
}

function toolInput(record: Record<string, unknown>): unknown {
  for (const key of ["input", "tool_input", "arguments", "args", "tool_arg"]) {
    if (record[key] !== undefined) return record[key];
  }
  return undefined;
}

function resultFailed(record: Record<string, unknown>): boolean {
  if (record.is_error === true || record.isError === true) return true;
  const status = typeof record.status === "string" ? record.status.toLowerCase() : "";
  if (status === "error" || status === "failed" || status === "failure") return true;
  const output = record.output;
  const text = typeof output === "string" ? output.slice(0, 512) : "";
  const exit = /(?:process exited with code|exit code:?)\s*(-?\d+)/iu.exec(text);
  if (exit && Number.parseInt(exit[1]!, 10) !== 0) return true;
  if (isRecord(output) && typeof output.exit_code === "number" && output.exit_code !== 0) return true;
  return false;
}

/**
 * Turn one tail event into normalized drafts. Known record shapes (Claude
 * content blocks, Codex payloads, Pi messages, Kimi loop events) give exact
 * call ids and full text; anything else uses the tail event kind and summary.
 */
function draftsFromEvent(event: TailEvent, span: Span): Draft[] {
  const raw = isRecord(event.raw) ? event.raw : {};
  const at = Number.isFinite(event.ts) && event.ts > 0 ? Math.round(event.ts) : null;
  const drafts: Draft[] = [];

  if (event.kind === "user") {
    if (event.prompt?.harnessOnly) return drafts;
    const words = event.prompt?.words?.trim();
    const text = words || event.summary;
    if (text?.trim()) drafts.push({ type: "operator", id: event.id, at, text, span });
    return drafts;
  }

  const message = isRecord(raw.message) ? raw.message : null;
  const payload = isRecord(raw.payload) ? raw.payload : null;
  const loopEvent = isRecord(raw.event) ? raw.event : null;

  // Claude content blocks and Pi message parts: text, tool calls and results on one record.
  if (message && Array.isArray(message.content)) {
    const text: string[] = [];
    for (const part of message.content) {
      if (!isRecord(part)) continue;
      if (part.type === "tool_use" || part.type === "toolCall") {
        const callId = firstStr(part, ["id", "tool_use_id"]) ?? `${event.id}:${drafts.length}`;
        const name = firstStr(part, ["name", "tool_name"]) ?? "tool";
        drafts.push({ type: "call", callId, at, name, input: part.input ?? part.arguments, span });
      } else if (part.type === "tool_result") {
        const callId = firstStr(part, ["tool_use_id", "id"]);
        if (callId) drafts.push({ type: "result", callId, failed: part.is_error === true, at, span });
      } else if (TEXT_TYPES.has(String(part.type)) && typeof part.text === "string" && part.text.trim()) {
        text.push(part.text.trim());
      }
    }
    if (message.role === "toolResult") {
      const callId = firstStr(message, ["toolCallId"]);
      if (callId) drafts.push({ type: "result", callId, failed: message.isError === true || message.is_error === true, at, span });
      return drafts;
    }
    if (text.length > 0 && (event.kind === "assistant" || event.kind === "tool")) {
      drafts.unshift({ type: "reply", id: event.id, at, text: text.join("\n"), span });
    }
    // Thinking-only or empty records carry nothing for the normalized view.
    return drafts;
  }

  if (event.kind === "assistant") {
    const original = str(raw.text)
      ?? (loopEvent && isRecord(loopEvent.part) ? str(loopEvent.part.text) : null)
      ?? (payload ? str(payload.message) ?? (textOfContent(payload.content, TEXT_TYPES) || null) : null)
      ?? str(raw.message)
      ?? str(raw.content)
      ?? event.summary;
    const text = event.source === CODEX_TRANSCRIPT_FORMAT.eventSource ? projectCodexAssistantText(original).text : original;
    if (text?.trim()) drafts.push({ type: "reply", id: event.id, at, text, span });
    return drafts;
  }

  if (event.kind === "tool") {
    const source = payload ?? loopEvent ?? raw;
    const callId = firstStr(source, ["call_id", "toolCallId", "tool_call_id", "tool_use_id", "id"])
      ?? firstStr(raw, ["tool_use_id", "tool_call_id"])
      ?? event.id;
    const name = firstStr(source, ["name", "tool_name", "toolName", "function_name"]) ?? firstStr(raw, ["tool_name", "name"]) ?? event.summary.split(/[\s(:]/u, 1)[0] ?? "tool";
    drafts.push({ type: "call", callId, at, name, input: toolInput(source) ?? toolInput(raw), span });
    return drafts;
  }

  if (event.kind === "tool-result") {
    const source = payload ?? loopEvent ?? raw;
    const callId = firstStr(source, ["call_id", "toolCallId", "tool_call_id", "tool_use_id", "source_call_id"])
      ?? firstStr(raw, ["tool_use_id", "tool_call_id"]);
    if (callId) {
      const nested = isRecord(source.result) ? source.result : null;
      drafts.push({ type: "result", callId, failed: resultFailed(source) || (nested ? resultFailed(nested) : false), at, span });
    }
  }
  return drafts;
}

function toolKind(name: string, classified: ReturnType<typeof classifyToolAction>): NormalizedToolCallKind {
  if (QUESTION_TOOL_NAMES.has(name.trim().toLowerCase())) return "question";
  if (classified.kind === "command" || classified.kind === "file_change" || classified.kind === "subagent") return classified.kind;
  if (classified.touchedPaths.some((touch) => touch.state === "read")) return "read";
  return "tool_call";
}

function clipId(id: string): string {
  return redactSessionText(id).slice(0, 512);
}

function makeRef(identity: ObservedSessionIdentity, span: Span | null): SessionRawRef | null {
  if (!span) return null;
  if ("recordId" in span) {
    // A clipped id could point to a different record.
    if (span.recordId.length > 256 || redactSessionText(span.recordId) !== span.recordId) return null;
    return { kind: "record_id", harness: identity.harness, nativeSessionId: identity.nativeSessionId, recordId: span.recordId };
  }
  return { kind: "jsonl_span", harness: identity.harness, nativeSessionId: identity.nativeSessionId, byteStart: span.byteStart, byteEnd: span.byteEnd };
}

function mergeSpans(first: Span | null, last: Span | null): Span | null {
  if (!first || !last || "recordId" in first || "recordId" in last) return null;
  return { byteStart: first.byteStart, byteEnd: Math.max(first.byteEnd, last.byteEnd) };
}

function buildTurns(drafts: readonly Draft[]): TurnBuild[] {
  const turns: TurnBuild[] = [];
  const callsById = new Map<string, TurnBuild["calls"][number]>();
  let current: TurnBuild | null = null;
  const touch = (turn: TurnBuild, span: Span, at: number | null): void => {
    turn.firstSpan ??= span;
    turn.lastSpan = span;
    if (at !== null) {
      turn.startedAt ??= at;
      turn.endedAt = Math.max(turn.endedAt ?? 0, at);
    }
  };
  const newTurn = (prompt: TurnBuild["prompt"]): TurnBuild => {
    const turn: TurnBuild = { prompt, replies: [], calls: [], lastItem: null, firstSpan: null, lastSpan: null, startedAt: null, endedAt: null };
    turns.push(turn);
    return turn;
  };

  for (const draft of drafts) {
    if (draft.type === "operator") {
      current = newTurn(draft);
      touch(current, draft.span, draft.at);
      continue;
    }
    current ??= newTurn(null);
    if (draft.type === "reply") {
      const previous = current.replies.at(-1);
      // Some sources emit the same reply twice (an event and its response item).
      if (previous && previous.text === draft.text) continue;
      current.replies.push(draft);
      current.lastItem = "reply";
    } else if (draft.type === "call") {
      if (callsById.has(draft.callId)) continue;
      const entry = { draft, status: "running" as NormalizedToolCall["status"], resultSpan: null as Span | null };
      callsById.set(draft.callId, entry);
      current.calls.push(entry);
      current.lastItem = "call";
    } else {
      const entry = callsById.get(draft.callId);
      if (!entry) continue;
      entry.status = draft.failed ? "failed" : "completed";
      entry.resultSpan = draft.span;
      current.lastItem = "result";
    }
    touch(current, draft.span, draft.at);
  }
  return turns;
}

function normalizedState(
  projected: ProjectedTranscript,
  ask: EndOfTurnAsk | null,
  lastTurn: TurnBuild | null,
  lastActivityAt: number | null,
  nowMs: number,
  briefNative: boolean,
): NormalizedSessionState {
  switch (projected.activity.state) {
    case "waiting_for_approval":
      return "waiting_on_operator";
    case "working":
      return "working";
    case "errored":
      return "errored";
    default:
      break;
  }
  if (ask) return ask.kind === "stated_blocker" ? "blocked" : "waiting_on_operator";
  if (!lastTurn) return projected.activity.state === "unknown" ? "unknown" : "idle";
  if (
    !briefNative
    && lastActivityAt !== null
    && nowMs - lastActivityAt < SESSION_BRIEF_ACTIVE_WINDOW_MS
    && lastTurn.lastItem !== "reply"
  ) {
    return "working";
  }
  return "idle";
}

export type NormalizedSessionReadDeps = SessionBriefReadDeps & {
  /** Look up a harness's transcript source; tests inject their own. */
  sourceFor?: (name: string) => AnyTranscriptSource | null;
};

// Only audited, in-memory parsers. OpenCode traverses sidecars or SQLite;
// Grok reads an unbounded updates index and mutates the live tail matcher.
const JSONL_SOURCES = new Set(["claude", "codex", "pi", "antigravity", "kimi", "cursor", "managed-agents", "codex-cloud"]);

async function resolveSession(deps: NormalizedSessionReadDeps, url: URL) {
  const harness = url.searchParams.get("harness");
  if (harness === "opencode" || harness === "grok") throw new NormalizedReadError("session_harness_unsupported", 422);
  const { row, transcript } = await resolveBriefTranscript(deps, url, { transcriptsOnly: true });
  const name = transcript.source;
  if (name !== "devin" && !JSONL_SOURCES.has(name)) throw new NormalizedReadError("session_harness_unsupported", 422);
  const source = (deps.sourceFor ?? tailSourceFor)(name);
  if (!source || source.name !== name || Boolean(source.parseFile) !== (name === "devin")) {
    throw new NormalizedReadError("session_harness_unsupported", 422);
  }
  return { row, transcript, source };
}

function errorResponse(error: unknown): { status: number; body: unknown } {
  if (error instanceof ObservedSessionReadError) return error.response();
  if (error instanceof NormalizedReadError || error instanceof SessionBriefError) {
    return { status: error.status, body: { error: error.code } };
  }
  return { status: 503, body: { error: "session_source_unavailable" } };
}

function selectorUrl(url: URL, allowed: readonly string[]): URL {
  const selector = new URL("http://local/v1/observed-sessions/brief");
  for (const key of url.searchParams.keys()) {
    if (!allowed.includes(key) || url.searchParams.getAll(key).length !== 1) {
      throw new ObservedSessionReadError(400, "invalid_session_query");
    }
    if (["nodeId", "harness", "nativeSessionId", "ref"].includes(key)) {
      selector.searchParams.set(key, url.searchParams.get(key)!);
    }
  }
  return selector;
}

function readEvents(
  snapshot: BoundedTranscriptWindow,
  source: AnyTranscriptSource,
  transcript: DiscoveredTranscript,
): { entries: Array<{ event: TailEvent; span: Span }>; format: "jsonl" | "records"; bytesRead: number; windowTruncated: boolean; window: { byteStart: number; byteEnd: number } | null } {
  const entries: Array<{ event: TailEvent; span: Span }> = [];
  const state: Record<string, unknown> = {};
  if (source.parseFile) {
    const file = redactPreviewRecord(wholeFileText(snapshot));
    const events = parsedEventsToArray(source.parseFile(file, syntheticContext(transcript, 0, state)));
    for (const event of events) {
      if (event.sessionId !== transcript.sessionId) throw new NormalizedReadError("session_identity_mismatch", 409);
      entries.push({ event, span: { recordId: event.id } });
    }
    return { entries, format: "records", bytesRead: snapshot.transcriptBytes, windowTruncated: false, window: null };
  }
  const window = readLineWindow(snapshot);
  window.lines.forEach((line, index) => {
    let parsed: TailEvent[];
    try {
      parsed = parsedEventsToArray(source.parseLine(redactPreviewRecord(line.text), syntheticContext(transcript, index, state)));
    } catch {
      return;
    }
    for (const event of parsed) entries.push({ event, span: { byteStart: line.byteStart, byteEnd: line.byteEnd } });
  });
  const first = window.lines[0];
  const last = window.lines.at(-1);
  return {
    entries,
    format: "jsonl",
    bytesRead: window.bytesRead,
    windowTruncated: window.truncated,
    window: first && last ? { byteStart: first.byteStart, byteEnd: last.byteEnd } : null,
  };
}

function projectTurn(
  identity: ObservedSessionIdentity,
  turn: TurnBuild,
  index: number,
  isLast: boolean,
  lastOpen: boolean,
  cwd: string | null,
): NormalizedTurn {
  const ended = !(isLast && lastOpen);
  const replies: NormalizedAgentReply[] = turn.replies.map((reply, replyIndex) => ({
    id: clipId(reply.id),
    at: reply.at,
    text: redactAndClip(reply.text, NORMALIZED_SESSION_LIMITS.replyChars) ?? "",
    final: ended && turn.lastItem === "reply" && replyIndex === turn.replies.length - 1,
    rawRef: makeRef(identity, reply.span),
  }));
  const toolCalls: NormalizedToolCall[] = turn.calls.map(({ draft, status, resultSpan }) => {
    const classified = classifyToolAction(draft.name, draft.input, cwd);
    return {
      id: clipId(draft.callId),
      at: draft.at,
      tool: classified.tool.slice(0, 64) || "tool",
      kind: toolKind(draft.name, classified),
      target: classified.target ? classified.target.slice(0, NORMALIZED_SESSION_LIMITS.targetChars) : null,
      // A call with no result in a finished turn: its outcome was never recorded.
      status: status === "running" && ended ? "unknown" : status,
      rawRef: makeRef(identity, draft.span),
      resultRawRef: makeRef(identity, resultSpan),
    };
  });
  const keptReplies = replies.slice(-NORMALIZED_SESSION_LIMITS.repliesPerTurn);
  const keptCalls = toolCalls.slice(-NORMALIZED_SESSION_LIMITS.toolCallsPerTurn);
  return {
    index,
    startedAt: turn.startedAt,
    endedAt: turn.endedAt,
    status: ended ? "ended" : "open",
    prompt: turn.prompt
      ? {
          id: clipId(turn.prompt.id),
          at: turn.prompt.at,
          text: redactAndClip(turn.prompt.text, NORMALIZED_SESSION_LIMITS.promptChars) ?? "",
          rawRef: makeRef(identity, turn.prompt.span),
        }
      : null,
    replies: keptReplies,
    toolCalls: keptCalls,
    omitted: { replies: replies.length - keptReplies.length, toolCalls: toolCalls.length - keptCalls.length },
    rawRef: makeRef(identity, mergeSpans(turn.firstSpan, turn.lastSpan)),
  };
}

/** Normalized, typed view of one observed session (`GET /v1/observed-sessions/normalized`). */
export function createNormalizedSessionRead(deps: NormalizedSessionReadDeps) {
  let active = 0;
  const clock = deps.now ?? Date.now;

  return async (url: URL): Promise<{ status: number; body: unknown }> => {
    if (active >= MAX_CONCURRENT_READS) {
      return { status: 503, body: { error: "normalized_session_busy", retryable: true } };
    }
    active += 1;
    try {
      const selector = selectorUrl(url, ["nodeId", "harness", "nativeSessionId", "ref", "turns"]);
      const turnsParam = url.searchParams.get("turns");
      const turnsLimit = turnsParam === null ? NORMALIZED_SESSION_LIMITS.defaultTurns : Number(turnsParam);
      if (!Number.isInteger(turnsLimit) || turnsLimit < 1 || turnsLimit > NORMALIZED_SESSION_LIMITS.maxTurns) {
        throw new ObservedSessionReadError(400, "invalid_turns");
      }

      const { row, transcript, source } = await resolveSession(deps, selector);

      const nowMs = clock();
      const briefWindow = await readBoundedTranscriptWindow(transcript.transcriptPath);
      const projected = projectTranscriptBrief({ identity: row.identity, transcript, window: briefWindow, fallbackCwd: row.cwd, nowMs });
      const read = readEvents(briefWindow, source, transcript);

      const drafts = read.entries.flatMap(({ event, span }) => draftsFromEvent(event, span));
      const turns = buildTurns(drafts);
      const lastTurn = turns.at(-1) ?? null;
      const briefNative = BRIEF_NATIVE_HARNESSES.has(row.identity.harness);
      const eventLatest = read.entries.reduce<number | null>((latest, { event }) => (
        Number.isFinite(event.ts) && event.ts > 0 ? Math.max(latest ?? 0, Math.round(event.ts)) : latest
      ), null);
      const lastActivityAt = projected.activity.lastActivityAt ?? eventLatest;

      // Harnesses the brief cannot parse get the same end-of-turn read from their final reply.
      let ask = projected.endOfTurnAsk;
      let fallbackAsk: EndOfTurnAsk | null = null;
      if (!ask && !briefNative && lastTurn?.lastItem === "reply" && projected.activity.state !== "working" && projected.activity.state !== "waiting_for_approval") {
        fallbackAsk = detectEndOfTurnAsk(redactSessionText(lastTurn.replies.at(-1)!.text));
        ask = fallbackAsk;
      }
      const state = normalizedState(projected, ask, lastTurn, lastActivityAt, nowMs, briefNative);
      const lastOpen = state === "working" || (state === "waiting_on_operator" && !ask);

      const finalReplySpan = lastTurn?.lastItem === "reply" ? lastTurn.replies.at(-1)!.span : null;
      const lastFailedCall = lastTurn?.calls.slice().reverse().find((call) => call.status === "failed") ?? null;
      const blockers: NormalizedBlocker[] = [];
      const pushBlocker = (blocker: NormalizedBlocker): void => {
        if (blockers.length >= NORMALIZED_SESSION_LIMITS.blockers) return;
        if (blockers.some((existing) => existing.text === blocker.text)) return;
        blockers.push(blocker);
      };
      for (const detail of projected.blockerDetails) {
        const endOfTurn = detail.kind === "choice" || detail.kind === "stated_blocker" || (detail.kind === "question" && detail.text.startsWith("Awaiting answer:"));
        pushBlocker({
          kind: detail.kind,
          text: detail.text.slice(0, NORMALIZED_SESSION_LIMITS.blockerChars),
          ...(detail.options?.length ? { options: detail.options.slice(0, NORMALIZED_SESSION_LIMITS.choiceOptions) } : {}),
          rawRef: endOfTurn
            ? makeRef(row.identity, finalReplySpan)
            : detail.kind === "failure" && lastFailedCall
              ? makeRef(row.identity, lastFailedCall.draft.span)
              : null,
        });
      }
      if (fallbackAsk) {
        for (const line of formatEndOfTurnAsk(fallbackAsk)) {
          const text = redactAndClip(line, NORMALIZED_SESSION_LIMITS.blockerChars);
          if (!text) continue;
          const options = fallbackAsk.kind === "choice"
            ? fallbackAsk.options
              .map((option) => redactAndClip(option, NORMALIZED_SESSION_LIMITS.choiceOptionChars))
              .filter((option): option is string => Boolean(option))
              .slice(0, NORMALIZED_SESSION_LIMITS.choiceOptions)
            : [];
          pushBlocker({
            kind: fallbackAsk.kind,
            text,
            ...(options.length ? { options } : {}),
            rawRef: makeRef(row.identity, finalReplySpan),
          });
        }
      }

      const cwd = projected.cwd;
      const kept = turns.slice(-turnsLimit);
      const offset = turns.length - kept.length;
      const body: NormalizedSession = {
        schema: NORMALIZED_SESSION_SCHEMA,
        identity: row.identity,
        title: redactAndClip(row.title, 420),
        cwd: cwd ? foldHomePrefix(redactSessionText(cwd)) : null,
        state,
        lastActivityAt,
        activeTool: projected.activity.activeTool,
        goal: projected.goal,
        blockers,
        turns: kept.map((turn, index) => projectTurn(row.identity, turn, offset + index, index === kept.length - 1, lastOpen, cwd)),
        coverage: {
          format: read.format,
          transcriptBytes: read.bytesRead,
          windowTruncated: read.windowTruncated,
          turnsOmitted: offset,
          redacted: true,
          scannedAt: nowMs,
        },
        rawRef: makeRef(row.identity, read.window),
      };

      const checked = NormalizedSessionSchema.safeParse(body);
      if (!checked.success) {
        const issue = checked.error.issues[0];
        return {
          status: 500,
          body: { error: "normalized_session_contract_violation", path: issue ? issue.path.join(".") : null },
        };
      }
      return { status: 200, body: checked.data };
    } catch (error) {
      return errorResponse(error);
    } finally {
      active -= 1;
    }
  };
}

// Redact decoded strings (including object keys) before JSON escaping or
// clipping can split a registered value. Store metadata is never public.
function scrubRecord(value: unknown, store: boolean): unknown {
  if (typeof value === "string") return foldHomePrefix(redactSessionText(value));
  if (Array.isArray(value)) return value.map(item => scrubRecord(item, store));
  if (!isRecord(value)) return value;
  return Object.fromEntries(Object.entries(value)
    .filter(([key]) => !store || !key.startsWith("__"))
    .map(([key, item]) => [foldHomePrefix(redactSessionText(key)), scrubRecord(item, store)]));
}

function redactRecord(value: unknown, store = false): { text: string; clipped: boolean } {
  const scrubbed = JSON.stringify(scrubRecord(value, store));
  const limit = NORMALIZED_SESSION_LIMITS.rawLineChars;
  if (scrubbed.length <= limit) return { text: scrubbed, clipped: false };
  return { text: scrubbed.slice(0, limit - 1) + "…", clipped: true };
}

async function readJsonlSpan(path: string, ref: Extract<SessionRawRef, { kind: "jsonl_span" }>): Promise<{ records: string[]; bytes: number; truncated: boolean }> {
  const fd = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (constants.O_NOFOLLOW ?? 0));
  try {
    const stats = await fd.stat();
    if (!stats.isFile()) throw new NormalizedReadError("session_source_unavailable", 503);
    const { size } = stats;
    if (ref.byteStart >= size) throw new NormalizedReadError("raw_ref_out_of_range", 416);
    if (ref.byteStart > 0) {
      const previous = await readExactRange(fd, ref.byteStart - 1, 1);
      if (previous[0] !== 0x0a) throw new NormalizedReadError("raw_ref_misaligned", 400);
    }
    const wanted = Math.min(ref.byteEnd, size) - ref.byteStart;
    const length = Math.min(wanted, NORMALIZED_SESSION_LIMITS.rawSliceBytes);
    let truncated = ref.byteEnd > size || wanted > length;
    const buffer = await readExactRange(fd, ref.byteStart, length);
    if (buffer.length !== length) throw new NormalizedReadError("raw_ref_out_of_range", 416);
    // Validate the requested exclusive end, not the cap. A large ref needs
    // only one additional byte probe, never an unbounded scan.
    if (ref.byteEnd < size) {
      const last = wanted === length ? buffer.at(-1) : (await readExactRange(fd, ref.byteEnd - 1, 1))[0];
      if (last !== 0x0a) throw new NormalizedReadError("raw_ref_misaligned", 400);
    }
    const decoder = new TextDecoder("utf-8", { fatal: true });
    const records: string[] = [];
    let bytes = 0;
    let outputBytes = 0;
    let cursor = 0;
    while (cursor < buffer.length) {
      const newline = buffer.indexOf(0x0a, cursor);
      if (newline < 0 && length < wanted) break;
      const end = newline < 0 ? buffer.length : newline;
      const start = cursor;
      cursor = newline < 0 ? end : end + 1;
      let value: unknown;
      try {
        const line = decoder.decode(buffer.subarray(start, end));
        if (!line.trim()) continue;
        value = JSON.parse(line);
      } catch {
        // A malformed line or unfinished EOF write cannot be safely scrubbed.
        truncated = true;
        continue;
      }
      const redacted = redactRecord(value);
      // Placeholders can be longer than the values they replace.
      outputBytes += Buffer.byteLength(redacted.text);
      if (outputBytes > NORMALIZED_SESSION_LIMITS.rawSliceBytes) {
        truncated = true;
        break;
      }
      if (redacted.clipped) truncated = true;
      records.push(redacted.text);
      bytes += cursor - start;
    }
    return { records, bytes, truncated };
  } finally {
    await fd.close();
  }
}

/** The bounded, redacted original records behind one raw ref (`GET /v1/observed-sessions/raw`). */
export function createSessionRawSliceRead(deps: NormalizedSessionReadDeps) {
  let active = 0;

  return async (url: URL): Promise<{ status: number; body: unknown }> => {
    if (active >= MAX_CONCURRENT_READS) {
      return { status: 503, body: { error: "session_raw_busy", retryable: true } };
    }
    active += 1;
    try {
      for (const key of url.searchParams.keys()) {
        if (!["rawRef", "nodeId"].includes(key) || url.searchParams.getAll(key).length !== 1) {
          throw new ObservedSessionReadError(400, "invalid_session_query");
        }
      }
      const encoded = url.searchParams.get("rawRef");
      if (!encoded || encoded.length > MAX_RAW_REF_PARAM_CHARS) throw new ObservedSessionReadError(400, "invalid_raw_ref");
      let candidate: unknown;
      try {
        candidate = JSON.parse(encoded);
      } catch {
        throw new ObservedSessionReadError(400, "invalid_raw_ref");
      }
      const parsedRef = SessionRawRefSchema.safeParse(candidate);
      if (!parsedRef.success) throw new ObservedSessionReadError(400, "invalid_raw_ref");
      const ref = parsedRef.data;

      const selector = new URL("http://local/v1/observed-sessions/brief");
      selector.searchParams.set("nativeSessionId", ref.nativeSessionId);
      selector.searchParams.set("harness", ref.harness);
      const nodeId = url.searchParams.get("nodeId");
      selector.searchParams.set("nodeId", nodeId ?? deps.nodeId);
      const { row, transcript, source } = await resolveSession(deps, selector);

      let slice: { records: string[]; bytes: number; truncated: boolean };
      if (ref.kind === "jsonl_span") {
        if (source.parseFile) throw new NormalizedReadError("raw_ref_kind_mismatch", 400);
        slice = await readJsonlSpan(transcript.transcriptPath, ref);
      } else {
        if (!source.parseFile) throw new NormalizedReadError("raw_ref_kind_mismatch", 400);
        const file = wholeFileText(await readBoundedTranscriptWindow(transcript.transcriptPath));
        const events = parsedEventsToArray(source.parseFile(file, syntheticContext(transcript, 0, {})));
        const event = events.find((entry) => entry.sessionId === ref.nativeSessionId && entry.id === ref.recordId);
        if (!event) throw new NormalizedReadError("raw_ref_not_found", 404);
        const bytes = Buffer.byteLength(JSON.stringify(event.raw));
        if (bytes > NORMALIZED_SESSION_LIMITS.rawSliceBytes) {
          slice = { records: [], bytes: 0, truncated: true };
        } else {
          const redacted = redactRecord(event.raw, true);
          slice = { records: [redacted.text], bytes, truncated: redacted.clipped };
        }
      }

      const body: SessionRawSlice = {
        schema: SESSION_RAW_SLICE_SCHEMA,
        identity: row.identity,
        rawRef: ref,
        records: slice.records,
        bytes: slice.bytes,
        truncated: slice.truncated,
        redacted: true,
      };
      const checked = SessionRawSliceSchema.safeParse(body);
      if (!checked.success) {
        return { status: 500, body: { error: "session_raw_contract_violation" } };
      }
      return { status: 200, body: checked.data };
    } catch (error) {
      return errorResponse(error);
    } finally {
      active -= 1;
    }
  };
}
