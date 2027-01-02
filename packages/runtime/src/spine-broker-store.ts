import { setTimeout as pause } from "node:timers/promises";
import { registryCountsSql, retiredActorPage, type RegistryCounts } from "./spine/schema.js";
import {
  collaborationDependencyIds,
  isAgedPastRecencyWindow,
  pinRegistry,
  resolveBrokerRecencyPolicy,
  type BrokerRecencyOptions,
} from "./broker-cold-registry.js";
import { invocationWorkId } from "./broker-failed-work.js";
import { ColdRegistry, matchingConversations, conversationDirectory } from "./registry.js";
import { HISTORY_PAGE, SESSION_PAGE, REQUESTER_PAGE } from "./spine/session-index.js";
import {
  formatSpineThreadSnapshotMessages,
  hydrateSpineThreadEventRows,
  latestSpineThreadSeq,
  listSpineMessageReactions,
  listSpineThreadSnapshotFlights,
  oldestSpineThreadSeq,
  pruneSpineThreadEvents,
  readSpineThreadEventRows,
  readSpineThreadSnapshotMessageRows,
  recordSpineCollaborationEventThreadEvent,
  recordSpineCollaborationRecordThreadEvent,
  recordSpineFlightThreadEvent,
  recordSpineMessageThreadEvent,
  removeSpineMessageReaction,
  upsertSpineMessageReaction,
  type SpineReactionLookup,
  type SpineThreadEventHydrators,
} from "./spine/thread-reactions.js";
import { normalizeSpineInvocation, normalizeSpineFlight, normalizeSpineDelivery } from "./spine/shadow.js";
import {
  flightCompletion,
  conversationNaturalKey,
  conversationsWithNaturalKey,
  type AgentEndpoint,
  type CollaborationEvent,
  type CollaborationRecord,
  type ConversationDefinition,
  type ConversationReadCursor,
  type DeliveryAttempt,
  type DeliveryIntent,
  type DurableAction,
  type FlightRecord,
  type InvocationRequest,
  type MessageReactionRecord,
  type MessageRecord,
  type NodeDefinition,
  type ScoutDispatchRecord,
  type ThreadEventEnvelope,
  type ThreadSnapshot,
  type WorkItemRecord,
} from "@openscout/protocol";

import type { ScoutBrokerMessageQuery } from "./broker-api.js";
import { isBrokerRequesterWaitTimeoutStatusMessage } from "./broker-core-message-read-model.js";
import { withoutAcceptanceEnvelope } from "./broker-delivery-receipt-recovery.js";
import type { BrokerInvocationDispatchJob } from "./broker-dispatch-job.js";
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
import type { SpineRecoveryKey, SpineRecoveryQueue } from "./spine/reader.js";
import {
  memberCompositeId,
  SPINE_MAX_LIMIT,
  type SpineCollection,
  type SpineRecordObject,
} from "./spine/types.js";
import {
  type ActivityItem,
  type BoardClosedWorkPage,
  type BoardClosedWorkQuery,
  SQLiteControlPlaneStore,
  spineWorkRecord,
  spineWorkRecords,
  workMigrationPhase,
  SPINE_WORK_COUNT,
} from "./sqlite-store.js";

const ACTIVE_FLIGHT_STATES = ["queued", "waking", "running", "waiting"] as const;
const ACTIVE_WORK_ITEM_STATES = ["open", "working", "waiting", "review"] as const;
const ACTIVE_QUESTION_STATES = ["open", "answered"] as const;
const PENDING_DELIVERY_STATUSES = ["pending", "running", "accepted", "deferred", "leased", "peer_acked"] as const;
const MAX_HYDRATED_CONVERSATIONS = 128;
const MAX_HYDRATED_RECENT_FLIGHTS = 200;
const MAX_HYDRATED_RECENT_INVOCATIONS = 200;
const COLLABORATION_HYDRATION_PAGE_SIZE = 500;
const RECOVERY_PAGE_SIZE = 500;
const MAX_HYDRATED_RECENT_COLLABORATION_RECORDS = 500;

/** More flights than one work item's newest ask (and its same-instant siblings) ever has. */
export const NEWEST_WORK_FLIGHTS_LIMIT = 256;
/**
 * The flights of the asks linked to one work item that were created last,
 * among asks that have a flight. Both reads seek `idx_invocation_work`; each
 * flight lookup seeks `idx_flight_invocation_gen`.
 */
export const NEWEST_WORK_FLIGHTS_SQL = `SELECT f.data_json
FROM invocation AS i JOIN flight AS f ON f.invocation_id = i.id
WHERE i.work_id = ?1 AND i.created_at = (
  SELECT o.created_at FROM invocation AS o
  WHERE o.work_id = ?1 AND EXISTS (SELECT 1 FROM flight AS g WHERE g.invocation_id = o.id)
  ORDER BY o.created_at DESC, o.id DESC LIMIT 1
)
LIMIT ?2`;

/** More deliveries than one ask fans out to. */
export const DELIVERIES_FOR_INVOCATION_LIMIT = 1_000;
/** One ask's deliveries through `idx_delivery_invocation`. */
export const DELIVERIES_FOR_INVOCATION_SQL =
  "SELECT id, status, updated_at, data_json FROM delivery WHERE invocation_id = ?1 LIMIT ?2";
type DeliverySearchRow = { id: string; status: string; updated_at: number; data_json: string };

/**
 * Where `findDelivery()` looks: one ask's deliveries, or one target's active
 * deliveries. There is no whole-collection search.
 */
export type SpineDeliverySearch = { invocationId: string } | { targetId: string; activeOnly: true };

export type SpineBrokerDurableCounts = {
  conversations: number;
  messages: number;
  flights: number;
  collaborationRecords: number;
};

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
  return normalizeSpineInvocation(record) as unknown as InvocationRequest;
}

function spineRecordToFlight(record: SpineRecordObject): FlightRecord {
  return normalizeSpineFlight(record) as unknown as FlightRecord;
}

function spineRecordToDelivery(record: SpineRecordObject): DeliveryIntent {
  return normalizeSpineDelivery(record) as unknown as DeliveryIntent;
}

function spineRecordToReadCursor(record: SpineRecordObject): ConversationReadCursor | null {
  const conversationId = typeof record.conversationId === "string" ? record.conversationId : "";
  const actorId = typeof record.actorId === "string" ? record.actorId : "";
  if (!conversationId || !actorId) return null;
  const readSeq = typeof record.readSeq === "number" && Number.isFinite(record.readSeq) && record.readSeq > 0
    ? record.readSeq
    : undefined;
  const lastReadMessageId = typeof record.lastReadMessageId === "string" && record.lastReadMessageId.trim().length > 0
    ? record.lastReadMessageId
    : undefined;
  const lastReadAt = typeof record.lastReadAt === "number" && Number.isFinite(record.lastReadAt) && record.lastReadAt > 0
    ? record.lastReadAt
    : undefined;
  const metadata = isRecordObject(record.metadata) ? record.metadata : undefined;
  const hasExplicitCursorOrPrefs =
    readSeq !== undefined
    || lastReadMessageId !== undefined
    || lastReadAt !== undefined
    || metadata?.chatAttention !== undefined
    || metadata?.scoutReadBoundary !== undefined;
  if (!hasExplicitCursorOrPrefs) return null;
  const updatedAt = typeof record.updatedAt === "number" && Number.isFinite(record.updatedAt) && record.updatedAt > 0
    ? record.updatedAt
    : lastReadAt ?? 0;
  return {
    conversationId,
    actorId,
    ...(typeof record.readerNodeId === "string" && record.readerNodeId.trim()
      ? { readerNodeId: record.readerNodeId }
      : {}),
    ...(lastReadMessageId ? { lastReadMessageId } : {}),
    ...(readSeq !== undefined ? { lastReadSeq: readSeq } : {}),
    lastReadAt: lastReadAt ?? 0,
    updatedAt,
    ...(metadata ? { metadata } : {}),
  };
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
const DURABLE_COUNTS_MAX_AGE_MS = 60_000;

export class SpineBrokerStore {
  eventRecoveryPage(after: number) {
    const { changes, lastSeq, hasMore } = this.options.kernel.reader.changes({ after });
    const entries: BrokerJournalEntry[] = [];
    for (const change of changes) {
      if (change.op !== "put") continue;
      if (change.coll === "flight") {
        const flight = this.getFlight(change.id);
        if (flight) entries.push({ kind: "flight.record", flight });
      } else if (change.coll === "message") {
        const message = this.getMessage(change.id);
        if (message) entries.push({ kind: "message.record", message });
      } else if (change.coll === "endpoint" && change.record && !("refOnly" in change.record)) {
        entries.push({ kind: "agent.endpoint.upsert", endpoint: spineRecordToEndpoint(change.record) });
      }
    }
    return { entries, lastSeq, hasMore };
  }

  private readonly mirror;
  private durableWriteQueue = Promise.resolve();
  /** Bumped by every write through this store; part of the durable-count key. */
  private durableWriteEpoch = 0;
  private durableCounts: {
    value: SpineBrokerDurableCounts;
    spineWork: boolean;
    seq: number;
    epoch: number;
    /** Last full `COUNT(*)` pass. */
    countedAt: number;
    /** Last time the key was checked against the Spine head. */
    checkedAt: number;
  } | null = null;
  private durableCountsRefresh: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: SpineBrokerStoreOptions) {
    this.options.aux?.enableAuxMode();
    this.options.aux?.bindWorkAuthority(options.kernel.reader);
    this.mirror = options.kernel.createShadowMirror();
    this.reconcileOpenAuxFlightsFromSpine();
  }

  /**
   * Settle any legacy open aux `flights` rows once on boot now that
   * `flight.record` writes exclusively to Spine. Without this, an aux flight
   * still open at upgrade time would stay open forever, blocking legacy
   * pruning and agent cleanup guards.
   */
  private reconcileOpenAuxFlightsFromSpine(): void {
    const aux = this.options.aux;
    if (!aux) return;
    try {
      const openRows = aux.readerDb.query<{ id: string }>(
        "SELECT id FROM flights WHERE state NOT IN ('completed', 'failed', 'cancelled')",
      ).all();
      if (openRows.length === 0) return;
      const now = Date.now();
      const updateStmt = aux.writerDb.query(
        "UPDATE flights SET state = ?1, completed_at = COALESCE(completed_at, ?2) WHERE id = ?3",
      );
      aux.runReplayTransaction(() => {
        for (const { id } of openRows) {
          const spineFlight = this.getFlight(id);
          if (
            spineFlight
            && (spineFlight.state === "completed" || spineFlight.state === "failed" || spineFlight.state === "cancelled")
          ) {
            updateStmt.run(spineFlight.state, spineFlight.completedAt ?? now, id);
          } else {
            updateStmt.run("cancelled", now, id);
          }
        }
      });
    } catch (error) {
      console.warn("[openscout-runtime] open aux flight reconciliation failed:", error);
    }
  }

  get kernel(): SpineKernel {
    return this.options.kernel;
  }

  get aux(): SQLiteControlPlaneStore | null {
    return this.options.aux;
  }

  private *collectionPages(
    collection: SpineCollection, filter: Record<string, unknown> = {}, remaining = Infinity,
  ): Generator<SpineRecordObject> {
    let before: string | undefined;
    while (remaining > 0) {
      const limit = Math.min(SPINE_MAX_LIMIT, remaining);
      const page = this.options.kernel.reader.listInternal(collection, filter, { limit, before });
      yield* page.items;
      remaining -= page.items.length;
      if (!page.hasMore || !page.nextCursor) return;
      before = page.nextCursor;
    }
  }

  private working?: ColdRegistry;

  getRegistryCounts(): RegistryCounts {
    return this.kernel.writer.db.query<RegistryCounts>(registryCountsSql).get()!;
  }

  getActor(id: string) { return this.readIdentity(id)?.actor; }
  getAgent(id: string) { return this.readIdentity(id)?.agent; }
  private readIdentity(id: string) {
    const row = this.kernel.reader.get("actor", id).record;
    return row ? spineRecordToActorAndAgent(row) : undefined;
  }
  getEndpoint(id: string) {
    const row = this.kernel.reader.get("endpoint", id).record;
    return row ? spineRecordToEndpoint(row) : undefined;
  }

  private readRows<T>(collection: "actor" | "endpoint" | "conversation", ids: string[],
    decode: (row: SpineRecordObject) => T | undefined) {
    const result = new Map<string, T>();
    for (const [id, row] of this.kernel.reader.getManyInternal(collection, ids)) {
      const value = decode(row);
      if (value) result.set(id, value);
    }
    return result;
  }

  /** Stream complete routing keys, retaining only active payloads and recent history. */
  hydrateWorkingSnapshot(options: { now?: number; recency?: BrokerRecencyOptions } = {}): RuntimeRegistrySnapshot {
    const now = options.now ?? Date.now();
    const recency = resolveBrokerRecencyPolicy(options.recency);
    const registry = new ColdRegistry({
      actors: ids => this.readRows("actor", ids, row => spineRecordToActorAndAgent(row).actor),
      agents: ids => this.readRows("actor", ids, row => spineRecordToActorAndAgent(row).agent),
      endpoints: ids => this.readRows("endpoint", ids, spineRecordToEndpoint),
      conversations: ids => this.readRows("conversation", ids, spineRecordToConversation),
    });
    const snapshot = createRuntimeRegistrySnapshot();
    registry.attach(snapshot);
    this.kernel.reader.readInternal(db => {
      const page = db.query<{ id: string }>(retiredActorPage);
      let after = "";
      while (true) {
        const rows = page.all(after);
        for (const row of rows) registry.retired.add(row.id);
        if (rows.length < 512) break;
        after = rows.at(-1)!.id;
      }
    });

    for (const row of this.collectionPages("node")) {
      const node = spineRecordToNode(row);
      if (node.id) snapshot.nodes[node.id] = node;
    }

    for (const row of this.collectionPages("actor")) {
      const { actor, agent } = spineRecordToActorAndAgent(row);
      if (actor?.id) registry.actors.add(actor, false);
      if (agent?.id) registry.agents.add(agent, false);
    }

    for (const row of this.collectionPages("endpoint")) {
      const endpoint = spineRecordToEndpoint(row);
      if (endpoint.id) registry.endpoints.add(endpoint, false);
    }

    for (const binding of this.options.aux?.listBindings() ?? []) {
      snapshot.bindings[binding.id] = binding;
    }

    for (const row of this.collectionPages("conversation")) {
      const lastMessageAt = Number(row.lastMessageAt ?? 0);
      const conv = spineRecordToConversation(row);
      if (!conv.id) continue;
      const updatedAt = Math.max(
        Number.isFinite(lastMessageAt) ? lastMessageAt : 0,
        Number(conv.metadata?.updatedAt ?? 0),
        Number(conv.createdAt ?? 0),
      );
      if (updatedAt > 0) registry.conversations.activityAt.set(conv.id, updatedAt);
      const isRecentHot = registry.conversations.hot.size < MAX_HYDRATED_CONVERSATIONS
        && !isAgedPastRecencyWindow(updatedAt, recency.hotWindowMs, now);
      registry.conversations.add(conv, Boolean(conv.metadata?.pinned) || isRecentHot);
    }

    const hydratedInvocationIds = new Set<string>();
    const flightActivityByInvocation = new Map<string, number>();
    for (const state of ACTIVE_FLIGHT_STATES) {
      for (const row of this.collectionPages("flight", { state })) {
        const flight = spineRecordToFlight(row);
        if (flight.id) {
          snapshot.flights[flight.id] = flight;
          if (flight.invocationId) hydratedInvocationIds.add(flight.invocationId);
        }
      }
    }
    for (const row of this.collectionPages("flight", {}, MAX_HYDRATED_RECENT_FLIGHTS)) {
      const flight = spineRecordToFlight(row);
      if (!flight.id || snapshot.flights[flight.id]) continue;
      const completedAt = flight.completedAt ?? flight.startedAt ?? 0;
      if (!flightCompletion(flight)?.awaitingFinal
        && isAgedPastRecencyWindow(completedAt, recency.hotWindowMs, now)) {
        continue;
      }
      snapshot.flights[flight.id] = flight;
      if (flight.invocationId) {
        hydratedInvocationIds.add(flight.invocationId);
        const prev = flightActivityByInvocation.get(flight.invocationId) ?? 0;
        if (completedAt > prev) flightActivityByInvocation.set(flight.invocationId, completedAt);
      }
    }

    // The runtime indexes the last sibling inserted for each invocation.
    // Loading by state or last update alone can make an older sibling current.
    const siblings = new Set<string>();
    const seen = new Set<string>();
    for (const flight of Object.values(snapshot.flights)) {
      if (seen.has(flight.invocationId)) siblings.add(flight.invocationId);
      seen.add(flight.invocationId);
    }
    for (const id of siblings) {
      const current = this.getCurrentFlightForInvocation(id);
      if (!current) continue;
      delete snapshot.flights[current.id];
      snapshot.flights[current.id] = current;
    }

    const hydratedInvocations = this.options.kernel.reader.getManyInternal("invocation", hydratedInvocationIds);
    for (const invId of hydratedInvocationIds) {
      const row = hydratedInvocations.get(invId);
      if (!row) continue;
      const inv = spineRecordToInvocation(row);
      snapshot.invocations[inv.id] = inv;
    }
    for (const row of this.collectionPages("invocation", {}, MAX_HYDRATED_RECENT_INVOCATIONS)) {
      const inv = spineRecordToInvocation(row);
      if (!inv.id || snapshot.invocations[inv.id]) continue;
      const activityAt = flightActivityByInvocation.get(inv.id) ?? inv.createdAt;
      if (isAgedPastRecencyWindow(activityAt, recency.hotWindowMs, now)) continue;
      snapshot.invocations[inv.id] = inv;
    }

    const liveInvocationIds = new Set(
      Object.values(snapshot.flights)
        .filter(f => ACTIVE_FLIGHT_STATES.some(s => s === f.state) || flightCompletion(f)?.awaitingFinal)
        .map(f => f.invocationId),
    );
    const liveWorkIds = new Set<string>();
    for (const invId of liveInvocationIds) {
      const inv = snapshot.invocations[invId];
      const workId = inv ? invocationWorkId(inv) : undefined;
      if (workId) liveWorkIds.add(workId);
    }

    if (this.options.aux || this.kernel.reader.readInternal(workMigrationPhase) === "spine_authoritative") {
      const hydrateCollaborationState = (kind: CollaborationRecord["kind"], state: string): void => {
        let afterUpdatedAt: number | undefined;
        let afterId: string | undefined;
        while (true) {
          const page = this.listCollaborationRecords({
            kind,
            state,
            orderByUpdatedAt: true,
            ...(afterUpdatedAt !== undefined && afterId !== undefined ? { afterUpdatedAt, afterId } : {}),
            limit: COLLABORATION_HYDRATION_PAGE_SIZE,
          });
          if (page.length === 0) break;
          for (const record of page) {
            if (record.id) snapshot.collaborationRecords[record.id] = record;
          }
          if (page.length < COLLABORATION_HYDRATION_PAGE_SIZE) break;
          const last = page[page.length - 1]!;
          if (!Number.isSafeInteger(last.updatedAt) || !last.id) break;
          afterUpdatedAt = last.updatedAt;
          afterId = last.id;
        }
      };

      const hydrateMissingCollaborationIds = (ids: readonly string[]): CollaborationRecord[] => {
        const missing = ids.filter(id => !snapshot.collaborationRecords[id]);
        if (missing.length === 0) return [];
        const loaded: CollaborationRecord[] = [];
        const found = new Set<string>();
        for (const workItem of this.getWorkItems(missing)) {
          if (!workItem.id || snapshot.collaborationRecords[workItem.id]) continue;
          snapshot.collaborationRecords[workItem.id] = workItem;
          found.add(workItem.id);
          loaded.push(workItem);
        }
        for (const id of missing) {
          if (found.has(id) || snapshot.collaborationRecords[id]) continue;
          const record = this.getCollaborationRecord(id);
          if (!record?.id) continue;
          snapshot.collaborationRecords[record.id] = record;
          loaded.push(record);
        }
        return loaded;
      };

      for (const state of ACTIVE_WORK_ITEM_STATES) {
        hydrateCollaborationState("work_item", state);
      }
      for (const state of ACTIVE_QUESTION_STATES) {
        hydrateCollaborationState("question", state);
      }
      hydrateMissingCollaborationIds([...liveWorkIds]);
      for (const record of this.listCollaborationRecords({ limit: MAX_HYDRATED_RECENT_COLLABORATION_RECORDS })) {
        if (!record.id || snapshot.collaborationRecords[record.id]) continue;
        if (isAgedPastRecencyWindow(record.updatedAt ?? record.createdAt, recency.hotWindowMs, now)) continue;
        snapshot.collaborationRecords[record.id] = record;
      }

      const pendingDepIds = new Set<string>();
      for (const record of Object.values(snapshot.collaborationRecords)) {
        for (const depId of collaborationDependencyIds(record)) {
          if (!snapshot.collaborationRecords[depId]) pendingDepIds.add(depId);
        }
      }
      while (pendingDepIds.size > 0) {
        const nextBatch = [...pendingDepIds];
        pendingDepIds.clear();
        for (const dep of hydrateMissingCollaborationIds(nextBatch)) {
          for (const nextDepId of collaborationDependencyIds(dep)) {
            if (!snapshot.collaborationRecords[nextDepId]) pendingDepIds.add(nextDepId);
          }
        }
      }
    }

    pinRegistry(snapshot, Object.values(snapshot.invocations).filter(i => liveInvocationIds.has(i.id)), { now, recency });
    snapshot.readCursors = this.readCursorsFor(registry.conversations.hot.keys());
    this.working = registry;
    return snapshot;
  }

  /**
   * Exact durable record counts across Spine and aux SQLite, without
   * hydrating historical messages into RAM. The `COUNT(*)` scans run only
   * when the Spine head or this store's write epoch moved since the last
   * pass, or a minute has gone by (a delete outside the log still shows);
   * otherwise the previous counts are returned.
   */
  readDurableCounts(): SpineBrokerDurableCounts {
    const seq = this.options.kernel.reader.head().seq;
    const now = Date.now();
    const cached = this.durableCounts;
    const spineWork = this.kernel.reader.readInternal(workMigrationPhase) === "spine_authoritative";
    if (cached && cached.spineWork === spineWork && cached.seq === seq && cached.epoch === this.durableWriteEpoch
      && now - cached.countedAt < DURABLE_COUNTS_MAX_AGE_MS) {
      cached.checkedAt = now;
      return { ...cached.value };
    }
    const epoch = this.durableWriteEpoch;
    const spineCounts = this.options.kernel.reader.countCoreCollections();
    const collaborationRecords = (this.options.aux?.countCollaborationRecords(spineWork) ?? 0)
      + (spineWork ? this.kernel.reader.readInternal(db => db.query<{ n: number }>(SPINE_WORK_COUNT).get()!.n) : 0);
    const value: SpineBrokerDurableCounts = {
      conversations: spineCounts.conversations,
      messages: spineCounts.messages,
      flights: spineCounts.flights,
      collaborationRecords,
    };
    this.durableCounts = { value, seq, epoch, spineWork, countedAt: now, checkedAt: now };
    return { ...value };
  }

  /**
   * Durable counts for a latency-bound probe such as `/health`: never touches
   * SQLite on the caller's turn. Returns the last counts (undefined before the
   * first refresh) and schedules one background refresh when they are older
   * than `refreshMs`, or when this store has written since they were taken
   * and `minRefreshMs` has passed (so a write burst costs one recount).
   */
  peekDurableCounts(options: { refreshMs?: number; minRefreshMs?: number } = {}): SpineBrokerDurableCounts | undefined {
    const cached = this.durableCounts;
    const now = Date.now();
    const refreshMs = Math.max(0, options.refreshMs ?? 10_000);
    const minRefreshMs = Math.max(0, options.minRefreshMs ?? 1_000);
    const due = !cached
      || now - cached.checkedAt >= refreshMs
      || (cached.epoch !== this.durableWriteEpoch && now - cached.checkedAt >= minRefreshMs);
    if (due && !this.durableCountsRefresh) {
      this.durableCountsRefresh = setTimeout(() => {
        this.durableCountsRefresh = null;
        try {
          this.readDurableCounts();
        } catch {
          // Keep the last counts; the next probe schedules another attempt.
        }
      }, 0);
      this.durableCountsRefresh.unref?.();
    }
    return cached ? { ...cached.value } : undefined;
  }

  pendingWrites = 0;

  shrinkMemory(): void {
    this.kernel.reader.shrinkMemory();
    this.kernel.writer.db.exec("PRAGMA shrink_memory");
    this.aux?.shrinkMemory();
  }

  readonly runWrite = <T>(work: () => Promise<T>): Promise<T> => {
    this.pendingWrites++;
    const next = this.durableWriteQueue.then(work, work).finally(() => { this.pendingWrites--; });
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
    this.durableWriteEpoch += 1;

    const spineEntries: BrokerJournalEntry[] = [];
    const auxEntries: BrokerJournalEntry[] = [];
    for (const entry of entries) {
      if (isAuxBrokerEntry(entry)) {
        auxEntries.push(entry);
      } else {
        spineEntries.push(entry);
      }
    }

    // Reject mixed batches before their Spine half commits.
    if (auxEntries.some(entry => (entry.kind === "collaboration.record" && entry.record.kind === "work_item")
      || (entry.kind === "collaboration.event.record" && entry.event.recordKind === "work_item"))) {
      this.aux?.assertAuxWorkWritable();
    }
    if (spineEntries.length > 0) {
      if (this.working) {
        const actors = new Set<string>(), endpoints = new Set<string>();
        for (const entry of spineEntries) {
          switch (entry.kind) {
            case "actor.upsert": actors.add(entry.actor.id); break;
            case "agent.upsert": actors.add(entry.agent.id); break;
            case "actor.delete": actors.add(entry.actorId); break;
            case "agent.delete": actors.add(entry.agentId); break;
            case "agent.endpoint.upsert": endpoints.add(entry.endpoint.id); break;
            case "agent.endpoint.delete": endpoints.add(entry.endpointId); break;
          }
        }
        if (actors.size || endpoints.size) this.working.preserve(actors, endpoints);
      }
      this.mirror.mirrorEntries(spineEntries);
    }

    const threadEvents: ThreadEventEnvelope[] = [];
    const hydrators = this.threadEventHydrators();
    if (auxEntries.length > 0 && this.options.aux) {
      const aux = this.options.aux;
      aux.runReplayTransaction(() => {
        for (const entry of auxEntries) {
          applyAuxEntryToSqlite(aux, entry);
        }
      });
    }

    // Authoritative Spine thread events for messages, flights, and collaboration
    // records/events (zero dependency on aux conversations or aux thread_events).
    const spineWriterDb = this.options.kernel.writer.db;
    const preWriteAuxSeqFloors = new Map<string, number>();
    const auxSeqFloorFor = (conversationId: string): number => {
      if (!this.options.aux) return 0;
      let floor = preWriteAuxSeqFloors.get(conversationId);
      if (floor === undefined) {
        try { floor = this.options.aux.latestThreadSeq(conversationId); } catch { floor = 0; }
        preWriteAuxSeqFloors.set(conversationId, floor);
      }
      return floor;
    };
    for (const entry of entries) {
      if (entry.kind === "message.record") {
        const message = withoutAcceptanceEnvelope(entry.message);
        const conversation = this.getConversation(message.conversationId);
        if (conversation) {
          const replyToActorId = message.replyToMessageId
            ? this.getMessage(message.replyToMessageId)?.actorId
            : undefined;
          try {
            threadEvents.push(recordSpineMessageThreadEvent(
              spineWriterDb,
              message,
              conversation,
              replyToActorId,
              auxSeqFloorFor(conversation.id),
              hydrators,
            ));
          } catch (error) {
            console.warn("[openscout-runtime] spine message thread_event write failed:", error);
          }
        }
      } else if (entry.kind === "flight.record") {
        const invocation = this.getInvocation(entry.flight.invocationId);
        const conversation = invocation?.conversationId
          ? this.getConversation(invocation.conversationId)
          : undefined;
        if (conversation) {
          try {
            threadEvents.push(recordSpineFlightThreadEvent(
              spineWriterDb,
              entry.flight,
              conversation,
              auxSeqFloorFor(conversation.id),
              hydrators,
            ));
          } catch (error) {
            console.warn("[openscout-runtime] spine flight thread_event write failed:", error);
          }
        }
      } else if (entry.kind === "collaboration.record") {
        const conversation = entry.record.conversationId
          ? this.getConversation(entry.record.conversationId)
          : undefined;
        if (conversation) {
          try {
            threadEvents.push(recordSpineCollaborationRecordThreadEvent(
              spineWriterDb,
              entry.record,
              conversation,
              auxSeqFloorFor(conversation.id),
              hydrators,
            ));
          } catch (error) {
            console.warn("[openscout-runtime] spine collaboration thread_event write failed:", error);
          }
        }
      } else if (entry.kind === "collaboration.event.record") {
        const record = this.getCollaborationRecord(entry.event.recordId);
        const conversation = record?.conversationId
          ? this.getConversation(record.conversationId)
          : undefined;
        if (conversation) {
          try {
            threadEvents.push(recordSpineCollaborationEventThreadEvent(
              spineWriterDb,
              entry.event,
              conversation,
              auxSeqFloorFor(conversation.id),
              hydrators,
            ));
          } catch (error) {
            console.warn("[openscout-runtime] spine collaboration event thread_event write failed:", error);
          }
        }
      }
    }

    // Budget projections into aux SQLite while core entities live exclusively in Spine.
    if (this.options.aux) {
      const aux = this.options.aux;
      // Invocations and endpoints live only in Spine. Project their budget
      // evidence without resurrecting the old registry in the auxiliary DB.
      const metered = spineEntries.flatMap(entry =>
        entry.kind === "flight.record" && entry.flight.metadata?.usage ? [entry.flight.invocationId] : []);
      let parents: Map<string, InvocationRequest> | undefined;
      if (metered.length) {
        try { parents = this.readInvocations(metered); }
        catch { console.warn("[openscout-runtime] flight budget parent lookup failed"); }
      }
      for (const entry of spineEntries) {
        if (entry.kind === "agent.endpoint.upsert") {
          try { aux.recordEndpointBudgetObservations(entry.endpoint); }
          catch { console.warn("[openscout-runtime] endpoint budget projection failed"); }
        } else if (entry.kind === "flight.record") {
          try {
            aux.recordFlightBudgetUsage(entry.flight, parents?.get(entry.flight.invocationId));
          } catch { console.warn("[openscout-runtime] flight budget usage projection failed"); }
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

  *invocationsForRef(ref?: string, requester = false): Generator<InvocationRequest> {
    let after = "";
    let before = Number.MAX_SAFE_INTEGER;
    type Row = { id: string; data_json: string; flight_json?: string; created_at: number };
    for (;;) {
      const rows: Row[] = this.kernel.reader.readInternal(db => ref === undefined
        ? db.query<Row>(HISTORY_PAGE).all(before, after)
        : requester
          ? db.query<Row>(REQUESTER_PAGE).all(ref, before, after)
          : db.query<Row>(SESSION_PAGE).all(ref, after));
      for (const row of rows) {
        const inv = spineRecordToInvocation(JSON.parse(row.data_json));
        this.pageFlights.set(inv, row.flight_json ? spineRecordToFlight(JSON.parse(row.flight_json)) : undefined);
        yield inv;
      }
      if (rows.length < 128) return;
      after = rows.at(-1)!.id;
      before = rows.at(-1)!.created_at;
    }
  }

  // Scoped to the returned object, not its id: a later read cannot see a stale sibling.
  private pageFlights = new WeakMap<InvocationRequest, FlightRecord | undefined>();
  pageFlight(inv: InvocationRequest) {
    return this.pageFlights.has(inv) ? this.pageFlights.get(inv) : this.getCurrentFlightForInvocation(inv.id);
  }

  getInvocation(invocationId: string): InvocationRequest | undefined {
    const res = this.options.kernel.reader.get("invocation", invocationId);
    return res.record ? spineRecordToInvocation(res.record) : undefined;
  }

  readInvocations(ids: readonly string[]): Map<string, InvocationRequest> {
    const rows = this.kernel.reader.getManyInternal("invocation", ids);
    const out = new Map<string, InvocationRequest>();
    for (const id of ids) {
      const row = rows.get(id);
      if (row && !out.has(id)) out.set(id, spineRecordToInvocation(row));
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

  private hydrateMessageRow(row: SpineRecordObject): MessageRecord {
    const msg = spineRecordToMessage(row);
    const hasBlobRef = typeof row.bodyRef === "string" && row.bodyRef.length > 0;
    if ((typeof msg.body !== "string" || hasBlobRef) && msg.id) {
      return this.getMessage(msg.id) ?? { ...msg, body: typeof msg.body === "string" ? msg.body : "" };
    }
    return msg;
  }

  getCurrentFlightForInvocation(invocationId: string): FlightRecord | undefined {
    const page = this.options.kernel.reader.listInternal("flight", { invocationId }, { limit: 1 });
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
    const deliveries = Array.from(this.collectionPages("delivery", { invocationId }, 500), spineRecordToDelivery);
    return { invocation, flight, deliveries };
  }

  /**
   * The newest flight of the newest ask linked to `workId`, with the order of
   * `newestWorkFlight()`: ask creation, then flight start, then flight id. One
   * statement through `idx_invocation_work`, whose `work_id` column reads the
   * same links as `invocationWorkId()`, so a Continue successor linked only in
   * its metadata is found, and no other ask is parsed.
   */
  newestFlightForWork(workId: string): FlightRecord | undefined {
    const rows = this.options.kernel.reader.readInternal(db => db.query<{ data_json: string }>(NEWEST_WORK_FLIGHTS_SQL)
      .all(workId, NEWEST_WORK_FLIGHTS_LIMIT));
    let newest: FlightRecord | undefined;
    for (const row of rows) {
      // Every row shares the newest ask creation time; break ties as newestWorkFlight() does.
      const flight = spineRecordToFlight(JSON.parse(row.data_json) as SpineRecordObject);
      if (!newest || (flight.startedAt ?? 0) > (newest.startedAt ?? 0)
        || ((flight.startedAt ?? 0) === (newest.startedAt ?? 0) && flight.id > newest.id)) newest = flight;
    }
    return newest;
  }

  getDelivery(deliveryId: string): DeliveryIntent | undefined {
    const res = this.options.kernel.reader.get("delivery", deliveryId);
    return res.record ? spineRecordToDelivery(res.record) : undefined;
  }

  /**
   * The first delivery `predicate` accepts, read through the index the caller
   * names instead of the whole collection. Active deliveries come first, in
   * `PENDING_DELIVERY_STATUSES` order, each newest first; with `invocationId`,
   * the rest of that ask's deliveries follow, newest first.
   */
  findDelivery(predicate: (delivery: DeliveryIntent) => boolean, scope: SpineDeliverySearch): DeliveryIntent | undefined {
    if ("invocationId" in scope) {
      const rows = this.options.kernel.reader.readInternal(db => db.query<DeliverySearchRow>(DELIVERIES_FOR_INVOCATION_SQL)
        .all(scope.invocationId, DELIVERIES_FOR_INVOCATION_LIMIT));
      const rank = (status: string) => {
        const index = (PENDING_DELIVERY_STATUSES as readonly string[]).indexOf(status);
        return index < 0 ? PENDING_DELIVERY_STATUSES.length : index;
      };
      rows.sort((a, b) => rank(a.status) - rank(b.status) || b.updated_at - a.updated_at || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
      for (const row of rows) {
        const delivery = spineRecordToDelivery(JSON.parse(row.data_json) as SpineRecordObject);
        if (predicate(delivery)) return delivery;
      }
      return undefined;
    }
    for (const status of PENDING_DELIVERY_STATUSES) {
      for (const row of this.collectionPages("delivery", { targetId: scope.targetId, status })) {
        const delivery = spineRecordToDelivery(row);
        if (predicate(delivery)) return delivery;
      }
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
    const rows = this.collectionPages("delivery", filter, needsPostFilter ? Number.POSITIVE_INFINITY : limit);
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
    options?: { activeOnly?: boolean; messageId?: string; agentsOnly?: boolean },
  ): Promise<void> {
    if (options?.messageId) {
      for (const row of this.collectionPages("delivery", { messageId: options.messageId })) {
        if (await visitor(spineRecordToDelivery(row)) === false) return;
      }
      return;
    }
    if (options?.activeOnly === false) {
      for (const row of this.collectionPages("delivery", {})) {
        const result = await visitor(spineRecordToDelivery(row));
        if (result === false) return;
      }
      return;
    }
    for (const status of PENDING_DELIVERY_STATUSES) {
      const candidates = options?.agentsOnly
        ? this.recoveryQueue("agent", status)
        : this.collectionPages("delivery", { status });
      for (const row of candidates) {
        const result = await visitor(spineRecordToDelivery(row));
        if (result === false) return;
      }
    }
  }

  /** Every row of one recovery queue, newest first, read 500 at a time. */
  private *recoveryQueue(queue: SpineRecoveryQueue, state: string): Generator<SpineRecordObject> {
    let after: SpineRecoveryKey | undefined;
    for (;;) {
      const page = this.options.kernel.reader.recoveryPage(queue, state, { order: "desc", after, limit: RECOVERY_PAGE_SIZE });
      for (const row of page) yield row.record;
      if (page.length < RECOVERY_PAGE_SIZE) return;
      after = page.at(-1)!;
    }
  }

  // Retain one position per queue, never the historical results. Rotate even
  // when the first page consists entirely of leased or repeatedly failing work.
  private readonly recoveryCursors = new Map<string, { source: number; key: SpineRecoveryKey }>();

  /**
   * A page of up to `requested` (at most `max`) accepted rows from `sources`,
   * taken in order, each oldest first by (updated_at, id). The page starts
   * after the last row the previous call returned and wraps around once, so
   * every queued row gets its turn. Rows are read in keyset pages, never the
   * whole queue, and reading stops as soon as the page is full.
   */
  private rotateRecovery<T>(
    key: string,
    sources: ReadonlyArray<{ queue: SpineRecoveryQueue; state: string }>,
    requested: number,
    max: number,
    accept: (record: SpineRecordObject, state: string) => T | undefined,
  ): T[] {
    const count = Math.min(max, Math.max(0, Math.floor(requested)));
    if (!count || sources.length === 0) return [];
    const start = this.recoveryCursors.get(key);
    const legs: Array<{ source: number; after?: SpineRecoveryKey; through?: SpineRecoveryKey }> = [];
    if (!start || start.source >= sources.length) {
      sources.forEach((_, source) => legs.push({ source }));
    } else {
      legs.push({ source: start.source, after: start.key });
      for (let source = start.source + 1; source < sources.length; source++) legs.push({ source });
      for (let source = 0; source < start.source; source++) legs.push({ source });
      legs.push({ source: start.source, through: start.key });
    }
    const out: T[] = [];
    let last: { source: number; key: SpineRecoveryKey } | undefined;
    for (const leg of legs) {
      const { queue, state } = sources[leg.source]!;
      let after = leg.after;
      for (;;) {
        const limit = Math.min(RECOVERY_PAGE_SIZE * 2, Math.max(count - out.length, 64));
        const page = this.options.kernel.reader.recoveryPage(queue, state, { order: "asc", after, through: leg.through, limit });
        for (const row of page) {
          const value = accept(row.record, state);
          if (value === undefined) continue;
          out.push(value);
          last = { source: leg.source, key: { updatedAt: row.updatedAt, id: row.id } };
          if (out.length >= count) {
            this.recoveryCursors.set(key, last);
            return out;
          }
        }
        if (page.length < limit) break;
        after = page.at(-1)!;
      }
    }
    if (last) this.recoveryCursors.set(key, last);
    return out;
  }

  listPendingPeerForwardDeliveries(options?: { limit?: number }): DeliveryIntent[] {
    return this.rotateRecovery("forward", [{ queue: "peer", state: "accepted" }, { queue: "peer", state: "deferred" }],
      options?.limit ?? 500, 5000, (row) => {
        const delivery = spineRecordToDelivery(row);
        return delivery.transport === "peer_broker" ? delivery : undefined;
      });
  }

  listPendingPeerMirrorDeliveries(options?: { limit?: number }): DeliveryIntent[] {
    return this.rotateRecovery("mirror", [{ queue: "peer", state: "peer_acked" }, { queue: "peer", state: "sent" }],
      options?.limit ?? 500, 5000, (row, status) => {
        const delivery = spineRecordToDelivery(row);
        if (delivery.transport !== "peer_broker" || !delivery.invocationId) return undefined;
        const submission = delivery.metadata?.peerSubmission;
        if (status === "sent" && !(isRecordObject(submission) && submission.version === 1 && submission.status === "unknown")) return undefined;
        const id = delivery.metadata?.peerFlightId;
        const flight = typeof id === "string" ? this.getFlight(id) : undefined;
        if (flight && flight.invocationId === delivery.invocationId && flight.targetAgentId === delivery.targetId
          && ["completed", "failed", "cancelled"].includes(flight.state)
          && !(status === "peer_acked" && delivery.metadata?.peerAcknowledgement)) {
          const invocation = this.getInvocation(delivery.invocationId);
          if (!invocation || invocation.requesterId === flight.requesterId) return undefined;
        }
        return delivery;
      });
  }

  *repliesTo(conversationId: string, requestId: string): IterableIterator<MessageRecord> {
    let before: string | undefined;
    do {
      const page = this.options.kernel.reader.listInternal("message", { conversationId }, { before, limit: SPINE_MAX_LIMIT });
      for (const row of page.items) {
        if (row.replyToMessageId === requestId) yield this.hydrateMessageRow(row);
      }
      before = page.nextCursor ?? undefined;
    } while (before);
  }

  listPendingWorkPromotionFlights(limit = 256): FlightRecord[] {
    // Oldest first, cancelled before failed before completed.
    return this.rotateRecovery("promotion", (["cancelled", "failed", "completed"] as const).map(state => ({ queue: "promotion" as const, state })),
      limit, 256, (row) => {
        const flight = spineRecordToFlight(row);
        const promotion = isRecordObject(flight.metadata?.workPromotion)
          ? flight.metadata.workPromotion
          : undefined;
        return promotion?.status === "pending" || flight.metadata?.workPromotionPending === true ? flight : undefined;
      });
  }

  /** Read lazily, a keyset page at a time, as the caller advances. */
  *pendingTerminalReports(): IterableIterator<FlightRecord> {
    for (const state of ["completed", "failed", "cancelled"] as const) {
      for (const row of this.recoveryQueue("terminalReport", state)) {
        const flight = spineRecordToFlight(row);
        const intent = pendingTerminalReport(flight);
        if (intent && matchesPendingTerminalReport(flight, intent)) yield flight;
      }
    }
  }

  /** Read lazily, a keyset page at a time, as the caller advances. */
  *pendingInvocationResultFlights(): IterableIterator<FlightRecord> {
    for (const row of this.recoveryQueue("resultReply", "completed")) {
      const flight = spineRecordToFlight(row);
      const intent = pendingInvocationResultReply(flight);
      if (intent && matchesPendingInvocationResultReply(flight, intent)) yield flight;
    }
  }

  async pendingTaskFollowups(invocationId: string): Promise<MessageRecord[]> {
    const inv = this.getInvocation(invocationId);
    if (!inv?.conversationId) return [];
    const currentFlight = this.getCurrentFlightForInvocation(invocationId);
    if (currentFlight && (currentFlight.state === "completed" || currentFlight.state === "failed" || currentFlight.state === "cancelled")) {
      return [];
    }
    const out: MessageRecord[] = [];
    for (const row of this.collectionPages("message", { conversationId: inv.conversationId })) {
      const msg = spineRecordToMessage(row);
      const followup = isRecordObject(msg.metadata?.taskFollowup) ? msg.metadata.taskFollowup : undefined;
      const matchesCanonical = followup?.invocationId === invocationId
        && !followup.cancel
        && msg.audience?.delivery === "none";
      const matchesLegacy = msg.metadata?.taskFollowupFor === invocationId
        && msg.metadata?.followupDelivered !== true;
      if (matchesCanonical || matchesLegacy) {
        out.push(this.hydrateMessageRow(row));
      }
    }
    return out;
  }

  readCursorsFor(ids: Iterable<string>): Record<string, ConversationReadCursor> {
    const cursors: Record<string, ConversationReadCursor> = {};
    for (const row of this.kernel.reader.listMembersInternal(ids)) {
      const cursor = spineRecordToReadCursor(row);
      if (cursor) cursors[`${cursor.conversationId}\u0000${cursor.actorId}`] = cursor;
    }
    return cursors;
  }

  getReadCursor(conversationId: string, actorId: string): ConversationReadCursor | undefined {
    const row = this.options.kernel.reader.get("member", memberCompositeId(conversationId, actorId)).record;
    return row ? (spineRecordToReadCursor(row) ?? undefined) : undefined;
  }

  listReadCursorsForConversation(conversationId: string): ConversationReadCursor[] {
    const out: ConversationReadCursor[] = [];
    for (const row of this.collectionPages("member", { conversationId })) {
      const cursor = spineRecordToReadCursor(row);
      if (cursor) out.push(cursor);
    }
    return out.sort((left, right) => right.updatedAt - left.updatedAt);
  }

  latestMessageForConversation(conversationId: string): MessageRecord | undefined {
    const page = this.options.kernel.reader.listInternal("message", { conversationId }, { limit: 1 });
    return page.items.length > 0 ? this.hydrateMessageRow(page.items[0]!) : undefined;
  }

  /**
   * Direct indexed Spine read path for `GET /v1/messages`, keeping durable
   * historical messages visible across restarts with zero full-history RAM load.
   */
  listMessages(
    input: ScoutBrokerMessageQuery = {},
    conversationsById?: Record<string, ConversationDefinition>,
  ): MessageRecord[] {
    const limit = typeof input.limit === "number" && Number.isFinite(input.limit) && input.limit > 0
      ? Math.min(input.limit, 500)
      : 100;
    const convCache = new Map<string, ConversationDefinition | undefined>();
    const loadConversation = (id: string): ConversationDefinition | undefined => {
      if (convCache.has(id)) return convCache.get(id);
      const fromMap = conversationsById?.[id];
      const conv = fromMap ?? this.getConversation(id);
      convCache.set(id, conv);
      return conv;
    };

    const participantId = input.participantId?.trim() || undefined;
    const since = input.since ?? undefined;

    let conversationIds: string[] | null = null;
    if (input.conversationId) {
      const requested = loadConversation(input.conversationId);
      const naturalKey = requested ? conversationNaturalKey(requested) : null;
      if (naturalKey && conversationsById) {
        const matched = conversationsWithNaturalKey(matchingConversations(conversationsById, naturalKey), naturalKey).map((c) => c.id);
        conversationIds = matched.length > 0 ? [...new Set(matched)] : [input.conversationId];
      } else {
        conversationIds = [input.conversationId];
      }
    }

    const matchesParticipant = (message: MessageRecord): boolean => {
      if (!participantId) return true;
      const conversation = (conversationsById && conversationDirectory(conversationsById)[message.conversationId]) ?? loadConversation(message.conversationId);
      const participantConversation = Boolean(conversation?.participantIds.includes(participantId));
      const directConversation = conversation?.kind === "direct" || conversation?.kind === "group_direct";
      const authored = message.actorId === participantId;
      const addressed = Boolean(message.mentions?.some((mention) => mention.actorId === participantId))
        || Boolean(message.audience?.notify?.includes(participantId))
        || Boolean(message.audience?.invoke?.includes(participantId))
        || Boolean(message.audience?.visibleTo?.includes(participantId));
      if (input.inboxOnly) {
        return addressed || (participantConversation && directConversation);
      }
      return authored || addressed || participantConversation;
    };

    type Candidate = { row: SpineRecordObject; msg: MessageRecord; conversationSeq?: number };
    // Equal timestamps used to follow conversation traversal (last_seq DESC, id DESC),
    // then message id DESC. Within a conversation the index already supplies that order.
    const newest = (a: Candidate, b: Candidate): number => {
      const byTime = b.msg.createdAt - a.msg.createdAt;
      if (byTime || a.conversationSeq === undefined || b.conversationSeq === undefined) return byTime;
      if (a.msg.conversationId === b.msg.conversationId) return 0;
      return b.conversationSeq - a.conversationSeq
        || Buffer.compare(Buffer.from(b.msg.conversationId), Buffer.from(a.msg.conversationId));
    };
    const byId = new Map<string, Candidate>();
    const collect = (rows: Array<{ record: SpineRecordObject; conversationSeq?: number }>): void => {
      for (const { record: row, conversationSeq } of rows) {
        const msg = spineRecordToMessage(row);
        if (byId.has(msg.id)) continue;
        if (typeof msg.body === "string" && isBrokerRequesterWaitTimeoutStatusMessage(msg)) continue;
        if (since !== undefined && msg.createdAt < since) continue;
        if (!matchesParticipant(msg)) continue;
        // For blob-backed status messages, hydrate before accepting so timeout status messages are filtered accurately.
        if (msg.class === "status" && typeof msg.body !== "string") {
          const hydrated = this.hydrateMessageRow(row);
          if (isBrokerRequesterWaitTimeoutStatusMessage(hydrated)) continue;
          byId.set(hydrated.id, { row, msg: hydrated, conversationSeq });
          continue;
        }
        byId.set(msg.id, { row, msg, conversationSeq });
      }
    };

    let cutoffCreatedAt = Number.NEGATIVE_INFINITY;
    const refreshCutoff = (): void => {
      if (byId.size < limit) return;
      const top = [...byId.values()].sort(newest);
      cutoffCreatedAt = top[limit - 1]!.msg.createdAt;
      if (byId.size > limit * 4) {
        byId.clear();
        for (const entry of top.slice(0, limit * 2)) {
          byId.set(entry.msg.id, entry);
        }
      }
    };

    const pageLimit = Math.min(SPINE_MAX_LIMIT, Math.max(limit * 2, 100));
    const collectStreamByCreatedAt = (filter: { global?: boolean; conversationId?: string; actorId?: string }): void => {
      let beforeCreatedAt: number | undefined;
      let beforeId: string | undefined;
      while (true) {
        const page = this.options.kernel.reader.listMessagesByCreatedAt({
          ...filter,
          since,
          beforeCreatedAt,
          beforeId,
          limit: filter.global && beforeId === undefined ? limit : pageLimit,
        });
        if (page.items.length === 0) break;
        collect(page.items);
        refreshCutoff();
        const last = page.items[page.items.length - 1]!;
        // Read through the whole cutoff millisecond, even if a tie spans pages.
        if (page.nextCreatedAt === undefined || page.nextCreatedAt < cutoffCreatedAt) break;
        beforeCreatedAt = last.createdAt;
        beforeId = last.id;
      }
    };

    const convSortKey = (stat: { lastMessageAt: number; messageCount: number } | undefined): number => {
      if (!stat) return Number.POSITIVE_INFINITY;
      if (stat.messageCount === 0) return -1;
      return stat.lastMessageAt > 0 ? stat.lastMessageAt : Number.POSITIVE_INFINITY;
    };

    if (conversationIds) {
      const stats = this.options.kernel.reader.getConversationMessageStats(conversationIds);
      const ordered = [...conversationIds].sort(
        (lhs, rhs) => convSortKey(stats.get(rhs)) - convSortKey(stats.get(lhs)),
      );
      for (const convId of ordered) {
        const stat = stats.get(convId);
        if (stat && stat.messageCount === 0) continue;
        if (stat && stat.lastMessageAt > 0) {
          if (since !== undefined && stat.lastMessageAt < since) break;
          if (cutoffCreatedAt > Number.NEGATIVE_INFINITY && stat.lastMessageAt < cutoffCreatedAt) break;
        }
        collectStreamByCreatedAt({ conversationId: convId });
      }
    } else if (participantId) {
      const memberConvIds = new Set<string>(
        this.options.kernel.reader.listMemberConversationIds(participantId),
      );
      if (conversationsById) {
        for (const conv of Object.values(conversationsById)) {
          if (conv.participantIds.includes(participantId)) memberConvIds.add(conv.id);
        }
      }
      const stats = this.options.kernel.reader.getConversationMessageStats(memberConvIds);
      const ordered = [...memberConvIds].sort(
        (lhs, rhs) => convSortKey(stats.get(rhs)) - convSortKey(stats.get(lhs)),
      );
      for (const cid of ordered) {
        const stat = stats.get(cid);
        if (stat && stat.messageCount === 0) continue;
        if (stat && stat.lastMessageAt > 0) {
          if (since !== undefined && stat.lastMessageAt < since) break;
          if (cutoffCreatedAt > Number.NEGATIVE_INFINITY && stat.lastMessageAt < cutoffCreatedAt) break;
        }
        collectStreamByCreatedAt({ conversationId: cid });
      }
      collectStreamByCreatedAt({ actorId: participantId });
    } else {
      collectStreamByCreatedAt({ global: true });
    }

    return [...byId.values()]
      .sort(newest)
      .slice(0, limit)
      .map(({ row, msg }) => (typeof msg.body === "string" && typeof row.bodyRef !== "string" ? msg : this.hydrateMessageRow(row)))
      .reverse();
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

    // These streams are independent reads. Do not hold the broker's HTTP loop
    // through every cold conversation, flight and invocation page in one turn.
    // Yield only between completed transactions, never with a cursor open.
    let lastTurn = performance.now();
    const yieldTurn = async () => {
      await pause(1);
      lastTurn = performance.now();
    };

    // Messages (always indexed: by conversationId, by actorId, or across the most recent conversations)
    const msgRows: SpineRecordObject[] = [];
    if (options.conversationId || options.actorId || options.agentId) {
      const msgFilter: Record<string, unknown> = {};
      if (options.conversationId) msgFilter.conversationId = options.conversationId;
      else if (options.actorId) msgFilter.actorId = options.actorId;
      else if (options.agentId) msgFilter.actorId = options.agentId;
      msgRows.push(...this.collectionPages("message", msgFilter, limit));
    } else {
      const recentConvs = [...this.collectionPages("conversation", {}, Math.min(20, limit))];
      const perConvLimit = Math.max(2, Math.ceil(limit / Math.max(1, recentConvs.length)));
      for (const conv of recentConvs) {
        const convId = typeof conv.id === "string" ? conv.id : "";
        if (!convId) continue;
        if (performance.now() - lastTurn >= 8) await yieldTurn();
        msgRows.push(...this.collectionPages("message", { conversationId: convId }, perConvLimit));
      }
    }
    for (const row of msgRows) {
      const msg = this.hydrateMessageRow(row);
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
        summary: (msg.body ?? "").replace(/\s+/g, " ").trim().slice(0, 240),
        payload: msg.metadata,
      });
    }

    // Flights
    await yieldTurn();
    const flightFilter: Record<string, unknown> = {};
    if (options.agentId) flightFilter.targetActorId = options.agentId;
    for (const row of this.collectionPages("flight", flightFilter, limit)) {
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
    await yieldTurn();
    const invFilter: Record<string, unknown> = {};
    if (options.conversationId) invFilter.conversationId = options.conversationId;
    else if (options.agentId) invFilter.targetActorId = options.agentId;
    else if (options.actorId) invFilter.requesterId = options.actorId;
    for (const row of this.collectionPages("invocation", invFilter, limit)) {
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

  // Questions stay in aux. Work reads follow the canonical migration phase.

  getCollaborationRecord(recordId: string): CollaborationRecord | undefined {
    return this.kernel.reader.readInternal(db => {
      const aux = this.aux?.getCollaborationRecord(recordId);
      if (workMigrationPhase(db) !== "spine_authoritative") return aux;
      return spineWorkRecord(db, recordId) ?? (aux?.kind === "question" ? aux : undefined);
    });
  }

  /** Bounded fixed-statement durable read for closed board work items since `sinceMs`. */
  queryBoardClosedWork(query: BoardClosedWorkQuery): BoardClosedWorkPage {
    return this.kernel.reader.readInternal(db => {
      if (this.aux) return this.aux.queryBoardClosedWork(query, db);
      if (workMigrationPhase(db) !== "spine_authoritative") {
        return { stationCounts: {}, records: [], hasMoreByStation: {} };
      }
      return SQLiteControlPlaneStore.queryBoardClosedWorkOnSpine(db, query);
    });
  }

  /** These work items, read as one batch. An id with no work item is left out. */
  getWorkItems(workIds: readonly string[]): WorkItemRecord[] {
    return this.kernel.reader.readInternal(db => workMigrationPhase(db) === "spine_authoritative"
      ? spineWorkRecords(db, workIds)
      : (this.aux?.getCollaborationRecords(workIds) ?? []).filter((record): record is WorkItemRecord => record.kind === "work_item"));
  }

  listCollaborationRecords(
    options?: Parameters<SQLiteControlPlaneStore["listCollaborationRecords"]>[0],
  ): CollaborationRecord[] {
    return this.kernel.reader.readInternal((db) => {
      const resolvedOptions = options?.conversationId && options.includeThreads && !options.threadConversationIds
        ? {
          ...options,
          threadConversationIds: db.query<{ id: string }>(
            "SELECT id FROM conversation WHERE kind = 'thread' AND json_extract(data_json, '$.parentConversationId') = ?1",
          ).all(options.conversationId).map((row) => row.id),
        }
        : options;
      return workMigrationPhase(db) === "spine_authoritative"
        ? SQLiteControlPlaneStore.readCollaborationRecordsPage(this.aux?.readerDb, resolvedOptions, db)
        : this.aux?.listCollaborationRecords(resolvedOptions) ?? [];
    });
  }

  listCollaborationEvents(
    options?: Parameters<SQLiteControlPlaneStore["listCollaborationEvents"]>[0],
  ): CollaborationEvent[] {
    return this.kernel.reader.readInternal(db => workMigrationPhase(db) === "spine_authoritative"
      ? SQLiteControlPlaneStore.readCollaborationEventsPage(this.aux?.readerDb, options, db)
      : this.aux?.listCollaborationEvents(options) ?? []);
  }

  latestCollaborationEvents(recordIds: Iterable<string>): Map<string, CollaborationEvent> {
    return this.kernel.reader.readInternal(db => {
      if (workMigrationPhase(db) !== "spine_authoritative") return this.aux?.latestCollaborationEvents([...recordIds]) ?? new Map();
      const latest = new Map<string, CollaborationEvent>();
      for (const recordId of new Set(recordIds)) {
        if (!recordId) continue;
        const [event] = SQLiteControlPlaneStore.readCollaborationEventsPage(this.aux?.readerDb, { recordId, limit: 1 }, db);
        if (event) latest.set(recordId, event);
      }
      return latest;
    });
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
    const seenInvocationIds = new Set<string>();
    const out: InvocationRequest[] = [];
    for (const state of ACTIVE_FLIGHT_STATES) {
      for (const row of this.collectionPages("flight", { state })) {
        const flight = spineRecordToFlight(row);
        if (!flight.invocationId || seenInvocationIds.has(flight.invocationId)) continue;
        seenInvocationIds.add(flight.invocationId);
        const inv = this.getInvocation(flight.invocationId);
        if (!inv || inv.metadata?.humanOwned !== true) continue;
        const current = this.getCurrentFlightForInvocation(inv.id);
        if (current && current.state !== "completed" && current.state !== "failed" && current.state !== "cancelled") {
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
    const aux = this.options.aux;
    if (query.kind === "workRun") return this.kernel.reader.readInternal(db => aux.budget(query, db));
    return aux.budget(query);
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

  listScoutDispatches(options?: { limit?: number; askedLabel?: string; invocationId?: string; before?: number; beforeId?: string }): ScoutDispatchRecord[] {
    return this.options.aux?.listScoutDispatches(options) ?? [];
  }

  // ── ThreadEventPlane & Message Reactions (Spine-authoritative) ────────────

  private threadEventHydrators(): SpineThreadEventHydrators {
    const aux = this.options.aux;
    return {
      readMessages: (ids) => this.readMessages(ids),
      readFlights: (ids) => this.readFlights(ids),
      readCollaborationRecords: aux ? (ids) => aux.readCollaborationRecordsByIds(ids) : undefined,
      readCollaborationEvents: aux ? (ids) => aux.readCollaborationEventsByIds(ids) : undefined,
    };
  }

  private reactionLookup(): SpineReactionLookup {
    return {
      getMessage: (messageId) => this.getMessage(messageId),
      getConversation: (conversationId) => this.getConversation(conversationId),
      hasActor: (actorId) => Boolean(this.options.kernel.reader.get("actor", actorId).record),
    };
  }

  upsertMessageReaction(input: {
    channelId: string;
    messageId: string;
    actorId: string;
    emoji: string;
    createdAt: number;
  }): { replayed: boolean } {
    return upsertSpineMessageReaction(this.options.kernel.writer.db, this.reactionLookup(), input);
  }

  removeMessageReaction(input: {
    channelId: string;
    messageId: string;
    actorId: string;
    emoji: string;
  }): { replayed: boolean } {
    const spine = removeSpineMessageReaction(this.options.kernel.writer.db, this.reactionLookup(), input);
    let auxDeleted = 0;
    if (this.options.aux) {
      try {
        auxDeleted = this.options.aux.deleteLegacyMessageReaction({
          messageId: input.messageId,
          actorId: input.actorId,
          emoji: input.emoji,
        });
      } catch {
        auxDeleted = 0;
      }
    }
    return { replayed: spine.deleted + auxDeleted === 0 };
  }

  listMessageReactions(channelId: string): MessageReactionRecord[] {
    const spineRows = this.options.kernel.reader.readInternal((db) =>
      listSpineMessageReactions(db, channelId),
    );
    const auxRows = this.options.aux ? this.options.aux.listMessageReactions(channelId) : [];
    if (auxRows.length === 0) return spineRows;
    if (spineRows.length === 0) return auxRows;
    const merged = new Map<string, MessageReactionRecord>();
    for (const row of auxRows) {
      merged.set(`${row.messageId}\0${row.actorId}\0${row.emoji}`, row);
    }
    for (const row of spineRows) {
      merged.set(`${row.messageId}\0${row.actorId}\0${row.emoji}`, row);
    }
    return [...merged.values()].sort((a, b) => a.createdAt - b.createdAt || a.emoji.localeCompare(b.emoji));
  }

  pruneThreadEvents(options: { cutoff: number; maxRows?: number }): number {
    return pruneSpineThreadEvents(this.options.kernel.writer.db, options);
  }

  async oldestThreadSeq(conversationId: string): Promise<number> {
    const spineOldest = this.options.kernel.reader.readInternal((db) =>
      oldestSpineThreadSeq(db, conversationId),
    );
    const auxOldest = this.options.aux?.oldestThreadSeq(conversationId) ?? 0;
    if (spineOldest > 0 && auxOldest > 0) return Math.min(spineOldest, auxOldest);
    return spineOldest || auxOldest;
  }

  async latestThreadSeq(conversationId: string): Promise<number> {
    const spineLatest = this.options.kernel.reader.readInternal((db) =>
      latestSpineThreadSeq(db, conversationId),
    );
    const auxLatest = this.options.aux?.latestThreadSeq(conversationId) ?? 0;
    return Math.max(spineLatest, auxLatest);
  }

  async listThreadEvents(options: {
    conversationId: string;
    afterSeq?: number;
    limit?: number;
  }): Promise<ThreadEventEnvelope[]> {
    const limit = options.limit ?? 500;
    const hydrators = this.threadEventHydrators();
    const rawSpineRows = this.options.kernel.reader.readInternal((db) =>
      readSpineThreadEventRows(db, options),
    );
    const spineEvents = hydrateSpineThreadEventRows(rawSpineRows, hydrators);
    if (!this.options.aux) return spineEvents;
    const auxOldest = this.options.aux.oldestThreadSeq(options.conversationId);
    const afterSeq = options.afterSeq ?? 0;
    const firstSpineSeq = spineEvents[0]?.seq ?? Number.POSITIVE_INFINITY;
    if (auxOldest === 0 || auxOldest >= firstSpineSeq) {
      return spineEvents;
    }
    const auxEvents = this.options.aux.listThreadEvents({
      conversationId: options.conversationId,
      afterSeq,
      limit,
    });
    if (auxEvents.length === 0) return spineEvents;
    const byId = new Map<string, ThreadEventEnvelope>();
    for (const event of auxEvents) {
      if (event.seq >= firstSpineSeq) continue;
      // Hydrate legacy aux thread_events against Spine so messages corrected or
      // flights settled after the Seam 7 double-write cut never replay stale rows.
      if (event.kind === "message.posted") {
        const msgId = (event.payload as { message?: { id?: string } })?.message?.id;
        const spineMsg = msgId ? this.getMessage(msgId) : undefined;
        if (spineMsg) {
          byId.set(event.id, { ...event, payload: { message: spineMsg } as ThreadEventEnvelope["payload"] });
          continue;
        }
      } else if (event.kind === "flight.updated") {
        const fltId = (event.payload as { flight?: { id?: string } })?.flight?.id;
        const spineFlt = fltId ? this.getFlight(fltId) : undefined;
        if (spineFlt) {
          byId.set(event.id, { ...event, payload: { flight: spineFlt } as ThreadEventEnvelope["payload"] });
          continue;
        }
      }
      byId.set(event.id, event);
    }
    for (const event of spineEvents) {
      byId.set(event.id, event);
    }
    return [...byId.values()]
      .sort((a, b) => a.seq - b.seq)
      .slice(0, limit);
  }

  async getThreadSnapshot(conversationId: string): Promise<ThreadSnapshot | null> {
    const conversation = this.getConversation(conversationId);
    if (!conversation) {
      return null;
    }
    const latestSeq = await this.latestThreadSeq(conversationId);
    const rawMessageRows = this.options.kernel.reader.readInternal((db) =>
      readSpineThreadSnapshotMessageRows(db, conversation.id),
    );
    const messages = formatSpineThreadSnapshotMessages(
      rawMessageRows,
      conversation,
      (row) => this.hydrateMessageRow(row),
    );
    const activeFlights = this.options.kernel.reader.readInternal((db) =>
      listSpineThreadSnapshotFlights(db, conversation, spineRecordToFlight),
    );
    const collaboration = this.options.aux
      ? this.options.aux.listThreadCollaboration(conversation)
      : [];
    return {
      conversation,
      latestSeq,
      messages,
      collaboration,
      activeFlights,
    };
  }
}
