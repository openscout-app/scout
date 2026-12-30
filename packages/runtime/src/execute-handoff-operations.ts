import { WORK_HANDOFF_LIMITS, type WorkHandoffRequest, type WorkHandoffResponse, type WorkHandoffView } from "@openscout/protocol";
import { z } from "zod";

import { selectedHandoffItems, WorkHandoffConflictError, type BrokerWorkHandoffService } from "./broker-work-handoff.js";
import { WorkLifecycleError } from "./broker-work-lifecycles.js";
import { ExecuteOperationError, type ExecuteOperation, type ExecuteOperationContext } from "./execute-operations.js";

/**
 * Handing work over through `execute`, which every MCP profile and the CLI
 * have. An agent that was offered work can answer without the `tasks` tools.
 */

const workId = z.string().trim().min(1).max(256).describe("The work item's ID.");
const handoffId = z.string().trim().min(1).max(256).describe("The offer's ID, from the message that carried it or from task_handoff.");
const reason = z.string().trim().max(WORK_HANDOFF_LIMITS.reasonCharacters).optional().describe("One line on why.");

/** What a caller needs after a change. The full view is one read away. */
function outcome(response: WorkHandoffResponse) {
  const { view } = response;
  // The lead can already be offering the work again when its original acceptance is retried.
  const offer = view.offer?.id === response.handoffId ? view.offer : null;
  const accepted = response.action === "accept";
  return {
    workId: view.workId, title: view.title, handoffId: response.handoffId, status: offer?.status ?? (accepted ? "accepted" : null),
    lead: view.lead, to: offer?.to ?? (accepted && response.replayed ? view.lead : null), delivery: offer?.delivery ?? null,
    ...(response.claim ? { leaseGeneration: response.claim.leaseGeneration, leaseExpiresAt: response.claim.leaseExpiresAt } : {}),
    ...(response.replayed ? { replayed: true } : {}),
  };
}

/** What stands now, and whether the caller may do this. Sends and changes nothing. */
function standing(
  view: WorkHandoffView, action: WorkHandoffRequest["action"], input: Omit<WorkHandoffRequest, "action">,
  previewRecipient: BrokerWorkHandoffService["previewRecipient"],
) {
  const matches = action === "offer"
    ? (!input.contextHash || input.contextHash === view.contextHash)
      && !input.leaveOut?.some(id => !view.context.some(item => item.id === id && !item.required))
    : input.handoffId === view.offer?.id;
  const eligible = matches && view.viewer.may.includes(action);
  const target = eligible && action === "offer" && input.to ? previewRecipient(view.workId, input.to) : undefined;
  const allowed = eligible && !target?.cannotOffer;
  return {
    workId: view.workId, title: view.title, lead: view.lead, allowed,
    offer: view.offer ? { id: view.offer.id, status: view.offer.status, to: view.offer.to, items: view.offer.items } : null,
    ...(action === "offer" ? {
      ...target,
      wouldSend: allowed ? selectedHandoffItems(view.context, input.leaveOut, input.note) : [],
      contextHash: view.contextHash, candidates: view.candidates.map(({ id, name, state }) => ({ id, name, state })),
      ...(view.viewer.cannotOffer ? { cannotOffer: view.viewer.cannotOffer } : {}),
    } : {}),
  };
}

async function asExecuteError<T>(work: () => T | Promise<T>): Promise<T> {
  try { return await work(); } catch (error) {
    if (error instanceof WorkHandoffConflictError) throw new ExecuteOperationError("conflict", error.message);
    if (error instanceof WorkLifecycleError) {
      throw new ExecuteOperationError(error.status === 404 ? "not_found" : error.status === 409 ? "conflict" : "invalid_args", error.message);
    }
    if ((error as { status?: number } | null)?.status === 409) throw new ExecuteOperationError("conflict", (error as Error).message);
    throw error;
  }
}

export function createHandoffExecuteOperations(handoffs: Pick<BrokerWorkHandoffService, "view" | "apply" | "previewRecipient">): ExecuteOperation<any, any, any>[] {
  const operation = <T extends { workId: string }>(
    action: WorkHandoffRequest["action"], summary: string, inputSchema: z.ZodType<T>,
  ): ExecuteOperation<T> => ({
    id: `handoff.${action}`, summary, access: "agent", inputSchema,
    preview: (input, context: ExecuteOperationContext) =>
      asExecuteError(() => standing(handoffs.view({ workId: input.workId, actorId: context.actorId }), action, input, handoffs.previewRecipient)),
    execute: (input, context: ExecuteOperationContext) =>
      asExecuteError(async () => outcome(await handoffs.apply({ ...input, action, actorId: context.actorId }))),
  });
  return [
    operation("offer", "Offer work you lead to one agent. You keep the lead until it accepts. The dry run shows what would be sent.", z.object({
      workId,
      to: z.string().trim().min(1).max(512).describe("A local agent or session actor ID, exact live session address, or unambiguous name."),
      note: z.string().trim().max(WORK_HANDOFF_LIMITS.noteCharacters).optional().describe("A note to that agent."),
      leaveOut: z.array(z.string().min(1).max(256)).max(20).optional().describe("Optional item IDs to leave out, from the dry run or task_handoff."),
      contextHash: z.string().min(1).max(128).optional().describe("Refuse the offer if the work changed since you read this hash."),
    }).strict()),
    operation("accept", "Take work that was offered to you. You become its lead and hold its claim.", z.object({ workId, handoffId }).strict()),
    operation("decline", "Turn down work that was offered to you. The lead keeps it.", z.object({ workId, handoffId, reason }).strict()),
    operation("withdraw", "Take back an offer that nobody has accepted yet.", z.object({ workId, handoffId, reason }).strict()),
  ];
}
