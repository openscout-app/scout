import { createReadStream, existsSync, mkdirSync, readdirSync, rmSync, statSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { decodeJournalLine, journalLines } from "../broker-journal-framing.js";
import type { BrokerJournalEntry } from "../broker-journal.js";
import { openRuntimeSqliteDatabase } from "../sqlite-adapter.js";
import { SpineBlobStore } from "./blobs.js";
import { SPINE_CHANGES_LOG_SQL, SpineReaderPool, type SpineExplainRow } from "./reader.js";
import { applySpineReaderPragmas, SPINE_HEAD_LOG_SQL } from "./schema.js";
import {
  applyEntriesToLegacyState,
  createEmptyLegacyReplayState,
  SpineShadowMirror,
  verifyShadowEquivalence,
  type ShadowVerificationReport,
} from "./shadow.js";
import { SpineWriter } from "./writer.js";

export type SpineReplayOptions = {
  journalPath?: string;
  legacyDbPath?: string;
  outDir?: string;
  now?: number;
  benchmarkIterations?: number;
  keepOutDir?: boolean;
};

export type LatencyStatsMs = {
  samples: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
};

export type EndpointGcDryRunStats = {
  totalEndpoints: number;
  activeEndpoints: number;
  offlineEndpoints: number;
  leasedEndpoints: number;
  expiredLeases: number;
};

export type ExplainAuditEntry = {
  name: string;
  hasFullTableScan: boolean;
  details: string[];
};

export type SpineReplayScorecard = {
  journalLinesRead: number;
  journalEntriesDecoded: number;
  malformedLinesSkipped: number;
  replayDurationMs: number;
  coldOpenMs: number;
  rssMb: number;
  diskBytes: {
    legacyJournalBytes: number;
    legacyDbBytes: number;
    legacyTotalBytes: number;
    spineDbBytes: number;
    spineBlobsBytes: number;
    spineTotalBytes: number;
  };
  verification: ShadowVerificationReport;
  endpointGcDryRun: EndpointGcDryRunStats;
  explainAudit: {
    passed: boolean;
    fullTableScans: number;
    checks: ExplainAuditEntry[];
  };
  latenciesMs: {
    head: LatencyStatsMs;
    conversationList: LatencyStatsMs;
    hottestThreadPage: LatencyStatsMs;
    changesCatchUp: LatencyStatsMs;
  };
  hottestConversationId: string | null;
  spineHeadSeq: number;
  outDir: string;
};

function safeFileSize(path: string | undefined): number {
  if (!path || !existsSync(path)) return 0;
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

function sqliteFamilyBytes(dbPath: string | undefined): number {
  if (!dbPath) return 0;
  return safeFileSize(dbPath) + safeFileSize(`${dbPath}-wal`) + safeFileSize(`${dbPath}-shm`);
}

function directoryBytes(dirPath: string): number {
  if (!existsSync(dirPath)) return 0;
  let total = 0;
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const full = join(dirPath, entry.name);
    if (entry.isFile()) {
      total += safeFileSize(full);
    } else if (entry.isDirectory()) {
      total += directoryBytes(full);
    }
  }
  return total;
}

function computeLatencyStats(samples: number[]): LatencyStatsMs {
  if (samples.length === 0) {
    return { samples: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  }
  const sorted = [...samples].sort((a, b) => a - b);
  const pick = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))]!;
  const round = (v: number) => Number(v.toFixed(3));
  return {
    samples: sorted.length,
    p50: round(pick(0.5)),
    p95: round(pick(0.95)),
    p99: round(pick(0.99)),
    max: round(sorted[sorted.length - 1]!),
  };
}

function measureLatency(iterations: number, fn: () => void): LatencyStatsMs {
  const samples: number[] = [];
  for (let i = 0; i < iterations; i += 1) {
    const start = performance.now();
    fn();
    samples.push(performance.now() - start);
  }
  return computeLatencyStats(samples);
}

function hasFullTableScan(rows: SpineExplainRow[]): boolean {
  return rows.some((row) => /\bSCAN\b/i.test(row.detail));
}

function inspectLegacyDbReadOnly(legacyDbPath: string): { tableCount: number } {
  const db = openRuntimeSqliteDatabase(legacyDbPath, { readonly: true });
  try {
    applySpineReaderPragmas(db);
    const row = db.query<{ count: number }>(
      "SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table'",
    ).get();
    return { tableCount: row?.count ?? 0 };
  } finally {
    db.close?.();
  }
}

/**
 * Replays a legacy journal (and optionally inspects a legacy SQLite DB, strictly read-only)
 * into an isolated `spine.sqlite`, verifies 100% record-level hash equivalence, audits
 * EXPLAIN QUERY PLANs for zero full-table scans, and benchmarks indexed reads.
 */
export async function runSpineReplay(options: SpineReplayOptions): Promise<SpineReplayScorecard> {
  if (!options.journalPath && !options.legacyDbPath) {
    throw new Error("Provide --journal <path> and/or --legacy-db <path>.");
  }

  const createdTempDir = !options.outDir;
  const outDir = options.outDir
    ? resolve(options.outDir)
    : mkdtempSync(join(tmpdir(), "scout-spine-replay-"));
  mkdirSync(outDir, { recursive: true });

  const spineDbPath = join(outDir, "spine.sqlite");
  const blobsDir = join(outDir, "blobs");
  const now = options.now ?? Date.now();
  const iterations = Math.max(5, options.benchmarkIterations ?? 50);

  const legacyJournalBytes = safeFileSize(options.journalPath);
  const legacyDbBytes = sqliteFamilyBytes(options.legacyDbPath);

  if (options.legacyDbPath) {
    // Verify legacy DB opens strictly read-only without touching it.
    inspectLegacyDbReadOnly(options.legacyDbPath);
  }

  let journalLinesRead = 0;
  let journalEntriesDecoded = 0;
  let malformedLinesSkipped = 0;

  const legacyState = createEmptyLegacyReplayState();
  const replayStart = performance.now();

  const writer = new SpineWriter({
    dbPath: spineDbPath,
    blobsDir,
    synchronous: "NORMAL",
  });
  const liveReader = new SpineReaderPool({
    dbPath: spineDbPath,
    blobs: writer.blobs,
    poolSize: 1,
  });
  const mirror = new SpineShadowMirror(writer, liveReader, { idemPrefix: "replay" });

  try {
    if (options.journalPath) {
      const batchBuffer: BrokerJournalEntry[] = [];
      const flushBatch = () => {
        if (batchBuffer.length === 0) return;
        applyEntriesToLegacyState(legacyState, batchBuffer);
        mirror.mirrorEntries(batchBuffer);
        batchBuffer.length = 0;
      };

      const stream = createReadStream(options.journalPath);
      for await (const line of journalLines(stream)) {
        journalLinesRead += 1;
        const text = line.raw.toString("utf8");
        try {
          const decoded = decodeJournalLine(text);
          if (decoded.length > 0) {
            journalEntriesDecoded += decoded.length;
            batchBuffer.push(...decoded);
            if (batchBuffer.length >= 256) {
              flushBatch();
            }
          }
        } catch {
          malformedLinesSkipped += 1;
        }
      }
      flushBatch();
    }
  } finally {
    liveReader.close();
    writer.close();
  }

  const replayDurationMs = Number((performance.now() - replayStart).toFixed(2));

  // Measure cold open from scratch on the freshly built spine.sqlite.
  const coldStart = performance.now();
  const coldBlobs = new SpineBlobStore(blobsDir);
  const coldReader = new SpineReaderPool({
    dbPath: spineDbPath,
    blobs: coldBlobs,
    poolSize: 2,
  });
  const head = coldReader.head();
  const coldOpenMs = Number((performance.now() - coldStart).toFixed(3));

  try {
    // 1. Full record-level hash equivalence audit.
    const verification = verifyShadowEquivalence(legacyState, coldReader, {
      retainedHistoricalIds: legacyState.evictedIds,
    });

    // 2. Endpoint lease GC dry-run stats.
    let totalEndpoints = 0;
    let activeEndpoints = 0;
    let offlineEndpoints = 0;
    let leasedEndpoints = 0;
    let expiredLeases = 0;
    let epCursor: string | null = null;
    do {
      const page = coldReader.list("endpoint", {}, { before: epCursor, limit: 500 });
      for (const ep of page.items) {
        totalEndpoints += 1;
        if (ep.state === "offline") offlineEndpoints += 1;
        else activeEndpoints += 1;
        const leaseUntil = ep.leaseUntil;
        if (typeof leaseUntil === "number" && Number.isFinite(leaseUntil)) {
          leasedEndpoints += 1;
          if (leaseUntil <= now) expiredLeases += 1;
        }
      }
      epCursor = page.nextCursor;
    } while (epCursor);

    const endpointGcDryRun: EndpointGcDryRunStats = {
      totalEndpoints,
      activeEndpoints,
      offlineEndpoints,
      leasedEndpoints,
      expiredLeases,
    };

    // 3. Find hottest conversation (by messageCount) via indexed conversation list.
    const recentConvs = coldReader.list("conversation", {}, { limit: 200 });
    let hottestConversationId: string | null = null;
    let hottestCount = -1;
    for (const conv of recentConvs.items) {
      const count = typeof conv.messageCount === "number" ? conv.messageCount : 0;
      if (count > hottestCount) {
        hottestCount = count;
        hottestConversationId = conv.id as string;
      }
    }

    // 4. EXPLAIN QUERY PLAN audit across representative indexed queries.
    const explainChecks: ExplainAuditEntry[] = [];
    const auditPlan = (name: string, rows: SpineExplainRow[]) => {
      explainChecks.push({
        name,
        hasFullTableScan: hasFullTableScan(rows),
        details: rows.map((r) => r.detail),
      });
    };

    auditPlan("head", coldReader.explainQueryPlan(SPINE_HEAD_LOG_SQL));
    auditPlan("conversation.list", coldReader.explainListPlan("conversation", {}, null, 50));
    auditPlan(
      "message.thread",
      coldReader.explainListPlan("message", { conversationId: hottestConversationId ?? "conv_none" }, null, 50),
    );
    auditPlan("changes.catchup", coldReader.explainQueryPlan(SPINE_CHANGES_LOG_SQL, [0, 500]));
    auditPlan(
      "endpoint.gc",
      coldReader.explainListPlan("endpoint", { expiredBefore: now }, null, 500),
    );

    const fullTableScans = explainChecks.filter((c) => c.hasFullTableScan).length;

    // 5. Representative indexed read latency benchmarks.
    const catchUpAfter = Math.max(0, head.seq - 500);
    const latenciesMs = {
      head: measureLatency(iterations, () => { coldReader.head(); }),
      conversationList: measureLatency(iterations, () => {
        coldReader.list("conversation", {}, { limit: 100 });
      }),
      hottestThreadPage: measureLatency(iterations, () => {
        if (hottestConversationId) {
          coldReader.list("message", { conversationId: hottestConversationId }, { limit: 50 });
        } else {
          coldReader.list("message", {}, { limit: 50 });
        }
      }),
      changesCatchUp: measureLatency(iterations, () => {
        coldReader.changes({ after: catchUpAfter, limit: 500 });
      }),
    };

    const spineDbBytes = sqliteFamilyBytes(spineDbPath);
    const spineBlobsBytes = directoryBytes(blobsDir);
    const rssMb = Number((process.memoryUsage().rss / (1024 * 1024)).toFixed(2));

    return {
      journalLinesRead,
      journalEntriesDecoded,
      malformedLinesSkipped,
      replayDurationMs,
      coldOpenMs,
      rssMb,
      diskBytes: {
        legacyJournalBytes,
        legacyDbBytes,
        legacyTotalBytes: legacyJournalBytes + legacyDbBytes,
        spineDbBytes,
        spineBlobsBytes,
        spineTotalBytes: spineDbBytes + spineBlobsBytes,
      },
      verification,
      endpointGcDryRun,
      explainAudit: {
        passed: fullTableScans === 0,
        fullTableScans,
        checks: explainChecks,
      },
      latenciesMs,
      hottestConversationId,
      spineHeadSeq: head.seq,
      outDir,
    };
  } finally {
    coldReader.close();
    if (createdTempDir && !options.keepOutDir) {
      try { rmSync(outDir, { recursive: true, force: true }); } catch {}
    }
  }
}

function formatMiB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function formatReplayScorecard(card: SpineReplayScorecard): string {
  const lines: string[] = [
    "=== Legacy vs Spine Replay Scorecard ===",
    `Journal lines: ${card.journalLinesRead} (decoded entries: ${card.journalEntriesDecoded}, skipped: ${card.malformedLinesSkipped})`,
    `Replay time: ${card.replayDurationMs} ms | Cold open: ${card.coldOpenMs} ms | RSS: ${card.rssMb} MiB | Head seq: ${card.spineHeadSeq}`,
    `Disk: legacy=${formatMiB(card.diskBytes.legacyTotalBytes)} (journal=${formatMiB(card.diskBytes.legacyJournalBytes)}, db=${formatMiB(card.diskBytes.legacyDbBytes)}) -> spine=${formatMiB(card.diskBytes.spineTotalBytes)} (db=${formatMiB(card.diskBytes.spineDbBytes)}, blobs=${formatMiB(card.diskBytes.spineBlobsBytes)})`,
    `Hash verification: ${card.verification.ok ? "PASS" : "FAIL"} (matched=${card.verification.matched}, divergences=${card.verification.divergences.length})`,
    "Collections:",
  ];

  for (const [name, summary] of Object.entries(card.verification.counts)) {
    const retainedSuffix = summary.retainedHistorical ? `, retained_historical=${summary.retainedHistorical}` : "";
    lines.push(
      `  - ${name.padEnd(14)} legacy=${summary.legacy} spine=${summary.spine} matched=${summary.matched} diverged=${summary.diverged}${retainedSuffix}`,
    );
  }

  const gc = card.endpointGcDryRun;
  lines.push(
    `Endpoint GC dry-run: total=${gc.totalEndpoints} active=${gc.activeEndpoints} offline=${gc.offlineEndpoints} leased=${gc.leasedEndpoints} expired=${gc.expiredLeases}`,
  );
  lines.push(
    `EXPLAIN QUERY PLAN audit: ${card.explainAudit.passed ? "PASS" : "FAIL"} (full_table_scans=${card.explainAudit.fullTableScans})`,
  );
  lines.push("Read latencies (ms):");
  for (const [name, stat] of Object.entries(card.latenciesMs)) {
    lines.push(`  - ${name.padEnd(20)} p50=${stat.p50} p95=${stat.p95} p99=${stat.p99} max=${stat.max}`);
  }
  return lines.join("\n");
}

function parseCliArgs(argv: string[]): SpineReplayOptions & { json?: boolean; help?: boolean } {
  const out: SpineReplayOptions & { json?: boolean; help?: boolean } = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      out.help = true;
    } else if (arg === "--json") {
      out.json = true;
    } else if (arg === "--keep") {
      out.keepOutDir = true;
    } else if (arg === "--journal" && argv[i + 1]) {
      out.journalPath = argv[++i];
    } else if (arg === "--legacy-db" && argv[i + 1]) {
      out.legacyDbPath = argv[++i];
    } else if (arg === "--out" && argv[i + 1]) {
      out.outDir = argv[++i];
      out.keepOutDir = true;
    } else if (arg === "--iterations" && argv[i + 1]) {
      out.benchmarkIterations = Number.parseInt(argv[++i]!, 10);
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }
  return out;
}

async function main(): Promise<void> {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      "Usage: bun run spine:replay -- [--journal <path>] [--legacy-db <path>] [--out <dir>] [--iterations <n>] [--json] [--keep]",
    );
    return;
  }
  const scorecard = await runSpineReplay(args);
  if (args.json) {
    console.log(JSON.stringify(scorecard, null, 2));
  } else {
    console.log(formatReplayScorecard(scorecard));
  }
  if (!scorecard.verification.ok || !scorecard.explainAudit.passed) {
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  void main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
