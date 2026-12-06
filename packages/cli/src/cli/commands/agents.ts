import {
  AGENTS_CALL_OPERATION,
  AGENTS_CALL_REPLY_OPERATION,
  AGENTS_CALL_STATUS_OPERATION,
  type AgentsCallOutput,
  type AgentsCallRecord,
  type AgentsCallReplyOutput,
  type AgentsCallStatusOutput,
} from "@openscout/runtime/operations";
import type { ScoutCommandContext } from "../context.ts";
import { defaultScoutContextDirectory } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import {
  invokeOperationViaBroker,
  parseOperationCliArgs,
  renderOperationHelp,
} from "../operation-cli.ts";
import { brokerOperationRequest } from "./room.ts";

export const AGENTS_HELP = [
  "Scout agents: ask every agent a label selector matches one question and collect one reply each.",
  "",
  "Usage:",
  "  scout agents call <selector> <body> [--window <seconds>] [--limit <n>] [--dry-run] [--via direct]",
  "  scout agents call --select <selector> --body <text> [options]",
  "  scout agents call status [call-id]",
  "  scout agents call reply <call-id> <text> [--as <agent-id>]",
  "",
  "Selectors: space = AND, key:a,b = OR, !term = NOT, bare key = present, * = every agent.",
  "Built-in labels: host, harness, project, branch, state.",
  "",
  "A call creates no flight or work item. Each reachable agent gets a call.received event;",
  "replies collect until the window closes, then agents that did not reply count as silent.",
  "",
  "Run `scout agents call --help`, `scout agents call status --help` or `scout agents call reply --help` for every flag.",
].join("\n");

function oneLine(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function formatWindow(record: AgentsCallRecord, now: number): string {
  if (record.dryRun) return "dry run";
  if (record.state === "closed") return "closed";
  const seconds = Math.max(0, Math.round((record.closesAt - now) / 1000));
  return seconds >= 120 ? `open, closes in ${Math.round(seconds / 60)}m` : `open, closes in ${seconds}s`;
}

/** One line per call: id, state and the tally. */
export function formatAgentsCallLine(record: AgentsCallRecord, now: number = Date.now()): string {
  const { matched, replied, silent, skipped, pending } = record.summary;
  return `${record.id}  ${formatWindow(record, now)}  matched ${matched} · replied ${replied} · silent ${silent} · skipped ${skipped} · pending ${pending}  select "${record.select}"`;
}

/** The call line, then one line per agent: state, agent, host, reply or reason. */
export function formatAgentsCall(record: AgentsCallRecord, now: number = Date.now()): string {
  const lines = [formatAgentsCallLine(record, now)];
  if (record.agents.length === 0) {
    lines.push("  No agent matched.");
    return lines.join("\n");
  }
  const agentWidth = Math.min(40, Math.max(...record.agents.map((agent) => agent.agentId.length)));
  const hostWidth = Math.min(24, Math.max(1, ...record.agents.map((agent) => (agent.host ?? "-").length)));
  for (const agent of record.agents) {
    const detail = agent.reply ?? agent.reason ?? "";
    const followUps = agent.followUps.length ? ` (+${agent.followUps.length} follow-up${agent.followUps.length === 1 ? "" : "s"})` : "";
    lines.push(`  ${agent.state.padEnd(7)}  ${agent.agentId.padEnd(agentWidth)}  ${(agent.host ?? "-").padEnd(hostWidth)}  ${oneLine(detail)}${followUps}`.trimEnd());
  }
  return lines.join("\n");
}

export async function runAgentsCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  const [subcommand, ...rest] = args;
  if (!subcommand || subcommand === "--help" || subcommand === "-h" || subcommand === "help") {
    context.output.writeText(AGENTS_HELP);
    return;
  }
  if (subcommand !== "call") {
    throw new ScoutCliError(`Unknown agents subcommand "${subcommand}". Use \`scout agents --help\`.`);
  }

  const [action, ...actionArgs] = rest;

  if (action === "status") {
    const parsed = await parseOperationCliArgs(AGENTS_CALL_STATUS_OPERATION, actionArgs);
    if (parsed.help) {
      context.output.writeText(renderOperationHelp(AGENTS_CALL_STATUS_OPERATION));
      return;
    }
    const result = await invokeOperationViaBroker<AgentsCallStatusOutput>(
      AGENTS_CALL_STATUS_OPERATION,
      parsed.input,
      brokerOperationRequest,
    );
    context.output.writeValue(result, (value) => {
      if (!("calls" in value)) return formatAgentsCall(value);
      if (value.calls.length === 0) return "No agents calls recorded.";
      return value.calls.map((call) => formatAgentsCallLine(call)).join("\n");
    });
    return;
  }

  if (action === "reply") {
    const parsed = await parseOperationCliArgs(AGENTS_CALL_REPLY_OPERATION, actionArgs);
    if (parsed.help) {
      context.output.writeText(renderOperationHelp(AGENTS_CALL_REPLY_OPERATION));
      return;
    }
    const input = { ...parsed.input };
    if (typeof input.agentId !== "string" || !input.agentId.trim()) {
      const { resolveScoutSenderId } = await import("../../lib/core/broker/service.ts");
      input.agentId = await resolveScoutSenderId(undefined, defaultScoutContextDirectory(context), context.env);
    }
    const result = await invokeOperationViaBroker<AgentsCallReplyOutput>(
      AGENTS_CALL_REPLY_OPERATION,
      input,
      brokerOperationRequest,
    );
    context.output.writeValue(result, (value) => `Replied to ${value.id} as ${String(input.agentId)}.\n${formatAgentsCall(value)}`);
    return;
  }

  const parsed = await parseOperationCliArgs(AGENTS_CALL_OPERATION, rest);
  if (parsed.help) {
    context.output.writeText(renderOperationHelp(AGENTS_CALL_OPERATION));
    return;
  }
  const result = await invokeOperationViaBroker<AgentsCallOutput>(
    AGENTS_CALL_OPERATION,
    parsed.input,
    brokerOperationRequest,
  );
  context.output.writeValue(result, (value) => {
    const text = formatAgentsCall(value);
    return value.state === "open" ? `${text}\nReplies: scout agents call status ${value.id}` : text;
  });
}
