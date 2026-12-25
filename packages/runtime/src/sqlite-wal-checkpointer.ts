import { existsSync } from "node:fs";
import { Worker } from "node:worker_threads";

/** SQLite's own default: a commit that leaves this many WAL pages checkpoints inline. */
export const SQLITE_DEFAULT_WAL_AUTOCHECKPOINT_PAGES = 1_000;
/**
 * Inline threshold while the worker runs. It only bounds the WAL (64 MiB of
 * 4 KiB pages) if the worker falls behind.
 */
export const SQLITE_WAL_BACKSTOP_PAGES = 16_000;
/** Longest wait between worker passes. A WAL that grows fast shortens it. */
export const SQLITE_WAL_CHECKPOINT_MAX_INTERVAL_MS = 8_000;

/**
 * Wait before the next pass, aiming at one default checkpoint's worth of new
 * pages. A fixed interval lets a write burst pile up faster than the passes
 * drain it, until a commit reaches the inline backstop with it all to copy.
 */
export function nextWalCheckpointDelayMs(newPages: number, elapsedMs: number, maxIntervalMs: number): number {
  if (newPages <= 0) return maxIntervalMs;
  const delay = (elapsedMs * SQLITE_DEFAULT_WAL_AUTOCHECKPOINT_PAGES) / newPages;
  return Math.round(Math.max(Math.min(100, maxIntervalMs), Math.min(maxIntervalMs, delay)));
}

export type SqliteWalCheckpointerWorkerData = { paths: string[]; maxIntervalMs: number };
export type SqliteWalCheckpointerWorkerMessage = { type: "ready" };
export type SqliteWalCheckpointerCommand = { type: "stop" };

const WORKER_NAME = "sqlite-wal-checkpointer-worker-entry";

function defaultWorkerUrl(): URL {
  if (import.meta.url.endsWith(".ts")) return new URL(`./${WORKER_NAME}.ts`, import.meta.url);
  const candidates = [
    new URL(`./${WORKER_NAME}.js`, import.meta.url),
    new URL(`./runtime/${WORKER_NAME}.js`, import.meta.url),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]!;
}

/**
 * Moves WAL checkpoints off the thread that commits. SQLite runs one inside
 * whichever commit takes the WAL past `wal_autocheckpoint`, so a one-row write
 * on a request path (a nonce claim) can pay for copying a thousand pages and
 * two fsyncs. A worker with its own connections runs PASSIVE checkpoints
 * instead, which never block a reader or a writer.
 *
 * The inline threshold rises only once the worker is ready, and returns to
 * SQLite's default when it stops or fails, so the WAL is bounded either way.
 */
export class SqliteWalCheckpointer {
  #worker: Worker | null = null;

  constructor(private readonly options: {
    paths: string[];
    /** Sets `wal_autocheckpoint` on this thread's writer connections. */
    setAutoCheckpoint: (pages: number) => void;
    maxIntervalMs?: number;
    workerUrl?: URL;
    log?: (message: string) => void;
  }) {}

  get running(): boolean { return this.#worker !== null; }

  /** Resolves true once checkpoints run off this thread, false when they stay inline. */
  start(): Promise<boolean> {
    if (this.#worker) return Promise.resolve(true);
    let worker: Worker;
    try {
      worker = new Worker(this.options.workerUrl ?? defaultWorkerUrl(), {
        workerData: {
          paths: this.options.paths,
          maxIntervalMs: this.options.maxIntervalMs ?? SQLITE_WAL_CHECKPOINT_MAX_INTERVAL_MS,
        } satisfies SqliteWalCheckpointerWorkerData,
      });
    } catch (error) {
      this.#logFailure(error);
      return Promise.resolve(false);
    }
    this.#worker = worker;
    worker.unref();
    return new Promise((resolve) => {
      worker.on("message", (message: SqliteWalCheckpointerWorkerMessage) => {
        if (message?.type !== "ready" || this.#worker !== worker) return;
        this.#setAutoCheckpoint(SQLITE_WAL_BACKSTOP_PAGES);
        resolve(true);
      });
      const failed = (error?: unknown): void => {
        resolve(false);
        if (this.#worker !== worker) return;
        this.#worker = null;
        this.#setAutoCheckpoint(SQLITE_DEFAULT_WAL_AUTOCHECKPOINT_PAGES);
        this.#logFailure(error ?? new Error("worker exited"));
      };
      worker.on("error", failed);
      worker.on("exit", () => failed());
    });
  }

  /** Call before closing the databases, so the last close can fold the WAL. */
  async stop(): Promise<void> {
    const worker = this.#worker;
    this.#worker = null;
    if (!worker) return;
    this.#setAutoCheckpoint(SQLITE_DEFAULT_WAL_AUTOCHECKPOINT_PAGES);
    // The worker closes its connections and exits. Terminate only if it cannot.
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 2_000);
      worker.once("exit", () => { clearTimeout(timer); resolve(); });
      worker.postMessage({ type: "stop" } satisfies SqliteWalCheckpointerCommand);
    });
    await worker.terminate().catch(() => undefined);
  }

  #setAutoCheckpoint(pages: number): void {
    try {
      this.options.setAutoCheckpoint(pages);
    } catch (error) {
      this.#logFailure(error);
    }
  }

  #logFailure(error: unknown): void {
    this.options.log?.(`WAL checkpoints stay inline: ${error instanceof Error ? error.message : String(error)}`);
  }
}
