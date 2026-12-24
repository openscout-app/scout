import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeSwarmBackEdges, type CollaborationEvent, type WorkItemRecord } from "@openscout/protocol";
import { openSpineKernel, type SpineKernel } from "./index.js";
import { SpineWriter } from "./writer.js";
import {
  computeWorkIntentHash,
  decodeWorkEvent,
  decodeWorkRead,
  encodeWorkEvent,
  encodeWorkRecord,
  readWorkRow,
  WorkCommitError,
  type WorkRead,
} from "./work-codec.js";
import {
  applyWorkMigrationPreflight,
  executeWorkCommit,
  readWorkMigrationState,
  recordWorkLegacyMapping,
  workFeedbackReopenEventId,
  type WorkCommit,
} from "./work-commit.js";
import {
  classifyWorkGraph,
  computeWorkBackEdges,
  planFeedbackReopen,
  renderWorkGraph,
  validateWorkGraph,
  type WorkGraphNode,
} from "./work-graph.js";

const NODE = "node_work_test";
const dirs: string[] = [];
const kernels: SpineKernel[] = [];

afterEach(() => {
  for (const kernel of kernels.splice(0)) kernel.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeKernel(): { kernel: SpineKernel; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "scout-spine-work-commit-"));
  dirs.push(dir);
  const dbPath = join(dir, "spine.sqlite");
  const kernel = openSpineKernel({ dbPath, nodeId: NODE, readerPoolSize: 1 });
  kernels.push(kernel);
  return { kernel, dbPath };
}

function work(id: string, overrides: Partial<WorkItemRecord> = {}): WorkItemRecord {
  return {
    id,
    kind: "work_item",
    title: `Work ${id}`,
    createdById: "operator",
    state: "open",
    acceptanceState: "none",
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

function swarmNode(rootWorkId: string, key: string, needs: string[] = [], feedsBackTo: string[] = []) {
  return { workSwarmNode: { rootWorkId, key, lane: null, stage: null, needs, feedsBackTo, contextPaths: [] } };
}

function event(id: string, recordId: string, at: number, kind: CollaborationEvent["kind"] = "created"): CollaborationEvent {
  return { id, recordId, recordKind: "work_item", kind, actorId: "operator", at };
}

const logCount = (kernel: SpineKernel) =>
  kernel.writer.db.query<{ n: number }>("SELECT COUNT(*) AS n FROM log").get()!.n;

function richRecord(): WorkItemRecord {
  return work("w_rich", {
    summary: "Ship the codec",
    requestedById: "agent.lead",
    ownerId: "agent.builder",
    nextMoveOwnerId: "agent.builder",
    conversationId: "conv_1",
    parentId: "w_root",
    priority: "high",
    labels: ["spine", "phase2"],
    relations: [
      { kind: "depends_on", targetId: "w_other" },
      { kind: "blocks", targetId: "w_third", metadata: { note: "data only" } },
    ],
    state: "working",
    startedAt: 1_100,
    updatedAt: 1_200,
    progress: { completedSteps: 1, totalSteps: 3, summary: "codec drafted" },
    externalContext: {
      source: { adapterId: "linear", instanceId: "acme", workItemId: "LIN-7", url: "https://example.test/LIN-7" },
      observedAt: 1_150,
      board: { id: "board_1", column: { id: "col_doing" } },
    },
    runContract: { version: "scout.run-contract/v1", stop: { kind: "condition", label: "tests pass" } } as never,
    metadata: {
      workPlacement: { boardId: "board_1", columnId: "col_doing", revision: 4 },
      workRevision: 5,
      workEvidenceLinks: [{ kind: "pr", url: "https://example.test/pr/1" }],
      workAttempts: [{ leaseGeneration: 1, actorId: "agent.builder", startedAt: 1_100, outcome: "active" }],
      workCheckpointReceipts: [{ requestId: "r1", checkpointId: "ck_1", requestSha256: "a".repeat(64) }],
      workSwarm: { version: 1, leadActorId: "agent.lead", deputizeLead: false, parentWorkId: null, taskWorkIds: ["w_c", "w_a", "w_b"] },
      ...swarmNode("w_root", "rich", ["w_a", "w_b"], ["w_c"]),
    },
  });
}

describe("work codec", () => {
  test("round-trips every work field and moves only node edges to edge sets", () => {
    const record = richRecord();
    const { work: stored, edges } = encodeWorkRecord(record, { authorityNodeId: NODE, shareMode: "shared" });
    expect(edges).toEqual({ needs: ["w_a", "w_b"], feedsBackTo: ["w_c"] });
    expect(stored).toMatchObject({ id: "w_rich", authorityNodeId: NODE, shareMode: "shared", status: "working", conversationId: "conv_1", updatedAt: 1_200 });
    expect(stored.data.state).toBeUndefined();
    expect(stored.data.status).toBe("working");
    const node = (stored.data.metadata as Record<string, Record<string, unknown>>).workSwarmNode!;
    expect(node.needs).toBeUndefined();
    expect(node.feedsBackTo).toBeUndefined();
    expect(node.rootWorkId).toBe("w_root");
    expect(stored.data.relations).toEqual(record.relations);
    expect((stored.data.metadata as Record<string, { taskWorkIds: string[] }>).workSwarm!.taskWorkIds).toEqual(["w_c", "w_a", "w_b"]);

    const read: WorkRead = { ...stored.data, rev: 3, needs: ["w_a", "w_b"], feedsBackTo: ["w_c"] };
    const decoded = decodeWorkRead(read);
    expect(decoded.record).toEqual(record);
    expect(decoded).toMatchObject({ rev: 3, authorityNodeId: NODE, shareMode: "shared" });
  });

  test("edge sets are canonical sets and relations never become edges", () => {
    const record = work("w", {
      relations: [{ kind: "depends_on", targetId: "x" }],
      metadata: swarmNode("root", "k", ["b", "a", "b"], []),
    });
    expect(encodeWorkRecord(record, { authorityNodeId: NODE }).edges).toEqual({ needs: ["a", "b"], feedsBackTo: [] });
    expect(encodeWorkRecord(work("plain", { relations: [{ kind: "depends_on", targetId: "x" }] }), { authorityNodeId: NODE }).edges).toEqual({});
  });

  test("events store recordId as workId and at as createdAt, and read back", () => {
    const original: CollaborationEvent = { ...event("evt_1", "w", 1_234, "progressed"), summary: "half", metadata: { step: 2 } };
    const stored = encodeWorkEvent(original);
    expect(stored).toMatchObject({ id: "evt_1", workId: "w", createdAt: 1_234 });
    expect(stored.data).not.toHaveProperty("recordId");
    expect(stored.data).not.toHaveProperty("at");
    expect(decodeWorkEvent(stored.data)).toEqual(original);
  });

  test("rejects top-level edges, stored fields and non-work records", () => {
    const fail = (record: unknown) => () => encodeWorkRecord(record as WorkItemRecord, { authorityNodeId: NODE });
    expect(fail({ ...work("w"), needs: ["a"] })).toThrow(/top-level needs/);
    expect(fail({ ...work("w"), feedsBackTo: [] })).toThrow(/top-level feedsBackTo/);
    expect(fail({ ...work("w"), status: "open" })).toThrow(/stored field status/);
    expect(fail({ ...work("w"), kind: "question" })).toThrow(/kind "work_item"/);
    expect(fail({ ...work("w"), state: "answered" })).toThrow(/unknown state/);
    expect(fail(work("w", { metadata: swarmNode("r", "k", ["a", ""]) }))).toThrow(WorkCommitError);
  });

  test("intent hash ignores key order and undefined members, and differs on intent", () => {
    const a = computeWorkIntentHash({ op: "update", workId: "w", patch: { state: "done", summary: undefined } });
    const b = computeWorkIntentHash({ patch: { state: "done" }, workId: "w", op: "update" });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(computeWorkIntentHash({ op: "update", workId: "w", patch: { state: "review" } })).not.toBe(a);
    expect(() => computeWorkIntentHash({ at: Number.NaN })).toThrow(/finite/);
    expect(() => computeWorkIntentHash(undefined)).toThrow(/intent/);
  });
});

function create(kernel: SpineKernel, records: WorkItemRecord[], options: Partial<WorkCommit> & { events?: Record<string, CollaborationEvent[]> } = {}) {
  return executeWorkCommit(kernel.writer.db, {
    requesterId: "agent.lead",
    idem: options.idem ?? `create:${records.map((r) => r.id).join(",")}`,
    intent: options.intent ?? { op: "create", ids: records.map((r) => r.id) },
    ts: options.ts ?? 5_000,
    changes: records.map((record) => ({ record, expectedRev: 0, events: options.events?.[record.id] })),
  });
}

describe("work.commit", () => {
  test("creates work, edges and events in one transaction the Spine reader serves", () => {
    const { kernel } = makeKernel();
    const record = richRecord();
    const before = logCount(kernel);
    const result = create(kernel, [work("w_a"), record], { events: { w_rich: [event("evt_c", "w_rich", 1_000)] } });
    expect(result).toMatchObject({
      replayed: false,
      works: [{ id: "w_a", rev: 1, changed: true, created: true }, { id: "w_rich", rev: 1, changed: true, created: true }],
      eventIds: ["evt_c"],
      reopenedWorkIds: [],
    });
    const logs = kernel.writer.db.query<{ seq: number; coll: string; id: string; rev: number; idem: string | null }>(
      "SELECT seq, coll, id, rev, idem FROM log ORDER BY seq",
    ).all().slice(before);
    expect(logs.map(({ coll, id, rev }) => [coll, id, rev])).toEqual([["work", "w_a", 1], ["work", "w_rich", 1], ["work_event", "evt_c", 1]]);
    expect(logs[0]!.idem).toBe(JSON.stringify(["agent.lead", "work.commit", "create:w_a,w_rich"]));
    expect(logs.slice(1).every((row) => row.idem === null)).toBe(true);
    expect(result.seq).toBe(logs.at(-1)!.seq);

    const served = kernel.reader.get("work", "w_rich").record as WorkRead;
    expect(served).toMatchObject({ rev: 1, needs: ["w_a", "w_b"], feedsBackTo: ["w_c"] });
    expect(decodeWorkRead(served).record).toEqual(record);
    const raw = kernel.writer.db.query<{ data_json: string }>("SELECT data_json FROM work WHERE id = 'w_rich'").get()!;
    expect(raw.data_json).not.toContain("\"needs\"");
    const ev = kernel.writer.db.query<{ created_at: number; data_json: string }>("SELECT created_at, data_json FROM work_event WHERE id = 'evt_c'").get()!;
    expect(ev.created_at).toBe(1_000);
    expect(decodeWorkEvent(JSON.parse(ev.data_json))).toEqual(event("evt_c", "w_rich", 1_000));
    expect(kernel.reader.changes({ after: before }).changes.map((c) => c.id)).toEqual(["w_a", "w_rich", "evt_c"]);
  });

  test("the work table's SQL checks still reject top-level edges", () => {
    const { kernel } = makeKernel();
    const insert = (data: Record<string, unknown>) => kernel.writer.db
      .query("INSERT INTO work (id, authority_node_id, share_mode, status, conversation_id, updated_at, rev, data_json) VALUES ('w', ?1, 'local', 'open', NULL, 1, 1, ?2)")
      .run(NODE, JSON.stringify({ id: "w", authorityNodeId: NODE, shareMode: "local", ...data }));
    expect(() => insert({ needs: [] })).toThrow(/CHECK constraint failed/);
    expect(() => insert({ feedsBackTo: ["x"] })).toThrow(/CHECK constraint failed/);
    create(kernel, [work("ok", { metadata: swarmNode("r", "k", ["a"], ["b"]) })]);
    expect(readWorkRow(kernel.writer.db, "ok")).toMatchObject({ needs: ["a"], feedsBackTo: ["b"] });
  });

  test("a retry with the same intent replays; another intent is a 409", () => {
    const { kernel } = makeKernel();
    const first = create(kernel, [work("w")], { idem: "k1", intent: { op: "create", title: "w" }, events: { w: [event("evt_gen_1", "w", 5_000)] } });
    const logs = logCount(kernel);
    // Generated ids and clock readings differ on the retry; the intent does not.
    const retry = create(kernel, [work("w", { updatedAt: 9_999 })], {
      idem: "k1", intent: { title: "w", op: "create" }, ts: 9_999, events: { w: [event("evt_gen_2", "w", 9_999)] },
    });
    expect(retry).toEqual({ ...first, replayed: true });
    expect(logCount(kernel)).toBe(logs);
    expect(kernel.writer.db.query("SELECT id FROM work_event WHERE id = 'evt_gen_2'").get()).toBeNull();

    let conflict: unknown;
    try {
      create(kernel, [work("w")], { idem: "k1", intent: { op: "create", title: "other" } });
    } catch (error) {
      conflict = error;
    }
    expect(conflict).toBeInstanceOf(WorkCommitError);
    expect(conflict).toMatchObject({ status: 409, code: "idempotency_conflict" });
    // The key is scoped to the requester: another requester may reuse it.
    expect(executeWorkCommit(kernel.writer.db, {
      requesterId: "agent.other", idem: "k1", intent: { op: "create" }, changes: [{ record: work("w2"), expectedRev: 0 }],
    }).replayed).toBe(false);
  });

  test("expectedRev is a compare-and-swap and a failed commit writes nothing", () => {
    const { kernel } = makeKernel();
    expect(() => executeWorkCommit(kernel.writer.db, {
      requesterId: "a", idem: "c0", intent: 0, changes: [{ record: work("w"), expectedRev: 1 }],
    })).toThrow(expect.objectContaining({ status: 409, code: "rev_conflict" }));
    create(kernel, [work("w"), work("v")]);
    const logs = logCount(kernel);
    const commit = (idem: string, expectedRev: number) => executeWorkCommit(kernel.writer.db, {
      requesterId: "a",
      idem,
      intent: { idem },
      changes: [
        { record: work("v", { state: "working", updatedAt: 2_000 }), expectedRev: 1 },
        { record: work("w", { state: "done", updatedAt: 2_000 }), expectedRev },
      ],
    });
    expect(() => commit("stale", 0)).toThrow(expect.objectContaining({ code: "rev_conflict", details: { id: "w", expectedRev: 0, currentRev: 1 } }));
    expect(logCount(kernel)).toBe(logs);
    expect(readWorkRow(kernel.writer.db, "v")).toMatchObject({ rev: 1, status: "open" });
    expect(kernel.writer.db.query("SELECT 1 FROM request_receipt WHERE request_id = 'stale'").get()).toBeNull();
    expect(commit("fresh", 1).works.map((w) => w.rev)).toEqual([2, 2]);
    expect(() => commit("again", 1)).toThrow(expect.objectContaining({ code: "rev_conflict" }));
  });

  test("replaces only supplied edge sets, and a no-op emits zero changes", () => {
    const { kernel } = makeKernel();
    create(kernel, [work("w", { metadata: swarmNode("r", "k", ["a", "b"], ["c"]) })]);
    const db = kernel.writer.db;
    const plain = work("w", { metadata: { workSwarmNode: { rootWorkId: "r", key: "k", lane: null, stage: null, contextPaths: [] } } });

    const noop = executeWorkCommit(db, { requesterId: "a", idem: "noop", intent: "noop", changes: [{ record: plain, expectedRev: 1 }] });
    expect(noop).toMatchObject({ seq: null, works: [{ id: "w", rev: 1, changed: false }], eventIds: [] });
    const logs = logCount(kernel);
    expect(readWorkRow(db, "w")).toMatchObject({ rev: 1, needs: ["a", "b"], feedsBackTo: ["c"] });

    const cleared = executeWorkCommit(db, { requesterId: "a", idem: "clear", intent: "clear", changes: [{ record: plain, expectedRev: 1, needs: [] }] });
    expect(cleared.works[0]).toMatchObject({ rev: 2, changed: true });
    expect(logCount(kernel)).toBe(logs + 1);
    expect(readWorkRow(db, "w")).toMatchObject({ rev: 2, needs: [], feedsBackTo: ["c"] });

    expect(() => executeWorkCommit(db, {
      requesterId: "a", idem: "twice", intent: "twice",
      changes: [{ record: work("w", { metadata: swarmNode("r", "k", ["a"]) }), expectedRev: 2, needs: ["b"] }],
    })).toThrow(/supplies needs twice/);
    // A no-op still binds its key to its intent.
    expect(() => executeWorkCommit(db, { requesterId: "a", idem: "noop", intent: "other", changes: [{ record: plain, expectedRev: 1 }] }))
      .toThrow(expect.objectContaining({ code: "idempotency_conflict" }));
  });

  test("rejects self-links, parent loops, duplicate ids, foreign authority and rewritten events", () => {
    const { kernel } = makeKernel();
    const db = kernel.writer.db;
    const commit = (idem: string, changes: WorkCommit["changes"]) => executeWorkCommit(db, { requesterId: "a", idem, intent: idem, changes });
    expect(() => commit("self", [{ record: work("w", { metadata: swarmNode("r", "k", ["w"]) }), expectedRev: 0 }]))
      .toThrow(expect.objectContaining({ code: "invalid_graph" }));
    expect(() => commit("selffb", [{ record: work("w"), expectedRev: 0, feedsBackTo: ["w"] }]))
      .toThrow(expect.objectContaining({ code: "invalid_graph" }));
    expect(() => commit("ownparent", [{ record: work("w", { parentId: "w" }), expectedRev: 0 }]))
      .toThrow(expect.objectContaining({ code: "invalid_graph" }));
    commit("p", [{ record: work("p", { parentId: "q" }), expectedRev: 0 }]);
    expect(() => commit("loop", [{ record: work("q", { parentId: "p" }), expectedRev: 0 }]))
      .toThrow(/Parent loop/);
    expect(() => commit("dup", [{ record: work("d"), expectedRev: 0 }, { record: work("d"), expectedRev: 0 }]))
      .toThrow(expect.objectContaining({ code: "invalid_commit" }));
    expect(() => commit("evt-dup", [{ record: work("e"), expectedRev: 0, events: [event("x", "e", 1), event("x", "e", 1)] }]))
      .toThrow(/appears twice/);
    expect(() => commit("evt-other", [{ record: work("e"), expectedRev: 0, events: [event("x", "not-e", 1)] }]))
      .toThrow(/names work not-e/);

    commit("evt", [{ record: work("e"), expectedRev: 0, events: [event("evt_e", "e", 1)] }]);
    expect(commit("evt-same", [{ record: work("e"), expectedRev: 1, events: [event("evt_e", "e", 1)] }]).eventIds).toEqual([]);
    expect(() => commit("evt-new", [{ record: work("e"), expectedRev: 1, events: [event("evt_e", "e", 2)] }]))
      .toThrow(expect.objectContaining({ status: 409, code: "immutable_event" }));

    db.exec("DROP TRIGGER work_local_insert");
    db.query("INSERT INTO work (id, authority_node_id, share_mode, status, conversation_id, updated_at, rev, data_json) VALUES ('f', 'node_far', 'shared', 'open', NULL, 1, 1, ?1)")
      .run(JSON.stringify({ id: "f", authorityNodeId: "node_far", shareMode: "shared", kind: "work_item", status: "open" }));
    expect(() => commit("foreign", [{ record: work("f"), expectedRev: 1 }]))
      .toThrow(expect.objectContaining({ status: 409, code: "authority_mismatch" }));
  });

  test("B needs A and feeds back to A: A blocks B until done, then review reopens A atomically", () => {
    const { kernel } = makeKernel();
    const db = kernel.writer.db;
    const root = work("root", { metadata: { workSwarm: { version: 1, leadActorId: "lead", deputizeLead: false, parentWorkId: null, taskWorkIds: ["A", "B"] } } });
    const a = work("A", { metadata: swarmNode("root", "a") });
    const b = work("B", { metadata: swarmNode("root", "b", ["A"], ["A"]) });
    create(kernel, [root, a, b]);

    const classify = () => {
      const nodes: WorkGraphNode[] = ["A", "B"].map((id) => {
        const read = readWorkRow(db, id)!;
        return { id, state: read.status, needs: read.needs, feedsBackTo: read.feedsBackTo, parentId: (read.parentId as string) ?? null };
      });
      return classifyWorkGraph(nodes, { rootOrder: ["A", "B"] }).nodes.get("B")!;
    };
    // feedsBackTo does not erase the forward edge.
    expect(classify()).toEqual({ unmetNeeds: ["A"], loopTargets: ["A"], blocked: true });

    executeWorkCommit(db, {
      requesterId: "lead", idem: "a-done", intent: "a-done",
      changes: [{ record: work("A", { state: "done", acceptanceState: "accepted", completedAt: 6_000, updatedAt: 6_000, metadata: swarmNode("root", "a") }), expectedRev: 1 }],
    });
    expect(classify()).toEqual({ unmetNeeds: [], loopTargets: ["A"], blocked: false });

    const progress = executeWorkCommit(db, {
      requesterId: "lead", idem: "b-progress", intent: "b-progress",
      changes: [{ record: work("B", { state: "working", updatedAt: 6_500, metadata: swarmNode("root", "b", ["A"], ["A"]) }), expectedRev: 1, transition: "progress", reopenFeedbackTargets: true }],
    });
    expect(progress.reopenedWorkIds).toEqual([]);

    const review = executeWorkCommit(db, {
      requesterId: "lead", idem: "b-review", intent: "b-review", ts: 7_000,
      changes: [{
        record: work("B", { state: "review", updatedAt: 7_000, metadata: swarmNode("root", "b", ["A"], ["A"]) }),
        expectedRev: 2, transition: "review", reopenFeedbackTargets: true, actorId: "agent.critic",
        events: [event("evt_b_review", "B", 7_000, "review_requested")],
      }],
    });
    const reopenId = workFeedbackReopenEventId("lead", "b-review", "B", "A");
    expect(review).toMatchObject({
      works: [{ id: "B", rev: 3, changed: true }, { id: "A", rev: 3, changed: true }],
      eventIds: ["evt_b_review", reopenId],
      reopenedWorkIds: ["A"],
    });
    const reopened = decodeWorkRead(readWorkRow(db, "A")!).record;
    expect(reopened).toMatchObject({ state: "open", acceptanceState: "reopened", requestedById: "agent.critic", ownerId: "agent.critic", updatedAt: 7_000 });
    expect(reopened.completedAt).toBeUndefined();
    expect(reopened.metadata?.workRevision).toBe(1);
    expect(decodeWorkEvent(JSON.parse(db.query<{ data_json: string }>("SELECT data_json FROM work_event WHERE id = ?1").get(reopenId)!.data_json)))
      .toMatchObject({ recordId: "A", kind: "reopened", actorId: "agent.critic", at: 7_000 });
    expect(classify()).toEqual({ unmetNeeds: ["A"], loopTargets: ["A"], blocked: true });
    // The forward edge survived the reopen.
    expect(readWorkRow(db, "B")).toMatchObject({ needs: ["A"], feedsBackTo: ["A"] });
  });

  test("reopen plans only done targets and keeps pending acceptance", () => {
    const records = new Map<string, WorkItemRecord>([
      ["done-accepted", work("done-accepted", { state: "done", acceptanceState: "accepted" })],
      ["done-pending", work("done-pending", { state: "done", acceptanceState: "pending" })],
      ["open", work("open")],
      ["src", work("src", { state: "done" })],
    ]);
    const ctx = { transition: "handoff", reopenFeedbackTargets: true, actorId: "x", now: 9 };
    const planned = planFeedbackReopen("src", ["done-accepted", "done-pending", "open", "missing", "src", "done-accepted"], records, ctx);
    expect(planned.map((r) => [r.id, r.state, r.acceptanceState])).toEqual([
      ["done-accepted", "open", "reopened"],
      ["done-pending", "open", "pending"],
    ]);
    expect(planFeedbackReopen("src", ["done-accepted"], records, { ...ctx, transition: "done" })).toEqual([]);
    expect(planFeedbackReopen("src", ["done-accepted"], records, { ...ctx, reopenFeedbackTargets: false })).toEqual([]);
  });
});

describe("work graph", () => {
  const node = (id: string, state: string, needs: string[] = [], feedsBackTo: string[] = [], parentId: string | null = null): WorkGraphNode =>
    ({ id, state, needs, feedsBackTo, parentId });

  test("a needs cycle yields one non-blocking back-edge in root task order", () => {
    const nodes = [node("coder", "open", ["critic"]), node("critic", "open", ["coder"])];
    const coderFirst = classifyWorkGraph(nodes, { rootOrder: ["coder", "critic"] });
    expect([...coderFirst.backEdges]).toEqual(["critic->coder"]);
    expect(coderFirst.nodes.get("coder")).toEqual({ unmetNeeds: [], loopTargets: ["critic"], blocked: false });
    expect(coderFirst.nodes.get("critic")).toEqual({ unmetNeeds: ["coder"], loopTargets: [], blocked: true });
    const criticFirst = classifyWorkGraph(nodes, { rootOrder: ["critic", "coder"] });
    expect([...criticFirst.backEdges]).toEqual(["coder->critic"]);
    expect(renderWorkGraph(nodes, coderFirst)).toEqual([
      { from: "critic", to: "coder", kind: "needs", blocking: false, loop: true },
      { from: "coder", to: "critic", kind: "needs", blocking: true, loop: false },
    ]);
  });

  test("matches the broker's back-edge finder and falls back to sorted order for legacy groups", () => {
    const specs: Array<[string, string[]]> = [["t1", ["t3"]], ["t2", ["t1"]], ["t3", ["t2"]], ["t4", ["t3", "t1"]]];
    const order = specs.map(([id]) => id);
    const map = new Map(specs.map(([id, needs]) => [id, { needs }]));
    expect(computeWorkBackEdges(map, order)).toEqual(computeSwarmBackEdges(map));
    const shuffled = [node("t3", "open", ["t2"]), node("t1", "open", ["t3"]), node("t2", "open", ["t1"])];
    const legacy = classifyWorkGraph(shuffled);
    expect(legacy.order).toEqual(["t1", "t2", "t3"]);
    expect(legacy.backEdges).toEqual(classifyWorkGraph([...shuffled].reverse()).backEdges);
  });

  test("missing and cancelled prerequisites block; feedback renders source to target", () => {
    const nodes = [node("a", "cancelled"), node("b", "done"), node("c", "open", ["a", "b", "gone", "ext"], ["b"])];
    const result = classifyWorkGraph(nodes, { externalStates: new Map([["ext", "done"]]) });
    expect(result.nodes.get("c")).toEqual({ unmetNeeds: ["a", "gone"], loopTargets: ["b"], blocked: true });
    expect(renderWorkGraph(nodes, result).filter((arrow) => arrow.kind === "feedsBackTo"))
      .toEqual([{ from: "c", to: "b", kind: "feedsBackTo", blocking: false, loop: true }]);
  });

  test("rejects duplicate ids, self-links and parent loops", () => {
    expect(() => validateWorkGraph([node("a", "open"), node("a", "done")])).toThrow(/Duplicate work id a/);
    expect(() => validateWorkGraph([node("a", "open", ["a"])])).toThrow(/itself in needs/);
    expect(() => validateWorkGraph([node("a", "open", [], ["a"])])).toThrow(/itself in feedsBackTo/);
    expect(() => validateWorkGraph([node("a", "open", [], [], "b"), node("b", "open", [], [], "a")])).toThrow(/Parent loop|own ancestor/);
    expect(() => validateWorkGraph([node("a", "open", [], [], "a")])).toThrow(/own ancestor/);
    expect(() => validateWorkGraph([node("a", "open", [], [], "b"), node("b", "open", [], [], "root")])).not.toThrow();
  });
});

describe("work migration preflight", () => {
  test("adds the v3 tables idempotently, reports legacy rows, and leaves schema 2 openable", () => {
    const { kernel, dbPath } = makeKernel();
    const db = kernel.writer.db;
    db.query("INSERT INTO work (id, authority_node_id, share_mode, status, conversation_id, updated_at, rev, data_json) VALUES ('legacy', ?1, 'local', 'open', NULL, 1, 1, ?2)")
      .run(NODE, JSON.stringify({ id: "legacy", authorityNodeId: NODE, shareMode: "local", metadata: swarmNode("r", "k", ["x"]) }));

    const report = applyWorkMigrationPreflight(db);
    expect(report).toEqual({
      phase: "preflight", sourceWatermark: 0, reverseWatermark: 0,
      schemaVersion: 2, targetSchemaVersion: 3, workRows: 1,
      nestedEdgeWorkIds: ["legacy"], danglingEdgeSourceIds: [], legacyMapRows: 0, ready: false,
    });
    db.query("UPDATE work_migration SET phase = 'shadow', source_watermark = 7 WHERE singleton = 1").run();
    expect(applyWorkMigrationPreflight(db)).toMatchObject({ phase: "shadow", sourceWatermark: 7 });
    expect(() => db.query("INSERT INTO work_migration (singleton, phase) VALUES (2, 'x')").run()).toThrow(/CHECK constraint failed/);

    // New writes may not introduce nested edge copies; legacy rows still update.
    expect(() => db.query("INSERT INTO work (id, authority_node_id, share_mode, status, conversation_id, updated_at, rev, data_json) VALUES ('n', ?1, 'local', 'open', NULL, 1, 1, ?2)")
      .run(NODE, JSON.stringify({ id: "n", authorityNodeId: NODE, shareMode: "local", metadata: swarmNode("r", "k", ["x"]) })))
      .toThrow(/Nested work edges/);
    db.query("UPDATE work SET data_json = json_set(data_json, '$.updatedAt', 2) WHERE id = 'legacy'").run();
    create(kernel, [work("clean", { metadata: swarmNode("r", "k", ["x"]) })]);

    expect(recordWorkLegacyMapping(db, { source: "broker", kind: "work", oldId: "old_1", newId: "clean", digest: "d1" })).toBe("inserted");
    expect(recordWorkLegacyMapping(db, { source: "broker", kind: "work", oldId: "old_1", newId: "clean", digest: "d1" })).toBe("unchanged");
    expect(() => recordWorkLegacyMapping(db, { source: "broker", kind: "work", oldId: "old_1", newId: "other", digest: "d1" }))
      .toThrow(expect.objectContaining({ status: 409 }));
    expect(recordWorkLegacyMapping(db, { source: "broker", kind: "work_event", oldId: "old_1", newId: "evt", digest: "d2" })).toBe("inserted");
    expect(applyWorkMigrationPreflight(db)).toMatchObject({ workRows: 2, legacyMapRows: 2 });

    expect(db.query<{ schema_version: number }>("SELECT schema_version FROM store_meta").get()!.schema_version).toBe(2);
    kernel.close();
    kernels.splice(kernels.indexOf(kernel), 1);
    const reopened = new SpineWriter({ dbPath, nodeId: NODE });
    try {
      expect(reopened.head().schemaVersion).toBe(2);
      expect(readWorkMigrationState(reopened.db)).toEqual({ phase: "shadow", sourceWatermark: 7, reverseWatermark: 0 });
    } finally {
      reopened.close();
    }
  });

  test("refuses a store that was never initialized", async () => {
    const { openRuntimeSqliteDatabase } = await import("../sqlite-adapter.js");
    const db = openRuntimeSqliteDatabase(":memory:", { create: true });
    try {
      expect(() => applyWorkMigrationPreflight(db)).toThrow(expect.objectContaining({ status: 503, code: "schema_version_unsupported" }));
    } finally {
      db.close?.();
    }
  });
});
