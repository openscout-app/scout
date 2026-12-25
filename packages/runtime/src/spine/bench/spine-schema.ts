/**
 * Hard Kernel reference schema and indexed read/write primitives for Wave 0
 * benchmarking and invariant verification.
 *
 * Implements the single-store WAL SQLite layout:
 * - Zero-payload monotonic `log` table + join-on-read (< 64 KiB inline cap)
 * - `WITHOUT ROWID` clustered `message(conversation_id, seq)` thread layout
 * - Content-addressed external blobs for bodies > 64 KiB (`body_ref_only = 1`)
 * - Atomic `BEGIN IMMEDIATE` single-writer append with `request_receipt` idempotency
 * - Hard response page cap (<= 256 KiB) on bounded collection reads
 */
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExplainedQuery } from "./query-plan.js";
import { SPINE_SCHEMA_VERSION } from "../types.js";

export { SPINE_SCHEMA_VERSION };
export const INLINE_BODY_MAX_BYTES = 64 * 1024; // 64 KiB inline threshold
export const MAX_PAGE_RESPONSE_BYTES = 256 * 1024; // 256 KiB hard wire cap
export const BODY_PREVIEW_MAX_BYTES = 180;
/** Maximum sequence representable losslessly in JSON and JavaScript Numbers (`Number.MAX_SAFE_INTEGER`). */
export const MAX_SAFE_SEQ = Number.MAX_SAFE_INTEGER;

function assertSafeSeq(label: string, value: number, allowZero = false): number {
  const min = allowZero ? 0 : 1;
  if (!Number.isSafeInteger(value) || value < min || value > MAX_SAFE_SEQ) {
    throw new RangeError(
      `${label} must be a safe integer in [${min}, ${MAX_SAFE_SEQ}], got ${String(value)}`,
    );
  }
  return value;
}

/**
 * Thrown when a bounded wire response cannot fit within the Hard Kernel's
 * 256 KiB hard ceiling (e.g. an oversized envelope or un-externalized single item).
 */
export class WireBudgetExceededError extends Error {
  readonly actualBytes: number;
  readonly maxBytes: number;

  constructor(message: string, actualBytes: number, maxBytes: number) {
    super(message);
    this.name = "WireBudgetExceededError";
    this.actualBytes = actualBytes;
    this.maxBytes = maxBytes;
  }
}

function clampWireMaxBytes(requested: number): number {
  if (!Number.isFinite(requested)) {
    return MAX_PAGE_RESPONSE_BYTES;
  }
  return Math.min(Math.floor(requested), MAX_PAGE_RESPONSE_BYTES);
}

function assertWithinWireBudget(label: string, json: string, maxBytes: number): number {
  const bytes = Buffer.byteLength(json, "utf8");
  if (bytes > maxBytes) {
    throw new WireBudgetExceededError(
      `${label} serialized payload (${bytes} bytes) exceeds hard wire cap (${maxBytes} bytes)`,
      bytes,
      maxBytes,
    );
  }
  return bytes;
}

export type SpineSyncMode = "NORMAL" | "FULL";

export interface SpineOpenOptions {
  readonly?: boolean;
  syncMode?: SpineSyncMode;
}

export const SPINE_DDL = `
CREATE TABLE IF NOT EXISTS store_meta (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  store_id TEXT NOT NULL,
  store_epoch INTEGER NOT NULL,
  schema_version INTEGER NOT NULL,
  min_retained_seq INTEGER NOT NULL CHECK (typeof(min_retained_seq) = 'integer' AND min_retained_seq >= 1 AND min_retained_seq <= 9007199254740991),
  node_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS log (
  seq INTEGER PRIMARY KEY CHECK (typeof(seq) = 'integer' AND seq >= 1 AND seq <= 9007199254740991),
  ts INTEGER NOT NULL,
  coll TEXT NOT NULL,
  id TEXT NOT NULL,
  rev INTEGER NOT NULL,
  op TEXT NOT NULL,
  idem TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_log_idem ON log(idem) WHERE idem IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_log_coll_id ON log(coll, id, seq DESC);

CREATE TABLE IF NOT EXISTS node (
  id TEXT PRIMARY KEY,
  mesh_id TEXT NOT NULL,
  name TEXT NOT NULL,
  host_name TEXT,
  pubkey_ed25519 TEXT,
  advertise_scope TEXT NOT NULL,
  capabilities_json TEXT NOT NULL,
  last_seen_at INTEGER,
  registered_at INTEGER NOT NULL,
  rev INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS actor (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  display_name TEXT NOT NULL,
  handle TEXT,
  agent_class TEXT,
  wake_policy TEXT,
  home_node_id TEXT,
  authority_node_id TEXT,
  owner_id TEXT,
  metadata_json TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  rev INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_actor_kind_updated ON actor(kind, updated_at DESC, id);

CREATE TABLE IF NOT EXISTS endpoint (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  harness TEXT NOT NULL,
  transport TEXT NOT NULL,
  state TEXT NOT NULL,
  session_id TEXT,
  cwd TEXT,
  capabilities_json TEXT NOT NULL,
  lease_until INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  rev INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_endpoint_actor_lease ON endpoint(actor_id, lease_until DESC);
CREATE INDEX IF NOT EXISTS idx_endpoint_lease ON endpoint(lease_until);

CREATE TABLE IF NOT EXISTS conversation (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  title TEXT NOT NULL,
  visibility TEXT NOT NULL,
  share_mode TEXT NOT NULL,
  authority_node_id TEXT NOT NULL,
  last_seq INTEGER NOT NULL CHECK (typeof(last_seq) = 'integer' AND last_seq >= 0 AND last_seq <= 9007199254740991),
  last_message_id TEXT,
  last_message_at INTEGER NOT NULL,
  message_count INTEGER NOT NULL,
  preview_text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  rev INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_conversation_recent ON conversation(last_seq DESC, id);

CREATE TABLE IF NOT EXISTS member (
  conversation_id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  role TEXT NOT NULL,
  read_seq INTEGER NOT NULL CHECK (typeof(read_seq) = 'integer' AND read_seq >= 0 AND read_seq <= 9007199254740991),
  joined_at INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, actor_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS idx_member_actor ON member(actor_id, conversation_id);

CREATE TABLE IF NOT EXISTS message (
  conversation_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (typeof(seq) = 'integer' AND seq >= 1 AND seq <= 9007199254740991),
  id TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  origin_node_id TEXT NOT NULL,
  class TEXT NOT NULL,
  body TEXT,
  body_bytes INTEGER NOT NULL,
  body_sha256 TEXT,
  body_ref_only INTEGER NOT NULL DEFAULT 0,
  reply_to_message_id TEXT,
  created_at INTEGER NOT NULL,
  rev INTEGER NOT NULL,
  PRIMARY KEY (conversation_id, seq)
) WITHOUT ROWID;
CREATE UNIQUE INDEX IF NOT EXISTS idx_message_id ON message(id);

CREATE TABLE IF NOT EXISTS invocation (
  id TEXT PRIMARY KEY,
  parent_id TEXT,
  requester_id TEXT NOT NULL,
  requester_node_id TEXT NOT NULL,
  target_actor_id TEXT NOT NULL,
  conversation_id TEXT,
  message_id TEXT,
  action TEXT NOT NULL,
  task TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  rev INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_invocation_parent ON invocation(parent_id) WHERE parent_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_invocation_target_created ON invocation(target_actor_id, created_at DESC, id);

CREATE TABLE IF NOT EXISTS flight (
  id TEXT PRIMARY KEY,
  invocation_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  requester_id TEXT NOT NULL,
  target_actor_id TEXT NOT NULL,
  state TEXT NOT NULL,
  next_move_owner TEXT,
  summary TEXT,
  execution_resolution_json TEXT,
  started_at INTEGER,
  updated_at INTEGER NOT NULL,
  completed_at INTEGER,
  rev INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_flight_invocation_gen ON flight(invocation_id, generation DESC);
CREATE INDEX IF NOT EXISTS idx_flight_state_updated ON flight(state, updated_at DESC, id);

CREATE TABLE IF NOT EXISTS delivery (
  id TEXT PRIMARY KEY,
  target_actor_id TEXT NOT NULL,
  message_id TEXT,
  invocation_id TEXT,
  transport TEXT NOT NULL,
  state TEXT NOT NULL,
  lease_owner TEXT,
  lease_generation INTEGER NOT NULL,
  lease_until INTEGER NOT NULL,
  attempt INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  rev INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_delivery_target_state ON delivery(target_actor_id, state, lease_until, id);

CREATE TABLE IF NOT EXISTS decision (
  id TEXT PRIMARY KEY,
  flight_id TEXT,
  requester_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  prompt TEXT NOT NULL,
  options_json TEXT NOT NULL,
  default_action TEXT,
  status TEXT NOT NULL,
  decided_by TEXT,
  decided_action TEXT,
  decided_at INTEGER,
  created_at INTEGER NOT NULL,
  rev INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_decision_status_created ON decision(status, created_at DESC, id);

CREATE TABLE IF NOT EXISTS grant (
  id TEXT PRIMARY KEY,
  subject_id TEXT NOT NULL,
  scope_kind TEXT NOT NULL,
  scope_json TEXT NOT NULL,
  granted_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER,
  revoked_at INTEGER,
  rev INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_grant_subject_active ON grant(subject_id, revoked_at, expires_at);

CREATE TABLE IF NOT EXISTS request_receipt (
  requester_id TEXT NOT NULL,
  operation TEXT NOT NULL,
  request_id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (typeof(seq) = 'integer' AND seq >= 1 AND seq <= 9007199254740991),
  record_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (requester_id, operation, request_id)
) WITHOUT ROWID;
`;

export function openSpineBenchDb(dbPath: string, options: SpineOpenOptions = {}): Database {
  const readonly = options.readonly === true;
  const db = readonly ? new Database(dbPath, { readonly: true }) : new Database(dbPath, { create: true });

  if (readonly) {
    db.exec("PRAGMA query_only = ON; PRAGMA busy_timeout = 5000; PRAGMA mmap_size = 268435456; PRAGMA temp_store = MEMORY;");
    return db;
  }

  const syncMode = options.syncMode ?? "NORMAL";
  db.exec(`
    PRAGMA page_size = 8192;
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = ${syncMode};
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    PRAGMA mmap_size = 268435456;
    PRAGMA temp_store = MEMORY;
  `);
  return db;
}

export function initSpineBenchSchema(
  db: Database,
  meta: {
    storeId: string;
    storeEpoch: number;
    nodeId: string;
    createdAt: number;
  },
): void {
  db.exec(SPINE_DDL);
  db.query(
    `INSERT OR IGNORE INTO store_meta (id, store_id, store_epoch, schema_version, min_retained_seq, node_id, created_at)
     VALUES (1, ?, ?, ?, 1, ?, ?)`,
  ).run(meta.storeId, meta.storeEpoch, SPINE_SCHEMA_VERSION, meta.nodeId, meta.createdAt);
}

/**
 * Write a content-addressed blob atomically under `<blobDir>/<sha256[0..2]>/<sha256>`.
 * Uses write-to-temp + rename so readers never observe a partial blob file.
 * Returns the hex sha256 and exact byte length written.
 */
export function writeContentAddressedBlob(blobDir: string, content: Buffer): { sha256: string; bytes: number; path: string } {
  const sha256 = createHash("sha256").update(content).digest("hex");
  const shardDir = join(blobDir, sha256.slice(0, 2));
  const blobPath = join(shardDir, sha256);
  if (!existsSync(blobPath)) {
    mkdirSync(shardDir, { recursive: true });
    const tmpPath = `${blobPath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
    try {
      writeFileSync(tmpPath, content);
      renameSync(tmpPath, blobPath);
    } catch (error) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup errors
      }
      if (!existsSync(blobPath)) {
        throw error;
      }
    }
  }
  return { sha256, bytes: content.byteLength, path: blobPath };
}

export interface SpineHead {
  storeId: string;
  storeEpoch: number;
  schemaVersion: number;
  minRetainedSeq: number;
  nodeId: string;
  seq: number;
}

export interface SpineMessageRow {
  conversation_id: string;
  seq: number;
  id: string;
  actor_id: string;
  origin_node_id: string;
  class: string;
  body: string | null;
  body_bytes: number;
  body_sha256: string | null;
  body_ref_only: number;
  reply_to_message_id: string | null;
  created_at: number;
  rev: number;
}

export interface SpineConversationRow {
  id: string;
  kind: string;
  title: string;
  visibility: string;
  share_mode: string;
  authority_node_id: string;
  last_seq: number;
  last_message_id: string | null;
  last_message_at: number;
  message_count: number;
  preview_text: string;
  created_at: number;
  rev: number;
}

export interface SpineLogRow {
  seq: number;
  ts: number;
  coll: string;
  id: string;
  rev: number;
  op: string;
  idem: string | null;
}

export interface SpineChangeEnvelope {
  seq: number;
  ts: number;
  coll: string;
  id: string;
  rev: number;
  op: string;
  refOnly: boolean;
  record?: unknown;
}

export interface SpineAppendMessageInput {
  requesterId: string;
  requestId: string;
  conversationId: string;
  messageId: string;
  actorId: string;
  originNodeId: string;
  messageClass: string;
  body: string;
  createdAt: number;
  commitTs: number;
  blobDir?: string;
}

export interface SpineAppendMessageResult {
  seq: number;
  recordId: string;
  deduplicated: boolean;
  bodyRefOnly: boolean;
  bodySha256: string | null;
  bodyBytes: number;
}

export interface SpineBenchQueriesOptions {
  blobDir?: string;
}

/**
 * Single canonical table of indexed read SQL statements shared directly by
 * prepared statements in `SpineBenchQueries` and the `EXPLAIN QUERY PLAN` audit.
 */
export const SPINE_READ_SQL = {
  head: `SELECT m.store_id, m.store_epoch, m.schema_version, m.min_retained_seq, m.node_id,
              COALESCE((SELECT seq FROM log WHERE seq > 0 ORDER BY seq DESC LIMIT 1), 0) AS seq
       FROM store_meta m WHERE m.id = 1`,
  pointReadMessageById: `SELECT conversation_id, seq, id, actor_id, origin_node_id, class,
              body, body_bytes, body_sha256, body_ref_only, reply_to_message_id, created_at, rev
       FROM message WHERE id = ?`,
  pointReadActorById: `SELECT id, kind, display_name, handle, agent_class, wake_policy,
              home_node_id, authority_node_id, owner_id, created_at, updated_at, rev
       FROM actor WHERE id = ?`,
  pointReadFlightById: `SELECT id, invocation_id, generation, requester_id, target_actor_id, state,
              next_move_owner, summary, started_at, updated_at, completed_at, rev
       FROM flight WHERE id = ?`,
  pointReadConversationById: `SELECT id, kind, title, visibility, share_mode, authority_node_id,
              last_seq, last_message_id, last_message_at, message_count, preview_text, created_at, rev
       FROM conversation WHERE id = ?`,
  pointReadMemberByKey: `SELECT conversation_id, actor_id, role, read_seq, joined_at
       FROM member WHERE conversation_id = ? AND actor_id = ?`,
  threadLatestPage: `SELECT conversation_id, seq, id, actor_id, origin_node_id, class,
              body, body_bytes, body_sha256, body_ref_only, reply_to_message_id, created_at, rev
       FROM message
       WHERE conversation_id = ?
       ORDER BY seq DESC
       LIMIT ?`,
  threadKeysetPage: `SELECT conversation_id, seq, id, actor_id, origin_node_id, class,
              body, body_bytes, body_sha256, body_ref_only, reply_to_message_id, created_at, rev
       FROM message
       WHERE conversation_id = ? AND seq < ?
       ORDER BY seq DESC
       LIMIT ?`,
  threadDeepCursor: `SELECT seq FROM message
       WHERE conversation_id = ?
       ORDER BY seq DESC
       LIMIT 1 OFFSET ?`,
  conversationListRecent: `SELECT id, kind, title, visibility, share_mode, authority_node_id,
              last_seq, last_message_id, last_message_at, message_count, preview_text, created_at, rev
       FROM conversation
       ORDER BY last_seq DESC, id ASC
       LIMIT ?`,
  changesCatchup: `SELECT seq, ts, coll, id, rev, op, idem
       FROM log
       WHERE seq > ?
       ORDER BY seq ASC
       LIMIT ?`,
  activeEndpointsForActor: `SELECT id, actor_id, node_id, harness, transport, state, session_id, cwd,
              capabilities_json, lease_until, updated_at, rev
       FROM endpoint
       WHERE actor_id = ? AND lease_until > ?
       ORDER BY lease_until DESC
       LIMIT ?`,
  expiredEndpointLeaseGc: `SELECT id FROM endpoint
       WHERE lease_until <= ?
       ORDER BY lease_until ASC
       LIMIT ?`,
  flightsForInvocation: `SELECT id, generation, state FROM flight
       WHERE invocation_id = ?
       ORDER BY generation DESC
       LIMIT ?`,
  pendingDeliveriesForTarget: `SELECT id, state, lease_until FROM delivery
       WHERE target_actor_id = ? AND state = 'pending' AND lease_until <= ?
       LIMIT ?`,
  openDecisionsRecent: `SELECT id, status, created_at FROM decision
       WHERE status = 'open'
       ORDER BY created_at DESC, id ASC
       LIMIT ?`,
  idempotencyRequestReceiptLookup: `SELECT seq, record_id
       FROM request_receipt
       WHERE requester_id = ? AND operation = ? AND request_id = ?`,
  idempotencyLogIdemLookup: `SELECT seq, id FROM log WHERE idem = ?`,
} as const;

/**
 * Prepared read/write queries representing the Hard Kernel's six wire shapes.
 * All reads run over declared indexes with zero full-table scans.
 */
export class SpineBenchQueries {
  private readonly blobDir?: string;
  private readonly headStmt;
  private readonly headMaxSeqStmt;
  private readonly messageByIdStmt;
  private readonly actorByIdStmt;
  private readonly flightByIdStmt;
  private readonly conversationByIdStmt;
  private readonly memberByKeyStmt;
  private readonly threadLatestPageStmt;
  private readonly threadPageStmt;
  private readonly threadDeepCursorStmt;
  private readonly recentConversationsStmt;
  private readonly changesAfterStmt;
  private readonly activeEndpointsByActorStmt;
  private readonly receiptLookupStmt;
  private readonly logByIdemStmt;
  private readonly insertLogWithSeqStmt;
  private readonly insertMessageStmt;
  private readonly updateConversationHeadStmt;
  private readonly insertReceiptStmt;

  constructor(private readonly db: Database, options: SpineBenchQueriesOptions = {}) {
    this.blobDir = options.blobDir;
    this.headStmt = db.query<{
      store_id: string;
      store_epoch: number;
      schema_version: number;
      min_retained_seq: number;
      node_id: string;
      seq: number;
    }>(SPINE_READ_SQL.head);
    this.headMaxSeqStmt = db.query<{ seq: number }>(
      `SELECT COALESCE((SELECT seq FROM log WHERE seq > 0 ORDER BY seq DESC LIMIT 1), 0) AS seq`,
    );

    this.messageByIdStmt = db.query<SpineMessageRow>(SPINE_READ_SQL.pointReadMessageById);
    this.actorByIdStmt = db.query<Record<string, unknown>>(SPINE_READ_SQL.pointReadActorById);
    this.flightByIdStmt = db.query<Record<string, unknown>>(SPINE_READ_SQL.pointReadFlightById);
    this.conversationByIdStmt = db.query<SpineConversationRow>(SPINE_READ_SQL.pointReadConversationById);
    this.memberByKeyStmt = db.query<{
      conversation_id: string;
      actor_id: string;
      role: string;
      read_seq: number;
      joined_at: number;
    }>(SPINE_READ_SQL.pointReadMemberByKey);
    this.threadLatestPageStmt = db.query<SpineMessageRow>(SPINE_READ_SQL.threadLatestPage);
    this.threadPageStmt = db.query<SpineMessageRow>(SPINE_READ_SQL.threadKeysetPage);
    this.threadDeepCursorStmt = db.query<{ seq: number }>(SPINE_READ_SQL.threadDeepCursor);
    this.recentConversationsStmt = db.query<SpineConversationRow>(SPINE_READ_SQL.conversationListRecent);
    this.changesAfterStmt = db.query<SpineLogRow>(SPINE_READ_SQL.changesCatchup);
    this.activeEndpointsByActorStmt = db.query<Record<string, unknown>>(SPINE_READ_SQL.activeEndpointsForActor);
    this.receiptLookupStmt = db.query<{ seq: number; record_id: string }>(SPINE_READ_SQL.idempotencyRequestReceiptLookup);
    this.logByIdemStmt = db.query<{ seq: number; id: string }>(SPINE_READ_SQL.idempotencyLogIdemLookup);

    this.insertLogWithSeqStmt = db.query(
      `INSERT INTO log (seq, ts, coll, id, rev, op, idem) VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );

    this.insertMessageStmt = db.query(
      `INSERT INTO message (
         conversation_id, seq, id, actor_id, origin_node_id, class,
         body, body_bytes, body_sha256, body_ref_only, reply_to_message_id, created_at, rev
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 1)`,
    );

    this.updateConversationHeadStmt = db.query(
      `UPDATE conversation
       SET last_seq = ?, last_message_id = ?, last_message_at = ?,
           message_count = message_count + 1, preview_text = ?, rev = rev + 1
       WHERE id = ?`,
    );

    this.insertReceiptStmt = db.query(
      `INSERT INTO request_receipt (requester_id, operation, request_id, seq, record_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
  }

  readHead(): SpineHead {
    const row = this.headStmt.get();
    if (!row) {
      throw new Error("store_meta row missing");
    }
    const minRetainedSeq = assertSafeSeq("store_meta.min_retained_seq", row.min_retained_seq, false);
    const seq = assertSafeSeq("head.seq", row.seq, true);
    return {
      storeId: row.store_id,
      storeEpoch: row.store_epoch,
      schemaVersion: row.schema_version,
      minRetainedSeq,
      nodeId: row.node_id,
      seq,
    };
  }

  readMessageById(id: string): SpineMessageRow | null {
    const row = this.messageByIdStmt.get(id);
    if (row) {
      assertSafeSeq("message.seq", row.seq, false);
    }
    return row;
  }

  readActorById(id: string): Record<string, unknown> | null {
    return this.actorByIdStmt.get(id);
  }

  readFlightById(id: string): Record<string, unknown> | null {
    return this.flightByIdStmt.get(id);
  }

  /**
   * Keyset-paginated thread read enforcing the absolute <= 256 KiB hard wire
   * ceiling using exact serialized UTF-8 JSON byte lengths.
   *
   * When `beforeSeq` is `null`/`undefined` (first page), returns the latest
   * messages including `seq = Number.MAX_SAFE_INTEGER`. When `beforeSeq` is
   * provided, validates it as a safe integer and returns messages strictly
   * older (`seq < beforeSeq`).
   */
  readThreadPageJson(
    conversationId: string,
    beforeSeq: number | null = null,
    limit = 50,
    maxBytes = MAX_PAGE_RESPONSE_BYTES,
  ): { json: string; bytes: number; count: number; nextBeforeSeq: number | null; hasMore: boolean } {
    if (beforeSeq !== null) {
      assertSafeSeq("beforeSeq", beforeSeq, false);
    }
    const effectiveMaxBytes = clampWireMaxBytes(maxBytes);
    const envelopeBaseBytes = Buffer.byteLength(
      JSON.stringify({
        conversationId,
        items: [],
        nextBeforeSeq: Number.MAX_SAFE_INTEGER,
        hasMore: false,
      }),
      "utf8",
    );
    if (envelopeBaseBytes > effectiveMaxBytes) {
      throw new WireBudgetExceededError(
        `thread page envelope (${envelopeBaseBytes} bytes) exceeds hard wire cap (${effectiveMaxBytes} bytes)`,
        envelopeBaseBytes,
        effectiveMaxBytes,
      );
    }

    const rows =
      beforeSeq === null
        ? this.threadLatestPageStmt.all(conversationId, limit)
        : this.threadPageStmt.all(conversationId, beforeSeq, limit);
    const itemJsons: string[] = [];
    let itemsBytes = 0;
    let nextBeforeSeq: number | null = null;
    let truncatedByBytes = false;

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      assertSafeSeq("message.seq", row.seq, false);
      let itemJson = JSON.stringify(row);
      let itemBytes = Buffer.byteLength(itemJson, "utf8");
      const sep = itemJsons.length > 0 ? 1 : 0;

      if (envelopeBaseBytes + itemsBytes + sep + itemBytes > effectiveMaxBytes) {
        if (itemJsons.length > 0) {
          truncatedByBytes = true;
          break;
        }
        // Single item exceeds page budget (e.g. heavy JSON escaping); try refOnly metadata first.
        itemJson = JSON.stringify({ ...row, body: null, body_ref_only: 1 });
        itemBytes = Buffer.byteLength(itemJson, "utf8");
        if (envelopeBaseBytes + itemBytes > effectiveMaxBytes) {
          throw new WireBudgetExceededError(
            `thread page single item (${envelopeBaseBytes + itemBytes} bytes) exceeds hard wire cap (${effectiveMaxBytes} bytes)`,
            envelopeBaseBytes + itemBytes,
            effectiveMaxBytes,
          );
        }
      }

      itemJsons.push(itemJson);
      itemsBytes += sep + itemBytes;
      nextBeforeSeq = row.seq;
    }

    const hasMore = truncatedByBytes || rows.length === limit;
    const json = `{"conversationId":${JSON.stringify(conversationId)},"items":[${itemJsons.join(",")}],"nextBeforeSeq":${nextBeforeSeq === null ? "null" : String(nextBeforeSeq)},"hasMore":${hasMore ? "true" : "false"}}`;
    const bytes = assertWithinWireBudget("thread page", json, effectiveMaxBytes);
    return {
      json,
      bytes,
      count: itemJsons.length,
      nextBeforeSeq,
      hasMore,
    };
  }

  findThreadDeepCursor(conversationId: string, offset: number): number | null {
    const row = this.threadDeepCursorStmt.get(conversationId, offset);
    if (!row) {
      return null;
    }
    return assertSafeSeq("message.seq", row.seq, false);
  }

  /**
   * Recent conversations page enforcing the absolute <= 256 KiB hard wire
   * ceiling using exact serialized UTF-8 JSON byte lengths. Throws
   * `WireBudgetExceededError` if even the envelope or first item cannot fit.
   */
  readRecentConversationsJson(
    limit = 100,
    maxBytes = MAX_PAGE_RESPONSE_BYTES,
  ): { json: string; bytes: number; count: number; nextBeforeSeq: number | null; hasMore: boolean } {
    const effectiveMaxBytes = clampWireMaxBytes(maxBytes);
    const envelopeBaseBytes = Buffer.byteLength(
      JSON.stringify({
        items: [],
        nextBeforeSeq: Number.MAX_SAFE_INTEGER,
        hasMore: false,
      }),
      "utf8",
    );
    if (envelopeBaseBytes > effectiveMaxBytes) {
      throw new WireBudgetExceededError(
        `conversation list envelope (${envelopeBaseBytes} bytes) exceeds hard wire cap (${effectiveMaxBytes} bytes)`,
        envelopeBaseBytes,
        effectiveMaxBytes,
      );
    }

    const rows = this.recentConversationsStmt.all(limit);
    const itemJsons: string[] = [];
    let itemsBytes = 0;
    let nextBeforeSeq: number | null = null;
    let truncatedByBytes = false;

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      assertSafeSeq("conversation.last_seq", row.last_seq, true);
      const itemJson = JSON.stringify(row);
      const itemBytes = Buffer.byteLength(itemJson, "utf8");
      const sep = itemJsons.length > 0 ? 1 : 0;

      if (envelopeBaseBytes + itemsBytes + sep + itemBytes > effectiveMaxBytes) {
        if (itemJsons.length > 0) {
          truncatedByBytes = true;
          break;
        }
        throw new WireBudgetExceededError(
          `conversation list single item (${envelopeBaseBytes + itemBytes} bytes) exceeds hard wire cap (${effectiveMaxBytes} bytes)`,
          envelopeBaseBytes + itemBytes,
          effectiveMaxBytes,
        );
      }

      itemJsons.push(itemJson);
      itemsBytes += sep + itemBytes;
      nextBeforeSeq = row.last_seq;
    }

    const hasMore = truncatedByBytes || rows.length === limit;
    const json = `{"items":[${itemJsons.join(",")}],"nextBeforeSeq":${nextBeforeSeq === null ? "null" : String(nextBeforeSeq)},"hasMore":${hasMore ? "true" : "false"}}`;
    const bytes = assertWithinWireBudget("conversation list", json, effectiveMaxBytes);
    return {
      json,
      bytes,
      count: itemJsons.length,
      nextBeforeSeq,
      hasMore,
    };
  }

  /**
   * Bounded changes catch-up: walks `log` rows strictly in ascending `seq`
   * order, collapses repeated `(coll, id)` entries by delete-then-reinsert so
   * emitted entries remain strictly monotonic in `seq`, enforces exact
   * serialized UTF-8 JSON bytes <= clamped 256 KiB hard ceiling, and advances
   * `lastSeq` strictly to the contiguous high-water `seq` consumed.
   */
  readChangesJson(
    afterSeq: number,
    limit = 500,
    maxBytes = MAX_PAGE_RESPONSE_BYTES,
  ): { json: string; bytes: number; logRows: number; emitted: number; lastSeq: number; hasMore: boolean } {
    assertSafeSeq("afterSeq", afterSeq, true);
    const effectiveMaxBytes = clampWireMaxBytes(maxBytes);
    const envelopeBaseBytes = Buffer.byteLength(
      JSON.stringify({
        afterSeq,
        lastSeq: Number.MAX_SAFE_INTEGER,
        hasMore: false,
        changes: [],
      }),
      "utf8",
    );
    if (envelopeBaseBytes > effectiveMaxBytes) {
      throw new WireBudgetExceededError(
        `changes catch-up envelope (${envelopeBaseBytes} bytes) exceeds hard wire cap (${effectiveMaxBytes} bytes)`,
        envelopeBaseBytes,
        effectiveMaxBytes,
      );
    }

    const rows = this.changesAfterStmt.all(afterSeq, limit);
    const included = new Map<string, { seq: number; json: string; bytes: number }>();
    let itemsBytes = 0;
    let lastSeq = afterSeq;
    let truncatedByBytes = false;

    for (let i = 0; i < rows.length; i += 1) {
      const row = rows[i]!;
      assertSafeSeq("log.seq", row.seq, false);
      const key = `${row.coll}\u0000${row.id}`;
      let refOnly = false;
      let record: unknown;

      if (row.op !== "delete") {
        if (row.coll === "message") {
          const msg = this.messageByIdStmt.get(row.id);
          if (msg) {
            assertSafeSeq("message.seq", msg.seq, false);
            if (msg.body_ref_only === 1 || msg.body_bytes > INLINE_BODY_MAX_BYTES) {
              refOnly = true;
              record = {
                id: msg.id,
                conversationId: msg.conversation_id,
                seq: msg.seq,
                bodyBytes: msg.body_bytes,
                bodySha256: msg.body_sha256,
              };
            } else {
              record = msg;
            }
          }
        } else if (row.coll === "actor") {
          record = this.actorByIdStmt.get(row.id) ?? undefined;
        } else if (row.coll === "flight") {
          record = this.flightByIdStmt.get(row.id) ?? undefined;
        } else if (row.coll === "conversation") {
          const conv = this.conversationByIdStmt.get(row.id);
          if (conv) {
            assertSafeSeq("conversation.last_seq", conv.last_seq, true);
            record = conv;
          }
        } else if (row.coll === "member") {
          const sep = row.id.includes("\u0000") ? "\u0000" : ":";
          const sepIdx = row.id.indexOf(sep);
          if (sepIdx > 0) {
            const convId = row.id.slice(0, sepIdx);
            const actorId = row.id.slice(sepIdx + 1);
            const mem = this.memberByKeyStmt.get(convId, actorId);
            if (mem) {
              assertSafeSeq("member.read_seq", mem.read_seq, true);
              record = mem;
            }
          }
        } else if (row.coll === "request_receipt") {
          const sep = row.id.includes("\u0000") ? "\u0000" : ":";
          const parts = row.id.split(sep);
          if (parts.length >= 3) {
            const requesterId = parts[0]!;
            const operation = parts[1]!;
            const requestId = parts.slice(2).join(sep);
            const receipt = this.receiptLookupStmt.get(requesterId, operation, requestId);
            if (receipt) {
              assertSafeSeq("request_receipt.seq", receipt.seq, false);
              record = receipt;
            }
          }
        }
      }

      const buildEnvelope = (isRefOnly: boolean, rec: unknown): SpineChangeEnvelope => ({
        seq: row.seq,
        ts: row.ts,
        coll: row.coll,
        id: row.id,
        rev: row.rev,
        op: row.op,
        refOnly: isRefOnly,
        ...(rec !== undefined ? { record: rec } : {}),
      });

      let entryJson = JSON.stringify(buildEnvelope(refOnly, record));
      let entryBytes = Buffer.byteLength(entryJson, "utf8");
      const prev = included.get(key);

      const computeCandidateBytes = (candidateBytes: number): number => {
        if (prev) {
          return itemsBytes - prev.bytes + candidateBytes;
        }
        return itemsBytes + (included.size > 0 ? 1 : 0) + candidateBytes;
      };

      let candidateItemsBytes = computeCandidateBytes(entryBytes);

      if (envelopeBaseBytes + candidateItemsBytes > effectiveMaxBytes) {
        // First downgrade oversized/escaped inline record to minimal refOnly descriptor.
        entryJson = JSON.stringify(buildEnvelope(true, undefined));
        entryBytes = Buffer.byteLength(entryJson, "utf8");
        candidateItemsBytes = computeCandidateBytes(entryBytes);

        if (envelopeBaseBytes + candidateItemsBytes > effectiveMaxBytes) {
          if (included.size > 0) {
            // Stop BEFORE consuming `row.seq` so `lastSeq` stays a contiguous high-water mark.
            truncatedByBytes = true;
            break;
          }
          throw new WireBudgetExceededError(
            `changes catch-up single entry (${envelopeBaseBytes + candidateItemsBytes} bytes) exceeds hard wire cap (${effectiveMaxBytes} bytes)`,
            envelopeBaseBytes + candidateItemsBytes,
            effectiveMaxBytes,
          );
        }
      }

      if (prev) {
        // Delete before set so Map iteration order remains strictly ascending by `seq`.
        included.delete(key);
      }
      included.set(key, { seq: row.seq, json: entryJson, bytes: entryBytes });
      itemsBytes = candidateItemsBytes;
      lastSeq = row.seq;
    }

    const entryJsons: string[] = [];
    for (const item of included.values()) {
      entryJsons.push(item.json);
    }

    const hasMore = truncatedByBytes || rows.length === limit;
    const json = `{"afterSeq":${String(afterSeq)},"lastSeq":${String(lastSeq)},"hasMore":${hasMore ? "true" : "false"},"changes":[${entryJsons.join(",")}]}`;
    const bytes = assertWithinWireBudget("changes catch-up", json, effectiveMaxBytes);
    return {
      json,
      bytes,
      logRows: rows.length,
      emitted: entryJsons.length,
      lastSeq,
      hasMore,
    };
  }

  readActiveEndpointsForActor(actorId: string, nowMs: number, limit = 20): Record<string, unknown>[] {
    return this.activeEndpointsByActorStmt.all(actorId, nowMs, limit);
  }

  lookupReceipt(requesterId: string, operation: string, requestId: string): { seq: number; record_id: string } | null {
    const row = this.receiptLookupStmt.get(requesterId, operation, requestId);
    if (row) {
      assertSafeSeq("request_receipt.seq", row.seq, false);
    }
    return row;
  }

  lookupLogByIdem(idem: string): { seq: number; id: string } | null {
    const row = this.logByIdemStmt.get(idem);
    if (row) {
      assertSafeSeq("log.seq", row.seq, false);
    }
    return row;
  }

  /**
   * Single-writer atomic append transaction (`BEGIN IMMEDIATE`):
   * 0. Externalize bodies > 64 KiB to content-addressed blob storage BEFORE
   *    acquiring the SQLite write lock (zero blob I/O inside the transaction).
   * 1. Check `request_receipt` for idempotent retry
   * 2. Append zero-payload `log` row -> monotonic `seq`
   * 3. Insert `message` row (`body_ref_only = 1` + `body_sha256` when > 64 KiB)
   * 4. Update `conversation` head (`last_seq`, `last_message_id`, `message_count`, `preview_text`)
   * 5. Insert `request_receipt` row
   */
  appendMessageImmediate(input: SpineAppendMessageInput): SpineAppendMessageResult {
    const operation = "message.post";
    const idem = `${input.requesterId}:${operation}:${input.requestId}`;

    // Fast pre-check avoids redundant blob writes on duplicate retries;
    // authoritative check still runs inside BEGIN IMMEDIATE.
    const preExisting = this.receiptLookupStmt.get(input.requesterId, operation, input.requestId);
    if (preExisting) {
      assertSafeSeq("request_receipt.seq", preExisting.seq, false);
      const existingMsg = this.messageByIdStmt.get(preExisting.record_id);
      if (existingMsg) {
        assertSafeSeq("message.seq", existingMsg.seq, false);
      }
      return {
        seq: preExisting.seq,
        recordId: preExisting.record_id,
        deduplicated: true,
        bodyRefOnly: existingMsg?.body_ref_only === 1,
        bodySha256: existingMsg?.body_sha256 ?? null,
        bodyBytes: existingMsg?.body_bytes ?? 0,
      };
    }

    const bodyBuf = Buffer.from(input.body, "utf8");
    const bodyBytes = bodyBuf.byteLength;
    let inlineBody: string | null = input.body;
    let bodySha256: string | null = null;
    let bodyRefOnly = 0;
    let preview = input.body.slice(0, BODY_PREVIEW_MAX_BYTES);

    if (bodyBytes > INLINE_BODY_MAX_BYTES) {
      const targetBlobDir = input.blobDir ?? this.blobDir;
      if (!targetBlobDir) {
        throw new Error(
          `Oversized message body (${bodyBytes} bytes > ${INLINE_BODY_MAX_BYTES} bytes) requires a configured blobDir`,
        );
      }
      const written = writeContentAddressedBlob(targetBlobDir, bodyBuf);
      inlineBody = null;
      bodySha256 = written.sha256;
      bodyRefOnly = 1;
      preview = `[refOnly blob ${written.sha256.slice(0, 12)} (${bodyBytes} B)]`;
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.receiptLookupStmt.get(input.requesterId, operation, input.requestId);
      if (existing) {
        assertSafeSeq("request_receipt.seq", existing.seq, false);
        const existingMsg = this.messageByIdStmt.get(existing.record_id);
        if (existingMsg) {
          assertSafeSeq("message.seq", existingMsg.seq, false);
        }
        this.db.exec("COMMIT");
        return {
          seq: existing.seq,
          recordId: existing.record_id,
          deduplicated: true,
          bodyRefOnly: existingMsg?.body_ref_only === 1,
          bodySha256: existingMsg?.body_sha256 ?? null,
          bodyBytes: existingMsg?.body_bytes ?? 0,
        };
      }

      const headSeq = this.headMaxSeqStmt.get()?.seq ?? 0;
      assertSafeSeq("log.head", headSeq, true);
      if (headSeq >= MAX_SAFE_SEQ) {
        throw new RangeError(`log sequence exhausted at ${headSeq}`);
      }
      const seq = headSeq + 1;

      this.insertLogWithSeqStmt.run(
        seq,
        input.commitTs,
        "message",
        input.messageId,
        1,
        "upsert",
        idem,
      );

      this.insertMessageStmt.run(
        input.conversationId,
        seq,
        input.messageId,
        input.actorId,
        input.originNodeId,
        input.messageClass,
        inlineBody,
        bodyBytes,
        bodySha256,
        bodyRefOnly,
        input.createdAt,
      );

      this.updateConversationHeadStmt.run(
        seq,
        input.messageId,
        input.createdAt,
        preview,
        input.conversationId,
      );

      this.insertReceiptStmt.run(
        input.requesterId,
        operation,
        input.requestId,
        seq,
        input.messageId,
        input.commitTs,
      );

      this.db.exec("COMMIT");
      return {
        seq,
        recordId: input.messageId,
        deduplicated: false,
        bodyRefOnly: bodyRefOnly === 1,
        bodySha256,
        bodyBytes,
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /**
   * Return the full catalog of canonical indexed read queries (directly
   * referencing `SPINE_READ_SQL` so prepared statements and EXPLAIN QUERY PLAN
   * audits can never drift).
   */
  indexedReadQueries(sample: {
    conversationId: string;
    messageId: string;
    actorId: string;
    flightId: string;
    invocationId: string;
    requesterId: string;
    requestId: string;
    idem: string;
    afterSeq: number;
    nowMs: number;
    deepCursorOffset?: number;
  }): ExplainedQuery[] {
    return [
      {
        name: "head",
        sql: SPINE_READ_SQL.head,
        params: [],
      },
      {
        name: "point_read_message_by_id",
        sql: SPINE_READ_SQL.pointReadMessageById,
        params: [sample.messageId],
      },
      {
        name: "point_read_actor_by_id",
        sql: SPINE_READ_SQL.pointReadActorById,
        params: [sample.actorId],
      },
      {
        name: "point_read_flight_by_id",
        sql: SPINE_READ_SQL.pointReadFlightById,
        params: [sample.flightId],
      },
      {
        name: "point_read_conversation_by_id",
        sql: SPINE_READ_SQL.pointReadConversationById,
        params: [sample.conversationId],
      },
      {
        name: "point_read_member_by_key",
        sql: SPINE_READ_SQL.pointReadMemberByKey,
        params: [sample.conversationId, sample.actorId],
      },
      {
        name: "thread_latest_page_50",
        sql: SPINE_READ_SQL.threadLatestPage,
        params: [sample.conversationId, 50],
      },
      {
        name: "thread_keyset_page_50",
        sql: SPINE_READ_SQL.threadKeysetPage,
        params: [sample.conversationId, MAX_SAFE_SEQ, 50],
      },
      {
        name: "thread_deep_cursor",
        sql: SPINE_READ_SQL.threadDeepCursor,
        params: [sample.conversationId, sample.deepCursorOffset ?? 200],
      },
      {
        name: "conversation_list_recent_100",
        sql: SPINE_READ_SQL.conversationListRecent,
        params: [100],
        // The newest page of every conversation: an ordered walk of
        // idx_conversation_recent that stops at the LIMIT.
        allowWalk: true,
      },
      {
        name: "changes_catchup_500",
        sql: SPINE_READ_SQL.changesCatchup,
        params: [sample.afterSeq, 500],
      },
      {
        name: "active_endpoints_for_actor",
        sql: SPINE_READ_SQL.activeEndpointsForActor,
        params: [sample.actorId, sample.nowMs, 20],
      },
      {
        name: "expired_endpoint_lease_gc",
        sql: SPINE_READ_SQL.expiredEndpointLeaseGc,
        params: [sample.nowMs, 200],
      },
      {
        name: "flights_for_invocation_generation_desc",
        sql: SPINE_READ_SQL.flightsForInvocation,
        params: [sample.invocationId, 20],
      },
      {
        name: "pending_deliveries_for_target",
        sql: SPINE_READ_SQL.pendingDeliveriesForTarget,
        params: [sample.actorId, sample.nowMs, 50],
      },
      {
        name: "open_decisions_recent",
        sql: SPINE_READ_SQL.openDecisionsRecent,
        params: [50],
      },
      {
        name: "idempotency_request_receipt_lookup",
        sql: SPINE_READ_SQL.idempotencyRequestReceiptLookup,
        params: [sample.requesterId, "message.post", sample.requestId],
      },
      {
        name: "idempotency_log_idem_lookup",
        sql: SPINE_READ_SQL.idempotencyLogIdemLookup,
        params: [sample.idem],
      },
    ];
  }
}
