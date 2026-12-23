import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  createMeshPeerLinks,
  handleBrokerMeshPeerLinkRoute,
  type MeshPeerChangesDeps,
  type MeshPeerLinks,
  type MeshPeerLinksConfig,
} from "./mesh-peer-link.js";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike, RuntimeRequestTransportContext } from "./portable-types.js";
import { openSpineKernel, type SpineKernel } from "./spine/index.js";
import { SpinePeerMirror } from "./spine/peer-mirror.js";

const A = "node_a";
const B = "node_b";
const cleanups: Array<() => void | Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    try { await cleanups.pop()!(); } catch {}
  }
});

function makeKernel(nodeId: string): SpineKernel {
  const dir = mkdtempSync(join(tmpdir(), "scout-peer-link-test-"));
  const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId, heartbeatMs: 0 });
  cleanups.push(() => {
    try { kernel.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  return kernel;
}

let idem = 0;
function seed(kernel: SpineKernel): void {
  kernel.writer.commit({
    op: "conversation.put", idem: `seed-${++idem}`,
    record: { id: "c-fleet", kind: "channel", title: "fleet", visibility: "workspace", shareMode: "shared", authorityNodeId: A },
  });
  kernel.writer.commit({
    op: "conversation.put", idem: `seed-${++idem}`,
    record: { id: "c-private", kind: "direct", title: "private", visibility: "private", shareMode: "local", authorityNodeId: A },
  });
}

function post(kernel: SpineKernel, id: string, conversationId = "c-fleet"): void {
  kernel.writer.commit({
    op: "message.post", idem: `post-${++idem}`,
    record: {
      id, conversationId, actorId: "agent-a", originNodeId: A, class: "agent", body: `hello ${id}`,
      visibility: "workspace", policy: "durable", createdAt: Date.now(),
    },
  });
}

type Peer = { url: string; kernel: { current: SpineKernel }; stop: () => Promise<void>; start: () => Promise<void> };

/** Serves A's peer change stream over real HTTP, the way the broker mounts it. */
async function servePeer(
  kernel: SpineKernel,
  transport: RuntimeRequestTransportContext = { transport: "local" },
  extra: Partial<MeshPeerChangesDeps> = {},
): Promise<Peer> {
  const ref = { current: kernel };
  let server: Server | null = null;
  let port = 0;
  const sockets = new Set<Socket>();
  const start = async () => {
    server = createServer((request, response) => {
      (request as unknown as RuntimeHttpRequestLike).transportContext = transport;
      const url = new URL(request.url ?? "/", "http://peer.test");
      void handleBrokerMeshPeerLinkRoute(
        request as unknown as RuntimeHttpRequestLike,
        response as unknown as RuntimeHttpResponseLike,
        url,
        request.method ?? "GET",
        {
          mirror: new SpinePeerMirror(ref.current.writer),
          changes: {
            reader: ref.current.reader,
            subscribeHead: (listener) => ref.current.writer.subscribeHead(listener),
            localNodeId: A,
            heartbeatMs: 200,
            ...extra,
          },
        },
      ).then((handled) => {
        if (!handled) {
          response.writeHead(404, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: "not_found" }));
        }
      });
    });
    server.on("connection", (socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
    });
    await new Promise<void>((resolve) => server!.listen(port, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  };
  const stop = async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = null;
  };
  await start();
  cleanups.push(stop);
  return { url: `http://127.0.0.1:${port}`, kernel: ref, stop, start };
}

const FAST: Partial<MeshPeerLinksConfig> = {
  initialBackoffMs: 50,
  maxBackoffMs: 200,
  refusedRetryMs: 100,
  unsupportedRetryMs: 100,
  idleTimeoutMs: 2_000,
  reconcileMs: 60_000,
};

function link(peer: Peer, mirror: SpinePeerMirror): MeshPeerLinks {
  const links = createMeshPeerLinks({
    listPeers: () => [{ keyId: "key-a", nodeId: A, label: "a", brokerUrl: peer.url }],
    peerFetch: (baseUrl, path, init) => fetch(`${baseUrl}${path}`, init),
    mirror,
    config: FAST,
  });
  cleanups.push(() => links.stop());
  return links;
}

async function until<T>(read: () => T | undefined | null | false, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const messageIds = (mirror: SpinePeerMirror) =>
  mirror.list({ originNodeId: A, coll: "message", limit: 1000 }).map((row) => row.id).sort();

describe("mesh peer links", () => {
  test("a shared message posted on the peer is in the mirror in well under a second", async () => {
    const a = makeKernel(A);
    seed(a);
    post(a, "m-before");
    const peer = await servePeer(a);
    const mirror = new SpinePeerMirror(makeKernel(B).writer);
    const links = link(peer, mirror);
    await until(() => links.status()[0]?.state === "live" && links.status()[0]?.synced);
    expect(messageIds(mirror)).toEqual(["m-before"]);

    const started = performance.now();
    post(a, "m-live");
    post(a, "m-private", "c-private");
    await until(() => mirror.list({ originNodeId: A, coll: "message", id: "m-live" }).length === 1);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(messageIds(mirror)).toEqual(["m-before", "m-live"]);
    expect(mirror.list({ originNodeId: A, coll: "conversation" }).map((row) => row.id)).toEqual(["c-fleet"]);
  });

  test("a reader that was away resumes from its cursor with no loss and no duplicates", async () => {
    const a = makeKernel(A);
    seed(a);
    const peer = await servePeer(a);
    const mirror = new SpinePeerMirror(makeKernel(B).writer);
    let links = link(peer, mirror);
    await until(() => links.status()[0]?.synced);
    post(a, "m-0");
    await until(() => messageIds(mirror).length === 1);

    // The reader goes away, and the peer's listener also drops for a while.
    links.stop();
    await peer.stop();
    const expected = ["m-0"];
    for (let i = 1; i <= 30; i += 1) {
      post(a, `m-${i}`);
      expected.push(`m-${i}`);
    }
    await peer.start();
    links = link(peer, mirror);
    await until(() => messageIds(mirror).length === expected.length);
    const status = links.status()[0]!;
    expect(status.resyncs).toBe(0);
    expect(status.replayed).toBe(0);
    expect(messageIds(mirror)).toEqual(expected.sort());
    expect(mirror.readCursor(A)?.seq).toBe(a.reader.head().seq);
  });

  test("reconnects with backoff while the peer is down and catches up when it returns", async () => {
    const a = makeKernel(A);
    seed(a);
    const peer = await servePeer(a);
    const mirror = new SpinePeerMirror(makeKernel(B).writer);
    const links = link(peer, mirror);
    await until(() => links.status()[0]?.synced);
    await peer.stop();
    await until(() => links.status()[0]?.state === "backoff" && links.status()[0]!.connects >= 3);
    post(a, "m-while-down");
    await peer.start();
    await until(() => messageIds(mirror).includes("m-while-down"));
    expect(links.status()[0]!.resyncs).toBe(0);
  });

  test("resyncs from a snapshot when the peer's store was replaced", async () => {
    const a = makeKernel(A);
    seed(a);
    post(a, "m-old-1");
    post(a, "m-old-2");
    const peer = await servePeer(a);
    const mirror = new SpinePeerMirror(makeKernel(B).writer);
    let links = link(peer, mirror);
    await until(() => messageIds(mirror).length === 2);
    links.stop();
    await peer.stop();

    const replaced = makeKernel(A);
    seed(replaced);
    post(replaced, "m-new-1");
    peer.kernel.current = replaced;
    await peer.start();
    links = link(peer, mirror);
    await until(() => messageIds(mirror).join() === "m-new-1");
    expect(mirror.readCursor(A)).toMatchObject({ storeId: replaced.reader.head().storeId, synced: true, resyncs: 1 });
    expect(links.status()[0]!.lastError).toBe("HTTP 409 store_mismatch");

    post(replaced, "m-new-2");
    await until(() => messageIds(mirror).length === 2);
  });

  test("resyncs from a snapshot when the peer compacted its log past the cursor", async () => {
    const a = makeKernel(A);
    seed(a);
    const peer = await servePeer(a);
    const mirror = new SpinePeerMirror(makeKernel(B).writer);
    let links = link(peer, mirror);
    await until(() => links.status()[0]?.synced);
    links.stop();

    for (let i = 0; i < 5; i += 1) post(a, `m-${i}`);
    a.writer.compactLog(a.reader.head().seq);
    links = link(peer, mirror);
    await until(() => messageIds(mirror).length === 5);
    expect(links.status()[0]!.lastError).toBe("HTTP 410 cursor_compacted");
    expect(mirror.readCursor(A)).toMatchObject({ synced: true, resyncs: 1, seq: a.reader.head().seq });
  });

  test("a node with two active keys gets one stable link", async () => {
    const a = makeKernel(A);
    seed(a);
    const peer = await servePeer(a);
    const mirror = new SpinePeerMirror(makeKernel(B).writer);
    let opened = 0;
    const links = createMeshPeerLinks({
      listPeers: () => [
        { keyId: "key-new", nodeId: A, label: "a", brokerUrl: peer.url },
        { keyId: "key-old", nodeId: A, label: "a", brokerUrl: peer.url },
      ],
      peerFetch: (baseUrl, path, init) => fetch(`${baseUrl}${path}`, init),
      mirror,
      config: { ...FAST, reconcileMs: 20 },
      log: (message) => { if (message.includes("opening")) opened += 1; },
    });
    cleanups.push(() => links.stop());
    await until(() => links.status()[0]?.state === "live");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(links.status()).toHaveLength(1);
    expect(links.status()[0]).toMatchObject({ keyId: "key-new", state: "live", connects: 1 });
    expect(opened).toBe(1);
  });

  test("local mirror SSE resumes a visibility sweep without importing peer data", async () => {
    const a = makeKernel(A);
    const b = makeKernel(B);
    seed(a);
    post(a, "m-hidden");
    const mirror = new SpinePeerMirror(b.writer);
    const links = link(await servePeer(a), mirror);
    await until(() => links.status()[0]?.synced && messageIds(mirror).length === 1);
    const local = await servePeer(b);
    const url = local.url + "/v1/mesh/peer-mirror/stream";
    const seq = b.writer.db.query<{ seq: number }>("SELECT MAX(mirror_seq) AS seq FROM peer_mirror_log").get()!.seq;
    a.writer.commit({
      op: "conversation.put", idem: `hide-${++idem}`,
      record: { id: "c-fleet", kind: "channel", title: "fleet", visibility: "private", shareMode: "local", authorityNodeId: A },
    });
    await until(() => links.status()[0]?.synced && !messageIds(mirror).length);
    const response = await fetch(url, { headers: { "Last-Event-ID": String(seq) } });
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const first = new TextDecoder().decode((await reader.read()).value);
    expect(first).toContain('"op":"del"');
    expect(first).not.toContain("snapshot");
    await reader.cancel();
    expect(b.reader.head().seq).toBe(0);
  });

  test("a peer without the route is marked unsupported; an unsigned remote caller is refused", async () => {
    const mirror = new SpinePeerMirror(makeKernel(B).writer);
    const links = createMeshPeerLinks({
      listPeers: () => [{ keyId: "key-a", nodeId: A, label: "a", brokerUrl: "http://old.peer" }],
      peerFetch: async () => new Response(JSON.stringify({ error: "not_found" }), { status: 404 }),
      mirror,
      config: FAST,
    });
    cleanups.push(() => links.stop());
    await until(() => links.status()[0]?.state === "unsupported");

    const a = makeKernel(A);
    const remote = await servePeer(a, { transport: "remote" });
    expect((await fetch(`${remote.url}/v1/mesh/peer-mirror/stream`)).status).toBe(403);
    const response = await fetch(`${remote.url}/v1/mesh/changes/stream`);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "peer_signature_required" });

    const observer = await servePeer(a, { transport: "remote", peer: { keyId: "key-b", tier: "observe" } });
    const refused = await fetch(`${observer.url}/v1/mesh/changes/stream`);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toEqual({ error: "control_tier_required" });
  });

  test("an open stream ends when the reader's grant is revoked", async () => {
    const a = makeKernel(A);
    seed(a);
    let grant: "observe" | "control" | undefined = "control";
    const peer = await servePeer(a, { transport: "remote", peer: { keyId: "key-b", tier: "control" } }, {
      peerGrantTier: (keyId) => (keyId === "key-b" ? grant : undefined),
      grantCheckMs: 20,
    });
    const response = await fetch(`${peer.url}/v1/mesh/changes/stream`);
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    while (!text.includes("event: snapshot-end")) {
      const { value, done } = await reader.read();
      if (done) throw new Error("stream ended before the snapshot finished");
      text += decoder.decode(value, { stream: true });
    }

    grant = undefined;
    const ended = await Promise.race([
      (async () => {
        for (;;) {
          const { done } = await reader.read();
          if (done) return true;
        }
      })(),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 2_000)),
    ]);
    expect(ended).toBe(true);
  });
});

test("mirror HTTP filters work events, rejects ahead cursors and stops replay on a hole", async () => {
  const kernel = makeKernel(A);
  const peer = await servePeer(kernel);
  const mirror = new SpinePeerMirror(kernel.writer);
  mirror.applyAdapterPage({ origin: "vercel:one", scope: "a", from: null, to: "3",
    entries: ["w", "x", "y"].map((workId, seq) => ({
      coll: "work_event", id: workId, op: "put", seq, ts: seq, rev: 1, record: { workId },
    })) });
  const url = peer.url + "/v1/mesh/peer-mirror";
  const page = await (await fetch(url + "?workId=w&coll=work_event")).json() as { rows: { id: string }[] };
  expect(page.rows.map(r => r.id)).toEqual(["w"]);
  expect((await fetch(url + "/stream?after=5")).status).toBe(409);
  kernel.writer.db.exec("DELETE FROM peer_mirror_log WHERE mirror_seq=2");
  const gap = await (await fetch(url + "/stream?after=1")).text();
  expect(gap).toContain("event: resync_required");
  expect(gap).not.toContain("event: change");
});
