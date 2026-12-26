import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { compactControlPlaneSqlite } from "../state-storage-budget.js";
import { openRuntimeSqliteDatabase } from "../sqlite-adapter.js";
import { createSpineDaemonBridge, type SpineDaemonBridge } from "./daemon-bridge.js";
import {
  auditExplainPlan,
  decodeSpineReceiptResult,
  encodeSpineReceiptResult,
  openSpineKernel,
  SPINE_PRUNE_RECEIPTS_SQL,
  SPINE_RECEIPT_PATCH_KEY,
  SPINE_RECEIPT_PRUNE_MAX_BATCH,
  SPINE_RECEIPT_RETENTION_DEFAULT_MS,
  SPINE_SHADOW_WATERMARK_OP,
  SPINE_SHADOW_WATERMARK_REQUESTER,
  SpineError,
  type SpineCommand,
  type SpineKernel,
} from "./index.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const tempDirs: string[] = [];
const openKernels: SpineKernel[] = [];
const openBridges: SpineDaemonBridge[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "scout-spine-receipt-test-"));
  tempDirs.push(dir);
  return dir;
}

function createKernel(): SpineKernel {
  const kernel = openSpineKernel({
    dbPath: join(tempDir(), "spine.sqlite"),
    nodeId: "node_receipt_test",
    synchronous: "NORMAL",
    readerPoolSize: 1,
  });
  openKernels.push(kernel);
  return kernel;
}

function conversationPut(id: string, title = "Receipt", ts?: number): SpineCommand {
  return {
    op: "conversation.put",
    idem: `idem_${id}`,
    ...(ts !== undefined ? { ts } : {}),
    record: { id, kind: "direct", title, visibility: "private", shareMode: "local", authorityNodeId: "node_1" },
  } as SpineCommand;
}

function receiptCount(kernel: SpineKernel): number {
  return kernel.writer.db.query<{ n: number }>("SELECT COUNT(*) AS n FROM request_receipt").get()!.n;
}

function backdateReceipts(kernel: SpineKernel, createdAt: number, where = "1 = 1"): void {
  kernel.writer.db.query(`UPDATE request_receipt SET created_at = ?1 WHERE ${where}`).run(createdAt);
}

function insertWatermark(kernel: SpineKernel, prefix: string, seq: number, createdAt: number): void {
  kernel.writer.db.query(
    "INSERT INTO request_receipt (requester_id, operation, request_id, payload_hash, seq, coll, record_id, rev, result_json, created_at) VALUES (?1, ?2, ?3, '', ?4, 'shadow_watermark', ?3, 1, NULL, ?5)",
  ).run(SPINE_SHADOW_WATERMARK_REQUESTER, SPINE_SHADOW_WATERMARK_OP, prefix, seq, createdAt);
}

afterEach(() => {
  while (openBridges.length > 0) {
    try { openBridges.pop()!.close(); } catch {}
  }
  while (openKernels.length > 0) {
    try { openKernels.pop()!.close(); } catch {}
  }
  while (tempDirs.length > 0) {
    try { rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch {}
  }
});

describe("request_receipt retention", () => {
  test("receipts are dated by write time, so a command with an old ts stays replayable", () => {
    const kernel = createKernel();
    // Shadow replay and migration pass the original event time as ts (years ago here).
    const first = kernel.writer.commit(conversationPut("conv_old_ts", "Old", 1_000));
    expect(first.replayed).toBe(false);

    const pruned = kernel.writer.pruneExpiredReceipts();
    expect(pruned.deleted).toBe(0);
    expect(receiptCount(kernel)).toBe(1);

    const replay = kernel.writer.commit(conversationPut("conv_old_ts", "Old", 1_000));
    expect(replay.replayed).toBe(true);
    expect(replay.seq).toBe(first.seq);
    expect(replay.rev).toBe(first.rev);
    expect(replay.record).toEqual(first.record);
  });

  test("compact echoes replay the original after an update and never accept a changed payload", () => {
    const { writer } = createKernel();
    const cmd = { op: "actor.put", idem: "first", record: { id: "a", kind: "agent", displayName: "A".repeat(5000) } } as const;
    const first = writer.commit(cmd);
    expect(writer.db.query("SELECT result_json FROM request_receipt").get()).toEqual({ result_json: null });
    const changed = { ...cmd, record: { ...cmd.record, displayName: "B" } };
    writer.commit({ ...changed, idem: "second" });
    expect(writer.commit(cmd)).toEqual({ ...first, replayed: true });
    expect(() => writer.commit(changed)).toThrow(expect.objectContaining({ code: "idempotency_conflict" }));
    expect(SPINE_RECEIPT_RETENTION_DEFAULT_MS).toBe(DAY_MS);
  });

  test("incremental maintenance returns bounded batches of receipt pages to disk", () => {
    const { writer } = createKernel();
    const db = writer.db;
    expect(db.query("PRAGMA auto_vacuum").get()).toEqual({ auto_vacuum: 2 });
    for (let i = 0; i < 100; i++) {
      writer.commit({ ...conversationPut("same", "x".repeat(32_000)), idem: String(i) });
    }
    // Receipts now keep only a patch; give these whole 32 KB results so
    // pruning frees enough pages to reclaim.
    db.query("UPDATE request_receipt SET result_json = ?1").run(JSON.stringify({ title: "x".repeat(32_000) }));
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const before = statSync(writer.dbPath).size;
    expect(writer.pruneExpiredReceipts({ now: Date.now() + 2 * DAY_MS }).deleted).toBe(100);
    const free = () => db.query<{ freelist_count: number }>("PRAGMA freelist_count").get()!.freelist_count;
    const initial = free();
    expect(initial).toBeGreaterThan(512);
    const lock = openRuntimeSqliteDatabase(writer.dbPath, { create: false });
    const timeout = db.query("PRAGMA busy_timeout").get();
    try {
      lock.exec("BEGIN IMMEDIATE");
      expect(writer.reclaimFreePages()).toBe(0);
      expect(db.query("PRAGMA busy_timeout").get()).toEqual(timeout);
    } finally {
      lock.close?.();
    }
    expect(writer.reclaimFreePages()).toBe(64);
    expect(initial - free()).toBe(64);
    for (let i = 64; i < initial; i += 64) expect(writer.reclaimFreePages()).toBeGreaterThan(0);
    expect(free()).toBe(0);
    db.exec("PRAGMA wal_checkpoint(PASSIVE)");
    expect(statSync(writer.dbPath).size).toBeLessThan(before);
  });

  test("offline compact upgrades a legacy standalone Spine only with disk headroom", async () => {
    const root = tempDir();
    const path = join(root, "spine.sqlite");
    const legacy = openRuntimeSqliteDatabase(path, { create: true });
    legacy.exec("PRAGMA auto_vacuum=NONE; CREATE TABLE store_meta(singleton INTEGER PRIMARY KEY, schema_version INTEGER); INSERT INTO store_meta VALUES(1,2);");
    legacy.close?.();
    const dbPath = join(root, "control-plane.sqlite");
    expect((await compactControlPlaneSqlite({ dbPath, dryRun: true })).spine).toMatchObject({ autoVacuumBefore: 0, vacuumed: false });
    expect((await compactControlPlaneSqlite({ dbPath, freeDiskBytes: 1 })).spine?.blockedReason).toContain("free disk");
    expect((await compactControlPlaneSqlite({ dbPath })).spine).toMatchObject({ autoVacuumBefore: 0, autoVacuumAfter: 2, vacuumed: true });
  });

  test("a future event time does not extend receipt retention", () => {
    const kernel = createKernel();
    kernel.writer.commit(conversationPut("conv_future", "Future", Date.now() + 30 * DAY_MS));
    expect(kernel.writer.pruneExpiredReceipts({ now: Date.now() + SPINE_RECEIPT_RETENTION_DEFAULT_MS + 1 }).deleted).toBe(1);
  });

  test("an expired retry of an immutable message reports the lost receipt before checking immutability", () => {
    const kernel = createKernel();
    kernel.writer.commit(conversationPut("conv_msg"));
    const message: SpineCommand = {
      op: "message.post", idem: "idem_msg",
      record: { id: "msg", conversationId: "conv_msg", actorId: "actor", originNodeId: "node_1",
        class: "agent", body: "hello", visibility: "private", policy: "best_effort", createdAt: 100 },
    };
    kernel.writer.commit(message);
    backdateReceipts(kernel, 0);
    kernel.writer.pruneExpiredReceipts();
    const head = kernel.reader.head();
    expect(() => kernel.writer.commit(message)).toThrow(expect.objectContaining({ code: "idempotency_expired", status: 409 }));
    expect(() => kernel.writer.commit({ ...message, idem: "new" })).toThrow(expect.objectContaining({ code: "immutable_record" }));
    expect(kernel.reader.head()).toEqual(head);
  });

  test("every receipt inside the window survives pruning and keeps deduplicating", () => {
    const kernel = createKernel();
    const now = Date.now();
    const firsts = [];
    for (let i = 0; i < 40; i += 1) {
      firsts.push(kernel.writer.commit(conversationPut(`conv_recent_${i}`)));
    }
    // Spread receipts across the window, the oldest one millisecond inside it.
    for (let i = 0; i < 40; i += 1) {
      const age = i === 0 ? SPINE_RECEIPT_RETENTION_DEFAULT_MS - 1 : Math.floor((i / 40) * SPINE_RECEIPT_RETENTION_DEFAULT_MS);
      backdateReceipts(kernel, now - age, `request_id = 'idem_conv_recent_${i}'`);
    }

    const pruned = kernel.writer.pruneExpiredReceipts({ now, limit: SPINE_RECEIPT_PRUNE_MAX_BATCH });
    expect(pruned.deleted).toBe(0);
    expect(pruned.hasMore).toBe(false);
    expect(receiptCount(kernel)).toBe(40);

    const headBefore = kernel.reader.head().seq;
    for (let i = 0; i < 40; i += 1) {
      const replay = kernel.writer.commit(conversationPut(`conv_recent_${i}`));
      expect(replay.replayed).toBe(true);
      expect(replay.seq).toBe(firsts[i]!.seq);
    }
    // Replays wrote nothing.
    expect(kernel.reader.head().seq).toBe(headBefore);

    // A changed payload under a retained key is still a conflict, not a new write.
    expect(() => kernel.writer.commit(conversationPut("conv_recent_0", "Changed"))).toThrow(SpineError);
  });

  test("the cutoff is exclusive: a receipt exactly at the boundary is kept", () => {
    const kernel = createKernel();
    const now = 10 * DAY_MS;
    const retentionMs = DAY_MS;
    kernel.writer.commit(conversationPut("conv_at_cutoff"));
    kernel.writer.commit(conversationPut("conv_past_cutoff"));
    backdateReceipts(kernel, now - retentionMs, "request_id = 'idem_conv_at_cutoff'");
    backdateReceipts(kernel, now - retentionMs - 1, "request_id = 'idem_conv_past_cutoff'");

    const pruned = kernel.writer.pruneExpiredReceipts({ now, retentionMs });
    expect(pruned).toEqual({ deleted: 1, cutoff: now - retentionMs, hasMore: false });
    expect(kernel.reader.hasReceipt("conversation.put", "idem_conv_at_cutoff")).toBe(true);
    expect(kernel.reader.hasReceipt("conversation.put", "idem_conv_past_cutoff")).toBe(false);
  });

  test("expired receipts go in bounded batches, oldest first, and writes proceed between batches", () => {
    const kernel = createKernel();
    const now = Date.now();
    for (let i = 0; i < 25; i += 1) {
      kernel.writer.commit(conversationPut(`conv_expired_${i}`));
      // Oldest first: conv_expired_0 is the oldest.
      backdateReceipts(kernel, now - 30 * DAY_MS + i, `request_id = 'idem_conv_expired_${i}'`);
    }
    kernel.writer.commit(conversationPut("conv_fresh"));

    const first = kernel.writer.pruneExpiredReceipts({ now, limit: 10 });
    expect(first.deleted).toBe(10);
    expect(first.hasMore).toBe(true);
    expect(kernel.reader.hasReceipt("conversation.put", "idem_conv_expired_0")).toBe(false);
    expect(kernel.reader.hasReceipt("conversation.put", "idem_conv_expired_10")).toBe(true);

    // The writer is free between batches.
    const mid = kernel.writer.commit(conversationPut("conv_between_batches"));
    expect(mid.replayed).toBe(false);

    const second = kernel.writer.pruneExpiredReceipts({ now, limit: 10 });
    expect(second.deleted).toBe(10);
    expect(second.hasMore).toBe(true);
    const third = kernel.writer.pruneExpiredReceipts({ now, limit: 10 });
    expect(third.deleted).toBe(5);
    expect(third.hasMore).toBe(false);
    const fourth = kernel.writer.pruneExpiredReceipts({ now, limit: 10 });
    expect(fourth.deleted).toBe(0);

    expect(receiptCount(kernel)).toBe(2);
    expect(kernel.writer.commit(conversationPut("conv_fresh")).replayed).toBe(true);
    expect(kernel.writer.commit(conversationPut("conv_between_batches")).replayed).toBe(true);
  });

  test("pruning never touches domain records or the log", () => {
    const kernel = createKernel();
    const now = Date.now();
    kernel.writer.commit(conversationPut("conv_domain"));
    const logBefore = kernel.writer.db.query<{ n: number }>("SELECT COUNT(*) AS n FROM log").get()!.n;
    const headBefore = kernel.reader.head();
    backdateReceipts(kernel, now - 30 * DAY_MS);

    expect(kernel.writer.pruneExpiredReceipts({ now }).deleted).toBe(1);
    expect(kernel.reader.get("conversation", "conv_domain").record).not.toBeNull();
    expect(kernel.writer.db.query<{ n: number }>("SELECT COUNT(*) AS n FROM log").get()!.n).toBe(logBefore);
    expect(kernel.reader.head()).toEqual(headBefore);
  });

  test("shadow watermarks are durable replay state and are never pruned", () => {
    const kernel = createKernel();
    const now = Date.now();
    insertWatermark(kernel, "shadow:receipt-test", 42, 0);
    kernel.writer.commit(conversationPut("conv_with_watermark"));
    backdateReceipts(kernel, 0);

    const pruned = kernel.writer.pruneExpiredReceipts({ now, limit: SPINE_RECEIPT_PRUNE_MAX_BATCH });
    expect(pruned.deleted).toBe(1);
    expect(kernel.reader.getShadowWatermark("shadow:receipt-test")).toBe(42);
    expect(receiptCount(kernel)).toBe(1);
  });

  test("a key retried after its receipt expired is refused with 409, never applied twice", () => {
    const kernel = createKernel();
    const now = Date.now();
    kernel.writer.commit(conversationPut("conv_ttl"));
    backdateReceipts(kernel, now - 30 * DAY_MS);
    expect(kernel.writer.pruneExpiredReceipts({ now }).deleted).toBe(1);
    const headBefore = kernel.reader.head().seq;

    let caught: unknown = null;
    try {
      kernel.writer.commit(conversationPut("conv_ttl"));
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(SpineError);
    expect((caught as SpineError).status).toBe(409);
    expect((caught as SpineError).code).toBe("idempotency_expired");
    // The rejected retry rolled back: nothing was appended.
    expect(kernel.reader.head().seq).toBe(headBefore);
    expect(receiptCount(kernel)).toBe(0);
    // A new key for the same record still writes normally.
    expect(kernel.writer.commit({ ...conversationPut("conv_ttl"), idem: "idem_conv_ttl_2" } as SpineCommand).replayed).toBe(false);
  });

  test("rejects bad arguments and clamps the batch size", () => {
    const kernel = createKernel();
    expect(() => kernel.writer.pruneExpiredReceipts({ retentionMs: 0 })).toThrow(SpineError);
    expect(() => kernel.writer.pruneExpiredReceipts({ retentionMs: -1 })).toThrow(SpineError);
    expect(() => kernel.writer.pruneExpiredReceipts({ retentionMs: Number.NaN })).toThrow(SpineError);
    expect(() => kernel.writer.pruneExpiredReceipts({ now: Number.POSITIVE_INFINITY })).toThrow(SpineError);
    expect(() => kernel.writer.pruneExpiredReceipts({ limit: Number.NaN })).toThrow(SpineError);

    const now = Date.now();
    for (let i = 0; i < 3; i += 1) kernel.writer.commit(conversationPut(`conv_clamp_${i}`));
    backdateReceipts(kernel, now - 30 * DAY_MS);
    // limit 0 and negative limits clamp to 1.
    expect(kernel.writer.pruneExpiredReceipts({ now, limit: 0 })).toMatchObject({ deleted: 1, hasMore: true });
    expect(kernel.writer.pruneExpiredReceipts({ now, limit: -5 })).toMatchObject({ deleted: 1, hasMore: true });
    expect(kernel.writer.pruneExpiredReceipts({ now, limit: 10_000_000 })).toMatchObject({ deleted: 1, hasMore: false });

    kernel.writer.close();
    expect(() => kernel.writer.pruneExpiredReceipts()).toThrow("SpineWriter is closed.");
  });

  test("the prune query is an index range scan, not a table scan", () => {
    const kernel = createKernel();
    const plan = kernel.reader.explainQueryPlan(SPINE_PRUNE_RECEIPTS_SQL, [1_000, SPINE_SHADOW_WATERMARK_OP, 1_000]);
    const audit = auditExplainPlan(plan);
    expect(audit.passed).toBe(true);
    expect(audit.details.some((d) => /idx_request_receipt_created/.test(d))).toBe(true);
  });

  test("reclaimSpace reports a pinned WAL rather than claiming a completed rewrite", () => {
    const kernel = createKernel();
    const writer = kernel.writer;
    writer.db.exec("PRAGMA busy_timeout = 1");
    // Current patch receipts omit the title. Seed a legacy whole-record
    // receipt so pruning reliably frees pages regardless of schema size.
    const first = writer.commit(conversationPut("conv_pinned", "x".repeat(32_000)));
    writer.db.query("UPDATE request_receipt SET result_json = ?1 WHERE request_id = 'idem_conv_pinned'")
      .run(JSON.stringify(first.record));
    const reader = openRuntimeSqliteDatabase(writer.dbPath, { readonly: true });
    try {
      reader.exec("BEGIN");
      reader.query("SELECT COUNT(*) FROM request_receipt").get();
      backdateReceipts(kernel, 0);
      writer.pruneExpiredReceipts();
      expect(() => writer.reclaimSpace()).toThrow(/checkpoint.*busy/i);
    } finally {
      reader.close?.();
    }
    expect(writer.reclaimSpace().bytesReclaimed).toBeGreaterThan(0);
  });

  test("reclaimSpace returns pruned pages to the filesystem", () => {
    const kernel = createKernel();
    const now = Date.now();
    const bigTitle = "x".repeat(4_000);
    for (let i = 0; i < 300; i += 1) {
      kernel.writer.commit(conversationPut(`conv_big_${i}`, bigTitle));
    }
    // Drop the domain copies too so only the receipt pages decide the file size.
    kernel.writer.db.exec("DELETE FROM conversation;");
    backdateReceipts(kernel, now - 30 * DAY_MS);
    let deleted = 0;
    for (;;) {
      const batch = kernel.writer.pruneExpiredReceipts({ now, limit: 100 });
      deleted += batch.deleted;
      if (!batch.hasMore) break;
    }
    expect(deleted).toBe(300);

    const result = kernel.writer.reclaimSpace();
    expect(result.freePagesBefore).toBeGreaterThan(0);
    expect(result.pagesAfter).toBeLessThan(result.pagesBefore);
    expect(result.bytesReclaimed).toBeGreaterThan(300 * 4_000);
    // The store is still usable afterwards.
    expect(kernel.writer.commit(conversationPut("conv_after_vacuum")).replayed).toBe(false);
  });
});

describe("daemon bridge receipt pruning", () => {
  async function createBridge(options: Partial<Parameters<typeof createSpineDaemonBridge>[0]> = {}) {
    const bridge = await createSpineDaemonBridge({
      controlHome: tempDir(),
      nodeId: "node_receipt_bridge",
      endpointGcIntervalMs: 0,
      ...options,
    });
    openBridges.push(bridge);
    return bridge;
  }

  test("drains in bounded batches per run and reports status", async () => {
    const bridge = await createBridge({
      receiptPruneIntervalMs: 60 * 60_000,
      receiptPruneStartupDelayMs: 60 * 60_000,
      receiptPruneBatchSize: 5,
      receiptPruneMaxBatchesPerRun: 3,
    });
    const kernel = bridge.kernel;
    const now = Date.now();
    for (let i = 0; i < 20; i += 1) kernel.writer.commit(conversationPut(`conv_bridge_${i}`));
    backdateReceipts(kernel, now - 30 * DAY_MS);
    kernel.writer.commit(conversationPut("conv_bridge_fresh"));

    const first = await bridge.runReceiptPrune(now);
    expect(first).toEqual({ deleted: 15, batches: 3, hasMore: true });
    const second = await bridge.runReceiptPrune(now);
    expect(second).toEqual({ deleted: 5, batches: 2, hasMore: false });
    expect(receiptCount(kernel)).toBe(1);
    expect(kernel.writer.commit(conversationPut("conv_bridge_fresh")).replayed).toBe(true);

    const status = bridge.status().receiptPrune;
    expect(status).toMatchObject({
      enabled: true,
      retentionMs: SPINE_RECEIPT_RETENTION_DEFAULT_MS,
      batchSize: 5,
      maxBatchesPerRun: 3,
      runs: 2,
      deletedTotal: 20,
      lastDeleted: 5,
      lastError: null,
    });
  });

  test("lets other work run between batches and shares one run between callers", async () => {
    const bridge = await createBridge({
      receiptPruneIntervalMs: 0,
      receiptPruneBatchSize: 2,
      receiptPruneMaxBatchesPerRun: 10,
    });
    const kernel = bridge.kernel;
    const now = Date.now();
    for (let i = 0; i < 10; i += 1) kernel.writer.commit(conversationPut(`conv_yield_${i}`));
    backdateReceipts(kernel, now - 30 * DAY_MS);

    let interleaved: boolean | null = null;
    setImmediate(() => {
      // Runs after the first batch and before the drain finishes.
      interleaved = kernel.writer.commit(conversationPut("conv_interleaved")).replayed === false
        && receiptCount(kernel) > 1;
    });
    const run = bridge.runReceiptPrune(now);
    const shared = bridge.runReceiptPrune(now);
    expect(shared).toBe(run);
    // Five full batches, then one empty batch that confirms the backlog is gone.
    expect(await run).toEqual({ deleted: 10, batches: 6, hasMore: false });
    expect(interleaved).toBe(true);
    expect(kernel.reader.hasReceipt("conversation.put", "idem_conv_interleaved")).toBe(true);
  });

  test("retention 0 keeps receipts forever and the env sets the window", async () => {
    const keepForever = await createBridge({ receiptRetentionMs: 0 });
    expect(keepForever.status().receiptPrune.enabled).toBe(false);
    keepForever.kernel.writer.commit(conversationPut("conv_forever"));
    backdateReceipts(keepForever.kernel, 0);
    expect(await keepForever.runReceiptPrune()).toEqual({ deleted: 0, batches: 0, hasMore: false });
    expect(receiptCount(keepForever.kernel)).toBe(1);

    const fromEnv = await createBridge({
      env: { OPENSCOUT_SPINE_RECEIPT_RETENTION_MS: String(3 * DAY_MS), OPENSCOUT_SPINE_RECEIPT_PRUNE_INTERVAL_MS: "0" },
    });
    expect(fromEnv.status().receiptPrune).toMatchObject({ enabled: false, retentionMs: 3 * DAY_MS, intervalMs: 0 });
    const now = Date.now();
    fromEnv.kernel.writer.commit(conversationPut("conv_env_old"));
    fromEnv.kernel.writer.commit(conversationPut("conv_env_new"));
    backdateReceipts(fromEnv.kernel, now - 4 * DAY_MS, "request_id = 'idem_conv_env_old'");
    backdateReceipts(fromEnv.kernel, now - 2 * DAY_MS, "request_id = 'idem_conv_env_new'");
    expect((await fromEnv.runReceiptPrune(now)).deleted).toBe(1);
    expect(fromEnv.kernel.reader.hasReceipt("conversation.put", "idem_conv_env_new")).toBe(true);
  });

  test("the startup run prunes a backlog without being asked", async () => {
    const dir = tempDir();
    const seed = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node_receipt_bridge", readerPoolSize: 1 });
    for (let i = 0; i < 4; i += 1) seed.writer.commit(conversationPut(`conv_backlog_${i}`));
    backdateReceipts(seed, Date.now() - 30 * DAY_MS);
    seed.close();

    const bridge = await createBridge({
      controlHome: dir,
      receiptPruneIntervalMs: 60 * 60_000,
      receiptPruneStartupDelayMs: 0,
    });
    for (let i = 0; i < 50 && bridge.status().receiptPrune.runs === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(bridge.status().receiptPrune.runs).toBeGreaterThanOrEqual(1);
    expect(receiptCount(bridge.kernel)).toBe(0);
  });
});

describe("request_receipt result patches", () => {
  const metadata = { notes: "x".repeat(4_000), terminalReport: { status: "pending" } };
  const flightPut = (idem: string, state = "running"): SpineCommand => ({
    op: "flight.put", idem,
    record: { id: "flt_patch", invocationId: "inv_patch", requesterId: "actor", targetActorId: "agent", state, updatedAt: 100, metadata },
  } as SpineCommand);
  const resultJson = (writer: SpineKernel["writer"], idem: string) => writer.db
    .query<{ result_json: string | null }, [string]>("SELECT result_json FROM request_receipt WHERE request_id = ?1")
    .get(idem)!.result_json;

  test("a flight receipt stores only the generation the writer assigned, and replays the original", () => {
    const { writer } = createKernel();
    const first = writer.commit(flightPut("flt_first"));
    expect(first.record).toMatchObject({ generation: 1, metadata });
    expect(resultJson(writer, "flt_first")).toBe(`{"${SPINE_RECEIPT_PATCH_KEY}":{"generation":1}}`);

    // A later update does not change what the first key replays.
    writer.commit(flightPut("flt_second", "completed"));
    expect(writer.commit(flightPut("flt_first"))).toEqual({ ...first, replayed: true });
    expect(() => writer.commit({ ...flightPut("flt_first"), record: { ...(flightPut("x") as { record: object }).record, state: "failed" } } as SpineCommand))
      .toThrow(expect.objectContaining({ code: "idempotency_conflict" }));
  });

  test("a message receipt leaves the body out, and a conversation receipt keeps only the head fields", () => {
    const { writer } = createKernel();
    const conversation = writer.commit(conversationPut("conv_patch"));
    expect(JSON.parse(resultJson(writer, "idem_conv_patch")!)).toEqual({
      [SPINE_RECEIPT_PATCH_KEY]: { lastSeq: 0, lastMessageId: null, lastMessageAt: 0, messageCount: 0, previewText: null },
    });
    const message: SpineCommand = {
      op: "message.post", idem: "msg_patch",
      record: { id: "msg_patch", conversationId: "conv_patch", actorId: "actor", originNodeId: "node_1",
        class: "agent", body: "b".repeat(5_000), visibility: "private", policy: "best_effort", createdAt: 100 },
    };
    const posted = writer.commit(message);
    const stored = resultJson(writer, "msg_patch")!;
    expect(stored.length).toBeLessThan(100);
    expect(stored).not.toContain("bbbb");
    expect(writer.commit(message)).toEqual({ ...posted, replayed: true });
    expect(writer.commit(conversationPut("conv_patch"))).toEqual({ ...conversation, replayed: true });
  });

  test("receipt storage stays small per row under steady flight churn", () => {
    const { writer } = createKernel();
    for (let n = 0; n < 200; n += 1) writer.commit(flightPut(`churn_${n}`, n % 2 ? "running" : "waiting"));
    const { rows, bytes } = writer.db
      .query<{ rows: number; bytes: number }, []>("SELECT COUNT(*) AS rows, SUM(length(result_json)) AS bytes FROM request_receipt")
      .get()!;
    expect(rows).toBe(200);
    // Whole snapshots would be over 4 KB a row.
    expect(bytes / rows).toBeLessThan(40);
  });

  test("a whole-record receipt written before patches still replays", () => {
    const { writer } = createKernel();
    const first = writer.commit(flightPut("flt_legacy"));
    writer.db.query("UPDATE request_receipt SET result_json = ?1 WHERE request_id = 'flt_legacy'").run(JSON.stringify(first.record));
    expect(writer.commit(flightPut("flt_legacy"))).toEqual({ ...first, replayed: true });
  });

  test("the writer's own record, an equal copy, a dropped field and a record-less command each encode safely", () => {
    const cmd = flightPut("enc") as Extract<SpineCommand, { op: "flight.put" }>;
    expect(encodeSpineReceiptResult(cmd, cmd.record)).toBeNull();
    expect(encodeSpineReceiptResult(cmd, JSON.parse(JSON.stringify(cmd.record)))).toBeNull();
    expect(encodeSpineReceiptResult(cmd, null)).toBeNull();
    const { metadata: _dropped, ...withoutMetadata } = cmd.record;
    const whole = encodeSpineReceiptResult(cmd, withoutMetadata);
    expect(JSON.parse(whole!)).toEqual(withoutMetadata);
    expect(decodeSpineReceiptResult(cmd, whole)).toEqual(withoutMetadata);
    const claim = { op: "delivery.claim", idem: "c", id: "d", leaseOwner: "w", leaseExpiresAt: 5 } as SpineCommand;
    const claimed = { id: "d", targetId: "t", transport: "local_socket", status: "leased" };
    expect(decodeSpineReceiptResult(claim, encodeSpineReceiptResult(claim, claimed))).toEqual(claimed);
  });
});
