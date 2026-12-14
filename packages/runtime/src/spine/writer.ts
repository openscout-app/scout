import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import {
  openRuntimeSqliteDatabase,
  type ControlPlaneSqliteDatabase,
} from "../sqlite-adapter.js";
import { SpineBlobStore } from "./blobs.js";
import { applySpineWriterPragmas, initializeSpineSchema, readSpineHead } from "./schema.js";
import {
  memberCompositeId,
  SPINE_DEFAULT_PREVIEW_CHARS,
  SPINE_INLINE_BODY_LIMIT_BYTES,
  SpineError,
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
} from "./types.js";

type ReceiptRow = { seq: number; coll: SpineCollection; record_id: string; rev: number };
type LogIdemRow = { seq: number; coll: SpineCollection; id: string; rev: number; op: SpineLogOp };
type PrePreparedMessage = {
  bodyInline: string | null;
  bodyBlobSha256: string | null;
  bodyBytes: number;
  previewText: string;
  storedRecord: SpineMessageRecord;
};

export type SpineHeadListener = (seq: number) => void;
export type SpineEndpointGcResult = { deleted: number; deletedIds: string[]; seq: number | null };
export type SpineLogCompactResult = { deleted: number; minRetainedSeq: number };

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

function validateCommand(cmd: SpineCommand): void {
  if (!cmd || typeof cmd !== "object") {
    throw new SpineError(400, "invalid_command", "Command payload must be an object.");
  }
  if (typeof cmd.idem !== "string" || cmd.idem.trim().length === 0) {
    throw new SpineError(400, "invalid_command", "Command requires a non-empty idem key.");
  }
  const { id } = commandMeta(cmd);
  if (typeof id !== "string" || id.trim().length === 0) {
    throw new SpineError(400, "invalid_command", `Command ${cmd.op} requires a non-empty record id.`);
  }
  if (cmd.op === "message.post" && (!cmd.record.conversationId?.trim() || !cmd.record.actorId?.trim())) {
    throw new SpineError(400, "invalid_command", "message.post requires conversationId and actorId.");
  }
  if (cmd.op === "flight.put" && !cmd.record.invocationId?.trim()) {
    throw new SpineError(400, "invalid_command", "flight.put requires invocationId.");
  }
  if (cmd.op === "delivery.claim" && (!cmd.leaseOwner || !Number.isFinite(cmd.leaseExpiresAt))) {
    throw new SpineError(400, "invalid_command", "delivery.claim requires leaseOwner and finite leaseExpiresAt.");
  }
  if (cmd.op === "delivery.settle" && (!Number.isInteger(cmd.expectedGeneration) || cmd.expectedGeneration < 0)) {
    throw new SpineError(400, "invalid_command", "delivery.settle requires non-negative integer expectedGeneration.");
  }
}

function makePreview(body: string): string {
  const collapsed = body.replace(/\s+/g, " ").trim();
  return collapsed.length <= SPINE_DEFAULT_PREVIEW_CHARS ? collapsed : collapsed.slice(0, SPINE_DEFAULT_PREVIEW_CHARS);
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
  private closed = false;

  constructor(options: SpineOpenOptions) {
    this.dbPath = options.dbPath;
    this.inlineBodyLimitBytes = options.inlineBodyLimitBytes ?? SPINE_INLINE_BODY_LIMIT_BYTES;
    const blobsDir = options.blobsDir ?? (options.dbPath === ":memory:" ? null : join(dirname(options.dbPath), "blobs"));
    this.blobs = new SpineBlobStore(blobsDir);
    this.db = openRuntimeSqliteDatabase(options.dbPath, { create: true });
    applySpineWriterPragmas(this.db, options.synchronous ?? "NORMAL");
    const head = initializeSpineSchema(this.db, { nodeId: options.nodeId });
    this.storeId = head.storeId;
    this.storeEpoch = head.storeEpoch;
  }

  head(): SpineHead {
    return readSpineHead(this.db);
  }

  subscribeHead(listener: SpineHeadListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  commit(command: SpineCommand): SpineCommitResult {
    return this.commitBatch([command])[0]!;
  }

  commitBatch(commands: readonly SpineCommand[]): SpineCommitResult[] {
    if (this.closed) throw new Error("SpineWriter is closed.");
    if (commands.length === 0) return [];

    // Phase 1 (outside SQLite tx): validate & offload bodies > inlineBodyLimitBytes to blobs/.
    const preparedMessages = new Map<number, PrePreparedMessage>();
    for (let i = 0; i < commands.length; i += 1) {
      const cmd = commands[i]!;
      validateCommand(cmd);
      if (cmd.op === "message.post") {
        preparedMessages.set(i, this.prepareMessageOutsideTx(cmd.record));
      }
    }

    // Phase 2 (synchronous BEGIN IMMEDIATE ... COMMIT): receipt check + domain write + zero-payload log.
    const results: SpineCommitResult[] = [];
    let highestNewSeq: number | null = null;
    this.inImmediateTx(() => {
      for (let i = 0; i < commands.length; i += 1) {
        const res = this.applyCommandInTx(commands[i]!, preparedMessages.get(i));
        results.push(res);
        if (!res.replayed) highestNewSeq = res.seq;
      }
    });

    if (highestNewSeq !== null) this.notifyHead(highestNewSeq);
    return results;
  }

  gcExpiredEndpoints(now: number = Date.now(), limit = 500): SpineEndpointGcResult {
    if (this.closed) throw new Error("SpineWriter is closed.");
    const deletedIds: string[] = [];
    let lastSeq: number | null = null;

    this.inImmediateTx(() => {
      const expired = this.db.query<{ id: string; rev: number }>(
        "SELECT id, rev FROM endpoint WHERE lease_until IS NOT NULL AND lease_until <= ?1 ORDER BY lease_until ASC, id ASC LIMIT ?2",
      ).all(now, Math.max(1, Math.min(limit, 5000)));
      for (const row of expired) {
        this.db.query("DELETE FROM endpoint WHERE id = ?1").run(row.id);
        this.db.query("INSERT INTO log (ts, coll, id, rev, op, idem) VALUES (?1, 'endpoint', ?2, ?3, 'del', NULL)")
          .run(now, row.id, row.rev + 1);
        lastSeq = this.db.query<{ seq: number }>("SELECT last_insert_rowid() AS seq").get()?.seq ?? lastSeq;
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
      deleted = this.db.query<{ count: number }>("SELECT COUNT(*) AS count FROM log WHERE seq < ?1").get(effective)?.count ?? 0;
      if (deleted > 0) this.db.query("DELETE FROM log WHERE seq < ?1").run(effective);
      minRetainedSeq = Math.max(head.minSeq, effective);
      this.db.query("UPDATE store_meta SET min_retained_seq = ?1 WHERE singleton = 1").run(minRetainedSeq);
    });
    return { deleted, minRetainedSeq };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.listeners.clear();
    this.db.close?.();
  }

  private notifyHead(seq: number): void {
    for (const listener of this.listeners) {
      try { listener(seq); } catch {}
    }
  }

  private inImmediateTx<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const value = fn();
      this.db.exec("COMMIT;");
      return value;
    } catch (error) {
      try { this.db.exec("ROLLBACK;"); } catch {}
      throw error;
    }
  }

  private upsert(table: string, pkCols: readonly string[], row: Record<string, string | number | null>): void {
    const cols = Object.keys(row);
    const sql = cachedUpsertSql(table, pkCols, cols);
    this.db.query(sql).run(...cols.map((c) => row[c]));
  }

  private prepareMessageOutsideTx(record: SpineMessageRecord): PrePreparedMessage {
    if (record.body === null && record.bodyRef) {
      if (!/^[0-9a-f]{64}$/.test(record.bodyRef.sha256) || !Number.isInteger(record.bodyRef.bytes) || record.bodyRef.bytes < 0) {
        throw new SpineError(400, "invalid_command", "bodyRef requires a valid 64-hex sha256 and non-negative integer bytes.");
      }
      return {
        bodyInline: null,
        bodyBlobSha256: record.bodyRef.sha256,
        bodyBytes: record.bodyRef.bytes,
        previewText: "",
        storedRecord: { ...record, body: null, bodyBytes: record.bodyRef.bytes },
      };
    }
    const bodyText = typeof record.body === "string" ? record.body : "";
    const bodyBytes = Buffer.byteLength(bodyText, "utf8");
    const jsonEncodedBytes = Buffer.byteLength(JSON.stringify(bodyText), "utf8");
    const previewText = makePreview(bodyText);
    if (bodyBytes > this.inlineBodyLimitBytes || jsonEncodedBytes > this.inlineBodyLimitBytes) {
      const blob = this.blobs.writeUtf8(bodyText);
      return {
        bodyInline: null,
        bodyBlobSha256: blob.sha256,
        bodyBytes: blob.bytes,
        previewText,
        storedRecord: { ...record, body: null, bodyRef: { refOnly: true, bytes: blob.bytes, sha256: blob.sha256 }, bodyBytes: blob.bytes },
      };
    }
    return {
      bodyInline: bodyText,
      bodyBlobSha256: null,
      bodyBytes,
      previewText,
      storedRecord: { ...record, body: bodyText, bodyBytes },
    };
  }

  private applyCommandInTx(cmd: SpineCommand, preparedMessage?: PrePreparedMessage): SpineCommitResult {
    const requesterId = cmd.requesterId?.trim() || "_idem";
    const requestId = cmd.requestId?.trim() || cmd.idem;
    const now = cmd.ts ?? Date.now();

    const receipt = this.db.query<ReceiptRow>(
      "SELECT seq, coll, record_id, rev FROM request_receipt WHERE requester_id = ?1 AND operation = ?2 AND request_id = ?3",
    ).get(requesterId, cmd.op, requestId);
    if (receipt) {
      return {
        seq: receipt.seq,
        storeId: this.storeId,
        storeEpoch: this.storeEpoch,
        replayed: true,
        coll: receipt.coll,
        id: receipt.record_id,
        rev: receipt.rev,
        record: this.readCurrentRecordInTx(receipt.coll, receipt.record_id),
      };
    }

    const existingLog = this.db.query<LogIdemRow>("SELECT seq, coll, id, rev, op FROM log WHERE idem = ?1").get(cmd.idem);
    if (existingLog) {
      return {
        seq: existingLog.seq,
        storeId: this.storeId,
        storeEpoch: this.storeEpoch,
        replayed: true,
        coll: existingLog.coll,
        id: existingLog.id,
        rev: existingLog.rev,
        record: existingLog.op === "del" ? null : this.readCurrentRecordInTx(existingLog.coll, existingLog.id),
      };
    }

    const { coll, id, logOp } = commandMeta(cmd);
    const currentRev = this.readCurrentRevInTx(coll, id);
    if (cmd.op === "invocation.create" && currentRev > 0 && !cmd.allowExistingId) {
      throw new SpineError(409, "immutable_record", `Invocation ${id} is immutable and already exists.`, { id });
    }

    const plannedDelivery = cmd.op === "delivery.claim"
      ? this.planDeliveryClaimInTx(cmd, now)
      : cmd.op === "delivery.settle"
        ? this.planDeliverySettleInTx(cmd, now)
        : null;

    const nextRev = currentRev + 1;
    this.db.query("INSERT INTO log (ts, coll, id, rev, op, idem) VALUES (?1, ?2, ?3, ?4, ?5, ?6)")
      .run(now, coll, id, nextRev, logOp, cmd.idem);
    const seq = this.db.query<{ seq: number }>("SELECT last_insert_rowid() AS seq").get()!.seq;

    const committedRecord = this.applyDomainInTx(cmd, seq, nextRev, now, preparedMessage, plannedDelivery);

    this.db.query(
      "INSERT INTO request_receipt (requester_id, operation, request_id, seq, coll, record_id, rev, created_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
    ).run(requesterId, cmd.op, requestId, seq, coll, id, nextRev, now);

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
      case "node.del": this.db.query("DELETE FROM node WHERE id = ?1").run(cmd.id); return null;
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
      case "actor.del": this.db.query("DELETE FROM actor WHERE id = ?1").run(cmd.id); return null;
      case "endpoint.put": {
        const r = cmd.record;
        this.upsert("endpoint", ["id"], {
          id: r.id, actor_id: r.actorId, node_id: r.nodeId, transport: r.transport, state: r.state,
          lease_until: r.leaseUntil ?? null, capabilities_json: JSON.stringify(r.capabilities ?? []),
          rev, updated_at: r.updatedAt ?? now, data_json: JSON.stringify(r),
        });
        return r;
      }
      case "endpoint.del": this.db.query("DELETE FROM endpoint WHERE id = ?1").run(cmd.id); return null;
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
        this.db.query("DELETE FROM member WHERE conversation_id = ?1 AND actor_id = ?2").run(cmd.conversationId, cmd.actorId);
        return null;
      case "message.post": return this.writeMessageInTx(cmd, preparedMessage!, seq, rev, now);
      case "invocation.create": {
        const r = cmd.record;
        this.upsert("invocation", ["id"], {
          id: r.id, requester_id: r.requesterId, requester_node_id: r.requesterNodeId,
          target_actor_id: r.targetActorId, target_node_id: r.targetNodeId ?? null,
          parent_id: r.parentId ?? null, conversation_id: r.conversationId ?? null,
          message_id: r.messageId ?? null, action: r.action, created_at: r.createdAt,
          rev, data_json: JSON.stringify(r),
        });
        return r;
      }
      case "flight.put": {
        const r = cmd.record;
        const existing = this.db.query<{ generation: number }>("SELECT generation FROM flight WHERE id = ?1").get(r.id);
        const generation = r.generation ?? existing?.generation ?? 1;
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
    }>("SELECT last_seq, last_message_id, last_message_at, message_count, preview_text, created_at FROM conversation WHERE id = ?1").get(record.id);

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
    cmd: Extract<SpineCommand, { op: "message.post" }>,
    prepared: PrePreparedMessage,
    seq: number,
    rev: number,
    now: number,
  ): SpineRecordObject {
    const rec = prepared.storedRecord;
    const existing = this.db.query<{ conversation_id: string; seq: number }>(
      "SELECT conversation_id, seq FROM message WHERE id = ?1",
    ).get(rec.id);

    let effectiveSeq = seq;
    let isNew = true;
    if (existing) {
      if (!cmd.allowExistingId) {
        throw new SpineError(409, "immutable_record", `Message ${rec.id} already exists.`, { id: rec.id });
      }
      isNew = false;
      effectiveSeq = existing.seq;
      if (existing.conversation_id !== rec.conversationId) {
        this.db.query("DELETE FROM message WHERE conversation_id = ?1 AND seq = ?2")
          .run(existing.conversation_id, existing.seq);
        effectiveSeq = seq;
      }
    }

    const persisted: SpineMessageRecord = { ...rec, seq: effectiveSeq };
    this.upsert("message", ["conversation_id", "seq"], {
      conversation_id: rec.conversationId, seq: effectiveSeq, id: rec.id, actor_id: rec.actorId,
      origin_node_id: rec.originNodeId, msg_class: rec.class, body: prepared.bodyInline,
      body_ref_only: prepared.bodyBlobSha256 ? 1 : 0,
      body_blob_sha256: prepared.bodyBlobSha256, body_bytes: prepared.bodyBytes,
      reply_to_message_id: rec.replyToMessageId ?? null, visibility: rec.visibility, policy: rec.policy,
      created_at: rec.createdAt, rev, data_json: JSON.stringify(persisted),
    });

    if (isNew) {
      const convExists = this.db.query<{ id: string }>("SELECT id FROM conversation WHERE id = ?1").get(rec.conversationId);
      if (convExists) {
        this.db.query(
          "UPDATE conversation SET last_seq = MAX(last_seq, ?2), last_message_id = ?3, last_message_at = MAX(last_message_at, ?4), message_count = message_count + 1, preview_text = ?5, updated_at = ?6 WHERE id = ?1",
        ).run(rec.conversationId, effectiveSeq, rec.id, rec.createdAt, prepared.previewText, now);
      }
    }
    return persisted;
  }

  private planDeliveryClaimInTx(cmd: Extract<SpineCommand, { op: "delivery.claim" }>, now: number): SpineDeliveryRecord {
    const row = this.db.query<{
      status: string; lease_owner: string | null; lease_generation: number; lease_expires_at: number | null; data_json: string;
    }>("SELECT status, lease_owner, lease_generation, lease_expires_at, data_json FROM delivery WHERE id = ?1").get(cmd.id);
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
    }>("SELECT lease_owner, lease_generation, data_json FROM delivery WHERE id = ?1").get(cmd.id);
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
      const sep = id.indexOf("\u0000");
      if (sep < 0) return 0;
      const row = this.db.query<{ rev: number }>("SELECT rev FROM member WHERE conversation_id = ?1 AND actor_id = ?2")
        .get(id.slice(0, sep), id.slice(sep + 1));
      return row?.rev ?? 0;
    }
    const row = this.db.query<{ rev: number }>(`SELECT rev FROM ${coll} WHERE id = ?1`).get(id);
    if (row) return row.rev;
    return this.db.query<{ rev: number }>("SELECT rev FROM log WHERE coll = ?1 AND id = ?2 ORDER BY seq DESC LIMIT 1")
      .get(coll, id)?.rev ?? 0;
  }

  private readCurrentRecordInTx(coll: SpineCollection, id: string): SpineRecordObject | null {
    if (coll === "member") {
      const sep = id.indexOf("\u0000");
      if (sep < 0) return null;
      const row = this.db.query<{ data_json: string }>("SELECT data_json FROM member WHERE conversation_id = ?1 AND actor_id = ?2")
        .get(id.slice(0, sep), id.slice(sep + 1));
      return row ? (JSON.parse(row.data_json) as SpineRecordObject) : null;
    }
    const row = this.db.query<{ data_json: string }>(`SELECT data_json FROM ${coll} WHERE id = ?1`).get(id);
    return row ? (JSON.parse(row.data_json) as SpineRecordObject) : null;
  }
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
