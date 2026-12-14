import type { SpineClient } from "./client.js";
import { CursorExpiredError, SpineTransportError, StoreEpochMismatchError } from "./transport.js";
import type { SpineChangeEvent, SpineCollection, SpineListParams, SpineMeta, SpineStreamReconnectInfo } from "./types.js";

export interface VersionedEntry<T = unknown> {
  collection: SpineCollection; id: string; rev: number; seq: number; deleted: boolean; record?: T;
}
export interface MonotonicMergeResult<T = unknown> { entry: VersionedEntry<T>; changed: boolean; }

/** Pure monotonic `newest()` reducer over `(seq, rev, deleted, hydrated)` for one `(collection, id)` slot. */
export function newest<T = unknown>(current: VersionedEntry<T> | undefined, incoming: VersionedEntry<T>): MonotonicMergeResult<T> {
  if (!current) return { entry: incoming, changed: true };
  if (incoming.seq !== current.seq) return incoming.seq > current.seq ? { entry: incoming, changed: true } : { entry: current, changed: false };
  if (incoming.rev !== current.rev) return incoming.rev > current.rev ? { entry: incoming, changed: true } : { entry: current, changed: false };
  if (incoming.deleted && !current.deleted) return { entry: incoming, changed: true };
  if (!current.deleted && current.record === undefined && incoming.record !== undefined) return { entry: incoming, changed: true };
  return { entry: current, changed: false };
}

const slotKey = (collection: string, id: string): string => `${collection}\0${id}`;

export class MonotonicRecordStore {
  private readonly slots = new Map<string, VersionedEntry>();
  apply<T = unknown>(incoming: VersionedEntry<T>): MonotonicMergeResult<T> {
    const key = slotKey(incoming.collection, incoming.id);
    const result = newest(this.slots.get(key) as VersionedEntry<T> | undefined, incoming);
    if (result.changed) this.slots.set(key, result.entry);
    return result;
  }
  getEntry<T = unknown>(collection: SpineCollection, id: string): VersionedEntry<T> | undefined {
    return this.slots.get(slotKey(collection, id)) as VersionedEntry<T> | undefined;
  }
  get<T = unknown>(collection: SpineCollection, id: string): T | undefined {
    const entry = this.getEntry<T>(collection, id);
    return entry && !entry.deleted ? entry.record : undefined;
  }
  list<T = unknown>(collection: SpineCollection): T[] {
    const out: T[] = [];
    for (const e of this.slots.values()) if (e.collection === collection && !e.deleted && e.record !== undefined) out.push(e.record as T);
    return out;
  }
  entries(collection?: SpineCollection): VersionedEntry[] {
    return Array.from(this.slots.values()).filter((e) => !collection || e.collection === collection);
  }
  replaceAll(next: MonotonicRecordStore): void {
    this.slots.clear();
    for (const [k, e] of next.slots.entries()) this.slots.set(k, e);
  }
  clear(): void { this.slots.clear(); }
  get size(): number {
    let live = 0;
    for (const e of this.slots.values()) if (!e.deleted) live += 1;
    return live;
  }
}

export interface MountedPageData<T = unknown> { items: T[]; meta: SpineMeta; }
export interface MountedCollectionSpec<T = unknown> {
  collection: SpineCollection; params?: SpineListParams;
  load?: (client: SpineClient, signal: AbortSignal) => Promise<MountedPageData<T>>;
  getId?: (item: T) => string; getRev?: (item: T) => number | undefined; getSeq?: (item: T) => number | undefined;
}
export type SyncResyncReason = "cursor_expired" | "store_epoch_mismatch";
export interface SyncResyncEvent {
  reason: SyncResyncReason; error: CursorExpiredError | StoreEpochMismatchError; previousSeq: number | null; previousStore: string | null;
}
export interface SyncBaselineInfo { seq: number; storeEpoch: string; resync: boolean; }
export interface SpineSyncOptions {
  client: SpineClient; mounted: MountedCollectionSpec[]; store?: MonotonicRecordStore;
  initialRetryMs?: number; maxRetryMs?: number; jitterRatio?: number;
  onSynced?: (info: SyncBaselineInfo) => void;
  onChange?: (event: SpineChangeEvent, applied: boolean) => void;
  onResync?: (event: SyncResyncEvent) => void;
  onReconnect?: (info: SpineStreamReconnectInfo) => void;
  onError?: (error: Error) => void;
}

const defaultId = (item: unknown): string => {
  if (item && typeof item === "object" && "id" in item) return String((item as { id: unknown }).id);
  throw new SpineTransportError("Mounted spine record is missing an `id` field");
};

const defaultNum = (item: unknown, field: "rev" | "seq"): number | undefined => {
  const val = item && typeof item === "object" ? (item as Record<string, unknown>)[field] : undefined;
  return typeof val === "number" && Number.isSafeInteger(val) && val >= 0 ? val : undefined;
};

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new SpineTransportError("SpineSyncEngine stopped", { aborted: true }));
    const onAbort = () => { clearTimeout(timer); reject(new SpineTransportError("SpineSyncEngine stopped", { aborted: true })); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class SpineSyncEngine {
  readonly client: SpineClient;
  readonly store: MonotonicRecordStore;
  private readonly opts: SpineSyncOptions;
  private seqValue: number | null = null;
  private storeEpochValue: string | null = null;
  private controller: AbortController | null = null;
  private startPromise: Promise<SyncBaselineInfo> | null = null;
  private loopPromise: Promise<void> | null = null;
  private runGeneration = 0;
  private waiters: Array<{ targetSeq: number; resolve: () => void; reject: (err: Error) => void }> = [];

  constructor(options: SpineSyncOptions) {
    this.client = options.client;
    this.store = options.store ?? new MonotonicRecordStore();
    this.opts = options;
  }

  get seq(): number | null { return this.seqValue; }
  get storeEpoch(): string | null { return this.storeEpochValue; }
  get running(): boolean { return this.controller !== null && !this.controller.signal.aborted; }

  /** Step 1 (page mounted views), then background Step 2–3 (SSE tail + monotonic reducer). Idempotent while active. */
  start(signal?: AbortSignal): Promise<SyncBaselineInfo> {
    if (this.startPromise) return this.startPromise;
    const gen = ++this.runGeneration;
    const controller = new AbortController();
    this.controller = controller;
    const onAbort = () => controller.abort(signal?.reason);
    if (signal) signal.aborted ? controller.abort(signal.reason) : signal.addEventListener("abort", onAbort, { once: true });

    const bootstrapPromise = this.bootstrap(controller.signal, false, gen).catch((err) => {
      if (this.runGeneration === gen) this.startPromise = null;
      throw err;
    });
    this.startPromise = bootstrapPromise;
    this.loopPromise = bootstrapPromise
      .then(() => this.tailLoop(controller.signal, gen), () => {})
      .finally(() => {
        signal?.removeEventListener("abort", onAbort);
        if (this.runGeneration === gen) {
          this.controller = null;
          this.startPromise = null;
          this.loopPromise = null;
        }
        for (const w of this.waiters.splice(0)) w.reject(new SpineTransportError("SpineSyncEngine stopped", { aborted: true }));
      });
    return bootstrapPromise;
  }

  async stop(): Promise<void> {
    this.runGeneration += 1;
    this.controller?.abort();
    const pending = this.loopPromise;
    this.controller = null;
    this.startPromise = null;
    this.loopPromise = null;
    await pending?.catch(() => {});
  }

  waitForSeq(targetSeq: number, timeoutMs = 5_000): Promise<void> {
    if (this.seqValue !== null && this.seqValue >= targetSeq) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(new SpineTransportError(`Timed out waiting for spine seq >= ${targetSeq} (current: ${this.seqValue})`, { timedOut: true, retryable: true }));
      }, timeoutMs);
      const waiter = { targetSeq, resolve: () => { clearTimeout(timer); resolve(); }, reject: (err: Error) => { clearTimeout(timer); reject(err); } };
      this.waiters.push(waiter);
    });
  }

  private notifyWaiters(): void {
    if (this.seqValue === null || this.waiters.length === 0) return;
    this.waiters = this.waiters.filter((w) => (this.seqValue! >= w.targetSeq ? (w.resolve(), false) : true));
  }

  private async bootstrap(signal: AbortSignal, resync: boolean, gen: number): Promise<SyncBaselineInfo> {
    let needPreHead = this.opts.mounted.length === 0;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (signal.aborted || gen !== this.runGeneration) throw new SpineTransportError("SpineSyncEngine stopped", { aborted: true });
      const staged = new MonotonicRecordStore();
      let baselineSeq: number | null = null, baselineStore: string | null = null, storeChanged = false, missingMeta = false;

      if (needPreHead) {
        const { head, meta } = await this.client.head({ signal });
        baselineSeq = meta.seq ?? head.seq;
        baselineStore = meta.store ?? (head.storeEpoch || null);
        if (!baselineStore) throw new StoreEpochMismatchError("Spine head response is missing storeEpoch");
      }

      for (const [idx, spec] of this.opts.mounted.entries()) {
        const page = spec.load ? await spec.load(this.client, signal) : await this.client.list(spec.collection, spec.params, { signal });
        if (page.meta.store) {
          if (baselineStore === null) baselineStore = page.meta.store;
          else if (page.meta.store !== baselineStore) { storeChanged = true; break; }
        } else if (!needPreHead) {
          missingMeta = true;
        }
        if (!needPreHead && idx === 0) {
          if (page.meta.seq !== null) baselineSeq = page.meta.seq;
          else missingMeta = true;
        }
        const fallbackSeq = page.meta.seq ?? baselineSeq ?? 0;
        const getId = spec.getId ?? defaultId;
        for (const item of page.items) {
          const itemSeq = spec.getSeq?.(item) ?? defaultNum(item, "seq") ?? fallbackSeq;
          staged.apply({
            collection: spec.collection, id: getId(item),
            rev: spec.getRev?.(item) ?? defaultNum(item, "rev") ?? itemSeq,
            seq: itemSeq, deleted: false, record: item,
          });
        }
      }

      if (storeChanged) continue;
      if (missingMeta) { needPreHead = true; continue; }
      if (needPreHead && this.opts.mounted.length > 0) {
        const post = await this.client.head({ signal });
        const postStore = post.meta.store ?? (post.head.storeEpoch || null);
        if (postStore && baselineStore && postStore !== baselineStore) continue;
      }
      if (baselineSeq === null || !baselineStore) { needPreHead = true; continue; }
      if (signal.aborted || gen !== this.runGeneration) throw new SpineTransportError("SpineSyncEngine stopped", { aborted: true });

      const epochChanged = this.storeEpochValue !== null && this.storeEpochValue !== baselineStore;
      if (resync || epochChanged) this.store.replaceAll(staged);
      else for (const entry of staged.entries()) this.store.apply(entry);
      this.seqValue = baselineSeq;
      this.storeEpochValue = baselineStore;
      const info: SyncBaselineInfo = { seq: baselineSeq, storeEpoch: baselineStore, resync: resync || epochChanged };
      this.opts.onSynced?.(info);
      this.notifyWaiters();
      return info;
    }
    throw new StoreEpochMismatchError("Store epoch changed or metadata remained incomplete during baseline paging");
  }

  private async tailLoop(signal: AbortSignal, gen: number): Promise<void> {
    const initialRetryMs = this.opts.initialRetryMs ?? 100;
    const maxRetryMs = this.opts.maxRetryMs ?? 5_000;
    const jitterRatio = Math.min(1, Math.max(0, this.opts.jitterRatio ?? 0.2));

    while (!signal.aborted && gen === this.runGeneration) {
      try {
        const stream = this.client.streamChanges({
          after: this.seqValue ?? 0, storeEpoch: this.storeEpochValue ?? undefined, signal, reconnect: true,
          initialRetryMs, maxRetryMs, jitterRatio, onReconnect: this.opts.onReconnect,
        });
        for await (const event of stream) {
          if (signal.aborted || gen !== this.runGeneration) return;
          const applied = await this.applyChangeEvent(event, signal);
          if (signal.aborted || gen !== this.runGeneration) return;
          if (this.seqValue === null || event.seq > this.seqValue) this.seqValue = event.seq;
          this.opts.onChange?.(event, applied);
          this.notifyWaiters();
        }
        return;
      } catch (error) {
        if (signal.aborted || gen !== this.runGeneration || (error instanceof SpineTransportError && error.aborted)) return;
        if (error instanceof CursorExpiredError || error instanceof StoreEpochMismatchError) {
          const reason: SyncResyncReason = error instanceof CursorExpiredError ? "cursor_expired" : "store_epoch_mismatch";
          this.opts.onResync?.({ reason, error, previousSeq: this.seqValue, previousStore: this.storeEpochValue });
          let resyncAttempt = 0;
          while (!signal.aborted && gen === this.runGeneration) {
            try {
              await this.bootstrap(signal, true, gen);
              break;
            } catch (resyncErr) {
              if (signal.aborted || gen !== this.runGeneration || (resyncErr instanceof SpineTransportError && resyncErr.aborted)) return;
              const err = resyncErr instanceof Error ? resyncErr : new Error(String(resyncErr));
              this.opts.onError?.(err);
              if (!(resyncErr instanceof SpineTransportError && resyncErr.retryable)) return;
              resyncAttempt += 1;
              const base = Math.min(maxRetryMs, initialRetryMs * 2 ** (resyncAttempt - 1));
              const delayMs = Math.round(base + base * jitterRatio * Math.random());
              this.opts.onReconnect?.({ attempt: resyncAttempt, delayMs, after: this.seqValue ?? 0, storeEpoch: this.storeEpochValue ?? undefined, error: err });
              try { await sleepAbortable(delayMs, signal); } catch { return; }
            }
          }
          continue;
        }
        this.opts.onError?.(error instanceof Error ? error : new Error(String(error)));
        return;
      }
    }
  }

  private async applyChangeEvent(event: SpineChangeEvent, signal: AbortSignal): Promise<boolean> {
    if (event.op === "delete") {
      return this.store.apply({ collection: event.collection, id: event.id, rev: event.rev, seq: event.seq, deleted: true }).changed;
    }
    if (!event.refOnly && event.op !== "invalidate" && event.record !== undefined) {
      return this.store.apply({ collection: event.collection, id: event.id, rev: event.rev, seq: event.seq, deleted: false, record: event.record }).changed;
    }
    try {
      const { record, meta } = await this.client.get(event.collection, event.id, { signal });
      if (this.storeEpochValue && meta.store && meta.store !== this.storeEpochValue) {
        throw new StoreEpochMismatchError(`Store epoch changed during refOnly hydration: expected ${this.storeEpochValue}, got ${meta.store}`, {
          expectedStore: this.storeEpochValue, actualStore: meta.store, after: event.seq, headSeq: meta.seq ?? undefined, meta,
        });
      }
      const spec = this.opts.mounted.find((m) => m.collection === event.collection);
      const recSeq = spec?.getSeq?.(record) ?? defaultNum(record, "seq");
      const recRev = spec?.getRev?.(record) ?? defaultNum(record, "rev");
      // Refuse stale hydrations rather than fabricating a newer version with Math.max.
      if (recSeq !== undefined && recSeq < event.seq) return false;
      if (recSeq === undefined && recRev !== undefined && recRev < event.rev) return false;
      if (recSeq === undefined && recRev === undefined && meta.seq !== null && meta.seq < event.seq) return false;
      return this.store.apply({
        collection: event.collection, id: event.id,
        rev: recRev ?? event.rev, seq: recSeq ?? event.seq, deleted: false, record,
      }).changed;
    } catch (error) {
      if (error instanceof SpineTransportError && error.status === 404) return false;
      throw error;
    }
  }
}

export const createSyncEngine = (options: SpineSyncOptions): SpineSyncEngine => new SpineSyncEngine(options);
