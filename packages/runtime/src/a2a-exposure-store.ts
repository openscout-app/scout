import { chmodSync, closeSync, constants, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  isEdgeRoutableScope,
  validateAgentExposurePolicy,
  type AgentExposurePolicy,
} from "@openscout/protocol";

import { resolveOpenScoutSupportPaths } from "./support-paths.js";

export const A2A_EXPOSURES_FILENAME = "a2a-exposures.json" as const;

export interface LocalA2AExposureRecord {
  agentId: string;
  policy: AgentExposurePolicy;
  updatedAt: string;
}

interface PersistedA2AExposureFile {
  version: 1;
  exposures: Record<string, LocalA2AExposureRecord>;
}

export interface A2AExposureStoreOptions {
  supportDirectory?: string;
}

export function resolveA2AExposuresPath(options: A2AExposureStoreOptions = {}): string {
  const dir = options.supportDirectory ?? resolveOpenScoutSupportPaths().supportDirectory;
  return join(dir, A2A_EXPOSURES_FILENAME);
}

function normalizeRecord(raw: unknown): LocalA2AExposureRecord | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const candidate = raw as Partial<LocalA2AExposureRecord>;
  if (typeof candidate.agentId !== "string" || !candidate.agentId.trim()) return null;
  const validation = validateAgentExposurePolicy(candidate.policy);
  if (!validation.valid || !candidate.policy) return null;
  return {
    agentId: candidate.agentId.trim(),
    policy: candidate.policy,
    updatedAt: typeof candidate.updatedAt === "string" && candidate.updatedAt.trim()
      ? candidate.updatedAt.trim()
      : new Date(0).toISOString(),
  };
}

/**
 * Read all validated local A2A exposure records from disk.
 * Fail-closed: corrupt files or invalid policy entries are ignored rather than
 * allowing malformed exposure policies to weaken access boundaries.
 */
export function readA2AExposureStore(
  options: A2AExposureStoreOptions = {},
): Record<string, LocalA2AExposureRecord> {
  const filePath = resolveA2AExposuresPath(options);
  if (!existsSync(filePath)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const file = parsed as Partial<PersistedA2AExposureFile>;
  if (file.version !== 1 || !file.exposures || typeof file.exposures !== "object") return {};

  const out: Record<string, LocalA2AExposureRecord> = {};
  for (const [key, value] of Object.entries(file.exposures)) {
    const normalized = normalizeRecord(value);
    if (!normalized || normalized.agentId !== key) continue;
    out[normalized.agentId] = normalized;
  }
  return out;
}

function writeA2AExposureStore(
  records: Record<string, LocalA2AExposureRecord>,
  options: A2AExposureStoreOptions = {},
): void {
  const filePath = resolveA2AExposuresPath(options);
  mkdirSync(dirname(filePath), { recursive: true });
  const payload: PersistedA2AExposureFile = {
    version: 1,
    exposures: records,
  };
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, { mode: 0o600 });
  try {
    chmodSync(tmpPath, 0o600);
  } catch {
    // Best-effort on filesystems without POSIX modes.
  }
  renameSync(tmpPath, filePath);
}

export function getA2AExposureRecord(
  agentId: string,
  options: A2AExposureStoreOptions = {},
): LocalA2AExposureRecord | null {
  const store = readA2AExposureStore(options);
  return store[agentId] ?? null;
}

export function getA2AExposureByWorkloadId(
  workloadId: string,
  options: A2AExposureStoreOptions = {},
): LocalA2AExposureRecord | null {
  const store = readA2AExposureStore(options);
  for (const record of Object.values(store)) {
    if (record.policy.workloadId === workloadId) return record;
  }
  return null;
}

export function listEdgeRoutableA2AExposures(
  options: A2AExposureStoreOptions = {},
): LocalA2AExposureRecord[] {
  const store = readA2AExposureStore(options);
  return Object.values(store).filter((record) => isEdgeRoutableScope(record.policy.scope));
}

const LOCK_STALE_MS = 30_000;
const LOCK_MAX_ATTEMPTS = 200;

function withExposureStoreLock<T>(filePath: string, run: () => T): T {
  mkdirSync(dirname(filePath), { recursive: true });
  const lockPath = `${filePath}.lock`;
  let fd: number | null = null;
  for (let attempt = 0; attempt < LOCK_MAX_ATTEMPTS; attempt += 1) {
    try {
      fd = openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      writeFileSync(fd, `${process.pid}\n`);
      break;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "EEXIST") throw error;
      try {
        const stats = statSync(lockPath);
        if (Date.now() - stats.mtimeMs > LOCK_STALE_MS) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        continue;
      }
      // Brief synchronous spin yield (2-5ms) while another local process finishes writing.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5);
    }
  }
  if (fd === null) {
    throw new Error(`Timed out acquiring A2A exposure store lock (${lockPath}).`);
  }
  try {
    return run();
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close error.
    }
    try {
      unlinkSync(lockPath);
    } catch {
      // Already removed.
    }
  }
}

export function upsertA2AExposurePolicy(
  agentId: string,
  policy: AgentExposurePolicy,
  options: A2AExposureStoreOptions & { now?: () => number } = {},
): LocalA2AExposureRecord {
  const trimmedAgentId = agentId.trim();
  if (!trimmedAgentId) {
    throw new Error("agentId is required");
  }
  const validation = validateAgentExposurePolicy(policy);
  if (!validation.valid) {
    throw new Error(`Invalid A2A exposure policy: ${validation.errors.join("; ")}`);
  }
  const filePath = resolveA2AExposuresPath(options);
  return withExposureStoreLock(filePath, () => {
    const store = readA2AExposureStore(options);
    // Enforce one agent per immutable workloadId locally.
    for (const existing of Object.values(store)) {
      if (existing.policy.workloadId === policy.workloadId && existing.agentId !== trimmedAgentId) {
        throw new Error(
          `Workload ID '${policy.workloadId}' is already bound to local agent '${existing.agentId}'.`,
        );
      }
    }
    const record: LocalA2AExposureRecord = {
      agentId: trimmedAgentId,
      policy,
      updatedAt: new Date((options.now ?? Date.now)()).toISOString(),
    };
    store[trimmedAgentId] = record;
    writeA2AExposureStore(store, options);
    return record;
  });
}

export function removeA2AExposurePolicy(
  agentId: string,
  options: A2AExposureStoreOptions = {},
): LocalA2AExposureRecord | null {
  const filePath = resolveA2AExposuresPath(options);
  return withExposureStoreLock(filePath, () => {
    const store = readA2AExposureStore(options);
    const existing = store[agentId] ?? null;
    if (!existing) return null;
    delete store[agentId];
    writeA2AExposureStore(store, options);
    return existing;
  });
}

/**
 * Lightweight mtime-cached reader for long-lived broker services so CLI writes
 * to `a2a-exposures.json` take effect immediately without restarting the daemon.
 */
export function createCachedA2AExposureReader(options: A2AExposureStoreOptions = {}): {
  readAll: () => Record<string, LocalA2AExposureRecord>;
  forAgent: (agentId: string) => AgentExposurePolicy | null;
  byWorkloadId: (workloadId: string) => LocalA2AExposureRecord | null;
  listEdgeRoutable: () => LocalA2AExposureRecord[];
} {
  const filePath = resolveA2AExposuresPath(options);
  let cachedMtimeMs = -1;
  let cachedSize = -1;
  let cached: Record<string, LocalA2AExposureRecord> = {};

  const readAll = (): Record<string, LocalA2AExposureRecord> => {
    try {
      const stats = statSync(filePath);
      if (stats.mtimeMs !== cachedMtimeMs || stats.size !== cachedSize) {
        cached = readA2AExposureStore(options);
        cachedMtimeMs = stats.mtimeMs;
        cachedSize = stats.size;
      }
      return cached;
    } catch {
      cachedMtimeMs = -1;
      cachedSize = -1;
      cached = {};
      return cached;
    }
  };

  return {
    readAll,
    forAgent: (agentId) => readAll()[agentId]?.policy ?? null,
    byWorkloadId: (workloadId) => {
      for (const record of Object.values(readAll())) {
        if (record.policy.workloadId === workloadId) return record;
      }
      return null;
    },
    listEdgeRoutable: () => Object.values(readAll()).filter((record) => isEdgeRoutableScope(record.policy.scope)),
  };
}
