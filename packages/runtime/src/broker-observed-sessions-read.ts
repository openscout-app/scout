import type { AgentEndpoint, ObservedSessionIdentity, ObservedSessionInventory, ObservedSessionRead } from "@openscout/protocol";
import { getCachedTailDiscovery } from "./tail/index.js";
import type { DiscoverySnapshot } from "./tail/types.js";

export const observedSessionKey = (identity: ObservedSessionIdentity) => JSON.stringify([identity.nodeId, identity.harness, identity.nativeSessionId]);
// Harness aliases only. Native identifiers are opaque and case-sensitive.
const harnessAliases = new Map([["claude-code", "claude"], ["claude-stream-json", "claude"], ["codex-app-server", "codex"], ["codex-exec", "codex"], ["pi-rpc", "pi"]]);
export const observedHarness = (value: string): string => harnessAliases.get(value) ?? value;
const valid = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 1024 && !/[\x00-\x1f]/u.test(value);
export class ObservedSessionReadError extends Error {
  constructor(public status: number, public code: string, public candidates: unknown[] = [], public candidatesTruncated = false, public hint?: string) { super(code); }
  response() {
    return { status: this.status, body: { error: this.code, ...(this.hint ? { hint: this.hint } : {}),
      ...(this.candidates.length ? { candidates: this.candidates, candidatesTruncated: this.candidatesTruncated } : {}) } };
  }
}
export type ObservedSessionReadDeps = {
  nodeId: string; readCache?: () => DiscoverySnapshot; readEndpoints?: () => Record<string, AgentEndpoint>;
  /** Applies session names (operator, then work, then harness) to the rows. */
  nameSessions?: (inventory: ObservedSessionInventory) => ObservedSessionInventory;
};

export function buildObservedSessionInventory(deps: ObservedSessionReadDeps, limit = 100): ObservedSessionInventory {
  const cached = (deps.readCache ?? getCachedTailDiscovery)();
  const sourceStates = cached.readStatus?.sources.slice(0, 32) ?? [];
  const initialized = cached.readStatus?.initialized === true;
  const states = new Map(sourceStates.map(source => [observedHarness(source.harness), source]));
  const sessions = new Map<string, ObservedSessionRead>();
  const paths = new Map<string, string>();
  const collisions = new Set(cached.issues?.filter(issue => issue.kind === "transcript_path_collision").map(issue => issue.sessionKey));
  let truncated = cached.transcripts.length > 2_000 || (cached.readStatus?.sources.length ?? 0) > 32;
  for (const transcript of cached.transcripts.slice(0, 2_000)) {
    if (!valid(transcript.sessionId) || !valid(transcript.source)) continue; // Never invent identity from a filename.
    const identity = { nodeId: deps.nodeId, harness: observedHarness(transcript.source), nativeSessionId: transcript.sessionId };
    const key = observedSessionKey(identity), prior = sessions.get(key);
    if (prior) { if (paths.get(key) !== transcript.transcriptPath) prior.identityConflict = true; continue; }
    const conflict = collisions.has(`${transcript.source}:${transcript.sessionId}`);
    sessions.set(key, { identity, links: [], cwd: transcript.cwd && transcript.cwd.length <= 4096 ? transcript.cwd : null,
      title: transcript.title?.slice(0, 512) ?? null, titleSource: transcript.title ? "harness" : null,
      harnessTitle: transcript.title?.slice(0, 512) ?? null, observedAt: cached.generatedAt,
      availability: initialized ? states.get(identity.harness)?.availability ?? "unknown" : "not_scanned", identityConflict: conflict });
    paths.set(key, transcript.transcriptPath);
  }
  let endpoints: Record<string, AgentEndpoint> | undefined;
  try { endpoints = deps.readEndpoints?.(); } catch { /* Agent links unavailable; exact tuples still work. */ }
  if (endpoints) {
    // Join the already-resident endpoint registry to this bounded transcript window.
    // Unrelated endpoints do not consume observation or link slots.
    const observedIds = new Set(Array.from(sessions.values(), row => row.identity.nativeSessionId));
    for (const id in endpoints) {
      if (!Object.hasOwn(endpoints, id)) continue;
      const endpoint = endpoints[id];
      if (
        endpoint.state === "stopped"
        || endpoint.metadata?.staleLocalRegistration === true
        || endpoint.metadata?.retiredFromFleet === true
        || typeof endpoint.metadata?.inactiveAt === "number"
        || typeof endpoint.metadata?.archivedAt === "number"
      ) continue;
      if (endpoint.nodeId !== deps.nodeId || !valid(endpoint.agentId)) continue;
      // A session Scout resumed keeps the harness's own id in metadata, so
      // match every id the endpoint answers to, not only its sessionId.
      const metadata = endpoint.metadata;
      for (const nativeSessionId of [endpoint.sessionId, metadata?.nativeSessionId, metadata?.externalSessionId, metadata?.threadId, metadata?.observedSessionId]) {
        if (typeof nativeSessionId !== "string" || !observedIds.has(nativeSessionId)) continue;
        const row = sessions.get(observedSessionKey({ nodeId: deps.nodeId, harness: observedHarness(endpoint.harness), nativeSessionId }));
        if (!row || row.links.some(link => link.id === endpoint.agentId && link.kind === "agent")) continue;
        if (row.links.length >= 8) { truncated = true; continue; }
        row.links.push({ kind: "agent", id: endpoint.agentId });
      }
    }
  }
  const ordered = [...sessions].sort(([a], [b]) => a.localeCompare(b)).map(([, row]) => row);
  const availability = !initialized ? "not_scanned" : sourceStates.every(s => s.availability === "available") ? "available"
    : sourceStates.every(s => s.availability === "unavailable") ? "unavailable" : "partial";
  return { schema: "scout.observed-sessions/v1", nodeId: deps.nodeId, scannedAt: initialized ? cached.generatedAt : null,
    availability, sources: sourceStates, sessions: ordered.slice(0, limit),
    coverage: { kind: "cached_window", scope: cached.readStatus?.scope ?? null, truncated: truncated || ordered.length > limit,
      links: { agents: endpoints ? "available" : "unavailable", conversations: "unsupported", terminals: "unsupported" } } };
}

const exactSessionHint = "Use the nodeId, harness and nativeSessionId from `scout radar --all --json` on the target host.";
const missingSessionHint = "No matching session in the observed window. " + exactSessionHint
  + " For an ask receipt, `scout status <flightId>` shows the ask even without a linked transcript.";

/** Unsupported domains are not selectors. An unread supported domain, however,
 * can hide a ref collision. Exact tuples do not need agent links. */
function coverageGaps(inventory: ObservedSessionInventory, byRef: boolean): string[] {
  const gaps = inventory.sources.filter(s => s.availability !== "available").map(s => `${s.harness}: ${s.availability}`);
  if (!gaps.length && inventory.availability !== "available") gaps.push(`inventory: ${inventory.availability}`);
  if (inventory.coverage.truncated) gaps.push("cached window: truncated");
  if (byRef && inventory.coverage.links.agents === "unavailable") gaps.push("agent links: unavailable");
  return gaps;
}

function incompleteLookup(code: string, gaps: string[]) {
  return new ObservedSessionReadError(503, code, [], false, `Incomplete coverage (${gaps.join(", ")}). ${exactSessionHint}`);
}

export function missingObservedSession(inventory: ObservedSessionInventory, byRef: boolean) {
  const gaps = coverageGaps(inventory, byRef);
  return gaps.length ? incompleteLookup("session_inventory_unavailable", gaps)
    : new ObservedSessionReadError(404, "session_not_observed", [], false, missingSessionHint);
}

/** A complete bounded lookup never silently picks between unlike identity kinds. */
export function selectObservedSession(inventory: ObservedSessionInventory, url: URL, options: { allowStaleSource?: boolean } = {}): ObservedSessionRead {
  const ref = url.searchParams.get("ref"), nodeId = url.searchParams.get("nodeId"), harness = url.searchParams.get("harness"), nativeSessionId = url.searchParams.get("nativeSessionId");
  if (ref !== null && (nodeId !== null || harness !== null || nativeSessionId !== null)) throw new ObservedSessionReadError(400, "mixed_session_selector");
  let matches: ObservedSessionRead[];
  if (ref !== null) {
    if (!valid(ref)) throw new ObservedSessionReadError(400, "invalid_session_selector");
    const candidates: Array<{ kind: string; id?: string; identity: ObservedSessionIdentity }> = [];
    outer: for (const row of inventory.sessions) {
      if (row.identity.nativeSessionId === ref) candidates.push({ kind: "observed_session", identity: row.identity });
      for (const link of row.links) if (link.id === ref) { candidates.push({ ...link, identity: row.identity }); if (candidates.length >= 128) break outer; }
      if (candidates.length >= 128) break;
    }
    if (candidates.length > 1) throw new ObservedSessionReadError(409, "ambiguous_session_ref", candidates, candidates.length >= 128);
    if (!candidates.length) throw missingObservedSession(inventory, true);
    const gaps = coverageGaps(inventory, true);
    if (gaps.length) throw incompleteLookup("session_lookup_incomplete", gaps);
    matches = inventory.sessions.filter(row => observedSessionKey(row.identity) === observedSessionKey(candidates[0].identity));
  } else {
    if (![nodeId, harness, nativeSessionId].every(valid)) throw new ObservedSessionReadError(400, "invalid_session_selector");
    matches = inventory.sessions.filter(row => row.identity.nodeId === nodeId && row.identity.harness === observedHarness(harness!) && row.identity.nativeSessionId === nativeSessionId);
  }
  if (!matches.length) throw missingObservedSession(inventory, false);
  const row = matches[0];
  if (row.identityConflict) throw new ObservedSessionReadError(409, "ambiguous_session_identity", matches.map(row => ({ kind: "observed_session", identity: row.identity })));
  // Readers that open the transcript file themselves (brief, materials) can
  // serve a remembered session when the last scan was indeterminate
  // ("unknown"); a failed scan ("unavailable") never falls back to the file.
  if (row.availability !== "available" && !(options.allowStaleSource && row.availability === "unknown")) throw new ObservedSessionReadError(503, "session_source_unavailable", [], false,
    `${row.identity.harness}: ${row.availability}. Check that Scout can read the harness transcript directory.`);
  return row;
}

export function readObservedSessions(deps: ObservedSessionReadDeps, url: URL, resolve: boolean): { status: number; body: unknown } {
  try {
    const allowed = resolve ? ["ref", "nodeId", "harness", "nativeSessionId"] : ["limit"];
    for (const key of url.searchParams.keys()) if (!allowed.includes(key) || url.searchParams.getAll(key).length !== 1) throw new ObservedSessionReadError(400, "invalid_session_query");
    const limit = Number(url.searchParams.get("limit") ?? 100);
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new ObservedSessionReadError(400, "invalid_session_limit");
    const built = buildObservedSessionInventory(deps, resolve ? 2_000 : limit);
    const inventory = deps.nameSessions ? deps.nameSessions(built) : built;
    return { status: 200, body: resolve ? { schema: "scout.observed-session/v1", session: selectObservedSession(inventory, url) } : inventory };
  } catch (error) {
    return error instanceof ObservedSessionReadError ? error.response()
      : { status: 503, body: { error: "session_inventory_unavailable", hint: "Cannot read the cached session inventory. Check the runtime log on the target host." } };
  }
}
