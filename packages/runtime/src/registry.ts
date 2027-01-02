import { conversationNaturalKey } from "@openscout/protocol";
import type {
  ActorIdentity,
  AgentDefinition,
  AgentEndpoint,
  CollaborationRecord,
  ConversationBinding,
  ConversationDefinition,
  FlightRecord,
  InvocationRequest,
  MessageRecord,
  ConversationReadCursor,
} from "@openscout/protocol";
import type { NodeDefinition } from "@openscout/protocol";
import { filterMessageRecords, filterMessageRecordsAsync } from "./broker-message-records.js";

/**
 * ActorIdentity plus the actor's first-registration timestamp. Stamped at the
 * durable upsert funnel so journal replay preserves it; `actors.created_at`
 * in SQLite carries it across restarts. Retention uses it as the last resort
 * for records with no other age evidence.
 */
export type RuntimeActorIdentity = ActorIdentity & { createdAt?: number };

/** AgentDefinition carrying the same first-registration stamp as its actor. */
export type RuntimeAgentDefinition = AgentDefinition & { createdAt?: number };

export interface RuntimeRegistrySnapshot {
  nodes: Record<string, NodeDefinition>;
  actors: Record<string, RuntimeActorIdentity>;
  agents: Record<string, AgentDefinition>;
  endpoints: Record<string, AgentEndpoint>;
  conversations: Record<string, ConversationDefinition>;
  bindings: Record<string, ConversationBinding>;
  messages: Record<string, MessageRecord>;
  readCursors: Record<string, ConversationReadCursor>;
  invocations: Record<string, InvocationRequest>;
  flights: Record<string, FlightRecord>;
  collaborationRecords: Record<string, CollaborationRecord>;
}

// Cache tokens are process-local and never enter snapshots on the wire or disk.
// The broker replaces its token at every routing identity/endpoint mutation.
const routingVersions = new WeakMap<RuntimeRegistrySnapshot, object>();

export function routingRegistryVersion(snapshot: RuntimeRegistrySnapshot): object | undefined {
  return routingVersions.get(snapshot);
}

export function markRoutingRegistryVersion(snapshot: RuntimeRegistrySnapshot, version: object = {}): void {
  routingVersions.set(snapshot, version);
}

/** Title derivation uses endpoint identities and current work. A liveness
 * refresh changes neither. Only the in-memory writer can version this join. */
const sessionNameVersions = new WeakMap<object, number>();
let nextNameVersion = 0;
export function markSessionNamesChanged(snapshot: RuntimeRegistrySnapshot): void {
  sessionNameVersions.set(snapshot, ++nextNameVersion);
}
export function sessionNameVersion(snapshot: Pick<RuntimeRegistrySnapshot, "endpoints" | "collaborationRecords">) {
  return sessionNameVersions.get(snapshot);
}

export function sameSessionIdentity(a: AgentEndpoint | undefined, b: AgentEndpoint): boolean {
  return !!a && a.agentId === b.agentId && a.nodeId === b.nodeId && a.harness === b.harness
    && a.sessionId === b.sessionId && a.metadata?.nativeSessionId === b.metadata?.nativeSessionId
    && a.metadata?.externalSessionId === b.metadata?.externalSessionId;
}

/** A synchronous resolver may index an unversioned caller's view for one call. */
export function routingRegistryView(snapshot: RuntimeRegistrySnapshot): RuntimeRegistrySnapshot {
  if (routingVersions.has(snapshot)) return snapshot;
  const view = { ...snapshot };
  markRoutingRegistryVersion(view);
  return view;
}

export interface RuntimeRegistrySnapshotQuery {
  since?: number | null;
  /**
   * Keep only records needed to render conversation lists and transcripts.
   * This avoids serializing thousands of unrelated historical agent
   * registrations on the latency-sensitive app startup path.
   * `identity` keeps just the routing identity records — nodes, actors, and
   * agents — for callers that resolve senders and targets without reading
   * any conversation history.
   */
  scope?: "conversations" | "agents" | "identity";
}

export function createRuntimeRegistrySnapshot(
  value: Omit<Partial<RuntimeRegistrySnapshot>, "invocations"> & {
    invocations?: Record<string, Omit<InvocationRequest, "origin"> & { origin?: InvocationRequest["origin"] }>;
  } = {},
): RuntimeRegistrySnapshot {
  return {
    nodes: value.nodes ?? {},
    actors: value.actors ?? {},
    agents: value.agents ?? {},
    endpoints: value.endpoints ?? {},
    conversations: value.conversations ?? {},
    bindings: value.bindings ?? {},
    messages: value.messages ?? {},
    readCursors: value.readCursors ?? {},
    invocations: Object.fromEntries(Object.entries(value.invocations ?? {}).map(([id, invocation]) =>
      [id, invocation.origin ? invocation as InvocationRequest : { ...invocation, origin: { source: "unknown" as const } }])),
    flights: value.flights ?? {},
    collaborationRecords: value.collaborationRecords ?? {},
  };
}

const ACTIVE_FLIGHT_STATES = new Set(["queued", "waking", "running", "waiting"]);

/** Routing metadata for live notifications; never includes historical payloads. */
export type RuntimeNotificationRoutingSnapshot = {
  actors?: Record<string, ActorIdentity>;
  conversations: Record<string, Pick<ConversationDefinition, "id" | "participantIds" | "title">>;
  invocations: Record<string, Pick<InvocationRequest, "id" | "requesterId" | "conversationId"> & { metadata?: { replyMode?: string } }>;
};

export function queryRuntimeNotificationRouting(
  snapshot: Pick<RuntimeRegistrySnapshot, "actors" | "conversations" | "invocations" | "flights">,
): RuntimeNotificationRoutingSnapshot {
  const activeInvocationIds = new Set(Object.values(snapshot.flights)
    .filter(flight => ACTIVE_FLIGHT_STATES.has(flight.state)).map(flight => flight.invocationId));
  return {
    ...(Object.keys(snapshot.actors).length ? {
      actors: Object.fromEntries(Object.values(actorDirectory(snapshot.actors)).map(({ id, kind, displayName }) =>
        [id, { id, kind, displayName }])),
    } : {}),
    conversations: Object.fromEntries(Object.values(conversationDirectory(snapshot.conversations)).map(({ id, participantIds, title }) =>
      [id, { id, participantIds: [...participantIds], title }])),
    invocations: Object.fromEntries(Object.values(snapshot.invocations)
      .filter(invocation => activeInvocationIds.has(invocation.id))
      .map(({ id, requesterId, conversationId, metadata }) => [id, {
        id, requesterId, ...(conversationId !== undefined && { conversationId }),
        ...(typeof metadata?.replyMode === "string" && { metadata: { replyMode: metadata.replyMode } }),
      }])),
  };
}
const TERMINAL_COLLABORATION_STATES = new Set(["done", "cancelled", "closed", "declined"]);
const SNAPSHOT_TIMESTAMP_KEYS = [
  "createdAt",
  "updatedAt",
  "startedAt",
  "completedAt",
  "lastSeenAt",
  "registeredAt",
  "staleAt",
  "retiredAt",
  "lastStartedAt",
  "lastCompletedAt",
  "lastFailedAt",
] as const;

function finiteTimestamp(value: unknown): number | null {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function recordTimestamp(value: { metadata?: Record<string, unknown> }): number {
  const record = value as object as Record<string, unknown>;
  let latest = 0;
  for (const key of SNAPSHOT_TIMESTAMP_KEYS) {
    latest = Math.max(
      latest,
      finiteTimestamp(record[key]) ?? 0,
      finiteTimestamp(value.metadata?.[key]) ?? 0,
    );
  }
  return latest;
}

function recordById<T extends { id: string }>(values: Iterable<T>): Record<string, T> {
  return Object.fromEntries([...values].map((value) => [value.id, value]));
}

/**
 * Metadata keys representing genuine participant activity (work started,
 * completed, resumed, or observed). Housekeeping timestamps (`sleptAt`,
 * `inactiveAt`, `retiredAt`, `lastFailedAt`, `staleAt`, `updatedAt`,
 * `lastEnsuredAt`) are deliberately excluded so process sleep, sync, and
 * reconciliation never reset the inactivity clock.
 */
export const TRUE_ACTIVITY_METADATA_KEYS = [
  "lastStartedAt",
  "lastCompletedAt",
  "lastResumedAt",
  "lastActivityAt",
  "startedAt",
  "lastSeenAt",
] as const;

/**
 * Single shared predicate: is this agent currently on the runtime's active field?
 * Retired, superseded, dormant (`inactiveAt`), and archived agents stay in
 * history (and dormant agents remain respawnable on demand), but leave the
 * active field and roster.
 */
export function isAgentOnActiveField(agent: Pick<AgentDefinition, "metadata"> | undefined): boolean {
  if (!agent) return false;
  const metadata = agent.metadata;
  return metadata?.retiredFromFleet !== true
    && metadata?.staleLocalRegistration !== true
    && typeof metadata?.inactiveAt !== "number"
    && typeof metadata?.archivedAt !== "number";
}

/** Is this agent dormant (off the active field due to inactivity, yet still respawnable)? */
export function isAgentDormant(agent: Pick<AgentDefinition, "metadata"> | undefined): boolean {
  if (!agent) return false;
  const metadata = agent.metadata;
  return metadata?.retiredFromFleet !== true
    && metadata?.staleLocalRegistration !== true
    && typeof metadata?.archivedAt !== "number"
    && typeof metadata?.inactiveAt === "number";
}

/** Single shared predicate: is this endpoint currently on the active field? */
export function isEndpointOnActiveField(
  endpoint: Pick<AgentEndpoint, "state" | "metadata"> | undefined,
): boolean {
  if (!endpoint) return false;
  const metadata = endpoint.metadata;
  return endpoint.state !== "stopped"
    && metadata?.staleLocalRegistration !== true
    && metadata?.retiredFromFleet !== true
    && typeof metadata?.inactiveAt !== "number"
    && typeof metadata?.archivedAt !== "number";
}

/** Is a human-facing collaboration record aged off the active board (non-destructive)? */
export function isCollaborationDormant(
  record: Pick<CollaborationRecord, "metadata"> | undefined,
): boolean {
  return typeof record?.metadata?.dormantAt === "number";
}

function normalizeActivityEpochMs(value: unknown): number {
  const numeric = typeof value === "number"
    ? value
    : typeof value === "string" && value.trim()
      ? (/^\d+(\.\d+)?$/u.test(value.trim()) ? Number(value.trim()) : Date.parse(value))
      : Number.NaN;
  if (!Number.isFinite(numeric) || numeric <= 0) return 0;
  return numeric < 1_000_000_000_000 ? Math.round(numeric * 1_000) : numeric;
}

/** Latest true activity timestamp across a record's metadata (0 if none recorded). */
export function trueMetadataActivityAt(
  metadata: Record<string, unknown> | undefined,
  options: { now?: number; clockSkewMs?: number } = {},
): number {
  if (!metadata) return 0;
  const now = options.now ?? Date.now();
  const maxAllowed = now + (options.clockSkewMs ?? 5 * 60_000);
  let latest = 0;
  for (const key of TRUE_ACTIVITY_METADATA_KEYS) {
    const ms = normalizeActivityEpochMs(metadata[key]);
    if (ms > 0 && ms <= maxAllowed) {
      latest = Math.max(latest, Math.min(ms, now));
    }
  }
  return latest;
}

function currentAgent(agent: Pick<AgentDefinition, "metadata">): boolean {
  return isAgentOnActiveField(agent);
}

/**
 * Compact identity view: all nodes, current (non-stale, non-retired) agents,
 * and actors that are either non-agent identities or current agents.
 */
export function queryRuntimeIdentitySnapshot(
  snapshot: Pick<RuntimeRegistrySnapshot, "nodes" | "actors" | "agents">,
): RuntimeRegistrySnapshot {
  const ids = Object.values(agentDirectory(snapshot.agents)).filter(currentAgent).map(a => a.id);
  const current = registryValues(snapshot.agents, ids);
  const currentAgentIds = new Set(ids);
  const actors = registryValues(snapshot.actors, Object.keys(snapshot.actors).filter(
    id => !Object.hasOwn(snapshot.agents, id) || currentAgentIds.has(id),
  ));
  return createRuntimeRegistrySnapshot({
    nodes: { ...snapshot.nodes },
    actors: recordById(actors),
    agents: recordById(current),
  });
}

/** Every agent and nothing else. Spreading the view would fault cold agents one at a time. */
function queryRuntimeAgentsSnapshot(snapshot: Pick<RuntimeRegistrySnapshot, "agents">): RuntimeRegistrySnapshot {
  return createRuntimeRegistrySnapshot({ agents: recordById(registryValues(snapshot.agents)) });
}

function currentOrRecentEndpoint(endpoint: AgentEndpoint, since: number): boolean {
  return endpoint.metadata?.staleLocalRegistration !== true
    && (endpoint.state !== "offline" || recordTimestamp(endpoint) >= since);
}

function activeCollaboration(record: CollaborationRecord): boolean {
  return !TERMINAL_COLLABORATION_STATES.has(record.state);
}

/**
 * Return a coherent working-set view of the registry from a cutoff timestamp.
 * Current routable agents/endpoints are retained regardless of age; historical
 * coordination records are bounded and their referenced actors/conversations
 * are pulled in to keep the result usable without loading lifetime history.
 */
export function queryRuntimeRegistrySnapshot(
  snapshot: RuntimeRegistrySnapshot,
  query: RuntimeRegistrySnapshotQuery = {},
): RuntimeRegistrySnapshot {
  if (query.scope === "agents") return queryRuntimeAgentsSnapshot(snapshot);
  if (query.scope === "identity") {
    return queryRuntimeIdentitySnapshot(snapshot);
  }

  const since = finiteTimestamp(query.since);
  const conversationScoped = query.scope === "conversations";
  if (since === null && !conversationScoped) {
    return snapshot;
  }
  const cutoff = since ?? 0;

  const messageConversationIds = new Set<string>();
  const messageActorIds = new Set<string>();
  const messages = filterMessageRecords(snapshot.messages, (message) => {
    if (!(message.createdAt >= cutoff)) return false;
    messageConversationIds.add(message.conversationId);
    messageActorIds.add(message.actorId);
    return true;
  });
  return finishRegistryQuery(snapshot,query,cutoff,conversationScoped,messages,messageConversationIds,messageActorIds);
}

function finishRegistryQuery(snapshot:RuntimeRegistrySnapshot,query:RuntimeRegistrySnapshotQuery,cutoff:number,conversationScoped:boolean,messages:Record<string,MessageRecord>,messageConversationIds:Set<string>,messageActorIds:Set<string>):RuntimeRegistrySnapshot {
  const recentInvocationIds = new Set(
    Object.values(snapshot.invocations)
      .filter((invocation) => invocation.createdAt >= cutoff)
      .map((invocation) => invocation.id),
  );
  const flights = Object.values(snapshot.flights)
    .filter((flight) =>
      ACTIVE_FLIGHT_STATES.has(flight.state)
      || recordTimestamp(flight) >= cutoff
      || recentInvocationIds.has(flight.invocationId)
    );
  const retainedInvocationIds = new Set([
    ...recentInvocationIds,
    ...flights.map((flight) => flight.invocationId),
  ]);
  const invocations = Object.values(snapshot.invocations)
    .filter((invocation) => retainedInvocationIds.has(invocation.id));
  const collaborationRecords = Object.values(snapshot.collaborationRecords)
    .filter((record) => activeCollaboration(record) || record.updatedAt >= cutoff);

  const conversationIds = new Set<string>(messageConversationIds);
  for (const invocation of invocations) {
    if (invocation.conversationId) conversationIds.add(invocation.conversationId);
  }
  for (const record of collaborationRecords) {
    if (record.conversationId) conversationIds.add(record.conversationId);
  }
  for (const conversation of registryValues(snapshot.conversations)) {
    // Records written before timestamps were stamped carry no timestamp at
    // all; treating them as "unknown age" keeps them visible instead of
    // silently dropping them from every incremental snapshot.
    const timestamp = recordTimestamp(conversation);
    if (timestamp === 0 || timestamp >= cutoff) conversationIds.add(conversation.id);
  }

  const directory = conversationDirectory(snapshot.conversations);
  for (const id of conversationIds) {
    const parent = directory[id]?.parentConversationId;
    if (parent) conversationIds.add(parent);
  }
  const conversations = [...registryValues(snapshot.conversations, [...conversationIds])];

  let scopedInvocations = invocations;
  let scopedFlights = flights;
  if (conversationScoped) {
    const activeFlightInvocationIds = new Set(
      flights
        .filter((flight) => ACTIVE_FLIGHT_STATES.has(flight.state))
        .map((flight) => flight.invocationId),
    );
    const newestByConversation = new Map<string, InvocationRequest[]>();
    for (const invocation of invocations) {
      const conversationId = invocation.conversationId;
      if (!conversationId || !conversationIds.has(conversationId)) continue;
      const bucket = newestByConversation.get(conversationId) ?? [];
      bucket.push(invocation);
      newestByConversation.set(conversationId, bucket);
    }
    scopedInvocations = [...newestByConversation.values()].flatMap((bucket) => {
      const sorted = bucket.sort((left, right) => {
        if (right.createdAt !== left.createdAt) return right.createdAt - left.createdAt;
        return Buffer.compare(Buffer.from(right.id, "utf8"), Buffer.from(left.id, "utf8"));
      });
      const selected = sorted.slice(0, 12);
      const selectedIds = new Set(selected.map((invocation) => invocation.id));
      for (const invocation of sorted) {
        if (activeFlightInvocationIds.has(invocation.id) && !selectedIds.has(invocation.id)) {
          selected.push(invocation);
          selectedIds.add(invocation.id);
        }
      }
      return selected;
    });
    const scopedInvocationIds = new Set(scopedInvocations.map((invocation) => invocation.id));
    scopedFlights = flights.filter((flight) => scopedInvocationIds.has(flight.invocationId));
  }

  const actorIds = new Set<string>();
  const agentIds = new Set<string>();
  const currentEndpoints = [...matchingEndpoints(snapshot.endpoints,
    (endpoint) => endpoint.metadata?.staleLocalRegistration !== true)]
    .filter((endpoint) => currentOrRecentEndpoint(endpoint, cutoff));
  const currentEndpointAgentIds = new Set(currentEndpoints.map((endpoint) => endpoint.agentId));
  const identities = actorDirectory(snapshot.actors);
  for (const conversation of conversations) {
    const keepWholeRoster = !conversationScoped
      || conversation.kind === "direct"
      || conversation.kind === "group_direct";
    for (const [index, participantId] of conversation.participantIds.entries()) {
      if (
        keepWholeRoster
        || index < 32
        || identities[participantId]?.kind === "person"
        || currentEndpointAgentIds.has(participantId)
      ) {
        actorIds.add(participantId);
      }
    }
  }
  for (const actorId of messageActorIds) actorIds.add(actorId);
  for (const invocation of scopedInvocations) {
    actorIds.add(invocation.requesterId);
    agentIds.add(invocation.targetAgentId);
  }
  for (const flight of scopedFlights) {
    actorIds.add(flight.requesterId);
    agentIds.add(flight.targetAgentId);
  }
  for (const record of collaborationRecords) {
    actorIds.add(record.createdById);
    if (record.ownerId) actorIds.add(record.ownerId);
    if (record.nextMoveOwnerId) actorIds.add(record.nextMoveOwnerId);
  }

  if (!conversationScoped) {
    for (const agent of Object.values(agentDirectory(snapshot.agents))) {
      if (currentAgent(agent)) agentIds.add(agent.id);
    }
  }
  for (const actorId of actorIds) {
    if (Object.hasOwn(snapshot.agents, actorId)) agentIds.add(actorId);
  }

  const endpoints = currentEndpoints
    .filter((endpoint) => !conversationScoped || agentIds.has(endpoint.agentId) || actorIds.has(endpoint.agentId));
  for (const endpoint of endpoints) agentIds.add(endpoint.agentId);
  for (const agentId of agentIds) actorIds.add(agentId);

  const agents = [...registryValues(snapshot.agents, Object.keys(snapshot.agents).filter(id => agentIds.has(id) || actorIds.has(id)))];
  for (const agent of agents) {
    agentIds.add(agent.id);
    actorIds.add(agent.id);
    if (agent.ownerId) actorIds.add(agent.ownerId);
  }

  return createRuntimeRegistrySnapshot({
    nodes: snapshot.nodes,
    actors: recordById(registryValues(snapshot.actors, Object.keys(snapshot.actors).filter(id => actorIds.has(id)))),
    agents: recordById(agents),
    endpoints: recordById(endpoints.filter((endpoint) => agentIds.has(endpoint.agentId))),
    conversations: recordById(conversations),
    bindings: recordById(
      Object.values(snapshot.bindings).filter((binding) => conversationIds.has(binding.conversationId)),
    ),
    messages,
    readCursors: Object.fromEntries(
      Object.entries(snapshot.readCursors)
        .filter(([, cursor]) => conversationIds.has(cursor.conversationId)),
    ),
    invocations: recordById(scopedInvocations),
    flights: recordById(scopedFlights),
    collaborationRecords: recordById(collaborationRecords),
  });
}

export async function queryRuntimeRegistrySnapshotAsync(snapshot:RuntimeRegistrySnapshot,query:RuntimeRegistrySnapshotQuery={},options?:{signal?:AbortSignal}):Promise<RuntimeRegistrySnapshot>{
 if(query.scope==='agents')return queryRuntimeAgentsSnapshot(snapshot);
 if(query.scope==='identity')return queryRuntimeIdentitySnapshot(snapshot);
 const since=finiteTimestamp(query.since),conversationScoped=query.scope==='conversations';if(since===null&&!conversationScoped)return snapshot;
 const cutoff=since??0,messageConversationIds=new Set<string>(),messageActorIds=new Set<string>();
 const messages=await filterMessageRecordsAsync(snapshot.messages,message=>{if(!(message.createdAt>=cutoff))return false;messageConversationIds.add(message.conversationId);messageActorIds.add(message.actorId);return true;},options);
 return finishRegistryQuery(snapshot,query,cutoff,conversationScoped,messages,messageConversationIds,messageActorIds);
}

export const AGENT_ACTIVITY_KEYS = [
  "lastSeenAt",
  "lastActivityAt",
  "updatedAt",
  "registeredAt",
  "startedAt",
  "lastCompletedAt",
] as const;

export const ENDPOINT_ACTIVITY_KEYS = [
  "lastSeenAt",
  "lastEnsuredAt",
  "lastStartedAt",
  "lastCompletedAt",
  "lastFailedAt",
  "lastResumedAt",
  "lastInterruptedAt",
  "startedAt",
  "updatedAt",
  "registeredAt",
] as const;

// Keep individual timestamps: reconcile rejects future skew relative to its
// own clock, so a single precomputed maximum could hide valid activity.
function activityIndex(metadata: Record<string, unknown> | undefined, keys: readonly string[]) {
  const fields: Record<string, number | string> = {};
  for (const key of keys) {
    const value = metadata?.[key];
    if (typeof value === "number" || typeof value === "string") fields[key] = value;
  }
  return fields;
}

// Deliberately whitelist scalars. In particular never keep a reference to the
// enclosing metadata, which can carry profiles, transcripts and prompts.
// A predicate that runs on an index row must find every field it reads here:
// an omitted field reads as unset, so an archived row would look active.
function identityIndex({ id, kind, displayName, handle, createdAt, metadata }: RuntimeActorIdentity) {
  return { id, kind, displayName, handle, createdAt, metadataHandle: scalar(metadata?.handle) };
}

function agentIndex(agent: RuntimeAgentDefinition) {
  const { id, handle, displayName, definitionId, homeNodeId, authorityNodeId, ownerId,
    selector, defaultSelector, workspaceQualifier, nodeQualifier, metadata: m } = agent;
  const lifecycle = m?.cardLifecycle as { kind?: unknown } | undefined;
  return { id, handle, displayName, ...recordTimes(agent), definitionId, homeNodeId, authorityNodeId, ownerId,
    selector, defaultSelector, workspaceQualifier, nodeQualifier, metadata: {
      ...activityIndex(m, AGENT_ACTIVITY_KEYS),
      ...fieldStatusIndex(m),
      project: scalar(m?.project), staleMeshRegistration: m?.staleMeshRegistration === true,
      managedByScout: m?.managedByScout === true,
      definitionId: scalar(m?.definitionId), projectRoot: scalar(m?.projectRoot),
      cwd: scalar(m?.cwd), workspaceRoot: scalar(m?.workspaceRoot),
      handle: scalar(m?.handle), selector: scalar(m?.selector), defaultSelector: scalar(m?.defaultSelector),
      source: scalar(m?.source), externalSource: scalar(m?.externalSource), model: scalar(m?.model),
      cardLifecycle: lifecycle ? { kind: scalar(lifecycle.kind) } : undefined,
    } };
}

function scalar(value: unknown) { return typeof value === "string" ? value : undefined; }

/** What isAgentOnActiveField and isEndpointOnActiveField read from metadata. */
function fieldStatusIndex(metadata: Record<string, unknown> | undefined) {
  const { inactiveAt, archivedAt } = metadata ?? {};
  return {
    staleLocalRegistration: metadata?.staleLocalRegistration === true,
    retiredFromFleet: metadata?.retiredFromFleet === true,
    inactiveAt: typeof inactiveAt === "number" ? inactiveAt : undefined,
    archivedAt: typeof archivedAt === "number" ? archivedAt : undefined,
  };
}

/** Stored rows can carry these beside the declared fields; residency ages rows by them. */
function recordTimes(row: object) {
  const { createdAt, updatedAt } = row as { createdAt?: number; updatedAt?: number };
  return { createdAt, updatedAt };
}

function routingIndex(e: AgentEndpoint) {
  const { id, state, agentId, nodeId, sessionId, transport, harness } = e;
  const surface = e.metadata?.terminalSurface as { sessionName?: unknown } | undefined;
  return { id, state, agentId, nodeId, sessionId, transport, harness, cwd: e.cwd, projectRoot: e.projectRoot,
    ...recordTimes(e),
    metadata: {
      ...activityIndex(e.metadata, ENDPOINT_ACTIVITY_KEYS),
      ...fieldStatusIndex(e.metadata),
      projectRoot: scalar(e.metadata?.projectRoot),
      model: scalar(e.metadata?.model), managedByScout: e.metadata?.managedByScout === true,
      ownerId: scalar(e.metadata?.ownerId), source: scalar(e.metadata?.source),
      tmuxSession: scalar(e.metadata?.tmuxSession),
      terminalSurface: surface ? { sessionName: scalar(surface.sessionName) } : undefined,
    } };
}

function conversationIndex(c: ConversationDefinition) {
  return { id: c.id, kind: c.kind, parentConversationId: c.parentConversationId,
    title: c.title, naturalKey: conversationNaturalKey(c), participantIds: c.participantIds };
}

type Row = { id: string };
type Batch<T> = (ids: string[]) => Map<string, T>;
const collections = new WeakMap<object, IndexedRecords<Row, Row>>();

/**
 * Membership is independent of residency. Legacy dictionary access faults a
 * single full record without promoting it; bulk readers use records() instead.
 * Writes replace the index and hot value together. Only the durable writer
 * may delete a key. Rotation only changes the hot map.
 */
class IndexedRecords<T extends Row, I extends Row> {
  readonly index: Record<string, I> = Object.create(null);
  readonly hot = new Map<string, T>();
  readonly activityAt = new Map<string, number>();
  byNaturalKey?: Map<string, string[]>;
  endpointGroups?: { ownerId: Map<string, string[]>; agentId: Map<string, string[]> };
  readonly view: Record<string, T>;
  constructor(private project: (row: T) => I, private read: Batch<T>) {
    this.view = new Proxy(this.index, {
      get: (target, key) => typeof key === "string" && Object.hasOwn(target, key)
        ? this.hot.get(key) ?? this.read([key]).get(key) : Reflect.get(target, key),
      set: (_, key, row: T) => {
        if (key !== row.id) throw new Error("Registry key must match record id");
        this.add(row, true);
        return true;
      },
      deleteProperty: (target, key) => {
        this.byNaturalKey = undefined;
        this.endpointGroups = undefined;
        this.hot.delete(String(key));
        this.activityAt.delete(String(key));
        return Reflect.deleteProperty(target, key);
      },
    }) as unknown as Record<string, T>;
    collections.set(this.view, this as unknown as IndexedRecords<Row, Row>);
  }

  add(row: T, pin: boolean) {
    this.byNaturalKey = undefined;
    this.endpointGroups = undefined;
    this.index[row.id] = this.project(row);
    if (pin) this.hot.set(row.id, row);
  }

  *records(ids: string[]) {
    for (let i = 0; i < ids.length; i += 256) {
      const page = ids.slice(i, i + 256);
      const cold = page.filter(id => !this.hot.has(id) && Object.hasOwn(this.index, id));
      const rows = cold.length ? this.read(cold) : undefined;
      for (const id of page) {
        const row = this.hot.get(id) ?? rows?.get(id);
        if (row) yield row;
      }
    }
  }

  pin(ids: Iterable<string>) {
    const missing = [...ids].filter(id => !this.hot.has(id) && Object.hasOwn(this.index, id));
    for (const row of this.records(missing)) this.hot.set(row.id, row);
  }
}

export function* registryValues<T extends Row>(view: Record<string, T>, ids = Object.keys(view)): Generator<T> {
  const indexed = collections.get(view);
  if (indexed) yield* indexed.records(ids) as Generator<T>;
  else for (const id of ids) if (Object.hasOwn(view, id) && view[id]) yield view[id]!;
}

export function agentDirectory(view: Record<string, RuntimeAgentDefinition>) {
  return (collections.get(view)?.index ?? view) as Record<string, ReturnType<typeof agentIndex> | RuntimeAgentDefinition>;
}

type ActorTimes = Record<string, Pick<RuntimeActorIdentity, "createdAt">>;

export function actorDirectory(view: Record<string, RuntimeActorIdentity>): Record<string, ReturnType<typeof identityIndex> | RuntimeActorIdentity>;
export function actorDirectory(view: ActorTimes): ActorTimes;
export function actorDirectory(view: ActorTimes) {
  return (collections.get(view)?.index ?? view) as ActorTimes;
}

export function endpointDirectory(view: Record<string, AgentEndpoint>) {
  return (collections.get(view)?.index ?? view) as Record<string, ReturnType<typeof routingIndex> | AgentEndpoint>;
}

export type EndpointIndexRow = ReturnType<typeof endpointDirectory>[string];

/**
 * Complete endpoints whose index row matches, in registry order. `match` sees
 * only the fields routingIndex keeps, so test any other field on the result.
 */
export function matchingEndpoints(
  view: Record<string, AgentEndpoint>,
  match: (endpoint: EndpointIndexRow) => boolean,
): Generator<AgentEndpoint> {
  const directory = endpointDirectory(view);
  return registryValues(view, Object.keys(directory).filter(id => match(directory[id]!)));
}

export type EndpointSelector = { id: string } | { ownerId: string } | { agentId: string };

// Select from scalar keys before touching any cold payload. The caller still
// checks aliases, transport and ownership on the complete endpoint.
export function endpointCandidates(view: Record<string, AgentEndpoint>, selector?: EndpointSelector): AgentEndpoint[] {
  if (!selector) return [...registryValues(view)];
  if ("id" in selector) return [...registryValues(view, [selector.id])];
  const collection = collections.get(view);
  if (!collection) return Object.values(view).filter(e =>
    "agentId" in selector ? e.agentId === selector.agentId : e.metadata?.ownerId === selector.ownerId);
  // Recovery can check thousands of results against the same directory. Group
  // the scalar index once per version, preserving endpoint iteration order.
  if (!collection.endpointGroups) {
    const ownerId = new Map<string, string[]>();
    const agentId = new Map<string, string[]>();
    function add(groups: Map<string, string[]>, key: string, id: string) {
      const group = groups.get(key);
      if (group) group.push(id);
      else groups.set(key, [id]);
    }
    for (const e of Object.values(endpointDirectory(view))) {
      add(agentId, e.agentId, e.id);
      if (typeof e.metadata?.ownerId === "string") add(ownerId, e.metadata.ownerId, e.id);
    }
    collection.endpointGroups = { ownerId, agentId };
  }
  const groups = collection.endpointGroups;
  const ids = "agentId" in selector ? groups.agentId.get(selector.agentId) : groups.ownerId.get(selector.ownerId);
  return [...registryValues(view, ids ?? [])];
}

export function conversationDirectory(view: Record<string, ConversationDefinition>) {
  return (collections.get(view)?.index ?? view) as Record<string, Pick<ConversationDefinition, "id" | "kind" | "title" | "participantIds" | "parentConversationId">>;
}

export function matchingConversations(view: Record<string, ConversationDefinition>, key: string) {
  const collection = collections.get(view);
  if (!collection) return Object.values(view);
  if (!collection.byNaturalKey) {
    const groups = new Map<string, string[]>();
    for (const c of Object.values(collection.index) as ReturnType<typeof conversationIndex>[]) {
      if (!c.naturalKey) continue;
      const group = groups.get(c.naturalKey);
      if (group) group.push(c.id);
      else groups.set(c.naturalKey, [c.id]);
    }
    collection.byNaturalKey = groups;
  }
  return [...registryValues(view, collection.byNaturalKey.get(key.trim()) ?? [])];
}

export function residentRows<T extends Row>(view: Record<string, T>): T[] {
  return [...(collections.get(view)?.hot.values() ?? Object.values(view))] as T[];
}

export function coolConversation(view: RuntimeRegistrySnapshot["conversations"], id: string) {
  const indexed = collections.get(view);
  if (!indexed) return false;
  indexed.hot.delete(id);
  return true;
}

const tombstones = new WeakMap<object, Set<string>>();
export function retiredActorKeys(view: object) { return tombstones.get(view); }

export class ColdRegistry {
  readonly retired = new Set<string>();
  readonly actors;
  readonly agents;
  readonly endpoints;
  readonly conversations;
  constructor(read: {
    actors: Batch<RuntimeActorIdentity>; agents: Batch<RuntimeAgentDefinition>;
    endpoints: Batch<AgentEndpoint>; conversations: Batch<ConversationDefinition>;
  }) {
    this.actors = new IndexedRecords(identityIndex, read.actors);
    this.agents = new IndexedRecords(agentIndex, read.agents);
    this.endpoints = new IndexedRecords(routingIndex, read.endpoints);
    this.conversations = new IndexedRecords(conversationIndex, read.conversations);
  }

  attach(snapshot: RuntimeRegistrySnapshot) {
    snapshot.actors = this.actors.view;
    tombstones.set(snapshot.actors, this.retired);
    snapshot.agents = this.agents.view;
    snapshot.endpoints = this.endpoints.view;
    snapshot.conversations = this.conversations.view;
  }

  // Capture preimages before the Spine transaction, not after mirrorEntries
  // when a cold read would see the new row (or no row at all on delete).
  preserve(ids: Set<string>, endpoints: Set<string>) {
    this.actors.pin(ids);
    this.agents.pin(ids);
    this.endpoints.pin(endpoints);
  }
}


export function indexedCollection(view: object) { return collections.get(view); }
