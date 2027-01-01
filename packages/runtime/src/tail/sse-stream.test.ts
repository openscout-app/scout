import { EventEmitter } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { expect, test } from "bun:test";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "../portable-types.js";
import { ingestLiveTailEvent } from "./service.js";
import { TailSessionProjection } from "./session-projection.js";
import { serveTailSseStream } from "./sse-stream.js";
import type { TailEvent } from "./types.js";

let next = 0;
function emit(sessionId: string, summary = "line"): string {
  const id = `sse-stream-${next++}`;
  ingestLiveTailEvent({ id, ts: Date.now(), source: "claude", sessionId, pid: 1, parentPid: null, project: "p", cwd: "/p",
    harness: "scout-managed", kind: "tool", summary } as TailEvent);
  return id;
}

class FakeResponse extends EventEmitter {
  readonly chunks: Uint8Array[] = [];
  blocked = false;
  destroyed = false;
  writableEnded = false;
  writeHead(): void {}
  write(chunk: Uint8Array): boolean { this.chunks.push(chunk); return !this.blocked; }
  end(): void { this.writableEnded = true; }
  destroy(): void { this.destroyed = true; this.emit("close"); }
  drain(): void { this.blocked = false; this.emit("drain"); }
  ids(): string[] { return this.chunks.flatMap((chunk) => Buffer.from(chunk).toString("utf8").match(/^id: (.+)$/m)?.[1] ?? []); }
}

function open(sessionId: string, options: {
  blocked?: boolean; drainTimeoutMs?: number; sessions?: TailSessionProjection; since?: string; epoch?: string;
} = {}) {
  const request = Object.assign(new EventEmitter(), { headers: {} });
  const response = new FakeResponse();
  response.blocked = options.blocked ?? false;
  const url = new URL(`http://x/v1/tail/stream?sessionId=${sessionId}`);
  if (options.since) url.searchParams.set("since", options.since);
  if (options.epoch) url.searchParams.set("sinceEpoch", options.epoch);
  serveTailSseStream({
    request: request as unknown as RuntimeHttpRequestLike, response: response as unknown as RuntimeHttpResponseLike,
    url, drainTimeoutMs: options.drainTimeoutMs, sessions: options.sessions,
  });
  const ready = () => JSON.parse(Buffer.from(response.chunks[0]!).toString().match(/^data: (.+)$/m)![1]!) as {
    epoch: string; cursorStatus: string;
  };
  return { response, ready, close: () => request.emit("close") };
}

test("session cursors expire with the last reader, even when raw replay retains the line", () => {
  const id = "tail-sse-reacquire";
  const sessions = new TailSessionProjection({ subscribe: () => () => {}, seed: async () => [] });
  const since = emit(id);
  const raw = open(id);
  const first = open(id, { sessions });
  const epoch = first.ready().epoch;
  const joined = open(id, { sessions, since, epoch });
  first.close();
  const resumed = open(id, { sessions, since, epoch });
  expect(joined.ready().cursorStatus).toBe("found");
  expect(resumed.ready().cursorStatus).toBe("found");
  joined.close();
  resumed.close();
  const fresh = open(id, { sessions, since, epoch });
  const rawAgain = open(id, { since, epoch: raw.ready().epoch });
  const noEpoch = open(id, { sessions, since });
  try {
    expect(fresh.ready().cursorStatus).toBe("epoch_mismatch");
    expect(fresh.ready().epoch).not.toBe(epoch);
    expect(fresh.response.ids()).toEqual([since]);
    expect(noEpoch.ready().cursorStatus).not.toBe("found");
    expect(rawAgain.ready().cursorStatus).toBe("found");
  } finally {
    raw.close(); fresh.close(); rawAgain.close(); noEpoch.close();
  }
});

test("a replay larger than the socket buffer arrives whole and live events follow", async () => {
  const session = "tail-sse-large";
  const ids = Array.from({ length: 150 }, () => emit(session, "x".repeat(4_000)));
  const server = createServer((request, response) => serveTailSseStream({ request: request as IncomingMessage as RuntimeHttpRequestLike,
    response: response as unknown as RuntimeHttpResponseLike, url: new URL(request.url!, "http://x") }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const socket = connect((server.address() as AddressInfo).port, "127.0.0.1");
  try {
    let text = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => { text += chunk; });
    socket.write(`GET /?sessionId=${session}&limit=150 HTTP/1.1\r\nhost: x\r\n\r\n`);
    const until = async (id: string) => {
      for (let i = 0; i < 200 && !text.includes(`id: ${id}\n`); i++) await Bun.sleep(10);
    };
    await until(ids.at(-1)!);
    const live = emit(session);
    await until(live);
    expect([...text.matchAll(/^id: (.+)$/gm)].map((match) => match[1])).toEqual([...ids, live]);
  } finally {
    socket.destroy();
    server.close();
  }
});

test("a blocked subscriber resumes in order after it drains and never holds up another", async () => {
  const session = "tail-sse-slow";
  const slow = open(session), healthy = open(session);
  slow.response.blocked = true;
  const ids = Array.from({ length: 20 }, () => emit(session));
  await Bun.sleep(5);
  expect(healthy.response.ids()).toEqual(ids);
  expect(slow.response.ids()).toEqual(ids.slice(0, 1));
  slow.response.drain();
  await Bun.sleep(5);
  expect(slow.response.ids()).toEqual(ids);
  slow.close(); healthy.close();
});

test("subscribers share one encoded frame per live event", async () => {
  const session = "tail-sse-shared";
  const streams = [open(session), open(session), open(session)];
  const event = { id: emit(session, "é — frame") };
  await Bun.sleep(5);
  const frames = streams.map(({ response }) => response.chunks.at(-1));
  expect(new Set(frames).size).toBe(1);
  expect(Buffer.from(frames[0]!).toString("utf8")).toStartWith(`id: ${event.id}\nevent: tail.event\ndata: {"id":"${event.id}",`);
  for (const stream of streams) stream.close();
});

test("a subscriber that reads nothing by the deadline is disconnected", async () => {
  const session = "tail-sse-stalled";
  const { response } = open(session, { drainTimeoutMs: 10 });
  response.blocked = true;
  emit(session); emit(session);
  await Bun.sleep(40);
  expect(response.destroyed).toBe(true);
  expect(response.ids()).toHaveLength(1);
});

test("a subscriber too far behind is told to resync instead of queueing without limit", async () => {
  const session = "tail-sse-overflow";
  const { response } = open(session);
  response.blocked = true;
  const first = emit(session);
  await Bun.sleep(1);
  for (let i = 0; i < 400; i++) emit(session);
  response.drain();
  await Bun.sleep(5);
  const last = Buffer.from(response.chunks.at(-1)!).toString("utf8");
  expect(last).toStartWith("event: resync\n");
  expect(last).toContain(`"lastDeliveredId":"${first}"`);
  expect(response.writableEnded).toBe(true);
});
