import type { FlightRecord } from "@openscout/protocol";
import type { ControlPlaneSqliteDatabase, ControlPlaneSqliteTransactionalDatabase } from "./sqlite-adapter.js";

/**
 * Bounded walks that shrink payloads the aux store keeps twice. Neither walk
 * deletes a row, and each changes a row only while the record it duplicates is
 * present: an acceptance envelope while Spine's message row has it, and a full
 * thread-event payload while the message or flight row is here to hydrate it.
 */
export type AuxPayloadTarget = "messages" | "thread_events";
export const AUX_PAYLOAD_TARGETS: readonly AuxPayloadTarget[] = ["messages", "thread_events"];
export const AUX_PAYLOAD_MAX_BATCH = 100;
/** New rows are written compact, so one walk a day is enough. */
export const AUX_PAYLOAD_CYCLE_MS = 24 * 60 * 60_000;

/** The next ?2 messages after rowid ?1, and whether each holds an acceptance envelope. */
export const AUX_MESSAGE_ENVELOPE_PAGE_SQL = `SELECT rowid AS rid, id,
    json_type(metadata_json, '$.scoutAcceptance') = 'object' AS held
  FROM messages WHERE rowid > ?1 ORDER BY rowid ASC LIMIT ?2`;
export const AUX_MESSAGE_ENVELOPE_UPDATE_SQL = `UPDATE messages SET metadata_json = json_remove(metadata_json, '$.scoutAcceptance')
  WHERE id IN (SELECT value FROM json_each(?1))`;
/** The next ?2 thread events after rowid ?1. */
export const AUX_THREAD_PAYLOAD_PAGE_SQL =
  "SELECT rowid AS rid, id, kind, ts, payload_json FROM thread_events WHERE rowid > ?1 ORDER BY rowid ASC LIMIT ?2";
export const AUX_THREAD_PAYLOAD_MESSAGES_SQL = "SELECT id FROM messages WHERE id IN (SELECT value FROM json_each(?1))";
export const AUX_THREAD_PAYLOAD_FLIGHTS_SQL = "SELECT id FROM flights WHERE id IN (SELECT value FROM json_each(?1))";
/** ?1 is a JSON object of event id to its new payload. */
export const AUX_THREAD_PAYLOAD_UPDATE_SQL = `UPDATE thread_events SET payload_json = page.value
  FROM json_each(?1) AS page WHERE thread_events.id = page.key`;

export type AuxPayloadStep = {
  /** Rows read in this step; the caller's slice budget. */
  examined: number;
  /** Rows made smaller. */
  deleted: number;
  cycleComplete: boolean;
};
export type AuxPayloadStepOptions = {
  target: AuxPayloadTarget;
  /** Thread events at or after this epoch-ms time are left alone. */
  cutoff: number;
  now?: number;
  maxRows?: number;
  /** Of these message ids, the ones whose Spine row holds the envelope. */
  envelopeHeld: (messageIds: readonly string[]) => ReadonlySet<string>;
};
export type AuxPayloadCursors = Map<AuxPayloadTarget, { after: number; restartAt: number }>;

/** What a thread event stores of a flight beside its reference. */
export function threadFlightSummary(flight: FlightRecord) {
  return {
    id: flight.id,
    invocationId: flight.invocationId,
    requesterId: flight.requesterId,
    targetAgentId: flight.targetAgentId,
    state: flight.state,
    summary: flight.summary,
    error: flight.error,
    startedAt: flight.startedAt,
    completedAt: flight.completedAt,
  };
}

function idsPresent(db: ControlPlaneSqliteDatabase, sql: string, ids: readonly string[]): Set<string> {
  if (ids.length === 0) return new Set();
  return new Set(db.query<{ id: string }>(sql).all(JSON.stringify(ids)).map((row) => row.id));
}

function compactEnvelopes(db: ControlPlaneSqliteDatabase, after: number, maxRows: number, options: AuxPayloadStepOptions) {
  const page = db.query<{ rid: number; id: string; held: number | null }>(AUX_MESSAGE_ENVELOPE_PAGE_SQL).all(after, maxRows);
  const candidates = page.filter((row) => row.held).map((row) => row.id);
  const held = candidates.length > 0 ? options.envelopeHeld(candidates) : new Set<string>();
  const ids = candidates.filter((id) => held.has(id));
  if (ids.length > 0) db.query(AUX_MESSAGE_ENVELOPE_UPDATE_SQL).run(JSON.stringify(ids));
  return { page, changed: ids.length };
}

/**
 * A full record only. A summary-mode conversation stores a summary on purpose,
 * and a reference there would hydrate the whole record, so a payload without
 * the full record's own fields is left as it is.
 */
function fullPayloadRecord(row: { kind: string; payload_json: string }): { field: "message" | "flight"; record: { id: string } } | null {
  if (row.kind !== "message.posted" && row.kind !== "flight.updated") return null;
  const payload = JSON.parse(row.payload_json) as Record<string, unknown>;
  if (payload.$ref !== undefined) return null;
  const field = row.kind === "message.posted" ? "message" : "flight";
  const record = payload[field] as Record<string, unknown> | undefined;
  if (!record || typeof record.id !== "string") return null;
  const full = field === "message" ? typeof record.body === "string" : "metadata" in record || "output" in record;
  return full ? { field, record: record as { id: string } } : null;
}

function compactThreadPayloads(db: ControlPlaneSqliteDatabase, after: number, maxRows: number, options: AuxPayloadStepOptions) {
  const page = db.query<{ rid: number; id: string; kind: string; ts: number; payload_json: string }>(AUX_THREAD_PAYLOAD_PAGE_SQL)
    .all(after, maxRows);
  const full = page.filter((row) => row.ts < options.cutoff)
    .flatMap((row) => { const found = fullPayloadRecord(row); return found ? [{ eventId: row.id, ...found }] : []; });
  const idsOf = (field: "message" | "flight") => full.filter((entry) => entry.field === field).map((entry) => entry.record.id);
  const messages = idsPresent(db, AUX_THREAD_PAYLOAD_MESSAGES_SQL, idsOf("message"));
  const flights = idsPresent(db, AUX_THREAD_PAYLOAD_FLIGHTS_SQL, idsOf("flight"));
  const next: Record<string, unknown> = {};
  for (const { eventId, field, record } of full) {
    if (field === "message" && messages.has(record.id)) next[eventId] = { $ref: "message", message: { id: record.id } };
    if (field === "flight" && flights.has(record.id)) next[eventId] = { $ref: "flight", flight: threadFlightSummary(record as FlightRecord) };
  }
  const changed = Object.keys(next).length;
  if (changed > 0) db.query(AUX_THREAD_PAYLOAD_UPDATE_SQL).run(JSON.stringify(next));
  return { page, changed };
}

/**
 * One bounded step for `target`: a page by rowid from the walk's cursor, then
 * at most three more statements, in one transaction. After a walk reaches the
 * end of the table the next one starts after AUX_PAYLOAD_CYCLE_MS.
 */
export function runAuxPayloadStep(
  db: ControlPlaneSqliteDatabase,
  cursors: AuxPayloadCursors,
  options: AuxPayloadStepOptions,
): AuxPayloadStep {
  const now = options.now ?? Date.now();
  const cursor = cursors.get(options.target) ?? { after: 0, restartAt: 0 };
  if (!Number.isFinite(options.cutoff) || options.cutoff <= 0 || (cursor.after === 0 && now < cursor.restartAt)) {
    return { examined: 0, deleted: 0, cycleComplete: true };
  }
  const maxRows = Math.max(1, Math.min(AUX_PAYLOAD_MAX_BATCH, Math.floor(options.maxRows ?? AUX_PAYLOAD_MAX_BATCH)));
  const compact = options.target === "messages" ? compactEnvelopes : compactThreadPayloads;
  const { page, changed } = (db as ControlPlaneSqliteTransactionalDatabase)
    .transaction(() => compact(db, cursor.after, maxRows, options))();
  const cycleComplete = page.length < maxRows;
  cursors.set(options.target, cycleComplete
    ? { after: 0, restartAt: now + AUX_PAYLOAD_CYCLE_MS }
    : { after: page.at(-1)!.rid, restartAt: 0 });
  return { examined: page.length, deleted: changed, cycleComplete };
}
