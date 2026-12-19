import type { RouteCandidate, RouteOptions, RouteResult } from "../routing/types.js";
import { ROUTE_CLOSE_RATIO } from "../routing/resolve.js";
import { SessionAttributionStore } from "./store.js";
import type { SessionAttributionHit } from "./types.js";

export type LiveAttributionRouteResult = {
  result: RouteResult;
  hits: SessionAttributionHit[];
};

function hitToRouteCandidate(hit: SessionAttributionHit, rank: number, maxScore: number): RouteCandidate {
  const { record } = hit;
  const normalizedScore = maxScore > 0 ? Math.min(1, hit.score / maxScore) : 1;
  const names = [
    record.nativeSessionId,
    record.model,
    record.agentNickname,
    record.repoName,
    record.branch,
    ...record.touchedRepos,
  ].filter((value): value is string => Boolean(value));

  return {
    target: {
      id: `session:${record.nodeId}:${record.harness}:${record.nativeSessionId}`,
      kind: "session",
      nodeId: record.nodeId,
      projectRoot: record.cwd ?? "",
      projectKey: record.repoName,
      agentId: record.links.find((l) => l.kind === "agent")?.id ?? null,
      harness: record.harness,
      sessionId: record.nativeSessionId,
      names: [...new Set(names)],
    },
    score: normalizedScore,
    signals: {
      S2: {
        score: hit.score,
        rank,
        contribution: normalizedScore,
        terms: hit.matchedTerms,
      },
    },
  };
}

/**
 * Resolve a topic query against the always-on local SessionAttributionStore
 * (read-only; never creates a database or scans transcripts). Returns null when
 * no attributed session matches so callers can fall back cleanly.
 */
export function resolveLiveAttributionRoute(
  query: string,
  options: RouteOptions = {},
  injectedStore?: SessionAttributionStore | null,
): LiveAttributionRouteResult | null {
  const trimmed = query.trim();
  if (!trimmed) return null;
  const ownsStore = injectedStore === undefined;
  const store = injectedStore === undefined
    ? new SessionAttributionStore(undefined, { readonly: true })
    : injectedStore;
  if (!store) return null;

  try {
    const hits = store.search({
      query: trimmed,
      nodeId: options.nodeIds?.length === 1 ? options.nodeIds[0] : undefined,
      project: options.projectRoot ?? undefined,
      limit: 6,
      now: options.now,
    });
    const filtered = options.machine
      ? hits.filter((hit) => hit.record.nodeId.toLowerCase().includes(options.machine!.trim().toLowerCase()))
      : hits;
    if (filtered.length === 0) return null;

    const top = filtered.slice(0, 3);
    const maxScore = top[0]!.score || 1;
    const candidates = top.map((hit, idx) => hitToRouteCandidate(hit, idx + 1, maxScore));
    const [first, second] = candidates;
    const outcome: RouteResult["outcome"] = !second || second.score < first!.score * ROUTE_CLOSE_RATIO
      ? "resolved"
      : "candidates";

    const result: RouteResult = {
      outcome,
      query,
      topic: trimmed,
      reason: outcome === "resolved"
        ? "Live local swarm attribution leader; verify session details with scout peek"
        : "Multiple live local sessions matched; verify with scout peek",
      candidates,
      coverage: {
        localOnly: true,
        machines: [],
        selectedMachineIds: [...new Set(top.map((h) => h.record.nodeId))],
        peerDigests: [],
        indexedAt: Math.max(...top.map((h) => h.record.updatedAt)),
        ageMs: 0,
        targets: store.count(),
        scopedTargets: filtered.length,
        signals: ["S2"],
        chunksIndexedAt: null,
        warnings: ["Matched from always-on local session attribution index."],
      },
    };
    return { result, hits: top };
  } finally {
    if (ownsStore) store.close();
  }
}
