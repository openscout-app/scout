/** This machine: host agent, computer use, integrations, web app, harness login and execute. */
import { readRexStatus, rexBindings, type RexStartInput, type RexStatusInput } from "./rex-terminal.js";
import { DEFINED_OPERATIONS, dispatchOperationHttp } from "./operations/index.js";
import { readHerdrWorkspaces } from "./broker-herdr-workspaces-read.js";
import { focusHostAgentTerminal, readHostAgentTerminals } from "./broker-host-agent-terminals.js";
import {
  handleHostAgentComputerRoute,
  handleHostComputerRpc,
  handleMeshComputerRpc,
} from "./broker-host-agent-computer.js";
import { resolveMeshHost } from "./broker-session-wake.js";
import { ATTACHMENT_READ_PATH, executeHostAttachmentRead } from "./broker-attachments-http.js";
import {
  brokerAttributionFor,
  brokerAttributionRequiresOperator,
  brokerPersonActorIds,
  SenderUnverifiedError,
} from "./broker-attribution.js";
import { ExecuteOperationError, parseExecuteRequest } from "./execute-operations.js";
import { handleBrokerMcpEvents } from "./broker-mcp-event-routes.js";
import { IntegrationSetupError } from "./broker-integration-setup.js";
import { deckLanes } from "./deck-lanes.js";
import { isAllowedHostWebRequest, type HostWebRequest } from "./host-web-request.js";
import { workloadIssuerMetadata } from "./workload-grant.js";
import { json, jsonWithHeaders, notFound, readRequestBody } from "./broker-http-helpers.js";
import { announcementInput } from "./announcement.js";
import { isLoginHarness } from "./harness-adapter/request-harness.js";
import type { BrokerRouteContext } from "./broker-http-route-context.js";
import { badRequest } from "./broker-http-route-helpers.js";

export async function handleHostAgentRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method, access } = ctx;
  const { deps, nodeId, meshId, runtime, brokerService, meshTrust, currentNodes } = ctx.services;

  if (method === "GET" && url.pathname === "/v1/terminal-hosts/herdr/workspaces") {
    // Same machine-local boundary as observed sessions. No CLI/web forwarding,
    // guest/scoped grants or origin-bearing browser requests can initiate probes.
    const context = request.transportContext;
    if (!context || (!["unix-socket", "loopback"].includes(context.transport) || context.guest || context.scoped)
      || request.headers.origin || request.headers["x-openscout-forwarded-node-id"]) {
      json(response, 403, { error: "local_only" }); return true;
    }
    const result = await readHerdrWorkspaces({ ...deps.herdrWorkspaces, nodeId }, url);
    json(response, result.status, result.body); return true;
  }
  if (method === "GET" && url.pathname === "/v1/host/inventory") {
    // Names this machine's paths and processes: same boundary as the herdr probe above.
    const context = request.transportContext;
    if (!context || (!["unix-socket", "loopback"].includes(context.transport) || context.guest || context.scoped)
      || request.headers.origin || request.headers["x-openscout-forwarded-node-id"]) {
      json(response, 403, { error: "local_only" }); return true;
    }
    const headers = { "cache-control": "no-store" };
    if (!deps.hostInventory) { jsonWithHeaders(response, 503, { error: "host_inventory_unavailable" }, headers); return true; }
    try {
      const refresh = url.searchParams.get("refresh") === "1";
      const wait = url.searchParams.get("wait") === "1";
      const project = !refresh && !wait && url.searchParams.get("projection") === "1";
      const result = project && deps.hostInventory.projection
        ? deps.hostInventory.projection()
        : await deps.hostInventory({ refresh, wait });
      jsonWithHeaders(response, 200, result, headers);
    }
    catch { jsonWithHeaders(response, 503, { error: "host_inventory_unavailable" }, headers); }
    return true;
  }
  if (method === "GET" && url.pathname === "/v1/host-agent/terminals") {
    // The host agent acts on this machine's desktop: same boundary as the
    // herdr probe above, whatever mode the mesh gate runs in.
    const context = request.transportContext;
    if (!context || (!["unix-socket", "loopback"].includes(context.transport) || context.guest || context.scoped)
      || request.headers.origin || request.headers["x-openscout-forwarded-node-id"]) {
      json(response, 403, { error: "local_only" }); return true;
    }
    const result = await readHostAgentTerminals(deps.hostAgentTerminals);
    json(response, result.status, result.body); return true;
  }
  if (method === "POST" && url.pathname === "/v1/host-agent/terminals/focus") {
    const context = request.transportContext;
    if (!context || (!["unix-socket", "loopback"].includes(context.transport) || context.guest || context.scoped)
      || request.headers.origin || request.headers["x-openscout-forwarded-node-id"]) {
      json(response, 403, { error: "local_only" }); return true;
    }
    let input: unknown;
    try { input = await readRequestBody<unknown>(request, { maxBytes: 1024 }); } catch (error) { badRequest(response, error); return true; }
    const result = await focusHostAgentTerminal(deps.hostAgentTerminals ?? {}, input);
    json(response, result.status, result.body); return true;
  }
  if (url.pathname.startsWith("/v1/host-agent/computer/") && await handleHostAgentComputerRoute(request, response, url, deps.hostAgentComputer, {
    operatorHub: deps.operatorHub,
    verifiedAgentId: access.claims?.agentId,
  })) return true;
  if (url.pathname === "/v1/mesh/computer/rpc" && await handleMeshComputerRpc(request, response, url, deps.hostAgentComputer, {
    operatorHub: deps.operatorHub,
    peerNode: (keyId) => {
      const fromAttachments = deps.attachments?.peerNode?.(keyId);
      if (fromAttachments) return fromAttachments;
      const peer = meshTrust?.peers?.trustedPeer(keyId);
      return peer && !peer.revokedAt && (!peer.expiresAt || peer.expiresAt > Date.now()) ? peer.nodeId : undefined;
    },
  })) return true;
  if (url.pathname === "/v1/hosts/computer/rpc" && await handleHostComputerRpc(request, response, url, deps.hostAgentComputer, {
    operatorHub: deps.operatorHub,
    verifiedAgentId: access.claims?.agentId,
    resolveHost: deps.hostComputerProxy?.resolveHost ?? (
      typeof runtime.snapshot === "function"
        ? (hostName) => {
            const nodes = currentNodes();
            const trustedNodeIds = new Set(
              (meshTrust?.peers?.listTrustedPeers() ?? [])
                .filter((peer) => !peer.revokedAt && (!peer.expiresAt || peer.expiresAt > Date.now()))
                .flatMap((peer) => peer.nodeId ? [peer.nodeId] : []),
            );
            return resolveMeshHost({
              host: hostName,
              localNode: nodes[nodeId],
              nodes: Object.values(nodes).filter((node) => !meshId || node.meshId === meshId),
              trustedNodeIds,
              isReachable: (node) => Boolean(node.brokerUrl),
            });
          }
        : undefined
    ),
    forwardPeerRpc: deps.hostComputerProxy?.forwardPeerRpc,
  })) return true;
  if (url.pathname === "/v1/assistant-claims" || url.pathname.startsWith("/v1/assistant-claims/")) {
    if (request.transportContext?.transport === "remote" || request.transportContext?.guest || request.headers.origin || request.headers["x-openscout-forwarded-node-id"]) { json(response, 403, { error: "local_only" }); return true; }
    const claims = brokerService.assistantClaims;
    if (!claims) { json(response, 404, { error: "assistant_claims_unsupported" }); return true; }
    if (method === "GET" && url.pathname === "/v1/assistant-claims") { json(response, 200, claims.capability()); return true; }
    if (method === "POST" && ["/v1/assistant-claims", "/v1/assistant-claims/renew", "/v1/assistant-claims/release"].includes(url.pathname)) {
      try {
        const body = await readRequestBody<{ agentId: string; holderId: string }>(request, { maxBytes: 4096 });
        const result = url.pathname.endsWith("/renew") ? claims.renew(body.agentId)
          : url.pathname.endsWith("/release") ? claims.release(body.agentId) : claims.acquire(body.agentId, body.holderId);
        json(response, url.pathname === "/v1/assistant-claims" ? 201 : 200, result);
      } catch (error) { badRequest(response, error); }
      return true;
    }
    notFound(response); return true;
  }
  if (method === "POST" && url.pathname === "/v1/mcp-events") {
    await handleBrokerMcpEvents(request, response, deps.mcpEvents); return true;
  }

  return false;
}

export async function handleHostIntegrationRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method, denyRemoteMutation, forwardedNodeId } = ctx;
  const { deps, nodeId, runtime, managedSessionHttpService, currentAttributionSnapshot } = ctx.services;

  if (method === "POST" && url.pathname === "/v1/surfaces/deck") {
    if (denyRemoteMutation()) return true;
    try {
      const body = await readRequestBody(request) as { action?: string; agentId?: string; text?: string; connect?: boolean };
      if (!body || typeof body.agentId !== "string" || !body.agentId.trim()) { badRequest(response, "agentId is required"); return true; }
      const id = body.agentId;
      if (body.action === "snapshot") { json(response, 200, await deckLanes.snapshot(id, body.connect === true)); return true; }
      if (body.action === "interrupt") { json(response, 200, await deckLanes.interrupt(id)); return true; }
      if ((body.action === "start" || body.action === "steer") && typeof body.text === "string" && body.text.trim() && body.text.length <= 65536) {
        json(response, 200, await deckLanes[body.action](id, body.text)); return true;
      }
      badRequest(response, "Invalid Deck action or text"); return true;
    } catch (error) { badRequest(response, error instanceof Error ? error.message : String(error)); return true; }
  }

  if (method === "POST" && url.pathname === "/v1/integrations/rex/start") {
    if (denyRemoteMutation()) return true;
    try {
      const input = await readRequestBody<RexStartInput>(request);
      json(response, 200, await managedSessionHttpService.startRexSession(input));
    } catch (error) { badRequest(response, error); }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/integrations/rex/status") {
    if (denyRemoteMutation()) return true;
    try {
      const input = await readRequestBody<RexStatusInput>(request);
      const observation = await readRexStatus(input);
      const endpoints = runtime.peek?.().endpoints;
      json(response, 200, { ...observation, agents: endpoints ? rexBindings(Object.values(endpoints), nodeId, input) : null });
    } catch (error) { badRequest(response, error); }
    return true;
  }

  if (await dispatchOperationHttp({
    method,
    url,
    request,
    response,
    operations: DEFINED_OPERATIONS,
    handlers: {
      // Room writes are attributed like every other write: an unproven person
      // claim or a missing sender is refused with 403 sender_unverified.
      "rooms.convene": deps.roomConveneService
        ? async (input) => {
          const attribution = brokerAttributionFor({ claimedActorId: input.createdByActorId, context: request.transportContext,
            personActorIds: brokerPersonActorIds(currentAttributionSnapshot()) });
          return deps.roomConveneService!.convene({ ...input, createdByActorId: attribution.actorId }, { attribution });
        }
        : undefined,
      "rooms.convene.status": deps.roomConveneService
        ? (input) => deps.roomConveneService!.status(input)
        : undefined,
      "rooms.read": deps.roomConveneService
        ? (input) => deps.roomConveneService!.read(input)
        : undefined,
      "rooms.say": deps.roomConveneService
        ? async (input) => {
          const attribution = brokerAttributionFor({ claimedActorId: input.actorId, context: request.transportContext,
            personActorIds: brokerPersonActorIds(currentAttributionSnapshot()) });
          return deps.roomConveneService!.say({ ...input, actorId: attribution.actorId }, { attribution });
        }
        : undefined,
    },
    forwardedNodeId,
    denyRemoteMutation,
    readBody: readRequestBody,
    sendJson: json,
  })) {
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/observers") {
    if (!deps.observerSupervisor) { json(response, 503, { error: "observers_unavailable" }); return true; }
    json(response, 200, await deps.observerSupervisor.status());
    return true;
  }
  if (method === "GET" && url.pathname === "/v1/mesh/observers") {
    if (request.transportContext?.guest) { json(response, 403, { error: "forbidden" }); return true; }
    if (!deps.observerSupervisor) { json(response, 503, { error: "observers_unavailable" }); return true; }
    json(response, 200, { nodeId, ...(await deps.observerSupervisor.status()) });
    return true;
  }
  if (method === "POST" && url.pathname === "/v1/observers/reconcile") {
    if (!deps.observerSupervisor) { json(response, 503, { error: "observers_unavailable" }); return true; }
    json(response, 200, await deps.observerSupervisor.reconcileNow());
    return true;
  }

  return false;
}

export async function handleIntegrationSetupRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method, denyRemoteMutation, forwardedNodeId } = ctx;
  const {
    deps,
    brokerService,
    deliveryAcceptanceService,
    integrationSetupService,
    integrationSlackDelivery,
    integrationSlackEvents,
  } = ctx.services;

  if (method === "POST" && (url.pathname === "/v1/external-sessions/ack" || url.pathname === "/v1/external-sessions/poll" || url.pathname === "/v1/external-sessions/attach" || url.pathname === "/v1/external-sessions/get" || url.pathname === "/v1/external-sessions/reply")) {
    if (!deps.externalSessionService) { json(response, 503, { error: "external_sessions_unavailable" }); return true; }
    try {
      const input = await readRequestBody<Record<string, unknown>>(request);
      if (typeof input.ownerId !== "string" || !input.ownerId.trim()) throw new Error("external_session_owner_required");
      const string = (key: string) => {
        const value = input[key];
        if (typeof value !== "string" || !value.trim()) throw new Error(`external_session_${key}_required`);
        return value;
      };
      const service = deps.externalSessionService;
      const result = url.pathname.endsWith("/attach")
        ? await service.attach({ ownerId: input.ownerId, connectionId: typeof input.connectionId === "string" ? input.connectionId : undefined, nativeSessionId: string("nativeSessionId") })
        : url.pathname.endsWith("/reply")
        ? await service.reply({ ownerId: input.ownerId, sessionId: string("sessionId"), deliveryId: string("deliveryId"), replyToken: typeof input.replyToken === "string" ? input.replyToken : undefined, body: string("body"),
          ...(typeof input.ref === "string" ? { ref: input.ref, requestId: string("requestId"), progress: input.progress === true,
            failed: input.failed === true, image: input.image as import("@openscout/protocol").ScoutTaskReply["image"],
            ...(input.points !== undefined ? { points: input.points as import("@openscout/protocol").ScoutTaskReply["points"] } : {}),
            attachments: input.attachments as import("@openscout/protocol").ScoutTaskReply["attachments"] } : {}) })
        : url.pathname.endsWith("/poll")
        ? await service.poll({ ownerId: input.ownerId, sessionId: string("sessionId"), cursor: typeof input.cursor === "string" ? input.cursor : undefined, limit: typeof input.limit === "number" ? input.limit : undefined })
        : url.pathname.endsWith("/ack")
        ? await service.acknowledge({ ownerId: input.ownerId, sessionId: string("sessionId"), deliveryId: string("deliveryId") })
        : service.get({ ownerId: input.ownerId, sessionId: string("sessionId") });
      json(response, 200, result);
    } catch (error) { badRequest(response, error); }
    return true;
  }

  if (url.pathname === "/v1/integrations/setup" || url.pathname.startsWith("/v1/integrations/setup/")) {
    // Even reads are local: setup reveals project bindings and operator actions.
    if (denyRemoteMutation()) return true;
    if (forwardedNodeId) {
      json(response, 403, { error: "forbidden", detail: "integration setup cannot be forwarded" });
      return true;
    }
    if (!integrationSetupService) {
      json(response, 503, { error: "integrations_unavailable", detail: "integration setup requires broker SQLite persistence" });
      return true;
    }
    try {
      const match = /^\/v1\/integrations\/setup\/([^/]+)(\/(?:resume|credentials|manifest|verify|rebind|lifecycle|worker|deliver|events))?$/.exec(url.pathname);
      if (method === "POST" && url.pathname === "/v1/integrations/setup") {
        json(response, 200, integrationSetupService.setup(await readRequestBody(request)));
      } else if (method === "GET" && url.pathname === "/v1/integrations/setup") {
        json(response, 200, { integrations: integrationSetupService.list() });
      } else if (method === "GET" && match?.[2] === "/manifest") {
        json(response, 200, integrationSetupService.manifest(decodeURIComponent(match[1]!)));
      } else if (method === "GET" && match && !match[2]) {
        json(response, 200, integrationSetupService.get(decodeURIComponent(match[1]!)));
      } else if (method === "POST" && match?.[2] === "/events") {
        if (!integrationSlackEvents) throw new IntegrationSetupError("events_unavailable", "Slack event persistence is unavailable.", 503);
        json(response, 200, integrationSlackEvents.request(decodeURIComponent(match[1]!), await readRequestBody(request)));
      } else if (method === "POST" && match?.[2] === "/deliver") {
        if (!integrationSlackDelivery) throw new IntegrationSetupError("delivery_unavailable", "Project Slack delivery is unavailable.", 503);
        const result = await integrationSlackDelivery.deliver(decodeURIComponent(match[1]!), await readRequestBody(request), payload =>
          brokerService.deliver ? brokerService.deliver(payload) : deliveryAcceptanceService.accept(payload));
        json(response, result.kind === "delivery" ? 202 : result.kind === "question" ? 409 : 422, result);
      } else if (method === "POST" && match?.[2] === "/rebind") {
        json(response, 200, integrationSetupService.rebind(decodeURIComponent(match[1]!), await readRequestBody(request)));
      } else if (method === "POST" && match?.[2] === "/verify") {
        json(response, 200, integrationSetupService.verify(decodeURIComponent(match[1]!), await readRequestBody(request)));
      } else if (method === "POST" && match?.[2] === "/lifecycle") {
        json(response, 200, integrationSetupService.setLifecycle(decodeURIComponent(match[1]!), await readRequestBody(request)));
      } else if (method === "POST" && match?.[2] === "/worker") {
        json(response, 200, integrationSetupService.workerRequest(decodeURIComponent(match[1]!), await readRequestBody(request)));
      } else if (method === "POST" && match?.[2] === "/credentials") {
        json(response, 200, await integrationSetupService.attachCredentials(decodeURIComponent(match[1]!), await readRequestBody(request)));
      } else if (method === "POST" && match?.[2] === "/resume") {
        json(response, 200, integrationSetupService.resume(decodeURIComponent(match[1]!), await readRequestBody(request)));
      } else {
        json(response, 404, { error: "not_found" });
      }
    } catch (error) {
      if (error instanceof IntegrationSetupError) json(response, error.status, { error: error.code, detail: error.message });
      else json(response, 500, { error: "integration_setup_failed", detail: "Integration setup could not be persisted. Read status before retrying." });
    }
    return true;
  }

  return false;
}

export async function handleHostIdentityRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method } = ctx;
  const { host, port, nodeId, meshId, brokerService, webControl, readHostInfo, workloadGrantDiscovery } = ctx.services;

  if ((url.pathname === "/v1/web/status" || url.pathname === "/v1/web/start" || url.pathname === "/v1/web/restart") && method === "OPTIONS") {
    response.writeHead(204, webControl.corsHeaders(request));
    response.end();
    return true;
  }

  if (method === "GET" && url.pathname === "/health") {
    json(response, 200, await brokerService.readHealth());
    return true;
  }

  if (method === "GET" && url.pathname === "/.host-info") {
    json(response, 200, readHostInfo ? await readHostInfo() : {
      schemaVersion: 1,
      source: "openscout-broker",
      updatedAtMs: Date.now(),
      nodeId,
      meshId,
      brokerUrl: `http://${host}:${port}`,
      ports: { broker: port },
    });
    return true;
  }

  if (method === "GET" && url.pathname === "/.well-known/jwks.json") {
    if (!workloadGrantDiscovery) {
      json(response, 503, { error: "workload_grant_unavailable", detail: "workload signing keys are not configured" });
      return true;
    }
    try {
      json(response, 200, workloadGrantDiscovery.jwks());
    } catch {
      json(response, 503, { error: "workload_grant_unavailable", detail: "workload signing keys are unavailable or failed validation" });
    }
    return true;
  }

  if (method === "GET" && url.pathname === "/.well-known/oauth-authorization-server") {
    if (!workloadGrantDiscovery) {
      json(response, 503, { error: "workload_grant_unavailable", detail: "workload signing keys are not configured" });
      return true;
    }
    try {
      // Confirm current signing keys are still valid before advertising discovery metadata.
      workloadGrantDiscovery.jwks();
      json(response, 200, workloadIssuerMetadata(workloadGrantDiscovery.issuer, {
        allowLoopbackHttp: workloadGrantDiscovery.allowLoopbackHttp ?? true,
      }));
    } catch {
      json(response, 503, { error: "workload_grant_unavailable", detail: "workload signing keys are unavailable or failed validation" });
    }
    return true;
  }

  return false;
}

export async function handleHostWebRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method } = ctx;
  const { deps, nodeId, webControl, forwardHostWebRequest } = ctx.services;

  if (method === "POST" && (url.pathname === "/v1/hosts/web-request" || url.pathname === "/v1/mesh/web-request")) {
    try {
      const input = await readRequestBody<HostWebRequest & { nodeId?: string }>(request, { maxBytes: 36 * 1024 * 1024, requireJsonContentType: true });
      if (input.path === ATTACHMENT_READ_PATH) {
        const result = await executeHostAttachmentRead(input, request, url.pathname, deps.attachments ?? { nodeId, peerNode: () => undefined });
        json(response, 200, result); return true;
      }
      if (!isAllowedHostWebRequest(input)) {
        json(response, 400, { error: "unsupported_host_operation" });
        return true;
      }
      const result = url.pathname === "/v1/mesh/web-request"
        ? await webControl.requestForHost(input)
        : input.nodeId && forwardHostWebRequest
          ? await forwardHostWebRequest({ ...input, nodeId: input.nodeId })
          : { status: 400, body: { error: "Exact destination node is required" } };
      json(response, 200, result);
    } catch (error) { badRequest(response, error); }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/announce") {
    try {
      const parsed = announcementInput.safeParse(await readRequestBody<unknown>(request, {
        maxBytes: 16 * 1024, requireJsonContentType: true,
      }));
      if (!parsed.success) {
        const issue = parsed.error.issues[0]!;
        json(response, 400, { error: "invalid_announcement", detail: `${issue.path.join(".") || "body"}: ${issue.message}` });
        return true;
      }
      json(response, 200, await webControl.announce(parsed.data));
    } catch (error) { badRequest(response, error); }
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/web/status") {
    jsonWithHeaders(response, 200, await webControl.status(), webControl.corsHeaders(request));
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/web/start") {
    try {
      jsonWithHeaders(
        response,
        200,
        await webControl.startIfNeeded(webControl.startContextFromRequest(request)),
        webControl.corsHeaders(request),
      );
    } catch (error) {
      jsonWithHeaders(
        response,
        500,
        webControl.failureStatus(error),
        webControl.corsHeaders(request),
      );
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/web/restart") {
    try {
      jsonWithHeaders(
        response,
        200,
        await webControl.restartIfManaged(webControl.startContextFromRequest(request)),
        webControl.corsHeaders(request),
      );
    } catch (error) {
      jsonWithHeaders(
        response,
        500,
        webControl.failureStatus(error),
        webControl.corsHeaders(request),
      );
    }
    return true;
  }

  return false;
}

export async function handleHarnessLoginRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method, access, mayUseControlRoute } = ctx;
  const { deps } = ctx.services;

  async function handleLogin(action: "start" | "status" | "callback" | "cancel", id = "") {
    const mesh = url.pathname.startsWith("/v1/mesh/");
    if (!mayUseControlRoute(mesh) || access.restricted()) {
      json(response, 403, { error: "forbidden" }); return;
    }
    response.setHeader?.("Cache-Control", "no-store");
    try {
      if (action !== "start" && !/^[a-f0-9-]{36}$/.test(id)) throw new TypeError();
      const body = method === "POST" ? await readRequestBody<Record<string, unknown>>(request, { maxBytes: 8192 }) : {};
      if (!body || typeof body !== "object" || Array.isArray(body)) throw new TypeError();
      // Do not proxy arbitrary fields or credential payloads across the mesh.
      const allowed = action === "start" ? ["host", "harness", "console", "claudeai", "sso", "email", "force"]
        : action === "callback" ? ["host", "code", "state"] : ["host"];
      if (Object.keys(body).some(key => !allowed.includes(key))) throw new TypeError();
      if (body.force !== undefined && typeof body.force !== "boolean") throw new TypeError();
      if (action === "start" && !isLoginHarness(body.harness)) throw new TypeError();
      if (action === "callback" && (typeof body.code !== "string" || typeof body.state !== "string")) throw new TypeError();
      const host = method === "GET" ? url.searchParams.get("host") ?? undefined : body.host;
      if (host !== undefined) {
        if (mesh || typeof host !== "string" || !host.trim()) throw new TypeError();
        const target = deps.hostComputerProxy?.resolveHost?.(host);
        if (target?.kind !== "local") {
          if (target?.kind !== "peer" || !deps.proxyHarnessLogin) {
            json(response, 403, { error: target?.kind ?? "unknown_host" }); return;
          }
          delete body.host;
          const result = await deps.proxyHarnessLogin(target.node.id, "/v1/mesh" + url.pathname.slice(3), method === "POST" ? body : undefined);
          json(response, result.status, result.body); return;
        }
      }
      const login = deps.harnessLogin;
      if (!login) { json(response, 503, { error: "login_unavailable" }); return; }
      const result = action === "start" ? await login.start(body)
        : action === "status" ? login.status(id)
        : action === "cancel" ? login.cancel(id) : await login.deliverCallback(id, body);
      json(response, 200, result);
    } catch (error) {
      if (error instanceof TypeError || error instanceof SyntaxError) json(response, 400, { error: "invalid_login_request" });
      else if (error instanceof Error && "code" in error && error.code === "already_signed_in") json(response, 409, { error: "already_signed_in" });
      else json(response, 409, { error: "login_conflict" });
    }
  }
  if (method === "POST" && url.pathname === "/v1/harnesses/login/start") { await handleLogin("start"); return true; }
  const localStatusLogin = method === "GET" ? url.pathname.match(/^\/v1\/harnesses\/login\/([^/]+)$/) : null;
  if (localStatusLogin) { await handleLogin("status", localStatusLogin[1]); return true; }
  const localCallbackLogin = method === "POST" ? url.pathname.match(/^\/v1\/harnesses\/login\/([^/]+)\/callback$/) : null;
  if (localCallbackLogin) { await handleLogin("callback", localCallbackLogin[1]); return true; }
  const localCancelLogin = method === "POST" ? url.pathname.match(/^\/v1\/harnesses\/login\/([^/]+)\/cancel$/) : null;
  if (localCancelLogin) { await handleLogin("cancel", localCancelLogin[1]); return true; }
  if (method === "POST" && url.pathname === "/v1/mesh/harnesses/login/start") { await handleLogin("start"); return true; }
  const controlStatusLogin = method === "GET" ? url.pathname.match(/^\/v1\/mesh\/harnesses\/login\/([^/]+)$/) : null;
  if (controlStatusLogin) { await handleLogin("status", controlStatusLogin[1]); return true; }
  const controlCallbackLogin = method === "POST" ? url.pathname.match(/^\/v1\/mesh\/harnesses\/login\/([^/]+)\/callback$/) : null;
  if (controlCallbackLogin) { await handleLogin("callback", controlCallbackLogin[1]); return true; }
  const controlCancelLogin = method === "POST" ? url.pathname.match(/^\/v1\/mesh\/harnesses\/login\/([^/]+)\/cancel$/) : null;
  if (controlCancelLogin) { await handleLogin("cancel", controlCancelLogin[1]); return true; }

  return false;
}

export async function handleExecuteRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method, localCallerRefused, attributedActorId } = ctx;
  const { requestReceipts, executeRegistry } = ctx.services;

  // `execute`: Scout's one generic action verb. `GET` lists the operations;
  // `POST { op, args?, dryRun?, requestId?, requesterId? }` runs one. Local
  // callers only, like the brief: no remote, guest, scoped, peer or browser.
  if (method === "GET" && url.pathname === "/v1/execute") {
    if (localCallerRefused()) { json(response, 403, { error: "forbidden" }); return true; }
    json(response, 200, executeRegistry.catalog());
    return true;
  }
  if (method === "POST" && url.pathname === "/v1/execute") {
    if (localCallerRefused()) { json(response, 403, { error: "forbidden" }); return true; }
    try {
      const body = await readRequestBody<Record<string, unknown>>(request, { maxBytes: 64 * 1024 });
      const { requesterId, ...rest } = (body && typeof body === "object" && !Array.isArray(body) ? body : {}) as Record<string, unknown>;
      if (requesterId !== undefined && typeof requesterId !== "string") {
        throw new ExecuteOperationError("invalid_request", "requesterId must be a string", { field: "requesterId" });
      }
      const executeRequest = parseExecuteRequest(rest);
      const actorId = attributedActorId(requesterId as string | undefined);
      const context = { actorId, operator: brokerAttributionRequiresOperator(request.transportContext) };
      const run = () => executeRegistry.run(executeRequest, context);
      // A requestId makes a write safe to retry: the same key and content return
      // the first outcome instead of running again. Dry runs never reserve a key.
      const result = executeRequest.requestId && !executeRequest.dryRun
        ? await requestReceipts.run(actorId, executeRequest.requestId, `execute:${executeRequest.op.trim()}`, { op: executeRequest.op.trim(), args: executeRequest.args ?? {} }, run)
        : await run();
      json(response, 200, result);
    } catch (error) {
      if (error instanceof ExecuteOperationError) { json(response, error.status, error.toJSON()); return true; }
      if (error instanceof SenderUnverifiedError) { json(response, 403, { ok: false, error: "sender_unverified", message: error.message }); return true; }
      badRequest(response, error);
    }
    return true;
  }

  return false;
}
