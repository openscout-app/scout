/**
 * Fleet Memory Radar wire protocol (`scout.memory-radar/v1`).
 *
 * The radar is on demand and has two phases:
 *
 * 1. Catch-up. A caller fans a {@link MemoryRadarQuery} out to the fleet. Each
 *    host answers with a {@link MemoryRadarResponse}: a host report and a list
 *    of small headers. A host that cannot answer live is served from its cloud
 *    catch-up checkpoint and must say so. {@link mergeMemoryRadarResponses}
 *    merges the answers into one ranked, budgeted list.
 * 2. Selective fetch. The caller follows the `pointer` of the headers it wants
 *    and checks each payload with {@link verifyRadarFetchPayload}.
 *
 * Everything here is pure: no I/O, no clock, no platform crypto.
 */

import type { ClueTrust } from "./clue.js";
import type { MemoryProposalScope } from "./memory-proposal.js";

export const MEMORY_RADAR_SCHEMA = "scout.memory-radar/v1" as const;

export const MEMORY_RADAR_LIMITS = {
  defaultMaxHeaders: 20,
  maxHeadersCap: 100,
  defaultMaxBytes: 4096,
  maxHeaderBytes: 4096,
  clockSkewMs: 5 * 60 * 1000,
  defaultFanoutTimeoutMs: 400,
  maxFanoutTimeoutMs: 30_000,
  /** Upper bound on a phase 2 payload, whatever the header claims. */
  maxFetchPayloadBytes: 1024 * 1024,
} as const;

export const MEMORY_RADAR_SCOPE_KINDS = ["repo", "workspace", "role", "room"] as const;
export type MemoryRadarScopeKind = (typeof MEMORY_RADAR_SCOPE_KINDS)[number];
/** Operator memory is local. A legacy project is not necessarily a repository. */
export type MemoryRadarScope = MemoryProposalScope;

export type MemoryRadarHostStatus = "live" | "cloud_fallback" | "unreachable";
export type MemoryRadarKind = "concept" | "clue" | "decision" | "summary";
export type MemoryRadarTrust = ClueTrust;
export type MemoryRadarStoreTrust = "explicit" | "receipt" | "inferred";

/** Label conversion only. Neither direction verifies authorship or grants authority. */
export function memoryRadarTrustFromStore(trust: MemoryRadarStoreTrust): MemoryRadarTrust {
  switch (trust) {
    case "explicit": return "operator";
    case "receipt": return "receipt";
    case "inferred": return "agent";
    default: throw new Error("Invalid stored memory trust");
  }
}

export function memoryRadarTrustToStore(trust: MemoryRadarTrust): MemoryRadarStoreTrust {
  switch (trust) {
    case "operator": return "explicit";
    case "receipt": return "receipt";
    case "agent": return "inferred";
    default: throw new Error("Invalid radar trust");
  }
}

export interface MemoryRadarQuery {
  scope: MemoryRadarScope;
  /** Opaque cursor from an earlier response. Only newer entries are wanted. */
  sinceCursor?: string;
  maxHeaders?: number;
  maxBytes?: number;
  fanoutTimeoutMs?: number;
}

export interface NormalizedMemoryRadarQuery {
  schema: typeof MEMORY_RADAR_SCHEMA;
  scope: MemoryRadarScope;
  sinceCursor?: string;
  maxHeaders: number;
  maxBytes: number;
  fanoutTimeoutMs: number;
}

/**
 * How one host took part in a catch-up. Staleness is reported, never hidden:
 * a host answered from its cloud checkpoint is `cloud_fallback` with `ageMs`,
 * and a host with no live answer and no checkpoint is `unreachable`.
 */
export interface MemoryRadarHostReport {
  hostId: string;
  status: MemoryRadarHostStatus;
  /** Epoch milliseconds of the last direct contact or checkpoint. */
  lastSeenAt?: number;
  /** Age of the data served for this host, in milliseconds. */
  ageMs?: number;
  digestCount: number;
  error?: string;
}

export interface MemoryRadarHeader {
  id: string;
  scope: MemoryRadarScope;
  kind: MemoryRadarKind;
  title: string;
  summary: string;
  hostId: string;
  revision?: number;
  trust: MemoryRadarTrust;
  /** Epoch milliseconds. */
  writtenAt: number;
  /** Epoch milliseconds. The entry is dropped once `expiresAt <= now`. */
  expiresAt?: number;
  /** Lowercase hex SHA-256 of memoryRadarPayloadBytes(body), never the entry file. */
  contentSha256: string;
  /** Byte length of the payload behind `pointer`. */
  bytes: number;
  /** Opaque host-local token for phase 2, never a path or URL. */
  pointer: string;
}

export interface MemoryRadarResponse {
  schema: typeof MEMORY_RADAR_SCHEMA;
  host: MemoryRadarHostReport;
  headers: MemoryRadarHeader[];
  nextCursor?: string;
}

export interface MemoryRadarMergeOptions {
  /** Exact scope from the authenticated request, never inferred from a peer. */
  scope: MemoryRadarScope;
  /** Epoch milliseconds. Supplied by the caller so the merge stays pure. */
  now: number;
  maxHeaders?: number;
  maxBytes?: number;
}

export interface MemoryRadarMergeResult {
  schema: typeof MEMORY_RADAR_SCHEMA;
  headers: MemoryRadarHeader[];
  /** One report per host, sorted by host id. */
  hosts: MemoryRadarHostReport[];
  /** Sum of UTF-8 JSON header sizes, excluding array framing and host reports. */
  totalBytes: number;
  /** True when a limit cut headers that would otherwise have been returned. */
  truncated: boolean;
  dropped: {
    /** Invalid or ambiguous envelopes, counted separately from individual headers. */
    invalidResponses: number;
    invalidHeaders: number;
    expired: number;
    duplicate: number;
    unreachable: number;
    overBudget: number;
  };
}

export type MemoryRadarFetchFailure =
  | "invalid_payload"
  | "invalid_header"
  | "payload_too_large"
  | "size_mismatch"
  | "hash_mismatch";

export type MemoryRadarFetchVerification =
  | { ok: true; contentSha256: string; bytes: number }
  | { ok: false; reason: MemoryRadarFetchFailure; detail: string };

const TRUST_RANK: Record<MemoryRadarTrust, number> = { operator: 2, receipt: 1, agent: 0 };
const STATUS_RANK: Record<MemoryRadarHostStatus, number> = {
  live: 2,
  cloud_fallback: 1,
  unreachable: 0,
};
const SHA256_HEX = /^[0-9a-f]{64}$/;
const utf8 = new TextEncoder();

const SLUG = /^[a-z0-9][a-z0-9._-]{0,99}$/;
const TOKEN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const RESERVED = new Set(["__proto__", "prototype", "constructor"]);

export function isMemoryRadarScope(value: unknown): value is MemoryRadarScope {
  if (typeof value !== "string" || value.length > "repo:".length + 100 + 1 + 100 || value.includes("..")) return false;
  const separator = value.indexOf(":");
  if (separator < 1) return false;
  const kind = value.slice(0, separator);
  if (!(MEMORY_RADAR_SCOPE_KINDS as readonly string[]).includes(kind)) return false;
  const parts = value.slice(separator + 1).split("/");
  return parts.length <= (kind === "repo" ? 2 : 1) && parts.every((part) => SLUG.test(part));
}

function isToken(value: unknown): value is string {
  return typeof value === "string" && TOKEN.test(value) && !value.includes("..") && !RESERVED.has(value);
}

/** Post this token to the authenticated host in the header; never resolve it as a URL. */
export function isMemoryRadarPointer(value: unknown): value is string {
  return isToken(value);
}

/**
 * Phase 1 hashes and counts these bytes; phase 2 serves them unchanged, live
 * or checkpointed. Use the parsed Markdown body only, UTF-8 with CRLF folded
 * to LF. Preserve all other whitespace (including final LF) and Unicode.
 * Do not hash front matter, title, id, host, timestamps or file delimiters.
 * Equal bodies in one scope collapse regardless of metadata. This digest
 * authenticates neither the peer nor the claims in its header.
 */
export function memoryRadarPayloadBytes(body: string): Uint8Array {
  return utf8.encode(body.replace(/\r\n/g, "\n"));
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isTime(value: unknown): value is number {
  return isCount(value) && value <= 8_640_000_000_000_000;
}

function isText(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.length <= limit && !/[\x00-\x1f\x7f-\x9f]/.test(value);
}

function isCursor(value: unknown): value is string {
  return isText(value, 512) && value.trim().length > 0;
}

function clampLimit(value: number | undefined, fallback: number, cap: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value)) return 0;
  return Math.min(cap, Math.max(0, Math.floor(value)));
}

/** Applies defaults and caps. Throws on a scope outside the radar taxonomy. */
export function normalizeMemoryRadarQuery(query: MemoryRadarQuery): NormalizedMemoryRadarQuery {
  if (!isMemoryRadarScope(query.scope)) {
    throw new Error(
      `Memory radar scope must be one of ${MEMORY_RADAR_SCOPE_KINDS.map((kind) => `${kind}:*`).join(", ")}`,
    );
  }
  if (query.sinceCursor !== undefined && !isCursor(query.sinceCursor)) {
    throw new Error("Invalid memory radar cursor");
  }
  return {
    schema: MEMORY_RADAR_SCHEMA,
    scope: query.scope,
    ...(query.sinceCursor ? { sinceCursor: query.sinceCursor } : {}),
    maxHeaders: clampLimit(
      query.maxHeaders,
      MEMORY_RADAR_LIMITS.defaultMaxHeaders,
      MEMORY_RADAR_LIMITS.maxHeadersCap,
    ),
    maxBytes: clampLimit(
      query.maxBytes,
      MEMORY_RADAR_LIMITS.defaultMaxBytes,
      MEMORY_RADAR_LIMITS.maxHeaderBytes * MEMORY_RADAR_LIMITS.maxHeadersCap,
    ),
    fanoutTimeoutMs: clampLimit(
      query.fanoutTimeoutMs,
      MEMORY_RADAR_LIMITS.defaultFanoutTimeoutMs,
      MEMORY_RADAR_LIMITS.maxFanoutTimeoutMs,
    ),
  };
}

/** Bytes one header costs against the catch-up budget: its UTF-8 JSON size. */
export function memoryRadarHeaderByteLength(header: MemoryRadarHeader): number {
  return utf8.encode(JSON.stringify(header)).length;
}

/**
 * Builds the report for one host from what the fan-out learned about it.
 * A live answer wins. Otherwise a cloud checkpoint yields `cloud_fallback`
 * with its age. With neither, the host is `unreachable`.
 */
export function describeMemoryRadarHost(input: {
  hostId: string;
  now: number;
  live?: { digestCount: number };
  checkpoint?: { writtenAt: number; digestCount: number };
  error?: string;
}): MemoryRadarHostReport {
  if (input.live) {
    return {
      hostId: input.hostId,
      status: "live",
      lastSeenAt: input.now,
      ageMs: 0,
      digestCount: input.live.digestCount,
    };
  }
  if (input.checkpoint) {
    return {
      hostId: input.hostId,
      status: "cloud_fallback",
      lastSeenAt: input.checkpoint.writtenAt,
      ageMs: Math.max(0, input.now - input.checkpoint.writtenAt),
      digestCount: input.checkpoint.digestCount,
      ...(input.error ? { error: input.error } : {}),
    };
  }
  return {
    hostId: input.hostId,
    status: "unreachable",
    digestCount: 0,
    error: input.error ?? "host did not answer and has no cloud checkpoint",
  };
}

// Reject unknown fields before serializing or forwarding decoded JSON. This
// bounds per-header work and prevents prototype keys or nested payloads leaking.
function hasOnlyFields(value: unknown, fields: readonly string[]): boolean {
  if (!value || typeof value !== "object") return false;
  const proto = Object.getPrototypeOf(value);
  return (proto === Object.prototype || proto === null) && Object.keys(value).every((key) => fields.includes(key));
}

const HEADER_FIELDS = [
  "id", "scope", "kind", "title", "summary", "hostId", "revision", "trust",
  "writtenAt", "expiresAt", "contentSha256", "bytes", "pointer",
] as const satisfies readonly (keyof MemoryRadarHeader)[];
const HOST_FIELDS = ["hostId", "status", "lastSeenAt", "ageMs", "digestCount", "error"];
const RESPONSE_FIELDS = ["schema", "host", "headers", "nextCursor"];

function validHeader(header: MemoryRadarHeader): boolean {
  return hasOnlyFields(header, HEADER_FIELDS)
    && isToken(header.id) && isToken(header.hostId) && isMemoryRadarScope(header.scope)
    && isMemoryRadarPointer(header.pointer)
    && ["concept", "clue", "decision", "summary"].includes(header.kind)
    && typeof header.trust === "string" && Object.hasOwn(TRUST_RANK, header.trust)
    && isText(header.title, 512) && header.title.trim().length > 0
    && isText(header.summary, 2048)
    && (header.revision === undefined || isCount(header.revision))
    && isTime(header.writtenAt)
    && (header.expiresAt === undefined || (isTime(header.expiresAt) && header.expiresAt > header.writtenAt))
    && isCount(header.bytes)
    && typeof header.contentSha256 === "string" && SHA256_HEX.test(header.contentSha256)
    && memoryRadarHeaderByteLength(header) <= MEMORY_RADAR_LIMITS.maxHeaderBytes;
}

function validResponse(response: MemoryRadarResponse, now: number): boolean {
  if (!hasOnlyFields(response, RESPONSE_FIELDS) || response.schema !== MEMORY_RADAR_SCHEMA
    || !Array.isArray(response.headers) || response.headers.length > MEMORY_RADAR_LIMITS.maxHeadersCap
    || (response.nextCursor !== undefined && !isCursor(response.nextCursor))) return false;
  const host = response.host;
  return hasOnlyFields(host, HOST_FIELDS) && isToken(host.hostId)
    && typeof host.status === "string" && Object.hasOwn(STATUS_RANK, host.status)
    && isCount(host.digestCount)
    && (host.lastSeenAt === undefined || (isTime(host.lastSeenAt) && host.lastSeenAt <= now + MEMORY_RADAR_LIMITS.clockSkewMs))
    && (host.ageMs === undefined || isCount(host.ageMs))
    && (host.status !== "cloud_fallback" || host.ageMs !== undefined)
    && (host.error === undefined || isText(host.error, 512));
}

interface Candidate {
  header: MemoryRadarHeader;
  status: MemoryRadarHostStatus;
}

/** Negative when `a` is the better copy of the same content. */
function compareDuplicates(a: Candidate, b: Candidate): number {
  return (
    STATUS_RANK[b.status] - STATUS_RANK[a.status] ||
    TRUST_RANK[b.header.trust] - TRUST_RANK[a.header.trust] ||
    b.header.writtenAt - a.header.writtenAt ||
    compareText(a.header.hostId, b.header.hostId) ||
    compareText(a.header.id, b.header.id) ||
    compareText(JSON.stringify(a.header), JSON.stringify(b.header))
  );
}

/** Negative when `a` ranks ahead of `b`: trust first, then recency. */
function compareRank(a: Candidate, b: Candidate): number {
  return (
    TRUST_RANK[b.header.trust] - TRUST_RANK[a.header.trust] ||
    b.header.writtenAt - a.header.writtenAt ||
    STATUS_RANK[b.status] - STATUS_RANK[a.status] ||
    compareText(a.header.id, b.header.id) ||
    compareText(a.header.hostId, b.header.hostId) ||
    compareText(a.header.contentSha256, b.header.contentSha256)
  );
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Merges phase 1 responses into one ranked list.
 *
 * - Supply one authenticated report per host (choose live or checkpoint
 *   before merging). Ambiguous host IDs are quarantined, not combined.
 *   Transport must bind identity, scope and trust to verified provenance,
 *   and bound the response size before decoding JSON.
 * - Headers from `unreachable` reports are dropped: there is nothing behind them.
 * - Entries with `expiresAt <= now` are dropped.
 * - Entries sharing a `contentSha256` collapse to one. A live copy beats a
 *   cloud fallback copy, then higher trust wins, then the newer write.
 * - The result is ordered by trust (`operator > receipt > agent`), then recency.
 * - The list stops at `maxHeaders`, and before the first header whose
 *   serialized size would take the total past `maxBytes`. The result is always
 *   a prefix of the ranking, so a lower-ranked header never displaces a
 *   higher-ranked one.
 *
 * The output does not depend on the order of `responses`.
 */
export function mergeMemoryRadarResponses(
  responses: readonly MemoryRadarResponse[],
  options: MemoryRadarMergeOptions,
): MemoryRadarMergeResult {
  if (!isTime(options.now)) throw new Error("Invalid memory radar clock");
  const { scope, maxHeaders, maxBytes } = normalizeMemoryRadarQuery(options);
  const dropped = { invalidResponses: 0, invalidHeaders: 0, expired: 0, duplicate: 0, unreachable: 0, overBudget: 0 };
  const byHost = new Map<string, MemoryRadarResponse | null>();
  for (const response of responses) {
    if (!validResponse(response, options.now)) {
      dropped.invalidResponses++;
      continue;
    }
    const id = response.host.hostId;
    if (byHost.has(id)) {
      dropped.invalidResponses += byHost.get(id) === null ? 1 : 2;
      byHost.set(id, null);
    } else {
      byHost.set(id, response);
    }
  }

  const hosts: MemoryRadarHostReport[] = [];
  const byContent = new Map<string, Candidate>();
  for (const response of byHost.values()) {
    if (!response) continue;
    const report = response.host;
    hosts.push(report);
    if (report.status === "unreachable") {
      dropped.unreachable += response.headers.length;
      continue;
    }
    for (const header of response.headers) {
      if (!validHeader(header) || header.hostId !== report.hostId || header.scope !== scope
        || header.writtenAt > options.now + MEMORY_RADAR_LIMITS.clockSkewMs
        || header.bytes > MEMORY_RADAR_LIMITS.maxFetchPayloadBytes) {
        dropped.invalidHeaders++;
        continue;
      }
      if (header.expiresAt !== undefined && header.expiresAt <= options.now) {
        dropped.expired += 1;
        continue;
      }
      const candidate: Candidate = { header, status: report.status };
      const key = header.contentSha256;
      const existing = byContent.get(key);
      if (!existing) {
        byContent.set(key, candidate);
        continue;
      }
      dropped.duplicate += 1;
      if (compareDuplicates(candidate, existing) < 0) {
        byContent.set(key, candidate);
      }
    }
  }

  const ranked = [...byContent.values()].sort(compareRank);
  const headers: MemoryRadarHeader[] = [];
  let totalBytes = 0;
  for (const candidate of ranked) {
    if (headers.length >= maxHeaders) break;
    const cost = memoryRadarHeaderByteLength(candidate.header);
    if (totalBytes + cost > maxBytes) break;
    headers.push(candidate.header);
    totalBytes += cost;
  }
  dropped.overBudget = ranked.length - headers.length;

  return {
    schema: MEMORY_RADAR_SCHEMA,
    headers,
    hosts: hosts.sort((a, b) => compareText(a.hostId, b.hostId)),
    totalBytes,
    truncated: dropped.overBudget > 0,
    dropped,
  };
}

/**
 * Checks a phase 2 payload against the header that pointed to it. It fails
 * closed: a malformed header, an oversized payload, a length that differs from
 * `header.bytes`, or a SHA-256 that differs from `header.contentSha256` all
 * reject the payload. A mismatch means the blob was tampered with or has moved
 * on since the header was written; the caller must not use it.
 */
export function verifyRadarFetchPayload(
  header: MemoryRadarHeader,
  payloadBytes: Uint8Array,
): MemoryRadarFetchVerification {
  if (!validHeader(header)) {
    return { ok: false, reason: "invalid_header", detail: "Invalid radar header" };
  }
  if (!(payloadBytes instanceof Uint8Array)) {
    return { ok: false, reason: "invalid_payload", detail: "Expected a byte array" };
  }
  const expected = header.contentSha256;
  const limit = MEMORY_RADAR_LIMITS.maxFetchPayloadBytes;
  if (header.bytes > limit || payloadBytes.length > limit) {
    return {
      ok: false,
      reason: "payload_too_large",
      detail: `payload exceeds the ${limit} byte fetch limit`,
    };
  }
  if (payloadBytes.length !== header.bytes) {
    return {
      ok: false,
      reason: "size_mismatch",
      detail: `header declares ${header.bytes} bytes; payload has ${payloadBytes.length}`,
    };
  }
  const actual = memoryRadarSha256Hex(payloadBytes);
  if (actual !== expected) {
    return { ok: false, reason: "hash_mismatch", detail: "payload SHA-256 does not match the header" };
  }
  return { ok: true, contentSha256: actual, bytes: payloadBytes.length };
}

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/**
 * Synchronous SHA-256 over bytes, as lowercase hex. Implemented here so the
 * protocol package verifies payloads the same way on every runtime.
 */
export function memoryRadarSha256Hex(input: Uint8Array): string {
  const length = input.length;
  const paddedLength = (((length + 8) >> 6) + 1) << 6;
  const padded = new Uint8Array(paddedLength);
  padded.set(input);
  padded[length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(paddedLength - 8, Math.floor(length / 0x20000000), false);
  view.setUint32(paddedLength - 4, (length << 3) >>> 0, false);

  const state = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);
  const rotr = (value: number, bits: number) => (value >>> bits) | (value << (32 - bits));

  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = rotr(w15, 7) ^ rotr(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr(w2, 17) ^ rotr(w2, 19) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = state[0]!;
    let b = state[1]!;
    let c = state[2]!;
    let d = state[3]!;
    let e = state[4]!;
    let f = state[5]!;
    let g = state[6]!;
    let h = state[7]!;
    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + s1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (s0 + maj) >>> 0;
      h = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    state[0] = (state[0]! + a) >>> 0;
    state[1] = (state[1]! + b) >>> 0;
    state[2] = (state[2]! + c) >>> 0;
    state[3] = (state[3]! + d) >>> 0;
    state[4] = (state[4]! + e) >>> 0;
    state[5] = (state[5]! + f) >>> 0;
    state[6] = (state[6]! + g) >>> 0;
    state[7] = (state[7]! + h) >>> 0;
  }

  let hex = "";
  for (const word of state) hex += word.toString(16).padStart(8, "0");
  return hex;
}
