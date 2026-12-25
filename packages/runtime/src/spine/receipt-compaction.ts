import { isDeepStrictEqual } from "node:util";
import type { ControlPlaneSqliteDatabase } from "../sqlite-adapter.js";

/**
 * Invocations written before receipts became references each hold a full copy
 * of the message that asked for them. This walk replaces a copy with
 * `{ "$ref": "message", "id": ... }` once the stored message proves to be the
 * same record, so nothing recovery reads is lost.
 */
/** Each row carries a whole message, so a slice stays small. */
export const SPINE_RECEIPT_COMPACTION_MAX_BATCH = 25;
/** New invocations are written as references, so one walk a day is enough. */
export const SPINE_RECEIPT_COMPACTION_CYCLE_MS = 24 * 60 * 60_000;
export const SPINE_RECEIPT_COMPACTION_START = { createdAt: Number.MIN_SAFE_INTEGER, id: "" } as const;

/** The next ?3 invocations after (?1, ?2), oldest first, each with its stored receipt. */
export const SPINE_RECEIPT_COMPACTION_PAGE_SQL = `SELECT id, created_at, message_id,
    json_extract(data_json, '$.metadata.acceptedDeliveryReceipt') AS receipt
  FROM invocation INDEXED BY idx_invocation_created
  WHERE (created_at, id) > (?1, ?2) ORDER BY created_at ASC, id ASC LIMIT ?3`;
/** The messages of one page, by id. */
export const SPINE_RECEIPT_COMPACTION_MESSAGES_SQL =
  "SELECT id, data_json FROM message WHERE id IN (SELECT value FROM json_each(?1))";
export const SPINE_RECEIPT_COMPACTION_UPDATE_SQL = `UPDATE invocation SET rev = rev + 1,
    data_json = json_set(data_json, '$.metadata.acceptedDeliveryReceipt', json_object('$ref', 'message', 'id', message_id))
  WHERE id IN (SELECT value FROM json_each(?1))`;
/** A `put` for each rewritten invocation, so change readers see its new rev. */
export const SPINE_RECEIPT_COMPACTION_LOG_SQL = `INSERT INTO log (ts, coll, id, rev, op, idem)
  SELECT ?2, 'invocation', i.id, i.rev, 'put', NULL FROM json_each(?1) AS page JOIN invocation AS i ON i.id = page.value`;
/** Which of the given messages carry the acceptance envelope here. */
export const SPINE_ACCEPTANCE_HOLDERS_SQL = `SELECT id FROM message WHERE id IN (SELECT value FROM json_each(?1))
  AND json_type(data_json, '$.metadata.scoutAcceptance') = 'object'`;

export type SpineReceiptCompactionCursor = { createdAt: number; id: string };
export type SpineReceiptCompactionResult = {
  /** Invocations the step read; the caller's slice budget. */
  examined: number;
  /** Receipt copies replaced by a reference. */
  deleted: number;
  cycleComplete: boolean;
};

/** The message as its author posted it, without the fields Spine adds on write. */
function postedMessage(dataJson: string): Record<string, unknown> {
  const { seq: _seq, bodyBytes: _bytes, bodyRef: _ref, ...posted } = JSON.parse(dataJson) as Record<string, unknown>;
  return posted;
}

/** One page, inside the caller's write transaction. A copy that differs in any field stays. */
export function compactReceiptPageInTx(db: ControlPlaneSqliteDatabase, input: {
  after: SpineReceiptCompactionCursor;
  limit: number;
  now: number;
}): SpineReceiptCompactionResult & { last: SpineReceiptCompactionCursor | null } {
  const page = db.query<{ id: string; created_at: number; message_id: string | null; receipt: string | null }>(
    SPINE_RECEIPT_COMPACTION_PAGE_SQL,
  ).all(input.after.createdAt, input.after.id, input.limit);
  const tail = page.at(-1);
  const copies = new Map<string, { messageId: string; receipt: Record<string, unknown> }>();
  for (const row of page) {
    if (!row.receipt || !row.message_id) continue;
    const receipt = JSON.parse(row.receipt) as Record<string, unknown> | null;
    if (receipt && typeof receipt === "object" && !("$ref" in receipt) && receipt.id === row.message_id) {
      copies.set(row.id, { messageId: row.message_id, receipt });
    }
  }
  const same: string[] = [];
  if (copies.size > 0) {
    const ids = [...new Set([...copies.values()].map((copy) => copy.messageId))];
    const messages = new Map(db.query<{ id: string; data_json: string }>(SPINE_RECEIPT_COMPACTION_MESSAGES_SQL)
      .all(JSON.stringify(ids)).map((row) => [row.id, postedMessage(row.data_json)]));
    for (const [id, copy] of copies) {
      if (isDeepStrictEqual(messages.get(copy.messageId), copy.receipt)) same.push(id);
    }
  }
  if (same.length > 0) {
    const ids = JSON.stringify(same);
    db.query(SPINE_RECEIPT_COMPACTION_UPDATE_SQL).run(ids);
    db.query(SPINE_RECEIPT_COMPACTION_LOG_SQL).run(ids, input.now);
  }
  return {
    examined: page.length,
    deleted: same.length,
    cycleComplete: page.length < input.limit,
    last: tail ? { createdAt: tail.created_at, id: tail.id } : null,
  };
}
