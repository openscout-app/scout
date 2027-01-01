import { invocationWorkId, isFailedWork, projectWorkFlight } from "./broker-failed-work.js";
import { createHash } from "node:crypto";
import { isTerminalFlightState } from "./broker-local-invocation-helpers.js";

import {
  WORK_HANDOFF_METADATA_KEY,
  WORK_REVISION_METADATA_KEY,
  taskReadyOf,
  assertValidCollaborationEvent,
  assertValidCollaborationRecord,
  bindRunContract,
  rolePassAssignmentId,
  workClaimOf,
  workClaimStatus,
  workHandoffOutlivesFlight,
  workRevisionOf,
  type CollaborationEvent,
  type CollaborationPriority,
  type CollaborationRecord,
  type FlightRecord,
  type InvocationRequest,
  type ScoutDeliverRequest,
  type WorkItemRecord,
} from "@openscout/protocol";

import type { BrokerJournalEntry } from "./broker-mutations.js";
import { invalidateLapsedOffer } from "./broker-work-claims.js";
import { isCollaborationDormant } from "./registry.js";
import { planDoneWorkItem, planReadyWorkItem, TASK_READY_PRIOR_ACCEPTANCE_KEY } from "./broker-task-ready.js";

type DurableStore = {
  runWrite<T>(work: () => Promise<T>): Promise<T>;
  commitEntries(
    entries: BrokerJournalEntry | BrokerJournalEntry[],
    applyRuntime: (entries: BrokerJournalEntry[]) => Promise<void>,
    options?: { enqueueProjection?: boolean },
  ): Promise<BrokerJournalEntry[]>;
  applyProjectedEntries(entries: BrokerJournalEntry | BrokerJournalEntry[]): Promise<void>;
};

type WorkItemRuntime = {
  collaborationRecord(recordId: string): CollaborationRecord | undefined;
  flight(flightId: string): FlightRecord | undefined;
  flightForInvocation(invocationId: string): FlightRecord | undefined;
  upsertFlight(flight: FlightRecord, options?: { preserveCurrent?: boolean }): Promise<void>;
  upsertCollaboration(record: CollaborationRecord): Promise<void>;
  appendCollaborationEvent(event: CollaborationEvent): Promise<void>;
};

export type DeliveryWorkItemResolution = {
  record: CollaborationRecord | null;
  collaborationRecordId?: string;
  pendingCreation?: { record: CollaborationRecord; event: CollaborationEvent };
};

export type BrokerWorkItemStoreOptions = {
  runtime: WorkItemRuntime;
  durableStore: DurableStore;
  createId: (prefix: string) => string;
  /** Journal state remains canonical even if the runtime apply callback failed. */
  durableFlight?: (flightId: string) => FlightRecord | undefined;
  durableCurrentFlight?: (invocationId: string) => FlightRecord | undefined;
  durableWorkItem?: (workId: string) => CollaborationRecord | undefined;
  newestFlightForWork?: (workId: string) => FlightRecord | undefined;
  /** Gives a runtime-driven state change its lifecycle placement and ledger move. */
  placeWorkChange?: (
    before: CollaborationRecord,
    after: CollaborationRecord,
    context: { now: number; actorId: string; moveId: string },
  ) => { record: CollaborationRecord; move?: unknown };
  warn?: (message: string, error: unknown) => void;
  /** Ready work waits on the operator, whoever asked for it. */
  operatorActorId?: string;
};

export type RecordDeliveryWorkItemInput = {
  payload: ScoutDeliverRequest;
  requestId: string;
  requesterId: string;
  targetAgentId: string;
  conversationId: string;
  createdAt: number;
};

/** Let timers, health probes and I/O run before the next recovery item. */
const yieldTurn = (): Promise<void> => new Promise(resolve => setImmediate(resolve));

function metadataStringValue(metadata: Record<string, unknown> | undefined, key: string): string | null {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizeScoutLabels(labels: string[] | undefined): string[] {
  if (!labels) {
    return [];
  }

  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const label of labels) {
    const trimmed = label.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

function mergeScoutLabels(
  left: string[] | undefined,
  right: string[] | undefined,
): string[] | undefined {
  const merged = normalizeScoutLabels([...(left ?? []), ...(right ?? [])]);
  return merged.length ? merged : undefined;
}

function normalizeComparableDeliveryValue(value: unknown): unknown {
  if (value === undefined) {
    return undefined;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => normalizeComparableDeliveryValue(entry));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, entry]) => entry !== undefined)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, entry]) => [key, normalizeComparableDeliveryValue(entry)] as const),
    );
  }
  return value;
}

function sameDeliveryWorkItemValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(normalizeComparableDeliveryValue(left))
    === JSON.stringify(normalizeComparableDeliveryValue(right));
}

function sameDeliveryWorkItemLabels(left: string[] | undefined, right: string[] | undefined): boolean {
  return sameDeliveryWorkItemValue(left ?? [], right ?? []);
}

function metadataContainsDeliveryWorkItemValues(
  existing: Record<string, unknown> | undefined,
  expected: Record<string, unknown> | undefined,
): boolean {
  for (const [key, value] of Object.entries(expected ?? {})) {
    if (value === undefined) {
      continue;
    }
    if (!sameDeliveryWorkItemValue(existing?.[key], value)) {
      return false;
    }
  }
  return true;
}

function deliveryWorkItemFingerprint(record: CollaborationRecord): string {
  const metadata = { ...(record.metadata ?? {}) };
  delete metadata.deliveryWorkItemFingerprint;
  const identity = normalizeComparableDeliveryValue({
    title: record.title,
    summary: record.summary,
    acceptanceState: record.acceptanceState,
    createdById: record.createdById,
    ownerId: record.ownerId,
    nextMoveOwnerId: record.nextMoveOwnerId,
    conversationId: record.conversationId,
    parentId: record.parentId,
    priority: record.priority,
    labels: record.labels,
    ...(record.kind === "work_item" && record.runContract ? { runContract: record.runContract } : {}),
    requestedById: record.kind === "work_item" ? record.requestedById : undefined,
    metadata,
  });
  return createHash("sha256")
    .update(JSON.stringify(identity))
    .digest("hex");
}

export function existingDeliveryWorkItemMatches(
  existing: CollaborationRecord,
  proposed: CollaborationRecord,
): boolean {
  if (existing.kind !== "work_item" || proposed.kind !== "work_item") {
    return false;
  }

  const existingFingerprint = metadataStringValue(
    existing.metadata,
    "deliveryWorkItemFingerprint",
  );
  if (existingFingerprint) {
    return existingFingerprint === deliveryWorkItemFingerprint(proposed);
  }

  return existing.title === proposed.title
    && (existing.summary ?? "") === (proposed.summary ?? "")
    && existing.createdById === proposed.createdById
    && existing.conversationId === proposed.conversationId
    && existing.parentId === proposed.parentId
    && existing.priority === proposed.priority
    && sameDeliveryWorkItemLabels(existing.labels, proposed.labels)
    && sameDeliveryWorkItemValue(existing.runContract, proposed.runContract)
    && existing.requestedById === proposed.requestedById
    && metadataContainsDeliveryWorkItemValues(existing.metadata, proposed.metadata);
}


export type WorkPromotionIntent = {
  version: 1;
  status: "pending" | "applied" | "superseded";
  workId: string;
  invocationId: string;
  flightId: string;
  flightState: FlightRecord["state"];
  conversationId?: string;
  messageId?: string;
  eventId: string;
  expectedRecordHash: string | null;
  at: number;
  settledAt?: number;
  /** Why a superseded intent was settled without a promotion, when it was not a newer change. */
  settledReason?: "baseline_unavailable" | "handed_off";
};

/** How many recovery promotions run between yields to the event loop. */
export const WORK_PROMOTION_RECOVERY_CHUNK = 16;

function workPromotionEventId(flight: FlightRecord, workId: string): string {
  return `work-flight-${createHash("sha256").update(JSON.stringify([workId, flight.invocationId, flight.id])).digest("hex").slice(0, 32)}`;
}

function workRecordHash(record: CollaborationRecord): string {
  return createHash("sha256").update(JSON.stringify(normalizeComparableDeliveryValue(record))).digest("hex");
}

function workItemProtected(record: CollaborationRecord, settling = false): boolean {
  return record.kind !== "work_item" || record.state === "done" || record.state === "cancelled"
    || (record.acceptanceState === "accepted" && !(settling && record.runContract))
    // Board owns a Board item's state: its custodian settles the task, and the result returns as an event.
    || record.externalContext?.source.adapterId === "vercel-board";
}

/** The operator's own Done needs no second review of the move into done. */
function confirmPlacement(record: CollaborationRecord): CollaborationRecord {
  const placement = record.metadata?.workPlacement as { reviewPending?: boolean } | undefined;
  if (!placement?.reviewPending) return record;
  const { reviewPending: _settled, ...settled } = placement;
  return { ...record, metadata: { ...record.metadata, workPlacement: settled } };
}

export class BrokerWorkItemStore {
  constructor(private readonly options: BrokerWorkItemStoreOptions) {}

  /** Called synchronously inside the terminal flight's canonical writer. */
  readonly prepareTerminalWorkPromotion = (
    flight: FlightRecord,
    invocation: InvocationRequest | undefined,
    previous?: FlightRecord,
  ): FlightRecord => {
    const { workPromotion: _untrusted, ...metadata } = flight.metadata ?? {};
    previous = this.options.durableFlight?.(flight.id) ?? previous;
    if (previous?.metadata?.workPromotion !== undefined) {
      return { ...flight, metadata: { ...metadata, workPromotion: previous.metadata.workPromotion } };
    }
    const workId = invocation && invocationWorkId(invocation);
    if (!invocation || !workId || !isTerminalFlightState(flight.state)) return { ...flight, metadata };
    const record = this.options.durableWorkItem ? this.options.durableWorkItem(workId) : this.options.runtime.collaborationRecord(workId);
    if (record && workItemProtected(record)) return { ...flight, metadata };
    const intent: WorkPromotionIntent = {
      version: 1, status: "pending", workId, invocationId: invocation.id, flightId: flight.id,
      flightState: flight.state, conversationId: invocation.conversationId, messageId: invocation.messageId, eventId: workPromotionEventId(flight, workId),
      expectedRecordHash: record ? workRecordHash(record) : null, at: flight.completedAt ?? Date.now(),
    };
    // The lead ended its turn, but the work is offered or already someone else's: settle the intent here.
    if (workHandoffOutlivesFlight(record, { targetAgentId: flight.targetAgentId, askedAt: invocation.createdAt })) {
      return { ...flight, metadata: { ...metadata, workPromotion: { ...intent, status: "superseded", settledAt: intent.at, settledReason: "handed_off" } } };
    }
    return { ...flight, metadata: { ...metadata, workPromotion: intent } };
  };

  /** The newest flight that says anything about the work. One that a handoff outlived does not. */
  private evidenceFlight(workId: string): FlightRecord | undefined {
    const newest = this.options.newestFlightForWork?.(workId);
    const promotion = newest?.metadata?.workPromotion as Partial<WorkPromotionIntent> | undefined;
    return promotion?.settledReason === "handed_off" ? undefined : newest;
  }

  /**
   * Bounded caller-owned pages; one failed record cannot block another. The
   * sweep yields to the event loop every WORK_PROMOTION_RECOVERY_CHUNK flights
   * and reports what stays pending in one line, not one stack trace per flight.
   */
  readonly recoverTerminalWorkPromotions = async (flights: Iterable<FlightRecord>): Promise<{ attempted: number; pending: number }> => {
    let attempted = 0;
    let pending = 0;
    let first: { flightId: string; error: unknown } | undefined;
    for (const flight of flights) {
      if (attempted > 0 && attempted % WORK_PROMOTION_RECOVERY_CHUNK === 0) {
        await yieldTurn();
      }
      attempted += 1;
      try { await this.applyTerminalWorkPromotion(flight.id); }
      catch (error) {
        pending += 1;
        first ??= { flightId: flight.id, error };
      }
    }
    if (first) {
      const reason = first.error instanceof Error ? first.error.message : String(first.error);
      this.options.warn?.(
        `[openscout-runtime] work promotion recovery: ${pending} of ${attempted} flight(s) remain pending (first ${first.flightId}: ${reason})`,
        undefined,
      );
    }
    return { attempted, pending };
  };

  /** Prepare canonical data; the acceptance writer rechecks and commits it with the ask. */
  readonly prepareDeliveryWorkItemIfNeeded = async (input: RecordDeliveryWorkItemInput): Promise<DeliveryWorkItemResolution> => {
    const record = this.buildDeliveryWorkItem(input);
    if (!record) return this.deliveryWorkItemResolutionForTell(input.payload);
    const existing = this.options.runtime.collaborationRecord(record.id);
    if (existing) return existingDeliveryWorkItemMatches(existing, record)
      ? { record: existing, collaborationRecordId: existing.id } : { record: null };
    const event = this.buildDeliveryWorkItemCreatedEvent(record, input);
    assertValidCollaborationRecord(record);
    assertValidCollaborationEvent(event, record);
    return { record, collaborationRecordId: record.id, pendingCreation: { record, event } };
  };

  readonly recordDeliveryWorkItemIfNeeded = async (
    input: RecordDeliveryWorkItemInput,
  ): Promise<DeliveryWorkItemResolution> => {
    const record = this.buildDeliveryWorkItem(input);
    if (!record) {
      return this.deliveryWorkItemResolutionForTell(input.payload);
    }

    const result = await this.options.durableStore.runWrite(async (): Promise<DeliveryWorkItemResolution & { entries?: BrokerJournalEntry[] }> => {
      const existing = this.options.runtime.collaborationRecord(record.id);
      if (existing) {
        if (existingDeliveryWorkItemMatches(existing, record)) {
          return {
            record: existing,
            collaborationRecordId: existing.id,
          };
        }
        return { record: null };
      }

      const event = this.buildDeliveryWorkItemCreatedEvent(record, input);
      assertValidCollaborationRecord(record);
      assertValidCollaborationEvent(event, record);
      const entries = await this.options.durableStore.commitEntries(
        [
          { kind: "collaboration.record", record },
          { kind: "collaboration.event.record", event },
        ],
        async (retainedEntries) => {
          for (const entry of retainedEntries) {
            if (entry.kind === "collaboration.record") {
              await this.options.runtime.upsertCollaboration(entry.record);
            } else if (entry.kind === "collaboration.event.record") {
              await this.options.runtime.appendCollaborationEvent(entry.event);
            }
          }
        },
        { enqueueProjection: false },
      );
      return {
        record,
        collaborationRecordId: record.id,
        entries,
      };
    });

    if (result.entries) {
      await this.options.durableStore.applyProjectedEntries(result.entries);
    }
    return {
      record: result.record,
      ...(result.collaborationRecordId ? { collaborationRecordId: result.collaborationRecordId } : {}),
    };
  };

  readonly deliveryWorkItemResolutionForTell = (payload: ScoutDeliverRequest): DeliveryWorkItemResolution => {
    // A role pass never links a card: its end would move the card and start another pass.
    if (rolePassAssignmentId(payload.invocationMetadata)) return { record: null };
    const collaborationRecordId = payload.collaborationRecordId?.trim();
    return {
      record: null,
      ...(collaborationRecordId ? { collaborationRecordId } : {}),
    };
  };

  readonly promoteInvocationFlightToWork = async (
    _invocation: InvocationRequest,
    flight: FlightRecord,
    _output: string | undefined,
  ): Promise<void> => this.applyTerminalWorkPromotion(flight.id);

  private readonly applyTerminalWorkPromotion = async (flightId: string): Promise<void> => {
    const entries = await this.options.durableStore.runWrite(async () => {
      const flight = this.options.durableFlight ? this.options.durableFlight(flightId) : this.options.runtime.flight(flightId);
      const intent = flight?.metadata?.workPromotion as WorkPromotionIntent | undefined;
      if (!flight || !intent || intent.status !== "pending") return [];
      if (intent.version !== 1 || !isTerminalFlightState(flight.state)
        || intent.flightId !== flight.id || intent.invocationId !== flight.invocationId
        || intent.flightState !== flight.state || typeof intent.workId !== "string" || !intent.workId
        || intent.eventId !== workPromotionEventId(flight, intent.workId)
        || (intent.expectedRecordHash !== null && (typeof intent.expectedRecordHash !== "string" || !intent.expectedRecordHash))
        || !Number.isFinite(intent.at) || (flight.completedAt !== undefined && intent.at !== flight.completedAt)) {
        throw new Error("Malformed work promotion intent; automatic recovery held");
      }
      // No work item existed when the flight ended, so no baseline can prove the
      // record unchanged. That never changes: settle the intent once instead of
      // retrying it on every sweep.
      if (intent.expectedRecordHash === null) return this.settleSuperseded(flight, intent, "baseline_unavailable");
      const record = this.options.durableWorkItem ? this.options.durableWorkItem(intent.workId) : this.options.runtime.collaborationRecord(intent.workId);
      if (!record) throw new Error(`Work item ${intent.workId} is unavailable; promotion remains pending`);
      const latest = this.evidenceFlight(intent.workId) ?? flight;
      const current = this.options.durableCurrentFlight?.(latest.invocationId) ?? this.options.runtime.flightForInvocation(latest.invocationId);
      if (current?.id !== latest.id || record.kind !== "work_item" || workItemProtected(record)
        || (latest.state === "failed" && record.state === "waiting" && record.waitingOn && !isFailedWork(record))
        || (latest.id !== flight.id && record.metadata?.lastFlightId === latest.id && record.metadata?.lastFlightState === latest.state)
        || record.updatedAt > intent.at || workRecordHash(record) !== intent.expectedRecordHash) {
        return this.settleSuperseded(flight, intent);
      }
      // Reconstruct only from durable identifiers; no execution or network work.
      const invocation = { id: flight.invocationId, conversationId: intent.conversationId, messageId: intent.messageId };
      const now = intent.at;
      const promotedRecord = projectWorkFlight(record, latest, now, { operatorActorId: this.options.operatorActorId });
      const nextEventKind = latest.state === "completed" ? promotedRecord.state === "review" ? "review_requested" : "done"
        : latest.state === "failed" || latest.state === "cancelled" ? "cancelled" : "progressed";
      const summary = promotedRecord.progress?.summary;

      const placed = this.options.placeWorkChange?.(record, promotedRecord, {
        now, actorId: flight.targetAgentId, moveId: `${intent.eventId}:move`,
      });
      const candidateRecord = invalidateLapsedOffer(placed?.record ?? promotedRecord);
      const nextRecord = workRevisionOf(candidateRecord) > workRevisionOf(record)
        ? candidateRecord
        : {
          ...candidateRecord,
          metadata: {
            ...(candidateRecord.metadata ?? {}),
            [WORK_REVISION_METADATA_KEY]: workRevisionOf(record) + 1,
          },
        };
      const event: CollaborationEvent = {
        id: intent.eventId,
        recordId: nextRecord.id,
        recordKind: "work_item",
        kind: nextEventKind,
        actorId: flight.targetAgentId,
        at: now,
        summary,
        metadata: {
          source: "broker",
          invocationId: latest.invocationId,
          flightId: latest.id,
          flightState: latest.state,
          ...(latest.id !== flight.id ? { supersededFlightId: flight.id } : {}),
          conversationId: invocation.conversationId,
          messageId: invocation.messageId,
          ...(placed?.move ? { workMove: placed.move } : {}),
        },
      };
      assertValidCollaborationRecord(nextRecord);
      assertValidCollaborationEvent(event, nextRecord);
      const acknowledged = { ...flight, metadata: { ...flight.metadata,
        workPromotion: { ...intent, status: "applied", settledAt: Date.now() },
      } };
      return this.options.durableStore.commitEntries(
        [
          { kind: "collaboration.record", record: nextRecord },
          { kind: "collaboration.event.record", event },
          { kind: "flight.record", flight: acknowledged, preserveCurrent: true },
        ],
        async (retainedEntries) => {
          for (const entry of retainedEntries) {
            if (entry.kind === "collaboration.record") await this.options.runtime.upsertCollaboration(entry.record);
            else if (entry.kind === "collaboration.event.record") await this.options.runtime.appendCollaborationEvent(entry.event);
            else if (entry.kind === "flight.record") await this.options.runtime.upsertFlight(entry.flight, { preserveCurrent: true });
          }
        },
        { enqueueProjection: false },
      );
    });
    // Projection is replayable; never hold the canonical writer for it.
    await this.options.durableStore.applyProjectedEntries(entries);
  };

  /** Called inside the canonical writer: mark the intent superseded so recovery stops listing it. */
  private settleSuperseded(
    flight: FlightRecord,
    intent: WorkPromotionIntent,
    settledReason?: WorkPromotionIntent["settledReason"],
  ): Promise<BrokerJournalEntry[]> {
    const workPromotion: WorkPromotionIntent = {
      ...intent, status: "superseded", settledAt: Date.now(), ...(settledReason ? { settledReason } : {}),
    };
    const acknowledged = { ...flight, metadata: { ...flight.metadata, workPromotion } };
    return this.options.durableStore.commitEntries({ kind: "flight.record", flight: acknowledged, preserveCurrent: true },
      async () => { await this.options.runtime.upsertFlight(acknowledged, { preserveCurrent: true }); },
      { enqueueProjection: false });
  }

  /** Startup uses stable caller-owned pages. No timer and no text inference. */
  readonly reconcileFailedWorkItems = async (records: Iterable<CollaborationRecord>): Promise<void> => {
    for (const candidate of records) {
      try {
        const entries = await this.options.durableStore.runWrite(async () => {
          const record = this.options.durableWorkItem?.(candidate.id) ?? this.options.runtime.collaborationRecord(candidate.id);
          if (!record || record.kind !== "work_item" || workItemProtected(record)) return [];
          const latest = this.evidenceFlight(candidate.id);
          if (!isFailedWork(record, latest)) return [];

          let now: number;
          let projected: WorkItemRecord;
          let actorId: string;
          let eventId: string;
          let flightId: string | undefined;

          if (latest) {
            now = Math.max(record.updatedAt, latest.completedAt ?? latest.startedAt ?? 0);
            projected = projectWorkFlight(record, latest, now, { operatorActorId: this.options.operatorActorId });
            if (sameDeliveryWorkItemValue(record, projected)) return [];
            actorId = latest.targetAgentId;
            flightId = latest.id;
            eventId = `work-failed-reconcile-${createHash("sha256").update(JSON.stringify([record.id, latest.id, latest.state])).digest("hex").slice(0, 32)}`;
          } else {
            // Flight already rotated out of hot storage: still settle legacy
            // failed_run `waiting` items into terminal `cancelled` so they do
            // not stay permanently blocked on the active board.
            if (record.state !== "waiting") return [];
            now = Math.max(record.updatedAt, Date.now());
            const waitingMeta = record.waitingOn?.metadata ?? {};
            const failedFlightId = typeof waitingMeta.flightId === "string" ? waitingMeta.flightId : undefined;
            projected = {
              ...record,
              state: "cancelled",
              updatedAt: now,
              completedAt: record.completedAt ?? now,
              waitingOn: undefined,
              nextMoveOwnerId: undefined,
              metadata: {
                ...(record.metadata ?? {}),
                reconcileReason: "orphaned_failed_run",
                reconciledAt: now,
                ...(record.metadata?.failedRun
                  ? {}
                  : {
                      failedRun: {
                        kind: "failed_run",
                        cause: "legacy_reconciled",
                        ...(failedFlightId ? { flightId: failedFlightId } : {}),
                        retryable: true,
                        label: record.waitingOn?.label ?? "Previous run failed before flight rotated out.",
                      },
                    }),
              },
            };
            actorId = record.ownerId ?? record.createdById;
            flightId = failedFlightId;
            eventId = `work-failed-reconcile-orphan-${createHash("sha256").update(JSON.stringify([record.id, record.updatedAt])).digest("hex").slice(0, 32)}`;
          }

          const placed = this.options.placeWorkChange?.(record, projected, { now, actorId, moveId: `${eventId}:move` });
          const next = invalidateLapsedOffer(placed?.record ?? projected);
          const event: CollaborationEvent = { id: eventId, recordId: record.id, recordKind: "work_item",
            kind: next.state === "review" ? "review_requested" : next.state === "working" ? "progressed" : next.state as "waiting" | "done" | "cancelled",
            actorId, at: now, summary: projected.progress?.summary ?? projected.summary ?? "Reconciled failed run.",
            metadata: { source: "failed_run_reconciliation", ...(flightId ? { flightId } : {}), ...(placed?.move ? { workMove: placed.move } : {}) } };
          assertValidCollaborationRecord(next);
          assertValidCollaborationEvent(event, next);
          return this.options.durableStore.commitEntries([
            { kind: "collaboration.record", record: next }, { kind: "collaboration.event.record", event },
          ], async () => { await this.options.runtime.upsertCollaboration(next); await this.options.runtime.appendCollaborationEvent(event); }, { enqueueProjection: false });
        });
        await this.options.durableStore.applyProjectedEntries(entries);
      } catch (error) {
        this.options.warn?.(`[openscout-runtime] failed-work repair ${candidate.id} skipped:`, error);
      }
      await yieldTurn();
    }
  };

  /**
   * Runtime lifecycle pass over non-terminal collaboration records:
   * - Abandoned execution work items (`working` or non-human `waiting`) older
   *   than `inactivityMs` with no active flight or active claim lease settle to
   *   `cancelled` (or land via `projectWorkFlight` if their newest flight
   *   already completed) with an auditable `CollaborationEvent`.
   * - Untouched human-facing items (`work_item` in `review`, `waiting` on
   *   operator/approval, or `question` in `open`) older than `reviewStaleMs`
   *   receive non-destructive `metadata.dormantAt = now` (preserving state and
   *   acceptance so human decisions are never silently assumed or discarded).
   */
  readonly reconcileInactiveCollaborationRecords = async (
    records: Iterable<CollaborationRecord>,
    options: {
      now?: number;
      inactivityMs: number;
      reviewStaleMs: number | null;
      hasActiveFlight?: (workId: string) => boolean;
    },
  ): Promise<{ cancelledExecution: number; landedCompleted: number; dormantHuman: number }> => {
    const now = options.now ?? Date.now();
    const inactivityCutoff = now - Math.max(60 * 60_000, options.inactivityMs);
    const reviewCutoff = options.reviewStaleMs !== null && options.reviewStaleMs > 0
      ? now - options.reviewStaleMs
      : null;
    const result = { cancelledExecution: 0, landedCompleted: 0, dormantHuman: 0 };

    for (const candidate of records) {
      try {
        const applied = await this.options.durableStore.runWrite(async (): Promise<{
          entries: BrokerJournalEntry[];
          outcome: "none" | "cancelled" | "landed" | "dormant";
        }> => {
          const record = this.options.durableWorkItem?.(candidate.id) ?? this.options.runtime.collaborationRecord(candidate.id);
          if (!record) return { entries: [], outcome: "none" };

          if (record.kind === "question") {
            if (record.state !== "open" || isCollaborationDormant(record) || reviewCutoff === null) return { entries: [], outcome: "none" };
            if (record.updatedAt <= 0 || record.updatedAt > reviewCutoff) return { entries: [], outcome: "none" };
            const next: CollaborationRecord = {
              ...record,
              metadata: { ...(record.metadata ?? {}), dormantAt: now },
            };
            assertValidCollaborationRecord(next);
            const entries = await this.options.durableStore.commitEntries([
              { kind: "collaboration.record", record: next },
            ], async () => { await this.options.runtime.upsertCollaboration(next); }, { enqueueProjection: false });
            return { entries, outcome: "dormant" };
          }

          if (record.kind !== "work_item") return { entries: [], outcome: "none" };
          if (record.state === "done" || record.state === "cancelled") return { entries: [], outcome: "none" };
          if (workItemProtected(record)) return { entries: [], outcome: "none" };
          if (workClaimStatus(workClaimOf(record), now) === "active") return { entries: [], outcome: "none" };
          if (options.hasActiveFlight?.(record.id)) return { entries: [], outcome: "none" };

          const latest = this.evidenceFlight(record.id);
          if (latest && !isTerminalFlightState(latest.state)) return { entries: [], outcome: "none" };

          const waitingOnHuman = record.state === "review"
            || (record.state === "waiting" && (
              record.waitingOn?.kind === "approval"
              || (Boolean(this.options.operatorActorId) && record.waitingOn?.targetId === this.options.operatorActorId)
            ));

          if (waitingOnHuman) {
            if (isCollaborationDormant(record) || reviewCutoff === null) return { entries: [], outcome: "none" };
            if (record.updatedAt <= 0 || record.updatedAt > reviewCutoff) return { entries: [], outcome: "none" };
            const next: WorkItemRecord = {
              ...record,
              metadata: { ...(record.metadata ?? {}), dormantAt: now },
            };
            const eventId = `work-dormant-${createHash("sha256").update(JSON.stringify([record.id, record.updatedAt])).digest("hex").slice(0, 32)}`;
            const event: CollaborationEvent = {
              id: eventId,
              recordId: record.id,
              recordKind: "work_item",
              kind: "progressed",
              actorId: record.ownerId ?? record.createdById,
              at: now,
              summary: "Aged untouched review off the active board into stale triage.",
              metadata: { source: "lifecycle_review_dormancy", dormantAt: now },
            };
            assertValidCollaborationRecord(next);
            assertValidCollaborationEvent(event, next);
            const entries = await this.options.durableStore.commitEntries([
              { kind: "collaboration.record", record: next }, { kind: "collaboration.event.record", event },
            ], async () => { await this.options.runtime.upsertCollaboration(next); await this.options.runtime.appendCollaborationEvent(event); }, { enqueueProjection: false });
            return { entries, outcome: "dormant" };
          }

          // Execution-owned work (`working` or non-human `waiting`):
          if (record.state !== "working" && record.state !== "waiting") return { entries: [], outcome: "none" };
          if (record.updatedAt <= 0 || record.updatedAt > inactivityCutoff) return { entries: [], outcome: "none" };

          if (latest?.state === "completed") {
            const projected = projectWorkFlight(record, latest, Math.max(record.updatedAt, latest.completedAt ?? now), {
              operatorActorId: this.options.operatorActorId,
            });
            if (sameDeliveryWorkItemValue(record, projected)) return { entries: [], outcome: "none" };
            const eventId = `work-inactive-land-${createHash("sha256").update(JSON.stringify([record.id, latest.id])).digest("hex").slice(0, 32)}`;
            const placed = this.options.placeWorkChange?.(record, projected, { now, actorId: latest.targetAgentId, moveId: `${eventId}:move` });
            const next = invalidateLapsedOffer(placed?.record ?? projected);
            const event: CollaborationEvent = {
              id: eventId,
              recordId: record.id,
              recordKind: "work_item",
              kind: next.state === "review" ? "review_requested" : next.state === "done" ? "done" : "progressed",
              actorId: latest.targetAgentId,
              at: now,
              summary: projected.progress?.summary ?? "Completed flight landed by lifecycle reconciliation.",
              metadata: { source: "lifecycle_inactivity_reconciliation", flightId: latest.id, ...(placed?.move ? { workMove: placed.move } : {}) },
            };
            assertValidCollaborationRecord(next);
            assertValidCollaborationEvent(event, next);
            const entries = await this.options.durableStore.commitEntries([
              { kind: "collaboration.record", record: next }, { kind: "collaboration.event.record", event },
            ], async () => { await this.options.runtime.upsertCollaboration(next); await this.options.runtime.appendCollaborationEvent(event); }, { enqueueProjection: false });
            return { entries, outcome: "landed" };
          }

          const projected: WorkItemRecord = {
            ...record,
            state: "cancelled",
            updatedAt: now,
            completedAt: record.completedAt ?? now,
            waitingOn: undefined,
            nextMoveOwnerId: undefined,
            metadata: {
              ...(record.metadata ?? {}),
              reconcileReason: "lifecycle_inactivity_expired",
              reconciledAt: now,
            },
          };
          const eventId = `work-inactive-cancel-${createHash("sha256").update(JSON.stringify([record.id, record.updatedAt])).digest("hex").slice(0, 32)}`;
          const actorId = record.ownerId ?? record.createdById;
          const placed = this.options.placeWorkChange?.(record, projected, { now, actorId, moveId: `${eventId}:move` });
          const next = invalidateLapsedOffer(placed?.record ?? projected);
          const event: CollaborationEvent = {
            id: eventId,
            recordId: record.id,
            recordKind: "work_item",
            kind: "cancelled",
            actorId,
            at: now,
            summary: "Closed abandoned execution after host inactivity threshold.",
            metadata: { source: "lifecycle_inactivity_reconciliation", ...(placed?.move ? { workMove: placed.move } : {}) },
          };
          assertValidCollaborationRecord(next);
          assertValidCollaborationEvent(event, next);
          const entries = await this.options.durableStore.commitEntries([
            { kind: "collaboration.record", record: next }, { kind: "collaboration.event.record", event },
          ], async () => { await this.options.runtime.upsertCollaboration(next); await this.options.runtime.appendCollaborationEvent(event); }, { enqueueProjection: false });
          return { entries, outcome: "cancelled" };
        });
        await this.options.durableStore.applyProjectedEntries(applied.entries);
        if (applied.entries.length > 0) {
          if (applied.outcome === "cancelled") result.cancelledExecution += 1;
          else if (applied.outcome === "landed") result.landedCompleted += 1;
          else if (applied.outcome === "dormant") result.dormantHuman += 1;
        }
      } catch (error) {
        this.options.warn?.(`[openscout-runtime] inactive collaboration reconcile ${candidate.id} skipped:`, error);
      }
      await yieldTurn();
    }

    return result;
  };

  /**
   * A Ready flight that is still open (waiting on review) has no terminal
   * promotion. Land its work item in review here, once.
   */
  readonly landReadyWorkItem = async (flight: FlightRecord, invocation: InvocationRequest | undefined): Promise<void> => {
    const ready = taskReadyOf(flight);
    const operatorActorId = this.options.operatorActorId;
    const workId = invocation && invocationWorkId(invocation);
    if (!ready || !operatorActorId || !workId || isTerminalFlightState(flight.state)) return;
    const entries = await this.options.durableStore.runWrite(async () => {
      const record = this.options.runtime.collaborationRecord(workId);
      if (!record || record.kind !== "work_item" || workItemProtected(record)) return [];
      if (workHandoffOutlivesFlight(record, { targetAgentId: flight.targetAgentId, askedAt: invocation!.createdAt })) return [];
      const planned = planReadyWorkItem(record, { operatorActorId, summary: ready.summary, now: ready.at, flightId: flight.id });
      if (!planned) return [];
      const placed = this.options.placeWorkChange?.(record, planned, { now: ready.at, actorId: flight.targetAgentId, moveId: `${flight.id}:ready:move` });
      const nextRecord = invalidateLapsedOffer(placed?.record ?? planned);
      const event: CollaborationEvent = {
        id: `work-ready-${flight.id}`, recordId: nextRecord.id, recordKind: "work_item", kind: "review_requested",
        actorId: flight.targetAgentId, at: ready.at, summary: ready.summary || "Ready.",
        metadata: { source: "scout-ready", flightId: flight.id, invocationId: flight.invocationId, ...(placed?.move ? { workMove: placed.move } : {}) },
      };
      assertValidCollaborationRecord(nextRecord);
      assertValidCollaborationEvent(event, nextRecord);
      return this.options.durableStore.commitEntries(
        [{ kind: "collaboration.record", record: nextRecord }, { kind: "collaboration.event.record", event }],
        async (retained) => {
          for (const entry of retained) {
            if (entry.kind === "collaboration.record") await this.options.runtime.upsertCollaboration(entry.record);
            else if (entry.kind === "collaboration.event.record") await this.options.runtime.appendCollaborationEvent(entry.event);
          }
        },
        { enqueueProjection: false },
      );
    });
    await this.options.durableStore.applyProjectedEntries(entries);
  };

  /** The work item a task's invocation points at. */
  /**
   * The operator said Done: close the task's work item in one write. Left
   * alone when it is already settled, when a Board owns it, or when another
   * turn on the same work is still open.
   */
  readonly settleDoneWorkItem = async (
    flight: FlightRecord,
    invocation: InvocationRequest,
    input: { actorId: string; now: number },
  ): Promise<void> => {
    const workId = invocationWorkId(invocation);
    if (!workId) return;
    const entries = await this.options.durableStore.runWrite(async () => {
      const record = this.options.durableWorkItem?.(workId) ?? this.options.runtime.collaborationRecord(workId);
      if (!record || record.kind !== "work_item" || workItemProtected(record, true)) return [];
      const newest = this.options.newestFlightForWork?.(workId);
      if (newest && newest.id !== flight.id && !isTerminalFlightState(newest.state)) return [];
      // Done on a former lead's task does not close work another agent now leads.
      if (workHandoffOutlivesFlight(record, { targetAgentId: flight.targetAgentId, askedAt: invocation.createdAt }, { ignoreOpenOffer: true })) return [];
      const planned = planDoneWorkItem(record, input);
      if (!planned) return [];
      const eventId = `work-done-${flight.id}`;
      const placed = this.options.placeWorkChange?.(record, planned, { now: input.now, actorId: input.actorId, moveId: `${eventId}:move` });
      const nextRecord = invalidateLapsedOffer(confirmPlacement(placed?.record ?? planned));
      const event: CollaborationEvent = {
        id: eventId, recordId: nextRecord.id, recordKind: "work_item", kind: "done",
        actorId: input.actorId, at: input.now, summary: "Done: closed by the operator.",
        metadata: { source: "scout-ready", taskReady: "done", flightId: flight.id, invocationId: flight.invocationId,
          ...(placed?.move ? { workMove: placed.move } : {}) },
      };
      assertValidCollaborationRecord(nextRecord);
      assertValidCollaborationEvent(event, nextRecord);
      return this.options.durableStore.commitEntries(
        [{ kind: "collaboration.record", record: nextRecord }, { kind: "collaboration.event.record", event }],
        async () => {
          await this.options.runtime.upsertCollaboration(nextRecord);
          await this.options.runtime.appendCollaborationEvent(event);
        },
        { enqueueProjection: false },
      );
    });
    await this.options.durableStore.applyProjectedEntries(entries);
  };

  readonly workIdForInvocation = (invocation: InvocationRequest | undefined): string | undefined =>
    invocation ? invocationWorkId(invocation) : undefined;

  private buildDeliveryWorkItem(input: RecordDeliveryWorkItemInput): CollaborationRecord | null {
    const workItem = input.payload.workItem;
    // A role pass never becomes a card, or the pass would trigger itself.
    if (!workItem?.title?.trim() || rolePassAssignmentId(input.payload.invocationMetadata)) {
      return null;
    }
    const source =
      metadataStringValue(input.payload.invocationMetadata, "source")
      || metadataStringValue(input.payload.messageMetadata, "source")
      || "broker-delivery";
    const recordId = workItem.id?.trim()
      || input.payload.collaborationRecordId?.trim()
      || this.options.createId("work");
    const labels = mergeScoutLabels(input.payload.labels, workItem.labels);
    const record: CollaborationRecord = {
      id: recordId,
      kind: "work_item",
      state: "working",
      // Finished work goes to done unless the asker chose review.
      acceptanceState: input.payload.runContract ? "pending" : workItem.acceptanceState ?? "none",
      ...(input.payload.runContract ? { runContract: bindRunContract(input.payload.runContract, input.requesterId, input.targetAgentId) } : {}),
      title: workItem.title.trim(),
      ...(workItem.summary?.trim() ? { summary: workItem.summary.trim() } : {}),
      createdById: input.requesterId,
      ownerId: input.targetAgentId,
      nextMoveOwnerId: input.targetAgentId,
      conversationId: input.conversationId,
      ...(workItem.parentId?.trim() ? { parentId: workItem.parentId.trim() } : {}),
      ...(workItem.priority ? { priority: workItem.priority as CollaborationPriority } : {}),
      ...(labels ? { labels } : {}),
      createdAt: input.createdAt,
      updatedAt: input.createdAt,
      requestedById: input.requesterId,
      startedAt: input.createdAt,
      metadata: {
        source,
        ...(workItem.metadata ?? {}),
        deliveryRequestId: input.requestId,
      },
    };
    if (record.runContract && record.metadata) delete record.metadata.runState;
    // An offer is made through the runtime, never carried in by the ask that creates the work.
    if (record.metadata) delete record.metadata[WORK_HANDOFF_METADATA_KEY];
    record.metadata = {
      ...(record.metadata ?? {}),
      deliveryWorkItemFingerprint: deliveryWorkItemFingerprint(record),
    };
    return record;
  }

  private buildDeliveryWorkItemCreatedEvent(
    record: CollaborationRecord,
    input: {
      payload: ScoutDeliverRequest;
      requestId: string;
      requesterId: string;
      createdAt: number;
    },
  ): CollaborationEvent {
    return {
      id: this.options.createId("evt"),
      recordId: record.id,
      recordKind: "work_item",
      kind: "created",
      actorId: input.requesterId,
      at: input.createdAt,
      summary: record.summary ?? record.title,
      metadata: {
        source: metadataStringValue(record.metadata, "source") ?? "broker-delivery",
        deliveryRequestId: input.requestId,
      },
    };
  }
}
