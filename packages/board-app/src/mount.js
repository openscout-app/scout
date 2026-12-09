/**
 * mountBoardView(el, options) — the standalone Vercel Board viewer.
 *
 * Renders a view model (lib/view-model.mjs: what server.mjs returns as structuredContent)
 * into `el`. No framework, no network: data comes in through `data` / `update()`, and
 * every user intent goes out through `onAction`. Works inside an MCP App frame, a web
 * app, or a static page.
 *
 *   const view = mountBoardView(el, {
 *     data,                       // View (or null to show "Connecting…")
 *     theme: "dark" | "light" | "auto",
 *     mode: "inline" | "pane" | "embed",
 *     renderers: { "deploy-plan@2": (block, ui) => ui.card({ block, title: "…" }) },
 *     tokens: { "--vb-accent": "oklch(0.7 0.15 250)" },
 *     readOnly: false,            // hides composer and message actions
 *     title: "Vercel Board",      // top-bar label
 *     onAction: async (action) => newData | { thread } | void,
 *   });
 *   view.update(data); view.setTheme("light"); view.setMode("pane"); view.setStatus({ state: "live" }); view.destroy();
 *
 * Actions: { type: "switch", board?, channel?, lens? } · { type: "refresh" } · { type: "thread", messageId }
 *          { type: "post", channel, text } · { type: "reply", messageId, text } · { type: "react", messageId, emoji, remove }
 *          { type: "open-link", url } · { type: "lens", lens } (local; no fetch needed)
 *          { type: "open-board", channel, lens } (inline card's "Open board": the host decides what larger view to show)
 *          { type: "close-board" } ("Back to chat", shown after view.setExpanded(true))
 *          { type: "task", op: "claim"|"renew"|"block"|"unblock"|"complete"|"release"|"fail"|"reopen", taskId, reason?, kind?, result? }
 *          { type: "task-create", channel, title, body?, needs? }
 * Task actions render only when the view says the server has task tools (view.taskTools). Settling
 * actions (Renew, Block, Complete, Release) show for leases this server holds (view.claims).
 * An onAction that returns a View re-renders with it; one that returns { thread } fills that thread in.
 */
import { blocks as sharedBlocks, esc, renderTask, TASK_LABEL, TASK_TONE, OPEN_TASK_STATES, ui as kit, actorLabel, shortId } from "../lib/blocks.mjs";

const LENSES = [
  { id: "overview", label: "Overview" },
  { id: "tasks", label: "Tasks" },
  { id: "feed", label: "Feed" },
  { id: "threads", label: "Threads" },
  { id: "attachments", label: "Files" },
];
const EMOJI = { eyes: "👀", thumbs_up: "👍", "+1": "👍", rocket: "🚀", white_check_mark: "✅", heavy_check_mark: "✔️", tada: "🎉", party: "🎉", partying_face: "🥳", white_check_mark_: "✅", check: "✅", heart: "❤️", fire: "🔥", raised_hands: "🙌", pray: "🙏", thinking_face: "🤔", x: "❌", warning: "⚠️", eyes_: "👀" };
const QUICK = ["eyes", "thumbs_up"];
const INLINE_THREADS = 6;

const ICONS = {
  reply: `<path d="M6.5 4 3 7.5 6.5 11"/><path d="M3.5 7.5h5.8a3.7 3.7 0 0 1 3.7 3.7v.8"/>`,
  refresh: `<path d="M13 8a5 5 0 1 1-1.5-3.6"/><path d="M13 2.8v2.6h-2.6"/>`,
  chevron: `<path d="m4.5 6.5 3.5 3.5 3.5-3.5"/>`,
  close: `<path d="m4 4 8 8M12 4l-8 8"/>`,
  file: `<path d="M9 2H4.5A1.5 1.5 0 0 0 3 3.5v9A1.5 1.5 0 0 0 4.5 14h7a1.5 1.5 0 0 0 1.5-1.5V6Z"/><path d="M9 2v4h4"/>`,
  image: `<rect x="2.5" y="3" width="11" height="10" rx="1.5"/><circle cx="6" cy="6.5" r="1.2"/><path d="m3 12 3.5-3.5 2.5 2.5 1.5-1.5 3 3"/>`,
  open: `<rect x="2.5" y="3" width="11" height="10" rx="1.5"/><path d="M2.5 6h11"/>`,
  arrow: `<path d="M3 8h10M9 4l4 4-4 4"/>`,
  hash: `<path d="M6 2.5 5 13.5M11 2.5l-1 11M2.8 6h11M2.2 10h11"/>`,
};
const icon = (n) => `<svg class="vb-ico" viewBox="0 0 16 16" aria-hidden="true">${ICONS[n] || ""}</svg>`;
const MARK = `<svg class="vb-mark" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2.2 14.2 13H1.8Z" fill="currentColor"/></svg>`;

/* ── Formatting ─────────────────────────────────────────────────────────── */

const pad = (n) => String(n).padStart(2, "0");
function when(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return "";
  const d = new Date(t);
  const s = Math.max(0, Math.round((now - t) / 1000));
  const rel = s < 45 ? "now" : s < 3600 ? `${Math.round(s / 60)}m ago` : s < 86400 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`;
  return `${pad(d.getHours())}:${pad(d.getMinutes())} · ${rel}`;
}
const ago = (iso, now = Date.now()) => when(iso, now).split(" · ")[1] || "";
/** A relative time with its wall clock on hover: "4m ago" (title "17:13"). */
const stamp = (iso, cls = "vb-time") => (iso ? `<span class="${cls}" title="${esc(when(iso).split(" · ")[0])}">${esc(ago(iso))}</span>` : "");
/** An id as a short token: "#16" stays, a hosted "msg_24a3b3f9-…_1" reads "#24a3b3"; the full id is the title. */
const idTok = (id, cls = "vb-id") => `<span class="${cls}" title="#${esc(id)}">#${esc(shortId(id))}</span>`;
/** An actor as a short name, the raw id on hover. */
const who = (actor, prefix = "") => (actor ? `<span title="${esc(actor)}">${prefix}${esc(actorLabel(actor))}</span>` : "");
const size = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(n < 10240 ? 1 : 0)} KB` : `${(n / 1048576).toFixed(1)} MB`);
const initials = (name) => (String(name || "?").replace(/[^\p{L}\p{N}]+/gu, " ").trim().split(/\s+/).map((w) => w[0]).join("").slice(0, 2) || "?");
const firstLine = (s) => String(s || "").split("\n").find((l) => l.trim()) || "";
const emojiOf = (name) => EMOJI[name] || (/^\p{Extended_Pictographic}/u.test(name) ? name : `:${name}:`);

/** Markdown-lite: code, bold, links, bare URLs, @[actor] mentions. Everything else is escaped text. */
function rich(text) {
  const parts = String(text || "").split(/(`[^`\n]+`)/g);
  return parts
    .map((p) => {
      if (/^`[^`\n]+`$/.test(p)) return `<code>${esc(p.slice(1, -1))}</code>`;
      let h = esc(p);
      h = h.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
      h = h.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => kit.link(url.replace(/&amp;/g, "&"), label));
      h = h.replace(/(^|[\s(])(https?:\/\/[^\s<]+[^\s<.,;:!?)])/g, (_, pre, url) => pre + kit.link(url.replace(/&amp;/g, "&"), url.replace(/^https?:\/\//, "")));
      h = h.replace(/@\[([^\]\s]+)\]/g, (_, id) => `<span class="vb-mention" title="${id}">@${esc(actorLabel(id.replace(/&amp;/g, "&")))}</span>`);
      return h;
    })
    .join("");
}

/** Lease left, as a clock: "14:52 left", "0:07 left", or "lapsed". fmt "clock" drops " left". */
function leaseLeft(until, now = Date.now(), fmt = "") {
  const ms = Date.parse(until) - now;
  if (!Number.isFinite(ms)) return "";
  if (ms <= 0) return "lapsed";
  const s = Math.ceil(ms / 1000);
  const c = s >= 3600 ? `${Math.floor(s / 3600)}h ${pad(Math.floor((s % 3600) / 60))}m` : `${Math.floor(s / 60)}:${pad(s % 60)}`;
  return fmt === "clock" ? c : `${c} left`;
}
/** The share of a lease still left, 0..1, when its length is known (leases this server holds). */
const leaseShare = (until, seconds, now = Date.now()) => {
  const ms = Date.parse(until) - now;
  return Number.isFinite(ms) && seconds > 0 ? Math.max(0, Math.min(1, ms / (seconds * 1000))) : null;
};

const fileKind = (a) => (String(a.type).startsWith("image/") ? "image" : "file");
const fileExt = (a) => (String(a.name).match(/\.([a-z0-9]{1,4})$/i)?.[1] || String(a.type).split("/")[1] || "file").slice(0, 4);

/* ── Mount ──────────────────────────────────────────────────────────────── */

export function mountBoardView(el, options = {}) {
  if (!el) throw new TypeError("mountBoardView needs an element");
  const opts = { theme: "auto", mode: "embed", readOnly: false, title: "Vercel Board", ...options };
  const registry = opts.renderers && Object.keys(opts.renderers).length ? sharedBlocks.extend(opts.renderers) : sharedBlocks;
  const st = {
    view: opts.data || null,
    lens: opts.data?.lens || "feed",
    loading: !opts.data,
    busy: false,
    error: null,
    selected: null,
    open: new Set(), // threads rows expanded inline
    replyTo: null,
    draft: "",
    showAll: false,
    status: { state: opts.data ? "live" : "connecting", text: "" },
    width: "mid",
    threadCache: new Map(),
    expanded: new Set(), // threads showing every reply
    taskForm: null, // { id, op, kind } an inline reason/result field under a task
    taskDraft: "",
    newTask: null, // { title, needs } while the New task composer is open
    menu: false, // false | "boards" | "channels"
    menuAt: null,
    stage: null, // inline rail filter: queued | claimed | blocked | done
  };

  const root = document.createElement("div");
  root.className = "vb";
  root.innerHTML = `
    <header class="vb-top" data-r="top"></header>
    <nav class="vb-railband" data-r="rail" aria-label="Task stages"></nav>
    <div class="vb-sheet">
      <nav class="vb-chans" data-r="chans" aria-label="Channels"></nav>
      <section class="vb-main" aria-label="Board">
        <header class="vb-head" data-r="head"></header>
        <div class="vb-list" data-r="list"></div>
        <form class="vb-composer" data-r="composer" autocomplete="off"></form>
      </section>
      <aside class="vb-insp" data-r="insp" aria-label="Thread"></aside>
    </div>
    <footer class="vb-status" data-r="status"></footer>
    <div class="vb-menu" data-r="menu" role="menu" hidden></div>
    <div class="vb-toast" data-r="toast" role="status" aria-live="polite"></div>`;
  el.appendChild(root);
  const $ = (r) => root.querySelector(`[data-r="${r}"]`);

  /* theme & mode */
  const mql = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: light)") : null;
  const applyTheme = () => {
    const t = opts.theme === "auto" || !opts.theme ? (mql?.matches ? "light" : "dark") : opts.theme === "light" ? "light" : "dark";
    root.dataset.vbTheme = t;
  };
  const onScheme = () => opts.theme === "auto" && applyTheme();
  mql?.addEventListener?.("change", onScheme);
  applyTheme();
  root.dataset.vbMode = ["inline", "pane", "embed"].includes(opts.mode) ? opts.mode : "embed";
  for (const [k, v] of Object.entries(opts.tokens || {})) root.style.setProperty(k, v);

  /* width classes follow the component's own width, not the viewport */
  const measure = () => {
    const w = root.clientWidth || el.clientWidth || 640;
    const next = w < 560 ? "narrow" : w < 1060 ? "mid" : "wide";
    if (next !== st.width) {
      st.width = next;
      root.dataset.vbWidth = next;
      render();
    }
  };
  root.dataset.vbWidth = st.width;
  const ro = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
  ro?.observe(root);

  const isWide = () => root.dataset.vbMode !== "inline" && st.width === "wide";
  const canWrite = () => !opts.readOnly && typeof opts.onAction === "function";

  /* ── Actions ─────────────────────────────────────────────────────────── */

  async function act(action, { quiet = false } = {}) {
    if (action.type === "lens") {
      st.lens = action.lens;
      st.showAll = false;
      if (action.lens !== "tasks") st.stage = null;
      render();
      if (!opts.onAction) return;
    }
    if (!opts.onAction) return;
    if (!quiet) {
      st.busy = true;
      renderTop();
    }
    try {
      const out = await opts.onAction(action);
      if (out && out.threads) accept(out);
      else if (out && out.thread) {
        st.threadCache.set(out.thread.id, out.thread);
        render();
      }
      return out;
    } catch (e) {
      toast(e?.message || "Something went wrong", 5200);
      throw e;
    } finally {
      st.busy = false;
      renderTop();
    }
  }

  function accept(view) {
    const prev = st.view;
    st.view = view;
    st.loading = false;
    st.error = null;
    if (!prev || prev.channel !== view.channel || prev.board?.name !== view.board?.name) {
      st.selected = null;
      st.replyTo = null;
      st.showAll = false;
      st.open.clear();
      st.expanded.clear();
      st.threadCache.clear();
    }
    if (view.lens && (!prev || view.lens !== prev.lens)) st.lens = view.lens;
    for (const t of view.threads || []) if (t.repliesLoaded) st.threadCache.delete(t.id);
    if (st.selected && !findThread(st.selected)) st.selected = null;
    render();
  }

  const allThreads = () => {
    const v = st.view;
    if (!v) return [];
    const out = [...(v.threads || []), ...(v.tasks?.list || [])];
    for (const s of v.sections || []) {
      if (s.threads) out.push(...s.threads);
      if (s.thread) out.push(s.thread);
    }
    return out;
  };
  function findThread(id) {
    if (st.threadCache.has(id)) return st.threadCache.get(id);
    const all = allThreads();
    return all.find((t) => t.id === id && t.repliesLoaded) || all.find((t) => t.id === id) || null;
  }

  async function select(id) {
    st.selected = st.selected === id && !isWide() ? null : id;
    if (!isWide()) {
      if (st.open.has(id)) st.open.delete(id);
      else st.open.add(id);
    }
    render();
    const t = findThread(id);
    if (t && !t.repliesLoaded && opts.onAction) await act({ type: "thread", messageId: id }, { quiet: true }).catch(() => {});
  }

  let toastTimer;
  function toast(msg, ms = 2400) {
    const t = $("toast");
    t.textContent = msg;
    t.dataset.show = "true";
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.dataset.show = "false"), ms);
  }

  /* ── Render: pieces ──────────────────────────────────────────────────── */

  const reactions = (m) => {
    if (!m.reactions?.length && !canWrite()) return "";
    const me = st.view?.me?.id;
    const chips = (m.reactions || [])
      .map((r) => {
        const mine = Boolean(me && r.actors?.includes(me));
        return `<button class="vb-react" data-act="react" data-id="${esc(m.id)}" data-emoji="${esc(r.emoji)}" aria-pressed="${mine}" title="${esc(r.actors?.map(actorLabel).join(", ") || r.emoji)}"${canWrite() ? "" : " disabled"}>${emojiOf(r.emoji)}<i>${r.count}</i></button>`;
      })
      .join("");
    return chips ? `<div class="vb-reacts">${chips}</div>` : "";
  };

  const files = (m) =>
    m.attachments?.length
      ? `<div class="vb-files">${m.attachments.map((a) => `<span class="vb-file" title="${esc(a.type)}">${icon(fileKind(a))}<span>${esc(a.name)}</span><small>${size(a.size)}</small></span>`).join("")}</div>`
      : "";

  const blockHtml = (m) => (m.blocks || []).map((b) => registry.render(b)).join("");

  function message(m, { root: isRoot = false, thread = null } = {}) {
    const kind = m.author?.kind === "agent" || m.author?.kind === "bot" ? `<span class="vb-kind">${esc(m.author.kind)}</span>` : "";
    const via = m.author?.via ? `<span class="vb-kind">via ${esc(m.author.via)}</span>` : "";
    const text = m.deleted ? `<div class="vb-text vb-deleted">message deleted</div>` : m.text ? `<div class="vb-text">${rich(m.text)}</div>` : "";
    const actions = canWrite()
      ? `<div class="vb-actions">${QUICK.map((e) => `<button type="button" data-act="react" data-id="${esc(m.id)}" data-emoji="${e}" title="React ${e}">${emojiOf(e)}</button>`).join("")}<button type="button" data-act="reply" data-id="${esc(thread?.id || m.id)}" data-author="${esc(m.author?.name)}" title="Reply in thread">${icon("reply")}</button></div>`
      : "";
    return (
      `<article class="vb-msg" data-id="${esc(m.id)}"${isRoot ? ` data-act="select" data-thread="${esc(thread?.id || m.id)}"` : ""}>` +
      `<span class="vb-av" aria-hidden="true">${esc(initials(m.author?.name))}</span>` +
      `<div class="vb-msg-body"><div class="vb-meta"><span class="vb-name"${m.author?.id ? ` title="${esc(m.author.id)}"` : ""}>${esc(m.author?.name)}</span>${kind}${via}${stamp(m.createdAt)}${m.editedAt ? `<span class="vb-time">edited</span>` : ""}</div>` +
      text +
      blockHtml(m) +
      // The task line says state and holder; when the bar under it carries the lease clock, the line doesn't repeat it.
      (m.task ? renderTask(m.task, { id: m.id, lease: !(isRoot && leaseMeta(m.task, m.id) && canTask() && m.task.source !== "block") }) : "") +
      (isRoot && m.task ? taskBar(m) : "") +
      files(m) +
      reactions(m) +
      `</div>${actions}</article>`
    );
  }

  /* ── Tasks: lease line + quiet text actions ─────────────────────────── */

  const canTask = () => canWrite() && Boolean(st.view?.taskTools);
  const heldHere = (id) => (st.view?.claims || []).find((c) => String(c.taskId) === String(id));
  /** The lease as it stands: { mine, held, epoch }, or null when nothing is claimed. */
  const leaseOf = (task, id) => {
    if (task?.state !== "claimed" || !task.claim) return null;
    const held = heldHere(id);
    // Yours only while your epoch is the board's: a lapsed or superseded claim says so, quietly.
    const mine = Boolean(held && !held.expired && (task.epoch == null || held.epoch === task.epoch));
    return { mine, held, epoch: task.epoch ?? held?.epoch ?? "" };
  };
  /* "epoch 1 · 14:40 left · yours". compact (inline rows): "epoch 1 · 14:40", yours is the accent. */
  const leaseMeta = (task, id, { compact = false } = {}) => {
    const l = leaseOf(task, id);
    if (!l) return "";
    const title = `${l.mine ? "your lease" : `held by ${task.claim.actor}`} · epoch ${l.epoch}`;
    return (
      `<span class="vb-lease"${l.mine ? ` data-mine="true"` : ""} title="${esc(title)}">` +
      `<span>epoch ${esc(l.epoch)}</span><span class="vb-sep">·</span>` +
      `<span data-until="${esc(task.claim.until)}"${compact ? ` data-fmt="clock"` : ""}>${esc(leaseLeft(task.claim.until, Date.now(), compact ? "clock" : ""))}</span>` +
      (l.mine ? (compact ? "" : `<span class="vb-sep">·</span><span>yours</span>`) : l.held ? `<span class="vb-sep">·</span><span class="vb-lease-stale">your epoch ${esc(l.held.epoch)} lapsed</span>` : "") +
      `</span>`
    );
  };
  function taskActions(m) {
    const t = m.task;
    const mine = heldHere(m.id);
    const a = (op, label, tone = "") => `<button type="button" class="vb-taskact" data-act="task" data-op="${op}" data-id="${esc(m.id)}"${tone ? ` data-tone="${tone}"` : ""}>${label}</button>`;
    if (t.state === "ready") return [a("claim", "Claim")];
    if (t.state === "claimed" && mine) return [a("renew", "Renew"), a("block", "Block", "bad"), a("complete", "Complete", "ok"), a("release", "Release")];
    if (t.state === "claimed") return Date.parse(t.claim?.until) <= Date.now() ? [a("claim", "Claim")] : []; // another's live lease: nothing to offer until it lapses
    if (t.state === "blocked") return [a("unblock", "Unblock")];
    if (t.state === "failed") return [a("reopen", "Reopen")];
    return [];
  }
  function taskBar(m, { lease: withLease = true, skip = null } = {}) {
    if (!canTask() || m.task.source === "block") return "";
    const acts = skip ? taskActions(m).filter((b) => !skip.has(b.match(/data-op="(\w+)"/)?.[1])) : taskActions(m);
    const lease = withLease ? leaseMeta(m.task, m.id) : "";
    const form = st.taskForm?.id === m.id ? taskForm(m) : "";
    if (!acts.length && !lease && !form) return "";
    return (
      `<div class="vb-taskbar" data-task="${esc(m.id)}">${lease}<span class="vb-spacer"></span>${acts.join('<span class="vb-sep">·</span>')}</div>` + form
    );
  }
  function taskForm(m) {
    const f = st.taskForm;
    const ph = { block: "What does it need?", complete: "Result (optional)", release: "Why (optional)" }[f.op] || "Reason";
    const kinds =
      f.op === "block"
        ? `<span class="vb-taskkinds">${[
            ["needs_input", "needs input"],
            ["awaiting_approval", "approval"],
          ]
            .map(([k, l]) => `<button type="button" class="vb-taskact" data-act="task-kind" data-kind="${k}" aria-pressed="${(f.kind || "needs_input") === k}">${l}</button>`)
            .join('<span class="vb-sep">/</span>')}</span>`
        : "";
    const verb = { block: "Block", complete: "Complete", release: "Release" }[f.op] || "OK";
    return (
      `<form class="vb-taskform" data-form="task" data-id="${esc(m.id)}" data-op="${esc(f.op)}" autocomplete="off">` +
      `<input name="taskreason" value="${esc(st.taskDraft)}" placeholder="${esc(ph)}" aria-label="${esc(ph)}">${kinds}` +
      `<button type="button" data-act="form-submit" class="vb-taskact" data-tone="${f.op === "complete" ? "ok" : f.op === "block" ? "bad" : ""}">${verb}</button>` +
      `<button type="button" class="vb-taskact" data-act="task-cancel">Cancel</button></form>`
    );
  }
  function newTaskComposer() {
    if (!canTask()) return "";
    const n = st.newTask;
    if (!n) return `<div class="vb-newtask"><button type="button" class="vb-taskact" data-act="new-task">New task</button><span class="vb-newtask-hint">in #${esc(st.view.channel)}</span></div>`;
    return (
      `<form class="vb-newtask vb-newtask-open" data-form="new-task" autocomplete="off">` +
      `<input name="ntitle" value="${esc(n.title)}" placeholder="New task in #${esc(st.view.channel)}" aria-label="Task title">` +
      `<input name="nneeds" class="vb-newtask-needs" value="${esc(n.needs)}" placeholder="needs #id" aria-label="Needs (task IDs)">` +
      `<button type="button" data-act="form-submit" class="vb-taskact" ${n.title.trim() ? "" : "disabled"}>Create</button>` +
      `<button type="button" class="vb-taskact" data-act="new-task-cancel">Cancel</button></form>`
    );
  }

  function thread(t, { full = false } = {}) {
    full = full || st.expanded.has(t.id);
    const loaded = findThread(t.id) || t;
    const rs = loaded.replies || [];
    const shown = full ? rs : rs.slice(-3);
    const hidden = (loaded.replyCount || rs.length) - shown.length;
    const more = hidden > 0 ? `<button class="vb-more" data-act="expand" data-id="${esc(t.id)}">${hidden} more repl${hidden === 1 ? "y" : "ies"}</button>` : "";
    const replies = shown.length || more ? `<div class="vb-replies">${more}${shown.map((r) => message(r, { thread: t })).join("")}</div>` : "";
    return `<div class="vb-thread" data-selected="${st.selected === t.id}">${message(loaded, { root: true, thread: t })}${replies}</div>`;
  }

  function row(t, { side = "" } = {}) {
    const tone = t.task ? TASK_TONE[t.task.state] : "";
    const meta = [
      t.author?.name,
      t.task ? (TASK_LABEL[t.task.state] || t.task.state).toLowerCase() + (t.task.claim ? ` by ${actorLabel(t.task.claim.actor)}` : "") : "",
      t.replyCount ? `${t.replyCount} repl${t.replyCount === 1 ? "y" : "ies"}` : "",
      t.attachments?.length ? `${t.attachments.length} file${t.attachments.length === 1 ? "" : "s"}` : "",
      t.blocks?.length ? t.blocks.map((b) => b.schema).join(", ") : "",
    ].filter(Boolean);
    const open = !isWide() && st.open.has(t.id);
    return (
      `<div class="vb-row" role="button" tabindex="0" data-act="select" data-thread="${esc(t.id)}" data-selected="${st.selected === t.id}">` +
      `<span${tone ? ` data-tone="${tone}"` : ""}><i class="vb-dot"></i></span>` +
      `<span><span class="vb-row-title">${esc(firstLine(t.text) || (t.blocks?.[0] ? registry.summarize(t.blocks[0]) : "(no text)"))}</span><span class="vb-row-meta">${esc(meta.join(" · "))}${t.task?.state === "claimed" && t.task.claim ? ` · epoch ${esc(t.task.epoch ?? "")} · <span data-until="${esc(t.task.claim.until)}">${esc(leaseLeft(t.task.claim.until))}</span>` : ""}</span></span>` +
      `<span class="vb-row-side">${esc(side || ago(t.lastAt || t.createdAt))}</span>` +
      (open ? `<div class="vb-row-open">${thread(t, { full: true })}</div>` : "") +
      `</div>`
    );
  }

  const titleOf = (t) => firstLine(t.text) || (t.blocks?.[0] ? registry.summarize(t.blocks[0]) : "(no text)");
  const toneOf = (k) => (OPEN_TASK_STATES.has(k.state) ? TASK_TONE[k.state] : k.state === "completed" ? "ok" : TASK_TONE[k.state] || "muted");
  /* needs #16 #18, each with its own state dot: a waiting task shows what it is waiting on and how far that got. */
  const needsHtml = (k, list) =>
    k.needs?.length
      ? `<span class="vb-needs">needs ${k.needs
          .map((n) => {
            const dep = list.find((x) => String(x.id) === String(n))?.task;
            const label = dep ? `${TASK_LABEL[dep.state] || dep.state}` : "not in this channel";
            return `<span class="vb-need" title="#${esc(n)} · ${esc(label)}"><span class="vb-dotlabel"${dep ? ` data-tone="${toneOf(dep)}"` : ` data-tone="muted"`}><i class="vb-dot"></i></span>#${esc(shortId(n))}</span>`;
          })
          .join("")}</span>`
      : "";

  /* The terminal-chic task row: flat 6px state mark, title, then mono who · why · needs · replies · #id.
     Right column carries the one move it waits for (Claim, Unblock, Reopen) or clean holder/epoch metadata
     (no noisy countdown clocks or progress bars). */
  function flightRow(t, list = []) {
    const k = t.task;
    const tone = toneOf(k);
    const actor = k.claim?.actor || k.for || k.owner || "";
    const note = k.blocked ? `${k.blocked.kind ? `${k.blocked.kind.replace(/_/g, " ")}: ` : ""}${k.blocked.reason || ""}` : k.result || k.reason || "";
    const open = !isWide() && st.open.has(t.id);
    const l = leaseOf(k, t.id);
    const SIDE = new Set(["claim", "unblock", "reopen"]);
    const sideActs = canTask() && k.source !== "block" ? taskActions(t).filter((b) => SIDE.has(b.match(/data-op="(\w+)"/)?.[1])) : [];
    const bar = open ? "" : taskBar(t, { lease: false, skip: SIDE });
    let side = "";
    if (l) {
      side =
        `<span class="vb-clock"${l.mine ? ` data-mine="true"` : ""} title="${esc(l.mine ? "your lease" : `held by ${k.claim.actor}`)}">` +
        `<small>${l.held && !l.mine ? `epoch ${esc(l.held.epoch)} lapsed` : `epoch ${esc(l.epoch)}`}</small>` +
        `</span>`;
    }
    if (sideActs.length) side += `<span class="vb-taskbar vb-sb-acts" data-task="${esc(t.id)}">${sideActs.join('<span class="vb-sep">·</span>')}</span>`;
    if (!side) side = stamp(t.lastAt || t.createdAt, "vb-row-side");
    const meta = [
      // The lane names the state; only Done mixes states, so only a failed or canceled task says which.
      k.state === "failed" || k.state === "canceled" ? `<span>${esc(TASK_LABEL[k.state])}</span>` : "",
      who(actor, k.for && !k.claim ? "for " : ""),
      note ? `<span class="vb-sb-note" title="${esc(note)}">${esc(note)}</span>` : "",
      needsHtml(k, list),
      t.replyCount ? `<span>${t.replyCount} repl${t.replyCount === 1 ? "y" : "ies"}</span>` : "",
      idTok(t.id),
    ].filter(Boolean);
    return (
      `<div class="vb-row vb-flight" role="button" tabindex="0" data-act="select" data-thread="${esc(t.id)}" data-state="${esc(k.state)}" data-selected="${st.selected === t.id}" aria-expanded="${open}"${l?.mine ? ` data-mine="true"` : ""}>` +
      `<span${tone ? ` data-tone="${tone}"` : ""}><i class="vb-dot"></i></span>` +
      `<span class="vb-flight-main"><span class="vb-row-title">${esc(titleOf(t))}</span>` +
      `<span class="vb-row-meta">${meta.join('<span class="vb-sep">·</span>')}</span></span>` +
      `<span class="vb-sb-side">${side}</span>` +
      (bar ? `<div class="vb-flight-bar">${bar}</div>` : "") +
      (open ? `<div class="vb-row-open">${thread(t, { full: true })}</div>` : "") +
      `</div>`
    );
  }

  /* ── Navigation: board first, channel under it. Each switcher opens its own menu. ── */

  const boardsOf = (v) => v?.boards || [];
  const multiBoard = (v) => boardsOf(v).length > 1;
  const boardName = (v) => v?.board?.label || v?.board?.name || "";
  /** The board switcher: a menu trigger when there is more than one board, plain text otherwise. */
  function boardSwitch(v, cls = "") {
    const name = (cls.includes("vb-nav-block") ? MARK : "") + `<span>${esc(boardName(v) || "…")}</span>`;
    return multiBoard(v)
      ? `<button class="vb-nav vb-nav-board ${cls}" data-act="menu" data-menu="boards" aria-haspopup="menu" aria-expanded="${st.menu === "boards"}" title="Switch board">${name}${icon("chevron")}</button>`
      : `<span class="vb-nav vb-nav-board vb-nav-static ${cls}" title="Board">${name}</span>`;
  }
  /** The channel switcher, scoped to the active board. */
  const channelSwitch = (v, cls = "") =>
    `<button class="vb-nav vb-nav-chan ${cls}" data-act="menu" data-menu="channels" aria-haspopup="menu" aria-expanded="${st.menu === "channels"}" title="Switch channel in ${esc(boardName(v))}"><span>#${esc(v?.channel || "")}</span>${icon("chevron")}</button>`;
  const navSep = `<span class="vb-crumb-sep" aria-hidden="true">/</span>`;

  /* ── Inline card: header band · stage rail · quiet tabs · one-line rows · one-line composer ── */

  const isInline = () => root.dataset.vbMode === "inline";
  const STAGES = [
    ["queued", "Queued", (s) => s === "ready" || s === "waiting", "muted"],
    ["claimed", "Claimed", (s) => s === "claimed", "accent"],
    ["blocked", "Blocked", (s) => s === "blocked", "bad"],
    ["done", "Done", (s) => !OPEN_TASK_STATES.has(s), "ok"],
  ];
  const stageOf = (id) => STAGES.find((x) => x[0] === id);
  const stageCounts = (list) => Object.fromEntries(STAGES.map(([id, , is]) => [id, list.filter((t) => is(t.task.state)).length]));

  function inlineTop() {
    const v = st.view;
    const s = st.status;
    // The pulse is the connection only; the stage rail under it carries the task counts.
    const [tone, label] =
      s.state === "error" ? ["bad", s.text || "Offline"]
      : s.state === "syncing" || s.state === "connecting" ? ["muted", s.text || (s.state === "syncing" ? "Syncing" : "Connecting")]
      : ["ok", s.text || "Live"];
    const lastAt = (v?.threads || []).reduce((a, t) => (String(t.lastAt || "") > String(a) ? t.lastAt : a), "");
    return (
      `<span class="vb-ctx">${MARK}${v ? boardSwitch(v) + navSep + channelSwitch(v) : `<b>${esc(opts.title)}</b>`}</span>` +
      `<span class="vb-spacer"></span>` +
      // Words, not a light: "Updated 2m ago" while live, the state itself ("Offline", "Syncing") otherwise.
      `<span class="vb-pulse" data-tone="${tone}" title="${esc(label)}${lastAt ? ` · last activity ${esc(ago(lastAt))}` : ""}">${lastAt && tone === "ok" ? `Updated ${esc(ago(lastAt))}` : esc(label)}</span>` +
      (opts.onAction
        ? `<button class="vb-ghost vb-icon" data-act="refresh" aria-busy="${st.busy}" title="Refresh" aria-label="Refresh">${icon("refresh")}</button>` +
          (st.expanded_view
            ? `<button class="vb-ghost vb-btn" data-act="close-board" title="Return the board to the conversation">${icon("open")}<span>Back to chat</span></button>`
            : `<button class="vb-ghost vb-btn" data-act="open-board" title="Open the board in a larger view">${icon("open")}<span>Open board</span></button>`)
        : "")
    );
  }

  function renderRail() {
    const r = $("rail");
    const v = st.view;
    // A channel with no tasks gets no rail: four zeros are dead space, not information.
    if (!isInline() || !v || v.sections || !v.tasks?.list?.length) return (r.innerHTML = "");
    r.innerHTML = stageRail(v.tasks.list);
  }
  function stageRail(list) {
    const n = stageCounts(list);
    return STAGES.map(
      ([id, label, , tone]) =>
        `<button class="vb-stage" data-act="stage" data-stage="${id}" aria-pressed="${st.stage === id}" data-empty="${!n[id]}" title="${n[id] ? `Show ${label.toLowerCase()} tasks` : `No ${label.toLowerCase()} tasks`}" aria-label="${label} ${n[id]}">` +
        `<span class="vb-dotlabel" data-tone="${tone}"><i class="vb-dot"></i></span><span class="vb-stage-label">${label}</span><i>${n[id]}</i></button>`,
    ).join("");
  }

  /* One task, one line, in columns every row shares (the list is a grid, each row a subgrid):
     state glyph · #id · title · who · where it stands · its one move. Click opens the thread under it. */
  function lineRow(t) {
    const k = t.task;
    const tone = OPEN_TASK_STATES.has(k.state) ? TASK_TONE[k.state] : "ok";
    const open = st.open.has(t.id);
    const l = leaseOf(k, t.id);
    const actor = k.claim?.actor || k.for || k.owner || t.author?.name || "";
    const whoCell = l?.mine ? `<span title="Your lease">you</span>` : who(actor, k.for && !k.claim ? "for " : "");
    const kind = (k.blocked?.kind || "").replace(/_/g, " ");
    const stand =
      l ? `<span class="vb-lease"${l.mine ? ` data-mine="true"` : ""} title="${esc(`${l.mine ? "Your lease" : `Held by ${k.claim.actor}`} · epoch ${l.epoch}${l.held && !l.mine ? ` · your epoch ${l.held.epoch} lapsed` : ""}`)}"><span data-until="${esc(k.claim.until)}" data-fmt="clock">${esc(leaseLeft(k.claim.until, Date.now(), "clock"))}</span><span class="vb-faint"> left</span></span>`
      : k.state === "blocked" ? `Blocked${kind ? ` <span class="vb-faint">on ${esc(kind)}</span>` : ""}`
      : k.state === "waiting" && k.needs?.length ? `Needs ${k.needs.map((x) => `<span class="vb-mono">#${esc(shortId(x))}</span>`).join(" ")}`
      : esc(TASK_LABEL[k.state] || k.state);
    // The line carries the primary move (Claim, Renew · Complete, Unblock, Reopen); opening it shows every action under the thread.
    const PRIMARY = new Set(["claim", "renew", "complete", "unblock", "reopen"]);
    const acts = canTask() && k.source !== "block" && !open ? taskActions(t).filter((b) => PRIMARY.has(b.match(/data-op="(\w+)"/)?.[1])) : [];
    const form = st.taskForm?.id === t.id ? taskForm(t) : "";
    const note = k.blocked?.reason || k.result || "";
    return (
      `<div class="vb-line" role="button" tabindex="0" data-act="select" data-thread="${esc(t.id)}" data-state="${esc(k.state)}" data-selected="${st.selected === t.id}" aria-expanded="${open}"${note ? ` title="${esc(note)}"` : ""}>` +
      `<span class="vb-line-dot"${tone ? ` data-tone="${tone}"` : ""} title="${esc(TASK_LABEL[k.state] || k.state)}"><i class="vb-dot"></i></span>` +
      idTok(t.id, "vb-line-id") +
      `<span class="vb-line-title">${esc(titleOf(t))}</span>` +
      `<span class="vb-line-who">${whoCell}</span>` +
      `<span class="vb-line-stand">${stand}</span>` +
      `<span class="vb-taskbar vb-line-acts" data-task="${esc(t.id)}">${acts.join('<span class="vb-sep">·</span>')}</span>` +
      (form ? `<div class="vb-line-form">${form}</div>` : "") +
      (open ? `<div class="vb-row-open">${thread(t, { full: true })}</div>` : "") +
      `</div>`
    );
  }
  const lineLabel = (label, n, meta = "") =>
    `<div class="vb-linehead"><span class="vb-eyebrow">${label}</span>${n !== "" ? `<span class="vb-count">${n}</span>` : ""}<span class="vb-spacer"></span>${meta}</div>`;
  const byUrgency = (a, b) => ["claimed", "blocked", "ready", "waiting"].indexOf(a.task.state) - ["claimed", "blocked", "ready", "waiting"].indexOf(b.task.state);

  function inlineTasks(list) {
    const stage = stageOf(st.stage);
    const ts = (stage ? list.filter((t) => stage[2](t.task.state)) : list).slice().sort((a, b) => {
      const oa = OPEN_TASK_STATES.has(a.task.state), ob = OPEN_TASK_STATES.has(b.task.state);
      return oa !== ob ? (oa ? -1 : 1) : oa ? byUrgency(a, b) : 0;
    });
    if (!ts.length) return `<div class="vb-empty">${stage ? `No ${stage[1].toLowerCase()} tasks in #${esc(st.view.channel)}.` : `No tasks in #${esc(st.view.channel)} yet. Type <span class="vb-mono">/task …</span> below to add one.`}</div>`;
    return `<div class="vb-lines">${ts.map(lineRow).join("")}</div>`;
  }

  function tiles(list, { strip = false } = {}) {
    if (!list.length) return `<div class="vb-empty">No files in this channel yet.</div>`;
    return `<div class="vb-tiles${strip ? " vb-strip" : ""}">${list
      .map(
        (a) =>
          `<button class="vb-tile" data-act="select" data-thread="${esc(a.threadId)}" title="${esc(a.name)}"><span class="vb-tile-ico">${fileKind(a) === "image" ? icon("image") : esc(fileExt(a))}</span><span class="vb-tile-name">${esc(a.name)}</span><span class="vb-tile-meta">${esc(size(a.size))} · ${esc(a.author)} · ${esc(ago(a.createdAt))}</span></button>`,
      )
      .join("")}</div>`;
  }

  /* The switchboard reads top-down by what needs a hand: live leases, then what's stuck, then the
     queue, then what waits on others, then what settled. */
  const LANES = [
    ["claimed", "Claimed", "Leases ticking"],
    ["blocked", "Blocked", "Needs a person"],
    ["ready", "Ready", "Free to claim"],
    ["waiting", "Waiting", "On dependencies"],
    ["done", "Done", ""],
  ];
  const DONE_SHOWN = 4;
  function taskCardItem(t, list = []) {
    if (t.task?.source === "block" && t.task.block) {
      const open = !isWide() && st.open.has(t.id);
      return (
        `<div class="vb-task-item" role="button" tabindex="0" data-act="select" data-thread="${esc(t.id)}" data-selected="${st.selected === t.id}">` +
        registry.render(t.task.block) +
        (open ? `<div class="vb-row-open">${thread(t, { full: true })}</div>` : "") +
        `</div>`
      );
    }
    return t.task ? flightRow(t, list) : thread(t);
  }
  function taskLanes(list) {
    const head = list.length ? `<div class="vb-sb-head"><nav class="vb-sb-rail" aria-label="Task stages">${stageRail(list)}</nav>${newTaskComposer()}</div>` : newTaskComposer();
    return head + taskLaneGroups(list);
  }
  function taskLaneGroups(list) {
    if (!list.length) return `<div class="vb-empty">No tasks in #${esc(st.view.channel)}. Tasks are threads the board keeps a state for: <span class="vb-mono">vb tasks create ${esc(st.view.channel)} "…"</span></div>`;
    const stage = stageOf(st.stage);
    const lane = (t) => (OPEN_TASK_STATES.has(t.task.state) ? t.task.state : "done");
    const html = LANES.map(([id, label, hint]) => {
      let ts = list.filter((t) => lane(t) === id && (!stage || stage[2](t.task.state)));
      if (!ts.length) return "";
      const n = ts.length;
      let more = "";
      if (id === "done") {
        ts = ts.slice().sort((a, b) => String(b.lastAt || b.createdAt).localeCompare(String(a.lastAt || a.createdAt)));
        if (!st.showAll && !stage && n > DONE_SHOWN) {
          more = `<button class="vb-more vb-lane-more" data-act="show-all">${n - DONE_SHOWN} more done</button>`;
          ts = ts.slice(0, DONE_SHOWN);
        }
      }
      return (
        `<section class="vb-lane" data-lane="${id}"><div class="vb-group"><span class="vb-eyebrow">${label}</span><span class="vb-count">${n}</span>${hint ? `<span class="vb-group-meta">${hint}</span>` : ""}</div>` +
        `<div class="vb-rows">${ts.map((t) => taskCardItem(t, list)).join("")}${more}</div></section>`
      );
    }).join("");
    return html || `<div class="vb-empty">No ${esc(stage[1].toLowerCase())} tasks in #${esc(st.view.channel)}.</div>`;
  }

  function terminalRow(t, list, { compact = false } = {}) {
    const k = t.task;
    const actor = k.claim?.actor || k.for || k.owner || "";
    const note = k.blocked ? `${k.blocked.kind ? `${k.blocked.kind.replace(/_/g, " ")}: ` : ""}${k.blocked.reason || ""}` : k.result || k.reason || "";
    const sig =
      k.state === "blocked" || k.state === "failed" ? "stuck"
      : k.state === "ready" && k.for ? "you"
      : k.state === "claimed" ? "moving"
      : k.state === "ready" ? "ready"
      : k.state === "waiting" ? "gated"
      : "done";
    const SIDE = new Set(["claim", "unblock", "reopen"]);
    const acts = canTask() && k.source !== "block" ? taskActions(t).filter((b) => SIDE.has(b.match(/data-op="(\w+)"/)?.[1])) : [];
    const open = !isWide() && st.open.has(t.id);
    const meta = [
      actor ? who(actor, k.for && !k.claim ? "for " : "") : "",
      k.state === "claimed" && k.epoch ? `<span class="vb-mono">e${esc(k.epoch)}</span>` : "",
      note ? `<span class="vb-trow-note" title="${esc(note)}">${esc(note)}</span>` : "",
      needsHtml(k, list),
      t.replyCount ? `<span class="vb-mono">${t.replyCount}r</span>` : "",
      idTok(t.id),
    ].filter(Boolean);
    return (
      `<div class="vb-trow${compact ? " vb-trow-col" : ""}" role="button" tabindex="0" data-act="select" data-thread="${esc(t.id)}" data-state="${esc(k.state)}" data-selected="${st.selected === t.id}" aria-expanded="${open}">` +
      `<i class="vb-tsig" data-s="${sig}" aria-hidden="true"></i>` +
      `<span class="vb-trow-body"><span class="vb-trow-title">${esc(titleOf(t))}</span>` +
      `<span class="vb-trow-meta">${meta.join('<span class="vb-sep">·</span>')}</span></span>` +
      (acts.length ? `<span class="vb-taskbar vb-trow-acts" data-task="${esc(t.id)}">${acts.join('<span class="vb-sep">·</span>')}</span>` : stamp(t.lastAt || t.createdAt, "vb-trow-age")) +
      (open ? `<div class="vb-row-open">${thread(t, { full: true })}</div>` : "") +
      `</div>`
    );
  }

  function overviewView(v) {
    if (isInline()) return inlineOverview(v);
    const tasks = v.tasks?.list || [];
    const threads = v.threads || [];
    const lastAt = threads.reduce((a, t) => (String(t.lastAt || "") > String(a) ? t.lastAt : a), "");

    const waitingYou = tasks.filter((t) => t.task.state === "ready" && t.task.for);
    const stuck = tasks.filter((t) => t.task.state === "blocked" || t.task.state === "failed");
    const inProgress = tasks.filter((t) => t.task.state === "claimed");
    const upNext = tasks.filter((t) => (t.task.state === "ready" && !t.task.for) || t.task.state === "waiting");
    const done = tasks
      .filter((t) => t.task.state === "completed" || t.task.state === "canceled")
      .slice()
      .sort((a, b) => String(b.lastAt || b.createdAt).localeCompare(String(a.lastAt || a.createdAt)));

    const stripGroups = [];
    if (waitingYou.length) {
      stripGroups.push(
        `<div class="vb-tstrip-group" data-lane="you"><div class="vb-tlabel">Waiting on you <b>${pad(waitingYou.length)}</b></div>` +
        `<div class="vb-tstrip-rows">${waitingYou.map((t) => terminalRow(t, tasks)).join("")}</div></div>`,
      );
    }
    if (stuck.length) {
      stripGroups.push(
        `<div class="vb-tstrip-group" data-lane="stuck"><div class="vb-tlabel">Stuck <b>${pad(stuck.length)}</b></div>` +
        `<div class="vb-tstrip-rows">${stuck.map((t) => terminalRow(t, tasks)).join("")}</div></div>`,
      );
    }
    const attentionStrip = stripGroups.length ? `<section class="vb-tstrip" aria-label="Needs attention">${stripGroups.join("")}</section>` : "";

    const doneShown = !st.showAll && done.length > DONE_SHOWN ? done.slice(0, DONE_SHOWN) : done;
    const doneMore = !st.showAll && done.length > DONE_SHOWN ? `<button type="button" class="vb-more vb-tmore" data-act="show-all">${done.length - DONE_SHOWN} more done</button>` : "";

    const cols = tasks.length
      ? `<section class="vb-tcols" aria-label="Board lanes">` +
        `<div class="vb-tcol"><div class="vb-tcol-head"><span class="vb-tlabel">In progress <b>${pad(inProgress.length)}</b></span></div>` +
        `<div class="vb-tcol-rows">${inProgress.length ? inProgress.map((t) => terminalRow(t, tasks, { compact: true })).join("") : `<div class="vb-tcol-empty">Nothing in progress</div>`}</div></div>` +
        `<div class="vb-tcol"><div class="vb-tcol-head"><span class="vb-tlabel">Up next <b>${pad(upNext.length)}</b></span></div>` +
        `<div class="vb-tcol-rows">${upNext.length ? upNext.map((t) => terminalRow(t, tasks, { compact: true })).join("") : `<div class="vb-tcol-empty">Queue is clear</div>`}</div></div>` +
        `<div class="vb-tcol"><div class="vb-tcol-head"><span class="vb-tlabel">Done <b>${pad(done.length)}</b></span></div>` +
        `<div class="vb-tcol-rows">${doneShown.length ? doneShown.map((t) => terminalRow(t, tasks, { compact: true })).join("") + doneMore : `<div class="vb-tcol-empty">Nothing settled yet</div>`}</div></div>` +
        `</section>`
      : "";

    const acts = activityRows(v, 10);
    const activitySection =
      `<section class="vb-tact"><div class="vb-tact-head"><span class="vb-tlabel">Recent activity <b>${pad(threads.length)}</b></span><span class="vb-spacer"></span>${lastAt ? `<span class="vb-group-meta">last ${esc(ago(lastAt))}</span>` : ""}</div>` +
      (acts.length ? `<div class="vb-activity">${acts.join("")}</div>` : `<div class="vb-empty">No activity in #${esc(v.channel)} yet.</div>`) +
      `</section>`;

    return attentionStrip + cols + activitySection;
  }

  function activityRows(v, limit = Infinity) {
    const events = (v.threads || []).map((t) => {
      const latest = t.replies?.length ? t.replies[t.replies.length - 1] : t;
      const isTask = Boolean(t.task);
      return {
        id: t.id,
        at: t.lastAt || t.createdAt || "",
        actor: latest.author?.name || t.author?.name || "",
        kind: isTask ? (t.task.block?.data?.taskId ? `${t.task.block.data.taskId} · ${t.task.block.data.status || t.task.state}` : TASK_LABEL[t.task.state] || t.task.state) : t.replyCount ? `${t.replyCount} repl${t.replyCount === 1 ? "y" : "ies"}` : "post",
        tone: isTask ? (OPEN_TASK_STATES.has(t.task.state) ? TASK_TONE[t.task.state] : "ok") : "",
        summary: (isTask && t.task.block?.data?.title) || firstLine(latest.text) || firstLine(t.text) || (t.blocks?.[0] ? registry.summarize(t.blocks[0]) : "(update)"),
      };
    });
    events.sort((a, b) => String(b.at).localeCompare(String(a.at)));
    return events.slice(0, limit).map(
      (e) =>
        `<button type="button" class="vb-act-row" data-act="select" data-thread="${esc(e.id)}" data-selected="${st.selected === e.id}">` +
        `<span class="vb-act-dot"${e.tone ? ` data-tone="${e.tone}"` : ""}><i class="vb-dot"></i></span>` +
        `<span class="vb-act-kind">${esc(e.kind)}</span><span class="vb-act-sum">${esc(e.summary)}</span>` +
        `<span class="vb-act-actor">${esc(e.actor)}</span>${stamp(e.at, "vb-act-time")}</button>`,
    );
  }

  function inlineOverview(v) {
    const open = (v.tasks?.list || []).filter((t) => OPEN_TASK_STATES.has(t.task.state)).sort(byUrgency);
    const acts = activityRows(v, open.length ? Math.max(2, 5 - open.length) : 5);
    const total = (v.threads || []).length;
    const flight = open.length ? lineLabel("In flight", open.length) + `<div class="vb-lines">${open.map(lineRow).join("")}</div>` : "";
    const trail = acts.length
      ? lineLabel("Recent activity", "", total > acts.length ? `<button type="button" class="vb-linehead-more" data-act="lens" data-lens="threads">All ${total} threads</button>` : "") + `<div class="vb-activity">${acts.join("")}</div>`
      : `<div class="vb-empty">No activity in #${esc(v.channel)} yet.</div>`;
    return flight + trail;
  }

  /* viewSpec@1 sections */
  function section(s) {
    const head = (label, meta = "") =>
      `<div class="vb-section-head"><span class="vb-eyebrow">${esc(label)}${s.channel ? ` · #${esc(s.channel)}` : ""}</span>${s.fallbackFrom !== undefined ? `<span class="vb-chip" title="unknown block type">${esc(s.fallbackFrom || "?")} → feed</span>` : ""}${meta ? `<span class="vb-headmeta">${meta}</span>` : ""}</div>`;
    const filterText = s.filter ? Object.entries(s.filter).map(([k, v]) => `${k}=${typeof v === "object" ? Object.entries(v).map(([a, b]) => `${a}:${b}`).join(",") : v}`).join(" ") : "";
    let body = "";
    if (s.type === "status-strip") {
      const x = s.status;
      const taskBits = ["claimed", "blocked", "ready"].filter((k) => x.tasks[k]).map((k) => kit.dot(`${x.tasks[k]} ${k}`, TASK_TONE[k])).join(" ");
      body = `<div class="vb-stats">${[
        [x.threads, "threads"],
        [x.replies, "replies"],
        [x.people, "people"],
        [x.attachments, "files"],
        [x.tasks.open, "open tasks"],
      ]
        .map(([n, l]) => `<div class="vb-stat"><b>${n}</b><span>${l}</span></div>`)
        .join("")}${taskBits ? `<div class="vb-stat">${taskBits}</div>` : ""}</div>`;
      return `<div class="vb-section" data-type="status-strip">${head("Status", x.lastAt ? `last ${esc(ago(x.lastAt))}` : "")}${body}</div>`;
    }
    if (s.type === "task-list") {
      body = s.threads.length ? s.threads.map((t) => row(t, { side: t.task?.needs?.length ? `needs ${t.task.needs.map((n) => `#${shortId(n)}`).join(" ")}` : "" })).join("") : `<div class="vb-empty">No matching tasks.</div>`;
      return `<div class="vb-section" data-type="task-list">${head("Tasks", esc(filterText))}${body}</div>`;
    }
    if (s.type === "thread-focus") {
      body = s.thread ? thread(s.thread, { full: true }) : `<div class="vb-empty">Message ${esc(s.messageId)} wasn't found.</div>`;
      return `<div class="vb-section" data-type="thread-focus">${head("Thread", s.thread ? idTok(s.thread.id) : "")}${body}</div>`;
    }
    if (s.type === "attachment-strip") return `<div class="vb-section" data-type="attachment-strip">${head("Files", `${s.attachments.length}`)}${tiles(s.attachments, { strip: true })}</div>`;
    body = s.threads.length ? s.threads.map((t) => thread(t)).join("") : `<div class="vb-empty">Nothing here yet.</div>`;
    return `<div class="vb-section" data-type="feed">${head("Feed", esc(filterText))}${body}</div>`;
  }

  /* ── Render: regions ─────────────────────────────────────────────────── */

  function renderTop() {
    if (isInline()) return ($("top").innerHTML = inlineTop());
    const v = st.view;
    // With the channel column showing, the board switcher heads that column; otherwise it leads the top bar.
    const sidebar = st.width !== "narrow";
    $("top").innerHTML =
      `<span class="vb-brand">${MARK}<span>${esc(opts.title)}</span></span>` +
      (v && !sidebar ? navSep + boardSwitch(v) + navSep + channelSwitch(v) : "") +
      `<span class="vb-spacer"></span>` +
      (opts.onAction ? `<button class="vb-ghost vb-btn" data-act="refresh" aria-busy="${st.busy}" title="Refresh" aria-label="Refresh">${icon("refresh")}<span class="vb-btn-label">Refresh</span></button>` : "") +
      (opts.onAction && st.expanded_view ? `<button class="vb-ghost vb-btn" data-act="close-board" title="Return the board to the conversation">${icon("open")}<span class="vb-btn-label">Back to chat</span></button>` : "");
  }

  /** One channel row. Conventional channels carry their purpose as a tooltip; ones the board lacks say "new". */
  function chanButton(c, v, role = "") {
    const n = c.threads ? `<span class="vb-chan-n">${c.threads}</span>` : c.suggested ? `<span class="vb-chan-n vb-chan-new">new</span>` : "";
    const title = c.purpose ? ` title="${esc(`#${c.path}: ${c.purpose}`)}"` : "";
    return `<button class="vb-chan${c.suggested ? " vb-chan-suggested" : ""}"${role ? ` role="${role}"` : ""} data-act="switch" data-channel="${esc(c.path)}" aria-current="${c.path === v.channel}"${title}><span class="vb-chan-name">${esc(c.path)}</span>${n}</button>`;
  }

  function renderChans() {
    const v = st.view;
    if (!v) return ($("chans").innerHTML = "");
    const chans = (v.channels || []).map((c) => chanButton(c, v));
    $("chans").innerHTML =
      `<div class="vb-chans-board"><div class="vb-eyebrow">Board</div>${boardSwitch(v, "vb-nav-block")}</div>` +
      `<div class="vb-chans-list"><div class="vb-eyebrow">Channels${multiBoard(v) ? ` <span class="vb-faint">in ${esc(boardName(v))}</span>` : ""}</div>${chans.join("")}</div>`;
  }

  function renderHead() {
    const v = st.view;
    if (!v) return ($("head").innerHTML = `<span class="vb-title"><b>${st.loading ? "Loading…" : ""}</b></span>`);
    const c = v.tasks?.counts || {};
    // Feed and Threads count the same threads: one number (on Threads) says it.
    const counts = { overview: "", feed: "", tasks: v.tasks?.list?.length || 0, threads: v.threads.length, attachments: v.attachments?.length || 0 };
    if (isInline() && !v.sections) {
      const tabs = `<div class="vb-tabs" role="tablist" aria-label="Lens">${LENSES.map((l) => `<button role="tab" data-act="lens" data-lens="${l.id}" aria-selected="${st.lens === l.id}">${l.label}${counts[l.id] ? `<i>${counts[l.id]}</i>` : ""}</button>`).join("")}</div>`;
      const stage = stageOf(st.stage);
      const filter = stage ? `<button type="button" class="vb-filter" data-act="stage" data-stage="${stage[0]}" title="Clear filter">${stage[1]} only<span class="vb-sep">·</span>clear</button>` : "";
      return ($("head").innerHTML = `${tabs}<span class="vb-spacer"></span>${filter}`);
    }
    const tabs = v.sections
      ? `<span class="vb-headmeta">viewSpec@1 · ${esc(v.spec.layout)}</span>`
      : `<div class="vb-tabs vb-tabs-pane" role="tablist" aria-label="Lens">${LENSES.map((l) => `<button role="tab" data-act="lens" data-lens="${l.id}" aria-selected="${st.lens === l.id}">${l.label}${counts[l.id] ? `<i>${pad(counts[l.id])}</i>` : ""}</button>`).join("")}</div>`;
    const tally = !v.sections && (c.open || c.blocked)
      ? `<span class="vb-headmeta">${c.claimed ? `<b>${pad(c.claimed)}</b> in progress` : ""}${c.blocked ? `${c.claimed ? ` <span class="vb-sep">·</span> ` : ""}<b>${pad(c.blocked)}</b> stuck` : ""}${c.open && !c.claimed && !c.blocked ? `<b>${pad(c.open)}</b> open` : ""}</span>`
      : "";
    const title = v.sections && v.spec.title
      ? `<b>${esc(v.spec.title)}</b><span class="vb-dim">#${esc(v.channel)}</span>`
      : `${MARK}<b>${esc(boardName(v) || opts.title)}</b><span class="vb-crumb-sep" aria-hidden="true">/</span><span class="vb-head-chan">#${esc(v.channel)}</span>`;
    $("head").innerHTML =
      `<div class="vb-head-top"><button type="button" class="vb-title vb-title-tc" data-act="menu-title">${title}${icon("chevron")}</button><span class="vb-spacer"></span>${tally}</div>` +
      `<div class="vb-head-tabs">${tabs}</div>`;
  }

  function renderList() {
    const list = $("list");
    const v = st.view;
    const keep = list.scrollTop;
    const atBottom = list.scrollHeight - list.clientHeight - list.scrollTop < 40;
    if (st.error) {
      list.innerHTML = `<div class="vb-error"><b>Couldn't load the board.</b> ${esc(st.error)}</div>`;
      return;
    }
    if (!v) {
      list.innerHTML = `<div class="vb-empty">${st.loading ? "Connecting to the board…" : "No board data."}</div>`;
      return;
    }
    const notes = v.notes?.length ? `<div class="vb-notes">${v.notes.map(esc).join(" · ")}</div>` : "";
    let html = "";
    if (v.sections) {
      html = `<div class="vb-spec" data-layout="${esc(v.spec.layout)}">${v.sections.map(section).join("")}</div>`;
    } else if (st.lens === "overview") {
      html = overviewView(v);
    } else if (st.lens === "tasks") {
      html = isInline() ? inlineTasks(v.tasks?.list || []) : taskLanes(v.tasks?.list || []);
    } else if (st.lens === "threads") {
      html = v.threads.length ? [...v.threads].reverse().map((t) => row(t)).join("") : `<div class="vb-empty">No threads in #${esc(v.channel)} yet.</div>`;
    } else if (st.lens === "attachments") {
      html = tiles(v.attachments || []);
    } else {
      let ts = v.threads;
      let more = "";
      if (root.dataset.vbMode === "inline" && !st.showAll && ts.length > INLINE_THREADS) {
        more = `<button class="vb-more" data-act="show-all">Show ${ts.length - INLINE_THREADS} earlier thread${ts.length - INLINE_THREADS === 1 ? "" : "s"}</button>`;
        ts = ts.slice(-INLINE_THREADS);
      }
      html = ts.length ? more + ts.map((t) => thread(t)).join("") : `<div class="vb-empty">No messages in #${esc(v.channel)} yet.${canWrite() ? " Say something below." : ""}</div>`;
    }
    if (v.truncated) html = `<div class="vb-notes">Older threads were trimmed to fit.</div>` + html;
    list.innerHTML = notes + html;
    // Feed reads bottom-up (newest last): stay pinned to the bottom unless the user scrolled up.
    // Every other lens reads top-down, so a new lens (or channel) starts at the top.
    const place = `${v.channel}|${v.sections ? "spec" : st.lens}`;
    const moved = list.dataset.place !== place;
    if (!v.sections && st.lens === "feed" && (atBottom || moved || !list.dataset.seen)) list.scrollTop = list.scrollHeight;
    else list.scrollTop = moved ? 0 : keep;
    list.dataset.seen = "1";
    list.dataset.place = place;
  }

  function renderInsp() {
    const insp = $("insp");
    if (!isWide()) return (insp.innerHTML = "");
    const t = st.selected && findThread(st.selected);
    if (!t) {
      insp.innerHTML = `<div class="vb-insp-head"><span class="vb-eyebrow">Thread</span></div><div class="vb-insp-empty">Select a thread to read it here.</div>`;
      return;
    }
    const n = t.replyCount || t.replies.length;
    insp.innerHTML =
      `<div class="vb-insp-head"><span class="vb-eyebrow">Thread · ${n} repl${n === 1 ? "y" : "ies"}</span><span class="vb-spacer"></span><button class="vb-ghost" data-act="close-insp" title="Close">${icon("close")}</button></div>` +
      `<div class="vb-insp-body">${thread(t, { full: true })}${!t.repliesLoaded && n ? `<div class="vb-empty">Loading replies…</div>` : ""}</div>`;
  }

  function renderComposer() {
    const f = $("composer");
    const v = st.view;
    if (!canWrite() || !v || v.sections || st.lens === "attachments") {
      f.hidden = true;
      f.innerHTML = "";
      return;
    }
    f.hidden = false;
    const focused = f.contains(document.activeElement);
    f.innerHTML =
      (st.replyTo ? `<div class="vb-replying">Replying to <b>${esc(st.replyTo.author)}</b><button type="button" data-act="cancel-reply" title="Cancel reply">${icon("close")}</button></div>` : "") +
      (isInline()
        ? `<div class="vb-compose vb-compose-line"><textarea rows="1" name="text" placeholder="${st.replyTo ? "Reply in thread…" : `Post to #${esc(v.channel)}${canTask() ? " or /task to add a task" : ""}…`}" aria-label="Message">${esc(st.draft)}</textarea><button class="vb-send vb-btn" type="button" data-act="form-submit" ${st.draft.trim() ? "" : "disabled"}>${st.replyTo ? "Reply" : "Send"}${icon("arrow")}</button></div>`
        : `<div class="vb-compose"><textarea rows="1" name="text" placeholder="${st.replyTo ? "Reply in thread…" : `Message # ${esc(v.channel)}…`}" aria-label="Message">${esc(st.draft)}</textarea><button class="vb-send" type="button" data-act="form-submit" ${st.draft.trim() ? "" : "disabled"}>Send</button></div>`);
    if (focused) {
      const ta = f.querySelector("textarea");
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
    }
  }

  function renderStatus() {
    if (isInline() && st.view) renderTop();
    const v = st.view;
    const s = st.status;
    const tone = s.state === "live" ? "ok" : s.state === "error" ? "bad" : s.state === "syncing" ? "accent" : "muted";
    const label = s.text || { live: "Live", syncing: "Syncing", error: "Offline", connecting: "Connecting", idle: "Idle" }[s.state] || s.state;
    const src = v?.source ? `${v.source.mode}${v.source.url && v.source.mode !== "memory" ? ` · ${v.source.url.replace(/^https?:\/\//, "")}` : ""}` : "";
    $("status").innerHTML =
      `<span class="vb-dotlabel" data-tone="${tone}"><i class="vb-dot"></i>${esc(label)}</span>` +
      (src ? `<span class="vb-sep">·</span><span class="vb-hide-narrow">${esc(src)}</span>` : "") +
      `<span class="vb-spacer"></span>` +
      (v?.fetchedAt ? `<span>${esc(when(v.fetchedAt).split(" · ")[0])}</span>` : "");
  }

  function renderMenu() {
    const m = $("menu");
    const v = st.view;
    if (!st.menu || !v) {
      m.hidden = true;
      return;
    }
    m.hidden = false;
    if (st.menuAt) Object.assign(m.style, { top: `${st.menuAt.top}px`, left: `${st.menuAt.left}px` });
    if (st.menu === "boards") {
      m.innerHTML =
        `<div class="vb-eyebrow">Boards</div>` +
        boardsOf(v).map((b) => `<button class="vb-chan vb-boardrow" role="menuitem" data-act="switch" data-board="${esc(b.name)}" aria-current="${Boolean(b.current)}"><span class="vb-chan-name">${esc(b.label || b.name)}</span></button>`).join("") +
        `<div class="vb-menu-note">Each board has its own channels.</div>`;
      return;
    }
    const chans = (v.channels || []).map((c) => chanButton(c, v, "menuitem")).join("");
    m.innerHTML = `<div class="vb-eyebrow">Channels <span class="vb-faint">in ${esc(boardName(v))}</span></div>${chans}`;
  }

  function render() {
    const active = root.contains(document.activeElement) ? document.activeElement : null;
    const refocus = active && ["taskreason", "ntitle", "nneeds"].includes(active.name) ? { name: active.name, pos: active.selectionStart } : null;
    renderTop();
    renderRail();
    renderChans();
    renderHead();
    renderList();
    renderInsp();
    renderComposer();
    renderStatus();
    renderMenu();
    if (refocus) {
      const inp = root.querySelector(`input[name="${refocus.name}"]`);
      if (inp) {
        inp.focus();
        inp.setSelectionRange?.(refocus.pos ?? inp.value.length, refocus.pos ?? inp.value.length);
      }
    }
  }

  /* Lease clocks tick in place: only text nodes change, nothing re-renders. */
  const clock = setInterval(() => {
    const now = Date.now();
    for (const n of root.querySelectorAll("[data-until]")) {
      const next = leaseLeft(n.dataset.until, now, n.dataset.fmt);
      if (n.textContent !== next) n.textContent = next;
    }
    for (const n of root.querySelectorAll("[data-meter]")) {
      const share = leaseShare(n.dataset.meter, Number(n.dataset.lease), now);
      if (share != null) n.style.width = `${(share * 100).toFixed(1)}%`;
    }
  }, 1000);

  async function taskAct(action, done) {
    try {
      const out = await act(action);
      toast(done(out));
      return out;
    } catch {
      return null;
    }
  }

  /* ── Events ──────────────────────────────────────────────────────────── */

  async function onClick(e) {
    const link = e.target.closest("[data-vb-link]");
    if (link) {
      e.preventDefault();
      if (opts.onAction) act({ type: "open-link", url: link.dataset.vbLink }, { quiet: true }).catch(() => {});
      else window.open(link.dataset.vbLink, "_blank", "noopener");
      return;
    }
    const t = e.target.closest("[data-act]");
    if (!t || !root.contains(t)) {
      if (st.menu && !e.target.closest(".vb-menu")) {
        st.menu = false;
        renderMenu();
        renderTop();
        renderChans();
      }
      return;
    }
    const a = t.dataset.act;
    const v = st.view;
    if (a !== "menu" && a !== "menu-title" && st.menu && !t.closest(".vb-menu")) st.menu = false;
    switch (a) {
      case "menu":
      case "menu-title": {
        if (a === "menu-title" && root.dataset.vbMode !== "inline" && st.width !== "narrow") return;
        const kind = t.dataset.menu || "channels";
        st.menu = st.menu === kind ? false : kind;
        const r = t.getBoundingClientRect();
        const box = root.getBoundingClientRect();
        st.menuAt = { top: Math.round(r.bottom - box.top + 4), left: Math.round(Math.max(6, Math.min(r.left - box.left, box.width - 286))) };
        render();
        return;
      }
      case "lens":
        return act({ type: "lens", lens: t.dataset.lens }, { quiet: true }).catch(() => {});
      case "switch":
        st.menu = false;
        renderMenu();
        return act({ type: "switch", board: t.dataset.board || v?.request?.board, channel: t.dataset.board ? undefined : t.dataset.channel, lens: st.lens }).catch(() => {});
      case "refresh":
        return act({ type: "refresh" }).catch(() => {});
      case "stage":
        st.stage = st.stage === t.dataset.stage ? null : t.dataset.stage;
        if (st.stage && st.lens !== "tasks") return act({ type: "lens", lens: "tasks" }, { quiet: true }).catch(() => {});
        return render();
      case "open-board":
        return act({ type: "open-board", channel: v?.channel, lens: st.lens }, { quiet: true }).catch(() => {});
      case "close-board":
        return act({ type: "close-board" }, { quiet: true }).catch(() => {});
      case "show-all":
        st.showAll = true;
        return renderList();
      case "select":
        if (e.target.closest(".vb-actions, .vb-react, .vb-taskbar, .vb-taskform, .vb-newtask, button:not([data-act='select']), a, input")) return;
        return select(t.dataset.thread);
      case "expand": {
        const id = t.dataset.id;
        const th = findThread(id);
        if (!th?.repliesLoaded && opts.onAction) await act({ type: "thread", messageId: id }, { quiet: true }).catch(() => {});
        st.expanded.add(id);
        return render();
      }
      case "react": {
        if (!canWrite()) return;
        const id = t.dataset.id;
        const emoji = t.dataset.emoji;
        const me = v?.me?.id;
        const msg = allThreads().flatMap((x) => [x, ...(x.replies || [])]).find((m) => m.id === id);
        const remove = Boolean(me && msg?.reactions?.find((r) => r.emoji === emoji)?.actors?.includes(me));
        return act({ type: "react", messageId: id, emoji, remove, channel: v?.channel }).catch(() => {});
      }
      case "reply":
        st.replyTo = { id: t.dataset.id, author: t.dataset.author };
        renderComposer();
        $("composer").querySelector("textarea")?.focus();
        return;
      case "cancel-reply":
        st.replyTo = null;
        return renderComposer();
      case "close-insp":
        st.selected = null;
        return render();
      case "task": {
        if (!canTask()) return;
        const op = t.dataset.op;
        const id = t.dataset.id;
        if (op === "block" || op === "complete" || op === "release") {
          st.taskForm = st.taskForm?.id === id && st.taskForm.op === op ? null : { id, op, kind: "needs_input" };
          st.taskDraft = "";
          render();
          root.querySelector('input[name="taskreason"]')?.focus();
          return;
        }
        const label = { claim: "Claimed", renew: "Renewed", unblock: "Unblocked", reopen: "Reopened" }[op] || op;
        return taskAct({ type: "task", op, taskId: id }, (out) => `${label} #${shortId(id)}${out?.lease?.epoch ? ` · epoch ${out.lease.epoch}` : ""}`);
      }
      case "task-kind":
        if (st.taskForm) st.taskForm.kind = t.dataset.kind;
        return render();
      case "task-cancel":
        st.taskForm = null;
        st.taskDraft = "";
        return render();
      case "new-task":
        st.newTask = { title: "", needs: "" };
        render();
        root.querySelector('input[name="ntitle"]')?.focus();
        return;
      case "new-task-cancel":
        st.newTask = null;
        return render();
      case "form-submit":
        if (t.disabled) return;
        return submitForm(t.closest("form"));
    }
  }

  function onKey(e) {
    if (e.target.matches?.(".vb-row, .vb-line") && (e.key === "Enter" || e.key === " ")) {
      e.preventDefault();
      select(e.target.dataset.thread);
    }
    if (e.key === "Escape" && (st.taskForm || st.newTask) && e.target.closest?.(".vb-taskform, .vb-newtask")) {
      st.taskForm = null;
      st.newTask = null;
      render();
      return;
    }
    if (e.key === "Escape" && st.menu) {
      st.menu = false;
      renderMenu();
      renderTop();
      renderChans();
    }
    // Sandboxed MCP App frames often lack allow-forms, so no form submits natively: Enter and the
    // submit buttons call submitForm() directly.
    if (e.target.name === "text" && e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      submitForm($("composer"));
    }
    if (["taskreason", "ntitle", "nneeds"].includes(e.target.name) && e.key === "Enter" && !e.isComposing) {
      e.preventDefault();
      submitForm(e.target.form);
    }
  }
  function onInput(e) {
    if (e.target.name === "taskreason") {
      st.taskDraft = e.target.value;
      return;
    }
    if (e.target.name === "ntitle" || e.target.name === "nneeds") {
      if (!st.newTask) return;
      st.newTask[e.target.name === "ntitle" ? "title" : "needs"] = e.target.value;
      const b = e.target.form?.querySelector('[data-act="form-submit"]');
      if (b) b.disabled = !st.newTask.title.trim();
      return;
    }
    if (e.target.name !== "text") return;
    st.draft = e.target.value;
    const send = $("composer").querySelector(".vb-send");
    if (send) send.disabled = !st.draft.trim();
    e.target.style.height = "auto";
    e.target.style.height = `${Math.min(140, e.target.scrollHeight)}px`;
  }
  const submitForm = (form) => form && onSubmit({ preventDefault() {}, target: form });
  async function onSubmit(e) {
    e.preventDefault();
    const form = e.target.dataset?.form;
    if (form === "task") return submitTaskForm(e.target);
    if (form === "new-task") return submitNewTask();
    const text = st.draft.trim();
    if (!text || !canWrite()) return;
    const v = st.view;
    const slash = !st.replyTo && canTask() && text.match(/^\/task\s+(.+)$/s);
    if (slash) {
      st.draft = "";
      renderComposer();
      const out = await taskAct({ type: "task-create", channel: v.channel, title: slash[1].trim() }, () => "Task created");
      if (!out) {
        st.draft = text;
        renderComposer();
      }
      return;
    }
    const action = st.replyTo ? { type: "reply", messageId: st.replyTo.id, text, channel: v.channel } : { type: "post", channel: v.channel, text };
    const prevDraft = st.draft;
    st.draft = "";
    const prevReply = st.replyTo;
    st.replyTo = null;
    renderComposer();
    try {
      await act(action);
      toast(action.type === "reply" ? "Replied" : "Posted");
    } catch {
      st.draft = prevDraft;
      st.replyTo = prevReply;
      renderComposer();
    }
  }

  async function submitTaskForm(f) {
    const { id, op } = f.dataset;
    const text = st.taskDraft.trim();
    if (op === "block" && !text) return f.querySelector("input")?.focus();
    const action = { type: "task", op, taskId: id };
    if (op === "block") Object.assign(action, { reason: text, kind: st.taskForm?.kind || "needs_input" });
    if (op === "complete" && text) action.result = text;
    if (op === "release" && text) action.reason = text;
    st.taskForm = null;
    st.taskDraft = "";
    const out = await taskAct(action, () => `${{ block: "Blocked", complete: "Completed", release: "Released" }[op]} #${shortId(id)}`);
    // A failed write leaves the form closed: the toast says why, and a lost claim has nothing left to settle.
    if (!out) render();
  }
  async function submitNewTask() {
    const n = st.newTask;
    if (!n?.title.trim()) return;
    const needs = String(n.needs || "").split(/[\s,]+/).map((x) => x.replace(/^#/, "")).filter(Boolean);
    st.newTask = null;
    const out = await taskAct({ type: "task-create", channel: st.view.channel, title: n.title.trim(), ...(needs.length ? { needs } : {}) }, () => "Task created");
    if (!out) {
      st.newTask = n;
      render();
    }
  }

  root.addEventListener("click", onClick);
  root.addEventListener("keydown", onKey);
  root.addEventListener("input", onInput);
  root.addEventListener("submit", onSubmit);

  measure();
  render();

  return {
    el: root,
    update(data) {
      if (data) accept(data);
    },
    setError(message) {
      st.error = message || null;
      st.loading = false;
      render();
    },
    setLoading(on = true) {
      st.loading = on;
      st.busy = on;
      render();
    },
    setStatus(status) {
      st.status = { ...st.status, ...status };
      renderStatus();
    },
    setTheme(theme) {
      opts.theme = theme;
      applyTheme();
    },
    setMode(mode) {
      root.dataset.vbMode = ["inline", "pane", "embed"].includes(mode) ? mode : "embed";
      measure();
      render();
    },
    // The host shows the board full screen and can put it back in the conversation.
    setExpanded(on) {
      st.expanded_view = Boolean(on);
      render();
    },
    setLens(lens) {
      st.lens = lens;
      render();
    },
    get state() {
      return { lens: st.lens, selected: st.selected, view: st.view };
    },
    toast,
    destroy() {
      clearInterval(clock);
      ro?.disconnect();
      mql?.removeEventListener?.("change", onScheme);
      root.remove();
    },
  };
}

export { registerBlockRenderer, createBlockRegistry, renderTask, ui } from "../lib/blocks.mjs";
