import { createHash, randomUUID } from "node:crypto";
import {
  DESIGN_SWEEP_WORK_LIFECYCLE,
  compileWorkLifecycle,
  validateWorkLifecycle,
  type CompiledWorkLifecycle,
  type VercelBoardPlanTask,
  type WorkLifecycle,
} from "@openscout/protocol";

import {
  HostResourceLeaseManager,
  type HostResourceGrant,
  type HostResourceSlotRef,
} from "../host-resource-leases.js";
import type { ControlPlaneSqliteTransactionalDatabase } from "../sqlite-adapter.js";
import {
  WorkRunStore,
  type RecordWorkEvidenceInput,
  type WorkEvidenceKind,
  type WorkEvidenceRecord,
  type WorkRunRecord,
} from "../work-evidence.js";
import {
  WorkStepRunner,
  computeWorkStepInputDigest,
  planStationSteps,
  type ReconcileOnBootResult,
  type StationStepPlan,
  type WorkStepRecord,
} from "../work-step-runner.js";
import { vercelBoardClientId } from "./outbox.js";
import { VercelBoardStore, type VercelBoardOutboxRow } from "./store.js";

export interface DesignSweepPageSpec {
  /** Stable route or page identifier, e.g. `/chats`, `/home`, `/ops`. */
  pageKey: string;
  /** Scout work item ID for this page. */
  workId: string;
  /** Route or URL path rendered during capture. */
  route: string;
  title?: string;
  beforeScreenshotRef: string;
  beforeScreenshotSha256: string;
}

export interface DesignSweepParams {
  channel: string;
  planId: string;
  lead: string | null;
  role: string | null;
  repoRoot: string;
  brief: string;
  title?: string | null;
  requestId?: string | null;
  requestFingerprint?: string | null;
  maxRounds: number;
  representativePage: string;
  pages: DesignSweepPageSpec[];
  calibrationOpenedAt: number | null;
  calibrationRound: number | null;
  calibrationDirectionId: string | null;
  calibrationOutboxClientId: string | null;
  pageRounds: Record<string, number>;
}

export interface StartDesignSweepInput {
  runId?: string;
  connectionId: string;
  channel: string;
  planId?: string;
  rootWorkId: string;
  repoRoot: string;
  baseSha: string;
  brief: string;
  title?: string | null;
  requestId?: string | null;
  requestFingerprint?: string | null;
  briefRev: string;
  captureSettingsHash: string;
  representativePage: string;
  pages: DesignSweepPageSpec[];
  lead?: string | null;
  /** Board role selector (used for task `for` / `scout.role` label). */
  role?: string | null;
  /** Optional custom lifecycle overriding `scout.design-sweep`; pinned by hash on the run. */
  lifecycle?: WorkLifecycle;
  maxFailures?: number;
}

export interface StartDesignSweepResult {
  run: WorkRunRecord;
  params: DesignSweepParams;
  briefEvidence: WorkEvidenceRecord;
  beforeEvidence: WorkEvidenceRecord[];
  representativeOutboxRow: VercelBoardOutboxRow;
}

export interface ExecuteLeasedDesignStepInput<TResult = Record<string, unknown>> {
  runId: string;
  pageKey: string;
  station: "authoring" | "verifying" | "review" | "integrating";
  stepId: string;
  round?: number;
  inputDigest: string;
  resources?: HostResourceSlotRef[];
  leaseTtlMs?: number;
  ownerPgid?: number | null;
  pidStartToken?: string | null;
  execute: (context: {
    step: WorkStepRecord;
    page: DesignSweepPageSpec;
    round: number;
    grants: HostResourceGrant[];
  }) => Promise<{
    headSha?: string | null;
    branchRef?: string | null;
    flightId?: string | null;
    result?: TResult | null;
    evidence?: Array<Omit<RecordWorkEvidenceInput, "runId" | "workId" | "round" | "producedByStepId">>;
  }>;
}

export type ExecuteLeasedDesignStepResult =
  | { status: "memoized"; step: WorkStepRecord; evidence: WorkEvidenceRecord[] }
  | { status: "in_progress"; step: WorkStepRecord; evidence: WorkEvidenceRecord[] }
  | { status: "completed"; step: WorkStepRecord; evidence: WorkEvidenceRecord[]; grants: HostResourceGrant[] };

export interface RequestDesignRevisionInput {
  runId: string;
  pageKey: string;
  round: number;
  proofKind?: WorkEvidenceKind;
  expectedProofSha256: string;
  decidedBy: string;
  note: string;
}

export type RequestDesignRevisionResult =
  | { status: "stale"; reason: string }
  | { status: "max_rounds_exceeded"; maxRounds: number }
  | {
    status: "revision_requested";
    supersededRound: number;
    nextRound: number;
    supersededCount: number;
    critique: WorkEvidenceRecord;
    outboxRow: VercelBoardOutboxRow;
  };

export interface ApproveDesignRoundInput {
  runId: string;
  pageKey: string;
  round: number;
  proofKind?: WorkEvidenceKind;
  expectedProofSha256: string;
  decidedBy: string;
  note?: string;
  gateStepRowId?: string;
  /** Run-level direction artifact published when the representative page calibration gate approves. */
  direction?: {
    ref: string;
    sha256: string;
    summary?: string;
    metadata?: Record<string, unknown>;
  };
}

export type ApproveDesignRoundResult =
  | { status: "stale"; reason: string }
  | {
    status: "approved";
    round: number;
    approval: WorkEvidenceRecord;
    direction: WorkEvidenceRecord | null;
    calibrationOpened: boolean;
    siblingOutboxRow: VercelBoardOutboxRow | null;
  };

export interface IntegrateApprovedPageDecision {
  status: "merged";
  mergeSha: string;
  branchRef: string;
  metadata?: Record<string, unknown>;
}

export interface IntegrateConflictDecision {
  status: "conflict";
  reason: string;
  conflictedFiles?: string[];
}

export interface IntegrateApprovedPagesInput {
  runId: string;
  pageKeys?: string[];
  leaseTtlMs?: number;
  integratePage: (context: {
    page: DesignSweepPageSpec;
    round: number;
    approval: WorkEvidenceRecord;
    commitEvidence: WorkEvidenceRecord | null;
    lease: HostResourceGrant;
    /** Renews the `repo:<root>:integrate` lease during long-running merges. */
    renewLease: (ttlMs?: number) => HostResourceGrant;
  }) => Promise<IntegrateApprovedPageDecision | IntegrateConflictDecision>;
}

export interface IntegrateApprovedPagesResult {
  merged: Array<{
    pageKey: string;
    workId: string;
    round: number;
    mergeSha: string;
    branchRef: string;
    branchEvidence: WorkEvidenceRecord;
    commitEvidence: WorkEvidenceRecord;
  }>;
  conflict: {
    pageKey: string;
    workId: string;
    round: number;
    reason: string;
    conflictedFiles: string[];
  } | null;
  leaseGeneration: number;
}

export interface DesignSweepCoordinatorOptions {
  database: ControlPlaneSqliteTransactionalDatabase;
  boardStore?: VercelBoardStore;
  runs?: WorkRunStore;
  stepRunner?: WorkStepRunner;
  leases?: HostResourceLeaseManager;
  now?: () => number;
  bootId?: string;
}

export function parseDesignSweepParams(run: Pick<WorkRunRecord, "id" | "params">): DesignSweepParams {
  const raw = run.params as Partial<DesignSweepParams>;
  if (!raw || typeof raw.channel !== "string" || typeof raw.planId !== "string" || !Array.isArray(raw.pages)) {
    throw new Error(`Work run ${run.id} is not initialized with design sweep parameters.`);
  }
  return {
    channel: raw.channel,
    planId: raw.planId,
    lead: raw.lead ?? null,
    role: raw.role ?? null,
    repoRoot: raw.repoRoot ?? ".",
    brief: raw.brief ?? "",
    ...(typeof raw.title === "string" ? { title: raw.title } : {}),
    ...(typeof raw.requestId === "string" ? { requestId: raw.requestId } : {}),
    ...(typeof raw.requestFingerprint === "string" ? { requestFingerprint: raw.requestFingerprint } : {}),
    maxRounds: typeof raw.maxRounds === "number" && raw.maxRounds >= 1
      ? raw.maxRounds
      : (DESIGN_SWEEP_WORK_LIFECYCLE.maxRounds ?? 5),
    representativePage: raw.representativePage ?? raw.pages[0]?.pageKey ?? "",
    pages: raw.pages,
    calibrationOpenedAt: typeof raw.calibrationOpenedAt === "number" ? raw.calibrationOpenedAt : null,
    calibrationRound: typeof raw.calibrationRound === "number" ? raw.calibrationRound : null,
    calibrationDirectionId: typeof raw.calibrationDirectionId === "string" ? raw.calibrationDirectionId : null,
    calibrationOutboxClientId: typeof raw.calibrationOutboxClientId === "string" ? raw.calibrationOutboxClientId : null,
    pageRounds: { ...(raw.pageRounds ?? {}) },
  };
}

function slugKey(value: string): string {
  const cleaned = value.trim().replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  const hash = createHash("sha256").update(value).digest("hex").slice(0, 8);
  return `${cleaned || "page"}-${hash}`;
}

function buildPageBoardTask(input: {
  run: WorkRunRecord;
  params: DesignSweepParams;
  page: DesignSweepPageSpec;
  round: number;
  sweepRole: "representative" | "sibling";
  supersedesRound?: number;
  critiqueNote?: string;
  direction?: WorkEvidenceRecord | null;
}): VercelBoardPlanTask {
  const key = `${slugKey(input.page.pageKey)}-r${input.round}`;
  const labels: Record<string, string> = {
    "scout.plan": input.params.planId,
    "scout.run": input.run.id,
    "scout.work": input.page.workId,
    "scout.page": input.page.pageKey,
    "scout.route": input.page.route,
    "scout.round": String(input.round),
    "scout.sweep.role": input.sweepRole,
    "scout.lifecycle": input.run.lifecycleId,
    "scout.lifecycle.hash": input.run.lifecycleHash,
    "scout.before.ref": input.page.beforeScreenshotRef,
    "scout.before.sha256": input.page.beforeScreenshotSha256,
  };
  if (input.params.role) labels["scout.role"] = input.params.role;
  if (input.supersedesRound !== undefined) labels["scout.supersedes_round"] = String(input.supersedesRound);
  if (input.direction) {
    labels["scout.direction.id"] = input.direction.id;
    labels["scout.direction.ref"] = input.direction.ref;
    labels["scout.direction.sha256"] = input.direction.sha256;
  }

  const lines = [
    `[${input.sweepRole} r${input.round}] Redesign ${input.page.pageKey} (${input.page.route})`,
    `Brief (${input.run.briefRev ?? "v1"}): ${input.params.brief}`,
    `Base SHA: ${input.run.baseSha ?? "HEAD"}`,
    `Before screenshot: ${input.page.beforeScreenshotRef} (sha256:${input.page.beforeScreenshotSha256.slice(0, 12)})`,
  ];
  if (input.direction) {
    lines.push(`Approved direction: ${input.direction.ref} (sha256:${input.direction.sha256.slice(0, 12)})`);
  }
  if (input.critiqueNote) {
    lines.push(`Revision critique (supersedes round ${input.supersedesRound ?? input.round - 1}): ${input.critiqueNote}`);
  }
  return {
    key,
    text: lines.join("\n"),
    labels,
    ...(input.params.role ? { for: input.params.role } : {}),
  };
}

/**
 * Atomic coordinator for multi-page design sweeps backed by `work_runs`,
 * `work_evidence`, `work_steps`, `host_resource_leases`, and `vercel_board_outbox`.
 *
 * Every Board handoff (initial representative page, revision rounds, and
 * post-calibration sibling fan-out) is enqueued as a fresh `epoch = 0` Board
 * task in the same SQLite transaction as the runtime state mutation, keeping
 * `vercel_board_outbox` crash-consistent and preserving `guard:first-claim`.
 */
export class DesignSweepCoordinator {
  readonly database: ControlPlaneSqliteTransactionalDatabase;
  readonly boardStore: VercelBoardStore;
  readonly runs: WorkRunStore;
  readonly stepRunner: WorkStepRunner;
  readonly leases: HostResourceLeaseManager;
  private readonly now: () => number;

  constructor(options: DesignSweepCoordinatorOptions) {
    this.database = options.database;
    this.now = options.now ?? Date.now;
    this.boardStore = options.boardStore ?? new VercelBoardStore(this.database, this.now);
    this.runs = options.runs ?? new WorkRunStore(this.database, this.now);
    this.stepRunner = options.stepRunner ?? new WorkStepRunner(this.database, this.now, this.runs);
    this.leases = options.leases ?? new HostResourceLeaseManager(this.database, { now: this.now, bootId: options.bootId });
  }

  /**
   * Starts a pinned design sweep run, records baseline `before` screenshots for
   * all pages, and atomically enqueues ONLY the representative page's round-1
   * Board task in `vercel_board_outbox` while holding sibling pages for
   * calibration approval.
   */
  startSweep(input: StartDesignSweepInput): StartDesignSweepResult {
    const lifecycleDoc = input.lifecycle ?? DESIGN_SWEEP_WORK_LIFECYCLE;
    const errors = validateWorkLifecycle(lifecycleDoc);
    if (errors.length > 0) {
      throw new Error(`Invalid design sweep lifecycle: ${errors.join("; ")}`);
    }
    const compiled = compileWorkLifecycle(lifecycleDoc);
    const connectionId = input.connectionId.trim();
    const channel = input.channel.trim();
    if (!connectionId) throw new Error("connectionId is required.");
    if (!channel) throw new Error("channel is required.");
    if (!input.pages.length) throw new Error("At least one page is required.");

    const seenPages = new Set<string>();
    const seenWorkIds = new Set<string>();
    for (const page of input.pages) {
      if (!page.pageKey.trim() || !page.workId.trim()) {
        throw new Error("Each page requires a non-empty pageKey and workId.");
      }
      if (seenPages.has(page.pageKey)) throw new Error(`Duplicate pageKey: ${page.pageKey}`);
      if (seenWorkIds.has(page.workId)) throw new Error(`Duplicate workId: ${page.workId}`);
      seenPages.add(page.pageKey);
      seenWorkIds.add(page.workId);
    }

    const representative = input.pages.find((page) => page.pageKey === input.representativePage);
    if (!representative) {
      throw new Error(`Representative page ${input.representativePage} is not in pages.`);
    }

    const runId = input.runId?.trim() || `sweep-${randomUUID()}`;
    const planId = input.planId?.trim() || `plan-${runId}`;
    const pageRounds = Object.fromEntries(input.pages.map((page) => [page.pageKey, 1]));
    const params: DesignSweepParams = {
      channel,
      planId,
      lead: input.lead?.trim() || null,
      role: input.role?.trim() || null,
      repoRoot: input.repoRoot.trim(),
      brief: input.brief.trim(),
      ...(input.title?.trim() ? { title: input.title.trim() } : {}),
      ...(input.requestId?.trim() ? { requestId: input.requestId.trim() } : {}),
      ...(input.requestFingerprint?.trim() ? { requestFingerprint: input.requestFingerprint.trim() } : {}),
      maxRounds: lifecycleDoc.maxRounds ?? DESIGN_SWEEP_WORK_LIFECYCLE.maxRounds ?? 5,
      representativePage: representative.pageKey,
      pages: input.pages.map((page) => ({ ...page })),
      calibrationOpenedAt: null,
      calibrationRound: null,
      calibrationDirectionId: null,
      calibrationOutboxClientId: null,
      pageRounds,
    };

    return this.runs.transaction(() => {
      const run = this.runs.createRun({
        id: runId,
        connectionId,
        lifecycleId: compiled.id,
        lifecycleVersion: compiled.version,
        lifecycleHash: compiled.hash,
        rootWorkId: input.rootWorkId,
        baseSha: input.baseSha,
        briefRev: input.briefRev,
        captureSettingsHash: input.captureSettingsHash,
        params: params as unknown as Record<string, unknown>,
        maxFailures: input.maxFailures,
      });

      const briefEvidence = this.runs.recordEvidence({
        runId: run.id,
        workId: null,
        round: 1,
        kind: "brief",
        ref: `brief:${input.briefRev}`,
        sha256: computeWorkStepInputDigest({ briefRev: input.briefRev, brief: params.brief, baseSha: input.baseSha }),
        metadata: { briefRev: input.briefRev, representativePage: representative.pageKey },
      });

      const beforeEvidence = params.pages.map((page) =>
        this.runs.recordEvidence({
          runId: run.id,
          workId: page.workId,
          round: 1,
          kind: "screenshot.before",
          ref: page.beforeScreenshotRef,
          sha256: page.beforeScreenshotSha256,
          metadata: { pageKey: page.pageKey, route: page.route, captureSettingsHash: input.captureSettingsHash },
        }));

      const repTask = buildPageBoardTask({
        run,
        params,
        page: representative,
        round: 1,
        sweepRole: "representative",
      });

      const clientId = vercelBoardClientId(connectionId, `design-sweep:${run.id}:representative:r1`);
      const representativeOutboxRow = this.boardStore.enqueue({
        connectionId,
        clientId,
        lane: `plan:${channel}`,
        kind: "plan",
        request: {
          channel,
          tasks: [repTask],
          follow: { planId, channel, lead: params.lead, cursor: 0 },
        },
      });

      return { run, params, briefEvidence, beforeEvidence, representativeOutboxRow };
    });
  }

  getSweep(runId: string): { run: WorkRunRecord; params: DesignSweepParams } | null {
    const run = this.runs.getRun(runId);
    if (!run) return null;
    return { run, params: parseDesignSweepParams(run) };
  }

  /** Reconciles any in-flight steps for a sweep run after a runtime restart. */
  reconcileOnBoot(
    runId: string,
    reconcile?: Parameters<WorkStepRunner["reconcileOnBoot"]>[1],
  ): ReconcileOnBootResult {
    return this.stepRunner.reconcileOnBoot(runId, reconcile);
  }

  /**
   * Computes which steps in `station` are memoized, runnable, running, waiting,
   * or need reconciliation for `(runId, pageKey, round)`.
   */
  planPageStation(input: {
    runId: string;
    pageKey: string;
    station: "authoring" | "verifying" | "review" | "integrating";
    inputDigests: Record<string, string>;
    round?: number;
    lifecycle?: CompiledWorkLifecycle;
  }): StationStepPlan {
    const sweep = this.requireSweep(input.runId);
    const page = this.requirePage(sweep.params, input.pageKey);
    const round = input.round ?? sweep.params.pageRounds[page.pageKey] ?? 1;
    const compiled = input.lifecycle ?? compileWorkLifecycle(DESIGN_SWEEP_WORK_LIFECYCLE);
    const station = compiled.stations.get(input.station);
    if (!station) {
      throw new Error(`Station ${input.station} does not exist in ${compiled.id}.`);
    }
    const existing = this.stepRunner.listSteps({ runId: sweep.run.id, workId: page.workId, round });
    return planStationSteps({
      steps: station.steps ?? [],
      existing,
      inputDigests: input.inputDigests,
    });
  }

  /**
   * Runs a single station step with memoization, intent-before-effect
   * recording, and short-lived fenced host resource leases. Leases are acquired
   * in canonical order only for the duration of `execute` and released in
   * `finally`, never held across review or operator decisions.
   */
  async executeLeasedStep<TResult = Record<string, unknown>>(
    input: ExecuteLeasedDesignStepInput<TResult>,
  ): Promise<ExecuteLeasedDesignStepResult> {
    const sweep = this.requireSweep(input.runId);
    if (sweep.run.state !== "active") {
      throw new Error(`Design sweep run ${sweep.run.id} is ${sweep.run.state}; refusing step execution.`);
    }
    const page = this.requirePage(sweep.params, input.pageKey);
    const activeRound = sweep.params.pageRounds[page.pageKey] ?? 1;
    if (input.round !== undefined && input.round !== activeRound) {
      throw new Error(`Page ${page.pageKey} is on round ${activeRound}, not round ${input.round}.`);
    }
    const round = activeRound;
    const compiled = compileWorkLifecycle(DESIGN_SWEEP_WORK_LIFECYCLE);
    const station = compiled.stations.get(input.station);
    const stepDef = station?.steps?.find((candidate) => candidate.id === input.stepId);
    if (!stepDef) {
      throw new Error(`Step ${input.stepId} is not defined on station ${input.station}.`);
    }

    const existing = this.stepRunner.findStepByDigest(sweep.run.id, page.workId, input.station, input.stepId, round, input.inputDigest);
    if (existing?.state === "completed") {
      return { status: "memoized", step: existing, evidence: [] };
    }
    if (existing?.state === "running") {
      return { status: "in_progress", step: existing, evidence: [] };
    }

    const resources = input.resources ?? [];
    const ownerStepKey = `${page.workId}:${input.stepId}:r${round}`;
    const grants = resources.length
      ? this.leases.acquireMany(resources, {
        ownerRunId: sweep.run.id,
        ownerStepId: ownerStepKey,
        ttlMs: input.leaseTtlMs,
        ownerPgid: input.ownerPgid,
        pidStartToken: input.pidStartToken,
      })
      : [];

    const maxLeaseGeneration = grants.reduce((max, grant) => Math.max(max, grant.generation), 0);
    let claimedStepId: string | null = null;
    let claimedAttempt: number | undefined;
    let executeSettled = false;

    try {
      const intent = this.stepRunner.recordIntent({
        runId: sweep.run.id,
        connectionId: sweep.run.connectionId,
        workId: page.workId,
        station: input.station,
        stepId: input.stepId,
        kind: stepDef.kind,
        round,
        inputDigest: input.inputDigest,
        replayPolicy: stepDef.replayPolicy,
        maxAttempts: stepDef.maxAttempts,
        leaseGeneration: maxLeaseGeneration,
      });
      if (intent.memoized) {
        return { status: "memoized", step: intent.step, evidence: [] };
      }

      const claim = this.stepRunner.claimRunning(intent.step.id, {
        leaseGeneration: maxLeaseGeneration,
      });
      if (!claim.claimed) {
        return claim.step.state === "completed"
          ? { status: "memoized", step: claim.step, evidence: [] }
          : { status: "in_progress", step: claim.step, evidence: [] };
      }

      const running = claim.step;
      claimedStepId = running.id;
      claimedAttempt = running.attempts;

      const outcome = await input.execute({
        step: running,
        page,
        round,
        grants,
      });
      executeSettled = true;

      // Verify all leases are still valid before committing side-effect evidence.
      for (const grant of grants) {
        this.leases.authorize(grant);
      }

      const completed = this.stepRunner.markCompleted(running.id, {
        headSha: outcome.headSha,
        branchRef: outcome.branchRef,
        flightId: outcome.flightId,
        result: (outcome.result ?? null) as Record<string, unknown> | null,
        evidence: outcome.evidence,
        expectedAttempt: claimedAttempt,
      });

      return {
        status: "completed",
        step: completed.step,
        evidence: completed.evidence,
        grants,
      };
    } catch (error) {
      if (claimedStepId !== null) {
        const message = error instanceof Error ? error.message : String(error);
        if (executeSettled && stepDef.replayPolicy === "reconcile_only") {
          // Effect may have landed before lease authorization failed: preserve as interrupted for adoption.
          this.stepRunner.markInterrupted(claimedStepId, message);
        } else {
          this.stepRunner.markFailed(claimedStepId, message, { expectedAttempt: claimedAttempt });
        }
      }
      throw error;
    } finally {
      if (grants.length) {
        this.leases.releaseMany(grants);
      }
    }
  }

  /**
   * Requests a revision for `(runId, pageKey, round)` fenced by
   * `expectedProofSha256`. Inside one SQLite transaction, supersedes round `N`,
   * advances the page to round `N + 1`, and enqueues a fresh `epoch = 0` Board
   * task into `vercel_board_outbox` so `guard:first-claim` passes without
   * mutating or reopening the settled round-`N` Board task.
   */
  requestRevision(input: RequestDesignRevisionInput): RequestDesignRevisionResult {
    return this.runs.transaction((): RequestDesignRevisionResult => {
      const sweep = this.requireSweep(input.runId);
      const page = this.requirePage(sweep.params, input.pageKey);
      if (!sweep.run.connectionId) {
        throw new Error(`Work run ${sweep.run.id} has no connectionId.`);
      }
      if (input.round >= sweep.params.maxRounds) {
        return { status: "max_rounds_exceeded", maxRounds: sweep.params.maxRounds };
      }
      const activeRound = sweep.params.pageRounds[page.pageKey] ?? 1;
      if (input.round !== activeRound) {
        return {
          status: "stale",
          reason: `Page ${page.pageKey} is on round ${activeRound}, not round ${input.round}.`,
        };
      }

      const decision = this.stepRunner.decideRoundApproval({
        runId: sweep.run.id,
        workId: page.workId,
        round: input.round,
        proofKind: input.proofKind ?? "screenshot.after",
        expectedProofSha256: input.expectedProofSha256,
        verdict: "request_revision",
        decidedBy: input.decidedBy,
        note: input.note,
      });

      if (decision.status === "stale") {
        return decision;
      }
      if (decision.status !== "revision_requested") {
        throw new Error(`Unexpected decision status: ${decision.status}`);
      }

      const nextRound = decision.nextRound;
      const nextParams: DesignSweepParams = {
        ...sweep.params,
        pageRounds: { ...sweep.params.pageRounds, [page.pageKey]: nextRound },
      };
      this.runs.updateRunParams(sweep.run.id, { pageRounds: nextParams.pageRounds });

      const activeDirection = sweep.params.calibrationDirectionId
        ? this.runs.listEvidence({ runId: sweep.run.id, workId: null, kind: "direction" })[0] ?? null
        : null;

      const revisionTask = buildPageBoardTask({
        run: sweep.run,
        params: nextParams,
        page,
        round: nextRound,
        sweepRole: page.pageKey === sweep.params.representativePage ? "representative" : "sibling",
        supersedesRound: input.round,
        critiqueNote: input.note,
        direction: page.pageKey === sweep.params.representativePage ? null : activeDirection,
      });

      const clientId = vercelBoardClientId(
        sweep.run.connectionId,
        `design-sweep:${sweep.run.id}:revision:${slugKey(page.pageKey)}:r${nextRound}`,
      );
      const outboxRow = this.boardStore.enqueue({
        connectionId: sweep.run.connectionId,
        clientId,
        lane: `plan:${sweep.params.channel}`,
        kind: "plan",
        request: {
          channel: sweep.params.channel,
          tasks: [revisionTask],
          follow: { planId: sweep.params.planId, channel: sweep.params.channel, lead: sweep.params.lead, cursor: 0 },
        },
      });

      return {
        status: "revision_requested",
        supersededRound: decision.supersededRound,
        nextRound,
        supersededCount: decision.supersededCount,
        critique: decision.critique,
        outboxRow,
      };
    });
  }

  /**
   * Compare-and-set approval for `(runId, pageKey, round)` fenced by
   * `expectedProofSha256`.
   *
   * Clicking an outdated round-1 card after round 2 started returns
   * `{ status: "stale" }`, writes zero `direction` evidence, and enqueues zero
   * sibling tasks. When the representative page approves for the first time,
   * publishes run-level `direction` evidence and atomically enqueues fresh
   * `epoch = 0` sibling Board tasks in the same SQLite transaction.
   */
  approveRound(input: ApproveDesignRoundInput): ApproveDesignRoundResult {
    return this.runs.transaction((): ApproveDesignRoundResult => {
      const sweep = this.requireSweep(input.runId);
      const page = this.requirePage(sweep.params, input.pageKey);
      if (!sweep.run.connectionId) {
        throw new Error(`Work run ${sweep.run.id} has no connectionId.`);
      }

      const activeRound = sweep.params.pageRounds[page.pageKey] ?? 1;
      if (input.round !== activeRound) {
        return {
          status: "stale",
          reason: `Page ${page.pageKey} is on round ${activeRound}, not round ${input.round}.`,
        };
      }

      const opensCalibrationGate =
        page.pageKey === sweep.params.representativePage && sweep.params.calibrationOpenedAt === null;

      const decision = this.stepRunner.decideRoundApproval({
        runId: sweep.run.id,
        workId: page.workId,
        round: input.round,
        proofKind: input.proofKind ?? "screenshot.after",
        expectedProofSha256: input.expectedProofSha256,
        verdict: "approve",
        decidedBy: input.decidedBy,
        note: input.note,
        gateStepRowId: input.gateStepRowId,
        publishDirection: opensCalibrationGate && input.direction
          ? {
            ref: input.direction.ref,
            sha256: input.direction.sha256,
            metadata: {
              ...(input.direction.metadata ?? {}),
              ...(input.direction.summary ? { summary: input.direction.summary } : {}),
            },
          }
          : undefined,
      });

      if (decision.status === "stale") {
        return decision;
      }
      if (decision.status !== "approved") {
        throw new Error(`Unexpected decision status: ${decision.status}`);
      }

      let siblingOutboxRow: VercelBoardOutboxRow | null = null;
      if (opensCalibrationGate) {
        const siblings = sweep.params.pages.filter((candidate) => candidate.pageKey !== sweep.params.representativePage);
        if (siblings.length > 0) {
          const siblingTasks = siblings.map((sibling) =>
            buildPageBoardTask({
              run: sweep.run,
              params: sweep.params,
              page: sibling,
              round: sweep.params.pageRounds[sibling.pageKey] ?? 1,
              sweepRole: "sibling",
              direction: decision.direction,
            }));

          const clientId = vercelBoardClientId(
            sweep.run.connectionId,
            `design-sweep:${sweep.run.id}:siblings:from-r${input.round}`,
          );
          siblingOutboxRow = this.boardStore.enqueue({
            connectionId: sweep.run.connectionId,
            clientId,
            lane: `plan:${sweep.params.channel}`,
            kind: "plan",
            request: {
              channel: sweep.params.channel,
              tasks: siblingTasks,
              follow: { planId: sweep.params.planId, channel: sweep.params.channel, lead: sweep.params.lead, cursor: 0 },
            },
          });
        }

        this.runs.updateRunParams(sweep.run.id, {
          calibrationOpenedAt: this.now(),
          calibrationRound: input.round,
          calibrationDirectionId: decision.direction?.id ?? null,
          calibrationOutboxClientId: siblingOutboxRow?.clientId ?? null,
        });
      }

      return {
        status: "approved",
        round: decision.round,
        approval: decision.approval,
        direction: decision.direction,
        calibrationOpened: opensCalibrationGate,
        siblingOutboxRow,
      };
    });
  }

  /**
   * Integrates approved pages serially under the fenced `repo:<root>:integrate`
   * host resource lock. Refuses unapproved pages and stops explicitly on merge
   * conflicts without silent auto-merges.
   */
  async integrateApproved(input: IntegrateApprovedPagesInput): Promise<IntegrateApprovedPagesResult> {
    const sweep = this.requireSweep(input.runId);
    if (sweep.run.state !== "active") {
      throw new Error(`Design sweep run ${sweep.run.id} is ${sweep.run.state}; refusing integration.`);
    }
    const targetKeys = input.pageKeys ?? sweep.params.pages.map((page) => page.pageKey);
    const targets = targetKeys.map((key) => this.requirePage(sweep.params, key));

    // Validate approvals upfront before acquiring the integration lock.
    const verifiedTargets = targets.map((page) => {
      const round = sweep.params.pageRounds[page.pageKey] ?? 1;
      const approval = this.runs.listEvidence({
        runId: sweep.run.id,
        workId: page.workId,
        round,
        kind: "approval",
      })[0];
      if (!approval) {
        throw new Error(`Cannot integrate ${page.pageKey}: no active approval for round ${round}.`);
      }
      const commitEvidence = this.runs.listEvidence({
        runId: sweep.run.id,
        workId: page.workId,
        round,
        kind: "commit",
      })[0] ?? null;
      return { page, round, approval, commitEvidence };
    });

    let lease = this.leases.acquire(
      { resource: `repo:${sweep.params.repoRoot}:integrate`, slot: "main" },
      {
        ownerRunId: sweep.run.id,
        ownerStepId: `${sweep.run.id}:integrate`,
        ttlMs: input.leaseTtlMs,
      },
    );
    const renewLease = (ttlMs?: number): HostResourceGrant => {
      lease = this.leases.renew(lease, ttlMs ?? input.leaseTtlMs);
      return lease;
    };

    const merged: IntegrateApprovedPagesResult["merged"] = [];
    let conflict: IntegrateApprovedPagesResult["conflict"] = null;

    try {
      for (const target of verifiedTargets) {
        this.leases.authorize(lease);
        const decision = await input.integratePage({
          page: target.page,
          round: target.round,
          approval: target.approval,
          commitEvidence: target.commitEvidence,
          lease,
          renewLease,
        });

        this.leases.authorize(lease);
        if (decision.status === "conflict") {
          conflict = {
            pageKey: target.page.pageKey,
            workId: target.page.workId,
            round: target.round,
            reason: decision.reason,
            conflictedFiles: decision.conflictedFiles ?? [],
          };
          break;
        }

        const recorded = this.database.transaction(() => {
          const branchEvidence = this.runs.recordEvidence({
            runId: sweep.run.id,
            workId: target.page.workId,
            round: target.round,
            kind: "branch",
            ref: decision.branchRef,
            sha256: computeWorkStepInputDigest({
              branchRef: decision.branchRef,
              mergeSha: decision.mergeSha,
              pageKey: target.page.pageKey,
            }),
            metadata: {
              ...(decision.metadata ?? {}),
              integrated: true,
              mergeSha: decision.mergeSha,
              leaseGeneration: lease.generation,
            },
          });
          const commitEvidence = this.runs.recordEvidence({
            runId: sweep.run.id,
            workId: target.page.workId,
            round: target.round,
            kind: "commit",
            ref: decision.mergeSha,
            sha256: computeWorkStepInputDigest({
              mergeSha: decision.mergeSha,
              sourceCommitRef: target.commitEvidence?.ref ?? null,
              approvalId: target.approval.id,
            }),
            supersedePriorForKind: false,
            metadata: {
              ...(decision.metadata ?? {}),
              integrated: true,
              branchRef: decision.branchRef,
              sourceCommitRef: target.commitEvidence?.ref ?? null,
              approvalId: target.approval.id,
              leaseGeneration: lease.generation,
            },
          });
          return { branchEvidence, commitEvidence };
        })();

        merged.push({
          pageKey: target.page.pageKey,
          workId: target.page.workId,
          round: target.round,
          mergeSha: decision.mergeSha,
          branchRef: decision.branchRef,
          branchEvidence: recorded.branchEvidence,
          commitEvidence: recorded.commitEvidence,
        });
      }

      return { merged, conflict, leaseGeneration: lease.generation };
    } finally {
      this.leases.release(lease);
    }
  }

  private requireSweep(runId: string): { run: WorkRunRecord; params: DesignSweepParams } {
    const sweep = this.getSweep(runId);
    if (!sweep) throw new Error(`Design sweep run not found: ${runId}`);
    return sweep;
  }

  private requirePage(params: DesignSweepParams, pageKey: string): DesignSweepPageSpec {
    const page = params.pages.find((candidate) => candidate.pageKey === pageKey);
    if (!page) throw new Error(`Page ${pageKey} is not part of design sweep ${params.planId}.`);
    return page;
  }
}
