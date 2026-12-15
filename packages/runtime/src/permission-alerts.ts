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

export type PermissionAlertState = "closed" | "held" | "urgent" | { version: string };
const GRACE_MS = 8_000;
const PRESENCE_MS = 45_000;
const LIMIT = 512;

function after(ms: number, fire: () => void) {
  const timer = setTimeout(fire, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
}

/** Delay routine alerts only while a local review surface is in the foreground.
 * A missed heartbeat reverts to immediate delivery. Never retain command text
 * once the delay is over. Duplicate signals cannot move the deadline. */
export class PermissionAlerts {
  private activeUntil = 0;
  private readonly waiting = new Map<string, { cancel: () => void; escalate: () => void }>();
  private readonly handled = new Set<string>();

  constructor(
    private readonly read: (id: string) => PermissionAlertState,
    private readonly now: () => number,
    private readonly schedule = after,
  ) {}

  report({ active, seen }: PermissionDesktopReport): void {
    this.activeUntil = active ? this.now() + PRESENCE_MS : 0;
    if (!active) {
      for (const entry of [...this.waiting.values()]) entry.escalate();
    } else if (seen && this.waiting.has(seen.requestId)) {
      const live = this.read(seen.requestId);
      if (typeof live === "object" && live.version === seen.version) this.finish(seen.requestId);
    }
  }

  finish(id: string): void {
    this.waiting.get(id)?.cancel();
    this.waiting.delete(id);
    this.handled.add(id);
    if (this.handled.size > LIMIT) this.handled.delete(this.handled.values().next().value!);
  }

  queue(id: string, send: () => Promise<void>): void {
    if (this.handled.has(id)) return;
    const state = this.read(id);
    if (state === "closed" || state === "held") return this.finish(id);
    const existing = this.waiting.get(id);
    if (existing) {
      if (state === "urgent") existing.escalate();
      return;
    }
    const escalate = () => {
      if (this.handled.has(id)) return;
      const current = this.read(id);
      this.finish(id);
      if (current === "closed" || current === "held") return;
      // An explicit requeue after a failed delivery is safe. No retry loop.
      void send().catch(() => this.handled.delete(id));
    };
    const delay = Math.min(GRACE_MS, this.activeUntil - this.now());
    if (state === "urgent" || delay <= 0 || this.waiting.size >= LIMIT) return escalate();
    this.waiting.set(id, { escalate, cancel: this.schedule(delay, escalate) });
  }
}
