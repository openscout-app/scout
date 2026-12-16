import { requestScoutBrokerJson, ScoutBrokerHttpError } from "@openscout/runtime/broker-api";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/broker-process-manager";
import { resolveBrokerControlUrl } from "@openscout/runtime/local-config";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

export const AGENT_THREADING_HELP = [
  "Usage: scout agent threading <agent> [fork|off|clear] [--dm] [--dry-run] [--json]",
  "",
  "Show or set agent threads for an agent. With fork, each new top-level message",
  "you send the agent opens its own thread, and runs in a fork of the agent's",
  "current Claude session. Replies in a thread continue that thread's fork.",
  "",
  "The DM's value wins over the agent's, which wins over off.",
  "",
  "Flags:",
  "  --dm        Set the value on your DM with the agent instead of the agent",
  "  --dry-run   Show what would change and which value would win; change nothing",
].join("\n");

export type AgentThreadingResult = {
  agentId: string;
  agent: string | null;
  dm: { conversationId: string | null; threading: string | null };
  effective: { threading: string; source: "conversation" | "agent" | "default" };
  scope?: "agent" | "dm";
  previous?: string | null;
  next?: string | null;
  changed?: boolean;
  dryRun?: boolean;
};

export type AgentThreadingRequest = <T>(path: string, init: { method: "GET" | "POST"; body?: unknown }) => Promise<T>;

export function renderAgentThreading(result: AgentThreadingResult): string {
  const lines: string[] = [];
  if (result.scope) {
    const where = result.scope === "dm" ? "DM" : "agent";
    const value = (v: string | null | undefined) => v ?? "unset";
    lines.push(result.changed
      ? `${result.dryRun ? "Would set" : "Set"} ${where} threading for ${result.agentId}: ${value(result.previous)} → ${value(result.next)}`
      : `${where} threading for ${result.agentId} is already ${value(result.next)}`);
  }
  lines.push(
    `Agent ${result.agentId}: ${result.agent ?? "unset"}`,
    `DM${result.dm.conversationId ? ` ${result.dm.conversationId}` : " (not opened yet)"}: ${result.dm.threading ?? "unset"}`,
    `In effect: ${result.effective.threading} (from ${result.effective.source === "conversation" ? "the DM" : result.effective.source === "agent" ? "the agent" : "the default"})`,
  );
  return lines.join("\n");
}

function defaultRequest(context: ScoutCommandContext): AgentThreadingRequest {
  const baseUrl = context.env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl();
  const socketPath = context.env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || resolveBrokerSocketPathForBaseUrl(baseUrl);
  return async <T>(path: string, init: { method: "GET" | "POST"; body?: unknown }) => {
    try {
      return await requestScoutBrokerJson<T>(baseUrl, path, {
        method: init.method,
        socketPath,
        ...(init.body === undefined ? {} : { body: init.body }),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (error) {
      if (!(error instanceof ScoutBrokerHttpError)) {
        throw new ScoutCliError(`Could not reach the Scout runtime at ${baseUrl}: ${error instanceof Error ? error.message : String(error)}`);
      }
      let payload: Record<string, unknown> = {};
      try { payload = JSON.parse(error.body) ?? {}; } catch { /* plain body */ }
      const message = typeof payload.error === "string" ? payload.error : `runtime returned HTTP ${error.status}`;
      throw new ScoutCliError(error.status === 404 && message.startsWith("Not Found")
        ? "This runtime has no agent threading; update and restart it."
        : message);
    }
  };
}

export async function runAgentThreadingCommand(
  context: ScoutCommandContext,
  args: string[],
  request: AgentThreadingRequest = defaultRequest(context),
): Promise<void> {
  let dm = false;
  let dryRun = false;
  const positional: string[] = [];
  for (const arg of args) {
    if (arg === "--dm") dm = true;
    else if (arg === "--dry-run") dryRun = true;
    else if (arg === "--json") continue;
    else if (arg.startsWith("--")) throw new ScoutCliError(`unknown flag ${arg}\n\n${AGENT_THREADING_HELP}`);
    else positional.push(arg);
  }
  const [agent, rawValue, extra] = positional;
  if (!agent || extra) throw new ScoutCliError(AGENT_THREADING_HELP);
  const path = `/v1/agents/${encodeURIComponent(agent)}/threading`;
  if (rawValue === undefined) {
    if (dm || dryRun) throw new ScoutCliError("--dm and --dry-run need a value: fork, off or clear");
    context.output.writeValue(await request<AgentThreadingResult>(path, { method: "GET" }), renderAgentThreading);
    return;
  }
  if (!["fork", "off", "clear"].includes(rawValue)) {
    throw new ScoutCliError(`threading must be fork, off or clear, not ${rawValue}`);
  }
  const result = await request<AgentThreadingResult>(path, {
    method: "POST",
    body: { threading: rawValue === "clear" ? null : rawValue, scope: dm ? "dm" : "agent", dryRun },
  });
  context.output.writeValue(result, renderAgentThreading);
}
