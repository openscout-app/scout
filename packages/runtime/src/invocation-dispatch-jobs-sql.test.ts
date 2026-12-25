import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";

import type { BrokerInvocationDispatchJob, BrokerInvocationDispatchJobState } from "./broker-dispatch-job.js";
import { migrateControlPlaneDatabaseSchema } from "./control-plane-migrations.js";
import { assertPlan, plan } from "./sql-gate.js";
import {
  PRUNE_DISPATCH_JOBS_RESUME_SQL,
  PRUNE_DISPATCH_JOBS_SCAN_SQL,
  RECOVERABLE_DISPATCH_JOBS_SQL,
  SQLiteControlPlaneStore,
} from "./sqlite-store.js";

const roots: string[] = [];
const closers: Array<() => void> = [];

afterEach(() => {
  while (closers.length) {
    try { closers.pop()!(); } catch {}
  }
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function store(): { store: SQLiteControlPlaneStore; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "scout-dispatch-jobs-"));
  roots.push(dir);
  const path = join(dir, "control-plane.sqlite");
  const created = new SQLiteControlPlaneStore(path);
  closers.push(() => created.close());
  return { store: created, path };
}

function readonly(path: string): Database {
  const db = new Database(path, { readonly: true });
  closers.push(() => db.close());
  return db;
}

function job(n: number, state: BrokerInvocationDispatchJobState, updatedAt: number): BrokerInvocationDispatchJob {
  return {
    id: `dispatch-inv-${n}`,
    invocationId: `inv-${n}`,
    flightId: `flt-${n}`,
    targetAgentId: "agent",
    state,
    attempts: 1,
    createdAt: updatedAt,
    updatedAt,
  };
}

describe("invocation_dispatch_jobs reads", () => {
  test("lookups, recovery and retention each SEARCH their own index", () => {
    const { store: s, path } = store();
    for (let n = 0; n < 50; n += 1) s.upsertInvocationDispatchJob(job(n, n % 5 === 0 ? "pending" : "completed", 1_000 + n));
    const db = readonly(path);
    expect(plan(db, "SELECT payload_json FROM invocation_dispatch_jobs WHERE invocation_id = ?1 ORDER BY updated_at DESC, id DESC LIMIT 1", ["inv-1"]).lines.join(" | "))
      .toContain("idx_invocation_dispatch_jobs_invocation (invocation_id=?)");
    assertPlan(db, "SELECT payload_json FROM invocation_dispatch_jobs WHERE invocation_id = ?1 ORDER BY updated_at DESC, id DESC LIMIT 1", { params: ["inv-1"] });
    const recoverable = plan(db, RECOVERABLE_DISPATCH_JOBS_SQL, [10]).lines.join(" | ");
    expect(recoverable).toContain("idx_invocation_dispatch_jobs_recoverable");
    expect(recoverable).not.toContain("TEMP B-TREE");
    expect(s.listRecoverableInvocationDispatchJobs({ limit: 3 }).map((j) => j.id)).toEqual(["dispatch-inv-0", "dispatch-inv-5", "dispatch-inv-10"]);
    for (const [sql, params] of [[PRUNE_DISPATCH_JOBS_SCAN_SQL, [2_000, 10]], [PRUNE_DISPATCH_JOBS_RESUME_SQL, [2_000, 1_010, "dispatch-inv-10", 10]]] as const) {
      const detail = plan(db, sql, [...params]).lines.join(" | ");
      expect(detail).toContain("idx_invocation_dispatch_jobs_terminal");
      expect(detail).not.toContain("TEMP B-TREE");
    }
  });

  test("retention deletes aged terminal jobs a page at a time and keeps the ones a live flight still owns", () => {
    const { store: s, path } = store();
    for (let n = 0; n < 30; n += 1) s.upsertInvocationDispatchJob(job(n, "completed", 1_000 + n));
    s.upsertInvocationDispatchJob(job(100, "pending", 1_000));
    s.upsertInvocationDispatchJob(job(101, "completed", 9_000));
    // flt-3 is still parked behind its completed job.
    const keep = (j: BrokerInvocationDispatchJob) => j.flightId === "flt-3";
    expect(s.pruneTerminalInvocationDispatchJobs({ cutoff: 5_000, maxRows: 10, keep })).toBe(9);
    expect(s.pruneTerminalInvocationDispatchJobs({ cutoff: 5_000, maxRows: 10, keep })).toBe(10);
    expect(s.pruneTerminalInvocationDispatchJobs({ cutoff: 5_000, maxRows: 10, keep })).toBe(10);
    // The walk reached the cutoff; the next pass starts over and finds only the kept job.
    expect(s.pruneTerminalInvocationDispatchJobs({ cutoff: 5_000, maxRows: 10, keep })).toBe(0);
    const left = readonly(path).query<{ id: string }, []>("SELECT id FROM invocation_dispatch_jobs ORDER BY id LIMIT 10").all().map((r) => r.id);
    expect(left).toEqual(["dispatch-inv-100", "dispatch-inv-101", "dispatch-inv-3"]);
    expect(s.getInvocationDispatchJobForInvocation("inv-3")?.state).toBe("completed");
    // Once its flight finishes, the job goes too.
    expect(s.pruneTerminalInvocationDispatchJobs({ cutoff: 5_000, maxRows: 10, keep: () => false })).toBe(1);
    expect(s.pruneTerminalInvocationDispatchJobs({ cutoff: 0, keep: () => false })).toBe(0);
  });
});

describe("recurring lookup indexes", () => {
  test("a legacy aux database gains the dispatch and activity indexes in place", () => {
    const db = new Database(":memory:");
    closers.push(() => db.close());
    db.exec(`CREATE TABLE invocation_dispatch_jobs (id TEXT PRIMARY KEY, invocation_id TEXT NOT NULL, status TEXT NOT NULL,
      updated_at INTEGER NOT NULL, payload_json TEXT NOT NULL)`);
    db.query("INSERT INTO invocation_dispatch_jobs VALUES ('j', 'inv', 'completed', 1, '{}')").run();
    migrateControlPlaneDatabaseSchema(db as never);
    const names = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%' LIMIT 500").all().map((r) => r.name);
    expect(names).toEqual(expect.arrayContaining([
      "idx_invocation_dispatch_jobs_invocation",
      "idx_invocation_dispatch_jobs_recoverable",
      "idx_invocation_dispatch_jobs_terminal",
      "idx_activity_items_invocation_ts",
      "idx_conversations_parent_kind",
    ]));
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM invocation_dispatch_jobs WHERE id = 'j'").get()?.n).toBe(1);
    assertPlan(db as never, "SELECT id, ts FROM activity_items WHERE invocation_id = ?1 ORDER BY ts DESC LIMIT 1", { params: ["inv"] });
    expect(plan(db as never, "SELECT id, ts FROM activity_items WHERE invocation_id = ?1 ORDER BY ts DESC LIMIT 1", ["inv"]).lines.join(" | "))
      .toContain("idx_activity_items_invocation_ts");
    assertPlan(db as never, "SELECT id FROM conversations WHERE parent_conversation_id = ?1 LIMIT 100", { params: ["parent"] });
  });
});
