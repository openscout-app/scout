import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import { assertAction, assertPlan } from "./sql-gate.js";
import {
  LEGACY_RETENTION_CYCLE_MS,
  LEGACY_RETENTION_TABLES,
  PRUNE_EXPIRED_RUNTIME_SESSIONS_SQL,
  PRUNE_EXPIRED_SESSION_ALIASES_SQL,
  PRUNE_LEGACY_DELIVERIES_SQL,
  PRUNE_LEGACY_DELIVERY_ATTEMPTS_SQL,
  PRUNE_LEGACY_INVOCATIONS_SQL,
  PRUNE_SUPERSEDED_DELIVERIES_SQL,
  PRUNE_SUPERSEDED_DELIVERY_ATTEMPTS_SQL,
  PRUNE_SUPERSEDED_RUNTIME_SESSIONS_SQL,
  PRUNE_SUPERSEDED_SESSION_ALIASES_SQL,
  SQLiteControlPlaneStore,
  legacyRetentionPageSql,
  runLegacyRetentionStep,
  type LegacyRetentionCursors,
  type LegacyRetentionTable,
} from "./sqlite-store.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;
const CUTOFF = NOW - 14 * DAY;
const OLD = CUTOFF - DAY;
const RECENT = NOW - DAY;

const roots: string[] = [];
const closers: Array<() => void> = [];

afterEach(() => {
  while (closers.length) {
    try { closers.pop()!(); } catch {}
  }
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function openStore(): { store: SQLiteControlPlaneStore; db: Database; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "scout-legacy-retention-"));
  roots.push(dir);
  const path = join(dir, "control-plane.sqlite");
  const store = new SQLiteControlPlaneStore(path, { auxOnly: true });
  closers.push(() => store.close());
  return { store, db: (store as unknown as { db: Database }).db, path };
}

/** Inserts a row, filling every other NOT NULL column that has no default. */
function insert(db: Database, table: string, values: Record<string, string | number | null>): void {
  const columns = db.query<{ name: string; type: string; notnull: number; dflt_value: unknown; pk: number }, []>(
    `PRAGMA table_info(${table})`,
  ).all();
  const row: Record<string, string | number | null> = {};
  for (const column of columns) {
    if (column.name in values) row[column.name] = values[column.name]!;
    else if (column.notnull && column.dflt_value === null) row[column.name] = /INT/i.test(column.type) ? 0 : "x";
  }
  const names = Object.keys(row);
  db.query(`INSERT INTO ${table} (${names.join(", ")}) VALUES (${names.map((_, i) => `?${i + 1}`).join(", ")})`)
    .run(...names.map((name) => row[name]!));
}

function ids(db: Database, table: string, key = "id"): string[] {
  return db.query<{ id: string }, []>(`SELECT ${key} AS id FROM ${table} ORDER BY ${key}`).all().map((row) => row.id);
}

/** Runs every table's walk to the end of its cycle. */
function pruneAll(store: SQLiteControlPlaneStore, maxRows = 500): Record<LegacyRetentionTable, number> {
  const deleted = {} as Record<LegacyRetentionTable, number>;
  for (const table of LEGACY_RETENTION_TABLES) {
    deleted[table] = 0;
    for (;;) {
      const step = store.pruneLegacyRetentionStep({ table, cutoff: CUTOFF, now: NOW, maxRows });
      deleted[table] += step.deleted;
      if (step.cycleComplete) break;
    }
  }
  return deleted;
}

describe("legacy aux retention", () => {
  test("with Spine primary, deletes aged terminal and undeliverable deliveries, and keeps leased, open and recent ones", () => {
    const { store, db } = openStore();
    for (const status of ["completed", "failed", "cancelled", "acknowledged"]) {
      insert(db, "deliveries", { id: `old-${status}`, status, created_at: OLD });
    }
    insert(db, "messages", { id: "msg-old", body: "still here", created_at: OLD });
    insert(db, "deliveries", { id: "old-pending", message_id: "msg-old", status: "pending", created_at: OLD });
    insert(db, "deliveries", { id: "old-pending-leased", status: "pending", lease_owner: "worker", created_at: OLD });
    insert(db, "flights", { id: "flt-open", invocation_id: "inv-open", state: "waiting" });
    insert(db, "deliveries", { id: "old-pending-open-flight", invocation_id: "inv-open", status: "pending", created_at: OLD });
    insert(db, "flights", { id: "flt-done", invocation_id: "inv-done", state: "completed" });
    insert(db, "deliveries", { id: "old-pending-done-flight", invocation_id: "inv-done", status: "pending", created_at: OLD });
    insert(db, "deliveries", { id: "old-running", status: "running", created_at: OLD });
    insert(db, "deliveries", { id: "old-deferred", status: "deferred", created_at: OLD });
    insert(db, "deliveries", { id: "recent-failed", status: "failed", created_at: RECENT });
    insert(db, "deliveries", { id: "recent-pending", status: "pending", created_at: RECENT });
    insert(db, "delivery_attempts", { id: "att-failed", delivery_id: "old-failed", attempt: 1, status: "failed", created_at: OLD });
    insert(db, "delivery_attempts", { id: "att-pending", delivery_id: "old-pending", attempt: 1, status: "sent", created_at: OLD });
    insert(db, "delivery_attempts", { id: "att-leased", delivery_id: "old-pending-leased", attempt: 1, status: "sent", created_at: OLD });

    expect(pruneAll(store).deliveries).toBe(6);
    expect(ids(db, "deliveries")).toEqual([
      "old-deferred", "old-pending-leased", "old-pending-open-flight", "old-running", "recent-failed", "recent-pending",
    ]);
    expect(ids(db, "delivery_attempts")).toEqual(["att-leased"]);
    expect(ids(db, "messages")).toEqual(["msg-old"]);
  });

  test("without Spine as primary, an aged pending delivery and an unexpired session stay", () => {
    const { db } = openStore();
    insert(db, "deliveries", { id: "old-failed", status: "failed", created_at: OLD });
    insert(db, "deliveries", { id: "old-pending", status: "pending", created_at: OLD });
    insert(db, "runtime_sessions", { id: "ses-idle", expires_at: null, last_seen_at: NOW - 90 * DAY });
    const step = (table: LegacyRetentionTable) =>
      runLegacyRetentionStep(db, new Map(), { table, cutoff: CUTOFF, now: NOW, maxRows: 250 }).deleted;
    expect(step("deliveries")).toBe(1);
    expect(step("runtime_sessions")).toBe(0);
    expect(ids(db, "deliveries")).toEqual(["old-pending"]);
  });

  test("keeps an invocation while anything still holds it open", () => {
    const { store, db } = openStore();
    const invocation = (id: string, values: Record<string, string | number | null> = {}) =>
      insert(db, "invocations", { id, state: "completed", created_at: OLD, ...values });
    invocation("inv-plain");
    invocation("inv-failed", { state: "failed" });
    invocation("inv-done-work", { collaboration_record_id: "work-done" });
    invocation("inv-recent", { created_at: RECENT });
    invocation("inv-waiting", { state: "waiting" });
    invocation("inv-running-flight", { state: "cancelled" });
    invocation("inv-pending-delivery");
    invocation("inv-pending-job");
    invocation("inv-anchored");
    invocation("inv-open-work", { collaboration_record_id: "work-open" });
    invocation("inv-unknown-work", { collaboration_record_id: "work-missing" });
    insert(db, "flights", { id: "flt-done", invocation_id: "inv-plain", state: "completed" });
    insert(db, "flights", { id: "flt-running", invocation_id: "inv-running-flight", state: "running" });
    insert(db, "deliveries", { id: "dlv-running", invocation_id: "inv-pending-delivery", status: "running", created_at: OLD });
    insert(db, "invocation_dispatch_jobs", { id: "job-pending", invocation_id: "inv-pending-job", status: "pending", updated_at: OLD, payload_json: "{}" });
    insert(db, "broker_history_anchors", { kind: "invocation", id: "inv-anchored", location_json: "{}" });
    insert(db, "collaboration_records", { id: "work-done", kind: "work_item", state: "done", created_at: OLD, updated_at: OLD });
    insert(db, "collaboration_records", { id: "work-open", kind: "work_item", state: "working", created_at: OLD, updated_at: OLD });

    expect(pruneAll(store).invocations).toBe(3);
    expect(ids(db, "invocations")).toEqual([
      "inv-anchored", "inv-open-work", "inv-pending-delivery", "inv-pending-job",
      "inv-recent", "inv-running-flight", "inv-unknown-work", "inv-waiting",
    ]);
  });

  test("deletes expired session aliases, then expired sessions with no alias left", () => {
    const { store, db } = openStore();
    const alias = (aliasName: string, sessionId: string, expiresAt: number | null, lastSeenAt = OLD) =>
      insert(db, "runtime_session_aliases", { alias: aliasName, session_id: sessionId, expires_at: expiresAt, last_seen_at: lastSeenAt });
    const session = (id: string, expiresAt: number | null, lastSeenAt = OLD) =>
      insert(db, "runtime_sessions", { id, expires_at: expiresAt, last_seen_at: lastSeenAt, updated_at: lastSeenAt });
    session("ses-expired", NOW - 1);
    session("ses-expired-live-alias", NOW - 1);
    session("ses-live", NOW + DAY);
    session("ses-forever", null);
    alias("a-expired", "ses-expired", NOW - 1);
    alias("a-live", "ses-expired-live-alias", NOW + DAY);
    alias("a-forever", "ses-forever", null);
    // Never expired, and last seen 31 days ago: an ended session keeps 30.
    session("ses-abandoned", null, NOW - 31 * DAY);
    alias("a-abandoned", "ses-abandoned", null, NOW - 31 * DAY);
    session("ses-abandoned-live-alias", null, NOW - 31 * DAY);
    alias("a-seen", "ses-abandoned-live-alias", null, OLD);

    const deleted = pruneAll(store);
    expect(deleted.runtime_session_aliases).toBe(2);
    expect(deleted.runtime_sessions).toBe(2);
    expect(ids(db, "runtime_session_aliases", "alias")).toEqual(["a-forever", "a-live", "a-seen"]);
    expect(ids(db, "runtime_sessions")).toEqual(["ses-abandoned-live-alias", "ses-expired-live-alias", "ses-forever", "ses-live"]);
  });

  test("each step reads one bounded page, seeks its indexes and resumes where it stopped", () => {
    const { store, path } = openStore();
    // A plain connection, so sql-gate can count every statement the step runs.
    const db = new Database(path);
    closers.push(() => db.close());
    const cursors: LegacyRetentionCursors = new Map();
    for (let n = 0; n < 1_200; n += 1) {
      insert(db, "deliveries", { id: `dlv-${String(n).padStart(4, "0")}`, status: n % 3 === 0 ? "running" : "failed", created_at: OLD });
    }
    // Plans are checked on their own connection: EXPLAIN of a DELETE leaves
    // its statement open, which would block the next commit on `db`.
    const planner = new Database(path, { readonly: true });
    for (const table of LEGACY_RETENTION_TABLES) {
      assertPlan(planner, legacyRetentionPageSql(table), { params: [0, 250] });
    }
    for (const sql of [
      PRUNE_LEGACY_DELIVERY_ATTEMPTS_SQL, PRUNE_LEGACY_DELIVERIES_SQL, PRUNE_LEGACY_INVOCATIONS_SQL,
      PRUNE_EXPIRED_SESSION_ALIASES_SQL, PRUNE_EXPIRED_RUNTIME_SESSIONS_SQL,
    ]) {
      assertPlan(planner, sql, { params: [0, 250, CUTOFF] });
    }
    for (const sql of [PRUNE_SUPERSEDED_DELIVERY_ATTEMPTS_SQL, PRUNE_SUPERSEDED_DELIVERIES_SQL]) {
      assertPlan(planner, sql, { params: [0, 250, CUTOFF] });
    }
    for (const sql of [PRUNE_SUPERSEDED_SESSION_ALIASES_SQL, PRUNE_SUPERSEDED_RUNTIME_SESSIONS_SQL]) {
      assertPlan(planner, sql, { params: [0, 250, NOW, CUTOFF] });
    }
    planner.close();

    const steps: Array<{ examined: number; deleted: number }> = [];
    for (;;) {
      // One page read returns one row; two deletes follow. Nothing else runs.
      const step = assertAction(db, () => runLegacyRetentionStep(db, cursors, {
        table: "deliveries", cutoff: CUTOFF, now: NOW, maxRows: 250,
      }), { statements: 3, rows: 1 });
      expect(step.examined).toBeLessThanOrEqual(250);
      steps.push(step);
      if (step.cycleComplete) break;
    }
    expect(steps.map((step) => step.examined)).toEqual([250, 250, 250, 250, 200]);
    expect(steps.reduce((sum, step) => sum + step.deleted, 0)).toBe(800);
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM deliveries").get()!.n).toBe(400);

    // A finished walk waits out the cycle before it reads the table again.
    insert(db, "deliveries", { id: "dlv-late", status: "failed", created_at: OLD });
    expect(runLegacyRetentionStep(db, cursors, { table: "deliveries", cutoff: CUTOFF, now: NOW + 1, maxRows: 250 }))
      .toEqual({ table: "deliveries", examined: 0, deleted: 0, cycleComplete: true });
    const next = runLegacyRetentionStep(db, cursors, {
      table: "deliveries", cutoff: CUTOFF, now: NOW + LEGACY_RETENTION_CYCLE_MS, maxRows: 2_000,
    });
    // The store keeps its own cursors and walks the same rows.
    expect(store.pruneLegacyRetentionStep({ table: "deliveries", cutoff: CUTOFF, now: NOW, maxRows: 2_000 }).examined).toBe(400);
    expect(next).toEqual({ table: "deliveries", examined: 401, deleted: 1, cycleComplete: true });
  });
});
