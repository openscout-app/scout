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

const COLLECTION_CANONICAL: Record<string, string> = {
  node: "nodes", nodes: "nodes",
  actor: "actors", actors: "actors",
  endpoint: "endpoints", endpoints: "endpoints",
  conversation: "conversations", conversations: "conversations",
  member: "members", members: "members",
  message: "messages", messages: "messages",
  invocation: "invocations", invocations: "invocations",
  flight: "flights", flights: "flights",
  delivery: "deliveries", deliveries: "deliveries",
  decision: "decisions", decisions: "decisions",
  grant: "grants", grants: "grants",
  show: "shows", shows: "shows",
  quota_observation: "quota_observations", quota_observations: "quota_observations",
};
const canonicalCollection = (collection: string): string => COLLECTION_CANONICAL[collection] ?? collection;
const slotKey = (collection: string, id: string): string => `${canonicalCollection(collection)}\0${id}`;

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
    const target = canonicalCollection(collection);
    const out: T[] = [];
    for (const e of this.slots.values()) if (canonicalCollection(e.collection) === target && !e.deleted && e.record !== undefined) out.push(e.record as T);
    return out;
  }
  entries(collection?: SpineCollection): VersionedEntry[] {
    const target = collection ? canonicalCollection(collection) : undefined;
    return Array.from(this.slots.values()).filter((e) => !target || canonicalCollection(e.collection) === target);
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

const isValidSeq = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
const trimStore = (v: string | null | undefined): string | null => {
  const s = v?.trim() ?? "";
  return s.length > 0 ? s : null;
};

const defaultNum = (item: unknown, field: "rev" | "seq"): number | undefined => {
  const val = item && typeof item === "object" ? (item as Record<string, unknown>)[field] : undefined;
  return isValidSeq(val) ? val : undefined;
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

interface SeqWaiter { gen: number | null; targetSeq: number; resolve: () => void; reject: (err: Error) => void; }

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
  private activeGen: number | null = null;
  private waiters: SeqWaiter[] = [];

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
    this.activeGen = gen;
    for (const w of this.waiters) if (w.gen === null) w.gen = gen;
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
          this.activeGen = null;
        }
        this.rejectWaitersForGen(gen);
      });
    return bootstrapPromise;
  }

  async stop(): Promise<void> {
    const stoppedGen = this.activeGen;
    this.runGeneration += 1;
    this.activeGen = null;
    this.controller?.abort();
    const pending = this.loopPromise;
    this.controller = null;
    this.startPromise = null;
    this.loopPromise = null;
    if (stoppedGen !== null) this.rejectWaitersForGen(stoppedGen);
    await pending?.catch(() => {});
  }

  waitForSeq(targetSeq: number, timeoutMs = 5_000): Promise<void> {
    if (this.seqValue !== null && this.seqValue >= targetSeq) return Promise.resolve();
    const gen = this.activeGen;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((w) => w !== waiter);
        reject(new SpineTransportError(`Timed out waiting for spine seq >= ${targetSeq} (current: ${this.seqValue})`, { timedOut: true, retryable: true }));
      }, timeoutMs);
      const waiter: SeqWaiter = {
        gen, targetSeq,
        resolve: () => { clearTimeout(timer); resolve(); },
        reject: (err: Error) => { clearTimeout(timer); reject(err); },
      };
      this.waiters.push(waiter);
    });
  }

  private rejectWaitersForGen(gen: number): void {
    const err = new SpineTransportError("SpineSyncEngine stopped", { aborted: true });
    this.waiters = this.waiters.filter((w) => (w.gen === gen ? (w.reject(err), false) : true));
  }

  private notifyWaiters(): void {
    if (this.seqValue === null || this.waiters.length === 0) return;
    this.waiters = this.waiters.filter((w) => (this.seqValue! >= w.targetSeq ? (w.resolve(), false) : true));
  }

  private async bootstrap(signal: AbortSignal, resync: boolean, gen: number): Promise<SyncBaselineInfo> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      if (signal.aborted || gen !== this.runGeneration) throw new SpineTransportError("SpineSyncEngine stopped", { aborted: true });
      const staged = new MonotonicRecordStore();
      let baselineSeq: number | null = null, baselineStore: string | null = null, provenanceFailed = false;

      if (this.opts.mounted.length === 0) {
        const { head, meta } = await this.client.head({ signal });
        baselineSeq = isValidSeq(meta.seq) ? meta.seq : isValidSeq(head.seq) ? head.seq : null;
        baselineStore = trimStore(meta.store) ?? trimStore(head.storeEpoch);
      } else {
        for (const [idx, spec] of this.opts.mounted.entries()) {
          const page = spec.load ? await spec.load(this.client, signal) : await this.client.list(spec.collection, spec.params, { signal });
          // Fail closed: every mounted page must carry valid trimmed Scout-Store and safe non-negative Scout-Seq.
          const pageStore = trimStore(page.meta.store);
          if (!pageStore || !isValidSeq(page.meta.seq)) { provenanceFailed = true; break; }
          if (baselineStore === null) baselineStore = pageStore;
          else if (pageStore !== baselineStore) { provenanceFailed = true; break; }
          if (idx === 0) baselineSeq = page.meta.seq;

          const getId = spec.getId ?? defaultId;
          for (const item of page.items) {
            const itemSeq = spec.getSeq?.(item) ?? defaultNum(item, "seq") ?? page.meta.seq;
            staged.apply({
              collection: spec.collection, id: getId(item),
              rev: spec.getRev?.(item) ?? defaultNum(item, "rev") ?? 0,
              seq: itemSeq, deleted: false, record: item,
            });
          }
        }
      }

      const validStore = trimStore(baselineStore);
      if (provenanceFailed || !validStore || !isValidSeq(baselineSeq)) continue;
      if (signal.aborted || gen !== this.runGeneration) throw new SpineTransportError("SpineSyncEngine stopped", { aborted: true });

      const epochChanged = this.storeEpochValue !== null && this.storeEpochValue !== validStore;
      this.store.replaceAll(staged);
      this.seqValue = baselineSeq;
      this.storeEpochValue = validStore;
      const info: SyncBaselineInfo = { seq: baselineSeq, storeEpoch: validStore, resync: resync || epochChanged };
      this.opts.onSynced?.(info);
      this.notifyWaiters();
      return info;
    }
    throw new StoreEpochMismatchError("Mounted spine pages failed Scout-Store / Scout-Seq provenance check");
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
          const applied = await this.applyChangeEvent(event, signal, gen);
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

  private async applyChangeEvent(event: SpineChangeEvent, signal: AbortSignal, gen: number): Promise<boolean> {
    if (signal.aborted || gen !== this.runGeneration) return false;
    if (event.op === "delete") {
      return this.store.apply({ collection: event.collection, id: event.id, rev: event.rev, seq: event.seq, deleted: true }).changed;
    }
    if (!event.refOnly && event.op !== "invalidate" && event.record !== undefined) {
      return this.store.apply({ collection: event.collection, id: event.id, rev: event.rev, seq: event.seq, deleted: false, record: event.record }).changed;
    }
    try {
      const { record, meta } = await this.client.get(event.collection, event.id, { signal, hydrate: true });
      if (signal.aborted || gen !== this.runGeneration) return false;
      if (this.storeEpochValue && meta.store && meta.store !== this.storeEpochValue) {
        throw new StoreEpochMismatchError(`Store epoch changed during refOnly hydration: expected ${this.storeEpochValue}, got ${meta.store}`, {
          expectedStore: this.storeEpochValue, actualStore: meta.store, after: event.seq, headSeq: meta.seq ?? undefined, meta,
        });
      }
      const eventColl = canonicalCollection(event.collection);
      const spec = this.opts.mounted.find((m) => canonicalCollection(m.collection) === eventColl);
      const recSeq = spec?.getSeq?.(record) ?? defaultNum(record, "seq");
      const recRev = spec?.getRev?.(record) ?? defaultNum(record, "rev");
      // Re-check generation after user-supplied getSeq/getRev callbacks in case of reentrant stop/start.
      if (signal.aborted || gen !== this.runGeneration) return false;
      // Reject stale, conflicting, or unverifiable hydrations rather than fabricating a version.
      if (recSeq !== undefined) {
        if (recSeq < event.seq) return false;
        if (recSeq === event.seq && recRev !== undefined && recRev < event.rev) return false;
      } else if (recRev !== undefined) {
        if (recRev < event.rev) return false;
        if (meta.seq !== null && meta.seq < event.seq) return false;
      } else if (meta.seq === null || meta.seq < event.seq) {
        return false;
      }
      const nextRev = recRev ?? (recSeq !== undefined && recSeq > event.seq ? 0 : event.rev);
      return this.store.apply({
        collection: event.collection, id: event.id,
        rev: nextRev, seq: recSeq ?? event.seq, deleted: false, record,
      }).changed;
    } catch (error) {
      if (error instanceof SpineTransportError && error.status === 404) return false;
      throw error;
    }
  }
}

export const createSyncEngine = (options: SpineSyncOptions): SpineSyncEngine => new SpineSyncEngine(options);
