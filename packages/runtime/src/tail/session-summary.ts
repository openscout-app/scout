import { isTailNoiseEvent } from "./display.js";
import { compareTailTimes } from "./recent-filter.js";
import type { TailEvent } from "./types.js";

/** A local display stream and its paired page each carry at most 200 rows. */
export const TAIL_PAGE_LIMIT = 200;

/** Six full 200-line transcript slices. A recent session keeps its turn
 * boundaries even when a single active log occupies most of the window. */
export const SESSION_EVENT_LIMIT = 1_200;
const RECENT_SESSION_MS = 2 * 60 * 60_000;
const PREVIEW = 512;

type Row = Record<string, unknown>;
const row = (data: unknown): Row => data && typeof data === "object" && !Array.isArray(data) ? data as Row : {};
function fields(input: Row, keys: string[]) {
  const out: Row = {};
  for (const key of keys) {
    const value = input[key];
    if (typeof value === "string" && value) out[key] = value.slice(0, PREVIEW);
    else if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    else if (value === true) out[key] = value;
  }
  return out;
}

function include(out: Row, key: string, record: Row) {
  if (Object.keys(record).length) out[key] = record;
}

function preview(content: unknown) {
  if (typeof content === "string") return content.trim().slice(0, PREVIEW);
  if (!Array.isArray(content)) return "";
  let value = "";
  for (const part of content) {
    const text = row(part).text;
    if (typeof text !== "string") continue;
    value += (value ? "\n" : "") + text.trim().slice(0, PREVIEW);
    if (value.length >= PREVIEW) break;
  }
  return value.slice(0, PREVIEW);
}

/** A display filter can hide lifecycle, model and usage evidence. Keep
 * those fields for session readers without admitting process samples. */
export function isSessionSignal(event: TailEvent): boolean {
  if (!event.id || !Number.isFinite(event.ts) || typeof event.summary !== "string") return false;
  if (!isTailNoiseEvent(event)) return true;
  const raw = row(event.raw);
  const action = row(raw.payload).type;
  return action === "task_complete" || action === "turn_aborted" || action === "token_count"
    || action === "turn_context" || raw.subtype === "turn_duration" || !!row(raw.message).stop_reason;
}

const counts = ["input_tokens", "output_tokens", "total_tokens", "reasoning_output_tokens",
  "cached_input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens"];

/** Project lifecycle evidence before discarding provider bodies. All input
 * comes from the runtime's ordinary redacted tail adapter. */
export function sessionSummary(event: TailEvent): TailEvent {
  const source = row(event.raw);
  const raw = fields(source, ["type", "subtype", "uuid", "agentId", "durationMs", "gitBranch", "cwd",
    "isMeta", "isCompactSummary", "isSidechain"]);
  include(raw, "compactMetadata", fields(row(source.compactMetadata), ["trigger"]));
  const message = row(source.message);
  const reply = fields(message, ["stop_reason", "model", "service_tier", "speed",
    "context_window_tokens", "contextWindowTokens", "model_context_window"]);
  include(reply, "usage", fields(row(message.usage), counts));
  const payload = row(source.payload);
  const action = fields(payload, ["type", "duration_ms", "last_agent_message", "name", "cwd"]);
  const info = row(payload.info);
  const tokens = fields(info, ["model_context_window"]);
  for (const key of ["last_token_usage", "total_token_usage"]) include(tokens, key, fields(row(info[key]), counts));
  include(action, "info", tokens);
  include(action, "git", fields(row(payload.git), ["branch", "commit_hash"]));
  if (event.kind === "user" || payload.type === "user_message") {
    const content = preview(message.content) || preview(payload.content) || preview(source.content);
    if (content) {
      if (message.content) reply.content = content;
      else if (payload.content) action.content = content;
      else raw.content = content;
    }
    if (typeof payload.message === "string") action.message = payload.message.slice(0, PREVIEW);
  }
  include(raw, "message", reply);
  include(raw, "payload", action);
  const { id, ts, source: adapter, sessionId, pid, parentPid, project, cwd, harness, kind, prompt, summary } = event;
  const result: TailEvent = {
    id, ts, source: adapter, sessionId, pid, parentPid, project, cwd, harness, kind, summary: summary.slice(0, PREVIEW),
    ...(event.model ? { model: event.model } : {}),
    ...(event.heartbeat ? { heartbeat: { automationId: event.heartbeat.automationId, quiet: event.heartbeat.quiet } } : {}),
  };
  if (typeof prompt?.words === "string" && Array.isArray(prompt.parts)) {
    // Retain operator words, interruption and compaction signals. Never
    // retain pasted output, injected context or an unbounded notice body.
    const words = prompt.words.slice(0, PREVIEW);
    const parts: typeof prompt.parts = words ? [{ kind: "words", text: words }] : [];
    if (prompt.parts.some(p => p?.kind === "notice" && p.source === "interrupt")) {
      parts.push({ kind: "notice", source: "interrupt", summary: "Interrupted" });
    }
    if (prompt.parts.some(p => p?.kind === "command" && p.name === "/compact")) {
      parts.push({ kind: "command", name: "/compact" });
    }
    result.prompt = { words, parts, harnessOnly: prompt.harnessOnly };
  }
  if (Object.keys(raw).length) result.raw = raw;
  return result;
}

function sessionKey(e: TailEvent) {
  const raw = row(e.raw);
  return JSON.stringify([e.source, e.sessionId, raw.isSidechain === true ? raw.agentId ?? true : null]);
}

/** Live and disk readers can assign different counter IDs to the same line.
 * Separate harnesses and children must never collide. */
export function sessionLineKey(e: TailEvent) {
  const raw = row(e.raw);
  return JSON.stringify([sessionKey(e), raw.uuid ?? [e.source === "antigravity" ? e.id : null,
    e.ts, e.kind, raw.type, raw.subtype, row(raw.payload).type, row(raw.message).stop_reason, e.summary]]);
}

/** Oldest first. Preserve the most recent signal for each session, then its
 * last turn boundary, operator prompt and reply, then the remaining history. */
export function sessionWindow(rows: TailEvent[], limit = SESSION_EVENT_LIMIT) {
  if (rows.length <= limit) return rows;
  const cutoff = rows.at(-1)!.ts - RECENT_SESSION_MS;
  const keep = new Set<number>();
  const sessions = new Set<string>();
  const turns = new Set<string>();
  for (let i = rows.length - 1; i >= 0 && keep.size < limit; i--) {
    const event = rows[i]!;
    if (event.ts < cutoff) break;
    const key = sessionKey(event);
    if (!sessions.has(key)) { sessions.add(key); keep.add(i); }
  }
  for (let i = rows.length - 1; i >= 0 && keep.size < limit; i--) {
    const event = rows[i]!;
    if (event.ts < cutoff) break;
    const raw = row(event.raw);
    const action = row(raw.payload).type;
    const terminal = action === "task_complete" || action === "turn_aborted" || !!row(raw.message).stop_reason
      || raw.subtype === "turn_duration";
    const role = event.kind === "user" && !event.prompt?.harnessOnly ? "prompt"
      : event.kind === "assistant" ? "reply" : null;
    if (!role && !terminal) continue;
    const key = sessionKey(event);
    for (const bucket of [role, terminal ? "end" : null]) {
      if (!bucket || turns.has(key + bucket)) continue;
      turns.add(key + bucket);
      keep.add(i);
    }
  }
  for (let i = rows.length - 1; i >= 0 && keep.size < limit; i--) keep.add(i);
  return rows.filter((_, index) => keep.has(index));
}

export function mergeSessionWindow(current: TailEvent[], incoming: TailEvent[]) {
  if (!incoming.length) return current;
  const unique = new Map(current.map(e => [sessionLineKey(e), e]));
  for (const event of incoming) {
    const key = sessionLineKey(event);
    if (!unique.has(key)) unique.set(key, event);
  }
  if (unique.size === current.length) return current;
  return sessionWindow([...unique.values()].sort(compareTailTimes));
}
