/** Conversations, messages, reactions, read cursors and message writes. */
import { createHash } from "node:crypto";
import { ChatMessageCorrectionError, completionReply } from "@openscout/protocol";
import type {
  ConversationBinding,
  FlightRecord,
  MessageRecord,
  ScoutRendezvousRequest,
} from "@openscout/protocol";
import {
  readAgentThreadingSettings,
  setAgentThreadingSettings,
  UnknownAgentThreadingTargetError,
} from "./broker-agent-threading-settings.js";
import { findConversationBindings, listConversationThreads } from "./broker-conversation-threads.js";
import {
  brokerAttributionFor,
  brokerAttributionFromMetadata,
  brokerAttributionRequiresOperator,
  brokerPersonActorIds,
} from "./broker-attribution.js";
import { ChatQuestionError } from "./chat-question-transition.js";
import {
  json,
  parseBooleanQueryParam,
  parseLimit,
  parseSince,
  readRequestBody,
  threadWatchError,
} from "./broker-http-helpers.js";
import { normalizeConversationTitle } from "./conversation-title.js";
import type { BrokerRouteContext } from "./broker-http-route-context.js";
import { badRequest } from "./broker-http-route-helpers.js";

export async function handleConversationReadRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { response, url, method, denyRemoteMutation } = ctx;
  const { runtime, brokerService } = ctx.services;

  if (method === "GET" && url.pathname === "/v1/conversations") {
    if (denyRemoteMutation()) return true;
    if (brokerService.readConversations) {
      json(response, 200, await brokerService.readConversations({
        kind: url.searchParams.get("kind")?.trim() || undefined,
        includeReadCursors: parseBooleanQueryParam(url.searchParams.get("includeReadCursors")),
      }));
      return true;
    }
    const peek = runtime.peek?.();
    const allConversations = peek?.conversations ?? runtime.snapshot().conversations;
    const kind = url.searchParams.get("kind")?.trim() || undefined;
    const conversations = kind
      ? Object.fromEntries(Object.entries(allConversations).filter(([, c]) => c.kind === kind))
      : { ...allConversations };
    const includeReadCursors = parseBooleanQueryParam(url.searchParams.get("includeReadCursors"));
    json(response, 200, {
      conversations,
      ...(includeReadCursors ? { readCursors: { ...(peek?.readCursors ?? {}) } } : {}),
    });
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/bindings") {
    if (denyRemoteMutation()) return true;
    try {
      const param = (name: string) => url.searchParams.get(name)?.trim() || undefined;
      const bindings = runtime.peek?.()?.bindings
        ?? (runtime.snapshot() as { bindings?: Record<string, ConversationBinding> }).bindings ?? {};
      json(response, 200, {
        bindings: findConversationBindings(bindings, {
          conversationId: param("conversationId"),
          platform: param("platform"),
          externalChannelId: param("externalChannelId"),
          externalThreadId: url.searchParams.has("externalThreadId") ? url.searchParams.get("externalThreadId")!.trim() : undefined,
          installationId: param("installationId"),
        }),
      });
    } catch (error) {
      json(response, error instanceof TypeError ? 400 : 503,
        { error: "bindings_unavailable", detail: error instanceof Error ? error.message : String(error) });
    }
    return true;
  }

  const conversationThreadsMatch = method === "GET" ? url.pathname.match(/^\/v1\/conversations\/([^/]+)\/threads$/) : null;
  if (conversationThreadsMatch) {
    if (denyRemoteMutation()) return true;
    try {
      const id = decodeURIComponent(conversationThreadsMatch[1]!);
      if (!id || id.length > 1024) throw new TypeError("invalid conversation id");
      const peek = runtime.peek?.();
      // listConversationThreads only reads; copy the registry only without a live view.
      const full = peek?.conversations && peek.invocations && peek.flights ? undefined : runtime.snapshot();
      const snapshot = {
        conversations: peek?.conversations ?? full!.conversations,
        invocations: peek?.invocations ?? full?.invocations,
        flights: peek?.flights ?? (full as { flights?: Record<string, FlightRecord> } | undefined)?.flights,
      };
      if (!Object.hasOwn(snapshot.conversations, id)) {
        json(response, 404, { error: "conversation_not_found" });
        return true;
      }
      const limitParam = url.searchParams.get("limit")?.trim();
      const limit = limitParam ? Number(limitParam) : undefined;
      if (limit !== undefined && !Number.isFinite(limit)) throw new TypeError("invalid limit");
      json(response, 200, listConversationThreads(snapshot, id, {
        cursor: url.searchParams.get("cursor")?.trim() || undefined,
        limit,
        includeArchived: parseBooleanQueryParam(url.searchParams.get("includeArchived")),
      }));
    } catch (error) {
      json(response, error instanceof TypeError || error instanceof URIError ? 400 : 503,
        { error: "conversation_threads_unavailable", detail: error instanceof Error ? error.message : String(error) });
    }
    return true;
  }

  const conversationReadMatch = method === "GET" ? url.pathname.match(/^\/v1\/conversations\/([^/]+)$/) : null;
  if (conversationReadMatch) {
    if (denyRemoteMutation()) return true;
    try {
      const id = decodeURIComponent(conversationReadMatch[1]!);
      if (!id || id.length > 1024) throw new TypeError("invalid conversation id");
      const conversation = brokerService.readConversationById
        ? await brokerService.readConversationById(id)
        : (() => {
            const allConversations = runtime.peek?.()?.conversations ?? runtime.snapshot().conversations;
            return Object.hasOwn(allConversations, id) ? allConversations[id]! : null;
          })();
      json(response, conversation ? 200 : 404, conversation ? { conversation } : { error: "conversation_not_found" });
    } catch (error) {
      json(response, error instanceof TypeError || error instanceof URIError ? 400 : 503,
        { error: "conversation_read_unavailable", detail: error instanceof Error ? error.message : String(error) });
    }
    return true;
  }

  return false;
}

export async function handleConversationRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method, attributedActorId } = ctx;
  const {
    deps,
    nodeId,
    runtime,
    brokerService,
    listReadCursorsForConversation,
    resolveReadCursor,
    recordReadCursor,
    updateChatPreferences,
    setConversationTitle,
    updateConversationPins,
    setConversationThreading,
    setThreadArchived,
    agentThreadingSettings,
    correctChatMessage,
    respondToChatQuestion,
    acknowledgeDeliveriesForReadCursor,
  } = ctx.services;
  const threadEventsMatch = method === "GET"
    ? url.pathname.match(/^\/v1\/conversations\/([^/]+)\/thread-events$/)
    : null;
  const threadSnapshotMatch = method === "GET"
    ? url.pathname.match(/^\/v1\/conversations\/([^/]+)\/thread-snapshot$/)
    : null;
  const readCursorsMatch = method === "GET" || method === "POST"
    ? url.pathname.match(/^\/v1\/conversations\/([^/]+)\/read-cursors$/)
    : null;
  const conversationQuestionMatch = method === "POST" ? url.pathname.match(/^\/v1\/conversations\/([^/]+)\/questions\/([^/]+)\/respond$/) : null;
  const conversationCorrectionsMatch = method === "POST" ? url.pathname.match(/^\/v1\/conversations\/([^/]+)\/corrections$/) : null;
  const conversationPinsMatch = method === "POST" ? url.pathname.match(/^\/v1\/conversations\/([^/]+)\/pins$/) : null;
  const agentThreadingMatch = method === "GET" || method === "POST" ? url.pathname.match(/^\/v1\/agents\/([^/]+)\/threading$/) : null;
  const conversationThreadingMatch = method === "POST" ? url.pathname.match(/^\/v1\/conversations\/([^/]+)\/threading$/) : null;
  const conversationArchiveMatch = method === "POST" ? url.pathname.match(/^\/v1\/conversations\/([^/]+)\/archive$/) : null;
  const conversationTitleMatch = method === "POST"
    ? url.pathname.match(/^\/v1\/conversations\/([^/]+)\/title$/)
    : null;

  if (method === "GET" && url.pathname === "/v1/message-reactions") {
    const channelId = url.searchParams.get("conversationId")?.trim()
      || url.searchParams.get("channelId")?.trim();
    if (!channelId) {
      badRequest(response, new Error("conversationId is required"));
      return true;
    }
    try {
      json(response, 200, await brokerService.listMessageReactions?.(channelId) ?? []);
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  const messageReadMatch = method === "GET" ? url.pathname.match(/^\/v1\/messages\/([^/]+)$/) : null;
  if (messageReadMatch) {
    try {
      const id = decodeURIComponent(messageReadMatch[1]!);
      if (!id || id.length > 1024) throw new TypeError("invalid message id");
      if (!deps.readMessage) throw new Error("Message storage is unavailable.");
      const message = await deps.readMessage(id);
      json(response, message ? 200 : 404, message ? { message } : { error: "message_not_found" });
    } catch (error) {
      json(response, error instanceof TypeError || error instanceof URIError ? 400 : 503,
        { error: "message_read_unavailable", detail: error instanceof Error ? error.message : String(error) });
    }
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/messages") {
    json(response, 200, await brokerService.readMessages?.({
      conversationId: url.searchParams.get("conversationId")?.trim() || undefined,
      participantId: url.searchParams.get("participantId")?.trim() || undefined,
      inboxOnly: url.searchParams.get("inboxOnly") === "1",
      since: parseSince(url),
      limit: parseLimit(url),
    }));
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/broker/messages") {
    const agentId = url.searchParams.get("agentId")?.trim();
    if (!agentId) {
      badRequest(response, new Error("agentId is required"));
      return true;
    }
    json(response, 200, await brokerService.readAgentBrokerFeed?.({
      agentId,
      since: parseSince(url),
      limit: parseLimit(url),
      includeAcknowledged: url.searchParams.get("includeAcknowledged") === "1"
        || url.searchParams.get("includeAcknowledged") === "true",
    }));
    return true;
  }

  if (threadEventsMatch) {
    try {
      const conversationId = decodeURIComponent(threadEventsMatch[1] ?? "");
      const afterSeq = Number.parseInt(url.searchParams.get("afterSeq") ?? "0", 10);
      json(response, 200, await brokerService.readThreadEvents?.({
        conversationId,
        afterSeq: Number.isFinite(afterSeq) && afterSeq > 0 ? afterSeq : 0,
        limit: parseLimit(url),
      }));
    } catch (error) {
      threadWatchError(response, error);
    }
    return true;
  }

  if (threadSnapshotMatch) {
    try {
      const conversationId = decodeURIComponent(threadSnapshotMatch[1] ?? "");
      json(response, 200, await brokerService.readThreadSnapshot?.(conversationId));
    } catch (error) {
      threadWatchError(response, error);
    }
    return true;
  }

  if (readCursorsMatch && method === "GET") {
    const conversationId = decodeURIComponent(readCursorsMatch[1] ?? "");
    json(response, 200, listReadCursorsForConversation(conversationId));
    return true;
  }

  if (readCursorsMatch && method === "POST") {
    try {
      const conversationId = decodeURIComponent(readCursorsMatch[1] ?? "");
      const body = await readRequestBody<{
        actorId?: string;
        operation?: "preferences";
        change?: unknown;
        readerNodeId?: string;
        lastReadMessageId?: string;
        lastReadSeq?: number;
        lastReadAt?: number;
        metadata?: Record<string, unknown>;
      }>(request);
      if (body.operation === "preferences") {
        if (!updateChatPreferences || typeof body.actorId !== "string" || !body.actorId.trim()) throw new Error("Preference writer and actor are required.");
        const preferences = await updateChatPreferences(conversationId, attributedActorId(body.actorId), body.change);
        json(response, 200, { ok: true, preferences });
        return true;
      }
      const cursor = await resolveReadCursor(conversationId, body);
      await recordReadCursor(cursor);
      const acknowledgedDeliveries = await acknowledgeDeliveriesForReadCursor(cursor);
      json(response, 200, { ok: true, cursor, acknowledgedDeliveries });
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  /**
   * Name a conversation. An empty title hands it back to automatic naming.
   *
   * Goes out as an ordinary `conversation.upsert` so it journals, replicates
   * and reaches every surface the same way any other conversation change does.
   * The operator mark rides on metadata, and the derivation side reads it back
   * (see conversation-title.ts) so nothing automatic renames it again.
   */
  if (conversationQuestionMatch) {
    try {
      if (!respondToChatQuestion) throw new Error("Question responses are unavailable.");
      const body = await readRequestBody<{ actorId?: unknown; isOperator?: unknown; change?: unknown }>(request);
      if (typeof body.actorId !== "string" || !body.actorId.trim() || typeof body.isOperator !== "boolean") throw new ChatQuestionError(400, "Invalid question response identity.");
      const actorId = attributedActorId(body.actorId);
      const isOperator = body.isOperator && brokerAttributionRequiresOperator(request.transportContext);
      const record = await respondToChatQuestion(decodeURIComponent(conversationQuestionMatch[1]!), decodeURIComponent(conversationQuestionMatch[2]!), actorId, isOperator, body.change);
      json(response, 200, { ok: true, record });
    } catch (error) {
      if (error instanceof ChatQuestionError) json(response, error.status, { error: error.message, status: error.status });
      else badRequest(response, error);
    }
    return true;
  }

  if (conversationCorrectionsMatch) {
    try {
      if (!correctChatMessage) throw new Error("Message corrections are unavailable.");
      const body = await readRequestBody<{ messageId?: unknown; actorId?: unknown; canModerate?: unknown; change?: unknown }>(request);
      if (typeof body.actorId !== "string" || !body.actorId.trim() || typeof body.messageId !== "string" || typeof body.canModerate !== "boolean") throw new Error("Invalid message correction request.");
      const actorId = attributedActorId(body.actorId);
      const canModerate = body.canModerate && brokerAttributionRequiresOperator(request.transportContext);
      const message = await correctChatMessage(decodeURIComponent(conversationCorrectionsMatch[1]!), body.messageId, actorId, canModerate, body.change);
      json(response, 200, { ok: true, message });
    } catch (error) {
      if (error instanceof ChatMessageCorrectionError) json(response, error.status, { error: error.message, status: error.status });
      else badRequest(response, error);
    }
    return true;
  }

  if (conversationPinsMatch) {
    try {
      if (!updateConversationPins) throw new Error("Channel pins are unavailable.");
      const body = await readRequestBody<{ actorId?: unknown; change?: unknown }>(request);
      if (typeof body.actorId !== "string" || !body.actorId.trim()) throw new Error("actorId is required");
      const conversation = await updateConversationPins(decodeURIComponent(conversationPinsMatch[1]!), attributedActorId(body.actorId), body.change);
      json(response, conversation ? 200 : 404, conversation ? { ok: true, conversation } : { error: "unknown conversation" });
    } catch (error) { badRequest(response, error); }
    return true;
  }

  if (agentThreadingMatch) {
    try {
      if (!agentThreadingSettings) throw new Error("Agent threading is unavailable; update the runtime.");
      const agentId = decodeURIComponent(agentThreadingMatch[1]!);
      if (method === "GET") {
        json(response, 200, await readAgentThreadingSettings(agentId, agentThreadingSettings));
      } else {
        const body = await readRequestBody<{ threading?: unknown; scope?: unknown; dryRun?: unknown }>(request);
        if (!("threading" in body)) throw new Error("threading is required: \"fork\", \"off\" or null");
        json(response, 200, { ok: true, ...await setAgentThreadingSettings(agentId, { threading: body.threading, scope: body.scope, dryRun: body.dryRun === true }, agentThreadingSettings) });
      }
    } catch (error) {
      if (error instanceof UnknownAgentThreadingTargetError) json(response, 404, { error: error.message });
      else badRequest(response, error);
    }
    return true;
  }

  if (conversationArchiveMatch) {
    try {
      if (!setThreadArchived) throw new Error("Thread archiving is unavailable; update the runtime.");
      const body = await readRequestBody<{ archived?: unknown; dryRun?: unknown }>(request);
      if (body.archived !== undefined && typeof body.archived !== "boolean") throw new Error("archived must be true or false");
      const result = await setThreadArchived(decodeURIComponent(conversationArchiveMatch[1]!), body.archived !== false, { dryRun: body.dryRun === true, localNodeId: nodeId });
      json(response, result ? 200 : 404, result ? { ok: true, dryRun: body.dryRun === true, ...result } : { error: "unknown conversation" });
    } catch (error) { badRequest(response, error); }
    return true;
  }

  if (conversationThreadingMatch) {
    try {
      if (!setConversationThreading) throw new Error("Conversation threading is unavailable; update the runtime.");
      const body = await readRequestBody<{ threading?: unknown; dryRun?: unknown }>(request);
      if (!("threading" in body)) throw new Error("threading is required: \"fork\", \"off\" or null");
      const result = await setConversationThreading(decodeURIComponent(conversationThreadingMatch[1]!), body.threading, { dryRun: body.dryRun === true, localNodeId: nodeId });
      json(response, result ? 200 : 404, result ? { ok: true, dryRun: body.dryRun === true, ...result } : { error: "unknown conversation" });
    } catch (error) { badRequest(response, error); }
    return true;
  }

  if (conversationTitleMatch) {
    try {
      const conversationId = decodeURIComponent(conversationTitleMatch[1] ?? "");
      const body = await readRequestBody<{ title?: unknown }>(request);
      const named = normalizeConversationTitle(body.title);
      const next = await setConversationTitle(conversationId, named);
      if (!next) {
        json(response, 404, { error: "unknown conversation", conversationId });
        return true;
      }
      json(response, 200, { ok: true, conversation: next, titled: Boolean(named) });
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/events") {
    json(response, 200, runtime.recentEvents(parseLimit(url)));
    return true;
  }

  if (method === "GET" && url.pathname === "/v1/activity") {
    json(response, 200, await brokerService.readActivity?.({
      limit: parseLimit(url),
      agentId: url.searchParams.get("agentId") ?? undefined,
      actorId: url.searchParams.get("actorId") ?? undefined,
      conversationId: url.searchParams.get("conversationId") ?? undefined,
    }));
    return true;
  }

  return false;
}

export async function handleMessageWriteRoute(ctx: BrokerRouteContext): Promise<boolean> {
  const { request, response, url, method, access, attributedActorId, attributedTaskReply } = ctx;
  const { deps, nodeId, brokerService, rendezvousService, currentAttributionSnapshot } = ctx.services;

  if (method === "POST" && (url.pathname === "/v1/messages" || url.pathname === "/v1/messages/reply")) {
    if (request.transportContext?.guest) { json(response, 403, { error: "access_denied" }); return true; }
    try {
      const input = await readRequestBody<MessageRecord | import("@openscout/protocol").ScoutTaskReply>(request);
      if (access.restricted()) {
        const claims = access.claims;
        if (!claims || !("ref" in input) || (input.ref !== claims.flightId && input.ref !== claims.invocationId) || input.to !== undefined || input.attachments || input.image
          || !access.permits({ action: "message", host: nodeId, resourceId: claims.flightId })) {
          json(response, 403, { error: "task_reply_not_allowed" }); return true;
        }
        if (!deps.tasks) throw new Error("ask-reply/1 is unavailable on this runtime");
        json(response, 200, await deps.tasks.reply(attributedTaskReply({ ...input, metadata: undefined, senderId: claims.agentId }),
          { boundTurn: { flightId: claims.flightId, invocationId: claims.invocationId, agentId: claims.agentId, nodeId,
            permits: () => access.permits({ action: "message", host: nodeId, resourceId: claims.flightId }) } }));
        return true;
      }
      if (url.pathname === "/v1/messages/reply" && ("ref" in input || "to" in input)) {
        if (!deps.tasks) throw new Error("ask-reply/1 is unavailable on this runtime");
        json(response, 200, await deps.tasks.reply(attributedTaskReply(input as import("@openscout/protocol").ScoutTaskReply)));
        return true;
      }
      let message = input as MessageRecord;
      const snapshot = currentAttributionSnapshot();
      const parent = brokerAttributionFromMetadata(message.replyToMessageId ? snapshot.messages?.[message.replyToMessageId]?.metadata : undefined);
      const attribution = brokerAttributionFor({ claimedActorId: message.actorId, context: request.transportContext,
        personActorIds: brokerPersonActorIds(snapshot), parent });
      message = { ...message, actorId: attribution.actorId, metadata: { ...message.metadata, attribution } };
      if (message.attachments?.some(a => a.blob !== undefined)) throw new Error("attachment_inline_write_required");
      if (url.pathname === "/v1/messages/reply" && (!message.requestId || !completionReply(message))) {
        throw new Error("explicit reply requires requestId and completionReply identity");
      }
      if (message.requestId) {
        if (!message.requestId.trim() || message.requestId.length > 256) throw new Error("invalid message requestId");
        const id = `msg.request.${createHash("sha256").update(JSON.stringify([message.actorId, message.requestId])).digest("hex")}`;
        message = { ...message, id, metadata: { ...message.metadata, clientMessageId: id } };
      }
      const result = await brokerService.postConversationMessage?.(message);
      json(response, 200, result);
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  if (
    method === "POST"
    && (url.pathname === "/v1/message-reactions"
      || url.pathname === "/v1/message-reactions/remove")
  ) {
    try {
      const body = await readRequestBody<{
        channelId?: string;
        messageId?: string;
        actorId?: string;
        emoji?: string;
        createdAt?: number;
      }>(request);
      const channelId = body.channelId?.trim();
      const messageId = body.messageId?.trim();
      const actorId = body.actorId?.trim();
      const emoji = body.emoji?.trim();
      if (!channelId || !messageId || !actorId || !emoji) {
        throw new Error("channelId, messageId, actorId, and emoji are required");
      }
      if (access.restricted()) {
        const snapshot = currentAttributionSnapshot();
        const invocation = access.claims && snapshot.invocations?.[access.claims.invocationId];
        if (snapshot.messages?.[messageId]?.conversationId !== channelId
          || (access.claims && (invocation?.messageId !== messageId || invocation.conversationId !== channelId))
          || !access.permits({ action: "message", host: nodeId, resourceId: messageId })) {
          json(response, 403, { error: "reaction_not_allowed" }); return true;
        }
      }
      const removing = url.pathname === "/v1/message-reactions/remove";
      const actor = attributedActorId(actorId);
      const result = removing
        ? await brokerService.removeMessageReaction?.({ channelId, messageId, actorId: actor, emoji })
        : await brokerService.upsertMessageReaction?.({
          channelId,
          messageId,
          actorId: actor,
          emoji,
          createdAt: typeof body.createdAt === "number" ? body.createdAt : Date.now(),
        });
      json(response, 200, result ?? { replayed: false });
    } catch (error) {
      const status = (error as { status?: number }).status;
      const reason = (error as { reason?: string }).reason;
      if (typeof status === "number" && typeof reason === "string") {
        json(response, status, {
          error: reason,
          detail: error instanceof Error ? error.message : String(error),
        });
        return true;
      }
      badRequest(response, error);
    }
    return true;
  }

  if (method === "POST" && url.pathname === "/v1/rendezvous/match") {
    try {
      const payload = await readRequestBody<ScoutRendezvousRequest>(request);
      const result = await rendezvousService.match(payload);
      const status = result.status === "not_found"
        ? 404
        : result.status === "expired"
          ? 410
          : result.status === "codename_busy"
            || result.status === "consumed"
            || result.status === "project_mismatch"
            ? 409
            : 200;
      json(response, status, result);
    } catch (error) {
      badRequest(response, error);
    }
    return true;
  }

  return false;
}
