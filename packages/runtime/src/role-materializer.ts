/**
 * Isolated background Role Materializer, durable SQL role state, and viewer
 * cursor store.
 *
 * Key invariants:
 * - User/agent-authored `routine.ts` executes ONLY inside an isolated child
 *   `bun` subprocess via `execSystemFile` (never `import()`ed in broker).
 * - Monotonic published `generation` per (workspace, role) fences publication
 *   so a slower/older run can never overwrite newer published state.
 * - Original `materializedAt` (`aggregatedAt`) is strictly preserved on reuse.
 * - Durable `role_working_state` uses monotonic `revision` CAS + 16 KB hard cap.
 * - `role_viewer_cursors` advances monotonically via explicit `markSeen` (GET is
 *   100% side-effect-free), and `leftCutIds` is gated strictly on
 *   `collected[source].coverage === "complete"`.
 */

import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { Database } from "bun:sqlite";
import {
  DEFAULT_SCOPE_TAXONOMY,
  type CitedRef,
  type MaterializationStore,
  type RoleLimitsConfig,
  type RoleMaterializationRecord,
  type RoleMaterializerError,
  type RoleMaterializerMode,
  type RoleMaterializerThrottleReason,
  type RoleStageLiveSlice,
  type RoleStageProvenance,
  type RoleStageRead,
  type RoleStageSinceLastSeen,
  type RoleWorkingStateRecord,
  type ScopeTaxonomy,
  type SourceCollectionStatus,
} from "@openscout/protocol";
import type { LocalEveRoleRecord } from "./eve-role-store.js";
import { sliceLiveByScope } from "./scope-facets.js";
import { resolveOpenScoutHomeForEnv } from "./support-paths.js";
import { execSystemFile, ProbeCommandError } from "./system-probes/exec.js";

export const MATERIALIZATIONS_DB_ENV = "OPENSCOUT_MATERIALIZATIONS_DB";
export const MAX_WORKING_STATE_BYTES = 16 * 1024;
export const MAX_VIEWER_CURSOR_ITEMS = 1_000;

export type MaterializationStoreOptions = {
  path?: string;
  env?: Record<string, string | undefined>;
  now?: () => number;
};

export type RoleRunState = {
  lastAttemptAt: number | null;
  lastError: RoleMaterializerError | null;
  throttleReason: RoleMaterializerThrottleReason | null;
  recentStartTimes: number[];
};

export type ViewerCursorRecord = {
  workspaceId: string;
  viewerId: string;
  roleSlug: string;
  lastSeenAt: number;
  lastSeenGeneration: number;
  lastSeenItems: Record<string, { kind: string; fingerprint: string }>;
  truncated: boolean;
};

const SCHEMA = `
CREATE TABLE IF NOT EXISTS role_materializations (
  workspace_id TEXT NOT NULL DEFAULT 'default',
  owner_id TEXT NOT NULL DEFAULT 'operator',
  role_slug TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  scope_expr TEXT NOT NULL,
  state_hash TEXT NOT NULL,
  definition_digest TEXT,
  mode TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  cited_refs_json TEXT NOT NULL DEFAULT '[]',
  snapshot_item_ids_json TEXT NOT NULL DEFAULT '[]',
  snapshot_items_json TEXT NOT NULL DEFAULT '{}',
  source_collected_json TEXT NOT NULL DEFAULT '{}',
  artifact_path TEXT,
  duration_ms INTEGER NOT NULL,
  materialized_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, role_slug, generation)
);
CREATE INDEX IF NOT EXISTS role_materializations_latest_idx
  ON role_materializations (workspace_id, role_slug, generation DESC);
CREATE INDEX IF NOT EXISTS role_materializations_hash_idx
  ON role_materializations (workspace_id, role_slug, state_hash, generation DESC);

CREATE TABLE IF NOT EXISTS role_materialization_runs (
  workspace_id TEXT NOT NULL DEFAULT 'default',
  role_slug TEXT NOT NULL,
  last_attempt_at INTEGER,
  last_error_json TEXT,
  throttle_reason TEXT,
  recent_starts_json TEXT NOT NULL DEFAULT '[]',
  PRIMARY KEY (workspace_id, role_slug)
);

CREATE TABLE IF NOT EXISTS role_working_state (
  workspace_id TEXT NOT NULL DEFAULT 'default',
  role_slug TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0,
  state_json TEXT NOT NULL DEFAULT '{}',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, role_slug)
);

CREATE TABLE IF NOT EXISTS role_viewer_cursors (
  workspace_id TEXT NOT NULL DEFAULT 'default',
  viewer_id TEXT NOT NULL,
  role_slug TEXT NOT NULL,
  last_seen_at INTEGER NOT NULL,
  last_seen_generation INTEGER NOT NULL DEFAULT 0,
  last_seen_items_json TEXT NOT NULL DEFAULT '{}',
  truncated INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (workspace_id, viewer_id, role_slug)
);
`;

const SCHEMA_VERSION = 3;

export function resolveMaterializationsDbPath(env: Record<string, string | undefined> = process.env): string {
  const explicit = env[MATERIALIZATIONS_DB_ENV]?.trim();
  if (explicit) return explicit;
  // Durable role state lives under roles/ rather than a disposable cache/ directory.
  return join(resolveOpenScoutHomeForEnv(env), "roles", "role-state.sqlite");
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

type MaterializationRow = {
  workspace_id: string;
  owner_id: string;
  role_slug: string;
  generation?: number | null;
  scope_expr: string;
  state_hash: string;
  definition_digest?: string | null;
  mode: string;
  payload_json: string;
  cited_refs_json: string;
  snapshot_item_ids_json: string;
  snapshot_items_json?: string | null;
  source_collected_json: string;
  artifact_path: string | null;
  duration_ms: number;
  materialized_at: number;
};

type RunRow = {
  last_attempt_at: number | null;
  last_error_json: string | null;
  throttle_reason: string | null;
  recent_starts_json: string;
};

type WorkingStateRow = {
  workspace_id: string;
  role_slug: string;
  revision: number;
  state_json: string;
  updated_at: number;
};

type CursorRow = {
  workspace_id: string;
  viewer_id: string;
  role_slug: string;
  last_seen_at: number;
  last_seen_generation: number;
  last_seen_items_json: string;
  truncated: number;
};

function rowToRecord(row: MaterializationRow): RoleMaterializationRecord {
  return {
    workspaceId: row.workspace_id,
    ownerId: row.owner_id,
    roleSlug: row.role_slug,
    generation: row.generation ?? 1,
    scopeExpr: row.scope_expr,
    stateHash: row.state_hash,
    definitionDigest: row.definition_digest ?? null,
    mode: (row.mode === "agent" || row.mode === "hybrid" ? row.mode : "script") as RoleMaterializerMode,
    payload: safeJsonParse<Record<string, unknown>>(row.payload_json, {}),
    citedRefs: safeJsonParse<CitedRef[]>(row.cited_refs_json, []),
    snapshotItemIds: safeJsonParse<string[]>(row.snapshot_item_ids_json, []),
    snapshotItems: safeJsonParse<Record<string, { kind: string; fingerprint: string }>>(row.snapshot_items_json, {}),
    sourceCollected: safeJsonParse<Record<string, SourceCollectionStatus>>(row.source_collected_json, {}),
    artifactPath: row.artifact_path,
    durationMs: row.duration_ms,
    materializedAt: row.materialized_at,
  };
}

type SqliteDatabase = Database & {
  transaction<TArgs extends unknown[], TResult>(callback: (...args: TArgs) => TResult): (...args: TArgs) => TResult;
};

export class SqliteMaterializationStore implements MaterializationStore {
  readonly path: string;
  private readonly db: SqliteDatabase;

  constructor(options: MaterializationStoreOptions = {}) {
    this.path = options.path ?? resolveMaterializationsDbPath(options.env ?? process.env);
    if (this.path !== ":memory:") mkdirSync(dirname(this.path), { recursive: true });
    this.db = new Database(this.path, { create: true }) as SqliteDatabase;
    this.db.exec("PRAGMA busy_timeout = 5000;");
    if (this.path !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    const version = (this.db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (version >= SCHEMA_VERSION) return;
    this.db.transaction(() => {
      if (version === 0) {
        this.db.exec(SCHEMA);
      } else {
        const cols = new Set(
          (this.db.query("PRAGMA table_info(role_materializations)").all() as Array<{ name: string }>).map((c) => c.name),
        );
        if (!cols.has("definition_digest")) {
          this.db.exec("ALTER TABLE role_materializations ADD COLUMN definition_digest TEXT");
        }
        if (!cols.has("generation")) {
          this.db.exec("ALTER TABLE role_materializations ADD COLUMN generation INTEGER NOT NULL DEFAULT 1");
        }
        if (!cols.has("snapshot_items_json")) {
          this.db.exec("ALTER TABLE role_materializations ADD COLUMN snapshot_items_json TEXT NOT NULL DEFAULT '{}'");
        }
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS role_working_state (
            workspace_id TEXT NOT NULL DEFAULT 'default',
            role_slug TEXT NOT NULL,
            revision INTEGER NOT NULL DEFAULT 0,
            state_json TEXT NOT NULL DEFAULT '{}',
            updated_at INTEGER NOT NULL,
            PRIMARY KEY (workspace_id, role_slug)
          );
          CREATE TABLE IF NOT EXISTS role_viewer_cursors (
            workspace_id TEXT NOT NULL DEFAULT 'default',
            viewer_id TEXT NOT NULL,
            role_slug TEXT NOT NULL,
            last_seen_at INTEGER NOT NULL,
            last_seen_generation INTEGER NOT NULL DEFAULT 0,
            last_seen_items_json TEXT NOT NULL DEFAULT '{}',
            truncated INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (workspace_id, viewer_id, role_slug)
          );
          CREATE INDEX IF NOT EXISTS role_materializations_hash_idx
            ON role_materializations (workspace_id, role_slug, state_hash, generation DESC);
        `);
      }
      this.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    })();
  }

  async getLatest(roleSlug: string, workspaceId = "default"): Promise<RoleMaterializationRecord | null> {
    const row = this.db
      .query(
        `SELECT * FROM role_materializations
         WHERE workspace_id = ? AND role_slug = ?
         ORDER BY generation DESC, materialized_at DESC LIMIT 1`,
      )
      .get(workspaceId, roleSlug) as MaterializationRow | null;
    return row ? rowToRecord(row) : null;
  }

  async getByStateHash(
    roleSlug: string,
    stateHash: string,
    workspaceId = "default",
  ): Promise<RoleMaterializationRecord | null> {
    const row = this.db
      .query(
        `SELECT * FROM role_materializations
         WHERE workspace_id = ? AND role_slug = ? AND state_hash = ?
         ORDER BY generation DESC LIMIT 1`,
      )
      .get(workspaceId, roleSlug, stateHash) as MaterializationRow | null;
    return row ? rowToRecord(row) : null;
  }

  async put(record: RoleMaterializationRecord): Promise<void> {
    this.db
      .query(`
        INSERT INTO role_materializations
          (workspace_id, owner_id, role_slug, generation, scope_expr, state_hash, definition_digest, mode, payload_json, cited_refs_json, snapshot_item_ids_json, snapshot_items_json, source_collected_json, artifact_path, duration_ms, materialized_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(workspace_id, role_slug, generation) DO UPDATE SET
          owner_id = excluded.owner_id,
          scope_expr = excluded.scope_expr,
          state_hash = excluded.state_hash,
          definition_digest = excluded.definition_digest,
          mode = excluded.mode,
          payload_json = excluded.payload_json,
          cited_refs_json = excluded.cited_refs_json,
          snapshot_item_ids_json = excluded.snapshot_item_ids_json,
          snapshot_items_json = excluded.snapshot_items_json,
          source_collected_json = excluded.source_collected_json,
          artifact_path = excluded.artifact_path,
          duration_ms = excluded.duration_ms,
          materialized_at = excluded.materialized_at
      `)
      .run(
        record.workspaceId,
        record.ownerId,
        record.roleSlug,
        record.generation,
        record.scopeExpr,
        record.stateHash,
        record.definitionDigest ?? null,
        record.mode,
        JSON.stringify(record.payload),
        JSON.stringify(record.citedRefs),
        JSON.stringify(record.snapshotItemIds),
        JSON.stringify(record.snapshotItems ?? {}),
        JSON.stringify(record.sourceCollected),
        record.artifactPath,
        record.durationMs,
        record.materializedAt,
      );
  }

  /**
   * Atomically publishes a new generation fenced against stale/concurrent writers,
   * optionally committing a CAS-protected workingState update in the same transaction.
   */
  publishFenced(options: {
    expectedPriorGeneration: number;
    record: Omit<RoleMaterializationRecord, "generation">;
    workingStateUpdate?: {
      expectedRevision: number;
      nextState: Record<string, unknown> | null;
      updatedAt: number;
    };
  }): { ok: true; record: RoleMaterializationRecord } | { ok: false; code: "stale_generation" | "working_state_conflict" | "working_state_too_large" } {
    const { expectedPriorGeneration, record, workingStateUpdate } = options;

    if (workingStateUpdate) {
      const nextJson = JSON.stringify(workingStateUpdate.nextState ?? {});
      if (Buffer.byteLength(nextJson, "utf8") > MAX_WORKING_STATE_BYTES) {
        return { ok: false, code: "working_state_too_large" };
      }
    }

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const maxRow = this.db
        .query("SELECT COALESCE(MAX(generation), 0) AS max_gen FROM role_materializations WHERE workspace_id = ? AND role_slug = ?")
        .get(record.workspaceId, record.roleSlug) as { max_gen: number };
      if (maxRow.max_gen !== expectedPriorGeneration) {
        this.db.exec("ROLLBACK");
        return { ok: false, code: "stale_generation" };
      }

      if (workingStateUpdate) {
        const currentWs = this.db
          .query("SELECT revision FROM role_working_state WHERE workspace_id = ? AND role_slug = ?")
          .get(record.workspaceId, record.roleSlug) as { revision: number } | null;
        const currentRev = currentWs?.revision ?? 0;
        if (currentRev !== workingStateUpdate.expectedRevision) {
          this.db.exec("ROLLBACK");
          return { ok: false, code: "working_state_conflict" };
        }
        const nextRev = currentRev + 1;
        const nextJson = JSON.stringify(workingStateUpdate.nextState ?? {});
        this.db
          .query(`
            INSERT INTO role_working_state (workspace_id, role_slug, revision, state_json, updated_at)
            VALUES (?, ?, ?, ?, ?)
            ON CONFLICT(workspace_id, role_slug) DO UPDATE SET
              revision = excluded.revision,
              state_json = excluded.state_json,
              updated_at = excluded.updated_at
          `)
          .run(record.workspaceId, record.roleSlug, nextRev, nextJson, workingStateUpdate.updatedAt);
      }

      const nextGen = maxRow.max_gen + 1;
      const published: RoleMaterializationRecord = { ...record, generation: nextGen };
      this.db
        .query(`
          INSERT INTO role_materializations
            (workspace_id, owner_id, role_slug, generation, scope_expr, state_hash, definition_digest, mode, payload_json, cited_refs_json, snapshot_item_ids_json, snapshot_items_json, source_collected_json, artifact_path, duration_ms, materialized_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          published.workspaceId,
          published.ownerId,
          published.roleSlug,
          published.generation,
          published.scopeExpr,
          published.stateHash,
          published.definitionDigest ?? null,
          published.mode,
          JSON.stringify(published.payload),
          JSON.stringify(published.citedRefs),
          JSON.stringify(published.snapshotItemIds),
          JSON.stringify(published.snapshotItems ?? {}),
          JSON.stringify(published.sourceCollected),
          published.artifactPath,
          published.durationMs,
          published.materializedAt,
        );

      this.db.exec("COMMIT");
      return { ok: true, record: published };
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback failure
      }
      throw error;
    }
  }

  getWorkingState(roleSlug: string, workspaceId = "default"): RoleWorkingStateRecord {
    const row = this.db
      .query("SELECT * FROM role_working_state WHERE workspace_id = ? AND role_slug = ?")
      .get(workspaceId, roleSlug) as WorkingStateRow | null;
    if (!row) {
      return { workspaceId, roleSlug, revision: 0, state: {}, updatedAt: 0 };
    }
    return {
      workspaceId: row.workspace_id,
      roleSlug: row.role_slug,
      revision: row.revision,
      state: safeJsonParse<Record<string, unknown>>(row.state_json, {}),
      updatedAt: row.updated_at,
    };
  }

  getViewerCursor(viewerId: string, roleSlug: string, workspaceId = "default"): ViewerCursorRecord | null {
    const row = this.db
      .query("SELECT * FROM role_viewer_cursors WHERE workspace_id = ? AND viewer_id = ? AND role_slug = ?")
      .get(workspaceId, viewerId, roleSlug) as CursorRow | null;
    if (!row) return null;
    return {
      workspaceId: row.workspace_id,
      viewerId: row.viewer_id,
      roleSlug: row.role_slug,
      lastSeenAt: row.last_seen_at,
      lastSeenGeneration: row.last_seen_generation,
      lastSeenItems: safeJsonParse<Record<string, { kind: string; fingerprint: string }>>(row.last_seen_items_json, {}),
      truncated: row.truncated === 1,
    };
  }

  /**
   * Monotonically advances a viewer cursor. An older tab acknowledging a lower
   * published generation can never roll back a newer seen cursor.
   */
  markSeen(input: {
    workspaceId?: string;
    viewerId: string;
    roleSlug: string;
    generation: number;
    seenItems: Record<string, { kind: string; fingerprint: string }>;
    seenAt: number;
  }): { advanced: boolean; cursor: ViewerCursorRecord } {
    const workspaceId = input.workspaceId ?? "default";
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.getViewerCursor(input.viewerId, input.roleSlug, workspaceId);
      if (existing && input.generation < existing.lastSeenGeneration) {
        this.db.exec("COMMIT");
        return { advanced: false, cursor: existing };
      }
      const entries = Object.entries(input.seenItems);
      const truncated = entries.length > MAX_VIEWER_CURSOR_ITEMS;
      const bounded = Object.fromEntries(entries.slice(0, MAX_VIEWER_CURSOR_ITEMS));
      this.db
        .query(`
          INSERT INTO role_viewer_cursors
            (workspace_id, viewer_id, role_slug, last_seen_at, last_seen_generation, last_seen_items_json, truncated)
          VALUES (?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(workspace_id, viewer_id, role_slug) DO UPDATE SET
            last_seen_at = excluded.last_seen_at,
            last_seen_generation = excluded.last_seen_generation,
            last_seen_items_json = excluded.last_seen_items_json,
            truncated = excluded.truncated
        `)
        .run(workspaceId, input.viewerId, input.roleSlug, input.seenAt, input.generation, JSON.stringify(bounded), truncated ? 1 : 0);
      this.db.exec("COMMIT");
      return {
        advanced: true,
        cursor: {
          workspaceId,
          viewerId: input.viewerId,
          roleSlug: input.roleSlug,
          lastSeenAt: input.seenAt,
          lastSeenGeneration: input.generation,
          lastSeenItems: bounded,
          truncated,
        },
      };
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore
      }
      throw error;
    }
  }

  getRunState(roleSlug: string, workspaceId = "default"): RoleRunState {
    const row = this.db
      .query("SELECT * FROM role_materialization_runs WHERE workspace_id = ? AND role_slug = ?")
      .get(workspaceId, roleSlug) as RunRow | null;
    if (!row) {
      return { lastAttemptAt: null, lastError: null, throttleReason: null, recentStartTimes: [] };
    }
    return {
      lastAttemptAt: row.last_attempt_at,
      lastError: safeJsonParse<RoleMaterializerError | null>(row.last_error_json, null),
      throttleReason: (row.throttle_reason as RoleMaterializerThrottleReason | null) ?? null,
      recentStartTimes: safeJsonParse<number[]>(row.recent_starts_json, []),
    };
  }

  saveRunState(roleSlug: string, state: RoleRunState, workspaceId = "default"): void {
    this.db
      .query(`
        INSERT INTO role_materialization_runs
          (workspace_id, role_slug, last_attempt_at, last_error_json, throttle_reason, recent_starts_json)
        VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(workspace_id, role_slug) DO UPDATE SET
          last_attempt_at = excluded.last_attempt_at,
          last_error_json = excluded.last_error_json,
          throttle_reason = excluded.throttle_reason,
          recent_starts_json = excluded.recent_starts_json
      `)
      .run(
        workspaceId,
        roleSlug,
        state.lastAttemptAt,
        state.lastError ? JSON.stringify(state.lastError) : null,
        state.throttleReason,
        JSON.stringify(state.recentStartTimes),
      );
  }
}

export function openMaterializationStore(options: MaterializationStoreOptions = {}): SqliteMaterializationStore {
  return new SqliteMaterializationStore(options);
}

export function parseIntervalMs(raw: string | undefined): number | null {
  if (!raw) return null;
  const match = raw.trim().toLowerCase().match(/^(\d+)\s*(s|m|h|d)$/);
  if (!match) return null;
  const n = Number(match[1]);
  const unit = match[2];
  if (unit === "s") return n * 1000;
  if (unit === "m") return n * 60_000;
  if (unit === "h") return n * 3_600_000;
  if (unit === "d") return n * 86_400_000;
  return null;
}

export function isWithinQuietHours(quietHours: string | undefined, nowMs: number): boolean {
  if (!quietHours) return false;
  const match = quietHours.trim().match(/^(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})$/);
  if (!match) return false;
  const startMin = Number(match[1]) * 60 + Number(match[2]);
  const endMin = Number(match[3]) * 60 + Number(match[4]);
  const d = new Date(nowMs);
  const currentMin = d.getHours() * 60 + d.getMinutes();
  if (startMin === endMin) return false;
  if (startMin < endMin) return currentMin >= startMin && currentMin < endMin;
  return currentMin >= startMin || currentMin < endMin;
}

export function evaluateLimitsThrottle(
  limits: RoleLimitsConfig | undefined,
  runState: RoleRunState,
  inFlightCount: number,
  nowMs: number,
): RoleMaterializerThrottleReason | null {
  const maxRunning = limits?.maxRunning ?? 1;
  if (inFlightCount >= maxRunning) return "max_running";
  if (isWithinQuietHours(limits?.quietHours, nowMs)) return "quiet_hours";
  if (limits?.startsPerHour !== undefined && limits.startsPerHour > 0) {
    const hourAgo = nowMs - 3_600_000;
    const recentCount = runState.recentStartTimes.filter((ts) => ts >= hourAgo).length;
    if (recentCount >= limits.startsPerHour) return "rate_limited";
  }
  return null;
}

export type MaterializeDecision =
  | { run: true; reason: "forced" | "initial" | "definition_changed" | "scope_changed" | "interval_elapsed" }
  | { run: false; reason: "up_to_date" | "debouncing" | "already_refreshing" | RoleMaterializerThrottleReason };

export function shouldMaterializeRole(options: {
  role: LocalEveRoleRecord;
  currentStateHash: string;
  latest: RoleMaterializationRecord | null;
  runState: RoleRunState;
  inFlightCount: number;
  nowMs: number;
  force?: boolean;
}): MaterializeDecision {
  const { role, currentStateHash, latest, runState, inFlightCount, nowMs, force } = options;
  if (inFlightCount >= (role.limits?.maxRunning ?? 1)) {
    return { run: false, reason: "already_refreshing" };
  }
  if (force) {
    return { run: true, reason: "forced" };
  }
  const throttle = evaluateLimitsThrottle(role.limits, runState, inFlightCount, nowMs);
  if (throttle) {
    return { run: false, reason: throttle };
  }
  if (!latest) {
    return { run: true, reason: "initial" };
  }
  if (
    role.definitionDigest &&
    latest.definitionDigest !== undefined &&
    latest.definitionDigest !== role.definitionDigest
  ) {
    return { run: true, reason: "definition_changed" };
  }
  const triggers = role.routine?.triggers;
  if (latest.stateHash !== currentStateHash) {
    const debounceMs = (triggers?.onScopeChange?.debounceSec ?? 90) * 1000;
    if (runState.lastAttemptAt !== null && nowMs - runState.lastAttemptAt < debounceMs) {
      return { run: false, reason: "debouncing" };
    }
    return { run: true, reason: "scope_changed" };
  }
  const everyMs = parseIntervalMs(triggers?.every);
  if (everyMs !== null && nowMs - latest.materializedAt >= everyMs) {
    return { run: true, reason: "interval_elapsed" };
  }
  return { run: false, reason: "up_to_date" };
}

export function buildDefaultRemixPayload(
  role: LocalEveRoleRecord,
  live: RoleStageLiveSlice,
): { payload: Record<string, unknown>; citedRefs: CitedRef[] } {
  const citedRefs: CitedRef[] = [];
  for (const item of [...live.approvals, ...live.sessions, ...live.prs, ...live.issues, ...live.shows, ...live.memories]) {
    citedRefs.push({ kind: item.kind, id: item.id, fingerprint: item.fingerprint });
  }
  const counts = live.counts ?? {
    sessions: live.sessions.length,
    prs: live.prs.length,
    issues: live.issues.length,
    approvals: live.approvals.length,
    shows: live.shows.length,
    memories: live.memories.length,
  };
  const parts: string[] = [];
  if (counts.approvals > 0) parts.push(`${counts.approvals} approval${counts.approvals === 1 ? "" : "s"}`);
  if (counts.sessions > 0) parts.push(`${counts.sessions} session${counts.sessions === 1 ? "" : "s"}`);
  if (counts.prs > 0) parts.push(`${counts.prs} PR${counts.prs === 1 ? "" : "s"}`);
  if (counts.issues > 0) parts.push(`${counts.issues} issue${counts.issues === 1 ? "" : "s"}`);
  if (counts.shows > 0) parts.push(`${counts.shows} Show${counts.shows === 1 ? "" : "s"}`);
  const headline = parts.length > 0 ? `${role.title}: ${parts.join(" · ")}` : `${role.title}: nothing matching right now`;
  return {
    payload: {
      headline,
      counts,
      pinnedMemories: live.memories.filter((m) => m.pinned).map((m) => ({ id: m.id, title: m.title, body: m.body })),
      topItems: [...live.approvals, ...live.prs, ...live.issues, ...live.sessions]
        .slice(0, 12)
        .map((i) => ({ id: i.id, kind: i.kind, title: i.title, url: i.url ?? null })),
    },
    citedRefs,
  };
}

const ROUTINE_RESULT_SENTINEL = "__SCOUT_ROUTINE_RESULT__";

const RUN_ROUTINE_SUBPROCESS_SCRIPT = `
import { pathToFileURL } from "node:url";
console.log = console.error;
console.info = console.error;
const input = JSON.parse(await Bun.stdin.text());
const mod = await import(pathToFileURL(input.routineFilePath).href);
const exported = mod.default ?? mod;
const fn = typeof exported === "function"
  ? exported
  : typeof exported?.materialize === "function"
    ? exported.materialize
    : typeof mod.materialize === "function"
      ? mod.materialize
      : null;

if (!fn) {
  process.stdout.write("\\n${ROUTINE_RESULT_SENTINEL}" + JSON.stringify({ useDefault: true }));
  process.exit(0);
}

const result = await fn({
  role: input.role,
  live: input.live,
  previous: input.previous,
  workingState: input.workingState,
  collected: input.collected,
  instructions: input.instructions,
});

process.stdout.write("\\n${ROUTINE_RESULT_SENTINEL}" + JSON.stringify({ useDefault: false, result }));
`;

function sanitizeCitedRefs(raw: unknown): CitedRef[] | null {
  if (!Array.isArray(raw)) return null;
  const out: CitedRef[] = [];
  for (const item of raw) {
    if (
      typeof item === "object" &&
      item !== null &&
      typeof (item as Record<string, unknown>).kind === "string" &&
      typeof (item as Record<string, unknown>).id === "string" &&
      typeof (item as Record<string, unknown>).fingerprint === "string"
    ) {
      out.push({
        kind: (item as Record<string, unknown>).kind as string,
        id: (item as Record<string, unknown>).id as string,
        fingerprint: (item as Record<string, unknown>).fingerprint as string,
      });
    }
  }
  return out;
}

export async function executeRoutineSubprocess(options: {
  role: LocalEveRoleRecord;
  live: RoleStageLiveSlice;
  previous: RoleMaterializationRecord | null;
  workingState: Record<string, unknown>;
  collected: Readonly<Record<string, SourceCollectionStatus>>;
  timeoutMs: number;
}): Promise<{
  payload: Record<string, unknown>;
  citedRefs: CitedRef[];
  artifactPath: string | null;
  hasWorkingStateUpdate: boolean;
  nextWorkingState: Record<string, unknown> | null;
}> {
  const { role, live, previous, workingState, collected, timeoutMs } = options;
  if (!role.routineFilePath) {
    const def = buildDefaultRemixPayload(role, live);
    return { ...def, artifactPath: null, hasWorkingStateUpdate: false, nextWorkingState: null };
  }

  const inputPayload = JSON.stringify({
    routineFilePath: role.routineFilePath,
    role: {
      workspaceId: role.workspaceId,
      ownerId: role.ownerId,
      slug: role.slug,
      title: role.title,
      scope: role.scope,
    },
    live,
    previous: previous
      ? {
          generation: previous.generation,
          payload: previous.payload,
          stateHash: previous.stateHash,
          materializedAt: previous.materializedAt,
        }
      : null,
    workingState,
    collected,
    instructions: role.instructions,
  });

  let stdout: string;
  try {
    const res = await execSystemFile(process.execPath, ["-e", RUN_ROUTINE_SUBPROCESS_SCRIPT], {
      cwd: role.folderPath,
      timeoutMs,
      input: inputPayload,
      probeId: "eve-role-materialize",
    });
    stdout = res.stdout;
  } catch (error) {
    if (error instanceof ProbeCommandError) {
      throw new Error(error.stderr?.trim() || error.message);
    }
    throw error;
  }

  const sentinelIdx = stdout.lastIndexOf(ROUTINE_RESULT_SENTINEL);
  if (sentinelIdx === -1) {
    throw new Error("routine.ts subprocess exited without emitting a valid result sentinel");
  }
  const parsed = JSON.parse(stdout.slice(sentinelIdx + ROUTINE_RESULT_SENTINEL.length).trim() || "{}") as {
    useDefault?: boolean;
    result?: {
      payload?: Record<string, unknown>;
      citedRefs?: unknown;
      artifactPath?: string | null;
      workingState?: Record<string, unknown> | null;
    };
  };

  if (parsed.useDefault || !parsed.result) {
    const def = buildDefaultRemixPayload(role, live);
    return { ...def, artifactPath: null, hasWorkingStateUpdate: false, nextWorkingState: null };
  }

  const payload =
    parsed.result.payload && typeof parsed.result.payload === "object"
      ? parsed.result.payload
      : (parsed.result as unknown as Record<string, unknown>);
  const citedRefs = sanitizeCitedRefs(parsed.result.citedRefs) ?? buildDefaultRemixPayload(role, live).citedRefs;
  const artifactPath = typeof parsed.result.artifactPath === "string" ? parsed.result.artifactPath : null;
  const hasWorkingStateUpdate = Object.prototype.hasOwnProperty.call(parsed.result, "workingState") && parsed.result.workingState !== undefined;
  const nextWorkingState =
    hasWorkingStateUpdate && parsed.result.workingState !== null && typeof parsed.result.workingState === "object"
      ? parsed.result.workingState
      : null;
  return { payload, citedRefs, artifactPath, hasWorkingStateUpdate, nextWorkingState };
}

function sourceKeyForItemKind(kind: string): string {
  switch (kind) {
    case "pr":
    case "issue":
      return "github";
    case "session":
      return "radar";
    case "work_item":
      return "workItems";
    case "flight":
      return "flights";
    case "conversation":
      return "conversations";
    case "approval":
      return "approvals";
    case "show":
      return "shows";
    case "memory":
      return "memory";
    default:
      return kind;
  }
}

export function buildSnapshotItemMap(live: RoleStageLiveSlice): Record<string, { kind: string; fingerprint: string }> {
  const out: Record<string, { kind: string; fingerprint: string }> = {};
  for (const item of [
    ...live.sessions,
    ...(live.workItems ?? []),
    ...(live.flights ?? []),
    ...(live.conversations ?? []),
    ...live.prs,
    ...live.issues,
    ...live.approvals,
    ...live.shows,
    ...live.memories,
  ]) {
    out[item.id] = { kind: item.kind, fingerprint: item.fingerprint };
  }
  return out;
}

export function computeProvenanceDiff(
  latest: RoleMaterializationRecord | null,
  currentItemFingerprints: ReadonlyMap<string, string>,
): { staleRefs: string[]; newSinceMaterializedIds: string[] } {
  if (!latest) {
    return {
      staleRefs: [],
      newSinceMaterializedIds: Array.from(currentItemFingerprints.keys()).sort(),
    };
  }
  const staleRefs: string[] = [];
  for (const ref of latest.citedRefs) {
    const liveFp = currentItemFingerprints.get(ref.id);
    if (liveFp === undefined || liveFp !== ref.fingerprint) {
      staleRefs.push(ref.id);
    }
  }
  const snapshotSet = new Set(latest.snapshotItemIds);
  const newSinceMaterializedIds: string[] = [];
  for (const id of currentItemFingerprints.keys()) {
    if (!snapshotSet.has(id)) {
      newSinceMaterializedIds.push(id);
    }
  }
  staleRefs.sort();
  newSinceMaterializedIds.sort();
  return { staleRefs, newSinceMaterializedIds };
}

export function computeSinceLastSeen(
  cursor: ViewerCursorRecord | null,
  currentItems: Readonly<Record<string, { kind: string; fingerprint: string }>>,
  collected: Readonly<Record<string, SourceCollectionStatus>>,
): RoleStageSinceLastSeen | null {
  if (!cursor) return null;
  const newIds: string[] = [];
  const changedIds: string[] = [];
  const leftCutIds: string[] = [];

  for (const [id, cur] of Object.entries(currentItems)) {
    const prev = cursor.lastSeenItems[id];
    if (!prev) {
      newIds.push(id);
    } else if (prev.fingerprint !== cur.fingerprint) {
      changedIds.push(id);
    }
  }

  // Only report an item as "left this cut" when its source observation is complete.
  // Capped, partial, or failed scans never invent departures or closures.
  for (const [id, prev] of Object.entries(cursor.lastSeenItems)) {
    if (currentItems[id]) continue;
    const src = collected[sourceKeyForItemKind(prev.kind)];
    if (src && src.ok && src.coverage === "complete") {
      leftCutIds.push(id);
    }
  }

  newIds.sort();
  changedIds.sort();
  leftCutIds.sort();
  return {
    viewerId: cursor.viewerId,
    lastSeenAt: cursor.lastSeenAt,
    lastSeenGeneration: cursor.lastSeenGeneration,
    newIds,
    changedIds,
    leftCutIds,
    truncated: cursor.truncated,
  };
}

export type RoleMaterializerOptions = {
  store: SqliteMaterializationStore;
  taxonomy?: ScopeTaxonomy;
  now?: () => number;
};

export class RoleMaterializer {
  private readonly store: SqliteMaterializationStore;
  private readonly taxonomy: ScopeTaxonomy;
  private readonly now: () => number;
  private readonly inFlight = new Map<string, Promise<RoleMaterializationRecord | null>>();

  constructor(options: RoleMaterializerOptions) {
    this.store = options.store;
    this.taxonomy = options.taxonomy ?? DEFAULT_SCOPE_TAXONOMY;
    this.now = options.now ?? Date.now;
  }

  isRefreshing(roleSlug: string, workspaceId = "default"): boolean {
    return this.inFlight.has(`${workspaceId}:${roleSlug}`);
  }

  getWorkingState(roleSlug: string, workspaceId = "default"): RoleWorkingStateRecord {
    return this.store.getWorkingState(roleSlug, workspaceId);
  }

  markSeen(input: {
    workspaceId?: string;
    viewerId: string;
    roleSlug: string;
    generation: number;
    seenItems: Record<string, { kind: string; fingerprint: string }>;
  }): { advanced: boolean; cursor: ViewerCursorRecord } {
    return this.store.markSeen({ ...input, seenAt: this.now() });
  }

  async buildStageRead(options: {
    role: LocalEveRoleRecord;
    allLive: RoleStageLiveSlice;
    collected: Readonly<Record<string, SourceCollectionStatus>>;
    taxonomy?: ScopeTaxonomy;
    viewerId?: string;
    limitPerKind?: number;
  }): Promise<RoleStageRead> {
    const { role, allLive, collected, limitPerKind, viewerId } = options;
    const taxonomy = options.taxonomy ?? this.taxonomy;
    const sliced = sliceLiveByScope(role.scope, allLive, {
      roleSlug: role.slug,
      taxonomy,
      limitPerKind,
    });
    const latest = await this.store.getLatest(role.slug, role.workspaceId);
    const runState = this.store.getRunState(role.slug, role.workspaceId);
    const { staleRefs, newSinceMaterializedIds } = computeProvenanceDiff(latest, sliced.itemFingerprints);

    // Compute full pre-clip item map for viewer cursor delta
    const fullItemMap: Record<string, { kind: string; fingerprint: string }> = {};
    for (const [id, fp] of sliced.itemFingerprints.entries()) {
      const kind = id.split(":")[0] ?? "item";
      fullItemMap[id] = { kind, fingerprint: fp };
    }
    const cursor = viewerId ? this.store.getViewerCursor(viewerId, role.slug, role.workspaceId) : null;
    const sinceLastSeen = computeSinceLastSeen(cursor, fullItemMap, collected);

    const provenance: RoleStageProvenance = {
      collected,
      aggregatedAt: latest?.materializedAt ?? null,
      publishedGeneration: latest?.generation ?? 0,
      lastAttemptAt: runState.lastAttemptAt,
      lastError: runState.lastError,
      throttleReason: runState.throttleReason,
      stateHash: sliced.stateHash,
      materializedStateHash: latest?.stateHash ?? null,
      refreshing: this.isRefreshing(role.slug, role.workspaceId),
      staleRefs,
      newSinceMaterializedIds,
      ...(viewerId ? { sinceLastSeen } : {}),
    };

    return {
      schema: "scout.role-stage/v1",
      role: {
        workspaceId: role.workspaceId,
        ownerId: role.ownerId,
        slug: role.slug,
        title: role.title,
        summary: role.summary,
        scope: sliced.normalizedScope,
        binding: role.binding ?? null,
        hasView: role.hasView,
        origin: role.origin,
        viewDigest: role.viewDigest,
        definitionDigest: role.definitionDigest,
        configError: role.configError ?? null,
        routine: role.routine,
        limits: role.limits,
      },
      provenance,
      materialized: {
        data: latest?.payload ?? null,
        artifactPath: latest?.artifactPath ?? null,
        mode: latest?.mode ?? null,
        durationMs: latest?.durationMs ?? null,
      },
      live: sliced.live,
    };
  }

  async materialize(options: {
    role: LocalEveRoleRecord;
    allLive: RoleStageLiveSlice;
    collected: Readonly<Record<string, SourceCollectionStatus>>;
    taxonomy?: ScopeTaxonomy;
    viewerId?: string;
    force?: boolean;
  }): Promise<{
    ran: boolean;
    reason: string;
    record: RoleMaterializationRecord | null;
    stage: RoleStageRead;
  }> {
    const { role, allLive, collected, force, viewerId } = options;
    const taxonomy = options.taxonomy ?? this.taxonomy;
    const key = `${role.workspaceId}:${role.slug}`;

    const existingInFlight = this.inFlight.get(key);
    if (existingInFlight) {
      const record = await existingInFlight;
      const stage = await this.buildStageRead({ role, allLive, collected, taxonomy, viewerId });
      return { ran: false, reason: "already_refreshing", record, stage };
    }

    let ran = false;
    let reason = "up_to_date";

    const work = (async (): Promise<RoleMaterializationRecord | null> => {
      const nowMs = this.now();
      const sliced = sliceLiveByScope(role.scope, allLive, {
        roleSlug: role.slug,
        taxonomy,
      });
      const latest = await this.store.getLatest(role.slug, role.workspaceId);
      const runState = this.store.getRunState(role.slug, role.workspaceId);
      const priorWorkingState = this.store.getWorkingState(role.slug, role.workspaceId);

      const decision = shouldMaterializeRole({
        role,
        currentStateHash: sliced.stateHash,
        latest,
        runState,
        inFlightCount: 0,
        nowMs,
        force,
      });

      if (!decision.run) {
        reason = decision.reason;
        if (decision.reason === "quiet_hours" || decision.reason === "rate_limited") {
          this.store.saveRunState(
            role.slug,
            { ...runState, throttleReason: decision.reason },
            role.workspaceId,
          );
        }
        return latest;
      }

      // Only reuse an older historical stateHash for stateless roles (workingState.revision === 0)
      // when definitionDigest matches — and PRESERVE the original materializedAt (aggregatedAt)
      // while advancing published generation cleanly so we never lie about when it aggregated.
      if (decision.reason === "scope_changed" && priorWorkingState.revision === 0) {
        const exactCached = await this.store.getByStateHash(role.slug, sliced.stateHash, role.workspaceId);
        if (exactCached && (!role.definitionDigest || exactCached.definitionDigest === role.definitionDigest)) {
          reason = "cache_hit";
          const republished = this.store.publishFenced({
            expectedPriorGeneration: latest?.generation ?? 0,
            record: {
              workspaceId: exactCached.workspaceId,
              ownerId: exactCached.ownerId,
              roleSlug: exactCached.roleSlug,
              scopeExpr: exactCached.scopeExpr,
              stateHash: exactCached.stateHash,
              definitionDigest: exactCached.definitionDigest ?? null,
              mode: exactCached.mode,
              payload: exactCached.payload,
              citedRefs: exactCached.citedRefs,
              snapshotItemIds: exactCached.snapshotItemIds,
              snapshotItems: exactCached.snapshotItems,
              sourceCollected: exactCached.sourceCollected,
              artifactPath: exactCached.artifactPath,
              durationMs: exactCached.durationMs,
              // Preserve the TRUE original aggregation timestamp!
              materializedAt: exactCached.materializedAt,
            },
          });
          return republished.ok ? republished.record : await this.store.getLatest(role.slug, role.workspaceId);
        }
      }

      ran = true;
      reason = decision.reason;
      const hourAgo = nowMs - 3_600_000;
      const nextStarts = [...runState.recentStartTimes.filter((ts) => ts >= hourAgo), nowMs];
      this.store.saveRunState(
        role.slug,
        {
          lastAttemptAt: nowMs,
          lastError: runState.lastError,
          throttleReason: null,
          recentStartTimes: nextStarts,
        },
        role.workspaceId,
      );

      const startedAt = this.now();
      const timeoutMs = (role.limits?.timeoutSec ?? 30) * 1000;

      try {
        const out = await executeRoutineSubprocess({
          role,
          live: sliced.live,
          previous: latest,
          workingState: priorWorkingState.state,
          collected,
          timeoutMs,
        });
        const finishedAt = this.now();
        const snapshotItems = buildSnapshotItemMap(sliced.live);
        const published = this.store.publishFenced({
          expectedPriorGeneration: latest?.generation ?? 0,
          record: {
            workspaceId: role.workspaceId,
            ownerId: role.ownerId,
            roleSlug: role.slug,
            scopeExpr: sliced.normalizedScope,
            stateHash: sliced.stateHash,
            definitionDigest: role.definitionDigest ?? null,
            mode: role.routine?.mode ?? "script",
            payload: out.payload,
            citedRefs: out.citedRefs,
            snapshotItemIds: Array.from(sliced.itemFingerprints.keys()).sort(),
            snapshotItems,
            sourceCollected: collected,
            artifactPath: out.artifactPath,
            durationMs: Math.max(0, finishedAt - startedAt),
            materializedAt: finishedAt,
          },
          workingStateUpdate: out.hasWorkingStateUpdate
            ? {
                expectedRevision: priorWorkingState.revision,
                nextState: out.nextWorkingState,
                updatedAt: finishedAt,
              }
            : undefined,
        });

        if (!published.ok) {
          this.store.saveRunState(
            role.slug,
            {
              lastAttemptAt: nowMs,
              lastError: {
                message: `Publication fenced (${published.code})`,
                at: finishedAt,
                code: published.code,
              },
              throttleReason: null,
              recentStartTimes: nextStarts,
            },
            role.workspaceId,
          );
          return await this.store.getLatest(role.slug, role.workspaceId);
        }

        this.store.saveRunState(
          role.slug,
          {
            lastAttemptAt: nowMs,
            lastError: null,
            throttleReason: null,
            recentStartTimes: nextStarts,
          },
          role.workspaceId,
        );
        return published.record;
      } catch (error) {
        const errAt = this.now();
        const message = error instanceof Error ? error.message : String(error);
        this.store.saveRunState(
          role.slug,
          {
            lastAttemptAt: nowMs,
            lastError: { message, at: errAt, code: "routine_failed" },
            throttleReason: null,
            recentStartTimes: nextStarts,
          },
          role.workspaceId,
        );
        return latest;
      }
    })();

    this.inFlight.set(key, work);
    let record: RoleMaterializationRecord | null;
    try {
      record = await work;
    } finally {
      this.inFlight.delete(key);
    }
    const stage = await this.buildStageRead({ role, allLive, collected, taxonomy, viewerId });
    return { ran, reason, record, stage };
  }
}
