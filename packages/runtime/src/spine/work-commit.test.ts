import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { computeSwarmBackEdges, type CollaborationEvent, type WorkItemRecord } from "@openscout/protocol";
import { openSpineKernel, spineLogKey, type SpineKernel } from "./index.js";
import { SpineWriter } from "./writer.js";
import {
  canonicalizeWorkRecord,
  computeWorkIntentHash,
  computeWorkRecordDigest,
  decodeWorkEvent,
  decodeWorkRead,
  encodeWorkEvent,
  encodeWorkRecord,
  readWorkRow,
  resolveExpectedSpineRev,
  WorkCommitError,
  type WorkRead,
} from "./work-codec.js";
import {
  applyWorkMigrationPreflight,
  assertWorkCommitAuthority,
  executeWorkCommit,
  executeWorkCommitInTx,
  isSpineWorkAuthoritative,
  readWorkMigrationState,
  recordWorkLegacyMapping,
  setWorkMigrationPhase,
  WORK_COMMIT_STAGING_PHASES,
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

/** A Spine store; `authoritative` (default) runs the preflight and hands work authority to the Spine. */
function makeKernel(options: { authoritative?: boolean } = {}): { kernel: SpineKernel; dbPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "scout-spine-work-commit-"));
  dirs.push(dir);
  const dbPath = join(dir, "spine.sqlite");
  const kernel = openSpineKernel({ dbPath, nodeId: NODE, readerPoolSize: 1 });
  kernels.push(kernel);
  if (options.authoritative !== false) {
    applyWorkMigrationPreflight(kernel.writer.db);
    setWorkMigrationPhase(kernel.writer.db, "shadow");
    setWorkMigrationPhase(kernel.writer.db, "spine_authoritative", { sourceWatermark: 0 });
  }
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
    ...(options.allowPhase ? { allowPhase: options.allowPhase } : {}),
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
    const logs = kernel.writer.db.query<{ seq: number; coll: string; id: string; rev: number; idem: Uint8Array | null }>(
      "SELECT seq, coll, id, rev, idem FROM log ORDER BY seq",
    ).all().slice(before);
    expect(logs.map(({ coll, id, rev }) => [coll, id, rev])).toEqual([["work", "w_a", 1], ["work", "w_rich", 1], ["work_event", "evt_c", 1]]);
    expect(logs[0]!.idem).toEqual(spineLogKey(JSON.stringify(["agent.lead", "work.commit", "create:w_a,w_rich"])));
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
    const { kernel, dbPath } = makeKernel({ authoritative: false });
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
    create(kernel, [work("clean", { metadata: swarmNode("r", "k", ["x"]) })], { allowPhase: ["shadow"] });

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

const fenceError = (phase: string | null) => expect.objectContaining({ status: 409, code: "authority_fence", details: expect.objectContaining({ phase }) });
const receiptCount = (kernel: SpineKernel) =>
  kernel.writer.db.query<{ n: number }>("SELECT COUNT(*) AS n FROM request_receipt").get()!.n;

describe("work authority fence", () => {
  test("a store that never ran the preflight reads as broker-owned and refuses default commits", () => {
    const { kernel } = makeKernel({ authoritative: false });
    const db = kernel.writer.db;
    expect(readWorkMigrationState(db)).toEqual({ phase: null, sourceWatermark: 0, reverseWatermark: 0 });
    expect(isSpineWorkAuthoritative(db)).toBe(false);
    const logs = logCount(kernel);
    expect(() => create(kernel, [work("w")])).toThrow(fenceError(null));
    expect(() => create(kernel, [work("w")], { allowPhase: WORK_COMMIT_STAGING_PHASES })).toThrow(fenceError(null));
    expect(logCount(kernel)).toBe(logs);
    expect(receiptCount(kernel)).toBe(0);
    expect(readWorkRow(db, "w")).toBeNull();
    // A preview store opts in by naming the unprepared phase.
    expect(create(kernel, [work("w")], { allowPhase: [null] }).works[0]).toMatchObject({ rev: 1, created: true });
    expect(() => create(kernel, [work("x")], { allowPhase: ["live" as never] })).toThrow(expect.objectContaining({ status: 400, code: "invalid_commit" }));
  });

  test("blocks preflight, shadow and rolled_back unless allowPhase names them, and allows spine_authoritative", () => {
    const { kernel } = makeKernel({ authoritative: false });
    const db = kernel.writer.db;
    applyWorkMigrationPreflight(db);
    expect(() => create(kernel, [work("a")])).toThrow(fenceError("preflight"));
    expect(create(kernel, [work("a")], { allowPhase: WORK_COMMIT_STAGING_PHASES }).works[0]!.rev).toBe(1);

    setWorkMigrationPhase(db, "shadow");
    expect(() => create(kernel, [work("b")])).toThrow(fenceError("shadow"));
    expect(() => create(kernel, [work("b")], { allowPhase: ["preflight"] })).toThrow(fenceError("shadow"));
    expect(create(kernel, [work("b")], { allowPhase: WORK_COMMIT_STAGING_PHASES }).works[0]!.rev).toBe(1);

    setWorkMigrationPhase(db, "spine_authoritative", { sourceWatermark: 3 });
    expect(isSpineWorkAuthoritative(db)).toBe(true);
    const committed = create(kernel, [work("c")], { idem: "c" });
    expect(committed.works[0]!.rev).toBe(1);
    // Staging writers that name only staging phases stop at the cutover.
    expect(() => create(kernel, [work("d")], { allowPhase: WORK_COMMIT_STAGING_PHASES })).toThrow(fenceError("spine_authoritative"));
    expect(assertWorkCommitAuthority(db)).toMatchObject({ phase: "spine_authoritative", sourceWatermark: 3 });

    setWorkMigrationPhase(db, "rolled_back");
    const logs = logCount(kernel);
    expect(() => create(kernel, [work("e")])).toThrow(fenceError("rolled_back"));
    expect(() => create(kernel, [work("e")], { allowPhase: WORK_COMMIT_STAGING_PHASES })).toThrow(fenceError("rolled_back"));
    // The fence comes before the receipt: a retry after a rollback does not replay.
    expect(() => create(kernel, [work("c")], { idem: "c" })).toThrow(fenceError("rolled_back"));
    expect(logCount(kernel)).toBe(logs);
    expect(create(kernel, [work("e")], { allowPhase: ["rolled_back"] }).works[0]!.rev).toBe(1);
  });
});

describe("work migration phase", () => {
  test("moves only along the state machine, with compare-and-set and monotone watermarks", () => {
    const { kernel } = makeKernel({ authoritative: false });
    const db = kernel.writer.db;
    expect(() => setWorkMigrationPhase(db, "shadow")).toThrow(expect.objectContaining({ code: "invalid_phase_transition", details: expect.objectContaining({ phase: null }) }));
    applyWorkMigrationPreflight(db);
    expect(() => setWorkMigrationPhase(db, "spine_authoritative", { sourceWatermark: 1 }))
      .toThrow(expect.objectContaining({ status: 409, code: "invalid_phase_transition", details: expect.objectContaining({ phase: "preflight", allowed: ["shadow"] }) }));
    expect(() => setWorkMigrationPhase(db, "rolled_back")).toThrow(expect.objectContaining({ code: "invalid_phase_transition" }));
    expect(() => setWorkMigrationPhase(db, "shadow", { expectedPhase: "shadow" })).toThrow(expect.objectContaining({ code: "invalid_phase_transition" }));
    expect(() => setWorkMigrationPhase(db, "bogus" as never)).toThrow(expect.objectContaining({ status: 400 }));

    expect(setWorkMigrationPhase(db, "shadow", { expectedPhase: "preflight", sourceWatermark: 4 }))
      .toEqual({ from: "preflight", to: "shadow", changed: true, state: { phase: "shadow", sourceWatermark: 4, reverseWatermark: 0 } });
    expect(setWorkMigrationPhase(db, "shadow").changed).toBe(false);
    expect(setWorkMigrationPhase(db, "shadow", { sourceWatermark: 6 }).state.sourceWatermark).toBe(6);
    expect(() => setWorkMigrationPhase(db, "shadow", { sourceWatermark: 5 })).toThrow(/cannot move back/);
    expect(() => setWorkMigrationPhase(db, "shadow", { sourceWatermark: -1 })).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => setWorkMigrationPhase(db, "shadow", { reverseWatermark: 1 })).toThrow(expect.objectContaining({ status: 400 }));
    // The cutover names the source position it verified.
    expect(() => setWorkMigrationPhase(db, "spine_authoritative")).toThrow(/explicit sourceWatermark/);
    expect(setWorkMigrationPhase(db, "spine_authoritative", { sourceWatermark: 6 }).state).toEqual({ phase: "spine_authoritative", sourceWatermark: 6, reverseWatermark: 0 });
    expect(() => setWorkMigrationPhase(db, "shadow")).toThrow(expect.objectContaining({ code: "invalid_phase_transition" }));
    // Re-running the preflight never resets the phase.
    expect(applyWorkMigrationPreflight(db).phase).toBe("spine_authoritative");

    db.query("UPDATE work_migration SET phase = 'future_phase' WHERE singleton = 1").run();
    expect(() => readWorkMigrationState(db)).toThrow(expect.objectContaining({ status: 503, code: "schema_version_unsupported" }));
    expect(() => create(kernel, [work("w")])).toThrow(expect.objectContaining({ status: 503 }));
  });

  test("a rollback records a durable reverse watermark that guards re-entry", () => {
    const { kernel, dbPath } = makeKernel();
    const db = kernel.writer.db;
    create(kernel, [work("a"), work("b")]);
    const head = create(kernel, [work("c")]).seq!;
    expect(() => setWorkMigrationPhase(db, "rolled_back", { reverseWatermark: head + 1 })).toThrow(/past the Spine head/);
    expect(setWorkMigrationPhase(db, "rolled_back", { expectedPhase: "spine_authoritative" }).state)
      .toEqual({ phase: "rolled_back", sourceWatermark: 0, reverseWatermark: head });
    expect(() => setWorkMigrationPhase(db, "rolled_back", { reverseWatermark: head - 1 })).toThrow(/cannot move back/);
    expect(setWorkMigrationPhase(db, "rolled_back").changed).toBe(false);
    // No direct way back.
    expect(() => setWorkMigrationPhase(db, "spine_authoritative", { sourceWatermark: 9, acknowledgeReverseWatermark: head }))
      .toThrow(expect.objectContaining({ code: "invalid_phase_transition", details: expect.objectContaining({ phase: "rolled_back" }) }));

    kernel.close();
    kernels.splice(kernels.indexOf(kernel), 1);
    const reopened = new SpineWriter({ dbPath, nodeId: NODE });
    try {
      const rdb = reopened.db;
      expect(readWorkMigrationState(rdb)).toEqual({ phase: "rolled_back", sourceWatermark: 0, reverseWatermark: head });
      expect(applyWorkMigrationPreflight(rdb)).toMatchObject({ phase: "rolled_back", reverseWatermark: head });
      setWorkMigrationPhase(rdb, "shadow", { sourceWatermark: 9 });
      expect(() => setWorkMigrationPhase(rdb, "spine_authoritative", { sourceWatermark: 9 }))
        .toThrow(expect.objectContaining({ code: "invalid_phase_transition", details: expect.objectContaining({ reverseWatermark: head, acknowledged: null }) }));
      expect(() => setWorkMigrationPhase(rdb, "spine_authoritative", { sourceWatermark: 9, acknowledgeReverseWatermark: head - 1 }))
        .toThrow(/acknowledge that reverseWatermark/);
      expect(readWorkMigrationState(rdb).phase).toBe("shadow");
      expect(setWorkMigrationPhase(rdb, "spine_authoritative", { sourceWatermark: 9, acknowledgeReverseWatermark: head }).state)
        .toEqual({ phase: "spine_authoritative", sourceWatermark: 9, reverseWatermark: head });
    } finally {
      reopened.close();
    }
  });
});

describe("executeWorkCommitInTx", () => {
  const siblingRows = (db: SpineKernel["writer"]["db"]) => db.query<{ n: number }>("SELECT COUNT(*) AS n FROM sibling").get()!.n;
  const legacyRows = (db: SpineKernel["writer"]["db"]) => db.query<{ n: number }>("SELECT COUNT(*) AS n FROM work_legacy_map").get()!.n;
  const commit = (idem: string, id: string): WorkCommit => ({
    requesterId: "drain", idem, intent: idem, ts: 5_000,
    changes: [{ record: work(id, { metadata: swarmNode("r", "k", ["x"]) }), expectedRev: 0, events: [event(`evt_${id}`, id, 1)] }],
  });

  test("a caller-owned rollback reverts work, edges, events, receipt and sibling writes together", () => {
    const { kernel } = makeKernel();
    const db = kernel.writer.db;
    db.exec("CREATE TABLE sibling (id TEXT PRIMARY KEY)");
    const logs = logCount(kernel);

    db.exec("BEGIN IMMEDIATE;");
    try {
      const result = executeWorkCommitInTx(db, commit("tx-1", "w"));
      expect(result.works[0]).toMatchObject({ id: "w", rev: 1, created: true });
      db.query("INSERT INTO sibling (id) VALUES ('flight_1')").run();
      recordWorkLegacyMapping(db, { source: "broker", kind: "work", oldId: "old_w", newId: "w", digest: "d" });
      expect(readWorkRow(db, "w")).toMatchObject({ rev: 1, needs: ["x"] });
    } finally {
      db.exec("ROLLBACK;");
    }
    expect(readWorkRow(db, "w")).toBeNull();
    expect(db.query("SELECT 1 FROM work_edge WHERE source_id = 'w'").get()).toBeNull();
    expect(db.query("SELECT 1 FROM work_event WHERE id = 'evt_w'").get()).toBeNull();
    expect(siblingRows(db)).toBe(0);
    expect(legacyRows(db)).toBe(0);
    expect(logCount(kernel)).toBe(logs);
    expect(receiptCount(kernel)).toBe(0);

    // The same work commits once the caller commits, and its key is then bound.
    db.exec("BEGIN IMMEDIATE;");
    executeWorkCommitInTx(db, commit("tx-1", "w"));
    db.query("INSERT INTO sibling (id) VALUES ('flight_1')").run();
    db.exec("COMMIT;");
    expect(readWorkRow(db, "w")).toMatchObject({ rev: 1 });
    expect(siblingRows(db)).toBe(1);
    expect(executeWorkCommit(db, commit("tx-1", "w")).replayed).toBe(true);
  });

  test("a failure inside the caller's transaction leaves the caller to roll back, with nothing nested", () => {
    const { kernel } = makeKernel();
    const db = kernel.writer.db;
    db.exec("CREATE TABLE sibling (id TEXT PRIMARY KEY)");
    db.exec("BEGIN IMMEDIATE;");
    db.query("INSERT INTO sibling (id) VALUES ('before')").run();
    executeWorkCommitInTx(db, commit("ok", "w"));
    // A rev conflict throws without ending the caller's transaction.
    expect(() => executeWorkCommitInTx(db, { ...commit("stale", "w") })).toThrow(expect.objectContaining({ code: "rev_conflict" }));
    db.query("INSERT INTO sibling (id) VALUES ('after')").run();
    db.exec("ROLLBACK;");
    expect(siblingRows(db)).toBe(0);
    expect(readWorkRow(db, "w")).toBeNull();
  });

  test("runs inside a SpineWriter batch, so work and the batch commit or roll back as one", () => {
    const { kernel } = makeKernel();
    const db = kernel.writer.db;
    expect(() => kernel.writer.commitBatch([], {
      beforeCommitInTx() {
        executeWorkCommitInTx(db, commit("batch-fail", "w"));
        throw new Error("flight promotion failed");
      },
    })).toThrow(/flight promotion failed/);
    expect(readWorkRow(db, "w")).toBeNull();
    kernel.writer.commitBatch([], { beforeCommitInTx() { executeWorkCommitInTx(db, commit("batch-ok", "w")); } });
    expect(readWorkRow(db, "w")).toMatchObject({ rev: 1 });
    expect(kernel.writer.head().seq).toBe(db.query<{ seq: number }>("SELECT MAX(seq) AS seq FROM log").get()!.seq);
  });

  test("the fence applies inside the caller's transaction too", () => {
    const { kernel } = makeKernel({ authoritative: false });
    const db = kernel.writer.db;
    applyWorkMigrationPreflight(db);
    db.exec("BEGIN IMMEDIATE;");
    try {
      expect(() => executeWorkCommitInTx(db, commit("fenced", "w"))).toThrow(fenceError("preflight"));
      expect(executeWorkCommitInTx(db, { ...commit("staged", "w"), allowPhase: WORK_COMMIT_STAGING_PHASES }).works[0]!.rev).toBe(1);
    } finally {
      db.exec("ROLLBACK;");
    }
  });

  test("refuses to run outside a transaction when the adapter can tell", () => {
    const { kernel } = makeKernel();
    const db = kernel.writer.db;
    // Bun's driver reports inTransaction; adapters that cannot tell are not checked.
    expect(typeof (db as { inTransaction?: unknown }).inTransaction).toBe("boolean");
    expect(() => executeWorkCommitInTx(db, commit("bare", "w"))).toThrow(/caller's BEGIN IMMEDIATE/);
    expect(readWorkRow(db, "w")).toBeNull();
  });
});

describe("legacy revision mapping", () => {
  const revised = (id: string, workRevision: number, overrides: Partial<WorkItemRecord> = {}) =>
    work(id, { ...overrides, metadata: { ...(overrides.metadata ?? {}), workRevision } });

  test("resolveExpectedSpineRev maps a legacy revision to the row's rev and names both on conflict", () => {
    const { kernel } = makeKernel();
    const db = kernel.writer.db;
    expect(resolveExpectedSpineRev(null, 0, "w")).toBe(0);
    expect(() => resolveExpectedSpineRev(null, 1, "w"))
      .toThrow(expect.objectContaining({ status: 409, code: "rev_conflict", details: { id: "w", expectedRevision: 1, currentRevision: null, currentRev: 0 } }));
    expect(() => resolveExpectedSpineRev(null, -1, "w")).toThrow(expect.objectContaining({ status: 400 }));

    // A record imported at legacy revision 5 starts at Spine rev 1.
    create(kernel, [revised("w", 5)]);
    const read = readWorkRow(db, "w")!;
    expect(read.rev).toBe(1);
    expect(resolveExpectedSpineRev(read, 5)).toBe(1);
    expect(() => resolveExpectedSpineRev(read, 1))
      .toThrow(expect.objectContaining({ code: "rev_conflict", details: { id: "w", expectedRevision: 1, currentRevision: 5, currentRev: 1 } }));
    // workPlacement.revision counts when it is higher, as in workRevisionOf.
    create(kernel, [work("p", { metadata: { workPlacement: { lifecycleId: "l", station: "s", revision: 7 }, workRevision: 2 } })]);
    expect(resolveExpectedSpineRev(readWorkRow(db, "p")!, 7)).toBe(1);
  });

  test("work.commit accepts expectedRevision in place of expectedRev and checks both when both are given", () => {
    const { kernel } = makeKernel();
    const db = kernel.writer.db;
    const commit = (idem: string, change: Omit<WorkCommit["changes"][number], "record">, record: WorkItemRecord) =>
      executeWorkCommit(db, { requesterId: "a", idem, intent: idem, changes: [{ record, ...change }] });

    expect(commit("create", { expectedRevision: 0 }, revised("w", 5)).works[0]).toMatchObject({ rev: 1, created: true });
    const logs = logCount(kernel);
    // The legacy number is never read as a Spine rev.
    expect(() => commit("as-rev", { expectedRev: 5 }, revised("w", 6))).toThrow(expect.objectContaining({ code: "rev_conflict", details: { id: "w", expectedRev: 5, currentRev: 1 } }));
    expect(() => commit("stale", { expectedRevision: 4 }, revised("w", 6))).toThrow(expect.objectContaining({ code: "rev_conflict", details: expect.objectContaining({ expectedRevision: 4, currentRevision: 5 }) }));
    expect(() => commit("both-off", { expectedRevision: 5, expectedRev: 2 }, revised("w", 6))).toThrow(expect.objectContaining({ code: "rev_conflict" }));
    expect(logCount(kernel)).toBe(logs);
    expect(() => commit("neither", {}, revised("w", 6))).toThrow(/expectedRev or expectedRevision/);
    expect(() => commit("bad", { expectedRevision: 1.5 }, revised("w", 6))).toThrow(expect.objectContaining({ status: 400 }));

    expect(commit("update", { expectedRevision: 5, expectedRev: 1 }, revised("w", 6, { state: "working" })).works[0]).toMatchObject({ rev: 2, changed: true });
    expect(commit("update-2", { expectedRevision: 6 }, revised("w", 7, { state: "review" })).works[0]).toMatchObject({ rev: 3 });
    expect(decodeWorkRead(readWorkRow(db, "w")!).record).toMatchObject({ state: "review", metadata: { workRevision: 7 } });
  });
});

describe("canonical work record digest", () => {
  test("ignores key order, undefined members and edge order or duplicates", () => {
    const base = work("w", { summary: "s", metadata: { workRevision: 2, ...swarmNode("r", "k", ["b", "a", "b"], ["c", "c"]) } });
    const reordered = {
      metadata: { workSwarmNode: { feedsBackTo: ["c"], needs: ["a", "b"], contextPaths: [], stage: null, lane: null, key: "k", rootWorkId: "r" }, workRevision: 2 },
      updatedAt: 1_000, createdAt: 1_000, acceptanceState: "none", state: "open", createdById: "operator",
      title: "Work w", kind: "work_item", id: "w", summary: "s", ownerId: undefined,
    } as unknown as WorkItemRecord;
    const digest = computeWorkRecordDigest(base);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(computeWorkRecordDigest(reordered)).toBe(digest);
    expect(canonicalizeWorkRecord(base).metadata?.workSwarmNode).toMatchObject({ needs: ["a", "b"], feedsBackTo: ["c"] });
    expect(computeWorkRecordDigest({ ...base, rev: 9 } as unknown as WorkItemRecord)).toBe(digest);

    // A node without one set digests as that set empty, as the Spine serves it.
    const noFeedback = work("w", { metadata: { workSwarmNode: { rootWorkId: "r", key: "k", needs: ["a"] } } });
    expect(computeWorkRecordDigest(noFeedback))
      .toBe(computeWorkRecordDigest(work("w", { metadata: { workSwarmNode: { rootWorkId: "r", key: "k", needs: ["a"], feedsBackTo: [] } } })));

    expect(computeWorkRecordDigest(work("w", { summary: "other", metadata: base.metadata }))).not.toBe(digest);
    expect(computeWorkRecordDigest(work("w", { summary: "s", metadata: { workRevision: 2, ...swarmNode("r", "k", ["a"], ["c"]) } }))).not.toBe(digest);
    // Without a node, edges are not invented.
    expect(canonicalizeWorkRecord(work("plain")).metadata).toBeUndefined();
    expect(() => computeWorkRecordDigest(work("w", { metadata: swarmNode("r", "k", ["a", ""]) }))).toThrow(WorkCommitError);
  });

  test("a record digests equal to its Spine compatibility read", () => {
    const { kernel } = makeKernel();
    const messy = work("w_rich", {
      ...richRecord(),
      metadata: { ...richRecord().metadata, ...swarmNode("w_root", "rich", ["w_b", "w_a", "w_b"], ["w_c", "w_c"]) },
    });
    create(kernel, [messy]);
    const served = decodeWorkRead(readWorkRow(kernel.writer.db, "w_rich")!).record;
    expect(computeWorkRecordDigest(served)).toBe(computeWorkRecordDigest(messy));
    expect(computeWorkRecordDigest(served)).toBe(computeWorkRecordDigest(richRecord()));
  });
});
