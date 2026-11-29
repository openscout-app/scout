import type {
  DeclaredObserverEntry,
  LoadedObserverConfig,
  ObserverAdapter,
  ObserverConfigProblem,
  ObserverStatus,
  ObserverSupervisorSnapshot,
} from "./types.js";

export interface ObserverSupervisorOptions {
  /** Reads the latest desired declarative observer config (typically mtime-cached). */
  readConfig(): LoadedObserverConfig;
  /** Polling interval for declarative config changes (ms). Default: 5000. Set 0 to disable periodic ticks. */
  reconcileIntervalMs?: number;
  now?: () => number;
  warn?(message: string, error?: unknown): void;
}

interface ManagedObserver {
  readonly id: string;
  readonly kind: string;
  fingerprint: string;
  source: string;
  label?: string;
  status: ObserverStatus;
}

/**
 * Generic declarative observer supervisor.
 *
 * Reconciles desired `observers` from host configuration against registered
 * `ObserverAdapter` implementations (`hosted-board`, `vercel-board`, and
 * future adapters such as `slack` or `linear`). One failing observer never
 * blocks startup or other observers.
 */
export class ObserverSupervisor {
  private readonly adapters = new Map<string, ObserverAdapter>();
  private readonly managed = new Map<string, ManagedObserver>();
  private readonly disabledStatuses = new Map<string, ObserverStatus>();
  private lastProblems: readonly ObserverConfigProblem[] = [];
  private lastReconciledAt: number | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private reconciling: Promise<ObserverSupervisorSnapshot> | null = null;
  private stopped = false;
  private readonly now: () => number;
  private readonly reconcileIntervalMs: number;

  constructor(private readonly options: ObserverSupervisorOptions) {
    this.now = options.now ?? Date.now;
    this.reconcileIntervalMs = Math.max(0, Math.floor(options.reconcileIntervalMs ?? 5_000));
  }

  /** Register an adapter for an observer `kind` (e.g. `"hosted-board"`, `"vercel-board"`). */
  register<T extends ObserverAdapter>(adapter: T): this {
    this.adapters.set(adapter.kind.toLowerCase(), adapter);
    return this;
  }

  /** Perform initial reconciliation and start watching for config changes. */
  async start(): Promise<ObserverSupervisorSnapshot> {
    this.stopped = false;
    const snapshot = await this.reconcileNow();
    if (!this.stopped && this.reconcileIntervalMs > 0 && !this.timer) {
      this.timer = setInterval(() => {
        void this.reconcileNow().catch(error => {
          this.options.warn?.("[observers] periodic reconciliation failed", error);
        });
      }, this.reconcileIntervalMs);
      this.timer.unref?.();
    }
    return snapshot;
  }

  /** Stop the periodic timer and cleanly stop every managed observer adapter. */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.reconciling) {
      await this.reconciling.catch(() => undefined);
    }
    for (const [id, entry] of [...this.managed.entries()]) {
      const adapter = this.adapters.get(entry.kind);
      if (adapter) {
        try {
          await adapter.stop(id);
        } catch (error) {
          this.options.warn?.(`[observers] failed stopping ${entry.kind}:${id}`, error);
        }
      }
      this.managed.delete(id);
    }
    this.disabledStatuses.clear();
  }

  /** Run one reconciliation pass, serialized so overlapping ticks never race. */
  async reconcileNow(): Promise<ObserverSupervisorSnapshot> {
    if (this.reconciling) return this.reconciling;
    const run = this.doReconcile().finally(() => {
      if (this.reconciling === run) this.reconciling = null;
    });
    this.reconciling = run;
    return run;
  }

  private async doReconcile(): Promise<ObserverSupervisorSnapshot> {
    const loaded = this.options.readConfig();
    this.lastProblems = loaded.problems;
    const desiredById = new Map<string, DeclaredObserverEntry>();
    for (const entry of loaded.entries) {
      desiredById.set(entry.spec.id, entry);
    }

    // 1. Stop observers that were removed, disabled, or changed kind.
    for (const [id, active] of [...this.managed.entries()]) {
      const next = desiredById.get(id);
      if (!next || next.spec.enabled === false || next.spec.kind.toLowerCase() !== active.kind) {
        const adapter = this.adapters.get(active.kind);
        if (adapter) {
          try {
            await adapter.stop(id);
          } catch (error) {
            this.options.warn?.(`[observers] failed stopping ${active.kind}:${id}`, error);
          }
        }
        this.managed.delete(id);
      }
    }

    // 2. Reconcile each declared observer.
    this.disabledStatuses.clear();
    for (const entry of loaded.entries) {
      const { spec, source, fingerprint } = entry;
      const kind = spec.kind.toLowerCase();
      if (spec.enabled === false) {
        this.disabledStatuses.set(spec.id, {
          id: spec.id,
          kind,
          ...(spec.label ? { label: spec.label } : {}),
          enabled: false,
          state: "paused",
          source,
          lastReconciledAt: this.now(),
          detail: "Disabled in declarative observer configuration.",
        });
        continue;
      }

      const adapter = this.adapters.get(kind);
      if (!adapter) {
        this.managed.set(spec.id, {
          id: spec.id,
          kind,
          fingerprint,
          source,
          ...(spec.label ? { label: spec.label } : {}),
          status: {
            id: spec.id,
            kind,
            ...(spec.label ? { label: spec.label } : {}),
            enabled: true,
            state: "unsupported",
            source,
            lastReconciledAt: this.now(),
            detail: `No observer adapter registered for kind "${kind}".`,
          },
        });
        continue;
      }

      const existing = this.managed.get(spec.id);
      const shouldRetry = existing && (existing.status.state === "error" || existing.status.state === "degraded");
      if (existing && existing.fingerprint === fingerprint && !shouldRetry) {
        continue;
      }

      try {
        const liveStatus = await adapter.reconcile(spec);
        this.managed.set(spec.id, {
          id: spec.id,
          kind,
          fingerprint,
          source,
          ...(spec.label ? { label: spec.label } : {}),
          status: {
            ...liveStatus,
            id: spec.id,
            kind,
            ...(spec.label ? { label: spec.label } : {}),
            enabled: true,
            source,
            lastReconciledAt: this.now(),
          },
        });
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const fix = typeof (error as { fix?: unknown })?.fix === "string"
          ? (error as { fix: string }).fix
          : undefined;
        this.options.warn?.(`[observers] failed reconciling ${kind}:${spec.id}: ${detail}`);
        this.managed.set(spec.id, {
          id: spec.id,
          kind,
          fingerprint,
          source,
          ...(spec.label ? { label: spec.label } : {}),
          status: {
            id: spec.id,
            kind,
            ...(spec.label ? { label: spec.label } : {}),
            enabled: true,
            state: "error",
            source,
            lastReconciledAt: this.now(),
            detail,
            ...(fix ? { fix } : {}),
          },
        });
      }
    }

    this.lastReconciledAt = this.now();
    return this.status();
  }

  /** Return live status for all declared observers (querying adapters for fresh state). */
  async status(): Promise<ObserverSupervisorSnapshot> {
    const observers: ObserverStatus[] = [];

    for (const [id, entry] of this.managed.entries()) {
      const adapter = this.adapters.get(entry.kind);
      if (adapter && entry.status.state !== "error" && entry.status.state !== "unsupported") {
        try {
          const fresh = await adapter.status(id);
          if (fresh) {
            entry.status = {
              ...fresh,
              id,
              kind: entry.kind,
              ...(entry.label ? { label: entry.label } : {}),
              enabled: true,
              source: entry.source,
              lastReconciledAt: entry.status.lastReconciledAt,
            };
          }
        } catch (error) {
          this.options.warn?.(`[observers] failed reading status for ${entry.kind}:${id}`, error);
        }
      }
      observers.push(entry.status);
    }

    for (const paused of this.disabledStatuses.values()) {
      observers.push(paused);
    }

    observers.sort((a, b) => a.id.localeCompare(b.id));
    return {
      observers,
      problems: [...this.lastProblems],
      adapters: [...this.adapters.keys()].sort(),
      lastReconciledAt: this.lastReconciledAt,
    };
  }
}
