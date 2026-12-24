import { createHash } from "node:crypto";
import type { Group, Source } from "./types";

export const corpusSchema = "scout.coordination.corpus/v1" as const;
const kinds = [
  "request",
  "message",
  "invocation",
  "flight",
  "hop",
  "decision",
  "work",
  "mission",
  "event",
  "span",
  "chat",
] as const;
export interface RecordEntry {
  kind: (typeof kinds)[number];
  id: string;
  createdAt: number;
  node: string;
  actorId: string;
  withoutOperator?: boolean;
  source?: Source;
  state?: string;
  eventKind?: string;
  title?: string;
  summary?: string;
  group?: Group;
  workId?: string;
  parentId?: string;
  needs?: string[];
  feedsBackTo?: string[];
  workloadId?: string;
  used?: number;
  proof?: string;
  policyKey?: string;
  recordId?: string;
  requestId?: string;
  invocationId?: string;
  flightId?: string;
  conversationId?: string;
  messageId?: string;
  replyToMessageId?: string;
  fromNode?: string;
  toNode?: string;
  traceparent?: string;
  spanId?: string;
  parentSpanId?: string;
  traceId?: string;
}
export interface Corpus {
  schema: typeof corpusSchema;
  startMs: number;
  initial: RecordEntry[];
  events: RecordEntry[];
}
export function digest(value: string) {
  return createHash("sha256").update(value).digest("hex").slice(0, 24);
}
export type Capture = { kind: RecordEntry["kind"]; record: object };
const states = new Set([
  "created",
  "updated",
  "assigned",
  "claimed",
  "released",
  "started",
  "reviewed",
  "closed",
  "in_progress",
  "ready",
  "archived",
  "accepted",
  "peer_acked",
  "acknowledged",
  "deferred",
  "leased",
  "expired",
  "rejected",
  "queued",
  "waking",
  "running",
  "waiting",
  "failed",
  "cancelled",
  "canceled",
  "completed",
  "succeeded",
  "open",
  "approved",
  "denied",
  "resolved",
  "delivered",
  "sent",
  "reopened",
  "attached",
  "pending",
  "blocked",
  "done",
  "working",
  "yours",
]);

// Positive selection only: arbitrary metadata, free text (even message bodies),
// prompts, outputs, headers and tool/trace attributes never enter the bundle.
export function recordCoordinationEvent(corpus: Corpus, { kind, record }: Capture) {
  const r = record as Record<string, unknown>;
  const alias = (id: unknown) => (typeof id === "string" && id ? digest(id) : undefined);
  const id = alias(r.id ?? r.spanId ?? r.requestId);
  const createdAt = r.createdAt ?? r.completedAt ?? r.updatedAt ?? r.startedAt;
  if (!kinds.includes(kind) || !id || typeof createdAt !== "number" || !Number.isSafeInteger(createdAt))
    throw Error("Expected coordination kind, id and timestamp");
  const status = r.state ?? r.status;
  const state = typeof status === "string" && states.has(status) ? status : undefined;
  const entry: RecordEntry = {
    kind,
    id,
    createdAt,
    state,
    node: alias(r.node ?? r.originNodeId ?? r.authorityNodeId ?? r.targetNodeId) ?? "local",
    actorId:
      r.actorId === "operator"
        ? "operator"
        : (alias(r.actorId ?? r.targetAgentId ?? r.targetActorId ?? r.targetId ?? r.requesterId) ?? "system"),
  };
  for (const key of [
    "recordId",
    "workId",
    "parentId",
    "policyKey",
    "requestId",
    "invocationId",
    "flightId",
    "conversationId",
    "messageId",
    "replyToMessageId",
    "fromNode",
    "toNode",
  ] as const)
    entry[key] = alias(r[key]);
  if (kind === "event") {
    const eventKind = r.eventKind ?? r.kind;
    if (typeof eventKind === "string")
      entry.eventKind = states.has(eventKind) ? eventKind : "event-" + digest(eventKind);
  }
  if (kind === "decision") {
    const flag = r.withoutOperator ?? r.decidedWithoutOperator;
    if (flag != null) entry.withoutOperator = flag === true || flag === 1;
    entry.policyKey ??= alias(r.kind);
  }
  if (kind === "hop") entry.toNode ??= alias(r.targetNodeId);
  if (kind === "invocation") {
    entry.fromNode ??= alias(r.requesterNodeId);
    entry.toNode ??= alias(r.targetNodeId);
  }
  if (alias(r.workloadId)) entry.workloadId = "wl_" + alias(r.workloadId);
  for (const key of ["needs", "feedsBackTo"] as const)
    if (Array.isArray(r[key])) entry[key] = r[key].map(alias).filter((x): x is string => !!x);
  if (r.group === "yours" || r.group === "working" || r.group === "done" || r.group === "blocked")
    entry.group = r.group;
  if (
    r.source === "vercel" ||
    r.source === "linear" ||
    r.source === "slack" ||
    r.source === "a2a" ||
    r.source === "hosted"
  )
    entry.source = r.source;
  if (typeof r.traceparent === "string" && /^00-[a-f0-9]{32}-[a-f0-9]{16}-0[01]$/.test(r.traceparent))
    entry.traceparent = r.traceparent;
  const trace = (r.trace && typeof r.trace === "object" ? r.trace : r) as Record<string, unknown>;
  for (const key of ["spanId", "parentSpanId", "traceId"] as const)
    if (
      typeof trace[key] === "string" &&
      (key === "traceId" ? /^[a-f0-9]{32}$/ : /^[a-f0-9]{16}$/).test(trace[key])
    )
      entry[key] = trace[key];
  // Keep JSON round trips identical for sparse updates.
  for (const key of Object.keys(entry) as (keyof RecordEntry)[])
    if (entry[key] === undefined) delete entry[key];
  corpus.events.push(entry);
  return entry;
}
export function exportCorpusFromSnapshot(records: Iterable<Capture>): Corpus {
  const corpus: Corpus = { schema: corpusSchema, startMs: 0, initial: [], events: [] };
  for (const capture of records) recordCoordinationEvent(corpus, capture);
  corpus.events.sort((a, b) => a.createdAt - b.createdAt);
  corpus.startMs = corpus.events[0]?.createdAt ?? 0;
  return corpus;
}

// Consume recorded outcomes in order; no harness, model or tool dispatch.
export function mockResponder(entry: RecordEntry) {
  if (entry.kind === "message" || entry.kind === "decision" || entry.kind === "flight")
    return entry.summary ?? [entry.kind, entry.state ?? "recorded"].join(" ");
}

// A harness substitute for callers replaying one recorded ask. Only return
// outcomes visible at the current playhead, including indirect replies.
export function replayResponses(corpus: Corpus, step: number, invocationId: string) {
  const visible = [...corpus.initial, ...corpus.events.slice(0, step)];
  const invocation = visible.find((e) => e.kind === "invocation" && e.id === invocationId);
  const flights = new Set(
    visible.filter((e) => e.kind === "flight" && e.invocationId === invocationId).map((e) => e.id),
  );
  return visible.flatMap((e, i) => {
    const linked =
      e.invocationId === invocationId ||
      (e.flightId && flights.has(e.flightId)) ||
      (e.replyToMessageId && e.replyToMessageId === invocation?.messageId);
    const text = mockResponder(e);
    if (!linked || !text || (e.kind === "message" && !e.replyToMessageId)) return [];
    return [
      { step: Math.max(0, i + 1 - corpus.initial.length), id: e.id, kind: e.kind, state: e.state, text },
    ];
  });
}
