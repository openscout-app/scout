import { coolConversation, registryValues, retiredActorKeys } from "./registry.js";
import { createHash } from "node:crypto";
import { projectFlightRecord } from "@openscout/protocol";
import { stampAskContext, assertAskTrace } from "./ask-context.js";
import type {
  ActorIdentity,
  AgentDefinition,
  AgentEndpoint,
  CollaborationEvent,
  CollaborationRecord,
  ControlCommand,
  ControlEvent,
  ConversationBinding,
  ConversationDefinition,
  ConversationReadCursor,
  DeliveryIntent,
  DeliveryTargetKind,
  DeliveryTransport,
  FlightRecord,
  InvocationRequest,
  TracedInvocationRequest,
  MessageRecord,
  NodeDefinition,
  ScoutId,
} from "@openscout/protocol";
import {
  assertValidCollaborationEvent,
  assertValidCollaborationRecord,
} from "@openscout/protocol";

import { registrySubstanceChanged } from "./registry-liveness.js";
import { planMessageDeliveries, type DeliveryRoute } from "./planner.js";
import { captureMessageRecords, asyncMessageRecordView, readMessageRecord } from "./broker-message-records.js";
import {
  createRuntimeRegistrySnapshot,
  markRoutingRegistryVersion,
  markSessionNamesChanged,
  sameSessionIdentity,
  type RuntimeActorIdentity,
  type RuntimeAgentDefinition,
  type RuntimeRegistrySnapshot,
} from "./registry.js";
import type { ControlRuntime } from "./service.js";

const ENDPOINT_EVENT_PROMPT_INLINE_MAX_BYTES = 512;

function promptDigest(prompt: string): { sha256: string; bytes: number } {
  const bytes = Buffer.byteLength(prompt, "utf8");
  const sha256 = createHash("sha256").update(prompt, "utf8").digest("hex").slice(0, 16);
  return { sha256, bytes };
}

/**
 * Strip oversized static system prompts from emitted `agent.endpoint.upserted`
 * events while keeping the full endpoint intact in the live registry and
 * `agent_endpoints` table. Repeated endpoint state flips (e.g. isolated
 * scoutbot sessions) otherwise duplicate multi-kilobyte prompt text into both
 * SQLite `events` and `broker-journal.jsonl` on every transition.
 */
export function compactEndpointForEvent(endpoint: AgentEndpoint): AgentEndpoint {
  const metadata = endpoint.metadata;
  if (!metadata || typeof metadata !== "object") return endpoint;
  const rawSystemPrompt = typeof metadata.systemPrompt === "string" ? metadata.systemPrompt : null;
  const roleConfig = metadata.roleConfig && typeof metadata.roleConfig === "object" && !Array.isArray(metadata.roleConfig)
    ? metadata.roleConfig as Record<string, unknown>
    : null;
  const rawRolePrompt = roleConfig && typeof roleConfig.systemPrompt === "string" ? roleConfig.systemPrompt : null;
  const stripTopPrompt = rawSystemPrompt !== null && Buffer.byteLength(rawSystemPrompt, "utf8") > ENDPOINT_EVENT_PROMPT_INLINE_MAX_BYTES;
  const stripRolePrompt = rawRolePrompt !== null && Buffer.byteLength(rawRolePrompt, "utf8") > ENDPOINT_EVENT_PROMPT_INLINE_MAX_BYTES;
  if (!stripTopPrompt && !stripRolePrompt) return endpoint;

  const nextMetadata: Record<string, unknown> = { ...metadata };
  if (stripTopPrompt && rawSystemPrompt !== null) {
    delete nextMetadata.systemPrompt;
    const digest = promptDigest(rawSystemPrompt);
    nextMetadata.systemPromptSha256 = digest.sha256;
    nextMetadata.systemPromptBytes = digest.bytes;
  }
  if (stripRolePrompt && roleConfig && rawRolePrompt !== null) {
    const nextRoleConfig: Record<string, unknown> = { ...roleConfig };
    delete nextRoleConfig.systemPrompt;
    const digest = promptDigest(rawRolePrompt);
    nextRoleConfig.systemPromptSha256 = digest.sha256;
    nextRoleConfig.systemPromptBytes = digest.bytes;
    nextMetadata.roleConfig = nextRoleConfig;
  }
  return { ...endpoint, metadata: nextMetadata };
}

function createRuntimeId(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function toTargetKind(actor?: ActorIdentity): DeliveryTargetKind {
  if (!actor) return "participant";
  if (actor.kind === "agent") return "agent";
  if (actor.kind === "device") return "device";
  if (actor.kind === "bridge") return "bridge";
  return "participant";
}

function defaultTransportForActor(actor?: ActorIdentity): DeliveryTransport {
  if (!actor) return "local_socket";

  switch (actor.kind) {
    case "bridge":
      return "webhook";
    case "device":
      return "local_socket";
    case "agent":
      return "local_socket";
    default:
      return "local_socket";
  }
}

function endpointTransportRank(transport: AgentEndpoint["transport"]): number {
  switch (transport) {
    case "claude_channel":
      return 0;
    case "codex_app_server":
      return 1;
    case "claude_stream_json":
      return 2;
    case "tmux":
      return 3;
    case "local_socket":
      return 4;
    default:
      return 5;
  }
}

function shouldBridgeMessageToBinding(
  binding: ConversationBinding,
  message: MessageRecord,
): boolean {
  if (binding.platform !== "telegram") {
    return true;
  }

  const source = typeof message.metadata?.source === "string"
    ? String(message.metadata.source)
    : "";
  if (source === "telegram") {
    return false;
  }

  const outboundMode = typeof binding.metadata?.outboundMode === "string"
    ? String(binding.metadata.outboundMode)
    : "operator_only";
  const operatorId = typeof binding.metadata?.operatorId === "string"
    ? String(binding.metadata.operatorId)
    : "operator";
  const allowedActorIds = Array.isArray(binding.metadata?.allowedActorIds)
    ? binding.metadata.allowedActorIds.map((entry) => String(entry).trim()).filter(Boolean)
    : [];

  if (outboundMode === "all") {
    return true;
  }

  if (outboundMode === "allowlist") {
    return allowedActorIds.includes(message.actorId);
  }

  return message.actorId === operatorId;
}

function resolveBindingRoutes(
  bindings: ConversationBinding[],
  message: MessageRecord,
): DeliveryRoute[] {
  return bindings
    .filter((binding) => shouldBridgeMessageToBinding(binding, message))
    .map((binding) => ({
    targetId: binding.id,
    targetKind: "bridge",
    transport: binding.platform === "telegram"
      ? "telegram"
      : binding.platform === "discord"
        ? "discord"
        : "webhook",
    bindingId: binding.id,
    }));
}

function preferredEndpoint(endpoints: readonly AgentEndpoint[]): AgentEndpoint | undefined {
  let preferred: AgentEndpoint | undefined;
  let preferredRank = Number.POSITIVE_INFINITY;

  for (const endpoint of endpoints) {
    const rank = endpointTransportRank(endpoint.transport);
    if (!preferred || rank < preferredRank) {
      preferred = endpoint;
      preferredRank = rank;
    }
  }

  return preferred;
}

function stripInvocationOnlyFlightMetadata(
  metadata: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!metadata || !Object.hasOwn(metadata, "acceptedDeliveryReceipt")) {
    return metadata;
  }
  const { acceptedDeliveryReceipt: _receipt, ...rest } = metadata;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

export class InMemoryControlRuntime implements ControlRuntime {
  private readonly registry: RuntimeRegistrySnapshot;

  private readonly listeners = new Set<(event: ControlEvent) => void>();

  private readonly eventBuffer: ControlEvent[] = [];

  private readonly localNodeId?: ScoutId;

  private readonly endpointIdsByAgentId = new Map<ScoutId, Set<ScoutId>>();

  private readonly bindingIdsByConversationId = new Map<ScoutId, Set<ScoutId>>();

  private readonly counts = {
    actors: 0, agents: 0, endpoints: 0, bindings: 0, conversations: 0,
    flights: 0, invocations: 0, collaborationRecords: 0,
  };
  registryCounts() { return { ...this.counts }; }

  private readonly flightIdByInvocationId = new Map<ScoutId, ScoutId>();

  /**
   * Actor ids removed by an `actor.delete` tombstone. Presence in `actors`
   * alone cannot distinguish "deleted" from "never registered" — stale
   * whole-record conversation upserts would otherwise resurrect a deleted
   * actor's roster membership. Seeded at hydration from the journal's
   * retained tombstones; maintained live by deleteActor/upsertActor.
   */
  private readonly retiredActorIds: Set<ScoutId>;

  constructor(
    initial: Partial<RuntimeRegistrySnapshot> = {},
    options: { localNodeId?: ScoutId; retiredActorIds?: Iterable<ScoutId> } = {},
  ) {
    this.registry = createRuntimeRegistrySnapshot(initial);
    markSessionNamesChanged(this.registry);
    markRoutingRegistryVersion(this.registry);
    this.localNodeId = options.localNodeId;
    this.retiredActorIds = retiredActorKeys(this.registry.actors) ?? new Set();
    for (const actorId of options.retiredActorIds ?? []) {
      this.retiredActorIds.add(actorId);
    }
    for (const key of Object.keys(this.counts) as (keyof typeof this.counts)[]) {
      this.counts[key] = Object.keys(this.registry[key]).length;
    }
    this.rebuildIndexes();
  }

  /** Whether an `actor.delete` tombstone retired this id — until a fresh
   * actor (or agent) registration revives it. */
  isRetiredActor(actorId: ScoutId): boolean {
    return this.retiredActorIds.has(actorId);
  }

  /**
   * A shallow copy a caller may keep or change. Each call copies all 11
   * collections, so a read that only looks up or iterates once uses `peek()`.
   */
  snapshot(): RuntimeRegistrySnapshot {
    // Origins are normalized once, at hydration or insertion.
    return {
      nodes: { ...this.registry.nodes },
      actors: Object.fromEntries(Array.from(registryValues(this.registry.actors), row => [row.id, row])),
      agents: Object.fromEntries(Array.from(registryValues(this.registry.agents), row => [row.id, row])),
      endpoints: Object.fromEntries(Array.from(registryValues(this.registry.endpoints), row => [row.id, row])),
      conversations: Object.fromEntries(Array.from(registryValues(this.registry.conversations), row => [row.id, row])),
      bindings: { ...this.registry.bindings },
      messages: captureMessageRecords(this.registry.messages),
      readCursors: { ...this.registry.readCursors },
      invocations: { ...this.registry.invocations },
      flights: { ...this.registry.flights },
      collaborationRecords: { ...this.registry.collaborationRecords },
    };
  }

  /** Read-only synchronous routing view; versions invalidate derived indexes. */
  routingSnapshot(): RuntimeRegistrySnapshot {
    return this.registry;
  }

  // Internal fast-path access for broker internals. Callers must treat this as read-only.
  peek(): Readonly<RuntimeRegistrySnapshot> {
    return this.registry;
  }

  node(nodeId: ScoutId): NodeDefinition | undefined {
    return this.registry.nodes[nodeId];
  }

  agent(agentId: ScoutId): AgentDefinition | undefined {
    return this.registry.agents[agentId] ?? this.history?.getAgent?.(agentId);
  }

  actor(actorId: ScoutId): ActorIdentity | undefined {
    return this.registry.actors[actorId] ?? this.history?.getActor?.(actorId);
  }

  endpoint(endpointId: ScoutId): AgentEndpoint | undefined {
    return this.registry.endpoints[endpointId] ?? this.history?.getEndpoint?.(endpointId);
  }

  conversation(conversationId: ScoutId): ConversationDefinition | undefined {
    return this.registry.conversations[conversationId] ?? this.history?.getConversation(conversationId);
  }

  message(messageId: ScoutId): MessageRecord | undefined {
    return this.registry.messages[messageId] ?? this.history?.getMessage(messageId);
  }

  async readMessage(messageId: ScoutId, options?: {signal?:AbortSignal}): Promise<MessageRecord | undefined> {
    return await readMessageRecord(this.registry.messages, messageId, options) ?? this.history?.getMessage(messageId);
  }

  readCursor(conversationId: ScoutId, actorId: ScoutId) {
    return this.registry.readCursors[`${conversationId}\u0000${actorId}`] ?? this.history?.getReadCursor(conversationId, actorId);
  }

  collaborationRecord(recordId: ScoutId): CollaborationRecord | undefined {
    return this.registry.collaborationRecords[recordId] ?? this.history?.getCollaborationRecord(recordId);
  }

  private history?: Pick<import("./spine-broker-store.js").SpineBrokerStore,
    "getReadCursor" | "getMessage" | "getFlight" | "getCurrentFlightForInvocation" | "getInvocation" | "getConversation" | "getCollaborationRecord">
    & Partial<Pick<import("./spine-broker-store.js").SpineBrokerStore, "getActor" | "getAgent" | "getEndpoint">>;

  attachHistory(history: NonNullable<InMemoryControlRuntime["history"]>): void { this.history = history; }

  rememberInvocation(invocation: InvocationRequest): void {
    if (!Object.hasOwn(this.registry.invocations, invocation.id)) this.counts.invocations++;
    this.registry.invocations[invocation.id] = invocation.origin ? invocation : { ...invocation, origin: { source: "unknown" } };
  }

  flight(flightId: ScoutId): FlightRecord | undefined {
    return this.registry.flights[flightId] ?? this.history?.getFlight(flightId);
  }

  invocation(invocationId: ScoutId): InvocationRequest | undefined {
    return this.registry.invocations[invocationId] ?? this.history?.getInvocation(invocationId);
  }

  flightForInvocation(invocationId: ScoutId): FlightRecord | undefined {
    const flightId = this.flightIdByInvocationId.get(invocationId);
    return flightId ? this.registry.flights[flightId] : this.history?.getCurrentFlightForInvocation(invocationId);
  }

  bindingsForConversation(conversationId: ScoutId): ConversationBinding[] {
    const bindingIds = this.bindingIdsByConversationId.get(conversationId);
    if (!bindingIds) {
      return [];
    }

    const bindings: ConversationBinding[] = [];
    for (const bindingId of bindingIds) {
      const binding = this.registry.bindings[bindingId];
      if (binding) {
        bindings.push(binding);
      }
    }

    return bindings;
  }

  endpointsForAgent(
    agentId: ScoutId,
    options: {
      includeOffline?: boolean;
      nodeId?: ScoutId;
      harness?: AgentEndpoint["harness"];
    } = {},
  ): AgentEndpoint[] {
    const endpointIds = this.endpointIdsByAgentId.get(agentId);
    if (!endpointIds) {
      return [];
    }

    const endpoints: AgentEndpoint[] = [];
    for (const endpointId of endpointIds) {
      const endpoint = this.registry.endpoints[endpointId];
      if (!endpoint) continue;
      if (!options.includeOffline && endpoint.state === "offline") continue;
      if (options.nodeId && endpoint.nodeId !== options.nodeId) continue;
      if (options.harness && endpoint.harness !== options.harness) continue;
      endpoints.push(endpoint);
    }

    return endpoints;
  }

  recentEvents(limit = 100): ControlEvent[] {
    return this.eventBuffer.slice(-limit);
  }

  subscribe(listener: (event: ControlEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async dispatch(command: ControlCommand): Promise<void> {
    switch (command.kind) {
      case "node.upsert":
        await this.upsertNode(command.node);
        return;
      case "actor.upsert":
        await this.upsertActor(command.actor);
        return;
      case "agent.upsert":
        await this.upsertAgent(command.agent);
        return;
      case "agent.endpoint.upsert":
        await this.upsertEndpoint(command.endpoint);
        return;
      case "conversation.upsert":
        await this.upsertConversation(command.conversation);
        return;
      case "binding.upsert":
        await this.upsertBinding(command.binding);
        return;
      case "collaboration.upsert":
        await this.upsertCollaboration(command.record);
        return;
      case "collaboration.event.append":
        await this.appendCollaborationEvent(command.event);
        return;
      case "conversation.post":
        await this.postMessage(command.message);
        return;
      case "agent.invoke":
        await this.invokeAgent(command.invocation);
        return;
      case "agent.ensure_awake":
        this.emit({
          id: createRuntimeId("evt"),
          kind: "flight.updated",
          ts: Date.now(),
          actorId: command.requesterId,
          nodeId: this.localNodeId,
          payload: {
            flight: {
              id: createRuntimeId("flt"),
              invocationId: command.agentId,
              requesterId: command.requesterId,
              targetAgentId: command.agentId,
              state: "waking",
              summary: command.reason,
            },
          },
        });
        return;
      case "stream.subscribe":
        return;
      case "channel.member.remove":
      case "channel.invite.create":
      case "channel.invite.revoke":
      case "channel.invite.redeem":
        // Invitation writes are a read-modify-write of one channel's
        // invitation set and must stay inside the durable broker's serialized
        // command queue. This in-memory registry has no durable conversation
        // writer, so routing one here would silently drop a concurrent write
        // rather than fail.
        throw new Error(
          `${command.kind} must be executed by the durable broker command service, not the in-memory registry.`,
        );
      default: {
        const exhaustive: never = command;
        return exhaustive;
      }
    }
  }

  async upsertNode(node: NodeDefinition): Promise<void> {
    const changed = registrySubstanceChanged("node", this.registry.nodes[node.id], node);
    this.registry.nodes[node.id] = node;
    markRoutingRegistryVersion(this.registry);
    if (!changed) return;
    this.emit({
      id: createRuntimeId("evt"),
      kind: "node.upserted",
      ts: Date.now(),
      actorId: node.id,
      nodeId: node.id,
      payload: { node },
    });
  }

  async upsertActor(actor: RuntimeActorIdentity): Promise<void> {
    const previous = this.registry.actors[actor.id];
    // Re-registration revives the identity — clear the tombstone.
    this.retiredActorIds.delete(actor.id);
    if (!Object.hasOwn(this.registry.actors, actor.id)) this.counts.actors++;
    this.registry.actors[actor.id] = {
      id: actor.id,
      kind: actor.kind,
      displayName: actor.displayName,
      handle: actor.handle,
      labels: actor.labels,
      metadata: actor.metadata,
      // First-registration stamp: preserved across re-upserts and replay,
      // retention's last-resort age evidence.
      createdAt: actor.createdAt ?? this.registry.actors[actor.id]?.createdAt ?? Date.now(),
    };
    markRoutingRegistryVersion(this.registry);
    if (!registrySubstanceChanged("actor", previous, this.registry.actors[actor.id]!)) return;
    this.emit({
      id: createRuntimeId("evt"),
      kind: "actor.registered",
      ts: Date.now(),
      actorId: actor.id,
      nodeId: this.localNodeId,
      payload: { actor },
    });
  }

  async upsertAgent(agent: RuntimeAgentDefinition): Promise<void> {
    const changed = registrySubstanceChanged("agent", this.registry.agents[agent.id], agent);
    // Agent registration synthesizes the actor identity — it revives the id.
    this.retiredActorIds.delete(agent.id);
    if (!this.registry.actors[agent.id]) {
      if (!Object.hasOwn(this.registry.actors, agent.id)) this.counts.actors++;
      this.registry.actors[agent.id] = {
        id: agent.id,
        kind: agent.kind,
        displayName: agent.displayName,
        handle: agent.handle,
        labels: agent.labels,
        metadata: agent.metadata,
        createdAt: agent.createdAt ?? Date.now(),
      };
    }
    if (!Object.hasOwn(this.registry.agents, agent.id)) this.counts.agents++;
    this.registry.agents[agent.id] = agent;
    markRoutingRegistryVersion(this.registry);
    if (!changed) return;
    this.emit({
      id: createRuntimeId("evt"),
      kind: "agent.registered",
      ts: Date.now(),
      actorId: agent.id,
      nodeId: agent.authorityNodeId,
      payload: { agent },
    });
  }

  /**
   * Upsert an agent using only identity fields. Used for external harnesses
   * (SCO-016) where the full AgentDefinition fields are not available.
   */
  upsertAgentIdentity(input: {
    id: string;
    displayName: string;
    handle: string;
    selector?: string;
    labels?: string[];
    authorityNodeId: string;
    metadata?: Record<string, unknown>;
  }): void {
    // Identity-only registration synthesizes the actor — it revives the id.
    this.retiredActorIds.delete(input.id);
    if (!this.registry.actors[input.id]) {
      if (!Object.hasOwn(this.registry.actors, input.id)) this.counts.actors++;
      this.registry.actors[input.id] = {
        id: input.id,
        kind: "agent" as const,
        displayName: input.displayName,
        handle: input.handle,
        labels: input.labels,
        metadata: input.metadata,
        createdAt: Date.now(),
      };
    }
    const partial: AgentDefinition = {
      id: input.id,
      definitionId: input.id as ScoutId,
      kind: "agent",
      authorityNodeId: input.authorityNodeId as ScoutId,
      displayName: input.displayName,
      handle: input.handle,
      labels: input.labels,
      selector: input.selector,
      agentClass: "general" as const,
      capabilities: [],
      wakePolicy: "on_demand" as const,
      homeNodeId: input.authorityNodeId as ScoutId,
      advertiseScope: "local" as const,
      metadata: input.metadata,
    };
    const changed = registrySubstanceChanged("agent", this.registry.agents[input.id], partial);
    if (!Object.hasOwn(this.registry.agents, input.id)) this.counts.agents++;
    this.registry.agents[input.id] = partial;
    markRoutingRegistryVersion(this.registry);
    if (!changed) return;
    this.emit({
      id: createRuntimeId("evt"),
      kind: "agent.registered",
      ts: Date.now(),
      actorId: input.id,
      nodeId: input.authorityNodeId,
      payload: { agent: partial },
    });
  }

  async upsertEndpoint(endpoint: AgentEndpoint): Promise<void> {
    const previous = this.registry.endpoints[endpoint.id];
    if (previous) {
      this.unindexEndpoint(previous);
    }
    if (!Object.hasOwn(this.registry.endpoints, endpoint.id)) this.counts.endpoints++;
    if (!sameSessionIdentity(previous, endpoint)) markSessionNamesChanged(this.registry);
    this.registry.endpoints[endpoint.id] = endpoint;
    markRoutingRegistryVersion(this.registry);
    this.indexEndpoint(endpoint);
    if (!registrySubstanceChanged("endpoint", previous, endpoint)) return;
    this.emit({
      id: createRuntimeId("evt"),
      kind: "agent.endpoint.upserted",
      ts: Date.now(),
      actorId: endpoint.agentId,
      nodeId: endpoint.nodeId,
      payload: { endpoint: compactEndpointForEvent(endpoint) },
    });
  }

  refreshEndpointSilently(endpoint: AgentEndpoint): void {
    const previous = this.registry.endpoints[endpoint.id];
    if (previous && previous.agentId !== endpoint.agentId) {
      this.unindexEndpoint(previous);
    }
    if (!Object.hasOwn(this.registry.endpoints, endpoint.id)) this.counts.endpoints++;
    if (!sameSessionIdentity(previous, endpoint)) markSessionNamesChanged(this.registry);
    this.registry.endpoints[endpoint.id] = endpoint;
    markRoutingRegistryVersion(this.registry);
    if (!previous || previous.agentId !== endpoint.agentId) {
      this.indexEndpoint(endpoint);
    }
  }

  deleteEndpoint(id: string): void {
    const endpoint = this.registry.endpoints[id];
    if (!endpoint) return;
    this.unindexEndpoint(endpoint);
    this.counts.endpoints--;
    delete this.registry.endpoints[id];
    markSessionNamesChanged(this.registry);
    markRoutingRegistryVersion(this.registry);
    this.emit({
      id: createRuntimeId("evt"),
      kind: "agent.endpoint.deleted",
      ts: Date.now(),
      actorId: endpoint.agentId,
      nodeId: endpoint.nodeId,
      payload: { endpointId: id },
    });
  }

  deleteAgent(id: string): void {
    // Endpoints ride along with their agent. Idempotent: an endpoint delete
    // journaled ahead of the agent delete may already have removed them.
    const endpointIds = this.endpointIdsByAgentId.get(id);
    if (endpointIds) {
      for (const endpointId of [...endpointIds]) {
        this.deleteEndpoint(endpointId);
      }
    }
    if (!this.registry.agents[id]) return;
    this.counts.agents--;
    delete this.registry.agents[id];
    markRoutingRegistryVersion(this.registry);
    // No agent.deleted control-event kind exists; endpoint.deleted per endpoint
    // above is the only wire signal. Subscribers reconcile via snapshot diff.
  }

  deleteActor(id: string): void {
    // Mark even when the row is already gone — the tombstone is the fact.
    this.retiredActorIds.add(id);
    if (!this.registry.actors[id]) return;
    this.counts.actors--;
    delete this.registry.actors[id];
    markRoutingRegistryVersion(this.registry);
  }

  /**
   * Evict specified record ids from the in-memory working cache without
   * emitting semantic delete tombstones.
   */
  applyHistoryRotation(evicted: {
    conversationIds?: Iterable<string>;
    collaborationIds?: Iterable<string>;
    messageIds: Iterable<string>;
    invocationIds: Iterable<string>;
    flightIds: Iterable<string>;
  }): void {
    const flightIds = new Set(evicted.flightIds);
    for (const id of evicted.messageIds) delete this.registry.messages[id];
    const remove = (key: keyof typeof this.counts, ids: Iterable<string>) => {
      for (const id of ids) {
        if (!Object.hasOwn(this.registry[key], id)) continue;
        if (key === "collaborationRecords" && this.registry.collaborationRecords[id]?.kind === "work_item") {
          markSessionNamesChanged(this.registry);
        }
        delete this.registry[key][id];
        this.counts[key]--;
      }
    };
    remove("invocations", evicted.invocationIds);
    remove("flights", flightIds);
    remove("collaborationRecords", evicted.collaborationIds ?? []);
    const conversations = new Set(evicted.conversationIds);
    if (conversations.size) {
      for (const id of conversations) {
        if (!coolConversation(this.registry.conversations, id)) remove("conversations", [id]);
      }
      for (const [key, cursor] of Object.entries(this.registry.readCursors)) {
        if (conversations.has(cursor.conversationId)) delete this.registry.readCursors[key];
      }
    }
    if (flightIds.size > 0) {
      for (const [invocationId, flightId] of this.flightIdByInvocationId) {
        if (flightIds.has(flightId)) {
          this.flightIdByInvocationId.delete(invocationId);
        }
      }
    }
  }

  async upsertConversation(conversation: ConversationDefinition): Promise<void> {
    // Conversations predate timestamp stamping; backfill createdAt/updatedAt
    // (via metadata, which the snapshot incremental filter reads) so every
    // stored record stays visible to `?since=` snapshot queries.
    const metadata = conversation.metadata as Record<string, unknown> | undefined;
    if (typeof metadata?.createdAt !== "number" || typeof metadata?.updatedAt !== "number") {
      const now = Date.now();
      conversation = {
        ...conversation,
        metadata: {
          ...metadata,
          createdAt: typeof metadata?.createdAt === "number" ? metadata.createdAt : now,
          updatedAt: now,
        },
      };
    }
    if (!Object.hasOwn(this.registry.conversations, conversation.id)) this.counts.conversations++;
    this.registry.conversations[conversation.id] = conversation;
    this.emit({
      id: createRuntimeId("evt"),
      kind: "conversation.upserted",
      ts: Date.now(),
      actorId: "system",
      nodeId: conversation.authorityNodeId,
      payload: { conversation },
    });
  }

  async upsertBinding(binding: ConversationBinding): Promise<void> {
    const previous = this.registry.bindings[binding.id];
    if (previous) {
      this.unindexBinding(previous);
    }
    if (!Object.hasOwn(this.registry.bindings, binding.id)) this.counts.bindings++;
    this.registry.bindings[binding.id] = binding;
    this.indexBinding(binding);
    this.emit({
      id: createRuntimeId("evt"),
      kind: "binding.upserted",
      ts: Date.now(),
      actorId: "system",
      nodeId: this.localNodeId,
      payload: { binding },
    });
  }

  async upsertCollaboration(record: CollaborationRecord): Promise<void> {
    assertValidCollaborationRecord(record);
    if (!Object.hasOwn(this.registry.collaborationRecords, record.id)) this.counts.collaborationRecords++;
    if (record.kind === "work_item" || this.registry.collaborationRecords[record.id]?.kind === "work_item") {
      markSessionNamesChanged(this.registry);
    }
    this.registry.collaborationRecords[record.id] = record;
    this.emit({
      id: createRuntimeId("evt"),
      kind: "collaboration.upserted",
      ts: Date.now(),
      actorId: record.createdById,
      nodeId: this.localNodeId,
      payload: { record },
    });
  }

  async appendCollaborationEvent(event: CollaborationEvent): Promise<void> {
    const record = this.collaborationRecord(event.recordId);
    if (!record) {
      throw new Error(`unknown collaboration record: ${event.recordId}`);
    }

    assertValidCollaborationEvent(event, record);
    this.emit({
      id: createRuntimeId("evt"),
      kind: "collaboration.event.appended",
      ts: Date.now(),
      actorId: event.actorId,
      nodeId: this.localNodeId,
      payload: { event },
    });
  }

  async upsertFlight(flight: FlightRecord, options: { preserveCurrent?: boolean } = {}): Promise<void> {
    flight = projectFlightRecord(flight);
    const previous = this.registry.flights[flight.id];
    if (!options.preserveCurrent && previous && this.flightIdByInvocationId.get(previous.invocationId) === previous.id) {
      this.flightIdByInvocationId.delete(previous.invocationId);
    }
    if (!Object.hasOwn(this.registry.flights, flight.id)) this.counts.flights++;
    this.registry.flights[flight.id] = flight;
    if (!options.preserveCurrent) this.flightIdByInvocationId.set(flight.invocationId, flight.id);
    this.emit({
      id: createRuntimeId("evt"),
      kind: "flight.updated",
      ts: Date.now(),
      actorId: flight.requesterId,
      nodeId: this.localNodeId,
      payload: { flight },
    });
  }

  async postMessage(
    message: MessageRecord,
    options: { localOnly?: boolean } = {},
  ): Promise<DeliveryIntent[]> {
    const deliveries = this.planMessage(message, options);
    await this.commitMessage(message, deliveries);
    return deliveries;
  }

  planMessage(
    message: MessageRecord,
    options: { localOnly?: boolean } = {},
  ): DeliveryIntent[] {
    const conversation = this.conversation(message.conversationId);
    if (!conversation) {
      throw new Error(`unknown conversation: ${message.conversationId}`);
    }

    const bindingRoutes = resolveBindingRoutes(
      this.bindingsForConversation(conversation.id),
      message,
    );
    const plannedParticipantRoutes = this.resolveParticipantRoutes(conversation.participantIds);
    const participantRoutes = options.localOnly
      ? plannedParticipantRoutes.filter((route) => !route.nodeId || route.nodeId === this.localNodeId)
      : plannedParticipantRoutes;
    const deliveries = planMessageDeliveries({
      localNodeId: this.localNodeId,
      message,
      conversation,
      participantRoutes,
      bindingRoutes: options.localOnly ? [] : bindingRoutes,
    });

    return deliveries;
  }

  async correctMessage(message: MessageRecord): Promise<void> {
    if (!asyncMessageRecordView(this.registry.messages)) this.registry.messages[message.id] = message;
    this.emit({ id: createRuntimeId("evt"), kind: "message.corrected", ts: Date.now(), actorId: message.actorId,
      nodeId: message.originNodeId, payload: { message } });
  }

  async commitMessage(
    message: MessageRecord,
    deliveries: DeliveryIntent[],
  ): Promise<void> {
    if(!asyncMessageRecordView(this.registry.messages))this.registry.messages[message.id] = message;

    this.emit({
      id: createRuntimeId("evt"),
      kind: "message.posted",
      ts: Date.now(),
      actorId: message.actorId,
      nodeId: message.originNodeId,
      payload: { message },
    });

    for (const delivery of deliveries) {
      this.emit({
        id: createRuntimeId("evt"),
        kind: "delivery.planned",
        ts: Date.now(),
        actorId: message.actorId,
        nodeId: message.originNodeId,
        payload: { delivery },
      });
    }
  }

  async upsertReadCursor(cursor: ConversationReadCursor): Promise<void> {
    this.registry.readCursors[`${cursor.conversationId}\u0000${cursor.actorId}`] = cursor;
    this.emit({
      id: createRuntimeId("evt"),
      kind: "conversation.read_cursor.updated",
      ts: Date.now(),
      actorId: cursor.actorId,
      nodeId: cursor.readerNodeId ?? this.localNodeId,
      payload: { cursor },
    });
  }

  async invokeAgent(invocation: InvocationRequest, context: { observedEndpointId?: string } = {}): Promise<FlightRecord> {
    stampAskContext(invocation, this.registry, this.localNodeId, context.observedEndpointId);
    const flight = this.planInvocation(invocation);
    await this.commitInvocation(invocation, flight);
    return flight;
  }

  planInvocation(invocation: TracedInvocationRequest): FlightRecord {
    assertAskTrace(invocation.trace);
    const targetAgent = this.registry.agents[invocation.targetAgentId];
    const targetActor = this.registry.actors[invocation.targetAgentId] ?? targetAgent;
    if (!targetActor) {
      throw new Error(`unknown target actor: ${invocation.targetAgentId}`);
    }
    const targetNodeId = targetAgent?.authorityNodeId ?? invocation.targetNodeId ?? this.localNodeId;
    const targetDisplayName = targetActor.displayName || invocation.targetAgentId;

    const targetEndpoints = this.endpointsForAgent(
      invocation.targetAgentId,
      {
        nodeId: targetNodeId,
        harness: invocation.execution?.harness,
      },
    );
    const isLocalAuthority = !this.localNodeId || !targetNodeId || targetNodeId === this.localNodeId;
    const startedAt = Date.now();

    let state: FlightRecord["state"] = invocation.ensureAwake ? "waking" : "queued";
    let summary: string | undefined;
    let error: string | undefined;
    let completedAt: number | undefined;

    if (isLocalAuthority) {
      if (targetEndpoints.length == 0) {
        state = invocation.ensureAwake ? "waking" : "queued";
        summary = invocation.ensureAwake
          ? (invocation.execution?.harness
              ? `${targetDisplayName} waking on ${invocation.execution.harness}.`
              : `${targetDisplayName} waking.`)
          : `Message stored for ${targetDisplayName}. Will deliver when online.`;
      } else {
        state = "queued";
        summary = `${targetDisplayName} queued for local execution.`;
      }
    }

    const flight: FlightRecord = {
      id: createRuntimeId("flt"),
      invocationId: invocation.id,
      requesterId: invocation.requesterId,
      targetAgentId: invocation.targetAgentId,
      state,
      summary,
      error,
      startedAt,
      completedAt,
      labels: invocation.labels,
      metadata: stripInvocationOnlyFlightMetadata(invocation.metadata),
    };

    return flight;
  }

  async commitInvocation(
    invocation: InvocationRequest,
    flight: FlightRecord,
  ): Promise<void> {
    flight = projectFlightRecord(flight);
    const previous = this.registry.flights[flight.id];
    if (previous && this.flightIdByInvocationId.get(previous.invocationId) === previous.id) {
      this.flightIdByInvocationId.delete(previous.invocationId);
    }
    this.rememberInvocation(invocation);
    if (!Object.hasOwn(this.registry.flights, flight.id)) this.counts.flights++;
    this.registry.flights[flight.id] = flight;
    this.flightIdByInvocationId.set(flight.invocationId, flight.id);

    const targetAgent = this.registry.agents[invocation.targetAgentId];
    const targetEndpoint = preferredEndpoint(this.endpointsForAgent(invocation.targetAgentId));

    this.emit({
      id: createRuntimeId("evt"),
      kind: "invocation.requested",
      ts: Date.now(),
      actorId: invocation.requesterId,
      nodeId: invocation.requesterNodeId,
      payload: { invocation },
    });

    this.emit({
      id: createRuntimeId("evt"),
      kind: "flight.updated",
      ts: Date.now(),
      actorId: invocation.requesterId,
      nodeId: targetAgent?.authorityNodeId ?? targetEndpoint?.nodeId,
      payload: { flight },
    });
  }

  private rebuildIndexes(): void {
    for (const endpoint of registryValues(this.registry.endpoints)) {
      this.indexEndpoint(endpoint);
    }
    for (const binding of Object.values(this.registry.bindings)) {
      this.indexBinding(binding);
    }
    for (const flight of Object.values(this.registry.flights)) {
      this.flightIdByInvocationId.set(flight.invocationId, flight.id);
    }
  }

  private indexEndpoint(endpoint: AgentEndpoint): void {
    this.addIndexedId(this.endpointIdsByAgentId, endpoint.agentId, endpoint.id);
  }

  private unindexEndpoint(endpoint: AgentEndpoint): void {
    this.removeIndexedId(this.endpointIdsByAgentId, endpoint.agentId, endpoint.id);
  }

  private indexBinding(binding: ConversationBinding): void {
    this.addIndexedId(this.bindingIdsByConversationId, binding.conversationId, binding.id);
  }

  private unindexBinding(binding: ConversationBinding): void {
    this.removeIndexedId(this.bindingIdsByConversationId, binding.conversationId, binding.id);
  }

  private addIndexedId(index: Map<ScoutId, Set<ScoutId>>, key: ScoutId, value: ScoutId): void {
    const ids = index.get(key) ?? new Set<ScoutId>();
    ids.add(value);
    index.set(key, ids);
  }

  private removeIndexedId(index: Map<ScoutId, Set<ScoutId>>, key: ScoutId, value: ScoutId): void {
    const ids = index.get(key);
    if (!ids) {
      return;
    }

    ids.delete(value);
    if (ids.size === 0) {
      index.delete(key);
    }
  }

  private resolveParticipantRoutes(participantIds: ScoutId[]): DeliveryRoute[] {
    const routes: DeliveryRoute[] = [];

    for (const participantId of participantIds) {
      const actor = this.registry.actors[participantId];
      const agent = this.registry.agents[participantId];
      const targetIdentity = actor ?? agent;
      const endpoints = this.endpointsForAgent(participantId);
      const endpoint = preferredEndpoint(endpoints);

      if (!endpoint) {
        if (agent?.authorityNodeId && agent.authorityNodeId !== this.localNodeId) {
          routes.push({
            targetId: participantId,
            nodeId: agent.authorityNodeId,
            targetKind: toTargetKind(targetIdentity),
            transport: defaultTransportForActor(targetIdentity),
            speechEnabled: false,
          });
        } else if (agent) {
          routes.push({
            targetId: participantId,
            nodeId: agent.authorityNodeId ?? this.localNodeId,
            targetKind: toTargetKind(targetIdentity),
            transport: defaultTransportForActor(targetIdentity),
            speechEnabled: false,
          });
        }

        continue;
      }

      routes.push({
        targetId: participantId,
        nodeId: endpoint.nodeId ?? agent?.authorityNodeId,
        targetKind: toTargetKind(targetIdentity),
        transport: endpoint.transport ?? defaultTransportForActor(targetIdentity),
        speechEnabled: Boolean(
          actor?.kind === "device"
          || endpoints.some((candidate) => candidate.transport === "local_socket" || candidate.transport === "websocket"),
        ),
      });
    }

    return routes;
  }

  private emit(event: ControlEvent): void {
    this.eventBuffer.push(event);
    if (this.eventBuffer.length > 500) {
      this.eventBuffer.shift();
    }
    for (const listener of this.listeners) {
      listener(event);
    }
  }
}

export function createInMemoryControlRuntime(
  initial: Partial<RuntimeRegistrySnapshot> = {},
  options: { localNodeId?: ScoutId; retiredActorIds?: Iterable<ScoutId> } = {},
): InMemoryControlRuntime {
  return new InMemoryControlRuntime(initial, options);
}
