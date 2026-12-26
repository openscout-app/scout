/**
 * Native swarm DAG planning, epoch-fenced checkpoint publication, CAS lane
 * head guards, downstream unblocking, and iterative feedback-loop reopening.
 */
import { checkpointRunState, enforceRunTransition, workRunStop } from "./work-run.js";
import { createHash, randomUUID } from "node:crypto";

import {
  WORK_CLAIM_METADATA_KEY,
  WORK_REVISION_METADATA_KEY,
  WORK_SWARM_ATTEMPTS_METADATA_KEY,
  WORK_SWARM_CHECKPOINTS_METADATA_KEY,
  WORK_SWARM_CHECKPOINT_RECEIPTS_METADATA_KEY,
  WORK_SWARM_LIMITS,
  WORK_SWARM_NODE_METADATA_KEY,
  WORK_SWARM_ROOT_METADATA_KEY,
  computeSwarmBackEdges,
  computeUnmetWorkNeeds,
  computeWorkCardSwarmView,
  resolvePublishedLaneHeadCommit,
  serializeCheckpoint,
  validateCheckpoint,
  validateSafeContextPaths,
  workClaimOf,
  workClaimStatus,
  workRevisionOf,
  workSwarmNodeOf,
  workSwarmRootOf,
  workTaskAttemptsOf,
  workTaskCheckpointsOf,
  type CollaborationEvent,
  type CollaborationEventKind,
  type CollaborationPriority,
  type CollaborationRecord,
  type ScoutCheckpoint,
  type WorkItemRecord,
  type WorkSwarmNodeMeta,
  type WorkSwarmPlanRequest,
  type WorkSwarmPlanResponse,
  type WorkSwarmPlannedTask,
  type WorkSwarmRootMeta,
  type WorkTaskAttempt,
  type WorkTaskCheckpoint,
  type WorkTaskCheckpointArtifact,
  type WorkTaskCheckpointRequest,
  type WorkTaskCheckpointResponse,
  type WorkTaskCheckpointStatus,
} from "@openscout/protocol";

import type { BrokerJournalEntry } from "./broker-mutations.js";
import {
  WORK_CLAIM_GENERATION_METADATA_KEY,
  holdsWorkClaim,
  lastClaimGeneration,
  workClaimConflict,
} from "./broker-work-claims.js";

const VALID_PRIORITIES = new Set<CollaborationPriority>(["low", "normal", "high", "urgent"]);
const VALID_CHECKPOINT_STATUSES = new Set<WorkTaskCheckpointStatus>([
  "progress",
  "handoff",
  "review",
  "done",
  "failed",
]);

export class WorkSwarmError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

export interface PlanNativeWorkSwarmContext {
  actorId: string;
  now: number;
  existingRecords: Readonly<Record<string, CollaborationRecord>>;
  defaultConversationId?: string;
  createId?: (prefix: string) => string;
}

export interface PlannedNativeWorkSwarm {
  response: WorkSwarmPlanResponse;
  entries: BrokerJournalEntry[];
}

export interface PlanWorkTaskCheckpointContext {
  actorId: string;
  isOperator: boolean;
  now: number;
  allRecords: Readonly<Record<string, CollaborationRecord>>;
  createId?: (prefix: string) => string;
}

interface WorkCheckpointReceipt {
  requestId: string;
  requestSha256: string;
  response: WorkTaskCheckpointResponse;
}

export interface PlannedWorkTaskCheckpoint {
  response: WorkTaskCheckpointResponse;
  entries: BrokerJournalEntry[];
}

function sha256Json(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function trimmedOrNull(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const next = value.trim();
  return next.length > 0 ? next : null;
}

function trimmedOrUndefined(value: string | null | undefined): string | undefined {
  return trimmedOrNull(value) ?? undefined;
}

function dedupeStrings(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function contextPathsFor(paths: string[] | undefined, label: string): string[] {
  if (paths !== undefined && !Array.isArray(paths)) throw new WorkSwarmError(400, `${label} must be an array.`);
  try {
    return validateSafeContextPaths(paths, label);
  } catch (error) {
    throw new WorkSwarmError(400, error instanceof Error ? error.message : String(error));
  }
}

function taskRefs(refs: string[] | undefined, label: string): string[] {
  if (refs === undefined) return [];
  if (!Array.isArray(refs)) throw new WorkSwarmError(400, `${label} must be an array.`);
  return refs.map(entry => trimmedOrNull(entry) ?? "");
}

function mintUniqueId(
  prefix: string,
  existing: Readonly<Record<string, CollaborationRecord>>,
  used: Set<string>,
  createId?: (prefix: string) => string,
): string {
  for (let attempt = 0; attempt < 32; attempt += 1) {
    const candidate = createId ? createId(prefix) : `${prefix}-${randomUUID().slice(0, 12)}`;
    if (!existing[candidate] && !used.has(candidate)) {
      used.add(candidate);
      return candidate;
    }
  }
  const fallback = `${prefix}-${randomUUID()}`;
  used.add(fallback);
  return fallback;
}

function collectSwarmNodesForRoot(
  rootWorkId: string,
  allRecords: Readonly<Record<string, CollaborationRecord>>,
): Map<string, { needs: readonly string[] }> {
  const root = allRecords[rootWorkId];
  const rootMeta = workSwarmRootOf(root);
  const candidateIds = rootMeta?.taskWorkIds?.length
    ? rootMeta.taskWorkIds
    : Object.keys(allRecords);
  const nodes = new Map<string, { needs: readonly string[] }>();
  for (const id of candidateIds) {
    const rec = allRecords[id];
    const meta = workSwarmNodeOf(rec);
    if (meta && meta.rootWorkId === rootWorkId) {
      nodes.set(id, { needs: meta.needs });
    }
  }
  return nodes;
}

/** Cache DFS results per root for a single board snapshot or checkpoint batch. */
export function swarmBackEdgesFor(allRecords: Readonly<Record<string, CollaborationRecord>>) {
  const byRoot = new Map<string, Set<string>>();
  return (rootWorkId: string): Set<string> => {
    let edges = byRoot.get(rootWorkId);
    if (!edges) {
      edges = computeSwarmBackEdges(collectSwarmNodesForRoot(rootWorkId, allRecords));
      byRoot.set(rootWorkId, edges);
    }
    return edges;
  };
}

function normalizePlanInput(request: WorkSwarmPlanRequest, actorId: string, conversationId?: string) {
  const title = trimmedOrNull(request.title);
  if (!title) {
    throw new WorkSwarmError(400, "Swarm plan title is required.");
  }
  if (!Array.isArray(request.tasks) || request.tasks.length === 0) {
    throw new WorkSwarmError(400, "Swarm plan requires at least one task.");
  }
  if (request.tasks.length > WORK_SWARM_LIMITS.maxPlanTasks) {
    throw new WorkSwarmError(400, `Swarm plan exceeds max tasks (${WORK_SWARM_LIMITS.maxPlanTasks}).`);
  }

  const seenKeys = new Set<string>();
  const normalizedTasks = request.tasks.map((task, index) => {
    const key = trimmedOrNull(task?.key);
    if (!key) {
      throw new WorkSwarmError(400, `tasks[${index}].key is required.`);
    }
    if (seenKeys.has(key)) {
      throw new WorkSwarmError(400, `Duplicate task key "${key}" in swarm plan.`);
    }
    seenKeys.add(key);

    const taskTitle = trimmedOrNull(task?.title);
    if (!taskTitle) {
      throw new WorkSwarmError(400, `tasks[${index}].title is required.`);
    }

    if (task.priority !== undefined && !VALID_PRIORITIES.has(task.priority)) {
      throw new WorkSwarmError(400, `tasks[${index}].priority must be low, normal, high, or urgent.`);
    }

    return {
      key,
      title: taskTitle,
      summary: trimmedOrNull(task.summary),
      lane: trimmedOrNull(task.lane),
      stage: trimmedOrNull(task.stage),
      priority: task.priority ?? null,
      ownerId: trimmedOrNull(task.ownerId),
      harness: trimmedOrNull(task.harness),
      model: trimmedOrNull(task.model),
      needs: taskRefs(task.needs, `tasks[${index}].needs`),
      feedsBackTo: taskRefs(task.feedsBackTo, `tasks[${index}].feedsBackTo`),
      contextPaths: contextPathsFor(task.contextPaths, `tasks[${index}].contextPaths`),
    };
  });

  const summary = trimmedOrNull(request.summary);
  const parentId = trimmedOrNull(request.parentId);
  const lifecycleId = trimmedOrNull(request.lifecycleId);
  const deputizeLead = request.deputizeLead !== false;
  const requestId = trimmedOrUndefined(request.requestId);

  const canonical = {
    actorId,
    conversationId,
    title,
    summary,
    parentId,
    lifecycleId,
    deputizeLead,
    tasks: normalizedTasks,
  };

  return {
    ...canonical,
    requestId,
    requestSha256: sha256Json(canonical),
  };
}

function reconstructPlanResponse(
  existingRoot: WorkItemRecord,
  rootMeta: WorkSwarmRootMeta,
  existingRecords: Readonly<Record<string, CollaborationRecord>>,
  now: number,
): WorkSwarmPlanResponse {
  const nodes = collectSwarmNodesForRoot(existingRoot.id, existingRecords);
  const backEdges = computeSwarmBackEdges(nodes);
  const tasks: WorkSwarmPlannedTask[] = [];

  for (const workId of rootMeta.taskWorkIds) {
    const rec = existingRecords[workId];
    if (!rec || rec.kind !== "work_item") continue;
    const swarmView = computeWorkCardSwarmView(rec, existingRecords, now, backEdges);
    if (!swarmView) continue;
    tasks.push({
      key: swarmView.key,
      workId: rec.id,
      title: rec.title,
      lane: swarmView.lane,
      stage: swarmView.stage,
      needs: swarmView.needs,
      feedsBackTo: swarmView.feedsBackTo,
      unmetNeeds: swarmView.unmetNeeds,
      readiness: swarmView.readiness,
      contextPaths: workSwarmNodeOf(rec)?.contextPaths ?? [],
    });
  }

  return {
    rootWorkId: existingRoot.id,
    parentWorkId: rootMeta.parentWorkId,
    title: existingRoot.title,
    deputizeLead: rootMeta.deputizeLead,
    tasks,
    readyWorkIds: tasks.filter((task) => task.readiness === "ready").map((task) => task.workId),
    backEdges: [...backEdges].sort(),
    idempotentReplay: true,
  };
}

export function planNativeWorkSwarm(
  request: WorkSwarmPlanRequest,
  context: PlanNativeWorkSwarmContext,
): PlannedNativeWorkSwarm {
  const leadActorId = context.actorId.trim() || "operator";
  const conversationId = trimmedOrUndefined(request.conversationId) ?? trimmedOrUndefined(context.defaultConversationId);
  const normalized = normalizePlanInput(request, leadActorId, conversationId);

  if (normalized.requestId) {
    for (const candidate of Object.values(context.existingRecords)) {
      if (candidate.kind !== "work_item") continue;
      const rootMeta = workSwarmRootOf(candidate);
      if (rootMeta?.requestId !== normalized.requestId) continue;
      if (rootMeta.requestSha256 !== normalized.requestSha256) {
        throw new WorkSwarmError(
          409,
          `Swarm plan requestId "${normalized.requestId}" was already used with a different payload.`,
          "request_id_conflict",
        );
      }
      return {
        response: reconstructPlanResponse(candidate, rootMeta, context.existingRecords, context.now),
        entries: [],
      };
    }
  }

  if (normalized.parentId && context.existingRecords[normalized.parentId]?.kind !== "work_item") {
    throw new WorkSwarmError(404, `No work item ${normalized.parentId}.`);
  }

  const usedIds = new Set<string>();
  const rootWorkId = mintUniqueId("swarm", context.existingRecords, usedIds, context.createId);
  const keyToWorkId = new Map<string, string>();
  for (const task of normalized.tasks) {
    const workId = mintUniqueId("work", context.existingRecords, usedIds, context.createId);
    keyToWorkId.set(task.key, workId);
  }

  const resolveRef = (ref: string, selfKey: string, selfWorkId: string, field: "needs" | "feedsBackTo"): string => {
    if (!ref) {
      throw new WorkSwarmError(400, `Task "${selfKey}" has an empty ${field} entry.`);
    }
    const localTarget = keyToWorkId.get(ref);
    const resolved = localTarget ?? (context.existingRecords[ref]?.kind === "work_item" ? ref : undefined);
    if (!resolved) {
      throw new WorkSwarmError(400, `Task "${selfKey}" ${field} references unknown task key or workId "${ref}".`);
    }
    if (field === "needs" && resolved === selfWorkId) {
      throw new WorkSwarmError(400, `Task "${selfKey}" cannot depend on itself.`);
    }
    return resolved;
  };

  const resolvedTasks = normalized.tasks.map((task) => {
    const workId = keyToWorkId.get(task.key)!;
    const needs = dedupeStrings(task.needs.map((ref) => resolveRef(ref, task.key, workId, "needs")));
    const feedsBackTo = dedupeStrings(task.feedsBackTo.map((ref) => resolveRef(ref, task.key, workId, "feedsBackTo")));
    return { ...task, workId, needs, feedsBackTo };
  });

  const nodeMap = new Map<string, { needs: readonly string[] }>();
  for (const task of resolvedTasks) {
    nodeMap.set(task.workId, { needs: task.needs });
  }
  const backEdges = computeSwarmBackEdges(nodeMap);

  const taskWorkIds = resolvedTasks.map((task) => task.workId);

  const rootMeta: WorkSwarmRootMeta = {
    version: 1,
    leadActorId,
    deputizeLead: normalized.deputizeLead,
    parentWorkId: normalized.parentId,
    taskWorkIds,
    ...(normalized.requestId ? { requestId: normalized.requestId, requestSha256: normalized.requestSha256 } : {}),
  };

  const rootRecord: WorkItemRecord = {
    id: rootWorkId,
    kind: "work_item",
    title: normalized.title,
    ...(normalized.summary ? { summary: normalized.summary } : {}),
    createdById: leadActorId,
    requestedById: leadActorId,
    ownerId: leadActorId,
    nextMoveOwnerId: leadActorId,
    ...(conversationId ? { conversationId } : {}),
    ...(normalized.parentId ? { parentId: normalized.parentId } : {}),
    state: "open",
    acceptanceState: "none",
    createdAt: context.now,
    updatedAt: context.now,
    relations: taskWorkIds.map((targetId) => ({ kind: "spawns" as const, targetId })),
    metadata: {
      [WORK_SWARM_ROOT_METADATA_KEY]: rootMeta,
      ...(normalized.lifecycleId ? { workLifecycleId: normalized.lifecycleId } : {}),
    },
  };

  const draftRecords: Record<string, CollaborationRecord> = {
    ...context.existingRecords,
    [rootWorkId]: rootRecord,
  };

  const baseTaskRecords: WorkItemRecord[] = resolvedTasks.map((task) => {
    const ownerId = task.ownerId ?? leadActorId;
    const nodeMeta: WorkSwarmNodeMeta = {
      rootWorkId,
      key: task.key,
      lane: task.lane,
      stage: task.stage,
      needs: task.needs,
      feedsBackTo: task.feedsBackTo,
      contextPaths: task.contextPaths,
      preferredHarness: task.harness,
      preferredModel: task.model,
    };
    const record: WorkItemRecord = {
      id: task.workId,
      kind: "work_item",
      title: task.title,
      ...(task.summary ? { summary: task.summary } : {}),
      createdById: leadActorId,
      requestedById: leadActorId,
      ownerId,
      nextMoveOwnerId: ownerId,
      ...(conversationId ? { conversationId } : {}),
      parentId: rootWorkId,
      ...(task.priority ? { priority: task.priority } : {}),
      ...(task.needs.length > 0 ? { relations: task.needs.map((targetId) => ({ kind: "depends_on" as const, targetId })) } : {}),
      state: "open",
      acceptanceState: "none",
      createdAt: context.now,
      updatedAt: context.now,
      metadata: {
        [WORK_SWARM_NODE_METADATA_KEY]: nodeMeta,
        ...(normalized.lifecycleId ? { workLifecycleId: normalized.lifecycleId } : {}),
      },
    };
    draftRecords[record.id] = record;
    return record;
  });

  const usedEventIds = new Set<string>();
  const makeEventId = () => mintUniqueId("evt", {}, usedEventIds, context.createId);

  const rootEvent: CollaborationEvent = {
    id: makeEventId(),
    recordId: rootWorkId,
    recordKind: "work_item",
    kind: "created",
    actorId: leadActorId,
    at: context.now,
    summary: `Planned swarm "${normalized.title}" with ${resolvedTasks.length} task${resolvedTasks.length === 1 ? "" : "s"}.`,
    metadata: { workSwarm: { action: "plan", rootWorkId, taskWorkIds } },
  };

  const entries: BrokerJournalEntry[] = [
    { kind: "collaboration.record", record: rootRecord },
    { kind: "collaboration.event.record", event: rootEvent },
  ];

  const plannedTasks: WorkSwarmPlannedTask[] = [];

  for (let index = 0; index < baseTaskRecords.length; index += 1) {
    const draft = baseTaskRecords[index]!;
    const spec = resolvedTasks[index]!;
    const { unmetNeeds } = computeUnmetWorkNeeds(draft, draftRecords, backEdges);
    const waiting = unmetNeeds.length > 0;
    const finalized: WorkItemRecord = waiting
      ? {
          ...draft,
          state: "waiting",
          waitingOn: {
            kind: "work_item",
            targetId: unmetNeeds[0]!,
            label: "Waiting on prerequisite tasks",
          },
        }
      : draft;

    const taskEvent: CollaborationEvent = {
      id: makeEventId(),
      recordId: finalized.id,
      recordKind: "work_item",
      kind: "created",
      actorId: leadActorId,
      at: context.now,
      summary: waiting
        ? `Planned task "${spec.key}" waiting on ${unmetNeeds.join(", ")}.`
        : `Planned ready task "${spec.key}".`,
      metadata: { workSwarmNode: { rootWorkId, key: spec.key } },
    };

    entries.push({ kind: "collaboration.record", record: finalized });
    entries.push({ kind: "collaboration.event.record", event: taskEvent });

    plannedTasks.push({
      key: spec.key,
      workId: finalized.id,
      title: finalized.title,
      lane: spec.lane,
      stage: spec.stage,
      needs: spec.needs,
      feedsBackTo: spec.feedsBackTo,
      unmetNeeds,
      readiness: waiting ? "waiting" : "ready",
      contextPaths: spec.contextPaths,
    });
  }

  const response: WorkSwarmPlanResponse = {
    rootWorkId,
    parentWorkId: normalized.parentId,
    title: normalized.title,
    deputizeLead: normalized.deputizeLead,
    tasks: plannedTasks,
    readyWorkIds: plannedTasks.filter((task) => task.readiness === "ready").map((task) => task.workId),
    backEdges: [...backEdges].sort(),
  };

  return { response, entries };
}

function normalizeArtifacts(
  rawArtifacts: WorkTaskCheckpointRequest["artifacts"],
): WorkTaskCheckpointArtifact[] {
  if (rawArtifacts === undefined) return [];
  if (!Array.isArray(rawArtifacts)) {
    throw new WorkSwarmError(400, "artifacts must be an array.");
  }
  if (rawArtifacts.length > WORK_SWARM_LIMITS.maxArtifacts) {
    throw new WorkSwarmError(400, `artifacts exceeds max (${WORK_SWARM_LIMITS.maxArtifacts}).`);
  }
  const seen = new Set<string>();
  const out: WorkTaskCheckpointArtifact[] = [];
  for (let index = 0; index < rawArtifacts.length; index += 1) {
    const entry = rawArtifacts[index];
    if (!entry || typeof entry !== "object") {
      throw new WorkSwarmError(400, `artifacts[${index}] must be an object.`);
    }
    const [validatedPath] = contextPathsFor([entry.path], `artifacts[${index}].path`);
    if (seen.has(validatedPath)) {
      throw new WorkSwarmError(400, `artifacts[${index}].path is duplicated: "${validatedPath}".`);
    }
    seen.add(validatedPath);

    let byteSize: number | undefined;
    if (entry.byteSize !== undefined) {
      if (typeof entry.byteSize !== "number" || !Number.isFinite(entry.byteSize) || entry.byteSize < 0) {
        throw new WorkSwarmError(400, `artifacts[${index}].byteSize must be a non-negative number.`);
      }
      byteSize = Math.round(entry.byteSize);
    }

    out.push({
      path: validatedPath,
      sha256: trimmedOrNull(entry.sha256),
      ...(byteSize !== undefined ? { byteSize } : {}),
    });
  }
  return out;
}

function checkpointEventKind(status: WorkTaskCheckpointStatus): CollaborationEventKind {
  switch (status) {
    case "done": return "done";
    case "review": return "review_requested";
    case "handoff": return "handoff";
    case "failed": return "waiting";
    case "progress": return "progressed";
  }
}

// The protocol selects the newest lane head by timestamp. Two serialized
// writes can share a millisecond; sibling order must never decide which won.
function publicationTime(
  record: WorkItemRecord,
  node: WorkSwarmNodeMeta | undefined,
  context: PlanWorkTaskCheckpointContext,
): number {
  if (!node?.lane) return context.now;
  const records = context.allRecords;
  const ids = workSwarmRootOf(records[node.rootWorkId])?.taskWorkIds ?? Object.keys(records);
  let at = context.now;
  for (const id of ids) {
    const sibling = records[id];
    const other = workSwarmNodeOf(sibling);
    if (other?.rootWorkId !== node.rootWorkId || other.lane !== node.lane) continue;
    for (const cp of workTaskCheckpointsOf(sibling)) {
      if (cp.headCommit) at = Math.max(at, cp.createdAt + 1);
    }
  }
  return at;
}

export function planWorkTaskCheckpoint(
  record: WorkItemRecord,
  request: WorkTaskCheckpointRequest,
  context: PlanWorkTaskCheckpointContext,
): PlannedWorkTaskCheckpoint {
  const status: WorkTaskCheckpointStatus = request.status ?? "progress";
  if (!VALID_CHECKPOINT_STATUSES.has(status)) {
    throw new WorkSwarmError(400, `Invalid checkpoint status "${String(status)}". Use progress, handoff, review, done, or failed.`);
  }

  const summary = trimmedOrNull(request.summary);
  if (!summary) {
    throw new WorkSwarmError(400, "Checkpoint summary is required.");
  }
  if (summary.length > WORK_SWARM_LIMITS.maxSummaryCharacters) {
    throw new WorkSwarmError(400, `Checkpoint summary exceeds max (${WORK_SWARM_LIMITS.maxSummaryCharacters} characters).`);
  }

  if (request.expectedHeadCommit !== undefined && request.expectedHeadCommit !== null && !trimmedOrNull(request.expectedHeadCommit)) {
    throw new WorkSwarmError(400, "expectedHeadCommit must be a non-empty string or null.");
  }
  const contextPaths = contextPathsFor(request.contextPaths, "contextPaths");
  const artifacts = normalizeArtifacts(request.artifacts);

  let verification: ScoutCheckpoint | null = null;
  if (request.verification !== undefined && request.verification !== null) {
    if (record.runContract && record.metadata?.planIntegrationReady === false) {
      throw new WorkSwarmError(409, "Finish the required assignments before submitting integration checks.");
    }
    const validated = validateCheckpoint(request.verification);
    if (!validated.ok) {
      throw new WorkSwarmError(400, `Invalid verification checkpoint: ${validated.errors.join("; ")}`);
    }
    verification = validated.checkpoint;
  }

  const branch = trimmedOrNull(request.branch);
  const headCommit = trimmedOrNull(request.headCommit);
  const suppliedContentSha256 = trimmedOrNull(request.contentSha256);
  const requestId = trimmedOrUndefined(request.requestId);
  const reopenFeedbackTargets = request.reopenFeedbackTargets === true;

  const sessionAddress = trimmedOrUndefined(request.sessionAddress);
  const requestSha256 = sha256Json({
    workId: record.id,
    actorId: context.actorId,
    sessionAddress,
    leaseGeneration: request.leaseGeneration,
    force: request.force === true,
    status,
    summary,
    branch,
    headCommit,
    expectedHeadCommit: request.expectedHeadCommit === undefined ? undefined : trimmedOrNull(request.expectedHeadCommit),
    contentSha256: suppliedContentSha256,
    contextPaths,
    artifacts,
    verification: verification ? serializeCheckpoint(verification) : null,
    reopenFeedbackTargets,
  });

  const existingCheckpoints = workTaskCheckpointsOf(record);
  const ledger = record.metadata?.[WORK_SWARM_CHECKPOINT_RECEIPTS_METADATA_KEY];
  const receipts: WorkCheckpointReceipt[] = Array.isArray(ledger) ? ledger : [];
  if (requestId) {
    const receipt = receipts.find(entry => entry.requestId === requestId);
    // Older records only have an idempotency key on the checkpoint itself.
    const existing = receipt ?? existingCheckpoints.find(cp => cp.requestId === requestId);
    if (existing) {
      if (existing.requestSha256 !== requestSha256) {
        throw new WorkSwarmError(
          409,
          `Checkpoint requestId "${requestId}" was already used with a different payload.`,
          "request_id_conflict",
        );
      }
      if ("response" in existing) {
        return { response: { ...existing.response, idempotentReplay: true }, entries: [] };
      }
      return {
        response: {
          workId: record.id,
          state: record.state,
          checkpoint: existing,
          claimReleased: existing.status === "done" || existing.status === "failed",
          newlyReadyWorkIds: [],
          reopenedFeedbackWorkIds: [],
          idempotentReplay: true,
        },
        entries: [],
      };
    }
  }

  const claim = workClaimOf(record);
  const statusOfClaim = workClaimStatus(claim, context.now);
  const operatorForce = request.force === true && context.isOperator;

  if (!operatorForce) {
    if (!claim || statusOfClaim !== "active") {
      throw workClaimConflict(
        "work_claim_not_held",
        record,
        `Checkpoint refused: ${context.actorId} holds no active claim on ${record.id}.`,
        "Claim the item via POST /v1/work/claim and pass its leaseGeneration.",
        context.now,
        claim,
      );
    }
    if (!holdsWorkClaim(claim, context.actorId, sessionAddress)) {
      throw workClaimConflict(
        "work_claim_held",
        record,
        `Checkpoint refused: ${record.id} is actively claimed by ${claim.claimantId}.`,
        `Wait for ${claim.claimantId} to finish or release the claim.`,
        context.now,
        claim,
      );
    }
    if (request.leaseGeneration === undefined || request.leaseGeneration !== claim.leaseGeneration) {
      throw workClaimConflict(
        "work_claim_stale_generation",
        record,
        request.leaseGeneration === undefined
          ? `Checkpoint refused: ${record.id} is at lease generation ${claim.leaseGeneration}; the request names none.`
          : `Checkpoint refused: lease generation ${request.leaseGeneration} is stale; ${record.id} is at generation ${claim.leaseGeneration}.`,
        request.leaseGeneration === undefined
          ? "Pass the active leaseGeneration from your claim."
          : "Stop work on this stale attempt, or re-read the item and use its current generation.",
        context.now,
        claim,
      );
    }
  }

  const node = workSwarmNodeOf(record);
  if (request.expectedHeadCommit !== undefined) {
    const currentHeadCommit = resolvePublishedLaneHeadCommit(record, node, existingCheckpoints, context.allRecords);
    const expectedHead = trimmedOrNull(request.expectedHeadCommit);
    if (currentHeadCommit !== expectedHead) {
      throw workClaimConflict(
        "work_claim_head_conflict",
        record,
        `Checkpoint refused: lane head commit is ${currentHeadCommit ?? "none"}, expected ${expectedHead ?? "none"}.`,
        `Rebase or sync against lane head ${currentHeadCommit ?? "null"} and retry with expectedHeadCommit: ${currentHeadCommit ?? "null"}.`,
        context.now,
        claim,
        { currentHeadCommit },
      );
    }
  }

  const leaseGeneration =
    !operatorForce && claim
      ? claim.leaseGeneration
      : request.leaseGeneration ?? claim?.leaseGeneration ?? lastClaimGeneration(record);

  const contentSha256 =
    suppliedContentSha256
    ?? sha256Json({
      workId: record.id,
      status,
      summary,
      branch,
      headCommit,
      contextPaths,
      artifacts,
      verification: verification ? serializeCheckpoint(verification) : null,
    });

  const usedIds = new Set(existingCheckpoints.map(cp => cp.id));
  const makeId = (prefix: string) => mintUniqueId(prefix, {}, usedIds, context.createId);

  const prevCheckpoint = existingCheckpoints.at(-1) ?? null;
  const checkpoint: WorkTaskCheckpoint = {
    id: makeId("chk"),
    parentCheckpointId: prevCheckpoint?.id ?? null,
    workId: record.id,
    leaseGeneration,
    actorId: context.actorId,
    createdAt: headCommit ? publicationTime(record, node, context) : context.now,
    status,
    summary,
    branch,
    headCommit,
    contentSha256,
    contextPaths,
    artifacts,
    ...(verification ? { verification } : {}),
    ...(requestId ? { requestId, requestSha256 } : {}),
  };

  const nextCheckpoints = [...existingCheckpoints, checkpoint].slice(-WORK_SWARM_LIMITS.maxCheckpointsPerTask);
  // Progress without a revision must not evict the last published CAS head.
  if (!nextCheckpoints.some(cp => cp.headCommit)) {
    const priorHead = [...existingCheckpoints].reverse().find(cp => cp.headCommit);
    if (priorHead) nextCheckpoints[0] = priorHead;
  }

  const existingAttempts = workTaskAttemptsOf(record);
  let matchedAttempt = false;
  const nextAttempts: WorkTaskAttempt[] = existingAttempts.map((attempt, idx) => {
    const isMatch =
      !matchedAttempt
      && attempt.leaseGeneration === leaseGeneration
      && (attempt.outcome === "active" || idx === existingAttempts.length - 1);
    if (!isMatch) return attempt;
    matchedAttempt = true;
    const updated = { ...attempt, checkpointId: checkpoint.id, summary };
    if (status === "progress" || status === "handoff") {
      if (statusOfClaim === "active" && claim?.leaseGeneration === leaseGeneration) {
        updated.outcome = "active";
        delete updated.endedAt;
      }
    } else {
      updated.outcome = status === "done" ? "completed" : status;
      updated.endedAt = context.now;
    }
    return updated;
  });

  const shouldDropClaim = status === "done" || status === "failed";
  const claimReleased = Boolean(claim && shouldDropClaim);

  const nextMetadata: Record<string, unknown> = {
    ...(record.metadata ?? {}),
    [WORK_SWARM_CHECKPOINTS_METADATA_KEY]: nextCheckpoints,
    ...(record.runContract ? { runState: checkpointRunState(record, checkpoint) } : {}),
    [WORK_REVISION_METADATA_KEY]: workRevisionOf(record) + 1,
  };
  if (nextAttempts.length > 0) {
    nextMetadata[WORK_SWARM_ATTEMPTS_METADATA_KEY] = nextAttempts.slice(-WORK_SWARM_LIMITS.maxAttemptsPerTask);
  }
  if (shouldDropClaim) {
    const gen = lastClaimGeneration(record);
    if (gen > 0) nextMetadata[WORK_CLAIM_GENERATION_METADATA_KEY] = gen;
    delete nextMetadata[WORK_CLAIM_METADATA_KEY];
  }

  let nextState: WorkItemRecord["state"];
  let waitingOn: WorkItemRecord["waitingOn"] = undefined;
  let startedAt = record.startedAt;
  let reviewRequestedAt = record.reviewRequestedAt;
  let completedAt = record.completedAt;

  if (status === "done") {
    nextState = "done";
    completedAt = record.completedAt ?? context.now;
  } else if (status === "review") {
    nextState = "review";
    reviewRequestedAt = context.now;
    completedAt = undefined;
  } else if (status === "failed") {
    nextState = "waiting";
    waitingOn = { kind: "condition", label: summary.slice(0, 200) };
    completedAt = undefined;
  } else {
    nextState = "working";
    startedAt = record.startedAt ?? context.now;
    completedAt = undefined;
  }

  let updatedRecord: WorkItemRecord = {
    ...record,
    state: nextState,
    updatedAt: Math.max(context.now, record.updatedAt),
    progress: {
      ...(record.progress ?? {}),
      checkpoint: checkpoint.id,
      summary,
    },
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(reviewRequestedAt !== undefined ? { reviewRequestedAt } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(waitingOn ? { waitingOn } : {}),
    metadata: nextMetadata,
  };
  if (!waitingOn) delete updatedRecord.waitingOn;
  if (completedAt === undefined) delete updatedRecord.completedAt;

  updatedRecord = enforceRunTransition(record, updatedRecord, context.now);
  if (updatedRecord.runContract && updatedRecord.state === "review") {
    const green = workRunStop(updatedRecord, context.now).probes.every(probe => probe.state === "succeeded");
    updatedRecord.nextMoveOwnerId = green
      ? updatedRecord.runContract.acceptance.by : updatedRecord.runContract.writer.ownerId;
  }

  const checkpointEvent: CollaborationEvent = {
    id: makeId("evt"),
    recordId: updatedRecord.id,
    recordKind: "work_item",
    kind: checkpointEventKind(status),
    actorId: context.actorId,
    at: context.now,
    summary,
    metadata: { workCheckpoint: checkpoint },
  };

  const entries: BrokerJournalEntry[] = [
    { kind: "collaboration.record", record: updatedRecord },
    { kind: "collaboration.event.record", event: checkpointEvent },
  ];

  const updatedAllRecords: Record<string, CollaborationRecord> = {
    ...context.allRecords,
    [updatedRecord.id]: updatedRecord,
  };

  const newlyReadyWorkIds: string[] = [];
  if (updatedRecord.state === "done") {
    const getBackEdges = swarmBackEdgesFor(updatedAllRecords);
    for (const candidate of Object.values(updatedAllRecords)) {
      if (candidate.kind !== "work_item" || candidate.id === updatedRecord.id) continue;
      const candidateNode = workSwarmNodeOf(candidate);
      if (!candidateNode || !candidateNode.needs.includes(updatedRecord.id)) continue;
      // A previously unblocked card can be waiting again after a feedback pass.
      const waiting = candidate.state === "waiting" && candidate.waitingOn?.kind === "work_item"
        && candidateNode.needs.includes(candidate.waitingOn.targetId ?? "");
      if (!waiting && candidate.state !== "open") continue;

      const backEdges = getBackEdges(candidateNode.rootWorkId);
      if (backEdges.has(`${updatedRecord.id}->${candidate.id}`)) continue;

      const { unmetNeeds } = computeUnmetWorkNeeds(candidate, updatedAllRecords, backEdges);
      if (unmetNeeds.length > 0) continue;
      newlyReadyWorkIds.push(candidate.id);
      if (!waiting) continue;

      const unblocked: WorkItemRecord = {
        ...candidate,
        state: "open",
        updatedAt: Math.max(context.now, candidate.updatedAt),
        metadata: {
          ...(candidate.metadata ?? {}),
          [WORK_REVISION_METADATA_KEY]: workRevisionOf(candidate) + 1,
        },
      };
      delete unblocked.waitingOn;
      updatedAllRecords[unblocked.id] = unblocked;

      entries.push({ kind: "collaboration.record", record: unblocked });
      entries.push({
        kind: "collaboration.event.record",
        event: {
          id: makeId("evt"),
          recordId: unblocked.id,
          recordKind: "work_item",
          kind: "progressed",
          actorId: context.actorId,
          at: context.now,
          summary: `Unblocked after ${updatedRecord.id} completed.`,
          metadata: { workSwarmUnblock: { byWorkId: updatedRecord.id, checkpointId: checkpoint.id } },
        },
      });
    }
  }

  const reopenedFeedbackWorkIds: string[] = [];
  if (reopenFeedbackTargets && (status === "review" || status === "handoff") && node?.feedsBackTo.length) {
    for (const targetId of node.feedsBackTo) {
      const target = updatedAllRecords[targetId];
      if (!target || target.kind !== "work_item" || target.id === updatedRecord.id) continue;
      if (target.state !== "done") continue;
      const shouldMarkReopened = target.acceptanceState === "accepted" || target.acceptanceState === "none";
      const targetMetadata = {
        ...target.metadata,
        [WORK_REVISION_METADATA_KEY]: workRevisionOf(target) + 1,
      };
      const ownerId = target.ownerId ?? context.actorId;
      const reopened: WorkItemRecord = {
        ...target,
        state: "open",
        ownerId,
        nextMoveOwnerId: target.nextMoveOwnerId ?? ownerId,
        acceptanceState: shouldMarkReopened ? "reopened" : target.acceptanceState,
        ...(shouldMarkReopened ? { requestedById: target.requestedById ?? context.actorId } : {}),
        updatedAt: Math.max(context.now, target.updatedAt),
        metadata: targetMetadata,
      };
      delete reopened.waitingOn;
      delete reopened.completedAt;
      updatedAllRecords[reopened.id] = reopened;
      reopenedFeedbackWorkIds.push(reopened.id);

      entries.push({ kind: "collaboration.record", record: reopened });
      entries.push({
        kind: "collaboration.event.record",
        event: {
          id: makeId("evt"),
          recordId: reopened.id,
          recordKind: "work_item",
          kind: "reopened",
          actorId: context.actorId,
          at: context.now,
          summary: `Reopened by feedback from ${updatedRecord.id}: ${summary}`,
          metadata: { workSwarmFeedback: { fromWorkId: updatedRecord.id, checkpointId: checkpoint.id } },
        },
      });
    }
  }

  const response: WorkTaskCheckpointResponse = {
    workId: updatedRecord.id,
    state: updatedRecord.state,
    checkpoint,
    claimReleased,
    newlyReadyWorkIds,
    reopenedFeedbackWorkIds,
  };
  // Commit the original dispatch lists in the same record as the publication.
  if (requestId) {
    nextMetadata[WORK_SWARM_CHECKPOINT_RECEIPTS_METADATA_KEY] = [
      ...receipts, { requestId, requestSha256, response },
    ].slice(-WORK_SWARM_LIMITS.maxCheckpointReceiptsPerTask);
  }
  return { response, entries };
}
