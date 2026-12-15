import type {
  AgentEndpoint,
  CollaborationEvent,
  CollaborationRecord,
  ControlEvent,
  ConversationBinding,
  ConversationDefinition,
  ConversationReadCursor,
  DeliveryAttempt,
  DeliveryIntent,
  DurableAction,
  DurableActionHeartbeatInput,
  DurableAttempt,
  DurableCheckpoint,
  DurableSignal,
  FlightRecord,
  InvocationRequest,
  MessageRecord,
  NodeDefinition,
  ScoutDispatchRecord,
  ThreadEventEnvelope,
} from "@openscout/protocol";

import type { BrokerInvocationDispatchJob } from "./broker-dispatch-job.js";
import type { RuntimeActorIdentity, RuntimeAgentDefinition } from "./registry.js";

export type BrokerJournalReplayBarrier = {
  id: string;
  at?: number;
  createdAt?: number;
  projectionId?: string;
  projectionVersion?: number;
  reason?: string;
};

export type BrokerJournalReplayBoundary = {
  size: number;
  fileIdentity?: string;
  barrierId?: string;
};

export type BrokerJournalReplayOptions = {
  afterBarrier?: {
    id: string;
    projectionId?: string;
    projectionVersion?: number;
  };
  afterBarrierId?: string;
  signal?: AbortSignal;
};

export type BrokerDurableStoreLike = {
  runWrite: <T>(work: () => Promise<T>) => Promise<T>;
  commitEntries: (
    entriesInput: BrokerJournalEntry | BrokerJournalEntry[],
    applyRuntime: (entries: BrokerJournalEntry[]) => Promise<void>,
    options?: BrokerDurableCommitOptions,
  ) => Promise<BrokerJournalEntry[]>;
  applyProjectedEntries: (
    entriesInput: BrokerJournalEntry | BrokerJournalEntry[],
  ) => Promise<void>;
};

export type ControlEventPayloadRecord =
  | { kind: "message"; id: string }
  | { kind: "invocation"; id: string }
  | { kind: "flight"; id: string }
  | { kind: "delivery"; id: string }
  | { kind: "collaboration_record"; id: string }
  | { kind: "collaboration_event"; id: string };

/**
 * Canonical mutation entry submitted through the broker's durable commit path.
 * Core entities persist directly to Spine (`spine.sqlite`), while auxiliary
 * operational records persist directly to SQLite (`control-plane.sqlite`).
 */
export type BrokerJournalEntry =
  | { kind: "node.upsert"; node: NodeDefinition }
  | { kind: "actor.upsert"; actor: RuntimeActorIdentity }
  | { kind: "agent.upsert"; agent: RuntimeAgentDefinition }
  | { kind: "agent.delete"; agentId: string; conversationIds?: string[] }
  | { kind: "agent.endpoint.upsert"; endpoint: AgentEndpoint }
  | { kind: "agent.endpoint.delete"; endpointId: string; agentId?: string }
  | { kind: "actor.delete"; actorId: string; conversationIds?: string[] }
  | { kind: "conversation.upsert"; conversation: ConversationDefinition }
  | { kind: "binding.upsert"; binding: ConversationBinding }
  | { kind: "message.record"; message: MessageRecord }
  | { kind: "conversation.read_cursor.upsert"; cursor: ConversationReadCursor }
  | { kind: "invocation.record"; invocation: InvocationRequest }
  | { kind: "invocation.dispatch_job.record"; job: BrokerInvocationDispatchJob }
  | { kind: "flight.record"; flight: FlightRecord; preserveCurrent?: boolean }
  | { kind: "collaboration.record"; record: CollaborationRecord }
  | { kind: "collaboration.event.record"; event: CollaborationEvent }
  | { kind: "deliveries.record"; deliveries: DeliveryIntent[] }
  | { kind: "delivery.attempt.record"; attempt: DeliveryAttempt }
  | { kind: "durable.action.record"; action: DurableAction }
  | { kind: "durable.action.heartbeat"; input: DurableActionHeartbeatInput }
  | { kind: "durable.attempt.record"; attempt: DurableAttempt }
  | { kind: "durable.checkpoint.record"; checkpoint: DurableCheckpoint }
  | { kind: "durable.signal.record"; signal: DurableSignal }
  | { kind: "control.event.record"; event: ControlEvent; payloadRecord?: ControlEventPayloadRecord }
  | { kind: "journal.replay_barrier"; barrier: BrokerJournalReplayBarrier }
  | {
      kind: "delivery.status.update";
      deliveryId: string;
      status: DeliveryIntent["status"];
      metadata?: Record<string, unknown>;
      leaseOwner?: string | null;
      leaseExpiresAt?: number | null;
    }
  | { kind: "scout.dispatch.record"; dispatch: ScoutDispatchRecord };

export type BrokerDurableCommitOptions = {
  enqueueProjection?: boolean;
};

export type BrokerThreadEventPublisher = {
  publish(events: ThreadEventEnvelope[]): void;
};

export type BrokerCommittedEntryPublisher = {
  notifyCommitted(entries: BrokerJournalEntry[]): void;
};

export function normalizeBrokerJournalEntries(
  entriesInput: BrokerJournalEntry | BrokerJournalEntry[],
): BrokerJournalEntry[] {
  return Array.isArray(entriesInput) ? entriesInput : [entriesInput];
}
