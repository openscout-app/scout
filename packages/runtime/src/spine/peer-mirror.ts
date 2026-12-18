import type { ControlPlaneSqliteDatabase } from "../sqlite-adapter.js";
import { PEER_SHARED_COLLECTIONS } from "./peer-changes.js";
import {
  splitMemberCompositeId,
  type SpineChangeEntry,
  type SpineCollection,
  type SpineRecordObject,
} from "./types.js";
import type { SpineWriter } from "./writer.js";

/**
 * Read-only mirror of trusted peers' shared Spine records, plus one resume
 * cursor per peer. Both live in this node's Spine file, outside the
 * sequenced log: the runtime writes them, but they are never this node's own
 * records and never reach its change stream.
 *
 * A row is keyed by (origin node, collection, id) and remembers the origin
 * store and seq it came from. A replayed entry (same store, seq at or below
 * the row's) is a no-op. A deleted record leaves a tombstone so a late replay
 * cannot bring it back.
 */

export type PeerStoreRef = { storeId: string; storeEpoch: number };

export type PeerCursor = PeerStoreRef & {
  peerNodeId: string;
  seq: number;
  syncGen: number;
  /** False until a snapshot completes; an unsynced cursor is never resumed. */
  synced: boolean;
  resyncs: number;
  updatedAt: number;
};

export type PeerMirrorRow = PeerStoreRef & {
  originNodeId: string;
  coll: SpineCollection;
  id: string;
  seq: number;
  rev: number;
  deleted: boolean;
  conversationId: string | null;
  createdAt: number;
  receivedAt: number;
  record: SpineRecordObject | null;
};

export type PeerMirrorApplyResult = { applied: number; replayed: number; ignored: number };

export type PeerMirrorListFilter = {
  originNodeId?: string;
  coll?: SpineCollection;
  id?: string;
  conversationId?: string;
  includeDeleted?: boolean;
  limit?: number;
};

export type PeerMirrorSummary = Array<{
  originNodeId: string;
  cursor: PeerCursor | null;
  counts: Partial<Record<SpineCollection, number>>;
  lastReceivedAt: number | null;
}>;

type CursorRow = {
  peer_node_id: string;
  store_id: string;
  store_epoch: number;
  seq: number;
  sync_gen: number;
  synced: number;
  resyncs: number;
  updated_at: number;
};

type MirrorRow = {
  origin_node_id: string;
  coll: string;
  id: string;
  store_id: string;
  store_epoch: number;
  seq: number;
  rev: number;
  deleted: number;
  sync_gen: number;
  conversation_id: string | null;
  created_at: number;
  received_at: number;
  data_json: string | null;
};

const CURSOR_SQL = "SELECT peer_node_id, store_id, store_epoch, seq, sync_gen, synced, resyncs, updated_at FROM peer_cursor WHERE peer_node_id = ?1";
const MIRROR_KEY_SQL = "SELECT store_id, store_epoch, seq FROM peer_mirror WHERE origin_node_id = ?1 AND coll = ?2 AND id = ?3";
const MIRROR_UPSERT_SQL = `INSERT INTO peer_mirror
  (origin_node_id, coll, id, store_id, store_epoch, seq, rev, deleted, sync_gen, conversation_id, created_at, received_at, data_json)
  VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
  ON CONFLICT (origin_node_id, coll, id) DO UPDATE SET
    store_id = excluded.store_id, store_epoch = excluded.store_epoch, seq = excluded.seq, rev = excluded.rev,
    deleted = excluded.deleted, sync_gen = excluded.sync_gen, conversation_id = COALESCE(excluded.conversation_id, peer_mirror.conversation_id),
    created_at = CASE WHEN excluded.deleted = 1 THEN peer_mirror.created_at ELSE excluded.created_at END,
    received_at = excluded.received_at, data_json = excluded.data_json`;

const SHARED = new Set<string>(PEER_SHARED_COLLECTIONS);

function toCursor(row: CursorRow): PeerCursor {
  return {
    peerNodeId: row.peer_node_id,
    storeId: row.store_id,
    storeEpoch: row.store_epoch,
    seq: row.seq,
    syncGen: row.sync_gen,
    synced: row.synced === 1,
    resyncs: row.resyncs,
    updatedAt: row.updated_at,
  };
}

function toRow(row: MirrorRow): PeerMirrorRow {
  return {
    originNodeId: row.origin_node_id,
    coll: row.coll as SpineCollection,
    id: row.id,
    storeId: row.store_id,
    storeEpoch: row.store_epoch,
    seq: row.seq,
    rev: row.rev,
    deleted: row.deleted === 1,
    conversationId: row.conversation_id,
    createdAt: row.created_at,
    receivedAt: row.received_at,
    record: row.data_json ? (JSON.parse(row.data_json) as SpineRecordObject) : null,
  };
}

function conversationIdOf(entry: SpineChangeEntry): string | null {
  if (entry.coll === "conversation") return entry.id;
  const record = entry.record as SpineRecordObject | undefined;
  if (record && typeof record.conversationId === "string") return record.conversationId;
  if (entry.coll === "member") return splitMemberCompositeId(entry.id)?.conversationId ?? null;
  return null;
}

function createdAtOf(entry: SpineChangeEntry): number {
  const record = entry.record as SpineRecordObject | undefined;
  const createdAt = record?.createdAt;
  return typeof createdAt === "number" && Number.isFinite(createdAt) ? createdAt : entry.ts;
}

export class SpinePeerMirror {
  constructor(
    private readonly writer: SpineWriter,
    private readonly now: () => number = Date.now,
  ) {}

  private get db(): ControlPlaneSqliteDatabase {
    return this.writer.db;
  }

  readCursor(peerNodeId: string): PeerCursor | null {
    const row = this.db.query<CursorRow>(CURSOR_SQL).get(peerNodeId);
    return row ? toCursor(row) : null;
  }

  /**
   * Starts a full resync of one peer and returns its new sync generation.
   * Existing rows stay readable until `finishSnapshot` sweeps the ones the
   * snapshot did not send again.
   */
  beginSnapshot(peerNodeId: string, store: PeerStoreRef): number {
    return this.writer.writeUnlogged((db) => {
      const current = db.query<CursorRow>(CURSOR_SQL).get(peerNodeId);
      const gen = (current?.sync_gen ?? 0) + 1;
      db.query(`INSERT INTO peer_cursor (peer_node_id, store_id, store_epoch, seq, sync_gen, synced, resyncs, updated_at)
        VALUES (?1, ?2, ?3, 0, ?4, 0, ?5, ?6)
        ON CONFLICT (peer_node_id) DO UPDATE SET store_id = excluded.store_id, store_epoch = excluded.store_epoch,
          seq = 0, sync_gen = excluded.sync_gen, synced = 0, resyncs = excluded.resyncs, updated_at = excluded.updated_at`)
        .run(peerNodeId, store.storeId, store.storeEpoch, gen, (current?.resyncs ?? 0) + (current ? 1 : 0), this.now());
      return gen;
    });
  }

  /**
   * Applies entries from one peer in one transaction, and moves its cursor
   * to `cursorSeq` when given. Snapshot entries overwrite whatever is there;
   * live entries apply only when newer than the row they replace.
   */
  applyEntries(
    peerNodeId: string,
    store: PeerStoreRef,
    entries: readonly SpineChangeEntry[],
    options: { snapshot?: boolean; cursorSeq?: number } = {},
  ): PeerMirrorApplyResult {
    return this.writer.writeUnlogged((db) => {
      const cursor = db.query<CursorRow>(CURSOR_SQL).get(peerNodeId);
      if (!cursor) throw new Error(`peer ${peerNodeId} has no cursor; begin a snapshot first`);
      const result: PeerMirrorApplyResult = { applied: 0, replayed: 0, ignored: 0 };
      const receivedAt = this.now();
      for (const entry of entries) {
        if (!SHARED.has(entry.coll)) {
          result.ignored += 1;
          continue;
        }
        const existing = db.query<{ store_id: string; store_epoch: number; seq: number }>(MIRROR_KEY_SQL)
          .get(peerNodeId, entry.coll, entry.id);
        const sameStore = existing && existing.store_id === store.storeId && existing.store_epoch === store.storeEpoch;
        if (!options.snapshot && sameStore && entry.seq <= existing.seq) {
          result.replayed += 1;
          continue;
        }
        if (entry.op === "del" && !existing) {
          result.ignored += 1;
          continue;
        }
        const record = entry.op === "put" ? (entry.record as SpineRecordObject | undefined) ?? null : null;
        db.query(MIRROR_UPSERT_SQL).run(
          peerNodeId, entry.coll, entry.id, store.storeId, store.storeEpoch, entry.seq, entry.rev,
          entry.op === "del" ? 1 : 0, cursor.sync_gen, conversationIdOf(entry), createdAtOf(entry), receivedAt,
          record ? JSON.stringify(record) : null,
        );
        result.applied += 1;
      }
      if (options.cursorSeq !== undefined && !options.snapshot) {
        this.moveCursorInTx(db, peerNodeId, store, options.cursorSeq);
      }
      return result;
    });
  }

  /** Moves a synced peer's cursor forward (never back) without applying entries. */
  advanceCursor(peerNodeId: string, store: PeerStoreRef, seq: number): void {
    this.writer.writeUnlogged((db) => this.moveCursorInTx(db, peerNodeId, store, seq));
  }

  /**
   * Ends a snapshot: rows of this peer that the snapshot did not send are
   * swept, and the cursor resumes from the snapshot head.
   */
  finishSnapshot(peerNodeId: string, store: PeerStoreRef, seq: number, gen: number): { swept: number } {
    return this.writer.writeUnlogged((db) => {
      const cursor = db.query<CursorRow>(CURSOR_SQL).get(peerNodeId);
      if (!cursor || cursor.sync_gen !== gen) return { swept: 0 };
      const swept = db.query<{ count: number }>(
        "SELECT COUNT(*) AS count FROM peer_mirror WHERE origin_node_id = ?1 AND sync_gen < ?2",
      ).get(peerNodeId, gen)?.count ?? 0;
      if (swept > 0) db.query("DELETE FROM peer_mirror WHERE origin_node_id = ?1 AND sync_gen < ?2").run(peerNodeId, gen);
      db.query("UPDATE peer_cursor SET store_id = ?2, store_epoch = ?3, seq = ?4, synced = 1, updated_at = ?5 WHERE peer_node_id = ?1")
        .run(peerNodeId, store.storeId, store.storeEpoch, seq, this.now());
      return { swept };
    });
  }

  /** Drops one peer's cursor and rows. */
  forgetPeer(peerNodeId: string): void {
    this.writer.writeUnlogged((db) => {
      db.query("DELETE FROM peer_mirror WHERE origin_node_id = ?1").run(peerNodeId);
      db.query("DELETE FROM peer_cursor WHERE peer_node_id = ?1").run(peerNodeId);
    });
  }

  list(filter: PeerMirrorListFilter = {}): PeerMirrorRow[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    const add = (sql: string, value: string | number) => {
      params.push(value);
      where.push(sql.replace("?", `?${params.length}`));
    };
    if (filter.originNodeId) add("origin_node_id = ?", filter.originNodeId);
    if (filter.coll) add("coll = ?", filter.coll);
    if (filter.id) add("id = ?", filter.id);
    if (filter.conversationId) add("conversation_id = ?", filter.conversationId);
    if (!filter.includeDeleted) where.push("deleted = 0");
    const limit = Math.max(1, Math.min(filter.limit ?? 100, 1000));
    params.push(limit);
    const sql = `SELECT * FROM peer_mirror${where.length ? ` WHERE ${where.join(" AND ")}` : ""}`
      + ` ORDER BY created_at DESC, origin_node_id, id LIMIT ?${params.length}`;
    return this.db.query<MirrorRow>(sql).all(...params).map(toRow);
  }

  summary(): PeerMirrorSummary {
    const cursors = new Map(this.db.query<CursorRow>("SELECT * FROM peer_cursor").all().map((row) => [row.peer_node_id, toCursor(row)]));
    const counts = this.db.query<{ origin_node_id: string; coll: string; count: number; last: number }>(
      "SELECT origin_node_id, coll, COUNT(*) AS count, MAX(received_at) AS last FROM peer_mirror WHERE deleted = 0 GROUP BY origin_node_id, coll",
    ).all();
    const byOrigin = new Map<string, PeerMirrorSummary[number]>();
    const entryFor = (originNodeId: string) => {
      let entry = byOrigin.get(originNodeId);
      if (!entry) {
        entry = { originNodeId, cursor: cursors.get(originNodeId) ?? null, counts: {}, lastReceivedAt: null };
        byOrigin.set(originNodeId, entry);
      }
      return entry;
    };
    for (const peerNodeId of cursors.keys()) entryFor(peerNodeId);
    for (const row of counts) {
      const entry = entryFor(row.origin_node_id);
      entry.counts[row.coll as SpineCollection] = row.count;
      entry.lastReceivedAt = Math.max(entry.lastReceivedAt ?? 0, row.last);
    }
    return [...byOrigin.values()].sort((a, b) => a.originNodeId.localeCompare(b.originNodeId));
  }

  private moveCursorInTx(db: ControlPlaneSqliteDatabase, peerNodeId: string, store: PeerStoreRef, seq: number): void {
    db.query(`UPDATE peer_cursor SET seq = MAX(seq, ?4), updated_at = ?5
      WHERE peer_node_id = ?1 AND store_id = ?2 AND store_epoch = ?3 AND synced = 1`)
      .run(peerNodeId, store.storeId, store.storeEpoch, seq, this.now());
  }
}
