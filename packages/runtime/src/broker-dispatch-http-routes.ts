/** Commands, deliveries to agents, skills, invocations and flights. */
import { checkRunDeadline, deliveryRunContract } from "./delivery-run-contract.js";
import { homedir } from "node:os";
import { writeSseFrame } from "./sse-wire.js";
import { flightFriction, projectFlightRecord } from "@openscout/protocol";
import type {
  ControlCommand,
  FlightState,
  InvocationRequest,
  ScoutDeliverResponse,
} from "@openscout/protocol";
import { SkillLookupError } from "./skills.js";
import { skillAsk, skillRunResult, skillRunSchema, targetSkills } from "./broker-skills.js";
import { queryFlightsByOrigin } from "./broker-session-graph-read.js";
import { FALLBACK_RUN_BODY_LIMIT_BYTES } from "./broker-fallback-run-service.js";
import { queryExactOwnedFlights } from "./broker-brief-read.js";
import {
  brokerAttributionFor,
  brokerAttributionFromMetadata,
  brokerPersonActorIds,
} from "./broker-attribution.js";
import {
  brokerDeliverRequestSchema,
  brokerInvocationRequestSchemaFor,
  scoutFallbackRunReportSchema,
} from "./broker-command-boundary-schemas.js";
import {
  json,
  notFound,
  parseLimit,
  readRequestBody,
  readValidatedRequestBody,
  requestAbortSignal,
  threadWatchError,
  throwIfAborted,
} from "./broker-http-helpers.js";
import { stripClientApprovalMetadata } from "./cloud-steer-approvals.js";
import { buildCollaborationInvocation } from "./collaboration-invocations.js";
import type { BrokerRouteContext } from "./broker-http-route-context.js";
import { badRequest } from "./broker-http-route-helpers.js";
import { CHANNEL_INVITE_COMMAND_KINDS } from "./broker-http-router-deps.js";

const ACTIVE_FLIGHT_LIST_STATES = new Set(["queued", "waking", "running", "waiting"]);

export async function handleFlightReadRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { response, url, method } = ctx;
  const { deps } = ctx.services;

  const flightReadMatch = method === "GET" ? url.pathname.match(/^\/v1\/flights\/([^/]+)$/) : null;
  if (flightReadMatch) {
    try {
      const id = decodeURIComponent(flightReadMatch[1]!);
      if (!id || id.length > 1024) throw new TypeError("invalid flight id");
      if (!deps.readFlight) throw new Error("Flight storage is unavailable.");
      const flight = await deps.readFlight(id);
      json(response, flight ? 200 : 404, flight ? { flight } : { error: "flight_not_found" });
    } catch (error) {
      json(response, error instanceof TypeError || error instanceof URIError ? 400 : 503,
        { error: "flight_read_unavailable", detail: error instanceof Error ? error.message : String(error) });
    }
    return true;
  }

  return false;
}

export async function handleInvocationReadRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method } = ctx;
  const { deps, nodeId, meshId, runtime, journal, knownInvocations, controlStreams, threadEvents } = ctx.services;
  const threadWatchStreamMatch = method === "GET"
    ? url.pathname.match(/^\/v1\/thread-watches\/([^/]+)\/stream$/)
    : null;

  async function readInvocationSnapshot(invocationId: string) {
    const invocation = knownInvocations.get(invocationId);
    const flight = runtime.flightForInvocation(invocationId);
    const deliveries = journal.listDeliveries({ invocationId, limit: 500 });
    const dispatches = journal.listScoutDispatches({ invocationId, limit: 50 });
    if ((invocation && flight) || !deps.readHistoricalInvocationSnapshot) {
      return { invocationId, invocation: invocation ?? null, flight: flight ?? null, deliveries, dispatches };
    }
    const stored = await deps.readHistoricalInvocationSnapshot(invocationId);
    // A live transition may occur during the worker read. Refresh synchronously
    // before seeding SSE so its terminal state cannot fall into the read/subscribe gap.
    const currentInvocation = knownInvocations.get(invocationId) ?? invocation;
    const currentFlight = runtime.flightForInvocation(invocationId) ?? flight;
    const currentDeliveries = journal.listDeliveries({ invocationId, limit: 500 });
    const mergedDeliveries = new Map(stored.deliveries.map(delivery => [delivery.id, delivery]));
    for (const delivery of currentDeliveries) mergedDeliveries.set(delivery.id, delivery);
    return { invocationId, invocation: currentInvocation ?? stored.invocation, flight: currentFlight ?? stored.flight,
      deliveries: [...mergedDeliveries.values()], dispatches };
  }

  // Per-invocation snapshot — current state of the invocation, its flight,
  // its deliveries, and any scout dispatch that fired for it. Callers use
  // this to seed UI state before subscribing to the stream.
  const invocationSnapshotMatch = method === "GET"
    ? url.pathname.match(/^\/v1\/invocations\/([^/]+)$/)
    : null;
  if (invocationSnapshotMatch) {
    const invocationId = decodeURIComponent(invocationSnapshotMatch[1] ?? "");
    try {
      json(response, 200, await readInvocationSnapshot(invocationId));
    } catch (error) {
      json(response, 503, { error: "invocation_storage_unavailable", retryable: true, detail: error instanceof Error ? error.message : String(error) });
    }
    return true;
  }

  // Per-invocation SSE — initial snapshot frame, then every event whose
  // payload references this invocation. Caller closes the stream when done.
  // The /v1/mesh twin is the remote-tier mount (mesh trust cone §4): the
  // originator's delivery status mirror subscribes to it across the mesh in
  // enforce mode; the local-tier route stays loopback-only.
  const invocationStreamMatch = method === "GET"
    ? url.pathname.match(/^\/v1\/invocations\/([^/]+)\/stream$/)
    : null;
  const meshInvocationStreamMatch = method === "GET"
    ? url.pathname.match(/^\/v1\/mesh\/invocations\/([^/]+)\/stream$/)
    : null;
  const anyInvocationStreamMatch = invocationStreamMatch ?? meshInvocationStreamMatch;
  if (anyInvocationStreamMatch) {
    const invocationId = decodeURIComponent(anyInvocationStreamMatch[1] ?? "");
    try {
      const snapshot = await readInvocationSnapshot(invocationId);
      snapshot.invocation = knownInvocations.get(invocationId) ?? snapshot.invocation;
      snapshot.flight = runtime.flightForInvocation(invocationId) ?? snapshot.flight;
      const currentDeliveries = new Map(snapshot.deliveries.map(delivery => [delivery.id, delivery]));
      for (const delivery of journal.listDeliveries({ invocationId, limit: 500 })) currentDeliveries.set(delivery.id, delivery);
      snapshot.deliveries = [...currentDeliveries.values()];
      controlStreams.addInvocationStream({ request, response, invocationId, snapshot });
    } catch (error) {
      json(response, 503, { error: "invocation_storage_unavailable", retryable: true, detail: error instanceof Error ? error.message : String(error) });
    }
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/events/stream") {
    controlStreams.addEventStream({
      request,
      response,
      hello: { nodeId, meshId },
    });
    const allowed = () => !ctx.localCallerRefused() && !ctx.access.restricted()
      && (ctx.access.principal?.kind === "local_process" || ctx.access.principal?.kind === "local_operator");
    const transport = request.transportContext;
    const localRoster = !(transport?.transport === "remote" || transport?.guest || transport?.scoped);
    for (const [query, event, head] of [
      ["schedules", "schedule.revision", deps.workOrchestrator?.scheduleHead],
      ["rosterLabels", "roster.labels", localRoster && deps.agentRosterService?.labelHead],
    ] as const) {
      if (!head || url.searchParams.get(query) !== "1" || !allowed() || response.writableEnded || response.destroyed) continue;
      const send = (revision: string) => {
        if (!allowed()) { stop(); response.end(); return; }
        if (!writeSseFrame(response, event, { revision, heartbeatMs: head.heartbeatMs })) stop();
      };
      const stop = head.watch(send);
      request.on("close", stop);
      response.on("close", stop);
      response.on("error", stop);
      send(head.stamp());
    }
    return true;
  }

  if (threadWatchStreamMatch) {
    try {
      const watchId = decodeURIComponent(threadWatchStreamMatch[1] ?? "");
      await threadEvents.streamWatch(watchId, request, response);
    } catch (error) {
      threadWatchError(response, error);
    }
    return true;
  }

  return false;
}

export async function handleCommandRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method } = ctx;
  const { nodeId, runtime, handleCommand, currentAttributionSnapshot } = ctx.services;
  const collaborationInvokeMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/collaboration\/records\/([^/]+)\/invoke$/)
    : null;

  if (collaborationInvokeMatch) {
    try {
      const recordId = decodeURIComponent(collaborationInvokeMatch[1] ?? "");
      const record = runtime.collaborationRecord(recordId);
      if (!record) {
        throw new Error(`unknown collaboration record: ${recordId}`);
      }

      const body = await readRequestBody<{
        requesterId?: string;
        requesterNodeId?: string;
        targetAgentId?: string;
        action?: InvocationRequest["action"];
        task?: string;
        messageId?: string;
        ensureAwake?: boolean;
        stream?: boolean;
        timeoutMs?: number;
        metadata?: Record<string, unknown>;
      }>(request);

      const attribution = brokerAttributionFor({ claimedActorId: body.requesterId, context: request.transportContext,
        personActorIds: brokerPersonActorIds(currentAttributionSnapshot()), parent: brokerAttributionFromMetadata(record.metadata) });
      const invocation = buildCollaborationInvocation(record, {
        requesterId: attribution.actorId,
        requesterNodeId: body.requesterNodeId?.trim() || nodeId,
        targetAgentId: body.targetAgentId?.trim() || undefined,
        action: body.action,
        task: body.task,
        messageId: body.messageId,
        ensureAwake: body.ensureAwake,
        stream: body.stream,
        timeoutMs: body.timeoutMs,
        metadata: { ...stripClientApprovalMetadata(body.metadata), attribution },
      });

      const result = await handleCommand({
        kind: "agent.invoke",
        invocation,
      });
      json(response, 200, {
        ...(result as Record<string, unknown>),
        recordId,
        targetAgentId: invocation.targetAgentId,
        wakeReason: invocation.wakeReason,
        invocation,
      });
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/commands") {
    try {
      const command = await readRequestBody<ControlCommand>(request);
      // Deliberately not a general command executor. The broker accepts only
      // the command kinds that have to cross the process boundary from the web
      // server, because every other kind already has a purpose-built route
      // with its own validation. Widening this list is a security decision,
      // not a convenience one.
      if (!CHANNEL_INVITE_COMMAND_KINDS.has(command?.kind as string)) {
        json(response, 400, {
          error: `${command?.kind ?? "command"} is not accepted on /v1/commands.`,
        });
        return true;
      }
      json(response, 200, await handleCommand(command));
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  return false;
}

export async function handleDeliverAndInvokeRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method, forwardAliasIfRemote, mayUseControlRoute } = ctx;
  const {
    deps,
    brokerService,
    handleInvocationRequest,
    deliveryAcceptanceService,
    forwardRouteAliasRequest,
    requestReceipts,
    currentAttributionSnapshot,
  } = ctx.services;

  const skillHome = () => process.env.HOME || homedir();
  const listLocalSkills = method === "GET" && url.pathname === "/v1/skills";
  const listPeerSkills = method === "GET" && url.pathname === "/v1/mesh/skills";
  const runSkill = method === "POST" && url.pathname === "/v1/skills/run";
  if (listLocalSkills || listPeerSkills || runSkill) {
    if (!mayUseControlRoute(listPeerSkills)) {
      json(response, 403, { error: "forbidden" }); return true;
    }
    if (!runSkill) {
      try {
        const rawAll = url.searchParams.get("all");
        if (rawAll !== null && rawAll !== "true" && rawAll !== "false") throw new Error("all must be true or false.");
        const skills = await targetSkills(skillHome(), { name: url.searchParams.get("name") ?? undefined, all: rawAll === "true",
          host: listPeerSkills ? undefined : url.searchParams.get("host") ?? undefined }, forwardRouteAliasRequest);
        json(response, 200, { skills });
      } catch (error) {
        if (error instanceof SkillLookupError) json(response, error.status, { error: error.code, detail: error.message });
        else badRequest(response, error);
      }
      return true;
    }
  }

  if (method === "POST" && (url.pathname === "/v1/deliver" || runSkill)) {
    const signal = requestAbortSignal(request, response);
    try {
      const skillInput = runSkill ? await readValidatedRequestBody(request, skillRunSchema) : undefined;
      const payload = skillInput
        ? brokerDeliverRequestSchema.parse(skillAsk(skillInput))
        : await readValidatedRequestBody(request, brokerDeliverRequestSchema);
      // Naming a skill on /v1/deliver must not widen access to the host's catalog.
      if (payload.task?.skill && !mayUseControlRoute(false)) { json(response, 403, { error: "forbidden" }); return true; }
      const snapshot = currentAttributionSnapshot();
      const parentFlight = payload.relation?.parentFlightId ? snapshot.flights?.[payload.relation.parentFlightId] : undefined;
      const parent = brokerAttributionFromMetadata(parentFlight ? snapshot.invocations?.[parentFlight.invocationId]?.metadata : undefined)
        ?? brokerAttributionFromMetadata(parentFlight?.metadata);
      const attribution = brokerAttributionFor({ claimedActorId: payload.caller?.actorId ?? payload.requesterId,
        context: request.transportContext, personActorIds: brokerPersonActorIds(snapshot), parent });
      if (payload.runContract !== undefined) {
        payload.runContract = deliveryRunContract(payload, attribution.actorId, deps.operatorActorId);
        if (!payload.requestId) checkRunDeadline(payload, Date.now());
      }
      const includeRequesterId = payload.requesterId !== undefined || payload.caller?.actorId === undefined;
      const applyAttribution = () => ({
        ...payload,
        caller: { ...payload.caller, actorId: attribution.actorId },
        ...(includeRequesterId ? { requesterId: attribution.actorId } : {}),
        messageMetadata: { ...payload.messageMetadata, attribution },
        invocationMetadata: { ...payload.invocationMetadata, attribution },
        ...(payload.workItem ? { workItem: { ...payload.workItem, metadata: { ...payload.workItem.metadata, attribution } } } : {}),
      });
      payload.traceparent ??= typeof request.headers.traceparent === "string" ? request.headers.traceparent : undefined;
      const execute = async () => {
        if ((payload.completion || payload.relation) && payload.target
          && payload.target.kind !== "agent_id" && payload.target.kind !== "session_id") {
          throw new Error("completion_route_unsupported");
        }
        if (
          !payload.requestId && payload.target?.kind === "route_alias"
          && await forwardAliasIfRemote(payload.target.scope?.nodeId, url.pathname, "POST", applyAttribution())
        ) return;
        if (payload.requestId && !deps.deliveryReceiptsOwnedByService) {
          if (typeof payload.requestId !== "string") throw new Error("invalid requestId");
          payload.messageMetadata = { ...payload.messageMetadata, requestId: payload.requestId, requestIntent: payload.intent };
          payload.invocationMetadata = { ...payload.invocationMetadata, requestId: payload.requestId };
        }
        const reserveInRouter = Boolean(payload.requestId && (!deps.deliveryReceiptsOwnedByService
          || (payload.target?.kind === "route_alias" && payload.target.scope?.nodeId && forwardRouteAliasRequest)));
        const accept = async (): Promise<ScoutDeliverResponse> => {
          const execution = applyAttribution();
          if (payload.requestId && payload.target?.kind === "route_alias" && payload.target.scope?.nodeId && forwardRouteAliasRequest) {
            const forwarded = await forwardRouteAliasRequest({ nodeSelector: payload.target.scope.nodeId, path: url.pathname, method: "POST", body: execution });
            if (forwarded) {
              if (forwarded.status >= 500) throw new Error("forwarded request outcome unknown");
              return forwarded.body as ScoutDeliverResponse;
            }
          }
          if (reserveInRouter && deps.deliveryReceiptsOwnedByService) {
            return deliveryAcceptanceService.accept(execution, { receiptReserved: true, admissionReserved: true });
          }
          if (deps.deliveryReceiptsOwnedByService) {
            return brokerService.deliver
              ? brokerService.deliver(payload, { signal, executionPayload: execution })
              : deliveryAcceptanceService.accept(payload, { signal, executionPayload: execution });
          }
          return brokerService.deliver ? brokerService.deliver(execution, { signal }) : deliveryAcceptanceService.accept(execution, { signal });
        };
        const result = payload.requestId && reserveInRouter
          ? await requestReceipts.run(attribution.actorId,
              payload.requestId, "deliver", payload, accept,
              deps.deliveryReceiptsOwnedByService ? () => deliveryAcceptanceService.recoverReceipt(attribution.actorId, payload.requestId!) : undefined,
              deps.deliveryReceiptsOwnedByService ? () => deliveryAcceptanceService.reserveCommand(applyAttribution())
                : payload.runContract ? () => {
                  checkRunDeadline(payload, Date.now());
                  return () => {};
                } : undefined)
          : await accept();
        throwIfAborted(signal);
        json(
          response,
          result.kind === "delivery" ? 202 : result.kind === "question" ? 409 : 422,
          runSkill && result.kind === "delivery" ? skillRunResult(result) : result,
        );
      };
      const claims = brokerService.assistantClaims;
      if (claims) await claims.admit(claims.deliveryAgent(payload), execute);
      else await execute();
    } catch (error) {
      if (signal.aborted || response.destroyed || response.writableEnded) {
        return true;
      }
      const lookup = error instanceof Error && error.cause instanceof SkillLookupError ? error.cause : error;
      if (lookup instanceof SkillLookupError) {
        json(response, lookup.status, { error: lookup.code, detail: lookup.message });
      } else badRequest(response, error);
    }
    return true;
  }

  // The caller already ran this ask itself; record the result and start nothing.
  if (method === "POST" && url.pathname === "/v1/asks/fallback-runs") {
    if (!mayUseControlRoute(false)) { json(response, 403, { error: "forbidden" }); return true; }
    if (!deps.fallbackRunService) { notFound(response); return true; }
    try {
      const report = await readValidatedRequestBody(request, scoutFallbackRunReportSchema, { maxBytes: FALLBACK_RUN_BODY_LIMIT_BYTES });
      const attribution = brokerAttributionFor({ claimedActorId: report.requesterId, context: request.transportContext,
        personActorIds: brokerPersonActorIds(currentAttributionSnapshot()) });
      const record = await deps.fallbackRunService.record(report, attribution);
      json(response, record.recorded ? 201 : 200, record);
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/invocations") {
    try {
      const runtimeCatalogSnapshot = await brokerService.readRuntimeCatalog?.({})
        .catch(() => null);
      const payload = await readValidatedRequestBody(
        request,
        brokerInvocationRequestSchemaFor(runtimeCatalogSnapshot?.catalog),
      );
      const snapshot = currentAttributionSnapshot();
      const parentFlight = payload.origin?.runningFlightId ? snapshot.flights?.[payload.origin.runningFlightId] : undefined;
      const parent = brokerAttributionFromMetadata(parentFlight ? snapshot.invocations?.[parentFlight.invocationId]?.metadata : undefined)
        ?? brokerAttributionFromMetadata(parentFlight?.metadata);
      const attribution = brokerAttributionFor({ claimedActorId: payload.requesterId, context: request.transportContext,
        personActorIds: brokerPersonActorIds(snapshot), parent });
      const applyAttribution = () => {
        payload.requesterId = attribution.actorId;
        payload.metadata = { ...payload.metadata, attribution };
      };
      payload.traceparent ??= typeof request.headers.traceparent === "string" ? request.headers.traceparent : undefined;
      const execute = async () => {
        if (!payload.requestId) applyAttribution();
        if (
          !payload.requestId && payload.target?.kind === "route_alias"
          && await forwardAliasIfRemote(payload.target.scope?.nodeId, url.pathname, "POST", payload)
        ) return;
        const invoke = async () => {
          applyAttribution();
          if (payload.requestId && payload.target?.kind === "route_alias" && payload.target.scope?.nodeId && forwardRouteAliasRequest) {
            const forwarded = await forwardRouteAliasRequest({ nodeSelector: payload.target.scope.nodeId, path: url.pathname, method: "POST", body: payload });
            if (forwarded) {
              if (forwarded.status >= 500) throw new Error("forwarded request outcome unknown");
              return forwarded.body as Awaited<ReturnType<typeof handleInvocationRequest>>;
            }
          }
          // Default persistent provenance only in the execution copy. Receipt
          // identity must retain the legacy wire shape across an upgrade.
          const invocation: InvocationRequest = { ...payload, origin: payload.origin ?? { source: "unknown" } };
          return brokerService.invokeAgent ? brokerService.invokeAgent(invocation) : handleInvocationRequest(invocation);
        };
        const result = payload.requestId
          ? await requestReceipts.run(attribution.actorId, payload.requestId, "invoke", payload, invoke)
          : await invoke();
        json(response, 202, result);
      };
      const claims = brokerService.assistantClaims;
      if (claims) await claims.admit(claims.invocationAgent({ ...payload, origin: payload.origin ?? { source: "unknown" } }), execute);
      else await execute();
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  return false;
}

export async function handleFlightListRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { response, url, method } = ctx;
  const { runtime, knownInvocations } = ctx.services;

  // Local endpoint inventory. Registration already uses POST /v1/endpoints;
  // this read avoids pretending agents-only discovery carries live sessions.
  // Bounded live read: unfinished flights (`?active=1`), or bounded origin-filtered
  // flights (`?requesterSessionId=...`, `?traceId=...`, `?originFlightId=...`).
  // Read one flight, finished or not, with /v1/flights/<id>.
  if (method === "GET" && url.pathname === "/v1/flights") {
    const flights = runtime.peek?.().flights;
    if (!flights) { json(response, 503, { error: "flight_inventory_unavailable" }); return true; }
    if (url.searchParams.has("frictionHours")) {
      const hours = Number(url.searchParams.get("frictionHours"));
      if (url.searchParams.size !== 1 || !Number.isInteger(hours) || hours < 1 || hours > 720) {
        json(response, 400, { error: "invalid_friction_window" });
        return true;
      }
      json(response, 200, flightFriction(Object.values(flights), hours, Date.now()));
      return true;
    }
    const requesterSessionId = url.searchParams.get("requesterSessionId")?.trim() || undefined;
    const requesterId = url.searchParams.get("requesterId")?.trim() || undefined;
    const traceId = url.searchParams.get("traceId")?.trim() || undefined;
    const originFlightId = url.searchParams.get("originFlightId")?.trim() || undefined;
    const rawState = url.searchParams.get("state")?.trim() || undefined;
    const validFlightStates = new Set<FlightState>([
      "queued",
      "waking",
      "running",
      "waiting",
      "completed",
      "failed",
      "cancelled",
    ]);
    let stateFilter: FlightState | undefined;
    if (rawState !== undefined) {
      if (!validFlightStates.has(rawState as FlightState)) {
        json(response, 400, { error: "invalid_flight_state", detail: `Unknown flight state '${rawState}'.` });
        return true;
      }
      stateFilter = rawState as FlightState;
    }
    const rawOwnershipValues = url.searchParams.getAll("ownership");
    if (rawOwnershipValues.length > 1) {
      json(response, 400, { error: "invalid_flight_ownership", detail: "Duplicate 'ownership' query parameter." });
      return true;
    }
    const ownershipParam = rawOwnershipValues[0];
    if (ownershipParam !== undefined && ownershipParam !== "exact" && ownershipParam !== "causal") {
      json(response, 400, { error: "invalid_flight_ownership", detail: `Unknown ownership mode '${ownershipParam}'.` });
      return true;
    }
    const rawFlightIdValues = url.searchParams.getAll("flightId");
    if (rawFlightIdValues.length > 1) {
      json(response, 400, { error: "invalid_flight_id", detail: "Duplicate 'flightId' query parameter." });
      return true;
    }
    const flightIdParam = rawFlightIdValues[0];
    if (flightIdParam !== undefined && (flightIdParam.trim().length === 0 || flightIdParam !== flightIdParam.trim())) {
      json(response, 400, { error: "invalid_flight_id", detail: "Invalid 'flightId' query parameter." });
      return true;
    }
    if (ownershipParam === "exact") {
      const limit = Math.max(1, Math.min(200, parseLimit(url) ?? 50));
      const owned = queryExactOwnedFlights(
        { flights, knownInvocations },
        { requesterSessionId, requesterId, flightId: flightIdParam, state: stateFilter, limit },
      );
      json(response, 200, {
        flights: owned.flights.map((flight) => projectFlightRecord(flight)),
        totalMatched: owned.totalMatched,
        stateFiltered: Boolean(stateFilter),
        flightIdFiltered: Boolean(flightIdParam),
        ownership: "exact",
      });
      return true;
    }
    if (requesterSessionId || traceId || originFlightId) {
      const limit = parseLimit(url);
      json(response, 200, {
        ...queryFlightsByOrigin(
          {
            knownInvocations,
            flights,
            flightForInvocation: (invocationId) => runtime.flightForInvocation(invocationId),
          },
          { requesterSessionId, traceId, originFlightId, flightId: flightIdParam, state: stateFilter, limit },
        ),
        stateFiltered: Boolean(stateFilter),
        flightIdFiltered: Boolean(flightIdParam),
      });
      return true;
    }
    if (requesterId) {
      const limit = Math.max(1, Math.min(200, parseLimit(url) ?? 50));
      const matched = queryExactOwnedFlights({ flights, knownInvocations },
        { requesterId, flightId: flightIdParam, state: stateFilter, limit });
      json(response, 200, {
        flights: matched.flights.map((flight) => projectFlightRecord(flight)),
        totalMatched: matched.totalMatched,
        stateFiltered: Boolean(stateFilter),
        flightIdFiltered: Boolean(flightIdParam),
      });
      return true;
    }
    if (url.searchParams.get("active") !== "1") {
      json(response, 400, { error: "flight_list_requires_active", detail: "Use /v1/flights?active=1, /v1/flights?requesterSessionId=<ref>, /v1/flights?requesterId=<id>, or /v1/flights/<id> for one flight." });
      return true;
    }
    json(response, 200, {
      flights: Object.values(flights).filter(
        (flight) => (
          ACTIVE_FLIGHT_LIST_STATES.has(flight.state)
          && (!flightIdParam || flight.id === flightIdParam)
          && (!stateFilter || flight.state === stateFilter)
        ),
      ),
      stateFiltered: Boolean(stateFilter),
      flightIdFiltered: Boolean(flightIdParam),
    });
    return true;
  }

  return false;
}
