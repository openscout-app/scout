/**
 * Block registry: how the viewer draws structured data a message carries.
 *
 * A @vercel/board message has `blocks`, each `{ schema, version, data }`, parsed from
 * ```json#<name>@<version> fences in its text. This module maps a schema to a renderer
 * that returns an HTML string. It is isomorphic (no DOM, no Node APIs): the browser
 * component and the MCP server both import it, the server for text digests.
 *
 * Built in:
 *   git-commit@1         { sha, title }              (built into every board)
 *   vercel-deployment@1  { url, gitSha? }            (built into every board)
 *   sandbox@1            { id, action, ... }         (the docs' example schema; register it on your board)
 *   anything else        a quiet key/value card
 *
 * Extend:
 *   import { registerBlockRenderer } from "@openscout/vb-mcp-app/blocks";
 *   registerBlockRenderer("deploy-plan@2", (block, ui) => ui.card({ block, title: block.data.name, body: ui.kv([["env", block.data.env]]) }));
 *
 * A key is `name@version` (exact) or `name` (any version). Exact wins.
 * A renderer is a function `(block, ui) => html`, or `{ render, summarize }` where
 * `summarize(block) => string` is the one-line text a model reads in the tool digest.
 */

/* ── Helpers every renderer gets (keeps extensions on the same visual system) ── */

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ESC[c]);

const SAFE_URL = /^(https?:\/\/|mailto:)/i;
export const safeUrl = (u) => (SAFE_URL.test(String(u || "")) ? String(u) : "");

const shortSha = (sha) => String(sha || "").slice(0, 7);
const hostOf = (url) => {
  try {
    const u = new URL(url);
    return u.host + (u.pathname !== "/" ? u.pathname : "");
  } catch {
    return String(url || "");
  }
};

/** The UI kit a renderer receives as its second argument. All return HTML strings. */
export const ui = {
  esc,
  safeUrl,
  shortSha,
  hostOf,
  /** Quiet mono text (no pill): `ui.chip("a1b2c3d")`. tone: accent | ok | bad | muted tints the text only. */
  chip: (text, { tone = "", title = "" } = {}) =>
    `<span class="vb-chip"${tone ? ` data-tone="${esc(tone)}"` : ""}${title ? ` title="${esc(title)}"` : ""}>${esc(text)}</span>`,
  /** A status dot with a label: `ui.dot("running", "accent")`. */
  dot: (label, tone = "") => `<span class="vb-dotlabel"${tone ? ` data-tone="${esc(tone)}"` : ""}><i class="vb-dot"></i>${esc(label)}</span>`,
  /** A link that the host opens (never navigates the frame). */
  link: (url, label) => {
    const href = safeUrl(url);
    if (!href) return esc(label ?? url);
    return `<a class="vb-link" href="${esc(href)}" data-vb-link="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(label ?? hostOf(href))}</a>`;
  },
  /** Hairline key/value rows: `ui.kv([["env", "production"], ["region", "iad1"]])`. Values are escaped unless wrapped with ui.raw(). */
  kv: (rows) =>
    `<dl class="vb-kv">${rows
      .filter((r) => r && r[1] !== undefined && r[1] !== null && r[1] !== "")
      .map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v && v.__html !== undefined ? v.__html : esc(typeof v === "object" ? JSON.stringify(v) : v)}</dd>`)
      .join("")}</dl>`,
  /** Mark trusted HTML for ui.kv values. */
  raw: (html) => ({ __html: String(html) }),
  /** Join pieces with quiet middots: `ui.meta(["EP02-SCRIPT", "High"])`. Pieces are HTML (escape text yourself). */
  meta: (parts) => parts.filter(Boolean).join(`<span class="vb-sep">·</span>`),
  /** The standard block card: one tone surface. A plain head line (schema · meta), optional title, body. */
  card: ({ block, title = "", meta = "", body = "", tone = "" }) =>
    `<div class="vb-block"${tone ? ` data-tone="${esc(tone)}"` : ""} data-schema="${esc(block ? `${block.schema}@${block.version}` : "")}">` +
    `<div class="vb-block-head"><span class="vb-block-schema">${esc(block ? `${block.schema}@${block.version}` : "")}</span>${meta ? `<span class="vb-sep">·</span><span class="vb-block-meta">${meta}</span>` : ""}</div>` +
    (title ? `<div class="vb-block-title">${title}</div>` : "") +
    (body ? `<div class="vb-block-body">${body}</div>` : "") +
    `</div>`,
};


/* ── Built-in renderers ─────────────────────────────────────────────────── */

const SANDBOX_TONE = { started: "accent", running: "accent", created: "", stopped: "muted", completed: "ok", succeeded: "ok", failed: "bad", errored: "bad", error: "bad" };

export const BUILTIN_RENDERERS = {
  "git-commit@1": {
    render: (b, k) =>
      k.card({
        block: b,
        meta: k.chip(k.shortSha(b.data.sha), { title: b.data.sha }),
        title: k.esc(b.data.title),
      }),
    summarize: (b) => `commit ${shortSha(b.data.sha)} ${b.data.title || ""}`.trim(),
  },
  "vercel-deployment@1": {
    render: (b, k) =>
      k.card({
        block: b,
        meta: b.data.gitSha ? k.chip(k.shortSha(b.data.gitSha), { title: b.data.gitSha }) : "",
        title: k.link(b.data.url, hostOf(b.data.url)),
      }),
    summarize: (b) => `deployment ${hostOf(b.data.url)}${b.data.gitSha ? ` @${shortSha(b.data.gitSha)}` : ""}`,
  },
  sandbox: {
    render: (b, k) => {
      const { id, action, ...rest } = b.data || {};
      const tone = SANDBOX_TONE[String(action || "").toLowerCase()] ?? "";
      const extra = Object.entries(rest).slice(0, 6);
      return k.card({
        block: b,
        meta: action ? k.dot(action, tone) : "",
        title: `<span class="vb-mono">${k.esc(id || "sandbox")}</span>`,
        body: extra.length ? k.kv(extra) : "",
      });
    },
    summarize: (b) => `sandbox ${b.data?.id || ""} ${b.data?.action || ""}`.trim(),
  },
};

/** Any schema without a renderer: a quiet card with its first fields. */
export function genericRenderer(b, k) {
  const data = b.data && typeof b.data === "object" ? b.data : { value: b.data };
  const entries = Object.entries(data);
  const shown = entries.slice(0, 8);
  const more = entries.length - shown.length;
  return k.card({ block: b, body: k.kv(shown) + (more > 0 ? `<div class="vb-dim vb-small">+${more} more field${more === 1 ? "" : "s"}</div>` : "") });
}

const genericSummary = (b) => {
  const first = b.data && typeof b.data === "object" ? Object.entries(b.data).slice(0, 2).map(([k, v]) => `${k}=${typeof v === "object" ? "…" : v}`).join(" ") : "";
  return `${b.schema}@${b.version}${first ? ` ${first}` : ""}`;
};

/* ── Registry ───────────────────────────────────────────────────────────── */

const toEntry = (fn) => {
  if (typeof fn === "function") return { render: fn };
  if (fn && typeof fn.render === "function") return fn;
  throw new TypeError("A block renderer is a function (block, ui) => html, or { render, summarize? }");
};
const validKey = (k) => typeof k === "string" && /^[a-z][a-z0-9._-]*(@\d+)?$/.test(k);

/** A registry of block renderers. The module keeps one shared registry; create your own for isolation. */
export function createBlockRegistry(initial = BUILTIN_RENDERERS) {
  const map = new Map();
  const api = {
    register(schema, fn) {
      if (!validKey(schema)) throw new TypeError(`Block schema key must be "name" or "name@version" (got ${JSON.stringify(schema)})`);
      map.set(schema, toEntry(fn));
      return () => map.delete(schema);
    },
    unregister: (schema) => map.delete(schema),
    has: (schema) => map.has(schema),
    keys: () => [...map.keys()],
    /** The entry for a block: exact `name@version`, then `name`, then null. */
    resolve(block) {
      if (!block) return null;
      return map.get(`${block.schema}@${block.version}`) || map.get(String(block.schema)) || null;
    },
    /** Render a block to HTML. A renderer that throws falls back to the generic card. */
    render(block, extraUi = {}) {
      const kit = { ...ui, ...extraUi };
      const entry = api.resolve(block);
      if (entry) {
        try {
          const out = entry.render(block, kit);
          if (typeof out === "string") return out;
          if (out && typeof out.outerHTML === "string") return out.outerHTML;
        } catch (e) {
          console.warn(`[vb] renderer for ${block.schema}@${block.version} failed:`, e);
        }
      }
      return genericRenderer(block, kit);
    },
    summarize(block) {
      const entry = api.resolve(block);
      try {
        if (entry?.summarize) return String(entry.summarize(block));
      } catch {}
      return genericSummary(block);
    },
    /** A child registry: own entries first, then this one's. */
    extend(renderers = {}) {
      const child = createBlockRegistry({});
      for (const k of api.keys()) child.register(k, map.get(k));
      for (const [k, fn] of Object.entries(renderers || {})) child.register(k, fn);
      return child;
    },
  };
  for (const [k, fn] of Object.entries(initial || {})) api.register(k, fn);
  return api;
}

/** The shared registry the viewer and server use by default. */
export const blocks = createBlockRegistry();

/** Plug a custom schema into every viewer in this page/process. Returns an unregister function. */
export const registerBlockRenderer = (schema, fn) => blocks.register(schema, fn);
export const renderBlock = (block, extraUi) => blocks.render(block, extraUi);
export const summarizeBlock = (block) => blocks.summarize(block);

/* ── Native task (message.task) ─────────────────────────────────────────── */

/** @vercel/board task states, in lifecycle order, and how each reads. */
export const TASK_STATES = ["waiting", "ready", "claimed", "blocked", "completed", "failed", "canceled"];
export const TASK_LABEL = { waiting: "Waiting", ready: "Ready", claimed: "Claimed", blocked: "Blocked", completed: "Completed", failed: "Failed", canceled: "Canceled" };
export const TASK_TONE = { waiting: "muted", ready: "", claimed: "accent", blocked: "bad", completed: "ok", failed: "bad", canceled: "muted" };
export const OPEN_TASK_STATES = new Set(["waiting", "ready", "claimed", "blocked"]);

const actorName = (id) => {
  const s = String(id || "");
  if (!s) return "";
  // board:client:claude -> claude · vercel:user:u_1+claude -> claude · vercel:user:u_abc -> u_abc
  const plus = s.lastIndexOf("+");
  if (plus >= 0) return s.slice(plus + 1).replace(/^.*:/, "");
  return s.split(":").pop();
};
export { actorName };

/** An opaque machine id (a raw Vercel user id like 04lzwkEAqqDNzBbIcwbzhYNh): long, unbroken, letters mixed with digits. */
const OPAQUE = /^[A-Za-z0-9_-]{16,}$/;
const isOpaque = (s) => OPAQUE.test(s) && /\d/.test(s) && /[A-Za-z]/.test(s);

/**
 * An actor as people read it: the name from actorName(), and an opaque id cut to six characters
 * ("04lzwk…"). The full id belongs in a title attribute; the digest keeps actorName().
 */
export const trimOpaque = (s) => (isOpaque(String(s ?? "")) ? `${String(s).slice(0, 6)}…` : String(s ?? ""));
export const actorLabel = (id) => trimOpaque(actorName(id));

/**
 * A message or task id as a short display token, without the "#": board ids ("16") stay whole;
 * hosted ids ("msg_24a3b3f9-4d9b-4b19-8a11-078637a084a3_1") become their first six significant
 * characters ("24a3b3"). Show the full id in a title.
 */
export const shortId = (id) => {
  const s = String(id ?? "");
  if (s.length <= 8) return s;
  const core = s.replace(/^[a-z]+_/i, "").replace(/[^A-Za-z0-9]/g, "");
  return (core || s).slice(0, 6);
};

const relUntil = (iso, now = Date.now()) => {
  const ms = Date.parse(iso) - now;
  if (!Number.isFinite(ms)) return "";
  if (ms <= 0) return "lease ended";
  const m = Math.round(ms / 60000);
  return m < 1 ? "<1m left" : m < 60 ? `${m}m left` : `${Math.round(m / 60)}h left`;
};

const clock = (iso) => {
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}` : "";
};

/**
 * The native task, as one quiet line: a 6px dot, the state in plain words, then owner or holder,
 * lease, and what it waits for, separated by middots. A second plain line carries a block reason
 * or a result when there is one. No stepper, no pills, no buttons.
 * `task` is message.task: { state, owner, by, for, epoch, blocked, result, reason, needs, claim }.
 */
export function renderTask(task, { id = "", at = "", now = Date.now(), lease = true } = {}) {
  if (!task || !task.state) return "";
  const state = TASK_STATES.includes(task.state) ? task.state : "ready";
  const who = task.claim?.actor || task.for || task.owner || "";
  const bits = [
    who ? `<span title="${esc(who)}">${task.for && !task.claim ? "for " : ""}${esc(actorLabel(who))}</span>` : "",
    task.claim && lease ? esc(relUntil(task.claim.until, now)) : "",
    task.needs?.length ? `needs ${task.needs.map((n) => (shortId(n) === String(n) ? `#${esc(n)}` : `<span title="#${esc(n)}">#${esc(shortId(n))}</span>`)).join(", ")}` : "",
    at ? esc(clock(at)) : "",
  ].filter(Boolean);
  const note = task.blocked ? `${task.blocked.kind ? `${esc(task.blocked.kind)}: ` : ""}${esc(task.blocked.reason || "")}` : task.result ? esc(task.result) : task.reason ? esc(task.reason) : "";
  return (
    `<div class="vb-task" data-state="${esc(state)}"${id ? ` data-task="${esc(id)}"` : ""}>` +
    `<div class="vb-taskline"><span class="vb-dotlabel" data-tone="${TASK_TONE[state]}"><i class="vb-dot"></i>${TASK_LABEL[state]}</span>${bits.map((b) => `<span class="vb-sep">·</span><span>${b}</span>`).join("")}</div>` +
    (note ? `<div class="vb-tasknote">${note}</div>` : "") +
    `</div>`
  );
}

export function summarizeTask(task) {
  if (!task?.state) return "";
  const who = task.claim ? ` held by ${actorName(task.claim.actor)}` : task.for ? ` for ${actorName(task.for)}` : "";
  const why = task.blocked?.reason ? ` (${task.blocked.reason})` : task.result ? ` (${task.result})` : task.reason ? ` (${task.reason})` : "";
  return `task ${task.state}${who}${why}`;
}
