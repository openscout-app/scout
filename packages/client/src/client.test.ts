import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  CursorExpiredError,
  SpineClient,
  SpineTransportError,
  StoreEpochMismatchError,
  UnindexedFilterError,
  createIdempotencyKey,
  createSpineClient,
  parseEventId,
  withIdempotencyKey,
  type SpineChangeEvent,
} from "./index.js";
import { createMockSpineServer, type MockRecord, type MockSpineServer } from "../test/mock-spine.js";

describe("@openscout/client transport & six wire shapes", () => {
  let server: MockSpineServer;

  beforeEach(() => {
    server = createMockSpineServer({ storeEpoch: "epoch-alpha" });
  });

  afterEach(async () => {
    await server.close();
  });

  test("HTTP and Unix domain socket parity + Scout-Seq and Scout-Store headers on every response", async () => {
    const httpClient = createSpineClient({ baseUrl: server.baseUrl });
    const udsClient = createSpineClient({ socketPath: server.socketPath });

    server.commit({ collection: "messages", id: "m1", record: { id: "m1", conversationId: "c1", body: "hello" } });
    server.commit({ collection: "messages", id: "m2", record: { id: "m2", conversationId: "c1", body: "world" } });

    for (const client of [httpClient, udsClient]) {
      const h = await client.head();
      expect(h.head).toEqual({
        nodeId: "node-test",
        storeId: "epoch-alpha",
        storeEpoch: "epoch-alpha",
        seq: 2,
        minSeq: 0,
        schema: 1,
      });
      expect(h.meta).toEqual({ seq: 2, store: "epoch-alpha" });

      const listed = await client.list<MockRecord>("messages", { filter: { conversationId: "c1" }, limit: 10 });
      expect(listed.items.map((r) => r.id)).toEqual(["m2", "m1"]);
      expect(listed.meta).toEqual({ seq: 2, store: "epoch-alpha" });

      const got = await client.get<MockRecord>("messages", "m1");
      expect(got.record.body).toBe("hello");
      expect(got.meta).toEqual({ seq: 2, store: "epoch-alpha" });

      const delta = await client.changes<MockRecord>({ after: 0, storeEpoch: "epoch-alpha" });
      expect(delta.changes.map((c) => c.seq)).toEqual([1, 2]);
      expect(delta.changes.map((c) => c.eventId)).toEqual(["epoch-alpha:1", "epoch-alpha:2"]);
      expect(delta.meta).toEqual({ seq: 2, store: "epoch-alpha" });
    }

    // Write over UDS, immediately read over HTTP.
    const cmd = await udsClient.command<MockRecord>(
      withIdempotencyKey({ operation: "upsert", payload: { collection: "messages", id: "m3", record: { id: "m3", conversationId: "c1", body: "via-uds" } } }),
    );
    expect(cmd.seq).toBe(3);
    expect(cmd.meta).toEqual({ seq: 3, store: "epoch-alpha" });
    const readBack = await httpClient.get<MockRecord>("messages", "m3");
    expect(readBack.record.body).toBe("via-uds");
    expect(readBack.meta).toEqual({ seq: 3, store: "epoch-alpha" });
  });

  test("keyset pagination across pages and UnindexedFilterError (400) on unindexed filters", async () => {
    for (let i = 1; i <= 23; i += 1) {
      server.commit({
        collection: "messages",
        id: `msg-${String(i).padStart(2, "0")}`,
        record: { id: `msg-${String(i).padStart(2, "0")}`, conversationId: i % 2 === 0 ? "conv-even" : "conv-odd", body: `body-${i}` },
      });
    }

    const client = createSpineClient({ socketPath: server.socketPath });
    const collected: MockRecord[] = [];
    let before: string | undefined;
    let pages = 0;

    while (true) {
      const page = await client.list<MockRecord>("messages", { filter: { conversationId: "conv-odd" }, before, limit: 4 });
      pages += 1;
      collected.push(...page.items);
      expect(page.meta.seq).toBe(23);
      if (!page.hasMore) break;
      expect(page.nextBefore).toBeDefined();
      before = page.nextBefore;
    }

    expect(pages).toBe(3);
    expect(collected).toHaveLength(12);
    // Descending seq order without duplicates or gaps.
    expect(new Set(collected.map((r) => r.id)).size).toBe(12);
    for (let i = 1; i < collected.length; i += 1) {
      expect(collected[i]!.seq).toBeLessThan(collected[i - 1]!.seq);
    }

    // Unindexed filter must throw typed UnindexedFilterError (HTTP 400).
    await expect(
      client.list("messages", { filter: { body: "body-1" } }),
    ).rejects.toBeInstanceOf(UnindexedFilterError);
    try {
      await client.list("messages", { filter: { body: "body-1" } });
    } catch (err) {
      expect(err).toBeInstanceOf(UnindexedFilterError);
      const u = err as UnindexedFilterError;
      expect(u.status).toBe(400);
      expect(u.code).toBe("unindexed_filter");
      expect(u.collection).toBe("messages");
      expect(u.filter).toBe("body");
    }
  });

  test("AbortSignal isolation and per-request timeouts never leak across callers", async () => {
    server.slowDelayMs = 200;
    server.commit({ collection: "messages", id: "fast", record: { id: "fast", conversationId: "c1", body: "ok" } });

    const client = createSpineClient({ baseUrl: server.baseUrl, timeoutMs: 5_000 });
    const callerA = new AbortController();
    const callerB = new AbortController();

    // 1. Timeout on slow request A does NOT abort callerA's signal or sibling B.
    const slowTimedOut = client.transport.requestJson("GET", "/v1/head?slow=1", {
      request: { signal: callerA.signal, timeoutMs: 35 },
    });
    const healthyB = client.get<MockRecord>("messages", "fast", { signal: callerB.signal });

    const [aRes, bRes] = await Promise.allSettled([slowTimedOut, healthyB]);
    expect(aRes.status).toBe("rejected");
    expect((aRes as PromiseRejectedResult).reason).toBeInstanceOf(SpineTransportError);
    expect(((aRes as PromiseRejectedResult).reason as SpineTransportError).timedOut).toBe(true);
    expect(callerA.signal.aborted).toBe(false);
    expect(bRes.status).toBe("fulfilled");
    expect((bRes as PromiseFulfilledResult<{ record: MockRecord }>).value.record.body).toBe("ok");

    // 2. Aborting callerA aborts only A, leaving callerB untouched.
    const abortableA = client.transport.requestJson("GET", "/v1/head?slow=1", { request: { signal: callerA.signal } });
    const siblingB = client.head({ signal: callerB.signal });
    callerA.abort("user cancelled A");

    const [aAbort, bOk] = await Promise.allSettled([abortableA, siblingB]);
    expect(aAbort.status).toBe("rejected");
    const err = (aAbort as PromiseRejectedResult).reason as SpineTransportError;
    expect(err).toBeInstanceOf(SpineTransportError);
    expect(err.aborted).toBe(true);
    expect(err.retryable).toBe(false);
    expect(callerB.signal.aborted).toBe(false);
    expect(bOk.status).toBe("fulfilled");
  });

  test("POST /v1/commands requires idem, generates UUIDv7 via helper, and safely retries dropped connections", async () => {
    const client = createSpineClient({
      socketPath: server.socketPath,
      commandRetry: { maxAttempts: 4, initialDelayMs: 5, maxDelayMs: 20, backoffFactor: 2 },
    });

    // Empty idem rejected immediately without network call.
    await expect(client.command({ operation: "upsert", payload: {}, idem: "   " })).rejects.toBeInstanceOf(SpineTransportError);

    // UUIDv7 format check.
    const key = createIdempotencyKey();
    expect(key).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    // Attempt 1: server commits durably, then drops the connection mid-response.
    // Attempt 2: server returns 503 transient overload.
    // Attempt 3: server deduplicates exact `idem` and returns original seq=1 without writing a second row!
    server.dropNextCommandAfterCommit = 1;
    server.failNextCommandWith503 = 1;

    const result = await client.command<MockRecord>({
      operation: "upsert",
      payload: { collection: "messages", id: "idem-1", record: { id: "idem-1", body: "once" } },
      idem: key,
      requesterId: "actor-1",
    });

    expect(result.seq).toBe(1);
    expect(result.record.id).toBe("idem-1");
    expect(result.deduplicated).toBe(true);
    expect(server.commandAttempts.get(key)).toBe(3);
    expect(server.seq).toBe(1);
    expect(server.snapshot("messages")).toHaveLength(1);
  });

  test("SSE live catch-up survives 50 random disconnect/reconnect cycles with Last-Event-ID over HTTP and UDS", async () => {
    for (const mode of ["http", "uds"] as const) {
      const srv = createMockSpineServer({ storeEpoch: `epoch-${mode}` });
      try {
        const client = mode === "http"
          ? createSpineClient({ baseUrl: srv.baseUrl })
          : createSpineClient({ socketPath: srv.socketPath });

        const totalEvents = 120;
        const targetDisconnects = 50;
        let disconnectsIssued = 0;
        let reconnectCallbacks = 0;

        // Seed initial 10 events so replay + live are both exercised.
        for (let i = 1; i <= 10; i += 1) {
          srv.commit({ collection: "messages", id: `m-${i}`, record: { id: `m-${i}`, body: `v${i}` } });
        }

        const ac = new AbortController();
        const received: SpineChangeEvent<MockRecord>[] = [];

        const writer = (async () => {
          // Deterministic pseudo-random disconnects interleaved with commits.
          let seed = 1337;
          const nextRand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0xffffffff; };

          for (let i = 11; i <= totalEvents; i += 1) {
            srv.commit({ collection: "messages", id: `m-${i}`, record: { id: `m-${i}`, body: `v${i}` } });
            if (disconnectsIssued < targetDisconnects && (i <= 10 + targetDisconnects || nextRand() < 0.6)) {
              disconnectsIssued += 1;
              srv.disconnectAllStreams(disconnectsIssued <= 2 ? "error" : "close");
              await new Promise((r) => setTimeout(r, 2));
            }
          }
        })();

        for await (const ev of client.streamChanges<MockRecord>({
          after: 0,
          storeEpoch: `epoch-${mode}`,
          signal: ac.signal,
          initialRetryMs: 1,
          maxRetryMs: 5,
          jitterRatio: 0,
          onReconnect: () => { reconnectCallbacks += 1; },
        })) {
          received.push(ev);
          if (received.length === totalEvents) {
            ac.abort();
            break;
          }
        }
        await writer;

        expect(disconnectsIssued).toBe(targetDisconnects);
        expect(reconnectCallbacks).toBeGreaterThanOrEqual(20);
        expect(received).toHaveLength(totalEvents);
        // Strictly gapless [1..120], zero duplicates, exact storeEpoch:seq eventIds.
        expect(received.map((e) => e.seq)).toEqual(Array.from({ length: totalEvents }, (_, i) => i + 1));
        expect(received[0]!.eventId).toBe(`epoch-${mode}:1`);
        expect(received[totalEvents - 1]!.eventId).toBe(`epoch-${mode}:${totalEvents}`);
        // Every reconnect sent Last-Event-ID with `<storeEpoch>:<seq>`.
        expect(srv.lastEventIds.length).toBeGreaterThanOrEqual(20);
        for (const id of srv.lastEventIds) {
          const parsed = parseEventId(id);
          expect(parsed.storeEpoch).toBe(`epoch-${mode}`);
          expect(parsed.seq).toBeGreaterThanOrEqual(0);
        }
      } finally {
        await srv.close();
      }
    }
  });

  test("410 CursorExpiredError and 409 StoreEpochMismatchError surface explicitly on changes() and streamChanges()", async () => {
    const client = createSpineClient({ baseUrl: server.baseUrl });
    for (let i = 1; i <= 5; i += 1) {
      server.commit({ collection: "messages", id: `m-${i}`, record: { id: `m-${i}`, body: `b-${i}` } });
    }
    server.advanceMinSeq(4);

    // 410 on changes()
    await expect(client.changes({ after: 1, storeEpoch: "epoch-alpha" })).rejects.toBeInstanceOf(CursorExpiredError);
    // 410 on streamChanges() (must throw immediately without retrying!)
    let reconnects = 0;
    await expect((async () => {
      for await (const _ of client.streamChanges({
        after: 1,
        storeEpoch: "epoch-alpha",
        initialRetryMs: 1,
        onReconnect: () => { reconnects += 1; },
      })) { /* unreachable */ }
    })()).rejects.toBeInstanceOf(CursorExpiredError);
    expect(reconnects).toBe(0);

    // 409 on changes() and streamChanges() for foreign store epoch
    await expect(client.changes({ after: 4, storeEpoch: "epoch-wrong" })).rejects.toBeInstanceOf(StoreEpochMismatchError);
    await expect((async () => {
      for await (const _ of client.streamChanges({
        after: 4,
        storeEpoch: "epoch-wrong",
        initialRetryMs: 1,
        onReconnect: () => { reconnects += 1; },
      })) { /* unreachable */ }
    })()).rejects.toBeInstanceOf(StoreEpochMismatchError);
    expect(reconnects).toBe(0);
  });

  test("streamChanges preserves refOnly descriptors cleanly for large payloads", async () => {
    server.inlineCapBytes = 128;
    const client = new SpineClient({ socketPath: server.socketPath });
    const hugeBody = "x".repeat(512);
    server.commit({ collection: "messages", id: "big-1", record: { id: "big-1", body: hugeBody } });

    const ac = new AbortController();
    let got: SpineChangeEvent<MockRecord> | undefined;
    for await (const ev of client.streamChanges<MockRecord>({ after: 0, signal: ac.signal })) {
      got = ev;
      ac.abort();
      break;
    }

    expect(got).toBeDefined();
    expect(got!.refOnly).toBe(true);
    expect(got!.record).toBeUndefined();
    expect(got!.id).toBe("big-1");

    const hydrated = await client.get<MockRecord>("messages", "big-1");
    expect(hydrated.record.body).toBe(hugeBody);
  });

  test("streamChanges surfaces in-band SSE reset frames for 410 and 409 without retrying", async () => {
    const mkClient = (frame: string) =>
      createSpineClient({
        baseUrl: "http://spine.local",
        fetch: async () =>
          new Response(new TextEncoder().encode(frame), {
            status: 200,
            headers: { "content-type": "text/event-stream", "Scout-Seq": "50", "Scout-Store": "epoch-b" },
          }),
      });

    let retries = 0;
    await expect((async () => {
      for await (const _ of mkClient('event: reset\ndata: {"status":410,"code":"cursor_expired","minSeq":25}\n\n').streamChanges({
        after: 5,
        onReconnect: () => { retries += 1; },
      })) { /* unreachable */ }
    })()).rejects.toBeInstanceOf(CursorExpiredError);

    await expect((async () => {
      for await (const _ of mkClient('event: reset\ndata: {"status":409,"code":"store_epoch_mismatch","actualStore":"epoch-b"}\n\n').streamChanges({
        after: 5,
        onReconnect: () => { retries += 1; },
      })) { /* unreachable */ }
    })()).rejects.toBeInstanceOf(StoreEpochMismatchError);
    expect(retries).toBe(0);
  });
});
