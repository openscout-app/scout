import { EventEmitter } from "node:events";
import { expect, test } from "bun:test";
import type { BrokerRouteContext } from "../broker-http-route-context.js";
import { handleTailRoute } from "../broker-session-read-http-routes.js";
import { TailSessionProjection } from "./session-projection.js";
import type { TailEvent } from "./types.js";

const row = (ts: number): TailEvent => ({
  id: String(ts), ts, source: "codex", sessionId: "one", pid: 1, parentPid: null, project: "p",
  cwd: "", harness: "unattributed", kind: "user", summary: "typed", raw: { hidden: "secret" },
  prompt: { words: "operator", parts: [], harnessOnly: false },
});

class Sink extends EventEmitter {
  status = 0;
  data = "";
  blocked = false;
  ended = false;
  writeHead(status: number) { this.status = status; }
  write(chunk: Uint8Array) { this.data += Buffer.from(chunk).toString(); return !this.blocked; }
  end(body?: string) { this.ended = true; this.data += body ?? ""; }
  frames() { return this.data.split("\n").filter(x => x.startsWith("data: ")).map(s => JSON.parse(s.slice(6))); }
}

const local = { transport: "loopback" };
async function request(view: TailSessionProjection, path: string, transport: unknown = local, response = new Sink()) {
  const request = Object.assign(new EventEmitter(), { headers: {}, transportContext: transport });
  expect(await handleTailRoute({
    request, response, method: "GET", url: new URL("http://localhost/v1/tail/" + path),
    services: { brokerRepoTailService: { sessions: view } },
  } as unknown as BrokerRouteContext)).toBe(true);
  return { response, close: () => request.emit("close") };
}

const read = "recent?projection=sessions&transcripts=true&limit=3";
const feed = "stream?projection=sessions&format=page&limit=3";

test("scoped or filtered reads cannot open the local projection, and cold GET does no work", async () => {
  let starts = 0;
  const view = new TailSessionProjection({ seed: async () => [], subscribe: () => { starts++; return () => {}; } });
  for (const path of [read, feed]) {
    for (const transport of [null, { transport: "mesh" }, { ...local, scoped: true }, { ...local, guest: {} },
      { ...local, peer: {} }, { ...local, principal: { kind: "remote" } }]) {
      expect((await request(view, path, transport)).response.status).toBe(403);
    }
    expect((await request(view, path + "&sessionId=a")).response.status).toBe(400);
    expect((await request(view, path + "&nodeId=remote")).response.status).toBe(400);
  }
  const { response } = await request(view, read);
  expect(response.status).toBe(200);
  expect(JSON.parse(response.data)).toMatchObject({ state: "unavailable", events: [] });
  expect(starts).toBe(0);
});

test("two paired readers and a web seed share a producer, drop prefixes, replace late edits and close cleanly", async () => {
  let watches = 0, stops = 0, seeds = 0;
  let push!: (event: TailEvent) => void;
  const view = new TailSessionProjection({
    seed: async () => { seeds++; return [row(1), row(2), row(4)]; },
    subscribe: listener => { watches++; push = listener; return () => { stops++; }; },
  });
  const a = await request(view, feed);
  const b = await request(view, feed, { transport: "unix-socket" });
  try {
    expect(JSON.parse((await request(view, read + "&wait=1")).response.data).state).toBe("ready");
    expect(a.response.frames()[0]).toMatchObject({ revision: 1, op: "reset" });
    expect(b.response.frames()[0]).toEqual(a.response.frames()[0]);
    push(row(5.125));
    await view.read(3, false);
    expect(a.response.frames()[1]).toMatchObject({ op: "append", drop: 1, revision: 2, events: [{ id: "5.125", ts: 5 }] });
    expect(a.response.frames()[1].events).toHaveLength(1);
    push(row(3));
    await view.read(3, false);
    expect(a.response.frames()[2]).toMatchObject({ op: "reset", drop: 0, revision: 3 });
    for (let i = 0; i < 120; i++) await view.read(3, false);
    expect(a.response.frames()).toHaveLength(3);
    expect(a.response.data).not.toMatch(/operator|raw|secret|prompt/);
    expect({ watches, seeds, stops }).toEqual({ watches: 1, seeds: 1, stops: 0 });
    a.close();
    expect(stops).toBe(0);
  } finally { a.close(); b.close(); }
  expect(stops).toBe(1);
});

test("a slow reader gets just the latest page when it drains, with no unbounded queue", async () => {
  let push!: (event: TailEvent) => void;
  const view = new TailSessionProjection({
    seed: async () => [row(1)], subscribe: listener => { push = listener; return () => {}; },
  });
  const sink = new Sink();
  sink.blocked = true;
  const { close } = await request(view, feed, local, sink);
  try {
    await view.read(3, true);
    for (let i = 2; i <= 15; i++) { push(row(i)); await view.read(3, false); }
    expect(sink.frames()).toHaveLength(1);
    sink.blocked = false;
    sink.emit("drain");
    await Promise.resolve();
    expect(sink.frames()).toHaveLength(2);
    expect(sink.frames()[1].events.map((e: TailEvent) => e.ts)).toEqual([13, 14, 15]);
  } finally { close(); }
});
