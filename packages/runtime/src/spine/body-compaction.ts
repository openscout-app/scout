import type { ControlPlaneSqliteDatabase } from "../sqlite-adapter.js";

/**
 * A message's text is in its record, `message.data_json`, which every record
 * read returns. The `body` column held a second copy. New rows leave it empty,
 * and this walk empties it on older rows, but only where the record holds the
 * same text. A body kept in the blob store has a NULL column and is not read.
 */
export const SPINE_BODY_COMPACTION_MAX_BATCH = 100;
/** New messages are written with one copy, so one walk a day is enough. */
export const SPINE_BODY_COMPACTION_CYCLE_MS = 24 * 60 * 60_000;
export const SPINE_BODY_COMPACTION_START = { conversationId: "", seq: Number.MIN_SAFE_INTEGER } as const;

/** The inline text of a message row, for SQL that reads it without the whole record. NULL when a blob holds it. */
export const spineInlineBodySql = (row: string) =>
  `CASE WHEN ${row}.body_ref_only = 0 THEN json_extract(${row}.data_json, '$.body') END`;

/** The next ?3 messages after (?1, ?2) in primary-key order. */
export const SPINE_BODY_COMPACTION_PAGE_SQL = `SELECT conversation_id, seq FROM message
  WHERE (conversation_id, seq) > (?1, ?2) ORDER BY conversation_id ASC, seq ASC LIMIT ?3`;
/** Empties the second copy on the messages in ((?1, ?2), (?3, ?4)]. The record is not touched, so no rev moves. */
export const SPINE_BODY_COMPACTION_UPDATE_SQL = `UPDATE message SET body = ''
  WHERE (conversation_id, seq) > (?1, ?2) AND (conversation_id, seq) <= (?3, ?4)
    AND body_ref_only = 0 AND body <> '' AND json_extract(data_json, '$.body') = body`;

export type SpineBodyCompactionCursor = { conversationId: string; seq: number };
export type SpineBodyCompactionResult = {
  /** Messages the step read; the caller's slice budget. */
  examined: number;
  /** Second copies removed. */
  deleted: number;
  cycleComplete: boolean;
};

/** One page, inside the caller's write transaction. */
export function compactBodyPageInTx(
  db: ControlPlaneSqliteDatabase,
  input: { after: SpineBodyCompactionCursor; limit: number },
): SpineBodyCompactionResult & { last: SpineBodyCompactionCursor | null } {
  const { after, limit } = input;
  const page = db.query<{ conversation_id: string; seq: number }>(SPINE_BODY_COMPACTION_PAGE_SQL)
    .all(after.conversationId, after.seq, limit);
  const tail = page.at(-1);
  if (!tail) return { examined: 0, deleted: 0, cycleComplete: true, last: null };
  db.query(SPINE_BODY_COMPACTION_UPDATE_SQL).run(after.conversationId, after.seq, tail.conversation_id, tail.seq);
  return {
    examined: page.length,
    deleted: db.query<{ n: number }>("SELECT changes() AS n").get()?.n ?? 0,
    cycleComplete: page.length < limit,
    last: { conversationId: tail.conversation_id, seq: tail.seq },
  };
}
