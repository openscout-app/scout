import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  MonotonicRecordStore,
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

  test("chaos soak over UDS: 50 random disconnects with upserts, updates, refOnly, and deletes converge 100% with server", async () => {
    const client = createSpineClient({ socketPath: server.socketPath });
    const engine = createSyncEngine({
      client,
      mounted: [{ collection: "messages", params: { filter: { conversationId: "chaos" }, limit: 500 } }],
      initialRetryMs: 1,
      maxRetryMs: 5,
      jitterRatio: 0,
    });

    try {
      await engine.start();
      let drops = 0;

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
          drops += 1;
          server.disconnectAllStreams(drops <= 2 ? "error" : "close");
          await new Promise((r) => setTimeout(r, 2));
        }
      }

      await engine.waitForSeq(80, 10_000);
      const clientSnapshot = engine.store.list<MockRecord>("messages").sort((a, b) => a.id.localeCompare(b.id));
      const serverSnapshot = server.snapshot("messages");
      expect(clientSnapshot).toEqual(serverSnapshot);
    } finally {
      await engine.stop();
    }
  });
});
