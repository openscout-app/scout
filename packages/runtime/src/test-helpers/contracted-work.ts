import {
  RUN_BUDGET_DEFAULTS, RUN_CONTRACT_SCHEMA, runContractProbeKey,
  type ScoutTrackerProbe, type WorkItemRecord, type RunContract,
} from "@openscout/protocol";

export const probe: ScoutTrackerProbe = { kind: "gh-pr", repo: "example/project", pr: 1 };

export function contractedWork(): WorkItemRecord & { runContract: RunContract } {
  return {
    id: "work-1", kind: "work_item", state: "working", title: "Verify the change",
    createdAt: 100, updatedAt: 100, ownerId: "agent-a", nextMoveOwnerId: "agent-a",
    createdById: "operator", requestedById: "operator", acceptanceState: "pending",
    runContract: {
      schema: RUN_CONTRACT_SCHEMA, mode: "work", doneWhen: [probe],
      acceptance: { by: "operator", required: true },
      writer: { ownerId: "agent-a", worktree: "topic", branch: "topic" },
      budgets: { ...RUN_BUDGET_DEFAULTS, deadlineAt: 10_000_000, maxTurns: 1 },
    },
    metadata: { runState: { probeResults: { [runContractProbeKey(probe)]: { state: "failed", digest: "red" } } } },
  };
}
