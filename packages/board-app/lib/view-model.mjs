/**
 * The view model: pure functions from @vercel/board reads to what the viewer renders.
 * No I/O. The server (server.mjs) and any custom backend build the same shape, and
 * mountBoardView() renders it.
 *
 *   View = {
 *     v: 1, source: { mode, url, label }, me?: { id, handle },
 *     boards: [{ name, label, current }], board: { name, label },
 *     channels: [{ path, messages?, threads? }], channel, lens,
 *     spec: ViewSpec | null, sections: Section[] | null,   // viewSpec@1, resolved
 *     threads: Thread[], tasks: { counts, list: Thread[] }, attachments: AttachmentRef[],
 *     request: { board, channel, lens, spec, limit },      // what to re-fetch with
 *     fingerprint, watch: { tool, intervalMs }, fetchedAt, truncated?, notes?: string[]
 *   }
 *   Thread = Msg & { replyCount, replies: Msg[], repliesLoaded, lastAt }
 *   Msg    = { id, channel, re, author: { name, handle, kind, avatar }, createdAt, editedAt, deleted,
 *              text, labels, reactions: [{ emoji, count, actors }], attachments, blocks, task, links }
 */
import { OPEN_TASK_STATES, TASK_STATES, actorName, summarizeBlock, summarizeTask, trimOpaque } from "./blocks.mjs";

export const APP_URI = "ui://vb/board";
export const APP_MIME = "text/html;profile=mcp-app";
export const LENSES = ["overview", "feed", "tasks", "threads", "attachments"];
export const SPEC_BLOCK_TYPES = ["status-strip", "task-list", "thread-focus", "attachment-strip", "feed"];
export const MAX_PAYLOAD_BYTES = 900 * 1024;

export const normalizeLens = (l) => (LENSES.includes(l) ? l : "feed");
export const clampLimit = (n, def = 40, max = 100) => Math.min(max, Math.max(1, Math.trunc(Number(n)) || def));

/* ── Messages ───────────────────────────────────────────────────────────── */

const FENCE = /```json#[a-z][a-z0-9._-]*@\d+[^\n]*\n[\s\S]*?\n```[ \t]*\n?/g;
/** The message text with its schema fences removed (they render as blocks). */
export const stripBlockFences = (text) => String(text || "").replace(FENCE, "").replace(/\n{3,}/g, "\n\n").trim();

function authorOf(m) {
  const a = m.author || {};
  const id = m.by?.actor || "";
  // A raw hosted id (04lzwkEAqqDNzBbIcwbzhYNh) reads as "04lzwk…"; the full id stays in `id` and `handle`.
  const name = trimOpaque(a.name || a.handle || actorName(id)) || "unknown";
  return { id, name, handle: a.handle || actorName(id) || name, kind: a.kind || "", avatar: a.avatar || null, via: a.via?.name || null };
}

/** MessageView -> Msg. Tolerates partial objects (custom backends, tests). */
export function normalizeMessage(m) {
  if (!m || typeof m !== "object") return null;
  const reactions = Object.entries(m.reactions || {})
    .map(([emoji, actors]) => ({ emoji, count: Array.isArray(actors) ? actors.length : Number(actors) || 0, actors: Array.isArray(actors) ? actors : [] }))
    .filter((r) => r.count > 0);
  return {
    id: String(m.id),
    channel: m.channel || "",
    re: m.re ?? null,
    author: authorOf(m),
    createdAt: m.createdAt || null,
    editedAt: m.editedAt || null,
    deleted: Boolean(m.deleted),
    text: m.deleted ? "" : stripBlockFences(m.text),
    labels: Object.fromEntries(Object.entries(m.labels || {}).filter(([k]) => !k.startsWith("board."))),
    reactions,
    attachments: (m.attachments || []).map((a) => ({ id: String(a.id), name: a.name || "file", type: a.type || "", size: Number(a.size) || 0 })),
    blocks: (m.blocks || []).filter((b) => b && b.schema).map((b) => ({ schema: String(b.schema), version: Number(b.version) || 1, data: b.data ?? {} })),
    task: m.task && m.task.state ? m.task : null,
    links: (m.links || []).filter((l) => l?.url).map((l) => ({ url: l.url })),
    from: m.from || null,
  };
}

const BLOCK_STATUS_MAP = {
  in_progress: "claimed",
  working: "claimed",
  received: "claimed",
  replied: "claimed",
  claimed: "claimed",
  assigned: "ready",
  queued: "ready",
  open: "ready",
  ready: "ready",
  waiting: "waiting",
  blocked: "blocked",
  delivered: "completed",
  done: "completed",
  completed: "completed",
  failed: "failed",
  cancelled: "cancelled",
  canceled: "cancelled",
};

function deriveTaskFromBlocks(msg, replies = []) {
  let rootBlock = null;
  let latestBlock = null;
  for (const m of [msg, ...replies]) {
    for (const b of m.blocks || []) {
      const schema = String(b.schema || "");
      if ((schema === "task" || schema.endsWith("-task")) && b.data && typeof b.data === "object" && typeof b.data.status === "string") {
        if (!rootBlock) rootBlock = b;
        latestBlock = b;
      }
    }
  }
  if (!latestBlock) return null;
  const merged = { ...(rootBlock?.data || {}), ...(latestBlock.data || {}) };
  const rawStatus = String(merged.status || "").trim().toLowerCase();
  const state = BLOCK_STATUS_MAP[rawStatus] || "ready";
  const assignee = merged.assignee || merged.to || "";
  const requester = merged.requester || merged.from || msg.author?.handle || "";
  return {
    state,
    owner: requester,
    claim: assignee && (state === "claimed" || state === "blocked") ? { actor: assignee } : null,
    result: merged.delivery?.summary || null,
    source: "block",
    block: { schema: latestBlock.schema, version: latestBlock.version || 1, data: merged },
  };
}

/** A thread from its root, its replies (any order), and the board's reply count. */
export function toThread(root, replies = [], { replyCount, repliesLoaded = true } = {}) {
  const msg = normalizeMessage(root);
  if (!msg) return null;
  const rs = replies.map(normalizeMessage).filter(Boolean).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  const lastAt = rs.length ? rs[rs.length - 1].createdAt : msg.createdAt;
  const task = msg.task || deriveTaskFromBlocks(msg, rs);
  return { ...msg, task, replyCount: Number.isFinite(replyCount) ? replyCount : rs.length, replies: rs, repliesLoaded, lastAt };
}

/** Group a channel page (roots and replies, oldest first) into threads, newest activity last. */
export function threadsFromMessages(messages = []) {
  const roots = new Map();
  const orphans = new Map();
  for (const m of messages) {
    if (!m) continue;
    if (m.re == null) roots.set(String(m.id), { root: m, replies: [] });
    else (orphans.get(String(m.re)) || orphans.set(String(m.re), []).get(String(m.re))).push(m);
  }
  for (const [re, rs] of orphans) if (roots.has(re)) roots.get(re).replies.push(...rs);
  return [...roots.values()].map(({ root, replies }) => toThread(root, replies)).sort((a, b) => String(a.lastAt).localeCompare(String(b.lastAt)));
}

/* ── viewSpec@1 ─────────────────────────────────────────────────────────── */

/**
 * Validate a declarative view spec. Never throws: anything unusable is dropped or
 * downgraded, and `notes` say what happened. Unknown block types fall back to `feed`.
 *
 *   { title?, layout?: "stack" | "split", blocks: [{ type, channel?, filter?, messageId?, limit? }] }
 *   filter: string (text) | { state?, label?, by?, text? }
 */
export function normalizeSpec(spec) {
  const notes = [];
  if (spec == null) return { spec: null, notes };
  let s = spec;
  if (typeof s === "string") {
    try {
      s = JSON.parse(s);
    } catch {
      notes.push("spec is not valid JSON; showing the lens view");
      return { spec: null, notes };
    }
  }
  if (!s || typeof s !== "object" || Array.isArray(s)) {
    notes.push("spec must be an object; showing the lens view");
    return { spec: null, notes };
  }
  const rawBlocks = Array.isArray(s.blocks) ? s.blocks : [];
  if (!rawBlocks.length) notes.push("spec has no blocks; showing a feed");
  const blocks = (rawBlocks.length ? rawBlocks : [{ type: "feed" }]).slice(0, 8).map((b, i) => {
    const raw = b && typeof b === "object" ? b : { type: String(b ?? "") };
    let type = String(raw.type || "");
    const out = {};
    if (!SPEC_BLOCK_TYPES.includes(type)) {
      notes.push(`block ${i + 1}: unknown type ${JSON.stringify(type)}, showing a feed`);
      out.fallbackFrom = type || null;
      type = "feed";
    }
    out.type = type;
    if (typeof raw.channel === "string" && raw.channel.trim()) out.channel = raw.channel.trim().replace(/^#/, "").slice(0, 200);
    if (raw.messageId != null && String(raw.messageId).trim()) out.messageId = String(raw.messageId).trim().slice(0, 100);
    if (raw.limit != null) out.limit = clampLimit(raw.limit, 10, 50);
    const f = normalizeFilter(raw.filter);
    if (f) out.filter = f;
    if (type === "thread-focus" && !out.messageId) {
      notes.push(`block ${i + 1}: thread-focus needs messageId, showing a feed`);
      out.type = "feed";
      out.fallbackFrom = "thread-focus";
    }
    return out;
  });
  if (rawBlocks.length > 8) notes.push(`spec has ${rawBlocks.length} blocks; showing the first 8`);
  return {
    spec: {
      v: "viewSpec@1",
      title: typeof s.title === "string" ? s.title.slice(0, 120) : "",
      layout: s.layout === "split" ? "split" : "stack",
      blocks,
    },
    notes,
  };
}

function normalizeFilter(f) {
  if (f == null || f === "") return null;
  if (typeof f === "string") {
    if (TASK_STATES.includes(f) || f === "open") return { state: f };
    return { text: f.slice(0, 200) };
  }
  if (typeof f !== "object") return null;
  const out = {};
  if (typeof f.state === "string" && (TASK_STATES.includes(f.state) || f.state === "open" || f.state === "all")) out.state = f.state;
  if (typeof f.by === "string" && f.by) out.by = f.by.slice(0, 100);
  if (typeof f.text === "string" && f.text) out.text = f.text.slice(0, 200);
  if (f.label && typeof f.label === "object" && !Array.isArray(f.label)) {
    out.label = Object.fromEntries(Object.entries(f.label).slice(0, 8).map(([k, v]) => [String(k).slice(0, 64), String(v).slice(0, 200)]));
  } else if (typeof f.label === "string" && f.label) {
    const [k, ...v] = f.label.split("=");
    out.label = { [k]: v.join("=") || "*" };
  }
  return Object.keys(out).length ? out : null;
}

/** Apply a normalized filter to threads (client-side; the board's own filters differ by backend). */
export function filterThreads(threads, filter) {
  if (!filter) return threads;
  return threads.filter((t) => {
    if (filter.state && filter.state !== "all") {
      if (!t.task) return false;
      if (filter.state === "open" ? !OPEN_TASK_STATES.has(t.task.state) : t.task.state !== filter.state) return false;
    }
    if (filter.by) {
      const by = filter.by.toLowerCase();
      if (![t.author.handle, t.author.name, t.author.id].some((x) => String(x || "").toLowerCase() === by)) return false;
    }
    if (filter.text) {
      const q = filter.text.toLowerCase();
      if (![t.text, ...t.replies.map((r) => r.text)].some((x) => String(x || "").toLowerCase().includes(q))) return false;
    }
    if (filter.label) {
      for (const [k, v] of Object.entries(filter.label)) {
        if (!(k in t.labels)) return false;
        if (v !== "*" && !v.split("|").includes(t.labels[k])) return false;
      }
    }
    return true;
  });
}

/* ── Derived views ──────────────────────────────────────────────────────── */

export function taskCounts(threads) {
  const counts = Object.fromEntries(TASK_STATES.map((s) => [s, 0]));
  for (const t of threads) if (t.task) counts[t.task.state] = (counts[t.task.state] || 0) + 1;
  counts.open = TASK_STATES.filter((s) => OPEN_TASK_STATES.has(s)).reduce((n, s) => n + counts[s], 0);
  return counts;
}

/** Every attachment in these threads, newest first, with where it was posted. */
export function collectAttachments(threads) {
  const out = [];
  for (const t of threads) {
    for (const m of [t, ...t.replies]) {
      for (const a of m.attachments) out.push({ ...a, messageId: m.id, threadId: t.id, channel: m.channel, author: m.author.name, createdAt: m.createdAt });
    }
  }
  return out.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
}

export function statusOf(threads, channel) {
  const replies = threads.reduce((n, t) => n + t.replyCount, 0);
  const people = new Set();
  for (const t of threads) for (const m of [t, ...t.replies]) people.add(m.author.handle);
  const last = threads.reduce((a, t) => (String(t.lastAt) > String(a) ? t.lastAt : a), "");
  return { channel, threads: threads.length, replies, people: people.size, attachments: collectAttachments(threads).length, tasks: taskCounts(threads), lastAt: last || null };
}

/** A cheap change detector over a page of threads (ids, revisions, reply counts, reactions, task states). */
export function fingerprintThreads(threads) {
  let h = 2166136261;
  const mix = (s) => {
    for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619) >>> 0;
  };
  for (const t of threads) {
    mix(`${t.id}:${t.replyCount}:${t.editedAt || ""}:${t.task?.state || ""}:${t.reactions.map((r) => r.emoji + r.count).join(",")};`);
    for (const r of t.replies) mix(`${r.id}:${r.editedAt || ""}:${r.reactions.length};`);
  }
  return `${threads.length}-${h.toString(36)}`;
}

/* ── The model's digest ─────────────────────────────────────────────────── */

const oneLine = (s, n = 120) => {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

function digestThread(t) {
  const bits = [`#${t.id} ${t.author.name}: ${oneLine(t.text) || "(no text)"}`];
  if (t.task) bits.push(`[${summarizeTask(t.task)}]`);
  for (const b of t.blocks) bits.push(`[${summarizeBlock(b)}]`);
  if (t.attachments.length) bits.push(`[${t.attachments.length} file${t.attachments.length === 1 ? "" : "s"}]`);
  if (t.replyCount) bits.push(`(${t.replyCount} repl${t.replyCount === 1 ? "y" : "ies"})`);
  return `- ${bits.join(" ")}`;
}

/** The text content a model reads alongside the rendered view. */
export function summarizeView(view) {
  const where = `${view.board?.label || view.board?.name || "board"} #${view.channel}`;
  const lines = [];
  if (view.sections) {
    lines.push(`${view.spec?.title || "Custom view"} on ${where} (${view.spec.layout}, ${view.sections.length} block${view.sections.length === 1 ? "" : "s"}):`);
    for (const s of view.sections) {
      const head = `${s.type}${s.channel ? ` #${s.channel}` : ""}`;
      if (s.type === "status-strip") lines.push(`* ${head}: ${s.status.threads} threads, ${s.status.replies} replies, ${s.status.tasks.open} open tasks`);
      else if (s.type === "thread-focus") lines.push(`* ${head}: ${s.thread ? digestThread(s.thread).slice(2) : `#${s.messageId} not found`}`);
      else if (s.type === "attachment-strip") lines.push(`* ${head}: ${s.attachments.length} attachment(s)`);
      else {
        lines.push(`* ${head}: ${s.threads.length} thread(s)`);
        for (const t of s.threads.slice(-4)) lines.push(`  ${digestThread(t)}`);
      }
    }
  } else {
    const c = view.tasks.counts;
    lines.push(
      `${where} · ${view.lens}: ${view.threads.length} thread(s), ${c.open} open task(s)` +
        (c.open ? ` (${["claimed", "ready", "waiting", "blocked"].filter((s) => c[s]).map((s) => `${c[s]} ${s}`).join(", ")})` : "") +
        (view.attachments.length ? `, ${view.attachments.length} attachment(s)` : "") +
        ".",
    );
    const list = view.lens === "tasks" ? view.tasks.list : view.threads;
    for (const t of list.slice(-8)) lines.push(digestThread(t));
    if (view.lens === "attachments") for (const a of view.attachments.slice(0, 8)) lines.push(`- ${a.name} (${a.type || "file"}, ${a.size} B) in #${a.threadId} by ${a.author}`);
  }
  if (view.truncated) lines.push("(older threads trimmed to fit the result size)");
  if (view.notes?.length) lines.push(`Notes: ${view.notes.join("; ")}`);
  lines.push(`The view is rendered for the user; reply in one short sentence.`);
  return lines.join("\n");
}

/** Trim the oldest threads until the JSON is under the cap. Mutates and returns the view. */
export function fitPayload(view, max = MAX_PAYLOAD_BYTES) {
  const size = () => new TextEncoder().encode(JSON.stringify(view)).length;
  while (size() > max && view.threads.length > 1) {
    view.threads.shift();
    view.truncated = true;
  }
  return view;
}
