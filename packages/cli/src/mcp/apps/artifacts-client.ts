/**
 * The Scout Control Plane (`ui://scout/artifacts.html`), shown by
 * `artifact_view` and by Antigravity's Scout side pane and global view.
 *
 * Five views over Scout's app-only tools. Moving between them, filtering,
 * peeking and refreshing never sends a chat message, so none of it costs a
 * model turn. Claim and Discuss are the exceptions: they are for the chat, and
 * they are hidden where the host has none.
 *
 * `control-plane-store.ts` owns the data; this file only draws it. Every
 * control carries `data-go="verb:argument"` and one listener runs the verb.
 */
import type { CallToolResult } from "./host-bridge.ts";
import { briefActionRows } from "./brief-actions.ts";
import { Card, INSTALL_COMMANDS, ROW_CAP, age, clock, empty, esc, group, more, plural, skeleton, type Tone } from "./card.ts";
import {
  CONTROL_PLANE_TABS,
  ControlPlaneStore,
  isOpenDecision,
  radarSessions,
  sessionRef,
  type BoardCardItem,
  type BoardFilter,
  type BoardSnapshotPayload,
  type ControlPlaneFlight,
  type ControlPlaneTab,
  type DecisionItem,
  type DecisionsSnapshotPayload,
  type OverviewPayload,
  type RadarMode,
  type RadarSessionItem,
  type RadarSnapshotPayload,
  type RoomsSnapshotPayload,
  type RoomsView,
} from "./control-plane-store.ts";
import { agentLabel, firstText, plainText, surfaceOf, unmarked, type Surface } from "./control-plane-view.ts";
import { ARROW, coin, type CoinMark } from "./coin.ts";
import { harnessKey, harnessName, scoutMark } from "./ui-kit.ts";
import { messagesPath } from "./channel-read.ts";
import {
  createPermissionCardController,
  decisionListSummary,
  permissionInboxPath,
  renderStandardDecisionCard,
  type DecisionCardRecord,
} from "./permission-card.ts";
import { reviewPermission } from "./permission-review.ts";
import { createLiveSync } from "./live-sync.ts";
import { openCardLink, workLink } from "./work-link.ts";

/** Most rows a pane lists before it says how many more there are. */
const PANE_CAP = 15;

type Part = string | null | undefined | false;
type Item = {
  go?: string;
  /** Set on a row that opens something under or beside itself. */
  open?: boolean;
  tone?: Tone;
  /** When set, draws a real 16px `<HarnessCoin>` instead of `.c-dot`. */
  coinHarness?: string | null;
  coinMark?: CoinMark;
  title: string;
  meta?: Part[];
  /** The first part of `meta` is what to read first. */
  lead?: boolean;
  /** What the row waits for. */
  detail?: string | null;
  age?: string;
  unread?: number;
  kind?: "msg" | "ask" | "quiet" | "step";
  /** Names the open row beside the list, when its title would repeat the body. */
  heading?: string;
  /** When true, the body renders its own framed card without an extra aside border/heading. */
  bare?: boolean;
  /** HTML shown while the row is open. */
  body?: () => string;
};

let surface: Surface = "inline";
let cardHeight = 0;
/** The message shown in full, by its place in the list. */
let openMessage: string | null = null;
/** What the last chat action did, until the next move. */
let said: string | null = null;
let drawn: ControlPlaneTab = "overview";
const scrolled = new Map<ControlPlaneTab, number>();

/** The tallest chat card so far: a host that sizes the frame to the content never gives more than that. */
function measure(panel: Card): Surface {
  if (surface === "inline") cardHeight = Math.max(cardHeight, document.documentElement.getBoundingClientRect().height);
  return surfaceOf({
    displayMode: panel.displayMode,
    maxHeight: panel.app.getHostContext()?.containerDimensions?.maxHeight,
    width: innerWidth,
    height: innerHeight,
    cardHeight,
  });
}

/** Keeps the reader's place: a redraw replaces the page, not the scroll position or the focus. */
class Panel extends Card {
  override render(): void {
    const root = document.documentElement;
    const body = () => document.querySelector<HTMLElement>(".cp-body");
    const focused = (document.activeElement as HTMLElement | null)?.dataset?.go;
    surface = measure(this);
    root.dataset.view = surface;
    root.toggleAttribute("data-pane", surface !== "inline");
    scrolled.set(drawn, body()?.scrollTop ?? 0);
    super.render();
    permCtrl?.syncEmbeds(document);
    drawn = store.state.activeTab;
    body()?.scrollTo(0, scrolled.get(drawn) ?? 0);
    if (focused) document.querySelector<HTMLElement>(`[data-go="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
  }
}

const card = new Panel("Overview", draw);
const store = new ControlPlaneStore({
  canTools: () => card.can("tools"),
  callTool: (params) => card.call(params),
  onChange: () => card.render(),
});
const permCtrl = createPermissionCardController(card, {
  render: () => card.render(),
  onDecided: () => void store.load("decisions"),
  onOpen: (url) => openCardLink(card, url),
});

const cap = () => (surface === "inline" ? ROW_CAP : PANE_CAP);

function item(row: Item): string {
  const meta = (row.meta ?? []).filter(Boolean).map((part, i) => (row.lead && !i ? `<b>${esc(part)}</b>` : esc(part)));
  const useCoin = row.coinMark !== undefined;
  const tall = Boolean(row.detail || (row.open && surface !== "wide") || row.kind === "msg" || row.kind === "ask");
  const leadMark = useCoin
    ? coin({ harness: row.coinHarness ?? null, name: row.title, mark: row.coinMark! })
    : `<span class="c-dot ${row.tone ?? ""}"></span>`;
  const inner = `${leadMark}<span class="cp-main"><span class="cp-t">${esc(row.title)}</span>`
    + (meta.length ? `<span class="cp-m">${meta.join(" · ")}</span>` : "")
    + (row.detail ? `<span class="cp-d">${esc(row.detail)}</span>` : "")
    + `</span>${row.unread ? `<span class="cp-new" aria-label="${row.unread} unread">${row.unread}</span>` : `<span class="cp-age">${esc(row.age)}</span>`}`;
  const kind = `cp-row${tall ? " cp-2" : ""}${useCoin ? ` cp-coined m-${row.coinMark}` : ""}${row.kind ? ` cp-${row.kind}` : ""}`;
  if (!row.go) return `<div class="${kind}">${inner}</div>`;
  const expands = row.open === undefined ? "" : ` aria-expanded="${row.open}"`;
  return `<button type="button" class="${kind}" data-go="${esc(row.go)}"${expands}>${inner}</button>`
    + (row.open && row.body && surface !== "wide" ? `<div class="${row.bare ? "cp-under-bare" : "cp-under"}">${row.body()}</div>` : "");
}

/** Titled groups that share one row cap, then how many rows it left out. */
function groups(list: Array<[string, Item[]]>, room = cap(), beyond = 0): string {
  let html = "";
  for (const [label, items] of list) {
    const shown = items.slice(0, room);
    room -= shown.length;
    beyond += items.length - shown.length;
    if (shown.length) html += `<section>${label ? group(label, items.length) : ""}${shown.map(item).join("")}</section>`;
  }
  return html + more(beyond > 0 ? `+ ${beyond.toLocaleString()} more` : "");
}

/** The list, with the open row's detail beside it where there is room. */
function split(list: string, open: Item | undefined): string {
  if (surface !== "wide" || !open?.body) return list;
  if (open.bare) return `<div class="cp-split"><div>${list}</div><aside class="cp-aside-bare">${open.body()}</aside></div>`;
  return `<div class="cp-split"><div>${list}</div><aside><h2>${esc(open.heading ?? open.title)}</h2>${open.body()}</aside></div>`;
}

function segments(verb: string, on: string, options: Array<[string, string, number?]>): string {
  return `<div class="c-tabs" role="group">${options.map(([key, label, count]) =>
    `<button type="button" class="c-tab" data-go="${verb}:${key}" aria-pressed="${key === on}">${label}${count === undefined ? "" : `<b>${count}</b>`}</button>`).join("")}</div>`;
}

function button(go: string, label: string, primary = false): string {
  return `<button type="button" class="c-btn${primary ? " pri" : ""}" data-go="${esc(go)}">${label}</button>`;
}

function buttons(...list: Array<string | false | null>): string {
  const shown = list.filter(Boolean).join("");
  return shown && `<div class="cp-acts">${shown}</div>`;
}

function facts(list: Array<[string, string | null]>): string {
  const shown = list.filter(([, value]) => value);
  return shown.length ? `<dl class="c-kv">${shown.map(([key, value]) => `<dt>${key}</dt><dd>${esc(value)}</dd>`).join("")}</dl>` : "";
}

function linkTo(link: { workUrl?: string | null; followUrl?: string | null }): string | undefined {
  const url = workLink(link);
  return url ? `open:${url.href}` : undefined;
}

function harness(raw: string | null | undefined): string | null {
  const key = harnessKey(raw);
  return key ? harnessName(key) : plainText(raw);
}

// ── Overview ──────────────────────────────────────────────────────────

function tile(go: string, count: number | null | undefined, label: string, urgent = false, aside = ""): string {
  const tone = !count ? " cp-zero" : urgent ? " cp-warn" : "";
  return `<button type="button" class="cp-tile" data-go="${go}"><b class="${tone}">${count?.toLocaleString() ?? "–"}</b><span>${label}</span>${aside ? `<i>· ${aside}</i>` : ""}</button>`;
}

function ask(f: ControlPlaneFlight): Item {
  const agent = agentLabel(f.targetAgentId);
  const active = !f.terminal;
  const open = store.state.overview.selectedFlightId === f.id;
  const url = linkTo(f);
  const coinMark: CoinMark = f.phase === "waiting" ? "waiting" : f.phase === "failed" ? "failed" : active ? "working" : "done";
  const tail = store.state.overview.tail;
  const events = open && tail.flightId === f.id && Array.isArray(tail.data?.events) ? tail.data.events : [];
  return {
    go: `flight:${f.id}`,
    open,
    tone: f.phase === "waiting" ? "need" : f.phase === "failed" ? "bad" : active ? "work" : "done",
    coinHarness: f.harness ?? null,
    coinMark,
    title: firstText(f.title, f.prompt) ?? "Ask",
    meta: [agent, f.phase !== "completed" ? f.phase : harness(f.harness), f.host && !agent?.endsWith(f.host) && f.host],
    age: age(f.completedAt ?? f.startedAt),
    body: () => {
      const summary = plainText(f.summary ?? f.prompt);
      const stepItems = events.slice(-5).map((ev): Item => ({
        kind: "step",
        tone: "off",
        title: plainText(ev.label ?? ev.detail ?? ev.text ?? ev.kind) ?? "Event",
        age: age(ev.timestamp),
      }));
      return (summary ? `<p>${esc(summary)}</p>` : "")
        + facts([
          ["Agent", agent],
          ["State", plainText(f.phase) ?? (active ? "running" : "done")],
          ["Harness", harness(f.harness)],
          ["Host", plainText(f.host)],
        ])
        + (open && tail.loading && !events.length ? skeleton(2) : stepItems.length ? groups([["Recent activity", stepItems]], 5) : "")
        + buttons(
          f.phase === "waiting" && card.can("tools") && button(`reviewFlight:${f.id}`, "Review permission", true),
          Boolean(f.canCancel) && active && card.can("tools") && button(`cancel:${f.id}`, "Cancel"),
          url ? button(url, "Open work") : null,
        );
    },
  };
}

function overview(d: OverviewPayload): string {
  const a = d.attention;
  const b = d.boardSummary;
  const when = (f: ControlPlaneFlight) => (f.terminal ? 0 : 1e15) + (f.completedAt ?? f.startedAt ?? 0);
  const asks = [...(d.flights ?? [])].sort((x, y) => when(y) - when(x)).map(ask);
  const shows = [...(d.shows ?? [])].sort((x, y) => (y.createdAt ?? 0) - (x.createdAt ?? 0)).map((s): Item => ({
    go: linkTo({ workUrl: s.url }),
    tone: "off",
    title: firstText(s.title, s.caption) ?? "Preview",
    meta: [agentLabel(s.author)],
    age: age(s.createdAt),
  }));
  const inline = surface === "inline";
  const selectedAsk = asks.find((i) => i.open);
  const listHtml = `<div class="cp-tiles">${tile("tab:radar", a?.needsYou, "Needs you", true)}${tile("tab:radar", a?.working, "Working")}${
    tile("tab:decisions", a?.decisions, "Decisions", true)}${
    tile(`board:${b && !b.ready && b.blocked ? "blocked" : "ready"}`, b?.ready, "Ready", false, b?.blocked ? `${b.blocked.toLocaleString()} blocked` : "")}</div>`
    + (asks.length + shows.length
      ? `<div class="cp-cols"><div>${groups([["Asks", asks]], inline ? 3 : 10)}</div><div>${groups([["Previews", shows]], inline ? 2 : 10)}</div></div>`
      : empty("Nothing new.", "No recent asks or previews."));
  return split(listHtml, selectedAsk);
}

// ── Board ─────────────────────────────────────────────────────────────

function boardItem(c: BoardCardItem, d: BoardSnapshotPayload): Item {
  const { filter, selectedWorkId } = store.state.board;
  const holder = c.claim?.claimantName ?? c.claim?.claimantId;
  const left = Math.ceil(((c.claim?.leaseExpiresAt ?? 0) - Date.now()) / 60_000);
  const needs = c.swarm?.unmetNeeds?.length ?? 0;
  const url = linkTo({ workUrl: c.url });
  const reason = filter === "blocked" ? plainText(c.waitingOn) : null;
  return {
    go: `work:${c.workId}`,
    open: c.workId === selectedWorkId,
    tone: filter === "blocked" ? "need" : filter === "claimed" ? "work" : "off",
    title: plainText(c.title) ?? c.workId,
    lead: Boolean(reason),
    meta: [
      reason,
      c.column !== filter && !reason && (d.columns?.find((column) => column.id === c.column)?.name ?? c.column),
      holder ? `claimed by ${agentLabel(holder) ?? "an agent"}` : c.ownerName ?? agentLabel(c.ownerId),
      left > 0 && `${left}m left`,
      c.reviewPending && "review pending",
    ],
    body: () => (plainText(c.summary) ? `<p>${esc(plainText(c.summary))}</p>` : "")
      + facts([
        ["Waiting on", reason],
        ["Task", c.workId],
        ["Needs", needs ? `${plural(needs, "earlier task")} to finish` : null],
        ["Run", c.activeFlight ? [harness(c.activeFlight.harness), c.activeFlight.state].filter(Boolean).join(" · ") : null],
      ])
      + buttons(
        filter === "ready" && card.can("message") && button(`claim:${c.workId}`, "Claim for 15 min", true),
        url ? button(url, "Open task") : null,
      ),
  };
}

function board(d: BoardSnapshotPayload): string {
  const { filter, boardId } = store.state.board;
  const n = d.filterCounts;
  const boards = d.boards ?? [];
  const bar = `<div class="cp-bar">${segments("filter", filter, [["ready", "Ready", n?.ready], ["blocked", "Blocked", n?.blocked], ["claimed", "Claimed", n?.claimed]])}${
    boards.length > 1
      ? `<select aria-label="Board" data-go="board">${boards.map((b) => `<option value="${esc(b.id)}"${b.id === boardId ? " selected" : ""}>${esc(b.name ?? b.id)}</option>`).join("")}</select>`
      : ""}</div>`;
  if (!d.cards) return bar + waiting();
  const items = d.cards.map((c) => boardItem(c, d));
  return bar + (items.length
    ? split(groups([["", items]], cap(), Math.max(0, (n?.[filter] ?? 0) - items.length)), items.find((i) => i.open))
    : empty(`Nothing is ${filter}.`, filter === "ready" ? "No open task is waiting for someone to pick it up." : null));
}

// ── Radar ─────────────────────────────────────────────────────────────

function repoAt(repo?: string | null, branch?: string | null, cwd?: string | null): string | null {
  const name = plainText(repo) ?? cwd?.replace(/\/+$/, "").split("/").pop();
  return [name, plainText(branch)].filter(Boolean).join(" @ ") || null;
}

const needsYou = (s: RadarSessionItem) => s.activity?.state === "waiting_for_approval" || Boolean(s.approval);

function sessionItem(s: RadarSessionItem, d: RadarSnapshotPayload): Item {
  const ref = sessionRef(s, d.nodeId);
  const open = Boolean(ref) && ref === store.state.radar.selectedRef;
  const on = s.host && !s.local ? s.host : "";
  const state = s.activity?.state;
  const by = harness(s.identity?.harness);
  const waits = needsYou(s) ? plainText(s.approval) ?? plainText(s.blockers?.[0]) : null;
  const waiting = needsYou(s);
  const coinMark: CoinMark = waiting ? "waiting" : state === "working" ? "working" : state === "errored" ? "failed" : "idle";
  return {
    go: ref ? `peek:${ref}|${on}` : undefined,
    open,
    tone: waiting ? "need" : state === "working" ? "work" : state === "errored" ? "bad" : "idle",
    coinHarness: s.identity?.harness ?? null,
    coinMark,
    title: firstText(s.title, s.headline, s.goal) ?? `${by ?? "Agent"} session`,
    meta: [by, repoAt(s.repoName, s.branch, s.cwd), on],
    // An open brief says what the session waits for, so the row above it need not.
    detail: !open || surface === "wide" ? waits : null,
    age: age(s.activity?.lastActivityAt),
    body: () => brief(on, waits),
  };
}

function brief(on: string, waits: string | null): string {
  const { data, error } = store.state.radar.peek;
  if (error) return `<p>${esc(error.text)}</p>${buttons(button("again:", "Try again"))}`;
  if (!data) return waiting(2);
  const b = data.brief ?? data;
  const w = b.workspace;
  const files = w?.dirtyFiles ?? [];
  const steps = briefActionRows(b.recentActions ?? []).slice(-4).reverse().map((step): Item => ({
    kind: "step",
    tone: step.status === "failed" ? "bad" : step.status === "running" ? "work" : "done",
    title: step.text + (step.count > 1 ? ` ×${step.count}` : ""),
    age: age(step.at),
  }));
  const id = b.identity;
  const session = id?.nativeSessionId && encodeURIComponent(`session:${harnessKey(id.harness) ?? id.harness}:${id.nativeSessionId}`);
  const page = session && card.page(on ? `/sessions/hosts/${encodeURIComponent(on)}/${session}` : `/sessions/${session}`);
  return facts([
    ["Waiting for", (b.blockers ?? []).map(plainText).filter(Boolean).join("\n") || waits],
    ["Goal", plainText(b.goal)],
    ["Now", plainText(b.latestIntent)],
    ["Workspace", repoAt(w?.repoName, w?.branch, b.cwd)],
    ["Changed", w?.changedCount ? `${plural(w.changedCount, "file")}${files.length ? `: ${files.slice(0, 4).map((f) => f.split("/").pop()).join(", ")}${w.changedCount > 4 ? "…" : ""}` : ""}` : null],
  ])
    + (steps.length ? group("Last steps") + steps.map(item).join("") : "")
    + buttons(page ? button(`open:${page}`, "Open session") : null);
}

function radar(d: RadarSnapshotPayload): string {
  const all = radarSessions(d).map((s) => sessionItem(s, d));
  const of = (...tones: Tone[]) => all.filter((i) => tones.includes(i.tone!));
  const gaps = (d.cantSee ?? []).map((gap) => `${gap.host}: ${gap.why}`);
  if (d.availability === "partial") gaps.push("Some harnesses did not answer this scan.");
  return (all.length
    ? split(
      groups([["Needs you", of("need")], ["Working", of("work")], ["Recent", of("idle", "bad")]], cap(), Math.max(0, (d.totalMatched ?? 0) - all.length)),
      all.find((i) => i.open),
    )
    : empty("Nothing needs you.", "No session is working right now."))
    + (gaps.length ? `<p class="cp-gap">${esc(gaps.join("\n"))}</p>` : "");
}

function hosts(d: RadarSnapshotPayload): string {
  const items = (d.machines ?? []).map((m): Item => {
    const up = m.reach === "answering";
    const a = m.activity ?? {};
    return {
      tone: !up ? "off" : a.working ? "work" : "done",
      title: m.host ?? m.nodeName ?? "Machine",
      meta: up
        ? [
          m.local && "this machine",
          a.working ? `${a.working} working` : "idle",
          a.agents ? plural(a.agents, "agent") : null,
          a.liveSessions ? plural(a.liveSessions, "session") : null,
          m.projects?.total ? plural(m.projects.total, "project") : null,
        ]
        : ["not answering"],
      detail: up ? null : [m.error, m.next && `Next: ${m.next}`].filter(Boolean).join("\n"),
    };
  });
  return items.length ? groups([["", items]]) : empty("No machines yet.", "This machine has not joined a mesh.");
}

// ── Decisions ─────────────────────────────────────────────────────────

function decisionItem(v: DecisionItem, open: boolean): Item {
  const settled = !isOpenDecision(v);
  const summary = decisionListSummary(v);
  const openUrl = card.page(permissionInboxPath(v));
  return {
    go: settled ? undefined : `decide:${v.id}`,
    open: settled ? undefined : open,
    bare: true,
    kind: settled ? "quiet" : "ask",
    tone: settled ? "idle" : "need",
    title: summary.title,
    meta: settled
      ? [summary.where, summary.answer ?? v.state, v.answer?.by === "default" && "default"]
      : [summary.where ?? agentLabel(v.askedBy), summary.reason, !open && summary.optionCount ? plural(summary.optionCount, "option") : null],
    age: age(v.answer?.at ?? v.createdAt),
    body: () => renderStandardDecisionCard(v, {
      expanded: permCtrl.expandedIds.has(v.id),
      status: permCtrl.statusById.get(v.id) ?? null,
      canMessage: card.can("message"),
      canTools: card.can("tools"),
      openUrl: card.linkable(openUrl) ? openUrl : null,
      embedOrigin: card.web,
    }),
  };
}

function decisions(d: DecisionsSnapshotPayload): string {
  const all = d.decisions ?? (d.decision ? [d.decision] : []);
  const waiting = all.filter(isOpenDecision);
  // One question is always open to read: the picked one, or the newest.
  const picked = waiting.find((v) => v.id === store.state.decisions.selectedId) ?? waiting[0];
  const open = waiting.map((v) => decisionItem(v, v === picked));
  const settled = all.filter((v) => !isOpenDecision(v)).map((v) => decisionItem(v, false));
  return split(
    (open.length ? groups([["Open", open]], surface === "inline" ? 3 : 12) : empty("Nothing to decide.", "No operator asks are open."))
      + (surface === "inline" ? "" : groups([["Settled", settled]], 8)),
    open.find((i) => i.open),
  );
}

// ── Rooms ─────────────────────────────────────────────────────────────

type Message = Record<string, unknown>;

function sentAt(m: Message): number {
  const at = m.createdAt ?? m.at ?? m.ts ?? m.updatedAt;
  return typeof at === "number" ? (at < 1e12 ? at * 1000 : at) : Date.parse(String(at)) || 0;
}

function messageItem(m: Message, i: number): Item {
  const meta = m.metadata as Message | undefined;
  const channel = plainText(m.channel ?? meta?.relayChannel);
  const sender = m.senderId ?? m.author ?? m.actorId ?? m.agentId;
  const text = String(m.body ?? m.text ?? m.summary ?? m.title ?? "").trim();
  const key = String(m.id ?? i);
  const long = text.length > 110 || text.includes("\n");
  const open = key === openMessage;
  const full = unmarked(text.length > 1500 ? `${text.slice(0, 1500)}…` : text);
  const from = agentLabel(sender) ?? plainText(sender) ?? "Scout";
  return {
    go: long ? `message:${key}` : undefined,
    open: long ? open : undefined,
    kind: "msg",
    lead: true,
    tone: m.severity === "error" ? "bad" : m.severity === "warning" || m.severity === "attention" ? "need" : "off",
    heading: from,
    title: open && surface !== "wide" ? full : plainText(text) ?? "(no text)",
    meta: [
      from,
      channel && channel !== "dm" ? `#${channel.replace(/^#/, "")}` : channel,
      m.body || !m.summary ? null : plainText(m.title),
    ],
    age: age(sentAt(m)),
    body: surface === "wide" ? () => `<p class="cp-full">${esc(full)}</p>` : undefined,
  };
}

function rooms(d: RoomsSnapshotPayload): string {
  if (store.state.rooms.view === "chat") {
    const subs = (d.subscriptions ?? d.rooms ?? []).map((s): Item => {
      const unread = Number(s.pendingCount ?? s.unread) || 0;
      return {
        tone: s.connected === false ? "off" : unread ? "need" : "work",
        title: plainText(s.roomName ?? s.channel ?? s.id) ?? "Room",
        meta: [!unread && "caught up", s.connected === false ? "disconnected" : plainText(s.state), plainText(s.policy)],
        unread,
      };
    });
    return subs.length ? groups([["", subs]]) : empty("Not listening to any room.", "Rooms this agent joins show up here with their unread count.");
  }
  const list = [...(d.messages ?? d.items ?? [])].sort((a, b) => sentAt(b) - sentAt(a)).map(messageItem);
  return list.length
    ? split(groups([["", list]]), list.find((i) => i.open))
    : empty("Nothing new.", "No messages here yet.");
}

// ── Frame ─────────────────────────────────────────────────────────────

/** Placeholder rows. They stay invisible for a moment, so a fast answer never flashes them. */
function waiting(count = surface === "inline" ? 3 : 6): string {
  return `<div class="cp-wait">${skeleton(count)}</div>`;
}

function bodyOf(tab: ControlPlaneTab): string {
  const { state } = store;
  const slice = state[tab];
  let bar = "";
  if (tab === "radar") bar = segments("mode", state.radar.mode, [["local", "Local"], ["fleet", "Fleet"], ["hosts", "Hosts"]]);
  if (tab === "rooms") bar = segments("view", state.rooms.view, [["inbox", "Inbox"], ["feed", "Activity"], ["chat", "Chat"]]);
  if (bar) bar = `<div class="cp-bar">${bar}</div>`;
  if (slice.error?.down) {
    return empty("Scout isn't running on this machine.", "This panel needs the Scout runtime. Install it once, then start it:")
      + `<div class="c-cmd c-sel">${esc(INSTALL_COMMANDS)}</div>`
      + buttons(button("copy:", "Copy commands"), card.can("message") && button("setup:", "Set up Scout", true));
  }
  if (!slice.data) {
    if (slice.error) return bar + empty("Scout could not read this.", slice.error.text) + buttons(button("refresh:", "Try again"));
    return bar + waiting();
  }
  const stale = slice.error ? `<p class="cp-gap">Refresh failed: ${esc(slice.error.text)} Showing the last answer.</p>` : "";
  switch (tab) {
    case "overview": return stale + overview(state.overview.data!);
    case "board": return stale + board(state.board.data!);
    case "radar": return bar + stale + (state.radar.mode === "hosts" ? hosts : radar)(state.radar.data!);
    case "decisions": return stale + decisions(state.decisions.data!);
    case "rooms": return bar + stale + rooms(state.rooms.data!);
  }
}

/** The one Scout page each view opens, by tab or by what the tab is set to. */
const PAGES: Record<string, [string, string]> = {
  overview: ["Scout", "/"],
  board: ["Board", "/work/board"],
  radar: ["Sessions", "/sessions"],
  hosts: ["Hosts", "/hosts"],
  decisions: ["Inbox", "/inbox"],
  rooms: ["Messages", "/messages"],
  feed: ["Activity", "/ops/tail"],
  chat: ["Chats", "/chats"],
};

function draw(): string {
  const tab = store.state.activeTab;
  const slice = store.state[tab];
  const badges = store.tabBadges();
  const nav = CONTROL_PLANE_TABS.map((name, i) => {
    const badge = badges[name];
    const label = name[0].toUpperCase() + name.slice(1);
    return `<button type="button" class="cp-tab" data-go="tab:${name}" title="${label} (${i + 1})"${name === tab ? ` aria-current="page"` : ""}>${label}${
      badge ? `<b class="${badge.attention ? "cp-warn" : ""}">${badge.count > 99 ? "99+" : badge.count}</b>` : ""}</button>`;
  }).join("");
  const refresh = `<button type="button" class="cp-icon" data-go="refresh:" title="Refresh (r)" aria-label="Refresh" aria-busy="${slice.loading}"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13 8a5 5 0 1 1-1.6-3.7L13 5.8M13 2.6v3.2H9.8"/></svg></button>`;
  const { radar: r, rooms: m } = store.state;
  const [open, path] = PAGES[tab === "radar" ? r.mode : tab === "rooms" ? m.view : tab] ?? PAGES[tab];
  const url = card.page(tab === "rooms" && m.view === "inbox" ? messagesPath(m.data?.senderId) : path);
  const openLink = url ? `<button type="button" class="cp-open" data-go="open:${esc(url)}" aria-label="Open ${esc(open)}">${esc(open)} ${ARROW}</button>` : "";
  return `<div class="cp"><header class="cp-top"><span class="cp-brand">${scoutMark()}Scout</span>${
    card.can("tools") ? `<nav class="cp-nav" aria-label="Scout views">${nav}</nav>` : ""}<span class="cp-status">${
    surface !== "inline" && slice.updatedAt ? clock(slice.updatedAt) : ""}${card.can("tools") ? refresh : ""}${openLink}</span></header><main class="cp-body">${bodyOf(tab)}</main>${
    card.footer(said, [])}</div>`;
}

// ── Moves ─────────────────────────────────────────────────────────────

/** Sends one request to the chat and says whether the host took it. */
async function tell(text: string): Promise<void> {
  const sent = await card.say(text);
  said = sent ? "Sent to the chat." : "The chat did not take the message.";
  card.render();
}

const verbs: Record<string, (arg: string) => unknown> = {
  tab: (tab) => store.selectTab(tab as ControlPlaneTab),
  board: (filter) => {
    void store.selectTab("board");
    if (store.state.board.filter !== filter) void store.setBoardFilter(filter as BoardFilter);
  },
  refresh: () => store.refreshActiveTab(),
  filter: (filter) => store.setBoardFilter(filter as BoardFilter),
  work: (id) => store.selectBoardWork(id),
  mode: (mode) => store.setRadarMode(mode as RadarMode),
  peek: (arg) => store.peekSession(arg.slice(0, arg.lastIndexOf("|")), arg.slice(arg.lastIndexOf("|") + 1) || null),
  again: () => store.load("peek"),
  decide: (id) => store.selectDecision(id),
  flight: (id) => store.selectFlight(id),
  reviewFlight: async (id) => {
    said = "Opening Scout confirmation…";
    card.render();
    said = await reviewPermission(card, { flightId: id });
    card.render();
  },
  cancel: async (id) => {
    said = "Cancelling…";
    card.render();
    try {
      const res = await card.call({ name: "scout_flight_cancel", arguments: { flightId: id } });
      said = res.isError ? "Could not cancel." : "Cancel requested.";
    } catch { said = "Could not cancel."; }
    card.render();
    void store.load("overview", { silent: true });
  },
  view: (view) => {
    openMessage = null;
    return store.setRoomsView(view as RoomsView);
  },
  message: (key) => {
    openMessage = key === openMessage ? null : key;
    card.render();
  },
  open: (url) => openCardLink(card, url),
  claim: (id) => tell(`Claim board task ${id} for 15 minutes.`),
  discuss: (id) => tell(`Help me decide on Scout decision ${id}.`),
  setup: () => tell("Help me set up Scout on this machine."),
  copy: () => card.copy(INSTALL_COMMANDS),
};

function go(target: string): void {
  const at = target.indexOf(":");
  said = card.linkFallback = null;
  void verbs[target.slice(0, at)]?.(target.slice(at + 1));
}

function closeDetail(): void {
  const { overview: o, board: b, decisions: d } = store.state;
  openMessage = o.selectedFlightId = b.selectedWorkId = d.selectedId = null;
  store.clearPeek();
}

document.addEventListener("click", (event) => {
  const decisionsData = store.state.decisions.data;
  const decisionRecords: DecisionCardRecord[] = decisionsData?.decisions ?? (decisionsData?.decision ? [decisionsData.decision] : []);
  if (permCtrl.handleClick(event.target as HTMLElement | null, decisionRecords)) return;
  const target = (event.target as HTMLElement | null)?.closest<HTMLElement>("button[data-go]");
  if (target) go(target.dataset.go!);
});
document.addEventListener("change", (event) => {
  const target = event.target as HTMLSelectElement;
  if (target.dataset.go === "board") void store.setBoardId(target.value);
});
document.addEventListener("keydown", (event) => {
  if (event.metaKey || event.ctrlKey || event.altKey || (event.target as HTMLElement).closest?.("input,select,textarea")) return;
  const tab = CONTROL_PLANE_TABS[Number(event.key) - 1];
  if (event.key === "Escape") closeDetail();
  else if (!card.can("tools")) return;
  else if (tab) go(`tab:${tab}`);
  else if (event.key === "r") go("refresh:");
});
addEventListener("resize", () => {
  if (measure(card) !== surface) card.render();
});
const liveSync = createLiveSync(card, {
  fallbackDelayMs: () => (store.hasActiveWork() ? 8_000 : 20_000),
  onDirty: async (dirty) => {
    const active = store.state.activeTab;
    if (dirty.includes(active)) {
      await store.load(active, { silent: true });
      if (active === "overview" && store.state.overview.selectedFlightId) {
        await store.load("tail", { silent: true });
      }
    }
    if (active !== "overview" && dirty.includes("overview")) {
      await store.load("overview", { silent: true });
    }
  },
  onFallbackTick: async () => {
    const active = store.state.activeTab;
    await store.load(active, { silent: true });
    if (active === "overview" && store.state.overview.selectedFlightId) {
      await store.load("tail", { silent: true });
    }
  },
});

// A pane left open catches up on broker SSE events while visible and pauses when hidden.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    liveSync.pause();
  } else {
    void store.load(store.state.activeTab, { silent: true }).finally(() => liveSync.start());
  }
});

card.start({
  result: (result: CallToolResult) => {
    store.hydrateInitialResult(result);
    liveSync.start();
  },
});
