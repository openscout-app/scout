import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "../portable-types.js";
import { encodeSseFrame, onTailHeartbeat, waitForDrain } from "../sse-wire.js";
import { isTailNoiseEvent } from "./display.js";
import { sessionSummary, TAIL_PAGE_LIMIT } from "./session-summary.js";
import type { TailSessionProjection } from "./session-projection.js";
import type { TailEvent } from "./types.js";

/** Match the existing paired Tail read. Never forward provider records, prompt
 * parts or new fields implicitly. The wire order is oldest first. */
function displayRow(row: TailEvent) {
  const { id, ts, source, sessionId, pid, parentPid, project, cwd, harness, kind, summary } = row;
  return { id, ts: Math.trunc(ts), source, sessionId, pid, parentPid: parentPid ?? null, project, cwd, harness, kind, summary };
}

// Only direct local readers of the replies projection can receive these
// compact fields. Keep the narrower paired stream's wire contract unchanged.
function replyRow(row: TailEvent) {
  const { model, heartbeat, raw } = sessionSummary(row);
  return { ...displayRow(row), model, heartbeat, raw };
}

function displayPage(rows: TailEvent[], limit: number) {
  const page: TailEvent[] = [];
  for (let i = rows.length - 1; i >= 0 && page.length < limit; i--) {
    const row = rows[i]!;
    if (!isTailNoiseEvent(row)) page.push(row);
  }
  return page.reverse();
}

/** Drop an old prefix, retain the overlap and append the new suffix. A late
 * insertion or a new connection gets a bounded replacement instead. */
export function tailPageEdit(previous: TailEvent[] | undefined, next: TailEvent[]) {
  if (previous && next.length) {
    const start = previous.indexOf(next[0]!);
    const overlap = previous.length - start;
    if (start >= 0 && overlap <= next.length && previous.every((row, i) => i < start || next[i - start] === row)) {
      if (!start && next.length === previous.length) return;
      return { op: "append", drop: start, events: next.slice(overlap).map(displayRow) };
    }
  }
  if (previous?.length === 0 && next.length === 0) return;
  return { op: "reset", drop: 0, events: next.map(displayRow) };
}

// The latest reply changes in place on almost every active turn. Index
// retained rows by identity so replacing one reply never resends 199 peers.
// Apply removals from the end and insertions from the front.
export function replyPageEdit(previous: TailEvent[] | undefined, next: TailEvent[]) {
  if (!previous) return { op: "reset", events: next.map(replyRow) };
  const before = new Set(previous), after = new Set(next);
  const remove: number[] = [];
  const insert: [number, ReturnType<typeof replyRow>][] = [];
  for (let i = previous.length - 1; i >= 0; i--) if (!after.has(previous[i]!)) remove.push(i);
  next.forEach((row, i) => {
    if (!before.has(row)) insert.push([i, replyRow(row)]);
  });
  if (remove.length || insert.length) return { op: "update", remove, insert };
}

/** A page subscriber holds one writer lease and at most one pending reread.
 * No history scans, file watches or per-subscriber event queues. */
export function serveTailPage(
  request: RuntimeHttpRequestLike, response: RuntimeHttpResponseLike,
  view: TailSessionProjection, requested: number, format: "paired" | "replies" = "paired",
) {
  const limit = Math.max(1, Math.min(requested, TAIL_PAGE_LIMIT)); // paired Tail contract
  let closed = false, blocked = false, dirty = false;
  let revision = 0;
  let previous: TailEvent[] | undefined;
  let heartbeat: (() => void) | undefined;
  let release: (() => void) | undefined;
  const close = () => {
    if (closed) return;
    closed = true;
    heartbeat?.();
    release?.();
    if (!response.destroyed && !response.writableEnded) response.end();
  };
  function send(change: object) {
    if (closed || response.destroyed || response.writableEnded) return close();
    try {
      if (response.write(encodeSseFrame("tail.page", { ...change, revision })) !== false) return;
      blocked = true;
      // The same drain deadline as the existing tail stream.
      void waitForDrain(response, 30_000).then(outcome => {
        blocked = false;
        if (outcome === "timeout") response.destroy?.();
        if (outcome !== "drained") return close();
        if (dirty) update();
      });
    } catch { close(); }
  }
  function update() {
    if (closed) return;
    if (blocked) { dirty = true; return; }
    dirty = false;
    const { state, rows } = view.snapshot();
    if (state === "unavailable") return close();
    if (state === "refreshing") return;
    const next = displayPage(rows, limit);
    const change = format === "replies" ? replyPageEdit(previous, next) : tailPageEdit(previous, next);
    if (!change) return;
    previous = next;
    revision++;
    send(change);
  }
  response.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store, no-transform", "x-accel-buffering": "no", "x-scout-tail-page": "1",
    ...(format === "replies" ? { "x-scout-reply-page": "1" } : {}),
  });
  request.on("close", close);
  response.on("close", close);
  release = view.watch(update);
  heartbeat = onTailHeartbeat(() => {
    if (!blocked && previous) send({ op: "pulse", drop: 0, events: [] });
  });
  update();
}
