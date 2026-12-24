import { createHash } from "node:crypto";
import {
  MEMORY_RADAR_LIMITS as limits, MEMORY_RADAR_SCHEMA as schema,
  describeMemoryRadarHost, isMemoryRadarPointer, isMemoryRadarScope,
  memoryRadarHeaderByteLength, memoryRadarPayloadBytes, memoryRadarTrustFromStore, mergeMemoryRadarResponses,
  normalizeMemoryRadarQuery, verifyRadarFetchPayload,
  type MemoryRadarHeader, type MemoryRadarQuery, type MemoryRadarResponse,
  type MemoryRadarScope, type NormalizedMemoryRadarQuery,
} from "@openscout/protocol";
import { readBoundedJson } from "../session-hub/bounded-json.js";
import { MemoryStore } from "./store.js";

const maxTimeoutMs = 5000;
const maxPeers = 64;

/** The daemon supplies enrolled identities, never a URL selected by a caller or header. */
export interface MemoryRadarPeer {
  nodeId: string;
  get: (path: string, signal: AbortSignal) => Promise<Response>;
}

interface Fleet {
  peers: readonly MemoryRadarPeer[];
  /** Local checkpoint lookup. lastSeenAt is the time of the snapshot, not the read. */
  checkpointForHost?: (hostId: string, query: NormalizedMemoryRadarQuery) => MemoryRadarResponse | undefined;
}

interface FetchEnvelope {
  hostId: string;
  scope: MemoryRadarScope;
  pointer: string;
  bytes: number;
  contentSha256: string;
  body: string;
}

function digest(payload: Uint8Array) {
  return { bytes: payload.length, contentSha256: createHash("sha256").update(payload).digest("hex") };
}

// v1 cursors are exclusive updatedAt watermarks. Never advance one past a clipped prefix.
export function radarQuery(input: MemoryRadarQuery): NormalizedMemoryRadarQuery {
  const query = normalizeMemoryRadarQuery(input);
  if (query.sinceCursor !== undefined && (!/^\d+$/.test(query.sinceCursor)
    || !Number.isSafeInteger(Number(query.sinceCursor)))) throw new Error("Invalid memory radar watermark");
  return { ...query, fanoutTimeoutMs: Math.min(query.fanoutTimeoutMs, maxTimeoutMs) };
}

async function peerJson(peer: MemoryRadarPeer, path: string, limit: number, timeoutMs: number) {
  if (!timeoutMs) throw new Error("Radar deadline exceeded");
  const controller = new AbortController();
  // Bound the body read too, even if a transport fails to observe the abort.
  const timer = setTimeout(() => controller.abort(new Error("Radar deadline exceeded")), timeoutMs);
  const deadline = new Promise<never>((_, reject) => {
    controller.signal.addEventListener("abort", () => reject(controller.signal.reason), { once: true });
  });
  try {
    return await Promise.race([
      peer.get(path, controller.signal).then(response => {
        if (controller.signal.aborted) {
          void response.body?.cancel().catch(() => {});
          throw controller.signal.reason;
        }
        return readBoundedJson(response, limit, controller.signal);
      }),
      deadline,
    ]);
  } finally { clearTimeout(timer); }
}

function validReport(value: unknown, hostId: string, query: NormalizedMemoryRadarQuery, now: number): value is MemoryRadarResponse {
  const report = value as MemoryRadarResponse;
  if (report?.host?.hostId !== hostId || !Array.isArray(report.headers)
    || report.host.digestCount !== report.headers.length) return false;
  const { dropped } = mergeMemoryRadarResponses([report], { ...query, now });
  return !dropped.invalidResponses && !dropped.invalidHeaders;
}

export class MemoryRadarService {
  private store?: MemoryStore;
  private readonly now: () => number;

  constructor(private readonly options: {
    hostId: string;
    env?: Record<string, string | undefined>;
    now?: () => number;
    fleet?: () => Fleet;
  }) {
    this.now = options.now ?? Date.now;
  }

  private index() {
    // Host IDs and pointers share the v1 token grammar.
    if (!isMemoryRadarPointer(this.options.hostId)) throw new Error("Invalid memory radar host");
    // No durable cache writes, promotion of old SQLite rows, or legacy export on a radar read.
    return this.store ??= new MemoryStore({
      env: this.options.env, now: this.now, ephemeralIndex: true, autoMigrateLegacy: false,
    });
  }

  close() {
    this.store?.close();
    this.store = undefined;
  }

  localRadar(input: MemoryRadarQuery): MemoryRadarResponse {
    return this.readLocal(radarQuery(input), this.now()).report;
  }

  private readLocal(query: NormalizedMemoryRadarQuery, now: number) {
    const { scope } = query;
    const { hostId } = this.options;
    const headers: MemoryRadarHeader[] = [];
    const seen = new Set<string>();
    let clipped = false;
    let remaining = query.maxBytes;
    const since = Number(query.sinceCursor ?? -1);
    let watermark = since;
    for (const entry of this.index().activeRadarEntries(scope, since, now)) {
      if (entry.scope !== scope || !isMemoryRadarPointer(entry.id)
        || !Number.isSafeInteger(entry.updatedAt) || entry.updatedAt < 0 || entry.updatedAt > now + limits.clockSkewMs
        || (entry.ttlAt !== null && (!Number.isSafeInteger(entry.ttlAt) || entry.ttlAt <= entry.updatedAt
          || entry.ttlAt > 8_640_000_000_000_000))) continue;
      const payload = memoryRadarPayloadBytes(entry.body);
      if (payload.length > limits.maxFetchPayloadBytes) continue;
      const hash = digest(payload);
      if (seen.has(hash.contentSha256)) continue;
      if (headers.length >= query.maxHeaders) { clipped = true; break; }
      const header: MemoryRadarHeader = {
        hostId, scope, id: entry.id, pointer: entry.id, kind: "concept",
        title: entry.title.replace(/[\x00-\x1f\x7f-\x9f]/g, " ").slice(0, 512).trim() || entry.id,
        summary: "", trust: memoryRadarTrustFromStore(entry.trust), writtenAt: entry.updatedAt,
        ...(entry.ttlAt === null ? {} : { expiresAt: entry.ttlAt }), ...hash,
      };
      remaining -= memoryRadarHeaderByteLength(header);
      if (remaining < 0) { clipped = true; break; }
      seen.add(hash.contentSha256);
      watermark = Math.max(watermark, entry.updatedAt);
      headers.push(header);
    }
    const host = describeMemoryRadarHost({ hostId, now, live: { digestCount: headers.length } });
    const ranked = mergeMemoryRadarResponses([{ schema, host, headers }], { ...query, now });
    const report: MemoryRadarResponse = {
      schema, host: { ...host, digestCount: ranked.headers.length }, headers: ranked.headers,
      ...(!clipped && watermark >= 0 ? { nextCursor: String(watermark) } : {}),
    };
    return { report, clipped };
  }

  localFetch({ scope, pointer }: { scope: string; pointer: string }): FetchEnvelope | null {
    if (!isMemoryRadarScope(scope) || !isMemoryRadarPointer(pointer)) return null;
    const now = this.now();
    for (const entry of this.index().activeRadarEntries(scope, -1, now, pointer)) {
      if (entry.scope !== scope || entry.id !== pointer || entry.forgottenAt !== null
        || entry.supersededBy !== null || (entry.ttlAt !== null && entry.ttlAt <= now)) return null;
      const payload = memoryRadarPayloadBytes(entry.body);
      if (payload.length > limits.maxFetchPayloadBytes) return null;
      return { hostId: this.options.hostId, scope, pointer, ...digest(payload), body: Buffer.from(payload).toString("utf8") };
    }
    return null;
  }

  async fleetRadar(input: MemoryRadarQuery, fleet = this.options.fleet?.() ?? { peers: [] }) {
    const query = radarQuery(input);
    const maxRadarWireBytes = Math.min(query.maxBytes, limits.maxHeaderBytes * limits.maxHeadersCap) + 8192;
    const params = new URLSearchParams({
      scope: query.scope, maxHeaders: String(query.maxHeaders), maxBytes: String(query.maxBytes),
      ...(query.sinceCursor ? { sinceCursor: query.sinceCursor } : {}),
    });
    const unique = new Map<string, MemoryRadarPeer>();
    for (const peer of fleet.peers) {
      if (peer.nodeId === this.options.hostId || !isMemoryRadarPointer(peer.nodeId) || unique.has(peer.nodeId)) continue;
      unique.set(peer.nodeId, peer);
      if (unique.size === maxPeers) break;
    }
    const peers = [...unique.values()];
    const path = `/v1/mesh/memory/radar?${params}`;
    const answers = await Promise.all(peers.map(peer =>
      peerJson(peer, path, maxRadarWireBytes, query.fanoutTimeoutMs).catch(() => undefined)));

    // Use one clock for live reports, checkpoint ages, and expiry. Never
    // reflect transport errors or accept a peer's claims about other hosts.
    const now = this.now();
    const local = this.readLocal(query, now);
    const since = Number(query.sinceCursor ?? -1);
    const current = (h: MemoryRadarHeader) => h.writtenAt > since && (h.expiresAt === undefined || h.expiresAt > now);
    const reports = peers.map(({ nodeId: hostId }, index): MemoryRadarResponse => {
      const live = answers[index];
      if (validReport(live, hostId, query, now) && live.host.status === "live") {
        const headers = live.headers.filter(current);
        const host = describeMemoryRadarHost({ hostId, now, live: { digestCount: headers.length } });
        return { schema, host, headers };
      }
      try {
        const saved = fleet.checkpointForHost?.(hostId, query);
        const writtenAt = saved?.host.lastSeenAt;
        if (writtenAt !== undefined && writtenAt <= now && validReport(saved, hostId, query, now)
          && saved.host.status !== "unreachable") {
          const headers = saved.headers.filter(current);
          const host = describeMemoryRadarHost({ hostId, now, checkpoint: { writtenAt, digestCount: headers.length } });
          return { schema, host, headers };
        }
      } catch { /* An unreadable checkpoint cannot stand in for a live answer. */ }
      return { schema, host: describeMemoryRadarHost({ hostId, now }), headers: [] };
    });
    const merged = mergeMemoryRadarResponses([local.report, ...reports], { ...query, now });
    // Echo the exact scope even for empty results. The merge cannot see a
    // budget cut already applied by the local read.
    return { ...merged, scope: query.scope, truncated: local.clipped || merged.truncated };
  }

  async fetchRadarHeader(header: MemoryRadarHeader, fleet?: Fleet): Promise<Uint8Array> {
    const { hostId, scope, pointer } = header;
    if (!isMemoryRadarScope(scope) || !isMemoryRadarPointer(pointer) || !isMemoryRadarPointer(hostId)
      || !Number.isSafeInteger(header.bytes) || header.bytes < 0 || header.bytes > limits.maxFetchPayloadBytes
      || typeof header.contentSha256 !== "string" || !/^[0-9a-f]{64}$/.test(header.contentSha256)
      || (header.expiresAt !== undefined && header.expiresAt <= this.now())) {
      throw new Error("Invalid or expired memory radar header");
    }
    let envelope: FetchEnvelope | null;
    if (hostId === this.options.hostId) {
      envelope = this.localFetch({ scope, pointer });
    } else {
      const peer = (fleet ?? this.options.fleet?.())?.peers.find(candidate => candidate.nodeId === hostId);
      if (!peer) throw new Error("Unknown memory radar peer");
      const params = new URLSearchParams({ scope, pointer });
      // A single UTF-8 control byte can occupy six bytes in a JSON string.
      const maxFetchWireBytes = Math.min(header.bytes, limits.maxFetchPayloadBytes) * 6 + 4096;
      envelope = await peerJson(peer, `/v1/mesh/memory/fetch?${params}`, maxFetchWireBytes, maxTimeoutMs) as FetchEnvelope;
    }
    if (!envelope || envelope.hostId !== hostId || envelope.scope !== scope || envelope.pointer !== pointer
      || envelope.bytes !== header.bytes || envelope.contentSha256 !== header.contentSha256
      || typeof envelope.body !== "string" || Object.keys(envelope).length !== 6) {
      throw new Error("Invalid memory radar fetch envelope");
    }
    // Do not normalize a peer's response: verify exactly the bytes it sent.
    const bytes = new TextEncoder().encode(envelope.body);
    const verified = verifyRadarFetchPayload(header, bytes);
    if (!verified.ok) throw new Error(verified.reason);
    if (header.expiresAt !== undefined && header.expiresAt <= this.now()) throw new Error("Expired memory radar header");
    return bytes;
  }
}
