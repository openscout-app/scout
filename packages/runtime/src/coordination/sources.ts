import type {
  CollaborationEvent, CollaborationRecord, DeliveryIntent, FlightRecord, InvocationRequest, QuestionRecord, WorkItemRecord,
} from "@openscout/protocol";
import { decodeWorkEvent, decodeWorkRead, readWorkRows } from "../spine/work-codec.js";
import {
  type CollaborationEventRow, collaborationEventFromRow, SPINE_WORK_COUNT, workMigrationPhase,
  buildCollaborationRecord, type CollaborationRecordRow,
} from "../sqlite-store.js";
import type { ControlPlaneSqliteDatabase } from "../sqlite-adapter.js";
import type { SpineReaderPool } from "../spine/reader.js";
import type { PeerMirrorRow, SpinePeerMirror } from "../spine/peer-mirror.js";
import { SPINE_CONVERSATION_ACTIVITY_SQL, SPINE_FLIGHT_READY_SQL, SPINE_UNLINKED_INVOCATION_COUNT } from "../spine/schema.js";

/**
 * Every read here is an indexed point, batch or keyset read. None of them
 * walks a whole table: `http.test` checks each statement's query plan.
 */
export type Run = FlightRecord & { generation?: number; nextMoveOwner?: string; updatedAt?: number };
export type Delivery = DeliveryIntent & { nextAttemptAt?: number };
export type Row = Record<string, unknown>;

/** Lazy merges feeds by a numeric exclusive frontier. The SQL cursor also
 * retains the last id so a tie never requires an unbounded second query. */
type Cursor = { at: number; id: string };
export type Chunk<T> = { rows: T[]; at: number; more: boolean; cursor?: Cursor };
// Leave one numeric frontier above MAX_SAFE_INTEGER for a tie at that time.
export const TOP = 2 ** 53 + 2;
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
type Stored = { data_json: string };
const parse = <T>(row: Stored) => JSON.parse(row.data_json) as T;
/** A page of Spine work records in two statements (rows, then edges), in the page's order. */
function workRecords(db: ControlPlaneSqliteDatabase, ids: readonly string[]): WorkItemRecord[] {
  const rows = readWorkRows(db, ids);
  return ids.flatMap(id => {
    const row = rows.get(id);
    return row ? [decodeWorkRead(row).record as WorkItemRecord] : [];
  });
}

function keyset(select: string, table: string, at: string, where = "") {
  const prefix = `SELECT ${select}, ${at} AS at, id AS cursor_id FROM ${table} WHERE ${where}`;
  const order = `ORDER BY ${at} DESC, id DESC`;
  return {
    page: `${prefix} ${at} < ?1 ${order} LIMIT ?2`,
    // SQLite needs the scalar range as well to seek an expression index.
    next: `${prefix} ${at === SPINE_CONVERSATION_ACTIVITY_SQL ? at + " <= ?1 AND " : ""}(${at}, id) < (?1, ?2) ${order} LIMIT ?3`,
  };
}

function workGroup(field: string) {
  return `SELECT id, updated_at FROM work WHERE ${field} = ?1 AND (updated_at,id) < (?2,?3)
    ORDER BY updated_at DESC, id DESC LIMIT ?4`;
}

const CONVERSATION_COLUMNS = "id, last_seq, last_message_id, last_message_at, message_count, preview_text, data_json";
function conversation(row: Row & Stored): Row {
  return { ...parse<Row>(row), lastSeq: row.last_seq, lastMessageId: row.last_message_id ?? null,
    lastMessageAt: row.last_message_at, messageCount: row.message_count, previewText: row.preview_text ?? null };
}

/** The statements, kept apart from their callers so the query-plan test reads the very same text. */
export const SQL = {
  conversations: keyset(CONVERSATION_COLUMNS, "conversation", SPINE_CONVERSATION_ACTIVITY_SQL),
  conversationsById: (m: string) => `SELECT ${CONVERSATION_COLUMNS} FROM conversation WHERE id IN (${m})`,
  readSeqs: (m: string) => `SELECT conversation_id, read_seq FROM member WHERE actor_id = ?1 AND conversation_id IN (${m.replace(/\?(\d+)/g, (_, n) => "?" + (Number(n) + 1))})`,
  messages: (m: string) => `SELECT data_json FROM message WHERE id IN (${m})`,
  shows: (m: string) => `SELECT id FROM show WHERE id IN (${m})`,
  invocations: (m: string) => `SELECT data_json FROM invocation WHERE id IN (${m})`,
  invocationsByWork: (m: string) => `SELECT data_json FROM invocation WHERE work_id IN (${m})`,
  invocationsByMessage: (m: string) => `SELECT data_json FROM invocation WHERE message_id IN (${m})`,
  invocationsRecent: keyset("data_json", "invocation", "created_at"),
  /** Kept by triggers on invocation (see spine/writer.ts), so a build reads one row, not the unlinked index. */
  unlinkedCount: SPINE_UNLINKED_INVOCATION_COUNT,
  flightsByInvocation: (m: string) => `SELECT data_json FROM flight WHERE invocation_id IN (${m})`,
  flightsActive: `SELECT data_json FROM flight WHERE state IN (${ACTIVE_FLIGHT_STATES.map(s => `'${s}'`).join(",")})`,
  flightsReady: `SELECT data_json FROM flight WHERE ${SPINE_FLIGHT_READY_SQL}`,
  flightsRecent: keyset("data_json", "flight", "updated_at"),
  deliveries: (m: string) => `SELECT data_json FROM delivery WHERE invocation_id IN (${m})`,
  attempts: (m: string) => `SELECT delivery_id, COUNT(*) AS n FROM delivery_attempts WHERE delivery_id IN (${m}) GROUP BY delivery_id`,
  records: (m: string) => `SELECT * FROM collaboration_records WHERE id IN (${m})`,
  children: (m: string) => `SELECT * FROM collaboration_records WHERE parent_id IN (${m}) AND kind = 'work_item'`,
  openWork: "SELECT * FROM collaboration_records WHERE kind = 'work_item' AND state NOT IN ('done', 'cancelled')",
  pendingAcceptance: "SELECT * FROM collaboration_records WHERE kind = 'work_item' AND acceptance_state = 'pending'",
  finishedWork: keyset("*", "collaboration_records", "updated_at", "kind = 'work_item' AND state IN ('done', 'cancelled') AND"),
  spineChildren: workGroup("json_extract(data_json,'$.parentId')"),
  spineOpen: workGroup("status"),
  spinePending: workGroup("json_extract(data_json,'$.acceptanceState')"),
  spineFinished: keyset("id", "work INDEXED BY work_finished_lookup", "updated_at", "status IN ('done','cancelled') AND"),
  spineEvents: "SELECT data_json FROM work_event WHERE work_id = ?1 ORDER BY created_at DESC,id DESC LIMIT ?2",
  auxEvents: "SELECT * FROM collaboration_events WHERE record_id = ?1 ORDER BY created_at DESC,id DESC LIMIT ?2",
  workCount: "SELECT COUNT(*) AS n FROM collaboration_records WHERE kind = 'work_item'",
  openQuestions: "SELECT * FROM collaboration_records WHERE next_move_owner_id = ?1 AND kind = 'question' AND state = 'open'",
};

/** Indexed reads over Spine, the aux store and the peer mirror for one coordination build. */
export class Sources {
  /** Rows read so far. The scaling test holds this constant as history grows. */
  rows = 0;
  payloadBytes = 0;
  private readonly cursors = new Map<string, { frontier: number; cursor: Cursor }>();
  private get authoritative() {
    return this.reader.readInternal(workMigrationPhase) === "spine_authoritative";
  }
  constructor(private readonly reader: SpineReaderPool, private readonly db: ControlPlaneSqliteDatabase,
    readonly mirror: SpinePeerMirror) {}

  // Each Sources belongs to one surface with one feed per statement. The
  // numeric frontier keeps Lazy from finalizing ties before the last batch.
  private recent<T>(db: ControlPlaneSqliteDatabase, sql: ReturnType<typeof keyset>, before: number, limit: number): Chunk<T> {
    if (!Number.isSafeInteger(limit) || limit < 1) throw new RangeError("Expected a positive page size");
    const saved = this.cursors.get(sql.page);
    const previous = before !== TOP && saved?.frontier === before ? saved.cursor : undefined;
    type Result = T & { at: number; cursor_id: string };
    const rows = previous ? db.query<Result>(sql.next).all(previous.at, previous.id, limit + 1)
      : db.query<Result>(sql.page).all(before, limit + 1);
    if (rows.length <= limit) {
      this.cursors.delete(sql.page);
      return { rows, at: -Infinity, more: false };
    }
    const next = rows.pop()!;
    const last = rows.at(-1)!;
    const cursor = { at: last.at, id: last.cursor_id };
    const frontier = last.at === next.at ? last.at + 1 : last.at;
    this.cursors.set(sql.page, { frontier, cursor });
    return { rows, at: frontier, cursor, more: true };
  }

  private spine<T>(fn: (db: ControlPlaneSqliteDatabase) => T): T {
    return this.reader.readInternal(fn);
  }
  private tally<T extends { length: number } | { size: number } | Chunk<unknown> | number>(value: T): T {
    // Account for source records retained by the model even when filters
    // exclude them from Lazy.sorted.
    if (Array.isArray(value)) this.payloadBytes += Buffer.byteLength(JSON.stringify(value));
    else if (typeof value === "object" && "rows" in value) this.payloadBytes += Buffer.byteLength(JSON.stringify(value.rows));
    const v = value as { length: number } | { size: number } | Chunk<unknown> | number;
    this.rows += typeof v === "number" ? 1 : "rows" in v ? v.rows.length : "size" in v ? v.size : v.length;
    return value;
  }

  /** Rows read from stored JSON. That text already has the size to charge, so nothing is serialized again. */
  private decode<R extends Stored, T>(rows: R[], read: (row: R) => T): T[] {
    for (const row of rows) this.payloadBytes += Buffer.byteLength(row.data_json) + 1;
    this.rows += rows.length;
    return rows.map(row => read(row));
  }

  conversations(before: number, limit: number): Chunk<Row> {
    const chunk = this.spine(db => this.recent<Row & Stored & { at: number }>(db, SQL.conversations, before, limit));
    return { ...chunk, rows: this.decode(chunk.rows, conversation) };
  }
  conversationsById(ids: Iterable<string>): Row[] {
    return this.decode(this.spine(db => batched(ids, (b, m) => db.query<Row & Stored>(SQL.conversationsById(m)).all(...b))), conversation);
  }
  readSeqs(actorId: string, conversationIds: Iterable<string>): Map<string, number> {
    return this.tally(new Map(this.spine(db => batched(conversationIds, (b, m) =>
      db.query<{ conversation_id: string; read_seq: number }>(SQL.readSeqs(m)).all(actorId, ...b)))
      .map(r => [r.conversation_id, r.read_seq])));
  }
  messages(ids: Iterable<string>): Map<string, Row> {
    return new Map(this.decode(this.spine(db => batched(ids, (b, m) => db.query<Stored>(SQL.messages(m)).all(...b))), r => parse<Row>(r))
      .map(r => [String(r.id), r]));
  }
  shows(ids: Iterable<string>): Set<string> {
    return this.tally(new Set(this.spine(db => batched(ids, (b, m) => db.query<{ id: string }>(SQL.shows(m)).all(...b))).map(r => r.id)));
  }
  invocations(ids: Iterable<string>): InvocationRequest[] {
    return this.asks(db => batched(ids, (b, m) => db.query<Stored>(SQL.invocations(m)).all(...b)));
  }
  invocationsByWork(workIds: Iterable<string>): InvocationRequest[] {
    return this.asks(db => batched(workIds, (b, m) => db.query<Stored>(SQL.invocationsByWork(m)).all(...b)));
  }
  invocationsByMessage(messageIds: Iterable<string>): InvocationRequest[] {
    return this.asks(db => batched(messageIds, (b, m) => db.query<Stored>(SQL.invocationsByMessage(m)).all(...b)));
  }
  recentInvocations(before: number, limit: number): Chunk<InvocationRequest> {
    const chunk = this.spine(db => this.recent<Stored & { at: number }>(db, SQL.invocationsRecent, before, limit));
    return { ...chunk, rows: this.decode(chunk.rows, r => ask(parse<InvocationRequest>(r))) };
  }
  unlinkedCount(): number {
    return this.tally(this.spine(db => db.query<{ n: number }>(SQL.unlinkedCount).get()!.n));
  }
  flightsByInvocation(ids: Iterable<string>): Run[] {
    return this.decode(this.spine(db => batched(ids, (b, m) => db.query<Stored>(SQL.flightsByInvocation(m)).all(...b))), r => parse<Run>(r));
  }
  activeFlights(): Run[] {
    return this.decode(this.spine(db => db.query<Stored>(SQL.flightsActive).all()), r => parse<Run>(r));
  }
  readyFlights(): Run[] {
    return this.decode(this.spine(db => db.query<Stored>(SQL.flightsReady).all()), r => parse<Run>(r));
  }
  recentFlights(before: number, limit: number): Chunk<Run> {
    const chunk = this.spine(db => this.recent<Stored & { at: number }>(db, SQL.flightsRecent, before, limit));
    return { ...chunk, rows: this.decode(chunk.rows, r => parse<Run>(r)) };
  }
  deliveries(invocationIds: Iterable<string>): Delivery[] {
    return this.decode(this.spine(db => batched(invocationIds, (b, m) => db.query<Stored>(SQL.deliveries(m)).all(...b))), r => parse<Delivery>(r));
  }

  attempts(deliveryIds: Iterable<string>): Map<string, number> {
    return this.tally(new Map(batched(deliveryIds, (b, m) =>
      this.db.query<{ delivery_id: string; n: number }>(SQL.attempts(m)).all(...b)).map(r => [r.delivery_id, r.n])));
  }
  records(ids: Iterable<string>): CollaborationRecord[] {
    return this.tally(batched<CollaborationRecord>(ids, (b, m) => {
      const aux = this.db.query<CollaborationRecordRow>(SQL.records(m)).all(...b);
      if (!this.authoritative) return aux.map(buildCollaborationRecord);
      const work = this.spine(db => workRecords(db, b));
      return [...work, ...aux.filter(row => row.kind === "question").map(buildCollaborationRecord)];
    }));
  }
  /** Active counts and rollups need all matches, never finished history.
   * Seek each group in bounded pages rather than truncating the active set. */
  private workRows(sql: string, groups: Iterable<string>) {
    return this.spine(db => {
      const records: WorkItemRecord[] = [];
      const query = db.query<{ id: string; updated_at: number }>(sql);
      for (const group of new Set(groups)) {
        let at = TOP, id = "";
        for (;;) {
          const page = query.all(group, at, id, BATCH);
          records.push(...workRecords(db, page.map(row => row.id)));
          if (page.length < BATCH) break;
          const last = page.at(-1)!;
          at = last.updated_at;
          id = last.id;
        }
      }
      return records;
    });
  }
  children(parentIds: Iterable<string>): WorkItemRecord[] {
    if (this.authoritative) return this.tally(this.workRows(SQL.spineChildren, parentIds));
    return this.tally(batched(parentIds, (b, m) => this.db.query<CollaborationRecordRow>(SQL.children(m)).all(...b))
      .map(buildCollaborationRecord) as WorkItemRecord[]);
  }
  openWork(): WorkItemRecord[] {
    if (this.authoritative) return this.tally(this.workRows(SQL.spineOpen, ["open", "working", "waiting", "review"]));
    return this.tally(this.db.query<CollaborationRecordRow>(SQL.openWork).all().map(buildCollaborationRecord) as WorkItemRecord[]);
  }
  pendingAcceptance(): WorkItemRecord[] {
    if (this.authoritative) return this.tally(this.workRows(SQL.spinePending, ["pending"]));
    return this.tally(this.db.query<CollaborationRecordRow>(SQL.pendingAcceptance).all().map(buildCollaborationRecord) as WorkItemRecord[]);
  }
  finishedWork(before: number, limit: number): Chunk<WorkItemRecord> {
    if (this.authoritative) return this.tally(this.spine(db => {
      const chunk = this.recent<{ id: string }>(db, SQL.spineFinished, before, limit);
      return { ...chunk, rows: workRecords(db, chunk.rows.map(row => row.id)) };
    }));
    const chunk = this.recent<CollaborationRecordRow & { at: number }>(this.db, SQL.finishedWork, before, limit);
    return this.tally({ ...chunk, rows: chunk.rows.map(buildCollaborationRecord) as WorkItemRecord[] });
  }
  workEvents(id: string, limit: number): CollaborationEvent[] {
    const count = Number.isFinite(limit) ? Math.max(1, Math.min(BATCH, Math.floor(limit))) : BATCH;
    if (this.authoritative) return this.decode(this.spine(db => db.query<Stored>(SQL.spineEvents).all(id, count)),
      row => decodeWorkEvent(JSON.parse(row.data_json)));
    return this.tally(this.db.query<CollaborationEventRow>(SQL.auxEvents).all(id, count).map(collaborationEventFromRow));
  }
  workCount(): number {
    if (this.authoritative) return this.tally(this.spine(db => db.query<{ n: number }>(SPINE_WORK_COUNT).get()!.n));
    return this.tally(this.db.query<{ n: number }>(SQL.workCount).get()!.n);
  }
  openQuestions(operator: string): QuestionRecord[] {
    return this.tally(this.db.query<CollaborationRecordRow>(SQL.openQuestions).all(operator).map(buildCollaborationRecord) as QuestionRecord[]);
  }

  mirrorRecent(coll: "conversation" | "work", before: number, limit: number): Chunk<PeerMirrorRow> {
    return this.tally(this.mirror.coordinationRecent(coll, before, limit));
  }

  private asks(read: (db: ControlPlaneSqliteDatabase) => Stored[]) {
    return this.decode(this.spine(read), r => ask(parse<InvocationRequest>(r)));
  }
}

/** The kernel accepts targetActorId without the legacy targetAgentId alias. */
function ask(record: InvocationRequest) {
  const target = (record as InvocationRequest & { targetActorId?: unknown }).targetActorId;
  record.targetAgentId ??= typeof target === "string" && target.trim() ? target.trim().slice(0, 512) : "";
  return record;
}
