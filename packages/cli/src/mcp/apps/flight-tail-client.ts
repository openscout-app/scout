/**
 * The Work card (`ui://scout/flight-tail.html`), shown by `ask`, `work_start`,
 * `flight_get` and `wait`.
 *
 * One line per task: what it is, how it stands and for how long. A row opens
 * under itself. The newest card of a chat lists the chat's active and recent
 * tasks and follows them live. An older card folds away once a newer one lists
 * its task: it asks the host for zero height, and where the host keeps the
 * frame open it leaves one line that can bring the task back.
 */
import type { CallToolResult } from "./host-bridge.ts";
import { Card, esc, resultText, runtimeUnavailable } from "./card.ts";
import { isEnded, type LedgerMark, type LedgerRow, type WorkLedger } from "./ledger-row.ts";
import { ledgerHtml, noteHtml, stubHtml } from "./ledger-view.ts";
import { openWorkLink, workLink } from "./work-link.ts";

const CARD_AT_META_KEY = "openscout/card-at";
/** Long enough for a host to animate a frame closed. */
const FOLD_CHECK_MS = 700;

let rows: LedgerRow[] = [];
let more = 0;
/** The task this card was opened for, and when. */
let flightId: string | null = null;
let at: number | undefined;
/** listed: rows. folded: a newer card has the task. stub: folded, in a host that keeps the frame open. */
let place: "listed" | "folded" | "stub" = "listed";
let pinned = false;
let open: string | null = null;
let failure: { text: string; down: boolean } | null = null;
let notice: string | null = null;
let link: string | null = null;
let cancelling = false;
let timer: ReturnType<typeof setTimeout> | null = null;
let quiet = 0;
let errors = 0;
let changedAt = Date.now();
let painted: string | null = null;

const card = new Card("Work", draw);
// The frame draws again after this returns.
card.onSelect = (key) => {
  card.selected = null;
  if (key) act(key);
  painted = draw();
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

const MARKS: Record<string, [LedgerMark, string]> = {
  running: ["working", "Working"], waiting: ["waiting", "Waiting"], completed: ["done", "Done"], failed: ["failed", "Failed"], cancelled: ["cancelled", "Cancelled"],
};

/** The card's own task as the tool's result tells it, until the server sends the rows. */
function ownRow(sc: Record<string, any>): LedgerRow {
  const ids = obj(sc.ids);
  const flight = obj(sc.flight);
  const meta = obj(flight.metadata);
  const links = obj(sc.links);
  const [mark, status] = MARKS[String(sc.phase ?? flight.phase ?? sc.state ?? flight.state)] ?? ["starting", "Sent"];
  const target = str(sc.targetAgentId) ?? str(ids.targetAgentId) ?? str(flight.targetAgentId);
  // A session id is no name, so its display name stands in. A prompt never does.
  const name = (target?.startsWith("session-") ? str(sc.targetDisplayName) ?? str(meta.targetDisplayName) : target)?.split(".")[0] ?? null;
  const title = str(sc.title) ?? str(flight.title) ?? str(meta.title);
  const id = str(sc.flightId) ?? str(ids.flightId) ?? str(flight.id) ?? str(obj(sc.topology).members?.[0]?.flightId);
  return {
    key: id ?? "task",
    flightId: id,
    title: title ?? name ?? "Scout task",
    name: title ? name : null,
    harness: str(sc.harness) ?? str(obj(meta.dispatchAck).harness) ?? str(meta.harness),
    host: null,
    mark,
    status,
    lead: null,
    onYou: false,
    since: num(sc.completedAt) ?? num(flight.completedAt) ?? num(sc.startedAt) ?? num(flight.startedAt),
    canCancel: false,
    wait: null,
    said: isEnded(mark) ? str(sc.output) ?? str(flight.output) ?? str(sc.error) ?? str(flight.error) : null,
    parts: [],
    questions: [],
    latest: [],
    workUrl: str(sc.workUrl) ?? str(links.work),
    followUrl: str(sc.followUrl) ?? str(links.follow),
  };
}

function draw(): string {
  // Rings drawn at different times still turn together.
  document.documentElement.style.setProperty("--l-phase", `${-(Math.round(performance.now()) % 2400)}ms`);
  if (failure) {
    if (failure.down) return card.noRuntime("Following an ask");
    return noteHtml(`Scout could not read this task. ${failure.text}`);
  }
  if (place !== "listed") return place === "stub" ? stubHtml() : "";
  if (!rows.length) return noteHtml("Sending…");
  const build = card.build;
  return ledgerHtml({
    rows, more, open, notice, cancelling, canCall: card.can("tools"), web: Boolean(card.web),
    build: build?.stale ? `Scout ${build.version}, ${build.diskVersion} is installed` : build?.channel === "dev" ? `dev ${build.version}` : null,
  }) + (link ? `<div class="c-link-fallback">Open this link in a browser: <span class="c-sel">${esc(link)}</span></div>` : "");
}

/** Draws only what changed, so a refresh does not take the focus, the selection or the running rings. */
function paint(): void {
  const html = draw();
  if (html === painted) return;
  painted = html;
  const focused = (document.activeElement as HTMLElement | null)?.dataset?.key;
  card.render();
  if (focused) document.querySelector<HTMLElement>(`[data-key="${CSS.escape(focused)}"]`)?.focus();
}

/** A frame at zero height may never draw, and the size watcher waits for a drawn frame. */
function sendHeight(): void {
  const root = document.documentElement;
  root.style.height = "max-content";
  const height = Math.ceil(root.getBoundingClientRect().height);
  root.style.height = "";
  void card.app.sendSizeChanged({ width: Math.ceil(window.innerWidth), height });
}

function move(to: typeof place): void {
  if (place === to) return;
  place = to;
  paint();
  sendHeight();
}

function fold(): void {
  if (place !== "listed") return;
  move("folded");
  setTimeout(() => {
    if (place === "folded" && window.innerHeight > 1) move("stub");
  }, FOLD_CHECK_MS);
}

function act(key: string): void {
  const [verb, id] = [key.split(":", 1)[0], key.slice(key.indexOf(":") + 1)];
  if (verb === "row") {
    open = open === id ? null : id;
    notice = link = null;
    requestAnimationFrame(() => document.querySelector(".l-detail")?.animate({ opacity: [0, 1] }, 150));
  } else if (verb === "cancel") {
    void cancel(id);
  } else if (verb === "show") {
    pinned = true;
    move("listed");
    schedule(0);
  } else {
    const row = rows.find((entry) => entry.key === id);
    const url = verb === "open" ? row && workLink(row) : card.page(verb === "answer" ? "/inbox" : "/work");
    if (url) void openLink(new URL(url));
  }
}

async function openLink(url: URL): Promise<void> {
  link = (await openWorkLink(card.app, url)) === "opened" ? null : url.href;
  paint();
}

async function cancel(id: string): Promise<void> {
  if (cancelling) return;
  cancelling = true;
  paint();
  try {
    const result = await card.call({ name: "scout_flight_cancel", arguments: { flightId: id } });
    const sc = obj(result.structuredContent);
    notice = sc.ok ? "Cancel requested." : str(sc.detail) ?? (resultText(result, 160) || "Scout could not cancel this task.");
  } catch {
    notice = "Scout could not cancel this task.";
  }
  cancelling = false;
  paint();
  schedule(0);
}

const isLive = () => place === "listed" && rows.some((row) => !isEnded(row.mark));

/** A live card reads its tasks. A finished or folded one only asks whether it is still the newest. */
function delay(): number {
  if (errors) return [5_000, 10_000, 20_000, 60_000][Math.min(errors - 1, 3)]!;
  if (place !== "listed") return 5 * 60_000;
  if (!isLive()) return Date.now() - changedAt < 10 * 60_000 ? 15_000 : 60_000;
  // After an hour without a change, once a minute still shows the finish.
  return quiet < 2 ? 2_500 : quiet > 300 ? 60_000 : [4_000, 7_000, 12_000][Math.min(quiet - 2, 2)]!;
}

function schedule(ms = delay()): void {
  if (timer) clearTimeout(timer);
  timer = flightId && card.can("tools") ? setTimeout(() => void poll(), ms) : null;
}

let started = false;

async function poll(): Promise<void> {
  timer = null;
  if (document.hidden) return;
  const idle = started && !isLive();
  try {
    const result = await card.call({
      name: "scout_flight_tail",
      arguments: { flightId, card: { ...(at ? { at } : {}), ...(idle ? { idle } : {}), ...(pinned ? { pinned } : {}) } },
    });
    if (result.isError) throw new Error("tail");
    const ledger = obj(result.structuredContent).ledger as WorkLedger | undefined;
    errors = 0;
    if (ledger?.superseded) {
      fold();
    } else if (ledger?.rows?.length) {
      show(ledger.rows, ledger.more);
    } else if (idle && place !== "listed") {
      // The newer card is gone. Read the tasks before showing them.
      started = false;
      return schedule(0);
    } else {
      paint();
    }
    started = true;
  } catch {
    errors += 1;
  }
  schedule();
}

function show(next: LedgerRow[], hidden: number): void {
  const same = JSON.stringify(next) === JSON.stringify(rows);
  quiet = same ? quiet + 1 : 0;
  if (!same) changedAt = Date.now();
  // The first rows know a task only by its flight.
  if (open && !next.some((row) => row.key === open)) open = next.find((row) => row.flightId === open)?.key ?? null;
  rows = next;
  more = hidden;
  if (place === "listed") paint();
  else move("listed");
}

function hydrate(result: CallToolResult): void {
  at = num(obj(result._meta)[CARD_AT_META_KEY]) ?? at;
  if (result.isError) {
    failure = { text: resultText(result, 240) || "Scout did not answer.", down: runtimeUnavailable(result) };
    paint();
    return;
  }
  failure = null;
  const own = ownRow(obj(result.structuredContent));
  flightId = own.flightId ?? flightId;
  if (!rows.length) rows = [own];
  paint();
  schedule(0);
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  changedAt = Date.now();
  // Let the newest card report first, or this one would open for a moment.
  schedule(place === "listed" ? 0 : 3_000);
});

card.start({ result: hydrate });
