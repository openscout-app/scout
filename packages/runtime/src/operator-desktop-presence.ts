/**
 * What the runtime knows about the operator at this machine's desktop.
 *
 * Ephemeral and in memory, like agent presence: the desktop app reports, the
 * runtime forgets. A report goes stale after `staleAfterMs`, so a desktop that
 * stops reporting reads as `unknown` and attention reverts to sending phone
 * alerts immediately. Nothing here is a record, and nothing here decides a
 * request: it only changes when the phone is interrupted.
 */
export type OperatorDesktopPresenceState = "active" | "away" | "unknown";

export type OperatorDesktopPresenceReport = {
  state: "active" | "away";
  /** Attention item ids (permission request ids) the desktop showed to the operator. */
  seen?: readonly string[];
};

export const OPERATOR_DESKTOP_PRESENCE_STALE_MS = 90_000;
const SEEN_ITEMS_MAX = 512;
const SEEN_ITEM_ID_MAX = 256;
const SEEN_PER_REPORT_MAX = 64;

export class OperatorDesktopPresence {
  private reported: { state: "active" | "away"; at: number } | null = null;
  private readonly seenItems = new Set<string>();

  constructor(private readonly options: { now?: () => number; staleAfterMs?: number } = {}) {}

  report(input: OperatorDesktopPresenceReport): OperatorDesktopPresenceState {
    this.reported = { state: input.state, at: this.now() };
    for (const id of input.seen ?? []) this.markSeen(id);
    return this.state();
  }

  state(): OperatorDesktopPresenceState {
    if (!this.reported) return "unknown";
    const staleAfterMs = this.options.staleAfterMs ?? OPERATOR_DESKTOP_PRESENCE_STALE_MS;
    return this.now() - this.reported.at > staleAfterMs ? "unknown" : this.reported.state;
  }

  seen(itemId: string): boolean {
    return this.seenItems.has(itemId);
  }

  /** The item settled: nothing needs to remember that it was seen. */
  forget(itemId: string): void {
    this.seenItems.delete(itemId);
  }

  private markSeen(itemId: string): void {
    this.seenItems.delete(itemId);
    this.seenItems.add(itemId);
    while (this.seenItems.size > SEEN_ITEMS_MAX) {
      const oldest = this.seenItems.values().next().value;
      if (oldest === undefined) break;
      this.seenItems.delete(oldest);
    }
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}

/** Validates a desktop presence report from the wire. Throws with a short reason. */
export function parseOperatorDesktopPresenceReport(input: unknown): OperatorDesktopPresenceReport {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected an object");
  const { state, seen, ...rest } = input as Record<string, unknown>;
  if (Object.keys(rest).length) throw new Error(`Unknown field: ${Object.keys(rest)[0]}`);
  if (state !== "active" && state !== "away") throw new Error("state must be active or away");
  if (seen === undefined) return { state };
  if (!Array.isArray(seen) || seen.length > SEEN_PER_REPORT_MAX
    || !seen.every((id) => typeof id === "string" && id.length > 0 && id.length <= SEEN_ITEM_ID_MAX)) {
    throw new Error(`seen must be at most ${SEEN_PER_REPORT_MAX} request ids`);
  }
  return { state, seen: [...new Set(seen as string[])] };
}
