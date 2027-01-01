/**
 * The Messages card (`ui://scout/rooms.html`), shown by `message_inbox`,
 * `message_channel`, `broker_feed`, `room_read`, `room_convene`,
 * `chat_status` and `chat_catch_up`.
 *
 * It answers "what's new": the five latest messages, or for chat status the
 * rooms this agent listens to. Replies go through the chat, not the card.
 */
import { str } from "./ui-kit.ts";
import type { CallToolResult } from "./host-bridge.ts";
import { channelRead, messagesPath, type ChannelQuery } from "./channel-read.ts";
import { openCardLink } from "./work-link.ts";
import { Card, ROW_CAP, age, empty, esc, header, noRuntime, more, plural, resultText, rows, runtimeUnavailable, skeleton, type Row, type Tone } from "./card.ts";

type Kind = "inbox" | "channel" | "feed" | "room" | "chat";
type Message = Record<string, unknown>;

let kind: Kind = "inbox";
let conversationId: string | null = null;
let messages = "/messages";
let scope: string | null = null;
let items: Row[] = [];
let total = 0;
let failure: { text: string; down: boolean } | null = null;
let ready = false;
let channel: ReturnType<typeof channelRead> = null;
let refreshing = false;

const card = new Card("Messages", draw);

function when(m: Message): number | null {
  for (const key of ["createdAt", "ts", "at", "updatedAt"]) {
    const value = m[key];
    if (typeof value === "number" && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
    if (typeof value === "string" && Number.isFinite(Date.parse(value))) return Date.parse(value);
  }
  return null;
}

function messageRow(m: Message, showChannel: boolean): Row {
  const severity = str(m.severity);
  const tone: Tone = severity === "error" ? "bad" : severity === "warning" || severity === "attention" ? "need" : "idle";
  return {
    tone,
    title: str(m.body) ?? str(m.text) ?? str(m.title) ?? str(m.summary) ?? "(no text)",
    meta: [
      str(m.senderId) ?? str(m.author) ?? str(m.actorId) ?? str(m.from) ?? str(m.agentId),
      showChannel ? str(m.channel) : null,
      str(m.title) && str(m.summary) ? str(m.summary) : null,
    ],
    age: age(when(m)),
  };
}

function pick(sc: Message): Kind {
  if (sc._operation === "room_read" || sc._operation === "room_convene" || sc.room || sc.roomId) return "room";
  if (sc.view === "chat_status" || sc.view === "chat_catch_up" || Array.isArray(sc.subscriptions)) return Array.isArray(sc.messages) ? "inbox" : "chat";
  if (Array.isArray(sc.items) && !Array.isArray(sc.messages)) return "feed";
  if (sc.view === "channel" || (typeof sc.channel === "string" && !sc.senderId)) return "channel";
  return "inbox";
}

async function refresh(): Promise<void> {
  if (!channel || refreshing) return;
  const query = channel.query;
  refreshing = true;
  card.render();
  const result = await card.call({ name: "scout_rooms_snapshot", arguments: query })
    .catch(() => ({ isError: true, content: [] }));
  refreshing = false;
  if (channel?.query === query) hydrate(result, query);
  else card.render();
}

function hydrate(result: CallToolResult, query?: ChannelQuery): void {
  ready = true;
  const sc = (result.structuredContent ?? {}) as Message & {
    subscriptions?: Message[]; rooms?: Message[]; chatStatus?: { subscriptions?: Message[] };
    room?: Message & { messages?: Message[] }; items?: Message[]; messages?: Message[]; entries?: Message[];
  };
  kind = query ? "channel" : pick(sc);
  conversationId = null;
  messages = messagesPath(sc.senderId);
  channel = kind === "channel" ? channelRead(result, query) : null;
  if (channel?.error) {
    failure = { text: channel.error, down: false };
    card.render();
    return;
  }
  if (result.isError) {
    failure = { text: resultText(result, 240) || "Scout did not answer.", down: runtimeUnavailable(result) };
    card.render();
    return;
  }
  failure = null;
  if (kind === "channel" || kind === "room") conversationId = str(sc.conversationId) ?? str(sc.room?.conversationId);
  if (kind === "chat") {
    const subs: Message[] = sc.subscriptions ?? sc.rooms ?? sc.chatStatus?.subscriptions ?? [];
    total = subs.length;
    scope = str(sc.agentId);
    items = subs.slice(0, ROW_CAP).map((s) => {
      const unread = typeof s.pendingCount === "number" ? s.pendingCount : typeof s.unread === "number" ? s.unread : 0;
      return {
        tone: unread > 0 ? "need" : s.connected === false ? "off" : "idle",
        title: str(s.roomName) ?? str(s.channel) ?? str(s.subscriptionId) ?? str(s.id) ?? "Room",
        meta: [unread ? `${unread} unread` : "caught up", str(s.state), str(s.policy)],
      } satisfies Row;
    });
  } else {
    const list: Message[] = (kind === "feed" ? sc.items : sc.messages ?? sc.items ?? sc.entries ?? sc.room?.messages) ?? [];
    const sorted = [...list].sort((a, b) => (when(b) ?? 0) - (when(a) ?? 0));
    total = sorted.length;
    scope = kind === "room" ? str(sc.room?.name) ?? str(sc.room?.title) ?? str(sc.roomId) : kind === "channel" ? str(sc.channel) : kind === "feed" ? "activity" : "inbox";
    items = sorted.slice(0, ROW_CAP).map((m) => messageRow(m, kind === "inbox" || kind === "feed"));
  }
  card.render();
}

function openPath(): string {
  if (kind === "inbox") return messages;
  if (kind === "feed") return "/ops/tail";
  return conversationId ? `/c/${encodeURIComponent(conversationId)}` : "/chats";
}

function draw(): string {
  const identity = channel?.identity ? `<div class="c-read">${esc(channel.identity)}</div>` : "";
  const actions = [
    channel && card.can("tools") ? { id: "refresh", label: "Refresh", disabled: refreshing, run: refresh } : null,
    openAction(),
  ];
  if (failure) {
    if (failure.down) return noRuntime(card, "Messages");
    return header("Messages", channel?.query.channel) + empty("Scout could not read messages.", failure.text) + identity + card.footer(null, actions);
  }
  if (!ready) return header("Messages", null, "reading…") + skeleton(3);
  const name = kind === "chat" ? "Chat" : kind === "feed" ? "Activity" : "Messages";
  const body = items.length
    ? rows(items) + (total > ROW_CAP ? more(`+ ${total - ROW_CAP} more`) : "")
    : empty(kind === "chat" ? "Not listening to any room." : "Nothing new.", kind === "chat" ? null : "No messages here yet.");
  const note = kind === "chat" ? null : total ? plural(total, kind === "feed" ? "item" : "message") : null;
  return header(name, scope) + body + identity + card.footer(note, actions);
}

function openAction() {
  const url = card.page(openPath());
  const label = kind === "inbox" ? "Open messages" : kind === "feed" ? "Open activity" : conversationId ? "Open conversation" : "Open chats";
  return card.linkable(url) ? { id: "open", label, run: () => openCardLink(card, url) } : null;
}

card.start({ result: hydrate });
