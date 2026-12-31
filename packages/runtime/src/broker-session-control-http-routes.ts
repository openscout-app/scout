/** Session steering, interruption, follow-up queues, terminals and managed sessions. */
import type { SteerOptions } from "./broker-steer.js";
import { isSelfTargetedControl, resolveSessionControlAuthority } from "./session-control-authority.js";
import { SessionControlConflictError } from "./session-control-ledger.js";
import { formatHookControlResponse, isSubagentHookPayload } from "./session-control-hooks.js";
import {
  intakeTerminalSession,
  parseTerminalSessionIntakeInput,
  terminalSessionUpsertedEvent,
} from "./terminal-session-intake.js";
import { FollowupQueueError } from "./presence-fleet/index.js";
import {
  brokerAttributionFor,
  brokerAttributionRequiresOperator,
  brokerPersonActorIds,
} from "./broker-attribution.js";
import type { RuntimeHttpRequestLike } from "./portable-types.js";
import { json, notFound, readRequestBody } from "./broker-http-helpers.js";
import type {
  ManagedLocalSessionAttachBody,
  ManagedLocalSessionDetachBody,
  ManagedLocalSessionEnsureBody,
  ManagedPairingAttachBody,
  ManagedPairingDetachBody,
} from "./broker-managed-session-http-service.js";
import type { BrokerRouteContext } from "./broker-http-route-context.js";
import { badRequest } from "./broker-http-route-helpers.js";

// Registry rows carry attach and resume commands that clients run. Only this
// machine's own processes read or write them: never a peer, a guest, a scoped
// grant, or a browser page (which always sends Origin).
function terminalSessionRouteRefused(request: RuntimeHttpRequestLike): boolean {
  const context = request.transportContext;
  return context?.transport === "remote"
    || Boolean(context?.guest)
    || Boolean(context?.scoped)
    || Boolean(request.headers.origin)
    || Boolean(request.headers["x-openscout-forwarded-node-id"]);
}

export async function handleSessionFollowupQueueRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method, access, denyRemoteMutation, forwardedNodeId } = ctx;
  const { deps, nodeId, operatorActorId, currentAttributionSnapshot } = ctx.services;

  const sessionQueueGetMatch = method === "GET" ? url.pathname.match(/^\/v1\/sessions\/([^/]+)\/queue-followup$/) : null;
  const sessionQueuePostMatch = method === "POST" ? url.pathname.match(/^\/v1\/sessions\/([^/]+)\/queue-followup$/) : null;
  const sessionQueueDrainMatch = method === "POST" ? url.pathname.match(/^\/v1\/sessions\/([^/]+)\/queue-followup\/drain$/) : null;
  const sessionQueueDeleteMatch = method === "DELETE" ? url.pathname.match(/^\/v1\/sessions\/([^/]+)\/queue-followup\/([^/]+)$/) : null;
  if (sessionQueueGetMatch || sessionQueuePostMatch || sessionQueueDrainMatch || sessionQueueDeleteMatch) {
    const denyQueueMutation = (): boolean => {
      if (denyRemoteMutation()) return true;
      const ctx = request.transportContext;
      if (ctx?.guest || ctx?.scoped || ctx?.peer || access.restricted()) {
        json(response, 403, { error: "forbidden" });
        return true;
      }
      if (forwardedNodeId) {
        json(response, 403, { error: "followup_queue_local_only" });
        return true;
      }
      return false;
    };
    if (!sessionQueueGetMatch && denyQueueMutation()) return true;
    if (!deps.followupQueueService) { json(response, 503, { error: "followup_queue_unavailable" }); return true; }
    const sessionId = decodeURIComponent((sessionQueueGetMatch ?? sessionQueuePostMatch ?? sessionQueueDrainMatch ?? sessionQueueDeleteMatch)![1]!);
    try {
      if (sessionQueueGetMatch) {
        json(response, 200, {
          sessionId,
          items: deps.followupQueueService.list(sessionId, {
            includeSettled: url.searchParams.get("includeSettled") === "1",
          }),
        });
        return true;
      }
      if (sessionQueueDeleteMatch) {
        const itemId = decodeURIComponent(sessionQueueDeleteMatch[2]!);
        const cancelled = deps.followupQueueService.cancel(sessionId, itemId, "operator_cancelled");
        if (!cancelled) {
          json(response, 404, { error: "followup_not_found", message: `No queued follow-up ${itemId} for session ${sessionId}.` });
          return true;
        }
        json(response, 200, { cancelled: true, item: cancelled });
        return true;
      }
      if (sessionQueueDrainMatch) {
        if (!deps.drainSessionFollowupQueue) {
          json(response, 503, { error: "followup_dispatch_unavailable", message: "Follow-up dispatcher is unavailable on this runtime." });
          return true;
        }
        const outcome = await deps.drainSessionFollowupQueue(sessionId, { onlyIfIdle: false });
        json(response, outcome.reason === "delivery_failed" ? 502 : 200, outcome);
        return true;
      }
      if (sessionQueuePostMatch) {
        const input = await readRequestBody<Record<string, any>>(request, { maxBytes: 128 * 1024 });
        const isOperator = brokerAttributionRequiresOperator(request.transportContext);
        const requestedActorId = typeof input.actorId === "string" ? input.actorId.trim() : "";
        const personActorIds = brokerPersonActorIds(currentAttributionSnapshot());
        const claimsPersonActor = requestedActorId === "operator"
          || requestedActorId === operatorActorId
          || personActorIds.has(requestedActorId);
        if (!isOperator && (claimsPersonActor || !requestedActorId)) {
          json(response, 403, { error: "forbidden", message: "Verified local operator credentials are required to queue follow-ups as the operator." });
          return true;
        }
        const actorId = isOperator ? (requestedActorId || operatorActorId) : requestedActorId;
        const result = deps.followupQueueService.enqueue({
          sessionId,
          hostNodeId: typeof input.hostNodeId === "string" ? input.hostNodeId : nodeId,
          requestId: typeof input.requestId === "string" ? input.requestId : "",
          body: typeof input.body === "string" ? input.body : "",
          actorId,
          shareId: typeof input.shareId === "string" ? input.shareId : undefined,
        });
        let drainOutcome: import("./presence-fleet/followup-queue.js").DispatchFollowupResult | undefined;
        if (!result.replayed && deps.drainSessionFollowupQueue) {
          drainOutcome = await deps.drainSessionFollowupQueue(sessionId, { onlyIfIdle: true });
        }
        json(response, 200, {
          ...result,
          ...(drainOutcome?.dispatched ? { dispatched: true, item: drainOutcome.item ?? result.item, dispatchReceipt: drainOutcome.receipt } : { dispatched: false }),
        });
        return true;
      }
      notFound(response);
    } catch (error) {
      if (error instanceof FollowupQueueError) {
        json(response, error.status, { error: error.code, message: error.message });
        return true;
      }
      json(response, 500, { error: "followup_queue_failed", message: error instanceof Error ? error.message.slice(0, 300) : "failed" });
    }
    return true;
  }

  return false;
}

export async function handleTerminalSessionRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method } = ctx;
  const { deps } = ctx.services;

  if (method === "GET" && url.pathname === "/v1/terminal-sessions") {
    if (terminalSessionRouteRefused(request)) {
      json(response, 403, { error: "local_only" });
      return true;
    }
    try {
      const store = deps.terminalSessions?.() ?? null;
      if (!store) {
        json(response, 503, { error: "terminal_sessions_unavailable", detail: "control-plane store not open" });
        return true;
      }
      const limitParam = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
      const harness = url.searchParams.get("harness")?.trim();
      const sourceSessionId = url.searchParams.get("sourceSessionId")?.trim();
      const backend = url.searchParams.get("backend")?.trim();
      const sessions = store.listTerminalSessions({
        ...(harness ? { harness } : {}),
        ...(sourceSessionId ? { sourceSessionId } : {}),
        ...(backend ? { backend } : {}),
        limit: Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 500) : 100,
      });
      json(response, 200, { ok: true, count: sessions.length, sessions });
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/terminal-sessions/intake") {
    if (terminalSessionRouteRefused(request)) {
      json(response, 403, { error: "local_only" });
      return true;
    }
    try {
      const store = deps.terminalSessions?.() ?? null;
      if (!store) {
        json(response, 503, { error: "terminal_sessions_unavailable", detail: "control-plane store not open" });
        return true;
      }
      const body = await readRequestBody<Record<string, unknown>>(request, { maxBytes: 64 * 1024 });
      const input = parseTerminalSessionIntakeInput(body);
      const source = typeof body.source === "string" && body.source.trim() ? body.source.trim() : "scout-runtime";
      const record = intakeTerminalSession(store, input, { source });
      // The runtime wrote the row, so the change is the node's. Session hooks
      // call this unsigned; the event names a row, not a speaker.
      deps.publishEphemeralEvent?.(terminalSessionUpsertedEvent(record, deps.nodeId));
      json(response, 200, { ok: true, session: record });
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  return false;
}

export async function handleSessionControlRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method, access, forwardedNodeId, mayUseControlRoute } = ctx;
  const { deps, operatorActorId, currentAttributionSnapshot } = ctx.services;

  const steerAttribution = (mesh: boolean): SteerOptions["attribution"] | undefined => {
    if (!mayUseControlRoute(mesh) || access.restricted()) return;
    const context = request.transportContext;
    if (mesh) {
      if (!context?.peer?.keyId) return;
      return brokerAttributionFor({ context, unverifiedPeer: true });
    }
    if (!brokerAttributionRequiresOperator(context)) return;
    return { actorId: operatorActorId, rootActorId: operatorActorId, source: "local-admin" };
  };

  const flightCancelMatch = method === "POST" ? url.pathname.match(/^\/v1\/flights\/([^/]+)\/cancel$/) : null;
  const meshFlightCancelMatch = method === "POST" ? url.pathname.match(/^\/v1\/mesh\/flights\/([^/]+)\/cancel$/) : null;
  const activeFlightCancelMatch = flightCancelMatch ?? meshFlightCancelMatch;
  if (activeFlightCancelMatch) {
    try {
      const attribution = steerAttribution(Boolean(meshFlightCancelMatch));
      if (!attribution) {
        json(response, 403, { ok: false, flightId: activeFlightCancelMatch[1] ?? "", code: "forbidden" });
        return true;
      }
      const id = decodeURIComponent(activeFlightCancelMatch[1]!);
      if (!id || id.length > 1024) throw new TypeError("invalid flight id");
      if (!deps.cancelFlight) {
        json(response, 503, { ok: false, flightId: id, code: "unconfirmed", detail: "Flight cancellation is unavailable on this runtime." });
        return true;
      }
      const rawBody = await readRequestBody<unknown>(request, { maxBytes: 16 * 1024 }).catch(() => ({}));
      const body: Record<string, unknown> = rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
      const reason = typeof body.reason === "string" && body.reason.trim().length > 0 ? body.reason.trim() : undefined;
      const force = body.force === true ? true : undefined;
      const invocationId = typeof body.invocationId === "string" && body.invocationId.trim().length > 0
        ? body.invocationId.trim()
        : undefined;
      const result = await deps.cancelFlight(id, {
        ...(reason ? { reason } : {}),
        ...(force ? { force } : {}),
        ...(invocationId ? { invocationId } : {}),
        attribution,
        allowRemoteForward: Boolean(flightCancelMatch),
      });
      const status = result.ok ? 200 : result.code === "not_found" ? 404 : result.code === "remote_unreachable" ? 502 : 409;
      json(response, status, result);
    } catch (error) {
      json(response, error instanceof TypeError || error instanceof URIError ? 400 : 500, {
        ok: false,
        flightId: activeFlightCancelMatch[1] ?? "",
        code: "unconfirmed",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    return true;
  }

  const flightSteerMatch = method === "POST" ? url.pathname.match(/^\/v1\/flights\/([^/]+)\/steer$/) : null;
  const meshFlightSteerMatch = method === "POST" ? url.pathname.match(/^\/v1\/mesh\/flights\/([^/]+)\/steer$/) : null;
  const activeFlightSteerMatch = flightSteerMatch ?? meshFlightSteerMatch;
  if (activeFlightSteerMatch) {
    try {
      const attribution = steerAttribution(Boolean(meshFlightSteerMatch));
      if (!attribution) {
        json(response, 403, { ok: false, steered: false, code: "forbidden" });
        return true;
      }
      const id = decodeURIComponent(activeFlightSteerMatch[1]!);
      if (!id || id.length > 1024) throw new TypeError("invalid flight id");
      if (!deps.steerFlight) {
        json(response, 503, {
          ok: false,
          steered: false,
          flightId: id,
          code: "steer_unsupported",
          method: null,
          transport: null,
          detail: "Flight steering is unavailable on this runtime.",
        });
        return true;
      }
      const rawBody = await readRequestBody<unknown>(request, { maxBytes: 64 * 1024 }).catch(() => ({}));
      const body: Record<string, unknown> = rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
      const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
      if (!prompt) {
        json(response, 400, {
          ok: false,
          steered: false,
          flightId: id,
          code: "invalid_prompt",
          method: null,
          transport: null,
          reason: "invalid_prompt",
          detail: "A non-empty prompt is required to steer a flight.",
        });
        return true;
      }
      const result = await deps.steerFlight(id, {
        prompt, attribution,
        ...(typeof body.requestId === "string" && body.requestId.trim() ? { requestId: body.requestId.trim() } : {}),
        allowRemoteForward: Boolean(flightSteerMatch),
      });
      const status = result.ok
        ? 200
        : result.code === "not_found"
          ? 404
          : result.code === "remote_unreachable"
            ? 502
            : result.code === "invalid_prompt"
              ? 400
              : result.code === "ui_policy_denied" || result.code === "external_cloud_approval_required"
                ? 403
                : 409;
      json(response, status, result);
    } catch (error) {
      json(response, error instanceof TypeError || error instanceof URIError ? 400 : 500, {
        ok: false,
        steered: false,
        flightId: activeFlightSteerMatch[1] ?? "",
        code: "steer_failed",
        method: null,
        transport: null,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    return true;
  }

  const sessionInterruptMatch = method === "POST" ? url.pathname.match(/^\/v1\/sessions\/([^/]+)\/interrupt$/) : null;
  const meshSessionInterruptMatch = method === "POST" ? url.pathname.match(/^\/v1\/mesh\/sessions\/([^/]+)\/interrupt$/) : null;
  const activeSessionInterruptMatch = sessionInterruptMatch ?? meshSessionInterruptMatch;
  if (activeSessionInterruptMatch) {
    try {
      const attribution = steerAttribution(Boolean(meshSessionInterruptMatch));
      if (!attribution) {
        json(response, 403, { ok: false, interrupted: false, sessionId: activeSessionInterruptMatch[1] ?? "", code: "forbidden" });
        return true;
      }
      const id = decodeURIComponent(activeSessionInterruptMatch[1]!);
      if (!id || id.length > 1024) throw new TypeError("invalid session id");
      if (!deps.interruptSession) {
        json(response, 503, {
          ok: false,
          interrupted: false,
          sessionId: id,
          code: "unconfirmed",
          method: null,
          transport: null,
          detail: "Session interruption is unavailable on this runtime.",
        });
        return true;
      }
      const rawBody = await readRequestBody<unknown>(request, { maxBytes: 16 * 1024 }).catch(() => ({}));
      const body: Record<string, unknown> = rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
      const reason = typeof body.reason === "string" && body.reason.trim().length > 0 ? body.reason.trim() : undefined;
      const force = body.force === true ? true : undefined;
      const host = typeof body.host === "string" && body.host.trim().length > 0 ? body.host.trim() : undefined;
      const result = await deps.interruptSession(id, {
        ...(force ? { force } : {}),
        ...(reason ? { reason } : {}),
        ...(host ? { host } : {}),
        attribution,
        allowRemoteForward: Boolean(sessionInterruptMatch),
      });
      const status = result.ok
        ? 200
        : result.code === "not_found"
          ? 404
          : result.code === "remote_unreachable"
            ? 502
            : result.code === "ui_policy_denied"
              ? 403
              : 409;
      json(response, status, result);
    } catch (error) {
      json(response, error instanceof TypeError || error instanceof URIError ? 400 : 500, {
        ok: false,
        interrupted: false,
        sessionId: activeSessionInterruptMatch[1] ?? "",
        code: "unconfirmed",
        method: null,
        transport: null,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    return true;
  }

  const sessionSteerMatch = method === "POST" ? url.pathname.match(/^\/v1\/sessions\/([^/]+)\/steer$/) : null;
  const meshSessionSteerMatch = method === "POST" ? url.pathname.match(/^\/v1\/mesh\/sessions\/([^/]+)\/steer$/) : null;
  const activeSessionSteerMatch = sessionSteerMatch ?? meshSessionSteerMatch;
  if (activeSessionSteerMatch) {
    try {
      const attribution = steerAttribution(Boolean(meshSessionSteerMatch));
      if (!attribution) {
        json(response, 403, { ok: false, steered: false, code: "forbidden" });
        return true;
      }
      const id = decodeURIComponent(activeSessionSteerMatch[1]!);
      if (!id || id.length > 1024) throw new TypeError("invalid session id");
      if (!deps.steerSession) {
        json(response, 503, {
          ok: false,
          steered: false,
          sessionId: id,
          code: "steer_unsupported",
          method: null,
          transport: null,
          detail: "Session steering is unavailable on this runtime.",
        });
        return true;
      }
      const rawBody = await readRequestBody<unknown>(request, { maxBytes: 64 * 1024 }).catch(() => ({}));
      const body: Record<string, unknown> = rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
      const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
      if (!prompt) {
        json(response, 400, {
          ok: false,
          steered: false,
          sessionId: id,
          code: "invalid_prompt",
          method: null,
          transport: null,
          reason: "invalid_prompt",
          detail: "A non-empty prompt is required to steer a session.",
        });
        return true;
      }
      const host = typeof body.host === "string" && body.host.trim().length > 0 ? body.host.trim() : undefined;
      const result = await deps.steerSession(id, {
        prompt, attribution,
        ...(typeof body.requestId === "string" && body.requestId.trim() ? { requestId: body.requestId.trim() } : {}),
        ...(host ? { host } : {}),
        allowRemoteForward: Boolean(sessionSteerMatch),
      });
      const status = result.ok
        ? 200
        : result.code === "not_found"
          ? 404
          : result.code === "remote_unreachable"
            ? 502
            : result.code === "invalid_prompt"
              ? 400
              : result.code === "ui_policy_denied" || result.code === "external_cloud_approval_required"
                ? 403
                : 409;
      json(response, status, result);
    } catch (error) {
      json(response, error instanceof TypeError || error instanceof URIError ? 400 : 500, {
        ok: false,
        steered: false,
        sessionId: activeSessionSteerMatch[1] ?? "",
        code: "steer_failed",
        method: null,
        transport: null,
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    return true;
  }

  const sessionControlGetMatch = method === "GET" ? url.pathname.match(/^\/v1\/sessions\/([^/]+)\/control$/) : null;
  if (sessionControlGetMatch) {
    if (!mayUseControlRoute(false) || access.restricted()) {
      json(response, 403, { ok: false, code: "forbidden" });
      return true;
    }
    const id = decodeURIComponent(sessionControlGetMatch[1]!);
    if (!deps.listSessionControl) {
      json(response, 503, { ok: false, code: "session_control_unavailable" });
      return true;
    }
    const includeSettled = url.searchParams.get("includeSettled") === "1";
    const rawLimit = Number.parseInt(url.searchParams.get("limit") ?? "50", 10);
    const items = deps.listSessionControl(id, {
      includeSettled,
      ...(Number.isFinite(rawLimit) && rawLimit > 0 ? { limit: rawLimit } : {}),
    });
    json(response, 200, { ok: true, sessionId: id, items });
    return true;
  }

  const sessionHookClaimMatch = method === "POST" ? url.pathname.match(/^\/v1\/sessions\/([^/]+)\/control\/hook-claim$/) : null;
  if (sessionHookClaimMatch) {
    if (!mayUseControlRoute(false) || access.restricted()) {
      json(response, 403, { action: "none", code: "forbidden" });
      return true;
    }
    const id = decodeURIComponent(sessionHookClaimMatch[1]!);
    if (!deps.claimSessionHookControl) {
      json(response, 200, { action: "none" });
      return true;
    }
    try {
      const rawBody = await readRequestBody<unknown>(request, { maxBytes: 16 * 1024 }).catch(() => ({}));
      const body: Record<string, unknown> = rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
      const rawEvent = body.event;
      const event = rawEvent === "post_tool_use" || rawEvent === "stop" || rawEvent === "interrupt"
        ? rawEvent
        : "post_tool_use";
      const isSubagent = body.isSubagent === true || isSubagentHookPayload(body);
      const result = await deps.claimSessionHookControl(id, {
        event,
        ...(typeof body.harness === "string" ? { harness: body.harness } : {}),
        ...(typeof body.toolName === "string" ? { toolName: body.toolName } : {}),
        isSubagent,
      });
      if (url.searchParams.get("format") === "hook") {
        const formatted = formatHookControlResponse(result);
        if (!formatted) {
          response.writeHead(204);
          response.end();
        } else {
          json(response, 200, formatted);
        }
        return true;
      }
      json(response, 200, result);
    } catch (error) {
      json(response, 500, { action: "none", detail: error instanceof Error ? error.message : String(error) });
    }
    return true;
  }

  const sessionControlMatch = method === "POST" ? url.pathname.match(/^\/v1\/sessions\/([^/]+)\/control$/) : null;
  const meshSessionControlMatch = method === "POST" ? url.pathname.match(/^\/v1\/mesh\/sessions\/([^/]+)\/control$/) : null;
  const activeSessionControlMatch = sessionControlMatch ?? meshSessionControlMatch;
  if (activeSessionControlMatch) {
    try {
      const id = decodeURIComponent(activeSessionControlMatch[1]!);
      if (!id || id.length > 1024) throw new TypeError("invalid session id");
      const rawBody = await readRequestBody<unknown>(request, { maxBytes: 64 * 1024 }).catch(() => ({}));
      const body: Record<string, unknown> = rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
        ? (rawBody as Record<string, unknown>)
        : {};
      const callerSessionId = typeof body.callerSessionId === "string" && body.callerSessionId.trim()
        ? body.callerSessionId.trim()
        : undefined;
      const claimedActorId = typeof body.actorId === "string" && body.actorId.trim()
        ? body.actorId.trim()
        : undefined;
      const authority = await resolveSessionControlAuthority({
        request,
        operatorActorId,
        personActorIds: brokerPersonActorIds(currentAttributionSnapshot()),
        restricted: access.restricted(),
        mesh: Boolean(meshSessionControlMatch),
        forwardedNodeId,
        callerSessionId,
        claimedActorId,
        isVerifiedLocalSession: deps.isVerifiedLocalSession,
        verifySuperuserProof: deps.verifySuperuserProof,
      });
      if (!authority.allowed || !authority.attribution) {
        json(response, 403, {
          ok: false,
          sessionId: id,
          code: authority.denialCode ?? "forbidden",
          authorityTier: authority.tier,
          detail: authority.denialDetail ?? "Forbidden.",
        });
        return true;
      }
      if (isSelfTargetedControl({
        targetSessionId: id,
        requesterSessionId: authority.requesterSessionId,
        actorId: authority.attribution.actorId,
        rootActorId: authority.attribution.rootActorId,
      })) {
        json(response, 409, {
          ok: false,
          sessionId: id,
          code: "self_target_forbidden",
          authorityTier: authority.tier,
          detail: "A session cannot issue control commands to itself.",
        });
        return true;
      }
      const rawIntent = body.intent;
      if (rawIntent !== "queue" && rawIntent !== "steer" && rawIntent !== "interrupt" && rawIntent !== "cancel") {
        json(response, 400, {
          ok: false,
          sessionId: id,
          code: "invalid_intent",
          detail: "intent must be one of queue, steer, interrupt, or cancel.",
        });
        return true;
      }
      const prompt = typeof body.prompt === "string" ? body.prompt.trim() : undefined;
      if ((rawIntent === "queue" || rawIntent === "steer") && !prompt) {
        json(response, 400, {
          ok: false,
          sessionId: id,
          code: "invalid_prompt",
          detail: `A non-empty prompt is required for intent "${rawIntent}".`,
        });
        return true;
      }
      if (!deps.controlSession) {
        json(response, 503, {
          ok: false,
          sessionId: id,
          intent: rawIntent,
          code: "session_control_unavailable",
          detail: "Universal session control is unavailable on this runtime.",
        });
        return true;
      }
      const result = await deps.controlSession(id, {
        intent: rawIntent,
        ...(prompt ? { prompt } : {}),
        ...(body.urgent === true ? { urgent: true } : {}),
        ...(body.force === true ? { force: true } : {}),
        ...(typeof body.reason === "string" && body.reason.trim() ? { reason: body.reason.trim() } : {}),
        ...(typeof body.requestId === "string" && body.requestId.trim() ? { requestId: body.requestId.trim() } : {}),
        ...(typeof body.expectedTurnId === "string" && body.expectedTurnId.trim() ? { expectedTurnId: body.expectedTurnId.trim() } : {}),
        ...(typeof body.host === "string" && body.host.trim() ? { host: body.host.trim() } : {}),
        authorityTier: authority.tier,
        attribution: authority.attribution,
        ...(authority.requesterSessionId ? { requesterSessionId: authority.requesterSessionId } : {}),
        allowUiFallback: authority.allowUiFallback,
        allowRemoteForward: Boolean(sessionControlMatch),
      });
      const status = result.ok
        ? (result.status === "queued" ? 202 : 200)
        : result.code === "not_found"
          ? 404
          : result.code === "remote_unreachable"
            ? 502
            : result.code === "invalid_prompt" || result.code === "invalid_intent"
              ? 400
              : result.code === "ui_policy_denied" || result.code === "external_cloud_approval_required" || result.code === "forbidden"
                ? 403
                : 409;
      json(response, status, result);
    } catch (error) {
      if (error instanceof SessionControlConflictError) {
        json(response, 409, { ok: false, code: error.code, detail: error.message });
        return true;
      }
      json(response, error instanceof TypeError || error instanceof URIError ? 400 : 500, {
        ok: false,
        sessionId: activeSessionControlMatch[1] ?? "",
        code: "control_failed",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
    return true;
  }

  return false;
}

export async function handleManagedSessionRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method } = ctx;
  const { managedSessionHttpService } = ctx.services;

  if (method === "POST" && url.pathname === "/v1/pairing/attach") {
    try {
      const input = await readRequestBody<ManagedPairingAttachBody>(request);
      json(response, 200, await managedSessionHttpService.attachPairingSession(input));
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/pairing/detach") {
    try {
      const input = await readRequestBody<ManagedPairingDetachBody>(request);
      json(response, 200, await managedSessionHttpService.detachPairingSession(input));
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/local-sessions/attach") {
    try {
      const input = await readRequestBody<ManagedLocalSessionAttachBody>(request);
      json(response, 200, await managedSessionHttpService.attachLocalSession(input));
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/local-sessions/ensure") {
    try {
      const input = await readRequestBody<ManagedLocalSessionEnsureBody>(request);
      json(response, 200, await managedSessionHttpService.ensureLocalSession(input));
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/local-sessions/detach") {
    try {
      const input = await readRequestBody<ManagedLocalSessionDetachBody>(request);
      json(response, 200, await managedSessionHttpService.detachLocalSession(input));
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  return false;
}
