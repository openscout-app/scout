import { Worker } from "node:worker_threads";
import type { queryMobileFleet } from "./mobile/fleet.ts";
import type { queryMobileAgentDetail } from "./mobile/agents.ts";
import type { queryTerminalSessions } from "./terminal-sessions.ts";
import type { queryHeartrate } from "./activity.ts";

type Reads = {
  fleet: typeof queryMobileFleet;
  agentDetail: typeof queryMobileAgentDetail;
  terminalSessions: typeof queryTerminalSessions;
  heartrate: typeof queryHeartrate;
};
type ReadArgs = {
  fleet: [options?: Parameters<Reads["fleet"]>[0]];
  agentDetail: [options: string];
  terminalSessions: [options: Parameters<Reads["terminalSessions"]>[0]];
  heartrate: [];
};
export type MobileReadRequest = {
  [K in keyof Reads]: { id: number; kind: K; options: ReadArgs[K][0] }
}[keyof Reads];

type Pending = { resolve(value: unknown): void; reject(error: Error): void; timer: ReturnType<typeof setTimeout> };

/** One reader, a bounded queue, and no synchronous fallback on bridge failures. */
export class MobileReadWorker {
  private worker: Worker | null = null;
  private idle?: ReturnType<typeof setTimeout>;

  stats() {
    return { mobileReaderRunning: this.worker !== null, mobileReaderPending: this.pending.size };
  }

  private nextId = 0;
  private pending = new Map<number, Pending>();

  constructor(private readonly url = new URL(
    import.meta.url.endsWith(".ts") ? "./mobile-read-worker-entry.ts" : "./mobile-read-worker-entry.js",
    import.meta.url,
  ), private readonly requestTimeoutMs = 15_000, private readonly idleMs = 105_000) {}

  read<K extends keyof Reads>(kind: K, ...args: ReadArgs[K]): Promise<ReturnType<Reads[K]>>;
  read(kind: keyof Reads, options?: ReadArgs[keyof Reads][0]): Promise<unknown> {
    if (this.pending.size >= 32) return Promise.reject(new Error("Mobile read queue is full; try again shortly."));
    clearTimeout(this.idle);
    this.idle = undefined;
    if (!this.worker) {
      const worker = new Worker(this.url);
      this.worker = worker;
      worker.on("message", ({ id, value, error }) => {
        if (this.worker !== worker) return;
        const pending = this.pending.get(id);
        if (!pending) return;
        this.pending.delete(id);
        clearTimeout(pending.timer);
        if (error) pending.reject(new Error(error));
        else pending.resolve(value);
        if (!this.pending.size) {
          worker.unref();
          const timer = setTimeout(() => {
            if (this.idle === timer && this.worker === worker && !this.pending.size) this.close();
          }, this.idleMs);
          this.idle = timer;
          timer.unref();
        }
      });
      worker.on("error", (error) => { if (this.worker === worker) this.close(error); });
      worker.on("exit", (code) => {
        if (this.worker === worker) this.close(new Error(`Mobile read worker exited (${code}).`));
      });
    }
    const worker = this.worker;
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => this.close(new Error(
        `Mobile SQLite reader did not finish within ${this.requestTimeoutMs} ms; the bridge remains available.`,
      )), this.requestTimeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        worker.ref();
        worker.postMessage({ id, kind, options });
      } catch (error) {
        this.close(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  closeIfIdle() {
    if (!this.pending.size && this.worker) this.close();
  }

  close(error = new Error("Mobile read worker closed.")): void {
    clearTimeout(this.idle);
    this.idle = undefined;
    const worker = this.worker;
    this.worker = null;
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
    void worker?.terminate();
  }
}

export const mobileReadWorker = new MobileReadWorker();
