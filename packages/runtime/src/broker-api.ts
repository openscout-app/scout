import { isLocalBrokerOrigin, requireBrokerNetworkTransport } from "./broker-transport.js";
export { isLocalBrokerOrigin, requireBrokerNetworkTransport } from "./broker-transport.js";
export { resolveBrokerSocketPathForBaseUrl } from "./broker-socket-path.js";
import type { BudgetQuery } from "./broker-budget.js";
import { existsSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import {
  isUnreachableMeshBrokerUrl,
  isWildcardHost,
  normalizeBrokerUrl,
  readPersistedAdvertiseScope,
  resolveAdvertiseScope,
} from "./broker-advertise-scope.js";
import {
  deriveOpenScoutInstanceLayout,
  readOpenScoutInstanceLedger,
  resolveOpenScoutInstanceName,
} from "./instance.js";
import { resolveBrokerControlUrl, resolveBrokerPort } from "./local-config.js";
import { resolveOpenScoutStateDirectory } from "./support-paths.js";
import { OPERATOR_ATTRIBUTION_HANDOFF_ENV, readLocalAdminKey, signLocalAdminRequest } from "./mesh-access-local-auth.js";

import type {
  ActorIdentity,
  AgentBrokerFeed,
  AgentDefinition,
  AgentEndpoint,
  CollaborationEvent,
  CollaborationRecord,
  ControlCommand,
  ConversationBinding,
  ConversationDefinition,
  InvocationRequest,
  MessageReactionRecord,
  MessageRecord,
  NodeDefinition,
  ScoutCapabilityAvailabilityDecision,
  ScoutCapabilityMatrixSnapshot,
  ScoutDeliverRequest,
  ScoutDeliverResponse,
  ThreadEventEnvelope,
  ThreadSnapshot,
  ThreadWatchCloseRequest,
  ThreadWatchOpenRequest,
  ThreadWatchOpenResponse,
  ThreadWatchRenewRequest,
  ThreadWatchRenewResponse,
} from "@openscout/protocol";

import type { RuntimeRegistrySnapshot, RuntimeRegistrySnapshotQuery, RuntimeNotificationRoutingSnapshot } from "./registry.js";
import type { BrokerRouteTargetInput } from "./scout-dispatcher.js";
import type { InvocationLifecycleSummary } from "./invocation-lifecycle-read-model.js";
import type { BrokerRuntimeCatalogSnapshot } from "./broker-runtime-catalog-service.js";

export type ScoutBrokerBuildIdentity = {
  packageName: string;
  version: string | null;
  commit?: string | null;
  branch?: string | null;
  buildId?: string | null;
  buildNumber?: string | null;
  mode?: "dev" | "production";
};

export type ScoutBrokerChildServiceState =
  | "running"
  | "starting"
  | "stopped"
  | "unknown"
  | "unavailable";

export type ScoutBrokerChildServiceSnapshot = {
  /** Explicit start intent, even when a child could not be spawned. */
  expected?: boolean;
  state: ScoutBrokerChildServiceState;
  managed: boolean;
  managedBy?: "broker" | "web" | "base" | "external" | "unknown";
  pid?: number | null;
  port?: number | null;
  url?: string | null;
  healthy?: boolean | null;
  recovery?: import("./broker-web-control-service.js").WebRecoveryStatus;
  detail?: string | null;
};

export type ScoutBrokerChildServiceSnapshots = {
  web?: ScoutBrokerChildServiceSnapshot;
  terminalRelay?: ScoutBrokerChildServiceSnapshot;
  localEdge?: ScoutBrokerChildServiceSnapshot;
  [name: string]: ScoutBrokerChildServiceSnapshot | undefined;
};

export type ScoutBrokerProjectionStatus = {
  state: "ready" | "warming" | "degraded" | "disabled";
  detail: string | null;
};

export type ScoutBrokerStartupStatus = import("./broker-startup-traffic-gate.js").BrokerStartupTrafficGateSnapshot;

export type ScoutBrokerLegacyMigrationHealth = {
  status: "ok" | "skipped" | "failed";
  error: string | null;
  attempted: boolean;
  migrated: boolean;
  renamedTo: string | null;
};

/** Whether the broker can write. `ok` on health stays liveness; this says if writes land. */
export type ScoutBrokerStorageStatus = {
  journal?:
    | { state: "ok" }
    | {
        state: "failing";
        since: number;
        lastFailedAt: number;
        failures: number;
        code?: string | null;
        error: string;
      };
  spine?: unknown;
  legacyMigration?: ScoutBrokerLegacyMigrationHealth;
};

export type ScoutBrokerHealthPayload = {
  ok: boolean;
  nodeId: string | null;
  meshId: string | null;
  build?: ScoutBrokerBuildIdentity;
  services?: ScoutBrokerChildServiceSnapshots;
  projection?: ScoutBrokerProjectionStatus;
  startup?: ScoutBrokerStartupStatus;
  storage?: ScoutBrokerStorageStatus;
  legacyMigration?: ScoutBrokerLegacyMigrationHealth;
  counts: {
    nodes: number;
    actors: number;
    /** Operator-facing top-level agent count. Raw storage count is `agentRecords`. */
    agents: number;
    agentRecords?: number;
    rawAgentRecords?: number;
    configuredAgents?: number;
    scoutManagedAgents?: number;
    currentAgentRegistrations?: number;
    localAgentRegistrations?: number;
    remoteAgentRegistrations?: number;
    staleAgentRegistrations?: number;
    retiredAgentRegistrations?: number;
    oneTimeAgentCards?: number;
    persistentAgentCards?: number;
    conversations: number;
    /** Null until historical membership is fully covered. */
    messages: number | null;
    flights: number;
    collaborationRecords: number;
  } | null;
};

export type ScoutBrokerJsonRequestTrace = {
  transport: "unix_socket" | "http";
  socketPath?: string;
  socketFallbackError?: string;
};

export type ScoutBrokerJsonWithTrace<T> = {
  value: T;
  trace: ScoutBrokerJsonRequestTrace;
};

export type ScoutBrokerMessageQuery = {
  conversationId?: string;
  participantId?: string;
  inboxOnly?: boolean;
  since?: number | null;
  limit?: number;
};

export type ScoutBrokerAgentFeedQuery = {
  agentId: string;
  since?: number | null;
  limit?: number;
  includeAcknowledged?: boolean;
};

export type ScoutBrokerActivityQuery = {
  agentId?: string;
  actorId?: string;
  conversationId?: string;
  limit?: number;
};

export type ScoutBrokerCollaborationRecordQuery = {
  conversationId?: string;
  includeThreads?: boolean;
  orderByCreatedAt?: boolean;
  afterCreatedAt?: number;
  orderByUpdatedAt?: boolean;
  afterUpdatedAt?: number;
  afterId?: string;
  updatedAfter?: number;
  kind?: string;
  state?: string;
  ownerId?: string;
  nextMoveOwnerId?: string;
  limit?: number;
};

export type ScoutBrokerCollaborationEventQuery = {
  recordId?: string;
  orderByCreatedAt?: boolean;
  afterCreatedAt?: number;
  afterId?: string;
  beforeCreatedAt?: number;
  beforeId?: string;
  limit?: number;
};

const STRICT_CURSOR_NUMBER_PATTERN = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:e[+-]\d+)?$/;
const STRICT_CURSOR_DECIMAL_PATTERN = /^-?(?:0|[1-9]\d*)\.\d+$/;
const STRICT_CURSOR_INTEGER_PATTERN = /^(?:0|-?[1-9]\d*)$/;

function normalizeDecimalLiteral(raw: string): string {
  const negative = raw.startsWith("-");
  const unsigned = negative ? raw.slice(1) : raw;
  const dotIndex = unsigned.indexOf(".");
  if (dotIndex === -1) {
    return unsigned === "0" ? "0" : (negative ? `-${unsigned}` : unsigned);
  }
  const intPart = unsigned.slice(0, dotIndex);
  const fracPart = unsigned.slice(dotIndex + 1).replace(/0+$/, "");
  if (fracPart.length === 0) {
    return intPart === "0" ? "0" : (negative ? `-${intPart}` : intPart);
  }
  return negative ? `-${intPart}.${fracPart}` : `${intPart}.${fracPart}`;
}

function expandCanonicalJsNumberString(canonical: string): string {
  const match = canonical.match(/^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/);
  if (!match) return canonical;
  const [, sign, intPart, fracPart = "", expStr] = match;
  const exp = Number(expStr);
  const digits = `${intPart}${fracPart}`;
  const decimalPos = intPart!.length + exp;
  if (decimalPos <= 0) {
    return `${sign}0.${"0".repeat(-decimalPos)}${digits}`;
  }
  if (decimalPos >= digits.length) {
    return `${sign}${digits}${"0".repeat(decimalPos - digits.length)}`;
  }
  return `${sign}${digits.slice(0, decimalPos)}.${digits.slice(decimalPos)}`;
}

function parseStrictCursorTimestamp(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  if (!STRICT_CURSOR_NUMBER_PATTERN.test(raw)) return Number.NaN;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || Math.abs(parsed) > Number.MAX_SAFE_INTEGER) return Number.NaN;
  const normalizedZero = parsed === 0 ? 0 : parsed;
  const canonical = String(normalizedZero);
  if (canonical === raw) {
    return normalizedZero;
  }
  if (STRICT_CURSOR_DECIMAL_PATTERN.test(raw)) {
    const normalized = normalizeDecimalLiteral(raw);
    if (expandCanonicalJsNumberString(canonical) === normalized) {
      return normalizedZero;
    }
  }
  return Number.NaN;
}

function parseStrictIntegerCursorTimestamp(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  if (!STRICT_CURSOR_INTEGER_PATTERN.test(raw)) return Number.NaN;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed)) return Number.NaN;
  return parsed === 0 ? 0 : parsed;
}

function parseStrictBooleanQueryParam(name: string, raw: string | null): boolean {
  if (raw === null) return false;
  if (raw === "true" || raw === "1") return true;
  if (raw === "false" || raw === "0") return false;
  throw new Error(`Invalid ${name} value "${raw}". Expected true, false, 1, or 0.`);
}

function parseStrictOrderByCreatedAt(raw: string | null): boolean {
  return parseStrictBooleanQueryParam("orderByCreatedAt", raw);
}

export function isValidCollaborationRecordCursorTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

export function assertValidCollaborationRecordCursor(query: {
  orderByCreatedAt?: boolean;
  afterCreatedAt?: number;
  orderByUpdatedAt?: boolean;
  afterUpdatedAt?: number;
  afterId?: string;
  updatedAfter?: number;
}): void {
  if (query.orderByCreatedAt && query.orderByUpdatedAt) {
    throw new Error("Collaboration record pagination cannot combine orderByCreatedAt=true and orderByUpdatedAt=true.");
  }
  if (query.afterCreatedAt != null && query.afterUpdatedAt != null) {
    throw new Error("Collaboration record pagination cannot combine afterCreatedAt and afterUpdatedAt cursors.");
  }
  if (query.updatedAfter != null && !isValidCollaborationRecordCursorTimestamp(query.updatedAfter)) {
    throw new Error("updatedAfter must be a valid integer timestamp.");
  }
  if (query.afterCreatedAt != null) {
    if (!isValidCollaborationRecordCursorTimestamp(query.afterCreatedAt) || !query.orderByCreatedAt || !query.afterId?.trim()) {
      throw new Error("A creation-order cursor requires orderByCreatedAt=true, a valid integer timestamp, and a record ID.");
    }
    return;
  }
  if (query.afterUpdatedAt != null) {
    if (!isValidCollaborationRecordCursorTimestamp(query.afterUpdatedAt) || !query.orderByUpdatedAt || !query.afterId?.trim()) {
      throw new Error("An update-order cursor requires orderByUpdatedAt=true, a valid integer timestamp, and a record ID.");
    }
    return;
  }
  if (query.afterId != null) {
    if (query.orderByUpdatedAt) {
      throw new Error("An update-order cursor requires orderByUpdatedAt=true, a valid integer timestamp, and a record ID.");
    }
    throw new Error("A creation-order cursor requires orderByCreatedAt=true, a valid integer timestamp, and a record ID.");
  }
}

export function parseCollaborationRecordCursorParams(
  searchParams: URLSearchParams,
): Pick<
  ScoutBrokerCollaborationRecordQuery,
  "orderByCreatedAt" | "afterCreatedAt" | "orderByUpdatedAt" | "afterUpdatedAt" | "afterId" | "updatedAfter"
> {
  const hasUpdatedAfter = searchParams.has("updatedAfter");
  const hasUpdatedSince = searchParams.has("updatedSince");
  if (hasUpdatedAfter && hasUpdatedSince) {
    throw new Error("Collaboration record query cannot combine updatedAfter and updatedSince.");
  }
  return {
    orderByCreatedAt: parseStrictBooleanQueryParam("orderByCreatedAt", searchParams.get("orderByCreatedAt")),
    afterCreatedAt: parseStrictIntegerCursorTimestamp(searchParams.get("afterCreatedAt")),
    orderByUpdatedAt: parseStrictBooleanQueryParam("orderByUpdatedAt", searchParams.get("orderByUpdatedAt")),
    afterUpdatedAt: parseStrictIntegerCursorTimestamp(searchParams.get("afterUpdatedAt")),
    afterId: searchParams.has("afterId") ? (searchParams.get("afterId") ?? "") : undefined,
    updatedAfter: hasUpdatedAfter
      ? parseStrictIntegerCursorTimestamp(searchParams.get("updatedAfter"))
      : hasUpdatedSince
        ? parseStrictIntegerCursorTimestamp(searchParams.get("updatedSince"))
        : undefined,
  };
}

export function isValidCollaborationEventCursorTimestamp(value: unknown): value is number {
  if (typeof value !== "number" || !Number.isFinite(value)) return false;
  if (Number.isInteger(value) && !Number.isSafeInteger(value)) return false;
  return true;
}

export function assertValidCollaborationEventCursor(query: {
  orderByCreatedAt?: boolean;
  afterCreatedAt?: number;
  afterId?: string;
  beforeCreatedAt?: number;
  beforeId?: string;
}): void {
  const hasAfter = query.afterCreatedAt != null || query.afterId != null;
  const hasBefore = query.beforeCreatedAt != null || query.beforeId != null;
  if (hasAfter && hasBefore) {
    throw new Error("Collaboration event pagination cannot combine after and before cursors.");
  }
  if (hasBefore && query.orderByCreatedAt) {
    throw new Error("A descending before cursor cannot be combined with orderByCreatedAt=true.");
  }
  if (hasAfter && (!isValidCollaborationEventCursorTimestamp(query.afterCreatedAt) || !query.orderByCreatedAt || !query.afterId?.trim())) {
    throw new Error("A creation-order cursor requires orderByCreatedAt=true, a valid timestamp, and an event ID.");
  }
  if (hasBefore && (!isValidCollaborationEventCursorTimestamp(query.beforeCreatedAt) || !query.beforeId?.trim())) {
    throw new Error("A descending before cursor requires a valid timestamp and an event ID.");
  }
}

export function parseCollaborationEventCursorParams(
  searchParams: URLSearchParams,
): Pick<ScoutBrokerCollaborationEventQuery, "orderByCreatedAt" | "afterCreatedAt" | "afterId" | "beforeCreatedAt" | "beforeId"> {
  return {
    orderByCreatedAt: parseStrictOrderByCreatedAt(searchParams.get("orderByCreatedAt")),
    afterCreatedAt: parseStrictCursorTimestamp(searchParams.get("afterCreatedAt")),
    afterId: searchParams.has("afterId") ? (searchParams.get("afterId") ?? "") : undefined,
    beforeCreatedAt: parseStrictCursorTimestamp(searchParams.get("beforeCreatedAt")),
    beforeId: searchParams.has("beforeId") ? (searchParams.get("beforeId") ?? "") : undefined,
  };
}

export type ScoutDispatchListQuery = {
  limit: number;
  /** Only dispatches before this time (ms); with `beforeId`, a strict (dispatchedAt, id) cursor. */
  before?: number;
  beforeId?: string;
};

/** `GET /v1/dispatches` parameters. Throws on anything malformed. */
export function parseScoutDispatchListParams(searchParams: URLSearchParams): ScoutDispatchListQuery {
  const rawLimit = searchParams.get("limit");
  const limit = rawLimit === null ? 100 : Number(rawLimit);
  if (rawLimit !== null && (!/^\d+$/u.test(rawLimit) || limit < 1 || limit > 500)) {
    throw new Error("limit must be an integer from 1 to 500.");
  }
  const before = parseStrictIntegerCursorTimestamp(searchParams.get("before"));
  if (before !== undefined && !Number.isSafeInteger(before)) {
    throw new Error("before must be an integer timestamp in milliseconds.");
  }
  const beforeId = searchParams.get("beforeId") ?? undefined;
  if (beforeId !== undefined && (!beforeId.trim() || before === undefined)) {
    throw new Error("beforeId requires a dispatch id and a before timestamp.");
  }
  return { limit, ...(before !== undefined ? { before } : {}), ...(beforeId !== undefined ? { beforeId } : {}) };
}

export type ScoutBrokerThreadEventQuery = {
  conversationId: string;
  afterSeq?: number;
  limit?: number;
};

export type ScoutBrokerInvocationLifecycleQuery = {
  invocationId: string;
};

export type ScoutBrokerCapabilitiesQuery = {
  force?: boolean;
};

export type ScoutBrokerCapabilityAvailabilityQuery = {
  capabilityId: string;
  methodName?: string;
  requireReady?: boolean;
  force?: boolean;
};

export type ScoutBrokerConversationsQuery = {
  kind?: string;
  includeReadCursors?: boolean;
};

export type ScoutBrokerConversationsResponse = {
  conversations: Record<string, ConversationDefinition>;
  readCursors?: Record<string, RuntimeRegistrySnapshot["readCursors"][string]>;
};

export type ActiveScoutBrokerService = {
  budget?: (query: BudgetQuery) => Promise<unknown>;
  /** Local assistant answerer leases; never included in snapshots. */
  assistantClaims?: import("./broker-assistant-claims.js").BrokerAssistantClaims;
  baseUrl: string;
  matchesBaseUrl?: (baseUrl: string) => boolean;
  readHealth: () => Promise<ScoutBrokerHealthPayload>;
  readHome?: () => Promise<unknown>;
  /** Observe-tier compact node state; absent on brokers that predate it. */
  readMeshNodeState?: (query?: import("./mesh-node-state.js").MeshNodeStateQuery) => Promise<unknown> | unknown;
  readNode: () => Promise<NodeDefinition>;
  readSnapshot: (query?: RuntimeRegistrySnapshotQuery) => Promise<RuntimeRegistrySnapshot>;
  /**
   * The serialized `/v1/mesh/snapshot` body (the `agents` scope, without roster
   * tags). The same bytes are returned for every read of one registry version.
   */
  readMeshSnapshotBody?: () => Buffer;
  readNotificationRouting?: () => Promise<RuntimeNotificationRoutingSnapshot>;
  /** One row per known agent; absent on brokers that predate it. */
  readAgentDirectory?: () => Promise<import("./agent-directory.js").AgentDirectorySummary>;
  withSnapshot?: <T>(query:RuntimeRegistrySnapshotQuery,consume:(snapshot:RuntimeRegistrySnapshot)=>Promise<T>,options?:{signal?:AbortSignal})=>Promise<T>;
  readConversations?: (query?: ScoutBrokerConversationsQuery) => Promise<ScoutBrokerConversationsResponse>;
  readConversationById?: (id: string) => Promise<ConversationDefinition | null>;
  readCapabilities?: (
    query?: ScoutBrokerCapabilitiesQuery,
  ) => Promise<ScoutCapabilityMatrixSnapshot>;
  readRuntimeCatalog?: (
    query?: ScoutBrokerCapabilitiesQuery,
  ) => Promise<BrokerRuntimeCatalogSnapshot>;
  readCapabilityAvailability?: (
    query: ScoutBrokerCapabilityAvailabilityQuery,
  ) => Promise<ScoutCapabilityAvailabilityDecision>;
  readMessages?: (
    query: ScoutBrokerMessageQuery,
  ) => Promise<MessageRecord[]>;
  readAgentBrokerFeed?: (
    query: ScoutBrokerAgentFeedQuery,
  ) => Promise<AgentBrokerFeed>;
  readInvocationLifecycle?: (
    query: ScoutBrokerInvocationLifecycleQuery,
  ) => Promise<InvocationLifecycleSummary | null>;
  readActivity?: (query: ScoutBrokerActivityQuery) => Promise<unknown>;
  readCollaborationRecords?: (
    query: ScoutBrokerCollaborationRecordQuery,
  ) => Promise<unknown>;
  readCollaborationEvents?: (
    query: ScoutBrokerCollaborationEventQuery,
  ) => Promise<unknown>;
  readThreadEvents?: (
    query: ScoutBrokerThreadEventQuery,
  ) => Promise<ThreadEventEnvelope[]>;
  readThreadSnapshot?: (conversationId: string) => Promise<ThreadSnapshot>;
  openThreadWatch?: (
    request: ThreadWatchOpenRequest,
  ) => Promise<ThreadWatchOpenResponse>;
  renewThreadWatch?: (
    request: ThreadWatchRenewRequest,
  ) => Promise<ThreadWatchRenewResponse>;
  closeThreadWatch?: (
    request: ThreadWatchCloseRequest,
  ) => Promise<{ ok: boolean; watchId: string }>;
  executeCommand: (command: ControlCommand) => Promise<unknown>;
  postConversationMessage?: (message: MessageRecord) => Promise<unknown>;
  upsertMessageReaction?: (input: {
    channelId: string;
    messageId: string;
    actorId: string;
    emoji: string;
    createdAt: number;
  }) => Promise<{ replayed: boolean }>;
  removeMessageReaction?: (input: {
    channelId: string;
    messageId: string;
    actorId: string;
    emoji: string;
  }) => Promise<{ replayed: boolean }>;
  listMessageReactions?: (channelId: string) => Promise<MessageReactionRecord[]>;
  deliver?: (
    request: ScoutDeliverRequest,
    options?: { signal?: AbortSignal; executionPayload?: ScoutDeliverRequest },
  ) => Promise<ScoutDeliverResponse>;
  invokeAgent?: (
    request: InvocationRequest & BrokerRouteTargetInput,
  ) => Promise<unknown>;
};

export type ActiveScoutBrokerServiceResult<T> =
  | { handled: false }
  | { handled: true; value: T };

export type ScoutBrokerJsonRequestOptions<T> = {
  // Both transports (fetch and the unix-socket http client) pass the verb
  // straight through, so this list is a contract choice, not a limitation.
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  body?: unknown;
  headers?: Record<string, string>;
  socketPath?: string | null;
  signal?: AbortSignal;
  redirect?: RequestRedirect;
  env?: NodeJS.ProcessEnv;
  acceptErrorJson?: (value: unknown) => value is T;
};

type ScoutBrokerWireResponse = {
  ok: boolean;
  status: number;
  text: string;
};

type ScoutBrokerWireResult = {
  response: ScoutBrokerWireResponse;
  trace: ScoutBrokerJsonRequestTrace;
};

const activeScoutBrokerServices: ActiveScoutBrokerService[] = [];
const DEFAULT_BROKER_JSON_REQUEST_TIMEOUT_MS = 30_000;

function handled<T>(value: T): ActiveScoutBrokerServiceResult<T> {
  return { handled: true, value };
}

function unhandled<T>(): ActiveScoutBrokerServiceResult<T> {
  return { handled: false };
}

function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (!trimmed) {
    return trimmed;
  }
  try {
    return new URL(trimmed).toString();
  } catch {
    return trimmed;
  }
}

function requestHeaders(options: ScoutBrokerJsonRequestOptions<any>): Record<string, string> {
  const headers: Record<string, string> = {
    accept: "application/json",
    ...(options.headers ?? {}),
  };
  if (options.body !== undefined && !("content-type" in lowercaseKeys(headers))) {
    headers["content-type"] = "application/json";
  }
  return headers;
}

function lowercaseKeys(value: Record<string, string>): Record<string, string> {
  const result: Record<string, string> = {};
  for (const key of Object.keys(value)) {
    result[key.toLowerCase()] = value[key] ?? "";
  }
  return result;
}

function requestBody(options: ScoutBrokerJsonRequestOptions<any>): string | undefined {
  return options.body === undefined ? undefined : JSON.stringify(options.body);
}

const brokerAttributionAudiences = new Map<string, string>();
let adoptedBrokerAttributionKey: string | undefined;
let adoptedBrokerAttributionBaseUrl: string | undefined;
let adoptedBrokerAttributionRoutes: ReadonlySet<string> | undefined;
let adoptedBrokerAttributionUnsignedKeyParts: readonly string[] | undefined;
/** The broker refuses a proof-bearing body over 1 MiB; a fenced key leaves larger bodies unsigned. */
const MAX_SIGNED_BODY_BYTES = 1024 * 1024;

/**
 * For the operator's own long-lived surfaces (scout-web, pairing): read the
 * key the runtime handed off (or an explicit OPENSCOUT_ATTRIBUTION_KEY_FILE)
 * into memory and drop both variables, so agents and tools this process spawns
 * cannot sign as the operator. Call once at startup, before spawning anything.
 * `onlyFor` limits signing to requests to that one broker base URL; requests
 * to any other URL go out as they would without an adopted key.
 * `onlyRoutes` limits signing to the listed `"METHOD /path"` routes (exact
 * path, query ignored); any other route, and any body over 1 MiB, goes out
 * unsigned. `unsignedBodyKeys` also leaves unsigned any body with an object
 * key, at any depth, whose name contains one of these parts (case-insensitive),
 * and any body that is not JSON. Without these options the adopted key signs
 * every request.
 * Returns whether a key was adopted.
 */
export function adoptBrokerAttributionKey(
  env: Record<string, string | undefined> = process.env,
  options: { onlyFor?: string; onlyRoutes?: readonly string[]; unsignedBodyKeys?: readonly string[] } = {},
): boolean {
  const keyFile = env[OPERATOR_ATTRIBUTION_HANDOFF_ENV]?.trim() || env.OPENSCOUT_ATTRIBUTION_KEY_FILE?.trim();
  delete env[OPERATOR_ATTRIBUTION_HANDOFF_ENV];
  delete env.OPENSCOUT_ATTRIBUTION_KEY_FILE;
  if (!keyFile) return false;
  adoptedBrokerAttributionKey = readLocalAdminKey(keyFile);
  adoptedBrokerAttributionBaseUrl = adoptedBrokerAttributionKey ? options.onlyFor : undefined;
  adoptedBrokerAttributionRoutes = adoptedBrokerAttributionKey && options.onlyRoutes ? new Set(options.onlyRoutes) : undefined;
  adoptedBrokerAttributionUnsignedKeyParts = adoptedBrokerAttributionKey && options.unsignedBodyKeys
    ? options.unsignedBodyKeys.map(part => part.toLowerCase()) : undefined;
  return Boolean(adoptedBrokerAttributionKey);
}

/** Drop a key adopted earlier in this process. */
export function forgetAdoptedBrokerAttributionKey(): void {
  adoptedBrokerAttributionKey = undefined;
  adoptedBrokerAttributionBaseUrl = undefined;
  adoptedBrokerAttributionRoutes = undefined;
  adoptedBrokerAttributionUnsignedKeyParts = undefined;
  recordedDeliverRequesters.clear();
}

function hasKeyContaining(value: unknown, parts: readonly string[]): boolean {
  if (Array.isArray(value)) return value.some(item => hasKeyContaining(item, parts));
  if (!value || typeof value !== "object") return false;
  return Object.entries(value).some(([key, item]) => {
    const name = key.toLowerCase();
    return parts.some(part => name.includes(part)) || hasKeyContaining(item, parts);
  });
}

function bodyHasUnsignedKey(body: string, parts: readonly string[]): boolean {
  try {
    return hasKeyContaining(JSON.parse(body), parts);
  } catch {
    return true;
  }
}

function adoptedKeySigns(baseUrl: string, method: string, path: string, body: string | undefined): boolean {
  if (adoptedBrokerAttributionBaseUrl !== undefined && adoptedBrokerAttributionBaseUrl !== baseUrl) return false;
  if (!adoptedBrokerAttributionRoutes) return true;
  if (body !== undefined && Buffer.byteLength(body) > MAX_SIGNED_BODY_BYTES) return false;
  if (body !== undefined && adoptedBrokerAttributionUnsignedKeyParts?.length
    && bodyHasUnsignedKey(body, adoptedBrokerAttributionUnsignedKeyParts)) return false;
  return adoptedBrokerAttributionRoutes.has(`${method.toUpperCase()} ${path.split("?")[0]}`);
}

// Only the sender slot read by this operation is a claim. Identically named
// fields on other operations can be subjects, recipients or forwarded data.
function senderClaimField(path: string, body: Record<string, unknown>): string | undefined {
  switch (path) {
    case "/v1/messages/reply": return "ref" in body || "to" in body ? "senderId" : "actorId";
    case "/v1/messages":
    case "/v1/messages/with-attachments":
    case "/v1/operator/notify-with-attachment":
    case "/v1/attachments/read":
    case "/v1/message-reactions":
    case "/v1/message-reactions/remove":
    case "/v1/tasks/notify":
    case "/v1/collaboration/events":
    case "/v1/work/claim":
    case "/v1/work/plan":
    case "/v1/work/checkpoint":
    case "/v1/work/update":
    case "/v1/work/handoff":
    case "/v1/work/move":
    case "/v1/work/review":
    case "/v1/rooms/messages": return "actorId";
    case "/v1/rooms/convene": return "createdByActorId";
    case "/v1/work/start": return "requesterId";
    case "/v1/roles/assignments": return "assignedById";
    case "/v1/collaboration/records": return "createdById";
    case "/v1/manual-review/dispatches":
    case "/v1/manual-review/occurrences": return "requestedById";
    case "/v1/flights":
    case "/v1/invocations":
    case "/v1/asks/fallback-runs":
    case "/v1/deliver":
    case "/v1/execute":
    case "/v1/skills/run": return "requesterId";
  }
  if (/^\/v1\/roles\/assignments\/[^/]+\/revoke$/.test(path)) return "revokedById";
  if (/^\/v1\/collaboration\/records\/[^/]+\/invoke$/.test(path)) return "requesterId";
  if (/^\/v1\/(?:roles\/slots\/[^/]+|missions\/[^/]+\/log|conversations\/[^/]+\/(?:questions\/[^/]+\/respond|corrections|pins))$/.test(path)) return "actorId";
  if (body.operation === "preferences" && /^\/v1\/conversations\/[^/]+\/read-cursors$/.test(path)) return "actorId";
}

export type UnsignedOperatorClaimPolicy = {
  /** Whether this claimed id names the operator. */
  isOperatorClaim: (actorId: string) => boolean;
  /** The named sender to claim instead on a request no key signs. */
  replacement: () => string;
};

let unsignedOperatorClaimPolicy: UnsignedOperatorClaimPolicy | undefined;
const MAX_RECORDED_DELIVER_REQUESTERS = 256;
const recordedDeliverRequesters = new Map<string, string>();

function deliverRequesterCacheKey(baseUrl: string, claimedActorId: string, requestId: string): string {
  return `${baseUrl}\0${claimedActorId}\0${requestId}`;
}

function extractDeliverRequestId(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const raw = (body as Record<string, unknown>).requestId;
  return typeof raw === "string" && raw.trim() ? raw.trim() : undefined;
}

function extractDeliverWireRequesterId(body: unknown): string | undefined {
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const record = body as Record<string, unknown>;
  const caller = record.caller;
  if (caller && typeof caller === "object" && !Array.isArray(caller)) {
    const actorId = (caller as Record<string, unknown>).actorId;
    if (typeof actorId === "string" && actorId.trim()) return actorId.trim();
  }
  const requesterId = record.requesterId;
  return typeof requesterId === "string" && requesterId.trim() ? requesterId.trim() : undefined;
}

function recordDeliverRequester(
  baseUrl: string,
  method: string,
  path: string,
  claimedActorId: string | undefined,
  body: unknown,
): void {
  if (method.toUpperCase() !== "POST" || path.split("?")[0] !== "/v1/deliver") return;
  const requestId = extractDeliverRequestId(body);
  const wireRequesterId = extractDeliverWireRequesterId(body);
  const originalActorId = claimedActorId?.trim() || wireRequesterId;
  if (!requestId || !wireRequesterId || !originalActorId) return;
  const key = deliverRequesterCacheKey(baseUrl, originalActorId, requestId);
  recordedDeliverRequesters.delete(key);
  recordedDeliverRequesters.set(key, wireRequesterId);
  while (recordedDeliverRequesters.size > MAX_RECORDED_DELIVER_REQUESTERS) {
    const oldest = recordedDeliverRequesters.keys().next().value;
    if (oldest === undefined) break;
    recordedDeliverRequesters.delete(oldest);
  }
}

/**
 * A client claims the operator only on a request a key signs. With a policy
 * set, an unsigned request that claims the operator in a sender field claims
 * the policy's named sender instead. Pass undefined to clear it.
 */
export function setUnsignedOperatorClaimPolicy(policy: UnsignedOperatorClaimPolicy | undefined): void {
  unsignedOperatorClaimPolicy = policy;
  recordedDeliverRequesters.clear();
}

let brokerRequestEnvResolver: (() => NodeJS.ProcessEnv) | null = null;

/**
 * Install a per-call environment resolver (e.g. AsyncLocalStorage in the shared
 * MCP server) so runtime broker writes resolve attribution keys and socket
 * policy from the active session even when a caller omits `options.env`.
 */
export function setBrokerRequestEnvResolver(resolver: (() => NodeJS.ProcessEnv) | null): void {
  brokerRequestEnvResolver = resolver;
}

function resolveBrokerRequestEnv(explicit?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return explicit ?? brokerRequestEnvResolver?.() ?? process.env;
}

/**
 * Resolve the effective requester actor ID that `POST /v1/deliver` sends on the
 * wire under the active operator signing key and unsigned-claim policy.
 *
 * When a `POST /v1/deliver` with `body.requestId` has already been prepared by
 * `withBrokerAttribution` for `baseUrl`, returns the exact wire actor ID sent
 * on that request (capturing size limits, unsigned body keys, and signing state).
 */
export function resolveEffectiveDeliverRequesterId(
  baseUrl: string,
  claimedActorId: string,
  body?: unknown,
  options?: { readonly forceUnsigned?: boolean },
): string {
  const trimmed = claimedActorId.trim();
  if (!options?.forceUnsigned && trimmed) {
    const requestId = extractDeliverRequestId(body);
    if (requestId) {
      const recorded = recordedDeliverRequesters.get(deliverRequesterCacheKey(baseUrl, trimmed, requestId));
      if (recorded) return recorded;
    }
  }
  if (!unsignedOperatorClaimPolicy || !trimmed || !unsignedOperatorClaimPolicy.isOperatorClaim(trimmed)) {
    return trimmed;
  }
  if (options?.forceUnsigned) {
    return unsignedOperatorClaimPolicy.replacement();
  }
  const serializedBody = body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body);
  const adopted = adoptedBrokerAttributionKey
    && adoptedKeySigns(baseUrl, "POST", "/v1/deliver", serializedBody)
    ? adoptedBrokerAttributionKey
    : undefined;
  const keyFile = adoptedBrokerAttributionKey ? undefined : resolveBrokerRequestEnv().OPENSCOUT_ATTRIBUTION_KEY_FILE;
  const signed = Boolean(adopted ?? (keyFile ? readLocalAdminKey(keyFile) : undefined));
  return signed ? "operator" : unsignedOperatorClaimPolicy.replacement();
}

/** Rewrite operator claims in sender fields: to the named sender when unsigned, to `operator` when signed. */
function withOperatorClaimFor(path: string, body: unknown, policy: UnsignedOperatorClaimPolicy, signed: boolean): unknown {
  if (!body || typeof body !== "object" || Array.isArray(body)) return body;
  let replacement: string | undefined;
  const named = () => (replacement ??= signed ? "operator" : policy.replacement());
  const record = body as Record<string, unknown>;
  let next: Record<string, unknown> | undefined;
  const field = senderClaimField(path, record);
  if (field) {
    const value = record[field];
    if (typeof value === "string" && policy.isOperatorClaim(value.trim()) && value !== named()) (next ??= { ...record })[field] = named();
  }
  const caller = (path === "/v1/deliver" || path === "/v1/skills/run" || path === "/v1/shows" || path === "/v1/posts") && record.caller;
  if (caller && typeof caller === "object" && !Array.isArray(caller)) {
    const actorId = (caller as Record<string, unknown>).actorId;
    if (typeof actorId === "string" && policy.isOperatorClaim(actorId.trim()) && actorId !== named()) {
      (next ??= { ...record }).caller = { ...(caller as Record<string, unknown>), actorId: named() };
    }
  }
  return next ?? body;
}

async function withBrokerAttribution<T>(baseUrl: string, path: string, options: ScoutBrokerJsonRequestOptions<T>): Promise<ScoutBrokerJsonRequestOptions<T>> {
  const method = options.method ?? (options.body === undefined ? "GET" : "POST");
  const originalActorId = extractDeliverWireRequesterId(options.body);
  if (options.headers?.["x-openscout-local-admin"]) {
    recordDeliverRequester(baseUrl, method, path, originalActorId, options.body);
    return options;
  }
  const adopted = adoptedBrokerAttributionKey && adoptedKeySigns(baseUrl, method, path, requestBody(options))
    ? adoptedBrokerAttributionKey : undefined;
  const attributionEnv = resolveBrokerRequestEnv(options.env);
  const keyFile = adoptedBrokerAttributionKey ? undefined : attributionEnv.OPENSCOUT_ATTRIBUTION_KEY_FILE;
  const key = adopted ?? (keyFile ? readLocalAdminKey(keyFile) : undefined);
  if (method.toUpperCase() === "POST" && unsignedOperatorClaimPolicy && options.body !== undefined) {
    const rewritten = withOperatorClaimFor(path.split("?")[0]!, options.body, unsignedOperatorClaimPolicy, Boolean(key));
    if (rewritten !== options.body) options = { ...options, body: rewritten as typeof options.body };
  }
  if (!key) {
    recordDeliverRequester(baseUrl, method, path, originalActorId, options.body);
    return options;
  }
  const body = requestBody(options);
  let destinationKeyId = brokerAttributionAudiences.get(baseUrl);
  if (!destinationKeyId) {
    const { response } = await requestBrokerWire(baseUrl, "/v1/node", {
      method: "GET",
      signal: options.signal,
      socketPath: options.socketPath,
      redirect: "error",
    });
    const node = JSON.parse(response.text) as { card?: { keyId?: unknown } };
    if (!response.ok || typeof node.card?.keyId !== "string") throw new Error("Operator attribution is unavailable: broker identity could not be verified");
    destinationKeyId = node.card.keyId;
    brokerAttributionAudiences.set(baseUrl, destinationKeyId);
  }
  recordDeliverRequester(baseUrl, method, path, originalActorId, options.body);
  return { ...options, headers: { ...options.headers, ...signLocalAdminRequest(key, { method, path, body, destinationKeyId }) } };
}

export function formatScoutBrokerUnreachableMessage(
  baseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  let sanitizedUrl = baseUrl;
  let isLoopback = false;
  try {
    const parsed = new URL(baseUrl);
    sanitizedUrl = parsed.origin;
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    isLoopback = host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    sanitizedUrl = "configured broker URL";
  }
  if (!isLoopback) {
    return `Broker is not reachable at ${sanitizedUrl}.`;
  }
  const activeInstance = resolveOpenScoutInstanceName(env);
  let siblingHint = "";
  try {
    const ledger = readOpenScoutInstanceLedger(env);
    const otherEntries = Object.entries(ledger.instances)
      .filter(([name]) => name !== activeInstance)
      .sort(([a], [b]) => a.localeCompare(b));
    if (otherEntries.length > 0) {
      const listed = otherEntries
        .slice(0, 4)
        .map(([name, entry]) => `${name} (port ${entry.portBase})`)
        .join(", ");
      const first = otherEntries[0]![0];
      siblingHint = ` Other configured instances: ${listed} — retry with --instance ${first} or OPENSCOUT_INSTANCE=${first}.`;
    }
  } catch {
    // Ignore unreadable instance ledgers.
  }
  return `Broker is not reachable at ${sanitizedUrl} (instance: ${activeInstance}).${siblingHint} Check scout doctor. For a foreground runtime, run openscout-runtime broker.`;
}

function extractErrorCodes(error: unknown): string[] {
  const codes: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === "object"; depth += 1) {
    if ("code" in current && typeof (current as { code?: unknown }).code === "string") {
      codes.push((current as { code: string }).code);
    }
    current = "cause" in current ? (current as { cause?: unknown }).cause : undefined;
  }
  return codes;
}

export function isBrokerConnectionRefusedError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const codes = extractErrorCodes(error);
  if (codes.length > 0) {
    return codes.some((code) => code === "ECONNREFUSED" || code === "ConnectionRefused");
  }
  const message = error instanceof Error ? error.message : String(error);
  return /\bECONNREFUSED\b|Unable to connect|ConnectionRefused/i.test(message);
}

async function requestBrokerOverHttp<T>(
  baseUrl: string,
  path: string,
  options: ScoutBrokerJsonRequestOptions<T>,
): Promise<ScoutBrokerWireResponse> {
  const normalizedBase = normalizeBaseUrl(baseUrl);
  let response: Response;
  try {
    response = await fetch(new URL(path, normalizedBase), {
      method: options.method ?? (options.body === undefined ? "GET" : "POST"),
      headers: requestHeaders(options),
      body: requestBody(options),
      signal: options.signal,
      redirect: "error",
    });
  } catch (error) {
    if (isBrokerConnectionRefusedError(error)) {
      const enriched = new Error(`${formatScoutBrokerUnreachableMessage(normalizedBase)} (ECONNREFUSED)`, { cause: error }) as Error & { code?: string };
      enriched.code = "ECONNREFUSED";
      throw enriched;
    }
    throw error;
  }
  return {
    ok: response.ok,
    status: response.status,
    text: await response.text(),
  };
}

function requestBrokerOverUnixSocket<T>(
  socketPath: string,
  baseUrl: string,
  path: string,
  options: ScoutBrokerJsonRequestOptions<T>,
): Promise<ScoutBrokerWireResponse> {
  return new Promise((resolve, reject) => {
    if (!existsSync(socketPath)) {
      reject(Object.assign(new Error(`Scout broker socket does not exist: ${socketPath}`), { code: "ENOENT" }));
      return;
    }

    const normalizedBaseUrl = normalizeBaseUrl(baseUrl);
    const url = new URL(path, normalizedBaseUrl);
    const body = requestBody(options);
    const headers = requestHeaders(options);
    if (body !== undefined) {
      headers["content-length"] = Buffer.byteLength(body).toString();
    }

    let settled = false;
    const cleanupAbortListener = () => {
      options.signal?.removeEventListener("abort", handleAbort);
    };
    const rejectOnce = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanupAbortListener();
      reject(error);
    };

    const request = httpRequest(
      {
        socketPath,
        path: `${url.pathname}${url.search}`,
        method: options.method ?? (body === undefined ? "GET" : "POST"),
        headers,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk) => {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        response.on("aborted", () => {
          rejectOnce(new Error("Scout broker response aborted"));
        });
        response.on("error", rejectOnce);
        response.on("end", () => {
          if (settled) return;
          settled = true;
          cleanupAbortListener();
          resolve({
            ok: Boolean(response.statusCode && response.statusCode >= 200 && response.statusCode < 300),
            status: response.statusCode ?? 0,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );

    const handleAbort = () => {
      const error = options.signal?.reason instanceof Error
        ? options.signal.reason
        : new Error("Scout broker request aborted");
      rejectOnce(error);
      request.destroy(error);
    };

    request.on("error", rejectOnce);
    if (options.signal) {
      if (options.signal.aborted) {
        handleAbort();
        return;
      }
      options.signal.addEventListener("abort", handleAbort, { once: true });
    }
    if (body !== undefined) {
      request.write(body);
    }
    request.end();
  });
}

function defaultBrokerRequestSignal(options: ScoutBrokerJsonRequestOptions<unknown>): AbortSignal {
  return options.signal ?? AbortSignal.timeout(DEFAULT_BROKER_JSON_REQUEST_TIMEOUT_MS);
}

// Select before I/O. A socket failure is final, including for reads and streams.
// Never reinterpret a peer URL as a local request, even with an inherited socket.
export function brokerWireSocket(
  baseUrl: string,
  path: string,
  supplied?: string | null,
  env?: NodeJS.ProcessEnv,
): string | null {
  const effectiveEnv = resolveBrokerRequestEnv(env);
  const origin = new URL(baseUrl);
  if (new URL(path, origin).origin !== origin.origin) throw new Error("Cross-origin broker path refused");
  const socket = supplied?.trim();
  if (socket) {
    if (!isLocalBrokerOrigin(origin)) throw new Error("A remote broker cannot use a local Scout socket");
    return socket;
  }
  if (effectiveEnv.OPENSCOUT_BROKER_SOCKET_ONLY === "1") {
    throw new Error("Scout broker socket-only request has no socket path");
  }
  if (isLocalBrokerOrigin(origin) && Number(origin.port || 80) === resolveBrokerPort()) {
    const local = resolveLocalBrokerSocketPathForBaseUrl(baseUrl);
    if (!local) throw new Error("Could not resolve the local Scout broker socket");
    return local;
  }
  if (isLocalBrokerOrigin(origin) && (effectiveEnv.OPENSCOUT_MANAGED_AGENT === "1"
      || effectiveEnv.OPENSCOUT_CLIENT_INSTANCE || effectiveEnv.OPENSCOUT_REPLY_CONTEXT_FILE)) {
    throw new Error("Local Scout agent endpoint does not match the configured broker socket");
  }
  requireBrokerNetworkTransport(origin);
  return null;
}

async function requestBrokerWire<T>(
  baseUrl: string,
  path: string,
  options: ScoutBrokerJsonRequestOptions<T>,
): Promise<ScoutBrokerWireResult> {
  const requestOptions = {
    ...options,
    signal: defaultBrokerRequestSignal(options),
  };
  const socketPath = brokerWireSocket(baseUrl, path, options.socketPath, options.env);
  if (socketPath) {
    return {
      response: await requestBrokerOverUnixSocket(socketPath, baseUrl, path, requestOptions),
      trace: { transport: "unix_socket", socketPath },
    };
  }
  return {
    response: await requestBrokerOverHttp(baseUrl, path, requestOptions),
    trace: { transport: "http" },
  };
}

/** A completed HTTP response is evidence of reachability, even on failure. */
export class ScoutBrokerHttpError extends Error {
  constructor(
    public readonly status: number,
    path: string,
    /** Raw response text, including non-JSON and empty bodies. */
    public readonly body: string,
    /** Machine-readable top-level JSON `error` token, or absent.
     * Supplied by the request helper when present. */
    public readonly code?: string,
  ) {
    super(`${path} returned ${status}: ${body}`);
    this.name = "ScoutBrokerHttpError";
  }
}

export async function requestScoutBrokerJsonWithTrace<T>(
  baseUrl: string,
  path: string,
  options: ScoutBrokerJsonRequestOptions<T> = {},
): Promise<ScoutBrokerJsonWithTrace<T>> {
  const { response, trace } = await requestBrokerWire(baseUrl, path, await withBrokerAttribution(baseUrl, path, options));
  let parsed: unknown;
  let parsedJson = false;
  if (response.text.length > 0) {
    try {
      parsed = JSON.parse(response.text);
      parsedJson = true;
    } catch {
      parsedJson = false;
    }
  }

  if (!response.ok) {
    if (parsedJson && options.acceptErrorJson?.(parsed)) {
      return { value: parsed, trace };
    }
    // The census includes t3_* codes. The final assertion pins end-of-input,
    // even if a future edit adds the multiline flag.
    const code = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      && Object.hasOwn(parsed, "error") && "error" in parsed && typeof parsed.error === "string"
      && /^[a-z_][a-z0-9_]{0,127}(?![\s\S])/.test(parsed.error)
      ? parsed.error : undefined;
    throw new ScoutBrokerHttpError(response.status, path, response.text, code);
  }

  if (parsedJson) {
    return { value: parsed as T, trace };
  }
  return { value: undefined as T, trace };
}

export async function requestScoutBrokerJson<T>(
  baseUrl: string,
  path: string,
  options: ScoutBrokerJsonRequestOptions<T> = {},
): Promise<T> {
  const { value } = await requestScoutBrokerJsonWithTrace(baseUrl, path, options);
  return value;
}

export type ScoutBrokerEventStreamOptions = {
  headers?: Record<string, string>;
  signal?: AbortSignal;
  socketPath?: string | null;
  redirect?: RequestRedirect;
  env?: NodeJS.ProcessEnv;
};

export type ScoutBrokerEventStreamResponse = {
  ok: boolean;
  status: number;
  contentType: string;
  body: ReadableStream<Uint8Array> | null;
  close: () => void;
  trace: ScoutBrokerJsonRequestTrace;
};

function openBrokerEventStreamOverUnixSocket(
  socketPath: string,
  baseUrl: string,
  path: string,
  headers: Record<string, string>,
  signal?: AbortSignal,
): Promise<ScoutBrokerEventStreamResponse> {
  return new Promise((resolve, reject) => {
    if (!existsSync(socketPath)) {
      reject(Object.assign(new Error(`Scout broker socket does not exist: ${socketPath}`), { code: "ENOENT" }));
      return;
    }

    const normalizedBaseUrl = normalizeBaseUrl(baseUrl);
    const url = new URL(path, normalizedBaseUrl);
    let settled = false;
    let closed = false;
    let incoming: import("node:http").IncomingMessage | null = null;

    const cleanupAbort = () => {
      signal?.removeEventListener("abort", handleAbort);
    };
    const closeStream = () => {
      if (closed) return;
      closed = true;
      cleanupAbort();
      incoming?.destroy();
      request.destroy();
    };
    const rejectOnce = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      reject(error);
    };

    const request = httpRequest(
      {
        socketPath,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        headers,
      },
      (response) => {
        if (settled) {
          response.destroy();
          return;
        }
        settled = true;
        incoming = response;
        const status = response.statusCode ?? 0;
        const ok = status >= 200 && status < 300;
        const rawContentType = response.headers["content-type"];
        const contentType = Array.isArray(rawContentType)
          ? rawContentType.join(", ")
          : (rawContentType ?? "");

        response.pause();
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            let ended = false;
            const finish = () => {
              if (ended) return;
              ended = true;
              cleanupAbort();
              try {
                controller.close();
              } catch {
                // Controller already closed or errored.
              }
            };
            const fail = (error: unknown) => {
              if (ended) return;
              ended = true;
              cleanupAbort();
              try {
                controller.error(error);
              } catch {
                // Controller already closed or errored.
              }
            };
            response.on("data", (chunk) => {
              if (ended) return;
              try {
                const bytes = chunk instanceof Uint8Array
                  ? chunk
                  : new Uint8Array(Buffer.from(chunk));
                controller.enqueue(bytes);
                if ((controller.desiredSize ?? 0) <= 0) {
                  response.pause();
                }
              } catch {
                closeStream();
              }
            });
            response.on("end", finish);
            response.on("close", finish);
            response.on("error", fail);
          },
          pull() {
            if (!closed && !response.destroyed && !response.readableEnded) {
              response.resume();
            }
          },
          cancel() {
            closeStream();
          },
        }, new ByteLengthQueuingStrategy({ highWaterMark: 64 * 1024 }));

        resolve({
          ok,
          status,
          contentType,
          body,
          close: closeStream,
          trace: {
            transport: "unix_socket",
            socketPath,
          },
        });
      },
    );

    const handleAbort = () => {
      const error = signal?.reason instanceof Error
        ? signal.reason
        : Object.assign(new Error("Scout broker stream aborted"), { name: "AbortError" });
      if (!settled) {
        rejectOnce(error);
        request.destroy(error);
        return;
      }
      closed = true;
      cleanupAbort();
      incoming?.destroy(error);
      request.destroy(error);
    };

    request.on("error", rejectOnce);
    if (signal) {
      if (signal.aborted) {
        handleAbort();
        return;
      }
      signal.addEventListener("abort", handleAbort, { once: true });
    }
    request.end();
  });
}

async function openBrokerEventStreamOverHttp(
  baseUrl: string,
  path: string,
  headers: Record<string, string>,
  options: ScoutBrokerEventStreamOptions,
  trace: ScoutBrokerJsonRequestTrace,
): Promise<ScoutBrokerEventStreamResponse> {
  const normalizedBase = normalizeBaseUrl(baseUrl);
  const transportController = new AbortController();
  const forwardAbort = () => {
    if (!transportController.signal.aborted) {
      transportController.abort(options.signal?.reason);
    }
  };
  const cleanupSignal = () => {
    options.signal?.removeEventListener("abort", forwardAbort);
  };
  if (options.signal) {
    if (options.signal.aborted) {
      transportController.abort(options.signal.reason);
    } else {
      options.signal.addEventListener("abort", forwardAbort, { once: true });
    }
  }
  let response: Response;
  try {
    response = await fetch(new URL(path, normalizedBase), {
      method: "GET",
      headers,
      signal: transportController.signal,
      redirect: "error",
    });
  } catch (error) {
    cleanupSignal();
    if (isBrokerConnectionRefusedError(error)) {
      const enriched = new Error(`${formatScoutBrokerUnreachableMessage(normalizedBase)} (ECONNREFUSED)`, { cause: error }) as Error & { code?: string };
      enriched.code = "ECONNREFUSED";
      throw enriched;
    }
    throw error;
  }
  return {
    ok: response.ok,
    status: response.status,
    contentType: response.headers.get("content-type") ?? "",
    body: response.body,
    close: () => {
      cleanupSignal();
      if (!transportController.signal.aborted) {
        transportController.abort();
      }
      void response.body?.cancel().catch(() => {});
    },
    trace,
  };
}

export async function openScoutBrokerEventStream(
  baseUrl: string,
  path: string,
  options: ScoutBrokerEventStreamOptions = {},
): Promise<ScoutBrokerEventStreamResponse> {
  const signedOptions = await withBrokerAttribution(baseUrl, path, {
    method: "GET",
    headers: {
      accept: "text/event-stream",
      ...options.headers,
    },
    signal: options.signal,
    socketPath: options.socketPath,
    redirect: options.redirect,
    env: options.env,
  });
  const headers: Record<string, string> = {
    accept: "text/event-stream",
    ...signedOptions.headers,
  };

  const socketPath = brokerWireSocket(baseUrl, path, options.socketPath, options.env);
  if (socketPath) {
    return openBrokerEventStreamOverUnixSocket(socketPath, baseUrl, path, headers, options.signal);
  }
  return openBrokerEventStreamOverHttp(baseUrl, path, headers, options, { transport: "http" });
}

function parsePositiveInt(
  value: string | null | undefined,
  fallback?: number,
): number | undefined {
  if (typeof value !== "string" || value.trim().length === 0) {
    return fallback;
  }
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return fallback;
  }
  return parsed;
}

function parseLimit(value: string | null | undefined): number {
  const parsed = parsePositiveInt(value, 100) ?? 100;
  return Math.min(parsed, 500);
}

function parseBoolean(value: string | null | undefined): boolean | undefined {
  if (value === "1" || value === "true") {
    return true;
  }
  if (value === "0" || value === "false") {
    return false;
  }
  return undefined;
}

function trimOrUndefined(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function getActiveServiceForBaseUrl(
  baseUrl: string,
): ActiveScoutBrokerService | null {
  const normalizedBaseUrl = normalizeBaseUrl(baseUrl);
  for (let index = activeScoutBrokerServices.length - 1; index >= 0; index -= 1) {
    const service = activeScoutBrokerServices[index];
    if (!service) {
      continue;
    }
    if (typeof service.matchesBaseUrl === "function") {
      if (service.matchesBaseUrl(normalizedBaseUrl)) {
        return service;
      }
      continue;
    }
    if (normalizeBaseUrl(service.baseUrl) === normalizedBaseUrl) {
      return service;
    }
  }
  return null;
}

export function registerActiveScoutBrokerService(
  service: ActiveScoutBrokerService | null,
): void {
  if (!service) {
    activeScoutBrokerServices.length = 0;
    return;
  }

  const normalizedBaseUrl = normalizeBaseUrl(service.baseUrl);
  const existingIndex = activeScoutBrokerServices.findIndex((candidate) =>
    candidate === service
      || normalizeBaseUrl(candidate.baseUrl) === normalizedBaseUrl
  );
  if (existingIndex >= 0) {
    activeScoutBrokerServices[existingIndex] = service;
    return;
  }

  activeScoutBrokerServices.push(service);
}

export function unregisterActiveScoutBrokerService(
  serviceOrBaseUrl?: ActiveScoutBrokerService | string | null,
): void {
  if (!serviceOrBaseUrl) {
    activeScoutBrokerServices.length = 0;
    return;
  }

  const normalizedBaseUrl = normalizeBaseUrl(
    typeof serviceOrBaseUrl === "string"
      ? serviceOrBaseUrl
      : serviceOrBaseUrl.baseUrl,
  );

  for (let index = activeScoutBrokerServices.length - 1; index >= 0; index -= 1) {
    const service = activeScoutBrokerServices[index];
    if (
      service === serviceOrBaseUrl
      || normalizeBaseUrl(service.baseUrl) === normalizedBaseUrl
    ) {
      activeScoutBrokerServices.splice(index, 1);
    }
  }
}

export function getActiveScoutBrokerService(
  baseUrl?: string,
): ActiveScoutBrokerService | null {
  if (!baseUrl) {
    return activeScoutBrokerServices[activeScoutBrokerServices.length - 1] ?? null;
  }
  return getActiveServiceForBaseUrl(baseUrl);
}

export async function maybeReadJsonFromActiveScoutBrokerService<T>(
  baseUrl: string,
  path: string,
): Promise<ActiveScoutBrokerServiceResult<T>> {
  const service = getActiveServiceForBaseUrl(baseUrl);
  if (!service) {
    return unhandled();
  }

  const url = new URL(path, normalizeBaseUrl(baseUrl));

  const budgetSession = url.pathname.match(/^\/v1\/budget\/sessions\/([^/]+)$/);
  if (service.budget && (budgetSession || url.pathname === "/v1/budget/usage" || url.pathname === "/v1/budget/summary")) {
    // Only the runtime process gets here. Its schemas stay out of the client commands that share this module.
    const { budgetRead } = await import("./broker-budget.js");
    return handled(await service.budget(budgetRead(url, budgetSession?.[1])) as T);
  }

  if (url.pathname === "/health") {
    return handled(await service.readHealth() as T);
  }

  if (url.pathname === "/v1/home") {
    if (!service.readHome) {
      return unhandled();
    }
    return handled(await service.readHome() as T);
  }

  if (url.pathname === "/v1/node") {
    return handled(await service.readNode() as T);
  }

  if (url.pathname === "/v1/notification-routing") {
    if (!service.readNotificationRouting) return unhandled();
    return handled(await service.readNotificationRouting() as T);
  }

  if (url.pathname === "/v1/agent-directory") {
    if (!service.readAgentDirectory) return unhandled();
    return handled(await service.readAgentDirectory() as T);
  }

  if (url.pathname === "/v1/conversations") {
    if (!service.readConversations) return unhandled();
    return handled(await service.readConversations({
      kind: trimOrUndefined(url.searchParams.get("kind")),
      includeReadCursors: parseBoolean(url.searchParams.get("includeReadCursors")),
    }) as T);
  }

  const conversationReadMatch = url.pathname.match(/^\/v1\/conversations\/([^/]+)$/);
  if (conversationReadMatch) {
    if (!service.readConversationById) return unhandled();
    const id = decodeURIComponent(conversationReadMatch[1]!);
    if (!id || id.length > 1024) throw new TypeError("invalid conversation id");
    const conversation = await service.readConversationById(id);
    if (!conversation) throw new Error(`HTTP 404: conversation_not_found`);
    return handled({ conversation } as T);
  }

  if (url.pathname === "/v1/capabilities") {
    if (!service.readCapabilities) {
      return unhandled();
    }
    return handled(await service.readCapabilities({
      force: parseBoolean(url.searchParams.get("force")),
    }) as T);
  }

  if (url.pathname === "/v1/capabilities/availability") {
    if (!service.readCapabilityAvailability) {
      return unhandled();
    }
    const capabilityId = trimOrUndefined(url.searchParams.get("capabilityId"));
    if (!capabilityId) {
      return unhandled();
    }
    return handled(await service.readCapabilityAvailability({
      capabilityId,
      methodName: trimOrUndefined(url.searchParams.get("methodName")),
      requireReady: parseBoolean(url.searchParams.get("requireReady")),
      force: parseBoolean(url.searchParams.get("force")),
    }) as T);
  }

  if (url.pathname === "/v1/messages") {
    if (!service.readMessages) {
      return unhandled();
    }
    return handled(await service.readMessages({
      conversationId: trimOrUndefined(url.searchParams.get("conversationId")),
      participantId: trimOrUndefined(url.searchParams.get("participantId")),
      inboxOnly: url.searchParams.get("inboxOnly") === "1",
      since: parsePositiveInt(url.searchParams.get("since")) ?? null,
      limit: parseLimit(url.searchParams.get("limit")),
    }) as T);
  }

  if (url.pathname === "/v1/broker/messages") {
    if (!service.readAgentBrokerFeed) {
      return unhandled();
    }
    const agentId = trimOrUndefined(url.searchParams.get("agentId"));
    if (!agentId) {
      return unhandled();
    }
    return handled(await service.readAgentBrokerFeed({
      agentId,
      since: parsePositiveInt(url.searchParams.get("since")) ?? null,
      limit: parseLimit(url.searchParams.get("limit")),
      includeAcknowledged: url.searchParams.get("includeAcknowledged") === "1"
        || url.searchParams.get("includeAcknowledged") === "true",
    }) as T);
  }

  const invocationLifecycleMatch = url.pathname.match(
    /^\/v1\/invocations\/([^/]+)\/lifecycle$/,
  );
  if (invocationLifecycleMatch) {
    if (!service.readInvocationLifecycle) {
      return unhandled();
    }
    return handled(await service.readInvocationLifecycle({
      invocationId: decodeURIComponent(invocationLifecycleMatch[1] ?? ""),
    }) as T);
  }

  if (url.pathname === "/v1/activity") {
    if (!service.readActivity) {
      return unhandled();
    }
    return handled(await service.readActivity({
      agentId: trimOrUndefined(url.searchParams.get("agentId")),
      actorId: trimOrUndefined(url.searchParams.get("actorId")),
      conversationId: trimOrUndefined(url.searchParams.get("conversationId")),
      limit: parseLimit(url.searchParams.get("limit")),
    }) as T);
  }

  if (url.pathname === "/v1/collaboration/records") {
    if (!service.readCollaborationRecords) {
      return unhandled();
    }
    const cursor = parseCollaborationRecordCursorParams(url.searchParams);
    assertValidCollaborationRecordCursor(cursor);
    return handled(await service.readCollaborationRecords({
      conversationId: trimOrUndefined(url.searchParams.get("conversationId")),
      includeThreads: url.searchParams.get("includeThreads") === "true",
      ...cursor,
      kind: trimOrUndefined(url.searchParams.get("kind")),
      state: trimOrUndefined(url.searchParams.get("state")),
      ownerId: trimOrUndefined(url.searchParams.get("ownerId")),
      nextMoveOwnerId: trimOrUndefined(
        url.searchParams.get("nextMoveOwnerId"),
      ),
      limit: parseLimit(url.searchParams.get("limit")),
    }) as T);
  }

  if (url.pathname === "/v1/collaboration/events") {
    if (!service.readCollaborationEvents) {
      return unhandled();
    }
    return handled(await service.readCollaborationEvents({
      recordId: trimOrUndefined(url.searchParams.get("recordId")),
      ...parseCollaborationEventCursorParams(url.searchParams),
      limit: parseLimit(url.searchParams.get("limit")),
    }) as T);
  }

  const threadEventsMatch = url.pathname.match(
    /^\/v1\/conversations\/([^/]+)\/thread-events$/,
  );
  if (threadEventsMatch) {
    if (!service.readThreadEvents) {
      return unhandled();
    }
    return handled(await service.readThreadEvents({
      conversationId: decodeURIComponent(threadEventsMatch[1] ?? ""),
      afterSeq: parsePositiveInt(url.searchParams.get("afterSeq")) ?? 0,
      limit: parseLimit(url.searchParams.get("limit")),
    }) as T);
  }

  const threadSnapshotMatch = url.pathname.match(
    /^\/v1\/conversations\/([^/]+)\/thread-snapshot$/,
  );
  if (threadSnapshotMatch) {
    if (!service.readThreadSnapshot) {
      return unhandled();
    }
    return handled(await service.readThreadSnapshot(
      decodeURIComponent(threadSnapshotMatch[1] ?? ""),
    ) as T);
  }

  return unhandled();
}

export async function maybePostJsonToActiveScoutBrokerService<T>(
  baseUrl: string,
  path: string,
  body: unknown,
  options: { signal?: AbortSignal } = {},
): Promise<ActiveScoutBrokerServiceResult<T>> {
  const service = getActiveServiceForBaseUrl(baseUrl);
  if (!service) {
    return unhandled();
  }

  const url = new URL(path, normalizeBaseUrl(baseUrl));

  if (service.budget && url.pathname === "/v1/budget/usage") {
    const { budgetWrite } = await import("./broker-budget.js");
    return handled(await service.budget(budgetWrite(body)) as T);
  }

  if (url.pathname === "/v1/commands") {
    return handled(await service.executeCommand(body as ControlCommand) as T);
  }

  if (url.pathname === "/v1/nodes") {
    const node = body as NodeDefinition;
    await service.executeCommand({ kind: "node.upsert", node });
    return handled({ ok: true, nodeId: node.id } as T);
  }

  if (url.pathname === "/v1/actors") {
    const actor = body as ActorIdentity;
    await service.executeCommand({ kind: "actor.upsert", actor });
    return handled({ ok: true, actorId: actor.id } as T);
  }

  if (url.pathname === "/v1/agents") {
    const agent = body as AgentDefinition;
    await service.executeCommand({ kind: "agent.upsert", agent });
    return handled({ ok: true, agentId: agent.id } as T);
  }

  if (url.pathname === "/v1/endpoints") {
    const endpoint = body as AgentEndpoint;
    await service.executeCommand({
      kind: "agent.endpoint.upsert",
      endpoint,
    });
    return handled({ ok: true, endpointId: endpoint.id } as T);
  }

  if (url.pathname === "/v1/conversations") {
    const conversation = body as ConversationDefinition;
    await service.executeCommand({ kind: "conversation.upsert", conversation });
    return handled({ ok: true, conversationId: conversation.id } as T);
  }

  if (url.pathname === "/v1/bindings") {
    const binding = body as ConversationBinding;
    await service.executeCommand({ kind: "binding.upsert", binding });
    return handled({ ok: true, bindingId: binding.id } as T);
  }

  if (url.pathname === "/v1/collaboration/records") {
    return handled(await service.executeCommand({
      kind: "collaboration.upsert",
      record: body as CollaborationRecord,
    }) as T);
  }

  if (url.pathname === "/v1/collaboration/events") {
    return handled(await service.executeCommand({
      kind: "collaboration.event.append",
      event: body as CollaborationEvent,
    }) as T);
  }

  if (url.pathname === "/v1/messages") {
    if (service.postConversationMessage) {
      return handled(await service.postConversationMessage(
        body as MessageRecord,
      ) as T);
    }
    return handled(await service.executeCommand({
      kind: "conversation.post",
      message: body as MessageRecord,
    }) as T);
  }

  if (url.pathname === "/v1/deliver") {
    if (!service.deliver) {
      return unhandled();
    }
    return handled(await service.deliver(body as ScoutDeliverRequest, {
      signal: options.signal,
    }) as T);
  }

  if (url.pathname === "/v1/invocations") {
    const invocation = body as InvocationRequest & BrokerRouteTargetInput;
    if (service.invokeAgent) {
      return handled(await service.invokeAgent(invocation) as T);
    }
    if (invocation.targetLabel) {
      return unhandled();
    }
    return handled(await service.executeCommand({
      kind: "agent.invoke",
      invocation,
    }) as T);
  }

  if (url.pathname === "/v1/thread-watches/open") {
    if (!service.openThreadWatch) {
      return unhandled();
    }
    return handled(await service.openThreadWatch(
      body as ThreadWatchOpenRequest,
    ) as T);
  }

  if (url.pathname === "/v1/thread-watches/renew") {
    if (!service.renewThreadWatch) {
      return unhandled();
    }
    return handled(await service.renewThreadWatch(
      body as ThreadWatchRenewRequest,
    ) as T);
  }

  if (url.pathname === "/v1/thread-watches/close") {
    if (!service.closeThreadWatch) {
      return unhandled();
    }
    return handled(await service.closeThreadWatch(
      body as ThreadWatchCloseRequest,
    ) as T);
  }

  return unhandled();
}

/**
 * Fast, zero-daemon-import UDS socket path lookup for same-machine broker calls.
 * Matches the local control URL, explicit `OPENSCOUT_BROKER_URL` (honoring the
 * canonical mesh-scope loopback refusal), or local host/port advertisement
 * without loading SQLite, Drizzle, or probing LAN/Tailscale interfaces.
 * Peer URLs are never mapped to this socket.
 */
export function resolveLocalBrokerSocketPathForBaseUrl(
  baseUrl: string,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  const origin = new URL(baseUrl);
  if (!isLocalBrokerOrigin(origin)) return null;
  const normalized = normalizeBrokerUrl(baseUrl);
  const controlUrl = resolveBrokerControlUrl();
  const supportDirectory = resolveOpenScoutStateDirectory(env);
  const advertiseScope = resolveAdvertiseScope(
    env,
    () => readPersistedAdvertiseScope(supportDirectory),
  );
  const explicitBrokerUrl = env.OPENSCOUT_BROKER_URL?.trim();
  const usableExplicitUrl =
    explicitBrokerUrl && !(advertiseScope === "mesh" && isUnreachableMeshBrokerUrl(explicitBrokerUrl))
      ? explicitBrokerUrl
      : null;
  const effectivePort = env.OPENSCOUT_BROKER_PORT?.trim() || String(resolveBrokerPort());
  const explicitHost = env.OPENSCOUT_BROKER_HOST?.trim() || "127.0.0.1";
  const hostForUrl = isWildcardHost(explicitHost) ? "127.0.0.1" : explicitHost;
  const advertisedUrl = usableExplicitUrl || (advertiseScope !== "mesh" ? `http://${hostForUrl}:${effectivePort}` : null);
  const matchesLocal =
    (origin.port || "80") === String(resolveBrokerPort())
    || normalized === normalizeBrokerUrl(controlUrl)
    || (advertisedUrl !== null && normalized === normalizeBrokerUrl(advertisedUrl));
  if (!matchesLocal) {
    return null;
  }
  const explicitSocket = env.OPENSCOUT_BROKER_SOCKET_PATH?.trim();
  if (explicitSocket) return explicitSocket;
  if (env.OPENSCOUT_SUPPORT_DIRECTORY?.trim() && /^\/(?:private\/)?tmp\//.test(supportDirectory)) {
    return join(supportDirectory, "runtime", "broker.sock");
  }
  return deriveOpenScoutInstanceLayout({ env }).brokerSocketPath;
}
