import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { SwarmSources } from "./broker-control-stream-service.js";
import { handleTailRoute } from "./broker-session-read-http-routes.js";

function fixture() {
  const source = { active: false, absent: true, revision: "initial", attached: 0, released: 0, opened: 0, reads: 0 };
  let announce: ((value: string | null) => void) | undefined;
  const configuration = Promise.withResolvers<void>();
  const first = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<void>();
  const snapshot = { totals: { sources: 1 }, observations: [], generatedAt: 1 };
  const projection = {
    committed: () => ({ snapshot, revision: source.revision }),
    watchProjection(send: (revision: string | null) => void) {
      source.attached++;
      announce = send;
      send(source.revision);
      first.resolve();
      return () => { source.released++; announce = undefined; };
    },
  };
  const sources = new SwarmSources(15000, projection as never,
    async () => { source.reads++; return source.absent; },
    async function* files(signal) {
      source.opened++;
      const stopped = new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true }));
      try {
        yield;
        await Promise.race([configuration.promise, stopped]);
        if (!signal.aborted) yield;
      } finally { ended.resolve(); }
    },
    () => source.active);
  return {
    sources, first: first.promise, source, snapshot, ended: ended.promise,
    configure: () => { source.absent = false; configuration.resolve(); },
    updated: (stamp: string) => { source.revision = stamp; announce?.(stamp); },
  };
}

test("two readers share a single observation until a board appears", async () => {
  const f = fixture();
  const a: (string | null)[] = [], b: (string | null)[] = [];
  expect((await f.sources.read())?.revision).toBe("initial");
  const off = [a, b].map(rows => f.sources.watch(v => rows.push(v)));
  await f.first;
  expect(f.source.attached).toBe(1);
  expect(f.source.opened).toBe(1);
  const reads = f.source.reads;
  for (let i = 0; i < 40; i++) f.sources.publish();
  expect(f.source.reads).toBe(reads);
  expect(a).toEqual(Array(41).fill("initial"));
  f.updated("commit");
  expect(a.at(-1)).toBe("commit");
  expect(a).toEqual(b);
  f.configure();
  await f.ended;
  await Promise.resolve();
  expect(await f.sources.read()).toBeNull();
  expect(f.source.released).toBe(1);
  expect(b.at(-1)).toBeNull();
  f.updated("unseen");
  expect(a).toEqual(b);
  off.forEach(stop => stop());
});

test("an in-memory board prevents reusing an old snapshot even when the file has gone", async () => {
  const f = fixture();
  const values: (string | null)[] = [];
  const stop = f.sources.watch(v => values.push(v));
  await f.first;
  f.source.active = true;
  f.sources.publish();
  expect(values).toEqual(["initial", null]);
  expect(await f.sources.read()).toBeNull();
  stop();
  await f.ended;
  expect(f.source.released).toBe(1);
});

test("only the local operator observes revision frames, and access is rechecked on the next write", async () => {
  const f = fixture();
  let restricted = false;
  async function connect(query: string, kind = "local_operator", scoped = false, transport = "loopback", forwarded = false) {
    const frames: string[] = [];
    const response = Object.assign(new EventEmitter(), {
      status: 0, writableEnded: false,
      writeHead(status: number) { this.status = status; return this; },
      write(frame: string) { frames.push(frame); return true; },
      end(chunk?: string) { if (chunk) frames.push(chunk); this.writableEnded = true; this.emit("close"); },
    });
    const request = Object.assign(new EventEmitter(), {
      headers: forwarded ? { "x-openscout-forwarded-node-id": "remote" } : {},
      transportContext: { scoped, transport },
    });
    await handleTailRoute({
      method: "GET", url: new URL("http://localhost/v1/topology/snapshot?" + query), request, response,
      localCallerRefused: () => false, access: { principal: { kind }, restricted: () => restricted },
      services: { deps: { swarmSources: f.sources }, getHarnessTopologySnapshot: () => f.snapshot },
    } as never);
    return { frames, request, response };
  }
  const remote = await connect("watch=swarms", "mesh_node");
  expect(remote.response.status).toBe(403);
  const scoped = await connect("projection=swarms", "local_process", true);
  expect(scoped.response.status).toBe(403);
  expect((await connect("watch=swarms", "local_operator", false, "remote")).response.status).toBe(403);
  expect((await connect("projection=swarms", "local_process", false, "loopback", true)).response.status).toBe(403);
  expect(f.source.opened).toBe(0);
  const raw = await connect("");
  expect(raw.frames.join("")).not.toContain("revision");
  const read = await connect("projection=swarms");
  expect(read.frames.join("")).toContain("initial");
  const stream = await connect("watch=swarms");
  await f.first;
  expect(stream.frames).toHaveLength(1);
  expect(stream.frames[0]).toContain("event: swarm.sources");
  expect(stream.frames[0]).not.toContain("observations");
  restricted = true;
  f.updated("hidden");
  expect(stream.response.writableEnded).toBe(true);
  expect(stream.frames).toHaveLength(1);
  expect(f.source.released).toBe(1);
  await f.ended;
});

test("a closed downstream reader cannot block another viewer or retain upstream observation", async () => {
  const f = fixture();
  const seen: (string | null)[] = [];
  const stop = f.sources.watch(r => seen.push(r));
  await f.first;
  f.sources.watch(() => { throw Error("gone"); });
  f.updated("later");
  expect(seen).toEqual(["initial", "later"]);
  stop();
  await f.ended;
  expect(f.source.released).toBe(1);
});
