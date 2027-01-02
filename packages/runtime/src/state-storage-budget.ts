import { createReadStream, createWriteStream, existsSync, type Dirent } from "node:fs";
import { lstat, readdir, readFile, rename, rm, rmdir, statfs, unlink, utimes } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";

import { codexIdleProbe, filesIdle, packIdleFile, unchanged, vacuumIdleCodex, type IdleProbe } from "./idle-storage.js";
import { spoolSessionKey } from "./session-hub/spool.js";
import { trimStatuslineHistory } from "./statusline-history.js";
import { CODEX_BACKGROUND_HOMES } from "./support-paths.js";
import { assertNoSymlinkPath, assertSafeSpineStoragePaths } from "./spine/path-safety.js";
import { preflightSpineSchemaVersion } from "./spine/schema.js";
import { openControlPlaneSqliteDatabase, type ControlPlaneSqliteTransactionalDatabase } from "./sqlite-adapter.js";

export type HistoricalPartitionPruneReport = {
  beforeBytes: number;
  afterBytes: number;
  reclaimedBytes: number;
  orphanPartitions: string[];
  prunedPartitions: string[];
};

const MIB = 1024 * 1024;
const HOUR_MS = 60 * 60 * 1_000;

export type StateStorageTier = "hot" | "cold" | "ephemeral";

export type StateStorageBucketName =
  | "controlPlaneLive"
  | "historyPartitions"
  | "runtimeCodexHome"
  | "stateArtifacts"
  | "runtimeAgents"
  | "devInstances"
  | "logs";

export type StateStorageBudgetPaths = {
  supportDirectory: string;
  controlHome: string;
  logsDirectory?: string;
  runtimeDirectory?: string;
  instancesDirectory?: string;
};

export type StateStorageBudgetConfig = {
  enforce: boolean;
  maxTotalBytes: number;
  warnPercent: number;
  runawayBytesPerHour: number;
  activeGraceMs: number;
  instanceGraceMs: number;
  staleAgentRegistrationsWarning: number;
  bucketCaps: Record<StateStorageBucketName, number>;
};

export const DEFAULT_STATE_STORAGE_BUDGET_MB = Object.freeze({
  total: 1536,
  controlPlaneLive: 512,
  historyPartitions: 256,
  runtimeCodexHome: 256,
  stateArtifacts: 192,
  runtimeAgents: 192,
  devInstances: 64,
  logs: 64,
  runawayPerHour: 100,
});

export const DEFAULT_STATE_STORAGE_WARN_PERCENT = 80;
export const DEFAULT_STALE_AGENT_REGISTRATIONS_WARNING = 1000;
const MIN_COMPRESS_BYTES = 4 * 1024;
const DRY_RUN_GZIP_RATIO = 0.25;
const DEFAULT_ACTIVE_GRACE_MS = 2 * HOUR_MS;
const DEFAULT_INSTANCE_GRACE_MS = 24 * HOUR_MS;
const MIN_RUNAWAY_WINDOW_MS = 60_000;
const MIN_RUNAWAY_DELTA_BYTES = 25 * MIB;

/**
 * Authoritative registry of every SQLite database file allowed in
 * `@openscout/runtime`. Guarded by a unit test so no new persistent SQLite
 * store can be introduced without declaring its storage tier and budget owner.
 */
export const REGISTERED_RUNTIME_SQLITE_STORES = Object.freeze({
  "spine.sqlite": { tier: "hot", owner: "controlPlaneLive" },
  "tool-use-index.sqlite": { tier: "cold", owner: "toolUseIndex" },
  "legacy-copy.sqlite": { tier: "ephemeral", owner: "spineReplay" },
  "control-plane.sqlite": { tier: "hot", owner: "controlPlaneLive" },
  "catalog.sqlite": { tier: "hot", owner: "controlPlaneLive" },
  "quarantine.sqlite": { tier: "hot", owner: "controlPlaneLive" },
  "feed.sqlite": { tier: "hot", owner: "controlPlaneLive" },
  "web-state.sqlite": { tier: "hot", owner: "controlPlaneLive" },
  "knowledge.sqlite": { tier: "cold", owner: "knowledgeStorageBudget" },
  "memory.sqlite": { tier: "cold", owner: "memoryStore" },
  "otel-observations.sqlite": { tier: "ephemeral", owner: "otlpObservations" },
  "github-mirror.sqlite": { tier: "ephemeral", owner: "githubMirrorCache" },
  "routing.sqlite": { tier: "hot", owner: "routingStore" },
  "v2-routing.sqlite": { tier: "hot", owner: "v2RoutingStore" },
  "launch-admission.sqlite": { tier: "ephemeral", owner: "launchAdmissionLease" },
  "owner-lock.sqlite": { tier: "ephemeral", owner: "roomListenerLock" },
  "sandbox-leases.sqlite": { tier: "ephemeral", owner: "sandboxLeases" },
  "session-attribution.sqlite": { tier: "cold", owner: "sessionAttribution" },
  // The memory store's rebuildable index at cache/memory/index.sqlite. The Markdown files are the truth.
  "index.sqlite": { tier: "cold", owner: "memoryStoreCache" },
  // Watermarks, seen events and suggestions for the workspace suggestion box.
  "workspace-suggestions.db": { tier: "cold", owner: "workspaceSuggestions" },
  // A VACUUM INTO copy in a temporary directory, removed when the rehearsal ends.
  "spine-rehearsal.sqlite": { tier: "ephemeral", owner: "spineCutoverRehearsal" },
  // The Linear comment idempotency ledger. A pending row blocks a resend, so it is never pruned.
  "linear-comments.sqlite": { tier: "hot", owner: "linearCommentLedger" },
} as const);

export type StateStorageBucketMeasurement = {
  name: StateStorageBucketName;
  label: string;
  tier: StateStorageTier;
  path: string;
  bytes: number;
  warnBytes: number;
  maxBytes: number;
  nearBudget: boolean;
  overBudget: boolean;
  percentUsed: number;
  autoPrune: boolean;
  growthBytesPerHour: number | null;
  runaway: boolean;
};

export type StateStorageBudgetStatus = {
  checkedAt: number | null;
  enforcedAt: number | null;
  enforce: boolean;
  state: "unknown" | "ready" | "warning" | "over_budget" | "runaway";
  totalBytes: number;
  warnTotalBytes: number;
  maxTotalBytes: number;
  nearTotalBudget: boolean;
  overTotalBudget: boolean;
  buckets: Record<StateStorageBucketName, StateStorageBucketMeasurement>;
  warningBuckets: StateStorageBucketName[];
  runawayBuckets: StateStorageBucketName[];
  warnings: string[];
  staleAgentRegistrations: {
    count: number | null;
    warningThreshold: number;
    aboveWarning: boolean;
  };
  lastPrune: {
    ranAt: number;
    reclaimedBytes: number;
    savedByCompressionBytes: number;
    reclaimedByEvictionBytes: number;
    reclaimedByCompactionBytes: number;
    compressedItems: number;
    removedItems: number;
    historyPrunedPartitions: number;
    dryRun: boolean;
  } | null;
  detail?: string;
};

export type StateStorageCompressedItem = {
  bucket: StateStorageBucketName;
  sourcePath: string;
  archivePath: string;
  beforeBytes: number;
  afterBytes: number;
  savedBytes: number;
  mtimeMs: number;
};

export type StateStoragePruneItem = {
  bucket: StateStorageBucketName;
  path: string;
  bytes: number;
  mtimeMs: number;
};

export type StateStoragePruneReport = {
  ranAt: number;
  dryRun: boolean;
  beforeTotalBytes: number;
  afterTotalBytes: number;
  reclaimedBytes: number;
  savedByCompressionBytes: number;
  reclaimedByEvictionBytes: number;
  reclaimedByCompactionBytes: number;
  compressedItems: StateStorageCompressedItem[];
  removedItems: StateStoragePruneItem[];
  historyReport: HistoricalPartitionPruneReport | null;
  buckets: Record<
    StateStorageBucketName,
    {
      beforeBytes: number;
      afterBytes: number;
      reclaimedBytes: number;
      savedByCompressionBytes: number;
      compressedCount: number;
      removedCount: number;
    }
  >;
};

const BUCKET_META: Record<StateStorageBucketName, { label: string; tier: StateStorageTier; autoPrune: boolean }> = {
  controlPlaneLive: { label: "control-plane live", tier: "hot", autoPrune: false },
  historyPartitions: { label: "history partitions", tier: "cold", autoPrune: true },
  runtimeCodexHome: { label: "codex background home", tier: "cold", autoPrune: true },
  stateArtifacts: { label: "operational artifacts", tier: "cold", autoPrune: true },
  runtimeAgents: { label: "runtime agents", tier: "cold", autoPrune: true },
  devInstances: { label: "dev instances", tier: "cold", autoPrune: true },
  logs: { label: "service logs", tier: "ephemeral", autoPrune: true },
};

// Session rollouts are required to resume threads, even after their processes exit.
const CODEX_PRUNABLE_SUBDIRS = [
  "generated_images",
  "cache",
  "tmp",
  "shell_snapshots",
] as const;

const STATE_ARTIFACT_SUPPORT_SUBDIRS = [
  "deployments",
  "work-archives",
  "world-team-history",
  "backups",
] as const;

const STATE_ARTIFACT_CONTROL_SUBDIRS = [
  "release-train",
  "release-evidence",
  "validation",
  "request-receipts",
  "backlog",
] as const;

const JOURNAL_BACKUP_FILENAME_RE = /^broker-journal\.jsonl\.bak-/u;

const CONTROL_PLANE_LIVE_FILES = [
  "spine.sqlite",
  "spine.sqlite-wal",
  "control-plane.sqlite",
  "control-plane.sqlite-wal",
  "broker-journal.jsonl",
  "broker-journal.jsonl.quarantine.sqlite",
  "broker-journal.jsonl.quarantine.sqlite-wal",
  "feed.sqlite",
  "feed.sqlite-wal",
  "web-state.sqlite",
  "web-state.sqlite-wal",
  join("history", "catalog.sqlite"),
] as const;

function parseEnvMb(raw: string | undefined, fallbackMb: number): number {
  if (raw === undefined || raw.trim() === "") return fallbackMb * MIB;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed < 0) return fallbackMb * MIB;
  return Math.floor(parsed * MIB);
}

function parseEnvCount(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || parsed < 0) return fallback;
  return parsed;
}

export function resolveStateStorageBudgetConfig(
  env: Record<string, string | undefined> = process.env,
): StateStorageBudgetConfig {
  const maxTotalBytes = parseEnvMb(env.OPENSCOUT_STORAGE_MAX_STATE_MB, DEFAULT_STATE_STORAGE_BUDGET_MB.total);
  const enforceFlag = env.OPENSCOUT_STORAGE_BUDGET_ENFORCE?.trim().toLowerCase();
  const enforce = maxTotalBytes > 0 && enforceFlag !== "0" && enforceFlag !== "false";
  const rawWarnPercent = parseEnvCount(env.OPENSCOUT_STORAGE_WARN_PERCENT, DEFAULT_STATE_STORAGE_WARN_PERCENT);
  const warnPercent = Math.min(99, Math.max(10, rawWarnPercent));

  return {
    enforce,
    maxTotalBytes,
    warnPercent,
    runawayBytesPerHour: parseEnvMb(env.OPENSCOUT_STORAGE_RUNAWAY_MB_PER_HOUR, DEFAULT_STATE_STORAGE_BUDGET_MB.runawayPerHour),
    activeGraceMs: DEFAULT_ACTIVE_GRACE_MS,
    instanceGraceMs: DEFAULT_INSTANCE_GRACE_MS,
    staleAgentRegistrationsWarning: parseEnvCount(
      env.OPENSCOUT_STORAGE_STALE_AGENTS_WARNING,
      DEFAULT_STALE_AGENT_REGISTRATIONS_WARNING,
    ),
    bucketCaps: {
      controlPlaneLive: parseEnvMb(env.OPENSCOUT_STORAGE_HOT_MAX_MB, DEFAULT_STATE_STORAGE_BUDGET_MB.controlPlaneLive),
      historyPartitions: parseEnvMb(env.OPENSCOUT_STORAGE_HISTORY_MAX_MB, DEFAULT_STATE_STORAGE_BUDGET_MB.historyPartitions),
      runtimeCodexHome: parseEnvMb(env.OPENSCOUT_STORAGE_RUNTIME_CODEX_MAX_MB, DEFAULT_STATE_STORAGE_BUDGET_MB.runtimeCodexHome),
      stateArtifacts: parseEnvMb(env.OPENSCOUT_STORAGE_ARTIFACTS_MAX_MB, DEFAULT_STATE_STORAGE_BUDGET_MB.stateArtifacts),
      runtimeAgents: parseEnvMb(env.OPENSCOUT_STORAGE_RUNTIME_AGENTS_MAX_MB, DEFAULT_STATE_STORAGE_BUDGET_MB.runtimeAgents),
      devInstances: parseEnvMb(env.OPENSCOUT_STORAGE_INSTANCES_MAX_MB, DEFAULT_STATE_STORAGE_BUDGET_MB.devInstances),
      logs: parseEnvMb(env.OPENSCOUT_STORAGE_LOGS_MAX_MB, DEFAULT_STATE_STORAGE_BUDGET_MB.logs),
    },
  };
}

export function formatStorageBytes(bytes: number): string {
  const abs = Math.abs(bytes);
  const sign = bytes < 0 ? "-" : "";
  if (abs >= 1024 * 1024 * 1024) return `${sign}${(abs / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  if (abs >= MIB) return `${sign}${(abs / MIB).toFixed(1)} MiB`;
  if (abs >= 1024) return `${sign}${(abs / 1024).toFixed(1)} KiB`;
  return `${sign}${Math.round(abs)} B`;
}

function codexHomes(paths: StateStorageBudgetPaths): string[] {
  const runtime = paths.runtimeDirectory ?? join(paths.supportDirectory, "runtime");
  return CODEX_BACKGROUND_HOMES.map(name => join(runtime, name));
}

function spoolDirectory(paths: StateStorageBudgetPaths): string {
  return join(paths.supportDirectory, "session-hub", "spool");
}

function resolveBucketDirectories(paths: StateStorageBudgetPaths): Record<StateStorageBucketName, string> {
  const runtimeDirectory = paths.runtimeDirectory ?? join(paths.supportDirectory, "runtime");
  const logsDirectory = paths.logsDirectory ?? join(paths.supportDirectory, "logs");
  const instancesDirectory = paths.instancesDirectory ?? join(paths.supportDirectory, "instances");
  return {
    controlPlaneLive: paths.controlHome,
    historyPartitions: join(paths.controlHome, "history", "partitions"),
    runtimeCodexHome: codexHomes(paths).find(path => existsSync(path)) ?? join(runtimeDirectory, "codex-background-home"),
    stateArtifacts: paths.supportDirectory,
    runtimeAgents: join(runtimeDirectory, "agents"),
    devInstances: instancesDirectory,
    logs: logsDirectory,
  };
}

function resolveStateArtifactRoots(paths: StateStorageBudgetPaths): string[] {
  const runtimeDirectory = paths.runtimeDirectory ?? join(paths.supportDirectory, "runtime");
  return [
    ...STATE_ARTIFACT_SUPPORT_SUBDIRS.map((name) => join(paths.supportDirectory, name)),
    join(runtimeDirectory, "statusline"),
    ...STATE_ARTIFACT_CONTROL_SUBDIRS.map((name) => join(paths.controlHome, name)),
  ];
}

async function collectControlJournalBackups(controlHome: string): Promise<PruneCandidate[]> {
  let entries: Dirent[];
  try {
    entries = await readdir(controlHome, { withFileTypes: true });
  } catch {
    return [];
  }
  const results: PruneCandidate[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    if (!JOURNAL_BACKUP_FILENAME_RE.test(entry.name)) continue;
    const fullPath = join(controlHome, entry.name);
    try {
      const info = await lstat(fullPath);
      if (info.isSymbolicLink() || !info.isFile()) continue;
      results.push({ path: fullPath, bytes: info.size, mtimeMs: info.mtimeMs, isDirectory: false, root: controlHome });
    } catch {
      // Skip vanished files.
    }
  }
  return results;
}

async function findLargestTopLevelFile(dir: string): Promise<{ name: string; bytes: number } | null> {
  let entries: Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  let largest: { name: string; bytes: number } | null = null;
  for (const entry of entries) {
    if (!entry.isFile() || entry.isSymbolicLink()) continue;
    try {
      const info = await lstat(join(dir, entry.name));
      if (info.isSymbolicLink() || !info.isFile()) continue;
      if (!largest || info.size > largest.bytes) {
        largest = { name: entry.name, bytes: info.size };
      }
    } catch {
      // Ignore vanished files.
    }
  }
  return largest;
}

function assertPathContained(root: string, candidate: string): boolean {
  const resolvedRoot = resolve(root);
  const resolvedCandidate = resolve(candidate);
  const rel = relative(resolvedRoot, resolvedCandidate);
  return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

async function safeFileBytes(path: string): Promise<number> {
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile()) return 0;
    return info.size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return 0;
    return 0;
  }
}

async function measureDirectoryStats(
  root: string,
  signal?: AbortSignal,
): Promise<{ bytes: number; newestMtimeMs: number }> {
  let bytes = 0;
  let newestFileMtimeMs = 0;
  let newestDirMtimeMs = 0;

  async function walk(current: string): Promise<void> {
    signal?.throwIfAborted();
    let info;
    try {
      info = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return;
      return;
    }
    if (info.isSymbolicLink()) return;
    if (info.isFile()) {
      bytes += info.size;
      if (info.mtimeMs > newestFileMtimeMs) newestFileMtimeMs = info.mtimeMs;
      return;
    }
    if (!info.isDirectory()) return;
    if (info.mtimeMs > newestDirMtimeMs) newestDirMtimeMs = info.mtimeMs;

    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (entry.isSymbolicLink()) continue;
      await walk(join(current, entry.name));
    }
  }

  await walk(root);
  return { bytes, newestMtimeMs: newestFileMtimeMs > 0 ? newestFileMtimeMs : newestDirMtimeMs };
}

type PruneCandidate = {
  path: string;
  bytes: number;
  mtimeMs: number;
  isDirectory: boolean;
  root: string;
};

async function collectFilesUnder(
  root: string,
  predicate: (name: string, fullPath: string) => boolean,
  signal?: AbortSignal,
): Promise<PruneCandidate[]> {
  const results: PruneCandidate[] = [];

  async function walk(current: string): Promise<void> {
    signal?.throwIfAborted();
    let info;
    try {
      info = await lstat(current);
    } catch {
      return;
    }
    if (info.isSymbolicLink()) return;
    if (info.isFile()) {
      const name = current.slice(current.lastIndexOf("/") + 1);
      if (predicate(name, current)) {
        results.push({ path: current, bytes: info.size, mtimeMs: info.mtimeMs, isDirectory: false, root });
      }
      return;
    }
    if (!info.isDirectory()) return;
    let entries;
    try {
      entries = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (entry.isSymbolicLink()) continue;
      await walk(join(current, entry.name));
    }
  }

  await walk(root);
  return results;
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

async function isInstanceDirectoryLive(instanceDir: string): Promise<boolean> {
  const pidCandidates = [
    join(instanceDir, "control-plane", "broker.pid"),
    join(instanceDir, "support", "broker.pid"),
    join(instanceDir, "broker.pid"),
  ];
  for (const pidPath of pidCandidates) {
    try {
      const raw = (await readFile(pidPath, "utf8")).trim();
      const pid = Number.parseInt(raw, 10);
      if (isProcessAlive(pid)) return true;
    } catch {
      // Missing or unreadable pid file means not live via this path.
    }
  }
  return false;
}

async function removeEmptyParentDirs(filePath: string, stopAt: string): Promise<void> {
  const resolvedStop = resolve(stopAt);
  let current = resolve(dirname(filePath));
  while (current !== resolvedStop && assertPathContained(resolvedStop, current)) {
    try {
      await rmdir(current);
    } catch {
      break;
    }
    current = resolve(dirname(current));
  }
}

function isRotatedLogFile(name: string): boolean {
  if (name.endsWith(".gz")) return true;
  if (/\.log\.\d+$/u.test(name)) return true;
  if (/\.jsonl\.\d+$/u.test(name)) return true;
  return false;
}

function isCompressibleColdFile(name: string, bytes: number): boolean {
  if (bytes < MIN_COMPRESS_BYTES) return false;
  if (name.endsWith(".gz") || name.endsWith(".zip") || name.endsWith(".zst")) return false;
  if (/\.(jsonl|ndjson|json|log|txt|md|sh)$/iu.test(name)) return true;
  if (/\.log\.\d+$/iu.test(name) || /\.jsonl\.\d+$/iu.test(name)) return true;
  if (JOURNAL_BACKUP_FILENAME_RE.test(name)) return true;
  return false;
}

async function gzipFileInPlace(sourcePath: string, mtimeMs: number): Promise<{ archivePath: string; afterBytes: number } | null> {
  const archivePath = `${sourcePath}.gz`;
  const tempPath = `${archivePath}.tmp-${process.pid}-${Date.now()}`;
  try {
    await pipeline(
      createReadStream(sourcePath),
      createGzip({ level: 6 }),
      createWriteStream(tempPath),
    );
    const seconds = mtimeMs / 1000;
    await utimes(tempPath, seconds, seconds).catch(() => {});
    await rename(tempPath, archivePath);
    const info = await lstat(archivePath);
    await unlink(sourcePath).catch(() => {});
    return { archivePath, afterBytes: info.size };
  } catch {
    await unlink(tempPath).catch(() => {});
    return null;
  }
}

export async function measureStateStorageBudget(
  paths: StateStorageBudgetPaths,
  options: {
    config?: StateStorageBudgetConfig;
    previous?: { checkedAt: number; buckets: Record<StateStorageBucketName, number> } | null;
    staleAgentCount?: number | null;
    now?: number;
    signal?: AbortSignal;
  } = {},
): Promise<StateStorageBudgetStatus> {
  const config = options.config ?? resolveStateStorageBudgetConfig();
  const now = options.now ?? Date.now();
  const dirs = resolveBucketDirectories(paths);

  const liveSizes = await Promise.all(
    CONTROL_PLANE_LIVE_FILES.map((rel) => safeFileBytes(join(paths.controlHome, rel))),
  );
  const controlPlaneLiveBytes = liveSizes.reduce((sum, value) => sum + value, 0);

  const artifactRoots = resolveStateArtifactRoots(paths);
  const [historyStats, codexStats, agentsStats, instancesStats, logsStats, artifactDirStats, journalBackups] = await Promise.all([
    measureDirectoryStats(dirs.historyPartitions, options.signal),
    Promise.all(codexHomes(paths).map(root => measureDirectoryStats(root, options.signal))),
    measureDirectoryStats(dirs.runtimeAgents, options.signal),
    measureDirectoryStats(dirs.devInstances, options.signal),
    measureDirectoryStats(dirs.logs, options.signal),
    Promise.all([...artifactRoots, spoolDirectory(paths)].map((root) => measureDirectoryStats(root, options.signal))),
    collectControlJournalBackups(paths.controlHome),
  ]);
  const stateArtifactsBytes = artifactDirStats.reduce((sum, entry) => sum + entry.bytes, 0)
    + journalBackups.reduce((sum, entry) => sum + entry.bytes, 0);

  const rawBytes: Record<StateStorageBucketName, number> = {
    controlPlaneLive: controlPlaneLiveBytes,
    historyPartitions: historyStats.bytes,
    runtimeCodexHome: codexStats.reduce((sum, entry) => sum + entry.bytes, 0),
    stateArtifacts: stateArtifactsBytes,
    runtimeAgents: agentsStats.bytes,
    devInstances: instancesStats.bytes,
    logs: logsStats.bytes,
  };

  const elapsedMs = options.previous ? now - options.previous.checkedAt : 0;
  const warningBuckets: StateStorageBucketName[] = [];
  const runawayBuckets: StateStorageBucketName[] = [];
  const buckets = {} as Record<StateStorageBucketName, StateStorageBucketMeasurement>;
  let totalBytes = 0;

  for (const name of Object.keys(BUCKET_META) as StateStorageBucketName[]) {
    const meta = BUCKET_META[name];
    const bytes = rawBytes[name];
    const maxBytes = config.bucketCaps[name];
    const warnBytes = maxBytes > 0 ? Math.floor((maxBytes * config.warnPercent) / 100) : 0;
    const overBudget = maxBytes > 0 && bytes > maxBytes;
    const nearBudget = !overBudget && warnBytes > 0 && bytes >= warnBytes;
    totalBytes += bytes;

    let growthBytesPerHour: number | null = null;
    let runaway = false;
    if (options.previous && elapsedMs >= MIN_RUNAWAY_WINDOW_MS) {
      const prevBytes = options.previous.buckets[name] ?? 0;
      const deltaBytes = bytes - prevBytes;
      growthBytesPerHour = Math.round((deltaBytes / elapsedMs) * HOUR_MS);
      if (
        config.runawayBytesPerHour > 0
        && deltaBytes >= MIN_RUNAWAY_DELTA_BYTES
        && growthBytesPerHour >= config.runawayBytesPerHour
      ) {
        runaway = true;
        runawayBuckets.push(name);
      }
    }
    if (nearBudget) warningBuckets.push(name);

    buckets[name] = {
      name,
      label: meta.label,
      tier: meta.tier,
      path: dirs[name],
      bytes,
      warnBytes,
      maxBytes,
      nearBudget,
      overBudget,
      percentUsed: maxBytes > 0 ? Math.round((bytes / maxBytes) * 100) : 0,
      autoPrune: meta.autoPrune,
      growthBytesPerHour,
      runaway,
    };
  }

  const warnTotalBytes = config.maxTotalBytes > 0
    ? Math.floor((config.maxTotalBytes * config.warnPercent) / 100)
    : 0;
  const overTotalBudget = config.maxTotalBytes > 0 && totalBytes > config.maxTotalBytes;
  const nearTotalBudget = !overTotalBudget && warnTotalBytes > 0 && totalBytes >= warnTotalBytes;
  const anyBucketOver = Object.values(buckets).some((bucket) => bucket.overBudget);
  const anyBucketWarning = warningBuckets.length > 0;
  const state: StateStorageBudgetStatus["state"] = runawayBuckets.length > 0
    ? "runaway"
    : overTotalBudget || anyBucketOver
      ? "over_budget"
      : nearTotalBudget || anyBucketWarning
        ? "warning"
        : "ready";

  const staleCount = options.staleAgentCount ?? null;
  const staleAboveWarning = staleCount !== null && config.staleAgentRegistrationsWarning > 0
    && staleCount >= config.staleAgentRegistrationsWarning;
  const warnings: string[] = [];
  if (runawayBuckets.length > 0) {
    for (const name of runawayBuckets) {
      const b = buckets[name];
      const rate = b.growthBytesPerHour !== null ? ` (+${formatStorageBytes(b.growthBytesPerHour)}/hr)` : "";
      warnings.push(`runaway growth in ${b.label}: ${formatStorageBytes(b.bytes)}${rate}`);
    }
  }
  if (overTotalBudget) {
    warnings.push(`state footprint ${formatStorageBytes(totalBytes)} exceeds ${formatStorageBytes(config.maxTotalBytes)} cap`);
  } else if (nearTotalBudget) {
    warnings.push(`state footprint ${formatStorageBytes(totalBytes)} approaching ${formatStorageBytes(config.maxTotalBytes)} cap (${Math.round((totalBytes / config.maxTotalBytes) * 100)}%)`);
  }
  const largestCodexFile = buckets.runtimeCodexHome.overBudget
    ? (await Promise.all(codexHomes(paths).map(findLargestTopLevelFile))).sort((a, b) => (b?.bytes ?? 0) - (a?.bytes ?? 0))[0]
    : null;
  for (const bucket of Object.values(buckets)) {
    if (bucket.overBudget) {
      if (bucket.name === "runtimeCodexHome" && largestCodexFile && largestCodexFile.bytes >= MIB) {
        warnings.push(
          `${bucket.label} over cap (${formatStorageBytes(bucket.bytes)} / ${formatStorageBytes(bucket.maxBytes)}; `
          + `largest file: ${largestCodexFile.name} ${formatStorageBytes(largestCodexFile.bytes)})`,
        );
      } else {
        warnings.push(`${bucket.label} over cap (${formatStorageBytes(bucket.bytes)} / ${formatStorageBytes(bucket.maxBytes)})`);
      }
    } else if (bucket.nearBudget) {
      warnings.push(`${bucket.label} nearing cap (${formatStorageBytes(bucket.bytes)} / ${formatStorageBytes(bucket.maxBytes)}, ${bucket.percentUsed}%)`);
    }
  }
  if (staleAboveWarning && staleCount !== null) {
    warnings.push(`${staleCount} stale agent registrations (warning threshold ${config.staleAgentRegistrationsWarning})`);
  }

  return {
    checkedAt: now,
    enforcedAt: null,
    enforce: config.enforce,
    state,
    totalBytes,
    warnTotalBytes,
    maxTotalBytes: config.maxTotalBytes,
    nearTotalBudget,
    overTotalBudget,
    buckets,
    warningBuckets,
    runawayBuckets,
    warnings,
    staleAgentRegistrations: {
      count: staleCount,
      warningThreshold: config.staleAgentRegistrationsWarning,
      aboveWarning: staleAboveWarning,
    },
    lastPrune: null,
  };
}

export async function pruneStateStorageBudget(
  paths: StateStorageBudgetPaths,
  options: {
    config?: StateStorageBudgetConfig;
    dryRun?: boolean;
    now?: number;
    activeAgentIds?: ReadonlySet<string>;
    activeInstanceName?: string;
    idleProbe?: IdleProbe;
    pruneHistory?: (maxBytes: number, dryRun: boolean) => Promise<HistoricalPartitionPruneReport | null>;
    signal?: AbortSignal;
  } = {},
): Promise<StateStoragePruneReport> {
  const config = options.config ?? resolveStateStorageBudgetConfig();
  const dryRun = options.dryRun === true;
  const now = options.now ?? Date.now();
  const dirs = resolveBucketDirectories(paths);

  const before = await measureStateStorageBudget(paths, { config, now, signal: options.signal });
  const compressedItems: StateStorageCompressedItem[] = [];
  const removedItems: StateStoragePruneItem[] = [];
  const bucketSummaries = Object.fromEntries(
    (Object.keys(BUCKET_META) as StateStorageBucketName[]).map((name) => [
      name,
      {
        beforeBytes: before.buckets[name].bytes,
        afterBytes: before.buckets[name].bytes,
        reclaimedBytes: 0,
        savedByCompressionBytes: 0,
        compressedCount: 0,
        removedCount: 0,
      },
    ]),
  ) as StateStoragePruneReport["buckets"];

  const idle = options.idleProbe ?? filesIdle;
  let reclaimedByCompactionBytes = 0;
  const recordCompaction = (bucket: StateStorageBucketName, saved: number) => {
    reclaimedByCompactionBytes += saved;
    bucketSummaries[bucket].reclaimedBytes += saved;
    bucketSummaries[bucket].afterBytes = Math.max(0, bucketSummaries[bucket].afterBytes - saved);
  };

  const recordCompression = async (
    bucket: StateStorageBucketName,
    candidate: PruneCandidate,
    pack?: () => ReturnType<typeof packIdleFile>,
  ): Promise<PruneCandidate | null> => {
    if (candidate.isDirectory || !assertPathContained(candidate.root, candidate.path)) return null;
    let archivePath = candidate.path + (pack && bucket === "runtimeCodexHome" ? ".zst" : ".gz");
    let afterBytes: number;
    if (dryRun) {
      afterBytes = Math.min(candidate.bytes, Math.max(64, Math.floor(candidate.bytes * DRY_RUN_GZIP_RATIO)));
    } else {
      const zipped = await (pack ? pack() : gzipFileInPlace(candidate.path, candidate.mtimeMs));
      if (!zipped) return null;
      archivePath = zipped.archivePath;
      afterBytes = zipped.afterBytes;
    }
    const savedBytes = Math.max(0, candidate.bytes - afterBytes);
    compressedItems.push({
      bucket,
      sourcePath: candidate.path,
      archivePath,
      beforeBytes: candidate.bytes,
      afterBytes,
      savedBytes,
      mtimeMs: candidate.mtimeMs,
    });
    bucketSummaries[bucket].savedByCompressionBytes += savedBytes;
    bucketSummaries[bucket].reclaimedBytes += savedBytes;
    bucketSummaries[bucket].afterBytes = Math.max(0, bucketSummaries[bucket].afterBytes - savedBytes);
    bucketSummaries[bucket].compressedCount += 1;
    return {
      path: archivePath,
      bytes: afterBytes,
      mtimeMs: candidate.mtimeMs,
      isDirectory: false,
      root: candidate.root,
    };
  };

  const recordRemoval = async (bucket: StateStorageBucketName, candidate: PruneCandidate): Promise<void> => {
    if (!assertPathContained(candidate.root, candidate.path)) return;
    if (!dryRun) {
      try {
        await rm(candidate.path, { recursive: candidate.isDirectory, force: true });
        if (!candidate.isDirectory) {
          await removeEmptyParentDirs(candidate.path, candidate.root);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") return;
      }
    }
    removedItems.push({ bucket, path: candidate.path, bytes: candidate.bytes, mtimeMs: candidate.mtimeMs });
    bucketSummaries[bucket].reclaimedBytes += candidate.bytes;
    bucketSummaries[bucket].afterBytes = Math.max(0, bucketSummaries[bucket].afterBytes - candidate.bytes);
    bucketSummaries[bucket].removedCount += 1;
  };

  // 1. History partitions: prune oldest immutable SQLite partitions via the catalog owner.
  let historyReport: HistoricalPartitionPruneReport | null = null;
  if (before.buckets.historyPartitions.overBudget) {
    const cap = config.bucketCaps.historyPartitions;
    if (options.pruneHistory) {
      historyReport = await options.pruneHistory(cap, dryRun);
    }
    if (historyReport && historyReport.reclaimedBytes > 0) {
      bucketSummaries.historyPartitions.reclaimedBytes = historyReport.reclaimedBytes;
      bucketSummaries.historyPartitions.afterBytes = historyReport.afterBytes;
      bucketSummaries.historyPartitions.removedCount =
        historyReport.orphanPartitions.length + historyReport.prunedPartitions.length;
      for (const id of [...historyReport.orphanPartitions, ...historyReport.prunedPartitions]) {
        removedItems.push({
          bucket: "historyPartitions",
          path: join(dirs.historyPartitions, `${id}.sqlite`),
          bytes: 0,
          mtimeMs: 0,
        });
      }
    }
  }

  // Dedicated TTLs also apply below the aggregate warning watermarks.
  const runtime = paths.runtimeDirectory ?? join(paths.supportDirectory, "runtime");
  const history = join(runtime, "statusline", "claude-history.jsonl");
  const memory = join(dirs.logs, "broker", "memory");
  const spool = spoolDirectory(paths);
  const safe = (path: string) => {
    try { assertNoSymlinkPath(path, "storage rotation"); return true; } catch { return false; }
  };
  if (config.bucketCaps.stateArtifacts > 0 && safe(history)) {
    recordCompaction("stateArtifacts", trimStatuslineHistory(history, dryRun));
  }
  const day = 24 * HOUR_MS;
  if (config.bucketCaps.logs > 0 && safe(memory)) {
    const heaps = await collectFilesUnder(memory, (name, path) =>
      dirname(path) === memory && name.endsWith(".heapsnapshot"), options.signal);
    heaps.sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const [index, heap] of heaps.slice(0, 16).entries()) {
      options.signal?.throwIfAborted();
      if (index === 0 && now - heap.mtimeMs <= day) continue;
      const st = await lstat(heap.path).catch(() => null);
      if (st && st.mtimeMs === heap.mtimeMs && await idle([heap.path]) && unchanged(heap.path, st)) {
        await recordRemoval("logs", heap);
      }
    }
  }

  const activeIds = [...(options.activeAgentIds ?? [])];
  if (config.bucketCaps.stateArtifacts > 0 && safe(spool)) {
    const queues = await collectFilesUnder(spool, (name, path) =>
      dirname(path) === spool && !name.startsWith(".") && name.endsWith(".ndjson"), options.signal);
    let bytes = queues.reduce((sum, q) => sum + q.bytes, 0);
    const protectedNames = new Set(activeIds.map(spoolSessionKey));
    let attempts = 0;
    for (const queue of queues.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
      options.signal?.throwIfAborted();
      const age = now - queue.mtimeMs;
      if (age < config.activeGraceMs || (age < day && bytes <= 16 * MIB)) break;
      if (protectedNames.has(basename(queue.path, ".ndjson"))) continue;
      if (++attempts > 8) break;
      const st = await lstat(queue.path).catch(() => null);
      if (!st || st.nlink !== 1 || st.mtimeMs !== queue.mtimeMs || !await idle([queue.path])) continue;
      const packed = await recordCompression("stateArtifacts", queue,
        () => packIdleFile(queue.path, st, true, idle, options.signal));
      if (packed) bytes -= queue.bytes;
    }
  }

  for (const home of codexHomes(paths)) {
    if (!config.bucketCaps.runtimeCodexHome || !existsSync(home) || !safe(home)) continue;
    const sessions = join(home, "sessions");
    const entries = await readdir(home, { withFileTypes: true }).catch(() => []);
    const databases = entries.filter(e => e.isFile() && /^(logs|thread_history)_\d+\.sqlite$/u.test(e.name));
    const rollouts = await collectFilesUnder(sessions, name => /^rollout-.*\.jsonl$/u.test(name), options.signal);
    const aged = rollouts.filter(r => now - r.mtimeMs > 14 * day).sort((a, b) => a.mtimeMs - b.mtimeMs);
    const homeIdle = codexIdleProbe(home, idle);
    for (const db of databases) {
      options.signal?.throwIfAborted();
      const path = join(home, db.name);
      const st = await lstat(path).catch(() => null);
      if (!st || now - st.mtimeMs < config.activeGraceMs) continue;
      recordCompaction("runtimeCodexHome", await vacuumIdleCodex(path, st, homeIdle, dryRun));
    }
    let attempts = 0;
    for (const rollout of aged) {
      options.signal?.throwIfAborted();
      if (activeIds.some(id => rollout.path.endsWith(`-${id}.jsonl`))) continue;
      if (existsSync(rollout.path + ".zst")) continue;
      if (++attempts > 4) break;
      const st = await lstat(rollout.path).catch(() => null);
      if (!st || st.nlink !== 1 || st.mtimeMs !== rollout.mtimeMs || !await homeIdle([rollout.path])) continue;
      await recordCompression("runtimeCodexHome", rollout,
        () => packIdleFile(rollout.path, st, false, homeIdle, options.signal));
    }
  }

  // 2. Codex background home: two-stage LRU (zip aged text/JSONL at warn watermark, then evict oldest if still over cap).
  if (before.buckets.runtimeCodexHome.overBudget || before.buckets.runtimeCodexHome.nearBudget) {
    const cap = config.bucketCaps.runtimeCodexHome;
    const warnTarget = before.buckets.runtimeCodexHome.warnBytes || cap;
    const cutoffMs = now - config.activeGraceMs;
    const candidates: PruneCandidate[] = [];
    for (const home of codexHomes(paths)) {
      if (!safe(home)) continue;
      for (const subdir of CODEX_PRUNABLE_SUBDIRS) {
        const targetDir = join(home, subdir);
        const files = await collectFilesUnder(targetDir, () => true, options.signal);
        for (const file of files) {
          if (file.mtimeMs <= cutoffMs) candidates.push(file);
        }
      }
    }
    candidates.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));

    // Pass 1 (Zip / Rotate): gzip aged uncompressed cold files before deleting anything.
    const postZipCandidates: PruneCandidate[] = [];
    for (const candidate of candidates) {
      options.signal?.throwIfAborted();
      const name = candidate.path.slice(candidate.path.lastIndexOf("/") + 1);
      if (bucketSummaries.runtimeCodexHome.afterBytes > warnTarget && isCompressibleColdFile(name, candidate.bytes)) {
        const zipped = await recordCompression("runtimeCodexHome", candidate);
        postZipCandidates.push(zipped ?? candidate);
      } else {
        postZipCandidates.push(candidate);
      }
    }

    // Pass 2 (LRU Evict): if still above hard cap after zipping, evict oldest files until within cap.
    if (bucketSummaries.runtimeCodexHome.afterBytes > cap) {
      postZipCandidates.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));
      for (const candidate of postZipCandidates) {
        options.signal?.throwIfAborted();
        if (bucketSummaries.runtimeCodexHome.afterBytes <= cap) break;
        await recordRemoval("runtimeCodexHome", candidate);
      }
    }
  }

  // 2b. Operational artifacts: two-stage LRU (zip aged cold artifacts at warn watermark, then evict oldest if still over cap).
  if (before.buckets.stateArtifacts.overBudget || before.buckets.stateArtifacts.nearBudget) {
    const cap = config.bucketCaps.stateArtifacts;
    const warnTarget = before.buckets.stateArtifacts.warnBytes || cap;
    const cutoffMs = now - config.activeGraceMs;
    const candidates: PruneCandidate[] = [];
    for (const root of resolveStateArtifactRoots(paths)) {
      if (root === join(paths.controlHome, "request-receipts") || root === dirname(history)) continue;
      const files = await collectFilesUnder(root, () => true, options.signal);
      for (const file of files) {
        if (file.mtimeMs <= cutoffMs) candidates.push(file);
      }
    }
    const backups = await collectControlJournalBackups(paths.controlHome);
    for (const backup of backups) {
      if (backup.mtimeMs <= cutoffMs) candidates.push(backup);
    }
    candidates.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));

    const postZipCandidates: PruneCandidate[] = [];
    for (const candidate of candidates) {
      options.signal?.throwIfAborted();
      const name = candidate.path.slice(candidate.path.lastIndexOf("/") + 1);
      if (bucketSummaries.stateArtifacts.afterBytes > warnTarget && isCompressibleColdFile(name, candidate.bytes)) {
        const zipped = await recordCompression("stateArtifacts", candidate);
        postZipCandidates.push(zipped ?? candidate);
      } else {
        postZipCandidates.push(candidate);
      }
    }

    if (bucketSummaries.stateArtifacts.afterBytes > cap) {
      postZipCandidates.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));
      for (const candidate of postZipCandidates) {
        options.signal?.throwIfAborted();
        if (bucketSummaries.stateArtifacts.afterBytes <= cap) break;
        await recordRemoval("stateArtifacts", candidate);
      }
    }
  }

  // 3. Runtime agents: prune oldest inactive `session-*` dirs older than activeGraceMs.
  if (before.buckets.runtimeAgents.overBudget) {
    const cap = config.bucketCaps.runtimeAgents;
    const cutoffMs = now - config.activeGraceMs;
    const activeIds = options.activeAgentIds ?? new Set<string>();
    const candidates: PruneCandidate[] = [];
    let entries: Dirent[];
    try {
      entries = await readdir(dirs.runtimeAgents, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      options.signal?.throwIfAborted();
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      // Never delete persistent named agent directories (e.g. scoutbot); only ephemeral `session-*` dirs.
      if (!entry.name.startsWith("session-")) continue;
      if (activeIds.has(entry.name)) continue;
      const fullPath = join(dirs.runtimeAgents, entry.name);
      const stats = await measureDirectoryStats(fullPath, options.signal);
      if (stats.newestMtimeMs <= cutoffMs) {
        candidates.push({
          path: fullPath,
          bytes: stats.bytes,
          mtimeMs: stats.newestMtimeMs,
          isDirectory: true,
          root: dirs.runtimeAgents,
        });
      }
    }
    candidates.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));
    for (const candidate of candidates) {
      options.signal?.throwIfAborted();
      if (bucketSummaries.runtimeAgents.afterBytes <= cap) break;
      await recordRemoval("runtimeAgents", candidate);
    }
  }

  // 4. Dev instances: prune dead `dev-*` instance directories older than instanceGraceMs.
  if (before.buckets.devInstances.overBudget) {
    const cap = config.bucketCaps.devInstances;
    const cutoffMs = now - config.instanceGraceMs;
    const candidates: PruneCandidate[] = [];
    let entries: Dirent[];
    try {
      entries = await readdir(dirs.devInstances, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      options.signal?.throwIfAborted();
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (!entry.name.startsWith("dev-")) continue;
      if (options.activeInstanceName && entry.name === options.activeInstanceName) continue;
      const fullPath = join(dirs.devInstances, entry.name);
      if (await isInstanceDirectoryLive(fullPath)) continue;
      const stats = await measureDirectoryStats(fullPath, options.signal);
      if (stats.newestMtimeMs <= cutoffMs) {
        candidates.push({
          path: fullPath,
          bytes: stats.bytes,
          mtimeMs: stats.newestMtimeMs,
          isDirectory: true,
          root: dirs.devInstances,
        });
      }
    }
    candidates.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));
    for (const candidate of candidates) {
      options.signal?.throwIfAborted();
      if (bucketSummaries.devInstances.afterBytes <= cap) break;
      await recordRemoval("devInstances", candidate);
    }
  }

  // 5. Logs: two-stage LRU (gzip uncompressed rotated logs at warn watermark, then evict oldest rotated archives if still over cap).
  if (before.buckets.logs.overBudget || before.buckets.logs.nearBudget) {
    const cap = config.bucketCaps.logs;
    const warnTarget = before.buckets.logs.warnBytes || cap;
    const candidates = await collectFilesUnder(dirs.logs, (name) => isRotatedLogFile(name), options.signal);
    candidates.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));

    const postZipCandidates: PruneCandidate[] = [];
    for (const candidate of candidates) {
      options.signal?.throwIfAborted();
      const name = candidate.path.slice(candidate.path.lastIndexOf("/") + 1);
      if (bucketSummaries.logs.afterBytes > warnTarget && isCompressibleColdFile(name, candidate.bytes)) {
        const zipped = await recordCompression("logs", candidate);
        postZipCandidates.push(zipped ?? candidate);
      } else {
        postZipCandidates.push(candidate);
      }
    }

    if (bucketSummaries.logs.afterBytes > cap) {
      postZipCandidates.sort((a, b) => a.mtimeMs - b.mtimeMs || a.path.localeCompare(b.path));
      for (const candidate of postZipCandidates) {
        options.signal?.throwIfAborted();
        if (bucketSummaries.logs.afterBytes <= cap) break;
        await recordRemoval("logs", candidate);
      }
    }
  }

  const savedByCompressionBytes = Object.values(bucketSummaries).reduce((sum, entry) => sum + entry.savedByCompressionBytes, 0);
  const reclaimedBytes = Object.values(bucketSummaries).reduce((sum, entry) => sum + entry.reclaimedBytes, 0);
  const reclaimedByEvictionBytes = Math.max(0, reclaimedBytes - savedByCompressionBytes - reclaimedByCompactionBytes);
  const afterTotalBytes = Math.max(0, before.totalBytes - reclaimedBytes);
  return {
    ranAt: now,
    dryRun,
    beforeTotalBytes: before.totalBytes,
    afterTotalBytes,
    reclaimedBytes,
    savedByCompressionBytes,
    reclaimedByEvictionBytes,
    reclaimedByCompactionBytes,
    compressedItems,
    removedItems,
    historyReport,
    buckets: bucketSummaries,
  };
}

export function describeStateStorageBudgetHealth(status: StateStorageBudgetStatus): string | null {
  if (status.warnings.length > 0) {
    return status.warnings.join("; ");
  }
  return null;
}

/**
 * Broker-owned controller that measures Scout state footprint on a bounded
 * cadence, detects runaway growth, and enforces automatic LRU pullback during
 * storage maintenance turns without blocking request paths.
 */
export class StateStorageBudgetController {
  private readonly config: StateStorageBudgetConfig;
  private current: StateStorageBudgetStatus;
  private previousSample: { checkedAt: number; buckets: Record<StateStorageBucketName, number> } | null = null;
  private inFlightMeasure: Promise<StateStorageBudgetStatus> | null = null;
  private inFlightEnforce: Promise<StateStoragePruneReport | null> | null = null;
  private lastMeasuredAt = 0;
  private lastRotationAt = 0;

  constructor(
    private readonly paths: StateStorageBudgetPaths,
    private readonly options: {
      config?: StateStorageBudgetConfig;
      minMeasureIntervalMs?: number;
      activeInstanceName?: string;
      readStaleAgentCount?: () => number | null;
    } = {},
  ) {
    this.config = options.config ?? resolveStateStorageBudgetConfig();
    const dirs = resolveBucketDirectories(paths);
    const buckets = Object.fromEntries(
      (Object.keys(BUCKET_META) as StateStorageBucketName[]).map((name) => {
        const maxBytes = this.config.bucketCaps[name];
        return [
          name,
          {
            name,
            label: BUCKET_META[name].label,
            tier: BUCKET_META[name].tier,
            path: dirs[name],
            bytes: 0,
            warnBytes: maxBytes > 0 ? Math.floor((maxBytes * this.config.warnPercent) / 100) : 0,
            maxBytes,
            nearBudget: false,
            overBudget: false,
            percentUsed: 0,
            autoPrune: BUCKET_META[name].autoPrune,
            growthBytesPerHour: null,
            runaway: false,
          },
        ];
      }),
    ) as Record<StateStorageBucketName, StateStorageBucketMeasurement>;

    this.current = {
      checkedAt: null,
      enforcedAt: null,
      enforce: this.config.enforce,
      state: "unknown",
      totalBytes: 0,
      warnTotalBytes: this.config.maxTotalBytes > 0
        ? Math.floor((this.config.maxTotalBytes * this.config.warnPercent) / 100)
        : 0,
      maxTotalBytes: this.config.maxTotalBytes,
      nearTotalBudget: false,
      overTotalBudget: false,
      buckets,
      warningBuckets: [],
      runawayBuckets: [],
      warnings: [],
      staleAgentRegistrations: {
        count: null,
        warningThreshold: this.config.staleAgentRegistrationsWarning,
        aboveWarning: false,
      },
      lastPrune: null,
    };
  }

  status(): StateStorageBudgetStatus {
    return this.current;
  }

  async refreshIfDue(options: { force?: boolean; signal?: AbortSignal } = {}): Promise<StateStorageBudgetStatus> {
    const minIntervalMs = this.options.minMeasureIntervalMs ?? 5 * 60_000;
    const now = Date.now();
    if (!options.force && this.lastMeasuredAt > 0 && now - this.lastMeasuredAt < minIntervalMs) {
      return this.current;
    }
    return this.inFlightMeasure ??= this.measureNow(options.signal).finally(() => {
      this.inFlightMeasure = null;
    });
  }

  private async measureNow(signal?: AbortSignal): Promise<StateStorageBudgetStatus> {
    try {
      const measured = await measureStateStorageBudget(this.paths, {
        config: this.config,
        previous: this.previousSample,
        staleAgentCount: this.options.readStaleAgentCount?.() ?? null,
        signal,
      });
      this.lastMeasuredAt = measured.checkedAt ?? Date.now();
      this.previousSample = {
        checkedAt: this.lastMeasuredAt,
        buckets: Object.fromEntries(
          (Object.keys(BUCKET_META) as StateStorageBucketName[]).map((name) => [name, measured.buckets[name].bytes]),
        ) as Record<StateStorageBucketName, number>,
      };
      this.current = {
        ...measured,
        enforcedAt: this.current.enforcedAt,
        lastPrune: this.current.lastPrune,
      };
    } catch (error) {
      this.current = {
        ...this.current,
        detail: error instanceof Error ? error.message : String(error),
      };
    }
    return this.current;
  }

  async enforce(options: {
    signal?: AbortSignal;
    activeAgentIds?: ReadonlySet<string>;
    pruneHistory?: (maxBytes: number, dryRun: boolean) => Promise<HistoricalPartitionPruneReport | null>;
  } = {}): Promise<StateStoragePruneReport | null> {
    if (!this.config.enforce) {
      await this.refreshIfDue({ signal: options.signal });
      return null;
    }
    return this.inFlightEnforce ??= this.runEnforce(options).finally(() => {
      this.inFlightEnforce = null;
    });
  }

  private async runEnforce(options: {
    signal?: AbortSignal;
    activeAgentIds?: ReadonlySet<string>;
    pruneHistory?: (maxBytes: number, dryRun: boolean) => Promise<HistoricalPartitionPruneReport | null>;
  }): Promise<StateStoragePruneReport | null> {
    const measured = await this.refreshIfDue({ force: true, signal: options.signal });
    const needsPrune = Object.values(measured.buckets).some(
      (bucket) => bucket.autoPrune && (bucket.overBudget || bucket.nearBudget),
    );
    if (!needsPrune && Date.now() - this.lastRotationAt < HOUR_MS) {
      this.current = { ...this.current, enforcedAt: Date.now() };
      return null;
    }

    const report = await pruneStateStorageBudget(this.paths, {
      config: this.config,
      dryRun: false,
      activeAgentIds: options.activeAgentIds,
      activeInstanceName: this.options.activeInstanceName,
      pruneHistory: options.pruneHistory,
      signal: options.signal,
    });

    this.lastRotationAt = report.ranAt;
    const post = await this.measureNow(options.signal);
    const historyPrunedPartitions = report.historyReport
      ? report.historyReport.orphanPartitions.length + report.historyReport.prunedPartitions.length
      : 0;
    this.current = {
      ...post,
      enforcedAt: report.ranAt,
      lastPrune: {
        ranAt: report.ranAt,
        reclaimedBytes: report.reclaimedBytes,
        savedByCompressionBytes: report.savedByCompressionBytes,
        reclaimedByEvictionBytes: report.reclaimedByEvictionBytes,
        reclaimedByCompactionBytes: report.reclaimedByCompactionBytes,
        compressedItems: report.compressedItems.length,
        removedItems: report.removedItems.length,
        historyPrunedPartitions,
        dryRun: report.dryRun,
      },
    };
    return report;
  }
}

export type CatalogSqliteCompactReport = {
  dbPath: string;
  exists: boolean;
  beforeBytes: number;
  afterBytes: number;
  reclaimedBytes: number;
  autoVacuumBefore: number;
  autoVacuumAfter: number;
  freelistBytesBefore: number;
  freelistBytesAfter: number;
  vacuumNeeded: boolean;
  vacuumed: boolean;
  requiredFreeDiskBytes: number;
  blockedReason: string | null;
};

export type ControlPlaneCompactReport = {
  ranAt: number;
  dryRun: boolean;
  dbPath: string;
  exists: boolean;
  beforeBytes: number;
  afterBytes: number;
  reclaimedBytes: number;
  autoVacuumBefore: number;
  autoVacuumAfter: number;
  freelistBytesBefore: number;
  freelistBytesAfter: number;
  legacyEventsCount: number;
  deletedLegacyEvents: number;
  migratedBriefingsConfirmed: boolean;
  migratedBriefingsCount: number;
  deletedMigratedBriefings: number;
  supersededCoreConfirmed?: boolean;
  supersededCoreRows?: number;
  backfilledThreadEvents?: number;
  backfilledReactions?: number;
  deletedSupersededCoreRows?: number;
  vacuumNeeded: boolean;
  vacuumed: boolean;
  freeDiskBytes: number;
  requiredFreeDiskBytes: number;
  blockedReason: string | null;
  catalog?: CatalogSqliteCompactReport;
  spine?: CatalogSqliteCompactReport;
};

function hasSqliteTable(db: ReturnType<typeof openControlPlaneSqliteDatabase>, tableName: string): boolean {
  const row = db
    .query<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?1 LIMIT 1")
    .get(tableName);
  return Boolean(row?.name);
}

function isWebStateBriefingsImportComplete(webStateDbPath: string): boolean {
  if (!existsSync(webStateDbPath)) return false;
  let webDb: ReturnType<typeof openControlPlaneSqliteDatabase> | null = null;
  try {
    webDb = openControlPlaneSqliteDatabase(webStateDbPath, { readonly: true, create: false });
    if (!hasSqliteTable(webDb, "web_state_meta")) return false;
    const row = webDb
      .query<{ value: string }>("SELECT value FROM web_state_meta WHERE key = 'control-plane-import-v1' LIMIT 1")
      .get();
    return Boolean(row);
  } catch {
    return false;
  } finally {
    webDb?.close?.();
  }
}

async function compactAuxiliarySqlite(options: {
  dbPath: string;
  spine?: boolean;
  dryRun: boolean;
  freeDiskBytes: number;
}): Promise<CatalogSqliteCompactReport> {
  const { dbPath, dryRun, freeDiskBytes } = options;
  if (!existsSync(dbPath)) {
    return {
      dbPath,
      exists: false,
      beforeBytes: 0,
      afterBytes: 0,
      reclaimedBytes: 0,
      autoVacuumBefore: 0,
      autoVacuumAfter: 0,
      freelistBytesBefore: 0,
      freelistBytesAfter: 0,
      vacuumNeeded: false,
      vacuumed: false,
      requiredFreeDiskBytes: 0,
      blockedReason: null,
    };
  }

  if (options.spine) assertSafeSpineStoragePaths(dbPath);
  const beforeDbBytes = await safeFileBytes(dbPath);
  const beforeWalBytes = await safeFileBytes(`${dbPath}-wal`);
  const beforeBytes = beforeDbBytes + beforeWalBytes;
  const requiredFreeDiskBytes = beforeBytes * 2;

  const db = openControlPlaneSqliteDatabase(dbPath, dryRun ? { readonly: true, create: false } : { create: false });
  try {
    if (options.spine) preflightSpineSchemaVersion(db);
    const pragmaNumber = (name: string): number => {
      const row = db.query<Record<string, unknown>>(`PRAGMA ${name}`).get();
      const first = row ? Object.values(row)[0] : 0;
      return Number(first ?? 0);
    };

    const autoVacuumBefore = pragmaNumber("auto_vacuum");
    const pageSize = pragmaNumber("page_size") || 4096;
    const freelistBytesBefore = pragmaNumber("freelist_count") * pageSize;
    const vacuumNeeded = autoVacuumBefore !== 2 || freelistBytesBefore > 0;
    const blockedReason = vacuumNeeded && freeDiskBytes < requiredFreeDiskBytes
      ? `VACUUM needs at least ${formatStorageBytes(requiredFreeDiskBytes)} free disk (only ${formatStorageBytes(freeDiskBytes)} available)`
      : null;

    if (dryRun || !vacuumNeeded || blockedReason) {
      return {
        dbPath,
        exists: true,
        beforeBytes,
        afterBytes: beforeBytes,
        reclaimedBytes: 0,
        autoVacuumBefore,
        autoVacuumAfter: autoVacuumBefore,
        freelistBytesBefore,
        freelistBytesAfter: freelistBytesBefore,
        vacuumNeeded,
        vacuumed: false,
        requiredFreeDiskBytes,
        blockedReason,
      };
    }

    const checkpoint = () => {
      if (db.query<{ busy: number }>("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy) {
        throw new Error(`WAL checkpoint busy; stop readers before compacting ${dbPath}.`);
      }
    };
    checkpoint();
    db.exec("PRAGMA auto_vacuum = INCREMENTAL; VACUUM;");
    checkpoint();
    const autoVacuumAfter = pragmaNumber("auto_vacuum");
    const freelistBytesAfter = pragmaNumber("freelist_count") * pageSize;
    const afterBytes = (await safeFileBytes(dbPath)) + (await safeFileBytes(`${dbPath}-wal`));

    return {
      dbPath,
      exists: true,
      beforeBytes,
      afterBytes,
      reclaimedBytes: Math.max(0, beforeBytes - afterBytes),
      autoVacuumBefore,
      autoVacuumAfter,
      freelistBytesBefore,
      freelistBytesAfter,
      vacuumNeeded,
      vacuumed: true,
      requiredFreeDiskBytes,
      blockedReason: null,
    };
  } finally {
    db.close?.();
  }
}

/**
 * Safely inspect or compact Spine, control-plane and history catalog SQLite:
 * - Clears legacy zero-reader entity-echo rows from `events` (keeping
 *   event-only `mesh.bridge.lifecycle` records).
 * - Clears orphaned `briefings` rows ONLY when `web-state.sqlite` proves
 *   `control-plane-import-v1` already migrated them.
 * - Upgrades `PRAGMA auto_vacuum` from `0 (NONE)` to `2 (INCREMENTAL)` via a
 *   disk-checked `VACUUM` (requiring free disk >= 2x database size) on both
 *   `control-plane.sqlite` and `history/catalog.sqlite` so ongoing incremental
 *   vacuum returns freed pages to the OS.
 */
/**
 * Aux tables whose live readers and writers have been fully migrated to Spine
 * (Seams 1–9). Rows in these tables can be safely cleared during compaction
 * once Spine authority is confirmed and legacy `thread_events` +
 * `message_reactions` are backfilled into Spine. Active aux tables
 * (`collaboration_records`, `collaboration_events`, `budget_usage_events`,
 * `bindings`, `scout_dispatches`, `durable_actions`, `delivery_attempts`,
 * `invocation_dispatch_jobs`, and `collaboration_event` rows in
 * `activity_items`) are preserved.
 *
 * `delivery_attempts` and `invocation_dispatch_jobs` have no Spine table: the
 * runtime writes them here and dispatch recovery reads them back after a
 * restart. Clearing them would lose queued work. An attempt outlives its aux
 * `deliveries` row because the delivery itself lives in Spine.
 *
 * `message_attachments` is also kept, but only legacy rows remain: Spine holds
 * attachments in the message itself.
 */
export const SUPERSEDED_AUX_CORE_TABLES = [
  "thread_events",
  "thread_cursors",
  "conversation_read_cursors",
  "message_reactions",
  "message_mentions",
  "messages",
  "flights",
  "invocations",
  "conversations",
  "conversation_members",
  "deliveries",
  "agent_endpoints",
  "agents",
  "actors",
  "conversation_projection_message_facts",
  "conversation_projection_items",
  "broker_history_anchors",
  "runtime_session_aliases",
  "runtime_sessions",
] as const;

function normalizeEpochMs(value: number): number {
  if (!Number.isFinite(value)) return Date.now();
  return value > 0 && value < 1_000_000_000_000 ? Math.trunc(value * 1000) : Math.trunc(value);
}

/**
 * Losslessly backfill pre-Seam-6 aux `thread_events` and `message_reactions`
 * into Spine (`thread_event` and `message_reaction`) before superseded aux core
 * tables are reclaimed. Any `$ref` payload whose target exists only in aux
 * (and was already aged out of Spine) is materialized inline before insertion
 * so deleting aux `messages`/`flights` never orphans historical thread events.
 */
function backfillAuxThreadEventsAndReactionsToSpine(
  auxDb: ReturnType<typeof openControlPlaneSqliteDatabase>,
  spineDb: ReturnType<typeof openControlPlaneSqliteDatabase>,
): {
  totalAuxThreadEvents: number;
  totalAuxReactions: number;
  backfilledThreadEvents: number;
  backfilledReactions: number;
} {
  let backfilledReactions = 0;
  let backfilledThreadEvents = 0;

  const hasAuxReactions = hasSqliteTable(auxDb, "message_reactions");
  const hasAuxThreadEvents = hasSqliteTable(auxDb, "thread_events");
  const hasAuxMessages = hasSqliteTable(auxDb, "messages");
  const hasSpineMessages = hasSqliteTable(spineDb, "message");
  const hasSpineFlights = hasSqliteTable(spineDb, "flight");

  const reactionRows = hasAuxReactions
    ? auxDb.query<{
        message_id: string;
        actor_id: string;
        emoji: string;
        created_at: number;
      }>("SELECT message_id, actor_id, emoji, created_at FROM message_reactions").all()
    : [];
  const threadRows = hasAuxThreadEvents
    ? auxDb.query<{
        id: string;
        conversation_id: string;
        authority_node_id: string;
        seq: number;
        kind: string;
        actor_id: string | null;
        ts: number;
        payload_json: string;
        notification_json: string | null;
      }>("SELECT id, conversation_id, authority_node_id, seq, kind, actor_id, ts, payload_json, notification_json FROM thread_events ORDER BY conversation_id ASC, seq ASC").all()
    : [];

  const spineHasMessage = hasSpineMessages
    ? spineDb.query<{ ok: number }>("SELECT 1 AS ok FROM message WHERE id = ?1 LIMIT 1")
    : null;
  const spineHasFlight = hasSpineFlights
    ? spineDb.query<{ ok: number }>("SELECT 1 AS ok FROM flight WHERE id = ?1 LIMIT 1")
    : null;
  const auxReadMessage = hasAuxMessages
    ? auxDb.query<{
        id: string;
        conversation_id: string;
        actor_id: string;
        origin_node_id: string;
        class: string;
        body: string;
        reply_to_message_id: string | null;
        thread_conversation_id: string | null;
        visibility: string;
        policy: string;
        created_at: number;
      }>(
        "SELECT id, conversation_id, actor_id, origin_node_id, class, body, reply_to_message_id, thread_conversation_id, visibility, policy, created_at FROM messages WHERE id = ?1 LIMIT 1",
      )
    : null;

  const normalizePayloadForSpine = (payloadJson: string): string => {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(payloadJson) as Record<string, unknown>;
    } catch {
      return payloadJson;
    }
    if (parsed.$ref === "message") {
      const msg = parsed.message as { id?: string } | undefined;
      const id = typeof msg?.id === "string" ? msg.id : "";
      if (id && spineHasMessage?.get(id)) return payloadJson;
      const auxMsg = id ? auxReadMessage?.get(id) : null;
      if (auxMsg) {
        return JSON.stringify({
          message: {
            id: auxMsg.id,
            conversationId: auxMsg.conversation_id,
            actorId: auxMsg.actor_id,
            originNodeId: auxMsg.origin_node_id,
            class: auxMsg.class,
            body: auxMsg.body,
            ...(auxMsg.reply_to_message_id ? { replyToMessageId: auxMsg.reply_to_message_id } : {}),
            ...(auxMsg.thread_conversation_id ? { threadConversationId: auxMsg.thread_conversation_id } : {}),
            visibility: auxMsg.visibility,
            policy: auxMsg.policy,
            createdAt: auxMsg.created_at,
          },
        });
      }
      const { $ref: _ignored, ...rest } = parsed;
      return JSON.stringify(rest);
    }
    if (parsed.$ref === "flight") {
      const flt = parsed.flight as { id?: string } | undefined;
      const id = typeof flt?.id === "string" ? flt.id : "";
      if (id && spineHasFlight?.get(id)) return payloadJson;
      const { $ref: _ignored, ...rest } = parsed;
      return JSON.stringify(rest);
    }
    return payloadJson;
  };

  const insertReaction = spineDb.query(
    "INSERT OR IGNORE INTO message_reaction (message_id, actor_id, emoji, created_at) VALUES (?1, ?2, ?3, ?4)",
  );
  const insertThreadEvent = spineDb.query(
    `INSERT OR IGNORE INTO thread_event (
       id, conversation_id, authority_node_id, seq, kind, actor_id, ts, payload_json, notification_json
     ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
  );

  (spineDb as ControlPlaneSqliteTransactionalDatabase).transaction(() => {
    for (const row of reactionRows) {
      const res = insertReaction.run(
        row.message_id,
        row.actor_id,
        row.emoji,
        normalizeEpochMs(row.created_at),
      ) as { changes?: number } | undefined;
      backfilledReactions += Number(res?.changes ?? 0);
    }
    for (const row of threadRows) {
      const res = insertThreadEvent.run(
        row.id,
        row.conversation_id,
        row.authority_node_id,
        row.seq,
        row.kind,
        row.actor_id ?? null,
        normalizeEpochMs(row.ts),
        normalizePayloadForSpine(row.payload_json),
        row.notification_json ?? null,
      ) as { changes?: number } | undefined;
      backfilledThreadEvents += Number(res?.changes ?? 0);
    }
  })();

  return {
    totalAuxThreadEvents: threadRows.length,
    totalAuxReactions: reactionRows.length,
    backfilledThreadEvents,
    backfilledReactions,
  };
}

function isSpineCoreAuthoritative(spinePath: string): boolean {
  if (!existsSync(spinePath)) return false;
  let spineDb: ReturnType<typeof openControlPlaneSqliteDatabase> | null = null;
  try {
    spineDb = openControlPlaneSqliteDatabase(spinePath, { readonly: true, create: false });
    return (
      hasSqliteTable(spineDb, "actor")
      && hasSqliteTable(spineDb, "endpoint")
      && hasSqliteTable(spineDb, "conversation")
      && hasSqliteTable(spineDb, "message")
      && hasSqliteTable(spineDb, "invocation")
      && hasSqliteTable(spineDb, "flight")
      && hasSqliteTable(spineDb, "thread_event")
      && hasSqliteTable(spineDb, "message_reaction")
    );
  } catch {
    return false;
  } finally {
    spineDb?.close?.();
  }
}

export async function compactControlPlaneSqlite(options: {
  dbPath: string;
  webStateDbPath?: string;
  catalogDbPath?: string;
  dryRun?: boolean;
  dropLegacyEvents?: boolean;
  dropMigratedBriefings?: boolean;
  reclaimSupersededCore?: boolean;
  freeDiskBytes?: number;
  now?: number;
}): Promise<ControlPlaneCompactReport> {
  const ranAt = options.now ?? Date.now();
  const dryRun = options.dryRun === true;
  const dropLegacyEvents = options.dropLegacyEvents !== false;
  const dropMigratedBriefings = options.dropMigratedBriefings !== false;
  const reclaimSupersededCore = options.reclaimSupersededCore !== false;
  const dbPath = options.dbPath;
  const webStateDbPath = options.webStateDbPath ?? join(dirname(dbPath), "web-state.sqlite");
  const catalogDbPath = options.catalogDbPath ?? join(dirname(dbPath), "history", "catalog.sqlite");

  const spinePath = join(dirname(dbPath), "spine.sqlite");
  const spine = existsSync(spinePath) ? await compactAuxiliarySqlite({
    dbPath: spinePath,
    spine: true,
    dryRun,
    freeDiskBytes: options.freeDiskBytes ?? await statfs(dirname(dbPath)).then(fs => fs.bavail * fs.bsize),
  }) : undefined;

  if (!existsSync(dbPath)) {
    return {
      ranAt,
      spine,
      dryRun,
      dbPath,
      exists: false,
      beforeBytes: 0,
      afterBytes: 0,
      reclaimedBytes: 0,
      autoVacuumBefore: 0,
      autoVacuumAfter: 0,
      freelistBytesBefore: 0,
      freelistBytesAfter: 0,
      legacyEventsCount: 0,
      deletedLegacyEvents: 0,
      migratedBriefingsConfirmed: false,
      migratedBriefingsCount: 0,
      deletedMigratedBriefings: 0,
      vacuumNeeded: false,
      vacuumed: false,
      freeDiskBytes: 0,
      requiredFreeDiskBytes: 0,
      blockedReason: null,
    };
  }

  const beforeDbBytes = await safeFileBytes(dbPath);
  const beforeWalBytes = await safeFileBytes(`${dbPath}-wal`);
  const beforeBytes = beforeDbBytes + beforeWalBytes;

  let freeDiskBytes = options.freeDiskBytes;
  if (freeDiskBytes === undefined) {
    const fsStats = await statfs(dirname(dbPath));
    freeDiskBytes = fsStats.bavail * fsStats.bsize;
  }
  const requiredFreeDiskBytes = beforeBytes * 2;
  const migratedBriefingsConfirmed = isWebStateBriefingsImportComplete(webStateDbPath);
  const supersededCoreConfirmed = isSpineCoreAuthoritative(spinePath);

  const db = openControlPlaneSqliteDatabase(dbPath, dryRun ? { readonly: true, create: false } : { create: false });
  try {
    const pragmaNumber = (name: string): number => {
      const row = db.query<Record<string, unknown>>(`PRAGMA ${name}`).get();
      const first = row ? Object.values(row)[0] : 0;
      return Number(first ?? 0);
    };

    const autoVacuumBefore = pragmaNumber("auto_vacuum");
    const pageSize = pragmaNumber("page_size") || 4096;
    const freelistBefore = pragmaNumber("freelist_count");
    const freelistBytesBefore = freelistBefore * pageSize;

    const legacyEventsCount = hasSqliteTable(db, "events")
      ? Number(db.query<{ n: number }>("SELECT COUNT(*) AS n FROM events WHERE kind != 'mesh.bridge.lifecycle'").get()?.n ?? 0)
      : 0;
    const migratedBriefingsCount = migratedBriefingsConfirmed && hasSqliteTable(db, "briefings")
      ? Number(db.query<{ n: number }>("SELECT COUNT(*) AS n FROM briefings").get()?.n ?? 0)
      : 0;
    let supersededCoreRows = 0;
    if (supersededCoreConfirmed) {
      for (const table of SUPERSEDED_AUX_CORE_TABLES) {
        if (hasSqliteTable(db, table)) {
          supersededCoreRows += Number(db.query<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? 0);
        }
      }
      if (hasSqliteTable(db, "activity_items")) {
        supersededCoreRows += Number(
          db.query<{ n: number }>("SELECT COUNT(*) AS n FROM activity_items WHERE kind != 'collaboration_event'").get()?.n ?? 0,
        );
      }
    }

    const vacuumNeeded = autoVacuumBefore !== 2
      || freelistBytesBefore > 0
      || (dropLegacyEvents && legacyEventsCount > 0)
      || (dropMigratedBriefings && migratedBriefingsCount > 0)
      || (reclaimSupersededCore && supersededCoreConfirmed && supersededCoreRows > 0);

    const blockedReason = vacuumNeeded && freeDiskBytes < requiredFreeDiskBytes
      ? `VACUUM needs at least ${formatStorageBytes(requiredFreeDiskBytes)} free disk (only ${formatStorageBytes(freeDiskBytes)} available)`
      : null;

    if (dryRun || !vacuumNeeded || blockedReason) {
      const catalog = await compactAuxiliarySqlite({
        dbPath: catalogDbPath,
        dryRun: dryRun || Boolean(blockedReason),
        freeDiskBytes,
      });
      return {
        ranAt,
        spine,
        dryRun,
        dbPath,
        exists: true,
        beforeBytes,
        afterBytes: beforeBytes,
        reclaimedBytes: 0,
        autoVacuumBefore,
        autoVacuumAfter: autoVacuumBefore,
        freelistBytesBefore,
        freelistBytesAfter: freelistBytesBefore,
        legacyEventsCount,
        deletedLegacyEvents: 0,
        migratedBriefingsConfirmed,
        migratedBriefingsCount,
        deletedMigratedBriefings: 0,
        supersededCoreConfirmed,
        supersededCoreRows,
        backfilledThreadEvents: 0,
        backfilledReactions: 0,
        deletedSupersededCoreRows: 0,
        vacuumNeeded,
        vacuumed: false,
        freeDiskBytes,
        requiredFreeDiskBytes,
        blockedReason,
        ...(catalog.exists ? { catalog } : {}),
      };
    }

    let deletedLegacyEvents = 0;
    if (dropLegacyEvents && legacyEventsCount > 0) {
      const res = db.query("DELETE FROM events WHERE kind != 'mesh.bridge.lifecycle'").run();
      deletedLegacyEvents = Number((res as { changes?: number } | undefined)?.changes ?? legacyEventsCount);
    }

    let deletedMigratedBriefings = 0;
    if (dropMigratedBriefings && migratedBriefingsConfirmed && migratedBriefingsCount > 0) {
      const res = db.query("DELETE FROM briefings").run();
      deletedMigratedBriefings = Number((res as { changes?: number } | undefined)?.changes ?? migratedBriefingsCount);
    }

    let backfilledThreadEvents = 0;
    let backfilledReactions = 0;
    let deletedSupersededCoreRows = 0;
    if (reclaimSupersededCore && supersededCoreConfirmed && supersededCoreRows > 0) {
      const spineWriter = openControlPlaneSqliteDatabase(spinePath, { create: false });
      try {
        const backfill = backfillAuxThreadEventsAndReactionsToSpine(db, spineWriter);
        backfilledThreadEvents = backfill.backfilledThreadEvents;
        backfilledReactions = backfill.backfilledReactions;
        spineWriter.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      } finally {
        spineWriter.close?.();
      }
      db.exec("PRAGMA foreign_keys = OFF;");
      for (const table of SUPERSEDED_AUX_CORE_TABLES) {
        if (!hasSqliteTable(db, table)) continue;
        const res = db.query(`DELETE FROM ${table}`).run();
        deletedSupersededCoreRows += Number((res as { changes?: number } | undefined)?.changes ?? 0);
      }
      if (hasSqliteTable(db, "activity_items")) {
        const res = db.query("DELETE FROM activity_items WHERE kind != 'collaboration_event'").run();
        deletedSupersededCoreRows += Number((res as { changes?: number } | undefined)?.changes ?? 0);
      }
    }

    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    db.exec("PRAGMA auto_vacuum = INCREMENTAL; VACUUM;");
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");

    const autoVacuumAfter = pragmaNumber("auto_vacuum");
    const freelistAfter = pragmaNumber("freelist_count");
    const freelistBytesAfter = freelistAfter * pageSize;

    const afterDbBytes = await safeFileBytes(dbPath);
    const afterWalBytes = await safeFileBytes(`${dbPath}-wal`);
    const afterBytes = afterDbBytes + afterWalBytes;
    const reclaimedMain = Math.max(0, beforeBytes - afterBytes);
    const catalog = await compactAuxiliarySqlite({
      dbPath: catalogDbPath,
      dryRun: false,
      freeDiskBytes: freeDiskBytes + reclaimedMain,
    });

    return {
      ranAt,
      spine,
      dryRun: false,
      dbPath,
      exists: true,
      beforeBytes,
      afterBytes,
      reclaimedBytes: reclaimedMain,
      autoVacuumBefore,
      autoVacuumAfter,
      freelistBytesBefore,
      freelistBytesAfter,
      legacyEventsCount,
      deletedLegacyEvents,
      migratedBriefingsConfirmed,
      migratedBriefingsCount,
      deletedMigratedBriefings,
      supersededCoreConfirmed,
      supersededCoreRows,
      backfilledThreadEvents,
      backfilledReactions,
      deletedSupersededCoreRows,
      vacuumNeeded,
      vacuumed: true,
      freeDiskBytes,
      requiredFreeDiskBytes,
      blockedReason: null,
      ...(catalog.exists ? { catalog } : {}),
    };
  } finally {
    db.close?.();
  }
}
