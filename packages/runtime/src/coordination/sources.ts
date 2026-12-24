import type {
  CollaborationRecord, DeliveryIntent, FlightRecord, InvocationRequest, QuestionRecord, WorkItemRecord,
} from "@openscout/protocol";
import { buildCollaborationRecord, type CollaborationRecordRow } from "../sqlite-store.js";
import type { ControlPlaneSqliteDatabase } from "../sqlite-adapter.js";
import type { SpineReaderPool } from "../spine/reader.js";
import type { PeerMirrorRow, SpinePeerMirror } from "../spine/peer-mirror.js";
import { SPINE_CONVERSATION_ACTIVITY_SQL, SPINE_FLIGHT_READY_SQL } from "../spine/schema.js";

/**
 * Every read here is an indexed point, batch or keyset read. None of them
 * walks a whole table: `sources.test` checks each statement's query plan.
 */
export type Run = FlightRecord & { generation?: number; nextMoveOwner?: string; updatedAt?: number };
export type Delivery = DeliveryIntent & { nextAttemptAt?: number };
export type Row = Record<string, unknown>;

/**
 * Rows newest first. `at` is the time of the oldest row read: every unread
 * row is strictly older, because a chunk reads all rows that share it.
 */
export type Chunk<T> = { rows: T[]; at: number; more: boolean };
export const TOP = 2 ** 53;
const BATCH = 400;
export const ACTIVE_FLIGHT_STATES = ["queued", "waking", "running", "waiting"] as const;

const marks = (n: number) => Array.from({ length: n }, (_, i) => "?" + (i + 1)).join(",");
function batched<T>(ids: Iterable<string>, read: (batch: string[], marks: string) => T[]): T[] {
  const all = [...new Set(ids)].filter(Boolean);
  const out: T[] = [];
  for (let i = 0; i < all.length; i += BATCH) {
    const batch = all.slice(i, i + BATCH);
    out.push(...read(batch, marks(batch.length)));
  }
  return out;
}
const parse = <T>(row: { data_json: string }) => JSON.parse(row.data_json) as T;

/** Read a newest-first page and then every row tied with its last, so `at` is an exclusive bound. */
function recent<T extends { at: number }>(db: ControlPlaneSqliteDatabase, sql: { page: string; ties: string },
  params: (string | number)[], before: number, limit: number, key: (row: T) => string): Chunk<T> {
  const rows = db.query<T>(sql.page).all(...params, before, limit);
  if (rows.length < limit) return { rows, at: -Infinity, more: false };
  const at = rows.at(-1)!.at;
  const seen = new Set(rows.map(key));
  for (const row of db.query<T>(sql.ties).all(...params, at)) if (!seen.has(key(row))) rows.push(row);
  return { rows, at, more: true };
}
function keyset(select: string, table: string, at: string, where: string, params: number) {
  const order = `ORDER BY ${at} DESC, id DESC`;
  const p = (n: number) => "?" + (params + n);
  return {
    page: `SELECT ${select}, ${at} AS at FROM ${table} WHERE ${where} ${at} < ${p(1)} ${order} LIMIT ${p(2)}`,
    ties: `SELECT ${select}, ${at} AS at FROM ${table} WHERE ${where} ${at} = ${p(1)} ${order}`,
  };
}

const CONVERSATION_COLUMNS = "id, last_seq, last_message_id, last_message_at, message_count, preview_text, data_json";
function conversation(row: Row): Row {
  return { ...parse<Row>(row as { data_json: string }), lastSeq: row.last_seq, lastMessageId: row.last_message_id ?? null,
    lastMessageAt: row.last_message_at, messageCount: row.message_count, previewText: row.preview_text ?? null };
}

/** The statements, kept apart from their callers so the query-plan test reads the very same text. */
export const SQL = {
  conversations: keyset(CONVERSATION_COLUMNS, "conversation", SPINE_CONVERSATION_ACTIVITY_SQL, "", 0),
  conversationsById: (m: string) => `SELECT ${CONVERSATION_COLUMNS} FROM conversation WHERE id IN (${m})`,
  readSeqs: (m: string) => `SELECT conversation_id, read_seq FROM member WHERE actor_id = ?1 AND conversation_id IN (${m.replace(/\?(\d+)/g, (_, n) => "?" + (Number(n) + 1))})`,
  messages: (m: string) => `SELECT data_json FROM message WHERE id IN (${m})`,
  shows: (m: string) => `SELECT id FROM show WHERE id IN (${m})`,
  invocations: (m: string) => `SELECT data_json FROM invocation WHERE id IN (${m})`,
  invocationsByWork: (m: string) => `SELECT data_json FROM invocation WHERE work_id IN (${m})`,
  invocationsByMessage: (m: string) => `SELECT data_json FROM invocation WHERE message_id IN (${m})`,
  invocationsRecent: keyset("data_json", "invocation", "created_at", "", 0),
  unlinkedCount: "SELECT COUNT(*) AS n FROM invocation WHERE work_id IS NULL",
  flightsByInvocation: (m: string) => `SELECT data_json FROM flight WHERE invocation_id IN (${m})`,
  flightsActive: `SELECT data_json FROM flight WHERE state IN (${ACTIVE_FLIGHT_STATES.map(s => `'${s}'`).join(",")})`,
  flightsReady: `SELECT data_json FROM flight WHERE ${SPINE_FLIGHT_READY_SQL}`,
  flightsRecent: keyset("data_json", "flight", "updated_at", "", 0),
  deliveries: (m: string) => `SELECT data_json FROM delivery WHERE invocation_id IN (${m})`,
  attempts: (m: string) => `SELECT delivery_id, COUNT(*) AS n FROM delivery_attempts WHERE delivery_id IN (${m}) GROUP BY delivery_id`,
  records: (m: string) => `SELECT * FROM collaboration_records WHERE id IN (${m})`,
  children: (m: string) => `SELECT * FROM collaboration_records WHERE parent_id IN (${m}) AND kind = 'work_item'`,
  openWork: "SELECT * FROM collaboration_records WHERE kind = 'work_item' AND state NOT IN ('done', 'cancelled')",
  pendingAcceptance: "SELECT * FROM collaboration_records WHERE kind = 'work_item' AND acceptance_state = 'pending'",
  finishedWork: keyset("*", "collaboration_records", "updated_at", "kind = 'work_item' AND state IN ('done', 'cancelled') AND", 0),
  workCount: "SELECT COUNT(*) AS n FROM collaboration_records WHERE kind = 'work_item'",
  openQuestions: "SELECT * FROM collaboration_records WHERE next_move_owner_id = ?1 AND kind = 'question' AND state = 'open'",
};

/** Indexed reads over Spine, the aux store and the peer mirror for one coordination build. */
export class Sources {
  /** Rows read so far. The scaling test holds this constant as history grows. */
  rows = 0;
  constructor(private readonly reader: SpineReaderPool, private readonly db: ControlPlaneSqliteDatabase,
    readonly mirror: SpinePeerMirror) {}

  private spine<T>(fn: (db: ControlPlaneSqliteDatabase) => T): T {
    return this.reader.readInternal(fn);
  }
  private tally<T extends { length: number } | { size: number } | Chunk<unknown> | number>(value: T): T {
    const v = value as { length: number } | { size: number } | Chunk<unknown> | number;
    this.rows += typeof v === "number" ? 1 : "rows" in v ? v.rows.length : "size" in v ? v.size : v.length;
    return value;
  }

  conversations(before: number, limit: number): Chunk<Row> {
    const chunk = this.spine(db => recent<Row & { at: number }>(db, SQL.conversations, [], before, limit, r => String(r.id)));
    return this.tally({ ...chunk, rows: chunk.rows.map(conversation) });
  }
  conversationsById(ids: Iterable<string>): Row[] {
    return this.tally(this.spine(db => batched(ids, (b, m) => db.query<Row>(SQL.conversationsById(m)).all(...b)).map(conversation)));
  }
  readSeqs(actorId: string, conversationIds: Iterable<string>): Map<string, number> {
    return this.tally(new Map(this.spine(db => batched(conversationIds, (b, m) =>
      db.query<{ conversation_id: string; read_seq: number }>(SQL.readSeqs(m)).all(actorId, ...b)))
      .map(r => [r.conversation_id, r.read_seq])));
  }
  messages(ids: Iterable<string>): Map<string, Row> {
    return this.tally(new Map(this.spine(db => batched(ids, (b, m) => db.query<{ data_json: string }>(SQL.messages(m)).all(...b)))
      .map(r => parse<Row>(r)).map(r => [String(r.id), r])));
  }
  shows(ids: Iterable<string>): Set<string> {
    return this.tally(new Set(this.spine(db => batched(ids, (b, m) => db.query<{ id: string }>(SQL.shows(m)).all(...b))).map(r => r.id)));
  }
  invocations(ids: Iterable<string>): InvocationRequest[] {
    return this.asks(db => batched(ids, (b, m) => db.query<{ data_json: string }>(SQL.invocations(m)).all(...b)));
  }
  invocationsByWork(workIds: Iterable<string>): InvocationRequest[] {
    return this.asks(db => batched(workIds, (b, m) => db.query<{ data_json: string }>(SQL.invocationsByWork(m)).all(...b)));
  }
  invocationsByMessage(messageIds: Iterable<string>): InvocationRequest[] {
    return this.asks(db => batched(messageIds, (b, m) => db.query<{ data_json: string }>(SQL.invocationsByMessage(m)).all(...b)));
  }
  recentInvocations(before: number, limit: number): Chunk<InvocationRequest> {
    const chunk = this.spine(db => recent<{ data_json: string; at: number }>(db, SQL.invocationsRecent, [], before, limit,
      r => r.data_json));
    return this.tally({ ...chunk, rows: chunk.rows.map(r => ask(parse<InvocationRequest>(r))) });
  }
  unlinkedCount(): number {
    return this.tally(this.spine(db => db.query<{ n: number }>(SQL.unlinkedCount).get()!.n));
  }
  flightsByInvocation(ids: Iterable<string>): Run[] {
    return this.tally(this.spine(db => batched(ids, (b, m) => db.query<{ data_json: string }>(SQL.flightsByInvocation(m)).all(...b)))
      .map(r => parse<Run>(r)));
  }
  activeFlights(): Run[] {
    return this.tally(this.spine(db => db.query<{ data_json: string }>(SQL.flightsActive).all()).map(r => parse<Run>(r)));
  }
  readyFlights(): Run[] {
    return this.tally(this.spine(db => db.query<{ data_json: string }>(SQL.flightsReady).all()).map(r => parse<Run>(r)));
  }
  recentFlights(before: number, limit: number): Chunk<Run> {
    const chunk = this.spine(db => recent<{ data_json: string; at: number }>(db, SQL.flightsRecent, [], before, limit,
      r => r.data_json));
    return this.tally({ ...chunk, rows: chunk.rows.map(r => parse<Run>(r)) });
  }
  deliveries(invocationIds: Iterable<string>): Delivery[] {
    return this.tally(this.spine(db => batched(invocationIds, (b, m) => db.query<{ data_json: string }>(SQL.deliveries(m)).all(...b)))
      .map(r => parse<Delivery>(r)));
  }

  attempts(deliveryIds: Iterable<string>): Map<string, number> {
    return this.tally(new Map(batched(deliveryIds, (b, m) =>
      this.db.query<{ delivery_id: string; n: number }>(SQL.attempts(m)).all(...b)).map(r => [r.delivery_id, r.n])));
  }
  records(ids: Iterable<string>): CollaborationRecord[] {
    return this.tally(batched(ids, (b, m) => this.db.query<CollaborationRecordRow>(SQL.records(m)).all(...b)).map(buildCollaborationRecord));
  }
  children(parentIds: Iterable<string>): WorkItemRecord[] {
    return this.tally(batched(parentIds, (b, m) => this.db.query<CollaborationRecordRow>(SQL.children(m)).all(...b))
      .map(buildCollaborationRecord) as WorkItemRecord[]);
  }
  openWork(): WorkItemRecord[] {
    return this.tally(this.db.query<CollaborationRecordRow>(SQL.openWork).all().map(buildCollaborationRecord) as WorkItemRecord[]);
  }
  pendingAcceptance(): WorkItemRecord[] {
    return this.tally(this.db.query<CollaborationRecordRow>(SQL.pendingAcceptance).all().map(buildCollaborationRecord) as WorkItemRecord[]);
  }
  finishedWork(before: number, limit: number): Chunk<WorkItemRecord> {
    const chunk = recent<CollaborationRecordRow & { at: number }>(this.db, SQL.finishedWork, [], before, limit, r => r.id);
    return this.tally({ ...chunk, rows: chunk.rows.map(buildCollaborationRecord) as WorkItemRecord[] });
  }
  workCount(): number {
    return this.tally(this.db.query<{ n: number }>(SQL.workCount).get()!.n);
  }
  openQuestions(operator: string): QuestionRecord[] {
    return this.tally(this.db.query<CollaborationRecordRow>(SQL.openQuestions).all(operator).map(buildCollaborationRecord) as QuestionRecord[]);
  }

  mirrorRecent(coll: "conversation" | "work", before: number, limit: number): Chunk<PeerMirrorRow> {
    return this.tally(this.mirror.coordinationRecent(coll, before, limit));
  }

  private asks(read: (db: ControlPlaneSqliteDatabase) => { data_json: string }[]) {
    return this.tally(this.spine(read).map(r => ask(parse<InvocationRequest>(r))));
  }
}

/** The kernel accepts targetActorId without the legacy targetAgentId alias. */
function ask(record: InvocationRequest) {
  const target = (record as InvocationRequest & { targetActorId?: unknown }).targetActorId;
  record.targetAgentId ??= typeof target === "string" && target.trim() ? target.trim().slice(0, 512) : "";
  return record;
}
