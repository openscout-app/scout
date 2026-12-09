import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { FileBackedBrokerJournal, type BrokerJournalEntry } from "./broker-journal.js";
import { ControlPlaneHistoryStore } from "./control-plane-history-store.js";
import { deliveryRotatedWithReferents, planHistoryRotation } from "./history-rotation.js";
import { createRuntimeRegistrySnapshot } from "./registry.js";
import { SQLiteControlPlaneStore } from "./sqlite-store.js";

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

describe("PR 3 retention unblocking and journal coalescing", () => {
  test("agentReferenceCount ignores archived invocation anchor stubs and terminal shadow invocations", () => {
    const dir = makeTempDir("scout-agent-ref-");
    const store = new SQLiteControlPlaneStore(join(dir, "control-plane.sqlite"));
    const history = new ControlPlaneHistoryStore(join(dir, "history"));
    try {
      store.upsertNode({ id: "node-1", meshId: "openscout", name: "local", advertiseScope: "local", registeredAt: 1_000 });
      store.upsertActor({ id: "operator", kind: "person", displayName: "Operator" });
      store.upsertActor({ id: "stale-agent", kind: "agent", displayName: "Stale Agent" });
      store.upsertAgent({
        id: "stale-agent",
        kind: "agent",
        definitionId: "stale-agent",
        displayName: "Stale Agent",
        agentClass: "general",
        capabilities: ["chat"],
        wakePolicy: "on_demand",
        homeNodeId: "node-1",
        authorityNodeId: "node-1",
        advertiseScope: "local",
      });
      store.recordInvocation({
        id: "inv-arch-1",
        requesterId: "operator",
        requesterNodeId: "node-1",
        targetAgentId: "stale-agent",
        action: "consult",
        task: "old task",
        ensureAwake: true,
        stream: true,
        createdAt: 1_000,
      });
      // Active flightless invocation still protects the agent.
      expect(store.agentReferenceCount("stale-agent")).toBe(1);

      store.recordFlight({
        id: "flt-arch-1",
        invocationId: "inv-arch-1",
        requesterId: "operator",
        targetAgentId: "stale-agent",
        state: "completed",
        summary: "done",
        startedAt: 1_000,
        completedAt: 2_000,
      });
      expect(store.agentReferenceCount("stale-agent")).toBe(0);

      // Relocating archives & deletes the flight while keeping the invocation anchor stub.
      const plan = {
        messageIds: new Set<string>(),
        invocationIds: new Set(["inv-arch-1"]),
        flightIds: new Set(["flt-arch-1"]),
        deliveryIds: new Set<string>(),
        deliveryAttemptIds: new Set<string>(),
        collaborationEventIds: new Set<string>(),
      };
      const published = store.publishHistoryRotation(plan, history);
      expect(published.publication).not.toBeNull();
      store.removePublishedHistory(published.publication!, plan, history);

      // After flight deletion + invocation stubbing, agentReferenceCount MUST remain 0.
      expect(store.agentReferenceCount("stale-agent")).toBe(0);
    } finally {
      history.close();
      store.close();
    }
  });

  test("handed-off accepted/peer_acked deliveries settle past cutoff on terminal flights while still protecting hot or active work", () => {
    const snapshot = createRuntimeRegistrySnapshot();
    const cutoff = 10_000;

    // Old settled invocation with completed flight + accepted mcp_poll delivery + peer_acked delivery.
    snapshot.messages["m-old"] = {
      id: "m-old", conversationId: "c-1", actorId: "op", originNodeId: "n-1",
      class: "agent", body: "old", visibility: "private", policy: "durable", createdAt: 1_000,
    };
    snapshot.invocations["inv-old"] = {
      id: "inv-old", requesterId: "op", requesterNodeId: "n-1", targetAgentId: "a-1",
      action: "consult", task: "old", conversationId: "c-1", messageId: "m-old",
      ensureAwake: true, stream: true, createdAt: 1_000,
    };
    snapshot.flights["flt-old"] = {
      id: "flt-old", invocationId: "inv-old", requesterId: "op", targetAgentId: "a-1",
      state: "completed", summary: "done", startedAt: 1_000, completedAt: 2_000,
    };

    // Old invocation whose flight is STILL running must stay protected by peer_acked delivery.
    snapshot.invocations["inv-running"] = {
      id: "inv-running", requesterId: "op", requesterNodeId: "n-1", targetAgentId: "a-1",
      action: "consult", task: "running", conversationId: "c-1",
      ensureAwake: true, stream: true, createdAt: 1_000,
    };
    snapshot.flights["flt-running"] = {
      id: "flt-running", invocationId: "inv-running", requesterId: "op", targetAgentId: "a-1",
      state: "running", summary: "still going", startedAt: 1_000,
    };

    const deliveries = [
      {
        id: "del-accepted", transport: "mcp_poll" as const, reason: "thread_reply" as const,
        policy: "must_ack" as const, status: "accepted" as const, targetId: "a-1",
        targetKind: "agent" as const, messageId: "m-old", invocationId: "inv-old",
      },
      {
        id: "del-peer-acked", transport: "peer_broker" as const, reason: "invocation" as const,
        policy: "must_ack" as const, status: "peer_acked" as const, targetId: "a-1",
        targetKind: "agent" as const, invocationId: "inv-old",
      },
      {
        id: "del-running", transport: "peer_broker" as const, reason: "invocation" as const,
        policy: "must_ack" as const, status: "peer_acked" as const, targetId: "a-1",
        targetKind: "agent" as const, invocationId: "inv-running",
      },
    ];

    const plan = planHistoryRotation(snapshot, cutoff, { deliveries });
    expect(plan.invocationIds.has("inv-old")).toBe(true);
    expect(plan.flightIds.has("flt-old")).toBe(true);
    expect(plan.messageIds.has("m-old")).toBe(true);
    expect(plan.deliveryIds.has("del-accepted")).toBe(true);
    expect(plan.deliveryIds.has("del-peer-acked")).toBe(true);

    // Still-running invocation stays protected.
    expect(plan.invocationIds.has("inv-running")).toBe(false);
    expect(plan.deliveryIds.has("del-running")).toBe(false);

    // Post-eviction helper agrees on handed-off deliveries.
    delete snapshot.invocations["inv-old"];
    delete snapshot.messages["m-old"];
    expect(deliveryRotatedWithReferents(deliveries[0]!, { messageIds: plan.messageIds, flightIds: plan.flightIds, invocationIds: plan.invocationIds }, snapshot)).toBe(true);
    expect(deliveryRotatedWithReferents(deliveries[1]!, { messageIds: plan.messageIds, flightIds: plan.flightIds, invocationIds: plan.invocationIds }, snapshot)).toBe(true);
  });

  test("journal compaction coalesces flight.record and collaboration.record while preserving sibling currentFlightId and preserveCurrent updates", async () => {
    const dir = makeTempDir("scout-coalesce-");
    const path = join(dir, "journal.jsonl");
    const journal = new FileBackedBrokerJournal(path, { compactionPolicy: { minimumReclaimBytes: 1 } });
    await journal.load();

    const makeFlight = (id: string, state: "queued" | "running" | "completed", summary: string, preserveCurrent?: boolean): BrokerJournalEntry => ({
      kind: "flight.record",
      preserveCurrent,
      flight: {
        id,
        invocationId: "inv-1",
        requesterId: "operator",
        targetAgentId: "agent-1",
        state,
        summary,
        startedAt: 100,
        completedAt: state === "completed" ? 200 : undefined,
      },
    });

    await journal.appendEntries([
      makeFlight("flt-1", "running", "working 1"),
      makeFlight("flt-1", "running", "working 2"),
      makeFlight("flt-1", "completed", "done 1"),
      makeFlight("flt-1", "completed", "done 2"),
      makeFlight("flt-2", "running", "retry 1"),
      makeFlight("flt-2", "running", "retry 2"),
      // Late receipt update on flt-1 with preserveCurrent: true must NOT steal currentFlightId from flt-2.
      makeFlight("flt-1", "completed", "done 2 + receipt", true),
      {
        kind: "collaboration.record",
        record: { id: "col-1", kind: "work_item", title: "v1", createdById: "operator", state: "open", acceptanceState: "none", createdAt: 1, updatedAt: 1 },
      },
      {
        kind: "collaboration.record",
        record: { id: "col-1", kind: "work_item", title: "v2", createdById: "operator", state: "working", acceptanceState: "none", createdAt: 1, updatedAt: 2 },
      },
      {
        kind: "collaboration.record",
        record: { id: "col-1", kind: "work_item", title: "v3", createdById: "operator", state: "done", acceptanceState: "accepted", createdAt: 1, updatedAt: 3 },
      },
    ]);

    const report = await journal.compactIfNeeded({ minimumBytes: 0, minimumIntervalMs: 0 });
    expect(report.state).toBe("compacted");

    const entries = await journal.readEntries();
    // Same-state duplicates collapsed (7 flight lines -> 4: flt-1 running, flt-1 completed, flt-2 running, flt-1 completed preserveCurrent).
    expect(entries.filter((e) => e.kind === "flight.record")).toHaveLength(4);
    // col-1 collapsed 3 writes -> 1.
    const collab = entries.filter((e): e is Extract<BrokerJournalEntry, { kind: "collaboration.record" }> => e.kind === "collaboration.record");
    expect(collab).toHaveLength(1);
    expect(collab[0]?.record.title).toBe("v3");

    // Reopening from compacted journal reproduces exact snapshot and currentFlightId = flt-2.
    const reloaded = new FileBackedBrokerJournal(path);
    await reloaded.load();
    expect(reloaded.snapshot().flights["flt-1"]?.summary).toBe("done 2 + receipt");
    expect(reloaded.snapshot().flights["flt-2"]?.state).toBe("running");
    expect(reloaded.getCurrentFlightForInvocation("inv-1")?.id).toBe("flt-2");
    expect(reloaded.snapshot().collaborationRecords["col-1"]?.state).toBe("done");
  });
});
