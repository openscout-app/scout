/**
 * Broker client record nouns and pure helpers shared by the Scout CLI and the
 * pairing host. These are the exact shapes both broker client services used
 * before they were deduplicated; keep this module free of I/O so cold-start
 * callers can import it without pulling transport, setup, or config modules.
 */
import { basename } from "node:path";
import {
  epochMs,
  type ActorIdentity,
  type AgentDefinition,
  type AgentEndpoint,
  type AgentSelector,
  type AgentState,
  type CollaborationRecord,
  type ConversationBinding,
  type ConversationDefinition,
  type ConversationReadCursor,
  type FlightRecord,
  type MessageRecord,
  type NodeDefinition,
  type ScoutDeliverResponse,
  type ScoutRouteTarget,
} from "@openscout/protocol";

import type { LocalAgentBinding } from "./local-agents.js";
import type { RuntimeRegistrySnapshot } from "./registry.js";

export type ScoutBrokerActorRecord = ActorIdentity;

export type ScoutBrokerAgentRecord = AgentDefinition;

export type ScoutBrokerEndpointRecord = AgentEndpoint;

export type ScoutBrokerConversationRecord = ConversationDefinition;

export type ScoutBrokerReadCursorRecord = ConversationReadCursor;

export type ScoutBrokerMessageRecord = MessageRecord;

export type ScoutBrokerNodeRecord = NodeDefinition;

export type ScoutBrokerFlightRecord = FlightRecord;

export type ScoutBrokerConversationBindingRecord = ConversationBinding;

export type ScoutBrokerCollaborationRecord = CollaborationRecord;

export type ScoutBrokerSnapshot = RuntimeRegistrySnapshot;

export type ScoutMentionTarget = {
  agentId: string;
  label: string;
  selector: AgentSelector;
};

export type ScoutAskAmbiguousCandidate = {
  agentId: string;
  label: string;
};

export type ScoutDirectSessionResult = {
  agent: ScoutBrokerAgentRecord;
  conversation: ScoutBrokerConversationRecord;
  existed: boolean;
};

export type ScoutPeerSessionResult = ScoutDirectSessionResult & {
  sourceId: string;
  targetId: string;
};

export type ScoutLocalAgentBindingSyncResult = {
  binding: LocalAgentBinding;
  brokerRegistered: boolean;
};

export class ScoutDirectDeliveryUnavailableError extends Error {
  readonly delivery: Exclude<ScoutDeliverResponse, { kind: "delivery" }>;

  constructor(delivery: Exclude<ScoutDeliverResponse, { kind: "delivery" }>) {
    const detail = delivery.kind === "question"
      ? delivery.question.detail
      : delivery.rejection.detail;
    super(detail);
    this.name = "ScoutDirectDeliveryUnavailableError";
    this.delivery = delivery;
  }
}

export type ScoutBrokerConversationLifecycleState =
  | "queued"
  | "dispatching"
  | "acknowledged"
  | "working"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"
  | "expired";

export type ScoutBrokerConversationLifecycleRecord = {
  conversationId: string;
  messageId?: string | null;
  clientMessageId?: string | null;
  invocationId?: string | null;
  flightId?: string | null;
  targetAgentId?: string | null;
  state: ScoutBrokerConversationLifecycleState;
  summary?: string | null;
  error?: string | null;
};

export type ScoutWhoRegistrationKind = "broker" | "configured" | "discovered";

export const SCOUT_BROKER_OPERATOR_ID = "operator";

export function normalizeUnixTimestamp(value: unknown): number | null {
  const ms = epochMs(value);
  return ms === null ? null : Math.floor(ms / 1000);
}

export function maxDefinedBrokerValue(values: Array<number | null | undefined>): number | null {
  let maxValue: number | null = null;
  for (const value of values) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      continue;
    }
    maxValue = maxValue === null ? value : Math.max(maxValue, value);
  }
  return maxValue;
}

export function titleCaseBrokerName(value: string): string {
  return value
    .split(/[-_.\s]+/)
    .filter(Boolean)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join(" ");
}

export function firstBrokerEndpointForActor(
  snapshot: ScoutBrokerSnapshot,
  actorId: string,
): ScoutBrokerEndpointRecord | undefined {
  return Object.values(snapshot.endpoints)
    .filter((endpoint) => endpoint.agentId === actorId)
    .sort((lhs, rhs) => lhs.id.localeCompare(rhs.id))[0];
}

export function brokerMetadataString(metadata: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function brokerClientMessageMetadata(clientMessageId: string | null | undefined): Record<string, string> {
  const normalized = typeof clientMessageId === "string" ? clientMessageId.trim() : "";
  return normalized ? { clientMessageId: normalized } : {};
}

export function brokerMetadataBoolean(metadata: Record<string, unknown> | undefined, key: string): boolean {
  return metadata?.[key] === true;
}

export function isSupersededBrokerAgent(
  snapshot: { agents: Readonly<Record<string, ScoutBrokerAgentRecord>> },
  agentId: string,
): boolean {
  const agent = snapshot.agents[agentId];
  if (!agent) {
    return false;
  }
  return brokerMetadataBoolean(agent.metadata, "retiredFromFleet")
    || brokerMetadataBoolean(agent.metadata, "staleLocalRegistration");
}

export function renderScoutTargetLabel(targetLabel: string): string {
  const trimmed = targetLabel.trim();
  if (!trimmed) {
    return "";
  }
  if (
    trimmed.startsWith("@")
    || /^(?:ref|session|alias|route-alias|route_alias|target|target-handle|target_handle|channel):/i.test(trimmed)
    || /^broadcast$/i.test(trimmed)
  ) {
    return trimmed;
  }
  return `@${trimmed}`;
}

export function renderedScoutAskTarget(target: ScoutRouteTarget): string {
  switch (target.kind) {
    case "agent_id":
      return target.agentId.trim();
    case "agent_label":
      return target.label.trim();
    case "existing_handle":
      return target.value?.trim() || `@${target.handle.trim().replace(/^@+/, "")}`;
    case "runtime_profile":
      return target.value?.trim() || `profile:${target.profile.trim()}`;
    case "route_alias":
      return target.value?.trim() || `alias:${target.alias.trim()}`;
    case "target_handle":
      return target.value?.trim() || `target:${target.handle.trim()}`;
    case "session_id":
      return target.value?.trim() || `session:${target.sessionId.trim()}`;
    case "binding_ref":
      return `ref:${target.ref.trim()}`;
    case "project_path":
      return target.projectPath.trim();
    case "channel":
      return `channel:${target.channel.trim()}`;
    case "broadcast":
      return "broadcast";
  }
}

export function normalizeProjectLocalResolutionValue(
  value: string | null | undefined,
): string {
  return value?.trim().toLowerCase().replace(/^@+/, "") ?? "";
}

export function matchesObviousProjectLocalAlias(
  value: string | null | undefined,
  query: string,
): boolean {
  const normalized = normalizeProjectLocalResolutionValue(value);
  if (!normalized || !query) {
    return false;
  }
  return normalized === query
    || normalized.startsWith(`${query}-`)
    || normalized.startsWith(`${query}.`)
    || normalized.startsWith(`${query}_`)
    || normalized.startsWith(`${query} `);
}

export function brokerAgentProjectRoot(
  snapshot: ScoutBrokerSnapshot,
  agentId: string,
): string | null {
  const endpoints = Object.values(snapshot.endpoints)
    .filter((endpoint) => endpoint.agentId === agentId);
  const preferred =
    endpoints.find((endpoint) => endpoint.state === "active")
    ?? endpoints.find(
      (endpoint) => endpoint.state === "idle" || endpoint.state === "waiting",
    )
    ?? endpoints[0];
  return preferred?.projectRoot
    ?? preferred?.cwd
    ?? brokerMetadataString(snapshot.agents[agentId]?.metadata, "projectRoot")
    ?? null;
}

export function brokerAgentPreferredState(
  snapshot: ScoutBrokerSnapshot,
  agentId: string,
): AgentState | "discovered" {
  const endpoints = Object.values(snapshot.endpoints)
    .filter((endpoint) => endpoint.agentId === agentId);
  const preferred =
    endpoints.find((endpoint) => endpoint.state === "active")
    ?? endpoints.find(
      (endpoint) => endpoint.state === "idle" || endpoint.state === "waiting",
    )
    ?? endpoints[0];
  return preferred?.state ?? "offline";
}

export type ScoutMentionAmbiguity = {
  label: string;
  selector: AgentSelector;
  candidates: ScoutAskAmbiguousCandidate[];
};

export type ScoutSingleTargetResolution =
  | { kind: "resolved"; target: ScoutMentionTarget }
  | { kind: "ambiguous"; candidates: ScoutAskAmbiguousCandidate[] }
  | { kind: "unresolved" };

export function resolveConversationShareMode(
  snapshot: ScoutBrokerSnapshot,
  nodeId: string,
  participantIds: string[],
  fallback: "local" | "shared",
): "local" | "shared" {
  if (fallback === "shared") return "shared";
  const hasRemoteParticipant = participantIds.some((participantId) => {
    const participant = snapshot.agents[participantId];
    return Boolean(participant?.authorityNodeId && participant.authorityNodeId !== nodeId);
  });
  return hasRemoteParticipant ? "shared" : fallback;
}

export type ScoutActivityItem = {
  id: string;
  kind: string;
  ts: number;
  conversationId?: string;
  messageId?: string;
  invocationId?: string;
  flightId?: string;
  recordId?: string;
  actorId?: string;
  counterpartId?: string;
  agentId?: string;
  workspaceRoot?: string;
  sessionId?: string;
  title?: string;
  summary?: string;
  payload?: Record<string, unknown>;
};

export function whoStateRank(state: AgentState | "discovered"): number {
  switch (state) {
    case "active": return 5;
    case "waiting": return 4;
    case "idle": return 2;
    case "offline": return 1;
    case "discovered":
    default:
      return 0;
  }
}

export function whoEndpointActivity(endpoint: ScoutBrokerEndpointRecord): number | null {
  return maxDefinedBrokerValue([
    normalizeUnixTimestamp(endpoint.metadata?.lastCompletedAt),
    normalizeUnixTimestamp(endpoint.metadata?.lastStartedAt),
    normalizeUnixTimestamp(endpoint.metadata?.lastFailedAt),
    normalizeUnixTimestamp(endpoint.metadata?.startedAt),
  ]);
}

export function whoEntryState(endpoints: ScoutBrokerEndpointRecord[], registrationKind: ScoutWhoRegistrationKind): AgentState | "discovered" {
  if (endpoints.length === 0) return registrationKind === "discovered" ? "discovered" : "offline";
  return endpoints.reduce<AgentState>((bestState, endpoint) => {
    const nextState = endpoint.state ?? "offline";
    return whoStateRank(nextState) > whoStateRank(bestState) ? nextState : bestState;
  }, "offline");
}

export function defaultScoutAgentNameForPath(projectPath: string): string {
  return basename(projectPath);
}
