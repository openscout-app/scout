import { reviewPermission } from "./permission-review.ts";
import type { CallToolResult } from "./host-bridge.ts";
import { Card, esc, noRuntime, resultText, runtimeUnavailable } from "./card.ts";
import { isEnded, type LedgerMark, type LedgerRow, type WorkLedger } from "./ledger-row.ts";
import { ledgerHtml, noteHtml, stubHtml } from "./ledger-view.ts";
import { liveOf, planOf, standingOf, type Live, type Plan } from "./plan.ts";
import { planHtml, type PlanView } from "./plan-view.ts";
import { openCardLink, workLink } from "./work-link.ts";
import { permissionInboxPath } from "./local-card-path.ts";

let rows: LedgerRow[] = [], more = 0, summary: string | null = null, flightId: string | null = null, at: number | undefined;
let place: "listed" | "folded" | "stub" = "listed", pinned = false, expanded = false, forceRefresh = false, cancelling = false, started = false;
let open: string | null = null, notice: string | null = null, painted: string | null = null, failure: { text: string; down: boolean } | null = null;
let timer: ReturnType<typeof setTimeout> | null = null, quiet = 0, errors = 0, changedAt = Date.now();
/** A plan that has not started: the card draws its table, and follows it when it is on the board. */
let plan: Plan | null = null, live: Live = { phases: [], notes: [], known: false };
let planning = false, asked: PlanView["asked"] = null;

const card = new Card("Work", draw);
card.onSelect = (key) => { card.selected = null; if (key) act(key); painted = draw(); };

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, any> => (v && typeof v === "object" ? (v as Record<string, any>) : {});
const pick = (...vals: unknown[]) => vals.map(str).find(Boolean) ?? null;
const MARKS: Record<string, LedgerMark> = { running: "working", waiting: "waiting", completed: "done", failed: "failed", ambiguous: "failed", cancelled: "cancelled" };

function ownRow(sc: Record<string, any>, rawMeta?: unknown, fallbackAt?: number): LedgerRow {
  const m = obj(rawMeta);
  if (str(m.key) && str(m.title)) return { ...(m as LedgerRow), since: num(m.since) ?? fallbackAt ?? null };
  const fl = obj(sc.flight), meta = obj(fl.metadata), ids = obj(sc.ids);
  const id = pick(sc.flightId, ids.flightId, fl.id, obj(sc.topology).members?.[0]?.flightId);
  const msg = !id && sc.ok !== false ? pick(ids.messageId) : null;
  const mark: LedgerMark = sc.ok === false ? "failed" : msg ? "done" : (MARKS[String(sc.phase ?? fl.phase ?? sc.state ?? fl.state)] ?? "starting");
  const target = pick(sc.targetAgentId, ids.targetAgentId, fl.targetAgentId), err = pick(obj(sc.error).message, sc.error, fl.error);
  const name = (target && !/^session-|^flat-|[0-9a-f]{8}-/i.test(target) ? target : pick(sc.targetDisplayName, meta.targetDisplayName))?.split(".")[0] ?? null;
  const title = pick(sc.title, fl.title, meta.title);
  return {
    key: id ?? (msg ? `note:${msg}` : "task"), flightId: id, title: title ?? name ?? "Scout task", name: title ? name : null,
    harness: pick(sc.harness, obj(meta.dispatchAck).harness, meta.harness, /^flat-([a-z0-9-]+?)-/i.exec(target ?? "")?.[1]),
    host: null, mark, status: mark === "failed" ? (err ?? "Failed") : msg ? "FYI sent" : mark === "starting" ? (sc.state === "planned" ? "Planned" : "Sent") : mark[0]!.toUpperCase() + mark.slice(1),
    lead: null, onYou: false, since: num(sc.completedAt ?? fl.completedAt ?? sc.startedAt ?? fl.startedAt) ?? fallbackAt ?? null,
    canCancel: false, wait: null, said: isEnded(mark) ? pick(sc.output, fl.output, sc.reply, err) : null,
    parts: [], questions: [], latest: [], workUrl: pick(sc.workUrl, obj(sc.links).work), followUrl: pick(sc.followUrl, obj(sc.links).follow),
  };
}

function draw(): string {
  document.documentElement.style.setProperty("--l-phase", `${-(Math.round(performance.now()) % 2400)}ms`);
  if (failure) return failure.down ? noRuntime(card, planning ? "Planning work" : "Following an ask") : noteHtml(`Could not ${planning ? "make this plan" : "read this task"}. ${failure.text}`);
  if (place !== "listed") return place === "stub" ? stubHtml() : "";
  if (!rows.length && !plan) return noteHtml(planning ? "Planning…" : "Sending…");
  const b = card.build, web = Boolean(card.web);
  const build = b?.stale ? `${b.version} → ${b.diskVersion}` : b?.channel === "dev" ? `dev ${b.version}` : null;
  return plan
    ? planHtml({ plan, live, open: Number(open), all: expanded, asked, canStart: card.can("message"), web, build })
    : ledgerHtml({ rows, more, summary, expanded, open, notice, cancelling, canCall: card.can("tools"), web, build });
}

function paint(): void {
  const html = draw();
  if (html === painted) return;
  painted = html;
  const focused = (document.activeElement as HTMLElement | null)?.dataset?.key;
  card.render();
  if (focused) document.querySelector<HTMLElement>(`[data-key="${CSS.escape(focused)}"]`)?.focus();
}

function move(to: typeof place): void {
  if (place === to) return;
  place = to;
  paint();
  const el = document.documentElement;
  el.style.height = "max-content";
  const height = Math.ceil(el.getBoundingClientRect().height);
  el.style.height = "";
  void card.app.sendSizeChanged({ width: Math.ceil(window.innerWidth), height });
}

function act(key: string): void {
  const [verb, id] = [key.split(":", 1)[0], key.slice(key.indexOf(":") + 1)];
  if (verb === "row") {
    open = open === id ? null : id;
    notice = card.linkFallback = null;
    requestAnimationFrame(() => document.querySelector(".l-detail,.p-detail")?.animate({ opacity: [0, 1] }, 150));
  } else if (verb === "review") {
    const selected = open;
    if (notice === "Opening…") return;
    notice = "Opening…";
    void reviewPermission(card, { flightId: id }).then(text => {
      if (open === selected) { notice = text; paint(); }
    });
  } else if (verb === "cancel") void cancel(id);
  else if (verb === "more" || verb === "less") { expanded = verb === "more"; forceRefresh = true; schedule(0); }
  else if (verb === "show") { pinned = true; move("listed"); schedule(0); }
  else if (verb === "start") void start(plan!);
  else {
    const url = key.startsWith("answer:") ? card.page(permissionInboxPath(id))
      : verb !== "open" ? card.page(verb === "answer" ? "/inbox" : "/work")
      : plan ? card.page(`/work/${encodeURIComponent(id)}`) : workLink(rows.find((e) => e.key === id) ?? {});
    if (url) { card.linkFallback = null; void openCardLink(card, url); }
  }
}

/** The card never starts work itself. It asks in the chat, where the agent that made the plan answers. */
async function start(on: Plan): Promise<void> {
  const sent = await card.say(on.source === "dry-run"
    ? `Start "${on.title}": run work_start again with the same arguments, without dryRun.`
    : `Start the plan "${on.title}" (${on.id}): get the stages that are ready under way.`);
  asked = sent ? "sent" : "refused";
  paint();
}

async function cancel(id: string): Promise<void> {
  if (cancelling) return;
  cancelling = true;
  paint();
  try {
    const res = await card.call({ name: "scout_flight_cancel", arguments: { flightId: id } });
    const sc = obj(res.structuredContent);
    notice = sc.ok ? "Cancel requested." : str(sc.detail) ?? (resultText(res, 160) || "Could not cancel.");
  } catch { notice = "Could not cancel."; }
  cancelling = false;
  paint();
  schedule(0);
}

/** Only a plan on the board has something to follow. Once every stage is done, a look when the card is seen again is enough. */
const follows = () => (plan ? plan.source === "board" && standingOf(live) !== "done" : Boolean(flightId));
const isLive = () => place === "listed" && rows.some((r) => !isEnded(r.mark));
const delay = () => errors ? [5_000, 10_000, 20_000, 60_000][Math.min(errors - 1, 3)]!
  : plan ? (quiet < 15 ? 4_000 : quiet < 60 ? 12_000 : 60_000)
  : place !== "listed" ? 300_000
  : !isLive() ? (Date.now() - changedAt < 600_000 ? 15_000 : 60_000)
  : quiet < 2 ? 2_500 : quiet > 300 ? 60_000 : [4_000, 7_000, 12_000][Math.min(quiet - 2, 2)]!;
const schedule = (ms = delay()) => {
  if (timer) clearTimeout(timer);
  timer = follows() && card.can("tools") ? setTimeout(() => void (plan ? pollPlan(plan) : poll()), ms) : null;
};

/** The table keeps its rows and words. A refresh only says where each stage stands. */
async function pollPlan(on: Plan): Promise<void> {
  timer = null;
  if (document.hidden) return;
  try {
    const res = await card.call({ name: "scout_flight_tail", arguments: { workId: on.id } });
    const tasks = obj(obj(res.structuredContent).plan).tasks;
    if (res.isError || !Array.isArray(tasks)) throw new Error("plan");
    const next = liveOf(on, tasks, live);
    quiet = JSON.stringify(next) === JSON.stringify(live) ? quiet + 1 : 0;
    live = next;
    errors = 0;
  } catch {
    errors += 1;
    live = { ...live, known: false };
  }
  paint();
  schedule();
}

async function poll(): Promise<void> {
  timer = null;
  if (document.hidden) return;
  const idle = started && !isLive() && !forceRefresh;
  forceRefresh = false;
  try {
    const res = await card.call({
      name: "scout_flight_tail",
      arguments: { flightId, card: { ...(at && { at }), ...(idle && { idle }), ...(pinned && { pinned }), ...(expanded && { expanded }) } },
    });
    if (res.isError) throw new Error("tail");
    const ledger = obj(res.structuredContent).ledger as WorkLedger | undefined;
    errors = 0;
    if (ledger?.superseded) {
      if (place === "listed") { move("folded"); setTimeout(() => { if (place === "folded" && window.innerHeight > 1) move("stub"); }, 700); }
    } else if (ledger?.rows?.length) {
      const same = JSON.stringify(ledger.rows) === JSON.stringify(rows) && ledger.more === more && (ledger.summary ?? null) === summary;
      quiet = same ? quiet + 1 : 0;
      if (!same) changedAt = Date.now();
      if (open && !ledger.rows.some((r) => r.key === open)) open = ledger.rows.find((r) => r.flightId === open)?.key ?? null;
      rows = ledger.rows;
      more = ledger.more;
      summary = ledger.summary ?? null;
      if (place === "listed") paint();
      else move("listed");
    } else if (idle && place !== "listed") { started = false; return schedule(0); }
    else paint();
    started = true;
  } catch { errors += 1; }
  schedule();
}

function hydrate(result: CallToolResult): void {
  const meta = obj(result._meta);
  at = num(meta["openscout/card-at"]) ?? at;
  if (result.isError) {
    failure = { text: resultText(result, 240) || "Scout did not answer.", down: runtimeUnavailable(result) };
    return paint();
  }
  failure = null;
  const sc = obj(result.structuredContent);
  plan = planOf(sc);
  if (plan) {
    live = { ...liveOf(plan, sc.tasks), known: plan.source !== "board" || card.can("tools") };
    paint();
    return schedule(0);
  }
  const own = ownRow(sc, meta["openscout/card-row"], at);
  flightId = own.flightId ?? (own.key.startsWith("note:") ? own.key : null) ?? flightId;
  if (!rows.length) rows = [own];
  paint();
  schedule(0);
}

document.addEventListener("visibilitychange", () => {
  if (document.hidden) return;
  changedAt = Date.now();
  quiet = 0;
  if (plan?.source === "board" && card.can("tools")) return void pollPlan(plan);
  schedule(place === "listed" ? 0 : 3_000);
});

card.start({
  input: ({ arguments: args }) => {
    planning = args?.dryRun === true || Array.isArray(args?.tasks);
    if (planning) paint();
  },
  result: hydrate,
});
