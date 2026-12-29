/**
 * The plan as a table with its order drawn beside it. Rows are in the order they run, so only what breaks that order is
 * marked: a stage that can send work back, stages that start together, a host that is not this one.
 */
import { ARROW, CHEV, coin, ctrl } from "./ledger-view.ts";
import {
  drawable, headWord, isAway, listed, namesOf, noteWords, nounOf, orderWords, placeWords, railAt, sentBack, standingOf, stateWords,
  type Ink, type Live, type Phase, type Plan, type Stage,
} from "./plan.ts";
import { esc, harnessKey, harnessName, scoutMark } from "./ui-kit.ts";

/** A longer plan shows this many stages and says how many there are. */
export const STAGE_CAP = 8;

export type PlanView = {
  plan: Plan;
  live: Live;
  /** The number of the open stage; 0 when none is. */
  open: number;
  /** Every stage is listed, not only the first ones. */
  all: boolean;
  /** This host lets a card speak in the chat. */
  canStart: boolean;
  asked: "sent" | "refused" | null;
  web: boolean;
  build?: string | null;
};

const MARKS: Record<Phase, "starting" | "working" | "done" | "failed"> = { planned: "starting", working: "working", review: "starting", done: "done", failed: "failed" };
const RETURN = `<svg class="p-return" viewBox="0 0 10 10" aria-hidden="true"><path d="M4 1.5 1.5 4 4 6.5M1.8 4h4.7a2 2 0 0 1 2 2v2.5"/></svg>`;
/** The rest of a cell's tag and its text, whole in a tooltip because the cell may cut it. */
const full = (text: string) => ` title="${esc(text)}">${esc(text)}`;
const on = (ink: Ink) => (ink ? " data-on" : "");

function rail(plan: Plan, live: Live, n: number): string {
  const { into, out, bus } = railAt(plan, live, n);
  const line = (cls: string, ink: Ink) => (ink === null ? "" : `<i class="${cls}"${bus ? ` data-kind="${bus.kind}"` : ""}${on(ink)}></i>`);
  return `<span class="p-rail" aria-hidden="true">${line("p-into", into)}${line("p-out", out)}`
    + (bus ? line("p-up", bus.up) + line("p-down", bus.down) + line("p-tap", bus.tap) + (bus.end ? `<svg class="p-tip"${on(bus.tap)} viewBox="0 0 6 8"><path d="M0 0 6 4 0 8Z"/></svg>` : "") : "")
    + "</span>";
}

/** The whole scope, where the row sits in the plan or what it last said, and what the runtime will be given. */
function detail({ plan, live, web, build }: PlanView, stage: Stage): string {
  const said = live.notes[stage.n - 1];
  const key = harnessKey(stage.harness), harness = key ? harnessName(key) : stage.harness, model = stage.model ?? stage.target;
  const facts = [...new Set([harness, model, stage.effort && !model.endsWith(stage.effort) ? stage.effort : null, placeWords(stage, plan)])].filter(Boolean);
  const scope = stage.owns ?? plan.brief;
  return `<div class="p-detail">${stage.title && stage.title !== stage.name && stage.title !== scope ? `<p>${esc(stage.title)}</p>` : ""}${scope ? `<p class="p-scope">${esc(scope)}</p>` : ""}`
    + (said ? `<p class="p-dim p-said"${full(said)}</p>` : `<p class="p-dim">${esc(orderWords(plan, stage))}${stage.branch ? ` Works on <code>${esc(stage.branch)}</code>.` : ""}</p>`)
    + `<footer><span>${esc(facts.join(" · "))}${stage.workId ? ` · <code>${esc(stage.workId)}</code>` : ""}${build ? ` · ${esc(build)}` : ""}</span>`
    + (stage.workId && web ? ctrl(`open:${stage.workId}`, `Open work: ${stage.name}`, "l-link l-main", `Open ${ARROW}`) : "") + "</footer></div>";
}

function row(v: PlanView, stage: Stage, drawn: boolean): string {
  const { plan, live } = v, { n } = stage;
  const phase = live.phases[n - 1]!, open = v.open === n, words = stateWords(plan, stage, live);
  const mark = coin({ harness: stage.harness ?? stage.target, name: null, mark: MARKS[phase] });
  const place = placeWords(stage, plan);
  const label = [`${n}. ${stage.name}`, stage.target, place, words].filter(Boolean).join(", ");
  const back = !drawn && stage.backTo.length
    ? `<small class="p-back"${sentBack(plan, live)?.from === n ? " data-on" : ""} title="${esc(`Can send work back to ${namesOf(plan, stage.backTo)}`)}">${RETURN}to ${listed(stage.backTo)}</small>` : "";
  return `<li class="p-item${drawn ? "" : " p-lined"} m-${MARKS[phase]}" data-phase="${phase}"${open ? " data-open" : ""}${n > 1 && n <= plan.shared ? " data-merged" : ""} style="grid-row:${n + 1}">${drawn ? rail(plan, live, n) : ""}`
    + `<div class="p-row">${drawn ? `<span class="p-node">${mark}</span>` : `<span class="p-n">${n}</span>`}`
    + `<span class="p-name">${ctrl(`row:${n}`, label, "p-hit", esc(stage.name), ` aria-expanded="${open}" title="${esc(stage.name)}"`)}${back}</span>`
    + `<span class="p-target">${drawn ? "" : mark}<span${full(stage.target)}</span></span><span class="p-host"${isAway(stage, plan) ? " data-away" : ""}${full(place)}</span><span class="p-owns"${full(stage.owns ?? "")}</span>`
    + `<span class="p-state">${esc(words)}</span>${CHEV}</div>${open ? detail(v, stage) : ""}</li>`;
}

export function planHtml(v: PlanView): string {
  const { plan, live } = v, drawn = drawable(plan), standing = standingOf(live), started = standing !== "planned";
  const long = plan.stages.length > STAGE_CAP;
  const shown = long && !v.all ? plan.stages.slice(0, STAGE_CAP) : plan.stages;
  const shared = Math.min(plan.shared, shown.length);
  const owned = Boolean(shared) || plan.stages.some((stage) => stage.owns);
  const labels = [["p-name", "Stage"], ["p-target", "Target"], ["p-host", plan.place ?? ""], ["p-owns", owned ? "What it owns" : ""], ["p-state", started ? "State" : drawn ? "" : "Starts"]];
  const fold = v.all ? "Show fewer" : `Show all ${plan.stages.length} ${nounOf(plan)}s`;
  const covered = v.open && v.open <= shared;
  const note = !started && v.asked ? (v.asked === "sent" ? "Asked in the chat to start it." : "This chat did not take the message.") : noteWords(plan, live);
  return `<section class="plan" data-standing="${standing}" aria-label="${esc(`Scout plan: ${plan.title}`)}">`
    + `<header class="p-head">${scoutMark()}<b>${headWord(plan, live)}</b><span${full(plan.title)}</span>${plan.source === "board" && v.web ? ctrl(`open:${plan.id}`, `Open plan: ${plan.title}`, "l-link", `Open ${ARROW}`) : ""}</header>`
    + `<ul class="p-rows${drawn && !started ? " p-quiet" : ""}"${drawn ? " data-rail" : ""}><li class="p-labels" aria-hidden="true"><span></span>${labels.map(([cls, text]) => `<span class="${cls}">${text}</span>`).join("")}</li>`
    + shown.map((stage) => row(v, stage, drawn)).join("")
    + (shared ? `<li class="p-brief"${covered ? " data-off" : ""} style="grid-row:2/span ${shared};--span:${shared}"><span><b>${plan.mode === "relay" ? "One brief, handed down the line." : "The same brief."}</b> ${esc(plan.brief ?? "")}</span></li>` : "")
    + "</ul>"
    + (long ? ctrl(v.all ? "less" : "more", fold, `l-more p-more${v.all ? " l-less" : ""}`, `${fold} ${CHEV}`) : "")
    + `<footer class="p-foot"><span role="status">${esc(note)}</span>${v.canStart && !started && v.asked !== "sent" ? ctrl("start", `Start ${plan.title}`, "c-btn pri", "Start") : ""}</footer></section>`;
}
