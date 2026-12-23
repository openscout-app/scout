import {
  namedChannelNaturalKey,
  REPLY_POINTS_CAPABILITY,
  SCOUT_TASKS_CAPABILITY,
  stableChannelId,
  systemChannelNaturalKey,
  type ControlEvent,
  type InvocationRequest,
  type ScoutTaskReply,
} from "@openscout/protocol";
import {
  formatScoutBrokerUnreachableMessage,
  openScoutBrokerEventStream,
  ScoutBrokerHttpError,
} from "@openscout/runtime/client";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/daemon";

import {
  assertBrokerNodeCapability,
  assertNodeRecordSupportsCapability,
} from "./broker-capability.ts";
import {
  scoutBrokerMessagesListPath,
  scoutBrokerMessagesPath,
  scoutBrokerPaths,
} from "./paths.ts";
import {
  brokerPostJson,
  brokerReadJson,
  loadScoutInvocationSnapshot,
  requireScoutBrokerNode,
  type ScoutAgentBrokerFeed,
  type ScoutBrokerMessageRecord,
  type ScoutBrokerNodeRecord,
  type ScoutBrokerReadCursorRecord,
} from "./transport.ts";
import { resolveScoutBrokerUrl } from "./url.ts";
import { WatchFrameAccumulator, WatchReferenceCache } from "./watch-retention.ts";

export type ScoutBrokerConversationLifecycleState =
  | "queued"
  | "dispatching"
  | "acknowledged"
  | "working"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled"
  | "expired";

export type ScoutBrokerConversationLifecycleRecord = {
  conversationId: string;
  messageId?: string | null;
  clientMessageId?: string | null;
  invocationId?: string | null;
  flightId?: string | null;
  targetAgentId?: string | null;
  state: ScoutBrokerConversationLifecycleState;
  summary?: string | null;
  error?: string | null;
};

export type ScoutWatchOptions = {
  channel?: string;
  conversationId?: string;
  allConversations?: boolean;
  signal?: AbortSignal;
  onMessage: (message: ScoutBrokerMessageRecord) => void;
  onLifecycle?: (lifecycle: ScoutBrokerConversationLifecycleRecord) => void;
};

export type ScoutActivityItem = {
  id: string;
  kind: string;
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

export function sanitizeConversationSegment(value: string): string {
  return (
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-") || "shared"
  );
}

function scoutChannelLabel(sanitized: string): string {
  return sanitized.startsWith("channel.")
    ? sanitized.slice("channel.".length) || "shared"
    : sanitized;
}

export function scoutChannelName(channel?: string): string {
  const name = scoutChannelLabel(sanitizeConversationSegment(channel?.trim() || "shared"));
  return name === "shared" ? "broadcast" : name;
}

export function scoutChannelNaturalKey(channelName: string): string {
  return channelName === "system"
    ? systemChannelNaturalKey(channelName)
    : namedChannelNaturalKey(channelName);
}

export function scoutConversationIdForChannel(channel?: string): string {
  const channelName = scoutChannelName(channel);
  return stableChannelId(scoutChannelNaturalKey(channelName));
}

/** Expose lossy substitutions separately from case, whitespace and the channel prefix. */
export function describeScoutChannelRead(channel?: string) {
  const requested = channel?.trim() || "shared";
  const sanitized = sanitizeConversationSegment(requested);
  return {
    channel: requested,
    readAs: scoutChannelLabel(sanitized),
    nameRewritten: sanitized !== requested.toLowerCase(),
    conversationId: scoutConversationIdForChannel(requested),
  };
}

export async function loadScoutMessages(
  options: {
    channel?: string;
    conversationId?: string;
    participantId?: string;
    inboxOnly?: boolean;
    since?: number;
    limit?: number;
    baseUrl?: string;
  } = {},
): Promise<ScoutBrokerMessageRecord[]> {
  const search = new URLSearchParams();
  if (options.conversationId || options.channel || !options.participantId) {
    search.set(
      "conversationId",
      options.conversationId ?? scoutConversationIdForChannel(options.channel),
    );
  }
  if (options.participantId) {
    search.set("participantId", options.participantId);
  }
  if (options.inboxOnly) {
    search.set("inboxOnly", "1");
  }
  if (
    typeof options.since === "number" &&
    Number.isFinite(options.since) &&
    options.since > 0
  ) {
    search.set("since", String(options.since));
  }
  if (
    typeof options.limit === "number" &&
    Number.isFinite(options.limit) &&
    options.limit > 0
  ) {
    search.set("limit", String(options.limit));
  }
  return brokerReadJson<ScoutBrokerMessageRecord[]>(
    options.baseUrl ?? resolveScoutBrokerUrl(),
    scoutBrokerMessagesListPath(search),
  );
}

export async function readScoutBrokerFeed(
  options: {
    agentId: string;
    since?: number | null;
    limit?: number;
    includeAcknowledged?: boolean;
    baseUrl?: string;
  },
): Promise<ScoutAgentBrokerFeed | null> {
  const agentId = options.agentId.trim();
  if (!agentId) {
    return null;
  }
  const search = new URLSearchParams();
  search.set("agentId", agentId);
  if (
    typeof options.since === "number" &&
    Number.isFinite(options.since) &&
    options.since > 0
  ) {
    search.set("since", String(options.since));
  }
  if (
    typeof options.limit === "number" &&
    Number.isFinite(options.limit) &&
    options.limit > 0
  ) {
    search.set("limit", String(options.limit));
  }
  if (options.includeAcknowledged) {
    search.set("includeAcknowledged", "1");
  }
  try {
    return await brokerReadJson<ScoutAgentBrokerFeed>(
      options.baseUrl ?? resolveScoutBrokerUrl(),
      scoutBrokerMessagesPath(search),
    );
  } catch {
    return null;
  }
}

export async function markScoutConversationRead(
  options: {
    channel?: string;
    conversationId?: string;
    actorId?: string;
    readerNodeId?: string;
    lastReadMessageId?: string;
    lastReadSeq?: number;
    lastReadAt?: number;
    metadata?: Record<string, unknown>;
    baseUrl?: string;
  } = {},
): Promise<{
  ok: true;
  cursor: ScoutBrokerReadCursorRecord;
  acknowledgedDeliveries: number;
}> {
  const baseUrl = options.baseUrl ?? resolveScoutBrokerUrl();
  const readerNodeId = options.readerNodeId ?? (await requireScoutBrokerNode(baseUrl)).node.id;
  const conversationId = options.conversationId ?? scoutConversationIdForChannel(options.channel);
  try {
    return await brokerPostJson(
      baseUrl,
      `/v1/conversations/${encodeURIComponent(conversationId)}/read-cursors`,
      {
        actorId: options.actorId,
        readerNodeId,
        lastReadMessageId: options.lastReadMessageId,
        lastReadSeq: options.lastReadSeq,
        lastReadAt: options.lastReadAt,
        metadata: options.metadata,
      },
    );
  } catch (error) {
    if (error instanceof ScoutBrokerHttpError) throw error;
    throw new Error(formatScoutBrokerUnreachableMessage(baseUrl));
  }
}

export async function loadScoutActivityItems(
  options: {
    agentId?: string;
    actorId?: string;
    conversationId?: string;
    limit?: number;
    baseUrl?: string;
  } = {},
): Promise<ScoutActivityItem[]> {
  const search = new URLSearchParams();
  if (options.agentId) search.set("agentId", options.agentId);
  if (options.actorId) search.set("actorId", options.actorId);
  if (options.conversationId)
    search.set("conversationId", options.conversationId);
  if (typeof options.limit === "number" && options.limit > 0)
    search.set("limit", String(options.limit));
  const q = search.toString();
  const path = q
    ? `${scoutBrokerPaths.v1.activity}?${q}`
    : scoutBrokerPaths.v1.activity;
  return brokerReadJson<ScoutActivityItem[]>(
    options.baseUrl ?? resolveScoutBrokerUrl(),
    path,
  );
}

export async function watchScoutMessages(
  options: ScoutWatchOptions,
): Promise<void> {
  const baseUrl = resolveScoutBrokerUrl();
  const conversationId = options.conversationId ?? (
    options.allConversations ? undefined : scoutConversationIdForChannel(options.channel)
  );
  if (!conversationId && !options.allConversations) {
    throw new Error(`Channel "${options.channel?.trim() || "shared"}" does not have a chat yet.`);
  }
  const controller = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const abort = () => {
    controller.abort();
    void reader?.cancel().catch(() => {});
  };

  if (options.signal) {
    if (options.signal.aborted) controller.abort();
    else options.signal.addEventListener("abort", abort, { once: true });
  }

  try {
    controller.signal.throwIfAborted();
    const response = await openScoutBrokerEventStream(
      baseUrl,
      scoutBrokerPaths.v1.eventsStream,
      {
        socketPath: resolveBrokerSocketPathForBaseUrl(baseUrl),
        headers: { accept: "text/event-stream" },
        signal: controller.signal,
      },
    );
    if (!response.ok || !response.body) {
      throw new Error(
        `${scoutBrokerPaths.v1.eventsStream} returned ${response.status}`,
      );
    }
    reader = response.body.getReader();
    controller.signal.throwIfAborted();
    const decoder = new TextDecoder();
    const frames = new WatchFrameAccumulator();
    type MessageReference = { id: string; conversationId: string; clientMessageId: string | null };
    type InvocationReference = Pick<InvocationRequest, "id" | "conversationId" | "messageId" | "targetAgentId" | "ensureAwake">;
    const messagesById = new WatchReferenceCache<MessageReference>();
    const invocationsById = new WatchReferenceCache<InvocationReference>();
    const messageReference = (message: ScoutBrokerMessageRecord): MessageReference => ({
      id: message.id, conversationId: message.conversationId,
      clientMessageId: typeof message.metadata?.clientMessageId === "string"
        ? message.metadata.clientMessageId.trim() || null : null,
    });
    const invocationReference = (invocation: InvocationRequest): InvocationReference => ({
      id: invocation.id, conversationId: invocation.conversationId, messageId: invocation.messageId,
      targetAgentId: invocation.targetAgentId, ensureAwake: invocation.ensureAwake,
    });
    const recover = async <T>(read: () => Promise<T>): Promise<T | undefined> => {
      try { return await read(); } catch {
        controller.signal.throwIfAborted();
        return undefined;
      }
    };
    const findMessage = async (id: string | undefined): Promise<MessageReference | undefined> => {
      if (!id) return undefined;
      const cached = messagesById.get(id);
      if (cached) return cached;
      // Exact durable reads survive both local cache and runtime hot-set eviction.
      const stored = await recover(() => brokerReadJson<{ message: ScoutBrokerMessageRecord }>(
        baseUrl, `/v1/messages/${encodeURIComponent(id)}`, controller.signal,
      ));
      if (!stored?.message) return undefined;
      const reference = messageReference(stored.message);
      messagesById.set(reference);
      return reference;
    };
    const findInvocation = async (id: string): Promise<InvocationReference | undefined> => {
      const cached = invocationsById.get(id);
      if (cached) return cached;
      const stored = await recover(() => loadScoutInvocationSnapshot(baseUrl, id, controller.signal));
      if (!stored?.invocation) return undefined;
      const reference = invocationReference(stored.invocation);
      invocationsById.set(reference);
      return reference;
    };

    const lifecycleStateForFlight = (
      state: string | undefined,
    ): ScoutBrokerConversationLifecycleState | null => {
      switch (state) {
        case "queued":
          return "queued";
        case "waking":
          return "dispatching";
        case "running":
          return "working";
        case "waiting":
          return "waiting";
        case "completed":
          return "completed";
        case "failed":
          return "failed";
        case "cancelled":
          return "cancelled";
        default:
          return null;
      }
    };

    const emitLifecycle = (
      record: ScoutBrokerConversationLifecycleRecord,
    ) => {
      if (conversationId && record.conversationId !== conversationId) return;
      options.onLifecycle?.(record);
    };

    const handleBlock = async (block: string) => {
      const trimmed = block.trim();
      if (!trimmed) return;
      let eventName = "";
      const dataLines: string[] = [];
      for (const line of trimmed.split("\n")) {
        if (line.startsWith("event:"))
          eventName = line.slice("event:".length).trim();
        if (line.startsWith("data:"))
          dataLines.push(line.slice("data:".length).trim());
      }
      if (dataLines.length === 0) return;
      let event: ControlEvent;
      try {
        event = JSON.parse(dataLines.join("\n")) as ControlEvent;
      } catch {
        return;
      }
      if (event.kind === "message.posted" || eventName === "message.posted") {
        const message = (
          event as Extract<ControlEvent, { kind: "message.posted" }>
        ).payload?.message as ScoutBrokerMessageRecord | undefined;
        if (!message) return;
        if (options.onLifecycle) messagesById.set(messageReference(message));
        if (conversationId && message.conversationId !== conversationId) return;
        options.onMessage(message);
        return;
      }

      if (!options.onLifecycle) return;

      if (event.kind === "invocation.requested") {
        const invocation = (
          event as Extract<ControlEvent, { kind: "invocation.requested" }>
        ).payload?.invocation;
        if (!invocation?.conversationId) return;
        invocationsById.set(invocationReference(invocation));
        const message = await findMessage(invocation.messageId);
        emitLifecycle({
          conversationId: invocation.conversationId,
          messageId: invocation.messageId ?? null,
          clientMessageId: message?.clientMessageId ?? null,
          invocationId: invocation.id,
          targetAgentId: invocation.targetAgentId,
          state: invocation.ensureAwake ? "dispatching" : "queued",
        });
        return;
      }

      if (event.kind === "flight.updated") {
        const flight = (
          event as Extract<ControlEvent, { kind: "flight.updated" }>
        ).payload?.flight;
        if (!flight) return;
        const invocation = await findInvocation(flight.invocationId);
        if (!invocation?.conversationId) return;
        const message = await findMessage(invocation.messageId);
        emitLifecycle({
          conversationId: invocation.conversationId,
          messageId: invocation.messageId ?? null,
          clientMessageId: message?.clientMessageId ?? null,
          invocationId: invocation.id,
          flightId: flight.id,
          targetAgentId: flight.targetAgentId,
          state: lifecycleStateForFlight(flight.state) ?? "dispatching",
          summary: flight.summary ?? null,
          error: flight.error ?? null,
        });
        return;
      }

      if (event.kind === "delivery.state.changed") {
        const delivery = (
          event as Extract<ControlEvent, { kind: "delivery.state.changed" }>
        ).payload?.delivery;
        if (!delivery) return;
        if (
          delivery.status !== "peer_acked" &&
          delivery.status !== "acknowledged" &&
          delivery.status !== "running"
        ) return;
        const invocation = delivery.invocationId
          ? await findInvocation(delivery.invocationId) : undefined;
        const message = await findMessage(delivery.messageId ?? invocation?.messageId);
        const lifecycleConversationId = invocation?.conversationId ?? message?.conversationId;
        if (!lifecycleConversationId) return;
        emitLifecycle({
          conversationId: lifecycleConversationId,
          messageId: delivery.messageId ?? invocation?.messageId ?? null,
          clientMessageId: message?.clientMessageId ?? null,
          invocationId: delivery.invocationId ?? invocation?.id ?? null,
          flightId:
            typeof delivery.metadata?.flightId === "string"
              ? delivery.metadata.flightId
              : null,
          targetAgentId: delivery.targetId,
          state: delivery.status === "running" ? "working" : "acknowledged",
        });
      }
    };

    while (!controller.signal.aborted) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const block of frames.push(decoder.decode(value, { stream: true }))) {
        controller.signal.throwIfAborted();
        await handleBlock(block);
      }
    }
  } catch (error) {
    const isAbort = error instanceof Error && error.name === "AbortError";
    if (!isAbort && !controller.signal.aborted) throw error;
  } finally {
    controller.abort();
    await reader?.cancel().catch(() => {});
    reader?.releaseLock();
    if (options.signal) {
      options.signal.removeEventListener("abort", abort);
    }
  }
}

/** Resolve task handles on the runtime, then use its existing typed completion writer. */
export async function replyToScoutTask(input: ScoutTaskReply): Promise<unknown> {
  const baseUrl = resolveScoutBrokerUrl();
  const node = await assertBrokerNodeCapability<ScoutBrokerNodeRecord>({
    baseUrl,
    readNode: () => brokerReadJson<ScoutBrokerNodeRecord>(baseUrl, scoutBrokerPaths.v1.node),
    capability: SCOUT_TASKS_CAPABILITY,
    actionLabel: "replying",
  });
  // An older runtime accepts the reply but drops points it does not know.
  if (input.points?.length) {
    assertNodeRecordSupportsCapability<ScoutBrokerNodeRecord>({
      baseUrl,
      node,
      capability: REPLY_POINTS_CAPABILITY,
      actionLabel: "replying",
      missingMessage: `Broker does not advertise ${REPLY_POINTS_CAPABILITY}; send the reply without points or upgrade the runtime`,
    });
  }
  return brokerPostJson(baseUrl, "/v1/messages/reply", input);
}
