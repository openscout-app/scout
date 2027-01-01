import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openSpineKernel, type SpineKernel } from "./spine/index.js";
import { SQLiteControlPlaneStore } from "./sqlite-store.js";
import { compactControlPlaneSqlite, SUPERSEDED_AUX_CORE_TABLES } from "./state-storage-budget.js";

const tempDirs: string[] = [];
const kernels: SpineKernel[] = [];

afterEach(() => {
  for (const kernel of kernels.splice(0)) {
    try { kernel.close(); } catch {}
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Seam 9: reclaim aux registry, invocations, and non-collaboration activity_items", () => {
  test("reclaims actors, agents, agent_endpoints, invocations, and non-collaboration activity_items while preserving collaboration_event activity_items, collaboration_records, and budget_usage_events", async () => {
    const dir = mkdtempSync(join(tmpdir(), "openscout-seam9-reclaim-"));
    tempDirs.push(dir);
    const auxPath = join(dir, "control-plane.sqlite");
    const spinePath = join(dir, "spine.sqlite");

    const now = Date.now();
    const aux = new SQLiteControlPlaneStore(auxPath, { auxOnly: true });
    aux.upsertActor({
      id: "operator",
      kind: "person",
      displayName: "Operator",
      handle: "operator",
      labels: [],
    });
    aux.upsertAgent({
      id: "agent-legacy",
      kind: "agent",
      displayName: "Legacy Agent",
      handle: "agent-legacy",
      labels: [],
      definitionId: "def-legacy",
      agentClass: "general",
      homeNodeId: "node-1",
      authorityNodeId: "node-1",
      advertiseScope: "local",
      capabilities: ["chat"],
      wakePolicy: "on_demand",
    });
    aux.upsertEndpoint({
      id: "ep-legacy",
      agentId: "agent-legacy",
      nodeId: "node-1",
      harness: "claude",
      transport: "claude_stream_json",
      state: "idle",
      updatedAt: now - 10_000,
    });
    aux.recordInvocation({
      id: "inv-legacy",
      requesterId: "operator",
      requesterNodeId: "node-1",
      targetAgentId: "agent-legacy",
      action: "consult",
      task: "Legacy task " + "x".repeat(4096),
      conversationId: "conv-1",
      ensureAwake: true,
      stream: true,
      createdAt: now - 9_000,
    });
    // Non-collaboration activity item (should be reclaimed) + collaboration_event activity item (MUST be kept).
    aux.writerDb.query(
      `INSERT INTO activity_items (id, kind, ts, actor_id, title, summary)
       VALUES ('act-msg-dead', 'message_posted', ?1, 'operator', 'Dead msg activity', 'Old')`,
    ).run(now - 8_000);
    aux.writerDb.query(
      `INSERT INTO activity_items (id, kind, ts, actor_id, title, summary, record_id)
       VALUES ('act-collab-keep', 'collaboration_event', ?1, 'agent-legacy', 'Keep collab activity', 'Live', 'work-keep-1')`,
    ).run(now - 7_000);
    aux.recordCollaborationRecord({
      id: "work-keep-1",
      kind: "work_item",
      state: "working",
      acceptanceState: "none",
      title: "Keep work item",
      createdById: "operator",
      ownerId: "agent-legacy",
      createdAt: now - 6_000,
      updatedAt: now - 6_000,
    });
    aux.recordFlightBudgetUsage({
      id: "flt-budget-keep",
      invocationId: "inv-legacy",
      requesterId: "operator",
      targetAgentId: "agent-legacy",
      state: "completed",
      startedAt: now - 5_000,
      completedAt: now - 4_000,
      metadata: {
        harness: "claude",
        model: "claude-haiku-4-5",
        usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120, costUsd: 0.0005 },
      },
    });
    aux.close();

    // Open Spine with full core tables so Spine authority is confirmed.
    const kernel = openSpineKernel({ dbPath: spinePath, nodeId: "node-1", heartbeatMs: 0 });
    kernels.push(kernel);
    kernel.close();

    expect(SUPERSEDED_AUX_CORE_TABLES).toContain("invocations");
    expect(SUPERSEDED_AUX_CORE_TABLES).toContain("actors");
    expect(SUPERSEDED_AUX_CORE_TABLES).toContain("agents");
    expect(SUPERSEDED_AUX_CORE_TABLES).toContain("agent_endpoints");

    const live = await compactControlPlaneSqlite({
      dbPath: auxPath,
      dryRun: false,
      freeDiskBytes: 500 * 1024 * 1024,
    });
    expect(live.supersededCoreConfirmed).toBe(true);
    expect(live.vacuumed).toBe(true);
    expect(live.deletedSupersededCoreRows).toBeGreaterThanOrEqual(5);

    // Reopen aux and verify cleared vs preserved tables.
    const check = new SQLiteControlPlaneStore(auxPath, { auxOnly: true });
    try {
      for (const table of ["invocations", "actors", "agents", "agent_endpoints"]) {
        const count = Number(check.readerDb.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? -1);
        expect(count).toBe(0);
      }
      const remainingActivity = check.readerDb
        .query<{ id: string; kind: string }>("SELECT id, kind FROM activity_items ORDER BY id")
        .all();
      expect(remainingActivity).toEqual([{ id: "act-collab-keep", kind: "collaboration_event" }]);

      const workCount = Number(check.readerDb.query<{ n: number }>("SELECT COUNT(*) AS n FROM collaboration_records").get()?.n ?? 0);
      expect(workCount).toBe(1);

      const budgetCount = Number(check.readerDb.query<{ n: number }>("SELECT COUNT(*) AS n FROM budget_usage_events").get()?.n ?? 0);
      expect(budgetCount).toBe(1);
    } finally {
      check.close();
    }

    // Second pass is an idempotent no-op.
    const second = await compactControlPlaneSqlite({
      dbPath: auxPath,
      dryRun: false,
      freeDiskBytes: 500 * 1024 * 1024,
    });
    expect(second.supersededCoreRows).toBe(0);
    expect(second.vacuumNeeded).toBe(false);
    expect(second.vacuumed).toBe(false);
  });
});
