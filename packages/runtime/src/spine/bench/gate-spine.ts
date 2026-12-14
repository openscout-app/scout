/**
 * `gate:spine` local benchmark & Hard Kernel invariant gate runner.
 *
 * Exercises the Wave 0 torture fixture against the single-store WAL SQLite
 * spine schema, verifies EXPLAIN QUERY PLAN zero-full-scan assertions, checks
 * Hard Kernel latency/footprint/ratio budgets, and prints a side-by-side
 * legacy `InMemoryControlRuntime` baseline on the `smoke` scale.
 */
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listBrokerMessages } from "../../broker-core-message-read-model.js";
import { queryRuntimeRegistrySnapshot } from "../../registry.js";
import {
  formatBytes,
  formatMs,
  type LatencyHistogram,
  measureSync,
  round3,
} from "./histogram.js";
import { SeededPrng } from "./prng.js";
import { auditQueryPlans, type QueryPlanAuditReport } from "./query-plan.js";
import {
  initSpineBenchSchema,
  MAX_PAGE_RESPONSE_BYTES,
  openSpineBenchDb,
  SpineBenchQueries,
  type SpineSyncMode,
} from "./spine-schema.js";
import {
  BENCH_ANCHOR_NOW_MS,
  buildLegacySmokeRuntime,
  DEFAULT_BENCH_SEED,
  seedTortureFixture,
  type SpineBenchScale,
  type TortureFixtureManifest,
} from "./torture-fixture.js";

export interface SpineGateCheck {
  id: string;
  label: string;
  measured: string;
  target: string;
  passed: boolean;
}

export interface LegacyBaselineMetrics {
  scale: "smoke";
  messageCount: number;
  hydrateDurationMs: number;
  fullSnapshot: LatencyHistogram;
  fullSnapshotBytes: number;
  window24hSnapshot: LatencyHistogram;
  window24hSnapshotBytes: number;
  threadPage50: LatencyHistogram;
  threadPage50Bytes: number;
  pointRead: LatencyHistogram;
  rssAfterBytes: number;
}

export interface SpineGateReport {
  scale: SpineBenchScale;
  seed: number;
  syncMode: SpineSyncMode;
  totalDurationMs: number;
  passed: boolean;
  manifest: TortureFixtureManifest;
  metrics: {
    coldOpenMs: number;
    steadyRssBytes: number;
    sqliteDiskBytes: number;
    blobDiskBytes: number;
    totalDiskBytes: number;
    logicalPayloadBytes: number;
    diskToPayloadRatio: number;
    pointReadMessage: LatencyHistogram;
    threadPage50: LatencyHistogram;
    threadPage50MaxBytes: number;
    threadPageDeep: LatencyHistogram;
    conversationList100: LatencyHistogram;
    conversationList100MaxBytes: number;
    changesCatchup500: LatencyHistogram;
    changesCatchup500MaxBytes: number;
    activeEndpointLookup: LatencyHistogram;
    idempotencyLookup: LatencyHistogram;
    appendTxn: LatencyHistogram;
    appendDuplicateRowsAdded: number;
  };
  queryPlans: QueryPlanAuditReport;
  legacyBaseline: LegacyBaselineMetrics | null;
  gates: SpineGateCheck[];
}

export interface RunSpineGateOptions {
  scale?: SpineBenchScale;
  seed?: number;
  syncMode?: SpineSyncMode;
  workDir?: string;
  keepDir?: boolean;
  includeLegacyBaseline?: boolean;
  iterations?: {
    reads?: number;
    writes?: number;
  };
}

function sumDirectoryBytes(dir: string): number {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      total += sumDirectoryBytes(full);
    } else if (entry.isFile()) {
      total += statSync(full).size;
    }
  }
  return total;
}

function sqliteFilesBytes(dbPath: string): number {
  let total = 0;
  for (const suffix of ["", "-wal", "-shm"]) {
    try {
      total += statSync(dbPath + suffix).size;
    } catch {
      // File may not exist after checkpoint/close
    }
  }
  return total;
}

function triggerGcIfAvailable(): void {
  const bunRuntime = (globalThis as { Bun?: { gc?: (force?: boolean) => void } }).Bun;
  bunRuntime?.gc?.(true);
}

/**
 * Execute the full Wave 0 spine benchmark and invariant gate.
 */
export function runSpineGate(options: RunSpineGateOptions = {}): SpineGateReport {
  const gateStartMs = performance.now();
  const scale: SpineBenchScale = options.scale ?? "100k";
  const seed = options.seed ?? DEFAULT_BENCH_SEED;
  const syncMode: SpineSyncMode = options.syncMode ?? "NORMAL";
  const includeLegacyBaseline = options.includeLegacyBaseline ?? true;
  const ownsTempDir = !options.workDir;
  const workDir = options.workDir ?? mkdtempSync(join(tmpdir(), `scout-spine-gate-${scale}-`));
  const dbPath = join(workDir, "control-plane.sqlite");
  const blobDir = join(workDir, "blobs");

  const readIterations = options.iterations?.reads ?? (scale === "smoke" ? 250 : 600);
  const writeIterations = options.iterations?.writes ?? (scale === "smoke" ? 150 : 400);

  try {
    // 1. Seed deterministic torture fixture
    const seedDb = openSpineBenchDb(dbPath, { syncMode });
    initSpineBenchSchema(seedDb, {
      storeId: `store-bench-${scale}-${seed}`,
      storeEpoch: 1,
      nodeId: "node-000",
      createdAt: BENCH_ANCHOR_NOW_MS,
    });
    const manifest = seedTortureFixture(seedDb, blobDir, { scale, seed });
    seedDb.close();

    // Measure disk footprint right after WAL truncate + close
    const sqliteDiskBytes = sqliteFilesBytes(dbPath);
    const blobDiskBytes = sumDirectoryBytes(blobDir);
    const totalDiskBytes = sqliteDiskBytes + blobDiskBytes;
    const diskToPayloadRatio = round3(
      totalDiskBytes / Math.max(1, manifest.tortureShapes.totalLogicalPayloadBytes),
    );

    // Reclaim any temporary seeding buffers before timing cold open & steady RSS
    triggerGcIfAvailable();

    // 2. Measure Cold Open Latency (fresh read-only + writer handle + GET /v1/head)
    const coldOpenStart = performance.now();
    const readerDb = openSpineBenchDb(dbPath, { readonly: true });
    const writerDb = openSpineBenchDb(dbPath, { syncMode });
    const readerQueries = new SpineBenchQueries(readerDb, { blobDir });
    const writerQueries = new SpineBenchQueries(writerDb, { blobDir });
    const head = readerQueries.readHead();
    const coldOpenMs = round3(performance.now() - coldOpenStart);
    if (head.seq !== manifest.finalSeq) {
      throw new Error(`Cold open head seq mismatch: expected ${manifest.finalSeq}, got ${head.seq}`);
    }

    // 3. Verify EXPLAIN QUERY PLAN zero-full-scan on EVERY indexed read query
    const firstReceipt = manifest.samples.receipts[0]!;
    const queryPlans = auditQueryPlans(
      readerDb,
      readerQueries.indexedReadQueries({
        conversationId: manifest.hotConversationId,
        messageId: manifest.samples.messageIds[0]!,
        actorId: manifest.samples.activeEndpointActorIds[0] ?? manifest.samples.actorIds[0]!,
        flightId: manifest.samples.flightIds[0]!,
        invocationId: manifest.samples.invocationIds[0]!,
        requesterId: firstReceipt.requesterId,
        requestId: firstReceipt.requestId,
        idem: firstReceipt.idem,
        afterSeq: Math.max(0, manifest.finalSeq - 1_000),
        nowMs: manifest.anchorNowMs,
      }),
    );

    // 4. Run indexed read benchmarks on the read-only handle
    const sampleRng = new SeededPrng(seed ^ 0x51a7c3);
    const msgIds = manifest.samples.messageIds;
    const convIds = manifest.samples.conversationIds;
    const activeEpActors =
      manifest.samples.activeEndpointActorIds.length > 0
        ? manifest.samples.activeEndpointActorIds
        : manifest.samples.actorIds;
    const receipts = manifest.samples.receipts;

    const pointReadMessage = measureSync(readIterations, () => {
      const id = sampleRng.pick(msgIds);
      const row = readerQueries.readMessageById(id);
      if (!row) throw new Error(`Missing sampled message ${id}`);
    });

    let threadPage50MaxBytes = 0;
    const threadPage50 = measureSync(readIterations, (iter) => {
      // Half of samples hit the hot mega-thread, half hit Zipf threads.
      const convId = iter % 2 === 0 ? manifest.hotConversationId : sampleRng.pick(convIds);
      const page = readerQueries.readThreadPageJson(convId, null, 50);
      if (page.bytes > threadPage50MaxBytes) {
        threadPage50MaxBytes = page.bytes;
      }
    });

    // Deep keyset cursor on the hot mega-thread (older than 500th latest message)
    const hotDeepCursor =
      readerQueries.findThreadDeepCursor(
        manifest.hotConversationId,
        Math.min(500, Math.floor(manifest.counts.hotThreadMessages / 2)),
      ) ?? Number.MAX_SAFE_INTEGER;
    const threadPageDeep = measureSync(readIterations, () => {
      const page = readerQueries.readThreadPageJson(manifest.hotConversationId, hotDeepCursor, 50);
      if (page.bytes > threadPage50MaxBytes) {
        threadPage50MaxBytes = page.bytes;
      }
    });

    let conversationList100MaxBytes = 0;
    const conversationList100 = measureSync(readIterations, () => {
      const page = readerQueries.readRecentConversationsJson(100);
      if (page.bytes > conversationList100MaxBytes) {
        conversationList100MaxBytes = page.bytes;
      }
    });

    // Pre-warm changes catch-up JIT path before recording histogram samples.
    for (let w = 0; w < 3; w += 1) {
      readerQueries.readChangesJson(0, 500);
    }
    let changesCatchup500MaxBytes = 0;
    const changesCatchup500 = measureSync(readIterations, () => {
      const afterSeq = sampleRng.int(0, Math.max(0, manifest.finalSeq - 500));
      const page = readerQueries.readChangesJson(afterSeq, 500);
      if (page.bytes > changesCatchup500MaxBytes) {
        changesCatchup500MaxBytes = page.bytes;
      }
    });

    const activeEndpointLookup = measureSync(readIterations, () => {
      const actorId = sampleRng.pick(activeEpActors);
      readerQueries.readActiveEndpointsForActor(actorId, manifest.anchorNowMs, 20);
    });

    const idempotencyLookup = measureSync(readIterations, () => {
      const r = sampleRng.pick(receipts);
      const found = readerQueries.lookupReceipt(r.requesterId, "message.post", r.requestId);
      if (!found || found.seq !== r.expectedSeq) {
        throw new Error(`Receipt lookup mismatch for ${r.requestId}`);
      }
    });

    // 5. Single-writer append txn (`BEGIN IMMEDIATE`) + duplicate retry check
    const liveAppendBody = "x".repeat(850);
    let appendCounter = 0;
    const appendTxn = measureSync(writeIterations, () => {
      const idx = appendCounter;
      appendCounter += 1;
      const convId = idx % 2 === 0 ? manifest.hotConversationId : sampleRng.pick(convIds);
      const actorId = sampleRng.pick(manifest.samples.actorIds);
      writerQueries.appendMessageImmediate({
        requesterId: actorId,
        requestId: `bench-append-${idx}`,
        conversationId: convId,
        messageId: `bench-msg-${idx}`,
        actorId,
        originNodeId: "node-000",
        messageClass: "agent",
        body: liveAppendBody,
        createdAt: manifest.anchorNowMs + idx,
        commitTs: manifest.anchorNowMs + idx,
      });
    });

    // Measure steady RSS after running spine read/write workload and BEFORE legacy baseline
    triggerGcIfAvailable();
    const steadyRssBytes = process.memoryUsage().rss;

    readerDb.close();
    writerDb.close();

    // 6. Side-by-side legacy baseline on `smoke` scale (10k messages)
    let legacyBaseline: LegacyBaselineMetrics | null = null;
    if (includeLegacyBaseline) {
      legacyBaseline = runLegacySmokeBaseline(seed);
    }

    // 7. Evaluate Hard Kernel gates
    const gates: SpineGateCheck[] = [
      {
        id: "point_read_p99",
        label: "Point read by ID (p99)",
        measured: formatMs(pointReadMessage.p99Ms),
        target: "< 5.000 ms",
        passed: pointReadMessage.p99Ms < 5,
      },
      {
        id: "thread_page_p99",
        label: "Thread keyset page 50 msgs (p99)",
        measured: formatMs(threadPage50.p99Ms),
        target: "< 10.000 ms",
        passed: threadPage50.p99Ms < 10,
      },
      {
        id: "thread_page_bytes",
        label: "Thread page max payload",
        measured: formatBytes(threadPage50MaxBytes),
        target: `<= ${formatBytes(MAX_PAGE_RESPONSE_BYTES)}`,
        passed: threadPage50MaxBytes <= MAX_PAGE_RESPONSE_BYTES,
      },
      {
        id: "conversation_list_p99",
        label: "Conversation list 100 recent (p99)",
        measured: formatMs(conversationList100.p99Ms),
        target: "< 10.000 ms",
        passed: conversationList100.p99Ms < 10,
      },
      {
        id: "conversation_list_bytes",
        label: "Conversation list max payload",
        measured: formatBytes(conversationList100MaxBytes),
        target: `<= ${formatBytes(MAX_PAGE_RESPONSE_BYTES)}`,
        passed: conversationList100MaxBytes <= MAX_PAGE_RESPONSE_BYTES,
      },
      {
        id: "changes_catchup_p99",
        label: "Changes catch-up 500 rows (p99)",
        measured: formatMs(changesCatchup500.p99Ms),
        target: "< 10.000 ms",
        passed: changesCatchup500.p99Ms < 10,
      },
      {
        id: "changes_catchup_bytes",
        label: "Changes catch-up max payload",
        measured: formatBytes(changesCatchup500MaxBytes),
        target: `<= ${formatBytes(MAX_PAGE_RESPONSE_BYTES)}`,
        passed: changesCatchup500MaxBytes <= MAX_PAGE_RESPONSE_BYTES,
      },
      {
        id: "append_txn_p50",
        label: "Single-writer append txn (p50)",
        measured: formatMs(appendTxn.p50Ms),
        target: "< 2.000 ms",
        passed: appendTxn.p50Ms < 2,
      },
      {
        id: "append_txn_p99",
        label: "Single-writer append txn (p99)",
        measured: formatMs(appendTxn.p99Ms),
        target: "< 25.000 ms",
        passed: appendTxn.p99Ms < 25,
      },
      {
        id: "cold_open_ms",
        label: "Cold open + head read",
        measured: formatMs(coldOpenMs),
        target: "< 100.000 ms",
        passed: coldOpenMs < 100,
      },
      {
        id: "steady_rss",
        label: "Steady RSS footprint",
        measured: formatBytes(steadyRssBytes),
        target: "< 200.00 MiB",
        passed: steadyRssBytes < 200 * 1024 * 1024,
      },
      {
        id: "disk_to_payload_ratio",
        label: "DB + blob disk-to-payload ratio",
        measured: `${diskToPayloadRatio.toFixed(2)}x`,
        target: "<= 2.50x",
        passed: diskToPayloadRatio <= 2.5,
      },
      {
        id: "explain_zero_full_scans",
        label: "EXPLAIN QUERY PLAN zero full scans",
        measured: `${queryPlans.checkedCount} queries, ${queryPlans.violationCount} violations`,
        target: "0 violations",
        passed: queryPlans.passed,
      },
      {
        id: "idempotent_duplicate_replay",
        label: "Idempotent duplicate replay",
        measured: `${manifest.counts.duplicateReplaysChecked} checked, ${manifest.counts.duplicateRowsAdded} rows added`,
        target: "0 rows added",
        passed: manifest.counts.duplicateRowsAdded === 0 && manifest.counts.duplicateReplaysChecked > 0,
      },
      {
        id: "torture_recent_24h_flood",
        label: "Torture shape: recent 24h flood",
        measured: formatBytes(manifest.tortureShapes.recent24hBodyBytes),
        target: `> ${formatBytes(manifest.tortureShapes.recent24hMinTargetBytes)}`,
        passed: manifest.tortureShapes.recent24hBodyBytes > manifest.tortureShapes.recent24hMinTargetBytes,
      },
      {
        id: "torture_clock_skew",
        label: "Torture shape: clock skew vs monotonic seq",
        measured: `${manifest.tortureShapes.clockSkewInversions} created_at inversions`,
        target: "> 0 inversions, gapless seq",
        passed: manifest.tortureShapes.clockSkewInversions > 0 && manifest.finalSeq === manifest.counts.logRows,
      },
    ];

    const passed = gates.every((gate) => gate.passed);

    return {
      scale,
      seed,
      syncMode,
      totalDurationMs: round3(performance.now() - gateStartMs),
      passed,
      manifest,
      metrics: {
        coldOpenMs,
        steadyRssBytes,
        sqliteDiskBytes,
        blobDiskBytes,
        totalDiskBytes,
        logicalPayloadBytes: manifest.tortureShapes.totalLogicalPayloadBytes,
        diskToPayloadRatio,
        pointReadMessage,
        threadPage50,
        threadPage50MaxBytes,
        threadPageDeep,
        conversationList100,
        conversationList100MaxBytes,
        changesCatchup500,
        changesCatchup500MaxBytes,
        activeEndpointLookup,
        idempotencyLookup,
        appendTxn,
        appendDuplicateRowsAdded: manifest.counts.duplicateRowsAdded,
      },
      queryPlans,
      legacyBaseline,
      gates,
    };
  } finally {
    if (ownsTempDir && !options.keepDir) {
      rmSync(workDir, { recursive: true, force: true });
    }
  }
}

function runLegacySmokeBaseline(seed: number): LegacyBaselineMetrics {
  const legacy = buildLegacySmokeRuntime(seed);
  const rng = new SeededPrng(seed ^ 0x1e6ac7);

  let fullSnapshotBytes = 0;
  const fullSnapshot = measureSync(12, () => {
    const json = JSON.stringify(legacy.runtime.snapshot());
    fullSnapshotBytes = Buffer.byteLength(json, "utf8");
  });

  let window24hSnapshotBytes = 0;
  const window24hSnapshot = measureSync(12, () => {
    const view = queryRuntimeRegistrySnapshot(legacy.runtime.snapshot(), {
      since: legacy.recent24hCutoffMs,
    });
    const json = JSON.stringify(view);
    window24hSnapshotBytes = Buffer.byteLength(json, "utf8");
  });

  let threadPage50Bytes = 0;
  const threadPage50 = measureSync(40, () => {
    const rows = listBrokerMessages(legacy.runtime, {
      conversationId: legacy.hotConversationId,
      limit: 50,
    });
    const json = JSON.stringify(rows);
    threadPage50Bytes = Buffer.byteLength(json, "utf8");
  });

  const pointRead = measureSync(200, () => {
    const id = rng.pick(legacy.sampleMessageIds);
    legacy.runtime.message(id);
  });

  const rssAfterBytes = process.memoryUsage().rss;

  return {
    scale: "smoke",
    messageCount: legacy.messageCount,
    hydrateDurationMs: legacy.hydrateDurationMs,
    fullSnapshot,
    fullSnapshotBytes,
    window24hSnapshot,
    window24hSnapshotBytes,
    threadPage50,
    threadPage50Bytes,
    pointRead,
    rssAfterBytes,
  };
}

/**
 * Format a concise, readable terminal benchmark report with histograms,
 * EXPLAIN QUERY PLAN audit, Hard Kernel gate verdicts, and Legacy vs Spine comparison.
 */
export function formatSpineGateReport(report: SpineGateReport): string {
  const lines: string[] = [];
  const { manifest, metrics } = report;

  lines.push(
    `=== Scout Spine Wave 0 Gate (${report.scale}, seed=${report.seed}, sync=${report.syncMode}) ===`,
  );
  lines.push(
    `Verdict: ${report.passed ? "PASS" : "FAIL"} | Total runtime: ${(report.totalDurationMs / 1000).toFixed(2)}s | Seed: ${(manifest.seedDurationMs / 1000).toFixed(2)}s | Digest: ${manifest.digestSha256.slice(0, 16)}`,
  );
  lines.push("");

  lines.push("Torture Fixture Summary:");
  lines.push(
    `  Messages: ${manifest.counts.messages.toLocaleString()} (hot thread: ${manifest.counts.hotThreadMessages.toLocaleString()}, last 24h: ${manifest.counts.recent24hMessages.toLocaleString()} = ${formatBytes(manifest.tortureShapes.recent24hBodyBytes)})`,
  );
  lines.push(
    `  Oversized (> 64 KiB refOnly blobs): ${manifest.counts.oversizedMessages} (${formatBytes(manifest.tortureShapes.oversizedMinBytes)} .. ${formatBytes(manifest.tortureShapes.oversizedMaxBytes)}, total ${formatBytes(manifest.tortureShapes.oversizedTotalBytes)})`,
  );
  lines.push(
    `  Actors / Endpoints: ${manifest.counts.actors.toLocaleString()} actors, ${manifest.counts.endpoints.toLocaleString()} endpoints (${manifest.counts.expiredEndpoints.toLocaleString()} expired = ${(manifest.tortureShapes.expiredEndpointRatio * 100).toFixed(1)}%)`,
  );
  lines.push(
    `  Clock skew: ${manifest.tortureShapes.clockSkewedMessages.toLocaleString()} skewed msgs, ${manifest.tortureShapes.clockSkewInversions.toLocaleString()} created_at inversions vs gapless seq 1..${manifest.finalSeq.toLocaleString()}`,
  );
  lines.push(
    `  Coordination: ${manifest.counts.invocations.toLocaleString()} invocations (${manifest.counts.multiFlightInvocations.toLocaleString()} multi-flight retries -> ${manifest.counts.flights.toLocaleString()} flights), ${manifest.counts.deliveries.toLocaleString()} deliveries, ${manifest.counts.decisions.toLocaleString()} decisions, ${manifest.counts.grants.toLocaleString()} grants`,
  );
  lines.push(
    `  Footprint: SQLite ${formatBytes(metrics.sqliteDiskBytes)} + blobs ${formatBytes(metrics.blobDiskBytes)} = ${formatBytes(metrics.totalDiskBytes)} (${metrics.diskToPayloadRatio.toFixed(2)}x logical payload ${formatBytes(metrics.logicalPayloadBytes)}) | Steady RSS ${formatBytes(metrics.steadyRssBytes)} | Cold open ${formatMs(metrics.coldOpenMs)}`,
  );
  lines.push("");

  lines.push("Spine Operation Histograms:");
  lines.push(
    `  ${"Operation".padEnd(42)} ${"p50".padStart(10)} ${"p95".padStart(10)} ${"p99".padStart(10)} ${"max".padStart(10)} ${"payload".padStart(12)}`,
  );
  lines.push(`  ${"-".repeat(98)}`);
  const rows: Array<[string, LatencyHistogram, string]> = [
    ["Point read: message by id", metrics.pointReadMessage, "-"],
    ["Thread keyset page (50 msgs + JSON)", metrics.threadPage50, formatBytes(metrics.threadPage50MaxBytes)],
    ["Thread deep keyset cursor (hot thread)", metrics.threadPageDeep, formatBytes(metrics.threadPage50MaxBytes)],
    ["Conversation list (100 recent + JSON)", metrics.conversationList100, formatBytes(metrics.conversationList100MaxBytes)],
    ["Changes catch-up (500 log rows + join)", metrics.changesCatchup500, formatBytes(metrics.changesCatchup500MaxBytes)],
    ["Active endpoints lookup (60% expired)", metrics.activeEndpointLookup, "-"],
    ["Idempotency receipt lookup", metrics.idempotencyLookup, "-"],
    [`Single-writer append txn (${report.syncMode})`, metrics.appendTxn, "-"],
  ];
  for (const [name, hist, payload] of rows) {
    lines.push(
      `  ${name.padEnd(42)} ${formatMs(hist.p50Ms).padStart(10)} ${formatMs(hist.p95Ms).padStart(10)} ${formatMs(hist.p99Ms).padStart(10)} ${formatMs(hist.maxMs).padStart(10)} ${payload.padStart(12)}`,
    );
  }
  lines.push("");

  lines.push(
    `EXPLAIN QUERY PLAN Audit (${report.queryPlans.checkedCount} queries, ${report.queryPlans.violationCount} violations): ${report.queryPlans.passed ? "PASS" : "FAIL"}`,
  );
  for (const insp of report.queryPlans.inspections) {
    const status = insp.passed ? "OK" : "FAIL";
    lines.push(`  [${status}] ${insp.name.padEnd(38)} -> ${insp.details.join(" | ")}`);
  }
  lines.push("");

  if (report.legacyBaseline) {
    const leg = report.legacyBaseline;
    lines.push(`Legacy InMemoryControlRuntime (smoke 10k) vs Spine (${report.scale}) Comparison:`);
    lines.push(
      `  ${"Path / Metric".padEnd(38)} ${"Legacy (10k RAM)".padStart(24)} ${`Spine (${report.scale} SQLite)`.padStart(24)}`,
    );
    lines.push(`  ${"-".repeat(88)}`);
    const cmp: Array<[string, string, string]> = [
      [
        "Cold open / hydrate",
        formatMs(leg.hydrateDurationMs),
        formatMs(metrics.coldOpenMs),
      ],
      [
        "Full snapshot payload (wire)",
        `${formatBytes(leg.fullSnapshotBytes)} (p99 ${formatMs(leg.fullSnapshot.p99Ms)})`,
        "DELETED (0 bytes)",
      ],
      [
        "24h time-windowed snapshot (wire)",
        `${formatBytes(leg.window24hSnapshotBytes)} (p99 ${formatMs(leg.window24hSnapshot.p99Ms)})`,
        "DELETED (cursor catch-up)",
      ],
      [
        "Thread page 50 msgs (p50 / p99)",
        `${formatMs(leg.threadPage50.p50Ms)} / ${formatMs(leg.threadPage50.p99Ms)}`,
        `${formatMs(metrics.threadPage50.p50Ms)} / ${formatMs(metrics.threadPage50.p99Ms)}`,
      ],
      [
        "Max bounded page payload",
        formatBytes(leg.window24hSnapshotBytes),
        formatBytes(metrics.threadPage50MaxBytes),
      ],
      [
        "Point read by message id (p99)",
        formatMs(leg.pointRead.p99Ms),
        formatMs(metrics.pointReadMessage.p99Ms),
      ],
    ];
    for (const [metric, legacyVal, spineVal] of cmp) {
      lines.push(`  ${metric.padEnd(38)} ${legacyVal.padStart(24)} ${spineVal.padStart(24)}`);
    }
    lines.push("");
  }

  lines.push("Hard Kernel Exit Gates:");
  for (const gate of report.gates) {
    const mark = gate.passed ? "PASS" : "FAIL";
    lines.push(
      `  [${mark}] ${gate.label.padEnd(42)} measured=${gate.measured.padEnd(28)} target=${gate.target}`,
    );
  }

  return lines.join("\n");
}
