import { reconcileRunWrite } from "./work-run.js";
import { projectWorkFlight } from "./broker-failed-work.js";
import { planDoneWorkItem } from "./broker-task-ready.js";
import { contractedWork, probe } from "./test-helpers/contracted-work.js";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CHECKPOINT_SCHEMA, runContractProbeKey,
  WORK_REVISION_METADATA_KEY,
  workClaimOf,
  workPlacementOf,
  workRevisionOf,
  type CollaborationEvent,
  type CollaborationRecord,
  type FlightRecord,
  type WorkItemRecord,
} from "@openscout/protocol";

import { createInMemoryControlRuntime } from "./broker.js";
import type { BrokerJournalEntry } from "./test-helpers/spine-fixture.js";
import { TestWriter } from "./test-helpers/spine-fixture.js";
import { BrokerRequestReceipts } from "./broker-request-receipts.js";
import { WorkClaimConflictError } from "./broker-work-claims.js";
import { BrokerWorkLifecycleService, WorkLifecycleRegistry } from "./broker-work-lifecycles.js";
import { WorkUpdateConflictError, reconcileWorkRevisionOnWrite } from "./broker-work-update.js";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function workItem(input: Partial<WorkItemRecord> = {}): WorkItemRecord {
  return {
    id: "work-1",
    kind: "work_item",
    title: "Ship atomic work update",
    summary: "Initial summary",
    createdById: "operator",
    ownerId: "agent-a",
    nextMoveOwnerId: "agent-a",
    state: "open",
    acceptanceState: "none",
    createdAt: 100,
    updatedAt: 100,
    ...input,
  };
}

async function setup(options: {
  records?: CollaborationRecord[];
  latestFlightByWork?: Record<string, FlightRecord>;
  withReceipts?: boolean;
  yieldOnCommit?: boolean;
} = {}) {
  const runtime = createInMemoryControlRuntime({}, { localNodeId: "node-1" });
  for (const record of options.records ?? [workItem()]) {
    await runtime.upsertCollaboration(record);
  }
  const events: CollaborationEvent[] = [];
  const batches: BrokerJournalEntry[][] = [];
  let failNextAppend = false;

  const durableStore = new TestWriter({
    journal: {
      async appendEntries(entries: BrokerJournalEntry[]) {
        if (options.yieldOnCommit) {
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        if (failNextAppend) {
          failNextAppend = false;
          throw new Error("injected journal write failure");
        }
        batches.push([...entries]);
        for (const entry of entries) {
          if (entry.kind === "collaboration.event.record") {
            events.push(entry.event);
          }
        }
        return entries;
      },
    },
    projection: { async applyEntries() { return []; } },
    threadEvents: { publish() {} },
  });

  let receiptsDir: string | undefined;
  let requestReceipts: BrokerRequestReceipts | undefined;
  if (options.withReceipts) {
    receiptsDir = mkdtempSync(join(tmpdir(), "scout-work-update-receipts-"));
    tempDirs.push(receiptsDir);
    requestReceipts = new BrokerRequestReceipts(receiptsDir);
  }

  let seq = 0;
  const clock = { now: 10_000 };
  const service = new BrokerWorkLifecycleService({
    registry: new WorkLifecycleRegistry(),
    durableStore,
    runtime,
    listEvents: ({ recordId }) =>
      events
        .filter((e) => !recordId || e.recordId === recordId)
        .sort((a, b) => b.at - a.at),
    listWorkItems: () =>
      Object.values(runtime.peek().collaborationRecords).filter(
        (r): r is WorkItemRecord => r.kind === "work_item",
      ),
    childrenOf: (recordId) =>
      Object.values(runtime.peek().collaborationRecords).filter((r) => r.parentId === recordId),
    latestFlightForWork: (workId) => options.latestFlightByWork?.[workId],
    requestReceipts,
    createId: (prefix) => `${prefix}-${++seq}`,
    operatorActorId: "operator",
    now: () => (clock.now += 100),
  });

  const item = (id = "work-1") => runtime.collaborationRecord(id) as WorkItemRecord;
  return {
    runtime,
    durableStore,
    service,
    events,
    batches,
    item,
    clock,
    requestReceipts,
    receiptsDir,
    failNextAppend: () => { failNextAppend = true; },
  };
}

async function updateConflictOf(promise: Promise<unknown>): Promise<WorkUpdateConflictError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(WorkUpdateConflictError);
    return error as WorkUpdateConflictError;
  }
  throw new Error("expected a WorkUpdateConflictError");
}

describe("runtime-owned work_update", () => {
  test("commits record update and collaboration event atomically in one journal batch", async () => {
    const { service, events, batches, item } = await setup();
    const res = await service.update({
      workId: "work-1",
      actorId: "agent-a",
      state: "working",
      summary: "In progress",
      expectedRevision: 0,
      source: "scout-mcp",
    });

    expect(res.ok).toBe(true);
    expect(res.revision).toBe(1);
    expect(res.record.state).toBe("working");
    expect(res.record.summary).toBe("In progress");
    expect(workRevisionOf(item())).toBe(1);
    expect(res.event.kind).toBe("claimed");
    expect(res.event.summary).toBe("In progress");
    expect(events).toHaveLength(1);
    expect(batches).toHaveLength(1);
    expect(batches[0]!.map((entry) => entry.kind)).toEqual([
      "collaboration.record",
      "collaboration.event.record",
    ]);
  });

  test("failed journal batch leaves neither record nor event applied", async () => {
    const { service, events, batches, item, failNextAppend } = await setup();
    failNextAppend();

    await expect(
      service.update({
        workId: "work-1",
        actorId: "agent-a",
        state: "working",
        summary: "Should not land",
      }),
    ).rejects.toThrow("injected journal write failure");

    expect(item().state).toBe("open");
    expect(item().summary).toBe("Initial summary");
    expect(workRevisionOf(item())).toBe(0);
    expect(events).toHaveLength(0);
    expect(batches).toHaveLength(0);
  });

  test("stale expectedRevision cannot overwrite a newer lifecycle state after move or update", async () => {
    const { service, events, item } = await setup({
      records: [workItem({ state: "working" })],
    });

    // Item advances via lifecycle move to done.
    const moved = await service.move({ workId: "work-1", to: "done", actorId: "agent-a" });
    expect(moved.applied).toBe(true);
    expect(item().state).toBe("done");
    expect(workRevisionOf(item())).toBe(1);
    const eventsAfterMove = events.length;

    // A stale client holding revision 0 tries to edit the title.
    const conflict = await updateConflictOf(
      service.update({
        workId: "work-1",
        actorId: "agent-a",
        title: "Stale title",
        expectedRevision: 0,
      }),
    );

    expect(conflict.status).toBe(409);
    expect(conflict.conflict).toMatchObject({
      code: "work_update_stale_revision",
      workId: "work-1",
      currentState: "done",
      currentRevision: 1,
      expectedRevision: 0,
    });
    expect(item().title).toBe("Ship atomic work update");
    expect(item().state).toBe("done");
    expect(events).toHaveLength(eventsAfterMove);
  });

  test("stale update without expectedRevision cannot reopen finished work or wipe completion timestamps", async () => {
    const completedAt = 5_000;
    const { service, events, item } = await setup({
      records: [
        workItem({
          state: "done",
          summary: "Finished result from run",
          completedAt,
          updatedAt: completedAt,
          metadata: { [WORK_REVISION_METADATA_KEY]: 2 },
        }),
      ],
    });

    // Stale transition trying to move finished work back to working is rejected.
    const conflict = await updateConflictOf(
      service.update({
        workId: "work-1",
        actorId: "agent-a",
        state: "working",
        summary: "Stale in-progress summary",
      }),
    );
    expect(conflict.status).toBe(409);
    expect(conflict.conflict).toMatchObject({
      code: "work_update_terminal_reopen",
      workId: "work-1",
      currentState: "done",
      currentRevision: 2,
    });
    expect(item().state).toBe("done");
    expect(item().summary).toBe("Finished result from run");
    expect(item().completedAt).toBe(completedAt);
    expect(events).toHaveLength(0);

    // A title-only patch on the finished item preserves done state, newer summary, and completedAt.
    const edited = await service.update({
      workId: "work-1",
      actorId: "agent-a",
      title: "Clarified finished title",
    });
    expect(edited.record.title).toBe("Clarified finished title");
    expect(edited.record.state).toBe("done");
    expect(edited.record.summary).toBe("Finished result from run");
    expect(edited.record.completedAt).toBe(completedAt);
    expect(edited.revision).toBe(3);
  });

  test("fences lifecycle transitions on task-owned work while allowing content-only edits", async () => {
    const flight: FlightRecord = {
      id: "flight-1",
      invocationId: "inv-1",
      requesterId: "operator",
      targetAgentId: "agent-a",
      state: "running",
      startedAt: 500,
    };
    const { service, events, item } = await setup({
      records: [
        workItem({
          state: "working",
          acceptanceState: "pending",
          requestedById: "operator",
          metadata: { deliveryRequestId: "deliver-1" },
        }),
      ],
      latestFlightByWork: { "work-1": flight },
    });

    // Attempting to change state on a task-owned item is fenced.
    const stateConflict = await updateConflictOf(
      service.update({
        workId: "work-1",
        actorId: "agent-a",
        state: "done",
        summary: "Trying to close directly",
      }),
    );
    expect(stateConflict.status).toBe(409);
    expect(stateConflict.conflict).toMatchObject({
      code: "work_update_task_owned",
      workId: "work-1",
      currentState: "working",
      taskInvocationId: "inv-1",
      taskFlightId: "flight-1",
    });
    expect(item().state).toBe("working");
    expect(events).toHaveLength(0);

    // Attempting to change acceptanceState on a task-owned item is also fenced.
    const acceptanceConflict = await updateConflictOf(
      service.update({
        workId: "work-1",
        actorId: "operator",
        acceptanceState: "accepted",
      }),
    );
    expect(acceptanceConflict.conflict.code).toBe("work_update_task_owned");
    expect(item().acceptanceState).toBe("pending");
    expect(events).toHaveLength(0);

    // Content-only edit (labels/title) succeeds and preserves task metadata and lifecycle state.
    const contentEdit = await service.update({
      workId: "work-1",
      actorId: "agent-a",
      title: "Updated title only",
      labels: ["p1"],
    });
    expect(contentEdit.record.title).toBe("Updated title only");
    expect(contentEdit.record.labels).toEqual(["p1"]);
    expect(contentEdit.record.state).toBe("working");
    expect(contentEdit.record.metadata?.deliveryRequestId).toBe("deliver-1");
    expect(events).toHaveLength(1);
  });

  test("serializes concurrent updates under runWrite so only one expectedRevision succeeds", async () => {
    const { service, events, batches, item } = await setup({ yieldOnCommit: true });

    const results = await Promise.allSettled([
      service.update({ workId: "work-1", actorId: "agent-a", title: "Edit A", expectedRevision: 0 }),
      service.update({ workId: "work-1", actorId: "agent-b", title: "Edit B", expectedRevision: 0 }),
    ]);

    const won = results.filter((r) => r.status === "fulfilled");
    const lost = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect(lost[0]!.reason).toBeInstanceOf(WorkUpdateConflictError);
    expect((lost[0]!.reason as WorkUpdateConflictError).conflict.code).toBe("work_update_stale_revision");
    expect(workRevisionOf(item())).toBe(1);
    expect(events).toHaveLength(1);
    expect(batches).toHaveLength(1);
  });

  test("reconciles claims atomically inside work_update and refuses stolen claims with zero writes", async () => {
    const { service, events, batches, item } = await setup({
      records: [workItem({ state: "open", ownerId: "planner", nextMoveOwnerId: "planner" })],
    });

    const taken = await service.update({
      workId: "work-1",
      actorId: "agent-a",
      ownerId: "agent-a",
      state: "working",
      sessionAddress: "sess.aaaaaaaaaaaa",
    });
    expect(taken.claimRecorded).toBe(true);
    expect(item().ownerId).toBe("agent-a");
    expect(item().nextMoveOwnerId).toBe("agent-a");
    expect(workClaimOf(item())).toMatchObject({
      claimantId: "agent-a",
      sessionAddress: "sess.aaaaaaaaaaaa",
      leaseGeneration: 1,
    });
    expect(events.map((e) => e.kind)).toEqual(["claimed"]);
    expect(batches).toHaveLength(1);

    // Another agent cannot steal the actively claimed work item.
    await expect(
      service.update({
        workId: "work-1",
        actorId: "agent-b",
        ownerId: "agent-b",
        state: "working",
      }),
    ).rejects.toBeInstanceOf(WorkClaimConflictError);
    expect(item().ownerId).toBe("agent-a");
    expect(batches).toHaveLength(1);

    // Holder can hand off ownership, releasing the active claim atomically.
    const handedOff = await service.update({
      workId: "work-1",
      actorId: "agent-a",
      ownerId: "agent-b",
      nextMoveOwnerId: "agent-b",
      sessionAddress: "sess.aaaaaaaaaaaa",
    });
    expect(handedOff.record.ownerId).toBe("agent-b");
    expect(workClaimOf(item())).toBeUndefined();
    expect(events.at(-1)?.kind).toBe("handoff");
  });

  test("requestId idempotency replays committed updates, rejects content drift, and does not poison on conflict", async () => {
    const { service, events, batches, item } = await setup({ withReceipts: true });

    // Pre-effect conflict does NOT poison the request key as unknown.
    await updateConflictOf(
      service.update({
        workId: "work-1",
        actorId: "agent-a",
        title: "Wrong revision",
        expectedRevision: 9,
        requestId: "req-conflict",
      }),
    );
    await updateConflictOf(
      service.update({
        workId: "work-1",
        actorId: "agent-a",
        title: "Wrong revision",
        expectedRevision: 9,
        requestId: "req-conflict",
      }),
    );
    expect(events).toHaveLength(0);

    // First valid update commits once at revision 1.
    const first = await service.update({
      workId: "work-1",
      actorId: "agent-a",
      state: "working",
      summary: "Started work",
      expectedRevision: 0,
      requestId: "req-1",
    });
    expect(first.revision).toBe(1);
    expect(events).toHaveLength(1);
    expect(batches).toHaveLength(1);

    // Exact retry with the same requestId (even though expectedRevision=0 is now behind revision=1!)
    // replays the committed response without advancing revision or appending a second event.
    const replay = await service.update({
      workId: "work-1",
      actorId: "agent-a",
      state: "working",
      summary: "Started work",
      expectedRevision: 0,
      requestId: "req-1",
    });
    expect(replay).toEqual(first);
    expect(workRevisionOf(item())).toBe(1);
    expect(events).toHaveLength(1);
    expect(batches).toHaveLength(1);

    // Reusing the same requestId with different patch content is rejected.
    await expect(
      service.update({
        workId: "work-1",
        actorId: "agent-a",
        state: "working",
        summary: "Different summary",
        expectedRevision: 0,
        requestId: "req-1",
      }),
    ).rejects.toThrow("request id already assigned to different content");
    expect(events).toHaveLength(1);
  });

  test("recovers an unknown receipt from committed journal event without duplicating writes", async () => {
    const { service, events, batches } = await setup({ withReceipts: true });

    // First commit succeeds (simulating that journal committed the event).
    const committed = await service.update({
      workId: "work-1",
      actorId: "agent-a",
      state: "working",
      summary: "Committed before crash",
      expectedRevision: 0,
      requestId: "req-recover",
    });
    expect(batches).toHaveLength(1);
    expect(events).toHaveLength(1);

    // Simulate a fresh receipt ledger that still sees an unsettled "unknown" reservation
    // for the same requestId (as if the process crashed after journal commit, before saving "done").
    const crashDir = mkdtempSync(join(tmpdir(), "scout-work-update-crash-"));
    tempDirs.push(crashDir);
    const crashedLedger = new BrokerRequestReceipts(crashDir);
    await expect(
      crashedLedger.run("agent-a", "req-recover", "work_update", {
        workId: "work-1",
        actorId: "agent-a",
        state: "working",
        summary: "Committed before crash",
        expectedRevision: 0,
      }, async () => {
        throw new Error("simulated crash before done receipt");
      }),
    ).rejects.toThrow("simulated crash before done receipt");

    // Retrying through service.update with the crashed ledger reconciles from the committed event!
    const recovered = await service.update(
      {
        workId: "work-1",
        actorId: "agent-a",
        state: "working",
        summary: "Committed before crash",
        expectedRevision: 0,
        requestId: "req-recover",
      },
      { requestReceipts: crashedLedger },
    );
    expect(recovered.workId).toBe(committed.workId);
    expect(recovered.revision).toBe(committed.revision);
    expect(recovered.event.id).toBe(committed.event.id);
    expect(batches).toHaveLength(1);
    expect(events).toHaveLength(1);
  });

  test("protects runtime-owned metadata keys from caller overwrite and keeps workRevision monotonic", async () => {
    const { service, item } = await setup({
      records: [
        workItem({
          state: "working",
          metadata: {
            [WORK_REVISION_METADATA_KEY]: 4,
            workPlacement: {
              lifecycleId: "scout.default",
              lifecycleVersion: 1,
              station: "doing",
              revision: 2,
              movedAt: 500,
            },
            lastFlightId: "flight-99",
            custom: "keep",
          },
        }),
      ],
    });

    const updated = await service.update({
      workId: "work-1",
      actorId: "agent-a",
      metadata: {
        workRevision: 0,
        workPlacement: { station: "backlog", revision: 0 },
        lastFlightId: "forged",
        workClaim: { claimantId: "forged", leaseExpiresAt: 999_999_999 },
        note: "allowed",
      },
    });

    expect(updated.revision).toBe(5);
    expect(workRevisionOf(item())).toBe(5);
    expect(workPlacementOf(item())).toMatchObject({ station: "doing", revision: 2 });
    expect(item().metadata?.lastFlightId).toBe("flight-99");
    expect(workClaimOf(item())).toBeUndefined();
    expect(item().metadata?.custom).toBe("keep");
    expect(item().metadata?.note).toBe("allowed");

    // Lower-level collaboration upsert reconciliation also keeps workRevision monotonic.
    const raw = reconcileWorkRevisionOnWrite(item(), {
      ...item(),
      metadata: { workRevision: 1 },
    });
    expect(workRevisionOf(raw)).toBe(5);
  });
});

describe("contracted work completion", () => {
  test("refuses red or unaccepted work without a write, then retries the same request after a bound check", async () => {
    const work = contractedWork();
    const check = { kind: "check", command: "bun test" } as const;
    work.runContract.doneWhen = [check];
    const { service, item, batches } = await setup({ records: [work], withReceipts: true });
    const workId = work.id;
    let head = "a".repeat(40);
    const publish = (exitCode: number, revision: string | null = head) => service.checkpoint({
      workId, actorId: "agent-a", leaseGeneration: 1, status: "handoff", summary: "Tested", headCommit: head,
      verification: {
        schema: CHECKPOINT_SCHEMA, createdAt: 1000, assets: [], source: null, note: null, missing: revision ? ["base_unknown"] : ["base_unknown", "check_unbound"],
        subject: { vcs: "git", objectFormat: "sha1", head, base: null, remotes: [], branch: "topic", dirty: false },
        checks: [{ command: check.command, cwd: ".", exitCode, revision, evidence: "observed", durationMs: 10 }],
      },
    });
    await service.claim({ workId, actorId: "agent-a" });
    await publish(1);
    const request = { workId, actorId: "operator", state: "done", acceptanceState: "accepted", requestId: "finish" } as const;
    const red = { code: "probe_not_succeeded", probeKey: runContractProbeKey(check), state: "failed" };
    const pending = { code: "acceptance_not_granted", acceptanceState: "pending" };
    const count = batches.length;
    await expect(service.update(request)).rejects.toMatchObject({ code: "run_done_refused", refusals: [red] });
    await expect(service.move({ workId, actorId: "agent-a", to: "done" })).rejects.toMatchObject({
      status: 409, code: "run_done_refused", refusals: [red, pending],
    });
    expect(batches).toHaveLength(count);
    expect(item().state).toBe("working");
    await publish(0, null);
    await expect(service.update(request)).rejects.toMatchObject({ refusals: [{ ...red, state: "pending" }] });
    await publish(0);
    await expect(service.update({ workId, state: "done", actorId: "operator" })).rejects.toMatchObject({ refusals: [pending] });
    await expect(service.update({ ...request, actorId: "reviewer" })).rejects.toMatchObject({
      refusals: [{ code: "accepted_by_non_requester", acceptedById: "reviewer" }],
    });
    await service.update({ workId, actorId: "operator", acceptanceState: "accepted" });
    await publish(0);
    expect(item().acceptanceState).toBe("accepted");
    head = "b".repeat(40);
    await publish(0);
    expect(item().acceptanceState).toBe("pending");
    await expect(service.update({ workId, actorId: "agent-a", state: "done" })).rejects.toMatchObject({ refusals: [pending] });
    const result = await service.update(request);
    expect(result.record).toMatchObject({ state: "done", acceptanceState: "accepted",
      metadata: { runState: { acceptedHead: head } } });
    expect((await service.update(request)).revision).toBe(result.revision);
  });

  test("metadata cannot forge tracker evidence or requester acceptance; a genuine acceptance survives a mover", async () => {
    const work = contractedWork();
    const workId = work.id;
    const key = runContractProbeKey(probe);
    const held = { ...work, metadata: { planIntegrationReady: false } };
    expect(reconcileRunWrite(held, { ...work, metadata: { planIntegrationReady: true } })).toMatchObject({
      metadata: { planIntegrationReady: false },
    });
    expect(reconcileRunWrite(held, { ...work, metadata: { planIntegrationReady: true } }, true)).toMatchObject({
      metadata: { planIntegrationReady: true },
    });
    const forged = { runState: { acceptedById: "operator", probeResults: { [key]: { state: "succeeded" } } } };
    const { service, runtime, item } = await setup({ records: [work] });
    await service.update({ workId, actorId: "agent-a", metadata: forged });
    await expect(service.update({ workId, actorId: "agent-a", state: "done" })).rejects.toMatchObject({
      refusals: [
        { code: "probe_not_succeeded", probeKey: key, state: "failed" },
        { code: "acceptance_not_granted", acceptanceState: "pending" },
      ],
    });
    expect(() => reconcileRunWrite(work, { ...work, state: "done", metadata: forged })).toThrow("run_done_refused");
    expect(reconcileRunWrite(work, { ...work, runContract: undefined })).toMatchObject({ runContract: work.runContract });
    expect(() => reconcileRunWrite(work, { ...work, runContract: undefined, state: "done" })).toThrow("run_done_refused");
    expect(projectWorkFlight({ ...work, acceptanceState: "none" }, { state: "completed" } as FlightRecord, 200).state).toBe("review");
    expect(() => planDoneWorkItem(work, { now: 200, actorId: "operator" })).toThrow("run_done_refused");
    await runtime.upsertCollaboration({ ...item(), metadata: { runState: { probeResults: { [key]: { state: "succeeded" } } } } });
    await service.update({ workId, actorId: "operator", acceptanceState: "accepted" });
    await service.move({ workId, actorId: "agent-a", to: "done" });
    expect(item()).toMatchObject({ state: "done", acceptanceState: "accepted" });
  });

  test("a requester cannot pre-approve a task with failed probes", async () => {
    const work = contractedWork();
    work.state = "review";
    work.metadata = { ...work.metadata, deliveryRequestId: "task" };
    const { service, item } = await setup({ records: [work] });
    await expect(service.update({ actorId: "operator", workId: work.id, acceptanceState: "accepted" }))
      .rejects.toMatchObject({ code: "run_done_refused", refusals: [{ code: "probe_not_succeeded" }] });
    expect(item().acceptanceState).toBe("pending");
    expect(() => planDoneWorkItem(item(), { actorId: "operator", now: 300 })).toThrow("run_done_refused");
  });

  test("uncontracted work still finishes without evidence or acceptance", async () => {
    const { service } = await setup();
    const { record } = await service.update({ workId: "work-1", actorId: "agent-a", state: "done" });
    expect(record).toMatchObject({ state: "done", acceptanceState: "none" });
  });
});
