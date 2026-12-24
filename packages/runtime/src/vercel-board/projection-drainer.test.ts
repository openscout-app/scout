import { afterEach, expect, test } from "bun:test";
import { openSpineKernel } from "../spine/index.js";
import type { SpinePeerMirror } from "../spine/peer-mirror.js";
import { openControlPlaneSqliteDatabase, type ControlPlaneSqliteTransactionalDatabase } from "../sqlite-adapter.js";
import { VercelBoardMirror, type VercelBoardTaskEventRow } from "./mirror.js";
import {
  VercelProjectionPeer, drainVercelProjectionQueue, ProjectingVercelBoardMirror, retireVercelProjectionGeneration, seedVercelProjectionSnapshot,
} from "./projection-drainer.js";
import { VERCEL_BOARD_SQLITE_SCHEMA } from "./schema.js";
import { VercelBoardStore } from "./store.js";
import type { VercelBoardWireMessage } from "./wire.js";

const binding = { connectionId: "board", generation: "gen1" };
const origin = "vercel:gen1";
const scope = "coordination/v1";
const root: VercelBoardWireMessage = {
  id: "42", channel: "dev", re: null, deleted: false, version: 99, text: "Review", labels: { token: "private-label" },
  task: { state: "claimed", owner: "owner", by: "author", for: null, needs: [], epoch: 1,
    claim: { actor: "private-actor", until: "private-until" }, blocked: null, result: "private-result", reason: null },
};
const handoff: VercelBoardTaskEventRow = {
  connectionId: "board", cursor: "42", taskId: "42", channel: "dev", at: 100, kind: "claimed",
  actor: null, to: null, epoch: 1, detail: { result: "private-detail" }, derived: false,
};

const cleanup: (() => void)[] = [];
afterEach(() => { for (const close of cleanup.splice(0)) close(); });

function setup() {
  const db = openControlPlaneSqliteDatabase(":memory:", { create: true }) as ControlPlaneSqliteTransactionalDatabase;
  db.exec(VERCEL_BOARD_SQLITE_SCHEMA);
  const kernel = openSpineKernel({ dbPath: ":memory:", nodeId: "local", heartbeatMs: 0 });
  cleanup.push(() => db.close?.(), () => kernel.close());
  const peer = new VercelProjectionPeer(kernel.writer);
  const queue = () => db.query<{ page_no: number; payload_json: string }>(
    "SELECT page_no,payload_json FROM vercel_board_projection_queue ORDER BY page_no").all();
  const drain = (limit?: number) => drainVercelProjectionQueue(db, binding, peer, limit);
  return { db, kernel, peer, queue, drain };
}

test("one consistent seed precedes feed and reread pages; root, task and cursor have distinct linked identities", () => {
  const { db, peer, queue, drain } = setup();
  const old = new VercelBoardMirror(db);
  old.upsert("board", root, "board");
  old.recordEvents([handoff]);
  old.upsert("other", root, "board");
  const mirror = new ProjectingVercelBoardMirror(db, binding);
  expect(seedVercelProjectionSnapshot(db, binding)).toBe(false);
  const store = new VercelBoardStore(db);
  const edit = { ...root, version: 100, text: "Edited" };
  expect(() => store.commit({ ...binding, channel: "dev", delta: true, from: null, to: "feed", apply() {
    mirror.upsert("board", edit, "board");
    throw new Error("rollback");
  } })).toThrow("rollback");
  expect(() => db.transaction(() => {
    mirror.upsert("board", edit, "board");
    drain();
  })()).toThrow();
  expect(peer.readAdapterCursor(origin, scope)).toBeNull();
  expect(queue()).toHaveLength(1);
  expect(mirror.version("board", "42")).toBe(99);
  mirror.upsert("board", edit, "board");
  mirror.recordEvents([handoff, { ...handoff, cursor: "next" }]);
  expect(queue()).toHaveLength(3);
  expect(drain(1)).toBe(1);
  expect(peer.readAdapterCursor(origin, scope)).toBe("1");
  const message = peer.list({ coll: "message" })[0]!;
  const work = peer.list({ coll: "work" })[0]!;
  const event = peer.list({ workId: work.id, coll: "work_event" })[0]!;
  expect(new Set([message.id, work.id, event.id]).size).toBe(3);
  expect(message.record).toMatchObject({ body: "Review", workId: work.id });
  expect(work.record).toMatchObject({ rootMessageId: message.id, title: "Review", status: "working" });
  expect(event.record).toMatchObject({ cursor: "42", workId: work.id });
  expect(drain()).toBe(2);
  expect(peer.list({ coll: "message" })[0]).toMatchObject({ seq: 2, rev: 2, record: { body: "Edited" } });
  expect(peer.list({ coll: "work_event" })).toHaveLength(2);
  expect(peer.readAdapterCursor(origin, scope)).toBe("3");
  expect(queue()).toEqual([]);
});

test("forced tombstone advances message and task revisions without a Board version change", () => {
  const { db, peer, drain } = setup();
  const mirror = new ProjectingVercelBoardMirror(db, binding);
  mirror.upsert("board", root, "board");
  drain();
  expect(mirror.tombstone("board", "42", "dev")).toBe(true);
  expect(mirror.version("board", "42")).toBe(99);
  expect(mirror.upsert("board", { ...root, version: 101 }, "board")).toBe(false);
  expect(drain()).toBe(1);
  expect(peer.list()).toEqual([]);
  const rows = peer.list({ includeDeleted: true });
  expect(rows).toHaveLength(2);
  for (const row of rows) expect(row).toMatchObject({ seq: 2, rev: 2, deleted: true, record: null });
});

test("no-sync and credentials stay out of both the queue and Spine, including late-root handoffs", () => {
  const { db, peer, queue, drain } = setup();
  const mirror = new ProjectingVercelBoardMirror(db, binding);
  mirror.recordEvents([handoff, { ...handoff, taskId: "hidden", cursor: "private-cursor" }]);
  mirror.upsert("board", { ...root, id: "hidden", noSync: true, text: "private-body" }, "board");
  mirror.upsert("board", { ...root, text: 'Review {"token":"private-value"}' }, "board");
  mirror.upsert("board", { ...root, id: "reply", re: "42", text: "Bearer private-credential" }, "board");
  expect(JSON.stringify(queue())).not.toContain("private-");
  drain();
  expect(JSON.stringify(peer.list())).not.toContain("private-");
  expect(peer.list({ coll: "message" })).toHaveLength(2);
  expect(peer.list({ coll: "work" })).toHaveLength(1);
  expect(peer.list({ coll: "work_event" })).toHaveLength(1);
  mirror.upsert("board", { ...root, noSync: true, version: 100 }, "board");
  drain();
  expect(peer.list({ includeDeleted: true }).map(row => row.coll)).toEqual(["message"]);
  mirror.upsert("board", { ...root, version: 101 }, "board");
  drain();
  expect(peer.list({ coll: "message" })).toHaveLength(2);
  expect(peer.list({ coll: "work" })).toHaveLength(1);
  expect(peer.list({ coll: "work_event" })).toHaveLength(1);
});

test("crash after Spine commit and CAS misses only acknowledge covered pages", () => {
  const { db, peer, queue, drain } = setup();
  const mirror = new ProjectingVercelBoardMirror(db, binding);
  mirror.upsert("board", root, "board");
  mirror.recordEvents([handoff]);
  const adapter = {
    withdrawAdapterPage: peer.withdrawAdapterPage.bind(peer),
    readAdapterCursor: peer.readAdapterCursor.bind(peer), forgetPeer: peer.forgetPeer.bind(peer),
    applyAdapterPage(page: Parameters<SpinePeerMirror["applyAdapterPage"]>[0]): never {
      // Both sides of Spine apply must be outside even a deferred aux transaction.
      db.exec("BEGIN IMMEDIATE");
      db.exec("ROLLBACK");
      peer.applyAdapterPage(page);
      db.exec("BEGIN IMMEDIATE");
      db.exec("ROLLBACK");
      expect(queue()).toHaveLength(2);
      throw new Error("crash");
    },
  };
  expect(() => drainVercelProjectionQueue(db, binding, adapter)).toThrow("crash");
  expect(queue()).toHaveLength(2);
  expect(peer.readAdapterCursor(origin, scope)).toBe("1");
  expect(drainVercelProjectionQueue(db, binding, { ...adapter, applyAdapterPage: () => false })).toBe(1);
  expect(queue().map(p => p.page_no)).toEqual([2]);
  expect(drainVercelProjectionQueue(db, binding, { ...adapter, applyAdapterPage(page) {
    expect(page.from).toBe("1");
    peer.applyAdapterPage(page);
    return peer.applyAdapterPage(page);
  } })).toBe(1);
  expect(drain()).toBe(0);
  expect(peer.list({ coll: "work_event" })).toHaveLength(1);
});

test("retirement fences stale writers and restarts, retries cleanup, and isolates the new origin", () => {
  const { db, peer, kernel, queue, drain } = setup();
  const mirror = new ProjectingVercelBoardMirror(db, binding);
  mirror.upsert("board", root, "board");
  mirror.recordEvents([handoff]);
  drain();
  const oldId = peer.list({ coll: "work" })[0]!.id;
  mirror.upsert("board", { ...root, version: 100 }, "board");
  const other = { connectionId: "other", generation: "other" };
  new ProjectingVercelBoardMirror(db, other).upsert("other", root, "board");
  expect(() => retireVercelProjectionGeneration(db, binding, {
    readAdapterCursor: peer.readAdapterCursor.bind(peer), applyAdapterPage: peer.applyAdapterPage.bind(peer),
    forgetPeer() { throw new Error("offline"); },
  })).toThrow("offline");
  expect(() => drain()).toThrow("retired");
  expect(queue()).toHaveLength(1);
  retireVercelProjectionGeneration(db, binding, peer);
  expect(peer.list({ includeDeleted: true })).toEqual([]);
  expect(peer.readAdapterCursor(origin, scope)).toBeNull();
  expect(kernel.writer.db.query("SELECT * FROM adapter_handoff").all()).toEqual([]);
  expect(() => new ProjectingVercelBoardMirror(db, binding)).toThrow("retired");
  const fresh = { ...binding, generation: "gen2" };
  seedVercelProjectionSnapshot(db, fresh);
  expect(() => mirror.tombstone("board", "42", "dev")).toThrow("retired");
  expect(() => drain()).toThrow("retired");
  expect(drainVercelProjectionQueue(db, fresh, peer)).toBe(1);
  expect(peer.list({ coll: "work" })[0]!.id).not.toBe(oldId);
  expect(peer.list({ originNodeId: "vercel:gen2" })).toHaveLength(3);
  expect(drainVercelProjectionQueue(db, other, peer)).toBe(1);
});
