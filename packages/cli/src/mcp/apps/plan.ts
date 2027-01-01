/**
 * One swarm plan, whichever tool it came from. `board_plan` puts it on Scout's board; `work_start` with `dryRun` only
 * previews it. The rows, their order and their words come from the tool's result and never change. Only where each stage
 * stands does, so a live card keeps its shape.
 */
import { harnessKey, harnessName, str } from "./ui-kit.ts";

export type Stage = {
  /** 1-based, in the order the stages can run. */
  n: number;
  id: string;
  name: string;
  /** The task's own title, when the row is named after its stage. */
  title: string | null;
  harness: string | null;
  target: string;
  model: string | null;
  effort: string | null;
  host: string | null;
  /** What it owns, as far as the tool says. */
  owns: string | null;
  branch: string | null;
  workId: string | null;
  /** The stages it starts after, and those it can send work back to. */
  after: number[];
  backTo: number[];
  /** It also waits for work outside this plan. */
  outside: boolean;
};

export type Plan = {
  /** `board` is on Scout's board, `dry-run` exists only in this chat, `run` is saved with nothing sent yet. */
  source: "board" | "dry-run" | "run";
  id: string;
  mode: string;
  title: string;
  brief: string | null;
  /** What the third column holds. A lane that names no known host is only a lane. */
  place: "Host" | "Lane" | null;
  /** The host this chat runs on, as the plan spells it. Null means a stage without a host runs here. */
  home: string | null;
  stages: Stage[];
  /** How many stages, from the first, share the brief instead of owning a part of it. */
  shared: number;
};

export type Phase = "planned" | "working" | "review" | "done" | "failed";
export type Live = {
  phases: Phase[];
  /** The latest checkpoint of each stage. */
  notes: Array<string | null>;
  /** False when the card cannot read the runtime, so it stops saying that nothing started. */
  known: boolean;
};
export type Standing = Phase | "between";

type Raw = Record<string, unknown>;
const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

/** A model by its name, and the effort its id carries: `gemini-4-neon-high` is Gemini 4 Neon, high. */
export function modelWords(id: string): { name: string; effort: string | null } {
  const [, base = id, effort = null] = /^(.*?)-(minimal|low|medium|high|xhigh|max)$/.exec(id) ?? [];
  const name = base.slice(base.lastIndexOf("/") + 1).replace(/^claude-|-\d{8}$/g, "").replace(/(\d+)-(\d{1,2})(?=-|$)/, "$1.$2");
  return { name: name.split("-").map(capital).join(" ").replace(/^Gpt /, "GPT-"), effort };
}

/** Who does a stage: the model when it is known, else the profile, the harness or the agent. */
function targetOf(raw: Raw): Pick<Stage, "harness" | "model" | "target" | "effort"> {
  const harness = str(raw.harness), profile = str(raw.profile), model = str(raw.resolvedModel) ?? str(raw.model);
  const words = model ? modelWords(model) : null;
  return {
    harness, model, effort: str(raw.reasoningEffort) ?? words?.effort ?? null,
    target: words?.name ?? (profile ? capital(profile) : harness ? harnessName(harnessKey(harness) ?? capital(harness)) : str(raw.agentTarget) ?? "Any agent"),
  };
}

type Draft = Omit<Stage, "n" | "after" | "backTo"> & { after: string[]; backTo: string[] };

/** Rows go in the order they can run: each stage below everything it waits for, otherwise as the plan lists them. */
function numbered(drafts: Draft[]): Stage[] {
  const left = [...drafts];
  const numbers = new Map<string, number>();
  const rows: Draft[] = [];
  while (left.length) {
    const free = left.findIndex((draft) => draft.after.every((id) => numbers.has(id)));
    const [next] = left.splice(Math.max(free, 0), 1);
    rows.push(next);
    numbers.set(next.id, rows.length);
  }
  const toNumbers = (ids: string[]) => [...new Set(ids.map((id) => numbers.get(id)).filter(n => n !== undefined))].sort((a, b) => a - b);
  return rows.map((draft, i) => ({ ...draft, n: i + 1, after: toNumbers(draft.after), backTo: toNumbers(draft.backTo) }));
}

function fromBoardPlan(raw: Raw, rootWorkId: string): Plan {
  const tasks = (raw.tasks as Raw[]).filter((task): task is Raw & { workId: string } => Boolean(str(task?.workId)));
  const known = new Set(tasks.map((task) => task.workId));
  // The runtime names the needs that close a cycle, as `need->task`. They are loops, not order.
  const loops = new Set(list(raw.backEdges));
  const back = new Map<string, string[]>(tasks.map((task) => [task.workId, list(task.feedsBackTo).filter((id) => known.has(id) && id !== task.workId)]));
  for (const task of tasks) {
    for (const need of list(task.needs)) if (loops.has(`${need}->${task.workId}`)) back.get(need)?.push(task.workId);
  }
  const stageNames = tasks.map((task) => str(task.stage));
  // One lane that names no known host makes the column lanes: a row must not claim to run on a host that does not exist.
  const hosts = tasks.some((task) => str(task.host)) && tasks.every((task) => str(task.host) || !str(task.lane));
  const drafts = tasks.map((task, i): Draft => {
    // Several tasks can share one stage. Only a name of its own can stand for a row.
    const stage = stageNames.filter((name) => name === stageNames[i]).length === 1 ? stageNames[i] : null;
    const title = str(task.title) ?? str(task.key) ?? "Task";
    const needs = list(task.needs).filter((id) => id !== task.workId && !loops.has(`${id}->${task.workId}`));
    return {
      ...targetOf(task), id: task.workId, workId: task.workId, name: stage ?? title, title: stage && title, host: str(hosts ? task.host : task.lane),
      owns: str(task.summary) ?? (stage && title), branch: null,
      after: needs.filter((id) => known.has(id)), backTo: back.get(task.workId) ?? [], outside: needs.some((id) => !known.has(id)),
    };
  });
  return {
    source: "board", id: rootWorkId, mode: "board", title: str(raw.title) ?? "Plan", brief: str(raw.summary),
    place: hosts ? "Host" : drafts.some((draft) => draft.host) ? "Lane" : null, home: str(raw.localHost),
    stages: numbered(drafts), shared: 0,
  };
}

/** What the runtime asks of the agent that comes last. The result does not say it, so the card does. */
const LAST: Record<string, { name: string; owns: string }> = {
  bakeoff: { name: "Judge", owns: "Compares the branches side by side and names one winner." },
  panel: { name: "Synthesis", owns: "Reads every answer, keeps real disagreements, recommends a next step." },
  pool: { name: "Synthesis", owns: "Reads every result and writes them up as one." },
};
const UNNAMED: Record<string, string> = { bakeoff: "Contender", relay: "Stage", pool: "Item", sweep: "Page" };

/** `layout:claude/…` was named by whoever asked, and a role has a name. `claude/…` gets the word its mode uses. */
function workerName(worker: Raw, mode: string, i: number): string {
  if (worker.stageRole === "synthesizer") return (LAST[mode] ?? LAST.panel).name;
  if (worker.stageRole === "page") return str(worker.label) ?? `Page ${i + 1}`;
  const label = str(worker.label) ?? "";
  const named = worker.stageRole !== "item" && label && (str(worker.role) === label || String(worker.raw ?? "").startsWith(`${label}:`));
  return named ? capital(label.replace(/[-_]+/g, " ").replace(/([a-z])(\d+)$/, "$1 $2")) : `${UNNAMED[mode] ?? "Worker"} ${i + 1}`;
}

function fromWorkStart(raw: Raw): Plan {
  const mode = str(raw.mode) ?? "panel";
  const workers = raw.workers as Raw[];
  const all = raw.synthesizer ? [...workers, raw.synthesizer as Raw] : workers;
  const brief = str(raw.brief);
  // One worker needs no merged cell: it owns the brief.
  const shared = workers.length > 1 && !workers.some((worker) => str(worker.item) || worker.stageRole === "page") ? workers.length : 0;
  const first = workers.findIndex((worker) => worker.stageIndex === 0);
  const id = (i: number) => String(i + 1);
  const drafts = all.map((worker, i): Draft => {
    const last = i >= workers.length;
    return {
      ...targetOf(worker), id: id(i), name: workerName(worker, mode, i), title: null, host: str(worker.host),
      owns: last ? (LAST[mode] ?? LAST.panel).owns : str(worker.item) ?? (shared || worker.stageRole === "page" ? null : brief),
      branch: str(worker.branchName), workId: str(worker.workId),
      after: last ? workers.map((_, at) => id(at)) : mode === "relay" && i ? [id(i - 1)] : mode === "sweep" && worker.stageIndex === 1 && first >= 0 ? [id(first)] : [],
      backTo: [], outside: false,
    };
  });
  return {
    source: raw.dryRun === true ? "dry-run" : "run", id: str(raw.workId) ?? "", mode, title: str(raw.title) ?? "Plan", brief, place: "Host", home: null,
    stages: numbered(drafts), shared,
  };
}

/** The plan a tool result holds, or null when the result is work that was sent. */
export function planOf(result: unknown): Plan | null {
  const raw = (result && typeof result === "object" ? result : {}) as Raw;
  if (typeof raw.rootWorkId === "string" && raw.rootWorkId.trim() && Array.isArray(raw.tasks) && raw.tasks.length) return fromBoardPlan(raw, raw.rootWorkId);
  // A saved run whose first ask went out is work the ledger can follow.
  if ((raw.dryRun === true || (raw.state === "planned" && !str(raw.flightId))) && Array.isArray(raw.workers) && raw.workers.length) return fromWorkStart(raw);
  return null;
}

/* ── where it stands ── */

const PHASES: Record<string, Phase> = { claimed: "working", review: "review", completed: "done", failed: "failed" };

/** Where each stage stands, from the tasks of a `board_plan` result or of a refresh. A task they leave out keeps its place. */
export function liveOf(plan: Plan, tasks: unknown, before?: Live): Live {
  const byId = new Map((Array.isArray(tasks) ? tasks as Raw[] : []).map((task) => [task?.workId, task]));
  const current = plan.stages.map(stage => byId.get(stage.workId));
  return {
    phases: current.map((task, i) => (task ? PHASES[String(task.readiness)] ?? "planned" : before?.phases[i] ?? "planned")),
    // A result's `summary` is the scope. Only a refresh carries the latest checkpoint there.
    notes: current.map((task, i) => (before && task ? str(task.summary) : before?.notes[i] ?? null)),
    known: true,
  };
}

export function standingOf({ phases }: Live): Standing {
  for (const phase of ["planned", "done"] as const) if (phases.every((entry) => entry === phase)) return phase;
  for (const phase of ["working", "failed", "review"] as const) if (phases.includes(phase)) return phase;
  return "between";
}

/** A stage in review that reopened an earlier one: the loop the rail lights. */
export function sentBack(plan: Plan, { phases }: Live): { from: number; to: number } | null {
  const under = (n: number, target: number, seen = new Set<number>()): boolean => !seen.has(n) && Boolean(seen.add(n))
    && plan.stages[n - 1].after.some((at) => at === target || under(at, target, seen));
  for (const { n, backTo } of plan.stages) {
    if (phases[n - 1] !== "review") continue;
    // It could only start once that stage was done, so an unfinished one was reopened.
    const to = backTo.find((at) => (phases[at - 1] === "planned" || phases[at - 1] === "working") && under(n, at));
    if (to) return { from: n, to };
  }
  return null;
}

/* ── words ── */

const joined = (words: Array<string | number>) => (words.length < 2 ? String(words[0] ?? "") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`);
export const namesOf = (plan: Plan, numbers: number[]) => joined(numbers.map((n) => plan.stages[n - 1].name));

/** `1`, `1 and 2`, `1–3`. */
export const listed = (numbers: number[]) => (numbers.length > 2 && numbers[numbers.length - 1] - numbers[0] === numbers.length - 1 ? `${numbers[0]}–${numbers.at(-1)}` : joined(numbers));

const isStarter = (stage: Stage) => !stage.after.length && !stage.outside;
const isReady = (stage: Stage, live: Live) => live.phases[stage.n - 1] === "planned" && !stage.outside && stage.after.every((n) => live.phases[n - 1] === "done");

const WORDS: Record<string, string> = { working: "Working", review: "In review", done: "Done", failed: "Failed", between: "In progress" };

/** When a stage starts, then how it stands: one column for the whole life of the plan. */
export function stateWords(plan: Plan, stage: Stage, live: Live): string {
  const phase = live.phases[stage.n - 1];
  if (phase !== "planned") return WORDS[phase];
  if (standingOf(live) !== "planned" && isReady(stage, live)) return "Ready";
  if (stage.after.length) return `After ${listed(stage.after)}`;
  if (stage.outside) return "Waits";
  return plan.stages.filter(isStarter).length > 1 ? "At once" : "First";
}

export function headWord(plan: Plan, live: Live): string {
  const standing = standingOf(live);
  if (standing === "planned") return plan.source === "dry-run" ? "Preview" : "Planned";
  return WORDS[standing];
}

const count = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;
const NOUNS: Record<string, string> = { board: "stage", relay: "stage", pool: "item", sweep: "page" };
export const nounOf = (plan: Plan) => NOUNS[plan.mode] ?? "agent";
export const isAway = (stage: Stage, plan: Plan) => plan.place === "Host" && stage.host !== null && stage.host !== plan.home;
export const placeWords = (stage: Stage, plan: Plan) => stage.host ?? (plan.source !== "board" ? "this host" : plan.place === "Host" ? "any host" : "");

function sizeWords(plan: Plan): string {
  // A pool counts its items, not the agent that writes them up.
  const members = plan.stages.filter((stage) => plan.mode !== "pool" || !stage.after.length).length;
  const places = new Set(plan.stages.map((stage) => stage.host ?? (plan.source === "board" ? null : "here")).filter(Boolean)).size;
  const branches = plan.stages.filter((stage) => stage.branch).length;
  return count(members, nounOf(plan)) + (places > 1 ? (plan.place === "Lane" ? ` in ${places} lanes` : ` on ${places} hosts`) : "")
    + (branches ? `, ${branches} branch${branches > 1 ? "es" : ""}` : "") + ".";
}

/** The line under the table. Before a start it says what exists; after it, how far along it is. */
export function noteWords(plan: Plan, live: Live): string {
  const standing = standingOf(live);
  if (standing === "planned") {
    return `${sizeWords(plan)} ${plan.source === "dry-run" ? "Nothing saved or started." : plan.source === "run" ? "Not started." : live.known ? "On the board, not started." : "On the board."}`;
  }
  const back = sentBack(plan, live);
  const failed = plan.stages.filter((stage) => live.phases[stage.n - 1] === "failed").map((stage) => stage.n);
  const ready = standing === "between" ? plan.stages.find((stage) => isReady(stage, live)) : undefined;
  const next = failed.length ? ` ${namesOf(plan, failed)} failed.`
    : back ? ` ${namesOf(plan, [back.from])} sent it back to ${namesOf(plan, [back.to])}.`
    : ready ? ` ${ready.name} is ready to start.` : "";
  return `${live.phases.filter((phase) => phase === "done").length} of ${plan.stages.length} done.${next}`;
}

/** What the opened row says about its place in the plan. */
export function orderWords(plan: Plan, stage: Stage): string {
  const outside = "work outside this plan";
  const start = stage.after.length ? `Starts after ${namesOf(plan, stage.after)}${stage.outside ? ` and ${outside}` : ""}.`
    : stage.outside ? `Waits for ${outside}.`
    : plan.stages.filter(isStarter).length > 1 ? "Starts at once, on its own." : "Starts first.";
  return start + (stage.backTo.length ? ` Can send work back to ${namesOf(plan, stage.backTo)}.` : "");
}

/* ── the rail ── */

/** A line that is lit, one that is not, or null for no line. */
export type Ink = boolean | null;
export type RailCell = { into: Ink; out: Ink; bus: { kind: "join" | "loop"; up: Ink; down: Ink; tap: Ink; end: boolean } | null };

/**
 * One rail can draw a chain, stages that one other stage waits for, and loops back to a single stage. A board plan may be
 * any graph, so anything else is left to the table's words, which are true of every plan.
 */
export function drawable(plan: Plan): boolean {
  const joins = plan.stages.filter((stage) => stage.after.length > 1);
  const back = new Set(plan.stages.flatMap((stage) => stage.backTo));
  if (joins.length > 1 || back.size > 1 || (joins.length && back.size)) return false;
  const sources = new Set(joins.flatMap((stage) => stage.after));
  return plan.stages.every((stage) => !stage.outside && [...stage.after, ...stage.backTo].every((n) => n < stage.n)
    && (stage.after.length > 1 || (stage.after.length ? stage.after[0] === stage.n - 1 : stage.n === 1 || sources.has(stage.n))));
}

/** What the rail draws beside one row: the chain from coin to coin, and on its left the bus of a join or a loop. */
export function railAt(plan: Plan, live: Live, n: number): RailCell {
  const { stages } = plan;
  const done = (at: number) => live.phases[at - 1] === "done";
  const chain = (at: number): Ink => (stages[at]?.after.length === 1 && stages[at].after[0] === at ? done(at) : null);
  const cell: RailCell = { into: chain(n - 1), out: chain(n), bus: null };
  const join = stages.find((stage) => stage.after.length > 1);
  const loops = stages.filter((stage) => stage.backTo.length);
  const from = join?.after ?? loops.map((stage) => stage.n), to = join?.n ?? loops[0]?.backTo[0];
  if (to === undefined || n < Math.min(...from, to) || n > Math.max(...from, to)) return cell;
  // A join is lit from each finished source down. A loop is lit from the stage that sent work back, up to where it went.
  const back = join ? null : sentBack(plan, live);
  const lit = (above: number) => (join ? from.some((at) => at <= above && done(at)) : back !== null && above < back.from);
  const tap = join ? (n === to ? from.every(done) : done(n)) : back !== null && (n === back.from || n === to);
  cell.bus = {
    kind: join ? "join" : "loop",
    up: n > Math.min(...from, to) ? lit(n - 1) : null,
    down: n < Math.max(...from, to) ? lit(n) : null,
    tap: from.includes(n) || n === to ? tap : null,
    end: n === to,
  };
  return cell;
}
