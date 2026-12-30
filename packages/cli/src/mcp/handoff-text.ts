/** Text and next steps for clients that open the offer without an inline card. */
import type { WorkHandoffAction, WorkHandoffList, WorkHandoffView } from "@openscout/protocol";

/** What `task_handoff` and the card's snapshot return. */
export type HandoffRead = {
  senderId: string;
  /** Set only when the caller named one, so the card and the calls below keep the same identity. */
  currentDirectory?: string;
  /** Work the caller leads or is offered, when no single item was named. */
  work: WorkHandoffList["work"] | null;
  more: boolean;
  handoff: WorkHandoffView | null;
  /** The exact calls the caller may make now. */
  next: string[];
};

/** The `execute` call for one step, ready to copy. */
function executeCall(action: WorkHandoffAction, args: Record<string, unknown>, currentDirectory?: string): string {
  return `execute(${JSON.stringify({ op: `handoff.${action}`, args, ...(currentDirectory ? { currentDirectory } : {}) })})`;
}

export function handoffNextSteps(view: WorkHandoffView, currentDirectory?: string): string[] {
  const { may } = view.viewer;
  const evidence = view.offer?.items.find(item => item.kind === "verification")?.ref?.checkpointId;
  const named = { workId: view.workId, handoffId: view.offer?.id };
  return [
    ...(evidence ? [`Inspect the offered checks with checkpoint_review(${JSON.stringify({ workId: view.workId, checkpointId: evidence })})`] : []),
    ...(may.includes("accept") ? [`Take the lead: ${executeCall("accept", named, currentDirectory)}`] : []),
    ...(may.includes("decline") ? [`Turn it down: ${executeCall("decline", { ...named, reason: "<one line>" }, currentDirectory)}`] : []),
    ...(may.includes("withdraw") ? [`Take the offer back: ${executeCall("withdraw", named, currentDirectory)}`] : []),
    ...(may.includes("offer") && view.candidates.length
      ? [`Offer it, once the user has named who: ${executeCall("offer", { workId: view.workId, to: "<agent id>", contextHash: view.contextHash }, currentDirectory)}. `
        + "Optional args: note, and leaveOut with the IDs of items to keep back."]
      : []),
  ];
}

function offerLines(view: WorkHandoffView): string[] {
  const { offer } = view;
  if (!offer) return ["Nobody has offered it."];
  const to = `${offer.to.name} (${offer.to.id})`;
  const why = offer.reason ? ` ${offer.reason}` : "";
  const reached = offer.delivery.state === "sent" ? "Scout accepted the ask for delivery."
    : offer.delivery.state === "failed" ? `The offer did not reach them: ${offer.delivery.reason ?? "no reason given"}.`
    : offer.delivery.state === "unknown" ? "Delivery unconfirmed. The original offer is still open."
    : "The offer has no delivery result yet.";
  const status = {
    pending: `Offered to ${to}, who has not answered. ${reached}`,
    accepted: `${to} accepted it from ${offer.from.name}.`,
    declined: `${to} declined it.${why}`,
    withdrawn: `The offer to ${to} was withdrawn.${why}`,
    lapsed: `The offer to ${to} lapsed. ${offer.lapsedReason ?? ""}`.trim(),
  }[offer.status];
  return [
    `Offer ${offer.id}: ${status}`,
    offer.delivery.state === "sent" ? "What the offer included:" : "What the offer holds:",
    ...offer.items.map((item) => `- ${item.label}: ${item.detail}`),
    ...(offer.left.length ? [`Not sent: ${offer.left.map((item) => item.label).join(", ")}`] : []),
    ...(offer.status === "pending" && offer.checkpointsSince ? [`Checkpoints since the offer, not sent: ${offer.checkpointsSince}`] : []),
  ];
}

/** The whole read as text, so a host without cards loses nothing. */
export function formatHandoffRead(read: HandoffRead): string {
  const { handoff: view } = read;
  if (!view) {
    if (!read.work?.length) return `${read.senderId} leads no open Scout work, and none is on offer to it.`;
    return [
      `Open work for ${read.senderId}. Call task_handoff with one workId.`,
      ...read.work.map((item) => `- ${item.workId}: ${item.title} (${item.role === "recipient" ? `offered to you by ${item.offered?.name ?? "its lead"}`
        : item.offered ? `you lead it, offered to ${item.offered.name}` : "you lead it"})`),
      ...(read.more ? ["More work is not listed."] : []),
    ].join("\n");
  }
  const canOffer = view.viewer.may.includes("offer");
  return [
    `${view.title} (${view.workId}, ${view.state})`,
    (view.lead ? `${view.lead.name} (${view.lead.id}) has the lead.` : "No current lead.") + ` You are ${view.viewer.id ?? "unknown"}.`,
    ...offerLines(view),
    ...(canOffer ? [
      "An offer made now would send:",
      ...view.context.map((item) => `- [${item.id}${item.required ? ", always sent" : ""}] ${item.label}: ${item.detail}`),
      view.candidates.length ? "Who can take it:" : "No other live agent on this runtime can take it.",
      ...view.candidates.map((candidate) => `- ${candidate.id}: ${[candidate.name, candidate.harness, candidate.project, candidate.state].filter(Boolean).join(", ")}`),
      ...(view.moreCandidates ? ["More agents match. Pass query to find one."] : []),
    ] : view.viewer.cannotOffer ? [view.viewer.cannotOffer] : []),
    ...read.next,
  ].join("\n");
}
