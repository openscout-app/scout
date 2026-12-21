import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  evaluateQuotaWatch,
  type ProviderExecutionIdentity,
  type ProviderPoolObservation,
  type ProviderQuotaWatch,
  type ProviderQuotaWatchCallbackPayload,
} from "@openscout/protocol";

import { assertTestIsolatedUserData, resolveOpenScoutSupportPaths } from "./support-paths.js";

const WATCH_STORE_VERSION = 1;
const DEFAULT_WATCH_TTL_MINUTES = 360;
const MIN_WATCH_TTL_MINUTES = 5;
const MAX_WATCH_TTL_MINUTES = 7 * 24 * 60;
const MAX_WATCH_NOTE_CHARS = 400;
const MAX_STORED_WATCHES = 200;

type QuotaWatchStoreDocument = {
  version: number;
  watches: ProviderQuotaWatch[];
};

export type RegisterQuotaWatchInput = {
  ownerSessionId: string | null;
  pool: ProviderPoolObservation;
  pools?: readonly ProviderPoolObservation[];
  identity?: ProviderExecutionIdentity;
  remainingBelow?: number;
  remainingAtLeast?: number;
  note: string;
  ttlMinutes?: number;
  now?: number;
  filePath?: string;
  onFire?: (payload: ProviderQuotaWatchCallbackPayload) => void | Promise<void>;
};

export type RegisterQuotaWatchResult = {
  watch: ProviderQuotaWatch;
  immediateBreach: ProviderQuotaWatchCallbackPayload | null;
};

export type CancelQuotaWatchInput = {
  id: string;
  ownerSessionId?: string | null;
  filePath?: string;
};

export type CancelQuotaWatchResult = {
  cancelled: boolean;
  watch: ProviderQuotaWatch | null;
  reason?: string;
};

export type EvaluateStoredQuotaWatchesInput = {
  pools: readonly ProviderPoolObservation[];
  ownerSessionId?: string | null;
  identity?: ProviderExecutionIdentity;
  now?: number;
  filePath?: string;
  onFire?: (payload: ProviderQuotaWatchCallbackPayload) => void | Promise<void>;
};

export type EvaluateStoredQuotaWatchesResult = {
  fired: ProviderQuotaWatchCallbackPayload[];
  active: ProviderQuotaWatch[];
  changed: boolean;
};

export function resolveProviderQuotaWatchesPath(): string {
  return join(resolveOpenScoutSupportPaths().runtimeDirectory, "provider-quota-watches.json");
}

function readStore(filePath: string): ProviderQuotaWatch[] {
  if (!existsSync(filePath)) return [];
  try {
    const raw = JSON.parse(readFileSync(filePath, "utf8")) as Partial<QuotaWatchStoreDocument>;
    if (!raw || !Array.isArray(raw.watches)) return [];
    return raw.watches.filter((entry): entry is ProviderQuotaWatch => (
      Boolean(entry)
      && typeof entry === "object"
      && typeof entry.id === "string"
      && typeof entry.providerId === "string"
      && typeof entry.note === "string"
      && Boolean(entry.when)
      && ((typeof entry.when.remainingBelow === "number" && entry.when.remainingAtLeast === undefined)
        || (typeof entry.when.remainingAtLeast === "number" && entry.when.remainingBelow === undefined
          && Array.isArray(entry.when.windows) && entry.when.windows.every(label => typeof label === "string")))
    ));
  } catch {
    return [];
  }
}

function writeStore(filePath: string, watches: readonly ProviderQuotaWatch[], explicitPath: boolean): void {
  if (!explicitPath) {
    assertTestIsolatedUserData("write provider quota watches", "OPENSCOUT_SUPPORT_DIRECTORY");
  }
  const trimmed = watches.length > MAX_STORED_WATCHES
    ? watches.slice(watches.length - MAX_STORED_WATCHES)
    : [...watches];
  const payload: QuotaWatchStoreDocument = {
    version: WATCH_STORE_VERSION,
    watches: trimmed,
  };
  mkdirSync(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString("hex")}`;
  writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(tempPath, filePath);
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // Best effort on platforms/filesystems that ignore POSIX mode bits.
  }
}

export function listQuotaWatches(options: {
  filePath?: string;
  ownerSessionId?: string | null;
  activeOnly?: boolean;
  now?: number;
} = {}): ProviderQuotaWatch[] {
  const filePath = options.filePath ?? resolveProviderQuotaWatchesPath();
  const now = options.now ?? Date.now();
  const watches = readStore(filePath).map((watch) => (
    watch.status === "active" && now >= watch.expiresAt
      ? { ...watch, status: "expired" as const }
      : watch
  ));
  return watches.filter((watch) => {
    if (options.ownerSessionId !== undefined && watch.ownerSessionId !== options.ownerSessionId) return false;
    if (options.activeOnly && watch.status !== "active") return false;
    return true;
  });
}

export async function registerQuotaWatch(input: RegisterQuotaWatchInput): Promise<RegisterQuotaWatchResult> {
  const threshold = input.remainingAtLeast ?? input.remainingBelow;
  if (threshold === undefined || (input.remainingBelow !== undefined && input.remainingAtLeast !== undefined)
    || !Number.isFinite(threshold) || threshold < 1 || threshold > 100) {
    throw new Error("Specify exactly one quota threshold between 1 and 100.");
  }
  const note = input.note.trim();
  if (!note) {
    throw new Error("note is required so the callback carries your intended strategy change.");
  }
  const clippedNote = note.length > MAX_WATCH_NOTE_CHARS
    ? `${note.slice(0, MAX_WATCH_NOTE_CHARS - 1)}…`
    : note;
  const ttlMinutes = Math.min(
    MAX_WATCH_TTL_MINUTES,
    Math.max(MIN_WATCH_TTL_MINUTES, Math.round(input.ttlMinutes ?? DEFAULT_WATCH_TTL_MINUTES)),
  );
  const now = input.now ?? Date.now();
  const filePath = input.filePath ?? resolveProviderQuotaWatchesPath();

  const record: ProviderQuotaWatch = {
    id: `qw_${randomBytes(6).toString("hex")}`,
    ownerSessionId: input.ownerSessionId?.trim() || null,
    scope: "self",
    providerId: input.pool.routingProviderId,
    resolvedPoolId: input.pool.poolId,
    accountId: input.pool.accountId,
    when: input.remainingAtLeast !== undefined
      ? { remainingAtLeast: threshold, windows: input.pool.windows.map(w => w.label) }
      : { remainingBelow: Math.round(threshold) },
    delivery: "next_safe_boundary",
    note: clippedNote,
    status: "active",
    createdAt: now,
    expiresAt: now + ttlMinutes * 60_000,
    lastObservedAt: now,
    firedAt: null,
    firedCycleKey: null,
  };

  const pools = input.pools && input.pools.length > 0 ? input.pools : [input.pool];
  const decision = evaluateQuotaWatch({
    watch: record,
    pools,
    identity: input.identity,
    now,
  });

  let stored = record;
  let immediateBreach: ProviderQuotaWatchCallbackPayload | null = null;
  if (decision.kind === "trigger") {
    immediateBreach = decision.payload;
    stored = {
      ...record,
      status: "fired",
      firedAt: now,
      firedCycleKey: decision.cycleKey,
    };
  }

  const existing = readStore(filePath);
  existing.push(stored);
  writeStore(filePath, existing, Boolean(input.filePath));

  if (immediateBreach && input.onFire) {
    await input.onFire(immediateBreach);
  }
  return { watch: stored, immediateBreach };
}

export function cancelQuotaWatch(input: CancelQuotaWatchInput): CancelQuotaWatchResult {
  const id = input.id.trim();
  if (!id) {
    return { cancelled: false, watch: null, reason: "Watch id is required." };
  }
  const filePath = input.filePath ?? resolveProviderQuotaWatchesPath();
  const watches = readStore(filePath);
  const index = watches.findIndex((entry) => entry.id === id);
  if (index === -1) {
    return { cancelled: false, watch: null, reason: `Watch ${id} was not found.` };
  }
  const existing = watches[index]!;
  if (input.ownerSessionId !== undefined && existing.ownerSessionId !== input.ownerSessionId) {
    return {
      cancelled: false,
      watch: null,
      reason: `Watch ${id} belongs to another session and cannot be cancelled from this session.`,
    };
  }
  if (existing.status !== "active") {
    return {
      cancelled: false,
      watch: existing,
      reason: `Watch ${id} is already ${existing.status}.`,
    };
  }
  const updated: ProviderQuotaWatch = { ...existing, status: "cancelled" };
  watches[index] = updated;
  writeStore(filePath, watches, Boolean(input.filePath));
  return { cancelled: true, watch: updated };
}

export async function evaluateStoredQuotaWatches(
  input: EvaluateStoredQuotaWatchesInput,
): Promise<EvaluateStoredQuotaWatchesResult> {
  const filePath = input.filePath ?? resolveProviderQuotaWatchesPath();
  const now = input.now ?? Date.now();
  const watches = readStore(filePath);
  if (watches.length === 0) {
    return { fired: [], active: [], changed: false };
  }

  const fired: ProviderQuotaWatchCallbackPayload[] = [];
  let changed = false;
  const nextWatches = watches.map((watch) => {
    if (watch.status !== "active") return watch;
    if (input.ownerSessionId !== undefined && watch.ownerSessionId !== input.ownerSessionId) return watch;
    const decision = evaluateQuotaWatch({
      watch,
      pools: input.pools,
      identity: input.identity,
      now,
    });
    if (decision.kind === "expired") {
      changed = true;
      return { ...watch, status: "expired" as const, lastObservedAt: now };
    }
    if (decision.kind === "suspended_account_mismatch") {
      changed = true;
      return { ...watch, status: "suspended" as const, lastObservedAt: now };
    }
    if (decision.kind === "trigger") {
      changed = true;
      fired.push(decision.payload);
      return {
        ...watch,
        status: "fired" as const,
        lastObservedAt: now,
        firedAt: now,
        firedCycleKey: decision.cycleKey,
      };
    }
    if (decision.kind === "pending" && watch.lastObservedAt !== now) {
      changed = true;
      return { ...watch, lastObservedAt: now };
    }
    return watch;
  });

  if (changed) {
    writeStore(filePath, nextWatches, Boolean(input.filePath));
  }
  if (input.onFire) {
    for (const payload of fired) {
      await input.onFire(payload);
    }
  }
  const active = nextWatches.filter((watch) => (
    watch.status === "active"
    && (input.ownerSessionId === undefined || watch.ownerSessionId === input.ownerSessionId)
  ));
  return { fired, active, changed };
}
