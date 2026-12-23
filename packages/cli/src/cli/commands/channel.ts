import type { ScoutCommandContext } from "../context.ts";
import { defaultScoutContextDirectory } from "../context.ts";
import { parseChannelCommandOptions } from "../options.ts";
import {
  loadScoutMessages,
  markScoutConversationRead,
  scoutConversationIdForChannel,
} from "../../lib/core/broker/messages.ts";
import { resolveScoutSenderId } from "../../lib/core/broker/sender.ts";
import { runScoutChannelServer } from "../../mcp/transport/scout-channel.ts";
import { resolveScoutChannelDirectory } from "../../mcp/transport/scout-channel-identity.ts";
import { renderScoutMessageList } from "../../lib/ui/terminal/broker.ts";

function newestMessagesFirst<T extends { createdAt: number }>(messages: T[]): T[] {
  return [...messages].sort((left, right) => right.createdAt - left.createdAt);
}

type ChannelMarkReadReport = {
  conversationId: string;
  actorId: string;
  lastReadMessageId: string | null;
  acknowledgedDeliveries: number;
};

function renderChannelMarkReadReport(report: ChannelMarkReadReport): string {
  const message = report.lastReadMessageId
    ? ` through ${report.lastReadMessageId}`
    : "";
  return [
    `Marked ${report.conversationId} read for ${report.actorId}${message}.`,
    `Acknowledged deliveries: ${report.acknowledgedDeliveries}`,
  ].join("\n");
}

export function renderChannelCommandHelp(): string {
  return [
    "Usage: scout channel [--context-root <path>]",
    "       scout channel [<name>] --latest <count> [--json]",
    "       scout channel [<name>] --mark-read [--json]",
    "",
    "Run a Scout channel server over stdio.",
    "Read recent channel messages with --latest and exit.",
    "Mark a channel read with --mark-read (aliases: --read, --clear).",
    "",
    "Examples:",
    "  scout channel --latest 10 --json",
    "  scout channel homepage-polish --latest 10 --json",
    "  scout channel shared --mark-read",
    "  scout channel triage --clear",
    "",
    "This command is intended to be launched by Claude Code as a channel.",
    "It subscribes to the Scout broker event stream and pushes incoming",
    "messages into the interactive session as channel notifications,",
    "enabling other agents to get your attention mid-conversation.",
    "",
    "Claude Code configuration (.mcp.json):",
    '  { "mcpServers": { "scout-channel": {',
    '      "command": "scout",',
    '      "args": ["channel"]',
    "  } } }",
    "",
    "Launch with: claude --channels server:scout-channel",
    "",
    "Do not name this server scout if you also use the full Scout MCP server.",
    "The channel server only exposes send and reply; scout mcp exposes",
    "ask, agent_start, flight_get, wait, and the rest of the coordination tools.",
  ].join("\n");
}

export async function runChannelCommand(
  context: ScoutCommandContext,
  args: string[],
): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    context.output.writeText(renderChannelCommandHelp());
    return;
  }

  const options = parseChannelCommandOptions(args, defaultScoutContextDirectory(context));
  if (options.latest) {
    const messages = await loadScoutMessages({
      channel: options.channel,
      limit: options.latest,
    });
    context.output.writeValue(newestMessagesFirst(messages), renderScoutMessageList);
    return;
  }

  if (options.markRead) {
    const actorId = await resolveScoutSenderId(null, options.currentDirectory, context.env);
    const result = await markScoutConversationRead({
      channel: options.channel,
      actorId,
      metadata: { source: "scout-cli", action: "channel.mark-read" },
    });
    const report: ChannelMarkReadReport = {
      conversationId: scoutConversationIdForChannel(options.channel),
      actorId,
      lastReadMessageId: result.cursor.lastReadMessageId ?? null,
      acknowledgedDeliveries: result.acknowledgedDeliveries,
    };
    context.output.writeValue(report, renderChannelMarkReadReport);
    return;
  }

  // A channel speaks for its own session's folder, not the folder the host
  // launches every channel from. --context-root still names it outright.
  const contextRootGiven = args.some((arg) => arg === "--context-root" || arg.startsWith("--context-root="));
  await runScoutChannelServer({
    defaultCurrentDirectory: contextRootGiven
      ? options.currentDirectory
      : resolveScoutChannelDirectory(context.env, options.currentDirectory),
    env: context.env,
  });
}
