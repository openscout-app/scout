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
  readSpineMeta,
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
    let previous = Infinity;
    for (const { seq } of collected) {
      expect(seq).toBeLessThan(previous);
      previous = seq;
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
    const slowTimedOut = client.transport.requestJson("GET", "/v1/spine/head?slow=1", {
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
    const abortableA = client.transport.requestJson("GET", "/v1/spine/head?slow=1", { request: { signal: callerA.signal } });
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

  test("POST /v1/spine/commands requires idem, generates UUIDv7 via helper, and safely retries dropped connections", async () => {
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
          const waitConnected = async () => {
            for (let t = 0; t < 200 && srv.activeSubscribers === 0; t += 1) {
              await new Promise((r) => setTimeout(r, 1));
            }
          };

          for (let i = 11; i <= totalEvents; i += 1) {
            srv.commit({ collection: "messages", id: `m-${i}`, record: { id: `m-${i}`, body: `v${i}` } });
            if (disconnectsIssued < targetDisconnects && i % 2 === 0) {
              await waitConnected();
              disconnectsIssued += 1;
              srv.disconnectAllStreams(disconnectsIssued <= 2 ? "error" : "close");
              await waitConnected();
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
        expect(reconnectCallbacks).toBeGreaterThanOrEqual(targetDisconnects);
        expect(received).toHaveLength(totalEvents);
        // Strictly gapless [1..120], zero duplicates, exact storeEpoch:seq eventIds.
        expect(received.map((e) => e.seq)).toEqual(Array.from({ length: totalEvents }, (_, i) => i + 1));
        expect(received[0]?.eventId).toBe(`epoch-${mode}:1`);
        expect(received[totalEvents - 1]?.eventId).toBe(`epoch-${mode}:${totalEvents}`);
        // Initial connect + 50 reconnects all sent Last-Event-ID with `<storeEpoch>:<seq>`.
        expect(srv.lastEventIds.length).toBeGreaterThanOrEqual(targetDisconnects + 1);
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
    expect(got?.refOnly).toBe(true);
    expect(got?.record).toBeUndefined();
    expect(got?.id).toBe("big-1");

    const hydrated = await client.get<MockRecord>("messages", "big-1");
    expect(hydrated.record.body).toBe(hugeBody);
  });

  test("streamChanges surfaces in-band SSE reset frames for 410 and 409 without retrying", async () => {
    const mkClient = (frame: string) =>
      createSpineClient({
        baseUrl: "http://localhost",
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

  test("B1: split CRLF across chunks preserves in-band 410/409 reset frames without retrying", async () => {
    const chunkedStream = (chunks: string[]) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          const enc = new TextEncoder();
          for (const c of chunks) controller.enqueue(enc.encode(c));
          controller.close();
        },
      });

    const mkChunkedClient = (chunks: string[]) =>
      createSpineClient({
        baseUrl: "http://localhost",
        fetch: async () =>
          new Response(chunkedStream(chunks), {
            status: 200,
            headers: { "content-type": "text/event-stream", "Scout-Seq": "50", "Scout-Store": "epoch-b" },
          }),
      });

    let retries = 0;
    await expect((async () => {
      for await (const _ of mkChunkedClient([
        "event: reset\r",
        '\ndata: {"status":410,"code":"cursor_expired","minSeq":25}\r\n\r\n',
      ]).streamChanges({ after: 5, onReconnect: () => { retries += 1; } })) { /* unreachable */ }
    })()).rejects.toBeInstanceOf(CursorExpiredError);

    await expect((async () => {
      for await (const _ of mkChunkedClient([
        "event: reset\r",
        '\ndata: {"status":409,"code":"store_epoch_mismatch","actualStore":"epoch-b"}\r',
        "\n\r\n",
      ]).streamChanges({ after: 5, onReconnect: () => { retries += 1; } })) { /* unreachable */ }
    })()).rejects.toBeInstanceOf(StoreEpochMismatchError);
    expect(retries).toBe(0);
  });

  test("B6: SSE Scout-Store header mismatch aborts immediately without hanging on deferred body.cancel()", async () => {
    let bodyCancelCalled = false;
    let fetchSignalAbortedBeforeCancel = false;
    let fetchSignalAborted = false;
    const client = createSpineClient({
      baseUrl: "http://localhost",
      fetch: async (_url, init) => {
        init?.signal?.addEventListener("abort", () => { fetchSignalAborted = true; });
        const body = new ReadableStream<Uint8Array>({
          start() { /* stays open unless cancelled */ },
          cancel() {
            bodyCancelCalled = true;
            fetchSignalAbortedBeforeCancel = fetchSignalAborted;
            // Never-resolving cancel promise: must NOT block StoreEpochMismatchError!
            return new Promise<void>(() => {});
          },
        });
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream", "Scout-Seq": "10", "Scout-Store": "epoch-foreign" },
        });
      },
    });

    await expect((async () => {
      for await (const _ of client.streamChanges({ after: 1, storeEpoch: "epoch-expected" })) { /* unreachable */ }
    })()).rejects.toBeInstanceOf(StoreEpochMismatchError);
    expect(fetchSignalAborted).toBe(true);
    expect(bodyCancelCalled).toBe(true);
    expect(fetchSignalAbortedBeforeCancel).toBe(true);
  });

  test("B7: caller abort stops already-buffered SSE frames in the same chunk immediately", async () => {
    const multiFrameChunk = [1, 2, 3, 4, 5]
      .map((seq) => `id: ep:${seq}\ndata: {"seq":${seq},"coll":"messages","id":"m-${seq}","op":"upsert","record":{"id":"m-${seq}"}}\n\n`)
      .join("");
    const client = createSpineClient({
      baseUrl: "http://localhost",
      fetch: async () =>
        new Response(new TextEncoder().encode(multiFrameChunk), {
          status: 200,
          headers: { "content-type": "text/event-stream", "Scout-Seq": "5", "Scout-Store": "ep" },
        }),
    });

    const ac = new AbortController();
    const received: number[] = [];
    for await (const ev of client.streamChanges({ after: 0, storeEpoch: "ep", signal: ac.signal })) {
      received.push(ev.seq);
      ac.abort();
    }
    expect(received).toEqual([1]);
  });

  test("B8 & standalone retry: empty HTTP 200 SSE closes honor maxReconnectAttempts, backoff, and standalone retry directive", async () => {
    // 1. Empty 200-then-close with exponential backoff (no retry directive).
    let openCount = 0;
    const delays: number[] = [];
    const emptyClient = createSpineClient({
      baseUrl: "http://localhost",
      fetch: async () => {
        openCount += 1;
        return new Response(new ReadableStream({ start(c) { c.close(); } }), {
          status: 200,
          headers: { "content-type": "text/event-stream", "Scout-Seq": "1", "Scout-Store": "ep" },
        });
      },
    });

    const events: SpineChangeEvent[] = [];
    for await (const ev of emptyClient.streamChanges({
      after: 0,
      storeEpoch: "ep",
      initialRetryMs: 2,
      maxRetryMs: 50,
      jitterRatio: 0,
      maxReconnectAttempts: 3,
      onReconnect: (info) => { delays.push(info.delayMs); },
    })) {
      events.push(ev);
    }
    expect(events).toHaveLength(0);
    expect(openCount).toBe(4); // initial + 3 retries, then stops cleanly
    expect(delays).toEqual([2, 4, 8]);

    // 2. Standalone `retry: 17\n\n` directive (no data line) is preserved and applied on reconnect.
    const retryDelays: number[] = [];
    const retryClient = createSpineClient({
      baseUrl: "http://localhost",
      fetch: async () =>
        new Response(new TextEncoder().encode("retry: 17\n\n"), {
          status: 200,
          headers: { "content-type": "text/event-stream", "Scout-Seq": "1", "Scout-Store": "ep" },
        }),
    });
    for await (const _ of retryClient.streamChanges({
      after: 0,
      storeEpoch: "ep",
      initialRetryMs: 1,
      maxRetryMs: 100,
      jitterRatio: 0,
      maxReconnectAttempts: 2,
      onReconnect: (info) => { retryDelays.push(info.delayMs); },
    })) { /* empty */ }
    expect(retryDelays).toEqual([17, 17]);
  });

  test("B9: malformed SSE ids, fractional JSON seq, and unsafe > MAX_SAFE_INTEGER sequences are rejected without rounding or fallback", async () => {
    const unsafe = "9007199254740993";
    expect(parseEventId(`ep:${unsafe}`)).toEqual({});
    expect(parseEventId(unsafe)).toEqual({});
    expect(parseEventId("1.5")).toEqual({});
    expect(parseEventId("wat")).toEqual({});
    expect(readSpineMeta(new Headers({ "Scout-Store": "ep" }))).toEqual({ seq: null, store: "ep" });
    for (const badHeader of [unsafe, "wat", "1.5", ""]) {
      expect(() => readSpineMeta(new Headers({ "Scout-Seq": badHeader, "Scout-Store": "ep" }))).toThrow(SpineTransportError);
    }

    // /v1/spine/head rejects malformed Scout-Seq header, fractional JSON seq, duplicate seq keys, and contradictory header/body metadata.
    for (const badHead of [
      { body: '{"nodeId":"n","storeId":"ep","storeEpoch":"ep","seq":1.00000000000000001}', headers: { "Scout-Seq": "1", "Scout-Store": "ep" } },
      { body: '{"nodeId":"n","storeId":"ep","storeEpoch":"ep","seq":9007199254740990.9}', headers: { "Scout-Seq": "1", "Scout-Store": "ep" } },
      { body: '{"nodeId":"n","storeId":"ep","storeEpoch":"ep","seq":1}', headers: { "Scout-Seq": "wat", "Scout-Store": "ep" } },
      { body: '{"nodeId":"n","storeId":"ep","storeEpoch":"ep","seq":6,"seq":9}', headers: { "Scout-Seq": "9", "Scout-Store": "ep" } },
      { body: '{"nodeId":"n","storeId":"ep","storeEpoch":"ep","seq":6,"s\\u0065q":9}', headers: { "Scout-Seq": "9", "Scout-Store": "ep" } },
      { body: '{"nodeId":"n","storeId":"ep","storeEpoch":"A","store\\u0045poch":"ep","seq":5}', headers: { "Scout-Seq": "5", "Scout-Store": "ep" } },
      { body: '{"nodeId":"n","storeId":"A","store\\u0049d":"ep","seq":5}', headers: { "Scout-Seq": "5", "Scout-Store": "ep" } },
      { body: '{"nodeId":"n","storeId":"B","storeEpoch":"B","seq":5}', headers: { "Scout-Seq": "5", "Scout-Store": "A" } },
      { body: '{"nodeId":"n","storeId":"A","storeEpoch":"A","seq":9}', headers: { "Scout-Seq": "5", "Scout-Store": "A" } },
      { body: '{"nodeId":"n","storeId":"A","storeEpoch":"B","seq":9}', headers: { "Scout-Seq": "9", "Scout-Store": "B" } },
      { body: '{"nodeId":"n","storeEpoch":"B","storeId":"A","seq":9}', headers: { "Scout-Seq": "9", "Scout-Store": "B" } },
      { body: '{"nodeId":"n","storeId":"store-1","storeEpoch":1,"seq":9}', headers: { "Scout-Seq": "9", "Scout-Store": "store-1:2" } },
      { body: '{"nodeId":"n","storeId":42,"storeEpoch":"ep","seq":9}', headers: { "Scout-Seq": "9", "Scout-Store": "ep" } },
      { body: '{"nodeId":"n","storeId":"   ","storeEpoch":"ep","seq":9}', headers: { "Scout-Seq": "9", "Scout-Store": "ep" } },
      { body: '{"nodeId":"n","storeId":null,"storeEpoch":"ep","seq":9}', headers: { "Scout-Seq": "9", "Scout-Store": "ep" } },
      { body: '{"nodeId":"n","storeId":"ep","storeEpoch":"   ","seq":9}', headers: { "Scout-Seq": "9", "Scout-Store": "ep" } },
      { body: '{"nodeId":"n","storeId":"ep","storeEpoch":null,"seq":9}', headers: { "Scout-Seq": "9", "Scout-Store": "ep" } },
    ]) {
      const badHeadClient = createSpineClient({
        baseUrl: "http://localhost",
        fetch: async () => new Response(badHead.body, { status: 200, headers: { "content-type": "application/json", ...badHead.headers } }),
      });
      await expect(badHeadClient.head()).rejects.toBeInstanceOf(SpineTransportError);
    }

    // Wave 1 canonical wire format: Scout-Store: "store-1:1" with { storeId: "store-1", storeEpoch: 1, seq: 9 } succeeds.
    const wave1HeadClient = createSpineClient({
      baseUrl: "http://localhost",
      fetch: async () =>
        new Response('{"nodeId":"n","storeId":"store-1","storeEpoch":1,"seq":9,"minSeq":0,"schema":1}', {
          status: 200,
          headers: { "content-type": "application/json", "Scout-Seq": "9", "Scout-Store": "store-1:1" },
        }),
    });
    const wave1Head = await wave1HeadClient.head();
    expect(wave1Head.head).toEqual({
      nodeId: "n", storeId: "store-1", storeEpoch: "store-1:1", seq: 9, minSeq: 0, schema: 1,
    });
    expect(wave1Head.meta).toEqual({ seq: 9, store: "store-1:1" });

    const mkSseClient = (sse: string) =>
      createSpineClient({
        baseUrl: "http://localhost",
        fetch: async () =>
          new Response(new TextEncoder().encode(sse), {
            status: 200,
            headers: { "content-type": "text/event-stream", "Scout-Store": "ep" },
          }),
      });

    // Present-but-malformed SSE id: must throw immediately even when JSON body has a valid seq: 1.
    for (const badId of [`ep:${unsafe}`, "1.5", "wat", "1.00000000000000001", "-1", "ep:01", ""]) {
      let retries = 0;
      await expect((async () => {
        for await (const _ of mkSseClient(
          `id: ${badId}\ndata: {"seq":1,"coll":"messages","id":"m1","op":"upsert","record":{"id":"m1"}}\n\n`,
        ).streamChanges({ after: 0, onReconnect: () => { retries += 1; } })) { /* unreachable */ }
      })()).rejects.toBeInstanceOf(SpineTransportError);
      expect(retries).toBe(0);
    }

    // Unsafe or fractional JSON seq tokens (including IEEE-754 rounding trap, unicode-escaped keys, and duplicate keys).
    for (const badPayload of [
      `{"seq":${unsafe},"coll":"messages","id":"m1","op":"upsert","record":{"id":"m1"}}`,
      `{"seq":1.5,"coll":"messages","id":"m1","op":"upsert","record":{"id":"m1"}}`,
      `{"seq":1.00000000000000001,"coll":"messages","id":"m1","op":"upsert","record":{"id":"m1"}}`,
      `{"seq":-1,"coll":"messages","id":"m1","op":"upsert","record":{"id":"m1"}}`,
      `{"seq":1e2,"coll":"messages","id":"m1","op":"upsert","record":{"id":"m1"}}`,
      `{"s\\u0065q":1.00000000000000001,"coll":"messages","id":"m1","op":"upsert","record":{"id":"m1"}}`,
      `{"seq":1,"seq":2.00000000000000001,"coll":"messages","id":"m1","op":"upsert","record":{"id":"m1"}}`,
      `{"seq":6,"seq":9,"coll":"messages","id":"m1","op":"upsert","record":{"id":"m1"}}`,
      `{"seq":6,"s\\u0065q":9,"coll":"messages","id":"m1","op":"upsert","record":{"id":"m1"}}`,
      `{"seq":6,"storeEpoch":"A","store\\u0045poch":"ep","coll":"messages","id":"m1","op":"upsert","record":{"id":"m1"}}`,
    ]) {
      let retries = 0;
      await expect((async () => {
        for await (const _ of mkSseClient(`data: ${badPayload}\n\n`).streamChanges({
          after: 0,
          onReconnect: () => { retries += 1; },
        })) { /* unreachable */ }
      })()).rejects.toBeInstanceOf(SpineTransportError);
      expect(retries).toBe(0);
    }

    // B12: contradictory SSE id vs JSON body seq, storeEpoch, or Wave 1 composite storeId+storeEpoch rejects without yielding or retrying.
    const mkWave1SseClient = (sse: string) =>
      createSpineClient({
        baseUrl: "http://localhost",
        fetch: async () =>
          new Response(new TextEncoder().encode(sse), {
            status: 200,
            headers: { "content-type": "text/event-stream", "Scout-Seq": "9", "Scout-Store": "store-1:1" },
          }),
      });

    for (const [clientFactory, contradictorySse] of [
      [mkSseClient, 'id: ep:6\ndata: {"seq":9,"storeEpoch":"ep","coll":"messages","id":"m1","op":"upsert","record":{"id":"m1"}}\n\n'],
      [mkSseClient, 'id: ep:9\ndata: {"seq":9,"storeEpoch":"other","coll":"messages","id":"m1","op":"upsert","record":{"id":"m1"}}\n\n'],
      [mkWave1SseClient, 'id: store-1:1:9\ndata: {"seq":9,"storeId":"store-1","storeEpoch":2,"coll":"messages","id":"m1","op":"upsert","record":{"id":"m1"}}\n\n'],
      [mkWave1SseClient, 'id: store-1:1:9\ndata: {"seq":9,"storeId":"other","storeEpoch":1,"coll":"messages","id":"m1","op":"upsert","record":{"id":"m1"}}\n\n'],
      [mkWave1SseClient, 'id: store-1:1:9\ndata: {"seq":9,"storeId":42,"storeEpoch":"store-1:1","coll":"messages","id":"m1","op":"upsert","record":{"id":"m1"}}\n\n'],
      [mkWave1SseClient, 'id: store-1:1:9\ndata: {"seq":9,"storeId":" ","storeEpoch":"store-1:1","coll":"messages","id":"m1","op":"upsert","record":{"id":"m1"}}\n\n'],
      [mkWave1SseClient, 'id: store-1:2:9\ndata: {"seq":9,"storeId":"store-1","storeEpoch":2,"coll":"messages","id":"m1","op":"upsert","record":{"id":"m1"}}\n\n'],
    ] as const) {
      let retries = 0;
      const yielded: SpineChangeEvent[] = [];
      await expect((async () => {
        for await (const ev of clientFactory(contradictorySse).streamChanges({
          after: 0,
          onReconnect: () => { retries += 1; },
        })) {
          yielded.push(ev);
        }
      })()).rejects.toBeInstanceOf(SpineTransportError);
      expect(retries).toBe(0);
      expect(yielded).toHaveLength(0);
    }

    // Matching Wave 1 composite storeId + numeric storeEpoch succeeds cleanly.
    const acW1 = new AbortController();
    const w1Events: SpineChangeEvent[] = [];
    for await (const ev of mkWave1SseClient(
      'id: store-1:1:9\ndata: {"seq":9,"storeId":"store-1","storeEpoch":1,"coll":"messages","id":"m1","op":"upsert","record":{"id":"m1"}}\n\n',
    ).streamChanges({ after: 0, storeEpoch: "store-1:1", signal: acW1.signal, reconnect: false })) {
      w1Events.push(ev);
      acW1.abort();
    }
    expect(w1Events).toHaveLength(1);
    expect(w1Events[0]?.storeEpoch).toBe("store-1:1");
    expect(w1Events[0]?.seq).toBe(9);

    // Valid top-level seq with `"seq": 1.5` inside nested record string body must NOT false-positive.
    const ac = new AbortController();
    const okEvents: SpineChangeEvent[] = [];
    for await (const ev of mkSseClient(
      'id: ep:1\ndata: {"record":{"id":"m1","body":"literal \\"seq\\": 1.5 inside text"},"seq":1,"coll":"messages","id":"m1","op":"upsert"}\n\n',
    ).streamChanges({ after: 0, signal: ac.signal, reconnect: false })) {
      okEvents.push(ev);
      ac.abort();
    }
    expect(okEvents).toHaveLength(1);
    expect(okEvents[0]?.seq).toBe(1);
  });

  test("B10: command() fails fast on local JSON.stringify errors and freezes payload bytes across retries", async () => {
    let fetchCalls = 0;
    const sentBodies: string[] = [];
    const payload = { collection: "messages", id: "m-freeze", body: "original" };

    const client = createSpineClient({
      baseUrl: "http://localhost",
      commandRetry: { maxAttempts: 3, initialDelayMs: 5, maxDelayMs: 10, backoffFactor: 1 },
      fetch: async (_url, init) => {
        fetchCalls += 1;
        sentBodies.push(String(init?.body ?? ""));
        if (fetchCalls === 1) {
          // Caller mutates payload object after attempt 1 fails with 503.
          payload.body = "mutated-after-send";
          return new Response(JSON.stringify({ message: "try again" }), { status: 503 });
        }
        return new Response(JSON.stringify({ seq: 7, record: { id: "m-freeze" }, deduplicated: false }), {
          status: 200,
          headers: { "content-type": "application/json", "Scout-Seq": "7", "Scout-Store": "ep" },
        });
      },
    });

    // 1. Local toJSON() error must NOT retry and must make 0 fetch calls.
    const broken = { toJSON() { throw new Error("boom in toJSON"); } };
    try {
      await client.command({ operation: "upsert", payload: broken, idem: "idem-bad-json" });
      throw new Error("expected throw");
    } catch (err) {
      expect(err).toBeInstanceOf(SpineTransportError);
      expect((err as SpineTransportError).retryable).toBe(false);
    }
    expect(fetchCalls).toBe(0);

    // 2. Retried command sends byte-for-byte identical body despite caller mutating payload between attempts.
    const res = await client.command({ operation: "upsert", payload, idem: "idem-frozen-1" });
    expect(res.seq).toBe(7);
    expect(fetchCalls).toBe(2);
    expect(sentBodies[0]).toBe(sentBodies[1]);
    expect(sentBodies[1]).toContain('"original"');
    expect(sentBodies[1]).not.toContain("mutated-after-send");
  });

  test("routes list('node') to /v1/spine/nodes without sending any custom x-openscout-spine header", async () => {
    const seen: Array<{ url: string; method: string; spineHeader: string | null }> = [];
    const client = createSpineClient({
      baseUrl: "http://localhost",
      fetch: async (url, init) => {
        const headers = new Headers(init?.headers as HeadersInit | undefined);
        seen.push({
          url: String(url),
          method: init?.method ?? "GET",
          spineHeader: headers.get("x-openscout-spine"),
        });
        if (String(url).includes("/v1/spine/changes/stream")) {
          const stream = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("id: ep:1\ndata: {\"seq\":1,\"collection\":\"message\",\"id\":\"m1\"}\n\n"));
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "content-type": "text/event-stream", "Scout-Seq": "1", "Scout-Store": "ep" },
          });
        }
        return new Response(JSON.stringify({ items: [], nextCursor: null, hasMore: false, seq: 1, storeEpoch: "ep" }), {
          status: 200,
          headers: { "content-type": "application/json", "Scout-Seq": "1", "Scout-Store": "ep" },
        });
      },
    });

    await client.head();
    await client.list("node");
    await client.get("node", "node-1");
    await client.command({ operation: "actor.put", payload: { id: "a1" }, idem: "idem-hdr-1" });
    const ac = new AbortController();
    for await (const _ of client.streamChanges({ after: 0, signal: ac.signal })) {
      ac.abort();
      break;
    }

    expect(seen.map((entry) => `${entry.method} ${new URL(entry.url).pathname}`)).toEqual([
      "GET /v1/spine/head",
      "GET /v1/spine/nodes",
      "GET /v1/spine/node/node-1",
      "POST /v1/spine/commands",
      "GET /v1/spine/changes/stream",
    ]);
    expect(seen.every((entry) => entry.spineHeader === null)).toBe(true);
  });
});
