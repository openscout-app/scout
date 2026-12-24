import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CollaborationEvent, CollaborationRecord, QuestionRecord, WorkItemRecord } from "@openscout/protocol";
import { openRuntimeSqliteDatabase } from "../sqlite-adapter.js";
import { SQLiteControlPlaneStore } from "../sqlite-store.js";
import { SpineBrokerStore } from "../spine-broker-store.js";
import { openSpineKernel } from "./index.js";
import { readWorkRow } from "./work-codec.js";
import { applyWorkMigrationPreflight, executeWorkCommit, readWorkMigrationState } from "./work-commit.js";
import {
  applyWorkCutover,
  rollbackWorkCutover,
  WORK_CUTOVER_LEGACY_SOURCE,
  WorkCutoverApplyError,
  type WorkCutoverApplyOptions,
} from "./work-cutover-apply.js";

const NOW = 1_800_000_000_000;
const SPINE_NODE = "node_live_spine";
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Fixture = { dir: string; auxPath: string; spinePath: string };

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

function question(id: string): QuestionRecord {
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
  };
}

function swarmNode(rootWorkId: string, key: string, needs: string[] = [], feedsBackTo: string[] = []) {
  return { workSwarmNode: { rootWorkId, key, lane: null, stage: null, needs, feedsBackTo, contextPaths: [] } };
}

function event(id: string, recordId: string, at: number, recordKind: CollaborationEvent["recordKind"] = "work_item"): CollaborationEvent {
  return { id, recordId, recordKind, kind: "progressed", actorId: "operator", at, summary: `progressed ${id}`, metadata: { step: at } };
}

/** A swarm with edges, a feedback loop, claims (one expiring at NOW + 600 000), revisions, a parent, a question and events. */
function sourceRecords(): { records: CollaborationRecord[]; events: CollaborationEvent[] } {
  return {
    records: [
      work("w_root", {
        state: "working",
        metadata: { workSwarm: { version: 1, leadActorId: "agent.lead", deputizeLead: false, parentWorkId: null, taskWorkIds: ["w_a", "w_b", "w_c"] } },
      }),
      work("w_a", {
        parentId: "w_root",
        state: "working",
        updatedAt: 4_000,
        metadata: {
          ...swarmNode("w_root", "a", ["w_c"]),
          workClaim: { claimantId: "agent.a", leaseGeneration: 3, claimedAt: NOW - 60_000, renewedAt: NOW - 1_000, leaseExpiresAt: NOW + 600_000 },
          workClaimGeneration: 3,
          workRevision: 7,
        },
      }),
      work("w_b", {
        parentId: "w_root",
        state: "done",
        completedAt: 2_000,
        metadata: { ...swarmNode("w_root", "b", ["w_a"], ["w_a"]), workRevision: 2 },
      }),
      work("w_c", { parentId: "w_root", metadata: swarmNode("w_root", "c", ["w_b"]) }),
      work("w_plain", { parentId: "q_1", labels: ["spine"], summary: "Answers a question" }),
      question("q_1"),
    ],
    events: [
      event("e_root", "w_root", 1_000),
      ...Array.from({ length: 4 }, (_, i) => event(`e_a_${i}`, "w_a", 1_000 + i)),
      event("e_b_1", "w_b", 5_000),
      event("e_q_1", "q_1", 1_000, "question"),
    ],
  };
}

function makeFixture(): Fixture {
  const dir = mkdtempSync(join(tmpdir(), "scout-cutover-apply-"));
  dirs.push(dir);
  const fixture = { dir, auxPath: join(dir, "control-plane.sqlite"), spinePath: join(dir, "spine.sqlite") };
  const { records, events } = sourceRecords();
  const store = new SQLiteControlPlaneStore(fixture.auxPath, { auxOnly: true });
  try {
    for (const record of records) store.recordCollaborationRecord(record);
    for (const item of events) store.recordCollaborationEvent(item);
  } finally {
    store.close();
  }
  withKernel(fixture, () => {});
  return fixture;
}

function withKernel<T>(fixture: Fixture, fn: (kernel: ReturnType<typeof openSpineKernel>) => T): T {
  const kernel = openSpineKernel({ dbPath: fixture.spinePath, nodeId: SPINE_NODE, readerPoolSize: 1 });
  try {
    return fn(kernel);
  } finally {
    kernel.close();
  }
}

function withDb<T>(path: string, fn: (db: ReturnType<typeof openRuntimeSqliteDatabase>) => T): T {
  const db = openRuntimeSqliteDatabase(path);
  try {
    return fn(db);
  } finally {
    db.close?.();
  }
}

const countRows = (path: string, table: string): number =>
  withDb(path, (db) => Number(db.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).get()!.n));

const tableExists = (path: string, table: string): boolean =>
  withDb(path, (db) => Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)));

const liveState = (fixture: Fixture) => withDb(fixture.spinePath, (db) => readWorkMigrationState(db));

/** Row counts of every table the cutover may write. */
function spineRows(fixture: Fixture): Record<string, number> {
  const out: Record<string, number> = {};
  for (const table of ["work", "work_event", "work_edge", "log", "request_receipt", "work_legacy_map"]) {
    out[table] = tableExists(fixture.spinePath, table) ? countRows(fixture.spinePath, table) : -1;
  }
  return out;
}

function fingerprint(fixture: Fixture): Record<string, string> {
  const out: Record<string, string> = { files: readdirSync(fixture.dir).sort().join(",") };
  for (const base of [fixture.auxPath, fixture.spinePath]) {
    for (const path of [base, `${base}-wal`]) {
      if (existsSync(path)) out[path] = createHash("sha256").update(readFileSync(path)).digest("hex");
    }
  }
  return out;
}

/** After w_a's claim lease ran out, so the rehearsal is READY. */
const READY_NOW = NOW + 600_001;

const apply = (fixture: Fixture, extra: Partial<WorkCutoverApplyOptions> = {}) =>
  applyWorkCutover({ ...fixture, nodeId: SPINE_NODE, confirm: true, now: READY_NOW, batchSize: 2, ...extra });

describe("applyWorkCutover", () => {
  test("cuts over atomically: Spine serves work, the aux fence closes, and a second apply is a no-op", () => {
    const fixture = makeFixture();
    const result = apply(fixture);

    expect(result.outcome).toBe("applied");
    expect(result.changed).toBe(true);
    expect(result.refusal).toBeNull();
    expect(result.before.phase).toBeNull();
    expect(result.after).toEqual({ phase: "spine_authoritative", sourceWatermark: 5_000, reverseWatermark: 0 });
    expect(liveState(fixture)).toEqual(result.after);
    expect(result.rehearsal?.ready).toBe(true);
    expect(result.staging?.ready).toBe(true);
    expect(result.staging?.staged).toMatchObject({ workItems: 5, events: 6, edges: { needs: 3, feedsBackTo: 1 } });
    expect(result.commit).toMatchObject({ sourceWatermark: 5_000, legacyMappings: { work: 5, events: 6 } });
    expect(result.verification).toMatchObject({
      ok: true,
      phase: "spine_authoritative",
      records: { checked: 5, matched: 5 },
      edges: { checked: 5, matched: 5 },
      events: { works: 5, sourceEvents: 6, spineEvents: 6 },
      revisions: { checked: 2, matched: 2 },
      problems: [],
    });
    expect(countRows(fixture.spinePath, "work")).toBe(5);
    expect(countRows(fixture.spinePath, "work_event")).toBe(6);
    expect(withDb(fixture.spinePath, (db) => db.query("SELECT kind, COUNT(*) AS n FROM work_legacy_map WHERE source = ? GROUP BY kind ORDER BY kind").all(WORK_CUTOVER_LEGACY_SOURCE)))
      .toEqual([{ kind: "work", n: 5 }, { kind: "work_event", n: 6 }]);
    // The question stayed in the aux store.
    expect(withDb(fixture.spinePath, (db) => readWorkRow(db, "q_1"))).toBeNull();
    expect(JSON.parse(JSON.stringify(result))).toEqual(result);

    // A raw aux edit after the cutover is invisible to the authority-aware reader.
    withDb(fixture.auxPath, (db) => db.query("UPDATE collaboration_records SET title = 'stale aux title' WHERE id = 'w_a'").run());
    withKernel(fixture, (kernel) => {
      const aux = new SQLiteControlPlaneStore(fixture.auxPath, { auxOnly: true });
      try {
        const store = new SpineBrokerStore({ kernel, aux });
        expect(store.getCollaborationRecord("w_a")).toMatchObject({ kind: "work_item", title: "Work w_a" });
        expect(store.getCollaborationRecord("q_1")).toMatchObject({ kind: "question" });
        expect(store.listCollaborationRecords().map((record) => record.id).sort())
          .toEqual(["q_1", "w_a", "w_b", "w_c", "w_plain", "w_root"]);
        // The aux write fence refuses work writes and still takes questions.
        expect(() => aux.recordCollaborationRecord(work("w_new"))).toThrow(/Spine is authoritative for work/);
        expect(() => aux.recordCollaborationEvent(event("e_new", "w_a", 9_000))).toThrow(/Spine is authoritative for work/);
        aux.recordCollaborationRecord({ ...question("q_2") });
      } finally {
        aux.close();
      }
    });
    expect(countRows(fixture.auxPath, "collaboration_records")).toBe(7);

    const spineBefore = spineRows(fixture);
    const again = apply(fixture);
    expect(again).toMatchObject({ outcome: "already_applied", changed: false, refusal: null, rehearsal: null });
    expect(again.after).toEqual(result.after);
    expect(spineRows(fixture)).toEqual(spineBefore);
  });

  test("refuses without confirm, while blocked, and while another writer holds the aux store, and writes nothing", () => {
    const fixture = makeFixture();
    const before = fingerprint(fixture);

    expect(apply(fixture, { confirm: false })).toMatchObject({ outcome: "refused", changed: false, refusal: { code: "confirm_required" }, rehearsal: null });
    const blocked = apply(fixture, { now: NOW });
    expect(blocked).toMatchObject({ outcome: "refused", changed: false, refusal: { code: "rehearsal_blocked" } });
    expect(blocked.rehearsal?.blockers).toContainEqual(expect.stringContaining("1 active work claim"));
    expect(fingerprint(fixture)).toEqual(before);

    const holder = openRuntimeSqliteDatabase(fixture.auxPath);
    try {
      holder.exec("BEGIN IMMEDIATE;");
      expect(apply(fixture, { lockTimeoutMs: 0 })).toMatchObject({ outcome: "refused", refusal: { code: "aux_busy" } });
    } finally {
      holder.exec("ROLLBACK;");
      holder.close?.();
    }
    expect(spineRows(fixture)).toMatchObject({ work: 0, work_event: 0, work_legacy_map: -1 });
    expect(liveState(fixture).phase).toBeNull();

    expect(() => apply(fixture, { nodeId: " padded" })).toThrow(WorkCutoverApplyError);
    expect(() => apply(fixture, { auxPath: join(fixture.dir, "missing.sqlite") })).toThrow(expect.objectContaining({ code: "source_missing" }));
    expect(existsSync(join(fixture.dir, "missing.sqlite"))).toBe(false);
  });

  test("a failure while staging rolls back every row, the DDL and the phase", () => {
    const fixture = makeFixture();
    withKernel(fixture, (kernel) => applyWorkMigrationPreflight(kernel.writer.db));
    // The rehearsal never writes work_legacy_map, so only the live transaction trips this.
    withDb(fixture.spinePath, (db) => db.exec(`CREATE TRIGGER fail_legacy BEFORE INSERT ON work_legacy_map
      WHEN NEW.old_id = 'w_c' BEGIN SELECT RAISE(ABORT, 'forced legacy failure'); END;`));
    const before = spineRows(fixture);
    const state = liveState(fixture);

    let thrown: unknown;
    try { apply(fixture); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(WorkCutoverApplyError);
    expect(thrown).toMatchObject({ code: "apply_failed", message: expect.stringMatching(/forced legacy failure.*nothing was changed/s) });
    expect(spineRows(fixture)).toEqual(before);
    expect(before).toMatchObject({ work: 0, work_event: 0, work_legacy_map: 0 });
    expect(liveState(fixture)).toEqual(state);

    // With the fault gone the same pair cuts over.
    withDb(fixture.spinePath, (db) => db.exec("DROP TRIGGER fail_legacy;"));
    expect(apply(fixture).outcome).toBe("applied");
  });

  test("a failure at the authority flip, after every row was staged, leaves zero partial rows", () => {
    const fixture = makeFixture();
    withKernel(fixture, (kernel) => applyWorkMigrationPreflight(kernel.writer.db));
    withDb(fixture.spinePath, (db) => db.exec(`CREATE TRIGGER fail_flip BEFORE UPDATE ON work_migration
      WHEN NEW.phase = 'spine_authoritative' BEGIN SELECT RAISE(ABORT, 'forced flip failure'); END;`));
    const before = spineRows(fixture);

    expect(() => apply(fixture)).toThrow(/forced flip failure/);
    expect(spineRows(fixture)).toEqual(before);
    expect(liveState(fixture)).toEqual({ phase: "preflight", sourceWatermark: 0, reverseWatermark: 0 });
    // The broker store keeps work: the aux fence stays open.
    withKernel(fixture, (kernel) => {
      const aux = new SQLiteControlPlaneStore(fixture.auxPath, { auxOnly: true });
      try {
        new SpineBrokerStore({ kernel, aux });
        aux.recordCollaborationRecord(work("w_after_failure"));
      } finally {
        aux.close();
      }
    });
  });
});

describe("rollbackWorkCutover", () => {
  test("is guarded, records the reverse watermark, reports divergence, and re-apply needs the acknowledgment", () => {
    const fixture = makeFixture();
    expect(rollbackWorkCutover({ spinePath: fixture.spinePath, confirm: false })).toMatchObject({ outcome: "refused", refusal: { code: "confirm_required" } });
    expect(rollbackWorkCutover({ spinePath: fixture.spinePath, confirm: true })).toMatchObject({ outcome: "refused", refusal: { code: "nothing_to_roll_back" } });

    const applied = apply(fixture);
    expect(applied.outcome).toBe("applied");

    // Spine work written while it is authoritative: one change and one new item.
    withKernel(fixture, (kernel) => {
      const rev = readWorkRow(kernel.writer.db, "w_plain")!.rev;
      executeWorkCommit(kernel.writer.db, {
        requesterId: "agent.a", idem: "after-1", intent: "after-1",
        changes: [
          { record: work("w_plain", { parentId: "q_1", labels: ["spine"], summary: "Changed on the Spine", updatedAt: 9_000 }), expectedRev: rev },
          { record: work("w_spine_only", { updatedAt: 9_000 }), expectedRev: 0, events: [event("e_spine_only", "w_spine_only", 9_000)] },
        ],
      });
    });
    const head = withDb(fixture.spinePath, (db) => db.query<{ seq: number }>("SELECT MAX(seq) AS seq FROM log").get()!.seq);

    const rolled = rollbackWorkCutover({ spinePath: fixture.spinePath, auxPath: fixture.auxPath, confirm: true, batchSize: 2 });
    expect(rolled.outcome).toBe("rolled_back");
    expect(rolled.changed).toBe(true);
    expect(rolled.after).toEqual({ phase: "rolled_back", sourceWatermark: 5_000, reverseWatermark: head });
    expect(liveState(fixture)).toEqual(rolled.after);
    expect(rolled.divergence).toEqual({
      spineHead: head,
      changedWork: { count: 1, sample: ["w_plain"] },
      unmappedWork: { count: 1, sample: ["w_spine_only"] },
      unmappedEvents: { count: 1, sample: ["e_spine_only"] },
      aux: { highWater: 5_000, writesAfterSourceWatermark: { count: 0, sample: [] } },
    });

    // The broker store owns work again.
    withKernel(fixture, (kernel) => {
      const aux = new SQLiteControlPlaneStore(fixture.auxPath, { auxOnly: true });
      try {
        const store = new SpineBrokerStore({ kernel, aux });
        aux.recordCollaborationRecord(work("w_aux_again", { updatedAt: 10_000 }));
        expect(store.getCollaborationRecord("w_aux_again")).toMatchObject({ kind: "work_item" });
        expect(store.getCollaborationRecord("w_spine_only")).toBeUndefined();
      } finally {
        aux.close();
      }
    });

    const spineBefore = spineRows(fixture);
    expect(rollbackWorkCutover({ spinePath: fixture.spinePath, confirm: true })).toMatchObject({ outcome: "already_rolled_back", changed: false });

    // Re-apply needs the stored reverse watermark, exactly.
    expect(apply(fixture)).toMatchObject({ outcome: "refused", refusal: { code: "reverse_watermark_unacknowledged" } });
    expect(apply(fixture, { acknowledgeReverseWatermark: head - 1 })).toMatchObject({ refusal: { code: "reverse_watermark_unacknowledged" } });
    // Acknowledged, it still refuses while the Spine holds changes reverse sync never carried back.
    const diverged = apply(fixture, { acknowledgeReverseWatermark: head });
    expect(diverged).toMatchObject({ outcome: "refused", refusal: { code: "rehearsal_blocked" } });
    expect(diverged.rehearsal?.quarantineCounts.conflicting_preview_id).toBe(1);
    expect(spineRows(fixture)).toEqual(spineBefore);
    expect(liveState(fixture).phase).toBe("rolled_back");
  });

  test("a clean rollback re-applies with the acknowledgment and keeps both watermarks", () => {
    const fixture = makeFixture();
    expect(apply(fixture).outcome).toBe("applied");
    const rolled = rollbackWorkCutover({ spinePath: fixture.spinePath, confirm: true });
    expect(rolled.divergence).toMatchObject({ changedWork: { count: 0 }, unmappedWork: { count: 0 }, unmappedEvents: { count: 0 }, aux: null });
    const reverse = rolled.after.reverseWatermark;
    expect(reverse).toBeGreaterThan(0);

    const again = apply(fixture, { acknowledgeReverseWatermark: reverse });
    expect(again.outcome).toBe("applied");
    expect(again.before.phase).toBe("rolled_back");
    expect(again.after).toEqual({ phase: "spine_authoritative", sourceWatermark: 5_000, reverseWatermark: reverse });
    expect(again.staging?.staged.previewMatches).toBe(5);
    expect(again.verification?.ok).toBe(true);
    expect(again.commit?.legacyMappings).toEqual({ work: 5, events: 6 });
    // Nothing was duplicated by the second pass.
    expect(countRows(fixture.spinePath, "work")).toBe(5);
    expect(countRows(fixture.spinePath, "work_event")).toBe(6);
    expect(countRows(fixture.spinePath, "work_legacy_map")).toBe(11);
  });

  test("re-apply restages work the broker changed after the rollback and moves its legacy digest forward", () => {
    const fixture = makeFixture();
    expect(apply(fixture).outcome).toBe("applied");
    const digestOf = () => withDb(fixture.spinePath, (db) =>
      db.query<{ digest: string }>("SELECT digest FROM work_legacy_map WHERE source = ? AND kind = 'work' AND old_id = 'w_plain'").get(WORK_CUTOVER_LEGACY_SOURCE)!.digest);
    const firstDigest = digestOf();
    const rolled = rollbackWorkCutover({ spinePath: fixture.spinePath, confirm: true });

    // The broker owns work again and keeps writing it.
    const aux = new SQLiteControlPlaneStore(fixture.auxPath, { auxOnly: true });
    try {
      aux.recordCollaborationRecord(work("w_plain", { parentId: "q_1", labels: ["spine"], summary: "Changed in aux", updatedAt: 12_000 }));
      aux.recordCollaborationRecord(work("w_late", { updatedAt: 11_000 }));
      aux.recordCollaborationEvent(event("e_plain_late", "w_plain", 12_500));
    } finally {
      aux.close();
    }

    const again = apply(fixture, { acknowledgeReverseWatermark: rolled.after.reverseWatermark });
    expect(again.rehearsal?.staged.previewRefreshes).toBe(1);
    expect(again.outcome).toBe("applied");
    expect(again.staging?.staged).toMatchObject({ workItems: 6, previewMatches: 4, previewRefreshes: 1 });
    expect(again.after).toEqual({ phase: "spine_authoritative", sourceWatermark: 12_500, reverseWatermark: rolled.after.reverseWatermark });
    expect(again.verification).toMatchObject({ ok: true, records: { checked: 6, matched: 6 }, events: { sourceEvents: 7, spineEvents: 7 } });
    expect(withDb(fixture.spinePath, (db) => readWorkRow(db, "w_plain"))).toMatchObject({ summary: "Changed in aux" });
    expect(digestOf()).not.toBe(firstDigest);
    expect(countRows(fixture.spinePath, "work_legacy_map")).toBe(13);
  });
});
