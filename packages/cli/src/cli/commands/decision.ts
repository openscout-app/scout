import { randomUUID } from "node:crypto";

import type { OperatorCardAnswer, OperatorCardView } from "@openscout/protocol";
import { requestScoutBrokerJson, ScoutBrokerHttpError } from "@openscout/runtime/client";
import { resolveBrokerControlUrl } from "@openscout/runtime/config";

import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { readBrokerDecisions, readOpenDecisions, renderDecisionView } from "../../lib/core/decisions.ts";

export { readBrokerDecisions, readOpenDecisions, renderDecisionView };

export function renderDecisionCommandHelp(): string {
  return [
    "Usage:",
    "  scout decision list [--all] [--json]",
    "  scout decision show <id> [--json]",
    "  scout decision answer <id> <answer> [<option>] [--note <text>] [--request-id <id>] [--json]",
    "",
    "Operator asks as decision cards. The runtime makes each card once: the agent's own",
    "(scout ask --operator --decision), one synthesized from the ask, or a permission card.",
    "An ask with no card shows its plain question. <id> is the question record, the ask's",
    "message id, or its task id.",
    "",
    "Answers for a decision card:",
    "  pick <A|B|C>        choose an option (add --note to say why)",
    "  take                take the agent's pick",
    "  disagree --note …   go with the pick, and say the concern",
    "  else --note …       none of these; say what to do",
    "  more [--note …]     keep the task open and ask the agent for more material",
    "  keep                keep the earlier answer the card found on record",
    "Answers for a permission card: allow, always (only when offered), deny.",
    "",
    "The answer goes back to the asking session as its task's reply, with a one-line",
    "text form for harnesses that read only text.",
  ].join("\n");
}

const ANSWER_KINDS: Record<string, OperatorCardAnswer["kind"]> = {
  pick: "pick", take: "take_pick", take_pick: "take_pick", disagree: "disagree_go", disagree_go: "disagree_go",
  else: "something_else", something_else: "something_else", more: "show_more", show_more: "show_more",
  keep: "keep_earlier", keep_earlier: "keep_earlier",
  allow: "allow_once", allow_once: "allow_once", always: "allow_always", allow_always: "allow_always", deny: "deny",
};

type Options =
  | { command: "list"; all: boolean }
  | { command: "show"; id: string; all: boolean }
  | { command: "answer"; id: string; answer: OperatorCardAnswer; all: boolean; requestId?: string };

function parse(args: string[]): Options | "help" {
  if (!args.length || args.includes("--help") || args.includes("-h")) return "help";
  const [command, ...rest] = args;
  if (command !== "list" && command !== "show" && command !== "answer") throw new ScoutCliError(`unknown decision command ${command} (see scout decision --help)`);
  const positional: string[] = [];
  let note: string | undefined;
  let requestId: string | undefined;
  let all = false;
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index];
    if (arg === "--all") { all = true; continue; }
    if (arg === "--json") continue;
    if (arg === "--note" || arg === "--request-id") {
      const value = rest[index + 1];
      if (value === undefined || value.startsWith("--")) throw new ScoutCliError(`${arg} needs a value`);
      if (arg === "--note") note = value; else requestId = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--")) throw new ScoutCliError(`unexpected flag for decision: ${arg}`);
    positional.push(arg);
  }
  if (command === "list") {
    if (positional.length) throw new ScoutCliError("scout decision list takes no arguments");
    return { command, all };
  }
  const id = positional[0];
  if (!id) throw new ScoutCliError(`scout decision ${command} needs an id`);
  if (command === "show") return { command, id, all };
  const kind = ANSWER_KINDS[positional[1] ?? ""];
  if (!kind) throw new ScoutCliError("scout decision answer needs an answer: pick, take, disagree, else, more, keep, allow, always or deny");
  const key = positional[2]?.toUpperCase();
  if (kind === "pick" && !key) throw new ScoutCliError("pick needs an option: A, B or C");
  const answer = { kind, ...(key ? { key } : {}), ...(note !== undefined ? { note } : {}) } as OperatorCardAnswer;
  return { command, id, answer, all, ...(requestId ? { requestId } : {}) };
}

export async function runDecisionCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  const options = parse(args);
  if (options === "help") { context.output.writeText(renderDecisionCommandHelp()); return; }
  const baseUrl = context.env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl();
  const socketPath = context.env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || undefined;
  const signal = AbortSignal.timeout(15_000);
  try {
    if (options.command === "list") {
      const result = await readOpenDecisions(context.env, options.all);
      context.output.writeValue(result, (value) => value.decisions.length ? value.decisions.map(renderDecisionView).join("\n\n") : "No open operator asks.");
      return;
    }
    if (options.command === "show") {
      const result = await requestScoutBrokerJson<{ decision: OperatorCardView }>(baseUrl, `/v1/decisions/${encodeURIComponent(options.id)}`, { method: "GET", socketPath, signal });
      context.output.writeValue(result, (value) => renderDecisionView(value.decision));
      return;
    }
    const requestId = options.requestId ?? `decision-${randomUUID()}`;
    context.stderr(`request ${requestId} (reuse with --request-id after an uncertain answer)`);
    const result = await requestScoutBrokerJson<{ decision: OperatorCardView }>(baseUrl, "/v1/decisions/answer", {
      method: "POST", socketPath, signal, body: { id: options.id, answer: options.answer, requestId },
    });
    context.output.writeValue(result, (value) => renderDecisionView(value.decision));
  } catch (error) {
    if (error instanceof ScoutBrokerHttpError && error.status === 404 && options.command === "list") {
      throw new ScoutCliError("this runtime has no decision cards yet; update Scout");
    }
    throw error;
  }
}
