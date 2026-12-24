import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MEMORY_RADAR_SCHEMA } from "@openscout/protocol";
import { MemoryRadarService } from "@openscout/runtime/memory";
import { fetchLocalFleetMemoryRadar } from "./memory-radar.ts";

const scope = "repo:org/demo";
const calls: string[] = [];
let env: NodeJS.ProcessEnv;
let respond: () => Response | Promise<Response>;
let server: ReturnType<typeof Bun.serve>;

beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "radar-"));
  const unix = join(dir, "r.sock");
  env = { OPENSCOUT_HOME: dir, OPENSCOUT_BROKER_URL: " http://127.0.0.1:1 ", OPENSCOUT_BROKER_SOCKET_PATH: unix };
  calls.length = 0;
  respond = () => new Response(null, { status: 500 });
  server = Bun.serve({ unix, fetch(request) {
    const url = new URL(request.url);
    calls.push(`${request.method} ${url.pathname}${url.search}`);
    return respond();
  } });
});

afterEach(() => {
  server.stop(true);
  rmSync(env.OPENSCOUT_HOME!, { recursive: true, force: true });
});

test("rejects unsafe scopes, cursors and non-local origins before transport selection", async () => {
  for (const invalid of ["operator", "project:demo", "room:../notes", "role:a/b", "repo:a&scope=room:b"]) {
    await expect(fetchLocalFleetMemoryRadar({ scope: invalid }, { env })).rejects.toThrow("scope");
  }
  for (const sinceCursor of ["", "-1", "1.5", "9007199254740992"]) {
    await expect(fetchLocalFleetMemoryRadar({ scope, sinceCursor }, { env })).rejects.toThrow("cursor");
  }
  for (const url of ["not a URL", "https://example.test", "http://localhost@remote.test", "http://localhost/path"]) {
    await expect(fetchLocalFleetMemoryRadar({ scope }, { env: { ...env, OPENSCOUT_BROKER_URL: url } }))
      .rejects.toThrow("requires a local runtime");
  }
  expect(calls).toEqual([]);
});

test("serializes only supplied parameters and accepts the runtime's actual merged response", async () => {
  const radar = new MemoryRadarService({ hostId: "local", env });
  const query = { scope, sinceCursor: "0", maxHeaders: 2, maxBytes: 500, fanoutTimeoutMs: 100 } as const;
  try {
    respond = async () => Response.json(await radar.fleetRadar(query));
    expect(await fetchLocalFleetMemoryRadar(query, { env })).toMatchObject({
      scope, bytes: 0, maxBytes: 500, truncated: false, headers: [], hosts: [{ hostId: "local", status: "live" }],
    });
    await fetchLocalFleetMemoryRadar({ scope }, { env });
    expect(calls).toEqual([
      "GET /v1/memory/radar?scope=repo%3Aorg%2Fdemo&sinceCursor=0&maxHeaders=2&maxBytes=500&fanoutTimeoutMs=100",
      "GET /v1/memory/radar?scope=repo%3Aorg%2Fdemo",
    ]);
  } finally { radar.close(); }
});

test("reports HTTP failures without reflecting the response body, following redirects or retrying", async () => {
  for (const [status, message] of [
    [400, "Invalid fleet memory radar query"], [401, "local operator access"], [403, "local operator access"],
    [404, "does not support"], [503, "HTTP 503"], [302, "HTTP 302"],
  ] as const) {
    respond = () => new Response("private", { status, headers: { location: "/other" } });
    await expect(fetchLocalFleetMemoryRadar({ scope }, { env })).rejects.toThrow(message);
  }
  expect(calls).toHaveLength(6);
  respond = () => new Promise(() => {});
  await expect(fetchLocalFleetMemoryRadar({ scope }, { env, timeoutMs: 25 })).rejects.toThrow("unreachable");
});

test("rejects malformed or mismatched merges and stale reports with no age", async () => {
  const host = { hostId: "local", status: "live", digestCount: 0 };
  const valid = { schema: MEMORY_RADAR_SCHEMA, scope, headers: [], hosts: [host], truncated: false, totalBytes: 0 };
  for (const patch of [
    { schema: "unknown" }, { scope: "room:other" }, { scope: undefined }, { headers: null }, { hosts: {} },
    { headers: [null] }, { hosts: [{ ...host, status: "cloud_fallback" }] }, { hosts: [{ ...host, status: "unknown" }] },
  ]) {
    respond = () => Response.json({ ...valid, ...patch });
    await expect(fetchLocalFleetMemoryRadar({ scope }, { env })).rejects.toThrow("Invalid fleet memory radar response");
  }
});
