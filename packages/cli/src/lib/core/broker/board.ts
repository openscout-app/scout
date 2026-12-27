import {
  DEFAULT_BOARD_ID,
  scoutBrokerBoardPath,
  workRevisionOf,
  type BoardListResponse,
  type BoardRead,
  type BoardReadQuery,
  type CollaborationAcceptanceState,
  type CollaborationPriority,
  type CollaborationProgress,
  type CollaborationRecord,
  type CollaborationWaitingOn,
  type DerivedPendingItem,
  type DerivedRead,
  type DerivedWriteRequest,
  type DerivedWriteResponse,
  type VercelBoardDispatcherStatus,
  type VercelBoardDispatchRunResponse,
  type VercelBoardPlanRequest,
  type VercelBoardPlanResponse,
  type WorkClaimConflict,
  type WorkClaimRequest,
  type WorkClaimResponse,
  type WorkItemState,
  type WorkLifecycleSummary,
  type WorkMoveRecord,
  type WorkMoveRequest,
  type WorkMoveResponse,
  type WorkRetryRequest,
  type WorkRetryResponse,
  type WorkReviewRequest,
  type WorkReviewResponse,
  type WorkSwarmPlanRequest,
  type WorkSwarmPlanResponse,
  type WorkSwarmStatusResponse,
  type WorkTaskCheckpointRequest,
  type WorkTaskCheckpointResponse,
  type WorkUpdateConflict,
  type WorkUpdateRequest,
  type WorkUpdateResponse,
} from "@openscout/protocol";
import { ScoutBrokerHttpError } from "@openscout/runtime/client";

import { scoutBrokerPaths } from "./paths.ts";
import { brokerPostJson, brokerReadJson, readScoutBrokerHealth } from "./transport.ts";
import { resolveScoutBrokerUrl } from "./url.ts";

export type ScoutWorkItemInput = {
  title: string;
  summary?: string;
  priority?: CollaborationPriority;
  labels?: string[];
  parentId?: string;
  acceptanceState?: CollaborationAcceptanceState;
  metadata?: Record<string, unknown>;
};

export type ScoutTrackedWorkItem = {
  id: string;
  title: string;
  summary: string | null;
  state: "open" | "working" | "waiting" | "review" | "done" | "cancelled";
  acceptanceState: CollaborationAcceptanceState;
  ownerId: string | null;
  nextMoveOwnerId: string | null;
  conversationId: string | null;
  priority: CollaborationPriority | null;
  revision?: number;
};

export type ScoutWorkItemUpdate = {
  workId: string;
  actorId: string;
  title?: string;
  summary?: string | null;
  state?: WorkItemState;
  acceptanceState?: CollaborationAcceptanceState;
  ownerId?: string | null;
  nextMoveOwnerId?: string | null;
  priority?: CollaborationPriority | null;
  labels?: string[];
  waitingOn?: CollaborationWaitingOn | null;
  progress?: CollaborationProgress | null;
  metadata?: Record<string, unknown>;
  eventSummary?: string;
  updatedAtMs?: number;
  source?: string;
  /** The caller's session, recorded on a claim this update takes. */
  sessionAddress?: string;
  /** Optional optimistic concurrency guard against the item's revision. */
  expectedRevision?: number;
  /** Optional caller-supplied idempotency key for safe retries. */
  requestId?: string;
};

export type ScoutWorkPosition = {
  workId: string;
  lifecycleId: string;
  lifecycleVersion: number;
  station: string;
  stationName: string;
  state: string;
  reviewPending: boolean;
  revision: number;
  next: Array<{ station: string; name: string; state: string }>;
};

export type WorkCheckpointOutcome =
  | { ok: true; result: WorkTaskCheckpointResponse }
  | { ok: false; conflict: WorkClaimConflict };

/** A claim the runtime refused. The message names the holder, the lease left and what to do. */
export class ScoutWorkClaimConflictError extends Error {
  constructor(readonly conflict: WorkClaimConflict) {
    super(conflict.error);
    this.name = "ScoutWorkClaimConflictError";
  }
}

/** A work update the runtime refused (stale revision, terminal reopen, or task-owned lifecycle). */
export class ScoutWorkUpdateConflictError extends Error {
  constructor(readonly conflict: WorkUpdateConflict) {
    super(conflict.error);
    this.name = "ScoutWorkUpdateConflictError";
  }
}

export function createTrackedWorkItemSummary(
  record: CollaborationRecord,
): ScoutTrackedWorkItem {
  if (record.kind !== "work_item") {
    throw new Error(
      `expected work_item collaboration record, received ${record.kind}`,
    );
  }

  return {
    id: record.id,
    title: record.title,
    summary: record.summary ?? null,
    state: record.state,
    acceptanceState: record.acceptanceState,
    ownerId: record.ownerId ?? null,
    nextMoveOwnerId: record.nextMoveOwnerId ?? null,
    conversationId: record.conversationId ?? null,
    priority: record.priority ?? null,
    revision: workRevisionOf(record),
  };
}

export function workClaimConflictFrom(error: unknown): ScoutWorkClaimConflictError | null {
  if (error instanceof ScoutWorkClaimConflictError) return error;
  if (error instanceof ScoutBrokerHttpError && error.status === 409) {
    try {
      const body = JSON.parse(error.body) as Partial<WorkClaimConflict>;
      if (typeof body.code === "string" && body.code.startsWith("work_claim_") && typeof body.error === "string") {
        // Keep the broker's recovery details, including an explicit null (no published head).
        if (body.unmetNeeds !== undefined && !(Array.isArray(body.unmetNeeds) && body.unmetNeeds.every(id => typeof id === "string"))) {
          delete body.unmetNeeds;
        }
        if (body.currentHeadCommit != null && typeof body.currentHeadCommit !== "string") delete body.currentHeadCommit;
        return new ScoutWorkClaimConflictError(body as WorkClaimConflict);
      }
    } catch {
      return null;
    }
  }
  // The in-process broker throws the runtime's own conflict error.
  const conflict = (error as { conflict?: WorkClaimConflict } | null)?.conflict;
  if (conflict && typeof conflict.code === "string" && conflict.code.startsWith("work_claim_")) {
    return new ScoutWorkClaimConflictError(conflict);
  }
  return null;
}

export function workUpdateConflictFrom(error: unknown): ScoutWorkUpdateConflictError | null {
  if (error instanceof ScoutWorkUpdateConflictError) return error;
  if (error instanceof ScoutBrokerHttpError && error.status === 409) {
    try {
      const body = JSON.parse(error.body) as Partial<WorkUpdateConflict>;
      if (typeof body.code === "string" && body.code.startsWith("work_update_") && typeof body.error === "string") {
        return new ScoutWorkUpdateConflictError(body as WorkUpdateConflict);
      }
    } catch {
      return null;
    }
  }
  const conflict = (error as { conflict?: WorkUpdateConflict } | null)?.conflict;
  if (conflict && typeof conflict.code === "string" && conflict.code.startsWith("work_update_")) {
    return new ScoutWorkUpdateConflictError(conflict);
  }
  return null;
}

/** Scout's boards and one board's columns and cards. `default` names the default lifecycle. */
export async function readScoutBoard(
  boardId: string = DEFAULT_BOARD_ID,
  query: BoardReadQuery = {},
  baseUrl = resolveScoutBrokerUrl(),
): Promise<BoardRead & BoardListResponse> {
  const [read, list] = await Promise.all([
    brokerReadJson<BoardRead>(baseUrl, scoutBrokerBoardPath(boardId, query)),
    brokerReadJson<BoardListResponse>(baseUrl, scoutBrokerPaths.v1.boards),
  ]);
  return { ...read, boards: list.boards };
}

/** Publish the root and task graph in one runtime write. */
export function planScoutWorkSwarm(
  brokerUrl: string,
  request: WorkSwarmPlanRequest,
  options?: { signal?: AbortSignal },
): Promise<WorkSwarmPlanResponse> {
  return brokerPostJson<WorkSwarmPlanResponse>(brokerUrl, scoutBrokerPaths.v1.workPlan, request, options);
}

/** Where each task of one published plan stands now. */
export function readScoutWorkSwarm(brokerUrl: string, rootWorkId: string): Promise<WorkSwarmStatusResponse> {
  return brokerReadJson<WorkSwarmStatusResponse>(brokerUrl, `${scoutBrokerPaths.v1.workPlan}?workId=${encodeURIComponent(rootWorkId)}`);
}

export async function checkpointScoutWorkItem(
  brokerUrl: string,
  request: WorkTaskCheckpointRequest,
  options?: { signal?: AbortSignal },
): Promise<WorkCheckpointOutcome> {
  try {
    const result = await brokerPostJson<WorkTaskCheckpointResponse>(brokerUrl, scoutBrokerPaths.v1.workCheckpoint, request, options);
    return { ok: true, result };
  } catch (error) {
    const refused = workClaimConflictFrom(error);
    if (!refused) throw error;
    return { ok: false, conflict: refused.conflict };
  }
}

/** Claim, renew or release a work item. The runtime decides as one compare-and-set. */
export async function claimScoutWorkItem(
  input: WorkClaimRequest,
  baseUrl = resolveScoutBrokerUrl(),
): Promise<WorkClaimResponse> {
  try {
    return await brokerPostJson<WorkClaimResponse>(baseUrl, scoutBrokerPaths.v1.workClaim, input);
  } catch (error) {
    throw workClaimConflictFrom(error) ?? error;
  }
}

/**
 * Patch a work item through the runtime's atomic work-update command.
 * The runtime evaluates lifecycle fences, revision checks, and claims under
 * its single writer and commits the record and event in one journal batch.
 */
export async function updateScoutWorkItem(
  input: ScoutWorkItemUpdate,
  baseUrl = resolveScoutBrokerUrl(),
): Promise<ScoutTrackedWorkItem | null> {
  const health = await readScoutBrokerHealth(baseUrl);
  if (!health.reachable || !health.ok) {
    return null;
  }

  const payload: WorkUpdateRequest = {
    workId: input.workId.trim(),
    actorId: input.actorId,
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.summary !== undefined ? { summary: input.summary } : {}),
    ...(input.state !== undefined ? { state: input.state } : {}),
    ...(input.acceptanceState !== undefined ? { acceptanceState: input.acceptanceState } : {}),
    ...(input.ownerId !== undefined ? { ownerId: input.ownerId } : {}),
    ...(input.nextMoveOwnerId !== undefined ? { nextMoveOwnerId: input.nextMoveOwnerId } : {}),
    ...(input.priority !== undefined ? { priority: input.priority } : {}),
    ...(input.labels !== undefined ? { labels: input.labels } : {}),
    ...(input.waitingOn !== undefined ? { waitingOn: input.waitingOn } : {}),
    ...(input.progress !== undefined ? { progress: input.progress } : {}),
    ...(input.metadata !== undefined ? { metadata: input.metadata } : {}),
    ...(input.eventSummary !== undefined ? { eventSummary: input.eventSummary } : {}),
    ...(input.expectedRevision !== undefined ? { expectedRevision: input.expectedRevision } : {}),
    ...(input.requestId !== undefined ? { requestId: input.requestId } : {}),
    ...(input.sessionAddress !== undefined ? { sessionAddress: input.sessionAddress } : {}),
    ...(input.updatedAtMs !== undefined ? { updatedAtMs: input.updatedAtMs } : {}),
    source: input.source?.trim() || "scout-mcp",
  };

  try {
    const response = await brokerPostJson<WorkUpdateResponse>(
      baseUrl,
      scoutBrokerPaths.v1.workUpdate,
      payload,
    );
    return createTrackedWorkItemSummary(response.record);
  } catch (error) {
    throw workClaimConflictFrom(error) ?? workUpdateConflictFrom(error) ?? error;
  }
}

export async function moveScoutWorkItem(input: WorkMoveRequest): Promise<WorkMoveResponse> {
  try {
    return await brokerPostJson<WorkMoveResponse>(resolveScoutBrokerUrl(), scoutBrokerPaths.v1.workMove, input);
  } catch (error) {
    throw workClaimConflictFrom(error) ?? error;
  }
}

/** The Board dispatcher's settings, decisions and held claims. Read-only. */
export async function readScoutBoardDispatcher(connectionId: string): Promise<VercelBoardDispatcherStatus> {
  return brokerReadJson<VercelBoardDispatcherStatus>(resolveScoutBrokerUrl(), `${scoutBrokerPaths.v1.vercelBoardDispatcher}?${new URLSearchParams({ connection: connectionId })}`);
}

/** Why the dispatcher would or would not claim one Board task now. Claims nothing. */
export async function explainScoutBoardDispatch(connectionId: string, taskId: string): Promise<VercelBoardDispatchRunResponse> {
  return brokerReadJson<VercelBoardDispatchRunResponse>(resolveScoutBrokerUrl(), `${scoutBrokerPaths.v1.vercelBoardDispatcher}?${new URLSearchParams({ connection: connectionId, explain: taskId })}`);
}

/** The Board planning path: creates Board tasks only. Work items appear when the connected runtime projects them. */
export async function planScoutBoardTasks(input: VercelBoardPlanRequest): Promise<VercelBoardPlanResponse> {
  return brokerPostJson<VercelBoardPlanResponse>(resolveScoutBrokerUrl(), scoutBrokerPaths.v1.vercelBoardPlan, input);
}

export async function reviewScoutWorkMove(input: WorkReviewRequest): Promise<WorkReviewResponse> {
  return brokerPostJson<WorkReviewResponse>(resolveScoutBrokerUrl(), scoutBrokerPaths.v1.workReview, input);
}

export async function readScoutDerivedRecord(input: { workId: string; kind: string }): Promise<DerivedRead> {
  const query = `?workId=${encodeURIComponent(input.workId)}&kind=${encodeURIComponent(input.kind)}`;
  return brokerReadJson<DerivedRead>(resolveScoutBrokerUrl(), `${scoutBrokerPaths.v1.derived}${query}`);
}

export async function writeScoutDerivedRecord(input: DerivedWriteRequest): Promise<DerivedWriteResponse> {
  return brokerPostJson<DerivedWriteResponse>(resolveScoutBrokerUrl(), scoutBrokerPaths.v1.derived, input);
}

export async function readScoutDerivedPending(limit?: number): Promise<DerivedPendingItem[]> {
  const query = limit ? `?limit=${limit}` : "";
  return (await brokerReadJson<{ pending: DerivedPendingItem[] }>(resolveScoutBrokerUrl(), `${scoutBrokerPaths.v1.derivedPending}${query}`)).pending;
}

export async function readScoutWorkLifecycles(workId?: string): Promise<{
  lifecycles: WorkLifecycleSummary[];
  position?: ScoutWorkPosition;
  moves?: WorkMoveRecord[];
}> {
  const baseUrl = resolveScoutBrokerUrl();
  const query = workId ? `?workId=${encodeURIComponent(workId)}` : "";
  const result = await brokerReadJson<{ lifecycles: WorkLifecycleSummary[]; position?: ScoutWorkPosition }>(baseUrl, `${scoutBrokerPaths.v1.workLifecycles}${query}`);
  if (!workId) return result;
  const { moves } = await brokerReadJson<{ moves: WorkMoveRecord[] }>(baseUrl, `${scoutBrokerPaths.v1.workMoves}${query}&limit=20`);
  return { ...result, moves };
}

export async function retryScoutWorkItem(input: WorkRetryRequest): Promise<WorkRetryResponse> {
  return brokerPostJson(resolveScoutBrokerUrl(), scoutBrokerPaths.v1.workRetry, input);
}
