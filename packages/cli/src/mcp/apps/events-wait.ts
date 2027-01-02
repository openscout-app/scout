/**
 * Lazy, coalesced broker SSE event hub for Scout MCP Apps (`scout_events_wait`).
 *
 * Holds at most ONE `GET /v1/events/stream` SSE subscription per MCP server
 * instance, started only when an app card waits for changes and automatically
 * closed after `idleCloseMs` with zero waiters. Maps broker event kinds to
 * dirty MCP App slices so cards wake in <60ms when a permission arrives, a
 * flight transitions, or a board card moves — with zero idle polling.
 */

export type ScoutEventSlice = "overview" | "board" | "radar" | "decisions" | "rooms";

export interface ScoutEventsWaitInput {
  afterSeq?: number;
  timeoutMs?: number;
}

export interface ScoutEventsWaitResult {
  seq: number;
  dirty: ScoutEventSlice[];
  live: boolean;
  timedOut: boolean;
}

export interface BrokerEventHub {
  wait(input: ScoutEventsWaitInput, signal?: AbortSignal): Promise<ScoutEventsWaitResult>;
  close(): void;
}

const MAX_HISTORY = 64;
const COALESCE_MS = 60;
const DEFAULT_TIMEOUT_MS = 20_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 25_000;
const DEFAULT_IDLE_CLOSE_MS = 60_000;

/** Map a broker event `kind` string to the MCP App slices it invalidates. */
export function classifyBrokerEventSlices(event: unknown): ScoutEventSlice[] {
  const rec = event && typeof event === "object" ? (event as Record<string, unknown>) : null;
  const kind = typeof rec?.kind === "string" ? rec.kind.toLowerCase() : "";
  if (!kind) return [];
  if (kind.startsWith("permission.") || kind.startsWith("decision.") || kind.startsWith("operator.") || kind.startsWith("approval.")) {
    return ["decisions", "overview"];
  }
  if (kind.startsWith("flight.") || kind.startsWith("invocation.") || kind.startsWith("delivery.")) {
    return ["overview", "board"];
  }
  if (kind.startsWith("work.") || kind.startsWith("board.") || kind.startsWith("task.") || kind.startsWith("lease.") || kind.startsWith("checkpoint.")) {
    return ["board", "overview"];
  }
  if (kind.startsWith("session.") || kind.startsWith("radar.") || kind.startsWith("presence.") || kind.startsWith("mesh.")) {
    return ["radar", "overview"];
  }
  if (kind.startsWith("message.") || kind.startsWith("room.") || kind.startsWith("channel.") || kind.startsWith("chat.") || kind.startsWith("reaction.")) {
    return ["rooms"];
  }
  return ["overview"];
}

export function createBrokerEventHub(options: {
  resolveBrokerUrl: () => string;
  fetch?: (url: URL, init: RequestInit) => Promise<Response>;
  coalesceMs?: number;
  idleCloseMs?: number;
}): BrokerEventHub {
  const coalesceMs = options.coalesceMs ?? COALESCE_MS;
  const idleCloseMs = options.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS;

  let seq = 0;
  const history: Array<{ seq: number; slices: ScoutEventSlice[] }> = [];
  let streamController: AbortController | null = null;
  let streamConnected = false;
  let streamOpening: Promise<boolean> | null = null;
  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let coalesceTimer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;

  type Waiter = {
    afterSeq: number;
    resolve: (result: ScoutEventsWaitResult) => void;
    timer: ReturnType<typeof setTimeout>;
    cleanupAbort?: () => void;
  };
  const waiters = new Set<Waiter>();

  function dirtySince(afterSeq: number): ScoutEventSlice[] {
    const out = new Set<ScoutEventSlice>();
    if (history.length > 0 && afterSeq < history[0]!.seq - 1) {
      return ["overview", "board", "radar", "decisions", "rooms"];
    }
    for (const entry of history) {
      if (entry.seq > afterSeq) {
        for (const slice of entry.slices) out.add(slice);
      }
    }
    return [...out];
  }

  function flushWaiters(): void {
    coalesceTimer = null;
    for (const waiter of [...waiters]) {
      if (seq > waiter.afterSeq) {
        settleWaiter(waiter, {
          seq,
          dirty: dirtySince(waiter.afterSeq),
          live: streamConnected,
          timedOut: false,
        });
      }
    }
    scheduleIdleClose();
  }

  function recordEvent(slices: ScoutEventSlice[]): void {
    if (!slices.length) return;
    seq += 1;
    history.push({ seq, slices });
    if (history.length > MAX_HISTORY) history.splice(0, history.length - MAX_HISTORY);
    if (!waiters.size) return;
    if (coalesceMs <= 0) {
      flushWaiters();
    } else if (!coalesceTimer) {
      coalesceTimer = setTimeout(flushWaiters, coalesceMs);
    }
  }

  function settleWaiter(waiter: Waiter, result: ScoutEventsWaitResult): void {
    if (!waiters.delete(waiter)) return;
    clearTimeout(waiter.timer);
    waiter.cleanupAbort?.();
    waiter.resolve(result);
    scheduleIdleClose();
  }

  function stopStream(): void {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    if (coalesceTimer) { clearTimeout(coalesceTimer); coalesceTimer = null; }
    streamConnected = false;
    streamOpening = null;
    if (streamController) {
      const ctrl = streamController;
      streamController = null;
      ctrl.abort();
    }
  }

  function scheduleIdleClose(): void {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    if (waiters.size > 0 || !streamController) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (waiters.size === 0) stopStream();
    }, idleCloseMs);
  }

  async function pumpStream(reader: ReadableStreamDefaultReader<Uint8Array>, ctrl: AbortController): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    try {
      while (!ctrl.signal.aborted && !closed) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        for (;;) {
          const sep = /\r?\n\r?\n/.exec(buffer);
          if (!sep || sep.index === undefined) break;
          const block = buffer.slice(0, sep.index);
          buffer = buffer.slice(sep.index + sep[0].length);
          if (block.length > 512_000) continue;
          const data = block.split(/\r?\n/)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).replace(/^ /, ""))
            .join("\n");
          if (!data) continue;
          let parsed: unknown;
          try { parsed = JSON.parse(data); } catch { continue; }
          recordEvent(classifyBrokerEventSlices(parsed));
        }
        if (buffer.length > 512_000) buffer = "";
      }
    } catch {
      // Stream closed or broker restarted; fall back cleanly.
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
      if (streamController === ctrl) {
        streamConnected = false;
        streamController = null;
        streamOpening = null;
        for (const waiter of [...waiters]) {
          settleWaiter(waiter, { seq, dirty: [], live: false, timedOut: false });
        }
      }
    }
  }

  function ensureStream(): Promise<boolean> {
    if (closed) return Promise.resolve(false);
    if (streamConnected && streamController && !streamController.signal.aborted) {
      return Promise.resolve(true);
    }
    if (streamOpening) return streamOpening;
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }

    const ctrl = new AbortController();
    streamController = ctrl;
    const fetchFn = options.fetch ?? fetch;
    const opening = (async () => {
      try {
        const response = await fetchFn(new URL("/v1/events/stream", options.resolveBrokerUrl()), {
          headers: { accept: "text/event-stream" },
          signal: ctrl.signal,
        });
        if (!response.ok || !response.body || ctrl.signal.aborted || closed) {
          if (streamController === ctrl) stopStream();
          return false;
        }
        streamConnected = true;
        void pumpStream(response.body.getReader(), ctrl);
        return true;
      } catch {
        if (streamController === ctrl) stopStream();
        return false;
      } finally {
        if (streamController === ctrl) streamOpening = null;
      }
    })();
    streamOpening = opening;
    return opening;
  }

  return {
    async wait(input, signal) {
      const afterSeq = typeof input.afterSeq === "number" && Number.isFinite(input.afterSeq) && input.afterSeq >= 0
        ? Math.floor(input.afterSeq)
        : seq;
      const timeoutMs = typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs)
        ? Math.max(MIN_TIMEOUT_MS, Math.min(MAX_TIMEOUT_MS, Math.floor(input.timeoutMs)))
        : DEFAULT_TIMEOUT_MS;

      if (closed || signal?.aborted) {
        return { seq, dirty: [], live: false, timedOut: false };
      }

      const live = await ensureStream();
      if (seq > afterSeq) {
        return { seq, dirty: dirtySince(afterSeq), live, timedOut: false };
      }
      if (!live) {
        return { seq, dirty: [], live: false, timedOut: false };
      }

      return new Promise<ScoutEventsWaitResult>((resolve) => {
        const waiter: Waiter = {
          afterSeq,
          resolve,
          timer: setTimeout(() => {
            settleWaiter(waiter, { seq, dirty: [], live: streamConnected, timedOut: true });
          }, timeoutMs),
        };
        if (signal) {
          const onAbort = () => settleWaiter(waiter, { seq, dirty: [], live: streamConnected, timedOut: false });
          signal.addEventListener("abort", onAbort, { once: true });
          waiter.cleanupAbort = () => signal.removeEventListener("abort", onAbort);
        }
        waiters.add(waiter);
      });
    },
    close() {
      closed = true;
      for (const waiter of [...waiters]) {
        settleWaiter(waiter, { seq, dirty: [], live: false, timedOut: false });
      }
      stopStream();
    },
  };
}
