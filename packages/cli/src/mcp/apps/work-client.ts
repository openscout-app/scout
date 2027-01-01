import type { WorkPayload, WorkQuery } from "@openscout/protocol";
import { Card, empty, esc, header, resultText, rows, skeleton, type Row } from "./card.ts";
import type { CallToolResult } from "./host-bridge.ts";

const groups = ["yours", "working", "blocked", "done"] as const;
const lenses = ["list", "map", "flights"] as const;
const labels = { yours: "Yours", working: "Working", blocked: "Blocked", done: "Done" };
const tones = { yours: "need", working: "work", blocked: "bad", done: "done" } as const;

function pane(page: WorkPayload): Row[] {
  if (page.lens === "flights") return page.items.map(f => ({
    title: f.flightId, meta: [f.state, f.reach, f.executionMode], age: "Run " + f.generation,
    detail: f.hops.map(h => (h.submission ?? h.status) + " · " + h.attempts + " attempts").join(" → "),
  }));
  const names = new Map(page.lens === "map" ? page.items.map(n => [n.item.ref, n.item.title]) : []);
  return page.items.map(node => {
    const item = "item" in node ? node.item : node;
    const links = "edges" in node && node.edges.map(e => {
      const kind = e.kind === "parent" ? "Part of" : e.kind === "feedsBackTo" ? "Feedback to" : "Needs";
      return kind + " " + (names.get(e.target) ?? "another page") + (e.loop ? " (loop)" : "");
    }).join(" · ");
    return { title: item.title, tone: tones[item.group], age: labels[item.group],
      meta: [item.state ?? item.sourceState, item.ownerId, item.rollup && item.rollup.childCount + " children"],
      detail: links || item.waitingOn?.label };
  });
}

function mountWorkView() {
  let query: WorkQuery | undefined;
  let page: WorkPayload | undefined;
  let fallback = "";
  let busy = false;
  let generation = 0;
  const card = new Card("Work", () => {
    if (!page) return fallback ? empty(fallback) + card.footer(null, [
      query && card.can("tools") && { id: "retry", label: "Retry", disabled: busy, run: () => refresh() },
    ]) : skeleton(4);
    if (page.surface === "digest") return `<div class="c-note">${esc(fallback)}</div>`;
    const tools = card.can("tools");
    const { lens, counts } = page;
    const inline = page.surface === "inline";
    const tabs = !inline && tools ? '<div class="c-tabs" role="group" aria-label="Work lens">'
      + lenses.map(l => `<button class="c-tab" data-lens="${l}" aria-pressed="${l === lens}">${l[0].toUpperCase() + l.slice(1)}</button>`).join("") + "</div>" : "";
    const entries = inline ? groups.map(g => ({ title: labels[g], tone: tones[g], age: String(counts[g]) })) : pane(page);
    const next = page.next;
    return header("Work", page.partial ? "Partial" : null) + tabs + (entries.length ? rows(entries) : empty("No matching work."))
      + card.footer(busy ? "Loading…" : inline ? null : fallback, [
        tools && { id: "refresh", label: "Refresh", disabled: busy, run: () => refresh() },
        tools && inline ? { id: "pane", label: "List", disabled: busy, run: () => refresh("list") }
          : tools && next ? { id: "next", label: "Next", disabled: busy, run: () => refresh(undefined, next) } : null,
      ]);
  });
  function receive(result: CallToolResult) {
    generation++;
    busy = false;
    const data = result.structuredContent;
    page = !result.isError && data?.schema === "scout.work/v1" ? data as WorkPayload : undefined;
    fallback = resultText(result, 240) || "Work is unavailable.";
    card.render();
  }
  async function refresh(lens?: WorkQuery["lens"], before?: string) {
    if (!query || busy || !card.can("tools")) return;
    const ticket = ++generation;
    busy = true;
    card.render();
    const args = { ...query, surface: lens ? "pane" : page?.surface ?? query.surface,
      lens: lens ?? page?.lens ?? query.lens, before };
    try {
      const result = await card.call({ name: "scout_work_snapshot", arguments: args });
      if (generation === ticket) receive(result);
    } catch {
      if (generation === ticket) receive({ isError: true, content: [] });
    }
  }
  document.addEventListener("click", event => {
    const lens = (event.target as HTMLElement).closest<HTMLElement>("[data-lens]")?.dataset.lens;
    if (lens && lenses.some(l => l === lens)) void refresh(lens as WorkQuery["lens"]);
  });
  document.addEventListener("visibilitychange", () => { if (!document.hidden && page) void refresh(); });
  card.start({
    input: ({ arguments: args }) => {
      generation++;
      busy = false;
      query = args?.schema === "scout.work/v1" ? args as WorkQuery : undefined;
    },
    result: receive,
  });
}
mountWorkView();
