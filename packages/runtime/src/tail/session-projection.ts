import { isSessionSignal, mergeSessionWindow, SESSION_EVENT_LIMIT, sessionSummary } from "./session-summary.js";
import type { TailEvent } from "./types.js";

type Window = {
  accepts: (event: TailEvent) => boolean;
  summarize: (event: TailEvent) => TailEvent;
  merge: (rows: TailEvent[], incoming: TailEvent[]) => TailEvent[];
};
const activity: Window = { accepts: isSessionSignal, summarize: sessionSummary, merge: mergeSessionWindow };

type Source = {
  subscribe: (listener: (event: TailEvent) => void) => () => void;
  seed: () => Promise<TailEvent[]>;
};

/** One local window shared by all connected readers. The ordinary tail
 * replay buffer owns delivery and resume. This window only supplies cold
 * starts and gap repair, so it never has to retain a second delivery log. */
export class TailSessionProjection {
  private readers = 0;
  private listeners = new Set<() => void>();
  private release?: () => void;
  private generation = 0;
  private loading?: Promise<void>;
  private state: "refreshing" | "ready" | "unavailable" = "unavailable";
  private rows: TailEvent[] = [];
  private incoming: TailEvent[] = [];
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private source: Source, private window: Window = activity) {}

  // Raw replay can retain an old line even after transcript observation stopped.
  get streamGeneration() { return this.generation; }

  acquire() {
    if (++this.readers === 1) {
      const generation = ++this.generation;
      this.release = this.source.subscribe(event => {
        if (this.generation !== generation || !this.window.accepts(event)) return;
        this.incoming.push(this.window.summarize(event));
        if (this.incoming.length >= SESSION_EVENT_LIMIT) this.flush();
        else this.timer ??= setTimeout(() => this.flush(), 250);
      });
      this.rebuild();
    }
    let done = false;
    return () => {
      if (done) return;
      done = true;
      if (--this.readers) return;
      this.generation++;
      this.release?.();
      clearTimeout(this.timer);
      this.timer = this.release = this.loading = undefined;
      this.incoming = [];
      this.rows = [];
      this.state = "unavailable";
    };
  }

  /** Observe committed pages. Subscribers never see an unfinished seed. */
  watch(listener: () => void) {
    const release = this.acquire();
    this.listeners.add(listener);
    if (this.state === "unavailable" && !this.loading) this.rebuild();
    return () => { this.listeners.delete(listener); release(); };
  }

  snapshot() { return { state: this.state, rows: this.rows }; }

  private publish() {
    for (const listener of this.listeners) {
      try { listener(); } catch { /* A closing stream cannot break the writer. */ }
    }
  }

  private flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.incoming.length) return;
    const previous = this.rows;
    this.rows = this.window.merge(previous, this.incoming);
    this.incoming = [];
    if (previous !== this.rows && this.state === "ready") this.publish();
  }

  private rebuild() {
    const generation = this.generation;
    this.state = "refreshing";
    // Subscribe before starting discovery. Prefer the live copy of an
    // overlapping line, even when the initial read runs across many batches.
    this.loading = Promise.resolve().then(async () => {
      if (generation !== this.generation) return;
      const seed = await this.source.seed();
      if (generation !== this.generation) return;
      this.flush();
      this.rows = this.window.merge(this.rows, seed.filter(this.window.accepts).map(this.window.summarize));
      this.state = "ready";
      this.publish();
    }).catch(() => {
      if (generation === this.generation) {
        this.state = "unavailable";
        this.publish();
      }
    }).finally(() => {
      if (generation === this.generation) this.loading = undefined;
    });
  }

  async read(limit: number, wait: boolean) {
    // The stream owns demand. A one-shot backfill can explicitly join the
    // producer, but a display read never starts or waits for disk work.
    const release = wait ? this.acquire() : undefined;
    try {
      if (wait) {
        if (!this.loading && this.state === "unavailable") this.rebuild();
        await this.loading;
      }
      this.flush();
      const count = Math.max(1, Math.min(Math.trunc(limit) || 1, SESSION_EVENT_LIMIT));
      const events = this.rows.slice(-count);
      return { generatedAt: Date.now(), limit: count, events, cursor: events.at(-1)?.id ?? null, state: this.state };
    } finally {
      release?.();
    }
  }
}
