import { DELETE_REF, INSERT_REF, indexInvocation } from "./session-index.js";
import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  openRuntimeSqliteDatabase,
  optimizeSqliteStatistics,
  type ControlPlaneSqliteDatabase,
} from "../sqlite-adapter.js";
import { SpineBlobStore } from "./blobs.js";
import { assertSafeSpineStoragePaths } from "./path-safety.js";
import { verifyShadowCommitSeal, type SpineShadowCommitSeal } from "./shadow-seal.js";
import { withWriteTimestampsMs, writeTimestampMs } from "../write-timestamp.js";
import {
  SPINE_PRUNE_REQUEST_LEDGER_SQL,
  SPINE_REQUEST_LEDGER_READ_SQL,
  SPINE_REQUEST_LEDGER_REQUESTER_END,
  SPINE_REQUEST_LEDGER_REQUESTER_PREFIX,
  SPINE_REQUEST_LEDGER_RETENTION_MS,
  SPINE_REQUEST_LEDGER_WRITE_SQL,
} from "./request-ledger.js";
import {
  compactReceiptPageInTx,
  SPINE_RECEIPT_COMPACTION_CYCLE_MS,
  SPINE_RECEIPT_COMPACTION_MAX_BATCH,
  SPINE_RECEIPT_COMPACTION_PAGE_SQL,
  SPINE_RECEIPT_COMPACTION_START,
  type SpineReceiptCompactionCursor,
  type SpineReceiptCompactionResult,
} from "./receipt-compaction.js";
import {
  compactBodyPageInTx,
  SPINE_BODY_COMPACTION_CYCLE_MS,
  SPINE_BODY_COMPACTION_MAX_BATCH,
  SPINE_BODY_COMPACTION_PAGE_SQL,
  SPINE_BODY_COMPACTION_START,
  SPINE_BODY_COMPACTION_UPDATE_SQL,
  type SpineBodyCompactionCursor,
  type SpineBodyCompactionResult,
} from "./body-compaction.js";
import {
  compactLogKeysInTx,
  fullLogKeyHeld,
  SPINE_LOG_FULL_KEY_SQL,
  SPINE_LOG_KEY_EXPIRE_SQL,
  SPINE_LOG_KEY_MAX_BATCH,
  SPINE_LOG_KEY_PAGE_SQL,
  spineLogKey,
  type SpineLogKeyCompactionResult,
} from "./log-keys.js";
import {
  applySpineWriterPragmas,
  initializeSpineSchema,
  preflightSpineSchemaVersion,
  readSpineHead,
  spineMirrorWorkGroupSql,
  SPINE_JOURNAL_SYNC_READ_SQL,
  SPINE_JOURNAL_SYNC_WRITE_SQL,
  SPINE_SHADOW_WATERMARK_OP,
  SPINE_SHADOW_WATERMARK_READ_SQL,
  SPINE_SHADOW_WATERMARK_REQUESTER,
} from "./schema.js";
import {
  assertCanonicalIdemPrefix,
  memberCompositeId,
  parseDeterministicShadowIdem,
  SPINE_V1_COLLECTIONS,
  SPINE_DEFAULT_PREVIEW_CHARS,
  SPINE_INLINE_BODY_LIMIT_BYTES,
  SpineError,
  splitMemberCompositeId,
  type SpineCollection,
  type SpineCommand,
  type SpineCommitResult,
  type SpineConversationRecord,
  type SpineDeliveryRecord,
  type SpineFlightRecord,
  type SpineHead,
  type SpineLogOp,
  type SpineMessageRecord,
  type SpineOpenOptions,
  type SpineRecordObject,
  type SpineShadowWatermark,
} from "./types.js";

export const SPINE_ENDPOINT_GC_SQL =
  "SELECT id, rev FROM endpoint WHERE lease_until IS NOT NULL AND lease_until <= ?1 ORDER BY lease_until ASC, id ASC LIMIT ?2";
export const SPINE_RECEIPT_LOOKUP_SQL =
  "SELECT payload_hash, seq, coll, record_id, rev, result_json FROM request_receipt WHERE requester_id = ?1 AND operation = ?2 AND request_id = ?3";
export const SPINE_LAST_INSERT_ROWID_SQL = "SELECT last_insert_rowid() AS seq";
export const SPINE_COMPACT_LOG_COUNT_SQL = "SELECT COUNT(*) AS count FROM log WHERE seq < ?1";
export const SPINE_COMPACT_LOG_DELETE_SQL = "DELETE FROM log WHERE seq < ?1";
export const SPINE_UPDATE_MIN_RETAINED_SEQ_SQL = "UPDATE store_meta SET min_retained_seq = ?1 WHERE singleton = 1";
/** Collections whose record row carries `id` and `rev`, so a live record is its own rev source. */
export const SPINE_LOG_RETENTION_REV_COLLECTIONS = [
  "node", "actor", "endpoint", "conversation", "message", "invocation", "flight", "delivery",
] as const;
/** The next retention page: seq and ts of up to ?2 log rows after ?1, oldest first. */
export const SPINE_LOG_RETENTION_PAGE_SQL = "SELECT seq, ts FROM log WHERE seq > ?1 ORDER BY seq ASC LIMIT ?2";
/**
 * Deletes the log rows in (?1, ?2] that no reader needs once the cursor moves
 * past them: a row another row of the same record supersedes, or a put whose
 * live record row already holds its rev. The newest row of a deleted record
 * stays, because the writer reads a missing record's next rev from it.
 */
export const SPINE_LOG_RETENTION_DELETE_SQL = `DELETE FROM log WHERE seq > ?1 AND seq <= ?2 AND (
  EXISTS (SELECT 1 FROM log AS n WHERE n.coll = log.coll AND n.id = log.id AND n.seq > log.seq)
  OR (log.op = 'put' AND (${SPINE_LOG_RETENTION_REV_COLLECTIONS
    .map((coll) => `(log.coll = '${coll}' AND EXISTS (SELECT 1 FROM ${coll} AS r WHERE r.id = log.id AND r.rev >= log.rev))`)
    .join("\n    OR ")}))
)`;
/** Most log rows one retention slice examines. */
export const SPINE_LOG_RETENTION_MAX_BATCH = 2000;
export const SPINE_LOG_RETENTION_DEFAULT_BATCH = 250;
export const SPINE_INSERT_LOG_CMD_SQL = "INSERT INTO log (ts, coll, id, rev, op, idem) VALUES (?1, ?2, ?3, ?4, ?5, ?6)";
export const SPINE_INSERT_LOG_GC_SQL = "INSERT INTO log (ts, coll, id, rev, op, idem) VALUES (?1, 'endpoint', ?2, ?3, 'del', NULL)";
export const SPINE_INSERT_RECEIPT_SQL =
  "INSERT INTO request_receipt (requester_id, operation, request_id, payload_hash, seq, coll, record_id, rev, result_json, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)";
/** Replay window. After expiry log.idem still rejects duplicate writes until log retention passes the row. */
export const SPINE_RECEIPT_RETENTION_DEFAULT_MS = 24 * 60 * 60 * 1000;
/** Broker request receipts outlive command receipts, whatever the configured command window. */
export function spineRequestLedgerRetentionMs(retentionMs: number): number {
  return Math.max(retentionMs, SPINE_REQUEST_LEDGER_RETENTION_MS);
}
/** Largest number of receipts one prune transaction may delete. */
export const SPINE_RECEIPT_PRUNE_MAX_BATCH = 5000;
// One DELETE of 1,000 receipts held the writer for over a second on a live
// store. 200 keeps each transaction short enough for queued commits to interleave.
export const SPINE_RECEIPT_PRUNE_DEFAULT_BATCH = 200;
/**
 * Deletes at most ?3 command receipts written before ?1, oldest first. Shadow
 * watermarks (operation ?2) live in this table too but are durable replay state,
 * so they are never pruned. Broker request receipts are kept longer; see
 * SPINE_PRUNE_REQUEST_LEDGER_SQL. The index holds every column this reads, so
 * each batch is an index range scan and a kept receipt costs one index entry.
 */
export const SPINE_PRUNE_RECEIPTS_SQL =
  `DELETE FROM request_receipt WHERE (requester_id, operation, request_id) IN (SELECT requester_id, operation, request_id FROM request_receipt INDEXED BY idx_request_receipt_created WHERE created_at < ?1 AND operation <> ?2 AND (requester_id < '${SPINE_REQUEST_LEDGER_REQUESTER_PREFIX}' OR requester_id >= '${SPINE_REQUEST_LEDGER_REQUESTER_END}') ORDER BY created_at ASC LIMIT ?3)`;
export const SPINE_CHANGES_SQL = "SELECT changes() AS n";
/**
 * A receipt result stored as `{"$patch": {...}}` holds only the top-level
 * fields where the committed record differs from the command's record. A
 * retry has passed the payload-hash check, so its record is the original one,
 * and the replayed result is that record with the patch applied.
 */
export const SPINE_RECEIPT_PATCH_KEY = "$patch";

/** Delivery statuses that never change again. `delivered` and `dead_letter` are settle outcomes. */
export const SPINE_TERMINAL_DELIVERY_STATUSES = [
  "completed", "failed", "cancelled", "acknowledged", "delivered", "dead_letter",
] as const;
const SPINE_TERMINAL_FLIGHT_STATES = ["completed", "failed", "cancelled"] as const;
const SPINE_TERMINAL_WORK_STATES = ["done", "cancelled"] as const;
const quotedSqlList = (values: readonly string[]) => values.map((value) => `'${value}'`).join(", ");
/** Where a delivery retention walk starts: before every (updated_at, id). */
export const SPINE_DELIVERY_RETENTION_START = { updatedAt: Number.MIN_SAFE_INTEGER, id: "" } as const;
/** Most aged deliveries one retention step reads. */
export const SPINE_DELIVERY_RETENTION_MAX_BATCH = 2000;
export const SPINE_DELIVERY_RETENTION_DEFAULT_BATCH = 250;
/** After a walk reaches the youngest aged delivery, the next walk waits this long. */
export const SPINE_DELIVERY_RETENTION_CYCLE_MS = 60 * 60_000;
/**
 * The next page of up to ?4 deliveries last changed before ?1, after the
 * resume cursor (?2, ?3), oldest first. Only aged rows are read.
 */
export const SPINE_DELIVERY_RETENTION_PAGE_SQL = `SELECT id, updated_at FROM delivery INDEXED BY idx_delivery_updated
  WHERE updated_at < ?1 AND (updated_at, id) > (?2, ?3)
  ORDER BY updated_at ASC, id ASC LIMIT ?4`;
/**
 * The page's deliveries, (?1, ?2) < (updated_at, id) <= (?3, ?4), that are
 * terminal. Every row up to the page's last one is aged, so the range needs
 * no cutoff, and `updated_at <= ?3` ends the index range at the page. A
 * delivery stays while a flight of its invocation is open, and while its
 * invocation's work item is open or not known here. Unknown flight states
 * count as open.
 */
const SPINE_DELIVERY_RETENTION_ELIGIBLE = `delivery.updated_at <= ?3
    AND (delivery.updated_at, delivery.id) > (?1, ?2) AND (delivery.updated_at, delivery.id) <= (?3, ?4)
    AND delivery.status IN (${quotedSqlList(SPINE_TERMINAL_DELIVERY_STATUSES)})
    AND (delivery.invocation_id IS NULL OR (
      NOT EXISTS (SELECT 1 FROM flight AS f INDEXED BY idx_flight_invocation_gen
        WHERE f.invocation_id = delivery.invocation_id AND f.state NOT IN (${quotedSqlList(SPINE_TERMINAL_FLIGHT_STATES)}))
      AND NOT EXISTS (SELECT 1 FROM invocation AS i WHERE i.id = delivery.invocation_id AND i.work_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM work AS w WHERE w.id = i.work_id
          AND w.status IN (${quotedSqlList(SPINE_TERMINAL_WORK_STATES)})))))`;
/**
 * A `del` row at ?5 for each eligible delivery, so change readers drop it and
 * the writer still reads its next rev from the log.
 */
export const SPINE_DELIVERY_RETENTION_TOMBSTONE_SQL = `INSERT INTO log (ts, coll, id, rev, op, idem)
  SELECT ?5, 'delivery', delivery.id, delivery.rev + 1, 'del', NULL FROM delivery INDEXED BY idx_delivery_updated
  WHERE ${SPINE_DELIVERY_RETENTION_ELIGIBLE}
  ORDER BY delivery.updated_at ASC, delivery.id ASC`;
export const SPINE_DELIVERY_RETENTION_DELETE_SQL = `DELETE FROM delivery INDEXED BY idx_delivery_updated
  WHERE ${SPINE_DELIVERY_RETENTION_ELIGIBLE}`;
export const SPINE_SHADOW_WATERMARK_WRITE_SQL =
  "INSERT INTO request_receipt (requester_id, operation, request_id, payload_hash, seq, coll, record_id, rev, result_json, created_at) VALUES (?1, ?2, ?3, '', ?4, 'shadow_watermark', ?3, 1, NULL, ?5) ON CONFLICT(requester_id, operation, request_id) DO UPDATE SET seq = CASE WHEN excluded.seq > request_receipt.seq THEN excluded.seq ELSE request_receipt.seq END, created_at = excluded.created_at";
export const SPINE_DELETE_NODE_SQL = "DELETE FROM node WHERE id = ?1";
export const SPINE_DELETE_ACTOR_SQL = "DELETE FROM actor WHERE id = ?1";
export const SPINE_DELETE_ENDPOINT_SQL = "DELETE FROM endpoint WHERE id = ?1";
export const SPINE_DELETE_MEMBER_SQL = "DELETE FROM member WHERE conversation_id = ?1 AND actor_id = ?2";
export const SPINE_MESSAGE_EXISTING_SQL = "SELECT conversation_id, seq FROM message WHERE id = ?1";
export const SPINE_CONVERSATION_HEAD_SQL = "SELECT id, last_message_id, last_seq FROM conversation WHERE id = ?1";
export const SPINE_CONVERSATION_EXISTING_SQL =
  "SELECT last_seq, last_message_id, last_message_at, message_count, preview_text, created_at FROM conversation WHERE id = ?1";
export const SPINE_UPDATE_CONVERSATION_NEW_MSG_SQL =
  "UPDATE conversation SET last_seq = MAX(last_seq, ?2), last_message_id = ?3, last_message_at = MAX(last_message_at, ?4), message_count = message_count + 1, preview_text = ?5, updated_at = ?6 WHERE id = ?1";
export const SPINE_UPDATE_CONVERSATION_PREVIEW_SQL =
  "UPDATE conversation SET preview_text = ?2, last_message_at = MAX(last_message_at, ?3), updated_at = ?4 WHERE id = ?1";
export const SPINE_FLIGHT_GEN_SQL = "SELECT generation FROM flight WHERE id = ?1";
export const SPINE_NEXT_FLIGHT_GEN_SQL = "SELECT generation + 1 AS next FROM flight WHERE invocation_id = ?1 ORDER BY generation DESC, id DESC LIMIT 1";
export const SPINE_DELIVERY_CLAIM_LOOKUP_SQL =
  "SELECT status, lease_owner, lease_generation, lease_expires_at, data_json FROM delivery WHERE id = ?1";
export const SPINE_DELIVERY_SETTLE_LOOKUP_SQL =
  "SELECT lease_owner, lease_generation, data_json FROM delivery WHERE id = ?1";
export const SPINE_REV_MEMBER_SQL = "SELECT rev FROM member WHERE conversation_id = ?1 AND actor_id = ?2";
export const SPINE_REV_LOG_SQL = "SELECT rev FROM log WHERE coll = ?1 AND id = ?2 ORDER BY seq DESC LIMIT 1";

export function spineRevByIdSql(collection: Exclude<SpineCollection, "member">): string {
  return `SELECT rev FROM ${collection} WHERE id = ?1`;
}

const SPINE_UPSERT_TABLE_SCHEMAS: ReadonlyArray<{
  table: SpineCollection;
  pkCols: readonly string[];
  cols: readonly string[];
  sampleParams: readonly (string | number | null)[];
}> = [
  {
    table: "node", pkCols: ["id"],
    cols: ["id", "mesh_id", "name", "host_name", "advertise_scope", "broker_url", "web_url", "public_key", "trust_tier", "rev", "updated_at", "data_json"],
    sampleParams: ["n1", "m1", "N", null, "local", null, null, null, null, 1, 100, "{}"],
  },
  {
    table: "actor", pkCols: ["id"],
    cols: ["id", "kind", "display_name", "handle", "agent_class", "authority_node_id", "owner_id", "home_node_id", "rev", "created_at", "updated_at", "data_json"],
    sampleParams: ["a1", "agent", "A", null, null, null, null, null, 1, 100, 100, "{}"],
  },
  {
    table: "endpoint", pkCols: ["id"],
    cols: ["id", "actor_id", "node_id", "transport", "state", "lease_until", "capabilities_json", "rev", "updated_at", "data_json"],
    sampleParams: ["e1", "a1", "n1", "structured", "active", null, "[]", 1, 100, "{}"],
  },
  {
    table: "conversation", pkCols: ["id"],
    cols: ["id", "kind", "title", "visibility", "share_mode", "authority_node_id", "last_seq", "last_message_id", "last_message_at", "message_count", "preview_text", "rev", "created_at", "updated_at", "data_json"],
    sampleParams: ["c1", "direct", "C", "private", "local", "n1", 0, null, 0, 0, null, 1, 100, 100, "{}"],
  },
  {
    table: "member", pkCols: ["conversation_id", "actor_id"],
    cols: ["conversation_id", "actor_id", "read_seq", "last_read_message_id", "last_read_at", "rev", "updated_at", "data_json"],
    sampleParams: ["c1", "a1", 0, null, 100, 1, 100, "{}"],
  },
  {
    table: "message", pkCols: ["conversation_id", "seq"],
    cols: ["conversation_id", "seq", "id", "actor_id", "origin_node_id", "msg_class", "body", "body_ref_only", "body_blob_sha256", "body_bytes", "reply_to_message_id", "visibility", "policy", "created_at", "rev", "data_json"],
    sampleParams: ["c1", 1, "m1", "a1", "n1", "agent", "hi", 0, null, 2, null, "private", "durable", 100, 1, "{}"],
  },
  {
    table: "invocation", pkCols: ["id"],
    cols: ["id", "requester_id", "requester_node_id", "target_actor_id", "target_node_id", "parent_id", "conversation_id", "message_id", "action", "created_at", "rev", "data_json"],
    sampleParams: ["i1", "a1", "n1", "a2", null, null, null, null, "execute", 100, 1, "{}"],
  },
  {
    table: "flight", pkCols: ["id"],
    cols: ["id", "invocation_id", "generation", "requester_id", "target_actor_id", "state", "next_move_owner", "execution_resolution_json", "started_at", "completed_at", "rev", "updated_at", "data_json"],
    sampleParams: ["f1", "i1", 1, "a1", "a2", "running", null, null, null, null, 1, 100, "{}"],
  },
  {
    table: "delivery", pkCols: ["id"],
    cols: ["id", "message_id", "invocation_id", "target_id", "target_node_id", "transport", "status", "lease_owner", "lease_generation", "lease_expires_at", "next_attempt_at", "rev", "updated_at", "data_json"],
    sampleParams: ["d1", null, null, "a2", null, "structured", "queued", null, 0, null, null, 1, 100, "{}"],
  },
  {
    table: "decision", pkCols: ["id"],
    cols: ["id", "kind", "status", "actor_id", "flight_id", "conversation_id", "default_action", "decided_by", "decided_at", "decided_without_operator", "expires_at", "rev", "created_at", "updated_at", "data_json"],
    sampleParams: ["dec1", "permission", "pending", null, null, null, null, null, null, 0, null, 1, 100, 100, "{}"],
  },
  {
    table: "grant", pkCols: ["id"],
    cols: ["id", "kind", "subject_id", "scope", "status", "issued_at", "expires_at", "revoked_at", "rev", "updated_at", "data_json"],
    sampleParams: ["g1", "workload", "a1", "read", "active", 100, null, null, 1, 100, "{}"],
  },
  {
    table: "show", pkCols: ["id"],
    cols: ["id", "conversation_id", "actor_id", "title", "kind", "rev", "created_at", "updated_at", "data_json"],
    sampleParams: ["s1", null, "a1", "Title", "diff", 1, 100, 100, "{}"],
  },
  {
    table: "quota_observation", pkCols: ["id"],
    cols: ["id", "provider_id", "scope", "observed_at", "rev", "data_json"],
    sampleParams: ["q1", "p1", "window", 100, 1, "{}"],
  },
];

export type SpineAuditQueryEntry = {
  name: string;
  sql: string;
  params: readonly (string | number | null)[];
};

export function buildSpineWriterAuditQueries(): SpineAuditQueryEntry[] {
  const entries: SpineAuditQueryEntry[] = [
    { name: "writer.endpoint_gc", sql: SPINE_ENDPOINT_GC_SQL, params: [1000, 500] },
    { name: "writer.receipt_lookup", sql: SPINE_RECEIPT_LOOKUP_SQL, params: ["anon", "node.put", "idem_probe"] },
    { name: "writer.last_insert_rowid", sql: SPINE_LAST_INSERT_ROWID_SQL, params: [] },
    { name: "writer.compact_log_count", sql: SPINE_COMPACT_LOG_COUNT_SQL, params: [10] },
    { name: "writer.compact_log_delete", sql: SPINE_COMPACT_LOG_DELETE_SQL, params: [10] },
    { name: "writer.update_min_retained_seq", sql: SPINE_UPDATE_MIN_RETAINED_SEQ_SQL, params: [10] },
    { name: "writer.log_retention_page", sql: SPINE_LOG_RETENTION_PAGE_SQL, params: [0, SPINE_LOG_RETENTION_DEFAULT_BATCH] },
    { name: "writer.log_retention_delete", sql: SPINE_LOG_RETENTION_DELETE_SQL, params: [0, 250] },
    { name: "writer.journal_sync_read", sql: SPINE_JOURNAL_SYNC_READ_SQL, params: [] },
    { name: "writer.journal_sync_write", sql: SPINE_JOURNAL_SYNC_WRITE_SQL, params: ["{}"] },
    { name: "writer.insert_log_cmd", sql: SPINE_INSERT_LOG_CMD_SQL, params: [100, "node", "n1", 1, "put", "k"] },
    { name: "writer.log_full_key", sql: SPINE_LOG_FULL_KEY_SQL, params: ['["a","node.put","k"]'] },
    // Its update reads a json_each list, so log-keys.test.ts checks that plan.
    { name: "writer.log_key_page", sql: SPINE_LOG_KEY_PAGE_SQL, params: [SPINE_LOG_KEY_MAX_BATCH] },
    { name: "writer.log_key_expire", sql: SPINE_LOG_KEY_EXPIRE_SQL, params: [0, 250] },
    { name: "writer.body_compaction_page", sql: SPINE_BODY_COMPACTION_PAGE_SQL, params: [SPINE_BODY_COMPACTION_START.conversationId, SPINE_BODY_COMPACTION_START.seq, SPINE_BODY_COMPACTION_MAX_BATCH] },
    { name: "writer.body_compaction_update", sql: SPINE_BODY_COMPACTION_UPDATE_SQL, params: ["", 0, "c1", 1] },
    { name: "writer.insert_log_gc", sql: SPINE_INSERT_LOG_GC_SQL, params: [100, "e1", 2] },
    { name: "writer.prune_receipts", sql: SPINE_PRUNE_RECEIPTS_SQL, params: [1000, SPINE_SHADOW_WATERMARK_OP, SPINE_RECEIPT_PRUNE_DEFAULT_BATCH] },
    { name: "writer.request_ledger_read", sql: SPINE_REQUEST_LEDGER_READ_SQL, params: ["b:a1", "deliver", "req_probe"] },
    { name: "writer.request_ledger_write", sql: SPINE_REQUEST_LEDGER_WRITE_SQL, params: ["b:a1", "deliver", "req_probe", "h", "{}", 100] },
    { name: "writer.prune_request_ledger", sql: SPINE_PRUNE_REQUEST_LEDGER_SQL, params: [1000, SPINE_RECEIPT_PRUNE_DEFAULT_BATCH] },
    { name: "writer.changes", sql: SPINE_CHANGES_SQL, params: [] },
    { name: "writer.delivery_retention_page", sql: SPINE_DELIVERY_RETENTION_PAGE_SQL, params: [1000, SPINE_DELIVERY_RETENTION_START.updatedAt, "", SPINE_DELIVERY_RETENTION_DEFAULT_BATCH] },
    { name: "writer.delivery_retention_tombstone", sql: SPINE_DELIVERY_RETENTION_TOMBSTONE_SQL, params: [0, "", 900, "d_probe", 1000] },
    { name: "writer.delivery_retention_delete", sql: SPINE_DELIVERY_RETENTION_DELETE_SQL, params: [0, "", 900, "d_probe"] },
    // Its other statements read a json_each list, so receipt-compaction.test.ts checks their plans.
    { name: "writer.receipt_compaction_page", sql: SPINE_RECEIPT_COMPACTION_PAGE_SQL, params: [SPINE_RECEIPT_COMPACTION_START.createdAt, "", SPINE_RECEIPT_COMPACTION_MAX_BATCH] },
    { name: "writer.insert_receipt", sql: SPINE_INSERT_RECEIPT_SQL, params: ["anon", "node.put", "k", "h", 1, "node", "n1", 1, "{}", 100] },
    { name: "writer.shadow_watermark_write", sql: SPINE_SHADOW_WATERMARK_WRITE_SQL, params: [SPINE_SHADOW_WATERMARK_REQUESTER, SPINE_SHADOW_WATERMARK_OP, "idem_probe", 1, 100] },
    { name: "writer.delete_node", sql: SPINE_DELETE_NODE_SQL, params: ["n1"] },
    { name: "writer.delete_actor", sql: SPINE_DELETE_ACTOR_SQL, params: ["a1"] },
    { name: "writer.delete_endpoint", sql: SPINE_DELETE_ENDPOINT_SQL, params: ["e1"] },
    { name: "writer.delete_member", sql: SPINE_DELETE_MEMBER_SQL, params: ["c1", "a1"] },
    { name: "writer.delete_ref", sql: DELETE_REF, params: ["i1"] },
    { name: "writer.insert_ref", sql: INSERT_REF, params: ["i1", "message:m1", ...Array(9).fill(null)] },
    { name: "writer.message_existing", sql: SPINE_MESSAGE_EXISTING_SQL, params: ["msg_probe"] },
    { name: "writer.conversation_head", sql: SPINE_CONVERSATION_HEAD_SQL, params: ["conv_probe"] },
    { name: "writer.conversation_existing", sql: SPINE_CONVERSATION_EXISTING_SQL, params: ["conv_probe"] },
    { name: "writer.update_conv_new_msg", sql: SPINE_UPDATE_CONVERSATION_NEW_MSG_SQL, params: ["c1", 1, "m1", 100, "hi", 100] },
    { name: "writer.update_conv_preview", sql: SPINE_UPDATE_CONVERSATION_PREVIEW_SQL, params: ["c1", "hi", 100, 100] },
    { name: "writer.flight_gen", sql: SPINE_FLIGHT_GEN_SQL, params: ["flt_probe"] },
    { name: "writer.next_flight_gen", sql: SPINE_NEXT_FLIGHT_GEN_SQL, params: ["inv_probe"] },
    { name: "writer.delivery_claim_lookup", sql: SPINE_DELIVERY_CLAIM_LOOKUP_SQL, params: ["del_probe"] },
    { name: "writer.delivery_settle_lookup", sql: SPINE_DELIVERY_SETTLE_LOOKUP_SQL, params: ["del_probe"] },
    { name: "writer.rev_member", sql: SPINE_REV_MEMBER_SQL, params: ["conv_probe", "actor_probe"] },
    { name: "writer.rev_log", sql: SPINE_REV_LOG_SQL, params: ["node", "node_probe"] },
  ];
  for (const coll of SPINE_V1_COLLECTIONS) {
    if (coll !== "member") {
      entries.push({ name: `writer.rev.${coll}`, sql: spineRevByIdSql(coll), params: ["id_probe"] });
    }
  }
  for (const spec of SPINE_UPSERT_TABLE_SCHEMAS) {
    entries.push({
      name: `writer.upsert.${spec.table}`,
      sql: cachedUpsertSql(spec.table, spec.pkCols, spec.cols),
      params: spec.sampleParams,
    });
  }
  return entries;
}

type ReceiptRow = {
  payload_hash: string;
  seq: number;
  coll: SpineCollection;
  record_id: string;
  rev: number;
  result_json: string | null;
};

type PrePreparedMessage = {
  bodyBlobSha256: string | null;
  bodyBytes: number;
  previewText: string;
  storedRecord: SpineMessageRecord;
  createdBlobSha256: string | null;
};

export type SpineHeadListener = (seq: number) => void;
export type SpineEndpointGcResult = { deleted: number; deletedIds: string[]; seq: number | null };
export type SpineLogCompactResult = { deleted: number; minRetainedSeq: number };
export type SpineLogRetentionOptions = {
  /** Log rows written at or after this epoch-ms time are kept. */
  cutoff: number;
  /** Most log rows this slice examines (1..SPINE_LOG_RETENTION_MAX_BATCH). */
  limit?: number;
};
export type SpineLogRetentionResult = {
  /** Log rows the slice looked at; each is behind the new min_retained_seq. */
  examined: number;
  deleted: number;
  minRetainedSeq: number;
  /** True when the slice stopped at its row limit, so older rows may remain. */
  hasMore: boolean;
};
export type SpineDeliveryRetentionOptions = {
  /** Terminal deliveries last updated before this epoch-ms time are aged. */
  cutoff: number;
  /** Wall-clock time for the tombstones and the cycle wait. Defaults to Date.now(). */
  now?: number;
  /** Most aged deliveries this step reads (1..SPINE_DELIVERY_RETENTION_MAX_BATCH). */
  limit?: number;
};
export type SpineDeliveryRetentionResult = {
  /** Aged deliveries the step read; the caller's slice budget. */
  examined: number;
  deleted: number;
  /** True when the walk passed the youngest aged delivery. */
  cycleComplete: boolean;
};
export type SpineReceiptPruneOptions = {
  /** Wall-clock time to measure age from. Defaults to Date.now(). */
  now?: number;
  /**
   * Receipts younger than this are always kept. Defaults to SPINE_RECEIPT_RETENTION_DEFAULT_MS.
   * Broker request receipts keep at least SPINE_REQUEST_LEDGER_RETENTION_MS.
   */
  retentionMs?: number;
  /** Most receipts to delete in this one transaction (1..SPINE_RECEIPT_PRUNE_MAX_BATCH). */
  limit?: number;
};
export type SpineReceiptPruneResult = {
  deleted: number;
  /** Command receipts with created_at strictly below this were eligible. */
  cutoff: number;
  /** True when the batch was full, so more expired receipts may remain. */
  hasMore: boolean;
};
export type SpineReclaimSpaceResult = {
  pageSize: number;
  pagesBefore: number;
  pagesAfter: number;
  freePagesBefore: number;
  bytesReclaimed: number;
};

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

const VALID_COMMAND_OPS = new Set<SpineCommand["op"]>([
  "node.put", "node.del", "actor.put", "actor.del", "endpoint.put", "endpoint.del",
  "conversation.put", "member.put", "member.del", "message.post", "invocation.create",
  "flight.put", "delivery.put", "delivery.claim", "delivery.settle",
  "decision.put", "grant.put", "show.put", "quota.record",
]);

/**
 * The command the domain write applies, with its times in milliseconds: the
 * record's timestamp fields, a claim's `now` and lease, and a settle's next
 * attempt. The payload hash and the receipt are computed from the command as
 * sent, so a retry of a pre-normalization command still matches its receipt;
 * only the stored rows (and the result the receipt replays) carry the
 * normalized times. Millisecond input comes back as the same object, so a
 * verbatim echo is still recognized.
 */
function withDomainTimestampsMs(cmd: SpineCommand): SpineCommand {
  if ("record" in cmd) {
    const record = withWriteTimestampsMs(cmd.record);
    return record === cmd.record ? cmd : { ...cmd, record } as SpineCommand;
  }
  if (cmd.op === "delivery.claim") {
    return { ...cmd, now: writeTimestampMs(cmd.now), leaseExpiresAt: writeTimestampMs(cmd.leaseExpiresAt) };
  }
  if (cmd.op === "delivery.settle") return { ...cmd, nextAttemptAt: writeTimestampMs(cmd.nextAttemptAt) };
  return cmd;
}

const upsertSqlCache = new Map<string, string>();

function cachedUpsertSql(table: string, pkCols: readonly string[], cols: readonly string[]): string {
  const key = `${table}:${pkCols.join(",")}:${cols.join(",")}`;
  let sql = upsertSqlCache.get(key);
  if (!sql) {
    const pkSet = new Set(pkCols);
    const placeholders = cols.map((_, idx) => `?${idx + 1}`).join(", ");
    const updates = cols.filter((c) => !pkSet.has(c)).map((c) => `${c} = excluded.${c}`).join(", ");
    sql = `INSERT INTO ${table} (${cols.join(", ")}) VALUES (${placeholders}) ON CONFLICT(${pkCols.join(", ")}) DO UPDATE SET ${updates}`;
    upsertSqlCache.set(key, sql);
  }
  return sql;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function assertNonEmptyString(value: unknown, field: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new SpineError(400, "invalid_command", `${field} must be a non-empty string.`);
  }
}

function assertFiniteNumber(value: unknown, field: string): void {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new SpineError(400, "invalid_command", `${field} must be a finite number.`);
  }
}

function assertOptionalString(value: unknown, field: string): void {
  if (value !== undefined && typeof value !== "string") {
    throw new SpineError(400, "invalid_command", `${field} must be a string.`);
  }
}

function assertOptionalNullableString(value: unknown, field: string): void {
  if (value !== undefined && value !== null && typeof value !== "string") {
    throw new SpineError(400, "invalid_command", `${field} must be a string or null.`);
  }
}

function assertOptionalFiniteNumber(value: unknown, field: string): void {
  if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) {
    throw new SpineError(400, "invalid_command", `${field} must be a finite number.`);
  }
}

function assertOptionalNullableFiniteNumber(value: unknown, field: string): void {
  if (value !== undefined && value !== null && (typeof value !== "number" || !Number.isFinite(value))) {
    throw new SpineError(400, "invalid_command", `${field} must be a finite number or null.`);
  }
}

function assertOptionalBoolean(value: unknown, field: string): void {
  if (value !== undefined && typeof value !== "boolean") {
    throw new SpineError(400, "invalid_command", `${field} must be a boolean.`);
  }
}

function assertOptionalStringArray(value: unknown, field: string): void {
  if (value !== undefined && (!Array.isArray(value) || !value.every((v) => typeof v === "string"))) {
    throw new SpineError(400, "invalid_command", `${field} must be an array of strings.`);
  }
}

function assertOptionalPlainObject(value: unknown, field: string): void {
  if (value !== undefined && !isPlainObject(value)) {
    throw new SpineError(400, "invalid_command", `${field} must be a plain object.`);
  }
}

function assertOptionalNullablePlainObject(value: unknown, field: string): void {
  if (value !== undefined && value !== null && !isPlainObject(value)) {
    throw new SpineError(400, "invalid_command", `${field} must be a plain object or null.`);
  }
}

function canonicalPayloadJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalPayloadJson(item))).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalPayloadJson(obj[k])}`).join(",")}}`;
}

/**
 * The receipt form of a committed result. NULL when the result is the
 * command's own record; a `$patch` of the top-level fields that differ when
 * the writer added or changed some; the whole record only when the writer
 * dropped a field the command sent, or the command carries no record.
 */
export function encodeSpineReceiptResult(cmd: SpineCommand, committed: SpineRecordObject | null): string | null {
  if (!committed) return null;
  if (!("record" in cmd)) return JSON.stringify(committed);
  const sent = cmd.record as Record<string, unknown>;
  if ((committed as unknown) === sent) return null;
  const result = committed as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  let changed = false;
  for (const key of Object.keys(result)) {
    const value = result[key];
    if (value === sent[key]) continue;
    if (value === undefined) return JSON.stringify(committed);
    if (sent[key] !== undefined && JSON.stringify(value) === JSON.stringify(sent[key])) continue;
    patch[key] = value;
    changed = true;
  }
  for (const key of Object.keys(sent)) {
    if (sent[key] !== undefined && !(key in result)) return JSON.stringify(committed);
  }
  return changed ? JSON.stringify({ [SPINE_RECEIPT_PATCH_KEY]: patch }) : null;
}

/** The result a receipt replays, for a command whose payload hash matched it. */
export function decodeSpineReceiptResult(cmd: SpineCommand, resultJson: string | null): SpineRecordObject | null {
  const sent = "record" in cmd && commandMeta(cmd).logOp === "put"
    ? JSON.parse(JSON.stringify(cmd.record)) as Record<string, unknown>
    : null;
  if (resultJson === null) return sent as SpineRecordObject | null;
  const stored = JSON.parse(resultJson) as unknown;
  if (sent && isPlainObject(stored) && Object.keys(stored).length === 1 && isPlainObject(stored[SPINE_RECEIPT_PATCH_KEY])) {
    return { ...sent, ...stored[SPINE_RECEIPT_PATCH_KEY] } as SpineRecordObject;
  }
  return stored as SpineRecordObject;
}

function computeCommandPayloadHash(cmd: SpineCommand): string {
  // Keep requestId inside the semantic hash so changing requestId on the same (requesterId, op, idem) triggers 409 conflict.
  const { idem: _i, requesterId: _r, ts: _t, ...semantic } = cmd as Record<string, unknown>;
  return createHash("sha256").update(canonicalPayloadJson(semantic), "utf8").digest("hex");
}

function commandMeta(cmd: SpineCommand): { coll: SpineCollection; id: string; logOp: SpineLogOp } {
  switch (cmd.op) {
    case "node.put": return { coll: "node", id: cmd.record.id, logOp: "put" };
    case "node.del": return { coll: "node", id: cmd.id, logOp: "del" };
    case "actor.put": return { coll: "actor", id: cmd.record.id, logOp: "put" };
    case "actor.del": return { coll: "actor", id: cmd.id, logOp: "del" };
    case "endpoint.put": return { coll: "endpoint", id: cmd.record.id, logOp: "put" };
    case "endpoint.del": return { coll: "endpoint", id: cmd.id, logOp: "del" };
    case "conversation.put": return { coll: "conversation", id: cmd.record.id, logOp: "put" };
    case "member.put": return { coll: "member", id: memberCompositeId(cmd.record.conversationId, cmd.record.actorId), logOp: "put" };
    case "member.del": return { coll: "member", id: memberCompositeId(cmd.conversationId, cmd.actorId), logOp: "del" };
    case "message.post": return { coll: "message", id: cmd.record.id, logOp: "put" };
    case "invocation.create": return { coll: "invocation", id: cmd.record.id, logOp: "put" };
    case "flight.put": return { coll: "flight", id: cmd.record.id, logOp: "put" };
    case "delivery.put": return { coll: "delivery", id: cmd.record.id, logOp: "put" };
    case "delivery.claim": return { coll: "delivery", id: cmd.id, logOp: "put" };
    case "delivery.settle": return { coll: "delivery", id: cmd.id, logOp: "put" };
    case "decision.put": return { coll: "decision", id: cmd.record.id, logOp: "put" };
    case "grant.put": return { coll: "grant", id: cmd.record.id, logOp: "put" };
    case "show.put": return { coll: "show", id: cmd.record.id, logOp: "put" };
    case "quota.record": return { coll: "quota_observation", id: cmd.record.id, logOp: "put" };
  }
}

export function validateSpineCommand(cmd: unknown): asserts cmd is SpineCommand {
  if (!isPlainObject(cmd)) {
    throw new SpineError(400, "invalid_command", "Command payload must be a JSON object.");
  }
  const op = cmd.op;
  if (typeof op !== "string" || !VALID_COMMAND_OPS.has(op as SpineCommand["op"])) {
    throw new SpineError(400, "invalid_command", `Unsupported command op "${String(op)}".`);
  }
  assertNonEmptyString(cmd.idem, "idem");
  if (cmd.requesterId !== undefined) {
    assertNonEmptyString(cmd.requesterId, "requesterId");
  }
  if (cmd.requestId !== undefined) {
    assertNonEmptyString(cmd.requestId, "requestId");
  }
  if (cmd.ts !== undefined) {
    assertFiniteNumber(cmd.ts, "ts");
  }
  if ("allowExistingId" in cmd && cmd.allowExistingId !== undefined && typeof cmd.allowExistingId !== "boolean") {
    throw new SpineError(400, "invalid_command", "allowExistingId must be a boolean.");
  }

  const requireRecord = (): Record<string, unknown> => {
    if (!isPlainObject(cmd.record)) {
      throw new SpineError(400, "invalid_command", `Command ${op} requires a record object.`);
    }
    return cmd.record;
  };

  switch (op as SpineCommand["op"]) {
    case "node.put": {
      const r = requireRecord();
      assertNonEmptyString(r.id, "record.id");
      assertNonEmptyString(r.meshId, "record.meshId");
      assertNonEmptyString(r.name, "record.name");
      assertNonEmptyString(r.advertiseScope, "record.advertiseScope");
      assertOptionalString(r.hostName, "record.hostName");
      assertOptionalString(r.brokerUrl, "record.brokerUrl");
      assertOptionalString(r.webUrl, "record.webUrl");
      assertOptionalString(r.publicKey, "record.publicKey");
      assertOptionalString(r.trustTier, "record.trustTier");
      assertOptionalFiniteNumber(r.updatedAt, "record.updatedAt");
      break;
    }
    case "node.del":
    case "actor.del":
    case "endpoint.del":
      assertNonEmptyString(cmd.id, "id");
      break;
    case "actor.put": {
      const r = requireRecord();
      assertNonEmptyString(r.id, "record.id");
      assertNonEmptyString(r.kind, "record.kind");
      assertNonEmptyString(r.displayName, "record.displayName");
      assertOptionalString(r.handle, "record.handle");
      assertOptionalString(r.agentClass, "record.agentClass");
      assertOptionalString(r.authorityNodeId, "record.authorityNodeId");
      assertOptionalString(r.ownerId, "record.ownerId");
      assertOptionalString(r.homeNodeId, "record.homeNodeId");
      assertOptionalFiniteNumber(r.createdAt, "record.createdAt");
      assertOptionalFiniteNumber(r.updatedAt, "record.updatedAt");
      break;
    }
    case "endpoint.put": {
      const r = requireRecord();
      assertNonEmptyString(r.id, "record.id");
      assertNonEmptyString(r.actorId, "record.actorId");
      assertNonEmptyString(r.nodeId, "record.nodeId");
      assertNonEmptyString(r.transport, "record.transport");
      assertNonEmptyString(r.state, "record.state");
      assertOptionalNullableFiniteNumber(r.leaseUntil, "record.leaseUntil");
      assertOptionalStringArray(r.capabilities, "record.capabilities");
      assertOptionalFiniteNumber(r.updatedAt, "record.updatedAt");
      break;
    }
    case "conversation.put": {
      const r = requireRecord();
      assertNonEmptyString(r.id, "record.id");
      assertNonEmptyString(r.kind, "record.kind");
      assertNonEmptyString(r.title, "record.title");
      assertNonEmptyString(r.visibility, "record.visibility");
      assertNonEmptyString(r.shareMode, "record.shareMode");
      assertNonEmptyString(r.authorityNodeId, "record.authorityNodeId");
      assertOptionalStringArray(r.participantIds, "record.participantIds");
      assertOptionalFiniteNumber(r.lastSeq, "record.lastSeq");
      assertOptionalNullableString(r.lastMessageId, "record.lastMessageId");
      assertOptionalFiniteNumber(r.lastMessageAt, "record.lastMessageAt");
      assertOptionalFiniteNumber(r.messageCount, "record.messageCount");
      assertOptionalNullableString(r.previewText, "record.previewText");
      assertOptionalFiniteNumber(r.createdAt, "record.createdAt");
      assertOptionalFiniteNumber(r.updatedAt, "record.updatedAt");
      break;
    }
    case "member.put": {
      const r = requireRecord();
      assertNonEmptyString(r.conversationId, "record.conversationId");
      assertNonEmptyString(r.actorId, "record.actorId");
      assertFiniteNumber(r.readSeq, "record.readSeq");
      assertFiniteNumber(r.lastReadAt, "record.lastReadAt");
      assertOptionalNullableString(r.lastReadMessageId, "record.lastReadMessageId");
      assertOptionalFiniteNumber(r.updatedAt, "record.updatedAt");
      break;
    }
    case "member.del":
      assertNonEmptyString(cmd.conversationId, "conversationId");
      assertNonEmptyString(cmd.actorId, "actorId");
      break;
    case "message.post": {
      const r = requireRecord();
      assertNonEmptyString(r.id, "record.id");
      assertNonEmptyString(r.conversationId, "record.conversationId");
      assertNonEmptyString(r.actorId, "record.actorId");
      assertNonEmptyString(r.originNodeId, "record.originNodeId");
      assertNonEmptyString(r.class, "record.class");
      assertNonEmptyString(r.visibility, "record.visibility");
      assertNonEmptyString(r.policy, "record.policy");
      assertFiniteNumber(r.createdAt, "record.createdAt");
      assertOptionalString(r.replyToMessageId, "record.replyToMessageId");
      assertOptionalFiniteNumber(r.seq, "record.seq");
      assertOptionalFiniteNumber(r.bodyBytes, "record.bodyBytes");
      if (typeof r.body === "string") {
        if (r.bodyRef !== undefined) {
          throw new SpineError(400, "invalid_command", "message.post with string body must not include bodyRef.");
        }
      } else if (r.body === null) {
        if (!isPlainObject(r.bodyRef) || r.bodyRef.refOnly !== true) {
          throw new SpineError(400, "invalid_command", "message.post with body=null requires bodyRef with refOnly: true.");
        }
        const sha = r.bodyRef.sha256;
        const bytes = r.bodyRef.bytes;
        if (typeof sha !== "string" || !SHA256_HEX_RE.test(sha) || typeof bytes !== "number" || !Number.isInteger(bytes) || bytes < 0) {
          throw new SpineError(400, "invalid_command", "bodyRef requires a 64-char lowercase hex sha256 and non-negative integer bytes.");
        }
      } else {
        throw new SpineError(400, "invalid_command", "record.body must be a string or null with valid bodyRef.");
      }
      break;
    }
    case "invocation.create": {
      const r = requireRecord();
      assertNonEmptyString(r.id, "record.id");
      assertNonEmptyString(r.requesterId, "record.requesterId");
      assertNonEmptyString(r.requesterNodeId, "record.requesterNodeId");
      assertNonEmptyString(r.targetActorId, "record.targetActorId");
      assertNonEmptyString(r.action, "record.action");
      if (typeof r.task !== "string") throw new SpineError(400, "invalid_command", "record.task must be a string.");
      assertFiniteNumber(r.createdAt, "record.createdAt");
      assertOptionalString(r.targetNodeId, "record.targetNodeId");
      assertOptionalString(r.parentId, "record.parentId");
      assertOptionalString(r.conversationId, "record.conversationId");
      assertOptionalString(r.messageId, "record.messageId");
      break;
    }
    case "flight.put": {
      const r = requireRecord();
      assertNonEmptyString(r.id, "record.id");
      assertNonEmptyString(r.invocationId, "record.invocationId");
      assertNonEmptyString(r.requesterId, "record.requesterId");
      assertNonEmptyString(r.targetActorId, "record.targetActorId");
      assertNonEmptyString(r.state, "record.state");
      assertOptionalFiniteNumber(r.generation, "record.generation");
      assertOptionalNullableString(r.nextMoveOwner, "record.nextMoveOwner");
      assertOptionalNullablePlainObject(r.executionResolution, "record.executionResolution");
      assertOptionalFiniteNumber(r.startedAt, "record.startedAt");
      assertOptionalFiniteNumber(r.completedAt, "record.completedAt");
      assertOptionalFiniteNumber(r.updatedAt, "record.updatedAt");
      break;
    }
    case "delivery.put": {
      const r = requireRecord();
      assertNonEmptyString(r.id, "record.id");
      assertNonEmptyString(r.targetId, "record.targetId");
      assertNonEmptyString(r.transport, "record.transport");
      assertNonEmptyString(r.status, "record.status");
      assertOptionalString(r.messageId, "record.messageId");
      assertOptionalString(r.invocationId, "record.invocationId");
      assertOptionalString(r.targetNodeId, "record.targetNodeId");
      assertOptionalNullableString(r.leaseOwner, "record.leaseOwner");
      assertOptionalFiniteNumber(r.leaseGeneration, "record.leaseGeneration");
      assertOptionalNullableFiniteNumber(r.leaseExpiresAt, "record.leaseExpiresAt");
      assertOptionalNullableFiniteNumber(r.nextAttemptAt, "record.nextAttemptAt");
      assertOptionalFiniteNumber(r.updatedAt, "record.updatedAt");
      assertOptionalPlainObject(r.metadata, "record.metadata");
      break;
    }
    case "delivery.claim":
      assertNonEmptyString(cmd.id, "id");
      assertNonEmptyString(cmd.leaseOwner, "leaseOwner");
      assertFiniteNumber(cmd.leaseExpiresAt, "leaseExpiresAt");
      assertOptionalFiniteNumber(cmd.now, "now");
      break;
    case "delivery.settle":
      assertNonEmptyString(cmd.id, "id");
      assertNonEmptyString(cmd.status, "status");
      if (typeof cmd.expectedGeneration !== "number" || !Number.isInteger(cmd.expectedGeneration) || cmd.expectedGeneration < 0) {
        throw new SpineError(400, "invalid_command", "delivery.settle requires non-negative integer expectedGeneration.");
      }
      if (cmd.leaseOwner !== undefined) assertNonEmptyString(cmd.leaseOwner, "leaseOwner");
      assertOptionalNullableFiniteNumber(cmd.nextAttemptAt, "nextAttemptAt");
      assertOptionalPlainObject(cmd.metadata, "metadata");
      break;
    case "decision.put": {
      const r = requireRecord();
      assertNonEmptyString(r.id, "record.id");
      assertNonEmptyString(r.kind, "record.kind");
      assertNonEmptyString(r.status, "record.status");
      assertOptionalString(r.actorId, "record.actorId");
      assertOptionalString(r.flightId, "record.flightId");
      assertOptionalString(r.conversationId, "record.conversationId");
      assertOptionalString(r.defaultAction, "record.defaultAction");
      assertOptionalString(r.decidedBy, "record.decidedBy");
      assertOptionalFiniteNumber(r.decidedAt, "record.decidedAt");
      assertOptionalBoolean(r.decidedWithoutOperator, "record.decidedWithoutOperator");
      assertOptionalFiniteNumber(r.expiresAt, "record.expiresAt");
      assertOptionalFiniteNumber(r.createdAt, "record.createdAt");
      assertOptionalFiniteNumber(r.updatedAt, "record.updatedAt");
      break;
    }
    case "grant.put": {
      const r = requireRecord();
      assertNonEmptyString(r.id, "record.id");
      assertNonEmptyString(r.kind, "record.kind");
      assertNonEmptyString(r.subjectId, "record.subjectId");
      assertNonEmptyString(r.scope, "record.scope");
      assertNonEmptyString(r.status, "record.status");
      assertFiniteNumber(r.issuedAt, "record.issuedAt");
      assertOptionalNullableFiniteNumber(r.expiresAt, "record.expiresAt");
      assertOptionalNullableFiniteNumber(r.revokedAt, "record.revokedAt");
      assertOptionalFiniteNumber(r.updatedAt, "record.updatedAt");
      break;
    }
    case "show.put": {
      const r = requireRecord();
      assertNonEmptyString(r.id, "record.id");
      assertNonEmptyString(r.actorId, "record.actorId");
      assertNonEmptyString(r.title, "record.title");
      assertNonEmptyString(r.kind, "record.kind");
      assertOptionalString(r.conversationId, "record.conversationId");
      assertOptionalFiniteNumber(r.createdAt, "record.createdAt");
      assertOptionalFiniteNumber(r.updatedAt, "record.updatedAt");
      break;
    }
    case "quota.record": {
      const r = requireRecord();
      assertNonEmptyString(r.id, "record.id");
      assertNonEmptyString(r.providerId, "record.providerId");
      assertNonEmptyString(r.scope, "record.scope");
      assertFiniteNumber(r.observedAt, "record.observedAt");
      break;
    }
  }
}

/** Cover work reads without advancing the cutover phase. Seed the count
 * once under the same lock as its triggers, never on the request path. */
function initializeWorkReadIndexes(db: ControlPlaneSqliteDatabase) {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(`
      CREATE INDEX IF NOT EXISTS work_parent_lookup ON work(json_extract(data_json,'$.parentId'),updated_at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS work_acceptance_lookup ON work(json_extract(data_json,'$.acceptanceState'),updated_at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS work_created_lookup ON work(json_extract(data_json,'$.createdAt'),id);
      CREATE INDEX IF NOT EXISTS work_finished_lookup ON work(updated_at DESC,id DESC)
        WHERE status IN ('done','cancelled');
    `);
    for (const field of ["createdById", "ownerId", "nextMoveOwnerId", "requestedById", "waitingOn.targetId"]) {
      db.exec(`CREATE INDEX IF NOT EXISTS work_open_${field.replace(".", "_")} ON work(json_extract(data_json,'$.${field}'))
        WHERE status NOT IN ('done','cancelled')`);
    }
    const columns = db.query<{ name: string }>("PRAGMA table_info(store_meta)").all();
    if (!columns.some(column => column.name === "work_count")) {
      db.exec(`ALTER TABLE store_meta ADD COLUMN work_count INTEGER NOT NULL DEFAULT 0;
        UPDATE store_meta SET work_count = (SELECT COUNT(*) FROM work) WHERE singleton = 1;`);
    }
    // Coordination totals count asks with no work item. The seed and the
    // triggers land together, so the count never misses a write between them.
    if (!columns.some(column => column.name === "unlinked_invocation_count")) {
      db.exec(`ALTER TABLE store_meta ADD COLUMN unlinked_invocation_count INTEGER NOT NULL DEFAULT 0;
        UPDATE store_meta SET unlinked_invocation_count = (SELECT COUNT(*) FROM invocation WHERE work_id IS NULL)
          WHERE singleton = 1;`);
    }
    db.exec(`CREATE TRIGGER IF NOT EXISTS invocation_unlinked_insert AFTER INSERT ON invocation
        WHEN NEW.work_id IS NULL BEGIN
        UPDATE store_meta SET unlinked_invocation_count = unlinked_invocation_count + 1 WHERE singleton = 1;
      END;
      CREATE TRIGGER IF NOT EXISTS invocation_unlinked_delete AFTER DELETE ON invocation
        WHEN OLD.work_id IS NULL BEGIN
        UPDATE store_meta SET unlinked_invocation_count = unlinked_invocation_count - 1 WHERE singleton = 1;
      END;
      CREATE TRIGGER IF NOT EXISTS invocation_unlinked_update AFTER UPDATE ON invocation
        WHEN (OLD.work_id IS NULL) <> (NEW.work_id IS NULL) BEGIN
        UPDATE store_meta SET unlinked_invocation_count = unlinked_invocation_count
          + CASE WHEN NEW.work_id IS NULL THEN 1 ELSE -1 END WHERE singleton = 1;
      END;`);
    db.exec(`CREATE TRIGGER IF NOT EXISTS work_count_insert AFTER INSERT ON work BEGIN
        UPDATE store_meta SET work_count = work_count + 1 WHERE singleton = 1;
      END;
      CREATE TRIGGER IF NOT EXISTS work_count_delete AFTER DELETE ON work BEGIN
        UPDATE store_meta SET work_count = work_count - 1 WHERE singleton = 1;
      END;`);
    // Coordination totals count peers' mirrored work by group. Same rule: the seed lands with the triggers.
    const live = (row: string) => `${row}.coll = 'work' AND ${row}.deleted = 0`;
    const group = spineMirrorWorkGroupSql;
    const add = `INSERT INTO peer_mirror_work_count VALUES (NEW.origin_node_id, ${group("NEW")}, 1)
          ON CONFLICT(origin_node_id, work_group) DO UPDATE SET n = n + 1;`;
    const drop = `UPDATE peer_mirror_work_count SET n = n - 1
          WHERE origin_node_id = OLD.origin_node_id AND work_group = ${group("OLD")};`;
    if (!db.query("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'peer_mirror_work_count'").get()) {
      db.exec(`CREATE TABLE peer_mirror_work_count (
          origin_node_id TEXT NOT NULL, work_group TEXT NOT NULL, n INTEGER NOT NULL, PRIMARY KEY (origin_node_id, work_group)
        ) WITHOUT ROWID;
        INSERT INTO peer_mirror_work_count
          SELECT m.origin_node_id, ${group("m")}, COUNT(*) FROM peer_mirror m WHERE ${live("m")} GROUP BY 1, 2;`);
    }
    db.exec(`CREATE TRIGGER IF NOT EXISTS mirror_work_count_insert AFTER INSERT ON peer_mirror WHEN ${live("NEW")} BEGIN
          ${add}
      END;
      CREATE TRIGGER IF NOT EXISTS mirror_work_count_delete AFTER DELETE ON peer_mirror WHEN ${live("OLD")} BEGIN
          ${drop}
      END;
      CREATE TRIGGER IF NOT EXISTS mirror_work_count_leave AFTER UPDATE ON peer_mirror WHEN ${live("OLD")} BEGIN
          ${drop}
      END;
      CREATE TRIGGER IF NOT EXISTS mirror_work_count_enter AFTER UPDATE ON peer_mirror WHEN ${live("NEW")} BEGIN
          ${add}
      END;
      COMMIT;`);
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function makePreview(body: string): string {
  const collapsed = body.replace(/\s+/g, " ").trim();
  return collapsed.length <= SPINE_DEFAULT_PREVIEW_CHARS ? collapsed : collapsed.slice(0, SPINE_DEFAULT_PREVIEW_CHARS);
}

/** Health of Spine commits. `failing` clears on the next commit that changes the store. */
export type SpineWriteStatus =
  | { state: "ok" }
  | { state: "failing"; since: number; lastFailedAt: number; failures: number; code: string | null; error: string };

// Primary SQLite result codes for a store that cannot take writes: READONLY,
// IOERR, CORRUPT, FULL, CANTOPEN, NOTADB. A refused command, a constraint or
// lock contention says nothing about the store.
const STORAGE_WRITE_FAILURE_RESULTS = new Set([8, 10, 11, 13, 14, 26]);

function isStorageWriteFailure(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  // Bun reports the SQLite result as `errno`, Node as `errcode`; the low byte is the primary code.
  const { errno, errcode } = error as { errno?: unknown; errcode?: unknown };
  const result = typeof errcode === "number" ? errcode : errno;
  return typeof result === "number" && result > 0 && STORAGE_WRITE_FAILURE_RESULTS.has(result & 0xff);
}

/**
 * Single serialized synchronous SQLite writer for the Spine Hard Kernel.
 * Every write runs inside BEGIN IMMEDIATE ... COMMIT with zero async, network, or subprocess I/O.
 */
export class SpineWriter {
  readonly db: ControlPlaneSqliteDatabase;
  readonly blobs: SpineBlobStore;
  readonly dbPath: string;
  readonly inlineBodyLimitBytes: number;
  private readonly storeId: string;
  private readonly storeEpoch: number;
  private readonly listeners = new Set<SpineHeadListener>();
  private readonly conversationListeners = new Set<(ids: ReadonlySet<string>) => void>();
  /** Resume cursor of the delivery retention walk; `after` is null at the start of a walk. */
  private deliveryRetentionCursor: { after: { updatedAt: number; id: string } | null; restartAt: number } = { after: null, restartAt: 0 };
  private receiptCompactionCursor: { after: SpineReceiptCompactionCursor | null; restartAt: number } = { after: null, restartAt: 0 };
  private bodyCompactionCursor: { after: SpineBodyCompactionCursor | null; restartAt: number } = { after: null, restartAt: 0 };
  private writeFailure: Extract<SpineWriteStatus, { state: "failing" }> | null = null;
  private closed = false;
  private readonly flightListeners = new Set<(invocationId: string) => void>();

  /** A new generation can replace an older id. Notify by invocation. */
  subscribeFlightChanges(listener: (invocationId: string) => void) {
    this.flightListeners.add(listener);
    return () => { this.flightListeners.delete(listener); };
  }

  constructor(options: SpineOpenOptions) {
    this.inlineBodyLimitBytes = options.inlineBodyLimitBytes ?? SPINE_INLINE_BODY_LIMIT_BYTES;
    const rawBlobsDir = options.blobsDir ?? (options.dbPath === ":memory:" ? null : join(dirname(options.dbPath), "blobs"));
    const safePaths = assertSafeSpineStoragePaths(options.dbPath, rawBlobsDir);
    this.dbPath = safePaths.dbPath;
    this.blobs = new SpineBlobStore(safePaths.blobsDir);
    // Preflight existing on-disk stores read-only BEFORE opening writable so a
    // newer WAL-mode store is never checkpointed or mutated on refusal.
    if (safePaths.dbPath !== ":memory:" && existsSync(safePaths.dbPath)) {
      const walExists = existsSync(`${safePaths.dbPath}-wal`);
      const shmPath = `${safePaths.dbPath}-shm`;
      const shmExistedBefore = existsSync(shmPath);
      // A checkpointed WAL-mode DB copied without -wal/-shm sidecars requires
      // `immutable=1` for read-only open; an active -wal sidecar is read directly.
      const roTarget = walExists
        ? safePaths.dbPath
        : `file:${safePaths.dbPath.replaceAll("%", "%25").replaceAll("?", "%3F").replaceAll("#", "%23")}?mode=ro&immutable=1`;
      const ro = openRuntimeSqliteDatabase(roTarget, { readonly: true });
      try {
        preflightSpineSchemaVersion(ro);
      } catch (error) {
        try { ro.close?.(); } catch {}
        if (!shmExistedBefore && existsSync(shmPath)) {
          try { rmSync(shmPath, { force: true }); } catch {}
        }
        throw error;
      }
      try { ro.close?.(); } catch {}
    }
    const db = openRuntimeSqliteDatabase(safePaths.dbPath, { create: true });
    let head: SpineHead;
    try {
      preflightSpineSchemaVersion(db);
      applySpineWriterPragmas(db, options.synchronous ?? "NORMAL");
      head = initializeSpineSchema(db, { nodeId: options.nodeId });
      initializeWorkReadIndexes(db);
    } catch (error) {
      try { db.close?.(); } catch {}
      throw error;
    }
    optimizeSqliteStatistics(db, "open");
    this.db = db;
    this.storeId = head.storeId;
    this.storeEpoch = head.storeEpoch;
  }

  head(): SpineHead {
    return readSpineHead(this.db);
  }

  /** Whether commits land. Reads memory only, so health can ask on every probe. */
  writeStatus(): SpineWriteStatus {
    return this.writeFailure ? { ...this.writeFailure } : { state: "ok" };
  }

  getJournalSyncJson(): string | null {
    if (this.closed) throw new Error("SpineWriter is closed.");
    const row = this.db.query<{ journal_sync_json: string | null }>(SPINE_JOURNAL_SYNC_READ_SQL).get();
    return row?.journal_sync_json ?? null;
  }

  setJournalSyncJson(json: string | null): void {
    if (this.closed) throw new Error("SpineWriter is closed.");
    this.inImmediateTx(() => {
      this.writeJournalSyncJsonInTx(json);
    });
  }

  private writeJournalSyncJsonInTx(nextJson: string | null): void {
    if (nextJson !== null) {
      const currentRaw = this.db.query<{ journal_sync_json: string | null }>(SPINE_JOURNAL_SYNC_READ_SQL).get()?.journal_sync_json ?? null;
      if (currentRaw) {
        try {
          const cur = JSON.parse(currentRaw) as { byteOffset?: unknown; entryIndex?: unknown; status?: unknown };
          const nxt = JSON.parse(nextJson) as { byteOffset?: unknown; entryIndex?: unknown; status?: unknown };
          if (
            typeof cur.byteOffset === "number" && typeof nxt.byteOffset === "number"
            && typeof cur.entryIndex === "number" && typeof nxt.entryIndex === "number"
          ) {
            if (nxt.byteOffset < cur.byteOffset || nxt.entryIndex < cur.entryIndex) {
              throw new SpineError(
                409,
                "invalid_command",
                `Refusing to regress journal checkpoint from (${cur.byteOffset}, ${cur.entryIndex}) to (${nxt.byteOffset}, ${nxt.entryIndex}).`,
              );
            }
            if (cur.status === "complete" && nxt.status !== "complete") {
              throw new SpineError(
                409,
                "invalid_command",
                "Refusing to regress journal checkpoint status from complete to in_progress.",
              );
            }
          }
        } catch (error) {
          if (error instanceof SpineError) throw error;
        }
      }
    }
    this.db.query(SPINE_JOURNAL_SYNC_WRITE_SQL).run(nextJson);
  }

  private writeShadowWatermarkInTx(watermark: SpineShadowWatermark, seedOnlyWhenAbsent: boolean): void {
    const key = assertCanonicalIdemPrefix(watermark.idemPrefix, "shadowWatermark.idemPrefix");
    if (!Number.isSafeInteger(watermark.startEntryIndex) || watermark.startEntryIndex < 0) {
      throw new SpineError(400, "invalid_command", "shadowWatermark.startEntryIndex must be a non-negative integer.");
    }
    if (
      !Number.isSafeInteger(watermark.committedEndExclusive)
      || watermark.committedEndExclusive < watermark.startEntryIndex
    ) {
      throw new SpineError(
        400,
        "invalid_command",
        "shadowWatermark.committedEndExclusive must be an integer >= startEntryIndex.",
      );
    }
    const existing = this.db.query<{ seq: number }>(SPINE_SHADOW_WATERMARK_READ_SQL).get(
      SPINE_SHADOW_WATERMARK_REQUESTER,
      SPINE_SHADOW_WATERMARK_OP,
      key,
    );
    if (seedOnlyWhenAbsent) {
      if (existing !== null && existing !== undefined) {
        return;
      }
      this.db.query(SPINE_SHADOW_WATERMARK_WRITE_SQL).run(
        SPINE_SHADOW_WATERMARK_REQUESTER,
        SPINE_SHADOW_WATERMARK_OP,
        key,
        watermark.committedEndExclusive,
        Date.now(),
      );
      return;
    }
    const current = existing ? existing.seq : 0;
    if (watermark.startEntryIndex > current) {
      throw new SpineError(
        409,
        "shadow_watermark_gap",
        `Refusing to advance shadow watermark for "${key}" across uncommitted gap (${current} -> ${watermark.startEntryIndex}).`,
        {
          idemPrefix: key,
          committedEndExclusive: current,
          startEntryIndex: watermark.startEntryIndex,
          requestedEndExclusive: watermark.committedEndExclusive,
        },
      );
    }
    if (watermark.committedEndExclusive <= current && existing !== null && existing !== undefined) {
      return;
    }
    this.db.query(SPINE_SHADOW_WATERMARK_WRITE_SQL).run(
      SPINE_SHADOW_WATERMARK_REQUESTER,
      SPINE_SHADOW_WATERMARK_OP,
      key,
      Math.max(current, watermark.committedEndExclusive),
      Date.now(),
    );
  }

  /** Local invalidations for conversation visibility and message tails.
   * Export neither contents nor a permission decision to subscribers. */
  subscribeConversationChanges(listener: (ids: ReadonlySet<string>) => void): () => void {
    this.conversationListeners.add(listener);
    return () => { this.conversationListeners.delete(listener); };
  }

  subscribeHead(listener: SpineHeadListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  commit(command: SpineCommand): SpineCommitResult {
    return this.commitBatch([command])[0]!;
  }

  commitBatch(
    commands: readonly SpineCommand[],
    options?: {
      journalSyncJson?: string;
      beforeCommitInTx?: () => void;
      shadowWatermark?: SpineShadowWatermark;
      shadowWatermarkSeal?: SpineShadowCommitSeal;
    },
  ): SpineCommitResult[] {
    if (this.closed) throw new Error("SpineWriter is closed.");

    let verifiedWatermark: {
      watermark: Readonly<SpineShadowWatermark>;
      expectedBaseSeq?: number;
      expectedBaseWatermark?: number;
      writeWatermark: boolean;
      seedOnlyWhenAbsent: boolean;
    } | null = null;
    if (options?.shadowWatermark !== undefined || options?.shadowWatermarkSeal !== undefined) {
      if (!options.shadowWatermark) {
        throw new SpineError(400, "invalid_command", "shadowWatermarkSeal requires shadowWatermark.");
      }
      const verified = verifyShadowCommitSeal(options.shadowWatermarkSeal, this, commands, options.shadowWatermark);
      if (!verified) {
        throw new SpineError(
          400,
          "invalid_command",
          "shadowWatermark commits require a valid SpineShadowMirror batch seal.",
        );
      }
      assertCanonicalIdemPrefix(verified.watermark.idemPrefix, "shadowWatermark.idemPrefix");
      if (!Number.isSafeInteger(verified.watermark.startEntryIndex) || verified.watermark.startEntryIndex < 0) {
        throw new SpineError(400, "invalid_command", "shadowWatermark.startEntryIndex must be a non-negative integer.");
      }
      if (
        !Number.isSafeInteger(verified.watermark.committedEndExclusive)
        || verified.watermark.committedEndExclusive < verified.watermark.startEntryIndex
      ) {
        throw new SpineError(
          400,
          "invalid_command",
          "shadowWatermark.committedEndExclusive must be an integer >= startEntryIndex.",
        );
      }
      verifiedWatermark = {
        watermark: verified.watermark,
        ...(verified.expectedBaseSeq !== undefined ? { expectedBaseSeq: verified.expectedBaseSeq } : {}),
        ...(verified.expectedBaseWatermark !== undefined ? { expectedBaseWatermark: verified.expectedBaseWatermark } : {}),
        writeWatermark: verified.writeWatermark,
        seedOnlyWhenAbsent: verified.seedOnlyWhenAbsent,
      };
    }

    const assertExpectedBaseSeqInTx = (): void => {
      if (!verifiedWatermark) return;
      if (verifiedWatermark.expectedBaseSeq !== undefined) {
        const currentHeadSeq = readSpineHead(this.db).seq;
        if (currentHeadSeq !== verifiedWatermark.expectedBaseSeq) {
          throw new SpineError(
            409,
            "stale_batch",
            `Shadow batch base sequence ${verifiedWatermark.expectedBaseSeq} is stale (current head seq ${currentHeadSeq}).`,
            { expectedBaseSeq: verifiedWatermark.expectedBaseSeq, actualHeadSeq: currentHeadSeq },
          );
        }
      }
      if (verifiedWatermark.expectedBaseWatermark !== undefined) {
        const existingWm = this.db.query<{ seq: number }>(SPINE_SHADOW_WATERMARK_READ_SQL).get(
          SPINE_SHADOW_WATERMARK_REQUESTER,
          SPINE_SHADOW_WATERMARK_OP,
          verifiedWatermark.watermark.idemPrefix,
        );
        const currentWatermark = existingWm ? existingWm.seq : 0;
        if (
          currentWatermark !== verifiedWatermark.expectedBaseWatermark
          || (verifiedWatermark.seedOnlyWhenAbsent && existingWm !== null && existingWm !== undefined)
        ) {
          throw new SpineError(
            409,
            "stale_batch",
            `Shadow batch base watermark ${verifiedWatermark.expectedBaseWatermark} is stale (current watermark ${currentWatermark}).`,
            {
              idemPrefix: verifiedWatermark.watermark.idemPrefix,
              expectedBaseWatermark: verifiedWatermark.expectedBaseWatermark,
              actualWatermark: currentWatermark,
            },
          );
        }
      }
    };

    if (commands.length === 0) {
      if (options?.journalSyncJson !== undefined || options?.beforeCommitInTx || verifiedWatermark) {
        this.inImmediateTx(() => {
          assertExpectedBaseSeqInTx();
          options?.beforeCommitInTx?.();
          if (options?.journalSyncJson !== undefined) {
            this.writeJournalSyncJsonInTx(options.journalSyncJson);
          }
          if (verifiedWatermark && verifiedWatermark.writeWatermark) {
            this.writeShadowWatermarkInTx(verifiedWatermark.watermark, verifiedWatermark.seedOnlyWhenAbsent);
          }
        });
      }
      return [];
    }

    // Phase 1 (outside SQLite tx): validate & offload bodies > inlineBodyLimitBytes to blobs/.
    const preparedMessages = new Map<number, PrePreparedMessage>();
    const newlyCreatedBlobs: string[] = [];

    try {
      const wm = verifiedWatermark?.watermark ?? null;
      for (let i = 0; i < commands.length; i += 1) {
        const cmd = commands[i];
        validateSpineCommand(cmd);
        const normalizedIdem = typeof cmd.idem === "string" ? cmd.idem.trim() : "";
        const parsed = parseDeterministicShadowIdem(normalizedIdem);
        if (parsed) {
          if (!wm) {
            throw new SpineError(
              400,
              "invalid_command",
              "Deterministic shadow commands require a sealed SpineShadowBatch commit.",
            );
          }
          if (
            parsed.idemPrefix !== wm.idemPrefix
            || parsed.entryIndex < wm.startEntryIndex
            || parsed.entryIndex >= wm.committedEndExclusive
          ) {
            throw new SpineError(
              400,
              "invalid_command",
              `Deterministic command (${parsed.idemPrefix}:${parsed.entryIndex}) falls outside shadowWatermark [${wm.startEntryIndex}, ${wm.committedEndExclusive}) for "${wm.idemPrefix}".`,
              { command: parsed, shadowWatermark: wm },
            );
          }
        }
        if (cmd.op === "message.post") {
          const prepared = this.prepareMessageOutsideTx(withWriteTimestampsMs(cmd.record));
          preparedMessages.set(i, prepared);
          if (prepared.createdBlobSha256) newlyCreatedBlobs.push(prepared.createdBlobSha256);
        }
      }
    } catch (error) {
      for (const sha of newlyCreatedBlobs) this.blobs.delete(sha);
      throw error;
    }

    // Phase 2 (synchronous BEGIN IMMEDIATE ... COMMIT): receipt check + domain write + zero-payload log.
    const results: SpineCommitResult[] = [];
    let highestNewSeq: number | null = null;
    try {
      this.inImmediateTx(() => {
        assertExpectedBaseSeqInTx();
        for (let i = 0; i < commands.length; i += 1) {
          const res = this.applyCommandInTx(commands[i]!, preparedMessages.get(i));
          results.push(res);
          if (!res.replayed) highestNewSeq = res.seq;
        }
        options?.beforeCommitInTx?.();
        if (options?.journalSyncJson !== undefined) {
          this.writeJournalSyncJsonInTx(options.journalSyncJson);
        }
        if (verifiedWatermark && verifiedWatermark.writeWatermark) {
          this.writeShadowWatermarkInTx(verifiedWatermark.watermark, verifiedWatermark.seedOnlyWhenAbsent);
        }
      });
    } catch (error) {
      // Unlink any newly created blob files if the SQLite transaction rolled back.
      for (const sha of newlyCreatedBlobs) this.blobs.delete(sha);
      throw error;
    }

    if (highestNewSeq !== null) {
      this.notifyHead(highestNewSeq);
      if (this.conversationListeners.size || this.flightListeners.size) {
        let ids: Set<string> | undefined;
        for (const [index, result] of results.entries()) {
          if (result.replayed) continue;
          const command = commands[index]!;
          if (command.op === "flight.put") {
            for (const send of this.flightListeners) {
              try { send(command.record.invocationId); } catch { /* a subscriber cannot undo a commit */ }
            }
          }
          if (!this.conversationListeners.size) continue;
          if (command.op === "conversation.put") (ids ??= new Set()).add(command.record.id);
          if (command.op === "message.post") (ids ??= new Set()).add(command.record.conversationId);
        }
        if (ids) {
          for (const listener of this.conversationListeners) {
            try { listener(ids); } catch { /* subscribers cannot fail a committed write */ }
          }
        }
      }
    }
    return results;
  }

  /** Internal preview primitive; deliberately not a broker command. */
  setWorkEdge(source: string, kind: "needs" | "feedsBackTo", target: string, present: boolean): void {
    const seq = this.inImmediateTx(() => {
      const sql = present
        ? "INSERT INTO work_edge VALUES (?1,?2,?3) ON CONFLICT DO NOTHING RETURNING source_id"
        : "DELETE FROM work_edge WHERE source_id=?1 AND kind=?2 AND target_id=?3 RETURNING source_id";
      if (!this.db.query(sql).get(source, kind, target)) return null;
      const now = Date.now();
      const row = this.db.query<{ rev: number }>(`UPDATE work SET rev=rev+1, updated_at=?2,
        data_json=json_set(data_json,'$.updatedAt',?2) WHERE id=?1 RETURNING rev`).get(source, now);
      if (!row) throw new Error("Missing work edge source");
      this.db.query(SPINE_INSERT_LOG_CMD_SQL).run(now, "work", source, row.rev, "put", null);
      return this.db.query<{ seq: number }>(SPINE_LAST_INSERT_ROWID_SQL).get()!.seq;
    });
    if (seq !== null) this.notifyHead(seq);
  }

  gcExpiredEndpoints(now: number = Date.now(), limit = 500): SpineEndpointGcResult {
    if (this.closed) throw new Error("SpineWriter is closed.");
    const deletedIds: string[] = [];
    let lastSeq: number | null = null;

    this.inImmediateTx(() => {
      const expired = this.db.query<{ id: string; rev: number }>(SPINE_ENDPOINT_GC_SQL)
        .all(now, Math.max(1, Math.min(limit, 5000)));
      for (const row of expired) {
        this.db.query(SPINE_DELETE_ENDPOINT_SQL).run(row.id);
        this.db.query(SPINE_INSERT_LOG_GC_SQL).run(now, row.id, row.rev + 1);
        lastSeq = this.db.query<{ seq: number }>(SPINE_LAST_INSERT_ROWID_SQL).get()?.seq ?? lastSeq;
        deletedIds.push(row.id);
      }
    });

    if (lastSeq !== null) this.notifyHead(lastSeq);
    return { deleted: deletedIds.length, deletedIds, seq: lastSeq };
  }

  compactLog(beforeSeq: number): SpineLogCompactResult {
    if (this.closed) throw new Error("SpineWriter is closed.");
    if (!Number.isInteger(beforeSeq) || beforeSeq < 0) {
      throw new SpineError(400, "invalid_cursor", "beforeSeq must be a non-negative integer.");
    }
    let deleted = 0;
    let minRetainedSeq = 0;
    this.inImmediateTx(() => {
      const head = readSpineHead(this.db);
      const effective = Math.min(beforeSeq, head.seq);
      deleted = this.db.query<{ count: number }>(SPINE_COMPACT_LOG_COUNT_SQL).get(effective)?.count ?? 0;
      if (deleted > 0) this.db.query(SPINE_COMPACT_LOG_DELETE_SQL).run(effective);
      minRetainedSeq = Math.max(head.minSeq, effective);
      this.db.query(SPINE_UPDATE_MIN_RETAINED_SEQ_SQL).run(minRetainedSeq);
    });
    return { deleted, minRetainedSeq };
  }

  /**
   * One bounded step of log retention. It moves `min_retained_seq` forward
   * over at most `limit` rows older than `cutoff`, and deletes the rows in
   * that range that no reader needs (see SPINE_LOG_RETENTION_DELETE_SQL). A
   * change cursor behind the new minimum gets 410 `cursor_compacted` and
   * re-pages from a snapshot, as with `compactLog`. The head row always stays.
   * `min_retained_seq` is the resume cursor, so kept rows are passed once.
   * A kept row gives up its idempotency key, as a deleted one does.
   */
  compactLogRetention(options: SpineLogRetentionOptions): SpineLogRetentionResult {
    if (this.closed) throw new Error("SpineWriter is closed.");
    if (!Number.isFinite(options.cutoff) || options.cutoff <= 0) {
      throw new SpineError(400, "invalid_command", "cutoff must be a positive finite epoch-ms time.");
    }
    const limit = Math.max(1, Math.min(SPINE_LOG_RETENTION_MAX_BATCH,
      Math.floor(options.limit ?? SPINE_LOG_RETENTION_DEFAULT_BATCH)));
    return this.inImmediateTx(() => {
      const head = readSpineHead(this.db);
      const rows = this.db.query<{ seq: number; ts: number }>(SPINE_LOG_RETENTION_PAGE_SQL).all(head.minSeq, limit);
      let upTo = head.minSeq;
      let examined = 0;
      for (const row of rows) {
        // Stop at the first young row, and never pass the head row.
        if (row.ts >= options.cutoff || row.seq >= head.seq) break;
        upTo = row.seq;
        examined += 1;
      }
      if (examined === 0) return { examined: 0, deleted: 0, minRetainedSeq: head.minSeq, hasMore: false };
      this.db.query(SPINE_LOG_RETENTION_DELETE_SQL).run(head.minSeq, upTo);
      const deleted = this.db.query<{ n: number }>(SPINE_CHANGES_SQL).get()?.n ?? 0;
      if (deleted < examined) this.db.query(SPINE_LOG_KEY_EXPIRE_SQL).run(head.minSeq, upTo);
      this.db.query(SPINE_UPDATE_MIN_RETAINED_SEQ_SQL).run(upTo);
      return { examined, deleted, minRetainedSeq: upTo, hasMore: examined === limit };
    });
  }

  /**
   * One bounded step of delivery retention. It reads at most `limit`
   * deliveries last changed before `cutoff`, oldest first from the walk's
   * resume cursor, and deletes the terminal ones among them that nothing holds
   * (see SPINE_DELIVERY_RETENTION_ELIGIBLE), each with a `del` log row. Queued,
   * leased, running and deferred deliveries always stay. When the walk reaches
   * the youngest aged delivery, the next one starts after
   * SPINE_DELIVERY_RETENTION_CYCLE_MS.
   */
  pruneTerminalDeliveries(options: SpineDeliveryRetentionOptions): SpineDeliveryRetentionResult {
    if (this.closed) throw new Error("SpineWriter is closed.");
    if (!Number.isFinite(options.cutoff) || options.cutoff <= 0) {
      throw new SpineError(400, "invalid_command", "cutoff must be a positive finite epoch-ms time.");
    }
    const now = options.now ?? Date.now();
    const cursor = this.deliveryRetentionCursor;
    if (cursor.after === null && now < cursor.restartAt) return { examined: 0, deleted: 0, cycleComplete: true };
    const limit = Math.max(1, Math.min(SPINE_DELIVERY_RETENTION_MAX_BATCH,
      Math.floor(options.limit ?? SPINE_DELIVERY_RETENTION_DEFAULT_BATCH)));
    const from = cursor.after ?? SPINE_DELIVERY_RETENTION_START;
    let lastSeq: number | null = null;
    let last: { updatedAt: number; id: string } | null = null;
    const result = this.inImmediateTx((): SpineDeliveryRetentionResult => {
      const page = this.db.query<{ id: string; updated_at: number }>(SPINE_DELIVERY_RETENTION_PAGE_SQL)
        .all(options.cutoff, from.updatedAt, from.id, limit);
      const tail = page.at(-1);
      let deleted = 0;
      if (tail) {
        last = { updatedAt: tail.updated_at, id: tail.id };
        const range = [from.updatedAt, from.id, tail.updated_at, tail.id] as const;
        this.db.query(SPINE_DELIVERY_RETENTION_TOMBSTONE_SQL).run(...range, now);
        const tombstones = this.db.query<{ n: number }>(SPINE_CHANGES_SQL).get()?.n ?? 0;
        if (tombstones > 0) {
          lastSeq = this.db.query<{ seq: number }>(SPINE_LAST_INSERT_ROWID_SQL).get()!.seq;
          this.db.query(SPINE_DELIVERY_RETENTION_DELETE_SQL).run(...range);
          deleted = this.db.query<{ n: number }>(SPINE_CHANGES_SQL).get()?.n ?? 0;
          if (deleted !== tombstones) {
            throw new Error(`Delivery retention wrote ${tombstones} tombstones but deleted ${deleted} rows.`);
          }
        }
      }
      return { examined: page.length, deleted, cycleComplete: page.length < limit };
    });
    // Move the cursor only once the step has committed.
    this.deliveryRetentionCursor = result.cycleComplete
      ? { after: null, restartAt: now + SPINE_DELIVERY_RETENTION_CYCLE_MS }
      : { after: last, restartAt: 0 };
    if (lastSeq !== null) this.notifyHead(lastSeq);
    return result;
  }

  /**
   * One bounded step that replaces an invocation's copy of its message with a
   * reference, where the stored message is the same record. Each rewritten
   * invocation gets a new rev and a `put` log row.
   */
  compactInvocationReceipts(options: { limit?: number; now?: number } = {}): SpineReceiptCompactionResult {
    if (this.closed) throw new Error("SpineWriter is closed.");
    const now = options.now ?? Date.now();
    const cursor = this.receiptCompactionCursor;
    if (cursor.after === null && now < cursor.restartAt) return { examined: 0, deleted: 0, cycleComplete: true };
    const limit = Math.max(1, Math.min(SPINE_RECEIPT_COMPACTION_MAX_BATCH, Math.floor(options.limit ?? SPINE_RECEIPT_COMPACTION_MAX_BATCH)));
    const { step, seq } = this.inImmediateTx(() => {
      const compacted = compactReceiptPageInTx(this.db, { after: cursor.after ?? SPINE_RECEIPT_COMPACTION_START, limit, now });
      return {
        step: compacted,
        seq: compacted.deleted > 0 ? this.db.query<{ seq: number }>(SPINE_LAST_INSERT_ROWID_SQL).get()!.seq : null,
      };
    });
    // Move the cursor only once the step has committed.
    this.receiptCompactionCursor = step.cycleComplete
      ? { after: null, restartAt: now + SPINE_RECEIPT_COMPACTION_CYCLE_MS }
      : { after: step.last, restartAt: 0 };
    if (seq !== null) this.notifyHead(seq);
    return { examined: step.examined, deleted: step.deleted, cycleComplete: step.cycleComplete };
  }

  /**
   * One bounded step that shortens the full idempotency keys older builds left
   * in the log. A row log retention has already passed loses its key instead.
   * Once none are left, a step is one index seek.
   */
  compactLogKeys(options: { limit?: number } = {}): SpineLogKeyCompactionResult {
    if (this.closed) throw new Error("SpineWriter is closed.");
    const limit = Math.max(1, Math.min(SPINE_LOG_KEY_MAX_BATCH, Math.floor(options.limit ?? SPINE_LOG_KEY_MAX_BATCH)));
    return this.inImmediateTx(() => compactLogKeysInTx(this.db, { minRetainedSeq: readSpineHead(this.db).minSeq, limit }));
  }

  /**
   * One bounded step that empties the second copy of message text, where the
   * record holds the same text. No reader sees a difference, so no rev moves
   * and nothing is logged.
   */
  compactMessageBodies(options: { limit?: number; now?: number } = {}): SpineBodyCompactionResult {
    if (this.closed) throw new Error("SpineWriter is closed.");
    const now = options.now ?? Date.now();
    const cursor = this.bodyCompactionCursor;
    if (cursor.after === null && now < cursor.restartAt) return { examined: 0, deleted: 0, cycleComplete: true };
    const limit = Math.max(1, Math.min(SPINE_BODY_COMPACTION_MAX_BATCH, Math.floor(options.limit ?? SPINE_BODY_COMPACTION_MAX_BATCH)));
    const { last, ...step } = this.inImmediateTx(() =>
      compactBodyPageInTx(this.db, { after: cursor.after ?? SPINE_BODY_COMPACTION_START, limit }));
    // Move the cursor only once the step has committed.
    this.bodyCompactionCursor = step.cycleComplete
      ? { after: null, restartAt: now + SPINE_BODY_COMPACTION_CYCLE_MS }
      : { after: last, restartAt: 0 };
    return step;
  }

  /**
   * Deletes idempotency receipts older than the retention window, in one bounded
   * write transaction. Receipts inside the window are never touched, so a retry of
   * any recent request still replays its original result. Broker request receipts
   * have the longer window of `spineRequestLedgerRetentionMs` and share the batch
   * limit. Shadow watermarks are exempt. Call repeatedly (yielding between calls)
   * while `hasMore` is true.
   */
  pruneExpiredReceipts(options: SpineReceiptPruneOptions = {}): SpineReceiptPruneResult {
    if (this.closed) throw new Error("SpineWriter is closed.");
    const now = options.now ?? Date.now();
    const retentionMs = options.retentionMs ?? SPINE_RECEIPT_RETENTION_DEFAULT_MS;
    if (!Number.isFinite(now)) {
      throw new SpineError(400, "invalid_command", "now must be a finite number.");
    }
    if (!Number.isFinite(retentionMs) || retentionMs <= 0) {
      throw new SpineError(400, "invalid_command", "retentionMs must be a positive finite number.");
    }
    const rawLimit = options.limit ?? SPINE_RECEIPT_PRUNE_DEFAULT_BATCH;
    if (!Number.isFinite(rawLimit)) {
      throw new SpineError(400, "invalid_command", "limit must be a finite number.");
    }
    const limit = Math.max(1, Math.min(Math.floor(rawLimit), SPINE_RECEIPT_PRUNE_MAX_BATCH));
    const cutoff = Math.floor(now - retentionMs);
    const deleted = this.inImmediateTx(() => {
      this.db.query(SPINE_PRUNE_RECEIPTS_SQL).run(cutoff, SPINE_SHADOW_WATERMARK_OP, limit);
      const commands = this.db.query<{ n: number }>(SPINE_CHANGES_SQL).get()?.n ?? 0;
      if (commands >= limit) return commands;
      this.db.query(SPINE_PRUNE_REQUEST_LEDGER_SQL)
        .run(Math.floor(now - spineRequestLedgerRetentionMs(retentionMs)), limit - commands);
      return commands + (this.db.query<{ n: number }>(SPINE_CHANGES_SQL).get()?.n ?? 0);
    });
    return { deleted, cutoff, hasMore: deleted >= limit };
  }

  /** WAL pages a commit may leave before it checkpoints inline; see SqliteWalCheckpointer. */
  setWalAutoCheckpoint(pages: number): void {
    if (!this.closed) this.db.exec(`PRAGMA wal_autocheckpoint = ${Math.max(1, Math.floor(pages))}`);
  }

  /** Page counts from three pragmas; no table is read. */
  storageStats(): { pageSize: number; pageCount: number; freelistCount: number } {
    if (this.closed) return { pageSize: 0, pageCount: 0, freelistCount: 0 };
    return {
      pageSize: this.db.query<{ page_size: number }>("PRAGMA page_size").get()?.page_size ?? 0,
      pageCount: this.db.query<{ page_count: number }>("PRAGMA page_count").get()?.page_count ?? 0,
      freelistCount: this.db.query<{ freelist_count: number }>("PRAGMA freelist_count").get()?.freelist_count ?? 0,
    };
  }

  /** One non-waiting slice. WAL auto-checkpoint handles the reclaimed pages. */
  reclaimFreePages(): number {
    if (this.closed) return 0;
    try {
      const timeout = this.db.query<{ timeout: number }>("PRAGMA busy_timeout").get()!.timeout;
      this.db.exec("PRAGMA busy_timeout = 0");
      try {
        if (this.db.query<{ auto_vacuum: number }>("PRAGMA auto_vacuum").get()?.auto_vacuum !== 2) return 0;
        const free = () => this.db.query<{ freelist_count: number }>("PRAGMA freelist_count").get()!.freelist_count;
        const before = free();
        if (!before) return 0;
        this.db.exec("PRAGMA incremental_vacuum(64)");
        return Math.min(64, Math.max(0, before - free()));
      } finally {
        this.db.exec(`PRAGMA busy_timeout = ${timeout}`);
      }
    } catch (error) {
      if (/busy|locked/i.test(String(error))) return 0;
      throw error;
    }
  }

  /**
   * Explicit maintenance only: rewrites the database file to return free pages
   * (for example after pruning a large receipt backlog) to the filesystem.
   * VACUUM holds the write lock for the whole rewrite and needs free disk space
   * about the size of the database, so the runtime never calls this on its own.
   */
  reclaimSpace(): SpineReclaimSpaceResult {
    if (this.closed) throw new Error("SpineWriter is closed.");
    const pragma = (name: string): number =>
      Number((this.db.query<Record<string, number>>(`PRAGMA ${name}`).get() ?? {})[name] ?? 0);
    const pageSize = pragma("page_size");
    const pagesBefore = pragma("page_count");
    const freePagesBefore = pragma("freelist_count");
    const checkpoint = () => {
      // SQLite reports a pinned WAL in the result row, not as an exception.
      const result = this.db.query<{ busy: number }>("PRAGMA wal_checkpoint(TRUNCATE)").get();
      if (result?.busy) throw new Error("WAL checkpoint busy; retry reclaimSpace after active readers finish.");
    };
    checkpoint();
    this.db.exec("PRAGMA auto_vacuum = INCREMENTAL; VACUUM;");
    checkpoint();
    const pagesAfter = pragma("page_count");
    return {
      pageSize,
      pagesBefore,
      pagesAfter,
      freePagesBefore,
      bytesReclaimed: Math.max(0, pagesBefore - pagesAfter) * pageSize,
    };
  }

  /**
   * Runs `fn` in one write transaction on tables outside the sequenced log
   * (peer cursors and the peer mirror). It appends nothing to `log` and does
   * not advance the head, so nothing written here reaches the change stream.
   */
  writeUnlogged<T>(fn: (db: ControlPlaneSqliteDatabase) => T): T {
    if (this.closed) throw new Error("SpineWriter is closed.");
    return this.inImmediateTx(() => fn(this.db));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.flightListeners.clear();
    this.listeners.clear();
    this.conversationListeners.clear();
    optimizeSqliteStatistics(this.db, "close");
    this.db.close?.();
  }

  /** Refresh planner statistics from periodic storage maintenance. */
  optimizeStatistics(): boolean {
    return !this.closed && optimizeSqliteStatistics(this.db, "maintenance");
  }

  private notifyHead(seq: number): void {
    for (const listener of this.listeners) {
      try { listener(seq); } catch {}
    }
  }

  private inImmediateTx<T>(fn: () => T): T {
    // Read only while failing: a commit that changed nothing proves nothing.
    const changesBefore = this.writeFailure ? this.totalChanges() : null;
    let value: T;
    try {
      this.db.exec("BEGIN IMMEDIATE;");
      try {
        value = fn();
        this.db.exec("COMMIT;");
      } catch (error) {
        try { this.db.exec("ROLLBACK;"); } catch {}
        throw error;
      }
    } catch (error) {
      this.noteWriteFailure(error);
      throw error;
    }
    if (changesBefore !== null && this.totalChanges() > changesBefore) this.writeFailure = null;
    return value;
  }

  private totalChanges(): number {
    return this.db.query<{ n: number }>("SELECT total_changes() AS n").get()?.n ?? 0;
  }

  private noteWriteFailure(error: unknown): void {
    if (!isStorageWriteFailure(error)) return;
    const now = Date.now();
    const code = (error as { code?: unknown }).code;
    this.writeFailure = {
      state: "failing",
      since: this.writeFailure?.since ?? now,
      lastFailedAt: now,
      failures: (this.writeFailure?.failures ?? 0) + 1,
      code: typeof code === "string" ? code : null,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  private upsert(table: string, pkCols: readonly string[], row: Record<string, string | number | null>): void {
    const cols = Object.keys(row);
    const sql = cachedUpsertSql(table, pkCols, cols);
    this.db.query(sql).run(...cols.map((c) => row[c]));
  }

  private prepareMessageOutsideTx(record: SpineMessageRecord): PrePreparedMessage {
    if (record.body === null && record.bodyRef) {
      const sha = record.bodyRef.sha256!;
      const actualBytes = this.blobs.sizeBytes(sha);
      if (actualBytes === null) {
        throw new SpineError(400, "missing_blob", `Referenced blob ${sha} does not exist in blob store.`, { sha256: sha });
      }
      if (actualBytes !== record.bodyRef.bytes) {
        throw new SpineError(
          400,
          "invalid_command",
          `bodyRef.bytes (${record.bodyRef.bytes}) does not match stored blob size (${actualBytes}).`,
          { sha256: sha, expectedBytes: actualBytes, suppliedBytes: record.bodyRef.bytes },
        );
      }
      const existingContent = this.blobs.readUtf8(sha) ?? "";
      return {
        bodyBlobSha256: sha,
        bodyBytes: actualBytes,
        previewText: makePreview(existingContent),
        storedRecord: { ...record, body: null, bodyRef: { refOnly: true, bytes: actualBytes, sha256: sha }, bodyBytes: actualBytes },
        createdBlobSha256: null,
      };
    }

    const bodyText = record.body as string;
    const bodyBytes = Buffer.byteLength(bodyText, "utf8");
    const jsonEncodedBytes = Buffer.byteLength(JSON.stringify(bodyText), "utf8");
    const previewText = makePreview(bodyText);
    if (bodyBytes > this.inlineBodyLimitBytes || jsonEncodedBytes > this.inlineBodyLimitBytes) {
      const blob = this.blobs.writeUtf8(bodyText);
      return {
        bodyBlobSha256: blob.sha256,
        bodyBytes: blob.bytes,
        previewText,
        storedRecord: { ...record, body: null, bodyRef: { refOnly: true, bytes: blob.bytes, sha256: blob.sha256 }, bodyBytes: blob.bytes },
        createdBlobSha256: blob.created ? blob.sha256 : null,
      };
    }
    return {
      bodyBlobSha256: null,
      bodyBytes,
      previewText,
      storedRecord: { ...record, body: bodyText, bodyBytes },
      createdBlobSha256: null,
    };
  }

  private applyCommandInTx(cmd: SpineCommand, preparedMessage?: PrePreparedMessage): SpineCommitResult {
    const hasRequester = cmd.requesterId !== undefined;
    const rawRequester = hasRequester ? cmd.requesterId!.trim() : null;
    // Unambiguously distinguish omitted requester from literal "_idem" and avoid delimiter collisions.
    const receiptRequester = rawRequester !== null ? `r:${rawRequester}` : "anon";
    const idemKey = cmd.idem.trim();
    // `ts` dates the log row and fills any time the record leaves out.
    const now = writeTimestampMs(cmd.ts) ?? Date.now();
    const payloadHash = computeCommandPayloadHash(cmd);
    const scopedIdem = JSON.stringify([rawRequester, cmd.op, idemKey]);

    // Strict scoped idempotency lookup by (requester, operation, idem).
    const receipt = this.db.query<ReceiptRow>(SPINE_RECEIPT_LOOKUP_SQL).get(receiptRequester, cmd.op, idemKey);

    if (receipt) {
      if (receipt.payload_hash !== payloadHash) {
        throw new SpineError(
          409,
          "idempotency_conflict",
          `Idempotency key "${idemKey}" was already committed for (${rawRequester ?? "<anonymous>"}, ${cmd.op}) with a different payload.`,
          { requesterId: rawRequester, operation: cmd.op, idem: idemKey, seq: receipt.seq },
        );
      }
      return {
        seq: receipt.seq,
        storeId: this.storeId,
        storeEpoch: this.storeEpoch,
        replayed: true,
        coll: receipt.coll,
        id: receipt.record_id,
        rev: receipt.rev,
        // Only reconstruct from the command after verifying its semantic hash.
        record: decodeSpineReceiptResult(cmd, receipt.result_json),
      };
    }

    const { coll, id, logOp } = commandMeta(cmd);
    const currentRev = this.readCurrentRevInTx(coll, id);
    // Reserve the key before state-dependent checks so even immutable retries
    // report expiry. A rejected command rolls back the log insert with the batch.
    const nextRev = currentRev + 1;
    // log.idem is UNIQUE, so a key whose receipt was pruned by retention can never
    // be applied a second time while its log row holds it. Say so instead of
    // surfacing a raw constraint error; the original result is no longer stored.
    const expired = () => new SpineError(
      409,
      "idempotency_expired",
      `Idempotency key "${idemKey}" was already committed for (${rawRequester ?? "<anonymous>"}, ${cmd.op}); its receipt has expired, so the original result can no longer be replayed.`,
      { requesterId: rawRequester, operation: cmd.op, idem: idemKey },
    );
    if (fullLogKeyHeld(this.db, scopedIdem)) throw expired();
    try {
      this.db.query(SPINE_INSERT_LOG_CMD_SQL).run(now, coll, id, nextRev, logOp, spineLogKey(scopedIdem));
    } catch (error) {
      if (error instanceof Error && /UNIQUE constraint failed: log\.idem/.test(error.message)) throw expired();
      throw error;
    }
    const seq = this.db.query<{ seq: number }>(SPINE_LAST_INSERT_ROWID_SQL).get()!.seq;

    if (cmd.op === "invocation.create" && currentRev > 0 && !cmd.allowExistingId) {
      throw new SpineError(409, "immutable_record", `Invocation ${id} is immutable and already exists.`, { id });
    }

    const domainCmd = withDomainTimestampsMs(cmd);
    const plannedDelivery = domainCmd.op === "delivery.claim"
      ? this.planDeliveryClaimInTx(domainCmd, now)
      : domainCmd.op === "delivery.settle"
        ? this.planDeliverySettleInTx(domainCmd, now)
        : null;

    if (cmd.op === "message.post") {
      const existingMsg = this.db.query<{ conversation_id: string }>(SPINE_MESSAGE_EXISTING_SQL).get(cmd.record.id);
      if (existingMsg) {
        if (existingMsg.conversation_id !== cmd.record.conversationId) {
          throw new SpineError(
            409,
            "immutable_conversation",
            `Message ${cmd.record.id} belongs to conversation ${existingMsg.conversation_id} and cannot move to ${cmd.record.conversationId}.`,
            { id: cmd.record.id, existingConversationId: existingMsg.conversation_id, requestedConversationId: cmd.record.conversationId },
          );
        }
        if (!cmd.allowExistingId) {
          throw new SpineError(409, "immutable_record", `Message ${cmd.record.id} already exists.`, { id: cmd.record.id });
        }
      }
    }

    const committedRecord = this.applyDomainInTx(domainCmd, seq, nextRev, now, preparedMessage, plannedDelivery);
    // Never re-read mutable state on retry. Keep generated fields (sequence,
    // generation, conversation head, claims, etc.) as a patch over the command.
    const resultJson = encodeSpineReceiptResult(cmd, committedRecord);

    // Receipt age is wall-clock time of the write, not the command's `ts`: replayed
    // and migrated commands carry their original (possibly old) timestamps, and
    // dating their receipts by those would let pruning drop a receipt written
    // seconds ago. Retention must count from when the key became replayable.
    const receiptCreatedAt = Date.now();
    this.db.query(SPINE_INSERT_RECEIPT_SQL)
      .run(receiptRequester, cmd.op, idemKey, payloadHash, seq, coll, id, nextRev, resultJson, receiptCreatedAt);

    return { seq, storeId: this.storeId, storeEpoch: this.storeEpoch, replayed: false, coll, id, rev: nextRev, record: committedRecord };
  }

  private applyDomainInTx(
    cmd: SpineCommand,
    seq: number,
    rev: number,
    now: number,
    preparedMessage?: PrePreparedMessage,
    plannedDelivery?: SpineDeliveryRecord | null,
  ): SpineRecordObject | null {
    switch (cmd.op) {
      case "node.put": {
        const r = cmd.record;
        this.upsert("node", ["id"], {
          id: r.id, mesh_id: r.meshId, name: r.name, host_name: r.hostName ?? null,
          advertise_scope: r.advertiseScope, broker_url: r.brokerUrl ?? null, web_url: r.webUrl ?? null,
          public_key: r.publicKey ?? null, trust_tier: r.trustTier ?? null,
          rev, updated_at: r.updatedAt ?? now, data_json: JSON.stringify(r),
        });
        return r;
      }
      case "node.del": this.db.query(SPINE_DELETE_NODE_SQL).run(cmd.id); return null;
      case "actor.put": {
        const r = cmd.record;
        this.upsert("actor", ["id"], {
          id: r.id, kind: r.kind, display_name: r.displayName, handle: r.handle ?? null,
          agent_class: r.agentClass ?? null, authority_node_id: r.authorityNodeId ?? null,
          owner_id: r.ownerId ?? null, home_node_id: r.homeNodeId ?? null,
          rev, created_at: r.createdAt ?? now, updated_at: r.updatedAt ?? now, data_json: JSON.stringify(r),
        });
        return r;
      }
      case "actor.del": this.db.query(SPINE_DELETE_ACTOR_SQL).run(cmd.id); return null;
      case "endpoint.put": {
        const r = cmd.record;
        this.upsert("endpoint", ["id"], {
          id: r.id, actor_id: r.actorId, node_id: r.nodeId, transport: r.transport, state: r.state,
          lease_until: r.leaseUntil ?? null, capabilities_json: JSON.stringify(r.capabilities ?? []),
          rev, updated_at: r.updatedAt ?? now, data_json: JSON.stringify(r),
        });
        return r;
      }
      case "endpoint.del": this.db.query(SPINE_DELETE_ENDPOINT_SQL).run(cmd.id); return null;
      case "conversation.put": return this.writeConversationInTx(cmd.record, rev, now);
      case "member.put": {
        const r = cmd.record;
        this.upsert("member", ["conversation_id", "actor_id"], {
          conversation_id: r.conversationId, actor_id: r.actorId, read_seq: r.readSeq,
          last_read_message_id: r.lastReadMessageId ?? null, last_read_at: r.lastReadAt,
          rev, updated_at: r.updatedAt ?? now, data_json: JSON.stringify(r),
        });
        return r;
      }
      case "member.del":
        this.db.query(SPINE_DELETE_MEMBER_SQL).run(cmd.conversationId, cmd.actorId);
        return null;
      case "message.post": return this.writeMessageInTx(preparedMessage!, seq, rev, now);
      case "invocation.create": {
        const r = cmd.record;
        this.upsert("invocation", ["id"], {
          id: r.id, requester_id: r.requesterId, requester_node_id: r.requesterNodeId,
          target_actor_id: r.targetActorId, target_node_id: r.targetNodeId ?? null,
          parent_id: r.parentId ?? null, conversation_id: r.conversationId ?? null,
          message_id: r.messageId ?? null, action: r.action, created_at: r.createdAt,
          rev, data_json: JSON.stringify(r),
        });
        indexInvocation(this.db, r);
        return r;
      }
      case "flight.put": {
        const r = cmd.record;
        const existing = this.db.query<{ generation: number }>(SPINE_FLIGHT_GEN_SQL).get(r.id);
        // Broker writes may omit a generation. Give a new sibling a stable position
        // in the same transaction. Later updates to an older flight retain its rank.
        const generation = r.generation ?? existing?.generation ?? (cmd.preserveCurrent ? 0 : (
          this.db.query<{ next: number }>(SPINE_NEXT_FLIGHT_GEN_SQL).get(r.invocationId)?.next ?? 1
        ));
        const persisted: SpineFlightRecord = { ...r, generation };
        this.upsert("flight", ["id"], {
          id: r.id, invocation_id: r.invocationId, generation, requester_id: r.requesterId,
          target_actor_id: r.targetActorId, state: r.state, next_move_owner: r.nextMoveOwner ?? null,
          execution_resolution_json: r.executionResolution ? JSON.stringify(r.executionResolution) : null,
          started_at: r.startedAt ?? null, completed_at: r.completedAt ?? null,
          rev, updated_at: r.updatedAt ?? now, data_json: JSON.stringify(persisted),
        });
        return persisted;
      }
      case "delivery.put":
      case "delivery.claim":
      case "delivery.settle": {
        const r = cmd.op === "delivery.put" ? cmd.record : plannedDelivery!;
        this.upsert("delivery", ["id"], {
          id: r.id, message_id: r.messageId ?? null, invocation_id: r.invocationId ?? null,
          target_id: r.targetId, target_node_id: r.targetNodeId ?? null, transport: r.transport, status: r.status,
          lease_owner: r.leaseOwner ?? null, lease_generation: r.leaseGeneration ?? 0,
          lease_expires_at: r.leaseExpiresAt ?? null, next_attempt_at: r.nextAttemptAt ?? null,
          rev, updated_at: r.updatedAt ?? now, data_json: JSON.stringify(r),
        });
        return r;
      }
      case "decision.put": {
        const r = cmd.record;
        this.upsert("decision", ["id"], {
          id: r.id, kind: r.kind, status: r.status, actor_id: r.actorId ?? null,
          flight_id: r.flightId ?? null, conversation_id: r.conversationId ?? null,
          default_action: r.defaultAction ?? null, decided_by: r.decidedBy ?? null,
          decided_at: r.decidedAt ?? null, decided_without_operator: r.decidedWithoutOperator ? 1 : 0,
          expires_at: r.expiresAt ?? null, rev, created_at: r.createdAt ?? now,
          updated_at: r.updatedAt ?? now, data_json: JSON.stringify(r),
        });
        return r;
      }
      case "grant.put": {
        const r = cmd.record;
        this.upsert("grant", ["id"], {
          id: r.id, kind: r.kind, subject_id: r.subjectId, scope: r.scope, status: r.status,
          issued_at: r.issuedAt, expires_at: r.expiresAt ?? null, revoked_at: r.revokedAt ?? null,
          rev, updated_at: r.updatedAt ?? now, data_json: JSON.stringify(r),
        });
        return r;
      }
      case "show.put": {
        const r = cmd.record;
        this.upsert("show", ["id"], {
          id: r.id, conversation_id: r.conversationId ?? null, actor_id: r.actorId, title: r.title,
          kind: r.kind, rev, created_at: r.createdAt ?? now, updated_at: r.updatedAt ?? now, data_json: JSON.stringify(r),
        });
        return r;
      }
      case "quota.record": {
        const r = cmd.record;
        this.upsert("quota_observation", ["id"], {
          id: r.id, provider_id: r.providerId, scope: r.scope, observed_at: r.observedAt, rev, data_json: JSON.stringify(r),
        });
        return r;
      }
    }
  }

  private writeConversationInTx(record: SpineConversationRecord, rev: number, now: number): SpineRecordObject {
    const existing = this.db.query<{
      last_seq: number; last_message_id: string | null; last_message_at: number;
      message_count: number; preview_text: string | null; created_at: number;
    }>(SPINE_CONVERSATION_EXISTING_SQL).get(record.id);

    const lastSeq = record.lastSeq ?? existing?.last_seq ?? 0;
    const lastMessageId = record.lastMessageId !== undefined ? record.lastMessageId : (existing?.last_message_id ?? null);
    const lastMessageAt = record.lastMessageAt ?? existing?.last_message_at ?? 0;
    const messageCount = record.messageCount ?? existing?.message_count ?? 0;
    const previewText = record.previewText !== undefined ? record.previewText : (existing?.preview_text ?? null);

    this.upsert("conversation", ["id"], {
      id: record.id, kind: record.kind, title: record.title, visibility: record.visibility,
      share_mode: record.shareMode, authority_node_id: record.authorityNodeId,
      last_seq: lastSeq, last_message_id: lastMessageId, last_message_at: lastMessageAt,
      message_count: messageCount, preview_text: previewText,
      rev, created_at: record.createdAt ?? existing?.created_at ?? now,
      updated_at: record.updatedAt ?? now, data_json: JSON.stringify(record),
    });
    return { ...record, lastSeq, lastMessageId, lastMessageAt, messageCount, previewText };
  }

  private writeMessageInTx(
    prepared: PrePreparedMessage,
    seq: number,
    rev: number,
    now: number,
  ): SpineRecordObject {
    const rec = prepared.storedRecord;
    const existing = this.db.query<{ conversation_id: string; seq: number }>(SPINE_MESSAGE_EXISTING_SQL).get(rec.id);

    const isNew = !existing;
    const effectiveSeq = existing ? existing.seq : seq;

    const persisted: SpineMessageRecord = { ...rec, seq: effectiveSeq };
    this.upsert("message", ["conversation_id", "seq"], {
      conversation_id: rec.conversationId, seq: effectiveSeq, id: rec.id, actor_id: rec.actorId,
      origin_node_id: rec.originNodeId, msg_class: rec.class,
      // The record holds the text; see body-compaction.ts. The table's CHECK wants a non-NULL column here.
      body: prepared.bodyBlobSha256 ? null : "",
      body_ref_only: prepared.bodyBlobSha256 ? 1 : 0,
      body_blob_sha256: prepared.bodyBlobSha256, body_bytes: prepared.bodyBytes,
      reply_to_message_id: rec.replyToMessageId ?? null, visibility: rec.visibility, policy: rec.policy,
      created_at: rec.createdAt, rev, data_json: JSON.stringify(persisted),
    });

    const conv = this.db.query<{ id: string; last_message_id: string | null; last_seq: number }>(
      SPINE_CONVERSATION_HEAD_SQL,
    ).get(rec.conversationId);

    if (conv) {
      if (isNew) {
        this.db.query(SPINE_UPDATE_CONVERSATION_NEW_MSG_SQL)
          .run(rec.conversationId, effectiveSeq, rec.id, rec.createdAt, prepared.previewText, now);
      } else if (conv.last_message_id === rec.id || conv.last_seq === effectiveSeq) {
        // Refresh latest-message preview atomically when the latest message is updated.
        this.db.query(SPINE_UPDATE_CONVERSATION_PREVIEW_SQL)
          .run(rec.conversationId, prepared.previewText, rec.createdAt, now);
      }
    }
    return persisted;
  }

  private planDeliveryClaimInTx(cmd: Extract<SpineCommand, { op: "delivery.claim" }>, now: number): SpineDeliveryRecord {
    const row = this.db.query<{
      status: string; lease_owner: string | null; lease_generation: number; lease_expires_at: number | null; data_json: string;
    }>(SPINE_DELIVERY_CLAIM_LOOKUP_SQL).get(cmd.id);
    if (!row) throw new SpineError(404, "not_found", `Delivery ${cmd.id} not found.`);

    const claimAt = cmd.now ?? now;
    const claimable = row.status === "queued" || row.status === "deferred"
      || (row.status === "leased" && (row.lease_expires_at === null || row.lease_expires_at <= claimAt));
    if (!claimable) {
      throw new SpineError(409, "stale_lease", `Delivery ${cmd.id} is not claimable in state ${row.status}.`, {
        id: cmd.id, status: row.status, leaseOwner: row.lease_owner, leaseGeneration: row.lease_generation,
      });
    }
    const current = JSON.parse(row.data_json) as SpineDeliveryRecord;
    return {
      ...current, status: "leased", leaseOwner: cmd.leaseOwner,
      leaseGeneration: row.lease_generation + 1, leaseExpiresAt: cmd.leaseExpiresAt, updatedAt: claimAt,
    };
  }

  private planDeliverySettleInTx(cmd: Extract<SpineCommand, { op: "delivery.settle" }>, now: number): SpineDeliveryRecord {
    const row = this.db.query<{
      lease_owner: string | null; lease_generation: number; data_json: string;
    }>(SPINE_DELIVERY_SETTLE_LOOKUP_SQL).get(cmd.id);
    if (!row) throw new SpineError(404, "not_found", `Delivery ${cmd.id} not found.`);
    if (row.lease_generation !== cmd.expectedGeneration) {
      throw new SpineError(409, "stale_lease", `Delivery ${cmd.id} lease generation mismatch.`, {
        id: cmd.id, expectedGeneration: cmd.expectedGeneration, actualGeneration: row.lease_generation,
      });
    }
    if (cmd.leaseOwner && row.lease_owner !== cmd.leaseOwner) {
      throw new SpineError(409, "stale_lease", `Delivery ${cmd.id} lease owner mismatch.`, {
        id: cmd.id, expectedOwner: cmd.leaseOwner, actualOwner: row.lease_owner,
      });
    }
    const current = JSON.parse(row.data_json) as SpineDeliveryRecord;
    const currentMeta = (current.metadata && typeof current.metadata === "object")
      ? (current.metadata as Record<string, unknown>)
      : {};
    return {
      ...current, status: cmd.status, leaseOwner: null, leaseExpiresAt: null, leaseGeneration: row.lease_generation,
      ...(cmd.nextAttemptAt !== undefined ? { nextAttemptAt: cmd.nextAttemptAt } : {}),
      ...(cmd.metadata ? { metadata: { ...currentMeta, ...cmd.metadata } } : {}),
      updatedAt: now,
    };
  }

  private readCurrentRevInTx(coll: SpineCollection, id: string): number {
    if (coll === "member") {
      const pair = splitMemberCompositeId(id);
      if (!pair) return 0;
      const row = this.db.query<{ rev: number }>(SPINE_REV_MEMBER_SQL)
        .get(pair.conversationId, pair.actorId);
      if (row) return row.rev;
      return this.db.query<{ rev: number }>(SPINE_REV_LOG_SQL).get(coll, id)?.rev ?? 0;
    }
    const row = this.db.query<{ rev: number }>(spineRevByIdSql(coll)).get(id);
    if (row) return row.rev;
    return this.db.query<{ rev: number }>(SPINE_REV_LOG_SQL).get(coll, id)?.rev ?? 0;
  }
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
