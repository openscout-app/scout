import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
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
  openSpineBenchDb,
  runSpineGate,
  seedTortureFixture,
  SpineBenchQueries,
  SPINE_BENCH_PRESETS,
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

  test("gate:spine passes cleanly at smoke scale and renders structured report with legacy comparison", () => {
    const report = runSpineGate({
      scale: "smoke",
      seed: 20261213,
      includeLegacyBaseline: true,
      iterations: { reads: 120, writes: 60 },
    });

    expect(report.passed).toBe(true);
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
});
