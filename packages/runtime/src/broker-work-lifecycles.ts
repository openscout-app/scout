/**
 * Work lifecycles in the runtime.
 *
 * Lifecycles are documents compiled into state machines (see the protocol
 * module). This service is the one writer of moves: a move reads the item,
 * decides with deterministic checks, and commits the item and its ledger event
 * in one durable write. The ledger is the item's collaboration events: each
 * move event carries `metadata.workMove`, and each review event carries
 * `metadata.workReview`, so the ledger is append-only and replays with the
 * journal.
 */
import { workVerification } from "./broker-work-verification.js";
import { enforceRunTransition, RunDoneRefused } from "./work-run.js";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  BUILTIN_WORK_LIFECYCLES,
  DEFAULT_WORK_LIFECYCLE,
  WORK_REVISION_METADATA_KEY,
  WORK_SWARM_LIMITS,
  type BoardPage,
  type BoardReadQuery,
  assertValidCollaborationEvent,
  assertValidCollaborationRecord,
  compileWorkLifecycle,
  currentWorkStation,
  decideWorkMove,
  hashWorkLifecycle,
  isWorkItemTerminalState,
  validateWorkLifecycle,
  workLifecycleToXState,
  workPlacementOf,
  workCardReadiness,
  workRevisionOf,
  workSwarmNodeOf,
  workSwarmRootOf,
  workTaskCheckpointsOf,
  type CollaborationEvent,
  type CollaborationEventKind,
  type CollaborationRecord,
  type CompiledWorkLifecycle,
  type FlightRecord,
  type WorkItemRecord,
  type WorkItemState,
  type WorkLifecycle,
  type WorkLifecycleSummary,
  type WorkMoveDecision,
  type WorkMoveRecord,
  type WorkMoveRequest,
  type WorkMoveResponse,
  type WorkMoveReviewStatus,
  type WorkPlacement,
  type WorkReviewRequest,
  type WorkReviewResponse,
  type WorkStationId,
  type WorkClaimRequest,
  type WorkClaimResponse,
  type WorkSwarmPlanRequest,
  type WorkSwarmPlanResponse,
  type WorkSwarmStatusResponse,
  type WorkTaskCheckpointRequest,
  type WorkTaskCheckpointResponse,
  type WorkUpdateRequest,
  type WorkUpdateResponse,
} from "@openscout/protocol";

import type { BrokerJournalEntry } from "./broker-mutations.js";
import type { BoardClosedWorkPage, BoardClosedWorkQuery } from "./sqlite-store.js";
import { isCollaborationDormant } from "./registry.js";
import { RetryablePreEffectFailure, type BrokerRequestReceipts } from "./broker-request-receipts.js";
import { planNativeWorkSwarm, planWorkTaskCheckpoint, swarmBackEdgesFor } from "./broker-board-swarm.js";
import { WorkClaimConflictError, applyWorkClaim, dropClaimWhenTerminal, invalidateLapsedOffer, planWorkClaim } from "./broker-work-claims.js";
import {
  WORK_UPDATE_FINGERPRINT_METADATA_KEY,
  WORK_UPDATE_REQUEST_ID_METADATA_KEY,
  WorkUpdateConflictError,
  WorkUpdateValidationError,
  planWorkUpdate,
  validateWorkUpdateRequest,
  workUpdateFingerprint,
  workUpdateFingerprintPayload,
} from "./broker-work-update.js";

export interface WorkItemPosition {
  /** The tracker that owns this work item, or null for native Scout work. */
  sourceAdapterId: string | null;
  workId: string;
  lifecycleId: string;
  lifecycleVersion: number;
  station: WorkStationId;
  stationName: string;
  state: WorkItemState;
  reviewPending: boolean;
  revision: number;
  next: Array<{ station: WorkStationId; name: string; state: WorkItemState }>;
}

export interface WorkBoard {
  page?: BoardPage;
  lifecycle: WorkLifecycleSummary;
  items: Array<{ workId: string; station: WorkStationId; reviewPending: boolean; revision: number; next: WorkStationId[] }>;
}

export class WorkLifecycleError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

class WorkUpdatePreEffectFailure extends RetryablePreEffectFailure {
  constructor(readonly original: Error) {
    super(original.message);
  }
}

// ---------------------------------------------------------------------------
// Registry

function compareBoardId(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function boardCursor(cursor: string, board: string, column?: string, closedSince?: number, filter?: string): { at: number; id: string } {
  try {
    const point: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString());
    if (Array.isArray(point) && point.length === (filter ? 6 : 5) && point[5] === filter && point[0] === board && column !== undefined && point[1] === column
      && point[2] === (closedSince ?? null) && Number.isFinite(point[3]) && typeof point[4] === "string") {
      return { at: point[3], id: point[4] };
    }
  } catch { /* fall through to the same client error for all invalid cursors */ }
  throw new WorkLifecycleError(400, "Invalid cursor for this board column.");
}

type RegistryEntry = { doc: WorkLifecycle; machine: CompiledWorkLifecycle; builtIn: boolean };

/** Built-in lifecycles plus the documents saved under one directory, one JSON file each. */
export class WorkLifecycleRegistry {
  private readonly entries = new Map<string, RegistryEntry>();

  constructor(private readonly directory?: string, warn: (message: string) => void = () => {}) {
    for (const builtIn of BUILTIN_WORK_LIFECYCLES) {
      this.put(builtIn, true);
    }
    if (!directory || !existsSync(directory)) return;
    for (const name of readdirSync(directory).filter((n) => n.endsWith(".json")).sort()) {
      try {
        const doc = JSON.parse(readFileSync(join(directory, name), "utf8")) as WorkLifecycle;
        const errors = validateWorkLifecycle(doc);
        if (errors.length) { warn(`[openscout-runtime] work lifecycle ${name} skipped: ${errors.join("; ")}`); continue; }
        const existing = this.entries.get(doc.id);
        if (!existing || doc.version >= existing.doc.version) this.put(doc, false);
      } catch (error) {
        warn(`[openscout-runtime] work lifecycle ${name} unreadable: ${String(error)}`);
      }
    }
  }

  private put(doc: WorkLifecycle, builtIn: boolean): RegistryEntry {
    const entry = { doc, machine: compileWorkLifecycle(doc), builtIn };
    this.entries.set(doc.id, entry);
    return entry;
  }

  get defaultId(): string { return DEFAULT_WORK_LIFECYCLE.id; }

  get(id: string): CompiledWorkLifecycle | undefined { return this.entries.get(id)?.machine; }

  list(): WorkLifecycleSummary[] {
    return [...this.entries.values()].map(({ doc, machine, builtIn }) => ({
      lifecycle: doc, hash: machine.hash, builtIn, machine: workLifecycleToXState(machine),
    }));
  }

  /** The lifecycle an item follows: its placement's, a lifecycle named in metadata, or the default. */
  forRecord(record: CollaborationRecord): CompiledWorkLifecycle {
    const named = workPlacementOf(record)?.lifecycleId
      ?? (typeof record.metadata?.workLifecycleId === "string" ? record.metadata.workLifecycleId : undefined);
    return (named && this.get(named)) || this.get(this.defaultId)!;
  }

  /** Save a lifecycle. A changed document needs a higher version; placements keep the version they moved under. */
  save(doc: WorkLifecycle): WorkLifecycleSummary {
    const errors = validateWorkLifecycle(doc);
    if (errors.length) throw new WorkLifecycleError(400, errors.join("; "));
    const existing = this.entries.get(doc.id);
    if (existing && existing.machine.hash !== hashWorkLifecycle(doc) && doc.version <= existing.doc.version) {
      throw new WorkLifecycleError(409, `${doc.id} is at version ${existing.doc.version}; save a higher version.`);
    }
    if (!this.directory) throw new WorkLifecycleError(503, "This runtime has no lifecycle directory.");
    mkdirSync(this.directory, { recursive: true });
    const safeId = doc.id.replace(/[^A-Za-z0-9._-]/g, "_");
    const fileStem = safeId === doc.id
      ? safeId
      : `${safeId}-${createHash("sha256").update(doc.id).digest("hex").slice(0, 8)}`;
    const file = join(this.directory, `${fileStem}.json`);
    writeFileSync(`${file}.tmp`, `${JSON.stringify(doc, null, 2)}\n`);
    renameSync(`${file}.tmp`, file);
    const entry = this.put(doc, false);
    return { lifecycle: doc, hash: entry.machine.hash, builtIn: false, machine: workLifecycleToXState(entry.machine) };
  }
}

// ---------------------------------------------------------------------------
// Pure planning: record in, record and event out

function eventKindFor(from: WorkItemState, to: WorkItemState, claimed: boolean): CollaborationEventKind {
  if (isWorkItemTerminalState(from) && !isWorkItemTerminalState(to)) return "reopened";
  switch (to) {
    case "waiting": return "waiting";
    case "review": return "review_requested";
    case "done": return "done";
    case "cancelled": return "cancelled";
    case "working": return claimed ? "claimed" : "progressed";
    default: return "progressed";
  }
}

function stationName(machine: CompiledWorkLifecycle, id: WorkStationId): string {
  return machine.stations.get(id)?.name ?? id;
}

/** Put a work item into a station: state, placement and the state's own fields. */
function placeRecord(
  machine: CompiledWorkLifecycle,
  record: WorkItemRecord,
  to: WorkStationId,
  input: { now: number; reviewPending: boolean; waitingOn?: WorkMoveRequest["waitingOn"] },
): { record: WorkItemRecord; placement: WorkPlacement } {
  const station = machine.stations.get(to)!;
  const previous = workPlacementOf(record);
  const placement: WorkPlacement = {
    lifecycleId: machine.id,
    lifecycleVersion: machine.version,
    station: to,
    revision: (previous?.revision ?? 0) + 1,
    movedAt: input.now,
    ...(input.reviewPending ? { reviewPending: true } : {}),
  };
  const state = station.state;
  const terminal = isWorkItemTerminalState(state);
  const waitingOn = state === "waiting"
    ? input.waitingOn
      ? { kind: (input.waitingOn.kind ?? "condition") as NonNullable<WorkItemRecord["waitingOn"]>["kind"], label: input.waitingOn.label, ...(input.waitingOn.targetId ? { targetId: input.waitingOn.targetId } : {}) }
      : record.waitingOn
    : undefined;
  const reopened = isWorkItemTerminalState(record.state) && !terminal;
  const requester = record.requestedById;
  const acceptanceState = input.reviewPending && requester && !(record.runContract && state === "done")
    ? "pending"
    : reopened && record.acceptanceState !== "none" ? "reopened" : record.acceptanceState;
  const next: WorkItemRecord = {
    ...record,
    state,
    acceptanceState,
    updatedAt: Math.max(input.now, record.updatedAt),
    waitingOn,
    startedAt: state === "working" ? record.startedAt ?? input.now : record.startedAt,
    reviewRequestedAt: state === "review" ? input.now : record.reviewRequestedAt,
    completedAt: terminal ? record.completedAt ?? input.now : undefined,
    nextMoveOwnerId: record.nextMoveOwnerId ?? record.ownerId,
    metadata: {
      ...(record.metadata ?? {}),
      workPlacement: placement,
      [WORK_REVISION_METADATA_KEY]: Math.max(workRevisionOf(record) + 1, placement.revision),
    },
  };
  if (!next.waitingOn) delete next.waitingOn;
  if (next.completedAt === undefined) delete next.completedAt;
  return { record: dropClaimWhenTerminal(next), placement };
}

export interface PlannedWorkMove {
  decision: WorkMoveDecision;
  move?: WorkMoveRecord;
  record?: WorkItemRecord;
  event?: CollaborationEvent;
}

export function planWorkMove(
  machine: CompiledWorkLifecycle,
  record: WorkItemRecord,
  request: WorkMoveRequest & { actorId: string },
  context: { now: number; moveId: string; children?: WorkItemRecord[]; claimMetadata?: WorkItemRecord["metadata"] },
): PlannedWorkMove {
  const claimed = Boolean(request.claim) && record.ownerId !== request.actorId;
  let base: WorkItemRecord = claimed ? { ...record, ownerId: request.actorId, nextMoveOwnerId: request.actorId } : record;
  if (context.claimMetadata) base = { ...base, metadata: context.claimMetadata };
  const decision = decideWorkMove(machine, {
    item: { ...base, placement: workPlacementOf(base) },
    to: request.to,
    moverId: request.actorId,
    note: request.note,
    evidence: request.evidence,
    waitingOn: request.waitingOn,
    children: context.children,
  });
  if (record.runContract && decision.verdict === "allow" && machine.stations.get(request.to)?.state === "done") {
    enforceRunTransition(record, { ...record, state: "done" }, context.now);
  }
  if (request.dryRun) return { decision };
  // A move outside the graph is a mistake, not an event worth keeping.
  if (decision.verdict === "deny" && decision.reasons.some((r) => r.scope === "graph")) return { decision };

  const applied = decision.verdict === "allow";
  const move: WorkMoveRecord = {
    id: context.moveId,
    itemId: record.id,
    lifecycleId: machine.id,
    lifecycleVersion: machine.version,
    from: decision.from,
    to: request.to,
    moverId: request.actorId,
    verdict: decision.verdict,
    decision,
    evidence: request.evidence ?? [],
    ...(request.note?.trim() ? { note: request.note.trim() } : {}),
    review: applied ? decision.review : "not_needed",
    createdAt: context.now,
  };
  const failed = decision.reasons.filter((r) => r.outcome === "fail" && !r.shadow && r.effect !== "advise");
  if (!applied) {
    const event: CollaborationEvent = {
      id: `${context.moveId}:event`, recordId: record.id, recordKind: "work_item", kind: "progressed",
      actorId: request.actorId, at: context.now,
      summary: `Move to ${stationName(machine, request.to)} ${decision.verdict === "deny" ? "denied" : decision.verdict === "hold" ? "held" : "needs a decision"}: ${failed.map((r) => r.message).join(" ")}`,
      metadata: { workMove: move, ...(request.attribution ? { attribution: request.attribution } : {}) },
    };
    return { decision, move, event };
  }
  const placed = placeRecord(machine, base, request.to, { now: context.now, reviewPending: decision.review === "pending", waitingOn: request.waitingOn });
  move.revision = placed.placement.revision;
  const event: CollaborationEvent = {
    id: `${context.moveId}:event`, recordId: record.id, recordKind: "work_item",
    kind: eventKindFor(record.state, placed.record.state, claimed),
    actorId: request.actorId, at: context.now,
    summary: `Moved from ${stationName(machine, decision.from)} to ${stationName(machine, request.to)}.${move.note ? ` ${move.note}` : ""}`,
    metadata: { workMove: move, ...(request.attribution ? { attribution: request.attribution } : {}) },
  };
  return { decision, move, record: placed.record, event };
}

/**
 * Place a record that another runtime writer already changed (a flight ending).
 * The checks still run and their results are kept on the move, marked as a
 * runtime move, so a rule the runtime skipped is visible on the board.
 */
export function placeRuntimeChange(
  machine: CompiledWorkLifecycle,
  before: WorkItemRecord,
  after: WorkItemRecord,
  context: { now: number; moveId: string; actorId: string },
): { record: WorkItemRecord; move?: WorkMoveRecord } {
  const from = currentWorkStation(machine, { ...before, placement: workPlacementOf(before) });
  const fromStation = machine.stations.get(from);
  if (fromStation?.state === after.state) return { record: after };
  const to = machine.stationForState(after.state);
  const decision = decideWorkMove(machine, { item: { ...before, placement: workPlacementOf(before) }, to, moverId: context.actorId });
  const reviewPending = Boolean(machine.stations.get(to)?.judges?.length);
  const previous = workPlacementOf(before);
  const placement: WorkPlacement = {
    lifecycleId: machine.id, lifecycleVersion: machine.version, station: to,
    revision: (previous?.revision ?? 0) + 1, movedAt: context.now, ...(reviewPending ? { reviewPending: true } : {}),
  };
  const record: WorkItemRecord = dropClaimWhenTerminal({
    ...after,
    metadata: {
      ...(after.metadata ?? {}),
      workPlacement: placement,
      [WORK_REVISION_METADATA_KEY]: Math.max(workRevisionOf(before) + 1, placement.revision),
    },
  });
  const move: WorkMoveRecord = {
    id: context.moveId, itemId: after.id, lifecycleId: machine.id, lifecycleVersion: machine.version,
    from, to, moverId: context.actorId, verdict: decision.verdict, decision: { ...decision, review: reviewPending ? "pending" : "not_needed" },
    evidence: [], note: "Moved by the runtime when the run ended.", revision: placement.revision,
    review: reviewPending ? "pending" : "not_needed", createdAt: context.now,
  };
  return { record, move };
}

export interface PlannedWorkReview {
  status: WorkMoveReviewStatus;
  record?: WorkItemRecord;
  event: CollaborationEvent;
  station?: WorkStationId;
}

export function planWorkReview(
  machine: CompiledWorkLifecycle,
  record: WorkItemRecord,
  move: WorkMoveRecord,
  request: WorkReviewRequest & { actorId: string },
  context: { now: number; eventId: string },
): PlannedWorkReview {
  if (move.review !== "pending" && move.review !== "consulted") {
    throw new WorkLifecycleError(409, `This move is already ${move.review}.`);
  }
  const placement = workPlacementOf(record);
  const review = (status: WorkMoveReviewStatus) => ({
    moveId: move.id, status, revision: request.revision, reviewerId: request.actorId,
    ...(request.attribution ? { attribution: request.attribution } : {}),
    ...(request.note?.trim() ? { note: request.note.trim() } : {}), at: context.now,
  });
  const base = { id: context.eventId, recordId: record.id, recordKind: "work_item" as const, actorId: request.actorId, at: context.now };
  if (request.revision !== move.revision) {
    throw new WorkLifecycleError(409, `Review revision must match the current move revision ${move.revision}.`);
  }
  if (!placement || placement.revision !== move.revision) {
    return { status: "stale", event: { ...base, kind: "progressed", summary: "Review skipped: the item moved after this move.", metadata: { workReview: review("stale") } } };
  }
  if (request.verdict === "consult") {
    return { status: "consulted", event: { ...base, kind: "progressed", summary: `Review asks for a decision.${request.note ? ` ${request.note}` : ""}`, metadata: { workReview: review("consulted") } } };
  }
  if (request.verdict === "confirm") {
    const { reviewPending: _settled, ...settled } = placement;
    const next: WorkItemRecord = {
      ...record,
      updatedAt: Math.max(context.now, record.updatedAt),
      // Confirming a station short of Done settles that move, not the contract.
      acceptanceState: record.requestedById && (!record.runContract || record.state === "done") ? "accepted" : record.acceptanceState,
      metadata: {
        ...(record.metadata ?? {}),
        workPlacement: settled,
        [WORK_REVISION_METADATA_KEY]: workRevisionOf(record) + 1,
      },
    };
    return { status: "confirmed", record: enforceRunTransition(record, next, context.now, request.actorId), event: { ...base, kind: "accepted", summary: `Review confirmed the move to ${stationName(machine, move.to)}.${request.note ? ` ${request.note}` : ""}`, metadata: { workReview: review("confirmed") } } };
  }
  // Reopen: back to where the move came from, or to working when that station cannot hold it.
  let target = move.from;
  const fromState = machine.stations.get(target)?.state;
  if (!fromState || isWorkItemTerminalState(fromState) || (fromState === "waiting" && !record.waitingOn)) {
    target = machine.stationForState("working");
  }
  const placed = placeRecord(machine, { ...record, ownerId: record.ownerId ?? move.moverId }, target, { now: context.now, reviewPending: false });
  const next: WorkItemRecord = { ...placed.record, acceptanceState: record.acceptanceState === "none" ? "none" : "reopened" };
  return {
    status: "reopened", record: next, station: target,
    event: { ...base, kind: "reopened", summary: `Review reopened it into ${stationName(machine, target)}.${request.note ? ` ${request.note}` : ""}`, metadata: { workReview: review("reopened") } },
  };
}

/** Fold an item's events into its ledger, newest first, with each move's latest review. */
export function workMovesFromEvents(events: CollaborationEvent[]): WorkMoveRecord[] {
  const ordered = [...events].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
  const moves = new Map<string, WorkMoveRecord>();
  for (const event of ordered) {
    const move = event.metadata?.workMove as WorkMoveRecord | undefined;
    if (move && typeof move.id === "string") moves.set(move.id, { ...move });
    const review = event.metadata?.workReview as { moveId?: string; revision?: number; status?: WorkMoveReviewStatus; note?: string; reviewerId?: string; at?: number } | undefined;
    const target = review?.moveId ? moves.get(review.moveId) : undefined;
    // Older writers marked a current move stale when a caller supplied the wrong revision.
    if (review?.status === "stale" && review.revision !== target?.revision) continue;
    if (target && review?.status) {
      target.review = review.status;
      if (review.note) target.reviewNote = review.note;
      if (review.reviewerId) target.reviewedById = review.reviewerId;
      if (review.at) target.reviewedAt = review.at;
    }
  }
  return [...moves.values()].sort((a, b) => b.createdAt - a.createdAt);
}

// ---------------------------------------------------------------------------
// Service

type DurableStore = {
  runWrite<T>(work: () => Promise<T>): Promise<T>;
  commitEntries(
    entries: BrokerJournalEntry | BrokerJournalEntry[],
    applyRuntime: (entries: BrokerJournalEntry[]) => Promise<void>,
    options?: { enqueueProjection?: boolean },
  ): Promise<BrokerJournalEntry[]>;
};

export interface BrokerWorkLifecycleServiceOptions {
  registry: WorkLifecycleRegistry;
  durableStore: DurableStore;
  runtime: {
    collaborationRecord(recordId: string): CollaborationRecord | undefined;
    upsertCollaboration(record: CollaborationRecord): Promise<void>;
    appendCollaborationEvent(event: CollaborationEvent): Promise<void>;
  };
  listEvents(options: { recordId?: string; limit?: number }): CollaborationEvent[];
  childrenOf(recordId: string): CollaborationRecord[];
  listWorkItems(): WorkItemRecord[];
  /** Bounded fixed-statement durable query for closed work items since `sinceMs`. */
  queryClosedWork?: (query: BoardClosedWorkQuery) => BoardClosedWorkPage;
  durableWorkItem?: (workId: string) => CollaborationRecord | undefined;
  /** These work items as one batch. */
  durableWorkItems?: (workIds: readonly string[]) => WorkItemRecord[];
  latestFlightForWork?: (workId: string) => FlightRecord | undefined;
  requestReceipts?: BrokerRequestReceipts | (() => BrokerRequestReceipts | undefined);
  createId(prefix: string): string;
  operatorActorId: string;
  now?: () => number;
}

export class BrokerWorkLifecycleService {
  constructor(private readonly options: BrokerWorkLifecycleServiceOptions) {}

  private now(): number { return this.options.now?.() ?? Date.now(); }

  private workItem(workId: string): WorkItemRecord {
    const record = this.options.durableWorkItem?.(workId) ?? this.options.runtime.collaborationRecord(workId);
    if (!record || record.kind !== "work_item") throw new WorkLifecycleError(404, `No work item ${workId}.`);
    return record;
  }

  private resolveRequestReceipts(override?: BrokerRequestReceipts): BrokerRequestReceipts | undefined {
    if (override) return override;
    const configured = this.options.requestReceipts;
    return typeof configured === "function" ? configured() : configured;
  }

  private findCommittedWorkUpdate(
    workId: string,
    actorId: string,
    requestId: string,
    fingerprint: string,
  ): WorkUpdateResponse | null {
    const events = this.options.listEvents({ recordId: workId, limit: 1000 });
    const match = events.find(
      (event) =>
        event.recordId === workId
        && event.actorId === actorId
        && event.metadata?.[WORK_UPDATE_REQUEST_ID_METADATA_KEY] === requestId,
    );
    if (!match) return null;
    const storedFingerprint = match.metadata?.[WORK_UPDATE_FINGERPRINT_METADATA_KEY];
    if (typeof storedFingerprint === "string" && storedFingerprint !== fingerprint) {
      throw new WorkLifecycleError(409, "request id already assigned to different content");
    }
    const record = this.options.durableWorkItem?.(workId) ?? this.options.runtime.collaborationRecord(workId);
    if (!record || record.kind !== "work_item") return null;
    const revision =
      typeof match.metadata?.[WORK_REVISION_METADATA_KEY] === "number"
        ? match.metadata[WORK_REVISION_METADATA_KEY]
        : workRevisionOf(record);
    const claimMeta = match.metadata?.workClaim as { action?: string } | undefined;
    return {
      ok: true,
      workId: record.id,
      revision,
      record,
      event: match,
      ...(claimMeta?.action === "claim" ? { claimRecorded: true } : {}),
    };
  }

  /** One work item as the runtime holds it now. */
  readonly read = (workId: string): WorkItemRecord => this.workItem(workId);

  readonly list = (): WorkItemRecord[] => this.options.listWorkItems();

  /** An item's newest ledger events. */
  readonly eventsOf = (workId: string, limit = 200): CollaborationEvent[] =>
    this.options.listEvents({ recordId: workId, limit });

  /** Read one item, decide, and commit the item and its event in one write. A thrown plan changes nothing. */
  readonly change = <T>(
    workId: string,
    plan: (record: WorkItemRecord, context: { now: number; allRecords: Record<string, CollaborationRecord> }) =>
      { result: T; record?: WorkItemRecord; event?: CollaborationEvent },
  ): Promise<T> =>
    this.options.durableStore.runWrite(async () => {
      const record = this.workItem(workId);
      const planned = plan(record, { now: this.now(), allRecords: this.allWorkRecords(record) });
      await this.commit(planned.record, planned.event);
      return planned.result;
    });

  private async commit(record: WorkItemRecord | undefined, event: CollaborationEvent | undefined): Promise<void> {
    const entries: BrokerJournalEntry[] = [];
    if (record) entries.push({ kind: "collaboration.record", record });
    if (event) entries.push({ kind: "collaboration.event.record", event });
    await this.commitBatch(entries);
  }

  private allWorkRecords(current?: WorkItemRecord): Record<string, CollaborationRecord> {
    const records: Record<string, CollaborationRecord> = Object.create(null);
    for (const item of this.options.listWorkItems()) records[item.id] = item;
    if (current) records[current.id] = current;
    return records;
  }

  private async commitBatch(entries: BrokerJournalEntry[]): Promise<void> {
    if (!entries.length) return;
    const recordsById = new Map<string, CollaborationRecord>();
    for (const entry of entries) {
      if (entry.kind === "collaboration.record") {
        entry.record = invalidateLapsedOffer(entry.record);
        assertValidCollaborationRecord(entry.record);
        recordsById.set(entry.record.id, entry.record);
      }
    }
    for (const entry of entries) {
      if (entry.kind === "collaboration.event.record") {
        assertValidCollaborationEvent(
          entry.event,
          recordsById.get(entry.event.recordId) ?? this.options.runtime.collaborationRecord(entry.event.recordId),
        );
      }
    }
    await this.options.durableStore.commitEntries(entries, async (committed) => {
      for (const entry of committed) {
        if (entry.kind === "collaboration.record") {
          await this.options.runtime.upsertCollaboration(entry.record);
        } else if (entry.kind === "collaboration.event.record") {
          await this.options.runtime.appendCollaborationEvent(entry.event);
        }
      }
    });
  }

  readonly lifecycles = (): WorkLifecycleSummary[] => this.options.registry.list();

  /** Every item on one lifecycle, placed: open work plus work closed since `closedSince`. */
  readonly board = (
    query: BoardReadQuery & { lifecycleId?: string },
    matches?: (record: WorkItemRecord, station: string) => boolean,
  ): WorkBoard => {
    const lifecycleId = query.lifecycleId?.trim() || this.options.registry.defaultId;
    const summary = this.options.registry.list().find((entry) => entry.lifecycle.id === lifecycleId);
    if (!summary) throw new WorkLifecycleError(404, `No lifecycle ${lifecycleId}.`);
    const closedSince = query.closedSince ?? this.now() - 7 * 24 * 60 * 60 * 1000;
    const limit = Math.min(Math.max(query.limit ?? 500, 1), 2000);
    const paged = query.perColumn !== undefined;
    const machine = this.options.registry.get(lifecycleId)!;
    const stationOf = (record: WorkItemRecord) => currentWorkStation(machine, { ...record, placement: workPlacementOf(record) });
    if (paged) {
      const size = query.perColumn!;
      if (!Number.isSafeInteger(size) || size < 1 || size > 500) throw new WorkLifecycleError(400, "perColumn must be between 1 and 500.");
      if (query.column !== undefined && !machine.stations.has(query.column)) throw new WorkLifecycleError(400, "Unknown board column.");
    } else if (query.column !== undefined || query.cursor !== undefined) {
      throw new WorkLifecycleError(400, "Column paging requires perColumn.");
    }
    const after = paged && query.cursor !== undefined
      ? boardCursor(query.cursor, lifecycleId, query.column, query.closedSince, query.filter)
      : null;

    const queryColumnIsNonTerminal = query.column !== undefined
      && !isWorkItemTerminalState(machine.stations.get(query.column)!.state);
    const closedDurablePage = this.options.queryClosedWork && !query.filter
      ? this.options.queryClosedWork({
          sinceMs: closedSince,
          lifecycleId,
          defaultLifecycleId: this.options.registry.defaultId,
          otherLifecycleIds: this.options.registry.list()
            .map(entry => entry.lifecycle.id)
            .filter(id => id !== this.options.registry.defaultId),
          includeDormant: query.includeDormant === true,
          defaultStationByState: {
            done: machine.stationForState("done"),
            cancelled: machine.stationForState("cancelled"),
          },
          validStations: [...machine.stations.keys()],
          ...(query.column !== undefined ? { station: query.column } : {}),
          ...(after ? { cursor: after } : {}),
          limit: queryColumnIsNonTerminal ? 0 : (paged ? query.perColumn! : limit),
          perStation: paged,
        })
      : undefined;

    const byId = new Map<string, WorkItemRecord>();
    for (const record of this.options.listWorkItems()) {
      if (closedDurablePage && isWorkItemTerminalState(record.state)) continue;
      byId.set(record.id, record);
    }
    if (closedDurablePage) {
      for (const record of closedDurablePage.records) {
        if (!byId.has(record.id)) byId.set(record.id, record);
      }
    }
    const records = [...byId.values()]
      .filter(record => this.options.registry.forRecord(record).id === lifecycleId)
      .filter(record => query.includeDormant === true || !isCollaborationDormant(record))
      .filter(record => !isWorkItemTerminalState(record.state) || record.updatedAt >= closedSince)
      .filter(record => !matches || matches(record, stationOf(record)))
      .sort((a, b) => b.updatedAt - a.updatedAt || (paged ? compareBoardId(a.id, b.id) : 0));
    let page: BoardPage | undefined;
    let selected: WorkItemRecord[];
    if (paged) {
      const size = query.perColumn!;
      const columns = new Map(summary.lifecycle.stations.map(({ id }) => [id, {
        count: 0, shown: 0, last: undefined as WorkItemRecord | undefined, next: null as string | null,
      }]));
      const encodeCursor = (station: string, tail: WorkItemRecord) =>
        Buffer.from(JSON.stringify([lifecycleId, station, query.closedSince ?? null, tail.updatedAt, tail.id, ...(query.filter ? [query.filter] : [])])).toString("base64url");
      selected = [];
      for (const record of records) {
        const station = stationOf(record);
        const column = columns.get(station)!;
        if (!closedDurablePage || !isWorkItemTerminalState(record.state)) {
          column.count++;
        }
        if (query.column !== undefined && station !== query.column) continue;
        if (after && (record.updatedAt > after.at || (record.updatedAt === after.at && record.id <= after.id))) continue;
        if (column.shown < size) {
          selected.push(record);
          column.shown++;
          column.last = record;
        } else if (!column.next) {
          column.next = encodeCursor(station, column.last!);
        }
      }
      if (closedDurablePage) {
        for (const [station, count] of Object.entries(closedDurablePage.stationCounts)) {
          const column = columns.get(station);
          if (!column) continue;
          column.count += count;
          if (!column.next && closedDurablePage.hasMoreByStation[station] && column.last) {
            column.next = encodeCursor(station, column.last);
          }
        }
      }
      let totalCount = 0;
      for (const col of columns.values()) totalCount += col.count;
      page = {
        totalCount,
        columnCounts: Object.fromEntries(Array.from(columns, ([id, col]) => [id, col.count])),
        nextByColumn: Object.fromEntries(Array.from(columns).flatMap(([id, col]) => col.next ? [[id, col.next]] : [])),
      };
    } else {
      selected = records.slice(0, limit);
    }
    const items = selected.map(record => {
      const position = this.positionOf(record);
      return { workId: record.id, station: position.station, reviewPending: position.reviewPending, revision: position.revision, next: position.next.map(n => n.station) };
    });
    return { lifecycle: summary, items, ...(page && { page }) };
  };

  private positionOf(record: WorkItemRecord): WorkItemPosition {
    const machine = this.options.registry.forRecord(record);
    const placement = workPlacementOf(record);
    const station = currentWorkStation(machine, { ...record, placement });
    return {
      workId: record.id,
      sourceAdapterId: record.externalContext?.source?.adapterId ?? null,
      lifecycleId: machine.id,
      lifecycleVersion: machine.version,
      station,
      stationName: stationName(machine, station),
      state: record.state,
      reviewPending: Boolean(placement?.reviewPending && placement.station === station),
      revision: placement?.revision ?? 0,
      next: machine.nextStations(station).map((id) => ({ station: id, name: stationName(machine, id), state: machine.stations.get(id)!.state })),
    };
  }

  /** Where an item sits and the moves open to it, for agents deciding their next move. */
  readonly position = (workId: string): WorkItemPosition => this.positionOf(this.workItem(workId));

  readonly saveLifecycle = (doc: WorkLifecycle): WorkLifecycleSummary => this.options.registry.save(doc);

  readonly moves = (query: { workId?: string; limit?: number }): WorkMoveRecord[] => {
    const limit = Math.min(Math.max(query.limit ?? 100, 1), 500);
    const events = this.options.listEvents({ recordId: query.workId, limit: query.workId ? 1000 : 2000 })
      .filter((e) => e.metadata?.workMove || e.metadata?.workReview);
    return workMovesFromEvents(events).slice(0, limit);
  };

  readonly move = (request: WorkMoveRequest): Promise<WorkMoveResponse> =>
    this.options.durableStore.runWrite(async () => {
      if (!request.workId?.trim() || !request.to?.trim()) throw new WorkLifecycleError(400, "workId and to are required.");
      const record = this.workItem(request.workId);
      const machine = this.options.registry.forRecord(record);
      const children = this.options.childrenOf(record.id).filter((c): c is WorkItemRecord => c.kind === "work_item");
      const actorId = request.actorId?.trim() || this.options.operatorActorId;
      const now = this.now();
      // A claiming move takes the lease first; a contended claim stops the move with a conflict.
      // Keep the original state for move validation, but persist the entire lease epoch.
      const claimMetadata = request.claim
        ? applyWorkClaim(record, {
            actorId, sessionAddress: request.sessionAddress, leaseMs: request.leaseMs,
          }, now, this.allWorkRecords(record)).record.metadata
        : undefined;
      const plan = planWorkMove(machine, record, { ...request, actorId }, {
        now, moveId: this.options.createId("move"), children, claimMetadata,
      });
      if (plan.event) await this.commit(plan.record, plan.event);
      return { decision: plan.decision, ...(plan.event && plan.move ? { move: plan.move } : {}), applied: Boolean(plan.record) };
    });

  /** Claim, renew or release an item's lease as one compare-and-set under the writer. */
  readonly claim = (request: WorkClaimRequest): Promise<WorkClaimResponse> =>
    this.options.durableStore.runWrite(async () => {
      if (!request.workId?.trim()) throw new WorkLifecycleError(400, "workId is required.");
      if (request.action !== undefined && !["claim", "renew", "release"].includes(request.action)) {
        throw new WorkLifecycleError(400, "action is claim, renew or release.");
      }
      const record = this.workItem(request.workId.trim());
      const actorId = request.actorId?.trim() || this.options.operatorActorId;
      const allRecords = this.allWorkRecords(record);
      const plan = planWorkClaim(record, { ...request, actorId }, {
        now: this.now(), eventId: this.options.createId("claim"), operatorActorId: this.options.operatorActorId, allRecords,
      });
      await this.commit(plan.record, plan.event);
      return plan.response;
    });

  /** Atomically publish a native swarm DAG / feedback-loop task graph under the writer. */
  readonly planSwarm = (request: WorkSwarmPlanRequest): Promise<WorkSwarmPlanResponse> =>
    this.options.durableStore.runWrite(async () => {
      const actorId = request.actorId?.trim() || this.options.operatorActorId;
      const planned = planNativeWorkSwarm(request, {
        actorId,
        now: this.now(),
        existingRecords: this.allWorkRecords(),
        createId: this.options.createId,
      });
      await this.commitBatch(planned.entries);
      return planned.response;
    });

  /** Read only this task and the siblings that can advance its published head. */
  readonly verification = (workId: string, checkpointId?: string) => {
    if (!workId) throw new WorkLifecycleError(400, "workId is required.");
    const { records, load } = this.workReader();
    load([workId]);
    const item = records[workId];
    if (!item) throw new WorkLifecycleError(404, "Work item unavailable.");
    const node = workSwarmNodeOf(item);
    if (node?.lane) {
      load([node.rootWorkId]);
      const plan = workSwarmRootOf(records[node.rootWorkId]);
      if (!plan?.taskWorkIds.includes(workId) || plan.taskWorkIds.length > WORK_SWARM_LIMITS.maxPlanTasks) {
        throw new WorkLifecycleError(409, "Work lane unavailable.");
      }
      load(plan.taskWorkIds);
      if (plan.taskWorkIds.some(id => !records[id])) throw new WorkLifecycleError(409, "Incomplete work lane.");
    }
    const result = workVerification(item, records, this.now(), checkpointId);
    if (!result) throw new WorkLifecycleError(404, "Checkpoint unavailable.");
    return result;
  };

  private workReader() {
    const records: Record<string, WorkItemRecord> = Object.create(null);
    const load = (ids: readonly string[]) => {
      const wanted = [...new Set(ids)].filter(id => !records[id]);
      if (!wanted.length) return;
      const found = this.options.durableWorkItems?.(wanted) ?? wanted.map(id => this.options.runtime.collaborationRecord(id));
      for (const record of found) if (record?.kind === "work_item") records[record.id] = record;
    };
    return { records, load };
  }

  /** Every task of one plan as it stands now. Reads the root's own task list, never the whole board. */
  readonly swarmStatus = (rootWorkId: string): WorkSwarmStatusResponse => {
    const { records, load } = this.workReader();
    load([rootWorkId]);
    const root = records[rootWorkId];
    const plan = workSwarmRootOf(root);
    if (!root || !plan) throw new WorkLifecycleError(404, `No work plan ${rootWorkId}.`);
    load(plan.taskWorkIds);
    const tasks = plan.taskWorkIds.flatMap(id => records[id] ?? []);
    // A need can name work outside the plan.
    load(tasks.flatMap(task => workSwarmNodeOf(task)?.needs ?? []));
    const backEdges = swarmBackEdgesFor(records)(rootWorkId);
    const now = this.now();
    return {
      rootWorkId,
      title: root.title,
      tasks: tasks.map(task => {
        const { readiness, unmetNeeds } = workCardReadiness(task, records, now, backEdges);
        return {
          key: workSwarmNodeOf(task)?.key ?? task.id, workId: task.id, readiness, unmetNeeds,
          summary: workTaskCheckpointsOf(task).at(-1)?.summary ?? null, updatedAt: task.updatedAt,
        };
      }),
    };
  };

  /** Publish an epoch-fenced, CAS-guarded checkpoint and atomically unblock or reopen swarm tasks. */
  readonly checkpoint = (request: WorkTaskCheckpointRequest): Promise<WorkTaskCheckpointResponse> =>
    this.options.durableStore.runWrite(async () => {
      if (!request.workId?.trim()) throw new WorkLifecycleError(400, "workId is required.");
      const record = this.workItem(request.workId.trim());
      const actorId = request.actorId?.trim() || this.options.operatorActorId;
      const allRecords = this.allWorkRecords(record);
      const planned = planWorkTaskCheckpoint(record, request, {
        actorId,
        isOperator: actorId === this.options.operatorActorId,
        now: this.now(),
        allRecords,
        createId: this.options.createId,
      });
      await this.commitBatch(planned.entries);
      return planned.response;
    });

  /** Apply a partial update and its ledger event atomically under the writer. */
  readonly update = async (
    request: WorkUpdateRequest,
    options?: { requestReceipts?: BrokerRequestReceipts },
  ): Promise<WorkUpdateResponse> => {
    let validated: { workId: string; requestId?: string };
    try {
      validated = validateWorkUpdateRequest(request);
    } catch (error) {
      if (error instanceof WorkUpdateValidationError) {
        throw new WorkLifecycleError(error.status, error.message);
      }
      throw error;
    }

    const actorId = request.actorId?.trim() || this.options.operatorActorId;
    const { workId, requestId } = validated;
    const fingerprint = requestId ? workUpdateFingerprint(request, actorId) : undefined;

    const runUnderWriter = (): Promise<WorkUpdateResponse> =>
      this.options.durableStore.runWrite(async () => {
        if (requestId && fingerprint) {
          const existing = this.findCommittedWorkUpdate(workId, actorId, requestId, fingerprint);
          if (existing) return existing;
        }
        const record = this.workItem(workId);
        const machine = this.options.registry.forRecord(record);
        const latestFlight = this.options.latestFlightForWork?.(record.id);
        let planned: ReturnType<typeof planWorkUpdate>;
        try {
          planned = planWorkUpdate(
            machine,
            record,
            { ...request, workId, actorId },
            {
              now: this.now(),
              eventId: this.options.createId("evt"),
              latestFlight,
              allRecords: workSwarmNodeOf(record) ? this.allWorkRecords(record) : undefined,
              requestId,
              fingerprint,
            },
          );
        } catch (error) {
          if (error instanceof WorkUpdateValidationError) {
            throw new WorkLifecycleError(error.status, error.message);
          }
          throw error;
        }
        await this.commit(planned.record, planned.event);
        return planned.response;
      });

    const receipts = this.resolveRequestReceipts(options?.requestReceipts);
    if (!requestId || !receipts) {
      return runUnderWriter();
    }

    try {
      return await receipts.run(
        actorId,
        requestId,
        "work_update",
        workUpdateFingerprintPayload(request, actorId),
        async () => {
          try {
            return await runUnderWriter();
          } catch (error) {
            if (
              error instanceof RunDoneRefused
              || error instanceof WorkUpdateConflictError
              || error instanceof WorkClaimConflictError
              || error instanceof WorkLifecycleError
            ) {
              // All conflict, validation, and not-found checks run before commitEntries.
              throw new WorkUpdatePreEffectFailure(error);
            }
            throw error;
          }
        },
        async () => this.findCommittedWorkUpdate(workId, actorId, requestId, fingerprint!),
      );
    } catch (error) {
      if (error instanceof WorkUpdatePreEffectFailure) {
        throw error.original;
      }
      throw error;
    }
  };

  readonly review = (request: WorkReviewRequest): Promise<WorkReviewResponse> =>
    this.options.durableStore.runWrite(async () => {
      if (!request.workId?.trim() || !request.moveId?.trim()) throw new WorkLifecycleError(400, "workId and moveId are required.");
      if (!["confirm", "reopen", "consult"].includes(request.verdict)) throw new WorkLifecycleError(400, "verdict is confirm, reopen or consult.");
      const record = this.workItem(request.workId);
      const move = this.moves({ workId: record.id, limit: 500 }).find((m) => m.id === request.moveId);
      if (!move) throw new WorkLifecycleError(404, `No move ${request.moveId} on ${record.id}.`);
      const machine = this.options.registry.get(move.lifecycleId) ?? this.options.registry.forRecord(record);
      const actorId = request.actorId?.trim() || this.options.operatorActorId;
      const plan = planWorkReview(machine, record, move, { ...request, actorId }, { now: this.now(), eventId: this.options.createId("review") });
      await this.commit(plan.record, plan.event);
      const updated = workMovesFromEvents([...this.options.listEvents({ recordId: record.id, limit: 1000 })]).find((m) => m.id === move.id) ?? move;
      return { move: updated, status: plan.status, ...(plan.station ? { station: plan.station } : {}) };
    });
}

export function workLifecycleDirectory(controlHome: string): string {
  return join(controlHome, "work-lifecycles");
}
