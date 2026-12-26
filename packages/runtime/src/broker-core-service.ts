import { agentDirectory, registryValues, conversationDirectory } from "./registry.js";
import { BrokerAssistantClaims, protectAssistantService } from "./broker-assistant-claims.js";
import { readMessageRecord } from "./broker-message-records.js";
import { messageRecordCount, withMessageCapture, materializeMessageRecords } from "./broker-message-records.js";
import { withRosterTags } from "./agent-roster-service.js";
import { evaluateScoutCapabilityAvailability } from "@openscout/protocol";
import type {
  AgentBrokerFeed,
  AgentBrokerFeedCounts,
  AgentBrokerFeedEndpointStatus,
  AgentBrokerFeedItem,
  AgentBrokerFeedSeverity,
  AgentDefinition,
  CollaborationRecord,
  ConversationDefinition,
  ControlCommand,
  DeliveryAttempt,
  DeliveryIntent,
  FlightRecord,
  InvocationRequest,
  MessageReactionRecord,
  MessageRecord,
  NodeDefinition,
  ScoutCapabilityAvailabilityDecision,
  ScoutCapabilityMatrixSnapshot,
  ScoutDeliverRequest,
  ScoutDeliverResponse,
  ScoutDispatchRecord,
  ThreadEventEnvelope,
  ThreadSnapshot,
  ThreadWatchCloseRequest,
  ThreadWatchOpenRequest,
  ThreadWatchOpenResponse,
  ThreadWatchRenewRequest,
  ThreadWatchRenewResponse,
} from "@openscout/protocol";

import {
  assertValidCollaborationEventCursor,
  assertValidCollaborationRecordCursor,
  type ActiveScoutBrokerService,
  ScoutBrokerActivityQuery,
  ScoutBrokerBuildIdentity,
  ScoutBrokerCapabilitiesQuery,
  ScoutBrokerCapabilityAvailabilityQuery,
  ScoutBrokerChildServiceSnapshots,
  ScoutBrokerCollaborationEventQuery,
  ScoutBrokerCollaborationRecordQuery,
  ScoutBrokerAgentFeedQuery,
  ScoutBrokerMessageQuery,
  ScoutBrokerProjectionStatus,
  ScoutBrokerStartupStatus,
  ScoutBrokerStorageStatus,
} from "./broker-api.js";
import { summarizeAgentDirectory } from "./agent-directory.js";
import { loadOpenScoutRuntimeBuildIdentity } from "./build-info.js";
import { readInvocationLifecycle as readInvocationLifecycleModel } from "./invocation-lifecycle-read-model.js";
import { listBrokerMessagesAsync } from "./broker-core-message-read-model.js";
import type { BrokerRouteTargetInput } from "./scout-dispatcher.js";
import {
  createRuntimeRegistrySnapshot,
  queryRuntimeIdentitySnapshot,
  queryRuntimeRegistrySnapshot,
  queryRuntimeRegistrySnapshotAsync,
  queryRuntimeNotificationRouting,
  routingRegistryVersion,
  type RuntimeRegistrySnapshot,
} from "./registry.js";
import type { ActivityItem } from "./sqlite-store.js";
import type { BrokerRuntimeCatalogSnapshot } from "./broker-runtime-catalog-service.js";

type BrokerCoreRuntime = {
  snapshot: () => RuntimeRegistrySnapshot;
  peek: () => Readonly<RuntimeRegistrySnapshot>;
};

type BrokerCoreProjection = {
  listActivityItems: (options?: {
    limit?: number;
    agentId?: string;
    actorId?: string;
    conversationId?: string;
  }) => Promise<ActivityItem[]>;
};

export type BrokerCoreDurableCounts = {
  conversations: number;
  messages: number;
  flights: number;
  collaborationRecords: number;
};

type BrokerCoreJournal = {
  listCollaborationRecords: (options?: {
    conversationId?: string;
    includeThreads?: boolean;
    orderByCreatedAt?: boolean;
    afterCreatedAt?: number;
    orderByUpdatedAt?: boolean;
    afterUpdatedAt?: number;
    afterId?: string;
    updatedAfter?: number;
    limit?: number;
    kind?: CollaborationRecord["kind"];
    state?: string;
    ownerId?: string;
    nextMoveOwnerId?: string;
  }) => unknown;
  listCollaborationEvents: (options?: {
    limit?: number;
    recordId?: string;
    orderByCreatedAt?: boolean;
    afterCreatedAt?: number;
    afterId?: string;
    beforeCreatedAt?: number;
    beforeId?: string;
  }) => unknown;
  listDeliveries: (options?: {
    transport?: DeliveryIntent["transport"];
    status?: DeliveryIntent["status"];
    limit?: number;
  }) => DeliveryIntent[];
  listDeliveryAttempts: (deliveryId: string) => DeliveryAttempt[];
  listScoutDispatches: (options?: {
    limit?: number;
    askedLabel?: string;
  }) => ScoutDispatchRecord[];
  readDurableCounts?: () => BrokerCoreDurableCounts;
};

type BrokerCoreThreadEvents = {
  replay: (input: {
    conversationId: string;
    afterSeq: number;
    limit: number;
  }) => Promise<ThreadEventEnvelope[]>;
  snapshot: (conversationId: string) => Promise<ThreadSnapshot>;
  openWatch: (
    request: ThreadWatchOpenRequest,
  ) => Promise<ThreadWatchOpenResponse>;
  renewWatch: (
    request: ThreadWatchRenewRequest,
  ) => Promise<ThreadWatchRenewResponse>;
  closeWatch: (request: ThreadWatchCloseRequest) => Promise<void>;
};

export type BrokerCoreServiceDeps = {
  baseUrl: string;
  nodeId: string;
  meshId: string;
  localNode: NodeDefinition;
  runtime: BrokerCoreRuntime;
  projection: BrokerCoreProjection;
  journal: BrokerCoreJournal;
  threadEvents: BrokerCoreThreadEvents;
  isReconciledStaleFlightActivityItem: (item: ActivityItem) => boolean;
  build?: ScoutBrokerBuildIdentity;
  readChildServices?: () => ScoutBrokerChildServiceSnapshots;
  readProjectionStatus?: () => ScoutBrokerProjectionStatus;
  readStartupStatus?: () => ScoutBrokerStartupStatus;
  readStorageStatus?: () => ScoutBrokerStorageStatus;
  readMemoryStatus?: () => unknown;
  /** Health-probe counts; may return undefined until a cached read lands. */
  readDurableCounts?: () => BrokerCoreDurableCounts | undefined;
  readCursorsFor?: (ids: string[]) => RuntimeRegistrySnapshot["readCursors"];
  getRegistryCounts?: () => { actors: number; agents: number; conversations: number };
  budget?: ActiveScoutBrokerService["budget"];
  readHome?: () => Promise<unknown>;
  readMeshNodeState?: (query?: import("./mesh-node-state.js").MeshNodeStateQuery) => Promise<unknown> | unknown;
  /**
   * One conversation by id from the runtime registry or the durable store.
   * The registry is rebuilt from the journal and misses older conversations.
   * Without it, lookups read the registry only.
   */
  readConversation?: (id: string) => Promise<ConversationDefinition | undefined>;
  readMessage?: (id: string) => Promise<MessageRecord | undefined> | MessageRecord | undefined;
  readMessages?: (query?: ScoutBrokerMessageQuery) => Promise<MessageRecord[]> | MessageRecord[];
  readCapabilities?: (
    query?: ScoutBrokerCapabilitiesQuery,
  ) => Promise<ScoutCapabilityMatrixSnapshot>;
  readRuntimeCatalog?: (
    query?: ScoutBrokerCapabilitiesQuery,
  ) => Promise<BrokerRuntimeCatalogSnapshot>;
  readCapabilityAvailability?: (
    query: ScoutBrokerCapabilityAvailabilityQuery,
  ) => Promise<ScoutCapabilityAvailabilityDecision>;
  executeCommand: (command: ControlCommand) => Promise<unknown>;
  postConversationMessage?: (message: MessageRecord) => Promise<unknown>;
  upsertMessageReaction?: (input: {
    channelId: string;
    messageId: string;
    actorId: string;
    emoji: string;
    createdAt: number;
  }) => Promise<{ replayed: boolean }>;
  removeMessageReaction?: (input: {
    channelId: string;
    messageId: string;
    actorId: string;
    emoji: string;
  }) => Promise<{ replayed: boolean }>;
  listMessageReactions?: (channelId: string) => Promise<MessageReactionRecord[]>;
  deliver?: (
    request: ScoutDeliverRequest,
    options?: { signal?: AbortSignal },
  ) => Promise<ScoutDeliverResponse>;
  invokeAgent?: (
    request: InvocationRequest & BrokerRouteTargetInput,
  ) => Promise<unknown>;
};

function normalizeLimit(limit?: number): number {
  return typeof limit === "number" && Number.isFinite(limit) && limit > 0
    ? Math.min(limit, 500)
    : 100;
}

async function listBrokerActivity(
  projection: BrokerCoreProjection,
  isReconciledStaleFlightActivityItem: (item: ActivityItem) => boolean,
  input: ScoutBrokerActivityQuery,
) {
  const items = await projection.listActivityItems({
    limit: normalizeLimit(input.limit),
    agentId: input.agentId,
    actorId: input.actorId,
    conversationId: input.conversationId,
  });
  return items.filter((item) => !isReconciledStaleFlightActivityItem(item));
}

function listBrokerCollaborationRecords(
  journal: BrokerCoreJournal,
  input: ScoutBrokerCollaborationRecordQuery,
) {
  assertValidCollaborationRecordCursor(input);
  return journal.listCollaborationRecords({
    conversationId: input.conversationId,
    includeThreads: input.includeThreads,
    orderByCreatedAt: input.orderByCreatedAt,
    afterCreatedAt: input.afterCreatedAt,
    orderByUpdatedAt: input.orderByUpdatedAt,
    afterUpdatedAt: input.afterUpdatedAt,
    afterId: input.afterId,
    updatedAfter: input.updatedAfter,
    limit: normalizeLimit(input.limit),
    kind: input.kind as CollaborationRecord["kind"] | undefined,
    state: input.state,
    ownerId: input.ownerId,
    nextMoveOwnerId: input.nextMoveOwnerId,
  });
}

function listBrokerCollaborationEvents(
  journal: BrokerCoreJournal,
  input: ScoutBrokerCollaborationEventQuery,
) {
  assertValidCollaborationEventCursor(input);
  return journal.listCollaborationEvents({
    limit: normalizeLimit(input.limit),
    recordId: input.recordId,
    orderByCreatedAt: input.orderByCreatedAt,
    afterCreatedAt: input.afterCreatedAt,
    afterId: input.afterId,
    beforeCreatedAt: input.beforeCreatedAt,
    beforeId: input.beforeId,
  });
}

function normalizeSince(since?: number | null): number | null {
  return typeof since === "number" && Number.isFinite(since) && since > 0
    ? since
    : null;
}

function compactText(value: string | null | undefined, fallback: string): string {
  const text = value?.replace(/\s+/g, " ").trim();
  if (!text) {
    return fallback;
  }
  return text.length > 240 ? `${text.slice(0, 237)}...` : text;
}

function metadataString(
  metadata: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function metadataNumber(
  metadata: Record<string, unknown> | undefined,
  key: string,
): number | undefined {
  const value = metadata?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function metadataBoolean(
  metadata: Record<string, unknown> | undefined,
  key: string,
): boolean {
  return metadata?.[key] === true;
}

function metadataRecord(
  metadata: Record<string, unknown> | undefined,
  key: string,
): Record<string, unknown> | undefined {
  const value = metadata?.[key];
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

type BrokerAgentCounts = {
  agents: number;
  agentRecords: number;
  rawAgentRecords: number;
  configuredAgents: number;
  scoutManagedAgents: number;
  currentAgentRegistrations: number;
  localAgentRegistrations: number;
  remoteAgentRegistrations: number;
  staleAgentRegistrations: number;
  retiredAgentRegistrations: number;
  oneTimeAgentCards: number;
  persistentAgentCards: number;
};

function agentCardLifecycleKind(agent: Pick<AgentDefinition, "metadata">): "persistent" | "one_time" | null {
  const lifecycle = metadataRecord(agent.metadata, "cardLifecycle");
  const kind = metadataString(lifecycle, "kind");
  return kind === "persistent" || kind === "one_time" ? kind : null;
}

function currentLocalAgentRecords(
  agents: Readonly<Record<string, AgentDefinition>>,
  localNodeId: string,
): Record<string, AgentDefinition> {
  const ids = Object.values(agentDirectory(agents)).filter(agent => (
    (agent.homeNodeId === localNodeId || agent.authorityNodeId === localNodeId)
    && !metadataBoolean(agent.metadata, "staleLocalRegistration")
    && !metadataBoolean(agent.metadata, "retiredFromFleet")
  )).map(agent => agent.id);
  return Object.fromEntries(Array.from(registryValues(agents, ids), a => [a.id, a]));
}

// Peer discovery polls `/v1/mesh/snapshot` for this view. The filter walks every
// registration (about 9,400, most of them stale or remote), so it runs once per
// registry version, and the frozen result is shared by every read of that version.
const localAgentRecordsByVersion = new WeakMap<object, { nodeId: string; agents: Readonly<Record<string, AgentDefinition>> }>();

export function readLocalAgentRecords(
  snapshot: Readonly<RuntimeRegistrySnapshot>,
  localNodeId: string,
): Readonly<Record<string, AgentDefinition>> {
  const version = routingRegistryVersion(snapshot as RuntimeRegistrySnapshot);
  if (!version) return currentLocalAgentRecords(snapshot.agents, localNodeId);
  const cached = localAgentRecordsByVersion.get(version);
  if (cached && cached.nodeId === localNodeId) return cached.agents;
  const agents = Object.freeze(currentLocalAgentRecords(snapshot.agents, localNodeId));
  localAgentRecordsByVersion.set(version, { nodeId: localNodeId, agents });
  return agents;
}

// The mesh snapshot body is a pure function of the local-agent view: the
// `agents` scope carries no other collection, and the route strips roster tags.
// Keyed on the frozen view, which `readLocalAgentRecords` replaces at every
// registry version, every peer poll of one version reuses one encoded body
// instead of running JSON.stringify over the whole view.
const meshSnapshotBodyByAgents = new WeakMap<object, Buffer>();

export function encodeMeshSnapshotBody(agents: Readonly<Record<string, AgentDefinition>>): Buffer {
  const cached = meshSnapshotBodyByAgents.get(agents);
  if (cached) return cached;
  const snapshot = createRuntimeRegistrySnapshot({ agents: agents as Record<string, AgentDefinition> });
  const body = Buffer.from(JSON.stringify(withRosterTags(snapshot, new Map())));
  // An unversioned snapshot yields a fresh, unfrozen view per read: no reuse.
  if (Object.isFrozen(agents)) meshSnapshotBodyByAgents.set(agents, body);
  return body;
}

// The broker replaces a snapshot's routing version at every agent or endpoint
// mutation, so a health probe reuses the last scan until the registry changes.
const agentCountsByVersion = new WeakMap<object, { nodeId: string; counts: BrokerAgentCounts }>();

function summarizeBrokerAgentCounts(
  snapshot: RuntimeRegistrySnapshot,
  localNodeId: string,
): BrokerAgentCounts {
  const version = routingRegistryVersion(snapshot);
  if (!version) return scanBrokerAgentCounts(snapshot, localNodeId);
  const cached = agentCountsByVersion.get(version);
  if (cached && cached.nodeId === localNodeId) return { ...cached.counts };
  const counts = scanBrokerAgentCounts(snapshot, localNodeId);
  agentCountsByVersion.set(version, { nodeId: localNodeId, counts: { ...counts } });
  return counts;
}

function scanBrokerAgentCounts(
  snapshot: RuntimeRegistrySnapshot,
  localNodeId: string,
): BrokerAgentCounts {
  const counts: BrokerAgentCounts = {
    agents: 0,
    agentRecords: 0,
    rawAgentRecords: 0,
    configuredAgents: 0,
    scoutManagedAgents: 0,
    currentAgentRegistrations: 0,
    localAgentRegistrations: 0,
    remoteAgentRegistrations: 0,
    staleAgentRegistrations: 0,
    retiredAgentRegistrations: 0,
    oneTimeAgentCards: 0,
    persistentAgentCards: 0,
  };

  for (const agent of Object.values(agentDirectory(snapshot.agents))) {
    counts.agentRecords += 1;
    counts.rawAgentRecords += 1;

    const retired = metadataBoolean(agent.metadata, "retiredFromFleet");
    const stale = metadataBoolean(agent.metadata, "staleLocalRegistration");
    const current = !retired && !stale;
    const local = agent.homeNodeId === localNodeId || agent.authorityNodeId === localNodeId;
    const lifecycleKind = agentCardLifecycleKind(agent);
    const oneTimeCard = lifecycleKind === "one_time";
    const persistentCard = lifecycleKind === "persistent";
    const source = metadataString(agent.metadata, "source");
    const externalSource = metadataString(agent.metadata, "externalSource");
    const registryBacked = source === undefined || source === "relay-agent-registry";
    const durableScoutManaged = source === "scout-managed" && externalSource !== "pairing-session";

    if (retired) {
      counts.retiredAgentRegistrations += 1;
    }
    if (stale) {
      counts.staleAgentRegistrations += 1;
    }
    if (!current) {
      continue;
    }

    counts.currentAgentRegistrations += 1;
    if (local) {
      counts.localAgentRegistrations += 1;
    } else {
      counts.remoteAgentRegistrations += 1;
    }
    if (oneTimeCard) {
      counts.oneTimeAgentCards += 1;
    }
    if (persistentCard) {
      counts.persistentAgentCards += 1;
    }
    if (!local || oneTimeCard) {
      continue;
    }

    if (registryBacked) {
      counts.configuredAgents += 1;
      continue;
    }
    if (durableScoutManaged) {
      counts.scoutManagedAgents += 1;
    }
  }

  counts.agents = counts.configuredAgents + counts.scoutManagedAgents;
  return counts;
}

function messageMentionsAgent(message: MessageRecord, agentId: string): boolean {
  return (
    message.actorId === agentId
    || Boolean(message.mentions?.some((mention) => mention.actorId === agentId))
    || Boolean(message.audience?.notify?.includes(agentId))
    || Boolean(message.audience?.invoke?.includes(agentId))
    || Boolean(message.audience?.visibleTo?.includes(agentId))
  );
}

function flightAt(
  flight: FlightRecord,
  invocation?: InvocationRequest,
): number {
  return flight.completedAt ?? flight.startedAt ?? invocation?.createdAt ?? 0;
}

function flightSeverity(state: string): AgentBrokerFeedSeverity {
  if (state === "failed" || state === "cancelled") {
    return "error";
  }
  if (state === "waiting") {
    return "warning";
  }
  if (state === "queued" || state === "waking" || state === "running") {
    return "status";
  }
  return "info";
}

function deliverySeverity(status: string): AgentBrokerFeedSeverity {
  if (status === "failed" || status === "cancelled") {
    return "error";
  }
  if (status === "deferred" || status === "leased") {
    return "warning";
  }
  if (status === "pending" || status === "accepted" || status === "running" || status === "sent") {
    return "status";
  }
  return "info";
}

function activitySeverity(item: ActivityItem): AgentBrokerFeedSeverity {
  if (item.kind === "ask_failed") {
    return "error";
  }
  const state = typeof item.payload?.["state"] === "string"
    ? item.payload["state"]
    : undefined;
  if (state === "failed" || state === "cancelled") {
    return "error";
  }
  if (state === "waiting" || state === "deferred") {
    return "warning";
  }
  if (
    item.kind === "ask_opened"
    || item.kind === "ask_working"
    || item.kind === "invocation_recorded"
    || item.kind === "flight_updated"
  ) {
    return "status";
  }
  return "info";
}

function activityKind(item: ActivityItem): AgentBrokerFeedItem["kind"] {
  if (item.kind === "invocation_recorded") {
    return "invocation";
  }
  if (item.kind === "flight_updated") {
    return "flight";
  }
  if (
    item.kind === "ask_opened"
    || item.kind === "ask_working"
    || item.kind === "ask_replied"
    || item.kind === "ask_failed"
    || item.kind === "status_message"
    || item.kind === "collaboration_event"
  ) {
    return "status";
  }
  return "message";
}

function activityToFeedItem(item: ActivityItem): AgentBrokerFeedItem {
  const kind = activityKind(item);
  const title = compactText(item.title, kind === "status" ? "Broker status" : "Broker activity");
  return {
    id: item.id,
    kind,
    severity: activitySeverity(item),
    at: item.ts,
    title,
    summary: compactText(item.summary ?? item.title, title),
    agentId: item.agentId,
    actorId: item.actorId,
    targetAgentId: item.counterpartId,
    conversationId: item.conversationId,
    messageId: item.messageId,
    invocationId: item.invocationId,
    flightId: item.flightId,
    status: typeof item.payload?.["state"] === "string"
      ? item.payload["state"]
      : item.kind,
    source: "activity",
    metadata: item.payload,
  };
}

function messageToFeedItem(message: MessageRecord, agentId: string): AgentBrokerFeedItem {
  const failedStatus = message.class === "status" && /failed|timed out|error/i.test(message.body);
  const workingStatus = message.class === "status" && /working|running|waking|queued/i.test(message.body);
  const kind: AgentBrokerFeedItem["kind"] = message.class === "status" ? "status" : "message";
  const title = message.class === "status" ? "Status message" : "Message";
  return {
    id: `message:${message.id}`,
    kind,
    severity: failedStatus ? "error" : workingStatus ? "status" : "info",
    at: message.createdAt,
    title,
    summary: compactText(message.body, title),
    agentId,
    actorId: message.actorId,
    targetAgentId: message.actorId === agentId ? undefined : agentId,
    conversationId: message.conversationId,
    messageId: message.id,
    status: message.class,
    source: "snapshot",
    message,
    metadata: message.metadata,
  };
}

function invocationToFeedItem(invocation: InvocationRequest): AgentBrokerFeedItem {
  return {
    id: `invocation:${invocation.id}`,
    kind: "invocation",
    severity: invocation.ensureAwake ? "status" : "info",
    at: invocation.createdAt,
    title: `Invocation ${invocation.action}`,
    summary: compactText(invocation.task, invocation.action),
    agentId: invocation.targetAgentId,
    actorId: invocation.requesterId,
    targetAgentId: invocation.targetAgentId,
    conversationId: invocation.conversationId,
    messageId: invocation.messageId,
    invocationId: invocation.id,
    status: invocation.action,
    source: "snapshot",
    invocation,
    metadata: invocation.metadata,
  };
}

function flightToFeedItem(
  flight: FlightRecord,
  invocation?: InvocationRequest,
): AgentBrokerFeedItem {
  return {
    id: `flight:${flight.id}`,
    kind: "flight",
    severity: flightSeverity(flight.state),
    at: flightAt(flight, invocation),
    title: `Flight ${flight.state}`,
    summary: compactText(flight.error ?? flight.output ?? flight.summary, flight.state),
    agentId: flight.targetAgentId,
    actorId: flight.requesterId,
    targetAgentId: flight.targetAgentId,
    conversationId: invocation?.conversationId,
    messageId: invocation?.messageId,
    invocationId: flight.invocationId,
    flightId: flight.id,
    status: flight.state,
    source: "snapshot",
    flight,
    metadata: flight.metadata,
  };
}

async function deliveryMatchesAgent(
  delivery: DeliveryIntent,
  snapshot: Readonly<RuntimeRegistrySnapshot>,
  agentId: string,
  readMessage?: BrokerCoreServiceDeps["readMessage"],
): Promise<boolean> {
  if (delivery.targetId === agentId) {
    return true;
  }
  const invocation = delivery.invocationId
    ? snapshot.invocations[delivery.invocationId]
    : undefined;
  if (invocation && (invocation.requesterId === agentId || invocation.targetAgentId === agentId)) {
    return true;
  }
  const message = delivery.messageId
    ? ((await readMessage?.(delivery.messageId)) ?? await readMessageRecord(snapshot.messages, delivery.messageId))
    : undefined;
  return Boolean(message && messageMentionsAgent(message, agentId));
}

async function deliveryAt(
  delivery: DeliveryIntent,
  snapshot: Readonly<RuntimeRegistrySnapshot>,
  attempts: DeliveryAttempt[],
  readMessage?: BrokerCoreServiceDeps["readMessage"],
): Promise<number> {
  const latestAttempt = attempts.at(-1)?.createdAt;
  const messageAt = delivery.messageId
    ? ((await readMessage?.(delivery.messageId)) ?? await readMessageRecord(snapshot.messages, delivery.messageId))?.createdAt
    : undefined;
  const invocationAt = delivery.invocationId ? snapshot.invocations[delivery.invocationId]?.createdAt : undefined;
  return latestAttempt ?? messageAt ?? invocationAt ?? metadataNumber(delivery.metadata, "createdAt") ?? 0;
}

async function deliveryToFeedItem(
  delivery: DeliveryIntent,
  snapshot: Readonly<RuntimeRegistrySnapshot>,
  attempts: DeliveryAttempt[],
  readMessage?: BrokerCoreServiceDeps["readMessage"],
): Promise<AgentBrokerFeedItem> {
  const invocation = delivery.invocationId
    ? snapshot.invocations[delivery.invocationId]
    : undefined;
  return {
    id: `delivery:${delivery.id}`,
    kind: "delivery",
    severity: deliverySeverity(delivery.status),
    at: await deliveryAt(delivery, snapshot, attempts, readMessage),
    title: `Delivery ${delivery.status}`,
    summary: compactText(
      metadataString(delivery.metadata, "failureReason")
        ?? metadataString(delivery.metadata, "lastError")
        ?? `${delivery.reason} via ${delivery.transport}`,
      delivery.status,
    ),
    agentId: delivery.targetId,
    targetAgentId: delivery.targetId,
    conversationId: invocation?.conversationId,
    messageId: delivery.messageId,
    invocationId: delivery.invocationId,
    deliveryId: delivery.id,
    status: delivery.status,
    reason: delivery.reason,
    source: "delivery",
    delivery,
    metadata: delivery.metadata,
  };
}

function deliveryAttemptToFeedItem(
  delivery: DeliveryIntent,
  attempt: DeliveryAttempt,
): AgentBrokerFeedItem {
  return {
    id: `delivery_attempt:${attempt.id}`,
    kind: "delivery_attempt",
    severity: attempt.status === "failed" ? "error" : attempt.status === "sent" ? "status" : "info",
    at: attempt.createdAt,
    title: `Delivery attempt ${attempt.status}`,
    summary: compactText(attempt.error ?? attempt.externalRef, attempt.status),
    agentId: delivery.targetId,
    targetAgentId: delivery.targetId,
    messageId: delivery.messageId,
    invocationId: delivery.invocationId,
    deliveryId: delivery.id,
    status: attempt.status,
    reason: delivery.reason,
    source: "delivery",
    deliveryAttempt: attempt,
    metadata: attempt.metadata,
  };
}

function dispatchMatchesAgent(dispatch: ScoutDispatchRecord, agentId: string): boolean {
  return (
    dispatch.requesterId === agentId
    || dispatch.target?.agentId === agentId
    || dispatch.candidates.some((candidate) => candidate.agentId === agentId)
  );
}

function dispatchToFeedItem(dispatch: ScoutDispatchRecord): AgentBrokerFeedItem {
  const targetAgentId = dispatch.target?.agentId ?? dispatch.candidates[0]?.agentId;
  return {
    id: `dispatch:${dispatch.id}`,
    kind: "dispatch",
    severity: dispatch.kind === "unparseable" || dispatch.kind === "unavailable" ? "error" : "warning",
    at: dispatch.dispatchedAt,
    title: `Dispatch ${dispatch.kind}`,
    summary: compactText(dispatch.detail, dispatch.askedLabel),
    agentId: targetAgentId,
    actorId: dispatch.requesterId,
    targetAgentId,
    conversationId: dispatch.conversationId,
    invocationId: dispatch.invocationId,
    dispatchId: dispatch.id,
    status: dispatch.kind,
    reason: dispatch.askedLabel,
    source: "dispatch",
    dispatch,
  };
}

function terminalFlightState(state: string): boolean {
  return state === "completed" || state === "failed" || state === "cancelled";
}

function visibleDeliveryStatus(status: DeliveryIntent["status"], includeAcknowledged: boolean): boolean {
  if (includeAcknowledged) {
    return true;
  }
  return status !== "acknowledged" && status !== "completed" && status !== "peer_acked";
}

function pendingDeliveryStatus(status: DeliveryIntent["status"]): boolean {
  return status === "pending"
    || status === "accepted"
    || status === "leased"
    || status === "running"
    || status === "deferred"
    || status === "sent";
}

function itemDedupeKey(item: AgentBrokerFeedItem): string {
  if (item.deliveryId && item.kind === "delivery") return `delivery:${item.deliveryId}`;
  if (item.deliveryAttempt?.id) return `delivery_attempt:${item.deliveryAttempt.id}`;
  if (item.dispatchId) return `dispatch:${item.dispatchId}`;
  if (item.flightId) return `flight:${item.flightId}`;
  if (item.invocationId && item.kind === "invocation") return `invocation:${item.invocationId}`;
  if (item.messageId) return `message:${item.messageId}`;
  return item.id;
}

function countFeedItems(items: AgentBrokerFeedItem[]): AgentBrokerFeedCounts {
  return {
    items: items.length,
    messages: items.filter((item) => item.kind === "message").length,
    statuses: items.filter((item) => item.kind === "status").length,
    invocations: items.filter((item) => item.kind === "invocation").length,
    flights: items.filter((item) => item.kind === "flight").length,
    deliveries: items.filter((item) => item.kind === "delivery").length,
    deliveryAttempts: items.filter((item) => item.kind === "delivery_attempt").length,
    dispatches: items.filter((item) => item.kind === "dispatch").length,
    errors: items.filter((item) => item.severity === "error").length,
    warnings: items.filter((item) => item.severity === "warning").length,
  };
}

function endpointStatus(endpoint: RuntimeRegistrySnapshot["endpoints"][string]): AgentBrokerFeedEndpointStatus {
  return {
    id: endpoint.id,
    nodeId: endpoint.nodeId,
    harness: endpoint.harness,
    transport: endpoint.transport,
    state: endpoint.state,
    sessionId: endpoint.sessionId,
    projectRoot: endpoint.projectRoot,
    cwd: endpoint.cwd,
    lastError: metadataString(endpoint.metadata, "lastError"),
    lastFailureStage: metadataString(endpoint.metadata, "lastFailureStage"),
    updatedAt: metadataNumber(endpoint.metadata, "lastFailedAt")
      ?? metadataNumber(endpoint.metadata, "lastSeenAt"),
  };
}

async function readAgentBrokerFeed(
  deps: BrokerCoreServiceDeps,
  input: ScoutBrokerAgentFeedQuery,
): Promise<AgentBrokerFeed> {
  const agentId = input.agentId.trim();
  const limit = normalizeLimit(input.limit);
  const since = normalizeSince(input.since);
  const includeAcknowledged = input.includeAcknowledged === true;
  const sourceLimit = Math.min(Math.max(limit * 4, 100), 500);
  const snapshot = deps.runtime.peek();
  const messageCache = new Map<string, Promise<MessageRecord | undefined>>();
  const cachedReadMessage: BrokerCoreServiceDeps["readMessage"] = deps.readMessage
    ? (messageId) => {
        const hit = messageCache.get(messageId);
        if (hit) return hit;
        const pending = Promise.resolve(deps.readMessage!(messageId));
        messageCache.set(messageId, pending);
        return pending;
      }
    : undefined;
  const agent = snapshot.agents[agentId];
  const endpoints = [...registryValues(snapshot.endpoints)]
    .filter((endpoint) => endpoint.agentId === agentId)
    .map(endpointStatus);
  const visibleDeliveries: DeliveryIntent[] = [];
  for (const delivery of deps.journal.listDeliveries({ limit: sourceLimit })) {
    if (!visibleDeliveryStatus(delivery.status, includeAcknowledged)) continue;
    if (await deliveryMatchesAgent(delivery, snapshot, agentId, cachedReadMessage)) {
      visibleDeliveries.push(delivery);
    }
  }
  const items: AgentBrokerFeedItem[] = [];

  for (const flight of Object.values(snapshot.flights)) {
    if (flight.targetAgentId !== agentId && flight.requesterId !== agentId) continue;
    const invocation = snapshot.invocations[flight.invocationId];
    items.push(flightToFeedItem(flight, invocation));
  }

  for (const invocation of Object.values(snapshot.invocations)) {
    if (invocation.targetAgentId !== agentId && invocation.requesterId !== agentId) continue;
    items.push(invocationToFeedItem(invocation));
  }

  const feedMessages = deps.readMessages
    ? await deps.readMessages({
        participantId: agentId,
        inboxOnly: false,
        since,
        limit: sourceLimit,
      })
    : await listBrokerMessagesAsync(deps.runtime, {
        participantId: agentId,
        inboxOnly: false,
        since,
        limit: sourceLimit,
      });
  for (const message of feedMessages) {
    items.push(messageToFeedItem(message, agentId));
  }

  for (const activity of await deps.projection.listActivityItems({ agentId, limit: sourceLimit })) {
    items.push(activityToFeedItem(activity));
  }

  for (const delivery of visibleDeliveries) {
    const attempts = deps.journal.listDeliveryAttempts(delivery.id);
    items.push(await deliveryToFeedItem(delivery, snapshot, attempts, cachedReadMessage));
    for (const attempt of attempts) {
      if (attempt.status === "failed" || includeAcknowledged) {
        items.push(deliveryAttemptToFeedItem(delivery, attempt));
      }
    }
  }

  for (const dispatch of deps.journal.listScoutDispatches({ limit: sourceLimit })) {
    if (dispatchMatchesAgent(dispatch, agentId)) {
      items.push(dispatchToFeedItem(dispatch));
    }
  }

  const deduped = new Map<string, AgentBrokerFeedItem>();
  for (const item of items) {
    if (since !== null && item.at < since) {
      continue;
    }
    const key = itemDedupeKey(item);
    if (!deduped.has(key)) {
      deduped.set(key, item);
    }
  }
  const sortedItems = [...deduped.values()]
    .sort((left, right) => right.at - left.at || left.id.localeCompare(right.id))
    .slice(0, limit);
  const counts = countFeedItems(sortedItems);
  const activeFlightIds = Object.values(snapshot.flights)
    .filter((flight) =>
      (flight.targetAgentId === agentId || flight.requesterId === agentId)
      && !terminalFlightState(flight.state)
    )
    .map((flight) => flight.id);
  const pendingDeliveryIds = visibleDeliveries
    .filter((delivery) => delivery.targetId === agentId && pendingDeliveryStatus(delivery.status))
    .map((delivery) => delivery.id);
  const lastError = sortedItems.find((item) => item.severity === "error")?.summary
    ?? endpoints.find((endpoint) => endpoint.lastError)?.lastError;
  const lastActivityAt = sortedItems[0]?.at;

  return {
    agentId,
    generatedAt: Date.now(),
    since,
    limit,
    cursor: lastActivityAt ?? null,
    status: {
      agentId,
      displayName: agent?.displayName,
      found: Boolean(agent || endpoints.length > 0 || sortedItems.length > 0),
      agentState: endpoints[0]?.state,
      endpoints,
      activeFlightIds,
      pendingDeliveryIds,
      errorCount: counts.errors,
      warningCount: counts.warnings,
      lastError,
      lastActivityAt,
    },
    counts,
    items: sortedItems,
  };
}

export function createBrokerCoreService(
  deps: BrokerCoreServiceDeps,
): ActiveScoutBrokerService {
  const postConversationMessage = deps.postConversationMessage;
  const readCapabilities = deps.readCapabilities;
  const readRuntimeCatalog = deps.readRuntimeCatalog;
  const withSnapshot:NonNullable<ActiveScoutBrokerService['withSnapshot']>=async(query,consume,options)=>{
    if(query.scope==='agents')return consume(createRuntimeRegistrySnapshot({agents:readLocalAgentRecords(deps.runtime.peek(),deps.nodeId) as Record<string, AgentDefinition>}));
    if(query.scope==='identity')return consume(queryRuntimeIdentitySnapshot(deps.runtime.peek()));
    return withMessageCapture(deps.runtime.peek().messages,async messages=>{const snapshot=deps.runtime.snapshot();snapshot.messages=messages;return consume(await queryRuntimeRegistrySnapshotAsync(snapshot,query,options));},{...options,stream:true});
  };
  return protectAssistantService({
    baseUrl: deps.baseUrl,
    readHealth: async () => {
      // Synchronous summary only: no detached copy of every historical map.
      const snapshot = deps.runtime.peek();
      const agentCounts = summarizeBrokerAgentCounts(snapshot, deps.nodeId);
      const registryCounts = deps.getRegistryCounts?.();
      // A dedicated reader owns freshness (the daemon's never blocks on SQLite);
      // only without one does the journal count synchronously.
      const durableCounts = deps.readDurableCounts
        ? deps.readDurableCounts()
        : deps.journal.readDurableCounts?.();
      const startup = deps.readStartupStatus?.();
      const storage = deps.readStorageStatus?.();
      const spineMigration = (
        storage?.spine as {
          migration?: {
            status?: "ok" | "skipped" | "failed";
            error?: string | null;
            attempted?: boolean;
            migrated?: boolean;
            renamedTo?: string | null;
          };
        } | undefined
      )?.migration;
      const legacyMigration = storage?.legacyMigration ?? (
        spineMigration && typeof spineMigration.status === "string"
          ? {
              status: spineMigration.status,
              error: spineMigration.error ?? null,
              attempted: Boolean(spineMigration.attempted),
              migrated: Boolean(spineMigration.migrated),
              renamedTo: spineMigration.renamedTo ?? null,
            }
          : undefined
      );
      return {
        ok: true,
        nodeId: deps.nodeId,
        meshId: deps.meshId,
        build: deps.build ?? loadOpenScoutRuntimeBuildIdentity(),
        services: deps.readChildServices?.(),
        ...(deps.readProjectionStatus
          ? { projection: deps.readProjectionStatus() }
          : {}),
        ...(startup
          ? { startup }
          : {}),
        ...(storage ? { storage } : {}),
        ...(legacyMigration?.status === "failed" ? { legacyMigration } : {}),
        ...(deps.readMemoryStatus ? { memory: deps.readMemoryStatus() } : {}),
        counts: {
          nodes: Object.keys(snapshot.nodes).length,
          actors: registryCounts?.actors ?? Object.keys(snapshot.actors).length,
          agents: agentCounts.agents,
          agentRecords: registryCounts?.agents ?? agentCounts.agentRecords,
          rawAgentRecords: registryCounts?.agents ?? agentCounts.rawAgentRecords,
          configuredAgents: agentCounts.configuredAgents,
          scoutManagedAgents: agentCounts.scoutManagedAgents,
          currentAgentRegistrations: agentCounts.currentAgentRegistrations,
          localAgentRegistrations: agentCounts.localAgentRegistrations,
          remoteAgentRegistrations: agentCounts.remoteAgentRegistrations,
          staleAgentRegistrations: agentCounts.staleAgentRegistrations,
          retiredAgentRegistrations: agentCounts.retiredAgentRegistrations,
          oneTimeAgentCards: agentCounts.oneTimeAgentCards,
          persistentAgentCards: agentCounts.persistentAgentCards,
          conversations: Math.max(
            registryCounts?.conversations ?? Object.keys(snapshot.conversations).length,
            durableCounts?.conversations ?? 0,
          ),
          messages: startup?.historyReady === false
            ? null
            : Math.max(
                messageRecordCount(snapshot.messages),
                durableCounts?.messages ?? 0,
              ),
          flights: Math.max(
            Object.keys(snapshot.flights).length,
            durableCounts?.flights ?? 0,
          ),
          collaborationRecords: Math.max(
            Object.keys(snapshot.collaborationRecords).length,
            durableCounts?.collaborationRecords ?? 0,
          ),
        },
      };
    },
    budget: deps.budget,
    readHome: deps.readHome,
    readMeshNodeState: deps.readMeshNodeState,
    readNode: async () => deps.localNode,
    withSnapshot,
    readMeshSnapshotBody: () => encodeMeshSnapshotBody(readLocalAgentRecords(deps.runtime.peek(), deps.nodeId)),
    readSnapshot: async(query)=>withSnapshot(query??{},async snapshot=>({...snapshot,messages:await materializeMessageRecords(snapshot.messages)})),
    readNotificationRouting: async () => queryRuntimeNotificationRouting(deps.runtime.peek()),
    readAgentDirectory: async () => {
      const view = deps.runtime.peek();
      return summarizeAgentDirectory(view, deps.nodeId, agentDirectory(view.agents), registryValues(view.endpoints));
    },
    readConversations: async (query) => {
      const peek = deps.runtime.peek();
      const kind = query?.kind?.trim() || undefined;
      const ids = Object.values(conversationDirectory(peek.conversations)).filter(c => !kind || c.kind === kind).map(c => c.id);
      const conversations = Object.fromEntries(Array.from(registryValues(peek.conversations, ids), c => [c.id, c]));
      return {
        conversations,
        ...(query?.includeReadCursors ? { readCursors: { ...deps.readCursorsFor?.(ids), ...peek.readCursors } } : {}),
      };
    },
    readConversationById: async (id) => {
      if (deps.readConversation) return (await deps.readConversation(id)) ?? null;
      const conversations = deps.runtime.peek().conversations;
      return Object.hasOwn(conversations, id) ? conversations[id]! : null;
    },
    ...(readRuntimeCatalog
      ? { readRuntimeCatalog: async (query) => await readRuntimeCatalog(query) }
      : {}),
    ...(readCapabilities
      ? {
          readCapabilities: async (query) => await readCapabilities(query),
          readCapabilityAvailability: async (query) =>
            deps.readCapabilityAvailability
              ? await deps.readCapabilityAvailability(query)
              : evaluateScoutCapabilityAvailability(
                  await readCapabilities({ force: query.force }),
                  {
                    capabilityId: query.capabilityId,
                    methodName: query.methodName,
                    requireReady: query.requireReady,
                  },
                ),
        }
      : {}),
    readMessages: async (query) =>
      deps.readMessages
        ? await deps.readMessages(query)
        : listBrokerMessagesAsync(deps.runtime, query),
    readActivity: async (query) =>
      await listBrokerActivity(
        deps.projection,
        deps.isReconciledStaleFlightActivityItem,
        query,
      ),
    readCollaborationRecords: async (query) =>
      listBrokerCollaborationRecords(deps.journal, query),
    readCollaborationEvents: async (query) =>
      listBrokerCollaborationEvents(deps.journal, query),
    readAgentBrokerFeed: async (query) =>
      await readAgentBrokerFeed(deps, query),
    readInvocationLifecycle: async (query) =>
      readInvocationLifecycleModel({
        snapshot: deps.runtime.peek(),
        invocationId: query.invocationId,
      }),
    readThreadEvents: async (query) =>
      await deps.threadEvents.replay({
        conversationId: query.conversationId,
        afterSeq: query.afterSeq ?? 0,
        limit: normalizeLimit(query.limit),
      }),
    readThreadSnapshot: async (conversationId) =>
      await deps.threadEvents.snapshot(conversationId),
    openThreadWatch: async (request) => await deps.threadEvents.openWatch(request),
    renewThreadWatch: async (request) =>
      await deps.threadEvents.renewWatch(request),
    closeThreadWatch: async (request) => {
      await deps.threadEvents.closeWatch(request);
      return { ok: true, watchId: request.watchId };
    },
    executeCommand: deps.executeCommand,
    postConversationMessage: postConversationMessage
      ? async (message) => await postConversationMessage(message)
      : async (message) =>
        await deps.executeCommand({ kind: "conversation.post", message }),
    upsertMessageReaction: deps.upsertMessageReaction,
    removeMessageReaction: deps.removeMessageReaction,
    listMessageReactions: deps.listMessageReactions,
    deliver: deps.deliver,
    invokeAgent: deps.invokeAgent,
  }, new BrokerAssistantClaims(["scoutbot"]));
}
