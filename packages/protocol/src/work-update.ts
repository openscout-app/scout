/**
 * Runtime-owned work item updates.
 *
 * Clients submit a partial patch, optional expected revision, actor, and
 * optional request ID to `POST /v1/work/update`. The runtime reads the
 * canonical record under its single durable writer, fences task-owned
 * lifecycle transitions and terminal reopens, reconciles claims, and commits
 * the updated record and its collaboration event in one journal batch.
 */
import type {
  CollaborationAcceptanceState,
  CollaborationEvent,
  CollaborationPriority,
  CollaborationProgress,
  CollaborationWaitingOn,
  WorkItemRecord,
  WorkItemState,
} from "./collaboration.js";
import type { MetadataMap, ScoutAttribution, ScoutId } from "./common.js";
import { workPlacementOf } from "./work-lifecycle.js";

export const WORK_REVISION_METADATA_KEY = "workRevision" as const;

/**
 * Monotonic revision of a work item. Increments on runtime-owned updates,
 * moves, reviews, and promotions. Records created before `workRevision`
 * existed fall back to `workPlacement.revision` (or 0).
 */
export function workRevisionOf(
  record: { metadata?: Record<string, unknown> | null } | undefined,
): number {
  const stored = record?.metadata?.[WORK_REVISION_METADATA_KEY];
  const revision =
    typeof stored === "number" && Number.isInteger(stored) && stored >= 0
      ? stored
      : 0;
  const placement = workPlacementOf(record ?? {})?.revision ?? 0;
  return Math.max(revision, placement);
}

/** Patch fields accepted by the runtime-owned work-update command. */
export interface WorkUpdatePatch {
  title?: string;
  summary?: string | null;
  state?: WorkItemState;
  acceptanceState?: CollaborationAcceptanceState;
  ownerId?: ScoutId | null;
  nextMoveOwnerId?: ScoutId | null;
  priority?: CollaborationPriority | null;
  labels?: string[];
  waitingOn?: CollaborationWaitingOn | null;
  progress?: CollaborationProgress | null;
  metadata?: MetadataMap;
  eventSummary?: string;
}

export interface WorkUpdateRequest extends WorkUpdatePatch {
  workId: ScoutId;
  actorId?: ScoutId;
  /** Optimistic concurrency guard checked against `workRevisionOf(record)`. */
  expectedRevision?: number;
  /** Caller-supplied idempotency key for safe retries. */
  requestId?: string;
  /** Caller session recorded when this update takes or releases a claim. */
  sessionAddress?: string;
  /** Source label attached to the appended collaboration event. */
  source?: string;
  /** Explicit timestamp override (primarily for deterministic tests). */
  updatedAtMs?: number;
  /** Verified actor attribution supplied by the HTTP boundary. */
  attribution?: ScoutAttribution;
}

export interface WorkUpdateResponse {
  ok: true;
  workId: ScoutId;
  revision: number;
  record: WorkItemRecord;
  event: CollaborationEvent;
  /** Set when the update acquired a new claim for the caller. */
  claimRecorded?: boolean;
}

export type WorkUpdateConflictCode =
  | "work_update_stale_revision"
  | "work_update_terminal_reopen"
  | "work_update_task_owned";

/** The body of a 409 conflict returned by `POST /v1/work/update`. */
export interface WorkUpdateConflict {
  error: string;
  code: WorkUpdateConflictCode;
  workId: ScoutId;
  currentState: WorkItemState;
  currentRevision: number;
  expectedRevision?: number;
  taskInvocationId?: ScoutId;
  taskFlightId?: ScoutId;
  hint: string;
}
