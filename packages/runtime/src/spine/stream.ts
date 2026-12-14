import type { SpineReaderPool } from "./reader.js";
import type { SpineHeadListener } from "./writer.js";
import {
  SpineError,
  type SpineChangeEntry,
  type SpineHead,
} from "./types.js";

const DEFAULT_BATCH_LIMIT = 100;
const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_MAX_PENDING_FRAMES = 32;

export type ParsedStreamCursor = {
  after: number;
  storeEpoch?: number;
};

/**
 * Parses SSE `Last-Event-ID` or query cursor.
 * Accepts `<storeEpoch>:<seq>` or bare `<seq>`.
 */
export function parseStreamCursor(raw: string): ParsedStreamCursor {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new SpineError(400, "invalid_cursor", "Empty stream cursor.");
  }
  const colon = trimmed.indexOf(":");
  if (colon >= 0) {
    const epochStr = trimmed.slice(0, colon);
    const seqStr = trimmed.slice(colon + 1);
    if (!/^\d+$/.test(epochStr) || !/^\d+$/.test(seqStr)) {
      throw new SpineError(400, "invalid_cursor", `Invalid stream cursor "${raw}".`);
    }
    return {
      storeEpoch: Number.parseInt(epochStr, 10),
      after: Number.parseInt(seqStr, 10),
    };
  }
  if (!/^\d+$/.test(trimmed)) {
    throw new SpineError(400, "invalid_cursor", `Invalid stream cursor "${raw}".`);
  }
  return { after: Number.parseInt(trimmed, 10) };
}

export function formatSseChangeFrame(storeEpoch: number, entry: SpineChangeEntry): string {
  return `id: ${storeEpoch}:${entry.seq}\nevent: change\ndata: ${JSON.stringify(entry)}\n\n`;
}

export type SpineChangeStreamOptions = {
  reader: SpineReaderPool;
  subscribeHead: (listener: SpineHeadListener) => () => void;
  after: number;
  storeEpoch?: number;
  storeId?: string;
  batchLimit?: number;
  heartbeatMs?: number;
  /** Maximum unconsumed frames buffered in the ReadableStream before shedding the slow consumer. */
  maxPendingFrames?: number;
  signal?: AbortSignal;
  onShed?: (reason: string) => void;
};

export type SpineChangeStreamHandle = {
  head: SpineHead;
  stream: ReadableStream<Uint8Array>;
  close: () => void;
};

/**
 * Unified replay-into-live SSE stream: "live is replay that has caught up."
 *
 * One loop reads from `reader.changes({ after })` until caught up, then waits on
 * the writer's head-advance signal before looping again. Slow consumers whose
 * unread buffer hits `maxPendingFrames` are shed cleanly instead of growing RAM.
 */
export function openSpineChangeStream(options: SpineChangeStreamOptions): SpineChangeStreamHandle {
  const {
    reader,
    subscribeHead,
    storeEpoch,
    storeId,
    batchLimit = DEFAULT_BATCH_LIMIT,
    heartbeatMs = DEFAULT_HEARTBEAT_MS,
    maxPendingFrames = DEFAULT_MAX_PENDING_FRAMES,
    signal,
    onShed,
  } = options;

  // Validate cursor/epoch synchronously BEFORE opening the stream so 409 / 410 return HTTP errors.
  const initial = reader.changes({
    after: options.after,
    limit: batchLimit,
    storeEpoch,
    storeId,
  });

  const encoder = new TextEncoder();
  let cursor = options.after;
  let closed = false;
  let wakeResolve: (() => void) | null = null;
  let headDirty = false;
  let unsubscribe: (() => void) | null = null;
  let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;
  let initialBatch: typeof initial | null = initial;

  const wake = () => {
    headDirty = true;
    if (wakeResolve) {
      const fn = wakeResolve;
      wakeResolve = null;
      fn();
    }
  };

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (heartbeatTimer) {
      clearTimeout(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (unsubscribe) {
      unsubscribe();
      unsubscribe = null;
    }
    if (wakeResolve) {
      const fn = wakeResolve;
      wakeResolve = null;
      fn();
    }
  };

  const waitForHeadOrHeartbeat = (): Promise<"head" | "heartbeat" | "closed"> => {
    if (closed) return Promise.resolve("closed");
    if (headDirty) {
      headDirty = false;
      return Promise.resolve("head");
    }
    return new Promise((resolve) => {
      const finish = (outcome: "head" | "heartbeat" | "closed") => {
        if (heartbeatTimer) {
          clearTimeout(heartbeatTimer);
          heartbeatTimer = null;
        }
        wakeResolve = null;
        resolve(outcome);
      };
      wakeResolve = () => finish(closed ? "closed" : "head");
      if (heartbeatMs > 0) {
        heartbeatTimer = setTimeout(() => finish(closed ? "closed" : "heartbeat"), heartbeatMs);
        heartbeatTimer.unref?.();
      }
    });
  };

  const enqueueFrame = (
    controller: ReadableStreamDefaultController<Uint8Array>,
    text: string,
  ): boolean => {
    if (closed) return false;
    const desired = controller.desiredSize;
    if (desired !== null && desired <= 0) {
      // Consumer is too slow to keep up — shed immediately without unbounded buffering.
      onShed?.("backpressure_limit_exceeded");
      cleanup();
      try {
        controller.close();
      } catch {}
      return false;
    }
    try {
      controller.enqueue(encoder.encode(text));
      return true;
    } catch {
      cleanup();
      return false;
    }
  };

  const runLoop = async (controller: ReadableStreamDefaultController<Uint8Array>) => {
    unsubscribe = subscribeHead(() => wake());
    if (signal) {
      if (signal.aborted) {
        cleanup();
        try { controller.close(); } catch {}
        return;
      }
      signal.addEventListener("abort", () => {
        cleanup();
        try { controller.close(); } catch {}
      }, { once: true });
    }

    try {
      while (!closed) {
        headDirty = false;
        let batch = initialBatch;
        initialBatch = null;
        if (!batch) {
          batch = reader.changes({
            after: cursor,
            limit: batchLimit,
            storeEpoch: initial.head.storeEpoch,
            storeId: initial.head.storeId,
          });
        }

        for (const change of batch.changes) {
          if (!enqueueFrame(controller, formatSseChangeFrame(batch.head.storeEpoch, change))) {
            return;
          }
        }

        cursor = batch.lastSeq;

        if (batch.hasMore) {
          // Yield a microtask so reader pulls can drain before emitting the next catch-up batch.
          await Promise.resolve();
          continue;
        }

        const outcome = await waitForHeadOrHeartbeat();
        if (outcome === "closed") {
          return;
        }
        if (outcome === "heartbeat") {
          if (!enqueueFrame(controller, `: keepalive ${initial.head.storeEpoch}:${cursor}\n\n`)) {
            return;
          }
        }
      }
    } catch (error) {
      if (!closed) {
        const payload = error instanceof SpineError
          ? error.toJSON()
          : { error: "stream_error", message: String(error) };
        try {
          controller.enqueue(encoder.encode(`event: error\ndata: ${JSON.stringify(payload)}\n\n`));
          controller.close();
        } catch {}
      }
      cleanup();
    }
  };

  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        controllerRef = controller;
        void runLoop(controller);
      },
      cancel() {
        cleanup();
      },
    },
    new CountQueuingStrategy({ highWaterMark: Math.max(1, maxPendingFrames) }),
  );

  return {
    head: initial.head,
    stream,
    close: () => {
      cleanup();
      try {
        controllerRef?.close();
      } catch {}
    },
  };
}
