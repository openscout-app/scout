import { contractBrief } from "./delivery-run-contract.js";
import type { RunContract, WorkItemRecord } from "@openscout/protocol";

/** The run tracks dispatch completion. Only the root owns integration and review. */
export function contractedPlanRoot(root: WorkItemRecord, contract: RunContract, previous?: WorkItemRecord): WorkItemRecord {
  const review = root.state === "done";
  const result: WorkItemRecord = {
    ...previous,
    ...root,
    runContract: contract,
    requestedById: contract.acceptance.by,
    ownerId: contract.writer.ownerId,
    waitingOn: root.waitingOn,
    nextMoveOwnerId: root.state === "waiting" ? contract.acceptance.by : contract.writer.ownerId,
    acceptanceState: "pending",
    state: review ? "review" : root.state,
    updatedAt: Math.max(previous?.updatedAt ?? 0, root.updatedAt),
    ...(review ? { reviewRequestedAt: root.updatedAt, completedAt: undefined } : {}),
    metadata: { ...root.metadata, planIntegrationReady: review },
  };
  // Deliver the instructions to the writer on the same assigned Work item.
  // Starting another paid invocation requires a separate dispatch decision.
  if (review) result.summary = [root.summary, contractBrief(result)].filter(Boolean).join("\n\n");
  return result;
}
