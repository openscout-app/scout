import { parseRunContractInput, rolePassAssignmentId, type AskRunContractInput, type ScoutDeliverRequest } from "@openscout/protocol";
import { isLocalScoutProductTarget, isOperatorDeliveryTarget, messageRefCandidateForRouteTarget } from "./broker-conversation-helpers.js";
import { validateTrackerProbe } from "./tracker-probes.js";

export function checkTrackerInputs(contract: AskRunContractInput) {
  for (const probe of contract.doneWhen) {
    if (probe.kind === "check") continue;
    const error = validateTrackerProbe(probe);
    if (error) throw new Error(`Invalid runContract probe: ${error}`);
  }
}

export class ExpiredRunContract extends Error {
  constructor() { super("runContract budgets.deadlineAt must be in the future"); }
}

export function checkRunDeadline(payload: ScoutDeliverRequest, now: number) {
  if (payload.runContract && payload.runContract.budgets.deadlineAt <= now) throw new ExpiredRunContract();
}

/** Before receipt reservation, forwarding, failed-dispatch recording or target provisioning. */
export function deliveryRunContract(input: ScoutDeliverRequest, requester: string, operator: string) {
  const contract = parseRunContractInput(input.runContract, { requesterId: requester, ask: true,
    executionMode: input.execution?.executionMode, workload: input.execution?.workload });
  checkTrackerInputs(contract);
  const task = input.task;
  const work = input.workItem;
  if (input.intent !== "consult" || input.sessionDelivery || task?.operator || task?.fyi || task?.ref || task?.continue
    || input.target?.kind === "binding_ref" || input.operatorSignal || input.target?.kind === "channel" || input.target?.kind === "broadcast"
    || isLocalScoutProductTarget(input) || isOperatorDeliveryTarget(input, operator)
    || messageRefCandidateForRouteTarget(input) || rolePassAssignmentId(input.invocationMetadata)) {
    throw new Error("runContract requires a new agent ask");
  }
  const target = input.target;
  if (((target?.kind === "project_path" || target?.kind === "runtime_profile" || target?.kind === "session_id") && target.host)
    || (target?.kind === "route_alias" && target.scope?.nodeId)) {
    throw new Error("runContract requires a local writer");
  }
  const exact = input.target?.kind === "agent_id" ? input.target.agentId : input.targetAgentId;
  if (contract.writer.ownerId && (input.target?.kind === "project_path" || input.target?.kind === "runtime_profile"
    || (exact && exact !== contract.writer.ownerId))) {
    throw new Error("runContract writer.ownerId must match the target; omit it for runtime binding");
  }
  if (work !== undefined && (typeof work?.title !== "string" || !work.title.trim()
    || (work.acceptanceState !== undefined && work.acceptanceState !== "pending")
    || ["runState", "planIntegrationReady", "workClaim", "workClaimGeneration", "workCheckpoints", "workCheckpointReceipts",
      "workSwarmNode", "workAttempts", "workPlacement"].some(key => work.metadata?.[key] !== undefined))) {
    throw new Error("Contracted work requires a title, pending acceptance and no caller-supplied runState");
  }
  return contract;
}

/** Keep the message unchanged. All harnesses (including a retry) receive the invocation task. */
export function contractBrief(work: import("@openscout/protocol").WorkItemRecord): string {
  const contract = work.runContract!;
  return [
    "Scout run contract for work " + work.id + ": " + JSON.stringify(contract),
    "For check probes, capture observed checks on committed HEAD with scout checkpoint --check <command> --out <file>.",
    "Use task_claim then task_checkpoint (or POST /v1/work/claim then /v1/work/checkpoint on the issuing broker).",
    "Use writer.ownerId as senderId (HTTP actorId) and the same sessionAddress for both calls.",
    "Pass workId, the claim's leaseGeneration, status=review, summary, headCommit and the checkpoint JSON as verification. Only the requester can accept.",
  ].join("\n");
}
