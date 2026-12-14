import { createHash, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import { closeSync, lstatSync, mkdirSync, readSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { performance } from "node:perf_hooks";
import type { BrokerCommittedEntryPublisher } from "../broker-durable-store.js";
import type { BrokerJournalEntry } from "../broker-journal.js";
import {
  decodeJournalLine,
  JOURNAL_FRAME_LIMITS,
  JournalFrameLimitError,
  UnsupportedJournalFrameError,
} from "../broker-journal-framing.js";
import { journalEntryProblem } from "../broker-journal-record-contract.js";
import type { BrokerStartupTrafficGateSnapshot } from "../broker-startup-traffic-gate.js";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "../portable-types.js";
import { isSpineRoutePath, spineResponseHeaders } from "./http.js";
import { openSpineKernel, type SpineKernel } from "./index.js";
import {
  assertNoSymlinkPath,
  assertSafeJournalPath,
  assertSafeSpineStoragePaths,
  openRegularFileNoFollow,
} from "./path-safety.js";
import {
  JournalEntryValidationError,
  type SpineShadowMirror,
  type SpineShadowStats,
} from "./shadow.js";
import { SpineError, type SpineHead, type SpineSynchronousMode } from "./types.js";

export type SpineDaemonMode = "off" | "shadow" | "primary";

export type SpineJournalSyncStatus = "in_progress" | "complete";

export type SpineJournalSyncState = {
  version: 2;
  status: SpineJournalSyncStatus;
  /** Immutable identity for deterministic source-derived idempotency keys. */
  generationId: string;
  /** Count of complete 64 KiB blocks hashed into fullBlocksChainSha256. */
  fullBlocks: number;
  /** Rolling SHA-256 chain over every complete 64 KiB block in [0, fullBlocks * 65536). */
  fullBlocksChainSha256: string;
  /** SHA-256 of the partial trailing block [fullBlocks * 65536, byteOffset). */
  tailSha256: string;
  byteOffset: number;
  entryIndex: number;
  linesRead: number;
  malformedLinesSkipped: number;
  malformedEntriesSkipped: number;
  updatedAt: number;
};

export type SpineJournalReconcileErrorCode =
  | "journal_truncated"
  | "journal_generation_mismatch"
  | "journal_missing"
  | "journal_corrupt_checkpoint"
  | "torn_trailing_frame"
  | "journal_still_growing";

export class SpineJournalReconcileError extends Error {
  constructor(
    readonly code: SpineJournalReconcileErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SpineJournalReconcileError";
  }
}

export type SpineDaemonMigrationReport = {
  attempted: boolean;
  migrated: boolean;
  status: SpineJournalSyncStatus | "not_started";
  journalLinesRead: number;
  journalEntriesDecoded: number;
  malformedLinesSkipped: number;
  malformedEntriesSkipped: number;
  tornTrailingBytes: number;
  byteOffset: number;
  entryIndex: number;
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
  shadow: (SpineShadowStats & { reconcileNeeded: boolean }) | null;
  migration: SpineDaemonMigrationReport;
  journalSync: SpineJournalSyncState | null;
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
  mode?: SpineDaemonMode;
  dbPath?: string;
  blobsDir?: string;
  synchronous?: SpineSynchronousMode;
  endpointGcIntervalMs?: number;
  maxSealRetries?: number;
  startupGate?: SpineStartupGateLike;
  env?: Record<string, string | undefined>;
  log?: (message: string) => void;
};

export type SpineDaemonBridge = BrokerCommittedEntryPublisher & {
  readonly mode: Exclude<SpineDaemonMode, "off">;
  readonly dbPath: string;
  readonly kernel: SpineKernel;
  readonly mirror: SpineShadowMirror | null;
  readonly migration: SpineDaemonMigrationReport;
  canonicalizeGateTarget: (rawUrl: string) => string;
  reconcileJournal: () => SpineDaemonMigrationReport;
  handleNodeRequest: (req: RuntimeHttpRequestLike, res: RuntimeHttpResponseLike) => Promise<boolean>;
  runEndpointGc: (now?: number) => { deleted: number; deletedIds: string[]; seq: number | null };
  status: () => SpineDaemonStatus;
  close: () => void;
};

const DEFAULT_ENDPOINT_GC_INTERVAL_MS = 60_000;
const DEFAULT_MAX_SEAL_RETRIES = 16;
const CONTINUITY_BLOCK_BYTES = 65_536;
const JOURNAL_READ_CHUNK_BYTES = 256 * 1024;
const JOURNAL_FLUSH_BATCH_ENTRIES = 256;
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
 * Percent-encoded structural route segments (e.g. `/v1/%63ommands`,
 * `/v%31/commands`) are intentionally NOT decoded here: they remain rejected
 * (`503` while restoring, `404`/`400` after admission) and never dispatch
 * mutations.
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

/**
 * Canonicalizes mounted Spine URL prefixes (`/spine/v1/...`, `/v1/spine/...`)
 * onto `/v1/...` (and `/spine/v1/status` onto `/v1/spine/status`) before
 * checking `BrokerStartupTrafficGate.admits()`, preventing prefixed aliases
 * from bypassing startup admission control.
 */
export function canonicalizeSpineGateTarget(
  rawUrl: string,
  mode: Exclude<SpineDaemonMode, "off">,
): string {
  const parsed = new URL(rawUrl || "/", "http://localhost");
  const match = resolveMountedSpinePath(parsed.pathname, mode);
  if (!match) return rawUrl || "/";
  if (match.kind === "status") return `/v1/spine/status${parsed.search}`;
  return `${match.rewrittenPath}${parsed.search}`;
}

function parseJournalSyncState(raw: string | null): SpineJournalSyncState | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new SpineJournalReconcileError(
      "journal_corrupt_checkpoint",
      "Persisted journal_sync_json in spine store_meta is corrupt; rebuild spine.sqlite.",
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new SpineJournalReconcileError(
      "journal_corrupt_checkpoint",
      "Persisted journal_sync_json in spine store_meta is not an object; rebuild spine.sqlite.",
    );
  }
  const obj = parsed as Record<string, unknown>;
  if (
    obj.version !== 2
    || (obj.status !== "in_progress" && obj.status !== "complete")
    || typeof obj.generationId !== "string" || obj.generationId.length === 0
    || typeof obj.fullBlocks !== "number" || !Number.isSafeInteger(obj.fullBlocks) || obj.fullBlocks < 0
    || typeof obj.fullBlocksChainSha256 !== "string"
    || typeof obj.tailSha256 !== "string"
    || typeof obj.byteOffset !== "number" || !Number.isSafeInteger(obj.byteOffset) || obj.byteOffset < 0
    || typeof obj.entryIndex !== "number" || !Number.isSafeInteger(obj.entryIndex) || obj.entryIndex < 0
  ) {
    throw new SpineJournalReconcileError(
      "journal_corrupt_checkpoint",
      "Persisted journal_sync_json in spine store_meta has invalid fields; rebuild spine.sqlite.",
    );
  }
  return {
    version: 2,
    status: obj.status,
    generationId: obj.generationId,
    fullBlocks: obj.fullBlocks,
    fullBlocksChainSha256: obj.fullBlocksChainSha256,
    tailSha256: obj.tailSha256,
    byteOffset: obj.byteOffset,
    entryIndex: obj.entryIndex,
    linesRead: typeof obj.linesRead === "number" && Number.isSafeInteger(obj.linesRead) ? obj.linesRead : 0,
    malformedLinesSkipped: typeof obj.malformedLinesSkipped === "number" && Number.isSafeInteger(obj.malformedLinesSkipped)
      ? obj.malformedLinesSkipped : 0,
    malformedEntriesSkipped: typeof obj.malformedEntriesSkipped === "number" && Number.isSafeInteger(obj.malformedEntriesSkipped)
      ? obj.malformedEntriesSkipped : 0,
    updatedAt: typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) ? obj.updatedAt : 0,
  };
}

function lstatExists(filePath: string): boolean {
  try {
    lstatSync(filePath);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return false;
    }
    throw error;
  }
}

function sha256Buf(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

function sha256Text(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function readExactAt(fd: number, offset: number, length: number): Buffer {
  if (length <= 0) return Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(length);
  let total = 0;
  while (total < length) {
    const n = readSync(fd, buf, total, length - total, offset + total);
    if (n <= 0) {
      throw new SpineJournalReconcileError(
        "journal_truncated",
        `Unexpected EOF while reading journal continuity block at offset ${offset + total}.`,
      );
    }
    total += n;
  }
  return buf;
}

type VerifiedContinuitySnapshot = {
  fullBlocks: number;
  fullBlocksChainSha256: string;
  tailSha256: string;
  partialBlockBytes: Buffer;
};

/**
 * Computes the exact 64 KiB fixed-block rolling SHA-256 chain across `[0, byteOffset)`
 * and returns the verified trailing partial block bytes (`0..65535`) for strictly
 * in-memory incremental advancement (never rereading `[0, byteOffset)` from disk).
 */
function computeContinuityChain(fd: number, byteOffset: number): VerifiedContinuitySnapshot {
  const fullBlocks = Math.floor(byteOffset / CONTINUITY_BLOCK_BYTES);
  let chain = "";
  for (let b = 0; b < fullBlocks; b += 1) {
    const blockHash = sha256Buf(readExactAt(fd, b * CONTINUITY_BLOCK_BYTES, CONTINUITY_BLOCK_BYTES));
    chain = sha256Text(`${chain}:${blockHash}`);
  }
  const tailLen = byteOffset - fullBlocks * CONTINUITY_BLOCK_BYTES;
  const partialBlockBytes = tailLen > 0
    ? readExactAt(fd, fullBlocks * CONTINUITY_BLOCK_BYTES, tailLen)
    : Buffer.alloc(0);
  const tailSha256 = partialBlockBytes.length > 0 ? sha256Buf(partialBlockBytes) : "";
  return { fullBlocks, fullBlocksChainSha256: chain, tailSha256, partialBlockBytes };
}

/**
 * In-memory 64 KiB fixed-block rolling continuity tracker.
 * Hashes strictly the exact frame bytes consumed during reconciliation — never
 * rereads `[0, byteOffset)` from disk, so an in-place rewrite during a live
 * reconciliation pass can never be silently certified!
 */
class InMemoryContinuityTracker {
  private fullBlocks: number;
  private fullBlocksChainSha256: string;
  private partialBlockBytes: Buffer;
  private tailSha256: string;

  constructor(initial: VerifiedContinuitySnapshot) {
    this.fullBlocks = initial.fullBlocks;
    this.fullBlocksChainSha256 = initial.fullBlocksChainSha256;
    this.partialBlockBytes = initial.partialBlockBytes;
    this.tailSha256 = initial.tailSha256;
  }

  appendConsumedBytes(deltaBytes: Buffer): void {
    if (deltaBytes.length === 0) return;
    let combined = this.partialBlockBytes.length > 0
      ? Buffer.concat([this.partialBlockBytes, deltaBytes])
      : deltaBytes;
    let offset = 0;
    while (combined.length - offset >= CONTINUITY_BLOCK_BYTES) {
      const block = combined.subarray(offset, offset + CONTINUITY_BLOCK_BYTES);
      const blockHash = sha256Buf(block);
      this.fullBlocksChainSha256 = sha256Text(`${this.fullBlocksChainSha256}:${blockHash}`);
      this.fullBlocks += 1;
      offset += CONTINUITY_BLOCK_BYTES;
    }
    this.partialBlockBytes = offset < combined.length
      ? Buffer.from(combined.subarray(offset))
      : Buffer.alloc(0);
    this.tailSha256 = this.partialBlockBytes.length > 0 ? sha256Buf(this.partialBlockBytes) : "";
  }

  snapshot(): { fullBlocks: number; fullBlocksChainSha256: string; tailSha256: string } {
    return {
      fullBlocks: this.fullBlocks,
      fullBlocksChainSha256: this.fullBlocksChainSha256,
      tailSha256: this.tailSha256,
    };
  }
}

const LF_BUF = Buffer.from([10]);

/**
 * Streams physical journal lines from `startOffset` up to `targetFileSize`.
 * Throws `SpineJournalReconcileError("journal_truncated")` immediately if
 * `readSync()` hits premature EOF before reaching `targetFileSize`.
 */
function* readJournalLinesFromFdSync(
  fd: number,
  startOffset: number,
  targetFileSize: number,
): Generator<{ raw: Buffer; frameBytes: Buffer; bytes: number; hasNewline: boolean }> {
  const chunkBuf = Buffer.allocUnsafe(JOURNAL_READ_CHUNK_BYTES);
  let filePos = startOffset;
  let parts: Buffer[] = [];
  let lineLength = 0;

  while (filePos < targetFileSize) {
    const toRead = Math.min(JOURNAL_READ_CHUNK_BYTES, targetFileSize - filePos);
    const n = readSync(fd, chunkBuf, 0, toRead, filePos);
    if (n <= 0) {
      throw new SpineJournalReconcileError(
        "journal_truncated",
        `Premature EOF while reading journal at offset ${filePos} (expected at least ${targetFileSize} bytes).`,
      );
    }
    filePos += n;

    let cursor = 0;
    while (cursor < n) {
      const nl = chunkBuf.indexOf(10, cursor);
      const end = nl < 0 || nl >= n ? n : nl;
      const sliceLen = end - cursor;
      lineLength += sliceLen;
      if (lineLength > JOURNAL_FRAME_LIMITS.bytes) {
        throw new JournalFrameLimitError("journal_frame_byte_limit");
      }
      if (sliceLen > 0) {
        parts.push(Buffer.from(chunkBuf.subarray(cursor, end)));
      }
      if (nl < 0 || nl >= n) break;
      const raw = parts.length === 0
        ? Buffer.alloc(0)
        : parts.length === 1
          ? parts[0]!
          : Buffer.concat(parts, lineLength);
      const frameBytes = raw.length === 0 ? LF_BUF : Buffer.concat([raw, LF_BUF], lineLength + 1);
      yield { raw, frameBytes, bytes: lineLength + 1, hasNewline: true };
      parts = [];
      lineLength = 0;
      cursor = nl + 1;
    }
  }

  if (lineLength > 0) {
    const raw = parts.length === 1 ? parts[0]! : Buffer.concat(parts, lineLength);
    yield { raw, frameBytes: raw, bytes: lineLength, hasNewline: false };
  }
}

/**
 * Synchronously reconciles Spine against `broker-journal.jsonl` from the
 * persisted `store_meta.journal_sync_json` byte offset through current EOF.
 *
 * Guarantees:
 * - Never infers completion from `head.seq > 0`; relies strictly on persisted
 *   checkpoint status (`in_progress` vs `complete`).
 * - Verifies cryptographic continuity over the ENTIRE consumed byte range
 *   `[0, byteOffset)` via a 64 KiB fixed-block rolling SHA-256 chain derived
 *   strictly from exact consumed in-memory bytes (never rereading `[0, byteOffset)`
 *   from disk during advancement); fails closed on truncation or rewrite.
 * - Fails closed on premature EOF / mid-reconciliation truncation (verifies
 *   `fstatSync(fd).size === finalByteOffset` and drains concurrent appends
 *   before sealing `primary` as `complete`).
 * - Opens journal with `O_NOFOLLOW | O_NONBLOCK` + regular-file verification.
 * - Decodes frames with fatal UTF-8 validation and refuses to advance past an
 *   incomplete/torn trailing non-LF EOF fragment.
 * - Enforces shared `journalEntryProblem()` + `mirror.validateTranslatedBatch()`
 *   across ALL members of each physical `journal.batch` before applying any of
 *   them (atomic physical batch quarantine; structural/version faults fail closed).
 * - Atomically commits each 256-entry batch AND final EOF flush with the
 *   updated `store_meta.journal_sync_json` in the same SQLite transaction.
 */
class JournalGrewDuringSealError extends Error {
  constructor(readonly newSize: number) {
    super(`Journal grew to ${newSize} bytes during seal verification.`);
    this.name = "JournalGrewDuringSealError";
  }
}

function resolveMaxSealRetries(explicit: number | undefined): number {
  if (explicit === undefined) return DEFAULT_MAX_SEAL_RETRIES;
  if (typeof explicit !== "number" || !Number.isFinite(explicit) || explicit < 0) {
    return DEFAULT_MAX_SEAL_RETRIES;
  }
  return Math.floor(explicit);
}

function reconcileJournalWithCheckpoint(options: {
  kernel: SpineKernel;
  mirror: SpineShadowMirror;
  mode: Exclude<SpineDaemonMode, "off">;
  journalPath: string | undefined;
  verifyFullContinuity: boolean;
  maxSealRetries?: number;
}): SpineDaemonMigrationReport {
  const { kernel, mirror, mode, journalPath, verifyFullContinuity } = options;
  const maxSealRetries = resolveMaxSealRetries(options.maxSealRetries);
  const markCompleteAtEof = mode === "primary";
  const existing = parseJournalSyncState(kernel.writer.getJournalSyncJson());
  const headBefore = kernel.reader.head();

  const buildReport = (
    overrides: Partial<SpineDaemonMigrationReport>,
    syncState: SpineJournalSyncState | null,
  ): SpineDaemonMigrationReport => ({
    attempted: false,
    migrated: false,
    status: syncState?.status ?? "not_started",
    journalLinesRead: 0,
    journalEntriesDecoded: 0,
    malformedLinesSkipped: 0,
    malformedEntriesSkipped: 0,
    tornTrailingBytes: 0,
    byteOffset: syncState?.byteOffset ?? 0,
    entryIndex: syncState?.entryIndex ?? 0,
    durationMs: 0,
    resultingSeq: kernel.reader.head().seq,
    ...overrides,
  });

  // Already completed primary migration: boot directly from spine.sqlite without reading legacy journal,
  // but still seed the legacy shadow watermark + reconcile pre-member-sync rows once on upgrade.
  if (mode === "primary" && existing?.status === "complete") {
    const idemPrefix = `journal:${existing.generationId}`;
    if (existing.entryIndex > 0 && kernel.reader.getShadowWatermark(idemPrefix) === null) {
      kernel.createShadowMirror().seedLegacyWatermark(idemPrefix, existing.entryIndex);
    }
    return buildReport({}, existing);
  }

  if (!journalPath) {
    if (existing && (existing.status === "in_progress" || existing.byteOffset > 0)) {
      throw new SpineJournalReconcileError(
        "journal_missing",
        "Cannot resume incomplete journal sync without journalPath; rebuild spine.sqlite.",
      );
    }
    return buildReport({}, existing);
  }

  // Validate path safety BEFORE lstat so raw `..` traversal and symlinks are always rejected.
  const safeJournalPath = assertSafeJournalPath(journalPath);

  let sealRetries = 0;
  const consumeSealRetry = (): void => {
    sealRetries += 1;
    if (sealRetries > maxSealRetries) {
      throw new SpineJournalReconcileError(
        "journal_still_growing",
        `Legacy journal continued growing across ${maxSealRetries} seal retries; quiesce the legacy writer and retry primary migration.`,
      );
    }
  };

  // Use lstat-based existence check so broken symlinks are caught and rejected rather than treated as missing.
  // Route the missing-journal primary fast path through a guarded `beforeCommitInTx` seal so a journal created
  // concurrently right before commit cannot be permanently skipped!
  if (!lstatExists(safeJournalPath)) {
    if (existing && (existing.status === "in_progress" || existing.byteOffset > 0)) {
      throw new SpineJournalReconcileError(
        "journal_missing",
        `Cannot resume journal sync: journal file is missing (${safeJournalPath}) while checkpoint is at byte ${existing.byteOffset}.`,
      );
    }
    if (!markCompleteAtEof) {
      return buildReport({}, existing);
    }
    const doneState: SpineJournalSyncState = {
      version: 2,
      status: "complete",
      generationId: randomBytes(8).toString("hex"),
      fullBlocks: 0,
      fullBlocksChainSha256: "",
      tailSha256: "",
      byteOffset: 0,
      entryIndex: 0,
      linesRead: 0,
      malformedLinesSkipped: 0,
      malformedEntriesSkipped: 0,
      updatedAt: Date.now(),
    };
    try {
      kernel.writer.commitBatch([], {
        journalSyncJson: JSON.stringify(doneState),
        beforeCommitInTx: () => {
          if (lstatExists(safeJournalPath)) {
            throw new JournalGrewDuringSealError(1);
          }
        },
      });
      return buildReport({ status: "complete" }, doneState);
    } catch (error) {
      if (!(error instanceof JournalGrewDuringSealError)) {
        throw error;
      }
      // A journal appeared right before the empty-seal transaction committed; fall through and reconcile it!
      consumeSealRetry();
    }
  }

  const start = performance.now();
  const opened = openRegularFileNoFollow(safeJournalPath, "broker journal");

  try {
    const openedBigStat = fs.fstatSync(opened.fd, { bigint: true });
    let targetFileSize = opened.size;
    const generationId = existing?.generationId ?? randomBytes(8).toString("hex");

    // Continuity verification against persisted checkpoint + seed strictly verified in-memory partial block.
    let initialSnapshot: VerifiedContinuitySnapshot = {
      fullBlocks: 0,
      fullBlocksChainSha256: "",
      tailSha256: "",
      partialBlockBytes: Buffer.alloc(0),
    };

    if (existing) {
      if (targetFileSize < existing.byteOffset) {
        throw new SpineJournalReconcileError(
          "journal_truncated",
          `Journal truncated: persisted offset ${existing.byteOffset} exceeds current size ${targetFileSize}; rebuild spine.sqlite.`,
        );
      }
      if (existing.byteOffset > 0) {
        if (verifyFullContinuity) {
          const actual = computeContinuityChain(opened.fd, existing.byteOffset);
          if (
            actual.fullBlocks !== existing.fullBlocks
            || actual.fullBlocksChainSha256 !== existing.fullBlocksChainSha256
            || actual.tailSha256 !== existing.tailSha256
          ) {
            throw new SpineJournalReconcileError(
              "journal_generation_mismatch",
              "Journal continuity check failed: consumed bytes changed since persisted checkpoint; rebuild spine.sqlite.",
            );
          }
          initialSnapshot = actual;
        } else {
          // Fast-path tail verification during live incremental notifyCommitted().
          const tailStart = existing.fullBlocks * CONTINUITY_BLOCK_BYTES;
          const tailLen = existing.byteOffset - tailStart;
          const partialBlockBytes = tailLen > 0 ? readExactAt(opened.fd, tailStart, tailLen) : Buffer.alloc(0);
          const actualTail = partialBlockBytes.length > 0 ? sha256Buf(partialBlockBytes) : "";
          if (actualTail !== existing.tailSha256) {
            throw new SpineJournalReconcileError(
              "journal_generation_mismatch",
              "Journal continuity check failed: trailing consumed block changed since persisted checkpoint; rebuild spine.sqlite.",
            );
          }
          initialSnapshot = {
            fullBlocks: existing.fullBlocks,
            fullBlocksChainSha256: existing.fullBlocksChainSha256,
            tailSha256: existing.tailSha256,
            partialBlockBytes,
          };
        }
      }
    }

    const continuity = new InMemoryContinuityTracker(initialSnapshot);
    const startOffset = existing?.byteOffset ?? 0;
    let cursorOffset = startOffset;
    let cursorEntryIndex = existing?.entryIndex ?? 0;
    let totalLinesRead = existing?.linesRead ?? 0;
    let totalMalformedLines = existing?.malformedLinesSkipped ?? 0;
    let totalMalformedEntries = existing?.malformedEntriesSkipped ?? 0;

    let deltaLinesRead = 0;
    let deltaEntriesDecoded = 0;
    let deltaMalformedLines = 0;
    let deltaMalformedEntries = 0;
    let tornTrailingBytes = 0;

    const makeSyncState = (status: SpineJournalSyncStatus): SpineJournalSyncState => {
      const snap = continuity.snapshot();
      return {
        version: 2,
        status,
        generationId,
        fullBlocks: snap.fullBlocks,
        fullBlocksChainSha256: snap.fullBlocksChainSha256,
        tailSha256: snap.tailSha256,
        byteOffset: cursorOffset,
        entryIndex: cursorEntryIndex,
        linesRead: totalLinesRead,
        malformedLinesSkipped: totalMalformedLines,
        malformedEntriesSkipped: totalMalformedEntries,
        updatedAt: Date.now(),
      };
    };

    /**
     * Phase 2 atomic seal verification executed INSIDE `BEGIN IMMEDIATE` right
     * before `store_meta.journal_sync_json` transitions to `status = "complete"`.
     *
     * Re-opens the journal path with `O_NOFOLLOW | O_NONBLOCK`, verifies:
     * 1. Pre-hash `dev`/`ino` matches opened fd and `size === cursorOffset`
     * 2. Exact cryptographic continuity over `[0, cursorOffset)` matching the
     *    in-memory consumed-byte tracker
     * 3. Post-hash revalidation on BOTH `verifyFd` and `safeJournalPath`:
     *    rejects inode swap, truncation, concurrent append (rolling back seal
     *    to drain), or in-place modification (`mtimeNs`/`ctimeNs` change) that
     *    occurred *during* the SHA-256 pass!
     */
    const verifySealInTx = (): void => {
      let verifyOpened: ReturnType<typeof openRegularFileNoFollow>;
      try {
        verifyOpened = openRegularFileNoFollow(safeJournalPath, "broker journal");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          throw new SpineJournalReconcileError(
            "journal_missing",
            `Journal disappeared during primary seal (${safeJournalPath}).`,
          );
        }
        throw error;
      }
      try {
        const preStat = fs.fstatSync(verifyOpened.fd, { bigint: true });
        const expectedMinSize = BigInt(Math.max(cursorOffset, targetFileSize));
        const cursorBig = BigInt(cursorOffset);

        if (preStat.dev !== openedBigStat.dev || preStat.ino !== openedBigStat.ino) {
          throw new SpineJournalReconcileError(
            "journal_generation_mismatch",
            "Journal file was replaced (inode/device changed) during reconciliation; rebuild spine.sqlite.",
          );
        }
        if (preStat.size < expectedMinSize) {
          throw new SpineJournalReconcileError(
            "journal_truncated",
            `Journal truncated during seal verification (size ${preStat.size} < expected ${expectedMinSize}).`,
          );
        }
        if (preStat.size > cursorBig) {
          throw new JournalGrewDuringSealError(Number(preStat.size));
        }

        if (cursorOffset > 0) {
          const expected = continuity.snapshot();
          const actual = computeContinuityChain(verifyOpened.fd, cursorOffset);
          if (
            actual.fullBlocks !== expected.fullBlocks
            || actual.fullBlocksChainSha256 !== expected.fullBlocksChainSha256
            || actual.tailSha256 !== expected.tailSha256
          ) {
            throw new SpineJournalReconcileError(
              "journal_generation_mismatch",
              "Journal continuity verification failed before primary seal: consumed bytes changed on disk.",
            );
          }
        }

        // Post-hash revalidation on both fd and path to close any TOCTOU window during hashing.
        const postFdStat = fs.fstatSync(verifyOpened.fd, { bigint: true });
        let postPathStat: ReturnType<typeof fs.lstatSync>;
        try {
          postPathStat = fs.lstatSync(safeJournalPath, { bigint: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            throw new SpineJournalReconcileError(
              "journal_missing",
              `Journal disappeared during seal hash verification (${safeJournalPath}).`,
            );
          }
          throw error;
        }
        if (postPathStat.isSymbolicLink() || !postPathStat.isFile()) {
          throw new SpineJournalReconcileError(
            "journal_generation_mismatch",
            "Journal path changed to a non-regular file or symlink during seal verification.",
          );
        }
        if (postPathStat.dev !== preStat.dev || postPathStat.ino !== preStat.ino) {
          throw new SpineJournalReconcileError(
            "journal_generation_mismatch",
            "Journal file was replaced during seal hash verification; rebuild spine.sqlite.",
          );
        }
        if (postFdStat.size < expectedMinSize || postPathStat.size < expectedMinSize) {
          throw new SpineJournalReconcileError(
            "journal_truncated",
            `Journal truncated during seal hash verification (fd=${postFdStat.size}, path=${postPathStat.size}, expected=${expectedMinSize}).`,
          );
        }
        if (postFdStat.size > cursorBig || postPathStat.size > cursorBig) {
          const grownSize = postFdStat.size > postPathStat.size ? postFdStat.size : postPathStat.size;
          throw new JournalGrewDuringSealError(Number(grownSize));
        }
        if (
          postFdStat.mtimeNs !== preStat.mtimeNs
          || postFdStat.ctimeNs !== preStat.ctimeNs
          || postPathStat.mtimeNs !== preStat.mtimeNs
          || postPathStat.ctimeNs !== preStat.ctimeNs
        ) {
          throw new SpineJournalReconcileError(
            "journal_generation_mismatch",
            "Journal modified in place during seal hash verification; rebuild spine.sqlite.",
          );
        }
      } finally {
        try { closeSync(verifyOpened.fd); } catch {}
      }
    };

    const idemPrefix = `journal:${generationId}`;
    if (existing && existing.entryIndex > 0 && kernel.reader.getShadowWatermark(idemPrefix) === null) {
      mirror.seedLegacyWatermark(idemPrefix, existing.entryIndex);
    }

    // Fast path for non-primary shadow when already caught up at EOF.
    if (!markCompleteAtEof && targetFileSize === startOffset) {
      return buildReport(
        {
          durationMs: Number((performance.now() - start).toFixed(2)),
        },
        existing,
      );
    }

    const utf8Decoder = new TextDecoder("utf-8", { fatal: true });
    let pendingBatch = mirror.beginBatch({ idemPrefix, startEntryIndex: cursorEntryIndex });
    let lastCommittedOffset = startOffset;

    const flushInProgress = (): SpineJournalSyncState => {
      const nextState = makeSyncState("in_progress");
      const nextJson = JSON.stringify(nextState);
      mirror.commitBatch(pendingBatch, { journalSyncJson: nextJson });
      pendingBatch = mirror.beginBatch({ idemPrefix, startEntryIndex: cursorEntryIndex });
      lastCommittedOffset = cursorOffset;
      return nextState;
    };

    // Main drain + two-phase atomic seal loop.
    let passStartOffset = startOffset;
    let sealedState: SpineJournalSyncState | null = null;
    while (true) {
      if (targetFileSize > passStartOffset) {
        for (const line of readJournalLinesFromFdSync(opened.fd, passStartOffset, targetFileSize)) {
          // Step 1: Strict UTF-8 + frame decode — isolated from commit & operational errors.
          let decoded: BrokerJournalEntry[];
          try {
            const text = utf8Decoder.decode(line.raw);
            decoded = decodeJournalLine(text);
          } catch (error) {
            // Unsupported journal.batch / generation framing versions always fail closed.
            if (error instanceof UnsupportedJournalFrameError) {
              throw error;
            }
            // An unterminated trailing EOF fragment with invalid UTF-8 or incomplete JSON
            // is a torn/in-flight write: NEVER advance byteOffset past the last complete frame!
            if (!line.hasNewline) {
              tornTrailingBytes = line.bytes;
              break;
            }
            deltaLinesRead += 1;
            totalLinesRead += 1;
            cursorOffset += line.bytes;
            continuity.appendConsumedBytes(line.frameBytes);
            deltaMalformedLines += 1;
            totalMalformedLines += 1;
            continue;
          }

          // Step 2: Single-pass physical-frame validation + translation BEFORE advancing
          // cursorOffset/continuity so operational reader errors never advance checkpoint!
          if (decoded.length === 0) {
            deltaLinesRead += 1;
            totalLinesRead += 1;
            cursorOffset += line.bytes;
            continuity.appendConsumedBytes(line.frameBytes);
            continue;
          }

          // Step 2a: Shared legacy journal record contract across ALL physical batch members
          // (including unprojected kinds & metadata checks), matching broker-journal.ts 100%.
          const problems = decoded.map(journalEntryProblem);
          const structuralProblem = problems.find((p) => p?.structural);
          if (structuralProblem) {
            throw new UnsupportedJournalFrameError(structuralProblem.reason);
          }
          if (problems.some((p) => p !== null)) {
            deltaLinesRead += 1;
            totalLinesRead += 1;
            cursorOffset += line.bytes;
            continuity.appendConsumedBytes(line.frameBytes);
            deltaMalformedEntries += decoded.length;
            totalMalformedEntries += decoded.length;
            continue;
          }

          // Step 2b: Single-pass child-overlay translation + validateSpineCommand() parity.
          // Narrow catch ONLY for recognized validation errors; operational errors propagate!
          try {
            pendingBatch.appendFrame(decoded);
          } catch (error) {
            const isValidationError = error instanceof JournalEntryValidationError
              || (error instanceof SpineError && error.code === "invalid_command");
            if (!isValidationError) {
              throw error;
            }
            deltaLinesRead += 1;
            totalLinesRead += 1;
            cursorOffset += line.bytes;
            continuity.appendConsumedBytes(line.frameBytes);
            deltaMalformedEntries += decoded.length;
            totalMalformedEntries += decoded.length;
            continue;
          }

          // Frame succeeded: batch overlay & commands already promoted atomically.
          deltaLinesRead += 1;
          totalLinesRead += 1;
          cursorOffset += line.bytes;
          continuity.appendConsumedBytes(line.frameBytes);
          deltaEntriesDecoded += decoded.length;
          cursorEntryIndex += decoded.length;

          // Step 3: Threshold batch commit — ALWAYS status = "in_progress" (never bundled with seal!).
          if (pendingBatch.summary().entryCount >= JOURNAL_FLUSH_BATCH_ENTRIES) {
            flushInProgress();
          }
        }
      }

      if (tornTrailingBytes > 0) {
        break;
      }

      // Check post-pass file size for mid-pass truncation before flushing remaining records.
      const liveSize = fs.fstatSync(opened.fd).size;
      if (liveSize < cursorOffset || liveSize < targetFileSize) {
        throw new SpineJournalReconcileError(
          "journal_truncated",
          `Journal truncated during reconciliation (live size ${liveSize} < expected ${Math.max(cursorOffset, targetFileSize)}).`,
        );
      }
      if (markCompleteAtEof && liveSize > cursorOffset) {
        // Flush any newly decoded entries as in_progress before checking retry ceiling so progress isn't lost.
        if (pendingBatch.summary().entryCount > 0 || cursorOffset > lastCommittedOffset) {
          flushInProgress();
        }
        consumeSealRetry();
        passStartOffset = cursorOffset;
        targetFileSize = liveSize;
        continue;
      }

      // Phase 1 final flush: commit any remaining records/offset strictly as `in_progress`.
      if (pendingBatch.summary().entryCount > 0 || cursorOffset > lastCommittedOffset) {
        flushInProgress();
      }

      if (!markCompleteAtEof) {
        break;
      }

      // Phase 2 atomic seal: verify inode identity, size, and full continuity chain INSIDE BEGIN IMMEDIATE!
      const candidateComplete = makeSyncState("complete");
      try {
        kernel.writer.commitBatch([], {
          journalSyncJson: JSON.stringify(candidateComplete),
          beforeCommitInTx: verifySealInTx,
        });
        sealedState = candidateComplete;
        break;
      } catch (error) {
        if (error instanceof JournalGrewDuringSealError) {
          // Journal grew concurrently before/during seal tx; enforce bounded retry ceiling then drain.
          consumeSealRetry();
          passStartOffset = cursorOffset;
          targetFileSize = error.newSize;
          continue;
        }
        throw error;
      }
    }

    // If a torn trailing non-LF frame was encountered at EOF:
    // - Persist all complete frames decoded BEFORE the torn fragment at `cursorOffset` (`status: "in_progress"`).
    // - In `primary` mode, FAIL CLOSED (never mark `complete` while trailing bytes remain unresolved!).
    // - In `shadow` mode, hold cleanly at `cursorOffset` so appending the remaining bytes self-heals on next catch-up.
    if (tornTrailingBytes > 0) {
      const heldState = cursorOffset > lastCommittedOffset || pendingBatch.summary().entryCount > 0
        ? flushInProgress()
        : (parseJournalSyncState(kernel.writer.getJournalSyncJson()) ?? existing);
      if (markCompleteAtEof) {
        throw new SpineJournalReconcileError(
          "torn_trailing_frame",
          `Incomplete trailing journal frame (${tornTrailingBytes} bytes at offset ${cursorOffset}); repair or finish writing the journal before primary cutover.`,
        );
      }
      const seqAfter = kernel.reader.head().seq;
      return buildReport(
        {
          attempted: true,
          migrated: seqAfter > headBefore.seq || deltaEntriesDecoded > 0,
          status: heldState?.status ?? "in_progress",
          journalLinesRead: deltaLinesRead,
          journalEntriesDecoded: deltaEntriesDecoded,
          malformedLinesSkipped: deltaMalformedLines,
          malformedEntriesSkipped: deltaMalformedEntries,
          tornTrailingBytes,
          durationMs: Number((performance.now() - start).toFixed(2)),
          resultingSeq: seqAfter,
        },
        heldState,
      );
    }

    const finalState = sealedState ?? parseJournalSyncState(kernel.writer.getJournalSyncJson()) ?? existing;
    const seqAfter = kernel.reader.head().seq;

    return buildReport(
      {
        attempted: targetFileSize > startOffset || (markCompleteAtEof && existing !== null) || deltaLinesRead > 0,
        migrated: seqAfter > headBefore.seq || deltaEntriesDecoded > 0,
        status: finalState?.status ?? "not_started",
        journalLinesRead: deltaLinesRead,
        journalEntriesDecoded: deltaEntriesDecoded,
        malformedLinesSkipped: deltaMalformedLines,
        malformedEntriesSkipped: deltaMalformedEntries,
        tornTrailingBytes: 0,
        durationMs: Number((performance.now() - start).toFixed(2)),
        resultingSeq: seqAfter,
      },
      finalState,
    );
  } finally {
    try { closeSync(opened.fd); } catch {}
  }
}

const SPINE_NODE_COLLECTION_QUERY_PARAMS = ["limit", "before", "after", "id", "meshId", "scope", "maxBytes"] as const;

function hasSpineClientHeader(headers: RuntimeHttpRequestLike["headers"] | undefined): boolean {
  if (!headers) return false;
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== "x-openscout-spine") continue;
    if (Array.isArray(value)) return value.some((item) => item.trim() === "1");
    if (typeof value === "string" && value.trim() === "1") return true;
  }
  return false;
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

  const safeControlHome = assertNoSymlinkPath(options.controlHome, "controlHome", "dir");
  const rawDbPath = options.dbPath ?? env.OPENSCOUT_SPINE_DB_PATH?.trim() ?? join(safeControlHome, "spine.sqlite");
  const rawBlobsDir = options.blobsDir ?? (rawDbPath === ":memory:" ? undefined : join(dirname(rawDbPath), "blobs"));
  const safeStorage = assertSafeSpineStoragePaths(rawDbPath, rawBlobsDir);
  const safeJournalPath = options.journalPath ? assertSafeJournalPath(options.journalPath) : undefined;

  if (safeStorage.dbPath !== ":memory:") {
    mkdirSync(dirname(safeStorage.dbPath), { recursive: true });
  }

  const kernel = openSpineKernel({
    dbPath: safeStorage.dbPath,
    blobsDir: safeStorage.blobsDir ?? undefined,
    nodeId: options.nodeId,
    synchronous: options.synchronous ?? "NORMAL",
  });

  let gcTimer: ReturnType<typeof setInterval> | null = null;
  try {
    const bootToken = `${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
    const mirror = kernel.createShadowMirror({ idemPrefix: `shadow_${bootToken}` });

    let closed = false;
    let reconciling = false;
    let reconcilePending = false;
    let reconcileNeeded = false;
    let shadowErrorCount = 0;
    let shadowLastError: string | null = null;

    let latestMigration = reconcileJournalWithCheckpoint({
      kernel,
      mirror,
      mode,
      journalPath: safeJournalPath,
      verifyFullContinuity: true,
      maxSealRetries: options.maxSealRetries,
    });

    const gcIntervalMs = mode === "primary" ? resolveGcIntervalMs(options.endpointGcIntervalMs, env) : 0;
    const gcStats: SpineEndpointGcStats = {
      enabled: mode === "primary" && gcIntervalMs > 0,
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

    const runSerializedReconcile = (verifyFullContinuity: boolean): SpineDaemonMigrationReport => {
      if (closed) {
        throw new Error("SpineDaemonBridge is closed.");
      }
      if (reconciling) {
        reconcilePending = true;
        return latestMigration;
      }
      reconciling = true;
      try {
        let report = latestMigration;
        let fullCheck = verifyFullContinuity;
        do {
          reconcilePending = false;
          report = reconcileJournalWithCheckpoint({
            kernel,
            mirror,
            mode,
            journalPath: safeJournalPath,
            verifyFullContinuity: fullCheck,
            maxSealRetries: options.maxSealRetries,
          });
          latestMigration = report;
          reconcileNeeded = false;
          fullCheck = false;
        } while (reconcilePending && !closed);
        return report;
      } finally {
        reconciling = false;
      }
    };

    const reconcileJournal = (): SpineDaemonMigrationReport => runSerializedReconcile(true);

    const canonicalizeGateTarget = (rawUrl: string): string => canonicalizeSpineGateTarget(rawUrl, mode);

    const status = (): SpineDaemonStatus => {
      const mirrorStats = mode === "shadow" ? mirror.getStats() : null;
      return {
        mode,
        dbName: basename(safeStorage.dbPath),
        head: kernel.reader.head(),
        shadow: mirrorStats
          ? {
              ...mirrorStats,
              errorCount: mirrorStats.errorCount + shadowErrorCount,
              lastError: shadowLastError ?? mirrorStats.lastError,
              reconcileNeeded,
            }
          : null,
        migration: { ...latestMigration },
        journalSync: parseJournalSyncState(kernel.writer.getJournalSyncJson()),
        endpointGc: { ...gcStats },
      };
    };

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
      const cleanPath = parsedUrl.pathname.replace(/\/+$/, "") || "/";
      const isPrefixed = cleanPath.startsWith("/spine/v1/") || cleanPath.startsWith("/v1/spine/");
      if (mode === "primary" && !isPrefixed && match.kind === "spine") {
        // Spine only handles POST on /v1/commands; non-GET/HEAD requests on unprefixed
        // collection paths (e.g. POST /v1/messages, POST /v1/invocations, DELETE /v1/endpoints/:id)
        // must fall through to legacy broker-http-router.ts while Wave 2 writes stay active.
        if (match.rewrittenPath !== "/v1/commands" && method !== "GET" && method !== "HEAD") {
          return false;
        }
        // Bare GET /v1/node belongs to legacy broker-http-router.ts (local NodeDefinition)
        // unless the caller identifies itself as a Spine client or passes Spine collection query params.
        if (
          match.rewrittenPath === "/v1/node"
          && !hasSpineClientHeader(req.headers)
          && !SPINE_NODE_COLLECTION_QUERY_PARAMS.some((param) => parsedUrl.searchParams.has(param))
        ) {
          return false;
        }
      }

      if (options.startupGate) {
        const gateTarget = canonicalizeGateTarget(rawUrl);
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
            detail: startup.nextRetryAt !== undefined
              ? "Dispatch is paused while SQLite recovers. Scout retries automatically. Retry the same request ID once mutationsAdmitted is true."
              : "This route requires context that is still restoring. Registration and covered reads are available as reported by startup capabilities.",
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
      + (latestMigration.migrated
        ? ` migrated=${latestMigration.journalEntriesDecoded} status=${latestMigration.status} (${latestMigration.durationMs}ms)`
        : ""),
    );

    return {
      mode,
      dbPath: safeStorage.dbPath,
      kernel,
      mirror: mode === "shadow" ? mirror : null,
      get migration() {
        return latestMigration;
      },
      canonicalizeGateTarget,
      reconcileJournal,
      notifyCommitted(entries: BrokerJournalEntry[]) {
        if (closed) return;
        if (mode === "primary") {
          // During Wave 2, legacy broker write routes still commit through broker-journal.ts.
          // Mirror committed entries straight into spine.sqlite so live writes advance head().seq
          // and stream over Spine SSE without rewriting the complete journal checkpoint.
          if (entries.length === 0) return;
          const beforeErr = mirror.getStats().errorCount;
          mirror.notifyCommitted(entries);
          if (mirror.getStats().errorCount > beforeErr) {
            shadowErrorCount += 1;
            shadowLastError = mirror.getStats().lastError;
          }
          return;
        }
        // When backed by a live broker-journal.jsonl file in shadow mode, reconcile directly from the
        // persisted byte offset so live mirroring stays atomically checkpointed and any
        // prior mirror error self-heals in exact journal order on the next commit.
        if (safeJournalPath && lstatExists(safeJournalPath)) {
          try {
            runSerializedReconcile(reconcileNeeded);
            return;
          } catch (error) {
            reconcileNeeded = true;
            shadowErrorCount += 1;
            shadowLastError = error instanceof Error ? error.message : String(error);
            return;
          }
        }
        const beforeErr = mirror.getStats().errorCount;
        mirror.notifyCommitted(entries);
        if (mirror.getStats().errorCount > beforeErr) {
          reconcileNeeded = true;
        }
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
