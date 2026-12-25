import { brokerWireSocket } from "@openscout/runtime/broker-api";
import {
  createSpineClient,
  CursorExpiredError,
  SpineClient,
  SpineError,
  SpineTransportError,
  StoreEpochMismatchError,
  type SpineCollection,
  type SpineFetchLike,
  type SpineFilterValue,
  type SpineHead,
} from "@openscout/client";
import {
  projectFlightRecord,
  type AgentDefinition,
  type AgentEndpoint,
  type ConversationDefinition,
  type ConversationReadCursor,
  type FlightRecord,
  type InvocationRequest,
  type MessageRecord,
  type NodeDefinition,
} from "@openscout/protocol";
import {
  ScoutFlightWaitError,
  type ScoutFlightHandoffEvent,
} from "@openscout/runtime/client";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/client";
import {
  createRuntimeRegistrySnapshot,
  queryRuntimeIdentitySnapshot,
  queryRuntimeRegistrySnapshot,
  type RuntimeActorIdentity,
  type RuntimeRegistrySnapshot,
} from "@openscout/runtime/routing";
import type { ScoutFlightRecord } from "./transport.ts";

export type SpineBrokerContextScope = "directory" | "identity" | "agents" | "conversations";

export const SPINE_RESYNC_BACKOFF_MS = [100, 200, 400, 1000] as const;
export const DEFAULT_SPINE_PAGE_SIZE = 250;
export const DEFAULT_BOUNDED_MESSAGE_LIMIT = 200;
export const DEFAULT_BOUNDED_FLIGHT_LIMIT = 200;
export const DEFAULT_BOUNDED_INVOCATION_LIMIT = 200;
const MAX_SPINE_HYDRATE_MESSAGE_BYTES = 2 * 1024 * 1024;
const ACTIVE_FLIGHT_STATES = ["queued", "waking", "running", "waiting"] as const;
const ACTIVE_FLIGHT_STATE_SET = new Set<string>(ACTIVE_FLIGHT_STATES);
const MAX_SPINE_PAGES = 10_000;
const SPINE_FANOUT_CONCURRENCY = 8;
const SPINE_GLOBAL_LIST_THRESHOLD = 16;
const SPINE_GLOBAL_LIST_PAGE_SIZE = 500;

async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  let failed = false;

  const worker = async (): Promise<void> => {
    while (!failed) {
      const current = nextIndex;
      if (current >= items.length) return;
      nextIndex += 1;
      try {
        results[current] = await fn(items[current]!, current);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}

export type CreateCliSpineClientOptions = {
  socketPath?: string | null;
  timeoutMs?: number;
  headers?: Record<string, string>;
  fetch?: SpineFetchLike;
};

/**
 * Builds a `@openscout/client` `SpineClient` targeting the local UDS socket
 * for the configured daemon, even when that socket is unavailable.
 */
export function createCliSpineClient(
  baseUrl: string,
  options: CreateCliSpineClientOptions = {},
): SpineClient {
  const normalizedBaseUrl = baseUrl.trim().replace(/\/+$/, "");
  const resolvedSocket = brokerWireSocket(normalizedBaseUrl, "/", options.socketPath === undefined
    ? resolveBrokerSocketPathForBaseUrl(normalizedBaseUrl) : options.socketPath);

  const baseFetch: SpineFetchLike =
    options.fetch ?? ((input, init) => globalThis.fetch(input, { ...init, redirect: "error" }));

  if (resolvedSocket) {
    return createSpineClient({
      socketPath: resolvedSocket,
      timeoutMs: options.timeoutMs,
      headers: options.headers,
      fetch: baseFetch,
    });
  }

  return createSpineClient({
    baseUrl: normalizedBaseUrl,
    timeoutMs: options.timeoutMs,
    headers: options.headers,
    fetch: baseFetch,
  });
}

function hasSpineProvenance(error: SpineError): boolean {
  if (/^Unknown spine route:/i.test(error.message)) {
    return false;
  }
  return (
    (error.meta?.seq !== null && error.meta?.seq !== undefined)
    || Boolean(error.meta?.store)
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function clampPositiveInt(value: number | undefined, fallback: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) {
    return fallback;
  }
  return Math.min(Math.floor(value), max);
}

type PaginatedListOptions = {
  filter?: Record<string, SpineFilterValue>;
  pageSize?: number;
  maxItems?: number;
  signal?: AbortSignal;
};

async function listSpineCollectionPaginated<T = Record<string, unknown>>(
  client: SpineClient,
  collection: SpineCollection,
  options: PaginatedListOptions = {},
): Promise<T[]> {
  const pageSize = clampPositiveInt(options.pageSize, DEFAULT_SPINE_PAGE_SIZE, 500);
  const maxItems =
    typeof options.maxItems === "number" && Number.isFinite(options.maxItems) && options.maxItems >= 0
      ? Math.floor(options.maxItems)
      : Number.POSITIVE_INFINITY;
  if (maxItems === 0) return [];

  const items: T[] = [];
  const seenCursors = new Set<string>();
  let before: string | undefined;

  for (let pageIndex = 0; pageIndex < MAX_SPINE_PAGES; pageIndex += 1) {
    options.signal?.throwIfAborted();
    const remaining = Number.isFinite(maxItems) ? maxItems - items.length : pageSize;
    if (remaining <= 0) break;

    const limit = Math.min(pageSize, remaining);
    const page = await client.list<T>(
      collection,
      { filter: options.filter, before, limit },
      options.signal ? { signal: options.signal } : undefined,
    );

    if (page.items.length > 0) {
      if (Number.isFinite(maxItems) && items.length + page.items.length > maxItems) {
        items.push(...page.items.slice(0, maxItems - items.length));
      } else {
        items.push(...page.items);
      }
    }

    if (!page.hasMore) {
      return items;
    }

    const nextCursor = typeof page.nextBefore === "string" ? page.nextBefore.trim() : "";
    if (!nextCursor) {
      throw new SpineTransportError(
        `Spine pagination for "${collection}" returned hasMore=true with missing or empty cursor`,
        { meta: page.meta, retryable: false },
      );
    }
    if (nextCursor === before || seenCursors.has(nextCursor)) {
      throw new SpineTransportError(
        `Spine pagination for "${collection}" returned repeating cursor "${nextCursor}"`,
        { meta: page.meta, retryable: false },
      );
    }

    if (items.length >= maxItems) {
      return items;
    }

    seenCursors.add(nextCursor);
    before = nextCursor;
  }

  throw new SpineTransportError(
    `Spine pagination for "${collection}" exceeded safety limit of ${MAX_SPINE_PAGES} pages`,
    { retryable: false },
  );
}

function normalizeNodeRecord(raw: Record<string, unknown>): NodeDefinition | null {
  if (typeof raw.id !== "string" || !raw.id.trim()) return null;
  const registeredAt =
    typeof raw.registeredAt === "number" && Number.isFinite(raw.registeredAt)
      ? raw.registeredAt
      : typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)
        ? raw.updatedAt
        : 0;
  return {
    ...(raw as unknown as NodeDefinition),
    id: raw.id,
    meshId: typeof raw.meshId === "string" ? raw.meshId : "",
    name: typeof raw.name === "string" ? raw.name : raw.id,
    advertiseScope: (typeof raw.advertiseScope === "string"
      ? raw.advertiseScope
      : "local") as NodeDefinition["advertiseScope"],
    registeredAt,
  };
}

function stripLegacyShadowKeys(raw: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (key === "_legacyActor" || key === "_legacyAgent") continue;
    out[key] = value;
  }
  return out;
}

function mapSpineActorRecord(
  raw: Record<string, unknown>,
  localNodeId: string,
): { actor?: RuntimeActorIdentity; agent?: AgentDefinition } {
  if (typeof raw.id !== "string" || !raw.id.trim()) return {};
  const legacyActor = isPlainRecord(raw._legacyActor) && typeof raw._legacyActor.id === "string"
    ? (raw._legacyActor as unknown as RuntimeActorIdentity)
    : undefined;
  const legacyAgent = isPlainRecord(raw._legacyAgent) && typeof raw._legacyAgent.id === "string"
    ? (raw._legacyAgent as unknown as AgentDefinition)
    : undefined;

  const clean = stripLegacyShadowKeys(raw);
  const actor: RuntimeActorIdentity = legacyActor ?? {
    ...(clean as unknown as RuntimeActorIdentity),
    id: raw.id,
    kind: (typeof raw.kind === "string" ? raw.kind : "agent") as RuntimeActorIdentity["kind"],
    displayName: typeof raw.displayName === "string" ? raw.displayName : raw.id,
  };

  let agent: AgentDefinition | undefined;
  if (legacyAgent) {
    agent = legacyAgent;
  } else if (
    raw.kind === "agent"
    && (!legacyActor || typeof raw.agentClass === "string")
  ) {
    const authorityNodeId =
      typeof raw.authorityNodeId === "string" && raw.authorityNodeId.trim()
        ? raw.authorityNodeId
        : typeof raw.homeNodeId === "string" && raw.homeNodeId.trim()
          ? raw.homeNodeId
          : localNodeId;
    const homeNodeId =
      typeof raw.homeNodeId === "string" && raw.homeNodeId.trim()
        ? raw.homeNodeId
        : authorityNodeId;
    agent = {
      ...(clean as unknown as AgentDefinition),
      id: raw.id,
      kind: "agent",
      displayName: typeof raw.displayName === "string" ? raw.displayName : raw.id,
      definitionId:
        typeof raw.definitionId === "string" && raw.definitionId.trim()
          ? raw.definitionId
          : raw.id,
      agentClass: (typeof raw.agentClass === "string"
        ? raw.agentClass
        : "general") as AgentDefinition["agentClass"],
      capabilities: Array.isArray(raw.capabilities)
        ? (raw.capabilities as AgentDefinition["capabilities"])
        : [],
      wakePolicy: (typeof raw.wakePolicy === "string"
        ? raw.wakePolicy
        : "manual") as AgentDefinition["wakePolicy"],
      homeNodeId,
      authorityNodeId,
      advertiseScope: (typeof raw.advertiseScope === "string"
        ? raw.advertiseScope
        : "local") as AgentDefinition["advertiseScope"],
    };
  }

  return { actor, agent };
}

function stripKeys(
  raw: Record<string, unknown>,
  excluded: ReadonlySet<string>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (excluded.has(key)) continue;
    out[key] = value;
  }
  return out;
}

const SPINE_ENDPOINT_INTERNAL_KEYS = new Set(["actorId", "leaseUntil", "capabilities"]);
const SPINE_CONVERSATION_INTERNAL_KEYS = new Set([
  "lastSeq",
  "lastMessageId",
  "lastMessageAt",
  "messageCount",
  "previewText",
]);
const SPINE_FLIGHT_INTERNAL_KEYS = new Set(["targetActorId", "generation", "nextMoveOwner"]);
const SPINE_MESSAGE_INTERNAL_KEYS = new Set(["bodyRef", "bodyBytes", "seq"]);
const SPINE_INVOCATION_INTERNAL_KEYS = new Set(["targetActorId"]);
const SPINE_MEMBER_INTERNAL_KEYS = new Set(["readSeq", "role"]);

function normalizeEndpointRecord(raw: Record<string, unknown>): AgentEndpoint | null {
  if (typeof raw.id !== "string" || !raw.id.trim()) return null;
  const agentId =
    typeof raw.agentId === "string" && raw.agentId.trim()
      ? raw.agentId
      : typeof raw.actorId === "string" && raw.actorId.trim()
        ? raw.actorId
        : "";
  if (!agentId) return null;
  const cleaned = stripKeys(raw, SPINE_ENDPOINT_INTERNAL_KEYS);
  return {
    ...(cleaned as unknown as AgentEndpoint),
    id: raw.id,
    agentId,
    nodeId: typeof raw.nodeId === "string" ? raw.nodeId : "",
    harness: (typeof raw.harness === "string" ? raw.harness : "claude") as AgentEndpoint["harness"],
    transport: (typeof raw.transport === "string"
      ? raw.transport
      : "local_socket") as AgentEndpoint["transport"],
    state: (typeof raw.state === "string" ? raw.state : "idle") as AgentEndpoint["state"],
  };
}

function normalizeConversationRecord(raw: Record<string, unknown>): ConversationDefinition | null {
  if (typeof raw.id !== "string" || !raw.id.trim()) return null;
  const cleaned = stripKeys(raw, SPINE_CONVERSATION_INTERNAL_KEYS);
  return {
    ...(cleaned as unknown as ConversationDefinition),
    id: raw.id,
    kind: (typeof raw.kind === "string" ? raw.kind : "channel") as ConversationDefinition["kind"],
    title: typeof raw.title === "string" ? raw.title : raw.id,
    visibility: (typeof raw.visibility === "string"
      ? raw.visibility
      : "workspace") as ConversationDefinition["visibility"],
    shareMode: (typeof raw.shareMode === "string"
      ? raw.shareMode
      : "local") as ConversationDefinition["shareMode"],
    authorityNodeId: typeof raw.authorityNodeId === "string" ? raw.authorityNodeId : "",
    participantIds: Array.isArray(raw.participantIds)
      ? raw.participantIds.filter((id): id is string => typeof id === "string")
      : [],
  };
}

function normalizeReadCursorRecord(raw: Record<string, unknown>): { key: string; cursor: ConversationReadCursor } | null {
  if (
    typeof raw.conversationId !== "string"
    || !raw.conversationId.trim()
    || typeof raw.actorId !== "string"
    || !raw.actorId.trim()
  ) {
    return null;
  }
  const lastReadAt = typeof raw.lastReadAt === "number" && Number.isFinite(raw.lastReadAt)
    ? raw.lastReadAt
    : 0;
  const updatedAt = typeof raw.updatedAt === "number" && Number.isFinite(raw.updatedAt)
    ? raw.updatedAt
    : lastReadAt;
  const cleaned = stripKeys(raw, SPINE_MEMBER_INTERNAL_KEYS);
  if (cleaned.lastReadMessageId === null) {
    delete cleaned.lastReadMessageId;
  }
  const lastReadSeq =
    typeof raw.lastReadSeq === "number" && Number.isFinite(raw.lastReadSeq)
      ? raw.lastReadSeq
      : typeof raw.readSeq === "number" && Number.isFinite(raw.readSeq) && raw.readSeq > 0
        ? raw.readSeq
        : undefined;
  const lastReadMessageId =
    typeof raw.lastReadMessageId === "string" && raw.lastReadMessageId.length > 0
      ? raw.lastReadMessageId
      : undefined;
  // Membership-only rows synchronized from conversation participants have no read cursor yet
  // (even when updatedAt is stamped from conversation.updatedAt).
  if (lastReadAt === 0 && lastReadSeq === undefined && !lastReadMessageId) {
    return null;
  }
  const cursor: ConversationReadCursor = {
    ...(cleaned as unknown as ConversationReadCursor),
    conversationId: raw.conversationId,
    actorId: raw.actorId,
    lastReadAt,
    updatedAt,
    ...(lastReadMessageId ? { lastReadMessageId } : {}),
    ...(lastReadSeq !== undefined ? { lastReadSeq } : {}),
  };
  return {
    key: `${cursor.conversationId}\u0000${cursor.actorId}`,
    cursor,
  };
}

export function normalizeFlightRecord(raw: Record<string, unknown>): FlightRecord | null {
  if (typeof raw.id !== "string" || !raw.id.trim()) return null;
  const targetAgentId =
    typeof raw.targetAgentId === "string" && raw.targetAgentId.trim()
      ? raw.targetAgentId
      : typeof raw.targetActorId === "string" && raw.targetActorId.trim()
        ? raw.targetActorId
        : "";
  const cleaned = stripKeys(raw, SPINE_FLIGHT_INTERNAL_KEYS);
  const base: FlightRecord = {
    ...(cleaned as unknown as FlightRecord),
    id: raw.id,
    invocationId: typeof raw.invocationId === "string" ? raw.invocationId : "",
    requesterId: typeof raw.requesterId === "string" ? raw.requesterId : "",
    targetAgentId,
    state: (typeof raw.state === "string" ? raw.state : "queued") as FlightRecord["state"],
  };
  return projectFlightRecord(base);
}

function normalizeMessageRecord(raw: Record<string, unknown>): MessageRecord | null {
  if (typeof raw.id !== "string" || !raw.id.trim()) return null;
  const cleaned = stripKeys(raw, SPINE_MESSAGE_INTERNAL_KEYS);
  return {
    ...(cleaned as unknown as MessageRecord),
    id: raw.id,
    conversationId: typeof raw.conversationId === "string" ? raw.conversationId : "",
    actorId: typeof raw.actorId === "string" ? raw.actorId : "",
    originNodeId: typeof raw.originNodeId === "string" ? raw.originNodeId : "",
    class: (typeof raw.class === "string" ? raw.class : "agent") as MessageRecord["class"],
    body: typeof raw.body === "string" ? raw.body : "",
    visibility: (typeof raw.visibility === "string"
      ? raw.visibility
      : "workspace") as MessageRecord["visibility"],
    policy: (typeof raw.policy === "string" ? raw.policy : "durable") as MessageRecord["policy"],
    createdAt: typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) ? raw.createdAt : 0,
  };
}

export function normalizeInvocationRecord(raw: Record<string, unknown>): InvocationRequest | null {
  if (typeof raw.id !== "string" || !raw.id.trim()) return null;
  const targetAgentId =
    typeof raw.targetAgentId === "string" && raw.targetAgentId.trim()
      ? raw.targetAgentId
      : typeof raw.targetActorId === "string" && raw.targetActorId.trim()
        ? raw.targetActorId
        : "";
  const cleaned = stripKeys(raw, SPINE_INVOCATION_INTERNAL_KEYS);
  return {
    ...(cleaned as unknown as InvocationRequest),
    id: raw.id,
    origin: (isPlainRecord(raw.origin) && typeof raw.origin.source === "string"
      ? (raw.origin as unknown as InvocationRequest["origin"])
      : { source: "unknown" }),
    requesterId: typeof raw.requesterId === "string" ? raw.requesterId : "",
    requesterNodeId: typeof raw.requesterNodeId === "string" ? raw.requesterNodeId : "",
    targetAgentId,
    action: (typeof raw.action === "string" ? raw.action : "consult") as InvocationRequest["action"],
    task: typeof raw.task === "string" ? raw.task : "",
    ensureAwake: typeof raw.ensureAwake === "boolean" ? raw.ensureAwake : true,
    stream: typeof raw.stream === "boolean" ? raw.stream : true,
    createdAt: typeof raw.createdAt === "number" && Number.isFinite(raw.createdAt) ? raw.createdAt : 0,
  };
}

export type LoadSpineScopedContextOptions = {
  baseUrl?: string;
  signal?: AbortSignal;
  since?: number | null;
  pageSize?: number;
  messageLimit?: number;
  flightLimit?: number;
  invocationLimit?: number;
};

export type SpineScopedContext = {
  baseUrl: string;
  node: NodeDefinition;
  snapshot: RuntimeRegistrySnapshot;
  head: SpineHead;
};

function currentLocalAgentRecords(
  agents: Readonly<Record<string, AgentDefinition>>,
  localNodeId: string,
): Record<string, AgentDefinition> {
  return Object.fromEntries(
    Object.entries(agents).filter(([, agent]) => (
      (agent.homeNodeId === localNodeId || agent.authorityNodeId === localNodeId)
      && agent.metadata?.staleLocalRegistration !== true
      && agent.metadata?.retiredFromFleet !== true
    )),
  );
}

/**
 * Loads only the Spine collections required for the requested scope, validating
 * pagination cursors on every page, preserving exact legacy scope-selection
 * projections (`identity`, `agents`, `conversations`), and keeping history
 * reads strictly bounded (never fetching unwindowed lifetime history).
 */
const CONVERSATIONS_SCOPE_INVOCATIONS_PER_CONV = 12;

export async function loadSpineScopedContext(
  client: SpineClient,
  scope?: SpineBrokerContextScope,
  options: LoadSpineScopedContextOptions = {},
): Promise<SpineScopedContext> {
  options.signal?.throwIfAborted();
  const pageSize = options.pageSize ?? DEFAULT_SPINE_PAGE_SIZE;

  const { head } = await client.head(options.signal ? { signal: options.signal } : undefined);

  const fetchNodes = scope !== "agents";
  const fetchEndpoints = scope === "directory" || scope === "conversations" || scope === undefined;
  const fetchConversations = scope === "conversations" || scope === undefined;
  const fetchMembers = scope === "conversations" || scope === undefined;
  const fetchFlights = scope === "conversations" || scope === undefined;
  const fetchDefaultInvocations = scope === undefined;

  const [
    rawNodes,
    rawActors,
    rawEndpoints,
    rawConversations,
    rawMembers,
    rawFlights,
    rawActiveFlightBuckets,
    rawDefaultInvocations,
  ] = await Promise.all([
    fetchNodes
      ? listSpineCollectionPaginated<Record<string, unknown>>(client, "node", {
          pageSize,
          signal: options.signal,
        })
      : Promise.resolve([]),
    listSpineCollectionPaginated<Record<string, unknown>>(client, "actor", {
      // People and devices are not in the directory, and can outnumber its agents.
      ...(scope === "directory" ? { filter: { kind: "agent" } } : {}),
      pageSize,
      signal: options.signal,
    }),
    fetchEndpoints
      ? listSpineCollectionPaginated<Record<string, unknown>>(client, "endpoint", {
          pageSize,
          signal: options.signal,
        })
      : Promise.resolve([]),
    fetchConversations
      ? listSpineCollectionPaginated<Record<string, unknown>>(client, "conversation", {
          pageSize,
          signal: options.signal,
        })
      : Promise.resolve([]),
    fetchMembers
      ? listSpineCollectionPaginated<Record<string, unknown>>(client, "member", {
          pageSize,
          signal: options.signal,
        })
      : Promise.resolve([]),
    fetchFlights && scope === undefined
      ? listSpineCollectionPaginated<Record<string, unknown>>(client, "flight", {
          pageSize,
          maxItems: options.flightLimit,
          signal: options.signal,
        })
      : Promise.resolve([]),
    fetchFlights
      ? Promise.all(
          ACTIVE_FLIGHT_STATES.map((state) =>
            listSpineCollectionPaginated<Record<string, unknown>>(client, "flight", {
              filter: { state },
              pageSize,
              signal: options.signal,
            }),
          ),
        )
      : Promise.resolve([]),
    fetchDefaultInvocations
      ? listSpineCollectionPaginated<Record<string, unknown>>(client, "invocation", {
          pageSize,
          maxItems: options.invocationLimit,
          signal: options.signal,
        })
      : Promise.resolve([]),
  ]);

  const nodes: Record<string, NodeDefinition> = {};
  for (const raw of rawNodes) {
    if (!isPlainRecord(raw)) continue;
    const node = normalizeNodeRecord(raw);
    if (node) nodes[node.id] = node;
  }

  let localNode = head.nodeId ? nodes[head.nodeId] : undefined;
  if (!localNode) {
    const nodeList = Object.values(nodes);
    if (nodeList.length === 1 && (!head.nodeId || nodeList[0]!.id === head.nodeId)) {
      localNode = nodeList[0]!;
    } else if (head.nodeId) {
      localNode = {
        id: head.nodeId,
        meshId: "",
        name: head.nodeId,
        advertiseScope: "local",
        registeredAt: 0,
      };
      if (fetchNodes) {
        nodes[localNode.id] = localNode;
      }
    } else {
      throw new SpineTransportError("Spine /v1/head returned no nodeId and node collection is empty", {
        retryable: false,
      });
    }
  }

  const actors: Record<string, RuntimeActorIdentity> = {};
  const agents: Record<string, AgentDefinition> = {};
  for (const raw of rawActors) {
    if (!isPlainRecord(raw)) continue;
    const mapped = mapSpineActorRecord(raw, localNode.id);
    if (mapped.actor) actors[mapped.actor.id] = mapped.actor;
    if (mapped.agent) agents[mapped.agent.id] = mapped.agent;
  }

  let snapshot: RuntimeRegistrySnapshot;
  if (scope === "identity") {
    snapshot = queryRuntimeIdentitySnapshot({ nodes, actors, agents });
  } else if (scope === "agents") {
    snapshot = createRuntimeRegistrySnapshot({
      agents: currentLocalAgentRecords(agents, localNode.id),
    });
  } else {
    const endpoints: Record<string, AgentEndpoint> = {};
    for (const raw of rawEndpoints) {
      if (!isPlainRecord(raw)) continue;
      const endpoint = normalizeEndpointRecord(raw);
      if (endpoint) endpoints[endpoint.id] = endpoint;
    }

    const conversations: Record<string, ConversationDefinition> = {};
    for (const raw of rawConversations) {
      if (!isPlainRecord(raw)) continue;
      const conversation = normalizeConversationRecord(raw);
      if (conversation) conversations[conversation.id] = conversation;
    }

    const readCursors: Record<string, ConversationReadCursor> = {};
    for (const raw of rawMembers) {
      if (!isPlainRecord(raw)) continue;
      const normalized = normalizeReadCursorRecord(raw);
      if (normalized) readCursors[normalized.key] = normalized.cursor;
    }

    const flights: Record<string, FlightRecord> = {};
    for (const raw of rawFlights) {
      if (!isPlainRecord(raw)) continue;
      const flight = normalizeFlightRecord(raw);
      if (flight) flights[flight.id] = flight;
    }
    for (const bucket of rawActiveFlightBuckets) {
      for (const raw of bucket) {
        if (!isPlainRecord(raw)) continue;
        const flight = normalizeFlightRecord(raw);
        if (flight) flights[flight.id] = flight;
      }
    }

    // Fetch messages and (in conversations scope) invocations without unbounded per-conversation
    // fan-out so large histories (thousands of conversations) never overflow macOS SOMAXCONN=128
    // on UDS sockets. For <= 16 conversations use bounded-concurrency per-conversation queries;
    // for > 16 conversations paginate global lists (~500 rows/page) and group in memory.
    const sinceCutoff =
      typeof options.since === "number" && Number.isFinite(options.since) && options.since > 0
        ? options.since
        : null;
    const conversationIds = Object.keys(conversations);
    const conversationIdSet = new Set(conversationIds);
    const globalPageSize = Math.max(pageSize, SPINE_GLOBAL_LIST_PAGE_SIZE);
    const useGlobalConversationLists = conversationIds.length > SPINE_GLOBAL_LIST_THRESHOLD;

    const perConvMessageLimit =
      typeof options.messageLimit === "number" && Number.isFinite(options.messageLimit)
        ? Math.max(0, Math.floor(options.messageLimit))
        : undefined;

    const loadMessages = async (): Promise<Record<string, unknown>[]> => {
      if (conversationIds.length === 0 || perConvMessageLimit === 0) return [];
      let allRawMessages: Record<string, unknown>[];
      if (useGlobalConversationLists) {
        const globalMessages = await listSpineCollectionPaginated<Record<string, unknown>>(client, "message", {
          pageSize: globalPageSize,
          signal: options.signal,
        });
        const filtered = globalMessages.filter(
          (raw) =>
            isPlainRecord(raw)
            && typeof raw.conversationId === "string"
            && conversationIdSet.has(raw.conversationId),
        );
        if (perConvMessageLimit !== undefined) {
          const perConvCap = perConvMessageLimit;
          const byConv = new Map<string, Record<string, unknown>[]>();
          for (const raw of filtered) {
            const convId = raw.conversationId as string;
            const bucket = byConv.get(convId) ?? [];
            bucket.push(raw);
            byConv.set(convId, bucket);
          }
          allRawMessages = [];
          for (const bucket of byConv.values()) {
            bucket.sort((left, right) => {
              const leftSeq = typeof left.seq === "number" && Number.isFinite(left.seq) ? left.seq : 0;
              const rightSeq = typeof right.seq === "number" && Number.isFinite(right.seq) ? right.seq : 0;
              if (rightSeq !== leftSeq) return rightSeq - leftSeq;
              const leftAt = typeof left.createdAt === "number" && Number.isFinite(left.createdAt) ? left.createdAt : 0;
              const rightAt = typeof right.createdAt === "number" && Number.isFinite(right.createdAt) ? right.createdAt : 0;
              return rightAt - leftAt;
            });
            allRawMessages.push(...bucket.slice(0, perConvCap));
          }
        } else {
          allRawMessages = filtered;
        }
      } else {
        const perConvMessageBuckets = await mapWithConcurrency(
          conversationIds,
          SPINE_FANOUT_CONCURRENCY,
          (conversationId) =>
            listSpineCollectionPaginated<Record<string, unknown>>(client, "message", {
              filter: { conversationId },
              pageSize,
              maxItems: options.messageLimit,
              signal: options.signal,
            }),
        );
        allRawMessages = perConvMessageBuckets.flat();
      }
      return allRawMessages.filter((raw) => {
        if (sinceCutoff === null || !isPlainRecord(raw)) return true;
        return typeof raw.createdAt === "number" && raw.createdAt >= sinceCutoff;
      });
    };

    const loadConversationInvocations = async (): Promise<Record<string, InvocationRequest>> => {
      const result: Record<string, InvocationRequest> = {};
      if (scope !== "conversations") {
        for (const raw of rawDefaultInvocations) {
          if (!isPlainRecord(raw)) continue;
          const invocation = normalizeInvocationRecord(raw);
          if (invocation) result[invocation.id] = invocation;
        }
        return result;
      }
      if (conversationIds.length === 0) return result;
      if (useGlobalConversationLists) {
        const globalInvocations = await listSpineCollectionPaginated<Record<string, unknown>>(client, "invocation", {
          pageSize: globalPageSize,
          signal: options.signal,
        });
        const activeFlightInvocationIds = new Set(
          Object.values(flights)
            .filter((flight) => ACTIVE_FLIGHT_STATE_SET.has(flight.state) && flight.invocationId)
            .map((flight) => flight.invocationId),
        );
        const byConv = new Map<string, InvocationRequest[]>();
        for (const raw of globalInvocations) {
          if (!isPlainRecord(raw)) continue;
          const invocation = normalizeInvocationRecord(raw);
          if (!invocation) continue;
          if (activeFlightInvocationIds.has(invocation.id)) {
            result[invocation.id] = invocation;
          }
          if (!invocation.conversationId || !conversationIdSet.has(invocation.conversationId)) continue;
          const bucket = byConv.get(invocation.conversationId) ?? [];
          bucket.push(invocation);
          byConv.set(invocation.conversationId, bucket);
        }
        for (const bucket of byConv.values()) {
          bucket.sort((left, right) => {
            if (right.createdAt !== left.createdAt) return right.createdAt - left.createdAt;
            return Buffer.compare(Buffer.from(right.id, "utf8"), Buffer.from(left.id, "utf8"));
          });
          for (const invocation of bucket.slice(0, CONVERSATIONS_SCOPE_INVOCATIONS_PER_CONV)) {
            result[invocation.id] = invocation;
          }
        }
      } else {
        // Match queryRuntimeRegistrySnapshot({ scope: "conversations" }) exactly:
        // fetch the newest 12 invocations per conversation via indexed conversationId filter
        // so quiet conversations are never starved by noisy ones.
        const perConvInvocationBuckets = await mapWithConcurrency(
          conversationIds,
          SPINE_FANOUT_CONCURRENCY,
          (conversationId) =>
            listSpineCollectionPaginated<Record<string, unknown>>(client, "invocation", {
              filter: { conversationId },
              pageSize: CONVERSATIONS_SCOPE_INVOCATIONS_PER_CONV,
              maxItems: CONVERSATIONS_SCOPE_INVOCATIONS_PER_CONV,
              signal: options.signal,
            }),
        );
        for (const bucket of perConvInvocationBuckets) {
          for (const raw of bucket) {
            if (!isPlainRecord(raw)) continue;
            const invocation = normalizeInvocationRecord(raw);
            if (invocation) result[invocation.id] = invocation;
          }
        }
      }
      return result;
    };

    const [rawMessages, invocations] = await Promise.all([
      loadMessages(),
      loadConversationInvocations(),
    ]);

    // Hydrate refOnly messages (64 KiB .. 2 MiB) with bounded concurrency so large bodies
    // match legacy parity without exhausting UDS sockets. Fail closed on hydration errors
    // (including 404 or mismatched record.id) rather than returning body: "".
    const refOnlyIndices: number[] = [];
    for (let i = 0; i < rawMessages.length; i += 1) {
      const raw = rawMessages[i];
      if (
        isPlainRecord(raw)
        && raw.body === null
        && typeof raw.id === "string"
        && raw.id.trim().length > 0
        && isPlainRecord(raw.bodyRef)
        && raw.bodyRef.refOnly === true
      ) {
        const refBytes =
          typeof raw.bodyRef.bytes === "number" && Number.isFinite(raw.bodyRef.bytes)
            ? raw.bodyRef.bytes
            : typeof raw.bodyBytes === "number" && Number.isFinite(raw.bodyBytes)
              ? raw.bodyBytes
              : 0;
        if (refBytes <= MAX_SPINE_HYDRATE_MESSAGE_BYTES) {
          refOnlyIndices.push(i);
        }
      }
    }
    const hydratedMessages = [...rawMessages];
    await mapWithConcurrency(refOnlyIndices, SPINE_FANOUT_CONCURRENCY, async (idx) => {
      const raw = rawMessages[idx] as Record<string, unknown>;
      const msgId = raw.id as string;
      try {
        const point = await client.get<Record<string, unknown>>("message", msgId, {
          hydrate: true,
          ...(options.signal ? { signal: options.signal } : {}),
        });
        if (!isPlainRecord(point.record) || typeof point.record.body !== "string") {
          throw new SpineTransportError(
            `Spine failed to hydrate refOnly message "${msgId}": response missing string body`,
            { code: "message_hydrate_failed", meta: point.meta, retryable: false },
          );
        }
        if (point.record.id !== msgId) {
          throw new SpineTransportError(
            `Spine hydration for message "${msgId}" returned mismatched id "${String(point.record.id ?? "")}"`,
            { code: "message_hydrate_id_mismatch", meta: point.meta, retryable: false },
          );
        }
        hydratedMessages[idx] = { ...raw, body: point.record.body };
      } catch (error) {
        if (error instanceof SpineError && error.status === 404) {
          throw new SpineTransportError(
            `Spine failed to hydrate refOnly message "${msgId}": ${error.message}`,
            { code: "message_hydrate_failed", meta: error.meta, retryable: false, cause: error },
          );
        }
        throw error;
      }
    });

    const messages: Record<string, MessageRecord> = {};
    for (const raw of hydratedMessages) {
      if (!isPlainRecord(raw)) continue;
      const message = normalizeMessageRecord(raw);
      if (message) messages[message.id] = message;
    }

    // Backfill invocations referenced by active flights that fell outside the fetched window.
    // Fail closed on 404 or mismatched record.id rather than silently dropping a live active flight.
    const missingActiveInvocationIds = new Set<string>();
    for (const flight of Object.values(flights)) {
      if (
        ACTIVE_FLIGHT_STATE_SET.has(flight.state)
        && flight.invocationId
        && !Object.hasOwn(invocations, flight.invocationId)
      ) {
        missingActiveInvocationIds.add(flight.invocationId);
      }
    }
    if (missingActiveInvocationIds.size > 0) {
      const backfilled = await mapWithConcurrency(
        [...missingActiveInvocationIds],
        SPINE_FANOUT_CONCURRENCY,
        async (invId) => {
          try {
            const point = await client.get<Record<string, unknown>>("invocation", invId, {
              ...(options.signal ? { signal: options.signal } : {}),
            });
            const normalized = isPlainRecord(point.record) ? normalizeInvocationRecord(point.record) : null;
            if (!normalized) {
              throw new SpineTransportError(
                `Spine failed to backfill active-flight invocation "${invId}": malformed invocation payload`,
                { code: "invocation_backfill_failed", meta: point.meta, retryable: false },
              );
            }
            if (normalized.id !== invId) {
              throw new SpineTransportError(
                `Spine backfill for invocation "${invId}" returned mismatched id "${normalized.id}"`,
                { code: "invocation_backfill_id_mismatch", meta: point.meta, retryable: false },
              );
            }
            return normalized;
          } catch (error) {
            if (error instanceof SpineError && error.status === 404) {
              throw new SpineTransportError(
                `Spine missing invocation "${invId}" referenced by active flight: ${error.message}`,
                { code: "invocation_backfill_failed", meta: error.meta, retryable: false, cause: error },
              );
            }
            throw error;
          }
        },
      );
      for (const invocation of backfilled) {
        invocations[invocation.id] = invocation;
      }
    }

    // In conversations scope, fetch flights for every selected conversation invocation so
    // completed flights on quiet conversations are retained too (global list when > 16
    // selected invocations; bounded-concurrency per-invocation queries when <= 16).
    if (scope === "conversations") {
      const selectedInvocationIds = Object.keys(invocations);
      if (selectedInvocationIds.length > SPINE_GLOBAL_LIST_THRESHOLD) {
        const selectedInvocationIdSet = new Set(selectedInvocationIds);
        const globalFlights = await listSpineCollectionPaginated<Record<string, unknown>>(client, "flight", {
          pageSize: globalPageSize,
          signal: options.signal,
        });
        for (const raw of globalFlights) {
          if (!isPlainRecord(raw)) continue;
          const flight = normalizeFlightRecord(raw);
          if (flight && selectedInvocationIdSet.has(flight.invocationId)) {
            flights[flight.id] = flight;
          }
        }
      } else if (selectedInvocationIds.length > 0) {
        const flightBuckets = await mapWithConcurrency(
          selectedInvocationIds,
          SPINE_FANOUT_CONCURRENCY,
          (invocationId) =>
            listSpineCollectionPaginated<Record<string, unknown>>(client, "flight", {
              filter: { invocationId },
              pageSize,
              signal: options.signal,
            }),
        );
        for (const bucket of flightBuckets) {
          for (const raw of bucket) {
            if (!isPlainRecord(raw)) continue;
            const flight = normalizeFlightRecord(raw);
            if (flight) flights[flight.id] = flight;
          }
        }
      }
    }

    const rawSnapshot = createRuntimeRegistrySnapshot({
      nodes,
      actors,
      agents,
      endpoints,
      conversations,
      readCursors,
      flights,
      messages,
      invocations,
    });
    snapshot = scope === "conversations"
      ? queryRuntimeRegistrySnapshot(rawSnapshot, { scope: "conversations" })
      : rawSnapshot;
  }

  return {
    baseUrl: options.baseUrl ?? client.transport.baseUrl ?? "",
    node: localNode,
    snapshot,
    head,
  };
}

/** Who sent each message and when, and what each agent was asked. Message bodies are not read. */
export async function loadSpineAgentHistory(
  client: SpineClient,
  options: { signal?: AbortSignal } = {},
): Promise<Pick<RuntimeRegistrySnapshot, "messages" | "invocations">> {
  const [rawMessages, rawInvocations] = await Promise.all([
    listSpineCollectionPaginated<Record<string, unknown>>(client, "message", {
      pageSize: SPINE_GLOBAL_LIST_PAGE_SIZE,
      signal: options.signal,
    }),
    listSpineCollectionPaginated<Record<string, unknown>>(client, "invocation", {
      pageSize: SPINE_GLOBAL_LIST_PAGE_SIZE,
      signal: options.signal,
    }),
  ]);
  const messages: Record<string, MessageRecord> = {};
  for (const raw of rawMessages) {
    const message = isPlainRecord(raw) ? normalizeMessageRecord(raw) : null;
    if (message) messages[message.id] = message;
  }
  const invocations: Record<string, InvocationRequest> = {};
  for (const raw of rawInvocations) {
    const invocation = isPlainRecord(raw) ? normalizeInvocationRecord(raw) : null;
    if (invocation) invocations[invocation.id] = invocation;
  }
  return { messages, invocations };
}

export async function loadSpineLiveSessionContext(
  client: SpineClient,
  options: { signal?: AbortSignal; pageSize?: number } = {},
): Promise<{
  nodeId: string;
  endpoints: Record<string, AgentEndpoint>;
  flights: Record<string, FlightRecord>;
}> {
  const pageSize = clampPositiveInt(options.pageSize, DEFAULT_SPINE_PAGE_SIZE, 1000);
  const [headRes, rawEndpoints, ...activeFlightBuckets] = await Promise.all([
    client.head({ signal: options.signal }),
    listSpineCollectionPaginated<Record<string, unknown>>(client, "endpoint", {
      pageSize,
      signal: options.signal,
    }),
    ...ACTIVE_FLIGHT_STATES.map((state) =>
      listSpineCollectionPaginated<Record<string, unknown>>(client, "flight", {
        filter: { state },
        pageSize,
        signal: options.signal,
      }),
    ),
  ]);

  const nodeId = headRes.head.nodeId?.trim();
  if (!nodeId) {
    throw new SpineTransportError("Spine /v1/head returned no nodeId", {
      meta: headRes.meta,
      retryable: false,
    });
  }

  const endpoints: Record<string, AgentEndpoint> = {};
  for (const raw of rawEndpoints) {
    if (!isPlainRecord(raw)) continue;
    const ep = normalizeEndpointRecord(raw);
    if (ep) endpoints[ep.id] = ep;
  }

  const flights: Record<string, FlightRecord> = {};
  for (const bucket of activeFlightBuckets) {
    for (const raw of bucket) {
      if (!isPlainRecord(raw)) continue;
      const flight = normalizeFlightRecord(raw);
      if (flight) flights[flight.id] = flight;
    }
  }

  return { nodeId, endpoints, flights };
}

async function getSpineRecordIfExists(
  client: SpineClient,
  collection: SpineCollection,
  id: string,
  options: { hydrate?: boolean; signal?: AbortSignal } = {},
): Promise<Record<string, unknown> | null> {
  try {
    const response = await client.get<Record<string, unknown>>(collection, id, {
      ...(options.hydrate ? { hydrate: true } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return isPlainRecord(response.record) ? response.record : null;
  } catch (error) {
    if (error instanceof SpineError && error.status === 404 && hasSpineProvenance(error)) {
      return null;
    }
    throw error;
  }
}

export type TargetedSpineWorkSnapshotResult = {
  found: boolean;
  snapshot: RuntimeRegistrySnapshot;
};

/**
 * Point-lookup a single work handle (`flt-*`, `inv-*`, `msg-*`, `session-*`, or
 * an exact unprefixed flight/invocation ID) via indexed Spine point GETs and
 * filtered lists instead of paging the entire runtime snapshot.
 *
 * Returns `{ found: false }` when the handle requires a full-snapshot scan
 * (such as `ref:<binding>`, an 8-character suffix, or an unmatched id).
 * Propagates all non-404 Spine errors fail-closed.
 */
export async function loadSpineTargetedWorkSnapshot(
  client: SpineClient,
  rawRef: string,
  options: { signal?: AbortSignal } = {},
): Promise<TargetedSpineWorkSnapshotResult> {
  const trimmed = rawRef.trim();
  if (!trimmed || trimmed.startsWith("ref:")) {
    return { found: false, snapshot: createRuntimeRegistrySnapshot() };
  }

  const flights: Record<string, FlightRecord> = {};
  const invocations: Record<string, InvocationRequest> = {};
  const endpoints: Record<string, AgentEndpoint> = {};
  const messages: Record<string, MessageRecord> = {};

  const hydrateFlightDependencies = async (): Promise<void> => {
    const missingInvocationIds = new Set<string>();
    const targetActorIds = new Set<string>();
    const replyMessageIds = new Set<string>();

    for (const flight of Object.values(flights)) {
      if (flight.invocationId && !Object.hasOwn(invocations, flight.invocationId)) {
        missingInvocationIds.add(flight.invocationId);
      }
      if (flight.targetAgentId) targetActorIds.add(flight.targetAgentId);
      const replyId = typeof flight.metadata?.replyMessageId === "string" ? flight.metadata.replyMessageId.trim() : "";
      if (!flight.output && replyId && !Object.hasOwn(messages, replyId)) {
        replyMessageIds.add(replyId);
      }
    }
    for (const invocation of Object.values(invocations)) {
      if (invocation.targetAgentId) targetActorIds.add(invocation.targetAgentId);
    }

    await Promise.all([
      mapWithConcurrency([...missingInvocationIds], SPINE_FANOUT_CONCURRENCY, async (invId) => {
        const raw = await getSpineRecordIfExists(client, "invocation", invId, { signal: options.signal });
        if (!raw) return;
        const normalized = normalizeInvocationRecord(raw);
        if (normalized) {
          invocations[normalized.id] = normalized;
          if (normalized.targetAgentId) targetActorIds.add(normalized.targetAgentId);
        }
      }),
      mapWithConcurrency([...replyMessageIds], SPINE_FANOUT_CONCURRENCY, async (msgId) => {
        const raw = await getSpineRecordIfExists(client, "message", msgId, { hydrate: true, signal: options.signal });
        if (!raw) return;
        const normalized = normalizeMessageRecord(raw);
        if (normalized) messages[normalized.id] = normalized;
      }),
    ]);

    await mapWithConcurrency([...targetActorIds], SPINE_FANOUT_CONCURRENCY, async (actorId) => {
      const rawEndpoints = await listSpineCollectionPaginated<Record<string, unknown>>(client, "endpoint", {
        filter: { actorId },
        pageSize: DEFAULT_SPINE_PAGE_SIZE,
        signal: options.signal,
      });
      for (const raw of rawEndpoints) {
        if (!isPlainRecord(raw)) continue;
        const endpoint = normalizeEndpointRecord(raw);
        if (endpoint) endpoints[endpoint.id] = endpoint;
      }
    });
  };

  const addFlightFromRaw = (raw: Record<string, unknown> | null): boolean => {
    if (!raw) return false;
    const normalized = normalizeFlightRecord(raw);
    if (!normalized) return false;
    flights[normalized.id] = normalized;
    return true;
  };

  const addInvocationAndFlights = async (raw: Record<string, unknown> | null): Promise<boolean> => {
    if (!raw) return false;
    const normalized = normalizeInvocationRecord(raw);
    if (!normalized) return false;
    invocations[normalized.id] = normalized;
    const rawFlights = await listSpineCollectionPaginated<Record<string, unknown>>(client, "flight", {
      filter: { invocationId: normalized.id },
      pageSize: DEFAULT_SPINE_PAGE_SIZE,
      signal: options.signal,
    });
    for (const candidate of rawFlights) {
      if (isPlainRecord(candidate)) addFlightFromRaw(candidate);
    }
    return true;
  };

  let found = false;

  if (trimmed.startsWith("flt-")) {
    found = addFlightFromRaw(await getSpineRecordIfExists(client, "flight", trimmed, { signal: options.signal }));
  } else if (trimmed.startsWith("inv-")) {
    found = await addInvocationAndFlights(await getSpineRecordIfExists(client, "invocation", trimmed, { signal: options.signal }));
  } else if (trimmed.startsWith("msg-")) {
    const rawMessage = await getSpineRecordIfExists(client, "message", trimmed, { hydrate: true, signal: options.signal });
    const message = rawMessage ? normalizeMessageRecord(rawMessage) : null;
    if (message) {
      messages[message.id] = message;
      const metaInvId = typeof message.metadata?.invocationId === "string" ? message.metadata.invocationId.trim() : "";
      if (metaInvId) {
        found = await addInvocationAndFlights(await getSpineRecordIfExists(client, "invocation", metaInvId, { signal: options.signal }));
      }
      if (!found && message.conversationId) {
        const convInvocations = await listSpineCollectionPaginated<Record<string, unknown>>(client, "invocation", {
          filter: { conversationId: message.conversationId },
          pageSize: DEFAULT_SPINE_PAGE_SIZE,
          signal: options.signal,
        });
        for (const rawInv of convInvocations) {
          if (!isPlainRecord(rawInv)) continue;
          const inv = normalizeInvocationRecord(rawInv);
          if (inv && inv.messageId === message.id) {
            found = await addInvocationAndFlights(rawInv);
            break;
          }
        }
      }
      const signalValue = message.metadata?.operatorSignal;
      if (signalValue && typeof signalValue === "object" && !Array.isArray(signalValue)
        && (signalValue as Record<string, unknown>).kind === "need") {
        found = true;
        if (message.conversationId) {
          const convMessages = await listSpineCollectionPaginated<Record<string, unknown>>(client, "message", {
            filter: { conversationId: message.conversationId },
            pageSize: DEFAULT_SPINE_PAGE_SIZE,
            signal: options.signal,
          });
          for (const rawCandidate of convMessages) {
            if (!isPlainRecord(rawCandidate)) continue;
            const candidate = normalizeMessageRecord(rawCandidate);
            if (candidate && candidate.id !== message.id) {
              messages[candidate.id] = candidate;
            }
          }
        }
      }
    }
  } else if (trimmed.startsWith("session-")) {
    // Session handles also match indirect invocation targetSessionId and flight
    // session traces, and active flights may sit beyond any bounded page. Leave
    // session handles to full-snapshot resolution so indirect active work is
    // never hidden by an older direct flight.
    return { found: false, snapshot: createRuntimeRegistrySnapshot() };
  } else {
    const [rawFlight, rawInvocation] = await Promise.all([
      getSpineRecordIfExists(client, "flight", trimmed, { signal: options.signal }),
      getSpineRecordIfExists(client, "invocation", trimmed, { signal: options.signal }),
    ]);
    if (addFlightFromRaw(rawFlight)) found = true;
    if (await addInvocationAndFlights(rawInvocation)) found = true;
  }

  if (!found) {
    return { found: false, snapshot: createRuntimeRegistrySnapshot() };
  }

  await hydrateFlightDependencies();
  return {
    found: true,
    snapshot: createRuntimeRegistrySnapshot({
      flights,
      invocations,
      endpoints,
      messages,
    }),
  };
}

/* ── Spine Flight Wait (Point GET + SSE Push, 0 /v1/snapshot) ── */

export type SpineResyncBackoffInfo = {
  attempt: number;
  delayMs: number;
  reason: "cursor_expired" | "store_epoch_mismatch" | "stream_eof" | "network_error";
};

export type WaitForSpineFlightOptions = {
  timeoutSeconds?: number;
  pollIntervalMs?: number;
  signal?: AbortSignal;
  invocationId?: string;
  exactFlight?: boolean;
  waitUntil?: "acknowledged" | "completed";
  useStream?: boolean;
  onHandoff?: (event: ScoutFlightHandoffEvent<ScoutFlightRecord>) => void;
  onUpdate?: (flight: ScoutFlightRecord, detail: string) => void;
  onResyncBackoff?: (info: SpineResyncBackoffInfo) => void;
};

function isTerminalFlightState(state: string | null | undefined): boolean {
  return state === "completed" || state === "failed" || state === "cancelled";
}

function isAcknowledgedFlightState(state: string | null | undefined): boolean {
  return state === "running" || state === "waiting" || state === "completed";
}

function supersededReplacementFlightId(flight: ScoutFlightRecord): string | null {
  const replacement = flight.metadata?.supersededByFlightId;
  return typeof replacement === "string" && replacement.length > 0 && replacement !== flight.id
    ? replacement
    : null;
}

function toAbortError(reason: unknown, fallback?: unknown): Error {
  if (reason instanceof Error) return reason;
  if (fallback instanceof Error && (fallback.name === "AbortError" || fallback.name === "TimeoutError")) {
    return fallback;
  }
  return Object.assign(new Error("Operation aborted"), { name: "AbortError" });
}

function isAbortLikeError(error: unknown): boolean {
  return (
    (error instanceof SpineTransportError && (error.aborted || error.timedOut))
    || (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError"))
  );
}

function createDeadlineLinkedSignal(
  externalSignal: AbortSignal | undefined,
  remainingMs: number | null,
): { signal: AbortSignal; timedOut: () => boolean; cleanup: () => void } {
  const controller = new AbortController();
  let didTimeout = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  if (remainingMs !== null && !controller.signal.aborted) {
    timer = setTimeout(() => {
      didTimeout = true;
      controller.abort(Object.assign(new Error("Spine flight wait deadline exceeded"), { name: "TimeoutError" }));
    }, Math.max(1, remainingMs));
  }

  return {
    signal: controller.signal,
    timedOut: () => didTimeout,
    cleanup: () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      externalSignal?.removeEventListener("abort", onExternalAbort);
    },
  };
}

async function sleepWithDeadline(
  ms: number,
  externalSignal: AbortSignal | undefined,
  deadline: number | null,
  makeTimeoutError: () => ScoutFlightWaitError<ScoutFlightRecord>,
): Promise<void> {
  if (externalSignal?.aborted) {
    throw toAbortError(externalSignal.reason);
  }
  if (deadline !== null && Date.now() >= deadline) {
    throw makeTimeoutError();
  }
  const budget = deadline === null ? ms : Math.min(ms, Math.max(0, deadline - Date.now()));
  if (budget <= 0) {
    if (deadline !== null && Date.now() >= deadline) {
      throw makeTimeoutError();
    }
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(toAbortError(externalSignal?.reason));
    };
    const timer = setTimeout(() => {
      externalSignal?.removeEventListener("abort", onAbort);
      resolve();
    }, budget);
    externalSignal?.addEventListener("abort", onAbort, { once: true });
  });

  if (externalSignal?.aborted) {
    throw toAbortError(externalSignal.reason);
  }
  if (deadline !== null && Date.now() >= deadline) {
    throw makeTimeoutError();
  }
}

function readRawFlightGeneration(raw: unknown): number {
  if (!isPlainRecord(raw)) return 0;
  return typeof raw.generation === "number" && Number.isFinite(raw.generation)
    ? raw.generation
    : 0;
}

function parseSpineFlightOrThrow(
  raw: unknown,
  label: string,
  meta?: { seq: number | null; store: string | null },
): { flight: ScoutFlightRecord; generation: number } {
  if (!isPlainRecord(raw)) {
    throw new SpineTransportError(`Spine ${label} returned malformed flight payload`, {
      meta,
      retryable: false,
    });
  }
  const normalized = normalizeFlightRecord(raw);
  if (!normalized) {
    throw new SpineTransportError(`Spine ${label} returned flight missing id`, {
      meta,
      retryable: false,
    });
  }
  return { flight: normalized, generation: readRawFlightGeneration(raw) };
}

/**
 * Waits for a flight to reach terminal (or acknowledged) state using Spine
 * point GET (`GET /v1/flight/:id`) + SSE change push (`GET /v1/changes/stream`).
 *
 * Honors a single shared `deadline` and caller `AbortSignal` across Spine reads
 * and `409`/`410` exponential resync backoff (`100ms → 200ms → 400ms → 1000ms`).
 */
export async function waitForSpineFlight(
  client: SpineClient,
  flightId: string,
  options: WaitForSpineFlightOptions = {},
): Promise<ScoutFlightRecord> {
  const exactFlight = options.exactFlight === true;
  const expectedInvocationId = options.invocationId?.trim() || undefined;
  const deadline =
    typeof options.timeoutSeconds === "number"
    && Number.isFinite(options.timeoutSeconds)
    && options.timeoutSeconds > 0
      ? Date.now() + options.timeoutSeconds * 1000
      : null;

  const remainingMs = (): number | null => (
    deadline === null ? null : Math.max(0, deadline - Date.now())
  );
  const deadlineExceeded = (): boolean => deadline !== null && Date.now() >= deadline;

  const startedWithInvocationId = !exactFlight && flightId.startsWith("inv-");
  let trackedInvocationId = expectedInvocationId ?? (startedWithInvocationId ? flightId : undefined);
  let currentFlightId = startedWithInvocationId ? "" : flightId;
  let trackedGeneration = 0;
  let hasObservedGeneration = false;
  let observedGenerationFloor = 0;
  const supersededAtGeneration = new Map<string, number>();
  let awaitedReplacement: { flightId: string; generation: number; chainIds: Set<string> } | null = null;
  let hasTrackedFlight = false;
  let handedOffFromFlightId: string | undefined;

  const recordObservedGeneration = (generation: number): void => {
    if (!hasObservedGeneration) {
      hasObservedGeneration = true;
      observedGenerationFloor = generation;
    } else if (generation > observedGenerationFloor) {
      observedGenerationFloor = generation;
    }
    if (awaitedReplacement && generation > awaitedReplacement.generation) {
      awaitedReplacement = null;
    }
  };

  const isFlightSupersededAt = (id: string, generation: number): boolean => {
    const supGen = supersededAtGeneration.get(id);
    return supGen !== undefined && supGen >= generation;
  };

  const recordFlightSupersededAt = (id: string, generation: number): void => {
    if (hasObservedGeneration && generation < observedGenerationFloor) {
      return;
    }
    if (hasTrackedFlight && generation < trackedGeneration) {
      return;
    }
    const existing = supersededAtGeneration.get(id);
    if (existing === undefined || generation > existing) {
      supersededAtGeneration.set(id, generation);
    }
  };

  const isCurrentFlightSuperseded = (): boolean => (
    Boolean(currentFlightId && isFlightSupersededAt(currentFlightId, trackedGeneration))
    || Boolean(lastFlight && supersededReplacementFlightId(lastFlight) !== null)
  );
  let lastFlight: ScoutFlightRecord | null = null;
  let lastFlightId = "";
  let lastState = "";
  let lastSummary = "";
  let consecutiveResyncs = 0;
  let consecutiveSnapshotExhaustions = 0;
  const SNAPSHOT_EXHAUSTION_BACKOFF_MS = [25, 50, 100, 250] as const;

  const sleepSnapshotExhaustionBackoff = async (): Promise<void> => {
    const delayMs = SNAPSHOT_EXHAUSTION_BACKOFF_MS[
      Math.min(consecutiveSnapshotExhaustions, SNAPSHOT_EXHAUSTION_BACKOFF_MS.length - 1)
    ]!;
    consecutiveSnapshotExhaustions += 1;
    await sleepWithDeadline(delayMs, options.signal, deadline, makeTimeoutError);
  };

  const makeTimeoutError = (): ScoutFlightWaitError<ScoutFlightRecord> => {
    const reportedFlightId = lastFlight?.id || currentFlightId || flightId;
    return new ScoutFlightWaitError<ScoutFlightRecord>({
      kind: "timeout",
      message: `Timed out waiting for flight ${reportedFlightId}.`,
      flightId: reportedFlightId,
      originalFlightId: flightId,
      invocationId: lastFlight?.invocationId || trackedInvocationId,
      flight: lastFlight,
      handedOffFromFlightId,
    });
  };

  const makeUnavailableError = (): ScoutFlightWaitError<ScoutFlightRecord> => {
    const missingId = currentFlightId || flightId;
    return new ScoutFlightWaitError<ScoutFlightRecord>({
      kind: "unavailable",
      message: `Flight ${missingId} is no longer available.`,
      flightId: missingId,
      originalFlightId: flightId,
      invocationId: trackedInvocationId,
      flight: null,
      handedOffFromFlightId,
    });
  };

  const runWithBudget = async <T>(
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> => {
    if (options.signal?.aborted) {
      throw toAbortError(options.signal.reason);
    }
    const rem = remainingMs();
    if (rem !== null && rem <= 0) {
      throw makeTimeoutError();
    }
    const linked = createDeadlineLinkedSignal(options.signal, rem);
    try {
      return await fn(linked.signal);
    } catch (error) {
      if (options.signal?.aborted) {
        throw toAbortError(options.signal.reason, error);
      }
      if (linked.timedOut() || (isAbortLikeError(error) && deadlineExceeded())) {
        throw makeTimeoutError();
      }
      throw error;
    } finally {
      linked.cleanup();
    }
  };

  const canAdoptReplacementFlight = (
    candidate: ScoutFlightRecord,
    candidateGeneration: number,
    explicitlySuperseded = false,
  ): boolean => {
    if (hasObservedGeneration && candidateGeneration < observedGenerationFloor) {
      return false;
    }
    if (hasTrackedFlight && candidateGeneration < trackedGeneration) {
      return false;
    }
    if (!exactFlight && isFlightSupersededAt(candidate.id, candidateGeneration)) {
      return false;
    }
    if (!exactFlight && awaitedReplacement && candidateGeneration <= awaitedReplacement.generation) {
      if (candidate.id !== awaitedReplacement.flightId) {
        return false;
      }
    }
    if (!hasTrackedFlight || candidate.id === currentFlightId) {
      return true;
    }
    if (exactFlight) {
      return false;
    }
    if (candidateGeneration > trackedGeneration) {
      return true;
    }
    // Equal generation: allow handoff when the current flight was explicitly
    // superseded (either on the incoming event, recorded in supersededAtGeneration,
    // or already recorded on lastFlight), or when both flights have unset default generation 0.
    if (explicitlySuperseded || isCurrentFlightSuperseded()) {
      return true;
    }
    return trackedGeneration === 0;
  };

  const evaluateFlight = (
    flight: ScoutFlightRecord,
    generation = trackedGeneration,
  ): ScoutFlightRecord | null => {
    lastFlight = flight;
    if (flight.invocationId && !trackedInvocationId) {
      trackedInvocationId = flight.invocationId;
    }

    let handoffFrom: string | null = null;
    if (!exactFlight) {
      if (!currentFlightId) {
        currentFlightId = flight.id;
      } else if (flight.id !== currentFlightId) {
        handoffFrom = currentFlightId;
        currentFlightId = flight.id;
        handedOffFromFlightId ??= handoffFrom;
        if (trackedInvocationId) {
          options.onHandoff?.({
            invocationId: trackedInvocationId,
            fromFlightId: handoffFrom,
            toFlightId: flight.id,
            flight,
          });
        }
      }
    }
    recordObservedGeneration(generation);
    if (
      awaitedReplacement
      && (generation > awaitedReplacement.generation || flight.id === awaitedReplacement.flightId)
    ) {
      awaitedReplacement = null;
    }
    if (!hasTrackedFlight) {
      hasTrackedFlight = true;
      trackedGeneration = generation;
    } else {
      trackedGeneration = Math.max(trackedGeneration, generation);
    }

    if (
      flight.id !== lastFlightId
      || flight.state !== lastState
      || (flight.summary ?? "") !== lastSummary
    ) {
      const baseDetail = [flight.state, flight.summary].filter(Boolean).join(" - ");
      const detail = handoffFrom
        ? `handoff ${handoffFrom} -> ${flight.id}${baseDetail ? ` (${baseDetail})` : ""}`
        : baseDetail;
      if (detail) {
        options.onUpdate?.(flight, detail);
      }
      lastFlightId = flight.id;
      lastState = flight.state;
      lastSummary = flight.summary ?? "";
    }

    if (options.waitUntil === "acknowledged" && isAcknowledgedFlightState(flight.state)) {
      return flight;
    }
    if (flight.state === "completed") {
      return flight;
    }
    if (flight.state === "failed" || flight.state === "cancelled") {
      throw new ScoutFlightWaitError<ScoutFlightRecord>({
        kind: "terminal_failure",
        message: flight.error || flight.summary || `Flight ${flight.id} failed.`,
        flightId: flight.id,
        originalFlightId: flightId,
        invocationId: flight.invocationId || trackedInvocationId,
        flight,
        handedOffFromFlightId,
      });
    }
    return null;
  };

  const MAX_INVOCATION_FLIGHT_PAGES = 100;
  const MAX_INVOCATION_SNAPSHOT_RETRIES = 5;

  const findLatestInvocationFlight = async (
    invId: string,
    signal: AbortSignal,
    preferredTarget?: { sourceFlightId?: string; flightId: string; generation: number } | null,
  ): Promise<{
    flight: ScoutFlightRecord | null;
    generation: number;
    sawSuperseded: boolean;
    snapshotExhausted: boolean;
    meta: { seq: number | null; store: string | null };
  }> => {
    let allRawItems: unknown[] = [];
    let initialMeta: { seq: number | null; store: string | null } | null = null;
    let snapshotMeta: { seq: number | null; store: string | null } = { seq: null, store: null };
    let snapshotConsistent = false;

    for (let attempt = 0; attempt < MAX_INVOCATION_SNAPSHOT_RETRIES; attempt += 1) {
      const pageItems: unknown[] = [];
      let before: string | undefined;
      const seenCursors = new Set<string>();
      let firstMeta: { seq: number | null; store: string | null } | null = null;
      let exhausted = false;
      let drifted = false;

      for (let pageIndex = 0; pageIndex < MAX_INVOCATION_FLIGHT_PAGES; pageIndex += 1) {
        const page = await client.list<Record<string, unknown>>(
          "flight",
          { filter: { invocationId: invId }, limit: 20, ...(before ? { before } : {}) },
          { signal },
        );
        if (initialMeta === null) {
          initialMeta = page.meta;
        }
        if (firstMeta === null) {
          firstMeta = page.meta;
        } else if (
          (firstMeta.seq !== null && page.meta.seq !== null && page.meta.seq !== firstMeta.seq)
          || (firstMeta.store !== null && page.meta.store !== null && page.meta.store !== firstMeta.store)
        ) {
          // Concurrent write or store change occurred between page 1 and page N —
          // restart from page 1 so multi-page reconciliation operates on one consistent snapshot.
          drifted = true;
          break;
        }
        for (const item of page.items) {
          pageItems.push(item);
        }
        if (!page.hasMore) {
          exhausted = true;
          break;
        }
        const nextCursor = typeof page.nextBefore === "string" ? page.nextBefore.trim() : "";
        if (!nextCursor || nextCursor === before || seenCursors.has(nextCursor)) {
          throw new SpineTransportError(
            `Spine list("flight", { invocationId: "${invId}" }) returned hasMore=true with invalid or repeating cursor`,
            { meta: page.meta, retryable: false },
          );
        }
        seenCursors.add(nextCursor);
        before = nextCursor;
      }

      if (drifted) {
        continue;
      }
      if (!exhausted) {
        throw new SpineTransportError(
          `Spine list("flight", { invocationId: "${invId}" }) exceeded ${MAX_INVOCATION_FLIGHT_PAGES} pages`,
          { meta: firstMeta ?? initialMeta ?? { seq: null, store: null }, retryable: false },
        );
      }
      allRawItems = pageItems;
      snapshotMeta = firstMeta ?? initialMeta ?? { seq: null, store: null };
      snapshotConsistent = true;
      break;
    }

    if (!snapshotConsistent) {
      // Bounded snapshot retries exhausted under continuous concurrent writes:
      // do NOT settle a torn read, preserve attempt-1 `initialMeta`, and signal
      // the caller to schedule deadline-aware backoff re-reconciliation.
      return {
        flight: null,
        generation: Math.max(observedGenerationFloor, trackedGeneration),
        sawSuperseded: true,
        snapshotExhausted: true,
        meta: initialMeta ?? { seq: null, store: null },
      };
    }

    // Pass 1: parse validated same-invocation records and advance the observed
    // generation floor BEFORE recording any supersessions so below-floor rows
    // can never poison supersededAtGeneration.
    const parsedItems: Array<{
      candidate: ScoutFlightRecord;
      generation: number;
      raw: Record<string, unknown>;
      index: number;
      targetId: string | null;
    }> = [];
    for (let idx = 0; idx < allRawItems.length; idx += 1) {
      const raw = allRawItems[idx];
      if (!isPlainRecord(raw)) continue;
      const candidate = normalizeFlightRecord(raw);
      if (!candidate || candidate.invocationId !== invId) continue;
      const generation = readRawFlightGeneration(raw);
      recordObservedGeneration(generation);
      parsedItems.push({
        candidate,
        generation,
        raw,
        index: idx,
        targetId: supersededReplacementFlightId(candidate),
      });
    }

    const currentFloor = Math.max(observedGenerationFloor, trackedGeneration);
    let sawSuperseded = false;
    const supersededTargets = new Map<string, string>();
    const ranked: Array<{
      flight: ScoutFlightRecord;
      generation: number;
      timestamp: number;
      terminal: boolean;
      index: number;
    }> = [];

    // Pass 2: filter below-floor & superseded flights and collect explicit successor links.
    for (const item of parsedItems) {
      if (item.generation < currentFloor) {
        continue;
      }
      if (item.targetId !== null) {
        recordFlightSupersededAt(item.candidate.id, item.generation);
        supersededTargets.set(item.candidate.id, item.targetId);
        sawSuperseded = true;
        continue;
      }
      if (isFlightSupersededAt(item.candidate.id, item.generation)) {
        sawSuperseded = true;
        continue;
      }
      const timestamp =
        typeof item.candidate.completedAt === "number" && Number.isFinite(item.candidate.completedAt)
          ? item.candidate.completedAt
          : typeof item.raw.updatedAt === "number" && Number.isFinite(item.raw.updatedAt)
            ? item.raw.updatedAt
            : typeof item.candidate.startedAt === "number" && Number.isFinite(item.candidate.startedAt)
              ? item.candidate.startedAt
              : 0;
      ranked.push({
        flight: item.candidate,
        generation: item.generation,
        timestamp,
        terminal: isTerminalFlightState(item.candidate.state),
        index: item.index,
      });
    }

    const followChain = (startId: string, initialId?: string | null): { terminalId: string; chainIds: Set<string> } => {
      let cursorId = startId.trim();
      const chainIds = new Set<string>();
      if (initialId?.trim()) {
        chainIds.add(initialId.trim());
      }
      const visited = new Set<string>();
      while (cursorId && !visited.has(cursorId)) {
        visited.add(cursorId);
        chainIds.add(cursorId);
        const next = supersededTargets.get(cursorId);
        if (!next) {
          return { terminalId: cursorId, chainIds };
        }
        cursorId = next;
      }
      return { terminalId: cursorId, chainIds };
    };

    // Authoritative list supersession mapping overrides any stale pre-list GET target,
    // and obsolete lower-generation targets are discarded once currentFloor advances!
    const sourceId = preferredTarget?.sourceFlightId || currentFlightId;
    const rawExplicitTarget =
      (sourceId && supersededTargets.has(sourceId)
        ? { flightId: supersededTargets.get(sourceId)!, generation: currentFloor }
        : null)
      ?? preferredTarget
      ?? awaitedReplacement;
    const explicitTarget =
      rawExplicitTarget && rawExplicitTarget.generation >= currentFloor
        ? rawExplicitTarget
        : null;

    const preferredIds = new Set<string>();
    let strictEqualGenTarget: { flightId: string; generation: number; chainIds: Set<string> } | null = null;
    if (explicitTarget) {
      const { terminalId: resolvedTargetId, chainIds } = followChain(explicitTarget.flightId, sourceId);
      if (resolvedTargetId) {
        preferredIds.add(resolvedTargetId);
        strictEqualGenTarget = {
          flightId: resolvedTargetId,
          generation: explicitTarget.generation,
          chainIds,
        };
        awaitedReplacement = strictEqualGenTarget;
        sawSuperseded = true;
      }
    } else if (currentFlightId && !isFlightSupersededAt(currentFlightId, currentFloor)) {
      // Prefer the already-adopted / requested flight at equal generation unless
      // superseded so unrelated equal-gen flights with later timestamps cannot displace it.
      preferredIds.add(currentFlightId);
    } else if (!currentFlightId && supersededTargets.size > 0) {
      // Pure invocation-ID wait with no explicit flight-ID successor: soft-prefer
      // forward supersession chain endpoints on equal-generation ties.
      for (const targetId of supersededTargets.values()) {
        const { terminalId: resolved } = followChain(targetId);
        if (resolved) preferredIds.add(resolved);
      }
    }

    if (ranked.length > 0) {
      let candidates = ranked;
      if (strictEqualGenTarget) {
        const maxRankedGen = ranked.reduce((max, item) => Math.max(max, item.generation), -Infinity);
        if (maxRankedGen <= strictEqualGenTarget.generation) {
          // Do NOT substitute an unrelated equal-generation flight while awaiting
          // an explicit uncommitted successor!
          candidates = ranked.filter((item) => preferredIds.has(item.flight.id));
        }
      }
      if (candidates.length > 0) {
        candidates.sort((left, right) => {
          if (right.generation !== left.generation) return right.generation - left.generation;
          const leftPreferred = preferredIds.has(left.flight.id) ? 1 : 0;
          const rightPreferred = preferredIds.has(right.flight.id) ? 1 : 0;
          if (rightPreferred !== leftPreferred) return rightPreferred - leftPreferred;
          if (right.terminal !== left.terminal) return right.terminal ? 1 : -1;
          if (right.timestamp !== left.timestamp) return right.timestamp - left.timestamp;
          return left.index - right.index;
        });
        return {
          flight: candidates[0]!.flight,
          generation: candidates[0]!.generation,
          sawSuperseded,
          snapshotExhausted: false,
          meta: snapshotMeta,
        };
      }
    }
    return {
      flight: null,
      generation: currentFloor,
      sawSuperseded,
      snapshotExhausted: false,
      meta: snapshotMeta,
    };
  };

  const reconcileInvocationFlight = async (
    candidate: ScoutFlightRecord,
    candidateGeneration: number,
    signal: AbortSignal,
    alreadyFromList = false,
  ): Promise<{
    flight: ScoutFlightRecord | null;
    generation: number;
    snapshotExhausted?: boolean;
    meta?: { seq: number | null; store: string | null };
  }> => {
    const invId = trackedInvocationId || candidate.invocationId;
    const belowFloor =
      (hasObservedGeneration && candidateGeneration < observedGenerationFloor)
      || (hasTrackedFlight && candidateGeneration < trackedGeneration);
    const replacementId = !exactFlight && !belowFloor ? supersededReplacementFlightId(candidate) : null;

    if (replacementId !== null) {
      let targetForList: { sourceFlightId?: string; flightId: string; generation: number } | null = null;
      const onAwaitedChain = Boolean(awaitedReplacement && awaitedReplacement.chainIds.has(candidate.id));
      if (!hasTrackedFlight || candidate.id === currentFlightId || candidateGeneration > trackedGeneration || onAwaitedChain) {
        recordObservedGeneration(candidateGeneration);
        recordFlightSupersededAt(candidate.id, candidateGeneration);
        if (!awaitedReplacement || candidateGeneration >= awaitedReplacement.generation) {
          const nextChainIds = new Set<string>(awaitedReplacement?.chainIds);
          nextChainIds.add(candidate.id);
          nextChainIds.add(replacementId);
          awaitedReplacement = { flightId: replacementId, generation: candidateGeneration, chainIds: nextChainIds };
        }
        targetForList = { sourceFlightId: candidate.id, flightId: replacementId, generation: candidateGeneration };
        if (candidate.id === currentFlightId) {
          lastFlight = candidate;
        }
      }
      if (alreadyFromList || !invId) {
        return { flight: null, generation: Math.max(observedGenerationFloor, trackedGeneration) };
      }
      const listed = await findLatestInvocationFlight(invId, signal, targetForList);
      const currentFloor = Math.max(observedGenerationFloor, trackedGeneration);
      if (
        listed.flight
        && (listed.flight.id !== candidate.id || listed.generation > candidateGeneration)
        && listed.flight.invocationId === invId
        && !isFlightSupersededAt(listed.flight.id, listed.generation)
        && listed.generation >= currentFloor
        && canAdoptReplacementFlight(listed.flight, listed.generation, true)
      ) {
        return { flight: listed.flight, generation: listed.generation, meta: listed.meta };
      }
      return {
        flight: null,
        generation: currentFloor,
        snapshotExhausted: listed.snapshotExhausted,
        meta: listed.meta,
      };
    }

    if (!canAdoptReplacementFlight(candidate, candidateGeneration)) {
      if (!exactFlight && !alreadyFromList && invId) {
        const listed = await findLatestInvocationFlight(invId, signal);
        const currentFloor = Math.max(observedGenerationFloor, trackedGeneration);
        if (
          listed.flight
          && listed.flight.invocationId === invId
          && !isFlightSupersededAt(listed.flight.id, listed.generation)
          && listed.generation >= currentFloor
          && canAdoptReplacementFlight(listed.flight, listed.generation, isCurrentFlightSuperseded())
        ) {
          return { flight: listed.flight, generation: listed.generation, meta: listed.meta };
        }
        return {
          flight: null,
          generation: currentFloor,
          snapshotExhausted: listed.snapshotExhausted,
          meta: listed.meta,
        };
      }
      return { flight: null, generation: Math.max(observedGenerationFloor, trackedGeneration) };
    }

    recordObservedGeneration(candidateGeneration);
    if (exactFlight || alreadyFromList || !invId) {
      const currentFloor = Math.max(observedGenerationFloor, trackedGeneration);
      if (candidateGeneration < currentFloor || (!exactFlight && isFlightSupersededAt(candidate.id, candidateGeneration))) {
        return { flight: null, generation: currentFloor };
      }
      return { flight: candidate, generation: candidateGeneration };
    }

    // For non-exact waits with a known invocationId, the indexed invocation list
    // is the single authoritative source of truth — never fall back to an absent
    // or superseded pre-list GET candidate!
    const listed = await findLatestInvocationFlight(invId, signal);
    const currentFloor = Math.max(observedGenerationFloor, trackedGeneration, candidateGeneration);
    if (
      listed.flight
      && listed.flight.invocationId === invId
      && !isFlightSupersededAt(listed.flight.id, listed.generation)
      && listed.generation >= currentFloor
      && (
        listed.flight.id === candidate.id
        || canAdoptReplacementFlight(listed.flight, listed.generation, isCurrentFlightSuperseded())
      )
    ) {
      return { flight: listed.flight, generation: listed.generation, meta: listed.meta };
    }
    return {
      flight: null,
      generation: currentFloor,
      snapshotExhausted: listed.snapshotExhausted,
      meta: listed.meta,
    };
  };

  const explicitPollIntervalMs =
    typeof options.pollIntervalMs === "number"
    && Number.isFinite(options.pollIntervalMs)
    && options.pollIntervalMs > 0
      ? options.pollIntervalMs
      : 250;

  while (true) {
    if (options.signal?.aborted) {
      throw toAbortError(options.signal.reason);
    }
    if (deadlineExceeded()) {
      throw makeTimeoutError();
    }

    // 1. Point GET for the current flight (or invocation list when started with inv-...).
    let fetchedFlight: ScoutFlightRecord | null = null;
    let fetchedGeneration = 0;
    let fetchedFromList = false;
    let stepSnapshotExhausted = false;
    let pointMeta: { seq: number | null; store: string | null } = { seq: null, store: null };

    try {
      if (!currentFlightId && trackedInvocationId) {
        const listed = await runWithBudget((signal) =>
          findLatestInvocationFlight(trackedInvocationId!, signal),
        );
        fetchedFlight = listed.flight;
        fetchedGeneration = listed.generation;
        fetchedFromList = true;
        stepSnapshotExhausted = listed.snapshotExhausted;
        pointMeta = listed.meta;
        if (!fetchedFlight && !listed.sawSuperseded && !listed.snapshotExhausted) {
          throw makeUnavailableError();
        }
      } else {
        const got = await runWithBudget((signal) =>
          client.get<Record<string, unknown>>("flight", currentFlightId, { signal }),
        );
        pointMeta = got.meta;
        const parsed = parseSpineFlightOrThrow(got.record, `GET /v1/flight/${currentFlightId}`, got.meta);
        if (parsed.flight.id !== currentFlightId) {
          throw new SpineTransportError(
            `Spine returned mismatched flight id "${parsed.flight.id}" for requested flight "${currentFlightId}"`,
            { meta: got.meta, retryable: false },
          );
        }
        const requiredInvocationId = expectedInvocationId ?? trackedInvocationId;
        if (requiredInvocationId && parsed.flight.invocationId !== requiredInvocationId) {
          throw new SpineTransportError(
            `Spine flight "${parsed.flight.id}" invocationId "${parsed.flight.invocationId}" does not match expected "${requiredInvocationId}"`,
            { meta: got.meta, retryable: false },
          );
        }
        if (!trackedInvocationId && parsed.flight.invocationId) {
          trackedInvocationId = parsed.flight.invocationId;
        }
        fetchedFlight = parsed.flight;
        fetchedGeneration = parsed.generation;
      }
    } catch (error) {
      if (error instanceof ScoutFlightWaitError) {
        throw error;
      }
      if (options.signal?.aborted) {
        throw toAbortError(options.signal.reason, error);
      }
      if (error instanceof SpineError && error.status === 404) {
        if (!hasSpineProvenance(error)) {
          throw error;
        }
        // Authoritative Spine record-not-found 404 for this flight ID.
        if (!exactFlight && trackedInvocationId) {
          const listed = await runWithBudget((signal) =>
            findLatestInvocationFlight(trackedInvocationId!, signal),
          );
          fetchedFromList = true;
          stepSnapshotExhausted = listed.snapshotExhausted;
          pointMeta = listed.meta;
          if (listed.flight && canAdoptReplacementFlight(listed.flight, listed.generation)) {
            fetchedFlight = listed.flight;
            fetchedGeneration = listed.generation;
          } else if (!listed.sawSuperseded && !listed.snapshotExhausted) {
            throw makeUnavailableError();
          }
        } else {
          throw makeUnavailableError();
        }
      } else {
        throw error;
      }
    }

    if (options.signal?.aborted) {
      throw toAbortError(options.signal.reason);
    }
    if (deadlineExceeded()) {
      throw makeTimeoutError();
    }

    const reconciled = fetchedFlight
      ? await runWithBudget((signal) =>
        reconcileInvocationFlight(fetchedFlight!, fetchedGeneration, signal, fetchedFromList),
      )
      : { flight: null, generation: 0, snapshotExhausted: stepSnapshotExhausted };
    if (reconciled.snapshotExhausted) {
      stepSnapshotExhausted = true;
    }
    if (reconciled.meta && reconciled.meta.seq !== null) {
      pointMeta = reconciled.meta;
    }
    if (stepSnapshotExhausted) {
      await sleepSnapshotExhaustionBackoff();
      continue;
    }
    consecutiveSnapshotExhaustions = 0;
    const authoritative = reconciled.flight;

    if (authoritative) {
      const requiredInvocationId = expectedInvocationId ?? trackedInvocationId;
      if (requiredInvocationId && authoritative.invocationId !== requiredInvocationId) {
        throw new SpineTransportError(
          `Spine flight "${authoritative.id}" invocationId "${authoritative.invocationId}" does not match expected "${requiredInvocationId}"`,
          { meta: pointMeta, retryable: false },
        );
      }
      const settled = evaluateFlight(authoritative, reconciled.generation);
      if (settled) {
        if (options.signal?.aborted) {
          throw toAbortError(options.signal.reason);
        }
        if (deadline !== null && Date.now() > deadline) {
          throw makeTimeoutError();
        }
        return settled;
      }
    }

    if (options.useStream === false) {
      await sleepWithDeadline(explicitPollIntervalMs, options.signal, deadline, makeTimeoutError);
      continue;
    }

    // 2. Establish exact race-free SSE cursor from the point GET's Scout-Seq header.
    let afterSeq = pointMeta.seq;
    let storeEpoch = pointMeta.store ?? undefined;
    if (afterSeq === null) {
      const headRes = await runWithBudget((signal) => client.head({ signal }));
      afterSeq = headRes.head.seq;
      storeEpoch ??= headRes.meta.store ?? (headRes.head.storeEpoch || undefined);
    }

    // 3. Stream live Spine change events from `afterSeq` (reconnect handled here
    //    so HTTP 500 propagates cleanly and 409/410 gets bounded exponential backoff).
    const rem = remainingMs();
    if (rem !== null && rem <= 0) {
      throw makeTimeoutError();
    }
    const streamLinked = createDeadlineLinkedSignal(options.signal, rem);
    let resyncReason: SpineResyncBackoffInfo["reason"] | null = null;
    let needsSnapshotRetry = false;

    try {
      for await (const event of client.streamChanges<Record<string, unknown>>({
        after: afterSeq,
        storeEpoch,
        signal: streamLinked.signal,
        reconnect: false,
      })) {
        consecutiveResyncs = 0;

        if (options.signal?.aborted) {
          throw toAbortError(options.signal.reason);
        }
        if (deadlineExceeded()) {
          throw makeTimeoutError();
        }

        if (event.collection !== "flight" && event.collection !== "flights") {
          continue;
        }

        if (event.op === "delete") {
          if (event.id === currentFlightId) {
            if (!exactFlight && trackedInvocationId) {
              const listed = await findLatestInvocationFlight(trackedInvocationId, streamLinked.signal);
              if (listed.snapshotExhausted) {
                needsSnapshotRetry = true;
                break;
              }
              consecutiveSnapshotExhaustions = 0;
              if (listed.flight && canAdoptReplacementFlight(listed.flight, listed.generation)) {
                const settled = evaluateFlight(listed.flight, listed.generation);
                if (settled) {
                  if (deadline !== null && Date.now() > deadline) throw makeTimeoutError();
                  return settled;
                }
                continue;
              }
              if (listed.sawSuperseded) {
                continue;
              }
            }
            throw makeUnavailableError();
          }
          continue;
        }

        let rawRecord: unknown = event.record;
        if (event.refOnly || !isPlainRecord(rawRecord)) {
          if (event.id !== currentFlightId && (exactFlight || !trackedInvocationId)) {
            continue;
          }
          const hydrated = await client.get<Record<string, unknown>>("flight", event.id, {
            signal: streamLinked.signal,
          });
          rawRecord = hydrated.record;
        }

        const parsedEvent = parseSpineFlightOrThrow(rawRecord, `SSE event ${event.eventId}`);
        const candidate = parsedEvent.flight;
        const candidateGeneration = parsedEvent.generation;
        if (event.id && candidate.id !== event.id) {
          throw new SpineTransportError(
            `Spine SSE event id "${event.id}" does not match flight record id "${candidate.id}"`,
            { retryable: false },
          );
        }

        const requiredInvocationId = expectedInvocationId ?? trackedInvocationId;
        if (exactFlight) {
          if (candidate.id !== flightId) {
            continue;
          }
          if (requiredInvocationId && candidate.invocationId !== requiredInvocationId) {
            throw new SpineTransportError(
              `Spine flight "${candidate.id}" invocationId "${candidate.invocationId}" does not match expected "${requiredInvocationId}"`,
              { retryable: false },
            );
          }
        } else if (candidate.id === currentFlightId) {
          if (requiredInvocationId && candidate.invocationId !== requiredInvocationId) {
            throw new SpineTransportError(
              `Spine flight "${candidate.id}" invocationId "${candidate.invocationId}" does not match expected "${requiredInvocationId}"`,
              { retryable: false },
            );
          }
        } else if (trackedInvocationId && candidate.invocationId === trackedInvocationId) {
          const isAwaitedChainUpdate =
            Boolean(awaitedReplacement)
            && candidateGeneration >= observedGenerationFloor
            && awaitedReplacement!.chainIds.has(candidate.id);
          // Only accept a handoff to a different flight if generation is monotonic
          // (or an intermediate flight on the awaited supersession chain was updated/retargeted).
          if (!isAwaitedChainUpdate && !canAdoptReplacementFlight(candidate, candidateGeneration)) {
            continue;
          }
        } else {
          continue;
        }

        const nextReconciled = await reconcileInvocationFlight(
          candidate,
          candidateGeneration,
          streamLinked.signal,
        );
        if (nextReconciled.snapshotExhausted) {
          needsSnapshotRetry = true;
          break;
        }
        consecutiveSnapshotExhaustions = 0;
        const nextAuthoritative = nextReconciled.flight;
        if (!nextAuthoritative) {
          continue;
        }
        const nextRequiredInvocationId = expectedInvocationId ?? trackedInvocationId;
        if (nextRequiredInvocationId && nextAuthoritative.invocationId !== nextRequiredInvocationId) {
          throw new SpineTransportError(
            `Spine flight "${nextAuthoritative.id}" invocationId "${nextAuthoritative.invocationId}" does not match expected "${nextRequiredInvocationId}"`,
            { retryable: false },
          );
        }
        const settled = evaluateFlight(nextAuthoritative, nextReconciled.generation);
        if (settled) {
          if (options.signal?.aborted) {
            throw toAbortError(options.signal.reason);
          }
          if (deadline !== null && Date.now() > deadline) {
            throw makeTimeoutError();
          }
          return settled;
        }
      }

      if (!needsSnapshotRetry) {
        // Stream ended cleanly (EOF) before terminal state; reconcile via point GET.
        resyncReason = "stream_eof";
      }
    } catch (error) {
      if (error instanceof ScoutFlightWaitError) {
        throw error;
      }
      if (options.signal?.aborted) {
        throw toAbortError(options.signal.reason, error);
      }
      if (streamLinked.timedOut() || deadlineExceeded()) {
        throw makeTimeoutError();
      }
      if (error instanceof CursorExpiredError) {
        resyncReason = "cursor_expired";
      } else if (error instanceof StoreEpochMismatchError) {
        resyncReason = "store_epoch_mismatch";
      } else if (
        error instanceof SpineTransportError
        && error.status === undefined
        && error.retryable
        && !error.aborted
      ) {
        resyncReason = "network_error";
      } else {
        throw error;
      }
    } finally {
      streamLinked.cleanup();
    }

    if (needsSnapshotRetry) {
      await sleepSnapshotExhaustionBackoff();
      continue;
    }

    if (resyncReason !== null) {
      const attempt = consecutiveResyncs + 1;
      const delayMs = SPINE_RESYNC_BACKOFF_MS[
        Math.min(consecutiveResyncs, SPINE_RESYNC_BACKOFF_MS.length - 1)
      ]!;
      consecutiveResyncs += 1;
      options.onResyncBackoff?.({ attempt, delayMs, reason: resyncReason });
      await sleepWithDeadline(delayMs, options.signal, deadline, makeTimeoutError);
    }
  }
}
