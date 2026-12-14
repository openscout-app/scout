import { createHash } from "node:crypto";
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
import type { BrokerCommittedEntryPublisher } from "../broker-durable-store.js";
import type { BrokerJournalEntry } from "../broker-journal.js";
import {
  createRuntimeRegistrySnapshot,
  type RuntimeActorIdentity,
  type RuntimeRegistrySnapshot,
} from "../registry.js";
import type { SpineReaderPool } from "./reader.js";
import {
  assertCanonicalIdemPrefix,
  memberCompositeId,
  parseDeterministicShadowIdem,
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
  const id = (agent ?? actor)!.id;
  const kind = (actor ?? agent)!.kind;
  const displayName = (actor ?? agent)!.displayName;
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

const frameCommandProvenance = new WeakMap<readonly SpineCommand[], Readonly<SpineShadowWatermark>>();
const commandFrameProvenance = new WeakMap<SpineCommand, Readonly<SpineShadowWatermark>>();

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

export type SpineShadowBatchOverlay = {
  actors: Map<string, SpineRecordObject | null>;
  deliveries: Map<string, SpineDeliveryRecord | null>;
  /** Authoritative latest owner actorId per endpoint id (`null` = deleted tombstone). */
  endpointOwnerById: Map<string, string | null>;
  /** Authoritative latest member record per (conversationId, actorId) (`null` = deleted tombstone). */
  membersByConversation: Map<string, Map<string, SpineMemberRecord | null>>;
  /** Conversation IDs created or upserted in earlier uncommitted frames of this batch. */
  existingConversations: Set<string>;
  /** Deterministic source entry keys (`${idemPrefix}:${entryIndex}`) already translated in this uncommitted batch. */
  seenSourceEntries: Set<string>;
  /** Uncommitted contiguous end-exclusive entry index per `idemPrefix` for multi-frame batches. */
  pendingEndExclusiveByPrefix: Map<string, number>;
};

export function createSpineShadowBatchOverlay(): SpineShadowBatchOverlay {
  return {
    actors: new Map(),
    deliveries: new Map(),
    endpointOwnerById: new Map(),
    membersByConversation: new Map(),
    existingConversations: new Set(),
    seenSourceEntries: new Set(),
    pendingEndExclusiveByPrefix: new Map(),
  };
}

export function cloneSpineShadowBatchOverlay(parent: SpineShadowBatchOverlay): SpineShadowBatchOverlay {
  const membersByConversation = new Map<string, Map<string, SpineMemberRecord | null>>();
  for (const [conversationId, members] of parent.membersByConversation) {
    membersByConversation.set(conversationId, new Map(members));
  }
  return {
    actors: new Map(parent.actors),
    deliveries: new Map(parent.deliveries),
    endpointOwnerById: new Map(parent.endpointOwnerById),
    membersByConversation,
    existingConversations: new Set(parent.existingConversations),
    seenSourceEntries: new Set(parent.seenSourceEntries),
    pendingEndExclusiveByPrefix: new Map(parent.pendingEndExclusiveByPrefix),
  };
}

export type SpineTranslatedFrameResult = {
  commands: SpineCommand[];
  mirroredEntries: number;
  ignoredEntries: number;
  nextOverlay: SpineShadowBatchOverlay;
  readonly shadowWatermark: Readonly<SpineShadowWatermark>;
};

/**
 * Opt-in Wave 1 shadow mirror. Implements `BrokerCommittedEntryPublisher` so the
 * legacy commit path can mirror every committed journal batch into Spine without
 * ever blocking or failing live writes.
 */
export class SpineShadowMirror implements BrokerCommittedEntryPublisher {
  private counter = 0;
  private readonly emittedCommandEntriesByPrefix = new Map<string, Set<number>>();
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
      assertCanonicalIdemPrefix(options.idemPrefix, "idemPrefix");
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
   * Single-pass transactional translation + validation for one physical journal frame.
   *
   * Operates on a cloned child of `options.overlay` (which tracks earlier uncommitted
   * frames in the current batch), runs `validateBrokerJournalEntry()` + `translateEntry()`
   * + `validateSpineCommand()` ONCE per entry, and returns the exact `SpineCommand[]`
   * to commit plus the promoted child overlay. If any entry fails validation, the parent
   * `options.overlay` remains completely untouched.
   */
  translateValidatedFrame(
    entries: readonly BrokerJournalEntry[],
    options: {
      idemPrefix: string;
      startEntryIndex: number;
      overlay: SpineShadowBatchOverlay;
    },
  ): SpineTranslatedFrameResult {
    const idemPrefix = assertCanonicalIdemPrefix(options.idemPrefix, "idemPrefix");
    if (!Number.isSafeInteger(options.startEntryIndex) || options.startEntryIndex < 0) {
      throw new SpineError(400, "invalid_command", "startEntryIndex must be a non-negative integer.");
    }
    const child = cloneSpineShadowBatchOverlay(options.overlay);
    const committedWatermark = this.reader.getShadowWatermark(idemPrefix) ?? 0;
    const pendingEndExclusive = child.pendingEndExclusiveByPrefix.get(idemPrefix) ?? 0;
    const allowedStart = Math.max(committedWatermark, pendingEndExclusive);
    if (options.startEntryIndex > allowedStart) {
      throw new SpineError(
        409,
        "shadow_watermark_gap",
        `Refusing to translate frame for "${idemPrefix}" across uncommitted gap (${allowedStart} -> ${options.startEntryIndex}).`,
        { idemPrefix, committedEndExclusive: allowedStart, startEntryIndex: options.startEntryIndex },
      );
    }

    const accessors = this.buildOverlayAccessors(child);
    const commands: SpineCommand[] = [];
    const newlyEmittedEntryIndices: number[] = [];
    let mirroredEntries = 0;
    let ignoredEntries = 0;
    let lastUncommittedSkippedEntryNum = -1;

    for (let idx = 0; idx < entries.length; idx += 1) {
      validateBrokerJournalEntry(entries[idx]);
    }
    const lastCommittedIdx = this.findLastCommittedEntryIndex(entries, idemPrefix, options.startEntryIndex);

    for (let idx = 0; idx < entries.length; idx += 1) {
      const entry = entries[idx]!;
      const entryNum = options.startEntryIndex + idx;
      const entryKey = makeSourceEntryKey(idemPrefix, entryNum);
      if (entryNum < committedWatermark || idx <= lastCommittedIdx) {
        child.seenSourceEntries.add(entryKey);
        continue;
      }
      if (child.seenSourceEntries.has(entryKey)) {
        lastUncommittedSkippedEntryNum = Math.max(lastUncommittedSkippedEntryNum, entryNum);
        continue;
      }
      let subIndex = 0;
      const makeIdem = (kind: string, id: string): string => {
        const key = makeDeterministicShadowIdem(idemPrefix, entryNum, subIndex, kind, id);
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
      commands.push(...mapped);
      newlyEmittedEntryIndices.push(entryNum);
      mirroredEntries += 1;
    }

    const frameEndExclusive = options.startEntryIndex + entries.length;
    const effectiveStartEntryIndex = lastUncommittedSkippedEntryNum >= 0
      ? Math.max(options.startEntryIndex, lastUncommittedSkippedEntryNum + 1)
      : options.startEntryIndex;
    child.pendingEndExclusiveByPrefix.set(idemPrefix, Math.max(allowedStart, frameEndExclusive));

    const internalWatermark: Readonly<SpineShadowWatermark> = Object.freeze({
      idemPrefix,
      startEntryIndex: effectiveStartEntryIndex,
      committedEndExclusive: frameEndExclusive,
    });
    const returnedWatermark: Readonly<SpineShadowWatermark> = Object.freeze({ ...internalWatermark });
    frameCommandProvenance.set(commands, internalWatermark);
    for (const cmd of commands) {
      commandFrameProvenance.set(cmd, internalWatermark);
    }
    if (newlyEmittedEntryIndices.length > 0) {
      let emitted = this.emittedCommandEntriesByPrefix.get(idemPrefix);
      if (!emitted) {
        emitted = new Set();
        this.emittedCommandEntriesByPrefix.set(idemPrefix, emitted);
      }
      for (const entryNum of newlyEmittedEntryIndices) {
        emitted.add(entryNum);
      }
    }

    return {
      commands,
      mirroredEntries,
      ignoredEntries,
      nextOverlay: child,
      shadowWatermark: returnedWatermark,
    };
  }

  private pruneEmittedCommandEntries(idemPrefix: string, committedEndExclusive: number): void {
    const emitted = this.emittedCommandEntriesByPrefix.get(idemPrefix);
    if (!emitted) return;
    for (const idx of emitted) {
      if (idx < committedEndExclusive) {
        emitted.delete(idx);
      }
    }
    if (emitted.size === 0) {
      this.emittedCommandEntriesByPrefix.delete(idemPrefix);
    }
  }

  /**
   * Commits an already-translated, already-validated batch of `SpineCommand[]`
   * produced by `translateValidatedFrame()`, avoiding any second translation pass.
   */
  commitPretranslatedBatch(
    commands: readonly SpineCommand[],
    statsDelta: {
      mirroredEntries: number;
      ignoredEntries: number;
      shadowWatermark?: Readonly<SpineShadowWatermark>;
    },
    options?: {
      journalSyncJson?: string;
      beforeCommitInTx?: () => void;
      shadowWatermark?: Readonly<SpineShadowWatermark>;
      nonDeterministic?: boolean;
    },
  ): void {
    if (
      statsDelta.shadowWatermark
      && options?.shadowWatermark
      && (
        statsDelta.shadowWatermark.idemPrefix !== options.shadowWatermark.idemPrefix
        || statsDelta.shadowWatermark.startEntryIndex !== options.shadowWatermark.startEntryIndex
        || statsDelta.shadowWatermark.committedEndExclusive !== options.shadowWatermark.committedEndExclusive
      )
    ) {
      throw new SpineError(
        400,
        "invalid_command",
        "Conflicting shadowWatermark supplied in statsDelta and options.",
        { statsWatermark: statsDelta.shadowWatermark, optionsWatermark: options.shadowWatermark },
      );
    }

    const provenance = frameCommandProvenance.get(commands);
    const effectiveWatermark = options?.shadowWatermark ?? statsDelta.shadowWatermark;
    const hasDeterministicProvenance = provenance !== undefined
      || commands.some((cmd) => parseDeterministicShadowIdem(cmd.idem) !== null || commandFrameProvenance.has(cmd));

    if (options?.nonDeterministic === true) {
      if (hasDeterministicProvenance || effectiveWatermark !== undefined) {
        throw new SpineError(
          400,
          "invalid_command",
          "nonDeterministic cannot be set for deterministic pretranslated batches or when shadowWatermark is supplied.",
        );
      }
    } else if (!effectiveWatermark) {
      throw new SpineError(
        400,
        "invalid_command",
        "Pretranslated batch commits require shadowWatermark (or explicit nonDeterministic: true for non-deterministic batches).",
      );
    }

    if (
      provenance !== undefined
      && effectiveWatermark !== undefined
      && (
        effectiveWatermark.idemPrefix !== provenance.idemPrefix
        || effectiveWatermark.startEntryIndex !== provenance.startEntryIndex
        || effectiveWatermark.committedEndExclusive !== provenance.committedEndExclusive
      )
    ) {
      throw new SpineError(
        400,
        "invalid_command",
        "Pretranslated batch watermark does not match translated frame provenance.",
        { expected: provenance, actual: effectiveWatermark },
      );
    }

    if (effectiveWatermark !== undefined) {
      const wmPrefix = assertCanonicalIdemPrefix(effectiveWatermark.idemPrefix, "shadowWatermark.idemPrefix");
      if (!Number.isSafeInteger(effectiveWatermark.startEntryIndex) || effectiveWatermark.startEntryIndex < 0) {
        throw new SpineError(400, "invalid_command", "shadowWatermark.startEntryIndex must be a non-negative integer.");
      }
      if (
        !Number.isSafeInteger(effectiveWatermark.committedEndExclusive)
        || effectiveWatermark.committedEndExclusive < effectiveWatermark.startEntryIndex
      ) {
        throw new SpineError(
          400,
          "invalid_command",
          "shadowWatermark.committedEndExclusive must be an integer >= startEntryIndex.",
        );
      }

      const presentEntryIndices = new Set<number>();
      for (const cmd of commands) {
        const parsed = parseDeterministicShadowIdem(cmd.idem);
        if (parsed) {
          if (
            parsed.idemPrefix !== wmPrefix
            || parsed.entryIndex < effectiveWatermark.startEntryIndex
            || parsed.entryIndex >= effectiveWatermark.committedEndExclusive
          ) {
            throw new SpineError(
              400,
              "invalid_command",
              `Deterministic command (${parsed.idemPrefix}:${parsed.entryIndex}) falls outside shadowWatermark [${effectiveWatermark.startEntryIndex}, ${effectiveWatermark.committedEndExclusive}) for "${wmPrefix}".`,
            );
          }
          presentEntryIndices.add(parsed.entryIndex);
        }
        const cmdProv = commandFrameProvenance.get(cmd);
        if (
          cmdProv
          && (
            cmdProv.idemPrefix !== wmPrefix
            || cmdProv.startEntryIndex < effectiveWatermark.startEntryIndex
            || cmdProv.committedEndExclusive > effectiveWatermark.committedEndExclusive
          )
        ) {
          throw new SpineError(
            400,
            "invalid_command",
            "Pretranslated command provenance falls outside supplied shadowWatermark.",
            { commandProvenance: cmdProv, shadowWatermark: effectiveWatermark },
          );
        }
      }

      const emittedEntries = this.emittedCommandEntriesByPrefix.get(wmPrefix);
      if (emittedEntries && emittedEntries.size > 0) {
        const currentWatermark = this.reader.getShadowWatermark(wmPrefix) ?? 0;
        for (const idx of emittedEntries) {
          if (idx < currentWatermark) {
            emittedEntries.delete(idx);
            continue;
          }
          if (
            idx >= effectiveWatermark.startEntryIndex
            && idx < effectiveWatermark.committedEndExclusive
            && !presentEntryIndices.has(idx)
          ) {
            throw new SpineError(
              400,
              "invalid_command",
              `Pretranslated batch omits translated commands for entry index ${idx} of "${wmPrefix}".`,
              { idemPrefix: wmPrefix, missingEntryIndex: idx, shadowWatermark: effectiveWatermark },
            );
          }
        }
      }
    }

    const commitOptions = effectiveWatermark
      ? {
          journalSyncJson: options?.journalSyncJson,
          beforeCommitInTx: options?.beforeCommitInTx,
          shadowWatermark: effectiveWatermark,
        }
      : {
          journalSyncJson: options?.journalSyncJson,
          beforeCommitInTx: options?.beforeCommitInTx,
        };
    if (commands.length > 0) {
      const results = this.writer.commitBatch(commands, commitOptions);
      for (const res of results) {
        if (res.seq > this.stats.lastSeq) {
          this.stats.lastSeq = res.seq;
        }
      }
    } else if (commitOptions.journalSyncJson !== undefined || commitOptions.beforeCommitInTx || commitOptions.shadowWatermark) {
      this.writer.commitBatch([], commitOptions);
    }

    if (effectiveWatermark !== undefined) {
      this.pruneEmittedCommandEntries(effectiveWatermark.idemPrefix, effectiveWatermark.committedEndExclusive);
    }

    this.stats.mirroredBatches += 1;
    this.stats.mirroredEntries += statsDelta.mirroredEntries;
    this.stats.ignoredEntries += statsDelta.ignoredEntries;
  }

  private buildOverlayAccessors(overlay: SpineShadowBatchOverlay) {
    const readActor = (id: string): SpineRecordObject | null => {
      if (overlay.actors.has(id)) return overlay.actors.get(id)!;
      return this.reader.get("actor", id).record;
    };

    const readDelivery = (id: string): SpineDeliveryRecord | null => {
      if (overlay.deliveries.has(id)) return overlay.deliveries.get(id)!;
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
        return convOverlay.get(actorId)!;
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
      let cursor: string | null = null;
      do {
        const page = this.reader.list("member", { conversationId }, { before: cursor, limit: 500 });
        for (const member of page.items) {
          const actorId = member.actorId as string;
          if (convOverlay?.has(actorId)) {
            if (convOverlay.get(actorId) !== null) {
              actorIds.add(actorId);
            }
          } else {
            actorIds.add(actorId);
          }
        }
        cursor = page.nextCursor;
      } while (cursor);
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
      hasConversation: (conversationId: string): boolean => (
        overlay.existingConversations.has(conversationId)
        || this.reader.get("conversation", conversationId).record !== null
      ),
      markConversationExists: (conversationId: string): void => {
        overlay.existingConversations.add(conversationId);
      },
    };
  }

  mirrorEntries(entries: readonly BrokerJournalEntry[], options?: SpineMirrorBatchOptions): number {
    const prefix = assertCanonicalIdemPrefix(options?.idemPrefix ?? this.options.idemPrefix ?? "shadow", "idemPrefix");
    const deterministicBase = options?.startEntryIndex;
    if (deterministicBase !== undefined && (!Number.isSafeInteger(deterministicBase) || deterministicBase < 0)) {
      throw new SpineError(400, "invalid_command", "startEntryIndex must be a non-negative integer.");
    }
    const committedWatermark = deterministicBase !== undefined
      ? (this.reader.getShadowWatermark(prefix) ?? 0)
      : 0;
    if (deterministicBase !== undefined && deterministicBase > committedWatermark) {
      throw new SpineError(
        409,
        "shadow_watermark_gap",
        `Refusing to advance shadow watermark for "${prefix}" across uncommitted gap (${committedWatermark} -> ${deterministicBase}).`,
        { idemPrefix: prefix, committedEndExclusive: committedWatermark, startEntryIndex: deterministicBase },
      );
    }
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
    const lastCommittedIdx = deterministicBase !== undefined
      ? this.findLastCommittedEntryIndex(entries, prefix, deterministicBase)
      : -1;

    for (let idx = 0; idx < entries.length; idx += 1) {
      const entry = entries[idx]!;
      const entryNum = deterministicBase !== undefined ? deterministicBase + idx : null;
      const entryKey = entryNum !== null ? makeSourceEntryKey(prefix, entryNum) : null;
      if (
        (entryNum !== null && entryNum < committedWatermark)
        || idx <= lastCommittedIdx
        || (entryKey !== null && overlay.seenSourceEntries.has(entryKey))
      ) {
        if (entryKey !== null) overlay.seenSourceEntries.add(entryKey);
        continue;
      }
      let subIndex = 0;
      const makeIdem = (kind: string, id: string): string => {
        if (entryNum !== null) {
          const key = makeDeterministicShadowIdem(prefix, entryNum, subIndex, kind, id);
          subIndex += 1;
          return key;
        }
        return this.nextIdem(prefix, kind, id);
      };
      const mapped = this.translateEntry(entry, makeIdem, accessors);
      if (entryKey !== null) overlay.seenSourceEntries.add(entryKey);
      if (mapped.length === 0) {
        this.stats.ignoredEntries += 1;
        continue;
      }
      commands.push(...mapped);
      mirrored += 1;
    }

    const nextEndExclusive = deterministicBase !== undefined ? deterministicBase + entries.length : null;
    const shadowWatermark: SpineShadowWatermark | undefined = deterministicBase !== undefined
      && nextEndExclusive !== null
      && nextEndExclusive > committedWatermark
      ? { idemPrefix: prefix, startEntryIndex: deterministicBase, committedEndExclusive: nextEndExclusive }
      : undefined;

    if (commands.length > 0) {
      const results = this.writer.commitBatch(commands, {
        journalSyncJson: options?.journalSyncJson,
        beforeCommitInTx: options?.beforeCommitInTx,
        shadowWatermark,
      });
      for (const res of results) {
        if (res.seq > this.stats.lastSeq) {
          this.stats.lastSeq = res.seq;
        }
      }
    } else if (options?.journalSyncJson !== undefined || options?.beforeCommitInTx || shadowWatermark) {
      this.writer.commitBatch([], {
        journalSyncJson: options?.journalSyncJson,
        beforeCommitInTx: options?.beforeCommitInTx,
        shadowWatermark,
      });
    }

    if (shadowWatermark !== undefined) {
      this.pruneEmittedCommandEntries(shadowWatermark.idemPrefix, shadowWatermark.committedEndExclusive);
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
          && hasPrimaryReceipt("delivery.put", entry.kind, entry.deliveries[0]!.id);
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
      if (this.entryHasCommittedReceipt(entries[idx]!, hasPrimaryReceipt)) {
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
      hasConversation: (conversationId: string) => boolean;
      markConversationExists: (conversationId: string) => void;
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
        overlay.markConversationExists(conv.id);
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
        // Never allow a late or non-member read cursor to fabricate or resurrect a
        // removed/unauthorized participant row once the conversation exists.
        if (!existing && overlay.hasConversation(cur.conversationId)) {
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
      case "history.rotate": {
        if (entry.evicted) {
          for (const id of entry.evicted.messageIds) {
            delete state.snapshot.messages[id];
            state.evictedIds?.message.add(id);
          }
          for (const id of entry.evicted.invocationIds) {
            delete state.snapshot.invocations[id];
            state.evictedIds?.invocation.add(id);
          }
          for (const id of entry.evicted.flightIds) {
            delete state.snapshot.flights[id];
            state.evictedIds?.flight.add(id);
          }
          for (const id of entry.evicted.deliveryIds) {
            state.deliveries.delete(id);
            state.evictedIds?.delivery.add(id);
          }
        }
        break;
      }
      default:
        break;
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
  if (bodyRef && typeof bodyRef === "object" && (bodyRef as SpineBlobRef).refOnly && (bodyRef as SpineBlobRef).sha256) {
    const hydrated = reader.readBlob((bodyRef as SpineBlobRef).sha256!);
    return { ...rest, body: hydrated };
  }
  return rest;
}

function normalizeSpineInvocation(record: SpineRecordObject): Record<string, unknown> {
  const { targetActorId: _t, ...rest } = record;
  return rest;
}

function normalizeSpineFlight(record: SpineRecordObject): Record<string, unknown> {
  const { targetActorId: _t, generation: _g, nextMoveOwner: _n, ...rest } = record;
  return rest;
}

function normalizeSpineDelivery(record: SpineRecordObject): Record<string, unknown> {
  const { leaseGeneration: _lg, nextAttemptAt: _na, ...rest } = record;
  if (rest.leaseOwner === null) delete rest.leaseOwner;
  if (rest.leaseExpiresAt === null) delete rest.leaseExpiresAt;
  return rest;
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
          legacyHash: canonicalRecordHash(legacyVal),
          legacyRecord: legacyVal,
        });
      }
      continue;
    }
    const spineVal = spineMap.get(id);
    const lHash = canonicalRecordHash(legacyVal);
    const sHash = canonicalRecordHash(spineVal);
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
        spineHash: canonicalRecordHash(spineVal),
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
