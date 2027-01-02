import type { WorkPlanResolvedWorker, WorkPlanWorkerAnswer, WorkPlanWorkerRoute } from "@openscout/protocol";
import { ScoutBrokerHttpError } from "@openscout/runtime/client";

const AVAILABILITY: Record<WorkPlanWorkerRoute["availability"], string> = {
  verified: "verified",
  not_listed: "not verified",
  not_verified: "not verified",
};

const modelOf = (model: string | null) => model ?? "account default, not pinned";

function routeFacts(route: WorkPlanWorkerRoute): Array<[string, string]> {
  const listed = route.listedAt === undefined ? "" : ` List from ${new Date(route.listedAt).toISOString().slice(0, 10)}.`;
  return [
    ["model", modelOf(route.model)],
    ["harness", route.harnessLabel ?? "not known"],
    ["account", route.account ?? "not reported"],
    ["available", `${AVAILABILITY[route.availability]}. ${route.detail}${listed}`],
    ...(route.refusal ? [["refused", `${route.refusal}. The runtime will not launch this worker.`] as [string, string]] : []),
  ];
}

/** The model, harness, account and availability under a planned worker. */
export function formatWorkerRoute(worker: WorkPlanResolvedWorker): string[] {
  return worker.route ? routeFacts(worker.route).map(([name, value]) => `     ${name.padEnd(9)} ${value}`) : [];
}

/** Routes for a list of workers. A pool repeats its workers, so each route is spelled out once. */
export function workerRouteFormatter(): (worker: WorkPlanResolvedWorker) => string[] {
  const shown = new Map<string, number>();
  return (worker) => {
    const lines = formatWorkerRoute(worker);
    const key = lines.join("\n");
    const first = shown.get(key);
    if (lines.length && first !== undefined) return [`     same route as ${first + 1}`];
    shown.set(key, worker.index);
    return lines;
  };
}

function answerText({ harness, model, sent, substituted }: WorkPlanWorkerAnswer): string {
  const on = harness ?? sent.harness;
  const where = on ? ` on ${on}` : "";
  const launched = `${modelOf(sent.model)}${sent.harness ? ` on ${sent.harness}` : ""}`;
  if (!model) return `model not reported${where}. Launched as ${launched}`;
  return `${model}${where}${substituted ? `. SUBSTITUTED: launched as ${launched}` : ""}`;
}

/** Who answered a completed worker. Before that, who is expected to. */
export function formatWorkerOutcome(worker: WorkPlanResolvedWorker): string[] {
  if (worker.answered) return [`     answered  ${answerText(worker.answered)}`];
  if (!worker.route) return [];
  const { route } = worker;
  return [`     ${worker.state === "completed" ? "planned " : "expected"}  ${modelOf(route.model)}${route.harness ? ` on ${route.harness}` : ""}`
    + (worker.state === "completed" ? ". The harness did not report who answered" : "")];
}

/** The runtime's own words for a refused plan, without the HTTP envelope around them. */
export function workStartRefusal(error: unknown): string | null {
  if (!(error instanceof ScoutBrokerHttpError) || error.status !== 400) return null;
  try {
    const body = JSON.parse(error.body) as { error?: unknown };
    return typeof body.error === "string" && body.error.trim() ? body.error : null;
  } catch {
    return null;
  }
}

/** Point one worker somewhere else: `2=codex` replaces the second worker of a plan. */
export function applyWorkerRoutes(workers: readonly string[], routes: readonly string[]): string[] {
  const next = [...workers];
  for (const route of routes) {
    const [, number, worker] = /^(\d+)=(.+)$/.exec(route.trim()) ?? [];
    if (!number || !worker?.trim()) throw new Error(`--route expects <n>=<worker>, got "${route}".`);
    if (Number(number) < 1 || Number(number) > next.length) {
      throw new Error(next.length
        ? `--route ${route} names worker ${number}, but the plan lists ${next.length}.`
        : `--route ${route} needs a worker list. Name the workers with --workers or in the spec file.`);
    }
    next[Number(number) - 1] = worker.trim();
  }
  return next;
}
