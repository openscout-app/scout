/**
 * The Messages card (`ui://scout/rooms.html`), shown by `message_inbox`,
 * `message_channel`, `broker_feed`, `room_read`, `room_convene`,
 * `chat_status` and `chat_catch_up`.
 *
 * It answers "what's new": the five latest messages, or for chat status the
 * rooms this agent listens to. Replies go through the chat, not the card.
 */
import type { CallToolResult } from "./host-bridge.ts";
import { Card, ROW_CAP, age, empty, header, more, plural, resultText, rows, runtimeUnavailable, skeleton, type Row, type Tone } from "./card.ts";

type Kind = "inbox" | "channel" | "feed" | "room" | "chat";
type Message = Record<string, unknown>;

let kind: Kind = "inbox";
let scope: string | null = null;
let items: Row[] = [];
let total = 0;
let failure: { text: string; down: boolean } | null = null;
let ready = false;

const card = new Card("Messages", draw);

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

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

function pick(sc: Record<string, any>): Kind {
  if (sc._operation === "room_read" || sc._operation === "room_convene" || sc.room || sc.roomId) return "room";
  if (sc.view === "chat_status" || sc.view === "chat_catch_up" || Array.isArray(sc.subscriptions)) return Array.isArray(sc.messages) ? "inbox" : "chat";
  if (Array.isArray(sc.items) && !Array.isArray(sc.messages)) return "feed";
  if (typeof sc.channel === "string" && !sc.senderId) return "channel";
  return "inbox";
}

function hydrate(result: CallToolResult): void {
  ready = true;
  if (result.isError) {
    failure = { text: resultText(result, 240) || "Scout did not answer.", down: runtimeUnavailable(result) };
    card.render();
    return;
  }
  failure = null;
  const sc = (result.structuredContent ?? {}) as Record<string, any>;
  kind = pick(sc);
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
  if (kind === "inbox") return "/inbox";
  if (kind === "feed") return "/activity";
  return "/chats";
}

function draw(): string {
  if (failure) {
    if (failure.down) return card.noRuntime("Messages");
    return header("Messages") + empty("Scout could not read messages.", failure.text) + card.footer(null, [openAction()]);
  }
  if (!ready) return header("Messages", null, "reading…") + skeleton(3);
  const name = kind === "chat" ? "Chat" : kind === "feed" ? "Activity" : "Messages";
  const body = items.length
    ? rows(items) + (total > ROW_CAP ? more(`+ ${total - ROW_CAP} more`) : "")
    : empty(kind === "chat" ? "Not listening to any room." : "Nothing new.", kind === "chat" ? null : "No messages here yet.");
  const note = kind === "chat" ? null : total ? plural(total, kind === "feed" ? "item" : "message") : null;
  return header(name, scope) + body + card.footer(note, [openAction()]);
}

function openAction() {
  const url = card.page(openPath());
  const label = kind === "inbox" ? "Open inbox" : kind === "feed" ? "Open activity" : "Open conversation";
  return card.linkable(url) ? { id: "open", label, primary: true, run: () => card.open(url) } : null;
}

card.start({ result: hydrate });
