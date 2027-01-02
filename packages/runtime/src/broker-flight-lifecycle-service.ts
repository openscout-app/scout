import {
  DEFAULT_SUPERVISOR_DEADLINES,
  failedRunCauseFromDeathCause,
  flightCompletion,
  flightLastEvidenceAt,
  flightLiveness,
  flightOwnerNodeId,
  hasExplicitCompletion,
  isDeadFlight,
  recordedFlightLiveness,
  taskReadyOf,
  type SupervisorDeadlines,
  type MessageRecord,
} from "@openscout/protocol";
import { explicitReplyMatchesFlight } from "./broker-explicit-completion.js";
import { isFinalReplyForInvocation } from "./broker-conversation-helpers.js";
import { holdBlockedFlight, keepFlightRefusals } from "./broker-blocked-reply.js";
import { readMessageRecord } from "./broker-message-records.js";
import { isDeepStrictEqual } from "node:util";

import { redactSecrets } from "@openscout/agent-sessions/secret-redaction";

import type {
  DeliveryAttempt,
  DeliveryIntent,
  DeliveryStatus,
  FlightRecord,
  InvocationRequest,
  AgentDefinition,
  AgentEndpoint,
} from "@openscout/protocol";

import type { BrokerJournalEntry } from "./broker-mutations.js";
import {
  endpointCandidateState,
  endpointLifecycleAt,
  endpointStartedAt,
} from "./broker-endpoint-selection.js";
import { isResumableInPlaceFlight } from "./in-place/checkpoint.js";
import { matchesReaperAgentId } from "./broker-cardless-session-reaper.js";
import {
  AWAITING_FINAL_REPLY_IDLE_MS,
  closedAsSupersededTwin,
  deadFlightCorrectionMetadata,
  flightDispatchedAt,
  isSupersededTwinCopy,
  interruptedCodexFlight,
  isTerminalFlightState,
  staleLocalEndpointReason,
  plainDeadFlightReason,
  staleWorkingFlightFailure,
  type StaleWorkingFlightFailure,
  supersedingTwinFlight,
} from "./broker-local-invocation-helpers.js";
import type { RuntimeSnapshot } from "./scout-dispatcher.js";

type FlightLifecycleRuntime = {
  snapshot(): RuntimeSnapshot;
  peek?(): Readonly<RuntimeSnapshot>;
  upsertFlight(flight: FlightRecord, options?: { preserveCurrent?: boolean }): Promise<void>;
};

type FlightLifecycleJournal = {
  repliesTo?: (conversationId: string, requestId: string) => Iterable<MessageRecord>;
  getMessage?: (id: string) => MessageRecord | undefined;
  getFlight?: (id: string) => FlightRecord | undefined;
  getCurrentFlightForInvocation?: (invocationId: string) => FlightRecord | undefined;
  visitDeliveries(visitor: (delivery: DeliveryIntent) => void | Promise<void>, options?: { activeOnly?: boolean; messageId?: string; agentsOnly?: boolean }): Promise<void>;
  listDeliveryAttempts?: (deliveryId: string) => DeliveryAttempt[];
};

type DurableStore = {
  runWrite<T>(work: () => Promise<T>): Promise<T>;
  commitEntries(
    entries: BrokerJournalEntry | BrokerJournalEntry[],
    applyRuntime: (entries: BrokerJournalEntry[]) => Promise<void>,
    options?: { enqueueProjection?: boolean },
  ): Promise<BrokerJournalEntry[]>;
  applyProjectedEntries(entries: BrokerJournalEntry | BrokerJournalEntry[]): Promise<void>;
};

export type BrokerFlightLifecycleServiceOptions = {
  runtime: FlightLifecycleRuntime;
  journal: FlightLifecycleJournal;
  durableStore: DurableStore;
  invocationFor: (invocationId: string) => InvocationRequest | undefined;
  updateDeliveryStatus: (input: {
    deliveryId: string;
    status: DeliveryIntent["status"];
    metadata?: Record<string, unknown>;
    leaseOwner?: string | null;
    leaseExpiresAt?: number | null;
  }) => Promise<unknown>;
  updateDeliveryStatusIf: (
    input: Parameters<BrokerFlightLifecycleServiceOptions["updateDeliveryStatus"]>[0],
    eligible: (current: DeliveryIntent) => boolean | Promise<boolean>,
  ) => Promise<boolean>;
  /** Pure Ready preparation inside the flight writer (see broker-task-ready). */
  prepareTaskReady?: (previous: FlightRecord | undefined, flight: FlightRecord, invocation: InvocationRequest | undefined) => FlightRecord;
  /** After a committed flight write: rings and lands the work item when it entered Ready. */
  onFlightRecorded?: (previous: FlightRecord | undefined, flight: FlightRecord, invocation: InvocationRequest | undefined) => Promise<void>;
  /** Pure preparation inside the terminal-flight writer; application runs after commit. */
  prepareWorkPromotion?: (flight: FlightRecord, invocation: InvocationRequest | undefined, previous?: FlightRecord) => FlightRecord;
  promoteInvocationFlightToWork: (
    invocation: InvocationRequest,
    flight: FlightRecord,
    output: string | undefined,
  ) => Promise<void>;
  maybeForwardFlightToAuthority: (flight: FlightRecord) => Promise<void>;
  isInvocationActive: (invocationId: string) => boolean;
  /** When this runtime process started; see `staleWorkingFlightFailure`. */
  bootedAt?: number;
  /**
   * This node's id. A flight owned by another node is a mirror here: this
   * node's supervisor never closes it (docs/specs/flight-supervisor.md).
   */
  localNodeId?: () => string | null | undefined;
  /** Newest transcript activity per harness session id, as liveness evidence. */
  sessionActivity?: () => ReadonlyMap<string, number> | Promise<ReadonlyMap<string, number>>;
  deadlines?: Partial<SupervisorDeadlines>;
  /** Optional dynamic deadline resolver (e.g. host `lifecycle.inactivityHours`). */
  resolveDeadlines?: () => Partial<SupervisorDeadlines>;
  /** Runs inside the writer; the report intent commits with terminal truth. */
  prepareTerminalReport?: (flight: FlightRecord, invocation: InvocationRequest | undefined) => FlightRecord;
  deliverTerminalReport?: (flightId: string) => Promise<unknown>;
  /**
   * Role lifecycle (e.g. orchestrator post_ask_summary). Fire-and-forget safe;
   * failures should be warned, not thrown into flight recording.
   */
  onTerminalFlight?: (input: {
    flight: FlightRecord;
    invocation?: InvocationRequest;
    previous: FlightRecord | undefined;
  }) => void | Promise<void>;
  warn?: (message: string, detail?: unknown) => void;
  now?: () => number;
};

export function shouldIgnoreFlightUpdate(previous: FlightRecord, next: FlightRecord): boolean {
  // The session's own late finish or error replaces the supervisor's guess.
  if (isDeadFlight(previous) && !isDeadFlight(next) && (next.state === "completed" || next.state === "failed")) {
    return false;
  }
  if (isTerminalFlightState(previous.state)) {
    // An invocation has one terminal outcome. Late adapter failures, stale
    // reconciliation and cancellation cannot replace captured work. Metadata
    // enrichment may retain that outcome, but must not erase its payload/time.
    return next.state !== previous.state
      || next.output !== previous.output
      || next.error !== previous.error
      || next.completedAt !== previous.completedAt;
  }

  if (
    previous.state !== "running"
    || next.state !== "running"
    || previous.metadata?.requesterTimedOut !== true
    || next.metadata?.requesterTimedOut === true
  ) {
    return false;
  }

  // requester_wait is a monotonic annotation for one dispatch attempt. Mesh
  // retries can deliver the earlier dispatch acknowledgement after the timeout
  // record; accepting it clears the timeout and creates an A/B write loop. A
  // strictly newer acknowledgement represents a real new attempt and may clear
  // the annotation.
  return dispatchAcknowledgedAt(next) <= dispatchAcknowledgedAt(previous);
}

export function isDuplicateFlightUpdate(previous: FlightRecord, next: FlightRecord): boolean {
  return isDeepStrictEqual(previous, next);
}

function dispatchAcknowledgedAt(flight: FlightRecord): number {
  const acknowledgement = flight.metadata?.dispatchAck;
  if (!acknowledgement || typeof acknowledgement !== "object" || Array.isArray(acknowledgement)) {
    return 0;
  }
  const value = (acknowledgement as Record<string, unknown>).acknowledgedAt;
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

const terminalDeliveryStatuses = new Set<DeliveryStatus>(["completed", "failed", "cancelled"]);
const staleReconcileableDeliveryStatuses = new Set<DeliveryStatus>([
  "accepted",
  "deferred",
  "leased",
  "pending",
  "running",
  "sent",
]);

export const STALE_LOCAL_DELIVERY_GRACE_MS = 2 * 60_000;

export function deliveryStatusForFlight(flight: FlightRecord): DeliveryStatus | null {
  if (flight.state === "running" || flight.state === "waiting") {
    return "running";
  }
  if (flight.state === "completed") {
    return "completed";
  }
  if (flight.state === "failed") {
    return "failed";
  }
  if (flight.state === "cancelled") {
    return "cancelled";
  }
  return null;
}

export function staleLocalDeliveryReason(
  snapshot: RuntimeSnapshot,
  delivery: DeliveryIntent,
  options: { now?: number; graceMs?: number; latestAttemptAt?: number; endpoints?: AgentEndpoint[] } = {},
): string | null {
  if (delivery.metadata?.externalSession === true) return null;
  if (delivery.targetKind !== "agent" || !staleReconcileableDeliveryStatuses.has(delivery.status)) {
    return null;
  }

  const messageCreatedAt = delivery.messageId
    ? snapshot.messages[delivery.messageId]?.createdAt
    : undefined;
  const invocationCreatedAt = delivery.invocationId
    ? snapshot.invocations[delivery.invocationId]?.createdAt
    : undefined;
  const metadataCreatedAt = numericMetadataTimestamp(delivery.metadata?.createdAt);
  const firstAttemptQueuedAt = numericMetadataTimestamp(delivery.metadata?.firstAttemptQueuedAt);
  const createdAt = Math.max(
    messageCreatedAt ?? 0,
    invocationCreatedAt ?? 0,
    options.latestAttemptAt ?? 0,
    metadataCreatedAt,
    firstAttemptQueuedAt,
  );
  const now = options.now ?? Date.now();
  const graceMs = options.graceMs ?? STALE_LOCAL_DELIVERY_GRACE_MS;
  if (createdAt > 0 && now - createdAt < graceMs) {
    return null;
  }

  const endpoints = options.endpoints ?? Object.values(snapshot.endpoints)
    .filter((endpoint) => endpoint.agentId === delivery.targetId);
  if (endpoints.length === 0) {
    return null;
  }

  const unavailableEndpoints = endpoints
    .map((endpoint) => ({
      endpoint,
      reason: localEndpointUnavailableReason(endpoint),
    }));
  if (unavailableEndpoints.some((entry) => entry.reason === null)) {
    return null;
  }

  const rankedUnavailable = unavailableEndpoints
    .sort((left, right) => endpointLifecycleAt(right.endpoint) - endpointLifecycleAt(left.endpoint));
  const transportMatch = rankedUnavailable.find((entry) => entry.endpoint.transport === delivery.transport);
  return (transportMatch ?? rankedUnavailable[0] ?? null)?.reason ?? null;
}

function numericMetadataTimestamp(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : 0;
}

function localEndpointUnavailableReason(endpoint: AgentEndpoint): string | null {
  const staleReason = staleLocalEndpointReason(endpoint);
  if (staleReason) {
    return staleReason;
  }

  if (endpointCandidateState(endpoint.state) === "offline") {
    return `endpoint ${endpoint.id} is ${endpoint.state}`;
  }

  return null;
}

function redactFlightRecordSecrets(flight: FlightRecord): FlightRecord {
  const output = flight.output ? redactSecrets(flight.output) : flight.output;
  const error = flight.error ? redactSecrets(flight.error) : flight.error;
  const summary = flight.summary ? redactSecrets(flight.summary) : flight.summary;
  if (output === flight.output && error === flight.error && summary === flight.summary) {
    return flight;
  }
  return { ...flight, output, error, summary };
}

function normalizeRecordedFlight(
  flight: FlightRecord,
  invocation: InvocationRequest | undefined,
  now: number,
): FlightRecord {
  if (
    invocation?.action !== "consult"
    || flight.state !== "completed"
    || flight.output?.trim()
  ) {
    return flight;
  }

  const error = `Consult flight ${flight.id} completed without broker-visible output.`;
  return {
    ...flight,
    state: "failed",
    output: undefined,
    summary: flight.summary?.trim()
      ? `${flight.summary.trim()} No broker-visible reply was posted.`
      : "The target completed without a broker-visible reply.",
    error,
    completedAt: flight.completedAt ?? now,
    metadata: {
      ...(flight.metadata ?? {}),
      failureStage: "empty_completed_output",
      failureCause: "harness_error",
    },
  };
}
/**
 * Every id the flight's session goes by. A tmux session has Scout's id on the
 * dispatch receipt and the harness's own id, which names its transcript, on
 * the execution resolution.
 */
function flightSessionIds(flight: FlightRecord): string[] {
  const record = (value: unknown) => value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : {};
  const ack = record(flight.metadata?.dispatchAck);
  const ids = [ack.sessionId, record(ack.executionResolution).sessionId, flight.sessionId];
  return [...new Set(ids.filter((id): id is string => typeof id === "string" && id !== ""))];
}

/** When each session last wrote to its transcript. */
export function transcriptActivity(
  transcripts: readonly { sessionId: string | null; mtimeMs: number }[],
): Map<string, number> {
  const latest = new Map<string, number>();
  for (const { sessionId, mtimeMs } of transcripts) {
    if (sessionId) latest.set(sessionId, Math.max(latest.get(sessionId) ?? 0, mtimeMs));
  }
  return latest;
}

// A cancelled placeholder points *to* the worker. Copying its terminal
// record back onto that worker would reverse the edge and cancel the worker
// with its own id in the summary. Only original outcomes can settle twins.
function outcomeSources(snapshot: RuntimeSnapshot): Pick<RuntimeSnapshot, "flights"> {
  return { flights: Object.fromEntries(Object.entries(snapshot.flights)
    .filter(([, candidate]) => isTerminalFlightState(candidate.state)
      && !candidate.metadata?.supersededByFlightId && !candidate.metadata?.twinCopy)) };
}

export class BrokerFlightLifecycleService {
  constructor(private readonly options: BrokerFlightLifecycleServiceOptions) {}

  /** The registry as it is now, read-only. Do not hold it across an await. */
  private live(): Readonly<RuntimeSnapshot> {
    return this.options.runtime.peek?.() ?? this.options.runtime.snapshot();
  }

  /** Resolves true when a record was written. */
  readonly recordFlight = async (flight: FlightRecord, eligible?: () => boolean): Promise<boolean> => {
    if (flight.metadata?.supersededByFlightId === flight.id) return false;
    const invocation = this.options.invocationFor(flight.invocationId)
      ?? this.live().invocations[flight.invocationId];
    // Single chokepoint before journal/sqlite persistence, work-item promotion,
    // and mesh forwarding: scrub registered credentials from free-text fields.
    let flightToRecord = redactFlightRecordSecrets(
      flight,
    );
    let didRecordFlight = false;
    let previousFlight: FlightRecord | undefined;
    const twinCopy = isSupersededTwinCopy(this.live(), flightToRecord);
    await this.options.durableStore.runWrite(async () => {
      // Recheck the caller's observation after acquiring the canonical writer.
      if (eligible && !eligible()) return;
      const previous = this.options.journal.getFlight?.(flightToRecord.id) ?? this.live().flights[flightToRecord.id];
      previousFlight = previous;
      if (previous?.metadata?.taskFinalReplyMessageId && flightToRecord.metadata?.replyMessageId !== previous.metadata.taskFinalReplyMessageId) return;
      if (previous?.metadata?.completion !== undefined && (!invocation || !hasExplicitCompletion(invocation)
        || previous.invocationId !== flightToRecord.invocationId || previous.targetAgentId !== flightToRecord.targetAgentId
        || previous.requesterId !== flightToRecord.requesterId)) {
        throw new Error("completion_flight_identity_mismatch");
      }
      // A twin copy repeats an outcome the current flight already settled
      // under the completion contract, so it skips the contract's gates.
      if (invocation && hasExplicitCompletion(invocation) && !twinCopy) {
        if (!previous) throw new Error("completion_flight_unknown");
        if (this.options.journal.getCurrentFlightForInvocation
          && this.options.journal.getCurrentFlightForInvocation(invocation.id)?.id !== flightToRecord.id) return;
        const completion = flightCompletion(previous);
        if (!completion) throw new Error("completion_state_invalid");
        // Adapter/status snapshots never own the contract revision or obligations.
        flightToRecord = { ...flightToRecord, metadata: { ...flightToRecord.metadata, completion } };
        // The operator's Done closes a task under review; no further agent reply is owed.
        if (taskReadyOf(flightToRecord)?.state !== "done" && (flightToRecord.state === "completed" || (flightToRecord.state === "failed"
          && ["empty_reply", "empty_completed_output"].includes(String(flightToRecord.metadata?.failureStage))))) {
          const replyId = flightToRecord.metadata?.replyMessageId;
          const reply = typeof replyId === "string"
            ? await readMessageRecord(this.live().messages, replyId) ?? this.options.journal.getMessage?.(replyId)
            : undefined;
          if (!reply || !isFinalReplyForInvocation(reply, invocation)
            || !explicitReplyMatchesFlight(reply, invocation, previous, this.live().flights, this.options.journal.getFlight?.bind(this.options.journal))) {
            if (flightToRecord.metadata?.completedByBrokerReply === true) return;
            const { resultReply: _result, failureStage: _failure, ...metadata } = flightToRecord.metadata ?? {};
            // Keep the turn's own output: if no task reply ever arrives, the
            // flight fails with it instead of losing it.
            const awaitingFinalOutput = flightToRecord.output ?? previous.metadata?.awaitingFinalOutput;
            // A repeated report of the same turn end keeps the clock it started.
            const repeatedSince = previous.state === "waiting" && completion.awaitingFinal === true
              ? previous.metadata?.awaitingFinalSince : undefined;
            const awaitingFinalSince = typeof repeatedSince === "number" ? repeatedSince : this.now();
            flightToRecord = { ...flightToRecord, state: "waiting", completedAt: undefined, output: undefined, error: undefined,
              summary: "Execution ended; awaiting an explicit final reply.",
              metadata: { ...metadata, completion: { ...completion, awaitingFinal: true }, awaitingFinalSince,
                ...(awaitingFinalOutput !== undefined ? { awaitingFinalOutput } : {}) } };
          }
        }
      }
      // A late finish for a dead flight: the report wins over the guess. A
      // writer that rebuilt the record from the dead one still carries its
      // markers, so a finish clears them here.
      const correcting = Boolean(previous && isDeadFlight(previous)
        && (flightToRecord.state === "completed" || (flightToRecord.state === "failed" && !isDeadFlight(flightToRecord))));
      if (correcting && previous) {
        const now = this.now();
        const inheritedSupervisorGuess =
          flightToRecord.metadata?.reconciledFailureCause === true
          && flightToRecord.metadata?.failureCause === previous.metadata?.failureCause;
        flightToRecord = {
          ...flightToRecord,
          completedAt: flightToRecord.completedAt && flightToRecord.completedAt !== previous.completedAt
            ? flightToRecord.completedAt
            : now,
          metadata: {
            ...flightToRecord.metadata,
            ...deadFlightCorrectionMetadata(now),
            reconciledFailureCause: undefined,
            // The supervisor's cause was part of the guess. Only a cause the
            // reported failure brings itself may stay on the record.
            failureCause: flightToRecord.state === "failed" && !inheritedSupervisorGuess
              ? flightToRecord.metadata?.failureCause
              : undefined,
          },
        };
      }
      flightToRecord = keepFlightRefusals(previous, holdBlockedFlight(previous, flightToRecord));
      flightToRecord = normalizeRecordedFlight(flightToRecord, invocation, this.now());
      // A delayed adapter/status update cannot erase an acknowledged reply
      // while its separate completion write is being recovered.
      if (previous?.metadata?.acceptedReply !== undefined) {
        flightToRecord = { ...flightToRecord, metadata: {
          ...flightToRecord.metadata, acceptedReply: previous.metadata.acceptedReply,
        } };
      }
      if (previous && isTerminalFlightState(previous.state)) {
        // Terminal enrichment must not erase/reopen a durable reply intent.
        // Only the result outbox's compare-and-write marks it delivered.
        flightToRecord = { ...flightToRecord,
          // Preserve the first report's human-readable terminal payload.
          ...(previous.metadata?.terminalReport && !correcting ? { summary: previous.summary } : {}),
          metadata: {
          ...previous.metadata, ...flightToRecord.metadata,
          ...(previous.metadata?.resultReply ? { resultReply: previous.metadata.resultReply } : {}),
          ...(previous.metadata?.terminalReport ? { terminalReport: previous.metadata.terminalReport } : {}),
        } };
      }
      if (twinCopy) {
        const { terminalReport: _report, workPromotion: _promotion, ...metadata } = flightToRecord.metadata ?? {};
        flightToRecord = { ...flightToRecord, metadata };
      } else {
        if (!previous?.metadata?.terminalReport) {
          flightToRecord = this.options.prepareTerminalReport?.(flightToRecord, invocation) ?? flightToRecord;
        }
        flightToRecord = this.options.prepareTaskReady?.(previous, flightToRecord, invocation) ?? flightToRecord;
        flightToRecord = this.options.prepareWorkPromotion?.(flightToRecord, invocation, previous) ?? flightToRecord;
      }
      if (previous && isDuplicateFlightUpdate(previous, flightToRecord)) {
        return;
      }
      if (previous && shouldIgnoreFlightUpdate(previous, flightToRecord)) {
        this.options.warn?.(
          `[openscout-runtime] ignored stale flight update ${flightToRecord.id}: ${previous.state} -> ${flightToRecord.state}`,
        );
        return;
      }

      // A twin copy never becomes the invocation's current flight: the twin
      // keeps its dispatch, pending result reply and work promotion.
      const entries = await this.options.durableStore.commitEntries(
        { kind: "flight.record", flight: flightToRecord, ...(twinCopy ? { preserveCurrent: true } : {}) },
        async () => {
          await this.options.runtime.upsertFlight(flightToRecord, twinCopy ? { preserveCurrent: true } : undefined);
        },
        { enqueueProjection: false },
      );
      await this.options.durableStore.applyProjectedEntries(entries);
      didRecordFlight = true;
    });
    if (!didRecordFlight) return false;

    // Start delivery before unrelated endpoint/work bookkeeping can fail. The
    // durable intent remains recoverable even when this process stops here.
    if (flightToRecord.metadata?.terminalReport) {
      void this.options.deliverTerminalReport?.(flightToRecord.id).catch((error) => {
        this.options.warn?.(`[openscout-runtime] terminal report pending ${flightToRecord.id}:`, error);
      });
    }
    await this.reconcileMessageDeliveriesForFlight(flightToRecord, invocation);
    if (twinCopy) return true;
    if (this.options.onFlightRecorded) {
      try {
        await this.options.onFlightRecorded(previousFlight, flightToRecord, invocation);
      } catch (error) {
        this.options.warn?.(
          `[openscout-runtime] Ready follow-up failed for flight ${flightToRecord.id}:`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    if (invocation && isTerminalFlightState(flightToRecord.state)) {
      try {
        await this.options.promoteInvocationFlightToWork(
          invocation,
          flightToRecord,
          flightToRecord.output ?? flightToRecord.error ?? flightToRecord.summary,
        );
      } catch (error) {
        this.options.warn?.(
          `[openscout-runtime] failed to update work item for flight ${flightToRecord.id}:`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    // Role lifecycle: post-ask summary when an assigned orchestrator is
    // target or requester. Only on transition into terminal (not re-writes).
    if (
      isTerminalFlightState(flightToRecord.state)
      && !isTerminalFlightState(previousFlight?.state ?? "queued")
      && this.options.onTerminalFlight
    ) {
      try {
        await this.options.onTerminalFlight({
          flight: flightToRecord,
          invocation,
          previous: previousFlight,
        });
      } catch (error) {
        this.options.warn?.(
          `[openscout-runtime] role lifecycle failed for flight ${flightToRecord.id}:`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }

    try {
      await this.options.maybeForwardFlightToAuthority(flightToRecord);
    } catch (error) {
      this.options.warn?.(
        `[openscout-runtime] failed to forward flight ${flightToRecord.id} to conversation authority:`,
        error instanceof Error ? error.message : String(error),
      );
    }

    if (isTerminalFlightState(flightToRecord.state) && !isTerminalFlightState(previousFlight?.state ?? "queued")) {
      await this.closeSupersededTwins(flightToRecord, invocation);
    }
    return true;
  };

  readonly reconcileStaleLocalDeliveries = async (messageId?: string): Promise<void> => {
    const byAgent = new Map<string, AgentEndpoint[]>();
    let examined = 0;
    const now = this.now();
    let snapshot: RuntimeSnapshot | undefined;
    let messageFreeSnapshot: RuntimeSnapshot | undefined;

    await this.options.journal.visitDeliveries(async (delivery) => {
      // Terminal/non-agent records cannot reconcile; avoid a full registry copy
      // on every incoming message when the scan contains no eligible records.
      if (delivery.targetKind !== "agent" || !staleReconcileableDeliveryStatuses.has(delivery.status)) return;
      if (messageId && delivery.messageId !== messageId) return;
      if (!messageId && ++examined % 128 === 0) await new Promise<void>(resolve => setImmediate(resolve));
      if (!snapshot) {
        snapshot = this.options.runtime.peek?.() ?? this.options.runtime.snapshot();
        for (const endpoint of Object.values(snapshot.endpoints)) {
          const bucket = byAgent.get(endpoint.agentId) ?? [];
          bucket.push(endpoint);
          byAgent.set(endpoint.agentId, bucket);
        }
      }
      const endpoints = byAgent.get(delivery.targetId);
      if (!endpoints) return;
      messageFreeSnapshot ??= { ...snapshot, messages: {} };
      if (!staleLocalDeliveryReason(messageFreeSnapshot, delivery, { now, endpoints })) return;
      const latestAttemptAt = this.options.journal
        .listDeliveryAttempts?.(delivery.id)
        .at(-1)?.createdAt;
      // Message age can only make a candidate younger. If other timestamps or
      // the endpoint state already rule out reconciliation, avoid opening a
      // cold history view for every active delivery on every accepted message.
      if (!staleLocalDeliveryReason(messageFreeSnapshot, delivery, { now, latestAttemptAt, endpoints })) return;
      const message = delivery.messageId
        ? await readMessageRecord(snapshot.messages, delivery.messageId) : undefined;
      const reason = staleLocalDeliveryReason({
        ...snapshot, messages: message ? { [message.id]: message } : {},
      }, delivery, { now, latestAttemptAt, endpoints });
      if (!reason) {
        return;
      }

      const changed = await this.options.updateDeliveryStatusIf({
        deliveryId: delivery.id,
        status: "failed",
        metadata: {
          failureReason: "agent_offline",
          failureDetail: `Stale local delivery reconciled: ${reason}`,
          staleLocalRegistration: true,
          reconciledStaleDelivery: true,
          reconciledReason: reason,
          reconciledAt: now,
        },
        leaseOwner: null,
        leaseExpiresAt: null,
      }, (current) => isDeepStrictEqual(current, delivery)
        // Spine decodes each read separately. Compare all fields under the
        // writer to reject a claim or completion that raced the stale read.
        && !(current.leaseOwner && typeof current.leaseExpiresAt === "number"
          && current.leaseExpiresAt > this.now()));
      if (changed) this.options.warn?.(`[openscout-runtime] reconciled stale local delivery ${delivery.id}: ${reason}`);
    }, { activeOnly: true, messageId, agentsOnly: true });
  };

  /** Closes open flights that this newly finished flight took over. */
  private async closeSupersededTwins(twin: FlightRecord, invocation: InvocationRequest | undefined): Promise<void> {
    // Operator-owned tasks settle through their own answer path.
    if (invocation?.metadata?.humanOwned === true) return;
    const snapshot = this.options.runtime.peek?.() ?? this.options.runtime.snapshot();
    if (twin.metadata?.supersededByFlightId || twin.metadata?.twinCopy) return;
    const sources = outcomeSources(snapshot);
    const open = Object.values(snapshot.flights).filter((flight) => (
      flight.id !== twin.id
      && flight.invocationId === twin.invocationId
      && supersedingTwinFlight(sources, flight)?.id === twin.id
    ));
    if (open.length === 0 || this.options.isInvocationActive(twin.invocationId)) return;
    for (const flight of open) {
      try {
        await this.recordFlight(closedAsSupersededTwin(flight, twin, this.now()));
      } catch (error) {
        this.options.warn?.(
          `[openscout-runtime] failed to close flight ${flight.id} superseded by ${twin.id}:`,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  private supervising: Promise<void> | null = null;

  /**
   * The flight supervisor's tick (docs/specs/flight-supervisor.md). It runs on
   * a timer, at startup and after local agent sync. Runs never overlap: a
   * caller during a tick waits for that tick.
   */
  readonly superviseFlights = (): Promise<void> => {
    if (this.supervising) return this.supervising;
    this.supervising = this.superviseOnce().finally(() => {
      this.supervising = null;
    });
    return this.supervising;
  };

  /** Former name of {@link superviseFlights}. */
  readonly reconcileStaleWorkingFlights = (): Promise<void> => this.superviseFlights();

  /** True when another node owns this flight, so this node holds a mirror. */
  isMirroredFlight(flight: FlightRecord): boolean {
    const owner = flightOwnerNodeId(flight);
    const local = this.options.localNodeId?.()?.trim();
    return Boolean(owner && local && owner !== local);
  }

  private deadlines(): SupervisorDeadlines {
    return {
      ...DEFAULT_SUPERVISOR_DEADLINES,
      ...(this.options.deadlines ?? {}),
      ...(this.options.resolveDeadlines?.() ?? {}),
    };
  }

  private async superviseOnce(): Promise<void> {
    const snapshot = this.options.runtime.snapshot();
    const now = this.now();
    const deadlines = this.deadlines();
    const sources = outcomeSources(snapshot);
    let activity: ReadonlyMap<string, number> | null = null;

    for (const flight of Object.values(snapshot.flights)) {
      if (snapshot.invocations[flight.invocationId]?.metadata?.humanOwned === true) continue;
      if (isTerminalFlightState(flight.state)) continue;
      if (this.isMirroredFlight(flight)) continue;
      const twin = supersedingTwinFlight(sources, flight);
      if (twin && !this.options.isInvocationActive(flight.invocationId)) {
        if (await this.recordFlight(closedAsSupersededTwin(flight, twin, now))) {
          this.options.warn?.(`[openscout-runtime] closed flight ${flight.id}: superseded by ${twin.state} flight ${twin.id}`);
        }
        continue;
      }
      const interrupted = interruptedCodexFlight(flight, this.options.bootedAt);
      if (interrupted && !this.options.isInvocationActive(flight.invocationId)) {
        await this.recordFlight(interrupted, () => {
          const current = this.options.journal.getFlight?.(flight.id)
            ?? this.live().flights[flight.id];
          return !this.options.isInvocationActive(flight.invocationId) && isDeepStrictEqual(current, flight);
        });
        continue;
      }
      const failure = staleWorkingFlightFailure(snapshot, flight, {
        isInvocationActive: this.options.isInvocationActive,
        now,
        bootedAt: this.options.bootedAt,
      });
      if (failure) {
        await this.declareDead(flight, failure, now);
        continue;
      }

      const seen: ReadonlyMap<string, number> = activity ??= await this.options.sessionActivity?.() ?? new Map();
      const observedAt = Math.max(0, ...flightSessionIds(flight).map((id) => seen.get(id) ?? 0));
      const lastEvidenceAt = Math.max(flightLastEvidenceAt(flight), observedAt);
      if (deadlines.deadAfterMs !== null && lastEvidenceAt > 0 && now - lastEvidenceAt >= deadlines.deadAfterMs
        && !this.options.isInvocationActive(flight.invocationId)) {
        await this.declareDead(flight, {
          cause: "no_progress",
          detail: `no progress for ${Math.floor((now - lastEvidenceAt) / 60_000)} min`,
        }, now);
        continue;
      }
      if (flight.state !== "running") continue;
      const liveness = flightLiveness({ lastEvidenceAt, now, deadlines });
      if (liveness === recordedFlightLiveness(flight)) continue;
      // Only a change of level is written, so a quiet flight costs one write
      // per level, not one per tick.
      await this.recordFlight({
        ...flight,
        metadata: { ...(flight.metadata ?? {}), liveness, lastEvidenceAt },
      }, () => {
        const current = this.options.journal.getFlight?.(flight.id)
          ?? this.live().flights[flight.id];
        return current?.state === "running" && recordedFlightLiveness(current) !== liveness;
      });
    }
  }

  // A later dispatch is circumstantial evidence. Leave actual completion to
  // reply recovery (including its authorization and explicit-completion gates).
  private hasTurnEvidence(flight: FlightRecord, failure: StaleWorkingFlightFailure): boolean {
    if (flight.output?.trim() || flight.metadata?.acceptedReply || flight.metadata?.taskFinalReplyMessageId
      || flight.metadata?.supersededByFlightId) return true;
    const live = this.live();
    const current = this.options.journal.getCurrentFlightForInvocation?.(flight.invocationId);
    if (current && current.id !== flight.id && !current.metadata?.supersededByFlightId) return true;
    const later = failure.movedOnToFlightId && live.flights[failure.movedOnToFlightId];
    const turn = (flight.metadata?.dispatchAck as { nativeTurnId?: string } | undefined)?.nativeTurnId;
    if (later && turn && turn === (later.metadata?.dispatchAck as { nativeTurnId?: string } | undefined)?.nativeTurnId) return true;

    const invocation = this.options.invocationFor(flight.invocationId) ?? live.invocations[flight.invocationId];
    if (!invocation?.conversationId || !invocation.messageId) return false;
    const replies = this.options.journal.repliesTo?.(invocation.conversationId, invocation.messageId)
      ?? Object.values(live.messages);
    for (const message of replies) {
      if (message.conversationId !== invocation.conversationId || message.replyToMessageId !== invocation.messageId) continue;
      if (message.createdAt >= (flight.startedAt ?? invocation.createdAt) - 5_000
        && isFinalReplyForInvocation(message, invocation)
        && explicitReplyMatchesFlight(message, invocation, flight, live.flights, this.options.journal.getFlight?.bind(this.options.journal))) return true;
      const followup = message.metadata?.taskFollowup as { invocationId?: string; flightId?: string; steer?: boolean } | undefined;
      if (message.metadata?.workerSteered === true && followup?.steer && followup.invocationId === invocation.id
        && (followup.flightId ? followup.flightId === flight.id : message.createdAt >= (flight.startedAt ?? invocation.createdAt))) return true;
    }
    return false;
  }

  /**
   * The harness itself reports that the session ended its turn at `idleSince`.
   * A running flight dispatched before then, with no reply for the idle window,
   * will not get one from this turn. A late reply still corrects it.
   */
  readonly closeSilentTurns = async (input: { agentId: string; idleSince: number }): Promise<void> => {
    const now = this.now();
    const idleMs = now - input.idleSince;
    if (idleMs < AWAITING_FINAL_REPLY_IDLE_MS) return;
    for (const flight of Object.values(this.live().flights)) {
      if (flight.state !== "running" || !matchesReaperAgentId(flight.targetAgentId, input.agentId)) continue;
      if (this.isMirroredFlight(flight) || isResumableInPlaceFlight(flight)) continue;
      const dispatchedAt = flightDispatchedAt(flight);
      if (dispatchedAt <= 0 || dispatchedAt >= input.idleSince || this.options.isInvocationActive(flight.invocationId)) continue;
      await this.declareDead(flight, {
        cause: "no_progress",
        why: "turn_ended_silent",
        detail: `the session ended its turn without a task reply and stayed idle for ${Math.floor(idleMs / 60_000)} min`,
      }, now, true);
    }
  };

  private async declareDead(
    flight: FlightRecord,
    failure: StaleWorkingFlightFailure,
    now: number,
    circumstantial = failure.cause === "session_moved_on",
  ): Promise<void> {
    const agent = this.live().agents[flight.targetAgentId] as AgentDefinition | undefined;
    const unrepliedOutput = flight.metadata?.awaitingFinalOutput;
    const local = this.options.localNodeId?.()?.trim();
    const inferredFailureCause = flight.metadata?.failureCause === undefined
      ? failedRunCauseFromDeathCause(failure.cause)
      : undefined;
    const deadFlight: FlightRecord = {
      ...flight,
      ...(typeof unrepliedOutput === "string" && unrepliedOutput ? { output: unrepliedOutput } : {}),
      // On the wire a dead flight is `failed` with outcome "dead", so peers
      // that know only the seven states still treat it as terminal.
      state: "failed",
      summary: `${agent?.displayName ?? flight.targetAgentId} didn't finish.`,
      // People read `error`; the technical detail stays in `reconciledReason`.
      error: `Didn't finish: ${plainDeadFlightReason(failure, agent?.displayName ?? flight.targetAgentId)}`,
      // Kept for storage and older readers. `flightFinishedAt` never reads
      // it for a dead flight.
      completedAt: now,
      metadata: {
        ...(flight.metadata ?? {}),
        outcome: "dead",
        deathCause: failure.cause,
        failureCause: flight.metadata?.failureCause ?? inferredFailureCause,
        ...(inferredFailureCause !== undefined ? { reconciledFailureCause: true } : {}),
        declaredDeadAt: now,
        liveness: "stalled",
        ...(failure.movedOnToFlightId ? { movedOnToFlightId: failure.movedOnToFlightId } : {}),
        ...(local ? { supervisor: { nodeId: flightOwnerNodeId(flight) ?? local } } : {}),
        reconciledReason: failure.detail,
        reconciledAt: now,
      },
    };
    const recorded = await this.recordFlight(deadFlight, !circumstantial ? undefined : () => {
      const current = this.options.journal.getFlight?.(flight.id) ?? this.live().flights[flight.id];
      if (this.options.isInvocationActive(flight.invocationId) || !isDeepStrictEqual(current, flight)) return false;
      return !this.hasTurnEvidence(flight, failure);
    });
    if (!recorded) return;
    this.options.warn?.(`[openscout-runtime] flight ${flight.id} didn't finish (${failure.cause}): ${failure.detail}`);
  }

  private async reconcileMessageDeliveriesForFlight(
    flight: FlightRecord,
    invocation: InvocationRequest | undefined,
  ): Promise<void> {
    const status = deliveryStatusForFlight(flight);
    if (!status || !invocation?.messageId) {
      return;
    }

    const updatedAt = flight.completedAt ?? this.now();
    await this.options.journal.visitDeliveries(async (delivery) => {
      // External receipts report provider evidence, not local flight projections.
      if (delivery.metadata?.externalSession === true) return;
      if (!(delivery.messageId === invocation.messageId
        && delivery.targetId === flight.targetAgentId
        && delivery.status !== status
        && (
          !terminalDeliveryStatuses.has(delivery.status)
          || (
            delivery.status === "failed"
            && delivery.metadata?.reconciledStaleDelivery === true
            && (status === "running" || status === "completed")
          )
        )
      )) return;
      const recoveringFalseStaleFailure = delivery.status === "failed"
        && delivery.metadata?.reconciledStaleDelivery === true
        && (status === "running" || status === "completed");
      await this.options.updateDeliveryStatus({
        deliveryId: delivery.id,
        status,
        metadata: {
          invocationId: flight.invocationId,
          flightId: flight.id,
          flightState: flight.state,
          flightStatusUpdatedAt: updatedAt,
          ...(recoveringFalseStaleFailure ? {
            failureReason: null,
            failureDetail: null,
            recoveredFromStaleReconciliation: true,
            recoveredAt: updatedAt,
          } : {}),
          ...(flight.error ? { failureDetail: flight.error } : {}),
        },
        leaseOwner: null,
        leaseExpiresAt: null,
      });
    }, { messageId: invocation.messageId });
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}
