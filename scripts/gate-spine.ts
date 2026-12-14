#!/usr/bin/env bun
/**
 * Local Wave 0 benchmark and Hard Kernel invariant gate (`bun run gate:spine`).
 *
 * Usage:
 *   bun run gate:spine                       # default: --scale=100k
 *   bun run gate:spine -- --scale=smoke      # fast 10k-message smoke gate
 *   bun run gate:spine -- --scale=100k       # 100k-message torture gate (< 60s)
 *   bun run gate:spine -- --scale=1m         # 1,000,000-message soak fixture
 *   bun run gate:spine -- --scale=100k --json
 */
import {
  DEFAULT_BENCH_SEED,
  formatSpineGateReport,
  runSpineGate,
  type SpineBenchScale,
  type SpineSyncMode,
} from "../packages/runtime/src/spine/bench/index.ts";

function parseArgs(argv: readonly string[]): {
  scale: SpineBenchScale;
  seed: number;
  syncMode: SpineSyncMode;
  json: boolean;
  includeLegacyBaseline: boolean;
  keepDir: boolean;
  workDir?: string;
} {
  let scale: SpineBenchScale = "100k";
  let seed = DEFAULT_BENCH_SEED;
  let syncMode: SpineSyncMode = "NORMAL";
  let json = false;
  let includeLegacyBaseline = true;
  let keepDir = false;
  let workDir: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--json") {
      json = true;
    } else if (arg === "--no-legacy") {
      includeLegacyBaseline = false;
    } else if (arg === "--keep-dir") {
      keepDir = true;
    } else if (arg.startsWith("--scale=")) {
      scale = parseScale(arg.slice("--scale=".length));
    } else if (arg === "--scale" && argv[i + 1]) {
      scale = parseScale(argv[i + 1]!);
      i += 1;
    } else if (arg.startsWith("--seed=")) {
      seed = parseSeed(arg.slice("--seed=".length));
    } else if (arg === "--seed" && argv[i + 1]) {
      seed = parseSeed(argv[i + 1]!);
      i += 1;
    } else if (arg.startsWith("--sync=")) {
      syncMode = parseSyncMode(arg.slice("--sync=".length));
    } else if (arg === "--sync" && argv[i + 1]) {
      syncMode = parseSyncMode(argv[i + 1]!);
      i += 1;
    } else if (arg.startsWith("--dir=")) {
      workDir = arg.slice("--dir=".length);
    } else if (arg === "--dir" && argv[i + 1]) {
      workDir = argv[i + 1]!;
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: bun run gate:spine -- [--scale=smoke|100k|1m] [--seed=<int>] [--sync=NORMAL|FULL] [--json] [--no-legacy] [--dir=<path>] [--keep-dir]",
      );
      process.exit(0);
    }
  }

  return { scale, seed, syncMode, json, includeLegacyBaseline, keepDir, workDir };
}

function parseScale(raw: string): SpineBenchScale {
  if (raw === "smoke" || raw === "100k" || raw === "1m") {
    return raw;
  }
  throw new Error(`Unsupported --scale value "${raw}". Expected smoke, 100k, or 1m.`);
}

function parseSeed(raw: string): number {
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid --seed value "${raw}". Expected an integer.`);
  }
  return parsed;
}

function parseSyncMode(raw: string): SpineSyncMode {
  const upper = raw.toUpperCase();
  if (upper === "NORMAL" || upper === "FULL") {
    return upper;
  }
  throw new Error(`Unsupported --sync value "${raw}". Expected NORMAL or FULL.`);
}

const cli = parseArgs(process.argv.slice(2));
const report = runSpineGate({
  scale: cli.scale,
  seed: cli.seed,
  syncMode: cli.syncMode,
  includeLegacyBaseline: cli.includeLegacyBaseline,
  keepDir: cli.keepDir,
  workDir: cli.workDir,
});

if (cli.json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(formatSpineGateReport(report));
}

if (!report.passed) {
  process.exit(1);
}
