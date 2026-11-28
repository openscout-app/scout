import { requestScoutBrokerJson } from "@openscout/runtime/client";
import { resolveBrokerControlUrl } from "@openscout/runtime/config";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

export async function runLifecycleCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) { context.output.writeText("Usage: scout lifecycle tail [--json]"); return; }
  if (args[0] !== "tail" || args.slice(1).some(arg => arg !== "--json")) throw new ScoutCliError("Usage: scout lifecycle tail [--json]");
  const result = await requestScoutBrokerJson<{ events: unknown[] }>(context.env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl(), "/v1/lifecycle/tail", {
    socketPath: context.env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || undefined,
    signal: AbortSignal.timeout(15_000),
  });
  context.output.writeText(args.includes("--json") ? JSON.stringify(result, null, 2) : result.events.map(event => JSON.stringify(event)).join("\n"));
}
