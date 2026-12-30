import type { CheckpointReviewModel, WorkVerification, WorkVerificationPass } from "@openscout/protocol";
import { verificationTitle } from "../verification.ts";
import { age, clock, esc, header } from "./card.ts";

export type Review = WorkVerification | CheckpointReviewModel;
export type Check = { label: string; exitCode: number; bound: boolean; durationMs?: number };
const short = (head: string | null) => head?.slice(0, 9) ?? "no revision";
const result = (c: Check) => c.exitCode !== 0 ? "Failed" : c.bound ? "Passed" : "Unbound";

export function rowsFor(view: Review): Check[] {
  if (view.schema === "scout.work-verification/v1") return view.selected?.checks ?? [];
  return view.checks.map(c => ({ ...c, bound: Boolean(c.atHead && !view.revision.dirty) }));
}

function passLabel(p: WorkVerificationPass): string {
  if (p.status === "invalid") return "Invalid";
  if (!p.total) return "No checks";
  if (p.failed) return p.failed + " failed";
  return p.unbound ? p.unbound + " unbound" : p.total + " passed";
}

function trail(view: WorkVerification, disabled: boolean): string {
  if (view.history.length < 2) return "";
  const choices = view.history.map((p, i) => {
    const label = (i ? "Earlier" : "Latest") + " · " + short(p.headCommit ?? p.revision)
      + " · " + passLabel(p) + " · " + clock(p.at);
    return '<option value="' + i + '"' + (p.checkpointId === view.selected?.checkpointId ? " selected" : "")
      + ">" + esc(label) + "</option>";
  }).join("");
  return '<label class="v-trail">History<select data-history aria-label="View a published checkpoint"'
    + (disabled ? " disabled" : "") + ">" + choices + "</select></label>";
}

/** Navigation for the same evidence strip in Checks and in a handoff receipt. */
export function bindCheckGrid(root: HTMLElement, count: () => number, select: (index: number, focus: boolean) => void): void {
  root.addEventListener("click", event => {
    const target = event.target as HTMLElement;
    const jump = target.closest<HTMLElement>("[data-next]")?.dataset.next;
    const key = jump ?? target.closest<HTMLElement>("[data-check]")?.dataset.check;
    if (key != null) select(Number(key), jump != null);
  });
  root.addEventListener("keydown", event => {
    const key = (event.target as HTMLElement).dataset.check;
    const length = count();
    if (!length || key == null) return;
    const index = Number(key);
    const next = event.key === "Home" ? 0 : event.key === "End" ? length - 1
      : event.key === "ArrowRight" || event.key === "ArrowDown" ? (index + 1) % length
      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? (index + length - 1) % length : null;
    if (next != null) { event.preventDefault(); select(next, true); }
  });
}

export function checkGrid(checks: Check[], index: number, old: boolean): string {
  if (!checks.length) return "";
  const selected = checks[index];
  const cells = checks.map((check, i) => {
    const label = "Check " + (i + 1) + " · " + result(check) + " · " + check.label;
    const glyph = check.exitCode !== 0 ? "×" : check.bound ? "✓" : "–";
    return '<button type="button" class="v-cell" data-check="' + i + '" data-result="' + result(check)
      + '" aria-label="' + esc(label) + '" title="' + esc(label) + '" aria-pressed="' + (i === index)
      + '" tabindex="' + (i === index ? "0" : "-1") + '">' + glyph + "</button>";
  }).join("");
  const bar = '<div class="v-grid" role="group" aria-label="Recorded checks" data-old="' + old + '">' + cells + "</div>";
  if (!selected) return bar;
  const failures = checks.map((c, i) => c.exitCode !== 0 && i !== index ? i : -1).filter(i => i >= 0);
  const next = failures.find(i => i > index) ?? failures[0];
  const info = [
    "Exit " + selected.exitCode, selected.durationMs == null ? "" : selected.durationMs < 1000
      ? selected.durationMs + " ms" : (selected.durationMs / 1000).toFixed(1) + " s",
    selected.bound ? "Bound to the recorded revision" : "No clean revision binding",
  ].filter(Boolean).join(" · ");
  const jump = next == null ? "" : '<button type="button" class="c-btn" data-next="' + next + '">'
    + (selected.exitCode ? "Next failure" : "Show failure") + "</button>";
  return bar + '<div class="v-record" aria-live="polite"><div class="v-lead"><span class="v-meta"><b>' + result(selected)
    + "</b> · Check " + (index + 1) + " of " + checks.length + "</span>" + jump + '</div><code class="c-sel">'
    + esc(selected.label) + '</code><div class="v-meta">' + esc(info) + "</div></div>";
}

export function renderReview(view: Review, index: number, busy: boolean, offline: boolean): string {
  const work = view.schema === "scout.work-verification/v1" ? view : null;
  const checks = rowsFor(view);
  const selected = work?.selected;
  const head = view.schema === "scout.checkpoint-review/v1" ? view.revision.head : selected?.revision;
  const hasUnbound = checks.some(c => !c.bound);
  const failed = checks.filter(c => c.exitCode !== 0).length;
  const old = Boolean(offline || (work && work.basis !== "latest"));
  const title = view.schema === "scout.checkpoint-review/v1"
    ? "Recorded review · " + view.review.outcome
    : verificationTitle(view);
  const caption = view.schema === "scout.checkpoint-review/v1" ? view.review.id : view.title || view.workId;
  const first = work?.history[0];
  const notes = [
    checks.length && (old || failed || hasUnbound || !work) ? (checks.length - failed) + " of " + checks.length + " passed" : "",
    head ? "Checked " + short(head) : "",
    selected?.checkedAt ? age(selected.checkedAt) : "",
    hasUnbound ? "Unbound results" : "",
  ].filter(Boolean);
  const detail = work && [
    work.laneHeadCommit ? (work.laneHeadCommit === head ? "Matches published head" : "Published " + short(work.laneHeadCommit))
      : "No confirmed head",
    first && selected && first.checkpointId !== selected.checkpointId ? "Latest · " + passLabel(first) : "",
  ].filter(Boolean).join(" · ");
  return header("Checks", caption, work ? (offline ? "Offline" : clock(work.asOf)) : "Snapshot")
    + '<section class="v-body"><div class="v-lead" role="status"><strong>'
    + esc(offline ? "Last known results" : title) + '</strong><div class="v-meta">' + esc(notes.join(" · ")) + "</div></div>"
    + (detail ? '<div class="v-meta v-head" title="' + esc(work?.laneHeadCommit) + '">' + esc(detail) + "</div>" : "")
    + checkGrid(checks, index, old)
    + (work ? trail(work, busy) : "") + "</section>";
}
