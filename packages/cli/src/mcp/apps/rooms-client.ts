import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps/app-with-deps";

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

function esc(text: string): string {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function relAge(ts?: number): string {
  if (!ts) return "—";
  const ms = ts > 1e12 ? ts : ts * 1000;
  const sec = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m`;
  if (sec < 86400 * 3) return `${Math.floor(sec / 3600)}h`;
  return `${Math.floor(sec / 86400)}d`;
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
  } catch {
    notice = "Unable to refresh rooms.";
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
          <span class="title">${esc(heading)}</span>
          <span class="muted-dim">${view === "chat" ? `${subs.length} rooms` : `${messages.length} items`}</span>
        </div>
        <div class="head-right">
          <button class="pill ${view === "inbox" ? "pill-active" : ""}" data-view="inbox" type="button">Inbox</button>
          <button class="pill ${view === "channel" ? "pill-active" : ""}" data-view="channel" type="button">#${esc(channelName)}</button>
          <button class="pill ${view === "feed" ? "pill-active" : ""}" data-view="feed" type="button">Feed</button>
          <button class="pill ${view === "chat" ? "pill-active" : ""}" data-view="chat" type="button">Chat${subs.length ? ` (${subs.length})` : ""}</button>
          <button class="btn btn-ghost btn-icon-only ${loading ? "btn-refresh-busy" : ""}" id="btn-refresh" type="button" title="Refresh" aria-label="Refresh">
            <svg class="btn-icon ${loading ? "btn-spin" : ""}" viewBox="0 0 16 16" fill="none"><path d="M13.25 8a5.25 5.25 0 1 1-1.35-3.52M13.25 2.75v2.75H10.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>
          </button>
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
                            <span class="dot dot-${ok ? "ok" : "warn"}"></span>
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
              ? `<div class="room-list">
                  ${messages
                    .slice(-24)
                    .map((m, idx) => {
                      const id = m.id || m.messageId || `msg-${idx}`;
                      const author = m.senderId || m.author || m.actorId || m.from || "agent";
                      const text = m.body || m.text || m.summary || JSON.stringify(m);
                      const ts = m.createdAt ?? m.ts;
                      const selected = replyToId === id;
                      return `
                        <div class="room-msg ${selected ? "selected" : ""}">
                          <div class="room-msg-head">
                            <div class="head-left">
                              <span class="agent">${esc(author)}</span>
                              ${m.channel ? `<span class="meta-tag">#${esc(m.channel)}</span>` : ""}
                              ${m.kind ? `<span class="meta-tag">${esc(m.kind)}</span>` : ""}
                              <span class="muted-dim">${esc(relAge(ts))}</span>
                            </div>
                            <div class="inline-actions">
                              <button class="btn btn-ghost" data-reply-id="${esc(id)}" type="button">${selected ? "Replying" : "Reply"}</button>
                              ${canContext ? `<button class="btn btn-ghost" data-pull-idx="${idx}" type="button">Pull</button>` : ""}
                            </div>
                          </div>
                          <div class="inspector-copy">${esc(text)}</div>
                        </div>
                      `;
                    })
                    .join("")}
                </div>`
              : `<div class="empty">No messages in this view yet.</div>`
        }
      </div>

      ${
        view !== "chat"
          ? `<form class="flight-dock" id="reply-form">
              ${replyToId ? `<span class="meta-tag">re:${esc(replyToId.slice(0, 8))}</span>` : ""}
              <input class="flight-dock-input" id="reply-input" type="text" value="${esc(draft)}" placeholder="Reply to ${esc(view === "room" && roomId ? roomId : `#${channelName}`)}…" />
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

  root.querySelectorAll<HTMLElement>("[data-pull-idx]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const m = messages.slice(-24)[Number(btn.dataset.pullIdx)];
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
