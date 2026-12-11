import type { ScoutCommandContext } from "../context.ts";
import { defaultScoutContextDirectory } from "../context.ts";
import { parseContextRootCommandOptions } from "../options.ts";
import { loadScoutAgentStatuses, restartScoutAgents } from "../../lib/core/agents/service.ts";
import { renderScoutRestartPlan, renderScoutRestartResult } from "../../lib/ui/terminal/agents.ts";

export const RESTART_HELP = [
  "Usage: scout restart [--dry-run] [--context-root <path>]",
  "",
  "Stop and relaunch every configured local agent (the agents `scout ps` lists).",
  "Each agent process stops and starts again, so a turn that is in progress is interrupted.",
  "",
  "This command does not restart the broker or the desktop app. For those, use scout app restart.",
  "",
  "Flags:",
  "  --dry-run             List the agents that would be relaunched, and relaunch none",
  "  --context-root <path> Use this directory as the context root",
].join("\n");

export async function runRestartCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  if (args.some((arg) => arg === "--help" || arg === "-h")) {
    context.output.writeText(RESTART_HELP);
    return;
  }
  const dryRun = args.includes("--dry-run");
  const options = parseContextRootCommandOptions(
    "restart",
    args.filter((arg) => arg !== "--dry-run"),
    defaultScoutContextDirectory(context),
  );
  if (dryRun) {
    const agents = await loadScoutAgentStatuses({ currentDirectory: options.currentDirectory });
    context.output.writeValue(agents, renderScoutRestartPlan);
    return;
  }
  const agents = await restartScoutAgents({
    currentDirectory: options.currentDirectory,
  });
  context.output.writeValue(agents, renderScoutRestartResult);
}
