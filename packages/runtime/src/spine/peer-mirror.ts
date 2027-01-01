import { openRuntimeSqliteDatabase, type ControlPlaneSqliteDatabase } from "../sqlite-adapter.js";
import { PEER_REPLICATED_SET_HASH, PEER_SHARED_COLLECTIONS } from "./peer-changes.js";
import {
  splitMemberCompositeId,
  type SpineChangeEntry,
  type SpineCollection,
  type SpineRecordObject,
} from "./types.js";
import { SPINE_MIRROR_CHAT_ACTIVITY_SQL, SPINE_MIRROR_WORK_ACTIVITY_SQL } from "./schema.js";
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

export type PeerFence = { enrollmentToken: number; syncGen: number };
export type PeerCursor = PeerStoreRef & {
  peerNodeId: string;
  seq: number;
  syncGen: number;
  /** False until a snapshot completes; an unsynced cursor is never resumed. */
  synced: boolean;
  resyncs: number;
  updatedAt: number;
  /** Fingerprint of the negotiated collection set and policy version. */
  replicatedSetHash: string | null;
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

export type PeerMirrorApplyResult = { applied: number; replayed: number; ignored: number; incompatible: boolean };

export type PeerMirrorListFilter = {
  originNodeId?: string;
  coll?: SpineCollection;
  id?: string;
  conversationId?: string;
  workId?: string;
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
  replicated_set_hash: string | null;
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

const CURSOR_SQL = "SELECT peer_node_id, store_id, store_epoch, seq, sync_gen, synced, resyncs, updated_at, replicated_set_hash FROM peer_cursor WHERE peer_node_id = ?1";
const NEXT_PEER_SYNC_GEN_READ_SQL = "SELECT peer_sync_gen FROM store_meta WHERE singleton = 1";
const NEXT_PEER_SYNC_GEN_WRITE_SQL = "UPDATE store_meta SET peer_sync_gen = ?1 WHERE singleton = 1";
const MIRROR_KEY_SQL = "SELECT store_id, store_epoch, seq FROM peer_mirror WHERE origin_node_id = ?1 AND coll = ?2 AND id = ?3";
const MIRROR_INSERT_SQL = `INSERT INTO peer_mirror
  (origin_node_id, coll, id, store_id, store_epoch, seq, rev, deleted, sync_gen, conversation_id, created_at, received_at, data_json)
  VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`;
const MIRROR_UPSERT_SQL = MIRROR_INSERT_SQL + `
  ON CONFLICT (origin_node_id, coll, id) DO UPDATE SET
    store_id = excluded.store_id, store_epoch = excluded.store_epoch, seq = excluded.seq, rev = excluded.rev,
    deleted = excluded.deleted, sync_gen = excluded.sync_gen, conversation_id = COALESCE(excluded.conversation_id, peer_mirror.conversation_id),
    created_at = CASE WHEN excluded.deleted = 1 THEN peer_mirror.created_at ELSE excluded.created_at END,
    received_at = excluded.received_at, data_json = excluded.data_json`;

const SHARED = new Set<string>(PEER_SHARED_COLLECTIONS);

function mirrorActivity(coll: "conversation" | "work") {
  const at = coll === "work" ? SPINE_MIRROR_WORK_ACTIVITY_SQL : SPINE_MIRROR_CHAT_ACTIVITY_SQL;
  const where = `deleted = 0 AND coll = '${coll}'`;
  const order = `ORDER BY ${at} DESC, origin_node_id DESC, id DESC`;
  // Named, because the planner prefers `coll = ?` on another index and then
  // sorts every mirrored row of the collection to return one page.
  const from = `FROM peer_mirror INDEXED BY idx_peer_mirror_${coll === "work" ? "work" : "chat"}_activity WHERE ${where}`;
  return {
    page: `SELECT *, ${at} AS at ${from} AND ${at} < ?1 ${order} LIMIT ?2`,
    ties: `SELECT * ${from} AND ${at} = ?1 ${order}`,
  };
}
/** Coordination reads of the mirror. Exported so the query-plan test reads the same text. */
export const MIRROR_COORDINATION_SQL = {
  conversation: mirrorActivity("conversation"),
  work: mirrorActivity("work"),
  byId: "SELECT * FROM peer_mirror WHERE id = ?1 AND coll = ?2 AND deleted = 0",
  /** Kept by triggers on the mirror (see spine/writer.ts): at most three rows for each named origin. */
  workCounts: `SELECT work_group AS "group", n FROM peer_mirror_work_count
    WHERE origin_node_id IN (SELECT value FROM json_each(?1))`,
};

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
    replicatedSetHash: row.replicated_set_hash ?? null,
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

export function mirrorListQuery(filter: PeerMirrorListFilter = {}) {
  const where: string[] = ["created_at <= 9007199254740991"];
  const params: Array<string | number> = [];
  const add = (sql: string, value: string | number) => {
    params.push(value);
    where.push(sql.replace("?", `?${params.length}`));
  };
  if (filter.originNodeId) add("origin_node_id = ?", filter.originNodeId);
  if (filter.coll) add("coll = ?", filter.coll);
  if (filter.id) add("id = ?", filter.id);
  if (filter.conversationId) where.push("conversation_id IS NOT NULL");
  if (filter.conversationId) add("conversation_id = ?", filter.conversationId);
  if (filter.workId) {
    where.push("work_id IS NOT NULL");
    add("work_id = ?", filter.workId);
  }
  if (!filter.includeDeleted) where.push("deleted = 0");
  const limit = Math.max(1, Math.min(filter.limit ?? 100, 1000));
  params.push(limit);
  // Use an equality prefix followed by the exact sort tuple. In particular
  // a fixed id in the middle of the tuple can force a SQLite temp sort.
  let index = filter.includeDeleted ? "recent" : "live";
  if (filter.coll) index = "coll";
  if (filter.conversationId) index = "thread";
  if (filter.workId) index = "work";
  if (filter.originNodeId) index = "origin";
  if (filter.id) index = filter.originNodeId ? "origin_key" : "key";
  const sql = `SELECT * FROM peer_mirror INDEXED BY idx_peer_mirror_${index} WHERE ${where.join(" AND ")}`
    + ` ORDER BY created_at DESC, origin_node_id, ${filter.id ? "" : "id, "}coll LIMIT ?${params.length}`;
  return { sql, params };
}

type MirrorLogRow = MirrorRow & { mirror_seq: number; op: "put" | "del" | "origin_reset" };

export const MIRROR_PAGE_SQL = `SELECT * FROM peer_mirror
  WHERE (origin_node_id,coll,id) > (?1,?2,?3) AND deleted=0
  ORDER BY origin_node_id,coll,id LIMIT 128`;
// Log entries invalidate keys. Hydrate only current rows; old payloads must never be retained.
export const MIRROR_TAIL_SQL = `SELECT l.mirror_seq,l.op,l.origin_node_id,l.coll,l.id,
  m.store_id,m.store_epoch,m.seq,m.rev,m.deleted,m.conversation_id,m.created_at,m.received_at,m.data_json
  FROM peer_mirror_log l LEFT JOIN peer_mirror m USING(origin_node_id,coll,id)
  WHERE l.mirror_seq > ?1 ORDER BY l.mirror_seq LIMIT 64`;

// AUTOINCREMENT retains the high-water mark even if the tail itself was removed.
function readMirrorHead(db: ControlPlaneSqliteDatabase): number {
  return db.query<{ seq: number }>("SELECT seq FROM sqlite_sequence WHERE name='peer_mirror_log'").get()?.seq ?? 0;
}

// Peer replication and board projections can use different mirror wrappers.
// Park only fully caught-up readers, scoped to the single writer for this store.
const waiting = new WeakMap<SpineWriter, Set<() => void>>();

export class SpinePeerMirror {
  private readonly waiting: Set<() => void>;

  constructor(
    private readonly writer: SpineWriter,
    private readonly now: () => number = Date.now,
  ) {
    this.waiting = waiting.get(writer) ?? new Set();
    waiting.set(writer, this.waiting);
  }

  /** All peer_mirror rows and origin resets go through this transaction.
   * The durable log owns ordering. The wake only releases idle readers once
   * the transaction succeeds, even if a page wrote many rows. */
  protected writeMirror<T>(apply: (db: ControlPlaneSqliteDatabase, changed: () => void) => T): T {
    let changed = false;
    const result = this.writer.writeUnlogged(db => apply(db, () => { changed = true; }));
    if (changed) {
      for (const wake of this.waiting) wake();
      this.waiting.clear();
    }
    return result;
  }

  private get db(): ControlPlaneSqliteDatabase {
    return this.writer.db;
  }

  readCursor(peerNodeId: string): PeerCursor | null {
    const row = this.db.query<CursorRow>(CURSOR_SQL).get(peerNodeId);
    return row ? toCursor(row) : null;
  }

  /** Capture at enrollment, not when the asynchronous response arrives. */
  enrollmentToken(peerNodeId: string): number {
    return this.db.query<{ enrollment_token: number }>(
      "SELECT enrollment_token FROM peer_enrollment WHERE peer_node_id = ?1",
    ).get(peerNodeId)?.enrollment_token ?? 0;
  }

  /** Compare against the pre-fetch cursor before issuing a new generation. */
  beginSnapshot(
    peerNodeId: string,
    store: PeerStoreRef,
    options: { enrollmentToken: number; previous: PeerCursor | null },
  ): number | null {
    return this.writer.writeUnlogged((db) => {
      const current = db.query<CursorRow>(CURSOR_SQL).get(peerNodeId);
      const { previous } = options;
      if (peerNodeId.startsWith("vercel:") || options.enrollmentToken !== this.enrollmentToken(peerNodeId)
        || previous?.storeId !== current?.store_id || previous?.storeEpoch !== current?.store_epoch
        || previous?.syncGen !== current?.sync_gen || previous?.seq !== current?.seq
        || previous?.synced !== (current ? current.synced === 1 : undefined)) return null;
      const storedGen = db.query<{ peer_sync_gen: number }>(NEXT_PEER_SYNC_GEN_READ_SQL).get()?.peer_sync_gen ?? 0;
      db.query("INSERT INTO peer_enrollment VALUES (?1,0) ON CONFLICT DO NOTHING").run(peerNodeId);
      const gen = Math.max(storedGen, current?.sync_gen ?? 0) + 1;
      db.query(NEXT_PEER_SYNC_GEN_WRITE_SQL).run(gen);
      db.query(`INSERT INTO peer_cursor (peer_node_id, store_id, store_epoch, seq, sync_gen, synced, resyncs, updated_at, replicated_set_hash)
        VALUES (?1, ?2, ?3, 0, ?4, 0, ?5, ?6, ?7)
        ON CONFLICT (peer_node_id) DO UPDATE SET store_id = excluded.store_id, store_epoch = excluded.store_epoch,
          seq = 0, sync_gen = excluded.sync_gen, synced = 0, resyncs = excluded.resyncs, updated_at = excluded.updated_at,
          replicated_set_hash = excluded.replicated_set_hash`)
        .run(peerNodeId, store.storeId, store.storeEpoch, gen, (current?.resyncs ?? 0) + (current ? 1 : 0), this.now(), PEER_REPLICATED_SET_HASH);
      return gen;
    });
  }

  /**
   * Applies entries from one peer in one transaction, and moves its cursor
   * to `cursorSeq` when given. Snapshot entries overwrite whatever is there;
   * live entries apply only when newer than the row they replace.
   *
   * Rejects stale callbacks whose store ref or syncGen no longer match the
   * active cursor (e.g. late responses arriving after `forgetPeer` or a newer
   * enrollment/resync).
   */
  applyEntries(
    peerNodeId: string,
    store: PeerStoreRef,
    entries: readonly SpineChangeEntry[],
    options: PeerFence & { snapshot?: boolean; cursorSeq?: number },
  ): PeerMirrorApplyResult {
    return this.writeMirror((db, changed) => {
      const cursor = db.query<CursorRow>(CURSOR_SQL).get(peerNodeId);
      if (
        !cursor || options.enrollmentToken !== this.enrollmentToken(peerNodeId)
        || cursor.synced !== (options.snapshot ? 0 : 1)
        || cursor.store_id !== store.storeId
        || cursor.store_epoch !== store.storeEpoch
        || cursor.sync_gen !== options.syncGen
      ) {
        return { applied: 0, replayed: 0, ignored: entries.length, incompatible: false };
      }
      const result: PeerMirrorApplyResult = { applied: 0, replayed: 0, ignored: 0, incompatible: false };
      const receivedAt = this.now();
      let sawUnknownCollection = false;
      for (const entry of entries) {
        if (!SHARED.has(entry.coll) || (entry.coll === "decision" && entry.op === "put" && (entry.record as SpineRecordObject)?.kind !== "need")) {
          sawUnknownCollection = true;
          result.incompatible = true;
          result.ignored += 1;
          continue;
        }
        const existing = db.query<{ store_id: string; store_epoch: number; seq: number }>(MIRROR_KEY_SQL)
          .get(peerNodeId, entry.coll, entry.id);
        const sameStore = existing && existing.store_id === store.storeId && existing.store_epoch === store.storeEpoch;
        if (!options.snapshot && (entry.seq <= cursor.seq || (sameStore && entry.seq <= existing.seq))) {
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
      if (result.applied > 0) changed();
      if (sawUnknownCollection) {
        // Invalidate resume so subsequent frames or snapshot-end cannot advance past dropped collections.
        db.query("UPDATE peer_cursor SET synced = 0, replicated_set_hash = NULL, updated_at = ?2 WHERE peer_node_id = ?1")
          .run(peerNodeId, receivedAt);
      } else if (options.cursorSeq !== undefined && !options.snapshot) {
        this.moveCursorInTx(db, peerNodeId, store, options.cursorSeq, options.syncGen);
      }
      return result;
    });
  }

  /** Moves a synced peer's cursor forward (never back) without applying entries. */
  advanceCursor(peerNodeId: string, store: PeerStoreRef, seq: number, options: PeerFence): void {
    this.writer.writeUnlogged(db => {
      if (options.enrollmentToken === this.enrollmentToken(peerNodeId)) {
        this.moveCursorInTx(db, peerNodeId, store, seq, options.syncGen);
      }
    });
  }

  /**
   * Ends a snapshot: rows of this peer that the snapshot did not send are
   * swept, and the cursor resumes from the snapshot head. Rejects stale
   * store refs or sync generations.
   */
  finishSnapshot(peerNodeId: string, store: PeerStoreRef, seq: number, fence: PeerFence): { swept: number } {
    const gen = fence.syncGen;
    return this.writeMirror((db, changed) => {
      const cursor = db.query<CursorRow>(CURSOR_SQL).get(peerNodeId);
      if (
        !cursor
        || cursor.synced || seq < cursor.seq || fence.enrollmentToken !== this.enrollmentToken(peerNodeId)
        || cursor.sync_gen !== gen
        || cursor.store_id !== store.storeId
        || cursor.store_epoch !== store.storeEpoch
        || cursor.replicated_set_hash !== PEER_REPLICATED_SET_HASH
      ) {
        return { swept: 0 };
      }
      const swept = db.query<{ count: number }>(
        "SELECT COUNT(*) AS count FROM peer_mirror WHERE origin_node_id = ?1 AND sync_gen < ?2",
      ).get(peerNodeId, gen)?.count ?? 0;
      if (swept > 0) {
        db.query("DELETE FROM peer_mirror WHERE origin_node_id = ?1 AND sync_gen < ?2").run(peerNodeId, gen);
        changed();
        // Invalidate the whole origin: consumers must reload survivors, not just clear it.
        db.query("INSERT INTO peer_mirror_log(origin_node_id,op) VALUES (?1,'origin_reset')").run(peerNodeId);
      }
      db.query("UPDATE peer_cursor SET store_id = ?2, store_epoch = ?3, seq = ?4, synced = 1, updated_at = ?5 WHERE peer_node_id = ?1 AND sync_gen = ?6")
        .run(peerNodeId, store.storeId, store.storeEpoch, seq, this.now(), gen);
      return { swept };
    });
  }

  purgeRevokedPeers(active: ReadonlySet<string>): void {
    for (const entry of this.summary()) {
      if (entry.cursor && !active.has(entry.originNodeId)) this.forgetPeer(entry.originNodeId);
    }
  }

  /** Drops one peer's cursor and rows and advances the monotonic sync fence so stale callbacks cannot re-enroll it. */
  forgetPeer(peerNodeId: string): void {
    this.writeMirror((db, changed) => {
      const current = db.query<CursorRow>(CURSOR_SQL).get(peerNodeId);
      const storedGen = db.query<{ peer_sync_gen: number }>(NEXT_PEER_SYNC_GEN_READ_SQL).get()?.peer_sync_gen ?? 0;
      const nextGen = Math.max(storedGen, current?.sync_gen ?? 0) + 1;
      db.query(NEXT_PEER_SYNC_GEN_WRITE_SQL).run(nextGen);
      db.query("DELETE FROM peer_mirror WHERE origin_node_id = ?1").run(peerNodeId);
      db.query(`INSERT INTO peer_enrollment VALUES (?1,1) ON CONFLICT(peer_node_id)
        DO UPDATE SET enrollment_token=enrollment_token+1`).run(peerNodeId);
      db.query("DELETE FROM adapter_handoff WHERE origin_node_id=?1").run(peerNodeId);
      db.query("DELETE FROM adapter_cursor WHERE origin_node_id=?1").run(peerNodeId);
      db.query("INSERT INTO peer_mirror_log(origin_node_id,op) VALUES (?1,'origin_reset')").run(peerNodeId);
      db.query("DELETE FROM peer_cursor WHERE peer_node_id = ?1").run(peerNodeId);
      changed();
    });
  }

  list(filter: PeerMirrorListFilter = {}): PeerMirrorRow[] {
    const { sql, params } = mirrorListQuery(filter);
    return this.db.query<MirrorRow>(sql).all(...params).map(toRow);
  }

  readAdapterCursor(origin: string, scope: string): string | null {
    return this.db.query<{ cursor: string }>(
      "SELECT cursor FROM adapter_cursor WHERE origin_node_id=?1 AND scope=?2",
    ).get(origin, scope)?.cursor ?? null;
  }

  /** CAS and all mutations (including mirror log triggers) commit or roll back together. */
  applyAdapterPage(page: {
    origin: string; scope: string; from: string | null; to: string;
    entries: readonly SpineChangeEntry[];
  }): boolean {
    const { origin, scope, from, to, entries } = page;
    if (!/^vercel:.+/.test(origin) || !scope) throw new Error("Invalid adapter scope");
    return this.writeMirror((db, changed) => {
      if (this.readAdapterCursor(origin, scope) !== from) return false;
      const now = this.now();
      for (const entry of entries) {
        if (!Number.isSafeInteger(entry.rev) || entry.rev < 0) throw new Error("Invalid source version");
        const deleted = entry.op === "del";
        if (!deleted && !entry.record) throw new Error("Missing adapter record");
        // Adapter handoffs are work events with an explicit feed cursor, not an ID namespace.
        const cursor = entry.coll === "work_event" && entry.record && "cursor" in entry.record
          && typeof entry.record.cursor === "string" ? entry.record.cursor : null;
        if (cursor && !db.query(`INSERT INTO adapter_handoff VALUES (?1,?2)
          ON CONFLICT DO NOTHING RETURNING cursor`).get(origin, cursor)) continue;
        const sql = cursor
          ? MIRROR_INSERT_SQL + " ON CONFLICT DO NOTHING"
          : MIRROR_UPSERT_SQL + " WHERE excluded.rev > peer_mirror.rev AND peer_mirror.deleted = 0";
        if (db.query(sql + " RETURNING 1").get(
          origin, entry.coll, entry.id, origin, 0, entry.seq, entry.rev, deleted ? 1 : 0, 0,
          conversationIdOf(entry), createdAtOf(entry), now, deleted ? null : JSON.stringify(entry.record),
        )) changed();
      }
      db.query(`INSERT INTO adapter_cursor VALUES (?1,?2,?3,?4)
        ON CONFLICT(origin_node_id,scope) DO UPDATE SET cursor=excluded.cursor, updated_at=excluded.updated_at`)
        .run(origin, scope, to, now);
      return true;
    });
  }

  /**
   * Mirrored chats or work newest first by activity time, through an index.
   * Returns every row of the last time it reads, so `before` can be that time.
   */
  coordinationRecent(coll: "conversation" | "work", before: number, limit: number): { rows: PeerMirrorRow[]; at: number; more: boolean } {
    const sql = MIRROR_COORDINATION_SQL[coll];
    const rows = this.db.query<MirrorRow & { at: number }>(sql.page).all(before, limit);
    if (rows.length < limit) return { rows: rows.map(toRow), at: -Infinity, more: false };
    const last = rows.at(-1)!.at;
    const seen = new Set(rows.map(r => r.origin_node_id + "\0" + r.id));
    const ties = this.db.query<MirrorRow>(sql.ties).all(last).filter(r => !seen.has(r.origin_node_id + "\0" + r.id));
    return { rows: [...rows, ...ties].map(toRow), at: last, more: true };
  }

  /** One mirrored chat or work item by ID, from each origin that holds it. */
  coordinationById(coll: "conversation" | "work", id: string): PeerMirrorRow[] {
    return this.db.query<MirrorRow>(MIRROR_COORDINATION_SQL.byId).all(id, coll).map(toRow);
  }

  /** Live mirrored work of these origins by Work group, for the Work header. */
  coordinationWorkCounts(origins: Iterable<string>): Array<{ group: "working" | "blocked" | "done"; n: number }> {
    return this.db.query<{ group: "working" | "blocked" | "done"; n: number }>(MIRROR_COORDINATION_SQL.workCounts)
      .all(JSON.stringify([...origins]));
  }

  /** Invalidations need continuity and reset boundaries, not the rows themselves. */
  coordinationWindow(after: number, through: number) {
    return this.db.query<{ count: number; reset: number | null; origin: string | null }>(`
      SELECT COUNT(*) AS count, MIN(CASE WHEN op='origin_reset' THEN mirror_seq END) AS reset,
        (SELECT origin_node_id FROM peer_mirror_log WHERE mirror_seq > ?1 AND mirror_seq <= ?2
         AND op='origin_reset' ORDER BY mirror_seq LIMIT 1) AS origin
      FROM peer_mirror_log WHERE mirror_seq > ?1 AND mirror_seq <= ?2
    `).get(after, through)!;
  }

  mirrorHead(): number {
    return readMirrorHead(this.db);
  }

  /** Pin a WAL snapshot only until the final keyset page, never while tailing. */
  stream(signal: AbortSignal, after?: number): ReadableStream<Uint8Array> {
    if (after !== undefined && after > this.mirrorHead()) throw new RangeError("cursor_ahead");
    const memory = this.writer.dbPath === ":memory:";
    const db = memory ? this.db : openRuntimeSqliteDatabase(this.writer.dbPath, { readonly: true });
    const encoder = new TextEncoder();
    const frame = (event: string, data: unknown, id?: number) =>
      encoder.encode(`${id === undefined ? "" : "id: " + id + "\n"}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    let closed = false;
    const waiters = this.waiting;
    let wake: (() => void) | undefined;
    let controller: ReadableStreamDefaultController<Uint8Array>;
    const close = () => {
      if (closed) return;
      closed = true;
      signal.removeEventListener("abort", close);
      if (wake) {
        waiters.delete(wake);
        wake();
      }
      if (!memory) db.close?.();
      try { controller.close(); } catch {}
    };

    function* snapshot() {
      let key = ["", "", ""];
      for (;;) {
        const rows = db.query<MirrorRow>(MIRROR_PAGE_SQL).all(...key);
        if (!rows.length) return;
        for (const row of rows) yield frame("snapshot", toRow(row));
        const last = rows.at(-1)!;
        key = [last.origin_node_id, last.coll, last.id];
      }
    }
    let cursor = after ?? 0;
    let pages: Iterator<Uint8Array> | undefined;
    return new ReadableStream({
      start(c) {
        controller = c;
        if (signal.aborted) return close();
        signal.addEventListener("abort", close, { once: true });
        try {
          if (after !== undefined) return;
          if (!memory) db.exec("BEGIN DEFERRED");
          cursor = readMirrorHead(db);
          // A shared in-memory connection cannot hold a read tx across pulls.
          pages = memory ? [...snapshot()].values() : snapshot();
          c.enqueue(frame("snapshot-begin", { mirrorSeq: cursor }));
        } catch (error) { c.error(error); close(); }
      },
      async pull(c) {
        try {
          if (pages) {
            const next = pages.next();
            if (!next.done) return c.enqueue(next.value);
            pages = undefined;
            if (!memory) db.exec("COMMIT");
            return c.enqueue(frame("snapshot-end", { mirrorSeq: cursor }, cursor));
          }
          while (!closed) {
            const entries = db.query<MirrorLogRow>(MIRROR_TAIL_SQL).all(cursor);
            if ((!entries.length && readMirrorHead(db) !== cursor) || entries.some((row, i) => row.mirror_seq !== cursor + i + 1)) {
              c.enqueue(frame("resync_required", { reason: "mirror_gap" }));
              return close();
            }
            if (entries.length) {
              for (const row of entries) {
                cursor = row.mirror_seq;
                c.enqueue(frame("change", {
                  mirrorSeq: cursor, originNodeId: row.origin_node_id, coll: row.coll, id: row.id,
                  ...(row.op === "origin_reset" ? { reloadOrigin: true } : {}),
                  op: row.op, row: row.op === "put" && row.data_json ? toRow(row) : null,
                }, cursor));
              }
              return;
            }
            // No await between checking the log and registering. The sole
            // writer cannot commit in this gap. A busy reader drains from
            // its own cursor on the next pull, without buffering events.
            await new Promise<void>(resolve => {
              wake = resolve;
              waiters.add(resolve);
            });
            wake = undefined;
          }
        } catch (error) { c.error(error); close(); }
      },
      cancel: close,
    });
  }

  summary(): PeerMirrorSummary {
    const cursors = new Map(this.db.query<CursorRow>("SELECT * FROM peer_cursor WHERE peer_node_id >= ''").all().map((row) => [row.peer_node_id, toCursor(row)]));
    const counts = this.db.query<{ origin_node_id: string; coll: string; count: number; last: number }>(
      "SELECT origin_node_id, coll, COUNT(*) AS count, MAX(received_at) AS last FROM peer_mirror WHERE origin_node_id >= '' AND deleted = 0 GROUP BY origin_node_id, coll",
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

  private moveCursorInTx(db: ControlPlaneSqliteDatabase, peerNodeId: string, store: PeerStoreRef, seq: number, syncGen: number): void {
    db.query(`UPDATE peer_cursor SET seq = MAX(seq, ?4), updated_at = ?5
      WHERE peer_node_id = ?1 AND store_id = ?2 AND store_epoch = ?3 AND synced = 1 AND sync_gen = ?6`)
      .run(peerNodeId, store.storeId, store.storeEpoch, seq, this.now(), syncGen);
  }
}
