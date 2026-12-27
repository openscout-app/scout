import type { Database } from "bun:sqlite";
import { createRequire } from "node:module";
import { existsSync, statSync } from "node:fs";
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

// A write older than the cutoff cannot win for any qualifying session. Carry
// timestamps through discovery instead of rereading each candidate's entire
// history for max() in both WHERE and ORDER BY. Only count full histories
// after paging; the source store may lack indexes on the write timestamps.
function discoverySql(schema: OpenCodeStoreSchema, excludeV2: boolean): string {
  const table = schema === "v2" ? "session_v2" : "session";
  const children = schema === "v2" ? ["session_message"] : ["message", "part"];
  // Batch the counts so even a store without session_id indexes needs
  // only one count pass per child table, not one per returned session.
  const counts = children.map((child) => `
    LEFT JOIN (
      SELECT session_id, count(*) AS n FROM ${child}
      WHERE session_id IN (SELECT id FROM page)
      GROUP BY session_id
    ) ${child}_counts ON ${child}_counts.session_id = page.id`).join("");
  const count = children.map((child) => `coalesce(${child}_counts.n, 0)`).join(" + ");
  return `
    WITH activity(id, touched) AS (
      SELECT id, time_updated FROM ${table} WHERE time_updated >= ?1
      ${children.map((child) => `
      UNION ALL
      SELECT session_id, max(coalesce(time_created, 0), coalesce(time_updated, 0))
      FROM ${child} WHERE time_created >= ?1 OR time_updated >= ?1`).join("")}
    ), latest AS (
      SELECT id, max(touched) AS touched FROM activity GROUP BY id
    ), page AS MATERIALIZED (
      SELECT s.id, latest.touched
      FROM latest JOIN ${table} s ON s.id = latest.id
      ${excludeV2 ? "WHERE NOT EXISTS (SELECT 1 FROM session_v2 v2 WHERE v2.id = s.id)" : ""}
      ORDER BY latest.touched DESC, s.id ASC
      LIMIT ?2
    )
    SELECT s.id, s.directory, s.title, s.parent_id, s.time_created, s.time_updated,
           ${count} AS rows, page.touched AS rows_updated
    FROM page JOIN ${table} s ON s.id = page.id${counts}
    ORDER BY page.touched DESC, s.id ASC`;
}

/**
 * Sessions touched since `since`, newest first; null when the store cannot be
 * read right now so callers never treat a transient error as an empty store.
 */
export function listOpenCodeStoreSessions(dbPath: string, since: number, limit: number): OpenCodeStoreSession[] | null {
  return withDb(dbPath, (db) => listSessions(db, availableSchemas(db), dbPath, since, limit));
}

function listSessions(db: Database, schemas: AvailableSchemas, dbPath: string, since: number, limit: number): OpenCodeStoreSession[] {
  if (!schemas.v2 && !schemas.v1) return [];
  const sessions: OpenCodeStoreSession[] = [];
  for (const schema of ["v2", "v1"] as const) {
    if (!schemas[schema]) continue;
    const sql = discoverySql(schema, schema === "v1" && schemas.v2);
    const rows = db.query(sql).all(since, limit) as SessionRow[];
    for (const row of rows) {
      const session = toSession(dbPath, schema, row);
      if (session && session.timeUpdated >= since) sessions.push(session);
    }
  }
  return sessions
    .sort((left, right) => right.timeUpdated - left.timeUpdated)
    .slice(0, limit);

}

/** One exact session, regardless of age, resolving v2 before v1 per session. */
export function findOpenCodeStoreSession(dbPath: string, sessionId: string): OpenCodeStoreSession | null {
  return withDb(dbPath, (db) => findSession(db, availableSchemas(db), dbPath, sessionId));
}

function findSession(db: Database, schemas: AvailableSchemas, dbPath: string, sessionId: string): OpenCodeStoreSession | null {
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
  const byMessage = new Map<string, Array<Record<string, unknown>>>();
  const parts = db.query(`SELECT message_id, id, time_created, time_updated, data
      FROM part WHERE message_id IN (SELECT value FROM json_each(?))
      ORDER BY message_id, id`).all(JSON.stringify(messages.map(row => row.id))) as Array<Record<string, unknown>>;
  for (const part of parts) {
    const id = text(part.message_id);
    if (!id) continue;
    const group = byMessage.get(id) ?? [];
    group.push(part);
    byMessage.set(id, group);
  }
  return messages.flatMap((row): OpenCodeV1Message[] => {
    const id = text(row.id);
    const data = parseData(row.data);
    if (!id || !data) return [];
    const parts = (byMessage.get(id) ?? []).flatMap((part) => {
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
  return withDb(dbPath, (db) => readTurns(db, availableSchemas(db), sessionId, limit));
}

function readTurns(db: Database, schemas: AvailableSchemas, sessionId: string, limit: number): OpenCodeStoreTurns {
  if (schemas.v2 && db.query("SELECT 1 FROM session_v2 WHERE id = ? LIMIT 1").get(sessionId)) {
    return { schema: "v2", rows: readV2RowsFromDb(db, sessionId, limit) };
  }
  if (schemas.v1 && db.query("SELECT 1 FROM session WHERE id = ? LIMIT 1").get(sessionId)) {
    return { schema: "v1", messages: readV1MessagesFromDb(db, sessionId, limit) };
  }
  return { schema: "missing" };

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

export type StoreRequest =
  | { kind: "list"; path: string; since: number; limit: number }
  | { kind: "state"; path: string; id: string }
  | { kind: "turns"; path: string; id: string; limit: number };

// Used only by the tail worker. data_version is comparable on the SAME
// connection. Never keep a read transaction open between worker requests.
export class OpenCodeStoreReader {
  private current?: { db: Database; path: string; ino: number; dev: number; version: number; schemas: AvailableSchemas };
  private page?: { since: number; limit: number; sessions: OpenCodeStoreSession[] };
  private readonly states = new Map<string, OpenCodeStoreFingerprint>();

  close(): void {
    this.current?.db.close();
    this.current = undefined;
    this.page = undefined;
    this.states.clear();
  }

  read(request: StoreRequest): OpenCodeStoreSession[] | OpenCodeStoreFingerprint | OpenCodeStoreTurns | null {
    const { path } = request;
    try {
      const { dev, ino } = statSync(path);
      let active = this.current;
      if (!active || active.path !== path || active.ino !== ino || active.dev !== dev) {
        this.close();
        const db = openSqlite(path);
        this.current = active = { db, path, ino, dev, version: -1, schemas: { v1: false, v2: false } };
        db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
      }
      const { db } = active;
      const { data_version } = db.query("PRAGMA data_version").get() as { data_version: number };
      if (data_version !== active.version) {
        this.page = undefined;
        this.states.clear();
        active.schemas = availableSchemas(db);
        active.version = data_version;
      }
      const { schemas } = active;
      if (request.kind === "turns") return readTurns(db, schemas, request.id, request.limit);
      if (request.kind === "state") {
        const cached = this.states.get(request.id);
        if (cached) return cached;
        const row = findSession(db, schemas, path, request.id);
        if (!row) return null;
        const state = { rows: row.rows, updatedAt: row.timeUpdated };
        if (this.states.size < 256) this.states.set(request.id, state);
        return state;
      }
      const { since, limit } = request;
      // Narrower time windows are prefixes of this newest-first result.
      if (this.page && since >= this.page.since && limit <= this.page.limit) {
        return this.page.sessions.filter(s => s.timeUpdated >= since).slice(0, limit);
      }
      const sessions = listSessions(db, schemas, path, since, limit);
      this.page = { since, limit, sessions };
      for (const row of sessions.slice(0, 256)) {
        this.states.set(row.id, { rows: row.rows, updatedAt: row.timeUpdated });
      }
      return sessions;
    } catch (error) {
      this.close();
      if (isSqliteLockError(error) || existsSync(path + "-wal")) return null;
      // Retain the existing sidecar-free read fallback, with no caching.
      switch (request.kind) {
        case "list": return listOpenCodeStoreSessions(path, request.since, request.limit);
        case "state": return readOpenCodeStoreFingerprint(path, request.id);
        case "turns": return readOpenCodeStoreTurns(path, request.id, request.limit);
      }
    }
  }
}
