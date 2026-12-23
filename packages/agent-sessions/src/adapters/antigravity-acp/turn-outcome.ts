import { constants, copyFileSync, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_ANTIGRAVITY_APP_DATA_DIR,
  isValidAntigravityAppDataDir,
  resolveAntigravitySessionAppDataDir,
} from "./app-data-dir.js";

/**
 * agy answers a failed turn (quota, an API error, a broken session) with a
 * plain end_turn over ACP. The failure is only in its conversation log, as an
 * error step. Read the steps the current prompt added, read-only, and report
 * what they show.
 */

// CORTEX_STEP_TYPE_ERROR_MESSAGE in agy's trajectory.
const ERROR_STEP_TYPE = 17;
// The error text leads the payload; a Go stack trace follows it.
const MAX_ERROR_PAYLOAD_BYTES = 16_384;
const NATIVE_SESSION_ID = /^[\w-]+$/;
const QUOTA = /\breason:QUOTA_EXHAUSTED\b|\bRESOURCE_EXHAUSTED\b|\bError 429\b|\(code 429\)/;
const BROKEN_SESSION = /\bmessages\.\d+\.content\.\d+(?:\.thinking\.signature: Field required|: Invalid `signature` in `thinking` block)/;
const API_ERROR = /Error (\d{3}), Message: ((?:(?!, Status: |Error \d{3}, Message: ).)+), Status: ([A-Z_]+|\d{3}[^,\n]*)/s;
const STATUS_ERROR = /(?<![A-Z_])([A-Z_]+) \(code (\d{3})\): (\P{Cc}+)/u;

export type AntigravityTurnOutcome =
  | { kind: "ok" }
  | { kind: "failed"; reason: "usage_limit" | "broken_session" | "error"; message: string };

type Row = Record<string, unknown>;
type Statement = { get(...params: unknown[]): Row | undefined };
type Database = { prepare(sql: string): Statement; exec(sql: string): void; close(): void };
type DatabaseCtor = new (path: string, options?: { readOnly?: boolean }) => Database;

let databaseCtor: DatabaseCtor | null | undefined;

async function loadDatabase(): Promise<DatabaseCtor | null> {
  if (databaseCtor !== undefined) return databaseCtor;
  try {
    const sqlite = await import("node:sqlite") as { DatabaseSync: DatabaseCtor };
    databaseCtor = sqlite.DatabaseSync;
  } catch {
    databaseCtor = null;
  }
  return databaseCtor;
}

export function antigravityConversationPath(
  nativeSessionId: string,
  home = homedir(),
  appDataDir?: string,
): string | null {
  if (!NATIVE_SESSION_ID.test(nativeSessionId)) return null;
  const resolvedDir = appDataDir !== undefined
    ? (isValidAntigravityAppDataDir(appDataDir) ? appDataDir.trim() : null)
    : (resolveAntigravitySessionAppDataDir(nativeSessionId, home) ?? DEFAULT_ANTIGRAVITY_APP_DATA_DIR);
  if (!resolvedDir) return null;
  return join(home, ".gemini", resolvedDir, "conversations", `${nativeSessionId}.db`);
}

function walIsEmpty(file: string): boolean {
  try {
    return statSync(`${file}-wal`).size === 0;
  } catch {
    return true;
  }
}

/**
 * Open agy's log without writing to it. A plain read-only open needs agy's
 * -shm file, and some SQLite builds refuse it anyway. With no pending WAL,
 * immutable is exact. Otherwise read a clone, which on APFS costs nothing.
 */
function withSteps<A>(Ctor: DatabaseCtor, file: string, read: (database: Database) => A): A | undefined {
  const query = (database: Database) => {
    try {
      database.exec("PRAGMA busy_timeout = 100");
      const hasSteps = database.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'steps'").get();
      return hasSteps ? read(database) : undefined;
    } finally {
      database.close();
    }
  };
  try {
    return query(new Ctor(file, { readOnly: true }));
  } catch {}
  if (walIsEmpty(file)) {
    try {
      return query(new Ctor(`file:${file}?immutable=1`, { readOnly: true }));
    } catch {}
  }
  const dir = mkdtempSync(join(tmpdir(), "scout-agy-log-"));
  try {
    const copy = join(dir, "log.db");
    copyFileSync(file, copy, constants.COPYFILE_FICLONE);
    if (existsSync(`${file}-wal`)) copyFileSync(`${file}-wal`, `${copy}-wal`, constants.COPYFILE_FICLONE);
    return query(new Ctor(copy));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** The last step index before a prompt, or -1. Null when the log can't be read. */
export async function antigravityLastStepIndex(
  nativeSessionId: string,
  home?: string,
  appDataDir?: string,
): Promise<number | null> {
  const file = antigravityConversationPath(nativeSessionId, home, appDataDir);
  const Ctor = await loadDatabase();
  if (!file || !Ctor || !existsSync(file)) return file && Ctor ? -1 : null;
  try {
    const index = withSteps(Ctor, file, (database) => database.prepare("SELECT max(idx) AS idx FROM steps").get()?.idx);
    return typeof index === "number" ? index : -1;
  } catch {
    return null;
  }
}

/** What the steps after `index` show. Anything unreadable counts as ok: the check only adds failures. */
export async function antigravityTurnOutcome(
  nativeSessionId: string,
  index: number,
  home?: string,
  appDataDir?: string,
): Promise<AntigravityTurnOutcome> {
  const file = antigravityConversationPath(nativeSessionId, home, appDataDir);
  const Ctor = await loadDatabase();
  if (!file || !Ctor || !existsSync(file)) return { kind: "ok" };
  try {
    const last = withSteps(Ctor, file, (database) => {
      const row = database.prepare(
        "SELECT step_type AS type, substr(step_payload, 1, ?) AS payload FROM steps WHERE idx > ? ORDER BY idx DESC LIMIT 1",
      ).get(MAX_ERROR_PAYLOAD_BYTES, index);
      return row ? { type: row.type, payload: row.payload } : undefined;
    });
    if (!last || last.type !== ERROR_STEP_TYPE) return { kind: "ok" };
    return classifyAntigravityError(decodePayload(last.payload));
  } catch {
    return { kind: "ok" };
  }
}

function decodePayload(payload: unknown): string {
  if (payload instanceof Uint8Array) return new TextDecoder("utf-8", { fatal: false }).decode(payload);
  return typeof payload === "string" ? payload : "";
}

/** Classify an error step's text. Exported for tests. */
export function classifyAntigravityError(text: string): AntigravityTurnOutcome {
  const api = API_ERROR.exec(text);
  const status = api ? null : STATUS_ERROR.exec(text);
  const detail = api
    ? `${api[2]!.trim()} (${api[3]!.trim()}, HTTP ${api[1]})`
    : status
      ? `${status[3]!.trim()} (${status[1]}, HTTP ${status[2]})`
      : firstLine(text);
  if (QUOTA.test(text)) {
    return { kind: "failed", reason: "usage_limit", message: `Antigravity is out of quota: ${detail}` };
  }
  if (BROKEN_SESSION.test(text)) {
    return {
      kind: "failed",
      reason: "broken_session",
      message: "This Antigravity conversation has a saved thinking block the model refuses. Start a new session.",
    };
  }
  return { kind: "failed", reason: "error", message: `Antigravity failed: ${detail}` };
}

function firstLine(text: string): string {
  // Keep printable text only; the payload is protobuf with the message inside.
  const printable = text.replace(/[^\P{Cc}\n]+/gu, " ").split("\n").map((line) => line.trim()).find((line) => line.length > 8);
  return (printable ?? "unknown error").slice(0, 400);
}
