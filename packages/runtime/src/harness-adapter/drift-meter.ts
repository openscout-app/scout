import { createHash } from "node:crypto";
import {
  MAX_OBSERVED_SUMMARY_BYTES,
  type DriftSnapshot,
  type ObservedHarnessEvent,
} from "./types.js";

const UNSPECIFIED_NATIVE_TYPE = "<unspecified>";

/** Deterministic lowercase SHA-256 hex digest for rawRef integrity checks. */
export function sha256Hex(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * Clamp a summary string so its UTF-8 byte length is strictly <= maxBytes
 * without splitting multi-byte UTF-8 code points or surrogate pairs.
 */
export function clampSummaryBytes(
  text: string,
  maxBytes: number = MAX_OBSERVED_SUMMARY_BYTES,
): string {
  const normalized = text.replace(/\s+/gu, " ").trim();
  if (Buffer.byteLength(normalized, "utf8") <= maxBytes) {
    return normalized;
  }
  if (maxBytes <= 0) return "";
  const ellipsis = "…";
  const ellipsisBytes = Buffer.byteLength(ellipsis, "utf8");
  const budget = Math.max(0, maxBytes - ellipsisBytes);

  let out = "";
  let used = 0;
  for (const ch of normalized) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (used + chBytes > budget) break;
    out += ch;
    used += chBytes;
  }
  return budget > 0 ? `${out.trimEnd()}${ellipsis}` : out;
}

/**
 * Live drift meter for an adapter's observe port.
 *
 * Counts every normalized event and breaks down unknown native records
 * (`kind === "other"`) by their `nativeType` without dropping or throwing.
 */
export class DriftMeter {
  private total = 0;
  private unknown = 0;
  private readonly byNativeType = new Map<string, number>();

  record(event: Pick<ObservedHarnessEvent, "kind" | "nativeType">): void {
    this.total += 1;
    if (event.kind === "other") {
      this.unknown += 1;
      const key = event.nativeType?.trim() || UNSPECIFIED_NATIVE_TYPE;
      this.byNativeType.set(key, (this.byNativeType.get(key) ?? 0) + 1);
    }
  }

  recordAll(events: readonly Pick<ObservedHarnessEvent, "kind" | "nativeType">[]): void {
    for (const event of events) {
      this.record(event);
    }
  }

  merge(snapshot: DriftSnapshot): void {
    this.total += snapshot.totalEvents;
    this.unknown += snapshot.unknownEvents;
    for (const [nativeType, count] of Object.entries(snapshot.unknownByNativeType)) {
      if (count > 0) {
        this.byNativeType.set(nativeType, (this.byNativeType.get(nativeType) ?? 0) + count);
      }
    }
  }

  snapshot(): DriftSnapshot {
    const sortedEntries = [...this.byNativeType.entries()].sort((a, b) => {
      if (b[1] !== a[1]) return b[1] - a[1];
      return a[0].localeCompare(b[0]);
    });
    const unknownByNativeType: Record<string, number> = {};
    for (const [key, count] of sortedEntries) {
      unknownByNativeType[key] = count;
    }
    return {
      totalEvents: this.total,
      unknownEvents: this.unknown,
      unknownRatio: this.total > 0 ? this.unknown / this.total : 0,
      unknownByNativeType,
    };
  }

  reset(): void {
    this.total = 0;
    this.unknown = 0;
    this.byNativeType.clear();
  }
}
