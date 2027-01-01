import { Readable } from "node:stream";
import { describe, expect, test } from "bun:test";
import {
  CHECKPOINT_SCHEMA, deriveCheckpointMissingFlags, type ScoutCheckpoint,
  scoutBrokerPaths,
  type WorkItemRecord,
  type WorkSwarmPlanRequest,
  type WorkSwarmStatusResponse,
} from "@openscout/protocol";

import { createInMemoryControlRuntime } from "./broker.js";
import { joinBoard } from "./broker-boards.js";
import { boardTestStore } from "./test-support/board-store.js";
import { createBrokerHttpRouter } from "./broker-http-router.js";
import type { BrokerJournalEntry } from "./broker-mutations.js";
import { BrokerWorkLifecycleService, WorkLifecycleRegistry } from "./broker-work-lifecycles.js";

const paths = scoutBrokerPaths.v1;
const plan: WorkSwarmPlanRequest = {
  title: "Ship a change", actorId: "lead", requestId: "plan-1",
  tasks: [
    { key: "code", title: "Coder", lane: "core", contextPaths: ["src/input.ts"] },
    { key: "review", title: "Critic", lane: "core", needs: ["code"] },
  ],
};

function setup() {
  const runtime = createInMemoryControlRuntime({}, { localNodeId: "test" });
  const batches: BrokerJournalEntry[][] = [];
  const journal = { fail: false };
  const durableStore = boardTestStore(entries => {
    if (journal.fail) throw new Error("journal refused batch");
    batches.push(entries);
  });
  let id = 0;
  const clock = { now: 100_000 };
  const work = new BrokerWorkLifecycleService({
    registry: new WorkLifecycleRegistry(), durableStore, runtime,
    listWorkItems: () => Object.values(runtime.peek().collaborationRecords).filter((r): r is WorkItemRecord => r.kind === "work_item"),
    listEvents: () => [], childrenOf: () => [],
    operatorActorId: "operator", createId: prefix => `${prefix}-${++id}`, now: () => clock.now,
  });
  const card = (id: string) => joinBoard(work.board({}), runtime.peek(), () => new Map(), clock.now)
    .cards.find(c => c.workId === id)!;
  const route = createBrokerHttpRouter({
    host: "localhost", port: 1, runtime, brokerService: {}, workLifecycles: work,
  } as never);
  async function call(method: "GET" | "POST", url: string, payload?: unknown) {
    const request = Object.assign(Readable.from(payload === undefined ? [] : [Buffer.from(JSON.stringify(payload))]), {
      method, url, headers: { host: "localhost" }, transportContext: { transport: "loopback", operator: true } as const,
    });
    let status = 0;
    let body = "";
    await route(request, {
      writeHead(code: number) { status = code; },
      on() {},
      write(data) { body += data; },
      end(data = "") { body += data; },
    });
    return { status, body: JSON.parse(body) };
  }
  const post = (url: string, payload: unknown) => call("POST", url, payload);
  const status = async (rootWorkId: string) => (await call("GET", `${paths.workPlan}?workId=${rootWorkId}`)).body as WorkSwarmStatusResponse;
  async function claim(workId: string, actorId = "agent") {
    const { claim } = await work.claim({ workId, actorId });
    return { workId, actorId, leaseGeneration: claim!.leaseGeneration };
  }
  return { work, card, batches, call, post, status, claim, clock, journal };
}

function receipt(head: string, exitCode = 0, bound = true): ScoutCheckpoint {
  const subject: ScoutCheckpoint["subject"] = {
    vcs: "git", objectFormat: "sha1", head, base: null, remotes: [], branch: "main", dirty: !bound,
  };
  const checks: ScoutCheckpoint["checks"] = [
    { command: "bun test", cwd: "private-dir", revision: bound ? head : null, evidence: "observed", exitCode, durationMs: 341 },
    { command: "TOKEN=private-env bun test", cwd: ".", revision: bound ? head : null, evidence: "observed", exitCode: 0, durationMs: 38 },
  ];
  return {
    schema: CHECKPOINT_SCHEMA, createdAt: 99_000, subject, checks, assets: [],
    source: { kind: "session", harness: "codex", nativeSessionId: "private-id", model: null },
    note: "private-note", missing: deriveCheckpointMissingFlags(subject, checks),
  };
}

describe("work verification", () => {
  const a = "a".repeat(40);
  const b = "b".repeat(40);

  test("HTTP shows one task's checks, follows changes of head, and preserves older passes", async () => {
    const { work, claim, call, post, batches } = setup();
    const { tasks: [{ workId }] } = await work.planSwarm(plan);
    const path = paths.workCheckpoint + "?workId=" + workId;
    const read = async (checkpointId?: string) => {
      const result = await call("GET", path + (checkpointId ? "&checkpointId=" + checkpointId : ""));
      expect(result.status).toBe(200);
      return result.body;
    };
    expect(await read()).toMatchObject({ workId, basis: "unverified", history: [], selected: null });
    const lease = await claim(workId);
    const publish = { ...lease, summary: "private-summary", headCommit: a, verification: receipt(a, 2), requestId: "first" };
    const first = await post(paths.workCheckpoint, publish);
    expect(first.status).toBe(200);
    expect((await post(paths.workCheckpoint, publish)).body.idempotentReplay).toBe(true);
    const failed = await read();
    expect(failed.history).toHaveLength(1);
    expect(failed).toMatchObject({
      basis: "latest", laneHeadCommit: a, selected: {
        status: "failed", total: 2, failed: 1, unbound: 0, checks: [
          { label: "bun test", exitCode: 2, bound: true, durationMs: 341 },
          { label: "Check 2 (command withheld)", exitCode: 0 },
        ],
      },
    });
    expect(JSON.stringify(failed)).not.toContain("private-");
    const old = first.body.checkpoint.id;
    await work.checkpoint({ ...lease, summary: "Fix", headCommit: b, expectedHeadCommit: a });
    expect(await read()).toMatchObject({ basis: "earlier", laneHeadCommit: b, selected: { revision: a } });
    const latest = await work.checkpoint({ ...lease, summary: "Retest", headCommit: b, verification: receipt(b) });
    const n = batches.length;
    expect(await read()).toMatchObject({ basis: "latest", selected: { checkpointId: latest.checkpoint.id, status: "passed" } });
    expect(await read(old)).toMatchObject({ basis: "earlier", selected: { checkpointId: old, status: "failed" } });
    expect((await call("GET", path + "&checkpointId=unknown")).status).toBe(404);
    expect((await call("GET", paths.workCheckpoint + "?workId=missing")).status).toBe(404);
    expect(batches.length).toBe(n);
  });

  test("checks cannot silently follow a different lane head, a new lead or a dirty tree", async () => {
    const { work, claim } = setup();
    const { tasks: [coder, critic] } = await work.planSwarm(plan);
    const lease = await claim(coder.workId);
    const read = () => work.verification(coder.workId);
    await work.checkpoint({ ...lease, summary: "No revision", verification: receipt(a) });
    expect(read().basis).toBe("unknown");
    await work.checkpoint({ ...lease, summary: "Mismatch", headCommit: b, verification: receipt(a) });
    expect(read().basis).toBe("different_head");
    await work.checkpoint({ ...lease, summary: "Edits", headCommit: b, verification: receipt(b, 0, false) });
    expect(read().selected).toMatchObject({ status: "unbound", dirty: true, unbound: 2 });
    await work.checkpoint({ ...lease, summary: "Pass", headCommit: b, verification: receipt(b) });
    expect(read().basis).toBe("latest");
    await work.claim({ ...lease, action: "release" });
    const next = await claim(coder.workId, "next");
    await expect(work.checkpoint({ ...lease, summary: "Late", headCommit: a, verification: receipt(a) })).rejects.toThrow();
    await work.checkpoint({ ...next, summary: "Handoff" });
    expect(read().basis).toBe("earlier");
    await work.checkpoint({ ...next, summary: "Complete", headCommit: b, verification: receipt(b), status: "done" });
    const reviewer = await claim(critic.workId);
    await work.checkpoint({ ...reviewer, summary: "Changed", headCommit: a, expectedHeadCommit: b });
    expect(read()).toMatchObject({ basis: "different_head", laneHeadCommit: a, selected: { revision: b } });
  });
});

describe("native board swarm", () => {
  test("HTTP plans commit the entire graph once, even with concurrent retries", async () => {
    const { post, batches } = setup();
    for (const invalid of [{ needs: ["missing"] }, { needs: "code" }, { contextPaths: ["../outside"] }]) {
      const tasks = [plan.tasks[0], { ...plan.tasks[1], ...invalid }];
      expect((await post(paths.workPlan, { ...plan, tasks })).status).toBe(400);
    }
    expect(batches).toHaveLength(0);
    const [first, replay] = await Promise.all([post(paths.workPlan, plan), post(paths.workPlan, plan)]);
    expect(first.status).toBe(200);
    expect(replay).toEqual({ status: 200, body: { ...first.body, idempotentReplay: true } });
    const [coder, critic] = first.body.tasks;
    expect(first.body.readyWorkIds).toEqual([coder.workId]);
    expect(critic.needs).toEqual([coder.workId]);
    for (const change of [{ title: "Another" }, { conversationId: "other" }]) {
      expect(await post(paths.workPlan, { ...plan, ...change })).toMatchObject({
        status: 409, body: { code: "request_id_conflict" },
      });
    }
    expect(batches).toHaveLength(1);
    expect(batches[0].map(e => e.kind)).toEqual(Array(3).fill(["collaboration.record", "collaboration.event.record"]).flat());
    expect(await post(paths.workCheckpoint, { workId: "missing", summary: "test" })).toMatchObject({ status: 404 });
  });

  test("a failed journal append exposes no partial plan or downstream change", async () => {
    const { work, card, journal, claim } = setup();
    journal.fail = true;
    await expect(work.planSwarm(plan)).rejects.toThrow("journal refused batch");
    expect(work.board({}).items).toHaveLength(0);
    journal.fail = false;
    const { tasks: [coder, critic] } = await work.planSwarm(plan);
    const lease = await claim(coder.workId);
    journal.fail = true;
    await expect(work.checkpoint({ ...lease, status: "done", summary: "Ready" })).rejects.toThrow("journal refused batch");
    expect(card(coder.workId).swarm).toMatchObject({ readiness: "claimed", latestCheckpoint: null });
    expect(card(critic.workId).swarm!.readiness).toBe("waiting");
  });

  test("every claim path waits for the last dependency; done unblocks and discloses upstream context atomically", async () => {
    const { work, card, batches, claim, post } = setup();
    const { tasks: [coder, docs, critic] } = await work.planSwarm({
      ...plan, tasks: [plan.tasks[0], { key: "docs", title: "Docs" }, { ...plan.tasks[1], needs: ["code", "docs"] }],
    });
    const workId = critic.workId;
    expect(card(workId).swarm).toMatchObject({ readiness: "waiting", unmetNeeds: [coder.workId, docs.workId] });
    const forced = await work.claim({ workId, actorId: "operator", force: true });
    await work.claim({ workId, action: "release", actorId: "operator", leaseGeneration: forced.claim!.leaseGeneration });
    expect(card(workId)).toMatchObject({ state: "waiting", swarm: { readiness: "waiting" } });
    const docsDone = await work.checkpoint({ ...await claim(docs.workId), status: "done", summary: "Docs ready" });
    expect(docsDone.newlyReadyWorkIds).toEqual([]);
    const blocked = { workId, actorId: "critic" };
    const conflict = { code: "work_claim_unmet_needs", unmetNeeds: [coder.workId] };
    expect(await post(paths.workClaim, blocked)).toMatchObject({ status: 409, body: conflict });
    await expect(work.move({ ...blocked, to: "doing", claim: true })).rejects.toMatchObject({ conflict });
    await expect(work.update({ ...blocked, ownerId: "critic" })).rejects.toMatchObject({ conflict });

    const request = {
      ...await claim(coder.workId), status: "done" as const, summary: "Code ready", requestId: "cp-1",
      headCommit: "abc1234", branch: "feature", contextPaths: ["src/result.ts"], expectedHeadCommit: null,
    };
    expect(card(coder.workId)).toMatchObject({ state: "working", swarm: { readiness: "claimed" } });
    const result = await work.checkpoint(request);
    expect(result).toMatchObject({ claimReleased: true, newlyReadyWorkIds: [workId] });
    expect(batches.at(-1)).toHaveLength(4);
    const count = batches.length;
    expect(await post(paths.workCheckpoint, request)).toMatchObject({
      status: 200, body: { ...result, idempotentReplay: true },
    });
    expect(await post(paths.workCheckpoint, { ...request, summary: "Different" })).toMatchObject({
      status: 409, body: { code: "request_id_conflict" },
    });
    expect(batches).toHaveLength(count);
    expect(card(coder.workId).swarm).toMatchObject({
      readiness: "completed", attempts: [{ leaseGeneration: 1, outcome: "completed", checkpointId: result.checkpoint.id }],
    });
    expect(card(workId)).toMatchObject({ state: "open", swarm: { readiness: "ready", unmetNeeds: [], laneHeadCommit: "abc1234" } });
    expect(card(workId).swarm!.upstreamContext[0]).toMatchObject({
      workId: coder.workId, checkpointId: result.checkpoint.id, summary: "Code ready", branch: "feature",
      headCommit: "abc1234", contentSha256: result.checkpoint.contentSha256, contextPaths: ["src/input.ts", "src/result.ts"],
    });
    expect((await work.move({ ...blocked, to: "doing", claim: true })).applied).toBe(true);
    expect(card(workId).swarm!.attempts.at(-1)).toMatchObject({ actorId: "critic", outcome: "active" });
  });

  test("a Coder ↔ Critic cycle starts, then review explicitly reopens the completed Coder for a fresh attempt", async () => {
    const { work, card, claim } = setup();
    const graph = await work.planSwarm({
      ...plan, tasks: [{ ...plan.tasks[0], needs: ["review"] }, { ...plan.tasks[1], feedsBackTo: ["code"] }],
    });
    const [coder, critic] = graph.tasks.map(t => t.workId);
    expect(graph.backEdges).toEqual([`${critic}->${coder}`]);
    expect(graph.readyWorkIds).toEqual([coder]);
    expect(card(coder).swarm).toMatchObject({ readiness: "ready", loopTargets: [critic], unmetNeeds: [] });
    const first = await work.checkpoint({ ...await claim(coder), status: "done", summary: "Pass one" });
    expect(first.newlyReadyWorkIds).toEqual([critic]);
    const review = { ...await claim(critic), reopenFeedbackTargets: true, summary: "Fix edge case" };
    expect((await work.checkpoint(review)).reopenedFeedbackWorkIds).toEqual([]);
    const feedback = { ...review, status: "review" as const, requestId: "feedback" };
    const response = await work.checkpoint(feedback);
    expect(response.reopenedFeedbackWorkIds).toEqual([coder]);
    expect(card(critic).swarm!.attempts[0].endedAt).toBeDefined();
    await work.checkpoint({ ...review, status: "progress", summary: "Review resumed" });
    const resumed = card(critic).swarm!.attempts[0];
    expect(resumed.outcome).toBe("active");
    expect(resumed.endedAt).toBeUndefined();
    expect(await work.checkpoint(feedback)).toEqual({ ...response, idempotentReplay: true });
    expect(card(coder)).toMatchObject({ state: "open", swarm: { readiness: "ready" } });
    expect((await claim(coder)).leaseGeneration).toBe(2);
    expect(card(coder).swarm!.attempts.map(a => a.outcome)).toEqual(["completed", "active"]);
  });

  test("GET reads one plan's tasks in order, as claims and checkpoints move them", async () => {
    const { work, call, status, claim } = setup();
    const other = await work.planSwarm({ ...plan, requestId: "other" });
    const { rootWorkId, tasks: [coder, critic] } = await work.planSwarm({
      ...plan, tasks: [plan.tasks[0], { ...plan.tasks[1], needs: ["code", other.tasks[0].workId], feedsBackTo: ["code"] }],
    });
    const now = async () => (await status(rootWorkId)).tasks.map(task => task.readiness);
    expect(await status(rootWorkId)).toMatchObject({ rootWorkId, title: plan.title, tasks: [
      { key: "code", workId: coder.workId, readiness: "ready", unmetNeeds: [], summary: null },
      // A need outside the plan holds the task too.
      { key: "review", workId: critic.workId, readiness: "waiting", unmetNeeds: [coder.workId, other.tasks[0].workId] },
    ] });
    await work.checkpoint({ ...await claim(other.tasks[0].workId), status: "done", summary: "Other" });
    const lease = await claim(coder.workId);
    expect(await now()).toEqual(["claimed", "waiting"]);
    await work.checkpoint({ ...lease, status: "done", summary: "Pass one" });
    expect((await status(rootWorkId)).tasks[0]).toMatchObject({ readiness: "completed", summary: "Pass one" });
    expect(await now()).toEqual(["completed", "ready"]);
    await work.checkpoint({ ...await claim(critic.workId), status: "review", summary: "Fix it", reopenFeedbackTargets: true });
    expect(await now()).toEqual(["ready", "review"]);
    await work.checkpoint({ ...await claim(coder.workId), status: "failed", summary: "Stuck" });
    expect(await now()).toEqual(["failed", "review"]);
    // A task is not a plan.
    for (const workId of ["missing", "", coder.workId]) {
      expect(await call("GET", `${paths.workPlan}?workId=${workId}`)).toMatchObject({ status: 404 });
    }
  });

  test("an expired epoch cannot publish before or after the same actor reclaims", async () => {
    const { work, clock, claim, card, post } = setup();
    const { tasks: [coder] } = await work.planSwarm(plan);
    const stale = { ...await claim(coder.workId), summary: "Late" };
    clock.now += 86_400_001;
    expect(card(coder.workId).swarm!.readiness).toBe("ready");
    expect((await work.planSwarm(plan)).readyWorkIds).toEqual([coder.workId]);
    expect(await post(paths.workCheckpoint, stale)).toMatchObject({ status: 409, body: { code: "work_claim_not_held" } });
    const next = await claim(coder.workId);
    expect(await post(paths.workCheckpoint, stale)).toMatchObject({ status: 409, body: { code: "work_claim_stale_generation" } });
    expect(await post(paths.workCheckpoint, { ...next, summary: "Current", artifacts: [{ path: "../secret" }] })).toMatchObject({ status: 400 });
    expect(card(coder.workId).swarm).toMatchObject({
      latestCheckpoint: null, attempts: [{ outcome: "expired", leaseGeneration: 1 }, { outcome: "active", leaseGeneration: 2 }],
    });
  });

  test("releasing work restores readiness and a fresh lease supersedes a failed epoch", async () => {
    const { work, claim, card } = setup();
    const { tasks: [{ workId }] } = await work.planSwarm(plan);
    await work.claim({ ...await claim(workId), action: "release" });
    expect(card(workId)).toMatchObject({ state: "open", swarm: { readiness: "ready" } });
    expect((await work.planSwarm(plan)).readyWorkIds).toEqual([workId]);
    await work.checkpoint({ ...await claim(workId), status: "failed", summary: "Retry" });
    expect(card(workId).swarm!.readiness).toBe("failed");
    await claim(workId, "retry");
    expect(card(workId)).toMatchObject({ state: "working", swarm: { readiness: "claimed" } });
    expect((await work.planSwarm(plan)).readyWorkIds).toEqual([]);
  });

  test("receipt replay survives board history eviction without republishing an old head", async () => {
    const { work, claim, card, post, batches } = setup();
    const { tasks: [{ workId }] } = await work.planSwarm(plan);
    const lease = await claim(workId);
    const request = { ...lease, requestId: "first", summary: "Original", headCommit: "aaaaaaa" };
    const first = await work.checkpoint(request);
    for (let i = 0; i < 32; i++) {
      await work.checkpoint({ ...lease, requestId: "next-" + i, summary: "Next", headCommit: "bbbbbbb" });
    }
    const before = batches.length;
    expect(await work.checkpoint(request)).toEqual({ ...first, idempotentReplay: true });
    expect(await post(paths.workCheckpoint, { ...request, summary: "Different" })).toMatchObject({
      status: 409, body: { code: "request_id_conflict" },
    });
    expect(batches).toHaveLength(before);
    expect(card(workId).swarm!.laneHeadCommit).toBe("bbbbbbb");
  });

  test("lane CAS reports a null or current head and orders sibling publications within one clock tick", async () => {
    const { work, post, card, claim } = setup();
    const { tasks: [a, b] } = await work.planSwarm({ ...plan, tasks: [plan.tasks[0], { ...plan.tasks[1], needs: [] }] });
    const left = { ...await claim(a.workId), summary: "A", headCommit: "aaaaaaa" };
    const right = { ...await claim(b.workId), summary: "B", headCommit: "bbbbbbb" };
    const headConflict = (currentHeadCommit: string | null) => ({ status: 409, body: { code: "work_claim_head_conflict", currentHeadCommit } });
    expect(await post(paths.workCheckpoint, { ...left, expectedHeadCommit: "fffffff" })).toMatchObject(headConflict(null));
    const [winner, loser] = await Promise.all([
      work.checkpoint({ ...right, expectedHeadCommit: null }),
      post(paths.workCheckpoint, { ...left, expectedHeadCommit: null }),
    ]);
    expect(loser).toMatchObject(headConflict(winner.checkpoint.headCommit));
    const next = await work.checkpoint({ ...left, expectedHeadCommit: right.headCommit });
    expect(next.checkpoint.parentCheckpointId).toBeNull();
    expect(card(b.workId).swarm!.laneHeadCommit).toBe(left.headCommit);
    const progress = await work.checkpoint({ ...left, headCommit: null, expectedHeadCommit: left.headCommit });
    expect(progress.checkpoint.parentCheckpointId).toBe(next.checkpoint.id);
  });
});
