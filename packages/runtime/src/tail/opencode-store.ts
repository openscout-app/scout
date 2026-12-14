import type { Database } from "bun:sqlite";
import { createRequire } from "node:module";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { discoveryDirectoryEntries } from "./discovery-directory.js";

/**
 * Read-only access to OpenCode's SQLite store (`opencode.db`).
 *
 * OpenCode 2 keeps sessions in `session_v2` and their turns in
 * `session_message`. OpenCode 1.x releases that moved off the JSON `storage/`
 * tree wrote `session`, `message` and `part`; those tables stay in a 2.x
 * database after migration. Every session shares the one file, so callers key
 * watchers and replays by session id, never by path alone.
 *
 * The store is observed source material. It is opened read-only, never
 * created, and every read tolerates a locked or busy database.
 */

/** bun:sqlite loads on first use, so the Node headless entry can bundle this module. */
function openSqlite(filename: string): Database {
  const { Database: SqliteDatabase } = createRequire(import.meta.url)("bun:sqlite") as typeof import("bun:sqlite");
  return new SqliteDatabase(filename, { readonly: true, create: false });
}

const BUSY_TIMEOUT_MS = 100;

export type OpenCodeStoreSchema = "v2" | "v1";

export type OpenCodeStoreSession = {
  dbPath: string;
  schema: OpenCodeStoreSchema;
  id: string;
  directory: string | null;
  title: string | null;
  parentId: string | null;
  timeCreated: number | null;
  timeUpdated: number;
  /** Rows the session holds (session_message for v2, message + part for v1). */
  rows: number;
};

export type OpenCodeStoreFingerprint = { rows: number; updatedAt: number };

export type OpenCodeV2Row = {
  id: string;
  type: string;
  seq: number;
  timeCreated: number;
  timeUpdated: number;
  data: Record<string, unknown> | null;
};

export type OpenCodeV1Message = {
  id: string;
  timeCreated: number;
  timeUpdated: number;
  data: Record<string, unknown>;
  parts: Array<{ id: string; timeCreated: number; timeUpdated: number; data: Record<string, unknown> }>;
};

export type OpenCodeStoreTurns =
  | { schema: "v2"; rows: OpenCodeV2Row[] }
  | { schema: "v1"; messages: OpenCodeV1Message[] }
  | { schema: "missing" };

/** `opencode.db`, plus any per-channel `opencode-<channel>.db`, in OpenCode's data directory. */
export function opencodeDbPaths(dataDir: string): string[] {
  const explicit = process.env.OPENSCOUT_TAIL_OPENCODE_DB?.trim();
  if (explicit) return existsSync(explicit) ? [explicit] : [];
  const entries = discoveryDirectoryEntries(dataDir);
  return entries
    .filter((entry) => entry === "opencode.db" || /^opencode-[\w.-]+\.db$/u.test(entry))
    .sort((left, right) => (left === "opencode.db" ? -1 : right === "opencode.db" ? 1 : left.localeCompare(right)))
    .map((entry) => join(dataDir, entry));
}

export function isOpenCodeDbPath(path: string): boolean {
  return path.endsWith(".db");
}

function isSqliteLockError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown }).code;
  if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") return true;
  const errno = (error as { errno?: unknown }).errno;
  if (errno === 5 || errno === 6) return true;
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" && /\b(?:database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED)\b/iu.test(message);
}

/**
 * Open read-only. A live writer keeps a WAL beside the file, which a read-only
 * connection follows. A checkpointed WAL-mode file without its sidecars can
 * refuse a plain read-only open, so fall back to an immutable read then.
 */
function withDb<T>(dbPath: string, read: (db: Database) => T): T | null {
  const candidates = [dbPath];
  if (!existsSync(`${dbPath}-wal`)) candidates.push(`${pathToFileURL(dbPath).href}?immutable=1`);
  for (const filename of candidates) {
    let db: Database | undefined;
    try {
      db = openSqlite(filename);
      try {
        db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
      } catch {
        /* Older builds without the pragma still read. */
      }
      return read(db);
    } catch (error) {
      // Never bypass an active lock with immutable mode, which ignores locking.
      if (isSqliteLockError(error)) return null;
      // A missing sidecar, missing table, or unreadable file: try the next
      // open mode, then report null for this pass.
    } finally {
      try {
        db?.close();
      } catch {
        /* ignore */
      }
    }
  }
  return null;
}

type AvailableSchemas = { v2: boolean; v1: boolean };

function availableSchemas(db: Database): AvailableSchemas {
  const tables = new Set(
    (db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('session_v2', 'session_message', 'session', 'message', 'part')").all() as Array<{ name: string }>)
      .map((row) => row.name),
  );
  return {
    v2: tables.has("session_v2") && tables.has("session_message"),
    v1: tables.has("session") && tables.has("message") && tables.has("part"),
  };
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function int(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function parseData(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "string") return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

type SessionRow = {
  id: unknown;
  directory: unknown;
  title: unknown;
  parent_id: unknown;
  time_created: unknown;
  time_updated: unknown;
  rows: unknown;
  rows_updated: unknown;
};

function toSession(dbPath: string, schema: OpenCodeStoreSchema, row: SessionRow): OpenCodeStoreSession | null {
  const id = text(row.id);
  if (!id) return null;
  return {
    dbPath,
    schema,
    id,
    directory: text(row.directory),
    title: text(row.title),
    parentId: text(row.parent_id),
    timeCreated: int(row.time_created),
    timeUpdated: Math.max(int(row.time_updated) ?? 0, int(row.rows_updated) ?? 0),
    rows: int(row.rows) ?? 0,
  };
}

const V2_SESSION_COLUMNS = `
  s.id, s.directory, s.title, s.parent_id, s.time_created, s.time_updated,
  (SELECT count(*) FROM session_message m WHERE m.session_id = s.id) AS rows,
  coalesce(
    (SELECT max(max(coalesce(m.time_updated, 0), coalesce(m.time_created, 0))) FROM session_message m WHERE m.session_id = s.id),
    0
  ) AS rows_updated`;

const V1_SESSION_COLUMNS = `
  s.id, s.directory, s.title, s.parent_id, s.time_created, s.time_updated,
  (SELECT count(*) FROM message m WHERE m.session_id = s.id)
    + (SELECT count(*) FROM part p WHERE p.session_id = s.id) AS rows,
  max(
    coalesce(
      (SELECT max(max(coalesce(m.time_updated, 0), coalesce(m.time_created, 0))) FROM message m WHERE m.session_id = s.id),
      0
    ),
    coalesce(
      (SELECT max(max(coalesce(p.time_updated, 0), coalesce(p.time_created, 0))) FROM part p WHERE p.session_id = s.id),
      0
    )
  ) AS rows_updated`;

/**
 * Sessions touched since `since`, newest first; null when the store cannot be
 * read right now so callers never treat a transient error as an empty store.
 */
export function listOpenCodeStoreSessions(dbPath: string, since: number, limit: number): OpenCodeStoreSession[] | null {
  return withDb(dbPath, (db) => {
    const schemas = availableSchemas(db);
    if (!schemas.v2 && !schemas.v1) return [];
    const sessions: OpenCodeStoreSession[] = [];
    // Rank by effective latest activity (session row plus message/part writes)
    // before applying SQL LIMIT so an active session whose session.time_updated
    // lags behind its turns is never dropped by the cap.
    if (schemas.v2) {
      const rows = db.query(`
          WITH candidates AS (
            SELECT id FROM session_v2 WHERE time_updated >= ?1
            UNION
            SELECT session_id AS id FROM session_message WHERE time_created >= ?1 OR time_updated >= ?1
          ),
          ranked AS (
            SELECT ${V2_SESSION_COLUMNS}
            FROM candidates c
            JOIN session_v2 s ON s.id = c.id
          )
          SELECT id, directory, title, parent_id, time_created, time_updated, rows, rows_updated
          FROM ranked
          WHERE max(coalesce(time_updated, 0), rows_updated) >= ?1
          ORDER BY max(coalesce(time_updated, 0), rows_updated) DESC, id ASC
          LIMIT ?2`).all(since, limit) as SessionRow[];
      for (const row of rows) {
        const session = toSession(dbPath, "v2", row);
        if (session && session.timeUpdated >= since) sessions.push(session);
      }
    }
    if (schemas.v1) {
      const excludeV2 = schemas.v2 ? "WHERE NOT EXISTS (SELECT 1 FROM session_v2 v2 WHERE v2.id = s.id)" : "";
      const rows = db.query(`
          WITH candidates AS (
            SELECT id FROM session WHERE time_updated >= ?1
            UNION
            SELECT session_id AS id FROM message WHERE time_created >= ?1 OR time_updated >= ?1
            UNION
            SELECT session_id AS id FROM part WHERE time_created >= ?1 OR time_updated >= ?1
          ),
          ranked AS (
            SELECT ${V1_SESSION_COLUMNS}
            FROM candidates c
            JOIN session s ON s.id = c.id
            ${excludeV2}
          )
          SELECT id, directory, title, parent_id, time_created, time_updated, rows, rows_updated
          FROM ranked
          WHERE max(coalesce(time_updated, 0), rows_updated) >= ?1
          ORDER BY max(coalesce(time_updated, 0), rows_updated) DESC, id ASC
          LIMIT ?2`).all(since, limit) as SessionRow[];
      for (const row of rows) {
        const session = toSession(dbPath, "v1", row);
        if (session && session.timeUpdated >= since) sessions.push(session);
      }
    }
    return sessions
      .sort((left, right) => right.timeUpdated - left.timeUpdated)
      .slice(0, limit);
  });
}

/** One exact session, regardless of age, resolving v2 before v1 per session. */
export function findOpenCodeStoreSession(dbPath: string, sessionId: string): OpenCodeStoreSession | null {
  return withDb(dbPath, (db) => {
    const schemas = availableSchemas(db);
    if (schemas.v2) {
      const row = db.query(`SELECT ${V2_SESSION_COLUMNS} FROM session_v2 s WHERE s.id = ?`).get(sessionId) as SessionRow | null;
      const session = row ? toSession(dbPath, "v2", row) : null;
      if (session) return session;
    }
    if (schemas.v1) {
      const row = db.query(`SELECT ${V1_SESSION_COLUMNS} FROM session s WHERE s.id = ?`).get(sessionId) as SessionRow | null;
      const session = row ? toSession(dbPath, "v1", row) : null;
      if (session) return session;
    }
    return null;
  });
}

/** Row count and newest write for one session; null when the store cannot be read now. */
export function readOpenCodeStoreFingerprint(dbPath: string, sessionId: string): OpenCodeStoreFingerprint | null {
  const session = findOpenCodeStoreSession(dbPath, sessionId);
  return session ? { rows: session.rows, updatedAt: session.timeUpdated } : null;
}

function readV2RowsFromDb(db: Database, sessionId: string, limit: number): OpenCodeV2Row[] {
  const rows = db.query(`SELECT id, type, seq, time_created, time_updated, data FROM session_message
      WHERE session_id = ? ORDER BY seq DESC LIMIT ?`).all(sessionId, limit) as Array<Record<string, unknown>>;
  return rows.reverse().flatMap((row): OpenCodeV2Row[] => {
    const id = text(row.id);
    const type = text(row.type);
    if (!id || !type) return [];
    return [{
      id,
      type,
      seq: int(row.seq) ?? 0,
      timeCreated: int(row.time_created) ?? 0,
      timeUpdated: int(row.time_updated) ?? 0,
      data: parseData(row.data),
    }];
  });
}

function readV1MessagesFromDb(db: Database, sessionId: string, limit: number): OpenCodeV1Message[] {
  const messages = (db.query(`SELECT id, time_created, time_updated, data FROM message
      WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT ?`).all(sessionId, limit) as Array<Record<string, unknown>>)
    .reverse();
  const partsQuery = db.query("SELECT id, time_created, time_updated, data FROM part WHERE message_id = ? ORDER BY id");
  return messages.flatMap((row): OpenCodeV1Message[] => {
    const id = text(row.id);
    const data = parseData(row.data);
    if (!id || !data) return [];
    const parts = (partsQuery.all(id) as Array<Record<string, unknown>>).flatMap((part) => {
      const partId = text(part.id);
      const partData = parseData(part.data);
      return partId && partData
        ? [{ id: partId, timeCreated: int(part.time_created) ?? 0, timeUpdated: int(part.time_updated) ?? 0, data: partData }]
        : [];
    });
    return [{ id, timeCreated: int(row.time_created) ?? 0, timeUpdated: int(row.time_updated) ?? 0, data, parts }];
  });
}

/**
 * Read turns for one session using its own schema (preferring v2 when present
 * in session_v2). Returns null when the store cannot be read right now.
 */
export function readOpenCodeStoreTurns(dbPath: string, sessionId: string, limit: number): OpenCodeStoreTurns | null {
  return withDb(dbPath, (db) => {
    const schemas = availableSchemas(db);
    if (schemas.v2 && db.query("SELECT 1 FROM session_v2 WHERE id = ? LIMIT 1").get(sessionId)) {
      return { schema: "v2", rows: readV2RowsFromDb(db, sessionId, limit) };
    }
    if (schemas.v1 && db.query("SELECT 1 FROM session WHERE id = ? LIMIT 1").get(sessionId)) {
      return { schema: "v1", messages: readV1MessagesFromDb(db, sessionId, limit) };
    }
    return { schema: "missing" };
  });
}

/** The newest `limit` turns of one OpenCode 2 session, oldest first; null when unreadable. */
export function readOpenCodeV2Rows(dbPath: string, sessionId: string, limit: number): OpenCodeV2Row[] | null {
  return withDb(dbPath, (db) => readV2RowsFromDb(db, sessionId, limit));
}

/** The newest `limit` messages of one OpenCode 1.x session with their parts, oldest first. */
export function readOpenCodeV1Messages(dbPath: string, sessionId: string, limit: number): OpenCodeV1Message[] | null {
  return withDb(dbPath, (db) => readV1MessagesFromDb(db, sessionId, limit));
}

/** The WAL that a live writer appends to; it changes before the main file does. */
export function opencodeDbWatchPath(dbPath: string): string {
  const wal = `${dbPath}-wal`;
  return existsSync(wal) ? wal : dbPath;
}
