import { createHash, randomUUID } from "node:crypto";
import type { WorkLifecycleSummary } from "@openscout/protocol";

import type { BrokerWorkLifecycleService } from "./broker-work-lifecycles.js";
import type { HostResourceObservation } from "./host-resource-leases.js";
import type {
  ApproveDesignRoundInput,
  DesignSweepCoordinator,
  DesignSweepPageSpec,
  DesignSweepParams,
  RequestDesignRevisionInput,
} from "./vercel-board/design-sweep.js";
import type { WorkEvidenceKind, WorkEvidenceRecord, WorkRunRecord, WorkRunState } from "./work-evidence.js";
import type { WorkStepRecord } from "./work-step-runner.js";

export interface BrokerWorkSweepListItem {
  run: WorkRunRecord;
  params: DesignSweepParams;
  calibrationOpen: boolean;
  activeLeasesCount: number;
  evidenceCount: number;
}

export interface BrokerWorkSweepDetail {
  run: WorkRunRecord;
  params: DesignSweepParams;
  calibrationOpen: boolean;
  evidence: WorkEvidenceRecord[];
  steps: WorkStepRecord[];
  leases: HostResourceObservation[];
  lifecycle: WorkLifecycleSummary | null;
}

export interface StartBrokerSweepRequest {
  runId?: string;
  connectionId?: string;
  channel?: string;
  planId?: string;
  rootWorkId?: string;
  repoRoot?: string;
  baseSha?: string;
  brief: string;
  title?: string | null;
  requestId?: string | null;
  requestFingerprint?: string | null;
  briefRev?: string;
  captureSettingsHash?: string;
  representativePage: string;
  pages: Array<{
    pageKey: string;
    workId?: string;
    route?: string;
    title?: string;
    beforeScreenshotRef?: string;
    beforeScreenshotSha256?: string;
  }>;
  lead?: string | null;
  role?: string | null;
  maxFailures?: number;
}

export interface RecordBrokerSweepEvidenceRequest {
  pageKey?: string;
  workId?: string | null;
  round?: number;
  kind: WorkEvidenceKind;
  ref: string;
  sha256: string;
  metadata?: Record<string, unknown> | null;
  supersedePriorForKind?: boolean;
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function slugWorkId(runId: string, pageKey: string): string {
  const cleaned = pageKey.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "page";
  return `work-${runId}-${cleaned}-${sha256Hex(pageKey).slice(0, 6)}`;
}

/**
 * Runtime HTTP service backing `/v1/work/sweeps*`.
 * Keeps `broker-http-router.ts` thin while exposing the real
 * `DesignSweepCoordinator` over the runtime's control-plane SQLite store.
 */
export class BrokerWorkSweepService {
  constructor(
    private readonly sweeps: DesignSweepCoordinator,
    private readonly workLifecycles?: Pick<BrokerWorkLifecycleService, "lifecycles">,
    private readonly onOutboxEnqueued?: (connectionId: string) => void,
  ) {}

  list(filter: { connectionId?: string; state?: WorkRunState } = {}): BrokerWorkSweepListItem[] {
    const runs = this.sweeps.runs.listRuns(filter);
    const items: BrokerWorkSweepListItem[] = [];
    for (const run of runs) {
      let sweep: { run: WorkRunRecord; params: DesignSweepParams } | null = null;
      try {
        sweep = this.sweeps.getSweep(run.id);
      } catch {
        continue;
      }
      if (!sweep) continue;
      const leases = this.sweeps.leases.listActive({ ownerRunId: run.id });
      const evidence = this.sweeps.runs.listEvidence({ runId: run.id });
      items.push({
        run: sweep.run,
        params: sweep.params,
        calibrationOpen: sweep.params.calibrationOpenedAt !== null,
        activeLeasesCount: leases.length,
        evidenceCount: evidence.length,
      });
    }
    return items;
  }

  detail(runId: string): BrokerWorkSweepDetail | null {
    let sweep: { run: WorkRunRecord; params: DesignSweepParams } | null = null;
    try {
      sweep = this.sweeps.getSweep(runId);
    } catch {
      return null;
    }
    if (!sweep) return null;
    const evidence = this.sweeps.runs.listEvidence({ runId: sweep.run.id, includeSuperseded: true });
    const steps = this.sweeps.stepRunner.listSteps({ runId: sweep.run.id });
    const leases = this.sweeps.leases.listActive({ ownerRunId: sweep.run.id });
    const lifecycle = this.workLifecycles?.lifecycles().find(
      (entry) => entry.lifecycle.id === sweep.run.lifecycleId,
    ) ?? null;

    return {
      run: sweep.run,
      params: sweep.params,
      calibrationOpen: sweep.params.calibrationOpenedAt !== null,
      evidence,
      steps,
      leases,
      lifecycle,
    };
  }

  start(input: StartBrokerSweepRequest) {
    const runId = input.runId?.trim() || `sweep-${randomUUID().slice(0, 8)}`;
    const brief = input.brief?.trim();
    if (!brief) {
      throw Object.assign(new Error("brief is required."), { status: 400 });
    }
    if (!input.representativePage?.trim()) {
      throw Object.assign(new Error("representativePage is required."), { status: 400 });
    }
    if (!Array.isArray(input.pages) || input.pages.length === 0) {
      throw Object.assign(new Error("pages must contain at least one page."), { status: 400 });
    }

    const pages: DesignSweepPageSpec[] = input.pages.map((page) => {
      const pageKey = page.pageKey?.trim();
      if (!pageKey) {
        throw Object.assign(new Error("Each page requires a non-empty pageKey."), { status: 400 });
      }
      const route = page.route?.trim() || pageKey;
      const beforeRef = page.beforeScreenshotRef?.trim() || `pending:before:${pageKey}`;
      const beforeSha = page.beforeScreenshotSha256?.trim().toLowerCase() || sha256Hex(`${runId}:before:${pageKey}`);
      return {
        pageKey,
        workId: page.workId?.trim() || slugWorkId(runId, pageKey),
        route,
        ...(page.title?.trim() ? { title: page.title.trim() } : {}),
        beforeScreenshotRef: beforeRef,
        beforeScreenshotSha256: beforeSha,
      };
    });

    const captureSettingsHash = input.captureSettingsHash?.trim().toLowerCase()
      || sha256Hex(JSON.stringify({ width: 1440, height: 900, scale: 1 }));

    const connectionId = input.connectionId?.trim() || "local";
    const result = this.sweeps.startSweep({
      runId,
      connectionId,
      channel: input.channel?.trim() || "design",
      planId: input.planId?.trim() || undefined,
      rootWorkId: input.rootWorkId?.trim() || `work-${runId}`,
      repoRoot: input.repoRoot?.trim() || ".",
      baseSha: input.baseSha?.trim() || "HEAD",
      brief,
      ...(input.title?.trim() ? { title: input.title.trim() } : {}),
      ...(input.requestId?.trim() ? { requestId: input.requestId.trim() } : {}),
      ...(input.requestFingerprint?.trim() ? { requestFingerprint: input.requestFingerprint.trim() } : {}),
      briefRev: input.briefRev?.trim() || "v1",
      captureSettingsHash,
      representativePage: input.representativePage.trim(),
      pages,
      lead: input.lead ?? null,
      role: input.role ?? null,
      maxFailures: input.maxFailures,
    });
    this.onOutboxEnqueued?.(connectionId);
    return result;
  }

  recordEvidence(runId: string, input: RecordBrokerSweepEvidenceRequest): WorkEvidenceRecord {
    const sweep = this.sweeps.getSweep(runId);
    if (!sweep) {
      throw Object.assign(new Error(`Sweep run ${runId} not found.`), { status: 404 });
    }
    let workId: string | null = input.workId === undefined ? null : input.workId;
    let round = input.round;
    if (input.pageKey?.trim()) {
      const page = sweep.params.pages.find((candidate) => candidate.pageKey === input.pageKey!.trim());
      if (!page) {
        throw Object.assign(new Error(`Page ${input.pageKey} is not part of sweep ${runId}.`), { status: 404 });
      }
      workId = page.workId;
      round = round ?? sweep.params.pageRounds[page.pageKey] ?? 1;
    }
    if (!SHA256_HEX.test(input.sha256?.trim().toLowerCase() ?? "")) {
      throw Object.assign(new Error("sha256 must be a 64-character hex digest."), { status: 400 });
    }
    return this.sweeps.runs.recordEvidence({
      runId: sweep.run.id,
      workId,
      round: round ?? 1,
      kind: input.kind,
      ref: input.ref,
      sha256: input.sha256.trim().toLowerCase(),
      metadata: input.metadata ?? null,
      supersedePriorForKind: input.supersedePriorForKind,
    });
  }

  approve(runId: string, input: Omit<ApproveDesignRoundInput, "runId"> & { directionSummary?: string }) {
    const sweep = this.sweeps.getSweep(runId);
    if (!sweep) {
      throw Object.assign(new Error(`Sweep run ${runId} not found.`), { status: 404 });
    }
    const direction = input.direction ?? (input.directionSummary?.trim()
      ? {
        ref: `direction:${runId}:r${input.round}`,
        sha256: sha256Hex(`${runId}:r${input.round}:${input.directionSummary.trim()}`),
        summary: input.directionSummary.trim(),
      }
      : undefined);
    const result = this.sweeps.approveRound({
      runId,
      pageKey: input.pageKey,
      round: input.round,
      proofKind: input.proofKind,
      expectedProofSha256: input.expectedProofSha256,
      decidedBy: input.decidedBy || "operator",
      note: input.note,
      gateStepRowId: input.gateStepRowId,
      direction,
    });
    if (result.status === "approved" && sweep.run.connectionId) {
      this.onOutboxEnqueued?.(sweep.run.connectionId);
    }
    return result;
  }

  requestRevision(runId: string, input: Omit<RequestDesignRevisionInput, "runId">) {
    const sweep = this.sweeps.getSweep(runId);
    if (!sweep) {
      throw Object.assign(new Error(`Sweep run ${runId} not found.`), { status: 404 });
    }
    const result = this.sweeps.requestRevision({
      runId,
      pageKey: input.pageKey,
      round: input.round,
      proofKind: input.proofKind,
      expectedProofSha256: input.expectedProofSha256,
      decidedBy: input.decidedBy || "operator",
      note: input.note,
    });
    if (result.status === "revision_requested" && sweep.run.connectionId) {
      this.onOutboxEnqueued?.(sweep.run.connectionId);
    }
    return result;
  }
}
