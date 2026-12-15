import type { ScoutCommandContext } from "../context.ts";
import { runStandaloneChatCommand } from "./chat-client.ts";
import { runChatConnectCommand } from "./chat-connect.ts";

export * from "./chat-client.ts";
export * from "./chat-connect.ts";

export async function runChatCommand(
  context: ScoutCommandContext,
  args: string[],
  commandName = "scout chat",
): Promise<void> {
  return runStandaloneChatCommand(context, args, commandName, runChatConnectCommand);
}
