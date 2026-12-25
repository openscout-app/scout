/**
 * The Work card's markup: one 28px line per task, in the order they were sent. A row opens under itself.
 *
 * The header and the rows share one grid, so the Scout mark sits over the coins, "Work" starts where the titles start,
 * and the link ends where the times end.
 */
import { HARNESS_MARKS } from "./harness-marks.ts";
import { countWords, isEnded, span, timeOf, type LedgerRow } from "./ledger-row.ts";
import { esc, harnessKey, harnessName, scoutMark } from "./ui-kit.ts";

export type LedgerView = {
  rows: LedgerRow[];
  more: number;
  /** The key of the open row. */
  open: string | null;
  /** What the open row says about its last action. */
  notice?: string | null;
  cancelling?: boolean;
  /** Whether the host can call tools, which Cancel needs, and whether there is a Scout address to link to. */
  canCall: boolean;
  web: boolean;
  build?: string | null;
  now?: number;
};

const ARROW = `<svg class="l-go" viewBox="0 0 8 8" aria-hidden="true"><path d="M1 7 7.4.6M2.4.6h5v5"/></svg>`;

function control(key: string, label: string, cls: string, content: string, attrs = ""): string {
  const role = /^(?:open:|scout$|answer$)/.test(key) ? "link" : "button";
  return `<div class="${cls}" data-key="${esc(key)}" role="${role}" tabindex="0" aria-label="${esc(label)}"${attrs}>${content}</div>`;
}

/** The ring is the whole task. The amber notch is one part of it. */
function coin(row: LedgerRow): string {
  const glyph = HARNESS_MARKS[harnessKey(row.harness) ?? ""];
  const badge = row.mark === "part" ? `<i class="l-notch"></i>`
    : row.mark === "done" ? `<svg class="l-tick" viewBox="0 0 10 10"><path d="M2.4 5.3 4.3 7.1 7.7 3.2"/></svg>` : "";
  return `<span class="l-coin"${glyph?.tint ? ` style="--tint:${glyph.tint}"` : ""}><span>${
    glyph?.svg ?? `<b>${esc((row.harness ?? row.name ?? "").slice(0, 1).toUpperCase())}</b>`}</span>${badge}</span>`;
}

function status(row: LedgerRow): string {
  const text = `<span>${row.lead ? `<span class="l-lead">${esc(row.lead)}</span>` : ""}${esc(row.status)}</span>`;
  if (row.mark !== "waiting" && row.mark !== "part") return `<span class="l-quiet">${esc(row.status)}</span>`;
  return `<span class="${row.mark === "part" ? "l-part" : "l-pill"}" title="${esc((row.lead ?? "") + row.status)}"><i class="l-wait"></i>${text}</span>`;
}

function harnessLabel(row: LedgerRow): string | null {
  const key = harnessKey(row.harness);
  return key ? harnessName(key) : row.harness;
}

function openWork(row: LedgerRow, cls: string, content: string): string {
  return row.workUrl || row.followUrl ? control(`open:${row.key}`, `Open work: ${row.title}`, cls, content) : "";
}

function detail(row: LedgerRow, view: LedgerView, now: number): string {
  const asks = row.questions.map((question) => `<div class="l-q"><p>${esc(question.text)}</p>`
    + `<p class="l-dim">${esc([question.options.join(" / "), question.since && `waiting ${span(question.since, now)}`].filter(Boolean).join(" · "))}</p>`
    + (view.web ? control("answer", "Answer in Scout", "l-link l-main", `Answer in Scout ${ARROW}`) : "") + "</div>").join("");
  const list = (name: string, items: string[]) => (items.length ? `<section><h4>${name}</h4><ul>${items.join("")}</ul></section>` : "");
  const lists = list("Parts", row.parts.map((part) => `<li><span>${esc(part.label)}</span>${part.waits
    ? `<b><i class="l-wait"></i>${esc([part.state, span(part.since, now)].filter(Boolean).join(" · "))}</b>`
    : `<span>${esc(part.state)}</span>`}</li>`))
    + list("Latest", row.latest.map((step) => `<li><span>${esc(step.text)}</span><time>${span(step.ts, now)}</time></li>`));
  const who = [harnessLabel(row), row.host, row.flightId?.split("-").at(-1)?.slice(-6), view.build];
  return `<div class="l-detail">${asks}`
    + (row.wait ? `<p class="l-q">${esc(row.wait.text)}${row.wait.since ? ` <span class="l-dim">· ${span(row.wait.since, now)}</span>` : ""}</p>` : "")
    + (row.said ? `<p class="l-said">${esc(row.said)}</p>` : "")
    + (lists ? `<div class="l-lists">${lists}</div>` : "")
    + (view.notice ? `<p class="l-dim" role="status">${esc(view.notice)}</p>` : "")
    + `<footer><span class="l-who">${row.name ? `<span class="l-name">${esc(row.name)} · </span>` : ""}${esc(who.filter(Boolean).join(" · "))}</span>`
    + (row.canCancel && row.flightId && view.canCall
      ? control(`cancel:${row.flightId}`, `Cancel ${row.title}`, "l-link", view.cancelling ? "Cancelling…" : "Cancel") : "")
    + openWork(row, "l-link l-main", `Open work ${ARROW}`) + "</footer></div>";
}

function line(row: LedgerRow, view: LedgerView, now: number): string {
  const open = view.open === row.key;
  const label = [row.title, harnessLabel(row), `${row.lead ?? ""}${row.status}`, !isEnded(row.mark) && row.mark !== "waiting" ? "in progress" : row.mark];
  return `<li class="l-item m-${row.mark}${open ? " l-open" : ""}">`
    + control(`row:${row.key}`, label.filter(Boolean).join(", "), "l-row", coin(row)
      + `<span class="l-t"><span title="${esc(row.title)}">${esc(row.title)}</span>${row.name ? `<small>${esc(row.name)}</small>` : ""}</span>`
      + `<span class="l-now">${status(row)}</span><time>${timeOf(row, now)}</time>`, ` aria-expanded="${open}"`)
    + openWork(row, "l-jump", ARROW) + (open ? detail(row, view, now) : "") + "</li>";
}

export function ledgerHtml(view: LedgerView): string {
  const now = view.now ?? Date.now();
  const head = view.rows.length > 1
    ? `<header class="l-hd">${scoutMark()}<b>Work</b><span class="l-sum">${esc(countWords(view.rows))}</span>`
      + (view.web ? control("scout", "Open Scout", "l-link", `Scout ${ARROW}`) : "") + "</header>" : "";
  return `<section class="ledger" aria-label="Scout work">${head}<ul class="l-rows">${view.rows.map((row) => line(row, view, now)).join("")}</ul>`
    + (view.more ? `<p class="l-more">${view.more} more in Scout</p>` : "") + "</section>";
}

/** One quiet line in place of the rows. */
export function noteHtml(text: string, action = ""): string {
  return `<section class="ledger l-note"><span>${esc(text)}</span>${action}</section>`;
}

/** What an older card leaves behind in a host that will not give it zero height. */
export function stubHtml(): string {
  return noteHtml("Moved to the newer Work card", control("show", "Show this task here", "l-link", "Show"));
}
