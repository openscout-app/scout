import { randomBytes } from "node:crypto";
import { createReadStream, existsSync, mkdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import type { BrokerCommittedEntryPublisher } from "../broker-durable-store.js";
import type { BrokerJournalEntry } from "../broker-journal.js";
import { decodeJournalLine, journalLines } from "../broker-journal-framing.js";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "../portable-types.js";
import { isSpineRoutePath, spineResponseHeaders } from "./http.js";
import { openSpineKernel, type SpineKernel } from "./index.js";
import type { SpineShadowMirror, SpineShadowStats } from "./shadow.js";
import type { SpineHead, SpineSynchronousMode } from "./types.js";

export type SpineDaemonMode = "off" | "shadow" | "primary";

export type SpineDaemonMigrationReport = {
  attempted: boolean;
  migrated: boolean;
  journalLinesRead: number;
  journalEntriesDecoded: number;
  malformedLinesSkipped: number;
  durationMs: number;
  resultingSeq: number;
};

export type SpineEndpointGcStats = {
  enabled: boolean;
  intervalMs: number;
  runs: number;
  deletedTotal: number;
  lastRunAt: number | null;
  lastDeleted: number;
};

export type SpineDaemonStatus = {
  mode: Exclude<SpineDaemonMode, "off">;
  dbName: string;
  head: SpineHead;
  shadow: SpineShadowStats | null;
  migration: SpineDaemonMigrationReport;
  endpointGc: SpineEndpointGcStats;
};

export type SpineDaemonBridgeOptions = {
  controlHome: string;
  journalPath?: string;
  nodeId: string;
  mode?: SpineDaemonMode;
  dbPath?: string;
  blobsDir?: string;
  synchronous?: SpineSynchronousMode;
  endpointGcIntervalMs?: number;
  env?: Record<string, string | undefined>;
  log?: (message: string) => void;
};

export type SpineDaemonBridge = BrokerCommittedEntryPublisher & {
  readonly mode: Exclude<SpineDaemonMode, "off">;
  readonly dbPath: string;
  readonly kernel: SpineKernel;
  readonly mirror: SpineShadowMirror | null;
  readonly migration: SpineDaemonMigrationReport;
  handleNodeRequest: (req: RuntimeHttpRequestLike, res: RuntimeHttpResponseLike) => Promise<boolean>;
  runEndpointGc: (now?: number) => { deleted: number; deletedIds: string[]; seq: number | null };
  status: () => SpineDaemonStatus;
  close: () => void;
};

const DEFAULT_ENDPOINT_GC_INTERVAL_MS = 60_000;
const SHADOW_TOP_LEVEL_READ_PATHS = new Set(["/v1/head", "/v1/changes", "/v1/changes/stream"]);

export function resolveSpineMode(env: Record<string, string | undefined> = process.env): SpineDaemonMode {
  const raw = env.OPENSCOUT_SPINE_MODE?.trim().toLowerCase();
  if (!raw || raw === "off" || raw === "0" || raw === "false") return "off";
  if (raw === "shadow") return "shadow";
  if (raw === "primary") return "primary";
  throw new Error(
    `Invalid OPENSCOUT_SPINE_MODE "${env.OPENSCOUT_SPINE_MODE}". Expected one of: off, shadow, primary.`,
  );
}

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
 * Resolves whether an incoming HTTP path should be handled by the Spine bridge
 * in the active mode and rewrites `/spine/v1/...` or `/v1/spine/...` prefixes
 * onto the canonical `/v1/...` wire path.
 *
 * - In `shadow` mode, colliding top-level legacy routes (`/v1/messages`,
 *   `/v1/conversations`, `/v1/flights`, `/v1/endpoints`, `/v1/deliveries`,
 *   `/v1/decisions`, `/v1/node`, `POST /v1/commands`) are left untouched so
 *   legacy broker traffic stays 100% intact. Non-colliding `/v1/head`,
 *   `/v1/changes`, `/v1/changes/stream`, plus all `/spine/v1/...` and
 *   `/v1/spine/...` read paths are mounted read-only.
 * - In `primary` mode, all 6 Spine wire shapes are mounted directly at `/v1/...`
 *   as well as `/spine/v1/...` and `/v1/spine/...`.
 */
export function resolveMountedSpinePath(
  pathname: string,
  mode: Exclude<SpineDaemonMode, "off">,
): { kind: "status" } | { kind: "spine"; rewrittenPath: string } | null {
  const clean = pathname.replace(/\/+$/, "") || "/";
  if (clean === "/v1/spine/status" || clean === "/spine/v1/status") {
    return { kind: "status" };
  }

  let candidate: string | null = null;
  let prefixed = false;
  if (clean.startsWith("/spine/v1/")) {
    candidate = clean.slice("/spine".length);
    prefixed = true;
  } else if (clean.startsWith("/v1/spine/")) {
    candidate = `/v1/${clean.slice("/v1/spine/".length)}`;
    prefixed = true;
  } else if (mode === "primary" && isSpineRoutePath(clean)) {
    candidate = clean;
  } else if (mode === "shadow" && SHADOW_TOP_LEVEL_READ_PATHS.has(clean)) {
    candidate = clean;
  }

  if (!candidate || !isSpineRoutePath(candidate)) {
    return null;
  }
  if (!prefixed && mode === "shadow" && !SHADOW_TOP_LEVEL_READ_PATHS.has(candidate)) {
    return null;
  }
  return { kind: "spine", rewrittenPath: candidate };
}

async function runOneShotJournalMigration(
  kernel: SpineKernel,
  journalPath: string | undefined,
): Promise<SpineDaemonMigrationReport> {
  const headBefore = kernel.reader.head();
  const base: SpineDaemonMigrationReport = {
    attempted: false,
    migrated: false,
    journalLinesRead: 0,
    journalEntriesDecoded: 0,
    malformedLinesSkipped: 0,
    durationMs: 0,
    resultingSeq: headBefore.seq,
  };

  if (headBefore.seq > 0 || !journalPath || !existsSync(journalPath)) {
    return base;
  }
  let size = 0;
  try {
    size = statSync(journalPath).size;
  } catch {
    return base;
  }
  if (size <= 0) {
    return base;
  }

  const start = performance.now();
  const migrationMirror = kernel.createShadowMirror({ idemPrefix: "migrate" });
  const batch: BrokerJournalEntry[] = [];
  let linesRead = 0;
  let entriesDecoded = 0;
  let malformed = 0;

  const flush = () => {
    if (batch.length === 0) return;
    migrationMirror.mirrorEntries(batch);
    batch.length = 0;
  };

  const stream = createReadStream(journalPath);
  for await (const line of journalLines(stream)) {
    linesRead += 1;
    try {
      const decoded = decodeJournalLine(line.raw.toString("utf8"));
      if (decoded.length > 0) {
        entriesDecoded += decoded.length;
        batch.push(...decoded);
        if (batch.length >= 256) flush();
      }
    } catch {
      malformed += 1;
    }
  }
  flush();

  const resultingSeq = kernel.reader.head().seq;
  return {
    attempted: true,
    migrated: resultingSeq > 0,
    journalLinesRead: linesRead,
    journalEntriesDecoded: entriesDecoded,
    malformedLinesSkipped: malformed,
    durationMs: Number((performance.now() - start).toFixed(2)),
    resultingSeq,
  };
}

function withRewrittenRequestUrl(req: RuntimeHttpRequestLike, nextUrl: string): RuntimeHttpRequestLike {
  if (req.url === nextUrl) return req;
  return Object.create(req, {
    url: { value: nextUrl, enumerable: true, configurable: true },
  }) as RuntimeHttpRequestLike;
}

/**
 * Flag-controlled Wave 2 Spine bridge for `broker-daemon.ts`.
 * Returns `null` when `OPENSCOUT_SPINE_MODE` is unset or `off` so existing
 * broker behavior and tests stay 100% untouched.
 */
export async function createSpineDaemonBridge(
  options: SpineDaemonBridgeOptions,
): Promise<SpineDaemonBridge | null> {
  const env = options.env ?? process.env;
  const mode = options.mode ?? resolveSpineMode(env);
  if (mode === "off") {
    return null;
  }

  const dbPath = options.dbPath ?? env.OPENSCOUT_SPINE_DB_PATH?.trim() ?? join(options.controlHome, "spine.sqlite");
  mkdirSync(dirname(dbPath), { recursive: true });

  const kernel = openSpineKernel({
    dbPath,
    blobsDir: options.blobsDir,
    nodeId: options.nodeId,
    synchronous: options.synchronous ?? "NORMAL",
  });

  const migration = await runOneShotJournalMigration(kernel, options.journalPath);

  const bootToken = `${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
  const mirror = mode === "shadow"
    ? kernel.createShadowMirror({ idemPrefix: `shadow_${bootToken}` })
    : null;

  const gcIntervalMs = mode === "primary" ? resolveGcIntervalMs(options.endpointGcIntervalMs, env) : 0;
  const gcStats: SpineEndpointGcStats = {
    enabled: mode === "primary" && gcIntervalMs > 0,
    intervalMs: gcIntervalMs,
    runs: 0,
    deletedTotal: 0,
    lastRunAt: null,
    lastDeleted: 0,
  };

  let closed = false;

  const runEndpointGc = (now: number = Date.now()) => {
    if (closed) return { deleted: 0, deletedIds: [], seq: null };
    const result = kernel.writer.gcExpiredEndpoints(now);
    gcStats.runs += 1;
    gcStats.deletedTotal += result.deleted;
    gcStats.lastRunAt = now;
    gcStats.lastDeleted = result.deleted;
    return result;
  };

  let gcTimer: ReturnType<typeof setInterval> | null = null;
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
    mode,
    dbName: basename(dbPath),
    head: kernel.reader.head(),
    shadow: mirror?.getStats() ?? null,
    migration: { ...migration },
    endpointGc: { ...gcStats },
  });

  const handleNodeRequest = async (
    req: RuntimeHttpRequestLike,
    res: RuntimeHttpResponseLike,
  ): Promise<boolean> => {
    const rawUrl = req.url ?? "/";
    const parsedUrl = new URL(rawUrl, "http://localhost");
    const match = resolveMountedSpinePath(parsedUrl.pathname, mode);
    if (!match) {
      return false;
    }

    const method = (req.method ?? "GET").toUpperCase();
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

    if (mode === "shadow" && method !== "GET" && method !== "HEAD") {
      const head = kernel.reader.head();
      res.writeHead(405, {
        "Content-Type": "application/json; charset=utf-8",
        Allow: "GET, HEAD",
        ...spineResponseHeaders(head),
      });
      res.end(JSON.stringify({
        error: "read_only_shadow",
        message: "Spine is in read-only shadow mode; submit mutations to the legacy broker routes.",
      }));
      return true;
    }

    const rewrittenUrl = `${match.rewrittenPath}${parsedUrl.search}`;
    return kernel.handleNodeRequest(withRewrittenRequestUrl(req, rewrittenUrl), res);
  };

  options.log?.(
    `[openscout-runtime] spine mode=${mode} seq=${kernel.reader.head().seq}`
    + (migration.migrated ? ` migrated=${migration.journalEntriesDecoded} (${migration.durationMs}ms)` : ""),
  );

  return {
    mode,
    dbPath,
    kernel,
    mirror,
    migration,
    notifyCommitted(entries: BrokerJournalEntry[]) {
      if (closed || !mirror) return;
      mirror.notifyCommitted(entries);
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
}
