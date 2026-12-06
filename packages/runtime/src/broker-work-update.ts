/**
 * Runtime-owned work item updates.
 *
 * `planWorkUpdate` evaluates a partial patch against the live canonical record
 * under `BrokerDurableStore.runWrite`, enforces optimistic revision and
 * lifecycle fences, reconciles claims, and returns both the next record and
 * its collaboration event for one atomic journal batch.
 */
import { createHash } from "node:crypto";

import {
  WORK_CLAIM_METADATA_KEY,
  WORK_REVISION_METADATA_KEY,
  assertValidCollaborationEvent,
  assertValidCollaborationRecord,
  isWorkItemTerminalState,
  keepDerivedRecords,
  workClaimOf,
  workClaimStatus,
  workPlacementOf,
  workRevisionOf,
  type CollaborationAcceptanceState,
  type CollaborationEvent,
  type CollaborationEventKind,
  type CollaborationPriority,
  type CollaborationProgress,
  type CollaborationRecord,
  type CollaborationWaitingOn,
  type CompiledWorkLifecycle,
  type FlightRecord,
  type WorkClaim,
  type WorkItemRecord,
  type WorkItemState,
  type WorkPlacement,
  type WorkUpdateConflict,
  type WorkUpdateConflictCode,
  type WorkUpdateRequest,
  type WorkUpdateResponse,
} from "@openscout/protocol";

import { canonicalRequest } from "./broker-request-receipts.js";
import { applyWorkClaim, dropClaimWhenTerminal, reconcileWorkClaimOnWrite } from "./broker-work-claims.js";

export const WORK_UPDATE_REQUEST_ID_METADATA_KEY = "workUpdateRequestId" as const;
export const WORK_UPDATE_FINGERPRINT_METADATA_KEY = "workUpdateFingerprint" as const;

const VALID_WORK_STATES = new Set<WorkItemState>([
  "open",
  "working",
  "waiting",
  "review",
  "done",
  "cancelled",
]);

const VALID_ACCEPTANCE_STATES = new Set<CollaborationAcceptanceState>([
  "none",
  "pending",
  "accepted",
  "reopened",
]);

const VALID_PRIORITIES = new Set<CollaborationPriority>([
  "low",
  "normal",
  "high",
  "urgent",
]);

const RUNTIME_OWNED_METADATA_KEYS = new Set<string>([
  WORK_CLAIM_METADATA_KEY,
  "workClaimGeneration",
  "workPlacement",
  WORK_REVISION_METADATA_KEY,
  "derivedRecords",
  "deliveryRequestId",
  "deliveryWorkItemFingerprint",
  "lastInvocationId",
  "lastFlightId",
  "lastFlightState",
  "taskReadyPriorAcceptance",
  "attribution",
]);

export class WorkUpdateConflictError extends Error {
  readonly status = 409;
  constructor(readonly conflict: WorkUpdateConflict) {
    super(conflict.error);
    this.name = "WorkUpdateConflictError";
  }
}

export class WorkUpdateValidationError extends Error {
  readonly status = 400;
  constructor(message: string) {
    super(message);
    this.name = "WorkUpdateValidationError";
  }
}

function normalizeOptionalString(value: string | null | undefined): string | undefined {
  if (value === null || value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeWorkItemLabels(labels: string[] | undefined): string[] | undefined {
  if (!labels) return undefined;
  const normalized = labels.map((label) => label.trim()).filter(Boolean);
  return normalized.length > 0 ? normalized : undefined;
}

function normalizeWorkItemProgress(
  progress: CollaborationProgress | null | undefined,
): CollaborationProgress | undefined {
  if (!progress) return undefined;
  const normalized: CollaborationProgress = {};
  if (typeof progress.completedSteps === "number") normalized.completedSteps = progress.completedSteps;
  if (typeof progress.totalSteps === "number") normalized.totalSteps = progress.totalSteps;
  if (typeof progress.percent === "number") normalized.percent = progress.percent;
  if (typeof progress.checkpoint === "string" && progress.checkpoint.trim()) {
    normalized.checkpoint = progress.checkpoint.trim();
  }
  if (typeof progress.summary === "string" && progress.summary.trim()) {
    normalized.summary = progress.summary.trim();
  }
  return Object.keys(normalized).length > 0 ? normalized : undefined;
}

function normalizeWorkItemWaitingOn(
  waitingOn: CollaborationWaitingOn | null | undefined,
): CollaborationWaitingOn | undefined {
  if (!waitingOn) return undefined;
  const label = waitingOn.label.trim();
  if (!label) return undefined;
  const targetId = normalizeOptionalString(waitingOn.targetId);
  return {
    ...waitingOn,
    label,
    ...(targetId ? { targetId } : { targetId: undefined }),
  };
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): T {
  for (const key of Object.keys(obj)) {
    if (obj[key] === undefined) delete obj[key];
  }
  return obj;
}

function holdsClaim(
  claim: WorkClaim,
  actorId: string,
  sessionAddress: string | undefined,
): boolean {
  if (claim.claimantId !== actorId) return false;
  return !sessionAddress || !claim.sessionAddress || claim.sessionAddress === sessionAddress;
}

function releaseHeldClaim(record: WorkItemRecord, now: number): WorkItemRecord {
  const held = workClaimOf(record);
  const storedGeneration =
    typeof record.metadata?.workClaimGeneration === "number" && Number.isFinite(record.metadata.workClaimGeneration)
      ? record.metadata.workClaimGeneration
      : 0;
  const generation = Math.max(storedGeneration, held?.leaseGeneration ?? 0);
  const metadata = { ...(record.metadata ?? {}) };
  if (generation > 0) metadata.workClaimGeneration = generation;
  delete metadata[WORK_CLAIM_METADATA_KEY];
  return { ...record, updatedAt: Math.max(now, record.updatedAt), metadata };
}

function taskOwnershipOf(
  record: WorkItemRecord,
  latestFlight?: FlightRecord,
): { taskOwned: boolean; invocationId?: string; flightId?: string } {
  const invocationId =
    latestFlight?.invocationId
    ?? (typeof record.metadata?.lastInvocationId === "string" && record.metadata.lastInvocationId.trim()
      ? record.metadata.lastInvocationId.trim()
      : undefined);
  const flightId =
    latestFlight?.id
    ?? (typeof record.metadata?.lastFlightId === "string" && record.metadata.lastFlightId.trim()
      ? record.metadata.lastFlightId.trim()
      : undefined);
  const hasDeliveryRequestId =
    typeof record.metadata?.deliveryRequestId === "string" && record.metadata.deliveryRequestId.trim().length > 0;
  return {
    taskOwned: Boolean(latestFlight || invocationId || flightId || hasDeliveryRequestId),
    invocationId,
    flightId,
  };
}

function conflict(
  code: WorkUpdateConflictCode,
  record: WorkItemRecord,
  currentRevision: number,
  error: string,
  hint: string,
  extra: Partial<Pick<WorkUpdateConflict, "expectedRevision" | "taskInvocationId" | "taskFlightId">> = {},
): WorkUpdateConflictError {
  return new WorkUpdateConflictError({
    error: `${error} ${hint}`,
    code,
    workId: record.id,
    currentState: record.state,
    currentRevision,
    ...extra,
    hint,
  });
}

function deriveWorkItemEventKind(
  previous: WorkItemRecord,
  next: WorkItemRecord,
  claimRecorded: boolean,
): CollaborationEventKind {
  if (next.acceptanceState !== previous.acceptanceState) {
    if (next.acceptanceState === "accepted") return "accepted";
    if (next.acceptanceState === "reopened") return "reopened";
  }

  if (next.state !== previous.state) {
    switch (next.state) {
      case "waiting":
        return "waiting";
      case "review":
        return "review_requested";
      case "done":
        return "done";
      case "cancelled":
        return "cancelled";
      case "working":
        return previous.state === "open" || claimRecorded ? "claimed" : "progressed";
      case "open":
      default:
        return "progressed";
    }
  }

  if (claimRecorded) {
    return "claimed";
  }

  if (
    next.ownerId !== previous.ownerId
    || next.nextMoveOwnerId !== previous.nextMoveOwnerId
  ) {
    return "handoff";
  }

  return "progressed";
}

function summarizeWorkItemUpdate(record: WorkItemRecord): string {
  if (record.progress?.summary?.trim()) return record.progress.summary.trim();
  if (record.summary?.trim()) return record.summary.trim();
  return record.title.trim();
}

export function validateWorkUpdateRequest(request: WorkUpdateRequest): {
  workId: string;
  requestId?: string;
} {
  const workId = typeof request.workId === "string" ? request.workId.trim() : "";
  if (!workId) throw new WorkUpdateValidationError("workId is required.");

  if (request.expectedRevision !== undefined) {
    if (
      typeof request.expectedRevision !== "number"
      || !Number.isSafeInteger(request.expectedRevision)
      || request.expectedRevision < 0
    ) {
      throw new WorkUpdateValidationError("expectedRevision must be a non-negative integer.");
    }
  }

  let requestId: string | undefined;
  if (request.requestId !== undefined) {
    if (typeof request.requestId !== "string" || !request.requestId.trim() || request.requestId.trim().length > 256) {
      throw new WorkUpdateValidationError("requestId must be a non-empty string up to 256 characters.");
    }
    requestId = request.requestId.trim();
  }

  if (request.state !== undefined && !VALID_WORK_STATES.has(request.state)) {
    throw new WorkUpdateValidationError(`invalid work state: ${String(request.state)}`);
  }

  if (request.acceptanceState !== undefined && !VALID_ACCEPTANCE_STATES.has(request.acceptanceState)) {
    throw new WorkUpdateValidationError(`invalid acceptanceState: ${String(request.acceptanceState)}`);
  }

  if (request.priority !== undefined && request.priority !== null && !VALID_PRIORITIES.has(request.priority)) {
    throw new WorkUpdateValidationError(`invalid priority: ${String(request.priority)}`);
  }

  if (request.labels !== undefined && (!Array.isArray(request.labels) || request.labels.some((l) => typeof l !== "string"))) {
    throw new WorkUpdateValidationError("labels must be an array of strings.");
  }

  if (request.metadata !== undefined && (typeof request.metadata !== "object" || request.metadata === null || Array.isArray(request.metadata))) {
    throw new WorkUpdateValidationError("metadata must be an object.");
  }

  if (request.updatedAtMs !== undefined && (typeof request.updatedAtMs !== "number" || !Number.isFinite(request.updatedAtMs))) {
    throw new WorkUpdateValidationError("updatedAtMs must be a finite number.");
  }

  return { workId, requestId };
}

export function workUpdateFingerprintPayload(
  request: WorkUpdateRequest,
  actorId: string,
): Record<string, unknown> {
  return {
    workId: request.workId.trim(),
    actorId,
    ...(request.title !== undefined ? { title: request.title } : {}),
    ...(request.summary !== undefined ? { summary: request.summary } : {}),
    ...(request.state !== undefined ? { state: request.state } : {}),
    ...(request.acceptanceState !== undefined ? { acceptanceState: request.acceptanceState } : {}),
    ...(request.ownerId !== undefined ? { ownerId: request.ownerId } : {}),
    ...(request.nextMoveOwnerId !== undefined ? { nextMoveOwnerId: request.nextMoveOwnerId } : {}),
    ...(request.priority !== undefined ? { priority: request.priority } : {}),
    ...(request.labels !== undefined ? { labels: request.labels } : {}),
    ...(request.waitingOn !== undefined ? { waitingOn: request.waitingOn } : {}),
    ...(request.progress !== undefined ? { progress: request.progress } : {}),
    ...(request.metadata !== undefined ? { metadata: request.metadata } : {}),
    ...(request.eventSummary !== undefined ? { eventSummary: request.eventSummary } : {}),
    ...(request.expectedRevision !== undefined ? { expectedRevision: request.expectedRevision } : {}),
    ...(request.sessionAddress !== undefined ? { sessionAddress: request.sessionAddress } : {}),
    ...(request.source !== undefined ? { source: request.source } : {}),
  };
}

export function workUpdateFingerprint(request: WorkUpdateRequest, actorId: string): string {
  return createHash("sha256")
    .update(canonicalRequest(workUpdateFingerprintPayload(request, actorId)))
    .digest("hex");
}

export interface PlannedWorkUpdate {
  record: WorkItemRecord;
  event: CollaborationEvent;
  response: WorkUpdateResponse;
}

export function planWorkUpdate(
  machine: CompiledWorkLifecycle,
  current: WorkItemRecord,
  request: WorkUpdateRequest & { actorId: string },
  context: {
    now: number;
    eventId: string;
    latestFlight?: FlightRecord;
    requestId?: string;
    fingerprint?: string;
  },
): PlannedWorkUpdate {
  const now = request.updatedAtMs ?? context.now;
  const currentRevision = workRevisionOf(current);

  if (request.expectedRevision !== undefined && request.expectedRevision !== currentRevision) {
    throw conflict(
      "work_update_stale_revision",
      current,
      currentRevision,
      `Update refused: ${current.id} is at revision ${currentRevision} (${current.state}), not expected revision ${request.expectedRevision}.`,
      `Read the current work item and retry with expectedRevision ${currentRevision}.`,
      { expectedRevision: request.expectedRevision },
    );
  }

  const ownership = taskOwnershipOf(current, context.latestFlight);
  const changesState = request.state !== undefined && request.state !== current.state;
  const changesAcceptance =
    request.acceptanceState !== undefined && request.acceptanceState !== current.acceptanceState;
  const changesFailedRunWaiting =
    current.state === "waiting"
    && current.waitingOn?.kind === "failed_run"
    && request.waitingOn !== undefined;

  if (ownership.taskOwned && (changesState || changesAcceptance || changesFailedRunWaiting)) {
    const taskRef = ownership.invocationId ?? ownership.flightId;
    throw conflict(
      "work_update_task_owned",
      current,
      currentRevision,
      `Update refused: ${current.id} is owned by a task${taskRef ? ` (${taskRef})` : ""}; work_update cannot change its lifecycle state${changesState ? ` from ${current.state} to ${request.state}` : ""}.`,
      "Use reply (progress/final) for task updates, work_move or work_review for board lifecycle decisions, or omit lifecycle fields to edit content only.",
      {
        ...(ownership.invocationId ? { taskInvocationId: ownership.invocationId } : {}),
        ...(ownership.flightId ? { taskFlightId: ownership.flightId } : {}),
      },
    );
  }

  if (
    isWorkItemTerminalState(current.state)
    && (changesState || request.acceptanceState === "reopened")
  ) {
    throw conflict(
      "work_update_terminal_reopen",
      current,
      currentRevision,
      `Update refused: ${current.id} is already ${current.state}; work_update cannot transition finished work${changesState ? ` to ${request.state}` : ""}.`,
      "Use work_move or work_review to reopen finished work.",
    );
  }

  const sessionAddress = normalizeOptionalString(request.sessionAddress);
  const nextState = request.state ?? current.state;
  const requestedOwnerId =
    request.ownerId === undefined ? current.ownerId : normalizeOptionalString(request.ownerId);

  const heldClaim = workClaimOf(current);
  const heldActive = Boolean(heldClaim && workClaimStatus(heldClaim, now) === "active");
  const holding = Boolean(heldActive && heldClaim && holdsClaim(heldClaim, request.actorId, sessionAddress));
  const takes = Boolean(
    !isWorkItemTerminalState(nextState)
    && requestedOwnerId === request.actorId
    && (current.ownerId !== request.actorId || (nextState === "working" && current.state === "open")),
  );

  let workingBase: WorkItemRecord = current;
  let claimRecorded = false;
  let claimReleased = false;
  let nextClaim: WorkClaim | undefined;

  if (takes) {
    const applied = applyWorkClaim(current, { actorId: request.actorId, sessionAddress }, now);
    workingBase = applied.record;
    claimRecorded = !applied.renewed;
    nextClaim = applied.claim;
  } else if (holding && requestedOwnerId !== request.actorId) {
    workingBase = releaseHeldClaim(current, now);
    claimReleased = true;
  }

  const updatedAt = Math.max(now, workingBase.updatedAt);
  const nextSummary =
    request.summary === undefined
      ? workingBase.summary
      : normalizeOptionalString(request.summary);
  const nextOwnerId =
    request.ownerId === undefined
      ? workingBase.ownerId
      : normalizeOptionalString(request.ownerId);
  const nextMoveOwnerId =
    request.nextMoveOwnerId === undefined
      ? workingBase.nextMoveOwnerId
      : normalizeOptionalString(request.nextMoveOwnerId);
  const nextPriority =
    request.priority === undefined
      ? workingBase.priority
      : (request.priority ?? undefined);
  const nextLabels =
    request.labels === undefined
      ? workingBase.labels
      : normalizeWorkItemLabels(request.labels);
  const nextProgress =
    request.progress === undefined
      ? workingBase.progress
      : normalizeWorkItemProgress(request.progress);
  const nextWaitingOn =
    request.waitingOn === undefined
      ? nextState === "waiting"
        ? workingBase.waitingOn
        : undefined
      : normalizeWorkItemWaitingOn(request.waitingOn);

  const existingPlacement = workPlacementOf(workingBase);
  let nextPlacement: WorkPlacement | null = existingPlacement;
  if (existingPlacement && nextState !== workingBase.state) {
    const station = machine.stationForState(nextState);
    if (station !== existingPlacement.station) {
      nextPlacement = {
        lifecycleId: machine.id,
        lifecycleVersion: machine.version,
        station,
        revision: existingPlacement.revision + 1,
        movedAt: updatedAt,
      };
    }
  }

  const nextRevision = Math.max(currentRevision + 1, nextPlacement?.revision ?? 0);

  const mergedMetadata: Record<string, unknown> = { ...(workingBase.metadata ?? {}) };
  if (request.metadata) {
    for (const [key, value] of Object.entries(request.metadata)) {
      if (RUNTIME_OWNED_METADATA_KEYS.has(key)) continue;
      mergedMetadata[key] = value;
    }
  }
  if (nextPlacement) mergedMetadata.workPlacement = nextPlacement;
  mergedMetadata[WORK_REVISION_METADATA_KEY] = nextRevision;

  const candidate: WorkItemRecord = stripUndefined({
    ...workingBase,
    title: request.title === undefined ? workingBase.title : (normalizeOptionalString(request.title) ?? workingBase.title),
    summary: nextSummary,
    state: nextState,
    acceptanceState: request.acceptanceState ?? workingBase.acceptanceState,
    ownerId: nextOwnerId,
    nextMoveOwnerId,
    priority: nextPriority,
    labels: nextLabels,
    waitingOn: nextWaitingOn,
    progress: nextProgress,
    updatedAt,
    startedAt:
      workingBase.startedAt ??
      (nextState === "working" ? updatedAt : undefined),
    reviewRequestedAt:
      nextState === "review"
        ? (workingBase.reviewRequestedAt ?? updatedAt)
        : workingBase.reviewRequestedAt,
    completedAt:
      isWorkItemTerminalState(nextState)
        ? (workingBase.completedAt ?? updatedAt)
        : workingBase.completedAt,
    metadata: mergedMetadata,
  });

  const reconciled = keepDerivedRecords(
    current,
    dropClaimWhenTerminal(reconcileWorkClaimOnWrite(workingBase, candidate, now)),
  ) as WorkItemRecord;

  try {
    assertValidCollaborationRecord(reconciled);
  } catch (error) {
    throw new WorkUpdateValidationError(error instanceof Error ? error.message : String(error));
  }

  const event: CollaborationEvent = {
    id: context.eventId,
    recordId: reconciled.id,
    recordKind: "work_item",
    kind: deriveWorkItemEventKind(current, reconciled, claimRecorded),
    actorId: request.actorId,
    at: updatedAt,
    summary: normalizeOptionalString(request.eventSummary) ?? summarizeWorkItemUpdate(reconciled),
    metadata: {
      source: request.source?.trim() || "scout-work-update",
      [WORK_REVISION_METADATA_KEY]: nextRevision,
      ...(context.requestId ? { [WORK_UPDATE_REQUEST_ID_METADATA_KEY]: context.requestId } : {}),
      ...(context.fingerprint ? { [WORK_UPDATE_FINGERPRINT_METADATA_KEY]: context.fingerprint } : {}),
      ...(claimRecorded && nextClaim ? { [WORK_CLAIM_METADATA_KEY]: { action: "claim", claim: nextClaim } } : {}),
      ...(claimReleased ? { [WORK_CLAIM_METADATA_KEY]: { action: "release", claim: null } } : {}),
      ...(request.attribution ? { attribution: request.attribution } : {}),
    },
  };

  assertValidCollaborationEvent(event, reconciled);

  const response: WorkUpdateResponse = {
    ok: true,
    workId: reconciled.id,
    revision: nextRevision,
    record: reconciled,
    event,
    ...(claimRecorded ? { claimRecorded: true } : {}),
  };

  return { record: reconciled, event, response };
}

/**
 * Keep `workRevision` monotonic across lower-level whole-record upserts so a
 * raw `/v1/collaboration/records` write can never roll back a work item's
 * revision counter.
 */
export function reconcileWorkRevisionOnWrite(
  existing: CollaborationRecord | undefined,
  incoming: CollaborationRecord,
): CollaborationRecord {
  if (incoming.kind !== "work_item" || existing?.kind !== "work_item") return incoming;
  const existingRevision = workRevisionOf(existing);
  if (existingRevision === 0) return incoming;
  const incomingRevision = workRevisionOf(incoming);
  if (
    incomingRevision >= existingRevision
    && incoming.metadata?.[WORK_REVISION_METADATA_KEY] !== undefined
  ) {
    return incoming;
  }
  return {
    ...incoming,
    metadata: {
      ...(incoming.metadata ?? {}),
      [WORK_REVISION_METADATA_KEY]: Math.max(existingRevision, incomingRevision),
    },
  };
}
