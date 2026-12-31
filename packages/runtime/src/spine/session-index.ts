import type { ControlPlaneSqliteDatabase } from "../sqlite-adapter.js";
import { normalizeSessionRefForMatch } from "../tail/recent-filter.js";
import type { InvocationRequest } from "@openscout/protocol";

// One invocation can name several differently formatted parent sessions.
// Store only lookup keys, never a second copy of the accepted payload.
function keys(inv: InvocationRequest): string[] {
  const result = new Set<string>();
  for (const ref of [inv.origin?.sessionAddress, inv.execution?.lineage?.parentSessionId,
    inv.execution?.lineage?.parentHarnessThreadId, inv.execution?.forkFromSessionId, inv.metadata?.replyToSessionId]) {
    const normalized = typeof ref === "string" && normalizeSessionRefForMatch(ref);
    if (normalized) result.add("session:" + normalized);
  }
  const add = (prefix: string, value: unknown) => {
    if (typeof value === "string" && value.trim()) result.add(prefix + ":" + value.trim());
  };
  add("owner", inv.metadata?.requesterSessionId);
  add("origin", inv.origin?.runningFlightId);
  add("trace", inv.trace?.traceId);
  add("message", inv.messageId);
  if (inv.metadata?.returnAddress) result.add("external");
  return [...result];
}

export const DELETE_REF = "DELETE FROM invocation_ref WHERE invocation_id = ?";
const BACKFILL = `INSERT OR IGNORE INTO invocation_ref (ref, invocation_id)
  SELECT value ->> 0, value ->> 1 FROM json_each(?)`;

// A fixed statement for the ten possible refs. Null slots skip the primary-key seek.
const slots = 10;
export const INSERT_REF = "INSERT INTO invocation_ref (ref, invocation_id) "
  + Array.from({ length: slots }, (_, i) =>
    `SELECT ?${i + 2}, id FROM invocation WHERE id = ?1 AND ?${i + 2} IS NOT NULL`).join(" UNION ALL ");

export function indexInvocation(db: ControlPlaneSqliteDatabase, record: unknown): void {
  const inv = record as InvocationRequest;
  db.query(DELETE_REF).run(inv.id);
  const refs = keys(inv);
  if (refs.length > slots) throw new Error("Too many invocation lookup keys");
  if (refs.length) db.query(INSERT_REF).run(inv.id, ...Array.from({ length: slots }, (_, i) => refs[i] ?? null));
}

// Runs once inside the schema transaction. Bound even the one-time backfill.
export function installSessionIndex(db: ControlPlaneSqliteDatabase): void {
  if (db.query("SELECT name FROM sqlite_master WHERE type='table' AND name='invocation_ref' LIMIT 1").get()) return;
  db.exec(`CREATE TABLE invocation_ref (
    ref TEXT NOT NULL, invocation_id TEXT NOT NULL REFERENCES invocation(id) ON DELETE CASCADE,
    PRIMARY KEY(ref, invocation_id)
  ) WITHOUT ROWID;
  CREATE INDEX invocation_ref_by_id ON invocation_ref(invocation_id);`);
  let after = "";
  for (;;) {
    const rows = db.query<{ id: string; data_json: string }>(
      "SELECT id, data_json FROM invocation WHERE id > ? ORDER BY id LIMIT 128").all(after);
    if (!rows.length) return;
    const pairs = rows.flatMap(row => keys(JSON.parse(row.data_json)).map(ref => [ref, row.id]));
    if (pairs.length) db.query(BACKFILL).run(JSON.stringify(pairs));
    after = rows[rows.length - 1].id;
  }
}

const currentFlight = `(SELECT f.data_json FROM flight AS f WHERE f.invocation_id = i.id
  ORDER BY f.generation DESC, f.id DESC LIMIT 1) AS flight_json`;

export const SESSION_PAGE = `SELECT i.id, i.data_json, ${currentFlight} FROM invocation_ref AS r
  CROSS JOIN invocation AS i ON i.id = r.invocation_id
  WHERE r.ref = ? AND r.invocation_id > ? ORDER BY r.invocation_id LIMIT 128`;

export const REQUESTER_PAGE = `SELECT i.id, i.data_json, i.created_at, ${currentFlight} FROM invocation AS i
  WHERE i.requester_id = ? AND (i.created_at, i.id) < (?, ?)
  ORDER BY i.created_at DESC, i.id DESC LIMIT 128`;


export const HISTORY_PAGE = `SELECT i.id, i.data_json, i.created_at, ${currentFlight} FROM invocation AS i
  WHERE (i.created_at, i.id) < (?, ?) ORDER BY i.created_at DESC, i.id DESC LIMIT 128`;
