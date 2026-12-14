import type { Database } from "bun:sqlite";
import { createRequire } from "node:module";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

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

/** `opencode.db`, plus any per-channel `opencode-<channel>.db`, in OpenCode's data directory. */
export function opencodeDbPaths(dataDir: string): string[] {
  const explicit = process.env.OPENSCOUT_TAIL_OPENCODE_DB?.trim();
  if (explicit) return existsSync(explicit) ? [explicit] : [];
  let entries: string[];
  try {
    entries = readdirSync(dataDir);
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry === "opencode.db" || /^opencode-[\w.-]+\.db$/u.test(entry))
    .sort((left, right) => (left === "opencode.db" ? -1 : right === "opencode.db" ? 1 : left.localeCompare(right)))
    .map((entry) => join(dataDir, entry));
}

export function isOpenCodeDbPath(path: string): boolean {
  return path.endsWith(".db");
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
    } catch {
      // SQLITE_BUSY, SQLITE_LOCKED, a missing table or an unreadable file:
      // try the next open mode, then report nothing for this pass.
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

function schemaOf(db: Database): OpenCodeStoreSchema | null {
  const tables = new Set(
    (db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('session_v2', 'session_message', 'session', 'message', 'part')").all() as Array<{ name: string }>)
      .map((row) => row.name),
  );
  if (tables.has("session_v2") && tables.has("session_message")) return "v2";
  if (tables.has("session") && tables.has("message") && tables.has("part")) return "v1";
  return null;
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
  (SELECT max(m.time_updated) FROM session_message m WHERE m.session_id = s.id) AS rows_updated`;

const V1_SESSION_COLUMNS = `
  s.id, s.directory, s.title, s.parent_id, s.time_created, s.time_updated,
  (SELECT count(*) FROM message m WHERE m.session_id = s.id)
    + (SELECT count(*) FROM part p WHERE p.session_id = s.id) AS rows,
  max(
    coalesce((SELECT max(m.time_updated) FROM message m WHERE m.session_id = s.id), 0),
    coalesce((SELECT max(p.time_updated) FROM part p WHERE p.session_id = s.id), 0)
  ) AS rows_updated`;

/** Sessions touched since `since`, newest first. */
export function listOpenCodeStoreSessions(dbPath: string, since: number, limit: number): OpenCodeStoreSession[] {
  return withDb(dbPath, (db) => {
    const schema = schemaOf(db);
    if (!schema) return [];
    // A session's own time_updated moves with each turn; a turn row newer than
    // the session covers a writer that has not touched the session row yet.
    const rows = schema === "v2"
      ? db.query(`SELECT ${V2_SESSION_COLUMNS} FROM session_v2 s
          WHERE s.time_updated >= ?1
             OR s.id IN (SELECT session_id FROM session_message WHERE time_created >= ?1)
          ORDER BY s.time_updated DESC LIMIT ?2`).all(since, limit) as SessionRow[]
      : db.query(`SELECT ${V1_SESSION_COLUMNS} FROM session s
          WHERE s.time_updated >= ?1
             OR s.id IN (SELECT session_id FROM message WHERE time_created >= ?1)
          ORDER BY s.time_updated DESC LIMIT ?2`).all(since, limit) as SessionRow[];
    return rows
      .map((row) => toSession(dbPath, schema, row))
      .filter((session): session is OpenCodeStoreSession => Boolean(session))
      .filter((session) => session.timeUpdated >= since);
  }) ?? [];
}

/** One exact session, regardless of age. */
export function findOpenCodeStoreSession(dbPath: string, sessionId: string): OpenCodeStoreSession | null {
  return withDb(dbPath, (db) => {
    const schema = schemaOf(db);
    if (!schema) return null;
    const row = schema === "v2"
      ? db.query(`SELECT ${V2_SESSION_COLUMNS} FROM session_v2 s WHERE s.id = ?`).get(sessionId) as SessionRow | null
      : db.query(`SELECT ${V1_SESSION_COLUMNS} FROM session s WHERE s.id = ?`).get(sessionId) as SessionRow | null;
    return row ? toSession(dbPath, schema, row) : null;
  });
}

/** Row count and newest write for one session; null when the store cannot be read now. */
export function readOpenCodeStoreFingerprint(dbPath: string, sessionId: string): OpenCodeStoreFingerprint | null {
  const session = findOpenCodeStoreSession(dbPath, sessionId);
  return session ? { rows: session.rows, updatedAt: session.timeUpdated } : null;
}

/** The newest `limit` turns of one OpenCode 2 session, oldest first; null when unreadable. */
export function readOpenCodeV2Rows(dbPath: string, sessionId: string, limit: number): OpenCodeV2Row[] | null {
  return withDb(dbPath, (db) => {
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
  });
}

/** The newest `limit` messages of one OpenCode 1.x session with their parts, oldest first. */
export function readOpenCodeV1Messages(dbPath: string, sessionId: string, limit: number): OpenCodeV1Message[] | null {
  return withDb(dbPath, (db) => {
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
  });
}

/** The WAL that a live writer appends to; it changes before the main file does. */
export function opencodeDbWatchPath(dbPath: string): string {
  const wal = `${dbPath}-wal`;
  return existsSync(wal) ? wal : dbPath;
}
