import type { ScoutCommandContext } from "../context.ts";
import { defaultScoutContextDirectory } from "../context.ts";
import { parseContextRootCommandOptions } from "../context-root-option.ts";
import { loadScoutRuntimesReport } from "../../lib/core/setup/runtimes.ts";
import { renderScoutRuntimesReport } from "../../lib/ui/terminal/runtimes.ts";

export async function runRuntimesCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    context.output.writeText("Usage: scout runtimes [--context-root <path>] [--json]\n\nShow configured runtimes, readiness, models, and reasoning efforts.");
    return;
  }
  const options = parseContextRootCommandOptions("runtimes", args, defaultScoutContextDirectory(context));
  const report = await loadScoutRuntimesReport(options.currentDirectory, context.env);
  context.output.writeValue(report, renderScoutRuntimesReport);
}
