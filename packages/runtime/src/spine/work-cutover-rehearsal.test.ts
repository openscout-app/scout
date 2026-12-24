import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CollaborationEvent, CollaborationRecord, QuestionRecord, WorkItemRecord } from "@openscout/protocol";
import { LocalBoardStoreTransport } from "../board-store/local-transport.js";
import { openRuntimeSqliteDatabase, type ControlPlaneSqliteTransactionalDatabase } from "../sqlite-adapter.js";
import { SQLiteControlPlaneStore } from "../sqlite-store.js";
import { openSpineKernel } from "./index.js";
import { executeWorkCommit } from "./work-commit.js";
import {
  CutoverRehearsalError,
  decodeAuxWorkItemRow,
  inventoryCutoverSources,
  normalizedWorkRecordHash,
  rehearseWorkCutover,
  type CutoverRehearsalReport,
} from "./work-cutover-rehearsal.js";

const NOW = 1_800_000_000_000;
const SPINE_NODE = "node_live_spine";
const STAGE_NODE = "node_rehearsal";
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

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

function question(id: string, overrides: Partial<QuestionRecord> = {}): QuestionRecord {
  return {
    id,
    kind: "question",
    title: `Question ${id}`,
    createdById: "operator",
    state: "open",
    acceptanceState: "none",
    askedById: "agent.asker",
    createdAt: 1_000,
    updatedAt: 1_000,
    ...overrides,
  };
}

function swarmNode(rootWorkId: string, key: string, needs: string[] = [], feedsBackTo: string[] = []) {
  return { workSwarmNode: { rootWorkId, key, lane: null, stage: null, needs, feedsBackTo, contextPaths: [] } };
}

function event(id: string, recordId: string, at: number, recordKind: CollaborationEvent["recordKind"] = "work_item", kind: CollaborationEvent["kind"] = "progressed"): CollaborationEvent {
  return { id, recordId, recordKind, kind, actorId: "operator", at, summary: `${kind} ${id}`, metadata: { step: at } };
}

type Fixture = { dir: string; auxPath: string; spinePath: string };

function makeDirs(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "scout-cutover-rehearsal-"));
  dirs.push(dir);
  return { dir, auxPath: join(dir, "control-plane.sqlite"), spinePath: join(dir, "spine.sqlite") };
}

function writeAux(path: string, records: CollaborationRecord[], events: CollaborationEvent[]): void {
  const store = new SQLiteControlPlaneStore(path, { auxOnly: true });
  try {
    for (const record of records) store.recordCollaborationRecord(record);
    for (const item of events) store.recordCollaborationEvent(item);
  } finally {
    store.close();
  }
}

function withAuxDb(path: string, fn: (db: ControlPlaneSqliteTransactionalDatabase) => void | Promise<void>): Promise<void> | void {
  const db = openRuntimeSqliteDatabase(path) as ControlPlaneSqliteTransactionalDatabase;
  const done = () => db.close?.();
  try {
    const result = fn(db);
    if (result instanceof Promise) return result.finally(done);
    done();
  } catch (error) {
    done();
    throw error;
  }
}

function writeSpine(path: string, setup: (db: ReturnType<typeof openSpineKernel>["writer"]["db"]) => void = () => {}): void {
  const kernel = openSpineKernel({ dbPath: path, nodeId: SPINE_NODE, readerPoolSize: 1 });
  try {
    setup(kernel.writer.db);
  } finally {
    kernel.close();
  }
}

/** Bytes of each durable file (main and WAL) plus the set of names in the folder. */
function fingerprint(fixture: Fixture): Record<string, string> {
  const out: Record<string, string> = { files: readdirSync(fixture.dir).sort().join(",") };
  for (const base of [fixture.auxPath, fixture.spinePath]) {
    for (const path of [base, `${base}-wal`]) {
      if (existsSync(path)) out[path] = createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  }
  return out;
}

const ROOT_ORDER = ["w_a", "w_b", "w_c"];

/** A swarm with a needs cycle, a feedback loop, claims, revisions, parents, questions and events. */
function cleanSource(): { records: CollaborationRecord[]; events: CollaborationEvent[] } {
  const records: CollaborationRecord[] = [
    work("w_root", {
      state: "working",
      metadata: { workSwarm: { version: 1, leadActorId: "agent.lead", deputizeLead: false, parentWorkId: null, taskWorkIds: ROOT_ORDER } },
    }),
    work("w_a", {
      parentId: "w_root",
      state: "working",
      ownerId: "agent.a",
      metadata: {
        ...swarmNode("w_root", "a", ["w_c"]),
        workClaim: { claimantId: "agent.a", sessionAddress: "sess_a", leaseGeneration: 3, claimedAt: NOW - 60_000, renewedAt: NOW - 1_000, leaseExpiresAt: NOW + 600_000 },
        workClaimGeneration: 3,
        workRevision: 7,
      },
    }),
    work("w_b", {
      parentId: "w_root",
      state: "done",
      completedAt: 2_000,
      acceptanceState: "accepted",
      metadata: {
        // Unsorted, with a duplicate: the codec stores it as a set.
        ...swarmNode("w_root", "b", ["w_a", "w_a"], ["w_a"]),
        workClaim: { claimantId: "agent.b", leaseGeneration: 1, claimedAt: 1_000, renewedAt: 1_000, leaseExpiresAt: 5_000 },
        workClaimGeneration: 2,
        workRevision: 2,
      },
    }),
    work("w_c", { parentId: "w_root", metadata: { ...swarmNode("w_root", "c", ["w_b"]), workClaimGeneration: 4 } }),
    work("w_plain", {
      parentId: "q_1",
      summary: "Answers a question",
      priority: "high",
      labels: ["spine", "cutover"],
      relations: [{ kind: "depends_on", targetId: "w_a" }],
      requestedById: "agent.lead",
      progress: { completedSteps: 1, totalSteps: 2, summary: "half" },
      externalContext: { source: { adapterId: "linear", instanceId: "acme", workItemId: "LIN-1" }, observedAt: 1_500 },
    }),
    question("q_1"),
    question("q_2", { state: "answered", answer: "yes", answeredById: "agent.b", answeredAt: 3_000 }),
  ];
  const events: CollaborationEvent[] = [
    event("e_root", "w_root", 1_000, "work_item", "created"),
    ...Array.from({ length: 7 }, (_, i) => event(`e_a_${i}`, "w_a", 1_000 + i)),
    event("e_b_1", "w_b", 1_100),
    event("e_b_2", "w_b", 1_100),
    event("e_q_1", "q_1", 1_000, "question", "created"),
    event("e_q_2", "q_2", 1_200, "question", "answered"),
  ];
  return { records, events };
}

async function cleanFixture(): Promise<Fixture> {
  const fixture = makeDirs();
  const { records, events } = cleanSource();
  writeAux(fixture.auxPath, records, events);
  await withAuxDb(fixture.auxPath, async (db) => {
    const board = new LocalBoardStoreTransport({ database: db, principal: "local:user:operator", now: () => NOW });
    await board.post({ channel: "general", text: "hello", id: "m_1" });
    const task = await board.createTask({ channel: "general", text: "do it", id: "t_settled" });
    const { claim } = await board.claim(task.id, 60);
    await board.complete(task.id, claim, "done");
  });
  // The live preview already holds w_plain, identical to the aux record.
  writeSpine(fixture.spinePath, (db) => {
    executeWorkCommit(db, {
      allowPhase: [null], requesterId: "preview", idem: "preview-1", intent: "preview",
      changes: [{ record: records.find((r) => r.id === "w_plain") as WorkItemRecord, expectedRev: 0 }],
    });
  });
  return fixture;
}

const rehearse = (fixture: Fixture, extra: Partial<Parameters<typeof rehearseWorkCutover>[0]> = {}): CutoverRehearsalReport =>
  rehearseWorkCutover({ ...fixture, nodeId: SPINE_NODE, now: NOW, ...extra });

describe("inventoryCutoverSources", () => {
  test("counts work, questions, events, claims, parents, edges, preview rows and board tables", async () => {
    const fixture = await cleanFixture();
    const before = fingerprint(fixture);
    const inventory = inventoryCutoverSources({ ...fixture, now: NOW });
    expect(inventory.aux).toEqual({
      path: fixture.auxPath,
      hasCollaborationTables: true,
      workItems: 5,
      questions: 2,
      otherRecords: 0,
      malformedJsonRecords: 0,
      events: { workItem: 10, question: 2, other: 0, orphan: 0 },
      claims: { withClaim: 2, active: 1, expired: 1, withGeneration: 3 },
      parents: { workItemsWithParent: 4, toWorkItem: 3, toQuestion: 1, missing: 0 },
      swarm: { nodes: 3, needsEdges: 4, feedsBackToEdges: 1 },
    });
    expect(inventory.spine).toMatchObject({
      initialized: true,
      nodeId: SPINE_NODE,
      schemaVersion: 2,
      migrationPhase: null,
      work: 1,
      workEvents: 0,
      workEdges: 0,
      foreignAuthorityWork: 0,
      overlappingPreviewIds: { count: 1, sample: ["w_plain"] },
      peerMirror: { work: 0, workDeleted: 0, workEvent: 0, origins: 0 },
      foreignCopiesOfAuxIds: { count: 0, sample: [] },
    });
    expect(inventory.board).toEqual({
      present: true,
      channels: 1,
      messages: { live: 2, deleted: 0 },
      claims: { unsettled: 0, active: 0, expired: 0 },
      batches: 0,
      events: expect.any(Number),
    });
    expect(inventory.board.events).toBeGreaterThan(0);
    expect(inventory.blockers).toEqual([expect.stringContaining("1 active work claim")]);
    expect(fingerprint(fixture)).toEqual(before);
  });

  test("refuses a missing store without creating it", () => {
    const fixture = makeDirs();
    expect(() => inventoryCutoverSources(fixture)).toThrow(CutoverRehearsalError);
    expect(() => inventoryCutoverSources(fixture)).toThrow(expect.objectContaining({ code: "source_missing" }));
    expect(readdirSync(fixture.dir)).toEqual([]);
  });
});

describe("rehearseWorkCutover", () => {
  test("stages a clean source losslessly in small pages and leaves both files byte-for-byte untouched", async () => {
    const fixture = await cleanFixture();
    const before = fingerprint(fixture);
    const report = rehearse(fixture, { batchSize: 2 });
    expect(fingerprint(fixture)).toEqual(before);

    expect(report.blockers).toEqual([expect.stringContaining("1 active work claim")]);
    expect(report.ready).toBe(false);
    expect(rehearse(fixture, { now: NOW + 600_001 }).ready).toBe(true);
    expect(report.quarantine).toEqual([]);
    expect(report.truncated).toBe(false);
    expect(report.source).toEqual({ workItemsRead: 5, eventsRead: 10, questions: 2 });
    expect(report.staged).toMatchObject({
      workItems: 5,
      events: 10,
      // w_a needs w_c; w_b needs w_a (deduplicated) and feeds back to w_a; w_c needs w_b.
      edges: { needs: 3, feedsBackTo: 1 },
      previewMatches: 1,
      preflightReady: true,
    });
    expect(report.staged.commits).toBeGreaterThan(3);
    expect(report.parity.records).toEqual({ checked: 5, matched: 5, mismatched: { count: 0, sample: [] } });
    expect(report.parity.edges).toMatchObject({ checked: 5, matched: 5 });
    expect(report.parity.events).toEqual({ works: 5, sourceEvents: 10, stagedEvents: 10, mismatched: { count: 0, sample: [] } });
    // w_a holds an active claim, w_b an expired one, w_c only a generation.
    expect(report.parity.claims).toEqual({ checked: 3, active: 1, matched: 3, mismatched: { count: 0, sample: [] } });
    expect(report.parity.revisions).toMatchObject({ checked: 2, matched: 2 });
    expect(report.parity.graph).toMatchObject({
      checked: 3,
      matched: 3,
      mismatched: { count: 0, sample: [] },
      sourceBackEdges: 1,
      stagedBackEdges: 1,
    });
    expect(report.parity.graph.sourceBlocked).toBe(report.parity.graph.stagedBlocked);
    // The report is plain JSON.
    expect(JSON.parse(JSON.stringify(report))).toEqual(report);
  });

  test("rehearses against the live revision, node identity and immutable event ids", () => {
    const fixture = makeDirs();
    const record = work("existing");
    writeAux(fixture.auxPath, [record], [event("collision", record.id, 2000)]);
    writeSpine(fixture.spinePath, db => {
      executeWorkCommit(db, {
        allowPhase: [null], requesterId: "preview", idem: "create", intent: "create",
        changes: [{ record: work(record.id, { title: "old" }), expectedRev: 0, shareMode: "shared" }],
      });
      executeWorkCommit(db, {
        allowPhase: [null], requesterId: "preview", idem: "update", intent: "update",
        changes: [{ record, expectedRev: 1, events: [event("collision", record.id, 1000)] }],
      });
    });
    const report = rehearse(fixture);
    expect(report.ready).toBe(false);
    expect(report.staged.previewMatches).toBe(1);
    expect(report.quarantine).toMatchObject([{ scope: "event", id: "collision", reason: "stage_failed" }]);
    expect(report.parity.events.mismatched.count).toBe(1);
    const wrong = rehearse(fixture, { nodeId: STAGE_NODE });
    expect(wrong.ready).toBe(false);
    expect(wrong.blockers).toContainEqual(expect.stringContaining("nodeId mismatch"));
    expect(rehearse(fixture, { spinePath: ":memory:" }).ready).toBe(true);
  });

  test("preflight sees legacy nested edges already in the live Spine", () => {
    const fixture = makeDirs();
    writeAux(fixture.auxPath, [], []);
    writeSpine(fixture.spinePath, db => {
      db.query(`INSERT INTO work (id, authority_node_id, share_mode, status, updated_at, rev, data_json)
        VALUES ('legacy', ?, 'local', 'open', 1, 1, ?)`).run(SPINE_NODE, JSON.stringify({
          id: "legacy", authorityNodeId: SPINE_NODE, shareMode: "local", metadata: swarmNode("r", "k", ["x"]),
        }));
    });
    const report = rehearse(fixture);
    expect(report.staged.preflightReady).toBe(false);
    expect(report.ready).toBe(false);
  });

  test("the aux decode matches what SQLiteControlPlaneStore reads, and questions stay put", async () => {
    const fixture = await cleanFixture();
    const store = new SQLiteControlPlaneStore(fixture.auxPath, { auxOnly: true });
    const db = openRuntimeSqliteDatabase(fixture.auxPath, { readonly: true });
    try {
      for (const row of db.query<Parameters<typeof decodeAuxWorkItemRow>[0]>("SELECT * FROM collaboration_records WHERE kind = 'work_item' ORDER BY id").all()) {
        const fromStore = store.getCollaborationRecord(row.id) as WorkItemRecord;
        expect(normalizedWorkRecordHash(decodeAuxWorkItemRow(row))).toBe(normalizedWorkRecordHash(fromStore));
      }
      expect(store.getCollaborationRecord("q_2")).toMatchObject({ kind: "question", answer: "yes" });
    } finally {
      db.close?.();
      store.close();
    }
    const report = rehearse(fixture);
    expect(report.inventory.aux.questions).toBe(2);
    expect(report.staged.workItems).toBe(report.inventory.aux.workItems);
  });

  test("quarantines conflicting preview ids, foreign copies, parent cycles, bad rows, dangling edges and unsettled board claims", async () => {
    const fixture = makeDirs();
    const { records, events } = cleanSource();
    writeAux(fixture.auxPath, [
      ...records,
      work("w_p1", { parentId: "w_p2" }),
      work("w_p2", { parentId: "w_p1" }),
      work("w_child", { parentId: "w_p1" }),
      work("w_conflict", { title: "Aux title" }),
      work("w_foreign"),
      work("w_bad"),
      work("w_dangling", { metadata: swarmNode("w_root", "d", ["w_missing"]) }),
      work("w_orphan_parent", { parentId: "w_gone" }),
    ], events);
    let heldTaskId = "";
    await withAuxDb(fixture.auxPath, async (db) => {
      db.query("UPDATE collaboration_records SET detail_json = '{not json' WHERE id = 'w_bad'").run();
      const board = new LocalBoardStoreTransport({ database: db, principal: "local:user:operator", now: () => NOW });
      heldTaskId = (await board.createTask({ channel: "ops", text: "held", id: "t_held" })).id;
      await board.claim(heldTaskId, 600);
    });
    writeSpine(fixture.spinePath, (db) => {
      executeWorkCommit(db, {
        allowPhase: [null], requesterId: "preview", idem: "preview-1", intent: "preview",
        changes: [{ record: work("w_conflict", { title: "Preview title" }), expectedRev: 0 }],
      });
      db.query(`INSERT INTO peer_mirror (origin_node_id, coll, id, store_id, store_epoch, seq, rev, deleted, sync_gen, conversation_id, created_at, received_at, data_json)
        VALUES ('node_peer', 'work', 'w_foreign', 'store_peer', 1, 1, 1, 0, 1, NULL, 1, 1, ?1)`)
        .run(JSON.stringify({ id: "w_foreign", kind: "work_item", status: "open", authorityNodeId: "node_peer", shareMode: "shared" }));
    });

    const before = fingerprint(fixture);
    const report = rehearse(fixture, { batchSize: 3 });
    expect(fingerprint(fixture)).toEqual(before);

    expect(report.ready).toBe(false);
    const byReason = (reason: string) => report.quarantine.filter((entry) => entry.reason === reason).map((entry) => entry.id).sort();
    expect(byReason("parent_cycle")).toEqual(["w_p1", "w_p2"]);
    expect(byReason("conflicting_preview_id")).toEqual(["w_conflict"]);
    expect(byReason("foreign_copy")).toEqual(["w_foreign"]);
    expect(byReason("invalid_record")).toEqual(["w_bad"]);
    expect(byReason("dangling_edge_target")).toEqual(["w_dangling"]);
    expect(byReason("dangling_parent")).toEqual(["w_orphan_parent"]);
    expect(byReason("unsettled_board_claim")).toEqual([heldTaskId]);
    expect(report.quarantine.find((entry) => entry.id === heldTaskId)).toMatchObject({
      scope: "board_claim", staged: false, details: { active: true, until: NOW + 600_000 },
    });
    expect(report.quarantineCounts).toEqual({
      unsettled_board_claim: 1, parent_cycle: 2, dangling_parent: 1, dangling_edge_target: 1,
      invalid_record: 1, conflicting_preview_id: 1, foreign_copy: 1,
    });
    // The claim token is a live grant and never leaves the store.
    const token = (() => {
      const db = openRuntimeSqliteDatabase(fixture.auxPath, { readonly: true });
      try { return db.query<{ token: string }>("SELECT token FROM local_board_claims").get()!.token; } finally { db.close?.(); }
    })();
    expect(JSON.stringify(report)).not.toContain(token);

    // Excluded items are not staged; everything else still reaches parity.
    const excluded = ["w_p1", "w_p2", "w_conflict", "w_foreign", "w_bad"];
    expect(report.staged.workItems).toBe(report.inventory.aux.workItems - excluded.length);
    expect(report.parity.records.mismatched.count).toBe(0);
    expect(report.parity.events.mismatched.count).toBe(0);
    expect(report.parity.claims.mismatched.count).toBe(0);
    expect(report.parity.graph.mismatched.count).toBe(0);
    expect(report.inventory.spine.overlappingPreviewIds.sample).toEqual(["w_conflict"]);
    expect(report.inventory.spine.foreignCopiesOfAuxIds.sample).toEqual(["w_foreign"]);
    expect(report.inventory.board.claims).toEqual({ unsettled: 1, active: 1, expired: 0 });
    expect(report.blockers.some((blocker) => blocker.includes("quarantined"))).toBe(true);
  });

  test("a quarantined prerequisite shows up as a readiness mismatch on its dependants", async () => {
    const fixture = makeDirs();
    writeAux(fixture.auxPath, [
      work("w_root", { metadata: { workSwarm: { version: 1, leadActorId: "lead", deputizeLead: false, parentWorkId: null, taskWorkIds: ["w_x", "w_y"] } } }),
      work("w_x", { state: "done", metadata: swarmNode("w_root", "x") }),
      work("w_y", { metadata: swarmNode("w_root", "y", ["w_x"]) }),
    ], []);
    writeSpine(fixture.spinePath, (db) => {
      executeWorkCommit(db, {
        allowPhase: [null], requesterId: "preview", idem: "p", intent: "p",
        changes: [{ record: work("w_x", { state: "open", metadata: swarmNode("w_root", "x") }), expectedRev: 0 }],
      });
    });
    const report = rehearse(fixture);
    expect(report.quarantineCounts).toEqual({ conflicting_preview_id: 1 });
    expect(report.parity.graph.mismatched.sample).toEqual([{
      id: "w_y",
      source: { unmetNeeds: [], loopTargets: [], blocked: false },
      staged: { unmetNeeds: ["w_x"], loopTargets: [], blocked: true },
    }]);
    expect(report.ready).toBe(false);
  });

  test("a limited run is truncated and never ready, and answers unreached prerequisites from the source", async () => {
    const fixture = await cleanFixture();
    const report = rehearse(fixture, { limit: 2, batchSize: 1, now: NOW + 600_001 });
    expect(report.truncated).toBe(true);
    expect(report.source.workItemsRead).toBe(2);
    expect(report.staged.workItems).toBe(2);
    expect(report.parity.graph.mismatched.count).toBe(0);
    expect(report.ready).toBe(false);
    expect(report.blockers).toEqual([expect.stringContaining("stopped at limit 2")]);
  });

  test("rejects bad options before opening anything", () => {
    const fixture = makeDirs();
    expect(() => rehearseWorkCutover({ ...fixture, nodeId: " " })).toThrow(expect.objectContaining({ code: "invalid_options" }));
    expect(() => rehearseWorkCutover({ ...fixture, nodeId: STAGE_NODE, batchSize: 0 })).toThrow(expect.objectContaining({ code: "invalid_options" }));
    expect(readdirSync(fixture.dir)).toEqual([]);
  });
});
