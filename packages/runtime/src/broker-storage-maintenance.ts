import { setTimeout as pause } from "node:timers/promises";

/**
 * Gives the event loop a turn between maintenance slices. While `busy` says
 * live commands wait for durable acceptance, it defers (bounded by
 * `maxBusyDeferMs` per slice) so maintenance never competes with them.
 */
export type BrokerStorageMaintenanceSlice = () => Promise<void>;

export type BrokerStorageMaintenanceOptions = {
  page: (signal: AbortSignal) => Promise<number>;
  compact: (signal: AbortSignal, slice: BrokerStorageMaintenanceSlice) => Promise<void>;
  onError?: (error: unknown) => void;
  /** True while live traffic should go first, such as pending commands. */
  busy?: () => boolean;
  idleIntervalMs?: number;
  catchUpDelayMs?: number;
  retryDelayMs?: number;
  pageYieldMs?: number;
  maxPagesPerTurn?: number;
  maxTurnMs?: number;
  /** Poll interval while `busy` holds a slice back. */
  busyPollMs?: number;
  /** Longest a single slice waits on `busy` before it goes ahead anyway. */
  maxBusyDeferMs?: number;
};

/** A single bounded maintenance turn, with a scalar wakeup instead of an
 * interval-created promise backlog. Accepted commands get a timer turn between
 * pages and between compaction slices, and shutdown cancels future pages
 * without waiting for a storage drain. */
export class BrokerStorageMaintenance {
  private enabled = false;
  private running = false;
  private requested = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private controller = new AbortController();
  private phase: "stopped" | "idle" | "relocating" | "compacting" | "error" = "stopped";
  private lastError: string | null = null;
  private lastStartedAt: number | null = null;
  private lastCompletedAt: number | null = null;
  private pages = 0;
  private relocated = 0;
  private slices = 0;
  private deferredMs = 0;

  constructor(private readonly options: BrokerStorageMaintenanceOptions) {}
  status() { return { phase: this.phase, running: this.running, requested: this.requested,
    lastStartedAt: this.lastStartedAt, lastCompletedAt: this.lastCompletedAt,
    pages: this.pages, relocated: this.relocated, slices: this.slices, deferredMs: this.deferredMs,
    lastError: this.lastError }; }

  start(): void {
    if (this.enabled) return;
    this.enabled = true; this.controller = new AbortController(); this.phase = "idle"; this.request();
  }
  request(): void {
    if (!this.enabled) return;
    this.requested = true;
    if (!this.running) this.schedule(0);
  }
  stop(): void {
    this.enabled = false; this.requested = false; this.phase = "stopped";
    if (this.timer) clearTimeout(this.timer);
    this.timer = null; this.controller.abort();
  }
  private schedule(delay: number): void {
    if (!this.enabled) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => { this.timer = null; void this.turn(); }, delay);
    this.timer.unref();
  }
  /** One event-loop turn (timers and I/O run), then wait out live traffic.
   * A 1 ms timer, not setImmediate or a 0 ms timer: in Bun, chains of either
   * can run back to back while timers that are already due keep waiting. */
  private async slice(signal: AbortSignal): Promise<void> {
    signal.throwIfAborted();
    await pause(1, undefined, { signal });
    signal.throwIfAborted();
    const busy = this.options.busy;
    if (busy) {
      const startedAt = Date.now();
      const limit = this.options.maxBusyDeferMs ?? 2_000;
      while (busy() && Date.now() - startedAt < limit) {
        await pause(this.options.busyPollMs ?? 25, undefined, { signal });
      }
      this.deferredMs += Date.now() - startedAt;
    }
    this.slices++;
  }
  private async turn(): Promise<void> {
    if (!this.enabled || this.running) return;
    this.running = true; this.requested = false; this.lastStartedAt = Date.now();
    const signal = this.controller.signal;
    let progress = false, failed = false;
    try {
      for (let index = 0; index < (this.options.maxPagesPerTurn ?? 4); index++) {
        signal.throwIfAborted(); this.phase = "relocating";
        const count = await this.options.page(signal);
        signal.throwIfAborted(); this.pages++; this.relocated += count;
        if (count <= 0) break;
        progress = true;
        if (Date.now() - this.lastStartedAt >= (this.options.maxTurnMs ?? 250)) break;
        await pause(this.options.pageYieldMs ?? 25, undefined, { signal });
      }
      signal.throwIfAborted(); this.phase = "compacting";
      await this.slice(signal);
      await this.options.compact(signal, () => this.slice(signal));
      signal.throwIfAborted(); this.lastError = null; this.phase = "idle";
    } catch (error) {
      if (!signal.aborted) {
        failed = true; this.lastError = error instanceof Error ? error.message : String(error);
        this.phase = "error"; this.options.onError?.(error);
      }
    } finally {
      this.running = false; this.lastCompletedAt = Date.now();
      if (this.enabled) this.schedule(failed ? (this.options.retryDelayMs ?? 5000)
        : this.requested || progress ? (this.options.catchUpDelayMs ?? 250) : (this.options.idleIntervalMs ?? 60_000));
    }
  }
}

/**
 * Runs a bounded synchronous storage step in small chunks with a slice
 * between chunks, so no single call holds the main thread or the SQLite write
 * lock for long. `step(limit)` returns how much it did; a short step ends the
 * loop. Returns the total done, at most `total`.
 */
export async function runStorageSlices(input: {
  total: number;
  chunk: number;
  step: (limit: number) => number;
  slice: BrokerStorageMaintenanceSlice;
}): Promise<number> {
  const total = Math.max(0, Math.floor(input.total));
  const chunk = Math.max(1, Math.floor(input.chunk));
  let done = 0;
  while (done < total) {
    const limit = Math.min(chunk, total - done);
    const count = Math.max(0, input.step(limit));
    done += count;
    if (count < limit) break;
    if (done < total) await input.slice();
  }
  return done;
}

export type StorageRetentionStepResult = { examined: number; deleted: number };
export type StorageRetentionRun = StorageRetentionStepResult & {
  /** Synchronous steps run; a slice separates each from the next. */
  steps: number;
  /** Longest single synchronous step, in milliseconds. */
  slowestStepMs: number;
  /** Row limit of the last step, after any halving. */
  finalChunk: number;
};

/**
 * The row limit one retention target opens its next run with. Pages go cold
 * between maintenance turns, so the first step of a run costs the most per
 * row and nothing in that run has measured it yet. Each run therefore opens
 * small and grows while steps stay cheap; an opening step over budget makes
 * the next run open smaller still. Keep one per target for the process
 * lifetime.
 */
export class StorageChunkPace {
  private opening: number;
  private readonly smallest: number;
  private readonly largest: number;

  constructor(options: { opening?: number; smallest?: number } = {}) {
    this.largest = Math.max(1, Math.floor(options.opening ?? 10));
    this.smallest = Math.min(this.largest, Math.max(1, Math.floor(options.smallest ?? 2)));
    this.opening = this.largest;
  }

  get openingChunk(): number { return this.opening; }

  /** Reports the opening step of a run; later steps do not move the opening. */
  opened(elapsedMs: number, budgetMs: number): void {
    this.opening = elapsedMs > budgetMs
      ? Math.max(this.smallest, Math.floor(this.opening / 2))
      : Math.min(this.largest, this.opening * 2);
  }
}

/**
 * Like `runStorageSlices`, for retention steps that report rows examined and
 * rows deleted. `total` caps rows examined. A step slower than `budgetMs`
 * halves the next step's row limit, down to `minChunk`, so a table with
 * heavy rows or indexes still yields to the event loop often. With `pace`, the
 * run opens at the pace's limit and doubles toward `chunk` while steps take
 * less than half the budget. `maxRunMs` ends the run once its steps have held
 * the thread that long in total; the next maintenance turn continues.
 */
export async function runBudgetedStorageSlices(input: {
  total: number;
  chunk: number;
  minChunk?: number;
  budgetMs: number;
  pace?: StorageChunkPace;
  maxRunMs?: number;
  step: (limit: number) => StorageRetentionStepResult;
  slice: BrokerStorageMaintenanceSlice;
  now?: () => number;
}): Promise<StorageRetentionRun> {
  const total = Math.max(0, Math.floor(input.total));
  const maxChunk = Math.max(1, Math.floor(input.chunk));
  const { pace } = input;
  const minChunk = Math.max(1, Math.floor(input.minChunk ?? (pace ? 1 : 25)));
  let chunk = Math.max(minChunk, pace ? Math.min(maxChunk, pace.openingChunk) : maxChunk);
  const now = input.now ?? (() => performance.now());
  const run: StorageRetentionRun = { examined: 0, deleted: 0, steps: 0, slowestStepMs: 0, finalChunk: chunk };
  let heldMs = 0;
  while (run.examined < total) {
    const limit = Math.min(chunk, total - run.examined);
    const startedAt = now();
    const result = input.step(limit);
    const elapsed = now() - startedAt;
    heldMs += elapsed;
    run.steps += 1;
    run.slowestStepMs = Math.max(run.slowestStepMs, elapsed);
    const examined = Math.max(0, result.examined);
    run.examined += examined;
    run.deleted += Math.max(0, result.deleted);
    if (run.steps === 1 && examined > 0) pace?.opened(elapsed, input.budgetMs);
    if (elapsed > input.budgetMs) chunk = Math.max(minChunk, Math.floor(chunk / 2));
    else if (pace && elapsed * 2 < input.budgetMs) chunk = Math.min(maxChunk, chunk * 2);
    run.finalChunk = chunk;
    if (examined < limit) break;
    if (heldMs >= (input.maxRunMs ?? Infinity)) break;
    if (run.examined < total) await input.slice();
  }
  return run;
}

export type StorageRetentionTargetStatus = {
  /** Rows deleted since the runtime started. */
  deleted: number;
  examined: number;
  lastDeleted: number;
  lastExamined: number;
  lastRunAt: number | null;
  slowestStepMs: number;
};

export type StorageDatabaseStatus = {
  bytes: number;
  freelistBytes: number;
  measuredAt: number;
};

/**
 * What retention removed, per table, and how large each database file is.
 * Health and diagnostics read it, so growth and stalled pruning show up
 * without a table scan.
 */
export class StorageRetentionTelemetry {
  private readonly targets = new Map<string, StorageRetentionTargetStatus>();
  private readonly databases = new Map<string, StorageDatabaseStatus>();

  constructor(private readonly clock: () => number = Date.now) {}

  record(target: string, run: StorageRetentionStepResult & { slowestStepMs?: number }): void {
    const current = this.targets.get(target) ?? {
      deleted: 0, examined: 0, lastDeleted: 0, lastExamined: 0, lastRunAt: null, slowestStepMs: 0,
    };
    current.deleted += run.deleted;
    current.examined += run.examined;
    current.lastDeleted = run.deleted;
    current.lastExamined = run.examined;
    current.lastRunAt = this.clock();
    current.slowestStepMs = Math.max(current.slowestStepMs, Math.round((run.slowestStepMs ?? 0) * 10) / 10);
    this.targets.set(target, current);
  }

  recordDatabase(name: string, stats: { pageSize: number; pageCount: number; freelistCount: number }): void {
    this.databases.set(name, {
      bytes: stats.pageSize * stats.pageCount,
      freelistBytes: stats.pageSize * stats.freelistCount,
      measuredAt: this.clock(),
    });
  }

  status(): { targets: Record<string, StorageRetentionTargetStatus>; databases: Record<string, StorageDatabaseStatus> } {
    return {
      targets: Object.fromEntries([...this.targets].map(([name, value]) => [name, { ...value }])),
      databases: Object.fromEntries([...this.databases].map(([name, value]) => [name, { ...value }])),
    };
  }
}
