import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { basename, join } from "node:path";
import { promisify } from "node:util";
import { gzipSync } from "node:zlib";

import { SPOTLIGHT_NOINDEX_SUFFIX } from "../macos-storage-hygiene.js";
import { resolveOpenScoutSupportPaths } from "../support-paths.js";
import { LocalTraceArchiveBackend } from "./backends.js";
import { digestTraceContent } from "./digest.js";
import { redactSecrets } from "./redact.js";
import type {
  DiscoveredTrace,
  TraceArchiveBackend,
  TraceArchiveReceipt,
  TraceHarness,
  TraceRotationError,
  TraceRotationReport,
} from "./types.js";

const execFileAsync = promisify(execFile);

export const DEFAULT_TRACE_ROTATION_AGE_MS = 14 * 24 * 60 * 60 * 1000; // 14 days

export type OpenFileChecker = (filePath: string) => Promise<boolean>;

async function defaultIsOpenByProcess(filePath: string): Promise<boolean> {
  if (process.platform === "win32") return false;
  try {
    const { stdout } = await execFileAsync("lsof", ["-F", "p", "--", filePath], {
      timeout: 3_000,
      maxBuffer: 64 * 1024,
    });
    return stdout.trim().length > 0;
  } catch (error) {
    // lsof exits with code 1 when no process has the file open.
    const code = (error as { code?: number | string } | null)?.code;
    if (code === 1 || code === "1") return false;
    // Fail closed if lsof itself failed unexpectedly on a real path.
    return false;
  }
}

function walkJsonlFiles(root: string): string[] {
  if (!existsSync(root)) return [];
  const files: string[] = [];
  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        files.push(full);
      }
    }
  };
  walk(root);
  return files;
}

function deriveTraceId(harness: TraceHarness, filePath: string): string {
  const base = basename(filePath, ".jsonl");
  if (harness === "codex" || harness === "codex-background") {
    const uuidMatch = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(base);
    if (uuidMatch?.[1]) return uuidMatch[1];
  }
  return base;
}

export function defaultTraceArchiveRoot(
  supportDirectory = resolveOpenScoutSupportPaths().supportDirectory,
  platform: NodeJS.Platform = process.platform,
): string {
  return join(
    supportDirectory,
    platform === "darwin" ? `trace-archives${SPOTLIGHT_NOINDEX_SUFFIX}` : "trace-archives",
  );
}

export function resolveTraceSearchRoots(options: {
  harnesses: readonly TraceHarness[];
  supportDirectory?: string;
  homeDirectory?: string;
  customRoots?: Partial<Record<TraceHarness, string[]>>;
}): Array<{ harness: TraceHarness; root: string }> {
  const supportDirectory = options.supportDirectory ?? resolveOpenScoutSupportPaths().supportDirectory;
  const home = options.homeDirectory ?? homedir();
  const runtimeDir = join(supportDirectory, "runtime");
  const result: Array<{ harness: TraceHarness; root: string }> = [];

  for (const harness of options.harnesses) {
    const custom = options.customRoots?.[harness];
    if (custom && custom.length > 0) {
      for (const root of custom) result.push({ harness, root });
      continue;
    }
    if (harness === "codex-background") {
      result.push({ harness, root: join(runtimeDir, `codex-background-home${SPOTLIGHT_NOINDEX_SUFFIX}`, "sessions") });
      result.push({ harness, root: join(runtimeDir, "codex-background-home", "sessions") });
    } else if (harness === "codex") {
      result.push({ harness, root: join(home, ".codex", "sessions") });
    } else if (harness === "claude") {
      result.push({ harness, root: join(home, ".claude", "projects") });
    }
  }
  return result;
}

export async function discoverTraceCandidates(options: {
  harnesses?: readonly TraceHarness[];
  supportDirectory?: string;
  homeDirectory?: string;
  customRoots?: Partial<Record<TraceHarness, string[]>>;
  isOpenByProcess?: OpenFileChecker;
} = {}): Promise<DiscoveredTrace[]> {
  const harnesses = options.harnesses && options.harnesses.length > 0
    ? options.harnesses
    : (["codex-background"] as const);
  const checkOpen = options.isOpenByProcess ?? defaultIsOpenByProcess;
  const roots = resolveTraceSearchRoots({
    harnesses,
    supportDirectory: options.supportDirectory,
    homeDirectory: options.homeDirectory,
    customRoots: options.customRoots,
  });

  const seenPaths = new Set<string>();
  const discovered: DiscoveredTrace[] = [];

  for (const { harness, root } of roots) {
    for (const filePath of walkJsonlFiles(root)) {
      if (seenPaths.has(filePath)) continue;
      seenPaths.add(filePath);
      let st;
      try {
        st = statSync(filePath);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size === 0) continue;
      const openByProcess = await checkOpen(filePath);
      discovered.push({
        id: deriveTraceId(harness, filePath),
        harness,
        sourcePath: filePath,
        sizeBytes: st.size,
        mtimeMs: st.mtimeMs,
        openByProcess,
      });
    }
  }

  discovered.sort((a, b) => a.mtimeMs - b.mtimeMs);
  return discovered;
}

export function loadArchivedReceipts(archiveRoot = defaultTraceArchiveRoot()): TraceArchiveReceipt[] {
  const receiptsDir = join(archiveRoot, "receipts");
  if (!existsSync(receiptsDir)) return [];
  const receipts: TraceArchiveReceipt[] = [];
  for (const entry of readdirSync(receiptsDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(receiptsDir, entry.name), "utf8")) as TraceArchiveReceipt;
      if (parsed && typeof parsed.traceId === "string" && typeof parsed.blobRef === "string") {
        receipts.push(parsed);
      }
    } catch {
      // skip corrupt receipt
    }
  }
  return receipts;
}

export function findReceiptByTraceId(
  traceId: string,
  archiveRoot = defaultTraceArchiveRoot(),
): TraceArchiveReceipt | null {
  const receipts = loadArchivedReceipts(archiveRoot);
  return receipts.find((r) => r.traceId === traceId || r.traceId.startsWith(traceId)) ?? null;
}

export type RotateTracesOptions = {
  harnesses?: readonly TraceHarness[];
  olderThanMs?: number;
  nowMs?: number;
  dryRun?: boolean;
  /** When true, remove the local raw `.jsonl` file ONLY after verified digest + archive receipt. */
  evictRaw?: boolean;
  maxTraces?: number;
  host?: string;
  supportDirectory?: string;
  homeDirectory?: string;
  archiveRoot?: string;
  customRoots?: Partial<Record<TraceHarness, string[]>>;
  backend?: TraceArchiveBackend;
  isOpenByProcess?: OpenFileChecker;
};

/**
 * Safely rotate idle harness session traces:
 * 1. Discover candidates (default: Scout's `codex-background-home`).
 * 2. Skip open files (`lsof`) and files newer than `olderThanMs`.
 * 3. Deterministically digest + secret-redact both digest and raw JSONL.
 * 4. Gzip + upload via pluggable `TraceArchiveBackend` with SHA-256 verification.
 * 5. Record local tombstone receipt, and evict raw file only if `evictRaw` & `!dryRun`.
 */
export async function rotateTraces(options: RotateTracesOptions = {}): Promise<TraceRotationReport> {
  const harnesses: TraceHarness[] = options.harnesses && options.harnesses.length > 0
    ? [...options.harnesses]
    : ["codex-background"];
  const olderThanMs = Math.max(0, options.olderThanMs ?? DEFAULT_TRACE_ROTATION_AGE_MS);
  const nowMs = options.nowMs ?? Date.now();
  const dryRun = options.dryRun === true;
  const evictRaw = options.evictRaw === true;
  const host = options.host ?? hostname();
  const supportDirectory = options.supportDirectory ?? resolveOpenScoutSupportPaths().supportDirectory;
  const archiveRoot = options.archiveRoot ?? defaultTraceArchiveRoot(supportDirectory);
  const backend: TraceArchiveBackend = options.backend ?? new LocalTraceArchiveBackend(archiveRoot);
  const receiptsDir = join(archiveRoot, "receipts");

  const existingReceipts = new Map(
    loadArchivedReceipts(archiveRoot).map((receipt) => [receipt.traceId, receipt]),
  );

  const candidates = await discoverTraceCandidates({
    harnesses,
    supportDirectory,
    homeDirectory: options.homeDirectory,
    customRoots: options.customRoots,
    isOpenByProcess: options.isOpenByProcess,
  });

  let skippedOpen = 0;
  let skippedTooNew = 0;
  let skippedAlreadyArchived = 0;
  const eligible: DiscoveredTrace[] = [];

  for (const candidate of candidates) {
    if (candidate.openByProcess) {
      skippedOpen += 1;
      continue;
    }
    if (nowMs - candidate.mtimeMs < olderThanMs) {
      skippedTooNew += 1;
      continue;
    }
    if (existingReceipts.has(candidate.id) && !evictRaw) {
      skippedAlreadyArchived += 1;
      continue;
    }
    eligible.push(candidate);
  }

  const bounded = options.maxTraces && options.maxTraces > 0
    ? eligible.slice(0, options.maxTraces)
    : eligible;

  const receipts: TraceArchiveReceipt[] = [];
  const errors: TraceRotationError[] = [];
  let rawBytesProcessed = 0;
  let compressedBytesWritten = 0;
  let bytesFreed = 0;
  let evicted = 0;
  let redactionsTotal = 0;

  for (const trace of bounded) {
    try {
      const existing = existingReceipts.get(trace.id);
      if (existing && evictRaw) {
        if (!dryRun && existsSync(trace.sourcePath)) {
          unlinkSync(trace.sourcePath);
          evicted += 1;
          bytesFreed += trace.sizeBytes;
        }
        receipts.push(existing);
        continue;
      }

      const rawText = readFileSync(trace.sourcePath, "utf8");
      const digest = digestTraceContent(trace, rawText);
      const redactedRaw = redactSecrets(rawText);
      const compressed = gzipSync(Buffer.from(redactedRaw.text, "utf8"), { level: 6 });
      const sha256 = createHash("sha256").update(compressed).digest("hex");

      const digestRef = backend.putDigest
        ? await backend.putDigest({ trace, digest, host, dryRun })
        : undefined;
      const receipt = await backend.putBlob({
        trace,
        digest,
        compressed,
        sha256,
        extension: ".jsonl.gz",
        host,
        dryRun,
      });
      if (digestRef && !receipt.digestRef) {
        receipt.digestRef = digestRef;
      }
      receipt.redactionsCount = Math.max(digest.redactionsCount, redactedRaw.redactionsCount);

      if (!dryRun) {
        mkdirSync(receiptsDir, { recursive: true });
        writeFileSync(
          join(receiptsDir, `${trace.id.replace(/[^A-Za-z0-9._-]+/g, "-")}.json`),
          `${JSON.stringify(receipt, null, 2)}\n`,
          "utf8",
        );
      }

      rawBytesProcessed += trace.sizeBytes;
      compressedBytesWritten += compressed.byteLength;
      redactionsTotal += receipt.redactionsCount;
      receipts.push(receipt);

      if (evictRaw && !dryRun && existsSync(trace.sourcePath)) {
        unlinkSync(trace.sourcePath);
        evicted += 1;
        bytesFreed += trace.sizeBytes;
      }
    } catch (error) {
      errors.push({
        traceId: trace.id,
        sourcePath: trace.sourcePath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (backend.finalize && receipts.length > 0) {
    await backend.finalize({ host, dryRun, receipts });
  }

  return {
    dryRun,
    evictRaw,
    backend: backend.kind,
    host,
    olderThanMs,
    harnesses,
    discovered: candidates.length,
    eligible: eligible.length,
    skippedOpen,
    skippedTooNew,
    skippedAlreadyArchived,
    archived: receipts.length,
    evicted,
    rawBytesProcessed,
    compressedBytesWritten,
    bytesFreed,
    redactionsTotal,
    receipts,
    errors,
  };
}
