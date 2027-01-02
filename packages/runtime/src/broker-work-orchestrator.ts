import { invocationWorkId } from "./broker-failed-work.js";
import { checkTrackerInputs } from "./delivery-run-contract.js";
import { contractedPlanRoot } from "./work-plan-contract.js";
import { canonicalRequest } from "./broker-request-receipts.js";
import { execSystemFile } from "./system-probes/exec.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import {
  bindRunContract, parseRunContractInput,
  type RunContract,
  deriveWorkPlanTitle,
  deriveWorkTopology,
  inferWorkPlanMode,
  normalizeWorkTopologyPhase,
  parseWorkWorkerSpec,
  type CollaborationRecord,
  type FlightRecord,
  type InvocationRequest,
  type ScoutAttribution,
  type ScoutDeliverRequest,
  type ScoutDeliverResponse,
  type ScoutOwnedRuntimeCatalog,
  type ScoutRouteTarget,
  type WorkCancelResponse,
  type WorkCoverage,
  type WorkCoveragePolicy,
  type WorkCoverageWaiver,
  type WorkItemRecord,
  type WorkPauseResponse,
  type WorkWorkerChangeResponse,
  type WorkPlanMode,
  type WorkPlanResolvedWorker,
  type WorkPlanRunState,
  type WorkPlanSpec,
  type WorkWatchSummary,
  type WorkPlanWorkerState,
  type WorkRunSummary,
  type WorkStartResponse,
  type WorkTopology,
  type WorkTopologyMember,
} from "@openscout/protocol";

import { resolveLaunchRuntime } from "./broker-runtime-profiles.js";
import type { BrokerWorkSweepService } from "./broker-work-sweeps.js";
import { PROFILE_DEFAULT_HARNESS } from "./harness-adapter/coding-agent-descriptors.js";
import type { DesignSweepParams } from "./vercel-board/design-sweep.js";
import type { WorkRunStore, WorkRunRecord, WorkRunState } from "./work-evidence.js";
import type { WatchService } from "./watch-service.js";
import type { HarnessAccounts } from "./harness-accounts.js";
import {
  describeWorkerRoute,
  describeWorkModelCandidates,
  resolveWorkModelName,
  unconfirmedRouteWarnings,
  workerAnswer,
  type WorkRouteFacts,
} from "./work-worker-routes.js";

const WORK_PLAN_LIFECYCLE_PREFIX = "scout.work.";

const gitWorktreeTimeoutMs = 30_000;

type RootSettlement = "done" | "waiting" | "cancelled";

interface PersistedWorkPlanParams extends WorkCoveragePolicy {
  coverageHeld?: boolean;
  waivers?: WorkCoverageWaiver[];
  /** The plan's watcher, with its assignment once attached. */
  watch?: WorkWatchSummary;
  version: 1;
  kind: "work_plan";
  mode: WorkPlanMode;
  title: string;
  brief: string;
  projectPath: string;
  baseSha?: string | null;
  requesterId: string;
  lead?: string;
  requestId: string | null;
  requestFingerprint: string;
  runContract?: RunContract;
  workers: WorkPlanResolvedWorker[];
  synthesizer: WorkPlanResolvedWorker | null;
  concurrency?: number | null;
  useWorktrees?: boolean;
  synthesisDispatched: boolean;
  failed: boolean;
  cancelReason: string | null;
  rootTerminalSynced?: RootSettlement | null;
  /** Why the operator paused the run. Cleared on resume. */
  pausedReason?: string | null;
  /** Flights stopped by a hand-off or removal; their late callbacks are ignored. */
  retiredFlightIds?: string[];
  /** Preserve the child work link beyond the single visible predecessor. */
  retiredWorkByFlight?: Record<string, string>;
  /** Member commands already applied, keyed by requestId, so a retry does not repeat them. */
  memberCommands?: Record<string, { kind: "add" | "remove" | "reassign"; fingerprint: string; index: number }>;
}

export interface WorkOrchestratorCrewResolution {
  role: string;
  harness: string;
  model?: string | null;
  reasoningEffort?: string | null;
  host?: string | null;
}

export interface PrepareWorkPlanWorktreeInput {
  runId: string;
  workerIndex: number;
  label: string;
  projectPath: string;
  baseSha?: string | null;
  /** When true, verify an already-persisted worktree without recreating it if missing. */
  verifyOnly?: boolean;
}

export interface PreparedWorkPlanWorktree {
  worktreePath: string;
  branchName: string;
}

export interface BrokerWorkOrchestratorDeps {
  nodeId: string;
  operatorActorId: string;
  runs: WorkRunStore;
  workSweeps?: BrokerWorkSweepService;
  defaultProjectPath?: () => string;
  followUrlBase?: () => string;
  acceptDelivery: (request: ScoutDeliverRequest) => Promise<ScoutDeliverResponse>;
  cancelFlight?: (flightId: string, reason: string) => Promise<boolean>;
  upsertWorkItem?: (record: WorkItemRecord) => Promise<void>;
  getWorkItem?: (workId: string) => CollaborationRecord | undefined;
  getFlight?: (flightId: string) => FlightRecord | undefined;
  readFlightReply?: (flight: FlightRecord, invocation?: InvocationRequest) => Promise<string | null> | string | null;
  /** Null when no such role is configured. `unavailable` says why a configured role cannot run now. */
  resolveCrewRole?: (
    role: string, projectPath: string,
  ) => Promise<WorkOrchestratorCrewResolution | { unavailable: string } | null>;
  listConfiguredCrewRoles?: (projectPath: string) => Promise<WorkOrchestratorCrewResolution[]>;
  listReadyHarnesses?: (projectPath: string) => Promise<string[]>;
  /** The catalog dispatch resolves model aliases with. */
  runtimeCatalog?: () => ScoutOwnedRuntimeCatalog | undefined;
  /** The accounts behind this host's harnesses, and the models each one lists. */
  readHarnessAccounts?: () => Promise<HarnessAccounts>;
  prepareWorkerWorktree?: (input: PrepareWorkPlanWorktreeInput) => Promise<PreparedWorkPlanWorktree>;
  /** Resolves and attaches a plan's watcher. */
  watch?: Pick<WatchService, "bind" | "attachBound">;
  now?: () => number;
}

export type DaemonFlightSessionInterruptDisposition = "not_needed" | "interrupt" | "unavailable" | "remote";

export interface DaemonWorkFlightCancellerDeps {
  getFlight: (flightId: string) => FlightRecord | undefined;
  getCurrentFlightForInvocation: (invocationId: string) => FlightRecord | undefined;
  getInvocation: (invocationId: string) => InvocationRequest | undefined;
  persistFlight: (flight: FlightRecord, guard: () => boolean) => Promise<unknown>;
  interruptFlightSession: (
    invocation: InvocationRequest,
    flight: FlightRecord,
    options?: { force?: boolean; attribution?: ScoutAttribution },
  ) => Promise<boolean>;
  /**
   * Forwards cancellation of a remote-owned flight to its home peer broker.
   * Returns true only when the remote peer confirms the flight is cancelled/terminal.
   */
  cancelRemoteFlight?: (
    invocation: InvocationRequest,
    flight: FlightRecord,
    reason: string,
    options?: { force?: boolean },
  ) => Promise<boolean>;
  /**
   * Classifies whether a flight's underlying session needs interruption:
   * - `"not_needed"`: queued/waking, no session ID, or confirmed non-interruptible transport
   * - `"interrupt"`: live local interruptible session is reachable now
   * - `"remote"`: flight is owned by a remote peer broker and must be cancelled there
   * - `"unavailable"`: running flight has a session ID whose endpoint is currently unreachable (keep pending)
   */
  classifySessionInterrupt?: (
    invocation: InvocationRequest,
    flight: FlightRecord,
  ) => DaemonFlightSessionInterruptDisposition;
  now?: () => number;
}

function isTerminalFlightStateName(state: string): boolean {
  return state === "completed" || state === "failed" || state === "cancelled";
}

/**
 * Daemon-side flight canceller for `BrokerWorkOrchestrator`.
 * Tracks session interruption separately from journal cancellation
 * (`metadata.workPlanSessionInterrupted`) so an unavailable endpoint or a
 * throwing/false session interruption stays pending from the first cancel
 * and is retried on the next `cancel()`.
 */
export function createDaemonWorkFlightCanceller(
  deps: DaemonWorkFlightCancellerDeps,
): (flightId: string, reason: string, options?: { force?: boolean; attribution?: ScoutAttribution }) => Promise<boolean> {
  const now = deps.now ?? (() => Date.now());

  return async (flightId: string, reason: string, options?: { force?: boolean; attribution?: ScoutAttribution }): Promise<boolean> => {
    const rawFlight = deps.getFlight(flightId);
    if (!rawFlight) return false;
    const currentForInvocation = deps.getCurrentFlightForInvocation(rawFlight.invocationId);
    const flight = currentForInvocation ?? rawFlight;
    if (flight.state === "completed" || flight.state === "failed") return false;

    const invocation = deps.getInvocation(flight.invocationId);
    const classify = (inv: InvocationRequest | undefined, flt: FlightRecord): DaemonFlightSessionInterruptDisposition => {
      if (!inv) return "unavailable";
      return deps.classifySessionInterrupt ? deps.classifySessionInterrupt(inv, flt) : "interrupt";
    };

    const runInterrupt = async (
      disposition: DaemonFlightSessionInterruptDisposition,
      inv: InvocationRequest,
      flt: FlightRecord,
    ): Promise<boolean> => {
      if (disposition === "remote") {
        if (!deps.cancelRemoteFlight) return false;
        return await deps.cancelRemoteFlight(inv, flt, reason, options);
      }
      if (disposition === "interrupt") {
        return await deps.interruptFlightSession(inv, flt, options);
      }
      return disposition === "not_needed";
    };

    // Retry path: journal already marked cancelled, but session interruption never confirmed.
    // Keep cleanup pending while the endpoint is unavailable or interruption fails.
    if (flight.state === "cancelled") {
      if (flight.metadata?.workPlanSessionInterrupted === true) {
        return false;
      }
      if (!invocation) {
        return false;
      }
      const disposition = classify(invocation, flight);
      if (disposition === "unavailable") {
        return false;
      }
      if (disposition === "interrupt" || disposition === "remote") {
        const interrupted = await runInterrupt(disposition, invocation, flight);
        if (!interrupted) {
          return false;
        }
      }
      const stillCancelled = () => {
        const cur = deps.getCurrentFlightForInvocation(flight.invocationId);
        return Boolean(cur?.id === flight.id && cur.state === "cancelled");
      };
      await deps.persistFlight({
        ...flight,
        metadata: {
          ...flight.metadata,
          workPlanSessionInterrupted: true,
        },
      }, stillCancelled);
      return true;
    }

    const disposition = invocation
      ? classify(invocation, flight)
      : (flight.state === "queued" || flight.state === "waking" ? "not_needed" : "unavailable");
    const stillThisFlight = () => {
      const current = deps.getCurrentFlightForInvocation(flight.invocationId);
      return Boolean(current?.id === flight.id && !isTerminalFlightStateName(current.state));
    };

    await deps.persistFlight({
      ...flight,
      state: "cancelled",
      completedAt: now(),
      error: reason,
      summary: reason,
      metadata: {
        ...flight.metadata,
        workPlanSessionInterrupted: disposition === "not_needed",
      },
    }, stillThisFlight);

    const current = deps.getCurrentFlightForInvocation(flight.invocationId);
    if (current?.id !== flight.id || current.state !== "cancelled") {
      return false;
    }
    if (disposition === "not_needed") {
      return true;
    }
    if (disposition === "unavailable" || !invocation) {
      return false;
    }

    const interrupted = await runInterrupt(disposition, invocation, flight);
    if (!interrupted) {
      return false;
    }

    const stillCancelled = () => {
      const cur = deps.getCurrentFlightForInvocation(flight.invocationId);
      return Boolean(cur?.id === flight.id && cur.state === "cancelled");
    };
    await deps.persistFlight({
      ...current,
      metadata: {
        ...current.metadata,
        workPlanSessionInterrupted: true,
      },
    }, stillCancelled);
    return true;
  };
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function makeHttpError(status: number, message: string, code?: string): Error {
  return Object.assign(new Error(message), { status, ...(code ? { code } : {}) });
}

function isPersistedWorkPlanParams(raw: Record<string, unknown>): raw is Record<string, unknown> & PersistedWorkPlanParams {
  return raw.kind === "work_plan" && raw.version === 1 && Array.isArray(raw.workers);
}

function defaultFollowUrlBase(): string {
  const configured =
    process.env.OPENSCOUT_WEB_PUBLIC_ORIGIN?.trim()
    || process.env.OPENSCOUT_WEB_URL?.trim()
    || "http://127.0.0.1:43120";
  return configured.replace(/\/+$/, "");
}

function buildWorkFollowUrl(base: string, workId: string): string {
  return `${base.replace(/\/+$/, "")}/work/${encodeURIComponent(workId)}`;
}

function fingerprintSpec(
  spec: WorkPlanSpec,
  mode: WorkPlanMode,
  projectPath: string,
  requesterId: string,
): string {
  return sha256Hex(JSON.stringify({
    ...(spec.runContract ? { runContract: canonicalRequest(spec.runContract) } : {}),
    ...(spec.watch === undefined ? {} : { watch: canonicalRequest(spec.watch) }),
    brief: spec.brief.trim(),
    title: spec.title?.trim() ?? null,
    mode,
    projectPath,
    requesterId,
    runId: spec.runId?.trim() || null,
    workers: spec.workers ?? null,
    synthesize: spec.synthesize ?? null,
    optionalIndices: spec.optionalIndices,
    minCompleted: spec.minCompleted,
    ...(mode === "pool" ? { items: spec.items ?? null } : {}),
    ...(mode === "bakeoff" ? { worktrees: spec.worktrees !== false } : {}),
    concurrency: spec.concurrency ?? null,
    lifecycle: spec.lifecycle?.trim() || null,
    representativePage: spec.representativePage?.trim() || null,
    pages: spec.pages ?? null,
    channel: spec.channel?.trim() || null,
    connectionId: spec.connectionId?.trim() || null,
    baseSha: spec.baseSha?.trim() || null,
    role: spec.role?.trim() || null,
    lead: spec.lead?.trim() || null,
  }));
}

function memberToTopologyMember(member: WorkPlanResolvedWorker): WorkTopologyMember {
  const phase = normalizeWorkTopologyPhase(member.state === "planned" ? "queued" : member.state);
  const terminal = phase === "completed" || phase === "failed" || phase === "cancelled";
  return {
    flightId: member.flightId ?? null,
    workId: member.workId ?? null,
    label: member.label,
    agentId: member.agentTarget ?? null,
    harness: member.harness ?? member.profile ?? null,
    role: member.stageRole === "synthesizer" ? "synthesizer" : (member.role ?? member.stageRole),
    state: member.state,
    phase,
    terminal,
    summary: member.summary ?? null,
    error: member.error ?? null,
    startedAt: member.startedAt ?? null,
    completedAt: member.completedAt ?? null,
  };
}

function deriveRunTopology(
  rootWorkId: string,
  mode: WorkPlanMode,
  workers: readonly WorkPlanResolvedWorker[],
  synthesizer: WorkPlanResolvedWorker | null,
): WorkTopology {
  const all = synthesizer ? [...workers, synthesizer] : [...workers];
  return deriveWorkTopology({
    rootWorkId,
    hasChildWorkItems: mode !== "relay" || all.length > 1,
    members: all.map(memberToTopologyMember),
  });
}

function workerLabelFor(
  parsed: ReturnType<typeof parseWorkWorkerSpec>,
  resolved: { harness?: string | null; model?: string | null; profile?: string | null; role?: string | null; agentTarget?: string | null },
): string {
  if (parsed.label) return parsed.label;
  if (resolved.role) return resolved.role;
  if (resolved.profile) return resolved.profile;
  if (resolved.agentTarget) return resolved.agentTarget;
  if (resolved.harness && resolved.model) return `${resolved.harness}/${resolved.model}`;
  return resolved.harness ?? parsed.raw;
}

function buildDeliveryTargetAndExecution(
  worker: WorkPlanResolvedWorker,
): { target: ScoutRouteTarget; execution?: ScoutDeliverRequest["execution"] } {
  if (worker.agentTarget) {
    return {
      target: { kind: "agent_label", label: worker.agentTarget },
      ...(worker.harness || worker.model || worker.reasoningEffort
        ? {
            execution: {
              ...(worker.harness ? { harness: worker.harness as never } : {}),
              ...(worker.model ? { model: worker.model } : {}),
              ...(worker.reasoningEffort ? { reasoningEffort: worker.reasoningEffort } : {}),
              session: "new",
            },
          }
        : {}),
    };
  }

  if (worker.profile) {
    return {
      target: {
        kind: "runtime_profile",
        profile: worker.profile,
        projectPath: worker.projectPath,
        ...(worker.host ? { host: worker.host } : {}),
        ...(worker.reasoningEffort ? { reasoningEffort: worker.reasoningEffort } : {}),
      },
      execution: {
        ...(worker.harness ? { harness: worker.harness as never } : {}),
        ...(worker.model ? { model: worker.model } : {}),
        ...(worker.reasoningEffort ? { reasoningEffort: worker.reasoningEffort } : {}),
        session: "new",
      },
    };
  }

  const effectiveHarness =
    worker.harness
    || (worker.profile ? PROFILE_DEFAULT_HARNESS[worker.profile.toLowerCase()] : undefined);

  return {
    target: {
      kind: "project_path",
      projectPath: worker.projectPath,
      ...(worker.host ? { host: worker.host } : {}),
    },
    execution: {
      ...(effectiveHarness ? { harness: effectiveHarness as never } : {}),
      ...(worker.model ? { model: worker.model } : {}),
      ...(worker.reasoningEffort ? { reasoningEffort: worker.reasoningEffort } : {}),
      session: "new",
    },
  };
}

function sanitizeBranchSegment(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 32) || "worker";
}

function uniqueRunSegment(runId: string): string {
  return `${sanitizeBranchSegment(runId)}-${sha256Hex(runId).slice(0, 8)}`;
}

function previewBakeoffBranchName(runId: string, workerIndex: number, label: string): string {
  return `scout/bakeoff/${uniqueRunSegment(runId)}/${workerIndex + 1}-${sanitizeBranchSegment(label)}`;
}

/**
 * Default git worktree preparer for `--mode bakeoff`.
 * Creates a sibling linked worktree (never nested inside the repo checkout)
 * on a collision-resistant branch `scout/bakeoff/<runId>-<hash>/<n>-<label>`.
 * Verifies repository, branch, and worktree registration before reusing an
 * existing path on retry.
 */
export function createGitBakeoffWorktreePreparer(): (
  input: PrepareWorkPlanWorktreeInput,
) => Promise<PreparedWorkPlanWorktree> {
  return async (input: PrepareWorkPlanWorktreeInput): Promise<PreparedWorkPlanWorktree> => {
    const { stdout: topLevelStdout } = await execSystemFile(
      "git",
      ["-C", input.projectPath, "rev-parse", "--show-toplevel"],
      { timeoutMs: gitWorktreeTimeoutMs },
    );
    const gitRoot = topLevelStdout.trim();
    if (!gitRoot) {
      throw new Error(`Project path "${input.projectPath}" is not inside a git repository.`);
    }

    const { stdout: commonDirStdout } = await execSystemFile(
      "git",
      ["-C", gitRoot, "rev-parse", "--git-common-dir"],
      { timeoutMs: gitWorktreeTimeoutMs },
    );
    const expectedCommonDir = realpathSync(resolve(gitRoot, commonDirStdout.trim()));

    const runSeg = uniqueRunSegment(input.runId);
    const slug = sanitizeBranchSegment(input.label);
    const branchName = previewBakeoffBranchName(input.runId, input.workerIndex, input.label);
    const worktreePath = join(dirname(gitRoot), `${basename(gitRoot)}-bakeoff-${runSeg}-${input.workerIndex + 1}-${slug}`);

    if (existsSync(worktreePath)) {
      let inside = "";
      let candidateCommonDir = "";
      let candidateBranch = "";
      try {
        inside = (await execSystemFile("git", ["-C", worktreePath, "rev-parse", "--is-inside-work-tree"], { timeoutMs: gitWorktreeTimeoutMs })).stdout.trim();
        const rawCommon = (await execSystemFile("git", ["-C", worktreePath, "rev-parse", "--git-common-dir"], { timeoutMs: gitWorktreeTimeoutMs })).stdout.trim();
        candidateCommonDir = realpathSync(resolve(worktreePath, rawCommon));
        candidateBranch = (await execSystemFile("git", ["-C", worktreePath, "rev-parse", "--abbrev-ref", "HEAD"], { timeoutMs: gitWorktreeTimeoutMs })).stdout.trim();
      } catch {
        throw new Error(`Existing path "${worktreePath}" is not a valid git worktree for branch "${branchName}".`);
      }

      const { stdout: listStdout } = await execSystemFile("git", ["-C", gitRoot, "worktree", "list", "--porcelain"], { timeoutMs: gitWorktreeTimeoutMs });
      const realWorktreePath = realpathSync(worktreePath);
      const registeredPaths = listStdout
        .split(/\r?\n/)
        .filter((line) => line.startsWith("worktree "))
        .map((line) => {
          const p = line.slice("worktree ".length).trim();
          try { return realpathSync(p); } catch { return p; }
        });

      if (
        inside !== "true"
        || candidateCommonDir !== expectedCommonDir
        || candidateBranch !== branchName
        || !registeredPaths.includes(realWorktreePath)
      ) {
        throw new Error(`Existing path "${worktreePath}" is not a registered git worktree for branch "${branchName}".`);
      }
      return { worktreePath, branchName };
    }

    if (input.verifyOnly) {
      throw new Error(`Persisted git worktree "${worktreePath}" for branch "${branchName}" is missing; refusing to recreate.`);
    }

    let branchExists = false;
    try {
      await execSystemFile("git", ["-C", gitRoot, "show-ref", "--verify", "--quiet", `refs/heads/${branchName}`], { timeoutMs: gitWorktreeTimeoutMs });
      branchExists = true;
    } catch {
      branchExists = false;
    }

    if (branchExists) {
      await execSystemFile("git", ["-C", gitRoot, "worktree", "add", worktreePath, branchName], { timeoutMs: gitWorktreeTimeoutMs });
    } else {
      const baseRef = input.baseSha?.trim() || "HEAD";
      await execSystemFile("git", ["-C", gitRoot, "worktree", "add", "-b", branchName, worktreePath, baseRef], { timeoutMs: gitWorktreeTimeoutMs });
    }

    return { worktreePath, branchName };
  };
}

function shortItemLabel(item: string): string {
  const singleLine = item.replace(/\s+/g, " ").trim();
  return singleLine.length <= 42 ? singleLine : `${singleLine.slice(0, 39)}...`;
}

function buildBakeoffWorkerPrompt(
  brief: string,
  worker: WorkPlanResolvedWorker,
  totalWorkers: number,
  options: { remoteWorktree?: boolean } = {},
): string {
  const isolationLine = worker.worktreePath && worker.branchName
    ? `You are running in an isolated git worktree at ${worker.worktreePath} on branch ${worker.branchName}. Commit or leave clean changes in your worktree and report verification results.`
    : options.remoteWorktree
      ? `You are running in an isolated git worktree on host ${worker.host}. Commit or leave clean changes in your worktree and report verification results.`
      : "Work independently without assuming what other contenders are doing. Return your implementation plan, edits, and verification results.";
  return [
    brief.trim(),
    "",
    `[Scout Bake-Off · Contender ${worker.index + 1}/${totalWorkers} (${worker.label})]`,
    isolationLine,
  ].join("\n");
}

function buildBakeoffJudgePrompt(brief: string, workers: readonly WorkPlanResolvedWorker[]): string {
  const sections = workers.map((worker, idx) => {
    const meta = [
      `status=${worker.state}`,
      ...(worker.harness ? [`harness=${worker.harness}`] : []),
      ...(worker.branchName ? [`branch=${worker.branchName}`] : []),
      ...(worker.worktreePath ? [`worktree=${worker.worktreePath}`] : []),
    ].join(" ");
    const body =
      worker.output?.trim()
      || worker.summary?.trim()
      || (worker.error ? `ERROR: ${worker.error}` : "(no output recorded)");
    return [
      `### Contender ${idx + 1}: ${worker.label} (${meta})`,
      body,
    ].join("\n");
  });

  return [
    "You are judging an independent Scout bake-off.",
    "Compare each contender's solution, trade-offs, and verification evidence side by side, name one recommended winner, and explain why.",
    "",
    "## Original Brief",
    brief.trim(),
    "",
    "## Contender Submissions",
    sections.join("\n\n"),
  ].join("\n");
}

function buildPoolItemPrompt(brief: string, worker: WorkPlanResolvedWorker, totalItems: number): string {
  return [
    brief.trim(),
    "",
    `[Scout Pool · Item ${worker.index + 1}/${totalItems}]`,
    `Target item: ${worker.item ?? worker.label}`,
    "Complete this item independently and return a concise summary of what changed or what you found.",
  ].join("\n");
}

function buildPanelWorkerPrompt(brief: string, worker: WorkPlanResolvedWorker, totalWorkers: number): string {
  return [
    brief.trim(),
    "",
    `[Scout Swarm Panel · Worker ${worker.index + 1}/${totalWorkers} (${worker.label})]`,
    "Work independently without assuming what other reviewers or workers say. Return your candid findings and concrete recommendation.",
  ].join("\n");
}

function buildSynthesisPrompt(brief: string, workers: readonly WorkPlanResolvedWorker[]): string {
  const sections = workers.map((worker, idx) => {
    const statusLine = `status=${worker.state}` + (worker.harness ? ` harness=${worker.harness}` : "");
    const body =
      worker.output?.trim()
      || worker.summary?.trim()
      || (worker.error ? `ERROR: ${worker.error}` : "(no output recorded)");
    return [
      `### Worker ${idx + 1}: ${worker.label} (${statusLine})`,
      body,
    ].join("\n");
  });

  return [
    "You are synthesizing independent responses from a Scout panel.",
    "Preserve real disagreements explicitly instead of flattening them, call out consensus points, and close with a concrete recommended next step.",
    "",
    "## Original Brief",
    brief.trim(),
    "",
    "## Verbatim Worker Responses",
    sections.join("\n\n"),
  ].join("\n");
}

function buildRelayStagePrompt(
  brief: string,
  stage: WorkPlanResolvedWorker,
  priorStages: readonly WorkPlanResolvedWorker[],
  totalStages: number,
): string {
  if (priorStages.length === 0) {
    return [
      brief.trim(),
      "",
      `[Scout Relay · Stage 1/${totalStages} (${stage.label})]`,
      "Complete your stage clearly so the next specialist stage can build directly on your output.",
    ].join("\n");
  }

  const history = priorStages.map((prev, idx) => {
    const body = prev.output?.trim() || prev.summary?.trim() || "(no output recorded)";
    return `### Stage ${idx + 1}: ${prev.label}\n${body}`;
  });

  return [
    brief.trim(),
    "",
    `[Scout Relay · Stage ${stage.stageIndex + 1}/${totalStages} (${stage.label})]`,
    "Build on the prior stage outputs below and return your stage's concrete deliverables.",
    "",
    "## Prior Stage Outputs",
    history.join("\n\n"),
  ].join("\n");
}

function nextAttempt(prior: WorkPlanResolvedWorker, at: number) {
  return {
    workId: null, invocationId: null, flightId: null,
    state: "planned" as const,
    summary: null, output: null, error: null, startedAt: null, completedAt: null, answered: null,
    attempt: (prior.attempt ?? 0) + 1,
    reassignedFrom: {
      label: prior.label,
      summary: prior.summary, output: prior.output, error: prior.error,
      agentTarget: prior.agentTarget ?? null,
      flightId: prior.flightId ?? null,
      workId: prior.workId ?? null,
      state: isTerminalWorkerState(prior.state) ? prior.state : "cancelled" as const,
      at,
    },
  };
}

function coverageOf(
  mode: WorkPlanMode,
  workers: readonly WorkPlanResolvedWorker[],
  policy: WorkCoveragePolicy & { waivers?: WorkCoverageWaiver[] },
): WorkCoverage | undefined {
  if (mode === "relay" || mode === "sweep") return undefined;
  const optionalIndices = policy.optionalIndices ?? [];
  const waivers = policy.waivers ?? [];
  const excluded = new Set([...optionalIndices, ...waivers.map((w) => w.index)]);
  const gaps: number[] = [];
  let completed = 0;
  for (const worker of workers) {
    if (excluded.has(worker.index)) continue;
    if (worker.state === "completed") completed++;
    if (worker.state === "failed" || worker.state === "cancelled"
      || (worker.state === "planned" && worker.reassignedFrom)) gaps.push(worker.index);
  }
  const total = workers.length - excluded.size;
  const minCompleted = policy.minCompleted ?? (mode === "pool" ? total : 1);
  return { total, completed, minCompleted, optionalIndices, waivers, gaps, met: completed >= minCompleted,
    canWaive: total > (policy.minCompleted ?? 1) };
}

// The store's "completed" means settled, not successful. Recompute from durable
// members even for older runs whose failed bit only reflected synthesis.
function teamOutcome(params: PersistedWorkPlanParams): WorkPlanRunState {
  const coverage = coverageOf(params.mode, params.workers, params)!;
  if (params.workers.every((w) => w.state === "cancelled")) return "cancelled";
  if (!coverage.met) return params.workers.some((w) => w.state === "completed") ? "partial" : "failed";
  if (params.synthesizer?.state === "cancelled") return "cancelled";
  if (params.synthesizer && params.synthesizer.state !== "completed") return "failed";
  return "completed";
}

function runStateOf(run: WorkRunRecord, params: PersistedWorkPlanParams): WorkPlanRunState {
  if (run.state === "cancelled") return "cancelled";
  if (run.state === "paused") return params.coverageHeld ? "partial" : "paused";
  if (run.state === "completed") {
    if (params.mode === "pool" || params.mode === "panel" || params.mode === "bakeoff") {
      const outcome = teamOutcome(params);
      if (outcome !== "completed") return outcome;
    }
    return params.failed ? "failed" : "completed";
  }
  return "active";
}

function isTerminalWorkerState(state: WorkPlanWorkerState): boolean {
  return state === "completed" || state === "failed" || state === "cancelled";
}

/**
 * Runtime orchestrator backing `POST /v1/work/start`, `GET /v1/work/runs*`,
 * and `POST /v1/work/:id/cancel`. Persists multi-agent runs in `work_runs`,
 * dispatches child asks via `deliveryAcceptanceService`, and advances fan-in
 * synthesis and sequential relay stages atomically on flight completion.
 */
export class BrokerWorkOrchestrator {
  private readonly now: () => number;
  private readonly runLocks = new Map<string, Promise<unknown>>();
  private readonly inFlightRequests = new Map<string, { fingerprint: string; promise: Promise<WorkStartResponse> }>();
  private readonly startingRuns = new Map<string, Promise<unknown>>();
  private readonly cancelRequestedCounts = new Map<string, number>();
  private readonly inFlightWorkerDispatches = new Set<string>();

  constructor(private readonly deps: BrokerWorkOrchestratorDeps) {
    this.now = deps.now ?? (() => Date.now());
  }

  private markCancelRequested(runId: string): void {
    this.cancelRequestedCounts.set(runId, (this.cancelRequestedCounts.get(runId) ?? 0) + 1);
  }

  private unmarkCancelRequested(runId: string): void {
    const next = (this.cancelRequestedCounts.get(runId) ?? 1) - 1;
    if (next <= 0) {
      this.cancelRequestedCounts.delete(runId);
    } else {
      this.cancelRequestedCounts.set(runId, next);
    }
  }

  private isCancelRequested(runId: string): boolean {
    return (this.cancelRequestedCounts.get(runId) ?? 0) > 0;
  }

  private followUrl(workId: string): string {
    const base = this.deps.followUrlBase?.() ?? defaultFollowUrlBase();
    return buildWorkFollowUrl(base, workId);
  }

  private async withRunLock<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const prior = this.runLocks.get(runId) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const chain = prior.catch(() => undefined).then(() => gate);
    this.runLocks.set(runId, chain);
    await prior.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release();
      if (this.runLocks.get(runId) === chain) {
        this.runLocks.delete(runId);
      }
    }
  }

  /** A failed account read leaves every route unverified. It never stops a plan. */
  private async routeFacts(): Promise<WorkRouteFacts> {
    const accounts = (await this.deps.readHarnessAccounts?.().catch(() => undefined)) ?? {};
    return { catalog: this.deps.runtimeCatalog?.(), accounts };
  }

  /** A bare name that is no role, profile or harness: one known model, or an error that lists the choices. */
  private workerForModelName(name: string, facts: WorkRouteFacts): { harness: string; model: string } {
    const resolution = resolveWorkModelName(name, facts);
    if (resolution.kind === "match") return resolution.candidate;
    const choices = resolution.candidates.length ? `\n${describeWorkModelCandidates(resolution.candidates, facts)}` : "";
    if (resolution.kind === "ambiguous") {
      throw makeHttpError(400, `"${name}" matches ${resolution.candidates.length} models. Name one of these workers:${choices}`, "ambiguous_model_name");
    }
    throw makeHttpError(
      400,
      `"${name}" is not a crew role, profile, harness or model Scout knows. Bind a role with "scout crew set ${name} <runtime>", or pass a harness, profile or <harness>/<model> (e.g. codex, claude, opus).`
        + (choices && ` Models with a similar name:${choices}`),
      "unknown_crew_role",
    );
  }

  private async resolveSingleWorker(
    rawToken: string,
    options: {
      facts: WorkRouteFacts;
      index: number;
      stageRole: "worker" | "synthesizer" | "stage";
      stageIndex: number;
      projectPath: string;
    },
  ): Promise<WorkPlanResolvedWorker> {
    let parsed: ReturnType<typeof parseWorkWorkerSpec>;
    try {
      parsed = parseWorkWorkerSpec(rawToken);
    } catch (error) {
      throw makeHttpError(400, error instanceof Error ? error.message : String(error), "invalid_worker_spec");
    }

    if (parsed.kind === "role" && parsed.role) {
      const crew = await this.deps.resolveCrewRole?.(parsed.role, options.projectPath);
      if (crew && "unavailable" in crew) throw makeHttpError(400, crew.unavailable, "crew_role_unavailable");
      if (crew) return {
        index: options.index,
        label: workerLabelFor(parsed, { role: crew.role, harness: crew.harness, model: crew.model }),
        raw: parsed.raw,
        stageRole: options.stageRole,
        stageIndex: options.stageIndex,
        resolutionSource: "crew",
        role: crew.role,
        profile: null,
        harness: crew.harness,
        model: crew.model ?? null,
        reasoningEffort: crew.reasoningEffort ?? null,
        host: parsed.host ?? crew.host ?? null,
        agentTarget: null,
        projectPath: options.projectPath,
        workId: null,
        invocationId: null,
        flightId: null,
        state: "planned",
      };
      parsed = { ...parsed, kind: "runtime", ...this.workerForModelName(parsed.role, options.facts) };
    }

    if (parsed.kind === "profile") {
      return {
        index: options.index,
        label: workerLabelFor(parsed, { profile: parsed.profile }),
        raw: parsed.raw,
        stageRole: options.stageRole,
        stageIndex: options.stageIndex,
        resolutionSource: "profile",
        role: null,
        profile: parsed.profile ?? null,
        harness: parsed.profile ? (PROFILE_DEFAULT_HARNESS[parsed.profile] ?? null) : null,
        model: null,
        reasoningEffort: null,
        host: parsed.host ?? null,
        agentTarget: null,
        projectPath: options.projectPath,
        workId: null,
        invocationId: null,
        flightId: null,
        state: "planned",
      };
    }

    if (parsed.kind === "agent") {
      return {
        index: options.index,
        label: workerLabelFor(parsed, { agentTarget: parsed.agentTarget }),
        raw: parsed.raw,
        stageRole: options.stageRole,
        stageIndex: options.stageIndex,
        resolutionSource: "agent",
        role: null,
        profile: null,
        harness: null,
        model: null,
        reasoningEffort: null,
        host: null,
        agentTarget: parsed.agentTarget ?? null,
        projectPath: options.projectPath,
        workId: null,
        invocationId: null,
        flightId: null,
        state: "planned",
      };
    }

    return {
      index: options.index,
      label: workerLabelFor(parsed, { harness: parsed.harness, model: parsed.model }),
      raw: parsed.raw,
      stageRole: options.stageRole,
      stageIndex: options.stageIndex,
      resolutionSource: "runtime",
      role: null,
      profile: null,
      harness: parsed.harness ?? null,
      model: parsed.model ?? null,
      reasoningEffort: parsed.reasoningEffort ?? null,
      host: parsed.host ?? null,
      agentTarget: null,
      projectPath: options.projectPath,
      workId: null,
      invocationId: null,
      flightId: null,
      state: "planned",
    };
  }

  private async autoResolveWorkers(
    mode: "panel" | "relay" | "bakeoff" | "pool",
    projectPath: string,
    warnings: string[],
  ): Promise<{ workers: WorkPlanResolvedWorker[]; defaultSynthesizer: WorkPlanResolvedWorker | null }> {
    const crewRoles = (await this.deps.listConfiguredCrewRoles?.(projectPath).catch(() => [])) ?? [];
    const workers: WorkPlanResolvedWorker[] = [];
    const stageRole = mode === "relay" ? "stage" : "worker";

    if (crewRoles.length >= 2) {
      const selected = crewRoles.slice(0, 3);
      for (let i = 0; i < selected.length; i += 1) {
        const entry = selected[i]!;
        workers.push({
          index: i,
          label: entry.role,
          raw: entry.role,
          stageRole,
          stageIndex: mode === "relay" ? i : 0,
          resolutionSource: "auto",
          role: entry.role,
          profile: null,
          harness: entry.harness,
          model: entry.model ?? null,
          reasoningEffort: entry.reasoningEffort ?? null,
          host: entry.host ?? null,
          agentTarget: null,
          projectPath,
          workId: null,
          invocationId: null,
          flightId: null,
          state: "planned",
        });
      }
    } else {
      const readyHarnesses = (await this.deps.listReadyHarnesses?.(projectPath).catch(() => [])) ?? [];
      const distinct = Array.from(new Set(readyHarnesses.map((h) => h.trim().toLowerCase()).filter(Boolean)));
      if (distinct.length === 0) {
        throw makeHttpError(
          400,
          "No configured crew roles or ready harnesses found. Pass --workers <codex,claude,...> or configure roles with \"scout crew set\".",
          "no_workers_available",
        );
      }
      const selected = distinct.slice(0, 3);
      if (selected.length === 1) {
        warnings.push(`Only one ready harness (${selected[0]}) was detected; pass --workers to target additional runtimes or hosts.`);
      }
      for (let i = 0; i < selected.length; i += 1) {
        const harness = selected[i]!;
        workers.push({
          index: i,
          label: harness,
          raw: harness,
          stageRole,
          stageIndex: mode === "relay" ? i : 0,
          resolutionSource: "auto",
          role: null,
          profile: null,
          harness,
          model: null,
          reasoningEffort: null,
          host: null,
          agentTarget: null,
          projectPath,
          workId: null,
          invocationId: null,
          flightId: null,
          state: "planned",
        });
      }
    }

    let defaultSynthesizer: WorkPlanResolvedWorker | null = null;
    if (mode === "panel" && workers.length >= 2) {
      const synthCrew = crewRoles.find((r) => r.role === "architect" || r.role === "advisor") ?? crewRoles[0];
      if (synthCrew) {
        defaultSynthesizer = {
          index: workers.length,
          label: `synthesizer (${synthCrew.role})`,
          raw: synthCrew.role,
          stageRole: "synthesizer",
          stageIndex: 1,
          resolutionSource: "auto",
          role: synthCrew.role,
          profile: null,
          harness: synthCrew.harness,
          model: synthCrew.model ?? null,
          reasoningEffort: synthCrew.reasoningEffort ?? null,
          host: synthCrew.host ?? null,
          agentTarget: null,
          projectPath,
          workId: null,
          invocationId: null,
          flightId: null,
          state: "planned",
        };
      } else {
        const first = workers[0]!;
        defaultSynthesizer = {
          index: workers.length,
          label: `synthesizer (${first.label})`,
          raw: first.raw,
          stageRole: "synthesizer",
          stageIndex: 1,
          resolutionSource: "auto",
          role: null,
          profile: first.profile ?? null,
          harness: first.harness ?? null,
          model: first.model ?? null,
          reasoningEffort: first.reasoningEffort ?? null,
          host: first.host ?? null,
          agentTarget: first.agentTarget ?? null,
          projectPath,
          workId: null,
          invocationId: null,
          flightId: null,
          state: "planned",
        };
      }
    }

    return { workers, defaultSynthesizer };
  }

  private findRunByRequestId(requestId: string): { run: WorkRunRecord; params: PersistedWorkPlanParams } | null {
    for (const run of this.deps.runs.listRuns()) {
      if (!isPersistedWorkPlanParams(run.params)) continue;
      if (run.params.requestId === requestId) {
        return { run, params: run.params };
      }
    }
    return null;
  }

  private findSweepByRequestId(requestId: string): { run: WorkRunRecord; params: DesignSweepParams } | null {
    if (!this.deps.workSweeps) return null;
    for (const item of this.deps.workSweeps.list()) {
      if (item.params.requestId === requestId) {
        return { run: item.run, params: item.params };
      }
    }
    return null;
  }

  private needsWorkerDispatch(worker: WorkPlanResolvedWorker | undefined): boolean {
    if (!worker) return false;
    return worker.state === "planned" || (worker.state === "queued" && !worker.flightId);
  }

  private hasUnstartedInitialWork(run: WorkRunRecord, params: PersistedWorkPlanParams): boolean {
    if (run.state !== "active") return false;
    if (params.mode === "panel" || params.mode === "bakeoff") {
      return params.workers.some((worker) => this.needsWorkerDispatch(worker));
    }
    if (params.mode === "relay") {
      return this.needsWorkerDispatch(params.workers[0]);
    }
    if (params.mode === "pool") {
      return params.workers.every((worker) => worker.state === "planned");
    }
    return false;
  }

  private workerDispatchKey(runId: string, idx: number): string {
    return `${runId}:${idx}`;
  }

  private findPendingPoolDispatchIndices(runId: string, params: PersistedWorkPlanParams): number[] {
    if (params.mode !== "pool") return [];
    const cap = Math.max(1, params.concurrency ?? params.workers.length);
    const strandedQueued: number[] = [];
    let liveInFlight = 0;

    for (let i = 0; i < params.workers.length; i += 1) {
      const worker = params.workers[i]!;
      if (isTerminalWorkerState(worker.state)) continue;
      const activeDispatch = this.inFlightWorkerDispatches.has(this.workerDispatchKey(runId, i));
      if (activeDispatch) {
        liveInFlight += 1;
      } else if (worker.state === "queued" && !worker.flightId) {
        strandedQueued.push(i);
      } else if (worker.state !== "planned") {
        liveInFlight += 1;
      }
    }

    const slotsRemaining = Math.max(0, cap - liveInFlight);
    if (slotsRemaining === 0) return [];

    const selected: number[] = strandedQueued.slice(0, slotsRemaining);
    for (let i = 0; i < params.workers.length && selected.length < slotsRemaining; i += 1) {
      if (params.workers[i]!.state === "planned" && !this.inFlightWorkerDispatches.has(this.workerDispatchKey(runId, i))) {
        selected.push(i);
      }
    }
    return selected;
  }

  private findPendingRelayStageIndex(params: PersistedWorkPlanParams): number {
    if (params.mode !== "relay") return -1;
    for (let i = 0; i < params.workers.length; i += 1) {
      const worker = params.workers[i]!;
      if (worker.state === "completed") continue;
      if (this.needsWorkerDispatch(worker)) return i;
      return -1;
    }
    return -1;
  }

  private hasPendingCancelWork(run: WorkRunRecord, params: PersistedWorkPlanParams): boolean {
    if (params.workers.some((worker) => !isTerminalWorkerState(worker.state))) return true;
    if (params.synthesizer && !isTerminalWorkerState(params.synthesizer.state)) return true;
    if (this.deps.getWorkItem && this.deps.getWorkItem(run.rootWorkId)?.state === "working") return true;
    return false;
  }

  private toSweepSummary(run: WorkRunRecord, params: DesignSweepParams): WorkRunSummary {
    const title = params.title?.trim() || deriveWorkPlanTitle(params.brief || run.id);
    const calibrationOpen = params.calibrationOpenedAt !== null;
    const workers: WorkPlanResolvedWorker[] = params.pages.map((page, index) => {
      const isRep = page.pageKey === params.representativePage;
      let state: WorkPlanWorkerState;
      if (run.state === "cancelled") {
        state = "cancelled";
      } else if (run.state === "completed") {
        state = "completed";
      } else if (isRep) {
        state = calibrationOpen ? "completed" : "running";
      } else {
        state = calibrationOpen ? "running" : "queued";
      }
      return {
        index,
        label: page.title || page.route || page.pageKey,
        raw: page.pageKey,
        stageRole: "page",
        stageIndex: isRep ? 0 : 1,
        resolutionSource: "auto",
        role: isRep ? "representative" : "sibling",
        profile: null,
        harness: null,
        model: null,
        reasoningEffort: null,
        host: null,
        agentTarget: null,
        projectPath: params.repoRoot,
        workId: page.workId,
        invocationId: null,
        flightId: null,
        state,
      };
    });

    const topology = deriveWorkTopology({
      rootWorkId: run.rootWorkId,
      sweepRunId: run.id,
      boardChannel: params.channel,
      hasChildWorkItems: true,
      members: workers.map(memberToTopologyMember),
    });

    const runState: WorkPlanRunState =
      run.state === "cancelled"
        ? "cancelled"
        : run.state === "paused"
          ? "paused"
          : run.state === "completed"
            ? "completed"
            : "active";

    return {
      runId: run.id,
      workId: run.rootWorkId,
      mode: "sweep",
      title,
      brief: params.brief,
      projectPath: params.repoRoot,
      state: runState,
      followUrl: this.followUrl(run.rootWorkId),
      topology,
      workers,
      synthesizer: null,
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
    };
  }

  private findRunByIdOrWorkId(id: string): { run: WorkRunRecord; params: PersistedWorkPlanParams } | null {
    const direct = this.deps.runs.getRun(id);
    if (direct && isPersistedWorkPlanParams(direct.params)) {
      return { run: direct, params: direct.params };
    }
    const byWork = this.deps.runs.listRuns({ rootWorkId: id });
    for (const run of byWork) {
      if (isPersistedWorkPlanParams(run.params)) {
        return { run, params: run.params };
      }
    }
    return null;
  }

  private withRoute(worker: WorkPlanResolvedWorker, facts: WorkRouteFacts): WorkPlanResolvedWorker {
    return { ...worker, route: describeWorkerRoute(worker, facts) };
  }

  /** A harness can report its model just after the flight completes, so one run's detail looks again. */
  private readonly withLateAnswer = (worker: WorkPlanResolvedWorker): WorkPlanResolvedWorker => {
    if (worker.state !== "completed" || worker.answered?.model || !worker.flightId) return worker;
    const answered = workerAnswer(this.deps.getFlight?.(worker.flightId));
    return answered ? { ...worker, answered } : worker;
  };

  /** Name what a worker runs, on a response only: a persisted model would override the profile at dispatch. */
  private readonly withRuntime = (worker: WorkPlanResolvedWorker): WorkPlanResolvedWorker => {
    const { harness, model } = resolveLaunchRuntime(worker, this.deps.runtimeCatalog?.());
    return { ...worker, harness, resolvedModel: model };
  };

  private toSummary(run: WorkRunRecord, params: PersistedWorkPlanParams): WorkRunSummary {
    // Refresh live flight states from the runtime registry when available.
    const refreshWorker = (worker: WorkPlanResolvedWorker): WorkPlanResolvedWorker => {
      if (isTerminalWorkerState(worker.state) || !worker.flightId || !this.deps.getFlight) return worker;
      const live = this.deps.getFlight(worker.flightId);
      if (!live) return worker;
      if (live.state === "cancelled" && live.metadata?.workPlanSessionInterrupted === false) {
        return worker;
      }
      const phase = normalizeWorkTopologyPhase(live.state);
      return {
        ...worker,
        state: phase as WorkPlanWorkerState,
        summary: live.summary ?? worker.summary ?? null,
        error: live.error ?? worker.error ?? null,
        startedAt: live.startedAt ?? worker.startedAt ?? null,
        completedAt: live.completedAt ?? worker.completedAt ?? null,
        answered: workerAnswer(live) ?? worker.answered ?? null,
      };
    };

    const workers = params.workers.map(refreshWorker).map(this.withRuntime);
    const synthesizer = params.synthesizer ? this.withRuntime(refreshWorker(params.synthesizer)) : null;
    const topology = deriveRunTopology(run.rootWorkId, params.mode, workers, synthesizer);
    return {
      runId: run.id,
      workId: run.rootWorkId,
      mode: params.mode,
      title: params.title,
      brief: params.brief,
      projectPath: params.projectPath,
      state: runStateOf(run, params),
      coverage: coverageOf(params.mode, workers, params),
      followUrl: this.followUrl(run.rootWorkId),
      topology,
      workers,
      synthesizer,
      ...(params.mode === "pool" ? { concurrency: params.concurrency ?? null } : {}),
      ...(params.mode === "bakeoff" ? { worktrees: Boolean(params.useWorktrees) } : {}),
      ...(run.state === "paused" ? { pausedReason: params.pausedReason ?? null } : {}),
      ...(params.watch ? { watch: params.watch } : {}),
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
    };
  }

  /** Check a plan's watcher before anything starts. */
  private async resolveWatch(spec: WorkPlanSpec, workId: string, projectPath: string): Promise<WorkWatchSummary | undefined> {
    if (spec.watch === undefined) return undefined;
    if (!this.deps.watch) throw makeHttpError(503, "Watchers are unavailable on this runtime.", "watchers_unavailable");
    try {
      return { ...await this.deps.watch.bind({ watch: spec.watch, scope: { kind: "mission", missionId: workId }, projectRoot: projectPath }), assignmentId: null };
    } catch (error) {
      throw makeHttpError(400, error instanceof Error ? error.message : String(error), "invalid_watch");
    }
  }

  /** Attach before the first worker starts, so the watcher's baseline is the code they start from. A failure never stops the plan. */
  private attachWatch(workId: string, requesterId: string, watch: WorkWatchSummary, warnings: string[]): WorkWatchSummary {
    const { assignmentId, ...binding } = watch;
    try {
      return {
        ...binding,
        assignmentId: assignmentId
          ?? this.deps.watch!.attachBound({ scope: { kind: "mission", missionId: workId }, assignedById: requesterId }, binding).id,
      };
    } catch (error) {
      warnings.push(`The watcher was not attached: ${error instanceof Error ? error.message : String(error)}`);
      return watch;
    }
  }

  private async upsertRootWorkItem(input: {
    workId: string;
    runId: string;
    mode: WorkPlanMode;
    title: string;
    brief: string;
    requesterId: string;
    runContract?: RunContract;
    state: WorkItemRecord["state"];
    waitingLabel?: string;
    summary?: string | null;
    createdAt: number;
    updatedAt: number;
  }): Promise<void> {
    if (!this.deps.upsertWorkItem) return;
    const existing = this.deps.getWorkItem?.(input.workId);
    if (existing?.kind === "work_item" && existing.acceptanceState === "accepted") return;
    const baseMeta = existing?.metadata ?? {};
    const createdAt = existing?.createdAt ?? input.createdAt;
    const record: WorkItemRecord = {
      id: input.workId,
      kind: "work_item",
      title: input.title,
      summary: input.summary ?? input.brief,
      createdById: existing?.createdById ?? input.requesterId,
      ownerId: existing?.ownerId ?? input.requesterId,
      nextMoveOwnerId: input.state === "waiting" ? input.requesterId
        : existing?.nextMoveOwnerId ?? existing?.ownerId ?? input.requesterId,
      ...(input.state === "waiting" ? {
        waitingOn: { kind: "actor" as const, label: input.waitingLabel ?? "Reassign or waive coverage gaps and resume", targetId: input.requesterId },
      } : {}),
      state: input.state,
      acceptanceState: "none",
      priority: existing?.priority ?? "normal",
      labels: Array.from(new Set([...(existing?.labels ?? []), "swarm", input.mode])),
      createdAt,
      // A flight can report a finish time older than the record it settles.
      updatedAt: Math.max(input.updatedAt, createdAt),
      metadata: {
        ...baseMeta,
        workPlanRunId: input.runId,
        workPlanMode: input.mode,
      },
    };
    if (input.runContract && existing && ((input.state === "working" && existing.state !== "waiting") || existing.state === "done")) return;
    await this.deps.upsertWorkItem(input.runContract
      ? contractedPlanRoot(record, input.runContract, existing?.kind === "work_item" ? existing : undefined)
      : record);
  }

  private async dispatchWorker(
    runId: string,
    rootWorkId: string,
    mode: WorkPlanMode,
    requesterId: string,
    worker: WorkPlanResolvedWorker,
    body: string,
    title: string,
    options: { askWorkspace?: "new_worktree" } = {},
  ): Promise<WorkPlanResolvedWorker> {
    const { target, execution } = buildDeliveryTargetAndExecution(worker);
    const attempt = worker.attempt ?? 0;
    const reqId = `workplan-${runId}-${worker.stageRole}-${worker.index}${attempt > 0 ? `-handoff-${attempt}` : ""}`;
    if (worker.handoffNote?.trim()) {
      body = `${body}\n\n${worker.handoffNote.trim()}`;
    }
    const childTitle =
      worker.stageRole === "synthesizer"
        ? (mode === "bakeoff" ? `Judge: ${worker.label}` : `Synthesize: ${worker.label}`)
        : worker.stageRole === "item"
          ? `Item ${worker.index + 1}: ${shortItemLabel(worker.item ?? worker.label)}`
          : mode === "bakeoff"
            ? `Contender ${worker.index + 1}: ${worker.label}`
            : mode === "relay"
              ? `Stage ${worker.stageIndex + 1}: ${worker.label}`
              : `${worker.label}`;

    try {
      const response = await this.deps.acceptDelivery({
        requestId: reqId,
        requesterId,
        requesterNodeId: this.deps.nodeId,
        intent: "consult",
        body,
        target,
        ensureAwake: true,
        ...(execution ? { execution } : {}),
        labels: ["swarm", mode, worker.stageRole],
        workItem: {
          title: childTitle,
          parentId: rootWorkId,
          labels: ["swarm", mode, worker.stageRole],
        },
        invocationMetadata: {
          workPlanRunId: runId,
          workPlanRootWorkId: rootWorkId,
          workPlanMode: mode,
          workPlanStageRole: worker.stageRole,
          workPlanWorkerIndex: worker.index,
          workPlanAttempt: attempt,
          workPlanStageIndex: worker.stageIndex,
          ...(options.askWorkspace ? { askWorkspace: options.askWorkspace } : {}),
          // Clients name the swarm from this, not from a stage's prompt.
          ...(title.trim() ? { workPlanTitle: title.trim() } : {}),
        },
      });

      if (!response.accepted) {
        const rejectReason =
          response.kind === "rejected"
            ? (response.remediation?.detail || response.reason)
            : (response.remediation?.detail || "Target requires routing clarification.");
        return {
          ...worker,
          state: "failed",
          error: rejectReason || "Runtime did not accept dispatch for this worker.",
          completedAt: this.now(),
        };
      }

      const flight = response.flight;
      const flightId = flight?.id ?? response.receipt?.flightId ?? null;
      const invocationId = flight?.invocationId ?? null;
      const flightWorkId = typeof flight?.metadata?.collaborationRecordId === "string"
        ? flight.metadata.collaborationRecordId
        : null;
      const childWorkId = response.workItem?.id ?? flightWorkId ?? worker.workId ?? null;

      return {
        ...worker,
        workId: childWorkId,
        invocationId,
        flightId,
        state: (flight ? normalizeWorkTopologyPhase(flight.state) : "queued") as WorkPlanWorkerState,
        startedAt: flight?.startedAt ?? this.now(),
        summary: flight?.summary ?? null,
        output: flight?.output ?? null,
        completedAt: flight?.completedAt ?? null,
        error: flight?.error ?? null,
      };
    } catch (error) {
      return {
        ...worker,
        state: "failed",
        error: error instanceof Error ? error.message : String(error),
        completedAt: this.now(),
      };
    }
  }

  private completeInitialStartup(runId: string, warnings: string[]): Promise<WorkStartResponse> {
    const existingStartup = this.startingRuns.get(runId);
    if (existingStartup) {
      return existingStartup as Promise<WorkStartResponse>;
    }

    const startupPromise = (async (): Promise<WorkStartResponse> => {
      const initial = this.deps.runs.getRun(runId);
      if (!initial || !isPersistedWorkPlanParams(initial.params)) {
        throw makeHttpError(500, `Work run ${runId} disappeared during startup.`);
      }
      if (initial.state !== "active") {
        const summary = this.toSummary(initial, initial.params);
        return {
          dryRun: false,
          ...summary,
          ...(warnings.length > 0 ? { warnings } : {}),
        };
      }

      const initialParams = initial.params;
      const { mode, title, brief, requesterId } = initialParams;
      const workId = initial.rootWorkId;

      await this.upsertRootWorkItem({
        workId,
        runId,
        mode,
        title,
        brief,
        requesterId,
        runContract: initialParams.runContract,
        state: "working",
        createdAt: initial.createdAt,
        updatedAt: this.now(),
      });

      // Re-check run state after awaiting root work item upsert: if cancel() arrived,
      // abort before dispatching a single worker flight.
      const afterUpsert = this.deps.runs.getRun(runId);
      if (!afterUpsert || !isPersistedWorkPlanParams(afterUpsert.params)) {
        throw makeHttpError(500, `Work run ${runId} disappeared during startup.`);
      }
      if (this.isCancelRequested(runId) || afterUpsert.state !== "active") {
        return this.withRunLock(runId, async () => {
          let current = this.deps.runs.getRun(runId);
          if (!current || !isPersistedWorkPlanParams(current.params)) {
            throw makeHttpError(500, `Work run ${runId} disappeared during startup.`);
          }
          if (this.isCancelRequested(runId) && current.state === "active") {
            current = this.deps.runs.setRunState(runId, "cancelled");
          }
          const summary = this.toSummary(current, current.params as unknown as PersistedWorkPlanParams);
          return {
            dryRun: false,
            ...summary,
            ...(warnings.length > 0 ? { warnings } : {}),
          };
        });
      }

      const afterUpsertParams = afterUpsert.params;
      if (afterUpsertParams.watch && !afterUpsertParams.watch.assignmentId) {
        // Later writes start from the saved params, so the assignment is saved here.
        afterUpsertParams.watch = this.attachWatch(workId, requesterId, afterUpsertParams.watch, warnings);
        this.deps.runs.updateRunParams(runId, afterUpsertParams as unknown as Record<string, unknown>);
      }
      const currentWorkers = afterUpsertParams.workers;
      const updatedWorkers = [...currentWorkers];
      const dispatchedIndices = new Set<number>();

      if (mode === "panel" || mode === "bakeoff") {
        const dispatched = await Promise.all(
          currentWorkers.map(async (worker, idx) => {
            if (!this.needsWorkerDispatch(worker)) return worker;
            if (this.isCancelRequested(runId) || this.deps.runs.getRun(runId)?.state !== "active") return worker;

            let targetWorker = worker;
            const remoteWorktree = mode === "bakeoff" && Boolean(afterUpsertParams.useWorktrees) && Boolean(targetWorker.host);
            if (mode === "bakeoff" && afterUpsertParams.useWorktrees && !targetWorker.host && this.deps.prepareWorkerWorktree) {
              try {
                const prepared = await this.deps.prepareWorkerWorktree({
                  runId,
                  workerIndex: idx,
                  label: targetWorker.label,
                  projectPath: afterUpsertParams.projectPath,
                  baseSha: afterUpsertParams.baseSha,
                  verifyOnly: Boolean(targetWorker.worktreePath),
                });
                if (
                  (targetWorker.worktreePath && targetWorker.worktreePath !== prepared.worktreePath)
                  || (targetWorker.branchName && targetWorker.branchName !== prepared.branchName)
                ) {
                  throw new Error(
                    `Prepared worktree (${prepared.worktreePath} on ${prepared.branchName}) does not match persisted bake-off checkout (${targetWorker.worktreePath} on ${targetWorker.branchName}).`,
                  );
                }
                const needsPersist =
                  targetWorker.worktreePath !== prepared.worktreePath
                  || targetWorker.branchName !== prepared.branchName
                  || targetWorker.projectPath !== prepared.worktreePath;
                targetWorker = {
                  ...targetWorker,
                  projectPath: prepared.worktreePath,
                  worktreePath: prepared.worktreePath,
                  branchName: prepared.branchName,
                };
                if (needsPersist) {
                  // Persist prepared worktree metadata before dispatching so retries verify and reuse the same worktree.
                  await this.withRunLock(runId, async () => {
                    const snap = this.deps.runs.getRun(runId);
                    if (!snap || !isPersistedWorkPlanParams(snap.params)) return;
                    const next = [...snap.params.workers];
                    if (next[idx] && !isTerminalWorkerState(next[idx]!.state)) {
                      next[idx] = {
                        ...next[idx]!,
                        projectPath: prepared.worktreePath,
                        worktreePath: prepared.worktreePath,
                        branchName: prepared.branchName,
                      };
                      this.deps.runs.updateRunParams(runId, { ...snap.params, workers: next } as unknown as Record<string, unknown>);
                    }
                  });
                }
              } catch (error) {
                dispatchedIndices.add(idx);
                return {
                  ...targetWorker,
                  state: "failed" as WorkPlanWorkerState,
                  error: error instanceof Error ? error.message : String(error),
                  completedAt: this.now(),
                };
              }
            }

            if (this.isCancelRequested(runId) || this.deps.runs.getRun(runId)?.state !== "active") return targetWorker;
            dispatchedIndices.add(idx);
            const prompt = mode === "bakeoff"
              ? buildBakeoffWorkerPrompt(brief, targetWorker, currentWorkers.length, { remoteWorktree })
              : buildPanelWorkerPrompt(brief, targetWorker, currentWorkers.length);
            return this.dispatchWorker(
              runId,
              workId,
              mode,
              requesterId,
              targetWorker,
              prompt,
              title,
              ...(remoteWorktree ? [{ askWorkspace: "new_worktree" as const }] : []),
            );
          }),
        );
        for (let i = 0; i < dispatched.length; i += 1) {
          updatedWorkers[i] = dispatched[i]!;
        }
      } else if (mode === "pool") {
        // Reserve initial pool slots under lock AND mark them in-flight BEFORE dispatching,
        // so an early completion of slot 1 while slot 0's acceptDelivery is still pending
        // can never double-dispatch slot 0.
        const initialIndices = await this.withRunLock(runId, async () => {
          const snap = this.deps.runs.getRun(runId);
          if (!snap || !isPersistedWorkPlanParams(snap.params) || snap.state !== "active" || this.isCancelRequested(runId)) {
            return [] as number[];
          }
          const picked = this.findPendingPoolDispatchIndices(runId, snap.params);
          if (picked.length === 0) return picked;
          const reservedWorkers = [...snap.params.workers];
          for (const idx of picked) {
            reservedWorkers[idx] = { ...reservedWorkers[idx]!, state: "queued" };
            this.inFlightWorkerDispatches.add(this.workerDispatchKey(runId, idx));
          }
          this.deps.runs.updateRunParams(runId, { ...snap.params, workers: reservedWorkers } as unknown as Record<string, unknown>);
          return picked;
        });

        try {
          const dispatched = await Promise.all(
            initialIndices.map(async (idx) => {
              const worker = currentWorkers[idx]!;
              if (this.isCancelRequested(runId) || this.deps.runs.getRun(runId)?.state !== "active") {
                return { idx, worker };
              }
              dispatchedIndices.add(idx);
              const result = await this.dispatchWorker(
                runId,
                workId,
                mode,
                requesterId,
                worker,
                buildPoolItemPrompt(brief, worker, currentWorkers.length),
                title,
              );
              return { idx, worker: result };
            }),
          );
          for (const entry of dispatched) {
            updatedWorkers[entry.idx] = entry.worker;
          }
        } finally {
          // Released below inside withRunLock once results are persisted (or here on unexpected throw).
          if (dispatchedIndices.size === 0 && initialIndices.length > 0) {
            for (const idx of initialIndices) {
              this.inFlightWorkerDispatches.delete(this.workerDispatchKey(runId, idx));
            }
          }
        }
      } else {
        // Relay: dispatch only stage 0 now; subsequent stages advance in onTerminalFlight.
        const first = currentWorkers[0]!;
        if (
          this.needsWorkerDispatch(first)
          && !this.isCancelRequested(runId)
          && this.deps.runs.getRun(runId)?.state === "active"
        ) {
          dispatchedIndices.add(0);
          updatedWorkers[0] = await this.dispatchWorker(
            runId,
            workId,
            mode,
            requesterId,
            first,
            buildRelayStagePrompt(brief, first, [], currentWorkers.length),
            title,
          );
        }
      }

      return this.withRunLock(runId, async () => {
        try {
        const current = this.deps.runs.getRun(runId);
        if (!current || !isPersistedWorkPlanParams(current.params)) {
          throw makeHttpError(500, `Work run ${runId} disappeared during startup.`);
        }

        // Merge only the dispatched indices without clobbering any flight that already settled
        // (or any relay stage > 0 / pool item that already advanced synchronously).
        const mergedWorkers = current.params.workers.map((existingWorker, idx) => {
          if (!dispatchedIndices.has(idx)) return existingWorker;
          if (isTerminalWorkerState(existingWorker.state)) return existingWorker;
          return updatedWorkers[idx]!;
        });

        // Release initial dispatch reservations now that mergedWorkers has live flightIds/states.
        for (const idx of dispatchedIndices) {
          this.inFlightWorkerDispatches.delete(this.workerDispatchKey(runId, idx));
        }

        // If cancel() landed while dispatches were in flight, persist newly returned flight IDs
        // and mark cancelled inside the lock so cancel() reconciles and reports every flight.
        if (this.isCancelRequested(runId) || current.state === "cancelled") {
          const reason = current.params.cancelReason || "Cancelled by operator.";
          let finalWorkers = mergedWorkers;
          if (!this.isCancelRequested(runId)) {
            finalWorkers = await Promise.all(mergedWorkers.map(async (worker) => {
              if (isTerminalWorkerState(worker.state)) return worker;
              if (worker.flightId && this.deps.cancelFlight) {
                await this.deps.cancelFlight(worker.flightId, reason).catch(() => false);
              }
              return {
                ...worker,
                state: "cancelled" as WorkPlanWorkerState,
                error: reason,
                completedAt: this.now(),
              };
            }));
          }
          let saved = this.deps.runs.updateRunParams(runId, {
            ...current.params,
            workers: finalWorkers,
          } as unknown as Record<string, unknown>);
          if (saved.state === "active") {
            saved = this.deps.runs.setRunState(runId, "cancelled");
          }
          const summary = this.toSummary(saved, saved.params as unknown as PersistedWorkPlanParams);
          return {
            dryRun: false,
            ...summary,
            ...(warnings.length > 0 ? { warnings } : {}),
          };
        }

        const relayStartFailed = mode === "relay" && mergedWorkers[0]?.state === "failed";

        const nextParams: PersistedWorkPlanParams = {
          ...current.params,
          workers: mergedWorkers,
          failed: relayStartFailed || current.params.failed,
        };
        let saved = this.deps.runs.updateRunParams(runId, nextParams as unknown as Record<string, unknown>);
        if (relayStartFailed && saved.state === "active") {
          saved = this.deps.runs.setRunState(runId, "completed");
          saved = await this.persistTerminalRootWorkItem(
            saved,
            nextParams,
            "cancelled",
            mergedWorkers.map((w) => w.error).filter(Boolean).join("; ") || "All workers failed to dispatch.",
            this.now(),
          );
        } else if (
          (mode === "panel" || mode === "bakeoff" || mode === "pool")
          && saved.state === "active"
          && mergedWorkers.every((w) => isTerminalWorkerState(w.state))
        ) {
          saved = await this.advanceCompletedPanel(saved, nextParams);
        } else if (
          mode === "pool"
          && saved.state === "active"
          && this.findPendingPoolDispatchIndices(runId, nextParams).length > 0
        ) {
          saved = await this.dispatchPendingPoolSlots(saved, nextParams);
        }

        const summary = this.toSummary(saved, saved.params as unknown as PersistedWorkPlanParams);
        return {
          dryRun: false,
          ...summary,
          ...(warnings.length > 0 ? { warnings } : {}),
        };
        } finally {
          for (const idx of dispatchedIndices) {
            this.inFlightWorkerDispatches.delete(this.workerDispatchKey(runId, idx));
          }
        }
      });
    })();

    const tracked = startupPromise.finally(() => {
      if (this.startingRuns.get(runId) === tracked) {
        this.startingRuns.delete(runId);
      }
    });
    this.startingRuns.set(runId, tracked);
    return tracked;
  }

  async start(spec: WorkPlanSpec): Promise<WorkStartResponse> {
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
      throw makeHttpError(400, "Work plan payload must be a JSON object.", "invalid_work_plan");
    }
    const brief = typeof spec.brief === "string" ? spec.brief.trim() : "";
    if (!brief) {
      throw makeHttpError(400, "brief is required.", "missing_brief");
    }

    let mode: WorkPlanMode;
    try {
      mode = inferWorkPlanMode(spec);
    } catch (error) {
      throw makeHttpError(400, error instanceof Error ? error.message : String(error), "invalid_work_mode");
    }

    if (spec.minCompleted !== undefined || spec.optionalIndices !== undefined) {
      if (mode === "relay" || mode === "sweep") {
        throw makeHttpError(400, "Coverage options require pool, panel or bakeoff.", "invalid_coverage");
      }
      if (spec.optionalIndices !== undefined && (!Array.isArray(spec.optionalIndices)
        || spec.optionalIndices.some((i) => !Number.isSafeInteger(i) || i < 0)
        || new Set(spec.optionalIndices).size !== spec.optionalIndices.length)) {
        throw makeHttpError(400, "optionalIndices must be unique zero-based member indices.", "invalid_coverage");
      }
      if (spec.minCompleted !== undefined && (!Number.isSafeInteger(spec.minCompleted) || spec.minCompleted < 1)) {
        throw makeHttpError(400, "minCompleted must be a positive integer.", "invalid_coverage");
      }
    }

    const projectPath = spec.projectPath?.trim() || this.deps.defaultProjectPath?.() || process.cwd();
    const title = deriveWorkPlanTitle(brief, spec.title);
    const requesterId = spec.requesterId?.trim() || this.deps.operatorActorId;
    const requestId = spec.requestId?.trim() || null;
    let runContract: RunContract | undefined;
    if (spec.runContract !== undefined) {
      try {
        runContract = bindRunContract(parseRunContractInput(spec.runContract, { requesterId, ask: false }), requesterId);
        checkTrackerInputs(runContract);
      } catch (error) {
        throw makeHttpError(400, error instanceof Error ? error.message : String(error), "invalid_run_contract");
      }
      if (mode === "sweep") throw makeHttpError(400, "Design sweeps do not support runContract.", "invalid_run_contract");
      if (!spec.dryRun && !this.deps.upsertWorkItem) throw makeHttpError(503, "Contracted plans require a durable root.");
      spec = { ...spec, runContract };
    }
    const fingerprint = fingerprintSpec(spec, mode, projectPath, requesterId);

    if (requestId && !spec.dryRun) {
      const active = this.inFlightRequests.get(requestId);
      if (active) {
        if (active.fingerprint !== fingerprint) {
          throw makeHttpError(409, `requestId "${requestId}" was already used with a different work plan.`, "request_id_conflict");
        }
        return active.promise;
      }

      const existing = this.findRunByRequestId(requestId);
      if (existing) {
        if (existing.params.requestFingerprint !== fingerprint) {
          throw makeHttpError(409, `requestId "${requestId}" was already used with a different work plan.`, "request_id_conflict");
        }
        if (this.hasUnstartedInitialWork(existing.run, existing.params)) {
          const resumed = this.completeInitialStartup(existing.run.id, []).finally(() => {
            if (this.inFlightRequests.get(requestId)?.promise === resumed) {
              this.inFlightRequests.delete(requestId);
            }
          });
          this.inFlightRequests.set(requestId, { fingerprint, promise: resumed });
          return resumed;
        }
        if (existing.run.state === "active") {
          const synced = this.syncAndReconcileActiveRun(existing.run.id).finally(() => {
            if (this.inFlightRequests.get(requestId)?.promise === synced) {
              this.inFlightRequests.delete(requestId);
            }
          });
          this.inFlightRequests.set(requestId, { fingerprint, promise: synced });
          return synced;
        }
        await this.reconcileTerminalRootWorkItem(existing.run.id);
        const refreshed = this.deps.runs.getRun(existing.run.id) ?? existing.run;
        const refreshedParams = isPersistedWorkPlanParams(refreshed.params) ? refreshed.params : existing.params;
        const summary = this.toSummary(refreshed, refreshedParams);
        return { dryRun: false, ...summary };
      }

      const existingSweep = this.findSweepByRequestId(requestId);
      if (existingSweep) {
        if (existingSweep.params.requestFingerprint !== fingerprint) {
          throw makeHttpError(409, `requestId "${requestId}" was already used with a different work plan.`, "request_id_conflict");
        }
        if (
          existingSweep.run.state === "active"
          && this.deps.upsertWorkItem
          && this.deps.getWorkItem
          && !this.deps.getWorkItem(existingSweep.run.rootWorkId)
        ) {
          await this.upsertRootWorkItem({
            workId: existingSweep.run.rootWorkId,
            runId: existingSweep.run.id,
            mode: "sweep",
            title: existingSweep.params.title?.trim() || title,
            brief: existingSweep.params.brief || brief,
            requesterId,
            state: "working",
            createdAt: existingSweep.run.createdAt,
            updatedAt: this.now(),
          });
        }
        const summary = this.toSweepSummary(existingSweep.run, existingSweep.params);
        return { dryRun: false, ...summary };
      }
    }

    if (runContract && runContract.budgets.deadlineAt <= this.now()) {
      throw makeHttpError(400, "runContract budgets.deadlineAt must be in the future", "invalid_run_contract");
    }
    const execute = async (): Promise<WorkStartResponse> => {
      if (mode === "sweep") {
        return this.startSweep(spec, { brief, title, projectPath, requesterId, requestId, fingerprint });
      }

      const warnings: string[] = [];
      const facts = await this.routeFacts();
      const explicitTokens = (spec.workers ?? []).map((w) => w.trim()).filter(Boolean);
      let workers: WorkPlanResolvedWorker[] = [];
      let synthesizer: WorkPlanResolvedWorker | null = null;
      let concurrency: number | null = null;
      const useWorktrees = mode === "bakeoff" ? spec.worktrees !== false : false;

      if (mode === "pool") {
        const items = (spec.items ?? []).map((item) => item.trim()).filter(Boolean);
        if (items.length === 0) {
          throw makeHttpError(400, "Pool mode requires at least one item (--items a,b,c or --item <text>).", "pool_requires_items");
        }
        if (spec.concurrency !== undefined) {
          if (!Number.isSafeInteger(spec.concurrency) || spec.concurrency < 1) {
            throw makeHttpError(400, "Pool concurrency must be a positive integer.", "invalid_concurrency");
          }
        }
        let templates: WorkPlanResolvedWorker[] = [];
        if (explicitTokens.length > 0) {
          for (let i = 0; i < explicitTokens.length; i += 1) {
            templates.push(await this.resolveSingleWorker(explicitTokens[i]!, {
              facts,
              index: i,
              stageRole: "worker",
              stageIndex: 0,
              projectPath,
            }));
          }
        } else {
          const auto = await this.autoResolveWorkers("pool", projectPath, warnings);
          templates = auto.workers;
        }
        concurrency = Math.min(items.length, spec.concurrency ?? Math.max(1, templates.length));
        workers = items.map((itemText, idx) => {
          const tpl = templates[idx % templates.length]!;
          return {
            ...tpl,
            index: idx,
            label: `${tpl.label} #${idx + 1}: ${shortItemLabel(itemText)}`,
            stageRole: "item",
            stageIndex: 0,
            item: itemText,
            workId: null,
            invocationId: null,
            flightId: null,
            state: "planned",
          };
        });
        if (typeof spec.synthesize === "string" && spec.synthesize.trim()) {
          synthesizer = await this.resolveSingleWorker(spec.synthesize.trim(), {
            facts,
            index: workers.length,
            stageRole: "synthesizer",
            stageIndex: 1,
            projectPath,
          });
        }
      } else if (explicitTokens.length > 0) {
        const stageRole = mode === "relay" ? "stage" : "worker";
        for (let i = 0; i < explicitTokens.length; i += 1) {
          workers.push(await this.resolveSingleWorker(explicitTokens[i]!, {
            facts,
            index: i,
            stageRole,
            stageIndex: mode === "relay" ? i : 0,
            projectPath,
          }));
        }
        if ((mode === "panel" || mode === "bakeoff") && typeof spec.synthesize === "string" && spec.synthesize.trim()) {
          synthesizer = await this.resolveSingleWorker(spec.synthesize.trim(), {
            facts,
            index: workers.length,
            stageRole: "synthesizer",
            stageIndex: 1,
            projectPath,
          });
        }
      } else {
        const auto = await this.autoResolveWorkers(mode, projectPath, warnings);
        workers = auto.workers;
        if (mode === "panel" || mode === "bakeoff") {
          if (spec.synthesize === false) {
            synthesizer = null;
          } else if (typeof spec.synthesize === "string" && spec.synthesize.trim()) {
            synthesizer = await this.resolveSingleWorker(spec.synthesize.trim(), {
              facts,
              index: workers.length,
              stageRole: "synthesizer",
              stageIndex: 1,
              projectPath,
            });
          } else if (mode === "panel") {
            synthesizer = auto.defaultSynthesizer;
          }
        }
      }

      if (mode === "relay" && workers.length < 2) {
        throw makeHttpError(400, "Relay mode requires at least 2 stages (e.g. --mode relay --workers architect,worker,reviewer).", "relay_requires_multiple_stages");
      }
      if (mode === "bakeoff" && workers.length < 2) {
        throw makeHttpError(400, "Bake-off mode requires at least 2 contenders (e.g. --mode bakeoff --workers codex,claude).", "bakeoff_requires_multiple_workers");
      }
      if (mode === "bakeoff" && useWorktrees) {
        const incompatible = workers.find((w) => Boolean(w.agentTarget));
        if (incompatible) {
          throw makeHttpError(
            400,
            `Bake-off worktree isolation cannot bind named agent target "${incompatible.raw}" to a local worktree checkout. Use a runtime/profile/crew role (e.g. codex, claude, opus, codex@host) or pass --no-worktrees.`,
            "bakeoff_worktrees_incompatible_target",
          );
        }
      }

      workers = workers.map((worker) => this.withRoute(worker, facts));
      synthesizer = synthesizer && this.withRoute(synthesizer, facts);
      warnings.push(...unconfirmedRouteWarnings(synthesizer ? [...workers, synthesizer] : workers));

      const coverage = coverageOf(mode, workers, { minCompleted: spec.minCompleted, optionalIndices: spec.optionalIndices });
      if (coverage && (coverage.optionalIndices.some((i) => i >= workers.length)
        || coverage.total < 1 || coverage.minCompleted > coverage.total)) {
        throw makeHttpError(400, "Check optionalIndices and leave at least minCompleted non-optional members.", "invalid_coverage");
      }

      const runId = spec.runId?.trim() || `run-${randomUUID().slice(0, 8)}`;
      const workId = `work-${runId}`;
      const watch = await this.resolveWatch(spec, workId, projectPath);

      if (spec.dryRun) {
        const previewWorkers = (mode === "bakeoff" && useWorktrees
          ? workers.map((w, idx) => (w.host
            ? w
            : {
              ...w,
              branchName: previewBakeoffBranchName(runId, idx, w.label),
            }))
          : workers).map(this.withRuntime);
        const previewSynthesizer = synthesizer && this.withRuntime(synthesizer);
        const topology = deriveRunTopology(workId, mode, previewWorkers, previewSynthesizer);
        return {
          dryRun: true,
          workId,
          runId,
          mode,
          title,
          brief,
          projectPath,
          state: "planned",
          followUrl: this.followUrl(workId),
          topology,
          coverage,
          workers: previewWorkers,
          synthesizer: previewSynthesizer,
          ...(mode === "pool" ? { concurrency } : {}),
          ...(mode === "bakeoff" ? { worktrees: useWorktrees } : {}),
          ...(watch ? { watch } : {}),
          ...(warnings.length > 0 ? { warnings } : {}),
        };
      }

      if (runContract && this.deps.getWorkItem?.(workId)) {
        throw makeHttpError(409, "Work plan root already exists; choose another runId.", "work_id_conflict");
      }
      const lifecycleId = `${WORK_PLAN_LIFECYCLE_PREFIX}${mode}`;
      const initialParams: PersistedWorkPlanParams = {
        version: 1,
        kind: "work_plan",
        mode,
        title,
        brief,
        projectPath,
        baseSha: spec.baseSha?.trim() || null,
        requesterId,
        ...(spec.lead?.trim() ? { lead: spec.lead.trim() } : {}),
        requestId,
        requestFingerprint: fingerprint,
        ...(runContract ? { runContract } : {}),
        ...(watch ? { watch } : {}),
        workers,
        synthesizer,
        ...(mode === "pool" ? { concurrency } : {}),
        ...(mode === "bakeoff" ? { useWorktrees } : {}),
        optionalIndices: spec.optionalIndices,
        minCompleted: spec.minCompleted,
        synthesisDispatched: false,
        failed: false,
        cancelReason: null,
      };

      // Persist run BEFORE dispatching child flights (intent-before-effect).
      this.deps.runs.createRun({
        id: runId,
        connectionId: spec.connectionId?.trim() || "local",
        lifecycleId,
        lifecycleVersion: 1,
        lifecycleHash: sha256Hex(lifecycleId),
        rootWorkId: workId,
        baseSha: spec.baseSha?.trim() || null,
        briefRev: sha256Hex(brief).slice(0, 12),
        params: initialParams as unknown as Record<string, unknown>,
      });

      return this.completeInitialStartup(runId, warnings);
    };

    if (requestId && !spec.dryRun) {
      const pending = execute().finally(() => {
        if (this.inFlightRequests.get(requestId)?.promise === pending) {
          this.inFlightRequests.delete(requestId);
        }
      });
      this.inFlightRequests.set(requestId, { fingerprint, promise: pending });
      return pending;
    }

    return execute();
  }

  private async startSweep(
    spec: WorkPlanSpec,
    ctx: { brief: string; title: string; projectPath: string; requesterId: string; requestId: string | null; fingerprint: string },
  ): Promise<WorkStartResponse> {
    if (!this.deps.workSweeps) {
      throw makeHttpError(503, "Design sweep coordinator is unavailable on this runtime.", "sweeps_unavailable");
    }
    const rep = spec.representativePage?.trim() || spec.pages?.[0]?.trim();
    if (!rep) {
      throw makeHttpError(400, "Sweep mode requires --rep <route> (or --pages).", "missing_representative_page");
    }
    const pageList = Array.from(new Set([rep, ...(spec.pages ?? []).map((p) => p.trim()).filter(Boolean)]));
    const runId = spec.runId?.trim() || `sweep-${randomUUID().slice(0, 8)}`;
    const workId = `work-${runId}`;
    const watch = await this.resolveWatch(spec, workId, ctx.projectPath);

    if (spec.dryRun) {
      const workers: WorkPlanResolvedWorker[] = pageList.map((pageKey, index) => ({
        index,
        label: pageKey,
        raw: pageKey,
        stageRole: "page",
        stageIndex: pageKey === rep ? 0 : 1,
        resolutionSource: "auto",
        role: pageKey === rep ? "representative" : "sibling",
        profile: null,
        harness: null,
        model: null,
        reasoningEffort: null,
        host: null,
        agentTarget: null,
        projectPath: ctx.projectPath,
        workId: null,
        invocationId: null,
        flightId: null,
        state: "planned",
      }));
      return {
        dryRun: true,
        workId,
        runId,
        mode: "sweep",
        title: ctx.title,
        brief: ctx.brief,
        projectPath: ctx.projectPath,
        state: "planned",
        followUrl: this.followUrl(workId),
        topology: deriveWorkTopology({
          rootWorkId: workId,
          sweepRunId: runId,
          boardChannel: spec.channel?.trim() || "design",
          hasChildWorkItems: true,
          members: workers.map(memberToTopologyMember),
        }),
        workers,
        synthesizer: null,
        ...(watch ? { watch } : {}),
      };
    }

    const started = this.deps.workSweeps.start({
      runId,
      rootWorkId: workId,
      connectionId: spec.connectionId?.trim() || "local",
      channel: spec.channel?.trim() || "design",
      repoRoot: ctx.projectPath,
      ...(spec.baseSha?.trim() ? { baseSha: spec.baseSha.trim() } : {}),
      brief: ctx.brief,
      title: ctx.title,
      ...(ctx.requestId ? { requestId: ctx.requestId } : {}),
      requestFingerprint: ctx.fingerprint,
      representativePage: rep,
      pages: pageList.map((pageKey) => ({ pageKey, route: pageKey })),
      ...(spec.role?.trim() ? { role: spec.role.trim() } : {}),
      ...(spec.lead?.trim() ? { lead: spec.lead.trim() } : {}),
    });

    await this.upsertRootWorkItem({
      workId: started.run.rootWorkId,
      runId: started.run.id,
      mode: "sweep",
      title: ctx.title,
      brief: ctx.brief,
      requesterId: ctx.requesterId,
      state: "working",
      createdAt: started.run.createdAt,
      updatedAt: started.run.updatedAt,
    });

    const summary = this.toSweepSummary(started.run, started.params);
    const warnings: string[] = [];
    const attached = watch && this.attachWatch(started.run.rootWorkId, ctx.requesterId, watch, warnings);
    return {
      dryRun: false,
      ...summary,
      ...(attached ? { watch: attached } : {}),
      ...(warnings.length ? { warnings } : {}),
      sweep: started as unknown as Record<string, unknown>,
    };
  }

  list(filter: { state?: WorkRunState | "partial" | "failed"; mode?: WorkPlanMode } = {}): WorkRunSummary[] {
    // A partial hold uses paused storage; legacy partials used completed.
    const state = filter.state === "partial" ? undefined : filter.state === "failed" ? "completed" : filter.state;
    const runs = this.deps.runs.listRuns(state ? { state } : {});
    const out: WorkRunSummary[] = [];
    for (const run of runs) {
      if (!isPersistedWorkPlanParams(run.params)) continue;
      if (filter.mode && run.params.mode !== filter.mode) continue;
      if (!filter.state || runStateOf(run, run.params) === filter.state) out.push(this.toSummary(run, run.params));
    }
    if (this.deps.workSweeps && state === filter.state && (!filter.mode || filter.mode === "sweep")) {
      const sweeps = this.deps.workSweeps.list(state ? { state } : {});
      for (const item of sweeps) {
        out.push(this.toSweepSummary(item.run, item.params));
      }
    }
    out.sort((a, b) => b.createdAt - a.createdAt);
    return out;
  }

  detail(id: string): WorkRunSummary | null {
    const hit = this.findRunByIdOrWorkId(id);
    if (hit) {
      const summary = this.toSummary(hit.run, hit.params);
      return {
        ...summary,
        workers: summary.workers.map(this.withLateAnswer),
        synthesizer: summary.synthesizer && this.withLateAnswer(summary.synthesizer),
      };
    }
    if (this.deps.workSweeps) {
      const directSweep = this.deps.workSweeps.detail(id)
        ?? this.deps.workSweeps.list().find((item) => item.run.rootWorkId === id);
      if (directSweep) {
        return this.toSweepSummary(directSweep.run, directSweep.params);
      }
    }
    return null;
  }

  /**
   * Reconciles a persisted run by `runId` or `workId` (even when started without
   * a `requestId`): resumes unstarted workers, syncs terminal flights from the
   * journal to advance relays/synthesis after missed callbacks, and repairs
   * stale terminal root work items.
   */
  async reconcileRun(id: string): Promise<WorkRunSummary | null> {
    const hit = this.findRunByIdOrWorkId(id);
    if (!hit) {
      return this.detail(id);
    }
    const runId = hit.run.id;
    const pendingStartup = this.startingRuns.get(runId);
    if (pendingStartup) {
      await pendingStartup.catch(() => undefined);
      return this.detail(runId);
    }
    const fresh = this.deps.runs.getRun(runId);
    if (!fresh || !isPersistedWorkPlanParams(fresh.params)) {
      return null;
    }
    if (fresh.state === "active") {
      if (this.hasUnstartedInitialWork(fresh, fresh.params)) {
        await this.completeInitialStartup(runId, []);
      } else {
        await this.syncAndReconcileActiveRun(runId);
      }
      return this.detail(runId);
    }
    await this.reconcileTerminalRootWorkItem(runId);
    return this.detail(runId);
  }

  /**
   * Startup recovery pass invoked by the runtime daemon on boot to advance any
   * persisted active runs whose callbacks or handoffs were interrupted by restart.
   */
  async reconcileActiveRuns(): Promise<WorkRunSummary[]> {
    const activeRuns = this.deps.runs.listRuns({ state: "active" });
    const reconciled: WorkRunSummary[] = [];
    for (const run of activeRuns) {
      if (!isPersistedWorkPlanParams(run.params)) continue;
      const summary = await this.reconcileRun(run.id);
      if (summary) reconciled.push(summary);
    }
    return reconciled;
  }

  async cancel(id: string, reason?: string): Promise<WorkCancelResponse> {
    const trimmedReason = reason?.trim() || "Cancelled by operator.";
    const hit = this.findRunByIdOrWorkId(id);

    // Also allow cancelling a design sweep run by runId or rootWorkId.
    if (!hit && this.deps.workSweeps) {
      const directSweep = this.deps.workSweeps.detail(id)
        ?? this.deps.workSweeps.list().find((item) => item.run.rootWorkId === id);
      if (directSweep) {
        const alreadyTerminal = directSweep.run.state === "cancelled" || directSweep.run.state === "completed";
        if (alreadyTerminal) {
          return {
            workId: directSweep.run.rootWorkId,
            runId: directSweep.run.id,
            state: directSweep.run.state === "completed" ? "completed" : "cancelled",
            cancelledFlightIds: [],
            alreadyTerminal: true,
            reason: trimmedReason,
          };
        }
        this.deps.runs.setRunState(directSweep.run.id, "cancelled");
        await this.upsertRootWorkItem({
          workId: directSweep.run.rootWorkId,
          runId: directSweep.run.id,
          mode: "sweep",
          title: directSweep.params.title?.trim() || directSweep.params.brief || directSweep.run.id,
          brief: directSweep.params.brief || "",
          requesterId: this.deps.operatorActorId,
          state: "cancelled",
          summary: trimmedReason,
          createdAt: directSweep.run.createdAt,
          updatedAt: this.now(),
        });
        return {
          workId: directSweep.run.rootWorkId,
          runId: directSweep.run.id,
          state: "cancelled",
          cancelledFlightIds: [],
          alreadyTerminal: false,
          reason: trimmedReason,
        };
      }
    }

    if (!hit) {
      throw makeHttpError(404, `No work run found for "${id}".`, "work_run_not_found");
    }

    const runId = hit.run.id;
    const pre = this.deps.runs.getRun(runId);
    if (!pre || !isPersistedWorkPlanParams(pre.params)) {
      throw makeHttpError(404, `No work run found for "${id}".`, "work_run_not_found");
    }

    // Never mutate an already-completed run or rewrite its root work item.
    if (pre.state === "completed") {
      return {
        workId: pre.rootWorkId,
        runId: pre.id,
        state: runStateOf(pre, pre.params),
        cancelledFlightIds: [],
        alreadyTerminal: true,
        reason: pre.params.cancelReason ?? trimmedReason,
      };
    }

    // Signal cancellation in-memory (without mutating SQLite outside withRunLock)
    // so any concurrent startup or paused callback yields to the locked cancellation transition.
    this.markCancelRequested(runId);
    try {
      const pendingStartup = this.startingRuns.get(runId);
      if (pendingStartup) {
        await pendingStartup.catch(() => undefined);
      }

      return await this.withRunLock(runId, async () => {
        const fresh = this.deps.runs.getRun(runId);
        if (!fresh || !isPersistedWorkPlanParams(fresh.params)) {
          throw makeHttpError(404, `No work run found for "${id}".`, "work_run_not_found");
        }
        const params = fresh.params;

        // If the run completed cleanly before cancel acquired the lock, preserve completion.
        if (fresh.state === "completed") {
          return {
            workId: fresh.rootWorkId,
            runId: fresh.id,
            state: runStateOf(fresh, params),
            cancelledFlightIds: [],
            alreadyTerminal: true,
            reason: params.cancelReason ?? trimmedReason,
          };
        }

        // If already cancelled AND every worker/synthesizer + root work item is already cleaned up,
        // treat as an idempotent terminal no-op. Otherwise reconcile remaining non-terminal flights
        // (e.g. after a crash or restart mid-cancellation).
        if (fresh.state === "cancelled" && !this.hasPendingCancelWork(fresh, params)) {
          return {
            workId: fresh.rootWorkId,
            runId: fresh.id,
            state: "cancelled",
            cancelledFlightIds: [],
            alreadyTerminal: true,
            reason: params.cancelReason ?? trimmedReason,
          };
        }

        if (fresh.state !== "cancelled") {
          this.deps.runs.setRunState(fresh.id, "cancelled");
        }
        this.deps.runs.updateRunParams(fresh.id, {
          ...params,
          cancelReason: trimmedReason,
        });

        const cancelledFlightIds: string[] = [];
        const cancelWorker = async (worker: WorkPlanResolvedWorker): Promise<WorkPlanResolvedWorker> => {
          if (isTerminalWorkerState(worker.state)) return worker;
          if (worker.flightId && this.deps.cancelFlight) {
            let cancelled = false;
            let cancelThrew = false;
            try {
              cancelled = await this.deps.cancelFlight(worker.flightId, trimmedReason);
            } catch {
              cancelThrew = true;
            }
            if (cancelled) {
              cancelledFlightIds.push(worker.flightId);
            } else {
              const live = this.deps.getFlight?.(worker.flightId);
              const liveTerminal = live
                ? isTerminalWorkerState(normalizeWorkTopologyPhase(live.state) as WorkPlanWorkerState)
                : false;
              const sessionInterruptPending = live?.metadata?.workPlanSessionInterrupted === false;
              if (cancelThrew || sessionInterruptPending || (live && !liveTerminal)) {
                // Interruption failed or session interrupt is still pending: keep non-terminal so retry interrupts it.
                return worker;
              }
            }
          }
          return {
            ...worker,
            state: "cancelled",
            error: trimmedReason,
            completedAt: this.now(),
          };
        };

        const nextWorkers = await Promise.all(params.workers.map(cancelWorker));
        const nextSynth = params.synthesizer ? await cancelWorker(params.synthesizer) : null;

        const updatedParams: PersistedWorkPlanParams = {
          ...params,
          workers: nextWorkers,
          synthesizer: nextSynth,
          cancelReason: trimmedReason,
        };
        const saved = this.deps.runs.updateRunParams(fresh.id, updatedParams as unknown as Record<string, unknown>);

        await this.persistTerminalRootWorkItem(saved, updatedParams, "cancelled", trimmedReason, this.now());

        return {
          workId: fresh.rootWorkId,
          runId: fresh.id,
          state: "cancelled",
          cancelledFlightIds,
          alreadyTerminal: false,
          reason: trimmedReason,
        };
      });
    } finally {
      this.unmarkCancelRequested(runId);
    }
  }

  /**
   * Operator commands on a running swarm. Each one takes the per-run lock,
   * changes the persisted plan, then lets reconcileRun start whatever the
   * new plan needs. Only the run's requester or the operator may use them.
   */
  private commandRun(id: string, actorId: string | undefined): { runId: string; run: WorkRunRecord; params: PersistedWorkPlanParams } {
    const hit = this.findRunByIdOrWorkId(id);
    if (!hit) {
      throw makeHttpError(404, `No work run found for "${id}".`, "work_run_not_found");
    }
    const actor = actorId?.trim();
    if (actor && actor !== hit.params.requesterId && actor !== this.deps.operatorActorId) {
      throw makeHttpError(403, "Only the requester or the operator can change this run.", "work_run_forbidden");
    }
    return { runId: hit.run.id, run: hit.run, params: hit.params };
  }

  private assertChangeable(run: WorkRunRecord, verb: string): void {
    if (run.state !== "active" && run.state !== "paused") {
      throw makeHttpError(409, `This run is ${run.state}; it cannot ${verb}.`, "work_run_terminal");
    }
  }

  private replayedMemberCommand(
    params: PersistedWorkPlanParams,
    requestId: string | null,
    kind: "add" | "remove" | "reassign",
    fingerprint: string,
  ): number | null {
    if (!requestId) return null;
    const prior = params.memberCommands?.[requestId];
    if (!prior) return null;
    if (prior.kind !== kind || prior.fingerprint !== fingerprint) {
      throw makeHttpError(409, `requestId "${requestId}" was already used with a different command.`, "request_id_conflict");
    }
    return prior.index;
  }

  private rememberMemberCommand(
    params: PersistedWorkPlanParams,
    requestId: string | null,
    kind: "add" | "remove" | "reassign",
    fingerprint: string,
    index: number,
  ): PersistedWorkPlanParams["memberCommands"] {
    if (!requestId) return params.memberCommands;
    return { ...(params.memberCommands ?? {}), [requestId]: { kind, fingerprint, index } };
  }

  /** Stop one member's live flight. Returns false when the flight is still running after the attempt. */
  private async stopMemberFlight(worker: WorkPlanResolvedWorker, reason: string): Promise<{ stopped: boolean; flightId: string | null }> {
    if (!worker.flightId || isTerminalWorkerState(worker.state)) return { stopped: true, flightId: null };
    if (!this.deps.cancelFlight) return { stopped: true, flightId: null };
    let cancelled = false;
    try {
      cancelled = await this.deps.cancelFlight(worker.flightId, reason);
    } catch {
      return { stopped: false, flightId: null };
    }
    if (cancelled) return { stopped: true, flightId: worker.flightId };
    const live = this.deps.getFlight?.(worker.flightId);
    if (!live) return { stopped: true, flightId: null };
    const liveTerminal = isTerminalWorkerState(normalizeWorkTopologyPhase(live.state) as WorkPlanWorkerState);
    return { stopped: liveTerminal, flightId: null };
  }

  /** Hold new dispatch. Turns already running finish and are recorded; nothing new starts until resume. */
  async pause(id: string, options: { reason?: string; actorId?: string } = {}): Promise<WorkPauseResponse> {
    const { runId } = this.commandRun(id, options.actorId);
    const reason = options.reason?.trim() || "Paused by operator.";
    return this.withRunLock(runId, async () => {
      const fresh = this.deps.runs.getRun(runId);
      if (!fresh || !isPersistedWorkPlanParams(fresh.params)) {
        throw makeHttpError(404, `No work run found for "${id}".`, "work_run_not_found");
      }
      if (fresh.state === "paused") {
        return { run: this.toSummary(fresh, fresh.params), unchanged: true };
      }
      this.assertChangeable(fresh, "be paused");
      this.deps.runs.updateRunParams(runId, { ...fresh.params, pausedReason: reason } as unknown as Record<string, unknown>);
      const saved = this.deps.runs.setRunState(runId, "paused");
      return { run: this.toSummary(saved, saved.params as unknown as PersistedWorkPlanParams), unchanged: false };
    });
  }

  /** Resume a paused run and start whatever it held: pool slots, the next relay stage, or synthesis. */
  async resume(id: string, options: { actorId?: string } = {}): Promise<WorkPauseResponse> {
    const { runId } = this.commandRun(id, options.actorId);
    const changed = await this.withRunLock(runId, async () => {
      const fresh = this.deps.runs.getRun(runId);
      if (!fresh || !isPersistedWorkPlanParams(fresh.params)) {
        throw makeHttpError(404, `No work run found for "${id}".`, "work_run_not_found");
      }
      if (fresh.state === "active") return false;
      this.assertChangeable(fresh, "be resumed");
      const params = fresh.params;
      if (params.coverageHeld) {
        const root = this.deps.getWorkItem?.(fresh.rootWorkId);
        if (root?.kind === "work_item" && root.acceptanceState === "accepted") {
          throw makeHttpError(409, "The parent work has already been accepted.", "work_run_terminal");
        }
        const coverage = coverageOf(params.mode, params.workers, params)!;
        if (coverage.met && params.synthesizer && ["failed", "cancelled"].includes(params.synthesizer.state)) {
          throw makeHttpError(409, "Hand off the failed write-up before resuming.", "work_synthesis_unmet");
        }
        if (!coverage.met && !params.workers.some((w) => w.state === "planned")) {
          throw makeHttpError(409, "Reassign or waive missing members before resuming.", "work_coverage_unmet");
        }
        await this.upsertRootWorkItem({
          workId: fresh.rootWorkId, runId, mode: params.mode, title: params.title, brief: params.brief,
          requesterId: params.requesterId, runContract: params.runContract, state: "working", createdAt: fresh.createdAt, updatedAt: this.now(),
        });
      }
      // A pre-coverage runtime may already have synthesized the incomplete set.
      // Keep its output for inspection, but never reuse it for the repaired set.
      const stale = params.coverageHeld && params.synthesisDispatched && params.synthesizer && isTerminalWorkerState(params.synthesizer.state)
        ? params.synthesizer : null;
      this.deps.runs.updateRunParams(runId, {
        ...(stale ? {
          synthesizer: { ...stale, ...nextAttempt(stale, this.now()) },
          synthesisDispatched: false,
          retiredFlightIds: [...(params.retiredFlightIds ?? []), ...(stale.flightId ? [stale.flightId] : [])],
        } : {}),
        pausedReason: null, coverageHeld: false, rootTerminalSynced: null,
      });
      this.deps.runs.resumeRun(runId);
      return true;
    });
    const summary = await this.reconcileRun(runId);
    if (!summary) throw makeHttpError(404, `No work run found for "${id}".`, "work_run_not_found");
    return { run: summary, unchanged: !changed };
  }

  /**
   * Add a member to a panel, bake-off or pool run. A relay runs its stages in
   * order, so it refuses new members. Synthesis that has not started waits for
   * the new member.
   */
  async addWorker(
    id: string,
    input: { worker?: string; item?: string; requestId?: string; actorId?: string },
  ): Promise<WorkWorkerChangeResponse> {
    const { runId, params: initialParams } = this.commandRun(id, input.actorId);
    const mode = initialParams.mode;
    if (mode === "relay" || mode === "sweep") {
      throw makeHttpError(409, `A ${mode} run cannot take new members.`, "work_mode_fixed_members");
    }
    const token = input.worker?.trim() || "";
    const item = input.item?.trim() || "";
    if (mode === "pool" && !item) {
      throw makeHttpError(400, "A pool member needs an item.", "pool_requires_items");
    }
    if (mode !== "pool" && !token) {
      throw makeHttpError(400, "worker is required.", "missing_worker");
    }
    const requestId = input.requestId?.trim() || null;
    const fingerprint = JSON.stringify({ token, item });
    const replayed = this.replayedMemberCommand(initialParams, requestId, "add", fingerprint);
    if (replayed !== null) {
      const summary = await this.reconcileRun(runId);
      return { run: summary!, index: replayed, cancelledFlightIds: [], replayed: true };
    }

    // Resolve outside the lock: crew roles can take a moment to resolve.
    let resolved: WorkPlanResolvedWorker;
    if (token) {
      const facts = await this.routeFacts();
      resolved = this.withRoute(await this.resolveSingleWorker(token, {
        facts,
        index: 0,
        stageRole: "worker",
        stageIndex: 0,
        projectPath: initialParams.projectPath,
      }), facts);
    } else {
      const template = initialParams.workers[initialParams.workers.length - 1];
      if (!template) throw makeHttpError(400, "worker is required.", "missing_worker");
      resolved = { ...template };
    }

    const index = await this.withRunLock(runId, async () => {
      const fresh = this.deps.runs.getRun(runId);
      if (!fresh || !isPersistedWorkPlanParams(fresh.params)) {
        throw makeHttpError(404, `No work run found for "${id}".`, "work_run_not_found");
      }
      this.assertChangeable(fresh, "take new members");
      const params = fresh.params;
      if (params.coverageHeld) {
        throw makeHttpError(409, "Reassign or waive missing members before adding new ones.", "work_coverage_unmet");
      }
      const again = this.replayedMemberCommand(params, requestId, "add", fingerprint);
      if (again !== null) return again;
      if (params.synthesizer && params.synthesisDispatched && !this.needsWorkerDispatch(params.synthesizer)) {
        throw makeHttpError(409, "Synthesis already started; this run cannot take new members.", "work_synthesis_started");
      }
      const nextIndex = params.workers.length;
      const baseLabel = token ? resolved.label : resolved.label.replace(/ #\d+: .*$/, "");
      const member: WorkPlanResolvedWorker = {
        ...resolved,
        index: nextIndex,
        label: mode === "pool" ? `${baseLabel} #${nextIndex + 1}: ${shortItemLabel(item)}` : resolved.label,
        stageRole: mode === "pool" ? "item" : "worker",
        stageIndex: 0,
        item: mode === "pool" ? item : null,
        projectPath: mode === "bakeoff" ? params.projectPath : resolved.projectPath,
        worktreePath: null,
        branchName: null,
        workId: null,
        invocationId: null,
        flightId: null,
        state: "planned",
        summary: null,
        output: null,
        error: null,
        startedAt: null,
        completedAt: null,
        answered: null,
        addedAt: this.now(),
        attempt: 0,
        reassignedFrom: null,
        handoffNote: null,
      };
      const workers = [...params.workers, member];
      const synthesizer = params.synthesizer ? { ...params.synthesizer, index: workers.length } : null;
      this.deps.runs.updateRunParams(runId, {
        ...params,
        workers,
        synthesizer,
        memberCommands: this.rememberMemberCommand(params, requestId, "add", fingerprint, nextIndex),
      } as unknown as Record<string, unknown>);
      return nextIndex;
    });

    const summary = await this.reconcileRun(runId);
    return { run: summary!, index, cancelledFlightIds: [], replayed: false };
  }

  /** Remove one member: stop its turn and skip it. A relay refuses; reassign the stage or end the run instead. */
  async removeWorker(
    id: string,
    index: number,
    input: { reason?: string; requestId?: string; actorId?: string } = {},
  ): Promise<WorkWorkerChangeResponse> {
    const { runId, params: initialParams } = this.commandRun(id, input.actorId);
    if (initialParams.mode === "relay" || initialParams.mode === "sweep") {
      throw makeHttpError(409, `A ${initialParams.mode} run cannot drop a member; reassign it or end the run.`, "work_mode_fixed_members");
    }
    const reason = input.reason?.trim() || "Removed by operator.";
    const requestId = input.requestId?.trim() || null;
    const fingerprint = JSON.stringify({ index, reason });
    if (this.replayedMemberCommand(initialParams, requestId, "remove", fingerprint) !== null) {
      const summary = await this.reconcileRun(runId);
      return { run: summary!, index, cancelledFlightIds: [], replayed: true };
    }

    const cancelledFlightIds = await this.withRunLock(runId, async () => {
      const fresh = this.deps.runs.getRun(runId);
      if (!fresh || !isPersistedWorkPlanParams(fresh.params)) {
        throw makeHttpError(404, `No work run found for "${id}".`, "work_run_not_found");
      }
      this.assertChangeable(fresh, "drop members");
      const params = fresh.params;
      if (this.replayedMemberCommand(params, requestId, "remove", fingerprint) !== null) return [];
      if (!params.coverageHeld && params.synthesisDispatched) {
        throw makeHttpError(409, "Synthesis already started; its inputs cannot be waived.", "work_synthesis_started");
      }
      const worker = params.workers[index];
      if (!worker || !Number.isSafeInteger(index)) {
        throw makeHttpError(404, `No member ${index} in this run.`, "work_member_not_found");
      }
      const coverage = coverageOf(params.mode, params.workers, params)!;
      const optional = coverage.optionalIndices.includes(index);
      if (worker.state === "completed" || coverage.waivers.some((w) => w.index === index)
        || (optional && isTerminalWorkerState(worker.state))) {
        throw makeHttpError(409, `This member is already ${worker.state}.`, "work_member_terminal");
      }
      if (isTerminalWorkerState(worker.state) && !input.reason?.trim()) {
        throw makeHttpError(400, "Provide a reason to waive a missing member.", "work_waiver_reason_required");
      }
      if (!optional && coverage.total <= (params.minCompleted ?? 1)) {
        throw makeHttpError(409, "Removal would leave too few required members.", "work_minimum_required");
      }
      const stop = await this.stopMemberFlight(worker, reason);
      if (!stop.stopped) {
        throw makeHttpError(409, "The member's turn did not stop. Try again.", "work_member_still_running");
      }
      const latest = this.deps.runs.getRun(runId);
      const latestParams = latest && isPersistedWorkPlanParams(latest.params) ? latest.params : params;
      const workers = [...latestParams.workers];
      if (!isTerminalWorkerState(worker.state)) {
        workers[index] = { ...workers[index]!, state: "cancelled", error: reason, completedAt: this.now() };
      }
      const waivers = [...coverage.waivers, {
        index, reason, actorId: input.actorId?.trim() || this.deps.operatorActorId, at: this.now(),
      }];
      const retired = worker.flightId
        ? Array.from(new Set([...(latestParams.retiredFlightIds ?? []), worker.flightId]))
        : latestParams.retiredFlightIds;
      const updated = this.deps.runs.updateRunParams(runId, {
        ...latestParams,
        workers,
        retiredFlightIds: retired,
        waivers,
        memberCommands: this.rememberMemberCommand(latestParams, requestId, "remove", fingerprint, index),
      } as unknown as Record<string, unknown>);
      if (params.coverageHeld && isPersistedWorkPlanParams(updated.params)) {
        const coverageNow = coverageOf(params.mode, workers, updated.params)!;
        const summary = coverageNow.met
          ? `Coverage met (${coverageNow.completed}/${coverageNow.total}). Resume to finish.`
          : this.deriveTerminalSummary(updated.params, "waiting");
        await this.persistTerminalRootWorkItem(updated, updated.params, "waiting", summary, this.now());
      }
      return stop.flightId ? [stop.flightId] : [];
    });

    const summary = await this.reconcileRun(runId);
    return { run: summary!, index, cancelledFlightIds, replayed: false };
  }

  /**
   * Hand one member's task to a new target. A running turn is stopped first;
   * the new target gets the same task plus the prior member's summary and a
   * link to its flight. Index `workers.length` names the synthesizer.
   */
  async reassignWorker(
    id: string,
    index: number,
    input: { worker: string; note?: string; requestId?: string; actorId?: string },
  ): Promise<WorkWorkerChangeResponse> {
    const { runId, params: initialParams } = this.commandRun(id, input.actorId);
    if (initialParams.mode === "sweep") {
      throw makeHttpError(409, "A sweep run cannot hand off members.", "work_mode_fixed_members");
    }
    const token = typeof input.worker === "string" ? input.worker.trim() : "";
    if (!token) throw makeHttpError(400, "worker is required.", "missing_worker");
    const note = input.note?.trim() || "";
    const requestId = input.requestId?.trim() || null;
    const fingerprint = JSON.stringify({ index, token, note });
    if (this.replayedMemberCommand(initialParams, requestId, "reassign", fingerprint) !== null) {
      const summary = await this.reconcileRun(runId);
      return { run: summary!, index, cancelledFlightIds: [], replayed: true };
    }

    const isSynth = index === initialParams.workers.length && initialParams.synthesizer !== null;
    const current = isSynth ? initialParams.synthesizer : initialParams.workers[index];
    if (!current || !Number.isSafeInteger(index)) {
      throw makeHttpError(404, `No member ${index} in this run.`, "work_member_not_found");
    }
    const facts = await this.routeFacts();
    const resolved = this.withRoute(await this.resolveSingleWorker(token, {
      facts,
      index,
      stageRole: current.stageRole === "item" || current.stageRole === "page" ? "worker" : current.stageRole,
      stageIndex: current.stageIndex,
      projectPath: initialParams.projectPath,
    }), facts);

    const cancelledFlightIds = await this.withRunLock(runId, async () => {
      const fresh = this.deps.runs.getRun(runId);
      if (!fresh || !isPersistedWorkPlanParams(fresh.params)) {
        throw makeHttpError(404, `No work run found for "${id}".`, "work_run_not_found");
      }
      this.assertChangeable(fresh, "hand off members");
      const params = fresh.params;
      if (this.replayedMemberCommand(params, requestId, "reassign", fingerprint) !== null) return [];
      const slot = isSynth ? params.synthesizer : params.workers[index];
      if (params.waivers?.some((w) => w.index === index)
        || (params.coverageHeld && (!["failed", "cancelled"].includes(slot?.state ?? "")
          || (isSynth ? !coverageOf(params.mode, params.workers, params)?.met : params.optionalIndices?.includes(index))))) {
        throw makeHttpError(409, "Only missing, unwaived members can be repaired.", "work_member_not_missing");
      }
      if (!isSynth && !params.coverageHeld && params.synthesisDispatched && params.synthesizer && !this.needsWorkerDispatch(params.synthesizer)) {
        throw makeHttpError(409, "Synthesis already started; its inputs cannot be reassigned.", "work_synthesis_started");
      }
      const prior = isSynth ? params.synthesizer : params.workers[index];
      if (!prior) throw makeHttpError(404, `No member ${index} in this run.`, "work_member_not_found");
      if (prior.state === "completed") {
        throw makeHttpError(409, "This member already finished.", "work_member_terminal");
      }
      if (params.mode === "relay" && prior.state === "cancelled") {
        throw makeHttpError(409, "This relay already stopped at this stage.", "work_member_terminal");
      }

      const reason = `Handed off to ${resolved.label}.`;
      const stop = await this.stopMemberFlight(prior, reason);
      if (!stop.stopped) {
        throw makeHttpError(409, "The member's turn did not stop. Try again.", "work_member_still_running");
      }
      const live = prior.flightId ? this.deps.getFlight?.(prior.flightId) : undefined;
      const priorSummary = (live?.summary ?? prior.summary ?? "").trim();
      const priorLink = prior.workId ? this.followUrl(prior.workId) : null;
      const lines = [`Handed off from ${prior.label}.`];
      if (note) lines.push(`Operator note: ${note}`);
      lines.push(priorSummary ? `Their progress so far: ${priorSummary}` : "They had not reported progress yet.");
      if (priorLink) lines.push(`Their turn: ${priorLink}`);
      else if (prior.flightId) lines.push(`Their flight: ${prior.flightId}`);

      const next: WorkPlanResolvedWorker = {
        ...resolved,
        index: prior.index,
        label: prior.stageRole === "item" ? `${resolved.label} #${prior.index + 1}: ${shortItemLabel(prior.item ?? "")}` : resolved.label,
        stageRole: prior.stageRole,
        stageIndex: prior.stageIndex,
        item: prior.item ?? null,
        // A bake-off contender keeps its checkout, so the new target picks up its work.
        projectPath: prior.worktreePath ?? resolved.projectPath,
        worktreePath: prior.worktreePath ?? null,
        branchName: prior.branchName ?? null,
        ...nextAttempt(prior, this.now()),
        addedAt: prior.addedAt ?? null,
        handoffNote: lines.join("\n"),
      };

      const latest = this.deps.runs.getRun(runId);
      const latestParams = latest && isPersistedWorkPlanParams(latest.params) ? latest.params : params;
      const retired = prior.flightId
        ? Array.from(new Set([...(latestParams.retiredFlightIds ?? []), prior.flightId]))
        : latestParams.retiredFlightIds;
      const workers = isSynth ? latestParams.workers : latestParams.workers.map((w, i) => (i === index ? next : w));
      this.deps.runs.updateRunParams(runId, {
        ...latestParams,
        workers,
        synthesizer: isSynth ? next : latestParams.synthesizer,
        ...(isSynth ? { synthesisDispatched: false } : {}),
        ...(prior.flightId && prior.workId ? { retiredWorkByFlight: {
          ...latestParams.retiredWorkByFlight, [prior.flightId]: prior.workId,
        } } : {}),
        retiredFlightIds: retired,
        memberCommands: this.rememberMemberCommand(latestParams, requestId, "reassign", fingerprint, index),
      } as unknown as Record<string, unknown>);
      return stop.flightId ? [stop.flightId] : [];
    });

    const summary = await this.reconcileRun(runId);
    return { run: summary!, index, cancelledFlightIds, replayed: false };
  }

  private deriveTerminalSummary(params: PersistedWorkPlanParams, state: RootSettlement): string {
    if (state === "cancelled" && params.cancelReason) return params.cancelReason;
    if (params.mode === "panel" || params.mode === "bakeoff" || params.mode === "pool") {
      const coverage = coverageOf(params.mode, params.workers, params)!;
      if (!coverage.met) {
        const gaps = coverage.gaps.map((i) => params.workers[i]!.item ?? params.workers[i]!.label);
        return `${teamOutcome(params)}: ${coverage.completed}/${coverage.total} completed (minimum ${coverage.minCompleted}). Gaps: ${gaps.join(", ")}`;
      }
      if (params.synthesizer && isTerminalWorkerState(params.synthesizer.state)) {
        return params.synthesizer.output ?? params.synthesizer.summary ?? params.synthesizer.error ?? params.brief;
      }
      const line = params.workers.map((w) => `${w.label}: ${w.summary ?? w.error ?? w.state}`).join(" | ");
      return line || params.brief;
    }
    if (params.mode === "relay") {
      const halted = params.workers.find((w) => w.state === "failed" || w.state === "cancelled");
      if (halted) return halted.error ?? halted.summary ?? params.brief;
      const last = params.workers[params.workers.length - 1];
      return last?.output ?? last?.summary ?? params.brief;
    }
    return params.brief;
  }

  private async persistTerminalRootWorkItem(
    run: WorkRunRecord,
    params: PersistedWorkPlanParams,
    state: RootSettlement,
    summary: string,
    updatedAt: number,
  ): Promise<WorkRunRecord> {
    await this.upsertRootWorkItem({
      workId: run.rootWorkId,
      runId: run.id,
      mode: params.mode,
      title: params.title,
      brief: params.brief,
      requesterId: params.requesterId,
      runContract: params.runContract,
      waitingLabel: params.pausedReason ?? undefined,
      state,
      summary,
      createdAt: run.createdAt,
      updatedAt,
    });
    const latest = this.deps.runs.getRun(run.id);
    if (latest && isPersistedWorkPlanParams(latest.params)) {
      return this.deps.runs.updateRunParams(run.id, {
        ...latest.params,
        rootTerminalSynced: state,
      } as unknown as Record<string, unknown>);
    }
    return run;
  }

  private async reconcileTerminalRootWorkItemLocked(
    run: WorkRunRecord,
    params: PersistedWorkPlanParams,
  ): Promise<WorkRunRecord> {
    if (!this.deps.upsertWorkItem) return run;
    const held = run.state === "paused" && params.coverageHeld;
    if (!held && run.state !== "completed" && run.state !== "cancelled") return run;
    // Only finish an interrupted write. A later human decision or a historical
    // settlement is not permission to rewrite the parent on GET or replay.
    if (params.rootTerminalSynced || (run.state === "completed" && runStateOf(run, params) === "partial")) return run;
    const root = this.deps.getWorkItem?.(run.rootWorkId);
    if (root && (root.kind !== "work_item" || root.state !== "working" || root.acceptanceState !== (params.runContract ? "pending" : "none"))) return run;
    const expectedState: RootSettlement = held ? "waiting"
      : runStateOf(run, params) === "completed" ? "done" : "cancelled";
    const summary = this.deriveTerminalSummary(params, expectedState);
    return this.persistTerminalRootWorkItem(run, params, expectedState, summary, this.now());
  }

  private async reconcileTerminalRootWorkItem(runId: string): Promise<void> {
    await this.withRunLock(runId, async () => {
      const current = this.deps.runs.getRun(runId);
      if (!current || !isPersistedWorkPlanParams(current.params)) return;
      await this.reconcileTerminalRootWorkItemLocked(current, current.params);
    });
  }

  private async syncLiveFlightsIntoParams(
    params: PersistedWorkPlanParams,
  ): Promise<{ params: PersistedWorkPlanParams; changed: boolean }> {
    if (!this.deps.getFlight) return { params, changed: false };
    let changed = false;

    const syncOne = async (worker: WorkPlanResolvedWorker): Promise<WorkPlanResolvedWorker> => {
      if (isTerminalWorkerState(worker.state) || !worker.flightId) return worker;
      const live = this.deps.getFlight?.(worker.flightId);
      if (!live) return worker;
      const phase = normalizeWorkTopologyPhase(live.state) as WorkPlanWorkerState;
      if (!isTerminalWorkerState(phase)) return worker;
      const replyText = (await this.deps.readFlightReply?.(live)) ?? live.output ?? live.summary ?? null;
      changed = true;
      return {
        ...worker,
        state: phase,
        summary: live.summary ?? worker.summary ?? null,
        output: replyText ?? worker.output ?? null,
        error: live.error ?? (phase === "failed" ? (live.summary ?? "Worker flight failed.") : null),
        completedAt: live.completedAt ?? this.now(),
        answered: workerAnswer(live),
      };
    };

    const workers = await Promise.all(params.workers.map(syncOne));
    const synthesizer = params.synthesizer ? await syncOne(params.synthesizer) : null;
    if (!changed) return { params, changed: false };
    return { params: { ...params, workers, synthesizer }, changed: true };
  }

  private async syncAndReconcileActiveRun(runId: string): Promise<WorkStartResponse> {
    return this.withRunLock(runId, async () => {
      let current = this.deps.runs.getRun(runId);
      if (!current || !isPersistedWorkPlanParams(current.params)) {
        throw makeHttpError(404, `No work run found for "${runId}".`, "work_run_not_found");
      }
      if (current.state !== "active") {
        const syncedRun = await this.reconcileTerminalRootWorkItemLocked(current, current.params);
        return { dryRun: false, ...this.toSummary(syncedRun, syncedRun.params as unknown as PersistedWorkPlanParams) };
      }
      if (this.isCancelRequested(runId)) {
        return { dryRun: false, ...this.toSummary(current, current.params) };
      }

      const synced = await this.syncLiveFlightsIntoParams(current.params);
      if (this.isCancelRequested(runId)) {
        const latest = this.deps.runs.getRun(runId) ?? current;
        return { dryRun: false, ...this.toSummary(latest, latest.params as unknown as PersistedWorkPlanParams) };
      }

      let params = synced.params;
      if (synced.changed) {
        current = this.deps.runs.updateRunParams(runId, params as unknown as Record<string, unknown>);
      }

      if (params.mode === "panel" || params.mode === "bakeoff" || params.mode === "pool") {
        if (params.workers.every((w) => isTerminalWorkerState(w.state))) {
          const updated = await this.advanceCompletedPanel(current, params);
          return { dryRun: false, ...this.toSummary(updated, updated.params as unknown as PersistedWorkPlanParams) };
        } else if (params.mode === "pool" && this.findPendingPoolDispatchIndices(runId, params).length > 0) {
          const updated = await this.dispatchPendingPoolSlots(current, params);
          return { dryRun: false, ...this.toSummary(updated, updated.params as unknown as PersistedWorkPlanParams) };
        }
        return { dryRun: false, ...this.toSummary(current, params) };
      }

      if (params.mode === "relay") {
        const haltedIdx = params.workers.findIndex((w) => w.state === "failed" || w.state === "cancelled");
        if (haltedIdx !== -1) {
          const halted = params.workers[haltedIdx]!;
          const cancelled = halted.state === "cancelled";
          const completedAt = halted.completedAt ?? this.now();
          const nextWorkers = [...params.workers];
          for (let j = haltedIdx + 1; j < nextWorkers.length; j += 1) {
            if (nextWorkers[j]!.state === "planned") {
              nextWorkers[j] = {
                ...nextWorkers[j]!,
                state: "cancelled",
                error: `Skipped because stage ${haltedIdx + 1} (${halted.label}) ${halted.state}.`,
                completedAt,
              };
            }
          }
          const nextParams: PersistedWorkPlanParams = { ...params, workers: nextWorkers, failed: !cancelled };
          current = this.deps.runs.updateRunParams(runId, nextParams as unknown as Record<string, unknown>);
          current = this.deps.runs.setRunState(runId, cancelled ? "cancelled" : "completed");
          current = await this.persistTerminalRootWorkItem(
            current,
            nextParams,
            "cancelled",
            halted.error ?? `Relay halted at stage ${haltedIdx + 1}.`,
            completedAt,
          );
          return { dryRun: false, ...this.toSummary(current, current.params as unknown as PersistedWorkPlanParams) };
        }

        if (params.workers.every((w) => w.state === "completed")) {
          const finalStage = params.workers[params.workers.length - 1]!;
          const nextParams: PersistedWorkPlanParams = { ...params, failed: false };
          current = this.deps.runs.updateRunParams(runId, nextParams as unknown as Record<string, unknown>);
          current = this.deps.runs.setRunState(runId, "completed");
          current = await this.persistTerminalRootWorkItem(
            current,
            nextParams,
            "done",
            finalStage.output ?? finalStage.summary ?? params.brief,
            finalStage.completedAt ?? this.now(),
          );
          return { dryRun: false, ...this.toSummary(current, current.params as unknown as PersistedWorkPlanParams) };
        }

        const pendingIdx = this.findPendingRelayStageIndex(params);
        if (pendingIdx > 0) {
          const updated = await this.dispatchPendingRelayStage(current, params, pendingIdx);
          return { dryRun: false, ...this.toSummary(updated, updated.params as unknown as PersistedWorkPlanParams) };
        }
      }

      return { dryRun: false, ...this.toSummary(current, params) };
    });
  }

  private async dispatchPendingRelayStage(
    run: WorkRunRecord,
    params: PersistedWorkPlanParams,
    nextIdx: number,
  ): Promise<WorkRunRecord> {
    const runId = run.id;
    const nextWorkers = [...params.workers];
    const candidate = nextWorkers[nextIdx];
    if (!candidate || !this.needsWorkerDispatch(candidate)) {
      return this.deps.runs.updateRunParams(runId, { ...params, workers: nextWorkers });
    }
    if (this.isCancelRequested(runId)) {
      return this.deps.runs.updateRunParams(runId, { ...params, workers: nextWorkers });
    }

    const nextStage: WorkPlanResolvedWorker = { ...candidate, state: "queued" };
    nextWorkers[nextIdx] = nextStage;
    this.deps.runs.updateRunParams(runId, { ...params, workers: nextWorkers });

    const dispatchedNext = await this.dispatchWorker(
      runId,
      run.rootWorkId,
      "relay",
      params.requesterId,
      nextStage,
      buildRelayStagePrompt(params.brief, nextStage, nextWorkers.slice(0, nextIdx), nextWorkers.length),
      params.title,
    );
    nextWorkers[nextIdx] = dispatchedNext;

    const postDispatch = this.deps.runs.getRun(runId);
    if (this.isCancelRequested(runId) || postDispatch?.state === "cancelled") {
      // Persist newly returned flightId so waiting cancel() cancels and reports it.
      if (!this.isCancelRequested(runId) && dispatchedNext.flightId && !isTerminalWorkerState(dispatchedNext.state) && this.deps.cancelFlight) {
        await this.deps.cancelFlight(dispatchedNext.flightId, "Cancelled by operator.").catch(() => false);
        nextWorkers[nextIdx] = {
          ...dispatchedNext,
          state: "cancelled",
          error: "Cancelled by operator.",
          completedAt: this.now(),
        };
      }
      return this.deps.runs.updateRunParams(runId, { ...params, workers: nextWorkers });
    }

    if (dispatchedNext.state === "failed") {
      for (let j = nextIdx + 1; j < nextWorkers.length; j += 1) {
        if (nextWorkers[j]!.state === "planned") {
          nextWorkers[j] = {
            ...nextWorkers[j]!,
            state: "cancelled",
            error: `Skipped because stage ${nextIdx + 1} failed to dispatch.`,
            completedAt: this.now(),
          };
        }
      }
      const failedParams: PersistedWorkPlanParams = { ...params, workers: nextWorkers, failed: true };
      this.deps.runs.updateRunParams(runId, failedParams as unknown as Record<string, unknown>);
      const saved = this.deps.runs.setRunState(runId, "completed");
      return this.persistTerminalRootWorkItem(
        saved,
        failedParams,
        "cancelled",
        dispatchedNext.error ?? `Stage ${nextIdx + 1} failed to dispatch.`,
        this.now(),
      );
    }

    return this.deps.runs.updateRunParams(runId, { ...params, workers: nextWorkers });
  }

  private async dispatchPendingPoolSlots(
    run: WorkRunRecord,
    params: PersistedWorkPlanParams,
  ): Promise<WorkRunRecord> {
    const runId = run.id;
    let currentRun = run;
    let currentParams = params;

    // Loop so if a newly dispatched item fails synchronously, the freed slot is immediately refilled
    // (or the run settles cleanly once all items are terminal).
    while (!this.isCancelRequested(runId) && currentRun.state === "active") {
      const slotIndices = this.findPendingPoolDispatchIndices(runId, currentParams);
      if (slotIndices.length === 0) break;

      const nextWorkers = [...currentParams.workers];
      for (const idx of slotIndices) {
        nextWorkers[idx] = { ...nextWorkers[idx]!, state: "queued" };
        this.inFlightWorkerDispatches.add(this.workerDispatchKey(runId, idx));
      }
      currentParams = { ...currentParams, workers: nextWorkers };
      currentRun = this.deps.runs.updateRunParams(runId, currentParams as unknown as Record<string, unknown>);

      let dispatched: Array<{ idx: number; result: WorkPlanResolvedWorker }> = [];
      try {
        dispatched = await Promise.all(
          slotIndices.map(async (idx) => {
            const itemWorker = nextWorkers[idx]!;
            const result = await this.dispatchWorker(
              runId,
              currentRun.rootWorkId,
              "pool",
              currentParams.requesterId,
              itemWorker,
              buildPoolItemPrompt(currentParams.brief, itemWorker, nextWorkers.length),
              currentParams.title,
            );
            return { idx, result };
          }),
        );
      } finally {
        for (const idx of slotIndices) {
          this.inFlightWorkerDispatches.delete(this.workerDispatchKey(runId, idx));
        }
      }

      for (const entry of dispatched) {
        nextWorkers[entry.idx] = entry.result;
      }

      const postDispatch = this.deps.runs.getRun(runId);
      if (this.isCancelRequested(runId) || postDispatch?.state === "cancelled") {
        if (!this.isCancelRequested(runId)) {
          for (const entry of dispatched) {
            if (entry.result.flightId && !isTerminalWorkerState(entry.result.state) && this.deps.cancelFlight) {
              await this.deps.cancelFlight(entry.result.flightId, "Cancelled by operator.").catch(() => false);
              nextWorkers[entry.idx] = {
                ...entry.result,
                state: "cancelled",
                error: "Cancelled by operator.",
                completedAt: this.now(),
              };
            }
          }
        }
        return this.deps.runs.updateRunParams(runId, { ...currentParams, workers: nextWorkers } as unknown as Record<string, unknown>);
      }

      currentParams = { ...currentParams, workers: nextWorkers };
      currentRun = this.deps.runs.updateRunParams(runId, currentParams as unknown as Record<string, unknown>);

      if (nextWorkers.every((w) => isTerminalWorkerState(w.state))) {
        return this.advanceCompletedPanel(currentRun, currentParams);
      }

      // Only continue looping if at least one newly dispatched item immediately reached terminal state.
      if (!dispatched.some((entry) => isTerminalWorkerState(entry.result.state))) {
        break;
      }
    }

    return currentRun;
  }

  private async settleTeam(
    run: WorkRunRecord,
    params: PersistedWorkPlanParams,
    completedAt: number,
  ): Promise<WorkRunRecord> {
    const outcome = teamOutcome(params);
    // A failed contracted assignment, even a one-item pool or its write-up,
    // remains repairable. Explicit run cancellation uses the cancellation path.
    const coverageHeld = outcome === "partial" || (!!params.runContract && outcome !== "completed");
    const writeUpFailed = coverageHeld && coverageOf(params.mode, params.workers, params)?.met;
    const state = coverageHeld ? "waiting" : outcome === "completed" ? "done" : "cancelled";
    const finalParams = {
      ...params, failed: outcome === "failed", coverageHeld,
      pausedReason: writeUpFailed ? "Hand off the failed write-up, then resume."
        : coverageHeld ? "Reassign or waive missing members, then resume." : null,
      rootTerminalSynced: null,
    };
    this.deps.runs.updateRunParams(run.id, { ...finalParams });
    const saved = this.deps.runs.setRunState(run.id, coverageHeld ? "paused" : outcome === "cancelled" ? "cancelled" : "completed");
    return this.persistTerminalRootWorkItem(
      saved, finalParams, state, this.deriveTerminalSummary(finalParams, state), completedAt,
    );
  }

  private async advanceCompletedPanel(
    run: WorkRunRecord,
    params: PersistedWorkPlanParams,
    completedAt = this.now(),
  ): Promise<WorkRunRecord> {
    const runId = run.id;
    if (params.synthesizer && isTerminalWorkerState(params.synthesizer.state)) {
      return this.settleTeam(run, params, params.synthesizer.completedAt ?? completedAt);
    }
    const synthNeedsDispatch = Boolean(
      params.synthesizer
      && (!params.synthesisDispatched || this.needsWorkerDispatch(params.synthesizer)),
    );
    // Never settle a panel/bakeoff/pool run while a synthesizer has already been dispatched with a live flight.
    if (params.synthesizer && !synthNeedsDispatch) {
      return run;
    }

    const nextWorkers = params.workers;
    const coverage = coverageOf(params.mode, nextWorkers, params)!;

    if (params.synthesizer && synthNeedsDispatch && coverage.met) {
      if (this.isCancelRequested(runId)) {
        return this.deps.runs.updateRunParams(runId, { ...params, workers: nextWorkers });
      }
      // Intent-before-effect: persist synthesisDispatched=true before calling acceptDelivery.
      const plannedSynth: WorkPlanResolvedWorker = { ...params.synthesizer, state: "queued" };
      this.deps.runs.updateRunParams(runId, {
        ...params,
        workers: nextWorkers,
        synthesizer: plannedSynth,
        synthesisDispatched: true,
      });

      const synthesisPrompt = params.mode === "bakeoff"
        ? buildBakeoffJudgePrompt(params.brief, nextWorkers)
        : buildSynthesisPrompt(params.brief, nextWorkers);

      const dispatchedSynth = await this.dispatchWorker(
        runId,
        run.rootWorkId,
        params.mode,
        params.requesterId,
        plannedSynth,
        synthesisPrompt,
        params.title,
      );

      const postDispatch = this.deps.runs.getRun(runId);
      if (this.isCancelRequested(runId) || postDispatch?.state === "cancelled") {
        let finalSynth = dispatchedSynth;
        if (!this.isCancelRequested(runId) && dispatchedSynth.flightId && !isTerminalWorkerState(dispatchedSynth.state) && this.deps.cancelFlight) {
          await this.deps.cancelFlight(dispatchedSynth.flightId, "Cancelled by operator.").catch(() => false);
          finalSynth = {
            ...dispatchedSynth,
            state: "cancelled",
            error: "Cancelled by operator.",
            completedAt: this.now(),
          };
        }
        return this.deps.runs.updateRunParams(runId, {
          ...params,
          workers: nextWorkers,
          synthesizer: finalSynth,
          synthesisDispatched: true,
        });
      }

      const dispatched = { ...params, synthesizer: dispatchedSynth, synthesisDispatched: true };
      if (isTerminalWorkerState(dispatchedSynth.state)) {
        return this.settleTeam(run, dispatched, dispatchedSynth.completedAt ?? this.now());
      }
      return this.deps.runs.updateRunParams(runId, dispatched);
    }

    if (!params.runContract && params.synthesizer && !nextWorkers.some((w) => w.state === "completed")) {
      const synthesizer = {
        ...params.synthesizer, state: "cancelled" as const, completedAt,
        error: "Skipped synthesis: no member completed.",
      };
      return this.settleTeam(run, { ...params, synthesizer }, completedAt);
    }
    return this.settleTeam(run, params, completedAt);
  }

  /**
   * Hook called from `broker-daemon.ts` whenever any flight reaches a terminal
   * state (`completed`, `failed`, or `cancelled`). Advances panel fan-in
   * synthesis and relay stage handoffs atomically.
   */
  async onTerminalFlight(flight: FlightRecord, invocation?: InvocationRequest): Promise<void> {
    const runId = typeof invocation?.metadata?.workPlanRunId === "string"
      ? invocation.metadata.workPlanRunId.trim()
      : null;
    if (!runId) return;

    await this.withRunLock(runId, async () => {
      const initialRun = this.deps.runs.getRun(runId);
      if (!initialRun || !isPersistedWorkPlanParams(initialRun.params)) return;
      if (this.isCancelRequested(runId)) return;
      // A flight stopped by a hand-off or removal no longer speaks for its member.
      if (initialRun.params.retiredFlightIds?.includes(flight.id)) return;
      if (initialRun.state !== "active" && initialRun.state !== "paused") {
        // Repair a stale root work item if an earlier terminal root write failed.
        await this.reconcileTerminalRootWorkItemLocked(initialRun, initialRun.params);
        return;
      }

      const stageRole = invocation?.metadata?.workPlanStageRole;
      const workerIndex = typeof invocation?.metadata?.workPlanWorkerIndex === "number"
        ? invocation.metadata.workPlanWorkerIndex
        : -1;

      const slot = stageRole === "synthesizer" ? initialRun.params.synthesizer : initialRun.params.workers[workerIndex];
      if (stageRole === "synthesizer" && !initialRun.params.synthesisDispatched) return;
      if (slot && (slot.attempt ?? 0) > 0 && slot.flightId !== flight.id
        && (slot.flightId || invocation?.metadata?.workPlanAttempt !== slot.attempt)) return;

      const replyText = (await this.deps.readFlightReply?.(flight, invocation)) ?? flight.output ?? flight.summary ?? null;
      const phase = normalizeWorkTopologyPhase(flight.state) as WorkPlanWorkerState;
      const completedAt = flight.completedAt ?? this.now();

      // Re-check run state and pending cancel signal AFTER awaiting readFlightReply so
      // cancellation and completion always agree on a single serialized terminal transition.
      const run = this.deps.runs.getRun(runId);
      if (!run || !isPersistedWorkPlanParams(run.params)) return;
      if ((run.state !== "active" && run.state !== "paused") || this.isCancelRequested(runId)) return;

      const params = run.params;
      // While paused, record what finished but start nothing; resume advances the run.
      const held = run.state === "paused";

      const applyTerminal = (worker: WorkPlanResolvedWorker): WorkPlanResolvedWorker => ({
        ...worker,
        flightId: worker.flightId ?? flight.id,
        invocationId: worker.invocationId ?? flight.invocationId,
        workId: worker.workId ?? (invocation && invocationWorkId(invocation)) ?? null,
        state: phase,
        summary: flight.summary ?? worker.summary ?? null,
        output: replyText ?? worker.output ?? null,
        error: flight.error ?? (phase === "failed" ? (flight.summary ?? "Worker flight failed.") : null),
        completedAt,
        answered: workerAnswer(flight),
      });

      if (params.mode === "panel" || params.mode === "bakeoff" || params.mode === "pool") {
        if (stageRole === "synthesizer" && params.synthesizer) {
          if (isTerminalWorkerState(params.synthesizer.state)) return;
          const nextSynth = applyTerminal(params.synthesizer);
          if (held) {
            this.deps.runs.updateRunParams(runId, { ...params, synthesizer: nextSynth } as unknown as Record<string, unknown>);
            return;
          }
          await this.settleTeam(run, { ...params, synthesizer: nextSynth }, completedAt);
          return;
        }

        const idx = workerIndex >= 0 && workerIndex < params.workers.length
          ? workerIndex
          : params.workers.findIndex((w) => w.flightId === flight.id || w.invocationId === flight.invocationId);
        if (idx === -1) return;

        // If this worker is already terminal, recover a stranded synthesis handoff or pool slot if needed,
        // otherwise treat the replay as a strict no-op.
        if (isTerminalWorkerState(params.workers[idx]!.state)) {
          if (held) return;
          if (params.workers.every((w) => isTerminalWorkerState(w.state))) {
            await this.advanceCompletedPanel(run, params, completedAt);
          } else if (params.mode === "pool" && this.findPendingPoolDispatchIndices(runId, params).length > 0) {
            await this.dispatchPendingPoolSlots(run, params);
          }
          return;
        }

        // Ignore late worker terminal callbacks once synthesis has a live flight.
        if (params.synthesisDispatched && params.synthesizer && !this.needsWorkerDispatch(params.synthesizer)) {
          return;
        }

        const nextWorkers = [...params.workers];
        nextWorkers[idx] = applyTerminal(nextWorkers[idx]!);
        const nextParams: PersistedWorkPlanParams = { ...params, workers: nextWorkers };
        if (held) {
          this.deps.runs.updateRunParams(runId, nextParams as unknown as Record<string, unknown>);
          return;
        }

        const allTerminal = nextWorkers.every((w) => isTerminalWorkerState(w.state));
        if (!allTerminal) {
          const saved = this.deps.runs.updateRunParams(runId, nextParams as unknown as Record<string, unknown>);
          if (params.mode === "pool") {
            await this.dispatchPendingPoolSlots(saved, nextParams);
          }
          return;
        }

        await this.advanceCompletedPanel(run, nextParams, completedAt);
        return;
      }

      if (params.mode === "relay") {
        const idx = workerIndex >= 0 && workerIndex < params.workers.length
          ? workerIndex
          : params.workers.findIndex((w) => w.flightId === flight.id || w.invocationId === flight.invocationId);
        if (idx === -1) return;

        // If this stage is already terminal, recover any stranded next-stage handoff
        // (queued without a flightId after a crash); otherwise treat the replay as a no-op.
        if (isTerminalWorkerState(params.workers[idx]!.state)) {
          if (held) return;
          const pendingIdx = this.findPendingRelayStageIndex(params);
          if (pendingIdx > 0) {
            await this.dispatchPendingRelayStage(run, params, pendingIdx);
          }
          return;
        }

        const nextWorkers = [...params.workers];
        nextWorkers[idx] = applyTerminal(nextWorkers[idx]!);
        if (held) {
          this.deps.runs.updateRunParams(runId, { ...params, workers: nextWorkers } as unknown as Record<string, unknown>);
          return;
        }

        if (nextWorkers[idx]!.state !== "completed") {
          const cancelled = nextWorkers[idx]!.state === "cancelled";
          for (let j = idx + 1; j < nextWorkers.length; j += 1) {
            if (nextWorkers[j]!.state === "planned") {
              nextWorkers[j] = {
                ...nextWorkers[j]!,
                state: "cancelled",
                error: `Skipped because stage ${idx + 1} (${nextWorkers[idx]!.label}) ${nextWorkers[idx]!.state}.`,
                completedAt,
              };
            }
          }
          const haltedParams: PersistedWorkPlanParams = { ...params, workers: nextWorkers, failed: !cancelled };
          this.deps.runs.updateRunParams(runId, haltedParams as unknown as Record<string, unknown>);
          const saved = this.deps.runs.setRunState(runId, cancelled ? "cancelled" : "completed");
          await this.persistTerminalRootWorkItem(
            saved,
            haltedParams,
            "cancelled",
            nextWorkers[idx]!.error ?? `Relay halted at stage ${idx + 1}.`,
            completedAt,
          );
          return;
        }

        const nextIdx = idx + 1;
        if (nextIdx < nextWorkers.length) {
          if (!this.needsWorkerDispatch(nextWorkers[nextIdx])) {
            // Next stage was already dispatched with a flightId; do not settle the relay early.
            this.deps.runs.updateRunParams(runId, { ...params, workers: nextWorkers });
            return;
          }
          await this.dispatchPendingRelayStage(run, { ...params, workers: nextWorkers }, nextIdx);
          return;
        }

        // Only the actual final stage (`idx === nextWorkers.length - 1`) settles the relay.
        const finalStage = nextWorkers[idx]!;
        const finalParams: PersistedWorkPlanParams = { ...params, workers: nextWorkers, failed: false };
        this.deps.runs.updateRunParams(runId, finalParams as unknown as Record<string, unknown>);
        const saved = this.deps.runs.setRunState(runId, "completed");
        await this.persistTerminalRootWorkItem(
          saved,
          finalParams,
          "done",
          finalStage.output ?? finalStage.summary ?? params.brief,
          completedAt,
        );
      }
    });
  }
}
