import { required } from "../shared/errors.ts";
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MEMORY_RADAR_SCHEMA, memoryRadarHeaderByteLength, type MemoryRadarHeader } from "@openscout/protocol";
import { MemoryRadarService } from "@openscout/runtime/memory";
import { fetchLocalFleetMemoryRadar, renderMemoryRadar } from "./memory-radar.ts";

const scope = "repo:org/demo";
const header: MemoryRadarHeader = {
  scope, hostId: "local", id: "mem_1", pointer: "mem_1", title: "Café", summary: "", kind: "concept",
  trust: "receipt", writtenAt: 12, bytes: 42, contentSha256: "a".repeat(64),
};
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
  rmSync(required(env.OPENSCOUT_HOME, "env"), { recursive: true, force: true });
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

test("rejects untrusted fields, duplicate hosts, dishonest budgets and unsafe cursors", async () => {
  const host = { hostId: "local", status: "live", digestCount: 1 };
  const totalBytes = memoryRadarHeaderByteLength(header);
  const valid = { schema: MEMORY_RADAR_SCHEMA, scope, headers: [header], hosts: [host], truncated: false, totalBytes };
  const proto = { ["__proto__"]: { unsafe: true } };
  for (const patch of [
    proto, { rawBody: "hidden" }, { hosts: [{ ...host, ...proto }] }, { hosts: [{ ...host, body: "hidden" }] },
    { hosts: [{ ...host, error: "error\n" }] }, { hosts: [{ ...host, ageMs: -1 }] },
    { hosts: [{ ...host, lastSeenAt: 8_640_000_000_000_001 }] },
    { hosts: [host, { ...host, status: "unreachable" }] },
    { hosts: Array.from({ length: 66 }, (_, i) => ({ ...host, hostId: i ? "host" + i : "local" })) },
    { truncated: true, nextCursor: "13" }, { totalBytes: totalBytes - 1 }, { totalBytes: totalBytes + 1 },
  ]) {
    respond = () => Response.json({ ...valid, ...patch });
    await expect(fetchLocalFleetMemoryRadar({ scope }, { env })).rejects.toThrow("Invalid fleet memory radar response");
  }
  respond = () => Response.json(valid);
  await expect(fetchLocalFleetMemoryRadar({ scope, maxBytes: totalBytes - 1 }, { env })).rejects.toThrow("Invalid fleet");
  expect(await fetchLocalFleetMemoryRadar({ scope, maxBytes: totalBytes }, { env })).toMatchObject({
    headers: [header], hosts: [host], bytes: totalBytes,
  });
});

test("rejects malformed headers even when their byte totals match", async () => {
  for (const patch of [
    { ["__proto__"]: {} }, { rawBody: "private" }, { pointer: "" }, { pointer: "dir/file" },
    { pointer: "https://example.test" }, { pointer: ".." }, { id: "constructor" }, { hostId: "other" },
    { scope: "room:other" }, { trust: "admin" }, { kind: "custom" }, { revision: -1 }, { title: "  " },
    { title: "note\x1b" }, { summary: undefined }, { summary: "\u009b" }, { summary: "a".repeat(2049) },
    { summary: "雪".repeat(1500) }, { expiresAt: header.writtenAt }, { writtenAt: 8_640_000_000_000_001 },
    { bytes: 1_048_577 }, { contentSha256: "G".repeat(64) },
  ]) {
    const bad = { ...header, ...patch };
    respond = () => Response.json({
      schema: MEMORY_RADAR_SCHEMA, scope, headers: [bad], totalBytes: Buffer.byteLength(JSON.stringify(bad)),
      truncated: false, hosts: [{ hostId: "local", status: "live", digestCount: 1 }],
    });
    await expect(fetchLocalFleetMemoryRadar({ scope, maxBytes: 8192 }, { env })).rejects.toThrow("Invalid fleet");
  }
});

test("renderMemoryRadar strips ANSI, OSC, C1, line breaks and bidirectional controls independently of validation", () => {
  const hostId = "one\x1b]0;hidden\x07\u061c\u200e\u200f\u2066\u2069";
  const text = renderMemoryRadar({
    scope, bytes: 300, maxBytes: 500, truncated: false,
    hosts: [{ hostId, status: "live", digestCount: 1 }],
    headers: [{ ...header, hostId, title: "\x1b[31mNote\x1b[0m\u009b2J\nnext\u2028line\u2029\u202e" }],
  });
  expect(text.split("\n")).toHaveLength(3);
  expect(text).toContain("host=one live");
  expect(text).toContain("hostId=one  Note next line");
  expect(text).not.toMatch(/hidden|[\x00-\x09\x0b-\x1f\x7f-\x9f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/);
});
