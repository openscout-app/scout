import { App, applyDocumentTheme, applyHostStyleVariables } from "@modelcontextprotocol/ext-apps/app-with-deps";
import { esc, harnessCoin, harnessKey, harnessName } from "./ui-kit";

import type { BoardRead, BoardFilter, BoardColumn, BoardSummary, BoardReadQuery, BoardCardClaim as BoardClaim } from "@openscout/protocol";

type BoardCard = BoardRead["cards"][number] & { url?: string | null };
type BoardSnapshot = BoardRead & { boards: BoardSummary[] };
type View = "overview" | "all" | BoardFilter;

const app = new App({ name: "Scout Board", version: "0.1.0" }, {});

let snapshot: BoardSnapshot | null = null;
let view: View = "overview";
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
function harnessMark(harness: string | null, label: string, live: boolean): string {
  return harnessCoin(harness, { shape: "plate", size: "sm", live, label });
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
  if (!id) return `<span class="bd-unowned">No owner</span>`;
  const harness = holding
    ? harnessFor(holding.claimantHarness ?? flight?.harness, id)
    : harnessFor(card.ownerHarness ?? flight?.harness, id);
  const { name, detail } = agentLabel(holding ? holding.claimantName : card.ownerName, id, harness);
  const harnessLabel = harness ? harnessName(harness) : detail;
  const sub = flight
    ? `<span class="bd-agent-sub bd-agent-sub-live">${esc(flight.state === "running" ? "Working" : flight.state[0]!.toUpperCase() + flight.state.slice(1))}${harnessLabel ? ` · ${esc(harnessLabel)}` : ""}</span>`
    : "";
  return `
    <span class="bd-agent" title="${esc(id)}">
      ${harnessMark(harness, name, Boolean(flight))}
      <span class="bd-agent-text"><span class="bd-agent-name">${holding ? "Held by" : "Owner"} ${esc(name)}${!holding && detail ? " · " + esc(detail) : ""}</span>${sub}</span>
    </span>`;
}

function renderCard(card: BoardCard, canOpenLinks: boolean, now: number): string {
  const title = card.url && canOpenLinks
    ? `<button class="bd-title bd-title-link" data-open-url="${esc(card.url)}" type="button">${esc(card.title)}</button>`
    : `<div class="bd-title">${esc(card.title)}</div>`;
  const needs = card.swarm?.unmetNeeds.map(id =>
    card.swarm?.upstreamContext.find(dep => dep.workId === id)?.title ?? id);
  const reason = needs?.length ? "Needs " + needs.join(", ") : card.waitingOn;
  const lease = card.claim && !claimLapsed(card.claim, now)
    ? `<span class="bd-lease-time">${ICONS.clock}Claimed · ${leaseLeft(card.claim.leaseExpiresAt, now)}</span>`
    : `<span class="status">${card.claim ? "Lease expired" : card.filters?.includes("ready") ? "Available" : "Unclaimed"}</span>`;
  return `<article class="bd-card">
    <div class="bd-card-top">
      ${title}
      <span class="bd-ref" title="${esc(card.workId)}">#${esc(shortRef(card.workId))}</span>
    </div>
    ${reason ? `<div class="reason">${esc(reason)}</div>` : ""}
    ${card.reviewPending ? '<span class="bd-review">Review pending</span>' : ""}
    <div class="bd-card-foot">${renderAgent(card, now)}${lease}</div>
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

function renderSwitcher(boards: BoardSummary[], current?: string): string {
  if (boards.length < 2) return `<h1 class="bd-name">${esc(snapshot?.board.name ?? "Board")}</h1>`;
  return `<select id="boards" class="bd-name" aria-label="Board">${boards.map(b =>
    `<option value="${esc(b.id)}" ${b.id === current ? "selected" : ""}>${esc(b.name)}</option>`
  ).join("")}</select>`;
}

const labels = { overview: "Overview", blocked: "Blocked", ready: "Ready", claimed: "Claimed", all: "All" };
const queues = ["blocked", "ready", "claimed"] as const;
const empty = {
  blocked: "No tasks are blocked.",
  ready: "Nothing ready to pick up.",
  claimed: "No active leases.",
};

function renderQueue(filter: BoardFilter, read: BoardSnapshot, links: boolean, now: number) {
  const matches = read.cards.filter(c => c.filters?.includes(filter));
  const total = read.filterCounts![filter];
  const shown = view === "overview" ? matches.slice(0, 3) : matches;
  const tone = { blocked: "waiting", ready: "ready", claimed: "doing" } as const;
  return `<section class="bd-lane" data-tone="${tone[filter]}" aria-label="${labels[filter]}">
    <header class="bd-lane-head">${glyph(tone[filter])}
      <span class="bd-lane-name">${labels[filter]}</span>
      <span class="bd-lane-count">${total}</span>
    </header>
    ${shown.map(card => renderCard(card, links, now)).join("")}
    ${!total ? `<div class="quiet">${empty[filter]}</div>` : ""}
    ${view === "overview" && total > shown.length
      ? `<button class="more" data-view="${filter}">See all ${total} ${labels[filter].toLowerCase()}</button>` : ""}
  </section>`;
}

function render() {
  const root = document.getElementById("app");
  if (!root) return;
  const links = Boolean(app.getHostCapabilities()?.openLinks);
  const now = Date.now();
  const read = snapshot;
  const counts = read?.filterCounts;
  let body = "";
  if (!read) {
    if (loading) body = '<div class="bd-skeleton"></div>';
  } else if (view === "all" || !counts) {
    const lanes = read.columns.map(column => {
      const cards = read.cards.filter(card => card.column === column.id);
      return cards.length ? renderLane(column, cards, read.page?.columnCounts[column.id] ?? cards.length, links, now) : "";
    }).join("");
    body = lanes ? `<div class="bd-lanes">${lanes}</div>` : '<div class="bd-empty">No tasks in this view.</div>';
  } else if (view === "overview" && !read.cards.length && !queues.some(key => counts[key])) {
    body = '<div class="bd-empty">No tasks yet. Ask Codex to plan work on this board.</div>';
  } else {
    const visible = view === "overview" ? queues : [view];
    body = `<div class="queues ${view}">${visible.map(key => renderQueue(key, read, links, now)).join("")}</div>`;
    if (view === "overview" && !queues.some(key => counts[key])) {
      body += '<button class="more" data-view="all">View all tasks by station</button>';
    }
  }
  const filters = ["overview", ...queues, "all"] as const;
  root.innerHTML = `<div class="bd" aria-busy="${loading}">
    <header class="bd-head">
      <div class="bd-titles"><div class="bd-eyebrow">${ICONS.board}Scout board</div>
        ${renderSwitcher(read?.boards ?? [], read?.board.id)}
      </div>
      <button class="bd-icon-btn" id="btn-refresh" aria-label="Refresh" aria-busy="${loading}">${ICONS.refresh}</button>
    </header>
    ${counts ? `<nav aria-label="Task filters">${filters.map(key =>
      `<button class="bd-seg-btn" data-view="${key}" aria-pressed="${view === key}">${labels[key]}${key === "all" || key === "overview" ? "" : ` <span>${counts[key]}</span>`}</button>`
    ).join("")}</nav>` : ""}
    ${notice ? `<div class="bd-notice" role="status">${esc(notice)}</div>` : ""}
    ${body}
    ${read && view !== "overview" ? read.columns.filter(c => read.page?.nextByColumn[c.id])
      .map(c => `<button class="more" data-more="${esc(c.id)}">Load more · ${esc(c.name)}</button>`).join("") : ""}
  </div>`;
  root.querySelectorAll<HTMLButtonElement | HTMLSelectElement>("button, select").forEach(control => {
    control.disabled = loading;
  });
  root.querySelector("#btn-refresh")?.addEventListener("click", () => void refresh());
  root.querySelector("#boards")?.addEventListener("change", event => {
    void refresh(view, (event.target as HTMLSelectElement).value);
  });
  root.querySelectorAll<HTMLElement>("[data-view]").forEach(btn => {
    btn.onclick = () => void refresh(btn.dataset.view as View);
  });
  root.querySelectorAll<HTMLElement>("[data-more]").forEach(btn => {
    btn.onclick = () => void refresh(view, read?.board.id, btn.dataset.more);
  });
  root.querySelectorAll<HTMLElement>("[data-open-url]").forEach(btn => {
    btn.onclick = () => void app.openLink({ url: btn.dataset.openUrl! }).catch(() => {});
  });
}

function parseRead(result: any): BoardSnapshot {
  let read = result.structuredContent;
  if (!read) {
    const json = result.content?.find((c: any) => c.type === "text" && c.text.trim().startsWith("{"));
    if (json) read = JSON.parse(json.text);
  }
  if (result.isError || !read?.board || !Array.isArray(read.cards)) throw new Error("Missing board");
  return read;
}

let request = 0;
let expanded = false;
let input: BoardReadQuery & { boardId?: string } = {};

async function refresh(next = view, boardId = snapshot?.board.id, more?: string, automatic = false) {
  if (loading) return;
  const token = ++request;
  const filter = next === "all" || next === "overview" ? undefined : next;
  const query = { boardId, filter, perColumn: 8, closedSince: input.closedSince };
  loading = true;
  if (!automatic) render();
  try {
    const result = await app.callServerTool({
      name: "scout_board_snapshot",
      arguments: more ? { ...query, column: more, cursor: snapshot?.page?.nextByColumn[more] } : query,
    });
    if (token !== request) return;
    const read = parseRead(result);
    if (more && snapshot?.page && read.page) {
      const prior = new Set(snapshot.cards.map(c => c.workId));
      read.cards = [...snapshot.cards, ...read.cards.filter(c => !prior.has(c.workId))];
      const cursors = { ...snapshot.page.nextByColumn };
      delete cursors[more];
      read.page.nextByColumn = { ...cursors, ...read.page.nextByColumn };
    }
    expanded = Boolean(more);
    snapshot = read;
    view = next;
    notice = null;
  } catch {
    notice = "Could not refresh the board. Try again.";
  } finally {
    if (token === request) {
      loading = false;
      render();
    }
  }
}

setInterval(() => {
  if (!snapshot || document.hidden || loading || document.getElementById("app")?.contains(document.activeElement)) return;
  if (!expanded) void refresh(view, snapshot.board.id, undefined, true);
  else render();
}, 30_000);

app.ontoolinput = ({ arguments: args }) => {
  request++;
  input = args ?? {};
  loading = true;
  render();
};
app.ontoolresult = result => {
  request++;
  loading = false;
  try {
    snapshot = parseRead(result);
    expanded = Boolean(input.cursor || input.column || input.limit);
    view = snapshot.filter ?? (expanded || !snapshot.filterCounts ? "all" : "overview");
    notice = null;
  } catch {
    snapshot = null;
    notice = result.isError ? result.content?.find(c => c.type === "text")?.text?.slice(0, 240) ?? "Could not read the board." : "Could not read the board. Try again.";
  }
  render();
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
