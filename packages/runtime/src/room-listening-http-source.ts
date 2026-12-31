import { ROOM_LISTENING_RESPONSE_BYTES } from "@openscout/protocol";
import { request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { ChatListeningError, type ChatListeningSource, type ListeningMembership, type ListeningMessage } from "./broker-chat-listening.js";

const sourceConflictCodes = new Set(["source_history_gap", "source_cursor_capacity", "source_invalid_message"]);
function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

function conflictBody(body: unknown): { error: string } | null {
  return isObject(body) && typeof body.error === "string" && sourceConflictCodes.has(body.error) ? { error: body.error } : null;
}

export type RoomHttpResponse = { status: number; body: unknown };
export type RoomHttpGet = (membership: ListeningMembership, resource: string, query?: Record<string, string>) => Promise<RoomHttpResponse>;
export type RoomHttpPost = (membership: ListeningMembership, resource: string, body: Record<string, unknown>) => Promise<RoomHttpResponse>;

function buildRoomHttpUrl(member: ListeningMembership, resource: string, query: Record<string, string> = {}): URL {
  const origin = new URL(member.origin);
  if (!["http:", "https:"].includes(origin.protocol) || origin.username || origin.password || origin.pathname !== "/" || origin.search || origin.hash) throw new ChatListeningError("invalid_origin");
  const url = new URL(`/api/channels/${encodeURIComponent(member.channelId)}/${resource}`, origin);
  url.searchParams.set("space", member.space);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  return url;
}

/** Explicitly enrolled authority only. No redirects, cookies, credential forwarding
 * to a different origin, insecure TLS override, or response-body error logging. */
export const getRoomHttp: RoomHttpGet = (member, resource, query) =>
  requestRoom(member, resource, { method: "GET", query });

export const postRoomHttp: RoomHttpPost = (member, resource, payload) =>
  requestRoom(member, resource, { method: "POST", payload });

type RoomRequest =
  | { method: "GET"; query?: Record<string, string> }
  | { method: "POST"; payload: Record<string, unknown> };

async function requestRoom(member: ListeningMembership, resource: string, input: RoomRequest): Promise<RoomHttpResponse> {
  const headers: Record<string, string> = { authorization: `Bearer ${member.token}` };
  let serialized: string | undefined;
  let timeout: number;
  let url: URL;
  switch (input.method) {
    case "GET":
      url = buildRoomHttpUrl(member, resource, input.query);
      timeout = resource.startsWith("messages/") ? 1500 : 8000;
      break;
    case "POST":
      url = buildRoomHttpUrl(member, resource);
      serialized = JSON.stringify(input.payload);
      headers["content-type"] = "application/json";
      headers["content-length"] = String(Buffer.byteLength(serialized));
      timeout = 15_000;
      break;
    default:
      return assertNever(input);
  }
  return new Promise((resolve, reject) => {
    const fail = () => reject(new ChatListeningError("source_unavailable"));
    const local = ["scout.local", "localhost"].includes(url.hostname);
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      method: input.method, headers, signal: AbortSignal.timeout(timeout),
      lookup: local ? (_host, options, callback) => options.all
        ? callback(null, [{ address: "127.0.0.1", family: 4 }]) : callback(null, "127.0.0.1", 4) : undefined,
    }, response => {
      const status = response.statusCode ?? 503;
      const conflict = input.method === "GET" && status === 409;
      const success = input.method === "GET" ? status === 200 : status >= 200 && status < 300;
      if (!success && !conflict) { response.resume(); resolve({ status, body: null }); return; }
      let size = 0; const chunks: Buffer[] = [];
      response.on("data", chunk => {
        size += chunk.length;
        if (size > (conflict ? 1024 : ROOM_LISTENING_RESPONSE_BYTES)) {
          if (conflict) resolve({ status, body: null }); else fail();
          response.destroy();
        } else chunks.push(Buffer.from(chunk));
      });
      response.on("error", fail);
      response.on("end", () => {
        try {
          const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          resolve({ status, body: conflict ? conflictBody(body) : body });
        } catch {
          if (conflict) resolve({ status, body: null });
          else reject(new ChatListeningError("source_invalid_response"));
        }
      });
    });
    request.on("error", fail);
    request.end(serialized);
  });
}

function assertNever(_value: never): never {
  throw new Error("Unsupported room request");
}

function requirePage(result: RoomHttpResponse) {
  if (result.status !== 200) throw new ChatListeningError([401, 403, 410].includes(result.status) ? "membership_denied"
    : result.status === 409 ? conflictBody(result.body)?.error ?? "source_history_gap" : result.status === 429 ? "source_rate_limited" : "source_unavailable", [401, 403, 410].includes(result.status));
  const page = result.body;
  if (!isObject(page) || !Array.isArray(page.messages) || page.messages.length > 100 || typeof page.nextCursor !== "string" || page.nextCursor.length > 16384) throw new ChatListeningError("source_invalid_response");
  return { nextCursor: page.nextCursor, messages: page.messages as unknown[],
    channelId: page.channelId, protocol: page.protocol, hasMore: page.hasMore,
    observerSupported: page.observerSupported, credentialExpiresAt: page.credentialExpiresAt,
    membership: isObject(page.membership) ? page.membership : undefined };
}
function requireWriteResult(result: RoomHttpResponse) {
  if (result.status >= 200 && result.status < 300) return isObject(result.body) ? result.body : {};
  if ([401, 403, 410].includes(result.status)) throw new ChatListeningError("membership_denied", true);
  if (result.status === 429) throw new ChatListeningError("source_rate_limited");
  if (result.status >= 400 && result.status < 500) throw new ChatListeningError("post_rejected");
  throw new ChatListeningError("source_unavailable");
}

/** Portable HTTP-only ingestion + runtime-proxied writes: local/mesh rooms expose
 * listening; hosted Chat already has indexed feed/poll cursors. */
export function createRoomHttpSource(get: RoomHttpGet = getRoomHttp, post: RoomHttpPost = postRoomHttp): ChatListeningSource {
  return { async read(member, saved, owner, recovery) {
    let mode: "listening" | "hosted" = "listening", cursor: string | undefined;
    if (saved !== null) {
      let decoded: unknown; try { decoded = JSON.parse(saved); } catch { throw new ChatListeningError("source_cursor_invalid"); }
      if (!isObject(decoded) || decoded.v !== 3) throw new ChatListeningError("source_cursor_upgrade_required");
      if ((decoded.mode !== "listening" && decoded.mode !== "hosted") || typeof decoded.cursor !== "string") throw new ChatListeningError("source_cursor_invalid");
      mode = decoded.mode; cursor = decoded.cursor;
    }
    let result = await get(member, mode === "hosted" ? "poll" : "listening", { ...(cursor ? { cursor } : {}), ...(mode === "listening" && cursor?.startsWith("room.v1.") && recovery?.afterMessageId ? { afterMessageId: recovery.afterMessageId } : {}), limit: "100", observe: "1" });
    if (saved === null && result.status === 404) {
      // Only hosted's retained, monotonic hchat cursor is a supported fallback.
      // Never silently fall back to local's lossy newest-window polling.
      result = await get(member, "feed", { limit: "1" });
      mode = "hosted";
    }
    const page = requirePage(result);
    if (mode === "hosted" && (page.observerSupported !== true || (saved === null && !page.nextCursor.startsWith("hchat.v1.")))) throw new ChatListeningError("room_api_upgrade_required");
    if (page.channelId !== member.channelId) throw new ChatListeningError("source_invalid_response");
    if (mode === "listening" && (page.protocol !== "room-listening.v1" || page.membership?.actorId !== member.actorId
      || page.membership?.space !== member.space)) throw new ChatListeningError("membership_denied");
    const expiresAt = mode === "listening" ? page.membership?.expiresAt
      : page.credentialExpiresAt === undefined ? Number.MAX_SAFE_INTEGER : page.credentialExpiresAt;
    if (typeof expiresAt !== "number" || !Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw new ChatListeningError("membership_denied");
    if (saved !== null && page.hasMore && page.nextCursor === cursor) throw new ChatListeningError("source_cursor_stalled");
    const identities = new Set([member.actorId, owner]);
    const byId = new Map<string, string>();
    const validated = page.messages.map(message => {
      if (!isObject(message) || typeof message.id !== "string" || typeof message.actorId !== "string" || typeof message.body !== "string"
        || typeof message.createdAt !== "number" || !Number.isFinite(message.createdAt)) throw new ChatListeningError("source_invalid_response");
      byId.set(message.id, message.actorId);
      return { id: message.id, actorId: message.actorId, body: message.body, createdAt: message.createdAt,
        threadRootId: message.threadRootId, bodyTruncated: message.bodyTruncated, mentions: message.mentions,
        replyActorId: typeof message.replyActorId === "string" ? message.replyActorId : undefined,
        replyToMessageId: typeof message.replyToMessageId === "string" ? message.replyToMessageId : undefined };
    });
    let contextBudget = 4;
    const messages: ListeningMessage[] = [];
    for (const m of saved === null ? [] : validated) {
      let root: string | null = typeof m.threadRootId === "string" ? m.threadRootId : m.replyToMessageId ? null : m.id;
      let replyActor = m.replyActorId ?? (m.replyToMessageId && byId.get(m.replyToMessageId));
      if (mode === "hosted" && m.replyToMessageId && contextBudget-- > 0) {
        const context = await get(member, `messages/${encodeURIComponent(m.id)}/context`).catch(() => ({ status: 503, body: null }));
        if (context.status === 200 && isObject(context.body) && Array.isArray(context.body.messages)) {
          root = typeof context.body.rootMessageId === "string" ? context.body.rootMessageId : null;
          const parent: unknown = context.body.messages.find((p: unknown) => isObject(p) && p.id === m.replyToMessageId);
          replyActor = isObject(parent) && typeof parent.actorId === "string" ? parent.actorId : undefined;
        }
      }
      messages.push({ id: m.id, actorId: m.actorId, body: m.body, createdAt: m.createdAt,
        ...(m.bodyTruncated === true ? { bodyTruncated: true } : {}),
        replyToMessageId: m.replyToMessageId ?? undefined, threadRootId: root,
        relevance: identities.has(m.actorId) ? null : Array.isArray(m.mentions) && m.mentions.some((mention: unknown) => isObject(mention) && typeof mention.actorId === "string" && identities.has(mention.actorId)) ? "mention"
          : replyActor && identities.has(replyActor) ? "direct-reply" : null });
    }
    return { cursor: JSON.stringify({ v: 3, mode, cursor: page.nextCursor }), messages, hasMore: page.hasMore === true,
      expiresAt };
  },
  async post(member, input) {
    const result = requireWriteResult(await post(member, "messages", {
      requestId: input.requestId,
      body: input.body,
      ...(input.replyToMessageId ? { replyToMessageId: input.replyToMessageId } : {}),
      ...(input.mentionActorIds?.length ? { mentionActorIds: input.mentionActorIds } : {}),
    }));
    const message = isObject(result.message) ? result.message : null;
    return {
      requestId: input.requestId,
      message: message ? {
        id: typeof message.id === "string" ? message.id : "",
        actorId: typeof message.actorId === "string" ? message.actorId : member.actorId,
        body: typeof message.body === "string" ? message.body : input.body,
        ...(typeof message.createdAt === "number" ? { createdAt: message.createdAt } : {}),
        ...(typeof message.replyToMessageId === "string" ? { replyToMessageId: message.replyToMessageId } : {}),
      } : null,
    };
  },
  async react(member, input) {
    requireWriteResult(await post(member, input.remove ? "reactions/remove" : "reactions", {
      requestId: input.requestId,
      messageId: input.messageId,
      emoji: input.emoji,
    }));
    return { ok: true, requestId: input.requestId, messageId: input.messageId, emoji: input.emoji, removed: Boolean(input.remove) };
  } };
}
