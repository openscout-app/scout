import type { ScoutCommandContext } from "../context.ts";
import { defaultScoutContextDirectory } from "../context.ts";
import { parseContextRootCommandOptions } from "../options.ts";
import { loadScoutAgentStatuses } from "../../lib/core/agents/service.ts";
import { renderScoutAgentStatusList } from "../../lib/ui/terminal/agents.ts";

export const PS_HELP = [
  "Usage: scout ps [--context-root <path>] [--json]",
  "",
  "List configured local project agents and their current status.",
  "",
  "Flags:",
  "  --context-root <path>  Resolve configured agents from this directory",
  "  --json                 Emit structured JSON",
].join("\n");

export async function runPsCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  if (args.some((arg) => arg === "--help" || arg === "-h")) {
    context.output.writeText(PS_HELP);
    return;
  }
  const options = parseContextRootCommandOptions("ps", args, defaultScoutContextDirectory(context));
  const agents = await loadScoutAgentStatuses({
    currentDirectory: options.currentDirectory,
  });
  context.output.writeValue(agents, renderScoutAgentStatusList);
}
