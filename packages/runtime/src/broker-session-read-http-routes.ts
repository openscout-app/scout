/** Session and machine observation: tail, topology, budget, quotas, briefs and graphs. */
import { performance } from "node:perf_hooks";
import { redactSecretsDeep } from "@openscout/agent-sessions/secret-redaction";
import { readSessionCausalGraph } from "./broker-session-graph-read.js";
import { tailDiscoveryRevision } from "./tail/service.js";
import { serveTailPage } from "./tail/page-stream.js";
import { serveTailSseStream } from "./tail/sse-stream.js";
import { writeSseFrame } from "./sse-wire.js";
import { budgetRead, budgetWrite, type BudgetQuery } from "./broker-budget.js";
import { readProviderQuotas, summarizeLocalHarnessReadiness } from "./broker-provider-quota-read.js";
import { readObservedSessions } from "./broker-observed-sessions-read.js";
import {
  json,
  jsonWithHeaders,
  notFound,
  readRequestBody,
  serverTimingHeader,
} from "./broker-http-helpers.js";
import { parseTailLimit, parseTailRecentFilters } from "./broker-repo-tail-service.js";
import type { DiscoverySnapshot, TailDiscoveryOptions, TailDiscoveryScope } from "./tail/types.js";
import { TAIL_SESSION_USAGE_MAX_REFS } from "./tail/session-usage.js";
import type { BrokerRouteContext } from "./broker-http-route-context.js";
import { badRequest } from "./broker-http-route-helpers.js";

const tailDiscoveryScopes = new Set<TailDiscoveryScope>(["hot", "shallow", "deep", "all"]);

function parseTailDiscoveryScope(value: string | null): TailDiscoveryScope | undefined {
  const normalized = value?.trim();
  if (!normalized) return undefined;
  return tailDiscoveryScopes.has(normalized as TailDiscoveryScope)
    ? (normalized as TailDiscoveryScope)
    : undefined;
}

function parseTailDiscoveryLimit(value: string | null): number | undefined {
  if (!value?.trim()) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(parsed, 1_000) : undefined;
}

function tailDiscoveryProcessKey(source: string, cwd: string | null | undefined): string | null {
  const cleanCwd = cwd?.trim();
  return cleanCwd ? `${source}\u0000${cleanCwd}` : null;
}

function trimTailDiscoverySnapshot(
  snapshot: DiscoverySnapshot,
  limit: number | undefined,
): DiscoverySnapshot {
  if (!limit || limit <= 0) return snapshot;
  const transcripts = snapshot.transcripts.slice(0, limit);
  const transcriptProcessKeys = new Set(
    transcripts
      .map((transcript) => tailDiscoveryProcessKey(transcript.source, transcript.cwd))
      .filter((key): key is string => Boolean(key)),
  );
  const processIds = new Set<string>();
  const processes: DiscoverySnapshot["processes"] = [];
  for (const process of snapshot.processes) {
    const key = tailDiscoveryProcessKey(process.source, process.cwd);
    if (!key || !transcriptProcessKeys.has(key)) continue;
    const processId = `${process.source}\u0000${process.pid}`;
    if (processIds.has(processId)) continue;
    processIds.add(processId);
    processes.push(process);
    if (processes.length >= limit) break;
  }
  for (const process of snapshot.processes) {
    if (processes.length >= limit) break;
    const processId = `${process.source}\u0000${process.pid}`;
    if (processIds.has(processId)) continue;
    processIds.add(processId);
    processes.push(process);
  }
  return {
    ...snapshot,
    processes,
    transcripts,
  };
}

function parseTailDiscoveryPid(value: string | null): number | undefined {
  if (!value?.trim() || !/^\d+$/u.test(value.trim())) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * `parentChain=0` keeps each process's `parentChain` as an empty array (up to
 * ten ancestors per process, each with its full command line); `pid=<n>` keeps
 * only that process and the transcripts in its folder. Totals still describe
 * the whole host.
 */
function shapeTailDiscoverySnapshot(
  snapshot: DiscoverySnapshot,
  options: { includeParentChain: boolean; pid: number | undefined },
): DiscoverySnapshot {
  if (options.includeParentChain && options.pid === undefined) return snapshot;
  let processes = snapshot.processes;
  let transcripts = snapshot.transcripts;
  if (options.pid !== undefined) {
    processes = processes.filter((process) => process.pid === options.pid);
    const keys = new Set(
      processes
        .map((process) => tailDiscoveryProcessKey(process.source, process.cwd))
        .filter((key): key is string => Boolean(key)),
    );
    transcripts = transcripts.filter((transcript) => {
      const key = tailDiscoveryProcessKey(transcript.source, transcript.cwd);
      return key !== null && keys.has(key);
    });
  }
  if (!options.includeParentChain) {
    processes = processes.map((process) => ({ ...process, parentChain: [] }));
  }
  return { ...snapshot, processes, transcripts };
}

export async function handleFleetQuotaRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method } = ctx;
  const { deps } = ctx.services;

  if (method === "GET" && url.pathname === "/v1/fleet/provider-quotas") {
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest) {
      json(response, 403, { error: "forbidden" }); return true;
    }
    if (!deps.readFleetProviderQuotas) { json(response, 503, { error: "fleet_provider_quotas_unavailable" }); return true; }
    try {
      json(response, 200, await deps.readFleetProviderQuotas(url));
    } catch (error) {
      json(response, error instanceof TypeError ? 400 : 503, {
        error: error instanceof TypeError ? "invalid_quota_query" : "fleet_provider_quotas_unavailable",
      });
    }
    return true;
  }

  return false;
}

export async function handleTailRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method } = ctx;
  const {
    nodeId,
    brokerService,
    brokerRepoTailService,
    getHarnessTopologySnapshot,
    getTailDiscovery,
    readTailSessionUsage,
    proxyRemoteTailRecent,
    nudgeHarnessTopologyScan,
    sessionNameService,
  } = ctx.services;

  if (method === "GET" && url.pathname === "/v1/topology/snapshot") {
    const observed = ctx.services.deps.swarmSources;
    const stream = url.searchParams.get("watch") === "swarms";
    if (stream || url.searchParams.get("projection") === "swarms") {
      const allowed = () => {
        const transport = request.transportContext;
        return !!transport && ["loopback", "unix-socket"].includes(transport.transport)
          && !transport.peer && !transport.guest && !transport.scoped
          && request.headers["x-openscout-forwarded-node-id"] === undefined
          && !ctx.localCallerRefused() && !ctx.access.restricted()
          && (ctx.access.principal?.kind === "local_process" || ctx.access.principal?.kind === "local_operator");
      };
      if (!allowed()) { json(response, 403, { error: "forbidden" }); return true; }
      if (stream) {
        if (!observed) { json(response, 503, { error: "unavailable" }); return true; }
        response.writeHead(200, {
          "content-type": "text/event-stream", "cache-control": "private, no-store, no-transform",
        });
        let closed = false;
        let unsubscribe: (() => void) | undefined;
        const stop = () => { closed = true; unsubscribe?.(); };
        request.on("close", stop);
        response.on("close", stop);
        response.on("error", stop);
        unsubscribe = observed.watch(revision => {
          if (closed || response.writableEnded || response.destroyed) { stop(); return; }
          if (!allowed()) { stop(); response.end(); return; }
          if (!writeSseFrame(response, "swarm.sources", { revision, heartbeatMs: observed.heartbeatMs })) stop();
        });
        if (closed) unsubscribe();
        return true;
      }
      const snapshot = await getHarnessTopologySnapshot(false);
      const stamped = await observed?.read();
      if (!allowed()) { json(response, 403, { error: "forbidden" }); return true; }
      json(response, 200, stamped ?? snapshot);
      return true;
    }
    json(response, 200, await getHarnessTopologySnapshot(url.searchParams.get("force") === "1"));
    return true;
  }

  const sessionProjection = url.searchParams.get("projection") === "sessions";
  const transport = request.transportContext;
  const localReader = transport && ["loopback", "unix-socket"].includes(transport.transport)
    && !transport.peer && !transport.guest && !transport.scoped && request.headers["x-openscout-forwarded-node-id"] === undefined
    && (!transport.principal || ["local_process", "local_operator"].includes(transport.principal.kind));
  if (sessionProjection && (url.pathname === "/v1/tail/recent" || url.pathname === "/v1/tail/stream")) {
    if (!localReader) {
      json(response, 403, { error: "local_session_projection_only" });
      return true;
    }
  }

  // Only the unfiltered local inventory can use this token. The owner
  // stamps the exact snapshot it returned and the authority on its titles.
  const observe = localReader && request.headers["x-scout-observe-discovery"] === "1";
  function discoveryRevision(snapshot?: DiscoverySnapshot) {
    const current = tailDiscoveryRevision(snapshot);
    if (!current || !sessionNameService) return current;
    const names = sessionNameService.revision();
    return names ? current + "." + names : null;
  }

  if (method === "GET" && (url.pathname === "/v1/tail/discover" || url.pathname === "/v1/mesh/tail/discover")) {
    const isMeshRead = url.pathname === "/v1/mesh/tail/discover";
    const force = !isMeshRead && (url.searchParams.get("force") === "1" || url.searchParams.get("force") === "true");
    const scope = parseTailDiscoveryScope(url.searchParams.get("scope"));
    const parsedLimit = parseTailDiscoveryLimit(url.searchParams.get("limit"));
    const limit = isMeshRead ? Math.min(parsedLimit ?? 500, 500) : parsedLimit;
    const start = performance.now();
    const discoveryOptions: TailDiscoveryOptions = {
      force,
      ...(scope ? { scope } : {}),
      ...(limit !== undefined ? { limit } : {}),
    };
    const timingDesc = [scope, limit ? `limit-${limit}` : null].filter(Boolean).join("-");
    const parentChainParam = url.searchParams.get("parentChain")?.trim().toLowerCase();
    const snapshot = await getTailDiscovery(discoveryOptions);
    const revision = observe && !isMeshRead && !url.search ? discoveryRevision(snapshot) : null;
    const shaped = trimTailDiscoverySnapshot(
      shapeTailDiscoverySnapshot(snapshot, {
        includeParentChain: !isMeshRead && !(parentChainParam === "0" || parentChainParam === "false"),
        pid: isMeshRead ? undefined : parseTailDiscoveryPid(url.searchParams.get("pid")),
      }),
      limit,
    );
    const named = sessionNameService
      ? { ...shaped, transcripts: sessionNameService.applyToTranscripts(shaped.transcripts) }
      : shaped;
    const payload = isMeshRead ? redactSecretsDeep(named) : named;
    jsonWithHeaders(response, 200, payload, {
      ...(revision ? { "X-Scout-Discovery-Revision": revision } : {}),
      "Server-Timing": serverTimingHeader([{
        name: force ? "tail-discover-force" : "tail-discover",
        dur: performance.now() - start,
        ...(timingDesc ? { desc: timingDesc } : {}),
      }]),
    });
    return true;
  }

  const budgetSession = method === "GET" ? url.pathname.match(/^\/v1\/budget\/sessions\/([^/]+)$/) : null;
  if (budgetSession || (method === "GET" && (url.pathname === "/v1/budget/usage" || url.pathname === "/v1/budget/summary"))
    || (method === "POST" && url.pathname === "/v1/budget/usage")) {
    let query: BudgetQuery;
    try {
      query = method === "GET" ? budgetRead(url, budgetSession?.[1])
        : budgetWrite(await readRequestBody(request, { maxBytes: 1024 * 1024 }));
    } catch (error) {
      badRequest(response, error);
      return true;
    }
    if (!brokerService.budget) {
      json(response, 503, { error: "budget_storage_unavailable" });
      return true;
    }
    try {
      json(response, 200, await brokerService.budget(query));
    } catch {
      json(response, 503, { error: "budget_storage_unavailable" });
    }
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/tail/usage") {
    if (!readTailSessionUsage) {
      notFound(response);
      return true;
    }
    const refs = url.searchParams.getAll("sessionId")
      .flatMap((value) => value.split(","))
      .map((value) => value.trim())
      .filter(Boolean);
    if (refs.length === 0) {
      badRequest(response, new Error("sessionId is required"));
      return true;
    }
    if (refs.length > TAIL_SESSION_USAGE_MAX_REFS) {
      badRequest(response, new Error(`at most ${TAIL_SESSION_USAGE_MAX_REFS} sessionId values`));
      return true;
    }
    json(response, 200, await readTailSessionUsage(refs));
    return true;
  }

  if ((method === "GET" || method === "POST") && url.pathname === "/v1/repo-watch/warm") {
    void brokerRepoTailService.warmRepoWatchSnapshot("http-nudge");
    json(response, 202, { ok: true, status: "queued" });
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/repo-watch/snapshot") {
    json(response, 200, await brokerRepoTailService.readRepoWatchSnapshotForUrl(url));
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/tail/files") {
    if (!ctx.services.fileStream) json(response, 503, { error: "file_stream_unavailable" });
    else await ctx.services.fileStream(request, response, false);
    return true;
  }
  if (method === "POST" && url.pathname === "/v1/mesh/tail/files") {
    if (!ctx.services.fileStream) json(response, 503, { error: "file_stream_unavailable" });
    else await ctx.services.fileStream(request, response, true);
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/tail/recent") {
    try { parseTailRecentFilters(url); } catch { json(response, 400, { error: "invalid_tail_filters" }); return true; }
    const requestedNodeId = url.searchParams.get("nodeId")?.trim();
    if (!sessionProjection && requestedNodeId && requestedNodeId !== nodeId) {
      if (!proxyRemoteTailRecent) {
        json(response, 503, { error: "remote_tail_unavailable" });
        return true;
      }
      const proxied = await proxyRemoteTailRecent(requestedNodeId, url);
      json(response, proxied.status, proxied.body);
      return true;
    }
    if (sessionProjection) {
      // This projection has a single scope: the complete local tail. Never
      // answer a restricted query with the unfiltered page.
      const allowed = new Set(["limit", "transcripts", "projection", "wait"]);
      if ([...url.searchParams.keys()].some(key => !allowed.has(key))
        || !["1", "true"].includes(url.searchParams.get("transcripts") ?? "")) {
        json(response, 400, { error: "invalid_session_projection" });
        return true;
      }
      const page = await brokerRepoTailService.sessions.read(parseTailLimit(url), url.searchParams.get("wait") === "1");
      jsonWithHeaders(response, 200, page, { "cache-control": "no-store" });
      return true;
    }
    const result = await brokerRepoTailService.readTailRecentPayloadWithTiming(url);
    jsonWithHeaders(response, 200, result.payload, {
      "Server-Timing": serverTimingHeader(result.timings),
    });
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/mesh/tail/recent") {
    let filters: ReturnType<typeof parseTailRecentFilters>;
    try { filters = parseTailRecentFilters(url); } catch { json(response, 400, { error: "invalid_tail_filters" }); return true; }
    if (!filters.sessionId?.trim() && !filters.query?.trim()) {
      json(response, 400, { error: "session_or_query_required", detail: "GET /v1/mesh/tail/recent requires sessionId or query" });
      return true;
    }
    const sanitized = new URL(url.toString());
    const parsedLimit = Number.parseInt(sanitized.searchParams.get("limit") ?? "40", 10);
    const boundedLimit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(parsedLimit, 100) : 40;
    sanitized.searchParams.set("limit", String(boundedLimit));
    const result = await brokerRepoTailService.readTailRecentPayloadWithTiming(sanitized);
    jsonWithHeaders(response, 200, redactSecretsDeep(result.payload), {
      "Server-Timing": serverTimingHeader(result.timings),
    });
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/tail/stream") {
    if (sessionProjection && url.searchParams.get("format") === "page") {
      const allowed = new Set(["limit", "projection", "format"]);
      if ([...url.searchParams.keys()].some(key => !allowed.has(key))) {
        json(response, 400, { error: "invalid_session_projection" });
        return true;
      }
      serveTailPage(request, response, brokerRepoTailService.sessions, parseTailLimit(url));
      return true;
    }
    serveTailSseStream({
      request, response, url,
      sessions: sessionProjection ? brokerRepoTailService.sessions : undefined,
      discovery: observe && sessionProjection && [...url.searchParams.keys()].every(
        key => ["projection", "limit", "since", "sinceEpoch"].includes(key),
      ) ? discoveryRevision : undefined,
    });
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/topology/nudge") {
    json(response, 200, await nudgeHarnessTopologyScan());
    return true;
  }

  return false;
}

export async function handleRepoDiffRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method, access } = ctx;
  const { nodeId, readRepoDiff } = ctx.services;

  // Same local tier as repo-watch/tail reads; never starts the private web app.
  if (method === "GET" && url.pathname === "/v1/repo-diff/worktree") {
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest) {
      json(response, 403, { error: "forbidden" }); return true;
    }
    const result = await readRepoDiff(
      url,
      repo => access.permits({ action: "read", host: nodeId, repo, resourceId: repo }),
      { restricted: access.restricted() },
    );
    json(response, result.status, result.body); return true;
  }

  return false;
}

export async function handleObservedSessionRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method, localCallerRefused } = ctx;
  const {
    nodeId,
    runtime,
    readSessionMaterials,
    readSessionBrief,
    readNormalizedSession,
    readSessionRawSlice,
  } = ctx.services;

  // Pure public adapter observation; never refreshes private provider dashboards.
  if (method === "GET" && url.pathname === "/v1/provider-quotas") {
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest) {
      json(response, 403, { error: "forbidden" }); return true;
    }
    if (!runtime.peek) { json(response, 503, { error: "provider_quotas_unavailable" }); return true; }
    try { json(response, 200, readProviderQuotas(runtime.peek!().endpoints, nodeId, url)); }
    catch (error) { json(response, error instanceof TypeError ? 400 : 503, { error: error instanceof TypeError ? "invalid_quota_query" : "provider_quotas_unavailable" }); }
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/mesh/provider-quotas") {
    if (!runtime.peek) { json(response, 503, { error: "provider_quotas_unavailable" }); return true; }
    try {
      const endpoints = runtime.peek().endpoints;
      const quotas = readProviderQuotas(endpoints, nodeId, url);
      json(response, 200, {
        ...quotas,
        nodeId,
        harnesses: summarizeLocalHarnessReadiness(endpoints, nodeId),
      });
    } catch (error) {
      json(response, error instanceof TypeError ? 400 : 503, { error: error instanceof TypeError ? "invalid_quota_query" : "provider_quotas_unavailable" });
    }
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/observed-sessions/materials") {
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest) { json(response, 403, { error: "forbidden" }); return true; }
    const result = await readSessionMaterials(url); json(response, result.status, result.body); return true;
  }

  if (method === "GET" && url.pathname === "/v1/observed-sessions/brief") {
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest) { json(response, 403, { error: "forbidden" }); return true; }
    const result = await readSessionBrief(url); json(response, result.status, result.body); return true;
  }
  // Normalized sessions and their raw slices stay on this machine: no mesh variant.
  if (method === "GET" && url.pathname === "/v1/observed-sessions/normalized") {
    if (localCallerRefused()) { json(response, 403, { error: "forbidden" }); return true; }
    const result = await readNormalizedSession(url); json(response, result.status, result.body); return true;
  }

  if (method === "GET" && url.pathname === "/v1/observed-sessions/raw") {
    if (localCallerRefused()) { json(response, 403, { error: "forbidden" }); return true; }
    const result = await readSessionRawSlice(url); json(response, result.status, result.body); return true;
  }

  return false;
}

export async function handleSessionBriefRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method } = ctx;
  const {
    deps,
    nodeId,
    runtime,
    managedSessionHttpService,
    sessionNameService,
    readSessionBrief,
    readSessionRadar,
    readBrokerBrief,
  } = ctx.services;

  if (method === "GET" && url.pathname === "/v1/brief") {
    const tc = request.transportContext;
    if (
      !tc
      || tc.transport === "remote"
      || tc.guest
      || tc.scoped
      || tc.peer
      || request.headers["x-openscout-forwarded-node-id"] !== undefined
      || request.headers["forwarded"] !== undefined
      || request.headers["x-forwarded-for"] !== undefined
      || request.headers["origin"] !== undefined
    ) {
      json(response, 403, { error: "forbidden" });
      return true;
    }
    const result = await readBrokerBrief(url);
    json(response, result.status, result.body);
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/observed-sessions/radar") {
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest) { json(response, 403, { error: "forbidden" }); return true; }
    const result = await readSessionRadar(url); json(response, result.status, result.body); return true;
  }

  // Cross-host live session radar and brief (control tier): bounded, redacted
  // summaries over this host's observed sessions. Guests never reach them.
  if (method === "GET" && url.pathname === "/v1/mesh/observed-sessions/brief") {
    if (request.transportContext?.guest) { json(response, 403, { error: "forbidden" }); return true; }
    const result = await readSessionBrief(url); json(response, result.status, result.body); return true;
  }

  if (method === "GET" && url.pathname === "/v1/mesh/observed-sessions/radar") {
    if (request.transportContext?.guest) { json(response, 403, { error: "forbidden" }); return true; }
    const result = await readSessionRadar(url); json(response, result.status, result.body); return true;
  }

  if (method === "GET" && (url.pathname === "/v1/observed-sessions" || url.pathname === "/v1/observed-sessions/resolve")) {
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest) { json(response, 403, { error: "forbidden" }); return true; }
    const result = readObservedSessions({ nodeId, readCache: deps.readObservedSessionCache,
      readEndpoints: runtime.peek ? () => runtime.peek!().endpoints : undefined,
      nameSessions: sessionNameService ? (inventory) => sessionNameService.applyToObservedInventory(inventory) : undefined },
      url, url.pathname.endsWith("/resolve"));
    json(response, result.status, result.body); return true;
  }

  if (method === "GET" && url.pathname === "/v1/pairing/sessions") {
    try {
      json(response, 200, await managedSessionHttpService.listPairingSessionCandidates());
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  return false;
}

export async function handleSessionGraphRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { response, url, method } = ctx;
  const { runtime, knownInvocations, getHarnessTopologySnapshot, getTailDiscovery } = ctx.services;

  const sessionGraphMatch = method === "GET"
    ? url.pathname.match(/^\/v1\/sessions\/([^/]+)\/graph$/)
    : null;
  if (sessionGraphMatch) {
    const sessionRef = decodeURIComponent(sessionGraphMatch[1] ?? "").trim();
    if (!sessionRef) {
      json(response, 400, { error: "session_ref_required" });
      return true;
    }
    const flights = runtime.peek?.().flights ?? {};
    const [discovery, topology] = await Promise.all([
      Promise.resolve(getTailDiscovery(false)).catch(() => null),
      Promise.resolve(getHarnessTopologySnapshot(false)).catch(() => null),
    ]);
    json(response, 200, readSessionCausalGraph(
      {
        knownInvocations,
        flights,
        flightForInvocation: (invocationId) => runtime.flightForInvocation(invocationId),
        discovery,
        topology: topology as import("./harness-topology/types.js").HarnessTopologySnapshot | null,
      },
      sessionRef,
    ));
    return true;
  }

  return false;
}
