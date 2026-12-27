import { HARNESS_MARKS } from "./harness-marks.ts";
import type { LedgerMark } from "./ledger-row.ts";
import { esc, harnessKey, scoutMark } from "./ui-kit.ts";

export type CoinMark = LedgerMark | "idle";

export const ARROW = `<svg class="l-go" viewBox="0 0 8 8" aria-hidden="true"><path d="M1 7 7.4.6M2.4.6h5v5"/></svg>`;
export const CHEV = `<i class="l-chev" aria-hidden="true"></i>`;
export const ctrl = (key: string, label: string, cls: string, body: string, attrs = "") =>
  `<div class="${cls}" data-key="${esc(key)}" role="${/^(?:open:|scout|answer)/.test(key) ? "link" : "button"}" tabindex="0" aria-label="${esc(label)}"${attrs}>${body}</div>`;
export const noteHtml = (text: string, action = "") => `<section class="ledger l-note"><span>${esc(text)}</span>${action}</section>`;

export function coin(r: { harness: string | null; name?: string | null; actor?: string | null; mark: CoinMark }): string {
  const sp = r.harness === "scout" ? scoutMark() : r.harness === "channel" ? "<b>#</b>" : null;
  const g = sp ? undefined : HARNESS_MARKS[harnessKey(r.harness) ?? ""];
  const badge = r.mark === "part" ? `<i class="l-notch"></i>`
    : r.mark === "done" ? `<svg class="l-tick" viewBox="0 0 10 10"><path d="M2.4 5.3 4.3 7.1 7.7 3.2"/></svg>`
    : r.mark === "blocked" ? `<i class="l-block"></i>`
    : r.mark === "cancelled" ? `<i class="l-stop"></i>` : "";
  const init = (r.harness ?? r.actor ?? (r.name ?? "").replace(/^scout-(?:platform-)?|^project-/i, "")).trim().slice(0, 1).toUpperCase() || "S";
  return `<span class="l-coin"${g?.tint ? ` style="--tint:${g.tint}"` : ""}><span>${sp ?? g?.svg ?? `<b>${esc(init)}</b>`}</span>${badge}</span>`;
}
