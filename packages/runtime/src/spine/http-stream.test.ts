import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "../portable-types.js";
import { openSpineKernel, SPINE_DEFAULT_PAGE_BYTES, type SpineKernel } from "./index.js";

const tempDirs: string[] = [];

function makeKernel(opts: {
  maxPendingFrames?: number;
  maxCommandBytes?: number;
  drainTimeoutMs?: number;
  onStreamShed?: (reason: string) => void;
} = {}): SpineKernel {
  const dir = mkdtempSync(join(tmpdir(), "scout-spine-http-test-"));
  tempDirs.push(dir);
  return openSpineKernel({
    dbPath: join(dir, "spine.sqlite"),
    nodeId: "node_http_1",
    heartbeatMs: 0,
    maxPendingFrames: opts.maxPendingFrames,
    maxCommandBytes: opts.maxCommandBytes,
    drainTimeoutMs: opts.drainTimeoutMs,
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
  test("a large flight travels alone and both lists and change pages keep advancing", async () => {
    const kernel = makeKernel();
    try {
      const outputs = ["new", "海".repeat(46_000), "x".repeat(300_000), "old"];
      for (const [i, output] of outputs.entries()) {
        const id = "flight_" + i;
        kernel.writer.commit({
          op: "flight.put", idem: id,
          record: { id, invocationId: "inv_" + i, requesterId: "r", targetActorId: "t",
            state: "completed", updatedAt: 100 - i, output },
        });
      }
      let before: string | null = null;
      let after = 0;
      for (const [i, output] of outputs.entries()) {
        const url = new URL("http://spine.local/v1/flight");
        if (before) url.searchParams.set("before", before);
        const response = await kernel.httpHandler(new Request(url));
        expect(response.status).toBe(200);
        const body = await response.text();
        const page = JSON.parse(body);
        expect(page.items.map((item: { id: string }) => item.id)).toEqual(["flight_" + i]);
        expect(page.items[0].output === output).toBe(true);
        const over = Buffer.byteLength(body) - SPINE_DEFAULT_PAGE_BYTES;
        expect(response.headers.get("Scout-Page-Over-Target-Bytes")).toBe(over > 0 ? String(over) : null);
        before = page.nextCursor;
        expect(page.hasMore).toBe(i < outputs.length - 1);
        expect(Boolean(before)).toBe(page.hasMore);

        // A single change, even a reference, can exceed a caller's preferred batch size.
        const changes = await kernel.httpHandler(new Request("http://spine.local/v1/changes?maxBytes=1&after=" + after));
        expect(changes.status).toBe(200);
        const text = await changes.text();
        expect(changes.headers.get("Scout-Page-Over-Target-Bytes")).toBe(String(Buffer.byteLength(text) - 1));
        const changePage = JSON.parse(text);
        expect(changePage.changes).toHaveLength(1);
        expect(changePage.changes[0].id).toBe("flight_" + i);
        expect(changePage.hasMore).toBe(page.hasMore);
        expect(changePage.lastSeq).toBeGreaterThan(after);
        after = changePage.lastSeq;
      }
      expect(after).toBe(kernel.reader.head().seq);
    } finally {
      kernel.close();
    }
  });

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
      const listRes = await kernel.httpHandler(new Request("http://spine.local/v1/conversation?kind=direct&limit=10"));
      expect(listRes.status).toBe(200);
      expect(listRes.headers.get("scout-seq")).toBe("1");
      const listBody = await listRes.json() as { items: Array<{ id: string }> };
      expect(listBody.items.map((c) => c.id)).toEqual(["conv_http"]);

      // Unindexed filter returns 400 with Scout-Seq + Scout-Store headers.
      const badFilterRes = await kernel.httpHandler(new Request("http://spine.local/v1/conversation?title=HTTP"));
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

  test("demand-aware SSE catch-up delivers large backlogs without shedding, while stalled live consumers are shed", async () => {
    const shedReasons: string[] = [];
    const kernel = makeKernel({
      maxPendingFrames: 3,
      onStreamShed: (reason) => shedReasons.push(reason),
    });

    try {
      // 1. Preload 60 commits (> maxPendingFrames=3): a healthy consumer catches up completely with 0 shedding!
      for (let i = 1; i <= 60; i += 1) {
        kernel.writer.commit({
          op: "node.put",
          idem: `catchup_n_${i}`,
          record: { id: `n_${i}`, meshId: "m", name: `N${i}`, advertiseScope: "local" },
        });
      }

      const acHealthy = new AbortController();
      const healthyRes = await kernel.httpHandler(new Request("http://spine.local/v1/changes/stream?after=0", {
        signal: acHealthy.signal,
      }));
      expect(healthyRes.status).toBe(200);
      // Pause briefly before starting to read — demand-aware pull() must NOT shed during catch-up!
      await new Promise((r) => setTimeout(r, 25));
      expect(shedReasons).toEqual([]);

      const healthyReader = healthyRes.body!.getReader();
      const caughtUp = await readSseEvents(healthyReader, 60);
      expect(caughtUp).toHaveLength(60);
      expect(caughtUp[59]!.id).toBe("1:60");
      expect(shedReasons).toEqual([]);
      acHealthy.abort();
      await healthyReader.cancel();

      // 2. Stalled consumer: open stream at after=55, do NOT read so buffer fills to maxPendingFrames=3,
      // then commit live writes — stalled consumer is shed cleanly!
      const stalledRes = await kernel.httpHandler(new Request("http://spine.local/v1/changes/stream?after=55"));
      expect(stalledRes.status).toBe(200);
      // Wait for ReadableStream initial pull() to fill its highWaterMark (3).
      await new Promise((r) => setTimeout(r, 15));
      // Now commit a live write while consumer is stalled at desiredSize <= 0.
      kernel.writer.commit({
        op: "node.put",
        idem: "shed_live_61",
        record: { id: "n_61", meshId: "m", name: "N61", advertiseScope: "local" },
      });
      expect(shedReasons).toContain("backpressure_limit_exceeded");

      const stalledReader = stalledRes.body!.getReader();
      let chunks = 0;
      while (true) {
        const { done } = await stalledReader.read();
        if (done) break;
        chunks += 1;
      }
      expect(chunks).toBeLessThanOrEqual(3);
    } finally {
      kernel.close();
    }
  });

  test("enforces command validation (400), Fetch payload cap (413), and Node writable backpressure shedding", async () => {
    const shedReasons: string[] = [];
    const kernel = makeKernel({
      maxCommandBytes: 1024,
      drainTimeoutMs: 40,
      onStreamShed: (reason) => shedReasons.push(reason),
    });

    try {
      // Unknown op -> 400 (never 500).
      const badOp = await kernel.httpHandler(new Request("http://spine.local/v1/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ op: "bogus.op", idem: "i1" }),
      }));
      expect(badOp.status).toBe(400);

      // Missing record object -> 400.
      const missingRec = await kernel.httpHandler(new Request("http://spine.local/v1/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ op: "node.put", idem: "i2" }),
      }));
      expect(missingRec.status).toBe(400);

      // B5: Wrapped client command payload cannot override outer operation/op.
      const opOverrideRes = await kernel.httpHandler(new Request("http://spine.local/v1/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operation: "actor.put",
          idem: "b5_op_override",
          payload: {
            op: "node.put",
            record: { id: "n_spoof", meshId: "m", name: "Spoof", advertiseScope: "local" },
          },
        }),
      }));
      expect(opOverrideRes.status).toBe(400);
      expect(kernel.reader.get("node", "n_spoof").record).toBeNull();
      expect(kernel.reader.get("actor", "n_spoof").record).toBeNull();

      // B5: Wrapped client command payload cannot override outer idem (shared outer idem -> 409 idempotency_conflict).
      const idemFirstRes = await kernel.httpHandler(new Request("http://spine.local/v1/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operation: "actor.put",
          idem: "outer",
          payload: {
            record: { id: "a_b5", kind: "agent", displayName: "One" },
          },
        }),
      }));
      expect(idemFirstRes.status).toBe(201);

      const idemConflictRes = await kernel.httpHandler(new Request("http://spine.local/v1/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operation: "actor.put",
          idem: "outer",
          payload: {
            idem: "inner",
            record: { id: "a_b5", kind: "agent", displayName: "Two" },
          },
        }),
      }));
      expect(idemConflictRes.status).toBe(409);
      const idemConflictBody = (await idemConflictRes.json()) as { error: string };
      expect(idemConflictBody.error).toBe("idempotency_conflict");
      expect(kernel.reader.get("actor", "a_b5").record?.displayName).toBe("One");

      // R2-7: Wrapped delivery.claim payload.now cannot override outer now to bypass 409 stale_lease.
      const putDelRes = await kernel.httpHandler(new Request("http://spine.local/v1/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operation: "delivery.put",
          idem: "r2_7_del_put",
          payload: { id: "d_r2_7", targetId: "a_b5", transport: "structured", status: "queued" },
        }),
      }));
      expect(putDelRes.status).toBe(201);

      const claim1Res = await kernel.httpHandler(new Request("http://spine.local/v1/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operation: "delivery.claim",
          idem: "r2_7_claim_1",
          ts: 10,
          now: 10,
          payload: { id: "d_r2_7", leaseOwner: "w1", leaseExpiresAt: 500 },
        }),
      }));
      expect(claim1Res.status).toBe(201);

      const claimSpoofRes = await kernel.httpHandler(new Request("http://spine.local/v1/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          operation: "delivery.claim",
          idem: "r2_7_claim_spoof",
          ts: 10,
          now: 10,
          payload: { id: "d_r2_7", leaseOwner: "w2", leaseExpiresAt: 1500, now: 999 },
        }),
      }));
      expect(claimSpoofRes.status).toBe(409);
      const claimSpoofBody = (await claimSpoofRes.json()) as { error: string };
      expect(claimSpoofBody.error).toBe("stale_lease");
      const currentDel = kernel.reader.get("delivery", "d_r2_7").record!;
      expect(currentDel.leaseOwner).toBe("w1");
      expect(currentDel.leaseGeneration).toBe(1);

      // Non-string message body (123) -> 400 (never silently coerced to "").
      const badBody = await kernel.httpHandler(new Request("http://spine.local/v1/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          op: "message.post",
          idem: "i3",
          record: {
            id: "m_bad", conversationId: "c1", actorId: "a1", originNodeId: "n1",
            class: "agent", body: 123, visibility: "private", policy: "durable", createdAt: 1,
          },
        }),
      }));
      expect(badBody.status).toBe(400);

      // Fetch body exceeding maxCommandBytes -> 413 payload_too_large.
      const tooBig = await kernel.httpHandler(new Request("http://spine.local/v1/commands", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ op: "node.put", idem: "i4", record: { id: "n", meshId: "m", name: "x".repeat(2000), advertiseScope: "local" } }),
      }));
      expect(tooBig.status).toBe(413);

      // Unsupported filter combination on HTTP route -> 400 unindexed_filter.
      const badGrantFilter = await kernel.httpHandler(new Request("http://spine.local/v1/grant?kind=two"));
      expect(badGrantFilter.status).toBe(400);

      // Malformed percent-encoding in path -> 400 invalid_path (never 500!).
      const badPct = await kernel.httpHandler(new Request("http://spine.local/v1/member/%"));
      expect(badPct.status).toBe(400);
      expect((await badPct.json() as { error: string }).error).toBe("invalid_path");

      // Legacy colon member ID containing NUL byte -> 404 (never resolves to ["a\0b", "c"]).
      kernel.writer.commit({
        op: "member.put",
        idem: "http_mem_nul",
        record: { conversationId: "a\u0000b", actorId: "c", readSeq: 1, lastReadAt: 100 },
      });
      const nulColonMember = await kernel.httpHandler(new Request("http://spine.local/v1/member/a%00b:c"));
      expect(nulColonMember.status).toBe(404);

      // Node writable backpressure: res.write() returns false without emitting drain -> sheds cleanly on timeout!
      kernel.writer.commit({
        op: "node.put",
        idem: "bp_1",
        record: { id: "bp_1", meshId: "m", name: "BP1", advertiseScope: "local" },
      });
      kernel.writer.commit({
        op: "node.put",
        idem: "bp_2",
        record: { id: "bp_2", meshId: "m", name: "BP2", advertiseScope: "local" },
      });

      let destroyed = false;
      const req = Object.assign(new EventEmitter(), {
        method: "GET",
        url: "/v1/changes/stream?after=0",
        headers: {},
        resume() {},
        destroy() {},
      }) as unknown as RuntimeHttpRequestLike;
      const res = Object.assign(new EventEmitter(), {
        writableEnded: false,
        destroyed: false,
        writeHead() {},
        write() { return false; }, // Signal backpressure and never emit 'drain'.
        end() { this.writableEnded = true; },
        destroy() { destroyed = true; this.destroyed = true; },
      }) as unknown as RuntimeHttpResponseLike;

      await kernel.handleNodeRequest(req, res);
      expect(shedReasons).toContain("node_writable_backpressure");
      expect(destroyed).toBe(true);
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
