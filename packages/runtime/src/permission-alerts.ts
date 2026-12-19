/** Presentation only. No action on a prompt or on its approval countdown. */
export type PermissionDesktopReport =
  | { active: boolean; seen?: never }
  | { active: true; seen: { requestId: string; version: string } };

export function parsePermissionDesktopReport(value: unknown): PermissionDesktopReport | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { active, seen, ...rest } = value as Record<string, unknown>;
  if (typeof active !== "boolean" || Object.keys(rest).length) return null;
  if (seen === undefined) return { active };
  if (!active || !seen || typeof seen !== "object" || Array.isArray(seen)) return null;
  const { requestId, version, ...extra } = seen as Record<string, unknown>;
  if (Object.keys(extra).length || typeof requestId !== "string" || !requestId.trim() || requestId.length > 256
    || typeof version !== "string" || !version.trim() || version.length > 512) return null;
  return { active, seen: { requestId, version } };
}

export type PermissionAlertState = "automatic" | "closed" | "held" | "urgent" | { version: string };
const GRACE_MS = 8_000;
const PRESENCE_MS = 45_000;
const LIMIT = 512;

function after(ms: number, fire: () => void) {
  const timer = setTimeout(fire, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
}

/** Delay routine alerts only while a local review surface is in the foreground.
 * Stale activity reverts to immediate delivery. Never retain command text
 * once the delay is over. Duplicate signals cannot move the deadline. */
export class PermissionAlerts {
  private activeUntil = 0;
  private readonly waiting = new Map<string, { cancel: () => void; escalate: () => void }>();
  // A desktop review covers only that version. Delivery or closure covers the request.
  private readonly handled = new Map<string, string | null>();

  constructor(
    private readonly read: (id: string) => PermissionAlertState,
    private readonly now: () => number,
    private readonly schedule = after,
    private readonly skipped?: (id: string, reason: string) => void,
  ) {}

  report({ active, seen }: PermissionDesktopReport): void {
    this.activeUntil = active ? this.now() + PRESENCE_MS : 0;
    if (!active) {
      for (const entry of [...this.waiting.values()]) entry.escalate();
    } else if (seen && this.waiting.has(seen.requestId)) {
      const live = this.read(seen.requestId);
      if (typeof live === "object" && live.version === seen.version) this.finish(seen.requestId, "reviewed on desktop", seen.version);
    }
  }

  finish(id: string, reason?: "resolved" | "held" | "closed" | "reviewed on desktop", reviewedVersion: string | null = null): void {
    const pending = this.waiting.get(id);
    pending?.cancel();
    this.waiting.delete(id);
    this.handled.set(id, reviewedVersion);
    if (this.handled.size > LIMIT) this.handled.delete(this.handled.keys().next().value!);
    if (pending && reason) this.skipped?.(id, reason);
  }

  queue(id: string, send: () => Promise<boolean | void>): void {
    const reviewed = this.handled.get(id);
    if (reviewed === null) return;
    const state = this.read(id);
    if (reviewed !== undefined) {
      if (typeof state === "object" && state.version === reviewed) return;
      this.handled.delete(id);
    }
    if (state === "automatic") return;
    if (state === "closed" || state === "held") return this.finish(id, state);
    const existing = this.waiting.get(id);
    if (existing) {
      if (state !== "urgent") return;
      // Use the escalation's current payload, not the queued routine notice.
      existing.cancel();
      this.waiting.delete(id);
    }
    const escalate = () => {
      if (this.handled.has(id)) return;
      const current = this.read(id);
      if (current === "automatic") {
        this.waiting.get(id)?.cancel();
        this.waiting.delete(id);
        return;
      }
      if (current === "closed" || current === "held") return this.finish(id, current);
      this.finish(id);
      // Requeue only on an explicit new signal after a total failure.
      void send().then(
        ok => { if (ok === false) this.handled.delete(id); },
        () => this.handled.delete(id),
      );
    };
    const delay = Math.min(GRACE_MS, this.activeUntil - this.now());
    if (state === "urgent" || delay <= 0 || this.waiting.size >= LIMIT) return escalate();
    this.waiting.set(id, { escalate, cancel: this.schedule(delay, escalate) });
  }
}
