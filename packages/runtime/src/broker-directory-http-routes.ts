import { endpointDirectory, registryValues } from "./registry.js";
/** Agent directory, roster, aliases, capabilities, endpoints, and A2A cards and RPC. */
import { isValidA2AApprovalDecision } from "@openscout/protocol";
import type {
  A2AApprovalDecideRequest,
  A2AApprovalStatus,
  A2AJsonRpcRequest,
  AgentRosterImportRequest,
  RosterProjectCodeSetRequest,
  RouteAliasListRequest,
  RouteAliasMutationRequest,
  RouteAliasResolveRequest,
  RouteAliasSetRequest,
  SessionNameListResult,
  SessionNameSetRequest,
} from "@openscout/protocol";
import { searchBrokerAgents } from "./broker-agent-search.js";
import { SessionNameTargetError } from "./session-names.js";
import {
  brokerAttributionFor,
  brokerAttributionRequiresOperator,
  brokerPersonActorIds,
} from "./broker-attribution.js";
import { a2aJsonRpcError } from "./broker-a2a-service.js";
import {
  a2aJson,
  json,
  notFound,
  parseBooleanQueryParam,
  parseSince,
  readRequestBody,
  senderUnverified,
} from "./broker-http-helpers.js";
import { upsertScoutAgentCardFromInput, type ExternalAgentCardInput } from "./scout-agent-cards.js";
import { BrokerRouteAliasError } from "./broker-route-alias-service.js";
import { AgentRosterError, withRosterTags } from "./agent-roster-service.js";
import type { BrokerRouteContext } from "./broker-http-route-context.js";
import { badRequest } from "./broker-http-route-helpers.js";

export async function handleAliasRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method, forwardAliasIfRemote } = ctx;
  const { nodeId, operatorActorId, routeAliasService, agentRosterService } = ctx.services;
  const aliasItemMatch = method === "PATCH" || method === "DELETE"
    ? url.pathname.match(/^\/v1\/aliases\/([^/]+)$/)
    : null;
  const aliasHistoryMatch = method === "GET"
    ? url.pathname.match(/^\/v1\/aliases\/([^/]+)\/history$/)
    : null;

  const handleAliasError = (error: unknown): void => {
    if (error instanceof BrokerRouteAliasError) {
      json(response, error.code === "not_authorized" ? 403 : error.code === "unknown_alias" ? 404 : error.code === "revision_conflict" ? 409 : 400, {
        error: error.code,
        detail: error.message,
        ...(error.details ?? {}),
      });
      return;
    }
    badRequest(response, error);
  };

  if (url.pathname === "/v1/roster" || url.pathname.startsWith("/v1/roster/")) {
    // Local tier. Refused here too, so verify-warn ingress cannot let a peer
    // read or rename the roster (same rule as the other machine-local routes).
    const context = request.transportContext;
    if (context && (context.transport === "remote" || context.guest || context.scoped)) {
      json(response, 403, { error: "local_only", detail: "the agent roster is machine-local" });
      return true;
    }
    if (!agentRosterService) {
      json(response, 503, { error: "roster_unavailable", detail: "the agent roster requires broker SQLite persistence" });
      return true;
    }
    const handleRosterError = (error: unknown): void => {
      if (error instanceof AgentRosterError) {
        json(response, error.code === "project_code_held" ? 409 : error.code === "unknown_project" ? 404 : 400, {
          error: error.code,
          detail: error.message,
          ...(error.details ?? {}),
        });
        return;
      }
      badRequest(response, error);
    };
    if (method === "GET" && url.pathname === "/v1/roster") {
      const list = agentRosterService.list();
      const head = url.searchParams.get("revision") === "1" && agentRosterService.labelHead;
      json(response, 200, head ? { ...list, revision: head.stamp(), heartbeatMs: head.heartbeatMs } : list);
      return true;
    }
    if (method === "POST" && url.pathname === "/v1/roster/projects/code") {
      try {
        const body = await readRequestBody<RosterProjectCodeSetRequest>(request);
        json(response, 200, { project: agentRosterService.setProjectCode(body) });
      } catch (error) {
        handleRosterError(error);
      }
      return true;
    }
    if (method === "POST" && url.pathname === "/v1/roster/import") {
      try {
        const body = await readRequestBody<AgentRosterImportRequest>(request);
        if (!body || !Array.isArray(body.entries)) {
          json(response, 400, { error: "invalid_import", detail: "the body needs an entries array of { agentId, number, projectCode }" });
          return true;
        }
        json(response, 200, agentRosterService.importEntries(body));
      } catch (error) {
        handleRosterError(error);
      }
      return true;
    }
    if (method === "POST" && url.pathname === "/v1/roster/resolve") {
      try {
        const body = await readRequestBody<{ address?: string }>(request);
        json(response, 200, agentRosterService.resolve(String(body?.address ?? "")));
      } catch (error) {
        handleRosterError(error);
      }
      return true;
    }
  }

  if ((url.pathname.startsWith("/v1/aliases") || url.pathname.startsWith("/v1/mesh/aliases")) && !routeAliasService) {
    json(response, 503, { error: "aliases_unavailable", detail: "route aliases require broker SQLite persistence" });
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/aliases") {
    try {
      const body = await readRequestBody<RouteAliasSetRequest>(request);
      if (await forwardAliasIfRemote(body.scope?.nodeId, url.pathname, "POST", body)) return true;
      json(response, 201, { binding: routeAliasService!.set(body) });
    } catch (error) {
      handleAliasError(error);
    }
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/aliases") {
    try {
      const query: RouteAliasListRequest = {
        scope: {
          projectKey: url.searchParams.get("projectKey") ?? undefined,
          projectRoot: url.searchParams.get("projectRoot") ?? undefined,
          nodeId: url.searchParams.get("nodeId") ?? undefined,
        },
        targetAgentId: url.searchParams.get("targetAgentId") ?? undefined,
        targetSessionId: url.searchParams.get("targetSessionId") ?? undefined,
        includeInactive: parseBooleanQueryParam(url.searchParams.get("includeInactive")) ?? false,
        limit: Math.max(1, Math.min(Number.parseInt(url.searchParams.get("limit") ?? "200", 10) || 200, 1_000)),
        caller: {
          actorId: url.searchParams.get("actorId") ?? operatorActorId,
          currentDirectory: url.searchParams.get("currentDirectory") ?? undefined,
          nodeId,
        },
      };
      if (await forwardAliasIfRemote(query.scope?.nodeId, `${url.pathname}${url.search}`, "GET")) return true;
      json(response, 200, { bindings: routeAliasService!.list(query) });
    } catch (error) {
      handleAliasError(error);
    }
    return true;
  }

  // /v1/mesh/aliases/resolve is the remote-tier twin (mesh trust cone §4):
  // signed peers resolve aliases here in enforce mode; the local-tier route
  // below stays loopback-only and is never widened.
  if (method === "POST" && (url.pathname === "/v1/aliases/resolve" || url.pathname === "/v1/mesh/aliases/resolve")) {
    try {
      const body = await readRequestBody<RouteAliasResolveRequest>(request);
      if (await forwardAliasIfRemote(body.scope?.nodeId, url.pathname, "POST", body)) return true;
      json(response, 200, routeAliasService!.resolve(body));
    } catch (error) {
      handleAliasError(error);
    }
    return true;
  }

  if (method === "GET" && aliasHistoryMatch) {
    try {
      if (await forwardAliasIfRemote(url.searchParams.get("nodeId") ?? undefined, `${url.pathname}${url.search}`, "GET")) return true;
      json(response, 200, { history: routeAliasService!.history(decodeURIComponent(aliasHistoryMatch[1]!)) });
    } catch (error) {
      handleAliasError(error);
    }
    return true;
  }

  if (method === "PATCH" && aliasItemMatch) {
    try {
      const body = await readRequestBody<RouteAliasMutationRequest>(request);
      if (await forwardAliasIfRemote(body.scope?.nodeId, url.pathname, "PATCH", body)) return true;
      json(response, 200, { binding: routeAliasService!.repoint(decodeURIComponent(aliasItemMatch[1]!), body) });
    } catch (error) {
      handleAliasError(error);
    }
    return true;
  }

  if (method === "DELETE" && aliasItemMatch) {
    try {
      const body: RouteAliasMutationRequest = await readRequestBody<RouteAliasMutationRequest>(request).catch(() => ({}));
      if (await forwardAliasIfRemote(body.scope?.nodeId, url.pathname, "DELETE", body)) return true;
      json(response, 200, { binding: routeAliasService!.unset(decodeURIComponent(aliasItemMatch[1]!), body) });
    } catch (error) {
      handleAliasError(error);
    }
    return true;
  }

  return false;
}

export async function handleA2AApprovalRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method } = ctx;
  const { a2aApprovalStore } = ctx.services;

  const a2aApprovalDecideMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/a2a\/approvals\/([^/]+)\/decide$/)
    : null;
  if (url.pathname === "/v1/a2a/approvals" || a2aApprovalDecideMatch) {
    if (
      request.transportContext?.transport === "remote"
      || request.transportContext?.guest
      || request.transportContext?.scoped
      || request.transportContext?.peer
      || request.headers.origin !== undefined
      || request.headers["x-openscout-forwarded-node-id"] !== undefined
    ) {
      json(response, 403, { error: "local_only", detail: "A2A approval controls are machine-local." });
      return true;
    }
    if (!a2aApprovalStore) {
      json(response, 503, { error: "a2a_approvals_unavailable" });
      return true;
    }
    if (method === "GET" && url.pathname === "/v1/a2a/approvals") {
      const rawStatus = url.searchParams.get("status")?.trim();
      const status: A2AApprovalStatus | "all" =
        rawStatus === "pending" || rawStatus === "approved" || rawStatus === "denied" || rawStatus === "expired"
          ? rawStatus
          : "all";
      const rawLimit = Number(url.searchParams.get("limit"));
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 50;
      const approvals = a2aApprovalStore.list({ status, limit });
      json(response, 200, { approvals });
      return true;
    }
    if (a2aApprovalDecideMatch) {
      if (!brokerAttributionRequiresOperator(request.transportContext)) {
        json(response, 403, { error: "operator_attribution_required" });
        return true;
      }
      try {
        const approvalId = decodeURIComponent(a2aApprovalDecideMatch[1] ?? "");
        const body = await readRequestBody<A2AApprovalDecideRequest>(request, { maxBytes: 16 * 1024, requireJsonContentType: true });
        if (!isValidA2AApprovalDecision(body.decision)) {
          json(response, 400, { error: "invalid_decision", detail: "Expected decision 'approve' or 'deny'." });
          return true;
        }
        const existing = a2aApprovalStore.get(approvalId);
        if (!existing) {
          json(response, 404, { error: "not_found", detail: `A2A approval not found: ${approvalId}` });
          return true;
        }
        if (existing.status !== "pending") {
          json(response, 409, { error: existing.status === "expired" ? "approval_expired" : "already_decided", approval: existing });
          return true;
        }
        const updated = a2aApprovalStore.decide(approvalId, body.decision, {
          note: typeof body.note === "string" ? body.note : undefined,
          decidedBy: typeof body.decidedBy === "string" && body.decidedBy.trim() ? body.decidedBy.trim() : "operator",
        });
        if (!updated) {
          json(response, 404, { error: "not_found" });
          return true;
        }
        if (updated.status === "expired") {
          json(response, 409, { error: "approval_expired", approval: updated });
          return true;
        }
        json(response, 200, { ok: true, approval: updated });
      } catch (error) {
        json(response, 400, { error: "invalid_request", detail: error instanceof Error ? error.message : String(error) });
      }
      return true;
    }
    json(response, 405, { error: "method_not_allowed" });
    return true;
  }

  return false;
}

export async function handleA2ARoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method } = ctx;
  const { a2aService, currentAttributionSnapshot } = ctx.services;
  const a2aAgentCardMatch = method === "GET"
    ? url.pathname.match(/^\/v1\/a2a\/agents\/([^/]+)\/agent-card\.json$/)
    : null;
  const a2aAgentRpcMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/a2a\/agents\/([^/]+)\/rpc$/)
    : null;

  const parseA2AHttpWireContext = (): { kind: "local"; wireFormat: "strict" | "legacy" | "compat"; protocolVersion?: string } | undefined => {
    const rawVersionHeader = request.headers["a2a-version"];
    const protocolVersion = (Array.isArray(rawVersionHeader) ? rawVersionHeader[0] : rawVersionHeader)?.trim() || undefined;
    const rawFormat = url.searchParams.get("format")?.trim() || undefined;
    if (!protocolVersion && !rawFormat) return undefined;
    if (rawFormat && rawFormat !== "strict" && rawFormat !== "legacy" && rawFormat !== "compat") {
      throw Object.assign(new Error(`Unsupported A2A format: ${rawFormat}`), { code: -32602 });
    }
    const wireFormat = rawFormat === "strict" || rawFormat === "legacy" || rawFormat === "compat"
      ? rawFormat
      : protocolVersion?.startsWith("1.")
        ? "strict"
        : protocolVersion?.startsWith("0.")
          ? "legacy"
          : undefined;
    if (!wireFormat) {
      throw Object.assign(new Error(`Unsupported A2A-Version header: ${protocolVersion}`), { code: -32602 });
    }
    if (wireFormat === "strict" && protocolVersion && !protocolVersion.startsWith("1.")) {
      throw Object.assign(new Error("Strict A2A requires protocol version 1.x."), { code: -32602 });
    }
    return { kind: "local", wireFormat, ...(protocolVersion ? { protocolVersion } : {}) };
  };

  if (
    method === "GET"
    && (url.pathname === "/.well-known/agent-card.json" || url.pathname === "/v1/a2a/agent-card.json" || a2aAgentCardMatch)
  ) {
    let wireContext: ReturnType<typeof parseA2AHttpWireContext>;
    try {
      wireContext = parseA2AHttpWireContext();
    } catch (error) {
      a2aJson(response, 400, {
        error: "invalid_request",
        detail: error instanceof Error ? error.message : String(error),
      });
      return true;
    }
    const pathAgentId = a2aAgentCardMatch
      ? decodeURIComponent(a2aAgentCardMatch[1] ?? "")
      : url.searchParams.get("agentId")?.trim() || undefined;
    const card = await a2aService.agentCardForRequest(url.origin, pathAgentId, wireContext);
    if (!card) {
      a2aJson(response, 404, {
        error: "not_found",
        detail: `A2A agent card not found: ${pathAgentId ?? "openscout"}`,
      });
      return true;
    }
    a2aJson(response, 200, card);
    return true;
  }

  if (method === "POST" && (url.pathname === "/a2a" || url.pathname === "/v1/a2a/rpc" || a2aAgentRpcMatch)) {
    try {
      const wireContext = parseA2AHttpWireContext();
      let body = await readRequestBody<A2AJsonRpcRequest>(request);
      if (["message/send", "message/sendStreaming", "SendMessage"].includes(body.method)) {
        const params = body.params as any;
        if (params?.message) {
          const attribution = brokerAttributionFor({ claimedActorId: params.message.metadata?.scoutRequesterId ?? "a2a-client",
            context: request.transportContext, personActorIds: brokerPersonActorIds(currentAttributionSnapshot()), unverifiedPeer: url.pathname.startsWith("/v1/mesh/") });
          body = { ...body, params: { ...params,
            message: { ...params.message, metadata: { ...params.message.metadata, scoutRequesterId: attribution.actorId, attribution } },
            metadata: { ...params.metadata, attribution },
          } };
        }
      }
      const pathAgentId = a2aAgentRpcMatch ? decodeURIComponent(a2aAgentRpcMatch[1] ?? "") : undefined;
      const result = await a2aService.handleJsonRpc(body, url.origin, pathAgentId, wireContext);
      a2aJson(response, result.error ? 200 : 200, result);
    } catch (error) {
      if (senderUnverified(response, error)) return true;
      const withCode = error as Error & { code?: number };
      a2aJson(response, 200, a2aJsonRpcError(
        null,
        typeof withCode.code === "number" ? withCode.code : -32700,
        typeof withCode.code === "number"
          ? (withCode.message || "Invalid A2A request.")
          : `A2A JSON-RPC parse error: ${error instanceof Error ? error.message : String(error)}`,
      ));
    }
    return true;
  }

  return false;
}

export async function handleHomeAndSnapshotRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { response, url, method, denyRemoteMutation } = ctx;
  const { brokerService } = ctx.services;

  if (method === "GET" && url.pathname === "/v1/home") {
    json(response, 200, await brokerService.readHome?.());
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/notification-routing") {
    if (denyRemoteMutation()) return true;
    if (!brokerService.readNotificationRouting) { notFound(response); return true; }
    json(response, 200, await brokerService.readNotificationRouting());
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/agent-directory") {
    if (denyRemoteMutation()) return true;
    if (!brokerService.readAgentDirectory) { notFound(response); return true; }
    json(response, 200, await brokerService.readAgentDirectory());
    return true;
  }

  // /v1/mesh/snapshot is the narrow remote-tier discovery endpoint (mesh trust
  // cone §4): peer discovery (fetchPeerAgents) reads agents & endpoints only.
  // Unbounded local /v1/snapshot is retired; local callers read Spine collections.
  if (method === "GET" && url.pathname === "/v1/mesh/snapshot") {
    if (brokerService.readMeshSnapshotBody) {
      // Encoded once per registry version; `since` does not narrow this scope.
      const body = brokerService.readMeshSnapshotBody();
      response.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-length": body.byteLength });
      response.end(body);
      return true;
    }
    const since = parseSince(url);
    const snapshot = await brokerService.readSnapshot({ since, scope: "agents" });
    json(response, 200, withRosterTags(snapshot, new Map()));
    return true;
  }

  return false;
}

export async function handleCapabilityAndNameRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method } = ctx;
  const { brokerService, sessionNameService } = ctx.services;

  if (method === "GET" && url.pathname === "/v1/capabilities/availability") {
    if (!brokerService.readCapabilityAvailability) {
      notFound(response);
      return true;
    }
    const capabilityId = url.searchParams.get("capabilityId")?.trim();
    if (!capabilityId) {
      badRequest(response, "missing capabilityId");
      return true;
    }
    json(response, 200, await brokerService.readCapabilityAvailability({
      capabilityId,
      methodName: url.searchParams.get("methodName")?.trim() || undefined,
      requireReady: parseBooleanQueryParam(url.searchParams.get("requireReady")),
      force: parseBooleanQueryParam(url.searchParams.get("force")),
    }));
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/capabilities") {
    if (!brokerService.readCapabilities) {
      notFound(response);
      return true;
    }
    json(response, 200, await brokerService.readCapabilities({
      force: parseBooleanQueryParam(url.searchParams.get("force")),
    }));
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/runtime-catalog") {
    if (!brokerService.readRuntimeCatalog) {
      notFound(response);
      return true;
    }
    json(response, 200, await brokerService.readRuntimeCatalog({
      force: parseBooleanQueryParam(url.searchParams.get("force")),
    }));
    return true;
  }

  if (url.pathname === "/v1/session-names") {
    // Session names are machine-local metadata, like the roster.
    const context = request.transportContext;
    if (context && (context.transport === "remote" || context.guest || context.scoped)) {
      json(response, 403, { error: "local_only", detail: "session names are machine-local" });
      return true;
    }
    if (!sessionNameService) {
      json(response, 503, { error: "session_names_unavailable", detail: "session names require broker SQLite persistence" });
      return true;
    }
    if (method === "GET" && url.pathname === "/v1/session-names") {
      json(response, 200, { names: sessionNameService.list() } satisfies SessionNameListResult);
      return true;
    }
    if (method === "POST" && url.pathname === "/v1/session-names") {
      try {
        const body = await readRequestBody<SessionNameSetRequest>(request);
        if (!body || typeof body !== "object" || !("name" in body)) {
          json(response, 400, { error: "invalid_session_name", detail: "the body needs a name (null or empty clears it)" });
          return true;
        }
        json(response, 200, sessionNameService.set(body));
      } catch (error) {
        if (error instanceof SessionNameTargetError) {
          json(response, error.code === "session_not_found" ? 404 : error.code === "ambiguous_session" ? 409 : 400, {
            error: error.code,
            detail: error.message,
            ...(error.candidates.length ? { candidates: error.candidates } : {}),
          });
          return true;
        }
        badRequest(response, error);
      }
      return true;
    }
    json(response, 405, { error: "method_not_allowed" });
    return true;
  }

  return false;
}

export async function handleAgentSearchRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method } = ctx;
  const { runtime, brokerService, agentRosterService } = ctx.services;

  if (method === "GET" && url.pathname === "/v1/agents/search") {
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
    const rawLimit = url.searchParams.get("limit");
    const parsedLimit = rawLimit !== null && /^\d+$/.test(rawLimit) ? Number(rawLimit) : undefined;
    const peek = runtime.peek?.();
    const agents = peek?.agents ?? (await brokerService.readSnapshot({ scope: "agents" })).agents;
    const endpoints = peek?.endpoints ?? (await brokerService.readSnapshot({ scope: "agents" })).endpoints;
    const result = searchBrokerAgents({
      agents,
      endpoints,
      rosterTags: agentRosterService?.tags(),
      query: url.searchParams.get("q") ?? undefined,
      currentDirectory: url.searchParams.get("currentDirectory") ?? undefined,
      limit: parsedLimit,
    });
    json(response, 200, result);
    return true;
  }

  return false;
}

export async function handleEndpointAndCardRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method } = ctx;
  const { runtime, a2aService, deleteEndpoint } = ctx.services;

  if (method === "GET" && url.pathname === "/v1/endpoints") {
    if (!runtime.peek) { json(response, 503, { error: "endpoint_inventory_unavailable" }); return true; }
    const agentId = url.searchParams.get("agentId"), endpointId = url.searchParams.get("endpointId");
    const all = runtime.peek!().endpoints;
    const ids = endpointId ? [endpointId] : agentId
      ? Object.values(endpointDirectory(all)).filter(e => e.agentId === agentId).map(e => e.id)
      : Object.keys(all);
    const endpoints = [...registryValues(all, ids)];
    json(response, 200, { endpoints: endpoints.filter(e => !agentId || e.agentId === agentId) });
    return true;
  }

  // ─── External agent endpoints (SCO-016) ────────────────────────────────────
  if (method === "DELETE" && url.pathname.startsWith("/v1/endpoints/")) {
    const id = decodeURIComponent(url.pathname.slice("/v1/endpoints/".length));
    await deleteEndpoint(id);
    json(response, 200, { ok: true });
    return true;
  }

  // ─── External agent cards (SCO-016) ────────────────────────────────────────
  if (method === "GET" && url.pathname === "/v1/agent-cards") {
    const actorId = url.searchParams.get("agentId")?.trim();
    const cards = actorId
      ? await a2aService.scoutAgentCardsForActor(actorId)
      : await a2aService.listScoutAgentCards();
    json(response, 200, { cards });
    return true;
  }
  if (method === "POST" && url.pathname === "/v1/agent-cards") {
    try {
      const input = await readRequestBody<ExternalAgentCardInput>(request);
      const card = upsertScoutAgentCardFromInput(runtime, input);
      json(response, 200, { ok: true, card });
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  return false;
}
