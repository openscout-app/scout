import type { ConversationDefinition } from "./conversations.js";
import type { ExecutionMode } from "./agent-runs.js";
import type { WorkItemRecord } from "./collaboration.js";
import type { DeliveryStatus } from "./common.js";
import type { OperatorCardView } from "./decision-cards.js";
import type { FlightState } from "./invocations.js";
import type { WorkClaim } from "./work-claims.js";

export const SCOUT_COORDINATION_CAPABILITY = "coordination-read/1";
export const COORDINATION_REACH = ["this_host", "my_hosts", "outside"] as const;
export const COORDINATION_AUTHORITY = ["owner", "control", "observe", "scoped", "external"] as const;
export const COORDINATION_SOURCES = ["scout", "vercel", "slack", "linear", "a2a", "hosted"] as const;
export const WORK_LENSES = ["list", "map", "flights"] as const;
export type CoordinationScope = {
  compartmentId?: string;
  missionId?: string;
  conversationId?: string;
  reach?: typeof COORDINATION_REACH[number];
};
export type CoordinationHead = {
  nodeId: string; storeId: string; storeEpoch: number; seq: number; minSeq: number;
  mirrorSeq: number; auxSeq: number; viewEpoch: string; volatileSeq: number;
};
export type CoordinationPage<T> = {
  schema: "scout.coordination/v1";
  head: CoordinationHead;
  resume: string;
  items: T[];
  next: string | null;
  asOf: number;
  sources: Array<{ source: typeof COORDINATION_SOURCES[number]; instance: string;
    state: "current" | "stale" | "offline" | "partial"; observedAt: number | null; reason?: string }>;
};

/** Display metadata, never a workload grant or an authorization decision. */
export type CoordinationWorkload = {
  workloadId: string;
  compartmentId?: string;
  maxFanOut?: number;
  maxPostRate?: number;
  allowedEgress?: string[];
};
export type CoordinationBase = {
  ref: string;
  source: typeof COORDINATION_SOURCES[number];
  authorityNodeId: string | null;
  reach: typeof COORDINATION_REACH[number];
  authority: typeof COORDINATION_AUTHORITY[number];
  executionMode: ExecutionMode | null;
  workload?: CoordinationWorkload;
  version: string;
  updatedAt: number;
  actions: ("open" | "read")[];
  stale: boolean;
};
export type CoordinationDecision = CoordinationBase & {
  kind: "card" | "permission" | "thread" | "ready" | "acceptance" | "effect";
  title: string; consequence: string; nextMoveOwnerId: string; subjectRef: string;
  expiresAt: number | null; permitted: string[]; showRefs: string[];
  card?: OperatorCardView; clusterKey?: string; policyKey?: string;
};
export type CoordinationChat = CoordinationBase & {
  title: string; conversationId: string; lastMessageRef: string | null;
  readSeq: number | null; unread: number | null;
};
export type WorkRollup = { childCount: number; activeCount: number; blockedCount: number; failedCount: number };
export type CoordinationItem = CoordinationBase & {
  title: string; group: "yours" | "working" | "blocked" | "done";
  workId?: string; invocationId?: string; state: WorkItemRecord["state"] | null;
  sourceState?: string; acceptanceState: WorkItemRecord["acceptanceState"] | null;
  ownerId: string | null; nextMoveOwnerId: string | null; waitingOn?: WorkItemRecord["waitingOn"];
  workRevision?: number; claim?: WorkClaim; parentRef?: string;
  chatRef?: string; flightRef?: string; showRefs: string[]; evidenceRefs: string[];
  unmetNeeds: string[]; loopTargets: string[]; rollup?: WorkRollup;
};
export type CoordinationEdge = {
  source: string; kind: "needs" | "feedsBackTo" | "parent" | "stack"; target: string;
  loop: boolean; boundary: boolean;
};
export type CoordinationMapNode = { item: CoordinationItem; edges: CoordinationEdge[]; rollup?: WorkRollup };
export type CoordinationFlight = CoordinationBase & {
  flightId: string; invocationId: string; generation: number; state: FlightState;
  nextMoveOwnerId: string | null; workRef?: string; sessionRef?: string;
  hops: Array<{ deliveryId: string; nodeId?: string; status: DeliveryStatus; attempts: number;
    submission?: "unknown" | "peer_acked"; nextAttemptAt?: number }>;
};
export type WorkCounts = Record<CoordinationItem["group"], number>;
export type WorkQuery = {
  schema: "scout.work/v1"; surface: "inline" | "pane" | "digest";
  lens: typeof WORK_LENSES[number]; before?: string; limit?: number; rootRef?: string;
  reach?: CoordinationBase["reach"]; authority?: CoordinationBase["authority"];
  executionMode?: ExecutionMode; source?: CoordinationBase["source"];
};
export type WorkPayload = Pick<WorkQuery, "schema" | "surface"> & {
  asOf: number; counts: WorkCounts; partial: boolean; next: string | null;
} & ({ lens: "list"; items: CoordinationItem[] } | { lens: "map"; items: CoordinationMapNode[] }
  | { lens: "flights"; items: CoordinationFlight[] });
export type CoordinationWorkPage = CoordinationPage<CoordinationItem | CoordinationMapNode | CoordinationFlight>
  & { counts: WorkCounts; partial: boolean };

export function workDigest({ counts, partial }: Pick<WorkPayload, "counts" | "partial">): string {
  return `Yours ${counts.yours} · Working ${counts.working} · Blocked ${counts.blocked} · Done ${counts.done}${partial ? " · partial" : ""}`;
}

/** The conversation kinds a chat list shows. */
export const CHAT_SUMMARY_KINDS = ["channel", "direct", "group_direct", "thread"] as const satisfies readonly ConversationDefinition["kind"][];
export type ChatSummaryKind = typeof CHAT_SUMMARY_KINDS[number];
export const CHAT_SUMMARY_MAX_LIMIT = 1_000;

/** One local chat. Counts and `last` cover the window since `ChatSummaryPage.since`, without coordination traffic. */
export type ChatSummary = {
  id: string;
  kind: ChatSummaryKind;
  title: string;
  topic: string | null;
  participantIds: string[];
  last: { actorId: string; at: number; preview: string | null } | null;
  messageCount: number;
  unreadCount: number;
};

/**
 * `GET /v1/coordination/chats?view=summary`: this host's chats, newest visible
 * message first, with only the records their labels need. Names stay raw: the
 * client decides what to call the reader and a direct chat's counterpart.
 */
export type ChatSummaryPage = {
  schema: "scout.chat-summary/v1";
  since: number;
  items: ChatSummary[];
  /** Participants and latest authors of `items`. */
  actors: { id: string; kind: string; displayName?: string; metadata: Record<string, true> }[];
  /** Endpoints of each direct chat's counterpart. */
  endpoints: { id: string; agentId: string; state: string; preferred?: true; projectRoot?: string; cwd?: string; metadata: Record<string, unknown> }[];
};
