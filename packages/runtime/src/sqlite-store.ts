import {
  runAuxPayloadStep,
  threadFlightSummary,
  type AuxPayloadCursors,
  type AuxPayloadStep,
  type AuxPayloadStepOptions,
} from "./aux-payload-compaction.js";
import {
  runAuxRegistryStep,
  type AuxRegistryCursors,
  type AuxRegistryStep,
  type AuxRegistryStepOptions,
} from "./aux-registry-retention.js";
import type { SpineReaderPool } from "./spine/reader.js";
import { decodeWorkEvent, decodeWorkRead, readWorkRow, readWorkRows } from "./spine/work-codec.js";
import { projectFlightRecord } from "@openscout/protocol";
import { canonicalMessageRecord } from "./message-record-canonical.js";
import type { BrokerInvocationDispatchJob } from "./broker-dispatch-job.js";
import type { BrokerJournalEntry } from "./broker-mutations.js";
import { NATIVE_READ_THREAD_MAX_MESSAGE_BYTES } from "./conversation-thread-artifact.js";
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { and, asc, eq, inArray } from "drizzle-orm";

import {
  canonicalMeshNodeId,
  stripBonjourCollisionSuffix,
} from "./bonjour-hostname.js";

import { withWriteTimestampsMs, writeTimestampMs } from "./write-timestamp.js";
import {
  readChatMessageCorrection,
  EPOCH_MILLISECONDS_FLOOR,
  machineSshTargets,
  epochMs,
  normalizeTerminalWorkspaceColumns,
  nowMs,
  parseTerminalWorkspaceLayoutJson,
  scoutConversationFeedId,
} from "@openscout/protocol";
import type {
  ActorIdentity,
  AgentDefinition,
  AgentEndpoint,
  BudgetBillingMode,
  BudgetQuotaWindowSnapshot,
  BudgetUsageRecord,
  BudgetUsageSummary,
  BudgetUsageTotals,
  CollaborationEvent,
  CollaborationRecord,
  CollaborationRelation,
  CollaborationPriority,
  CollaborationWaitingOn,
  CollaborationProgress,
  ExternalWorkContext,
  RunContract,
  WorkItemRecord,
  WorkItemState,
  QuestionState,
  ControlEvent,
  ConversationBinding,
  ConversationDefinition,
  ConversationReadCursor,
  ConversationThreadLaunchSnapshot,
  DeliveryAttempt,
  DeliveryIntent,
  DurableAction,
  DurableActionCreateInput,
  DurableActionClaimInput,
  DurableActionHeartbeatInput,
  DurableAttempt,
  DurableCheckpoint,
  DurableSignal,
  FlightRecord,
  InvocationRequest,
  MessageAttachment,
  MessageMention,
  MessageReactionRecord,
  MessageRecord,
  NodeDefinition,
  ScoutDispatchRecord,
  TerminalSessionRecord,
  TerminalSessionRecordInput,
  TerminalSurface,
  TerminalWorkspaceCell,
  TerminalWorkspaceRecord,
  TerminalWorkspaceRecordInput,
  ThreadCollaborationEventSummary,
  ThreadCollaborationSummary,
  ThreadEventEnvelope,
  ThreadEventKind,
  ThreadEventNotification,
  ThreadFlightSummary,
  ThreadMessageSummary,
  ThreadSnapshot,
  MachineRecord,
  TrustedPeerHold,
  TrustedPeerRecord,
} from "@openscout/protocol";

import {
  createRuntimeRegistrySnapshot,
  type RuntimeActorIdentity,
  type RuntimeRegistrySnapshot,
} from "./registry.js";
import { openControlPlaneDrizzle } from "./drizzle-client.js";
import {
  openControlPlaneSqliteDatabase,
  optimizeSqliteStatistics,
  type ControlPlaneSqliteBinding,
  type ControlPlaneSqliteDatabase,
  type ControlPlaneSqliteTransactionalDatabase,
} from "./sqlite-adapter.js";
import {
  configureControlPlaneDatabase,
  INVOCATION_DISPATCH_JOBS_SQLITE_SCHEMA,
  migrateControlPlaneDatabaseSchema,
} from "./control-plane-migrations.js";
import { Conversations, type ConversationsApi } from "./conversations/api.js";
import {
  deliveryAttemptsTable,
  deliveriesTable,
} from "./drizzle-schema.js";
import { readWorkRunUsage } from "./work-run-usage.js";
import { budgetObservationsFromEndpoint, budgetUsageFromFlight } from "./budget-observations.js";
import {
  runtimeSessionHandleForEndpoint,
  runtimeSessionPrimaryAlias,
} from "./runtime-session-handle.js";

function parseJson<T>(value: string | null | undefined, fallback: T): T {
  if (!value) return fallback;

  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

const PENDING_EVENT_BUSY_RETRY_MS = 25;

function isTransientSqliteBusyError(error: unknown): boolean {
  if (typeof error === "object" && error !== null) {
    const code = (error as { code?: unknown }).code;
    if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED") {
      return true;
    }
  }
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return message.includes("database is locked")
    || message.includes("database is busy")
    || message.includes("sqlite_busy");
}

function stringify(value: unknown): string | null {
  return value === undefined ? null : JSON.stringify(value);
}

function currentTimestampMs(): number {
  return nowMs();
}

const RUNTIME_SESSION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
// Hourly quota history is charted over the last week; one bucket of slack
// keeps the oldest charted hour whole.
const QUOTA_HISTORY_RETENTION_MS = 7 * 24 * 60 * 60 * 1000 + 60 * 60 * 1000;
const QUOTA_HISTORY_PRUNE_INTERVAL_MS = 10 * 60 * 1000;

const RUNTIME_SESSION_ALIAS_METADATA_KEYS = [
  { key: "sessionId", kind: "metadata_session" },
  { key: "externalSessionId", kind: "external" },
  { key: "threadId", kind: "thread" },
  { key: "nativeSessionId", kind: "native" },
  { key: "runtimeSessionId", kind: "runtime" },
  { key: "runtimeInstanceId", kind: "runtime" },
  { key: "tmuxSession", kind: "tmux" },
  { key: "pairingSessionId", kind: "pairing" },
] as const;

function normalizeTimestampMs(value: number | null | undefined): number | null {
  return epochMs(value);
}

/**
 * Record kinds the history-rotation persistence boundary verifies. For each,
 * `canonicalRecord` produces the exact shape the row→record mappers emit —
 * the persisted field set with every normalization the mapper applies —
 * so an `isDeepStrictEqual` comparison against the journaled record is
 * symmetric by construction: fields the table does not store are dropped,
 * null/undefined collapse identically, and JSON columns get the same
 * stringify→parse round-trip on both sides.
 */
export type PersistedRotationRecordKind =
  | "message"
  | "invocation"
  | "flight"
  | "delivery"
  | "deliveryAttempt"
  | "collaborationEvent";

/** JSON-column normalization — mirrors `stringify`→`parseJson`. */
function jsonCanonical<T>(value: T | null | undefined): T | undefined {
  return value === undefined || value === null
    ? undefined
    : JSON.parse(JSON.stringify(value)) as T;
}

/**
 * Cross-record inputs the write path had when it normalized a record, so the
 * expected (in-memory) side of a persisted-parity comparison can apply the
 * same normalization. Timestamps go through `writeTimestampMs` on both
 * sides, as every store write does. Stored rows already embody write-path normalization —
 * callers pass context only for the expected side.
 */
export interface CanonicalRecordContext {
  /**
   * A flight's parent invocation is the identity authority: `recordFlight`
   * rewrites a divergent requester/target to the invocation's identities
   * before writing. Pass the journaled parent invocation here so the
   * canonical form of the expected flight matches the stored row.
   */
  flightInvocation?: Pick<InvocationRequest, "requesterId" | "targetAgentId"> | undefined;
}

export function canonicalRecord<T>(
  kind: PersistedRotationRecordKind,
  record: T,
  context?: CanonicalRecordContext,
): T {
  const r = record as Record<string, unknown>;
  switch (kind) {
    case "message":
      return canonicalMessageRecord(record as unknown as MessageRecord) as T;
    case "invocation":
      return {
        id: r.id,
        requesterId: r.requesterId,
        requesterNodeId: r.requesterNodeId,
        targetAgentId: r.targetAgentId,
        targetNodeId: r.targetNodeId ?? undefined,
        action: r.action,
        task: r.task,
        // recordInvocation stores resolveInvocationCollaborationRecordId's
        // result; applying the same resolver here keeps the canonical form
        // equal by construction. On a stored row the resolver's first clause
        // returns the column itself (trimmed), so this is idempotent.
        collaborationRecordId: resolveInvocationCollaborationRecordId(r as unknown as InvocationRequest),
        conversationId: r.conversationId ?? undefined,
        messageId: r.messageId ?? undefined,
        context: jsonCanonical(r.context),
        execution: jsonCanonical(r.execution),
        executionResolution: jsonCanonical(r.executionResolution),
        origin: jsonCanonical(r.origin ?? { source: "unknown" }),
        trace: jsonCanonical(r.trace),
        ensureAwake: r.ensureAwake === true,
        stream: r.stream === true,
        timeoutMs: r.timeoutMs ?? undefined,
        labels: jsonCanonical(r.labels),
        metadata: jsonCanonical(r.metadata),
        createdAt: writeTimestampMs(r.createdAt),
      } as T;
    case "flight": {
      // recordFlight rewrites a divergent requester/target to the parent
      // invocation's identities before writing. context.flightInvocation is
      // the journaled parent — apply the same normalization to the expected
      // record. Stored rows carry the normalized identity already and are
      // canonicalized without context.
      const identity = context?.flightInvocation;
      return {
        id: r.id,
        invocationId: r.invocationId,
        requesterId: identity?.requesterId ?? r.requesterId,
        targetAgentId: identity?.targetAgentId ?? r.targetAgentId,
        state: r.state,
        summary: r.summary ?? undefined,
        output: r.output ?? undefined,
        error: r.error ?? undefined,
        labels: jsonCanonical(r.labels),
        metadata: jsonCanonical(r.metadata),
        startedAt: writeTimestampMs(r.startedAt) ?? undefined,
        completedAt: writeTimestampMs(r.completedAt) ?? undefined,
      } as T;
    }
    case "delivery":
      return {
        id: r.id,
        messageId: r.messageId ?? undefined,
        invocationId: r.invocationId ?? undefined,
        targetId: r.targetId,
        targetNodeId: r.targetNodeId ?? undefined,
        targetKind: r.targetKind,
        transport: r.transport,
        reason: r.reason,
        policy: r.policy,
        status: r.status,
        bindingId: r.bindingId ?? undefined,
        leaseOwner: r.leaseOwner ?? undefined,
        leaseExpiresAt: writeTimestampMs(r.leaseExpiresAt) ?? undefined,
        metadata: jsonCanonical(r.metadata),
      } as T;
    case "deliveryAttempt":
      return {
        id: r.id,
        deliveryId: r.deliveryId,
        attempt: r.attempt,
        status: r.status,
        error: r.error ?? undefined,
        externalRef: r.externalRef ?? undefined,
        createdAt: writeTimestampMs(r.createdAt),
        metadata: jsonCanonical(r.metadata),
      } as T;
    case "collaborationEvent":
      return {
        id: r.id,
        recordId: r.recordId,
        recordKind: r.recordKind,
        kind: r.kind,
        actorId: r.actorId,
        summary: r.summary ?? undefined,
        metadata: jsonCanonical(r.metadata),
        at: writeTimestampMs(r.at),
      } as T;
  }
}

function stableHash(value: string, length = 20): string {
  return createHash("sha256").update(value).digest("hex").slice(0, length);
}

function metadataStringValue(metadata: Record<string, unknown> | undefined, key: string): string | null {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function metadataTimestampValue(metadata: Record<string, unknown> | undefined, key: string): number | null {
  const value = metadata?.[key];
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.floor(parsed);
    }
  }
  return null;
}

function firstStringValue(...values: Array<string | null | undefined>): string | null {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) {
      return trimmed;
    }
  }
  return null;
}

function isSqliteConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  const code = error && typeof error === "object" && "code" in error
    ? String((error as { code?: unknown }).code)
    : "";
  return code.includes("SQLITE_CONSTRAINT")
    || message.includes("SQLITE_CONSTRAINT")
    || message.includes("constraint failed");
}

function metadataValue(
  metadata: Record<string, unknown> | undefined,
  key: string,
): unknown {
  return metadata?.[key];
}

function stringValue(
  metadata: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = metadataValue(metadata, key);
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

type InvocationLinks = Pick<InvocationRequest, "context" | "metadata" | "collaborationRecordId" | "messageId" | "conversationId">;

function invocationStringValue(invocation: InvocationLinks, key: string): string | undefined {
  const contextValue = stringValue(invocation.context, key);
  if (contextValue) {
    return contextValue;
  }

  const nestedContext = metadataValue(invocation.context, "collaboration");
  if (nestedContext && typeof nestedContext === "object" && !Array.isArray(nestedContext)) {
    const nestedValue = stringValue(nestedContext as Record<string, unknown>, key);
    if (nestedValue) {
      return nestedValue;
    }
  }

  const metadataEntry = stringValue(invocation.metadata, key);
  if (metadataEntry) {
    return metadataEntry;
  }

  const nestedMetadata = metadataValue(invocation.metadata, "collaboration");
  if (nestedMetadata && typeof nestedMetadata === "object" && !Array.isArray(nestedMetadata)) {
    return stringValue(nestedMetadata as Record<string, unknown>, key);
  }

  return undefined;
}

function resolveInvocationCollaborationRecordId(invocation: InvocationLinks): string | undefined {
  return invocation.collaborationRecordId?.trim()
    || invocationStringValue(invocation, "collaborationRecordId")
    || invocationStringValue(invocation, "recordId");
}

type SQLiteBinding = ControlPlaneSqliteBinding;

type SQLiteStatementLike<Row, Params extends SQLiteBinding[]> = {
  all(...params: Params): Row[];
  get(...params: Params): Row | null;
};

type SQLiteTransactionalDatabase = ControlPlaneSqliteTransactionalDatabase;

function queryAll<Row, Params extends SQLiteBinding[] = []>(
  db: ControlPlaneSqliteDatabase,
  sql: string,
  ...params: Params
): Row[] {
  const statement = db.query(sql) as SQLiteStatementLike<Row, Params>;
  return statement.all(...params);
}

function queryAllDynamic<Row>(
  db: ControlPlaneSqliteDatabase,
  sql: string,
  params: SQLiteBinding[],
): Row[] {
  const statement = db.query(sql) as SQLiteStatementLike<Row, SQLiteBinding[]>;
  return statement.all(...params);
}

/** Bounded `IN`-list chunks — SQLite's bound-parameter limit stays clear. */
function* chunksOf(ids: readonly string[], size = 400): Generator<readonly string[]> {
  for (let start = 0; start < ids.length; start += size) {
    yield ids.slice(start, start + size);
  }
}

function queryGet<Row, Params extends SQLiteBinding[] = []>(
  db: ControlPlaneSqliteDatabase,
  sql: string,
  ...params: Params
): Row | null {
  const statement = db.query(sql) as SQLiteStatementLike<Row, Params>;
  return statement.get(...params);
}

function summarizeText(value: string, maxLength = 120): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }
  return `${normalized.slice(0, maxLength - 1).trimEnd()}…`;
}

interface ActorRow {
  id: string;
  kind: ActorIdentity["kind"];
  display_name: string;
  handle: string | null;
  labels_json: string | null;
  metadata_json: string | null;
  created_at: number;
}

interface NodeRow {
  id: string;
  mesh_id: string;
  name: string;
  host_name: string | null;
  advertise_scope: NodeDefinition["advertiseScope"];
  broker_url: string | null;
  tailnet_name: string | null;
  capabilities_json: string | null;
  labels_json: string | null;
  metadata_json: string | null;
  last_seen_at: number | null;
  registered_at: number;
}

interface MachineRow {
  id: string;
  display_name: string | null;
  name: string;
  platform: MachineRecord["platform"];
  identity_keys_json: string;
  is_self: number;
  scout_node_id: string | null;
  mesh_id: string | null;
  tailnet_id: string | null;
  tailnet_name: string | null;
  host_names_json: string | null;
  addresses_json: string | null;
  mac_addresses_json: string | null;
  capabilities_json: string | null;
  routes_json: string | null;
  evidence_json: string | null;
  pinned: number;
  notes: string | null;
  metadata_json: string | null;
  first_seen_at: number;
  last_seen_at: number;
}

interface TrustedPeerRow {
  key_id: string;
  public_key: string;
  fingerprint: string;
  node_id: string | null;
  label: string;
  tier: TrustedPeerRecord["tier"];
  granted_via: TrustedPeerRecord["grantedVia"];
  granted_at: number;
  expires_at: number | null;
  revoked_at: number | null;
  last_seen_at: number | null;
  metadata_json: string | null;
  tls_spki_fingerprint: string | null;
}

interface AgentRow {
  id: string;
  definition_id: string;
  node_qualifier: string | null;
  workspace_qualifier: string | null;
  selector: string | null;
  default_selector: string | null;
  agent_class: AgentDefinition["agentClass"];
  capabilities_json: string;
  wake_policy: AgentDefinition["wakePolicy"];
  home_node_id: string;
  authority_node_id: string;
  advertise_scope: AgentDefinition["advertiseScope"];
  owner_id: string | null;
  metadata_json: string | null;
}

interface EndpointRow {
  id: string;
  agent_id: string;
  node_id: string;
  harness: AgentEndpoint["harness"];
  transport: AgentEndpoint["transport"];
  state: AgentEndpoint["state"];
  address: string | null;
  session_id: string | null;
  pane: string | null;
  cwd: string | null;
  project_root: string | null;
  metadata_json: string | null;
}

interface RuntimeSessionRow {
  id: string;
  agent_id: string;
  endpoint_id: string;
  node_id: string;
  harness: string;
  transport: string;
  state: string;
  primary_alias: string;
  external_session_id: string | null;
  cwd: string | null;
  project_root: string | null;
  started_at: number | null;
  last_seen_at: number;
  ended_at: number | null;
  expires_at: number | null;
  metadata_json: string | null;
  created_at: number;
  updated_at: number;
}

interface RuntimeSessionAliasRow {
  alias: string;
  session_id: string;
  alias_kind: string;
  agent_id: string;
  endpoint_id: string;
  node_id: string;
  harness: string;
  transport: string;
  first_seen_at: number;
  last_seen_at: number;
  expires_at: number | null;
}

export type RuntimeSessionIndexRecord = {
  id: string;
  agentId: string;
  endpointId: string;
  nodeId: string;
  harness: string;
  transport: string;
  state: string;
  primaryAlias: string;
  externalSessionId?: string;
  cwd?: string;
  projectRoot?: string;
  startedAt?: number;
  lastSeenAt: number;
  endedAt?: number;
  expiresAt?: number;
  createdAt: number;
  updatedAt: number;
  metadata?: Record<string, unknown>;
};

export type RuntimeSessionAliasRecord = {
  alias: string;
  sessionId: string;
  aliasKind: string;
  agentId: string;
  endpointId: string;
  nodeId: string;
  harness: string;
  transport: string;
  firstSeenAt: number;
  lastSeenAt: number;
  expiresAt?: number;
};

interface TerminalSessionRow {
  id: string;
  harness: string;
  source_session_id: string;
  cwd: string;
  resume_command: string;
  surfaces_json: string | null;
  metadata_json: string | null;
  created_at: number;
  updated_at: number;
}

interface TerminalWorkspaceRow {
  id: string;
  name: string;
  purpose: string;
  columns_count: number;
  /** Absent, not just null, on a row read from a table that predates the column. */
  layout_json?: string | null;
  cells_json: string | null;
  metadata_json: string | null;
  created_at: number;
  updated_at: number;
}

interface BudgetUsageRow {
  id: string;
  scope: BudgetUsageRecord["scope"];
  source: BudgetUsageRecord["source"];
  provider: string | null;
  harness: string | null;
  transport: string | null;
  model: string | null;
  agent_id: string | null;
  endpoint_id: string | null;
  session_id: string | null;
  project_root: string | null;
  conversation_id: string | null;
  message_id: string | null;
  invocation_id: string | null;
  flight_id: string | null;
  work_id: string | null;
  occurred_at: number;
  input_tokens: number | null;
  output_tokens: number | null;
  reasoning_output_tokens: number | null;
  cache_creation_input_tokens: number | null;
  cache_read_input_tokens: number | null;
  total_tokens: number | null;
  estimated_usd: number | null;
  billed_usd: number | null;
  currency: string | null;
  dedup_key: string | null;
  metadata_json: string | null;
  created_at: number;
}

interface BudgetQuotaWindowRow {
  id: string;
  source: BudgetQuotaWindowSnapshot["source"];
  provider: string | null;
  harness: string | null;
  transport: string | null;
  model: string | null;
  agent_id: string | null;
  endpoint_id: string | null;
  session_id: string | null;
  user_id: string | null;
  account_id: string | null;
  plan_type: string | null;
  label: string;
  window_kind: string | null;
  used_percent: number | null;
  percent_remaining: number | null;
  used: number | null;
  limit_value: number | null;
  reset_at: number | null;
  window_ms: number | null;
  captured_at: number;
  metadata_json: string | null;
  created_at: number;
}

interface BudgetUsageListOptions {
  workId?: string;
  scope?: BudgetUsageRecord["scope"];
  provider?: string;
  agentId?: string;
  endpointId?: string;
  sessionId?: string;
  invocationId?: string;
  flightId?: string;
  since?: number;
  until?: number;
  limit?: number;
}

interface BudgetQuotaWindowListOptions {
  provider?: string;
  agentId?: string;
  endpointId?: string;
  sessionId?: string;
  label?: string;
  source?: BudgetQuotaWindowSnapshot["source"];
  since?: number;
  until?: number;
  limit?: number;
}

function budgetMode(value: unknown): BudgetBillingMode {
  return value === "api" || value === "subscription" ? value : "unknown";
}

function budgetUsageFromRow(row: BudgetUsageRow): BudgetUsageRecord {
  const metadata = parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined);
  const billingMode = budgetMode(metadata?.billingMode);
  return {
    id: row.id,
    scope: row.scope,
    source: row.source,
    provider: row.provider ?? undefined,
    harness: row.harness ?? undefined,
    transport: row.transport ?? undefined,
    model: row.model ?? undefined,
    agentId: row.agent_id ?? undefined,
    endpointId: row.endpoint_id ?? undefined,
    sessionId: row.session_id ?? undefined,
    projectRoot: row.project_root ?? undefined,
    conversationId: row.conversation_id ?? undefined,
    messageId: row.message_id ?? undefined,
    invocationId: row.invocation_id ?? undefined,
    flightId: row.flight_id ?? undefined,
    workId: row.work_id ?? undefined,
    occurredAt: row.occurred_at,
    inputTokens: row.input_tokens ?? 0,
    outputTokens: row.output_tokens ?? 0,
    reasoningOutputTokens: row.reasoning_output_tokens ?? 0,
    cacheCreationInputTokens: row.cache_creation_input_tokens ?? 0,
    cacheReadInputTokens: row.cache_read_input_tokens ?? 0,
    totalTokens: row.total_tokens ?? (row.input_tokens ?? 0) + (row.output_tokens ?? 0),
    billingMode,
    estimatedUsd: row.estimated_usd,
    billedUsd: billingMode === "subscription" ? 0 : row.billed_usd,
    currency: row.currency ?? undefined,
    dedupKey: row.dedup_key ?? undefined,
    metadata,
    createdAt: row.created_at,
  };
}

function normalizedListLimit(value: number | undefined, fallback = 100, max = 500): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(1, Math.min(max, Math.floor(value)));
}

function budgetQuotaWindowFromRow(row: BudgetQuotaWindowRow): BudgetQuotaWindowSnapshot {
  return {
    id: row.id,
    source: row.source,
    provider: row.provider ?? undefined,
    harness: row.harness ?? undefined,
    transport: row.transport ?? undefined,
    model: row.model ?? undefined,
    agentId: row.agent_id ?? undefined,
    endpointId: row.endpoint_id ?? undefined,
    sessionId: row.session_id ?? undefined,
    userId: row.user_id ?? undefined,
    accountId: row.account_id ?? undefined,
    planType: row.plan_type ?? undefined,
    label: row.label,
    windowKind: row.window_kind ?? undefined,
    usedPercent: row.used_percent ?? undefined,
    percentRemaining: row.percent_remaining ?? undefined,
    used: row.used ?? undefined,
    limit: row.limit_value ?? undefined,
    resetAt: row.reset_at ?? undefined,
    windowMs: row.window_ms ?? undefined,
    capturedAt: row.captured_at,
    metadata: parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined),
    createdAt: row.created_at,
  };
}

function runtimeSessionFromRow(row: RuntimeSessionRow): RuntimeSessionIndexRecord {
  return {
    id: row.id,
    agentId: row.agent_id,
    endpointId: row.endpoint_id,
    nodeId: row.node_id,
    harness: row.harness,
    transport: row.transport,
    state: row.state,
    primaryAlias: row.primary_alias,
    externalSessionId: row.external_session_id ?? undefined,
    cwd: row.cwd ?? undefined,
    projectRoot: row.project_root ?? undefined,
    startedAt: row.started_at ?? undefined,
    lastSeenAt: row.last_seen_at,
    endedAt: row.ended_at ?? undefined,
    expiresAt: row.expires_at ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    metadata: parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined),
  };
}

/** Deterministic registry id so re-intaking the same harness session updates one record. */
function terminalSessionRegistryId(harness: string, sourceSessionId: string): string {
  return `ts.${stableHash(`${harness}${sourceSessionId}`)}`;
}

function terminalWorkspaceFromRow(row: TerminalWorkspaceRow): TerminalWorkspaceRecord {
  const layout = parseTerminalWorkspaceLayoutJson(row.layout_json);
  return {
    id: row.id,
    name: row.name,
    purpose: row.purpose,
    columns: normalizeTerminalWorkspaceColumns(row.columns_count),
    // Absent for a row written before layouts were stored, and for a row from a
    // table that predates the column. The record then carries only the resolved
    // column count and `terminalWorkspaceLayoutOf` infers a shape from it — a
    // fold-forward, not a substitute, which is why the column exists.
    ...(layout ? { layout } : {}),
    cells: parseJson<TerminalWorkspaceCell[]>(row.cells_json, []),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    metadata: parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined),
  };
}

function terminalSessionFromRow(row: TerminalSessionRow): TerminalSessionRecord {
  return {
    id: row.id,
    harness: row.harness,
    sourceSessionId: row.source_session_id,
    cwd: row.cwd,
    resumeCommand: row.resume_command,
    surfaces: parseJson<TerminalSurface[]>(row.surfaces_json, []),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    metadata: parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined),
  };
}

function machineSshTargetsField(evidence: MachineRecord["evidence"]): Pick<MachineRecord, "sshTargets"> {
  const sshTargets = machineSshTargets(evidence);
  return sshTargets.length > 0 ? { sshTargets } : {};
}

function machineFromRow(row: MachineRow): MachineRecord {
  return {
    id: row.id,
    displayName: row.display_name,
    name: row.name,
    platform: row.platform,
    identityKeys: parseJson<string[]>(row.identity_keys_json, []),
    isSelf: row.is_self === 1,
    ...(row.scout_node_id ? { scoutNodeId: row.scout_node_id } : {}),
    ...(row.mesh_id ? { meshId: row.mesh_id } : {}),
    ...(row.tailnet_id ? { tailnetId: row.tailnet_id } : {}),
    ...(row.tailnet_name ? { tailnetName: row.tailnet_name } : {}),
    hostNames: parseJson<string[]>(row.host_names_json, []),
    addresses: parseJson<string[]>(row.addresses_json, []),
    macAddresses: parseJson<string[]>(row.mac_addresses_json, []),
    capabilities: parseJson<MachineRecord["capabilities"]>(row.capabilities_json, []),
    routes: parseJson<MachineRecord["routes"]>(row.routes_json, []),
    ...machineSshTargetsField(parseJson<MachineRecord["evidence"]>(row.evidence_json, [])),
    evidence: parseJson<MachineRecord["evidence"]>(row.evidence_json, []),
    pinned: row.pinned === 1,
    ...(row.notes ? { notes: row.notes } : {}),
    ...(parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined)
      ? { metadata: parseJson<Record<string, unknown>>(row.metadata_json, {}) }
      : {}),
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
  };
}

/**
 * A trusted key's hold lives in its metadata under this name. Older builds
 * ignore it, so the column set and schema version stay as they are.
 */
const TRUSTED_PEER_HOLD_METADATA = "trustHold";

/** SQL condition: the trusted_peers row is not on hold. */
const TRUSTED_PEER_NOT_HELD = `(CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json, '$.${TRUSTED_PEER_HOLD_METADATA}') END) IS NULL`;

function trustedPeerHoldFrom(value: unknown): TrustedPeerHold | undefined {
  if (!value || typeof value !== "object") return undefined;
  const hold = value as Record<string, unknown>;
  if (typeof hold.at !== "number" || typeof hold.inUseKeyId !== "string") return undefined;
  return {
    at: hold.at,
    inUseKeyId: hold.inUseKeyId,
    reason: hold.reason === "re-enrolled" ? "re-enrolled" : "presented-other-key",
  };
}

function withoutTrustedPeerHold(metadata: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!metadata || !(TRUSTED_PEER_HOLD_METADATA in metadata)) return metadata;
  const { [TRUSTED_PEER_HOLD_METADATA]: _hold, ...rest } = metadata;
  return Object.keys(rest).length > 0 ? rest : undefined;
}

function trustedPeerFromRow(row: TrustedPeerRow): TrustedPeerRecord {
  const metadata = parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined);
  const hold = trustedPeerHoldFrom(metadata?.[TRUSTED_PEER_HOLD_METADATA]);
  return {
    keyId: row.key_id,
    publicKey: row.public_key,
    fingerprint: row.fingerprint,
    nodeId: row.node_id ?? undefined,
    label: row.label,
    tier: row.tier,
    grantedVia: row.granted_via,
    grantedAt: row.granted_at,
    expiresAt: row.expires_at ?? undefined,
    revokedAt: row.revoked_at ?? undefined,
    lastSeenAt: row.last_seen_at ?? undefined,
    metadata: withoutTrustedPeerHold(metadata),
    tlsSpkiFingerprint: row.tls_spki_fingerprint ?? undefined,
    ...(hold ? { hold } : {}),
  };
}

function runtimeSessionAliasFromRow(row: RuntimeSessionAliasRow): RuntimeSessionAliasRecord {
  return {
    alias: row.alias,
    sessionId: row.session_id,
    aliasKind: row.alias_kind,
    agentId: row.agent_id,
    endpointId: row.endpoint_id,
    nodeId: row.node_id,
    harness: row.harness,
    transport: row.transport,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
    expiresAt: row.expires_at ?? undefined,
  };
}

type RuntimeSessionAliasInput = {
  alias: string;
  aliasKind: string;
};

function runtimeSessionMetadata(endpoint: AgentEndpoint): Record<string, unknown> {
  return endpoint.metadata ?? {};
}

function endpointRuntimeSessionExternalId(endpoint: AgentEndpoint): string | null {
  const metadata = runtimeSessionMetadata(endpoint);
  return firstStringValue(
    metadataStringValue(metadata, "externalSessionId"),
    metadataStringValue(metadata, "threadId"),
    metadataStringValue(metadata, "nativeSessionId"),
    metadataStringValue(metadata, "pairingSessionId"),
  );
}

function endpointRuntimeSessionStartedAt(endpoint: AgentEndpoint, fallback: number): number {
  const metadata = runtimeSessionMetadata(endpoint);
  return metadataTimestampValue(metadata, "sessionStartedAt")
    ?? metadataTimestampValue(metadata, "startedAt")
    ?? metadataTimestampValue(metadata, "lastStartedAt")
    ?? fallback;
}

function endpointRuntimeSessionLastSeenAt(endpoint: AgentEndpoint, fallback: number): number {
  const metadata = runtimeSessionMetadata(endpoint);
  return Math.max(
    metadataTimestampValue(metadata, "lastSeenAt") ?? 0,
    metadataTimestampValue(metadata, "lastEnsuredAt") ?? 0,
    metadataTimestampValue(metadata, "lastStartedAt") ?? 0,
    metadataTimestampValue(metadata, "lastCompletedAt") ?? 0,
    metadataTimestampValue(metadata, "lastFailedAt") ?? 0,
    metadataTimestampValue(metadata, "lastResumedAt") ?? 0,
    metadataTimestampValue(metadata, "lastInterruptedAt") ?? 0,
    fallback,
  );
}

function endpointRuntimeSessionIsTerminal(endpoint: AgentEndpoint): boolean {
  return endpoint.state === "offline" || endpoint.metadata?.staleLocalRegistration === true;
}

function endpointRuntimeSessionState(endpoint: AgentEndpoint): string {
  return endpoint.metadata?.staleLocalRegistration === true ? "superseded" : endpoint.state;
}

function endpointRuntimeSessionAliases(endpoint: AgentEndpoint, scoutSessionId: string): RuntimeSessionAliasInput[] {
  const metadata = runtimeSessionMetadata(endpoint);
  const aliases: RuntimeSessionAliasInput[] = [
    { alias: scoutSessionId, aliasKind: "scout" },
    { alias: endpoint.id, aliasKind: "endpoint" },
  ];
  if (endpoint.sessionId?.trim()) {
    aliases.push({ alias: endpoint.sessionId.trim(), aliasKind: "endpoint_session" });
  }
  for (const entry of RUNTIME_SESSION_ALIAS_METADATA_KEYS) {
    const value = metadataStringValue(metadata, entry.key);
    if (value) {
      aliases.push({ alias: value, aliasKind: entry.kind });
    }
  }
  const provisionalHandle = metadataStringValue(metadata, "handle");
  if (provisionalHandle) {
    aliases.push({ alias: provisionalHandle, aliasKind: "provisional" });
  }
  if (endpoint.agentId?.trim()) {
    aliases.push({ alias: endpoint.agentId.trim(), aliasKind: "session_actor" });
  }

  const unique = new Map<string, RuntimeSessionAliasInput>();
  for (const entry of aliases) {
    const alias = entry.alias.trim();
    if (!alias || unique.has(alias)) {
      continue;
    }
    unique.set(alias, { ...entry, alias });
  }
  return [...unique.values()];
}

interface ConversationRow {
  id: string;
  kind: ConversationDefinition["kind"];
  title: string;
  visibility: ConversationDefinition["visibility"];
  share_mode: ConversationDefinition["shareMode"];
  authority_node_id: string;
  topic: string | null;
  parent_conversation_id: string | null;
  message_id: string | null;
  metadata_json: string | null;
  created_at?: number | null;
}

interface BindingRow {
  id: string;
  conversation_id: string;
  platform: string;
  mode: ConversationBinding["mode"];
  external_channel_id: string;
  external_thread_id: string | null;
  metadata_json: string | null;
}

interface MessageRow {
  id: string;
  conversation_id: string;
  actor_id: string;
  origin_node_id: string;
  class: MessageRecord["class"];
  body: string;
  reply_to_message_id: string | null;
  thread_conversation_id: string | null;
  speech_json: string | null;
  audience_json: string | null;
  visibility: MessageRecord["visibility"];
  policy: MessageRecord["policy"];
  metadata_json: string | null;
  created_at: number;
}

interface ConversationThreadLaunchMessageRow {
  id: string;
  actor_id: string;
  actor_name: string | null;
  body: string;
  class: MessageRecord["class"];
  created_at: number;
}

interface MentionRow {
  message_id: string;
  actor_id: string;
  label: string | null;
}

interface AttachmentRow {
  id: string;
  message_id: string;
  media_type: string;
  file_name: string | null;
  blob_key: string | null;
  blob_ref_json: string | null;
  url: string | null;
  metadata_json: string | null;
}

interface ReadCursorRow {
  conversation_id: string;
  actor_id: string;
  reader_node_id: string | null;
  last_read_message_id: string | null;
  last_read_seq: number | null;
  last_read_at: number;
  updated_at: number;
  metadata_json: string | null;
}

interface InvocationRow {
  id: string;
  requester_id: string;
  requester_node_id: string;
  target_agent_id: string;
  target_node_id: string | null;
  action: InvocationRequest["action"];
  task: string;
  collaboration_record_id: string | null;
  conversation_id: string | null;
  message_id: string | null;
  context_json: string | null;
  execution_json: string | null;
  execution_resolution_json: string | null;
  origin_json: string | null;
  trace_json: string | null;
  ensure_awake: number;
  stream: number;
  timeout_ms: number | null;
  labels_json: string | null;
  metadata_json: string | null;
  created_at: number;
  // Flight status columns (Phase 3 flight→invocation storage merge, expand
  // phase). Written by the recordFlight dual-write; reads still come from the
  // flights table for now.
  flight_id: string | null;
  state: FlightRecord["state"] | null;
  summary: string | null;
  output: string | null;
  error: string | null;
  started_at: number | null;
  completed_at: number | null;
  flight_metadata_json: string | null;
}

interface FlightRow {
  id: string;
  invocation_id: string;
  requester_id: string;
  target_agent_id: string;
  state: FlightRecord["state"];
  summary: string | null;
  output: string | null;
  error: string | null;
  labels_json: string | null;
  metadata_json: string | null;
  started_at: number | null;
  completed_at: number | null;
}

interface DurableActionRow {
  id: string;
  kind: DurableAction["kind"];
  subject_id: string;
  authority_cell_id: string;
  state: DurableAction["state"];
  idempotency_key: string | null;
  lease_owner: string | null;
  lease_generation: number;
  lease_expires_at: number | null;
  metadata_json: string | null;
  created_at: number;
  updated_at: number;
}

interface DurableAttemptRow {
  id: string;
  action_id: string;
  attempt: number;
  state: DurableAttempt["state"];
  lease_generation: number;
  error: string | null;
  started_at: number | null;
  completed_at: number | null;
  metadata_json: string | null;
}

interface DurableCheckpointRow {
  action_id: string;
  name: string;
  payload_json: string | null;
  owner_attempt_id: string | null;
  created_at: number;
}

interface DurableSignalRow {
  action_id: string;
  name: string;
  payload_json: string | null;
  emitted_at: number;
}

function durableActionFromRow(row: DurableActionRow): DurableAction {
  return {
    id: row.id,
    kind: row.kind,
    subjectId: row.subject_id,
    authorityCellId: row.authority_cell_id,
    state: row.state,
    idempotencyKey: row.idempotency_key ?? undefined,
    leaseOwner: row.lease_owner ?? undefined,
    leaseGeneration: row.lease_generation,
    leaseExpiresAt: row.lease_expires_at ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    metadata: parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined),
  };
}

function durableAttemptFromRow(row: DurableAttemptRow): DurableAttempt {
  return {
    id: row.id,
    actionId: row.action_id,
    attempt: row.attempt,
    state: row.state,
    leaseGeneration: row.lease_generation,
    error: row.error ?? undefined,
    startedAt: row.started_at ?? undefined,
    completedAt: row.completed_at ?? undefined,
    metadata: parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined),
  };
}

function durableCheckpointFromRow(row: DurableCheckpointRow): DurableCheckpoint {
  return {
    actionId: row.action_id,
    name: row.name,
    payload: parseJson<unknown>(row.payload_json, undefined),
    ownerAttemptId: row.owner_attempt_id ?? undefined,
    createdAt: row.created_at,
  };
}

function durableSignalFromRow(row: DurableSignalRow): DurableSignal {
  return {
    actionId: row.action_id,
    name: row.name,
    payload: parseJson<unknown>(row.payload_json, undefined),
    emittedAt: row.emitted_at,
  };
}

export interface CollaborationRecordRow {
  id: string;
  kind: CollaborationRecord["kind"];
  state: string;
  acceptance_state: string;
  title: string;
  summary: string | null;
  created_by_id: string;
  owner_id: string | null;
  next_move_owner_id: string | null;
  conversation_id: string | null;
  parent_id: string | null;
  priority: string | null;
  labels_json: string | null;
  relations_json: string | null;
  detail_json: string | null;
  created_at: number;
  updated_at: number;
}

export interface CollaborationEventRow {
  id: string;
  record_id: string;
  record_kind: string;
  kind: string;
  actor_id: string;
  summary: string | null;
  metadata_json: string | null;
  created_at: number;
}

interface EventRow {
  id: string;
  kind: string;
  actor_id: string;
  node_id: string | null;
  ts: number;
  payload_json: string;
}

interface ThreadEventRow {
  id: string;
  conversation_id: string;
  authority_node_id: string;
  seq: number;
  kind: ThreadEventKind;
  actor_id: string | null;
  ts: number;
  payload_json: string;
  notification_json: string | null;
}

interface ThreadCursorRow {
  conversation_id: string;
  authority_node_id: string;
  last_applied_seq: number;
  updated_at: number;
}

type ThreadEventInsert = {
  id: string;
  conversation: ConversationDefinition;
  kind: ThreadEventKind;
  actorId?: string;
  ts: number;
  payload: ThreadEventEnvelope["payload"];
  /** Compact pointer payload stored in `thread_events.payload_json` when full hydration comes from canonical tables. */
  storagePayload?: Record<string, unknown>;
  notification?: ThreadEventNotification;
};

export type ActivityItemKind =
  | "message_posted"
  | "agent_message"
  | "status_message"
  | "ask_opened"
  | "ask_working"
  | "ask_replied"
  | "ask_failed"
  | "handoff_sent"
  | "invocation_recorded"
  | "flight_updated"
  | "collaboration_event";

export type BoardClosedWorkQuery = {
  sinceMs: number;
  lifecycleId: string;
  defaultLifecycleId: string;
  otherLifecycleIds: readonly string[];
  includeDormant: boolean;
  defaultStationByState: { done: string; cancelled: string };
  validStations: readonly string[];
  station?: string;
  cursor?: { at: number; id: string };
  limit: number;
  perStation: boolean;
};

export type BoardClosedWorkPage = {
  stationCounts: Record<string, number>;
  records: WorkItemRecord[];
  hasMoreByStation: Record<string, boolean>;
};

export type ActivityItem = {
  id: string;
  kind: ActivityItemKind;
  ts: number;
  conversationId?: string;
  messageId?: string;
  invocationId?: string;
  flightId?: string;
  recordId?: string;
  actorId?: string;
  counterpartId?: string;
  agentId?: string;
  workspaceRoot?: string;
  sessionId?: string;
  title?: string;
  summary?: string;
  payload?: Record<string, unknown>;
};

interface ActivityItemRow {
  id: string;
  kind: ActivityItemKind;
  ts: number;
  conversation_id: string | null;
  message_id: string | null;
  invocation_id: string | null;
  flight_id: string | null;
  record_id: string | null;
  actor_id: string | null;
  counterpart_id: string | null;
  agent_id: string | null;
  workspace_root: string | null;
  session_id: string | null;
  title: string | null;
  summary: string | null;
  payload_json: string | null;
}

/**
 * Row→record mappers — the single source of truth for what the durable
 * tables project back into. `loadSnapshot` and the rotation verifier's
 * chunked `read*` lookups share them, and every output passes through
 * `canonicalRecord`, so the verifier can compare a stored row against the
 * journaled record field-for-field.
 */
function messageRecordFromRow(
  row: MessageRow,
  mentions: MessageMention[] | undefined,
  attachments: MessageAttachment[] | undefined,
): MessageRecord {
  return canonicalRecord("message", {
    id: row.id,
    conversationId: row.conversation_id,
    actorId: row.actor_id,
    originNodeId: row.origin_node_id,
    class: row.class,
    body: row.body,
    replyToMessageId: row.reply_to_message_id ?? undefined,
    threadConversationId: row.thread_conversation_id ?? undefined,
    mentions,
    attachments,
    speech: parseJson<MessageRecord["speech"]>(row.speech_json, undefined),
    audience: parseJson<MessageRecord["audience"]>(row.audience_json, undefined),
    visibility: row.visibility,
    policy: row.policy,
    createdAt: normalizeTimestampMs(row.created_at) ?? row.created_at,
    metadata: parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined),
  }) as MessageRecord;
}

function invocationRequestFromRow(row: InvocationRow): InvocationRequest {
  return canonicalRecord("invocation", {
    id: row.id,
    requesterId: row.requester_id,
    requesterNodeId: row.requester_node_id,
    targetAgentId: row.target_agent_id,
    targetNodeId: row.target_node_id ?? undefined,
    action: row.action,
    task: row.task,
    collaborationRecordId: row.collaboration_record_id ?? undefined,
    conversationId: row.conversation_id ?? undefined,
    messageId: row.message_id ?? undefined,
    context: parseJson<Record<string, unknown> | undefined>(row.context_json, undefined),
    execution: parseJson<InvocationRequest["execution"]>(row.execution_json, undefined),
    executionResolution: parseJson<InvocationRequest["executionResolution"]>(
      row.execution_resolution_json,
      undefined,
    ),
    origin: parseJson<InvocationRequest["origin"]>(row.origin_json, { source: "unknown" }),
    trace: parseJson<InvocationRequest["trace"]>(row.trace_json, undefined),
    ensureAwake: row.ensure_awake === 1,
    stream: row.stream === 1,
    timeoutMs: row.timeout_ms ?? undefined,
    labels: parseJson<string[] | undefined>(row.labels_json, undefined),
    metadata: parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined),
    createdAt: row.created_at,
  }) as InvocationRequest;
}

function flightRecordFromRow(row: FlightRow): FlightRecord {
  return projectFlightRecord(canonicalRecord("flight", {
    id: row.id,
    invocationId: row.invocation_id,
    requesterId: row.requester_id,
    targetAgentId: row.target_agent_id,
    state: row.state,
    summary: row.summary ?? undefined,
    output: row.output ?? undefined,
    error: row.error ?? undefined,
    labels: parseJson<string[] | undefined>(row.labels_json, undefined),
    metadata: parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined),
    startedAt: row.started_at ?? undefined,
    completedAt: row.completed_at ?? undefined,
  }) as FlightRecord);
}

/** The drizzle deliveries select shape — camelCase columns. */
interface DeliveryProjectionRow {
  id: string;
  messageId: string | null;
  invocationId: string | null;
  targetId: string;
  targetNodeId: string | null;
  targetKind: DeliveryIntent["targetKind"];
  transport: DeliveryIntent["transport"];
  reason: DeliveryIntent["reason"];
  policy: DeliveryIntent["policy"];
  status: DeliveryIntent["status"];
  bindingId: string | null;
  leaseOwner: string | null;
  leaseExpiresAt: number | null;
  metadataJson: string | null;
}

function deliveryIntentFromRow(row: DeliveryProjectionRow): DeliveryIntent {
  return canonicalRecord("delivery", {
    id: row.id,
    messageId: row.messageId ?? undefined,
    invocationId: row.invocationId ?? undefined,
    targetId: row.targetId,
    targetNodeId: row.targetNodeId ?? undefined,
    targetKind: row.targetKind,
    transport: row.transport,
    reason: row.reason,
    policy: row.policy,
    status: row.status,
    bindingId: row.bindingId ?? undefined,
    leaseOwner: row.leaseOwner ?? undefined,
    leaseExpiresAt: row.leaseExpiresAt ?? undefined,
    metadata: parseJson<Record<string, unknown> | undefined>(row.metadataJson, undefined),
  }) as DeliveryIntent;
}

interface DeliveryAttemptProjectionRow {
  id: string;
  deliveryId: string;
  attempt: number;
  status: DeliveryAttempt["status"];
  error: string | null;
  externalRef: string | null;
  createdAt: number;
  metadataJson: string | null;
}

function deliveryAttemptFromRow(row: DeliveryAttemptProjectionRow): DeliveryAttempt {
  return canonicalRecord("deliveryAttempt", {
    id: row.id,
    deliveryId: row.deliveryId,
    attempt: row.attempt,
    status: row.status,
    error: row.error ?? undefined,
    externalRef: row.externalRef ?? undefined,
    createdAt: row.createdAt,
    metadata: parseJson<Record<string, unknown> | undefined>(row.metadataJson, undefined),
  }) as DeliveryAttempt;
}

export function collaborationEventFromRow(row: CollaborationEventRow): CollaborationEvent {
  return canonicalRecord("collaborationEvent", {
    id: row.id,
    recordId: row.record_id,
    recordKind: row.record_kind as CollaborationEvent["recordKind"],
    kind: row.kind as CollaborationEvent["kind"],
    actorId: row.actor_id,
    summary: row.summary ?? undefined,
    metadata: parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined),
    at: row.created_at,
  }) as CollaborationEvent;
}

export function buildCollaborationRecord(row: CollaborationRecordRow): CollaborationRecord {
  const detail = parseJson<Record<string, unknown>>(row.detail_json, {});
  const base = {
    id: row.id,
    kind: row.kind,
    title: row.title,
    summary: row.summary ?? undefined,
    createdById: row.created_by_id,
    ownerId: row.owner_id ?? undefined,
    nextMoveOwnerId: row.next_move_owner_id ?? undefined,
    conversationId: row.conversation_id ?? undefined,
    parentId: row.parent_id ?? undefined,
    priority: (row.priority ?? undefined) as CollaborationPriority | undefined,
    labels: parseJson<string[] | undefined>(row.labels_json, undefined),
    relations: parseJson<CollaborationRelation[] | undefined>(row.relations_json, undefined),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    metadata: (detail as { metadata?: Record<string, unknown> }).metadata,
  };

  const acceptanceState = row.acceptance_state as CollaborationRecord["acceptanceState"];

  // Reconstruct the correct record kind — hardcoding "work_item" here would silently
  // rewrite persisted questions as work items on read (data corruption).
  if (row.kind === "question") {
    return {
      ...base,
      kind: "question",
      state: row.state as QuestionState,
      acceptanceState,
      askedById: detail.askedById as string | undefined,
      answeredById: detail.answeredById as string | undefined,
      answer: detail.answer as string | undefined,
      answeredAt: detail.answeredAt as number | undefined,
      closedAt: detail.closedAt as number | undefined,
    };
  }

  return {
    ...base,
    kind: "work_item",
    state: row.state as WorkItemState,
    acceptanceState,
    requestedById: detail.requestedById as string | undefined,
    waitingOn: detail.waitingOn as CollaborationWaitingOn | undefined,
    progress: detail.progress as CollaborationProgress | undefined,
    startedAt: detail.startedAt as number | undefined,
    reviewRequestedAt: detail.reviewRequestedAt as number | undefined,
    completedAt: detail.completedAt as number | undefined,
    externalContext: detail.externalContext as ExternalWorkContext | undefined,
    runContract: detail.runContract as RunContract | undefined,
  };
}

class ControlEventSerializationError extends Error {}

/**
 * One retention step walks the covering idx_thread_retention (ts,
 * conversation_id, seq, id) in index order from a resume cursor, so the
 * newest row of each conversation, which is always kept, is read once a cycle
 * instead of on every step. `deletable` is false for that kept row.
 */
const PRUNE_THREAD_EVENTS_SCAN = `SELECT t.ts, t.conversation_id, t.seq, t.id,
         t.seq < (SELECT MAX(t2.seq) FROM thread_events t2 WHERE t2.conversation_id = t.conversation_id) AS deletable
       FROM thread_events t INDEXED BY idx_thread_retention
       WHERE t.ts < ?1 %CURSOR%
       ORDER BY t.ts ASC, t.conversation_id ASC, t.seq ASC
       LIMIT ?2`;
export const PRUNE_THREAD_EVENTS_SCAN_SQL = PRUNE_THREAD_EVENTS_SCAN.replace("%CURSOR%", "");
export const PRUNE_THREAD_EVENTS_RESUME_SQL = PRUNE_THREAD_EVENTS_SCAN
  .replace("%CURSOR%", "AND (t.ts, t.conversation_id, t.seq) > (?3, ?4, ?5)");
type ThreadRetentionCursor = { ts: number; conversationId: string; seq: number };

/**
 * Legacy aux retention. Since Spine became the primary store, the aux
 * `deliveries`, `invocations`, `runtime_sessions` and
 * `runtime_session_aliases` tables are no longer written, so their aged rows
 * are dead weight. Each step walks
 * one table by rowid from a resume cursor: it reads at most `?2` rowids after
 * `?1`, then deletes only the eligible rows in that range. A row that is kept
 * is passed once a cycle, and every statement seeks an index.
 */
export const LEGACY_TERMINAL_DELIVERY_STATUSES = ["completed", "failed", "cancelled", "acknowledged"] as const;
export const LEGACY_TERMINAL_FLIGHT_STATES = ["completed", "failed", "cancelled"] as const;
const quotedList = (values: readonly string[]) => values.map((value) => `'${value}'`).join(", ");
const TERMINAL_DELIVERY = quotedList(LEGACY_TERMINAL_DELIVERY_STATUSES);
const TERMINAL_FLIGHT = quotedList(LEGACY_TERMINAL_FLIGHT_STATES);
export type LegacyRetentionTable = "deliveries" | "invocations" | "runtime_session_aliases" | "runtime_sessions";
/** Walk order: a session goes after its aliases, an invocation after its deliveries. */
export const LEGACY_RETENTION_TABLES: readonly LegacyRetentionTable[] = [
  "deliveries", "invocations", "runtime_session_aliases", "runtime_sessions",
];
/** The last rowid and row count of the next page of up to ?2 rowids after ?1. */
export function legacyRetentionPageSql(table: LegacyRetentionTable): string {
  return `SELECT MAX(rid) AS last, COUNT(*) AS n FROM (SELECT rowid AS rid FROM ${table} WHERE rowid > ?1 ORDER BY rowid ASC LIMIT ?2)`;
}
/** Attempts of the terminal deliveries in (?1, ?2] created before ?3. */
export const PRUNE_LEGACY_DELIVERY_ATTEMPTS_SQL = `DELETE FROM delivery_attempts WHERE delivery_id IN (
  SELECT id FROM deliveries NOT INDEXED WHERE rowid > ?1 AND rowid <= ?2 AND created_at < ?3 AND status IN (${TERMINAL_DELIVERY}))`;
/**
 * Terminal deliveries in (?1, ?2] created before ?3. Open deliveries always
 * stay. NOT INDEXED keeps the planner on the rowid range: the status index
 * would visit every failed delivery in the table.
 */
export const PRUNE_LEGACY_DELIVERIES_SQL = `DELETE FROM deliveries NOT INDEXED
  WHERE rowid > ?1 AND rowid <= ?2 AND created_at < ?3 AND status IN (${TERMINAL_DELIVERY})`;
/**
 * With Spine primary, nothing reads or settles an aux delivery again, so an
 * aged one still `pending` can never be delivered. It goes too, unless it is
 * leased or a flight of its invocation is open. The message it named stays.
 */
const SUPERSEDED_DELIVERY = `rowid > ?1 AND rowid <= ?2 AND created_at < ?3 AND (status IN (${TERMINAL_DELIVERY})
    OR (status = 'pending' AND lease_owner IS NULL AND NOT EXISTS (SELECT 1 FROM flights AS f
      WHERE f.invocation_id = deliveries.invocation_id AND f.state NOT IN (${TERMINAL_FLIGHT}))))`;
export const PRUNE_SUPERSEDED_DELIVERY_ATTEMPTS_SQL =
  `DELETE FROM delivery_attempts WHERE delivery_id IN (SELECT id FROM deliveries NOT INDEXED WHERE ${SUPERSEDED_DELIVERY})`;
export const PRUNE_SUPERSEDED_DELIVERIES_SQL = `DELETE FROM deliveries NOT INDEXED WHERE ${SUPERSEDED_DELIVERY}`;
/**
 * Terminal invocations in (?1, ?2] created before ?3. An invocation stays
 * while any of its flights, deliveries or dispatch jobs is still open, while
 * its work record is open or unknown, and while a history anchor names it.
 */
export const PRUNE_LEGACY_INVOCATIONS_SQL = `DELETE FROM invocations
  WHERE rowid > ?1 AND rowid <= ?2 AND created_at < ?3 AND state IN (${TERMINAL_FLIGHT})
    AND NOT EXISTS (SELECT 1 FROM flights AS f WHERE f.invocation_id = invocations.id AND f.state NOT IN (${TERMINAL_FLIGHT}))
    AND NOT EXISTS (SELECT 1 FROM deliveries AS d WHERE d.invocation_id = invocations.id AND d.status NOT IN (${TERMINAL_DELIVERY}))
    AND NOT EXISTS (SELECT 1 FROM invocation_dispatch_jobs AS j WHERE j.invocation_id = invocations.id
      AND j.status NOT IN ('completed', 'failed', 'cancelled', 'abandoned'))
    AND NOT EXISTS (SELECT 1 FROM broker_history_anchors AS h WHERE h.kind = 'invocation' AND h.id = invocations.id)
    AND (collaboration_record_id IS NULL OR EXISTS (SELECT 1 FROM collaboration_records AS c
      WHERE c.id = invocations.collaboration_record_id AND c.state IN ('done', 'cancelled')))`;
/** Runtime session aliases in (?1, ?2] that expired at or before ?3. */
export const PRUNE_EXPIRED_SESSION_ALIASES_SQL = `DELETE FROM runtime_session_aliases
  WHERE rowid > ?1 AND rowid <= ?2 AND expires_at IS NOT NULL AND expires_at <= ?3`;
/** Runtime sessions in (?1, ?2] that expired at or before ?3 and have no alias left. */
export const PRUNE_EXPIRED_RUNTIME_SESSIONS_SQL = `DELETE FROM runtime_sessions
  WHERE rowid > ?1 AND rowid <= ?2 AND expires_at IS NOT NULL AND expires_at <= ?3
    AND NOT EXISTS (SELECT 1 FROM runtime_session_aliases AS a WHERE a.session_id = runtime_sessions.id)`;
/**
 * The same, and with Spine primary also those that never got an expiry and
 * were last seen at or before ?4. Only the endpoint projection sets an expiry,
 * and it no longer runs, so these would otherwise stay for good.
 */
export const PRUNE_SUPERSEDED_SESSION_ALIASES_SQL = `DELETE FROM runtime_session_aliases
  WHERE rowid > ?1 AND rowid <= ?2 AND (expires_at <= ?3 OR (expires_at IS NULL AND last_seen_at <= ?4))`;
export const PRUNE_SUPERSEDED_RUNTIME_SESSIONS_SQL = `DELETE FROM runtime_sessions
  WHERE rowid > ?1 AND rowid <= ?2 AND (expires_at <= ?3 OR (expires_at IS NULL AND last_seen_at <= ?4))
    AND NOT EXISTS (SELECT 1 FROM runtime_session_aliases AS a WHERE a.session_id = runtime_sessions.id)`;
/** Most rowids one legacy retention step reads. */
export const LEGACY_RETENTION_MAX_BATCH = 2_000;
/** After a table's walk reaches its end, the next walk waits this long. */
export const LEGACY_RETENTION_CYCLE_MS = 60 * 60_000;
export type LegacyRetentionStep = {
  table: LegacyRetentionTable;
  /** Rows read in this step; the caller's slice budget. */
  examined: number;
  deleted: number;
  /** True when the walk reached the end of the table. */
  cycleComplete: boolean;
};

export type LegacyRetentionStepOptions = {
  table: LegacyRetentionTable;
  /** Deliveries and invocations created before this are aged. */
  cutoff: number;
  /** Sessions and aliases expire by their own `expires_at`, compared with this. */
  now?: number;
  maxRows?: number;
  /** True when Spine is primary, so rows no writer can settle or expire also age out. */
  superseded?: boolean;
};
export type LegacyRetentionCursors = Map<LegacyRetentionTable, { after: number; restartAt: number }>;

/**
 * One bounded step of legacy aux retention for `table`. It reads at most
 * `maxRows` rowids from the table's resume cursor and deletes the eligible
 * rows among them, in one transaction of a page read and at most two
 * deletes. When a walk reaches the end of the table, the next one starts
 * after LEGACY_RETENTION_CYCLE_MS.
 */
export function runLegacyRetentionStep(
  db: ControlPlaneSqliteDatabase,
  cursors: LegacyRetentionCursors,
  options: LegacyRetentionStepOptions,
): LegacyRetentionStep {
  const { table } = options;
  const now = options.now ?? currentTimestampMs();
  const idle: LegacyRetentionStep = { table, examined: 0, deleted: 0, cycleComplete: true };
  if (!Number.isFinite(options.cutoff) || options.cutoff <= 0) return idle;
  const cursor = cursors.get(table) ?? { after: 0, restartAt: 0 };
  if (cursor.after === 0 && now < cursor.restartAt) return idle;
  const maxRows = Math.max(1, Math.min(LEGACY_RETENTION_MAX_BATCH, Math.floor(options.maxRows ?? 500)));
  const { superseded = false } = options;
  const unexpiredCutoff = now - RUNTIME_SESSION_RETENTION_MS;
  const [statements, ages] = ({
    deliveries: [superseded
      ? [PRUNE_SUPERSEDED_DELIVERY_ATTEMPTS_SQL, PRUNE_SUPERSEDED_DELIVERIES_SQL]
      : [PRUNE_LEGACY_DELIVERY_ATTEMPTS_SQL, PRUNE_LEGACY_DELIVERIES_SQL], [options.cutoff]],
    invocations: [[PRUNE_LEGACY_INVOCATIONS_SQL], [options.cutoff]],
    runtime_session_aliases: superseded
      ? [[PRUNE_SUPERSEDED_SESSION_ALIASES_SQL], [now, unexpiredCutoff]]
      : [[PRUNE_EXPIRED_SESSION_ALIASES_SQL], [now]],
    runtime_sessions: superseded
      ? [[PRUNE_SUPERSEDED_RUNTIME_SESSIONS_SQL], [now, unexpiredCutoff]]
      : [[PRUNE_EXPIRED_RUNTIME_SESSIONS_SQL], [now]],
  } satisfies Record<LegacyRetentionTable, [string[], number[]]>)[table];
  return (db as SQLiteTransactionalDatabase).transaction((): LegacyRetentionStep => {
    // all(), not get(): the aggregate is one row either way.
    const [page] = db.query<{ last: number | null; n: number }>(legacyRetentionPageSql(table)).all(cursor.after, maxRows);
    const examined = page?.n ?? 0;
    let deleted = 0;
    if (examined > 0 && page?.last != null) {
      for (const sql of statements) {
        const result = db.query(sql).run(cursor.after, page.last, ...ages) as { changes?: number };
        // The last statement deletes the table's own rows; earlier ones clear their children.
        if (sql === statements.at(-1)) deleted = Number(result.changes ?? 0);
      }
    }
    const cycleComplete = examined < maxRows || page?.last == null;
    cursors.set(table, cycleComplete
      ? { after: 0, restartAt: now + LEGACY_RETENTION_CYCLE_MS }
      : { after: page!.last!, restartAt: 0 });
    return { table, examined, deleted, cycleComplete };
  })();
}

/** Thread snapshots read one conversation through its indexes, never whole tables. */
export const THREAD_SNAPSHOT_MESSAGES_SQL = `SELECT * FROM messages
  WHERE conversation_id = ?1 ORDER BY created_at ASC, rowid ASC`;
export const THREAD_SNAPSHOT_COLLABORATION_SQL = `SELECT * FROM collaboration_records
  WHERE conversation_id = ?1 ORDER BY updated_at ASC, id ASC`;

/** Only absence is legacy. An unreadable migration state must fail closed. */
export function workMigrationPhase(db: ControlPlaneSqliteDatabase): string | null {
  try {
    return db.query<{ phase: string }>("SELECT phase FROM work_migration WHERE singleton = 1").get()?.phase ?? null;
  } catch (error) {
    if (/no such table: (?:main\.)?work_migration\b/i.test(String(error))) return null;
    throw error;
  }
}

export function spineWorkRecord(db: ControlPlaneSqliteDatabase, id: string) {
  const work = readWorkRow(db, id);
  return work ? decodeWorkRead(work).record : undefined;
}

/** A page of Spine work records in two statements (rows, then edges), in the page's order. */
export function spineWorkRecords(db: ControlPlaneSqliteDatabase, ids: readonly string[]): WorkItemRecord[] {
  const rows = readWorkRows(db, ids);
  return ids.flatMap(id => {
    const row = rows.get(id);
    return row ? [decodeWorkRead(row).record as WorkItemRecord] : [];
  });
}

function runBoardClosedWorkQuery(
  db: ControlPlaneSqliteDatabase,
  useSpine: boolean,
  query: BoardClosedWorkQuery,
  hydrateAux?: (ids: readonly string[]) => WorkItemRecord[],
): BoardClosedWorkPage {
  const table = useSpine ? "work" : "collaboration_records";
  const stateCol = useSpine ? "status" : "state";
  const jsonCol = useSpine ? "data_json" : "detail_json";
  const kindClause = useSpine ? [] : ["kind = 'work_item'"];
  const validSet = new Set(query.validStations);
  const normalizeStation = (rawStation: string | null, state: string): string => {
    if (rawStation && validSet.has(rawStation)) return rawStation;
    return state === "cancelled" ? query.defaultStationByState.cancelled : query.defaultStationByState.done;
  };

  const baseWhere: string[] = [...kindClause, `${stateCol} IN ('done', 'cancelled')`];
  const baseValues: Array<string | number> = [];
  const push = (val: string | number) => {
    baseValues.push(val);
    return `?${baseValues.length}`;
  };

  const sinceSlot = push(query.sinceMs);
  baseWhere.push(`updated_at >= ${sinceSlot}`);

  const lcExpr = `coalesce(json_extract(${jsonCol}, '$.metadata.workPlacement.lifecycleId'), json_extract(${jsonCol}, '$.metadata.workLifecycleId'))`;
  if (query.lifecycleId !== query.defaultLifecycleId) {
    const lcSlot = push(query.lifecycleId);
    baseWhere.push(`${lcExpr} = ${lcSlot}`);
  } else if (query.otherLifecycleIds.length > 0) {
    const otherSlots = query.otherLifecycleIds.map(id => push(id)).join(", ");
    baseWhere.push(`(${lcExpr} IS NULL OR ${lcExpr} NOT IN (${otherSlots}))`);
  }

  if (!query.includeDormant) {
    baseWhere.push(`typeof(json_extract(${jsonCol}, '$.metadata.dormantAt')) NOT IN ('integer', 'real')`);
  }

  const stationExpr = `json_extract(${jsonCol}, '$.metadata.workPlacement.station')`;
  const whereSql = baseWhere.join(" AND ");
  const countRows = queryAllDynamic<{ raw_station: string | null; st: string; n: number }>(
    db,
    `SELECT ${stationExpr} AS raw_station, ${stateCol} AS st, COUNT(*) AS n FROM ${table} WHERE ${whereSql} GROUP BY raw_station, st`,
    baseValues,
  );

  const stationCounts: Record<string, number> = {};
  for (const row of countRows) {
    const station = normalizeStation(row.raw_station, row.st);
    stationCounts[station] = (stationCounts[station] ?? 0) + row.n;
  }

  const hasMoreByStation: Record<string, boolean> = {};
  if (query.limit <= 0) {
    return { stationCounts, records: [], hasMoreByStation };
  }

  const validList = [...validSet];
  const stationFilterFor = (targetStation: string, values: Array<string | number>): string => {
    const add = (val: string | number) => {
      values.push(val);
      return `?${values.length}`;
    };
    const targetSlot = add(targetStation);
    const fallbackStates: string[] = [];
    if (query.defaultStationByState.done === targetStation) fallbackStates.push("done");
    if (query.defaultStationByState.cancelled === targetStation) fallbackStates.push("cancelled");
    if (fallbackStates.length === 0) {
      return `${stationExpr} = ${targetSlot}`;
    }
    const stateSlots = fallbackStates.map(s => add(s)).join(", ");
    const validSlots = validList.map(s => add(s)).join(", ");
    return `(${stationExpr} = ${targetSlot} OR ((${stationExpr} IS NULL OR ${stationExpr} NOT IN (${validSlots})) AND ${stateCol} IN (${stateSlots})))`;
  };

  const collectedIds: string[] = [];
  const seenIds = new Set<string>();
  const fetchPageIds = (stationFilter: string | undefined, pageLimit: number): { ids: string[]; hasMore: boolean } => {
    const values = [...baseValues];
    const filters = [...baseWhere];
    if (stationFilter) {
      filters.push(stationFilterFor(stationFilter, values));
    }
    if (query.cursor) {
      const atSlot1 = values.push(query.cursor.at);
      const atSlot2 = values.push(query.cursor.at);
      const idSlot = values.push(query.cursor.id);
      filters.push(`(updated_at < ?${atSlot1} OR (updated_at = ?${atSlot2} AND id > ?${idSlot}))`);
    }
    const limSlot = values.push(pageLimit + 1);
    const rows = queryAllDynamic<{ id: string }>(
      db,
      `SELECT id FROM ${table} WHERE ${filters.join(" AND ")} ORDER BY updated_at DESC, id ASC LIMIT ?${limSlot}`,
      values,
    );
    const hasMore = rows.length > pageLimit;
    return { ids: rows.slice(0, pageLimit).map(r => r.id), hasMore };
  };

  if (query.perStation) {
    const stations = query.station
      ? (stationCounts[query.station] ? [query.station] : [])
      : Object.keys(stationCounts).filter(s => (stationCounts[s] ?? 0) > 0);
    for (const st of stations) {
      const { ids, hasMore } = fetchPageIds(st, query.limit);
      hasMoreByStation[st] = hasMore;
      for (const id of ids) {
        if (!seenIds.has(id)) {
          seenIds.add(id);
          collectedIds.push(id);
        }
      }
    }
  } else {
    const { ids } = fetchPageIds(query.station, query.limit);
    for (const id of ids) {
      if (!seenIds.has(id)) {
        seenIds.add(id);
        collectedIds.push(id);
      }
    }
  }

  if (collectedIds.length === 0) {
    return { stationCounts, records: [], hasMoreByStation };
  }
  const records = useSpine
    ? spineWorkRecords(db, collectedIds)
    : (hydrateAux ? hydrateAux(collectedIds) : []);
  return { stationCounts, records, hasMoreByStation };
}

const DISPATCH_JOB_TERMINAL = "status IN ('completed', 'failed', 'cancelled', 'abandoned')";
/** Aged terminal dispatch jobs, oldest first, on idx_invocation_dispatch_jobs_terminal. */
/** Live dispatch jobs, oldest first, on the partial idx_invocation_dispatch_jobs_recoverable. */
export const RECOVERABLE_DISPATCH_JOBS_SQL = `SELECT payload_json FROM invocation_dispatch_jobs
  WHERE status NOT IN ('completed', 'failed', 'cancelled', 'abandoned')
  ORDER BY updated_at ASC, id ASC LIMIT ?1`;
export const PRUNE_DISPATCH_JOBS_SCAN_SQL = `SELECT id, updated_at, payload_json FROM invocation_dispatch_jobs
  WHERE ${DISPATCH_JOB_TERMINAL} AND updated_at < ?1 ORDER BY updated_at, id LIMIT ?2`;
export const PRUNE_DISPATCH_JOBS_RESUME_SQL = `SELECT id, updated_at, payload_json FROM invocation_dispatch_jobs
  WHERE ${DISPATCH_JOB_TERMINAL} AND updated_at < ?1 AND updated_at >= ?2 AND (updated_at, id) > (?2, ?3)
  ORDER BY updated_at, id LIMIT ?4`;
export const SPINE_WORK_COUNT = "SELECT work_count AS n FROM store_meta WHERE singleton = 1";
// Separate seeks: a single OR can make SQLite walk an entire partial index.
export const OPEN_WORK_REFERENCE = ["createdById", "ownerId", "nextMoveOwnerId", "requestedById", "waitingOn.targetId"]
  .map(field => `SELECT 1 FROM work WHERE status NOT IN ('done','cancelled')
    AND json_extract(data_json,'$.${field}') = ?1`
    + (field === "waitingOn.targetId" ? " AND json_extract(data_json,'$.waitingOn.kind') = 'actor'" : ""))
  .join(" UNION ALL ") + " LIMIT 1";

export function spineWorkReferencesActor(reader: SpineReaderPool, id: string): boolean {
  return reader.readInternal(db => workMigrationPhase(db) === "spine_authoritative"
    && Boolean(db.query(OPEN_WORK_REFERENCE).get(id)));
}

type WorkWritePurpose = "reverse-mirror" | "rollback";

function mergePage<T extends { id: string }>(rows: T[], time: (row: T) => number, ascending: boolean, limit: number): T[] {
  const direction = ascending ? 1 : -1;
  rows.sort((a, b) => direction * (time(a) - time(b) || Buffer.compare(Buffer.from(a.id), Buffer.from(b.id))));
  return limit < 0 ? rows : rows.slice(0, limit);
}

export class SQLiteControlPlaneStore {
  shrinkMemory(): void { this.db.exec("PRAGMA shrink_memory"); }

  private readonly db: ControlPlaneSqliteDatabase;
  private readDb: ControlPlaneSqliteDatabase;
  private readonly drizzleDb: ReturnType<typeof openControlPlaneDrizzle>;
  private readonly drizzleReadDb: ReturnType<typeof openControlPlaneDrizzle>;
  private readonly persistEventsBatch: (events: ControlEvent[]) => void;
  private pendingEvents: ControlEvent[] = [];
  private flushPendingEventsTimer: ReturnType<typeof setTimeout> | null = null;
  private conversationsApi: ConversationsApi | null = null;
  private closed = false;
  private lastQuotaHistoryPruneAt = 0;
  private threadRetentionCursor: ThreadRetentionCursor | null = null;
  private dispatchJobRetentionCursor: { updatedAt: number; id: string } | null = null;
  private readonly legacyRetentionCursors: LegacyRetentionCursors = new Map();
  private readonly auxPayloadCursors: AuxPayloadCursors = new Map();
  private readonly auxRegistryCursors: AuxRegistryCursors = new Map();
  /** True when core entities live in Spine and this file is auxiliary. */
  private spinePrimary = false;

  private workReader?: SpineReaderPool;

  bindWorkAuthority(reader: SpineReaderPool): void {
    this.workReader = reader;
  }

  assertAuxWorkWritable(purpose?: WorkWritePurpose): void {
    if (purpose === "reverse-mirror" || purpose === "rollback") return;
    if (this.workReader?.readInternal(workMigrationPhase) === "spine_authoritative") {
      throw new Error("Spine is authoritative for work; use work.commit instead of writing aux.");
    }
  }

  constructor(dbPath: string, options?: { auxOnly?: boolean }) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = openControlPlaneSqliteDatabase(dbPath, { create: true });
    configureControlPlaneDatabase(this.db);
    migrateControlPlaneDatabaseSchema(this.db);
    // PRUNE_THREAD_EVENTS_* name this index with INDEXED BY, so it must exist
    // even when an older build's database skipped the migration.
    this.db.exec(`CREATE INDEX IF NOT EXISTS idx_thread_retention ON thread_events(ts, conversation_id, seq, id);
      CREATE INDEX IF NOT EXISTS idx_question_event_recent ON collaboration_events(created_at DESC, id DESC)
        WHERE record_kind = 'question';
      CREATE INDEX IF NOT EXISTS idx_question_event_history ON collaboration_events(record_id, created_at DESC, id DESC)
        WHERE record_kind = 'question';`);
    if (options?.auxOnly) {
      this.spinePrimary = true;
      this.db.exec("PRAGMA foreign_keys = OFF;");
    }
    // Also a managed migration; kept here so an aux-only store gets the indexes too.
    this.db.exec(INVOCATION_DISPATCH_JOBS_SQLITE_SCHEMA);
    this.readDb = openControlPlaneSqliteDatabase(dbPath, { readonly: true });
    this.readDb.exec("PRAGMA busy_timeout = 5000;");
    this.readDb.exec("PRAGMA query_only = ON;");
    this.drizzleDb = openControlPlaneDrizzle(this.db);
    this.drizzleReadDb = openControlPlaneDrizzle(this.readDb);
    this.persistEventsBatch = (this.db as SQLiteTransactionalDatabase).transaction((events: ControlEvent[]) => {
      for (const event of events) this.recordEventDurably(event);
    });
    optimizeSqliteStatistics(this.db, "open");
  }

  /** Refresh planner statistics from periodic storage maintenance. */
  optimizeStatistics(): boolean {
    return !this.closed && optimizeSqliteStatistics(this.db, "maintenance");
  }

  /**
   * Disable cross-table foreign key checks when core entities (nodes, actors,
   * conversations, messages, invocations, flights, deliveries) live in Spine
   * (`spine.sqlite`) and this database serves auxiliary operational tables only.
   */
  enableAuxMode(): void {
    if (!this.closed) {
      this.spinePrimary = true;
      this.db.exec("PRAGMA foreign_keys = OFF;");
    }
  }

  /**
   * Ensure the internal generation-scoped ownership table exists so aux
   * migration records ownership atomically inside the same SQLite transaction
   * as every migrated aux write (zero crash window between aux and Spine).
   */
  ensureLegacyMigrationAuxOwnershipTable(): void {
    if (this.closed) return;
    this.db.exec(
      `CREATE TABLE IF NOT EXISTS _legacy_migration_aux_ownership (
        generation_id TEXT NOT NULL,
        aux_key TEXT NOT NULL,
        PRIMARY KEY (generation_id, aux_key)
      );`,
    );
  }

  clearLegacyMigrationAuxOwnership(generationId: string): void {
    if (this.closed) return;
    this.ensureLegacyMigrationAuxOwnershipTable();
    this.db.query("DELETE FROM _legacy_migration_aux_ownership WHERE generation_id = ?1").run(generationId);
  }

  /**
   * Apply a legacy journal aux entry during one-shot migration without ever
   * downgrading newer or terminal live rows that preexisted before this migration
   * generation, while allowing ordered subsequent journal updates to rows owned
   * by this generation (persisted atomically in `_legacy_migration_aux_ownership`
   * within the same SQLite transaction).
   */
  applyMigratedAuxEntry(entry: BrokerJournalEntry, generationId?: string): boolean {
    const TERMINAL_DISPATCH_STATES = new Set(["completed", "failed", "cancelled", "abandoned"]);
    const TERMINAL_ACTION_STATES = new Set(["completed", "failed", "cancelled"]);

    const isOwned = (auxKey: string): boolean => {
      if (!generationId) return false;
      return Boolean(
        queryGet<{ ok: number }, [string, string]>(
          this.db,
          "SELECT 1 AS ok FROM _legacy_migration_aux_ownership WHERE generation_id = ?1 AND aux_key = ?2",
          generationId,
          auxKey,
        ),
      );
    };

    const markOwned = (auxKey: string): void => {
      if (!generationId) return;
      this.db.query(
        "INSERT OR IGNORE INTO _legacy_migration_aux_ownership (generation_id, aux_key) VALUES (?1, ?2)",
      ).run(generationId, auxKey);
    };

    switch (entry.kind) {
      case "binding.upsert": {
        const key = `binding:${entry.binding.id}`;
        const existing = queryGet<{ id: string }, [string]>(
          this.db,
          "SELECT id FROM bindings WHERE id = ?1",
          entry.binding.id,
        );
        if (existing && !isOwned(key)) return false;
        this.upsertBinding(entry.binding);
        markOwned(key);
        return true;
      }
      case "collaboration.record": {
        const key = `collab_record:${entry.record.id}`;
        const existing = queryGet<{ updated_at: number }, [string]>(
          this.db,
          "SELECT updated_at FROM collaboration_records WHERE id = ?1",
          entry.record.id,
        );
        if (existing) {
          const owned = isOwned(key);
          const incomingUpdatedAt = writeTimestampMs(entry.record.updatedAt);
          const existingUpdatedAt = writeTimestampMs(existing.updated_at);
          if (!owned && existingUpdatedAt >= incomingUpdatedAt) return false;
          if (owned && existingUpdatedAt > incomingUpdatedAt) return false;
        }
        this.recordCollaborationRecord(entry.record);
        markOwned(key);
        return true;
      }
      case "collaboration.event.record": {
        const key = `collab_event:${entry.event.id}`;
        const existing = queryGet<{ id: string }, [string]>(
          this.db,
          "SELECT id FROM collaboration_events WHERE id = ?1",
          entry.event.id,
        );
        if (existing && !isOwned(key)) return false;
        this.recordCollaborationEvent(entry.event);
        markOwned(key);
        return true;
      }
      case "delivery.attempt.record": {
        const key = `delivery_attempt:${entry.attempt.id}`;
        const existing = queryGet<{ id: string }, [string]>(
          this.db,
          "SELECT id FROM delivery_attempts WHERE id = ?1",
          entry.attempt.id,
        );
        if (existing && !isOwned(key)) return false;
        this.recordDeliveryAttempt(entry.attempt);
        markOwned(key);
        return true;
      }
      case "durable.action.record": {
        const key = `durable_action:${entry.action.id}`;
        const existing = queryGet<{ state: string; updated_at: number }, [string]>(
          this.db,
          "SELECT state, updated_at FROM durable_actions WHERE id = ?1",
          entry.action.id,
        );
        if (existing) {
          const owned = isOwned(key);
          if (TERMINAL_ACTION_STATES.has(existing.state) && !TERMINAL_ACTION_STATES.has(entry.action.state)) {
            return false;
          }
          const incomingUpdatedAt = writeTimestampMs(entry.action.updatedAt);
          const existingUpdatedAt = writeTimestampMs(existing.updated_at);
          if (!owned && existingUpdatedAt >= incomingUpdatedAt) return false;
          if (owned && existingUpdatedAt > incomingUpdatedAt) return false;
        }
        this.recordDurableAction(entry.action);
        markOwned(key);
        return true;
      }
      case "durable.action.heartbeat": {
        const key = `durable_action:${entry.input.actionId}`;
        const existing = queryGet<
          { state: string; lease_generation: number; updated_at: number; lease_expires_at: number | null },
          [string]
        >(
          this.db,
          "SELECT state, lease_generation, updated_at, lease_expires_at FROM durable_actions WHERE id = ?1",
          entry.input.actionId,
        );
        if (!existing) return false;
        const heartbeatAt = writeTimestampMs(entry.input.heartbeatAt);
        const incomingExpiresAt = heartbeatAt + entry.input.leaseMs;
        const existingUpdatedAt = writeTimestampMs(existing.updated_at);
        const existingExpiresAt = writeTimestampMs(existing.lease_expires_at);
        if (TERMINAL_ACTION_STATES.has(existing.state)) return false;
        if (existing.lease_generation > entry.input.generation) return false;
        const owned = isOwned(key);
        if (existingUpdatedAt > heartbeatAt) return false;
        if (!owned && existingUpdatedAt === heartbeatAt) return false;
        if (existingExpiresAt !== null && existingExpiresAt > incomingExpiresAt) return false;
        if (!owned && existingExpiresAt !== null && existingExpiresAt >= incomingExpiresAt) return false;
        const updated = this.heartbeatDurableAction(entry.input) !== null;
        if (updated) markOwned(key);
        return updated;
      }
      case "durable.attempt.record": {
        const key = `durable_attempt:${entry.attempt.id}`;
        const existing = queryGet<{ id: string }, [string]>(
          this.db,
          "SELECT id FROM durable_attempts WHERE id = ?1",
          entry.attempt.id,
        );
        if (existing && !isOwned(key)) return false;
        this.recordDurableAttempt(entry.attempt);
        markOwned(key);
        return true;
      }
      case "durable.checkpoint.record": {
        const key = `durable_checkpoint:${entry.checkpoint.actionId}\u0000${entry.checkpoint.name}`;
        const existing = queryGet<{ name: string }, [string, string]>(
          this.db,
          "SELECT name FROM durable_checkpoints WHERE action_id = ?1 AND name = ?2",
          entry.checkpoint.actionId,
          entry.checkpoint.name,
        );
        if (existing && !isOwned(key)) return false;
        this.commitDurableCheckpoint(entry.checkpoint);
        markOwned(key);
        return true;
      }
      case "durable.signal.record": {
        const key = `durable_signal:${entry.signal.actionId}\u0000${entry.signal.name}`;
        const existing = queryGet<{ name: string }, [string, string]>(
          this.db,
          "SELECT name FROM durable_signals WHERE action_id = ?1 AND name = ?2",
          entry.signal.actionId,
          entry.signal.name,
        );
        if (existing && !isOwned(key)) return false;
        this.emitDurableSignal(entry.signal);
        markOwned(key);
        return true;
      }
      case "invocation.dispatch_job.record": {
        const key = `dispatch_job:${entry.job.id}`;
        const existing = queryGet<{ status: string; updated_at: number }, [string]>(
          this.db,
          "SELECT status, updated_at FROM invocation_dispatch_jobs WHERE id = ?1",
          entry.job.id,
        );
        const incomingUpdatedAt = writeTimestampMs(entry.job.updatedAt ?? entry.job.createdAt ?? 0);
        if (existing) {
          const owned = isOwned(key);
          if (TERMINAL_DISPATCH_STATES.has(existing.status) && !TERMINAL_DISPATCH_STATES.has(entry.job.state)) {
            return false;
          }
          const existingUpdatedAt = writeTimestampMs(existing.updated_at);
          if (!owned && existingUpdatedAt >= incomingUpdatedAt) return false;
          if (owned && existingUpdatedAt > incomingUpdatedAt) return false;
        }
        this.upsertInvocationDispatchJob(entry.job);
        markOwned(key);
        return true;
      }
      case "scout.dispatch.record": {
        const key = `scout_dispatch:${entry.dispatch.id}`;
        const existing = queryGet<{ id: string }, [string]>(
          this.db,
          "SELECT id FROM scout_dispatches WHERE id = ?1",
          entry.dispatch.id,
        );
        if (existing && !isOwned(key)) return false;
        this.recordScoutDispatch(entry.dispatch);
        markOwned(key);
        return true;
      }
      default:
        return false;
    }
  }

  get isClosed(): boolean {
    return this.closed;
  }

  listRuntimeSessions(options: {
    agentId?: string;
    endpointId?: string;
    sessionId?: string;
    includeExpired?: boolean;
    now?: number;
    limit?: number;
  } = {}): RuntimeSessionIndexRecord[] {
    const predicates: string[] = [];
    const params: SQLiteBinding[] = [];
    if (options.agentId) {
      predicates.push("agent_id = ?");
      params.push(options.agentId);
    }
    if (options.endpointId) {
      predicates.push("endpoint_id = ?");
      params.push(options.endpointId);
    }
    if (options.sessionId) {
      predicates.push("id = ?");
      params.push(options.sessionId);
    }
    if (!options.includeExpired) {
      predicates.push("(expires_at IS NULL OR expires_at > ?)");
      params.push(options.now ?? currentTimestampMs());
    }
    const limit = normalizedListLimit(options.limit, 100, 1000);
    params.push(limit);
    const where = predicates.length ? `WHERE ${predicates.join(" AND ")}` : "";
    return queryAllDynamic<RuntimeSessionRow>(
      this.readDb,
      `SELECT *
       FROM runtime_sessions
       ${where}
       ORDER BY last_seen_at DESC, updated_at DESC, id ASC
       LIMIT ?`,
      params,
    ).map(runtimeSessionFromRow);
  }

  listRuntimeSessionAliases(options: {
    alias?: string;
    sessionId?: string;
    includeExpired?: boolean;
    now?: number;
    limit?: number;
  } = {}): RuntimeSessionAliasRecord[] {
    const predicates: string[] = [];
    const params: SQLiteBinding[] = [];
    if (options.alias) {
      predicates.push("alias = ?");
      params.push(options.alias);
    }
    if (options.sessionId) {
      predicates.push("session_id = ?");
      params.push(options.sessionId);
    }
    if (!options.includeExpired) {
      predicates.push("(expires_at IS NULL OR expires_at > ?)");
      params.push(options.now ?? currentTimestampMs());
    }
    const limit = normalizedListLimit(options.limit, 100, 1000);
    params.push(limit);
    const where = predicates.length ? `WHERE ${predicates.join(" AND ")}` : "";
    return queryAllDynamic<RuntimeSessionAliasRow>(
      this.readDb,
      `SELECT *
       FROM runtime_session_aliases
       ${where}
       ORDER BY last_seen_at DESC, alias ASC, session_id ASC
       LIMIT ?`,
      params,
    ).map(runtimeSessionAliasFromRow);
  }

  resolveRuntimeSessionAlias(alias: string, options: {
    includeExpired?: boolean;
    now?: number;
    limit?: number;
  } = {}): RuntimeSessionIndexRecord[] {
    const trimmedAlias = alias.trim();
    if (!trimmedAlias) {
      return [];
    }
    const predicates = ["a.alias = ?"];
    const params: SQLiteBinding[] = [trimmedAlias];
    if (!options.includeExpired) {
      const now = options.now ?? currentTimestampMs();
      predicates.push("(a.expires_at IS NULL OR a.expires_at > ?)");
      params.push(now);
      predicates.push("(s.expires_at IS NULL OR s.expires_at > ?)");
      params.push(now);
    }
    const limit = normalizedListLimit(options.limit, 20, 100);
    params.push(limit);
    return queryAllDynamic<RuntimeSessionRow>(
      this.readDb,
      `SELECT s.*
       FROM runtime_session_aliases a
       JOIN runtime_sessions s ON s.id = a.session_id
       WHERE ${predicates.join(" AND ")}
       ORDER BY a.last_seen_at DESC, s.updated_at DESC, s.id ASC
       LIMIT ?`,
      params,
    ).map(runtimeSessionFromRow);
  }

  // Terminal session registry.
  // A stable harness session (identity) owning N disposable terminal surfaces
  // (tmux/zellij/future). Re-intaking the same harness session updates one
  // record. Surface merge/append policy is the caller's concern (intake);
  // this store persists the record faithfully.

  upsertTerminalSession(input: TerminalSessionRecordInput): TerminalSessionRecord {
    const id = input.id?.trim() || terminalSessionRegistryId(input.harness, input.sourceSessionId);
    const now = currentTimestampMs();
    const surfacesJson = JSON.stringify(input.surfaces ?? []);
    const metadataJson = stringify(input.metadata);
    this.db.query(
      `INSERT INTO terminal_session_registry (
         id, harness, source_session_id, cwd, resume_command, surfaces_json, metadata_json, created_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
       ON CONFLICT(id) DO UPDATE SET
         harness = excluded.harness,
         source_session_id = excluded.source_session_id,
         cwd = excluded.cwd,
         resume_command = excluded.resume_command,
         surfaces_json = excluded.surfaces_json,
         metadata_json = excluded.metadata_json,
         updated_at = excluded.updated_at`,
    ).run(id, input.harness, input.sourceSessionId, input.cwd, input.resumeCommand, surfacesJson, metadataJson, now, now);
    const record = this.getTerminalSession(id);
    if (!record) {
      throw new Error(`failed to persist terminal session registry record ${id}`);
    }
    return record;
  }

  getTerminalSession(id: string): TerminalSessionRecord | null {
    const row = queryGet<TerminalSessionRow, [string]>(
      this.readDb,
      "SELECT * FROM terminal_session_registry WHERE id = ?1",
      id,
    );
    return row ? terminalSessionFromRow(row) : null;
  }

  listTerminalSessions(options: {
    harness?: string;
    sourceSessionId?: string;
    backend?: TerminalSurface["backend"];
    limit?: number;
  } = {}): TerminalSessionRecord[] {
    const predicates: string[] = [];
    const params: SQLiteBinding[] = [];
    if (options.harness) {
      predicates.push("harness = ?");
      params.push(options.harness);
    }
    if (options.sourceSessionId) {
      predicates.push("source_session_id = ?");
      params.push(options.sourceSessionId);
    }
    const limit = normalizedListLimit(options.limit, 100, 1000);
    params.push(limit);
    const where = predicates.length ? `WHERE ${predicates.join(" AND ")}` : "";
    const records = queryAllDynamic<TerminalSessionRow>(
      this.readDb,
      `SELECT *
       FROM terminal_session_registry
       ${where}
       ORDER BY updated_at DESC, id ASC
       LIMIT ?`,
      params,
    ).map(terminalSessionFromRow);
    if (!options.backend) {
      return records;
    }
    return records.filter((record) =>
      record.surfaces.some((surface) => surface.backend === options.backend),
    );
  }

  // Durable terminal workspaces.
  // A named arrangement of agent-CLI tiles. Cells carry the intent needed to
  // re-materialize them, so a workspace can be rebuilt after a reboot rather
  // than reopening onto a grid of dead session names.

  upsertTerminalWorkspace(input: TerminalWorkspaceRecordInput): TerminalWorkspaceRecord {
    const id = input.id?.trim() || `tw.${stableHash(`${input.name}${currentTimestampMs()}`)}`;
    const now = currentTimestampMs();
    this.db.query(
      `INSERT INTO terminal_workspaces (
         id, name, purpose, columns_count, layout_json, cells_json, metadata_json, created_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
       ON CONFLICT(id) DO UPDATE SET
         name = excluded.name,
         purpose = excluded.purpose,
         columns_count = excluded.columns_count,
         layout_json = excluded.layout_json,
         cells_json = excluded.cells_json,
         metadata_json = excluded.metadata_json,
         updated_at = excluded.updated_at`,
    ).run(
      id,
      input.name,
      input.purpose ?? "",
      normalizeTerminalWorkspaceColumns(input.columns),
      // The authored shape, which the resolved column count cannot stand in
      // for: "dynamic" comes back pinned to a number, and a lanes workspace
      // wider than the column clamp comes back a grid.
      input.layout === undefined ? null : JSON.stringify(input.layout),
      JSON.stringify(input.cells ?? []),
      stringify(input.metadata),
      now,
      now,
    );
    const record = this.getTerminalWorkspace(id);
    if (!record) {
      throw new Error(`failed to persist terminal workspace ${id}`);
    }
    return record;
  }

  getTerminalWorkspace(id: string): TerminalWorkspaceRecord | null {
    const row = queryGet<TerminalWorkspaceRow, [string]>(
      this.readDb,
      "SELECT * FROM terminal_workspaces WHERE id = ?1",
      id,
    );
    return row ? terminalWorkspaceFromRow(row) : null;
  }

  listTerminalWorkspaces(options: { limit?: number } = {}): TerminalWorkspaceRecord[] {
    const limit = normalizedListLimit(options.limit, 100, 1000);
    return queryAllDynamic<TerminalWorkspaceRow>(
      this.readDb,
      `SELECT *
       FROM terminal_workspaces
       ORDER BY updated_at DESC, id ASC
       LIMIT ?`,
      [limit],
    ).map(terminalWorkspaceFromRow);
  }

  deleteTerminalWorkspace(id: string): boolean {
    const result = this.db.query("DELETE FROM terminal_workspaces WHERE id = ?1").run(id) as {
      changes?: number;
    };
    return (result.changes ?? 0) > 0;
  }

  pruneExpiredRuntimeSessions(now = currentTimestampMs()): { aliasesDeleted: number; sessionsDeleted: number } {
    const aliasesResult = this.db.query(
      "DELETE FROM runtime_session_aliases WHERE expires_at IS NOT NULL AND expires_at <= ?1",
    ).run(now) as { changes?: number };
    const sessionsResult = this.db.query(
      "DELETE FROM runtime_sessions WHERE expires_at IS NOT NULL AND expires_at <= ?1",
    ).run(now) as { changes?: number };
    return {
      aliasesDeleted: aliasesResult.changes ?? 0,
      sessionsDeleted: sessionsResult.changes ?? 0,
    };
  }

  /**
   * Re-homes historical references from volatile collision-suffixed node rows
   * (e.g. `arachs-mac-mini-292-local-openscout` -> `arachs-mac-mini-local-openscout`)
   * to their canonical stable node IDs and prunes the stale ghost node rows.
   */
  compactAndPruneMeshNodes(options: {
    localNodeId?: string;
    now?: number;
    maxStaleAgeMs?: number;
  } = {}): {
    rehomedNodeCount: number;
    prunedNodeCount: number;
    rehomedMappings: Array<{ from: string; to: string }>;
  } {
    const now = options.now ?? currentTimestampMs();
    const maxStaleAgeMs = options.maxStaleAgeMs ?? 7 * 24 * 60 * 60 * 1000;
    const staleCutoff = now - maxStaleAgeMs;

    const nodeRows = this.db.query("SELECT * FROM nodes").all() as NodeRow[];
    const peerRows = this.db.query("SELECT * FROM trusted_peers").all() as TrustedPeerRow[];

    const rehomedMappings: Array<{ from: string; to: string }> = [];
    const rehomeMap = new Map<string, { to: string; candidateRow: NodeRow }>();

    for (const row of nodeRows) {
      const canonicalId = canonicalMeshNodeId(row.id);
      if (canonicalId && canonicalId !== row.id) {
        rehomeMap.set(row.id, { to: canonicalId, candidateRow: row });
      }
    }

    let rehomedNodeCount = 0;
    let prunedNodeCount = 0;

    (this.db as SQLiteTransactionalDatabase).transaction(() => {
      // Step 1: Ensure canonical targets exist with newest metadata
      for (const [staleId, { to: canonicalId, candidateRow }] of rehomeMap.entries()) {
        const existingCanonical = nodeRows.find((r) => r.id === canonicalId);
        if (!existingCanonical) {
          this.db.query(
            `INSERT INTO nodes (
              id, mesh_id, name, host_name, advertise_scope, broker_url, tailnet_name,
              capabilities_json, labels_json, metadata_json, last_seen_at, registered_at
            ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
            ON CONFLICT(id) DO UPDATE SET
              last_seen_at = MAX(COALESCE(nodes.last_seen_at, 0), COALESCE(excluded.last_seen_at, 0)),
              broker_url = COALESCE(excluded.broker_url, nodes.broker_url),
              tailnet_name = COALESCE(excluded.tailnet_name, nodes.tailnet_name)`,
          ).run(
            canonicalId,
            candidateRow.mesh_id,
            stripBonjourCollisionSuffix(candidateRow.name) || candidateRow.name,
            stripBonjourCollisionSuffix(candidateRow.host_name ?? "") || (candidateRow.host_name ?? null),
            candidateRow.advertise_scope,
            candidateRow.broker_url ?? null,
            candidateRow.tailnet_name ?? null,
            candidateRow.capabilities_json ?? null,
            candidateRow.labels_json ?? null,
            candidateRow.metadata_json ?? null,
            candidateRow.last_seen_at ?? null,
            candidateRow.registered_at,
          );
        } else {
          this.db.query(
            `UPDATE nodes SET
              last_seen_at = MAX(COALESCE(last_seen_at, 0), COALESCE(?1, 0)),
              broker_url = COALESCE(?2, broker_url)
             WHERE id = ?3`,
          ).run(candidateRow.last_seen_at ?? null, candidateRow.broker_url ?? null, canonicalId);
        }

        // Step 2: Re-home foreign key references across all referencing tables
        this.db.query("UPDATE agents SET home_node_id = ?1 WHERE home_node_id = ?2").run(canonicalId, staleId);
        this.db.query("UPDATE agents SET authority_node_id = ?1 WHERE authority_node_id = ?2").run(canonicalId, staleId);
        this.db.query("UPDATE agent_endpoints SET node_id = ?1 WHERE node_id = ?2").run(canonicalId, staleId);
        this.db.query("UPDATE runtime_sessions SET node_id = ?1 WHERE node_id = ?2").run(canonicalId, staleId);
        this.db.query("UPDATE runtime_session_aliases SET node_id = ?1 WHERE node_id = ?2").run(canonicalId, staleId);
        this.db.query("UPDATE conversations SET authority_node_id = ?1 WHERE authority_node_id = ?2").run(canonicalId, staleId);
        this.db.query("UPDATE conversation_read_cursors SET reader_node_id = ?1 WHERE reader_node_id = ?2").run(canonicalId, staleId);
        this.db.query("UPDATE messages SET origin_node_id = ?1 WHERE origin_node_id = ?2").run(canonicalId, staleId);
        this.db.query("UPDATE deliveries SET target_node_id = ?1 WHERE target_node_id = ?2").run(canonicalId, staleId);
        this.db.query("UPDATE invocations SET requester_node_id = ?1 WHERE requester_node_id = ?2").run(canonicalId, staleId);
        this.db.query("UPDATE invocations SET target_node_id = ?1 WHERE target_node_id = ?2").run(canonicalId, staleId);
        this.db.query("UPDATE thread_events SET authority_node_id = ?1 WHERE authority_node_id = ?2").run(canonicalId, staleId);
        this.db.query("UPDATE thread_cursors SET authority_node_id = ?1 WHERE authority_node_id = ?2").run(canonicalId, staleId);
        this.db.query("UPDATE trusted_peers SET node_id = ?1 WHERE node_id = ?2").run(canonicalId, staleId);

        // Step 3: Delete stale ghost node row
        const delRes = this.db.query("DELETE FROM nodes WHERE id = ?1").run(staleId) as { changes?: number };
        if ((delRes.changes ?? 0) > 0) {
          prunedNodeCount++;
          rehomedNodeCount++;
          rehomedMappings.push({ from: staleId, to: canonicalId });
        }
      }

      // Step 3b: Ensure any trusted peers with collision-suffixed node_id are canonicalized
      for (const peer of peerRows) {
        if (peer.node_id) {
          const canonical = canonicalMeshNodeId(peer.node_id);
          if (canonical && canonical !== peer.node_id) {
            this.db.query("UPDATE trusted_peers SET node_id = ?1 WHERE key_id = ?2").run(canonical, peer.key_id);
          }
        }
      }

      // Step 4: Prune any remaining disconnected stale nodes that have 0 references across all tables
      const remainingNodes = this.db.query("SELECT * FROM nodes").all() as NodeRow[];
      for (const row of remainingNodes) {
        if (row.id === options.localNodeId) continue;
        const lastActive = row.last_seen_at ?? row.registered_at;
        if (lastActive > staleCutoff) continue;
        const isTrusted = peerRows.some((p) => p.node_id === row.id);
        if (isTrusted) continue;

        try {
          const delRes = this.db.query("DELETE FROM nodes WHERE id = ?1").run(row.id) as { changes?: number };
          if ((delRes.changes ?? 0) > 0) {
            prunedNodeCount++;
          }
        } catch {
          // Foreign key constraint failure means it has active references; leave it safe
        }
      }
    })();

    return {
      rehomedNodeCount,
      prunedNodeCount,
      rehomedMappings,
    };
  }

  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.flushPendingEvents();
    if (this.flushPendingEventsTimer) {
      clearTimeout(this.flushPendingEventsTimer);
      this.flushPendingEventsTimer = null;
    }
    this.readDb.close?.();
    optimizeSqliteStatistics(this.db, "close");
    this.db.close?.();
  }

  private flushPendingEvents(): void {
    if (this.pendingEvents.length === 0) {
      return;
    }

    const nextBatch = this.pendingEvents;
    this.pendingEvents = [];
    try {
      this.persistEventsBatch(nextBatch);
    } catch (error) {
      if (error instanceof ControlEventSerializationError) {
        this.persistEventsOneByOne(nextBatch);
        return;
      }
      // Preserve FIFO order when another writer temporarily owns SQLite. New
      // arrivals belong after this failed batch, never ahead of or instead of it.
      this.pendingEvents = [...nextBatch, ...this.pendingEvents];
      throw error;
    }
  }

  /** The batch failed while serializing an event payload. Write its events one
   * at a time, so that one event that can never be written is dropped and logged
   * instead of staying at the head of the queue and failing every later flush. */
  private persistEventsOneByOne(batch: ControlEvent[]): void {
    for (let index = 0; index < batch.length; index += 1) {
      const event = batch[index]!;
      try {
        this.persistEventsBatch([event]);
      } catch (error) {
        if (!(error instanceof ControlEventSerializationError)) {
          this.pendingEvents = [...batch.slice(index), ...this.pendingEvents];
          throw error;
        }
        const reason = error instanceof Error ? error.message : String(error);
        console.error(`[openscout] dropped control event ${event.id} (${event.kind}); it cannot be written: ${reason}`);
      }
    }
  }

  private schedulePendingEventFlush(delayMs = 0): void {
    if (this.flushPendingEventsTimer) {
      return;
    }

    this.flushPendingEventsTimer = setTimeout(() => {
      this.flushPendingEventsTimer = null;
      try {
        this.flushPendingEvents();
      } catch (error) {
        if (isTransientSqliteBusyError(error)) {
          this.schedulePendingEventFlush(PENDING_EVENT_BUSY_RETRY_MS);
          return;
        }
        throw error;
      }
    }, delayMs);
    this.flushPendingEventsTimer.unref?.();
  }

  loadSnapshot(): RuntimeRegistrySnapshot {
    const snapshot = createRuntimeRegistrySnapshot();

    const nodes = queryAll<NodeRow>(this.readDb, "SELECT * FROM nodes");
    for (const row of nodes) {
      snapshot.nodes[row.id] = {
        id: row.id,
        meshId: row.mesh_id,
        name: row.name,
        hostName: row.host_name ?? undefined,
        advertiseScope: row.advertise_scope,
        brokerUrl: row.broker_url ?? undefined,
        tailnetName: row.tailnet_name ?? undefined,
        capabilities: parseJson<string[]>(row.capabilities_json, []),
        labels: parseJson<string[]>(row.labels_json, []),
        metadata: parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined),
        lastSeenAt: row.last_seen_at ?? undefined,
        registeredAt: row.registered_at,
      };
    }

    const actors = queryAll<ActorRow>(this.readDb, "SELECT * FROM actors");
    for (const row of actors) {
      snapshot.actors[row.id] = {
        id: row.id,
        kind: row.kind,
        displayName: row.display_name,
        handle: row.handle ?? undefined,
        labels: parseJson<string[] | undefined>(row.labels_json, undefined),
        metadata: parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined),
        createdAt: row.created_at,
      };
    }

    const agents = queryAll<AgentRow>(this.readDb, "SELECT * FROM agents");
    for (const row of agents) {
      const actor = snapshot.actors[row.id];
      if (!actor) continue;
      // Registry retention keeps an agent's metadata on its agent row only.
      actor.metadata ??= parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined);

      snapshot.agents[row.id] = {
        ...actor,
        kind: "agent",
        definitionId: row.definition_id,
        nodeQualifier: row.node_qualifier ?? undefined,
        workspaceQualifier: row.workspace_qualifier ?? undefined,
        selector: row.selector ?? undefined,
        defaultSelector: row.default_selector ?? undefined,
        agentClass: row.agent_class,
        capabilities: parseJson<AgentDefinition["capabilities"]>(row.capabilities_json, []),
        wakePolicy: row.wake_policy,
        homeNodeId: row.home_node_id,
        authorityNodeId: row.authority_node_id,
        advertiseScope: row.advertise_scope,
        ownerId: row.owner_id ?? undefined,
        metadata: parseJson<Record<string, unknown> | undefined>(row.metadata_json, actor.metadata),
      };
    }

    const endpoints = queryAll<EndpointRow>(this.readDb, "SELECT * FROM agent_endpoints");
    for (const row of endpoints) {
      snapshot.endpoints[row.id] = {
        id: row.id,
        agentId: row.agent_id,
        nodeId: row.node_id,
        harness: row.harness,
        transport: row.transport,
        state: row.state,
        address: row.address ?? undefined,
        sessionId: row.session_id ?? undefined,
        pane: row.pane ?? undefined,
        cwd: row.cwd ?? undefined,
        projectRoot: row.project_root ?? undefined,
        metadata: parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined),
      };
    }

    const conversations = queryAll<ConversationRow>(this.readDb, "SELECT * FROM conversations");
    const members = queryAll<{ conversation_id: string; actor_id: string }>(
      this.readDb,
      "SELECT conversation_id, actor_id FROM conversation_members",
    );
    const memberMap = new Map<string, string[]>();
    for (const row of members) {
      const list = memberMap.get(row.conversation_id) ?? [];
      list.push(row.actor_id);
      memberMap.set(row.conversation_id, list);
    }
    for (const row of conversations) {
      const createdAt = row.created_at != null ? (normalizeTimestampMs(row.created_at) ?? undefined) : undefined;
      snapshot.conversations[row.id] = {
        id: row.id,
        kind: row.kind,
        title: row.title,
        visibility: row.visibility,
        shareMode: row.share_mode,
        authorityNodeId: row.authority_node_id,
        participantIds: memberMap.get(row.id) ?? [],
        topic: row.topic ?? undefined,
        parentConversationId: row.parent_conversation_id ?? undefined,
        messageId: row.message_id ?? undefined,
        ...(createdAt !== undefined ? { createdAt } : {}),
        metadata: parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined),
      };
    }

    const bindings = queryAll<BindingRow>(this.readDb, "SELECT * FROM bindings");
    for (const row of bindings) {
      snapshot.bindings[row.id] = {
        id: row.id,
        conversationId: row.conversation_id,
        platform: row.platform,
        mode: row.mode,
        externalChannelId: row.external_channel_id,
        externalThreadId: row.external_thread_id ?? undefined,
        metadata: parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined),
      };
    }

    const messages = queryAll<MessageRow>(this.readDb, "SELECT * FROM messages");
    const mentionRows = queryAll<MentionRow>(
      this.readDb,
      "SELECT * FROM message_mentions ORDER BY message_id, actor_id",
    );
    const attachmentRows = queryAll<AttachmentRow>(
      this.readDb,
      "SELECT * FROM message_attachments ORDER BY message_id, id",
    );
    const mentionsByMessage = new Map<string, MessageMention[]>();
    const attachmentsByMessage = new Map<string, MessageAttachment[]>();

    for (const row of mentionRows) {
      const list = mentionsByMessage.get(row.message_id) ?? [];
      list.push({ actorId: row.actor_id, label: row.label ?? undefined });
      mentionsByMessage.set(row.message_id, list);
    }
    for (const row of attachmentRows) {
      const list = attachmentsByMessage.get(row.message_id) ?? [];
      list.push({
        id: row.id,
        mediaType: row.media_type,
        fileName: row.file_name ?? undefined,
        ...(row.blob_ref_json ? { blob: parseJson<MessageAttachment["blob"]>(row.blob_ref_json, undefined) } : {}),
        blobKey: row.blob_key ?? undefined,
        url: row.url ?? undefined,
        metadata: parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined),
      });
      attachmentsByMessage.set(row.message_id, list);
    }

    for (const row of messages) {
      snapshot.messages[row.id] = messageRecordFromRow(
        row,
        mentionsByMessage.get(row.id),
        attachmentsByMessage.get(row.id),
      );
    }

    const readCursorRows = queryAll<ReadCursorRow>(this.readDb, "SELECT * FROM conversation_read_cursors");
    for (const row of readCursorRows) {
      const cursor: ConversationReadCursor = {
        conversationId: row.conversation_id,
        actorId: row.actor_id,
        readerNodeId: row.reader_node_id ?? undefined,
        lastReadMessageId: row.last_read_message_id ?? undefined,
        lastReadSeq: row.last_read_seq ?? undefined,
        lastReadAt: row.last_read_at,
        updatedAt: row.updated_at,
        metadata: parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined),
      };
      snapshot.readCursors[`${cursor.conversationId}\u0000${cursor.actorId}`] = cursor;
    }

    const invocations = queryAll<InvocationRow>(this.readDb, "SELECT * FROM invocations");
    for (const row of invocations) {
      snapshot.invocations[row.id] = invocationRequestFromRow(row);
    }

    const flights = queryAll<FlightRow>(this.readDb, "SELECT * FROM flights");
    for (const row of flights) {
      snapshot.flights[row.id] = flightRecordFromRow(row);
    }

    const collaborationRows = queryAll<CollaborationRecordRow>(
      this.readDb,
      "SELECT * FROM collaboration_records",
    );
    for (const row of collaborationRows) {
      snapshot.collaborationRecords[row.id] = buildCollaborationRecord(row);
    }

    return snapshot;
  }

  recentEvents(limit = 100): ControlEvent[] {
    this.flushPendingEvents();
    const rows = queryAll<EventRow, [number]>(
      this.readDb,
      "SELECT * FROM events ORDER BY ts DESC LIMIT ?1",
      limit,
    ).reverse();

    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      actorId: row.actor_id,
      nodeId: row.node_id ?? undefined,
      ts: row.ts,
      payload: parseJson<Record<string, unknown>>(row.payload_json, {}),
    })) as ControlEvent[];
  }

  latestThreadSeq(conversationId: string): number {
    const row = queryGet<{ max_seq: number | null }, [string]>(
      this.readDb,
      "SELECT MAX(seq) AS max_seq FROM thread_events WHERE conversation_id = ?1",
      conversationId,
    );
    return row?.max_seq ?? 0;
  }

  oldestThreadSeq(conversationId: string): number {
    const row = queryGet<{ seq: number }, [string]>(
      this.readDb,
      "SELECT seq FROM thread_events WHERE conversation_id = ?1 ORDER BY seq ASC LIMIT 1",
      conversationId,
    );
    return row?.seq ?? 0;
  }

  listThreadEvents(options: {
    conversationId: string;
    afterSeq?: number;
    limit?: number;
  }): ThreadEventEnvelope[] {
    const rows = queryAll<ThreadEventRow, [string, number, number]>(
      this.readDb,
      `SELECT *
      FROM thread_events
      WHERE conversation_id = ?1 AND seq > ?2
      ORDER BY seq ASC
      LIMIT ?3`,
      options.conversationId,
      options.afterSeq ?? 0,
      options.limit ?? 500,
    );

    return this.buildThreadEvents(rows);
  }

  getThreadSnapshot(conversationId: string): ThreadSnapshot | null {
    const conversation = this.getConversation(conversationId);
    if (!conversation) {
      return null;
    }

    return {
      conversation,
      latestSeq: this.latestThreadSeq(conversationId),
      messages: this.listConversationThreadMessages(conversation),
      collaboration: this.listConversationThreadCollaboration(conversation),
      activeFlights: this.listConversationThreadFlights(conversation),
    };
  }

  /**
   * Read the bounded newest page used by the native launch cache directly
   * from indexed canonical tables. This deliberately avoids `loadSnapshot()`,
   * whose whole-database scan is appropriate for compatibility snapshots but
   * would put unrelated control-plane state back on the launch path.
   */
  getConversationThreadLaunchSnapshot(options: {
    conversationId: string;
    projectionId: string;
    projectionVersion: number;
    sequence: number;
    limit?: number;
    generatedAt?: number;
    /** Internal native artifact input only; ordinary thread/history reads stay full. */
    nativePreview?: boolean;
  }): ConversationThreadLaunchSnapshot | null {
    const conversation = this.getConversation(options.conversationId, this.readDb);
    if (!conversation) {
      return null;
    }

    const requestedLimit = Math.floor(options.limit ?? 64);
    const limit = Number.isFinite(requestedLimit)
      ? Math.max(1, Math.min(64, requestedLimit))
      : 64;
    // JSON escaping can only expand UTF-8 bytes. Four guard bytes keep any
    // partial final UTF-8 code point beyond the artifact's possible body budget.
    // Slice as BLOB so the bound is bytes and embedded NUL does not stop it;
    // the empty BLOB substring needs an explicit empty-text fallback.
    // Only disposable preview input is shortened; stored/history bodies stay full.
    const bodyColumn = options.nativePreview
      ? `COALESCE(CAST(substr(CAST(m.body AS BLOB), 1, ${NATIVE_READ_THREAD_MAX_MESSAGE_BYTES + 4}) AS TEXT), '')`
      : "m.body";
    const rows = queryAll<ConversationThreadLaunchMessageRow, [string, number]>(
      this.readDb,
      `SELECT
        m.id,
        m.actor_id,
        a.display_name AS actor_name,
        ${bodyColumn} AS body,
        m.class,
        m.created_at
      FROM messages m
      LEFT JOIN actors a ON a.id = m.actor_id
      WHERE m.conversation_id = ?1
      ORDER BY CASE
        WHEN m.created_at > 0 AND m.created_at < ${EPOCH_MILLISECONDS_FLOOR}
          THEN m.created_at * 1000
        ELSE m.created_at
      END DESC, m.id DESC
      LIMIT ?2`,
      options.conversationId,
      limit + 1,
    );
    const hasEarlier = rows.length > limit;
    const page = rows.slice(0, limit).reverse();

    return {
      projectionId: options.projectionId,
      projectionVersion: options.projectionVersion,
      sequence: options.sequence,
      feedId: scoutConversationFeedId(options.conversationId),
      entityKind: "scout_conversation",
      conversationId: options.conversationId,
      cursor: page[0]?.id ?? null,
      hasEarlier,
      generatedAt: options.generatedAt ?? currentTimestampMs(),
      messages: page.map((row) => ({
        id: row.id,
        actorId: row.actor_id,
        actorName: row.actor_name,
        body: row.body,
        class: row.class,
        createdAt: row.created_at,
      })),
    };
  }

  upsertThreadCursor(
    conversationId: string,
    authorityNodeId: string,
    lastAppliedSeq: number,
    updatedAt: number,
  ): void {
    this.db.query(
      `INSERT INTO thread_cursors (
        conversation_id, authority_node_id, last_applied_seq, updated_at
      ) VALUES (?1, ?2, ?3, ?4)
      ON CONFLICT(conversation_id, authority_node_id) DO UPDATE SET
        last_applied_seq = excluded.last_applied_seq,
        updated_at = excluded.updated_at`,
    ).run(
      conversationId,
      authorityNodeId,
      lastAppliedSeq,
      writeTimestampMs(updatedAt),
    );
  }

  getThreadCursor(conversationId: string, authorityNodeId: string): {
    conversationId: string;
    authorityNodeId: string;
    lastAppliedSeq: number;
    updatedAt: number;
  } | null {
    const row = queryGet<ThreadCursorRow, [string, string]>(
      this.readDb,
      `SELECT *
      FROM thread_cursors
      WHERE conversation_id = ?1 AND authority_node_id = ?2
      LIMIT 1`,
      conversationId,
      authorityNodeId,
    );

    if (!row) {
      return null;
    }

    return {
      conversationId: row.conversation_id,
      authorityNodeId: row.authority_node_id,
      lastAppliedSeq: row.last_applied_seq,
      updatedAt: row.updated_at,
    };
  }

  upsertNode(node: NodeDefinition): void {
    this.db.query(
      `INSERT INTO nodes (
        id, mesh_id, name, host_name, advertise_scope, broker_url, tailnet_name,
        capabilities_json, labels_json, metadata_json, last_seen_at, registered_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
      ON CONFLICT(id) DO UPDATE SET
        mesh_id = excluded.mesh_id,
        name = excluded.name,
        host_name = excluded.host_name,
        advertise_scope = excluded.advertise_scope,
        broker_url = excluded.broker_url,
        tailnet_name = excluded.tailnet_name,
        capabilities_json = excluded.capabilities_json,
        labels_json = excluded.labels_json,
        metadata_json = excluded.metadata_json,
        last_seen_at = excluded.last_seen_at,
        registered_at = excluded.registered_at`,
    ).run(
      node.id,
      node.meshId,
      node.name,
      node.hostName ?? null,
      node.advertiseScope,
      node.brokerUrl ?? null,
      node.tailnetName ?? null,
      stringify(node.capabilities),
      stringify(node.labels),
      stringify(node.metadata),
      writeTimestampMs(node.lastSeenAt) ?? null,
      writeTimestampMs(node.registeredAt),
    );
  }

  /* ── Machines (see @openscout/protocol machines.ts) ── */

  upsertMachine(machine: MachineRecord): void {
    this.db.query(
      `INSERT INTO machines (
        id, display_name, name, platform, identity_keys_json, is_self,
        scout_node_id, mesh_id, tailnet_id, tailnet_name, host_names_json,
        addresses_json, mac_addresses_json, capabilities_json, routes_json,
        evidence_json, pinned, notes, metadata_json, first_seen_at, last_seen_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21)
      ON CONFLICT(id) DO UPDATE SET
        display_name = excluded.display_name,
        name = excluded.name,
        platform = excluded.platform,
        identity_keys_json = excluded.identity_keys_json,
        is_self = excluded.is_self,
        scout_node_id = excluded.scout_node_id,
        mesh_id = excluded.mesh_id,
        tailnet_id = excluded.tailnet_id,
        tailnet_name = excluded.tailnet_name,
        host_names_json = excluded.host_names_json,
        addresses_json = excluded.addresses_json,
        mac_addresses_json = excluded.mac_addresses_json,
        capabilities_json = excluded.capabilities_json,
        routes_json = excluded.routes_json,
        evidence_json = excluded.evidence_json,
        pinned = excluded.pinned,
        notes = excluded.notes,
        metadata_json = excluded.metadata_json,
        -- A rebuild must never move first-seen forward: the operator's answer
        -- to "how long have I known this machine" is the earliest sighting.
        first_seen_at = MIN(machines.first_seen_at, excluded.first_seen_at),
        last_seen_at = MAX(machines.last_seen_at, excluded.last_seen_at)`,
    ).run(
      machine.id,
      machine.displayName ?? null,
      machine.name,
      machine.platform,
      JSON.stringify(machine.identityKeys),
      machine.isSelf ? 1 : 0,
      machine.scoutNodeId ?? null,
      machine.meshId ?? null,
      machine.tailnetId ?? null,
      machine.tailnetName ?? null,
      JSON.stringify(machine.hostNames),
      JSON.stringify(machine.addresses),
      JSON.stringify(machine.macAddresses),
      JSON.stringify(machine.capabilities),
      JSON.stringify(machine.routes),
      JSON.stringify(machine.evidence),
      machine.pinned ? 1 : 0,
      machine.notes ?? null,
      stringify(machine.metadata),
      writeTimestampMs(machine.firstSeenAt),
      writeTimestampMs(machine.lastSeenAt),
    );
  }

  listMachines(): MachineRecord[] {
    const rows = queryAll<MachineRow>(
      this.readDb,
      "SELECT * FROM machines ORDER BY is_self DESC, last_seen_at DESC",
    );
    return rows.map(machineFromRow);
  }

  machine(id: string): MachineRecord | undefined {
    const row = queryGet<MachineRow, [string]>(
      this.readDb,
      "SELECT * FROM machines WHERE id = ?1 LIMIT 1",
      id,
    );
    return row ? machineFromRow(row) : undefined;
  }

  deleteMachine(id: string): boolean {
    const result = this.db.query("DELETE FROM machines WHERE id = ?1").run(id) as { changes?: number };
    return (result.changes ?? 0) > 0;
  }

  /**
   * The operator-owned fields, and only those. Everything else on a machine is
   * derived from evidence and would be overwritten by the next inventory pass,
   * so exposing it here would be an edit that silently reverts.
   */
  updateMachineAnnotations(
    id: string,
    input: { displayName?: string | null; notes?: string | null; pinned?: boolean },
  ): MachineRecord | undefined {
    const assignments: string[] = [];
    const params: SQLiteBinding[] = [id];
    const bind = (column: string, value: SQLiteBinding): void => {
      params.push(value);
      assignments.push(`${column} = ?${params.length}`);
    };

    if (input.displayName !== undefined) bind("display_name", input.displayName?.trim() || null);
    if (input.notes !== undefined) bind("notes", input.notes?.trim() || null);
    if (input.pinned !== undefined) bind("pinned", input.pinned ? 1 : 0);
    if (!assignments.length) return this.machine(id);

    this.db.query(`UPDATE machines SET ${assignments.join(", ")} WHERE id = ?1`).run(...params);
    return this.machine(id);
  }

  /**
   * Store a trusted peer. Writing a key takes it off hold. With `supersede`
   * (an enrollment), the node's other active keys are put on hold in the same
   * transaction: a node trusted again under a new key no longer uses its old
   * one. Returns the key IDs put on hold.
   */
  upsertTrustedPeer(peer: TrustedPeerRecord, options: { supersede?: boolean } = {}): string[] {
    for (const [table, column] of [["guest_grants", "key_id"], ["mesh_access_devices", "key_id"], ["mesh_access_principals", "principal_id"]]) {
      if (this.db.query("SELECT name FROM sqlite_master WHERE type='table' AND name=?1").get(table)
        && this.db.query(`SELECT ${column} FROM ${table} WHERE ${column}=?1 LIMIT 1`).get(peer.keyId)) {
        throw new Error("key_in_use: guest/scoped device/principal keys cannot become legacy mesh peers");
      }
    }
    const write = (this.db as SQLiteTransactionalDatabase).transaction((): string[] => {
      this.db.query(
        `INSERT INTO trusted_peers (
          key_id, public_key, fingerprint, node_id, label, tier, granted_via,
          granted_at, expires_at, revoked_at, last_seen_at, metadata_json,
          tls_spki_fingerprint
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)
        ON CONFLICT(key_id) DO UPDATE SET
          public_key = excluded.public_key,
          fingerprint = excluded.fingerprint,
          node_id = excluded.node_id,
          label = excluded.label,
          tier = excluded.tier,
          granted_via = excluded.granted_via,
          granted_at = excluded.granted_at,
          expires_at = excluded.expires_at,
          revoked_at = excluded.revoked_at,
          last_seen_at = excluded.last_seen_at,
          metadata_json = excluded.metadata_json,
          -- §11.2 pin lifecycle: a tls-absent card/record NEVER clears or
          -- overwrites an existing pin — not on refresh, not on re-enrollment.
          tls_spki_fingerprint = COALESCE(excluded.tls_spki_fingerprint, trusted_peers.tls_spki_fingerprint)`,
      ).run(
        peer.keyId,
        peer.publicKey,
        peer.fingerprint,
        peer.nodeId ?? null,
        peer.label,
        peer.tier,
        peer.grantedVia,
        peer.grantedAt,
        peer.expiresAt ?? null,
        peer.revokedAt ?? null,
        peer.lastSeenAt ?? null,
        stringify(withoutTrustedPeerHold(peer.metadata)),
        peer.tlsSpkiFingerprint ?? null,
      );
      if (!options.supersede || !peer.nodeId || peer.revokedAt !== undefined) return [];
      const others = queryAll<{ key_id: string }, [string, string]>(
        this.db,
        `SELECT key_id FROM trusted_peers
        WHERE node_id = ?1 AND key_id != ?2 AND revoked_at IS NULL AND ${TRUSTED_PEER_NOT_HELD}`,
        peer.nodeId,
        peer.keyId,
      ).map((row) => row.key_id);
      const at = currentTimestampMs();
      return others.filter((keyId) => this.holdTrustedPeer(keyId, { at, inUseKeyId: peer.keyId, reason: "re-enrolled" }));
    });
    return write();
  }

  /**
   * The peer's durable §11.2 TLS pin, when one has been stored. Reads the row
   * directly (no revocation/expiry filter — trust state is a separate check).
   */
  getTlsSpkiFingerprint(keyId: string): string | undefined {
    const row = queryGet<{ tls_spki_fingerprint: string | null }, [string]>(
      this.readDb,
      `SELECT tls_spki_fingerprint
      FROM trusted_peers
      WHERE key_id = ?1
      LIMIT 1`,
      keyId,
    );
    return row?.tls_spki_fingerprint ?? undefined;
  }

  /**
   * Store a peer's §11.2 TLS pin from a verified, well-formed card. The
   * never-clear rule is enforced here too (defense in depth): the pin can
   * only be written or replaced by another well-formed pin, never cleared.
   */
  setTlsSpkiFingerprint(keyId: string, spkiFingerprint: string): boolean {
    if (!/^[0-9a-f]{64}$/.test(spkiFingerprint)) {
      throw new Error("tls pin must be exactly 64 lowercase hex chars (SHA-256 of the certificate's SPKI DER)");
    }
    const result = this.db.query(
      `UPDATE trusted_peers
      SET tls_spki_fingerprint = ?2
      WHERE key_id = ?1`,
    ).run(keyId, spkiFingerprint) as { changes?: number };
    return (result.changes ?? 0) > 0;
  }

  /**
   * Scout 0.7.2: store an enrolled peer's ML-DSA-65 key, read from its
   * verified hybrid node card, when none is on file. A different key already
   * on file is never replaced from the wire ("conflict"): that is a
   * re-enrollment event, like a TLS pin change.
   */
  learnTrustedPeerPqSigningKey(keyId: string, pqPublicKey: string): "stored" | "unchanged" | "conflict" | "unknown" {
    const row = queryGet<{ metadata_json: string | null }, [string]>(
      this.db,
      "SELECT metadata_json FROM trusted_peers WHERE key_id = ?1 LIMIT 1",
      keyId,
    );
    if (!row) return "unknown";
    const metadata = parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined) ?? {};
    const existing = metadata.pqSigningPublicKey;
    if (typeof existing === "string" && existing.length > 0) {
      return existing === pqPublicKey ? "unchanged" : "conflict";
    }
    this.db.query("UPDATE trusted_peers SET metadata_json = ?2 WHERE key_id = ?1").run(
      keyId,
      stringify({ ...metadata, pqSigningPublicKey: pqPublicKey }),
    );
    return "stored";
  }

  knownTrustedPeerKey(keyId: string): boolean {
    return Boolean(this.db.query("SELECT key_id FROM trusted_peers WHERE key_id=?1").get(keyId));
  }

  trustedPeer(keyId: string): TrustedPeerRecord | undefined {
    const row = queryGet<TrustedPeerRow, [string, number]>(
      this.readDb,
      `SELECT *
      FROM trusted_peers
      WHERE key_id = ?1
        AND revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > ?2)
        AND ${TRUSTED_PEER_NOT_HELD}
      LIMIT 1`,
      keyId,
      currentTimestampMs(),
    );
    return row ? trustedPeerFromRow(row) : undefined;
  }

  /** Active trusted peers: not revoked, not expired, not on hold. */
  listTrustedPeers(): TrustedPeerRecord[] {
    const rows = queryAll<TrustedPeerRow, [number]>(
      this.readDb,
      `SELECT *
      FROM trusted_peers
      WHERE revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > ?1)
        AND ${TRUSTED_PEER_NOT_HELD}
      ORDER BY label ASC`,
      currentTimestampMs(),
    );
    return rows.map(trustedPeerFromRow);
  }

  /** Trusted keys on hold, still restorable: not revoked, not expired. */
  listHeldTrustedPeers(): TrustedPeerRecord[] {
    const rows = queryAll<TrustedPeerRow, [number]>(
      this.readDb,
      `SELECT *
      FROM trusted_peers
      WHERE revoked_at IS NULL
        AND (expires_at IS NULL OR expires_at > ?1)
        AND NOT ${TRUSTED_PEER_NOT_HELD}
      ORDER BY label ASC`,
      currentTimestampMs(),
    );
    return rows.map(trustedPeerFromRow);
  }

  /**
   * Put an active trusted key on hold. True only when this call put it on
   * hold, so the caller tells the operator once.
   */
  holdTrustedPeer(keyId: string, hold: TrustedPeerHold): boolean {
    const row = queryGet<{ metadata_json: string | null }, [string]>(
      this.db,
      `SELECT metadata_json FROM trusted_peers
      WHERE key_id = ?1 AND revoked_at IS NULL AND ${TRUSTED_PEER_NOT_HELD}
      LIMIT 1`,
      keyId,
    );
    if (!row) return false;
    const metadata = parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined) ?? {};
    const result = this.db.query(
      `UPDATE trusted_peers SET metadata_json = ?2
      WHERE key_id = ?1 AND revoked_at IS NULL AND ${TRUSTED_PEER_NOT_HELD}`,
    ).run(keyId, stringify({ ...metadata, [TRUSTED_PEER_HOLD_METADATA]: hold })) as { changes?: number };
    return (result.changes ?? 0) > 0;
  }

  /** Take a held key off hold, so it is trusted again. False when it is not on hold. */
  restoreTrustedPeer(keyId: string): boolean {
    const row = queryGet<{ metadata_json: string | null }, [string]>(
      this.db,
      `SELECT metadata_json FROM trusted_peers
      WHERE key_id = ?1 AND revoked_at IS NULL AND NOT ${TRUSTED_PEER_NOT_HELD}
      LIMIT 1`,
      keyId,
    );
    if (!row) return false;
    const metadata = parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined);
    const result = this.db.query(
      "UPDATE trusted_peers SET metadata_json = ?2 WHERE key_id = ?1 AND revoked_at IS NULL",
    ).run(keyId, stringify(withoutTrustedPeerHold(metadata))) as { changes?: number };
    return (result.changes ?? 0) > 0;
  }

  revokeTrustedPeer(keyId: string, at: number): boolean {
    const result = this.db.query(
      `UPDATE trusted_peers
      SET revoked_at = ?2
      WHERE key_id = ?1 AND revoked_at IS NULL`,
    ).run(keyId, at) as { changes?: number };
    return (result.changes ?? 0) > 0;
  }

  touchTrustedPeerLastSeen(keyId: string, at: number): void {
    this.db.query(
      `UPDATE trusted_peers
      SET last_seen_at = ?2
      WHERE key_id = ?1`,
    ).run(keyId, at);
  }

  // Durable replay protection (mesh-trust-cone §6): insert-before-execute.
  // The (peer_key_id, nonce) PK is the claim. One statement decides it: a new
  // nonce inserts, an expired one is reclaimed in place, and a live one is a
  // replay (no change). Expired rows of other nonces no longer ride the claim,
  // which kept a per-key DELETE on every authenticated request;
  // sweepExpiredPeerNonces removes them from storage maintenance instead.
  claimPeerNonce(keyId: string, nonce: string, now: number, maxAgeMs: number): boolean {
    const result = this.db.query(
      `INSERT INTO peer_nonces (peer_key_id, nonce, seen_at)
      VALUES (?1, ?2, ?3)
      ON CONFLICT (peer_key_id, nonce) DO UPDATE SET seen_at = excluded.seen_at
      WHERE peer_nonces.seen_at < ?4`,
    ).run(keyId, nonce, now, now - maxAgeMs) as { changes?: number };
    return (result.changes ?? 0) > 0;
  }

  /** Delete up to `maxRows` nonces last seen before `cutoff` (idx_peer_nonces_seen_at). */
  sweepExpiredPeerNonces(options: { cutoff: number; maxRows?: number }): number {
    if (this.closed || !Number.isFinite(options.cutoff)) return 0;
    const maxRows = Math.max(1, Math.min(25_000, Math.floor(options.maxRows ?? 5_000)));
    const result = this.db.query(
      `DELETE FROM peer_nonces WHERE rowid IN (
        SELECT rowid FROM peer_nonces WHERE seen_at < ?1 ORDER BY seen_at LIMIT ?2
      )`,
    ).run(options.cutoff, maxRows) as { changes?: number };
    return Number(result.changes ?? 0);
  }

  upsertActor(actor: RuntimeActorIdentity): void {
    this.db.query(
      `INSERT INTO actors (
        id, kind, display_name, handle, labels_json, metadata_json, created_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
      ON CONFLICT(id) DO UPDATE SET
        kind = excluded.kind,
        display_name = excluded.display_name,
        handle = excluded.handle,
        labels_json = excluded.labels_json,
        metadata_json = excluded.metadata_json`,
    ).run(
      actor.id,
      actor.kind,
      actor.displayName,
      actor.handle ?? null,
      stringify(actor.labels),
      stringify(actor.metadata),
      // First insert wins — the ON CONFLICT clause deliberately omits
      // created_at so re-upserts and replays keep the original stamp.
      writeTimestampMs(actor.createdAt) ?? currentTimestampMs(),
    );
  }

  /** Membership preimage for delete journal entries — must be queried BEFORE
   * the actor/agents delete, since the member rows cascade away with it. */
  memberConversationIds(actorId: string): string[] {
    return (this.readDb.query(
      "SELECT conversation_id FROM conversation_members WHERE actor_id = ?1",
    ).all(actorId) as Array<{ conversation_id: string }>).map((row) => row.conversation_id);
  }

  /** First-registration timestamps for every actor — retention's age
   * fallback for rows journaled before `createdAt` rode the entries. */
  actorCreatedAtById(): Map<string, number> {
    const map = new Map<string, number>();
    for (const row of this.readDb.query(
      "SELECT id, created_at FROM actors",
    ).all() as Array<{ id: string; created_at: number }>) {
      map.set(row.id, row.created_at);
    }
    return map;
  }

  upsertAgent(agent: AgentDefinition): void {
    this.db.query(
      `INSERT INTO agents (
        id, definition_id, node_qualifier, workspace_qualifier, selector, default_selector,
        agent_class, capabilities_json, wake_policy, home_node_id, authority_node_id,
        advertise_scope, owner_id, metadata_json
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
      ON CONFLICT(id) DO UPDATE SET
        definition_id = excluded.definition_id,
        node_qualifier = excluded.node_qualifier,
        workspace_qualifier = excluded.workspace_qualifier,
        selector = excluded.selector,
        default_selector = excluded.default_selector,
        agent_class = excluded.agent_class,
        capabilities_json = excluded.capabilities_json,
        wake_policy = excluded.wake_policy,
        home_node_id = excluded.home_node_id,
        authority_node_id = excluded.authority_node_id,
        advertise_scope = excluded.advertise_scope,
        owner_id = excluded.owner_id,
        metadata_json = excluded.metadata_json`,
    ).run(
      agent.id,
      agent.definitionId,
      agent.nodeQualifier ?? null,
      agent.workspaceQualifier ?? null,
      agent.selector ?? null,
      agent.defaultSelector ?? null,
      agent.agentClass,
      stringify(agent.capabilities),
      agent.wakePolicy,
      agent.homeNodeId,
      agent.authorityNodeId,
      agent.advertiseScope,
      agent.ownerId ?? null,
      stringify(agent.metadata),
    );
  }

  upsertEndpoint(endpoint: AgentEndpoint): void {
    // Projection replay is not a fresh observation. Prefer harness-owned
    // timestamps and preserve the prior projection time when the endpoint
    // record carries no observation evidence.
    const observedAt = endpointRuntimeSessionLastSeenAt(endpoint, 0);
    const insertedAt = currentTimestampMs();
    const persisted = this.db.query(
      `INSERT INTO agent_endpoints (
        id, agent_id, node_id, harness, transport, state, address, session_id, pane, cwd,
        project_root, metadata_json, updated_at
      ) VALUES (
        ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12,
        CASE WHEN ?13 > 0 THEN ?13 ELSE ?14 END
      )
      ON CONFLICT(id) DO UPDATE SET
        agent_id = excluded.agent_id,
        node_id = excluded.node_id,
        harness = excluded.harness,
        transport = excluded.transport,
        state = excluded.state,
        address = excluded.address,
        session_id = excluded.session_id,
        pane = excluded.pane,
        cwd = excluded.cwd,
        project_root = excluded.project_root,
        metadata_json = excluded.metadata_json,
        updated_at = CASE
          WHEN ?13 > agent_endpoints.updated_at THEN ?13
          ELSE agent_endpoints.updated_at
        END
      RETURNING updated_at`,
    ).get(
      endpoint.id,
      endpoint.agentId,
      endpoint.nodeId,
      endpoint.harness,
      endpoint.transport,
      endpoint.state,
      endpoint.address ?? null,
      endpoint.sessionId ?? null,
      endpoint.pane ?? null,
      endpoint.cwd ?? null,
      endpoint.projectRoot ?? null,
      stringify(endpoint.metadata),
      observedAt,
      insertedAt,
    ) as { updated_at: number } | null;
    // The upsert may keep a legacy epoch-second row time; the session rows take milliseconds.
    const persistedAt = writeTimestampMs(persisted?.updated_at ?? (observedAt || insertedAt));

    this.projectRuntimeSessionForEndpoint(endpoint, persistedAt);
    this.recordEndpointBudgetObservations(endpoint);
  }

  deleteEndpoint(endpointId: string): void {
    this.db.query("DELETE FROM agent_endpoints WHERE id = ?1").run(endpointId);
  }

  /**
   * Remove an agent row and its endpoint rows. `agents.id` has no incoming
   * foreign keys — endpoint/agent rows reference `actors`, not `agents` — so
   * this cannot hit RESTRICT; the retention planner's rules are the gate.
   */
  deleteAgent(agentId: string): void {
    this.db.query("DELETE FROM agent_endpoints WHERE agent_id = ?1").run(agentId);
    this.db.query("DELETE FROM agents WHERE id = ?1").run(agentId);
  }

  /**
   * Remove an actor row. Every referencing table that RESTRICTs on actors
   * (messages, message_reactions, invocations, flights, collaboration_records,
   * collaboration_events) makes this throw loudly rather than silently cascade
   * — a throw here means the retention planner missed a reference.
   */
  deleteActor(actorId: string): void {
    this.db.query("DELETE FROM actors WHERE id = ?1").run(actorId);
  }

  /**
   * Authoritative structural references that keep an agent row live, mirroring
   * the registry-retention planner: any remaining endpoint row, a non-terminal
   * flight, or an invocation that lacks a terminal flight. Conversation
   * membership deliberately does not count — channels auto-enrol every agent,
   * so membership is not evidence of life. The sweep checks this before
   * journaling agent.delete so journal/snapshot drift cannot retire a
   * still-referenced agent.
   */
  agentReferenceCount(agentId: string): number {
    const terminal = "('completed','failed','cancelled')";
    const queries = [
      "SELECT count(*) AS n FROM agent_endpoints WHERE agent_id = ?1",
      `SELECT count(*) AS n FROM flights WHERE target_agent_id = ?1 AND state NOT IN ${terminal}`,
      `SELECT count(*) AS n
         FROM invocations i
        WHERE i.target_agent_id = ?1
          AND COALESCE(i.state, '') NOT IN ${terminal}
          AND NOT EXISTS (SELECT 1 FROM flights f WHERE f.invocation_id = i.id AND f.state IN ${terminal})`,
    ];
    let total = 0;
    for (const sql of queries) {
      const row = this.db.query(sql).get(agentId) as { n: number } | null;
      total += row?.n ?? 0;
    }
    return total;
  }

  /** Fast short-circuiting equivalent of `agentReferenceCount(agentId) > 0`. */
  hasAgentReference(agentId: string): boolean {
    const terminal = "('completed','failed','cancelled')";
    const queries = [
      "SELECT 1 AS hit FROM agent_endpoints WHERE agent_id = ?1 LIMIT 1",
      `SELECT 1 AS hit FROM flights WHERE target_agent_id = ?1 AND state NOT IN ${terminal} LIMIT 1`,
      `SELECT 1 AS hit
         FROM invocations i
        WHERE i.target_agent_id = ?1
          AND COALESCE(i.state, '') NOT IN ${terminal}
          AND NOT EXISTS (SELECT 1 FROM flights f WHERE f.invocation_id = i.id AND f.state IN ${terminal})
        LIMIT 1`,
    ];
    for (const sql of queries) {
      if (this.db.query(sql).get(agentId)) return true;
    }
    return false;
  }

  /**
   * Bulk plan-time check matching `agentReferenceCount(id) > 0` across a
   * candidate set, so retention sweeps do not queue thousands of deletes that
   * SQLite is guaranteed to veto at write time.
   */
  referencedAgentIds(
    candidateIds: ReadonlyArray<string>,
    options: { excludeEndpointRows?: ReadonlySet<string> } = {},
  ): Set<string> {
    const referenced = new Set<string>();
    if (candidateIds.length === 0) return referenced;
    const terminal = "('completed','failed','cancelled')";
    const checks = [
      `SELECT c.value AS id FROM json_each(?1) c WHERE EXISTS (SELECT 1 FROM flights f WHERE f.target_agent_id = c.value AND f.state NOT IN ${terminal})`,
      `SELECT c.value AS id FROM json_each(?1) c WHERE EXISTS (
         SELECT 1 FROM invocations i
          WHERE i.target_agent_id = c.value
            AND COALESCE(i.state, '') NOT IN ${terminal}
            AND NOT EXISTS (SELECT 1 FROM flights f WHERE f.invocation_id = i.id AND f.state IN ${terminal})
       )`,
    ];
    if (!options.excludeEndpointRows || options.excludeEndpointRows.size === 0) {
      checks.unshift(
        "SELECT c.value AS id FROM json_each(?1) c WHERE EXISTS (SELECT 1 FROM agent_endpoints e WHERE e.agent_id = c.value)",
      );
      this.collectReferencedIds(candidateIds, checks, referenced);
      return referenced;
    }
    const remaining = this.collectReferencedIds(candidateIds, checks, referenced);
    if (remaining.length > 0) {
      const endpointStmt = this.db.query(
        `SELECT e.agent_id AS agent_id, e.id AS id
           FROM json_each(?1) c
           JOIN agent_endpoints e ON e.agent_id = c.value`,
      );
      for (let offset = 0; offset < remaining.length; offset += 500) {
        const chunk = remaining.slice(offset, offset + 500);
        const rows = endpointStmt.all(JSON.stringify(chunk)) as Array<{ agent_id: string; id: string }>;
        for (const row of rows) {
          if (!options.excludeEndpointRows.has(row.id)) referenced.add(row.agent_id);
        }
      }
    }
    return referenced;
  }

  /**
   * Authoritative references to an actor id: every ON DELETE RESTRICT foreign
   * key into actors, the collaboration ownership columns (SET NULL — silent
   * erasure otherwise), plus a surviving agents row and its endpoint rows
   * (both silently consumed by CASCADE otherwise). Conversation membership is
   * deliberately excluded — CASCADE drops roster rows, which is the desired
   * outcome for a dead agent. The sweep checks this before journaling
   * actor.delete; deleteActor still throws on a miss.
   */
  actorReferenceCount(actorId: string): number {
    const queries = [
      "SELECT count(*) AS n FROM agents WHERE id = ?1",
      "SELECT count(*) AS n FROM agent_endpoints WHERE agent_id = ?1",
      "SELECT count(*) AS n FROM messages WHERE actor_id = ?1",
      "SELECT count(*) AS n FROM message_reactions WHERE actor_id = ?1",
      "SELECT count(*) AS n FROM invocations WHERE requester_id = ?1 OR target_agent_id = ?1",
      "SELECT count(*) AS n FROM flights WHERE requester_id = ?1 OR target_agent_id = ?1",
      "SELECT count(*) AS n FROM collaboration_records WHERE created_by_id = ?1 OR owner_id = ?1 OR next_move_owner_id = ?1",
      "SELECT count(*) AS n FROM collaboration_events WHERE actor_id = ?1",
    ];
    let total = this.workReader && spineWorkReferencesActor(this.workReader, actorId) ? 1 : 0;
    for (const sql of queries) {
      const row = this.db.query(sql).get(actorId) as { n: number } | null;
      total += row?.n ?? 0;
    }
    return total;
  }

  /** Fast short-circuiting equivalent of `actorReferenceCount(actorId) > 0`. */
  hasActorReference(actorId: string): boolean {
    if (this.workReader && spineWorkReferencesActor(this.workReader, actorId)) return true;
    const queries = [
      "SELECT 1 AS hit FROM agents WHERE id = ?1 LIMIT 1",
      "SELECT 1 AS hit FROM agent_endpoints WHERE agent_id = ?1 LIMIT 1",
      "SELECT 1 AS hit FROM messages WHERE actor_id = ?1 LIMIT 1",
      "SELECT 1 AS hit FROM message_reactions WHERE actor_id = ?1 LIMIT 1",
      "SELECT 1 AS hit FROM invocations WHERE requester_id = ?1 LIMIT 1",
      "SELECT 1 AS hit FROM invocations WHERE target_agent_id = ?1 LIMIT 1",
      "SELECT 1 AS hit FROM flights WHERE requester_id = ?1 LIMIT 1",
      "SELECT 1 AS hit FROM flights WHERE target_agent_id = ?1 LIMIT 1",
      "SELECT 1 AS hit FROM collaboration_records WHERE created_by_id = ?1 LIMIT 1",
      "SELECT 1 AS hit FROM collaboration_records WHERE owner_id = ?1 LIMIT 1",
      "SELECT 1 AS hit FROM collaboration_records WHERE next_move_owner_id = ?1 LIMIT 1",
      "SELECT 1 AS hit FROM collaboration_events WHERE actor_id = ?1 LIMIT 1",
    ];
    for (const sql of queries) {
      if (this.db.query(sql).get(actorId)) return true;
    }
    return false;
  }

  /**
   * Bulk plan-time check matching `actorReferenceCount(id) > 0` across a
   * candidate set, checking cheap/high-hit tables first and narrowing the
   * remaining ids before each subsequent probe.
   */
  referencedActorIds(
    candidateIds: ReadonlyArray<string>,
    options: { excludeAgentRows?: ReadonlySet<string>; excludeEndpointRows?: ReadonlySet<string> } = {},
  ): Set<string> {
    const referenced = new Set<string>();
    if (candidateIds.length === 0) return referenced;
    const checks = [
      "SELECT c.value AS id FROM json_each(?1) c WHERE EXISTS (SELECT 1 FROM collaboration_events e WHERE e.actor_id = c.value)",
      "SELECT c.value AS id FROM json_each(?1) c WHERE EXISTS (SELECT 1 FROM messages m WHERE m.actor_id = c.value)",
      "SELECT c.value AS id FROM json_each(?1) c WHERE EXISTS (SELECT 1 FROM invocations i WHERE i.target_agent_id = c.value)",
      "SELECT c.value AS id FROM json_each(?1) c WHERE EXISTS (SELECT 1 FROM invocations i WHERE i.requester_id = c.value)",
      "SELECT c.value AS id FROM json_each(?1) c WHERE EXISTS (SELECT 1 FROM flights f WHERE f.target_agent_id = c.value)",
      "SELECT c.value AS id FROM json_each(?1) c WHERE EXISTS (SELECT 1 FROM flights f WHERE f.requester_id = c.value)",
      "SELECT c.value AS id FROM json_each(?1) c WHERE EXISTS (SELECT 1 FROM collaboration_records r WHERE r.created_by_id = c.value)",
      "SELECT c.value AS id FROM json_each(?1) c WHERE EXISTS (SELECT 1 FROM collaboration_records r WHERE r.owner_id = c.value)",
      "SELECT c.value AS id FROM json_each(?1) c WHERE EXISTS (SELECT 1 FROM collaboration_records r WHERE r.next_move_owner_id = c.value)",
      "SELECT c.value AS id FROM json_each(?1) c WHERE EXISTS (SELECT 1 FROM message_reactions mr WHERE mr.actor_id = c.value)",
    ];
    // Agents and endpoints scheduled to be deleted earlier in this same sweep
    // will be gone before actor deletes run; only surviving ones veto at plan time.
    const survivingAgentCheck = options.excludeAgentRows
      ? null
      : "SELECT c.value AS id FROM json_each(?1) c WHERE EXISTS (SELECT 1 FROM agents a WHERE a.id = c.value)";
    const survivingEndpointCheck = options.excludeEndpointRows
      ? null
      : "SELECT c.value AS id FROM json_each(?1) c WHERE EXISTS (SELECT 1 FROM agent_endpoints e WHERE e.agent_id = c.value)";
    if (survivingAgentCheck) checks.push(survivingAgentCheck);
    if (survivingEndpointCheck) checks.push(survivingEndpointCheck);

    let remaining = this.collectReferencedIds(candidateIds, checks, referenced);
    if (options.excludeAgentRows && remaining.length > 0) {
      const checkAgents = remaining.filter((id) => !options.excludeAgentRows!.has(id));
      if (checkAgents.length > 0) {
        this.collectReferencedIds(
          checkAgents,
          ["SELECT c.value AS id FROM json_each(?1) c WHERE EXISTS (SELECT 1 FROM agents a WHERE a.id = c.value)"],
          referenced,
        );
        remaining = remaining.filter((id) => !referenced.has(id));
      }
    }
    if (options.excludeEndpointRows && remaining.length > 0) {
      // Only a surviving endpoint (not in excludeEndpointRows) keeps the actor.
      const endpointStmt = this.db.query(
        `SELECT e.agent_id AS agent_id, e.id AS id
           FROM json_each(?1) c
           JOIN agent_endpoints e ON e.agent_id = c.value`,
      );
      for (let offset = 0; offset < remaining.length; offset += 500) {
        const chunk = remaining.slice(offset, offset + 500);
        const rows = endpointStmt.all(JSON.stringify(chunk)) as Array<{ agent_id: string; id: string }>;
        for (const row of rows) {
          if (!options.excludeEndpointRows.has(row.id)) referenced.add(row.agent_id);
        }
      }
      remaining = remaining.filter((id) => !referenced.has(id));
    }
    if (this.workReader && remaining.length > 0) {
      for (const id of remaining) {
        if (spineWorkReferencesActor(this.workReader, id)) referenced.add(id);
      }
    }
    return referenced;
  }

  private collectReferencedIds(
    candidateIds: ReadonlyArray<string>,
    checks: ReadonlyArray<string>,
    referenced: Set<string>,
  ): string[] {
    let remaining = [...candidateIds];
    for (const sql of checks) {
      if (remaining.length === 0) break;
      const stmt = this.db.query(sql);
      const nextRemaining: string[] = [];
      for (let offset = 0; offset < remaining.length; offset += 500) {
        const chunk = remaining.slice(offset, offset + 500);
        const rows = stmt.all(JSON.stringify(chunk)) as Array<{ id: string }>;
        if (rows.length === 0) {
          nextRemaining.push(...chunk);
          continue;
        }
        const matched = new Set<string>();
        for (const row of rows) {
          referenced.add(row.id);
          matched.add(row.id);
        }
        for (const id of chunk) {
          if (!matched.has(id)) nextRemaining.push(id);
        }
      }
      remaining = nextRemaining;
    }
    return remaining;
  }

  private markRuntimeSessionsForEndpointEnded(
    endpointId: string,
    keepSessionId: string | null,
    observedAt: number,
  ): void {
    const expiresAt = observedAt + RUNTIME_SESSION_RETENTION_MS;
    if (keepSessionId) {
      this.db.query(
        `UPDATE runtime_sessions
         SET state = CASE WHEN state IN ('offline', 'superseded') THEN state ELSE 'superseded' END,
             ended_at = COALESCE(ended_at, ?1),
             expires_at = COALESCE(expires_at, ?2),
             updated_at = ?3
         WHERE endpoint_id = ?4 AND id != ?5`,
      ).run(observedAt, expiresAt, observedAt, endpointId, keepSessionId);
      this.db.query(
        `UPDATE runtime_session_aliases
         SET expires_at = COALESCE(expires_at, ?1),
             last_seen_at = CASE WHEN last_seen_at > ?2 THEN last_seen_at ELSE ?2 END
         WHERE endpoint_id = ?3 AND session_id != ?4`,
      ).run(expiresAt, observedAt, endpointId, keepSessionId);
      return;
    }

    this.db.query(
      `UPDATE runtime_sessions
       SET state = CASE WHEN state IN ('offline', 'superseded') THEN state ELSE 'superseded' END,
           ended_at = COALESCE(ended_at, ?1),
           expires_at = COALESCE(expires_at, ?2),
           updated_at = ?3
       WHERE endpoint_id = ?4`,
    ).run(observedAt, expiresAt, observedAt, endpointId);
    this.db.query(
      `UPDATE runtime_session_aliases
       SET expires_at = COALESCE(expires_at, ?1),
           last_seen_at = CASE WHEN last_seen_at > ?2 THEN last_seen_at ELSE ?2 END
       WHERE endpoint_id = ?3`,
    ).run(expiresAt, observedAt, endpointId);
  }

  private projectRuntimeSessionForEndpoint(endpoint: AgentEndpoint, observedAt: number): void {
    const primaryAlias = runtimeSessionPrimaryAlias(endpoint);
    if (!primaryAlias) {
      this.markRuntimeSessionsForEndpointEnded(endpoint.id, null, observedAt);
      return;
    }

    const sessionId = runtimeSessionHandleForEndpoint(endpoint, primaryAlias);
    if (!sessionId) {
      this.markRuntimeSessionsForEndpointEnded(endpoint.id, null, observedAt);
      return;
    }
    const lastSeenAt = endpointRuntimeSessionLastSeenAt(endpoint, observedAt);
    const startedAt = endpointRuntimeSessionStartedAt(endpoint, lastSeenAt);
    const terminal = endpointRuntimeSessionIsTerminal(endpoint);
    const endedAt = terminal ? lastSeenAt : null;
    const expiresAt = terminal ? lastSeenAt + RUNTIME_SESSION_RETENTION_MS : null;
    const aliases = endpointRuntimeSessionAliases(endpoint, sessionId);

    this.markRuntimeSessionsForEndpointEnded(endpoint.id, sessionId, lastSeenAt);
    this.db.query(
      `INSERT INTO runtime_sessions (
        id, agent_id, endpoint_id, node_id, harness, transport, state, primary_alias,
        external_session_id, cwd, project_root, started_at, last_seen_at, ended_at,
        expires_at, metadata_json, updated_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
      ON CONFLICT(id) DO UPDATE SET
        agent_id = excluded.agent_id,
        endpoint_id = excluded.endpoint_id,
        node_id = excluded.node_id,
        harness = excluded.harness,
        transport = excluded.transport,
        state = excluded.state,
        primary_alias = excluded.primary_alias,
        external_session_id = excluded.external_session_id,
        cwd = excluded.cwd,
        project_root = excluded.project_root,
        started_at = COALESCE(runtime_sessions.started_at, excluded.started_at),
        last_seen_at = CASE
          WHEN runtime_sessions.last_seen_at > excluded.last_seen_at THEN runtime_sessions.last_seen_at
          ELSE excluded.last_seen_at
        END,
        ended_at = excluded.ended_at,
        expires_at = excluded.expires_at,
        metadata_json = excluded.metadata_json,
        updated_at = excluded.updated_at`,
    ).run(
      sessionId,
      endpoint.agentId,
      endpoint.id,
      endpoint.nodeId,
      endpoint.harness,
      endpoint.transport,
      terminal ? endpointRuntimeSessionState(endpoint) : endpoint.state,
      primaryAlias,
      endpointRuntimeSessionExternalId(endpoint),
      endpoint.cwd ?? null,
      endpoint.projectRoot ?? null,
      startedAt,
      lastSeenAt,
      endedAt,
      expiresAt,
      stringify(endpoint.metadata),
      observedAt,
    );

    this.upsertRuntimeSessionAliases(endpoint, sessionId, aliases, lastSeenAt, expiresAt);
  }

  private upsertRuntimeSessionAliases(
    endpoint: AgentEndpoint,
    sessionId: string,
    aliases: RuntimeSessionAliasInput[],
    lastSeenAt: number,
    expiresAt: number | null,
  ): void {
    for (const alias of aliases) {
      this.db.query(
        `INSERT INTO runtime_session_aliases (
          alias, session_id, alias_kind, agent_id, endpoint_id, node_id, harness, transport,
          first_seen_at, last_seen_at, expires_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
        ON CONFLICT(alias, session_id) DO UPDATE SET
          alias_kind = excluded.alias_kind,
          agent_id = excluded.agent_id,
          endpoint_id = excluded.endpoint_id,
          node_id = excluded.node_id,
          harness = excluded.harness,
          transport = excluded.transport,
          last_seen_at = excluded.last_seen_at,
          expires_at = excluded.expires_at`,
      ).run(
        alias.alias,
        sessionId,
        alias.aliasKind,
        endpoint.agentId,
        endpoint.id,
        endpoint.nodeId,
        endpoint.harness,
        endpoint.transport,
        lastSeenAt,
        lastSeenAt,
        expiresAt,
      );
    }

    const aliasValues = aliases.map((alias) => alias.alias);
    if (aliasValues.length === 0) {
      this.db.query("DELETE FROM runtime_session_aliases WHERE session_id = ?1").run(sessionId);
      return;
    }
    const placeholders = aliasValues.map(() => "?").join(", ");
    this.db.query(
      `DELETE FROM runtime_session_aliases
       WHERE session_id = ? AND alias NOT IN (${placeholders})`,
    ).run(sessionId, ...aliasValues);
  }

  // Only the post-commit Spine projection uses this bounded fast path. The
  // ledger's unique turn key remains authoritative after eviction or restart.
  private readonly projectedTurns = new Map<string, string>();

  recordEndpointBudgetObservations(endpoint: AgentEndpoint): void {
    const observations = budgetObservationsFromEndpoint(endpoint, currentTimestampMs());
    for (const record of observations.usage) {
      const fingerprint = this.spinePrimary && record.source === "provider_reported"
        ? JSON.stringify(record) : undefined;
      if (fingerprint && this.projectedTurns.get(endpoint.id) === fingerprint) continue;
      this.recordHarnessUsage(record);
      if (fingerprint) {
        this.projectedTurns.set(endpoint.id, fingerprint);
        if (this.projectedTurns.size > 512) this.projectedTurns.delete(this.projectedTurns.keys().next().value!);
      }
    }
    // Prune before writing, so a batch is never deleted in the call that
    // recorded it.
    const now = currentTimestampMs();
    if (observations.quotaWindows.length > 0 && now - this.lastQuotaHistoryPruneAt >= QUOTA_HISTORY_PRUNE_INTERVAL_MS) {
      this.lastQuotaHistoryPruneAt = now;
      this.pruneBudgetQuotaHistory(now);
    }
    for (const snapshot of observations.quotaWindows) {
      this.recordBudgetQuotaWindowSnapshot(snapshot);
    }
  }

  /**
   * Drop hourly quota history older than the charted week. Current-window rows
   * (`budget:quota:<hash>`) are one per window and are never pruned here.
   */
  pruneBudgetQuotaHistory(now = currentTimestampMs()): number {
    const result = this.db.query(
      `DELETE FROM budget_quota_window_snapshots
       WHERE id LIKE 'budget:quota:history:%' AND captured_at < ?1`,
    ).run(now - QUOTA_HISTORY_RETENTION_MS) as { changes?: number };
    return result.changes ?? 0;
  }

  // A lifetime snapshot and provider turns are overlapping views. Keep
  // attributed turns intact and store only the unallocated snapshot balance.
  // Recompute that balance for late turns as well as for transcript rescans.
  private recordHarnessUsage(input: BudgetUsageRecord): void {
    const record = withWriteTimestampsMs(input);
    if (!record.sessionId) return this.recordBudgetUsageEvent(record);
    (this.db as SQLiteTransactionalDatabase).transaction(() => {
      const turn = record.source === "provider_reported";
      const previous = this.db.query(
        `SELECT * FROM budget_usage_events WHERE session_id = ?1 AND harness IS ?2
         AND id LIKE 'budget:usage:%' AND source IN ('provider_session_snapshot','observed_transcript')
         ORDER BY occurred_at DESC LIMIT 1`,
      ).get(record.sessionId!, record.harness ?? null) as BudgetUsageRow | null;
      const prior = previous && budgetUsageFromRow(previous);
      if (turn) {
        const covered = prior && prior.occurredAt >= record.occurredAt;
        this.recordBudgetUsageEvent(covered && record.billingMode === "unknown" && !record.billedUsd
          ? { ...record, billingMode: prior.billingMode } : record);
        if (!covered) return;
      }
      const original = prior?.metadata?.snapshot as Partial<BudgetUsageRecord> | undefined;
      const snapshot = turn ? { ...prior!, ...original } : { ...record };
      if (!turn && prior) {
        if ((snapshot.totalTokens ?? 0) < (original?.totalTokens ?? prior.totalTokens ?? 0)) return;
        if (snapshot.occurredAt < prior.occurredAt) return;
        if (snapshot.billingMode === "unknown" && !snapshot.billedUsd) snapshot.billingMode = prior.billingMode;
        snapshot.agentId ??= prior.agentId;
        snapshot.endpointId ??= prior.endpointId;
        snapshot.createdAt = prior.createdAt;
        // Refresh legacy endpoint-keyed observations in place.
        snapshot.id = prior.id;
        snapshot.dedupKey = prior.dedupKey;
        snapshot.source = prior.source;
      }
      // A quota/plan snapshot can arrive after its turn receipts. Attribute
      // only otherwise unclassified turns within its coverage, never invoices.
      if (!turn && snapshot.billingMode && snapshot.billingMode !== "unknown") {
        this.db.query(
          `UPDATE budget_usage_events SET metadata_json = json_set(COALESCE(metadata_json, '{}'), '$.billingMode', ?1),
            billed_usd = CASE WHEN ?1 = 'subscription' THEN 0 ELSE billed_usd END
           WHERE session_id = ?2 AND harness IS ?3 AND id LIKE 'budget:usage:%'
             AND source = 'provider_reported' AND occurred_at <= ?4 AND COALESCE(billed_usd, 0) = 0
             AND COALESCE(json_extract(metadata_json, '$.billingMode'), 'unknown') = 'unknown'`,
        ).run(snapshot.billingMode, record.sessionId!, record.harness ?? null, snapshot.occurredAt);
      }
      const allocated = this.db.query(
        `SELECT sum(input_tokens) AS inputTokens, sum(output_tokens) AS outputTokens,
          sum(cache_read_input_tokens) AS cacheReadInputTokens,
          sum(cache_creation_input_tokens) AS cacheCreationInputTokens,
          sum(reasoning_output_tokens) AS reasoningOutputTokens, sum(total_tokens) AS totalTokens,
          sum(estimated_usd) AS estimatedUsd, sum(billed_usd) AS billedUsd
         FROM budget_usage_events WHERE session_id = ?1 AND harness IS ?2
          AND id LIKE 'budget:usage:%' AND source = 'provider_reported' AND occurred_at <= ?3`,
      ).get(record.sessionId!, record.harness ?? null, snapshot.occurredAt) as BudgetUsageRecord;
      if (allocated.totalTokens || allocated.billedUsd || allocated.estimatedUsd) {
        const counters: Partial<BudgetUsageRecord> = {};
        for (const key of ["inputTokens", "outputTokens", "cacheReadInputTokens", "cacheCreationInputTokens",
          "reasoningOutputTokens", "totalTokens", "estimatedUsd", "billedUsd"] as const) {
          const value = snapshot[key];
          if (value == null) continue;
          counters[key] = value;
          snapshot[key] = Math.max(0, value - (allocated[key] ?? 0));
        }
        snapshot.metadata = { ...snapshot.metadata, snapshot: counters };
        // Only the residual may shrink, never an attributed turn.
        if (prior) this.db.query("DELETE FROM budget_usage_events WHERE id = ?1").run(prior.id);
        if (snapshot.totalTokens === 0 && !snapshot.billedUsd) return;
      }
      this.recordBudgetUsageEvent(snapshot);
    })();
  }

  recordBudgetUsageEvent(record: BudgetUsageRecord): void {
    const mode = budgetMode(record.billingMode ?? record.metadata?.billingMode);
    const input = record.inputTokens ?? (record.cacheReadInputTokens ?? 0) + (record.cacheCreationInputTokens ?? 0);
    const output = record.outputTokens ?? record.reasoningOutputTokens ?? 0;
    // A later cost-only receipt can enrich a token-bearing record without
    // resetting its counters. On first write, absent buckets start at zero.
    const total = record.totalTokens ?? (record.inputTokens != null || record.outputTokens != null || input || output
      ? input + output : null);
    const createdAt = writeTimestampMs(record.createdAt) ?? currentTimestampMs();
    const result = this.db.query(
      `INSERT INTO budget_usage_events (
        id, scope, source, provider, harness, transport, model, agent_id, endpoint_id,
        session_id, project_root, conversation_id, message_id, invocation_id, flight_id,
        work_id, occurred_at, input_tokens, output_tokens, reasoning_output_tokens,
        cache_creation_input_tokens, cache_read_input_tokens, total_tokens, estimated_usd,
        billed_usd, currency, dedup_key, metadata_json, created_at
      ) VALUES (
        ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15,
        ?16, ?17, ?18, ?19, ?20, ?21, ?22, COALESCE(?23, 0), ?24, ?25, ?26, ?27, ?28, ?29
      )
      ON CONFLICT DO UPDATE SET
        provider = COALESCE(excluded.provider, provider),
        harness = COALESCE(excluded.harness, harness),
        transport = COALESCE(excluded.transport, transport),
        model = COALESCE(excluded.model, model),
        agent_id = COALESCE(excluded.agent_id, agent_id),
        endpoint_id = COALESCE(excluded.endpoint_id, endpoint_id),
        session_id = COALESCE(excluded.session_id, session_id),
        project_root = COALESCE(excluded.project_root, project_root),
        conversation_id = COALESCE(excluded.conversation_id, conversation_id),
        message_id = COALESCE(excluded.message_id, message_id),
        invocation_id = COALESCE(excluded.invocation_id, invocation_id),
        flight_id = COALESCE(excluded.flight_id, flight_id),
        work_id = COALESCE(excluded.work_id, work_id),
        currency = COALESCE(excluded.currency, currency),
        occurred_at = CASE WHEN occurred_at IS NULL OR excluded.occurred_at > occurred_at THEN excluded.occurred_at ELSE occurred_at END,
        input_tokens = CASE WHEN input_tokens IS NULL OR excluded.input_tokens > input_tokens THEN excluded.input_tokens ELSE input_tokens END,
        output_tokens = CASE WHEN output_tokens IS NULL OR excluded.output_tokens > output_tokens THEN excluded.output_tokens ELSE output_tokens END,
        reasoning_output_tokens = CASE WHEN reasoning_output_tokens IS NULL OR excluded.reasoning_output_tokens > reasoning_output_tokens THEN excluded.reasoning_output_tokens ELSE reasoning_output_tokens END,
        cache_creation_input_tokens = CASE WHEN cache_creation_input_tokens IS NULL OR excluded.cache_creation_input_tokens > cache_creation_input_tokens THEN excluded.cache_creation_input_tokens ELSE cache_creation_input_tokens END,
        cache_read_input_tokens = CASE WHEN cache_read_input_tokens IS NULL OR excluded.cache_read_input_tokens > cache_read_input_tokens THEN excluded.cache_read_input_tokens ELSE cache_read_input_tokens END,
        total_tokens = CASE WHEN total_tokens IS NULL OR excluded.total_tokens > total_tokens THEN excluded.total_tokens ELSE total_tokens END,
        estimated_usd = CASE WHEN estimated_usd IS NULL OR excluded.estimated_usd > estimated_usd THEN excluded.estimated_usd ELSE estimated_usd END,
        billed_usd = CASE
          WHEN json_extract(excluded.metadata_json, '$.billingMode') = 'subscription' THEN 0
          WHEN json_extract(excluded.metadata_json, '$.billingMode') = 'unknown'
            AND json_extract(metadata_json, '$.billingMode') = 'subscription' THEN 0
          WHEN json_extract(metadata_json, '$.billingMode') = 'subscription' THEN excluded.billed_usd
          WHEN billed_usd IS NULL OR excluded.billed_usd > billed_usd THEN excluded.billed_usd ELSE billed_usd END,
        metadata_json = CASE WHEN json_extract(excluded.metadata_json, '$.billingMode') = 'unknown'
          AND json_extract(metadata_json, '$.billingMode') IN ('api','subscription')
          THEN json_set(excluded.metadata_json, '$.billingMode', json_extract(metadata_json, '$.billingMode'))
          ELSE excluded.metadata_json END
      WHERE scope = excluded.scope AND source = excluded.source
        AND dedup_key IS excluded.dedup_key
        AND occurred_at <= excluded.occurred_at
        AND (flight_id IS NULL OR excluded.flight_id IS NULL OR flight_id = excluded.flight_id)
        AND (invocation_id IS NULL OR excluded.invocation_id IS NULL OR invocation_id = excluded.invocation_id)
        AND (work_id IS NULL OR excluded.work_id IS NULL OR work_id = excluded.work_id)
        AND (session_id IS NULL OR excluded.session_id IS NULL OR session_id = excluded.session_id)
        AND (total_tokens IS NULL OR ?23 IS NULL OR excluded.total_tokens >= total_tokens)`,
    ).run(
      record.id,
      record.scope,
      record.source,
      record.provider ?? null,
      record.harness ?? null,
      record.transport ?? null,
      record.model ?? null,
      record.agentId ?? null,
      record.endpointId ?? null,
      record.sessionId ?? null,
      record.projectRoot ?? null,
      record.conversationId ?? null,
      record.messageId ?? null,
      record.invocationId ?? null,
      record.flightId ?? null,
      record.workId ?? null,
      writeTimestampMs(record.occurredAt),
      input,
      output,
      record.reasoningOutputTokens ?? 0,
      record.cacheCreationInputTokens ?? 0,
      record.cacheReadInputTokens ?? 0,
      total,
      record.estimatedUsd ?? null,
      mode === "subscription" ? 0 : record.billedUsd ?? null,
      record.currency ?? "USD",
      record.dedupKey ?? null,
      stringify({ ...record.metadata, billingMode: mode }),
      createdAt,
    ) as { changes?: number };
    // Recovery can replay the original, older flight after an unlinked
    // provider update. Fill only absent links; never rewind counters or
    // transfer an already-attributed turn to another flight.
    if (result.changes === 0 && record.id.startsWith("budget:usage:") && record.source === "provider_reported"
      && record.flightId && record.invocationId) {
      this.db.query(`UPDATE budget_usage_events SET flight_id = ?2, invocation_id = ?3,
        work_id = COALESCE(work_id, ?4), conversation_id = COALESCE(conversation_id, ?5),
        message_id = COALESCE(message_id, ?6)
        WHERE id = ?1 AND dedup_key = ?7 AND source = 'provider_reported' AND scope = ?8
          AND (flight_id IS NULL OR flight_id = ?2) AND (invocation_id IS NULL OR invocation_id = ?3)
          AND (work_id IS NULL OR ?4 IS NULL OR work_id = ?4)
          AND (flight_id IS NULL OR invocation_id IS NULL OR (work_id IS NULL AND ?4 IS NOT NULL))`)
        .run(record.id, record.flightId, record.invocationId, record.workId ?? null, record.conversationId ?? null,
          record.messageId ?? null, record.dedupKey ?? null, record.scope);
    }
  }

  budget(query: import("./broker-budget.js").BudgetQuery, spine?: ControlPlaneSqliteDatabase) {
    if (query.kind === "workRun") return readWorkRunUsage(this.readDb, query.id, spine);
    if (query.kind === "ingest" || query.kind === "observations") {
      (this.db as SQLiteTransactionalDatabase).transaction(() => {
        for (const record of query.records) {
          if (query.kind === "observations") this.recordHarnessUsage(record);
          else this.recordBudgetUsageEvent(record);
        }
      })();
      return { ok: true, accepted: query.records.length };
    }
    return query.kind === "summary" ? this.summarizeBudgetUsage(query.filters)
      : { usage: this.listBudgetUsageEvents(query.filters) };
  }

  private budgetWhere(options: BudgetUsageListOptions) {
    const predicates: string[] = [];
    const params: SQLiteBinding[] = [];
    const addPredicate = (sql: string, value: SQLiteBinding): void => {
      predicates.push(sql);
      params.push(value);
    };

    if (options.scope) addPredicate("scope = ?", options.scope);
    if (options.workId) addPredicate("work_id = ?", options.workId);
    if (options.provider) addPredicate("provider = ?", options.provider);
    if (options.agentId) addPredicate("agent_id = ?", options.agentId);
    if (options.endpointId) addPredicate("endpoint_id = ?", options.endpointId);
    if (options.sessionId) addPredicate("session_id = ?", options.sessionId);
    if (options.invocationId) addPredicate("invocation_id = ?", options.invocationId);
    if (options.flightId) addPredicate("flight_id = ?", options.flightId);
    if (typeof options.since === "number") addPredicate("occurred_at >= ?", options.since);
    if (typeof options.until === "number") addPredicate("occurred_at <= ?", options.until);

    const where = predicates.length > 0 ? `WHERE ${predicates.join(" AND ")}` : "";
    return { where, params };
  }

  summarizeBudgetUsage(options: BudgetUsageListOptions = {}): BudgetUsageSummary {
    const { where, params } = this.budgetWhere(options);
    type SummaryRow = BudgetUsageTotals & {
      mode: BudgetBillingMode; models: string; sources: string; firstOccurredAt: number; lastOccurredAt: number;
    };
    // One indexed scan; at most three groups cross the SQLite boundary.
    const rows = queryAllDynamic<SummaryRow>(this.readDb, `SELECT
        CASE json_extract(metadata_json, '$.billingMode')
          WHEN 'subscription' THEN 'subscription' WHEN 'api' THEN 'api' ELSE 'unknown' END AS mode,
        count(*) AS eventCount, count(*) - count(estimated_usd) AS unpricedEventCount,
        min(occurred_at) AS firstOccurredAt, max(occurred_at) AS lastOccurredAt,
        total(input_tokens) AS inputTokens, total(output_tokens) AS outputTokens,
        total(reasoning_output_tokens) AS reasoningOutputTokens,
        total(cache_read_input_tokens) AS cacheRead, total(cache_creation_input_tokens) AS cacheWrite,
        total(COALESCE(total_tokens, COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0))) AS totalTokens,
        sum(estimated_usd) AS estimatedUsd, sum(billed_usd) AS billedUsd,
        json_group_array(DISTINCT model) FILTER (WHERE model IS NOT NULL) AS models,
        json_group_array(DISTINCT source) AS sources
      FROM budget_usage_events ${where} GROUP BY mode ORDER BY mode`, params);
    const empty = (): BudgetUsageTotals => ({
      eventCount: 0, unpricedEventCount: 0, inputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0,
      cacheRead: 0, cacheWrite: 0, totalTokens: 0, estimatedUsd: null, billedUsd: null,
    });
    const byBillingMode = { api: empty(), subscription: empty(), unknown: empty() };
    const all = empty();
    for (const { mode, models, sources, firstOccurredAt, lastOccurredAt, ...totals } of rows) {
      if (mode === "subscription") totals.billedUsd = 0; // Includes legacy unpriced snapshots.
      byBillingMode[mode] = totals;
      for (const key of Object.keys(all) as (keyof BudgetUsageTotals)[]) {
        const value = totals[key];
        if (value != null) all[key] = (all[key] ?? 0) + value;
      }
    }
    const distinct = <T extends string>(key: "models" | "sources") =>
      [...new Set(rows.flatMap(row => JSON.parse(row[key]) as T[]))].sort();
    return {
      ...all, byBillingMode, billingModes: rows.map(row => row.mode),
      firstOccurredAt: rows.length ? Math.min(...rows.map(row => row.firstOccurredAt)) : null,
      lastOccurredAt: rows.length ? Math.max(...rows.map(row => row.lastOccurredAt)) : null,
      models: distinct("models"), sources: distinct("sources"),
    };
  }

  listBudgetUsageEvents(options: BudgetUsageListOptions = {}): BudgetUsageRecord[] {
    const { where, params } = this.budgetWhere(options);
    const rows = queryAllDynamic<BudgetUsageRow>(
      this.readDb,
      `SELECT *
      FROM budget_usage_events
      ${where}
      ORDER BY occurred_at DESC, created_at DESC
      LIMIT ?`,
      [...params, normalizedListLimit(options.limit)],
    );
    return rows.map(budgetUsageFromRow);
  }

  recordBudgetQuotaWindowSnapshot(snapshot: BudgetQuotaWindowSnapshot): void {
    const createdAt = writeTimestampMs(snapshot.createdAt) ?? currentTimestampMs();
    this.db.query(
      `INSERT INTO budget_quota_window_snapshots (
        id, source, provider, harness, transport, model, agent_id, endpoint_id,
        session_id, user_id, account_id, plan_type, label, window_kind, used_percent,
        percent_remaining, used, limit_value, reset_at, window_ms, captured_at,
        metadata_json, created_at
      ) VALUES (
        ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15,
        ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23
      )
      ON CONFLICT(id) DO UPDATE SET
        source = excluded.source,
        provider = excluded.provider,
        harness = excluded.harness,
        transport = excluded.transport,
        model = excluded.model,
        agent_id = excluded.agent_id,
        endpoint_id = excluded.endpoint_id,
        session_id = excluded.session_id,
        user_id = excluded.user_id,
        account_id = excluded.account_id,
        plan_type = excluded.plan_type,
        label = excluded.label,
        window_kind = excluded.window_kind,
        used_percent = excluded.used_percent,
        percent_remaining = excluded.percent_remaining,
        used = excluded.used,
        limit_value = excluded.limit_value,
        reset_at = excluded.reset_at,
        window_ms = excluded.window_ms,
        captured_at = excluded.captured_at,
        metadata_json = excluded.metadata_json,
        created_at = excluded.created_at`,
    ).run(
      snapshot.id,
      snapshot.source,
      snapshot.provider ?? null,
      snapshot.harness ?? null,
      snapshot.transport ?? null,
      snapshot.model ?? null,
      snapshot.agentId ?? null,
      snapshot.endpointId ?? null,
      snapshot.sessionId ?? null,
      snapshot.userId ?? null,
      snapshot.accountId ?? null,
      snapshot.planType ?? null,
      snapshot.label,
      snapshot.windowKind ?? null,
      snapshot.usedPercent ?? null,
      snapshot.percentRemaining ?? null,
      snapshot.used ?? null,
      snapshot.limit ?? null,
      writeTimestampMs(snapshot.resetAt) ?? null,
      snapshot.windowMs ?? null,
      writeTimestampMs(snapshot.capturedAt),
      stringify(snapshot.metadata),
      createdAt,
    );
  }

  listBudgetQuotaWindowSnapshots(options: BudgetQuotaWindowListOptions = {}): BudgetQuotaWindowSnapshot[] {
    const predicates: string[] = [];
    const params: SQLiteBinding[] = [];
    const addPredicate = (sql: string, value: SQLiteBinding): void => {
      predicates.push(sql);
      params.push(value);
    };

    if (options.source) addPredicate("source = ?", options.source);
    if (options.provider) addPredicate("provider = ?", options.provider);
    if (options.agentId) addPredicate("agent_id = ?", options.agentId);
    if (options.endpointId) addPredicate("endpoint_id = ?", options.endpointId);
    if (options.sessionId) addPredicate("session_id = ?", options.sessionId);
    if (options.label) addPredicate("label = ?", options.label);
    if (typeof options.since === "number") addPredicate("captured_at >= ?", options.since);
    if (typeof options.until === "number") addPredicate("captured_at <= ?", options.until);

    const where = predicates.length > 0 ? `WHERE ${predicates.join(" AND ")}` : "";
    const rows = queryAllDynamic<BudgetQuotaWindowRow>(
      this.readDb,
      `SELECT *
      FROM budget_quota_window_snapshots
      ${where}
      ORDER BY captured_at DESC, created_at DESC
      LIMIT ?`,
      [...params, normalizedListLimit(options.limit)],
    );
    return rows.map(budgetQuotaWindowFromRow);
  }

  upsertConversation(conversation: ConversationDefinition): void {
    (this.db as SQLiteTransactionalDatabase).transaction((nextConversation: ConversationDefinition) => {
      this.db.query(
        `INSERT INTO conversations (
          id, kind, title, visibility, share_mode, authority_node_id, topic,
          parent_conversation_id, message_id, metadata_json, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
        ON CONFLICT(id) DO UPDATE SET
          kind = excluded.kind,
          title = excluded.title,
          visibility = excluded.visibility,
          share_mode = excluded.share_mode,
          authority_node_id = excluded.authority_node_id,
          topic = excluded.topic,
          parent_conversation_id = excluded.parent_conversation_id,
          message_id = excluded.message_id,
          metadata_json = excluded.metadata_json`,
      ).run(
        nextConversation.id,
        nextConversation.kind,
        nextConversation.title,
        nextConversation.visibility,
        nextConversation.shareMode,
        nextConversation.authorityNodeId,
        nextConversation.topic ?? null,
        nextConversation.parentConversationId ?? null,
        nextConversation.messageId ?? null,
        stringify(nextConversation.metadata),
        currentTimestampMs(),
      );
      this.db.query("DELETE FROM conversation_members WHERE conversation_id = ?1").run(nextConversation.id);
      for (const participantId of nextConversation.participantIds) {
        this.db.query(
          "INSERT OR REPLACE INTO conversation_members (conversation_id, actor_id) VALUES (?1, ?2)",
        ).run(nextConversation.id, participantId);
      }
    })(conversation);
  }

  upsertBinding(binding: ConversationBinding): void {
    this.db.query(
      `INSERT INTO bindings (
        id, conversation_id, platform, mode, external_channel_id, external_thread_id, metadata_json
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
      ON CONFLICT(id) DO UPDATE SET
        conversation_id = excluded.conversation_id,
        platform = excluded.platform,
        mode = excluded.mode,
        external_channel_id = excluded.external_channel_id,
        external_thread_id = excluded.external_thread_id,
        metadata_json = excluded.metadata_json`,
    ).run(
      binding.id,
      binding.conversationId,
      binding.platform,
      binding.mode,
      binding.externalChannelId,
      binding.externalThreadId ?? null,
      stringify(binding.metadata),
    );
  }

  recordMessage(message: MessageRecord): ThreadEventEnvelope[] {
    const activityItem = this.projectMessageActivity(message);
    const threadMessageEvent = readChatMessageCorrection(message.metadata) ? null : this.buildThreadMessageEvent(message, this.readDb);
    let threadEvents: ThreadEventEnvelope[] = [];
    (this.db as SQLiteTransactionalDatabase).transaction((
      nextMessage: MessageRecord,
      nextActivityItem: ActivityItem,
      nextThreadMessageEvent: ThreadEventInsert | null,
    ) => {
      this.db.query(
        `INSERT INTO messages (
          id, conversation_id, actor_id, origin_node_id, class, body, reply_to_message_id,
          thread_conversation_id, speech_json, audience_json, visibility, policy, metadata_json, created_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14)
        ON CONFLICT(id) DO UPDATE SET
          conversation_id = excluded.conversation_id,
          actor_id = excluded.actor_id,
          origin_node_id = excluded.origin_node_id,
          class = excluded.class,
          body = excluded.body,
          reply_to_message_id = excluded.reply_to_message_id,
          thread_conversation_id = excluded.thread_conversation_id,
          speech_json = excluded.speech_json,
          audience_json = excluded.audience_json,
          visibility = excluded.visibility,
          policy = excluded.policy,
          metadata_json = excluded.metadata_json,
          created_at = excluded.created_at`,
      ).run(
        nextMessage.id,
        nextMessage.conversationId,
        nextMessage.actorId,
        nextMessage.originNodeId,
        nextMessage.class,
        nextMessage.body,
        nextMessage.replyToMessageId ?? null,
        nextMessage.threadConversationId ?? null,
        stringify(nextMessage.speech),
        stringify(nextMessage.audience),
        nextMessage.visibility,
        nextMessage.policy,
        stringify(nextMessage.metadata),
        writeTimestampMs(nextMessage.createdAt),
      );
      this.db.query("DELETE FROM message_mentions WHERE message_id = ?1").run(nextMessage.id);
      for (const mention of nextMessage.mentions ?? []) {
        this.db.query(
          "INSERT OR REPLACE INTO message_mentions (message_id, actor_id, label) VALUES (?1, ?2, ?3)",
        ).run(nextMessage.id, mention.actorId, mention.label ?? null);
      }
      this.db.query("DELETE FROM message_attachments WHERE message_id = ?1").run(nextMessage.id);
      for (const attachment of nextMessage.attachments ?? []) {
        this.db.query(
          `INSERT OR REPLACE INTO message_attachments (
            id, message_id, media_type, file_name, blob_key, url, metadata_json, blob_ref_json
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
        ).run(
          attachment.id,
          nextMessage.id,
          attachment.mediaType,
          attachment.fileName ?? null,
          attachment.blobKey ?? null,
          attachment.url ?? null,
          stringify(attachment.metadata),
          stringify(attachment.blob),
        );
      }
      this.recordActivityItem(nextActivityItem);
      threadEvents = nextThreadMessageEvent
        ? [this.appendThreadEvent(nextThreadMessageEvent)]
        : [];
    })(message, activityItem, threadMessageEvent);
    return threadEvents;
  }

  upsertMessageReaction(input: {
    channelId: string;
    messageId: string;
    actorId: string;
    emoji: string;
    createdAt: number;
  }): { replayed: boolean } {
    const message = this.db.query(
      `SELECT id, conversation_id FROM messages WHERE id = ?1`,
    ).get(input.messageId) as { id: string; conversation_id: string } | null;
    if (!message) {
      throw Object.assign(new Error("message not found"), { status: 404, reason: "message_not_found" });
    }
    if (message.conversation_id !== input.channelId) {
      const conversation = this.db.query(
        `SELECT kind, parent_conversation_id FROM conversations WHERE id = ?1`,
      ).get(message.conversation_id) as
        | { kind: string; parent_conversation_id: string | null }
        | null;
      if (
        conversation?.kind !== "thread"
        || conversation.parent_conversation_id !== input.channelId
      ) {
        throw Object.assign(new Error("message is not in this channel"), {
          status: 404,
          reason: "wrong_channel",
        });
      }
    }
    const actor = this.db.query(`SELECT id FROM actors WHERE id = ?1`).get(input.actorId) as
      | { id: string }
      | null;
    if (!actor) {
      throw Object.assign(new Error("actor not found"), { status: 404, reason: "actor_not_found" });
    }
    const result = this.db.query(
      `INSERT OR IGNORE INTO message_reactions (message_id, actor_id, emoji, created_at)
       VALUES (?1, ?2, ?3, ?4)`,
    ).run(input.messageId, input.actorId, input.emoji, writeTimestampMs(input.createdAt)) as { changes: number | bigint };
    return { replayed: Number(result.changes) === 0 };
  }

  removeMessageReaction(input: {
    channelId: string;
    messageId: string;
    actorId: string;
    emoji: string;
  }): { replayed: boolean } {
    const message = this.db.query(
      `SELECT id, conversation_id FROM messages WHERE id = ?1`,
    ).get(input.messageId) as { id: string; conversation_id: string } | null;
    if (!message) {
      throw Object.assign(new Error("message not found"), { status: 404, reason: "message_not_found" });
    }
    if (message.conversation_id !== input.channelId) {
      const conversation = this.db.query(
        `SELECT kind, parent_conversation_id FROM conversations WHERE id = ?1`,
      ).get(message.conversation_id) as
        | { kind: string; parent_conversation_id: string | null }
        | null;
      if (
        conversation?.kind !== "thread"
        || conversation.parent_conversation_id !== input.channelId
      ) {
        throw Object.assign(new Error("message is not in this channel"), {
          status: 404,
          reason: "wrong_channel",
        });
      }
    }
    const result = this.db.query(
      `DELETE FROM message_reactions
       WHERE message_id = ?1 AND actor_id = ?2 AND emoji = ?3`,
    ).run(input.messageId, input.actorId, input.emoji) as { changes: number | bigint };
    return { replayed: Number(result.changes) === 0 };
  }

  listMessageReactions(channelId: string): MessageReactionRecord[] {
    const rows = queryAll<{
      message_id: string;
      actor_id: string;
      emoji: string;
      created_at: number;
    }, [string]>(
      this.readDb,
      `SELECT r.message_id, r.actor_id, r.emoji, r.created_at
       FROM message_reactions r
       JOIN messages m ON m.id = r.message_id
       WHERE m.conversation_id = ?1
          OR m.conversation_id IN (
            SELECT id FROM conversations WHERE parent_conversation_id = ?1
          )
       ORDER BY r.created_at ASC, r.emoji ASC`,
      channelId,
    );
    return rows.map((row) => ({
      messageId: row.message_id,
      actorId: row.actor_id,
      emoji: row.emoji,
      createdAt: row.created_at,
    }));
  }

  deleteLegacyMessageReaction(input: {
    messageId: string;
    actorId: string;
    emoji: string;
  }): number {
    const result = this.db.query(
      `DELETE FROM message_reactions
       WHERE message_id = ?1 AND actor_id = ?2 AND emoji = ?3`,
    ).run(input.messageId, input.actorId, input.emoji) as { changes: number | bigint };
    return Number(result.changes);
  }

  listThreadCollaboration(conversation: ConversationDefinition): ThreadSnapshot["collaboration"] {
    return this.listConversationThreadCollaboration(conversation);
  }

  readCollaborationRecordsByIds(ids: readonly string[]): Map<string, CollaborationRecord> {
    const out = new Map<string, CollaborationRecord>();
    if (ids.length === 0) return out;
    const placeholders = ids.map((_, idx) => `?${idx + 1}`).join(", ");
    const rows = queryAll<CollaborationRecordRow, string[]>(
      this.readDb,
      `SELECT * FROM collaboration_records WHERE id IN (${placeholders})`,
      ...ids,
    );
    for (const row of rows) out.set(row.id, buildCollaborationRecord(row));
    return out;
  }

  readCollaborationEventsByIds(ids: readonly string[]): Map<string, CollaborationEvent> {
    const out = new Map<string, CollaborationEvent>();
    if (ids.length === 0) return out;
    const placeholders = ids.map((_, idx) => `?${idx + 1}`).join(", ");
    const rows = queryAll<CollaborationEventRow, string[]>(
      this.readDb,
      `SELECT * FROM collaboration_events WHERE id IN (${placeholders})`,
      ...ids,
    );
    for (const row of rows) out.set(row.id, collaborationEventFromRow(row));
    return out;
  }

  upsertReadCursor(cursor: ConversationReadCursor): void {
    this.db.query(
      `INSERT INTO conversation_read_cursors (
        conversation_id, actor_id, reader_node_id, last_read_message_id,
        last_read_seq, last_read_at, updated_at, metadata_json
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
      ON CONFLICT(conversation_id, actor_id) DO UPDATE SET
        reader_node_id = excluded.reader_node_id,
        last_read_message_id = excluded.last_read_message_id,
        last_read_seq = excluded.last_read_seq,
        last_read_at = excluded.last_read_at,
        updated_at = excluded.updated_at,
        metadata_json = excluded.metadata_json`,
    ).run(
      cursor.conversationId,
      cursor.actorId,
      cursor.readerNodeId ?? null,
      cursor.lastReadMessageId ?? null,
      cursor.lastReadSeq ?? null,
      writeTimestampMs(cursor.lastReadAt),
      writeTimestampMs(cursor.updatedAt),
      stringify(cursor.metadata),
    );
  }

  listReadCursors(conversationId: string): ConversationReadCursor[] {
    const rows = queryAll<ReadCursorRow, [string]>(
      this.readDb,
      `SELECT *
      FROM conversation_read_cursors
      WHERE conversation_id = ?1
      ORDER BY updated_at DESC`,
      conversationId,
    );
    return rows.map((row) => ({
      conversationId: row.conversation_id,
      actorId: row.actor_id,
      readerNodeId: row.reader_node_id ?? undefined,
      lastReadMessageId: row.last_read_message_id ?? undefined,
      lastReadSeq: row.last_read_seq ?? undefined,
      lastReadAt: row.last_read_at,
      updatedAt: row.updated_at,
      metadata: parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined),
    }));
  }

  recordInvocation(invocation: InvocationRequest): void {
    // A mesh-forwarded invocation names the sender's message and work record,
    // which this node may never hold. Both columns are ON DELETE SET NULL
    // soft references, so a parent absent here is stored as NULL rather than
    // failing the row — and every flight under it — on the foreign key.
    const collaborationRecordId = this.existingParentId(
      "collaboration_records",
      resolveInvocationCollaborationRecordId(invocation),
    );
    const messageId = this.existingParentId("messages", invocation.messageId);
    this.db.query(
      `INSERT INTO invocations (
        id, requester_id, requester_node_id, target_agent_id, target_node_id, action, task,
        collaboration_record_id, conversation_id, message_id, context_json, execution_json,
        execution_resolution_json, ensure_awake, stream, timeout_ms, labels_json, metadata_json, created_at,
        origin_json, trace_json
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21)
      ON CONFLICT(id) DO UPDATE SET
        requester_id = excluded.requester_id,
        requester_node_id = excluded.requester_node_id,
        target_agent_id = excluded.target_agent_id,
        target_node_id = excluded.target_node_id,
        action = excluded.action,
        task = excluded.task,
        collaboration_record_id = excluded.collaboration_record_id,
        conversation_id = excluded.conversation_id,
        message_id = excluded.message_id,
        context_json = excluded.context_json,
        execution_json = excluded.execution_json,
        execution_resolution_json = excluded.execution_resolution_json,
        ensure_awake = excluded.ensure_awake,
        stream = excluded.stream,
        timeout_ms = excluded.timeout_ms,
        labels_json = excluded.labels_json,
        metadata_json = excluded.metadata_json,
        created_at = excluded.created_at,
        origin_json = excluded.origin_json,
        trace_json = excluded.trace_json`,
    ).run(
      invocation.id,
      invocation.requesterId,
      invocation.requesterNodeId,
      invocation.targetAgentId,
      invocation.targetNodeId ?? null,
      invocation.action,
      invocation.task,
      collaborationRecordId,
      invocation.conversationId ?? null,
      messageId,
      stringify(invocation.context),
      stringify(invocation.execution),
      stringify(invocation.executionResolution),
      invocation.ensureAwake ? 1 : 0,
      invocation.stream ? 1 : 0,
      invocation.timeoutMs ?? null,
      stringify(invocation.labels),
      stringify(invocation.metadata),
      writeTimestampMs(invocation.createdAt),
      stringify(invocation.origin ?? { source: "unknown" }),
      stringify(invocation.trace),
    );
    this.recordActivityItem(this.projectInvocationActivity({ ...invocation, messageId: messageId ?? undefined }));
  }

  private existingParentId(table: "messages" | "collaboration_records", id: string | undefined): string | null {
    if (!id) return null;
    return this.db.query(`SELECT 1 FROM ${table} WHERE id = ?1`).get(id) ? id : null;
  }

  recordFlightBudgetUsage(flight: FlightRecord, invocation?: InvocationLinks): void {
    if (!flight.metadata?.usage) return;
    const usage = budgetUsageFromFlight(flight);
    if (!usage) return;
    let resolvedInvocation: InvocationLinks | undefined = invocation;
    if (!resolvedInvocation && !this.spinePrimary) {
      const parent = this.db.query<Pick<InvocationRow, "collaboration_record_id" | "message_id"
        | "conversation_id" | "metadata_json" | "context_json">>(
        `SELECT collaboration_record_id, message_id, conversation_id, metadata_json, context_json
         FROM invocations WHERE id = ?1`,
      ).get(flight.invocationId);
      if (parent) {
        resolvedInvocation = {
          collaborationRecordId: parent.collaboration_record_id ?? undefined,
          messageId: parent.message_id ?? undefined,
          conversationId: parent.conversation_id ?? undefined,
          context: parseJson(parent.context_json, undefined),
          metadata: parseJson(parent.metadata_json, undefined),
        };
      }
    }
    if (resolvedInvocation) {
      usage.workId ??= resolveInvocationCollaborationRecordId(resolvedInvocation) ?? invocationStringValue(resolvedInvocation, "workId");
      usage.conversationId ??= resolvedInvocation.conversationId;
      usage.messageId ??= resolvedInvocation.messageId;
    }
    this.recordHarnessUsage(usage);
  }

  recordFlight(
    flight: FlightRecord,
    options: { preserveCurrent?: boolean; invocation?: InvocationRequest; skipBudgetUsage?: boolean } = {},
  ): ThreadEventEnvelope[] {
    let recorded = flight;
    // One transaction so the flight row and the invocation shadow can never
    // durably diverge — a crash between the two writes would otherwise leave
    // a stale shadow until the next boot's self-healing reconcile.
    (this.db as SQLiteTransactionalDatabase).transaction(() => {
      // The invocation is the identity authority: a flight is that
      // invocation's status, so its requester/target cannot disagree with the
      // invocation's. Every broker path already passes matching values; this
      // normalizes the one unguarded writer (raw FlightRecord posts on
      // /v1/flights), whose divergent identity fields readers would otherwise
      // silently override now that they project from the invocation row.
      const identity = this.db.query(
        "SELECT requester_id, target_agent_id FROM invocations WHERE id = ?1",
      ).get(flight.invocationId) as {
        requester_id: string;
        target_agent_id: string;
      } | null;
      if (
        identity &&
        (identity.requester_id !== flight.requesterId ||
          identity.target_agent_id !== flight.targetAgentId)
      ) {
        recorded = {
          ...flight,
          requesterId: identity.requester_id,
          targetAgentId: identity.target_agent_id,
        };
      }

      // Keep the parent key in place: REPLACE deletes it first, which cascades
      // through activity_items.flight_id and turns a status update into child
      // deletion work. Advancing only the internal rowid retains write-order
      // tie-breaking for the boot-time latest-flight reconciliation.
      this.db.query(
        `INSERT INTO flights (
          id, invocation_id, requester_id, target_agent_id, state, summary, output, error,
          labels_json, metadata_json, started_at, completed_at
        ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
        ON CONFLICT(id) DO UPDATE SET
          rowid = CASE WHEN ?13 = 1 THEN flights.rowid ELSE (SELECT COALESCE(MAX(rowid), 0) + 1 FROM flights) END,
          invocation_id = excluded.invocation_id,
          requester_id = excluded.requester_id,
          target_agent_id = excluded.target_agent_id,
          state = excluded.state,
          summary = excluded.summary,
          output = excluded.output,
          error = excluded.error,
          labels_json = excluded.labels_json,
          metadata_json = excluded.metadata_json,
          started_at = excluded.started_at,
          completed_at = excluded.completed_at`,
      ).run(
        recorded.id,
        recorded.invocationId,
        recorded.requesterId,
        recorded.targetAgentId,
        recorded.state,
        recorded.summary ?? null,
        recorded.output ?? null,
        recorded.error ?? null,
        stringify(recorded.labels),
        stringify(recorded.metadata),
        writeTimestampMs(recorded.startedAt) ?? null,
        writeTimestampMs(recorded.completedAt) ?? null,
        options.preserveCurrent ? 1 : 0,
      );

      if (!options.skipBudgetUsage) {
        this.recordFlightBudgetUsage(recorded, options.invocation);
      }

      // Dual-write the flight's status onto the merged invocation record
      // (Phase 3 flight→invocation storage merge, expand phase). Reads still
      // come from the flights table above; these columns are the shadow copy
      // PR D will read from. No-op when the invocation row is absent. The
      // WHERE guard keeps the shadow on the invocation's LATEST flight — same
      // freshness ordering as the backfill and the read-side projector
      // (COALESCE(completed_at, started_at, 0), ties to the newer write) — so
      // an out-of-order write of an older sibling flight cannot regress it;
      // rewrites of the shadowed flight itself always land.
      this.db.query(
        `UPDATE invocations SET
           flight_id = ?2, state = ?3, summary = ?4, output = ?5, error = ?6,
           started_at = ?7, completed_at = ?8, flight_metadata_json = ?9
         WHERE id = ?1
           AND (?10 = 0 OR flight_id = ?2)
           AND (
             flight_id IS NULL
             OR flight_id = ?2
             OR COALESCE(?8, ?7, 0) >= COALESCE(completed_at, started_at, 0)
           )`,
      ).run(
        recorded.invocationId,
        recorded.id,
        recorded.state,
        recorded.summary ?? null,
        recorded.output ?? null,
        recorded.error ?? null,
        writeTimestampMs(recorded.startedAt) ?? null,
        writeTimestampMs(recorded.completedAt) ?? null,
        stringify(recorded.metadata),
        options.preserveCurrent ? 1 : 0,
      );
    })();

    this.recordActivityItem(this.projectFlightActivity(recorded));
    return this.recordThreadFlightEvent(recorded);
  }

  recordScoutDispatch(dispatch: ScoutDispatchRecord): void {
    // The first reason stands: a retry of a failed request only says its outcome is unknown.
    this.db.query(
      `INSERT INTO scout_dispatches (
        id, kind, asked_label, detail, invocation_id, conversation_id, requester_id,
        dispatcher_node_id, dispatched_at, payload_json
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
      ON CONFLICT(id) DO NOTHING`,
    ).run(
      dispatch.id,
      dispatch.kind,
      dispatch.askedLabel,
      dispatch.detail,
      dispatch.invocationId ?? null,
      dispatch.conversationId ?? null,
      dispatch.requesterId ?? null,
      dispatch.dispatcherNodeId,
      writeTimestampMs(dispatch.dispatchedAt),
      JSON.stringify(withWriteTimestampsMs(dispatch)),
    );
  }

  listScoutDispatches(options: { limit?: number; askedLabel?: string; invocationId?: string; before?: number; beforeId?: string } = {}): ScoutDispatchRecord[] {
    const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 100)));
    const askedLabel = options.askedLabel?.trim();
    const invocationId = options.invocationId?.trim();
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (askedLabel) {
      clauses.push(`asked_label = ?${params.length + 1}`);
      params.push(askedLabel);
    }
    if (invocationId) {
      clauses.push(`invocation_id = ?${params.length + 1}`);
      params.push(invocationId);
    }
    if (options.before !== undefined) {
      const before = `?${params.length + 1}`;
      params.push(options.before);
      if (options.beforeId !== undefined) {
        clauses.push(`(dispatched_at < ${before} OR (dispatched_at = ${before} AND id < ?${params.length + 1}))`);
        params.push(options.beforeId);
      } else {
        clauses.push(`dispatched_at < ${before}`);
      }
    }
    params.push(limit);
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = queryAllDynamic<{ payload_json: string }>(
      this.readDb,
      `SELECT payload_json FROM scout_dispatches
       ${where}
       ORDER BY dispatched_at DESC, id DESC
       LIMIT ?${params.length}`,
      params,
    );
    const out: ScoutDispatchRecord[] = [];
    for (const row of rows) {
      const parsed = parseJson<ScoutDispatchRecord | undefined>(row.payload_json, undefined);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  listBindings(): ConversationBinding[] {
    const rows = queryAll<BindingRow>(this.readDb, "SELECT * FROM bindings");
    return rows.map((row) => ({
      id: row.id,
      conversationId: row.conversation_id,
      platform: row.platform,
      mode: row.mode,
      externalChannelId: row.external_channel_id,
      externalThreadId: row.external_thread_id ?? undefined,
      metadata: parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined),
    }));
  }

  getCollaborationRecord(recordId: string): CollaborationRecord | undefined {
    const row = queryGet<CollaborationRecordRow, [string]>(
      this.readDb,
      "SELECT * FROM collaboration_records WHERE id = ?1",
      recordId,
    );
    return row ? buildCollaborationRecord(row) : undefined;
  }

  /** These records in one statement. */
  getCollaborationRecords(recordIds: readonly string[]): CollaborationRecord[] {
    return queryAll<CollaborationRecordRow, [string]>(
      this.readDb,
      `SELECT id, kind, state, acceptance_state, title, summary, created_by_id, owner_id, next_move_owner_id, conversation_id,
              parent_id, priority, labels_json, relations_json, detail_json, created_at, updated_at
       FROM collaboration_records WHERE id IN (SELECT value FROM json_each(?1))`,
      JSON.stringify(recordIds),
    ).map(buildCollaborationRecord);
  }

  static queryBoardClosedWorkOnSpine(
    spine: ControlPlaneSqliteDatabase,
    query: BoardClosedWorkQuery,
  ): BoardClosedWorkPage {
    return runBoardClosedWorkQuery(spine, true, query);
  }

  /**
   * Bounded fixed-statement durable read for closed board work items since
   * `query.sinceMs`, returning authoritative per-station counts and an O(limit)
   * hydrated page ordered newest-first (`updated_at DESC, id ASC`).
   */
  queryBoardClosedWork(
    query: BoardClosedWorkQuery,
    spine?: ControlPlaneSqliteDatabase,
  ): BoardClosedWorkPage {
    const useSpine = Boolean(spine && workMigrationPhase(spine) === "spine_authoritative");
    return runBoardClosedWorkQuery(useSpine ? spine! : this.readDb, useSpine, query, ids =>
      this.getCollaborationRecords(ids).filter((r): r is WorkItemRecord => r.kind === "work_item"));
  }

  latestCollaborationEvents(recordIds: readonly string[]): Map<string, CollaborationEvent> {
    const result = new Map<string, CollaborationEvent>();
    for (const id of recordIds) {
      if (!id || result.has(id)) continue;
      const row = queryGet<CollaborationEventRow, [string]>(
        this.readDb,
        `SELECT * FROM collaboration_events
         WHERE record_id = ?1
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
        id,
      );
      if (row) result.set(id, collaborationEventFromRow(row));
    }
    return result;
  }

  upsertInvocationDispatchJob(job: BrokerInvocationDispatchJob): void {
    this.db.query(
      `INSERT OR REPLACE INTO invocation_dispatch_jobs (id, invocation_id, status, updated_at, payload_json)
       VALUES (?1, ?2, ?3, ?4, ?5)`,
    ).run(
      job.id,
      job.invocationId,
      job.state,
      writeTimestampMs(job.updatedAt ?? job.createdAt) ?? currentTimestampMs(),
      JSON.stringify(withWriteTimestampsMs(job)),
    );
  }

  getInvocationDispatchJob(jobId: string): BrokerInvocationDispatchJob | undefined {
    const row = queryGet<{ payload_json: string }, [string]>(
      this.readDb,
      "SELECT payload_json FROM invocation_dispatch_jobs WHERE id = ?1",
      jobId,
    );
    return row ? parseJson<BrokerInvocationDispatchJob | undefined>(row.payload_json, undefined) : undefined;
  }

  getInvocationDispatchJobForInvocation(invocationId: string): BrokerInvocationDispatchJob | undefined {
    const row = queryGet<{ payload_json: string }, [string]>(
      this.readDb,
      "SELECT payload_json FROM invocation_dispatch_jobs WHERE invocation_id = ?1 ORDER BY updated_at DESC, id DESC LIMIT 1",
      invocationId,
    );
    return row ? parseJson<BrokerInvocationDispatchJob | undefined>(row.payload_json, undefined) : undefined;
  }

  listRecoverableInvocationDispatchJobs(options: { limit?: number } = {}): BrokerInvocationDispatchJob[] {
    const limit = Math.max(1, Math.min(5_000, Math.floor(options.limit ?? 500)));
    const rows = queryAll<{ payload_json: string }, [number]>(
      this.readDb,
      RECOVERABLE_DISPATCH_JOBS_SQL,
      limit,
    );
    const out: BrokerInvocationDispatchJob[] = [];
    for (const row of rows) {
      const parsed = parseJson<BrokerInvocationDispatchJob | undefined>(row.payload_json, undefined);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  /**
   * Deletes up to `maxRows` terminal dispatch jobs last updated before
   * `cutoff`, walking idx_invocation_dispatch_jobs_terminal from where the
   * previous call stopped. A completed job can still own a parked or deferred
   * flight (BrokerDispatchRecoveryService), so `keep` names the jobs that must
   * stay; they are passed over once per cycle, and the cursor resets when a
   * walk reaches the cutoff. Two statements a batch: one page, one delete.
   */
  pruneTerminalInvocationDispatchJobs(options: {
    cutoff: number;
    maxRows?: number;
    keep: (job: BrokerInvocationDispatchJob) => boolean;
  }): number {
    if (this.closed || !Number.isFinite(options.cutoff) || options.cutoff <= 0) return 0;
    const maxRows = Math.max(1, Math.min(5_000, Math.floor(options.maxRows ?? 500)));
    type Row = { id: string; updated_at: number; payload_json: string };
    const cursor = this.dispatchJobRetentionCursor;
    const rows = cursor
      ? this.db.query<Row>(PRUNE_DISPATCH_JOBS_RESUME_SQL).all(options.cutoff, cursor.updatedAt, cursor.id, maxRows)
      : this.db.query<Row>(PRUNE_DISPATCH_JOBS_SCAN_SQL).all(options.cutoff, maxRows);
    const last = rows.at(-1);
    this.dispatchJobRetentionCursor = rows.length < maxRows || !last ? null : { updatedAt: last.updated_at, id: last.id };
    const doomed = rows.filter((row) => {
      const job = parseJson<BrokerInvocationDispatchJob | undefined>(row.payload_json, undefined);
      return !job || !options.keep(job);
    }).map((row) => row.id);
    if (doomed.length === 0) return 0;
    const result = this.db.query(
      `DELETE FROM invocation_dispatch_jobs
       WHERE id IN (SELECT value FROM json_each(?1))
         AND status IN ('completed', 'failed', 'cancelled', 'abandoned')`,
    ).run(JSON.stringify(doomed)) as { changes?: number };
    return Number(result.changes ?? 0);
  }

  listDurableActions(): DurableAction[] {
    const rows = queryAll<DurableActionRow>(
      this.readDb,
      "SELECT * FROM durable_actions ORDER BY updated_at DESC, id DESC LIMIT 500",
    );
    return rows.map((row) => durableActionFromRow(row));
  }

  listDurableActionsByKind(kind: DurableAction["kind"]): DurableAction[] {
    const rows = queryAll<DurableActionRow, [string]>(
      this.readDb,
      "SELECT * FROM durable_actions WHERE kind = ?1 ORDER BY updated_at DESC, id DESC",
      kind,
    );
    return rows.map((row) => durableActionFromRow(row));
  }

  recordCollaborationRecord(record: CollaborationRecord, purpose?: WorkWritePurpose): ThreadEventEnvelope[] {
    if (record.kind === "work_item") this.assertAuxWorkWritable(purpose);
    const detail: Record<string, unknown> = {
      metadata: record.metadata,
    };

    if (record.kind === "question") {
      detail.askedById = record.askedById;
      detail.answeredById = record.answeredById;
      detail.answer = record.answer;
      detail.answeredAt = record.answeredAt;
      detail.closedAt = record.closedAt;
    } else {
      detail.requestedById = record.requestedById;
      detail.waitingOn = record.waitingOn;
      detail.progress = record.progress;
      detail.startedAt = record.startedAt;
      detail.reviewRequestedAt = record.reviewRequestedAt;
      detail.completedAt = record.completedAt;
      detail.externalContext = record.externalContext;
      detail.runContract = record.runContract;
    }

    this.db.query(
      `INSERT INTO collaboration_records (
        id, kind, state, acceptance_state, title, summary, created_by_id, owner_id,
        next_move_owner_id, conversation_id, parent_id, priority, labels_json, relations_json,
        detail_json, created_at, updated_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17)
      ON CONFLICT(id) DO UPDATE SET
        kind = excluded.kind,
        state = excluded.state,
        acceptance_state = excluded.acceptance_state,
        title = excluded.title,
        summary = excluded.summary,
        created_by_id = excluded.created_by_id,
        owner_id = excluded.owner_id,
        next_move_owner_id = excluded.next_move_owner_id,
        conversation_id = excluded.conversation_id,
        parent_id = excluded.parent_id,
        priority = excluded.priority,
        labels_json = excluded.labels_json,
        relations_json = excluded.relations_json,
        detail_json = excluded.detail_json,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at`,
    ).run(
      record.id,
      record.kind,
      record.state,
      record.acceptanceState,
      record.title,
      record.summary ?? null,
      record.createdById,
      record.ownerId ?? null,
      record.nextMoveOwnerId ?? null,
      record.conversationId ?? null,
      record.parentId ?? null,
      record.priority ?? null,
      stringify(record.labels),
      stringify(record.relations),
      stringify(detail),
      writeTimestampMs(record.createdAt),
      writeTimestampMs(record.updatedAt),
    );
    return this.spinePrimary ? [] : this.recordThreadCollaborationEvent(record);
  }

  recordCollaborationEvent(event: CollaborationEvent, purpose?: WorkWritePurpose): ThreadEventEnvelope[] {
    if (event.recordKind === "work_item") this.assertAuxWorkWritable(purpose);
    this.db.query(
      `INSERT OR REPLACE INTO collaboration_events (
        id, record_id, record_kind, kind, actor_id, summary, metadata_json, created_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
    ).run(
      event.id,
      event.recordId,
      event.recordKind,
      event.kind,
      event.actorId,
      event.summary ?? null,
      stringify(event.metadata),
      writeTimestampMs(event.at),
    );

    this.recordActivityItem({
      id: `activity:record:${event.id}`,
      kind: "collaboration_event",
      ts: event.at,
      recordId: event.recordId,
      actorId: event.actorId,
      title: summarizeText(event.summary ?? event.kind),
      summary: event.summary ?? event.kind,
      payload: {
        recordKind: event.recordKind,
        kind: event.kind,
        metadata: event.metadata,
      },
    });
    return this.spinePrimary ? [] : this.recordThreadCollaborationEventAppend(event);
  }

  listActivityItems(options: {
    agentId?: string;
    actorId?: string;
    conversationId?: string;
    limit?: number;
  } = {}): ActivityItem[] {
    const filters: string[] = [];
    const values: Array<string | number> = [];

    if (options.agentId) {
      filters.push(`agent_id = ?${values.length + 1}`);
      values.push(options.agentId);
    }
    if (options.actorId) {
      filters.push(`actor_id = ?${values.length + 1}`);
      values.push(options.actorId);
    }
    if (options.conversationId) {
      filters.push(`conversation_id = ?${values.length + 1}`);
      values.push(options.conversationId);
    }

    const limit = options.limit ?? 200;
    const sql = [
      "SELECT * FROM activity_items",
      filters.length ? `WHERE ${filters.join(" AND ")}` : "",
      "ORDER BY ts DESC",
      `LIMIT ?${values.length + 1}`,
    ].filter(Boolean).join(" ");
    const rows = queryAll<ActivityItemRow, Array<string | number>>(this.readDb, sql, ...values, limit);
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind,
      ts: row.ts,
      conversationId: row.conversation_id ?? undefined,
      messageId: row.message_id ?? undefined,
      invocationId: row.invocation_id ?? undefined,
      flightId: row.flight_id ?? undefined,
      recordId: row.record_id ?? undefined,
      actorId: row.actor_id ?? undefined,
      counterpartId: row.counterpart_id ?? undefined,
      agentId: row.agent_id ?? undefined,
      workspaceRoot: row.workspace_root ?? undefined,
      sessionId: row.session_id ?? undefined,
      title: row.title ?? undefined,
      summary: row.summary ?? undefined,
      payload: parseJson<Record<string, unknown> | undefined>(row.payload_json, undefined),
    }));
  }

  listCollaborationRecords(options: {
    conversationId?: string;
    includeThreads?: boolean;
    /** Pre-resolved child thread conversation IDs (e.g. from Spine) so aux queries do not need aux `conversations`. */
    threadConversationIds?: readonly string[];
    orderByCreatedAt?: boolean;
    afterCreatedAt?: number;
    orderByUpdatedAt?: boolean;
    afterUpdatedAt?: number;
    afterId?: string;
    updatedAfter?: number;
    limit?: number;
    kind?: CollaborationRecord["kind"];
    state?: string;
    ownerId?: string;
    nextMoveOwnerId?: string;
  } = {}): CollaborationRecord[] {
    return SQLiteControlPlaneStore.readCollaborationRecordsPage(this.readDb, options);
  }

  static readCollaborationRecordsPage(
    aux: ControlPlaneSqliteDatabase | undefined,
    options: Parameters<SQLiteControlPlaneStore["listCollaborationRecords"]>[0] = {},
    spine?: ControlPlaneSqliteDatabase,
  ): CollaborationRecord[] {
    const isValidTs = (value: unknown): value is number => (
      typeof value === "number" && Number.isSafeInteger(value)
    );
    if (options.orderByCreatedAt && options.orderByUpdatedAt) {
      throw new Error("Collaboration record pagination cannot combine orderByCreatedAt=true and orderByUpdatedAt=true.");
    }
    if (options.afterCreatedAt != null && options.afterUpdatedAt != null) {
      throw new Error("Collaboration record pagination cannot combine afterCreatedAt and afterUpdatedAt cursors.");
    }
    if (options.updatedAfter != null && !isValidTs(options.updatedAfter)) {
      throw new Error("updatedAfter must be a valid integer timestamp.");
    }
    if (options.afterCreatedAt != null) {
      if (!isValidTs(options.afterCreatedAt) || !options.orderByCreatedAt || !options.afterId?.trim()) {
        throw new Error("A creation-order cursor requires orderByCreatedAt=true, a valid integer timestamp, and a record ID.");
      }
    } else if (options.afterUpdatedAt != null) {
      if (!isValidTs(options.afterUpdatedAt) || !options.orderByUpdatedAt || !options.afterId?.trim()) {
        throw new Error("An update-order cursor requires orderByUpdatedAt=true, a valid integer timestamp, and a record ID.");
      }
    } else if (options.afterId != null) {
      if (options.orderByUpdatedAt) {
        throw new Error("An update-order cursor requires orderByUpdatedAt=true, a valid integer timestamp, and a record ID.");
      }
      throw new Error("A creation-order cursor requires orderByCreatedAt=true, a valid integer timestamp, and a record ID.");
    }

    const auxFilters: string[] = [];
    const auxValues: Array<string | number> = [];
    const spineFilters: string[] = [];
    const spineValues: Array<string | number> = [];
    const pushBoth = (clause: (offset: number) => string, ...vals: Array<string | number>) => {
      const auxOffset = auxValues.length;
      auxValues.push(...vals);
      auxFilters.push(clause(auxOffset));
      const spineOffset = spineValues.length;
      spineValues.push(...vals);
      spineFilters.push(clause(spineOffset));
    };

    if (options.conversationId) {
      spineValues.push(options.conversationId);
      const spineSlot = `?${spineValues.length}`;
      spineFilters.push(options.includeThreads
        ? `(conversation_id = ${spineSlot} OR conversation_id IN (SELECT id FROM conversation WHERE kind = 'thread' AND json_extract(data_json,'$.parentConversationId') = ${spineSlot}))`
        : `conversation_id = ${spineSlot}`);

      if (options.includeThreads && (options.threadConversationIds || spine)) {
        const childIds = options.threadConversationIds ?? queryAll<{ id: string }, [string]>(
          spine!,
          `SELECT id FROM conversation WHERE kind = 'thread' AND json_extract(data_json,'$.parentConversationId') = ?1`,
          options.conversationId,
        ).map((row) => row.id);
        const convIds = [options.conversationId, ...childIds];
        const placeholders = convIds.map((id) => {
          auxValues.push(id);
          return `?${auxValues.length}`;
        });
        auxFilters.push(`conversation_id IN (${placeholders.join(", ")})`);
      } else {
        auxValues.push(options.conversationId);
        const auxSlot = `?${auxValues.length}`;
        auxFilters.push(options.includeThreads
          ? `(conversation_id = ${auxSlot} OR conversation_id IN (SELECT id FROM conversations WHERE kind = 'thread' AND parent_conversation_id = ${auxSlot}))`
          : `conversation_id = ${auxSlot}`);
      }
    }
    if (options.afterCreatedAt != null) {
      pushBoth((o) => `(created_at, id) > (?${o + 1}, ?${o + 2})`, options.afterCreatedAt, options.afterId!);
    }
    if (options.afterUpdatedAt != null && (options.updatedAfter == null || options.afterUpdatedAt >= options.updatedAfter)) {
      pushBoth((o) => `(updated_at, id) > (?${o + 1}, ?${o + 2})`, options.afterUpdatedAt, options.afterId!);
    } else if (options.updatedAfter != null) {
      pushBoth((o) => `updated_at >= ?${o + 1}`, options.updatedAfter);
    }

    if (options.kind) {
      pushBoth((o) => `kind = ?${o + 1}`, options.kind);
    }
    if (options.state) {
      pushBoth((o) => `state = ?${o + 1}`, options.state);
    }
    if (options.ownerId) {
      pushBoth((o) => `owner_id = ?${o + 1}`, options.ownerId);
    }
    if (options.nextMoveOwnerId) {
      pushBoth((o) => `next_move_owner_id = ?${o + 1}`, options.nextMoveOwnerId);
    }

    const limit = options.limit ?? 200;
    const orderBy = options.orderByCreatedAt
      ? "ORDER BY created_at ASC, id ASC"
      : options.orderByUpdatedAt
        ? "ORDER BY updated_at ASC, id ASC"
        : "ORDER BY updated_at DESC, id DESC";
    const pageFor = (filters: string[], valueCount: number, select: string, extra: string[] = []) => {
      const where = [...filters, ...extra];
      return [select, where.length ? "WHERE " + where.join(" AND ") : "", orderBy, `LIMIT ?${valueCount + 1}`].join(" ");
    };
    const records = aux && !(spine && options.kind === "work_item")
      ? queryAllDynamic<CollaborationRecordRow>(aux, pageFor(auxFilters, auxValues.length, "SELECT * FROM collaboration_records",
        spine ? ["kind = 'question'"] : []), [...auxValues, limit]).map(buildCollaborationRecord) : [];
    if (!spine || options.kind === "question") return records;
    const sql = pageFor(spineFilters, spineValues.length, `SELECT id FROM (SELECT id, 'work_item' AS kind, status AS state, updated_at,
      json_extract(data_json,'$.createdAt') AS created_at, conversation_id,
      json_extract(data_json,'$.ownerId') AS owner_id, json_extract(data_json,'$.nextMoveOwnerId') AS next_move_owner_id
      FROM work)`);
    const spineIds = queryAllDynamic<{ id: string }>(spine, sql, [...spineValues, limit]).map(({ id }) => id);
    if (spineIds.length > 0) {
      records.push(...spineWorkRecords(spine, spineIds));
    }
    const key = options.orderByCreatedAt ? "createdAt" : "updatedAt";
    return mergePage(records, r => r[key], Boolean(options.orderByCreatedAt || options.orderByUpdatedAt), limit);
  }

  countCollaborationRecords(questionsOnly = false): number {
    const row = queryGet<{ count: number }>(
      this.readDb,
      "SELECT COUNT(*) AS count FROM collaboration_records" + (questionsOnly ? " WHERE kind = 'question'" : ""),
    );
    return row?.count ?? 0;
  }

  listCollaborationEvents(options: {
    limit?: number;
    recordId?: string;
    orderByCreatedAt?: boolean;
    afterCreatedAt?: number;
    afterId?: string;
    beforeCreatedAt?: number;
    beforeId?: string;
  } = {}): CollaborationEvent[] {
    return SQLiteControlPlaneStore.readCollaborationEventsPage(this.readDb, options);
  }

  static readCollaborationEventsPage(
    aux: ControlPlaneSqliteDatabase | undefined,
    options: Parameters<SQLiteControlPlaneStore["listCollaborationEvents"]>[0] = {},
    spine?: ControlPlaneSqliteDatabase,
  ): CollaborationEvent[] {
    const isValidTs = (value: unknown): value is number => (
      typeof value === "number" && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))
    );
    const hasAfter = options.afterCreatedAt != null || options.afterId != null;
    const hasBefore = options.beforeCreatedAt != null || options.beforeId != null;
    if (hasAfter && hasBefore) {
      throw new Error("Collaboration event pagination cannot combine after and before cursors.");
    }
    if (hasBefore && options.orderByCreatedAt) {
      throw new Error("A descending before cursor cannot be combined with orderByCreatedAt=true.");
    }
    if (hasAfter && (!isValidTs(options.afterCreatedAt) || !options.orderByCreatedAt || !options.afterId?.trim())) {
      throw new Error("A creation-order cursor requires orderByCreatedAt=true, a valid timestamp, and an event ID.");
    }
    if (hasBefore && (!isValidTs(options.beforeCreatedAt) || !options.beforeId?.trim())) {
      throw new Error("A descending before cursor requires a valid timestamp and an event ID.");
    }

    const filters: string[] = [];
    const values: Array<string | number> = [];

    if (options.recordId) {
      filters.push(`record_id = ?${values.length + 1}`);
      values.push(options.recordId);
    }
    if (options.afterCreatedAt != null) {
      values.push(options.afterCreatedAt, options.afterId!);
      filters.push(`(created_at, id) > (?${values.length - 1}, ?${values.length})`);
    }
    if (options.beforeCreatedAt != null) {
      values.push(options.beforeCreatedAt, options.beforeId!);
      filters.push(`(created_at, id) < (?${values.length - 1}, ?${values.length})`);
    }

    const limit = options.limit ?? 200;
    const page = (select: string, extra: string[] = []) => {
      const where = [...filters, ...extra];
      return [select, where.length ? "WHERE " + where.join(" AND ") : "",
        options.orderByCreatedAt ? "ORDER BY created_at ASC, id ASC" : "ORDER BY created_at DESC, id DESC",
        `LIMIT ?${values.length + 1}`].join(" ");
    };
    const events = aux ? queryAllDynamic<CollaborationEventRow>(aux, page("SELECT * FROM collaboration_events",
      spine ? ["record_kind = 'question'"] : []), [...values, limit]).map(collaborationEventFromRow) : [];
    if (!spine) return events;
    const sql = page("SELECT data_json FROM work_event").replace("record_id", "work_id");
    for (const row of queryAllDynamic<{ data_json: string }>(spine, sql, [...values, limit])) {
      events.push(decodeWorkEvent(JSON.parse(row.data_json)));
    }
    return mergePage(events, e => e.at, Boolean(options.orderByCreatedAt), limit);
  }

  recordDeliveries(deliveries: DeliveryIntent[]): void {
    if (deliveries.length === 0) return;
    const statement = this.db.query(
      `INSERT INTO deliveries (
        id, message_id, invocation_id, target_id, target_node_id, target_kind,
        transport, reason, policy, status, binding_id, lease_owner, lease_expires_at,
        metadata_json, created_at
      ) VALUES (
        ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15
      )
      ON CONFLICT(id) DO UPDATE SET
        message_id = excluded.message_id,
        invocation_id = excluded.invocation_id,
        target_id = excluded.target_id,
        target_node_id = excluded.target_node_id,
        target_kind = excluded.target_kind,
        transport = excluded.transport,
        reason = excluded.reason,
        policy = excluded.policy,
        status = excluded.status,
        binding_id = excluded.binding_id,
        lease_owner = excluded.lease_owner,
        lease_expires_at = excluded.lease_expires_at,
        metadata_json = excluded.metadata_json`,
    );
    (this.db as SQLiteTransactionalDatabase).transaction((batch: DeliveryIntent[]) => {
      const createdAtBySource = new Map<string, number>();
      for (const delivery of batch) {
        const sourceKey = delivery.messageId || delivery.invocationId
          ? `${delivery.messageId ?? ""}\u0000${delivery.invocationId ?? ""}`
          : null;
        let createdAt: number;
        if (sourceKey === null) {
          createdAt = this.deliveryCreatedAt(delivery);
        } else {
          const cached = createdAtBySource.get(sourceKey);
          if (cached !== undefined) {
            createdAt = cached;
          } else {
            createdAt = this.deliveryCreatedAt(delivery);
            createdAtBySource.set(sourceKey, createdAt);
          }
        }
        statement.run(
          delivery.id,
          delivery.messageId ?? null,
          delivery.invocationId ?? null,
          delivery.targetId,
          delivery.targetNodeId ?? null,
          delivery.targetKind,
          delivery.transport,
          delivery.reason,
          delivery.policy,
          delivery.status,
          delivery.bindingId ?? null,
          delivery.leaseOwner ?? null,
          writeTimestampMs(delivery.leaseExpiresAt) ?? null,
          stringify(delivery.metadata),
          createdAt,
        );
      }
    })(deliveries);
  }

  private deliveryCreatedAt(delivery: DeliveryIntent): number {
    const messageCreatedAt = delivery.messageId
      ? queryGet<{ created_at: number }, [string]>(
          this.db,
          "SELECT created_at FROM messages WHERE id = ?1 LIMIT 1",
          delivery.messageId,
        )?.created_at
      : null;
    const invocationCreatedAt = delivery.invocationId
      ? queryGet<{ created_at: number }, [string]>(
          this.db,
          "SELECT created_at FROM invocations WHERE id = ?1 LIMIT 1",
          delivery.invocationId,
        )?.created_at
      : null;
    return normalizeTimestampMs(messageCreatedAt)
      ?? normalizeTimestampMs(invocationCreatedAt)
      ?? currentTimestampMs();
  }

  listDeliveries(options: {
    transport?: DeliveryIntent["transport"];
    status?: DeliveryIntent["status"];
    targetId?: string;
    invocationId?: string;
    statuses?: DeliveryIntent["status"][];
    reasons?: DeliveryIntent["reason"][];
    limit?: number;
  } = {}): DeliveryIntent[] {
    const limit = options.limit ?? 200;

    const baseQuery = this.drizzleReadDb
      .select()
      .from(deliveriesTable)
      .orderBy(asc(deliveriesTable.createdAt), asc(deliveriesTable.id))
      .limit(limit);
    const filters = [
      ...(options.invocationId ? [eq(deliveriesTable.invocationId, options.invocationId)] : []),
      ...(options.transport ? [eq(deliveriesTable.transport, options.transport)] : []),
      ...(options.status ? [eq(deliveriesTable.status, options.status)] : []),
      ...(options.targetId ? [eq(deliveriesTable.targetId, options.targetId)] : []),
      ...(options.statuses ? [inArray(deliveriesTable.status, options.statuses)] : []),
      ...(options.reasons ? [inArray(deliveriesTable.reason, options.reasons)] : []),
    ];
    const rows = baseQuery.where(and(...filters)).all() as Array<{
            id: string;
            messageId: string | null;
            invocationId: string | null;
            targetId: string;
            targetNodeId: string | null;
            targetKind: DeliveryIntent["targetKind"];
            transport: DeliveryIntent["transport"];
            reason: DeliveryIntent["reason"];
            policy: DeliveryIntent["policy"];
            status: DeliveryIntent["status"];
            bindingId: string | null;
            leaseOwner: string | null;
            leaseExpiresAt: number | null;
            metadataJson: string | null;
          }>;

    return (rows as DeliveryProjectionRow[]).map(deliveryIntentFromRow);
  }

  /**
   * Positive per-record reads for the rotation persistence boundary: the
   * stored rows come back through the same row→record mappers `loadSnapshot`
   * uses, so the verifier compares a stored record against the journaled
   * record field-for-field (after `canonicalRecord` normalization on both
   * sides). Chunked `IN` lists keep bound-parameter counts bounded; a
   * lookup error propagates so the caller can fail closed.
   */
  readInvocationSnapshot(invocationId: string): { invocation: InvocationRequest | null; flight: FlightRecord | null; deliveries: DeliveryIntent[] } {
    const invocation = this.readInvocations([invocationId]).get(invocationId) ?? null;
    if (!invocation) return { invocation: null, flight: null, deliveries: [] };
    const shadow = this.readDb.query<{ flight_id: string | null }>("SELECT flight_id FROM invocations WHERE id=?1").get(invocationId)?.flight_id;
    const latest = shadow ?? this.readDb.query<{ id: string }>("SELECT id FROM flights WHERE invocation_id=?1 ORDER BY rowid DESC LIMIT 1").get(invocationId)?.id;
    const flight = latest ? this.readFlights([latest]).get(latest) ?? null : null;
    const deliveries = this.listDeliveries({ invocationId, limit: 500 });
    return { invocation, flight, deliveries };
  }

  referencedAttachmentHashes(candidates: ReadonlySet<string>): Set<string> {
    const found = new Set<string>();
    for (const chunk of chunksOf([...candidates])) {
      if (!chunk.length) continue;
      const marks = chunk.map(() => "?").join(",");
      const rows = queryAllDynamic<{ hash: string }>(this.readDb,
        `SELECT DISTINCT json_extract(a.blob_ref_json, '$.sha256') AS hash
         FROM message_attachments a JOIN messages m ON m.id=a.message_id
         JOIN conversations c ON c.id=m.conversation_id
         WHERE json_valid(a.blob_ref_json) AND json_extract(a.blob_ref_json, '$.sha256') IN (${marks})`, [...chunk]);
      for (const row of rows) found.add(row.hash);
    }
    return found;
  }

  readMessages(ids: readonly string[]): Map<string, MessageRecord> {
    const found = new Map<string, MessageRecord>();
    for (const chunk of chunksOf(ids)) {
      const marks = chunk.map(() => "?").join(", ");
      const rows = queryAllDynamic<MessageRow>(
        this.readDb,
        `SELECT * FROM messages WHERE id IN (${marks})`,
        [...chunk],
      );
      for (const message of this.hydrateMessageRows(rows)) found.set(message.id, message);
    }
    return found;
  }

  /** Attach mentions and attachments to message rows, keeping row order. */
  private hydrateMessageRows(messageRows: readonly MessageRow[]): MessageRecord[] {
    const out: MessageRecord[] = [];
    for (let start = 0; start < messageRows.length; start += 400) {
      const rows = messageRows.slice(start, start + 400);
      const chunk = rows.map(row => row.id);
      const marks = chunk.map(() => "?").join(", ");
      const mentionsByMessage = new Map<string, MessageMention[]>();
      const attachmentsByMessage = new Map<string, MessageAttachment[]>();
      for (const row of queryAllDynamic<MentionRow>(
        this.readDb,
        `SELECT * FROM message_mentions WHERE message_id IN (${marks}) ORDER BY message_id, actor_id`,
        [...chunk],
      )) {
        const list = mentionsByMessage.get(row.message_id) ?? [];
        list.push({ actorId: row.actor_id, label: row.label ?? undefined });
        mentionsByMessage.set(row.message_id, list);
      }
      for (const row of queryAllDynamic<AttachmentRow>(
        this.readDb,
        `SELECT * FROM message_attachments WHERE message_id IN (${marks}) ORDER BY message_id, id`,
        [...chunk],
      )) {
        const list = attachmentsByMessage.get(row.message_id) ?? [];
        list.push({
          id: row.id,
          mediaType: row.media_type,
          fileName: row.file_name ?? undefined,
          ...(row.blob_ref_json ? { blob: parseJson<MessageAttachment["blob"]>(row.blob_ref_json, undefined) } : {}),
          blobKey: row.blob_key ?? undefined,
          url: row.url ?? undefined,
          metadata: parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined),
        });
        attachmentsByMessage.set(row.message_id, list);
      }
      for (const row of rows) {
        out.push(messageRecordFromRow(
          row,
          mentionsByMessage.get(row.id),
          attachmentsByMessage.get(row.id),
        ));
      }
    }
    return out;
  }

  readInvocations(ids: readonly string[]): Map<string, InvocationRequest> {
    const found = new Map<string, InvocationRequest>();
    for (const chunk of chunksOf(ids)) {
      const marks = chunk.map(() => "?").join(", ");
      for (const row of queryAllDynamic<InvocationRow>(
        this.readDb,
        `SELECT * FROM invocations WHERE id IN (${marks})`,
        [...chunk],
      )) {
        found.set(row.id, invocationRequestFromRow(row));
      }
    }
    return found;
  }

  readFlights(ids: readonly string[]): Map<string, FlightRecord> {
    const found = new Map<string, FlightRecord>();
    for (const chunk of chunksOf(ids)) {
      const marks = chunk.map(() => "?").join(", ");
      for (const row of queryAllDynamic<FlightRow>(
        this.readDb,
        `SELECT * FROM flights WHERE id IN (${marks})`,
        [...chunk],
      )) {
        found.set(row.id, flightRecordFromRow(row));
      }
    }
    return found;
  }

  readDeliveries(ids: readonly string[]): Map<string, DeliveryIntent> {
    const found = new Map<string, DeliveryIntent>();
    for (const chunk of chunksOf(ids)) {
      const rows = this.drizzleReadDb
        .select()
        .from(deliveriesTable)
        .where(inArray(deliveriesTable.id, [...chunk]))
        .all() as DeliveryProjectionRow[];
      for (const row of rows) {
        found.set(row.id, deliveryIntentFromRow(row));
      }
    }
    return found;
  }

  readDeliveryAttempts(ids: readonly string[]): Map<string, DeliveryAttempt> {
    const found = new Map<string, DeliveryAttempt>();
    for (const chunk of chunksOf(ids)) {
      const rows = this.drizzleReadDb
        .select()
        .from(deliveryAttemptsTable)
        .where(inArray(deliveryAttemptsTable.id, [...chunk]))
        .all() as DeliveryAttemptProjectionRow[];
      for (const row of rows) {
        found.set(row.id, deliveryAttemptFromRow(row));
      }
    }
    return found;
  }

  readCollaborationEvents(ids: readonly string[]): Map<string, CollaborationEvent> {
    const found = new Map<string, CollaborationEvent>();
    for (const chunk of chunksOf(ids)) {
      const marks = chunk.map(() => "?").join(", ");
      for (const row of queryAllDynamic<CollaborationEventRow>(
        this.readDb,
        `SELECT * FROM collaboration_events WHERE id IN (${marks})`,
        [...chunk],
      )) {
        found.set(row.id, collaborationEventFromRow(row));
      }
    }
    return found;
  }

  updateDeliveryStatus(
    deliveryId: string,
    status: DeliveryIntent["status"],
    options: {
      metadata?: Record<string, unknown> | undefined;
      leaseOwner?: string | null;
      leaseExpiresAt?: number | null;
    } = {},
  ): void {
    const current = this.drizzleDb
      .select({ metadataJson: deliveriesTable.metadataJson })
      .from(deliveriesTable)
      .where(eq(deliveriesTable.id, deliveryId))
      .get();
    const mergedMetadata = options.metadata
      ? {
          ...parseJson<Record<string, unknown>>(current?.metadataJson, {}),
          ...options.metadata,
        }
      : current?.metadataJson
        ? parseJson<Record<string, unknown>>(current.metadataJson, {})
        : undefined;

    this.drizzleDb
      .update(deliveriesTable)
      .set({
        status,
        leaseOwner: options.leaseOwner ?? null,
        leaseExpiresAt: writeTimestampMs(options.leaseExpiresAt) ?? null,
        metadataJson: stringify(mergedMetadata),
      })
      .where(eq(deliveriesTable.id, deliveryId))
      .run();
  }

  listDeliveryAttempts(deliveryId: string): DeliveryAttempt[] {
    const rows = this.drizzleReadDb
      .select()
      .from(deliveryAttemptsTable)
      .where(eq(deliveryAttemptsTable.deliveryId, deliveryId))
      .orderBy(asc(deliveryAttemptsTable.attempt), asc(deliveryAttemptsTable.createdAt))
      .all();

    return (rows as DeliveryAttemptProjectionRow[]).map(deliveryAttemptFromRow);
  }

  recordDeliveryAttempt(attempt: DeliveryAttempt): void {
    this.drizzleDb
      .insert(deliveryAttemptsTable)
      .values({
        id: attempt.id,
        deliveryId: attempt.deliveryId,
        attempt: attempt.attempt,
        status: attempt.status,
        error: attempt.error ?? null,
        externalRef: attempt.externalRef ?? null,
        metadataJson: stringify(attempt.metadata),
        createdAt: writeTimestampMs(attempt.createdAt),
      })
      .onConflictDoUpdate({
        target: deliveryAttemptsTable.id,
        set: {
          deliveryId: attempt.deliveryId,
          attempt: attempt.attempt,
          status: attempt.status,
          error: attempt.error ?? null,
          externalRef: attempt.externalRef ?? null,
          metadataJson: stringify(attempt.metadata),
          createdAt: writeTimestampMs(attempt.createdAt),
        },
      })
      .run();
  }

  createOrGetDurableAction(input: DurableActionCreateInput): {
    action: DurableAction;
    duplicate: boolean;
  } {
    const existing = input.idempotencyKey
      ? queryGet<DurableActionRow, [string, string, string]>(
          this.db,
          `SELECT * FROM durable_actions
           WHERE authority_cell_id = ?1 AND kind = ?2 AND idempotency_key = ?3`,
          input.authorityCellId,
          input.kind,
          input.idempotencyKey,
        )
      : queryGet<DurableActionRow, [string]>(
          this.db,
          "SELECT * FROM durable_actions WHERE id = ?1",
          input.id,
        );
    if (existing) {
      return { action: durableActionFromRow(existing), duplicate: true };
    }

    const action: DurableAction = {
      id: input.id,
      kind: input.kind,
      subjectId: input.subjectId,
      authorityCellId: input.authorityCellId,
      state: "pending",
      idempotencyKey: input.idempotencyKey,
      leaseGeneration: 0,
      createdAt: input.createdAt,
      updatedAt: input.createdAt,
      metadata: input.metadata,
    };
    this.recordDurableAction(action);
    return { action, duplicate: false };
  }

  recordDurableAction(action: DurableAction): void {
    this.db.query(
      `INSERT INTO durable_actions (
        id, kind, subject_id, authority_cell_id, state, idempotency_key, lease_owner,
        lease_generation, lease_expires_at, metadata_json, created_at, updated_at
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)
      ON CONFLICT DO UPDATE SET
        kind = excluded.kind,
        subject_id = excluded.subject_id,
        authority_cell_id = excluded.authority_cell_id,
        state = excluded.state,
        idempotency_key = excluded.idempotency_key,
        lease_owner = excluded.lease_owner,
        lease_generation = excluded.lease_generation,
        lease_expires_at = excluded.lease_expires_at,
        metadata_json = excluded.metadata_json,
        created_at = excluded.created_at,
        updated_at = excluded.updated_at`,
    ).run(
      action.id,
      action.kind,
      action.subjectId,
      action.authorityCellId,
      action.state,
      action.idempotencyKey ?? null,
      action.leaseOwner ?? null,
      action.leaseGeneration,
      writeTimestampMs(action.leaseExpiresAt) ?? null,
      stringify(action.metadata),
      writeTimestampMs(action.createdAt),
      writeTimestampMs(action.updatedAt),
    );
  }

  getDurableAction(actionId: string): DurableAction | null {
    const row = queryGet<DurableActionRow, [string]>(
      this.readDb,
      "SELECT * FROM durable_actions WHERE id = ?1",
      actionId,
    );
    return row ? durableActionFromRow(row) : null;
  }

  getDurableActionByIdempotencyKey(input: {
    authorityCellId: string;
    kind: DurableAction["kind"];
    idempotencyKey: string;
  }): DurableAction | null {
    const row = queryGet<DurableActionRow, [string, string, string]>(
      this.readDb,
      `SELECT * FROM durable_actions
       WHERE authority_cell_id = ?1 AND kind = ?2 AND idempotency_key = ?3`,
      input.authorityCellId,
      input.kind,
      input.idempotencyKey,
    );
    return row ? durableActionFromRow(row) : null;
  }

  listDueDurableActions(input: {
    kind?: DurableAction["kind"];
    authorityCellId?: string;
    dueAtLte: number;
    claimableAt?: number;
    limit?: number;
  }): DurableAction[] {
    const limit = Math.max(1, Math.min(500, Math.floor(input.limit ?? 50)));
    const claimableAt = writeTimestampMs(input.claimableAt ?? input.dueAtLte);
    const where: string[] = [
      `(
        state IN ('pending', 'waiting')
        OR (
          state NOT IN ('completed', 'failed', 'cancelled')
          AND lease_expires_at IS NOT NULL
          AND lease_expires_at <= ?1
        )
      )`,
      `COALESCE(
        CAST(json_extract(metadata_json, '$.dueAt') AS REAL),
        CAST(json_extract(metadata_json, '$.due_at') AS REAL)
      ) <= ?2`,
    ];
    const params: Array<string | number> = [claimableAt, input.dueAtLte];

    if (input.kind) {
      params.push(input.kind);
      where.push(`kind = ?${params.length}`);
    }
    if (input.authorityCellId) {
      params.push(input.authorityCellId);
      where.push(`authority_cell_id = ?${params.length}`);
    }
    params.push(limit);

    const rows = this.readDb.query(
      `SELECT *
       FROM durable_actions
       WHERE ${where.join(" AND ")}
       ORDER BY COALESCE(
         CAST(json_extract(metadata_json, '$.dueAt') AS REAL),
         CAST(json_extract(metadata_json, '$.due_at') AS REAL)
       ) ASC,
       updated_at ASC
       LIMIT ?${params.length}`,
    ).all(...params) as DurableActionRow[];
    return rows.map(durableActionFromRow);
  }

  claimDurableAction(input: DurableActionClaimInput): DurableAction | null {
    const current = queryGet<DurableActionRow, [string]>(
      this.db,
      "SELECT * FROM durable_actions WHERE id = ?1",
      input.actionId,
    );
    if (!current) {
      return null;
    }
    const now = writeTimestampMs(input.claimedAt);
    const terminal = current.state === "completed"
      || current.state === "failed"
      || current.state === "cancelled";
    const leaseExpired = current.lease_expires_at !== null && current.lease_expires_at <= now;
    const claimable = current.state === "pending"
      || current.state === "waiting"
      || (!terminal && leaseExpired);
    if (!claimable) {
      return durableActionFromRow(current);
    }

    const nextGeneration = current.lease_generation + 1;
    const leaseExpiresAt = now + input.leaseMs;
    const result = this.db.query(
      `UPDATE durable_actions
       SET state = 'leased',
           lease_owner = ?2,
           lease_generation = ?3,
           lease_expires_at = ?4,
           updated_at = ?5
       WHERE id = ?1
         AND lease_generation = ?6
         AND (
           state IN ('pending', 'waiting')
           OR (
             state NOT IN ('completed', 'failed', 'cancelled')
             AND lease_expires_at IS NOT NULL
             AND lease_expires_at <= ?5
           )
         )`,
    ).run(
      input.actionId,
      input.owner,
      nextGeneration,
      leaseExpiresAt,
      now,
      current.lease_generation,
    ) as { changes?: number };

    if ((result.changes ?? 0) === 0) {
      // Claim loss is represented by returning the current action. Callers
      // determine ownership by comparing leaseOwner/leaseGeneration to their
      // requested owner and the expected next generation.
      return this.getDurableAction(input.actionId);
    }

    return this.getDurableAction(input.actionId);
  }

  heartbeatDurableAction(input: DurableActionHeartbeatInput): DurableAction | null {
    const heartbeatAt = writeTimestampMs(input.heartbeatAt);
    const leaseExpiresAt = heartbeatAt + input.leaseMs;
    const result = this.db.query(
      `UPDATE durable_actions
       SET lease_expires_at = MAX(COALESCE(lease_expires_at, 0), ?4),
           updated_at = MAX(updated_at, ?5)
       WHERE id = ?1
         AND lease_owner = ?2
         AND lease_generation = ?3
         AND state NOT IN ('completed', 'failed', 'cancelled')`,
    ).run(
      input.actionId,
      input.owner,
      input.generation,
      leaseExpiresAt,
      heartbeatAt,
    ) as { changes?: number };

    return (result.changes ?? 0) > 0
      ? this.getDurableAction(input.actionId)
      : null;
  }

  transitionDurableAction(input: {
    actionId: string;
    owner: string;
    generation: number;
    nextState: DurableAction["state"];
    transitionedAt: number;
    metadata?: Record<string, unknown>;
  }): DurableAction | null {
    const current = queryGet<DurableActionRow, [string]>(
      this.db,
      "SELECT * FROM durable_actions WHERE id = ?1",
      input.actionId,
    );
    if (!current || current.lease_owner !== input.owner || current.lease_generation !== input.generation) {
      return null;
    }
    const metadata = input.metadata
      ? {
          ...parseJson<Record<string, unknown>>(current.metadata_json, {}),
          ...input.metadata,
        }
      : parseJson<Record<string, unknown> | undefined>(current.metadata_json, undefined);
    this.db.query(
      `UPDATE durable_actions
       SET state = ?2,
           metadata_json = ?3,
           updated_at = ?4
       WHERE id = ?1`,
    ).run(input.actionId, input.nextState, stringify(metadata), writeTimestampMs(input.transitionedAt));
    return this.getDurableAction(input.actionId);
  }

  startDurableAttempt(input: {
    id: string;
    actionId: string;
    owner: string;
    generation: number;
    startedAt: number;
    metadata?: Record<string, unknown>;
  }): DurableAttempt | null {
    const createAttempt = (this.db as SQLiteTransactionalDatabase).transaction(
      (): DurableAttempt | null => {
        const action = queryGet<DurableActionRow, [string]>(
          this.db,
          "SELECT * FROM durable_actions WHERE id = ?1",
          input.actionId,
        );
        if (!action || action.lease_owner !== input.owner || action.lease_generation !== input.generation) {
          return null;
        }
        const attemptNumber = (queryGet<{ next_attempt: number | null }, [string]>(
          this.db,
          "SELECT MAX(attempt) + 1 AS next_attempt FROM durable_attempts WHERE action_id = ?1",
          input.actionId,
        )?.next_attempt ?? 1);
        const attempt: DurableAttempt = {
          id: input.id,
          actionId: input.actionId,
          attempt: attemptNumber,
          state: "running",
          leaseGeneration: input.generation,
          startedAt: input.startedAt,
          metadata: input.metadata,
        };
        this.recordDurableAttempt(attempt);
        return attempt;
      },
    );
    try {
      return createAttempt();
    } catch (error) {
      if (isSqliteConstraintError(error)) {
        return null;
      }
      throw error;
    }
  }

  recordDurableAttempt(attempt: DurableAttempt): void {
    this.db.query(
      `INSERT INTO durable_attempts (
        id, action_id, attempt, state, lease_generation, error, started_at,
        completed_at, metadata_json
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)
      ON CONFLICT(id) DO UPDATE SET
        action_id = excluded.action_id,
        attempt = excluded.attempt,
        state = excluded.state,
        lease_generation = excluded.lease_generation,
        error = excluded.error,
        started_at = excluded.started_at,
        completed_at = excluded.completed_at,
        metadata_json = excluded.metadata_json`,
    ).run(
      attempt.id,
      attempt.actionId,
      attempt.attempt,
      attempt.state,
      attempt.leaseGeneration,
      attempt.error ?? null,
      writeTimestampMs(attempt.startedAt) ?? null,
      writeTimestampMs(attempt.completedAt) ?? null,
      stringify(attempt.metadata),
    );
  }

  listDurableAttempts(actionId: string): DurableAttempt[] {
    return queryAll<DurableAttemptRow, [string]>(
      this.readDb,
      "SELECT * FROM durable_attempts WHERE action_id = ?1 ORDER BY attempt ASC",
      actionId,
    ).map(durableAttemptFromRow);
  }

  commitDurableCheckpoint(checkpoint: DurableCheckpoint): {
    checkpoint: DurableCheckpoint;
    duplicate: boolean;
  } | null {
    if (!this.durableFactLeaseMatches(
      checkpoint.actionId,
      checkpoint.leaseOwner,
      checkpoint.leaseGeneration,
    )) {
      return null;
    }
    if (checkpoint.ownerAttemptId && !this.durableAttemptStillOwnsAction(
      checkpoint.actionId,
      checkpoint.ownerAttemptId,
    )) {
      return null;
    }
    const existing = queryGet<DurableCheckpointRow, [string, string]>(
      this.db,
      "SELECT * FROM durable_checkpoints WHERE action_id = ?1 AND name = ?2",
      checkpoint.actionId,
      checkpoint.name,
    );
    if (existing) {
      return { checkpoint: durableCheckpointFromRow(existing), duplicate: true };
    }
    this.db.query(
      `INSERT INTO durable_checkpoints (
        action_id, name, payload_json, owner_attempt_id, created_at
      ) VALUES (?1, ?2, ?3, ?4, ?5)`,
    ).run(
      checkpoint.actionId,
      checkpoint.name,
      stringify(checkpoint.payload),
      checkpoint.ownerAttemptId ?? null,
      writeTimestampMs(checkpoint.createdAt),
    );
    return { checkpoint, duplicate: false };
  }

  emitDurableSignal(signal: DurableSignal): {
    signal: DurableSignal;
    duplicate: boolean;
  } | null {
    if (!this.durableFactLeaseMatches(
      signal.actionId,
      signal.leaseOwner,
      signal.leaseGeneration,
    )) {
      return null;
    }
    const existing = queryGet<DurableSignalRow, [string, string]>(
      this.db,
      "SELECT * FROM durable_signals WHERE action_id = ?1 AND name = ?2",
      signal.actionId,
      signal.name,
    );
    if (existing) {
      return { signal: durableSignalFromRow(existing), duplicate: true };
    }
    this.db.query(
      "INSERT INTO durable_signals (action_id, name, payload_json, emitted_at) VALUES (?1, ?2, ?3, ?4)",
    ).run(signal.actionId, signal.name, stringify(signal.payload), writeTimestampMs(signal.emittedAt));
    return { signal, duplicate: false };
  }

  private durableFactLeaseMatches(
    actionId: string,
    owner: string | undefined,
    generation: number | undefined,
  ): boolean {
    if (!owner && generation === undefined) {
      // Undefined lease identity is the journal replay path. Live command
      // callers should pass both fields so stale owners cannot write facts.
      return true;
    }
    if (!owner || generation === undefined) {
      return false;
    }
    const action = queryGet<DurableActionRow, [string]>(
      this.db,
      "SELECT * FROM durable_actions WHERE id = ?1",
      actionId,
    );
    return Boolean(
      action
      && action.lease_owner === owner
      && action.lease_generation === generation
      && action.state !== "completed"
      && action.state !== "failed"
      && action.state !== "cancelled",
    );
  }

  private durableAttemptStillOwnsAction(
    actionId: string,
    attemptId: string,
  ): boolean {
    const attempt = queryGet<DurableAttemptRow, [string, string]>(
      this.db,
      "SELECT * FROM durable_attempts WHERE id = ?1 AND action_id = ?2",
      attemptId,
      actionId,
    );
    if (!attempt) {
      return false;
    }
    const action = queryGet<DurableActionRow, [string]>(
      this.db,
      "SELECT * FROM durable_actions WHERE id = ?1",
      actionId,
    );
    return Boolean(
      action
      && action.lease_generation === attempt.lease_generation
      && action.state !== "completed"
      && action.state !== "failed"
      && action.state !== "cancelled",
    );
  }

  private recordActivityItem(item: ActivityItem): void {
    this.db.query(
      `INSERT OR REPLACE INTO activity_items (
        id, kind, ts, conversation_id, message_id, invocation_id, flight_id, record_id,
        actor_id, counterpart_id, agent_id, workspace_root, session_id, title, summary, payload_json
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)`,
    ).run(
      item.id,
      item.kind,
      writeTimestampMs(item.ts),
      item.conversationId ?? null,
      item.messageId ?? null,
      item.invocationId ?? null,
      item.flightId ?? null,
      item.recordId ?? null,
      item.actorId ?? null,
      item.counterpartId ?? null,
      item.agentId ?? null,
      item.workspaceRoot ?? null,
      item.sessionId ?? null,
      item.title ?? null,
      item.summary ?? null,
      stringify(item.payload),
    );
  }

  private projectMessageActivity(message: MessageRecord): ActivityItem {
    const agentId = this.resolveActivityAgentIdForMessage(message);
    const counterpartId = this.resolveCounterpartIdForMessage(message, agentId);
    const agentContext = this.resolveAgentContext(agentId);
    const kind = this.classifyMessageActivity(message, agentId, counterpartId);
    const bodySummary = summarizeText(message.body);

    return {
      id: `activity:message:${message.id}`,
      kind,
      ts: message.createdAt,
      conversationId: message.conversationId,
      messageId: message.id,
      actorId: message.actorId,
      counterpartId: counterpartId ?? undefined,
      agentId: agentId ?? undefined,
      workspaceRoot: agentContext.workspaceRoot ?? undefined,
      sessionId: agentContext.sessionId ?? undefined,
      title: bodySummary,
      summary: kind === "status_message" || kind === "ask_working" || kind === "ask_failed"
        ? bodySummary
        : undefined,
      payload: {
        class: message.class,
        replyToMessageId: message.replyToMessageId ?? null,
        mentionActorIds: (message.mentions ?? []).map((mention) => mention.actorId),
        visibility: message.visibility,
        policy: message.policy,
        agentHarness: agentContext.harness,
        ...(agentContext.model ? { agentModel: agentContext.model } : {}),
      },
    };
  }

  private projectInvocationActivity(invocation: InvocationRequest): ActivityItem {
    const agentContext = this.resolveAgentContext(invocation.targetAgentId);
    return {
      id: `activity:invocation:${invocation.id}`,
      kind: "invocation_recorded",
      ts: invocation.createdAt,
      conversationId: invocation.conversationId ?? undefined,
      messageId: invocation.messageId ?? undefined,
      invocationId: invocation.id,
      actorId: invocation.requesterId,
      counterpartId: invocation.targetAgentId,
      agentId: invocation.targetAgentId,
      workspaceRoot: agentContext.workspaceRoot ?? undefined,
      sessionId: agentContext.sessionId ?? undefined,
      title: summarizeText(invocation.task),
      summary: invocation.action,
      payload: {
        action: invocation.action,
        targetNodeId: invocation.targetNodeId ?? null,
        ensureAwake: invocation.ensureAwake,
        stream: invocation.stream,
        timeoutMs: invocation.timeoutMs ?? null,
        agentHarness: agentContext.harness,
        ...(agentContext.model ? { agentModel: agentContext.model } : {}),
      },
    };
  }

  private projectFlightActivity(flight: FlightRecord): ActivityItem {
    const agentContext = this.resolveAgentContext(flight.targetAgentId);
    return {
      id: `activity:flight:${flight.id}`,
      kind: "flight_updated",
      ts: flight.completedAt ?? flight.startedAt ?? currentTimestampMs(),
      invocationId: flight.invocationId,
      flightId: flight.id,
      actorId: flight.requesterId,
      counterpartId: flight.targetAgentId,
      agentId: flight.targetAgentId,
      workspaceRoot: agentContext.workspaceRoot ?? undefined,
      sessionId: agentContext.sessionId ?? undefined,
      title: summarizeText(flight.summary ?? flight.state),
      summary: summarizeText(flight.error ?? flight.output ?? flight.summary ?? flight.state),
      payload: {
        state: flight.state,
        startedAt: flight.startedAt ?? null,
        completedAt: flight.completedAt ?? null,
        agentHarness: agentContext.harness,
        ...(agentContext.model ? { agentModel: agentContext.model } : {}),
      },
    };
  }

  private classifyMessageActivity(
    message: MessageRecord,
    agentId: string | null,
    counterpartId: string | null,
  ): ActivityItemKind {
    const body = message.body.toLowerCase();
    if (message.class === "status") {
      if (/failed|timed out|error/.test(body)) {
        return "ask_failed";
      }
      if (/working|running|waking|queued/.test(body)) {
        return "ask_working";
      }
      return "status_message";
    }

    if (this.isKnownAgentId(message.actorId) && counterpartId && this.isKnownAgentId(counterpartId) && counterpartId !== message.actorId) {
      return "handoff_sent";
    }

    if (message.replyToMessageId && this.isKnownAgentId(message.actorId)) {
      return "ask_replied";
    }

    if (agentId && message.actorId !== agentId && this.isDirectConversation(message.conversationId)) {
      return "ask_opened";
    }

    if (this.isKnownAgentId(message.actorId)) {
      return "agent_message";
    }

    return "message_posted";
  }

  private isDirectConversation(conversationId: string | undefined, db: ControlPlaneSqliteDatabase = this.readDb): boolean {
    if (!conversationId) {
      return false;
    }
    const row = queryGet<{ kind: string }, [string]>(
      db,
      "SELECT kind FROM conversations WHERE id = ?1 LIMIT 1",
      conversationId,
    );
    return row?.kind === "direct";
  }

  private resolveActivityAgentIdForMessage(message: MessageRecord): string | null {
    if (message.class === "status" && typeof message.metadata?.targetAgentId === "string" && this.isKnownAgentId(message.metadata.targetAgentId)) {
      return message.metadata.targetAgentId;
    }

    if (this.isKnownAgentId(message.actorId)) {
      return message.actorId;
    }

    const mentionedAgentIds = Array.from(new Set(
      (message.mentions ?? [])
        .map((mention) => mention.actorId)
        .filter((actorId) => this.isKnownAgentId(actorId)),
    ));
    if (mentionedAgentIds.length === 1) {
      return mentionedAgentIds[0] ?? null;
    }

    const conversationAgents = this.listConversationAgentIds(message.conversationId).filter((actorId) => actorId !== message.actorId);
    if (conversationAgents.length === 1) {
      return conversationAgents[0] ?? null;
    }

    return null;
  }

  private resolveCounterpartIdForMessage(message: MessageRecord, agentId: string | null): string | null {
    const conversationMembers = this.listConversationMemberIds(message.conversationId).filter((actorId) => actorId !== message.actorId);
    if (agentId && message.actorId !== agentId) {
      return message.actorId;
    }

    const explicitMentions = (message.mentions ?? [])
      .map((mention) => mention.actorId)
      .filter((actorId) => actorId !== message.actorId);
    if (explicitMentions.length === 1) {
      return explicitMentions[0] ?? null;
    }

    if (conversationMembers.length === 1) {
      return conversationMembers[0] ?? null;
    }

    return null;
  }

  private listConversationAgentIds(conversationId: string | undefined, db: ControlPlaneSqliteDatabase = this.readDb): string[] {
    if (!conversationId) {
      return [];
    }

    return queryAll<{ actor_id: string }, [string]>(
      db,
      `SELECT cm.actor_id
      FROM conversation_members cm
      JOIN agents a ON a.id = cm.actor_id
      WHERE cm.conversation_id = ?1`,
      conversationId,
    ).map((row) => row.actor_id);
  }

  private listConversationMemberIds(conversationId: string | undefined, db: ControlPlaneSqliteDatabase = this.readDb): string[] {
    if (!conversationId) {
      return [];
    }

    return queryAll<{ actor_id: string }, [string]>(
      db,
      "SELECT actor_id FROM conversation_members WHERE conversation_id = ?1",
      conversationId,
    ).map((row) => row.actor_id);
  }

  private isKnownAgentId(actorId: string | undefined | null, db: ControlPlaneSqliteDatabase = this.readDb): actorId is string {
    if (!actorId) {
      return false;
    }

    const row = queryGet<{ id: string }, [string]>(
      db,
      "SELECT id FROM agents WHERE id = ?1 LIMIT 1",
      actorId,
    );
    return Boolean(row?.id);
  }

  /** Where the agent works and what runs it, read from its latest endpoint
      when an activity is recorded — so the activity carries its own context
      and readers never join back to a roster that may have moved on. */
  private resolveAgentContext(agentId: string | undefined | null): {
    workspaceRoot: string | null;
    sessionId: string | null;
    harness: string | null;
    model: string | null;
  } {
    if (!agentId) {
      return { workspaceRoot: null, sessionId: null, harness: null, model: null };
    }

    const row = queryGet<Pick<EndpointRow, "project_root" | "cwd" | "session_id" | "harness"> & { model: unknown }, [string]>(
      this.readDb,
      `SELECT project_root, cwd, session_id, harness,
        json_extract(metadata_json, '$.model') AS model
      FROM agent_endpoints
      WHERE agent_id = ?1
      ORDER BY updated_at DESC
      LIMIT 1`,
      agentId,
    );

    return {
      workspaceRoot: row?.project_root ?? row?.cwd ?? null,
      sessionId: row?.session_id ?? null,
      harness: row?.harness || null,
      model: typeof row?.model === "string" && row.model.trim() ? row.model.trim() : null,
    };
  }

  /**
   * SCO-031 §5: lazy singleton `Conversations` api bound to this store.
   * Callers do `store.conversations.findById(id)` rather than reaching for
   * `getConversation` directly. The api owns conversation identity logic
   * (legacy structural-ID parsing, future `ensureByNaturalKey` semantics).
   */
  get conversations(): ConversationsApi {
    if (!this.conversationsApi) {
      this.conversationsApi = new Conversations(this);
    }
    return this.conversationsApi;
  }

  /**
   * @internal SCO-031: writer-side SQLite database exposed to `Conversations`
   * so the api can issue conversation-only queries without opening a third
   * connection. Not part of the public API; downstream code should go through
   * `store.conversations` or other purpose-built methods.
   */
  get writerDb(): ControlPlaneSqliteDatabase {
    return this.db;
  }

  /**
   * Run one synchronous startup-replay batch atomically. Store methods normally
   * read through the separate read-only connection, but dependencies written
   * earlier in this transaction must be visible while deriving activity and
   * thread records. The normal reader is restored even when a write throws.
   */
  runReplayTransaction(operation: () => void): void {
    (this.db as SQLiteTransactionalDatabase).transaction(() => {
      const previousReadDb = this.readDb;
      this.readDb = this.db;
      try {
        operation();
      } finally {
        this.readDb = previousReadDb;
      }
    })();
  }

  /**
   * @internal SCO-031: read-side SQLite database (PRAGMA `query_only`) exposed to
   * `Conversations`. Same caveats as `writerDb` — internal only.
   */
  get readerDb(): ControlPlaneSqliteDatabase {
    return this.readDb;
  }

  /**
   * Load the canonical `ConversationDefinition` for a conversation id, or
   * `null` when the row is unknown. Promoted to public per SCO-031 §13 Q3 so
   * `Conversations.findById` can call it without reaching into a private — the
   * api (`packages/runtime/src/conversations/api.ts`) is the intended caller.
   * Other call sites should prefer `store.conversations.findById` over
   * invoking this directly.
   */
  getConversation(conversationId: string, db: ControlPlaneSqliteDatabase = this.db): ConversationDefinition | null {
    const row = queryGet<ConversationRow, [string]>(
      db,
      "SELECT * FROM conversations WHERE id = ?1 LIMIT 1",
      conversationId,
    );
    if (!row) {
      return null;
    }

    return {
      id: row.id,
      kind: row.kind,
      title: row.title,
      visibility: row.visibility,
      shareMode: row.share_mode,
      authorityNodeId: row.authority_node_id,
      participantIds: this.listConversationMemberIds(row.id, db),
      topic: row.topic ?? undefined,
      parentConversationId: row.parent_conversation_id ?? undefined,
      messageId: row.message_id ?? undefined,
      metadata: parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined),
    };
  }

  private buildThreadEvents(rows: readonly ThreadEventRow[]): ThreadEventEnvelope[] {
    if (rows.length === 0) return [];
    const parsedPayloads = rows.map((row) =>
      parseJson<Record<string, unknown>>(row.payload_json, {}),
    );

    const messageIds = new Set<string>();
    const flightIds = new Set<string>();
    const collaborationRecordIds = new Set<string>();
    const collaborationEventIds = new Set<string>();

    for (const raw of parsedPayloads) {
      const ref = raw.$ref;
      if (ref === "message" && typeof (raw.message as { id?: unknown } | undefined)?.id === "string") {
        messageIds.add((raw.message as { id: string }).id);
      } else if (ref === "flight" && typeof (raw.flight as { id?: unknown } | undefined)?.id === "string") {
        flightIds.add((raw.flight as { id: string }).id);
      } else if (ref === "collaboration_record" && typeof (raw.record as { id?: unknown } | undefined)?.id === "string") {
        collaborationRecordIds.add((raw.record as { id: string }).id);
      } else if (ref === "collaboration_event" && typeof (raw.event as { id?: unknown } | undefined)?.id === "string") {
        collaborationEventIds.add((raw.event as { id: string }).id);
      }
    }

    const messages = messageIds.size > 0 ? this.readMessages([...messageIds]) : new Map<string, MessageRecord>();
    const flights = flightIds.size > 0 ? this.readFlights([...flightIds]) : new Map<string, FlightRecord>();
    const collabRecords = new Map<string, CollaborationRecord>();
    if (collaborationRecordIds.size > 0) {
      const ids = [...collaborationRecordIds];
      const placeholders = ids.map((_, idx) => `?${idx + 1}`).join(", ");
      const found = queryAll<CollaborationRecordRow, string[]>(
        this.readDb,
        `SELECT * FROM collaboration_records WHERE id IN (${placeholders})`,
        ...ids,
      );
      for (const row of found) collabRecords.set(row.id, buildCollaborationRecord(row));
    }
    const collabEvents = new Map<string, CollaborationEvent>();
    if (collaborationEventIds.size > 0) {
      const ids = [...collaborationEventIds];
      const placeholders = ids.map((_, idx) => `?${idx + 1}`).join(", ");
      const found = queryAll<CollaborationEventRow, string[]>(
        this.readDb,
        `SELECT * FROM collaboration_events WHERE id IN (${placeholders})`,
        ...ids,
      );
      for (const row of found) collabEvents.set(row.id, collaborationEventFromRow(row));
    }

    return rows.map((row, index) => {
      const raw = parsedPayloads[index]!;
      let payload: ThreadEventEnvelope["payload"];
      const ref = raw.$ref;
      if (ref === "message") {
        const id = (raw.message as { id?: string } | undefined)?.id;
        const hydrated = id ? messages.get(id) : undefined;
        payload = { message: hydrated ?? (raw.message as MessageRecord) } as ThreadEventEnvelope["payload"];
      } else if (ref === "flight") {
        const id = (raw.flight as { id?: string } | undefined)?.id;
        const hydrated = id ? flights.get(id) : undefined;
        payload = { flight: hydrated ?? (raw.flight as FlightRecord) } as ThreadEventEnvelope["payload"];
      } else if (ref === "collaboration_record") {
        const id = (raw.record as { id?: string } | undefined)?.id;
        const hydrated = id ? collabRecords.get(id) : undefined;
        payload = { record: hydrated ?? (raw.record as CollaborationRecord) } as ThreadEventEnvelope["payload"];
      } else if (ref === "collaboration_event") {
        const id = (raw.event as { id?: string } | undefined)?.id;
        const hydrated = id ? collabEvents.get(id) : undefined;
        payload = { event: hydrated ?? (raw.event as CollaborationEvent) } as ThreadEventEnvelope["payload"];
      } else {
        payload = raw as ThreadEventEnvelope["payload"];
      }
      return {
        id: row.id,
        conversationId: row.conversation_id,
        authorityNodeId: row.authority_node_id,
        seq: row.seq,
        kind: row.kind,
        actorId: row.actor_id ?? undefined,
        ts: row.ts,
        payload,
        notification: parseJson<ThreadEventNotification | undefined>(
          row.notification_json,
          undefined,
        ),
      };
    });
  }

  private buildThreadEvent(row: ThreadEventRow): ThreadEventEnvelope {
    return this.buildThreadEvents([row])[0]!;
  }

  private threadModeForConversation(conversation: ConversationDefinition): "summary" | "shared" {
    return conversation.shareMode === "summary" ? "summary" : "shared";
  }

  private appendThreadEvent(input: ThreadEventInsert): ThreadEventEnvelope {
    const existing = queryGet<ThreadEventRow, [string]>(
      this.db,
      "SELECT * FROM thread_events WHERE id = ?1 LIMIT 1",
      input.id,
    );
    if (existing) {
      return this.buildThreadEvent(existing);
    }

    const nextSeqRow = queryGet<{ next_seq: number | null }, [string]>(
      this.db,
      "SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM thread_events WHERE conversation_id = ?1",
      input.conversation.id,
    );
    const seq = nextSeqRow?.next_seq ?? 1;

    this.db.query(
      `INSERT INTO thread_events (
        id, conversation_id, authority_node_id, seq, kind, actor_id, ts, payload_json, notification_json
      ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
    ).run(
      input.id,
      input.conversation.id,
      input.conversation.authorityNodeId,
      seq,
      input.kind,
      input.actorId ?? null,
      writeTimestampMs(input.ts),
      JSON.stringify(input.storagePayload ?? input.payload),
      stringify(input.notification),
    );

    return {
      id: input.id,
      conversationId: input.conversation.id,
      authorityNodeId: input.conversation.authorityNodeId,
      seq,
      kind: input.kind,
      actorId: input.actorId,
      ts: writeTimestampMs(input.ts),
      payload: input.payload,
      notification: input.notification,
    };
  }

  private recordThreadMessageEvent(message: MessageRecord): ThreadEventEnvelope[] {
    const input = this.buildThreadMessageEvent(message);
    return input ? [this.appendThreadEvent(input)] : [];
  }

  private buildThreadMessageEvent(message: MessageRecord, db: ControlPlaneSqliteDatabase = this.db): ThreadEventInsert | null {
    const conversation = this.getConversation(message.conversationId, db);
    if (!conversation) {
      return null;
    }

    const isSummary = this.threadModeForConversation(conversation) === "summary";
    const payload = isSummary
      ? { message: this.buildThreadMessageSummary(message) }
      : { message };

    return {
      id: `thread-event:message:${message.id}:${message.createdAt}`,
      conversation,
      kind: "message.posted",
      actorId: message.actorId,
      ts: message.createdAt,
      payload,
      storagePayload: isSummary ? undefined : { $ref: "message", message: { id: message.id } },
      notification: this.buildMessageThreadNotification(message, db),
    };
  }

  private recordThreadFlightEvent(flight: FlightRecord): ThreadEventEnvelope[] {
    const invocation = queryGet<Pick<InvocationRow, "conversation_id">, [string]>(
      this.db,
      "SELECT conversation_id FROM invocations WHERE id = ?1 LIMIT 1",
      flight.invocationId,
    );
    if (!invocation?.conversation_id) {
      return [];
    }

    const conversation = this.getConversation(invocation.conversation_id);
    if (!conversation) {
      return [];
    }

    const isSummary = this.threadModeForConversation(conversation) === "summary";
    const payload = isSummary
      ? { flight: this.buildThreadFlightSummary(flight) }
      : { flight };
    const ts = flight.completedAt ?? flight.startedAt ?? currentTimestampMs();

    return [this.appendThreadEvent({
      id: `thread-event:flight:${flight.id}:${flight.state}:${ts}`,
      conversation,
      kind: "flight.updated",
      actorId: flight.requesterId,
      ts,
      payload,
      storagePayload: isSummary
        ? undefined
        : { $ref: "flight", flight: this.buildThreadFlightSummary(flight) },
      notification: this.buildFlightThreadNotification(flight),
    })];
  }

  private recordThreadCollaborationEvent(record: CollaborationRecord): ThreadEventEnvelope[] {
    if (!record.conversationId) {
      return [];
    }

    const conversation = this.getConversation(record.conversationId);
    if (!conversation) {
      return [];
    }

    const isSummary = this.threadModeForConversation(conversation) === "summary";
    const payload = isSummary
      ? { record: this.buildThreadCollaborationSummary(record) }
      : { record };

    return [this.appendThreadEvent({
      id: `thread-event:collaboration:${record.id}:${record.updatedAt}`,
      conversation,
      kind: "collaboration.upserted",
      actorId: record.createdById,
      ts: record.updatedAt,
      payload,
      storagePayload: isSummary
        ? undefined
        : { $ref: "collaboration_record", record: this.buildThreadCollaborationSummary(record) },
      notification: this.buildCollaborationThreadNotification(record),
    })];
  }

  private recordThreadCollaborationEventAppend(event: CollaborationEvent): ThreadEventEnvelope[] {
    const record = queryGet<CollaborationRecordRow, [string]>(
      this.db,
      "SELECT * FROM collaboration_records WHERE id = ?1 LIMIT 1",
      event.recordId,
    );
    if (!record?.conversation_id) {
      return [];
    }

    const conversation = this.getConversation(record.conversation_id);
    if (!conversation) {
      return [];
    }

    const isSummary = this.threadModeForConversation(conversation) === "summary";
    const payload = isSummary
      ? { event: this.buildThreadCollaborationEventSummary(event) }
      : { event };

    return [this.appendThreadEvent({
      id: `thread-event:collaboration-event:${event.id}:${event.at}`,
      conversation,
      kind: "collaboration.event.appended",
      actorId: event.actorId,
      ts: event.at,
      payload,
      storagePayload: isSummary
        ? undefined
        : { $ref: "collaboration_event", event: this.buildThreadCollaborationEventSummary(event) },
      notification: undefined,
    })];
  }

  /**
   * Prune aged `thread_events` rows while always retaining the highest `seq`
   * row per conversation so `latestThreadSeq` / `MAX(seq)` and read-cursor
   * frontiers never regress.
   */
  /**
   * Deletes up to `maxRows` aged rows, walking the retention index from where
   * the previous call stopped. Kept rows (the newest per conversation) are
   * passed over once per cycle instead of on every call, and one call examines
   * at most four batches of index entries. The cursor resets when a walk
   * reaches the cutoff, so a kept row that a newer event has since superseded
   * is deleted on the next cycle.
   */
  pruneThreadEvents(options: { cutoff: number; maxRows?: number }): number {
    if (!Number.isFinite(options.cutoff) || options.cutoff <= 0) return 0;
    const maxRows = Math.max(1, Math.min(25_000, Math.floor(options.maxRows ?? 5_000)));
    type Row = { ts: number; conversation_id: string; seq: number; id: string; deletable: number };
    const scan = this.db.query<Row>(PRUNE_THREAD_EVENTS_SCAN_SQL);
    const resume = this.db.query<Row>(PRUNE_THREAD_EVENTS_RESUME_SQL);
    const remove = this.db.query("DELETE FROM thread_events WHERE id = ?1");
    return (this.db as SQLiteTransactionalDatabase).transaction((): number => {
      let deleted = 0;
      let examined = 0;
      while (deleted < maxRows && examined < maxRows * 4) {
        const cursor = this.threadRetentionCursor;
        const limit = maxRows - deleted;
        const rows = cursor
          ? resume.all(options.cutoff, limit, cursor.ts, cursor.conversationId, cursor.seq)
          : scan.all(options.cutoff, limit);
        examined += rows.length;
        for (const row of rows) {
          if (row.deletable) deleted += Number((remove.run(row.id) as { changes?: number } | undefined)?.changes ?? 0);
        }
        const last = rows.at(-1);
        if (rows.length < limit || !last) {
          this.threadRetentionCursor = null;
          break;
        }
        this.threadRetentionCursor = { ts: last.ts, conversationId: last.conversation_id, seq: last.seq };
      }
      return deleted;
    })();
  }

  /** One bounded step of legacy aux retention; see `runLegacyRetentionStep`. */
  pruneLegacyRetentionStep(options: Omit<LegacyRetentionStepOptions, "superseded">): LegacyRetentionStep {
    return runLegacyRetentionStep(this.db, this.legacyRetentionCursors, { ...options, superseded: this.spinePrimary });
  }

  /** One bounded step that shrinks duplicated payloads; see `runAuxPayloadStep`. */
  compactPayloadStep(options: AuxPayloadStepOptions): AuxPayloadStep {
    if (!this.spinePrimary) return { examined: 0, deleted: 0, cycleComplete: true };
    return runAuxPayloadStep(this.db, this.auxPayloadCursors, options);
  }

  /** One bounded step that retires registry rows Spine no longer has; see `runAuxRegistryStep`. */
  pruneRegistryStep(options: AuxRegistryStepOptions): AuxRegistryStep {
    if (!this.spinePrimary) return { examined: 0, deleted: 0, cycleComplete: true };
    return runAuxRegistryStep(this.db, this.auxRegistryCursors, options);
  }

  /** Prune aged `activity_items` rows beyond the rolling retention horizon. */
  pruneActivityItems(options: { cutoff: number; maxRows?: number }): number {
    if (!Number.isFinite(options.cutoff) || options.cutoff <= 0) return 0;
    const maxRows = Math.max(1, Math.min(25_000, Math.floor(options.maxRows ?? 5_000)));
    const result = this.db.query(
      `DELETE FROM activity_items
       WHERE id IN (
         SELECT id
         FROM activity_items
         WHERE ts < ?1
         ORDER BY ts ASC
         LIMIT ?2
       )`,
    ).run(options.cutoff, maxRows);
    return Number((result as { changes?: number } | undefined)?.changes ?? 0);
  }

  private buildThreadMessageSummary(message: MessageRecord): ThreadMessageSummary {
    return {
      id: message.id,
      actorId: message.actorId,
      class: message.class,
      replyToMessageId: message.replyToMessageId,
      threadConversationId: message.threadConversationId,
      mentionActorIds: (message.mentions ?? []).map((mention) => mention.actorId),
      createdAt: message.createdAt,
      summary: summarizeText(message.body),
    };
  }

  private buildThreadFlightSummary(flight: FlightRecord): ThreadFlightSummary {
    return threadFlightSummary(flight);
  }

  private buildThreadCollaborationSummary(record: CollaborationRecord): ThreadCollaborationSummary {
    return {
      id: record.id,
      kind: record.kind,
      state: record.state,
      acceptanceState: record.acceptanceState,
      title: record.title,
      summary: record.summary,
      ownerId: record.ownerId,
      nextMoveOwnerId: record.nextMoveOwnerId,
      updatedAt: record.updatedAt,
    };
  }

  private buildThreadCollaborationEventSummary(event: CollaborationEvent): ThreadCollaborationEventSummary {
    return {
      id: event.id,
      recordId: event.recordId,
      recordKind: event.recordKind,
      kind: event.kind,
      actorId: event.actorId,
      at: event.at,
      summary: event.summary,
    };
  }

  private buildMessageThreadNotification(message: MessageRecord, db: ControlPlaneSqliteDatabase = this.db): ThreadEventNotification | undefined {
    const mentionActorIds = [...new Set(
      (message.mentions ?? [])
        .map((mention) => mention.actorId)
        .filter((actorId) => actorId && actorId !== message.actorId),
    )];
    if (mentionActorIds.length > 0) {
      return {
        tier: "badge",
        targetActorIds: mentionActorIds,
        reason: "mention",
        summary: summarizeText(message.body, 80),
      };
    }

    if (!message.replyToMessageId) {
      return undefined;
    }

    const replyTarget = queryGet<{ actor_id: string }, [string]>(
      db,
      "SELECT actor_id FROM messages WHERE id = ?1 LIMIT 1",
      message.replyToMessageId,
    );
    if (!replyTarget?.actor_id || replyTarget.actor_id === message.actorId) {
      return undefined;
    }

    return {
      tier: "badge",
      targetActorIds: [replyTarget.actor_id],
      reason: "thread_reply",
      summary: summarizeText(message.body, 80),
    };
  }

  private buildFlightThreadNotification(flight: FlightRecord): ThreadEventNotification | undefined {
    if (flight.state === "completed") {
      return {
        tier: "badge",
        targetActorIds: [flight.requesterId],
        reason: "flight_completed",
        summary: summarizeText(flight.summary ?? `${flight.targetAgentId} completed`, 80),
      };
    }

    if (flight.state === "failed") {
      return {
        tier: "interrupt",
        targetActorIds: [flight.requesterId],
        reason: "flight_failed",
        summary: summarizeText(flight.error ?? flight.summary ?? `${flight.targetAgentId} failed`, 80),
      };
    }

    return undefined;
  }

  private buildCollaborationThreadNotification(record: CollaborationRecord): ThreadEventNotification | undefined {
    if (!record.nextMoveOwnerId || record.nextMoveOwnerId === record.createdById) {
      return undefined;
    }

    return {
      tier: "badge",
      targetActorIds: [record.nextMoveOwnerId],
      reason: "next_move",
      summary: summarizeText(record.summary ?? record.title, 80),
    };
  }

  private listConversationThreadMessages(
    conversation: ConversationDefinition,
  ): ThreadSnapshot["messages"] {
    // Rowid breaks created_at ties in insertion order, as the whole-table read did.
    const messages = this.hydrateMessageRows(queryAll<MessageRow, [string]>(
      this.readDb,
      THREAD_SNAPSHOT_MESSAGES_SQL,
      conversation.id,
    ));

    return messages.map((message) => (
      this.threadModeForConversation(conversation) === "summary"
        ? this.buildThreadMessageSummary(message)
        : message
    ));
  }

  private listConversationThreadCollaboration(
    conversation: ConversationDefinition,
  ): ThreadSnapshot["collaboration"] {
    const records = queryAll<CollaborationRecordRow, [string]>(
      this.readDb,
      THREAD_SNAPSHOT_COLLABORATION_SQL,
      conversation.id,
    ).map(buildCollaborationRecord);

    return records.map((record) => (
      this.threadModeForConversation(conversation) === "summary"
        ? this.buildThreadCollaborationSummary(record)
        : record
    ));
  }

  private listConversationThreadFlights(
    conversation: ConversationDefinition,
  ): ThreadSnapshot["activeFlights"] {
    const rows = queryAll<FlightRow, [string]>(
      this.readDb,
      `SELECT f.*
      FROM flights f
      JOIN invocations i ON i.id = f.invocation_id
      WHERE i.conversation_id = ?1
        AND f.state IN ('queued', 'waking', 'running', 'waiting')
      ORDER BY COALESCE(f.completed_at, f.started_at, 0) ASC`,
      conversation.id,
    );

    return rows.map((row) => {
      const flight: FlightRecord = {
        id: row.id,
        invocationId: row.invocation_id,
        requesterId: row.requester_id,
        targetAgentId: row.target_agent_id,
        state: row.state,
        summary: row.summary ?? undefined,
        output: row.output ?? undefined,
        error: row.error ?? undefined,
        labels: parseJson<string[] | undefined>(row.labels_json, undefined),
        metadata: parseJson<Record<string, unknown> | undefined>(row.metadata_json, undefined),
        startedAt: row.started_at ?? undefined,
        completedAt: row.completed_at ?? undefined,
      };

      return this.threadModeForConversation(conversation) === "summary"
        ? this.buildThreadFlightSummary(flight)
        : flight;
    });
  }

  /** Canonical replay writes the event in the caller's transaction before its
   * checkpoint advances. Ordinary UI/event batching retains recordEvent(). */
  recordEventDurably(event: ControlEvent): void {
    let payload: string;
    try {
      payload = JSON.stringify(event.payload);
    } catch (cause) {
      throw new ControlEventSerializationError("Control event payload cannot be serialized", { cause });
    }
    this.db.query(`INSERT OR REPLACE INTO events (id, kind, actor_id, node_id, ts, payload_json)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6)`).run(
      event.id, event.kind, event.actorId, event.nodeId ?? null, writeTimestampMs(event.ts), payload,
    );
  }

  recordEvent(event: ControlEvent): void {
    this.pendingEvents.push(event);
    this.schedulePendingEventFlush();
  }

  /** WAL pages a commit may leave before it checkpoints inline; see SqliteWalCheckpointer. */
  setWalAutoCheckpoint(pages: number): void {
    if (!this.closed) this.db.exec(`PRAGMA wal_autocheckpoint = ${Math.max(1, Math.floor(pages))}`);
  }

  storageStats(): {
    pageSize: number;
    pageCount: number;
    freelistCount: number;
    autoVacuum: number;
    totalBytes: number;
    freelistBytes: number;
  } {
    const pageSize = Number((this.db.query("PRAGMA page_size").get() as { page_size?: number } | null)?.page_size ?? 4096);
    const pageCount = Number((this.db.query("PRAGMA page_count").get() as { page_count?: number } | null)?.page_count ?? 0);
    const freelistCount = Number((this.db.query("PRAGMA freelist_count").get() as { freelist_count?: number } | null)?.freelist_count ?? 0);
    const autoVacuum = Number((this.db.query("PRAGMA auto_vacuum").get() as { auto_vacuum?: number } | null)?.auto_vacuum ?? 0);
    return {
      pageSize,
      pageCount,
      freelistCount,
      autoVacuum,
      totalBytes: pageSize * pageCount,
      freelistBytes: pageSize * freelistCount,
    };
  }

  /**
   * Return freed SQLite pages to the OS in bounded increments without blocking
   * broker traffic. Only runs incremental_vacuum when auto_vacuum=INCREMENTAL (2).
   */
  reclaimFreelist(options: { maxPages?: number; checkpointWal?: boolean } = {}): {
    autoVacuum: number;
    freelistBefore: number;
    freelistAfter: number;
    reclaimedPages: number;
    walCheckpointed: boolean;
  } {
    const maxPages = Math.max(1, Math.floor(options.maxPages ?? 512));
    const before = this.storageStats();
    let walCheckpointed = false;
    if (before.autoVacuum === 2 && before.freelistCount > 0) {
      this.db.exec(`PRAGMA incremental_vacuum(${maxPages});`);
      if (options.checkpointWal !== false) {
        this.db.exec("PRAGMA wal_checkpoint(PASSIVE);");
        walCheckpointed = true;
      }
    }
    const after = this.storageStats();
    return {
      autoVacuum: after.autoVacuum,
      freelistBefore: before.freelistCount,
      freelistAfter: after.freelistCount,
      reclaimedPages: Math.max(0, before.freelistCount - after.freelistCount),
      walCheckpointed,
    };
  }
}
