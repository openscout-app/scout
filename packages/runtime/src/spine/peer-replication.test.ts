import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openSpineKernel, type SpineKernel } from "./index.js";
import { openPeerChangeStream } from "./peer-changes.js";
import { SpinePeerMirror } from "./peer-mirror.js";
import { memberCompositeId, SpineError, type SpineChangeEntry } from "./types.js";

const NODE = "node_a";
const PEER = "node_b";
const tempDirs: string[] = [];
const kernels: SpineKernel[] = [];

function makeKernel(nodeId = NODE): SpineKernel {
  const dir = mkdtempSync(join(tmpdir(), "scout-spine-peer-test-"));
  tempDirs.push(dir);
  const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId, heartbeatMs: 0 });
  kernels.push(kernel);
  return kernel;
}

afterEach(() => {
  while (kernels.length > 0) {
    try { kernels.pop()!.close(); } catch {}
  }
  while (tempDirs.length > 0) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch {}
  }
});

let idem = 0;
const next = () => `idem-${++idem}`;

function putConversation(kernel: SpineKernel, id: string, shareMode: "shared" | "local") {
  kernel.writer.commit({
    op: "conversation.put",
    idem: next(),
    record: { id, kind: "channel", title: id, visibility: "workspace", shareMode, authorityNodeId: NODE, participantIds: ["op", "agent-a"] },
  });
}

function putMember(kernel: SpineKernel, conversationId: string, actorId: string) {
  kernel.writer.commit({
    op: "member.put",
    idem: next(),
    record: { conversationId, actorId, readSeq: 0, lastReadAt: 0 },
  });
}

function postMessage(kernel: SpineKernel, id: string, conversationId: string, options: { origin?: string; body?: string } = {}) {
  return kernel.writer.commit({
    op: "message.post",
    idem: next(),
    record: {
      id, conversationId, actorId: "agent-a", originNodeId: options.origin ?? NODE, class: "agent",
      body: options.body ?? `body of ${id}`, visibility: "workspace", policy: "durable", createdAt: Date.now(),
    },
  });
}

/** Seeds one shared and one local conversation with members and messages. */
function seed(kernel: SpineKernel) {
  kernel.writer.commit({
    op: "node.put", idem: next(),
    record: { id: NODE, meshId: "mesh", name: "a", advertiseScope: "mesh" },
  });
  kernel.writer.commit({
    op: "node.put", idem: next(),
    record: { id: PEER, meshId: "mesh", name: "b", advertiseScope: "mesh" },
  });
  kernel.writer.commit({
    op: "actor.put", idem: next(),
    record: { id: "agent-a", kind: "agent", displayName: "Agent A", authorityNodeId: NODE },
  });
  kernel.writer.commit({
    op: "actor.put", idem: next(),
    record: { id: "agent-b", kind: "agent", displayName: "Agent B", authorityNodeId: PEER },
  });
  putConversation(kernel, "c-shared", "shared");
  putMember(kernel, "c-shared", "agent-a");
  putConversation(kernel, "c-local", "local");
  putMember(kernel, "c-local", "agent-a");
  postMessage(kernel, "m-shared-1", "c-shared");
  postMessage(kernel, "m-local-1", "c-local");
  // Forwarded here by the peer: the peer serves it, this node must not.
  postMessage(kernel, "m-foreign-1", "c-shared", { origin: PEER });
}

type Frame = { id?: string; event: string; data: Record<string, unknown> };

async function readFrames(
  stream: ReadableStream<Uint8Array>,
  until: (frames: Frame[]) => boolean,
  timeoutMs = 2_000,
): Promise<{ frames: Frame[]; reader: ReadableStreamDefaultReader<Uint8Array> }> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  const frames: Frame[] = [];
  let buffer = "";
  const deadline = Date.now() + timeoutMs;
  while (!until(frames)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`timed out; got ${frames.map((f) => f.event).join(",")}`);
    const read = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("read timeout")), remaining)),
    ]);
    if (read.done) break;
    buffer += decoder.decode(read.value, { stream: true });
    let index = buffer.indexOf("\n\n");
    while (index >= 0) {
      const block = buffer.slice(0, index);
      buffer = buffer.slice(index + 2);
      index = buffer.indexOf("\n\n");
      const frame: Partial<Frame> = {};
      for (const line of block.split("\n")) {
        if (line.startsWith("id: ")) frame.id = line.slice(4);
        else if (line.startsWith("event: ")) frame.event = line.slice(7);
        else if (line.startsWith("data: ")) frame.data = JSON.parse(line.slice(6));
      }
      if (frame.event && frame.data) frames.push(frame as Frame);
    }
  }
  return { frames, reader };
}

function open(kernel: SpineKernel, after?: { after: number; storeId?: string; storeEpoch?: number }) {
  return openPeerChangeStream({
    reader: kernel.reader,
    subscribeHead: (listener) => kernel.writer.subscribeHead(listener),
    localNodeId: NODE,
    after,
    heartbeatMs: 0,
  });
}

const keys = (frames: Frame[], event: string) =>
  frames.filter((f) => f.event === event).map((f) => `${f.data.coll}:${f.data.id}`);

describe("peer change stream", () => {
  test("a snapshot sends only shared records, then streams live changes", async () => {
    const kernel = makeKernel();
    seed(kernel);
    const handle = open(kernel);
    const { frames, reader } = await readFrames(handle.stream, (f) => f.some((x) => x.event === "snapshot-end"));

    expect(frames[0]!.event).toBe("snapshot-begin");
    expect(keys(frames, "snapshot").sort()).toEqual([
      "actor:agent-a",
      "conversation:c-shared",
      `member:${memberCompositeId("c-shared", "agent-a")}`,
      "message:m-shared-1",
      `node:${NODE}`,
    ].sort());
    const head = kernel.reader.head();
    const end = frames.find((f) => f.event === "snapshot-end")!;
    expect(end.id).toBe(`${head.storeId}:${head.storeEpoch}:${head.seq}`);
    expect(end.data.seq).toBe(head.seq);

    postMessage(kernel, "m-local-2", "c-local");
    postMessage(kernel, "m-shared-2", "c-shared");
    const live = await readFramesFrom(reader, (f) => f.some((x) => x.event === "change"));
    expect(keys(live, "change")).toEqual(["message:m-shared-2"]);
    expect((live.find((f) => f.event === "change")!.data.record as { body: string }).body).toBe("body of m-shared-2");
    handle.close();
  });

  test("resuming from a cursor sends only what came after it, and cursor frames cover dropped entries", async () => {
    const kernel = makeKernel();
    seed(kernel);
    const head = kernel.reader.head();
    postMessage(kernel, "m-local-2", "c-local");
    postMessage(kernel, "m-shared-2", "c-shared");
    postMessage(kernel, "m-local-3", "c-local");
    const tail = kernel.reader.head().seq;

    const handle = open(kernel, { after: head.seq, storeId: head.storeId, storeEpoch: head.storeEpoch });
    const { frames } = await readFrames(handle.stream, (f) => f.some((x) => x.event === "cursor" && x.data.seq === tail));
    expect(keys(frames, "change")).toEqual(["message:m-shared-2"]);
    expect(frames.at(-1)!.event).toBe("cursor");
    handle.close();
  });

  test("a cursor from another store, a compacted log or the future is refused before the stream opens", () => {
    const kernel = makeKernel();
    seed(kernel);
    const head = kernel.reader.head();
    const refused = (after: { after: number; storeId?: string; storeEpoch?: number }) => {
      try {
        open(kernel, after).close();
        return null;
      } catch (error) {
        return error instanceof SpineError ? `${error.status} ${error.code}` : String(error);
      }
    };
    expect(refused({ after: 1, storeId: "store_other", storeEpoch: head.storeEpoch })).toBe("409 store_mismatch");
    expect(refused({ after: head.seq + 50, storeId: head.storeId, storeEpoch: head.storeEpoch })).toBe("409 cursor_ahead");
    kernel.writer.compactLog(head.seq);
    expect(refused({ after: 1, storeId: head.storeId, storeEpoch: head.storeEpoch })).toBe("410 cursor_compacted");
    // A snapshot still covers every shared record after compaction.
    expect(refused({ after: head.seq, storeId: head.storeId, storeEpoch: head.storeEpoch })).toBeNull();
  });

  test("a blob-backed message body is sent in full", async () => {
    const kernel = makeKernel();
    seed(kernel);
    const head = kernel.reader.head();
    const big = "x".repeat(70 * 1024);
    postMessage(kernel, "m-big", "c-shared", { body: big });
    const handle = open(kernel, { after: head.seq, storeId: head.storeId, storeEpoch: head.storeEpoch });
    const { frames } = await readFrames(handle.stream, (f) => f.some((x) => x.event === "change"));
    expect((frames.find((f) => f.event === "change")!.data.record as { body: string }).body).toBe(big);
    handle.close();
  });
});

async function readFramesFrom(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  until: (frames: Frame[]) => boolean,
): Promise<Frame[]> {
  const passthrough = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const read = await reader.read();
      if (read.done) controller.close();
      else controller.enqueue(read.value);
    },
  });
  return (await readFrames(passthrough, until)).frames;
}

describe("peer mirror", () => {
  const store = { storeId: "store_b", storeEpoch: 1 };
  const message = (seq: number, id: string, body: string): SpineChangeEntry => ({
    seq, ts: seq, coll: "message", id, rev: 1, op: "put",
    record: { id, conversationId: "c-shared", originNodeId: PEER, body, createdAt: seq },
  });

  test("applies entries once: a replay is a no-op and the cursor never moves back", () => {
    const kernel = makeKernel();
    const mirror = new SpinePeerMirror(kernel.writer);
    const gen = mirror.beginSnapshot(PEER, store);
    mirror.finishSnapshot(PEER, store, 10, gen);

    expect(mirror.applyEntries(PEER, store, [message(11, "m1", "one"), message(12, "m2", "two")], { cursorSeq: 12 }))
      .toEqual({ applied: 2, replayed: 0, ignored: 0, incompatible: false });
    expect(mirror.applyEntries(PEER, store, [message(11, "m1", "stale"), message(12, "m2", "two")], { cursorSeq: 11 }))
      .toEqual({ applied: 0, replayed: 2, ignored: 0, incompatible: false });

    const rows = mirror.list({ originNodeId: PEER, coll: "message" });
    expect(rows.map((row) => [row.id, row.record?.body])).toEqual([["m2", "two"], ["m1", "one"]]);
    expect(mirror.readCursor(PEER)).toMatchObject({ seq: 12, synced: true });
    // Mirror writes are not this node's records: its own log does not move.
    expect(kernel.reader.head().seq).toBe(0);
  });

  test("a delete leaves a tombstone that a late replay cannot undo", () => {
    const kernel = makeKernel();
    const mirror = new SpinePeerMirror(kernel.writer);
    mirror.finishSnapshot(PEER, store, 0, mirror.beginSnapshot(PEER, store));
    const member = (seq: number, op: "put" | "del"): SpineChangeEntry => ({
      seq, ts: seq, coll: "member", id: memberCompositeId("c-shared", "agent-b"), rev: seq, op,
      ...(op === "put" ? { record: { conversationId: "c-shared", actorId: "agent-b" } } : {}),
    });
    mirror.applyEntries(PEER, store, [member(5, "put"), member(6, "del")], { cursorSeq: 6 });
    mirror.applyEntries(PEER, store, [member(5, "put")], { cursorSeq: 6 });
    expect(mirror.list({ originNodeId: PEER, coll: "member" })).toEqual([]);
    expect(mirror.list({ originNodeId: PEER, coll: "member", includeDeleted: true })[0]).toMatchObject({ deleted: true, seq: 6 });
  });

  test("a resync sweeps rows the new snapshot did not send and leaves other peers alone", () => {
    const kernel = makeKernel();
    const mirror = new SpinePeerMirror(kernel.writer);
    mirror.finishSnapshot(PEER, store, 0, mirror.beginSnapshot(PEER, store));
    mirror.applyEntries(PEER, store, [message(500, "m1", "one"), message(501, "m2", "two")], { cursorSeq: 501 });
    const other = { storeId: "store_c", storeEpoch: 1 };
    mirror.finishSnapshot("node_c", other, 0, mirror.beginSnapshot("node_c", other));
    mirror.applyEntries("node_c", other, [message(3, "m9", "nine")], { cursorSeq: 3 });

    // The peer's store was replaced: its seqs restart, and m2 is gone there.
    const reset = { storeId: "store_b2", storeEpoch: 1 };
    const gen = mirror.beginSnapshot(PEER, reset);
    expect(mirror.readCursor(PEER)).toMatchObject({ synced: false, resyncs: 1 });
    mirror.applyEntries(PEER, reset, [message(7, "m1", "one again")], { snapshot: true });
    expect(mirror.finishSnapshot(PEER, reset, 7, gen)).toEqual({ swept: 1 });

    expect(mirror.list({ originNodeId: PEER }).map((row) => [row.id, row.storeId, row.seq])).toEqual([["m1", "store_b2", 7]]);
    expect(mirror.readCursor(PEER)).toMatchObject({ storeId: "store_b2", seq: 7, synced: true });
    expect(mirror.list({ originNodeId: "node_c" }).map((row) => row.id)).toEqual(["m9"]);
    // Live entries from the new store apply above the snapshot head.
    expect(mirror.applyEntries(PEER, reset, [message(8, "m3", "three")], { cursorSeq: 8 }).applied).toBe(1);
  });
});
