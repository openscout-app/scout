import { describe, expect, test } from "bun:test";

import {
  type CollaborationEvent,
  type CollaborationRecord,
  type FlightRecord,
  type QuestionRecord,
  type WorkItemRecord,
} from "@openscout/protocol";

import { BrokerBoardService } from "./broker-boards.js";
import { BrokerFlightLifecycleService } from "./broker-flight-lifecycle-service.js";
import { BrokerWorkItemStore } from "./broker-work-item-store.js";
import { BrokerWorkLifecycleService, WorkLifecycleRegistry } from "./broker-work-lifecycles.js";
import { InMemoryControlRuntime } from "./broker.js";
import { isCollaborationDormant } from "./registry.js";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;
const NOW = 1_800_000_000_000;

function makeWork(id: string, overrides: Partial<WorkItemRecord> = {}): WorkItemRecord {
  const updatedAt = overrides.updatedAt ?? NOW - 48 * HOUR;
  const createdAt = overrides.createdAt ?? updatedAt;
  return {
    id,
    kind: "work_item",
    title: `Work ${id}`,
    createdById: "operator",
    ownerId: "worker.main.local",
    nextMoveOwnerId: "worker.main.local",
    state: "working",
    acceptanceState: "none",
    createdAt,
    updatedAt,
    ...overrides,
  };
}

function makeQuestion(id: string, overrides: Partial<QuestionRecord> = {}): QuestionRecord {
  const updatedAt = overrides.updatedAt ?? NOW - 10 * DAY;
  const createdAt = overrides.createdAt ?? updatedAt;
  return {
    id,
    kind: "question",
    title: `Question ${id}`,
    createdById: "worker.main.local",
    askedById: "worker.main.local",
    askedOfId: "operator",
    nextMoveOwnerId: "operator",
    state: "open",
    acceptanceState: "none",
    createdAt,
    updatedAt,
    ...overrides,
  };
}

function makeStoreHarness(records: CollaborationRecord[], flightsByWork: Record<string, FlightRecord | undefined> = {}) {
  const runtime = new InMemoryControlRuntime();
  const events: CollaborationEvent[] = [];
  for (const record of records) {
    void runtime.upsertCollaboration(record);
  }
  const durableStore = {
    runWrite: async <T>(work: () => Promise<T>) => work(),
    commitEntries: async (entries: any, applyRuntime: (e: any) => Promise<void>) => {
      const list = Array.isArray(entries) ? entries : [entries];
      await applyRuntime(list);
      for (const entry of list) {
        if (entry.kind === "collaboration.event.record") events.push(entry.event);
      }
      return list;
    },
    applyProjectedEntries: async () => {},
  };
  const store = new BrokerWorkItemStore({
    runtime,
    durableStore,
    durableWorkItem: (id) => runtime.collaborationRecord(id),
    newestFlightForWork: (id) => flightsByWork[id],
    operatorActorId: "operator",
  });
  return { runtime, store, events };
}

describe("BrokerWorkItemStore runtime lifecycle reconciliation", () => {
  test("reconcileFailedWorkItems settles orphaned failed_run work items even when their flight rotated out", async () => {
    const orphaned = makeWork("work-orphan-fail", {
      state: "waiting",
      waitingOn: {
        kind: "failed_run",
        cause: "harness_error",
        flightId: "flt-gone-1",
        retryable: false,
        label: "Run failed before flight aged out",
      } as WorkItemRecord["waitingOn"],
      metadata: { lastFlightState: "failed" },
    });
    const { runtime, store, events } = makeStoreHarness([orphaned], {});

    await store.reconcileFailedWorkItems([orphaned]);

    const updated = runtime.collaborationRecord("work-orphan-fail") as WorkItemRecord;
    expect(updated.state).toBe("cancelled");
    expect(updated.waitingOn).toBeUndefined();
    expect(updated.metadata?.reconcileReason).toBe("orphaned_failed_run");
    expect(updated.metadata?.failedRun).toBeDefined();
    expect(events.some((e) => e.recordId === "work-orphan-fail" && e.kind === "cancelled")).toBe(true);
  });

  test("reconcileInactiveCollaborationRecords closes abandoned execution work, lands completed flights, and ages untouched human reviews non-destructively", async () => {
    const abandonedWorking = makeWork("work-abandoned", {
      state: "working",
      updatedAt: NOW - 30 * HOUR,
    });
    const freshWorking = makeWork("work-fresh", {
      state: "working",
      updatedAt: NOW - 2 * HOUR,
    });
    const activeClaimWork = makeWork("work-claimed", {
      state: "working",
      updatedAt: NOW - 30 * HOUR,
      metadata: {
        workClaim: {
          claimantId: "worker.main.local",
          claimedAt: NOW - 10 * 60_000,
          leaseGeneration: 1,
          leaseExpiresAt: NOW + 30 * 60_000,
        },
      },
    });
    const completedFlightWork = makeWork("work-completed-flight", {
      state: "working",
      updatedAt: NOW - 30 * HOUR,
    });
    const staleReview = makeWork("work-stale-review", {
      state: "review",
      acceptanceState: "pending",
      requestedById: "operator",
      nextMoveOwnerId: "operator",
      updatedAt: NOW - 10 * DAY,
    });
    const freshReview = makeWork("work-fresh-review", {
      state: "review",
      acceptanceState: "pending",
      requestedById: "operator",
      nextMoveOwnerId: "operator",
      updatedAt: NOW - 2 * DAY,
    });
    const staleQuestion = makeQuestion("q-stale", {
      updatedAt: NOW - 10 * DAY,
    });

    const completedFlight: FlightRecord = {
      id: "flt-done",
      invocationId: "inv-done",
      requesterId: "operator",
      targetAgentId: "worker.main.local",
      state: "completed",
      startedAt: NOW - 31 * HOUR,
      completedAt: NOW - 30 * HOUR,
      output: "Finished cleanly.",
    };

    const records = [
      abandonedWorking,
      freshWorking,
      activeClaimWork,
      completedFlightWork,
      staleReview,
      freshReview,
      staleQuestion,
    ];
    const { runtime, store } = makeStoreHarness(records, {
      "work-completed-flight": completedFlight,
    });

    const summary = await store.reconcileInactiveCollaborationRecords(records, {
      now: NOW,
      inactivityMs: 24 * HOUR,
      reviewStaleMs: 7 * DAY,
    });

    expect(summary).toEqual({
      cancelledExecution: 1,
      landedCompleted: 1,
      dormantHuman: 2,
    });

    // Abandoned execution closed to cancelled.
    expect((runtime.collaborationRecord("work-abandoned") as WorkItemRecord).state).toBe("cancelled");
    // Fresh and actively claimed work stay untouched.
    expect((runtime.collaborationRecord("work-fresh") as WorkItemRecord).state).toBe("working");
    expect((runtime.collaborationRecord("work-claimed") as WorkItemRecord).state).toBe("working");
    // Completed flight landed cleanly as done.
    expect((runtime.collaborationRecord("work-completed-flight") as WorkItemRecord).state).toBe("done");
    // Human-facing review and open question keep state + acceptanceState intact, only stamped dormantAt.
    const agedReview = runtime.collaborationRecord("work-stale-review") as WorkItemRecord;
    expect(agedReview.state).toBe("review");
    expect(agedReview.acceptanceState).toBe("pending");
    expect(isCollaborationDormant(agedReview)).toBe(true);
    expect(isCollaborationDormant(runtime.collaborationRecord("work-fresh-review"))).toBe(false);
    const agedQuestion = runtime.collaborationRecord("q-stale") as QuestionRecord;
    expect(agedQuestion.state).toBe("open");
    expect(isCollaborationDormant(agedQuestion)).toBe(true);

    // Default board hides dormant reviews; includeDormant: true surfaces them for stale triage.
    const registry = new WorkLifecycleRegistry();
    const workService = new BrokerWorkLifecycleService({
      registry,
      durableStore: {
        runWrite: async (w) => w(),
        commitEntries: async () => [],
      },
      runtime,
      listEvents: () => [],
      listWorkItems: () => Object.values(runtime.peek().collaborationRecords)
        .filter((r): r is WorkItemRecord => r.kind === "work_item"),
      childrenOf: () => [],
      createId: (prefix) => `${prefix}-1`,
      operatorActorId: "operator",
      now: () => NOW,
    });
    const boards = new BrokerBoardService({
      work: workService,
      defaultLifecycleId: registry.defaultId,
      registry: () => runtime.peek(),
      latestEvents: () => new Map(),
      now: () => NOW,
    });

    const defaultBoard = boards.read("default");
    expect(defaultBoard.cards.map((c) => c.workId)).not.toContain("work-stale-review");
    expect(defaultBoard.cards.map((c) => c.workId)).toContain("work-fresh-review");

    const withDormant = boards.read("default", { includeDormant: true });
    expect(withDormant.cards.map((c) => c.workId)).toContain("work-stale-review");
  });
});

describe("BrokerFlightLifecycleService dynamic deadAfterMs", () => {
  test("declares silent waiting and running non-human flights dead past inactivityHours while sparing humanOwned flights", async () => {
    const runtime = new InMemoryControlRuntime();
    runtime.rememberInvocation({
      id: "inv-wait",
      requesterId: "operator",
      requesterNodeId: "local",
      targetAgentId: "worker.main.local",
      action: "consult",
      task: "Wait forever",
      execution: { mode: "async" },
      createdAt: NOW - 30 * HOUR,
    });
    runtime.rememberInvocation({
      id: "inv-human",
      requesterId: "operator",
      requesterNodeId: "local",
      targetAgentId: "operator",
      action: "consult",
      task: "Human task",
      execution: { mode: "async" },
      createdAt: NOW - 30 * HOUR,
      metadata: { humanOwned: true },
    });
    await runtime.upsertFlight({
      id: "flt-wait",
      invocationId: "inv-wait",
      requesterId: "operator",
      targetAgentId: "worker.main.local",
      state: "waiting",
      startedAt: NOW - 30 * HOUR,
    });
    await runtime.upsertFlight({
      id: "flt-human",
      invocationId: "inv-human",
      requesterId: "operator",
      targetAgentId: "operator",
      state: "waiting",
      startedAt: NOW - 30 * HOUR,
    });

    const service = new BrokerFlightLifecycleService({
      runtime,
      journal: {
        getInvocation: (id) => runtime.invocation(id),
        getFlight: (id) => runtime.flight(id),
        getCurrentFlightForInvocation: (id) => runtime.flightForInvocation(id),
      },
      durableStore: {
        runWrite: async (work) => work(),
        commitEntries: async (entries, applyRuntime) => {
          const list = Array.isArray(entries) ? entries : [entries];
          await applyRuntime(list);
          return list;
        },
        applyProjectedEntries: async () => {},
      },
      invocationFor: (id) => runtime.invocation(id),
      updateDeliveryStatus: async () => {},
      isInvocationActive: () => false,
      now: () => NOW,
      resolveDeadlines: () => ({ deadAfterMs: 24 * HOUR }),
    });

    await service.superviseFlights();

    expect(runtime.flight("flt-wait")?.state).toBe("failed");
    expect(runtime.flight("flt-wait")?.metadata?.outcome).toBe("dead");
    expect(runtime.flight("flt-human")?.state).toBe("waiting");
  });
});
