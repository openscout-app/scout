import { createHash } from "node:crypto";

import { describe, expect, test } from "bun:test";

import {
  MEMORY_RADAR_LIMITS,
  MEMORY_RADAR_SCHEMA,
  describeMemoryRadarHost,
  isMemoryRadarScope,
  memoryRadarHeaderByteLength,
  memoryRadarSha256Hex,
  mergeMemoryRadarResponses,
  normalizeMemoryRadarQuery,
  verifyRadarFetchPayload,
  type MemoryRadarHeader,
  type MemoryRadarHostReport,
  type MemoryRadarResponse,
} from "./memory-radar.js";

const NOW = 1_800_000_000_000;
const encoder = new TextEncoder();

function nodeSha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function header(overrides: Partial<MemoryRadarHeader> & { id: string }): MemoryRadarHeader {
  const payload = encoder.encode(`payload:${overrides.id}`);
  return {
    scope: "repo:example",
    kind: "concept",
    title: `Title ${overrides.id}`,
    summary: `Summary ${overrides.id}`,
    hostId: "host-a",
    trust: "agent",
    writtenAt: NOW - 60_000,
    contentSha256: nodeSha256(payload),
    bytes: payload.length,
    pointer: `radar://host-a/${overrides.id}`,
    ...overrides,
  };
}

function response(host: MemoryRadarHostReport, headers: MemoryRadarHeader[]): MemoryRadarResponse {
  return { schema: MEMORY_RADAR_SCHEMA, host, headers };
}

function live(hostId: string, digestCount: number): MemoryRadarHostReport {
  return describeMemoryRadarHost({ hostId, now: NOW, live: { digestCount } });
}

function fallback(hostId: string, digestCount: number, ageMs = 3_600_000): MemoryRadarHostReport {
  return describeMemoryRadarHost({
    hostId,
    now: NOW,
    checkpoint: { writtenAt: NOW - ageMs, digestCount },
  });
}

describe("memory radar query", () => {
  test("applies the documented defaults", () => {
    expect(normalizeMemoryRadarQuery({ scope: "repo:example" })).toEqual({
      schema: "scout.memory-radar/v1",
      scope: "repo:example",
      maxHeaders: 20,
      maxBytes: 4096,
      fanoutTimeoutMs: 400,
    });
  });

  test("caps maxHeaders at 100 and keeps the cursor", () => {
    const query = normalizeMemoryRadarQuery({
      scope: "room:standup",
      sinceCursor: "cursor-7",
      maxHeaders: 5_000,
      maxBytes: 1024,
      fanoutTimeoutMs: 250,
    });
    expect(query.maxHeaders).toBe(MEMORY_RADAR_LIMITS.maxHeadersCap);
    expect(query.sinceCursor).toBe("cursor-7");
    expect(query.maxBytes).toBe(1024);
    expect(query.fanoutTimeoutMs).toBe(250);
  });

  test("accepts only repo, workspace, role, and room scopes", () => {
    for (const scope of ["repo:a", "workspace:b", "role:reviewer", "room:c:d"]) {
      expect(isMemoryRadarScope(scope)).toBe(true);
    }
    for (const scope of ["repo:", ":x", "repo", "user:a", "", 7, undefined]) {
      expect(isMemoryRadarScope(scope)).toBe(false);
    }
    expect(() => normalizeMemoryRadarQuery({ scope: "user:a" as never })).toThrow(/scope must be one of/);
  });
});

describe("memory radar host reports", () => {
  test("a live host reports live with zero age", () => {
    expect(live("host-a", 3)).toEqual({
      hostId: "host-a",
      status: "live",
      lastSeenAt: NOW,
      ageMs: 0,
      digestCount: 3,
    });
  });

  test("a sleeping host served from its cloud checkpoint reports cloud_fallback and its age", () => {
    const report = describeMemoryRadarHost({
      hostId: "laptop",
      now: NOW,
      checkpoint: { writtenAt: NOW - 7_200_000, digestCount: 4 },
      error: "fanout timed out",
    });
    expect(report).toEqual({
      hostId: "laptop",
      status: "cloud_fallback",
      lastSeenAt: NOW - 7_200_000,
      ageMs: 7_200_000,
      digestCount: 4,
      error: "fanout timed out",
    });
  });

  test("a host with no answer and no checkpoint reports unreachable with no digests", () => {
    const report = describeMemoryRadarHost({ hostId: "gone", now: NOW });
    expect(report.status).toBe("unreachable");
    expect(report.digestCount).toBe(0);
    expect(report.ageMs).toBeUndefined();
    expect(report.lastSeenAt).toBeUndefined();
    expect(report.error).toBeTruthy();
  });

  test("the merge keeps staleness per host and never upgrades a fallback to live", () => {
    const merged = mergeMemoryRadarResponses(
      [
        response(fallback("laptop", 1, 7_200_000), [header({ id: "stale", hostId: "laptop" })]),
        response(describeMemoryRadarHost({ hostId: "gone", now: NOW }), []),
        response(live("desk", 1), [header({ id: "fresh", hostId: "desk" })]),
      ],
      { now: NOW },
    );
    expect(merged.hosts.map((host) => [host.hostId, host.status, host.ageMs])).toEqual([
      ["desk", "live", 0],
      ["gone", "unreachable", undefined],
      ["laptop", "cloud_fallback", 7_200_000],
    ]);
    expect(merged.headers.map((entry) => entry.id).sort()).toEqual(["fresh", "stale"]);
  });

  test("headers attached to an unreachable report are dropped", () => {
    const merged = mergeMemoryRadarResponses(
      [response(describeMemoryRadarHost({ hostId: "gone", now: NOW }), [header({ id: "ghost" })])],
      { now: NOW },
    );
    expect(merged.headers).toEqual([]);
    expect(merged.dropped.unreachable).toBe(1);
  });
});

describe("mergeMemoryRadarResponses", () => {
  test("deduplicates by contentSha256 and prefers the live copy over the cloud fallback", () => {
    const sha = nodeSha256(encoder.encode("shared"));
    const liveCopy = header({ id: "live-copy", hostId: "desk", contentSha256: sha, writtenAt: NOW - 9_000 });
    const cloudCopy = header({
      id: "cloud-copy",
      hostId: "laptop",
      contentSha256: sha,
      trust: "operator",
      writtenAt: NOW - 1_000,
    });
    const responses = [response(fallback("laptop", 1), [cloudCopy]), response(live("desk", 1), [liveCopy])];

    for (const ordered of [responses, [...responses].reverse()]) {
      const merged = mergeMemoryRadarResponses(ordered, { now: NOW });
      expect(merged.headers).toEqual([liveCopy]);
      expect(merged.dropped.duplicate).toBe(1);
    }
  });

  test("between copies of equal liveness, the higher trust wins", () => {
    const sha = nodeSha256(encoder.encode("shared"));
    const copies = (["agent", "operator", "receipt"] as const).map((trust) =>
      header({ id: `copy-${trust}`, hostId: `host-${trust}`, contentSha256: sha, trust }),
    );
    const merged = mergeMemoryRadarResponses(
      copies.map((copy) => response(live(copy.hostId, 1), [copy])),
      { now: NOW },
    );
    expect(merged.headers.map((entry) => entry.id)).toEqual(["copy-operator"]);
    expect(merged.dropped.duplicate).toBe(2);
  });

  test("drops entries whose expiresAt is at or before now", () => {
    const merged = mergeMemoryRadarResponses(
      [
        response(live("host-a", 4), [
          header({ id: "past", expiresAt: NOW - 1 }),
          header({ id: "boundary", expiresAt: NOW }),
          header({ id: "future", expiresAt: NOW + 1 }),
          header({ id: "forever" }),
        ]),
      ],
      { now: NOW },
    );
    expect(merged.headers.map((entry) => entry.id).sort()).toEqual(["forever", "future"]);
    expect(merged.dropped.expired).toBe(2);
  });

  test("an expired live copy does not shadow a valid fallback copy", () => {
    const sha = nodeSha256(encoder.encode("shared"));
    const merged = mergeMemoryRadarResponses(
      [
        response(live("desk", 1), [header({ id: "expired", contentSha256: sha, expiresAt: NOW - 1 })]),
        response(fallback("laptop", 1), [header({ id: "valid", hostId: "laptop", contentSha256: sha })]),
      ],
      { now: NOW },
    );
    expect(merged.headers.map((entry) => entry.id)).toEqual(["valid"]);
  });

  test("ranks trust ahead of recency, then newest first", () => {
    const merged = mergeMemoryRadarResponses(
      [
        response(live("host-a", 5), [
          header({ id: "agent-new", trust: "agent", writtenAt: NOW - 1 }),
          header({ id: "receipt-old", trust: "receipt", writtenAt: NOW - 50_000 }),
          header({ id: "operator-oldest", trust: "operator", writtenAt: NOW - 900_000 }),
          header({ id: "operator-newer", trust: "operator", writtenAt: NOW - 800_000 }),
          header({ id: "receipt-new", trust: "receipt", writtenAt: NOW - 10 }),
        ]),
      ],
      { now: NOW },
    );
    expect(merged.headers.map((entry) => entry.id)).toEqual([
      "operator-newer",
      "operator-oldest",
      "receipt-new",
      "receipt-old",
      "agent-new",
    ]);
  });

  test("enforces maxHeaders, defaulting to 20 and capping at 100", () => {
    const many = Array.from({ length: 150 }, (_, index) =>
      header({ id: `h-${String(index).padStart(3, "0")}`, title: "t", summary: "s", writtenAt: NOW - index }),
    );
    const responses = [response(live("host-a", many.length), many)];
    const big = Number.MAX_SAFE_INTEGER;

    const defaulted = mergeMemoryRadarResponses(responses, { now: NOW, maxBytes: big });
    expect(defaulted.headers).toHaveLength(20);
    expect(defaulted.truncated).toBe(true);
    expect(defaulted.dropped.overBudget).toBe(130);

    expect(mergeMemoryRadarResponses(responses, { now: NOW, maxHeaders: 3, maxBytes: big }).headers).toHaveLength(3);
    expect(mergeMemoryRadarResponses(responses, { now: NOW, maxHeaders: 999, maxBytes: big }).headers).toHaveLength(100);
  });

  test("truncates strictly to the default 4 KiB budget, keeping the top of the ranking", () => {
    const many = Array.from({ length: 60 }, (_, index) =>
      header({
        id: `h-${String(index).padStart(3, "0")}`,
        summary: "x".repeat(200),
        writtenAt: NOW - index,
      }),
    );
    const merged = mergeMemoryRadarResponses([response(live("host-a", many.length), many)], {
      now: NOW,
      maxHeaders: 100,
    });

    const serialized = merged.headers.reduce((sum, entry) => sum + memoryRadarHeaderByteLength(entry), 0);
    expect(merged.totalBytes).toBe(serialized);
    expect(serialized).toBeLessThanOrEqual(4096);
    expect(merged.headers.length).toBeGreaterThan(0);
    expect(merged.headers.length).toBeLessThan(many.length);
    expect(merged.truncated).toBe(true);
    expect(merged.dropped.overBudget).toBe(many.length - merged.headers.length);
    expect(merged.headers).toEqual(many.slice(0, merged.headers.length));

    const next = many[merged.headers.length]!;
    expect(serialized + memoryRadarHeaderByteLength(next)).toBeGreaterThan(4096);
  });

  test("the byte budget counts UTF-8 bytes and never admits a header past the limit", () => {
    const wide = header({ id: "wide", summary: "é".repeat(100), trust: "operator" });
    const small = header({ id: "small", summary: "s" });
    const cost = memoryRadarHeaderByteLength(wide);
    expect(cost).toBeGreaterThan(JSON.stringify(wide).length);

    const responses = [response(live("host-a", 2), [wide, small])];
    const exact = mergeMemoryRadarResponses(responses, { now: NOW, maxBytes: cost });
    expect(exact.headers).toEqual([wide]);
    expect(exact.totalBytes).toBe(cost);

    const short = mergeMemoryRadarResponses(responses, { now: NOW, maxBytes: cost - 1 });
    expect(short.headers).toEqual([]);
    expect(short.totalBytes).toBe(0);
    expect(short.truncated).toBe(true);
  });

  test("is pure: inputs are untouched and the result ignores response order", () => {
    const responses = [
      response(live("desk", 2), [header({ id: "a", hostId: "desk" }), header({ id: "b", trust: "receipt" })]),
      response(fallback("laptop", 1), [header({ id: "c", hostId: "laptop", trust: "operator" })]),
    ];
    const snapshot = JSON.stringify(responses);
    const forward = mergeMemoryRadarResponses(responses, { now: NOW });
    const backward = mergeMemoryRadarResponses([...responses].reverse(), { now: NOW });
    expect(JSON.stringify(responses)).toBe(snapshot);
    expect(backward).toEqual(forward);
    expect(forward.schema).toBe("scout.memory-radar/v1");
    expect(forward.truncated).toBe(false);
  });
});

describe("verifyRadarFetchPayload", () => {
  test("the built-in SHA-256 matches node:crypto across block boundaries", () => {
    expect(memoryRadarSha256Hex(new Uint8Array())).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
    for (const length of [1, 55, 56, 63, 64, 65, 119, 120, 1000, 4097]) {
      const bytes = Uint8Array.from({ length }, (_, index) => (index * 31 + 7) & 0xff);
      expect(memoryRadarSha256Hex(bytes)).toBe(nodeSha256(bytes));
    }
  });

  test("accepts a payload whose hash and size match the header", () => {
    const payload = encoder.encode("decision: ship the radar — ünïcode included");
    const entry = header({ id: "ok", contentSha256: nodeSha256(payload), bytes: payload.length });
    expect(verifyRadarFetchPayload(entry, payload)).toEqual({
      ok: true,
      contentSha256: entry.contentSha256,
      bytes: payload.length,
    });
    expect(verifyRadarFetchPayload({ ...entry, contentSha256: entry.contentSha256.toUpperCase() }, payload).ok).toBe(true);
  });

  test("fails closed when the payload was tampered with at the same length", () => {
    const payload = encoder.encode("decision: ship the radar");
    const entry = header({ id: "tamper", contentSha256: nodeSha256(payload), bytes: payload.length });
    const tampered = payload.slice();
    tampered[0] = tampered[0]! ^ 0x01;
    const result = verifyRadarFetchPayload(entry, tampered);
    expect(result).toMatchObject({ ok: false, reason: "hash_mismatch" });
  });

  test("fails closed on a stale blob whose size no longer matches", () => {
    const payload = encoder.encode("revision 1");
    const entry = header({ id: "stale", contentSha256: nodeSha256(payload), bytes: payload.length });
    const result = verifyRadarFetchPayload(entry, encoder.encode("revision 2 is longer"));
    expect(result).toMatchObject({ ok: false, reason: "size_mismatch" });
  });

  test("rejects payloads past the fetch limit before hashing", () => {
    const limit = MEMORY_RADAR_LIMITS.maxFetchPayloadBytes;
    const oversized = new Uint8Array(limit + 1);
    const entry = header({ id: "big", contentSha256: nodeSha256(oversized), bytes: oversized.length });
    expect(verifyRadarFetchPayload(entry, oversized)).toMatchObject({ ok: false, reason: "payload_too_large" });
    expect(verifyRadarFetchPayload({ ...entry, bytes: 4 }, oversized)).toMatchObject({
      ok: false,
      reason: "payload_too_large",
    });
  });

  test("rejects malformed headers", () => {
    const payload = encoder.encode("x");
    const good = { contentSha256: nodeSha256(payload), bytes: payload.length };
    expect(verifyRadarFetchPayload({ ...good, contentSha256: "abc" }, payload)).toMatchObject({
      ok: false,
      reason: "invalid_header",
    });
    expect(verifyRadarFetchPayload({ ...good, contentSha256: undefined as never }, payload)).toMatchObject({
      ok: false,
      reason: "invalid_header",
    });
    for (const bytes of [-1, 1.5, Number.NaN]) {
      expect(verifyRadarFetchPayload({ ...good, bytes }, payload)).toMatchObject({
        ok: false,
        reason: "invalid_header",
      });
    }
  });
});
