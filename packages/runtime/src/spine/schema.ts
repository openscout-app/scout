import { installSessionIndex } from "./session-index.js";
import { randomUUID } from "node:crypto";
import type { ControlPlaneSqliteDatabase } from "../sqlite-adapter.js";
import {
  SPINE_SCHEMA_VERSION,
  SpineError,
  type SpineHead,
  type SpineSynchronousMode,
} from "./types.js";

export const SPINE_MMAP_SIZE_BYTES = 268435456;
export const SPINE_BUSY_TIMEOUT_MS = 5000;

export function applySpineWriterPragmas(
  db: ControlPlaneSqliteDatabase,
  synchronous: SpineSynchronousMode = "NORMAL",
): void {
  // NONE -> INCREMENTAL requires a full rewrite on existing stores. Only
  // initialize virgin files here; storage compact handles the offline upgrade.
  if (!db.query("SELECT 1 FROM sqlite_master LIMIT 1").get()) {
    db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
  }
  db.exec(`PRAGMA journal_mode = WAL;`);
  db.exec(`PRAGMA synchronous = ${synchronous};`);
  db.exec(`PRAGMA foreign_keys = ON;`);
  db.exec(`PRAGMA busy_timeout = ${SPINE_BUSY_TIMEOUT_MS};`);
  db.exec(`PRAGMA mmap_size = ${SPINE_MMAP_SIZE_BYTES};`);
  db.exec(`PRAGMA temp_store = MEMORY;`);
}

export function applySpineReaderPragmas(db: ControlPlaneSqliteDatabase): void {
  db.exec(`PRAGMA query_only = ON;`);
  db.exec(`PRAGMA foreign_keys = ON;`);
  db.exec(`PRAGMA busy_timeout = ${SPINE_BUSY_TIMEOUT_MS};`);
  db.exec(`PRAGMA mmap_size = ${SPINE_MMAP_SIZE_BYTES};`);
  db.exec(`PRAGMA temp_store = MEMORY;`);
}

export const SPINE_STORE_META_SQL =
  "SELECT node_id, store_id, store_epoch, schema_version, min_retained_seq FROM store_meta WHERE singleton = 1";
export const SPINE_JOURNAL_SYNC_READ_SQL =
  "SELECT journal_sync_json FROM store_meta WHERE singleton = 1";
export const SPINE_JOURNAL_SYNC_WRITE_SQL =
  "UPDATE store_meta SET journal_sync_json = ?1 WHERE singleton = 1";
export const SPINE_SHADOW_WATERMARK_REQUESTER = "spine-shadow-watermark";
export const SPINE_SHADOW_WATERMARK_OP = "shadow.watermark";
export const SPINE_SHADOW_WATERMARK_READ_SQL =
  "SELECT seq FROM request_receipt WHERE requester_id = ?1 AND operation = ?2 AND request_id = ?3 LIMIT 1";
export const SPINE_HEAD_LOG_SQL = "SELECT seq FROM log WHERE seq >= 0 ORDER BY seq DESC LIMIT 1";

/** When a flight finished, else when it last moved. Record search orders by it verbatim. */
export const SPINE_FLIGHT_TIME_SQL = "coalesce(completed_at, updated_at)";

/** When a decision was made, else when it was asked. Record search orders by it verbatim. */
export const SPINE_DECISION_TIME_SQL = "coalesce(decided_at, created_at)";

export const SPINE_SCHEMA_DDL = `
CREATE TABLE IF NOT EXISTS store_meta (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  node_id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  store_epoch INTEGER NOT NULL,
  schema_version INTEGER NOT NULL,
  min_retained_seq INTEGER NOT NULL DEFAULT 0,
  journal_sync_json TEXT,
  peer_sync_gen INTEGER NOT NULL DEFAULT 0,
  visibility_epoch INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  coll TEXT NOT NULL,
  id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  op TEXT NOT NULL CHECK (op IN ('put', 'del')),
  idem TEXT UNIQUE
);
-- Cover the latest revision probe, including tombstones. Replace the prefix
-- index in the same transaction so existing logs maintain only one copy.
CREATE INDEX IF NOT EXISTS idx_log_coll_id_seq_rev ON log(coll, id, seq DESC, rev);
DROP INDEX IF EXISTS idx_log_coll_id_seq;

CREATE TABLE IF NOT EXISTS node (
  id TEXT PRIMARY KEY,
  mesh_id TEXT NOT NULL,
  name TEXT NOT NULL,
  host_name TEXT,
  advertise_scope TEXT NOT NULL,
  broker_url TEXT,
  web_url TEXT,
  public_key TEXT,
  trust_tier TEXT,
  rev INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  data_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS actor (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  display_name TEXT NOT NULL,
  handle TEXT,
  agent_class TEXT,
  authority_node_id TEXT,
  owner_id TEXT,
  home_node_id TEXT,
  rev INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  data_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_actor_kind_id ON actor(kind, id);
CREATE INDEX IF NOT EXISTS idx_actor_handle ON actor(handle, id) WHERE handle IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_actor_authority_id ON actor(authority_node_id, id) WHERE authority_node_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS endpoint (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  transport TEXT NOT NULL,
  state TEXT NOT NULL,
  lease_until INTEGER,
  capabilities_json TEXT NOT NULL DEFAULT '[]',
  rev INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  data_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_endpoint_actor_id ON endpoint(actor_id, id);
CREATE INDEX IF NOT EXISTS idx_endpoint_actor_recent ON endpoint(actor_id, updated_at DESC, id);
CREATE INDEX IF NOT EXISTS idx_endpoint_node_id ON endpoint(node_id, id);
CREATE INDEX IF NOT EXISTS idx_endpoint_state_id ON endpoint(state, id);
CREATE INDEX IF NOT EXISTS idx_endpoint_lease_until ON endpoint(lease_until, id) WHERE lease_until IS NOT NULL;

CREATE TABLE IF NOT EXISTS conversation (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  visibility TEXT NOT NULL,
  share_mode TEXT NOT NULL,
  authority_node_id TEXT NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0,
  last_message_id TEXT,
  last_message_at INTEGER NOT NULL DEFAULT 0,
  message_count INTEGER NOT NULL DEFAULT 0,
  preview_text TEXT,
  rev INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  data_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conversation_recent ON conversation(last_seq DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_conversation_kind_recent ON conversation(kind, last_seq DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_conversation_parent ON conversation(json_extract(data_json, '$.parentConversationId'))
  WHERE json_extract(data_json, '$.parentConversationId') IS NOT NULL;

CREATE TABLE IF NOT EXISTS member (
  conversation_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  read_seq INTEGER NOT NULL DEFAULT 0,
  last_read_message_id TEXT,
  last_read_at INTEGER NOT NULL DEFAULT 0,
  rev INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  data_json TEXT NOT NULL,
  PRIMARY KEY (conversation_id, actor_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_member_actor_conv ON member(actor_id, conversation_id);

CREATE TABLE IF NOT EXISTS message (
  conversation_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  origin_node_id TEXT NOT NULL,
  msg_class TEXT NOT NULL,
  body TEXT,
  body_ref_only INTEGER NOT NULL DEFAULT 0 CHECK (body_ref_only IN (0, 1)),
  body_blob_sha256 TEXT,
  body_bytes INTEGER NOT NULL DEFAULT 0,
  reply_to_message_id TEXT,
  visibility TEXT NOT NULL,
  policy TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  rev INTEGER NOT NULL,
  data_json TEXT NOT NULL,
  CHECK (
    (body_ref_only = 0 AND body IS NOT NULL AND body_blob_sha256 IS NULL)
    OR (
      body_ref_only = 1
      AND body IS NULL
      AND body_blob_sha256 IS NOT NULL
      AND length(body_blob_sha256) = 64
      AND length(CAST(body_blob_sha256 AS BLOB)) = 64
      AND body_blob_sha256 NOT GLOB '*[^0-9a-f]*'
    )
  ),
  PRIMARY KEY (conversation_id, seq)
) WITHOUT ROWID;
CREATE UNIQUE INDEX IF NOT EXISTS idx_message_id ON message(id);
CREATE INDEX IF NOT EXISTS idx_message_created ON message(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_message_actor_seq ON message(actor_id, seq DESC);
CREATE INDEX IF NOT EXISTS idx_message_conv_created ON message(conversation_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_message_actor_created ON message(actor_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_message_reply ON message(reply_to_message_id, created_at DESC, id) WHERE reply_to_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_message_has_attachments ON message(conversation_id, seq) WHERE json_array_length(json_extract(data_json, '$.attachments')) > 0;

CREATE TABLE IF NOT EXISTS invocation (
  id TEXT PRIMARY KEY,
  requester_id TEXT NOT NULL,
  requester_node_id TEXT NOT NULL,
  target_actor_id TEXT NOT NULL,
  target_node_id TEXT,
  parent_id TEXT,
  conversation_id TEXT,
  message_id TEXT,
  action TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  rev INTEGER NOT NULL,
  data_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_invocation_created ON invocation(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_invocation_requester ON invocation(requester_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_invocation_target ON invocation(target_actor_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_invocation_parent ON invocation(parent_id, created_at DESC, id DESC) WHERE parent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_invocation_conversation ON invocation(conversation_id, created_at DESC, id DESC) WHERE conversation_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS flight (
  id TEXT PRIMARY KEY,
  invocation_id TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  requester_id TEXT NOT NULL,
  target_actor_id TEXT NOT NULL,
  state TEXT NOT NULL,
  next_move_owner TEXT,
  execution_resolution_json TEXT,
  started_at INTEGER,
  completed_at INTEGER,
  rev INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  data_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_flight_invocation_gen ON flight(invocation_id, generation DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_flight_updated ON flight(updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_flight_time ON flight(${SPINE_FLIGHT_TIME_SQL} DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_flight_state_updated ON flight(state, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_flight_target_updated ON flight(target_actor_id, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_flight_target_state ON flight(target_actor_id, state, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_flight_requester ON flight(requester_id, id);

CREATE TABLE IF NOT EXISTS delivery (
  id TEXT PRIMARY KEY,
  message_id TEXT,
  invocation_id TEXT,
  target_id TEXT NOT NULL,
  target_node_id TEXT,
  transport TEXT NOT NULL,
  status TEXT NOT NULL,
  lease_owner TEXT,
  lease_generation INTEGER NOT NULL DEFAULT 0,
  lease_expires_at INTEGER,
  next_attempt_at INTEGER,
  rev INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  data_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_delivery_updated ON delivery(updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_delivery_target_updated ON delivery(target_id, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_delivery_target_status ON delivery(target_id, status, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_flight_recover_terminalReport ON flight(state, updated_at DESC, id DESC) WHERE json_extract(data_json, '$.metadata.terminalReport.status') = 'pending';
CREATE INDEX IF NOT EXISTS idx_flight_recover_resultReply ON flight(state, updated_at DESC, id DESC) WHERE json_extract(data_json, '$.metadata.resultReply.status') = 'pending';
CREATE INDEX IF NOT EXISTS idx_flight_recover_promotion ON flight(state, updated_at DESC, id DESC) WHERE (json_extract(data_json, '$.metadata.workPromotion.status') = 'pending' OR json_extract(data_json, '$.metadata.workPromotionPending') = 1);
CREATE INDEX IF NOT EXISTS idx_delivery_agent ON delivery(status, updated_at DESC, id DESC) WHERE json_extract(data_json, '$.targetKind') = 'agent';
CREATE INDEX IF NOT EXISTS idx_delivery_peer ON delivery(status, updated_at DESC, id DESC) WHERE transport = 'peer_broker';
CREATE INDEX IF NOT EXISTS idx_delivery_status_updated ON delivery(status, updated_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_delivery_status_lease ON delivery(status, lease_expires_at, id);
CREATE INDEX IF NOT EXISTS idx_delivery_invocation ON delivery(invocation_id, id) WHERE invocation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_delivery_message ON delivery(message_id, id) WHERE message_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS decision (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  actor_id TEXT,
  flight_id TEXT,
  conversation_id TEXT,
  default_action TEXT,
  decided_by TEXT,
  decided_at INTEGER,
  decided_without_operator INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  rev INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  data_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_decision_created ON decision(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_decision_time ON decision(${SPINE_DECISION_TIME_SQL} DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_decision_status_created ON decision(status, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_decision_flight ON decision(flight_id, created_at DESC, id DESC) WHERE flight_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_decision_without_op ON decision(decided_without_operator, decided_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS grant (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  status TEXT NOT NULL,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER,
  revoked_at INTEGER,
  rev INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  data_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_grant_subject_id ON grant(subject_id, id);
CREATE INDEX IF NOT EXISTS idx_grant_subject_status ON grant(subject_id, status, id);
CREATE INDEX IF NOT EXISTS idx_grant_kind_status ON grant(kind, status, id);
CREATE INDEX IF NOT EXISTS idx_grant_status_id ON grant(status, id);
CREATE INDEX IF NOT EXISTS idx_grant_status_expires ON grant(status, expires_at, id);

CREATE TABLE IF NOT EXISTS request_receipt (
  requester_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  request_id TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  seq INTEGER NOT NULL,
  coll TEXT NOT NULL,
  record_id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  result_json TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (requester_id, operation, request_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_request_receipt_seq ON request_receipt(seq);
CREATE INDEX IF NOT EXISTS idx_request_receipt_created ON request_receipt(created_at);

CREATE TABLE IF NOT EXISTS show (
  id TEXT PRIMARY KEY,
  conversation_id TEXT,
  actor_id TEXT NOT NULL,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  rev INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  data_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_show_created ON show(created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_show_conversation ON show(conversation_id, created_at DESC, id DESC) WHERE conversation_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS quota_observation (
  id TEXT PRIMARY KEY,
  provider_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  observed_at INTEGER NOT NULL,
  rev INTEGER NOT NULL,
  data_json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_quota_time ON quota_observation(observed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_quota_provider_time ON quota_observation(provider_id, observed_at DESC, id DESC);

-- Peer replication (outside the sequenced log). One cursor per trusted peer,
-- and a read-only mirror of that peer's shared records keyed by origin node.
-- Rows here never reach this node's own change stream.
-- Preview only. The broker continues to own work in its existing store.
CREATE TABLE IF NOT EXISTS work (
  id TEXT PRIMARY KEY, authority_node_id TEXT NOT NULL, share_mode TEXT NOT NULL,
  status TEXT NOT NULL, conversation_id TEXT, updated_at INTEGER NOT NULL,
  rev INTEGER NOT NULL, data_json TEXT NOT NULL
    CHECK (json_extract(data_json,'$.id') IS id
      AND json_extract(data_json,'$.authorityNodeId') IS authority_node_id
      AND json_extract(data_json,'$.shareMode') IS share_mode
      AND json_type(data_json,'$.needs') IS NULL AND json_type(data_json,'$.feedsBackTo') IS NULL)
);
CREATE INDEX IF NOT EXISTS work_recent ON work(updated_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS work_status ON work(status,updated_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS work_conversation ON work(conversation_id,updated_at DESC,id DESC) WHERE conversation_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS work_event (
  id TEXT PRIMARY KEY, work_id TEXT NOT NULL, created_at INTEGER NOT NULL,
  rev INTEGER NOT NULL, data_json TEXT NOT NULL
    CHECK (json_extract(data_json,'$.workId') IS work_id AND json_extract(data_json,'$.id') IS id)
);
CREATE INDEX IF NOT EXISTS work_event_recent ON work_event(created_at DESC,id DESC);
CREATE INDEX IF NOT EXISTS work_history ON work_event(work_id,created_at DESC,id DESC);
CREATE TABLE IF NOT EXISTS work_edge (
  source_id TEXT NOT NULL REFERENCES work(id), kind TEXT NOT NULL CHECK(kind IN ('needs','feedsBackTo')),
  target_id TEXT NOT NULL, PRIMARY KEY(source_id,kind,target_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS work_dependants ON work_edge(target_id,kind,source_id);

CREATE TABLE IF NOT EXISTS peer_enrollment (
  peer_node_id TEXT PRIMARY KEY, enrollment_token INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS adapter_handoff (
  origin_node_id TEXT NOT NULL, cursor TEXT NOT NULL,
  PRIMARY KEY(origin_node_id,cursor)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS adapter_cursor (
  origin_node_id TEXT NOT NULL, scope TEXT NOT NULL, cursor TEXT NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY(origin_node_id,scope)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS peer_mirror_log (
  mirror_seq INTEGER PRIMARY KEY AUTOINCREMENT, origin_node_id TEXT NOT NULL,
  coll TEXT, id TEXT, op TEXT NOT NULL CHECK(op IN ('put','del','origin_reset'))
);
CREATE TABLE IF NOT EXISTS peer_cursor (
  peer_node_id TEXT PRIMARY KEY,
  store_id TEXT NOT NULL,
  store_epoch INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  sync_gen INTEGER NOT NULL,
  synced INTEGER NOT NULL CHECK (synced IN (0, 1)),
  resyncs INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  replicated_set_hash TEXT
);

CREATE TABLE IF NOT EXISTS peer_mirror (
  origin_node_id TEXT NOT NULL,
  coll TEXT NOT NULL,
  id TEXT NOT NULL,
  store_id TEXT NOT NULL,
  store_epoch INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  rev INTEGER NOT NULL,
  deleted INTEGER NOT NULL CHECK (deleted IN (0, 1)),
  sync_gen INTEGER NOT NULL,
  conversation_id TEXT,
  created_at INTEGER NOT NULL,
  received_at INTEGER NOT NULL,
  data_json TEXT,
  PRIMARY KEY (origin_node_id, coll, id)
) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS mirror_insert AFTER INSERT ON peer_mirror BEGIN
  INSERT INTO peer_mirror_log(origin_node_id,coll,id,op)
  VALUES(NEW.origin_node_id,NEW.coll,NEW.id,CASE NEW.deleted WHEN 1 THEN 'del' ELSE 'put' END);
END;
CREATE TRIGGER IF NOT EXISTS mirror_update AFTER UPDATE ON peer_mirror BEGIN
  INSERT INTO peer_mirror_log(origin_node_id,coll,id,op)
  VALUES(NEW.origin_node_id,NEW.coll,NEW.id,CASE NEW.deleted WHEN 1 THEN 'del' ELSE 'put' END);
END;
CREATE TRIGGER IF NOT EXISTS mirror_delete AFTER DELETE ON peer_mirror BEGIN
  INSERT INTO peer_mirror_log(origin_node_id,coll,id,op) VALUES(OLD.origin_node_id,OLD.coll,OLD.id,'del');
END;
CREATE INDEX IF NOT EXISTS idx_peer_mirror_origin_key ON peer_mirror(origin_node_id,id,created_at DESC,coll);
CREATE INDEX IF NOT EXISTS idx_peer_mirror_key ON peer_mirror(id,created_at DESC,origin_node_id,coll);
CREATE INDEX IF NOT EXISTS idx_peer_mirror_recent ON peer_mirror(created_at DESC, origin_node_id, id, coll);
CREATE INDEX IF NOT EXISTS idx_peer_mirror_summary ON peer_mirror(origin_node_id,coll,received_at) WHERE deleted = 0;
CREATE INDEX IF NOT EXISTS idx_peer_mirror_live ON peer_mirror(created_at DESC, origin_node_id, id, coll) WHERE deleted = 0;
CREATE INDEX IF NOT EXISTS idx_peer_mirror_origin ON peer_mirror(origin_node_id,created_at DESC,id,coll);
CREATE INDEX IF NOT EXISTS idx_peer_mirror_coll ON peer_mirror(coll,created_at DESC,origin_node_id,id);
CREATE INDEX IF NOT EXISTS idx_peer_mirror_thread ON peer_mirror(conversation_id,created_at DESC,origin_node_id,id,coll) WHERE conversation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_peer_mirror_origin_gen ON peer_mirror(origin_node_id, sync_gen);
CREATE INDEX IF NOT EXISTS idx_peer_mirror_conversation ON peer_mirror(conversation_id, coll, created_at, origin_node_id, id) WHERE conversation_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS thread_event (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  authority_node_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kind TEXT NOT NULL,
  actor_id TEXT,
  ts INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  notification_json TEXT,
  UNIQUE (conversation_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_thread_event_conv_seq ON thread_event(conversation_id, seq DESC);
CREATE INDEX IF NOT EXISTS idx_thread_event_retention ON thread_event(ts, conversation_id, seq, id);

CREATE TABLE IF NOT EXISTS message_reaction (
  message_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  emoji TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (message_id, actor_id, emoji)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_message_reaction_message ON message_reaction(message_id);
CREATE INDEX IF NOT EXISTS idx_message_reaction_actor ON message_reaction(actor_id);
`;

/** The first non-empty string of the work links `invocationWorkId()` reads, in the same order. */
export const SPINE_INVOCATION_WORK_ID_SQL = "COALESCE(" + [
  "$.collaborationRecordId", "$.metadata.collaborationRecordId", "$.metadata.workId",
  "$.context.collaborationRecordId", "$.context.collaboration.recordId",
].map(path => `CASE WHEN json_type(data_json,'${path}') = 'text' THEN NULLIF(trim(json_extract(data_json,'${path}')),'') END`)
  .join(", ") + ")";

/** The Ready flag `taskReadyOf()` reads. Coordination queries repeat this predicate verbatim. */
export const SPINE_FLIGHT_READY_SQL = "json_extract(data_json,'$.metadata.ready.state') = 'ready'";

/** A chat's activity time: its last message, else its creation. */
export const SPINE_CONVERSATION_ACTIVITY_SQL = "(CASE WHEN last_message_at > 0 THEN last_message_at ELSE created_at END)";

/** Mirrored rows carry no columns for these times, so the index reads them from the record. */
export const SPINE_MIRROR_CHAT_ACTIVITY_SQL = "(CASE"
  + " WHEN json_type(data_json,'$.lastMessageAt') = 'integer' AND json_extract(data_json,'$.lastMessageAt') > 0 THEN json_extract(data_json,'$.lastMessageAt')"
  + " WHEN json_type(data_json,'$.createdAt') = 'integer' AND json_extract(data_json,'$.createdAt') > 0 THEN json_extract(data_json,'$.createdAt')"
  + " ELSE 0 END)";
export const SPINE_MIRROR_WORK_ACTIVITY_SQL = "(CASE"
  + " WHEN json_type(data_json,'$.updatedAt') = 'integer' AND json_extract(data_json,'$.updatedAt') >= 0 THEN json_extract(data_json,'$.updatedAt')"
  + " ELSE created_at END)";

/** The Work group of a mirrored item, from the only field a peer shares about its state. */
export const spineMirrorWorkGroupSql = (row: string) =>
  `CASE json_extract(${row}.data_json,'$.status') WHEN 'done' THEN 'done' WHEN 'cancelled' THEN 'done'
    WHEN 'waiting' THEN 'blocked' ELSE 'working' END`;

/** Asks not linked to a work item, kept by the writer's triggers on `invocation`. */
export const SPINE_UNLINKED_INVOCATION_COUNT =
  "SELECT unlinked_invocation_count AS n FROM store_meta WHERE singleton = 1";

const SPINE_COORDINATION_INDEX_DDL = `
CREATE INDEX IF NOT EXISTS idx_invocation_work ON invocation(work_id, created_at DESC, id DESC) WHERE work_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_invocation_unlinked ON invocation(created_at DESC, id DESC) WHERE work_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_invocation_message ON invocation(message_id) WHERE message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_flight_ready ON flight(updated_at DESC, id DESC) WHERE ${SPINE_FLIGHT_READY_SQL};
CREATE INDEX IF NOT EXISTS idx_conversation_activity ON conversation(${SPINE_CONVERSATION_ACTIVITY_SQL} DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_peer_mirror_chat_activity ON peer_mirror(${SPINE_MIRROR_CHAT_ACTIVITY_SQL} DESC, origin_node_id DESC, id DESC)
  WHERE deleted = 0 AND coll = 'conversation';
CREATE INDEX IF NOT EXISTS idx_peer_mirror_work_activity ON peer_mirror(${SPINE_MIRROR_WORK_ACTIVITY_SQL} DESC, origin_node_id DESC, id DESC)
  WHERE deleted = 0 AND coll = 'work';
`;

type StoreMetaRow = {
  node_id: string;
  store_id: string;
  store_epoch: number;
  schema_version: number;
  min_retained_seq: number;
};

/**
 * Read-only preflight guard that MUST run before persistent writer pragmas
 * (e.g. `PRAGMA journal_mode = WAL`) or schema DDL so an older binary leaves
 * a newer-schema store completely untouched on disk.
 */
export function preflightSpineSchemaVersion(db: ControlPlaneSqliteDatabase): void {
  const anyTable = db
    .query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1")
    .get();
  if (!anyTable) {
    return;
  }
  let row: { schema_version: unknown } | null = null;
  try {
    row = db.query<{ schema_version: unknown }>("SELECT schema_version FROM store_meta WHERE singleton = 1").get();
  } catch (error) {
    throw new SpineError(
      503,
      "schema_version_unsupported",
      `Existing Spine store has unreadable store_meta.schema_version (${error instanceof Error ? error.message : String(error)}); refusing to open.`,
    );
  }
  if (!row || typeof row.schema_version !== "number" || !Number.isInteger(row.schema_version)) {
    throw new SpineError(
      503,
      "schema_version_unsupported",
      "Existing Spine store is missing a valid store_meta.schema_version; refusing to open.",
    );
  }
  if (row.schema_version > SPINE_SCHEMA_VERSION) {
    throw new SpineError(
      503,
      "schema_version_unsupported",
      `Spine store schema_version ${row.schema_version} is newer than supported ${SPINE_SCHEMA_VERSION}. Upgrade Scout before opening this store.`,
      { found: row.schema_version, supported: SPINE_SCHEMA_VERSION },
    );
  }
}

export function initializeSpineSchema(
  db: ControlPlaneSqliteDatabase,
  options: { nodeId?: string; storeId?: string; storeEpoch?: number } = {},
): SpineHead {
  preflightSpineSchemaVersion(db);
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(SPINE_SCHEMA_DDL);
    initializeRegistryCounts(db);

    // Idempotent additive column migrations for existing v1 stores.
    const metaCols = db.query<{ name: string }>("PRAGMA table_info(store_meta)").all();
    if (!metaCols.some((c) => c.name === "journal_sync_json")) {
      db.exec("ALTER TABLE store_meta ADD COLUMN journal_sync_json TEXT;");
    }
    if (!metaCols.some((c) => c.name === "peer_sync_gen")) {
      db.exec("ALTER TABLE store_meta ADD COLUMN peer_sync_gen INTEGER NOT NULL DEFAULT 0;");
    }
    if (!metaCols.some(c => c.name === "visibility_epoch")) {
      db.exec("ALTER TABLE store_meta ADD COLUMN visibility_epoch INTEGER NOT NULL DEFAULT 0");
    }
    // Virtual columns also index rows written before this preview upgrade.
    for (const [table, column, field] of [
      ["work", "project_id", "projectId"], ["peer_mirror", "work_id", "workId"],
    ] as const) {
      const columns = db.query<{ name: string }>(`PRAGMA table_xinfo(${table})`).all();
      if (!columns.some(c => c.name === column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT GENERATED ALWAYS AS (json_extract(data_json,'$.${field}')) VIRTUAL`);
      }
    }
    db.exec(`CREATE INDEX IF NOT EXISTS work_project ON work(project_id,updated_at DESC,id DESC) WHERE project_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS idx_peer_mirror_work ON peer_mirror(work_id,created_at DESC,origin_node_id,id,coll) WHERE work_id IS NOT NULL;`);
    // Coordination reads join an ask to its work item without scanning every ask.
    const invocationColumns = db.query<{ name: string }>("PRAGMA table_xinfo(invocation)").all();
    if (!invocationColumns.some(c => c.name === "work_id")) {
      db.exec(`ALTER TABLE invocation ADD COLUMN work_id TEXT GENERATED ALWAYS AS (${SPINE_INVOCATION_WORK_ID_SQL}) VIRTUAL`);
    }
    db.exec(SPINE_COORDINATION_INDEX_DDL);
    installSessionIndex(db);
    // Domain writes follow their log insert in the same transaction. Parent
    // arrival also invalidates snapshots: children may have arrived first.
    const parentFields = ["authorityNodeId", "shareMode"];
    const childFields = [...parentFields, "conversationId", "workId"];
    for (const [table, fields] of Object.entries({
      conversation: parentFields, work: parentFields, actor: ["authorityNodeId"],
      message: ["originNodeId", "conversationId"], work_event: childFields,
      show: childFields, decision: [...childFields, "kind"],
    })) {
      const changed = fields
        .map(key => `json_type(OLD.data_json,'$.${key}') IS NOT json_type(NEW.data_json,'$.${key}')
          OR json_extract(OLD.data_json,'$.${key}') IS NOT json_extract(NEW.data_json,'$.${key}')`)
        .join(" OR ");
      const invalidate = "UPDATE store_meta SET visibility_epoch = COALESCE((SELECT seq FROM log WHERE seq >= 0 ORDER BY seq DESC LIMIT 1), visibility_epoch) WHERE singleton = 1;";
      db.exec(`DROP TRIGGER IF EXISTS visibility_update_${table};
        CREATE TRIGGER visibility_update_${table} AFTER UPDATE OF data_json ON ${table}
        WHEN ${changed} BEGIN ${invalidate} END;`);
      if (table === "conversation" || table === "work") {
        db.exec(`CREATE TRIGGER IF NOT EXISTS visibility_insert_${table} AFTER INSERT ON ${table}
          WHEN NEW.share_mode = 'shared'
          BEGIN ${invalidate} END;`);
      }
    }
    db.exec(`CREATE TRIGGER IF NOT EXISTS work_local_insert BEFORE INSERT ON work
      WHEN NEW.authority_node_id != (SELECT node_id FROM store_meta WHERE singleton=1)
      BEGIN SELECT RAISE(ABORT, 'Foreign work authority'); END;
      CREATE TRIGGER IF NOT EXISTS work_local_update BEFORE UPDATE ON work
      WHEN NEW.authority_node_id != (SELECT node_id FROM store_meta WHERE singleton=1)
      BEGIN SELECT RAISE(ABORT, 'Foreign work authority'); END;`);
    const cursorCols = db.query<{ name: string }>("PRAGMA table_info(peer_cursor)").all();
    // A scalar adapter bookmark has no safe scope; discard rather than
    // guessing which board it covered. The adapter will replay by version.
    if (cursorCols.some(c => c.name === "opaque_cursor")) {
      db.exec("ALTER TABLE peer_cursor DROP COLUMN opaque_cursor");
    }
    if (!cursorCols.some((c) => c.name === "replicated_set_hash")) {
      db.exec("ALTER TABLE peer_cursor ADD COLUMN replicated_set_hash TEXT;");
    }

    const existing = db.query<StoreMetaRow>(SPINE_STORE_META_SQL).get();

    if (!existing) {
      const nodeId = options.nodeId?.trim() || `node_${randomUUID()}`;
      const storeId = options.storeId?.trim() || `store_${randomUUID()}`;
      const storeEpoch = options.storeEpoch ?? 1;
      db.query(
        "INSERT INTO store_meta (singleton, node_id, store_id, store_epoch, schema_version, min_retained_seq) VALUES (1, ?1, ?2, ?3, ?4, 0)",
      ).run(nodeId, storeId, storeEpoch, SPINE_SCHEMA_VERSION);
    }

    if (existing && existing.schema_version < SPINE_SCHEMA_VERSION) {
      db.query("UPDATE store_meta SET schema_version = ?1 WHERE singleton = 1").run(SPINE_SCHEMA_VERSION);
    }
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  return readSpineHead(db);
}

export function readSpineHead(db: ControlPlaneSqliteDatabase): SpineHead {
  const meta = db.query<StoreMetaRow>(SPINE_STORE_META_SQL).get();
  if (!meta) {
    throw new Error("spine store_meta row is missing");
  }
  const latest = db.query<{ seq: number | null }>(SPINE_HEAD_LOG_SQL).get();
  return {
    nodeId: meta.node_id,
    storeId: meta.store_id,
    storeEpoch: meta.store_epoch,
    seq: latest?.seq ?? meta.min_retained_seq,
    minSeq: meta.min_retained_seq,
    schemaVersion: meta.schema_version,
  };
}


export const registryCountsSql = "SELECT actors, agents, endpoints, conversations FROM registry_counts WHERE singleton = 1";
export type RegistryCounts = Record<"actors" | "agents" | "endpoints" | "conversations", number>;

// Spine stores two independently optional legacy records in one actor row.
// Native rows lacking both halves follow spineRecordToActorAndAgent.
function halves(row: string) {
  const actor = "(json_type(" + row + "data_json, '$._legacyActor') IS 'object')";
  const agent = "(json_type(" + row + "data_json, '$._legacyAgent') IS 'object')";
  return {
    actors: `(${actor} OR (NOT ${agent} AND ${row}kind <> 'agent'))`,
    agents: `(${agent} OR (NOT ${actor} AND ${row}kind = 'agent'))`,
  };
}

const flags = halves("");
export const registrySeedPages = {
  actor: `SELECT id, ${flags.actors} AS actors, ${flags.agents} AS agents FROM actor WHERE id > ?1 ORDER BY id LIMIT 512`,
  endpoint: "SELECT id FROM endpoint WHERE id > ?1 ORDER BY id LIMIT 512",
  conversation: "SELECT id FROM conversation WHERE id > ?1 ORDER BY id LIMIT 512",
};

// Called under the schema migration write lock. Only the first upgrade reads
// existing rows. Subsequent probes are one primary-key read even during churn.
export function initializeRegistryCounts(db: ControlPlaneSqliteDatabase) {
  db.exec(`CREATE TABLE IF NOT EXISTS registry_counts (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1), actors INTEGER NOT NULL,
    agents INTEGER NOT NULL, endpoints INTEGER NOT NULL, conversations INTEGER NOT NULL
  )`);
  if (db.query(registryCountsSql).get()) return;
  initializeRetiredActors(db);
  const counts = { actors: 0, agents: 0, endpoints: 0, conversations: 0 };
  for (const table of ["actor", "endpoint", "conversation"] as const) {
    const page = db.query<{ id: string; actors: number; agents: number }>(registrySeedPages[table]);
    let after = "";
    while (true) {
      const rows = page.all(after);
      if (table === "actor") {
        for (const row of rows) {
          counts.actors += row.actors;
          counts.agents += row.agents;
        }
      } else counts[table === "endpoint" ? "endpoints" : "conversations"] += rows.length;
      if (rows.length < 512) break;
      after = rows[rows.length - 1].id;
    }
  }
  db.query("INSERT INTO registry_counts VALUES (1, ?1, ?2, ?3, ?4)")
    .run(counts.actors, counts.agents, counts.endpoints, counts.conversations);
  const before = halves("OLD."), after = halves("NEW.");
  db.exec(`
    CREATE TRIGGER registry_actor_add AFTER INSERT ON actor BEGIN
      UPDATE registry_counts SET actors=actors+${after.actors}, agents=agents+${after.agents} WHERE singleton=1;
    END;
    CREATE TRIGGER registry_actor_remove AFTER DELETE ON actor BEGIN
      UPDATE registry_counts SET actors=actors-${before.actors}, agents=agents-${before.agents} WHERE singleton=1;
    END;
    CREATE TRIGGER registry_actor_change AFTER UPDATE OF data_json,kind ON actor BEGIN
      UPDATE registry_counts SET actors=actors+${after.actors}-${before.actors},
        agents=agents+${after.agents}-${before.agents} WHERE singleton=1;
    END;`);
  for (const table of ["endpoint", "conversation"]) {
    db.exec(`CREATE TRIGGER registry_${table}_add AFTER INSERT ON ${table} BEGIN
        UPDATE registry_counts SET ${table}s=${table}s+1 WHERE singleton=1;
      END;
      CREATE TRIGGER registry_${table}_remove AFTER DELETE ON ${table} BEGIN
        UPDATE registry_counts SET ${table}s=${table}s-1 WHERE singleton=1;
      END;`);
  }
}

// The log can be compacted. Keep just the retired keys after that point.
export const retiredActorPage = "SELECT id FROM retired_actor WHERE id > ?1 ORDER BY id LIMIT 512";
export const actorLogPage = "SELECT id, op FROM log WHERE coll = 'actor' AND id > ?1 ORDER BY id, seq DESC LIMIT 512";

function initializeRetiredActors(db: ControlPlaneSqliteDatabase) {
  db.exec("CREATE TABLE IF NOT EXISTS retired_actor (id TEXT PRIMARY KEY)");
  // The first occurrence per id is its latest retained operation. Skipping
  // duplicates at a page boundary is intentional.
  const page = db.query<{ id: string; op: string }>(actorLogPage);
  let after = "";
  while (true) {
    const rows = page.all(after);
    const retired = rows.filter((row, i) => row.op === "del" && row.id !== rows[i - 1]?.id);
    if (retired.length) db.query("INSERT OR IGNORE INTO retired_actor SELECT value FROM json_each(?1)")
      .run(JSON.stringify(retired.map(r => r.id)));
    if (rows.length < 512) break;
    after = rows[rows.length - 1].id;
  }
  db.exec(`CREATE TRIGGER track_retired_actor AFTER INSERT ON log WHEN NEW.coll='actor' AND NEW.op='del' BEGIN
      INSERT OR IGNORE INTO retired_actor VALUES (NEW.id);
    END;
    CREATE TRIGGER clear_retired_actor AFTER INSERT ON log WHEN NEW.coll='actor' AND NEW.op='put' BEGIN
      DELETE FROM retired_actor WHERE id=NEW.id;
    END;`);
}
