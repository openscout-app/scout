/**
 * One producer per inventory. Observing it never waits for a system probe.
 * A reader can join the current pass for its result. An explicit scan also
 * invalidates underlying probe caches, so it must follow a passive pass.
 */
export class InventoryProjection<T> {
  private value: T | null = null;
  private freshUntil = 0;
  private retryAt = 0;
  private pending: Promise<T> | null = null;
  private forced: Promise<T> | null = null;

  constructor(
    private readonly load: (refresh: boolean) => Promise<T>,
    private readonly ttlMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  invalidate(): void {
    this.value = null;
    this.freshUntil = 0;
    this.retryAt = 0;
  }

  observe(seed?: () => T) {
    if (this.value === null && seed) this.value = seed();
    const now = this.now();
    const stale = this.value === null || now >= this.freshUntil;
    if (stale && now >= this.retryAt && !this.pending) {
      // A failed background check keeps the previous observation and its
      // original timestamp. Only callers waiting for the pass see the error.
      void this.start(false).catch(() => {});
    }
    return { value: this.value, stale, refreshing: this.pending !== null };
  }

  async settled(): Promise<T> {
    if (this.pending) return this.pending;
    if (this.value !== null && this.now() < this.freshUntil) return this.value;
    if (this.now() < this.retryAt) throw new Error("inventory unavailable");
    return this.start(false);
  }

  refresh(): Promise<T> {
    if (this.forced) return this.forced;
    return this.start(true);
  }

  private start(force: boolean): Promise<T> {
    const previous = this.pending;
    const pass = (async () => {
      // Let the foreground response go first, including on a cold start.
      if (previous) await previous.catch(() => {});
      else await new Promise<void>((resolve) => setImmediate(resolve));
      try {
        const value = await this.load(force);
        this.value = value;
        this.freshUntil = this.now() + this.ttlMs;
        this.retryAt = 0;
        return value;
      } catch (error) {
        this.freshUntil = 0;
        // Use the ordinary sampling cadence even when the probe is down.
        this.retryAt = this.now() + this.ttlMs;
        throw error;
      }
    })().finally(() => {
      if (this.pending === pass) this.pending = null;
      if (this.forced === pass) this.forced = null;
    });
    this.pending = pass;
    if (force) this.forced = pass;
    return pass;
  }
}
