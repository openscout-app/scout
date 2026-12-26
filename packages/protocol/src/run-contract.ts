/**
 * Run contracts (`scout.run-contract/v1`).
 *
 * The stop, the budgets and the single writer of a long-running work item.
 * A work item without a contract behaves as before.
 *
 * Rules, all decided by code in this module:
 * - Done is two facts, neither from the model: every `doneWhen` probe reports
 *   `succeeded`, and the requester accepted. A reviewer cannot accept.
 * - A `check` probe reads observed evidence from a checkpoint. It succeeds only
 *   for a command that exited 0 and is bound to the checkpoint's HEAD, so a check
 *   run against uncommitted work cannot satisfy the stop.
 * - One writer and one worktree per contract.
 * - A spent budget (deadline, turns, zero-delta streak, retries per failure) is a
 *   hard stop with an exact reason. The next move goes to the requester.
 *
 * Everything here is pure: no clock, no I/O. The caller supplies `now` and the
 * observed probe results.
 */

import { isExecutionMode, WORKLOAD_SLUG_PATTERN, type ExecutionMode } from "./agent-runs.js";
import { isSafeCheckpointCwd, type ScoutCheckpoint } from "./checkpoint.js";
import type { CollaborationAcceptanceState } from "./collaboration.js";
import type { ScoutId } from "./common.js";
import type { ScoutTrackerProbe } from "./durable-actions.js";

export const RUN_CONTRACT_SCHEMA = "scout.run-contract/v1" as const;

export const RUN_CONTRACT_LIMITS = {
  maxProbes: 16,
  commandCharacters: 1000,
  cwdCharacters: 512,
  textCharacters: 512,
  maxTurns: 10_000,
} as const;

export const RUN_BUDGET_DEFAULTS = {
  maxZeroDeltaTurns: 2,
  maxRetriesPerFailure: 3,
  operatorPostsPerDay: 1,
} as const;

/** A local check, read from observed evidence. The runtime does not run the command. */
export interface ScoutCheckProbe {
  kind: "check";
  /** Must equal a `CheckpointCheck.command` in the latest handoff checkpoint. */
  command: string;
  /** Repo-relative directory. When set, the observed check must have run there. */
  cwd?: string;
}

export type RunContractProbe = ScoutTrackerProbe | ScoutCheckProbe;

export interface RunBudgets {
  /** Hard end, epoch ms. After it the run stops and the next move goes to the requester. */
  deadlineAt: number;
  /** Model turns the run may start, in total. */
  maxTurns: number;
  /** Consecutive turns with no delta before the run stops. */
  maxZeroDeltaTurns: number;
  /** Attempts per failing probe digest before the run stops. */
  maxRetriesPerFailure: number;
  /** Unsolicited operator posts per 24 hours. */
  operatorPostsPerDay: number;
}

export interface RunContractWriter {
  /** The only actor that may write the worktree. */
  ownerId: ScoutId;
  worktree: string;
  branch: string;
}

export interface RunContract {
  schema: typeof RUN_CONTRACT_SCHEMA;
  /** Every probe must report `succeeded`. An empty list is refused. */
  doneWhen: RunContractProbe[];
  /** Always the requester. A reviewer may be asked; a reviewer cannot accept. */
  acceptance: { by: ScoutId; required: true };
  writer: RunContractWriter;
  mode: ExecutionMode;
  /** Required when mode is "workload". */
  workload?: string;
  budgets: RunBudgets;
}

export const RUN_STOP_REASONS = [
  "accepted",
  "deadline",
  "turns_spent",
  "zero_delta",
  "retries_spent",
  "quota_no_rung",
  "writer_lost",
  "cancelled",
] as const;
export type RunStopReason = (typeof RUN_STOP_REASONS)[number];

export type RunContractValidationResult =
  | { ok: true; contract: RunContract }
  | { ok: false; errors: string[] };

const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isBoundedText(value: unknown, maxCharacters: number = RUN_CONTRACT_LIMITS.textCharacters): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.length <= maxCharacters &&
    !CONTROL_CHAR_PATTERN.test(value)
  );
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function rejectUnknownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  errors: string[],
): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) errors.push(`unexpected ${path} field: ${key}`);
  }
}

function validateProbe(value: unknown, path: string, errors: string[]): RunContractProbe | null {
  if (!isPlainObject(value)) {
    errors.push(`${path} must be an object`);
    return null;
  }
  const before = errors.length;
  const optionalText = (field: string): void => {
    if (value[field] !== undefined && !isBoundedText(value[field])) {
      errors.push(`${path}.${field} must be a non-empty bounded string when present`);
    }
  };
  const optionalStatus = (field: string): void => {
    const status = value[field];
    if (status !== undefined && !(isPositiveInteger(status) && status >= 100 && status <= 599)) {
      errors.push(`${path}.${field} must be an HTTP status code when present`);
    }
  };

  switch (value.kind) {
    case "check": {
      rejectUnknownKeys(value, ["kind", "command", "cwd"], path, errors);
      if (!isBoundedText(value.command, RUN_CONTRACT_LIMITS.commandCharacters)) {
        errors.push(`${path}.command must be a non-empty bounded string`);
      }
      if (value.cwd !== undefined && !isBoundedText(value.cwd, RUN_CONTRACT_LIMITS.cwdCharacters)) {
        errors.push(`${path}.cwd must be a non-empty bounded string when present`);
      }
      if (errors.length > before) return null;
      return {
        kind: "check",
        command: value.command as string,
        ...(value.cwd !== undefined ? { cwd: value.cwd as string } : {}),
      };
    }
    case "gh-run": {
      rejectUnknownKeys(value, ["kind", "repo", "runId", "workflow", "branch", "tag"], path, errors);
      if (!isBoundedText(value.repo)) errors.push(`${path}.repo must be a non-empty bounded string`);
      if (value.runId !== undefined && !isPositiveInteger(value.runId)) {
        errors.push(`${path}.runId must be a positive integer when present`);
      }
      optionalText("workflow");
      optionalText("branch");
      optionalText("tag");
      break;
    }
    case "gh-pr": {
      rejectUnknownKeys(value, ["kind", "repo", "pr"], path, errors);
      if (!isBoundedText(value.repo)) errors.push(`${path}.repo must be a non-empty bounded string`);
      if (!isPositiveInteger(value.pr)) errors.push(`${path}.pr must be a positive integer`);
      break;
    }
    case "npm": {
      rejectUnknownKeys(value, ["kind", "package", "version"], path, errors);
      if (!isBoundedText(value.package)) errors.push(`${path}.package must be a non-empty bounded string`);
      if (!isBoundedText(value.version)) errors.push(`${path}.version must be a non-empty bounded string`);
      break;
    }
    case "http": {
      rejectUnknownKeys(
        value,
        ["kind", "url", "expectStatus", "expectBodyContains", "failStatus"],
        path,
        errors,
      );
      if (!isBoundedText(value.url, RUN_CONTRACT_LIMITS.commandCharacters)) {
        errors.push(`${path}.url must be a non-empty bounded string`);
      }
      optionalStatus("expectStatus");
      optionalStatus("failStatus");
      optionalText("expectBodyContains");
      break;
    }
    default:
      errors.push(`${path}.kind must be one of: check, gh-run, gh-pr, npm, http`);
      return null;
  }
  if (errors.length > before) return null;
  return { ...value } as RunContractProbe;
}

/**
 * Stable identity of a probe inside one contract. Observed probe results are
 * keyed by it. Built from the probe's own fields in a fixed order.
 */
export function runContractProbeKey(probe: RunContractProbe): string {
  switch (probe.kind) {
    case "check":
      return JSON.stringify(["check", probe.command, probe.cwd ?? null]);
    case "gh-run":
      return JSON.stringify([
        "gh-run",
        probe.repo,
        probe.runId ?? null,
        probe.workflow ?? null,
        probe.branch ?? null,
        probe.tag ?? null,
      ]);
    case "gh-pr":
      return JSON.stringify(["gh-pr", probe.repo, probe.pr]);
    case "npm":
      return JSON.stringify(["npm", probe.package, probe.version]);
    case "http":
      return JSON.stringify([
        "http",
        probe.url,
        probe.expectStatus ?? null,
        probe.expectBodyContains ?? null,
        probe.failStatus ?? null,
      ]);
  }
}

export interface RunContractValidationContext {
  /** The work item's requester. When given, `acceptance.by` must equal it. */
  requestedById?: ScoutId;
}

/**
 * Validates shape and the contract's own invariants. Returns a normalized copy.
 */
export function validateRunContract(
  input: unknown,
  context: RunContractValidationContext = {},
): RunContractValidationResult {
  const errors: string[] = [];
  if (!isPlainObject(input)) {
    return { ok: false, errors: ["run contract must be a JSON object"] };
  }
  rejectUnknownKeys(
    input,
    ["schema", "doneWhen", "acceptance", "writer", "mode", "workload", "budgets"],
    "run contract",
    errors,
  );

  if (input.schema !== RUN_CONTRACT_SCHEMA) {
    errors.push(`schema must be ${RUN_CONTRACT_SCHEMA}`);
  }

  const doneWhen: RunContractProbe[] = [];
  if (!Array.isArray(input.doneWhen)) {
    errors.push("doneWhen must be an array");
  } else if (input.doneWhen.length === 0) {
    errors.push("doneWhen must name at least one probe; a contract with no probe has no stop");
  } else {
    if (input.doneWhen.length > RUN_CONTRACT_LIMITS.maxProbes) {
      errors.push(`doneWhen exceeds max (${RUN_CONTRACT_LIMITS.maxProbes})`);
    }
    const seen = new Set<string>();
    for (let i = 0; i < input.doneWhen.length; i += 1) {
      const probe = validateProbe(input.doneWhen[i], `doneWhen[${i}]`, errors);
      if (!probe) continue;
      const key = runContractProbeKey(probe);
      if (seen.has(key)) {
        errors.push(`doneWhen[${i}] duplicates an earlier probe`);
        continue;
      }
      seen.add(key);
      doneWhen.push(probe);
    }
  }

  let acceptanceBy = "";
  if (!isPlainObject(input.acceptance)) {
    errors.push("acceptance must be an object");
  } else {
    rejectUnknownKeys(input.acceptance, ["by", "required"], "acceptance", errors);
    if (!isBoundedText(input.acceptance.by)) {
      errors.push("acceptance.by must be a non-empty actor id");
    } else {
      acceptanceBy = input.acceptance.by;
      if (context.requestedById !== undefined && acceptanceBy !== context.requestedById) {
        errors.push("acceptance.by must be the work item's requester; a reviewer cannot accept");
      }
    }
    if (input.acceptance.required !== true) {
      errors.push("acceptance.required must be true");
    }
  }

  let writer: RunContractWriter | null = null;
  if (!isPlainObject(input.writer)) {
    errors.push("writer must be an object naming one owner, one worktree and one branch");
  } else {
    rejectUnknownKeys(input.writer, ["ownerId", "worktree", "branch"], "writer", errors);
    const w = input.writer;
    if (!isBoundedText(w.ownerId)) errors.push("writer.ownerId must be a non-empty actor id");
    if (!isBoundedText(w.worktree, RUN_CONTRACT_LIMITS.cwdCharacters)) {
      errors.push("writer.worktree must be a non-empty bounded string");
    }
    if (!isBoundedText(w.branch)) errors.push("writer.branch must be a non-empty bounded string");
    if (isBoundedText(w.ownerId) && isBoundedText(w.worktree, RUN_CONTRACT_LIMITS.cwdCharacters) && isBoundedText(w.branch)) {
      writer = { ownerId: w.ownerId, worktree: w.worktree, branch: w.branch };
    }
  }

  let mode: ExecutionMode = "work";
  if (!isExecutionMode(input.mode)) {
    errors.push("mode must be 'work' or 'workload'");
  } else {
    mode = input.mode;
  }
  if (input.workload !== undefined && (typeof input.workload !== "string" || !WORKLOAD_SLUG_PATTERN.test(input.workload))) {
    errors.push("workload must be a workload slug when present");
  }
  if (mode === "workload" && input.workload === undefined) {
    errors.push("workload is required when mode is 'workload'");
  }

  let budgets: RunBudgets | null = null;
  if (!isPlainObject(input.budgets)) {
    errors.push("budgets must be an object");
  } else {
    rejectUnknownKeys(
      input.budgets,
      ["deadlineAt", "maxTurns", "maxZeroDeltaTurns", "maxRetriesPerFailure", "operatorPostsPerDay"],
      "budgets",
      errors,
    );
    const b = input.budgets;
    const before = errors.length;
    if (!isPositiveInteger(b.deadlineAt)) {
      errors.push("budgets.deadlineAt must be a positive integer epoch timestamp in ms");
    }
    if (!isPositiveInteger(b.maxTurns) || b.maxTurns > RUN_CONTRACT_LIMITS.maxTurns) {
      errors.push(`budgets.maxTurns must be an integer between 1 and ${RUN_CONTRACT_LIMITS.maxTurns}`);
    }
    if (b.maxZeroDeltaTurns !== undefined && !isPositiveInteger(b.maxZeroDeltaTurns)) {
      errors.push("budgets.maxZeroDeltaTurns must be a positive integer");
    }
    if (b.maxRetriesPerFailure !== undefined && !isPositiveInteger(b.maxRetriesPerFailure)) {
      errors.push("budgets.maxRetriesPerFailure must be a positive integer");
    }
    if (b.operatorPostsPerDay !== undefined && !isNonNegativeInteger(b.operatorPostsPerDay)) {
      errors.push("budgets.operatorPostsPerDay must be a non-negative integer");
    }
    if (errors.length === before) {
      budgets = {
        deadlineAt: b.deadlineAt as number,
        maxTurns: b.maxTurns as number,
        maxZeroDeltaTurns: (b.maxZeroDeltaTurns as number | undefined) ?? RUN_BUDGET_DEFAULTS.maxZeroDeltaTurns,
        maxRetriesPerFailure:
          (b.maxRetriesPerFailure as number | undefined) ?? RUN_BUDGET_DEFAULTS.maxRetriesPerFailure,
        operatorPostsPerDay:
          (b.operatorPostsPerDay as number | undefined) ?? RUN_BUDGET_DEFAULTS.operatorPostsPerDay,
      };
    }
  }

  if (errors.length > 0 || writer === null || budgets === null) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    contract: {
      schema: RUN_CONTRACT_SCHEMA,
      doneWhen,
      acceptance: { by: acceptanceBy, required: true },
      writer,
      mode,
      ...(input.workload !== undefined ? { workload: input.workload as string } : {}),
      budgets,
    },
  };
}

// ---------------------------------------------------------------------------
// Observed state and the completion gate
// ---------------------------------------------------------------------------

export type RunProbeState = "succeeded" | "failed" | "pending";

export interface RunProbeObservation {
  state: RunProbeState;
  /** Digest of the observed result. Retries are counted per failing digest. */
  digest?: string;
}

export type CheckProbeUnmetReason = "no_checkpoint" | "not_observed" | "unbound" | "exit_nonzero";

export interface CheckProbeEvaluation extends RunProbeObservation {
  reason?: CheckProbeUnmetReason;
}

/**
 * Evaluates a `check` probe against a checkpoint. The last matching check wins,
 * so a re-run after a fix replaces the earlier failure. A check that is not
 * bound to the checkpoint's HEAD stays `pending`: it proves nothing about the
 * committed revision.
 */
export function evaluateCheckProbe(
  probe: ScoutCheckProbe,
  checkpoint: ScoutCheckpoint | null | undefined,
): CheckProbeEvaluation {
  if (!checkpoint) return { state: "pending", reason: "no_checkpoint" };
  const head = checkpoint.subject.head;
  let match: ScoutCheckpoint["checks"][number] | undefined;
  for (const check of checkpoint.checks) {
    if (check.command !== probe.command) continue;
    if (probe.cwd !== undefined && check.cwd !== probe.cwd) continue;
    match = check;
  }
  if (!match) return { state: "pending", reason: "not_observed" };
  const digest = JSON.stringify(["check", match.command, match.cwd, match.exitCode, match.revision]);
  if (match.exitCode !== 0) return { state: "failed", reason: "exit_nonzero", digest };
  if (checkpoint.subject.dirty || match.revision === null || match.revision !== head) return { state: "pending", reason: "unbound", digest };
  return { state: "succeeded", digest };
}

/** What the caller observed about the run. Counters come from the run's ledger. */
export interface RunObservedState {
  /** Epoch ms. Supplied by the caller so the evaluator stays pure. */
  now: number;
  /** The work item's acceptance state. */
  acceptanceState: CollaborationAcceptanceState;
  /** The actor that set `acceptanceState` to `accepted`. */
  acceptedById?: ScoutId;
  /** Last result per non-check probe, keyed by {@link runContractProbeKey}. */
  probeResults: Readonly<Record<string, RunProbeObservation | undefined>>;
  /** Checkpoint of the latest handoff record. `check` probes read only this. */
  checkpoint?: ScoutCheckpoint | null;
  /** Model turns started so far. */
  turns: number;
  /** Consecutive turns that produced no delta. */
  zeroDeltaTurns: number;
  /** Attempts so far per failing probe digest. */
  retriesByDigest: Readonly<Record<string, number>>;
  cancelled?: boolean;
  /** True when the writer's hold on the worktree was lost or another actor wrote there. */
  writerLost?: boolean;
  /** True when no eligible runtime has quota headroom and the deadline has passed. */
  quotaNoRung?: boolean;
}

export type RunDoneRefusal =
  | { code: "probe_not_succeeded"; probeKey: string; state: Exclude<RunProbeState, "succeeded"> }
  | { code: "acceptance_not_granted"; acceptanceState: CollaborationAcceptanceState }
  | { code: "accepted_by_non_requester"; acceptedById: ScoutId | null };

export interface RunProbeStatus {
  probeKey: string;
  kind: RunContractProbe["kind"];
  state: RunProbeState;
  digest?: string;
}

/** Resolves each `doneWhen` probe to its observed state, in contract order. */
export function resolveRunProbes(contract: RunContract, observed: RunObservedState): RunProbeStatus[] {
  return contract.doneWhen.map((probe) => {
    const probeKey = runContractProbeKey(probe);
    const result: RunProbeObservation =
      probe.kind === "check"
        ? evaluateCheckProbe(probe, observed.checkpoint?.subject.branch === contract.writer.branch
          ? observed.checkpoint : undefined)
        : observed.probeResults[probeKey] ?? { state: "pending" };
    return {
      probeKey,
      kind: probe.kind,
      state: result.state,
      ...(result.digest !== undefined ? { digest: result.digest } : {}),
    };
  });
}

/**
 * Every reason the work item may not be called done. Empty means done is allowed.
 * A contract with no probe is refused rather than treated as vacuously green.
 */
export function listRunDoneRefusals(contract: RunContract, observed: RunObservedState): RunDoneRefusal[] {
  const refusals: RunDoneRefusal[] = [];
  const probes = resolveRunProbes(contract, observed);
  if (probes.length === 0) {
    refusals.push({ code: "probe_not_succeeded", probeKey: "", state: "pending" });
  }
  for (const probe of probes) {
    if (probe.state !== "succeeded") {
      refusals.push({ code: "probe_not_succeeded", probeKey: probe.probeKey, state: probe.state });
    }
  }
  if (observed.acceptanceState !== "accepted") {
    refusals.push({ code: "acceptance_not_granted", acceptanceState: observed.acceptanceState });
  } else if (observed.acceptedById !== contract.acceptance.by) {
    refusals.push({ code: "accepted_by_non_requester", acceptedById: observed.acceptedById ?? null });
  }
  return refusals;
}

export type RunStopDecision =
  /** Probes are green and the requester accepted. The only path to `done`. */
  | { act: "done"; reason: "accepted"; probes: RunProbeStatus[] }
  /** Probes are green. Ask the requester for acceptance; start no turn. */
  | { act: "review"; probes: RunProbeStatus[]; doneRefusals: RunDoneRefusal[] }
  /** Hard stop. The work item waits and the next move goes to the requester. */
  | {
      act: "stop";
      reason: Exclude<RunStopReason, "accepted">;
      nextMoveOwnerId: ScoutId;
      probes: RunProbeStatus[];
      doneRefusals: RunDoneRefusal[];
    }
  /** The run may go on. Whether a turn starts is the wake gate's decision. */
  | { act: "continue"; probes: RunProbeStatus[]; doneRefusals: RunDoneRefusal[] };

/**
 * The completion gate. Pure and deterministic.
 *
 * Order of decisions:
 * 1. `cancelled` stops the run.
 * 2. Green probes plus the requester's acceptance is `done`. Nothing else is.
 * 3. A lost writer stops the run.
 * 4. Green probes without acceptance is `review`: no further turn is needed, so
 *    turn budgets do not apply and the next move is already the requester's.
 * 5. A spent budget stops the run, in the fixed order deadline, turns,
 *    zero-delta streak, retries per failing digest, quota.
 * 6. Otherwise the run continues.
 *
 * Acceptance never overrides a red probe, and a green probe never stands in for
 * acceptance: both cases fall through to `stop` or `continue` with the refusals
 * listed.
 */
export function evaluateRunStop(contract: RunContract, observed: RunObservedState): RunStopDecision {
  const probes = resolveRunProbes(contract, observed);
  const doneRefusals = listRunDoneRefusals(contract, observed);
  const stop = (reason: Exclude<RunStopReason, "accepted">): RunStopDecision => ({
    act: "stop",
    reason,
    nextMoveOwnerId: contract.acceptance.by,
    probes,
    doneRefusals,
  });

  if (observed.cancelled) return stop("cancelled");
  if (doneRefusals.length === 0) return { act: "done", reason: "accepted", probes };
  if (observed.writerLost) return stop("writer_lost");

  const allGreen = probes.length > 0 && probes.every((probe) => probe.state === "succeeded");
  if (allGreen) return { act: "review", probes, doneRefusals };

  const budgets = contract.budgets;
  if (observed.now >= budgets.deadlineAt) return stop("deadline");
  if (observed.turns >= budgets.maxTurns) return stop("turns_spent");
  if (observed.zeroDeltaTurns >= budgets.maxZeroDeltaTurns) return stop("zero_delta");
  for (const probe of probes) {
    if (probe.state !== "failed") continue;
    const attempts = observed.retriesByDigest[probe.digest ?? probe.probeKey] ?? 0;
    if (attempts >= budgets.maxRetriesPerFailure) return stop("retries_spent");
  }
  if (observed.quotaNoRung) return stop("quota_no_rung");

  return { act: "continue", probes, doneRefusals };
}

// ---------------------------------------------------------------------------
// Delta: computed, not reported
// ---------------------------------------------------------------------------

/** The facts a turn can move. Narrative (mission log, status posts) is not one. */
export interface RunDeltaSnapshot {
  head: string;
  probeDigests: readonly string[];
  openQuestionCount: number;
}

/**
 * True when a turn moved something: HEAD, the set of probe digests, or the
 * count of open questions. Digest order does not matter.
 */
export function hasRunDelta(previous: RunDeltaSnapshot | null | undefined, current: RunDeltaSnapshot): boolean {
  if (!previous) return true;
  if (previous.head !== current.head) return true;
  if (previous.openQuestionCount !== current.openQuestionCount) return true;
  const before = new Set(previous.probeDigests);
  const after = new Set(current.probeDigests);
  if (before.size !== after.size) return true;
  for (const digest of after) {
    if (!before.has(digest)) return true;
  }
  return false;
}

/** The zero-delta streak after a turn: reset on any delta, otherwise one more. */
export function nextZeroDeltaTurns(
  streak: number,
  previous: RunDeltaSnapshot | null | undefined,
  current: RunDeltaSnapshot,
): number {
  return hasRunDelta(previous, current) ? 0 : streak + 1;
}

/** Omitted identities are bound by the broker, not by a client guessing its transport principal. */
export type RunContractInput = Omit<RunContract, "budgets" | "acceptance"> & {
  budgets: Pick<RunBudgets, "deadlineAt" | "maxTurns"> & Partial<RunBudgets>;
  acceptance?: { by?: string; required: true };
};

export type AskRunContractInput = Omit<RunContractInput, "writer"> & {
  writer: Omit<RunContractWriter, "ownerId"> & { ownerId?: string };
};

type InputContext = { requesterId?: string; ask: boolean; executionMode?: string; workload?: string };

/** Validate before resolution; never persist or fingerprint a placeholder identity. */
export function parseRunContractInput(input: unknown, context: InputContext & { ask: false }): RunContractInput;
export function parseRunContractInput(input: unknown, context: InputContext & { ask: true }): AskRunContractInput;
export function parseRunContractInput(input: unknown, context: InputContext): AskRunContractInput {
  if (!isPlainObject(input)) throw new Error("runContract must be a JSON object");
  const acceptance = input.acceptance === undefined ? { required: true } : input.acceptance;
  const autoRequester = isPlainObject(acceptance) && acceptance.by === undefined;
  const writer = input.writer;
  const autoWriter = context.ask && isPlainObject(writer) && writer.ownerId === undefined;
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
