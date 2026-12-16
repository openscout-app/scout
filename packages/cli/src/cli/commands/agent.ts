import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { hasFlagBeforeSeparator, hasHelpFlagBeforeSeparator } from "../help-flag.ts";
import { AGENT_THREADING_HELP, runAgentThreadingCommand } from "./agent-threading.ts";
import { runCardCommand } from "./card.ts";
import { runDownCommand } from "./down.ts";
import type { ScoutCommandHandler } from "./index.ts";
import { runPsCommand } from "./ps.ts";
import { runRestartCommand } from "./restart.ts";
import { runUpCommand } from "./up.ts";

const HELP_FLAGS = new Set(["help", "--help", "-h"]);

export function renderAgentCommandHelp(): string {
  return [
    "Usage:",
    "  scout agent start <name|path> [--name <alias>] [--harness <harness>] [--provider <provider>] [--model <model>] [--reasoning-effort <effort>] [--permission-profile <profile>]",
    "  scout agent stop <name|--all>",
    "  scout agent list [--context-root <path>] [--json]",
    "  scout agent restart --all [--dry-run] [--context-root <path>] [--json]",
    "  scout agent card <create|update|cleanup|retire> [options]",
    "  scout agent threading <agent> [fork|off|clear] [--dm] [--dry-run] [--json]",
    "",
    "Manage configured local Scout agents and reply-ready agent cards.",
    "",
    "Subcommands:",
    "  start (alias: up)      Spawn or start a local agent for a project or registered name",
    "  stop (alias: down)     Stop one named local agent, or every local agent with --all",
    "  list (alias: ps)       List configured local agents and their live status",
    "  restart                Stop and relaunch configured local agents (requires --all)",
    "  card                   Create, update, clean up, or retire dedicated agent cards",
    "  threading              Show or set agent threads: one session fork per top-level message",
    "",
    "Note: `scout agent restart --all` relaunches local agents, not the broker or desktop app.",
    "For the desktop app and launchd runtime services, use `scout desktop restart`.",
  ].join("\n");
}

export const AGENT_STOP_HELP = [
  "Usage: scout agent stop <name|--all> [--json]",
  "",
  "Stop one configured local agent by name, or stop every configured local agent with --all.",
].join("\n");

export const AGENT_LIST_HELP = [
  "Usage: scout agent list [--context-root <path>] [--json]",
  "",
  "List configured local agents and their live status.",
].join("\n");

export const AGENT_RESTART_HELP = [
  "Usage: scout agent restart --all [--dry-run] [--context-root <path>] [--json]",
  "",
  "Stop and relaunch every configured local agent (the agents `scout agent list` shows).",
  "--all is required to confirm a fleet-wide agent restart.",
  "",
  "This command does not restart the broker or the desktop app. For those, use `scout desktop restart`.",
  "",
  "Flags:",
  "  --all                 Confirm relaunching every configured local agent",
  "  --dry-run             List the agents that would be relaunched, and relaunch none",
  "  --context-root <path> Use this directory as the context root",
].join("\n");

export type AgentCommandDeps = {
  up?: ScoutCommandHandler;
  down?: ScoutCommandHandler;
  ps?: ScoutCommandHandler;
  restart?: ScoutCommandHandler;
  card?: ScoutCommandHandler;
  threading?: ScoutCommandHandler;
};

export async function runAgentCommand(
  context: ScoutCommandContext,
  args: string[],
  deps: AgentCommandDeps = {},
): Promise<void> {
  const subcommand = args[0]?.trim() ?? "";
  if (!subcommand || HELP_FLAGS.has(subcommand)) {
    context.output.writeText(renderAgentCommandHelp());
    return;
  }

  const rest = args.slice(1);
  const hasHelp = hasHelpFlagBeforeSeparator(rest);

  switch (subcommand) {
    case "start":
    case "up": {
      await (deps.up ?? runUpCommand)(context, rest);
      return;
    }
    case "stop":
    case "down": {
      if (hasHelp) {
        context.output.writeText(AGENT_STOP_HELP);
        return;
      }
      if (rest.length === 0 || rest.length > 1) {
        throw new ScoutCliError("usage: scout agent stop <name|--all>");
      }
      await (deps.down ?? runDownCommand)(context, rest);
      return;
    }
    case "list":
    case "ps": {
      if (hasHelp) {
        context.output.writeText(AGENT_LIST_HELP);
        return;
      }
      await (deps.ps ?? runPsCommand)(context, rest);
      return;
    }
    case "restart": {
      if (hasHelp) {
        context.output.writeText(AGENT_RESTART_HELP);
        return;
      }
      if (!hasFlagBeforeSeparator(rest, "--all")) {
        throw new ScoutCliError(
          "scout agent restart requires --all to relaunch every configured local agent (or run `scout desktop restart` for the Scout app and runtime services).",
        );
      }
      const sepIndex = rest.indexOf("--");
      const forwarded = rest.filter((arg, index) => !(arg === "--all" && (sepIndex < 0 || index < sepIndex)));
      await (deps.restart ?? runRestartCommand)(context, forwarded);
      return;
    }
    case "card": {
      await (deps.card ?? runCardCommand)(context, rest);
      return;
    }
    case "threading": {
      if (hasHelp) {
        context.output.writeText(AGENT_THREADING_HELP);
        return;
      }
      await (deps.threading ?? runAgentThreadingCommand)(context, rest);
      return;
    }
    default:
      throw new ScoutCliError(
        `unknown agent subcommand: ${subcommand} (try: start|stop|list|restart|card|threading)`,
      );
  }
}
