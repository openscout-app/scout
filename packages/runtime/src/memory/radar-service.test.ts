import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  MEMORY_RADAR_LIMITS, MEMORY_RADAR_SCHEMA, memoryRadarHeaderByteLength,
  memoryRadarPayloadBytes, verifyRadarFetchPayload,
} from "@openscout/protocol";
import { MemoryRadarService, radarQuery, type MemoryRadarPeer } from "./radar-service.js";
import { MemoryStore, memoryEntryFilePath, renderMemoryEntryMarkdown } from "./store.js";

const scope = "repo:org/library";
const now = 1_750_000_000_000;
const cleanup: (() => void)[] = [];
afterEach(() => { while (cleanup.length) cleanup.pop()!(); });

function host(hostId: string, clock = () => now) {
  const dir = mkdtempSync(join(tmpdir(), "radar-"));
  const env = { OPENSCOUT_MEMORY_DIR: dir, OPENSCOUT_MEMORY_DB: join(dir, "cache.sqlite") };
  const store = new MemoryStore({ memoryDir: dir, path: ":memory:", now: clock });
  const radar = new MemoryRadarService({ hostId, now: clock, env });
  cleanup.push(() => { radar.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, store, radar };
}

test("local radar ranks only active, shareable headers and serves the exact scoped canonical body", async () => {
  let time = now;
  const { radar, store } = host("local", () => time);
  for (const hidden of ["operator", "project:library"]) {
    const privateEntry = store.put({ scope: hidden, title: "local", body: "private" });
    expect(() => radar.localRadar({ scope: hidden as never })).toThrow();
    expect(radar.localFetch({ scope: hidden, pointer: privateEntry.id })).toBeNull();
    expect(radar.localFetch({ scope, pointer: privateEntry.id })).toBeNull();
  }
  const put = (body: string) => store.put({ scope, title: "Note", body });
  const expired = store.put({ scope, title: "Expired", body: "expired", ttlAt: now + 1 });
  const forgotten = put("forgotten");
  const old = put("old");
  const body = "  café 🐾\r\nend\n";
  const { entry } = store.supersede(old.id, { title: "Replacement", body });
  time++;
  const other = store.put({ scope, title: "Pinned", body: "other", trust: "inferred", pinned: true });
  store.forget(forgotten.id);
  const report = radar.localRadar({ scope });
  expect(report.schema).toBe(MEMORY_RADAR_SCHEMA);
  expect(report.host).toEqual({ hostId: "local", status: "live", digestCount: 2, lastSeenAt: time, ageMs: 0 });
  expect(report.headers.map(h => h.pointer)).toEqual([entry.id, other.id]);
  const bytes = memoryRadarPayloadBytes(body);
  const first = report.headers[0]!;
  expect(first).toMatchObject({ trust: "operator", bytes: bytes.length, contentSha256: createHash("sha256").update(bytes).digest("hex") });
  expect(JSON.stringify(report)).not.toContain("café");
  expect(report.headers[1]!.trust).toBe("agent");
  expect(radar.localRadar({ scope, maxHeaders: 1 }).headers).toEqual([first]);
  const budget = memoryRadarHeaderByteLength(first);
  expect(radar.localRadar({ scope, maxBytes: budget }).headers).toEqual([first]);
  expect(radar.localRadar({ scope, maxBytes: budget - 1 }).headers).toEqual([]);
  expect(radar.localRadar({ scope, sinceCursor: String(now) }).headers).toEqual([report.headers[1]!]);
  expect(radar.localRadar({ scope, sinceCursor: report.nextCursor }).headers).toEqual([]);
  for (const pointer of [expired.id, forgotten.id, old.id, "../entry", "https://example.test"]) {
    expect(radar.localFetch({ scope, pointer })).toBeNull();
  }
  expect(radar.localFetch({ scope: "workspace:other", pointer: entry.id })).toBeNull();
  expect(radar.localFetch(first)?.body).toBe("  café 🐾\nend\n");
  expect(verifyRadarFetchPayload(first, await radar.fetchRadarHeader(first)).ok).toBe(true);
  await expect(radar.fetchRadarHeader({ ...first, contentSha256: "0".repeat(64) })).rejects.toThrow();
  store.forget(entry.id);
  expect(radar.localFetch(first)).toBeNull();
});

test("an observe read neither promotes legacy SQLite nor creates a durable index", () => {
  const { dir, radar } = host("local");
  const legacy = new MemoryStore({ path: join(dir, "memory.sqlite"), memoryDir: null });
  try {
    legacy.put({ scope, title: "Legacy", body: "not yet exported" });
  } finally { legacy.close(); }
  expect(radar.localRadar({ scope }).headers).toEqual([]);
  for (const file of ["entries", "cache.sqlite", "legacy-migration.json"]) {
    expect(existsSync(join(dir, file))).toBe(false);
  }
});

test("hand-edited Markdown at the payload limit is readable, one extra byte excludes both phases", () => {
  const { dir, store, radar } = host("local");
  const entry = store.put({ scope, title: "Large", body: "small" });
  const file = memoryEntryFilePath(dir, scope, entry.id);
  const body = "a".repeat(MEMORY_RADAR_LIMITS.maxFetchPayloadBytes);
  writeFileSync(file, renderMemoryEntryMarkdown({ ...entry, body }));
  expect(radar.localFetch({ scope, pointer: entry.id })?.bytes).toBe(body.length);
  writeFileSync(file, renderMemoryEntryMarkdown({ ...entry, body: body + "x" }));
  expect(radar.localRadar({ scope }).headers).toEqual([]);
  expect(radar.localFetch({ scope, pointer: entry.id })).toBeNull();
});

test("fleet queries run in parallel, time out through the body and report checkpoint age at read time", async () => {
  const { radar, store } = host("home");
  store.put({ scope, title: "Home", body: "here" });
  const live = host("live");
  live.store.put({ scope, title: "Live", body: "there", trust: "receipt" });
  const cached = host("cached", () => now - 1200);
  cached.store.put({ scope, title: "Cached", body: "before" });
  const saved = cached.radar.localRadar({ scope });
  const aborted: string[] = [];
  const hung = (nodeId: string): MemoryRadarPeer => ({ nodeId, get: async (_, signal) => {
    signal.addEventListener("abort", () => aborted.push(nodeId));
    if (nodeId === "cached") return new Response(new ReadableStream({}));
    return new Promise<Response>(() => {});
  } });
  const calls: string[] = [];
  const result = await radar.fleetRadar({ scope, fanoutTimeoutMs: 50 }, {
    peers: [hung("silent"), hung("cached"), { nodeId: "live", get: async path => {
      calls.push(path);
      return Response.json(live.radar.localRadar({ scope }));
    } }],
    checkpointForHost: id => id === "cached" ? saved : undefined,
  });
  expect(radarQuery({ scope }).fanoutTimeoutMs).toBe(400);
  expect(radarQuery({ scope, fanoutTimeoutMs: 60000 }).fanoutTimeoutMs).toBe(5000);
  expect(calls).toEqual(["/v1/mesh/memory/radar?scope=repo%3Aorg%2Flibrary&maxHeaders=20&maxBytes=4096"]);
  expect(aborted.sort()).toEqual(["cached", "silent"]);
  expect(result.hosts).toMatchObject([
    { hostId: "cached", status: "cloud_fallback", ageMs: 1200, lastSeenAt: now - 1200 },
    { hostId: "home", status: "live" }, { hostId: "live", status: "live" },
    { hostId: "silent", status: "unreachable", digestCount: 0 },
  ]);
  expect(result.headers.map(h => h.hostId)).toEqual(["home", "cached", "live"]);
});

test("forged reports and oversized responses cannot displace a live host or reach JSON decoding", async () => {
  const { radar, store } = host("home");
  store.put({ scope, title: "Home", body: "safe" });
  const report = radar.localRadar({ scope });
  let cancelled = false;
  const result = await radar.fleetRadar({ scope }, { peers: [
    { nodeId: "forged", get: async () => Response.json(report) },
    { nodeId: "mismatch", get: async () => Response.json({ ...report, host: { ...report.host, hostId: "mismatch" } }) },
    { nodeId: "large", get: async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(256 * 1024 + 1)); },
      cancel() { cancelled = true; },
    })) },
  ] });
  expect(cancelled).toBe(true);
  expect(result.headers).toEqual(report.headers);
  expect(result.hosts.filter(h => h.status === "unreachable").map(h => h.hostId)).toEqual(["forged", "large", "mismatch"]);
});

test("selective fetch binds the peer, scope, pointer, length and digest and verifies actual bytes", async () => {
  const { radar } = host("home");
  const live = host("live");
  live.store.put({ scope, title: "Live", body: "hello" });
  const header = live.radar.localRadar({ scope }).headers[0]!;
  const envelope = live.radar.localFetch(header)!;
  const calls: string[] = [];
  const fetch = (overrides = {}) => radar.fetchRadarHeader(header, { peers: [
    { nodeId: "live", get: async path => {
      calls.push(path);
      return Response.json({ ...envelope, ...overrides });
    } },
  ] });
  expect(await fetch()).toEqual(memoryRadarPayloadBytes("hello"));
  expect(calls).toEqual([`/v1/mesh/memory/fetch?scope=repo%3Aorg%2Flibrary&pointer=${header.pointer}`]);
  await expect(radar.fetchRadarHeader(header)).rejects.toThrow();
  await expect(fetch({ body: "jello" })).rejects.toThrow("hash_mismatch");
  await expect(fetch({ body: "hello!" })).rejects.toThrow("size_mismatch");
  for (const change of [{ hostId: "other" }, { scope: "room:other" }, { pointer: "else" },
    { contentSha256: "0".repeat(64) }, { bytes: 1 }, { extra: true }]) {
    await expect(fetch(change)).rejects.toThrow("envelope");
  }
  await expect(fetch({ body: "x".repeat(2 ** 21) })).rejects.toThrow();
});
