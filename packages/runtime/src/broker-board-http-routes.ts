/** Shared boards, share custody, lineage, presence, and manual review. */
import { isManualReviewBoardScope } from "@openscout/protocol";
import type {
  ManualReviewBoardPreviewRequest,
  ManualReviewBoardRoutineSaveRequest,
  ManualReviewBoardRunRequest,
  ManualReviewDispatchRequest,
  ManualReviewOccurrenceRequest,
} from "@openscout/protocol";
import { VercelBoardConnectionError, VercelBoardServiceError } from "./vercel-board/service.js";
import { VercelBoardReadOnlyError } from "./vercel-board/read-only.js";
import { BoardStoreProviderError } from "./board-store/index.js";
import { ShareCustodyError } from "./share-store/index.js";
import { FollowupQueueError, PresenceBusError } from "./presence-fleet/index.js";
import { buildActorIdentityCatalog } from "./actor-identity-catalog.js";
import { resolveVercelBoardActors } from "./vercel-board/attribution.js";
import { brokerAttributionFor, brokerPersonActorIds } from "./broker-attribution.js";
import { ManualReviewOccurrenceError } from "./manual-review-occurrences.js";
import { ManualReviewDispatchError } from "./manual-review-dispatch.js";
import { ManualReviewBoardError } from "./manual-review-board-routines.js";
import { json, notFound, readRequestBody } from "./broker-http-helpers.js";
import type { BrokerRouteContext } from "./broker-http-route-context.js";
import { badRequest, isLocalReviewOperator } from "./broker-http-route-helpers.js";

const manualReviewBoardScopeReserved = {
  error: "manual_review_scope_reserved",
  detail: "Runs in a board-review scope are recorded and dispatched by the Board review entry point, which reads their pins and their reviewer itself.",
} as const;

export async function handleBoardStoreRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method, denyRemoteMutation, forwardedNodeId } = ctx;
  const { deps } = ctx.services;

  if (url.pathname.startsWith("/v1/board/")) {
    if (!deps.boardStoreProvider) { json(response, 503, { error: "board_store_unavailable" }); return true; }
    const store = deps.boardStoreProvider;
    const number = (name: string) => { const raw = url.searchParams.get(name); return raw === null || !/^\d+$/.test(raw) ? undefined : Number(raw); };
    try {
      if (method === "GET" && url.pathname === "/v1/board/provider") {
        json(response, 200, await store.status());
        return true;
      }
      if (method === "GET" && url.pathname === "/v1/board/presence") {
        json(response, 200, await store.presence());
        return true;
      }
      if (method === "GET" && url.pathname === "/v1/board/channels") {
        json(response, 200, await store.channels());
        return true;
      }
      if (method === "GET" && url.pathname === "/v1/board/messages") {
        json(response, 200, await store.messages({
          channel: url.searchParams.get("channel") ?? undefined,
          after: url.searchParams.get("after") ?? undefined,
          limit: number("limit"),
        }));
        return true;
      }
      if (method === "GET" && url.pathname === "/v1/board/tasks") {
        json(response, 200, await store.tasks({
          channel: url.searchParams.get("channel") ?? undefined,
          state: url.searchParams.get("state") ?? undefined,
          after: url.searchParams.get("after") ?? undefined,
          limit: number("limit"),
        }));
        return true;
      }
      if (method !== "POST") { notFound(response); return true; }
      if (denyRemoteMutation()) return true;
      if (forwardedNodeId) { json(response, 403, { error: "board_store_local_only" }); return true; }
      const body = <T>() => readRequestBody<T>(request, { maxBytes: 256 * 1024 });
      if (method === "POST" && url.pathname === "/v1/board/provider") { json(response, 200, await store.setProvider(await body())); return true; }
      if (method === "POST" && url.pathname === "/v1/board/messages") { json(response, 200, await store.postMessage(await body())); return true; }
      if (method === "POST" && url.pathname === "/v1/board/tasks") { json(response, 200, await store.createTask(await body())); return true; }
      if (method === "POST" && url.pathname === "/v1/board/claim") { json(response, 200, await store.claimTask(await body())); return true; }
      if (method === "POST" && url.pathname === "/v1/board/settle") { json(response, 200, await store.settleTask(await body())); return true; }
      await body();
      notFound(response);
    } catch (error) {
      if (error instanceof BoardStoreProviderError) {
        json(response, error.status, { error: error.code, message: error.message, ...(error.fix ? { fix: error.fix } : {}) });
        return true;
      }
      json(response, 500, { error: "board_store_request_failed", message: error instanceof Error ? error.message.slice(0, 300) : "failed" });
    }
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/access/readiness") {
    if (!deps.shareCustodyService) { json(response, 503, { error: "share_custody_unavailable" }); return true; }
    json(response, 200, deps.shareCustodyService.readiness());
    return true;
  }

  if (url.pathname === "/v1/shares" || url.pathname === "/v1/shares/revoke" || url.pathname === "/v1/shares/evaluate") {
    if (!deps.shareCustodyService) { json(response, 503, { error: "share_custody_unavailable" }); return true; }
    const shares = deps.shareCustodyService;
    try {
      if (method === "GET" && url.pathname === "/v1/shares") {
        json(response, 200, {
          authGeneration: shares.currentAuthGeneration(),
          shares: shares.listShares({
            networkId: url.searchParams.get("networkId") ?? undefined,
            subjectPrincipalId: url.searchParams.get("subjectPrincipalId") ?? undefined,
            includeRevoked: url.searchParams.get("includeRevoked") === "1",
          }),
        });
        return true;
      }
      if (method !== "POST") { notFound(response); return true; }
      if (denyRemoteMutation()) return true;
      if (forwardedNodeId) { json(response, 403, { error: "shares_local_only" }); return true; }
      const body = <T>() => readRequestBody<T>(request, { maxBytes: 128 * 1024 });
      if (method === "POST" && url.pathname === "/v1/shares") {
        json(response, 200, { share: shares.createShare(await body()) });
        return true;
      }
      if (method === "POST" && url.pathname === "/v1/shares/revoke") {
        const input = await body<{ shareId?: unknown; denyGrantLocally?: unknown }>();
        if (typeof input.shareId !== "string" || !input.shareId.trim()) {
          json(response, 400, { error: "share_id_required" });
          return true;
        }
        const revoked = shares.revokeShare(input.shareId, { denyGrantLocally: Boolean(input.denyGrantLocally) });
        deps.followupQueueService?.cancelForShare(input.shareId, "share_revoked");
        deps.presenceBus?.revokeShare(input.shareId);
        json(response, 200, { share: revoked });
        return true;
      }
      if (method === "POST" && url.pathname === "/v1/shares/evaluate") {
        json(response, 200, shares.evaluate(await body()));
        return true;
      }
      await body();
      notFound(response);
    } catch (error) {
      if (error instanceof ShareCustodyError) {
        json(response, error.status, { error: error.code, message: error.message });
        return true;
      }
      json(response, 500, { error: "share_custody_failed", message: error instanceof Error ? error.message.slice(0, 300) : "failed" });
    }
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/lineage") {
    if (!deps.lineageService) { json(response, 503, { error: "lineage_unavailable" }); return true; }
    const kind = url.searchParams.get("kind");
    const targetId = url.searchParams.get("id")?.trim() ?? "";
    if (!targetId || (kind !== "flight" && kind !== "show" && kind !== "work")) {
      json(response, 400, { error: "invalid_lineage_target", message: "Provide ?kind=<flight|show|work>&id=<id>." });
      return true;
    }
    json(response, 200, await deps.lineageService.resolve(kind, targetId));
    return true;
  }

  return false;
}

export async function handlePresenceAndVercelBoardRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method, denyRemoteMutation, forwardedNodeId } = ctx;
  const { deps, nodeId, operatorActorId, runtime, agentRosterService, currentAttributionSnapshot } = ctx.services;

  if (url.pathname === "/v1/presence/state" || url.pathname === "/v1/presence/submit-together") {
    if (!deps.presenceBus) { json(response, 503, { error: "presence_bus_unavailable" }); return true; }
    try {
      if (method === "GET" && url.pathname === "/v1/presence/state") {
        const resourceKind = url.searchParams.get("resourceKind");
        const resourceId = url.searchParams.get("resourceId")?.trim() ?? "";
        const viewerPrincipalId = url.searchParams.get("viewerPrincipalId")?.trim() || operatorActorId;
        if (!resourceId || (resourceKind !== "project" && resourceKind !== "session" && resourceKind !== "work" && resourceKind !== "show")) {
          json(response, 400, { error: "invalid_presence_query", message: "Provide ?resourceKind=<project|session|work|show>&resourceId=<id>." });
          return true;
        }
        json(response, 200, deps.presenceBus.snapshot({ viewerPrincipalId, resourceKind, resourceId }));
        return true;
      }
      if (method !== "POST") { notFound(response); return true; }
      if (denyRemoteMutation()) return true;
      if (forwardedNodeId) { json(response, 403, { error: "presence_local_only" }); return true; }
      const body = <T>() => readRequestBody<T>(request, { maxBytes: 128 * 1024 });
      if (method === "POST" && url.pathname === "/v1/presence/state") {
        json(response, 200, deps.presenceBus.publish(await body()));
        return true;
      }
      if (method === "POST" && url.pathname === "/v1/presence/submit-together") {
        const input = await body<Parameters<typeof deps.presenceBus.submitTogether>[0]>();
        if (!deps.followupQueueService) { json(response, 503, { error: "followup_queue_unavailable" }); return true; }
        const submitted = deps.presenceBus.submitTogether(input, deps.followupQueueService, operatorActorId);
        let dispatched = false;
        if (deps.drainSessionFollowupQueue && submitted.sessionId) {
          const drainOutcome = await deps.drainSessionFollowupQueue(submitted.sessionId, { onlyIfIdle: true });
          dispatched = drainOutcome.dispatched;
        }
        json(response, 200, { ...submitted, dispatched });
        return true;
      }
      await body();
      notFound(response);
    } catch (error) {
      if (error instanceof PresenceBusError) {
        json(response, error.status, { error: error.code, message: error.message, ...(error.extra ?? {}) });
        return true;
      }
      if (error instanceof FollowupQueueError) {
        json(response, error.status, { error: error.code, message: error.message });
        return true;
      }
      json(response, 500, { error: "presence_request_failed", message: error instanceof Error ? error.message.slice(0, 300) : "failed" });
    }
    return true;
  }

  if (url.pathname.startsWith("/v1/integrations/vercel-board/")) {
    if (!deps.vercelBoardService) { json(response, 503, { error: "vercel_board_unavailable" }); return true; }
    const board = deps.vercelBoardService;
    try {
      if (method === "GET" && url.pathname === "/v1/integrations/vercel-board/status") {
        json(response, 200, { connections: await board.status(url.searchParams.get("connection") ?? undefined) });
        return true;
      }
      if (method === "GET" && url.pathname === "/v1/integrations/vercel-board/dispatcher") {
        const connectionId = url.searchParams.get("connection") ?? "";
        const explain = url.searchParams.get("explain");
        // Explaining reads one task from the board and decides it; it never claims.
        json(response, 200, explain !== null ? await board.runDispatcher({ connectionId, actorId: "", explain }) : await board.dispatcherStatus(connectionId));
        return true;
      }
      const number = (name: string) => { const raw = url.searchParams.get(name); return raw === null || !/^\d+$/.test(raw) ? undefined : Number(raw); };
      const resolveBoardActors = async (connectionId: string, payload: { messages?: import("@openscout/protocol").VercelBoardMirroredMessage[]; handoffs?: import("@openscout/protocol").VercelBoardHandoff[] }) => {
        const snapshot = currentAttributionSnapshot();
        const peekEndpoints = runtime.peek?.()?.endpoints ?? snapshot.endpoints;
        const conn = (await board.status(connectionId).catch(() => []))[0];
        const catalog = buildActorIdentityCatalog({
          agents: snapshot.agents,
          endpoints: peekEndpoints,
          nodes: snapshot.nodes,
          rosterTags: agentRosterService?.tags(),
          localNodeId: nodeId,
          operatorId: "operator",
        });
        return resolveVercelBoardActors(
          payload,
          {
            operatorPrincipal: conn?.principal ?? "",
            custodianProfile: conn?.profile ?? "scout",
            operatorId: "operator",
          },
          catalog,
        );
      };
      if (method === "GET" && url.pathname === "/v1/integrations/vercel-board/messages") {
        const connectionId = url.searchParams.get("connection") ?? "";
        const result = await board.messages({ connectionId, channel: url.searchParams.get("channel") ?? "", limit: number("limit"), board: url.searchParams.get("board") ?? undefined });
        const resolvedActors = await resolveBoardActors(result.connectionId, { messages: result.messages });
        json(response, 200, { ...result, resolvedActors });
        return true;
      }
      if (method === "GET" && url.pathname === "/v1/integrations/vercel-board/boards") {
        json(response, 200, await board.boards({ connectionId: url.searchParams.get("connection") ?? "", fresh: url.searchParams.get("fresh") === "1" }));
        return true;
      }
      if (method === "GET" && url.pathname === "/v1/integrations/vercel-board/handoffs") {
        const context = request.transportContext;
        const includeScoutResult = Boolean(context && context.transport !== "remote" && !context.peer && !context.guest && !forwardedNodeId);
        const connectionId = url.searchParams.get("connection") ?? "";
        const result = await board.handoffs({ connectionId, taskId: url.searchParams.get("task") ?? undefined, since: number("since"), limit: number("limit"), includeScoutResult });
        const resolvedActors = await resolveBoardActors(result.connectionId, { handoffs: result.handoffs });
        json(response, 200, { ...result, resolvedActors });
        return true;
      }
      if (method !== "POST") { notFound(response); return true; }
      // Board credentials and claim tokens stay on the host that holds them: no remote mutation, no forwarding.
      if (denyRemoteMutation()) return true;
      if (forwardedNodeId) { json(response, 403, { error: "vercel_board_local_only" }); return true; }
      const body = <T>() => readRequestBody<T>(request, { maxBytes: 256 * 1024 });
      if (method === "POST" && url.pathname === "/v1/integrations/vercel-board/connect") { json(response, 200, await board.connect(await body())); return true; }
      if (method === "POST" && url.pathname === "/v1/integrations/vercel-board/follow") { json(response, 200, await board.followChannel(await body())); return true; }
      if (method === "POST" && url.pathname === "/v1/integrations/vercel-board/claim") { json(response, 200, await board.claim(await body())); return true; }
      if (method === "POST" && url.pathname === "/v1/integrations/vercel-board/dispatcher") { json(response, 200, await board.setDispatch(await body())); return true; }
      if (method === "POST" && url.pathname === "/v1/integrations/vercel-board/dispatcher/run") { json(response, 200, await board.runDispatcher(await body())); return true; }
      if (method === "POST" && url.pathname === "/v1/integrations/vercel-board/plan") { json(response, 200, await board.plan(await body())); return true; }
      if (method === "POST" && url.pathname === "/v1/integrations/vercel-board/lead") { json(response, 200, await board.setLead(await body())); return true; }
      if (method === "POST" && url.pathname === "/v1/integrations/vercel-board/promote") { json(response, 200, await board.promote(await body())); return true; }
      if (method === "POST" && url.pathname === "/v1/integrations/vercel-board/roles") { json(response, 200, await board.declareRole(await body())); return true; }
      await body();
      notFound(response);
    } catch (error) {
      // Only service error codes and messages cross this boundary; credentials and tokens never do.
      if (error instanceof VercelBoardServiceError) { json(response, error.status, { error: error.code, message: error.message, ...(error.fix ? { fix: error.fix } : {}) }); return true; }
      if (error instanceof VercelBoardConnectionError) { json(response, 400, { error: error.code, message: error.message, ...(error.fix ? { fix: error.fix } : {}) }); return true; }
      if (error instanceof VercelBoardReadOnlyError) { json(response, 403, { error: error.code, message: error.message, ...(error.hint ? { fix: error.hint } : {}) }); return true; }
      json(response, 500, { error: "vercel_board_request_failed", message: error instanceof Error ? error.message.slice(0, 300) : "failed" });
    }
    return true;
  }

  return false;
}

export async function handleManualReviewRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method, attributedActorId } = ctx;
  const {
    brokerService,
    manualReviewOccurrences,
    manualReviewDispatch,
    manualReviewBoard,
    manualReviewBoardTickets,
    currentAttributionSnapshot,
  } = ctx.services;

  // Recording, lookup and dispatch share one boundary: a verified caller on this machine.
  if (url.pathname === "/v1/manual-review/occurrences" || url.pathname === "/v1/manual-review/dispatches") {
    const context = request.transportContext;
    if (!context || !["loopback", "unix-socket"].includes(context.transport) || context.guest
      || request.headers.origin !== undefined || request.headers["x-openscout-forwarded-node-id"] !== undefined) {
      json(response, 403, { error: "local_only" });
      return true;
    }
  }

  if (method === "GET" && url.pathname === "/v1/manual-review/occurrences") {
    if (isManualReviewBoardScope(url.searchParams.get("scope")) && !isLocalReviewOperator(request)) {
      json(response, 403, { error: "operator_only", detail: "Open Board review runs as the local operator." });
      return true;
    }
    try {
      const occurrence = manualReviewOccurrences.lookup({
        scope: url.searchParams.get("scope") ?? "",
        requestId: url.searchParams.get("requestId") ?? "",
      });
      if (occurrence) json(response, 200, { occurrence });
      else json(response, 404, { error: "not_found", detail: "no manual review occurrence is recorded for this scope and request ID" });
    } catch (error) {
      if (error instanceof ManualReviewOccurrenceError) json(response, error.status, error.body);
      else badRequest(response, error);
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/manual-review/occurrences") {
    try {
      const body = await readRequestBody<ManualReviewOccurrenceRequest>(request, { maxBytes: 16 * 1024 });
      // A Board review run is recorded by its own entry point, which reads the
      // pins itself. This one takes them from the caller, so it may not write
      // that scope or state a routine pin.
      if (isManualReviewBoardScope(body?.scope) || body?.routine !== undefined) {
        json(response, 403, manualReviewBoardScopeReserved);
        return true;
      }
      json(response, 200, await manualReviewOccurrences.record({
        ...body,
        requestedById: attributedActorId(body?.requestedById ?? "operator"),
      }));
    } catch (error) {
      if (error instanceof ManualReviewOccurrenceError) json(response, error.status, error.body);
      else badRequest(response, error);
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/manual-review/dispatches") {
    try {
      const body = await readRequestBody<ManualReviewDispatchRequest>(request, { maxBytes: 16 * 1024 });
      // The reviewer of a Board review run is its routine's. A caller does not choose it here.
      if (isManualReviewBoardScope(body?.scope)) {
        json(response, 403, manualReviewBoardScopeReserved);
        return true;
      }
      // The same attribution as an ask sent through /v1/deliver. The first
      // admitted caller's is pinned, and the ask is sent as that principal.
      const attribution = brokerAttributionFor({ claimedActorId: body?.requestedById ?? "operator",
        context: request.transportContext, personActorIds: brokerPersonActorIds(currentAttributionSnapshot()) });
      // A protected identity is written as only by its claim holder. That holds
      // for the caller before a target is pinned, and for the pinned principal
      // when a later caller's retry delivers the ask.
      const claims = brokerService.assistantClaims;
      const dispatch = () => manualReviewDispatch.dispatch(
        { scope: body?.scope, requestId: body?.requestId, target: body?.target, attribution },
        claims ? { admitAsk: (actorId, deliver) => claims.admit(actorId, deliver) } : {},
      );
      json(response, 200, await (claims ? claims.admit(attribution.actorId, dispatch) : dispatch()));
    } catch (error) {
      if (error instanceof ManualReviewDispatchError) json(response, error.status, error.body);
      else badRequest(response, error);
    }
    return true;
  }

  if (url.pathname === "/v1/manual-review/board-routines" || url.pathname === "/v1/manual-review/board-preview"
    || url.pathname === "/v1/manual-review/board-runs" || url.pathname === "/v1/manual-review/board-ticket"
    || url.pathname === "/v1/manual-review/board-accept") {
    // A routine grants a read of the board and a reviewer to start, so every
    // one of these routes is the operator's: a caller on this machine whose
    // request carried the local operator proof. This is decided before the
    // body is read and before anything reaches the board.
    const context = request.transportContext;
    if (!isLocalReviewOperator(request)) {
      json(response, 403, { error: "operator_only", detail: "Board review routines are read, saved and run by the verified operator on this machine." });
      return true;
    }
    if (!manualReviewBoard) {
      json(response, 503, { error: "manual_review_board_unavailable", detail: "This runtime does not serve Board review routines." });
      return true;
    }
    try {
      if (method === "GET" && url.pathname === "/v1/manual-review/board-ticket") {
        if (!manualReviewBoardTickets) { notFound(response); return true; }
        json(response, 200, manualReviewBoardTickets.read(url.searchParams.get("workId") ?? ""));
        return true;
      }
      if (method === "GET" && url.pathname === "/v1/manual-review/board-routines") {
        json(response, 200, { routines: manualReviewBoard.list({
          connectionId: url.searchParams.get("connectionId") || undefined,
          channel: url.searchParams.get("channel") || undefined,
        }) });
        return true;
      }
      if (method !== "POST") { notFound(response); return true; }
      const body = await readRequestBody<Record<string, unknown>>(request, { maxBytes: 16 * 1024 });
      const attribution = brokerAttributionFor({ claimedActorId: "operator",
        context, personActorIds: brokerPersonActorIds(currentAttributionSnapshot()) });
      if (method === "POST" && url.pathname === "/v1/manual-review/board-accept") {
        if (!manualReviewBoardTickets) { notFound(response); return true; }
        json(response, 200, await manualReviewBoardTickets.accept(typeof body?.workId === "string" ? body.workId : "", attribution));
        return true;
      }
      if (url.pathname === "/v1/manual-review/board-ticket") { notFound(response); return true; }
      if (method === "POST" && url.pathname === "/v1/manual-review/board-routines") {
        json(response, 200, await manualReviewBoard.save(body as unknown as ManualReviewBoardRoutineSaveRequest, attribution));
        return true;
      }
      if (method === "POST" && url.pathname === "/v1/manual-review/board-preview") {
        json(response, 200, await manualReviewBoard.preview(body as unknown as ManualReviewBoardPreviewRequest));
        return true;
      }
      if (method === "POST" && url.pathname === "/v1/manual-review/board-runs") {
        const claims = brokerService.assistantClaims;
        const run = () => manualReviewBoard.run(
          body as unknown as ManualReviewBoardRunRequest,
          attribution,
          claims ? { admitAsk: (actorId, deliver) => claims.admit(actorId, deliver) } : {},
        );
        json(response, 200, await (claims ? claims.admit(attribution.actorId, run) : run()));
        return true;
      }
      notFound(response);
    } catch (error) {
      if (error instanceof ManualReviewBoardError || error instanceof ManualReviewOccurrenceError || error instanceof ManualReviewDispatchError) {
        json(response, error.status, error.body);
      } else badRequest(response, error);
    }
    return true;
  }

  return false;
}
