/** Work lifecycles, runs, sweeps, boards, derived records, roles and missions. */
import { BOARD_FILTERS, SCOUT_WATCHER_ROLE_ID } from "@openscout/protocol";
import type {
  DerivedWriteRequest,
  WorkClaimRequest,
  WorkHandoffRequest,
  WorkLifecycle,
  WorkMoveRequest,
  WorkPlanMode,
  WorkPlanSpec,
  WorkReviewRequest,
  WorkSwarmPlanRequest,
  WorkTaskCheckpointRequest,
  WorkUpdateRequest,
} from "@openscout/protocol";
import { SCHEDULE_PAGE_SIZE } from "./work-evidence.js";
import { RoleSlotError } from "./role-slots-store.js";
import { RolePassError } from "./role-pass-scheduler.js";
import { WatchSetupError } from "./watch-setup.js";
import {
  brokerAppendMissionLog,
  brokerAssignRole,
  brokerListMissionLog,
  brokerListRoleAssignments,
  brokerReadRoleSlots,
  brokerRevokeRole,
  brokerRolesCatalog,
  brokerWriteRoleSlot,
  parseRoleScope,
  roleSlotBoardCards,
} from "./broker-roles-http.js";
import {
  brokerAttributionFor,
  brokerAttributionFromMetadata,
  brokerPersonActorIds,
} from "./broker-attribution.js";
import {
  assertValidCollaborationRecordCursor,
  parseCollaborationEventCursorParams,
  parseCollaborationRecordCursorParams,
  parseScoutDispatchListParams,
} from "./broker-api.js";
import { json, parseLimit, readRequestBody, senderUnverified } from "./broker-http-helpers.js";
import { WorkLifecycleError } from "./broker-work-lifecycles.js";
import type { RecordBrokerSweepEvidenceRequest, StartBrokerSweepRequest } from "./broker-work-sweeps.js";
import { WorkClaimConflictError } from "./broker-work-claims.js";
import { workSessionActors } from "./broker-handoff-target.js";
import { WorkHandoffConflictError } from "./broker-work-handoff.js";
import { WorkSwarmError } from "./broker-board-swarm.js";
import { WorkUpdateConflictError } from "./broker-work-update.js";
import { DerivedRecordError } from "./broker-derived-records.js";
import type { BrokerRouteContext } from "./broker-http-route-context.js";
import { badRequest } from "./broker-http-route-helpers.js";

export async function handleWorkRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method, attributedActorId } = ctx;
  const { deps, journal, brokerService, requestReceipts, currentAttributionSnapshot } = ctx.services;

  if (method === "POST" && url.pathname === "/v1/work/retry" && deps.workRetry) {
    try { json(response, 200, await deps.workRetry.retry(await readRequestBody<import("@openscout/protocol").WorkRetryRequest>(request, { maxBytes: 16 * 1024 }))); }
    catch (error) {
      if (error instanceof WorkLifecycleError) json(response, error.status, { error: error.message });
      else badRequest(response, error);
    }
    return true;
    }

  if (deps.derivedRecords && (url.pathname === "/v1/derived" || url.pathname === "/v1/derived/pending")) {
    const derived = deps.derivedRecords;
    try {
      if (method === "GET" && url.pathname === "/v1/derived/pending") {
        json(response, 200, { pending: derived.pending({ limit: parseLimit(url) }) });
        return true;
      }
      if (method === "GET" && url.pathname === "/v1/derived") {
        json(response, 200, derived.read({
          workId: url.searchParams.get("workId") ?? "",
          kind: url.searchParams.get("kind") ?? "",
          producerVersion: url.searchParams.get("producerVersion") ?? undefined,
        }));
        return true;
      }
      if (method === "POST" && url.pathname === "/v1/derived") {
        json(response, 200, await derived.write(await readRequestBody<DerivedWriteRequest>(request, { maxBytes: 64 * 1024 })));
        return true;
      }
    } catch (error) {
      if (error instanceof DerivedRecordError) json(response, error.status, { error: error.message });
      else badRequest(response, error);
      return true;
    }
  }

  const boardMatch = method === "GET" ? url.pathname.match(/^\/v1\/boards\/([^/]+)$/) : null;
  if (deps.boards && (boardMatch || (method === "GET" && url.pathname === "/v1/boards"))) {
    try {
      if (!boardMatch) {
        json(response, 200, deps.boards.list());
        return true;
      }
      const closedSince = Number(url.searchParams.get("closedSince"));
      const filter = BOARD_FILTERS.find(value => value === url.searchParams.get("filter"));
      if (url.searchParams.has("filter") && !filter) throw new WorkLifecycleError(400, "Unknown board filter.");
      json(response, 200, deps.boards.read(decodeURIComponent(boardMatch[1]!), {
        filter,
        closedSince: Number.isFinite(closedSince) && closedSince > 0 ? closedSince : undefined,
        ...(url.searchParams.has("perColumn") && { perColumn: Number(url.searchParams.get("perColumn")) }),
        ...(url.searchParams.has("column") && { column: url.searchParams.get("column")! }),
        ...(url.searchParams.has("cursor") && { cursor: url.searchParams.get("cursor")! }),
        ...((url.searchParams.get("includeDormant") === "1" || url.searchParams.get("includeDormant") === "true") && { includeDormant: true }),
        limit: parseLimit(url),
      }));
    } catch (error) {
      if (error instanceof WorkLifecycleError) json(response, error.status, { error: error.message });
      else badRequest(response, error);
    }
    return true;
  }

  if (deps.workOrchestrator) {
    const orchestrator = deps.workOrchestrator;
    if (method === "POST" && url.pathname === "/v1/work/start") {
      try {
        const body = await readRequestBody<WorkPlanSpec>(request, { maxBytes: 256 * 1024 });
        const attribution = brokerAttributionFor({ claimedActorId: body.requesterId, context: request.transportContext,
          personActorIds: brokerPersonActorIds(currentAttributionSnapshot()) });
        const result = await orchestrator.start({ ...body, requesterId: attribution.actorId });
        json(response, 200, result);
      } catch (error) {
        if (senderUnverified(response, error)) return true;
        const status = (error as { status?: number } | null)?.status;
        if (typeof status === "number" && status >= 400 && status < 600) {
          const code = (error as { code?: string } | null)?.code;
          json(response, status, {
            error: error instanceof Error ? error.message : String(error),
            ...(code ? { code } : {}),
          });
        } else {
          badRequest(response, error);
        }
      }
      return true;
    }

    if (method === "GET" && url.pathname === "/v1/work/runs" && url.searchParams.get("projection") === "schedules") {
      if (ctx.localCallerRefused() || ctx.access.restricted()
        || (ctx.access.principal?.kind !== "local_process" && ctx.access.principal?.kind !== "local_operator")) {
        json(response, 403, { error: "local_schedule_projection_only" });
        return true;
      }
      const ids = url.searchParams.getAll("runId").map(id => id.trim());
      if (!ids.length || ids.length > SCHEDULE_PAGE_SIZE || ids.some(id => !id)) {
        json(response, 400, { error: "invalid_schedule_page", max: SCHEDULE_PAGE_SIZE });
        return true;
      }
      // There is no await between the stamp and the two indexed reads.
      const head = orchestrator.scheduleHead;
      response.setHeader?.("Cache-Control", "no-store");
      json(response, 200, {
        revision: head?.stamp(), heartbeatMs: head?.heartbeatMs,
        schedules: orchestrator.schedules([...new Set(ids)]),
      });
      return true;
    }

    if (method === "GET" && url.pathname === "/v1/work/runs") {
      try {
        const state = url.searchParams.get("state")?.trim() as "active" | "paused" | "completed" | "partial" | "failed" | "cancelled" | undefined;
        const mode = url.searchParams.get("mode")?.trim() as WorkPlanMode | undefined;
        json(response, 200, { runs: orchestrator.list({ state, mode }) });
      } catch (error) {
        badRequest(response, error);
      }
      return true;
    }

    const runDetailMatch = /^\/v1\/work\/runs\/([^/]+)$/.exec(url.pathname);
    if (method === "GET" && runDetailMatch) {
      try {
        const runId = decodeURIComponent(runDetailMatch[1]!);
        if (url.searchParams.has("usage")) {
          if (url.searchParams.get("usage") !== "1") throw new Error("Expected usage=1.");
          if (!brokerService.budget) {
            json(response, 503, { error: "Usage ledger unavailable." });
            return true;
          }
          const usage = await brokerService.budget({ kind: "workRun", id: runId });
          json(response, usage ? 200 : 404, usage ?? { error: "Work plan not found." });
          return true;
        }
        const detail = await orchestrator.reconcileRun(runId);
        if (!detail) {
          json(response, 404, { error: `No work run found for "${runId}".` });
          return true;
        }
        json(response, 200, detail);
      } catch (error) {
        badRequest(response, error);
      }
      return true;
    }

    const cancelMatch = /^\/v1\/work\/([^/]+)\/cancel$/.exec(url.pathname);
    if (method === "POST" && cancelMatch) {
      try {
        const id = decodeURIComponent(cancelMatch[1]!);
        const body = await readRequestBody<{ reason?: unknown }>(request, {
          maxBytes: 16 * 1024,
        });
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
          json(response, 400, { error: "Cancel body must be a JSON object." });
          return true;
        }
        if (body.reason !== undefined && typeof body.reason !== "string") {
          json(response, 400, { error: "Cancel reason must be a string." });
          return true;
        }
        const reason = typeof body.reason === "string" ? body.reason : undefined;
        const result = await orchestrator.cancel(id, reason);
        json(response, 200, result);
      } catch (error) {
        const status = (error as { status?: number } | null)?.status;
        if (typeof status === "number" && status >= 400 && status < 600) {
          const code = (error as { code?: string } | null)?.code;
          json(response, status, {
            error: error instanceof Error ? error.message : String(error),
            ...(code ? { code } : {}),
          });
        } else {
          badRequest(response, error);
        }
      }
      return true;
    }

    // Operator commands on a running swarm: pause, resume, and member changes.
    const runCommandMatch = /^\/v1\/work\/([^/]+)\/(pause|resume|workers)$/.exec(url.pathname)
      ?? /^\/v1\/work\/([^/]+)\/workers\/(\d+)\/(cancel|reassign)$/.exec(url.pathname);
    if (method === "POST" && runCommandMatch) {
      const sendCommandError = (error: unknown) => {
        if (senderUnverified(response, error)) return;
        const status = (error as { status?: number } | null)?.status;
        if (typeof status === "number" && status >= 400 && status < 600) {
          const code = (error as { code?: string } | null)?.code;
          json(response, status, {
            error: error instanceof Error ? error.message : String(error),
            ...(code ? { code } : {}),
          });
        } else {
          badRequest(response, error);
        }
      };
      try {
        const id = decodeURIComponent(runCommandMatch[1]!);
        const body = await readRequestBody<Record<string, unknown>>(request, { maxBytes: 64 * 1024 });
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
          json(response, 400, { error: "Command body must be a JSON object." });
          return true;
        }
        for (const key of ["reason", "worker", "item", "note", "requestId", "requesterId"] as const) {
          if (body[key] !== undefined && typeof body[key] !== "string") {
            json(response, 400, { error: `${key} must be a string.` });
            return true;
          }
        }
        const text = (key: string) => (typeof body[key] === "string" ? (body[key] as string) : undefined);
        const attribution = brokerAttributionFor({ claimedActorId: text("requesterId"), context: request.transportContext,
          personActorIds: brokerPersonActorIds(currentAttributionSnapshot()) });
        const actorId = attribution.actorId;
        const verb = runCommandMatch.length === 4 ? runCommandMatch[3]! : runCommandMatch[2]!;
        const index = runCommandMatch.length === 4 ? Number(runCommandMatch[2]) : -1;
        let result: unknown;
        if (verb === "pause") {
          result = await orchestrator.pause(id, { reason: text("reason"), actorId });
        } else if (verb === "resume") {
          result = await orchestrator.resume(id, { actorId });
        } else if (verb === "workers") {
          result = await orchestrator.addWorker(id, {
            worker: text("worker"), item: text("item"), requestId: text("requestId"), actorId,
          });
        } else if (verb === "cancel") {
          result = await orchestrator.removeWorker(id, index, {
            reason: text("reason"), requestId: text("requestId"), actorId,
          });
        } else {
          const worker = text("worker");
          if (!worker?.trim()) {
            json(response, 400, { error: "worker is required.", code: "missing_worker" });
            return true;
          }
          result = await orchestrator.reassignWorker(id, index, {
            worker, note: text("note"), requestId: text("requestId"), actorId,
          });
        }
        json(response, 200, result);
      } catch (error) {
        sendCommandError(error);
      }
      return true;
    }
  }

  if (deps.workSweeps && (url.pathname === "/v1/work/sweeps" || url.pathname.startsWith("/v1/work/sweeps/"))) {
    const sweeps = deps.workSweeps;
    try {
      if (method === "GET" && url.pathname === "/v1/work/sweeps") {
        const connectionId = url.searchParams.get("connectionId")?.trim() || undefined;
        const state = url.searchParams.get("state")?.trim() as "active" | "paused" | "completed" | "cancelled" | undefined;
        json(response, 200, { sweeps: sweeps.list({ connectionId, state }) });
        return true;
      }
      if (method === "POST" && url.pathname === "/v1/work/sweeps") {
        const body = await readRequestBody<StartBrokerSweepRequest>(request, { maxBytes: 128 * 1024 });
        json(response, 200, sweeps.start(body));
        return true;
      }
      const match = /^\/v1\/work\/sweeps\/([^/]+?)(?:\/(approve|revision|evidence))?$/.exec(url.pathname);
      if (match) {
        const runId = decodeURIComponent(match[1]!);
        const action = match[2];
        if (method === "GET" && !action) {
          const detail = sweeps.detail(runId);
          if (!detail) {
            json(response, 404, { error: `No sweep run ${runId}.` });
            return true;
          }
          json(response, 200, detail);
          return true;
        }
        if (method === "POST" && action === "evidence") {
          const body = await readRequestBody<RecordBrokerSweepEvidenceRequest>(request, { maxBytes: 64 * 1024 });
          json(response, 200, { evidence: sweeps.recordEvidence(runId, body) });
          return true;
        }
        if (method === "POST" && action === "approve") {
          const body = await readRequestBody<{
            pageKey: string;
            round: number;
            proofKind?: string;
            expectedProofSha256: string;
            decidedBy?: string;
            note?: string;
            directionSummary?: string;
            direction?: { ref: string; sha256: string; summary?: string; metadata?: Record<string, unknown> };
          }>(request, { maxBytes: 64 * 1024 });
          const result = sweeps.approve(runId, {
            ...body,
            decidedBy: body.decidedBy?.trim() || "operator",
          });
          json(response, result.status === "stale" ? 409 : 200, result);
          return true;
        }
        if (method === "POST" && action === "revision") {
          const body = await readRequestBody<{
            pageKey: string;
            round: number;
            proofKind?: string;
            expectedProofSha256: string;
            decidedBy?: string;
            note: string;
          }>(request, { maxBytes: 64 * 1024 });
          const result = sweeps.requestRevision(runId, {
            ...body,
            decidedBy: body.decidedBy?.trim() || "operator",
          });
          json(response, result.status === "revision_requested" ? 200 : 409, result);
          return true;
        }
      }
    } catch (error) {
      const status = (error as { status?: number } | null)?.status;
      if (typeof status === "number" && status >= 400 && status < 600) {
        json(response, status, { error: error instanceof Error ? error.message : String(error) });
      } else {
        badRequest(response, error);
      }
      return true;
    }
  }

  if (deps.workLifecycles && url.pathname.startsWith("/v1/work/")) {
    const work = deps.workLifecycles;
    try {
      if (method === "GET" && url.pathname === "/v1/work/lifecycles") {
        const workId = url.searchParams.get("workId")?.trim();
        json(response, 200, { lifecycles: work.lifecycles(), ...(workId ? { position: work.position(workId) } : {}) });
        return true;
      }
      if (method === "POST" && url.pathname === "/v1/work/lifecycles") {
        json(response, 200, work.saveLifecycle(await readRequestBody<WorkLifecycle>(request, { maxBytes: 256 * 1024 })));
        return true;
      }
      if (method === "GET" && url.pathname === "/v1/work/board") {
        const closedSince = Number(url.searchParams.get("closedSince"));
        json(response, 200, work.board({
          lifecycleId: url.searchParams.get("lifecycleId") ?? undefined,
          closedSince: Number.isFinite(closedSince) && closedSince > 0 ? closedSince : undefined,
          limit: parseLimit(url),
        }));
        return true;
      }
      if (method === "GET" && url.pathname === "/v1/work/moves") {
        json(response, 200, { moves: work.moves({ workId: url.searchParams.get("workId") ?? undefined, limit: parseLimit(url) }) });
        return true;
      }
      if (method === "POST" && url.pathname === "/v1/work/move") {
        const body = await readRequestBody<WorkMoveRequest>(request, { maxBytes: 64 * 1024 });
        const snapshot = currentAttributionSnapshot();
        const parent = brokerAttributionFromMetadata(snapshot.collaborationRecords?.[body.workId]?.metadata);
        const attribution = brokerAttributionFor({ claimedActorId: body.actorId, context: request.transportContext,
          personActorIds: brokerPersonActorIds(snapshot), parent });
        json(response, 200, await work.move({ ...body, actorId: attribution.actorId, attribution }));
        return true;
      }
      if (method === "POST" && url.pathname === "/v1/work/review") {
        const body = await readRequestBody<WorkReviewRequest>(request, { maxBytes: 64 * 1024 });
        const snapshot = currentAttributionSnapshot();
        const parent = brokerAttributionFromMetadata(snapshot.collaborationRecords?.[body.workId]?.metadata);
        const attribution = brokerAttributionFor({ claimedActorId: body.actorId, context: request.transportContext,
          personActorIds: brokerPersonActorIds(snapshot), parent });
        json(response, 200, await work.review({ ...body, actorId: attribution.actorId, attribution }));
        return true;
      }
      if (method === "POST" && url.pathname === "/v1/work/claim") {
        const body = await readRequestBody<WorkClaimRequest>(request, { maxBytes: 16 * 1024 });
        const attribution = brokerAttributionFor({ claimedActorId: body.actorId, context: request.transportContext,
          personActorIds: brokerPersonActorIds(currentAttributionSnapshot()), unverifiedPeer: url.pathname.startsWith("/v1/mesh/") });
        json(response, 200, await work.claim({ ...body, actorId: attribution.actorId }));
        return true;
      }
      if (method === "GET" && url.pathname === "/v1/work/session-actor") {
        if (ctx.localCallerRefused()) { json(response, 403, { error: "forbidden" }); return true; }
        const harness = url.searchParams.get("harness")?.trim(), sessionId = url.searchParams.get("sessionId")?.trim();
        if (!harness || !sessionId || harness.length > 64 || sessionId.length > 512) {
          json(response, 400, { error: "Supply the calling harness and its native session id." });
          return true;
        }
        const workId = url.searchParams.get("workId")?.trim(), leaseGeneration = Number(url.searchParams.get("leaseGeneration"));
        const lease = workId && workId.length <= 256 && Number.isSafeInteger(leaseGeneration) && leaseGeneration > 0
          ? { workId, leaseGeneration } : undefined;
        const actors = workSessionActors(currentAttributionSnapshot(), ctx.services.nodeId, harness, sessionId, lease);
        if (actors.size > 1) json(response, 409, { error: "Several agents match this session. Specify the work sender explicitly." });
        else json(response, 200, { actorId: actors.values().next().value ?? null });
        return true;
      }
      if (deps.workHandoffs && method === "GET" && url.pathname === "/v1/work/handoff") {
        if (ctx.localCallerRefused()) { json(response, 403, { error: "forbidden" }); return true; }
        const workId = url.searchParams.get("workId")?.trim();
        const actorId = url.searchParams.get("actorId")?.trim() || undefined;
        json(response, 200, workId
          ? deps.workHandoffs.view({ workId, actorId, query: url.searchParams.get("q")?.trim() || undefined })
          : deps.workHandoffs.list(actorId));
        return true;
      }
      if (deps.workHandoffs && method === "POST" && url.pathname === "/v1/work/handoff") {
        if (ctx.localCallerRefused()) { json(response, 403, { error: "forbidden" }); return true; }
        const body = await readRequestBody<WorkHandoffRequest>(request, { maxBytes: 16 * 1024 });
        const snapshot = currentAttributionSnapshot();
        const parent = brokerAttributionFromMetadata(snapshot.collaborationRecords?.[body.workId]?.metadata);
        const attribution = brokerAttributionFor({ claimedActorId: body.actorId, context: request.transportContext,
          personActorIds: brokerPersonActorIds(snapshot), parent });
        json(response, 200, await deps.workHandoffs.apply({ ...body, actorId: attribution.actorId, attribution }));
        return true;
      }
      if (method === "GET" && url.pathname === "/v1/work/plan") {
        json(response, 200, work.swarmStatus(url.searchParams.get("workId")?.trim() ?? ""));
        return true;
      }
      if (method === "POST" && url.pathname === "/v1/work/plan") {
        const body = await readRequestBody<WorkSwarmPlanRequest>(request, { maxBytes: 256 * 1024 });
        json(response, 200, await work.planSwarm({ ...body, actorId: attributedActorId(body.actorId) }));
        return true;
      }
      if (method === "GET" && url.pathname === "/v1/work/checkpoint") {
        if (ctx.localCallerRefused()) { json(response, 403, { error: "forbidden" }); return true; }
        json(response, 200, work.verification(url.searchParams.get("workId")?.trim() ?? "",
          url.searchParams.get("checkpointId")?.trim() || undefined));
        return true;
      }
      if (method === "POST" && url.pathname === "/v1/work/checkpoint") {
        const body = await readRequestBody<WorkTaskCheckpointRequest>(request, { maxBytes: 256 * 1024 });
        json(response, 200, await work.checkpoint({ ...body, actorId: attributedActorId(body.actorId) }));
        return true;
      }
      if (method === "POST" && url.pathname === "/v1/work/update") {
        const body = await readRequestBody<WorkUpdateRequest>(request, { maxBytes: 64 * 1024 });
        const snapshot = currentAttributionSnapshot();
        const parent = brokerAttributionFromMetadata(snapshot.collaborationRecords?.[body.workId]?.metadata);
        const attribution = brokerAttributionFor({ claimedActorId: body.actorId, context: request.transportContext,
          personActorIds: brokerPersonActorIds(snapshot), parent });
        json(response, 200, await work.update({ ...body, actorId: attribution.actorId, attribution }, { requestReceipts }));
        return true;
      }
    } catch (error) {
      if (error instanceof WorkClaimConflictError) json(response, error.status, error.conflict);
      else if (error instanceof WorkHandoffConflictError) json(response, error.status, error.conflict);
      else if (error instanceof WorkUpdateConflictError) json(response, error.status, error.conflict);
      else if (error instanceof WorkSwarmError) {
        json(response, error.status, { error: error.message, ...(error.code ? { code: error.code } : {}) });
      }
      else if (error instanceof WorkLifecycleError) json(response, error.status, { error: error.message });
      else if (error instanceof Error && error.message === "request id already assigned to different content") {
        json(response, 409, { error: error.message, code: "request_id_conflict" });
      }
      else badRequest(response, error);
      return true;
    }
  }

  if (method === "GET" && url.pathname === "/v1/collaboration/records") {
    try {
      const cursor = parseCollaborationRecordCursorParams(url.searchParams);
      assertValidCollaborationRecordCursor(cursor);
      json(response, 200, await brokerService.readCollaborationRecords?.({
        conversationId: url.searchParams.get("conversationId") ?? undefined,
        includeThreads: url.searchParams.get("includeThreads") === "true",
        ...cursor,
        limit: parseLimit(url),
        kind: url.searchParams.get("kind") ?? undefined,
        state: url.searchParams.get("state") ?? undefined,
        ownerId: url.searchParams.get("ownerId") ?? undefined,
        nextMoveOwnerId: url.searchParams.get("nextMoveOwnerId") ?? undefined,
      }));
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  // Asks with no invocation (unknown, ambiguous or unavailable targets) exist only here.
  if (method === "GET" && url.pathname === "/v1/dispatches") {
    try {
      json(response, 200, { dispatches: journal.listScoutDispatches(parseScoutDispatchListParams(url.searchParams)) });
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/collaboration/events") {
    try {
      json(response, 200, await brokerService.readCollaborationEvents?.({
        limit: parseLimit(url),
        recordId: url.searchParams.get("recordId") ?? undefined,
        ...parseCollaborationEventCursorParams(url.searchParams),
      }));
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  return false;
}

export async function handleRoleRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method, attributedActorId } = ctx;
  const { deps, roleStageRoutes } = ctx.services;

  // ── Scoped Eve roles & materialized views (local-only in v1) ──
  const isStrictLocalRoleRequest =
    request.transportContext?.transport !== "remote" &&
    !request.transportContext?.guest &&
    !request.transportContext?.peer &&
    !request.transportContext?.scoped &&
    !request.headers?.["x-openscout-forwarded-node-id"];

  if (method === "GET" && url.pathname === "/v1/scopes/match") {
    if (!isStrictLocalRoleRequest) {
      json(response, 403, { error: "forbidden" });
      return true;
    }
    const result = await roleStageRoutes.matchScopeQuery(url);
    json(response, result.status, result.body);
    return true;
  }

  const roleStageMatch = method === "GET"
    ? url.pathname.match(/^\/v1\/roles\/([^/]+)\/stage$/)
    : null;
  if (roleStageMatch) {
    if (!isStrictLocalRoleRequest) {
      json(response, 403, { error: "forbidden" });
      return true;
    }
    const slug = decodeURIComponent(roleStageMatch[1]!);
    const result = await roleStageRoutes.getRoleStage(slug, url);
    json(response, result.status, result.body);
    return true;
  }

  const roleMaterializeMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/roles\/([^/]+)\/materialize$/)
    : null;
  if (roleMaterializeMatch) {
    if (!isStrictLocalRoleRequest || request.headers?.origin) {
      json(response, 403, { error: "forbidden" });
      return true;
    }
    const slug = decodeURIComponent(roleMaterializeMatch[1]!);
    const body = await readRequestBody<{ force?: boolean; workspaceId?: string; viewerId?: string; cwd?: string }>(request).catch(() => ({}));
    const result = await roleStageRoutes.materializeRole(slug, body);
    json(response, result.status, result.body);
    return true;
  }

  const roleSeenMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/roles\/([^/]+)\/seen$/)
    : null;
  if (roleSeenMatch) {
    if (!isStrictLocalRoleRequest || request.headers?.origin) {
      json(response, 403, { error: "forbidden" });
      return true;
    }
    const slug = decodeURIComponent(roleSeenMatch[1]!);
    const body = await readRequestBody<{
      workspaceId?: string;
      viewerId?: string;
      generation?: number;
      seenItems?: Record<string, { kind: string; fingerprint: string }>;
    }>(request).catch(() => ({}));
    const result = await roleStageRoutes.markRoleSeen(slug, body);
    json(response, result.status, result.body);
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/roles/definitions") {
    if (!isStrictLocalRoleRequest) {
      json(response, 403, { error: "forbidden" });
      return true;
    }
    const result = await roleStageRoutes.listRoleDefinitions(url);
    json(response, result.status, result.body);
    return true;
  }

  const roleMemoryMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/roles\/([^/]+)\/memory$/)
    : null;
  if (roleMemoryMatch) {
    if (!isStrictLocalRoleRequest || request.headers?.origin) {
      json(response, 403, { error: "forbidden" });
      return true;
    }
    const slug = decodeURIComponent(roleMemoryMatch[1]!);
    const body = await readRequestBody<{
      action?: "put" | "pin" | "unpin" | "supersede" | "forget";
      workspaceId?: string;
      id?: string;
      title?: string;
      body?: string;
      scope?: string;
      facets?: string[];
      tags?: string[];
      pinned?: boolean;
      trust?: "explicit" | "receipt" | "inferred";
    }>(request).catch(() => ({}));
    const result = await roleStageRoutes.mutateRoleMemory(slug, body);
    json(response, result.status, result.body);
    return true;
  }

  const roleWakeMatch = method === "GET"
    ? url.pathname.match(/^\/v1\/roles\/([^/]+)\/wake$/)
    : null;
  if (roleWakeMatch) {
    if (!isStrictLocalRoleRequest) {
      json(response, 403, { error: "forbidden" });
      return true;
    }
    const slug = decodeURIComponent(roleWakeMatch[1]!);
    const result = await roleStageRoutes.wakeRole(slug, url);
    json(response, result.status, result.body);
    return true;
  }

  const rolePublishMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/roles\/([^/]+)\/publish$/)
    : null;
  if (rolePublishMatch) {
    if (!isStrictLocalRoleRequest || request.headers?.origin) {
      json(response, 403, { error: "forbidden" });
      return true;
    }
    const slug = decodeURIComponent(rolePublishMatch[1]!);
    const body = await readRequestBody<{
      workspaceId?: string;
      cwd?: string;
      payload?: Record<string, unknown>;
      workingState?: Record<string, unknown>;
      cluesForNextWake?: string[];
      citedRefs?: Array<{ kind: string; id: string; fingerprint: string }>;
      mode?: "agent" | "hybrid" | "script";
    }>(request).catch(() => ({}));
    const result = await roleStageRoutes.publishRole(slug, body);
    json(response, result.status, result.body);
    return true;
  }

  // ── Assigned roles + mission log (broker-canonical writer) ──
  if (method === "GET" && url.pathname === "/v1/roles/catalog") {
    json(response, 200, brokerRolesCatalog());
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/roles/assignments") {
    try {
      const db = deps.openRolesDb?.() ?? null;
      if (!db) {
        json(response, 503, { error: "roles_unavailable", detail: "control-plane roles store not open" });
        return true;
      }
      json(response, 200, brokerListRoleAssignments(db, {
        agentId: url.searchParams.get("agentId") ?? undefined,
        missionId: url.searchParams.get("missionId") ?? undefined,
        roleId: url.searchParams.get("roleId") ?? undefined,
        activeOnly: url.searchParams.get("activeOnly") !== "0"
          && url.searchParams.get("activeOnly") !== "false",
        includeStanding: url.searchParams.get("includeStanding") !== "0",
        limit: parseLimit(url),
      }));
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/roles/assignments") {
    try {
      const db = deps.openRolesDb?.() ?? null;
      if (!db) {
        json(response, 503, { error: "roles_unavailable", detail: "control-plane roles store not open" });
        return true;
      }
      const body = await readRequestBody<{
        roleId?: string;
        agentId?: string;
        scope?: { kind?: string; missionId?: string; projectRoot?: string };
        assignedById?: string;
        enforceSingleHolder?: boolean;
        enforceSingleOrchestrator?: boolean;
        metadata?: Record<string, unknown>;
        /** Watcher role: a setup name from crew.json, or a setup with overrides. */
        watch?: unknown;
        /** Watcher role on a mission: the project to watch, when the runtime does not know it. */
        projectRoot?: string;
        /** Watcher role: the project's crew.json declares it. */
        source?: string;
      }>(request);
      if (body.roleId?.trim() === SCOUT_WATCHER_ROLE_ID) {
        if (!deps.watchers) {
          json(response, 503, { error: "watchers_unavailable", detail: "watchers are not running" });
          return true;
        }
        json(response, 201, {
          assignment: await deps.watchers.attach({
            watch: body.watch,
            scope: parseRoleScope(body.scope ?? {}),
            projectRoot: body.projectRoot?.trim() || undefined,
            agentId: body.agentId,
            assignedById: attributedActorId(body.assignedById),
            enforceSingleHolder: body.enforceSingleHolder,
            ...(body.source === "crew" ? { source: "crew" as const } : {}),
          }),
        });
        return true;
      }
      if (body.watch !== undefined) throw new Error("watch belongs to the watcher role");
      if (!body.roleId?.trim() || !body.agentId?.trim()) {
        throw new Error("roleId and agentId are required");
      }
      const scope = parseRoleScope(body.scope ?? { kind: "agent" });
      json(response, 201, brokerAssignRole(db, {
        roleId: body.roleId.trim(),
        agentId: body.agentId.trim(),
        scope,
        assignedById: attributedActorId(body.assignedById),
        enforceSingleHolder: body.enforceSingleHolder,
        enforceSingleOrchestrator: body.enforceSingleOrchestrator,
        metadata: body.metadata,
      }));
    } catch (error) {
      if (error instanceof WatchSetupError) json(response, error.status, { error: error.message, code: error.code });
      else badRequest(response, error);
    }
    return true;
  }

  const roleRevokeMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/roles\/assignments\/([^/]+)\/revoke$/)
    : null;
  if (roleRevokeMatch) {
    try {
      const db = deps.openRolesDb?.() ?? null;
      if (!db) {
        json(response, 503, { error: "roles_unavailable", detail: "control-plane roles store not open" });
        return true;
      }
      const assignmentId = decodeURIComponent(roleRevokeMatch[1] ?? "");
      const body = await readRequestBody<{ revokedById?: string }>(request).catch(() => ({} as { revokedById?: string }));
      json(response, 200, brokerRevokeRole(db, {
        assignmentId,
        revokedById: attributedActorId(body.revokedById),
      }));
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  return false;
}

export async function handleRoleSlotRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method, attributedActorId } = ctx;
  const { deps } = ctx.services;

  if (method === "GET" && url.pathname === "/v1/roles/slots") {
    try {
      const db = deps.openRolesDb?.() ?? null;
      if (!db) {
        json(response, 503, { error: "roles_unavailable", detail: "control-plane roles store not open" });
        return true;
      }
      const roleId = url.searchParams.get("roleId")?.trim();
      if (!roleId) throw new Error("roleId is required");
      json(response, 200, brokerReadRoleSlots(db, roleId, roleSlotBoardCards(deps.workLifecycles), deps.runningRolePass,
        (assignments) => deps.watchers?.statuses(assignments) ?? new Map()));
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  const rolePassMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/roles\/slots\/([^/]+)\/pass$/)
    : null;
  if (rolePassMatch) {
    try {
      if (!deps.ensureRolePass) {
        json(response, 503, { error: "role_pass_unavailable", detail: "role passes are not running" });
        return true;
      }
      const body = await readRequestBody<{ trigger?: string; ifChanged?: boolean }>(request).catch(() => null);
      const run = body?.trigger !== "manual" ? undefined : body.ifChanged === true ? "if_changed" : "always";
      const result = await deps.ensureRolePass(decodeURIComponent(rolePassMatch[1] ?? ""), run);
      json(response, 200, result);
    } catch (error) {
      if (error instanceof RolePassError) json(response, error.status, { error: error.message });
      else badRequest(response, error);
    }
    return true;
  }

  const roleSlotWriteMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/roles\/slots\/([^/]+)$/)
    : null;
  if (roleSlotWriteMatch) {
    try {
      const db = deps.openRolesDb?.() ?? null;
      if (!db) {
        json(response, 503, { error: "roles_unavailable", detail: "control-plane roles store not open" });
        return true;
      }
      const assignmentId = decodeURIComponent(roleSlotWriteMatch[1] ?? "");
      const body = await readRequestBody<{
        actorId?: string;
        expectedVersion?: number;
        stamp?: Record<string, number>;
        sentences?: Array<{ text: string; cites: string[] }>;
      }>(request, { maxBytes: 256 * 1024 });
      if (!body.actorId?.trim()) throw new Error("actorId is required");
      const { slot } = brokerWriteRoleSlot(db, {
        assignmentId,
        actorId: attributedActorId(body.actorId),
        expectedVersion: body.expectedVersion ?? -1,
        stamp: body.stamp ?? {},
        sentences: body.sentences ?? [],
      });
      deps.publishEphemeralEvent?.({
        id: `role-slot-${slot.assignmentId}-${slot.version}`,
        kind: "role.slot.written",
        ts: slot.writtenAt,
        actorId: slot.writtenById,
        payload: { assignmentId: slot.assignmentId, roleId: slot.roleId, version: slot.version },
      });
      json(response, 200, { slot });
    } catch (error) {
      if (error instanceof RoleSlotError) {
        json(response, error.status, { error: error.message, ...(error.currentVersion !== undefined ? { currentVersion: error.currentVersion } : {}) });
      } else {
        badRequest(response, error);
      }
    }
    return true;
  }

  const missionLogGetMatch = method === "GET"
    ? url.pathname.match(/^\/v1\/missions\/([^/]+)\/log$/)
    : null;
  if (missionLogGetMatch) {
    try {
      const db = deps.openRolesDb?.() ?? null;
      if (!db) {
        json(response, 503, { error: "roles_unavailable", detail: "control-plane roles store not open" });
        return true;
      }
      const missionId = decodeURIComponent(missionLogGetMatch[1] ?? "");
      const afterSeqRaw = url.searchParams.get("afterSeq");
      const afterSeq = afterSeqRaw ? Number.parseInt(afterSeqRaw, 10) : undefined;
      json(response, 200, brokerListMissionLog(db, {
        missionId,
        limit: parseLimit(url),
        afterSeq: Number.isFinite(afterSeq) ? afterSeq : undefined,
      }));
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  const missionLogPostMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/missions\/([^/]+)\/log$/)
    : null;
  if (missionLogPostMatch) {
    try {
      const db = deps.openRolesDb?.() ?? null;
      if (!db) {
        json(response, 503, { error: "roles_unavailable", detail: "control-plane roles store not open" });
        return true;
      }
      const missionId = decodeURIComponent(missionLogPostMatch[1] ?? "");
      const body = await readRequestBody<{
        actorId?: string;
        kind?: string;
        intent?: string;
        status?: string;
        checkpoint?: string;
        nodeId?: string;
        note?: string;
        blockers?: Array<{ label: string; ownerId?: string }>;
        refs?: Record<string, string>;
        projectRoot?: string;
      }>(request);
      // Intentionally ignore any client bypassPermission field.
      if (!body.actorId?.trim() || !body.kind || !body.intent?.trim() || !body.status?.trim()) {
        throw new Error("actorId, kind, intent, and status are required");
      }
      json(response, 201, brokerAppendMissionLog(db, {
        missionId,
        actorId: attributedActorId(body.actorId),
        kind: body.kind as import("@openscout/protocol").ScoutMissionLogKind,
        intent: body.intent,
        status: body.status,
        checkpoint: body.checkpoint,
        nodeId: body.nodeId,
        note: body.note,
        blockers: body.blockers,
        refs: body.refs,
      }, { projectRoot: body.projectRoot }));
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  return false;
}
