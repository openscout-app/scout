import type { RuntimeHttpResponseLike } from "./portable-types.js";

/**
 * Encode one SSE frame. A hub encodes an event once and writes the same bytes
 * to every subscriber, so nothing may change them afterwards.
 */
export function encodeSseFrame(eventName: string, payload: unknown, id?: string): Uint8Array {
  return Buffer.from(`${id === undefined ? "" : `id: ${id}\n`}event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`);
}

/** The two live tail protocols share a 15 second idle beat. Each connection
 * still owns its payload, backpressure check, access rules and cleanup. */
export function createSseHeartbeat(every = setInterval, cancel = clearInterval) {
  const readers = new Set<() => void>();
  let timer: ReturnType<typeof setInterval> | undefined;
  return (beat: () => void) => {
    const run = () => {
      try { beat(); } catch { stop(); }
    };
    function stop() {
      if (readers.delete(run) && readers.size === 0) {
        cancel(timer);
        timer = undefined;
      }
    }
    readers.add(run);
    if (!timer) {
      timer = every(() => {
        for (const reader of [...readers]) if (readers.has(reader)) reader();
      }, 15_000);
      timer.unref?.();
    }
    return stop;
  };
}

export const onTailHeartbeat = createSseHeartbeat();

const jsonBytes = new WeakMap<object, number>();

/**
 * UTF-8 size of a value's JSON. Every subscriber queue charges for the same
 * event object, so its size is worked out once, not once per subscriber.
 */
export function sharedJsonBytes(value: unknown): number {
  if (value === null || typeof value !== "object") return Buffer.byteLength(JSON.stringify(value));
  let bytes = jsonBytes.get(value);
  if (bytes === undefined) {
    bytes = Buffer.byteLength(JSON.stringify(value));
    jsonBytes.set(value, bytes);
  }
  return bytes;
}

/** Wait for a response whose `write()` returned false to empty its buffer. */
export function waitForDrain(
  response: RuntimeHttpResponseLike,
  timeoutMs: number,
): Promise<"drained" | "closed" | "timeout"> {
  if (response.writableEnded || response.destroyed) return Promise.resolve("closed");
  return new Promise((resolve) => {
    let done = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (result: "drained" | "closed" | "timeout") => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      response.off?.("drain", onDrain);
      response.off?.("close", onClose);
      response.off?.("error", onClose);
      resolve(result);
    };
    const onDrain = () => finish("drained");
    const onClose = () => finish("closed");
    response.on("drain", onDrain);
    response.on("close", onClose);
    response.on("error", onClose);
    timer = setTimeout(() => finish("timeout"), timeoutMs);
    timer.unref?.();
  });
}

/** Legal journal records may be 16 MiB; snapshots can contain several of them. */
export const MAX_SSE_FRAME_BYTES = 64 * 1024 * 1024;
const closedStreamClients = new WeakSet<RuntimeHttpResponseLike>();
export type SseWriteLimits = { maxFrameBytes?: number; drainTimeoutMs?: number };

let drainingBytes = 0;
export function sseDrainingBytes(): number { return drainingBytes; }

function drainAcceptedFrame(response: RuntimeHttpResponseLike, timeoutMs: number, bytes: number): void {
  drainingBytes += bytes;
  // write(false) accepted this frame into Node's bounded socket buffer. Stop
  // all later fan-out but let that one complete frame reach a healthy reader.
  closedStreamClients.add(response);
  const clear = () => {
    drainingBytes -= bytes;
    bytes = 0;
    clearTimeout(timer);
    response.off?.("finish", clear);
    response.off?.("close", clear);
  };
  const timer = setTimeout(() => {
    clear();
    response.destroy?.();
  }, timeoutMs);
  timer.unref();
  response.on?.("finish", clear);
  response.on?.("close", clear);
  try { response.end(); } catch { clear(); response.destroy?.(); }
}

/** Disconnect a subscriber once, however many hubs ask for it. */
export function closeSseClient(response: RuntimeHttpResponseLike): void {
  if (closedStreamClients.has(response)) return;
  closedStreamClients.add(response);
  if (response.destroy) response.destroy(); else response.end();
}

/**
 * Write one encoded frame. False means the subscriber is disconnected or being
 * disconnected: the caller drops it and sends it nothing more.
 */
export function writeSsePayload(response: RuntimeHttpResponseLike, payload: string | Uint8Array, limits: SseWriteLimits = {}): boolean {
  if (closedStreamClients.has(response) || response.destroyed || response.writableEnded) return false;
  try {
    const bytes = typeof payload === "string" ? Buffer.byteLength(payload) : payload.byteLength;
    if (bytes <= Math.min(limits.maxFrameBytes ?? MAX_SSE_FRAME_BYTES, MAX_SSE_FRAME_BYTES)) {
      if (response.write(payload) !== false) return true;
      drainAcceptedFrame(response, Math.min(limits.drainTimeoutMs ?? 30_000, 30_000), bytes);
      return false;
    }
  } catch { /* Disconnect a failed consumer without interrupting canonical delivery. */ }
  // Invalid/oversized frames never enter the socket buffer. Canonical history
  // stays queryable, and no further events accumulate for this subscriber.
  closeSseClient(response);
  return false;
}

export function writeSseFrame(response: RuntimeHttpResponseLike, eventName: string, payload: unknown, limits: SseWriteLimits = {}): boolean {
  return writeSsePayload(response, `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`, limits);
}
