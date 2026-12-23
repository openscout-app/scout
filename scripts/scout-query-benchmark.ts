#!/usr/bin/env bun
import {
  formatScoutQueryBenchmarkReport,
  runScoutQueryBenchmark,
} from "../packages/cli/src/evals/query-benchmark.ts";

const args = new Set(process.argv.slice(2));
const mode = args.has("--live") ? "live" : "fixture";
const json = args.has("--json");
const enforce = args.has("--enforce");

const report = await runScoutQueryBenchmark({ mode });

if (json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(formatScoutQueryBenchmarkReport(report));
}

if (enforce && report.killCriterion.verdict === "delete") {
  process.exit(1);
}
