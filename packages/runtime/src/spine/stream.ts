import type { SpineReaderPool } from "./reader.js";
import type { SpineHeadListener } from "./writer.js";
import {
  SpineError,
  type SpineChangeEntry,
  type SpineCollection,
  type SpineHead,
} from "./types.js";
import { sseChangeText } from "./wire-change.js";

const DEFAULT_BATCH_LIMIT = 100;
const DEFAULT_HEARTBEAT_MS = 15_000;
const DEFAULT_MAX_PENDING_FRAMES = 32;

export type ParsedStreamCursor = {
  after: number;
  storeEpoch?: number;
  storeId?: string;
};

/**
 * Parses SSE `Last-Event-ID` or query cursor.
 * Accepts `<storeId>:<storeEpoch>:<seq>`, `<storeEpoch>:<seq>`, or bare `<seq>`.
 */
export function parseStreamCursor(raw: string): ParsedStreamCursor {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new SpineError(400, "invalid_cursor", "Empty stream cursor.");
  }
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon >= 0) {
    const seqStr = trimmed.slice(lastColon + 1);
    const prefix = trimmed.slice(0, lastColon);
    if (!/^\d+$/.test(seqStr) || prefix.length === 0) {
      throw new SpineError(400, "invalid_cursor", `Invalid stream cursor "${raw}".`);
    }
    const after = Number.parseInt(seqStr, 10);
    if (/^\d+$/.test(prefix)) {
      return {
        storeEpoch: Number.parseInt(prefix, 10),
        after,
      };
    }
    const prevColon = prefix.lastIndexOf(":");
    if (prevColon > 0) {
      const storeId = prefix.slice(0, prevColon);
      const epochStr = prefix.slice(prevColon + 1);
      if (storeId.length > 0 && /^\d+$/.test(epochStr)) {
        return {
          storeId,
          storeEpoch: Number.parseInt(epochStr, 10),
          after,
        };
      }
    }
    throw new SpineError(400, "invalid_cursor", `Invalid stream cursor "${raw}".`);
  }
  if (!/^\d+$/.test(trimmed)) {
    throw new SpineError(400, "invalid_cursor", `Invalid stream cursor "${raw}".`);
  }
  return { after: Number.parseInt(trimmed, 10) };
}

export function formatSseChangeFrame(storeEpoch: number, entry: SpineChangeEntry): string {
  return sseChangeText(storeEpoch, entry.seq, JSON.stringify(entry));
}

/**
 * Cursor-only frame for filtered streams: the stream has read the log up to
 * `seq` and every entry after the last change frame was filtered out. A
 * consumer stores it as its resume cursor so it never re-reads skipped entries.
 */
export function formatSseCursorFrame(storeEpoch: number, seq: number): string {
  return `id: ${storeEpoch}:${seq}\nevent: cursor\ndata: ${JSON.stringify({ seq })}\n\n`;
}

/**
 * Keeps, rewrites or drops one change entry. Return null to drop it. Streams
 * share the entry: return it as it is or return a new one, never change it.
 */
export type SpineChangeFilter = (entry: SpineChangeEntry) => SpineChangeEntry | null;

export type SpineChangeStreamOptions = {
  reader: SpineReaderPool;
  subscribeHead: (listener: SpineHeadListener) => () => void;
  after: number;
  storeEpoch?: number;
  storeId?: string;
  batchLimit?: number;
  heartbeatMs?: number;
  /** Maximum unconsumed frames buffered in the ReadableStream before shedding a stalled live consumer. */
  maxPendingFrames?: number;
  signal?: AbortSignal;
  onShed?: (reason: string) => void;
  /**
   * Optional entry filter. When set, dropped entries still advance the
   * cursor, and the stream sends a `cursor` frame after a batch whose tail
   * was dropped.
   */
  filter?: SpineChangeFilter;
  /** Send only these collections. Works like `filter`, without parsing any entry. */
  collections?: readonly SpineCollection[];
  resyncRequired?: () => boolean;
};

export type SpineChangeStreamHandle = {
  head: SpineHead;
  stream: ReadableStream<Uint8Array>;
  close: () => void;
};

/**
 * Demand-aware unified replay-into-live SSE stream: "live is replay that has caught up."
 *
 * Catch-up is driven lazily by `ReadableStream.pull()` so preloaded backlogs of arbitrary
 * size never shed a healthy consuming client before it reads. Once the consumer's buffer
 * reaches `maxPendingFrames` (`desiredSize <= 0`), incoming live commits shed the stalled
 * consumer cleanly instead of buffering unbounded RAM.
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
    filter,
    collections,
  } = options;
  const selective = Boolean(filter || collections);

  // Validate cursor/epoch synchronously BEFORE opening the stream so 409 / 410 return HTTP errors.
  const initial = reader.changesWire({
    after: options.after,
    limit: batchLimit,
    storeEpoch,
    storeId,
  });

  const encoder = new TextEncoder();
  let cursor = options.after;
  let pendingChanges = initial.changes;
  let pendingIndex = 0;
  let pendingLastSeq = initial.lastSeq;
  let pendingHasMore = initial.hasMore;
  let pendingEpoch = initial.head.storeEpoch;
  // Highest seq a frame has told the consumer about (filtered streams only).
  let sentSeq = options.after;

  let closed = false;
  let headDirty = false;
  let wakeResolve: (() => void) | null = null;
  let unsubscribe: (() => void) | null = null;
  let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | null = null;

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

  const shedConsumer = (reason: string) => {
    if (closed) return;
    onShed?.(reason);
    cleanup();
    try { controllerRef?.close(); } catch {}
  };

  const onHeadAdvanced = () => {
    if (closed) return;
    headDirty = true;
    // If consumer has already filled the bounded queue and is not draining while new live commits arrive, shed.
    if (controllerRef && controllerRef.desiredSize !== null && controllerRef.desiredSize <= 0) {
      shedConsumer("backpressure_limit_exceeded");
      return;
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

  const fetchNextBatch = () => {
    const batch = reader.changesWire({
      after: cursor,
      limit: batchLimit,
      storeEpoch: initial.head.storeEpoch,
      storeId: initial.head.storeId,
    });
    pendingChanges = batch.changes;
    pendingIndex = 0;
    pendingLastSeq = batch.lastSeq;
    pendingHasMore = batch.hasMore;
    pendingEpoch = batch.head.storeEpoch;
  };

  const emitErrorAndClose = (controller: ReadableStreamDefaultController<Uint8Array>, error: unknown) => {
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
  };

  const stream = new ReadableStream<Uint8Array>(
    {
      start(controller) {
        controllerRef = controller;
        unsubscribe = subscribeHead(() => onHeadAdvanced());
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
        // Flush HTTP 200 SSE headers immediately when the client connects caught up at head.
        if (pendingChanges.length === 0) {
          controller.enqueue(encoder.encode(`: connected ${initial.head.storeEpoch}:${cursor}\n\n`));
        }
      },
      async pull(controller) {
        try {
          while (!closed) {
            if (options.resyncRequired?.()) {
              controller.enqueue(encoder.encode('event: resync_required\ndata: {"reason":"visibility_epoch"}\n\n'));
              controller.close();
              cleanup();
              return;
            }
            if (pendingIndex < pendingChanges.length) {
              const change = pendingChanges[pendingIndex++]!;
              if (pendingIndex === pendingChanges.length) {
                cursor = pendingLastSeq;
              }
              if (collections && !collections.includes(change.coll)) continue;
              const out = filter ? filter(change.entry) : null;
              if (filter && !out) continue;
              sentSeq = Math.max(sentSeq, change.seq);
              // Only a rewritten entry needs its own frame.
              controller.enqueue(!out || out === change.entry
                ? change.frame
                : encoder.encode(formatSseChangeFrame(pendingEpoch, out)));
              return;
            }

            // Current batch is drained; finalize cursor advancement.
            cursor = pendingLastSeq;

            if (selective && cursor > sentSeq) {
              sentSeq = cursor;
              controller.enqueue(encoder.encode(formatSseCursorFrame(pendingEpoch, cursor)));
              return;
            }

            if (pendingHasMore || headDirty) {
              headDirty = false;
              fetchNextBatch();
              if (pendingChanges.length === 0 && !pendingHasMore) {
                cursor = pendingLastSeq;
              }
              continue;
            }

            // Caught up — wait for next live commit or heartbeat.
            const outcome = await waitForHeadOrHeartbeat();
            if (outcome === "closed" || closed) {
              return;
            }
            if (outcome === "heartbeat") {
              controller.enqueue(encoder.encode(`: keepalive ${initial.head.storeEpoch}:${cursor}\n\n`));
              return;
            }
            headDirty = false;
            fetchNextBatch();
          }
        } catch (error) {
          emitErrorAndClose(controller, error);
        }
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
      try { controllerRef?.close(); } catch {}
    },
  };
}
