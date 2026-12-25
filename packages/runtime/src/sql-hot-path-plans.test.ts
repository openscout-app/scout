import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { DeliveryIntent } from "@openscout/protocol";
import { optimizeSqliteStatistics, openRuntimeSqliteDatabase, type ControlPlaneSqliteDatabase } from "./sqlite-adapter.js";
import {
  SQLiteControlPlaneStore,
  THREAD_SNAPSHOT_COLLABORATION_SQL,
  THREAD_SNAPSHOT_MESSAGES_SQL,
} from "./sqlite-store.js";
import { createSpineDaemonBridge, type SpineDaemonBridge } from "./spine/daemon-bridge.js";
import { openSpineKernel, SPINE_RECEIPT_PRUNE_DEFAULT_BATCH, type SpineCommand, type SpineKernel } from "./spine/index.js";
import { spineRecoveryPageQuery, type SpineRecoveryPageOptions, type SpineRecoveryQueue } from "./spine/reader.js";
import { SpineFixture } from "./test-helpers/spine-fixture.js";

const roots: string[] = [];
const closers: Array<() => void> = [];

function root(): string {
  const dir = mkdtempSync(join(tmpdir(), "scout-sql-hot-path-"));
  roots.push(dir);
  return dir;
}

function createStore(dbPath = join(root(), "control-plane.sqlite")): SQLiteControlPlaneStore {
  const store = new SQLiteControlPlaneStore(dbPath);
  closers.push(() => store.close());
  return store;
}

function createKernel(dbPath = join(root(), "spine.sqlite")): SpineKernel {
  const kernel = openSpineKernel({ dbPath, nodeId: "node_hot_path", synchronous: "NORMAL", readerPoolSize: 1 });
  closers.push(() => kernel.close());
  return kernel;
}

afterEach(() => {
  while (closers.length) {
    try { closers.pop()!(); } catch {}
  }
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
});

function plan(db: ControlPlaneSqliteDatabase, sql: string, params: unknown[]): string {
  return db.query<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`).all(...params).map(row => row.detail).join(" | ");
}

/**
 * The page reads its index in order: a SEARCH, or a SCAN that walks an index
 * and stops at LIMIT. Never a table scan and never a sort of the result.
 */
function expectIndexedPage(detail: string, index: string): void {
  expect(detail).toContain(index);
  expect(detail).not.toContain("TEMP B-TREE");
  for (const step of detail.split(" | ")) {
    if (step.startsWith("SCAN ")) expect(step).toMatch(/^SCAN \w+ USING (COVERING )?INDEX /);
  }
}

/** Records every statement a page builder issues, with its parameters. */
function capture(db: ControlPlaneSqliteDatabase): { db: ControlPlaneSqliteDatabase; statements: Array<{ sql: string; params: unknown[] }> } {
  const statements: Array<{ sql: string; params: unknown[] }> = [];
  return {
    statements,
    db: {
      exec: sql => db.exec(sql),
      query: <Row,>(sql: string) => {
        const statement = db.query<Row>(sql);
        return {
          all: (...params: unknown[]) => { statements.push({ sql, params }); return statement.all(...params); },
          get: (...params: unknown[]) => { statements.push({ sql, params }); return statement.get(...params); },
          run: (...params: unknown[]) => statement.run(...params),
        };
      },
    },
  };
}

function seedConversation(store: SQLiteControlPlaneStore, id: string, extra: Record<string, unknown> = {}): void {
  store.upsertConversation({
    id, kind: "channel", title: id, visibility: "workspace", shareMode: "local", authorityNodeId: "node-1",
    participantIds: ["operator"], ...extra,
  } as Parameters<SQLiteControlPlaneStore["upsertConversation"]>[0]);
}

function seedStore(store: SQLiteControlPlaneStore): void {
  store.upsertNode({ id: "node-1", meshId: "mesh-1", name: "Test node", advertiseScope: "local", registeredAt: 1 });
  store.upsertActor({ id: "operator", kind: "person", displayName: "Operator" });
  seedConversation(store, "conv-a");
  seedConversation(store, "conv-b");
}

function workItem(id: string, conversationId: string, at: number, state = "working") {
  return {
    id, kind: "work_item" as const, title: id, createdById: "operator", ownerId: "operator", nextMoveOwnerId: "operator",
    state, acceptanceState: "none" as const, requestedById: "operator", conversationId, createdAt: at, updatedAt: at,
  } as Parameters<SQLiteControlPlaneStore["recordCollaborationRecord"]>[0];
}

describe("thread snapshot", () => {
  test("reads one conversation through its indexes and never loads the whole registry", () => {
    const store = createStore();
    seedStore(store);
    const at = 1_800_000_000_000;
    for (const [id, conversationId, createdAt] of [
      ["msg-b1", "conv-b", at], ["msg-a2", "conv-a", at + 2], ["msg-a1", "conv-a", at + 1], ["msg-a3", "conv-a", at + 2],
    ] as const) {
      store.recordMessage({
        id, conversationId, actorId: "operator", originNodeId: "node-1", class: "agent", body: id,
        mentions: id === "msg-a1" ? [{ actorId: "operator", label: "@operator" }] : undefined,
        visibility: "workspace", policy: "durable", createdAt,
      });
    }
    store.recordCollaborationRecord(workItem("work-a2", "conv-a", at + 20));
    store.recordCollaborationRecord(workItem("work-a1", "conv-a", at + 10));
    store.recordCollaborationRecord(workItem("work-b1", "conv-b", at + 5));

    const loadSnapshot = store.loadSnapshot.bind(store);
    let wholeLoads = 0;
    store.loadSnapshot = () => { wholeLoads += 1; return loadSnapshot(); };
    const snapshot = store.getThreadSnapshot("conv-a")!;
    expect(wholeLoads).toBe(0);
    // created_at order, ties in insertion order (msg-a2 was written before msg-a3).
    expect(snapshot.messages.map(message => message.id)).toEqual(["msg-a1", "msg-a2", "msg-a3"]);
    expect((snapshot.messages[0] as { mentions?: unknown }).mentions).toEqual([{ actorId: "operator", label: "@operator" }]);
    expect(snapshot.collaboration.map(record => record.id)).toEqual(["work-a1", "work-a2"]);

    expectIndexedPage(plan(store.readerDb, THREAD_SNAPSHOT_MESSAGES_SQL, ["conv-a"]), "idx_messages_conversation_created_at");
    expectIndexedPage(plan(store.readerDb, THREAD_SNAPSHOT_COLLABORATION_SQL, ["conv-a"]),
      "idx_collaboration_records_conversation_updated_at_id");
  });
});

describe("collaboration pages", () => {
  const recordVariants: Array<[string, Parameters<SQLiteControlPlaneStore["listCollaborationRecords"]>[0], string]> = [
    ["newest first", {}, "idx_collaboration_records_updated_at_id"],
    ["creation order", { orderByCreatedAt: true }, "idx_collaboration_records_created_at_id"],
    ["creation cursor", { orderByCreatedAt: true, afterCreatedAt: 5, afterId: "w" }, "idx_collaboration_records_created_at_id"],
    ["kind, newest first", { kind: "work_item" }, "idx_collaboration_records_kind_updated_at_id"],
    ["kind, update order", { kind: "question", orderByUpdatedAt: true }, "idx_collaboration_records_kind_updated_at_id"],
    ["kind and state, creation order", { kind: "work_item", state: "working", orderByCreatedAt: true },
      "idx_collaboration_records_kind_state_created_at_id"],
    ["kind and state, newest first", { kind: "work_item", state: "working" }, "idx_collaboration_records_kind_state_updated_at_id"],
    ["conversation", { conversationId: "conv-a" }, "idx_collaboration_records_conversation_updated_at_id"],
  ];

  for (const [name, options, index] of recordVariants) {
    test(`record page (${name}) reads its index in order without sorting the table`, () => {
      const store = createStore();
      seedStore(store);
      for (let i = 0; i < 30; i += 1) store.recordCollaborationRecord(workItem(`work-${i}`, i % 2 ? "conv-a" : "conv-b", 1_000 + i));
      const { db, statements } = capture(store.readerDb);
      const page = SQLiteControlPlaneStore.readCollaborationRecordsPage(db, { ...options, limit: 5 });
      expect(page.length).toBeLessThanOrEqual(5);
      expect(statements).toHaveLength(1);
      expectIndexedPage(plan(store.readerDb, statements[0]!.sql, statements[0]!.params), index);
    });
  }

  test("conversation page with threads seeks both the conversation and its threads", () => {
    const store = createStore();
    seedStore(store);
    const { db, statements } = capture(store.readerDb);
    SQLiteControlPlaneStore.readCollaborationRecordsPage(db, { conversationId: "conv-a", includeThreads: true, limit: 5 });
    const detail = plan(store.readerDb, statements[0]!.sql, statements[0]!.params);
    expect(detail).toContain("idx_collaboration_records_conversation_updated_at_id");
    expect(detail).toContain("idx_conversations_parent_kind");
    expect(detail).not.toContain("SCAN conversations");
  });

  const eventVariants: Array<[string, Parameters<SQLiteControlPlaneStore["listCollaborationEvents"]>[0], string]> = [
    ["newest first", {}, "idx_collaboration_events_created_at_id"],
    ["before cursor", { beforeCreatedAt: 5, beforeId: "e" }, "idx_collaboration_events_created_at_id"],
    ["after cursor", { orderByCreatedAt: true, afterCreatedAt: 5, afterId: "e" }, "idx_collaboration_events_created_at_id"],
    ["one record", { recordId: "work-1", orderByCreatedAt: true }, "idx_collaboration_events_record_created_at_id"],
  ];

  for (const [name, options, index] of eventVariants) {
    test(`event page (${name}) reads its index in order without sorting the table`, () => {
      const store = createStore();
      const { db, statements } = capture(store.readerDb);
      SQLiteControlPlaneStore.readCollaborationEventsPage(db, { ...options, limit: 5 });
      expect(statements).toHaveLength(1);
      expectIndexedPage(plan(store.readerDb, statements[0]!.sql, statements[0]!.params), index);
    });
  }
});

describe("thread event retention", () => {
  function seedThread(store: SQLiteControlPlaneStore, conversationId: string, count: number, startTs: number): void {
    const insert = store.writerDb.query(
      `INSERT INTO thread_events (id, conversation_id, authority_node_id, seq, kind, ts, actor_id, payload_json)
       VALUES (?1, ?2, 'node-1', ?3, 'message.posted', ?4, 'operator', '{}')`,
    );
    for (let seq = 1; seq <= count; seq += 1) insert.run(`${conversationId}-${seq}`, conversationId, seq, startTs + seq);
  }

  function threadEventCount(store: SQLiteControlPlaneStore): number {
    return store.writerDb.query<{ n: number }>("SELECT COUNT(*) AS n FROM thread_events").get()!.n;
  }

  test("passes over kept rows once a cycle and resumes where the last step stopped", () => {
    const store = createStore();
    seedStore(store);
    for (let i = 0; i < 40; i += 1) seedConversation(store, `quiet-${i}`);
    seedConversation(store, "busy");
    store.writerDb.exec("DELETE FROM thread_events");
    // 40 quiet conversations each keep their only (newest) event at the head of the ts order.
    for (let i = 0; i < 40; i += 1) seedThread(store, `quiet-${i}`, 1, i);
    seedThread(store, "busy", 30, 100);

    const cursor = () => (store as unknown as { threadRetentionCursor: unknown }).threadRetentionCursor;
    const cutoff = 10_000;
    // The first step walks the 40 kept rows (bounded at 4 x 10), deletes
    // nothing, and leaves the cursor past them instead of rewalking them.
    expect(store.pruneThreadEvents({ cutoff, maxRows: 10 })).toBe(0);
    expect(cursor()).toEqual({ ts: 40, conversationId: "quiet-39", seq: 1 });
    expect(store.pruneThreadEvents({ cutoff, maxRows: 10 })).toBe(10);
    expect(cursor()).toEqual({ ts: 110, conversationId: "busy", seq: 10 });
    expect(store.pruneThreadEvents({ cutoff, maxRows: 10 })).toBe(10);
    // The last step reaches the cutoff: 9 deletable rows, then the busy
    // conversation's newest, which is kept. The walk starts over next cycle.
    expect(store.pruneThreadEvents({ cutoff, maxRows: 10 })).toBe(9);
    expect(cursor()).toBeNull();
    expect(threadEventCount(store)).toBe(41);
    for (let i = 0; i < 40; i += 1) expect(store.latestThreadSeq(`quiet-${i}`)).toBe(1);
    expect(store.latestThreadSeq("busy")).toBe(30);

    // A kept row superseded by a newer event goes on the next cycle.
    store.writerDb.query(
      "INSERT INTO thread_events (id, conversation_id, authority_node_id, seq, kind, ts, actor_id, payload_json) VALUES ('quiet-0-2', 'quiet-0', 'node-1', 2, 'message.posted', 20000, 'operator', '{}')",
    ).run();
    expect(store.pruneThreadEvents({ cutoff, maxRows: 100 })).toBe(1);
    expect(store.latestThreadSeq("quiet-0")).toBe(2);
  });
});

describe("peer nonces", () => {
  test("a claim is one primary-key upsert and the sweep deletes only expired rows", () => {
    const store = createStore();
    expect(store.claimPeerNonce("key-a", "nonce-1", 1_000, 100)).toBe(true);
    expect(store.claimPeerNonce("key-a", "nonce-2", 1_050, 100)).toBe(true);
    expect(store.claimPeerNonce("key-b", "nonce-1", 1_200, 100)).toBe(true);
    expect(store.sweepExpiredPeerNonces({ cutoff: 1_100 })).toBe(2);
    const rows = store.writerDb.query<{ peer_key_id: string }>("SELECT peer_key_id FROM peer_nonces").all();
    expect(rows.map(row => row.peer_key_id)).toEqual(["key-b"]);
    expect(plan(store.writerDb, "SELECT rowid FROM peer_nonces WHERE seen_at < ?1 ORDER BY seen_at LIMIT ?2", [1, 1]))
      .toContain("idx_peer_nonces_seen_at");
  });
});

describe("spine recovery queues", () => {
  const indexes: Record<SpineRecoveryQueue, string> = {
    agent: "idx_delivery_agent",
    peer: "idx_delivery_peer",
    terminalReport: "idx_flight_recover_terminalReport",
    resultReply: "idx_flight_recover_resultReply",
    promotion: "idx_flight_recover_promotion",
  };
  const key = { updatedAt: 5, id: "x" };
  const shapes: SpineRecoveryPageOptions[] = [
    { order: "desc", limit: 10 },
    { order: "desc", limit: 10, after: key },
    { order: "asc", limit: 10 },
    { order: "asc", limit: 10, after: key },
    { order: "asc", limit: 10, through: key },
  ];

  for (const queue of Object.keys(indexes) as SpineRecoveryQueue[]) {
    test(`${queue} pages seek the partial index with a LIMIT and no sort`, () => {
      const kernel = createKernel();
      for (const shape of shapes) {
        const { sql, params } = spineRecoveryPageQuery(queue, "completed", shape);
        expect(sql).toContain("LIMIT");
        const detail = plan(kernel.writer.db, sql, params);
        expectIndexedPage(detail, indexes[queue]);
        expect(detail).toMatch(/^SEARCH (delivery|flight) USING INDEX/);
      }
    });
  }

  test("a forward page reads about the rows it returns, not the whole queue", async () => {
    const dir = root();
    const fixture = new SpineFixture(join(dir, "journal.jsonl"));
    closers.push(() => fixture.close?.());
    const deliveries = Array.from({ length: 1_200 }, (_, index) => ({
      id: `delivery-${String(index).padStart(4, "0")}`, invocationId: `inv-${index}`, targetId: "target", targetNodeId: "peer",
      targetKind: "agent", transport: "peer_broker", reason: "invocation", policy: "must_ack", status: "accepted",
    } as DeliveryIntent));
    await fixture.appendEntries({ kind: "deliveries.record", deliveries });
    const reader = (fixture as unknown as { options: { kernel: SpineKernel } }).options.kernel.reader;
    const recoveryPage = reader.recoveryPage.bind(reader);
    let read = 0;
    reader.recoveryPage = (...args) => { const rows = recoveryPage(...args); read += rows.length; return rows; };

    const first = fixture.listPendingPeerForwardDeliveries({ limit: 10 });
    expect(first).toHaveLength(10);
    expect(read).toBeLessThanOrEqual(64);
    const second = fixture.listPendingPeerForwardDeliveries({ limit: 10 });
    expect(new Set([...first, ...second].map(delivery => delivery.id)).size).toBe(20);
    expect(read).toBeLessThanOrEqual(128);
  });
});

describe("spine receipt pruning", () => {
  function conversationPut(id: string): SpineCommand {
    return {
      op: "conversation.put", idem: `idem_${id}`,
      record: { id, kind: "direct", title: id, visibility: "private", shareMode: "local", authorityNodeId: "node_1" },
    } as SpineCommand;
  }

  test("deletes 200 receipts a transaction by default", () => {
    const kernel = createKernel();
    for (let i = 0; i < 450; i += 1) kernel.writer.commit(conversationPut(`conv_${i}`));
    kernel.writer.db.query("UPDATE request_receipt SET created_at = 1").run();
    expect(SPINE_RECEIPT_PRUNE_DEFAULT_BATCH).toBe(200);
    expect(kernel.writer.pruneExpiredReceipts()).toMatchObject({ deleted: 200, hasMore: true });
    expect(kernel.writer.pruneExpiredReceipts()).toMatchObject({ deleted: 200, hasMore: true });
    expect(kernel.writer.pruneExpiredReceipts()).toMatchObject({ deleted: 50, hasMore: false });
  });

  test("a run stops at its time budget and leaves the rest for the next run", async () => {
    const bridge: SpineDaemonBridge = await createSpineDaemonBridge({
      controlHome: root(), nodeId: "node_receipt_budget", endpointGcIntervalMs: 0,
      receiptPruneIntervalMs: 0, receiptPruneBatchSize: 5, receiptPruneRunBudgetMs: 0,
    });
    closers.push(() => bridge.close());
    for (let i = 0; i < 20; i += 1) bridge.kernel.writer.commit(conversationPut(`conv_budget_${i}`));
    bridge.kernel.writer.db.query("UPDATE request_receipt SET created_at = 1").run();
    expect(await bridge.runReceiptPrune()).toEqual({ deleted: 5, batches: 1, hasMore: true });
    expect(bridge.status().receiptPrune.runBudgetMs).toBe(0);
  });
});

describe("planner statistics", () => {
  test("writers gather sqlite_stat1 on open and close; read-only connections are left alone", () => {
    const dbPath = join(root(), "control-plane.sqlite");
    const store = new SQLiteControlPlaneStore(dbPath);
    seedStore(store);
    for (let i = 0; i < 50; i += 1) store.recordCollaborationRecord(workItem(`work-${i}`, "conv-a", 1_000 + i));
    store.listCollaborationRecords({ kind: "work_item", limit: 5 });
    store.close();
    const reopened = createStore(dbPath);
    const stats = reopened.writerDb.query<{ tbl: string }>("SELECT DISTINCT tbl FROM sqlite_stat1").all().map(row => row.tbl);
    expect(stats).toContain("collaboration_records");
    expect(reopened.optimizeStatistics()).toBe(true);
    expect(optimizeSqliteStatistics(reopened.readerDb, "maintenance")).toBe(false);

    const readonly = openRuntimeSqliteDatabase(dbPath, { readonly: true });
    try {
      expect(optimizeSqliteStatistics(readonly, "open")).toBe(false);
    } finally {
      readonly.close?.();
    }
  });

  test("the spine writer gathers statistics on open", () => {
    const dbPath = join(root(), "spine.sqlite");
    const kernel = openSpineKernel({ dbPath, nodeId: "node_stats", synchronous: "NORMAL", readerPoolSize: 1 });
    for (let i = 0; i < 50; i += 1) {
      kernel.writer.commit({
        op: "conversation.put", idem: `idem_stat_${i}`,
        record: { id: `conv_stat_${i}`, kind: "direct", title: "t", visibility: "private", shareMode: "local", authorityNodeId: "node_1" },
      } as SpineCommand);
    }
    kernel.close();
    const reopened = createKernel(dbPath);
    const stats = reopened.writer.db.query<{ tbl: string }>("SELECT DISTINCT tbl FROM sqlite_stat1").all().map(row => row.tbl);
    expect(stats.length).toBeGreaterThan(0);
    expect(reopened.writer.optimizeStatistics()).toBe(true);
  });
});
