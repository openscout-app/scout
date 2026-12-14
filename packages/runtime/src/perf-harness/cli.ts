import { parseArgs } from "node:util";
import { join, resolve } from "node:path";
import { profiles, run } from "./run.js";
import { regressions, type Metrics } from "./score.js";

const options = {
  profile: { type: "string" },
  duration: { type: "string" },
  writers: { type: "string" },
  readers: { type: "string" },
  subscribers: { type: "string" },
  slow: { type: "string" },
  kills: { type: "string" },
  target: { type: "string" },
  save: { type: "string" },
  compare: { type: "string" },
} as const;
const args = process.argv.slice(2);
const { values } = parseArgs({ args: args[0] === "--" ? args.slice(1) : args, options });
const profile = values.profile ?? "smoke";
if (!Object.hasOwn(profiles, profile)) throw new Error("Unknown profile");
const config = { ...profiles[profile as keyof typeof profiles] };
for (const key of Object.keys(config) as (keyof typeof config)[])
  if (values[key] !== undefined) config[key] = Number(values[key]);
const base: Metrics | undefined = values.compare ? await Bun.file(values.compare).json() : undefined;
function resolveTargetOption(raw: string | undefined): { module?: string; targetName?: string } {
  if (!raw || raw === "broker") return { module: undefined, targetName: "broker" };
  if (raw === "spine") return { module: join(import.meta.dir, "spine-target.ts"), targetName: "spine" };
  return { module: resolve(raw), targetName: "kernel" };
}

async function execute() {
  const controller = new AbortController();
  const interrupt = () => controller.abort(130);
  const terminate = () => controller.abort(143);
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  const target = resolveTargetOption(values.target);
  try {
    const result = await run(
      { ...config, ...target },
      Math.random,
      controller.signal,
    );
    controller.signal.throwIfAborted();
    return result;
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    // run() has now reaped its child and removed the temporary state.
    process.exit(controller.signal.reason);
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
}
const score = await execute();
const failures = regressions(score, base);
const json = JSON.stringify({ ...score, failures }, null, 2);
if (values.save) await Bun.write(values.save, json + "\n");
console.log(json);
console.error("op             n     p50     p95     p99    base p99 (ms)");
for (const [op, h] of Object.entries(score.latency)) {
  console.error(
    op.padEnd(10),
    String(h.n).padStart(5),
    ...[h.p50, h.p95, h.p99, base?.latency[op]?.p99].map((v) => (v?.toFixed(2) ?? "-").padStart(7)),
  );
}
if (failures.length) {
  console.error(failures.join(", "));
  process.exitCode = 1;
}
for (const key of ["peakRss", "rssMBMin", "maxBytes", "lost", "divergent"] as const) {
  console.error(key.padEnd(14), score[key].toFixed(2).padStart(14), " base:", base?.[key]?.toFixed(2) ?? "-");
}
console.error(
  "SSE:",
  score.streams.events,
  "events,",
  score.streams.shed,
  "observed slow closes;",
  score.restarts,
  "restarts,",
  score.acknowledged,
  "acknowledged,",
  100 * score.convergence + "% converged",
);
