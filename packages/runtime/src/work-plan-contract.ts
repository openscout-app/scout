import type { RunContract, WorkItemRecord } from "@openscout/protocol";

/** The run tracks dispatch completion. Only the root owns integration and review. */
export function contractedPlanRoot(root: WorkItemRecord, contract: RunContract, previous?: WorkItemRecord): WorkItemRecord {
  const review = root.state === "done";
  return {
    ...previous,
    ...root,
    runContract: contract,
    requestedById: contract.acceptance.by,
    ownerId: contract.writer.ownerId,
    waitingOn: root.waitingOn,
    nextMoveOwnerId: review || root.state === "waiting" ? contract.acceptance.by : contract.writer.ownerId,
    acceptanceState: "pending",
    state: review ? "review" : root.state,
    updatedAt: Math.max(previous?.updatedAt ?? 0, root.updatedAt),
    ...(review ? { reviewRequestedAt: root.updatedAt, completedAt: undefined } : {}),
    metadata: { ...root.metadata, planIntegrationReady: review },
  };
}
