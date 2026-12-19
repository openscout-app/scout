/**
 * The Work card (`ui://scout/flight-tail.html`), shown by `ask`, `work_start`,
 * `flight_get` and `wait`.
 *
 * It answers "where is my ask": four steps, the last three events, and the
 * answer once there is one. It follows the ask live until it finishes. Cancel
 * shows only while the ask can still be cancelled (queued or waking).
 */
import type { CallToolResult } from "./host-bridge.ts";
import { Card, age, empty, esc, group, header, plural, resultText, rows, runtimeUnavailable, skeleton, type Row, type Tone } from "./card.ts";
import { cleanInlineStatus, isConciseInlineMode, pickConciseStatus } from "./flight-tail-inline.ts";
import { harnessKey, harnessName } from "./ui-kit.ts";
import { workContext } from "./work-context.ts";
import { workLink } from "./work-link.ts";

type Phase = "queued" | "waking" | "running" | "waiting" | "completed" | "failed" | "cancelled";
type Event = { ts?: number; kind?: string; source?: string; summary?: string };

type Work = {
  flightId: string | null;
  workId: string | null;
  phase: Phase;
  canCancel: boolean;
  title: string | null;
  targetDisplayName: string | null;
  target: string | null;
  host: string | null;
  harness: string | null;
  answer: string | null;
  error: string | null;
  waitingOn: string | null;
  startedAt: number | null;
  completedAt: number | null;
  workUrl: string | null;
  followUrl: string | null;
  members: number;
  events: Event[];
};

const TERMINAL: Phase[] = ["completed", "failed", "cancelled"];

let work: Work | null = null;
let failure: { text: string; down: boolean } | null = null;
let notice: string | null = null;
let cancelling = false;
let expanded = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let quiet = 0;
let errors = 0;
let followStarted = 0;

const card = new Card("Work", draw);
card.onSelect = (key) => {
  if (key === "toggle") {
    expanded = !expanded;
    card.selected = null;
    card.render();
  }
};

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function obj(value: unknown): Record<string, any> {
  return value && typeof value === "object" ? (value as Record<string, any>) : {};
}

function phaseOf(raw: unknown, state: unknown): Phase {
  const value = String(raw ?? state ?? "").toLowerCase();
  if (["queued", "waking", "running", "waiting", "completed", "failed", "cancelled"].includes(value)) return value as Phase;
  if (value === "done" || value === "succeeded") return "completed";
  if (value === "error" || value === "timed_out") return "failed";
  if (value === "canceled") return "cancelled";
  if (value === "active" || value === "working" || value === "streaming") return "running";
  return "queued";
}

/** Merges whichever of the receipt, lookup and snapshot shapes a result carries. */
function merge(sc: Record<string, any>, prev: Work | null): Work {
  const ids = obj(sc.ids);
  const flight = obj(sc.flight);
  const meta = obj(flight.metadata);
  const links = obj(sc.links);
  const phase = phaseOf(sc.phase ?? flight.phase, sc.state ?? flight.state);
  const terminal = TERMINAL.includes(phase) || sc.terminal === true;
  const topology = obj(sc.topology);
  const events = Array.isArray(sc.events) ? (sc.events as Event[]) : prev?.events ?? [];
  return {
    flightId: str(sc.flightId) ?? str(ids.flightId) ?? str(flight.id) ?? prev?.flightId ?? null,
    workId: str(sc.workId) ?? str(ids.workId) ?? str(meta.workId) ?? prev?.workId ?? null,
    phase: terminal && !TERMINAL.includes(phase) ? "completed" : phase,
    canCancel: typeof sc.canCancel === "boolean" ? sc.canCancel && !terminal : phase === "queued" || phase === "waking",
    ...workContext(sc, prev),
    target: str(sc.targetAgentId) ?? str(ids.targetAgentId) ?? str(flight.targetAgentId) ?? prev?.target ?? null,
    host: str(sc.hostName) ?? str(sc.host) ?? prev?.host ?? null,
    answer: str(sc.output) ?? str(sc.summary) ?? str(flight.output) ?? str(flight.summary) ?? prev?.answer ?? null,
    error: str(sc.error) ?? str(flight.error) ?? null,
    waitingOn: str(sc.waitingOn) ?? null,
    startedAt: num(sc.startedAt) ?? num(flight.startedAt) ?? prev?.startedAt ?? null,
    completedAt: num(sc.completedAt) ?? num(flight.completedAt) ?? prev?.completedAt ?? null,
    workUrl: str(sc.workUrl) ?? str(links.work) ?? prev?.workUrl ?? null,
    followUrl: str(sc.followUrl) ?? str(links.follow) ?? prev?.followUrl ?? null,
    members: typeof topology.memberCount === "number" ? topology.memberCount : prev?.members ?? 0,
    events,
  };
}

function steps(w: Work): string {
  const index = { queued: 0, waking: 1, running: 2, waiting: 2, completed: 4, failed: 3, cancelled: 3 }[w.phase];
  const labels = ["Sent", "Picked up", w.phase === "waiting" ? "Waiting" : "Working", w.phase === "failed" ? "Failed" : w.phase === "cancelled" ? "Cancelled" : "Done"];
  return `<div class="c-steps">${labels
    .map((label, i) => {
      const cls = i < index ? "done" : i === index ? (w.phase === "failed" && i === 3 ? "bad" : "now") : "";
      return `<div class="c-step ${cls}">${esc(label)}</div>`;
    })
    .join("")}</div>`;
}

function eventTone(e: Event): Tone {
  const kind = String(e.kind ?? "").toLowerCase();
  if (kind.includes("fail") || kind.includes("error")) return "bad";
  if (kind.includes("wait") || kind.includes("approval")) return "need";
  return "done";
}

function who(w: Work): string | null {
  const key = harnessKey(w.harness);
  const label = !w.target || /^session-/i.test(w.target) ? w.targetDisplayName ?? w.target : w.target;
  return [label, key ? harnessName(key) : w.harness, w.host].filter(Boolean).join(" · ") || null;
}

function toggleDetails(): void {
  expanded = !expanded;
  card.selected = null;
  card.render();
}

function shortId(id: string | null): string | null {
  if (!id) return null;
  const parts = id.split("-");
  return parts.length >= 2 ? parts[parts.length - 1] ?? id : id.slice(-6);
}

function draw(): string {
  if (failure) {
    if (failure.down) return card.noRuntime("Following an ask");
    return header("Work") + empty("Scout could not read this ask.", failure.text) + card.footer(null, [openWork()]);
  }
  if (!work) return header("Work", null, "sending…") + skeleton(1);
  const w = work;
  const terminal = TERMINAL.includes(w.phase);
  const by = who(w);
  const elapsed = w.startedAt ? age(w.startedAt) : "";
  const fresh = terminal ? (w.completedAt ? `${w.phase} ${age(w.completedAt)} ago` : w.phase) : elapsed ? `${w.phase} · ${elapsed}` : w.phase;
  const cancelAction = w.canCancel && !terminal && w.flightId && card.can("tools")
    ? { id: "cancel", label: cancelling ? "Cancelling…" : "Cancel", disabled: cancelling, run: cancel }
    : null;

  if (isConciseInlineMode(expanded, card.displayMode)) {
    const concise = pickConciseStatus(w);
    const meta = [
      concise.summary,
      w.members > 1 ? plural(w.members, "worker") : null,
      w.events.length > 0 ? plural(w.events.length, "step") : null,
    ].filter((part): part is string => Boolean(part));
    const row: Row = {
      key: "toggle",
      tone: concise.tone,
      title: w.title ?? by ?? "Ask",
      meta,
      detail: concise.detail,
      age: age(concise.latestTs ?? (terminal ? w.completedAt : w.startedAt)),
    };
    const footerNote = notice ?? (w.flightId ? `id ${shortId(w.flightId)}` : null);
    return header("Work", by ?? shortId(w.flightId), fresh)
      + rows([row])
      + card.footer(footerNote, [
        cancelAction ?? { id: "details", label: "Details", run: toggleDetails },
        openWork(),
      ]);
  }

  const recent = w.events.slice(-3).reverse().map((e): Row => ({
    tone: eventTone(e),
    title: cleanInlineStatus(str(e.summary), w.phase) ?? str(e.kind) ?? "Event",
    meta: [str(e.source)],
    age: age(e.ts),
  }));
  let body = `<div class="c-title">${esc(w.title ?? "Ask")}</div>`;
  if (by) body += `<div class="c-ctx" title="${esc(w.target ?? "")}">${esc(by)}${w.members > 1 ? ` · ${esc(plural(w.members, "worker"))}` : ""}</div>`;
  body += steps(w);
  if (w.phase === "waiting" && w.waitingOn) body += `<div class="c-ask">${esc(w.waitingOn)}</div>`;
  if (terminal && (w.error || w.answer)) body += `<div class="c-code">${esc((w.phase === "failed" ? w.error ?? w.answer : w.answer ?? w.error) ?? "")}</div>`;
  if (recent.length) body += group("Latest") + rows(recent);
  return header("Work", w.flightId, fresh)
    + body
    + card.footer(notice, [
      cancelAction ?? (card.displayMode !== "fullscreen" ? { id: "compact", label: "Compact", run: toggleDetails } : null),
      openWork(),
    ]);
}

function openWork() {
  const url = work ? workLink(work) : null;
  return url ? { id: "open", label: "Open work", primary: true, run: () => card.open(url) } : null;
}

async function cancel(): Promise<void> {
  if (!work?.flightId) return;
  cancelling = true;
  card.render();
  try {
    const result = await card.call({ name: "scout_flight_cancel", arguments: { flightId: work.flightId } });
    const sc = obj(result.structuredContent);
    notice = str(sc.detail) ?? (sc.ok ? "Cancel requested." : resultText(result, 160) || "Scout could not cancel this ask.");
  } catch {
    notice = "Scout could not cancel this ask.";
  }
  cancelling = false;
  card.render();
  schedule(0);
}

function delay(): number {
  if (errors) return [5_000, 10_000, 20_000][Math.min(errors - 1, 2)];
  if (quiet >= 2) return [4_000, 7_000, 12_000][Math.min(quiet - 2, 2)];
  return 2_500;
}

function schedule(ms = delay()): void {
  if (timer) clearTimeout(timer);
  timer = null;
  if (!work?.flightId || TERMINAL.includes(work.phase) || !card.can("tools")) return;
  if (Date.now() - followStarted > 60 * 60_000) return;
  timer = setTimeout(poll, ms);
}

async function poll(): Promise<void> {
  timer = null;
  if (!work?.flightId) return;
  if (document.hidden) {
    schedule(2_500);
    return;
  }
  try {
    const result = await card.call({ name: "scout_flight_tail", arguments: { flightId: work.flightId, limit: 15 } });
    if (result.isError) throw new Error("tail");
    const before = JSON.stringify([work.phase, work.events.length, work.answer]);
    work = merge(obj(result.structuredContent), work);
    const after = JSON.stringify([work.phase, work.events.length, work.answer]);
    quiet = before === after ? quiet + 1 : 0;
    errors = 0;
    card.render();
  } catch {
    errors += 1;
  }
  schedule();
}

function hydrate(result: CallToolResult): void {
  if (result.isError) {
    failure = { text: resultText(result, 240) || "Scout did not answer.", down: runtimeUnavailable(result) };
    card.render();
    return;
  }
  failure = null;
  work = merge(obj(result.structuredContent), work);
  followStarted = followStarted || Date.now();
  card.render();
  schedule(0);
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && work && !TERMINAL.includes(work.phase)) schedule(0);
});

card.start({ result: hydrate });
