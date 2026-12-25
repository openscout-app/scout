import { open } from "node:fs/promises";
import { dirname } from "node:path";
import type { ControlPlaneSqliteDatabase } from "../sqlite-adapter.js";

/**
 * Broker request receipts live in `request_receipt` beside the writer's own
 * command receipts. Commands are keyed `r:<requester>` or `anon`, so this
 * prefix keeps the two apart. It leads the primary key and is part of every
 * index entry, so retention can tell them apart without reading a row.
 */
export const SPINE_REQUEST_LEDGER_REQUESTER_PREFIX = "b:";
/** The first key after every `b:` key; bounds the prefix as a raw-column range. */
export const SPINE_REQUEST_LEDGER_REQUESTER_END = "b;";
export const SPINE_REQUEST_LEDGER_COLL = "broker_request";
/**
 * How long a broker request id replays. No `log.idem` row backs these keys, so
 * an expired one runs again: it must outlive any client that retains a key.
 */
export const SPINE_REQUEST_LEDGER_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export const SPINE_REQUEST_LEDGER_READ_SQL =
  "SELECT payload_hash, result_json FROM request_receipt WHERE requester_id = ?1 AND operation = ?2 AND request_id = ?3";
export const SPINE_REQUEST_LEDGER_WRITE_SQL =
  `INSERT INTO request_receipt (requester_id, operation, request_id, payload_hash, seq, coll, record_id, rev, result_json, created_at) VALUES (?1, ?2, ?3, ?4, 0, '${SPINE_REQUEST_LEDGER_COLL}', ?3, 1, ?5, ?6) ON CONFLICT(requester_id, operation, request_id) DO UPDATE SET payload_hash = excluded.payload_hash, result_json = excluded.result_json, created_at = excluded.created_at`;
/**
 * Deletes at most ?2 broker receipts last written before ?1, oldest first.
 * Command receipts that old are already gone, so the index range holds little
 * else.
 */
export const SPINE_PRUNE_REQUEST_LEDGER_SQL =
  `DELETE FROM request_receipt WHERE (requester_id, operation, request_id) IN (SELECT requester_id, operation, request_id FROM request_receipt INDEXED BY idx_request_receipt_created WHERE created_at < ?1 AND requester_id >= '${SPINE_REQUEST_LEDGER_REQUESTER_PREFIX}' AND requester_id < '${SPINE_REQUEST_LEDGER_REQUESTER_END}' ORDER BY created_at ASC LIMIT ?2)`;

export type SpineRequestLedgerKey = { requesterId: string; requestId: string; operation: string };
export type SpineRequestLedgerRow = { fingerprint: string; body: string };

export type SpineRequestLedgerWriter = {
  readonly db: ControlPlaneSqliteDatabase;
  readonly dbPath: string;
  writeUnlogged<T>(fn: (db: ControlPlaneSqliteDatabase) => T): T;
};

/**
 * The broker's request receipts in Spine. Nothing here reaches the sequenced
 * log or a peer.
 *
 * Spine commits with `synchronous = NORMAL`, which survives a process crash but
 * not a power loss. A request must be reserved durably before it has effects
 * outside this store, so `save` also flushes the WAL. The flush runs off the
 * event loop, and saves that arrive together share one.
 */
export class SpineRequestLedger {
  private flushing: Promise<void> | null = null;
  private nextFlush: Promise<void> | null = null;
  private directoryFlushed = false;

  constructor(
    private readonly writer: SpineRequestLedgerWriter,
    /** `flush` is a seam for deterministic storage delay and failure checks. */
    private readonly options: { flush?: () => Promise<void> } = {},
  ) {}

  read(key: SpineRequestLedgerKey): SpineRequestLedgerRow | null {
    const row = this.writer.db.query<{ payload_hash: string; result_json: string | null }>(SPINE_REQUEST_LEDGER_READ_SQL)
      .get(SPINE_REQUEST_LEDGER_REQUESTER_PREFIX + key.requesterId, key.operation, key.requestId);
    return row ? { fingerprint: row.payload_hash, body: row.result_json ?? "" } : null;
  }

  /** Commits the receipt, then resolves once it is on disk. */
  async save(key: SpineRequestLedgerKey, row: SpineRequestLedgerRow): Promise<void> {
    this.writer.writeUnlogged(db => {
      db.query(SPINE_REQUEST_LEDGER_WRITE_SQL).run(
        SPINE_REQUEST_LEDGER_REQUESTER_PREFIX + key.requesterId, key.operation, key.requestId,
        row.fingerprint, row.body, Date.now(),
      );
    });
    await this.flush();
  }

  /** A flush already running may have started before this commit, so wait for the next one. */
  private flush(): Promise<void> {
    if (!this.nextFlush) {
      const next: Promise<void> = (this.flushing ?? Promise.resolve()).catch(() => {}).then(async () => {
        this.nextFlush = null;
        this.flushing = next;
        try { await (this.options.flush ?? this.flushWal)(); }
        finally { if (this.flushing === next) this.flushing = null; }
      });
      this.nextFlush = next;
    }
    return this.nextFlush;
  }

  /**
   * SQLite takes no lock on the `-wal` file, so opening and closing it here
   * cannot release one. A checkpoint that moves the commit into the database
   * first flushes both files itself.
   */
  private readonly flushWal = async (): Promise<void> => {
    if (this.writer.dbPath === ":memory:") return;
    try { await flushPath(`${this.writer.dbPath}-wal`); }
    catch (error) {
      // No WAL: the filesystem refused WAL mode, and SQLite flushed its rollback journal at commit.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (!this.directoryFlushed) {
      // The WAL is created when the store opens; its directory entry needs one flush.
      await flushPath(dirname(this.writer.dbPath));
      this.directoryFlushed = true;
    }
  };
}

async function flushPath(path: string): Promise<void> {
  const file = await open(path, "r");
  try { await file.sync(); } finally { await file.close(); }
}
