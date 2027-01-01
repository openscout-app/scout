import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  auditExplainPlan,
  buildSpineLiveSqlInventory,
  encodeSpineCursorForAudit,
  memberCompositeId,
  openSpineKernel,
  SPINE_CHANGES_LOG_SQL,
  SPINE_COLLECTIONS,
  SPINE_ENDPOINT_GC_SQL,
  SPINE_HEAD_LOG_SQL,
  SPINE_INLINE_BODY_LIMIT_BYTES,
  SPINE_LATEST_ENDPOINT_SQL,
  SPINE_MAX_PAGE_BYTES,
  SPINE_POINT_MEMBER_SQL,
  SPINE_POINT_MESSAGE_SQL,
  SpineError,
  SpineRequestLedger,
  splitMemberCompositeId,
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
  test("initializes WAL pragmas, v2 domain tables + store_meta + zero-payload log + request_receipt", () => {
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
        "adapter_cursor",
        "adapter_handoff",
        "conversation",
        "decision",
        "delivery",
        "endpoint",
        "flight",
        "grant",
        "invocation",
        "invocation_ref",
        "log",
        "member",
        "message",
        "message_reaction",
        "node",
        "peer_cursor",
        "peer_enrollment",
        "peer_mirror",
        "peer_mirror_log",
        "peer_mirror_work_count",
        "quota_observation",
        "registry_counts",
        "request_receipt",
        "retired_actor",
        "show",
        "store_meta",
        "thread_event",
        "work",
        "work_edge",
        "work_event",
      ]);

      // Verify log table is strictly zero-payload (no body/payload/data_json columns).
      const logCols = kernel.writer.db.query<{ name: string }>("PRAGMA table_info(log);").all().map((c) => c.name);
      expect(logCols).toEqual(["seq", "ts", "coll", "id", "rev", "op", "idem"]);

      const head = kernel.reader.head();
      expect(head.nodeId).toBe("node_test_1");
      expect(head.storeEpoch).toBe(1);
      expect(head.seq).toBe(0);
      expect(head.minSeq).toBe(0);
      expect(head.schemaVersion).toBe(2);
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
        const audit = auditExplainPlan(plan);
        expect(audit.passed).toBe(true);
        expect(audit.details.some((d) => /\bSEARCH\b/i.test(d))).toBe(true);
      }

      // Also verify point lookups, head, changes, and actual writer endpoint GC SQL constants.
      for (const [sql, params] of [
        [SPINE_HEAD_LOG_SQL, []],
        [SPINE_CHANGES_LOG_SQL, [0, 100]],
        [SPINE_POINT_MESSAGE_SQL, ["msg_1"]],
        [SPINE_LATEST_ENDPOINT_SQL, ["actor_1"]],
        [SPINE_POINT_MEMBER_SQL, ["conv_1", "actor_1"]],
        [SPINE_ENDPOINT_GC_SQL, [2000, 500]],
      ] as const) {
        const audit = auditExplainPlan(kernel.reader.explainQueryPlan(sql, params));
        expect(audit.passed).toBe(true);
      }

      // Verify auditExplainPlan + VDBE rejects spoofed constant-row alias while allowing true 0-OpenRead scalars.
      expect(auditExplainPlan([{ id: 1, parent: 0, notused: 0, detail: "SCAN constant" }]).passed).toBe(false);
      expect(auditExplainPlan([{ id: 1, parent: 0, notused: 0, detail: "SCAN subquery 1" }]).passed).toBe(false);
      expect(auditExplainPlan([{ id: 1, parent: 0, notused: 0, detail: "USE TEMP B-TREE FOR ORDER BY" }]).passed).toBe(false);
      expect(auditExplainPlan([{ id: 1, parent: 0, notused: 0, detail: "SEARCH t USING AUTOMATIC COVERING INDEX (x=?)" }]).passed).toBe(false);
      expect(kernel.reader.auditQuery("SELECT last_insert_rowid() AS seq").passed).toBe(true);
      expect(kernel.reader.auditQuery('SELECT id FROM message AS "constant row"').passed).toBe(false);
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

      // Replay with exact same (requesterId, operation, idem) and payload returns original seq & record.
      const replayExact = kernel.writer.commit({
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
      expect(replayExact.replayed).toBe(true);
      expect(replayExact.seq).toBe(first.seq);

      // Same (requesterId, operation, idem) with a changed requestId MUST return 409 idempotency_conflict (requestId never bypasses idem).
      try {
        kernel.writer.commit({
          op: "message.post",
          idem: "idem_key_1",
          requesterId: "req_actor_1",
          requestId: "req_different",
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
        expect.unreachable("same idem with changed requestId should throw 409");
      } catch (err) {
        expect((err as SpineError).status).toBe(409);
        expect((err as SpineError).code).toBe("idempotency_conflict");
      }

      // Replay with different payload under same (requesterId, operation, idem) -> 409 idempotency_conflict.
      try {
        kernel.writer.commit({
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
            body: "MUTATED PAYLOAD",
            visibility: "private",
            policy: "best_effort",
            createdAt: 5000,
          },
        });
        expect.unreachable("conflicting payload should throw 409");
      } catch (err) {
        expect((err as SpineError).status).toBe(409);
        expect((err as SpineError).code).toBe("idempotency_conflict");
      }

      // Optional fields requesterId / requestId / allowExistingId validate types strictly (400 invalid_command, never 500 or truthy coercion).
      for (const badCmd of [
        { op: "node.put", idem: "opt_1", requesterId: 42, record: { id: "n", meshId: "m", name: "N", advertiseScope: "local" } },
        { op: "node.put", idem: "opt_2", requestId: 42, record: { id: "n", meshId: "m", name: "N", advertiseScope: "local" } },
        { op: "message.post", idem: "opt_3", allowExistingId: "false", record: { id: "m", conversationId: "conv_idem", actorId: "a", originNodeId: "n", class: "agent", body: "x", visibility: "private", policy: "durable", createdAt: 1 } },
        { op: "node.put", idem: "opt_4", record: { id: "n", meshId: "m", name: "N", advertiseScope: "local", updatedAt: "bad" } },
        { op: "endpoint.put", idem: "opt_5", record: { id: "e", actorId: "a", nodeId: "n", transport: "structured", state: "active", leaseUntil: "bad" } },
        { op: "delivery.claim", idem: "opt_6", id: "d1", leaseOwner: "w1", leaseExpiresAt: 500, now: "bad" },
        { op: "delivery.settle", idem: "opt_7", id: "d1", expectedGeneration: 1, status: "delivered", metadata: "xyz" },
        { op: "delivery.settle", idem: "opt_8", id: "d1", expectedGeneration: 1, status: "delivered", metadata: ["a"] },
        { op: "decision.put", idem: "opt_9", record: { id: "dec", kind: "permission", status: "pending", decidedWithoutOperator: "yes" } },
      ]) {
        try {
          kernel.writer.commit(badCmd as never);
          expect.unreachable("invalid optional command/record field must throw 400");
        } catch (err) {
          expect((err as SpineError).status).toBe(400);
          expect((err as SpineError).code).toBe("invalid_command");
        }
      }

      // Unambiguous tuple encoding: omitted requesterId vs literal "_idem" AND embedded NUL bytes never collide!
      const anonCommit = kernel.writer.commit({
        op: "node.put",
        idem: "k_anon_vs_lit",
        record: { id: "node_anon", meshId: "m", name: "Anon", advertiseScope: "local" },
      });
      const literalIdemCommit = kernel.writer.commit({
        op: "node.put",
        idem: "k_anon_vs_lit",
        requesterId: "_idem",
        record: { id: "node_lit", meshId: "m", name: "Literal _idem", advertiseScope: "local" },
      });
      expect(literalIdemCommit.replayed).toBe(false);
      expect(literalIdemCommit.seq).toBeGreaterThan(anonCommit.seq);

      const nulA = kernel.writer.commit({
        op: "node.put",
        requesterId: "a",
        idem: "b\u0000node.put\u0000c",
        record: { id: "node_nul_a", meshId: "m", name: "Nul A", advertiseScope: "local" },
      });
      const nulB = kernel.writer.commit({
        op: "node.put",
        requesterId: "a\u0000node.put\u0000b",
        idem: "c",
        record: { id: "node_nul_b", meshId: "m", name: "Nul B", advertiseScope: "local" },
      });
      expect(nulB.replayed).toBe(false);
      expect(nulB.seq).toBeGreaterThan(nulA.seq);

      // Different requesters AND different operations sharing the exact same idem string do NOT collide!
      const reqA = kernel.writer.commit({
        op: "actor.put",
        idem: "shared-idem-1",
        requesterId: "requester_A",
        record: { id: "actor_shared", kind: "agent", displayName: "Original Name" },
      });
      const reqB = kernel.writer.commit({
        op: "actor.put",
        idem: "shared-idem-1",
        requesterId: "requester_B",
        record: { id: "actor_shared", kind: "agent", displayName: "Updated By B" },
      });
      const reqANode = kernel.writer.commit({
        op: "node.put",
        idem: "shared-idem-1",
        requesterId: "requester_A",
        record: { id: "node_shared", meshId: "m", name: "Same Idem Diff Op", advertiseScope: "local" },
      });
      expect(reqB.replayed).toBe(false);
      expect(reqB.seq).toBeGreaterThan(reqA.seq);
      expect(reqANode.replayed).toBe(false);
      expect(reqANode.seq).toBeGreaterThan(reqB.seq);

      // Replaying reqA AFTER reqB mutated actor_shared still returns reqA's ORIGINAL committed record!
      const reqAReplay = kernel.writer.commit({
        op: "actor.put",
        idem: "shared-idem-1",
        requesterId: "requester_A",
        record: { id: "actor_shared", kind: "agent", displayName: "Original Name" },
      });
      expect(reqAReplay.replayed).toBe(true);
      expect(reqAReplay.seq).toBe(reqA.seq);
      expect(reqAReplay.record?.displayName).toBe("Original Name");

      // Conversation head counters were incremented exactly once for msg_idem_1!
      const conv = kernel.reader.get("conversation", "conv_idem").record!;
      expect(conv.messageCount).toBe(1);
      expect(conv.lastSeq).toBe(first.seq);
      expect(conv.lastMessageId).toBe("msg_idem_1");
      expect(conv.previewText).toBe("hello atomic world");
    } finally {
      kernel.close();
    }
  });

  test("write status reports a full store until a commit lands, not a refused command", () => {
    const { kernel } = createTempKernel();
    try {
      const { writer } = kernel;
      const putActor = (id: string, displayName = id) => writer.commitBatch([
        { op: "actor.put", idem: `put-${id}`, record: { id, kind: "agent", displayName, createdAt: 1 } },
      ]);
      putActor("first");
      expect(writer.writeStatus()).toEqual({ state: "ok" });

      expect(() => writer.writeUnlogged(() => { throw new SpineError(409, "conflict", "refused"); })).toThrow("refused");
      expect(() => writer.writeUnlogged((db) => db.exec("INSERT INTO store_meta SELECT * FROM store_meta"))).toThrow();
      expect(writer.writeStatus()).toEqual({ state: "ok" });

      const pages = writer.db.query<{ page_count: number }>("PRAGMA page_count").get()!.page_count;
      writer.db.exec(`PRAGMA max_page_count = ${pages}`);
      for (const id of ["second", "third"]) expect(() => putActor(id, "x".repeat(64 * 1024))).toThrow(/full/);
      expect(writer.writeStatus()).toMatchObject({ state: "failing", failures: 2, code: "SQLITE_FULL" });

      // Periodic maintenance that finds nothing to write must not clear it.
      writer.gcExpiredEndpoints(Date.now());
      expect(writer.writeStatus()).toMatchObject({ state: "failing", failures: 2 });

      writer.db.exec(`PRAGMA max_page_count = ${pages + 1_000}`);
      putActor("fourth", "x".repeat(64 * 1024));
      expect(writer.writeStatus()).toEqual({ state: "ok" });
    } finally {
      kernel.close();
    }
  });

  test("enforces immutable message conversation, refreshes latest preview, blob CHECK/rollback cleanup, and strict 256 KiB cap", () => {
    const { kernel } = createTempKernel();
    try {
      kernel.writer.commitBatch([
        { op: "conversation.put", idem: "c_imm_1", record: { id: "conv_a", kind: "direct", title: "A", visibility: "private", shareMode: "local", authorityNodeId: "node_1" } },
        { op: "conversation.put", idem: "c_imm_2", record: { id: "conv_b", kind: "direct", title: "B", visibility: "private", shareMode: "local", authorityNodeId: "node_1" } },
        {
          op: "message.post",
          idem: "m_imm_1",
          record: {
            id: "msg_imm_1", conversationId: "conv_a", actorId: "a1", originNodeId: "node_1",
            class: "agent", body: "initial preview", visibility: "private", policy: "durable", createdAt: 100,
          },
        },
      ]);

      // Reject moving existing message to another conversation (even with allowExistingId: true).
      try {
        kernel.writer.commit({
          op: "message.post",
          idem: "m_imm_move",
          allowExistingId: true,
          record: {
            id: "msg_imm_1", conversationId: "conv_b", actorId: "a1", originNodeId: "node_1",
            class: "agent", body: "moved", visibility: "private", policy: "durable", createdAt: 101,
          },
        });
        expect.unreachable("moving message between conversations must fail");
      } catch (err) {
        expect((err as SpineError).status).toBe(409);
        expect((err as SpineError).code).toBe("immutable_conversation");
      }

      // Updating the latest message in the SAME conversation refreshes conversation.previewText atomically.
      kernel.writer.commit({
        op: "message.post",
        idem: "m_imm_edit",
        allowExistingId: true,
        record: {
          id: "msg_imm_1", conversationId: "conv_a", actorId: "a1", originNodeId: "node_1",
          class: "agent", body: "refreshed preview text", visibility: "private", policy: "durable", createdAt: 102,
        },
      });
      expect(kernel.reader.get("conversation", "conv_a").record?.previewText).toBe("refreshed preview text");

      // SQLite CHECK constraint rejects non-hex 64-char sha256, embedded-NUL sha256, AND NULL inline body.
      expect(() => {
        kernel.writer.db.query(
          "INSERT INTO message (conversation_id, seq, id, actor_id, origin_node_id, msg_class, body, body_ref_only, body_blob_sha256, body_bytes, visibility, policy, created_at, rev, data_json) VALUES ('conv_a', 999, 'bad_chk', 'a1', 'n1', 'agent', NULL, 1, ?1, 10, 'private', 'durable', 1, 1, '{}')",
        ).run("z".repeat(64));
      }).toThrow();
      expect(() => {
        kernel.writer.db.query(
          "INSERT INTO message (conversation_id, seq, id, actor_id, origin_node_id, msg_class, body, body_ref_only, body_blob_sha256, body_bytes, visibility, policy, created_at, rev, data_json) VALUES ('conv_a', 1001, 'bad_nul_sha', 'a1', 'n1', 'agent', NULL, 1, ?1, 10, 'private', 'durable', 1, 1, '{}')",
        ).run(`${"a".repeat(64)}\u0000z`);
      }).toThrow();
      expect(() => {
        kernel.writer.db.query(
          "INSERT INTO message (conversation_id, seq, id, actor_id, origin_node_id, msg_class, body, body_ref_only, body_blob_sha256, body_bytes, visibility, policy, created_at, rev, data_json) VALUES ('conv_a', 1000, 'bad_inline_null', 'a1', 'n1', 'agent', NULL, 0, NULL, 0, 'private', 'durable', 1, 1, '{}')",
        ).run();
      }).toThrow();

      // Valid stored blob referenced with mismatched bodyRef.bytes -> 400 invalid_command.
      const storedBlob = kernel.blobs.writeUtf8("exact-blob-content");
      try {
        kernel.writer.commit({
          op: "message.post",
          idem: "m_bad_blob_size",
          record: {
            id: "msg_bad_blob_size", conversationId: "conv_a", actorId: "a1", originNodeId: "node_1",
            class: "agent", body: null, bodyRef: { refOnly: true, bytes: storedBlob.bytes + 99, sha256: storedBlob.sha256 },
            visibility: "private", policy: "durable", createdAt: 199,
          },
        });
        expect.unreachable("mismatched bodyRef.bytes must be rejected");
      } catch (err) {
        expect((err as SpineError).status).toBe(400);
        expect((err as SpineError).code).toBe("invalid_command");
      }

      // Strict message.bodyRef validation: inline string + bodyRef (even string "xyz") or refOnly !== true -> 400 invalid_command.
      for (const badMsg of [
        {
          op: "message.post", idem: "m_inline_str_ref",
          record: {
            id: "msg_b1", conversationId: "conv_a", actorId: "a1", originNodeId: "node_1",
            class: "agent", body: "hello", bodyRef: "xyz", visibility: "private", policy: "durable", createdAt: 201,
          },
        },
        {
          op: "message.post", idem: "m_inline_obj_ref",
          record: {
            id: "msg_b2", conversationId: "conv_a", actorId: "a1", originNodeId: "node_1",
            class: "agent", body: "hello", bodyRef: { refOnly: true, bytes: storedBlob.bytes, sha256: storedBlob.sha256 },
            visibility: "private", policy: "durable", createdAt: 202,
          },
        },
        {
          op: "message.post", idem: "m_null_ref_false",
          record: {
            id: "msg_b3", conversationId: "conv_a", actorId: "a1", originNodeId: "node_1",
            class: "agent", body: null, bodyRef: { refOnly: false, bytes: storedBlob.bytes, sha256: storedBlob.sha256 },
            visibility: "private", policy: "durable", createdAt: 203,
          },
        },
      ]) {
        try {
          kernel.writer.commit(badMsg as never);
          expect.unreachable("invalid bodyRef combination must throw 400");
        } catch (err) {
          expect((err as SpineError).status).toBe(400);
          expect((err as SpineError).code).toBe("invalid_command");
        }
      }

      // Unambiguous member composite ID: ["a", "b\0c"] vs ["a\0b", "c"] NEVER collide across writes, reads, or changes().
      const memA = kernel.writer.commit({
        op: "member.put",
        idem: "mem_nul_a",
        record: { conversationId: "a", actorId: "b\u0000c", readSeq: 1, lastReadAt: 100 },
      });
      const memB = kernel.writer.commit({
        op: "member.put",
        idem: "mem_nul_b",
        record: { conversationId: "a\u0000b", actorId: "c", readSeq: 2, lastReadAt: 200 },
      });
      expect(memA.id).not.toBe(memB.id);
      expect(memA.rev).toBe(1);
      expect(memB.rev).toBe(1);
      expect(kernel.reader.get("member", memberCompositeId("a", "b\u0000c")).record?.readSeq).toBe(1);
      expect(kernel.reader.get("member", memberCompositeId("a\u0000b", "c")).record?.readSeq).toBe(2);
      // Legacy colon fallback must reject embedded NUL bytes (never resolve "a\0b:c" to ["a\0b", "c"]).
      expect(splitMemberCompositeId("a\u0000b:c")).toBeNull();
      expect(kernel.reader.get("member", "a\u0000b:c").record).toBeNull();
      const memChanges = kernel.reader.changes({ after: memA.seq - 1, limit: 10 });
      expect(memChanges.changes).toHaveLength(2);
      expect(memChanges.changes.map((c) => c.id)).toEqual([memA.id, memB.id]);

      // Missing blob reference (valid 64-hex sha256 that does not exist on disk) -> 400 missing_blob.
      try {
        kernel.writer.commit({
          op: "message.post",
          idem: "m_missing_blob",
          record: {
            id: "msg_missing_blob", conversationId: "conv_a", actorId: "a1", originNodeId: "node_1",
            class: "agent", body: null, bodyRef: { refOnly: true, bytes: 123, sha256: "a".repeat(64) },
            visibility: "private", policy: "durable", createdAt: 200,
          },
        });
        expect.unreachable("missing blob must be rejected");
      } catch (err) {
        expect((err as SpineError).status).toBe(400);
        expect((err as SpineError).code).toBe("missing_blob");
      }

      // Rollback cleanup: newly written >64 KiB blob is unlinked if the SQLite tx rolls back!
      const uniqueOversizedBody = "R".repeat(SPINE_INLINE_BODY_LIMIT_BYTES + 1024) + "_rollback_unique";
      const expectedSha = new Bun.CryptoHasher("sha256").update(uniqueOversizedBody).digest("hex");
      expect(() => kernel.writer.commitBatch([
        {
          op: "message.post",
          idem: "m_rb_blob",
          record: {
            id: "msg_rb_blob", conversationId: "conv_a", actorId: "a1", originNodeId: "node_1",
            class: "agent", body: uniqueOversizedBody, visibility: "private", policy: "durable", createdAt: 300,
          },
        },
        // Trigger tx rollback via immutable_conversation on second command in same batch.
        {
          op: "message.post",
          idem: "m_rb_fail",
          allowExistingId: true,
          record: {
            id: "msg_imm_1", conversationId: "conv_b", actorId: "a1", originNodeId: "node_1",
            class: "agent", body: "fail", visibility: "private", policy: "durable", createdAt: 301,
          },
        },
      ])).toThrow(SpineError);
      expect(kernel.blobs.has(expectedSha)).toBe(false);

      // Inline record > 64 KiB via metadata (no external blob) emits refOnly WITHOUT a fake sha256 in changes().
      const metaBig = kernel.writer.commit({
        op: "actor.put",
        idem: "a_meta_big",
        record: { id: "actor_meta_big", kind: "agent", displayName: "Big", metadata: { blob: "m".repeat(70_000) } },
      });
      const metaChanges = kernel.reader.changes({ after: metaBig.seq - 1, limit: 10 });
      expect(metaChanges.changes).toHaveLength(1);
      const refRec = metaChanges.changes[0]!.record as { refOnly: boolean; bytes: number; sha256?: string };
      expect(refRec.refOnly).toBe(true);
      expect(refRec.bytes).toBeGreaterThanOrEqual(70_000);
      expect(refRec.sha256).toBeUndefined();

      // Oversized single record (> 256 KiB) in list() NEVER bypasses wire cap — throws 422 record_too_large.
      kernel.writer.commit({
        op: "node.put",
        idem: "n_huge_280k",
        record: { id: "node_huge", meshId: "m", name: "Huge", advertiseScope: "local", hugeMeta: "\"\n".repeat(140_000) },
      });
      try {
        kernel.reader.list("node", {}, { limit: 10, maxBytes: SPINE_MAX_PAGE_BYTES });
        expect.unreachable("single >256 KiB record must not breach wire cap");
      } catch (err) {
        expect((err as SpineError).status).toBe(422);
        expect((err as SpineError).code).toBe("record_too_large");
      }

      // Exact 262,144 vs 262,145 byte boundary with hasMore=false (5-byte "false" vs 4-byte "true"):
      // Craft a single show record whose full serialized list envelope equals 262,144 bytes vs 262,145 bytes.
      const baseHead = kernel.reader.head();
      const emptyShowEnvelope = Buffer.byteLength(
        JSON.stringify({ collection: "show", items: [], nextCursor: null, hasMore: false, head: baseHead }),
        "utf8",
      );
      const sampleShow = { id: "sh_exact_256k", actorId: "a1", title: "T", kind: "diff", pad: "" };
      const sampleShowBytes = Buffer.byteLength(JSON.stringify(sampleShow), "utf8");
      // Account for head.seq advancing by 1 (same digit count or +1): measure exact fit.
      const padLen = SPINE_MAX_PAGE_BYTES - emptyShowEnvelope - sampleShowBytes;
      kernel.writer.commit({
        op: "show.put",
        idem: "sh_exact_fit",
        record: { ...sampleShow, pad: "p".repeat(Math.max(0, padLen - 2)) },
      });
      const exactPage = kernel.reader.list("show", {}, { limit: 10, maxBytes: SPINE_MAX_PAGE_BYTES });
      const exactWire = Buffer.byteLength(JSON.stringify({
        collection: exactPage.collection,
        items: exactPage.items,
        nextCursor: exactPage.nextCursor,
        hasMore: exactPage.hasMore,
        head: exactPage.head,
      }), "utf8");
      expect(exactWire).toBeLessThanOrEqual(SPINE_MAX_PAGE_BYTES);

      // Adding a 2-byte larger pad pushes the exact wire envelope over 262,144 -> must throw 422 (never emit 262,145!).
      kernel.writer.commit({
        op: "show.put",
        idem: "sh_exact_over",
        record: { ...sampleShow, pad: "p".repeat(padLen + 10) },
      });
      expect(() => kernel.reader.list("show", {}, { limit: 10, maxBytes: SPINE_MAX_PAGE_BYTES })).toThrow(SpineError);

      // Strict unsupported filter combinations rejected with 400 unindexed_filter (never silently ignored).
      for (const [coll, filter] of [
        ["grant", { kind: "workload" }],
        ["grant", { subjectId: "a1", kind: "workload" }],
        ["delivery", { targetId: "a1", messageId: "m1" }],
        ["delivery", { invocationId: "inv_1", status: "queued" }],
      ] as Array<[SpineCollection, Record<string, unknown>]>) {
        try {
          kernel.reader.list(coll, filter);
          expect.unreachable(`${coll} ${JSON.stringify(filter)} should throw 400`);
        } catch (err) {
          expect((err as SpineError).status).toBe(400);
          expect((err as SpineError).code).toBe("unindexed_filter");
        }
      }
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

  test("Proxy-instrumented 100% live SQL audit proves every executed statement is inventoried and passes EQP+VDBE", () => {
    const kernel = openSpineKernel({ dbPath: ":memory:", nodeId: "node_proxy" });
    try {
      const capturedSql = new Set<string>();
      const rawDb = kernel.writer.db;
      const proxiedDb = new Proxy(rawDb, {
        get(target, prop, receiver) {
          if (prop === "query") {
            return (sql: string) => {
              if (!sql.startsWith("EXPLAIN ")) capturedSql.add(sql);
              return target.query(sql);
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      // Install outer Proxy on BOTH writer and reader handles (Bun SQLite ignores direct `.query = ...`).
      (kernel.writer as unknown as { db: typeof rawDb }).db = proxiedDb;
      (kernel.reader as unknown as { readers: Array<typeof rawDb> }).readers = [proxiedDb];

      // Exercise ALL 19 command ops + edit-latest + gc + compact + head + get + all list shapes + changes.
      kernel.writer.commitBatch([
        { op: "node.put", idem: "p_n1", record: { id: "n1", meshId: "m", name: "N1", advertiseScope: "local" } },
        { op: "node.put", idem: "p_n2", record: { id: "n2", meshId: "m", name: "N2", advertiseScope: "local" } },
        { op: "node.del", idem: "p_nd", id: "n2" },
        { op: "actor.put", idem: "p_a1", record: { id: "a1", kind: "agent", displayName: "A1", handle: "h1", authorityNodeId: "n1" } },
        { op: "actor.put", idem: "p_a2", record: { id: "a2", kind: "agent", displayName: "A2" } },
        { op: "actor.del", idem: "p_ad", id: "a2" },
        { op: "endpoint.put", idem: "p_e1", record: { id: "e1", actorId: "a1", nodeId: "n1", transport: "structured", state: "active", leaseUntil: 5000 } },
        { op: "endpoint.put", idem: "p_e2", record: { id: "e2", actorId: "a1", nodeId: "n1", transport: "structured", state: "active", leaseUntil: 100 } },
        { op: "endpoint.put", idem: "p_e3", record: { id: "e3", actorId: "a1", nodeId: "n1", transport: "structured", state: "active" } },
        { op: "endpoint.del", idem: "p_ed", id: "e3" },
        { op: "conversation.put", idem: "p_c1", record: { id: "c1", kind: "direct", title: "C1", visibility: "private", shareMode: "local", authorityNodeId: "n1" } },
        { op: "conversation.put", idem: "p_c2", record: { id: "c2", kind: "direct", title: "C2", visibility: "private", shareMode: "local", authorityNodeId: "n1" } },
        { op: "member.put", idem: "p_mb1", record: { conversationId: "c1", actorId: "a1", readSeq: 0, lastReadAt: 100 } },
        { op: "member.put", idem: "p_mb2", record: { conversationId: "c2", actorId: "a1", readSeq: 0, lastReadAt: 100 } },
        { op: "member.del", idem: "p_mbd", conversationId: "c2", actorId: "a1" },
        { op: "message.post", idem: "p_m1", record: { id: "m1", conversationId: "c1", actorId: "a1", originNodeId: "n1", class: "agent", body: "one", visibility: "private", policy: "durable", createdAt: 100 } },
        { op: "message.post", idem: "p_m2", record: { id: "m2", conversationId: "c1", actorId: "a1", originNodeId: "n1", class: "agent", body: "two", visibility: "private", policy: "durable", createdAt: 101 } },
        { op: "message.post", idem: "p_m2_edit", allowExistingId: true, record: { id: "m2", conversationId: "c1", actorId: "a1", originNodeId: "n1", class: "agent", body: "two edited", visibility: "private", policy: "durable", createdAt: 102 } },
        { op: "invocation.create", idem: "p_i1", record: { messageId: "m1", id: "i1", requesterId: "a1", requesterNodeId: "n1", targetActorId: "a1", parentId: "i0", conversationId: "c1", action: "execute", task: "t", createdAt: 100 } },
        { op: "flight.put", idem: "p_f1", record: { id: "f1", invocationId: "i1", requesterId: "a1", targetActorId: "a1", state: "running", updatedAt: 100 } },
        { op: "delivery.put", idem: "p_d1", record: { id: "d1", messageId: "m1", invocationId: "i1", targetId: "a1", transport: "structured", status: "queued", updatedAt: 100 } },
        { op: "delivery.claim", idem: "p_dc", id: "d1", leaseOwner: "w1", leaseExpiresAt: 500, now: 100 },
        { op: "delivery.settle", idem: "p_ds", id: "d1", expectedGeneration: 1, leaseOwner: "w1", status: "delivered" },
        { op: "decision.put", idem: "p_dec1", record: { id: "dec1", kind: "permission", status: "pending", flightId: "f1", decidedWithoutOperator: true, decidedAt: 100, createdAt: 100 } },
        { op: "grant.put", idem: "p_g1", record: { id: "g1", kind: "workload", subjectId: "a1", scope: "read", status: "active", issuedAt: 100 } },
        { op: "show.put", idem: "p_s1", record: { id: "s1", conversationId: "c1", actorId: "a1", title: "S", kind: "diff", createdAt: 100 } },
        { op: "quota.record", idem: "p_q1", record: { id: "q1", providerId: "prov1", scope: "win", observedAt: 100 } },
      ]);

      kernel.writer.gcExpiredEndpoints(200);
      kernel.writer.compactLog(2);
      kernel.writer.pruneExpiredReceipts({ now: Date.now() });
      const requestLedger = new SpineRequestLedger(kernel.writer);
      const requestKey = { requesterId: "a1", requestId: "req_audit", operation: "deliver" };
      void requestLedger.save(requestKey, { fingerprint: "f", body: "{}" });
      requestLedger.read(requestKey);
      kernel.writer.getJournalSyncJson();
      kernel.writer.setJournalSyncJson(null);
      const auditMirror = kernel.createShadowMirror();
      const auditBatch = auditMirror.beginBatch({ idemPrefix: "audit_wm", startEntryIndex: 0 });
      auditBatch.appendFrame([{
        kind: "binding.upsert",
        binding: {
          id: "b_audit",
          conversationId: "c1",
          platform: "local",
          mode: "bidirectional",
          externalChannelId: "ch1",
        },
      }]);
      auditMirror.commitBatch(auditBatch);

      // Exercise head, hasReceipt, getShadowWatermark, get across ALL 13 collections, changes, and every indexed list filter on page 1 + cursor page 2.
      kernel.reader.head();
      expect(kernel.reader.hasReceipt("node.put", "p_n1")).toBe(true);
      expect(kernel.reader.hasReceipt("node.put", "missing_idem")).toBe(false);
      expect(kernel.reader.getShadowWatermark("audit_wm")).toBe(1);
      expect(kernel.reader.getShadowWatermark("missing_wm")).toBeNull();
      expect(kernel.reader.listConversationParticipantsPage("", 500).length).toBeGreaterThanOrEqual(2);
      expect(kernel.reader.listMemberActorIdsPage("c1", "", 500)).toEqual(["a1"]);
      for (const coll of SPINE_COLLECTIONS) {
        const id = coll === "member" ? memberCompositeId("c1", "a1") : "x1";
        kernel.reader.get(coll, id);
      }

      const curId = encodeSpineCursorForAudit(["id_cursor"]);
      const curTuple = encodeSpineCursorForAudit([1000, "id_cursor"]);
      const curMember = encodeSpineCursorForAudit(["c1", "a1"]);
      const curSeq = encodeSpineCursorForAudit([1000]);
      const curMsgGlobal = encodeSpineCursorForAudit(["c1", 1000]);

      const allListVariants: Array<[SpineCollection, Record<string, unknown>, string | null]> = [
        ["work", {}, curTuple], ["work", { projectId: "p" }, curTuple], ["work", { status: "open" }, curTuple], ["work", { conversationId: "c1" }, curTuple],
        ["work_event", {}, curTuple], ["work_event", { workId: "w1" }, curTuple],
        ["node", {}, curId],
        ["actor", {}, curId], ["actor", { kind: "agent" }, curId], ["actor", { handle: "h1" }, curId], ["actor", { authorityNodeId: "n1" }, curId],
        ["endpoint", {}, curId], ["endpoint", { actorId: "a1" }, curId], ["endpoint", { nodeId: "n1" }, curId], ["endpoint", { state: "active" }, curId], ["endpoint", { expiredBefore: 200 }, curTuple],
        ["conversation", {}, curTuple], ["conversation", { kind: "direct" }, curTuple],
        ["member", {}, curMember], ["member", { conversationId: "c1" }, curId], ["member", { actorId: "a1" }, curId], ["member", { conversationId: "c1", actorId: "a1" }, null],
        ["message", {}, curMsgGlobal], ["message", { conversationId: "c1" }, curSeq], ["message", { actorId: "a1" }, curSeq],
        ["invocation", {}, curTuple], ["invocation", { requesterId: "a1" }, curTuple], ["invocation", { targetActorId: "a1" }, curTuple], ["invocation", { parentId: "i0" }, curTuple], ["invocation", { conversationId: "c1" }, curTuple],
        ["flight", {}, curTuple], ["flight", { invocationId: "i1" }, curTuple], ["flight", { state: "running" }, curTuple], ["flight", { targetActorId: "a1" }, curTuple], ["flight", { targetActorId: "a1", state: "running" }, curTuple],
        ["delivery", {}, curTuple], ["delivery", { status: "queued" }, curTuple], ["delivery", { targetId: "a1" }, curTuple], ["delivery", { targetId: "a1", status: "queued" }, curTuple], ["delivery", { invocationId: "i1" }, curId], ["delivery", { messageId: "m1" }, curId],
        ["decision", {}, curTuple], ["decision", { status: "pending" }, curTuple], ["decision", { flightId: "f1" }, curTuple], ["decision", { decidedWithoutOperator: true }, curTuple],
        ["grant", {}, curId], ["grant", { subjectId: "a1" }, curId], ["grant", { status: "active" }, curId], ["grant", { subjectId: "a1", status: "active" }, curId], ["grant", { kind: "workload", status: "active" }, curId],
        ["show", {}, curTuple], ["show", { conversationId: "c1" }, curTuple],
        ["quota_observation", {}, curTuple], ["quota_observation", { providerId: "prov1" }, curTuple],
      ];
      for (const [coll, filter, beforeCur] of allListVariants) {
        kernel.reader.list(coll, filter, { limit: 10 });
        if (beforeCur) kernel.reader.list(coll, filter, { before: beforeCur, limit: 10 });
      }
      kernel.reader.changes({ after: 2, limit: 50 });
      // After the change read: one retention step moves min_retained_seq past it.
      expect(kernel.writer.compactLogRetention({ cutoff: Number.MAX_SAFE_INTEGER, limit: 1 }).examined).toBe(1);
      // One delivery retention walk: a finished delivery goes, with its tombstone.
      kernel.writer.commit({ op: "delivery.put", idem: "p_d_done", record: { id: "d_done", targetId: "a1", transport: "structured", status: "completed", updatedAt: 100 } });
      expect(kernel.writer.pruneTerminalDeliveries({ cutoff: 200, now: 200 }).deleted).toBeGreaterThanOrEqual(1);
      // One receipt compaction walk. No receipt copy is stored here, so it only pages.
      expect(kernel.writer.compactInvocationReceipts({ now: 200 }).deleted).toBe(0);
      // New rows hold one body copy and a short key, so these walks only page too.
      expect(kernel.writer.compactMessageBodies({ now: 200 }).deleted).toBe(0);
      expect(kernel.writer.compactLogKeys().deleted).toBe(0);

      // Non-vacuous check: outer Proxy MUST have captured all live statements (> 100 distinct SQL strings).
      expect(capturedSql.size).toBeGreaterThanOrEqual(100);

      const inventory = buildSpineLiveSqlInventory({ now: 200, conversationId: "c1" });
      const inventoriedSql = new Set(inventory.map((e) => e.sql));

      // Bidirectional equality between live captured SQL and authoritative audit inventory!
      const uncovered = [...capturedSql].filter((sql) => !inventoriedSql.has(sql));
      const staleInInventory = [...inventoriedSql].filter((sql) => !capturedSql.has(sql));
      expect(uncovered).toEqual([]);
      expect(staleInInventory).toEqual([]);

      // Restore raw handles and assert EVERY single statement passes EQP+VDBE with 0 violations!
      (kernel.writer as unknown as { db: typeof rawDb }).db = rawDb;
      (kernel.reader as unknown as { readers: Array<typeof rawDb> }).readers = [rawDb];
      for (const entry of inventory) {
        const audit = kernel.reader.auditQuery(entry.sql, entry.params);
        if (entry.name === "writer.rev_log") {
          expect(audit.details.join(" ")).toContain("SEARCH log USING COVERING INDEX");
        }
        expect({ name: entry.name, passed: audit.passed, violations: audit.violations }).toEqual({
          name: entry.name,
          passed: true,
          violations: [],
        });
      }
    } finally {
      kernel.close();
    }
  });
});
