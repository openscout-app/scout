import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps/app-with-deps";
import { esc, harnessCoin, harnessKey, harnessName } from "./ui-kit";

type BoardSummary = { id: string; name: string; isDefault?: boolean };
type BoardColumn = { id: string; name: string; state?: string; purpose?: string | null };
type BoardClaim = {
  claimantId: string;
  claimantName?: string | null;
  claimantHarness?: string | null;
  leaseExpiresAt: number;
  status: "active" | "expired";
};
type BoardFlight = { id: string; state: string; harness?: string | null };
type BoardCard = {
  workId: string;
  column: string;
  title: string;
  priority?: string | null;
  ownerId?: string | null;
  ownerName?: string | null;
  ownerHarness?: string | null;
  reviewPending?: boolean;
  activeFlight?: BoardFlight | null;
  claim?: BoardClaim | null;
  source?: { adapterId: string } | null;
  url?: string | null;
};
type BoardSnapshot = {
  boards?: BoardSummary[];
  board?: { id: string; name: string };
  columns?: BoardColumn[];
  cards?: BoardCard[];
  page?: { totalCount?: number; columnCounts?: Record<string, number> };
};

const app = new App({ name: "Scout Board", version: "0.1.0" }, {});

let snapshot: BoardSnapshot | null = null;
let boardId: string | null = null;
let loading = false;
let notice: string | null = null;

/** Flight states in which an agent is on the card right now. */
const LIVE_FLIGHT_STATES = new Set(["queued", "waking", "running", "waiting"]);

type Tone = "backlog" | "ready" | "doing" | "waiting" | "review" | "done" | "dropped";
const TONE_BY_ID: Record<string, Tone> = {
  backlog: "backlog", ready: "ready", doing: "doing", waiting: "waiting",
  review: "review", done: "done", dropped: "dropped", cancelled: "dropped",
};
const TONE_BY_STATE: Record<string, Tone> = {
  open: "ready", working: "doing", waiting: "waiting", review: "review", done: "done", cancelled: "dropped",
};
function toneOf(column: BoardColumn): Tone {
  return TONE_BY_ID[column.id] ?? TONE_BY_STATE[column.state ?? ""] ?? "backlog";
}
const QUIET_TONES = new Set<Tone>(["done", "dropped"]);

/** Hand-drawn status marks, one per tone. */
const GLYPHS: Record<Tone, string> = {
  backlog: `<circle cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-dasharray="2.2 2.2"/>`,
  ready: `<circle cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" stroke-width="1.6"/>`,
  doing: `<circle cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 4.4a3.6 3.6 0 0 1 0 7.2Z" fill="currentColor"/>`,
  waiting: `<circle cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M6.5 5.9v4.2M9.5 5.9v4.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>`,
  review: `<circle cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M8 4.4a3.6 3.6 0 1 1-3.6 3.6H8Z" fill="currentColor"/>`,
  done: `<circle cx="8" cy="8" r="6.4" fill="currentColor"/><path d="m5.3 8.2 1.8 1.8 3.6-3.8" fill="none" stroke="var(--bd-canvas)" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/>`,
  dropped: `<circle cx="8" cy="8" r="5.6" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="m5.9 5.9 4.2 4.2M10.1 5.9l-4.2 4.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/>`,
};
const glyph = (tone: Tone) => `<svg class="bd-glyph" viewBox="0 0 16 16" aria-hidden="true">${GLYPHS[tone]}</svg>`;

const ICONS = {
  refresh: `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.2 8a5.2 5.2 0 1 1-1.6-3.75"/><path d="M13.4 2.6v3.2h-3.2"/></svg>`,
  board: `<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="1.5" y="2" width="3.6" height="12" rx="1.3" fill="currentColor"/><rect x="6.2" y="2" width="3.6" height="8" rx="1.3" fill="currentColor" opacity=".6"/><rect x="10.9" y="2" width="3.6" height="5" rx="1.3" fill="currentColor" opacity=".35"/></svg>`,
  warn: `<svg viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 1.8 14.6 13.4H1.4Z" fill="currentColor" opacity=".18" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/><path d="M8 6.2v3.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/><circle cx="8" cy="11.4" r=".9" fill="currentColor"/></svg>`,
  high: `<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="2" y="9" width="3" height="5" rx="1" fill="currentColor"/><rect x="6.5" y="5.5" width="3" height="8.5" rx="1" fill="currentColor"/><rect x="11" y="2" width="3" height="12" rx="1" fill="currentColor"/></svg>`,
  urgent: `<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="1.5" width="13" height="13" rx="3.5" fill="currentColor"/><path d="M8 4.6v4.2" stroke="var(--bd-card)" stroke-width="1.9" stroke-linecap="round"/><circle cx="8" cy="11.3" r="1.1" fill="var(--bd-card)"/></svg>`,
  clock: `<svg class="bd-ring" viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="4.6" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M6 3.6V6l1.6 1.1" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`,
};

/** The runtime names the harness; an agent id such as `codex.scout` is the fallback. */
function harnessFor(explicit: string | null | undefined, actorId: string | null | undefined): string | null {
  const named = harnessKey(explicit);
  if (named) return named;
  if (!actorId) return null;
  for (const part of actorId.toLowerCase().split(/[.:/@_]/)) {
    const hit = harnessKey(part);
    if (hit) return hit;
  }
  return null;
}

/**
 * Split an agent id into a short name and its qualifier. The harness segment
 * goes, since the mark already says it; a trailing machine segment goes too.
 */
function agentLabel(name: string | null | undefined, id: string, harness: string | null): { name: string; detail: string | null } {
  const parts = id.split(/[.@]/).filter(part => part && (!harness || harnessKey(part) !== harness));
  if (parts.length >= 3) parts.pop();
  const detail = parts.length > 1 ? parts.slice(1).join(".") : null;
  if (name && name !== id) return { name, detail: null };
  return { name: parts[0] ?? id, detail };
}
function displayName(name: string | null | undefined, id: string, harness: string | null): string {
  return agentLabel(name, id, harness).name;
}

function harnessMark(harness: string | null, label: string, live: boolean): string {
  return harnessCoin(harness, { shape: "plate", size: "lg", live, label });
}

function leaseLeft(expiresAt: number, now: number): string {
  const minutes = Math.max(1, Math.round((expiresAt - now) / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

/** The page can stay open past the read, so the clock decides, not the status alone. */
function claimLapsed(claim: BoardClaim, now: number): boolean {
  return claim.status === "expired" || claim.leaseExpiresAt <= now;
}

function shortRef(workId: string): string {
  const tail = workId.replace(/^work[-_]?/i, "");
  return tail.length > 8 ? tail.slice(-6) : tail;
}

function renderAgent(card: BoardCard, now: number): string {
  const flight = card.activeFlight && LIVE_FLIGHT_STATES.has(card.activeFlight.state) ? card.activeFlight : null;
  const holding = card.claim && !claimLapsed(card.claim, now) ? card.claim : null;
  const id = holding?.claimantId ?? card.ownerId ?? null;
  if (!id) return `<span class="bd-unowned">Unclaimed</span>`;
  const harness = holding
    ? harnessFor(holding.claimantHarness ?? flight?.harness, id)
    : harnessFor(card.ownerHarness ?? flight?.harness, id);
  const { name, detail } = agentLabel(holding ? holding.claimantName : card.ownerName, id, harness);
  const harnessLabel = harness ? harnessName(harness) : detail;
  const sub = flight
    ? `<span class="bd-agent-sub bd-agent-sub-live">${esc(flight.state === "running" ? "Working" : flight.state[0]!.toUpperCase() + flight.state.slice(1))}${harnessLabel ? ` · ${esc(harnessLabel)}` : ""}</span>`
    : harnessLabel ? `<span class="bd-agent-sub">${esc(harnessLabel)}</span>` : "";
  return `
    <span class="bd-agent" title="${esc(id)}">
      ${harnessMark(harness, name, Boolean(flight))}
      <span class="bd-agent-text"><span class="bd-agent-name">${esc(name)}</span>${sub}</span>
    </span>`;
}

function renderLease(card: BoardCard, now: number): string {
  const claim = card.claim;
  if (!claim) return "";
  if (claimLapsed(claim, now)) {
    const harness = harnessFor(claim.claimantHarness, claim.claimantId);
    const holder = displayName(claim.claimantName, claim.claimantId, harness);
    return `
      <div class="bd-lapsed" role="status">
        ${ICONS.warn}
        <div><div class="bd-lapsed-title">Lease ran out</div><div class="bd-lapsed-detail">${esc(holder)} stopped renewing. Anyone can claim it.</div></div>
      </div>`;
  }
  return "";
}

/** How long the holder's lease has left: quiet metadata, since the agent row already says who is on it. */
function renderLeaseTime(card: BoardCard, now: number): string {
  const claim = card.claim;
  if (!claim || claimLapsed(claim, now)) return "";
  const left = leaseLeft(claim.leaseExpiresAt, now);
  return `<span class="bd-lease-time" title="Claim lease: ${esc(left)} left">${ICONS.clock}${esc(left)}</span>`;
}

function renderCard(card: BoardCard, canOpenLinks: boolean, now: number): string {
  const priority = (card.priority ?? "").toLowerCase();
  const claimState = card.claim && claimLapsed(card.claim, now) ? " bd-card-lapsed" : "";
  const title = card.url && canOpenLinks
    ? `<button class="bd-title bd-title-link" data-open-url="${esc(card.url)}" type="button">${esc(card.title)}</button>`
    : `<div class="bd-title">${esc(card.title)}</div>`;
  const prio = priority === "urgent" || priority === "high"
    ? `<span class="bd-prio bd-prio-${priority}">${ICONS[priority]}${priority === "urgent" ? "Urgent" : "High"}</span>`
    : "";
  return `
    <article class="bd-card${claimState}">
      <div class="bd-card-top">
        <span class="bd-ref" title="${esc(card.workId)}">${esc(shortRef(card.workId))}</span>
        ${prio}
        ${card.reviewPending ? `<span class="bd-review">Review pending</span>` : ""}
      </div>
      ${title}
      ${renderLease(card, now)}
      <div class="bd-card-foot">
        ${renderAgent(card, now)}
        ${renderLeaseTime(card, now)}
        ${card.source ? `<span class="bd-src">${esc(card.source.adapterId)}</span>` : ""}
      </div>
    </article>`;
}

function renderLane(column: BoardColumn, cards: BoardCard[], total: number, canOpenLinks: boolean, now: number): string {
  const tone = toneOf(column);
  return `
    <section class="bd-lane${QUIET_TONES.has(tone) ? " bd-lane-done" : ""}" data-tone="${tone}" aria-label="${esc(column.name)}, ${total}">
      <header class="bd-lane-head" ${column.purpose ? `title="${esc(column.purpose)}"` : ""}>
        ${glyph(tone)}
        <span class="bd-lane-name">${esc(column.name)}</span>
        <span class="bd-lane-count">${total}</span>
      </header>
      <div class="bd-lane-cards">
        ${cards.map(card => renderCard(card, canOpenLinks, now)).join("")}
      </div>
      ${total > cards.length ? `<div class="bd-more">${total - cards.length} more</div>` : ""}
    </section>`;
}

function renderSwitcher(boards: BoardSummary[], current: string | null): string {
  if (boards.length < 2) return "";
  return `<div class="bd-seg" role="tablist" aria-label="Boards">${boards
    .map(b => `<button class="bd-seg-btn" data-board-id="${esc(b.id)}" role="tab" aria-selected="${b.id === current}" type="button">${esc(b.name)}</button>`)
    .join("")}</div>`;
}

function renderSummary(lanes: Array<{ column: BoardColumn; total: number }>, total: number, held: number, lapsed: number): string {
  const filled = lanes.filter(lane => lane.total > 0);
  const bar = filled.length
    ? filled.map(lane => `<span class="bd-dist-seg" data-tone="${toneOf(lane.column)}" style="flex:${lane.total}" title="${esc(lane.column.name)}: ${lane.total}"></span>`).join("")
    : `<span class="bd-dist-empty"></span>`;
  return `
    <div class="bd-summary">
      <div class="bd-dist" role="img" aria-label="${filled.map(l => `${l.column.name} ${l.total}`).join(", ") || "No cards"}">${bar}</div>
      <div class="bd-metrics">
        <span class="bd-metric"><b>${total}</b>${total === 1 ? "card" : "cards"}</span>
        ${held ? `<span class="bd-metric bd-metric-live"><span class="bd-pulse" aria-hidden="true"></span><b>${held}</b>claimed</span>` : ""}
        ${lapsed ? `<span class="bd-metric bd-metric-err">${ICONS.warn}<b>${lapsed}</b>lapsed</span>` : ""}
      </div>
    </div>`;
}

function render() {
  const root = document.getElementById("app");
  if (!root) return;
  const canOpenLinks = Boolean(app.getHostCapabilities()?.openLinks);
  const now = Date.now();
  const boards = snapshot?.boards ?? [];
  const columns = snapshot?.columns ?? [];
  const cards = snapshot?.cards ?? [];
  const counts = snapshot?.page?.columnCounts ?? {};
  const current = boardId ?? snapshot?.board?.id ?? null;
  const total = snapshot?.page?.totalCount ?? cards.length;
  const held = cards.filter(card => card.claim && !claimLapsed(card.claim, now)).length;
  const lapsed = cards.filter(card => card.claim && claimLapsed(card.claim, now)).length;
  const lanes = columns.map(column => {
    const inColumn = cards.filter(card => card.column === column.id);
    return { column, cards: inColumn, total: counts[column.id] ?? inColumn.length };
  });
  const busy = lanes.filter(lane => lane.total > 0);
  const idle = lanes.filter(lane => lane.total === 0);

  let body: string;
  if (!snapshot) {
    body = loading
      ? `<div class="bd-lanes">${[0, 1, 2].map(() => `<div class="bd-lane" data-tone="backlog"><div class="bd-lane-cards" style="padding-top:38px"><div class="bd-skeleton"></div><div class="bd-skeleton"></div></div></div>`).join("")}</div>`
      : `<div class="bd-empty">No board yet.</div>`;
  } else if (!columns.length) {
    body = `<div class="bd-empty">This board has no columns.</div>`;
  } else if (!busy.length) {
    body = `<div class="bd-empty">Nothing on this board yet.</div>`;
  } else {
    body = `<div class="bd-lanes">${busy.map(lane => renderLane(lane.column, lane.cards, lane.total, canOpenLinks, now)).join("")}</div>`;
  }
  const tray = snapshot && busy.length && idle.length
    ? `<div class="bd-tray"><span class="bd-tray-label">Empty</span>${idle
        .map(lane => `<span class="bd-tray-item" data-tone="${toneOf(lane.column)}">${glyph(toneOf(lane.column))}${esc(lane.column.name)}</span>`)
        .join("")}</div>`
    : "";

  root.innerHTML = `
    <div class="bd">
      <header class="bd-head">
        <div class="bd-titles">
          <div class="bd-eyebrow">${ICONS.board}Scout board</div>
          <h1 class="bd-name">${esc(snapshot?.board?.name ?? "Board")}</h1>
        </div>
        <div class="bd-tools">
          ${renderSwitcher(boards, current)}
          <button class="bd-icon-btn" id="btn-refresh" type="button" aria-label="Refresh" aria-busy="${loading}">${ICONS.refresh}</button>
        </div>
      </header>
      ${snapshot ? renderSummary(lanes, total, held, lapsed) : `<div class="bd-summary"><div class="bd-dist"><span class="bd-dist-empty"></span></div></div>`}
      ${notice ? `<div class="bd-notice" role="status">${esc(notice)}</div>` : ""}
      ${body}
      ${tray}
    </div>`;

  root.querySelector("#btn-refresh")?.addEventListener("click", () => void refresh());
  root.querySelectorAll<HTMLElement>("[data-board-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const next = btn.dataset.boardId;
      if (!next || next === current) return;
      boardId = next;
      void refresh();
    });
  });
  root.querySelectorAll<HTMLElement>("[data-open-url]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const url = btn.dataset.openUrl;
      if (url) void app.openLink({ url }).catch(() => {});
    });
  });
}

/** Leases tick down while the page is open; redraw unless a control has focus. */
setInterval(() => {
  if (!snapshot?.cards?.some(card => card.claim?.status === "active")) return;
  const root = document.getElementById("app");
  const active = document.activeElement;
  if (root && active && active !== document.body && root.contains(active)) return;
  render();
}, 30_000);

async function refresh() {
  if (loading) return;
  loading = true;
  notice = null;
  render();
  try {
    const result = await app.callServerTool({
      name: "scout_board_snapshot",
      arguments: boardId ? { boardId } : {},
    });
    if (result.isError) {
      notice = "Scout could not read the board. Try again.";
    } else {
      hydrate(result);
    }
  } catch {
    notice = "Scout could not read the board. Try again.";
  } finally {
    loading = false;
    render();
  }
}

function hydrate(result: any) {
  let sc = result?.structuredContent;
  if (!sc && Array.isArray(result?.content)) {
    const first = result.content.find((c: any) => c?.type === "text")?.text;
    if (typeof first === "string" && first.trim().startsWith("{")) {
      try { sc = JSON.parse(first); } catch {}
    }
  }
  if (!sc || typeof sc !== "object" || !Array.isArray(sc.columns)) return;
  snapshot = sc as BoardSnapshot;
  boardId = snapshot.board?.id ?? boardId;
  render();
}

app.ontoolinput = () => {
  loading = true;
  render();
};
app.ontoolresult = (result) => {
  loading = false;
  hydrate(result);
};
app.onhostcontextchanged = (ctx) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

void app.connect().then(() => {
  const ctx = app.getHostContext();
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  render();
});
