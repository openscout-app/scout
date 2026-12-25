import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createInMemoryControlRuntime } from "./broker.js";
import { PRUNE_THREAD_EVENTS_RESUME_SQL, PRUNE_THREAD_EVENTS_SCAN_SQL, SQLiteControlPlaneStore } from "./sqlite-store.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const base = process.platform === "darwin" ? "/tmp" : tmpdir();
  const dir = mkdtempSync(join(base, prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("PR 2 compact projections and metadata un-nesting", () => {
  test("thread_events stores thin $ref pointers on disk, preserves $.message.id extraction, hydrates on read, and keeps MAX(seq) during pruning", () => {
    const dir = makeTempDir("scout-compact-proj-");
    const store = new SQLiteControlPlaneStore(join(dir, "control-plane.sqlite"));
    try {
      store.upsertNode({
        id: "node-1",
        meshId: "openscout",
        name: "local",
        advertiseScope: "local",
        registeredAt: 1_000,
      });
      store.upsertActor({ id: "operator", kind: "person", displayName: "Operator" });
      store.upsertActor({ id: "agent-1", kind: "agent", displayName: "Agent 1" });
      store.upsertConversation({
        id: "conv-1",
        kind: "direct",
        title: "DM",
        visibility: "private",
        shareMode: "shared",
        authorityNodeId: "node-1",
        participantIds: ["operator", "agent-1"],
      });

      const bigBody = "detailed message payload ".repeat(300); // > 7 KiB
      const msg1Events = store.recordMessage({
        id: "msg-1",
        conversationId: "conv-1",
        actorId: "operator",
        originNodeId: "node-1",
        class: "agent",
        body: bigBody,
        visibility: "private",
        policy: "durable",
        createdAt: 1_000,
      });
      // In-memory returned event still carries the full message for live SSE watchers.
      expect((msg1Events[0]?.payload as { message?: { body?: string } })?.message?.body).toBe(bigBody);

      // On disk, thread_events stores only a thin $ref pointer preserving $.message.id.
      const storedRow = store.writerDb
        .query<{ payload_json: string; extracted_id: string }>(
          "SELECT payload_json, json_extract(payload_json, '$.message.id') AS extracted_id FROM thread_events WHERE conversation_id = 'conv-1' LIMIT 1",
        )
        .get();
      expect(storedRow?.extracted_id).toBe("msg-1");
      expect(storedRow!.payload_json.length).toBeLessThan(128);
      expect(storedRow!.payload_json).not.toContain("detailed message payload");

      // Record a second newer message and a flight with huge output.
      store.recordMessage({
        id: "msg-2",
        conversationId: "conv-1",
        actorId: "agent-1",
        originNodeId: "node-1",
        class: "agent",
        body: "reply body",
        visibility: "private",
        policy: "durable",
        createdAt: 2_000,
      });
      store.recordInvocation({
        id: "inv-1",
        requesterId: "operator",
        requesterNodeId: "node-1",
        targetAgentId: "agent-1",
        action: "consult",
        task: "do work",
        conversationId: "conv-1",
        messageId: "msg-1",
        ensureAwake: true,
        stream: true,
        createdAt: 1_500,
      });
      const hugeOutput = "flight output line ".repeat(500);
      store.recordFlight({
        id: "flt-1",
        invocationId: "inv-1",
        requesterId: "operator",
        targetAgentId: "agent-1",
        state: "completed",
        summary: "done",
        output: hugeOutput,
        startedAt: 1_500,
        completedAt: 3_000,
      });

      // listThreadEvents batch-hydrates full canonical entities on read.
      const listed = store.listThreadEvents({ conversationId: "conv-1" });
      expect(listed).toHaveLength(3);
      expect((listed[0]?.payload as { message?: { body?: string } })?.message?.body).toBe(bigBody);
      expect((listed[2]?.payload as { flight?: { output?: string } })?.flight?.output).toBe(hugeOutput);

      // activity_items.summary for flights is truncated rather than storing full output.
      const flightActivity = store.writerDb
        .query<{ summary: string }>("SELECT summary FROM activity_items WHERE flight_id = 'flt-1' LIMIT 1")
        .get();
      expect(flightActivity!.summary.length).toBeLessThanOrEqual(240);

      // Pruning with cutoff > all timestamps deletes older thread_events but preserves MAX(seq) = 3!
      const seqBefore = store.latestThreadSeq("conv-1");
      expect(seqBefore).toBe(3);
      for (const [sql, params] of [
        [PRUNE_THREAD_EVENTS_SCAN_SQL, [10_000, 500]],
        [PRUNE_THREAD_EVENTS_RESUME_SQL, [10_000, 500, 0, "", 0]],
      ] as const) {
        const plan = store.writerDb.query<{ detail: string }>("EXPLAIN QUERY PLAN " + sql)
          .all(...params).map(row => row.detail).join(" | ");
        expect(plan).toContain("SEARCH t USING COVERING INDEX idx_thread_retention");
        expect(plan).not.toContain("SCAN");
        expect(plan).not.toContain("TEMP B-TREE");
      }
      const prunedThread = store.pruneThreadEvents({ cutoff: 10_000 });
      expect(prunedThread).toBe(2);
      expect(store.latestThreadSeq("conv-1")).toBe(3);

      // Activity items prune cleanly past cutoff.
      const prunedActivity = store.pruneActivityItems({ cutoff: 2_500 });
      expect(prunedActivity).toBeGreaterThanOrEqual(2);
    } finally {
      store.close();
    }
  });

  test("InMemoryControlRuntime strips acceptedDeliveryReceipt from flight.metadata while preserving it on invocation.metadata", async () => {
    const runtime = createInMemoryControlRuntime();
    await runtime.upsertNode({
      id: "node-1",
      meshId: "openscout",
      name: "local",
      advertiseScope: "local",
      registeredAt: 1_000,
    });
    await runtime.upsertActor({ id: "operator", kind: "person", displayName: "Operator" });
    await runtime.upsertAgent({
      id: "agent-1",
      kind: "agent",
      definitionId: "agent-1",
      displayName: "Agent 1",
      agentClass: "general",
      capabilities: ["chat"],
      wakePolicy: "on_demand",
      homeNodeId: "node-1",
      authorityNodeId: "node-1",
      advertiseScope: "local",
    });

    const invocation = {
      id: "inv-receipt-1",
      requesterId: "operator",
      requesterNodeId: "node-1",
      targetAgentId: "agent-1",
      action: "consult" as const,
      task: "hello",
      ensureAwake: true,
      stream: true,
      createdAt: 1_000,
      trace: { traceId: "1".repeat(32), spanId: "2".repeat(16) },
      metadata: {
        keepTag: "yes",
        acceptedDeliveryReceipt: { id: "msg-1", body: "huge receipt".repeat(500) },
      },
    };
    const flight = runtime.planInvocation(invocation);
    expect(flight.metadata?.keepTag).toBe("yes");
    expect(flight.metadata?.acceptedDeliveryReceipt).toBeUndefined();
    expect(invocation.metadata.acceptedDeliveryReceipt).toBeDefined();
  });
});
