/**
 * Durable SQLite store for workspace suggestion watermarks, event deduplication,
 * and immutable suggestion cards.
 */

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type {
  WorkspaceSource,
  WorkspaceSuggestionRecord,
  WorkspaceSuggestionStatus,
} from "@openscout/protocol";
import { openRuntimeSqliteDatabase, type ControlPlaneSqliteDatabase } from "../sqlite-adapter.js";
import { workspaceSuggestionsDbPath } from "./config.js";

export class WorkspaceSuggestionConflictError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceSuggestionConflictError";
  }
}

export class WorkspaceSuggestionNotFoundError extends Error {
  readonly status = 404;
  constructor(message: string) {
    super(message);
    this.name = "WorkspaceSuggestionNotFoundError";
  }
}

type SuggestionRow = {
  id: string;
  version: string;
  content_hash: string;
  status: string;
  rule_id: string;
  created_at: number;
  updated_at: number;
  record_json: string;
};

export class WorkspaceSuggestionStore {
  private readonly db: ControlPlaneSqliteDatabase;

  constructor(dbPath = workspaceSuggestionsDbPath()) {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = openRuntimeSqliteDatabase(dbPath, { create: true });
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS workspace_watermarks (
        source TEXT NOT NULL,
        account_id TEXT NOT NULL,
        scope_key TEXT NOT NULL,
        cursor TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (source, account_id, scope_key)
      );

      CREATE TABLE IF NOT EXISTS workspace_seen_events (
        source TEXT NOT NULL,
        account_id TEXT NOT NULL,
        external_id TEXT NOT NULL,
        rule_id TEXT NOT NULL,
        seen_at INTEGER NOT NULL,
        PRIMARY KEY (source, account_id, external_id, rule_id)
      );

      CREATE TABLE IF NOT EXISTS workspace_suggestions (
        id TEXT PRIMARY KEY,
        version TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        status TEXT NOT NULL,
        rule_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        record_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_workspace_suggestions_status_created
        ON workspace_suggestions (status, created_at DESC);
    `);
  }

  close(): void {
    this.db.close?.();
  }

  getWatermark(source: WorkspaceSource, accountId: string, scopeKey: string): string | null {
    const row = this.db
      .query<{ cursor: string }>(
        "SELECT cursor FROM workspace_watermarks WHERE source = ? AND account_id = ? AND scope_key = ?",
      )
      .get(source, accountId, scopeKey);
    return row?.cursor ?? null;
  }

  setWatermark(source: WorkspaceSource, accountId: string, scopeKey: string, cursor: string, now = Date.now()): void {
    this.db
      .query(
        `INSERT INTO workspace_watermarks (source, account_id, scope_key, cursor, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(source, account_id, scope_key)
         DO UPDATE SET cursor = excluded.cursor, updated_at = excluded.updated_at`,
      )
      .run(source, accountId, scopeKey, cursor, now);
  }

  hasSeenEvent(source: WorkspaceSource, accountId: string, externalId: string, ruleId: string): boolean {
    const row = this.db
      .query<{ seen_at: number }>(
        "SELECT seen_at FROM workspace_seen_events WHERE source = ? AND account_id = ? AND external_id = ? AND rule_id = ?",
      )
      .get(source, accountId, externalId, ruleId);
    return row !== null;
  }

  /** Atomically mark an event seen. Returns false if already recorded. */
  claimEvent(source: WorkspaceSource, accountId: string, externalId: string, ruleId: string, now = Date.now()): boolean {
    if (this.hasSeenEvent(source, accountId, externalId, ruleId)) return false;
    this.db
      .query(
        `INSERT OR IGNORE INTO workspace_seen_events (source, account_id, external_id, rule_id, seen_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(source, accountId, externalId, ruleId, now);
    return true;
  }

  countCreatedSince(sinceMs: number): number {
    const row = this.db
      .query<{ total: number }>("SELECT COUNT(*) AS total FROM workspace_suggestions WHERE created_at >= ?")
      .get(sinceMs);
    return row?.total ?? 0;
  }

  countByStatus(status: WorkspaceSuggestionStatus): number {
    const row = this.db
      .query<{ total: number }>("SELECT COUNT(*) AS total FROM workspace_suggestions WHERE status = ?")
      .get(status);
    return row?.total ?? 0;
  }

  insertSuggestion(record: WorkspaceSuggestionRecord): void {
    this.db
      .query(
        `INSERT INTO workspace_suggestions (id, version, content_hash, status, rule_id, created_at, updated_at, record_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.id,
        record.version,
        record.contentHash,
        record.status,
        record.ruleId,
        record.createdAt,
        record.updatedAt,
        JSON.stringify(record),
      );
  }

  getSuggestion(id: string): WorkspaceSuggestionRecord | null {
    const row = this.db
      .query<SuggestionRow>("SELECT * FROM workspace_suggestions WHERE id = ?")
      .get(id);
    if (!row) return null;
    try {
      return JSON.parse(row.record_json) as WorkspaceSuggestionRecord;
    } catch {
      return null;
    }
  }

  listSuggestions(options: { status?: WorkspaceSuggestionStatus; limit?: number } = {}): WorkspaceSuggestionRecord[] {
    const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
    const rows = options.status
      ? this.db
          .query<SuggestionRow>(
            "SELECT * FROM workspace_suggestions WHERE status = ? ORDER BY created_at DESC LIMIT ?",
          )
          .all(options.status, limit)
      : this.db
          .query<SuggestionRow>(
            "SELECT * FROM workspace_suggestions ORDER BY created_at DESC LIMIT ?",
          )
          .all(limit);

    const out: WorkspaceSuggestionRecord[] = [];
    for (const row of rows) {
      try {
        out.push(JSON.parse(row.record_json) as WorkspaceSuggestionRecord);
      } catch {
        // Skip corrupt rows cleanly.
      }
    }
    return out;
  }

  updateStatus(
    id: string,
    expectedVersion: string,
    nextStatus: WorkspaceSuggestionStatus,
    nextVersion: string,
    now = Date.now(),
  ): WorkspaceSuggestionRecord {
    const existing = this.getSuggestion(id);
    if (!existing) throw new WorkspaceSuggestionNotFoundError(`suggestion not found: ${id}`);
    if (existing.version !== expectedVersion) {
      throw new WorkspaceSuggestionConflictError(`stale suggestion version for ${id}`);
    }
    const updated: WorkspaceSuggestionRecord = {
      ...existing,
      version: nextVersion,
      status: nextStatus,
      updatedAt: now,
    };
    this.db
      .query(
        `UPDATE workspace_suggestions
         SET version = ?, status = ?, updated_at = ?, record_json = ?
         WHERE id = ? AND version = ?`,
      )
      .run(nextVersion, nextStatus, now, JSON.stringify(updated), id, expectedVersion);
    return updated;
  }

  supersedeSuggestion(
    oldId: string,
    expectedVersion: string,
    replacement: WorkspaceSuggestionRecord,
    oldNextVersion: string,
    now = Date.now(),
  ): { previous: WorkspaceSuggestionRecord; replacement: WorkspaceSuggestionRecord } {
    const existing = this.getSuggestion(oldId);
    if (!existing) throw new WorkspaceSuggestionNotFoundError(`suggestion not found: ${oldId}`);
    if (existing.version !== expectedVersion) {
      throw new WorkspaceSuggestionConflictError(`stale suggestion version for ${oldId}`);
    }
    const superseded: WorkspaceSuggestionRecord = {
      ...existing,
      version: oldNextVersion,
      status: "superseded",
      supersededById: replacement.id,
      updatedAt: now,
    };
    this.db
      .query(
        `UPDATE workspace_suggestions
         SET version = ?, status = ?, updated_at = ?, record_json = ?
         WHERE id = ? AND version = ?`,
      )
      .run(oldNextVersion, "superseded", now, JSON.stringify(superseded), oldId, expectedVersion);
    this.insertSuggestion(replacement);
    return { previous: superseded, replacement };
  }
}
