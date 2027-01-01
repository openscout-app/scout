import type { CoordinationHead } from "@openscout/protocol";
import type { RuntimeHttpResponseLike } from "../portable-types.js";
import { writeSsePayload } from "../sse-wire.js";

// Match the existing head reader’s five-second freshness for silent writes
// (auxiliary journal, approval expiry, peer sync). Reconcile the full spine
// once per usual stream heartbeat to cover migrations and lost wakeups.
const SAMPLE_MS = 5_000;
const RECONCILE_MS = 15_000;

type Send = (data?: string) => void;

/** One lease on committed changes for every reader of the local head. */
export class HeadFeed<Head = CoordinationHead> {
  private readonly readers = new Set<Send>();
  private last?: Head;
  private recheckAt = 0;
  private detach?: () => void;
  private sample?: ReturnType<typeof setInterval>;
  private burst?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly subscribe: ((changed: () => void) => () => void) | undefined,
    private readonly observe: (reuse?: Head) => Head,
    private readonly now: () => number,
    private readonly sampleMs = SAMPLE_MS,
  ) {}

  private readonly wake = () => {
    // Coalesce a transaction burst without waiting for a quiet writer.
    if (this.readers.size) this.burst ??= setTimeout(() => this.publish(true), 250);
  };

  private publish(full = false) {
    if (!this.readers.size) return;
    if (this.burst) full = true;
    clearTimeout(this.burst);
    this.burst = undefined;
    let data: string | undefined;
    try {
      const prior = this.last;
      const next = this.observe(!full && this.subscribe && this.now() < this.recheckAt ? prior : undefined);
      if (prior !== next) this.recheckAt = this.now() + RECONCILE_MS;
      this.last = next;
      data = "data: " + JSON.stringify({ head: next }) + "\n\n";
    } catch { /* A failed observation ends the stream. Never certify a stale head. */ }
    for (const send of this.readers) send(data);
  }

  open(res: RuntimeHttpResponseLike, restricted: () => boolean) {
    const stop = () => {
      if (!this.readers.delete(send) || this.readers.size) return;
      this.detach?.();
      this.detach = undefined;
      clearInterval(this.sample);
      clearTimeout(this.burst);
      this.sample = this.burst = undefined;
      this.last = undefined;
    };
    const send: Send = data => {
      try {
        if (res.destroyed || res.writableEnded) return stop();
        if (!data || restricted()) { stop(); res.end(); return; }
        if (!writeSsePayload(res, data)) stop();
      } catch { stop(); res.destroy?.(); }
    };
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", "X-Accel-Buffering": "no" });
    res.on("close", stop);
    res.on("error", stop);
    this.readers.add(send);
    if (this.readers.size === 1) {
      try {
        this.detach = this.subscribe?.(this.wake);
        this.sample = setInterval(() => this.publish(), this.sampleMs);
      } catch { send(); return; }
    }
    this.publish(true);
  }
}
