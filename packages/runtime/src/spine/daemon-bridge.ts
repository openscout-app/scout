import { basename, join } from "node:path";

import type { BrokerCommittedEntryPublisher, BrokerJournalEntry } from "../broker-mutations.js";
import type { BrokerStartupTrafficGateSnapshot } from "../broker-startup-traffic-gate.js";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "../portable-types.js";
import type { SQLiteControlPlaneStore } from "../sqlite-store.js";
import { isSpineRoutePath, spineResponseHeaders } from "./http.js";
import { openSpineKernel, type SpineKernel } from "./index.js";
import {
  migrateLegacyJournalOnce,
  type LegacyJournalMigrationReport,
} from "./legacy-migrator.js";
import { assertSafeJournalPath, assertSafeSpineStoragePaths } from "./path-safety.js";
import type { SpineHead, SpineSynchronousMode } from "./types.js";
import {
  SPINE_RECEIPT_PRUNE_DEFAULT_BATCH,
  SPINE_RECEIPT_PRUNE_MAX_BATCH,
  SPINE_RECEIPT_RETENTION_DEFAULT_MS,
  spineRequestLedgerRetentionMs,
} from "./writer.js";

export type SpineEndpointGcStats = {
  enabled: boolean;
  intervalMs: number;
  runs: number;
  deletedTotal: number;
  lastRunAt: number | null;
  lastDeleted: number;
};

export type SpineDaemonStatus = {
  mode: "primary";
  dbName: string;
  head: SpineHead;
  migration: LegacyJournalMigrationReport;
  migrationReport: LegacyJournalMigrationReport;
  migrationError: string | null;
  endpointGc: SpineEndpointGcStats;
  receiptPrune: SpineReceiptPruneStats;
};

export type SpineReceiptPruneStats = {
  enabled: boolean;
  intervalMs: number;
  retentionMs: number;
  /** Lifetime of broker request receipts; 0 keeps them forever, as `retentionMs` does. */
  requestLedgerRetentionMs: number;
  batchSize: number;
  maxBatchesPerRun: number;
  /** Wall time one run may spend deleting before it stops and leaves the rest for the next run. */
  runBudgetMs: number;
  runs: number;
  deletedTotal: number;
  lastRunAt: number | null;
  lastDeleted: number;
  lastError: string | null;
};

export type SpineReceiptPruneRunResult = { deleted: number; batches: number; hasMore: boolean };

export type SpineStartupGateLike = {
  admits(method: string | undefined, requestTarget?: string): boolean;
  snapshot(): BrokerStartupTrafficGateSnapshot;
};

export type SpineDaemonBridgeOptions = {
  controlHome: string;
  journalPath?: string;
  nodeId: string;
  auxStore?: SQLiteControlPlaneStore | null;
  dbPath?: string;
  blobsDir?: string;
  synchronous?: SpineSynchronousMode;
  endpointGcIntervalMs?: number;
  /** How often to prune expired idempotency receipts; 0 disables. Env: OPENSCOUT_SPINE_RECEIPT_PRUNE_INTERVAL_MS. */
  receiptPruneIntervalMs?: number;
  /** Delay before the first prune after startup; defaults to min(interval, 30s). */
  receiptPruneStartupDelayMs?: number;
  /** Receipt lifetime; 0 keeps receipts forever. Env: OPENSCOUT_SPINE_RECEIPT_RETENTION_MS. */
  receiptRetentionMs?: number;
  /** Receipts deleted per write transaction. */
  receiptPruneBatchSize?: number;
  /** Transactions per prune run; the event loop is yielded between them. */
  receiptPruneMaxBatchesPerRun?: number;
  /** Wall time per prune run; the run stops after the batch that crosses it. */
  receiptPruneRunBudgetMs?: number;
  startupGate?: SpineStartupGateLike;
  env?: Record<string, string | undefined>;
  log?: (message: string) => void;
};

export type SpineDaemonBridge = BrokerCommittedEntryPublisher & {
  readonly mode: "primary";
  readonly dbPath: string;
  readonly kernel: SpineKernel;
  readonly migration: LegacyJournalMigrationReport;
  readonly migrationReport: LegacyJournalMigrationReport;
  readonly migrationError: string | null;
  canonicalizeGateTarget: (rawUrl: string) => string;
  handleNodeRequest: (req: RuntimeHttpRequestLike, res: RuntimeHttpResponseLike) => Promise<boolean>;
  runEndpointGc: (now?: number) => { deleted: number; deletedIds: string[]; seq: number | null };
  /** Prunes expired receipts in bounded batches, yielding to the event loop between batches. */
  runReceiptPrune: (now?: number) => Promise<SpineReceiptPruneRunResult>;
  status: () => SpineDaemonStatus;
  close: () => void;
};

const DEFAULT_ENDPOINT_GC_INTERVAL_MS = 60_000;
const DEFAULT_RECEIPT_PRUNE_INTERVAL_MS = 10 * 60_000;
const DEFAULT_RECEIPT_PRUNE_STARTUP_DELAY_MS = 30_000;
// 250 batches of 200 keep the old 50 x 1,000 throughput per run; the time
// budget ends a run early when the store is slow, so the writer is never held long.
const DEFAULT_RECEIPT_PRUNE_MAX_BATCHES_PER_RUN = 250;
const DEFAULT_RECEIPT_PRUNE_RUN_BUDGET_MS = 250;

function resolveNonNegativeMs(
  explicit: number | undefined,
  raw: string | undefined,
  fallback: number,
): number {
  if (explicit !== undefined) return Number.isFinite(explicit) ? Math.max(0, Math.floor(explicit)) : fallback;
  const trimmed = raw?.trim();
  if (!trimmed) return fallback;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

function resolveGcIntervalMs(
  explicit: number | undefined,
  env: Record<string, string | undefined>,
): number {
  if (explicit !== undefined) return Math.max(0, Math.floor(explicit));
  const raw = env.OPENSCOUT_SPINE_ENDPOINT_GC_INTERVAL_MS?.trim();
  if (!raw) return DEFAULT_ENDPOINT_GC_INTERVAL_MS;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_ENDPOINT_GC_INTERVAL_MS;
}

/**
 * Resolves whether an incoming HTTP path should be handled by Spine and
 * rewrites `/spine/v1/...` or `/v1/spine/...` prefixes onto `/v1/...`.
 */
export function resolveMountedSpinePath(
  pathname: string,
  _mode?: "primary" | "shadow",
): { kind: "status" } | { kind: "spine"; rewrittenPath: string } | null {
  const clean = pathname.replace(/\/+$/, "") || "/";
  if (clean === "/v1/spine/status" || clean === "/spine/v1/status") {
    return { kind: "status" };
  }

  let candidate: string | null = null;
  if (clean.startsWith("/spine/v1/")) {
    candidate = clean.slice("/spine".length);
  } else if (clean.startsWith("/v1/spine/")) {
    candidate = `/v1/${clean.slice("/v1/spine/".length)}`;
  } else if (isSpineRoutePath(clean)) {
    candidate = clean;
  }

  if (!candidate || !isSpineRoutePath(candidate, clean.startsWith("/v1/spine/"))) {
    return null;
  }
  return { kind: "spine", rewrittenPath: candidate };
}

/**
 * Canonicalizes mounted Spine URL prefixes (`/spine/v1/...`, `/v1/spine/...`)
 * onto `/v1/...` before checking `BrokerStartupTrafficGate.admits()`.
 */
export function canonicalizeSpineGateTarget(rawUrl: string): string {
  const parsed = new URL(rawUrl || "/", "http://localhost");
  const match = resolveMountedSpinePath(parsed.pathname);
  if (!match) return rawUrl || "/";
  if (match.kind === "status") return `/v1/spine/status${parsed.search}`;
  return `${match.rewrittenPath}${parsed.search}`;
}

function withRewrittenRequestUrl(
  req: RuntimeHttpRequestLike,
  rewrittenUrl: string,
): RuntimeHttpRequestLike {
  return new Proxy(req, {
    get(target, prop, receiver) {
      if (prop === "url") return rewrittenUrl;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/**
 * Unconditionally opens Spine (`spine.sqlite`) as the broker's primary store.
 * If a legacy `broker-journal.jsonl` is still present on disk, streams it once
 * into `spine.sqlite` (+ aux SQLite if supplied) and archives it as
 * `broker-journal.jsonl.migrated`.
 */
export async function createSpineDaemonBridge(
  options: SpineDaemonBridgeOptions,
): Promise<SpineDaemonBridge> {
  const env = options.env ?? process.env;
  const resolvedDbPath = options.dbPath ?? join(options.controlHome, "spine.sqlite");
  const resolvedBlobsDir = options.blobsDir ?? (resolvedDbPath === ":memory:" ? null : join(options.controlHome, "blobs"));
  const safeStorage = assertSafeSpineStoragePaths(resolvedDbPath, resolvedBlobsDir);
  const safeJournalPath = options.journalPath ? assertSafeJournalPath(options.journalPath) : null;

  const kernel = openSpineKernel({
    dbPath: safeStorage.dbPath,
    blobsDir: safeStorage.blobsDir ?? undefined,
    nodeId: options.nodeId,
    synchronous: options.synchronous ?? "NORMAL",
  });

  let gcTimer: ReturnType<typeof setInterval> | null = null;
  let receiptPruneTimer: ReturnType<typeof setInterval> | null = null;
  let receiptPruneStartupTimer: ReturnType<typeof setTimeout> | null = null;
  const clearReceiptPruneTimers = () => {
    if (receiptPruneTimer) {
      clearInterval(receiptPruneTimer);
      receiptPruneTimer = null;
    }
    if (receiptPruneStartupTimer) {
      clearTimeout(receiptPruneStartupTimer);
      receiptPruneStartupTimer = null;
    }
  };
  try {
    let migration: LegacyJournalMigrationReport;
    if (safeJournalPath) {
      try {
        migration = migrateLegacyJournalOnce({
          journalPath: safeJournalPath,
          kernel,
          auxStore: options.auxStore,
          log: options.log,
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const warning =
          `[openscout-runtime] WARNING: legacy journal migration failed (${message}); `
          + `broker-journal.jsonl was preserved untouched on disk and the broker is booting normally on spine.sqlite.`;
        console.error(warning);
        options.log?.(warning);
        migration = {
          status: "failed",
          error: message,
          attempted: true,
          migrated: false,
          renamedTo: null,
          linesRead: 0,
          entriesDecoded: 0,
          auxEntriesApplied: 0,
          malformedLinesSkipped: 0,
          durationMs: 0,
          resultingSeq: kernel.reader.head().seq,
        };
      }
    } else {
      migration = {
        status: "skipped",
        error: null,
        attempted: false,
        migrated: false,
        renamedTo: null,
        linesRead: 0,
        entriesDecoded: 0,
        auxEntriesApplied: 0,
        malformedLinesSkipped: 0,
        durationMs: 0,
        resultingSeq: kernel.reader.head().seq,
      };
    }

    let closed = false;
    const gcIntervalMs = resolveGcIntervalMs(options.endpointGcIntervalMs, env);
    const gcStats: SpineEndpointGcStats = {
      enabled: gcIntervalMs > 0,
      intervalMs: gcIntervalMs,
      runs: 0,
      deletedTotal: 0,
      lastRunAt: null,
      lastDeleted: 0,
    };

    const runEndpointGc = (now: number = Date.now()) => {
      if (closed) return { deleted: 0, deletedIds: [], seq: null };
      const result = kernel.writer.gcExpiredEndpoints(now);
      gcStats.runs += 1;
      gcStats.deletedTotal += result.deleted;
      gcStats.lastRunAt = now;
      gcStats.lastDeleted = result.deleted;
      return result;
    };

    if (gcStats.enabled) {
      gcTimer = setInterval(() => {
        try {
          runEndpointGc(Date.now());
        } catch (error) {
          options.log?.(`[openscout-runtime] spine endpoint GC failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }, gcIntervalMs);
      gcTimer.unref?.();
    }

    const receiptRetentionMs = resolveNonNegativeMs(
      options.receiptRetentionMs,
      env.OPENSCOUT_SPINE_RECEIPT_RETENTION_MS,
      SPINE_RECEIPT_RETENTION_DEFAULT_MS,
    );
    const receiptPruneIntervalMs = resolveNonNegativeMs(
      options.receiptPruneIntervalMs,
      env.OPENSCOUT_SPINE_RECEIPT_PRUNE_INTERVAL_MS,
      DEFAULT_RECEIPT_PRUNE_INTERVAL_MS,
    );
    const receiptPruneStats: SpineReceiptPruneStats = {
      enabled: receiptPruneIntervalMs > 0 && receiptRetentionMs > 0,
      intervalMs: receiptPruneIntervalMs,
      retentionMs: receiptRetentionMs,
      requestLedgerRetentionMs: receiptRetentionMs > 0 ? spineRequestLedgerRetentionMs(receiptRetentionMs) : 0,
      batchSize: Math.max(1, Math.min(
        Math.floor(options.receiptPruneBatchSize ?? SPINE_RECEIPT_PRUNE_DEFAULT_BATCH),
        SPINE_RECEIPT_PRUNE_MAX_BATCH,
      )),
      maxBatchesPerRun: Math.max(1, Math.floor(options.receiptPruneMaxBatchesPerRun ?? DEFAULT_RECEIPT_PRUNE_MAX_BATCHES_PER_RUN)),
      runBudgetMs: Math.max(0, options.receiptPruneRunBudgetMs ?? DEFAULT_RECEIPT_PRUNE_RUN_BUDGET_MS),
      runs: 0,
      deletedTotal: 0,
      lastRunAt: null,
      lastDeleted: 0,
      lastError: null,
    };
    let receiptPruneInFlight: Promise<SpineReceiptPruneRunResult> | null = null;

    const drainExpiredReceipts = async (now: number): Promise<SpineReceiptPruneRunResult> => {
      let deleted = 0;
      let batches = 0;
      let hasMore = false;
      const startedAt = performance.now();
      try {
        while (!closed && batches < receiptPruneStats.maxBatchesPerRun) {
          const result = kernel.writer.pruneExpiredReceipts({
            now,
            retentionMs: receiptRetentionMs,
            limit: receiptPruneStats.batchSize,
          });
          batches += 1;
          deleted += result.deleted;
          hasMore = result.hasMore;
          if (!result.hasMore) break;
          if (performance.now() - startedAt >= receiptPruneStats.runBudgetMs) break;
          // One short transaction per batch; let queued commits and reads run between them.
          await yieldToEventLoop();
        }
        receiptPruneStats.lastError = null;
      } catch (error) {
        receiptPruneStats.lastError = error instanceof Error ? error.message : String(error);
        throw error;
      } finally {
        receiptPruneStats.runs += 1;
        receiptPruneStats.deletedTotal += deleted;
        receiptPruneStats.lastRunAt = now;
        receiptPruneStats.lastDeleted = deleted;
      }
      return { deleted, batches, hasMore };
    };

    const runReceiptPrune = (now: number = Date.now()): Promise<SpineReceiptPruneRunResult> => {
      if (closed || receiptRetentionMs <= 0) return Promise.resolve({ deleted: 0, batches: 0, hasMore: false });
      // Never run two drains at once; a second caller shares the run in flight.
      if (receiptPruneInFlight) return receiptPruneInFlight;
      receiptPruneInFlight = drainExpiredReceipts(now).finally(() => {
        receiptPruneInFlight = null;
      });
      return receiptPruneInFlight;
    };

    const scheduledReceiptPrune = () => {
      runReceiptPrune(Date.now()).catch((error) => {
        options.log?.(`[openscout-runtime] spine receipt prune failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    };

    if (receiptPruneStats.enabled) {
      const startupDelayMs = resolveNonNegativeMs(
        options.receiptPruneStartupDelayMs,
        undefined,
        Math.min(receiptPruneIntervalMs, DEFAULT_RECEIPT_PRUNE_STARTUP_DELAY_MS),
      );
      receiptPruneStartupTimer = setTimeout(() => {
        receiptPruneStartupTimer = null;
        scheduledReceiptPrune();
      }, startupDelayMs);
      receiptPruneStartupTimer.unref?.();
      receiptPruneTimer = setInterval(scheduledReceiptPrune, receiptPruneIntervalMs);
      receiptPruneTimer.unref?.();
    }

    const status = (): SpineDaemonStatus => ({
      mode: "primary",
      dbName: basename(safeStorage.dbPath),
      head: kernel.reader.head(),
      migration: { ...migration },
      migrationReport: { ...migration },
      migrationError: migration.error,
      endpointGc: { ...gcStats },
      receiptPrune: { ...receiptPruneStats },
    });

    const handleNodeRequest = async (
      req: RuntimeHttpRequestLike,
      res: RuntimeHttpResponseLike,
    ): Promise<boolean> => {
      const rawUrl = req.url ?? "/";
      const parsedUrl = new URL(rawUrl, "http://localhost");
      const match = resolveMountedSpinePath(parsedUrl.pathname);
      if (!match) {
        return false;
      }

      const method = (req.method ?? "GET").toUpperCase();
      const cleanPath = parsedUrl.pathname.replace(/\/+$/, "") || "/";
      const isPrefixed = cleanPath.startsWith("/spine/v1/") || cleanPath.startsWith("/v1/spine/");
      if (!isPrefixed && match.kind === "spine") {
        // Spine only handles POST on /v1/commands; non-GET/HEAD requests on unprefixed
        // collection paths fall through to broker-http-router.ts.
        if (match.rewrittenPath !== "/v1/commands" && method !== "GET" && method !== "HEAD") {
          return false;
        }
      }

      if (options.startupGate) {
        const gateTarget = canonicalizeSpineGateTarget(rawUrl);
        if (!options.startupGate.admits(req.method, gateTarget)) {
          const startup = options.startupGate.snapshot();
          const head = kernel.reader.head();
          res.writeHead(503, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
            ...spineResponseHeaders(head),
          });
          res.end(JSON.stringify({
            error: "broker_restoring",
            detail: "This route requires context that is still starting. Retry once mutationsAdmitted is true.",
            startup,
            retryable: true,
          }));
          return true;
        }
      }

      if (match.kind === "status") {
        if (method !== "GET" && method !== "HEAD") {
          const head = kernel.reader.head();
          res.writeHead(405, {
            "Content-Type": "application/json; charset=utf-8",
            Allow: "GET, HEAD",
            ...spineResponseHeaders(head),
          });
          res.end(JSON.stringify({ error: "method_not_allowed", message: "GET required for spine status." }));
          return true;
        }
        const snapshot = status();
        res.writeHead(200, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
          ...spineResponseHeaders(snapshot.head),
        });
        res.end(method === "HEAD" ? undefined : JSON.stringify(snapshot));
        return true;
      }

      const rewrittenUrl = cleanPath.startsWith("/v1/spine/")
        ? rawUrl
        : `${match.rewrittenPath}${parsedUrl.search}`;
      return kernel.handleNodeRequest(withRewrittenRequestUrl(req, rewrittenUrl), res);
    };

    options.log?.(
      `[openscout-runtime] spine primary seq=${kernel.reader.head().seq}`
      + (migration.status === "ok"
        ? ` migrated=${migration.entriesDecoded} (${migration.durationMs}ms)`
        : migration.status === "failed"
          ? ` migration=failed`
          : ""),
    );

    return {
      mode: "primary",
      dbPath: safeStorage.dbPath,
      kernel,
      migration,
      migrationReport: migration,
      migrationError: migration.error,
      canonicalizeGateTarget: canonicalizeSpineGateTarget,
      notifyCommitted(_entries: BrokerJournalEntry[]) {
        // SpineBrokerStore writes directly to kernel; no separate mirror step needed.
      },
      handleNodeRequest,
      runEndpointGc,
      runReceiptPrune,
      status,
      close() {
        if (closed) return;
        closed = true;
        if (gcTimer) {
          clearInterval(gcTimer);
          gcTimer = null;
        }
        clearReceiptPruneTimers();
        kernel.close();
      },
    };
  } catch (error) {
    if (gcTimer) {
      clearInterval(gcTimer);
      gcTimer = null;
    }
    clearReceiptPruneTimers();
    kernel.close();
    throw error;
  }
}
