export const SPINE_SCHEMA_VERSION = 2;
export const SPINE_INLINE_BODY_LIMIT_BYTES = 64 * 1024;
// Aim for compact batches for ordinary reads. A single record can exceed
// either size, so even the largest accepted record stays readable.
export const SPINE_DEFAULT_PAGE_BYTES = 128 * 1024;
export const SPINE_MAX_PAGE_BYTES = 256 * 1024;
export const SPINE_DEFAULT_LIMIT = 100;
export const SPINE_MAX_LIMIT = 500;
export const SPINE_DEFAULT_PREVIEW_CHARS = 240;

export const SPINE_V1_COLLECTIONS = [
  "node",
  "actor",
  "endpoint",
  "conversation",
  "member",
  "message",
  "invocation",
  "flight",
  "delivery",
  "decision",
  "grant",
  "show",
  "quota_observation",
] as const;

export const SPINE_COLLECTIONS = [...SPINE_V1_COLLECTIONS, "work", "work_event"] as const;

export type SpineCollection = (typeof SPINE_COLLECTIONS)[number];

// Canonical singular Spine collection names plus `nodes` for node list queries.
// Bare `GET /v1/node` is reserved for the legacy public signed node card, and
// legacy plural broker routes (`/v1/messages`, `/v1/flights`, `/v1/endpoints`,
// `/v1/conversations`, `/v1/deliveries`, `/v1/decisions`, `/v1/invocations`)
// stay non-colliding with zero header shims.
const COLLECTION_ALIASES: Record<string, SpineCollection> = {
  work: "work",
  work_event: "work_event",
  node: "node",
  nodes: "node",
  actor: "actor",
  endpoint: "endpoint",
  conversation: "conversation",
  member: "member",
  message: "message",
  invocation: "invocation",
  flight: "flight",
  delivery: "delivery",
  decision: "decision",
  grant: "grant",
  show: "show",
  quota_observation: "quota_observation",
};

export function resolveSpineCollection(raw: string): SpineCollection | null {
  return Object.hasOwn(COLLECTION_ALIASES, raw) ? COLLECTION_ALIASES[raw]! : null;
}

export type SpineLogOp = "put" | "del";

export type SpineSynchronousMode = "NORMAL" | "FULL";

export type SpineOpenOptions = {
  dbPath: string;
  blobsDir?: string;
  nodeId?: string;
  synchronous?: SpineSynchronousMode;
  readerPoolSize?: number;
  inlineBodyLimitBytes?: number;
};

export type SpineHead = {
  nodeId: string;
  storeId: string;
  storeEpoch: number;
  seq: number;
  minSeq: number;
  schemaVersion: number;
};

export type SpineBlobRef = {
  refOnly: true;
  bytes: number;
  sha256?: string;
};

export type SpineRecordObject = Record<string, unknown>;

export type SpineChangeEntry = {
  seq: number;
  ts: number;
  coll: SpineCollection;
  id: string;
  rev: number;
  op: SpineLogOp;
  record?: SpineRecordObject | SpineBlobRef;
};

export type SpineNodeRecord = {
  id: string;
  meshId: string;
  name: string;
  hostName?: string;
  advertiseScope: string;
  brokerUrl?: string;
  webUrl?: string;
  publicKey?: string;
  trustTier?: string;
  updatedAt?: number;
  [key: string]: unknown;
};

export type SpineActorRecord = {
  id: string;
  kind: string;
  displayName: string;
  handle?: string;
  agentClass?: string;
  authorityNodeId?: string;
  ownerId?: string;
  homeNodeId?: string;
  createdAt?: number;
  updatedAt?: number;
  [key: string]: unknown;
};

export type SpineEndpointRecord = {
  id: string;
  actorId: string;
  nodeId: string;
  transport: string;
  state: string;
  leaseUntil?: number | null;
  capabilities?: string[];
  updatedAt?: number;
  [key: string]: unknown;
};

export type SpineConversationRecord = {
  id: string;
  kind: string;
  title: string;
  visibility: string;
  shareMode: string;
  authorityNodeId: string;
  participantIds?: string[];
  lastSeq?: number;
  lastMessageId?: string | null;
  lastMessageAt?: number;
  messageCount?: number;
  previewText?: string | null;
  createdAt?: number;
  updatedAt?: number;
  [key: string]: unknown;
};

export type SpineMemberRecord = {
  conversationId: string;
  actorId: string;
  readSeq: number;
  lastReadMessageId?: string | null;
  lastReadAt: number;
  updatedAt?: number;
  [key: string]: unknown;
};

export type SpineMessageRecord = {
  id: string;
  conversationId: string;
  seq?: number;
  actorId: string;
  originNodeId: string;
  class: string;
  body: string | null;
  bodyRef?: SpineBlobRef;
  bodyBytes?: number;
  replyToMessageId?: string;
  visibility: string;
  policy: string;
  createdAt: number;
  [key: string]: unknown;
};

export type SpineInvocationRecord = {
  id: string;
  requesterId: string;
  requesterNodeId: string;
  targetActorId: string;
  targetNodeId?: string;
  parentId?: string;
  conversationId?: string;
  messageId?: string;
  action: string;
  task: string;
  createdAt: number;
  [key: string]: unknown;
};

export type SpineFlightRecord = {
  id: string;
  invocationId: string;
  generation?: number;
  requesterId: string;
  targetActorId: string;
  state: string;
  nextMoveOwner?: string | null;
  executionResolution?: Record<string, unknown> | null;
  startedAt?: number;
  completedAt?: number;
  updatedAt?: number;
  [key: string]: unknown;
};

export type SpineDeliveryRecord = {
  id: string;
  messageId?: string;
  invocationId?: string;
  targetId: string;
  targetNodeId?: string;
  transport: string;
  status: string;
  leaseOwner?: string | null;
  leaseGeneration?: number;
  leaseExpiresAt?: number | null;
  nextAttemptAt?: number | null;
  updatedAt?: number;
  [key: string]: unknown;
};

export type SpineDecisionRecord = {
  id: string;
  kind: string;
  status: string;
  actorId?: string;
  flightId?: string;
  conversationId?: string;
  defaultAction?: string;
  decidedBy?: string;
  decidedAt?: number;
  decidedWithoutOperator?: boolean;
  expiresAt?: number;
  createdAt?: number;
  updatedAt?: number;
  [key: string]: unknown;
};

export type SpineGrantRecord = {
  id: string;
  kind: string;
  subjectId: string;
  scope: string;
  status: string;
  issuedAt: number;
  expiresAt?: number | null;
  revokedAt?: number | null;
  updatedAt?: number;
  [key: string]: unknown;
};

export type SpineShowRecord = {
  id: string;
  conversationId?: string;
  actorId: string;
  title: string;
  kind: string;
  createdAt?: number;
  updatedAt?: number;
  [key: string]: unknown;
};

export type SpineQuotaObservationRecord = {
  id: string;
  providerId: string;
  scope: string;
  observedAt: number;
  [key: string]: unknown;
};

type SpineCommandBase = {
  idem: string;
  requesterId?: string;
  requestId?: string;
  ts?: number;
};

export type SpineCommand =
  | (SpineCommandBase & { op: "node.put"; record: SpineNodeRecord })
  | (SpineCommandBase & { op: "node.del"; id: string })
  | (SpineCommandBase & { op: "actor.put"; record: SpineActorRecord })
  | (SpineCommandBase & { op: "actor.del"; id: string })
  | (SpineCommandBase & { op: "endpoint.put"; record: SpineEndpointRecord })
  | (SpineCommandBase & { op: "endpoint.del"; id: string })
  | (SpineCommandBase & { op: "conversation.put"; record: SpineConversationRecord })
  | (SpineCommandBase & { op: "member.put"; record: SpineMemberRecord })
  | (SpineCommandBase & { op: "member.del"; conversationId: string; actorId: string })
  | (SpineCommandBase & { op: "message.post"; record: SpineMessageRecord; allowExistingId?: boolean })
  | (SpineCommandBase & { op: "invocation.create"; record: SpineInvocationRecord; allowExistingId?: boolean })
  | (SpineCommandBase & { op: "flight.put"; record: SpineFlightRecord; preserveCurrent?: boolean })
  | (SpineCommandBase & { op: "delivery.put"; record: SpineDeliveryRecord })
  | (SpineCommandBase & {
      op: "delivery.claim";
      id: string;
      leaseOwner: string;
      leaseExpiresAt: number;
      now?: number;
    })
  | (SpineCommandBase & {
      op: "delivery.settle";
      id: string;
      expectedGeneration: number;
      leaseOwner?: string;
      status: string;
      nextAttemptAt?: number | null;
      metadata?: Record<string, unknown>;
    })
  | (SpineCommandBase & { op: "decision.put"; record: SpineDecisionRecord })
  | (SpineCommandBase & { op: "grant.put"; record: SpineGrantRecord })
  | (SpineCommandBase & { op: "show.put"; record: SpineShowRecord })
  | (SpineCommandBase & { op: "quota.record"; record: SpineQuotaObservationRecord });

export type SpineCommitResult = {
  seq: number;
  storeId: string;
  storeEpoch: number;
  replayed: boolean;
  coll: SpineCollection;
  id: string;
  rev: number;
  record: SpineRecordObject | null;
};

export type SpineListOptions = {
  before?: string | null;
  limit?: number;
  /** Preferred serialized page size. A single item may exceed it. */
  maxBytes?: number;
};

export type SpineListResult = {
  head: SpineHead;
  collection: SpineCollection;
  items: SpineRecordObject[];
  nextCursor: string | null;
  hasMore: boolean;
  bytes: number;
};

export type SpinePointResult = {
  head: SpineHead;
  collection: SpineCollection;
  id: string;
  record: SpineRecordObject | null;
};

export type SpineChangesOptions = {
  collections?: readonly SpineCollection[];
  after: number;
  limit?: number;
  /** Preferred serialized page size. A single item may exceed it. */
  maxBytes?: number;
  storeEpoch?: number;
  storeId?: string;
};

export type SpineChangesResult = {
  head: SpineHead;
  changes: SpineChangeEntry[];
  lastSeq: number;
  hasMore: boolean;
  bytes: number;
};

export type SpineErrorCode =
  | "invalid_command"
  | "invalid_cursor"
  | "invalid_path"
  | "unindexed_filter"
  | "not_found"
  | "store_mismatch"
  | "cursor_ahead"
  | "cursor_compacted"
  | "stale_lease"
  | "immutable_record"
  | "immutable_conversation"
  | "idempotency_conflict"
  | "idempotency_expired"
  | "shadow_watermark_gap"
  | "stale_batch"
  | "missing_blob"
  | "record_too_large"
  | "payload_too_large"
  | "schema_version_unsupported";

export class SpineError extends Error {
  constructor(
    readonly status: number,
    readonly code: SpineErrorCode,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "SpineError";
  }

  toJSON(): Record<string, unknown> {
    return {
      error: this.code,
      message: this.message,
      ...(this.details ? { details: this.details } : {}),
    };
  }
}

export type SpineShadowWatermark = {
  idemPrefix: string;
  startEntryIndex: number;
  committedEndExclusive: number;
};

export type ParsedDeterministicShadowIdem = {
  idemPrefix: string;
  entryIndex: number;
  subIndex: number;
  kind: string;
  id: string;
};

export function parseDeterministicShadowIdem(idem: string): ParsedDeterministicShadowIdem | null {
  if (!idem.startsWith("[")) return null;
  try {
    const parsed = JSON.parse(idem) as unknown;
    if (
      Array.isArray(parsed)
      && parsed.length === 6
      && parsed[0] === "det"
      && typeof parsed[1] === "string"
      && typeof parsed[2] === "number"
      && Number.isSafeInteger(parsed[2])
      && parsed[2] >= 0
      && typeof parsed[3] === "number"
      && Number.isSafeInteger(parsed[3])
      && parsed[3] >= 0
      && typeof parsed[4] === "string"
      && typeof parsed[5] === "string"
    ) {
      return {
        idemPrefix: parsed[1],
        entryIndex: parsed[2],
        subIndex: parsed[3],
        kind: parsed[4],
        id: parsed[5],
      };
    }
  } catch {
    return null;
  }
  return null;
}

export function assertCanonicalIdemPrefix(prefix: string, field = "idemPrefix"): string {
  if (typeof prefix !== "string" || prefix.length === 0 || prefix.trim() !== prefix) {
    throw new SpineError(
      400,
      "invalid_command",
      `${field} must be a non-empty string with no leading or trailing whitespace.`,
    );
  }
  return prefix;
}

export function memberCompositeId(conversationId: string, actorId: string): string {
  return JSON.stringify([conversationId, actorId]);
}

export function splitMemberCompositeId(id: string): { conversationId: string; actorId: string } | null {
  if (id.startsWith("[")) {
    try {
      const parsed = JSON.parse(id) as unknown;
      if (
        Array.isArray(parsed)
        && parsed.length === 2
        && typeof parsed[0] === "string"
        && typeof parsed[1] === "string"
        && parsed[0].length > 0
        && parsed[1].length > 0
      ) {
        return { conversationId: parsed[0], actorId: parsed[1] };
      }
    } catch {
      return null;
    }
    return null;
  }
  if (id.includes("\u0000")) return null;
  const colonIdx = id.indexOf(":");
  if (colonIdx > 0 && colonIdx < id.length - 1 && id.indexOf(":", colonIdx + 1) < 0) {
    return { conversationId: id.slice(0, colonIdx), actorId: id.slice(colonIdx + 1) };
  }
  return null;
}
