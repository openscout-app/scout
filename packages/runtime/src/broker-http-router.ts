import { actorDirectory } from "./registry.js";
/**
 * Broker HTTP dispatcher. It resolves principal access, applies the scoped,
 * guest and forwarded-node gates, then offers the request to each route family
 * in a fixed order. The first handler that answers returns true.
 *
 * Order matters: a family that owns a whole prefix answers 404 or 503 for the
 * paths below it. Routes live in the `broker-*-http-routes.ts` modules.
 */
import { TurnCredentialError } from "@openscout/protocol";
import { brokerPrincipalAccess, PrincipalAccessError } from "./broker-principal-access.js";
import { handleShowRoute } from "./broker-shows-http.js";
import { handlePostRoute } from "./broker-posts-http.js";
import { handleRoutineRoute } from "./broker-routines-http.js";
import { handleTrackerRoute } from "./broker-trackers-http.js";
import { handleDeskRoute } from "./broker-desk-http.js";
import { handleWorkspaceSuggestionRoute } from "./workspace-suggestions/http.js";
import { handleWorktreeRetirementRoute } from "./broker-worktree-retirement-http.js";
import { handleFeedWorkRoute } from "./broker-feed-work-http.js";
import { ASSISTANT_CLAIM_HEADER } from "./broker-assistant-claims.js";
import { extractTraceContextFromHeaders, withTraceSpan } from "./trace-context.js";
import { handleAttachmentRoute } from "./broker-attachments-http.js";
import { handleOperatorNotificationRoute } from "./broker-notifications-http.js";
import { handleBrokerTelemetryHttp } from "./broker-telemetry-http.js";
import { SenderUnverifiedError } from "./broker-attribution.js";
import { handleBrokerAccessRoute } from "./broker-access-http-routes.js";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "./portable-types.js";
import { json, notFound, readRequestBody, senderUnverified } from "./broker-http-helpers.js";
import { handleBrokerHttpEntityWriteRoute } from "./broker-http-entity-write-routes.js";
import { handleBrokerGuestRoute } from "./broker-guest-http-routes.js";
import {
  handleBoardStoreRoute,
  handleManualReviewRoute,
  handlePresenceAndVercelBoardRoute,
} from "./broker-board-http-routes.js";
import {
  handleConversationReadRoute,
  handleConversationRoute,
  handleMessageWriteRoute,
} from "./broker-conversation-http-routes.js";
import {
  handleDeliveryAttemptRoute,
  handleDeliveryStatusAndReceiptRoute,
  handleInboxRoute,
} from "./broker-delivery-http-routes.js";
import {
  handleA2AApprovalRoute,
  handleA2ARoute,
  handleAgentSearchRoute,
  handleAliasRoute,
  handleCapabilityAndNameRoute,
  handleEndpointAndCardRoute,
  handleHomeAndSnapshotRoute,
} from "./broker-directory-http-routes.js";
import {
  handleCommandRoute,
  handleDeliverAndInvokeRoute,
  handleFlightListRoute,
  handleFlightReadRoute,
  handleInvocationReadRoute,
} from "./broker-dispatch-http-routes.js";
import {
  handleExecuteRoute,
  handleHarnessLoginRoute,
  handleHostAgentRoute,
  handleHostIdentityRoute,
  handleHostIntegrationRoute,
  handleHostWebRoute,
  handleIntegrationSetupRoute,
} from "./broker-host-http-routes.js";
import { createBrokerRouteContext, createBrokerRouteServices } from "./broker-http-route-context.js";
import type { BrokerHttpRouterDeps } from "./broker-http-router-deps.js";
import {
  handleMachineAndMeshNodeRoute,
  handleMeshDiagnosticsRoute,
  handleMeshPeerReadRoute,
  handleMeshReceiverRoute,
  handleMeshTrustRoute,
} from "./broker-mesh-http-routes.js";
import {
  handleHookAndAttentionRoute,
  handleNativeAttentionRoute,
  handleOperatorDecisionRoute,
  handleOperatorHubRoute,
  handlePermissionRoute,
} from "./broker-operator-http-routes.js";
import {
  handleManagedSessionRoute,
  handleSessionControlRoute,
  handleSessionFollowupQueueRoute,
  handleTerminalSessionRoute,
} from "./broker-session-control-http-routes.js";
import {
  handleFleetQuotaRoute,
  handleObservedSessionRoute,
  handleRepoDiffRoute,
  handleSessionBriefRoute,
  handleSessionGraphRoute,
  handleTailRoute,
} from "./broker-session-read-http-routes.js";
import { handleRoleRoute, handleRoleSlotRoute, handleWorkRoute } from "./broker-work-http-routes.js";

export {
  CHANNEL_INVITE_COMMAND_KINDS,
  type BrokerHttpJournal,
  type BrokerHttpRouterDeps,
  type BrokerHttpRuntime,
  type UnboundedSnapshotWarningEvent,
} from "./broker-http-router-deps.js";

export function createBrokerHttpRouter(
  deps: BrokerHttpRouterDeps,
): (request: RuntimeHttpRequestLike, response: RuntimeHttpResponseLike) => Promise<void> {
  const services = createBrokerRouteServices(deps);
  const {
    host,
    port,
    nodeId,
    meshId,
    operatorActorId,
    brokerService,
    recordFlight,
    guest,
    currentAttributionSnapshot,
    currentNodes,
  } = services;

  const routeRequest = async function(request: RuntimeHttpRequestLike, response: RuntimeHttpResponseLike): Promise<void> {
  const method = request.method ?? "GET";
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? `${host}:${port}`}`);
  let access: ReturnType<typeof brokerPrincipalAccess>;
  try { access = brokerPrincipalAccess(request, url.pathname, deps.operatorHub, deps.verifyTurnCredential); }
  catch (error) {
    request.resume();
    json(response, error instanceof PrincipalAccessError ? error.status : 503, { error: error instanceof PrincipalAccessError ? error.code : "principal_policy_unavailable" });
    return;
  }
  if (access.claims && (access.claims.agentId === operatorActorId || access.claims.agentId === "operator"
    || actorDirectory(currentAttributionSnapshot().actors ?? {})[access.claims.agentId]?.kind === "person")) {
    json(response, 403, { error: "turn_agent_required" }); return;
  }
  const ctx = createBrokerRouteContext(services, { request, response, url, method, access });
  const { forwardedNodeId, personActorIds } = ctx;

  if (await handleOperatorHubRoute(ctx)) return;

  // Mesh trust cone §4 / §11.9 defense in depth: machine-local mutation
  // handlers re-check the transport context themselves, so a remote caller is
  // refused even while the ingress gate runs in verify-warn. Undefined
  // context means the request never crossed the gate (tests, in-process) —
  // treated as local.
  // Guest routes are answered before any other routing, so a guest request
  // never reaches peer, forwarding, or local handlers.
  if (method === "POST" && url.pathname === "/v1/access/admin") {
    if (deps.access) { await handleBrokerAccessRoute(request, response, url, method, deps.access); return; }
    json(response, 503, { error: "access_unavailable" }); return;
  }
  if (method === "POST" && url.pathname === "/v1/access/policy") {
    if (deps.access) { await handleBrokerAccessRoute(request, response, url, method, deps.access); return; }
    json(response, 503, { error: "access_unavailable" }); return;
  }
  if (method === "POST" && url.pathname === "/v1/access/rpc") {
    if (deps.access) { await handleBrokerAccessRoute(request, response, url, method, deps.access); return; }
    json(response, 503, { error: "access_unavailable" }); return;
  }
  if (request.transportContext?.scoped) { json(response, 403, { error: "access_denied" }); return; }
  if (method === "GET" && (url.pathname === "/v1/coordination/head" || url.pathname === "/v1/coordination/inbox"
    || url.pathname === "/v1/coordination/agents" || url.pathname === "/v1/coordination/chats" || url.pathname === "/v1/coordination/work"
    || url.pathname === "/v1/coordination/stream" || url.pathname === "/v1/coordination/changes/stream")) {
    if (!deps.coordination) { json(response, 503, { error: "coordination_unavailable" }); return; }
    deps.coordination.handle(request, response, url, access.restricted);
    return;
  }
  if (method === "POST" && url.pathname === "/v1/access/turn") {
    const context = request.transportContext;
    if (context && (!["unix-socket", "loopback"].includes(context.transport) || context.guest || context.peer)) {
      json(response, 403, { error: "local_only" }); return;
    }
    if (!deps.verifyTurnCredential) { json(response, 503, { error: "turn_credentials_unavailable" }); return; }
    const body = await readRequestBody<{ credential?: unknown }>(request, { maxBytes: 8 * 1024 });
    try {
      const claims = deps.verifyTurnCredential(body?.credential);
      json(response, 200, { live: true, claims });
    } catch (error) {
      const code = error instanceof TurnCredentialError ? error.code : "malformed_turn_credential";
      json(response, code === "malformed_turn_credential" ? 400 : 403, { live: false, error: code });
    }
    return;
  }

  if (await handleHostAgentRoute(ctx)) return;
  if (await handleOperatorDecisionRoute(ctx)) return;
  if (await handlePermissionRoute(ctx)) return;
  if (await handleHookAndAttentionRoute(ctx)) return;
  if (await handleMeshDiagnosticsRoute(ctx)) return;
  if (guest && await handleBrokerGuestRoute(request, response, url, method, guest)) return;
  if (forwardedNodeId) {
    const forwardedMeshHeader = request.headers["x-openscout-mesh-id"];
    const forwardedMeshId = Array.isArray(forwardedMeshHeader) ? forwardedMeshHeader[0] : forwardedMeshHeader;
    const origin = currentNodes()[forwardedNodeId];
    if (forwardedMeshId !== meshId || !origin || origin.meshId !== meshId) {
      json(response, 403, { error: "not_authorized", detail: "forwarded broker request failed owner-realm authentication" });
      return;
    }
  }
  if (await handleShowRoute(request, response, url, { snapshot: () => ({ agents: {}, endpoints: {} }), ...deps.shows, verifyTurnCredential: deps.verifyTurnCredential, personActorIds })) return;
  if (await handlePostRoute(request, response, url, { snapshot: () => ({ agents: {}, endpoints: {} }), ...deps.posts, personActorIds })) return;
  if (await handleRoutineRoute(request, response, url, deps.routines ?? {})) return;
  if (await handleTrackerRoute(request, response, url, deps.trackers ?? {})) return;
  if (await handleDeskRoute(request, response, url, deps.desk ?? {})) return;
  if (await handleWorkspaceSuggestionRoute(request, response, url, deps.workspaceSuggestions ?? {})) return;
  if (await handleWorktreeRetirementRoute(request, response, url, deps.worktreeRetirement ?? {})) return;
  if (handleFeedWorkRoute(request, response, url, deps.feedWork ?? {})) return;
  if (await handleAttachmentRoute(request, response, url, deps.attachments ?? { nodeId, peerNode: () => undefined })) return;
  if (await handleOperatorNotificationRoute(request, response, url, deps.notifications ?? {})) return;
  if (await handleBrokerTelemetryHttp(request, response, url, deps.telemetry ?? {})) return;

  if (await handleHostIntegrationRoute(ctx)) return;
  if (await handleBoardStoreRoute(ctx)) return;
  if (await handleFleetQuotaRoute(ctx)) return;
  if (await handleSessionFollowupQueueRoute(ctx)) return;
  if (await handlePresenceAndVercelBoardRoute(ctx)) return;
  if (await handleIntegrationSetupRoute(ctx)) return;
  if (await handleAliasRoute(ctx)) return;
  if (await handleA2AApprovalRoute(ctx)) return;
  if (await handleHostIdentityRoute(ctx)) return;
  if (await handleA2ARoute(ctx)) return;
  if (await handleHostWebRoute(ctx)) return;
  if (await handleMeshTrustRoute(ctx)) return;
  if (await handleHomeAndSnapshotRoute(ctx)) return;
  if (await handleConversationReadRoute(ctx)) return;
  if (await handleCapabilityAndNameRoute(ctx)) return;
  if (await handleTailRoute(ctx)) return;
  if (await handleConversationRoute(ctx)) return;
  if (await handleWorkRoute(ctx)) return;
  if (await handleRoleRoute(ctx)) return;
  if (await handleTerminalSessionRoute(ctx)) return;
  if (await handleRoleSlotRoute(ctx)) return;
  if (await handleInboxRoute(ctx)) return;
  if (await handleMachineAndMeshNodeRoute(ctx)) return;
  if (await handleRepoDiffRoute(ctx)) return;
  if (await handleMeshPeerReadRoute(ctx)) return;
  if (await handleHarnessLoginRoute(ctx)) return;
  if (await handleObservedSessionRoute(ctx)) return;
  if (await handleExecuteRoute(ctx)) return;
  if (await handleAgentSearchRoute(ctx)) return;
  if (await handleSessionBriefRoute(ctx)) return;
  if (await handleFlightReadRoute(ctx)) return;
  if (await handleSessionControlRoute(ctx)) return;
  if (await handleInvocationReadRoute(ctx)) return;

  if (await handleBrokerHttpEntityWriteRoute({
    method,
    url,
    request,
    response,
    deps: {
      brokerService,
      recordFlight,
      snapshot: currentAttributionSnapshot,
    },
  })) {
    return;
  }

  if (await handleMeshReceiverRoute(ctx)) return;
  if (await handleManagedSessionRoute(ctx)) return;
  if (await handleCommandRoute(ctx)) return;
  if (await handleDeliveryAttemptRoute(ctx)) return;
  if (await handleManualReviewRoute(ctx)) return;
  if (await handleDeliveryStatusAndReceiptRoute(ctx)) return;
  if (await handleMessageWriteRoute(ctx)) return;
  if (await handleDeliverAndInvokeRoute(ctx)) return;
  if (await handleNativeAttentionRoute(ctx)) return;
  if (await handleFlightListRoute(ctx)) return;
  if (await handleSessionGraphRoute(ctx)) return;
  if (await handleEndpointAndCardRoute(ctx)) return;

  notFound(response);
  };
  return (request, response) => {
    const header = request.headers[ASSISTANT_CLAIM_HEADER];
    const local = request.transportContext?.transport !== "remote" && !request.transportContext?.guest && !request.transportContext?.scoped && !request.headers.origin && !request.headers["x-openscout-forwarded-node-id"];
    const token = local && typeof header === "string" && header.length <= 512 ? header : undefined;
    const method = (request.method ?? "GET").toUpperCase();
    const rawUrl = request.url ?? "/";
    const queryIndex = rawUrl.indexOf("?");
    const pathname = queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl;
    const parent = extractTraceContextFromHeaders(request.headers);
    const run = () => brokerService.assistantClaims
      ? brokerService.assistantClaims.withToken(token, () => routeRequest(request, response))
      : routeRequest(request, response);
    return withTraceSpan({
      name: `HTTP ${method} ${pathname}`,
      kind: "SERVER",
      ...(parent ? { parent } : {}),
      attributes: {
        "http.request.method": method,
        "url.path": pathname,
        "scout.node_id": nodeId,
        "scout.transport": request.transportContext?.transport ?? "local",
      },
    }, async (span) => {
      const originalWriteHead = typeof response.writeHead === "function" ? response.writeHead.bind(response) : null;
      let recordedStatus: number | undefined;
      if (originalWriteHead) {
        response.writeHead = ((statusCode: number, ...rest: unknown[]) => {
          recordedStatus = statusCode;
          return (originalWriteHead as (...args: unknown[]) => unknown)(statusCode, ...rest);
        }) as typeof response.writeHead;
      }
      try {
        await run();
      } catch (error) {
        // A sender refused outside a route's own try block still gets a clear 403.
        if (!(error instanceof SenderUnverifiedError) || recordedStatus !== undefined || response.writableEnded) throw error;
        senderUnverified(response, error);
      } finally {
        if (originalWriteHead) response.writeHead = originalWriteHead as typeof response.writeHead;
        const fallbackStatus = (response as unknown as { statusCode?: unknown }).statusCode;
        const status = recordedStatus ?? (typeof fallbackStatus === "number" ? fallbackStatus : undefined);
        if (status !== undefined) {
          span.setAttribute("http.response.status_code", status);
          if (status >= 500) span.setStatus("ERROR", `HTTP ${status}`);
        }
      }
    });
  };
}
