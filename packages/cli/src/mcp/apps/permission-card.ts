/**
 * Standard Scout Permission & Decision card renderer for MCP Apps
 * (`decision.html`, `artifacts.html`, `view.html`).
 */
import { age, esc, type Card } from "./card.ts";
import { reviewPermission } from "./permission-review.ts";
import { openCardLink } from "./work-link.ts";

export type PermissionWhere = { project?: string; session?: string; harness?: string; host?: string };
export type PermissionAction = { summary?: string; tool?: string; command?: string; target?: string; fields?: Array<{ key: string; value: string }> };

export type DecisionCardRecord = {
  id: string;
  askedBy?: string;
  createdAt?: number;
  state?: "open" | "needs_material" | "answered" | "defaulted" | "closed";
  plain?: { question?: string; options?: string[]; because?: string; defaultAction?: string };
  card?: {
    kind?: "decision" | "permission";
    question?: string;
    options?: Array<{ key?: string; label?: string; result?: string }>;
    action?: PermissionAction;
    where?: string | PermissionWhere;
    scope?: string;
    reason?: string;
    answers?: Array<{ kind?: string; label?: string; grants?: string[] }>;
  };
  answer?: { answer?: string; text?: string; at?: number; by?: "operator" | "default" };
};

export type NormalizedOption = {
  key: string;
  label: string;
  sub: string | null;
  kind: "allow_once" | "allow_always" | "deny" | "choice";
  primary: boolean;
  kbd: string | null;
};

const FOLD = 5;
const SHELL_RE = /^(?:bash|shell|run_command|terminal|sh|zsh)$/i;
const NATIVE_RE = /^native:([a-z0-9_-]+):[0-9a-f-]{8,}$/i;
const EMBED_PREFIX = "scout:permission-embed:";

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

export const isOpenDecisionRecord = (v: DecisionCardRecord): boolean => v.state === "open" || v.state === "needs_material";
export const isPermissionRecord = (v: DecisionCardRecord): boolean => v.card?.kind === "permission";

function cleanAskedBy(raw?: string): string | null {
  const s = str(raw);
  if (!s) return null;
  return NATIVE_RE.exec(s)?.[1] ?? s.replace(/\.[^.]+$/, "").replace(/^agent\./, "");
}

export function formatDecisionWhere(v: DecisionCardRecord): { label: string | null; project: string | null } {
  const w = v.card?.where;
  if (typeof w === "string" && w.trim()) return { label: w.trim(), project: null };
  if (w && typeof w === "object") {
    const project = str(w.project);
    const parts = [str(w.session), str(w.harness), !str(w.session) ? project : null, str(w.host)]
      .filter((p): p is string => Boolean(p))
      .filter((p, i, a) => a.indexOf(p) === i);
    return { label: parts.join(" · ") || cleanAskedBy(v.askedBy), project };
  }
  return { label: cleanAskedBy(v.askedBy), project: null };
}

export function normalizeDecisionOptions(v: DecisionCardRecord): NormalizedOption[] {
  const c = v.card;
  if (c?.kind === "permission" && Array.isArray(c.answers) && c.answers.length) {
    const raw = c.answers.slice(0, 6);
    const stacked = raw.length >= 4 || raw.some((a) => (str(a.label)?.length ?? 0) > 22 || Boolean(a.grants?.length));
    return raw.map((a, i) => {
      const rk = str(a.kind);
      const kind: NormalizedOption["kind"] = rk === "deny" ? "deny" : rk === "allow_always" ? "allow_always" : rk === "allow_once" ? "allow_once" : "choice";
      const label = str(a.label) ?? (kind === "allow_once" ? "Allow once" : kind === "allow_always" ? "Allow always" : kind === "deny" ? "Deny" : `Option ${i + 1}`);
      const sub = Array.isArray(a.grants) && a.grants.length ? `Grants ${a.grants.slice(0, 2).join(", ")}` : null;
      const kbd = stacked ? String(i + 1) : kind === "allow_once" ? "Y" : kind === "allow_always" ? "A" : kind === "deny" ? "N" : String(i + 1);
      return { key: rk ?? String(i + 1), label, sub, kind, primary: kind === "allow_once" || (i === 0 && kind !== "deny"), kbd };
    });
  }
  if (Array.isArray(c?.options) && c.options.length) {
    return c.options.slice(0, 6).map((o, i) => ({
      key: str(o.key) ?? String(i + 1),
      label: str(o.label) ?? str(o.key) ?? `Option ${i + 1}`,
      sub: str(o.result),
      kind: "choice",
      primary: i === 0,
      kbd: str(o.key) ?? String(i + 1),
    }));
  }
  return (v.plain?.options ?? []).filter((o) => typeof o === "string" && o.trim()).slice(0, 6).map((label, i) => ({
    key: String(i + 1), label: label.trim(), sub: null, kind: "choice", primary: i === 0, kbd: String(i + 1),
  }));
}

export function decisionListSummary(v: DecisionCardRecord) {
  const c = v.card;
  const { label: where } = formatDecisionWhere(v);
  const reason = str(v.plain?.because) ?? str(c?.reason);
  const answer = str(v.answer?.text) ?? str(v.answer?.answer);
  const optionCount = normalizeDecisionOptions(v).length;
  if (c?.kind === "permission") {
    const tool = str(c.action?.tool);
    const cmd = str(c.action?.command);
    const target = str(c.action?.target);
    const first = cmd ? (cmd.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith("#")) ?? cmd.trim()) : null;
    const clip = first && first.length > 72 ? `${first.slice(0, 71)}…` : first;
    const detail = clip ?? target ?? reason ?? str(c.action?.summary) ?? str(c.question) ?? "Permission request";
    const title = tool && !detail.toLowerCase().startsWith(tool.toLowerCase()) ? `${tool} · ${detail}` : detail;
    return { title, where, reason: clip || target ? reason : null, answer, optionCount };
  }
  const asked = str(c?.question) ?? str(v.plain?.question) ?? str(c?.action?.summary) ?? "Decision waiting";
  return { title: asked.split(/\n\s*\n/)[0]?.trim() || asked, where, reason, answer, optionCount };
}

function tokenizeShell(line: string, progFirst: boolean): string {
  let seen = !progFirst;
  return line.split(/(\s+)/).map((p) => {
    if (!p || /^\s+$/.test(p)) return esc(p);
    if (/^(?:&&|\|\||\||;|>|>>|<|<<-?'?[\w-]+'?|2>&1)$/.test(p)) { seen = false; return `<span class="sp-t" data-k="op">${esc(p)}</span>`; }
    if (/^['"].*['"]$/.test(p)) return `<span class="sp-t" data-k="str">${esc(p)}</span>`;
    if (/^\$[A-Za-z_]\w*$|^[A-Za-z_]\w*=/.test(p)) return `<span class="sp-t" data-k="var">${esc(p)}</span>`;
    if (/^--?[\w-]+/.test(p)) return `<span class="sp-t" data-k="flag">${esc(p)}</span>`;
    if (!seen) { seen = true; return `<span class="sp-t" data-k="prog">${esc(p)}</span>`; }
    return esc(p);
  }).join("");
}

function renderCommand(id: string, action: PermissionAction, project: string | null, expanded: boolean): string {
  const tool = str(action.tool);
  const cmd = str(action.command);
  const target = str(action.target);
  const fields = Array.isArray(action.fields) ? action.fields.filter((f) => str(f.key) && str(f.value)) : [];
  const text = cmd ?? target;
  if (!text && !fields.length) return "";
  const shell = Boolean(cmd && (tool ? SHELL_RE.test(tool) : /(?:&&|\|\||\||<<|\b(?:python3?|bun|npm|git|sed|cat|rm|mv|cp|curl)\b)/.test(cmd)));
  const rawLines = text ? text.split(/\r?\n/) : [];
  const hasMore = rawLines.length > FOLD;
  const shown = hasMore && !expanded ? rawLines.slice(0, FOLD) : rawLines;
  let docEnd: string | null = null;
  const body = shown.map((line, i) => {
    if (docEnd !== null) {
      if (line.trim() === docEnd) docEnd = null;
      return `<span class="sp-line" data-doc="1">${esc(line)}</span>`;
    }
    const hd = /<<-?\s*['"]?([A-Za-z_][\w-]*)['"]?/.exec(line);
    if (hd) docEnd = hd[1]!;
    return `<span class="sp-line">${shell ? tokenizeShell(line, i === 0) : esc(line)}</span>`;
  }).join("");
  return `<figure class="sp-cmd" data-shell="${shell ? "1" : "0"}"><figcaption class="sp-cmd-hd"><span class="sp-cmd-cwd">${esc(project ?? tool ?? (shell ? "shell" : "action"))}</span>`
    + (text ? `<button type="button" class="sp-cmd-copy" data-sp-copy="${esc(id)}" aria-label="Copy command">Copy</button>` : "")
    + `</figcaption>`
    + (text ? `<pre class="sp-cmd-body" tabindex="0"><code>${body}</code></pre>` : "")
    + (hasMore ? `<button type="button" class="sp-cmd-more" data-sp-more="${esc(id)}" aria-expanded="${expanded}">${expanded ? "Show less" : `Show all (${rawLines.length} lines)`}</button>` : "")
    + (fields.length ? `<dl class="sp-fields">${fields.slice(0, 6).map((f) => `<dt>${esc(f.key)}</dt><dd>${esc(f.value)}</dd>`).join("")}</dl>` : "")
    + `</figure>`;
}

export function isLoopbackWebOrigin(origin: string | null | undefined): origin is string {
  if (!origin) return false;
  try {
    const u = new URL(origin);
    return (u.protocol === "http:" || u.protocol === "https:") && (u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "[::1]");
  } catch { return false; }
}

export const permissionInboxPath = (v: DecisionCardRecord): string =>
  `/inbox?request=${encodeURIComponent(isPermissionRecord(v) && !v.id.startsWith("permission:") ? `permission:${v.id}` : v.id)}`;

export interface RenderDecisionCardOptions {
  expanded?: boolean;
  status?: string | null;
  canMessage?: boolean;
  canTools?: boolean;
  openUrl?: string | null;
  embedOrigin?: string | null;
}

export function renderStandardDecisionCard(v: DecisionCardRecord, opts: RenderDecisionCardOptions = {}): string {
  const c = v.card;
  const settled = !isOpenDecisionRecord(v);
  const perm = isPermissionRecord(v);
  const { label: where, project } = formatDecisionWhere(v);
  const tool = str(c?.action?.tool);
  const reason = str(v.plain?.because) ?? str(c?.reason);
  const question = str(c?.question) ?? str(v.plain?.question) ?? str(c?.action?.summary) ?? "Decision waiting";
  const scope = str(c?.scope);
  const choices = normalizeDecisionOptions(v);
  const stack = choices.length >= 4 || choices.some((o) => o.label.length > 22 || Boolean(o.sub));
  const answerSaid = str(v.answer?.text) ?? str(v.answer?.answer);
  const headText = perm ? (reason ?? str(c?.action?.summary) ?? question) : question;
  const timeText = settled ? (v.state ?? "settled") : age(v.createdAt);

  let body = "";
  if (perm && c?.action) {
    body += renderCommand(v.id, c.action, project, Boolean(opts.expanded));
    if (scope && !settled) body += `<div class="sp-scope">${esc(scope)}</div>`;
  } else if (reason) {
    body += `<div class="sp-ctx">${esc(reason)}</div>`;
  }
  if (settled) {
    const meta = [v.answer?.by === "default" ? "default" : null, typeof v.answer?.at === "number" ? `${age(v.answer.at)} ago` : null].filter(Boolean).join(" · ");
    body += `<div class="sp-ans"><b>${esc(answerSaid ?? v.state ?? "Settled")}</b>${meta ? `<span>${esc(meta)}</span>` : ""}</div>`;
  }

  let bar = "";
  if (!settled) {
    const buttons = choices.map((o) => {
      const kbd = o.kbd ? `<kbd class="sp-kbd">${esc(o.kbd)}</kbd>` : "";
      const txt = o.sub ? `<span class="sp-opt-txt"><span>${esc(o.label)}</span><span class="sp-opt-sub">${esc(o.sub)}</span></span>` : `<span>${esc(o.label)}</span>`;
      const attr = perm ? `data-sp-review="${esc(v.id)}"` : `data-sp-pick="${esc(v.id)}"`;
      return `<button type="button" class="${o.kind === "deny" ? "sp-deny" : "sp-btn"}"${o.primary ? ` data-pri="1"` : ""} ${attr} data-sp-choice="${esc(o.label)}">${stack ? `${kbd}${txt}` : `${txt}${kbd}`}</button>`;
    }).join("");
    const links = [
      opts.canMessage ? `<button type="button" class="sp-link" data-sp-discuss="${esc(v.id)}">Discuss</button>` : "",
      opts.openUrl ? `<button type="button" class="sp-link" data-sp-open="${esc(opts.openUrl)}">Open in Scout</button>` : "",
    ].filter(Boolean).join("");
    bar = `<div class="sp-bar">${buttons ? `<div class="sp-acts"${stack ? ` data-stack="1"` : ""} role="group" aria-label="${perm ? "Permission choices" : "Decision choices"}">${buttons}</div>` : ""}${opts.status || links ? `<div class="sp-meta-row"><span class="sp-status" role="status">${esc(opts.status ?? "")}</span>${links}</div>` : ""}</div>`;
  } else if (opts.openUrl) {
    bar = `<div class="sp-bar"><div class="sp-meta-row"><span class="sp-status"></span><button type="button" class="sp-link" data-sp-open="${esc(opts.openUrl)}">Open in Scout</button></div></div>`;
  }

  const cardHtml = `<section class="sp-card" data-kind="${perm ? "permission" : "decision"}" data-settled="${settled ? "1" : "0"}" data-sp-id="${esc(v.id)}">`
    + `<header class="sp-head"><span class="sp-dot" aria-hidden="true"></span><span class="sp-label">${esc(perm ? `Permission${tool ? ` · ${tool}` : ""}` : "Decision")}</span>`
    + `<span class="sp-reason" title="${esc(headText)}">${esc(headText)}</span>`
    + (where ? `<span class="sp-where" title="${esc(where)}">${esc(where)}</span>` : "")
    + (timeText ? `<span class="sp-where">${esc(timeText)}</span>` : "")
    + `</header>${body ? `<div class="sp-body">${body}</div>` : ""}${bar}</section>`;

  const canEmbed = !settled && perm && isLoopbackWebOrigin(opts.embedOrigin);
  return `<div class="sp-wrap"${canEmbed ? ` data-sp-embed-id="${esc(v.id)}" data-sp-embed-origin="${esc(opts.embedOrigin!)}"` : ""}>${cardHtml}</div>`;
}

export interface PermissionCardController {
  expandedIds: Set<string>;
  statusById: Map<string, string>;
  syncEmbeds(root: ParentNode): void;
  handleClick(target: HTMLElement | null, records: readonly DecisionCardRecord[]): boolean;
}

export function createPermissionCardController(
  card: Card,
  callbacks: { render: () => void; onDecided?: (id: string) => void; onOpen?: (url: string) => void },
): PermissionCardController {
  const expandedIds = new Set<string>();
  const statusById = new Map<string, string>();
  let listening = false;

  function ensureListener(): void {
    if (listening || typeof window === "undefined") return;
    listening = true;
    window.addEventListener("message", (ev) => {
      const d = ev.data as { type?: unknown; id?: unknown; height?: unknown } | null;
      if (!d || typeof d.type !== "string" || !d.type.startsWith(EMBED_PREFIX) || typeof d.id !== "string" || !d.id) return;
      for (const wrap of document.querySelectorAll<HTMLElement>(`.sp-wrap[data-sp-embed-id="${CSS.escape(d.id)}"]`)) {
        if (wrap.dataset.spEmbedOrigin !== ev.origin) continue;
        const frame = wrap.querySelector<HTMLIFrameElement>("iframe.sp-embed");
        if (!frame) continue;
        if (d.type === `${EMBED_PREFIX}ready` || d.type === `${EMBED_PREFIX}resize`) {
          const h = typeof d.height === "number" && Number.isFinite(d.height) ? Math.max(88, Math.min(560, Math.ceil(d.height))) : 180;
          frame.style.height = `${h}px`;
          wrap.dataset.live = "1";
        } else if (d.type === `${EMBED_PREFIX}decided`) {
          statusById.set(d.id, "Decision sent.");
          callbacks.onDecided?.(d.id);
        }
      }
    });
  }

  return {
    expandedIds,
    statusById,
    syncEmbeds(root) {
      if (typeof document === "undefined") return;
      const wraps = root.querySelectorAll<HTMLElement>(".sp-wrap[data-sp-embed-id]");
      if (!wraps.length) return;
      ensureListener();
      const theme = document.documentElement.dataset.theme === "dark" ? "dark" : "light";
      for (const wrap of wraps) {
        const id = wrap.dataset.spEmbedId;
        const origin = wrap.dataset.spEmbedOrigin;
        if (!id || !isLoopbackWebOrigin(origin) || wrap.querySelector("iframe.sp-embed")) continue;
        const frame = document.createElement("iframe");
        frame.className = "sp-embed";
        frame.title = "Scout permission approval";
        frame.src = `${origin}/embed/permission?id=${encodeURIComponent(id)}&theme=${theme}`;
        wrap.appendChild(frame);
      }
    },
    handleClick(target, records) {
      if (!target) return false;
      const btn = target.closest<HTMLElement>("button[data-sp-copy],button[data-sp-more],button[data-sp-review],button[data-sp-pick],button[data-sp-discuss],button[data-sp-open]");
      if (!btn) return false;
      if (btn.dataset.spCopy) {
        const rec = records.find((r) => r.id === btn.dataset.spCopy);
        const raw = str(rec?.card?.action?.command) ?? str(rec?.card?.action?.target) ?? "";
        if (raw) void card.copy(raw).then((ok) => { btn.textContent = ok ? "Copied" : "Copy"; if (ok) window.setTimeout(() => { btn.textContent = "Copy"; }, 1400); });
        return true;
      }
      if (btn.dataset.spMore) {
        const id = btn.dataset.spMore;
        if (expandedIds.has(id)) expandedIds.delete(id); else expandedIds.add(id);
        callbacks.render();
        return true;
      }
      if (btn.dataset.spReview) {
        const id = btn.dataset.spReview;
        if (card.can("tools")) {
          statusById.set(id, "Opening Scout confirmation…");
          callbacks.render();
          void reviewPermission(card, { requestId: id }).then((msg) => { statusById.set(id, msg); callbacks.render(); });
        } else {
          const rec = records.find((r) => r.id === id);
          const url = rec ? card.page(permissionInboxPath(rec)) : null;
          if (url) { if (callbacks.onOpen) callbacks.onOpen(url); else void openCardLink(card, url); }
        }
        return true;
      }
      if (btn.dataset.spPick) {
        const id = btn.dataset.spPick;
        const choice = btn.dataset.spChoice ?? "";
        if (card.can("message") && choice) {
          statusById.set(id, `Sending "${choice}"…`);
          callbacks.render();
          void card.say(`For Scout decision ${id}, choose: ${choice}`).then((ok) => { statusById.set(id, ok ? `Sent "${choice}" to chat.` : "Chat did not accept the message."); callbacks.render(); });
        }
        return true;
      }
      if (btn.dataset.spDiscuss) {
        const id = btn.dataset.spDiscuss;
        if (card.can("message")) void card.say(`Help me decide on Scout decision ${id}.`).then((ok) => { statusById.set(id, ok ? "Sent to chat." : "Chat did not accept the message."); callbacks.render(); });
        return true;
      }
      if (btn.dataset.spOpen) {
        if (callbacks.onOpen) callbacks.onOpen(btn.dataset.spOpen); else void openCardLink(card, btn.dataset.spOpen);
        return true;
      }
      return false;
    },
  };
}
