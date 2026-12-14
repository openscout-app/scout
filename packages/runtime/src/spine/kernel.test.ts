import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  openSpineKernel,
  SPINE_CHANGES_LOG_SQL,
  SPINE_HEAD_LOG_SQL,
  SPINE_INLINE_BODY_LIMIT_BYTES,
  SPINE_MAX_PAGE_BYTES,
  SPINE_POINT_MEMBER_SQL,
  SPINE_POINT_MESSAGE_SQL,
  SpineError,
  type SpineCollection,
  type SpineKernel,
} from "./index.js";

const tempDirs: string[] = [];

function createTempKernel(opts: { inlineBodyLimitBytes?: number; synchronous?: "NORMAL" | "FULL" } = {}): {
  dir: string;
  dbPath: string;
  kernel: SpineKernel;
} {
  const dir = mkdtempSync(join(tmpdir(), "scout-spine-kernel-test-"));
  tempDirs.push(dir);
  const dbPath = join(dir, "spine.sqlite");
  const kernel = openSpineKernel({
    dbPath,
    nodeId: "node_test_1",
    synchronous: opts.synchronous ?? "NORMAL",
    readerPoolSize: 2,
    inlineBodyLimitBytes: opts.inlineBodyLimitBytes,
  });
  return { dir, dbPath, kernel };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

describe("Spine Hard Kernel — schema, writer, reader & invariants", () => {
  test("initializes WAL pragmas, 12 domain tables + store_meta + zero-payload log + request_receipt", () => {
    const { kernel } = createTempKernel();
    try {
      const jm = kernel.writer.db.query<{ journal_mode: string }>("PRAGMA journal_mode;").get();
      expect(jm?.journal_mode.toLowerCase()).toBe("wal");

      const fk = kernel.writer.db.query<{ foreign_keys: number }>("PRAGMA foreign_keys;").get();
      expect(fk?.foreign_keys).toBe(1);

      const tables = kernel.writer.db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      ).all().map((r) => r.name);

      expect(tables).toEqual([
        "actor",
        "conversation",
        "decision",
        "delivery",
        "endpoint",
        "flight",
        "grant",
        "invocation",
        "log",
        "member",
        "message",
        "node",
        "quota_observation",
        "request_receipt",
        "show",
        "store_meta",
      ]);

      // Verify log table is strictly zero-payload (no body/payload/data_json columns).
      const logCols = kernel.writer.db.query<{ name: string }>("PRAGMA table_info(log);").all().map((c) => c.name);
      expect(logCols).toEqual(["seq", "ts", "coll", "id", "rev", "op", "idem"]);

      const head = kernel.reader.head();
      expect(head.nodeId).toBe("node_test_1");
      expect(head.storeEpoch).toBe(1);
      expect(head.seq).toBe(0);
      expect(head.minSeq).toBe(0);
      expect(head.schemaVersion).toBe(1);
    } finally {
      kernel.close();
    }
  });

  test("EXPLAIN QUERY PLAN proves ZERO full-table SCANs across every reader query", () => {
    const { kernel } = createTempKernel();
    try {
      // Seed representative rows across every collection.
      kernel.writer.commitBatch([
        { op: "node.put", idem: "n1", record: { id: "node_1", meshId: "m1", name: "Host A", advertiseScope: "local" } },
        { op: "actor.put", idem: "a1", record: { id: "actor_1", kind: "agent", displayName: "Worker", handle: "worker", authorityNodeId: "node_1" } },
        { op: "endpoint.put", idem: "e1", record: { id: "ep_1", actorId: "actor_1", nodeId: "node_1", transport: "structured", state: "active", leaseUntil: 1000, capabilities: ["drive.steer"] } },
        { op: "conversation.put", idem: "c1", record: { id: "conv_1", kind: "direct", title: "DM", visibility: "private", shareMode: "local", authorityNodeId: "node_1" } },
        { op: "member.put", idem: "mb1", record: { conversationId: "conv_1", actorId: "actor_1", readSeq: 0, lastReadAt: 100 } },
        { op: "message.post", idem: "msg1", record: { id: "msg_1", conversationId: "conv_1", actorId: "actor_1", originNodeId: "node_1", class: "agent", body: "hello", visibility: "private", policy: "best_effort", createdAt: 100 } },
        { op: "invocation.create", idem: "inv1", record: { id: "inv_1", requesterId: "actor_1", requesterNodeId: "node_1", targetActorId: "actor_1", parentId: "inv_0", conversationId: "conv_1", action: "execute", task: "build", createdAt: 100 } },
        { op: "flight.put", idem: "flt1", record: { id: "flt_1", invocationId: "inv_1", generation: 1, requesterId: "actor_1", targetActorId: "actor_1", state: "running", nextMoveOwner: "actor_1", updatedAt: 100 } },
        { op: "delivery.put", idem: "del1", record: { id: "del_1", messageId: "msg_1", invocationId: "inv_1", targetId: "actor_1", transport: "structured", status: "queued", updatedAt: 100 } },
        { op: "decision.put", idem: "dec1", record: { id: "dec_1", kind: "permission", status: "pending", flightId: "flt_1", decidedWithoutOperator: true, decidedAt: 100, createdAt: 100 } },
        { op: "grant.put", idem: "g1", record: { id: "gr_1", kind: "workload", subjectId: "actor_1", scope: "read", status: "active", issuedAt: 100 } },
        { op: "show.put", idem: "sh1", record: { id: "sh_1", conversationId: "conv_1", actorId: "actor_1", title: "Preview", kind: "diff", createdAt: 100 } },
        { op: "quota.record", idem: "q1", record: { id: "q_1", providerId: "provider_a", scope: "window", observedAt: 100 } },
      ]);

      const cases: Array<{ collection: SpineCollection; filter: Record<string, unknown> }> = [
        { collection: "node", filter: {} },
        { collection: "actor", filter: {} },
        { collection: "actor", filter: { kind: "agent" } },
        { collection: "actor", filter: { handle: "worker" } },
        { collection: "actor", filter: { authorityNodeId: "node_1" } },
        { collection: "endpoint", filter: {} },
        { collection: "endpoint", filter: { actorId: "actor_1" } },
        { collection: "endpoint", filter: { nodeId: "node_1" } },
        { collection: "endpoint", filter: { state: "active" } },
        { collection: "endpoint", filter: { expiredBefore: 2000 } },
        { collection: "conversation", filter: {} },
        { collection: "conversation", filter: { kind: "direct" } },
        { collection: "member", filter: {} },
        { collection: "member", filter: { conversationId: "conv_1" } },
        { collection: "member", filter: { actorId: "actor_1" } },
        { collection: "member", filter: { conversationId: "conv_1", actorId: "actor_1" } },
        { collection: "message", filter: {} },
        { collection: "message", filter: { conversationId: "conv_1" } },
        { collection: "message", filter: { actorId: "actor_1" } },
        { collection: "invocation", filter: {} },
        { collection: "invocation", filter: { requesterId: "actor_1" } },
        { collection: "invocation", filter: { targetActorId: "actor_1" } },
        { collection: "invocation", filter: { parentId: "inv_0" } },
        { collection: "invocation", filter: { conversationId: "conv_1" } },
        { collection: "flight", filter: {} },
        { collection: "flight", filter: { invocationId: "inv_1" } },
        { collection: "flight", filter: { state: "running" } },
        { collection: "flight", filter: { targetActorId: "actor_1" } },
        { collection: "flight", filter: { targetActorId: "actor_1", state: "running" } },
        { collection: "delivery", filter: {} },
        { collection: "delivery", filter: { targetId: "actor_1", status: "queued" } },
        { collection: "delivery", filter: { status: "queued" } },
        { collection: "delivery", filter: { invocationId: "inv_1" } },
        { collection: "delivery", filter: { messageId: "msg_1" } },
        { collection: "decision", filter: {} },
        { collection: "decision", filter: { status: "pending" } },
        { collection: "decision", filter: { flightId: "flt_1" } },
        { collection: "decision", filter: { decidedWithoutOperator: true } },
        { collection: "grant", filter: {} },
        { collection: "grant", filter: { subjectId: "actor_1" } },
        { collection: "grant", filter: { subjectId: "actor_1", status: "active" } },
        { collection: "grant", filter: { kind: "workload", status: "active" } },
        { collection: "grant", filter: { status: "active" } },
        { collection: "show", filter: {} },
        { collection: "show", filter: { conversationId: "conv_1" } },
        { collection: "quota_observation", filter: {} },
        { collection: "quota_observation", filter: { providerId: "provider_a" } },
      ];

      for (const c of cases) {
        const plan = kernel.reader.explainListPlan(c.collection, c.filter, null, 50);
        const details = plan.map((r) => r.detail);
        expect(details.some((d) => /\bSCAN\b/i.test(d))).toBe(false);
        expect(details.some((d) => /\bSEARCH\b/i.test(d))).toBe(true);
      }

      // Also verify point lookups, head, and changes using the exact live SQL constants.
      for (const [sql, params] of [
        [SPINE_HEAD_LOG_SQL, []],
        [SPINE_CHANGES_LOG_SQL, [0, 100]],
        [SPINE_POINT_MESSAGE_SQL, ["msg_1"]],
        [SPINE_POINT_MEMBER_SQL, ["conv_1", "actor_1"]],
      ] as const) {
        const plan = kernel.reader.explainQueryPlan(sql, params);
        const details = plan.map((r) => r.detail);
        expect(details.some((d) => /\bSCAN\b/i.test(d))).toBe(false);
      }
    } finally {
      kernel.close();
    }
  });

  test("rejects unindexed filters with typed 400 SpineError and caps response bytes <= 256 KiB", () => {
    const { kernel } = createTempKernel();
    try {
      expect(() => kernel.reader.list("message", { body: "secret" })).toThrow(SpineError);
      try {
        kernel.reader.list("message", { body: "secret" });
      } catch (err) {
        const se = err as SpineError;
        expect(se.status).toBe(400);
        expect(se.code).toBe("unindexed_filter");
      }

      // Seed 20 messages of 20 KiB each (~400 KiB total) and assert list() respects maxBytes <= 256 KiB.
      kernel.writer.commit({
        op: "conversation.put",
        idem: "conv_cap",
        record: { id: "conv_cap", kind: "channel", title: "Cap", visibility: "private", shareMode: "local", authorityNodeId: "node_1" },
      });
      const chunk = "x".repeat(20 * 1024);
      for (let i = 0; i < 20; i += 1) {
        kernel.writer.commit({
          op: "message.post",
          idem: `msg_cap_${i}`,
          record: {
            id: `msg_cap_${i}`,
            conversationId: "conv_cap",
            actorId: "actor_1",
            originNodeId: "node_1",
            class: "agent",
            body: chunk,
            visibility: "private",
            policy: "best_effort",
            createdAt: 1000 + i,
          },
        });
      }

      const seenIds = new Set<string>();
      let cursor: string | null = null;
      let pages = 0;
      do {
        const page = kernel.reader.list("message", { conversationId: "conv_cap" }, {
          before: cursor,
          limit: 500,
          maxBytes: 10 * 1024 * 1024, // Attempt to exceed hard cap — must clamp to 256 KiB.
        });
        expect(page.bytes).toBeLessThanOrEqual(SPINE_MAX_PAGE_BYTES);
        for (const item of page.items) seenIds.add(item.id as string);
        cursor = page.nextCursor;
        pages += 1;
      } while (cursor);

      expect(pages).toBeGreaterThanOrEqual(2);
      expect(seenIds.size).toBe(20);
    } finally {
      kernel.close();
    }
  });

  test("actual serialized JSON wire bytes stay <= 256 KiB under heavy escaping and changes() never skips intermediate seq", () => {
    const { kernel } = createTempKernel();
    try {
      kernel.writer.commit({
        op: "conversation.put",
        idem: "conv_esc",
        record: { id: "conv_esc", kind: "channel", title: "Escaping", visibility: "private", shareMode: "local", authorityNodeId: "node_1" },
      });

      // Body full of quotes and newlines that doubles in UTF-8 bytes when JSON-serialized.
      const escapeHeavy = "\"\n\\".repeat(7000); // 21 KB raw -> ~42 KB JSON-serialized
      for (let i = 1; i <= 10; i += 1) {
        kernel.writer.commit({
          op: "message.post",
          idem: `esc_msg_${i}`,
          record: {
            id: `esc_msg_${i}`,
            conversationId: "conv_esc",
            actorId: "actor_1",
            originNodeId: "node_1",
            class: "agent",
            body: escapeHeavy,
            visibility: "private",
            policy: "durable",
            createdAt: 1000 + i,
          },
        });
      }

      // Check actual JSON-serialized wire bytes of every thread page are strictly <= 256 KiB.
      let cursor: string | null = null;
      do {
        const page = kernel.reader.list("message", { conversationId: "conv_esc" }, {
          before: cursor,
          limit: 500,
          maxBytes: SPINE_MAX_PAGE_BYTES,
        });
        const wireBytes = Buffer.byteLength(JSON.stringify({
          collection: page.collection,
          items: page.items,
          nextCursor: page.nextCursor,
          hasMore: page.hasMore,
          head: page.head,
        }), "utf8");
        expect(wireBytes).toBeLessThanOrEqual(SPINE_MAX_PAGE_BYTES);
        cursor = page.nextCursor;
      } while (cursor);

      // Test collapsing + byte-capped pagination: seq N updates a1, seq N+1..N+4 insert a2..a5, seq N+5 updates a1 again.
      const baseSeq = kernel.reader.head().seq;
      const pad = "z".repeat(1200);
      kernel.writer.commit({ op: "actor.put", idem: "c_a1_v1", record: { id: "a1", kind: "agent", displayName: pad } });
      kernel.writer.commit({ op: "actor.put", idem: "c_a2_v1", record: { id: "a2", kind: "agent", displayName: pad } });
      kernel.writer.commit({ op: "actor.put", idem: "c_a3_v1", record: { id: "a3", kind: "agent", displayName: pad } });
      kernel.writer.commit({ op: "actor.put", idem: "c_a4_v1", record: { id: "a4", kind: "agent", displayName: pad } });
      kernel.writer.commit({ op: "actor.put", idem: "c_a5_v1", record: { id: "a5", kind: "agent", displayName: pad } });
      kernel.writer.commit({ op: "actor.put", idem: "c_a1_v2", record: { id: "a1", kind: "agent", displayName: `updated_${pad}` } });

      // Walk changes() with a tight byte cap (~3 KiB) so pagination must split mid-batch.
      const seen = new Map<string, number>();
      let after = baseSeq;
      let prevSeq = baseSeq;
      let pageCount = 0;
      while (true) {
        const page = kernel.reader.changes({ after, limit: 20, maxBytes: 3200 });
        const wireBytes = Buffer.byteLength(JSON.stringify({
          changes: page.changes,
          lastSeq: page.lastSeq,
          hasMore: page.hasMore,
          head: page.head,
        }), "utf8");
        expect(wireBytes).toBeLessThanOrEqual(3200);
        for (const ch of page.changes) {
          expect(ch.seq).toBeGreaterThan(prevSeq);
          prevSeq = ch.seq;
          seen.set(ch.id, ch.rev);
        }
        after = page.lastSeq;
        pageCount += 1;
        if (!page.hasMore) break;
      }

      expect(pageCount).toBeGreaterThanOrEqual(2);
      // Every single entity including a5 AND updated a1 (rev 2) was delivered with zero skipped seqs!
      expect(seen.get("a1")).toBe(2);
      expect(seen.get("a2")).toBe(1);
      expect(seen.get("a3")).toBe(1);
      expect(seen.get("a4")).toBe(1);
      expect(seen.get("a5")).toBe(1);

      // Reject malformed bodyRef (missing valid 64-hex sha256).
      expect(() => kernel.writer.commit({
        op: "message.post",
        idem: "bad_ref",
        record: {
          id: "msg_bad_ref",
          conversationId: "conv_esc",
          actorId: "actor_1",
          originNodeId: "node_1",
          class: "agent",
          body: null,
          bodyRef: { refOnly: true, bytes: 100, sha256: "not-a-sha256" },
          visibility: "private",
          policy: "durable",
          createdAt: 2000,
        },
      })).toThrow(SpineError);
    } finally {
      kernel.close();
    }
  });

  test("idempotent request_receipt replay returns original seq & writes 0 extra rows", () => {
    const { kernel } = createTempKernel();
    try {
      kernel.writer.commit({
        op: "conversation.put",
        idem: "conv_idem",
        record: { id: "conv_idem", kind: "direct", title: "Idem", visibility: "private", shareMode: "local", authorityNodeId: "node_1" },
      });

      const first = kernel.writer.commit({
        op: "message.post",
        idem: "idem_key_1",
        requesterId: "req_actor_1",
        requestId: "req_1",
        record: {
          id: "msg_idem_1",
          conversationId: "conv_idem",
          actorId: "req_actor_1",
          originNodeId: "node_1",
          class: "agent",
          body: "hello atomic world",
          visibility: "private",
          policy: "best_effort",
          createdAt: 5000,
        },
      });
      expect(first.replayed).toBe(false);

      // Replay with same (requesterId, operation, requestId) even with different idem string.
      const replayByReceipt = kernel.writer.commit({
        op: "message.post",
        idem: "idem_key_different",
        requesterId: "req_actor_1",
        requestId: "req_1",
        record: {
          id: "msg_idem_1",
          conversationId: "conv_idem",
          actorId: "req_actor_1",
          originNodeId: "node_1",
          class: "agent",
          body: "hello atomic world",
          visibility: "private",
          policy: "best_effort",
          createdAt: 5000,
        },
      });
      expect(replayByReceipt.replayed).toBe(true);
      expect(replayByReceipt.seq).toBe(first.seq);

      // Replay with same idem key.
      const replayByIdem = kernel.writer.commit({
        op: "message.post",
        idem: "idem_key_1",
        record: {
          id: "msg_idem_1",
          conversationId: "conv_idem",
          actorId: "req_actor_1",
          originNodeId: "node_1",
          class: "agent",
          body: "hello atomic world",
          visibility: "private",
          policy: "best_effort",
          createdAt: 5000,
        },
      });
      expect(replayByIdem.replayed).toBe(true);
      expect(replayByIdem.seq).toBe(first.seq);

      // Conversation head counters were incremented exactly once!
      const conv = kernel.reader.get("conversation", "conv_idem").record!;
      expect(conv.messageCount).toBe(1);
      expect(conv.lastSeq).toBe(first.seq);
      expect(conv.lastMessageId).toBe("msg_idem_1");
      expect(conv.previewText).toBe("hello atomic world");
      expect(kernel.reader.head().seq).toBe(first.seq);
    } finally {
      kernel.close();
    }
  });

  test("offloads bodies > 64 KiB to content-addressed blobs and emits refOnly in changes()", () => {
    const { kernel } = createTempKernel();
    try {
      const largeBody = "A".repeat(SPINE_INLINE_BODY_LIMIT_BYTES + 4096);
      kernel.writer.commit({
        op: "conversation.put",
        idem: "c_blob",
        record: { id: "conv_blob", kind: "channel", title: "Blobs", visibility: "private", shareMode: "local", authorityNodeId: "node_1" },
      });
      const committed = kernel.writer.commit({
        op: "message.post",
        idem: "m_blob",
        record: {
          id: "msg_large",
          conversationId: "conv_blob",
          actorId: "actor_1",
          originNodeId: "node_1",
          class: "agent",
          body: largeBody,
          visibility: "private",
          policy: "best_effort",
          createdAt: 7000,
        },
      });

      const stored = kernel.reader.get("message", "msg_large").record!;
      expect(stored.body).toBeNull();
      const bodyRef = stored.bodyRef as { refOnly: true; bytes: number; sha256: string };
      expect(bodyRef.refOnly).toBe(true);
      expect(bodyRef.bytes).toBe(Buffer.byteLength(largeBody, "utf8"));
      expect(kernel.blobs.has(bodyRef.sha256)).toBe(true);

      // Hydrated point read returns the full original body.
      const hydrated = kernel.reader.get("message", "msg_large", { hydrateBlob: true }).record!;
      expect(hydrated.body).toBe(largeBody);

      // changes() emits refOnly instead of inlining > 64 KiB payload.
      const delta = kernel.reader.changes({ after: committed.seq - 1, limit: 10 });
      expect(delta.changes).toHaveLength(1);
      expect(delta.changes[0]!.record).toEqual({
        refOnly: true,
        bytes: Buffer.byteLength(largeBody, "utf8"),
        sha256: bodyRef.sha256,
      });
    } finally {
      kernel.close();
    }
  });

  test("immutable invocation vs mutable flight, generation-fenced delivery lease, endpoint GC, 410/409 cursors", () => {
    const { kernel } = createTempKernel();
    try {
      // 1. Immutable invocation + multiple mutable flights.
      kernel.writer.commit({
        op: "invocation.create",
        idem: "inv_1",
        record: {
          id: "inv_imm",
          requesterId: "op_1",
          requesterNodeId: "node_1",
          targetActorId: "agent_1",
          action: "execute",
          task: "run check",
          createdAt: 100,
        },
      });
      expect(() => kernel.writer.commit({
        op: "invocation.create",
        idem: "inv_1_dup",
        record: {
          id: "inv_imm",
          requesterId: "op_1",
          requesterNodeId: "node_1",
          targetActorId: "agent_1",
          action: "execute",
          task: "mutated",
          createdAt: 101,
        },
      })).toThrow(SpineError);

      kernel.writer.commit({
        op: "flight.put",
        idem: "flt_g1_start",
        record: { id: "flt_a", invocationId: "inv_imm", generation: 1, requesterId: "op_1", targetActorId: "agent_1", state: "failed", updatedAt: 110 },
      });
      kernel.writer.commit({
        op: "flight.put",
        idem: "flt_g2_retry",
        record: { id: "flt_b", invocationId: "inv_imm", generation: 2, requesterId: "op_1", targetActorId: "agent_1", state: "running", nextMoveOwner: "agent_1", updatedAt: 120 },
      });
      // Update flt_b twice to verify changes() collapses repeated (coll, id).
      kernel.writer.commit({
        op: "flight.put",
        idem: "flt_g2_done",
        record: { id: "flt_b", invocationId: "inv_imm", generation: 2, requesterId: "op_1", targetActorId: "agent_1", state: "completed", nextMoveOwner: "op_1", updatedAt: 130 },
      });

      const flights = kernel.reader.list("flight", { invocationId: "inv_imm" });
      expect(flights.items.map((f) => f.id)).toEqual(["flt_b", "flt_a"]);
      expect(flights.items[0]!.state).toBe("completed");

      const collapsed = kernel.reader.changes({ after: 0, limit: 100 });
      const fltBChanges = collapsed.changes.filter((c) => c.coll === "flight" && c.id === "flt_b");
      expect(fltBChanges).toHaveLength(1);
      expect(fltBChanges[0]!.rev).toBe(2);

      // 2. Generation-fenced delivery claim & settle.
      kernel.writer.commit({
        op: "delivery.put",
        idem: "del_put_1",
        record: { id: "del_1", targetId: "agent_1", transport: "structured", status: "queued" },
      });
      const claim1 = kernel.writer.commit({
        op: "delivery.claim",
        idem: "del_claim_1",
        id: "del_1",
        leaseOwner: "worker_1",
        leaseExpiresAt: 500,
        now: 100,
      });
      expect(claim1.record?.leaseGeneration).toBe(1);

      // Active lease blocks a competing claim at t=200.
      expect(() => kernel.writer.commit({
        op: "delivery.claim",
        idem: "del_claim_2_early",
        id: "del_1",
        leaseOwner: "worker_2",
        leaseExpiresAt: 900,
        now: 200,
      })).toThrow(SpineError);

      // Expired lease at t=600 allows reclaim with generation=2.
      const claim2 = kernel.writer.commit({
        op: "delivery.claim",
        idem: "del_claim_2_ok",
        id: "del_1",
        leaseOwner: "worker_2",
        leaseExpiresAt: 1200,
        now: 600,
      });
      expect(claim2.record?.leaseGeneration).toBe(2);

      // Stale worker_1 trying to settle generation=1 fails with 409 stale_lease.
      try {
        kernel.writer.commit({
          op: "delivery.settle",
          idem: "del_settle_stale",
          id: "del_1",
          expectedGeneration: 1,
          leaseOwner: "worker_1",
          status: "delivered",
        });
        expect.unreachable("stale lease settle should throw");
      } catch (err) {
        expect((err as SpineError).status).toBe(409);
        expect((err as SpineError).code).toBe("stale_lease");
      }

      // Current holder worker_2 settles generation=2 cleanly.
      const settled = kernel.writer.commit({
        op: "delivery.settle",
        idem: "del_settle_ok",
        id: "del_1",
        expectedGeneration: 2,
        leaseOwner: "worker_2",
        status: "delivered",
      });
      expect(settled.record?.status).toBe("delivered");

      // 3. Endpoint lease GC deletes expired endpoints and emits log tombstones.
      kernel.writer.commitBatch([
        { op: "endpoint.put", idem: "ep_exp", record: { id: "ep_expired", actorId: "agent_1", nodeId: "node_1", transport: "structured", state: "active", leaseUntil: 100 } },
        { op: "endpoint.put", idem: "ep_live", record: { id: "ep_live", actorId: "agent_1", nodeId: "node_1", transport: "structured", state: "active", leaseUntil: 999999 } },
      ]);
      const gc = kernel.writer.gcExpiredEndpoints(500);
      expect(gc.deleted).toBe(1);
      expect(gc.deletedIds).toEqual(["ep_expired"]);
      expect(kernel.reader.get("endpoint", "ep_expired").record).toBeNull();
      expect(kernel.reader.get("endpoint", "ep_live").record).not.toBeNull();

      // 4. Compact log -> 410 cursor_compacted & 409 store_mismatch / cursor_ahead.
      const head = kernel.reader.head();
      kernel.writer.compactLog(head.seq - 1);

      try {
        kernel.reader.changes({ after: 0 });
        expect.unreachable("compacted cursor should throw 410");
      } catch (err) {
        expect((err as SpineError).status).toBe(410);
        expect((err as SpineError).code).toBe("cursor_compacted");
      }

      try {
        kernel.reader.changes({ after: head.seq, storeEpoch: 99 });
        expect.unreachable("wrong storeEpoch should throw 409");
      } catch (err) {
        expect((err as SpineError).status).toBe(409);
        expect((err as SpineError).code).toBe("store_mismatch");
      }

      try {
        kernel.reader.changes({ after: head.seq + 50 });
        expect.unreachable("future cursor should throw 409");
      } catch (err) {
        expect((err as SpineError).status).toBe(409);
        expect((err as SpineError).code).toBe("cursor_ahead");
      }
    } finally {
      kernel.close();
    }
  });

  test("contains zero harness or model vendor names anywhere in spine/", () => {
    const spineDir = import.meta.dir;
    const forbidden = new RegExp(
      "\\b(" + [
        "clau" + "de",
        "co" + "dex",
        "ki" + "mi",
        "gr" + "ok",
        "open" + "code",
        "anti" + "gravity",
        "de" + "vin",
        "cur" + "sor_acp",
        "cur" + "sor_sdk",
        "cur" + "sor_exec",
        "gp" + "t-4",
        "son" + "net",
        "op" + "us",
        "hai" + "ku",
      ].join("|") + ")\\b",
      "i",
    );
    const sourceFiles = readdirSync(spineDir).filter((f) => f.endsWith(".ts"));
    const hits: string[] = [];
    for (const file of sourceFiles) {
      if (file === "kernel.test.ts") continue;
      const content = readFileSync(join(spineDir, file), "utf8");
      const match = content.match(forbidden);
      if (match) {
        hits.push(`${file}: ${match[0]}`);
      }
    }
    expect(hits).toEqual([]);
  });
});
