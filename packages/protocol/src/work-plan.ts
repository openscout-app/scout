import type { HostMachineReading } from "./host-machine.js";
import { splitScoutRuntimeModelAndEffort } from "./runtime-execution.js";
import type { WatchBinding, WatchRequest } from "./watch.js";
import type { WorkTopology } from "./work-topology.js";

export type WorkPlanMode = "panel" | "relay" | "bakeoff" | "pool" | "sweep";

export const WORK_PLAN_MODES: readonly WorkPlanMode[] = [
  "panel",
  "relay",
  "bakeoff",
  "pool",
  "sweep",
] as const;

export const WORK_PLAN_LAUNCH_PROFILES = new Set([
  "antigravity",
  "carbon",
  "neon",
  "fable",
  "kimi",
  "grok",
  "opus",
  "oc",
  "opencode",
  "deepseek",
  "dsf",
]);

export const WORK_PLAN_KNOWN_HARNESSES = new Set([
  "claude",
  "codex",
  "grok",
  "grok-acp",
  "kimi",
  "flue",
  "cursor",
  "opencode",
  "pi",
  "devin",
  "antigravity",
  "oc",
  "agy",
  "antigravity-acp",
]);

export const WORK_PLAN_EFFORTS = new Set([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);

export interface ParsedWorkWorkerSpec {
  raw: string;
  label: string | null;
  kind: "role" | "profile" | "runtime" | "agent";
  role?: string;
  profile?: string;
  harness?: string;
  model?: string;
  reasoningEffort?: string;
  host?: string;
  agentTarget?: string;
}

export const WORK_COVERAGE_CAPABILITY = "scout.work-coverage/v1";
/** Runtimes older than this capability would drop `watch` without a word. */
export const WATCH_SETUPS_CAPABILITY = "scout.watch-setups/v1";

export interface WorkCoveragePolicy {
  /** Zero-based resolved member indices (items in pools). Excluded from the minimum. */
  optionalIndices?: number[];
  /** Non-optional completions needed: defaults to all for pools, one for panels and bakeoffs. */
  minCompleted?: number;
}

export interface WorkCoverageWaiver {
  index: number;
  actorId: string;
  reason: string;
  at: number;
}

export interface WorkCoverage {
  /** Counts exclude optional members and the synthesizer. */
  total: number;
  completed: number;
  minCompleted: number;
  optionalIndices: number[];
  /** Explicit exclusions made after start. Waived members keep their results. */
  waivers: WorkCoverageWaiver[];
  /** Zero-based non-optional failures/cancellations, including staged replacements. */
  gaps: number[];
  /** False when excluding another required item would violate the minimum. */
  canWaive?: boolean;
  /** Contribution threshold only; synthesis and run settlement may still be pending. */
  met: boolean;
}

export interface WorkPlanSpec extends WorkCoveragePolicy {
  /** Integration contract on the root only, never inherited by workers. */
  runContract?: import("./run-contract.js").RunContractInput;
  brief: string;
  title?: string;
  mode?: WorkPlanMode;
  projectPath?: string;
  workers?: string[];
  /** Target spec for fan-in synthesis (`false` explicitly skips synthesis). */
  synthesize?: string | false;
  /** Explicit items for pool mode. */
  items?: string[];
  concurrency?: number;
  worktrees?: boolean;
  /** Declarative lifecycle / sweep options. */
  lifecycle?: string;
  representativePage?: string;
  pages?: string[];
  channel?: string;
  connectionId?: string;
  baseSha?: string;
  role?: string;
  lead?: string;
  /**
   * Attach a watcher to this mission: a setup name from crew.json, or a setup
   * with changes. It stops when the mission reaches a terminal state.
   */
  watch?: WatchRequest;
  runId?: string;
  requestId?: string;
  requesterId?: string;
  dryRun?: boolean;
}

/** The watcher a plan attaches. `assignmentId` is null on a dry run. */
export interface WorkWatchSummary extends WatchBinding {
  assignmentId: string | null;
}

export type WorkPlanWorkerState =
  | "planned"
  | "queued"
  | "waking"
  | "running"
  | "waiting"
  | "completed"
  | "failed"
  | "cancelled";

/**
 * `verified`: the account's own model list names the model.
 * `not_listed`: Scout read that list and the model is not in it.
 * `not_verified`: Scout has no such list, or the model is not known yet.
 */
export type WorkPlanModelAvailability = "verified" | "not_listed" | "not_verified";

/** Who is expected to answer for a worker, and how much of that Scout checked. */
export interface WorkPlanWorkerRoute {
  harness: string | null;
  /** The harness's display name. */
  harnessLabel: string | null;
  /** The exact model id the launch names. Null when the harness or agent picks it. */
  model: string | null;
  /** False when the launch names no model, so the account default answers. */
  pinned: boolean;
  /** The account or subscription that carries the work. Null when Scout cannot tell. */
  account: string | null;
  availability: WorkPlanModelAvailability;
  /** Why the availability is what it is, in words. */
  detail: string;
  /** When the harness wrote the account's model list, in milliseconds. */
  listedAt?: number;
  /** Why the runtime will refuse this launch, from the check delivery runs. */
  refusal?: string;
}

/** What a completed worker ran on, as its harness reported it. */
export interface WorkPlanWorkerAnswer {
  /** Null when the harness did not report it. */
  harness: string | null;
  /** Null when the harness did not report it. */
  model: string | null;
  /** What the runtime launched. A null model is the account default. */
  sent: { harness: string | null; model: string | null };
  /** True when the reported harness or model differs from what was launched. */
  substituted: boolean;
}

export interface WorkPlanResolvedWorker {
  index: number;
  label: string;
  raw: string;
  stageRole: "worker" | "synthesizer" | "stage" | "page" | "item";
  stageIndex: number;
  resolutionSource: "crew" | "profile" | "runtime" | "agent" | "auto";
  role?: string | null;
  profile?: string | null;
  harness?: string | null;
  model?: string | null;
  /**
   * The model the runtime resolves this worker to now: a profile's model, with
   * aliases expanded. Null when the runtime cannot say. Set on responses only;
   * dispatch reads `model`.
   */
  resolvedModel?: string | null;
  /** Recorded when the worker is planned. Dispatch does not read it. */
  route?: WorkPlanWorkerRoute | null;
  /** Set once the worker completes. */
  answered?: WorkPlanWorkerAnswer | null;
  reasoningEffort?: string | null;
  host?: string | null;
  agentTarget?: string | null;
  projectPath: string;
  worktreePath?: string | null;
  branchName?: string | null;
  item?: string | null;
  workId?: string | null;
  invocationId?: string | null;
  flightId?: string | null;
  state: WorkPlanWorkerState;
  summary?: string | null;
  output?: string | null;
  error?: string | null;
  startedAt?: number | null;
  completedAt?: number | null;
  /** Set when the operator added this member after the run started. */
  addedAt?: number | null;
  /** How many times this member was handed to a new target. */
  attempt?: number | null;
  /** The target this member was handed off from, most recent first. */
  reassignedFrom?: WorkPlanReassignment | null;
  /** Context carried into the next dispatch of a handed-off member. */
  handoffNote?: string | null;
}

export interface WorkPlanReassignment {
  summary?: string | null;
  output?: string | null;
  error?: string | null;
  label: string;
  agentTarget?: string | null;
  flightId?: string | null;
  workId?: string | null;
  state: WorkPlanWorkerState;
  at: number;
}

export type WorkPlanRunState =
  | "planned"
  | "active"
  | "paused"
  | "partial"
  | "completed"
  | "failed"
  | "cancelled";

export interface WorkStartResponse {
  dryRun: boolean;
  workId: string;
  runId: string;
  mode: WorkPlanMode;
  title: string;
  brief: string;
  projectPath: string;
  state: WorkPlanRunState;
  followUrl: string;
  topology: WorkTopology;
  coverage?: WorkCoverage;
  workers: WorkPlanResolvedWorker[];
  synthesizer: WorkPlanResolvedWorker | null;
  concurrency?: number | null;
  worktrees?: boolean;
  watch?: WorkWatchSummary;
  warnings?: string[];
  /** The machines this plan runs on, as they are now. Only with `x-scout-include: machine`, and never recorded. */
  machines?: WorkPlanMachine[];
  sweep?: Record<string, unknown> | null;
}

export interface WorkPlanMachine extends HostMachineReading {
  /** Members of this plan placed on the machine, the synthesizer included. */
  members: number;
}

export interface WorkRunSummary {
  runId: string;
  workId: string;
  mode: WorkPlanMode;
  title: string;
  brief: string;
  projectPath: string;
  state: WorkPlanRunState;
  followUrl: string;
  topology: WorkTopology;
  coverage?: WorkCoverage;
  workers: WorkPlanResolvedWorker[];
  synthesizer: WorkPlanResolvedWorker | null;
  concurrency?: number | null;
  worktrees?: boolean;
  /** The watcher attached to this plan, and its assignment. */
  watch?: WorkWatchSummary;
  /** Why the run is paused or held for partial coverage repair. */
  pausedReason?: string | null;
  createdAt: number;
  updatedAt: number;
}

/** Body of `POST /v1/work/:id/pause`. */
export interface WorkPauseRequest {
  reason?: string;
  requestId?: string;
  requesterId?: string;
}

/** Body of `POST /v1/work/:id/resume`. */
export interface WorkResumeRequest {
  requestId?: string;
  requesterId?: string;
}

/** Body of `POST /v1/work/:id/workers`: add a member to a panel, bake-off or pool run. */
export interface WorkAddWorkerRequest {
  /** Worker selector, same grammar as `WorkPlanSpec.workers`. Optional for pool runs. */
  worker?: string;
  /** The item text a pool member works on. Required for pool runs. */
  item?: string;
  requestId?: string;
  requesterId?: string;
}

/** Body of `POST /v1/work/:id/workers/:index/cancel`. */
export interface WorkRemoveWorkerRequest {
  /** Required to waive a failed or cancelled contribution. */
  reason?: string;
  requestId?: string;
  requesterId?: string;
}

/** Body of `POST /v1/work/:id/workers/:index/reassign`. */
export interface WorkReassignWorkerRequest {
  /** Worker selector for the new target. */
  worker: string;
  /** Operator note carried into the hand-off. */
  note?: string;
  requestId?: string;
  requesterId?: string;
}

/** Response of the pause and resume commands. */
export interface WorkPauseResponse {
  run: WorkRunSummary;
  /** True when the run was already in the requested state. */
  unchanged: boolean;
}

/** Response of the add, remove and reassign member commands. */
export interface WorkWorkerChangeResponse {
  run: WorkRunSummary;
  /** Index of the member the command changed. The synthesizer's index is `workers.length`. */
  index: number;
  /** Flights the command stopped. */
  cancelledFlightIds: string[];
  /** True when a replayed requestId matched an earlier command. */
  replayed: boolean;
}

export interface WorkCancelResponse {
  workId: string;
  runId: string | null;
  state: WorkPlanRunState;
  cancelledFlightIds: string[];
  alreadyTerminal: boolean;
  reason?: string | null;
}

/**
 * Parse a single worker selector token using Scout's existing addressing grammar:
 * - `@hudson` or `to:hudson` -> explicit agent target
 * - `[label:]<harness>[/<model>[/<effort>]][@<host>]` -> runtime spec
 * - `[label:]<profile>[@<host>]` -> launch profile (`opus`, `kimi`, `grok`, ...)
 * - `[label:]<role>[@<host>]` -> crew role slot (`worker`, `architect`, ...), or a
 *   bare model name (`gpt-6.3-astra`) when no such role is configured
 */
export function parseWorkWorkerSpec(rawToken: string): ParsedWorkWorkerSpec {
  const raw = rawToken.trim();
  if (!raw) {
    throw new Error("Worker spec cannot be empty.");
  }

  let label: string | null = null;
  let body = raw;

  if (body.startsWith("@")) {
    const target = body.slice(1).trim();
    if (!target) throw new Error(`Invalid agent worker spec "${raw}".`);
    return { raw, label: null, kind: "agent", agentTarget: target };
  }

  if (body.toLowerCase().startsWith("to:")) {
    const target = body.slice(3).trim();
    if (!target) throw new Error(`Invalid agent worker spec "${raw}".`);
    return { raw, label: null, kind: "agent", agentTarget: target };
  }

  // Optional `label:target` prefix (e.g. `architect:codex/gpt-6.2-astra` or `reviewer:opus`).
  const colonIdx = body.indexOf(":");
  if (colonIdx > 0) {
    const candidateLabel = body.slice(0, colonIdx).trim();
    const rest = body.slice(colonIdx + 1).trim();
    if (candidateLabel && rest && /^[a-zA-Z0-9._-]+$/.test(candidateLabel)) {
      label = candidateLabel;
      body = rest;
    }
  }

  if (body.startsWith("@")) {
    const target = body.slice(1).trim();
    if (!target) throw new Error(`Invalid agent worker spec "${raw}".`);
    return { raw, label, kind: "agent", agentTarget: target };
  }

  let host: string | undefined;
  const atIdx = body.lastIndexOf("@");
  if (atIdx > 0) {
    const hostPart = body.slice(atIdx + 1).trim();
    const specPart = body.slice(0, atIdx).trim();
    if (hostPart && specPart) {
      host = hostPart;
      body = specPart;
    }
  }

  if (body.includes("/")) {
    const parts = body.split("/").map((part) => part.trim()).filter(Boolean);
    const harness = parts[0]?.toLowerCase();
    if (!harness || !WORK_PLAN_KNOWN_HARNESSES.has(harness)) {
      throw new Error(`Unknown harness "${parts[0] ?? ""}" in worker spec "${raw}".`);
    }
    const { model, effort: rawEffort } = splitScoutRuntimeModelAndEffort(harness, parts.slice(1));
    const effort = rawEffort?.toLowerCase();
    if (effort && !WORK_PLAN_EFFORTS.has(effort)) {
      throw new Error(`Invalid reasoning effort "${effort}" in worker spec "${raw}".`);
    }
    return {
      raw,
      label,
      kind: "runtime",
      harness,
      ...(model ? { model } : {}),
      ...(effort ? { reasoningEffort: effort } : {}),
      ...(host ? { host } : {}),
    };
  }

  const lower = body.toLowerCase();
  // Pure launch profiles that are not also direct harness names (e.g. opus, fable, carbon, neon)
  // vs dual names like kimi/grok/antigravity/opencode/oc where profile resolves model+harness cleanly.
  if (WORK_PLAN_LAUNCH_PROFILES.has(lower)) {
    return {
      raw,
      label,
      kind: "profile",
      profile: lower,
      ...(host ? { host } : {}),
    };
  }

  if (WORK_PLAN_KNOWN_HARNESSES.has(lower)) {
    return {
      raw,
      label,
      kind: "runtime",
      harness: lower,
      ...(host ? { host } : {}),
    };
  }

  return {
    raw,
    label,
    kind: "role",
    role: body,
    ...(host ? { host } : {}),
  };
}

/** Infer the canonical execution mode when the caller omits `mode`. */
export function inferWorkPlanMode(spec: WorkPlanSpec): WorkPlanMode {
  if (spec.mode !== undefined) {
    if (!WORK_PLAN_MODES.includes(spec.mode)) {
      throw new Error(`Invalid work mode "${String(spec.mode)}". Expected one of: ${WORK_PLAN_MODES.join(", ")}.`);
    }
    return spec.mode;
  }
  if (
    spec.lifecycle?.trim().toLowerCase().includes("sweep")
    || Boolean(spec.representativePage?.trim())
    || (Array.isArray(spec.pages) && spec.pages.length > 0)
  ) {
    return "sweep";
  }
  if (Array.isArray(spec.items) && spec.items.length > 0) {
    return "pool";
  }
  if (spec.worktrees) {
    return "bakeoff";
  }
  return "panel";
}

export function deriveWorkPlanTitle(brief: string, explicitTitle?: string): string {
  const explicit = explicitTitle?.trim();
  if (explicit) return explicit;
  const firstLine = brief
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? "Swarm work";
  return firstLine.length > 96 ? `${firstLine.slice(0, 93).trimEnd()}...` : firstLine;
}
