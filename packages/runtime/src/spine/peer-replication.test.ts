import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { VercelProjectionPeer } from "../vercel-board/projection-drainer.js";
import { openSpineKernel, type SpineKernel } from "./index.js";
import { openPeerChangeStream, peerSnapshotEntries } from "./peer-changes.js";
import { SpinePeerMirror, MIRROR_PAGE_SQL, MIRROR_TAIL_SQL, mirrorListQuery } from "./peer-mirror.js";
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

function postMessage(kernel: SpineKernel, id: string, conversationId: string, options: { origin?: string; body?: string; allowExistingId?: boolean } = {}) {
  return kernel.writer.commit({
    op: "message.post", allowExistingId: options.allowExistingId ?? false,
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
  test("visibility changes invalidate live and offline cursors and re-evaluate children", async () => {
    const kernel = makeKernel();
    for (const kind of ["need", "other"]) {
      kernel.writer.commit({ op: "decision.put", idem: next(),
        record: { id: kind, kind, status: "open", conversationId: "parent" } });
    }
    kernel.writer.commit({ op: "show.put", idem: next(),
      record: { id: "show", kind: "text", title: "demo", actorId: "a", conversationId: "parent" } });
    const head = kernel.reader.head();
    const snapshot = () => [...peerSnapshotEntries(kernel.reader, NODE, kernel.reader.head().seq)].map(e => e.id);
    expect(snapshot()).toEqual([]);
    const resume = { after: head.seq, storeId: head.storeId, storeEpoch: head.storeEpoch };
    const live = open(kernel, resume);
    putConversation(kernel, "parent", "shared");
    for (const handle of [live, open(kernel, resume)]) {
      const { frames } = await readFrames(handle.stream, f => f.length > 0);
      expect(frames[0]?.event).toBe("resync_required");
      handle.close();
    }
    expect(snapshot().sort()).toEqual(["need", "parent", "show"]);
    putConversation(kernel, "parent", "local");
    expect(snapshot()).toEqual([]);
  });

  test("origin and missing-to-null visibility changes retract previously shared records", async () => {
    const k = makeKernel();
    putConversation(k, "c", "shared");
    postMessage(k, "m", "c");
    const show = { id: "s", kind: "text", title: "test", actorId: "a", conversationId: "c" };
    k.writer.commit({ op: "show.put", idem: next(), record: show });
    const snapshot = () => [...peerSnapshotEntries(k.reader, NODE, k.reader.head().seq)].map(e => e.id);
    expect(snapshot()).toEqual(["c", "m", "s"]);
    const before = k.reader.head().seq;
    postMessage(k, "m", "c", { origin: PEER, allowExistingId: true });
    expect(k.reader.visibilityEpoch()).toBeGreaterThan(before);
    const middle = k.reader.head().seq;
    k.writer.commit({ op: "show.put", idem: next(), record: { ...show, shareMode: null } });
    expect(k.reader.visibilityEpoch()).toBeGreaterThan(middle);
    expect(snapshot()).toEqual(["c"]);
    expect(k.reader.get("conversation", "c").record?.previewText).toBe("body of m");
    const head = k.reader.head();
    expect([...peerSnapshotEntries(k.reader, NODE, head.seq)][0]?.record).toMatchObject({ previewText: null });
    const live = open(k, { after: head.seq, storeId: head.storeId, storeEpoch: head.storeEpoch });
    putConversation(k, "c", "shared");
    const { frames } = await readFrames(live.stream, f => f.some(x => x.event === "change"));
    live.close();
    expect(frames.find(x => x.event === "change")?.data).toMatchObject({
      coll: "conversation", record: { previewText: null },
    });
  });

  test("posts during a paged replacement cannot skip a parent or its member", () => {
    const k = makeKernel();
    for (let i = 100; i <= 300; i++) putConversation(k, String(i), "shared");
    for (const id of ["100", "300"]) putMember(k, id, "a");
    const snapshot = peerSnapshotEntries(k.reader, NODE, k.reader.head().seq);
    const first = snapshot.next().value!;
    for (const id of ["100", "300"]) postMessage(k, "m" + id, id);
    const rows = [first, ...snapshot];
    expect(new Set(rows.filter(e => e.coll === "conversation").map(e => e.id)).size).toBe(201);
    expect(rows.filter(e => e.coll === "member")).toHaveLength(2);
  });

  test("work hydration uses SQL rev and v1 skips hidden changes before budgeting", async () => {
    const k = makeKernel();
    const get = (path: string) => k.httpHandler(new Request("http://spine.local/v1/" + path));
    for (const [id, size] of [["p", 6000], ["q", 70000]] as const) {
      k.writer.db.query("INSERT INTO work VALUES (?1,?2,'shared','open',NULL,1,1,?3)").run(id, NODE,
        JSON.stringify({ id, projectId: id, authorityNodeId: NODE, shareMode: "shared", rev: 1, text: "x".repeat(size) }));
      k.writer.setWorkEdge(id, "needs", "a", true);
    }
    expect(await (await get("changes?after=0&maxBytes=512")).json()).toMatchObject({ changes: [], lastSeq: 2, hasMore: false });
    expect(k.reader.changes({ after: 1 }).changes[0]).toMatchObject({ rev: 2, record: { refOnly: true } });
    expect(k.reader.get("work", "q").record).toMatchObject({ rev: 2, needs: ["a"] });
    const page = await (await get("spine/work?projectId=q")).json() as { items: unknown[] };
    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({ id: "q", rev: 2, needs: ["a"] });
  });

  test("preview edges project into list, point, log and peer snapshot without a second copy", () => {
    const k = makeKernel();
    const db = k.writer.db;
    db.query("INSERT INTO work_event VALUES ('event','w',1,1,?1)").run(JSON.stringify({ id: "event", workId: "w" }));
    expect([...peerSnapshotEntries(k.reader, NODE, 0)]).toEqual([]);
    db.query("INSERT INTO work VALUES ('w',?1,'shared','open',NULL,1,1,?2)").run(NODE,
      JSON.stringify({ id: "w", authorityNodeId: NODE, shareMode: "shared" }));
    k.writer.setWorkEdge("w", "needs", "a", true);
    k.writer.setWorkEdge("w", "feedsBackTo", "b", true);
    k.writer.setWorkEdge("w", "needs", "a", true);
    const changes = k.reader.changes({ after: 0 }).changes;
    expect(k.reader.head().seq).toBe(2);
    expect(changes.at(-1)?.rev).toBe(3); // catch-up coalesces writes to a single key
    for (const row of [k.reader.get("work", "w").record, k.reader.list("work").items[0],
      changes.at(-1)?.record, [...peerSnapshotEntries(k.reader, NODE, 2)][0]?.record]) {
      expect(row).toMatchObject({ rev: 3, needs: ["a"], feedsBackTo: ["b"] });
    }
    expect([...peerSnapshotEntries(k.reader, NODE, 2)].map(entry => entry.id)).toEqual(["w", "event"]);
    k.writer.setWorkEdge("w", "needs", "a", false);
    expect(k.reader.get("work", "w").record?.needs).toEqual([]);
  });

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
  function begin(mirror: SpinePeerMirror, peer: string, ref: typeof store) {
    const enrollmentToken = mirror.enrollmentToken(peer);
    const syncGen = mirror.beginSnapshot(peer, ref, { enrollmentToken, previous: mirror.readCursor(peer) })!;
    return { enrollmentToken, syncGen };
  }

  const message = (seq: number, id: string, body: string): SpineChangeEntry => ({
    seq, ts: seq, coll: "message", id, rev: 1, op: "put",
    record: { id, conversationId: "c-shared", originNodeId: PEER, body, createdAt: seq },
  });

  test("two idle readers wake on a commit from another wrapper, with no timer or read on replay", async () => {
    const kernel = openSpineKernel({ dbPath: ":memory:", nodeId: NODE, heartbeatMs: 0 });
    kernels.push(kernel);
    let reads = 0;
    const db = new Proxy(kernel.writer.db, {
      get(target, key) {
        if (key !== "query") return Reflect.get(target, key);
        return (sql: string) => {
          if (sql === MIRROR_TAIL_SQL) reads++;
          return target.query(sql);
        };
      },
    });
    const writer = new Proxy(kernel.writer, {
      get: (target, key) => key === "db" ? db : Reflect.get(target, key),
    });
    const source = new SpinePeerMirror(writer);
    const peer = new SpinePeerMirror(writer);
    const other = new SpinePeerMirror(makeKernel("other").writer);
    const fence = begin(peer, PEER, store);
    peer.finishSnapshot(PEER, store, 0, fence);
    const abort = new AbortController();
    const settle = () => new Promise<void>(resolve => setImmediate(resolve));
    const clock = spyOn(globalThis, "setTimeout");
    try {
      const a = source.stream(abort.signal, 0).getReader();
      const b = source.stream(abort.signal, 0).getReader();
      const first = a.read();
      const second = b.read();
      await settle();
      expect(reads).toBe(2);
      expect(clock).not.toHaveBeenCalled();
      const row = message(1, "one", "text");
      other.forgetPeer(PEER);
      peer.applyEntries(PEER, store, [], fence);
      const adapter = { origin: "vercel:fixture", scope: "a", from: null, to: "1" };
      expect(() => peer.applyAdapterPage({ ...adapter, entries: [row, { ...row, rev: -1 }] })).toThrow();
      await settle();
      expect(reads).toBe(2);

      peer.applyEntries(PEER, store, [row], { ...fence, cursorSeq: 1 });
      for (const event of await Promise.all([first, second])) {
        expect(new TextDecoder().decode(event.value)).toContain('"id":"one"');
      }
      await settle();
      const after = reads;
      peer.applyEntries(PEER, store, [row], fence);
      peer.advanceCursor(PEER, store, 2, fence);
      await settle();
      expect(reads).toBe(after);
      await a.cancel();
      const pending = b.read();
      abort.abort();
      expect((await pending).done).toBe(true);
      peer.forgetPeer(PEER);
      await settle();
      expect(reads).toBe(after);
    } finally {
      abort.abort();
      clock.mockRestore();
    }
  });

  test("a parked reader sees adapter withdrawals and an origin reset across a page boundary", async () => {
    const { writer } = makeKernel();
    const mirror = new SpinePeerMirror(writer);
    const board = new VercelProjectionPeer(writer);
    const origin = "vercel:reader";
    const abort = new AbortController();
    const reader = mirror.stream(abort.signal, 0).getReader();
    const read = async () => new TextDecoder().decode((await reader.read()).value);
    const page = { origin, scope: "coordination/v1", from: null, to: "1" };
    try {
      const first = read();
      await new Promise<void>(resolve => setImmediate(resolve));
      const entries = Array.from({ length: 65 }, (_, i) => message(i + 1, "m" + i, "message"));
      expect(board.applyAdapterPage({ ...page, entries })).toBe(true);
      expect(await first).toContain("id: 1\n");
      for (let i = 2; i <= entries.length; i++) expect(await read()).toContain("id: " + i + "\n");
      const withdrawal = read();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(board.withdrawAdapterPage(origin, "1", "2", [{ coll: "message", id: "m0", op: "del" }])).toBe(true);
      expect(await withdrawal).toContain('"op":"del"');
      const reset = read();
      await new Promise<void>(resolve => setImmediate(resolve));
      board.forgetPeer(origin);
      let event = await reset;
      while (event.includes('"op":"del"')) event = await read();
      expect(event).toContain('"op":"origin_reset"');
    } finally {
      abort.abort();
      await reader.cancel();
    }
  });

  test("all mirror list shapes, snapshot and tail use indexed seeks", () => {
    const { reader } = makeKernel();
    for (let mask = 0; mask < 64; mask++) {
      const { sql, params } = mirrorListQuery({
        originNodeId: mask & 1 ? PEER : undefined, coll: mask & 2 ? "work" : undefined,
        id: mask & 4 ? "w" : undefined, conversationId: mask & 8 ? "c" : undefined,
        includeDeleted: !!(mask & 16), workId: mask & 32 ? "w" : undefined,
      });
      expect(reader.auditQuery(sql, params).violations).toEqual([]);
    }
    expect(reader.auditQuery(MIRROR_PAGE_SQL, ["", "", ""]).violations).toEqual([]);
    expect(reader.auditQuery(MIRROR_TAIL_SQL, [0]).violations).toEqual([]);
  });

  test("startup peer purge preserves adapter bookmarks and immutable handoffs across scopes", () => {
    const mirror = new SpinePeerMirror(makeKernel().writer);
    const origin = "vercel:one";
    const id = "vercel-board:conn:h1";
    expect(mirror.applyAdapterPage({ origin, scope: "messages", from: null, to: "2", entries: [
      message(1, id, "ordinary"), { ...message(2, id, ""), op: "del", rev: 2, record: undefined },
    ] })).toBe(true);
    expect(mirror.list()).toEqual([]);
    for (const [scope, rev] of [["claimed", 1], ["completed", 2]] as const) {
      const id = rev === 1 ? "vercel-board:conn:h1" : "alternate-id";
      expect(mirror.applyAdapterPage({ origin, scope, from: null, to: "42", entries: [
        { ...message(rev, id, scope), rev, coll: "work_event", record: { id, kind: scope, cursor: "h1" } },
      ] })).toBe(true);
    }
    mirror.purgeRevokedPeers(new Set());
    expect(mirror.readAdapterCursor(origin, "completed")).toBe("42");
    expect(mirror.list()[0]?.record?.kind).toBe("claimed");
    expect(mirror.mirrorHead()).toBe(3);
  });

  test("scoped CAS includes empty pages and terminal tombstones; snapshot and tail share one boundary", async () => {
    const kernel = makeKernel();
    const mirror = new SpinePeerMirror(kernel.writer);
    const origin = "vercel:adapter";
    const page = { origin, scope: "a", from: null, to: "1", entries: [] as SpineChangeEntry[] };
    expect(mirror.applyAdapterPage(page)).toBe(true);
    expect(mirror.applyAdapterPage({ ...page, entries: [message(1, "bad", "bad")] })).toBe(false);
    expect(() => mirror.applyAdapterPage({ ...page, from: "1", to: "2", entries: [
      message(1, "rolled-back", "bad"), { ...message(2, "bad", "bad"), rev: -1 },
    ] })).toThrow("Invalid source version");
    expect(mirror.readAdapterCursor(origin, "a")).toBe("1");
    expect(mirror.list()).toEqual([]);
    const entries = Array.from({ length: 1001 }, (_, i) => message(i, String(i), "old"));
    expect(mirror.applyAdapterPage({ ...page, scope: "b", entries })).toBe(true);
    const abort = new AbortController();
    const stream = mirror.stream(abort.signal);
    const original = entries[999]!;
    expect(mirror.applyAdapterPage({ ...page, from: "1", to: "2", entries: [
      { ...original, op: "del", rev: 2 }, original, { ...original, rev: 3 },
    ] })).toBe(true);
    expect(mirror.readAdapterCursor(origin, "b")).toBe("1");
    expect(mirror.list({ id: "999", includeDeleted: true })[0]).toMatchObject({ record: null, deleted: true, rev: 2 });
    const { frames } = await readFrames(stream, f => f.at(-1)?.event === "change");
    expect(frames.filter(f => f.event === "snapshot")).toHaveLength(1001);
    expect(frames.at(-2)?.id).toBe("1001");
    expect(frames.at(-1)?.data).toMatchObject({ mirrorSeq: 1002, op: "del", id: "999" });
    abort.abort();
    expect(kernel.reader.head().seq).toBe(0);
    mirror.forgetPeer(origin);
    const replay = await readFrames(mirror.stream(new AbortController().signal, 1002),
      f => f.at(-1)?.data.op === "origin_reset");
    expect(replay.frames.at(-1)?.data.op).toBe("origin_reset");
    expect(replay.frames.every(f => f.data.row === null)).toBe(true);
    await replay.reader.cancel();
  });

  test("applies entries once: a replay is a no-op and the cursor never moves back", () => {
    const kernel = makeKernel();
    const mirror = new SpinePeerMirror(kernel.writer);
    const fence = begin(mirror, PEER, store);
    mirror.finishSnapshot(PEER, store, 10, fence);

    expect(mirror.applyEntries(PEER, store, [message(11, "m1", "one"), message(12, "m2", "two")], { ...fence, cursorSeq: 12 }))
      .toEqual({ applied: 2, replayed: 0, ignored: 0, incompatible: false });
    expect(mirror.applyEntries(PEER, store, [message(11, "m1", "stale"), message(12, "m2", "two")], { ...fence, cursorSeq: 11 }))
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
    const storeFence = begin(mirror, PEER, store);
    mirror.finishSnapshot(PEER, store, 0, storeFence);
    const member = (seq: number, op: "put" | "del"): SpineChangeEntry => ({
      seq, ts: seq, coll: "member", id: memberCompositeId("c-shared", "agent-b"), rev: seq, op,
      ...(op === "put" ? { record: { conversationId: "c-shared", actorId: "agent-b" } } : {}),
    });
    mirror.applyEntries(PEER, store, [member(5, "put"), member(6, "del")], { ...storeFence, cursorSeq: 6 });
    mirror.applyEntries(PEER, store, [member(5, "put")], { ...storeFence, cursorSeq: 6 });
    expect(mirror.list({ originNodeId: PEER, coll: "member" })).toEqual([]);
    expect(mirror.list({ originNodeId: PEER, coll: "member", includeDeleted: true })[0]).toMatchObject({ deleted: true, seq: 6 });
  });

  test("a resync sweeps rows the new snapshot did not send and leaves other peers alone", () => {
    const kernel = makeKernel();
    const mirror = new SpinePeerMirror(kernel.writer);
    const storeFence = begin(mirror, PEER, store);
    mirror.finishSnapshot(PEER, store, 0, storeFence);
    mirror.applyEntries(PEER, store, [message(500, "m1", "one"), message(501, "m2", "two")], { ...storeFence, cursorSeq: 501 });
    const other = { storeId: "store_c", storeEpoch: 1 };
    const otherFence = begin(mirror, "node_c", other);
    mirror.finishSnapshot("node_c", other, 0, otherFence);
    mirror.applyEntries("node_c", other, [message(3, "m9", "nine")], { ...otherFence, cursorSeq: 3 });

    // The peer's store was replaced: its seqs restart, and m2 is gone there.
    const reset = { storeId: "store_b2", storeEpoch: 1 };
    const fence = begin(mirror, PEER, reset);
    expect(mirror.readCursor(PEER)).toMatchObject({ synced: false, resyncs: 1 });
    mirror.applyEntries(PEER, reset, [message(7, "m1", "one again")], { ...fence, snapshot: true });
    expect(mirror.finishSnapshot(PEER, reset, 7, fence)).toEqual({ swept: 1 });
    expect(kernel.writer.db.query("SELECT op FROM peer_mirror_log ORDER BY mirror_seq DESC LIMIT 1").get())
      .toEqual({ op: "origin_reset" });

    expect(mirror.list({ originNodeId: PEER }).map((row) => [row.id, row.storeId, row.seq])).toEqual([["m1", "store_b2", 7]]);
    expect(mirror.readCursor(PEER)).toMatchObject({ storeId: "store_b2", seq: 7, synced: true });
    expect(mirror.list({ originNodeId: "node_c" }).map((row) => row.id)).toEqual(["m9"]);
    // Live entries from the new store apply above the snapshot head.
    expect(mirror.applyEntries(PEER, reset, [message(8, "m3", "three")], { ...fence, cursorSeq: 8 }).applied).toBe(1);
  });
});
