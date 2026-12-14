import type {
  AgentEndpoint,
  CollaborationEvent,
  CollaborationRecord,
  ConversationDefinition,
  DeliveryAttempt,
  DeliveryIntent,
  DurableAction,
  FlightRecord,
  InvocationRequest,
  MessageRecord,
  NodeDefinition,
  ScoutDispatchRecord,
  ThreadEventEnvelope,
  ThreadSnapshot,
} from "@openscout/protocol";

import type { BrokerInvocationDispatchJob } from "./broker-dispatch-job.js";
import { newestWorkFlight } from "./broker-failed-work.js";
import { matchesPendingInvocationResultReply, pendingInvocationResultReply } from "./broker-invocation-result-delivery-service.js";
import { matchesPendingTerminalReport, pendingTerminalReport } from "./broker-terminal-report-delivery-service.js";
import {
  normalizeBrokerJournalEntries,
  type BrokerCommittedEntryPublisher,
  type BrokerDurableCommitOptions,
  type BrokerJournalEntry,
  type BrokerThreadEventPublisher,
} from "./broker-mutations.js";
import {
  createRuntimeRegistrySnapshot,
  type RuntimeActorIdentity,
  type RuntimeAgentDefinition,
  type RuntimeRegistrySnapshot,
} from "./registry.js";
import { applyAuxEntryToSqlite, isAuxBrokerEntry } from "./spine/legacy-migrator.js";
import type { SpineKernel } from "./spine/index.js";
import {
  SPINE_MAX_LIMIT,
  SPINE_MAX_PAGE_BYTES,
  type SpineCollection,
  type SpineRecordObject,
} from "./spine/types.js";
import type { ActivityItem, SQLiteControlPlaneStore } from "./sqlite-store.js";

const ACTIVE_FLIGHT_STATES = ["queued", "waking", "running", "waiting"] as const;
const PENDING_DELIVERY_STATUSES = ["pending", "accepted", "deferred", "leased", "peer_acked"] as const;
const MAX_HYDRATED_CONVERSATIONS = 2_000;
const MAX_HYDRATED_RECENT_FLIGHTS = 200;
const MAX_HYDRATED_RECENT_INVOCATIONS = 200;

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function spineRecordToNode(record: SpineRecordObject): NodeDefinition {
  return record as unknown as NodeDefinition;
}

function spineRecordToActorAndAgent(
  record: SpineRecordObject,
): { actor?: RuntimeActorIdentity; agent?: RuntimeAgentDefinition } {
  const legacyActor = isRecordObject(record._legacyActor)
    ? (record._legacyActor as unknown as RuntimeActorIdentity)
    : undefined;
  const legacyAgent = isRecordObject(record._legacyAgent)
    ? (record._legacyAgent as unknown as RuntimeAgentDefinition)
    : undefined;
  if (legacyActor || legacyAgent) {
    return { actor: legacyActor, agent: legacyAgent };
  }
  const kind = typeof record.kind === "string" ? record.kind : "agent";
  const base = { ...record };
  delete base._legacyActor;
  delete base._legacyAgent;
  if (kind === "agent") {
    return { agent: base as unknown as RuntimeAgentDefinition };
  }
  return { actor: base as unknown as RuntimeActorIdentity };
}

function spineRecordToEndpoint(record: SpineRecordObject): AgentEndpoint {
  const agentId = typeof record.agentId === "string"
    ? record.agentId
    : typeof record.actorId === "string"
      ? record.actorId
      : "";
  return {
    ...(record as unknown as AgentEndpoint),
    agentId,
  };
}

function spineRecordToConversation(record: SpineRecordObject): ConversationDefinition {
  const copy: Record<string, unknown> = { ...record };
  delete copy.lastSeq;
  delete copy.lastMessageId;
  delete copy.lastMessageAt;
  delete copy.messageCount;
  delete copy.previewText;
  return copy as unknown as ConversationDefinition;
}

function spineRecordToMessage(record: SpineRecordObject): MessageRecord {
  const copy: Record<string, unknown> = { ...record };
  delete copy.seq;
  return copy as unknown as MessageRecord;
}

function spineRecordToInvocation(record: SpineRecordObject): InvocationRequest {
  return record as unknown as InvocationRequest;
}

function spineRecordToFlight(record: SpineRecordObject): FlightRecord {
  return record as unknown as FlightRecord;
}

function spineRecordToDelivery(record: SpineRecordObject): DeliveryIntent {
  return record as unknown as DeliveryIntent;
}

export type SpineBrokerStoreOptions = {
  kernel: SpineKernel;
  aux: SQLiteControlPlaneStore | null;
  threadEvents?: BrokerThreadEventPublisher;
  afterRuntime?: () => Promise<void>;
  eventPublisher?: BrokerCommittedEntryPublisher;
};

/**
 * Direct synchronous broker persistence store backed by Spine (`spine.sqlite`)
 * for core control-plane entities and slim aux SQLite (`control-plane.sqlite`)
 * for auxiliary operational tables.
 *
 * Eliminates `FileBackedBrokerJournal` full-history RAM loading and
 * `WorkerSQLiteProjection` background replay.
 */
export class SpineBrokerStore {
  private readonly mirror;
  private durableWriteQueue = Promise.resolve();

  constructor(private readonly options: SpineBrokerStoreOptions) {
    this.options.aux?.enableAuxMode();
    this.mirror = options.kernel.createShadowMirror();
  }

  get kernel(): SpineKernel {
    return this.options.kernel;
  }

  get aux(): SQLiteControlPlaneStore | null {
    return this.options.aux;
  }

  private listCollectionPages(
    collection: SpineCollection,
    filter: Record<string, unknown> = {},
    maxItems = Number.POSITIVE_INFINITY,
  ): SpineRecordObject[] {
    const out: SpineRecordObject[] = [];
    let before: string | undefined;
    while (out.length < maxItems) {
      const remaining = maxItems - out.length;
      const limit = Number.isFinite(remaining) ? Math.min(SPINE_MAX_LIMIT, remaining) : SPINE_MAX_LIMIT;
      let page;
      try {
        page = this.options.kernel.reader.list(collection, filter, {
          limit,
          before,
          maxBytes: SPINE_MAX_PAGE_BYTES,
        });
      } catch {
        break;
      }
      if (page.items.length === 0) break;
      out.push(...page.items);
      if (!page.hasMore || !page.nextCursor) break;
      before = page.nextCursor;
    }
    return out;
  }

  /**
   * Hydrate only the small live working set needed for fast in-process routing
   * (nodes, actors/agents, endpoints, bindings, recent conversations, active/recent
   * flights & invocations, pending deliveries) with ZERO historical messages in RAM.
   */
  hydrateWorkingSnapshot(): RuntimeRegistrySnapshot {
    const snapshot = createRuntimeRegistrySnapshot();

    for (const row of this.listCollectionPages("node")) {
      const node = spineRecordToNode(row);
      if (node.id) snapshot.nodes[node.id] = node;
    }

    for (const row of this.listCollectionPages("actor")) {
      const { actor, agent } = spineRecordToActorAndAgent(row);
      if (actor?.id) snapshot.actors[actor.id] = actor;
      if (agent?.id) snapshot.agents[agent.id] = agent;
    }

    for (const row of this.listCollectionPages("endpoint")) {
      const endpoint = spineRecordToEndpoint(row);
      if (endpoint.id) snapshot.endpoints[endpoint.id] = endpoint;
    }

    for (const binding of this.options.aux?.listBindings() ?? []) {
      snapshot.bindings[binding.id] = binding;
    }

    for (const row of this.listCollectionPages("conversation", {}, MAX_HYDRATED_CONVERSATIONS)) {
      const conv = spineRecordToConversation(row);
      if (conv.id) snapshot.conversations[conv.id] = conv;
    }

    const hydratedInvocationIds = new Set<string>();
    for (const state of ACTIVE_FLIGHT_STATES) {
      for (const row of this.listCollectionPages("flight", { state })) {
        const flight = spineRecordToFlight(row);
        if (flight.id) {
          snapshot.flights[flight.id] = flight;
          if (flight.invocationId) hydratedInvocationIds.add(flight.invocationId);
        }
      }
    }
    for (const row of this.listCollectionPages("flight", {}, MAX_HYDRATED_RECENT_FLIGHTS)) {
      const flight = spineRecordToFlight(row);
      if (flight.id && !snapshot.flights[flight.id]) {
        snapshot.flights[flight.id] = flight;
        if (flight.invocationId) hydratedInvocationIds.add(flight.invocationId);
      }
    }

    for (const invId of hydratedInvocationIds) {
      const inv = this.getInvocation(invId);
      if (inv) snapshot.invocations[inv.id] = inv;
    }
    for (const row of this.listCollectionPages("invocation", {}, MAX_HYDRATED_RECENT_INVOCATIONS)) {
      const inv = spineRecordToInvocation(row);
      if (inv.id && !snapshot.invocations[inv.id]) {
        snapshot.invocations[inv.id] = inv;
      }
    }

    return snapshot;
  }

  readonly runWrite = <T>(work: () => Promise<T>): Promise<T> => {
    const next = this.durableWriteQueue.then(work, work);
    this.durableWriteQueue = next.then(() => undefined, () => undefined);
    return next;
  };

  readonly commitEntries = async (
    entriesInput: BrokerJournalEntry | BrokerJournalEntry[],
    applyRuntime: (entries: BrokerJournalEntry[]) => Promise<void>,
    _options: BrokerDurableCommitOptions = {},
  ): Promise<BrokerJournalEntry[]> => {
    const entries = normalizeBrokerJournalEntries(entriesInput);
    if (entries.length === 0) {
      return [];
    }

    const spineEntries: BrokerJournalEntry[] = [];
    const auxEntries: BrokerJournalEntry[] = [];
    for (const entry of entries) {
      if (isAuxBrokerEntry(entry)) {
        auxEntries.push(entry);
      } else {
        spineEntries.push(entry);
      }
    }

    if (spineEntries.length > 0) {
      this.mirror.mirrorEntries(spineEntries);
    }

    const threadEvents: ThreadEventEnvelope[] = [];
    if (auxEntries.length > 0 && this.options.aux) {
      const aux = this.options.aux;
      aux.runReplayTransaction(() => {
        for (const entry of auxEntries) {
          if (entry.kind === "collaboration.record") {
            threadEvents.push(...aux.recordCollaborationRecord(entry.record));
          } else if (entry.kind === "collaboration.event.record") {
            threadEvents.push(...aux.recordCollaborationEvent(entry.event));
          } else {
            applyAuxEntryToSqlite(aux, entry);
          }
        }
      });
    }

    // Mirror message/flight thread watch events into aux thread_events table when aux SQLite is active.
    if (this.options.aux) {
      const aux = this.options.aux;
      for (const entry of spineEntries) {
        if (entry.kind === "conversation.upsert") {
          try { aux.upsertConversation(entry.conversation); } catch {}
        } else if (entry.kind === "message.record") {
          try { threadEvents.push(...aux.recordMessage(entry.message)); } catch {}
        } else if (entry.kind === "flight.record") {
          try {
            threadEvents.push(...aux.recordFlight(entry.flight, { preserveCurrent: entry.preserveCurrent }));
          } catch {}
        }
      }
    }

    try {
      this.options.eventPublisher?.notifyCommitted(entries);
    } catch (error) {
      console.warn("[openscout-runtime] committed-entry publisher rejected a batch:", error);
    }

    if (applyRuntime) {
      await applyRuntime(entries);
    }
    await this.options.afterRuntime?.();

    if (threadEvents.length > 0) {
      this.options.threadEvents?.publish(threadEvents);
    }

    return entries;
  };

  readonly applyProjectedEntries = async (
    _entriesInput: BrokerJournalEntry | BrokerJournalEntry[],
  ): Promise<void> => {
    // Synchronous direct writes to Spine + aux SQLite already landed in commitEntries().
  };

  // ── Direct Spine Reads ────────────────────────────────────────────────────

  getNode(nodeId: string): NodeDefinition | undefined {
    const res = this.options.kernel.reader.get("node", nodeId);
    return res.record ? spineRecordToNode(res.record) : undefined;
  }

  journaledNode(nodeId: string): NodeDefinition | undefined {
    return this.getNode(nodeId);
  }

  getConversation(conversationId: string): ConversationDefinition | undefined {
    const res = this.options.kernel.reader.get("conversation", conversationId);
    return res.record ? spineRecordToConversation(res.record) : undefined;
  }

  getMessage(messageId: string): MessageRecord | undefined {
    const res = this.options.kernel.reader.get("message", messageId, { hydrateBlob: true });
    return res.record ? spineRecordToMessage(res.record) : undefined;
  }

  readMessages(ids: readonly string[]): Map<string, MessageRecord> {
    const out = new Map<string, MessageRecord>();
    for (const id of ids) {
      if (!id || out.has(id)) continue;
      const msg = this.getMessage(id);
      if (msg) out.set(id, msg);
    }
    return out;
  }

  getInvocation(invocationId: string): InvocationRequest | undefined {
    const res = this.options.kernel.reader.get("invocation", invocationId);
    return res.record ? spineRecordToInvocation(res.record) : undefined;
  }

  readInvocations(ids: readonly string[]): Map<string, InvocationRequest> {
    const out = new Map<string, InvocationRequest>();
    for (const id of ids) {
      if (!id || out.has(id)) continue;
      const inv = this.getInvocation(id);
      if (inv) out.set(id, inv);
    }
    return out;
  }

  getFlight(flightId: string): FlightRecord | undefined {
    const res = this.options.kernel.reader.get("flight", flightId);
    return res.record ? spineRecordToFlight(res.record) : undefined;
  }

  readFlights(ids: readonly string[]): Map<string, FlightRecord> {
    const out = new Map<string, FlightRecord>();
    for (const id of ids) {
      if (!id || out.has(id)) continue;
      const flight = this.getFlight(id);
      if (flight) out.set(id, flight);
    }
    return out;
  }

  getCurrentFlightForInvocation(invocationId: string): FlightRecord | undefined {
    const page = this.options.kernel.reader.list("flight", { invocationId }, { limit: 1 });
    const row = page.items[0];
    return row ? spineRecordToFlight(row) : undefined;
  }

  readInvocationSnapshot(invocationId: string): {
    invocation: InvocationRequest | null;
    flight: FlightRecord | null;
    deliveries: DeliveryIntent[];
  } {
    const invocation = this.getInvocation(invocationId) ?? null;
    if (!invocation) return { invocation: null, flight: null, deliveries: [] };
    const flight = this.getCurrentFlightForInvocation(invocationId) ?? null;
    const deliveries = this.listCollectionPages("delivery", { invocationId }, 500)
      .map(spineRecordToDelivery);
    return { invocation, flight, deliveries };
  }

  newestFlightForWork(workId: string): FlightRecord | undefined {
    const recentFlights = this.listCollectionPages("flight", {}, 500).map(spineRecordToFlight);
    const invocations: InvocationRequest[] = [];
    const seen = new Set<string>();
    for (const flight of recentFlights) {
      if (seen.has(flight.invocationId)) continue;
      seen.add(flight.invocationId);
      const inv = this.getInvocation(flight.invocationId);
      if (inv && inv.collaborationRecordId === workId) {
        invocations.push(inv);
      }
    }
    return newestWorkFlight(workId, invocations, recentFlights);
  }

  getDelivery(deliveryId: string): DeliveryIntent | undefined {
    const res = this.options.kernel.reader.get("delivery", deliveryId);
    return res.record ? spineRecordToDelivery(res.record) : undefined;
  }

  findDelivery(predicate: (delivery: DeliveryIntent) => boolean): DeliveryIntent | undefined {
    for (const status of PENDING_DELIVERY_STATUSES) {
      for (const row of this.listCollectionPages("delivery", { status }, 500)) {
        const delivery = spineRecordToDelivery(row);
        if (predicate(delivery)) return delivery;
      }
    }
    for (const row of this.listCollectionPages("delivery", {}, 500)) {
      const delivery = spineRecordToDelivery(row);
      if (predicate(delivery)) return delivery;
    }
    return undefined;
  }

  listDeliveries(options: {
    invocationId?: string;
    transport?: DeliveryIntent["transport"];
    status?: DeliveryIntent["status"];
    limit?: number;
  } = {}): DeliveryIntent[] {
    const limit = typeof options.limit === "number" && Number.isFinite(options.limit) && options.limit > 0
      ? Math.min(500, Math.floor(options.limit))
      : 100;
    const filter: Record<string, unknown> = {};
    if (options.invocationId) filter.invocationId = options.invocationId;
    else if (options.status) filter.status = options.status;
    const needsPostFilter = Boolean(options.transport || (options.invocationId && options.status));
    const rows = this.listCollectionPages("delivery", filter, needsPostFilter ? 500 : limit);
    const out: DeliveryIntent[] = [];
    for (const row of rows) {
      const delivery = spineRecordToDelivery(row);
      if (options.status && delivery.status !== options.status) continue;
      if (options.transport && delivery.transport !== options.transport) continue;
      out.push(delivery);
      if (out.length >= limit) break;
    }
    return out;
  }

  async visitDeliveries(
    visitor: (delivery: DeliveryIntent) => boolean | void | Promise<void>,
    _options?: { activeOnly?: boolean },
  ): Promise<void> {
    for (const status of PENDING_DELIVERY_STATUSES) {
      for (const row of this.listCollectionPages("delivery", { status }, 500)) {
        const result = await visitor(spineRecordToDelivery(row));
        if (result === false) return;
      }
    }
  }

  listPendingPeerForwardDeliveries(options?: { limit?: number }): DeliveryIntent[] {
    const limit = options?.limit ?? 500;
    const out: DeliveryIntent[] = [];
    for (const status of ["accepted", "deferred", "pending"] as const) {
      for (const row of this.listCollectionPages("delivery", { status }, limit)) {
        const delivery = spineRecordToDelivery(row);
        if (delivery.transport === "peer_broker") {
          out.push(delivery);
          if (out.length >= limit) return out;
        }
      }
    }
    return out;
  }

  listPendingPeerMirrorDeliveries(options?: { limit?: number }): DeliveryIntent[] {
    const limit = options?.limit ?? 500;
    const out: DeliveryIntent[] = [];
    for (const row of this.listCollectionPages("delivery", { status: "peer_acked" }, limit)) {
      const delivery = spineRecordToDelivery(row);
      if (delivery.transport === "peer_broker") {
        out.push(delivery);
        if (out.length >= limit) return out;
      }
    }
    return out;
  }

  listPendingWorkPromotionFlights(): FlightRecord[] {
    const out: FlightRecord[] = [];
    for (const state of ["completed", "failed", "cancelled"] as const) {
      for (const row of this.listCollectionPages("flight", { state }, 200)) {
        const flight = spineRecordToFlight(row);
        if (flight.metadata?.workPromotionPending === true) {
          out.push(flight);
        }
      }
    }
    return out;
  }

  pendingTerminalReports(): IterableIterator<FlightRecord> {
    const out: FlightRecord[] = [];
    for (const state of ["completed", "failed", "cancelled"] as const) {
      for (const row of this.listCollectionPages("flight", { state }, 200)) {
        const flight = spineRecordToFlight(row);
        const intent = pendingTerminalReport(flight);
        if (intent && matchesPendingTerminalReport(flight, intent)) {
          out.push(flight);
        }
      }
    }
    return out.values();
  }

  pendingInvocationResultFlights(): IterableIterator<FlightRecord> {
    const out: FlightRecord[] = [];
    for (const row of this.listCollectionPages("flight", { state: "completed" }, 200)) {
      const flight = spineRecordToFlight(row);
      const intent = pendingInvocationResultReply(flight);
      if (intent && matchesPendingInvocationResultReply(flight, intent)) {
        out.push(flight);
      }
    }
    return out.values();
  }

  async pendingTaskFollowups(invocationId: string): Promise<MessageRecord[]> {
    const inv = this.getInvocation(invocationId);
    if (!inv?.conversationId) return [];
    const out: MessageRecord[] = [];
    for (const row of this.listCollectionPages("message", { conversationId: inv.conversationId }, 200)) {
      const msg = spineRecordToMessage(row);
      if (msg.metadata?.taskFollowupFor === invocationId && msg.metadata?.followupDelivered !== true) {
        out.push(msg);
      }
    }
    return out;
  }

  /**
   * Bounded indexed activity feed computed directly from Spine collections
   * (messages, invocations, flights) without a separate projection worker.
   */
  async listActivityItems(options: {
    limit?: number;
    agentId?: string;
    actorId?: string;
    conversationId?: string;
  } = {}): Promise<ActivityItem[]> {
    const limit = typeof options.limit === "number" && Number.isFinite(options.limit) && options.limit > 0
      ? Math.min(500, Math.floor(options.limit))
      : 100;
    const items: ActivityItem[] = [];

    // Messages (always indexed: by conversationId, by actorId, or across the most recent conversations)
    const msgRows: SpineRecordObject[] = [];
    if (options.conversationId || options.actorId || options.agentId) {
      const msgFilter: Record<string, unknown> = {};
      if (options.conversationId) msgFilter.conversationId = options.conversationId;
      else if (options.actorId) msgFilter.actorId = options.actorId;
      else if (options.agentId) msgFilter.actorId = options.agentId;
      msgRows.push(...this.listCollectionPages("message", msgFilter, limit));
    } else {
      const recentConvs = this.listCollectionPages("conversation", {}, Math.min(20, limit));
      const perConvLimit = Math.max(2, Math.ceil(limit / Math.max(1, recentConvs.length)));
      for (const conv of recentConvs) {
        const convId = typeof conv.id === "string" ? conv.id : "";
        if (!convId) continue;
        msgRows.push(...this.listCollectionPages("message", { conversationId: convId }, perConvLimit));
      }
    }
    for (const row of msgRows) {
      const msg = spineRecordToMessage(row);
      if (options.actorId && msg.actorId !== options.actorId) continue;
      if (options.agentId && msg.actorId !== options.agentId) continue;
      if (options.conversationId && msg.conversationId !== options.conversationId) continue;
      items.push({
        id: `activity:message:${msg.id}`,
        kind: "message_posted",
        ts: msg.createdAt,
        conversationId: msg.conversationId,
        messageId: msg.id,
        actorId: msg.actorId,
        title: msg.class === "status" ? "Status update" : "Message posted",
        summary: msg.body.replace(/\s+/g, " ").trim().slice(0, 240),
        payload: msg.metadata,
      });
    }

    // Flights
    const flightFilter: Record<string, unknown> = {};
    if (options.agentId) flightFilter.targetActorId = options.agentId;
    for (const row of this.listCollectionPages("flight", flightFilter, limit)) {
      const flight = spineRecordToFlight(row);
      if (options.agentId && flight.targetAgentId !== options.agentId) continue;
      if (options.actorId && flight.requesterId !== options.actorId && flight.targetAgentId !== options.actorId) continue;
      let recordId: string | undefined;
      if (options.conversationId) {
        const inv = this.getInvocation(flight.invocationId);
        if (inv?.conversationId !== options.conversationId) continue;
        recordId = inv?.collaborationRecordId;
      }
      const ts = flight.completedAt ?? flight.startedAt ?? (row.updatedAt as number | undefined) ?? 0;
      items.push({
        id: `activity:flight:${flight.id}`,
        kind: "flight_updated",
        ts,
        invocationId: flight.invocationId,
        flightId: flight.id,
        ...(recordId ? { recordId } : {}),
        actorId: flight.requesterId,
        agentId: flight.targetAgentId,
        title: flight.summary ?? `Flight ${flight.state}`,
        summary: flight.error ?? flight.output?.slice(0, 240) ?? flight.summary,
        payload: { state: flight.state, ...(flight.metadata ?? {}) },
      });
    }

    // Invocations
    const invFilter: Record<string, unknown> = {};
    if (options.conversationId) invFilter.conversationId = options.conversationId;
    else if (options.agentId) invFilter.targetActorId = options.agentId;
    else if (options.actorId) invFilter.requesterId = options.actorId;
    for (const row of this.listCollectionPages("invocation", invFilter, limit)) {
      const inv = spineRecordToInvocation(row);
      if (options.agentId && inv.targetAgentId !== options.agentId) continue;
      if (options.actorId && inv.requesterId !== options.actorId && inv.targetAgentId !== options.actorId) continue;
      if (options.conversationId && inv.conversationId !== options.conversationId) continue;
      items.push({
        id: `activity:invocation:${inv.id}`,
        kind: "invocation_recorded",
        ts: inv.createdAt,
        conversationId: inv.conversationId,
        messageId: inv.messageId,
        invocationId: inv.id,
        recordId: inv.collaborationRecordId,
        actorId: inv.requesterId,
        agentId: inv.targetAgentId,
        title: `Ask ${inv.targetAgentId}`,
        summary: inv.task.replace(/\s+/g, " ").trim().slice(0, 240),
        payload: inv.metadata,
      });
    }

    items.sort((a, b) => (b.ts - a.ts) || b.id.localeCompare(a.id));
    return items.slice(0, limit);
  }

  // ── Direct Aux SQLite Reads ───────────────────────────────────────────────

  getCollaborationRecord(recordId: string): CollaborationRecord | undefined {
    return this.options.aux?.getCollaborationRecord(recordId);
  }

  listCollaborationRecords(
    options?: Parameters<SQLiteControlPlaneStore["listCollaborationRecords"]>[0],
  ): CollaborationRecord[] {
    return this.options.aux?.listCollaborationRecords(options) ?? [];
  }

  listCollaborationEvents(
    options?: Parameters<SQLiteControlPlaneStore["listCollaborationEvents"]>[0],
  ): CollaborationEvent[] {
    return this.options.aux?.listCollaborationEvents(options) ?? [];
  }

  latestCollaborationEvents(recordIds: Iterable<string>): Map<string, CollaborationEvent> {
    return this.options.aux?.latestCollaborationEvents([...recordIds]) ?? new Map();
  }

  listDeliveryAttempts(deliveryId: string): DeliveryAttempt[] {
    return this.options.aux?.listDeliveryAttempts(deliveryId) ?? [];
  }

  getDurableAction(actionId: string): DurableAction | null {
    return this.options.aux?.getDurableAction(actionId) ?? null;
  }

  listDurableActions(): DurableAction[] {
    return this.options.aux?.listDurableActions() ?? [];
  }

  listDurableActionsByKind(kind: DurableAction["kind"]): DurableAction[] {
    return this.options.aux?.listDurableActionsByKind(kind) ?? [];
  }

  getInvocationDispatchJob(jobId: string): BrokerInvocationDispatchJob | null {
    return this.options.aux?.getInvocationDispatchJob(jobId) ?? null;
  }

  getInvocationDispatchJobForInvocation(invocationId: string): BrokerInvocationDispatchJob | undefined {
    return this.options.aux?.getInvocationDispatchJobForInvocation(invocationId);
  }

  listRecoverableInvocationDispatchJobs(options?: { limit?: number }): BrokerInvocationDispatchJob[] {
    return this.options.aux?.listRecoverableInvocationDispatchJobs(options) ?? [];
  }

  openOperatorTasks(): Iterable<InvocationRequest> {
    const out: InvocationRequest[] = [];
    for (const row of this.listCollectionPages("invocation", {}, 200)) {
      const inv = spineRecordToInvocation(row);
      if (inv.metadata?.humanOwned === true) {
        const flight = this.getCurrentFlightForInvocation(inv.id);
        if (!flight || (flight.state !== "completed" && flight.state !== "failed" && flight.state !== "cancelled")) {
          out.push(inv);
        }
      }
    }
    return out;
  }

  async budget(query: import("./broker-budget.js").BudgetQuery) {
    if (!this.options.aux) {
      throw Object.assign(new Error("broker sqlite disabled"), { status: 503, reason: "sqlite_disabled" });
    }
    return this.options.aux.budget(query);
  }

  statusSnapshot() {
    return {
      state: "ready" as const,
      disabled: false,
      healthy: true,
      replaying: false,
      lagBytes: 0,
      lastError: null,
      detail: null,
    };
  }

  listScoutDispatches(options?: { limit?: number; askedLabel?: string; invocationId?: string }): ScoutDispatchRecord[] {
    return this.options.aux?.listScoutDispatches(options) ?? [];
  }

  // ── ThreadEventPlane Storage Interface ────────────────────────────────────

  async oldestThreadSeq(conversationId: string): Promise<number> {
    return this.options.aux?.oldestThreadSeq(conversationId) ?? 0;
  }

  async latestThreadSeq(conversationId: string): Promise<number> {
    return this.options.aux?.latestThreadSeq(conversationId) ?? 0;
  }

  async listThreadEvents(options: {
    conversationId: string;
    afterSeq?: number;
    limit?: number;
  }): Promise<ThreadEventEnvelope[]> {
    return this.options.aux?.listThreadEvents(options) ?? [];
  }

  async getThreadSnapshot(conversationId: string): Promise<ThreadSnapshot | null> {
    return this.options.aux?.getThreadSnapshot(conversationId) ?? null;
  }
}
