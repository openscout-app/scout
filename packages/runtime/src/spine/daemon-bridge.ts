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
};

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
  status: () => SpineDaemonStatus;
  close: () => void;
};

const DEFAULT_ENDPOINT_GC_INTERVAL_MS = 60_000;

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

    const status = (): SpineDaemonStatus => ({
      mode: "primary",
      dbName: basename(safeStorage.dbPath),
      head: kernel.reader.head(),
      migration: { ...migration },
      migrationReport: { ...migration },
      migrationError: migration.error,
      endpointGc: { ...gcStats },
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
      status,
      close() {
        if (closed) return;
        closed = true;
        if (gcTimer) {
          clearInterval(gcTimer);
          gcTimer = null;
        }
        kernel.close();
      },
    };
  } catch (error) {
    if (gcTimer) {
      clearInterval(gcTimer);
      gcTimer = null;
    }
    kernel.close();
    throw error;
  }
}
