/**
 * The Overview card (`ui://scout/artifacts.html`), shown by `artifact_view`
 * and by Antigravity's Scout panel entry points.
 *
 * It answers "what's going on in Scout" with four counts and the three latest
 * items, then hands off to Scout.
 */
import type { CallToolResult } from "./host-bridge.ts";
import { Card, age, clock, empty, esc, group, header, resultText, rows, runtimeUnavailable, skeleton, type Row, type Tone } from "./card.ts";

type Attention = { needsYou: number | null; working: number | null; decisions: number | null };
type Show = { id: string; title?: string; caption?: string; url?: string; createdAt?: number; author?: string };
type Flight = {
  id: string;
  phase?: string;
  terminal?: boolean;
  title?: string;
  prompt?: string;
  targetAgentId?: string;
  harness?: string;
  host?: string;
  startedAt?: number;
  completedAt?: number;
  workUrl?: string;
  followUrl?: string;
};
type Overview = {
  generatedAt?: number;
  counts?: { shows?: number; flights?: number; activeFlights?: number };
  attention?: Attention | null;
  shows?: Show[];
  flights?: Flight[];
};

let data: Overview | null = null;
let failure: { text: string; down: boolean } | null = null;

const card = new Card("Overview", draw);

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function phaseTone(phase: string | undefined): Tone {
  if (phase === "waiting") return "need";
  if (phase === "queued" || phase === "waking" || phase === "running") return "work";
  if (phase === "failed") return "bad";
  return "done";
}

function stat(label: string, value: number | null | undefined, need = false): string {
  const shown = typeof value === "number" ? String(value) : "–";
  return `<div class="c-stat${need && typeof value === "number" && value > 0 ? " need" : ""}"><b>${esc(shown)}</b><span>${esc(label)}</span></div>`;
}

function latest(d: Overview): Row[] {
  const items: Array<{ at: number; row: Row }> = [];
  for (const f of d.flights ?? []) {
    const at = f.completedAt ?? f.startedAt ?? 0;
    items.push({
      at,
      row: {
        tone: phaseTone(f.phase),
        title: str(f.title) ?? str(f.prompt) ?? "Ask",
        meta: ["Ask", str(f.targetAgentId) ?? str(f.harness), str(f.host), str(f.phase)],
        age: age(at),
      },
    });
  }
  for (const s of d.shows ?? []) {
    items.push({
      at: s.createdAt ?? 0,
      row: { tone: "done", title: str(s.title) ?? str(s.caption) ?? "Preview", meta: ["Preview", str(s.author)], age: age(s.createdAt) },
    });
  }
  return items.sort((a, b) => b.at - a.at).slice(0, 3).map((item) => item.row);
}

function draw(): string {
  if (failure) {
    if (failure.down) return card.noRuntime("The overview");
    return header("Scout") + empty("Scout could not read this.", failure.text)
      + card.footer(null, [openScout()]);
  }
  if (!data) return header("Scout", "this machine", "reading…") + skeleton(3);
  const a = data.attention;
  const stats = `<div class="c-stats">${stat("Needs you", a?.needsYou, true)}${stat("Working", a?.working)}${stat("Decisions", a?.decisions, true)}${stat("Previews", data.counts?.shows ?? data.shows?.length ?? 0)}</div>`;
  const recent = latest(data);
  const body = recent.length
    ? group("Latest") + rows(recent)
    : empty("Nothing new.", "No recent asks or previews.");
  const active = data.counts?.activeFlights ?? 0;
  return header("Scout", "this machine", clock(data.generatedAt))
    + stats
    + body
    + card.footer(active ? `${active} ask${active === 1 ? "" : "s"} running` : null, [
      card.can("message") ? { id: "radar", label: "Open Radar", run: () => card.say("Show my Scout radar.") } : null,
      openScout(),
    ]);
}

function openScout() {
  const url = card.page("/");
  return card.linkable(url) ? { id: "open", label: "Open Scout", primary: true, run: () => card.open(url) } : null;
}

card.start({
  result: (result: CallToolResult) => {
    if (result.isError) {
      failure = { text: resultText(result, 240) || "Scout did not answer.", down: runtimeUnavailable(result) };
    } else {
      failure = null;
      data = (result.structuredContent ?? {}) as Overview;
    }
    card.render();
  },
});
