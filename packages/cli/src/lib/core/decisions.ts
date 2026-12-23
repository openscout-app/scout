import type { OperatorCardView } from "@openscout/protocol";
import { requestScoutBrokerJson } from "@openscout/runtime/client";
import { resolveBrokerControlUrl } from "@openscout/runtime/config";

function formatDecisionTimestamp(at: number): string {
  return new Date(at).toISOString().replace("T", " ").slice(0, 16);
}

export function renderDecisionView(view: OperatorCardView): string {
  const lines: string[] = [];
  const card = view.card;
  lines.push(`${view.id}  ${view.state}${view.origin ? ` · ${view.origin} card` : " · plain ask"}  ${formatDecisionTimestamp(view.createdAt)}`);
  if (!card) {
    lines.push(`  ${view.plain.question}`);
    if (view.plain.options.length) lines.push(`  options: ${view.plain.options.join(" / ")}`);
    if (view.synthesis) lines.push(`  no card: ${view.synthesis.outcome}${view.synthesis.error ? ` (${view.synthesis.error})` : ""}`);
  } else if (card.kind === "decision") {
    lines.push(`  ${card.question}  [${card.door.replace("_", "-")} door]`);
    for (const option of card.options) {
      const marks = [card.pick?.key === option.key ? "pick" : "", card.defaultKey === option.key ? "default" : "", option.picture ? "picture" : ""].filter(Boolean);
      lines.push(`  ${option.key}  ${option.label}${marks.length ? ` (${marks.join(", ")})` : ""}: ${option.result} · undo ${option.undo}`);
    }
    if (card.pick) lines.push(`  why ${card.pick.key}: ${card.pick.why}`);
    if (card.costOfWait) lines.push(`  waiting: ${card.costOfWait}`);
    if (card.alreadyDecided) lines.push(`  already decided ${card.alreadyDecided.at.slice(0, 10)}: "${card.alreadyDecided.quote}"`);
  } else {
    lines.push(`  ${card.question}`);
    lines.push(`  action: ${card.action.summary}${card.action.tool ? ` · ${card.action.tool}` : ""}`);
    if (card.action.command) lines.push(`  command: ${card.action.command}`);
    if (card.action.target) lines.push(`  target: ${card.action.target}`);
    const where = [card.where.project, card.where.session, card.where.harness, card.where.host].filter(Boolean).join(" · ");
    if (where) lines.push(`  where: ${where}`);
    lines.push(`  scope: ${card.scope}`);
    if (card.reason) lines.push(`  reason: ${card.reason}`);
    lines.push(`  answers: ${card.answers.map((answer) => answer.label).join(" / ")}`);
  }
  if (view.requests?.length) lines.push(`  asked for more ${view.requests.length}×${view.requests.at(-1)?.note ? `: ${view.requests.at(-1)!.note}` : ""}`);
  if (view.answer) lines.push(`  answer (${view.answer.by}): ${view.answer.text}`);
  return lines.join("\n");
}

/** Read one operator decision by id, or list open (or all) operator decisions. */
export async function readBrokerDecisions(
  input: { id?: string; all?: boolean },
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ decision: OperatorCardView } | { decisions: OperatorCardView[] }> {
  const baseUrl = env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl();
  const socketPath = env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || undefined;
  const signal = AbortSignal.timeout(15_000);
  if (input.id) {
    return requestScoutBrokerJson<{ decision: OperatorCardView }>(baseUrl, `/v1/decisions/${encodeURIComponent(input.id)}`, { method: "GET", socketPath, signal });
  }
  return readOpenDecisions(env, input.all);
}

export function readOpenDecisions(env: NodeJS.ProcessEnv, all = false) {
  return requestScoutBrokerJson<{ decisions: OperatorCardView[] }>(
    env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl(),
    `/v1/decisions${all ? "?state=all" : ""}`,
    { socketPath: env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || undefined, signal: AbortSignal.timeout(15_000) },
  );
}
