import { EventEmitter } from "node:events";
import { expect, test } from "bun:test";
import type { BrokerRouteContext } from "../broker-http-route-context.js";
import { handleTailRoute } from "../broker-session-read-http-routes.js";
import { replyPageEdit } from "./page-stream.js";
import { REPLY_LIMIT, replyWindow } from "./session-replies.js";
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
    services: { brokerRepoTailService: { sessions: view, replies: view } },
  } as unknown as BrokerRouteContext)).toBe(true);
  return { response, close: () => request.emit("close") };
}

const read = "recent?projection=sessions&transcripts=true&limit=3";
const feed = "stream?projection=sessions&format=page&limit=3";

const repliesPath = "stream?projection=replies&format=page&limit=200";
const reply = (ts: number, sessionId = "one"): TailEvent => ({
  ...row(ts), sessionId, kind: "assistant", summary: "reply " + ts,
  raw: { hidden: "secret", payload: { role: "assistant" }, message: { model: "m", usage: { output_tokens: 5 } } },
});

test("only a direct reader can open the unfiltered local replies page", async () => {
  let starts = 0;
  const view = new TailSessionProjection({ seed: async () => [], subscribe: () => { starts++; return () => {}; } }, replyWindow);
  for (const transport of [null, { transport: "mesh" }, { ...local, scoped: true }, { ...local, guest: {} },
    { ...local, peer: {} }, { ...local, principal: { kind: "remote" } }]) {
    expect((await request(view, repliesPath, transport)).response.status).toBe(403);
  }
  for (const path of [repliesPath + "&nodeId=remote", repliesPath + "&sessionId=a", repliesPath + "&limit=2",
    repliesPath + "&projection=sessions", "recent?projection=replies", "stream?projection=replies"]) {
    expect((await request(view, path)).response.status).toBe(400);
  }
  expect(starts).toBe(0);
});

test("replacing one busy session sends a single edit even when it moves across 199 quiet sessions", () => {
  const full = Array.from({ length: REPLY_LIMIT }, (_, i) => reply(i, String(i)));
  expect(replyPageEdit(full, [...full])).toBeUndefined();
  const next = [...full.slice(0, 51), ...full.slice(52), reply(300, "51")];
  const edit = replyPageEdit(full, next);
  expect(edit).toMatchObject({ op: "update", remove: [51], insert: [[199, { id: "300" }]] });
  expect(JSON.stringify(edit)).not.toContain("secret");
  expect(JSON.stringify(edit).length).toBeLessThan(JSON.stringify(replyPageEdit(undefined, next)).length / 100);
});

test("one cold replay merges live replies during startup and keeps quiet sessions under a burst", async () => {
  let watches = 0, stops = 0, seeds = 0;
  let push!: (event: TailEvent) => void, finish!: (rows: TailEvent[]) => void;
  const view = new TailSessionProjection({
    seed: () => { seeds++; return new Promise(resolve => { finish = resolve; }); },
    subscribe: listener => { watches++; push = listener; return () => { stops++; }; },
  }, replyWindow);
  const a = await request(view, repliesPath);
  const b = await request(view, repliesPath, { transport: "unix-socket" });
  try {
    push(reply(4));
    expect(a.response.frames()).toEqual([]);
    finish([reply(1), reply(2, "quiet"), reply(3), row(5),
      { ...reply(6), raw: { payload: { role: "developer" } } },
      { ...reply(7), summary: "[assistant]" },
      { ...reply(8), summary: JSON.stringify({ outcome: "ok", user_authorization: "no", risk_level: "low", rationale: "skip" }) },
    ]);
    await view.read(REPLY_LIMIT, true);
    const first = a.response.frames()[0];
    expect(first.events.map((e: TailEvent) => e.id)).toEqual(["2", "4"]);
    expect(first.events[1].raw.message.model).toBe("m");
    expect(b.response.frames()[0]).toEqual(first);
    expect(a.response.data).not.toMatch(/operator|secret|prompt|developer|rationale/);
    for (let i = 0; i < 10_000; i++) push(reply(10 + i));
    push(reply(8));
    await view.read(REPLY_LIMIT, false);
    const { rows } = view.snapshot();
    expect(rows.map(e => e.id)).toEqual(["2", "10009"]);
    const count = a.response.frames().length;
    for (let i = 0; i < 120; i++) await view.read(REPLY_LIMIT, false);
    expect(a.response.frames()).toHaveLength(count);
    expect({ seeds, watches, stops }).toEqual({ seeds: 1, watches: 1, stops: 0 });
    for (let i = 0; i < REPLY_LIMIT + 1; i++) push(reply(20_000 + i, "s-" + i));
    await view.read(REPLY_LIMIT, false);
    expect(view.snapshot().rows).toHaveLength(REPLY_LIMIT);
    expect(view.snapshot().rows[0]!.sessionId).toBe("s-1");
  } finally {
    a.close();
    expect(stops).toBe(0);
    b.close();
  }
  expect(stops).toBe(1);
  expect(view.snapshot().rows).toEqual([]);
});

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
