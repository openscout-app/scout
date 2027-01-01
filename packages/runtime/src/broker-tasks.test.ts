import { TaskClosedError } from "@openscout/protocol";
import { BrokerMeshHttpService } from "./broker-mesh-http-service.js";
import { forwardMeshMessage } from "./mesh-forwarding.js";
import { BrokerTaskService, followupAudience, taskHomeAskPayload, taskMessageId, type BrokerTaskServiceOptions } from "./broker-tasks.js";
import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import { BrokerDeliveryAcceptanceService, validateTaskDelivery } from "./broker-delivery-acceptance-service.js";
import { createBrokerHttpRouter } from "./broker-http-router.js";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { flightCompletion, recordFlightSessionDispatch, type FlightRecord, type InvocationRequest, type MessageRecord } from "@openscout/protocol";
import { runtimeSessionHandleForEndpoint } from "./runtime-session-handle.js";
import { createInMemoryControlRuntime } from "./broker.js";
import { SpineFixture, type BrokerJournalEntry } from "./test-helpers/spine-fixture.js";
import { BrokerDurableRecordStore } from "./broker-durable-record-store.js";
import { BrokerFlightLifecycleService } from "./broker-flight-lifecycle-service.js";
import { BrokerMessageService } from "./broker-message-service.js";
import { isFinalReplyForInvocation } from "./broker-conversation-helpers.js";
import { BrokerPermissionService } from "./broker-permission-service.js";
import { applyInvocationStatusPatch } from "./broker-local-invocation-helpers.js";
import { permissionWaitPatch } from "./broker-blocked-reply.js";
import type { QuestionRecord } from "@openscout/protocol";

const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map(path => rm(path, { recursive: true, force: true }))); });
function invocation(id = "parent", metadata: Record<string, unknown> = {}): InvocationRequest {
  return { id, requestId: id, requesterId: "operator", requesterNodeId: "node", targetNodeId: "node", targetAgentId: "worker",
    action: "consult", task: id, conversationId: "conversation", messageId: `ask-${id}`, createdAt: 1, ensureAwake: false, stream: false,
    metadata: { completion: { mode: "explicit" }, completionLocalNodeId: "node", completionEndpointId: "endpoint-worker", ...metadata } };
}
function flight(request: InvocationRequest, id = `flight-${request.id}`): FlightRecord {
  return { id, invocationId: request.id, requesterId: request.requesterId, targetAgentId: request.targetAgentId, state: "running", startedAt: 2 };
}
function reply(revision = 0, kind: "progress" | "final" = "final", id = `reply-${kind}-${revision}`): MessageRecord {
  return { id, requestId: id, actorId: "worker", originNodeId: "node", conversationId: "conversation", replyToMessageId: "ask-parent",
    class: "agent", body: "result", policy: "durable", visibility: "private", createdAt: 3,
    metadata: { clientMessageId: id, completionReply: { kind, invocationId: "parent", flightId: "flight-parent", revision } } };
}
async function fixture(options: { nodeId?: string; authorize?: (invocation: InvocationRequest, message: MessageRecord) => boolean; mesh?: any } = {}) {
  const nodeId = options.nodeId ?? "node";
  const directory = await mkdtemp(join(tmpdir(), "scout-explicit-completion-")); dirs.push(directory);
  const path = join(directory, "journal.jsonl");
  let journal = new SpineFixture(path);
  let runtime = createInMemoryControlRuntime({}, { localNodeId: nodeId });
  let serial = Promise.resolve(), failApplyParent = false;
  const runWrite = <T>(work: () => Promise<T>): Promise<T> => { const result = serial.then(work); serial = result.then(() => {}, () => {}); return result; };
  const frames: BrokerJournalEntry[][] = [];
  const commitEntries = async (entries: BrokerJournalEntry | BrokerJournalEntry[], apply: (entries: BrokerJournalEntry[]) => Promise<void>) => {
    const list = Array.isArray(entries) ? entries : [entries]; await journal.appendEntries(list); frames.push(list); await apply(list); return list;
  };
  const durableStore = { runWrite, commitEntries, applyProjectedEntries: async () => {} };
  let records: BrokerDurableRecordStore, lifecycle: BrokerFlightLifecycleService, messages: BrokerMessageService;
  function configure() {
    records = new BrokerDurableRecordStore({ localNodeId: nodeId, authorizeReplyCompletion: options.authorize, runtime: {
      peek: () => runtime.peek(), planInvocation: request => runtime.planInvocation(request),
      commitInvocation: (request, result) => runtime.commitInvocation(request, result),
      upsertFlight: async (value, options) => { if (failApplyParent && value.id === "flight-parent") { failApplyParent = false; throw new Error("runtime apply failed"); } await runtime.upsertFlight(value, options); },
      flightForInvocation: id => runtime.flightForInvocation(id),
      planMessage: (message, options) => runtime.planMessage(message, options), commitMessage: (message, deliveries) => runtime.commitMessage(message, deliveries),
      collaborationRecord: id => runtime.collaborationRecord(id),
    } as any, durableStore, knownInvocations: new Map(), completionCurrentFlight: id => journal.getCurrentFlightForInvocation(id), completionFlight: id => journal.getFlight(id), completionInvocation: id => journal.getInvocation(id) });
    lifecycle = new BrokerFlightLifecycleService({ runtime, journal, durableStore, invocationFor: id => journal.getInvocation(id),
      updateDeliveryStatus: async () => {}, updateDeliveryStatusIf: async () => false, promoteInvocationFlightToWork: async () => {},
      maybeForwardFlightToAuthority: async () => {}, isInvocationActive: () => false });
    messages = new BrokerMessageService({ nodeId, authorizeReplyCompletion: options.authorize, systemActorId: "system", runtime, createId: prefix => prefix,
      mesh: options.mesh ?? { authorityNodeForConversation: () => null, forwardConversationMessageToAuthority: async () => { throw new Error("unexpected mesh"); }, forwardPeerBrokerDeliveries: async () => ({}) as any },
      recordMessage: (message, options) => records.recordMessage(message, options), applyProjectedEntries: async () => {}, reconcileStaleLocalDeliveries: async () => {},
      completionFlight: id => journal.getFlight(id), completionCurrentFlight: id => journal.getCurrentFlightForInvocation(id), persistFlight: lifecycle.recordFlight, persistAcceptedReply: async () => {}, activeLocalEndpointForAgent: () => undefined });
  }
  configure();
  for (const agentId of ["worker", "helper"]) {
    const endpoint = { id: `endpoint-${agentId}`, agentId, nodeId: "node", harness: "codex" as const, transport: "tmux" as const, state: "idle" as const, sessionId: "session" };
    await runtime.upsertEndpoint(endpoint); await journal.appendEntries({ kind: "agent.endpoint.upsert", endpoint });
  }
  await runtime.upsertConversation({ id: "conversation", title: "Work", kind: "direct", participantIds: ["operator", "worker"], authorityNodeId: "node", visibility: "private", shareMode: "private" } as any);
  await journal.appendEntries({ kind: "conversation.upsert", conversation: { id: "conversation", title: "Work", kind: "direct", participantIds: ["operator", "worker"], authorityNodeId: "node", visibility: "private", shareMode: "private" } as any });
  async function accept(request = invocation()) { return records.recordInvocation(request, { flight: flight(request) }); }
  async function child(id = "child", kind: "joined" | "continuation" = "joined") {
    const request = { ...invocation(id, { completion: undefined, completionRelation: { parentFlightId: "flight-parent", kind } }), requesterId: "worker", targetAgentId: "helper", metadata: { completion: undefined, completionLocalNodeId: "node", completionEndpointId: "endpoint-helper", completionRelation: { parentFlightId: "flight-parent", kind } } };
    return accept(request);
  }
  return { accept, child, frames, runWrite, get runtime() { return runtime; }, get records() { return records; }, get lifecycle() { return lifecycle; }, get messages() { return messages; }, get journal() { return journal; },
    failParentApply() { failApplyParent = true; },
    async reopen() { journal = new SpineFixture(path); runtime = createInMemoryControlRuntime(journal.snapshot(), { localNodeId: nodeId }); configure(); },
  };
}

async function taskFixture(state: FlightRecord["state"] = "running", extra: Record<string, unknown> = {}, beforePost?: () => Promise<void>, requestPatch: Partial<InvocationRequest> = {},
  serviceOptions: (h: Awaited<ReturnType<typeof fixture>>) => Partial<BrokerTaskServiceOptions> = () => ({})) {
  const h = await fixture();
  const request = { ...invocation("parent", { completion: undefined, taskVersion: 1, ...extra }), ...requestPatch };
  await h.accept(request);
  if (state !== "running") await h.lifecycle.recordFlight({ ...h.runtime.flightForInvocation("parent")!, state,
    output: state === "completed" ? "earlier result" : undefined, completedAt: ["completed", "failed", "cancelled"].includes(state) ? 4 : undefined });
  const successors: any[] = [];
  let now = 100, interrupts = 0;
  const tasks = new BrokerTaskService({ nodeId: "node", operatorActorId: "operator", snapshot: () => h.runtime.snapshot(),
    durableMessage: id => h.journal.getMessage(id),
    openOperatorTasks: () => h.journal.openOperatorTasks(),
    invocation: id => h.journal.getInvocation(id), flight: id => h.journal.getFlight(id), currentFlight: id => h.journal.getCurrentFlightForInvocation(id),
    postMessage: async message => { await beforePost?.(); return h.messages.postConversationMessage(message); }, recordFlight: (flight, eligible) => h.lifecycle.recordFlight(flight, eligible),
    accept: async input => { successors.push(input); return { accepted: true } as any; },
    interrupt: async () => { interrupts++; return true; }, now: () => now, ...serviceOptions(h) });
  const ask = (patch: any = {}) => tasks.ask({ requestId: "followup", requesterId: "operator", target: { kind: "binding_ref", ref: "parent" },
    intent: "consult", body: "scope change", task: { version: 1, ref: "parent" }, ...patch });
  const answer = (patch: any = {}) => tasks.reply({ ref: "parent", senderId: "worker", requestId: "answer", body: "result", ...patch });
  return { h, tasks, ask, answer, successors, get interrupts() { return interrupts; }, setNow(value: number) { now = value; } };
}

test.each(["queued", "waking"] as const)("follow-up on %s creates no invocation and returns its own receipt", async state => {
  const { h, ask } = await taskFixture(state);
  await expect(ask({ task: { version: 1, continue: "parent" } })).rejects.toThrow("use --ref parent to add context");
  const before = Object.keys(h.runtime.snapshot().invocations);
  const first = await ask(); expect(first).toMatchObject({ accepted: true, message: { body: "scope change" } });
  await ask(); expect(Object.keys(h.runtime.snapshot().invocations)).toEqual(before);
  expect(Object.values(h.runtime.peek().messages).filter(m => m.body === "scope change")).toHaveLength(1);
  expect(h.runtime.flightForInvocation("parent")?.state).toBe(state);
});
test.each(["completed", "failed", "cancelled"] as const)("%s rejects ref and permits an authorized successor with outcome context", async state => {
  const { ask, successors } = await taskFixture(state);
  await expect(ask()).rejects.toThrow("--continue parent");
  await ask({ task: { version: 1, continue: "parent" } });
  expect(successors).toHaveLength(1); expect(successors[0].body).toContain(`(${state})`);
  expect(successors[0].execution.session).toBe("new");
});
test("unfinished tasks reject continue; unauthorized follow-ups and cancellation fail", async () => {
  const { ask } = await taskFixture();
  await expect(ask({ task: { version: 1, continue: "parent" } })).rejects.toThrow("with --to worker, or use --continue parent after it finishes.");
  await expect(ask({ requesterId: "stranger" })).rejects.toThrow("not authorized");
  await expect(ask({ requesterId: "worker", task: { version: 1, ref: "parent", cancel: true } })).rejects.toThrow("not authorized");
});
test.each(["live", "restart", "cancel"])("unconfirmed tmux dispatch accepts only the original late answer (%s)", async mode => {
  const { h, ask, answer, successors } = await taskFixture();
  const initial = h.runtime.flightForInvocation("parent")!;
  await h.lifecycle.recordFlight({ ...initial, state: "waiting", metadata: { ...initial.metadata,
    dispatchOutcome: { status: "submission_unknown", reason: "dispatch_stalled", method: "tmux", checkedAt: 10 },
  } });
  if (mode === "restart") await h.reopen();
  await h.lifecycle.reconcileStaleWorkingFlights();
  expect(h.journal.getCurrentFlightForInvocation("parent")?.state).toBe("waiting");
  if (mode === "cancel") {
    await ask({ task: { version: 1, ref: "parent", cancel: true } });
    await expect(answer()).rejects.toThrow("task was cancelled");
    return;
  }
  await answer();
  await answer();
  expect(h.journal.getCurrentFlightForInvocation("parent")).toMatchObject({
    id: initial.id, state: "completed", output: "result",
    metadata: { completedByBrokerReply: true, dispatchOutcome: { status: "submitted", reason: "broker_reply" } },
  });
  expect(successors).toHaveLength(0);
  expect(Object.values(h.runtime.peek().messages).filter(m => m.replyToMessageId === "ask-parent")).toHaveLength(1);
});

test("cancel explicitly closes work, reports interruption, and wins against a later final", async () => {
  const f = await taskFixture(); const receipt = await f.ask({ task: { version: 1, ref: "parent", cancel: true } });
  expect(receipt).toMatchObject({ message: { metadata: { workerInterrupted: true } }, flight: { state: "cancelled" } });
  expect(f.interrupts).toBe(1); await expect(f.answer()).rejects.toThrow("task was cancelled");
});
test("progress stays open, failed closes, stable request retries are idempotent", async () => {
  const { h, answer } = await taskFixture();
  await answer({ progress: true, requestId: "progress" }); expect(h.runtime.flightForInvocation("parent")?.state).toBe("running");
  await answer({ failed: true }); expect(h.runtime.flightForInvocation("parent")?.state).toBe("failed");
  await answer({ failed: true });
  await expect(answer({ requestId: "later" })).rejects.toThrow("already failed");
});
test("first final claims the writer before completion; automatic and explicit finals cannot both land", async () => {
  const { h } = await taskFixture();
  const first = { ...reply(), metadata: { ...reply().metadata, completionReply: undefined } };
  await h.records.recordMessage(first);
  await expect(h.messages.postConversationMessage(reply(0, "final", "second"))).rejects.toThrow("already has a final");
  expect(Object.values(h.runtime.peek().messages).filter(m => m.replyToMessageId === "ask-parent")).toHaveLength(1);
});
test("follow-up loses if completion reached the writer first", async () => {
  const { h, answer, ask } = await taskFixture(); await answer();
  await expect(ask()).rejects.toThrow("finished");
});
test("only recipient may answer; FYI handles reject task operations", async () => {
  const { h, tasks, answer } = await taskFixture();
  await expect(answer({ senderId: "operator" })).rejects.toThrow("current recipient");
  await h.records.recordMessage({ ...reply(), id: "msg-fyi", replyToMessageId: undefined, metadata: {}, body: "FYI" });
  await expect(tasks.resolve("msg-fyi")).rejects.toThrow("FYI has no task");
});
test("a lapsed default is told once, with its flight and action; an open window is not", async () => {
  const applied: Array<{ invocation: string; flight: string; action: string }> = [];
  const { h, tasks, setNow } = await taskFixture("running", { humanOwned: true, defaultAction: "staging", operatorAnswerDeadline: 200 }, undefined, {},
    () => ({ onDefaultApplied: (invocation, flight, action) => { applied.push({ invocation: invocation.id, flight: flight.id, action }); } }));
  await tasks.expireOperatorTasks(); expect(applied).toEqual([]);
  setNow(201); await tasks.expireOperatorTasks();
  expect(applied).toEqual([{ invocation: "parent", flight: h.runtime.flightForInvocation("parent")!.id, action: "staging" }]);
  await tasks.expireOperatorTasks(); expect(applied).toHaveLength(1);
});
test("a ledger failure never blocks a lapsed default", async () => {
  const { h, tasks, setNow } = await taskFixture("running", { humanOwned: true, defaultAction: "staging", operatorAnswerDeadline: 200 }, undefined, {},
    () => ({ onDefaultApplied: () => { throw new Error("disk full"); } }));
  setNow(201); await tasks.expireOperatorTasks();
  expect(h.runtime.flightForInvocation("parent")).toMatchObject({ state: "completed", metadata: { operatorOutcome: "proceeded_with_default" } });
});
test("operator default deadlines recover after restart and later answers are marked late", async () => {
  const { h, tasks, answer, setNow } = await taskFixture("running", { humanOwned: true, defaultAction: "staging", operatorAnswerDeadline: 200 });
  await tasks.expireOperatorTasks(); expect(h.runtime.flightForInvocation("parent")?.state).toBe("running");
  await h.reopen(); setNow(201); await tasks.expireOperatorTasks();
  expect(h.runtime.flightForInvocation("parent")).toMatchObject({ state: "completed", metadata: { operatorOutcome: "proceeded_with_default" } });
  await answer(); expect(Object.values(h.runtime.peek().messages).some(m => m.metadata?.late === true)).toBe(true);
  expect(h.runtime.flightForInvocation("parent")?.output).toBe("Proceeded with default: staging");
});
test("blocking operator questions stay open even with legacy deadlines; answers complete normally", async () => {
  const first = await taskFixture("running", { humanOwned: true, operatorAnswerDeadline: 99 });
  await first.tasks.expireOperatorTasks(); expect(first.h.runtime.flightForInvocation("parent")?.state).toBe("running");
  first.setNow(10_000_000); await first.answer();
  expect(first.h.runtime.flightForInvocation("parent")?.state).toBe("completed");
  const second = await taskFixture("running", { humanOwned: true, operatorAnswerDeadline: 200 });
  await second.answer(); expect(second.h.runtime.flightForInvocation("parent")).toMatchObject({ state: "completed", metadata: { operatorOutcome: "answered" } });
});

test("cancel retries preserve interruption receipt after closure and restart", async () => {
  const f = await taskFixture();
  const payload = { task: { version: 1, ref: "parent", cancel: true } };
  const first = await f.ask(payload);
  await f.h.reopen();
  expect(await f.ask(payload)).toMatchObject({ receipt: (first as any).receipt, message: { metadata: { workerInterrupted: true } } });
  expect(f.interrupts).toBe(1);
  expect(await f.tasks.recoverFollowup("operator", "followup")).toMatchObject({ receipt: (first as any).receipt });
});

test("a committed harness result outbox can deliver after completion, but an explicit late final cannot", async () => {
  const { h, answer } = await taskFixture();
  const { createInvocationResultReplyIntent, invocationResultMessageId } = await import("./broker-invocation-result-delivery-service.js");
  const message = { ...reply(), id: invocationResultMessageId("parent"), metadata: { invocationId: "parent", flightId: "flight-parent" } };
  const intent = createInvocationResultReplyIntent("parent", message);
  await h.lifecycle.recordFlight({ ...h.runtime.flightForInvocation("parent")!, state: "completed",
    output: message.body, completedAt: message.createdAt, metadata: { resultReply: intent } });
  await h.messages.postConversationMessage(intent.message);
  await expect(answer()).rejects.toThrow("already completed");
  expect(Object.values(h.runtime.peek().messages).filter(m => m.replyToMessageId === "ask-parent")).toHaveLength(1);
});

test.each(["running", "waiting"] as const)("only human-owned %s tasks accept inbox follow-ups", async state => {
  const worker = await taskFixture(state);
  await expect(worker.ask()).rejects.toThrow("Follow-up not sent");
  const human = await taskFixture(state, { humanOwned: true });
  expect(await human.ask()).toMatchObject({ accepted: true, message: { audience: { notify: ["worker"] } } });
});

test("old remote task homes fail locally with a capability diagnostic before forwarding", async () => {
  const { ask, answer } = await taskFixture("running", { taskHomeNodeId: "old-peer" });
  await expect(ask()).rejects.toThrow("ask-reply/1");
  await expect(answer()).rejects.toThrow("ask-reply/1");
});

describe("a reply to a task whose home is another node", () => {
  /** This node ran the work; "home" recorded the reply and returns its message. */
  async function remote(kind: "final" | "blocked" | "progress", extra: Record<string, unknown> = {}, fail = false) {
    const forwarded: unknown[] = [];
    const message = { ...reply(0, "final", "home-reply"), createdAt: 999_999, metadata: {
      completionReply: { invocationId: "parent", flightId: "home-flight", revision: 0, kind, ...extra } } };
    const f = await taskFixture("running", { taskHomeNodeId: "home" }, undefined, {}, h => ({
      snapshot: () => ({ ...h.runtime.snapshot(), nodes: { home: { id: "home", capabilities: ["ask-reply/1"] } } }) as any,
      forward: async (...args: unknown[]) => {
        forwarded.push(args);
        if (fail) throw new Error("home unreachable");
        return { ok: true, message };
      },
    }));
    return { ...f, forwarded, current: () => f.h.journal.getCurrentFlightForInvocation("parent")! };
  }

  test("a final reply closes the local flight too, so nothing keeps its worker open", async () => {
    const f = await remote("final");
    expect(await f.answer()).toMatchObject({ ok: true });
    expect(f.forwarded).toHaveLength(1);
    expect(f.current()).toMatchObject({ state: "completed", output: "result", completedAt: 100,
      metadata: { completedByBrokerReply: true, replyMessageId: "home-reply" } });
    // The home owns the conversation: no second copy of the reply here.
    expect(Object.values(f.h.runtime.peek().messages).filter(m => m.replyToMessageId === "ask-parent")).toHaveLength(0);
  });

  test("a failed reply fails it, a blocked one leaves it waiting, progress leaves it running", async () => {
    const failed = await remote("final", { outcome: "failed" });
    await failed.answer({ failed: true });
    expect(failed.current().state).toBe("failed");
    const blocked = await remote("blocked", { waitingOn: { kind: "question", summary: "Which one?" } });
    await blocked.answer();
    expect(blocked.current()).toMatchObject({ state: "waiting", metadata: { waitingOn: { kind: "question" } } });
    const progress = await remote("progress");
    await progress.answer({ progress: true });
    expect(progress.current().state).toBe("running");
  });

  test("a reply the home never took leaves the local flight running", async () => {
    const f = await remote("final", {}, true);
    await expect(f.answer()).rejects.toThrow("home unreachable");
    expect(f.current().state).toBe("running");
  });

  test("a late reply corrects a flight the supervisor gave up on", async () => {
    const f = await remote("final");
    await f.h.lifecycle.recordFlight({ ...f.current(), state: "failed", completedAt: 50, metadata: { outcome: "dead", deathCause: "no_progress" } });
    await f.answer();
    expect(f.current()).toMatchObject({ state: "completed", metadata: { correctedFrom: "dead" } });
  });
});

test("cancel by a superseded placeholder's flight id closes only that placeholder", async () => {
  // A peer handoff leaves the local waking placeholder behind and records the
  // authority's flight as current. The placeholder never ran.
  const cancelled: string[] = [];
  const f = await taskFixture("running", {}, undefined, {}, h => ({
    async cancelSupersededFlight(placeholder, summary) {
      cancelled.push(placeholder.id);
      const closed: FlightRecord = { ...placeholder, state: "cancelled", summary, completedAt: 5 };
      await h.runWrite(async () => {
        await h.journal.appendEntries({ kind: "flight.record", flight: closed, preserveCurrent: true });
        await h.runtime.upsertFlight(closed, { preserveCurrent: true });
      });
      return closed;
    },
  }));
  const current = f.h.journal.getCurrentFlightForInvocation("parent")!;
  const placeholder: FlightRecord = { ...current, id: "flight-placeholder", state: "waking",
    metadata: { dispatchOutcome: { status: "not_submitted", checkedAt: 1 } } };
  await f.h.runWrite(async () => {
    await f.h.journal.appendEntries({ kind: "flight.record", flight: placeholder, preserveCurrent: true });
    await f.h.runtime.upsertFlight(placeholder, { preserveCurrent: true });
  });

  // Cancel while the authority's flight still runs: once it finishes, the
  // placeholder closes as its superseded twin and there is nothing to cancel.
  const route = { target: { kind: "binding_ref", ref: "flight-placeholder" }, targetLabel: "ref:flight-placeholder" };
  const payload = { ...route, requestId: "cancel-placeholder", task: { version: 1, ref: "flight-placeholder", cancel: true } };
  const receipt = await f.ask(payload);
  expect(receipt).toMatchObject({ accepted: true, receipt: { flightId: "flight-placeholder" },
    message: { metadata: { workerInterrupted: false, taskFollowup: { cancel: true, flightId: "flight-placeholder" } } } });
  expect(cancelled).toEqual(["flight-placeholder"]);
  expect(f.interrupts).toBe(0);
  expect(f.h.journal.getFlight("flight-placeholder")?.state).toBe("cancelled");
  expect(f.h.journal.getCurrentFlightForInvocation("parent")).toMatchObject({ id: current.id, state: current.state });

  await f.h.lifecycle.recordFlight({ ...current, state: "completed", output: "done", completedAt: 4 });
  // Without --cancel the ref still means the task, which is finished.
  await expect(f.ask({ ...route, task: { version: 1, ref: "flight-placeholder" } })).rejects.toThrow("--continue parent");
  // A retry with the same request id returns the same receipt and closes nothing again.
  expect(await f.ask(payload)).toMatchObject({ receipt: { flightId: "flight-placeholder" } });
  expect(cancelled).toEqual(["flight-placeholder"]);
});

test("a ref ask forwarded to its task home carries one route: the invocation's ref", () => {
  const payload = { requestId: "cancel-1", requesterId: "operator", intent: "consult" as const, body: "stop",
    target: { kind: "binding_ref" as const, ref: "flt-local-placeholder" }, targetLabel: "ref:flt-local-placeholder",
    task: { version: 1 as const, ref: "flt-local-placeholder", cancel: true } };
  const forwarded = taskHomeAskPayload(payload, "inv-shared");
  expect(forwarded).toEqual({ requestId: "cancel-1", requesterId: "operator", intent: "consult", body: "stop",
    target: { kind: "binding_ref", ref: "inv-shared" }, task: { version: 1, ref: "inv-shared", cancel: true } });
  expect("targetLabel" in forwarded).toBe(false);
  expect(() => validateTaskDelivery(forwarded)).not.toThrow();
  const successor = taskHomeAskPayload({ ...payload, task: { version: 1, continue: "flt-local-placeholder" } }, "inv-shared");
  expect(successor.task).toEqual({ version: 1, continue: "inv-shared" });
});

test("successor launch overrides are separate from the predecessor route", async () => {
  const { ask, successors } = await taskFixture("completed");
  await ask({ task: { version: 1, continue: "parent", successor: { host: "build-peer", projectPath: "/project" } } });
  expect(successors[0]).toMatchObject({ target: { kind: "project_path", host: "build-peer", projectPath: "/project" },
    execution: { session: "new" }, invocationMetadata: { predecessorTaskId: "parent" } });
});

test("a successor to an ask sent to a harness session continues in that session", async () => {
  const session = "session-abc";
  const { ask, successors } = await taskFixture("completed", {}, undefined,
    { targetAgentId: session, execution: { harness: "claude", session: "existing", targetSessionId: session } });
  await ask({ task: { version: 1, continue: "parent" } });
  expect(successors[0]).toMatchObject({ target: { kind: "session_id", sessionId: session, harness: "claude" },
    execution: { harness: "claude", session: "existing", targetSessionId: session } });
});

test("a successor to an ask sent to an agent still starts a new session", async () => {
  const { ask, successors } = await taskFixture("completed", {}, undefined,
    { execution: { harness: "claude", session: "existing", targetSessionId: "session-of-worker" } });
  await ask({ task: { version: 1, continue: "parent" } });
  expect(successors[0]?.execution.session).toBe("new");
  expect(successors[0]?.execution.targetSessionId).toBeUndefined();
});

test("a follow-up's reason reaches the worker in its text, and retries stay idempotent", async () => {
  const { h, ask } = await taskFixture("queued");
  const task = { version: 1, ref: "parent", because: "the operator narrowed the scope" };
  const first = await ask({ task });
  expect(first).toMatchObject({ accepted: true, message: { body: "scope change\n\nBecause: the operator narrowed the scope" } });
  await ask({ task });
  expect(Object.values(h.runtime.peek().messages).filter(m => m.body.startsWith("scope change"))).toHaveLength(1);
  await expect(ask({ task: { ...task, because: "a different reason" } })).rejects.toThrow("request ID conflicts");
});
test("a successor carries the asker's reason", async () => {
  const { ask, successors } = await taskFixture("completed");
  await ask({ task: { version: 1, continue: "parent", because: "the first pass missed the CLI" } });
  expect(successors[0]?.task).toEqual({ version: 1, because: "the first pass missed the CLI" });
});
test("a successor keeps its own closing step", async () => {
  const { ask, successors } = await taskFixture("completed");
  await ask({ task: { version: 1, continue: "parent", callback: { code: "() => {}" } } });
  expect(successors[0]?.task).toEqual({ version: 1, callback: { code: "() => {}" } });
  await ask({ task: { version: 1, continue: "parent" } });
  expect(successors[1]?.task).toEqual({ version: 1 });
});


test.each(["reply", "cancel"])("refused completion does not claim an external task; later %s succeeds", async outcome => {
  const h = await fixture({ authorize: (_task, message) => message.id.startsWith("external-reply-") });
  await h.accept(invocation("parent", { completion: undefined, taskVersion: 1 }));
  await expect(h.messages.postConversationMessage(reply())).rejects.toThrow("completion_reply_not_authorized");
  expect(h.journal.getCurrentFlightForInvocation("parent")?.metadata?.taskFinalReplyMessageId).toBeUndefined();
  expect(h.runtime.peek().messages[reply().id]).toBeUndefined();
  await h.reopen();
  if (outcome === "reply") {
    await h.messages.postConversationMessage(reply(0, "final", "external-reply-legitimate"));
    expect(h.journal.getCurrentFlightForInvocation("parent")).toMatchObject({ state: "completed", metadata: { replyMessageId: "external-reply-legitimate" } });
  } else {
    await h.lifecycle.recordFlight({ ...h.journal.getCurrentFlightForInvocation("parent")!, state: "cancelled", completedAt: 4 });
    expect(h.journal.getCurrentFlightForInvocation("parent")?.state).toBe("cancelled");
  }
});

test("a typed final on a pre-upgrade task fences a racing harness result", async () => {
  const h = await fixture();
  await h.accept(invocation("parent", { completion: undefined }));
  await h.records.recordMessage(reply());
  await h.lifecycle.recordFlight({ ...flight(invocation()), state: "completed", output: "harness result", completedAt: 4 });
  expect(h.journal.getCurrentFlightForInvocation("parent")).toMatchObject({ state: "running", metadata: { taskFinalReplyMessageId: reply().id } });
  await h.messages.postConversationMessage(reply());
  expect(h.journal.getCurrentFlightForInvocation("parent")).toMatchObject({ state: "completed", output: "result", metadata: { replyMessageId: reply().id } });
  expect(Object.values(h.runtime.peek().messages).filter(m => m.replyToMessageId === "ask-parent")).toHaveLength(1);
});

test("two nodes deliver a versioned task's automatic result through conversation authority once", async () => {
  const authority = await fixture();
  const forwarded: MessageRecord[] = [];
  const worker = await fixture({ nodeId: "worker-node", mesh: {
    authorityNodeForConversation: () => ({ id: "node" }),
    forwardConversationMessageToAuthority: async (message: MessageRecord) => {
      forwarded.push(message);
      const result = await authority.messages.postConversationMessage(message);
      return { ...result, forwarded: true, authorityNodeId: "node" };
    }, forwardPeerBrokerDeliveries: async () => ({}) } });
  const task = invocation("parent", { completion: undefined, taskVersion: 1, taskHomeNodeId: "node" });
  await authority.accept(task); await worker.accept(task);
  const { createInvocationResultReplyIntent, BrokerInvocationResultDeliveryService } = await import("./broker-invocation-result-delivery-service.js");
  const intent = createInvocationResultReplyIntent(task.id, { ...reply(), metadata: { invocationId: task.id, flightId: "flight-parent" } });
  await worker.lifecycle.recordFlight({ ...flight(task), state: "completed", output: intent.message.body, completedAt: intent.message.createdAt, metadata: { resultReply: intent } });
  const outbox = new BrokerInvocationResultDeliveryService({ flightForInvocation: id => worker.journal.getCurrentFlightForInvocation(id),
    postMessage: worker.messages.postConversationMessage, markDelivered: async () => true });
  expect(await outbox.deliver(task.id)).toBe("delivered");
  await worker.messages.postConversationMessage(intent.message);
  expect(forwarded.every(message => !message.metadata?.completionReply)).toBe(true);
  expect(authority.journal.getCurrentFlightForInvocation(task.id)?.state).toBe("completed");
  expect(Object.values(authority.runtime.peek().messages).filter(m => m.replyToMessageId === task.messageId)).toHaveLength(1);
  expect(worker.runtime.peek().messages[intent.message.id]).toBeUndefined();
});


test("cross-host successor never borrows a local endpoint project", async () => {
  const { h, ask, successors } = await taskFixture("completed");
  const endpoint = h.runtime.peek().endpoints["endpoint-worker"]!;
  await h.runtime.upsertEndpoint({ ...endpoint, projectRoot: "/local-only-project" });
  await expect(ask({ task: { version: 1, continue: "parent", successor: { host: "peer" } } })).rejects.toThrow("requires --project");
  expect(successors).toHaveLength(0);
});


test("the writer refuses a queued follow-up when dispatch wins the race", async () => {
  let release!: () => void, entered!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const atPost = new Promise<void>(resolve => { entered = resolve; });
  const { h, ask } = await taskFixture("queued", {}, async () => { entered(); await gate; });
  const pending = ask();
  await atPost;
  await h.lifecycle.recordFlight({ ...h.runtime.flightForInvocation("parent")!, state: "running" });
  // Dispatch has already read the prompt, before this message reaches the writer.
  expect(Object.values(h.runtime.peek().messages).filter(m => m.metadata?.taskFollowup)).toHaveLength(0);
  release();
  await expect(pending).rejects.toThrow("Follow-up not sent");
  expect(h.frames.flat().filter(entry => entry.kind === "message.record" && entry.message.metadata?.taskFollowup)).toHaveLength(0);
});

test("operator expiry reads only the open-task index, never a registry snapshot", async () => {
  const request = invocation("default", { humanOwned: true, defaultAction: "staging", operatorAnswerDeadline: 100 });
  let current: FlightRecord = flight(request), reads = 0;
  const tasks = new BrokerTaskService({ nodeId: "node", operatorActorId: "operator",
    snapshot: () => { throw new Error("expiry scanned registry"); },
    invocation: () => { throw new Error("expiry read historical invocation"); }, flight: () => undefined,
    currentFlight: () => { reads++; return current; },
    openOperatorTasks: () => current.state === "running" ? [request] : [],
    recordFlight: async value => { current = value; }, now: () => 200,
    postMessage: async () => {}, accept: async () => ({ accepted: true } as any),
  });
  await tasks.expireOperatorTasks();
  expect(current.state).toBe("completed");
  const after = reads;
  for (let i = 0; i < 10; i++) await tasks.expireOperatorTasks();
  expect(reads).toBe(after);
});


test("task suffixes need eight characters and ambiguous matches fail closed", async () => {
  const { h, tasks } = await taskFixture();
  for (const id of ["first", "second"]) {
    const request = invocation(id, { completion: undefined });
    await h.records.recordInvocation(request, { flight: flight(request, `${id}-abcdefgh`) });
  }
  await expect(tasks.resolve("abcdefgh")).rejects.toThrow("ambiguous task");
  await expect(tasks.resolve("bcdefgh")).rejects.toThrow("unknown task");
  expect((await tasks.resolve("first-abcdefgh")).invocation.id).toBe("first");
});

function tasksFor(h: Awaited<ReturnType<typeof fixture>>) {
  return new BrokerTaskService({
    nodeId: "node", operatorActorId: "operator", snapshot: () => h.runtime.snapshot(),
    durableMessage: id => h.journal.getMessage(id),
    openOperatorTasks: () => h.journal.openOperatorTasks(),
    invocation: id => h.journal.getInvocation(id), flight: id => h.journal.getFlight(id),
    currentFlight: id => h.journal.getCurrentFlightForInvocation(id),
    postMessage: async message => h.messages.postConversationMessage(message),
    recordFlight: (value, eligible) => h.lifecycle.recordFlight(value, eligible),
    accept: async () => ({ accepted: true }) as any,
  });
}

test("a work item id resolves to its open task and a question id does not", async () => {
  const h = await fixture();
  const tasks = tasksFor(h);
  const linked = { ...invocation("parent", { completion: undefined, taskVersion: 1 }), collaborationRecordId: "work-parent" };
  await h.accept(linked);
  await h.runtime.upsertCollaboration({
    id: "work-parent", kind: "work_item", title: "Parent", createdById: "operator", ownerId: "worker",
    nextMoveOwnerId: "worker", state: "working", acceptanceState: "none", createdAt: 1, updatedAt: 1,
  });
  const fromMetadata = invocation("metadata-task", { completion: undefined, taskVersion: 1, collaborationRecordId: "work-from-metadata", workId: "work-from-metadata" });
  await h.accept(fromMetadata);
  expect((await tasks.resolve("work-parent")).invocation.id).toBe("parent");
  expect((await tasks.resolve("work-from-metadata")).invocation.id).toBe("metadata-task");

  await h.runtime.upsertCollaboration({
    id: "question-parent", kind: "question", title: "Parent?", createdById: "operator",
    nextMoveOwnerId: "worker", state: "open", acceptanceState: "none", createdAt: 1, updatedAt: 1,
  });
  await h.accept({ ...invocation("question-task", { completion: undefined }), collaborationRecordId: "question-parent" });
  await expect(tasks.resolve("question-parent")).rejects.toThrow("unknown task");
});

test("session handles resolve to the open task and ignore a shared tmux alias", async () => {
  const h = await fixture();
  const tasks = tasksFor(h);
  const scoutSessionId = "session-card";
  const nativeId = "native-followup-1";
  await h.runtime.upsertAgent({
    id: scoutSessionId, kind: "agent", definitionId: scoutSessionId, displayName: scoutSessionId,
    agentClass: "general", capabilities: ["chat"], wakePolicy: "on_demand", homeNodeId: "node",
    authorityNodeId: "node", advertiseScope: "local", labels: [], metadata: {},
  });
  await h.runtime.upsertEndpoint({
    id: "endpoint-live", agentId: scoutSessionId, nodeId: "node", harness: "claude", transport: "http",
    state: "active", sessionId: scoutSessionId,
    metadata: { externalSessionId: nativeId, observedSessionId: nativeId },
  });
  await h.runtime.upsertEndpoint({
    id: "endpoint-relay", agentId: `${scoutSessionId}-relay`, nodeId: "node", harness: "claude", transport: "http",
    state: "idle", sessionId: scoutSessionId,
    metadata: { source: "relay-agent-registry", tmuxSession: scoutSessionId, runtimeInstanceId: scoutSessionId, observedSessionId: nativeId },
  });
  await h.runtime.upsertEndpoint({
    id: "endpoint-tmux", agentId: "worker-tmux", nodeId: "node", harness: "claude", transport: "tmux",
    state: "idle", metadata: { tmuxSession: "shared-tmux" },
  });
  const open = { ...invocation("open-task", { completion: undefined, taskVersion: 1 }), targetAgentId: scoutSessionId };
  const finished = { ...invocation("finished-task", { completion: undefined, taskVersion: 1 }), targetAgentId: scoutSessionId };
  await h.accept(open);
  await h.accept(finished);
  await h.lifecycle.recordFlight({ ...h.runtime.flightForInvocation("finished-task")!, state: "completed", output: "done", completedAt: 4 });
  await h.accept({ ...invocation("tmux-task", { completion: undefined }), targetAgentId: "worker-tmux" });

  expect((await tasks.resolve(scoutSessionId)).invocation.id).toBe("open-task");
  expect((await tasks.resolve(nativeId)).invocation.id).toBe("open-task");
  expect((await tasks.resolve(`session:claude:${nativeId}`)).invocation.id).toBe("open-task");
  await expect(tasks.resolve("shared-tmux")).rejects.toThrow("unknown task");

  const other = { ...invocation("other-open", { completion: undefined, taskVersion: 1 }), targetAgentId: scoutSessionId };
  await h.accept(other);
  await expect(tasks.resolve(scoutSessionId)).rejects.toThrow("ambiguous task");
});

test("exact-session task refs stay scoped to their own session and never broaden to another session on the same durable agent", async () => {
  const h = await fixture();
  const successors: any[] = [];
  let interrupts = 0;
  const tasks = new BrokerTaskService({
    nodeId: "node", operatorActorId: "operator", snapshot: () => h.runtime.snapshot(),
    durableMessage: id => h.journal.getMessage(id),
    openOperatorTasks: () => h.journal.openOperatorTasks(),
    invocation: id => h.journal.getInvocation(id), flight: id => h.journal.getFlight(id),
    currentFlight: id => h.journal.getCurrentFlightForInvocation(id),
    postMessage: async message => h.messages.postConversationMessage(message),
    recordFlight: (value, eligible) => h.lifecycle.recordFlight(value, eligible),
    accept: async input => { successors.push(input); return { accepted: true } as any; },
    interrupt: async () => { interrupts++; return true; },
  });

  await h.runtime.upsertAgent({
    id: "worker", kind: "agent", definitionId: "worker", displayName: "Worker",
    agentClass: "general", capabilities: ["chat"], wakePolicy: "on_demand", homeNodeId: "node",
    authorityNodeId: "node", advertiseScope: "local", labels: [], metadata: {},
  });
  const oldEndpoint = {
    id: "ep-worker-old", agentId: "worker", nodeId: "node", harness: "claude" as const, transport: "http" as const,
    state: "idle" as const, sessionId: "old-session",
    metadata: { externalSessionId: "native-old", observedSessionId: "native-old" },
  };
  const newEndpoint = {
    id: "ep-worker-new", agentId: "worker", nodeId: "node", harness: "claude" as const, transport: "http" as const,
    state: "active" as const, sessionId: "new-session",
    metadata: { externalSessionId: "native-new", observedSessionId: "native-new" },
  };
  await h.runtime.upsertEndpoint(oldEndpoint);
  await h.runtime.upsertEndpoint(newEndpoint);
  const oldHandle = runtimeSessionHandleForEndpoint(oldEndpoint)!;
  const newHandle = runtimeSessionHandleForEndpoint(newEndpoint)!;

  // Only new-session has an open task; old-session has no task yet.
  const newTask = {
    ...invocation("inv-new", { completion: undefined, taskVersion: 1, completionEndpointId: newEndpoint.id }),
    execution: { harness: "claude" as const, session: "existing" as const, targetSessionId: "new-session" },
  };
  await h.accept(newTask);
  await h.lifecycle.recordFlight({
    ...h.runtime.flightForInvocation("inv-new")!,
    metadata: recordFlightSessionDispatch({}, {
      sessionId: "new-session", endpointId: newEndpoint.id, nodeId: "node", harness: "claude", acknowledgedAt: 10,
    }),
  });
  // An un-bound fresh-session ask for the same agent must also not match old-session.
  const queuedFresh = {
    ...invocation("inv-fresh", { completion: undefined, taskVersion: 1, completionEndpointId: undefined }),
    execution: { harness: "claude" as const, session: "new" as const },
  };
  await h.accept(queuedFresh);
  await h.lifecycle.recordFlight({ ...h.runtime.flightForInvocation("inv-fresh")!, state: "queued" });

  await expect(tasks.resolve("session:claude:old-session")).rejects.toThrow("unknown task");
  await expect(tasks.resolve("session:claude:native-old")).rejects.toThrow("unknown task");
  await expect(tasks.resolve("old-session")).rejects.toThrow("unknown task");
  await expect(tasks.resolve("native-old")).rejects.toThrow("unknown task");
  await expect(tasks.resolve(oldHandle)).rejects.toThrow("unknown task");
  await expect(tasks.resolve("worker")).rejects.toThrow("unknown task");

  expect((await tasks.resolve("session:claude:new-session")).invocation.id).toBe("inv-new");
  expect((await tasks.resolve("session:claude:native-new")).invocation.id).toBe("inv-new");
  expect((await tasks.resolve("native-new")).invocation.id).toBe("inv-new");
  expect((await tasks.resolve(newHandle)).invocation.id).toBe("inv-new");

  // Add a completed task on old-session: old-session refs must resolve to it (never to new-session's open task).
  const oldTask = {
    ...invocation("inv-old", { completion: undefined, taskVersion: 1, completionEndpointId: oldEndpoint.id }),
    execution: { harness: "claude" as const, session: "existing" as const, targetSessionId: "old-session" },
  };
  await h.accept(oldTask);
  await h.lifecycle.recordFlight({
    ...h.runtime.flightForInvocation("inv-old")!,
    state: "completed", output: "old result", completedAt: 12,
    metadata: recordFlightSessionDispatch({}, {
      sessionId: "old-session", endpointId: oldEndpoint.id, nodeId: "node", harness: "claude", acknowledgedAt: 11,
    }),
  });

  expect((await tasks.resolve("session:claude:old-session")).invocation.id).toBe("inv-old");
  expect((await tasks.resolve("session:claude:native-old")).invocation.id).toBe("inv-old");
  expect((await tasks.resolve(oldHandle)).invocation.id).toBe("inv-old");

  // Cancel by old-session ref rejects because inv-old is finished and never cancels inv-new.
  await expect(tasks.ask({
    requestId: "cancel-old", requesterId: "operator", intent: "consult", body: "stop",
    target: { kind: "binding_ref", ref: "session:claude:old-session" },
    task: { version: 1, ref: "session:claude:old-session", cancel: true },
  })).rejects.toThrow("inv-old is finished");
  expect(h.runtime.flightForInvocation("inv-new")?.state).toBe("running");
  expect(interrupts).toBe(0);

  // Continue by old-session ref creates a successor from inv-old, not inv-new.
  await tasks.ask({
    requestId: "continue-old", requesterId: "operator", intent: "consult", body: "next step",
    target: { kind: "binding_ref", ref: "session:claude:native-old" },
    task: { version: 1, continue: "session:claude:native-old" },
  });
  expect(successors).toHaveLength(1);
  expect(successors[0].invocationMetadata.predecessorTaskId).toBe("inv-old");

  // Two open tasks on separate sessions resolve cleanly to their own task for ask, reply, and cancel.
  const oldOpen = {
    ...invocation("inv-old-open", { completion: undefined, taskVersion: 1, completionEndpointId: oldEndpoint.id }),
    execution: { harness: "claude" as const, session: "existing" as const, targetSessionId: "old-session" },
  };
  await h.accept(oldOpen);
  await h.lifecycle.recordFlight({ ...h.runtime.flightForInvocation("inv-old-open")!, state: "queued" });

  const followup = await tasks.ask({
    requestId: "followup-old-open", requesterId: "operator", intent: "consult", body: "extra note",
    target: { kind: "binding_ref", ref: "session:claude:native-old" },
    task: { version: 1, ref: "session:claude:native-old" },
  });
  expect(followup).toMatchObject({ accepted: true, message: { metadata: { taskFollowup: { invocationId: "inv-old-open" } } } });

  await tasks.reply({ ref: "session:claude:native-new", senderId: "worker", requestId: "reply-new", body: "new done" });
  expect(h.runtime.flightForInvocation("inv-new")?.state).toBe("completed");
  expect(h.runtime.flightForInvocation("inv-old-open")?.state).toBe("queued");

  // Two genuinely open tasks in the SAME session report ambiguity with candidate invocation IDs.
  const oldOpenSecond = {
    ...invocation("inv-old-open-2", { completion: undefined, taskVersion: 1, completionEndpointId: oldEndpoint.id }),
    execution: { harness: "claude" as const, session: "existing" as const, targetSessionId: "old-session" },
  };
  await h.accept(oldOpenSecond);
  await h.lifecycle.recordFlight({ ...h.runtime.flightForInvocation("inv-old-open-2")!, state: "queued" });
  await expect(tasks.resolve("session:claude:old-session")).rejects.toThrow("ambiguous task session:claude:old-session (candidates: inv-old-open, inv-old-open-2)");

  // Cancel one directly so old-session has a single open task again, then cancel via session ref.
  await tasks.ask({
    requestId: "cancel-second", requesterId: "operator", intent: "consult", body: "drop second",
    target: { kind: "binding_ref", ref: "inv-old-open-2" },
    task: { version: 1, ref: "inv-old-open-2", cancel: true },
  });
  await tasks.ask({
    requestId: "cancel-old-open", requesterId: "operator", intent: "consult", body: "drop first",
    target: { kind: "binding_ref", ref: "session:claude:old-session" },
    task: { version: 1, ref: "session:claude:old-session", cancel: true },
  });
  expect(h.runtime.flightForInvocation("inv-old-open")?.state).toBe("cancelled");
  expect(h.runtime.flightForInvocation("inv-fresh")?.state).toBe("queued");
});

test("session task refs enforce harness, node/host, verified aliases, and endpoint reuse boundaries", async () => {
  const h = await fixture();
  const tasks = tasksFor(h);

  await h.runtime.upsertNode({
    id: "mini-a-openscout", meshId: "openscout", name: "mini-a.local", hostName: "mini-a",
    advertiseScope: "mesh", registeredAt: 1,
  });
  await h.runtime.upsertNode({
    id: "studio-b-openscout", meshId: "openscout", name: "studio-b.local", hostName: "studio-b",
    advertiseScope: "mesh", registeredAt: 1,
  });

  const claudeMini = {
    id: "ep-claude-mini", agentId: "worker", nodeId: "mini-a-openscout", harness: "claude" as const,
    transport: "http" as const, state: "active" as const, sessionId: "shared-sess",
    metadata: { externalSessionId: "native-claude-mini" },
  };
  const codexMini = {
    id: "ep-codex-mini", agentId: "worker", nodeId: "mini-a-openscout", harness: "codex" as const,
    transport: "http" as const, state: "active" as const, sessionId: "shared-sess",
    metadata: { externalSessionId: "native-codex-mini" },
  };
  const claudeStudio = {
    id: "ep-claude-studio", agentId: "worker", nodeId: "studio-b-openscout", harness: "claude" as const,
    transport: "http" as const, state: "active" as const, sessionId: "shared-sess",
    metadata: { externalSessionId: "native-claude-studio" },
  };
  // Endpoint reused from a prior session ("retired-session") to a newer session ("reused-new-session").
  const reusedEndpoint = {
    id: "ep-reused", agentId: "worker", nodeId: "mini-a-openscout", harness: "claude" as const,
    transport: "http" as const, state: "active" as const, sessionId: "reused-new-session",
    metadata: { externalSessionId: "native-reused-new" },
  };
  for (const endpoint of [claudeMini, codexMini, claudeStudio, reusedEndpoint]) {
    await h.runtime.upsertEndpoint(endpoint);
  }

  const acceptWithTrace = async (id: string, trace: { sessionId: string; endpointId: string; nodeId: string; harness: "claude" | "codex" }) => {
    const req = {
      ...invocation(id, { completion: undefined, taskVersion: 1, completionLocalNodeId: trace.nodeId, completionEndpointId: trace.endpointId }),
      targetNodeId: trace.nodeId,
    };
    await h.accept(req);
    await h.lifecycle.recordFlight({
      ...h.runtime.flightForInvocation(id)!,
      metadata: recordFlightSessionDispatch({}, { ...trace, acknowledgedAt: 20 }),
    });
  };

  await acceptWithTrace("inv-claude-mini", { sessionId: "shared-sess", endpointId: claudeMini.id, nodeId: "mini-a-openscout", harness: "claude" });
  await acceptWithTrace("inv-codex-mini", { sessionId: "shared-sess", endpointId: codexMini.id, nodeId: "mini-a-openscout", harness: "codex" });
  await acceptWithTrace("inv-claude-studio", { sessionId: "shared-sess", endpointId: claudeStudio.id, nodeId: "studio-b-openscout", harness: "claude" });
  await acceptWithTrace("inv-reused-old", { sessionId: "retired-session", endpointId: reusedEndpoint.id, nodeId: "mini-a-openscout", harness: "claude" });

  // Verified native aliases stay scoped to their endpoint's (node, harness).
  expect((await tasks.resolve("session:claude:native-claude-mini")).invocation.id).toBe("inv-claude-mini");
  expect((await tasks.resolve("native-claude-mini")).invocation.id).toBe("inv-claude-mini");
  expect((await tasks.resolve("session:codex:native-codex-mini")).invocation.id).toBe("inv-codex-mini");
  expect((await tasks.resolve("session:claude:native-claude-studio")).invocation.id).toBe("inv-claude-studio");
  await expect(tasks.resolve("session:codex:native-claude-mini")).rejects.toThrow("unknown task");
  await expect(tasks.resolve("session:pi:shared-sess")).rejects.toThrow("unknown task");

  // Unqualified harness across claude + codex + two nodes is ambiguous with all matching candidates.
  await expect(tasks.resolve("session:shared-sess")).rejects.toThrow("ambiguous task session:shared-sess (candidates: inv-claude-mini, inv-claude-studio, inv-codex-mini)");
  await expect(tasks.resolve("session:claude:shared-sess")).rejects.toThrow("ambiguous task session:claude:shared-sess (candidates: inv-claude-mini, inv-claude-studio)");
  expect((await tasks.resolve("session:codex:shared-sess")).invocation.id).toBe("inv-codex-mini");

  // Host-scoped canonical session handles enforce the host boundary.
  const miniHandle = runtimeSessionHandleForEndpoint(claudeMini)!;
  const studioHandle = runtimeSessionHandleForEndpoint(claudeStudio)!;
  expect((await tasks.resolve(`${miniHandle}@mini-a`)).invocation.id).toBe("inv-claude-mini");
  expect((await tasks.resolve(`session:${miniHandle}@mini-a`)).invocation.id).toBe("inv-claude-mini");
  expect((await tasks.resolve(`ref:${miniHandle}@mini-a`)).invocation.id).toBe("inv-claude-mini");
  expect((await tasks.resolve(`${studioHandle}@studio-b`)).invocation.id).toBe("inv-claude-studio");
  await expect(tasks.resolve(`${miniHandle}@studio-b`)).rejects.toThrow("unknown task");
  await expect(tasks.resolve(`session:${studioHandle}@mini-a`)).rejects.toThrow("unknown task");

  // A reused endpoint moving to a new session does not match an earlier flight whose trace ran in the retired session.
  await expect(tasks.resolve("session:claude:reused-new-session")).rejects.toThrow("unknown task");
  await expect(tasks.resolve("session:claude:native-reused-new")).rejects.toThrow("unknown task");
  // The earlier flight still resolves directly from its own session trace even though the endpoint moved on.
  expect((await tasks.resolve("session:claude:retired-session")).invocation.id).toBe("inv-reused-old");
  await expect(tasks.resolve("session:codex:retired-session")).rejects.toThrow("unknown task");
});

test.each(["explicit", "cancel", "claimed"])("remote %s supersedes an automatic result durably without retrying it", async winner => {
  const authority = await fixture();
  const ingress = new BrokerMeshHttpService({ nodeId: "node", runtime: authority.runtime,
    runDurableWrite: authority.runWrite, applyMeshBundle: async () => [], applyProjectedEntries: async () => {},
    recordAuthorityMessage: message => authority.records.recordMessageUnderWriter(message, { dedupeExisting: true }),
    messageFor: async id => authority.runtime.peek().messages[id],
    completeInvocationsForBrokerReply: authority.messages.completeInvocationsForBrokerReply,
  } as any);
  let attempts = 0, offline = true;
  const worker = await fixture({ nodeId: "worker-node", mesh: {
    authorityNodeForConversation: () => ({ id: "node" }),
    forwardConversationMessageToAuthority: async (message: MessageRecord) => {
      attempts++;
      if (offline) throw new Error("authority offline");
      const result = await forwardMeshMessage("http://authority.test", {
        originNode: { id: "worker-node" }, actors: [], agents: [], bindings: [],
        conversation: authority.runtime.peek().conversations[message.conversationId]!, message,
      } as any, { peerFetch: async (_base, _path, init) => {
        try {
          const accepted = await ingress.receiveMessageBundle(JSON.parse(init!.body as string));
          return Response.json(accepted.body, { status: accepted.status });
        } catch (error) {
          if (error instanceof TaskClosedError) return Response.json(error.toJSON(), { status: 409 });
          throw error;
        }
      } });
      return { ...result, forwarded: true, authorityNodeId: "node" };
    }, forwardPeerBrokerDeliveries: async () => ({}) } });
  const task = invocation("parent", { completion: undefined, taskVersion: 1, taskHomeNodeId: "node" });
  await authority.accept(task); await worker.accept(task);
  const { createInvocationResultReplyIntent, BrokerInvocationResultDeliveryService } = await import("./broker-invocation-result-delivery-service.js");
  const intent = createInvocationResultReplyIntent(task.id, { ...reply(), metadata: { invocationId: task.id, flightId: "flight-parent" } });
  await worker.lifecycle.recordFlight({ ...flight(task), state: "completed", output: intent.message.body, completedAt: intent.message.createdAt, metadata: { resultReply: intent } });
  const makeOutbox = () => new BrokerInvocationResultDeliveryService({
    flightForInvocation: (id: string) => worker.journal.getCurrentFlightForInvocation(id),
    postMessage: worker.messages.postConversationMessage,
    markDelivered: async () => { throw new Error("refused output must not be delivered"); },
    markSuperseded: async (_id: string, _expected: unknown, refusal: unknown) => {
      const current = worker.journal.getCurrentFlightForInvocation(task.id)!;
      const updated = { ...current, metadata: { ...current.metadata, resultReply: { ...intent, status: "superseded", refusal } } };
      await worker.journal.appendEntries({ kind: "flight.record", flight: updated });
      await worker.runtime.upsertFlight(updated); return true;
    },
  } as any);
  const outbox = makeOutbox();
  expect(await outbox.deliver(task.id)).toBe("failed"); // Network failure stays pending.
  if (winner === "explicit") await authority.messages.postConversationMessage(reply(0, "final", "explicit-winner"));
  else if (winner === "claimed") await authority.records.recordMessage(reply(0, "final", "claimed-winner"));
  else await authority.lifecycle.recordFlight({ ...flight(task), state: "cancelled", completedAt: 4 });
  offline = false;
  expect(await outbox.deliver(task.id)).toBe("superseded");
  expect(attempts).toBe(2);
  expect(worker.journal.getCurrentFlightForInvocation(task.id)?.metadata?.resultReply).toMatchObject({ status: "superseded",
    refusal: { error: "task_closed", taskId: task.id, messageId: intent.message.id } });
  await worker.reopen();
  const restarted = makeOutbox();
  expect(restarted.recover(worker.journal.pendingInvocationResultFlights()).scheduled).toBe(0);
  expect(await restarted.deliver(task.id)).toBe("stale");
  expect(attempts).toBe(2);
});

/** A permission prompt on the parent task's flight, wired as the daemon wires it. */
function permissionOn(h: Awaited<ReturnType<typeof fixture>>) {
  let shown = true;
  const service = new BrokerPermissionService({
    operatorId: "operator", nodeId: "node", createId: () => "permission-1",
    record: record => h.runtime.upsertCollaboration(record),
    read: id => h.runtime.collaborationRecord(id) as QuestionRecord | undefined,
    requests: () => [], flight: id => h.runtime.flightForInvocation(id), localInvocation: () => true,
    reattach: async () => ({ sessionOpen: false }),
    transition: async (id, state, requestId) => {
      const current = h.journal.getCurrentFlightForInvocation(id)!;
      await h.lifecycle.recordFlight(applyInvocationStatusPatch(current, permissionWaitPatch(current, state, requestId, "operator", 50)));
    },
    notify: () => {}, sleep: () => new Promise(resolve => setTimeout(resolve, 1)),
  });
  const wait = service.wait(h.journal.getInvocation("parent")!, { sessionId: "session", projectRoot: "/tmp/project", text: "Run rm -rf dist?",
    version: "v1", decisions: ["once", "deny"], answer: async () => { shown = false; }, isCurrent: async () => shown });
  return { service, wait, request: () => h.runtime.collaborationRecord("permission-1") as QuestionRecord | undefined };
}
async function until(predicate: () => boolean) {
  for (let i = 0; i < 200 && !predicate(); i++) await new Promise(resolve => setTimeout(resolve, 1));
  expect(predicate()).toBe(true);
}

test("a reply while a permission request is open neither completes the flight nor declines the request", async () => {
  const { h, answer } = await taskFixture();
  const permission = permissionOn(h);
  await until(() => h.runtime.flightForInvocation("parent")?.state === "waiting");
  await answer({ body: "Waiting on operator" });
  // Wait past several poll ticks: before the fix the wait loop saw the completed flight and declined the request.
  await new Promise(resolve => setTimeout(resolve, 20));
  const flight = h.runtime.flightForInvocation("parent")!;
  expect(flight.state).toBe("waiting");
  expect(flight.waitingOn).toMatchObject({ kind: "permission", requestRef: "permission-1", replyMessageId: expect.any(String) });
  expect(permission.request()?.state).toBe("open");
  // The reply is recorded as blocked on the request, and a retry of the same final is idempotent.
  const message = Object.values(h.runtime.peek().messages).find(m => m.body === "Waiting on operator")!;
  expect(message.metadata?.completionReply).toMatchObject({ kind: "blocked", held: "final", waitingOn: { kind: "permission", requestRef: "permission-1" } });
  await expect(answer({ body: "Waiting on operator" })).resolves.toMatchObject({ duplicate: true });
  // The harness turn ending while the prompt is up does not finish the task either.
  await h.lifecycle.recordFlight({ ...flight, state: "completed", output: "Waiting on operator", completedAt: 9 });
  expect(h.runtime.flightForInvocation("parent")?.state).toBe("waiting");

  // The operator decides; the harness continues, and its turn end completes the task.
  await permission.service.decide("permission-1", "v1", "once");
  await permission.wait;
  expect(permission.request()?.state).toBe("closed");
  const resumed = h.runtime.flightForInvocation("parent")!;
  expect(resumed.state).toBe("running");
  expect(resumed.waitingOn).toBeUndefined();
  await h.lifecycle.recordFlight({ ...resumed, state: "completed", output: "done", completedAt: 9 });
  expect(h.runtime.flightForInvocation("parent")?.state).toBe("completed");
});

test("a blocked reply keeps the flight waiting through the turn end until a final reply", async () => {
  const { h, answer } = await taskFixture();
  await answer({ requestId: "blocked", body: "Need a review of the diff", waitingOn: { kind: "review", summary: "Diff review", requestRef: "work-7" } });
  const waiting = h.runtime.flightForInvocation("parent")!;
  expect(waiting).toMatchObject({ state: "waiting", summary: "Waiting on review: Diff review",
    waitingOn: { kind: "review", summary: "Diff review", requestRef: "work-7", since: expect.any(Number) } });
  expect(h.journal.getFlight(waiting.id)?.metadata?.waitingOn).toMatchObject({ kind: "review" });

  // The harness turn ends with output; the task stays open on its blocker.
  await h.lifecycle.recordFlight({ ...waiting, state: "completed", output: "Need a review of the diff", completedAt: 9,
    metadata: { ...waiting.metadata, resultReply: { pending: true } } });
  const held = h.runtime.flightForInvocation("parent")!;
  expect(held).toMatchObject({ state: "waiting", waitingOn: { kind: "review" } });
  expect(held.output).toBeUndefined(); expect(held.metadata?.resultReply).toBeUndefined();

  await answer({ requestId: "final", body: "Reviewed and merged" });
  const done = h.runtime.flightForInvocation("parent")!;
  expect(done).toMatchObject({ state: "completed", output: "Reviewed and merged" });
  expect(done.waitingOn).toBeUndefined(); expect(done.metadata?.waitingOn).toBeUndefined();
});

test("progress after a blocked reply resumes the flight; failed still ends it", async () => {
  const { h, answer } = await taskFixture();
  await answer({ requestId: "blocked", body: "Which branch?", waitingOn: { kind: "question", summary: "Which branch to target" } });
  expect(h.runtime.flightForInvocation("parent")?.state).toBe("waiting");
  await answer({ requestId: "progress", body: "Targeting main", progress: true });
  const running = h.runtime.flightForInvocation("parent")!;
  expect(running.state).toBe("running"); expect(running.waitingOn).toBeUndefined();
  await answer({ requestId: "blocked-2", body: "Blocked again", waitingOn: { kind: "question", summary: "Need credentials" } });
  await answer({ requestId: "failed", body: "Giving up", failed: true });
  expect(h.runtime.flightForInvocation("parent")?.state).toBe("failed");
});

test("a failed reply while a permission request is open still ends the task", async () => {
  const { h, answer } = await taskFixture();
  const permission = permissionOn(h);
  await until(() => h.runtime.flightForInvocation("parent")?.state === "waiting");
  await answer({ body: "Cannot continue", failed: true });
  expect(h.runtime.flightForInvocation("parent")?.state).toBe("failed");
  await expect(permission.wait).rejects.toThrow("no longer active");
  expect(permission.request()?.state).toBe("declined");
});

test("a legacy reply with no typed completion does not end a flight waiting on an open permission", async () => {
  const h = await fixture();
  await h.accept(invocation("parent", { completion: undefined }));
  const permission = permissionOn(h);
  await until(() => h.runtime.flightForInvocation("parent")?.state === "waiting");
  await h.messages.postConversationMessage({ id: "legacy", actorId: "worker", originNodeId: "node", conversationId: "conversation",
    replyToMessageId: "ask-parent", class: "agent", body: "Waiting on operator", policy: "durable", visibility: "private", createdAt: 10 });
  await new Promise(resolve => setTimeout(resolve, 20));
  expect(h.runtime.flightForInvocation("parent")?.state).toBe("waiting");
  expect(permission.request()?.state).toBe("open");
  await permission.service.decide("permission-1", "v1", "once");
  await permission.wait;
  expect(h.runtime.flightForInvocation("parent")?.state).toBe("running");
});

test("blocked replies are validated", async () => {
  const { answer } = await taskFixture();
  await expect(answer({ waitingOn: { kind: "deploy", summary: "x" } })).rejects.toThrow("--waiting-on");
  await expect(answer({ waitingOn: { kind: "review", summary: " " } })).rejects.toThrow("--waiting-on");
  await expect(answer({ progress: true, waitingOn: { kind: "review", summary: "x" } })).rejects.toThrow("cannot be combined");
});

test("an answer to a flight waiting on a question or review wakes the worker; a permission wait or live turn refuses it", () => {
  const invocation = { id: "inv-1", targetAgentId: "agent.reviewer", metadata: {} } as never;
  const flight = (state: string, kind?: string) => ({ id: "flt-1", invocationId: "inv-1", state,
    metadata: kind ? { waitingOn: { kind, summary: "Should it stay?", since: 1, replyMessageId: "msg-q" } } : {} }) as never;
  expect(followupAudience(invocation, flight("waiting", "question"))).toEqual({ notify: ["agent.reviewer"], reason: "thread_reply" });
  expect(followupAudience(invocation, flight("waiting", "review"))).toEqual({ notify: ["agent.reviewer"], reason: "thread_reply" });
  expect(() => followupAudience(invocation, flight("waiting", "permission"))).toThrow("cannot add context to the active turn");
  expect(() => followupAudience(invocation, flight("running"))).toThrow("cannot add context to the active turn");
});

test("a sign-in the harness prompts for holds a live turn; one the agent reported takes an answer", () => {
  const invocation = { id: "inv-1", targetAgentId: "agent.reviewer", metadata: {} } as never;
  const flight = (waitingOn: Record<string, unknown>, metadata: Record<string, unknown> = {}) => ({ id: "flt-1", invocationId: "inv-1", state: "waiting",
    metadata: { waitingOn: { kind: "auth", summary: "Bash: npm login", since: 1, ...waitingOn }, ...metadata } }) as never;
  expect(followupAudience(invocation, flight({ replyMessageId: "msg-q" }))).toEqual({ notify: ["agent.reviewer"], reason: "thread_reply" });
  const held = flight({ requestRef: "permission-1" }, { permissionRequestId: "permission-1", permissionSummary: "Bash: npm login", permissionAuth: true });
  expect(() => followupAudience(invocation, held)).toThrow("The turn is held on permission request permission-1 (Bash: npm login), which only the operator can answer.");
  expect(() => followupAudience(invocation, held)).toThrow("Queue a separate task");
});

test("an interim adapter turn end leaves the explicit task open for a later task reply", async () => {
  const { h, answer } = await taskFixture("running", { completion: { mode: "explicit" } });
  await h.lifecycle.recordFlight({
    ...h.runtime.flightForInvocation("parent")!,
    state: "completed",
    output: "Adapter code read, then building the deck in this same task.",
    completedAt: 4,
  });
  expect(h.journal.getFlight("flight-parent")).toMatchObject({
    state: "waiting", metadata: { completion: { awaitingFinal: true } },
  });
  expect(h.journal.getFlight("flight-parent")?.output).toBeUndefined();
  await answer({ body: "The deck is ready." });
  expect(h.journal.getFlight("flight-parent")).toMatchObject({
    state: "completed", output: "The deck is ready.",
  });
});

test("a client cannot plant a decision answer through reply metadata; its other metadata still rides", async () => {
  const planted = { answer: { kind: "pick", key: "A" }, text: "A (Merge now).", at: 1, by: "operator" };
  const client = await taskFixture();
  await client.answer({ requestId: "planted", metadata: { decisionAnswer: planted, note: "kept" } });
  const message = client.h.runtime.peek().messages[taskMessageId("worker", "planted")]!;
  expect(message.metadata?.decisionAnswer).toBeUndefined();
  expect(message.metadata?.note).toBe("kept");
  // The runtime's own answer still rides, through the runtime-only channel.
  const runtime = await taskFixture();
  await runtime.tasks.reply({ ref: "parent", senderId: "worker", requestId: "runtime", body: "result" }, { metadata: { decisionAnswer: planted } });
  expect(runtime.h.runtime.peek().messages[taskMessageId("worker", "runtime")]!.metadata?.decisionAnswer).toEqual(planted);
});

test("typed points ride on the reply message with ids; a client cannot plant them through raw metadata", async () => {
  const { h, answer } = await taskFixture();
  const planted = { version: 1, points: [{ id: "fake#1", stance: "agree", text: "planted" }] };
  await answer({ requestId: "points", progress: true, metadata: { replyPoints: planted },
    points: [{ stance: "claim", text: "Keep Home on the shipped Feed.", about: "home-source" }, { stance: "question", text: "Who makes the stories?" }] });
  const id = taskMessageId("worker", "points");
  expect(h.runtime.peek().messages[id]!.metadata?.replyPoints).toEqual({ version: 1, points: [
    { id: `${id}#1`, stance: "claim", text: "Keep Home on the shipped Feed.", about: "home-source" },
    { id: `${id}#2`, stance: "question", text: "Who makes the stories?" },
  ] });
  await answer({ requestId: "plain", progress: true, metadata: { replyPoints: planted } });
  expect(h.runtime.peek().messages[taskMessageId("worker", "plain")]!.metadata?.replyPoints).toBeUndefined();
  await expect(answer({ requestId: "bad", points: [{ stance: "shrug", text: "no" }] })).rejects.toThrow("reply points are not valid");
});

test("a retry with the same request id must carry the same points", async () => {
  const { answer } = await taskFixture();
  const points = [{ stance: "dispute", text: "One sequence is enough.", re: "msg-1#2" }];
  await answer({ requestId: "retry", progress: true, points });
  await answer({ requestId: "retry", progress: true, points });
  await expect(answer({ requestId: "retry", progress: true, points: [{ stance: "concede", text: "One sequence is enough.", re: "msg-1#2" }] }))
    .rejects.toThrow();
});

test("continueReady sends a grounded prompt instead of bare Continue unless the operator gave explicit text", async () => {
  const completed = await taskFixture("completed");
  await completed.tasks.continueReady({ invocationId: "parent", requestId: "cont-1", actorId: "operator", notify: true });
  expect(completed.successors).toHaveLength(1);
  expect(completed.successors[0].body).toContain("if nothing concrete remains, say so concisely");
  expect(completed.successors[0].body).not.toMatch(/Successor task:\nContinue$/);

  const failed = await taskFixture("failed");
  await failed.tasks.continueReady({ invocationId: "parent", requestId: "cont-2", actorId: "operator", notify: false });
  expect(failed.successors[0].body).toContain("Check the outcome of any interrupted operation before repeating it");

  const custom = await taskFixture("completed");
  await custom.tasks.continueReady({ invocationId: "parent", requestId: "cont-3", actorId: "operator", notify: false, body: "Ship the migration next." });
  expect(custom.successors[0].body).toContain("Successor task:\nShip the migration next.");
});

test("a refused steer tells the asker how to go on and records no follow-up", async () => {
  const detail = "Not sent: a Claude stream-json session takes no input during a turn. To run it next as its own task: `scout ask --to worker \"<message>\"`.";
  const { h, tasks } = await taskFixture("running", {}, undefined, {}, () => ({
    steer: async () => ({ ok: false, steered: false, reason: "steer_unsupported", detail }),
  }));
  await expect(tasks.ask({ requestId: "req-refused", senderId: "operator", body: "Use the beta tag", task: { version: 1, ref: "parent", steer: true } }))
    .rejects.toThrow(detail);
  expect(h.runtime.peek().messages[taskMessageId("operator", "req-refused")]).toBeUndefined();
  expect(h.runtime.flightForInvocation("parent")?.state).toBe("running");
});

test("ask with ref + steer routes to the mid-turn steer handler without loosening non-steer followupAudience", async () => {
  const { h } = await taskFixture("running");
  const steered: Array<{ flightId: string; prompt: string; requester: unknown }> = [];
  const attribution = { actorId: "operator", rootActorId: "operator", source: "unverified" };
  const tasks = new BrokerTaskService({
    nodeId: "node",
    operatorActorId: "operator",
    snapshot: () => h.runtime.snapshot(),
    invocation: (id) => h.journal.getInvocation(id),
    flight: (id) => h.journal.getFlight(id),
    currentFlight: (id) => h.journal.getCurrentFlightForInvocation(id),
    openOperatorTasks: () => h.journal.openOperatorTasks(),
    postMessage: (message) => h.messages.postConversationMessage(message),
    recordFlight: (flight, eligible) => h.lifecycle.recordFlight(flight, eligible),
    accept: async () => { throw new Error("unexpected accept"); },
    steer: async (_invocation, flight, prompt, requester) => {
      steered.push({ flightId: flight.id, prompt, requester });
      return {
        ok: true,
        steered: true,
        method: "protocol:codex_turn_steer",
        transport: "codex_app_server",
      };
    },
  });

  // Normal non-steer ref on a running flight still fails closed via followupAudience.
  await expect(tasks.ask({
    requestId: "req-normal-ref",
    senderId: "operator",
    body: "Also check docs",
    task: { version: 1, ref: "parent" },
  })).rejects.toThrow("Follow-up not sent");

  // Explicit steer=true on a running flight routes through steer and records durable status.
  const receipt = await tasks.ask({
    requestId: "req-steer-1",
    senderId: "operator",
    body: "Prioritize the regression test",
    task: { version: 1, ref: "parent", steer: true },
    invocationMetadata: { attribution },
  });
  expect(receipt.accepted).toBe(true);
  expect(steered).toEqual([{ flightId: "flight-parent", prompt: "Prioritize the regression test", requester: attribution }]);
  const msg = h.runtime.peek().messages[taskMessageId("operator", "req-steer-1")];
  expect(msg?.metadata?.taskFollowup).toMatchObject({ steer: true, flightId: "flight-parent" });
  expect(msg?.metadata?.workerSteered).toBe(true);
  expect(msg?.metadata?.steerMethod).toBe("protocol:codex_turn_steer");
});
