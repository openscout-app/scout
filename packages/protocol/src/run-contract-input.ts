import { isSafeCheckpointCwd } from "./checkpoint.js";
import { validateRunContract, type RunBudgets, type RunContract, type RunContractWriter } from "./run-contract.js";

/** Omitted identities are bound by the broker, not by a client guessing its transport principal. */
export type RunContractInput = Omit<RunContract, "budgets" | "acceptance"> & {
  budgets: Pick<RunBudgets, "deadlineAt" | "maxTurns"> & Partial<RunBudgets>;
  acceptance?: { by?: string; required: true };
};

export type AskRunContractInput = Omit<RunContractInput, "writer"> & {
  writer: Omit<RunContractWriter, "ownerId"> & { ownerId?: string };
};

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

type InputContext = { requesterId?: string; ask: boolean; executionMode?: string; workload?: string };

/** Validate before resolution; never persist or fingerprint a placeholder identity. */
export function parseRunContractInput(input: unknown, context: InputContext & { ask: false }): RunContractInput;
export function parseRunContractInput(input: unknown, context: InputContext & { ask: true }): AskRunContractInput;
export function parseRunContractInput(input: unknown, context: InputContext): AskRunContractInput {
  if (!object(input)) throw new Error("runContract must be a JSON object");
  const acceptance = input.acceptance === undefined ? { required: true } : input.acceptance;
  const autoRequester = object(acceptance) && acceptance.by === undefined;
  const writer = input.writer;
  const autoWriter = context.ask && object(writer) && writer.ownerId === undefined;
  const checked = validateRunContract({
    ...input,
    acceptance: autoRequester ? { ...acceptance, by: context.requesterId ?? "requester" } : acceptance,
    writer: autoWriter ? { ...writer, ownerId: "target" } : writer,
  }, { requestedById: context.requesterId });
  if (!checked.ok) throw new Error(`Invalid runContract: ${checked.errors.join("; ")}`);
  const contract = checked.contract;
  const mode = context.executionMode ?? (context.workload ? "workload" : "work");
  if (contract.mode !== mode || contract.workload !== context.workload || (mode === "work" && contract.workload)) {
    throw new Error("runContract mode and workload must match execution (plans use work)");
  }
  for (const probe of contract.doneWhen) {
    if (probe.kind === "check" && probe.cwd !== undefined && !isSafeCheckpointCwd(probe.cwd)) {
      throw new Error("runContract check cwd must be '.' or a safe repo-relative path");
    }
  }
  return {
    ...contract,
    ...(autoRequester && !context.requesterId ? { acceptance: { required: true } as const } : {}),
    ...(autoWriter ? { writer: { worktree: contract.writer.worktree, branch: contract.writer.branch } } : {}),
  };
}

export function bindRunContract(input: AskRunContractInput, requesterId: string, targetId?: string): RunContract {
  if (targetId && input.writer.ownerId !== undefined && input.writer.ownerId !== targetId) {
    throw new Error("runContract writer.ownerId must match the resolved target");
  }
  const result = validateRunContract({
    ...input,
    writer: { ...input.writer, ownerId: targetId ?? input.writer.ownerId },
  }, { requestedById: requesterId });
  if (!result.ok) throw new Error(`Invalid runContract: ${result.errors.join("; ")}`);
  return result.contract;
}
