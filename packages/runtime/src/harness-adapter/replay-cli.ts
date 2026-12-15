import { fileURLToPath } from "node:url";
import { basename, resolve } from "node:path";
import { createHarnessAdapterRegistry } from "./registry.js";
import { formatReplayScorecard, replaySessionDirectory, runAdapterDoctor } from "./doctor.js";

export interface ReplayCliArgs {
  readonly dir?: string;
  readonly adapter: string;
  readonly configDir?: string;
  readonly maxFiles?: number;
  readonly verifyRefs: "all" | "sample" | "none";
  readonly doctor: boolean;
  readonly json: boolean;
  readonly help: boolean;
}

export function parseReplayCliArgs(argv: readonly string[]): ReplayCliArgs {
  let dir: string | undefined;
  let adapter = "generic-jsonl";
  let configDir: string | undefined;
  let maxFiles: number | undefined;
  let verifyRefs: "all" | "sample" | "none" = "all";
  let doctor = false;
  let json = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--doctor") {
      doctor = true;
    } else if (arg === "--json") {
      json = true;
    } else if (arg === "--dir") {
      const value = argv[i + 1];
      if (!value) throw new Error("--dir requires a directory path");
      dir = value;
      i += 1;
    } else if (arg === "--adapter") {
      const value = argv[i + 1];
      if (!value) throw new Error("--adapter requires an adapter id");
      adapter = value;
      i += 1;
    } else if (arg === "--config-dir") {
      const value = argv[i + 1];
      if (!value) throw new Error("--config-dir requires a directory path");
      configDir = value;
      i += 1;
    } else if (arg === "--max-files") {
      const value = argv[i + 1];
      const parsed = value ? Number.parseInt(value, 10) : Number.NaN;
      if (!Number.isFinite(parsed) || parsed <= 0) {
        throw new Error("--max-files requires a positive integer");
      }
      maxFiles = parsed;
      i += 1;
    } else if (arg === "--verify-refs") {
      const value = argv[i + 1];
      if (value !== "all" && value !== "sample" && value !== "none") {
        throw new Error('--verify-refs must be one of "all", "sample", or "none"');
      }
      verifyRefs = value;
      i += 1;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  return {
    ...(dir ? { dir } : {}),
    adapter,
    ...(configDir ? { configDir } : {}),
    ...(maxFiles ? { maxFiles } : {}),
    verifyRefs,
    doctor,
    json,
    help,
  };
}

export function formatReplayCliUsage(): string {
  return [
    "Usage: bun run adapter:replay --dir <sessions-dir> [options]",
    "       bun run adapter:doctor [options]",
    "",
    "Options:",
    "  --dir <path>                 Read-only directory of session logs to sweep",
    "  --adapter <id>               Adapter id (default: generic-jsonl)",
    "  --config-dir <path>          Directory of harness JSON manifests (default: ~/.openscout/harnesses)",
    "  --max-files <n>              Limit number of files replayed",
    "  --verify-refs <all|sample|none>  rawRef sha256 verification mode (default: all)",
    "  --doctor                     Run adapter describe/health check across registered adapters",
    "  --json                       Print JSON output instead of human-readable scorecard",
    "  -h, --help                   Show this help message",
  ].join("\n");
}

export async function runReplayCli(argv: readonly string[]): Promise<{ exitCode: number; output: string }> {
  const args = parseReplayCliArgs(argv);
  if (args.help) {
    return { exitCode: 0, output: formatReplayCliUsage() };
  }

  const registry = createHarnessAdapterRegistry({
    ...(args.configDir ? { harnessesDir: args.configDir } : {}),
  });

  if (args.doctor) {
    const summary = await runAdapterDoctor(registry, {
      ...(args.adapter !== "generic-jsonl" || args.dir ? { adapterId: args.adapter } : {}),
      ...(args.dir ? { dir: args.dir } : {}),
      ...(args.maxFiles ? { maxFiles: args.maxFiles } : {}),
      verifyRefs: args.verifyRefs,
    });
    if (args.json) {
      return { exitCode: summary.loadIssues.length > 0 ? 1 : 0, output: JSON.stringify(summary, null, 2) };
    }
    const lines: string[] = ["=== Harness Adapter Doctor ==="];
    for (const desc of summary.adapters) {
      lines.push(
        `- ${desc.id} (${desc.displayName}) transport=${desc.transport} available=${String(desc.available)} version=${desc.version ?? "n/a"} models=${desc.models.length} capabilities=[${desc.capabilities.join(", ")}]`,
      );
    }
    if (summary.loadIssues.length > 0) {
      lines.push("Manifest load issues:");
      for (const issue of summary.loadIssues) {
        lines.push(`  - ${issue.filePath}: ${issue.error}`);
      }
    }
    if (summary.replay) {
      lines.push("");
      lines.push(formatReplayScorecard(summary.replay));
    }
    return { exitCode: summary.loadIssues.length > 0 ? 1 : 0, output: lines.join("\n") };
  }

  if (!args.dir) {
    return {
      exitCode: 2,
      output: `Missing required --dir <sessions-dir> (or pass --doctor).\n\n${formatReplayCliUsage()}`,
    };
  }

  await registry.loadFromDirectory();
  const adapter = registry.require(args.adapter);
  let scorecard;
  try {
    scorecard = await replaySessionDirectory({
      dir: args.dir,
      adapter,
      maxFiles: args.maxFiles,
      verifyRefs: args.verifyRefs,
    });
  } catch (error) {
    return {
      exitCode: 1,
      output: `Replay failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const output = args.json ? JSON.stringify(scorecard, null, 2) : formatReplayScorecard(scorecard);
  const hasRefFailure =
    scorecard.rawRefs.stale > 0
    || scorecard.rawRefs.notFound > 0
    || scorecard.rawRefs.forbidden > 0
    || scorecard.rawRefs.failed > 0;
  return { exitCode: hasRefFailure ? 1 : 0, output };
}

// A single-file bundle gives every imported module the entry point URL.
if (
  process.argv[1]
  && /^replay-cli\.(ts|mts|js|mjs|cjs)$/u.test(basename(fileURLToPath(import.meta.url)))
  && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runReplayCli(process.argv.slice(2))
    .then(({ exitCode, output }) => {
      if (output) console.log(output);
      process.exitCode = exitCode;
    })
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
