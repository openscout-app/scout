import { contractedWork } from "./test-helpers/contracted-work.js";
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FAILED_RUN_CAUSES, buildScoutReturnAddress, type AgentDefinition, type AgentEndpoint, type ConversationDefinition,
  type FlightRecord, type InvocationRequest, type ScoutDeliverRequest, type ScoutDeliverResponse, type WorkItemRecord } from "@openscout/protocol";
import { BrokerDeliveryAcceptanceService } from "./broker-delivery-acceptance-service.js";
import { TestWriter } from "./test-helpers/spine-fixture.js";
import { prepareCompletionAdmission } from "./broker-explicit-completion.js";
import { SpineFixture } from "./test-helpers/spine-fixture.js";
import { projectWorkFlight } from "./broker-failed-work.js";
import { BrokerRequestReceipts, RetryablePreEffectFailure } from "./broker-request-receipts.js";
import { BrokerWorkRetryService } from "./broker-work-retry.js";

const paths: string[] = [];
afterEach(() => { for (const path of paths.splice(0)) rmSync(path, { recursive: true, force: true }); });

async function fixture(cause: string | null = "harness_start", planMember = false) {
  const directory = mkdtempSync(join(tmpdir(), "work-retry-test-")); paths.push(directory);
  const path = join(directory, "journal.ndjson");
  let journal = new SpineFixture(path);
  const original: InvocationRequest = { origin: { source: "unknown" }, id: "original-ask", ...(planMember ? { metadata: { workPlanRunId: "run-team" } } : {}), requesterId: "operator", requesterNodeId: "node-1",
    targetAgentId: "agent-1", task: "Review this exact change", action: "consult", collaborationRecordId: "work-1",
    ensureAwake: true, stream: false, createdAt: 10,
    execution: { harness: "codex", model: "test-model", session: "existing", targetSessionId: "broken-session", reasoningEffort: "high" } };
  let failed: FlightRecord = { id: "failed-flight", invocationId: original.id, targetAgentId: "agent-1", requesterId: "operator",
    startedAt: 10, completedAt: 20, state: "failed", error: "Deliberately unrelated error prose", ...(cause === null ? {} : { metadata: { failureCause: cause } }) };
  const work: WorkItemRecord = projectWorkFlight({ id: "work-1", kind: "work_item", state: "working", acceptanceState: "none",
    title: "Change", ownerId: "agent-1", createdById: "operator", requestedById: "operator", nextMoveOwnerId: "agent-1", createdAt: 10, updatedAt: 10 }, failed, 20);
  await journal.appendEntries([{ kind: "agent.upsert", agent: { id: "agent-1", kind: "agent", displayName: "Worker" } as AgentDefinition },
    { kind: "invocation.record", invocation: original }, { kind: "flight.record", flight: failed }, { kind: "collaboration.record", record: work }]);
  const calls: ScoutDeliverRequest[] = [];
  let hideExecutions = false;
  let fail: "none" | "before" | "after" | "refuse" = "none";
  const durableStore = new TestWriter({ journal: { appendEntries: entries => journal.appendEntries(entries) },
    projection: { applyEntries: async () => [] }, threadEvents: { publish() {} } });
  function wire() {
    return new BrokerWorkRetryService({ nodeId: "node-1", snapshot: () => hideExecutions ? { ...journal.snapshot(), invocations: {}, flights: {} } : journal.snapshot(), record: id => journal.getCollaborationRecord(id), durableMessage: id => journal.getMessage(id), durableStore,
      apply: async () => {}, appendEvent: async () => {},
      accept: async request => {
        calls.push(request);
        if (fail === "refuse") return { kind: "question", accepted: false } as ScoutDeliverResponse;
        if (fail === "before") throw new Error("uncertain before acceptance");
        const invocation: InvocationRequest = { ...original, id: `inv-${request.requestId}`, requestId: request.requestId,
          createdAt: request.createdAt!, execution: request.execution, metadata: request.invocationMetadata };
        const flight: FlightRecord = { id: `flight-${request.requestId}`, invocationId: invocation.id, targetAgentId: "agent-1", requesterId: "operator", state: "queued", startedAt: invocation.createdAt };
        await journal.appendEntries([{ kind: "invocation.record", invocation }, { kind: "flight.record", flight }]);
        if (fail === "after") throw new Error("uncertain after acceptance");
        return { kind: "delivery", accepted: true, flight } as ScoutDeliverResponse;
      },
    });
  }
  let service = wire();
  return { calls, original, failed, hideExecutions: () => { hideExecutions = true; }, journal: () => journal, service: () => service, setFailure: (value: typeof fail) => { fail = value; },
    async reopen() { await durableStore.flushProjectedEntries(); await journal.close(); journal = new SpineFixture(path); service = wire(); },
    async edit(patch: Partial<WorkItemRecord>) { await journal.appendEntries({ kind: "collaboration.record", record: { ...journal.getCollaborationRecord("work-1"), ...patch } as WorkItemRecord }); },
    async sessionOnly(harness = "codex") {
      await journal.appendEntries([
        { kind: "agent.delete", agentId: "agent-1" },
        { kind: "agent.endpoint.upsert", endpoint: { id: "session-endpoint", agentId: "agent-1", nodeId: "node-1", harness: harness as "codex",
          transport: "tmux", state: "offline", sessionId: "broken-session", cwd: "/fixture/project" } },
      ]);
    },
    async failRetry() {
      const snapshot = journal.snapshot();
      const retry = Object.values(snapshot.flights).find(item => item.id !== failed.id)!;
      failed = { ...retry, state: "failed", completedAt: Date.now(), metadata: { failureCause: "harness_start" } };
      const record = projectWorkFlight(journal.getCollaborationRecord("work-1") as WorkItemRecord, failed, Date.now());
      await journal.appendEntries([{ kind: "flight.record", flight: failed }, { kind: "collaboration.record", record }]);
    },
    async close() { await durableStore.flushProjectedEntries(); await journal.close(); },
  };
}

test("a failed plan member needs handoff instead of an unlinked retry", async () => {
  const f = await fixture("harness_start", true);
  try {
    await expect(f.service().retry({ workId: "work-1", attempt: 1 })).rejects.toThrow("Hand off this member");
    expect(f.calls).toHaveLength(0);
  } finally { await f.close(); }
});

test("contracted retry keeps the writer and original evidence or refuses before dispatch", async () => {
  const f = await fixture();
  try {
    const { runContract, metadata } = contractedWork();
    runContract.writer.ownerId = "agent-1";
    runContract.budgets.deadlineAt = Date.now() + 60_000;
    const current = f.journal().getCollaborationRecord("work-1")!;
    await f.edit({ runContract, metadata: { ...current.metadata, ...metadata } });
    const input = { workId: "work-1", attempt: 1 };
    const receipt = await f.service().retry(input);
    await f.failRetry();
    await f.sessionOnly();
    expect(await f.service().retry(input)).toEqual(receipt);
    await expect(f.service().retry({ ...input, attempt: 2 })).rejects.toThrow("contracted writer");
    expect(f.calls).toHaveLength(1);
    expect(f.journal().getCollaborationRecord("work-1")).toMatchObject({ runContract, metadata });
  } finally { await f.close(); }
});

test("concurrent and repeated retry calls produce one fresh ask and one receipt after reopen", async () => {
  const f = await fixture();
  try {
    expect(f.calls).toHaveLength(0);
    const input = { workId: "work-1", attempt: 1 };
    const [a, b] = await Promise.all([f.service().retry(input), f.service().retry(input)]);
    expect(a).toEqual(b); expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toMatchObject({ body: f.original.task, target: { kind: "agent_id", agentId: "agent-1" },
      collaborationRecordId: "work-1", execution: { session: "new", harness: "codex", model: "test-model", reasoningEffort: "high" } });
    expect(f.calls[0]!.execution?.targetSessionId).toBeUndefined();
    expect(f.journal().getCollaborationRecord("work-1")).toMatchObject({ state: "working" });
    expect(f.journal().getCollaborationRecord("work-1")?.metadata?.failedRunRetry).not.toHaveProperty("request");
    await f.reopen();
    expect(await f.service().retry(input)).toEqual(a); expect(f.calls).toHaveLength(1);
    expect(f.journal().listCollaborationEvents({ recordId: "work-1" })).toHaveLength(1);
  } finally { await f.close(); }
});

test.each(["before", "after"] as const)("retry recovers an uncertain %s acceptance receipt without changing the command", async failure => {
  const f = await fixture();
  try {
    f.setFailure(failure);
    await expect(f.service().retry({ workId: "work-1", attempt: 1 })).rejects.toThrow("uncertain");
    const originalCommand = f.calls[0];
    await f.reopen(); f.setFailure("none");
    await f.service().retry({ workId: "work-1", attempt: 1 });
    expect(f.calls).toHaveLength(failure === "before" ? 2 : 1);
    expect(f.calls.at(-1)).toEqual(originalCommand);
    expect(Object.keys(f.journal().snapshot().invocations)).toHaveLength(2);
    expect(f.journal().getCollaborationRecord("work-1")).toMatchObject({ state: "working" });
  } finally { await f.close(); }
});

test("a second attempt is distinct and an older attempt still returns its receipt", async () => {
  const f = await fixture();
  try {
    const a = await f.service().retry({ workId: "work-1", attempt: 1 });
    await f.failRetry();
    const b = await f.service().retry({ workId: "work-1", attempt: 2 });
    expect(a.requestId).not.toBe(b.requestId); expect(a.invocationId).not.toBe(b.invocationId);
    expect(await f.service().retry({ workId: "work-1", attempt: 1 })).toEqual(a);
    expect(f.calls).toHaveLength(2);
  } finally { await f.close(); }
});

test.each([...FAILED_RUN_CAUSES, null])("an explicit retry is accepted for cause %s; retryable is only a hint", async cause => {
  const f = await fixture(cause);
  try {
    const waiting = f.journal().getCollaborationRecord("work-1") as WorkItemRecord;
    expect(waiting.metadata?.failedRun).toMatchObject({ kind: "failed_run", cause: cause ?? "unknown",
      retryable: cause === "endpoint_lost" || cause === "harness_start" });
    const receipt = await f.service().retry({ workId: "work-1" });
    expect(receipt).toMatchObject({ workId: "work-1", attempt: 1 });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]).toMatchObject({ body: f.original.task, execution: { session: "new" } });
  } finally { await f.close(); }
});

test("an omitted attempt defaults to the next one and a repeat recovers the receipt", async () => {
  const f = await fixture("harness_error");
  try {
    const a = await f.service().retry({ workId: "work-1" });
    expect(a.attempt).toBe(1);
    expect(await f.service().retry({ workId: "work-1", attempt: 1 })).toEqual(a);
    await f.failRetry();
    const b = await f.service().retry({ workId: "work-1" });
    expect(b.attempt).toBe(2); expect(b.requestId).not.toBe(a.requestId);
    expect(await f.service().retry({ workId: "work-1", attempt: 2 })).toEqual(b);
    expect(f.calls).toHaveLength(2);
    await expect(f.service().retry({ workId: "work-1", attempt: 4 })).rejects.toThrow("not waiting on its newest failed run");
  } finally { await f.close(); }
});

test("an omitted attempt repeats the pending attempt after an uncertain receipt", async () => {
  const f = await fixture();
  try {
    f.setFailure("before");
    await expect(f.service().retry({ workId: "work-1" })).rejects.toThrow("uncertain");
    f.setFailure("none");
    const receipt = await f.service().retry({ workId: "work-1" });
    expect(receipt.attempt).toBe(1);
    expect(f.calls).toHaveLength(2); expect(f.calls[1]).toEqual(f.calls[0]);
  } finally { await f.close(); }
});

test("an omitted attempt moves past a refused attempt", async () => {
  const f = await fixture();
  try {
    f.setFailure("refuse");
    await expect(f.service().retry({ workId: "work-1" })).rejects.toThrow("use attempt 2");
    f.setFailure("none");
    expect((await f.service().retry({ workId: "work-1" })).attempt).toBe(2);
  } finally { await f.close(); }
});

test("the stored receipt replaces the reserved copy of the ask body and attachments", async () => {
  const f = await fixture();
  try {
    f.setFailure("after");
    await expect(f.service().retry({ workId: "work-1", attempt: 1 })).rejects.toThrow("uncertain");
    const reserved = f.journal().getCollaborationRecord("work-1")?.metadata?.failedRunRetry as Record<string, unknown>;
    expect(reserved).toMatchObject({ attempt: 1, sourceFlightId: "failed-flight", request: { body: f.original.task } });
    f.setFailure("none"); await f.reopen();
    const receipt = await f.service().retry({ workId: "work-1", attempt: 1 });
    const metadata = f.journal().getCollaborationRecord("work-1")?.metadata ?? {};
    expect(metadata.failedRunRetry).toEqual({ attempt: 1, sourceFlightId: "failed-flight" });
    expect(JSON.stringify(metadata)).not.toContain(f.original.task);
    expect((metadata.workRetryReceipts as Record<string, unknown>)[1]).toEqual(receipt);
    await f.reopen();
    expect(await f.service().retry({ workId: "work-1", attempt: 1 })).toEqual(receipt);
    expect(f.calls).toHaveLength(1);
  } finally { await f.close(); }
});

test("Done, Drop, ordinary waiting and active work cannot start a retry", async () => {
  const f = await fixture();
  try {
    for (const patch of [{ state: "done" }, { state: "cancelled", metadata: {} }, { state: "working" },
      { state: "waiting", waitingOn: { kind: "condition", label: "CI" } }] as Partial<WorkItemRecord>[]) {
      await f.edit(patch);
      await expect(f.service().retry({ workId: "work-1", attempt: 1 })).rejects.toThrow("not waiting on its newest failed run");
    }
    expect(f.calls).toHaveLength(0);
  } finally { await f.close(); }
});

test("skipping attempts and invalid attempts fail immediately", async () => {
  const f = await fixture();
  try {
    await expect(f.service().retry({ workId: "work-1", attempt: 2 })).rejects.toThrow("Next retry attempt is 1");
    expect(() => f.service().retry({ workId: "work-1", attempt: 0 })).toThrow("positive integer");
    expect(() => f.service().retry({ workId: " " })).toThrow("requires workId");
  } finally { await f.close(); }
});


test("the work retains accepted receipts after execution history leaves the hot snapshot", async () => {
  const f = await fixture();
  try {
    const input = { workId: "work-1", attempt: 1 };
    const receipt = await f.service().retry(input);
    await f.edit({ state: "done" }); await f.reopen(); f.hideExecutions();
    expect(await f.service().retry(input)).toEqual(receipt);
    expect(f.calls).toHaveLength(1);
    expect(f.journal().getCollaborationRecord("work-1")?.state).toBe("done");
  } finally { await f.close(); }
});


test("a session-only target retries its verified project and harness, not the broken session", async () => {
  const f = await fixture();
  try {
    await f.sessionOnly();
    await f.service().retry({ workId: "work-1", attempt: 1 });
    expect(f.calls[0]).toMatchObject({ target: { kind: "project_path", projectPath: "/fixture/project" }, execution: { harness: "codex", session: "new" } });
    expect(f.calls[0]?.execution?.targetSessionId).toBeUndefined();
  } finally { await f.close(); }
});

test("a mismatched session-only target refuses before dispatch instead of guessing another session", async () => {
  const f = await fixture();
  try {
    await f.sessionOnly("claude");
    await expect(f.service().retry({ workId: "work-1", attempt: 1 })).rejects.toThrow("--project and --harness");
    expect(f.calls).toHaveLength(0);
  } finally { await f.close(); }
});


test("a known admission refusal stays idempotent but allows a new attempt after target repair", async () => {
  const f = await fixture();
  try {
    f.setFailure("refuse");
    await expect(f.service().retry({ workId: "work-1", attempt: 1 })).rejects.toThrow("refused before execution");
    f.setFailure("none"); await f.reopen();
    await expect(f.service().retry({ workId: "work-1", attempt: 1 })).rejects.toThrow("use attempt 2");
    expect(f.calls).toHaveLength(1);
    await f.service().retry({ workId: "work-1", attempt: 2 });
    expect(f.calls).toHaveLength(2);
  } finally { await f.close(); }
});

async function cardlessAcceptanceFixture() {
  const directory = mkdtempSync(join(tmpdir(), "work-retry-acceptance-")); paths.push(directory);
  const journalPath = join(directory, "journal.ndjson");
  const receipts = new BrokerRequestReceipts(join(directory, "receipts"));
  let journal = new SpineFixture(journalPath);
  const durableStore = new TestWriter({ journal: { appendEntries: entries => journal.appendEntries(entries) },
    projection: { applyEntries: async () => [] }, threadEvents: { publish() {} } });
  const dispatched: InvocationRequest[] = [];
  const createdSessions: Array<{ projectPath: string; host?: string; execution?: InvocationRequest["execution"] }> = [];
  let sessionCount = 0;
  let idCount = 0;
  let failNextProvision: Error | null = null;

  function wire() {
    const acceptance = new BrokerDeliveryAcceptanceService({
      nodeId: "node-1",
      operatorActorId: "operator",
      requestReceipts: receipts,
      runtimeSnapshot: () => journal.snapshot(),
      createId: prefix => `${prefix}-${++idCount}`,
      syncRegisteredLocalAgentsIfChanged: async () => {},
      metadataStringValue: (metadata, key) => typeof metadata?.[key] === "string" && metadata[key].trim() ? metadata[key].trim() : null,
      messageRefCandidateForRouteTarget: () => null,
      resolveBrokerMessageRef: () => null,
      ensureBrokerActorForDelivery: async () => {},
      ensureBrokerDeliveryConversation: async ({ requesterId, targetAgentId }) => {
        const id = `dm.${requesterId}.${targetAgentId}`;
        const existing = journal.snapshot().conversations[id];
        if (existing) return existing;
        const conversation: ConversationDefinition = {
          id, kind: "direct", title: targetAgentId ?? "DM", visibility: "workspace", shareMode: "local",
          authorityNodeId: "node-1", participantIds: [requesterId, ...(targetAgentId ? [targetAgentId] : [])], metadata: {},
        };
        await journal.appendEntries({ kind: "conversation.upsert", conversation });
        return conversation;
      },
      brokerRouteKind: conversation => conversation.kind === "direct" ? "dm" : "channel",
      messageVisibilityForConversation: conversation => conversation?.visibility ?? "workspace",
      brokerActorDisplayName: (_snapshot, actorId) => actorId,
      brokerTargetLabel: agent => agent.handle ?? agent.id,
      homeEndpointForAgent: (snapshot, agentId) => Object.values(snapshot.endpoints).find(item => item.agentId === agentId) ?? null,
      titleCaseName: value => value,
      buildBrokerReturnAddressForActor: (_snapshot, actorId, options) => buildScoutReturnAddress({
        actorId, handle: actorId, conversationId: options?.conversationId, replyToMessageId: options?.replyToMessageId, sessionId: options?.sessionId,
      }),
      isOperatorDeliveryTarget: () => false,
      isLocalScoutProductTarget: () => false,
      onlineConversationNotifyTargets: () => [],
      resolveBrokerDeliveryTargetWithImplicitProjectAgent: async input => {
        const sessionId = input.target?.kind === "session_id" ? input.target.sessionId : input.targetSessionId;
        const endpoint = sessionId ? Object.values(journal.snapshot().endpoints).find(item => item.sessionId === sessionId) : undefined;
        if (!endpoint) return { kind: "unknown", label: sessionId ?? "target", detail: "unknown" };
        return { kind: "resolved_session", session: { sessionId: endpoint.sessionId!, actorId: endpoint.agentId, endpoint, label: endpoint.agentId, nodeId: endpoint.nodeId } };
      },
      createCardlessProjectSession: async input => {
        createdSessions.push({ projectPath: input.projectPath, host: input.host, execution: input.execution });
        if (failNextProvision) { const error = failNextProvision; failNextProvision = null; throw error; }
        const index = ++sessionCount;
        const sessionId = `session-cardless-${index}`;
        const actorId = `cardless-actor-${index}`;
        const harness = input.execution?.harness ?? "claude";
        const endpoint: AgentEndpoint = {
          id: `endpoint-cardless-${index}`, agentId: actorId, nodeId: "node-1", harness,
          transport: harness === "claude" ? "tmux" : "codex_app_server", state: "idle",
          sessionId, cwd: input.projectPath, projectRoot: input.projectPath, metadata: { cardless: true },
        };
        await journal.appendEntries({ kind: "agent.endpoint.upsert", endpoint });
        return { kind: "resolved_session", session: { sessionId, actorId, endpoint, label: `board-${index}`, nodeId: "node-1" } };
      },
      recordScoutDispatch: async envelope => ({ record: { id: `dispatch-${++idCount}`, ...envelope } }),
      describeUnavailableDeliveryTarget: () => null,
      buildUnavailableDispatchEnvelope: () => { throw new Error("unexpected unavailable envelope"); },
      recordDeliveryWorkItemIfNeeded: async ({ payload, requesterId, targetAgentId, createdAt }) => {
        if (payload.collaborationRecordId) {
          const existing = journal.getCollaborationRecord(payload.collaborationRecordId);
          return { record: existing?.kind === "work_item" ? existing : undefined, collaborationRecordId: payload.collaborationRecordId };
        }
        const record: WorkItemRecord = {
          id: "work-1", kind: "work_item", state: "working", acceptanceState: "none",
          title: payload.workItem?.title ?? payload.body, ownerId: targetAgentId,
          createdById: requesterId, requestedById: requesterId, nextMoveOwnerId: targetAgentId,
          createdAt, updatedAt: createdAt,
        };
        await journal.appendEntries({ kind: "collaboration.record", record });
        return { record, collaborationRecordId: record.id };
      },
      deliveryWorkItemResolutionForTell: () => ({}),
      postConversationMessage: async message => { await journal.appendEntries({ kind: "message.record", message }); },
      acceptInvocation: async (invocation, message) => {
        let flight: FlightRecord = {
          id: `flight-${++idCount}`, invocationId: invocation.id, requesterId: invocation.requesterId,
          targetAgentId: invocation.targetAgentId, state: "queued", startedAt: invocation.createdAt,
        };
        const admitted = prepareCompletionAdmission(invocation, flight, journal.snapshot(), "node-1");
        flight = admitted.flight;
        await journal.appendEntries([
          ...(message ? [{ kind: "message.record" as const, message }] : []),
          { kind: "invocation.record", invocation },
          { kind: "flight.record", flight },
        ]);
        return flight;
      },
      dispatchAcceptedInvocation: async invocation => { dispatched.push(invocation); },
      queueOperatorDeliveryIssue: () => {},
      queueOperatorSignal: () => {},
    });
    const retry = new BrokerWorkRetryService({
      nodeId: "node-1", snapshot: () => journal.snapshot(), record: id => journal.getCollaborationRecord(id), durableMessage: id => journal.getMessage(id), durableStore,
      apply: async () => {}, appendEvent: async () => {},
      accept: request => acceptance.accept(request),
    });
    return { acceptance, retry };
  }

  let services = wire();
  return {
    createdSessions, dispatched,
    journal: () => journal,
    acceptance: () => services.acceptance,
    retry: () => services.retry,
    setFailNextProvision: (error: Error | null) => { failNextProvision = error; },
    async failFlight(flightId: string, cause = "harness_start") {
      const flight = journal.snapshot().flights[flightId]!;
      const failed: FlightRecord = { ...flight, state: "failed", completedAt: Date.now(), metadata: { ...flight.metadata, failureCause: cause } };
      const work = projectWorkFlight(journal.getCollaborationRecord("work-1") as WorkItemRecord, failed, Date.now());
      await journal.appendEntries([{ kind: "flight.record", flight: failed }, { kind: "collaboration.record", record: work }]);
    },
    async reopen() {
      await durableStore.flushProjectedEntries();
      await journal.close();
      journal = new SpineFixture(journalPath);

      services = wire();
    },
    async close() { await durableStore.flushProjectedEntries(); await journal.close(); },
  };
}

test("retrying a failed auto-explicit local Claude cardless task creates and pins a fresh endpoint with explicit completion preserved", async () => {
  const f = await cardlessAcceptanceFixture();
  try {
    const initial = await f.acceptance().accept({
      requestId: "initial-claude-ask", intent: "consult", body: "Build the deck",
      target: { kind: "project_path", projectPath: "/fixture/board" },
      caller: { actorId: "operator", nodeId: "node-1" }, task: { version: 1 },
      execution: { harness: "claude", model: "claude-opus-4-6", reasoningEffort: "high", session: "new" },
    });
    expect(initial.kind).toBe("delivery");
    if (initial.kind !== "delivery" || !initial.flight) throw new Error("expected initial flight");
    const firstInvocation = f.journal().snapshot().invocations[initial.flight.invocationId]!;
    expect(firstInvocation.metadata).toMatchObject({
      completion: { mode: "explicit" }, completionLocalNodeId: "node-1", completionEndpointId: "endpoint-cardless-1",
    });

    await f.failFlight(initial.flight.id);
    const attempt1 = await f.retry().retry({ workId: "work-1" });
    expect(attempt1).toMatchObject({ workId: "work-1", attempt: 1 });
    expect(f.createdSessions[1]).toEqual({
      projectPath: "/fixture/board", host: "node-1",
      execution: { harness: "claude", model: "claude-opus-4-6", reasoningEffort: "high", session: "new" },
    });
    const retryInvocation = f.journal().snapshot().invocations[attempt1.invocationId]!;
    const retryFlight = f.journal().snapshot().flights[attempt1.flightId]!;
    expect(retryInvocation).toMatchObject({
      targetAgentId: "cardless-actor-2", targetNodeId: "node-1",
      execution: { harness: "claude", model: "claude-opus-4-6", reasoningEffort: "high", session: "existing", targetSessionId: "session-cardless-2" },
      metadata: {
        completion: { mode: "explicit" }, completionLocalNodeId: "node-1", completionEndpointId: "endpoint-cardless-2",
        workRetryAttempt: 1, workRetrySourceFlightId: initial.flight.id, taskVersion: 1, taskHomeNodeId: "node-1",
      },
    });
    expect(retryFlight.metadata?.completion).toEqual({ version: 1, revision: 0, obligations: [] });
    expect(f.dispatched.at(-1)?.metadata?.completionFlightId).toBe(retryFlight.id);
    expect(f.journal().getCollaborationRecord("work-1")).toMatchObject({ state: "working" });

    // A second failure and retry after reopen keeps both explicit completion and execution preferences.
    await f.failFlight(retryFlight.id, "endpoint_lost");
    await f.reopen();
    const attempt2 = await f.retry().retry({ workId: "work-1" });
    expect(attempt2).toMatchObject({ workId: "work-1", attempt: 2 });
    const secondInvocation = f.journal().snapshot().invocations[attempt2.invocationId]!;
    const secondFlight = f.journal().snapshot().flights[attempt2.flightId]!;
    expect(secondInvocation).toMatchObject({
      targetAgentId: "cardless-actor-3", targetNodeId: "node-1",
      execution: { harness: "claude", model: "claude-opus-4-6", reasoningEffort: "high", session: "existing", targetSessionId: "session-cardless-3" },
      metadata: { completion: { mode: "explicit" }, completionLocalNodeId: "node-1", completionEndpointId: "endpoint-cardless-3" },
    });
    expect(secondFlight.metadata?.completion).toEqual({ version: 1, revision: 0, obligations: [] });
  } finally { await f.close(); }
});

test("retrying a failed non-Claude cardless task preserves explicit completion instead of downgrading to harness-final", async () => {
  const f = await cardlessAcceptanceFixture();
  try {
    const endpoint: AgentEndpoint = {
      id: "endpoint-existing-codex", agentId: "codex-cardless-actor", nodeId: "node-1", harness: "codex",
      transport: "codex_app_server", state: "idle", sessionId: "session-existing-codex",
      cwd: "/fixture/codex-project", projectRoot: "/fixture/codex-project", metadata: { cardless: true },
    };
    await f.journal().appendEntries({ kind: "agent.endpoint.upsert", endpoint });
    const initial = await f.acceptance().accept({
      requestId: "initial-codex-explicit", intent: "consult", body: "Audit the protocol",
      target: { kind: "session_id", sessionId: "session-existing-codex" },
      caller: { actorId: "operator", nodeId: "node-1" },
      completion: { mode: "explicit" }, workItem: { title: "Audit the protocol" },
    });
    expect(initial.kind).toBe("delivery");
    if (initial.kind !== "delivery" || !initial.flight) throw new Error("expected initial flight");

    await f.failFlight(initial.flight.id);
    const retried = await f.retry().retry({ workId: "work-1" });
    const retryInvocation = f.journal().snapshot().invocations[retried.invocationId]!;
    const retryFlight = f.journal().snapshot().flights[retried.flightId]!;
    expect(retryInvocation).toMatchObject({
      targetAgentId: "cardless-actor-1", targetNodeId: "node-1",
      execution: { harness: "codex", session: "existing", targetSessionId: "session-cardless-1" },
      metadata: { completion: { mode: "explicit" }, completionLocalNodeId: "node-1", completionEndpointId: "endpoint-cardless-1" },
    });
    expect(retryFlight.metadata?.completion).toEqual({ version: 1, revision: 0, obligations: [] });
  } finally { await f.close(); }
});

test("cardless explicit-completion retry recovers cleanly after a pre-effect provisioning failure and reopen", async () => {
  const f = await cardlessAcceptanceFixture();
  try {
    const initial = await f.acceptance().accept({
      requestId: "initial-claude-recoverable", intent: "consult", body: "Check the workspace",
      target: { kind: "project_path", projectPath: "/fixture/board" },
      caller: { actorId: "operator", nodeId: "node-1" }, task: { version: 1 },
      execution: { harness: "claude", session: "new" },
    });
    if (initial.kind !== "delivery" || !initial.flight) throw new Error("expected initial flight");
    await f.failFlight(initial.flight.id);

    f.setFailNextProvision(new RetryablePreEffectFailure("project directory temporarily unavailable"));
    await expect(f.retry().retry({ workId: "work-1" })).rejects.toThrow("temporarily unavailable");

    await f.reopen();
    const receipt = await f.retry().retry({ workId: "work-1" });
    expect(receipt).toMatchObject({ workId: "work-1", attempt: 1 });
    const retryInvocation = f.journal().snapshot().invocations[receipt.invocationId]!;
    expect(retryInvocation.metadata).toMatchObject({
      completion: { mode: "explicit" }, completionLocalNodeId: "node-1", completionEndpointId: "endpoint-cardless-2",
    });
    expect(f.journal().snapshot().flights[receipt.flightId]?.metadata?.completion).toEqual({ version: 1, revision: 0, obligations: [] });
  } finally { await f.close(); }
});
