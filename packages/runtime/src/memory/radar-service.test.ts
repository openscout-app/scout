import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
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
  expect(await radar.fleetRadar({ scope, maxBytes: budget - 1 })).toMatchObject({
    scope, headers: [], totalBytes: 0, truncated: true,
  });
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

test("a radar read neither promotes legacy SQLite nor creates a durable index", () => {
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

test("escape-heavy Markdown fits the wire at 1 MiB; one extra decoded byte excludes both phases", async () => {
  const { dir, store, radar } = host("local");
  const entry = store.put({ scope, title: "Large", body: "small" });
  const file = memoryEntryFilePath(dir, scope, entry.id);
  const body = 'a\n"\t'.repeat(MEMORY_RADAR_LIMITS.maxFetchPayloadBytes / 4);
  writeFileSync(file, renderMemoryEntryMarkdown({ ...entry, body }));
  const header = radar.localRadar({ scope }).headers[0]!;
  expect(header.bytes).toBe(body.length);
  const remote = host("remote");
  const bytes = await remote.radar.fetchRadarHeader(header, { peers: [
    { nodeId: "local", get: async () => Response.json(radar.localFetch(header)) },
  ] });
  expect(new TextDecoder().decode(bytes)).toBe(body);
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
  const cancelled: string[] = [];
  let late!: (response: Response) => void;
  const hung = (nodeId: string): MemoryRadarPeer => ({ nodeId, get: async (_, signal) => {
    signal.addEventListener("abort", () => aborted.push(nodeId));
    if (nodeId === "cached") return new Response(new ReadableStream({ cancel() { cancelled.push(nodeId); } }));
    return new Promise<Response>(resolve => { late = resolve; });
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
  expect(cancelled).toEqual(["cached"]);
  late(new Response(new ReadableStream({ cancel() { cancelled.push("silent"); } })));
  await Bun.sleep(0);
  expect(cancelled).toEqual(["cached", "silent"]);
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
      start(controller) { controller.enqueue(new Uint8Array(MEMORY_RADAR_LIMITS.defaultMaxBytes + 8192 + 1)); },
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
  for (const invalid of [{ hostId: "../peer" }, { bytes: -1 }, { bytes: 0.5 }, { bytes: NaN },
    { bytes: 2 ** 21 }, { contentSha256: "g".repeat(64) }]) {
    await expect(radar.fetchRadarHeader({ ...header, ...invalid }, { peers: [
      { nodeId: invalid.hostId ?? header.hostId, get: async path => { calls.push(path); return Response.json(envelope); } },
    ] })).rejects.toThrow("Invalid or expired");
  }
  expect(calls).toHaveLength(1);
  await expect(fetch({ body: "jello" })).rejects.toThrow("hash_mismatch");
  await expect(fetch({ body: "hello!" })).rejects.toThrow("size_mismatch");
  for (const change of [{ hostId: "other" }, { scope: "room:other" }, { pointer: "else" },
    { contentSha256: "0".repeat(64) }, { bytes: 1 }, { extra: true }]) {
    await expect(fetch(change)).rejects.toThrow("envelope");
  }
  await expect(fetch({ body: "x".repeat(2 ** 21) })).rejects.toThrow();
});

test("full header budget accepts valid responses over 256 KiB, default budget refuses them", async () => {
  const { radar } = host("local");
  const remote = host("remote");
  remote.store.put({ scope, title: "Note", body: "note" });
  const report = remote.radar.localRadar({ scope });
  const template = report.headers[0]!;
  report.headers = Array.from({ length: 100 }, (_, i) => ({
    ...template, id: "id" + i, pointer: "id" + i, contentSha256: i.toString(16).padStart(64, "0"),
    title: "a".repeat(512), summary: "b".repeat(2048),
  }));
  report.host.digestCount = report.headers.length;
  expect(Buffer.byteLength(JSON.stringify(report))).toBeGreaterThan(256 * 1024);
  const peers = [{ nodeId: "remote", get: async () => Response.json(report) }];
  const full = await radar.fleetRadar({ scope, maxHeaders: 100, maxBytes: 409600 }, { peers });
  expect(full.headers).toHaveLength(100);
  expect((await radar.fleetRadar({ scope }, { peers })).hosts[1]?.status).toBe("unreachable");
});

test("an invalid expiry does not consume the first slot or advance the watermark", () => {
  const { radar, store, dir } = host("local");
  const good = store.put({ scope, title: "Valid", body: "same", trust: "inferred" });
  const bad = store.put({ scope, title: "Broken", body: "same" });
  writeFileSync(memoryEntryFilePath(dir, scope, bad.id), renderMemoryEntryMarkdown({
    ...bad, updatedAt: now + 5, ttlAt: now + 2,
  }));
  const report = radar.localRadar({ scope, maxHeaders: 1 });
  expect(report.headers.map(h => h.id)).toEqual([good.id]);
  expect(report.nextCursor).toBe(String(now));
});

test("fetch rereads same-size edits even when file timestamps did not change", async () => {
  const { dir, store, radar } = host("local");
  const entry = store.put({ scope, title: "Note", body: "before" });
  const file = memoryEntryFilePath(dir, scope, entry.id);
  utimesSync(file, new Date(now), new Date(now));
  const header = radar.localRadar({ scope }).headers[0]!;
  writeFileSync(file, renderMemoryEntryMarkdown({ ...entry, body: "edited" }));
  utimesSync(file, new Date(now), new Date(now));
  expect(radar.localFetch(header)?.body).toBe("edited");
  await expect(radar.fetchRadarHeader(header)).rejects.toThrow("envelope");
});

test("fleet samples one clock and counts only unexpired digests for live and checkpoint hosts", async () => {
  let reads = 0;
  const { radar } = host("local", () => now + reads++);
  const reports = ["live", "cached"].map(id => {
    const remote = host(id, () => now - 1000);
    remote.store.put({ scope, title: "Note", body: "old", ttlAt: now });
    return remote.radar.localRadar({ scope });
  });
  const result = await radar.fleetRadar({ scope }, {
    peers: [
      { nodeId: "live", get: async () => Response.json(reports[0]) },
      { nodeId: "cached", get: async () => new Response(null, { status: 503 }) },
    ],
    checkpointForHost: () => reports[1],
  });
  expect(reads).toBe(1);
  expect(result.headers).toEqual([]);
  expect(result.hosts).toMatchObject([
    { status: "cloud_fallback", digestCount: 0, ageMs: 1000 },
    { status: "live", digestCount: 0, lastSeenAt: now },
    { status: "live", digestCount: 0, lastSeenAt: now },
  ]);
});

test("fan-out skips self and duplicate enrollments and dials at most 64 distinct hosts", async () => {
  const { radar } = host("local");
  const calls: string[] = [];
  const peer = (nodeId: string) => ({ nodeId, get: async () => {
    calls.push(nodeId);
    return new Response(null, { status: 503 });
  } });
  const peers = [peer("local"), ...Array.from({ length: 70 }, (_, i) => [peer("n" + i), peer("n" + i)]).flat()];
  await radar.fleetRadar({ scope }, { peers });
  expect(calls).toHaveLength(64);
  expect(new Set(calls).size).toBe(64);
  expect(calls).not.toContain("local");
});
