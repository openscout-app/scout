import type { RunContractInput } from "@openscout/protocol";

export function testRunContract(): RunContractInput {
  return {
    schema: "scout.run-contract/v1", mode: "work", doneWhen: [{ kind: "check", command: "bun test" }],
    writer: { ownerId: "agent-1", worktree: ".", branch: "topic" },
    budgets: { maxTurns: 3, deadlineAt: Date.now() + 60_000 },
  };
}
