import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "../portable-types.js";
import { openSpineKernel, type SpineKernel } from "./index.js";

const tempDirs: string[] = [];

function makeKernel(opts: { maxPendingFrames?: number; onStreamShed?: (reason: string) => void } = {}): SpineKernel {
  const dir = mkdtempSync(join(tmpdir(), "scout-spine-http-test-"));
  tempDirs.push(dir);
  return openSpineKernel({
    dbPath: join(dir, "spine.sqlite"),
    nodeId: "node_http_1",
    heartbeatMs: 0,
    maxPendingFrames: opts.maxPendingFrames,
    onStreamShed: opts.onStreamShed,
  });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

type ParsedSseEvent = { id?: string; event?: string; data?: string };

async function readSseEvents(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  count: number,
  timeoutMs = 2000,
): Promise<ParsedSseEvent[]> {
  const decoder = new TextDecoder();
  const events: ParsedSseEvent[] = [];
  let buffer = "";

  const deadline = Date.now() + timeoutMs;
  while (events.length < count) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`Timed out waiting for ${count} SSE events (got ${events.length})`);
    }
    const next = await Promise.race([
      reader.read(),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("SSE read timeout")), remaining)),
    ]);
    if (next.done) break;
    buffer += decoder.decode(next.value, { stream: true });

    let sepIdx = buffer.indexOf("\n\n");
    while (sepIdx >= 0) {
      const rawBlock = buffer.slice(0, sepIdx);
      buffer = buffer.slice(sepIdx + 2);
      const evt: ParsedSseEvent = {};
      for (const line of rawBlock.split("\n")) {
        if (line.startsWith("id: ")) evt.id = line.slice(4);
        else if (line.startsWith("event: ")) evt.event = line.slice(7);
        else if (line.startsWith("data: ")) evt.data = line.slice(6);
      }
      if (evt.event || evt.data) events.push(evt);
      if (events.length >= count) break;
      sepIdx = buffer.indexOf("\n\n");
    }
  }
  return events;
}

describe("Spine HTTP 6-shape router & unified replay-into-live SSE stream", () => {
  test("serves all 6 wire shapes with Scout-Seq and Scout-Store headers on every response", async () => {
    const kernel = makeKernel();
    try {
      // 1. GET /v1/head
      const headRes = await kernel.httpHandler(new Request("http://spine.local/v1/head"));
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get("scout-seq")).toBe("0");
      const storeHeader = headRes.headers.get("scout-store");
      expect(storeHeader).toMatch(/^store_.+:1$/);
      const headJson = await headRes.json() as { seq: number; storeId: string; storeEpoch: number };
      expect(headJson.seq).toBe(0);

      // 6. POST /v1/commands
      const cmdRes = await kernel.httpHandler(new Request("http://spine.local/v1/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          op: "conversation.put",
          idem: "http_conv_1",
          record: {
            id: "conv_http",
            kind: "direct",
            title: "HTTP DM",
            visibility: "private",
            shareMode: "local",
            authorityNodeId: "node_http_1",
          },
        }),
      }));
      expect(cmdRes.status).toBe(201);
      expect(cmdRes.headers.get("scout-seq")).toBe("1");
      expect(cmdRes.headers.get("scout-store")).toBe(storeHeader);

      // Idempotent replay returns 200 with same seq.
      const replayRes = await kernel.httpHandler(new Request("http://spine.local/v1/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          op: "conversation.put",
          idem: "http_conv_1",
          record: {
            id: "conv_http",
            kind: "direct",
            title: "HTTP DM",
            visibility: "private",
            shareMode: "local",
            authorityNodeId: "node_http_1",
          },
        }),
      }));
      expect(replayRes.status).toBe(200);
      const replayBody = await replayRes.json() as { seq: number; replayed: boolean };
      expect(replayBody.replayed).toBe(true);
      expect(replayBody.seq).toBe(1);

      // 2. GET /v1/<collection>
      const listRes = await kernel.httpHandler(new Request("http://spine.local/v1/conversations?kind=direct&limit=10"));
      expect(listRes.status).toBe(200);
      expect(listRes.headers.get("scout-seq")).toBe("1");
      const listBody = await listRes.json() as { items: Array<{ id: string }> };
      expect(listBody.items.map((c) => c.id)).toEqual(["conv_http"]);

      // Unindexed filter returns 400 with Scout-Seq + Scout-Store headers.
      const badFilterRes = await kernel.httpHandler(new Request("http://spine.local/v1/conversations?title=HTTP"));
      expect(badFilterRes.status).toBe(400);
      expect(badFilterRes.headers.get("scout-seq")).toBe("1");
      expect(badFilterRes.headers.get("scout-store")).toBe(storeHeader);

      // 3. GET /v1/<collection>/<id>
      const getRes = await kernel.httpHandler(new Request("http://spine.local/v1/conversation/conv_http"));
      expect(getRes.status).toBe(200);
      const getBody = await getRes.json() as { record: { id: string; title: string } };
      expect(getBody.record.title).toBe("HTTP DM");

      // 4. GET /v1/changes
      const changesRes = await kernel.httpHandler(new Request("http://spine.local/v1/changes?after=0&limit=50"));
      expect(changesRes.status).toBe(200);
      const changesBody = await changesRes.json() as { changes: Array<{ seq: number; coll: string; id: string }>; lastSeq: number };
      expect(changesBody.lastSeq).toBe(1);
      expect(changesBody.changes).toHaveLength(1);
      expect(changesBody.changes[0]!.id).toBe("conv_http");
    } finally {
      kernel.close();
    }
  });

  test("SSE unified replay-into-live catches up, streams live commits, and resumes via Last-Event-ID", async () => {
    const kernel = makeKernel();
    try {
      kernel.writer.commit({
        op: "node.put",
        idem: "sse_n1",
        record: { id: "n1", meshId: "m", name: "N1", advertiseScope: "local" },
      });
      kernel.writer.commit({
        op: "node.put",
        idem: "sse_n2",
        record: { id: "n2", meshId: "m", name: "N2", advertiseScope: "local" },
      });

      const ac1 = new AbortController();
      const streamRes1 = await kernel.httpHandler(new Request("http://spine.local/v1/changes/stream?after=0", {
        signal: ac1.signal,
      }));
      expect(streamRes1.status).toBe(200);
      expect(streamRes1.headers.get("content-type")).toContain("text/event-stream");
      const reader1 = streamRes1.body!.getReader();

      // Replay delivers seq 1 and seq 2.
      const replayEvents = await readSseEvents(reader1, 2);
      expect(replayEvents.map((e) => e.id)).toEqual(["1:1", "1:2"]);

      // Commit live seq 3 while stream is open — arrives immediately without polling!
      kernel.writer.commit({
        op: "node.put",
        idem: "sse_n3",
        record: { id: "n3", meshId: "m", name: "N3", advertiseScope: "local" },
      });
      const liveEvents = await readSseEvents(reader1, 1);
      expect(liveEvents[0]!.id).toBe("1:3");
      const lastEventId = liveEvents[0]!.id!;

      // Disconnect client 1.
      ac1.abort();
      await reader1.cancel();

      // Commit seq 4 and 5 while disconnected.
      kernel.writer.commit({
        op: "node.put",
        idem: "sse_n4",
        record: { id: "n4", meshId: "m", name: "N4", advertiseScope: "local" },
      });
      kernel.writer.commit({
        op: "node.put",
        idem: "sse_n5",
        record: { id: "n5", meshId: "m", name: "N5", advertiseScope: "local" },
      });

      // Resume using Last-Event-ID: 1:3 — receives strictly seq 4 and 5!
      const ac2 = new AbortController();
      const streamRes2 = await kernel.httpHandler(new Request("http://spine.local/v1/changes/stream", {
        headers: { "last-event-id": lastEventId },
        signal: ac2.signal,
      }));
      expect(streamRes2.status).toBe(200);
      const reader2 = streamRes2.body!.getReader();
      const resumed = await readSseEvents(reader2, 2);
      expect(resumed.map((e) => e.id)).toEqual(["1:4", "1:5"]);
      ac2.abort();
      await reader2.cancel();

      // Foreign storeEpoch via Last-Event-ID returns HTTP 409 immediately.
      const wrongEpochRes = await kernel.httpHandler(new Request("http://spine.local/v1/changes/stream", {
        headers: { "last-event-id": "9:3" },
      }));
      expect(wrongEpochRes.status).toBe(409);

      // Compacted cursor returns HTTP 410 immediately.
      kernel.writer.compactLog(4);
      const compactedRes = await kernel.httpHandler(new Request("http://spine.local/v1/changes/stream?after=1"));
      expect(compactedRes.status).toBe(410);
    } finally {
      kernel.close();
    }
  });

  test("sheds slow SSE consumers cleanly instead of buffering unbounded RAM", async () => {
    const shedReasons: string[] = [];
    const kernel = makeKernel({
      maxPendingFrames: 3,
      onStreamShed: (reason) => shedReasons.push(reason),
    });

    try {
      // Pre-populate 10 commits and open a stream without draining it.
      for (let i = 1; i <= 10; i += 1) {
        kernel.writer.commit({
          op: "node.put",
          idem: `shed_n_${i}`,
          record: { id: `n_${i}`, meshId: "m", name: `N${i}`, advertiseScope: "local" },
        });
      }

      const res = await kernel.httpHandler(new Request("http://spine.local/v1/changes/stream?after=0"));
      expect(res.status).toBe(200);

      // Allow the stream loop to hit the bounded highWaterMark (3) and shed.
      await new Promise((r) => setTimeout(r, 40));
      expect(shedReasons).toContain("backpressure_limit_exceeded");

      // Reading the stream terminates cleanly (EOF) after at most maxPendingFrames buffered frames.
      const reader = res.body!.getReader();
      let chunks = 0;
      while (true) {
        const { done } = await reader.read();
        if (done) break;
        chunks += 1;
      }
      expect(chunks).toBeLessThanOrEqual(3);
    } finally {
      kernel.close();
    }
  });

  test("Node handleNodeRequest adapter handles Spine GET/POST routes and skips unmatched paths", async () => {
    const kernel = makeKernel();

    const invokeNode = async (method: string, url: string, body?: string) => {
      const req = Object.assign(new EventEmitter(), {
        method,
        url,
        headers: body ? { "content-type": "application/json" } : {},
        resume() {},
        destroy() {},
      }) as unknown as RuntimeHttpRequestLike;

      let status = 0;
      let headers: Record<string, string | number | string[]> = {};
      const chunks: Buffer[] = [];
      const res = Object.assign(new EventEmitter(), {
        writableEnded: false,
        destroyed: false,
        writeHead(s: number, h: Record<string, string | number | string[]> = {}) {
          status = s;
          headers = h;
        },
        write(c: unknown) {
          chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array));
        },
        end(c?: unknown) {
          if (c) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c as string));
          this.writableEnded = true;
        },
      }) as unknown as RuntimeHttpResponseLike;

      const promise = kernel.handleNodeRequest(req, res);
      if (body !== undefined) {
        queueMicrotask(() => {
          (req as unknown as EventEmitter).emit("data", Buffer.from(body, "utf8"));
          (req as unknown as EventEmitter).emit("end");
        });
      }
      const matched = await promise;
      return { matched, status, headers, text: Buffer.concat(chunks).toString("utf8") };
    };

    try {
      const headRes = await invokeNode("GET", "/v1/head");
      expect(headRes.matched).toBe(true);
      expect(headRes.status).toBe(200);
      expect(headRes.headers["scout-seq"]).toBe("0");

      const postRes = await invokeNode("POST", "/v1/commands", JSON.stringify({
        op: "node.put",
        idem: "node_adapter_1",
        record: { id: "n_node", meshId: "m", name: "Node Adapter", advertiseScope: "local" },
      }));
      expect(postRes.matched).toBe(true);
      expect(postRes.status).toBe(201);
      expect(postRes.headers["scout-seq"]).toBe("1");

      const unmatchedRes = await invokeNode("GET", "/other/route");
      expect(unmatchedRes.matched).toBe(false);
    } finally {
      kernel.close();
    }
  });
});
