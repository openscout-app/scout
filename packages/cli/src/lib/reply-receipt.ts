import { completionReply, replyPointsOf, type ScoutTaskReply } from "@openscout/protocol";

/** The runtime may hold a submitted final as blocked. Describe what it recorded. */
export function replyReceiptText(receipt: unknown, request: Pick<ScoutTaskReply, "progress" | "failed" | "to" | "waitingOn">): string {
  const message = (receipt as { message?: { metadata?: Record<string, unknown> } } | null)?.message;
  const recorded = message && completionReply(message);
  const blocked = recorded?.waitingOn ?? request.waitingOn;
  const text = blocked ? `Blocked on ${blocked.kind}. The task remains open.`
    : recorded?.kind === "progress" || request.progress ? "Progress recorded. The task remains open."
    : recorded?.outcome === "failed" || request.failed ? "Task failure recorded."
    : request.to ? "Conversation reply recorded." : "Final task reply recorded.";
  const points = replyPointsOf(message?.metadata)?.points ?? [];
  return [text, ...points.map(point => `${point.id}  ${point.stance}: ${point.text}`)].join("\n");
}
