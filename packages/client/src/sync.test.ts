import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  MonotonicRecordStore,
  StoreEpochMismatchError,
  createSpineClient,
  createSyncEngine,
  newest,
  type SyncResyncEvent,
  type VersionedEntry,
} from "./index.js";
import { createMockSpineServer, type MockRecord, type MockSpineServer } from "../test/mock-spine.js";

describe("monotonic newest() reducer", () => {
  test("prevents out-of-order regressions, stale resurrect after delete, handles delete-recreate, and merges refOnly hydration monotonically", () => {
    const store = new MonotonicRecordStore();

    // Newer seq wins; older seq is rejected even with stale rev.
    expect(store.apply({ collection: "messages", id: "m1", rev: 3, seq: 12, deleted: false, record: { id: "m1", body: "v3" } }).changed).toBe(true);
    expect(store.apply({ collection: "messages", id: "m1", rev: 2, seq: 10, deleted: false, record: { id: "m1", body: "v2" } }).changed).toBe(false);
    expect(store.get<{ body: string }>("messages", "m1")?.body).toBe("v3");

    // Equal seq breaks ties by rev.
    expect(store.apply({ collection: "messages", id: "m1", rev: 4, seq: 12, deleted: false, record: { id: "m1", body: "v4-seq12" } }).changed).toBe(true);
    expect(store.apply({ collection: "messages", id: "m1", rev: 3, seq: 12, deleted: false, record: { id: "m1", body: "v3-seq12" } }).changed).toBe(false);
    expect(store.get<{ body: string }>("messages", "m1")?.body).toBe("v4-seq12");

    // refOnly placeholder at (seq=15, rev=4) hydrated cleanly at same version, then blocked from regressing.
    expect(store.apply({ collection: "messages", id: "m2", rev: 4, seq: 15, deleted: false, record: undefined }).changed).toBe(true);
    expect(store.apply({ collection: "messages", id: "m2", rev: 4, seq: 15, deleted: false, record: { id: "m2", body: "hydrated" } }).changed).toBe(true);
    expect(store.get<{ body: string }>("messages", "m2")?.body).toBe("hydrated");

    // Delete wins at equal (seq, rev) and blocks older upserts from resurrecting the record.
    expect(store.apply({ collection: "messages", id: "m2", rev: 4, seq: 15, deleted: true }).changed).toBe(true);
    expect(store.get("messages", "m2")).toBeUndefined();
    expect(store.apply({ collection: "messages", id: "m2", rev: 4, seq: 14, deleted: false, record: { id: "m2", body: "zombie" } }).changed).toBe(false);
    expect(store.get("messages", "m2")).toBeUndefined();

    // Legitimate recreate at strictly newer seq=20 succeeds even if rev resets to 1.
    expect(store.apply({ collection: "messages", id: "m2", rev: 1, seq: 20, deleted: false, record: { id: "m2", body: "reborn" } }).changed).toBe(true);
    expect(store.get<{ body: string }>("messages", "m2")?.body).toBe("reborn");
  });

  test("join-semilattice convergence proof across 200 random out-of-order permutations", () => {
    const events: VersionedEntry<{ id: string; body: string }>[] = [
      { collection: "messages", id: "a", rev: 1, seq: 1, deleted: false, record: { id: "a", body: "a1" } },
      { collection: "messages", id: "a", rev: 2, seq: 4, deleted: false, record: undefined },
      { collection: "messages", id: "a", rev: 2, seq: 4, deleted: false, record: { id: "a", body: "a2-hydrated" } },
      { collection: "messages", id: "a", rev: 3, seq: 9, deleted: false, record: { id: "a", body: "a3-final" } },
      { collection: "messages", id: "b", rev: 1, seq: 2, deleted: false, record: { id: "b", body: "b1" } },
      { collection: "messages", id: "b", rev: 2, seq: 5, deleted: true },
      { collection: "messages", id: "b", rev: 2, seq: 5, deleted: false, record: { id: "b", body: "b2-pre-delete" } },
      { collection: "messages", id: "c", rev: 1, seq: 3, deleted: false, record: { id: "c", body: "c1" } },
      { collection: "messages", id: "c", rev: 1, seq: 7, deleted: false, record: { id: "c", body: "c1-seq7" } },
    ];

    const reduceAll = (ordered: typeof events) => {
      const byId = new Map<string, VersionedEntry<{ id: string; body: string }>>();
      for (const ev of ordered) {
        const res = newest(byId.get(ev.id), ev);
        byId.set(ev.id, res.entry);
      }
      return {
        a: byId.get("a"),
        b: byId.get("b"),
        c: byId.get("c"),
      };
    };

    const canonical = reduceAll(events);
    expect(canonical.a?.record?.body).toBe("a3-final");
    expect(canonical.b?.deleted).toBe(true);
    expect(canonical.c?.record?.body).toBe("c1-seq7");

    let seed = 424242;
    const rand = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 0xffffffff; };

    for (let trial = 0; trial < 200; trial += 1) {
      const shuffled = [...events];
      for (let i = shuffled.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rand() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
      }
      expect(reduceAll(shuffled)).toEqual(canonical);
    }
  });
});

describe("SpineSyncEngine 3-step loop & resync recovery", () => {
  let server: MockSpineServer;

  beforeEach(() => {
    server = createMockSpineServer({ storeEpoch: "store-v1", inlineCapBytes: 120 });
  });

  afterEach(async () => {
    await server.close();
  });

  test("bootstraps mounted pages, tails live updates, and lazily hydrates refOnly records via GET", async () => {
    server.commit({ collection: "messages", id: "m1", record: { id: "m1", conversationId: "c1", body: "seed-1" } });
    server.commit({ collection: "messages", id: "m2", record: { id: "m2", conversationId: "c1", body: "seed-2" } });

    const client = createSpineClient({ socketPath: server.socketPath });
    const engine = createSyncEngine({
      client,
      mounted: [{ collection: "messages", params: { filter: { conversationId: "c1" }, limit: 50 } }],
      initialRetryMs: 2,
      maxRetryMs: 10,
      jitterRatio: 0,
    });

    try {
      const baseline = await engine.start();
      expect(baseline).toEqual({ seq: 2, storeEpoch: "store-v1", resync: false });
      expect(engine.store.get<MockRecord>("messages", "m1")?.body).toBe("seed-1");
      expect(engine.store.get<MockRecord>("messages", "m2")?.body).toBe("seed-2");

      // Commit a normal inline update, a large refOnly message, and a delete.
      server.commit({ collection: "messages", id: "m1", record: { id: "m1", conversationId: "c1", body: "seed-1-edited" } });
      const bigBody = "L".repeat(300);
      server.commit({ collection: "messages", id: "m-big", record: { id: "m-big", conversationId: "c1", body: bigBody } });
      server.commit({ collection: "messages", id: "m2", op: "delete" });

      await engine.waitForSeq(5);

      expect(engine.store.get<MockRecord>("messages", "m1")?.body).toBe("seed-1-edited");
      expect(engine.store.get<MockRecord>("messages", "m-big")?.body).toBe(bigBody);
      expect(engine.store.get<MockRecord>("messages", "m2")).toBeUndefined();
      // Confirm point-read GET was triggered for the refOnly event.
      expect(server.getCalls).toContainEqual({ collection: "messages", id: "m-big" });
    } finally {
      await engine.stop();
    }
  });

  test("410 cursor-expired triggers clean resync callback, re-pages mounted views, and resumes tailing", async () => {
    server.commit({ collection: "messages", id: "m1", record: { id: "m1", conversationId: "c1", body: "v1" } });
    server.commit({ collection: "messages", id: "m2", record: { id: "m2", conversationId: "c1", body: "will-vanish" } });

    const client = createSpineClient({ baseUrl: server.baseUrl });
    const resyncs: SyncResyncEvent[] = [];
    let syncedCount = 0;

    const engine = createSyncEngine({
      client,
      mounted: [{ collection: "messages", params: { filter: { conversationId: "c1" }, limit: 50 } }],
      initialRetryMs: 2,
      maxRetryMs: 10,
      jitterRatio: 0,
      onResync: (ev) => { resyncs.push(ev); },
      onSynced: () => { syncedCount += 1; },
    });

    try {
      await engine.start();
      expect(engine.seq).toBe(2);
      expect(engine.store.size).toBe(2);

      // Mutate & compact log past client's cursor=2, then sever active stream so reconnect hits 410.
      server.commit({ collection: "messages", id: "m2", op: "delete" });
      server.commit({ collection: "messages", id: "m3", record: { id: "m3", conversationId: "c1", body: "after-compact" } });
      server.commit({ collection: "messages", id: "m4", record: { id: "m4", conversationId: "c1", body: "head-row" } });
      server.advanceMinSeq(5);

      // Wait for resync baseline to reach seq=5, then commit seq=6 to prove live tail resumed!
      await engine.waitForSeq(5);
      server.commit({ collection: "messages", id: "m5", record: { id: "m5", conversationId: "c1", body: "live-again" } });
      await engine.waitForSeq(6);

      expect(resyncs).toHaveLength(1);
      expect(resyncs[0]!.reason).toBe("cursor_expired");
      expect(resyncs[0]!.error.status).toBe(410);
      expect(syncedCount).toBe(2);
      // Ghost record m2 removed on clean resync; m3/m4/m5 all present.
      expect(engine.store.get("messages", "m2")).toBeUndefined();
      expect(engine.store.get<MockRecord>("messages", "m3")?.body).toBe("after-compact");
      expect(engine.store.get<MockRecord>("messages", "m5")?.body).toBe("live-again");
    } finally {
      await engine.stop();
    }
  });

  test("409 store-epoch switch triggers clean resync, replaces state atomically, and tails new epoch", async () => {
    server.commit({ collection: "messages", id: "old-1", record: { id: "old-1", conversationId: "c1", body: "from-v1" } });
    server.commit({ collection: "messages", id: "old-2", record: { id: "old-2", conversationId: "c1", body: "from-v1-b" } });

    const client = createSpineClient({ socketPath: server.socketPath });
    const resyncs: SyncResyncEvent[] = [];
    let switchedDoneResolve!: () => void;
    const switchedDone = new Promise<void>((r) => { switchedDoneResolve = r; });

    const engine = createSyncEngine({
      client,
      mounted: [{ collection: "messages", params: { filter: { conversationId: "c1" }, limit: 50 } }],
      initialRetryMs: 2,
      maxRetryMs: 10,
      jitterRatio: 0,
      onResync: (ev) => { resyncs.push(ev); },
      onSynced: (info) => { if (info.resync && info.storeEpoch === "store-v2") switchedDoneResolve(); },
    });

    try {
      await engine.start();
      expect(engine.storeEpoch).toBe("store-v1");
      expect(engine.store.get<MockRecord>("messages", "old-1")?.body).toBe("from-v1");

      // Replace store with a brand-new epoch and different records.
      server.switchStoreEpoch("store-v2", [
        { collection: "messages", record: { id: "new-1", conversationId: "c1", body: "from-v2" } },
      ]);

      await switchedDone;
      expect(resyncs).toHaveLength(1);
      expect(resyncs[0]!.reason).toBe("store_epoch_mismatch");
      expect(resyncs[0]!.previousStore).toBe("store-v1");
      expect(engine.storeEpoch).toBe("store-v2");
      expect(engine.store.get("messages", "old-1")).toBeUndefined();
      expect(engine.store.get("messages", "old-2")).toBeUndefined();
      expect(engine.store.get<MockRecord>("messages", "new-1")?.body).toBe("from-v2");

      // Confirm live tail works on the new store epoch.
      server.commit({ collection: "messages", id: "new-2", record: { id: "new-2", conversationId: "c1", body: "v2-live" } });
      await engine.waitForSeq(2);
      expect(engine.store.get<MockRecord>("messages", "new-2")?.body).toBe("v2-live");
    } finally {
      await engine.stop();
    }
  });

  test("chaos soak over UDS: 50 disconnects with upserts, updates, refOnly, and deletes converge 100% with server", async () => {
    let reconnects = 0;
    const client = createSpineClient({ socketPath: server.socketPath });
    const engine = createSyncEngine({
      client,
      mounted: [{ collection: "messages", params: { filter: { conversationId: "chaos" }, limit: 500 } }],
      initialRetryMs: 1,
      maxRetryMs: 5,
      jitterRatio: 0,
      onReconnect: () => { reconnects += 1; },
    });

    try {
      await engine.start();
      let drops = 0;
      const waitConnected = async () => {
        for (let t = 0; t < 200 && server.activeSubscribers === 0; t += 1) {
          await new Promise((r) => setTimeout(r, 1));
        }
      };

      for (let step = 1; step <= 80; step += 1) {
        const slot = `rec-${step % 20}`;
        if (step % 9 === 0) {
          server.commit({ collection: "messages", id: slot, op: "delete" });
        } else if (step % 7 === 0) {
          server.commit({ collection: "messages", id: slot, record: { id: slot, conversationId: "chaos", body: `BIG-${step}-` + "Z".repeat(250) } });
        } else {
          server.commit({ collection: "messages", id: slot, record: { id: slot, conversationId: "chaos", body: `step-${step}` } });
        }

        if (drops < 50 && step <= 50) {
          await waitConnected();
          drops += 1;
          server.disconnectAllStreams(drops <= 2 ? "error" : "close");
          await waitConnected();
        }
      }

      await engine.waitForSeq(80, 10_000);
      expect(drops).toBe(50);
      expect(reconnects).toBeGreaterThanOrEqual(50);
      const clientSnapshot = engine.store.list<MockRecord>("messages").sort((a, b) => a.id.localeCompare(b.id));
      const serverSnapshot = server.snapshot("messages");
      expect(clientSnapshot).toEqual(serverSnapshot);
    } finally {
      await engine.stop();
    }
  });

  test("B2: stale, conflicting, or unverifiable refOnly GET never fabricates a higher version or overwrites newer state", async () => {
    const client = createSpineClient({
      baseUrl: "http://localhost",
      fetch: async (url) => {
        const path = new URL(url).pathname;
        if (path === "/v1/spine/messages") {
          return new Response(JSON.stringify({ items: [{ id: "x", rev: 5, seq: 5, body: "v5-current" }], hasMore: false }), {
            status: 200,
            headers: { "content-type": "application/json", "Scout-Seq": "5", "Scout-Store": "ep-1" },
          });
        }
        if (path === "/v1/spine/messages/x") {
          // Stale read returning (4, 4) for a refOnly event at (6, 6).
          return new Response(JSON.stringify({ record: { id: "x", rev: 4, seq: 4, body: "stale-v4" } }), {
            status: 200,
            headers: { "content-type": "application/json", "Scout-Seq": "6", "Scout-Store": "ep-1" },
          });
        }
        if (path === "/v1/spine/messages/y") {
          // Stale header-only read (no seq/rev on body, Scout-Seq: 4 < event.seq 7).
          return new Response(JSON.stringify({ record: { id: "y", body: "stale-header-only" } }), {
            status: 200,
            headers: { "content-type": "application/json", "Scout-Seq": "4", "Scout-Store": "ep-1" },
          });
        }
        if (path === "/v1/spine/messages/z") {
          // Unverifiable read: no record.seq, no record.rev, and no Scout-Seq header at all!
          return new Response(JSON.stringify({ record: { id: "z", body: "unverifiable" } }), {
            status: 200,
            headers: { "content-type": "application/json", "Scout-Store": "ep-1" },
          });
        }
        if (path === "/v1/spine/messages/w") {
          // Conflicting read: record.seq === event.seq (9) but record.rev (4) < event.rev (9)!
          return new Response(JSON.stringify({ record: { id: "w", seq: 9, rev: 4, body: "conflicting-rev" } }), {
            status: 200,
            headers: { "content-type": "application/json", "Scout-Seq": "9", "Scout-Store": "ep-1" },
          });
        }
        if (path === "/v1/spine/messages/future") {
          // Future hydrated record (seq=11 > event.seq=10) with NO rev -> must use rev=0 so real (11, 3) wins!
          return new Response(JSON.stringify({ record: { id: "future", seq: 11, body: "future-no-rev" } }), {
            status: 200,
            headers: { "content-type": "application/json", "Scout-Seq": "11", "Scout-Store": "ep-1" },
          });
        }
        if (path === "/v1/spine/changes/stream") {
          const sse = [
            'id: ep-1:6\ndata: {"seq":6,"rev":6,"coll":"messages","id":"x","op":"upsert","refOnly":true}\n\n',
            'id: ep-1:7\ndata: {"seq":7,"rev":7,"coll":"messages","id":"y","op":"upsert","refOnly":true}\n\n',
            'id: ep-1:8\ndata: {"seq":8,"rev":8,"coll":"messages","id":"z","op":"upsert","refOnly":true}\n\n',
            'id: ep-1:9\ndata: {"seq":9,"rev":9,"coll":"messages","id":"w","op":"upsert","refOnly":true}\n\n',
            'id: ep-1:10\ndata: {"seq":10,"rev":10,"coll":"messages","id":"future","op":"upsert","refOnly":true}\n\n',
            'id: ep-1:11\ndata: {"seq":11,"rev":3,"coll":"messages","id":"future","op":"upsert","record":{"id":"future","seq":11,"rev":3,"body":"authoritative-11-3"}}\n\n',
          ].join("");
          return new Response(new ReadableStream({
            start(c) { c.enqueue(new TextEncoder().encode(sse)); },
          }), {
            status: 200,
            headers: { "content-type": "text/event-stream", "Scout-Seq": "11", "Scout-Store": "ep-1" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const engine = createSyncEngine({ client, mounted: [{ collection: "messages" }] });
    try {
      await engine.start();
      await engine.waitForSeq(11);
      const x = engine.store.getEntry<{ id: string; body: string }>("messages", "x");
      expect(x?.seq).toBe(5);
      expect(x?.rev).toBe(5);
      expect(x?.record?.body).toBe("v5-current");
      expect(engine.store.get("messages", "y")).toBeUndefined();
      expect(engine.store.get("messages", "z")).toBeUndefined();
      expect(engine.store.get("messages", "w")).toBeUndefined();
      const fut = engine.store.getEntry<{ id: string; body: string }>("messages", "future");
      expect(fut?.seq).toBe(11);
      expect(fut?.rev).toBe(3);
      expect(fut?.record?.body).toBe("authoritative-11-3");
    } finally {
      await engine.stop();
    }

    // Staggered mounted page with unversioned { id: "m", seq: 7 } gets rev=0 so authoritative (7, 3) wins cleanly.
    const unversionedClient = createSpineClient({
      baseUrl: "http://localhost",
      fetch: async (url) => {
        const path = new URL(url).pathname;
        if (path === "/v1/spine/messages") {
          return new Response(JSON.stringify({ items: [{ id: "m", seq: 7, body: "mounted-no-rev" }], hasMore: false }), {
            status: 200,
            headers: { "content-type": "application/json", "Scout-Seq": "6", "Scout-Store": "ep-1" },
          });
        }
        return new Response(new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode(
              'id: ep-1:7\ndata: {"seq":7,"rev":3,"coll":"messages","id":"m","op":"upsert","record":{"id":"m","seq":7,"rev":3,"body":"authoritative-7-3"}}\n\n',
            ));
          },
        }), {
          status: 200,
          headers: { "content-type": "text/event-stream", "Scout-Seq": "7", "Scout-Store": "ep-1" },
        });
      },
    });
    const unversionedEngine = createSyncEngine({ client: unversionedClient, mounted: [{ collection: "messages" }] });
    try {
      await unversionedEngine.start();
      await unversionedEngine.waitForSeq(7);
      const m = unversionedEngine.store.getEntry<{ id: string; body: string }>("messages", "m");
      expect(m?.seq).toBe(7);
      expect(m?.rev).toBe(3);
      expect(m?.record?.body).toBe("authoritative-7-3");
    } finally {
      await unversionedEngine.stop();
    }
  });

  test("B3: missing Scout-Seq on page 1 never permits mixed-epoch baseline publication", async () => {
    let call = 0;
    const mkMixedClient = (stabilizeOnRetry: boolean) =>
      createSpineClient({
        baseUrl: "http://localhost",
        fetch: async (url) => {
          const path = new URL(url).pathname;
          if (path === "/v1/spine/conversations") {
            call += 1;
            const epoch = stabilizeOnRetry && call > 1 ? "epoch-B" : "epoch-A";
            const headers: Record<string, string> = { "content-type": "application/json", "Scout-Store": epoch };
            if (stabilizeOnRetry && call > 1) headers["Scout-Seq"] = "2";
            return new Response(JSON.stringify({ items: [{ id: `conv-${epoch}`, rev: 1, seq: 1 }], hasMore: false }), { status: 200, headers });
          }
          if (path === "/v1/spine/messages") {
            return new Response(JSON.stringify({ items: [{ id: "msg-epoch-B", rev: 2, seq: 2 }], hasMore: false }), {
              status: 200,
              headers: { "content-type": "application/json", "Scout-Seq": "2", "Scout-Store": "epoch-B" },
            });
          }
          if (path === "/v1/spine/changes/stream") {
            return new Response(new ReadableStream({ start() {} }), {
              status: 200,
              headers: { "content-type": "text/event-stream", "Scout-Seq": "2", "Scout-Store": "epoch-B" },
            });
          }
          return new Response("not found", { status: 404 });
        },
      });

    // 1. Persistent mixed epoch A (seq=null) + epoch B (seq=2) throws StoreEpochMismatchError with zero published records.
    const failing = createSyncEngine({
      client: mkMixedClient(false),
      mounted: [{ collection: "conversations" }, { collection: "messages" }],
    });
    await expect(failing.start()).rejects.toBeInstanceOf(StoreEpochMismatchError);
    expect(failing.store.size).toBe(0);
    expect(failing.storeEpoch).toBeNull();

    // 2. When retry stabilizes on epoch-B, ONLY epoch-B records are published (no leaked epoch-A records).
    call = 0;
    const recovering = createSyncEngine({
      client: mkMixedClient(true),
      mounted: [{ collection: "conversations" }, { collection: "messages" }],
    });
    try {
      const baseline = await recovering.start();
      expect(baseline).toEqual({ seq: 2, storeEpoch: "epoch-B", resync: false });
      expect(recovering.store.get("conversations", "conv-epoch-A")).toBeUndefined();
      expect(recovering.store.get("conversations", "conv-epoch-B")).toBeDefined();
      expect(recovering.store.get("messages", "msg-epoch-B")).toBeDefined();
    } finally {
      await recovering.stop();
    }

    // 3. Page lacking Scout-Store fails closed even when /v1/spine/head returns valid Scout-Store.
    const missingStoreClient = createSpineClient({
      baseUrl: "http://localhost",
      fetch: async (url) => {
        const path = new URL(url).pathname;
        if (path === "/v1/spine/head") {
          return new Response(JSON.stringify({ nodeId: "n", storeId: "ep-1", storeEpoch: "ep-1", seq: 5, minSeq: 0, schema: 1 }), {
            status: 200,
            headers: { "content-type": "application/json", "Scout-Seq": "5", "Scout-Store": "ep-1" },
          });
        }
        return new Response(JSON.stringify({ items: [{ id: "untrusted", rev: 1, seq: 1 }], hasMore: false }), {
          status: 200,
          headers: { "content-type": "application/json", "Scout-Seq": "5" }, // Missing Scout-Store!
        });
      },
    });
    const missingStoreEngine = createSyncEngine({ client: missingStoreClient, mounted: [{ collection: "messages" }] });
    await expect(missingStoreEngine.start()).rejects.toBeInstanceOf(StoreEpochMismatchError);
    expect(missingStoreEngine.store.size).toBe(0);
    expect(missingStoreEngine.storeEpoch).toBeNull();

    // 4. Resync failure due to missing Scout-Store fails closed and preserves last good baseline state.
    let listPhase = 0;
    let resyncErrResolve!: (e: Error) => void;
    const resyncErrPromise = new Promise<Error>((r) => { resyncErrResolve = r; });
    const preserveClient = createSpineClient({
      baseUrl: "http://localhost",
      fetch: async (url) => {
        const path = new URL(url).pathname;
        if (path === "/v1/spine/messages") {
          listPhase += 1;
          if (listPhase === 1) {
            return new Response(JSON.stringify({ items: [{ id: "good-1", rev: 1, seq: 3, body: "keep" }], hasMore: false }), {
              status: 200,
              headers: { "content-type": "application/json", "Scout-Seq": "3", "Scout-Store": "ep-good" },
            });
          }
          // Subsequent resync pages omit Scout-Store -> must fail closed and preserve good-1!
          return new Response(JSON.stringify({ items: [{ id: "bad-untagged", rev: 1, seq: 9 }], hasMore: false }), {
            status: 200,
            headers: { "content-type": "application/json", "Scout-Seq": "9" },
          });
        }
        return new Response(JSON.stringify({ code: "cursor_expired", minSeq: 5 }), {
          status: 410,
          headers: { "content-type": "application/json", "Scout-Seq": "9", "Scout-Store": "ep-good" },
        });
      },
    });
    const preserveEngine = createSyncEngine({
      client: preserveClient,
      mounted: [{ collection: "messages" }],
      onError: (err) => { resyncErrResolve(err); },
    });
    try {
      await preserveEngine.start();
      const err = await resyncErrPromise;
      expect(err).toBeInstanceOf(StoreEpochMismatchError);
      expect(preserveEngine.store.get<{ body: string }>("messages", "good-1")?.body).toBe("keep");
      expect(preserveEngine.store.get("messages", "bad-untagged")).toBeUndefined();
      expect(preserveEngine.seq).toBe(3);
      expect(preserveEngine.storeEpoch).toBe("ep-good");
    } finally {
      await preserveEngine.stop();
    }

    // 5. Custom spec.load() returning blank Scout-Store / fractional Scout-Seq fails closed.
    const badCustomEngine = createSyncEngine({
      client: missingStoreClient,
      mounted: [{
        collection: "messages",
        load: async () => ({ items: [{ id: "bad", rev: 1, seq: 1 }], meta: { store: "   ", seq: 1.5 } }),
      }],
    });
    await expect(badCustomEngine.start()).rejects.toBeInstanceOf(StoreEpochMismatchError);
    expect(badCustomEngine.store.size).toBe(0);

    // 6. Empty mounted: [] with /v1/spine/head missing valid seq (Scout-Seq: wat, no body seq) fails instead of fabricating seq=0.
    const badHeadClient = createSpineClient({
      baseUrl: "http://localhost",
      fetch: async () =>
        new Response(JSON.stringify({ nodeId: "n", storeId: "ep-1", storeEpoch: "ep-1" }), {
          status: 200,
          headers: { "content-type": "application/json", "Scout-Seq": "wat", "Scout-Store": "ep-1" },
        }),
    });
    const badHeadEngine = createSyncEngine({ client: badHeadClient, mounted: [] });
    await expect(badHeadEngine.start()).rejects.toThrow();
    expect(badHeadEngine.seq).toBeNull();

    // 7. Malformed Scout-Seq, fractional /v1/spine/head, and contradictory storeId/storeEpoch (both key orderings) during 410 resync preserve baseline (A, 5).
    for (const badResync of [
      { body: '{"nodeId":"n","storeId":"A","storeEpoch":"A","seq":9}', headers: { "Scout-Seq": "wat", "Scout-Store": "A" } },
      { body: '{"nodeId":"n","storeId":"A","storeEpoch":"A","seq":9.000000000000001}', headers: { "Scout-Seq": "9", "Scout-Store": "A" } },
      { body: '{"nodeId":"n","storeId":"A","storeEpoch":"B","seq":9}', headers: { "Scout-Seq": "9", "Scout-Store": "B" } },
      { body: '{"nodeId":"n","storeEpoch":"B","storeId":"A","seq":9}', headers: { "Scout-Seq": "9", "Scout-Store": "B" } },
    ]) {
      let headCall = 0;
      let errResolve!: (e: Error) => void;
      const errPromise = new Promise<Error>((r) => { errResolve = r; });
      const resyncHeadClient = createSpineClient({
        baseUrl: "http://localhost",
        fetch: async (url) => {
          const path = new URL(url).pathname;
          if (path === "/v1/spine/head") {
            headCall += 1;
            if (headCall === 1) {
              return new Response('{"nodeId":"n","storeId":"A","storeEpoch":"A","seq":5,"minSeq":0,"schema":1}', {
                status: 200,
                headers: { "content-type": "application/json", "Scout-Seq": "5", "Scout-Store": "A" },
              });
            }
            return new Response(badResync.body, {
              status: 200,
              headers: { "content-type": "application/json", ...badResync.headers },
            });
          }
          return new Response(JSON.stringify({ code: "cursor_expired", minSeq: 8 }), {
            status: 410,
            headers: { "content-type": "application/json", "Scout-Seq": "9", "Scout-Store": "A" },
          });
        },
      });
      const resyncHeadEngine = createSyncEngine({
        client: resyncHeadClient,
        mounted: [],
        onError: (e) => { errResolve(e); },
      });
      try {
        await resyncHeadEngine.start();
        await errPromise;
        expect(resyncHeadEngine.storeEpoch).toBe("A");
        expect(resyncHeadEngine.seq).toBe(5);
      } finally {
        await resyncHeadEngine.stop();
      }
    }

    // 8. B12/B13/B14: contradictory or malformed SSE body / header-vs-event contradiction fails closed with 0 resync loop and untouched state.
    for (const badFrame of [
      'id: store-1:1:9\ndata: {"seq":9,"storeId":"store-1","storeEpoch":2,"coll":"messages","id":"poison","op":"upsert","record":{"id":"poison","seq":9,"rev":1}}\n\n',
      'id: store-1:1:9\ndata: {"seq":9,"storeId":"other","storeEpoch":1,"coll":"messages","id":"poison","op":"upsert","record":{"id":"poison","seq":9,"rev":1}}\n\n',
      'id: store-1:1:9\ndata: {"seq":9,"storeId":42,"storeEpoch":"store-1:1","coll":"messages","id":"poison","op":"upsert","record":{"id":"poison","seq":9,"rev":1}}\n\n',
      'id: store-1:2:9\ndata: {"seq":9,"storeId":"store-1","storeEpoch":2,"coll":"messages","id":"poison","op":"upsert","record":{"id":"poison","seq":9,"rev":1}}\n\n',
    ]) {
      let errResolve!: (e: Error) => void;
      const errPromise = new Promise<Error>((r) => { errResolve = r; });
      let resyncCount = 0;
      const b12Client = createSpineClient({
        baseUrl: "http://localhost",
        fetch: async (url) => {
          const path = new URL(url).pathname;
          if (path === "/v1/spine/messages") {
            return new Response(JSON.stringify({ items: [{ id: "seed-1", seq: 5, rev: 1, body: "intact" }], hasMore: false }), {
              status: 200,
              headers: { "content-type": "application/json", "Scout-Seq": "5", "Scout-Store": "store-1:1" },
            });
          }
          return new Response(new TextEncoder().encode(badFrame), {
            status: 200,
            headers: { "content-type": "text/event-stream", "Scout-Seq": "9", "Scout-Store": "store-1:1" },
          });
        },
      });
      const b12Engine = createSyncEngine({
        client: b12Client,
        mounted: [{ collection: "messages" }],
        onResync: () => { resyncCount += 1; },
        onError: (e) => { errResolve(e); },
      });
      try {
        await b12Engine.start();
        await errPromise;
        expect(resyncCount).toBe(0);
        expect(b12Engine.storeEpoch).toBe("store-1:1");
        expect(b12Engine.seq).toBe(5);
        expect(b12Engine.store.get<{ body: string }>("messages", "seed-1")?.body).toBe("intact");
        expect(b12Engine.store.get("messages", "poison")).toBeUndefined();
      } finally {
        await b12Engine.stop();
      }
    }
  });

  test("B4: stop() during bootstrap blocks post-stop publication, concurrent start() is idempotent, and restart across epoch replaces state", async () => {
    // 1. stop() mid-bootstrap prevents publication & onSynced.
    let releasePage!: () => void;
    let bootstrapCalls = 0;
    let syncedCount = 0;
    const gatedClient = createSpineClient({
      baseUrl: "http://localhost",
      fetch: async (url) => {
        const path = new URL(url).pathname;
        if (path === "/v1/spine/messages") {
          bootstrapCalls += 1;
          await new Promise<void>((r) => { releasePage = r; });
          return new Response(JSON.stringify({ items: [{ id: "m1", rev: 1, seq: 1 }], hasMore: false }), {
            status: 200,
            headers: { "content-type": "application/json", "Scout-Seq": "1", "Scout-Store": "ep-1" },
          });
        }
        return new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { "content-type": "text/event-stream", "Scout-Seq": "1", "Scout-Store": "ep-1" },
        });
      },
    });

    const engine = createSyncEngine({
      client: gatedClient,
      mounted: [{ collection: "messages" }],
      onSynced: () => { syncedCount += 1; },
    });

    // Concurrent start() returns the exact same in-flight promise (only 1 bootstrap call).
    const p1 = engine.start();
    const p2 = engine.start();
    expect(p1).toBe(p2);
    expect(bootstrapCalls).toBe(1);

    // Stop while bootstrap is still awaiting page response, then release the page.
    const stopPromise = engine.stop();
    releasePage();
    await stopPromise;
    await expect(p1).rejects.toThrow();

    expect(syncedCount).toBe(0);
    expect(engine.store.size).toBe(0);
    expect(engine.seq).toBeNull();
    expect(engine.storeEpoch).toBeNull();

    // 2. Restarting on a different store epoch atomically replaces stale records from the old epoch.
    server.commit({ collection: "messages", id: "old-ep", record: { id: "old-ep", conversationId: "c1", body: "stale" } });
    const liveClient = createSpineClient({ socketPath: server.socketPath });
    const restartEngine = createSyncEngine({
      client: liveClient,
      mounted: [{ collection: "messages", params: { filter: { conversationId: "c1" }, limit: 50 } }],
    });
    await restartEngine.start();
    expect(restartEngine.store.get<MockRecord>("messages", "old-ep")?.body).toBe("stale");
    await restartEngine.stop();

    server.switchStoreEpoch("store-v2-after-stop", [
      { collection: "messages", record: { id: "fresh-ep", conversationId: "c1", body: "fresh" } },
    ]);
    try {
      const baseline = await restartEngine.start();
      expect(baseline.storeEpoch).toBe("store-v2-after-stop");
      expect(baseline.resync).toBe(true);
      expect(restartEngine.store.get("messages", "old-ep")).toBeUndefined();
      expect(restartEngine.store.get<MockRecord>("messages", "fresh-ep")?.body).toBe("fresh");
    } finally {
      await restartEngine.stop();
    }

    // 3. Same-epoch restart reconciles deletions that happened while stopped (no stale ghosts).
    server.commit({ collection: "messages", id: "ephemeral-1", record: { id: "ephemeral-1", conversationId: "c1", body: "temp" } });
    const sameEpochEngine = createSyncEngine({
      client: liveClient,
      mounted: [{ collection: "messages", params: { filter: { conversationId: "c1" }, limit: 50 } }],
    });
    await sameEpochEngine.start();
    expect(sameEpochEngine.store.get<MockRecord>("messages", "ephemeral-1")?.body).toBe("temp");
    await sameEpochEngine.stop();

    // Delete ephemeral-1 while stopped on the SAME epoch.
    server.commit({ collection: "messages", id: "ephemeral-1", op: "delete" });
    try {
      const restarted = await sameEpochEngine.start();
      expect(restarted.storeEpoch).toBe("store-v2-after-stop");
      expect(sameEpochEngine.store.get("messages", "ephemeral-1")).toBeUndefined();
      expect(sameEpochEngine.store.get<MockRecord>("messages", "fresh-ep")?.body).toBe("fresh");
    } finally {
      await sameEpochEngine.stop();
    }

    // 3b. Restarting an empty-mounted (`mounted: []`) engine against a new head clears stale pre-stop records.
    const emptyMounted = createSyncEngine({ client: liveClient, mounted: [] });
    await emptyMounted.start();
    server.commit({ collection: "messages", id: "live-before-stop", record: { id: "live-before-stop", conversationId: "c1", body: "temp" } });
    await emptyMounted.waitForSeq(server.seq);
    expect(emptyMounted.store.get<MockRecord>("messages", "live-before-stop")?.body).toBe("temp");
    await emptyMounted.stop();

    server.commit({ collection: "messages", id: "live-before-stop", op: "delete" });
    try {
      await emptyMounted.start();
      expect(emptyMounted.store.get("messages", "live-before-stop")).toBeUndefined();
      expect(emptyMounted.store.size).toBe(0);
    } finally {
      await emptyMounted.stop();
    }

    // 4. Generation-scoped hydration guard & waitForSeq isolation across rapid stop + restart.
    let releaseOldGet!: () => void;
    let oldGetStartedResolve!: () => void;
    const oldGetStarted = new Promise<void>((r) => { oldGetStartedResolve = r; });
    let genPhase = 1;
    const raceClient = createSpineClient({
      baseUrl: "http://localhost",
      fetch: async (url) => {
        const path = new URL(url).pathname;
        if (path === "/v1/spine/messages") {
          const seq = genPhase === 1 ? 1 : 5;
          return new Response(JSON.stringify({ items: [{ id: `gen-${genPhase}`, rev: seq, seq }], hasMore: false }), {
            status: 200,
            headers: { "content-type": "application/json", "Scout-Seq": String(seq), "Scout-Store": "ep-race" },
          });
        }
        if (path === "/v1/spine/messages/slow-old") {
          oldGetStartedResolve();
          // Intentionally ignore signal so we prove the post-await generation guard blocks mutation!
          await new Promise<void>((r) => { releaseOldGet = r; });
          return new Response(JSON.stringify({ record: { id: "slow-old", rev: 2, seq: 2, body: "zombie-from-gen1" } }), {
            status: 200,
            headers: { "content-type": "application/json", "Scout-Seq": "2", "Scout-Store": "ep-race" },
          });
        }
        if (path === "/v1/spine/changes/stream") {
          const sse = genPhase === 1
            ? 'id: ep-race:2\ndata: {"seq":2,"rev":2,"coll":"messages","id":"slow-old","op":"upsert","refOnly":true}\n\n'
            : 'id: ep-race:6\ndata: {"seq":6,"rev":6,"coll":"messages","id":"gen-2-live","op":"upsert","record":{"id":"gen-2-live","rev":6,"seq":6}}\n\n';
          return new Response(new ReadableStream({
            start(c) { c.enqueue(new TextEncoder().encode(sse)); },
          }), {
            status: 200,
            headers: { "content-type": "text/event-stream", "Scout-Seq": genPhase === 1 ? "2" : "6", "Scout-Store": "ep-race" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const raceEngine = createSyncEngine({ client: raceClient, mounted: [{ collection: "messages" }] });
    await raceEngine.start();
    await oldGetStarted;

    // Stop gen 1 without awaiting its stuck GET, switch to gen 2, restart, and register waitForSeq(6).
    const stopOld = raceEngine.stop();
    genPhase = 2;
    await raceEngine.start();
    const waitGen2 = raceEngine.waitForSeq(6);

    // Release gen 1's slow GET now while gen 2 is active and waiting!
    releaseOldGet();
    await stopOld;

    try {
      // Gen 2's waiter MUST resolve (not rejected by gen 1's finally), and gen 1's zombie MUST NOT mutate store.
      await waitGen2;
      expect(raceEngine.store.get("messages", "slow-old")).toBeUndefined();
      expect(raceEngine.store.get("messages", "gen-2-live")).toBeDefined();
    } finally {
      await raceEngine.stop();
    }

    // 5. Reentrant stop() invoked inside user-supplied getRev() callback blocks stale hydration mutation.
    let reentrantTriggered!: () => void;
    const reentrantDone = new Promise<void>((r) => { reentrantTriggered = r; });
    const reentrantClient = createSpineClient({
      baseUrl: "http://localhost",
      fetch: async (url) => {
        const path = new URL(url).pathname;
        if (path === "/v1/spine/messages") {
          return new Response(JSON.stringify({ items: [], hasMore: false }), {
            status: 200,
            headers: { "content-type": "application/json", "Scout-Seq": "1", "Scout-Store": "ep-re" },
          });
        }
        if (path === "/v1/spine/messages/re-1") {
          return new Response(JSON.stringify({ record: { id: "re-1", seq: 2, rev: 2, body: "must-not-write" } }), {
            status: 200,
            headers: { "content-type": "application/json", "Scout-Seq": "2", "Scout-Store": "ep-re" },
          });
        }
        return new Response(new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('id: ep-re:2\ndata: {"seq":2,"rev":2,"coll":"messages","id":"re-1","op":"upsert","refOnly":true}\n\n'));
          },
        }), {
          status: 200,
          headers: { "content-type": "text/event-stream", "Scout-Seq": "2", "Scout-Store": "ep-re" },
        });
      },
    });
    let reentrantEngine!: ReturnType<typeof createSyncEngine>;
    reentrantEngine = createSyncEngine({
      client: reentrantClient,
      mounted: [{
        collection: "messages",
        getRev: (item: unknown) => {
          void reentrantEngine.stop();
          reentrantTriggered();
          return (item as { rev?: number }).rev;
        },
      }],
    });
    await reentrantEngine.start();
    await reentrantDone;
    await reentrantEngine.stop();
    expect(reentrantEngine.store.get("messages", "re-1")).toBeUndefined();
  });

  test("B5: transient failure during 410 resync never escapes as an unhandled rejection and recovers automatically", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", onUnhandled);

    let listCalls = 0;
    let streamCalls = 0;
    const errors: Error[] = [];
    let recoveredResolve!: () => void;
    const recovered = new Promise<void>((r) => { recoveredResolve = r; });

    const client = createSpineClient({
      baseUrl: "http://localhost",
      fetch: async (url) => {
        const path = new URL(url).pathname;
        if (path === "/v1/spine/messages") {
          listCalls += 1;
          if (listCalls === 1) {
            return new Response(JSON.stringify({ items: [{ id: "m1", rev: 1, seq: 1, body: "init" }], hasMore: false }), {
              status: 200,
              headers: { "content-type": "application/json", "Scout-Seq": "1", "Scout-Store": "ep-1" },
            });
          }
          if (listCalls <= 3) {
            // Two transient 503 failures during 410 resync bootstrap.
            return new Response(JSON.stringify({ message: "restarting" }), { status: 503 });
          }
          return new Response(JSON.stringify({ items: [{ id: "m2", rev: 1, seq: 10, body: "recovered" }], hasMore: false }), {
            status: 200,
            headers: { "content-type": "application/json", "Scout-Seq": "10", "Scout-Store": "ep-1" },
          });
        }
        if (path === "/v1/spine/changes/stream") {
          streamCalls += 1;
          if (streamCalls === 1) {
            return new Response(JSON.stringify({ code: "cursor_expired", minSeq: 8 }), {
              status: 410,
              headers: { "content-type": "application/json", "Scout-Seq": "10", "Scout-Store": "ep-1" },
            });
          }
          return new Response(new ReadableStream({ start() {} }), {
            status: 200,
            headers: { "content-type": "text/event-stream", "Scout-Seq": "10", "Scout-Store": "ep-1" },
          });
        }
        return new Response("not found", { status: 404 });
      },
    });

    const engine = createSyncEngine({
      client,
      mounted: [{ collection: "messages" }],
      initialRetryMs: 2,
      maxRetryMs: 10,
      jitterRatio: 0,
      onError: (err) => { errors.push(err); },
      onSynced: (info) => { if (info.resync) recoveredResolve(); },
    });

    try {
      await engine.start();
      await recovered;
      expect(listCalls).toBe(4);
      expect(errors.length).toBe(2);
      expect(engine.store.get("messages", "m1")).toBeUndefined();
      expect(engine.store.get<{ body: string }>("messages", "m2")?.body).toBe("recovered");
      expect(unhandled).toHaveLength(0);
    } finally {
      await engine.stop();
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
