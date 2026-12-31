import { createHash, randomUUID } from "node:crypto";
import {
  projectFlightRecord,
  type AgentDefinition,
  type AgentEndpoint,
  type ConversationDefinition,
  type ConversationReadCursor,
  type DeliveryIntent,
  type FlightRecord,
  type InvocationRequest,
  type MessageRecord,
  type NodeDefinition,
} from "@openscout/protocol";
import type { BrokerCommittedEntryPublisher, BrokerJournalEntry } from "../broker-mutations.js";
import {
  createRuntimeRegistrySnapshot,
  type RuntimeActorIdentity,
  type RuntimeRegistrySnapshot,
} from "../registry.js";
import { withWriteTimestampsMs } from "../write-timestamp.js";
import type { SpineReaderPool } from "./reader.js";
import { createShadowCommitSeal } from "./shadow-seal.js";
import {
  assertCanonicalIdemPrefix,
  memberCompositeId,
  SpineError,
  type SpineActorRecord,
  type SpineBlobRef,
  type SpineCollection,
  type SpineCommand,
  type SpineConversationRecord,
  type SpineDeliveryRecord,
  type SpineEndpointRecord,
  type SpineFlightRecord,
  type SpineInvocationRecord,
  type SpineMemberRecord,
  type SpineMessageRecord,
  type SpineNodeRecord,
  type SpineRecordObject,
  type SpineShadowWatermark,
} from "./types.js";
import { validateSpineCommand, type SpineWriter } from "./writer.js";

export type SpineShadowStats = {
  mirroredBatches: number;
  mirroredEntries: number;
  ignoredEntries: number;
  errorCount: number;
  lastSeq: number;
  lastError: string | null;
};

export type LegacyShadowState = {
  snapshot: RuntimeRegistrySnapshot;
  deliveries?: ReadonlyMap<string, DeliveryIntent> | Record<string, DeliveryIntent>;
};

export type ShadowDivergenceKind = "missing_in_spine" | "extra_in_spine" | "hash_mismatch";

export type ShadowDivergence = {
  collection: string;
  id: string;
  kind: ShadowDivergenceKind;
  legacyHash?: string;
  spineHash?: string;
  legacyRecord?: unknown;
  spineRecord?: unknown;
};

export type ShadowCollectionSummary = {
  legacy: number;
  spine: number;
  matched: number;
  diverged: number;
  retainedHistorical?: number;
};

export type ShadowVerificationReport = {
  ok: boolean;
  matched: number;
  divergences: ShadowDivergence[];
  counts: Record<string, ShadowCollectionSummary>;
};

export type VerifyShadowOptions = {
  /** Maximum mismatch record samples retained in `divergences` (default 100). */
  maxDivergenceSamples?: number;
  /** Optional IDs evicted from legacy RAM by history.rotate but intentionally retained in Spine. */
  retainedHistoricalIds?: Partial<Record<SpineCollection, ReadonlySet<string>>>;
  /**
   * Optional composite member IDs (`memberCompositeId(conversationId, actorId)`) whose
   * historical read cursor was purged when Spine deleted the removed participant row.
   * If that actor is later re-added without a new `conversation.read_cursor.upsert`, Spine
   * starts the re-added member with a fresh `[0, 0, null]` cursor while legacy
   * `FileBackedBrokerJournal` still retains the pre-removal cursor in `snapshot.readCursors`.
   */
  purgedMemberCursors?: ReadonlySet<string>;
};

/**
 * Deterministic deep-sorted canonical JSON stringifier (strips undefined object properties).
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((k) => record[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(",")}}`;
}

export function canonicalRecordHash(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value), "utf8").digest("hex");
}

function mergeMetadata(
  current: Record<string, unknown> | undefined,
  patch: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!patch) return current;
  return { ...(current ?? {}), ...patch };
}

function extractLeaseUntil(endpoint: AgentEndpoint): number | null {
  const meta = endpoint.metadata as Record<string, unknown> | undefined;
  const raw = meta?.leaseUntil ?? meta?.expiresAt;
  return typeof raw === "number" && Number.isFinite(raw) ? raw : null;
}

function extractEndpointCapabilities(endpoint: AgentEndpoint): string[] {
  const meta = endpoint.metadata as Record<string, unknown> | undefined;
  if (Array.isArray(meta?.capabilities)) {
    return meta.capabilities.filter((c): c is string => typeof c === "string");
  }
  return [];
}

function projectExpectedActorFields(
  actor: RuntimeActorIdentity | undefined,
  agent: AgentDefinition | undefined,
): Record<string, unknown> {
  const identity = actor ?? agent;
  if (!identity) throw new Error("Missing actor identity");
  const id = agent?.id ?? identity.id;
  const { kind, displayName } = identity;
  const handle = actor?.handle ?? agent?.handle ?? null;
  const createdAt = actor?.createdAt ?? (agent as (AgentDefinition & { createdAt?: number }) | undefined)?.createdAt ?? null;
  return {
    id,
    kind,
    displayName,
    handle,
    createdAt,
    agentClass: agent?.agentClass ?? null,
    authorityNodeId: agent?.authorityNodeId ?? null,
    ownerId: agent?.ownerId ?? null,
    homeNodeId: agent?.homeNodeId ?? null,
    definitionId: agent?.definitionId ?? null,
    capabilities: agent?.capabilities ?? null,
    wakePolicy: agent?.wakePolicy ?? null,
    advertiseScope: agent?.advertiseScope ?? null,
    labels: actor?.labels ?? agent?.labels ?? null,
    metadata: actor?.metadata ?? agent?.metadata ?? null,
  };
}

function projectSpineActorFields(row: SpineRecordObject): Record<string, unknown> {
  return {
    id: row.id ?? null,
    kind: row.kind ?? null,
    displayName: row.displayName ?? null,
    handle: row.handle ?? null,
    createdAt: row.createdAt ?? null,
    agentClass: row.agentClass ?? null,
    authorityNodeId: row.authorityNodeId ?? null,
    ownerId: row.ownerId ?? null,
    homeNodeId: row.homeNodeId ?? null,
    definitionId: row.definitionId ?? null,
    capabilities: row.capabilities ?? null,
    wakePolicy: row.wakePolicy ?? null,
    advertiseScope: row.advertiseScope ?? null,
    labels: row.labels ?? null,
    metadata: row.metadata ?? null,
  };
}

function buildUnifiedActorRecord(
  actor: RuntimeActorIdentity | undefined,
  agent: AgentDefinition | undefined,
): SpineActorRecord {
  const projected = projectExpectedActorFields(actor, agent);
  const base: SpineActorRecord = {
    id: projected.id as string,
    kind: projected.kind as string,
    displayName: projected.displayName as string,
    ...(projected.handle !== null ? { handle: projected.handle as string } : {}),
    ...(projected.createdAt !== null ? { createdAt: projected.createdAt as number } : {}),
    ...(projected.agentClass !== null ? { agentClass: projected.agentClass as string } : {}),
    ...(projected.authorityNodeId !== null ? { authorityNodeId: projected.authorityNodeId as string } : {}),
    ...(projected.ownerId !== null ? { ownerId: projected.ownerId as string } : {}),
    ...(projected.homeNodeId !== null ? { homeNodeId: projected.homeNodeId as string } : {}),
    ...(projected.definitionId !== null ? { definitionId: projected.definitionId } : {}),
    ...(projected.capabilities !== null ? { capabilities: projected.capabilities } : {}),
    ...(projected.wakePolicy !== null ? { wakePolicy: projected.wakePolicy } : {}),
    ...(projected.advertiseScope !== null ? { advertiseScope: projected.advertiseScope } : {}),
    ...(projected.labels !== null ? { labels: projected.labels } : {}),
    ...(projected.metadata !== null ? { metadata: projected.metadata } : {}),
    ...(actor ? { _legacyActor: actor } : {}),
    ...(agent ? { _legacyAgent: agent } : {}),
  };
  return base;
}

export class JournalEntryValidationError extends Error {
  constructor(
    readonly entryKind: string,
    message: string,
  ) {
    super(message);
    this.name = "JournalEntryValidationError";
  }
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function assertNonEmptyStr(value: unknown, kind: string, field: string): void {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new JournalEntryValidationError(kind, `Journal entry "${kind}" missing required non-empty string "${field}".`);
  }
}

function assertFiniteNum(value: unknown, kind: string, field: string): void {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new JournalEntryValidationError(kind, `Journal entry "${kind}" missing required finite number "${field}".`);
  }
}

function assertNestedObject(value: unknown, kind: string, field: string): Record<string, unknown> {
  if (!isRecordObject(value)) {
    throw new JournalEntryValidationError(kind, `Journal entry "${kind}" missing required object "${field}".`);
  }
  return value;
}

function assertOptionalStr(value: unknown, kind: string, field: string): void {
  if (value !== undefined && typeof value !== "string") {
    throw new JournalEntryValidationError(kind, `Journal entry "${kind}" requires string "${field}".`);
  }
}

function assertOptionalNullableStr(value: unknown, kind: string, field: string): void {
  if (value !== undefined && value !== null && typeof value !== "string") {
    throw new JournalEntryValidationError(kind, `Journal entry "${kind}" requires string or null "${field}".`);
  }
}

function assertOptionalFiniteNum(value: unknown, kind: string, field: string): void {
  if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value))) {
    throw new JournalEntryValidationError(kind, `Journal entry "${kind}" requires finite number "${field}".`);
  }
}

function assertOptionalNullableFiniteNum(value: unknown, kind: string, field: string): void {
  if (value !== undefined && value !== null && (typeof value !== "number" || !Number.isFinite(value))) {
    throw new JournalEntryValidationError(kind, `Journal entry "${kind}" requires finite number or null "${field}".`);
  }
}

function assertOptionalStrArray(value: unknown, kind: string, field: string): void {
  if (value !== undefined && (!Array.isArray(value) || !value.every((item) => typeof item === "string"))) {
    throw new JournalEntryValidationError(kind, `Journal entry "${kind}" requires string[] "${field}".`);
  }
}

function assertOptionalObj(value: unknown, kind: string, field: string): void {
  if (value !== undefined && !isRecordObject(value)) {
    throw new JournalEntryValidationError(kind, `Journal entry "${kind}" requires plain object "${field}".`);
  }
}

function assertOptionalNullableObj(value: unknown, kind: string, field: string): void {
  if (value !== undefined && value !== null && !isRecordObject(value)) {
    throw new JournalEntryValidationError(kind, `Journal entry "${kind}" requires plain object or null "${field}".`);
  }
}

const VALID_SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * Validates required AND optional projected domain fields on a decoded legacy
 * journal entry BEFORE translation touches nested properties or SpineWriter
 * runs `validateCommand()`. Ensures schema-corrupt entries are cleanly
 * classified as domain validation failures rather than uncaught TypeError or
 * fatal storage aborts.
 */
export function validateBrokerJournalEntry(entry: unknown): asserts entry is BrokerJournalEntry {
  if (!isRecordObject(entry) || typeof entry.kind !== "string" || entry.kind.trim().length === 0) {
    throw new JournalEntryValidationError("unknown", "Journal entry must be an object with a non-empty string kind.");
  }
  const kind = entry.kind;
  switch (kind) {
    case "node.upsert": {
      const n = assertNestedObject(entry.node, kind, "node");
      assertNonEmptyStr(n.id, kind, "node.id");
      assertNonEmptyStr(n.meshId, kind, "node.meshId");
      assertNonEmptyStr(n.name, kind, "node.name");
      assertNonEmptyStr(n.advertiseScope, kind, "node.advertiseScope");
      assertOptionalStr(n.hostName, kind, "node.hostName");
      assertOptionalStr(n.brokerUrl, kind, "node.brokerUrl");
      assertOptionalStr(n.webUrl, kind, "node.webUrl");
      assertOptionalStr(n.publicKey, kind, "node.publicKey");
      assertOptionalStr(n.trustTier, kind, "node.trustTier");
      assertOptionalFiniteNum(n.updatedAt, kind, "node.updatedAt");
      break;
    }
    case "actor.upsert": {
      const a = assertNestedObject(entry.actor, kind, "actor");
      assertNonEmptyStr(a.id, kind, "actor.id");
      assertNonEmptyStr(a.kind, kind, "actor.kind");
      assertNonEmptyStr(a.displayName, kind, "actor.displayName");
      assertOptionalStr(a.handle, kind, "actor.handle");
      assertOptionalStr(a.agentClass, kind, "actor.agentClass");
      assertOptionalStr(a.authorityNodeId, kind, "actor.authorityNodeId");
      assertOptionalStr(a.ownerId, kind, "actor.ownerId");
      assertOptionalStr(a.homeNodeId, kind, "actor.homeNodeId");
      assertOptionalFiniteNum(a.createdAt, kind, "actor.createdAt");
      assertOptionalFiniteNum(a.updatedAt, kind, "actor.updatedAt");
      break;
    }
    case "agent.upsert": {
      const a = assertNestedObject(entry.agent, kind, "agent");
      assertNonEmptyStr(a.id, kind, "agent.id");
      assertNonEmptyStr(a.kind, kind, "agent.kind");
      assertNonEmptyStr(a.displayName, kind, "agent.displayName");
      assertOptionalStr(a.handle, kind, "agent.handle");
      assertOptionalStr(a.agentClass, kind, "agent.agentClass");
      assertOptionalStr(a.authorityNodeId, kind, "agent.authorityNodeId");
      assertOptionalStr(a.ownerId, kind, "agent.ownerId");
      assertOptionalStr(a.homeNodeId, kind, "agent.homeNodeId");
      assertOptionalFiniteNum(a.createdAt, kind, "agent.createdAt");
      assertOptionalFiniteNum(a.updatedAt, kind, "agent.updatedAt");
      break;
    }
    case "agent.delete":
      assertNonEmptyStr(entry.agentId, kind, "agentId");
      break;
    case "actor.delete":
      assertNonEmptyStr(entry.actorId, kind, "actorId");
      break;
    case "agent.endpoint.upsert": {
      const ep = assertNestedObject(entry.endpoint, kind, "endpoint");
      assertNonEmptyStr(ep.id, kind, "endpoint.id");
      assertNonEmptyStr(ep.agentId, kind, "endpoint.agentId");
      assertNonEmptyStr(ep.nodeId, kind, "endpoint.nodeId");
      assertNonEmptyStr(ep.transport, kind, "endpoint.transport");
      assertNonEmptyStr(ep.state, kind, "endpoint.state");
      assertOptionalFiniteNum(ep.updatedAt, kind, "endpoint.updatedAt");
      break;
    }
    case "agent.endpoint.delete":
      assertNonEmptyStr(entry.endpointId, kind, "endpointId");
      break;
    case "conversation.upsert": {
      const c = assertNestedObject(entry.conversation, kind, "conversation");
      assertNonEmptyStr(c.id, kind, "conversation.id");
      assertNonEmptyStr(c.kind, kind, "conversation.kind");
      assertNonEmptyStr(c.title, kind, "conversation.title");
      assertNonEmptyStr(c.visibility, kind, "conversation.visibility");
      assertNonEmptyStr(c.shareMode, kind, "conversation.shareMode");
      assertNonEmptyStr(c.authorityNodeId, kind, "conversation.authorityNodeId");
      assertOptionalStrArray(c.participantIds, kind, "conversation.participantIds");
      assertOptionalFiniteNum(c.lastSeq, kind, "conversation.lastSeq");
      assertOptionalNullableStr(c.lastMessageId, kind, "conversation.lastMessageId");
      assertOptionalFiniteNum(c.lastMessageAt, kind, "conversation.lastMessageAt");
      assertOptionalFiniteNum(c.messageCount, kind, "conversation.messageCount");
      assertOptionalNullableStr(c.previewText, kind, "conversation.previewText");
      assertOptionalFiniteNum(c.createdAt, kind, "conversation.createdAt");
      assertOptionalFiniteNum(c.updatedAt, kind, "conversation.updatedAt");
      break;
    }
    case "conversation.read_cursor.upsert": {
      const cur = assertNestedObject(entry.cursor, kind, "readCursor");
      assertNonEmptyStr(cur.conversationId, kind, "cursor.conversationId");
      assertNonEmptyStr(cur.actorId, kind, "cursor.actorId");
      assertFiniteNum(cur.lastReadAt, kind, "cursor.lastReadAt");
      assertOptionalFiniteNum(cur.lastReadSeq, kind, "cursor.lastReadSeq");
      assertOptionalNullableStr(cur.lastReadMessageId, kind, "cursor.lastReadMessageId");
      assertOptionalFiniteNum(cur.updatedAt, kind, "cursor.updatedAt");
      break;
    }
    case "message.record": {
      const m = assertNestedObject(entry.message, kind, "message");
      assertNonEmptyStr(m.id, kind, "message.id");
      assertNonEmptyStr(m.conversationId, kind, "message.conversationId");
      assertNonEmptyStr(m.actorId, kind, "message.actorId");
      assertNonEmptyStr(m.originNodeId, kind, "message.originNodeId");
      assertNonEmptyStr(m.class, kind, "message.class");
      assertNonEmptyStr(m.visibility, kind, "message.visibility");
      assertNonEmptyStr(m.policy, kind, "message.policy");
      assertFiniteNum(m.createdAt, kind, "message.createdAt");
      assertOptionalStr(m.replyToMessageId, kind, "message.replyToMessageId");
      assertOptionalFiniteNum(m.seq, kind, "message.seq");
      assertOptionalFiniteNum(m.bodyBytes, kind, "message.bodyBytes");
      if (typeof m.body === "string") {
        if (m.bodyRef !== undefined) {
          throw new JournalEntryValidationError(kind, `Journal entry "${kind}" with string body must not include bodyRef.`);
        }
      } else if (m.body === null) {
        const ref = assertNestedObject(m.bodyRef, kind, "message.bodyRef");
        if (ref.refOnly !== true || typeof ref.sha256 !== "string" || !VALID_SHA256_HEX_RE.test(ref.sha256)
          || typeof ref.bytes !== "number" || !Number.isInteger(ref.bytes) || ref.bytes < 0) {
          throw new JournalEntryValidationError(kind, `Journal entry "${kind}" with body=null requires valid bodyRef.`);
        }
      } else {
        throw new JournalEntryValidationError(kind, `Journal entry "${kind}" requires string or null "message.body".`);
      }
      break;
    }
    case "invocation.record": {
      const inv = assertNestedObject(entry.invocation, kind, "invocation");
      assertNonEmptyStr(inv.id, kind, "invocation.id");
      assertNonEmptyStr(inv.requesterId, kind, "invocation.requesterId");
      assertNonEmptyStr(inv.requesterNodeId, kind, "invocation.requesterNodeId");
      assertNonEmptyStr(inv.targetAgentId, kind, "invocation.targetAgentId");
      assertNonEmptyStr(inv.action, kind, "invocation.action");
      if (typeof inv.task !== "string") {
        throw new JournalEntryValidationError(kind, `Journal entry "${kind}" requires string "invocation.task".`);
      }
      assertFiniteNum(inv.createdAt, kind, "invocation.createdAt");
      assertOptionalStr(inv.targetNodeId, kind, "invocation.targetNodeId");
      assertOptionalStr(inv.parentId, kind, "invocation.parentId");
      assertOptionalStr(inv.conversationId, kind, "invocation.conversationId");
      assertOptionalStr(inv.messageId, kind, "invocation.messageId");
      break;
    }
    case "flight.record": {
      const flt = assertNestedObject(entry.flight, kind, "flight");
      assertNonEmptyStr(flt.id, kind, "flight.id");
      assertNonEmptyStr(flt.invocationId, kind, "flight.invocationId");
      assertNonEmptyStr(flt.requesterId, kind, "flight.requesterId");
      assertNonEmptyStr(flt.targetAgentId, kind, "flight.targetAgentId");
      assertNonEmptyStr(flt.state, kind, "flight.state");
      assertOptionalFiniteNum(flt.generation, kind, "flight.generation");
      assertOptionalNullableObj(flt.executionResolution, kind, "flight.executionResolution");
      assertOptionalFiniteNum(flt.startedAt, kind, "flight.startedAt");
      assertOptionalFiniteNum(flt.completedAt, kind, "flight.completedAt");
      assertOptionalFiniteNum(flt.updatedAt, kind, "flight.updatedAt");
      break;
    }
    case "deliveries.record": {
      if (!Array.isArray(entry.deliveries)) {
        throw new JournalEntryValidationError(kind, `Journal entry "${kind}" requires array "deliveries".`);
      }
      for (const del of entry.deliveries) {
        const d = assertNestedObject(del, kind, "deliveries[]");
        assertNonEmptyStr(d.id, kind, "deliveries[].id");
        assertNonEmptyStr(d.targetId, kind, "deliveries[].targetId");
        assertNonEmptyStr(d.transport, kind, "deliveries[].transport");
        assertNonEmptyStr(d.status, kind, "deliveries[].status");
        assertOptionalStr(d.messageId, kind, "deliveries[].messageId");
        assertOptionalStr(d.invocationId, kind, "deliveries[].invocationId");
        assertOptionalStr(d.targetNodeId, kind, "deliveries[].targetNodeId");
        assertOptionalNullableStr(d.leaseOwner, kind, "deliveries[].leaseOwner");
        assertOptionalNullableFiniteNum(d.leaseExpiresAt, kind, "deliveries[].leaseExpiresAt");
        assertOptionalFiniteNum(d.updatedAt, kind, "deliveries[].updatedAt");
        assertOptionalObj(d.metadata, kind, "deliveries[].metadata");
      }
      break;
    }
    case "delivery.status.update":
      assertNonEmptyStr(entry.deliveryId, kind, "deliveryId");
      assertNonEmptyStr(entry.status, kind, "status");
      assertOptionalNullableStr(entry.leaseOwner, kind, "leaseOwner");
      assertOptionalNullableFiniteNum(entry.leaseExpiresAt, kind, "leaseExpiresAt");
      assertOptionalObj(entry.metadata, kind, "metadata");
      break;
    default:
      break;
  }
}

export type SpineMirrorBatchOptions = {
  idemPrefix?: string;
  /** Optional 0-based journal entry index for deterministic source-derived idempotency keys. */
  startEntryIndex?: number;
  /** Optional JSON string written atomically to `store_meta.journal_sync_json` in the same SQLite transaction. */
  journalSyncJson?: string;
  /** Optional synchronous guard executed inside `BEGIN IMMEDIATE` right before commit. */
  beforeCommitInTx?: () => void;
};

export type { SpineShadowWatermark };

const INTERNAL_BATCH_CONSTRUCT = Symbol("SpineShadowBatch.construct");

function makeDeterministicShadowIdem(
  idemPrefix: string,
  entryIndex: number,
  subIndex: number,
  kind: string,
  id: string,
): string {
  return JSON.stringify(["det", idemPrefix, entryIndex, subIndex, kind, id]);
}

function makeSourceEntryKey(idemPrefix: string, entryIndex: number): string {
  return JSON.stringify([idemPrefix, entryIndex]);
}

type SpineShadowBatchOverlay = {
  actors: Map<string, SpineRecordObject | null>;
  deliveries: Map<string, SpineDeliveryRecord | null>;
  /** Authoritative latest owner actorId per endpoint id (`null` = deleted tombstone). */
  endpointOwnerById: Map<string, string | null>;
  /** Authoritative latest member record per (conversationId, actorId) (`null` = deleted tombstone). */
  membersByConversation: Map<string, Map<string, SpineMemberRecord | null>>;
  /** Authoritative latest conversation record per conversation id staged in this batch. */
  conversationsById: Map<string, SpineConversationRecord>;
  /** Deterministic source entry keys already translated in this uncommitted batch. */
  seenSourceEntries: Set<string>;
};

function createSpineShadowBatchOverlay(): SpineShadowBatchOverlay {
  return {
    actors: new Map(),
    deliveries: new Map(),
    endpointOwnerById: new Map(),
    membersByConversation: new Map(),
    conversationsById: new Map(),
    seenSourceEntries: new Set(),
  };
}

function cloneSpineShadowBatchOverlay(parent: SpineShadowBatchOverlay): SpineShadowBatchOverlay {
  const membersByConversation = new Map<string, Map<string, SpineMemberRecord | null>>();
  for (const [conversationId, members] of parent.membersByConversation) {
    membersByConversation.set(conversationId, new Map(members));
  }
  return {
    actors: new Map(parent.actors),
    deliveries: new Map(parent.deliveries),
    endpointOwnerById: new Map(parent.endpointOwnerById),
    membersByConversation,
    conversationsById: new Map(parent.conversationsById),
    seenSourceEntries: new Set(parent.seenSourceEntries),
  };
}

export type SpineShadowFrameAppendResult = {
  readonly mirroredEntries: number;
  readonly ignoredEntries: number;
  readonly commandCount: number;
  readonly nextEntryIndex: number;
};

export type SpineShadowBatchSummary = {
  readonly idemPrefix: string;
  readonly startEntryIndex: number;
  readonly nextEntryIndex: number;
  readonly entryCount: number;
  readonly mirroredEntries: number;
  readonly ignoredEntries: number;
  readonly commandCount: number;
  readonly committed: boolean;
};

type InternalShadowBatchState = {
  readonly mirror: SpineShadowMirror;
  readonly idemPrefix: string;
  readonly startEntryIndex: number;
  readonly baseSeq: number;
  readonly baseWatermark: number;
  nextEntryIndex: number;
  readonly commands: SpineCommand[];
  overlay: SpineShadowBatchOverlay;
  mirroredEntries: number;
  ignoredEntries: number;
  lifecycle: "open" | "committing" | "committed";
};

const shadowBatchStates = new WeakMap<SpineShadowBatch, InternalShadowBatchState>();

/**
 * Sealed, unforgeable shadow batch capability returned by `SpineShadowMirror.beginBatch()`.
 *
 * Keeps the translated `SpineCommand[]`, overlay state, and contiguous entry bounds inside
 * a module-private `WeakMap` so callers cannot slice, reorder, mutate, or forge commands
 * between frame translation and atomic `mirror.commitBatch(batch)` persistence.
 */
export class SpineShadowBatch {
  constructor(seal: symbol) {
    if (seal !== INTERNAL_BATCH_CONSTRUCT) {
      throw new SpineError(400, "invalid_command", "SpineShadowBatch must be created via SpineShadowMirror.beginBatch().");
    }
  }

  /**
   * Atomically validates and translates one physical journal frame against a cloned child
   * overlay. If any entry or translated command fails validation, this batch remains
   * completely untouched.
   *
   * A staged batch is strictly append-only sequential from `startEntryIndex`; overlapping
   * source slices are handled across sequential `mirrorEntries()` / `beginBatch()` calls.
   */
  appendFrame(entries: readonly BrokerJournalEntry[]): SpineShadowFrameAppendResult {
    const state = shadowBatchStates.get(this);
    if (!state) {
      throw new SpineError(400, "invalid_command", "Invalid SpineShadowBatch handle.");
    }
    if (state.lifecycle !== "open") {
      throw new SpineError(
        400,
        "invalid_command",
        `Cannot append frames to a SpineShadowBatch in "${state.lifecycle}" state.`,
      );
    }
    return state.mirror.appendFrameToBatch(state, entries);
  }

  summary(): SpineShadowBatchSummary {
    const state = shadowBatchStates.get(this);
    if (!state) {
      throw new SpineError(400, "invalid_command", "Invalid SpineShadowBatch handle.");
    }
    return Object.freeze({
      idemPrefix: state.idemPrefix,
      startEntryIndex: state.startEntryIndex,
      nextEntryIndex: state.nextEntryIndex,
      entryCount: state.nextEntryIndex - state.startEntryIndex,
      mirroredEntries: state.mirroredEntries,
      ignoredEntries: state.ignoredEntries,
      commandCount: state.commands.length,
      committed: state.lifecycle === "committed",
    });
  }
}

/**
 * Opt-in Wave 1 shadow mirror. Implements `BrokerCommittedEntryPublisher` so the
 * legacy commit path can mirror every committed journal batch into Spine without
 * ever blocking or failing live writes.
 */
export class SpineShadowMirror implements BrokerCommittedEntryPublisher {
  private counter = 0;
  private readonly defaultLiveIdemPrefix: string;
  private stats: SpineShadowStats = {
    mirroredBatches: 0,
    mirroredEntries: 0,
    ignoredEntries: 0,
    errorCount: 0,
    lastSeq: 0,
    lastError: null,
  };

  constructor(
    private readonly writer: SpineWriter,
    private readonly reader: SpineReaderPool,
    private readonly options: { idemPrefix?: string } = {},
  ) {
    if (options.idemPrefix !== undefined) {
      this.defaultLiveIdemPrefix = assertCanonicalIdemPrefix(options.idemPrefix, "idemPrefix");
    } else {
      this.defaultLiveIdemPrefix = `live:${randomUUID()}`;
    }
  }

  getStats(): SpineShadowStats {
    return { ...this.stats };
  }

  notifyCommitted(entries: BrokerJournalEntry[]): void {
    try {
      this.mirrorEntries(entries);
    } catch (error) {
      this.stats.errorCount += 1;
      this.stats.lastError = error instanceof Error ? error.message : String(error);
    }
  }

  /**
   * Starts a sealed deterministic shadow batch bound to this mirror, its writer, and
   * a contiguous `startEntryIndex <= committedWatermark`.
   */
  beginBatch(options: { idemPrefix: string; startEntryIndex?: number }): SpineShadowBatch {
    const idemPrefix = assertCanonicalIdemPrefix(options.idemPrefix, "idemPrefix");
    const committedWatermark = this.reader.getShadowWatermark(idemPrefix) ?? 0;
    const startEntryIndex = options.startEntryIndex ?? committedWatermark;
    if (!Number.isSafeInteger(startEntryIndex) || startEntryIndex < 0) {
      throw new SpineError(400, "invalid_command", "startEntryIndex must be a non-negative integer.");
    }
    if (startEntryIndex > committedWatermark) {
      throw new SpineError(
        409,
        "shadow_watermark_gap",
        `Refusing to start shadow batch for "${idemPrefix}" across uncommitted gap (${committedWatermark} -> ${startEntryIndex}).`,
        { idemPrefix, committedEndExclusive: committedWatermark, startEntryIndex },
      );
    }
    const baseSeq = this.reader.head().seq;
    const batch = new SpineShadowBatch(INTERNAL_BATCH_CONSTRUCT);
    shadowBatchStates.set(batch, {
      mirror: this,
      idemPrefix,
      startEntryIndex,
      baseSeq,
      baseWatermark: committedWatermark,
      nextEntryIndex: startEntryIndex,
      commands: [],
      overlay: createSpineShadowBatchOverlay(),
      mirroredEntries: 0,
      ignoredEntries: 0,
      lifecycle: "open",
    });
    return batch;
  }

  /**
   * Seeds an initial watermark for an upgraded pre-watermark checkpoint and atomically
   * reconciles legacy conversation `participantIds` with `member` rows (backfilling
   * missing participants and pruning stale non-participants while preserving existing
   * read cursors for valid participants).
   *
   * No-op if a watermark already exists for `idemPrefix` (never overwrites existing watermarks).
   */
  seedLegacyWatermark(idemPrefix: string, entryIndex: number): void {
    const prefix = assertCanonicalIdemPrefix(idemPrefix, "idemPrefix");
    if (!Number.isSafeInteger(entryIndex) || entryIndex < 0) {
      throw new SpineError(400, "invalid_command", "entryIndex must be a non-negative integer.");
    }
    if (entryIndex === 0 || this.reader.getShadowWatermark(prefix) !== null) {
      return;
    }
    const baseSeq = this.reader.head().seq;
    const reconcileCommands: SpineCommand[] = [];
    let subIndex = 0;
    const pageLimit = 500;
    let afterConvId = "";
    while (true) {
      const convPage = this.reader.listConversationParticipantsPage(afterConvId, pageLimit);
      for (const conv of convPage) {
        const expectedParticipants = new Set<string>(conv.participantIds);
        const currentMembers = new Set<string>();
        let afterActorId = "";
        while (true) {
          const memberActorIds = this.reader.listMemberActorIdsPage(conv.id, afterActorId, pageLimit);
          for (const actorId of memberActorIds) {
            if (actorId.length > 0) {
              currentMembers.add(actorId);
            }
          }
          if (memberActorIds.length < pageLimit) break;
          afterActorId = memberActorIds[memberActorIds.length - 1];
        }

        const memberUpdatedAt = conv.updatedAt ?? conv.createdAt ?? 0;
        const toAdd = [...expectedParticipants].filter((actorId) => !currentMembers.has(actorId)).sort();
        const toDelete = [...currentMembers].filter((actorId) => !expectedParticipants.has(actorId)).sort();

        for (const actorId of toAdd) {
          const memberRecord: SpineMemberRecord = {
            conversationId: conv.id,
            actorId,
            role: "member",
            readSeq: 0,
            lastReadMessageId: null,
            lastReadAt: 0,
            updatedAt: memberUpdatedAt,
          };
          reconcileCommands.push({
            op: "member.put",
            idem: makeDeterministicShadowIdem(prefix, 0, subIndex++, "legacy.member.sync", `${conv.id}:add:${actorId}`),
            record: memberRecord,
          });
        }
        for (const actorId of toDelete) {
          reconcileCommands.push({
            op: "member.del",
            idem: makeDeterministicShadowIdem(prefix, 0, subIndex++, "legacy.member.sync", `${conv.id}:del:${actorId}`),
            conversationId: conv.id,
            actorId,
          });
        }
      }
      if (convPage.length < pageLimit) break;
      afterConvId = convPage[convPage.length - 1].id;
    }

    const watermark: Readonly<SpineShadowWatermark> = Object.freeze({
      idemPrefix: prefix,
      startEntryIndex: 0,
      committedEndExclusive: entryIndex,
    });
    const seal = createShadowCommitSeal({
      writer: this.writer,
      commands: reconcileCommands,
      watermark,
      expectedBaseSeq: baseSeq,
      expectedBaseWatermark: 0,
      seedOnlyWhenAbsent: true,
    });
    const results = this.writer.commitBatch(reconcileCommands, {
      shadowWatermark: watermark,
      shadowWatermarkSeal: seal,
    });
    for (const res of results) {
      if (res.seq > this.stats.lastSeq) {
        this.stats.lastSeq = res.seq;
      }
    }
  }

  /**
   * Atomically commits all translated commands and advances the durable per-`idemPrefix`
   * shadow watermark for a sealed `SpineShadowBatch` owned by this mirror.
   */
  commitBatch(
    batch: SpineShadowBatch,
    options?: {
      journalSyncJson?: string;
      beforeCommitInTx?: () => void;
    },
  ): SpineShadowBatchSummary {
    const state = shadowBatchStates.get(batch);
    if (!state || state.mirror !== this) {
      throw new SpineError(400, "invalid_command", "Invalid or foreign SpineShadowBatch handle.");
    }
    if (state.lifecycle !== "open") {
      throw new SpineError(
        400,
        "invalid_command",
        `Cannot commit a SpineShadowBatch in "${state.lifecycle}" state.`,
      );
    }

    const hasEntries = state.nextEntryIndex > state.startEntryIndex;
    const writeWatermark = hasEntries || state.commands.length > 0;
    const watermark: Readonly<SpineShadowWatermark> = Object.freeze({
      idemPrefix: state.idemPrefix,
      startEntryIndex: state.startEntryIndex,
      committedEndExclusive: state.nextEntryIndex,
    });

    state.lifecycle = "committing";
    try {
      const committedWatermark = this.reader.getShadowWatermark(state.idemPrefix) ?? 0;
      const needsWatermarkWrite = writeWatermark && state.nextEntryIndex > committedWatermark;
      const watermarkChanged = committedWatermark !== state.baseWatermark;
      const headChanged = this.reader.head().seq !== state.baseSeq;
      if (
        state.commands.length > 0
        || needsWatermarkWrite
        || watermarkChanged
        || headChanged
        || options?.journalSyncJson !== undefined
        || options?.beforeCommitInTx
      ) {
        const seal = createShadowCommitSeal({
          writer: this.writer,
          commands: state.commands,
          watermark,
          expectedBaseSeq: state.baseSeq,
          expectedBaseWatermark: state.baseWatermark,
          writeWatermark,
        });
        const results = this.writer.commitBatch(state.commands, {
          journalSyncJson: options?.journalSyncJson,
          beforeCommitInTx: options?.beforeCommitInTx,
          shadowWatermark: watermark,
          shadowWatermarkSeal: seal,
        });
        for (const res of results) {
          if (res.seq > this.stats.lastSeq) {
            this.stats.lastSeq = res.seq;
          }
        }
      }
      state.lifecycle = "committed";
    } catch (error) {
      state.lifecycle = "open";
      throw error;
    }

    this.stats.mirroredBatches += 1;
    this.stats.mirroredEntries += state.mirroredEntries;
    this.stats.ignoredEntries += state.ignoredEntries;
    return batch.summary();
  }

  /** @internal Called exclusively by `SpineShadowBatch.appendFrame()`. */
  appendFrameToBatch(
    state: InternalShadowBatchState,
    entries: readonly BrokerJournalEntry[],
  ): SpineShadowFrameAppendResult {
    for (let idx = 0; idx < entries.length; idx += 1) {
      validateBrokerJournalEntry(entries[idx]);
    }

    const child = cloneSpineShadowBatchOverlay(state.overlay);
    const accessors = this.buildOverlayAccessors(child);
    const committedWatermark = this.reader.getShadowWatermark(state.idemPrefix) ?? 0;
    const lastCommittedIdx = this.findLastCommittedEntryIndex(entries, state.idemPrefix, state.nextEntryIndex);
    const frameCommands: SpineCommand[] = [];
    let mirroredEntries = 0;
    let ignoredEntries = 0;

    for (let idx = 0; idx < entries.length; idx += 1) {
      const entry = structuredClone(entries[idx]);
      const entryNum = state.nextEntryIndex + idx;
      const entryKey = makeSourceEntryKey(state.idemPrefix, entryNum);
      if (entryNum < committedWatermark || idx <= lastCommittedIdx || child.seenSourceEntries.has(entryKey)) {
        child.seenSourceEntries.add(entryKey);
        continue;
      }
      let subIndex = 0;
      const makeIdem = (kind: string, id: string): string => {
        const key = makeDeterministicShadowIdem(state.idemPrefix, entryNum, subIndex, kind, id);
        subIndex += 1;
        return key;
      };
      const mapped = this.translateEntry(entry, makeIdem, accessors);
      child.seenSourceEntries.add(entryKey);
      if (mapped.length === 0) {
        ignoredEntries += 1;
        continue;
      }
      for (const cmd of mapped) {
        validateSpineCommand(cmd);
      }
      frameCommands.push(...mapped);
      mirroredEntries += 1;
    }

    state.overlay = child;
    if (frameCommands.length > 0) {
      state.commands.push(...frameCommands);
    }
    state.nextEntryIndex += entries.length;
    state.mirroredEntries += mirroredEntries;
    state.ignoredEntries += ignoredEntries;

    return Object.freeze({
      mirroredEntries,
      ignoredEntries,
      commandCount: frameCommands.length,
      nextEntryIndex: state.nextEntryIndex,
    });
  }

  private buildOverlayAccessors(overlay: SpineShadowBatchOverlay) {
    const readActor = (id: string): SpineRecordObject | null => {
      if (overlay.actors.has(id)) return overlay.actors.get(id) ?? null;
      return this.reader.get("actor", id).record;
    };

    const readDelivery = (id: string): SpineDeliveryRecord | null => {
      if (overlay.deliveries.has(id)) return overlay.deliveries.get(id) ?? null;
      return this.reader.get("delivery", id).record as SpineDeliveryRecord | null;
    };

    const listEndpointIdsForActor = (actorId: string): string[] => {
      const ids = new Set<string>();
      let cursor: string | null = null;
      do {
        const page = this.reader.list("endpoint", { actorId }, { before: cursor, limit: 500 });
        for (const ep of page.items) {
          const epId = ep.id as string;
          if (overlay.endpointOwnerById.has(epId)) {
            if (overlay.endpointOwnerById.get(epId) === actorId) {
              ids.add(epId);
            }
          } else {
            ids.add(epId);
          }
        }
        cursor = page.nextCursor;
      } while (cursor);
      for (const [epId, owner] of overlay.endpointOwnerById.entries()) {
        if (owner === actorId) {
          ids.add(epId);
        }
      }
      return [...ids];
    };

    const readMember = (conversationId: string, actorId: string): SpineMemberRecord | null => {
      const convOverlay = overlay.membersByConversation.get(conversationId);
      if (convOverlay?.has(actorId)) {
        return convOverlay.get(actorId) ?? null;
      }
      return this.reader.get("member", memberCompositeId(conversationId, actorId)).record as SpineMemberRecord | null;
    };

    const setMember = (conversationId: string, actorId: string, record: SpineMemberRecord | null): void => {
      let convOverlay = overlay.membersByConversation.get(conversationId);
      if (!convOverlay) {
        convOverlay = new Map();
        overlay.membersByConversation.set(conversationId, convOverlay);
      }
      convOverlay.set(actorId, record);
    };

    const listMemberActorIdsForConversation = (conversationId: string): Set<string> => {
      const convOverlay = overlay.membersByConversation.get(conversationId);
      const actorIds = new Set<string>();
      const pageLimit = 500;
      let afterActorId = "";
      while (true) {
        const page = this.reader.listMemberActorIdsPage(conversationId, afterActorId, pageLimit);
        for (const actorId of page) {
          if (convOverlay?.has(actorId)) {
            if (convOverlay.get(actorId) !== null) {
              actorIds.add(actorId);
            }
          } else {
            actorIds.add(actorId);
          }
        }
        if (page.length < pageLimit) break;
        afterActorId = page[page.length - 1];
      }
      if (convOverlay) {
        for (const [actorId, rec] of convOverlay) {
          if (rec !== null) {
            actorIds.add(actorId);
          }
        }
      }
      return actorIds;
    };

    return {
      readActor,
      setActor: (id: string, rec: SpineRecordObject | null) => overlay.actors.set(id, rec),
      readDelivery,
      setDelivery: (id: string, rec: SpineDeliveryRecord | null) => overlay.deliveries.set(id, rec),
      trackEndpointUpsert: (actorId: string, epId: string) => {
        overlay.endpointOwnerById.set(epId, actorId);
      },
      trackEndpointDelete: (epId: string) => {
        overlay.endpointOwnerById.set(epId, null);
      },
      listEndpointIdsForActor,
      readMember,
      setMember,
      listMemberActorIdsForConversation,
      readConversation: (conversationId: string): SpineConversationRecord | null => {
        if (overlay.conversationsById.has(conversationId)) {
          return overlay.conversationsById.get(conversationId) ?? null;
        }
        return this.reader.get("conversation", conversationId).record as SpineConversationRecord | null;
      },
      setConversation: (conversationId: string, record: SpineConversationRecord): void => {
        overlay.conversationsById.set(conversationId, record);
      },
    };
  }

  mirrorEntries(entries: readonly BrokerJournalEntry[], options?: SpineMirrorBatchOptions): number {
    if (options?.startEntryIndex !== undefined) {
      const prefix = assertCanonicalIdemPrefix(options.idemPrefix ?? this.options.idemPrefix ?? "shadow", "idemPrefix");
      const batch = this.beginBatch({ idemPrefix: prefix, startEntryIndex: options.startEntryIndex });
      if (entries.length === 0) {
        if (options.journalSyncJson !== undefined || options.beforeCommitInTx) {
          this.commitBatch(batch, {
            journalSyncJson: options.journalSyncJson,
            beforeCommitInTx: options.beforeCommitInTx,
          });
        }
        return 0;
      }
      const appended = batch.appendFrame(entries);
      this.commitBatch(batch, {
        journalSyncJson: options.journalSyncJson,
        beforeCommitInTx: options.beforeCommitInTx,
      });
      return appended.mirroredEntries;
    }

    const prefix = assertCanonicalIdemPrefix(options?.idemPrefix ?? this.defaultLiveIdemPrefix, "idemPrefix");

    if (entries.length === 0) {
      if (options?.journalSyncJson !== undefined || options?.beforeCommitInTx) {
        this.writer.commitBatch([], {
          journalSyncJson: options.journalSyncJson,
          beforeCommitInTx: options.beforeCommitInTx,
        });
      }
      return 0;
    }

    const overlay = createSpineShadowBatchOverlay();
    const accessors = this.buildOverlayAccessors(overlay);
    const commands: SpineCommand[] = [];
    let mirrored = 0;

    for (let idx = 0; idx < entries.length; idx += 1) {
      validateBrokerJournalEntry(entries[idx]);
    }

    for (let idx = 0; idx < entries.length; idx += 1) {
      const entry = entries[idx];
      const makeIdem = (kind: string, id: string): string => this.nextIdem(prefix, kind, id);
      const mapped = this.translateEntry(entry, makeIdem, accessors);
      if (mapped.length === 0) {
        this.stats.ignoredEntries += 1;
        continue;
      }
      commands.push(...mapped);
      mirrored += 1;
    }

    if (commands.length > 0) {
      const results = this.writer.commitBatch(commands, {
        journalSyncJson: options?.journalSyncJson,
        beforeCommitInTx: options?.beforeCommitInTx,
      });
      for (const res of results) {
        if (res.seq > this.stats.lastSeq) {
          this.stats.lastSeq = res.seq;
        }
      }
    } else if (options?.journalSyncJson !== undefined || options?.beforeCommitInTx) {
      this.writer.commitBatch([], {
        journalSyncJson: options.journalSyncJson,
        beforeCommitInTx: options.beforeCommitInTx,
      });
    }

    this.stats.mirroredBatches += 1;
    this.stats.mirroredEntries += mirrored;
    return mirrored;
  }

  private nextIdem(prefix: string, kind: string, id: string): string {
    this.counter += 1;
    return JSON.stringify(["live", prefix, this.counter, kind, id]);
  }

  private entryHasCommittedReceipt(
    entry: BrokerJournalEntry,
    hasPrimaryReceipt: (op: SpineCommand["op"], kind: string, id: string) => boolean,
  ): boolean {
    switch (entry.kind) {
      case "node.upsert":
        return hasPrimaryReceipt("node.put", entry.kind, entry.node.id);
      case "actor.upsert":
        return hasPrimaryReceipt("actor.put", entry.kind, entry.actor.id);
      case "agent.upsert":
        return hasPrimaryReceipt("actor.put", entry.kind, entry.agent.id);
      case "agent.delete":
        return (
          hasPrimaryReceipt("actor.put", entry.kind, `${entry.agentId}:strip`)
          || hasPrimaryReceipt("actor.del", entry.kind, entry.agentId)
        );
      case "actor.delete":
        return (
          hasPrimaryReceipt("actor.put", entry.kind, `${entry.actorId}:strip`)
          || hasPrimaryReceipt("actor.del", entry.kind, entry.actorId)
        );
      case "agent.endpoint.upsert":
        return hasPrimaryReceipt("endpoint.put", entry.kind, entry.endpoint.id);
      case "agent.endpoint.delete":
        return hasPrimaryReceipt("endpoint.del", entry.kind, entry.endpointId);
      case "conversation.upsert":
        return hasPrimaryReceipt("conversation.put", entry.kind, entry.conversation.id);
      case "conversation.read_cursor.upsert":
        return hasPrimaryReceipt(
          "member.put",
          entry.kind,
          memberCompositeId(entry.cursor.conversationId, entry.cursor.actorId),
        );
      case "message.record":
        return hasPrimaryReceipt("message.post", entry.kind, entry.message.id);
      case "invocation.record":
        return hasPrimaryReceipt("invocation.create", entry.kind, entry.invocation.id);
      case "flight.record":
        return hasPrimaryReceipt("flight.put", entry.kind, entry.flight.id);
      case "deliveries.record":
        return entry.deliveries.length > 0
          && hasPrimaryReceipt("delivery.put", entry.kind, entry.deliveries[0].id);
      case "delivery.status.update":
        return hasPrimaryReceipt("delivery.put", entry.kind, entry.deliveryId);
      default:
        return false;
    }
  }

  /**
   * Scans a deterministic replay slice backward to find the highest entry index that
   * already has a committed receipt in `request_receipt`. Treating `0..lastCommittedIdx`
   * as already committed ensures committed entries AND zero-command predecessors (such as
   * an earlier no-op `agent.delete` before a committed `agent.upsert`) never re-run against
   * newer committed DB state.
   */
  private findLastCommittedEntryIndex(
    entries: readonly BrokerJournalEntry[],
    idemPrefix: string,
    startEntryIndex: number,
  ): number {
    for (let idx = entries.length - 1; idx >= 0; idx -= 1) {
      const entryNum = startEntryIndex + idx;
      const hasPrimaryReceipt = (op: SpineCommand["op"], kind: string, id: string): boolean => (
        this.reader.hasReceipt(op, makeDeterministicShadowIdem(idemPrefix, entryNum, 0, kind, id))
      );
      if (this.entryHasCommittedReceipt(entries[idx], hasPrimaryReceipt)) {
        return idx;
      }
    }
    return -1;
  }

  private translateEntry(
    entry: BrokerJournalEntry,
    makeIdem: (kind: string, id: string) => string,
    overlay: {
      readActor: (id: string) => SpineRecordObject | null;
      setActor: (id: string, record: SpineRecordObject | null) => void;
      readDelivery: (id: string) => SpineDeliveryRecord | null;
      setDelivery: (id: string, record: SpineDeliveryRecord | null) => void;
      trackEndpointUpsert: (actorId: string, epId: string) => void;
      trackEndpointDelete: (epId: string) => void;
      listEndpointIdsForActor: (actorId: string) => string[];
      readMember: (conversationId: string, actorId: string) => SpineMemberRecord | null;
      setMember: (conversationId: string, actorId: string, record: SpineMemberRecord | null) => void;
      listMemberActorIdsForConversation: (conversationId: string) => Set<string>;
      readConversation: (conversationId: string) => SpineConversationRecord | null;
      setConversation: (conversationId: string, record: SpineConversationRecord) => void;
    },
  ): SpineCommand[] {
    switch (entry.kind) {
      case "node.upsert": {
        const node = entry.node;
        const record: SpineNodeRecord = { ...node };
        return [{
          op: "node.put",
          idem: makeIdem(entry.kind, node.id),
          record,
        }];
      }

      case "actor.upsert": {
        const existing = overlay.readActor(entry.actor.id);
        const existingAgent = existing?._legacyAgent as AgentDefinition | undefined;
        const record = buildUnifiedActorRecord(entry.actor, existingAgent);
        overlay.setActor(entry.actor.id, record);
        return [{
          op: "actor.put",
          idem: makeIdem(entry.kind, entry.actor.id),
          record,
        }];
      }

      case "agent.upsert": {
        const existing = overlay.readActor(entry.agent.id);
        const existingActor = existing?._legacyActor as RuntimeActorIdentity | undefined;
        const synthesizedActor: RuntimeActorIdentity = existingActor ?? {
          id: entry.agent.id,
          kind: entry.agent.kind,
          ...(entry.agent.createdAt !== undefined ? { createdAt: entry.agent.createdAt } : {}),
          displayName: entry.agent.displayName,
          ...(entry.agent.handle !== undefined ? { handle: entry.agent.handle } : {}),
          ...(entry.agent.labels !== undefined ? { labels: entry.agent.labels } : {}),
          ...(entry.agent.metadata !== undefined ? { metadata: entry.agent.metadata } : {}),
        };
        const record = buildUnifiedActorRecord(synthesizedActor, entry.agent);
        overlay.setActor(entry.agent.id, record);
        return [{
          op: "actor.put",
          idem: makeIdem(entry.kind, entry.agent.id),
          record,
        }];
      }

      case "agent.delete": {
        const cmds: SpineCommand[] = [];
        const existing = overlay.readActor(entry.agentId);
        const existingActor = existing?._legacyActor as RuntimeActorIdentity | undefined;
        if (existingActor) {
          const stripped = buildUnifiedActorRecord(existingActor, undefined);
          overlay.setActor(entry.agentId, stripped);
          cmds.push({
            op: "actor.put",
            idem: makeIdem(entry.kind, `${entry.agentId}:strip`),
            record: stripped,
          });
        } else if (existing) {
          overlay.setActor(entry.agentId, null);
          cmds.push({
            op: "actor.del",
            idem: makeIdem(entry.kind, entry.agentId),
            id: entry.agentId,
          });
        }
        // Mirror legacy cascade delete of endpoints belonging to this agent.
        for (const epId of overlay.listEndpointIdsForActor(entry.agentId)) {
          overlay.trackEndpointDelete(epId);
          cmds.push({
            op: "endpoint.del",
            idem: makeIdem("agent.delete.ep", epId),
            id: epId,
          });
        }
        return cmds;
      }

      case "actor.delete": {
        const existing = overlay.readActor(entry.actorId);
        const existingAgent = existing?._legacyAgent as AgentDefinition | undefined;
        if (existingAgent) {
          const stripped = buildUnifiedActorRecord(undefined, existingAgent);
          overlay.setActor(entry.actorId, stripped);
          return [{
            op: "actor.put",
            idem: makeIdem(entry.kind, `${entry.actorId}:strip`),
            record: stripped,
          }];
        }
        overlay.setActor(entry.actorId, null);
        return [{
          op: "actor.del",
          idem: makeIdem(entry.kind, entry.actorId),
          id: entry.actorId,
        }];
      }

      case "agent.endpoint.upsert": {
        const ep = entry.endpoint;
        const record: SpineEndpointRecord = {
          ...ep,
          actorId: ep.agentId,
          leaseUntil: extractLeaseUntil(ep),
          capabilities: extractEndpointCapabilities(ep),
        };
        overlay.trackEndpointUpsert(ep.agentId, ep.id);
        return [{
          op: "endpoint.put",
          idem: makeIdem(entry.kind, ep.id),
          record,
        }];
      }

      case "agent.endpoint.delete":
        overlay.trackEndpointDelete(entry.endpointId);
        return [{
          op: "endpoint.del",
          idem: makeIdem(entry.kind, entry.endpointId),
          id: entry.endpointId,
        }];

      case "conversation.upsert": {
        const conv = entry.conversation;
        const record: SpineConversationRecord = { ...conv };
        overlay.setConversation(conv.id, record);
        const cmds: SpineCommand[] = [{
          op: "conversation.put",
          idem: makeIdem(entry.kind, conv.id),
          record,
        }];

        const currentMembers = overlay.listMemberActorIdsForConversation(conv.id);
        const nextParticipants = new Set<string>();
        for (const participantId of conv.participantIds ?? []) {
          if (participantId.trim().length > 0) {
            nextParticipants.add(participantId);
          }
        }

        const memberUpdatedAt = record.updatedAt ?? record.createdAt ?? 0;
        const toAdd = [...nextParticipants].filter((actorId) => !currentMembers.has(actorId)).sort();
        const toDelete = [...currentMembers].filter((actorId) => !nextParticipants.has(actorId)).sort();

        for (const actorId of toAdd) {
          const memberRecord: SpineMemberRecord = {
            conversationId: conv.id,
            actorId,
            role: "member",
            readSeq: 0,
            lastReadMessageId: null,
            lastReadAt: 0,
            updatedAt: memberUpdatedAt,
          };
          overlay.setMember(conv.id, actorId, memberRecord);
          cmds.push({
            op: "member.put",
            idem: makeIdem(entry.kind, `${conv.id}:add:${actorId}`),
            record: memberRecord,
          });
        }

        for (const actorId of toDelete) {
          overlay.setMember(conv.id, actorId, null);
          cmds.push({
            op: "member.del",
            idem: makeIdem(entry.kind, `${conv.id}:del:${actorId}`),
            conversationId: conv.id,
            actorId,
          });
        }

        return cmds;
      }

      case "conversation.read_cursor.upsert": {
        const cur = entry.cursor;
        const existing = overlay.readMember(cur.conversationId, cur.actorId);
        const conversation = overlay.readConversation(cur.conversationId);
        const isParticipant = Array.isArray(conversation?.participantIds)
          && conversation.participantIds.includes(cur.actorId);
        // Never allow a late or non-member read cursor to fabricate, resurrect, or
        // extend a removed/unauthorized participant row once the conversation exists.
        // On upgraded pre-member-sync DBs where a conversation row exists without
        // backfilled member rows yet, authoritative participants are still honored.
        if (conversation !== null && !isParticipant) {
          return [];
        }
        const preservedMembership: Record<string, unknown> = {};
        if (existing) {
          for (const [k, v] of Object.entries(existing)) {
            if (
              k !== "conversationId"
              && k !== "actorId"
              && k !== "readerNodeId"
              && k !== "lastReadMessageId"
              && k !== "lastReadSeq"
              && k !== "readSeq"
              && k !== "lastReadAt"
              && k !== "updatedAt"
              && k !== "metadata"
            ) {
              preservedMembership[k] = v;
            }
          }
        }
        const record: SpineMemberRecord = {
          ...(!existing && isParticipant ? { role: "member" } : {}),
          ...preservedMembership,
          ...cur,
          readSeq: cur.lastReadSeq ?? 0,
          lastReadMessageId: cur.lastReadMessageId ?? null,
          lastReadAt: cur.lastReadAt,
          ...(cur.updatedAt !== undefined ? { updatedAt: cur.updatedAt } : {}),
        };
        overlay.setMember(cur.conversationId, cur.actorId, record);
        return [{
          op: "member.put",
          idem: makeIdem(entry.kind, memberCompositeId(cur.conversationId, cur.actorId)),
          record,
        }];
      }

      case "message.record": {
        const msg = entry.message;
        const record: SpineMessageRecord = { ...msg };
        return [{
          op: "message.post",
          idem: makeIdem(entry.kind, msg.id),
          allowExistingId: true,
          record,
          ts: msg.createdAt,
        }];
      }

      case "invocation.record": {
        const inv: InvocationRequest = {
          ...entry.invocation,
          origin: entry.invocation.origin ?? { source: "unknown" },
        };
        const record: SpineInvocationRecord = {
          ...inv,
          targetActorId: inv.targetAgentId,
        };
        return [{
          op: "invocation.create",
          idem: makeIdem(entry.kind, inv.id),
          allowExistingId: true,
          record,
          ts: inv.createdAt,
        }];
      }

      case "flight.record": {
        const projected = projectFlightRecord(entry.flight);
        const nextMoveOwner = typeof projected.metadata?.nextMoveOwner === "string"
          ? projected.metadata.nextMoveOwner
          : null;
        const record: SpineFlightRecord = {
          ...projected,
          targetActorId: projected.targetAgentId,
          ...(nextMoveOwner !== null ? { nextMoveOwner } : {}),
        };
        return [{
          op: "flight.put",
          idem: makeIdem(entry.kind, projected.id),
          ...(entry.preserveCurrent ? { preserveCurrent: true } : {}),
          record,
        }];
      }

      case "deliveries.record": {
        return entry.deliveries.map((del) => {
          const leaseGen = typeof del.metadata?.leaseGeneration === "number"
            ? del.metadata.leaseGeneration
            : 0;
          const nextAttempt = typeof del.metadata?.nextAttemptAt === "number"
            ? del.metadata.nextAttemptAt
            : null;
          const record: SpineDeliveryRecord = {
            ...del,
            leaseGeneration: leaseGen,
            nextAttemptAt: nextAttempt,
          };
          overlay.setDelivery(del.id, record);
          return {
            op: "delivery.put" as const,
            idem: makeIdem(entry.kind, del.id),
            record,
          };
        });
      }

      case "delivery.status.update": {
        const current = overlay.readDelivery(entry.deliveryId);
        if (!current) return [];
        const mergedMeta = mergeMetadata(
          current.metadata as Record<string, unknown> | undefined,
          entry.metadata,
        );
        const leaseGen = typeof mergedMeta?.leaseGeneration === "number"
          ? mergedMeta.leaseGeneration
          : (current.leaseGeneration ?? 0);
        const nextAttempt = typeof mergedMeta?.nextAttemptAt === "number"
          ? mergedMeta.nextAttemptAt
          : (current.nextAttemptAt ?? null);
        const next: SpineDeliveryRecord = {
          ...current,
          status: entry.status,
          leaseOwner: entry.leaseOwner ?? undefined,
          leaseExpiresAt: entry.leaseExpiresAt ?? undefined,
          leaseGeneration: leaseGen,
          nextAttemptAt: nextAttempt,
          ...(mergedMeta !== undefined ? { metadata: mergedMeta } : {}),
        };
        overlay.setDelivery(entry.deliveryId, next);
        return [{
          op: "delivery.put",
          idem: makeIdem(entry.kind, entry.deliveryId),
          record: next,
        }];
      }

      default:
        return [];
    }
  }
}

/**
 * Pure legacy journal state reducer mirroring `FileBackedBrokerJournal.apply()`
 * for deterministic shadow verification and offline real-history replay.
 */
export function applyEntriesToLegacyState(
  state: {
    snapshot: RuntimeRegistrySnapshot;
    deliveries: Map<string, DeliveryIntent>;
    evictedIds?: Record<SpineCollection, Set<string>>;
    purgedMemberCursors?: Set<string>;
  },
  entries: readonly BrokerJournalEntry[],
): void {
  for (const entry of entries) {
    switch (entry.kind) {
      case "node.upsert":
        state.snapshot.nodes[entry.node.id] = entry.node;
        break;
      case "actor.upsert":
        state.snapshot.actors[entry.actor.id] = entry.actor;
        break;
      case "agent.upsert":
        state.snapshot.agents[entry.agent.id] = entry.agent;
        if (!state.snapshot.actors[entry.agent.id]) {
          state.snapshot.actors[entry.agent.id] = {
            id: entry.agent.id,
            kind: entry.agent.kind,
            createdAt: entry.agent.createdAt,
            displayName: entry.agent.displayName,
            handle: entry.agent.handle,
            labels: entry.agent.labels,
            metadata: entry.agent.metadata,
          };
        }
        break;
      case "agent.endpoint.upsert":
        state.snapshot.endpoints[entry.endpoint.id] = entry.endpoint;
        break;
      case "agent.endpoint.delete":
        delete state.snapshot.endpoints[entry.endpointId];
        break;
      case "agent.delete":
        delete state.snapshot.agents[entry.agentId];
        for (const ep of Object.values(state.snapshot.endpoints)) {
          if (ep.agentId === entry.agentId) {
            delete state.snapshot.endpoints[ep.id];
          }
        }
        break;
      case "actor.delete":
        delete state.snapshot.actors[entry.actorId];
        break;
      case "conversation.upsert": {
        // Keep `state.snapshot` 100% identical to `FileBackedBrokerJournal.apply()` (never mutate readCursors).
        state.snapshot.conversations[entry.conversation.id] = entry.conversation;
        if (state.purgedMemberCursors) {
          const nextParticipants = new Set(
            (entry.conversation.participantIds ?? []).filter((id) => id.trim().length > 0),
          );
          for (const cur of Object.values(state.snapshot.readCursors)) {
            if (cur.conversationId === entry.conversation.id && !nextParticipants.has(cur.actorId)) {
              state.purgedMemberCursors.add(memberCompositeId(cur.conversationId, cur.actorId));
            }
          }
        }
        break;
      }
      case "binding.upsert":
        state.snapshot.bindings[entry.binding.id] = entry.binding;
        break;
      case "message.record":
        state.snapshot.messages[entry.message.id] = entry.message;
        break;
      case "conversation.read_cursor.upsert": {
        state.snapshot.readCursors[`${entry.cursor.conversationId}\u0000${entry.cursor.actorId}`] = entry.cursor;
        if (state.purgedMemberCursors) {
          const key = memberCompositeId(entry.cursor.conversationId, entry.cursor.actorId);
          const conv = state.snapshot.conversations[entry.cursor.conversationId];
          if (conv && !(conv.participantIds ?? []).includes(entry.cursor.actorId)) {
            state.purgedMemberCursors.add(key);
          } else {
            state.purgedMemberCursors.delete(key);
          }
        }
        break;
      }
      case "invocation.record":
        state.snapshot.invocations[entry.invocation.id] = {
          ...entry.invocation,
          origin: entry.invocation.origin ?? { source: "unknown" },
        };
        break;
      case "flight.record":
        state.snapshot.flights[entry.flight.id] = projectFlightRecord(entry.flight);
        break;
      case "collaboration.record":
        state.snapshot.collaborationRecords[entry.record.id] = entry.record;
        break;
      case "deliveries.record":
        for (const del of entry.deliveries) {
          state.deliveries.set(del.id, del);
        }
        break;
      case "delivery.status.update": {
        const current = state.deliveries.get(entry.deliveryId);
        if (!current) break;
        state.deliveries.set(entry.deliveryId, {
          ...current,
          status: entry.status,
          leaseOwner: entry.leaseOwner ?? undefined,
          leaseExpiresAt: entry.leaseExpiresAt ?? undefined,
          metadata: mergeMetadata(current.metadata, entry.metadata),
        });
        break;
      }
      default: {
        const legacy = entry as unknown as {
          kind?: string;
          evicted?: {
            messageIds?: string[];
            invocationIds?: string[];
            flightIds?: string[];
            deliveryIds?: string[];
          };
        };
        if (legacy.kind === "history.rotate" && legacy.evicted) {
          for (const id of legacy.evicted.messageIds ?? []) {
            delete state.snapshot.messages[id];
            state.evictedIds?.message.add(id);
          }
          for (const id of legacy.evicted.invocationIds ?? []) {
            delete state.snapshot.invocations[id];
            state.evictedIds?.invocation.add(id);
          }
          for (const id of legacy.evicted.flightIds ?? []) {
            delete state.snapshot.flights[id];
            state.evictedIds?.flight.add(id);
          }
          for (const id of legacy.evicted.deliveryIds ?? []) {
            state.deliveries.delete(id);
            state.evictedIds?.delivery.add(id);
          }
        }
        break;
      }
    }
  }
}

export function createEmptyLegacyReplayState(): {
  snapshot: RuntimeRegistrySnapshot;
  deliveries: Map<string, DeliveryIntent>;
  evictedIds: Record<SpineCollection, Set<string>>;
  purgedMemberCursors: Set<string>;
} {
  return {
    snapshot: createRuntimeRegistrySnapshot(),
    deliveries: new Map(),
    purgedMemberCursors: new Set(),
    evictedIds: {
      node: new Set(),
      actor: new Set(),
      endpoint: new Set(),
      conversation: new Set(),
      member: new Set(),
      message: new Set(),
      invocation: new Set(),
      flight: new Set(),
      delivery: new Set(),
      decision: new Set(),
      grant: new Set(),
      show: new Set(),
      quota_observation: new Set(),
      work: new Set(),
      work_event: new Set(),
    },
  };
}

function drainAllPages(reader: SpineReaderPool, collection: SpineCollection): SpineRecordObject[] {
  const all: SpineRecordObject[] = [];
  let cursor: string | null = null;
  do {
    const page = reader.list(collection, {}, { before: cursor, limit: 500 });
    all.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return all;
}

function stripSpineConversationMeta(record: SpineRecordObject): Record<string, unknown> {
  const { lastSeq: _ls, lastMessageId: _lmi, lastMessageAt: _lma, messageCount: _mc, previewText: _pt, ...rest } = record;
  return rest;
}

function normalizeSpineEndpoint(record: SpineRecordObject): Record<string, unknown> {
  const { actorId: _a, leaseUntil: _l, capabilities: _c, ...rest } = record;
  return rest;
}

function projectExpectedMemberFields(
  conversationId: string,
  actorId: string,
  cursor: ConversationReadCursor | undefined,
): Record<string, unknown> {
  return {
    conversationId,
    actorId,
    readerNodeId: cursor?.readerNodeId ?? null,
    lastReadMessageId: cursor?.lastReadMessageId ?? null,
    lastReadSeq: cursor?.lastReadSeq ?? null,
    readSeq: cursor?.lastReadSeq ?? 0,
    lastReadAt: cursor?.lastReadAt ?? 0,
    ...(cursor ? { updatedAt: cursor.updatedAt ?? null } : {}),
    metadata: cursor?.metadata ?? null,
  };
}

function projectSpineMemberFields(
  row: SpineRecordObject,
  includeUpdatedAt: boolean,
): Record<string, unknown> {
  return {
    conversationId: row.conversationId ?? null,
    actorId: row.actorId ?? null,
    readerNodeId: row.readerNodeId ?? null,
    lastReadMessageId: row.lastReadMessageId ?? null,
    lastReadSeq: row.lastReadSeq ?? null,
    readSeq: row.readSeq ?? 0,
    lastReadAt: row.lastReadAt ?? 0,
    ...(includeUpdatedAt ? { updatedAt: row.updatedAt ?? null } : {}),
    metadata: row.metadata ?? null,
  };
}

function normalizeSpineMessage(record: SpineRecordObject, reader: SpineReaderPool): Record<string, unknown> {
  const { seq: _s, bodyBytes: _bb, bodyRef, ...rest } = record;
  const ref = bodyRef as SpineBlobRef | undefined;
  if (ref?.refOnly && ref.sha256) {
    const hydrated = reader.readBlob(ref.sha256);
    return { ...rest, body: hydrated };
  }
  return rest;
}

export function normalizeSpineInvocation(record: SpineRecordObject): Record<string, unknown> {
  const { targetActorId: _t, ...rest } = record;
  return rest;
}

export function normalizeSpineFlight(record: SpineRecordObject): Record<string, unknown> {
  const { targetActorId: _t, generation: _g, nextMoveOwner: _n, ...rest } = record;
  return rest;
}

export function normalizeSpineDelivery(record: SpineRecordObject): Record<string, unknown> {
  const { leaseGeneration: _lg, nextAttemptAt: _na, ...rest } = record;
  if (rest.leaseOwner === null) delete rest.leaseOwner;
  if (rest.leaseExpiresAt === null) delete rest.leaseExpiresAt;
  return rest;
}

/** Spine writes store times in milliseconds, so a legacy record in epoch seconds is compared in milliseconds. */
function comparableRecordHash(value: unknown): string {
  return canonicalRecordHash(value && typeof value === "object" ? withWriteTimestampsMs(value) : value);
}

function compareCollection(
  label: string,
  legacyMap: Map<string, unknown>,
  spineMap: Map<string, unknown>,
  divergences: ShadowDivergence[],
  maxSamples: number,
  retainedHistorical?: ReadonlySet<string>,
): ShadowCollectionSummary {
  let matched = 0;
  let diverged = 0;
  let retainedCount = 0;

  for (const [id, legacyVal] of legacyMap) {
    if (!spineMap.has(id)) {
      diverged += 1;
      if (divergences.length < maxSamples) {
        divergences.push({
          collection: label,
          id,
          kind: "missing_in_spine",
          legacyHash: comparableRecordHash(legacyVal),
          legacyRecord: legacyVal,
        });
      }
      continue;
    }
    const spineVal = spineMap.get(id);
    const lHash = comparableRecordHash(legacyVal);
    const sHash = comparableRecordHash(spineVal);
    if (lHash === sHash) {
      matched += 1;
    } else {
      diverged += 1;
      if (divergences.length < maxSamples) {
        divergences.push({
          collection: label,
          id,
          kind: "hash_mismatch",
          legacyHash: lHash,
          spineHash: sHash,
          legacyRecord: legacyVal,
          spineRecord: spineVal,
        });
      }
    }
  }

  for (const [id, spineVal] of spineMap) {
    if (legacyMap.has(id)) continue;
    if (retainedHistorical?.has(id)) {
      retainedCount += 1;
      continue;
    }
    diverged += 1;
    if (divergences.length < maxSamples) {
      divergences.push({
        collection: label,
        id,
        kind: "extra_in_spine",
        spineHash: comparableRecordHash(spineVal),
        spineRecord: spineVal,
      });
    }
  }

  return {
    legacy: legacyMap.size,
    spine: spineMap.size,
    matched,
    diverged,
    ...(retainedCount > 0 ? { retainedHistorical: retainedCount } : {}),
  };
}

/**
 * Canonical deterministic record-level hash comparator across all mirrored collections.
 * Reads Spine strictly through `SpineReaderPool` (never bypassing indexed queries).
 */
export function verifyShadowEquivalence(
  legacyState: LegacyShadowState,
  spineReader: SpineReaderPool,
  options: VerifyShadowOptions = {},
): ShadowVerificationReport {
  const maxSamples = options.maxDivergenceSamples ?? 100;
  const retained = options.retainedHistoricalIds;
  const divergences: ShadowDivergence[] = [];
  const counts: Record<string, ShadowCollectionSummary> = {};

  // 1. Nodes
  const legacyNodes = new Map<string, NodeDefinition>(Object.entries(legacyState.snapshot.nodes));
  const spineNodes = new Map<string, SpineRecordObject>(
    drainAllPages(spineReader, "node").map((r) => [r.id as string, r]),
  );
  counts.nodes = compareCollection("nodes", legacyNodes, spineNodes, divergences, maxSamples, retained?.node);

  // 2. Actors (compare actual reader-visible projected Spine fields, never sidecar copies)
  const actorIds = new Set([
    ...Object.keys(legacyState.snapshot.actors),
    ...Object.keys(legacyState.snapshot.agents),
  ]);
  const legacyActors = new Map<string, unknown>();
  for (const id of actorIds) {
    legacyActors.set(
      id,
      projectExpectedActorFields(legacyState.snapshot.actors[id], legacyState.snapshot.agents[id]),
    );
  }
  const spineActors = new Map<string, unknown>();
  for (const row of drainAllPages(spineReader, "actor")) {
    spineActors.set(row.id as string, projectSpineActorFields(row));
  }
  counts.actors = compareCollection("actors", legacyActors, spineActors, divergences, maxSamples, retained?.actor);

  // 3. Endpoints
  const legacyEndpoints = new Map<string, AgentEndpoint>(Object.entries(legacyState.snapshot.endpoints));
  const spineEndpoints = new Map<string, unknown>(
    drainAllPages(spineReader, "endpoint").map((r) => [r.id as string, normalizeSpineEndpoint(r)]),
  );
  counts.endpoints = compareCollection("endpoints", legacyEndpoints, spineEndpoints, divergences, maxSamples, retained?.endpoint);

  // 4. Conversations
  const legacyConversations = new Map<string, ConversationDefinition>(
    Object.entries(legacyState.snapshot.conversations),
  );
  const spineConversations = new Map<string, unknown>(
    drainAllPages(spineReader, "conversation").map((r) => [r.id as string, stripSpineConversationMeta(r)]),
  );
  counts.conversations = compareCollection(
    "conversations",
    legacyConversations,
    spineConversations,
    divergences,
    maxSamples,
    retained?.conversation,
  );

  // 5. Members (authoritative Spine membership contract over unmodified legacy state):
  //    - Every active `(conv.id, actorId)` in `conversations[id].participantIds`, enriched
  //      with `readCursors[key]` unless that cursor was purged by an earlier participant
  //      removal (`options.purgedMemberCursors`) before a later re-add without a fresh cursor.
  //    - Any standalone `readCursor` whose `conversationId` has no `conversations[id]` entry.
  //    - Pruned `readCursors` for actors no longer in `conversations[id].participantIds` are
  //      intentionally ignored because Spine deletes removed participants via `member.del`.
  const purgedMemberCursors = options.purgedMemberCursors;
  const legacyReadCursors = new Map<string, ConversationReadCursor>();
  for (const cur of Object.values(legacyState.snapshot.readCursors)) {
    legacyReadCursors.set(memberCompositeId(cur.conversationId, cur.actorId), cur);
  }
  const legacyMembers = new Map<string, unknown>();
  const activeLegacyCursorKeys = new Set<string>();
  for (const conv of Object.values(legacyState.snapshot.conversations)) {
    for (const actorId of conv.participantIds ?? []) {
      if (actorId.trim().length === 0) continue;
      const key = memberCompositeId(conv.id, actorId);
      const cur = purgedMemberCursors?.has(key) ? undefined : legacyReadCursors.get(key);
      if (cur) activeLegacyCursorKeys.add(key);
      legacyMembers.set(key, projectExpectedMemberFields(conv.id, actorId, cur));
    }
  }
  for (const [key, cur] of legacyReadCursors) {
    if (!legacyState.snapshot.conversations[cur.conversationId]) {
      activeLegacyCursorKeys.add(key);
      legacyMembers.set(key, projectExpectedMemberFields(cur.conversationId, cur.actorId, cur));
    }
  }
  const spineMembers = new Map<string, unknown>();
  for (const row of drainAllPages(spineReader, "member")) {
    const key = memberCompositeId(row.conversationId as string, row.actorId as string);
    spineMembers.set(key, projectSpineMemberFields(row, activeLegacyCursorKeys.has(key)));
  }
  counts.members = compareCollection("members", legacyMembers, spineMembers, divergences, maxSamples, retained?.member);

  // 6. Messages (hydrates >64 KiB offloaded blobs for full bit-for-bit verification)
  const legacyMessages = new Map<string, MessageRecord>(Object.entries(legacyState.snapshot.messages));
  const spineMessages = new Map<string, unknown>(
    drainAllPages(spineReader, "message").map((r) => [r.id as string, normalizeSpineMessage(r, spineReader)]),
  );
  counts.messages = compareCollection("messages", legacyMessages, spineMessages, divergences, maxSamples, retained?.message);

  // 7. Invocations
  const legacyInvocations = new Map<string, InvocationRequest>(Object.entries(legacyState.snapshot.invocations));
  const spineInvocations = new Map<string, unknown>(
    drainAllPages(spineReader, "invocation").map((r) => [r.id as string, normalizeSpineInvocation(r)]),
  );
  counts.invocations = compareCollection(
    "invocations",
    legacyInvocations,
    spineInvocations,
    divergences,
    maxSamples,
    retained?.invocation,
  );

  // 8. Flights
  const legacyFlights = new Map<string, FlightRecord>(Object.entries(legacyState.snapshot.flights));
  const spineFlights = new Map<string, unknown>(
    drainAllPages(spineReader, "flight").map((r) => [r.id as string, normalizeSpineFlight(r)]),
  );
  counts.flights = compareCollection("flights", legacyFlights, spineFlights, divergences, maxSamples, retained?.flight);

  // 9. Deliveries
  const legacyDeliveries = new Map<string, DeliveryIntent>();
  if (legacyState.deliveries instanceof Map) {
    for (const [id, del] of legacyState.deliveries) legacyDeliveries.set(id, del);
  } else if (legacyState.deliveries) {
    for (const [id, del] of Object.entries(legacyState.deliveries)) legacyDeliveries.set(id, del);
  }
  const spineDeliveries = new Map<string, unknown>(
    drainAllPages(spineReader, "delivery").map((r) => [r.id as string, normalizeSpineDelivery(r)]),
  );
  counts.deliveries = compareCollection(
    "deliveries",
    legacyDeliveries,
    spineDeliveries,
    divergences,
    maxSamples,
    retained?.delivery,
  );

  let totalMatched = 0;
  let totalDiverged = 0;
  for (const summary of Object.values(counts)) {
    totalMatched += summary.matched;
    totalDiverged += summary.diverged;
  }

  return {
    ok: totalDiverged === 0,
    matched: totalMatched,
    divergences,
    counts,
  };
}
