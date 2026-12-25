import { createHash } from "node:crypto";
import type { ControlPlaneSqliteDatabase } from "../sqlite-adapter.js";

/**
 * `log.idem` holds a 16-byte digest of a command's scoped key. The full key
 * averages 160 bytes and sat in the row and again in its unique index. Nothing
 * reads a key back: the column only refuses a second commit of the same one.
 *
 * Rows from older builds hold the full key as text. Text sorts before blobs,
 * so the unique index itself lists the rows still to convert, and the walk
 * needs no cursor.
 */
/** Most log rows one step converts. */
export const SPINE_LOG_KEY_MAX_BATCH = 250;
/** Finds a key an older build stored in full. */
export const SPINE_LOG_FULL_KEY_SQL = "SELECT 1 AS held FROM log WHERE idem = ?1";
/** The next ?1 rows that still hold a full key. */
export const SPINE_LOG_KEY_PAGE_SQL = "SELECT seq, idem FROM log WHERE idem >= '' AND idem < x'' ORDER BY idem ASC LIMIT ?1";
/**
 * ?1 is a JSON list of `[seq, digest hex or null]`. A key whose digest another
 * row already holds is dropped, because that row refuses the key.
 */
export const SPINE_LOG_KEY_UPDATE_SQL = `UPDATE log SET idem = CASE
    WHEN EXISTS (SELECT 1 FROM log AS held WHERE held.idem = unhex(json_extract(page.value, '$[1]'))) THEN NULL
    ELSE unhex(json_extract(page.value, '$[1]')) END
  FROM json_each(?1) AS page WHERE log.seq = json_extract(page.value, '$[0]')`;
/** Drops the keys of the rows log retention kept in (?1, ?2]: their window has passed. */
export const SPINE_LOG_KEY_EXPIRE_SQL = "UPDATE log SET idem = NULL WHERE seq > ?1 AND seq <= ?2 AND +idem IS NOT NULL";

export type SpineLogKeyCompactionResult = {
  /** Full keys the step read; the caller's slice budget. */
  examined: number;
  /** Full keys replaced by a digest, or dropped where their window has passed. */
  deleted: number;
  cycleComplete: boolean;
};

/** The stored form of a scoped key. */
export function spineLogKey(scopedIdem: string): Uint8Array {
  return createHash("sha256").update(scopedIdem, "utf8").digest().subarray(0, 16);
}

/** True when an older build's row still holds this key in full. A digest is refused by the unique index instead. */
export function fullLogKeyHeld(db: ControlPlaneSqliteDatabase, scopedIdem: string): boolean {
  return Boolean(db.query(SPINE_LOG_FULL_KEY_SQL).get(scopedIdem));
}

/** One page, inside the caller's write transaction. Rows at or below `minRetainedSeq` are past their window. */
export function compactLogKeysInTx(
  db: ControlPlaneSqliteDatabase,
  input: { minRetainedSeq: number; limit: number },
): SpineLogKeyCompactionResult {
  const page = db.query<{ seq: number; idem: string }>(SPINE_LOG_KEY_PAGE_SQL).all(input.limit);
  if (page.length > 0) {
    db.query(SPINE_LOG_KEY_UPDATE_SQL).run(JSON.stringify(page.map((row) => [
      row.seq,
      row.seq <= input.minRetainedSeq ? null : Buffer.from(spineLogKey(row.idem)).toString("hex"),
    ])));
  }
  return { examined: page.length, deleted: page.length, cycleComplete: page.length < input.limit };
}
