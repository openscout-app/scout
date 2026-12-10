/**
 * Portable wire types and storage interfaces for Scoped Eve Roles and
 * Background Materialized Views.
 *
 * Designed to run locally today ($0 server spend) while keeping every
 * portable workload (taxonomy, mirrors, materializer, memory, views) ready
 * to move server-side later with zero rewrites to roles, scopes, or views.
 */

import type { ExecutionMode } from "./agent-runs.js";

export type WorkloadPlacement = "edge-only" | "portable";

export type RoleRoutineTrigger = {
  /** Event-driven refresh when the matched slice's boundary stateHash changes. */
  onScopeChange?: { debounceSec: number };
  /** Fixed interval (e.g. "15m", "1h"). */
  every?: string;
  /** Standard 5-field cron expression (e.g. "0 9 * * 1-5"). */
  cron?: string;
};

export type RoleLimitsConfig = {
  autonomy?: "read" | "propose" | "act";
  maxRunning?: number;
  startsPerHour?: number;
  quietHours?: string;
  timeoutSec?: number;
};

export type RoleMaterializerMode = "script" | "agent" | "hybrid";

export type RoleRoutineConfig = {
  triggers?: RoleRoutineTrigger;
  sources?: readonly string[];
  mode?: RoleMaterializerMode;
  /** Optional model/harness hint when mode includes agent judgment. */
  harness?: string;
  model?: string;
  /** Defaults to `"workload"` for scheduled/event-triggered role routines. */
  executionMode?: ExecutionMode;
  /** Logical workload slug for API/WAG scoping (defaults to `role:<slug>`). */
  workload?: string;
  /** Optional sandbox profile for isolated workload execution. */
  sandbox?: string;
};

export type RoleOrigin = "local" | "repo" | "workspace";

export type RoleDefinitionMetadata = {
  workspaceId: string;
  ownerId: string;
  slug: string;
  title: string;
  summary?: string;
  scope: string;
  binding?: string | null;
  hasView?: boolean;
  /** Where this role folder lives (distinct from scopeExpr which selects matching records). */
  origin?: RoleOrigin;
  /** Directory path where the role folder was discovered (local host only). */
  originPath?: string | null;
  /** Content digest of view/index.tsx for deterministic cache busting & trust tracking. */
  viewDigest?: string | null;
  /** Content digest of the role folder (agent.ts, routine.ts, instructions.md, limits.ts). */
  definitionDigest?: string | null;
  /** Non-null when the latest on-disk edit had a config/scope error and the last good revision is retained. */
  configError?: string | null;
  routine?: RoleRoutineConfig;
  limits?: RoleLimitsConfig;
};

export type CitedRef = {
  kind: string;
  id: string;
  fingerprint: string;
};

export type SourceCoverageState = "complete" | "partial" | "unavailable";

export type SourceCollectionStatus = {
  at: number | null;
  ok: boolean;
  coverage: SourceCoverageState;
  /** Monotonic observation generation (distinct complete scans advance this counter). */
  generation?: number;
  note?: string;
  placement: WorkloadPlacement;
  itemCount?: number;
};

export type RoleMaterializationRecord<TPayload = Record<string, unknown>> = {
  workspaceId: string;
  ownerId: string;
  roleSlug: string;
  /** Monotonic published result generation per (workspaceId, roleSlug). */
  generation: number;
  scopeExpr: string;
  stateHash: string;
  definitionDigest?: string | null;
  mode: RoleMaterializerMode;
  payload: TPayload;
  citedRefs: readonly CitedRef[];
  snapshotItemIds: readonly string[];
  /** Fingerprinted items at publication time for exact delta computation. */
  snapshotItems?: Readonly<Record<string, { kind: string; fingerprint: string }>>;
  sourceCollected: Readonly<Record<string, SourceCollectionStatus>>;
  artifactPath: string | null;
  durationMs: number;
  materializedAt: number;
};

export type RoleMaterializerThrottleReason = "quiet_hours" | "rate_limited" | "max_running";

export type RoleMaterializerError = {
  message: string;
  at: number;
  code?: string;
};

export type RoleStageSinceLastSeen = {
  viewerId: string;
  lastSeenAt: number;
  lastSeenGeneration: number;
  newIds: readonly string[];
  changedIds: readonly string[];
  /** Items present at lastSeen that are no longer in this cut (only computed for complete sources). */
  leftCutIds: readonly string[];
  truncated: boolean;
};

export type RoleWorkingStateRecord = {
  workspaceId: string;
  roleSlug: string;
  revision: number;
  state: Record<string, unknown>;
  updatedAt: number;
};

export type RoleStageProvenance = {
  /** Per-source raw collection timestamps, coverage, and health. */
  collected: Readonly<Record<string, SourceCollectionStatus>>;
  /** Original timestamp when the published result was aggregated (never rewritten on cache reuse). */
  aggregatedAt: number | null;
  /** Monotonic published result generation (0 if never materialized). */
  publishedGeneration: number;
  /** Most recent attempted run timestamp (including failed or throttled attempts). */
  lastAttemptAt: number | null;
  /** Most recent routine failure, if any, so the host can surface "Fix with agent". */
  lastError: RoleMaterializerError | null;
  /** Active limits.ts throttle reason when a run was deferred. */
  throttleReason: RoleMaterializerThrottleReason | null;
  /** Current deterministic Tier 1 observed-world stateHash. */
  stateHash: string;
  /** Materialized record's stateHash (null if never materialized). */
  materializedStateHash: string | null;
  /** True when a background materialization is currently in flight. */
  refreshing: boolean;
  /** Cited item IDs whose fingerprint mutated after aggregatedAt. */
  staleRefs: readonly string[];
  /** Canonical <kind>:<id> live item IDs present now that were absent at aggregatedAt. */
  newSinceMaterializedIds: readonly string[];
  /** Optional per-viewer delta when viewerId is provided and a cursor exists. */
  sinceLastSeen?: RoleStageSinceLastSeen | null;
};

export type FacetedItemBase = {
  id: string;
  kind: "session" | "work_item" | "flight" | "conversation" | "pr" | "issue" | "approval" | "show" | "memory";
  title: string;
  url?: string | null;
  repoSlug?: string | null;
  facets: readonly string[];
  fingerprint: string;
  updatedAt: number;
};

export type FacetedWorkItem = FacetedItemBase & {
  kind: "work_item";
  workItemId: string;
  state: string;
  acceptanceState: string | null;
  ownerId: string | null;
  requestedById: string | null;
  parentId: string | null;
  conversationId: string | null;
  summary: string | null;
  waitingOn: string | null;
  progressLabel: string | null;
  sourceAdapter: string | null;
  boardTitle: string | null;
};

export type FacetedFlight = FacetedItemBase & {
  kind: "flight";
  flightId: string;
  invocationId: string;
  requesterId: string;
  targetAgentId: string;
  state: string;
  summary: string | null;
  waitingOn: string | null;
  error: string | null;
  sessionId: string | null;
  startedAt: number | null;
  completedAt: number | null;
};

export type FacetedConversationMessage = {
  id: string;
  actorId: string;
  body: string;
  createdAt: number;
};

export type FacetedConversation = FacetedItemBase & {
  kind: "conversation";
  conversationId: string;
  conversationKind: string;
  sourceAdapter: string | null;
  participants: readonly string[];
  messageCount: number;
  lastSpeakerId: string | null;
  lastMessagePreview: string | null;
  recentMessages: readonly FacetedConversationMessage[];
};

export type FacetedPullRequest = FacetedItemBase & {
  kind: "pr";
  number: number;
  state: string;
  isDraft: boolean;
  author: string | null;
  headBranch: string | null;
  baseBranch: string | null;
  labels: readonly string[];
  changedPaths: readonly string[];
};

export type FacetedIssue = FacetedItemBase & {
  kind: "issue";
  number: number;
  state: string;
  author: string | null;
  labels: readonly string[];
  linkedPaths: readonly string[];
};

export type FacetedSession = FacetedItemBase & {
  kind: "session";
  nodeId: string;
  harness: string;
  nativeSessionId: string;
  activityState: string;
  branch: string | null;
  changedCount: number;
  hasBlocker: boolean;
  headline: string | null;
};

export type FacetedMemory = FacetedItemBase & {
  kind: "memory";
  scope: string;
  pinned: boolean;
  trust: string;
  body: string;
};

export type FacetedApproval = FacetedItemBase & {
  kind: "approval";
  requestId: string;
  agentId: string | null;
  conversationId: string | null;
  status: string;
  risk: "one_way" | "two_way" | null;
  summary: string | null;
};

export type FacetedShow = FacetedItemBase & {
  kind: "show";
  showId: string;
  agentId: string | null;
  mediaType: string | null;
  caption: string | null;
  packetId: string | null;
};

export type RoleStageLiveCounts = {
  sessions: number;
  workItems?: number;
  flights?: number;
  conversations?: number;
  prs: number;
  issues: number;
  approvals: number;
  shows: number;
  memories: number;
};

export type RoleStageLiveSlice = {
  sessions: readonly FacetedSession[];
  workItems?: readonly FacetedWorkItem[];
  flights?: readonly FacetedFlight[];
  conversations?: readonly FacetedConversation[];
  prs: readonly FacetedPullRequest[];
  issues: readonly FacetedIssue[];
  approvals: readonly FacetedApproval[];
  shows: readonly FacetedShow[];
  memories: readonly FacetedMemory[];
  counts?: RoleStageLiveCounts;
  truncated?: boolean;
};

export type RoleStageRead<TPayload = Record<string, unknown>> = {
  schema: "scout.role-stage/v1";
  role: RoleDefinitionMetadata;
  provenance: RoleStageProvenance;
  materialized: {
    data: TPayload | null;
    artifactPath: string | null;
    mode: RoleMaterializerMode | null;
    durationMs: number | null;
  };
  live: RoleStageLiveSlice;
};

/** Portable interfaces so local disk/SQLite and future server stores share one contract. */
export interface RoleStore {
  listRoles(workspaceId?: string): Promise<readonly RoleDefinitionMetadata[]>;
  getRole(slug: string, workspaceId?: string): Promise<RoleDefinitionMetadata | null>;
}

export interface MaterializationStore {
  getLatest(roleSlug: string, workspaceId?: string): Promise<RoleMaterializationRecord | null>;
  getByStateHash(roleSlug: string, stateHash: string, workspaceId?: string): Promise<RoleMaterializationRecord | null>;
  put(record: RoleMaterializationRecord): Promise<void>;
}
