import { expect, test } from "bun:test";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { conversationFollows, createFileStreamHandler } from "./broker-file-stream.js";
import { openSpineKernel } from "./spine/index.js";
import { isLocalSharedConversation } from "./spine/peer-changes.js";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike, RuntimeRequestTransportContext } from "./portable-types.js";
import type { TailEvent } from "./tail/types.js";

test("mesh follow binds a live session to its peer, streams edits while pinned and ends on revocation", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "mesh-follow-"));
  let allowed = true, stopped = false;
  let publish!: (e: TailEvent) => void;
  const owner = createFileStreamHandler({
    nodeId: "host", control: () => allowed, grantCheckMs: 25,
    forward: async () => { throw Error("no second hop"); },
    readBrief: async () => ({ status: 200, body: { identity: { nodeId: "host", harness: "claude", nativeSessionId: "session" },
      activity: { state: "working" }, model: "session-model", cwd, touchedFiles: [{ path: "a.ts", state: "read", lastTouchedAt: 1 }] } }),
    history: async () => [], subscribe: fn => { publish = fn; return () => { stopped = true; }; },
  });
  const peer = (keyId: string, tier: "control" | "observe" = "control"): RuntimeRequestTransportContext =>
    ({ transport: "remote", peer: { keyId, tier } });
  let context = peer("one");
  function serve(handler: typeof owner, remote: boolean) {
    const server = createServer((req, res) => {
      const request = req as unknown as RuntimeHttpRequestLike;
      request.transportContext = remote ? context : { transport: "loopback" };
      void handler(request, res as unknown as RuntimeHttpResponseLike, remote);
    });
    server.listen(0, "127.0.0.1");
    return server;
  }
  const host = serve(owner, true);
  const url = (server: typeof host) => "http://127.0.0.1:" + (server.address() as {port: number}).port;
  const proxy = serve(createFileStreamHandler({
    nodeId: "viewer", control: () => false,
    forward: async (node, body, signal) => {
      expect(node).toBe("host");
      return fetch(url(host), { method: "POST", body, headers: { "content-type": "application/json" }, signal });
    },
  }), false);
  const watch = crypto.randomUUID();
  const post = (path?: string, ref = "host/claude/session", server = proxy) => fetch(url(server), {
    method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(4500),
    body: JSON.stringify({ ref, watch, path }),
  });
  try {
    await writeFile(join(cwd,"a.ts"), "x".repeat(100000));
    await writeFile(join(cwd,"b.ts"), "before");
    context = peer("one", "observe");
    expect((await post()).status).toBe(403);
    context = { transport: "remote" };
    expect((await post()).status).toBe(403);
    context = peer("one");
    expect((await post(undefined, "other/claude/session", host)).status).toBe(403);
    const opened = await post();
    expect(opened.status).toBe(200);
    expect((await post()).status).toBe(409);
    const reader = opened.body!.pipeThrough(new TextDecoderStream()).getReader();
    let pending = "";
    async function next() {
      while (!pending.includes("\n")) {
        const { done, value } = await reader.read();
        if (done) return null;
        pending += value;
      }
      const [line, ...rest] = pending.split("\n");
      pending = rest.join("\n");
      return JSON.parse(line!);
    }
    expect(await next()).toMatchObject({ type: "session", model: "session-model" });
    context = peer("two");
    expect((await post("a.ts")).status).toBe(404);
    context = peer("one");
    expect((await post("unknown.ts")).status).toBe(404);
    expect((await post("a.ts")).status).toBe(200);
    expect((await next()).text.length).toBe(100000);
    const event = { id: "1", ts: 2, source: "claude", kind: "tool", cwd, sessionId: "session",
      raw: { tool: "Edit", path: "b.ts" } } as TailEvent;
    publish({ ...event, sessionId: "other" });
    publish(event);
    expect(await next()).toMatchObject({ type: "event", path: "b.ts" });
    expect(await next()).toMatchObject({ type: "snapshot", text: "before" });
    await writeFile(join(cwd,"b.ts"), "after");
    expect(await next()).toMatchObject({ type: "snapshot", text: "after" });
    const uuid = crypto.randomUUID();
    const resumed = { ...event, ts: 3, raw: { tool: "Edit", path: "b.ts", uuid } };
    publish(resumed);
    expect(await next()).toMatchObject({ type: "event", id: "session:" + uuid, at: 3 });
    publish({ ...resumed, id: "different-offset" });
    allowed = false;
    expect(await next()).toBeNull();
    expect(stopped).toBe(true);
  } finally {
    for (const server of [host, proxy]) { server.closeAllConnections(); server.close(); }
    await rm(cwd, { recursive: true, force: true });
  }
}, 7000);

test("followers share an exact conversation read and observe only committed changes to their scope", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "tail-changes-"));
  const kernel = openSpineKernel({ dbPath: join(cwd, "db.sqlite"), nodeId: "local", heartbeatMs: 0 });
  const room = { id: "room", kind: "channel", title: "Room", visibility: "private", shareMode: "shared", authorityNodeId: "local" };
  const post = (id: string, conversationId = room.id) => ({
    idem: id, op: "message.post" as const, record: {
      id, conversationId, actorId: "a", originNodeId: "local", class: "agent",
      body: id, visibility: "private", policy: "durable", createdAt: 1,
    },
  });
  const { writer, reader } = kernel;
  const first = new AbortController(), second = new AbortController(), other = new AbortController();
  try {
    writer.commit({ op: "conversation.put", idem: "open", record: room });
    writer.commit({ op: "conversation.put", idem: "b", record: { ...room, id: "other" } });
    const scopes: boolean[] = [];
    let subscriptions = 0;
    const follow = conversationFollows({
      subscribe: changed => {
        subscriptions++;
        const stop = writer.subscribeConversationChanges(changed);
        return () => { subscriptions--; stop(); };
      },
      read(id, remote) {
        scopes.push(remote);
        const row = reader.get("conversation", id).record;
        if (remote && !isLocalSharedConversation(row, "local")) return;
        return [];
      },
    });
    const received: string[] = [];
    follow(room.id, "peer", first.signal, rows => received.push(rows ? "one" : "lost"));
    follow(room.id, "peer", second.signal, rows => received.push(rows ? "two" : "revoked"));
    follow(room.id, undefined, other.signal, () => received.push("local"));
    // A write in the gap before the opening read joins it.
    writer.commit(post("m1"));
    await Promise.resolve();
    expect(subscriptions).toBe(2);
    expect(scopes).toEqual([true, false]);
    expect(received).toEqual(["one", "two", "local"]);
    expect(writer.commit(post("m1")).replayed).toBeTrue();
    writer.commit(post("another", "other"));
    expect(() => writer.commitBatch([post("rollback")], {
      beforeCommitInTx() { throw Error("undo"); },
    })).toThrow("undo");
    await Promise.resolve();
    expect(scopes).toHaveLength(2);
    writer.commitBatch([post("m2"), post("m3")]);
    writer.commit(post("m4"));
    await Promise.resolve();
    expect(scopes).toEqual([true, false, true, false]);
    expect(received.slice(3)).toEqual(["one", "two", "local"]);
    first.abort();
    writer.commit(post("m5"));
    writer.commit({ op: "conversation.put", idem: "private", record: { ...room, shareMode: "local" } });
    await Promise.resolve();
    expect(received.slice(6)).toEqual(["revoked", "local"]);
    expect(subscriptions).toBe(1);
    writer.commit(post("m6"));
    other.abort();
    await Promise.resolve();
    expect(subscriptions).toBe(0);
    expect(scopes).toHaveLength(6);
  } finally {
    first.abort();
    second.abort();
    other.abort();
    kernel.close();
    await rm(cwd, { recursive: true, force: true });
  }
});
