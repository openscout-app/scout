import { HARNESS_MARKS } from "./harness-marks.ts";
import { isEnded, span, timeOf, type LedgerRow } from "./ledger-row.ts";
import { esc, harnessKey, harnessName, scoutMark } from "./ui-kit.ts";

export type LedgerView = {
  rows: LedgerRow[];
  more: number;
  summary?: string | null;
  expanded?: boolean;
  open: string | null;
  notice?: string | null;
  cancelling?: boolean;
  canCall: boolean;
  web: boolean;
  build?: string | null;
  now?: number;
};

export const ARROW = `<svg class="l-go" viewBox="0 0 8 8" aria-hidden="true"><path d="M1 7 7.4.6M2.4.6h5v5"/></svg>`;
export const CHEV = `<i class="l-chev" aria-hidden="true"></i>`;
export const ctrl = (key: string, label: string, cls: string, body: string, attrs = "") =>
  `<div class="${cls}" data-key="${esc(key)}" role="${/^(?:open:|scout|answer)/.test(key) ? "link" : "button"}" tabindex="0" aria-label="${esc(label)}"${attrs}>${body}</div>`;
const hLabel = (r: LedgerRow) => r.harness === "scout" ? "Operator" : r.harness === "channel" ? "Channel" : harnessName(harnessKey(r.harness) ?? "") || r.harness;
const actorOf = (r: LedgerRow) => { const t = r.actor === undefined ? r.name : r.actor; return t && t !== r.title ? t : r.project !== r.title ? r.project ?? null : null; };
const openVerb = (r: LedgerRow) => (r.workUrl ? "Open work" : /\/sessions\//.test(r.followUrl ?? "") ? "Open session" : "Open conversation");
const openWork = (r: LedgerRow, cls: string, body: string) => (r.workUrl || r.followUrl ? ctrl(`open:${r.key}`, `${openVerb(r)}: ${r.title}`, cls, body) : "");

export function coin(r: Pick<LedgerRow, "harness" | "name" | "actor" | "mark">): string {
  const sp = r.harness === "scout" ? scoutMark() : r.harness === "channel" ? "<b>#</b>" : null;
  const g = sp ? undefined : HARNESS_MARKS[harnessKey(r.harness) ?? ""];
  const badge = r.mark === "part" ? `<i class="l-notch"></i>`
    : r.mark === "done" ? `<svg class="l-tick" viewBox="0 0 10 10"><path d="M2.4 5.3 4.3 7.1 7.7 3.2"/></svg>`
    : r.mark === "blocked" ? `<i class="l-block"></i>`
    : r.mark === "cancelled" ? `<i class="l-stop"></i>` : "";
  const init = (r.harness ?? r.actor ?? (r.name ?? "").replace(/^scout-(?:platform-)?|^project-/i, "")).trim().slice(0, 1).toUpperCase() || "S";
  return `<span class="l-coin"${g?.tint ? ` style="--tint:${g.tint}"` : ""}><span>${sp ?? g?.svg ?? `<b>${esc(init)}</b>`}</span>${badge}</span>`;
}

function status(r: LedgerRow): string {
  if (r.mark !== "waiting" && r.mark !== "part") return `<span class="l-quiet" title="${esc(r.status)}">${esc(r.status)}</span>`;
  return `<span class="${r.mark === "part" ? "l-part" : "l-pill"}" title="${esc((r.lead ?? "") + r.status)}"><i class="l-wait"></i><span>${r.lead ? `<span class="l-lead">${esc(r.lead)}</span>` : ""}${esc(r.status)}</span></span>`;
}

function detail(r: LedgerRow, v: LedgerView, now: number): string {
  const asks = r.questions.map((q) => `<div class="l-q"><p>${esc(q.text)}</p><p class="l-dim">${esc([q.options.join(" / "), q.since && `waiting ${span(q.since, now)}`].filter(Boolean).join(" · "))}</p>${v.web ? ctrl("answer", "Answer in Scout", "l-link l-main", `Answer in Scout ${ARROW}`) : ""}</div>`).join("");
  const sec = (n: string, items: string[]) => (items.length ? `<section><h4>${n}</h4><ul>${items.join("")}</ul></section>` : "");
  const lists = sec("Parts", r.parts.map((p) => `<li><span>${esc(p.label)}</span>${p.waits ? `<b><i class="l-wait"></i>${esc([p.state, span(p.since, now)].filter(Boolean).join(" · "))}</b>` : `<span>${esc(p.state)}</span>`}</li>`))
    + sec("Latest", r.latest.map((s) => `<li><span>${esc(s.text)}</span><time>${span(s.ts, now)}</time></li>`));
  const tag = actorOf(r), id = (r.flightId ?? (r.key.startsWith("note:") ? r.key.slice(5) : null))?.split("-").at(-1)?.slice(-6);
  const who = [hLabel(r), r.project && r.project !== tag && r.project !== r.title ? r.project : null, r.host, id, v.build].filter(Boolean).join(" · ");
  return `<div class="l-detail">${asks}`
    + (r.wait ? `<p class="l-q">${esc(r.wait.text)}${r.wait.since ? ` <span class="l-dim">· ${span(r.wait.since, now)}</span>` : ""}</p>` : "")
    + (r.said ? `<p class="l-said">${esc(r.said)}</p>` : "")
    + (lists ? `<div class="l-lists">${lists}</div>` : "")
    + (v.notice ? `<p class="l-dim" role="status">${esc(v.notice)}</p>` : "")
    + `<footer><span class="l-who">${r.name ? `<span${r.name !== tag ? "" : ' class="l-name"'}>${esc(r.name)} · </span>` : ""}${esc(who)}</span>`
    + (r.canCancel && r.flightId && v.canCall ? ctrl(`cancel:${r.flightId}`, `Cancel ${r.title}`, "l-link", v.cancelling ? "Cancelling…" : "Cancel") : "")
    + openWork(r, "l-link l-main", `${openVerb(r)} ${ARROW}`) + "</footer></div>";
}

function line(r: LedgerRow, v: LedgerView, now: number): string {
  const open = v.open === r.key, actor = actorOf(r);
  const label = [r.title, hLabel(r), `${r.lead ?? ""}${r.status}`, !isEnded(r.mark) && r.mark !== "waiting" ? "in progress" : r.mark].filter(Boolean).join(", ");
  return `<li class="l-item m-${r.mark}${open ? " l-open" : ""}">${ctrl(`row:${r.key}`, label, "l-row", `${coin(r)}<span class="l-t"><span title="${esc(r.title)}">${esc(r.title)}</span>${actor ? `<small>${esc(actor)}</small>` : ""}</span><span class="l-now">${status(r)}</span><time>${timeOf(r, now)}</time>${CHEV}`, ` aria-expanded="${open}"`)}${openWork(r, "l-jump", ARROW)}${open ? detail(r, v, now) : ""}</li>`;
}

export function ledgerHtml(v: LedgerView): string {
  const now = v.now ?? Date.now();
  const sum = v.summary?.trim() || `${v.rows.length + v.more} tasks`;
  const head = v.rows.length > 1 || v.more > 0 ? `<header class="l-hd">${scoutMark()}<span class="l-sum">${esc(sum)}</span>${v.web ? ctrl("scout", "Open Scout", "l-link", `Scout ${ARROW}`) : ""}</header>` : "";
  const foot = v.more > 0 ? (v.canCall ? ctrl("more", `Show ${v.more} more`, "l-more", `Show ${v.more} more ${CHEV}`) : v.web ? ctrl("scout", `${v.more} more`, "l-more", `${v.more} more ${ARROW}`) : `<p class="l-more">${v.more} more</p>`)
    : v.expanded && v.rows.length > 5 && v.canCall ? ctrl("less", "Show fewer", "l-more l-less", `Show fewer ${CHEV}`) : "";
  return `<section class="ledger" aria-label="Scout work">${head}<ul class="l-rows">${v.rows.map((r) => line(r, v, now)).join("")}</ul>${foot}</section>`;
}

export const noteHtml = (text: string, action = "") => `<section class="ledger l-note"><span>${esc(text)}</span>${action}</section>`;
export const stubHtml = () => noteHtml("Moved to the newer Work card", ctrl("show", "Show this task here", "l-link", "Show"));
