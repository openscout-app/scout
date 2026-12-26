import { basename } from "node:path";
import { performance } from "node:perf_hooks";
import type {
  AgentDefinition,
  AgentEndpoint,
  FlightRecord,
  InvocationRequest,
  NodeDefinition,
  ObservedSessionRadar,
  ProviderQuotaRead,
} from "@openscout/protocol";
import { BUILT_IN_AGENT_DEFINITION_IDS, projectFlightBriefSummary } from "@openscout/protocol";
import { readProviderQuotas } from "./broker-provider-quota-read.js";

export const BROKER_BRIEF_SCHEMA = "scout.brief/v1" as const;

const DEFAULT_BUDGET_MS = 1_500;
const MIN_BUDGET_MS = 50;
const MAX_BUDGET_MS = 5_000;
const DEFAULT_AGENT_LIMIT = 12;
const DEFAULT_SESSION_LIMIT = 8;
const DEFAULT_FLIGHT_LIMIT = 10;
const MAX_SECTION_LIMIT = 50;

const ALLOWED_QUERY_KEYS = new Set([
  "budgetMs",
  "agentLimit",
  "sessionLimit",
  "flightLimit",
  "requesterSessionId",
  "requesterId",
  "project",
  "activeOnly",
]);

export type BrokerBriefSectionStatus = "ok" | "unscoped" | "timed_out" | "unavailable";

export interface BrokerBriefAgentItem {
  agentId: string;
  displayName: string;
  handle: string | null;
  selector: string | null;
  state: string;
  routable: boolean;
  harness: string | null;
  model: string | null;
  workspace: string | null;
  node: string | null;
}

export interface BrokerBriefSessionItem {
  nodeId: string;
  harness: string;
  nativeSessionId: string;
  state: string;
  lastActivityAt: number | null;
  ageSeconds: number | null;
  repoName: string | null;
  branch: string | null;
  changedFileCount: number;
  hasBlocker: boolean;
  linkedAgentIds: string[];
}

export interface BrokerBriefFlightItem {
  id: string;
  invocationId: string;
  requesterId: string;
  targetAgentId: string;
  state: string;
  startedAt: number | null;
  completedAt: number | null;
  labels: string[];
  waitingOnKind: string | null;
}

export interface BrokerBriefCoverage {
  status: "complete" | "partial";
  budgetMs: number;
  elapsedMs: number;
  sections: {
    node: BrokerBriefSectionStatus;
    agents: BrokerBriefSectionStatus;
    sessions: BrokerBriefSectionStatus;
    flights: BrokerBriefSectionStatus;
    quotas: BrokerBriefSectionStatus;
  };
  timedOut: Array<"node" | "agents" | "sessions" | "flights" | "quotas">;
}

export interface BrokerBriefPayload {
  schema: typeof BROKER_BRIEF_SCHEMA;
  generatedAt: number;
  node: {
    id: string;
    name: string | null;
    hostName: string | null;
  };
  agents: {
    totalMatched: number;
    truncated: boolean;
    candidates: BrokerBriefAgentItem[];
  };
  sessions: {
    nodeId: string | null;
    scannedAt: number | null;
    totalMatched: number;
    truncated: boolean;
    sessions: BrokerBriefSessionItem[];
  };
  flights: {
    ownerId: string | null;
    ownerScope: "session" | "agent" | "unavailable";
    totalMatched: number;
    truncated: boolean;
    flights: BrokerBriefFlightItem[];
  };
  quotas: {
    availability: "available" | "unknown";
    windows: ProviderQuotaRead["windows"];
    truncated: boolean;
  };
  coverage: BrokerBriefCoverage;
}

export interface BrokerBriefReadDeps {
  nodeId: string;
  now?: () => number;
  readNode: () => Promise<NodeDefinition | null> | NodeDefinition | null;
  readAgentsSnapshot: () => Promise<{
    agents?: Record<string, AgentDefinition>;
    endpoints?: Record<string, AgentEndpoint>;
  }> | {
    agents?: Record<string, AgentDefinition>;
    endpoints?: Record<string, AgentEndpoint>;
  };
  readEndpoints?: () => Record<string, AgentEndpoint>;
  readFlights?: () => Record<string, FlightRecord> | undefined;
  knownInvocations: import("./broker-residency.js").InvocationLookup;
  flightForInvocation: (invocationId: string) => FlightRecord | undefined;
  readSessionRadar: (url: URL) => Promise<{ status: number; body: unknown }>;
  readQuotas?: (endpoints: Record<string, AgentEndpoint>, now: number) => ProviderQuotaRead;
}

function parseBoundedInteger(
  raw: string | null,
  fallback: number,
  min: number,
  max: number,
  label: string,
): number {
  if (raw === null) return fallback;
  if (!/^\d+$/u.test(raw)) {
    throw new TypeError(`Invalid ${label}: expected integer between ${min} and ${max}.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new TypeError(`Invalid ${label}: expected integer between ${min} and ${max}.`);
  }
  return value;
}

function parseOptionalBoolean(raw: string | null, label: string): boolean | undefined {
  if (raw === null) return undefined;
  if (raw === "1" || raw === "true") return true;
  if (raw === "0" || raw === "false") return false;
  throw new TypeError(`Invalid ${label}: expected true, false, 1, or 0.`);
}

function parseStrictOptionalString(raw: string | null, label: string, maxLength = 256): string | undefined {
  if (raw === null) return undefined;
  if (raw.length === 0 || raw.length > maxLength || raw !== raw.trim()) {
    throw new TypeError(`Invalid ${label}.`);
  }
  if (/[\u0000-\u001f\u007f-\u009f\uFFFD]/u.test(raw)) {
    throw new TypeError(`Invalid ${label}: contains control or invalid UTF-8 characters.`);
  }
  return raw;
}

function parseStrictIdentityParam(raw: string | null, label: string): string | undefined {
  const value = parseStrictOptionalString(raw, label, 256);
  if (value === undefined) return undefined;
  if (/\s/u.test(value)) {
    throw new TypeError(`Invalid ${label}: whitespace is not allowed in identifiers.`);
  }
  return value;
}

function assertValidPercentEncoding(rawSearch: string): void {
  if (!rawSearch) return;
  const body = rawSearch.startsWith("?") ? rawSearch.slice(1) : rawSearch;
  // Reject malformed percent-escapes such as `%ZZ` or trailing `%2` that URLSearchParams silently preserves.
  if (/%(?![0-9a-fA-F]{2})/u.test(body)) {
    throw new TypeError("Invalid percent-encoding in query string.");
  }
}

type TimedSectionOutcome<T> =
  | { status: "ok"; value: T }
  | { status: "timed_out" }
  | { status: "unavailable" };

function runWithBudget<T>(
  work: () => Promise<T> | T,
  deadlineMono: number,
): Promise<TimedSectionOutcome<T>> {
  const remainingMs = Math.floor(deadlineMono - performance.now());
  if (remainingMs <= 0) {
    return Promise.resolve({ status: "timed_out" });
  }
  return new Promise<TimedSectionOutcome<T>>((resolve) => {
    let settled = false;
    const finish = (outcome: TimedSectionOutcome<T>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(() => finish({ status: "timed_out" }), remainingMs);
    Promise.resolve()
      .then(() => work())
      .then(
        (value) => {
          // Even if synchronous work blocked the event loop past the deadline before
          // timer callbacks could fire, never falsely report completion inside budget.
          if (performance.now() > deadlineMono) {
            finish({ status: "timed_out" });
            return;
          }
          finish({ status: "ok", value });
        },
        () => {
          if (performance.now() > deadlineMono) {
            finish({ status: "timed_out" });
            return;
          }
          finish({ status: "unavailable" });
        },
      );
  });
}

function endpointStateRank(state: string | undefined): number {
  if (state === "active") return 0;
  if (state === "idle") return 1;
  if (state === "waiting") return 2;
  if (state === "offline") return 4;
  return 3;
}

function isRoutableEndpointState(state: string | undefined): boolean {
  return state === "active" || state === "idle" || state === "waiting";
}

function projectBriefAgents(
  agentsMap: Record<string, AgentDefinition> | undefined,
  endpointsMap: Record<string, AgentEndpoint> | undefined,
  nodeId: string,
  limit: number,
): { totalMatched: number; truncated: boolean; candidates: BrokerBriefAgentItem[] } {
  // Strictly machine-local: only consider endpoints hosted on this node before ranking.
  const localEndpointsByAgent = new Map<string, AgentEndpoint[]>();
  for (const endpoint of Object.values(endpointsMap ?? {})) {
    if (endpoint.nodeId !== nodeId) continue;
    const list = localEndpointsByAgent.get(endpoint.agentId) ?? [];
    list.push(endpoint);
    localEndpointsByAgent.set(endpoint.agentId, list);
  }

  const agentIds = new Set<string>([
    ...Object.keys(agentsMap ?? {}),
    ...localEndpointsByAgent.keys(),
  ]);

  const items: BrokerBriefAgentItem[] = [];
  for (const agentId of agentIds) {
    if (agentId === "operator") continue;
    const agent = agentsMap?.[agentId];
    const definitionId =
      agent?.definitionId?.trim()
      || (typeof agent?.metadata?.definitionId === "string" ? agent.metadata.definitionId.trim() : "")
      || agentId;
    if (BUILT_IN_AGENT_DEFINITION_IDS.has(definitionId)) continue;
    const endpoints = (localEndpointsByAgent.get(agentId) ?? [])
      .slice()
      .sort((a, b) => endpointStateRank(a.state) - endpointStateRank(b.state));
    const best = endpoints[0];
    const authorityNode = agent?.authorityNodeId ?? best?.nodeId ?? null;
    if (authorityNode !== nodeId && !best) {
      // Strictly machine-local brief: omit remote mesh agents.
      continue;
    }
    const state = best?.state ?? "offline";
    const routable = endpoints.some((ep) => isRoutableEndpointState(ep.state));
    const rawWorkspace = agent?.workspaceQualifier?.trim()
      || (best?.projectRoot ? basename(best.projectRoot) : null)
      || (best?.cwd ? basename(best.cwd) : null)
      || null;
    const rawModel = typeof best?.metadata?.model === "string" && best.metadata.model.trim()
      ? best.metadata.model.trim()
      : null;
    const handle = agent?.handle?.trim() || null;
    const selector = agent?.selector?.trim()
      || (handle ? (handle.startsWith("@") ? handle : `@${handle}`) : null);

    items.push({
      agentId,
      displayName: agent?.displayName?.trim() || handle || agentId,
      handle,
      selector,
      state,
      routable,
      harness: best?.harness ?? null,
      model: rawModel,
      workspace: rawWorkspace,
      node: authorityNode ?? nodeId,
    });
  }

  items.sort((a, b) => {
    if (a.routable !== b.routable) return a.routable ? -1 : 1;
    const rankDiff = endpointStateRank(a.state) - endpointStateRank(b.state);
    if (rankDiff !== 0) return rankDiff;
    return a.displayName.localeCompare(b.displayName) || a.agentId.localeCompare(b.agentId);
  });

  const sliced = items.slice(0, limit);
  return {
    totalMatched: items.length,
    truncated: items.length > sliced.length,
    candidates: sliced,
  };
}

function flightOriginatingSessionId(
  flight: FlightRecord,
  knownInvocations: import("./broker-residency.js").InvocationLookup,
): string | null {
  const flightMeta = flight.metadata && typeof flight.metadata === "object"
    ? (flight.metadata as Record<string, unknown>)
    : undefined;
  const fromFlight = typeof flightMeta?.requesterSessionId === "string"
    ? flightMeta.requesterSessionId.trim()
    : "";
  if (fromFlight) return fromFlight;

  const inv = flight.invocationId ? knownInvocations.get(flight.invocationId) : undefined;
  const invMeta = inv?.metadata && typeof inv.metadata === "object"
    ? (inv.metadata as Record<string, unknown>)
    : undefined;
  const fromInv = typeof invMeta?.requesterSessionId === "string"
    ? invMeta.requesterSessionId.trim()
    : "";
  return fromInv || null;
}

function projectBriefFlight(flight: FlightRecord): BrokerBriefFlightItem {
  return projectFlightBriefSummary(flight);
}

export function queryExactOwnedFlights(
  deps: {
    flights: Record<string, FlightRecord>;
    knownInvocations: import("./broker-residency.js").InvocationLookup;
  },
  filter: {
    requesterSessionId?: string;
    requesterId?: string;
    flightId?: string;
    state?: string;
    limit?: number;
  },
): { flights: FlightRecord[]; totalMatched: number } {
  const requesterSessionId = filter.requesterSessionId?.trim() || undefined;
  const requesterId = filter.requesterId?.trim() || undefined;
  const flightId = filter.flightId?.trim() || undefined;
  if (!requesterSessionId && !requesterId) {
    return { flights: [], totalMatched: 0 };
  }
  const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
  const repo = deps.knownInvocations;
  const matched: FlightRecord[] = [];
  let totalMatched = 0;
  const consider = (flight: FlightRecord, inv?: InvocationRequest) => {
    if (flightId && flight.id !== flightId) return;
    if (filter.state && flight.state !== filter.state) return;
    if (requesterId && flight.requesterId !== requesterId) return;
    if (requesterSessionId && flightOriginatingSessionId(flight, inv ? { get: () => inv } : repo) !== requesterSessionId) return;
    totalMatched++;
    matched.push(flight);
    if (matched.length > 2 * limit) {
      matched.sort(newest);
      matched.length = limit;
    }
  };
  const newest = (a: FlightRecord, b: FlightRecord) => (b.startedAt ?? 0) - (a.startedAt ?? 0);
  for (const flight of Object.values(deps.flights)) consider(flight);
  const history = requesterSessionId ? repo.listForSession?.(requesterSessionId) : repo.byRequester?.(requesterId!);
  for (const inv of history ?? []) {
    const flight = repo.pageFlight?.(inv);
    if (flight && !deps.flights[flight.id]) consider(flight, inv);
  }
  return { flights: matched.sort(newest).slice(0, limit), totalMatched };
}

/**
 * Cooperative wall-clock-budgeted, machine-local read brief (`GET /v1/brief`).
 * Composes node, local agents, observed session metadata, exact caller-owned flights,
 * and pure cached provider headroom. Async section waits are bounded by `budgetMs`,
 * and any section settling after the deadline is classified as `timed_out` (`partial`).
 */
export function createBrokerBriefRead(deps: BrokerBriefReadDeps) {
  return async (url: URL): Promise<{ status: number; body: unknown }> => {
    const startedMono = performance.now();

    try {
      assertValidPercentEncoding(url.search);
    } catch (error) {
      return {
        status: 400,
        body: {
          error: "invalid_brief_query",
          detail: error instanceof Error ? error.message : String(error),
        },
      };
    }

    for (const key of url.searchParams.keys()) {
      if (!ALLOWED_QUERY_KEYS.has(key) || url.searchParams.getAll(key).length !== 1) {
        return { status: 400, body: { error: "invalid_brief_query", detail: `Invalid or duplicate query parameter '${key}'.` } };
      }
    }

    let budgetMs: number;
    let agentLimit: number;
    let sessionLimit: number;
    let flightLimit: number;
    let activeOnly: boolean | undefined;
    let requesterSessionId: string | undefined;
    let requesterId: string | undefined;
    let project: string | undefined;
    try {
      budgetMs = parseBoundedInteger(url.searchParams.get("budgetMs"), DEFAULT_BUDGET_MS, MIN_BUDGET_MS, MAX_BUDGET_MS, "budgetMs");
      agentLimit = parseBoundedInteger(url.searchParams.get("agentLimit"), DEFAULT_AGENT_LIMIT, 1, MAX_SECTION_LIMIT, "agentLimit");
      sessionLimit = parseBoundedInteger(url.searchParams.get("sessionLimit"), DEFAULT_SESSION_LIMIT, 1, MAX_SECTION_LIMIT, "sessionLimit");
      flightLimit = parseBoundedInteger(url.searchParams.get("flightLimit"), DEFAULT_FLIGHT_LIMIT, 1, MAX_SECTION_LIMIT, "flightLimit");
      activeOnly = parseOptionalBoolean(url.searchParams.get("activeOnly"), "activeOnly");
      requesterSessionId = parseStrictIdentityParam(url.searchParams.get("requesterSessionId"), "requesterSessionId");
      requesterId = parseStrictIdentityParam(url.searchParams.get("requesterId"), "requesterId");
      project = parseStrictOptionalString(url.searchParams.get("project"), "project", 512);
    } catch (error) {
      return {
        status: 400,
        body: {
          error: "invalid_brief_query",
          detail: error instanceof Error ? error.message : String(error),
        },
      };
    }

    const nowMs = (deps.now ?? Date.now)();
    const deadlineMono = startedMono + budgetMs;

    const nodeOutcomePromise = runWithBudget(() => deps.readNode(), deadlineMono);

    const agentsOutcomePromise = runWithBudget(async () => {
      const snap = await deps.readAgentsSnapshot();
      const snapEndpoints = snap.endpoints;
      const endpoints =
        snapEndpoints && Object.keys(snapEndpoints).length > 0
          ? snapEndpoints
          : (deps.readEndpoints?.() ?? snapEndpoints ?? {});
      return projectBriefAgents(snap.agents, endpoints, deps.nodeId, agentLimit);
    }, deadlineMono);

    const radarParams = new URLSearchParams();
    radarParams.set("limit", String(sessionLimit));
    if (project) radarParams.set("project", project);
    if (activeOnly !== undefined) radarParams.set("activeOnly", activeOnly ? "1" : "0");
    const radarUrl = new URL(`http://local/v1/observed-sessions/radar?${radarParams.toString()}`);

    const sessionsOutcomePromise = runWithBudget(async () => {
      const res = await deps.readSessionRadar(radarUrl);
      if (res.status !== 200 || !res.body || typeof res.body !== "object") {
        throw new Error(`radar_status_${res.status}`);
      }
      const radar = res.body as ObservedSessionRadar;
      if (radar.availability === "unavailable") {
        throw new Error("radar_unavailable");
      }
      const rawSessions = Array.isArray(radar.sessions) ? radar.sessions : [];
      return {
        nodeId: radar.nodeId ?? deps.nodeId,
        scannedAt: typeof radar.scannedAt === "number" ? radar.scannedAt : null,
        totalMatched: typeof radar.totalMatched === "number" ? radar.totalMatched : rawSessions.length,
        truncated: Boolean(radar.truncated),
        sessions: rawSessions.slice(0, sessionLimit).map((entry): BrokerBriefSessionItem => ({
          nodeId: entry.identity.nodeId,
          harness: entry.identity.harness,
          nativeSessionId: entry.identity.nativeSessionId,
          state: entry.activity.state,
          lastActivityAt: entry.activity.lastActivityAt ?? null,
          ageSeconds: entry.activity.ageSeconds ?? null,
          repoName: entry.repoName ?? null,
          branch: entry.branch ?? null,
          changedFileCount: entry.changedFileCount,
          hasBlocker: entry.hasBlocker,
          linkedAgentIds: entry.links
            .filter((link) => link.kind === "agent")
            .map((link) => link.id),
        })),
      };
    }, deadlineMono);

    const flightsOutcomePromise = runWithBudget(async () => {
      const ownerScope: "session" | "agent" | "unavailable" = requesterSessionId
        ? "session"
        : requesterId
          ? "agent"
          : "unavailable";
      const ownerId = requesterSessionId ?? requesterId ?? null;
      if (ownerScope === "unavailable" || !ownerId) {
        return {
          ownerId: null,
          ownerScope: "unavailable" as const,
          totalMatched: 0,
          truncated: false,
          flights: [] as BrokerBriefFlightItem[],
        };
      }
      const flightsMap = deps.readFlights?.();
      if (!flightsMap) {
        throw new Error("flight_inventory_unavailable");
      }
      // Shared exact-ownership predicate used by both HTTP /v1/brief and MCP
      // `query` flights: checks originating session only (never replyToSessionId/
      // parents/forks) and intersects requesterId when both are provided.
      const owned = queryExactOwnedFlights(
        { flights: flightsMap, knownInvocations: deps.knownInvocations },
        { requesterSessionId, requesterId, limit: flightLimit },
      );
      return {
        ownerId,
        ownerScope,
        totalMatched: owned.totalMatched,
        truncated: owned.totalMatched > owned.flights.length,
        flights: owned.flights.map(projectBriefFlight),
      };
    }, deadlineMono);

    const quotasOutcomePromise = runWithBudget(async () => {
      const endpoints = deps.readEndpoints?.() ?? {};
      const quotaUrl = new URL("http://local/v1/provider-quotas?limit=24");
      const read = deps.readQuotas
        ? deps.readQuotas(endpoints, nowMs)
        : readProviderQuotas(endpoints, deps.nodeId, quotaUrl, nowMs);
      return {
        availability: read.availability,
        windows: read.windows,
        truncated: Boolean(read.coverage?.truncated),
      };
    }, deadlineMono);

    const [nodeOutcome, agentsOutcome, sessionsOutcome, flightsOutcome, quotasOutcome] = await Promise.all([
      nodeOutcomePromise,
      agentsOutcomePromise,
      sessionsOutcomePromise,
      flightsOutcomePromise,
      quotasOutcomePromise,
    ]);

    const nodeRecord = nodeOutcome.status === "ok" ? nodeOutcome.value : null;
    const flightsSectionStatus: BrokerBriefSectionStatus =
      flightsOutcome.status === "ok" && flightsOutcome.value.ownerScope === "unavailable"
        ? "unscoped"
        : flightsOutcome.status;
    const sections = {
      node: nodeOutcome.status,
      agents: agentsOutcome.status,
      sessions: sessionsOutcome.status,
      flights: flightsSectionStatus,
      quotas: quotasOutcome.status,
    } as const;
    const timedOut = (Object.entries(sections) as Array<[keyof typeof sections, BrokerBriefSectionStatus]>)
      .filter(([, status]) => status === "timed_out")
      .map(([name]) => name);
    const elapsedMs = Math.max(0, Math.round(performance.now() - startedMono));
    const allOk = Object.values(sections).every((status) => status === "ok") && elapsedMs <= budgetMs;

    const body: BrokerBriefPayload = {
      schema: BROKER_BRIEF_SCHEMA,
      generatedAt: nowMs,
      node: {
        id: nodeRecord?.id ?? deps.nodeId,
        name: nodeRecord?.name ?? null,
        hostName: nodeRecord?.hostName ?? null,
      },
      agents: agentsOutcome.status === "ok"
        ? agentsOutcome.value
        : { totalMatched: 0, truncated: false, candidates: [] },
      sessions: sessionsOutcome.status === "ok"
        ? sessionsOutcome.value
        : { nodeId: deps.nodeId, scannedAt: null, totalMatched: 0, truncated: false, sessions: [] },
      flights: flightsOutcome.status === "ok"
        ? flightsOutcome.value
        : {
            ownerId: requesterSessionId ?? requesterId ?? null,
            ownerScope: requesterSessionId ? "session" : requesterId ? "agent" : "unavailable",
            totalMatched: 0,
            truncated: false,
            flights: [],
          },
      quotas: quotasOutcome.status === "ok"
        ? quotasOutcome.value
        : { availability: "unknown", windows: [], truncated: false },
      coverage: {
        status: allOk ? "complete" : "partial",
        budgetMs,
        elapsedMs,
        sections: { ...sections },
        timedOut,
      },
    };

    return { status: 200, body };
  };
}
