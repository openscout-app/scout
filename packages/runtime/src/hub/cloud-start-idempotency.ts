import { isHubIdempotencyKey } from "@openscout/protocol";

export const CLOUD_START_IDEMPOTENCY_TTL_MS = 15 * 60_000;
export const CLOUD_START_IDEMPOTENCY_MAX_ENTRIES = 256;

export type CloudStartIdempotencyRunResult<TResult> =
  | { status: "executed" | "deduplicated"; result: TResult }
  | { status: "conflict" };

export interface CloudStartIdempotencyGuard<TResult> {
  run(input: {
    scope?: string;
    key?: string;
    fingerprint: string;
    execute: () => Promise<TResult>;
  }): Promise<CloudStartIdempotencyRunResult<TResult>>;
  clear(): void;
}

export function parseCloudStartIdempotencyKey(input: {
  idempotencyKey?: string | null;
  requestId?: string | null;
}): { valid: true; key?: string } | { valid: false } {
  const hasIdem = input.idempotencyKey !== undefined && input.idempotencyKey !== null;
  const hasReq = input.requestId !== undefined && input.requestId !== null;
  if (!hasIdem && !hasReq) return { valid: true };
  if (hasIdem && !isHubIdempotencyKey(input.idempotencyKey)) return { valid: false };
  if (hasReq && !isHubIdempotencyKey(input.requestId)) return { valid: false };
  if (hasIdem && hasReq && input.idempotencyKey !== input.requestId) return { valid: false };
  return {
    valid: true,
    key: hasIdem ? (input.idempotencyKey as string) : (input.requestId as string),
  };
}

export function canonicalCloudStartFingerprint(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value ?? null);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalCloudStartFingerprint(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalCloudStartFingerprint(v)}`).join(",")}}`;
}

export function createCloudStartIdempotencyGuard<TResult>(options: {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
  shouldCache?: (result: TResult) => boolean;
} = {}): CloudStartIdempotencyGuard<TResult> {
  const ttlMs = options.ttlMs ?? CLOUD_START_IDEMPOTENCY_TTL_MS;
  const maxEntries = options.maxEntries ?? CLOUD_START_IDEMPOTENCY_MAX_ENTRIES;
  const now = options.now ?? Date.now;
  const shouldCache = options.shouldCache ?? (() => true);

  type Entry = {
    fingerprint: string;
    inFlight?: Promise<TResult>;
    settled?: { result: TResult; settledAt: number };
  };

  const entries = new Map<string, Entry>();

  function pruneExpired(currentMs: number): void {
    for (const [entryKey, entry] of entries) {
      if (entry.settled && currentMs - entry.settled.settledAt > ttlMs) {
        entries.delete(entryKey);
      }
    }
  }

  function remember(entryKey: string, entry: Entry): void {
    if (entries.has(entryKey)) entries.delete(entryKey);
    entries.set(entryKey, entry);
    while (entries.size > maxEntries) {
      const oldest = entries.keys().next().value;
      if (oldest === undefined) break;
      entries.delete(oldest);
    }
  }

  return {
    async run(input) {
      if (!input.key) {
        return { status: "executed", result: await input.execute() };
      }
      const currentMs = now();
      pruneExpired(currentMs);
      const scopedKey = `${input.scope ?? ""}\0${input.key}`;
      const existing = entries.get(scopedKey);
      if (existing) {
        if (existing.fingerprint !== input.fingerprint) {
          return { status: "conflict" };
        }
        if (existing.settled) {
          return { status: "deduplicated", result: existing.settled.result };
        }
        if (existing.inFlight) {
          return { status: "deduplicated", result: await existing.inFlight };
        }
      }

      const attempt = input.execute();
      remember(scopedKey, { fingerprint: input.fingerprint, inFlight: attempt });
      try {
        const result = await attempt;
        if (shouldCache(result)) {
          remember(scopedKey, {
            fingerprint: input.fingerprint,
            settled: { result, settledAt: now() },
          });
        } else if (entries.get(scopedKey)?.inFlight === attempt) {
          entries.delete(scopedKey);
        }
        return { status: "executed", result };
      } catch (error) {
        if (entries.get(scopedKey)?.inFlight === attempt) {
          entries.delete(scopedKey);
        }
        throw error;
      }
    },
    clear() {
      entries.clear();
    },
  };
}
