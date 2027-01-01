/** The runtime reads behind the Work card. Every one is bounded, and what cannot change is read once. */
import { supersedingFlightId, type InvocationRequest, type OperatorCardView, type WorkRunSummary } from "@openscout/protocol";
import type { ScoutFlightRecord } from "../../lib/core/broker/transport.ts";
import { brokerReadJson } from "../../lib/core/broker/transport.ts";
import { createCliSpineClient, normalizeFlightRecord, normalizeInvocationRecord } from "../../lib/core/broker/spine-client.ts";
import { readScoutTailEvents } from "../../lib/core/tail.ts";
import { metadataStringValue } from "../target-text.ts";
import { cachedWithTtl, type TtlCacheEntry } from "../ttl-cache.ts";
import type { LedgerSource } from "./ledger-read.ts";
import { isDone, phaseOf } from "./ledger.ts";

export type LedgerReads = Omit<LedgerSource, "flight" | "links">;

const READ_TIMEOUT_MS = 4_000;
/** A card refreshes every few seconds, so a slow host may not hold up its rows. */
const STEPS_TIMEOUT_MS = 2_500;
const HOUR = 60 * 60_000;
const CACHE_MAX = 500;

/** One value per key, for as long as `ttl` says. A failed read is not kept. */
function cached<T, Args extends unknown[] = []>(ttl: (value: T) => number, load: (key: string, ...rest: Args) => Promise<T>) {
  const cache = new Map<string, TtlCacheEntry<T>>();
  return (key: string, ...rest: Args): Promise<T> => cachedWithTtl(cache, key, READ_TIMEOUT_MS, async () => {
    const value = await load(key, ...rest);
    const entry = cache.get(key);
    if (entry) entry.expiresAt = Date.now() + ttl(value);
    for (const oldest of cache.keys()) {
      if (cache.size <= CACHE_MAX) break;
      cache.delete(oldest);
    }
    return value;
  });
}

function build(baseUrl: string): LedgerReads {
  const spine = createCliSpineClient(baseUrl, { timeoutMs: READ_TIMEOUT_MS });
  const read = <T>(path: string) => brokerReadJson<T>(baseUrl, path, AbortSignal.timeout(READ_TIMEOUT_MS));
  // Work records are read through their conversation: the runtime has no read by work id.
  const titles = cached<string | null, [conversationId: string]>((title) => (title ? 10 * 60_000 : 30_000), async (workId, conversationId: string) => {
    const query = new URLSearchParams({ conversationId, kind: "work_item", limit: "50" });
    const records = await read<Array<{ id?: string; title?: string }>>(`/v1/collaboration/records?${query}`);
    return (Array.isArray(records) ? records : []).find((record) => record.id === workId)?.title?.trim() || null;
  });
  const localNode = cached<string | null>((id) => (id ? HOUR : 10_000), async () => (await spine.head()).head.nodeId ?? null);

  return {
    invocation: cached<InvocationRequest | null>((ask) => (ask ? HOUR : 2_000), async (id) =>
      normalizeInvocationRecord((await spine.get<Record<string, unknown>>("invocation", id)).record)),

    asksFrom: async (requesterId, limit) =>
      (await spine.list<Record<string, unknown>>("invocation", { filter: { requesterId }, limit })).items
        .flatMap((raw) => normalizeInvocationRecord(raw) ?? []),

    // A finished flight stays finished unless it was a superseded placeholder. Prefer the active or non-superseded flight.
    latestFlight: cached<ScoutFlightRecord | null>((flight) => (flight && isDone(phaseOf(flight.state)) && !supersedingFlightId(flight) ? 60_000 : 1_000), async (invocationId) => {
      const items = (await spine.list<Record<string, unknown>>("flight", { filter: { invocationId }, limit: 10 })).items
        .map((raw) => normalizeFlightRecord(raw) as ScoutFlightRecord | null)
        .filter((flight): flight is ScoutFlightRecord => Boolean(flight));
      if (!items.length) return null;
      const canonical = items.filter((flight) => !supersedingFlightId(flight));
      const pool = canonical.length ? canonical : items;
      return pool.find((flight) => !isDone(phaseOf(flight.state)))
        ?? [...pool].sort((a, b) => (b.completedAt ?? b.startedAt ?? 0) - (a.completedAt ?? a.startedAt ?? 0))[0]
        ?? pool[0];
    }),

    workTitle: async (workId, conversationId) => (conversationId ? titles(workId, conversationId) : null),

    openQuestions: async () => (await read<{ decisions?: OperatorCardView[] }>("/v1/decisions")).decisions ?? [],

    run: async (rootWorkId) => {
      const result = await read<{ run?: WorkRunSummary } & Partial<WorkRunSummary>>(`/v1/work/runs/${encodeURIComponent(rootWorkId)}`);
      return result.run ?? (Array.isArray(result.workers) ? result as WorkRunSummary : null);
    },

    nativeSession: cached<string | null>((id) => (id ? 60_000 : 5_000), async (endpointId) => {
      const { record } = await spine.get<{ metadata?: Record<string, unknown> }>("endpoint", endpointId);
      return metadataStringValue(record.metadata, "externalSessionId") ?? metadataStringValue(record.metadata, "observedSessionId");
    }),

    steps: async ({ sessionId, nodeId }) => {
      const remote = nodeId && nodeId !== await localNode("local").catch(() => null) ? nodeId : undefined;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), STEPS_TIMEOUT_MS); });
      const read = readScoutTailEvents({ baseUrl, sessionId, limit: 30, transcripts: true, ...(remote ? { nodeId: remote } : {}) })
        .catch(() => null).finally(() => clearTimeout(timer));
      return ((await Promise.race([read, late]))?.events ?? [])
        .map(({ ts, kind, source, summary }) => ({ ts, kind, source, summary }));
    },
  };
}

const readsByUrl = new Map<string, LedgerReads>();

/** One set of reads per runtime, so its caches outlast a refresh. */
export function ledgerReads(baseUrl: string): LedgerReads {
  let reads = readsByUrl.get(baseUrl);
  if (!reads) readsByUrl.set(baseUrl, reads = build(baseUrl));
  return reads;
}
