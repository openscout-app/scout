import { StreamResyncRequired } from "../bounded-event-iterable.js";
import { writeSseFrame } from "../broker-control-stream-service.js";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "../portable-types.js";
import { encodeSseFrame, onTailHeartbeat, waitForDrain } from "../sse-wire.js";
import { tailEventMatchesSessionRef } from "./recent-filter.js";
import { attachTailReplay } from "./service.js";
import type { TailSessionProjection } from "./session-projection.js";
import type { TailEvent } from "./types.js";
import { tailReplaySelection } from "./wire-contract.js";

const DEFAULT_TAIL_SSE_LIMIT = 200;
const MAX_TAIL_SSE_LIMIT = 500;
const TAIL_SSE_DRAIN_TIMEOUT_MS = 30_000;
const SHARED_TAIL_FRAMES = 16;

/**
 * Frames of the newest live events. Subscribers send an event within the turn
 * that published it, so a few frames cover them all. The event ring holds
 * thousands of events, so a frame must not live as long as its event does.
 */
const liveFrames = new Map<TailEvent, Uint8Array>();
function liveTailFrame(event: TailEvent): Uint8Array {
  let frame = liveFrames.get(event);
  if (!frame) {
    frame = encodeSseFrame("tail.event", event, event.id);
    if (liveFrames.size >= SHARED_TAIL_FRAMES) liveFrames.delete(liveFrames.keys().next().value!);
    liveFrames.set(event, frame);
  }
  return frame;
}

function parseCsvList(url: URL, ...keys: string[]): string[] | undefined {
  const values = keys
    .flatMap((key) => url.searchParams.getAll(key))
    .flatMap((raw) => raw.split(","))
    .map((item) => item.trim())
    .filter(Boolean);
  return values.length > 0 ? [...new Set(values)] : undefined;
}

function parseLimit(url: URL): number {
  const raw = url.searchParams.get("limit");
  if (!raw) return DEFAULT_TAIL_SSE_LIMIT;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TAIL_SSE_LIMIT;
  return Math.min(MAX_TAIL_SSE_LIMIT, parsed);
}

function headerLastEventId(request: RuntimeHttpRequestLike): string | undefined {
  const raw = request.headers?.["last-event-id"];
  if (Array.isArray(raw)) return raw[0]?.trim() || undefined;
  return typeof raw === "string" ? raw.trim() || undefined : undefined;
}

/**
 * Scoped HTTP SSE stream over the runtime's live tail firehose.
 * Supports filtering by `sessionId`, `sources`, and `kinds` plus cursor resume
 * via `?since=` / `Last-Event-ID` and `?sinceEpoch=`.
 *
 * A full socket buffer pauses this stream until the client reads. Live events
 * wait in the capture queue meanwhile; past its bounds the client gets a
 * `resync` frame. A client that reads nothing in time is disconnected.
 */
export function serveTailSseStream(input: {
  request: RuntimeHttpRequestLike;
  response: RuntimeHttpResponseLike;
  url: URL;
  drainTimeoutMs?: number;
  sessions?: TailSessionProjection;
  /** Opt-in local session inventory. Never advances the transcript cursor. */
  discovery?: () => string | null;
  observeDiscovery?: (receive: () => void) => () => void;
  heartbeat?: typeof onTailHeartbeat;
}): void {
  const { request, response, url, drainTimeoutMs = TAIL_SSE_DRAIN_TIMEOUT_MS } = input;
  const sources = parseCsvList(url, "sources", "source");
  const kinds = parseCsvList(url, "kinds", "kind");
  const sessionId = url.searchParams.get("sessionId")?.trim() || undefined;
  const since = url.searchParams.get("since")?.trim() || headerLastEventId(request);
  const sinceEpoch = url.searchParams.get("sinceEpoch")?.trim() || undefined;
  const limit = parseLimit(url);

  const controller = new AbortController();
  let closed = false;
  let release: (() => void) | undefined;
  let keepalive: (() => void) | undefined;
  let unwatch: (() => void) | undefined;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    keepalive?.();
    keepalive = undefined;
    unwatch?.();
    unwatch = undefined;
    controller.abort();
    release?.();
  };

  request.on("close", cleanup);
  response.on?.("close", cleanup);

  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });

  if (closed) return;
  let capture: ReturnType<typeof attachTailReplay>;
  try {
    release = input.sessions?.acquire();
    capture = attachTailReplay({ limit, sources, kinds, sessionId, signal: controller.signal });
  } catch (error) {
    cleanup();
    throw error;
  }
  // A retained tail cursor only covers the gap if this session writer
  // stayed subscribed. Keep ordinary tail epochs independent of the view.
  const image = input.sessions
    ? { ...capture.image, epoch: `${capture.image.epoch}.sessions.${input.sessions.streamGeneration}` }
    : capture.image;

  const sourceFilter = sources?.length ? new Set(sources) : null;
  const kindFilter = kinds?.length ? new Set(kinds) : null;
  const { startIndex, status } = tailReplaySelection(image, {
    since,
    sinceEpoch,
    requireEpoch: !!input.sessions && !!since,
    tailProtocol: 1,
  });

  let blocked = false;
  let pending = false;
  /** False, or a promise of it, once the client is gone or has stopped reading. */
  const send = (frame: Uint8Array): boolean | Promise<boolean> => {
    if (closed || response.destroyed || response.writableEnded) return false;
    try {
      if (response.write(frame) !== false) return true;
    } catch {
      return false;
    }
    blocked = true;
    return waitForDrain(response, drainTimeoutMs).then((outcome) => {
      blocked = false;
      if (outcome === "timeout") response.destroy?.();
      if (outcome === "drained" && pending) observe();
      return outcome === "drained" && !closed;
    });
  };

  function observe() {
    if (closed || response.destroyed || response.writableEnded) {
      cleanup();
      return;
    }
    if (blocked) {
      pending = Boolean(input.discovery);
      return;
    }
    pending = false;
    try {
      if (!input.discovery) response.write(": keepalive\n\n");
      else if (response.write(encodeSseFrame("tail.discovery", { revision: input.discovery() })) === false) {
        // An idle consumer that cannot accept an observation must reconnect
        // from its last event id. Never queue inventory frames behind it.
        cleanup();
        response.destroy?.();
      }
    } catch {
      cleanup();
    }
  }
  keepalive = (input.heartbeat ?? onTailHeartbeat)(observe);

  void (async () => {
    let lastDeliveredId: string | undefined;
    try {
      // Await only a blocked write: the replay otherwise goes out in this turn.
      if (input.discovery) unwatch = input.observeDiscovery?.(observe);
      let sent = send(encodeSseFrame("ready", {
        epoch: image.epoch,
        ...(input.discovery ? { discovery: input.discovery() } : {}),
        cursorStatus: status.cursorStatus,
        ...(sessionId ? { sessionId } : {}),
        ...(sources ? { sources } : {}),
        ...(kinds ? { kinds } : {}),
      }));
      if (sent !== true && !await sent) return;

      for (let i = startIndex; i < capture.image.entries.length; i += 1) {
        if (closed || !capture.check()) return;
        const event = capture.image.entries[i]!.event;
        if (sourceFilter && !sourceFilter.has(event.source)) continue;
        if (kindFilter && !kindFilter.has(event.kind)) continue;
        if (sessionId && !tailEventMatchesSessionRef(event.sessionId, sessionId)) continue;
        sent = send(encodeSseFrame("tail.event", event, event.id));
        if (sent !== true && !await sent) return;
        lastDeliveredId = event.id;
      }

      for (;;) {
        const item = await capture.live.next();
        if (item.done || closed || !capture.check()) break;
        const event = item.value.event;
        sent = send(liveTailFrame(event));
        if (sent !== true && !await sent) break;
        lastDeliveredId = event.id;
      }
    } catch (error) {
      if (error instanceof StreamResyncRequired && !closed) {
        writeSseFrame(response, "resync", {
          epoch: image.epoch,
          lastDeliveredId: lastDeliveredId ?? null,
        });
      }
    } finally {
      capture.close();
      cleanup();
      if (!response.destroyed && !response.writableEnded) {
        try {
          response.end();
        } catch {
          /* ignore */
        }
      }
    }
  })();
}
