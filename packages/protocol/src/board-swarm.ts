/**
 * Native core swarm planning, dependency/feedback-loop DAG readiness,
 * epoch-fenced checkpoints, and progressive context disclosure on Scout's own
 * SQLite board (`/v1/boards`, `/v1/work/plan`, `/v1/work/claim`, `/v1/work/checkpoint`).
 *
 * Synthesizes four patterns directly into Scout's built-in records:
 *   1. Single-writer batch DAG & feedback-loop publication (LayerFS / Beads).
 *   2. Monotonic `leaseGeneration` claim & checkpoint fencing + durable epoch
 *      attempt history (`workAttempts`).
 *   3. Content-addressed (`sha256`) & Git-revision checkpoint chains (`workCheckpoints`).
 *   4. Progressive file-tree context disclosure (`contextPaths` + `upstreamContext`,
 *      Letta MemFS style) validated by `isSafeCheckpointAssetPath` so secret paths
 *      and directory escapes are rejected at the protocol boundary.
 */

import { isSafeCheckpointAssetPath, type ScoutCheckpoint } from "./checkpoint.js";
import type {
  CollaborationPriority,
  CollaborationRecord,
  WorkItemRecord,
} from "./collaboration.js";
import { workClaimOf, workClaimStatus } from "./work-claims.js";

export const WORK_SWARM_ROOT_METADATA_KEY = "workSwarm" as const;
export const WORK_SWARM_NODE_METADATA_KEY = "workSwarmNode" as const;
export const WORK_SWARM_ATTEMPTS_METADATA_KEY = "workAttempts" as const;
export const WORK_SWARM_CHECKPOINTS_METADATA_KEY = "workCheckpoints" as const;
export const WORK_SWARM_CHECKPOINT_RECEIPTS_METADATA_KEY = "workCheckpointReceipts" as const;

export const WORK_SWARM_LIMITS = {
  maxPlanTasks: 128,
  maxContextPaths: 32,
  maxArtifacts: 32,
  maxAttemptsPerTask: 24,
  maxCheckpointsPerTask: 32,
  maxCheckpointReceiptsPerTask: 512,
  maxSummaryCharacters: 4_000,
} as const;

export interface WorkSwarmRootMeta {
  version: 1;
  leadActorId: string;
  deputizeLead: boolean;
  /** Optional parent work item when this swarm was spawned fractally by an outer task. */
  parentWorkId: string | null;
  taskWorkIds: string[];
  requestId?: string;
  requestSha256?: string;
}

export interface WorkSwarmNodeMeta {
  rootWorkId: string;
  key: string;
  lane: string | null;
  stage: string | null;
  /** Forward prerequisite `workId`s. */
  needs: string[];
  /** Explicit cyclic/iterative feedback targets (`Critic -> Coder`). */
  feedsBackTo: string[];
  /** Repo-relative progressive-disclosure file paths (validated safe). */
  contextPaths: string[];
  preferredHarness?: string | null;
  preferredModel?: string | null;
}

export type WorkTaskAttemptOutcome =
  | "active"
  | "released"
  | "expired"
  | "completed"
  | "review"
  | "failed";

export interface WorkTaskAttempt {
  leaseGeneration: number;
  actorId: string;
  sessionAddress?: string;
  startedAt: number;
  endedAt?: number;
  outcome: WorkTaskAttemptOutcome;
  summary?: string | null;
  checkpointId?: string | null;
}

export type WorkTaskCheckpointStatus =
  | "progress"
  | "handoff"
  | "review"
  | "done"
  | "failed";

export interface WorkTaskCheckpointArtifact {
  /** Safe repo-relative POSIX path. */
  path: string;
  sha256: string | null;
  byteSize?: number;
}

export interface WorkTaskCheckpoint {
  id: string;
  parentCheckpointId: string | null;
  workId: string;
  leaseGeneration: number;
  actorId: string;
  createdAt: number;
  status: WorkTaskCheckpointStatus;
  summary: string;
  branch: string | null;
  headCommit: string | null;
  /** Deterministic SHA-256 digest sealing summary, revision, contextPaths, and artifacts. */
  contentSha256: string;
  /** Safe repo-relative progressive-disclosure file pointers. */
  contextPaths: string[];
  artifacts: WorkTaskCheckpointArtifact[];
  /** Optional full `scout.checkpoint/v1` verification receipt. */
  verification?: ScoutCheckpoint | null;
  /** Optional insert-once idempotency key and canonical request SHA-256 (AgentFS tool-receipt style). */
  requestId?: string;
  requestSha256?: string;
}

/** A single published checkpoint. No raw commands, file names, logs or session metadata. */
export interface WorkVerificationPass {
  checkpointId: string;
  at: number;
  headCommit: string | null;
  /** The revision the recorder observed, which can differ from the published head. */
  revision: string | null;
  status: "unchecked" | "invalid" | "unbound" | "failed" | "passed";
  total: number;
  failed: number;
  unbound: number;
}

/** Latest first. Only the selected checkpoint carries check details, even on long tasks. */
export interface WorkVerification {
  schema: "scout.work-verification/v1";
  workId: string;
  title?: string;
  asOf: number;
  laneHeadCommit: string | null;
  /** Explicit selections survive a host restoring only the tool result. */
  pinned?: boolean;
  history: WorkVerificationPass[];
  selected: (WorkVerificationPass & {
    checkedAt: number | null;
    dirty: boolean;
    checks: { label: string; exitCode: number; durationMs: number; bound: boolean }[];
  }) | null;
  /** A clean check of an earlier publication never vouches for a newer one. */
  basis: "latest" | "earlier" | "different_head" | "unknown" | "unverified";
}

export interface WorkUpstreamContext {
  workId: string;
  title: string;
  state: WorkItemRecord["state"];
  summary: string | null;
  checkpointId: string | null;
  branch: string | null;
  headCommit: string | null;
  contentSha256: string | null;
  contextPaths: string[];
}

export type BoardCardReadiness =
  | "ready"
  | "waiting"
  | "claimed"
  | "review"
  | "completed"
  | "failed";

export interface BoardCardSwarmView {
  rootWorkId: string;
  key: string;
  lane: string | null;
  stage: string | null;
  needs: string[];
  feedsBackTo: string[];
  /** Prerequisite `workId`s not yet in `done` state (excluding cycle back-edges). */
  unmetNeeds: string[];
  /** Cycle-closing edge targets detected via DFS or declared in `feedsBackTo`. */
  loopTargets: string[];
  readiness: BoardCardReadiness;
  preferredHarness: string | null;
  preferredModel: string | null;
  contextPaths: string[];
  upstreamContext: WorkUpstreamContext[];
  latestCheckpoint: WorkTaskCheckpoint | null;
  /** Latest published Git `headCommit` on this lane (or task when `lane` is null) for CAS publication. */
  laneHeadCommit: string | null;
  attempts: WorkTaskAttempt[];
}

export interface WorkSwarmPlanTaskInput {
  key: string;
  title: string;
  summary?: string;
  lane?: string;
  stage?: string;
  priority?: CollaborationPriority;
  ownerId?: string;
  harness?: string;
  model?: string;
  /** Prerequisite task `key`s within this plan or existing `workId`s. */
  needs?: string[];
  /** Feedback-loop target task `key`s within this plan or existing `workId`s. */
  feedsBackTo?: string[];
  /** Safe repo-relative file paths for progressive context disclosure. */
  contextPaths?: string[];
}

export interface WorkSwarmPlanRequest {
  title: string;
  summary?: string;
  /** Optional parent work item id for fractal swarm-of-swarms nesting. */
  parentId?: string;
  lifecycleId?: string;
  conversationId?: string;
  actorId?: string;
  /** Enables Tier 1 orchestrator deputization metadata on the root swarm item. */
  deputizeLead?: boolean;
  requestId?: string;
  tasks: WorkSwarmPlanTaskInput[];
}

export interface WorkSwarmPlannedTask {
  key: string;
  workId: string;
  title: string;
  lane: string | null;
  stage: string | null;
  needs: string[];
  feedsBackTo: string[];
  unmetNeeds: string[];
  readiness: BoardCardReadiness;
  contextPaths: string[];
}

export interface WorkSwarmPlanResponse {
  rootWorkId: string;
  parentWorkId: string | null;
  title: string;
  deputizeLead: boolean;
  tasks: WorkSwarmPlannedTask[];
  readyWorkIds: string[];
  /** Cycle back-edges (`fromWorkId->toWorkId`) tolerated without deadlocking readiness. */
  backEdges: string[];
  idempotentReplay?: boolean;
}

/** One task of a published plan as it stands now. */
export interface WorkSwarmTaskStatus {
  key: string;
  workId: string;
  readiness: BoardCardReadiness;
  unmetNeeds: string[];
  /** The summary of its latest checkpoint. */
  summary: string | null;
  updatedAt: number;
}

/** GET /v1/work/plan?workId=<root>: every task of one plan, in plan order. */
export interface WorkSwarmStatusResponse {
  rootWorkId: string;
  title: string;
  tasks: WorkSwarmTaskStatus[];
}

export interface WorkTaskCheckpointRequest {
  workId: string;
  actorId?: string;
  sessionAddress?: string;
  /** Optional idempotency key for insert-once checkpoint receipt replay. */
  requestId?: string;
  /** Must match the caller's active `leaseGeneration` unless operator forces an override. */
  leaseGeneration?: number;
  force?: boolean;
  status?: WorkTaskCheckpointStatus;
  summary: string;
  branch?: string | null;
  headCommit?: string | null;
  /**
   * Optional LayerFS-style compare-and-swap guard: when provided (`string` or `null`),
   * publication fails with `work_claim_head_conflict` unless the current published
   * `laneHeadCommit` matches `expectedHeadCommit`.
   */
  expectedHeadCommit?: string | null;
  contentSha256?: string | null;
  contextPaths?: string[];
  artifacts?: Array<{ path: string; sha256?: string | null; byteSize?: number }>;
  verification?: ScoutCheckpoint | null;
  /** When true and `feedsBackTo` targets exist on a handoff/review, reopens completed feedback targets for another pass. */
  reopenFeedbackTargets?: boolean;
}

export interface WorkTaskCheckpointResponse {
  workId: string;
  state: WorkItemRecord["state"];
  checkpoint: WorkTaskCheckpoint;
  claimReleased: boolean;
  /** Downstream cards in the swarm whose last forward `needs[]` dependency just cleared. */
  newlyReadyWorkIds: string[];
  /** Feedback targets reopened when `reopenFeedbackTargets` triggered an iterative loop pass. */
  reopenedFeedbackWorkIds: string[];
  idempotentReplay?: boolean;
}

export function validateSafeContextPaths(paths: readonly string[] | undefined, fieldLabel = "contextPaths"): string[] {
  if (!paths || paths.length === 0) return [];
  if (paths.length > WORK_SWARM_LIMITS.maxContextPaths) {
    throw new Error(`${fieldLabel} exceeds max (${WORK_SWARM_LIMITS.maxContextPaths}).`);
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of paths) {
    const trimmed = typeof raw === "string" ? raw.trim() : "";
    if (!trimmed || !isSafeCheckpointAssetPath(trimmed)) {
      throw new Error(`${fieldLabel} entry "${String(raw)}" must be a safe repo-relative path (no secrets, traversal, or absolute paths).`);
    }
    if (!seen.has(trimmed)) {
      seen.add(trimmed);
      out.push(trimmed);
    }
  }
  return out;
}

export function workSwarmRootOf(record: CollaborationRecord | undefined): WorkSwarmRootMeta | undefined {
  const raw = record?.metadata?.[WORK_SWARM_ROOT_METADATA_KEY] as Partial<WorkSwarmRootMeta> | undefined;
  if (!raw || typeof raw !== "object" || raw.version !== 1 || !Array.isArray(raw.taskWorkIds)) return undefined;
  return {
    version: 1,
    leadActorId: typeof raw.leadActorId === "string" ? raw.leadActorId : record?.createdById ?? "operator",
    deputizeLead: raw.deputizeLead === true,
    parentWorkId: typeof raw.parentWorkId === "string" ? raw.parentWorkId : null,
    taskWorkIds: raw.taskWorkIds.filter((id): id is string => typeof id === "string"),
    ...(typeof raw.requestId === "string" ? { requestId: raw.requestId } : {}),
    ...(typeof raw.requestSha256 === "string" ? { requestSha256: raw.requestSha256 } : {}),
  };
}

export function workSwarmNodeOf(record: CollaborationRecord | undefined): WorkSwarmNodeMeta | undefined {
  const raw = record?.metadata?.[WORK_SWARM_NODE_METADATA_KEY] as Partial<WorkSwarmNodeMeta> | undefined;
  if (!raw || typeof raw !== "object" || typeof raw.rootWorkId !== "string") return undefined;
  return {
    rootWorkId: raw.rootWorkId,
    key: typeof raw.key === "string" && raw.key ? raw.key : (record?.id ?? ""),
    lane: typeof raw.lane === "string" && raw.lane ? raw.lane : null,
    stage: typeof raw.stage === "string" && raw.stage ? raw.stage : null,
    needs: Array.isArray(raw.needs) ? raw.needs.filter((id): id is string => typeof id === "string") : [],
    feedsBackTo: Array.isArray(raw.feedsBackTo) ? raw.feedsBackTo.filter((id): id is string => typeof id === "string") : [],
    contextPaths: Array.isArray(raw.contextPaths)
      ? raw.contextPaths.filter((p): p is string => typeof p === "string" && isSafeCheckpointAssetPath(p))
      : [],
    preferredHarness: typeof raw.preferredHarness === "string" ? raw.preferredHarness : null,
    preferredModel: typeof raw.preferredModel === "string" ? raw.preferredModel : null,
  };
}

export function workTaskAttemptsOf(record: CollaborationRecord | undefined): WorkTaskAttempt[] {
  const raw = record?.metadata?.[WORK_SWARM_ATTEMPTS_METADATA_KEY];
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is WorkTaskAttempt =>
      Boolean(entry)
      && typeof entry === "object"
      && typeof (entry as WorkTaskAttempt).leaseGeneration === "number"
      && typeof (entry as WorkTaskAttempt).actorId === "string",
  );
}

export function workTaskCheckpointsOf(record: CollaborationRecord | undefined): WorkTaskCheckpoint[] {
  const raw = record?.metadata?.[WORK_SWARM_CHECKPOINTS_METADATA_KEY];
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (entry): entry is WorkTaskCheckpoint =>
      Boolean(entry)
      && typeof entry === "object"
      && typeof (entry as WorkTaskCheckpoint).id === "string"
      && typeof (entry as WorkTaskCheckpoint).leaseGeneration === "number",
  );
}

/**
 * Deterministic DFS cycle back-edge finder over directed `dep -> target` edges.
 * Returns `"dep->target"` keys that close a directed loop so cyclic feedback
 * topologies never deadlock initial task readiness.
 */
export function computeSwarmBackEdges(
  nodes: ReadonlyMap<string, { needs: readonly string[] }>,
): Set<string> {
  const outgoing = new Map<string, string[]>();
  for (const id of nodes.keys()) outgoing.set(id, []);
  for (const [targetId, spec] of nodes.entries()) {
    for (const depId of spec.needs) {
      if (nodes.has(depId)) {
        outgoing.get(depId)!.push(targetId);
      }
    }
  }

  const backEdges = new Set<string>();
  const state = new Map<string, "visiting" | "visited">();
  const visit = (id: string): void => {
    state.set(id, "visiting");
    for (const nextId of outgoing.get(id) ?? []) {
      const nextState = state.get(nextId);
      if (nextState === "visiting") {
        backEdges.add(`${id}->${nextId}`);
      } else if (!nextState) {
        visit(nextId);
      }
    }
    state.set(id, "visited");
  };

  for (const id of nodes.keys()) {
    if (!state.has(id)) visit(id);
  }
  return backEdges;
}

function collectSiblingNodes(
  node: WorkSwarmNodeMeta,
  allRecords: Readonly<Record<string, CollaborationRecord>>,
): Map<string, { needs: readonly string[] }> {
  const root = allRecords[node.rootWorkId];
  const rootMeta = workSwarmRootOf(root);
  const candidateIds = rootMeta?.taskWorkIds?.length
    ? rootMeta.taskWorkIds
    : Object.keys(allRecords);
  const map = new Map<string, { needs: readonly string[] }>();
  for (const id of candidateIds) {
    const rec = allRecords[id];
    const meta = workSwarmNodeOf(rec);
    if (meta && meta.rootWorkId === node.rootWorkId) {
      map.set(id, { needs: meta.needs });
    }
  }
  return map;
}

export function computeUnmetWorkNeeds(
  record: WorkItemRecord,
  allRecords: Readonly<Record<string, CollaborationRecord>>,
  precomputedBackEdges?: ReadonlySet<string>,
): { unmetNeeds: string[]; loopTargets: string[] } {
  const node = workSwarmNodeOf(record);
  if (!node) return { unmetNeeds: [], loopTargets: [] };
  const backEdges = precomputedBackEdges ?? computeSwarmBackEdges(collectSiblingNodes(node, allRecords));
  const unmetNeeds: string[] = [];
  const loopTargets = new Set<string>(node.feedsBackTo);

  for (const depId of node.needs) {
    if (backEdges.has(`${depId}->${record.id}`)) {
      loopTargets.add(depId);
      continue;
    }
    const dep = allRecords[depId];
    if (!dep || dep.kind !== "work_item" || dep.state !== "done") {
      unmetNeeds.push(depId);
    }
  }
  return { unmetNeeds, loopTargets: [...loopTargets] };
}

/** Board filters need the same readiness before paging, without expanding upstream context or lane history. */
export function workCardReadiness(
  record: WorkItemRecord,
  allRecords: Readonly<Record<string, CollaborationRecord>>,
  now: number,
  precomputedBackEdges?: ReadonlySet<string>,
) {
  const claim = workClaimOf(record);
  const claimActive = workClaimStatus(claim, now) === "active";
  const latestCheckpoint = workTaskCheckpointsOf(record).at(-1);
  const { unmetNeeds, loopTargets } = computeUnmetWorkNeeds(record, allRecords, precomputedBackEdges);

  // A retry supersedes the previous failure, even after that retry releases or expires.
  const failedCheckpoint = latestCheckpoint?.status === "failed"
    && Math.max(claim?.leaseGeneration ?? 0, workTaskAttemptsOf(record).at(-1)?.leaseGeneration ?? 0) <= latestCheckpoint.leaseGeneration;
  let readiness: BoardCardReadiness;
  if (record.state === "done") {
    readiness = "completed";
  } else if (record.state === "cancelled" || record.waitingOn?.kind === "failed_run" || failedCheckpoint) {
    readiness = "failed";
  } else if (record.state === "review") {
    readiness = "review";
  } else if (claimActive || (!claim && record.state === "working")) {
    readiness = "claimed";
  } else if (unmetNeeds.length > 0) {
    readiness = "waiting";
  } else {
    readiness = "ready";
  }

  return { readiness, unmetNeeds, loopTargets };
}

export function computeWorkCardSwarmView(
  record: WorkItemRecord,
  allRecords: Readonly<Record<string, CollaborationRecord>>,
  now: number,
  precomputedBackEdges?: ReadonlySet<string>,
): BoardCardSwarmView | null {
  const node = workSwarmNodeOf(record);
  const checkpoints = workTaskCheckpointsOf(record);
  const rawAttempts = workTaskAttemptsOf(record);
  if (!node && checkpoints.length === 0 && rawAttempts.length === 0) {
    return null;
  }

  const claim = workClaimOf(record);
  const claimActive = workClaimStatus(claim, now) === "active";
  const attempts: WorkTaskAttempt[] = rawAttempts.map((attempt) => {
    if (attempt.outcome === "active" && (!claimActive || claim?.leaseGeneration !== attempt.leaseGeneration)) {
      return {
        ...attempt,
        outcome: "expired",
        endedAt: attempt.endedAt ?? claim?.leaseExpiresAt ?? now,
      };
    }
    return attempt;
  });

  const latestCheckpoint = checkpoints.at(-1) ?? null;
  const laneHeadCommit = resolvePublishedLaneHeadCommit(record, node, checkpoints, allRecords);
  const { readiness, unmetNeeds, loopTargets } = workCardReadiness(record, allRecords, now, precomputedBackEdges);

  const mergedPaths = new Set<string>([
    ...(node?.contextPaths ?? []),
    ...(latestCheckpoint?.contextPaths ?? []),
  ]);

  const upstreamContext: WorkUpstreamContext[] = [];
  for (const depId of node?.needs ?? []) {
    const dep = allRecords[depId];
    if (!dep || dep.kind !== "work_item") continue;
    const depCheckpoints = workTaskCheckpointsOf(dep);
    const depLatest = depCheckpoints.at(-1) ?? null;
    const depNode = workSwarmNodeOf(dep);
    const paths = [...new Set([...(depNode?.contextPaths ?? []), ...(depLatest?.contextPaths ?? [])])];
    upstreamContext.push({
      workId: dep.id,
      title: dep.title,
      state: dep.state,
      summary: depLatest?.summary ?? dep.progress?.summary ?? dep.summary ?? null,
      checkpointId: depLatest?.id ?? null,
      branch: depLatest?.branch ?? null,
      headCommit: depLatest?.headCommit ?? null,
      contentSha256: depLatest?.contentSha256 ?? null,
      contextPaths: paths,
    });
  }

  return {
    rootWorkId: node?.rootWorkId ?? record.parentId ?? record.id,
    key: node?.key ?? record.id,
    lane: node?.lane ?? null,
    stage: node?.stage ?? null,
    needs: node?.needs ?? [],
    feedsBackTo: node?.feedsBackTo ?? [],
    unmetNeeds,
    loopTargets,
    readiness,
    preferredHarness: node?.preferredHarness ?? null,
    preferredModel: node?.preferredModel ?? null,
    contextPaths: [...mergedPaths],
    upstreamContext,
    latestCheckpoint,
    laneHeadCommit,
    attempts,
  };
}

export function resolvePublishedLaneHeadCommit(
  record: WorkItemRecord,
  node: WorkSwarmNodeMeta | undefined,
  ownCheckpoints: readonly WorkTaskCheckpoint[],
  allRecords: Readonly<Record<string, CollaborationRecord>>,
): string | null {
  if (!node || !node.lane) {
    for (let index = ownCheckpoints.length - 1; index >= 0; index -= 1) {
      const commit = ownCheckpoints[index]?.headCommit;
      if (typeof commit === "string" && commit.length > 0) {
        return commit;
      }
    }
    return null;
  }

  const root = allRecords[node.rootWorkId];
  const rootMeta = workSwarmRootOf(root);
  const candidateIds = rootMeta?.taskWorkIds?.length
    ? rootMeta.taskWorkIds
    : Object.keys(allRecords);

  let newestCommit: string | null = null;
  let newestCreatedAt = -Infinity;
  for (const candidateId of candidateIds) {
    const candidate = candidateId === record.id ? record : allRecords[candidateId];
    if (!candidate || candidate.kind !== "work_item") continue;
    const candidateNode = workSwarmNodeOf(candidate);
    if (!candidateNode || candidateNode.rootWorkId !== node.rootWorkId || candidateNode.lane !== node.lane) {
      continue;
    }
    const candidateCheckpoints = candidateId === record.id ? ownCheckpoints : workTaskCheckpointsOf(candidate);
    for (const cp of candidateCheckpoints) {
      if (typeof cp.headCommit === "string" && cp.headCommit.length > 0 && cp.createdAt >= newestCreatedAt) {
        newestCreatedAt = cp.createdAt;
        newestCommit = cp.headCommit;
      }
    }
  }
  return newestCommit;
}
