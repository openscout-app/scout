import {
  CHANNEL_ID_PREFIX,
  EMPTY_SESSION_TASK_LINK,
  REPLY_POINTS_CAPABILITY,
  SCOUT_TASKS_CAPABILITY,
  agentRosterTag,
  resolveSessionTaskLink,
  type SessionTaskLink,
  flightSessionTrace,
  type AgentRosterListResult,
  type AgentRosterTag,
  type ScoutTaskReply,
  type AttachmentUpload,
} from "@openscout/protocol";
import {
  assertBrokerNodeCapability,
  assertNodeRecordSupportsCapability,
  BrokerTransientError,
  BrokerVersionSkewError,
  classifyAskReceiptErrorOrigin,
  classifyErrorOrigin,
  formatCallerInputError,
  formatTargetHarnessError,
  isBrokerTransientFailure,
  isCallerInputError,
  isSecurityOrPolicyError,
  isTargetHarnessError,
  SCOUT_ERROR_ORIGINS,
  type ScoutErrorOrigin,
} from "./broker-capability.ts";

export {
  assertBrokerNodeCapability,
  assertNodeRecordSupportsCapability,
  BrokerTransientError,
  BrokerVersionSkewError,
  classifyAskReceiptErrorOrigin,
  classifyErrorOrigin,
  formatCallerInputError,
  formatTargetHarnessError,
  isBrokerTransientFailure,
  isCallerInputError,
  isSecurityOrPolicyError,
  isTargetHarnessError,
  SCOUT_ERROR_ORIGINS,
  type ScoutErrorOrigin,
};
import { assertLocalAttachmentBroker, postOperatorAttachment } from "./notify-attachment-runtime.ts";
import { setTimeout as delay } from "node:timers/promises";
import { resolveScoutMachines } from "../mesh/machine-selector.ts";
import type {
  LiveTerminalSession,
  inferLocalAgentBinding,
  LocalAgentBinding,
} from "@openscout/runtime/harnesses";
import { basename, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";

import {
  buildScoutReturnAddress as buildScoutReturnAddressRecord,
  type AgentDefinition,
  type AgentEndpoint,
  diagnoseAgentIdentity,
  extractAgentMentions,
  extractAgentSelectors,
  formatMinimalAgentIdentity,
  type FlightRecord,
  type InvocationRequest,
  type AgentHarness,
  type AgentSelector,
  type AgentSelectorCandidate,
  type AgentState,
  conversationNaturalKey,
  conversationsWithNaturalKey,
  BUILT_IN_AGENT_DEFINITION_IDS,
  type CollaborationEvent,
  type CollaborationRecord,
  type ControlEvent,
  type MessageAttachment,
  type MessageRecord,
  type ScoutDeliverResponse,
  type ScoutDispatchRecord,
  type ScoutCompletionRequest,
  type ScoutCompletionRelation,
  type ScoutCompletionReply,
  SCOUT_COMPLETION_CAPABILITY,
  type ScoutDeliverRequest,
  type ScoutProjectAgentSpec,
  stableChannelId,
  type WakePolicy,
  type WorkItemRecord,
  type ScoutReturnAddress,
  type ScoutRouteTarget,
  type ScoutRendezvousRequest,
  type ScoutRendezvousResponse,
  SCOUT_RENDEZVOUS_MAX_WAIT_MS,
  isScoutRendezvousFailureResponse,
  type RouteAliasBinding,
  type RouteAliasScope,
  epochMs,
  parseScoutComposerRouteTarget,
} from "@openscout/protocol";
import {
  ensureRelayAgentConfigured,
  findNearestProjectRoot,
  loadResolvedRelayAgents,
  readRelayAgentOverrides,
  resolveRelayAgentConfig,
  SCOUT_AGENT_ID,
  type ResolvedRelayAgentConfig,
} from "@openscout/runtime/setup";
import {
  formatScoutBrokerUnreachableMessage,
  isScoutFlightWaitTimeoutError,
  openScoutBrokerEventStream,
  ScoutBrokerHttpError,
  ScoutFlightWaitError,
  type ScoutFlightHandoffEvent,
  type ScoutFlightWaitErrorKind,
} from "@openscout/runtime/client";
import {
  resolveScoutBrokerControlUrl,
  resolveBrokerSocketPathForBaseUrl,
} from "@openscout/runtime/daemon";
import {
  SUPPORTED_LOCAL_AGENT_HARNESSES,
  SUPPORTED_SCOUT_HARNESSES,
} from "@openscout/runtime/harnesses";
import {
  createRuntimeRegistrySnapshot,
} from "@openscout/runtime/routing";
import { resolveOperatorName } from "@openscout/runtime/config";

import {
  scoutBrokerInvocationLifecyclePath,
  scoutBrokerInvocationStreamPath,
  scoutBrokerPaths,
} from "./paths.ts";
import {
  createCliSpineClient,
  loadSpineScopedContext,
  loadSpineTargetedWorkSnapshot,
  waitForSpineFlight,
} from "./spine-client.ts";
import { buildScoutAskMetadata } from "./ask-metadata.ts";
import type {
  ScoutAskReplyMode,
  ScoutAskSenderContext,
  ScoutAskWorkspace,
} from "./ask-types.ts";
import {
  createTrackedWorkItemSummary,
  type ScoutTrackedWorkItem,
  type ScoutWorkItemInput,
} from "./board.ts";
import {
  whoEntryState,
  whoStateRank,
  type ScoutWhoRegistrationKind,
} from "./directory.ts";
import {
  scoutChannelName,
  scoutChannelNaturalKey,
  scoutConversationIdForChannel,
} from "./messages.ts";
import { isOperatorSenderId } from "./sender.ts";
import {
  brokerPostJson,
  brokerReadJson,
  loadScoutBrokerContext,
  loadScoutBrokerContextResult,
  loadScoutInvocationSnapshot,
  readScoutBrokerHealth,
  readScoutBrokerNode,
  readScoutBrokerSnapshot,
  readScoutBrokerSnapshotResult,
  requireScoutBrokerContext,
  requireScoutBrokerNode,
  type ScoutBrokerActorRecord,
  type ScoutBrokerAgentRecord,
  type ScoutBrokerCollaborationRecord,
  type ScoutBrokerContext,
  type ScoutBrokerConversationBindingRecord,
  type ScoutBrokerConversationRecord,
  type ScoutBrokerEndpointRecord,
  type ScoutBrokerFlightRecord,
  type ScoutBrokerInvocationRecord,
  type ScoutBrokerMessageRecord,
  type ScoutBrokerNodeRecord,
  type ScoutBrokerReadFailureReason,
  type ScoutBrokerSnapshot,
  type ScoutFlightRecord,
  type ScoutInvocationSnapshot,
} from "./transport.ts";
import { resolveScoutBrokerUrl } from "./url.ts";
export {
  resolveHerdrAgentName,
  resolveHumanAskSenderName,
  resolveScoutAgentName,
  resolveScoutMatchParticipantId,
  resolveScoutSenderId,
} from "./sender.ts";
export { resolveScoutBrokerUrl };
export type {
  ScoutBrokerActorRecord,
  ScoutBrokerAgentRecord,
  ScoutBrokerCollaborationRecord,
  ScoutBrokerConversationBindingRecord,
  ScoutBrokerConversationRecord,
  ScoutBrokerEndpointRecord,
  ScoutBrokerFlightRecord,
  ScoutBrokerInvocationRecord,
  ScoutBrokerMessageRecord,
  ScoutBrokerNodeRecord,
  ScoutBrokerSnapshot,
  ScoutFlightRecord,
};

export type ScoutManagedLocalSessionTransport = "codex_app_server" | "antigravity_acp" | "tmux" | "ghostty" | "rex";

export type ScoutManagedLocalSessionAttachment = {
  ok: boolean;
  agentId: string;
  selector: string | null;
  endpointId: string;
  sessionId: string;
};

export type ScoutMentionTarget = {
  agentId: string;
  label: string;
  selector: AgentSelector;
};

export type ScoutTargetDiagnostic =
  | {
      agentId: string;
      state: AgentState | "discovered" | "unknown";
      registrationKind: ScoutWhoRegistrationKind | null;
      projectRoot: string | null;
      /** Why the broker found no target, such as an unknown roster code. */
      detail?: string;
      /** The runtime's refusal code for an exact session, such as session_live_unbound. */
      sessionWakeReason?: string;
    }
  | {
      agentId: string;
      state: "unavailable";
      detail: string;
      wakePolicy: WakePolicy | null;
      transport: string | null;
      projectRoot: string | null;
    }
  | {
      state: "ambiguous";
      candidates: ScoutAskAmbiguousCandidate[];
      detail?: string;
    }
  | {
      state: "invalid" | "missing";
      askedLabel: string;
      detail: string;
    };

export type ScoutMessagePostResult = {
  usedBroker: boolean;
  conversationId?: string;
  messageId?: string;
  bindingRef?: string;
  flight?: ScoutFlightRecord;
  invokedTargets: string[];
  unresolvedTargets: string[];
  targetDiagnostic?: ScoutTargetDiagnostic;
  routeKind?: "dm" | "channel" | "broadcast";
  routingError?:
    | "missing_destination"
    | "multi_target_requires_explicit_channel";
};

export type ScoutStructuredMessagePostResult = {
  usedBroker: boolean;
  conversationId?: string;
  messageId?: string;
  flight?: ScoutFlightRecord;
  invokedTargetIds: string[];
  unresolvedTargetIds: string[];
  targetDiagnostic?: ScoutTargetDiagnostic;
  routeKind?: "dm" | "channel" | "broadcast";
  routingError?:
    | "missing_destination"
    | "multi_target_requires_explicit_channel";
};

export type ScoutReplyPostResult = {
  usedBroker: boolean;
  conversationId?: string;
  messageId?: string;
  replyToMessageId?: string;
  notifiedActorIds: string[];
  routingError?:
    | "missing_reply_context"
    | "unknown_conversation"
    | "unknown_reply_target"
    | "reply_target_conversation_mismatch";
};

export type ScoutAskResult = {
  accepted?: boolean;
  deliveryMessage?: MessageRecord;
  usedBroker: boolean;
  flight?: ScoutFlightRecord;
  conversationId?: string;
  messageId?: string;
  bindingRef?: string;
  sessionAlias?: string;
  executionResolution?: import("@openscout/protocol").ScoutExecutionResolution;
  workItem?: ScoutTrackedWorkItem;
  workPageUnavailable?: true;
  unresolvedTarget?: string;
  targetDiagnostic?: ScoutAskTargetDiagnostic;
  preflightFailure?: {
    reason: ScoutBrokerReadFailureReason;
    detail: string;
  };
};

export type ScoutAskByIdResult = {
  usedBroker: boolean;
  flight?: ScoutFlightRecord;
  conversationId?: string;
  messageId?: string;
  workItem?: ScoutTrackedWorkItem;
  unresolvedTargetId?: string;
  targetDiagnostic?: ScoutAskTargetDiagnostic;
};

export type ScoutAskTargetDiagnostic = ScoutTargetDiagnostic;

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

export type ScoutDirectMessageResult = {
  conversationId: string;
  messageId: string;
  flight?: ScoutFlightRecord;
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

const LEGACY_SCOUT_DIRECT_CONVERSATION_ID = "channel.shared";
const OPERATOR_ID = "operator";

export function normalizeUnixTimestamp(value: unknown): number | null {
  const ms = epochMs(value);
  return ms === null ? null : Math.floor(ms / 1000);
}

function maxDefined(values: Array<number | null | undefined>): number | null {
  let maxValue: number | null = null;
  for (const value of values) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      continue;
    }
    maxValue = maxValue === null ? value : Math.max(maxValue, value);
  }
  return maxValue;
}

function titleCaseName(value: string): string {
  return value
    .split(/[-_.\s]+/)
    .filter(Boolean)
    .map((segment) => segment.charAt(0).toUpperCase() + segment.slice(1))
    .join(" ");
}

function displayNameForBrokerActor(
  snapshot: ScoutBrokerSnapshot,
  actorId: string,
): string {
  if (actorId === OPERATOR_ID) {
    return resolveOperatorName();
  }

  return (
    snapshot.agents[actorId]?.displayName ??
    snapshot.actors[actorId]?.displayName ??
    titleCaseName(
      metadataString(snapshot.agents[actorId]?.metadata, "definitionId") ||
        actorId,
    )
  );
}

function firstEndpointForActor(
  snapshot: ScoutBrokerSnapshot,
  actorId: string,
): ScoutBrokerEndpointRecord | undefined {
  return Object.values(snapshot.endpoints)
    .filter((endpoint) => endpoint.agentId === actorId)
    .sort((lhs, rhs) => lhs.id.localeCompare(rhs.id))[0];
}

function buildScoutReturnAddress(
  snapshot: ScoutBrokerSnapshot,
  actorId: string,
  options: {
    conversationId?: string;
    replyToMessageId?: string;
    sessionId?: string;
  } = {},
): ScoutReturnAddress {
  const agent = snapshot.agents[actorId];
  const actor = snapshot.actors[actorId];
  const endpoint = firstEndpointForActor(snapshot, actorId);
  const selector =
    agent?.selector?.trim() ||
    metadataString(agent?.metadata, "selector") ||
    metadataString(actor?.metadata, "selector");
  const defaultSelector =
    agent?.defaultSelector?.trim() ||
    metadataString(agent?.metadata, "defaultSelector") ||
    metadataString(actor?.metadata, "defaultSelector");
  const projectRoot =
    endpoint?.projectRoot ??
    endpoint?.cwd ??
    metadataString(agent?.metadata, "projectRoot") ??
    metadataString(actor?.metadata, "projectRoot");

  return buildScoutReturnAddressRecord({
    actorId,
    handle: agent?.handle?.trim() || actor?.handle?.trim() || actorId,
    displayName: agent?.displayName || actor?.displayName,
    selector,
    defaultSelector,
    conversationId: options.conversationId,
    replyToMessageId: options.replyToMessageId,
    nodeId: endpoint?.nodeId || agent?.authorityNodeId || agent?.homeNodeId,
    projectRoot,
    sessionId: options.sessionId ?? endpoint?.sessionId,
  });
}

function metadataString(
  metadata: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function clientMessageMetadata(
  clientMessageId: string | null | undefined,
): Record<string, string> {
  const normalized =
    typeof clientMessageId === "string" ? clientMessageId.trim() : "";
  return normalized ? { clientMessageId: normalized } : {};
}

function deliveryRequestId(
  clientMessageId: string | null | undefined,
  createdAt: number,
): string {
  const normalized =
    typeof clientMessageId === "string" ? clientMessageId.trim() : "";
  if (!normalized) {
    return `deliver-${createdAt.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  }
  const digest = createHash("sha256").update(normalized).digest("hex").slice(0, 32);
  return `deliver-client-${digest}`;
}

function metadataBoolean(
  metadata: Record<string, unknown> | undefined,
  key: string,
): boolean {
  return metadata?.[key] === true;
}

function isSupersededBrokerAgent(
  snapshot: ScoutBrokerSnapshot,
  agentId: string,
): boolean {
  const agent = snapshot.agents[agentId];
  if (!agent) {
    return false;
  }
  return metadataBoolean(agent.metadata, "retiredFromFleet")
    || metadataBoolean(agent.metadata, "staleLocalRegistration");
}

function isBuiltInBrokerAgent(
  snapshot: ScoutBrokerSnapshot,
  agentId: string,
): boolean {
  const agent = snapshot.agents[agentId];
  const definitionId = agent?.definitionId
    ?? metadataString(agent?.metadata, "definitionId")
    ?? agentId;
  return BUILT_IN_AGENT_DEFINITION_IDS.has(definitionId);
}

function isScoutDeliverResponse(value: unknown): value is ScoutDeliverResponse {
  if (!value || typeof value !== "object") {
    return false;
  }
  const kind = (value as { kind?: unknown }).kind;
  return kind === "delivery" || kind === "question" || kind === "rejected";
}

async function brokerPostDeliver(
  baseUrl: string,
  body: unknown,
): Promise<ScoutDeliverResponse> {
  return brokerPostJson<ScoutDeliverResponse>(
    baseUrl,
    scoutBrokerPaths.v1.deliver,
    body,
    { acceptErrorJson: isScoutDeliverResponse },
  );
}

function renderScoutTargetLabel(targetLabel: string): string {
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

function routeTargetForTargetLabel(
  targetLabel: string,
  targetRef?: string,
  aliasScope?: RouteAliasScope,
): { target: ScoutRouteTarget; renderedTarget: string; isBindingRef: boolean } {
  const requestedTargetRef = targetRef?.trim()
    || (targetLabel.trim().startsWith("ref:") ? targetLabel.trim().slice("ref:".length) : "");
  if (requestedTargetRef) {
    return {
      target: { kind: "binding_ref", ref: requestedTargetRef },
      renderedTarget: `ref:${requestedTargetRef}`,
      isBindingRef: true,
    };
  }

  const parsed = parseScoutComposerRouteTarget(targetLabel);
  if (parsed?.kind === "route_alias") {
    return {
      target: { ...parsed, ...(aliasScope ? { scope: aliasScope } : {}) },
      renderedTarget: parsed.value ?? targetLabel.trim(),
      isBindingRef: false,
    };
  }
  if (
    parsed?.kind === "target_handle"
    || parsed?.kind === "binding_ref"
    || parsed?.kind === "session_id"
  ) {
    return {
      target: parsed,
      renderedTarget: parsed.value ?? targetLabel.trim(),
      isBindingRef: parsed.kind === "binding_ref",
    };
  }

  return {
    target: { kind: "agent_label", label: targetLabel },
    renderedTarget: targetLabel,
    isBindingRef: false,
  };
}

function scoutTargetDiagnosticFromDeliveryFailure(
  delivery: Exclude<ScoutDeliverResponse, { kind: "delivery" }>,
): ScoutTargetDiagnostic | undefined {
  const dispatch = (delivery.kind === "question"
    ? delivery.question
    : delivery.rejection) as ScoutDispatchRecord | undefined;
  if (!dispatch) {
    return undefined;
  }

  if (dispatch.kind === "ambiguous") {
    return {
      state: "ambiguous",
      detail: dispatch.detail,
      candidates: dispatch.candidates.map((candidate) => ({
        agentId: candidate.agentId,
        label: candidate.label,
      })),
    };
  }
  if (dispatch.kind === "unavailable" && dispatch.target) {
    return {
      agentId: dispatch.target.agentId,
      state: "unavailable",
      detail: dispatch.target.detail,
      wakePolicy: dispatch.target.wakePolicy ?? null,
      transport: dispatch.target.transport ?? null,
      projectRoot: dispatch.target.projectRoot ?? null,
    };
  }
  if (dispatch.kind === "unknown") {
    return {
      agentId: dispatch.askedLabel,
      state: "unknown",
      registrationKind: null,
      projectRoot: null,
      ...(dispatch.detail ? { detail: dispatch.detail } : {}),
      ...(dispatch.sessionWakeReason ? { sessionWakeReason: dispatch.sessionWakeReason } : {}),
    };
  }
  if (delivery.kind === "rejected" && dispatch.kind === "unparseable") {
    return {
      state: delivery.reason === "missing_target" ? "missing" : "invalid",
      askedLabel: dispatch.askedLabel,
      detail: dispatch.detail,
    };
  }
  return undefined;
}

function buildMentionCandidate(
  snapshot: ScoutBrokerSnapshot,
  agent: AgentDefinition,
): AgentSelectorCandidate {
  const endpoints = Object.values(snapshot.endpoints ?? {}).filter(
    (endpoint) => endpoint.agentId === agent.id,
  );
  // Prefer an active endpoint's harness for disambiguation; fall back to the first registered.
  const preferred =
    endpoints.find((endpoint) => endpoint.state === "active") ??
    endpoints.find(
      (endpoint) => endpoint.state === "idle" || endpoint.state === "waiting",
    ) ??
    endpoints[0];
  const harness =
    preferred?.harness ??
    metadataString(agent.metadata, "harness") ??
    metadataString(agent.metadata, "defaultHarness");
  const profile = metadataString(agent.metadata, "profile");
  const model =
    metadataString(preferred?.metadata, "model") ??
    metadataString(agent.metadata, "model");
  return {
    agentId: agent.id,
    definitionId: agent.definitionId || metadataString(agent.metadata, "definitionId") || agent.id,
    nodeQualifier: agent.nodeQualifier ?? metadataString(agent.metadata, "nodeQualifier"),
    workspaceQualifier:
      agent.workspaceQualifier ?? metadataString(agent.metadata, "workspaceQualifier"),
    ...(harness ? { harness } : {}),
    ...(profile ? { profile } : {}),
    ...(model ? { model } : {}),
    aliases: [
      agent.selector,
      agent.defaultSelector,
      metadataString(agent.metadata, "selector"),
      metadataString(agent.metadata, "defaultSelector"),
    ].filter(Boolean) as string[],
  };
}

function formatBrokerTargetLabel(
  snapshot: ScoutBrokerSnapshot,
  agentId: string,
): string {
  const current = snapshot.agents[agentId];
  if (!current) {
    return `@${agentId}`;
  }

  const candidates = Object.values(snapshot.agents)
    .filter((agent) => !isSupersededBrokerAgent(snapshot, agent.id))
    .map((agent) => buildMentionCandidate(snapshot, agent));
  const candidate = buildMentionCandidate(snapshot, current);

  return formatMinimalAgentIdentity(candidate, candidates);
}

function normalizeProjectLocalResolutionValue(
  value: string | null | undefined,
): string {
  return value?.trim().toLowerCase().replace(/^@+/, "") ?? "";
}

function matchesObviousProjectLocalAlias(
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

function agentProjectRoot(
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
    ?? metadataString(snapshot.agents[agentId]?.metadata, "projectRoot")
    ?? null;
}

function agentPreferredState(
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

function scoreProjectLocalBrokerAgent(
  snapshot: ScoutBrokerSnapshot,
  agentId: string,
  currentProjectRoot: string,
  query: string,
): number {
  const projectRoot = agentProjectRoot(snapshot, agentId);
  if (!projectRoot || resolve(projectRoot) !== resolve(currentProjectRoot)) {
    return -1;
  }

  const agent = snapshot.agents[agentId];
  const formattedLabel = formatBrokerTargetLabel(snapshot, agentId);
  const values = [
    formattedLabel,
    agent?.defaultSelector,
    agent?.selector,
    agent?.handle,
    agent?.displayName,
    agent?.definitionId,
    agentId,
  ];
  const matches = values.filter((value) =>
    matchesObviousProjectLocalAlias(value, query),
  );
  if (matches.length === 0) {
    return -1;
  }

  return 1000 + whoStateRank(agentPreferredState(snapshot, agentId)) * 20;
}

async function findPreferredProjectLocalBrokerTarget(
  snapshot: ScoutBrokerSnapshot,
  label: string,
  currentDirectory: string,
): Promise<ScoutMentionTarget | null> {
  const query = normalizeProjectLocalResolutionValue(label);
  if (!query) {
    return null;
  }

  const currentProjectRoot =
    await findNearestProjectRoot(currentDirectory) ?? currentDirectory;
  const scored = Object.values(snapshot.agents)
    .filter((agent) => agent.id !== OPERATOR_ID)
    .filter((agent) => !isSupersededBrokerAgent(snapshot, agent.id))
    .map((agent) => ({
      agentId: agent.id,
      score: scoreProjectLocalBrokerAgent(
        snapshot,
        agent.id,
        currentProjectRoot,
        query,
      ),
    }))
    .filter((entry) => entry.score >= 0)
    .sort((left, right) => {
      const scoreDelta = right.score - left.score;
      if (scoreDelta !== 0) return scoreDelta;
      return left.agentId.localeCompare(right.agentId);
    });

  if (scored.length === 0) {
    return null;
  }
  if (scored.length > 1 && scored[0]?.score === scored[1]?.score) {
    return null;
  }

  const agentId = scored[0]?.agentId;
  if (!agentId) {
    return null;
  }
  const resolvedLabel = formatBrokerTargetLabel(snapshot, agentId);
  const selector = extractAgentSelectors(resolvedLabel)[0];
  if (!selector) {
    return null;
  }
  return {
    agentId,
    label: resolvedLabel,
    selector,
  };
}

async function resolveMentionTargets(
  snapshot: ScoutBrokerSnapshot,
  text: string,
  currentDirectory: string,
): Promise<{
  resolved: ScoutMentionTarget[];
  unresolved: string[];
  ambiguous: ScoutMentionAmbiguity[];
}> {
  const mentions = extractAgentMentions(text);
  const selectors = mentions.parsed;
  const resolved = new Map<string, ScoutMentionTarget>();
  const unresolved: string[] = [...mentions.unparsed];
  const ambiguous: ScoutMentionAmbiguity[] = [];
  const candidateMap = new Map<string, AgentSelectorCandidate>();
  const endpointBackedAgentIds = [
    ...new Set(
      Object.values(snapshot.endpoints)
        .map((endpoint) => endpoint.agentId)
        .filter((agentId) => (
          agentId
          && agentId !== OPERATOR_ID
          && !isSupersededBrokerAgent(snapshot, agentId)
        )),
    ),
  ];

  for (const agent of Object.values(snapshot.agents)) {
    if (isSupersededBrokerAgent(snapshot, agent.id)) {
      continue;
    }
    candidateMap.set(agent.id, buildMentionCandidate(snapshot, agent));
  }

  for (const selector of selectors) {
    if (selector.definitionId === "system") continue;

    const discovered = await resolveRelayAgentConfig(selector, {
      currentDirectory,
    });
    if (discovered && !candidateMap.has(discovered.agentId)) {
      candidateMap.set(discovered.agentId, {
        agentId: discovered.agentId,
        definitionId: discovered.definitionId,
        nodeQualifier: discovered.instance.nodeQualifier,
        workspaceQualifier: discovered.instance.workspaceQualifier,
        harness: discovered.runtime.harness,
        aliases: [
          discovered.instance.selector,
          discovered.instance.defaultSelector,
        ],
      });
    }

    const candidates = Array.from(candidateMap.values());
    if (selector.definitionId === "all") {
      const targetAgentIds =
        endpointBackedAgentIds.length > 0
          ? endpointBackedAgentIds
          : candidates.map((candidate) => candidate.agentId);
      for (const agentId of targetAgentIds) {
        resolved.set(agentId, { agentId, label: selector.label, selector });
      }
      continue;
    }

    const diagnosis = diagnoseAgentIdentity(selector, candidates);
    if (diagnosis.kind === "resolved") {
      resolved.set(diagnosis.match.agentId, {
        agentId: diagnosis.match.agentId,
        label: selector.label,
        selector,
      });
      continue;
    }
    if (diagnosis.kind === "ambiguous") {
      ambiguous.push({
        label: selector.label,
        selector,
        candidates: diagnosis.candidates.map((candidate) => ({
          agentId: candidate.agentId,
          label: formatMinimalAgentIdentity(candidate, diagnosis.candidates),
        })),
      });
      continue;
    }
    unresolved.push(selector.label);
  }

  return {
    resolved: Array.from(resolved.values()).sort((lhs, rhs) =>
      lhs.agentId.localeCompare(rhs.agentId),
    ),
    unresolved: Array.from(new Set(unresolved)).sort(),
    ambiguous,
  };
}

type ScoutMentionAmbiguity = {
  label: string;
  selector: AgentSelector;
  candidates: ScoutAskAmbiguousCandidate[];
};

type ScoutSingleTargetResolution =
  | { kind: "resolved"; target: ScoutMentionTarget }
  | { kind: "ambiguous"; candidates: ScoutAskAmbiguousCandidate[] }
  | { kind: "unresolved" };

async function resolveSingleBrokerTarget(
  snapshot: ScoutBrokerSnapshot,
  label: string,
  currentDirectory: string,
): Promise<ScoutSingleTargetResolution> {
  const normalized = label.trim();
  if (!normalized) {
    return { kind: "unresolved" };
  }
  const resolution = await resolveMentionTargets(
    snapshot,
    normalized.startsWith("@") ? normalized : `@${normalized}`,
    currentDirectory,
  );
  const preferredProjectLocalTarget =
    await findPreferredProjectLocalBrokerTarget(
      snapshot,
      normalized,
      currentDirectory,
    );
  if (preferredProjectLocalTarget) {
    return { kind: "resolved", target: preferredProjectLocalTarget };
  }
  const firstAmbiguous = resolution.ambiguous[0];
  if (firstAmbiguous) {
    return { kind: "ambiguous", candidates: firstAmbiguous.candidates };
  }
  const first = resolution.resolved[0];
  if (first) {
    return { kind: "resolved", target: first };
  }
  return { kind: "unresolved" };
}

async function describeScoutTargetAvailability(
  snapshot: ScoutBrokerSnapshot,
  target: ScoutMentionTarget,
  currentDirectory: string,
): Promise<ScoutAskTargetDiagnostic> {
  const resolvedConfig = await resolveRelayAgentConfig(target.selector, {
    currentDirectory,
  });
  const registrationKind = resolvedConfig?.registrationKind ?? null;
  const endpoints = Object.values(snapshot.endpoints ?? {}).filter(
    (endpoint) => endpoint.agentId === target.agentId,
  );

  if (endpoints.length > 0) {
    return {
      agentId: target.agentId,
      state: whoEntryState(endpoints, registrationKind ?? "broker"),
      registrationKind,
      projectRoot: resolvedConfig?.projectRoot ?? null,
    };
  }

  if (registrationKind === "discovered") {
    return {
      agentId: target.agentId,
      state: "discovered",
      registrationKind,
      projectRoot: resolvedConfig?.projectRoot ?? null,
    };
  }

  return {
    agentId: target.agentId,
    state:
      snapshot.agents[target.agentId] || registrationKind === "configured"
        ? "offline"
        : "unknown",
    registrationKind,
    projectRoot: resolvedConfig?.projectRoot ?? null,
  };
}

function resolveConversationShareMode(
  snapshot: ScoutBrokerSnapshot,
  nodeId: string,
  participantIds: string[],
  fallback: "local" | "shared",
): "local" | "shared" {
  if (fallback === "shared") return "shared";
  const hasRemoteParticipant = participantIds.some((participantId) => {
    const participant = snapshot.agents[participantId];
    return Boolean(
      participant?.authorityNodeId && participant.authorityNodeId !== nodeId,
    );
  });
  return hasRemoteParticipant ? "shared" : fallback;
}

export function stripScoutAgentSelectorLabels(text: string): string {
  return extractAgentSelectors(text)
    .reduce(
      (next, selector) =>
        [selector.label, `@${selector.raw}`]
          .reduce((value, label) => value.replaceAll(label, ""), next)
          .replace(/\s{2,}/g, " ")
          .trim(),
      text,
    )
    .trim();
}

async function ensureBrokerActor(
  baseUrl: string,
  snapshot: ScoutBrokerSnapshot,
  actorId: string,
  displayName?: string,
): Promise<void> {
  const resolvedDisplayName = actorId === OPERATOR_ID
    ? displayName?.trim() || resolveOperatorName()
    : displayName?.trim() || titleCaseName(actorId);
  const existingActor = snapshot.actors[actorId];
  if (existingActor || snapshot.agents[actorId]) {
    if (actorId === OPERATOR_ID
      && existingActor
      && existingActor.displayName !== resolvedDisplayName) {
      const actor: ScoutBrokerActorRecord = {
        ...existingActor,
        kind: "person",
        displayName: resolvedDisplayName,
        handle: existingActor.handle || actorId,
        labels: existingActor.labels ?? ["scout"],
        metadata: existingActor.metadata ?? { source: "scout-cli" },
      };
      await brokerPostJson(baseUrl, scoutBrokerPaths.v1.actors, actor);
      snapshot.actors[actorId] = actor;
    }
    return;
  }
  const actor: ScoutBrokerActorRecord = {
    id: actorId,
    kind: actorId === OPERATOR_ID ? "person" : "agent",
    displayName: resolvedDisplayName,
    handle: actorId,
    labels: ["scout"],
    metadata: { source: "scout-cli" },
  };
  await brokerPostJson(baseUrl, scoutBrokerPaths.v1.actors, actor);
  snapshot.actors[actorId] = actor;
}

async function syncBrokerBinding(
  baseUrl: string,
  snapshot: ScoutBrokerSnapshot,
  binding: Awaited<ReturnType<typeof inferLocalAgentBinding>>,
  options: { includeEndpoint?: boolean } = {},
): Promise<void> {
  if (!binding) return;
  await brokerPostJson(baseUrl, scoutBrokerPaths.v1.actors, binding.actor);
  await brokerPostJson(baseUrl, scoutBrokerPaths.v1.agents, binding.agent);
  snapshot.actors[binding.actor.id] = binding.actor;
  snapshot.agents[binding.agent.id] = binding.agent;
  if (options.includeEndpoint ?? true) {
    await brokerPostJson(
      baseUrl,
      scoutBrokerPaths.v1.endpoints,
      binding.endpoint,
    );
    snapshot.endpoints[binding.endpoint.id] = binding.endpoint;
  }
}

export function scoutBrokerAgentRegistrationFromConfig(
  config: ResolvedRelayAgentConfig,
  nodeId: string,
): { actor: ScoutBrokerActorRecord; agent: ScoutBrokerAgentRecord } {
  const source =
    config.source === "inferred" ? "project-inferred" : "relay-agent-registry";
  const metadata = {
    source,
    project: config.projectName,
    projectRoot: config.projectRoot,
    tmuxSession: config.runtime.sessionId,
    definitionId: config.definitionId,
    instanceId: config.instance.id,
    selector: config.instance.selector,
    defaultSelector: config.instance.defaultSelector,
    nodeQualifier: config.instance.nodeQualifier,
    workspaceQualifier: config.instance.workspaceQualifier,
    branch: config.instance.branch,
  };

  return {
    actor: {
      id: config.agentId,
      kind: "agent",
      displayName: config.displayName,
      handle: config.definitionId,
      labels: ["relay", "project", "agent", "local-agent"],
      metadata,
    },
    agent: {
      id: config.agentId,
      kind: "agent",
      definitionId: config.definitionId,
      nodeQualifier: config.instance.nodeQualifier,
      workspaceQualifier: config.instance.workspaceQualifier,
      selector: config.instance.selector,
      defaultSelector: config.instance.defaultSelector,
      displayName: config.displayName,
      handle: config.definitionId,
      labels: ["relay", "project", "agent", "local-agent"],
      metadata: {
        ...metadata,
        brokerRegistered: true,
        summary: `${config.displayName} agent for ${config.projectName}.`,
        role: "Agent",
      },
      agentClass: "general",
      capabilities: config.capabilities,
      wakePolicy: "on_demand",
      homeNodeId: nodeId,
      authorityNodeId: nodeId,
      advertiseScope: "local",
    },
  };
}

async function syncBrokerAgentRegistration(
  baseUrl: string,
  snapshot: ScoutBrokerSnapshot,
  registration: {
    actor: ScoutBrokerActorRecord;
    agent: ScoutBrokerAgentRecord;
  },
): Promise<void> {
  await brokerPostJson(baseUrl, scoutBrokerPaths.v1.actors, registration.actor);
  await brokerPostJson(baseUrl, scoutBrokerPaths.v1.agents, registration.agent);
  snapshot.actors[registration.actor.id] = registration.actor;
  snapshot.agents[registration.agent.id] = registration.agent;
}

export async function registerScoutLocalAgentBinding(input: {
  agentId: string;
  broker?: ScoutBrokerContext | null;
}): Promise<ScoutLocalAgentBindingSyncResult | null> {
  const broker = input.broker ?? (await loadScoutBrokerContext());
  const nodeId = broker?.node.id ?? process.env.OPENSCOUT_NODE_ID ?? "local";
  const { inferLocalAgentBinding } = await import("@openscout/runtime/harnesses");
  const binding = await inferLocalAgentBinding(input.agentId, nodeId);
  if (!binding) {
    return null;
  }
  if (broker) {
    await syncBrokerBinding(broker.baseUrl, broker.snapshot, binding);
  }
  return {
    binding,
    brokerRegistered: Boolean(broker),
  };
}

export async function retireScoutLocalAgentBinding(input: {
  agentId: string;
  broker?: ScoutBrokerContext | null;
}): Promise<boolean> {
  const broker = input.broker ?? await loadScoutBrokerContext();
  if (!broker) {
    return false;
  }

  const retiredAt = Date.now();
  let retired = false;
  const agent = broker.snapshot.agents[input.agentId];
  if (agent) {
    const nextAgent: ScoutBrokerAgentRecord = {
      ...agent,
      metadata: {
        ...(agent.metadata ?? {}),
        retiredFromFleet: true,
        retiredAt,
      },
    };
    await brokerPostJson(broker.baseUrl, scoutBrokerPaths.v1.agents, nextAgent);
    broker.snapshot.agents[input.agentId] = nextAgent;
    retired = true;
  }

  for (const endpoint of Object.values(broker.snapshot.endpoints)) {
    if (endpoint.agentId !== input.agentId) {
      continue;
    }
    const nextEndpoint: ScoutBrokerEndpointRecord = {
      ...endpoint,
      state: "offline",
      metadata: {
        ...(endpoint.metadata ?? {}),
        retiredFromFleet: true,
        retiredAt,
        lastError: "local agent card retired",
        lastFailedAt: retiredAt,
      },
    };
    await brokerPostJson(broker.baseUrl, scoutBrokerPaths.v1.endpoints, nextEndpoint);
    broker.snapshot.endpoints[endpoint.id] = nextEndpoint;
    retired = true;
  }

  return retired;
}

async function resolveConversationActorId(
  baseUrl: string,
  snapshot: ScoutBrokerSnapshot,
  nodeId: string,
  actorId: string,
  currentDirectory: string,
  displayName?: string,
): Promise<string> {
  const trimmed = actorId.trim();
  // Outside a project with no agent context, a person's sender id is the
  // operator's name (see resolveScoutSenderId). That person is the operator,
  // not a relay agent to register under their name.
  const normalized = !trimmed || isOperatorSenderId(trimmed) ? OPERATOR_ID : trimmed;
  if (snapshot.agents[normalized] || snapshot.actors[normalized]) {
    return normalized;
  }
  if (normalized === OPERATOR_ID) {
    await ensureBrokerActor(baseUrl, snapshot, normalized, displayName);
    return normalized;
  }

  const configured = await ensureRelayAgentConfigured(normalized, {
    currentDirectory,
    ensureCurrentProjectConfig: true,
  });
  if (!configured) {
    await ensureBrokerActor(baseUrl, snapshot, normalized, displayName);
    return normalized;
  }

  const { inferLocalAgentBinding } = await import("@openscout/runtime/harnesses");
  const binding = await inferLocalAgentBinding(configured.agentId, nodeId);
  if (binding) {
    await syncBrokerBinding(baseUrl, snapshot, binding);
    return binding.actor.id;
  }

  // Auto-register the agent in the broker even without a running session.
  // This gives Claude Code / Codex / Pi sessions an identity card automatically
  // when they send from a project directory — no explicit setup step needed.
  await syncBrokerAgentRegistration(
    baseUrl,
    snapshot,
    scoutBrokerAgentRegistrationFromConfig(configured, nodeId),
  );
  return configured.agentId;
}

export function isReusableBrokerRegisteredTargetAgent(
  agent: ScoutBrokerAgentRecord | undefined,
): boolean {
  return Boolean(
    agent
    && !metadataBoolean(agent.metadata, "staleLocalRegistration")
    && (
      metadataString(agent.metadata, "source") !== "relay-agent-registry"
      || metadataBoolean(agent.metadata, "brokerRegistered")
    )
  );
}

async function ensureTargetRelayAgentRegistered(
  baseUrl: string,
  snapshot: ScoutBrokerSnapshot,
  nodeId: string,
  agentId: string,
  currentDirectory: string,
): Promise<boolean> {
  const existingAgent = snapshot.agents[agentId];
  if (isReusableBrokerRegisteredTargetAgent(existingAgent)) {
    return true;
  }
  const configured = await ensureRelayAgentConfigured(agentId, {
    currentDirectory,
    syncLegacyMirror: true,
  });
  if (!configured) {
    return false;
  }

  const { inferLocalAgentBinding } = await import("@openscout/runtime/harnesses");
  const binding = await inferLocalAgentBinding(configured.agentId, nodeId);
  if (!binding) {
    await syncBrokerAgentRegistration(
      baseUrl,
      snapshot,
      scoutBrokerAgentRegistrationFromConfig(configured, nodeId),
    );
    return true;
  }

  await syncBrokerBinding(baseUrl, snapshot, binding, {
    includeEndpoint: binding.endpoint.state !== "waiting",
  });
  return Boolean(binding);
}

export async function syncScoutBrokerBindings(input: {
  currentDirectory: string;
  operatorId?: string;
  operatorName?: string;
}): Promise<boolean> {
  const broker = await loadScoutBrokerContext();
  if (!broker) {
    return false;
  }

  const operatorId = input.operatorId?.trim() || OPERATOR_ID;
  await ensureBrokerActor(
    broker.baseUrl,
    broker.snapshot,
    operatorId,
    input.operatorName,
  );

  const setup = await loadResolvedRelayAgents({
    currentDirectory: input.currentDirectory,
  });

  for (const error of setup.projectErrors) {
    console.warn(`[scout] quarantined project ${error.relativePath}: ${error.message}`);
  }

  for (const agent of setup.discoveredAgents) {
    await ensureTargetRelayAgentRegistered(
      broker.baseUrl,
      broker.snapshot,
      broker.node.id,
      agent.agentId,
      input.currentDirectory,
    );
  }

  return true;
}

function conversationDefinition(
  snapshot: ScoutBrokerSnapshot,
  nodeId: string,
  channel: string | undefined,
  senderId: string,
  targetParticipantIds: string[] = [],
): ScoutBrokerConversationRecord {
  const requestedChannel = channel?.trim();
  if (!requestedChannel) throw new Error("Delivery requires an explicit target or channel; use scout ask --channel shared --fyi for shared news.");
  const normalizedChannel = scoutChannelName(requestedChannel);
  const naturalKey = scoutChannelNaturalKey(normalizedChannel);
  const broadcastParticipants = normalizedChannel === "broadcast" ? [
    ...new Set([OPERATOR_ID, senderId, ...Object.values(snapshot.endpoints)
      .filter((endpoint) => endpoint.state !== "offline" && snapshot.agents[endpoint.agentId])
      .map((endpoint) => endpoint.agentId)]),
  ].sort() : [];
  const scopedParticipants = [
    ...new Set([OPERATOR_ID, senderId, ...targetParticipantIds]),
  ].sort();

  if (normalizedChannel === "voice") {
    return {
      id: stableChannelId(naturalKey),
      kind: "channel",
      title: "voice",
      visibility: "workspace",
      shareMode: resolveConversationShareMode(
        snapshot,
        nodeId,
        scopedParticipants,
        "local",
      ),
      authorityNodeId: nodeId,
      participantIds: scopedParticipants,
      metadata: { surface: "scout-cli", channel: "voice", naturalKey },
    };
  }
  if (normalizedChannel === "system") {
    return {
      id: stableChannelId(naturalKey),
      kind: "system",
      title: "system",
      visibility: "system",
      shareMode: "local",
      authorityNodeId: nodeId,
      participantIds: [OPERATOR_ID, senderId].sort(),
      metadata: { surface: "scout-cli", channel: "system", naturalKey },
    };
  }
  if (normalizedChannel === "broadcast") {
    return {
      id: stableChannelId(naturalKey),
      kind: "channel",
      title: "broadcast",
      visibility: "workspace",
      shareMode: "shared",
      authorityNodeId: nodeId,
      participantIds: broadcastParticipants,
      metadata: { surface: "scout-cli", channel: "broadcast", naturalKey },
    };
  }
  return {
    id: stableChannelId(naturalKey),
    kind: "channel",
    title: normalizedChannel,
    visibility: "workspace",
    shareMode: resolveConversationShareMode(
      snapshot,
      nodeId,
      scopedParticipants,
      "local",
    ),
    authorityNodeId: nodeId,
    participantIds: scopedParticipants,
    metadata: { surface: "scout-cli", channel: normalizedChannel, naturalKey },
  };
}

/**
 * A `chn-…` channel is a conversation id, not a name. Treating it as a name
 * would mint a second room titled with the id, so it resolves to that
 * conversation or fails with a reason.
 */
export function existingConversationForChannelId(
  snapshot: Pick<ScoutBrokerSnapshot, "conversations">,
  channel: string | undefined,
  senderId: string,
): ScoutBrokerConversationRecord | null {
  const conversationId = channel?.trim();
  if (!conversationId?.startsWith(CHANNEL_ID_PREFIX)) return null;
  const existing = snapshot.conversations[conversationId];
  if (!existing) {
    throw new Error(
      `Unknown conversation ${conversationId}: a chn- channel is a conversation id, not a channel name, and this broker has no conversation with that id. Reply with --ref, address the agent, or use a channel name.`,
    );
  }
  if (senderId !== OPERATOR_ID && !existing.participantIds.includes(senderId)) {
    throw new Error(
      `${senderId} is not a participant of conversation ${conversationId}; address the agent or use a channel name instead.`,
    );
  }
  return existing;
}

async function ensureBrokerConversation(
  baseUrl: string,
  snapshot: ScoutBrokerSnapshot,
  nodeId: string,
  channel: string | undefined,
  senderId: string,
  targetParticipantIds: string[] = [],
): Promise<ScoutBrokerConversationRecord> {
  const conversationById = existingConversationForChannelId(snapshot, channel, senderId);
  if (conversationById) return conversationById;
  const definition = conversationDefinition(
    snapshot,
    nodeId,
    channel,
    senderId,
    targetParticipantIds,
  );
  const existing = snapshot.conversations[definition.id];
  const naturalKey = conversationNaturalKey(definition);
  const equivalentConversations = naturalKey
    ? conversationsWithNaturalKey(Object.values(snapshot.conversations), naturalKey)
    : [];
  const nextParticipants = definition.metadata?.channel === "broadcast" ? definition.participantIds : [
    ...new Set([
      ...equivalentConversations.flatMap((conversation) => conversation.participantIds),
      ...definition.participantIds,
    ]),
  ].sort();

  if (
    !existing ||
    existing.kind !== definition.kind ||
    existing.visibility !== definition.visibility ||
    existing.shareMode !== definition.shareMode ||
    nextParticipants.join("\u0000") !== existing.participantIds.join("\u0000")
  ) {
    const nextConversation: ScoutBrokerConversationRecord = {
      ...definition,
      participantIds: nextParticipants,
    };
    await brokerPostJson(
      baseUrl,
      scoutBrokerPaths.v1.conversations,
      nextConversation,
    );
    snapshot.conversations[nextConversation.id] = nextConversation;
    return nextConversation;
  }

  return existing;
}

function directConversationIdForActors(
  sourceId: string,
  targetId: string,
): string {
  if (sourceId === targetId) {
    return `dm.${sourceId}.${targetId}`;
  }
  if (sourceId === OPERATOR_ID || targetId === OPERATOR_ID) {
    const peerId = sourceId === OPERATOR_ID ? targetId : sourceId;
    return `dm.${OPERATOR_ID}.${peerId}`;
  }
  return `dm.${[sourceId, targetId].sort().join(".")}`;
}

function relayChannelMetadata(
  conversation: Pick<ScoutBrokerConversationRecord, "kind">,
  explicitChannel?: string,
): string {
  const normalized = explicitChannel?.trim();
  if (normalized) {
    return normalized;
  }
  return conversation.kind === "direct" ? "dm" : "shared";
}

function relayAudienceReason(
  conversation: Pick<ScoutBrokerConversationRecord, "kind">,
): "direct_message" | "mention" {
  return conversation.kind === "direct" ? "direct_message" : "mention";
}

function relayRouteKind(
  conversation: Pick<ScoutBrokerConversationRecord, "id" | "kind" | "metadata">,
): "dm" | "channel" | "broadcast" {
  if (conversation.kind === "direct") {
    return "dm";
  }
  return ["shared", "broadcast"].includes(String(conversation.metadata?.channel)) ? "broadcast" : "channel";
}

function buildScoutEntityId(prefix: string, createdAtMs: number): string {
  return `${prefix}-${createdAtMs.toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

/** The work id a pinned Codex chat always gets, so pinning twice reuses it. */
export function scoutCodexChatWorkId(threadId: string): string {
  return `work-codex-${threadId}`;
}

export type ScoutCodexChatWork = { workId: string; title: string; created: boolean };

/**
 * A ChatGPT-app Codex chat as Scout work, so a figure can stand for it.
 * Nothing is attached or resumed: the chat keeps its one writer (the app);
 * the work only remembers the thread id (`metadata.codexThreadId`) for Talk
 * and later replies in place. Idempotent per thread.
 */
export async function ensureScoutCodexChatWork(input: {
  threadId: string;
  title: string;
  cwd?: string | null;
  createdAtMs?: number;
}): Promise<ScoutCodexChatWork> {
  const threadId = input.threadId.trim();
  if (!/^[0-9a-f-]{16,64}$/iu.test(threadId)) throw new Error(`not a Codex thread id: ${input.threadId}`);
  const broker = await requireScoutBrokerContext();
  const workId = scoutCodexChatWorkId(threadId);
  const existing = broker.snapshot.collaborationRecords?.[workId];
  if (existing) return { workId, title: existing.title, created: false };

  const createdAt = input.createdAtMs ?? Date.now();
  const title = input.title.trim() || `Codex ${threadId.slice(0, 8)}`;
  const record: CollaborationRecord = {
    id: workId,
    kind: "work_item",
    state: "open",
    acceptanceState: "none",
    title,
    createdById: OPERATOR_ID,
    // The operator drives the chat in the ChatGPT app.
    ownerId: OPERATOR_ID,
    nextMoveOwnerId: OPERATOR_ID,
    requestedById: OPERATOR_ID,
    createdAt,
    updatedAt: createdAt,
    labels: ["codex-chat"],
    metadata: {
      source: "scout-session-pin",
      harness: "codex",
      codexThreadId: threadId,
      ...(input.cwd?.trim() ? { cwd: input.cwd.trim() } : {}),
    },
  };
  await brokerPostJson(broker.baseUrl, scoutBrokerPaths.v1.collaborationRecords, record);
  const event: CollaborationEvent = {
    id: buildScoutEntityId("evt", createdAt),
    recordId: workId,
    recordKind: "work_item",
    kind: "created",
    actorId: OPERATOR_ID,
    at: createdAt,
    summary: `Pinned the Codex chat “${title}”`,
    metadata: { source: "scout-session-pin" },
  };
  await brokerPostJson(broker.baseUrl, scoutBrokerPaths.v1.collaborationEvents, event);
  return { workId, title, created: true };
}

async function createScoutTrackedWorkItem(input: {
  baseUrl: string;
  senderId: string;
  targetAgentId: string;
  conversationId: string;
  createdAtMs: number;
  source: string;
  workItem: ScoutWorkItemInput;
  recordId?: string;
}): Promise<ScoutTrackedWorkItem> {
  const recordId = input.recordId?.trim() || buildScoutEntityId("work", input.createdAtMs);
  const record: CollaborationRecord = {
    id: recordId,
    kind: "work_item",
    state: "open",
    // Finished work goes to done unless the asker chose review.
    acceptanceState: input.workItem.acceptanceState ?? "none",
    title: input.workItem.title.trim(),
    summary: input.workItem.summary?.trim() || undefined,
    createdById: input.senderId,
    ownerId: input.targetAgentId,
    nextMoveOwnerId: input.targetAgentId,
    conversationId: input.conversationId,
    parentId: input.workItem.parentId?.trim() || undefined,
    priority: input.workItem.priority,
    labels: input.workItem.labels?.map((label) => label.trim()).filter(Boolean),
    createdAt: input.createdAtMs,
    updatedAt: input.createdAtMs,
    requestedById: input.senderId,
    metadata: {
      source: input.source,
      ...(input.workItem.metadata ?? {}),
    },
  };

  await brokerPostJson(
    input.baseUrl,
    scoutBrokerPaths.v1.collaborationRecords,
    record,
  );

  const event: CollaborationEvent = {
    id: buildScoutEntityId("evt", input.createdAtMs),
    recordId,
    recordKind: "work_item",
    kind: "created",
    actorId: input.senderId,
    at: input.createdAtMs,
    summary: input.workItem.summary?.trim() || input.workItem.title.trim(),
    metadata: {
      source: input.source,
    },
  };

  await brokerPostJson(
    input.baseUrl,
    scoutBrokerPaths.v1.collaborationEvents,
    event,
  );

  return createTrackedWorkItemSummary(record);
}

function normalizeWorkItemLabels(
  labels: string[] | undefined,
): string[] | undefined {
  if (!labels) {
    return undefined;
  }
  const normalized = labels.map((label) => label.trim()).filter(Boolean);
  return normalized.length > 0 ? normalized : undefined;
}

async function ensureBrokerDirectConversationBetween(
  baseUrl: string,
  snapshot: ScoutBrokerSnapshot,
  nodeId: string,
  sourceId: string,
  targetId: string,
): Promise<ScoutDirectSessionResult> {
  const conversationId =
    targetId === SCOUT_AGENT_ID && sourceId === OPERATOR_ID
      ? LEGACY_SCOUT_DIRECT_CONVERSATION_ID
      : directConversationIdForActors(sourceId, targetId);
  const participantIds = [...new Set([sourceId, targetId])].sort();
  const nextShareMode = resolveConversationShareMode(
    snapshot,
    nodeId,
    participantIds,
    "local",
  );
  const existing = snapshot.conversations[conversationId];
  const alreadyMatches =
    existing &&
    existing.kind === "direct" &&
    existing.shareMode === nextShareMode &&
    existing.visibility === "private" &&
    existing.participantIds.join("\u0000") === participantIds.join("\u0000");

  if (alreadyMatches) {
    const preferredTargetId = targetId === OPERATOR_ID ? sourceId : targetId;
    return {
      agent: snapshot.agents[preferredTargetId] ?? snapshot.agents[sourceId],
      conversation: existing,
      existed: true,
    };
  }

  const nonOperatorParticipants = participantIds.filter(
    (participantId) => participantId !== OPERATOR_ID,
  );
  const conversationTitle =
    sourceId === OPERATOR_ID || targetId === OPERATOR_ID
      ? displayNameForBrokerActor(
          snapshot,
          nonOperatorParticipants[0] ?? targetId,
        )
      : `${displayNameForBrokerActor(snapshot, sourceId)} <> ${displayNameForBrokerActor(snapshot, targetId)}`;

  const definition: ScoutBrokerConversationRecord = {
    id: conversationId,
    kind: "direct",
    title:
      targetId === SCOUT_AGENT_ID && sourceId === OPERATOR_ID
        ? "Scout"
        : conversationTitle,
    visibility: "private",
    shareMode: nextShareMode,
    authorityNodeId: nodeId,
    participantIds,
    metadata: {
      surface: "scout",
      ...(targetId === SCOUT_AGENT_ID && sourceId === OPERATOR_ID
        ? { role: "partner" }
        : {}),
    },
  };

  await brokerPostJson(baseUrl, scoutBrokerPaths.v1.conversations, definition);
  snapshot.conversations[definition.id] = definition;

  return {
    agent: snapshot.agents[targetId] ?? snapshot.agents[sourceId],
    conversation: definition,
    existed: Boolean(existing),
  };
}

/** Preserve the ordinary sender enrichment; the broker alone chooses the operator DM. */
export async function sendScoutOperatorAttachment(input: {
  senderId: string; currentDirectory: string; body: string; attachment: import("@openscout/protocol").AttachmentUpload;
}): Promise<MessageRecord> {
  assertLocalAttachmentBroker(resolveScoutBrokerUrl());
  const contextResult = await loadScoutBrokerContextResult(undefined, { scope: "identity" });
  if (!contextResult.ok) throw new Error("operator attachment broker is unavailable");
  const { baseUrl, snapshot, node } = contextResult.context;
  const senderId = await resolveConversationActorId(baseUrl, snapshot, node.id, input.senderId, input.currentDirectory);
  return await postOperatorAttachment({ baseUrl, socketPath: resolveBrokerSocketPathForBaseUrl(baseUrl), actorId: senderId,
    requestId: `notify-${randomUUID()}`, body: input.body, attachment: input.attachment });
}

export async function sendScoutMessage(input: {
  requestId?: string;
  senderId: string;
  body: string;
  targetLabel?: string;
  targetRef?: string;
  channel?: string;
  shouldSpeak?: boolean;
  attachments?: OutgoingAttachmentInput[];
  clientMessageId?: string | null;
  createdAtMs?: number;
  executionHarness?: AgentHarness;
  currentDirectory?: string;
  source?: string;
  wake?: boolean;
  operatorSignal?: ScoutDeliverRequest["operatorSignal"];
  aliasScope?: RouteAliasScope;
}): Promise<ScoutMessagePostResult> {
  const currentDirectory = input.currentDirectory ?? process.cwd();
  const source = input.source?.trim() || "scout-cli";
  const wake = input.wake ?? false;
  const deliveryIntent = wake ? "consult" : "tell";
  const wakeExecution = wake
    ? {
        ...(input.executionHarness ? { harness: input.executionHarness } : {}),
        session: "new" as const,
      }
    : undefined;
  const wakeInvocationMetadata = wake
    ? {
        source,
        sourceIntent: "tell_wake",
      }
    : undefined;

  const requestedTargetLabel = input.targetLabel?.trim();
  const requestedTargetRef = input.targetRef?.trim();
  if (requestedTargetLabel || requestedTargetRef) {
    // Explicit routes are already complete broker commands. Do not fetch and
    // clone the global registry just to post one delivery; the broker owns
    // target resolution and only the caller identity needs local enrichment.
    // The identity scope carries the registered actor rows sender resolution
    // needs — an empty snapshot would synthesize an upsert that replaces the
    // sender's labels/metadata.
    const contextResult = await loadScoutBrokerContextResult(undefined, {
      scope: "identity",
    });
    if (!contextResult.ok) {
      return { usedBroker: false, invokedTargets: [], unresolvedTargets: [] };
    }
    const senderId = await resolveConversationActorId(
      contextResult.context.baseUrl,
      contextResult.context.snapshot,
      contextResult.context.node.id,
      input.senderId,
      currentDirectory,
    );
    const { target, renderedTarget, isBindingRef } = routeTargetForTargetLabel(
      requestedTargetLabel ?? "",
      requestedTargetRef,
      input.aliasScope,
    );
    const delivery = await brokerPostDeliver(contextResult.context.baseUrl, {
      ...(input.requestId ? { requestId: input.requestId } : {}),
      caller: {
        actorId: senderId,
        nodeId: contextResult.context.node.id,
        currentDirectory,
        metadata: { source },
      },
      target,
      targetLabel: renderedTarget,
      body: input.body,
      attachments: normalizeOutgoingAttachments(input.attachments),
      intent: deliveryIntent,
      channel: input.channel,
      speechText: input.shouldSpeak ? stripScoutAgentSelectorLabels(input.body) : undefined,
      execution: wake
        ? {
            ...wakeExecution,
            session: isBindingRef || target.kind === "target_handle" ? "existing" : "new",
          }
        : undefined,
      ensureAwake: wake ? true : undefined,
      messageMetadata: {
        source,
        ...clientMessageMetadata(input.clientMessageId),
        ...(wake ? { wake } : {}),
      },
      invocationMetadata: wakeInvocationMetadata,
      operatorSignal: input.operatorSignal,
    });
    if (delivery.kind !== "delivery") {
      return {
        usedBroker: true,
        invokedTargets: [],
        unresolvedTargets: [renderedTarget],
        targetDiagnostic: scoutTargetDiagnosticFromDeliveryFailure(delivery),
      };
    }
    return {
      usedBroker: true,
      conversationId: delivery.conversation.id,
      messageId: delivery.message.id,
      bindingRef: delivery.receipt?.bindingRef ?? delivery.bindingRef,
      flight: delivery.flight,
      invokedTargets: delivery.targetAgentId ? [delivery.targetAgentId] : [],
      unresolvedTargets: [],
      routeKind: delivery.routeKind,
    };
  }

  const broker = await loadScoutBrokerContext();
  if (!broker) {
    return { usedBroker: false, invokedTargets: [], unresolvedTargets: [] };
  }

  const senderId = await resolveConversationActorId(
    broker.baseUrl,
    broker.snapshot,
    broker.node.id,
    input.senderId,
    currentDirectory,
  );

  // A channel is a complete destination. Package names and other @ text in
  // its body are payload, not additional targets or a request to wake agents.
  const mentionResolution = input.channel
    ? { resolved: [], unresolved: [], ambiguous: [] }
    : await resolveMentionTargets(broker.snapshot, input.body, currentDirectory);
  const selectors = input.channel ? [] : extractAgentSelectors(input.body);

  if (
    selectors.length === 1
    && mentionResolution.resolved.length + mentionResolution.unresolved.length + mentionResolution.ambiguous.length === 1
  ) {
    const targetLabel = selectors[0]!.label;
    const delivery = await brokerPostDeliver(broker.baseUrl, {
      ...(input.requestId ? { requestId: input.requestId } : {}),
      caller: {
        actorId: senderId,
        nodeId: broker.node.id,
        currentDirectory,
        metadata: { source },
      },
      target: {
        kind: "agent_label",
        label: targetLabel,
      },
      targetLabel,
      body: input.body,
      attachments: normalizeOutgoingAttachments(input.attachments),
      intent: deliveryIntent,
      channel: input.channel,
      speechText: input.shouldSpeak ? stripScoutAgentSelectorLabels(input.body) : undefined,
      execution: wakeExecution,
      ensureAwake: wake ? true : undefined,
      messageMetadata: {
        source,
        ...clientMessageMetadata(input.clientMessageId),
        ...(wake ? { wake } : {}),
      },
      invocationMetadata: wakeInvocationMetadata,
      operatorSignal: input.operatorSignal,
    });
    if (delivery.kind !== "delivery") {
      return {
        usedBroker: true,
        invokedTargets: [],
        unresolvedTargets: [targetLabel],
        targetDiagnostic: scoutTargetDiagnosticFromDeliveryFailure(delivery),
      };
    }
    return {
      usedBroker: true,
      conversationId: delivery.conversation.id,
      messageId: delivery.message.id,
      flight: delivery.flight,
      invokedTargets: delivery.targetAgentId ? [delivery.targetAgentId] : [],
      unresolvedTargets: [],
      routeKind: delivery.routeKind,
    };
  }

  const createdAtMs = input.createdAtMs ?? Date.now();
  const availableTargets = (
    await Promise.all(
      mentionResolution.resolved.map(async (target) =>
        (await ensureTargetRelayAgentRegistered(
          broker.baseUrl,
          broker.snapshot,
          broker.node.id,
          target.agentId,
          currentDirectory,
        ))
          ? target
          : null,
      ),
    )
  ).filter((target): target is ScoutMentionTarget => Boolean(target));

  const validTargets = [
    ...new Set(
      availableTargets
        .map((target) => target.agentId)
        .filter(
          (target) =>
            target !== senderId && Boolean(broker.snapshot.agents[target]),
        ),
    ),
  ].sort();

  const unresolvedTargets = mentionResolution.resolved
    .filter((target) => !validTargets.includes(target.agentId))
    .map((target) => target.label)
    .concat(mentionResolution.unresolved)
    .concat(mentionResolution.ambiguous.map((entry) => entry.label));
  if (unresolvedTargets.length > 0) {
    return { usedBroker: true, invokedTargets: [], unresolvedTargets };
  }

  if (validTargets.length === 0 && !input.channel) {
    return {
      usedBroker: true,
      invokedTargets: [],
      unresolvedTargets: [],
      routingError: "missing_destination",
    };
  }
  if (validTargets.length > 1 && !input.channel) {
    return {
      usedBroker: true,
      invokedTargets: [],
      unresolvedTargets: [],
      routingError: "multi_target_requires_explicit_channel",
    };
  }

  // Route to DM when there's a single mention target. Group delivery must pin
  // a channel explicitly instead of silently drifting into shared.
  let conversation: ScoutBrokerConversationRecord;
  if (validTargets.length === 1 && !input.channel) {
    const dm = await ensureBrokerDirectConversationBetween(
      broker.baseUrl,
      broker.snapshot,
      broker.node.id,
      senderId,
      validTargets[0],
    );
    conversation = dm.conversation;
  } else {
    conversation = await ensureBrokerConversation(
      broker.baseUrl,
      broker.snapshot,
      broker.node.id,
      input.channel,
      senderId,
      validTargets,
    );
  }
  const messageId = `m-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const speechText = input.shouldSpeak
    ? stripScoutAgentSelectorLabels(input.body)
    : "";
  const returnAddress = buildScoutReturnAddress(broker.snapshot, senderId, {
    conversationId: conversation.id,
    replyToMessageId: messageId,
  });

  await brokerPostJson(broker.baseUrl, scoutBrokerPaths.v1.messages, {
    id: messageId,
    conversationId: conversation.id,
    actorId: senderId,
    originNodeId: broker.node.id,
    class: conversation.kind === "system" ? "system" : "agent",
    body: input.body,
    attachments: normalizeOutgoingAttachments(input.attachments),
    mentions: mentionResolution.resolved
      .filter((target) => validTargets.includes(target.agentId))
      .map((target) => ({ actorId: target.agentId, label: target.label })),
    speech: speechText ? { text: speechText } : undefined,
    audience:
      validTargets.length > 0
        ? { notify: validTargets, reason: relayAudienceReason(conversation) }
        : undefined,
    visibility: conversation.visibility,
    policy: "durable",
    createdAt: createdAtMs,
    metadata: {
      source,
      relayChannel: relayChannelMetadata(conversation, input.channel),
      relayTargetIds: validTargets,
      relayMessageId: messageId,
      ...clientMessageMetadata(input.clientMessageId),
      returnAddress,
    },
  });

  return {
    usedBroker: true,
    conversationId: conversation.id,
    messageId,
    invokedTargets: validTargets,
    unresolvedTargets,
    routeKind: relayRouteKind(conversation),
  };
}

/** Input shape for an attachment supplied by a caller (MCP). */
export type OutgoingAttachmentInput = {
  id?: string;
  mediaType: string;
  fileName?: string;
  blobKey?: string;
  url?: string;
};

/**
 * Validate caller-supplied attachments and mint ids where absent. Drops any
 * attachment lacking a media type or a way to fetch it (url/blobKey). Returns
 * undefined when nothing usable remains, to keep the broker payload clean.
 * A stable message ID makes generated attachment IDs repeatable on retries.
 */
export function normalizeOutgoingAttachments(
  attachments: OutgoingAttachmentInput[] | undefined,
  stableMessageId?: string,
): MessageAttachment[] | undefined {
  if (!attachments?.length) {
    return undefined;
  }
  const normalized: MessageAttachment[] = [];
  for (const [index, attachment] of attachments.entries()) {
    const mediaType = attachment?.mediaType?.trim();
    const url = attachment?.url?.trim();
    const blobKey = attachment?.blobKey?.trim();
    if (!mediaType || (!url && !blobKey)) {
      continue;
    }
    normalized.push({
      id: attachment.id?.trim() || (stableMessageId
        ? `att-${createHash("sha256").update(JSON.stringify([stableMessageId, index])).digest("hex")}`
        : `att-${randomUUID()}`),
      mediaType,
      fileName: attachment.fileName?.trim() || undefined,
      url: url || undefined,
      blobKey: blobKey || undefined,
    });
  }
  return normalized.length > 0 ? normalized : undefined;
}

export async function replyToScoutMessage(input: {
  requestId?: string;
  completion?: ScoutCompletionReply;
  senderId: string;
  body: string;
  conversationId: string;
  replyToMessageId: string;
  shouldSpeak?: boolean;
  attachments?: OutgoingAttachmentInput[];
  clientMessageId?: string | null;
  createdAtMs?: number;
  currentDirectory?: string;
  source?: string;
}): Promise<ScoutReplyPostResult> {
  if (input.completion && !input.requestId?.trim()) {
    throw new Error("Explicit completion replies require a stable requestId; reuse it when retrying.");
  }
  const broker = await loadScoutBrokerContext();
  if (!broker) {
    if (input.completion) throw new Error("Explicit completion reply was not sent: broker context is unavailable; retry with the same requestId.");
    return { usedBroker: false, notifiedActorIds: [] };
  }

  if (input.completion) {
    assertNodeRecordSupportsCapability({
      baseUrl: resolveScoutBrokerUrl(),
      node: broker.node,
      capability: SCOUT_COMPLETION_CAPABILITY,
      actionLabel: "replying",
      missingMessage: "Broker does not support explicit-completion/1; upgrade the broker before replying.",
    });
  }

  const conversationId = input.conversationId.trim();
  const replyToMessageId = input.replyToMessageId.trim();
  if (!conversationId || !replyToMessageId) {
    return {
      usedBroker: true,
      notifiedActorIds: [],
      routingError: "missing_reply_context",
    };
  }

  const conversation = broker.snapshot.conversations[conversationId];
  if (!conversation) {
    return {
      usedBroker: true,
      conversationId,
      replyToMessageId,
      notifiedActorIds: [],
      routingError: "unknown_conversation",
    };
  }

  const replyTarget = broker.snapshot.messages[replyToMessageId];
  if (!replyTarget) {
    return {
      usedBroker: true,
      conversationId,
      replyToMessageId,
      notifiedActorIds: [],
      routingError: "unknown_reply_target",
    };
  }
  if (replyTarget.conversationId !== conversationId) {
    return {
      usedBroker: true,
      conversationId,
      replyToMessageId,
      notifiedActorIds: [],
      routingError: "reply_target_conversation_mismatch",
    };
  }

  const currentDirectory = input.currentDirectory ?? process.cwd();
  const source = input.source?.trim() || "scout-mcp";
  const senderId = await resolveConversationActorId(
    broker.baseUrl,
    broker.snapshot,
    broker.node.id,
    input.senderId,
    currentDirectory,
  );
  const createdAtMs = input.createdAtMs ?? Date.now();
  const messageId = input.requestId
    ? `msg.request.${createHash("sha256").update(JSON.stringify([senderId, input.requestId])).digest("hex")}`
    : `m-${createdAtMs.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const notifiedActorIds = replyTarget.actorId !== senderId ? [replyTarget.actorId] : [];
  const speechText = input.shouldSpeak ? input.body.trim() : "";
  const returnAddress = buildScoutReturnAddress(broker.snapshot, senderId, {
    conversationId,
    replyToMessageId: messageId,
  });

  const accepted = await brokerPostJson<{ message?: MessageRecord }>(
    broker.baseUrl, input.completion ? "/v1/messages/reply" : scoutBrokerPaths.v1.messages, {
    ...(input.requestId ? { requestId: input.requestId } : {}),
    id: messageId,
    conversationId,
    replyToMessageId,
    actorId: senderId,
    originNodeId: broker.node.id,
    class: conversation.kind === "system" ? "system" : "agent",
    body: input.body,
    speech: speechText ? { text: speechText } : undefined,
    attachments: normalizeOutgoingAttachments(input.attachments, input.requestId ? messageId : undefined),
    audience: notifiedActorIds.length > 0
      ? { notify: notifiedActorIds, reason: "thread_reply" }
      : undefined,
    visibility: conversation.visibility,
    policy: "durable",
    createdAt: createdAtMs,
    metadata: {
      source,
      ...(input.completion ? { completionReply: input.completion } : {}),
      relayChannel: relayChannelMetadata(conversation),
      relayMessageId: messageId,
      ...clientMessageMetadata(input.clientMessageId),
      returnAddress,
    },
  } satisfies MessageRecord);

  if (input.completion && accepted?.message?.id !== messageId) {
    throw new Error("Broker did not return the canonical explicit reply receipt; retry with the same requestId.");
  }
  return {
    usedBroker: true,
    conversationId,
    messageId,
    replyToMessageId,
    notifiedActorIds,
  };
}

export async function sendScoutMessageToAgentIds(input: {
  senderId: string;
  body: string;
  targetAgentIds: string[];
  channel?: string;
  shouldSpeak?: boolean;
  createdAtMs?: number;
  currentDirectory?: string;
  source?: string;
}): Promise<ScoutStructuredMessagePostResult> {
  const broker = await loadScoutBrokerContext();
  if (!broker) {
    return {
      usedBroker: false,
      invokedTargetIds: [],
      unresolvedTargetIds: [],
    };
  }

  const currentDirectory = input.currentDirectory ?? process.cwd();
  const createdAtMs = input.createdAtMs ?? Date.now();
  const source = input.source?.trim() || "scout-mcp";
  const senderId = await resolveConversationActorId(
    broker.baseUrl,
    broker.snapshot,
    broker.node.id,
    input.senderId,
    currentDirectory,
  );
  const requestedTargetIds = [
    ...new Set(
      input.targetAgentIds
        .map((targetId) => targetId.trim())
        .filter(Boolean)
        .filter((targetId) => targetId !== senderId),
    ),
  ];

  const availableTargets = (
    await Promise.all(
      requestedTargetIds.map(async (targetId) =>
        (await ensureTargetRelayAgentRegistered(
          broker.baseUrl,
          broker.snapshot,
          broker.node.id,
          targetId,
          currentDirectory,
        ))
          ? targetId
          : null,
      ),
    )
  ).filter((targetId): targetId is string =>
    Boolean(targetId && broker.snapshot.agents[targetId]),
  );

  const unresolvedTargetIds = requestedTargetIds.filter(
    (targetId) => !availableTargets.includes(targetId),
  );
  if (unresolvedTargetIds.length > 0) {
    return {
      usedBroker: true,
      invokedTargetIds: [],
      unresolvedTargetIds,
    };
  }

  if (availableTargets.length === 1 && !input.channel) {
    const targetAgentId = availableTargets[0]!;
    const delivery = await brokerPostDeliver(broker.baseUrl, {
      caller: {
        actorId: senderId,
        nodeId: broker.node.id,
        currentDirectory,
        metadata: { source },
      },
      target: {
        kind: "agent_id",
        agentId: targetAgentId,
      },
      body: input.body,
      intent: "tell",
      speechText: input.shouldSpeak ? input.body.trim() : undefined,
      createdAt: createdAtMs,
      messageMetadata: {
        source,
      },
      invocationMetadata: {
        source,
      },
    });
    if (delivery.kind !== "delivery") {
      return {
        usedBroker: true,
        invokedTargetIds: [],
        unresolvedTargetIds: [targetAgentId],
        targetDiagnostic: scoutTargetDiagnosticFromDeliveryFailure(delivery),
      };
    }
    return {
      usedBroker: true,
      conversationId: delivery.conversation.id,
      messageId: delivery.message.id,
      flight: delivery.flight,
      invokedTargetIds: delivery.targetAgentId ? [delivery.targetAgentId] : [targetAgentId],
      unresolvedTargetIds: [],
      routeKind: delivery.routeKind,
    };
  }

  if (availableTargets.length === 0 && !input.channel) {
    return {
      usedBroker: true,
      invokedTargetIds: [],
      unresolvedTargetIds: [],
      routingError: "missing_destination",
    };
  }
  if (availableTargets.length > 1 && !input.channel) {
    return {
      usedBroker: true,
      invokedTargetIds: [],
      unresolvedTargetIds: [],
      routingError: "multi_target_requires_explicit_channel",
    };
  }

  let conversation: ScoutBrokerConversationRecord;
  if (availableTargets.length === 1 && !input.channel) {
    const dm = await ensureBrokerDirectConversationBetween(
      broker.baseUrl,
      broker.snapshot,
      broker.node.id,
      senderId,
      availableTargets[0],
    );
    conversation = dm.conversation;
  } else {
    conversation = await ensureBrokerConversation(
      broker.baseUrl,
      broker.snapshot,
      broker.node.id,
      input.channel,
      senderId,
      availableTargets,
    );
  }

  const messageId = `m-${createdAtMs.toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const speechText = input.shouldSpeak ? input.body.trim() : "";
  const returnAddress = buildScoutReturnAddress(broker.snapshot, senderId, {
    conversationId: conversation.id,
    replyToMessageId: messageId,
  });

  await brokerPostJson(broker.baseUrl, scoutBrokerPaths.v1.messages, {
    id: messageId,
    conversationId: conversation.id,
    actorId: senderId,
    originNodeId: broker.node.id,
    class: conversation.kind === "system" ? "system" : "agent",
    body: input.body,
    mentions: availableTargets.map((targetId) => ({
      actorId: targetId,
      label: formatBrokerTargetLabel(broker.snapshot, targetId),
    })),
    speech: speechText ? { text: speechText } : undefined,
    audience:
      availableTargets.length > 0
        ? {
            notify: availableTargets,
            reason: relayAudienceReason(conversation),
          }
        : undefined,
    visibility: conversation.visibility,
    policy: "durable",
    createdAt: createdAtMs,
    metadata: {
      source,
      relayChannel: relayChannelMetadata(conversation, input.channel),
      relayTargetIds: availableTargets,
      relayMessageId: messageId,
      returnAddress,
    },
  });

  return {
    usedBroker: true,
    conversationId: conversation.id,
    messageId,
    invokedTargetIds: availableTargets,
    unresolvedTargetIds,
    routeKind: relayRouteKind(conversation),
  };
}

export async function openScoutDirectSession(input: {
  agentId: string;
  currentDirectory?: string;
  operatorName?: string;
}): Promise<ScoutDirectSessionResult> {
  const session = await openScoutPeerSession({
    sourceId: OPERATOR_ID,
    targetId: input.agentId,
    currentDirectory: input.currentDirectory,
    sourceName: input.operatorName,
  });
  return {
    agent: session.agent,
    conversation: session.conversation,
    existed: session.existed,
  };
}

export async function openScoutPeerSession(input: {
  sourceId: string;
  targetId: string;
  currentDirectory?: string;
  sourceName?: string;
  targetName?: string;
}): Promise<ScoutPeerSessionResult> {
  const broker = await requireScoutBrokerContext();
  const currentDirectory = input.currentDirectory ?? process.cwd();
  const sourceId = await resolveConversationActorId(
    broker.baseUrl,
    broker.snapshot,
    broker.node.id,
    input.sourceId,
    currentDirectory,
    input.sourceName,
  );
  const targetId = await resolveConversationActorId(
    broker.baseUrl,
    broker.snapshot,
    broker.node.id,
    input.targetId,
    currentDirectory,
    input.targetName,
  );

  if (broker.snapshot.agents[targetId]) {
    const targetReady = await ensureTargetRelayAgentRegistered(
      broker.baseUrl,
      broker.snapshot,
      broker.node.id,
      targetId,
      currentDirectory,
    );
    if (!targetReady) {
      throw new Error(`Agent ${input.targetId} is not available.`);
    }
  }

  const session = await ensureBrokerDirectConversationBetween(
    broker.baseUrl,
    broker.snapshot,
    broker.node.id,
    sourceId,
    targetId,
  );

  return {
    ...session,
    sourceId,
    targetId,
  };
}

export async function attachScoutManagedLocalSession(input: {
  externalSessionId: string;
  transport: ScoutManagedLocalSessionTransport;
  currentDirectory: string;
  projectRoot?: string;
  agentId?: string;
  alias?: string;
  displayName?: string;
  liveTerminal?: LiveTerminalSession;
}): Promise<ScoutManagedLocalSessionAttachment> {
  const baseUrl = resolveScoutBrokerUrl();
  try {
    return await brokerPostJson<ScoutManagedLocalSessionAttachment>(
      baseUrl,
      scoutBrokerPaths.v1.localSessionsAttach,
      {
        ...(input.liveTerminal ? { liveTerminal: input.liveTerminal } : {}),
        externalSessionId: input.externalSessionId,
        transport: input.transport,
        cwd: input.currentDirectory,
        ...(input.projectRoot ? { projectRoot: input.projectRoot } : {}),
        ...(input.agentId ? { agentId: input.agentId } : {}),
        ...(input.alias ? { alias: input.alias } : {}),
        ...(input.displayName ? { displayName: input.displayName } : {}),
      },
    );
  } catch (error) {
    if (error instanceof ScoutBrokerHttpError) throw error;
    throw new Error(formatScoutBrokerUnreachableMessage(baseUrl));
  }
}

export async function sendScoutDirectMessage(input: {
  agentId: string;
  body: string;
  attachments?: OutgoingAttachmentInput[];
  currentDirectory?: string;
  clientMessageId?: string | null;
  replyToMessageId?: string | null;
  referenceMessageIds?: string[];
  executionHarness?: AgentHarness;
  source?: string;
  deviceId?: string;
}): Promise<ScoutDirectMessageResult> {
  const { baseUrl, node } = await requireScoutBrokerNode();
  const createdAt = Date.now();
  const source = input.source?.trim() || "scout-mobile";
  const attachments = normalizeOutgoingAttachments(input.attachments);
  // The bridge accepts attachment-only posts, while `/v1/deliver` requires a
  // non-empty consult body. Preserve the attachment and supply the invocation
  // task instead of surfacing a raw invalid_request after upload.
  const body = input.body.trim() || (attachments?.length ? "Review the attached message." : "");
  const delivery = await brokerPostDeliver(baseUrl, {
    id: deliveryRequestId(input.clientMessageId, createdAt),
    caller: {
      actorId: OPERATOR_ID,
      nodeId: node.id,
      currentDirectory: input.currentDirectory,
      metadata: { source },
    },
    target: {
      kind: "agent_id",
      agentId: input.agentId,
    },
    targetAgentId: input.agentId,
    body,
    attachments,
    intent: "consult",
    replyToMessageId: input.replyToMessageId ?? undefined,
    execution: {
      ...(input.executionHarness ? { harness: input.executionHarness } : {}),
      session: "new",
    },
    ensureAwake: true,
    createdAt,
    messageMetadata: {
      source,
      destinationKind: "direct",
      destinationId: input.agentId,
      referenceMessageIds: input.referenceMessageIds ?? [],
      ...clientMessageMetadata(input.clientMessageId),
      ...(input.deviceId ? { deviceId: input.deviceId } : {}),
    },
    invocationMetadata: {
      source,
      destinationKind: "direct",
      destinationId: input.agentId,
      ...(input.deviceId ? { deviceId: input.deviceId } : {}),
    },
  });
  if (delivery.kind !== "delivery") {
    throw new ScoutDirectDeliveryUnavailableError(delivery);
  }

  return {
    conversationId: delivery.conversation.id,
    messageId: delivery.message.id,
    flight: delivery.flight,
  };
}

export async function askScoutAgentById(input: {
  senderId: string;
  targetAgentId: string;
  body: string;
  workItem?: ScoutWorkItemInput;
  channel?: string;
  shouldSpeak?: boolean;
  createdAtMs?: number;
  executionHarness?: AgentHarness;
  executionModel?: string;
  executionReasoningEffort?: string;
  executionPlacement?: import("@openscout/protocol").SessionPlacement;
  executionMode?: import("@openscout/protocol").ExecutionMode;
  executionWorkload?: string;
  executionSandbox?: import("@openscout/protocol").SandboxRequest;
  executionSource?: ScoutDeliverRequest["executionSource"];
  crewRole?: string;
  executionSession?: "new" | "existing" | "any";
  workspace?: ScoutAskWorkspace;
  senderContext?: ScoutAskSenderContext;
  labels?: string[];
  requesterSessionId?: string;
  replyToSessionId?: string;
  replyToSessionHarness?: AgentHarness;
  traceparent?: string;
  replyMode?: ScoutAskReplyMode;
  currentDirectory?: string;
  source?: string;
}): Promise<ScoutAskByIdResult> {
  const result = await deliverScoutAsk({
    senderId: input.senderId,
    target: {
      kind: "agent_id",
      agentId: input.targetAgentId.trim(),
    },
    targetLabel: input.targetAgentId.trim(),
    body: input.body,
    workItem: input.workItem,
    channel: input.channel,
    shouldSpeak: input.shouldSpeak,
    createdAtMs: input.createdAtMs,
    executionHarness: input.executionHarness,
    executionModel: input.executionModel,
    executionReasoningEffort: input.executionReasoningEffort,
    executionPlacement: input.executionPlacement,
    executionMode: input.executionMode,
    executionWorkload: input.executionWorkload,
    executionSandbox: input.executionSandbox,
    executionSource: input.executionSource,
    executionSession: input.executionSession,
    workspace: input.workspace,
    senderContext: input.senderContext,
    labels: input.labels,
    requesterSessionId: input.requesterSessionId,
    replyToSessionId: input.replyToSessionId,
    replyToSessionHarness: input.replyToSessionHarness,
    traceparent: input.traceparent,
    replyMode: input.replyMode,
    currentDirectory: input.currentDirectory,
    source: input.source ?? "scout-mcp",
  });
  return {
    usedBroker: result.usedBroker,
    flight: result.flight,
    conversationId: result.conversationId,
    messageId: result.messageId,
    workItem: result.workItem,
    unresolvedTargetId: result.unresolvedTarget,
    targetDiagnostic: result.targetDiagnostic,
  };
}

export async function askScoutSessionById(input: {
  senderId: string;
  targetSessionId: string;
  body: string;
  workItem?: ScoutWorkItemInput;
  channel?: string;
  shouldSpeak?: boolean;
  createdAtMs?: number;
  executionHarness?: AgentHarness;
  workspace?: ScoutAskWorkspace;
  senderContext?: ScoutAskSenderContext;
  labels?: string[];
  requesterSessionId?: string;
  replyToSessionId?: string;
  replyToSessionHarness?: AgentHarness;
  traceparent?: string;
  replyMode?: ScoutAskReplyMode;
  currentDirectory?: string;
  source?: string;
}): Promise<ScoutAskByIdResult> {
  const targetSessionId = input.targetSessionId.trim();
  const result = await deliverScoutAsk({
    senderId: input.senderId,
    target: {
      kind: "session_id",
      sessionId: targetSessionId,
    },
    targetLabel: `session:${targetSessionId}`,
    targetSessionId,
    body: input.body,
    workItem: input.workItem,
    channel: input.channel,
    shouldSpeak: input.shouldSpeak,
    createdAtMs: input.createdAtMs,
    executionHarness: input.executionHarness,
    executionSession: "existing",
    workspace: input.workspace,
    senderContext: input.senderContext,
    labels: input.labels,
    requesterSessionId: input.requesterSessionId,
    replyToSessionId: input.replyToSessionId,
    replyToSessionHarness: input.replyToSessionHarness,
    traceparent: input.traceparent,
    replyMode: input.replyMode,
    currentDirectory: input.currentDirectory,
    source: input.source ?? "scout-mcp",
  });
  return {
    usedBroker: result.usedBroker,
    flight: result.flight,
    conversationId: result.conversationId,
    messageId: result.messageId,
    workItem: result.workItem,
    unresolvedTargetId: result.unresolvedTarget,
    targetDiagnostic: result.targetDiagnostic,
  };
}

function renderedScoutAskTarget(target: ScoutRouteTarget): string {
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

function directAgentIdForAskTarget(target: ScoutRouteTarget): string | undefined {
  return target.kind === "agent_id" ? target.agentId.trim() : undefined;
}

function directSessionIdForAskTarget(target: ScoutRouteTarget): string | undefined {
  return target.kind === "session_id" ? target.sessionId.trim() : undefined;
}

function defaultAskExecutionSession(
  target: ScoutRouteTarget,
): "new" | "existing" {
  return target.kind === "binding_ref" || target.kind === "session_id" || target.kind === "target_handle"
    ? "existing"
    : "new";
}

export async function deliverScoutAsk(input: {
  task?: import("@openscout/protocol").ScoutTaskAsk;
  image?: AttachmentUpload;
  decisionImages?: AttachmentUpload[];
  attachments?: OutgoingAttachmentInput[];
  requestId?: string;
  completion?: ScoutCompletionRequest;
  relation?: ScoutCompletionRelation;
  senderId: string;
  senderResolution?: "exact" | "legacy";
  target: ScoutRouteTarget;
  targetLabel?: string;
  body: string;
  workItem?: ScoutWorkItemInput;
  channel?: string;
  shouldSpeak?: boolean;
  createdAtMs?: number;
  executionHarness?: AgentHarness;
  executionModel?: string;
  executionReasoningEffort?: string;
  executionPlacement?: import("@openscout/protocol").SessionPlacement;
  executionMode?: import("@openscout/protocol").ExecutionMode;
  executionWorkload?: string;
  executionSandbox?: import("@openscout/protocol").SandboxRequest;
  executionSource?: ScoutDeliverRequest["executionSource"];
  crewRole?: string;
  executionSession?: "new" | "existing" | "any";
  workspace?: ScoutAskWorkspace;
  senderContext?: ScoutAskSenderContext;
  labels?: string[];
  projectAgent?: ScoutProjectAgentSpec;
  targetSessionId?: string;
  requesterSessionId?: string;
  replyToSessionId?: string;
  replyToSessionHarness?: AgentHarness;
  traceparent?: string;
  replyMode?: ScoutAskReplyMode;
  currentDirectory?: string;
  source?: string;
}): Promise<ScoutAskResult> {
  const renderedTarget = input.targetLabel?.trim() || renderedScoutAskTarget(input.target);
  const brokerBaseUrl = resolveScoutBrokerUrl();
  if (input.task) {
    await assertBrokerNodeCapability<ScoutBrokerNodeRecord>({
      baseUrl: brokerBaseUrl,
      readNode: () => brokerReadJson<ScoutBrokerNodeRecord>(brokerBaseUrl, scoutBrokerPaths.v1.node),
      capability: SCOUT_TASKS_CAPABILITY,
      actionLabel: "asking",
    });
  }
  if (input.completion || input.relation) {
    if ((!directAgentIdForAskTarget(input.target) && !directSessionIdForAskTarget(input.target) && !input.targetSessionId)
      || input.projectAgent || input.executionHarness || input.executionModel || input.executionReasoningEffort
      || input.executionPlacement || input.executionMode || input.executionWorkload || input.executionSandbox || input.executionSession === "new" || input.workspace === "new_worktree") {
      throw new Error("Explicit completion requires an exact local agent or session without launch options.");
    }
    if (!input.requestId?.trim()) throw new Error("Explicit completion asks require a stable requestId.");
    await assertBrokerNodeCapability<ScoutBrokerNodeRecord>({
      baseUrl: brokerBaseUrl,
      readNode: () => brokerReadJson<ScoutBrokerNodeRecord>(brokerBaseUrl, scoutBrokerPaths.v1.node),
      capability: SCOUT_COMPLETION_CAPABILITY,
      actionLabel: "asking",
      missingMessage: "Broker does not support explicit-completion/1; upgrade the broker before asking.",
    });
  }
  let brokerNodeId: string | undefined;
  let senderId = input.senderId.trim() || OPERATOR_ID;
  const currentDirectory = input.currentDirectory ?? process.cwd();
  const createdAtMs = input.createdAtMs ?? Date.now();
  const source = input.source?.trim() || "scout-ask";
  // Normal asks carry an exact caller ID. The broker owns the default local
  // node and ensures missing actors without replacing existing metadata.
  // Explicit --as names retain the previous local registration resolution.
  if (input.senderResolution === "legacy") {
    const contextResult = await loadScoutBrokerContextResult(brokerBaseUrl, { scope: "identity" });
    if (!contextResult.ok) {
      return { usedBroker: false, unresolvedTarget: renderedTarget,
        preflightFailure: { reason: contextResult.reason, detail: contextResult.detail } };
    }
    brokerNodeId = contextResult.context.node.id;
    senderId = await resolveConversationActorId(brokerBaseUrl, contextResult.context.snapshot,
      brokerNodeId, senderId, currentDirectory);
  }

  const targetAgentId = directAgentIdForAskTarget(input.target);
  if (!renderedTarget) {
    return { usedBroker: true, unresolvedTarget: renderedTarget };
  }
  const labels = normalizeWorkItemLabels(input.labels);
  const targetSessionId =
    directSessionIdForAskTarget(input.target) ?? input.targetSessionId?.trim();
  // The receipt fingerprint includes this ID and its metadata copies. A retry
  // of one caller command must not acquire a new random work identity.
  const workRecordId = input.workItem
    ? input.requestId
      ? `work-request-${createHash("sha256").update(JSON.stringify([senderId, input.requestId])).digest("hex")}`
      : buildScoutEntityId("work", createdAtMs)
    : undefined;
  const deliveryWorkItem = input.workItem && workRecordId
    ? { id: workRecordId, ...input.workItem }
    : undefined;
  const askMetadata = buildScoutAskMetadata({
    source,
    workRecordId,
    senderContext: input.senderContext,
    workspace: input.workspace,
    labels,
  });
  const requesterSessionId = input.requesterSessionId?.trim();
  const replyToSessionId = input.replyToSessionId?.trim();
  const deliveryMetadata = {
    ...askMetadata,
    ...(targetSessionId ? { targetSessionId } : {}),
    ...(requesterSessionId ? { requesterSessionId } : {}),
    ...(replyToSessionId ? { replyToSessionId } : {}),
    ...(input.replyToSessionHarness ? { replyToSessionHarness: input.replyToSessionHarness } : {}),
    ...(input.replyMode ? { replyMode: input.replyMode } : {}),
    ...(input.crewRole ? { crewRole: input.crewRole } : {}),
  };
  const delivery = await brokerPostDeliver(brokerBaseUrl, {
    ...(input.requestId ? { requestId: input.requestId } : {}),
    caller: {
      actorId: senderId,
      ...(brokerNodeId ? { nodeId: brokerNodeId } : {}),
      currentDirectory,
      metadata: { source },
    },
    target: input.target,
    ...(targetAgentId ? { targetAgentId } : {}),
    ...(targetSessionId ? { targetSessionId } : {}),
    targetLabel: renderedTarget,
    ...(replyToSessionId ? { replyToSessionId } : {}),
    ...(input.traceparent ? { traceparent: input.traceparent } : {}),
    body: input.body.trim(),
    intent: input.task ? "task_ask" : input.completion || input.relation ? "explicit_consult" : "consult",
    ...(input.task ? { task: input.task } : {}),
    ...(input.image ? { image: input.image } : {}),
    ...(input.decisionImages?.length ? { decisionImages: input.decisionImages } : {}),
    ...(input.attachments?.length ? { attachments: normalizeOutgoingAttachments(input.attachments, input.requestId) } : {}),
    ...(input.completion ? { completion: input.completion } : {}),
    ...(input.relation ? { relation: input.relation } : {}),
    channel: input.channel,
    speechText: input.shouldSpeak
      ? input.target.kind === "agent_id"
        ? input.body.trim()
        : stripScoutAgentSelectorLabels(input.body.trim())
      : undefined,
    ...(deliveryWorkItem ? { collaborationRecordId: workRecordId, workItem: deliveryWorkItem } : {}),
    ...(!input.task?.fyi && !input.task?.ref ? { execution: {
      ...(input.executionHarness ? { harness: input.executionHarness } : {}),
      ...(input.executionModel?.trim() ? { model: input.executionModel.trim() } : {}),
      ...(input.executionReasoningEffort?.trim()
        ? { reasoningEffort: input.executionReasoningEffort.trim() }
        : {}),
      ...(input.executionPlacement ? { placement: input.executionPlacement } : {}),
      ...(input.executionMode ? { executionMode: input.executionMode } : {}),
      ...(input.executionWorkload ? { workload: input.executionWorkload } : {}),
      ...(input.executionSandbox ? { sandbox: input.executionSandbox } : {}),
      ...(targetSessionId ? { targetSessionId } : {}),
      session: input.executionSession ?? defaultAskExecutionSession(input.target),
    },
    } : {}),
    ...(input.executionSource ? { executionSource: input.executionSource } : {}),
    ...(input.projectAgent ? { projectAgent: input.projectAgent } : {}),
    ensureAwake: true,
    ...(labels ? { labels } : {}),
    messageMetadata: deliveryMetadata,
    invocationMetadata: deliveryMetadata,
  });
  if (delivery.kind !== "delivery") {
    return {
      usedBroker: true,
      unresolvedTarget: renderedTarget,
      targetDiagnostic: scoutTargetDiagnosticFromDeliveryFailure(delivery),
    };
  }
  const workItem = delivery.workItem
    ? createTrackedWorkItemSummary(delivery.workItem)
    : input.workItem && delivery.targetAgentId
    ? await createScoutTrackedWorkItem({
        baseUrl: brokerBaseUrl,
        senderId,
        targetAgentId: delivery.targetAgentId,
        conversationId: delivery.conversation.id,
        createdAtMs,
        source,
        workItem: input.workItem,
        recordId: workRecordId,
      })
    : undefined;

  return {
    usedBroker: true,
    accepted: true,
    deliveryMessage: delivery.message,
    flight: delivery.flight,
    conversationId: delivery.conversation.id,
    messageId: delivery.message.id,
    bindingRef: delivery.receipt?.bindingRef ?? delivery.bindingRef,
    sessionAlias: delivery.receipt?.sessionAlias ?? delivery.sessionAlias,
    executionResolution: delivery.receipt?.executionResolution,
    workItem,
    ...(delivery.workPageUnavailable ? { workPageUnavailable: true } : {}),
  };
}

export async function askScoutQuestion(input: {
  senderId: string;
  targetLabel: string;
  targetRef?: string;
  target?: ScoutRouteTarget;
  body: string;
  workItem?: ScoutWorkItemInput;
  channel?: string;
  shouldSpeak?: boolean;
  createdAtMs?: number;
  executionHarness?: AgentHarness;
  executionModel?: string;
  executionReasoningEffort?: string;
  executionSession?: "new" | "existing" | "any";
  workspace?: ScoutAskWorkspace;
  senderContext?: ScoutAskSenderContext;
  labels?: string[];
  projectAgent?: ScoutProjectAgentSpec;
  targetSessionId?: string;
  requesterSessionId?: string;
  replyToSessionId?: string;
  replyToSessionHarness?: AgentHarness;
  traceparent?: string;
  replyMode?: ScoutAskReplyMode;
  currentDirectory?: string;
  source?: string;
  aliasScope?: RouteAliasScope;
}): Promise<ScoutAskResult> {
  const fallbackTarget = routeTargetForTargetLabel(input.targetLabel, input.targetRef, input.aliasScope);
  const target = input.target ?? fallbackTarget.target;
  return deliverScoutAsk({
    senderId: input.senderId,
    target,
    targetLabel: input.targetLabel,
    body: input.body,
    workItem: input.workItem,
    channel: input.channel,
    shouldSpeak: input.shouldSpeak,
    createdAtMs: input.createdAtMs,
    executionHarness: input.executionHarness,
    executionModel: input.executionModel,
    executionReasoningEffort: input.executionReasoningEffort,
    executionSession: input.executionSession,
    workspace: input.workspace,
    senderContext: input.senderContext,
    labels: input.labels,
    projectAgent: input.projectAgent,
    targetSessionId: input.targetSessionId,
    requesterSessionId: input.requesterSessionId,
    replyToSessionId: input.replyToSessionId,
    replyToSessionHarness: input.replyToSessionHarness,
    traceparent: input.traceparent,
    replyMode: input.replyMode,
    currentDirectory: input.currentDirectory,
    source: input.source ?? "scout-cli",
  });
}

