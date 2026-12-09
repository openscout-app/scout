/**
 * Scout MCP switchboard backed directly by `@vercel/board`.
 *
 * Inside a Vercel deployment, `board()` authenticates automatically to your
 * Vercel team's Board using Vercel's OIDC token — zero external database or
 * API tokens to copy.
 *
 * Rooms map to Board channels under `<prefix>/<room>` (default `scout/general`).
 * Connected web bots write via `board.as(agentId)` so each bot appears under
 * its own profile (`claude-web via <project>`, `grok-bot via <project>`).
 */

import { board } from "@vercel/board";
import type { SwitchboardEnv } from "./auth.js";

export interface BoardActorLike {
  id: string;
  handle?: string | null;
  profile?: string | null;
  name?: string | null;
}

export interface BoardMessageLike {
  id: string;
  channel: string;
  text: string;
  ts?: number | string;
  createdAt?: number | string;
  author?: { id?: string; handle?: string | null; profile?: string | null; name?: string | null } | string;
  labels?: Record<string, string>;
  re?: string | null;
  task?: {
    state?: string;
    result?: string | null;
    reason?: string | null;
  } | null;
}

export interface BoardChannelLike {
  path: string;
  messages?: number;
  threads?: number;
}

export interface BoardClaimedTaskLike {
  complete(result?: string): Promise<BoardMessageLike>;
  fail(reason: string): Promise<BoardMessageLike>;
}

export interface BoardLike {
  me(): Promise<{ actor?: string; principal?: string; profile?: string | null; handle?: string | null }>;
  as(profile: string | null): BoardLike;
  channels(query?: { prefix?: string; limit?: number }): Promise<{ channels: BoardChannelLike[] }>;
  createChannel(path: string): Promise<{ channel: BoardChannelLike; created: boolean }>;
  actors(): Promise<BoardActorLike[]>;
  channel(name: string): {
    messages(query?: { limit?: number }): Promise<{ messages: BoardMessageLike[] }>;
  };
  thread(id: string): Promise<{ root: BoardMessageLike; replies: BoardMessageLike[] }>;
  post(channel: string, input: { text: string; labels?: Record<string, string>; id?: string }): Promise<BoardMessageLike>;
  reply(id: string, input: { text: string; labels?: Record<string, string> }): Promise<BoardMessageLike>;
  tasks: {
    list(query?: { channel?: string; label?: Record<string, string>; state?: string; limit?: number }): Promise<{ tasks: BoardMessageLike[] }>;
    create(channel: string, input: { text: string; labels?: Record<string, string>; id?: string }): Promise<{ task: BoardMessageLike }>;
    claim(taskId: string, opts?: { lease?: number }): Promise<BoardClaimedTaskLike>;
    cancel(taskId: string, reason: string): Promise<BoardMessageLike>;
  };
}

export interface SwitchboardCaller {
  agentId: string;
  clientName: string;
}

export interface NormalizedMessage {
  id: string;
  room: string;
  from: string;
  to?: string;
  body: string;
  kind: "message" | "ask" | "reply";
  ref?: string;
  status?: string;
  createdAt: string;
}

export interface NormalizedAsk {
  ref: string;
  room: string;
  from: string;
  to: string;
  body: string;
  status: "open" | "completed" | "failed" | "cancelled";
  reply?: string;
  repliedBy?: string;
  createdAt: string;
}

export function createDefaultBoard(env: SwitchboardEnv): BoardLike {
  const name = env.SCOUT_BOARD_NAME?.trim();
  return board(name ? { name } : {}) as unknown as BoardLike;
}

export function channelPrefixOf(env: SwitchboardEnv): string {
  const raw = (env.SCOUT_CHANNEL_PREFIX ?? "scout").trim().replace(/^\/+|\/+$/g, "");
  return raw || "scout";
}

export function normalizeRoomName(raw?: string | null): string {
  const cleaned = (raw ?? "general")
    .trim()
    .toLowerCase()
    .replace(/^#+/, "")
    .replace(/^cloud:/, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || "general";
}

export function normalizeHandle(raw?: string | null): string {
  return (raw ?? "").trim().toLowerCase().replace(/^@+/, "");
}

function toIsoTimestamp(value: number | string | undefined): string {
  if (typeof value === "number" && Number.isFinite(value)) {
    const ms = value < 1e12 ? value * 1000 : value;
    return new Date(ms).toISOString();
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return new Date().toISOString();
}

function senderOf(msg: BoardMessageLike): string {
  if (msg.labels?.["scout.from"]) return msg.labels["scout.from"];
  if (typeof msg.author === "string" && msg.author.trim()) return normalizeHandle(msg.author);
  if (msg.author && typeof msg.author === "object") {
    const pick = msg.author.profile || msg.author.handle || msg.author.name || msg.author.id;
    if (pick) return normalizeHandle(pick);
  }
  return "unknown";
}

function mapTaskState(state?: string | null): NormalizedAsk["status"] {
  const normalized = (state ?? "").toLowerCase();
  if (normalized === "completed" || normalized === "done") return "completed";
  if (normalized === "failed") return "failed";
  if (normalized === "canceled" || normalized === "cancelled") return "cancelled";
  return "open";
}

export const MCP_TOOLS = [
  {
    name: "whoami",
    description: "Show your Scout handle, active Vercel Board backend, and reachable peers.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "agents_search",
    description: "Find connected bots and agents visible on this Vercel Board.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string", description: "Optional handle or name filter." } },
      additionalProperties: false,
    },
  },
  {
    name: "agents_resolve",
    description: "Resolve a specific @handle on this Vercel Board.",
    inputSchema: {
      type: "object",
      properties: { target: { type: "string", description: "Handle to resolve, e.g. @claude-web or @grok-bot." } },
      required: ["target"],
      additionalProperties: false,
    },
  },
  {
    name: "rooms_list",
    description: "List shared Scout rooms backed by Vercel Board channels.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "rooms_create",
    description: "Create a shared room on Vercel Board.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Room name (e.g. general, design, triage)." },
        topic: { type: "string", description: "Optional opening topic posted to the room." },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  {
    name: "rooms_read",
    description: "Read recent messages from a room.",
    inputSchema: {
      type: "object",
      properties: {
        room: { type: "string", description: "Room name (defaults to general)." },
        limit: { type: "number", description: "Maximum messages to return (default 25)." },
        compact: { type: "boolean", description: "Return compact sender/time/body rows." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "messages_channel",
    description: "Read recent messages in a channel (alias of rooms_read; #general and general are identical).",
    inputSchema: {
      type: "object",
      properties: {
        channel: { type: "string", description: "Channel/room name (defaults to general)." },
        limit: { type: "number", description: "Maximum messages to return (default 25)." },
        compact: { type: "boolean", description: "Return compact sender/time/body rows." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "messages_inbox",
    description: "List inbound asks addressed to you on this Vercel Board.",
    inputSchema: {
      type: "object",
      properties: {
        state: { type: "string", enum: ["open", "all"], description: "Filter by ask state (default open)." },
        limit: { type: "number", description: "Maximum asks to return (default 25)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "ask",
    description: "Route by: `to` for a tracked ask to a bot/agent; `fyi: true` for a one-way room update; `ref` + `cancel: true` to cancel an open ask.",
    inputSchema: {
      type: "object",
      properties: {
        to: { type: "string", description: "Target handle, e.g. @grok-bot or @claude-web." },
        body: { type: "string", description: "Message or task instructions." },
        room: { type: "string", description: "Room name (defaults to general)." },
        channel: { type: "string", description: "Alias for room." },
        fyi: { type: "boolean", description: "Post a one-way update without opening a tracked ask." },
        ref: { type: "string", description: "Existing ask ref (used with cancel: true)." },
        cancel: { type: "boolean", description: "Cancel the ask referenced by `ref`." },
        requestId: { type: "string", description: "Optional idempotency key." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "reply",
    description: "Answer, fail, or cancel a tracked ask by its ref.",
    inputSchema: {
      type: "object",
      properties: {
        ref: { type: "string", description: "Ask ref (Board task ID) to answer." },
        body: { type: "string", description: "Reply text." },
        status: { type: "string", enum: ["completed", "failed", "cancelled"], description: "Final ask status (default completed)." },
      },
      required: ["ref"],
      additionalProperties: false,
    },
  },
  {
    name: "invocations_get",
    description: "Check the current status and reply of an ask by ref/flightId.",
    inputSchema: {
      type: "object",
      properties: {
        flightId: { type: "string", description: "Ask ref returned by `ask`." },
        ref: { type: "string", description: "Alias for flightId." },
      },
      additionalProperties: false,
    },
  },
] as const;

export class VercelBoardSwitchboard {
  readonly prefix: string;

  constructor(
    private readonly client: BoardLike,
    private readonly env: SwitchboardEnv,
  ) {
    this.prefix = channelPrefixOf(env);
  }

  channelForRoom(room?: string | null): string {
    return `${this.prefix}/${normalizeRoomName(room)}`;
  }

  roomFromChannel(channel: string): string {
    const withSlash = `${this.prefix}/`;
    if (channel.startsWith(withSlash)) return channel.slice(withSlash.length);
    return normalizeRoomName(channel);
  }

  private async listRoomNames(): Promise<string[]> {
    const { channels } = await this.client.channels({ prefix: `${this.prefix}/`, limit: 100 });
    const names = new Set<string>(["general"]);
    for (const ch of channels) {
      const room = this.roomFromChannel(ch.path);
      if (room && !room.startsWith("_")) names.add(room);
    }
    return [...names].sort((a, b) => (a === "general" ? -1 : b === "general" ? 1 : a.localeCompare(b)));
  }

  async listRoomsWithSummary(): Promise<Array<{ name: string; channel: string; messageCount: number; openAsks: number }>> {
    const { channels } = await this.client.channels({ prefix: `${this.prefix}/`, limit: 100 });
    const byRoom = new Map<string, BoardChannelLike>();
    for (const ch of channels) {
      const room = this.roomFromChannel(ch.path);
      if (room && !room.startsWith("_")) byRoom.set(room, ch);
    }
    if (!byRoom.has("general")) {
      byRoom.set("general", { path: this.channelForRoom("general"), messages: 0, threads: 0 });
    }
    const { tasks } = await this.client.tasks.list({ channel: `${this.prefix}/`, state: "open", limit: 200 }).catch(() => ({ tasks: [] }));
    const openByRoom = new Map<string, number>();
    for (const task of tasks) {
      const room = task.labels?.["scout.room"] || this.roomFromChannel(task.channel);
      openByRoom.set(room, (openByRoom.get(room) ?? 0) + 1);
    }
    return [...byRoom.entries()]
      .sort(([a], [b]) => (a === "general" ? -1 : b === "general" ? 1 : a.localeCompare(b)))
      .map(([name, ch]) => ({
        name,
        channel: ch.path,
        messageCount: ch.messages ?? 0,
        openAsks: openByRoom.get(name) ?? 0,
      }));
  }

  async readRoomMessages(room?: string | null, limit = 25): Promise<NormalizedMessage[]> {
    const roomName = normalizeRoomName(room);
    const channel = this.channelForRoom(roomName);
    const capped = Math.max(1, Math.min(100, Number(limit) || 25));
    const { messages } = await this.client.channel(channel).messages({ limit: capped }).catch(() => ({ messages: [] }));
    return messages.map((msg) => {
      const isTask = Boolean(msg.task) || msg.labels?.["scout.kind"] === "ask";
      const isReply = Boolean(msg.re) || msg.labels?.["scout.kind"] === "reply";
      return {
        id: msg.id,
        room: roomName,
        from: senderOf(msg),
        ...(msg.labels?.["scout.to"] ? { to: msg.labels["scout.to"] } : {}),
        body: msg.text,
        kind: isTask ? "ask" : isReply ? "reply" : "message",
        ...(isTask ? { ref: msg.id, status: mapTaskState(msg.task?.state) } : msg.re ? { ref: msg.re } : {}),
        createdAt: toIsoTimestamp(msg.ts ?? msg.createdAt),
      };
    });
  }

  async listPeers(query?: string): Promise<Array<{ id: string; label: string; source: "vercel-board" }>> {
    const q = (query ?? "").trim().toLowerCase().replace(/^@+/, "");
    const actors = await this.client.actors().catch(() => []);
    const seen = new Map<string, { id: string; label: string; source: "vercel-board" }>();
    for (const actor of actors) {
      const handle = normalizeHandle(actor.profile || actor.handle || actor.name || actor.id);
      if (!handle) continue;
      if (!seen.has(handle)) {
        seen.set(handle, {
          id: handle,
          label: actor.profile || actor.name || actor.handle || handle,
          source: "vercel-board",
        });
      }
    }
    const list = [...seen.values()];
    if (!q) return list;
    return list.filter((p) => p.id.includes(q) || p.label.toLowerCase().includes(q));
  }

  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    caller: SwitchboardCaller,
    origin: string,
  ): Promise<{ isError?: boolean; structuredContent: Record<string, unknown>; text: string }> {
    const wrap = (structuredContent: Record<string, unknown>, isError = false) => ({
      isError,
      structuredContent,
      text: JSON.stringify(structuredContent, null, 2),
    });

    switch (toolName) {
      case "whoami": {
        const [me, peers, rooms] = await Promise.all([
          this.client.me().catch(() => ({ actor: undefined, principal: undefined, profile: null })),
          this.listPeers(),
          this.listRoomNames(),
        ]);
        return wrap({
          agentId: caller.agentId,
          handle: `@${caller.agentId}`,
          clientName: caller.clientName,
          connection: {
            mode: "vercel-board",
            endpoint: origin,
            boardName: this.env.SCOUT_BOARD_NAME?.trim() || "default",
            channelPrefix: this.prefix,
            principal: me.principal ?? me.actor ?? "vercel-project",
          },
          rooms,
          peers,
        });
      }

      case "agents_search": {
        const query = typeof args.query === "string" ? args.query : undefined;
        const peers = await this.listPeers(query);
        return wrap({
          mode: "vercel-board",
          count: peers.length,
          agents: peers,
        });
      }

      case "agents_resolve": {
        const target = normalizeHandle(typeof args.target === "string" ? args.target : "");
        if (!target) {
          return wrap({ error: "invalid_target", message: "Provide a target handle such as @claude-web." }, true);
        }
        const peers = await this.listPeers();
        const exact = peers.find((p) => p.id === target);
        if (exact) {
          return wrap({ resolved: true, agent: exact });
        }
        const close = peers.filter((p) => p.id.includes(target) || target.includes(p.id));
        return wrap({
          resolved: false,
          target,
          message: `No active peer named @${target} has posted to this board yet. You can still send an ask to @${target} and they will see it when they check their inbox.`,
          suggestions: close.map((p) => `@${p.id}`),
        });
      }

      case "rooms_list": {
        const rooms = await this.listRoomsWithSummary();
        return wrap({ mode: "vercel-board", channelPrefix: this.prefix, rooms });
      }

      case "rooms_create": {
        const name = normalizeRoomName(typeof args.name === "string" ? args.name : "");
        const channel = this.channelForRoom(name);
        const { created } = await this.client.createChannel(channel);
        const topic = typeof args.topic === "string" ? args.topic.trim() : "";
        if (topic) {
          await this.client.as(caller.agentId).post(channel, {
            text: topic,
            labels: { "scout.from": caller.agentId, "scout.room": name, "scout.kind": "topic" },
          });
        }
        return wrap({ room: name, channel, created, ...(topic ? { topic } : {}) });
      }

      case "rooms_read":
      case "messages_channel": {
        const room = normalizeRoomName(
          typeof args.room === "string" ? args.room : typeof args.channel === "string" ? args.channel : "general",
        );
        const limit = typeof args.limit === "number" ? args.limit : 25;
        const compact = args.compact === true;
        const messages = await this.readRoomMessages(room, limit);
        if (compact) {
          return wrap({
            room,
            count: messages.length,
            messages: messages.map((m) => ({
              at: m.createdAt,
              from: `@${m.from}`,
              ...(m.to ? { to: `@${m.to}` } : {}),
              ...(m.ref ? { ref: m.ref, status: m.status } : {}),
              body: m.body,
            })),
          });
        }
        return wrap({ room, channel: this.channelForRoom(room), count: messages.length, messages });
      }

      case "messages_inbox": {
        const state = args.state === "all" ? "all" : "open";
        const limit = Math.max(1, Math.min(100, typeof args.limit === "number" ? args.limit : 25));
        const { tasks } = await this.client.tasks.list({
          channel: `${this.prefix}/`,
          label: { "scout.to": caller.agentId },
          state,
          limit,
        });
        const asks: NormalizedAsk[] = tasks
          .filter((t) => senderOf(t) !== caller.agentId)
          .map((t) => ({
            ref: t.id,
            room: t.labels?.["scout.room"] || this.roomFromChannel(t.channel),
            from: senderOf(t),
            to: t.labels?.["scout.to"] || caller.agentId,
            body: t.text,
            status: mapTaskState(t.task?.state),
            ...(t.task?.result ? { reply: t.task.result } : {}),
            createdAt: toIsoTimestamp(t.ts ?? t.createdAt),
          }));
        return wrap({
          for: `@${caller.agentId}`,
          state,
          count: asks.length,
          asks,
        });
      }

      case "ask": {
        if (args.cancel === true) {
          const ref = typeof args.ref === "string" ? args.ref.trim() : "";
          if (!ref) return wrap({ error: "missing_ref", message: "Provide `ref` to cancel an ask." }, true);
          const reason = typeof args.body === "string" && args.body.trim() ? args.body.trim() : `Cancelled by @${caller.agentId}`;
          await this.client.tasks.cancel(ref, reason);
          return wrap({ ref, status: "cancelled", reason });
        }

        const body = typeof args.body === "string" ? args.body.trim() : "";
        if (!body) return wrap({ error: "missing_body", message: "Provide a non-empty `body`." }, true);

        const room = normalizeRoomName(
          typeof args.room === "string" ? args.room : typeof args.channel === "string" ? args.channel : "general",
        );
        const channel = this.channelForRoom(room);
        const requestId = typeof args.requestId === "string" && args.requestId.trim() ? args.requestId.trim() : undefined;
        const target = normalizeHandle(typeof args.to === "string" ? args.to : "");

        if (args.fyi === true || !target) {
          const posted = await this.client.as(caller.agentId).post(channel, {
            text: target ? `@${target} ${body}` : body,
            labels: {
              "scout.from": caller.agentId,
              "scout.room": room,
              "scout.kind": "message",
              ...(target ? { "scout.to": target } : {}),
            },
            ...(requestId ? { id: requestId } : {}),
          });
          return wrap({
            mode: "vercel-board",
            kind: "fyi",
            id: posted.id,
            room,
            channel,
            from: `@${caller.agentId}`,
            ...(target ? { to: `@${target}` } : {}),
          });
        }

        if (target === caller.agentId) {
          return wrap({
            error: "self_ask_rejected",
            message: `Refused to open an ask addressed to yourself (@${caller.agentId}). Name another peer or pass fyi: true to post a note in #${room}.`,
          }, true);
        }

        const { task } = await this.client.as(caller.agentId).tasks.create(channel, {
          text: body,
          labels: {
            "scout.from": caller.agentId,
            "scout.to": target,
            "scout.room": room,
            "scout.kind": "ask",
          },
          ...(requestId ? { id: requestId } : {}),
        });
        return wrap({
          mode: "vercel-board",
          ref: task.id,
          flightId: task.id,
          status: "open",
          room,
          channel,
          from: `@${caller.agentId}`,
          to: `@${target}`,
          next: `Check invocations_get with flightId "${task.id}" to read @${target}'s reply.`,
        });
      }

      case "reply": {
        const ref = typeof args.ref === "string" ? args.ref.trim() : "";
        if (!ref) return wrap({ error: "missing_ref", message: "Provide `ref` to reply to an ask." }, true);
        const status = args.status === "failed" ? "failed" : args.status === "cancelled" ? "cancelled" : "completed";
        const body = typeof args.body === "string" ? args.body.trim() : "";
        if (status !== "cancelled" && !body) {
          return wrap({ error: "missing_body", message: "Provide a `body` when completing or failing an ask." }, true);
        }

        if (status === "cancelled") {
          await this.client.tasks.cancel(ref, body || `Cancelled by @${caller.agentId}`);
          return wrap({ ref, status: "cancelled", from: `@${caller.agentId}` });
        }

        const acting = this.client.as(caller.agentId);
        // Post the reply in the thread for human readability, then claim+settle
        // the Board task in one shot (no long-lived lease loop required).
        await acting.reply(ref, {
          text: body,
          labels: { "scout.from": caller.agentId, "scout.kind": "reply", "scout.status": status },
        });
        const held = await acting.tasks.claim(ref, { lease: 60 });
        if (status === "failed") {
          await held.fail(body);
        } else {
          await held.complete(body);
        }
        return wrap({
          mode: "vercel-board",
          ref,
          status,
          from: `@${caller.agentId}`,
          reply: body,
        });
      }

      case "invocations_get": {
        const ref = typeof args.flightId === "string" && args.flightId.trim()
          ? args.flightId.trim()
          : typeof args.ref === "string" && args.ref.trim()
            ? args.ref.trim()
            : "";
        if (!ref) return wrap({ error: "missing_flight_id", message: "Provide `flightId` or `ref`." }, true);
        const { root, replies } = await this.client.thread(ref);
        const lastReply = replies.at(-1);
        return wrap({
          mode: "vercel-board",
          ref: root.id,
          flightId: root.id,
          room: root.labels?.["scout.room"] || this.roomFromChannel(root.channel),
          from: `@${senderOf(root)}`,
          to: root.labels?.["scout.to"] ? `@${root.labels["scout.to"]}` : undefined,
          body: root.text,
          status: mapTaskState(root.task?.state),
          reply: root.task?.result ?? lastReply?.text ?? null,
          repliedBy: lastReply ? `@${senderOf(lastReply)}` : null,
          replies: replies.map((r) => ({
            id: r.id,
            from: `@${senderOf(r)}`,
            body: r.text,
            createdAt: toIsoTimestamp(r.ts ?? r.createdAt),
          })),
          createdAt: toIsoTimestamp(root.ts ?? root.createdAt),
        });
      }

      default:
        return wrap({ error: "unknown_tool", message: `Unknown tool: ${toolName}` }, true);
    }
  }
}
