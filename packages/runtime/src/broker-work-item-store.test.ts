import { FAILED_RUN_CAUSES, failedRunRetryable } from "@openscout/protocol";
import { describe, expect, test } from "bun:test";

import type {
  CollaborationRecord,
  FlightRecord,
  InvocationRequest,
  ScoutDeliverRequest,
} from "@openscout/protocol";

import { createInMemoryControlRuntime } from "./broker.js";
import type { BrokerJournalEntry } from "./broker-mutations.js";
import { BrokerWorkItemStore, type BrokerWorkItemStoreOptions } from "./broker-work-item-store.js";

function testPayload(input: Partial<ScoutDeliverRequest> = {}): ScoutDeliverRequest {
  return {
    id: "deliver-1",
    body: "please do the thing",
    intent: "consult",
    targetAgentId: "agent-1",
    labels: [" team ", "team", "ops"],
    messageMetadata: { source: "message-source" },
    invocationMetadata: { source: "invocation-source" },
    workItem: {
      id: "work-1",
      title: " Ship the broker split ",
      summary: "Keep behavior stable",
      priority: "high",
      labels: ["ops", "runtime"],
      metadata: { nested: { beta: 2, alpha: 1 } },
    },
    ...input,
  };
}

function testInvocation(input: Partial<InvocationRequest> = {}): InvocationRequest {
  return {
    id: "invocation-1",
    requesterId: "operator",
    requesterNodeId: "node-1",
    targetAgentId: "agent-1",
    action: "consult",
    task: "do it",
    collaborationRecordId: "work-1",
    conversationId: "conversation-1",
    messageId: "message-1",
    ensureAwake: true,
    stream: false,
    createdAt: 100,
    ...input,
  };
}

function testFlight(input: Partial<FlightRecord> = {}): FlightRecord {
  return {
    id: "flight-1",
    invocationId: "invocation-1",
    requesterId: "operator",
    targetAgentId: "agent-1",
    state: "completed",
    startedAt: 100,
    completedAt: 200,
    output: "done",
    ...input,
  };
}

function createStore(options: Pick<BrokerWorkItemStoreOptions, "operatorActorId" | "newestFlightForWork"> = {}) {
  const runtime = createInMemoryControlRuntime({}, { localNodeId: "node-1" });
  const appended: BrokerJournalEntry[][] = [];
  const projected: BrokerJournalEntry[][] = [];
  let id = 0;
  const durableStore: BrokerWorkItemStoreOptions["durableStore"] = {
    runWrite: work => work(),
    async commitEntries(input, apply, options) {
      const entries = Array.isArray(input) ? input : [input];
      appended.push(entries);
      await apply(entries);
      if (options?.enqueueProjection !== false) projected.push(entries);
      return entries;
    },
    async applyProjectedEntries(input) {
      projected.push(Array.isArray(input) ? input : [input]);
    },
  };
  const store = new BrokerWorkItemStore({
    runtime,
    durableStore,
    ...options,
    createId(prefix) {
      id += 1;
      return `${prefix}-${id}`;
    },
  });

  return {
    runtime,
    appended,
    projected,
    store,
    durableStore,
    async promote(invocation: InvocationRequest, flight: FlightRecord, output: string | undefined) {
      const prepared = store.prepareTerminalWorkPromotion(flight, invocation);
      await runtime.upsertFlight(prepared);
      await store.promoteInvocationFlightToWork(invocation, prepared, output);
    },
  };
}

describe("BrokerWorkItemStore", () => {
  test("a role pass never becomes or links a work item", async () => {
    const { runtime, appended, store } = createStore();
    const marked = { source: "role-pass", rolePass: "role-pm-1" };
    const input = (payload: ScoutDeliverRequest) => ({
      payload, requestId: "deliver-1", requesterId: "system", targetAgentId: "agent-1", conversationId: "conversation-1", createdAt: 100,
    });

    expect(await store.recordDeliveryWorkItemIfNeeded(input(testPayload({ invocationMetadata: marked }))))
      .toEqual({ record: null });
    expect(await store.prepareDeliveryWorkItemIfNeeded(input(testPayload({ invocationMetadata: marked, workItem: undefined, collaborationRecordId: "work-9" }))))
      .toEqual({ record: null });
    expect(runtime.collaborationRecord("work-1")).toBeUndefined();
    expect(appended).toHaveLength(0);
  });

  test("records delivery work items and created events in one durable commit", async () => {
    const { runtime, appended, projected, store, promote } = createStore();

    const result = await store.recordDeliveryWorkItemIfNeeded({
      payload: testPayload(),
      requestId: "deliver-1",
      requesterId: "operator",
      targetAgentId: "agent-1",
      conversationId: "conversation-1",
      createdAt: 100,
    });

    expect(result.collaborationRecordId).toBe("work-1");
    expect(result.record).toEqual(expect.objectContaining({
      id: "work-1",
      kind: "work_item",
      state: "working",
      title: "Ship the broker split",
      ownerId: "agent-1",
      nextMoveOwnerId: "agent-1",
      labels: ["team", "ops", "runtime"],
      metadata: expect.objectContaining({
        source: "invocation-source",
        deliveryRequestId: "deliver-1",
      }),
    }));
    expect(appended[0]?.map((entry) => entry.kind)).toEqual([
      "collaboration.record",
      "collaboration.event.record",
    ]);
    expect(projected[0]).toEqual(appended[0]);
    expect(runtime.collaborationRecord("work-1")).toEqual(expect.objectContaining({
      id: "work-1",
      state: "working",
    }));
  });

  test("reuses an existing matching delivery work item without appending another event", async () => {
    const { appended, store } = createStore();
    const input = {
      payload: testPayload(),
      requestId: "deliver-1",
      requesterId: "operator",
      targetAgentId: "agent-1",
      conversationId: "conversation-1",
      createdAt: 100,
    };

    const first = await store.recordDeliveryWorkItemIfNeeded(input);
    const second = await store.recordDeliveryWorkItemIfNeeded(input);

    expect(first.collaborationRecordId).toBe("work-1");
    expect(second.collaborationRecordId).toBe("work-1");
    expect(second.record).toEqual(first.record);
    expect(appended).toHaveLength(1);
  });

  test("does not overwrite an existing work item with conflicting delivery metadata", async () => {
    const { runtime, appended, store } = createStore();
    const existing: CollaborationRecord = {
      id: "work-1",
      kind: "work_item",
      state: "working",
      acceptanceState: "pending",
      title: "Different title",
      createdById: "operator",
      ownerId: "agent-1",
      nextMoveOwnerId: "agent-1",
      conversationId: "conversation-1",
      createdAt: 100,
      updatedAt: 100,
      requestedById: "operator",
      startedAt: 100,
      metadata: {
        source: "invocation-source",
        deliveryRequestId: "deliver-1",
      },
    };
    await runtime.upsertCollaboration(existing);

    const result = await store.recordDeliveryWorkItemIfNeeded({
      payload: testPayload(),
      requestId: "deliver-1",
      requesterId: "operator",
      targetAgentId: "agent-1",
      conversationId: "conversation-1",
      createdAt: 100,
    });

    expect(result).toEqual({ record: null });
    expect(appended).toEqual([]);
    expect(runtime.collaborationRecord("work-1")).toEqual(existing);
  });

  test("moves work to review when the asker chose review", async () => {
    const { runtime, appended, projected, store, promote } = createStore();
    await store.recordDeliveryWorkItemIfNeeded({
      payload: testPayload({
        workItem: { ...testPayload().workItem!, acceptanceState: "pending" },
      }),
      requestId: "deliver-1",
      requesterId: "operator",
      targetAgentId: "agent-1",
      conversationId: "conversation-1",
      createdAt: 100,
    });

    await promote(
      testInvocation(),
      testFlight({ output: "All broker tests stayed green." }),
      "All broker tests stayed green.",
    );

    const updated = runtime.collaborationRecord("work-1");
    expect(updated).toEqual(expect.objectContaining({
      id: "work-1",
      state: "review",
      acceptanceState: "pending",
      nextMoveOwnerId: "operator",
      reviewRequestedAt: 200,
      progress: expect.objectContaining({
        summary: "All broker tests stayed green.",
        completedSteps: 1,
        totalSteps: 1,
      }),
      metadata: expect.objectContaining({
        lastInvocationId: "invocation-1",
        lastFlightId: "flight-1",
        lastFlightState: "completed",
      }),
    }));
    expect(appended[1]?.map((entry) => entry.kind)).toEqual([
      "collaboration.record",
      "collaboration.event.record",
      "flight.record",
    ]);
    expect(appended[1]?.[1]).toEqual(expect.objectContaining({
      kind: "collaboration.event.record",
      event: expect.objectContaining({
        kind: "review_requested",
        actorId: "agent-1",
        summary: "All broker tests stayed green.",
      }),
    }));
    expect(projected[1]).toEqual(appended[1]);
  });

  test("lands Ready work in review for the operator even when no review was asked for", async () => {
    const { runtime, appended, store, promote } = createStore({ operatorActorId: "operator" });
    await store.recordDeliveryWorkItemIfNeeded({
      payload: testPayload(), requestId: "deliver-1", requesterId: "agent-2",
      targetAgentId: "agent-1", conversationId: "conversation-1", createdAt: 100,
    });
    const ready = { state: "ready", at: 200, summary: "Shipped.", nodeId: "node-1" };
    await promote(testInvocation({ requesterId: "agent-2" }), testFlight({ requesterId: "agent-2", metadata: { ready } }), "Shipped.");

    expect(runtime.collaborationRecord("work-1")).toEqual(expect.objectContaining({
      state: "review", acceptanceState: "pending", nextMoveOwnerId: "operator",
      metadata: expect.objectContaining({ taskReadyPriorAcceptance: "none" }),
    }));
    expect(appended[1]?.[1]).toEqual(expect.objectContaining({ event: expect.objectContaining({ kind: "review_requested" }) }));
  });

  test("lands an open Ready flight's work item in review once", async () => {
    const { runtime, appended, store } = createStore({ operatorActorId: "operator" });
    await store.recordDeliveryWorkItemIfNeeded({
      payload: testPayload(), requestId: "deliver-1", requesterId: "operator",
      targetAgentId: "agent-1", conversationId: "conversation-1", createdAt: 100,
    });
    const flight = testFlight({ state: "waiting", completedAt: undefined, output: undefined,
      metadata: { ready: { state: "ready", at: 300, summary: "Ready for a look.", nodeId: "node-1" } } });
    await store.landReadyWorkItem(flight, testInvocation());
    await store.landReadyWorkItem(flight, testInvocation());

    expect(runtime.collaborationRecord("work-1")).toEqual(expect.objectContaining({
      state: "review", acceptanceState: "pending", nextMoveOwnerId: "operator", reviewRequestedAt: 300,
      progress: expect.objectContaining({ summary: "Ready for a look." }),
    }));
    expect(appended).toHaveLength(2);
    expect(appended[1]?.[1]).toEqual(expect.objectContaining({
      event: expect.objectContaining({ id: "work-ready-flight-1", kind: "review_requested" }),
    }));
  });

  test("the operator's Done closes the work item once, and never while a newer turn is open", async () => {
    let newest: FlightRecord | undefined;
    const { runtime, appended, store, promote } = createStore({ operatorActorId: "operator", newestFlightForWork: () => newest });
    await store.recordDeliveryWorkItemIfNeeded({
      payload: testPayload(), requestId: "deliver-1", requesterId: "agent-2",
      targetAgentId: "agent-1", conversationId: "conversation-1", createdAt: 100,
    });
    const flight = testFlight({ requesterId: "agent-2", metadata: { ready: { state: "ready", at: 200, summary: "Shipped.", nodeId: "node-1" } } });
    newest = flight;
    await promote(testInvocation({ requesterId: "agent-2" }), flight, "Shipped.");
    const before = appended.length;

    newest = testFlight({ id: "flight-2", invocationId: "invocation-2", state: "running", completedAt: undefined, output: undefined });
    await store.settleDoneWorkItem(flight, testInvocation(), { actorId: "operator", now: 900 });
    expect(runtime.collaborationRecord("work-1")?.state).toBe("review");

    newest = flight;
    await store.settleDoneWorkItem(flight, testInvocation(), { actorId: "operator", now: 900 });
    await store.settleDoneWorkItem(flight, testInvocation(), { actorId: "operator", now: 950 });
    expect(runtime.collaborationRecord("work-1")).toEqual(expect.objectContaining({ state: "done", acceptanceState: "accepted", completedAt: 900 }));
    expect(appended).toHaveLength(before + 1);
    expect(appended.at(-1)?.[1]).toEqual(expect.objectContaining({ event: expect.objectContaining({ kind: "done", actorId: "operator" }) }));
  });

  test("completes finished work when no review was asked for", async () => {
    const { runtime, appended, store, promote } = createStore();
    await store.recordDeliveryWorkItemIfNeeded({
      payload: testPayload(),
      requestId: "deliver-1",
      requesterId: "operator",
      targetAgentId: "agent-1",
      conversationId: "conversation-1",
      createdAt: 100,
    });

    await promote(
      testInvocation(),
      testFlight({ output: "All broker tests stayed green." }),
      "All broker tests stayed green.",
    );

    const updated = runtime.collaborationRecord("work-1");
    expect(updated).toEqual(expect.objectContaining({
      state: "done",
      acceptanceState: "none",
      completedAt: 200,
    }));
    expect(updated?.reviewRequestedAt).toBeUndefined();
    expect(appended[1]?.[1]).toEqual(expect.objectContaining({
      kind: "collaboration.event.record",
      event: expect.objectContaining({ kind: "done" }),
    }));
  });

  test("completes self-driven work that does not require acceptance", async () => {
    const { runtime, store, promote } = createStore();
    await store.recordDeliveryWorkItemIfNeeded({
      payload: testPayload({
        workItem: {
          id: "work-1",
          title: "Run routine maintenance",
          acceptanceState: "none",
        },
      }),
      requestId: "deliver-1",
      requesterId: "agent-1",
      targetAgentId: "agent-1",
      conversationId: "conversation-1",
      createdAt: 100,
    });

    await promote(
      testInvocation({ requesterId: "agent-1" }),
      testFlight({ requesterId: "agent-1" }),
      "Maintenance complete.",
    );

    expect(runtime.collaborationRecord("work-1")).toEqual(expect.objectContaining({
      state: "done",
      acceptanceState: "none",
      completedAt: 200,
    }));
  });

  test("ends failed work without assigning a blocker to the requester", async () => {
    const { runtime, store, promote } = createStore();
    await store.recordDeliveryWorkItemIfNeeded({
      payload: testPayload(),
      requestId: "deliver-1",
      requesterId: "operator",
      targetAgentId: "agent-1",
      conversationId: "conversation-1",
      createdAt: 100,
    });

    await promote(
      testInvocation(),
      testFlight({ state: "failed", output: undefined, error: "Sandbox stopped." }),
      "Sandbox stopped.",
    );

    expect(runtime.collaborationRecord("work-1")).toEqual(expect.objectContaining({
      state: "cancelled",
      completedAt: 200,
      nextMoveOwnerId: undefined,
      waitingOn: undefined,
      metadata: expect.objectContaining({ lastFlightState: "failed" }),
    }));
  });

  test("failure preserves an independent approval wait", async () => {
    const { runtime, store, promote } = createStore();
    const { record } = await store.recordDeliveryWorkItemIfNeeded({ payload: testPayload(), requestId: "deliver-1",
      requesterId: "operator", targetAgentId: "agent-1", conversationId: "conversation-1", createdAt: 100 });
    if (record?.kind !== "work_item") throw new Error("Missing work item");
    await runtime.upsertCollaboration({ ...record, state: "waiting", nextMoveOwnerId: "operator",
      waitingOn: { kind: "approval", label: "Approve scope" } });
    await promote(testInvocation(), testFlight({ state: "failed", output: undefined }), undefined);
    expect(runtime.collaborationRecord("work-1")).toMatchObject({ state: "waiting", waitingOn: { kind: "approval" } });
  });

  test("records cancellation as a terminal work-item transition", async () => {
    const { runtime, store, promote } = createStore();
    await store.recordDeliveryWorkItemIfNeeded({
      payload: testPayload(),
      requestId: "deliver-1",
      requesterId: "operator",
      targetAgentId: "agent-1",
      conversationId: "conversation-1",
      createdAt: 100,
    });

    await promote(
      testInvocation(),
      testFlight({ state: "cancelled" }),
      "Cancelled by operator.",
    );

    expect(runtime.collaborationRecord("work-1")).toEqual(expect.objectContaining({
      state: "cancelled",
      completedAt: 200,
      waitingOn: undefined,
    }));
  });
});


test.each(FAILED_RUN_CAUSES)("failed work projects cause %s, the flight and the recovery policy", async cause => {
  const { runtime, store, promote } = createStore();
  await store.recordDeliveryWorkItemIfNeeded({ payload: testPayload(), requestId: "deliver-1", requesterId: "operator",
    targetAgentId: "agent-1", conversationId: "conversation-1", createdAt: 100 });
  await promote(testInvocation(), testFlight({ state: "failed", output: undefined, metadata: { failureCause: cause } }), undefined);
  expect(runtime.collaborationRecord("work-1")).toMatchObject({ state: "cancelled", metadata: { failedRun: {
    kind: "failed_run", cause, flightId: "flight-1", retryable: failedRunRetryable(cause), label: expect.stringContaining(cause),
  } } });
});
