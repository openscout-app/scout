import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertAction } from "../sql-gate.js";
import { openSpineKernel, type SpineKernel } from "./index.js";
import { SpineReaderPool } from "./reader.js";
import { formatSseChangeFrame, openSpineChangeStream } from "./stream.js";
import type { SpineChangeEntry, SpineCommand } from "./types.js";
import { changesPageJson } from "./wire-change.js";
import { executeWorkCommit } from "./work-commit.js";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const fn of cleanups.splice(0)) fn(); });

function setup(): { kernel: SpineKernel; dbPath: string; commit: (op: SpineCommand["op"], record: object) => void } {
  const dir = mkdtempSync(join(tmpdir(), "spine-wire-"));
  const dbPath = join(dir, "spine.sqlite");
  const kernel = openSpineKernel({ dbPath, nodeId: "local", heartbeatMs: 0 });
  cleanups.push(() => { kernel.close(); rmSync(dir, { recursive: true, force: true }); });
  let idem = 0;
  return { kernel, dbPath, commit: (op, record) => { kernel.writer.commit({ op, idem: `k${idem++}`, record } as SpineCommand); } };
}
const message = (id: string, extra: object = {}) => ({ id, conversationId: "c", actorId: "a", originNodeId: "local", class: "agent",
  body: "hello", visibility: "private", policy: "durable", createdAt: 1, ...extra });
const node = (id: string, name = id) => ({ id, meshId: "m", name, advertiseScope: "local" });

/** One record of every kind the log joins, with text that is easy to encode differently. */
function seed({ kernel, commit }: ReturnType<typeof setup>) {
  const awkward = "quote \" slash / \\ tab\t line\nfeed\r é → 🛰️ \u2028 \u0001 \ud800";
  commit("conversation.put", { id: "c", kind: "direct", title: awkward, visibility: "private", shareMode: "local", authorityNodeId: "local" });
  commit("member.put", { conversationId: "c", actorId: "a", readSeq: 0, lastReadAt: 0 });
  commit("actor.put", { id: "a", kind: "agent", displayName: awkward });
  commit("node.put", { ...node("n:1"), metadata: { 10: "ten", 2: "two", ratio: 1e21, tiny: 1e-7, off: false, none: null, empty: {} } });
  commit("message.post", message("m1", { body: awkward }));
  commit("message.post", message("blob", { body: "b".repeat(80_000) }));
  commit("message.post", message("fat", { metadata: { pad: "p".repeat(70_000) } }));
  commit("actor.put", { id: "fat-actor", kind: "agent", displayName: "Fat", metadata: { pad: "p".repeat(70_000) } });
  commit("flight.put", { id: "f", invocationId: "i", generation: 1, requesterId: "a", targetActorId: "a", state: "running", startedAt: 1, updatedAt: 1 });
  executeWorkCommit(kernel.writer.db, { requesterId: "a", idem: "work", intent: "seed", allowPhase: [null], changes: ["w1", "w2"].map((id) => ({
    expectedRev: 0, record: { kind: "work_item", id, title: awkward, createdById: "a", createdAt: 1, updatedAt: 1, state: "open", acceptanceState: "none" },
    events: [{ id: "created-" + id, recordKind: "work_item", recordId: id, kind: "created", actorId: "a", at: 1, summary: awkward }],
  })) });
  kernel.writer.setWorkEdge("w1", "needs", "w2", true);
  commit("node.put", node("gone"));
  kernel.writer.commit({ op: "node.del", idem: "gone", id: "gone" });
}

async function frames(stream: ReadableStream<Uint8Array>, count: number): Promise<Uint8Array[]> {
  const reader = stream.getReader();
  const out: Uint8Array[] = [];
  while (out.length < count) {
    const { value, done } = await reader.read();
    if (done) break;
    out.push(value);
  }
  reader.releaseLock();
  return out;
}

describe("Spine changes in wire form", () => {
  test("pages and frames are the bytes that serializing the joined records would give", () => {
    const ctx = setup();
    seed(ctx);
    const { reader } = ctx.kernel;
    const page = reader.changesWire({ after: 0, limit: 500 });
    expect(new Set(page.changes.map((change) => change.coll))).toEqual(
      new Set(["conversation", "member", "actor", "node", "message", "flight", "work", "work_event"]));

    // The reference joins each record through the point read, parses it and serializes it again.
    const log = ctx.kernel.writer.db.query<SpineChangeEntry>("SELECT seq, ts, coll, id, rev, op FROM log ORDER BY seq").all();
    for (const change of page.changes) {
      const row = log.find((entry) => entry.seq === change.seq)!;
      const record = row.op === "put" ? reader.get(row.coll, row.id).record! : undefined;
      const expected: SpineChangeEntry = { ...row, ...(record ? { record } : {}) };
      if (row.id === "blob" || row.id === "fat" || row.id === "fat-actor") {
        expect(change.entry.record).toMatchObject({ refOnly: true });
        expected.record = change.entry.record!;
      }
      expect(change.json).toBe(JSON.stringify(expected));
      expect(Buffer.from(change.frame).toString("utf8")).toBe(formatSseChangeFrame(page.head.storeEpoch, expected));
    }

    const { changes, lastSeq, hasMore, head, bytes } = reader.changes({ after: 0, limit: 500 });
    const body = changesPageJson(page);
    expect(body).toBe(JSON.stringify({ changes, lastSeq, hasMore, head }));
    expect([page.bytes, bytes]).toEqual([Buffer.byteLength(body), Buffer.byteLength(body)]);
  });

  test("stored text with line breaks still fits in one SSE data line", () => {
    const { kernel, commit } = setup();
    commit("node.put", node("n"));
    kernel.writer.db.query("UPDATE node SET data_json = ?1 WHERE id = 'n'").run(JSON.stringify(node("n"), null, 2));
    const [change] = kernel.reader.changesWire({ after: 0 }).changes;
    expect(change!.json).not.toContain("\n");
    expect(change!.entry.record).toEqual(node("n"));
  });

  test("readers at one cursor share a page until the head moves, and cursor errors still apply", () => {
    const { kernel, commit } = setup();
    commit("node.put", node("n1"));
    const first = kernel.reader.changesWire({ after: 0 });
    expect(kernel.reader.changesWire({ after: 0 })).toBe(first);
    expect(kernel.reader.changesWire({ after: 0, limit: 1 })).not.toBe(first);
    expect(kernel.reader.changesWire({ after: 0, collections: ["actor"] }).changes).toEqual([]);
    expect(() => kernel.reader.changesWire({ after: 0, storeEpoch: 99 })).toThrow("epoch mismatch");
    // In-process callers get entries of their own.
    expect(kernel.reader.changes({ after: 0 }).changes[0]).not.toBe(first.changes[0]!.entry);

    commit("node.put", node("n1", "renamed"));
    const second = kernel.reader.changesWire({ after: 0 });
    expect(second.changes.map((change) => (change.entry.record as { name: string }).name)).toEqual(["renamed"]);
    expect(second.lastSeq).toBe(2);
  });

  test("byte-capped lists stop reading rows at the first overflow plus one lookahead", () => {
    const { kernel, dbPath, commit } = setup();
    for (let i = 0; i < 40; i++) commit("node.put", node("n" + i, "x".repeat(1024)));
    const db = new Database(dbPath, { readonly: true });
    cleanups.unshift(() => db.close());
    const reader = new SpineReaderPool({ dbPath: ":memory:", blobs: kernel.blobs, sharedMemoryDb: db as never });
    // Two head rows, one result, one rejected row, and the terminal-row lookahead.
    const first = assertAction(db, () => reader.list("node", {}, { limit: 500, maxBytes: 2000 }),
      { statements: 5, rows: 5, bytes: 6000 }, ["unbounded"]);
    expect(first.items).toHaveLength(1);
    expect(first.hasMore).toBe(true);
    expect(first.nextCursor).toBeTruthy();
    const large = assertAction(db, () => reader.list("node", {}, { maxBytes: 512 }),
      { statements: 5, rows: 4, bytes: 6000 }, ["unbounded"]);
    expect(large.items).toEqual(first.items);
    expect(large.nextCursor).toBe(first.nextCursor);
    // Stopping after the first large record must release the statement for reuse.
    const rest = reader.list("node", {}, { before: large.nextCursor, limit: 500 });
    expect(rest.items).toHaveLength(39);
    expect(rest.hasMore).toBe(false);
    expect(rest.nextCursor).toBeNull();
  });

  test("a second subscriber costs a head read, not another join", () => {
    const { kernel, dbPath, commit } = setup();
    commit("conversation.put", { id: "c", kind: "direct", title: "C", visibility: "private", shareMode: "local", authorityNodeId: "local" });
    for (let i = 0; i < 20; i++) commit("message.post", message("m" + i));
    const db = new Database(dbPath, { readonly: true });
    cleanups.unshift(() => db.close());
    const reader = new SpineReaderPool({ dbPath: ":memory:", blobs: kernel.blobs, sharedMemoryDb: db as never });
    const read = () => reader.changesWire({ after: 1 });
    // BEGIN and COMMIT, the head (2), the log page, and one keyed read per change.
    // The gate calls the head's `WHERE singleton = 1` unbounded: its key is a literal.
    expect(assertAction(db, read, { statements: 25, rows: 42, bytes: 16_384 }, ["unbounded"]).changes).toHaveLength(20);
    assertAction(db, read, { statements: 4, rows: 2, bytes: 512 }, ["unbounded"]);
  });
});

describe("Spine change stream fan-out", () => {
  const open = (kernel: SpineKernel, options: Partial<Parameters<typeof openSpineChangeStream>[0]> = {}) => openSpineChangeStream({
    reader: kernel.reader, subscribeHead: (listener) => kernel.writer.subscribeHead(listener), after: 0, heartbeatMs: 0, ...options,
  });

  test("subscribers share each frame; only a rewritten entry gets its own", async () => {
    const { kernel, commit } = setup();
    commit("node.put", node("n1"));
    const plain = [open(kernel), open(kernel), open(kernel, { filter: (entry) => entry })];
    const rewritten = open(kernel, { filter: (entry) => ({ ...entry, record: { id: entry.id } }) });
    commit("node.put", node("n2"));
    const [a, b, kept] = await Promise.all(plain.map(({ stream }) => frames(stream, 2)));
    const own = await frames(rewritten.stream, 2);
    // The live frame of each subscriber is the same object.
    expect(b![1]).toBe(a![1]!);
    expect(kept![1]).toBe(a![1]!);
    expect(Buffer.from(own[1]!).toString()).toContain('"record":{"id":"n2"}}');
    expect(Buffer.from(a![1]!).toString()).toContain('"name":"n2"');
    for (const handle of [...plain, rewritten]) handle.close();
  });

  test("a collection list drops other entries, parses none and still advances the cursor", async () => {
    const { kernel, commit } = setup();
    commit("actor.put", { id: "a", kind: "agent", displayName: "A" });
    commit("node.put", node("n1"));
    const handle = open(kernel, { collections: ["actor"] });
    const [change, cursor] = (await frames(handle.stream, 2)).map((frame) => Buffer.from(frame).toString());
    expect(change).toStartWith("id: 1:1\nevent: change\n");
    expect(cursor).toBe('id: 1:2\nevent: cursor\ndata: {"seq":2}\n\n');
    handle.close();
  });

  test("a stalled subscriber is shed while the others receive every commit", async () => {
    const { kernel, commit } = setup();
    const shed: string[] = [];
    const stalled = open(kernel, { maxPendingFrames: 3, onShed: (reason) => shed.push(reason) });
    const healthy = Array.from({ length: 5 }, () => open(kernel, { maxPendingFrames: 3, onShed: () => shed.push("healthy") }));
    const reads = healthy.map(({ stream }) => frames(stream, 41)); // `: connected`, then 40 changes
    for (let i = 0; i < 40; i++) {
      commit("node.put", node("n" + i));
      await Bun.sleep(0);
    }
    for (const received of await Promise.all(reads)) {
      expect(received.slice(1).map((frame) => Buffer.from(frame).toString().match(/^id: 1:(\d+)/)![1]))
        .toEqual(Array.from({ length: 40 }, (_, i) => String(i + 1)));
    }
    expect(shed).toEqual(["backpressure_limit_exceeded"]);
    // What it had buffered is bounded, and the stream has ended.
    expect((await frames(stalled.stream, 100)).length).toBeLessThanOrEqual(3);
    for (const handle of healthy) handle.close();
  });
});
