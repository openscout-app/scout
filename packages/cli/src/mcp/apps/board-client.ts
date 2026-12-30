/**
 * The Board card (`ui://scout/board.html`), shown by `board_read`.
 *
 * It answers "what's ready or blocked": a Ready / Blocked / Claimed filter
 * with counts and five cards. Claim works on a ready card the user picks; no
 * card is picked for them. Claiming goes through the chat, where Claude calls
 * `task_claim` and reports the holder and expiry, or the conflict.
 */
import type { CallToolResult } from "./host-bridge.ts";
import { openCardLink } from "./work-link.ts";
import { Card, ROW_CAP, age, empty, esc, header, noRuntime, more, resultText, rows, runtimeUnavailable, skeleton, type Row, type Tone } from "./card.ts";

type Filter = "ready" | "blocked" | "claimed";
type BoardCard = {
  workId: string;
  column?: string;
  title?: string;
  url?: string | null;
  waitingOn?: string | null;
  reviewPending?: boolean;
  ownerName?: string | null;
  ownerId?: string | null;
  activeFlight?: { state?: string; harness?: string } | null;
  claim?: { claimantName?: string | null; claimantId?: string | null; leaseExpiresAt?: number | null; status?: string } | null;
  swarm?: { unmetNeeds?: unknown[] } | null;
};
type Snapshot = {
  filter?: Filter;
  filterCounts?: Record<Filter, number>;
  board?: { id?: string; name?: string };
  columns?: Array<{ id: string; name?: string; state?: string }>;
  cards?: BoardCard[];
};

const FILTERS: Array<[Filter, string]> = [["ready", "Ready"], ["blocked", "Blocked"], ["claimed", "Claimed"]];

let snap: Snapshot | null = null;
let filter: Filter | null = null;
let loading = false;
let failure: { text: string; down: boolean } | null = null;

const card = new Card("Board", draw);

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function columnName(id: string | undefined): string | null {
  if (!id) return null;
  return str(snap?.columns?.find((c) => c.id === id)?.name) ?? id;
}

function toneOf(c: BoardCard, f: Filter | null): Tone {
  if (f === "blocked" || c.waitingOn || (c.swarm?.unmetNeeds?.length ?? 0) > 0) return "need";
  if (f === "claimed" || c.claim || c.activeFlight) return "work";
  return "idle";
}

function rowOf(c: BoardCard, f: Filter | null): Row {
  const holder = str(c.claim?.claimantName) ?? str(c.claim?.claimantId);
  const lease = typeof c.claim?.leaseExpiresAt === "number" && c.claim.leaseExpiresAt > Date.now()
    ? `lease ${Math.max(1, Math.round((c.claim.leaseExpiresAt - Date.now()) / 60_000))}m left`
    : null;
  return {
    key: f === "ready" ? c.workId : undefined,
    tone: toneOf(c, f),
    title: str(c.title) ?? c.workId,
    meta: [
      columnName(c.column),
      holder ? `claimed by ${holder}` : str(c.ownerName) ?? str(c.ownerId),
      lease,
      c.reviewPending ? "review pending" : null,
    ],
    detail: f === "blocked" ? str(c.waitingOn) : null,
  };
}

function doneThisWeek(s: Snapshot): number {
  const done = new Set((s.columns ?? []).filter((c) => c.state === "done").map((c) => c.id));
  return (s.cards ?? []).filter((c) => c.column && done.has(c.column)).length;
}

async function show(next: Filter): Promise<void> {
  if (next === filter || loading) return;
  filter = next;
  card.selected = null;
  if (!card.can("tools")) {
    card.render();
    return;
  }
  loading = true;
  card.render();
  try {
    const result = await card.call({
      name: "scout_board_snapshot",
      arguments: { filter: next, perColumn: 8, ...(snap?.board?.id ? { boardId: snap.board.id } : {}) },
    });
    if (!result.isError && result.structuredContent) snap = { ...snap, ...(result.structuredContent as Snapshot) };
  } catch {
    // Keep the cards already shown.
  }
  loading = false;
  card.render();
}

function draw(): string {
  if (failure) {
    if (failure.down) return noRuntime(card, "The board");
    return header("Board") + empty("Scout could not read the board.", failure.text) + card.footer(null, [openBoard()]);
  }
  if (!snap) return header("Board", null, "reading…") + skeleton(3);
  const counts = snap.filterCounts;
  const tabs = counts && card.can("tools")
    ? `<div class="c-tabs" role="group" aria-label="Filter">${FILTERS.map(([key, label]) =>
      `<button type="button" class="c-tab" data-filter="${key}" aria-pressed="${filter === key}">${esc(label)}<b>${counts[key] ?? 0}</b></button>`).join("")}</div>`
    : "";
  const visible = (snap.cards ?? []).filter((c) => {
    if (!filter) return true;
    const col = snap!.columns?.find((x) => x.id === c.column);
    return col?.state !== "done";
  });
  const list = visible.slice(0, ROW_CAP).map((c) => rowOf(c, filter));
  let body = tabs;
  if (loading) body += skeleton(3);
  else if (list.length) body += rows(list, card.selected) + (visible.length > ROW_CAP ? more(`+ ${visible.length - ROW_CAP} more`) : "");
  else body += empty(
    filter === "ready" ? "Nothing is ready." : filter === "blocked" ? "Nothing is blocked." : filter === "claimed" ? "Nothing is claimed." : "The board is empty.",
    filter === "ready" ? "No open task is waiting for someone to pick it up." : null,
  );
  const done = doneThisWeek(snap);
  return header("Board", str(snap.board?.name))
    + body
    + card.footer(done ? `${done} done this week` : null, [
      filter === "ready" && list.length && card.can("message")
        ? { id: "claim", label: "Claim", primary: true, needsSelection: true, run: claim }
        : null,
      openBoard(),
    ]);
}

async function claim(): Promise<void> {
  if (!card.selected) return;
  await card.say(`Claim board task ${card.selected} for 15 minutes.`);
}

function openBoard() {
  const url = card.page("/work/board");
  return card.linkable(url) ? { id: "open", label: "Open board", run: () => openCardLink(card, url) } : null;
}

document.addEventListener("click", (event) => {
  const tab = (event.target as HTMLElement | null)?.closest<HTMLElement>("[data-filter]");
  if (tab?.dataset.filter) void show(tab.dataset.filter as Filter);
});

card.start({
  result: (result: CallToolResult) => {
    if (result.isError) {
      failure = { text: resultText(result, 240) || "Scout did not answer.", down: runtimeUnavailable(result) };
      card.render();
      return;
    }
    failure = null;
    snap = (result.structuredContent ?? {}) as Snapshot;
    const counts = snap.filterCounts;
    filter = snap.filter ?? null;
    if (counts && !snap.filter && card.can("tools")) {
      // The overview read carries every open card; the first filter with cards is fetched to match its tab.
      void show(counts.ready ? "ready" : counts.blocked ? "blocked" : counts.claimed ? "claimed" : "ready");
      return;
    }
    card.render();
  },
});
