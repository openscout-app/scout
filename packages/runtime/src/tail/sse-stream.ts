import { StreamResyncRequired } from "../bounded-event-iterable.js";
import { writeSseFrame } from "../broker-control-stream-service.js";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "../portable-types.js";
import { tailEventMatchesSessionRef } from "./recent-filter.js";
import { attachTailReplay } from "./service.js";
import { tailReplaySelection } from "./wire-contract.js";

const DEFAULT_TAIL_SSE_LIMIT = 200;
const MAX_TAIL_SSE_LIMIT = 500;
const TAIL_SSE_KEEPALIVE_MS = 15_000;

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

function writeSseTailEvent(
  response: RuntimeHttpResponseLike,
  eventId: string,
  payload: unknown,
): boolean {
  if (response.destroyed || response.writableEnded) return false;
  try {
    const frame = `id: ${eventId}\nevent: tail.event\ndata: ${JSON.stringify(payload)}\n\n`;
    return response.write(frame) !== false;
  } catch {
    return false;
  }
}

/**
 * Scoped HTTP SSE stream over the runtime's live tail firehose.
 * Supports filtering by `sessionId`, `sources`, and `kinds` plus cursor resume
 * via `?since=` / `Last-Event-ID` and `?sinceEpoch=`.
 */
export function serveTailSseStream(input: {
  request: RuntimeHttpRequestLike;
  response: RuntimeHttpResponseLike;
  url: URL;
}): void {
  const { request, response, url } = input;
  const sources = parseCsvList(url, "sources", "source");
  const kinds = parseCsvList(url, "kinds", "kind");
  const sessionId = url.searchParams.get("sessionId")?.trim() || undefined;
  const since = url.searchParams.get("since")?.trim() || headerLastEventId(request);
  const sinceEpoch = url.searchParams.get("sinceEpoch")?.trim() || undefined;
  const limit = parseLimit(url);

  const controller = new AbortController();
  let closed = false;
  let keepalive: ReturnType<typeof setInterval> | null = null;

  const cleanup = () => {
    if (closed) return;
    closed = true;
    if (keepalive) {
      clearInterval(keepalive);
      keepalive = null;
    }
    controller.abort();
  };

  request.on("close", cleanup);
  response.on?.("close", cleanup);

  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });

  const capture = attachTailReplay({
    limit,
    sources,
    kinds,
    sessionId,
    signal: controller.signal,
  });

  const sourceFilter = sources?.length ? new Set(sources) : null;
  const kindFilter = kinds?.length ? new Set(kinds) : null;
  const { startIndex, status } = tailReplaySelection(capture.image, {
    since,
    sinceEpoch,
    tailProtocol: 1,
  });

  if (!writeSseFrame(response, "ready", {
    epoch: capture.image.epoch,
    cursorStatus: status.cursorStatus,
    ...(sessionId ? { sessionId } : {}),
    ...(sources ? { sources } : {}),
    ...(kinds ? { kinds } : {}),
  })) {
    capture.close();
    cleanup();
    return;
  }

  let lastDeliveredId: string | undefined;
  for (let i = startIndex; i < capture.image.entries.length; i += 1) {
    if (closed || !capture.check()) {
      capture.close();
      cleanup();
      return;
    }
    const event = capture.image.entries[i]!.event;
    if (sourceFilter && !sourceFilter.has(event.source)) continue;
    if (kindFilter && !kindFilter.has(event.kind)) continue;
    if (sessionId && !tailEventMatchesSessionRef(event.sessionId, sessionId)) continue;
    if (!writeSseTailEvent(response, event.id, event)) {
      capture.close();
      cleanup();
      return;
    }
    lastDeliveredId = event.id;
  }

  keepalive = setInterval(() => {
    if (closed || response.destroyed || response.writableEnded) {
      cleanup();
      return;
    }
    try {
      response.write(": keepalive\n\n");
    } catch {
      cleanup();
    }
  }, TAIL_SSE_KEEPALIVE_MS);
  keepalive.unref?.();

  void (async () => {
    try {
      for (;;) {
        const item = await capture.live.next();
        if (item.done || closed || !capture.check()) break;
        const event = item.value.event;
        if (!writeSseTailEvent(response, event.id, event)) break;
        lastDeliveredId = event.id;
      }
    } catch (error) {
      if (error instanceof StreamResyncRequired && !closed) {
        writeSseFrame(response, "resync", {
          epoch: capture.image.epoch,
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
