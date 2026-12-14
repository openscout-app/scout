import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CursorExpiredError,
  SpineTransportError,
  StoreEpochMismatchError,
  UnindexedFilterError,
  createIdempotencyKey,
  createSpineClient,
  createSyncEngine,
  withIdempotencyKey,
  type SpineChangeEvent,
  type SyncResyncEvent,
} from "../../../client/src/index.js";
import { openSpineKernel, type SpineKernel } from "./index.js";

type BunServer = ReturnType<typeof Bun.serve>;

type LiveSpineHarness = {
  dir: string;
  baseUrl: string;
  socketPath: string;
  kernel: SpineKernel;
  switchKernel: (next: SpineKernel) => void;
  closeAllActiveStreams: () => void;
  close: () => Promise<void>;
};

const activeHarnesses: LiveSpineHarness[] = [];

function startLiveSpineHarness(nodeId = "node_e2e_1"): LiveSpineHarness {
  const dir = mkdtempSync(join(tmpdir(), "scout-spine-e2e-"));
  const socketPath = join(dir, "spine.sock");
  let currentKernel = openSpineKernel({
    dbPath: join(dir, "spine-1.sqlite"),
    nodeId,
    heartbeatMs: 0,
  });

  const activeStreamControllers = new Set<AbortController>();

  const dispatch = async (req: Request): Promise<Response> => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname === "/v1/changes/stream") {
      const ac = new AbortController();
      const onCallerAbort = () => ac.abort();
      req.signal.addEventListener("abort", onCallerAbort, { once: true });
      activeStreamControllers.add(ac);
      const wrappedReq = new Request(req.url, {
        method: req.method,
        headers: req.headers,
        signal: ac.signal,
      });
      const res = await currentKernel.httpHandler(wrappedReq);
      if (res.status !== 200) {
        activeStreamControllers.delete(ac);
        req.signal.removeEventListener("abort", onCallerAbort);
      } else {
        ac.signal.addEventListener("abort", () => {
          activeStreamControllers.delete(ac);
          req.signal.removeEventListener("abort", onCallerAbort);
        }, { once: true });
      }
      return res;
    }
    return currentKernel.httpHandler(req);
  };

  const tcpServer: BunServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: dispatch,
  });

  const udsServer: BunServer = Bun.serve({
    unix: socketPath,
    fetch: dispatch,
  });

  const closeAllActiveStreams = () => {
    for (const ac of [...activeStreamControllers]) {
      ac.abort();
      activeStreamControllers.delete(ac);
    }
  };

  const harness: LiveSpineHarness = {
    dir,
    baseUrl: `http://127.0.0.1:${tcpServer.port}`,
    socketPath,
    get kernel() {
      return currentKernel;
    },
    switchKernel(next: SpineKernel) {
      const prev = currentKernel;
      currentKernel = next;
      closeAllActiveStreams();
      prev.close();
    },
    closeAllActiveStreams,
    async close() {
      closeAllActiveStreams();
      tcpServer.stop(true);
      udsServer.stop(true);
      currentKernel.close();
      try { rmSync(dir, { recursive: true, force: true }); } catch {}
    },
  };

  activeHarnesses.push(harness);
  return harness;
}

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    await activeHarnesses.pop()!.close();
  }
});

describe("Real @openscout/client <-> live Wave 1 spine/ end-to-end (HTTP + UDS)", () => {
  test("head, command (with idem replay & 409 conflict), keyset list, unindexed 400, point get, and changes parity over HTTP and UDS", async () => {
    const live = startLiveSpineHarness("node_e2e_wire");
    const httpClient = createSpineClient({ baseUrl: live.baseUrl });
    const udsClient = createSpineClient({ socketPath: live.socketPath });

    // 1. Initial head() parity across HTTP & UDS.
    const hHttp = await httpClient.head();
    const hUds = await udsClient.head();
    expect(hHttp.head.nodeId).toBe("node_e2e_wire");
    expect(hHttp.head.seq).toBe(0);
    expect(hHttp.head.schema).toBe(1);
    expect(hHttp.meta.store).toMatch(/^store_.+:1$/);
    expect(hUds.head).toEqual(hHttp.head);
    expect(hUds.meta).toEqual(hHttp.meta);

    // 2. POST /v1/commands over UDS -> read back over HTTP, including idem replay & 409 conflict.
    const convIdem = createIdempotencyKey();
    const convPayload = {
      id: "conv_e2e_1",
      kind: "channel",
      title: "E2E Room",
      visibility: "workspace",
      shareMode: "local",
      authorityNodeId: "node_e2e_wire",
      participantIds: ["op", "worker"],
    };

    const created = await udsClient.command<{ id: string; title: string }>({
      operation: "conversation.put",
      idem: convIdem,
      requesterId: "op",
      payload: convPayload,
    });
    expect(created.seq).toBe(1);
    expect(created.deduplicated).toBe(false);
    expect(created.record.id).toBe("conv_e2e_1");

    // Exact idem replay returns original seq with deduplicated=true and writes 0 extra rows.
    const replayed = await httpClient.command<{ id: string; title: string }>({
      operation: "conversation.put",
      idem: convIdem,
      requesterId: "op",
      payload: convPayload,
    });
    expect(replayed.seq).toBe(1);
    expect(replayed.deduplicated).toBe(true);
    expect((await httpClient.head()).head.seq).toBe(1);

    // Conflicting payload on same idem returns HTTP 409 idempotency_conflict (not StoreEpochMismatchError).
    let conflictErr: unknown;
    try {
      await httpClient.command({
        operation: "conversation.put",
        idem: convIdem,
        requesterId: "op",
        payload: { ...convPayload, title: "Conflicting Title" },
      });
    } catch (err) {
      conflictErr = err;
    }
    expect(conflictErr).toBeInstanceOf(SpineTransportError);
    expect(conflictErr).not.toBeInstanceOf(StoreEpochMismatchError);
    expect((conflictErr as SpineTransportError).status).toBe(409);
    expect((conflictErr as SpineTransportError).code).toBe("idempotency_conflict");

    // 3. Seed 15 messages via commands (alternating HTTP and UDS) and test keyset list() pagination.
    for (let i = 1; i <= 15; i += 1) {
      const target = i % 2 === 0 ? httpClient : udsClient;
      await target.command(withIdempotencyKey({
        operation: "message.post",
        payload: {
          id: `msg_${String(i).padStart(2, "0")}`,
          conversationId: "conv_e2e_1",
          actorId: "op",
          originNodeId: "node_e2e_wire",
          class: "agent",
          body: `message body ${i}`,
          visibility: "workspace",
          policy: "durable",
          createdAt: 1700000000000 + i * 1000,
        },
      }));
    }

    const seenIds: string[] = [];
    let before: string | undefined;
    let pages = 0;
    while (true) {
      const page = await udsClient.list<{ id: string; seq: number; body: string }>("messages", {
        filter: { conversationId: "conv_e2e_1" },
        before,
        limit: 4,
      });
      pages += 1;
      seenIds.push(...page.items.map((m) => m.id));
      expect(page.meta.seq).toBe(16);
      if (!page.hasMore) break;
      expect(page.nextBefore).toBeDefined();
      before = page.nextBefore;
    }
    expect(pages).toBe(4);
    expect(seenIds).toHaveLength(15);
    expect(new Set(seenIds).size).toBe(15);
    expect(seenIds[0]).toBe("msg_15");
    expect(seenIds[14]).toBe("msg_01");

    // Unindexed filter throws typed UnindexedFilterError (400).
    let unindexedErr: unknown;
    try {
      await httpClient.list("messages", { filter: { body: "message body 1" } });
    } catch (err) {
      unindexedErr = err;
    }
    expect(unindexedErr).toBeInstanceOf(UnindexedFilterError);
    expect((unindexedErr as UnindexedFilterError).status).toBe(400);
    expect((unindexedErr as UnindexedFilterError).filter).toBe("body");

    // 4. Point get() over both HTTP and UDS.
    const gotHttp = await httpClient.get<{ id: string; body: string }>("messages", "msg_07");
    const gotUds = await udsClient.get<{ id: string; body: string }>("messages", "msg_07");
    expect(gotHttp.record.body).toBe("message body 7");
    expect(gotUds.record).toEqual(gotHttp.record);

    // 5. changes() catch-up pagination with storeEpoch verification.
    const firstDelta = await httpClient.changes({ after: 0, limit: 6, storeEpoch: hHttp.head.storeEpoch });
    expect(firstDelta.changes).toHaveLength(6);
    expect(firstDelta.hasMore).toBe(true);
    expect(firstDelta.nextAfter).toBe(6);

    const restDelta = await udsClient.changes({
      after: firstDelta.nextAfter!,
      limit: 50,
      storeEpoch: hHttp.head.storeEpoch,
    });
    expect(restDelta.changes).toHaveLength(10);
    expect(restDelta.hasMore).toBe(false);
    expect(restDelta.nextAfter).toBe(16);
  });

  test("streamChanges live SSE with Last-Event-ID reconnect works over both HTTP and UDS", async () => {
    const live = startLiveSpineHarness("node_e2e_sse");

    for (const mode of ["http", "uds"] as const) {
      const client = mode === "http"
        ? createSpineClient({ baseUrl: live.baseUrl })
        : createSpineClient({ socketPath: live.socketPath });

      const startSeq = (await client.head()).head.seq;
      const storeEpoch = (await client.head()).head.storeEpoch;

      // Commit 2 records before connecting.
      for (let i = 1; i <= 2; i += 1) {
        await client.command(withIdempotencyKey({
          operation: "node.put",
          payload: {
            id: `n_${mode}_${i}`,
            meshId: "m1",
            name: `Node ${mode} ${i}`,
            advertiseScope: "local",
          },
        }));
      }

      const ac1 = new AbortController();
      const received1: SpineChangeEvent[] = [];
      const stream1 = client.streamChanges({
        after: startSeq,
        storeEpoch,
        signal: ac1.signal,
        reconnect: false,
      });

      const reader1 = (async () => {
        for await (const ev of stream1) {
          received1.push(ev);
          if (received1.length === 3) ac1.abort();
        }
      })();

      // Commit live record #3 while SSE stream is open.
      await Bun.sleep(15);
      await client.command(withIdempotencyKey({
        operation: "node.put",
        payload: {
          id: `n_${mode}_3`,
          meshId: "m1",
          name: `Node ${mode} 3`,
          advertiseScope: "local",
        },
      }));

      await reader1;
      expect(received1.map((e) => e.id)).toEqual([`n_${mode}_1`, `n_${mode}_2`, `n_${mode}_3`]);
      const resumeSeq = received1[2]!.seq;

      // Commit #4 and #5 while disconnected.
      for (let i = 4; i <= 5; i += 1) {
        await client.command(withIdempotencyKey({
          operation: "node.put",
          payload: {
            id: `n_${mode}_${i}`,
            meshId: "m1",
            name: `Node ${mode} ${i}`,
            advertiseScope: "local",
          },
        }));
      }

      // Reconnect with storeEpoch + after=resumeSeq (sends Last-Event-ID: <storeId>:<storeEpoch>:<seq>).
      const ac2 = new AbortController();
      const received2: SpineChangeEvent[] = [];
      for await (const ev of client.streamChanges({
        after: resumeSeq,
        storeEpoch,
        signal: ac2.signal,
        reconnect: false,
      })) {
        received2.push(ev);
        if (received2.length === 2) ac2.abort();
      }
      expect(received2.map((e) => e.id)).toEqual([`n_${mode}_4`, `n_${mode}_5`]);
      expect(received2.map((e) => e.seq)).toEqual([resumeSeq + 1, resumeSeq + 2]);
    }
  });

  test("createSyncEngine handles >64 KiB blob refOnly lazy hydration, deletes, 410 compacted cursor resync, and 409 epoch switch resync", async () => {
    const live = startLiveSpineHarness("node_e2e_sync");
    const client = createSpineClient({ socketPath: live.socketPath });

    // Seed conversation and initial messages.
    await client.command(withIdempotencyKey({
      operation: "conversation.put",
      payload: {
        id: "conv_sync",
        kind: "channel",
        title: "Sync Channel",
        visibility: "workspace",
        shareMode: "local",
        authorityNodeId: "node_e2e_sync",
      },
    }));
    await client.command(withIdempotencyKey({
      operation: "actor.put",
      payload: { id: "actor_1", kind: "agent", displayName: "Worker 1" },
    }));
    await client.command(withIdempotencyKey({
      operation: "message.post",
      payload: {
        id: "msg_seed",
        conversationId: "conv_sync",
        actorId: "actor_1",
        originNodeId: "node_e2e_sync",
        class: "agent",
        body: "seed message",
        visibility: "workspace",
        policy: "durable",
        createdAt: 1700000001000,
      },
    }));

    const resyncs: SyncResyncEvent[] = [];
    const seenChangeRefOnly: boolean[] = [];
    let resyncEpochResolved!: () => void;
    const resyncEpochDone = new Promise<void>((resolve) => { resyncEpochResolved = resolve; });
    let initialStoreEpoch = "";

    const engine = createSyncEngine({
      client,
      mounted: [
        { collection: "actors", params: { limit: 50 } },
        { collection: "messages", params: { filter: { conversationId: "conv_sync" }, limit: 50 } },
      ],
      initialRetryMs: 10,
      maxRetryMs: 40,
      jitterRatio: 0,
      onResync: (ev) => { resyncs.push(ev); },
      onChange: (ev) => { seenChangeRefOnly.push(ev.refOnly); },
      onSynced: (info) => {
        if (!initialStoreEpoch) initialStoreEpoch = info.storeEpoch;
        else if (info.resync && info.storeEpoch !== initialStoreEpoch) resyncEpochResolved();
      },
    });

    try {
      const baseline = await engine.start();
      expect(baseline.seq).toBe(3);
      expect(engine.store.get<{ body: string }>("messages", "msg_seed")?.body).toBe("seed message");
      expect(engine.store.get<{ displayName: string }>("actors", "actor_1")?.displayName).toBe("Worker 1");

      // 1. Commit a > 64 KiB message -> Spine offloads body to blob store & emits refOnly change -> SyncEngine lazily hydrates full body via GET ?hydrate=1!
      const hugeBody = "B".repeat(72 * 1024);
      const bigCommit = await client.command(withIdempotencyKey({
        operation: "message.post",
        payload: {
          id: "msg_huge",
          conversationId: "conv_sync",
          actorId: "actor_1",
          originNodeId: "node_e2e_sync",
          class: "agent",
          body: hugeBody,
          visibility: "workspace",
          policy: "durable",
          createdAt: 1700000002000,
        },
      }));
      expect(bigCommit.seq).toBe(4);

      // Also commit a live delete (op: "del") on actor_1.
      const delCommit = await client.command(withIdempotencyKey({
        operation: "actor.del",
        payload: { id: "actor_1" },
      }));
      expect(delCommit.seq).toBe(5);

      await engine.waitForSeq(5);

      // Confirm refOnly was observed on the wire AND the store lazily hydrated the full 72 KiB body!
      expect(seenChangeRefOnly).toContain(true);
      const hydrated = engine.store.get<{ id: string; body: string }>("messages", "msg_huge");
      expect(hydrated?.body).toBe(hugeBody);
      expect(hydrated?.body.length).toBe(72 * 1024);
      // Confirm live op:"del" removed actor_1 from the store.
      expect(engine.store.get("actors", "actor_1")).toBeUndefined();

      // Also verify direct client.get() without vs with hydrate flag.
      const compactGet = await client.get<{ body: string | null; bodyRef?: { refOnly: boolean; bytes: number } }>("messages", "msg_huge");
      expect(compactGet.record.body).toBeNull();
      expect(compactGet.record.bodyRef?.refOnly).toBe(true);
      const hydratedGet = await client.get<{ body: string }>("messages", "msg_huge", { hydrate: true });
      expect(hydratedGet.record.body).toBe(hugeBody);

      // 2. 410 compacted cursor resync:
      // Advance commits and compact the real SQLite log past engine's cursor (seq=5),
      // then close active streams so the next reconnect hits HTTP 410 cursor_compacted!
      await client.command(withIdempotencyKey({
        operation: "actor.put",
        payload: { id: "actor_2", kind: "agent", displayName: "Worker 2" },
      }));
      await client.command(withIdempotencyKey({
        operation: "message.post",
        payload: {
          id: "msg_post_compact",
          conversationId: "conv_sync",
          actorId: "actor_2",
          originNodeId: "node_e2e_sync",
          class: "agent",
          body: "after compaction",
          visibility: "workspace",
          policy: "durable",
          createdAt: 1700000003000,
        },
      }));
      // Wait for engine to receive seq=7? No — abort streams BEFORE compacting OR compact while disconnected!
      // Close streams first, then commit seq 8 & 9 and compact log to seq 8 so cursor <= 7 is compacted.
      live.closeAllActiveStreams();
      live.kernel.writer.commit({
        op: "actor.put",
        idem: "compact_a3",
        record: { id: "actor_3", kind: "agent", displayName: "Worker 3" },
      });
      const latestBeforeCompact = live.kernel.writer.commit({
        op: "message.post",
        idem: "compact_m9",
        record: {
          id: "msg_compacted_head",
          conversationId: "conv_sync",
          actorId: "actor_3",
          originNodeId: "node_e2e_sync",
          class: "agent",
          body: "head after compact",
          visibility: "workspace",
          policy: "durable",
          createdAt: 1700000004000,
        },
      });
      live.kernel.writer.compactLog(latestBeforeCompact.seq);

      // Verify direct changes() call returns typed CursorExpiredError (410).
      await expect(
        client.changes({ after: 1, storeEpoch: initialStoreEpoch }),
      ).rejects.toBeInstanceOf(CursorExpiredError);

      await engine.waitForSeq(latestBeforeCompact.seq);
      expect(resyncs.some((r) => r.reason === "cursor_expired" && r.error instanceof CursorExpiredError)).toBe(true);
      expect(engine.store.get<{ displayName: string }>("actors", "actor_3")?.displayName).toBe("Worker 3");
      expect(engine.store.get<{ body: string }>("messages", "msg_compacted_head")?.body).toBe("head after compact");

      // 3. 409 store epoch switch resync:
      // Swap backing spine.sqlite to a fresh kernel (new storeId/storeEpoch) with fresh records.
      const nextKernel = openSpineKernel({
        dbPath: join(live.dir, "spine-2.sqlite"),
        nodeId: "node_e2e_sync",
        heartbeatMs: 0,
      });
      nextKernel.writer.commit({
        op: "conversation.put",
        idem: "v2_conv",
        record: {
          id: "conv_sync",
          kind: "channel",
          title: "Sync Channel V2",
          visibility: "workspace",
          shareMode: "local",
          authorityNodeId: "node_e2e_sync",
        },
      });
      nextKernel.writer.commit({
        op: "actor.put",
        idem: "v2_actor",
        record: { id: "actor_v2", kind: "agent", displayName: "Fresh Epoch Worker" },
      });
      nextKernel.writer.commit({
        op: "message.post",
        idem: "v2_msg",
        record: {
          id: "msg_v2",
          conversationId: "conv_sync",
          actorId: "actor_v2",
          originNodeId: "node_e2e_sync",
          class: "agent",
          body: "from new store epoch",
          visibility: "workspace",
          policy: "durable",
          createdAt: 1700000005000,
        },
      });

      live.switchKernel(nextKernel);

      // Direct changes() with stale storeEpoch throws typed StoreEpochMismatchError (409).
      await expect(
        client.changes({ after: 0, storeEpoch: initialStoreEpoch }),
      ).rejects.toBeInstanceOf(StoreEpochMismatchError);

      await resyncEpochDone;

      expect(resyncs.some((r) => r.reason === "store_epoch_mismatch" && r.error instanceof StoreEpochMismatchError)).toBe(true);
      // Old epoch records are gone; new epoch records are present!
      expect(engine.store.get("actors", "actor_3")).toBeUndefined();
      expect(engine.store.get("messages", "msg_seed")).toBeUndefined();
      expect(engine.store.get<{ displayName: string }>("actors", "actor_v2")?.displayName).toBe("Fresh Epoch Worker");
      expect(engine.store.get<{ body: string }>("messages", "msg_v2")?.body).toBe("from new store epoch");

      // Commit a live message on the new epoch to prove live tailing resumed seamlessly!
      const liveV2 = await client.command(withIdempotencyKey({
        operation: "message.post",
        payload: {
          id: "msg_v2_live",
          conversationId: "conv_sync",
          actorId: "actor_v2",
          originNodeId: "node_e2e_sync",
          class: "agent",
          body: "live on epoch 2",
          visibility: "workspace",
          policy: "durable",
          createdAt: 1700000006000,
        },
      }));
      await engine.waitForSeq(liveV2.seq);
      expect(engine.store.get<{ body: string }>("messages", "msg_v2_live")?.body).toBe("live on epoch 2");
    } finally {
      await engine.stop();
    }
  });
});
