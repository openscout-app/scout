import { EPOCH_MILLISECONDS_FLOOR } from "@openscout/protocol";

const EPOCH_SECONDS_FLOOR = 1_000_000_000;

/**
 * A timestamp in integer epoch milliseconds, for a write. A Unix-epoch-shaped
 * second value (`1e9 <= value < 1e12`, i.e. 2001-09-09 onward) is legacy epoch
 * seconds and is converted to integer milliseconds. Synthetic small test clocks
 * (`< 1e9`), milliseconds (`>= 1e12`), zero, negative sentinels, null,
 * undefined, and NaN pass through unchanged. Store writes apply this to every
 * caller-supplied time, so no new second-resolution Unix timestamp reaches a
 * table, while reads still normalize legacy rows already stored.
 */
export function writeTimestampMs<T>(value: T): T {
  return typeof value === "number" && value >= EPOCH_SECONDS_FLOOR && value < EPOCH_MILLISECONDS_FLOOR
    ? Math.trunc(value * 1000) as T
    : value;
}

/** The top-level record fields that hold a point in time (never a duration). */
const WRITE_TIMESTAMP_FIELDS = [
  "createdAt", "updatedAt", "startedAt", "completedAt", "occurredAt", "observedAt", "dispatchedAt",
  "registeredAt", "lastSeenAt", "lastReadAt", "lastMessageAt", "leaseUntil", "leaseExpiresAt",
  "nextAttemptAt", "decidedAt", "issuedAt", "expiresAt", "revokedAt",
] as const;

/**
 * `record` with every top-level timestamp in milliseconds, so times that are
 * compared with each other (a claim and its lease) keep one unit. Nested
 * payloads and metadata are the caller's data and stay as sent. The same
 * object comes back when nothing needs converting, so a caller that compares
 * identities (an echo check) sees no change for millisecond input.
 */
export function withWriteTimestampsMs<T extends object>(record: T): T {
  const sent = record as Record<string, unknown>;
  let normalized: Record<string, unknown> | undefined;
  for (const field of WRITE_TIMESTAMP_FIELDS) {
    const value = writeTimestampMs(sent[field]);
    if (value === sent[field]) continue;
    normalized ??= { ...sent };
    normalized[field] = value;
  }
  return (normalized as T | undefined) ?? record;
}
