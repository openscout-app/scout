/**
 * Readonly SQLite handle for the web server's direct reads of the control-plane
 * database. Lifted from db-queries.ts as part of SCO-031 Phase A.
 */

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { observeSqliteDatabase } from "@openscout/runtime/storage";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveOpenScoutSupportPaths } from "@openscout/runtime/config";

/* ── DB path ── */

export function resolveDbPath(): string {
  const controlHome = resolveOpenScoutSupportPaths().controlHome;
  return join(controlHome, "control-plane.sqlite");
}

export function resolveSpineDbPath(): string {
  const controlHome = resolveOpenScoutSupportPaths().controlHome;
  return join(controlHome, "spine.sqlite");
}

/* ── Readonly connection (WAL-visible without periodic reopen) ── */

let _db: Database | null = null;
let _spineDb: Database | null = null;
let _spineDbPath: string | null = null;
const DB_BUSY_TIMEOUT_MS = 250; // keep UI reads short under broker write contention

/**
 * Page cache for each read connection: 32 MiB (negative cache_size is KiB).
 * The default 2 MiB cache evicted the hot indexes between polls, so primary-key
 * lookups paid cold page reads. Sorts and GROUP BY temp b-trees stay in memory,
 * and up to 256 MiB of the database is memory-mapped instead of copied.
 */
export const READONLY_DB_CACHE_SIZE_KIB = 32_768;
export const READONLY_DB_MMAP_SIZE_BYTES = 268_435_456;

export function configureReadonlyDb(db: Database, busyTimeoutMs = DB_BUSY_TIMEOUT_MS): void {
  db.exec(`PRAGMA busy_timeout = ${busyTimeoutMs}`);
  db.exec("PRAGMA query_only = ON");
  db.exec(`PRAGMA cache_size = -${READONLY_DB_CACHE_SIZE_KIB}`);
  db.exec("PRAGMA temp_store = MEMORY");
  db.exec(`PRAGMA mmap_size = ${READONLY_DB_MMAP_SIZE_BYTES}`);
}

/** A caller-owned read connection; close it after use. Zero timeout permits async retries. */
export function openReadonlyDb(busyTimeoutMs = DB_BUSY_TIMEOUT_MS): Database {
  const connection = observeSqliteDatabase(new Database(resolveDbPath(), { readonly: true }), {
    database: "web-control-plane",
  });
  try {
    configureReadonlyDb(connection, busyTimeoutMs);
    return connection;
  } catch (error) {
    connection.close();
    throw error;
  }
}

export function db(): Database {
  if (!_db) {
    _db = openReadonlyDb();
  }
  return _db;
}

/** Readonly Spine handle when `spine.sqlite` exists alongside `control-plane.sqlite`. */
export function spineDb(): Database | null {
  const path = resolveSpineDbPath();
  if (_spineDb && _spineDbPath === path) {
    return _spineDb;
  }
  if (_spineDb) {
    _spineDb.close();
    _spineDb = null;
    _spineDbPath = null;
  }
  if (!existsSync(path)) {
    return null;
  }
  const connection = observeSqliteDatabase(new Database(path, { readonly: true }), {
    database: "web-control-plane",
  });
  try {
    configureReadonlyDb(connection);
    _spineDb = connection;
    _spineDbPath = path;
    return _spineDb;
  } catch {
    connection.close();
    return null;
  }
}

/** Call on server shutdown. */
export function closeDb(): void {
  _db?.close();
  _db = null;
  _spineDb?.close();
  _spineDb = null;
  _spineDbPath = null;
}
