import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertZeroFullScans,
  auditQueryPlans,
  BENCH_ANCHOR_NOW_MS,
  formatSpineGateReport,
  initSpineBenchSchema,
  INLINE_BODY_MAX_BYTES,
  inspectQueryPlan,
  MAX_PAGE_RESPONSE_BYTES,
  MAX_SAFE_SEQ,
  openSpineBenchDb,
  runSpineGate,
  seedTortureFixture,
  SPINE_BENCH_PRESETS,
  SPINE_READ_SQL,
  SpineBenchQueries,
  WireBudgetExceededError,
} from "./index.js";

function withTempDir<T>(prefix: string, fn: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("Wave 0 spine torture fixture and gate:spine harness", () => {
  test("seeded fixture generation is 100% deterministic across independent runs", () => {
    const runOnce = (seed: number) =>
      withTempDir("scout-spine-det-", (dir) => {
        const db = openSpineBenchDb(join(dir, "spine.sqlite"));
        try {
          initSpineBenchSchema(db, {
            storeId: "store-det",
            storeEpoch: 1,
            nodeId: "node-000",
            createdAt: BENCH_ANCHOR_NOW_MS,
          });
          const manifest = seedTortureFixture(db, join(dir, "blobs"), {
            scale: "smoke",
            seed,
          });
          const tail = db
            .query<{ seq: number; coll: string; id: string; ts: number }>(
              "SELECT seq, coll, id, ts FROM log ORDER BY seq DESC LIMIT 20",
            )
            .all();
          return { manifest, tail };
        } finally {
          db.close();
        }
      });

    const first = runOnce(20261213);
    const second = runOnce(20261213);
    const differentSeed = runOnce(999999);

    expect(first.manifest.digestSha256).toBe(second.manifest.digestSha256);
    expect(first.manifest.counts).toEqual(second.manifest.counts);
    expect(first.manifest.tortureShapes).toEqual(second.manifest.tortureShapes);
    expect(first.manifest.finalSeq).toBe(second.manifest.finalSeq);
    expect(first.tail).toEqual(second.tail);

    expect(differentSeed.manifest.digestSha256).not.toBe(first.manifest.digestSha256);
  });

  test("smoke fixture produces every required torture shape and preserves Hard Kernel invariants", () => {
    withTempDir("scout-spine-shapes-", (dir) => {
      const dbPath = join(dir, "spine.sqlite");
      const blobDir = join(dir, "blobs");
      const db = openSpineBenchDb(dbPath);
      try {
        initSpineBenchSchema(db, {
          storeId: "store-shapes",
          storeEpoch: 1,
          nodeId: "node-000",
          createdAt: BENCH_ANCHOR_NOW_MS,
        });
        const manifest = seedTortureFixture(db, blobDir, {
          scale: "smoke",
          seed: 20261213,
        });
        const preset = SPINE_BENCH_PRESETS.smoke;

        // 1. Recent-burst 24h flood
        expect(manifest.tortureShapes.recent24hBodyBytes).toBeGreaterThan(preset.recent24hMinBytes);

        // 2. Hot mega-thread
        expect(manifest.counts.hotThreadMessages).toBe(preset.hotThreadMessages);
        const hotCount = db
          .query<{ c: number }>(
            "SELECT COUNT(*) AS c FROM message WHERE conversation_id = ?",
          )
          .get(manifest.hotConversationId)?.c;
        expect(hotCount).toBe(preset.hotThreadMessages);

        // 3. Actor/endpoint churn with 60% expired leases
        expect(manifest.counts.actors).toBe(preset.actors);
        expect(manifest.counts.endpoints).toBe(preset.endpoints);
        expect(manifest.tortureShapes.expiredEndpointRatio).toBeCloseTo(0.6, 2);

        // 4. Clock skew inversions vs strictly monotonic gapless log seq
        expect(manifest.tortureShapes.clockSkewedMessages).toBeGreaterThan(100);
        expect(manifest.tortureShapes.clockSkewInversions).toBeGreaterThan(100);
        const seqStats = db
          .query<{ cnt: number; minSeq: number; maxSeq: number }>(
            "SELECT COUNT(*) AS cnt, MIN(seq) AS minSeq, MAX(seq) AS maxSeq FROM log",
          )
          .get()!;
        expect(seqStats.minSeq).toBe(1);
        expect(seqStats.maxSeq).toBe(seqStats.cnt);

        // 5. Oversized bodies (> 64 KiB) stored as content-addressed external blobs (`body_ref_only = 1`)
        expect(manifest.counts.oversizedMessages).toBe(preset.oversizedSizesBytes.length);
        expect(manifest.tortureShapes.oversizedMinBytes).toBeGreaterThan(INLINE_BODY_MAX_BYTES);
        for (const msgId of manifest.samples.oversizedMessageIds) {
          const row = db
            .query<{ body: string | null; body_bytes: number; body_sha256: string | null; body_ref_only: number }>(
              "SELECT body, body_bytes, body_sha256, body_ref_only FROM message WHERE id = ?",
            )
            .get(msgId)!;
          expect(row.body_ref_only).toBe(1);
          expect(row.body).toBeNull();
          expect(row.body_bytes).toBeGreaterThan(INLINE_BODY_MAX_BYTES);
          expect(row.body_sha256).toBeTruthy();
          const blobPath = join(blobDir, row.body_sha256!.slice(0, 2), row.body_sha256!);
          expect(existsSync(blobPath)).toBe(true);
          expect(statSync(blobPath).size).toBe(row.body_bytes);
        }

        // 6. Multi-flight invocation retries, deliveries, decisions, grants, and idempotent duplicates
        expect(manifest.counts.multiFlightInvocations).toBeGreaterThan(0);
        expect(manifest.counts.flights).toBeGreaterThan(manifest.counts.invocations);
        expect(manifest.counts.deliveries).toBe(preset.deliveries);
        expect(manifest.counts.decisions).toBe(preset.decisions);
        expect(manifest.counts.grants).toBe(preset.grants);
        expect(manifest.counts.duplicateReplaysChecked).toBe(preset.duplicateCommands);
        expect(manifest.counts.duplicateRowsAdded).toBe(0);

        // 7. Thread page payload stays <= 256 KiB even on the hot thread
        const queries = new SpineBenchQueries(db);
        const page = queries.readThreadPageJson(manifest.hotConversationId, Number.MAX_SAFE_INTEGER, 50);
        expect(page.count).toBeGreaterThan(0);
        expect(page.bytes).toBeLessThanOrEqual(MAX_PAGE_RESPONSE_BYTES);
      } finally {
        db.close();
      }
    });
  });

  test("EXPLAIN QUERY PLAN detector passes all indexed spine queries and catches intentional bad queries", () => {
    withTempDir("scout-spine-explain-", (dir) => {
      const db = openSpineBenchDb(join(dir, "spine.sqlite"));
      try {
        initSpineBenchSchema(db, {
          storeId: "store-explain",
          storeEpoch: 1,
          nodeId: "node-000",
          createdAt: BENCH_ANCHOR_NOW_MS,
        });
        const manifest = seedTortureFixture(db, join(dir, "blobs"), {
          scale: "smoke",
          seed: 42,
        });
        const queries = new SpineBenchQueries(db);
        const firstReceipt = manifest.samples.receipts[0]!;

        // All canonical spine read queries must pass with zero violations.
        const goodReport = assertZeroFullScans(
          db,
          queries.indexedReadQueries({
            conversationId: manifest.hotConversationId,
            messageId: manifest.samples.messageIds[0]!,
            actorId: manifest.samples.actorIds[0]!,
            flightId: manifest.samples.flightIds[0]!,
            invocationId: manifest.samples.invocationIds[0]!,
            requesterId: firstReceipt.requesterId,
            requestId: firstReceipt.requestId,
            idem: firstReceipt.idem,
            afterSeq: 100,
            nowMs: manifest.anchorNowMs,
          }),
        );
        expect(goodReport.passed).toBe(true);
        expect(goodReport.violationCount).toBe(0);
        expect(goodReport.checkedCount).toBeGreaterThanOrEqual(12);

        // Intentional bad query #1: unindexed filter causing full table scan
        const badScan = inspectQueryPlan(db, {
          name: "bad_unindexed_actor_scan",
          sql: "SELECT id, body FROM message WHERE actor_id = ? LIMIT 50",
          params: ["actor-operator"],
        });
        expect(badScan.passed).toBe(false);
        expect(badScan.violations.some((v) => v.kind === "full_table_scan")).toBe(true);

        // Intentional bad query #2: unindexed ORDER BY causing temp B-tree sort
        const badSort = inspectQueryPlan(db, {
          name: "bad_unindexed_order_by",
          sql: "SELECT id, created_at FROM message ORDER BY created_at DESC LIMIT 50",
          params: [],
        });
        expect(badSort.passed).toBe(false);
        expect(badSort.violations.some((v) => v.kind === "temp_btree_sort")).toBe(true);

        // An ordered walk of a whole index is its own violation: refused by
        // default, and allowed only when the query asks for it and has a LIMIT.
        const walkSql = "SELECT id FROM conversation ORDER BY last_seq DESC, id ASC";
        const walk = inspectQueryPlan(db, { name: "walk_with_limit", sql: `${walkSql} LIMIT 20`, params: [] });
        expect(walk.details.some((detail) => /^SCAN conversation USING (COVERING )?INDEX/.test(detail))).toBe(true);
        expect(walk.passed).toBe(false);
        expect(walk.violations.map((v) => v.kind)).toEqual(["index_walk"]);

        const allowedWalk = inspectQueryPlan(db, {
          name: "allowed_walk_with_limit",
          sql: `${walkSql} LIMIT 20`,
          params: [],
          allowWalk: true,
        });
        expect(allowedWalk.passed).toBe(true);

        const unboundedWalk = inspectQueryPlan(db, {
          name: "allowed_walk_without_limit",
          sql: `${walkSql} -- LIMIT 20`,
          params: [],
          allowWalk: true,
        });
        expect(unboundedWalk.passed).toBe(false);
        expect(unboundedWalk.violations.map((v) => v.kind)).toEqual(["index_walk"]);
        expect(unboundedWalk.violations[0]!.detail).toContain("an allowed walk still needs a LIMIT");

        // allowWalk does not excuse a bare scan.
        const allowedWalkBareScan = inspectQueryPlan(db, {
          name: "allowed_walk_bare_scan",
          sql: "SELECT id, body FROM message WHERE actor_id = ? LIMIT 50",
          params: ["actor-operator"],
          allowWalk: true,
        });
        expect(allowedWalkBareScan.violations.some((v) => v.kind === "full_table_scan")).toBe(true);

        // assertZeroFullScans throws when given bad queries
        expect(() =>
          assertZeroFullScans(db, [
            {
              name: "bad_scan_assertion",
              sql: "SELECT id FROM message WHERE actor_id = ?",
              params: ["actor-operator"],
            },
          ]),
        ).toThrow(/zero-full-scan assertion failed/i);

        const audit = auditQueryPlans(db, [
          {
            name: "bad_scan_audit",
            sql: "SELECT id FROM message WHERE actor_id = ?",
            params: ["actor-operator"],
          },
        ]);
        expect(audit.passed).toBe(false);
        expect(audit.violationCount).toBeGreaterThan(0);
      } finally {
        db.close();
      }
    });
  });

  test("gate:spine passes cleanly at smoke scale and renders structured report with legacy comparison", async () => {
    // The gate measures process RSS. Isolate it from the rest of the test runner.
    const child = Bun.spawn([process.execPath, "-e", `
      import { runSpineGate } from "./gate-spine.ts";
      console.log(JSON.stringify(runSpineGate({
        scale: "smoke", seed: 20261213, includeLegacyBaseline: true,
        iterations: { reads: 120, writes: 60 },
      })));
    `], { cwd: import.meta.dir, stdout: "pipe", stderr: "pipe" });
    const [code, output, errors] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
    expect(code, errors).toBe(0);
    const report: ReturnType<typeof runSpineGate> = JSON.parse(output);
    expect(report.gates.filter(gate => !gate.passed)).toEqual([]);
    expect(report.queryPlans.passed).toBe(true);
    expect(report.metrics.threadPage50MaxBytes).toBeLessThanOrEqual(MAX_PAGE_RESPONSE_BYTES);
    expect(report.metrics.diskToPayloadRatio).toBeLessThanOrEqual(2.5);
    expect(report.metrics.appendDuplicateRowsAdded).toBe(0);
    expect(report.legacyBaseline).not.toBeNull();
    expect(report.legacyBaseline!.fullSnapshotBytes).toBeGreaterThan(MAX_PAGE_RESPONSE_BYTES);
    expect(report.legacyBaseline!.window24hSnapshotBytes).toBeGreaterThan(MAX_PAGE_RESPONSE_BYTES);

    const formatted = formatSpineGateReport(report);
    expect(formatted).toContain("Verdict: PASS");
    expect(formatted).toContain("EXPLAIN QUERY PLAN Audit");
    expect(formatted).toContain("Legacy InMemoryControlRuntime");
    expect(formatted).toContain("Hard Kernel Exit Gates:");
  });

  test("B1 regression: JSON-escaping expansion stays strictly <= 256 KiB across thread, conversation, and changes pages", () => {
    withTempDir("scout-spine-b1-", (dir) => {
      const db = openSpineBenchDb(join(dir, "spine.sqlite"));
      const blobDir = join(dir, "blobs");
      try {
        initSpineBenchSchema(db, {
          storeId: "store-b1",
          storeEpoch: 1,
          nodeId: "node-000",
          createdAt: BENCH_ANCHOR_NOW_MS,
        });
        db.query(
          `INSERT INTO conversation (id, kind, title, visibility, share_mode, authority_node_id, last_seq, last_message_id, last_message_at, message_count, preview_text, created_at, rev)
           VALUES ('conv-b1', 'channel', 'Escaping Thread', 'workspace', 'local', 'node-000', 0, NULL, ?, 0, '', ?, 1)`,
        ).run(BENCH_ANCHOR_NOW_MS, BENCH_ANCHOR_NOW_MS);

        const queries = new SpineBenchQueries(db, { blobDir });
        // Exact Codex counterexample: 63,000 UTF-8 bytes each, expanding to ~84 KiB when `\n` is JSON-escaped.
        const escapedBody = "é\n".repeat(21_000);
        expect(Buffer.byteLength(escapedBody, "utf8")).toBe(63_000);
        expect(Buffer.byteLength(escapedBody, "utf8")).toBeLessThanOrEqual(INLINE_BODY_MAX_BYTES);

        for (let i = 1; i <= 4; i += 1) {
          queries.appendMessageImmediate({
            requesterId: "actor-operator",
            requestId: `b1-req-${i}`,
            conversationId: "conv-b1",
            messageId: `msg-b1-${i}`,
            actorId: "actor-operator",
            originNodeId: "node-000",
            messageClass: "agent",
            body: escapedBody,
            createdAt: BENCH_ANCHOR_NOW_MS + i,
            commitTs: BENCH_ANCHOR_NOW_MS + i,
          });
        }

        // Thread page pagination must strictly obey <= 256 KiB and walk all 4 messages.
        const seenThreadIds: string[] = [];
        let beforeSeq: number | null = null;
        let pages = 0;
        while (pages < 10) {
          pages += 1;
          const page = queries.readThreadPageJson("conv-b1", beforeSeq, 50, MAX_PAGE_RESPONSE_BYTES);
          expect(page.bytes).toBe(Buffer.byteLength(page.json, "utf8"));
          expect(page.bytes).toBeLessThanOrEqual(MAX_PAGE_RESPONSE_BYTES);
          const parsed = JSON.parse(page.json) as { items: Array<{ id: string }>; nextBeforeSeq: number | null; hasMore: boolean };
          for (const item of parsed.items) {
            seenThreadIds.push(item.id);
          }
          if (!parsed.hasMore || parsed.nextBeforeSeq === null) break;
          beforeSeq = parsed.nextBeforeSeq;
        }
        expect(seenThreadIds).toEqual(["msg-b1-4", "msg-b1-3", "msg-b1-2", "msg-b1-1"]);

        // Changes catch-up must also strictly obey <= 256 KiB.
        const changesPage = queries.readChangesJson(0, 500, MAX_PAGE_RESPONSE_BYTES);
        expect(changesPage.bytes).toBe(Buffer.byteLength(changesPage.json, "utf8"));
        expect(changesPage.bytes).toBeLessThanOrEqual(MAX_PAGE_RESPONSE_BYTES);
        expect(() => JSON.parse(changesPage.json)).not.toThrow();

        // Conversation list must also enforce exact serialized UTF-8 byte cap.
        const escapedTitle = '"\n'.repeat(2_000);
        for (let i = 0; i < 60; i += 1) {
          db.query(
            `INSERT INTO conversation (id, kind, title, visibility, share_mode, authority_node_id, last_seq, last_message_id, last_message_at, message_count, preview_text, created_at, rev)
             VALUES (?, 'channel', ?, 'workspace', 'local', 'node-000', ?, NULL, ?, 1, ?, ?, 1)`,
          ).run(`conv-cap-${i}`, escapedTitle, 1_000 + i, BENCH_ANCHOR_NOW_MS, escapedTitle, BENCH_ANCHOR_NOW_MS);
        }
        const convPage = queries.readRecentConversationsJson(100, MAX_PAGE_RESPONSE_BYTES);
        expect(convPage.bytes).toBe(Buffer.byteLength(convPage.json, "utf8"));
        expect(convPage.bytes).toBeLessThanOrEqual(MAX_PAGE_RESPONSE_BYTES);
        expect(convPage.hasMore).toBe(true);
        expect(convPage.count).toBeGreaterThan(0);
        expect(convPage.count).toBeLessThan(61);

        // Caller maxBytes > 256 KiB (e.g. 500_000) must be clamped to hard 256 KiB ceiling.
        expect(queries.readThreadPageJson("conv-b1", null, 50, 500_000).bytes).toBeLessThanOrEqual(
          MAX_PAGE_RESPONSE_BYTES,
        );
        expect(queries.readRecentConversationsJson(100, 500_000).bytes).toBeLessThanOrEqual(
          MAX_PAGE_RESPONSE_BYTES,
        );
        expect(queries.readChangesJson(0, 500, 500_000).bytes).toBeLessThanOrEqual(
          MAX_PAGE_RESPONSE_BYTES,
        );

        // Oversized 270k-char conversationId envelope must throw WireBudgetExceededError.
        const hugeId = "x".repeat(270_000);
        expect(() => queries.readThreadPageJson(hugeId, null, 50, 500_000)).toThrow(
          WireBudgetExceededError,
        );

        // Oversized 270k-char actor/message IDs on first item must throw WireBudgetExceededError.
        db.query(
          `INSERT INTO conversation (id, kind, title, visibility, share_mode, authority_node_id, last_seq, last_message_id, last_message_at, message_count, preview_text, created_at, rev)
           VALUES ('conv-b1-huge-item', 'channel', 'Normal Title', 'workspace', 'local', 'node-000', 100, NULL, ?, 1, '', ?, 1)`,
        ).run(BENCH_ANCHOR_NOW_MS, BENCH_ANCHOR_NOW_MS);
        queries.appendMessageImmediate({
          requesterId: "actor-operator",
          requestId: "b1-huge-actor",
          conversationId: "conv-b1-huge-item",
          messageId: hugeId,
          actorId: hugeId,
          originNodeId: "node-000",
          messageClass: "agent",
          body: "short",
          createdAt: BENCH_ANCHOR_NOW_MS + 100,
          commitTs: BENCH_ANCHOR_NOW_MS + 100,
        });
        expect(() =>
          queries.readThreadPageJson("conv-b1-huge-item", null, 50, 500_000),
        ).toThrow(WireBudgetExceededError);
        const hugeLogSeq = db
          .query<{ seq: number }>("SELECT seq FROM log WHERE id = ?")
          .get(hugeId)!.seq;
        expect(() => queries.readChangesJson(hugeLogSeq - 1, 50, 500_000)).toThrow(
          WireBudgetExceededError,
        );

        // Oversized 140k-newline conversation title (280k+ escaped JSON bytes) as first item must throw WireBudgetExceededError.
        const hugeNewlineTitle = "\n".repeat(140_000);
        db.query(
          `INSERT INTO conversation (id, kind, title, visibility, share_mode, authority_node_id, last_seq, last_message_id, last_message_at, message_count, preview_text, created_at, rev)
           VALUES ('conv-b1-huge-title', 'channel', ?, 'workspace', 'local', 'node-000', 99999999, NULL, ?, 1, '', ?, 1)`,
        ).run(hugeNewlineTitle, BENCH_ANCHOR_NOW_MS, BENCH_ANCHOR_NOW_MS);
        expect(() => queries.readRecentConversationsJson(100, 500_000)).toThrow(
          WireBudgetExceededError,
        );
      } finally {
        db.close();
      }
    });
  });

  test("B2 regression: oversized UTF-8 append (> 64 KiB) externalizes to content-addressed blob before commit", () => {
    withTempDir("scout-spine-b2-", (dir) => {
      const db = openSpineBenchDb(join(dir, "spine.sqlite"));
      const blobDir = join(dir, "blobs");
      try {
        initSpineBenchSchema(db, {
          storeId: "store-b2",
          storeEpoch: 1,
          nodeId: "node-000",
          createdAt: BENCH_ANCHOR_NOW_MS,
        });
        db.query(
          `INSERT INTO conversation (id, kind, title, visibility, share_mode, authority_node_id, last_seq, last_message_id, last_message_at, message_count, preview_text, created_at, rev)
           VALUES ('conv-b2', 'channel', 'Blob Boundary', 'workspace', 'local', 'node-000', 0, NULL, ?, 0, '', ?, 1)`,
        ).run(BENCH_ANCHOR_NOW_MS, BENCH_ANCHOR_NOW_MS);

        // Exact Codex counterexample: 32,768 'é' (2 bytes each) + 'x' = 65,537 UTF-8 bytes (> 65,536).
        const oversizedUtf8 = "é".repeat(32_768) + "x";
        expect(Buffer.byteLength(oversizedUtf8, "utf8")).toBe(65_537);

        // Appending oversized body without blobDir must fail explicitly rather than corrupting state.
        const queriesWithoutBlobDir = new SpineBenchQueries(db);
        expect(() =>
          queriesWithoutBlobDir.appendMessageImmediate({
            requesterId: "actor-operator",
            requestId: "b2-no-blob-dir",
            conversationId: "conv-b2",
            messageId: "msg-b2-fail",
            actorId: "actor-operator",
            originNodeId: "node-000",
            messageClass: "agent",
            body: oversizedUtf8,
            createdAt: BENCH_ANCHOR_NOW_MS,
            commitTs: BENCH_ANCHOR_NOW_MS,
          }),
        ).toThrow(/blobDir/i);

        const queries = new SpineBenchQueries(db, { blobDir });
        const appended = queries.appendMessageImmediate({
          requesterId: "actor-operator",
          requestId: "b2-req-1",
          conversationId: "conv-b2",
          messageId: "msg-b2-1",
          actorId: "actor-operator",
          originNodeId: "node-000",
          messageClass: "agent",
          body: oversizedUtf8,
          createdAt: BENCH_ANCHOR_NOW_MS,
          commitTs: BENCH_ANCHOR_NOW_MS,
        });

        expect(appended.deduplicated).toBe(false);
        expect(appended.bodyRefOnly).toBe(true);
        expect(appended.bodyBytes).toBe(65_537);
        expect(appended.bodySha256).toMatch(/^[0-9a-f]{64}$/);

        const stored = queries.readMessageById("msg-b2-1")!;
        expect(stored.body).toBeNull();
        expect(stored.body_ref_only).toBe(1);
        expect(stored.body_bytes).toBe(65_537);
        expect(stored.body_sha256).toBe(appended.bodySha256);

        const blobPath = join(blobDir, appended.bodySha256!.slice(0, 2), appended.bodySha256!);
        expect(existsSync(blobPath)).toBe(true);
        expect(readFileSync(blobPath, "utf8")).toBe(oversizedUtf8);

        // Changes catch-up emits refOnly: true with matching bodySha256.
        const changes = JSON.parse(queries.readChangesJson(0, 50).json) as {
          changes: Array<{ id: string; refOnly: boolean; record?: { bodySha256?: string; bodyBytes?: number } }>;
        };
        const entry = changes.changes.find((c) => c.id === "msg-b2-1")!;
        expect(entry.refOnly).toBe(true);
        expect(entry.record?.bodySha256).toBe(appended.bodySha256);
        expect(entry.record?.bodyBytes).toBe(65_537);
      } finally {
        db.close();
      }
    });
  });

  test("B3 regression: EQP rejects aliased AS constant / AS subquery scans and audits canonical SPINE_READ_SQL including deep cursor", () => {
    withTempDir("scout-spine-b3-", (dir) => {
      const db = openSpineBenchDb(join(dir, "spine.sqlite"));
      try {
        initSpineBenchSchema(db, {
          storeId: "store-b3",
          storeEpoch: 1,
          nodeId: "node-000",
          createdAt: BENCH_ANCHOR_NOW_MS,
        });
        const queries = new SpineBenchQueries(db);

        // Exact Codex counterexamples: table aliases named `constant` or `subquery`.
        const aliasConstant = inspectQueryPlan(db, {
          name: "alias_constant_scan",
          sql: "SELECT * FROM message AS constant WHERE actor_id = ?",
          params: ["1"],
        });
        expect(aliasConstant.passed).toBe(false);
        expect(aliasConstant.violations.some((v) => v.kind === "full_table_scan")).toBe(true);

        const aliasSubquery = inspectQueryPlan(db, {
          name: "alias_subquery_scan",
          sql: "SELECT * FROM message AS subquery WHERE actor_id = ?",
          params: ["1"],
        });
        expect(aliasSubquery.passed).toBe(false);
        expect(aliasSubquery.violations.some((v) => v.kind === "full_table_scan")).toBe(true);

        const wrappedSubquery = inspectQueryPlan(db, {
          name: "wrapped_subquery_scan",
          sql: "SELECT * FROM (SELECT id, actor_id FROM message) AS subquery WHERE actor_id = ?",
          params: ["1"],
        });
        expect(wrappedSubquery.passed).toBe(false);
        expect(wrappedSubquery.violations.some((v) => v.kind === "full_table_scan")).toBe(true);

        // Quoted spoofed aliases attempting to impersonate `SCAN CONSTANT ROW` or `USING INDEX ...`.
        const spoofedConstantRow = inspectQueryPlan(db, {
          name: "spoofed_quoted_constant_row",
          sql: 'SELECT * FROM message AS "constant row" WHERE actor_id = ?',
          params: ["1"],
        });
        expect(spoofedConstantRow.passed).toBe(false);
        expect(spoofedConstantRow.violations.some((v) => v.kind === "full_table_scan")).toBe(true);

        const spoofedFakeIndex = inspectQueryPlan(db, {
          name: "spoofed_quoted_fake_index",
          sql: 'SELECT * FROM message AS "m USING INDEX fake" WHERE actor_id = ?',
          params: ["1"],
        });
        expect(spoofedFakeIndex.passed).toBe(false);
        expect(spoofedFakeIndex.violations.some((v) => v.kind === "full_table_scan")).toBe(true);

        const spoofedRealIndex = inspectQueryPlan(db, {
          name: "spoofed_quoted_real_index",
          sql: 'SELECT * FROM message AS "m USING INDEX idx_message_id" WHERE actor_id = ?',
          params: ["1"],
        });
        expect(spoofedRealIndex.passed).toBe(false);
        expect(spoofedRealIndex.violations.some((v) => v.kind === "full_table_scan")).toBe(true);

        const spoofedReverseScan = inspectQueryPlan(db, {
          name: "spoofed_quoted_real_index_reverse",
          sql: 'SELECT * FROM message AS "m USING INDEX idx_message_id" WHERE actor_id = ? ORDER BY conversation_id DESC, seq DESC',
          params: ["1"],
        });
        expect(spoofedReverseScan.passed).toBe(false);
        expect(spoofedReverseScan.violations.some((v) => v.kind === "full_table_scan")).toBe(true);

        // Multi-DB schema-aware VDBE checks: sqlite_master, temp DB, and attached aux DB aliased as "constant row".
        db.exec("CREATE TEMP TABLE c (id INTEGER PRIMARY KEY, x TEXT);");
        db.exec('ATTACH DATABASE ":memory:" AS aux; CREATE TABLE aux.c (id INTEGER PRIMARY KEY, x TEXT);');

        const sqliteMasterSpoof = inspectQueryPlan(db, {
          name: "sqlite_master_constant_row",
          sql: 'SELECT * FROM sqlite_master AS "constant row"',
          params: [],
        });
        expect(sqliteMasterSpoof.passed).toBe(false);
        expect(sqliteMasterSpoof.violations.some((v) => v.kind === "full_table_scan")).toBe(true);

        const tempDbSpoof = inspectQueryPlan(db, {
          name: "temp_table_constant_row",
          sql: 'SELECT * FROM temp.c AS "constant row" WHERE x = ?',
          params: ["a"],
        });
        expect(tempDbSpoof.passed).toBe(false);
        expect(tempDbSpoof.violations.some((v) => v.kind === "full_table_scan")).toBe(true);

        const auxDbSpoof = inspectQueryPlan(db, {
          name: "aux_table_constant_row",
          sql: 'SELECT * FROM aux.c AS "constant row" WHERE x = ?',
          params: ["a"],
        });
        expect(auxDbSpoof.passed).toBe(false);
        expect(auxDbSpoof.violations.some((v) => v.kind === "full_table_scan")).toBe(true);

        // O(log N) single-row Last lookup passes natively, handles Number.MAX_SAFE_INTEGER (9007199254740991)
        // cleanly across readHead + readChangesJson round-trips, and rejects > MAX_SAFE_INTEGER at CHECK & read boundaries.
        const singleRowLast = inspectQueryPlan(db, {
          name: "single_row_last_head_seq",
          sql: "SELECT seq FROM log WHERE seq > 0 ORDER BY seq DESC LIMIT 1",
          params: [],
        });
        expect(singleRowLast.passed).toBe(true);
        expect(singleRowLast.violations).toEqual([]);

        // SQLite CHECK constraint rejects values above Number.MAX_SAFE_INTEGER (9007199254740991).
        expect(() =>
          db.exec(
            "INSERT INTO log (seq, ts, coll, id, rev, op, idem) VALUES (9223372036854775807, 1, 'message', 'msg-overflow', 1, 'upsert', 'idem-overflow')",
          ),
        ).toThrow(/CHECK constraint failed/i);

        // Exact Number.MAX_SAFE_INTEGER round-trips through readHead and readChangesJson pagination.
        db.exec(
          `INSERT INTO log (seq, ts, coll, id, rev, op, idem) VALUES (${MAX_SAFE_SEQ}, 1, 'message', 'msg-max-safe', 1, 'upsert', 'idem-max-safe')`,
        );
        expect(queries.readHead().seq).toBe(MAX_SAFE_SEQ);
        const maxSafePage1 = queries.readChangesJson(0, 10);
        expect(maxSafePage1.lastSeq).toBe(MAX_SAFE_SEQ);
        const maxSafePage2 = queries.readChangesJson(maxSafePage1.lastSeq, 10);
        expect(maxSafePage2.emitted).toBe(0);
        expect(maxSafePage2.lastSeq).toBe(MAX_SAFE_SEQ);

        // Legacy/corrupted table without CHECK constraint containing 9223372036854775807 must fail loudly on readHead & readChangesJson.
        const legacyDb = openSpineBenchDb(":memory:");
        try {
          legacyDb.exec(`
            CREATE TABLE store_meta (id INTEGER PRIMARY KEY, store_id TEXT, store_epoch INTEGER, schema_version INTEGER, min_retained_seq INTEGER, node_id TEXT, created_at INTEGER);
            INSERT INTO store_meta VALUES (1, 's', 1, 1, 1, 'n', 1);
            CREATE TABLE log (seq INTEGER PRIMARY KEY, ts INTEGER, coll TEXT, id TEXT, rev INTEGER, op TEXT, idem TEXT);
            CREATE TABLE node (id TEXT PRIMARY KEY);
            CREATE TABLE actor (id TEXT PRIMARY KEY, kind TEXT, display_name TEXT, handle TEXT, agent_class TEXT, wake_policy TEXT, home_node_id TEXT, authority_node_id TEXT, owner_id TEXT, created_at INTEGER, updated_at INTEGER, rev INTEGER);
            CREATE TABLE endpoint (id TEXT PRIMARY KEY, actor_id TEXT, node_id TEXT, harness TEXT, transport TEXT, state TEXT, session_id TEXT, cwd TEXT, capabilities_json TEXT, lease_until INTEGER, updated_at INTEGER, rev INTEGER);
            CREATE TABLE conversation (id TEXT PRIMARY KEY, kind TEXT, title TEXT, visibility TEXT, share_mode TEXT, authority_node_id TEXT, last_seq INTEGER, last_message_id TEXT, last_message_at INTEGER, message_count INTEGER, preview_text TEXT, created_at INTEGER, rev INTEGER);
            CREATE TABLE member (conversation_id TEXT, actor_id TEXT, role TEXT, read_seq INTEGER, joined_at INTEGER, PRIMARY KEY (conversation_id, actor_id)) WITHOUT ROWID;
            CREATE TABLE message (conversation_id TEXT, seq INTEGER, id TEXT, actor_id TEXT, origin_node_id TEXT, class TEXT, body TEXT, body_bytes INTEGER, body_sha256 TEXT, body_ref_only INTEGER, reply_to_message_id TEXT, created_at INTEGER, rev INTEGER);
            CREATE TABLE flight (id TEXT PRIMARY KEY, invocation_id TEXT, generation INTEGER, requester_id TEXT, target_actor_id TEXT, state TEXT, next_move_owner TEXT, summary TEXT, started_at INTEGER, updated_at INTEGER, completed_at INTEGER, rev INTEGER);
            CREATE TABLE request_receipt (requester_id TEXT, operation TEXT, request_id TEXT, seq INTEGER, record_id TEXT, created_at INTEGER);
            INSERT INTO log VALUES (9223372036854775807, 1, 'message', 'corrupt', 1, 'upsert', NULL);
          `);
          const legacyQueries = new SpineBenchQueries(legacyDb);
          expect(() => legacyQueries.readHead()).toThrow(RangeError);
          expect(() => legacyQueries.readChangesJson(0, 10)).toThrow(RangeError);
        } finally {
          legacyDb.close();
        }

        // Invalid afterSeq values (NaN / Infinity / negative / > MAX_SAFE_INTEGER) must throw RangeError.
        expect(() => queries.readChangesJson(Number.NaN, 10)).toThrow(RangeError);
        expect(() => queries.readChangesJson(Number.POSITIVE_INFINITY, 10)).toThrow(RangeError);
        expect(() => queries.readChangesJson(-1, 10)).toThrow(RangeError);
        expect(() => queries.readChangesJson(MAX_SAFE_SEQ + 1, 10)).toThrow(RangeError);

        // Canonical query catalog shares SPINE_READ_SQL directly and includes thread_deep_cursor.
        const catalog = queries.indexedReadQueries({
          conversationId: "conv-0",
          messageId: "msg-0",
          actorId: "actor-0",
          flightId: "flt-0",
          invocationId: "inv-0",
          requesterId: "actor-0",
          requestId: "req-0",
          idem: "idem-0",
          afterSeq: 0,
          nowMs: BENCH_ANCHOR_NOW_MS,
        });
        const deepCursorQuery = catalog.find((q) => q.name === "thread_deep_cursor");
        expect(deepCursorQuery).toBeDefined();
        expect(deepCursorQuery!.sql).toBe(SPINE_READ_SQL.threadDeepCursor);
        expect(new Set(catalog.map((q) => q.sql))).toEqual(new Set(Object.values(SPINE_READ_SQL)));

        const report = assertZeroFullScans(db, catalog);
        expect(report.passed).toBe(true);
      } finally {
        db.close();
      }
    });
  });

  test("B4 regression: changes pagination preserves ascending seq and never skips seq 5 when collapsing repeated (coll, id)", () => {
    withTempDir("scout-spine-b4-", (dir) => {
      const db = openSpineBenchDb(join(dir, "spine.sqlite"));
      const blobDir = join(dir, "blobs");
      try {
        initSpineBenchSchema(db, {
          storeId: "store-b4",
          storeEpoch: 1,
          nodeId: "node-000",
          createdAt: BENCH_ANCHOR_NOW_MS,
        });
        db.query(
          `INSERT INTO conversation (id, kind, title, visibility, share_mode, authority_node_id, last_seq, last_message_id, last_message_at, message_count, preview_text, created_at, rev)
           VALUES ('conv-b4', 'channel', 'Collapse Pagination', 'workspace', 'local', 'node-000', 0, NULL, ?, 0, '', ?, 1)`,
        ).run(BENCH_ANCHOR_NOW_MS, BENCH_ANCHOR_NOW_MS);

        const queries = new SpineBenchQueries(db, { blobDir });
        // Exact Codex repro: 5 messages of 65,080 bytes each (seq 1..5) + 6th log entry updating msg-1.
        const body65080 = "a".repeat(65_080);
        for (let i = 1; i <= 5; i += 1) {
          const res = queries.appendMessageImmediate({
            requesterId: "actor-operator",
            requestId: `b4-req-${i}`,
            conversationId: "conv-b4",
            messageId: `msg-b4-${i}`,
            actorId: "actor-operator",
            originNodeId: "node-000",
            messageClass: "agent",
            body: body65080,
            createdAt: BENCH_ANCHOR_NOW_MS + i,
            commitTs: BENCH_ANCHOR_NOW_MS + i,
          });
          expect(res.seq).toBe(i);
        }

        // 6th log entry updates msg-b4-1 (same (coll, id) as seq 1).
        const logRes = db
          .query(`INSERT INTO log (ts, coll, id, rev, op, idem) VALUES (?, 'message', 'msg-b4-1', 2, 'upsert', 'b4-update-1')`)
          .run(BENCH_ANCHOR_NOW_MS + 6) as { lastInsertRowid: number | bigint };
        expect(Number(logRes.lastInsertRowid)).toBe(6);

        // Verify pagination across default 256 KiB cap, tight byte caps, and multi-page splits.
        for (const maxBytes of [MAX_PAGE_RESPONSE_BYTES, 260_000, 140_000, 350]) {
          const seenById = new Map<string, number>();
          let cursor = 0;
          let pageCount = 0;

          while (pageCount < 20) {
            pageCount += 1;
            const page = queries.readChangesJson(cursor, 500, maxBytes);
            expect(page.bytes).toBe(Buffer.byteLength(page.json, "utf8"));
            expect(page.bytes).toBeLessThanOrEqual(maxBytes);

            const parsed = JSON.parse(page.json) as {
              afterSeq: number;
              lastSeq: number;
              hasMore: boolean;
              changes: Array<{ seq: number; id: string }>;
            };

            // Every emitted page must have strictly ascending seq <= lastSeq and > afterSeq.
            let prevSeq = parsed.afterSeq;
            for (const change of parsed.changes) {
              expect(change.seq).toBeGreaterThan(prevSeq);
              expect(change.seq).toBeLessThanOrEqual(parsed.lastSeq);
              prevSeq = change.seq;
              seenById.set(change.id, change.seq);
            }

            const stalled = parsed.lastSeq === cursor;
            cursor = parsed.lastSeq;
            if (!parsed.hasMore || stalled) {
              break;
            }
          }

          if (maxBytes <= 350) {
            expect(pageCount).toBeGreaterThan(1);
          }
          expect(cursor).toBe(6);
          // Every message 1..5 must be observed with its latest seq (msg-b4-5 at seq 5 MUST NOT be skipped!).
          expect(seenById.get("msg-b4-1")).toBe(6);
          expect(seenById.get("msg-b4-2")).toBe(2);
          expect(seenById.get("msg-b4-3")).toBe(3);
          expect(seenById.get("msg-b4-4")).toBe(4);
          expect(seenById.get("msg-b4-5")).toBe(5);
        }
      } finally {
        db.close();
      }
    });
  });

  test("B5-B7 regression: unbounded first thread page includes MAX_SAFE_SEQ, all read/append seqs validate safe-integer domain, and SQLite CHECK rejects float 1.5", () => {
    withTempDir("scout-spine-b5-b7-", (dir) => {
      const db = openSpineBenchDb(join(dir, "spine.sqlite"));
      const blobDir = join(dir, "blobs");
      try {
        initSpineBenchSchema(db, {
          storeId: "store-b5-b7",
          storeEpoch: 1,
          nodeId: "node-000",
          createdAt: BENCH_ANCHOR_NOW_MS,
        });
        db.query(
          `INSERT INTO conversation (id, kind, title, visibility, share_mode, authority_node_id, last_seq, last_message_id, last_message_at, message_count, preview_text, created_at, rev)
           VALUES ('c', 'channel', 'Boundary Thread', 'workspace', 'local', 'node-000', ?, 'msg-max', ?, 2, '', ?, 1)`,
        ).run(MAX_SAFE_SEQ, BENCH_ANCHOR_NOW_MS, BENCH_ANCHOR_NOW_MS);

        // B5: Insert a message at seq = 1 and a message at exact MAX_SAFE_SEQ (9007199254740991).
        db.exec(`
          INSERT INTO message (conversation_id, seq, id, actor_id, origin_node_id, class, body, body_bytes, body_sha256, body_ref_only, reply_to_message_id, created_at, rev)
          VALUES ('c', 1, 'msg-1', 'actor-0', 'node-000', 'agent', 'first', 5, NULL, 0, NULL, 100, 1);
          INSERT INTO message (conversation_id, seq, id, actor_id, origin_node_id, class, body, body_bytes, body_sha256, body_ref_only, reply_to_message_id, created_at, rev)
          VALUES ('c', ${MAX_SAFE_SEQ}, 'msg-max', 'actor-0', 'node-000', 'agent', 'max-safe', 8, NULL, 0, NULL, 200, 1);
        `);

        const queries = new SpineBenchQueries(db, { blobDir });
        // Unbounded first page (`readThreadPageJson("c")`) MUST return msg-max at 9007199254740991!
        const page1 = queries.readThreadPageJson("c");
        const parsed1 = JSON.parse(page1.json) as { items: Array<{ id: string; seq: number }>; nextBeforeSeq: number | null };
        expect(parsed1.items.map((m) => [m.id, m.seq])).toEqual([
          ["msg-max", MAX_SAFE_SEQ],
          ["msg-1", 1],
        ]);
        // Exclusive beforeSeq = MAX_SAFE_SEQ returns only msg-1.
        const pageOlder = queries.readThreadPageJson("c", MAX_SAFE_SEQ);
        const parsedOlder = JSON.parse(pageOlder.json) as { items: Array<{ id: string }> };
        expect(parsedOlder.items.map((m) => m.id)).toEqual(["msg-1"]);
        // Invalid beforeSeq throws RangeError.
        expect(() => queries.readThreadPageJson("c", 0)).toThrow(RangeError);
        expect(() => queries.readThreadPageJson("c", 1.5)).toThrow(RangeError);
        expect(() => queries.readThreadPageJson("c", MAX_SAFE_SEQ + 1)).toThrow(RangeError);

        // B7: Floating-point 1.5 must be rejected by SQLite CHECK/type constraints on all sequence tables.
        expect(() =>
          db.exec("UPDATE store_meta SET min_retained_seq = 1.5 WHERE id = 1"),
        ).toThrow(/CHECK constraint failed/i);
        expect(() =>
          db.exec("INSERT INTO log (seq, ts, coll, id, rev, op, idem) VALUES (1.5, 1, 'message', 'f', 1, 'upsert', NULL)"),
        ).toThrow(/datatype mismatch|CHECK constraint failed/i);
        expect(() =>
          db.exec("UPDATE conversation SET last_seq = 1.5 WHERE id = 'c'"),
        ).toThrow(/CHECK constraint failed/i);
        expect(() =>
          db.exec("INSERT INTO member (conversation_id, actor_id, role, read_seq, joined_at) VALUES ('c', 'a', 'member', 1.5, 1)"),
        ).toThrow(/CHECK constraint failed/i);
        expect(() =>
          db.exec("INSERT INTO message (conversation_id, seq, id, actor_id, origin_node_id, class, body, body_bytes, body_sha256, body_ref_only, reply_to_message_id, created_at, rev) VALUES ('c', 1.5, 'msg-f', 'a', 'n', 'agent', 'x', 1, NULL, 0, NULL, 1, 1)"),
        ).toThrow(/CHECK constraint failed/i);
        expect(() =>
          db.exec("INSERT INTO request_receipt (requester_id, operation, request_id, seq, record_id, created_at) VALUES ('a', 'message.post', 'r-f', 1.5, 'msg-1', 1)"),
        ).toThrow(/CHECK constraint failed/i);

        // B6: Legacy unchecked DB with 9223372036854775807 overflow throws RangeError across ALL read & append seq surfaces.
        const legacyDb = openSpineBenchDb(":memory:");
        try {
          legacyDb.exec(`
            CREATE TABLE store_meta (id INTEGER PRIMARY KEY, store_id TEXT, store_epoch INTEGER, schema_version INTEGER, min_retained_seq INTEGER, node_id TEXT, created_at INTEGER);
            INSERT INTO store_meta VALUES (1, 's', 1, 1, 1, 'n', 1);
            CREATE TABLE log (seq INTEGER PRIMARY KEY, ts INTEGER, coll TEXT, id TEXT, rev INTEGER, op TEXT, idem TEXT);
            CREATE TABLE node (id TEXT PRIMARY KEY);
            CREATE TABLE actor (id TEXT PRIMARY KEY, kind TEXT, display_name TEXT, handle TEXT, agent_class TEXT, wake_policy TEXT, home_node_id TEXT, authority_node_id TEXT, owner_id TEXT, created_at INTEGER, updated_at INTEGER, rev INTEGER);
            CREATE TABLE endpoint (id TEXT PRIMARY KEY, actor_id TEXT, node_id TEXT, harness TEXT, transport TEXT, state TEXT, session_id TEXT, cwd TEXT, capabilities_json TEXT, lease_until INTEGER, updated_at INTEGER, rev INTEGER);
            CREATE TABLE conversation (id TEXT PRIMARY KEY, kind TEXT, title TEXT, visibility TEXT, share_mode TEXT, authority_node_id TEXT, last_seq INTEGER, last_message_id TEXT, last_message_at INTEGER, message_count INTEGER, preview_text TEXT, created_at INTEGER, rev INTEGER);
            CREATE TABLE member (conversation_id TEXT, actor_id TEXT, role TEXT, read_seq INTEGER, joined_at INTEGER, PRIMARY KEY (conversation_id, actor_id)) WITHOUT ROWID;
            CREATE TABLE message (conversation_id TEXT, seq INTEGER, id TEXT, actor_id TEXT, origin_node_id TEXT, class TEXT, body TEXT, body_bytes INTEGER, body_sha256 TEXT, body_ref_only INTEGER, reply_to_message_id TEXT, created_at INTEGER, rev INTEGER);
            CREATE TABLE flight (id TEXT PRIMARY KEY, invocation_id TEXT, generation INTEGER, requester_id TEXT, target_actor_id TEXT, state TEXT, next_move_owner TEXT, summary TEXT, started_at INTEGER, updated_at INTEGER, completed_at INTEGER, rev INTEGER);
            CREATE TABLE request_receipt (requester_id TEXT, operation TEXT, request_id TEXT, seq INTEGER, record_id TEXT, created_at INTEGER);
            INSERT INTO conversation VALUES ('c-leg', 'channel', 'Legacy', 'workspace', 'local', 'n', 9223372036854775807, 'msg-ovf', 1, 1, '', 1, 1);
            INSERT INTO message VALUES ('c-leg', 9223372036854775807, 'msg-ovf', 'a', 'n', 'agent', 'hi', 2, NULL, 0, NULL, 1, 1);
            INSERT INTO log VALUES (1, 1, 'message', 'msg-ovf', 1, 'upsert', 'idem-good-log-bad-msg');
            INSERT INTO log VALUES (9223372036854775807, 1, 'actor', 'a-ovf', 1, 'upsert', 'idem-ovf');
            INSERT INTO request_receipt VALUES ('a', 'message.post', 'req-ovf', 9223372036854775807, 'msg-ovf', 1);
          `);
          const leg = new SpineBenchQueries(legacyDb, { blobDir });
          expect(() => leg.readMessageById("msg-ovf")).toThrow(RangeError);
          expect(() => leg.readThreadPageJson("c-leg")).toThrow(RangeError);
          expect(() => leg.findThreadDeepCursor("c-leg", 0)).toThrow(RangeError);
          expect(() => leg.readRecentConversationsJson(10)).toThrow(RangeError);
          expect(() => leg.lookupReceipt("a", "message.post", "req-ovf")).toThrow(RangeError);
          expect(() => leg.lookupLogByIdem("idem-ovf")).toThrow(RangeError);
          // Even when log.seq = 1 is valid, joining nested message.seq = 9223372036854775807 must throw RangeError!
          expect(() => leg.readChangesJson(0, 1)).toThrow(RangeError);
          // Duplicate replay returning overflow receipt seq must throw RangeError!
          expect(() =>
            leg.appendMessageImmediate({
              requesterId: "a",
              requestId: "req-ovf",
              conversationId: "c-leg",
              messageId: "msg-dup",
              actorId: "a",
              originNodeId: "n",
              messageClass: "agent",
              body: "dup",
              createdAt: 1,
              commitTs: 1,
            }),
          ).toThrow(RangeError);

          // B6a: Fresh append against a legacy DB whose log head is 9223372036854775807 must throw RangeError
          // on attempt 1 (never falling back to SQLite's random ROWID allocator!).
          expect(() =>
            leg.appendMessageImmediate({
              requesterId: "a",
              requestId: "req-fresh-1",
              conversationId: "c-leg",
              messageId: "msg-fresh-1",
              actorId: "a",
              originNodeId: "n",
              messageClass: "agent",
              body: "fresh",
              createdAt: 2,
              commitTs: 2,
            }),
          ).toThrow(RangeError);

          // B6a: Fresh append when log head is already at MAX_SAFE_SEQ (9007199254740991) must throw RangeError!
          legacyDb.exec(`DELETE FROM log; INSERT INTO log VALUES (${MAX_SAFE_SEQ}, 1, 'actor', 'a-max', 1, 'upsert', NULL);`);
          expect(() =>
            leg.appendMessageImmediate({
              requesterId: "a",
              requestId: "req-exhausted",
              conversationId: "c-leg",
              messageId: "msg-exhausted",
              actorId: "a",
              originNodeId: "n",
              messageClass: "agent",
              body: "exhausted",
              createdAt: 3,
              commitTs: 3,
            }),
          ).toThrow(RangeError);

          // B6b: readChangesJson validates conversation.last_seq, member.read_seq, and request_receipt.seq on join!
          legacyDb.exec("DELETE FROM log;");
          legacyDb.exec("INSERT INTO member VALUES ('c-leg', 'a', 'member', 9223372036854775807, 1);");
          legacyDb.exec("INSERT INTO log VALUES (1, 1, 'conversation', 'c-leg', 1, 'upsert', NULL);");
          expect(() => leg.readChangesJson(0, 1)).toThrow(RangeError);

          legacyDb.exec("DELETE FROM log; INSERT INTO log VALUES (1, 1, 'member', 'c-leg:a', 1, 'upsert', NULL);");
          expect(() => leg.readChangesJson(0, 1)).toThrow(RangeError);

          legacyDb.exec("DELETE FROM log; INSERT INTO log VALUES (1, 1, 'request_receipt', 'a:message.post:req-ovf', 1, 'upsert', NULL);");
          expect(() => leg.readChangesJson(0, 1)).toThrow(RangeError);
        } finally {
          legacyDb.close();
        }
      } finally {
        db.close();
      }
    });
  });
});
