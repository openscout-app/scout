import type { ProviderQuotaRead } from "./provider-quota.js";

export type FleetHostReachability = "online" | "offline" | "error";

export interface FleetHarnessReadinessSummary {
  harness: string;
  total: number;
  online: number;
  working: number;
  lastSeenAt: number | null;
}

export interface FleetHostQuotaSnapshot {
  nodeId: string;
  name?: string;
  local: boolean;
  reachability: FleetHostReachability;
  generatedAt?: number;
  staleAt?: number;
  error?: string;
  quotas?: ProviderQuotaRead;
  harnesses: FleetHarnessReadinessSummary[];
}

export interface FleetProviderQuotasResponse {
  schema: "scout.fleet-provider-quotas/v1";
  generatedAt: number;
  localNodeId: string;
  hosts: FleetHostQuotaSnapshot[];
}

export type FollowupQueueItemState = "queued" | "dispatched" | "cancelled";

export interface QueuedSessionFollowup {
  id: string;
  requestId: string;
  sessionId: string;
  hostNodeId: string;
  body: string;
  actorId: string;
  shareId?: string;
  authGeneration: number;
  state: FollowupQueueItemState;
  queuedAt: number;
  dispatchedAt?: number;
  cancelledAt?: number;
  cancelReason?: string;
  position: number;
}

export interface EnqueueSessionFollowupInput {
  sessionId: string;
  hostNodeId?: string;
  requestId: string;
  body: string;
  actorId?: string;
  shareId?: string;
}

export type PairingAnchorSurface = "diff" | "show" | "doc" | "thread";

export interface PairingSemanticAnchor {
  surface: PairingAnchorSurface;
  resourceId: string;
  revision: string;
  sha256?: string;
  hunkFingerprint?: string;
  line?: number;
  normX?: number;
  normY?: number;
}

export interface PairingSharedLane {
  laneId: string;
  revision: number;
  content: string;
  contentSha256: string;
  activity: "idle" | "typing" | "dictating";
  shared: boolean;
}

export interface PairingPresenceState {
  principalId: string;
  displayName?: string;
  tabIncarnation: string;
  resourceKind: "project" | "session" | "work" | "show";
  resourceId: string;
  shareId?: string;
  authGeneration: number;
  anchor?: PairingSemanticAnchor;
  followingPrincipalId?: string;
  lane?: PairingSharedLane;
  updatedAt: number;
  expiresAt: number;
}

export interface PublishPairingPresenceInput {
  principalId: string;
  displayName?: string;
  tabIncarnation: string;
  resourceKind: "project" | "session" | "work" | "show";
  resourceId: string;
  shareId?: string;
  authGeneration?: number;
  anchor?: PairingSemanticAnchor;
  followingPrincipalId?: string;
  lane?: PairingSharedLane;
  ttlMs?: number;
}

export interface SubmitTogetherLaneRef {
  actorId: string;
  laneId: string;
  revision: number;
  contentSha256: string;
}

export interface SubmitTogetherInput {
  sessionId: string;
  hostNodeId?: string;
  requestId: string;
  resourceKind: "project" | "session" | "work" | "show";
  resourceId: string;
  lanes: SubmitTogetherLaneRef[];
}

export interface SubmitTogetherResult {
  ok: true;
  requestId: string;
  sessionId: string;
  queued: QueuedSessionFollowup;
  mergedLanes: Array<{
    actorId: string;
    laneId: string;
    revision: number;
    contentSha256: string;
  }>;
}
