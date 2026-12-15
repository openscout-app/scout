import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps/app-with-deps";
import { avatar, dot, esc, refreshButton, segRail } from "./ui-kit";

type RoomMessage = {
  id?: string;
  messageId?: string;
  senderId?: string;
  author?: string;
  actorId?: string;
  from?: string;
  channel?: string;
  roomId?: string;
  kind?: string;
  body?: string;
  text?: string;
  summary?: string;
  createdAt?: number;
  ts?: number;
  replyToMessageId?: string;
};

type ChatSubscription = {
  subscriptionId?: string;
  id?: string;
  roomName?: string;
  channel?: string;
  connected?: boolean;
  state?: string;
  pendingCount?: number;
  unread?: number;
  policy?: string;
};

const app = new App({ name: "Scout Rooms & Inbox", version: "0.4.0" }, {});

let view: "inbox" | "channel" | "feed" | "room" | "chat" = "inbox";
let channelName = "shared";
let roomId = "";
let rawData: Record<string, any> = {};
let replyToId: string | null = null;
let draft = "";
let loading = false;
let sending = false;
let notice: string | null = null;
let stickToBottom = true;

function relAge(ts?: number): string {
  if (!ts) return "—";
  const ms = ts > 1e12 ? ts : ts * 1000;
  const sec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400 * 3) return `${Math.floor(sec / 3600)}h`;
  return `${Math.floor(sec / 86400)}d`;
}

function toMs(ts: number): number {
  return ts > 1e12 ? ts : ts * 1000;
}

function msgActions(id: string, idx: number, selected: boolean, canContext: boolean): string {
  return `<div class="room-msg-actions">
    <button class="btn btn-ghost" data-reply-id="${esc(id)}" type="button" aria-pressed="${selected}">${selected ? "Replying" : "Reply"}</button>
    ${canContext ? `<button class="btn btn-ghost" data-pull-idx="${idx}" type="button" title="Attach to chat context">Pull</button>` : ""}
  </div>`;
}

/**
 * The empty state names what was actually read. A failed read and a channel
 * name the broker rewrote must not look like a quiet channel.
 */
function emptyStateHtml(data: Record<string, any> = rawData, currentView = view): string {
  if (data.ok === false) {
    return `Could not load this view. ${esc(String(data.detail ?? "The broker did not answer."))}`;
  }
  if (currentView === "channel") {
    const name = String(data.channel ?? channelName);
    if (data.nameRewritten && typeof data.readAs === "string") {
      return `No messages in #${esc(data.readAs)}. Scout reads the name <span class="mono">${esc(name)}</span> as <span class="mono">${esc(data.readAs)}</span>, and nothing has been posted there.`;
    }
    return `No one has posted in #${esc(name)} yet. Asks between agents go to direct conversations, not channels.`;
  }
  return "No messages in this view yet.";
}

function extractMessages(data: Record<string, any>): RoomMessage[] {
  if (Array.isArray(data.messages)) return data.messages;
  if (Array.isArray(data.items)) return data.items;
  if (Array.isArray(data.entries)) return data.entries;
  if (data.room && Array.isArray(data.room.messages)) return data.room.messages;
  return [];
}

function extractSubscriptions(data: Record<string, any>): ChatSubscription[] {
  if (Array.isArray(data.subscriptions)) return data.subscriptions;
  if (Array.isArray(data.rooms)) return data.rooms;
  if (data.chatStatus && Array.isArray(data.chatStatus.subscriptions)) return data.chatStatus.subscriptions;
  return [];
}

async function refresh(nextView?: "inbox" | "channel" | "feed" | "room" | "chat") {
  if (nextView) view = nextView;
  loading = true;
  render();
  try {
    const res = await app.callServerTool({
      name: "scout_rooms_snapshot",
      arguments: {
        view,
        ...(channelName ? { channel: channelName } : {}),
        ...(roomId ? { roomId } : {}),
        limit: 30,
      },
    });
    const sc = (res as any)?.structuredContent;
    if (sc && typeof sc === "object") {
      rawData = sc;
      if (typeof sc.channel === "string" && sc.channel) channelName = sc.channel;
      if (typeof sc.roomId === "string" && sc.roomId) roomId = sc.roomId;
    }
  } catch (error) {
    notice = `Unable to refresh rooms: ${error instanceof Error ? error.message : String(error)}`;
  } finally {
    loading = false;
    render();
  }
}

async function submitReply() {
  const body = draft.trim();
  if (!body || sending) return;
  sending = true;
  notice = null;
  render();
  try {
    const res = await app.callServerTool({
      name: "scout_rooms_reply",
      arguments: {
        ...(view === "room" && roomId ? { roomId } : { channel: channelName || "shared" }),
        body,
        ...(replyToId ? { replyTo: replyToId } : {}),
      },
    });
    const sc = (res as any)?.structuredContent;
    if (sc?.ok === false) {
      notice = String(sc.detail ?? "Reply failed.");
    } else {
      draft = "";
      replyToId = null;
      notice = "Posted reply.";
      await refresh();
    }
  } catch {
    notice = "Could not send reply.";
  } finally {
    sending = false;
    render();
  }
}

function render() {
  const root = document.getElementById("app");
  if (!root) return;

  const caps = app.getHostCapabilities() as Record<string, unknown> | undefined;
  const canContext = Boolean(caps?.updateModelContext);
  const messages = extractMessages(rawData);
  const visible = messages.slice(-24);
  const replyTarget = replyToId ? visible.find((m) => (m.id || m.messageId) === replyToId) : undefined;
  const replyAuthor = replyTarget ? replyTarget.senderId || replyTarget.author || replyTarget.actorId || replyTarget.from || "" : "";
  const subs = extractSubscriptions(rawData);
  const heading =
    view === "room" && roomId
      ? `Room · ${roomId}`
      : view === "channel"
        ? `#${channelName}`
        : view === "feed"
          ? "Broker Feed"
          : view === "chat"
            ? "Enrolled Chat"
            : "Scout Inbox";

  root.innerHTML = `
    <div class="flight-card">
      <div class="flight-head">
        <div class="head-left">
          <span class="title" title="Scout Rooms">${esc(heading)}</span>
          <span class="head-sub">${view === "chat" ? `${subs.length} rooms` : `${messages.length} messages`}</span>
        </div>
        <div class="head-right">
          ${segRail([
            { key: "inbox", label: "Inbox", active: view === "inbox", attr: "data-view" },
            { key: "channel", label: `#${channelName}`, active: view === "channel", attr: "data-view" },
            { key: "feed", label: "Feed", active: view === "feed", attr: "data-view" },
            { key: "chat", label: "Chat", active: view === "chat", count: subs.length || undefined, attr: "data-view" },
          ])}
          ${refreshButton(loading)}
        </div>
      </div>

      ${notice ? `<div class="flight-ids"><span class="muted">${esc(notice)}</span></div>` : ""}

      <div class="flight-body">
        ${
          view === "chat"
            ? subs.length
              ? `<div class="section">
                  ${subs
                    .map((s) => {
                      const label = s.roomName || s.channel || s.subscriptionId || s.id || "room";
                      const pending = s.pendingCount ?? s.unread ?? 0;
                      const ok = s.connected !== false && s.state !== "disconnected";
                      return `
                        <div class="ledger-row ledger-row-radar">
                          <div class="cell-primary">
                            ${dot(ok ? "ok" : "warn", ok && pending > 0)}
                            <span class="row-label">${esc(label)}</span>
                            ${s.policy ? `<span class="row-id-tag">${esc(s.policy)}</span>` : ""}
                          </div>
                          <span class="row-sub">${esc(s.state || (ok ? "listening" : "offline"))}</span>
                          <span class="muted-dim col-r">${pending > 0 ? `${pending} pending` : "caught up"}</span>
                        </div>
                      `;
                    })
                    .join("")}
                </div>`
              : `<div class="empty">No enrolled Scout Chat rooms found.</div>`
            : messages.length
              ? `<div class="room-list" id="room-list">
                  ${visible
                    .map((m, idx) => {
                      const id = m.id || m.messageId || `msg-${idx}`;
                      const author = m.senderId || m.author || m.actorId || m.from || "agent";
                      const text = m.body || m.text || m.summary || JSON.stringify(m);
                      const ts = m.createdAt ?? m.ts;
                      const selected = replyToId === id;
                      const prev = idx > 0 ? visible[idx - 1] : undefined;
                      const prevAuthor = prev ? prev.senderId || prev.author || prev.actorId || prev.from || "agent" : "";
                      const prevTs = prev ? prev.createdAt ?? prev.ts : undefined;
                      const cont = Boolean(prev && prevAuthor === author && !m.replyToMessageId && ts && prevTs && Math.abs(toMs(ts) - toMs(prevTs)) < 5 * 60_000);
                      const parent = m.replyToMessageId ? visible.find((x) => (x.id || x.messageId) === m.replyToMessageId) : undefined;
                      const parentAuthor = parent ? parent.senderId || parent.author || parent.actorId || parent.from || "" : "";
                      return `
                        <div class="room-msg ${cont ? "room-msg-cont" : ""} ${selected ? "selected room-msg-sel" : ""}" data-msg-id="${esc(id)}">
                          ${avatar(author)}
                          ${
                            cont
                              ? ""
                              : `<div class="room-msg-head">
                                  <div class="head-left">
                                    <span class="agent" title="${esc(author)}">${esc(author)}</span>
                                    ${m.channel && view !== "channel" ? `<span class="meta-tag">#${esc(m.channel)}</span>` : ""}
                                    ${m.kind && m.kind !== "message" ? `<span class="meta-tag">${esc(m.kind)}</span>` : ""}
                                    <span class="muted-dim">${esc(relAge(ts))}</span>
                                  </div>
                                  ${msgActions(id, idx, selected, canContext)}
                                </div>`
                          }
                          ${
                            m.replyToMessageId
                              ? `<span class="reply-ref">reply to ${parentAuthor ? `<strong>${esc(parentAuthor)}</strong>` : `<span class="mono">${esc(m.replyToMessageId.slice(0, 8))}</span>`}</span>`
                              : ""
                          }
                          <div class="room-msg-body">${esc(text)}</div>
                          ${cont ? `<div class="room-msg-head" style="position:absolute;right:6px;top:2px;">${msgActions(id, idx, selected, canContext)}</div>` : ""}
                        </div>
                      `;
                    })
                    .join("")}
                </div>`
              : `<div class="empty">${emptyStateHtml()}</div>`
        }
      </div>

      ${
        view !== "chat"
          ? `<form class="flight-dock" id="reply-form">
              ${replyToId ? `<span class="dock-reply" title="Replying to ${esc(replyToId)}">↳ ${esc(replyAuthor || replyToId.slice(0, 8))}<button type="button" id="btn-clear-reply" aria-label="Cancel reply">×</button></span>` : ""}
              <input class="flight-dock-input" id="reply-input" type="text" value="${esc(draft)}" placeholder="${replyToId ? "Write a threaded reply…" : `Message ${esc(view === "room" && roomId ? roomId : `#${channelName}`)}…`}" />
              <button class="flight-dock-btn ${draft.trim() ? "" : "flight-dock-btn-idle"}" type="submit" ${sending ? "disabled" : ""}>${sending ? "Sending…" : "Post"}</button>
            </form>`
          : ""
      }
    </div>
  `;

  root.querySelectorAll<HTMLElement>("[data-view]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const v = btn.dataset.view as "inbox" | "channel" | "feed" | "chat";
      void refresh(v);
    });
  });
  document.getElementById("btn-refresh")?.addEventListener("click", () => void refresh());

  root.querySelectorAll<HTMLElement>("[data-reply-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.dataset.replyId || null;
      replyToId = replyToId === id ? null : id;
      render();
      document.getElementById("reply-input")?.focus();
    });
  });

  document.getElementById("btn-clear-reply")?.addEventListener("click", () => {
    replyToId = null;
    render();
    document.getElementById("reply-input")?.focus();
  });

  const list = document.getElementById("room-list");
  if (list) {
    if (stickToBottom && !replyToId) list.scrollTop = list.scrollHeight;
    list.addEventListener("scroll", () => {
      stickToBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 24;
    }, { passive: true });
  }

  root.querySelectorAll<HTMLElement>("[data-pull-idx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const m = visible[Number(btn.dataset.pullIdx)];
      if (!m) return;
      const author = m.senderId || m.author || m.actorId || m.from || "agent";
      const body = m.body || m.text || m.summary || "";
      void app.updateModelContext({ content: [{ type: "text", text: `Scout message from ${author}:\n${body}` }] }).catch(() => {});
      notice = `Pulled message from ${author} into chat context.`;
      render();
    });
  });

  const input = document.getElementById("reply-input") as HTMLInputElement | null;
  input?.addEventListener("input", () => {
    draft = input.value;
    const btn = document.querySelector<HTMLButtonElement>("#reply-form .flight-dock-btn");
    btn?.classList.toggle("flight-dock-btn-idle", !draft.trim());
  });
  input?.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && replyToId) {
      replyToId = null;
      render();
      document.getElementById("reply-input")?.focus();
    }
  });
  document.getElementById("reply-form")?.addEventListener("submit", (e) => {
    e.preventDefault();
    void submitReply();
  });
}

function hydrate(result: any) {
  let sc = result?.structuredContent;
  if (!sc && Array.isArray(result?.content)) {
    const first = result.content.find((c: any) => c?.type === "text")?.text;
    if (typeof first === "string" && first.trim().startsWith("{")) {
      try { sc = JSON.parse(first); } catch {}
    }
  }
  if (!sc || typeof sc !== "object") return;
  rawData = sc;
  if (typeof sc.channel === "string" && sc.channel) channelName = sc.channel;
  if (typeof sc.roomId === "string" && sc.roomId) roomId = sc.roomId;
  if (sc._operation === "rooms_read" || sc._operation === "rooms_convene" || sc.room || sc.roomId) {
    view = "room";
  } else if (sc.view === "chat_status" || sc.view === "chat_catch_up" || Array.isArray(sc.subscriptions)) {
    view = Array.isArray(sc.messages) ? "inbox" : "chat";
  } else if (Array.isArray(sc.items) && !Array.isArray(sc.messages)) {
    view = "feed";
  } else if (typeof sc.channel === "string" && !sc.senderId) {
    view = "channel";
  } else {
    view = "inbox";
  }
  render();
}

app.ontoolinput = () => {
  loading = true;
  render();
};
app.ontoolresult = (result) => {
  loading = false;
  hydrate(result);
};
app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

void app.connect().then(() => {
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  render();
});
