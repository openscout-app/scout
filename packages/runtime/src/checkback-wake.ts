import { createHash } from "node:crypto";
import {
  readScoutRoutineOfferLedger, runContractProbeKey, workRevisionOf, WORK_REVISION_METADATA_KEY,
  type CollaborationRecord, type DurableCheckbackMetadata, type RunContract, type RunProbeObservation,
  type RunProbeStatus, type ScoutTrackerProbe, type WorkItemRecord,
} from "@openscout/protocol";
import { evaluateWakeGate } from "./wake-gate.js";
import { runStateOf, workRunStop } from "./work-run.js";

type ContractedWork = WorkItemRecord & { runContract: RunContract };
export type CheckbackWorkReader = (id: string) => CollaborationRecord | undefined;

export function linkedRun(recordId: string | undefined, read?: CheckbackWorkReader): ContractedWork | undefined {
  const work = recordId && read?.(recordId);
  return work && work.kind === "work_item" && work.runContract ? work as ContractedWork : undefined;
}

function digest(probes: RunProbeStatus[]): string | undefined {
  // Missing evidence is not a transition. Compare the same ordered set on every timer.
  if (probes.some(probe => !probe.digest)) return undefined;
  if (probes.length === 1) return probes[0].digest;
  return createHash("sha256").update(JSON.stringify(probes.map(p => p.digest))).digest("hex");
}

export function initialWakeMetadata(work: ContractedWork, now: number) {
  const baseline = digest(workRunStop(work, now).probes);
  return { offerLedger: { posts: [] }, silenceCount: 0, ...(baseline ? { lastSeenProbeDigest: baseline } : {}) };
}

/** Read live state under the action writer. Only an actual model dispatch spends a turn. */
export function planCheckbackWake(
  work: ContractedWork, metadata: DurableCheckbackMetadata, now: number,
  tracker?: { probe: ScoutTrackerProbe; observation: RunProbeObservation; dispatch: boolean },
) {
  const state = runStateOf(work);
  const key = tracker && runContractProbeKey(tracker.probe);
  const before = workRunStop(work, now);
  const prior = key && state.probeResults?.[key];
  const observed = tracker && key && before.act !== "done" && before.act !== "stop"
    && (!prior || prior.state !== tracker.observation.state || prior.digest !== tracker.observation.digest)
    && work.runContract.doneWhen.some(probe => runContractProbeKey(probe) === key)
    ? { ...state, probeResults: { ...state.probeResults, [key]: tracker.observation } }
    : state;
  const verdict = observed === state ? before : workRunStop(work, now, observed);
  const ledger = readScoutRoutineOfferLedger(metadata.offerLedger);
  const current = digest(verdict.probes);
  const last = (tracker && state.lastSeenProbeDigest)
    ?? (typeof metadata.lastSeenProbeDigest === "string" ? metadata.lastSeenProbeDigest : undefined);
  const decision = evaluateWakeGate({
    trigger: "timer", workItemStopVerdict: verdict,
    currentProbeDigest: current, lastSeenProbeDigest: last,
    priorOfferState: !ledger ? "unknown" : (ledger.heldUntil ?? 0) > now ? "stale" : "known",
    dailyOperatorPostsUsed: ledger?.posts.filter(at => now - at < 86_400_000).length ?? 0,
    operatorPostsPerDayCap: work.runContract.budgets.operatorPostsPerDay,
    silenceCount: typeof metadata.silenceCount === "number" ? metadata.silenceCount : 0,
  });
  const dispatch = tracker?.dispatch && decision.action === "wake";
  // A first observation establishes a baseline, never a reason to start a turn.
  const advance = !last || (decision.action === "wake" && (!tracker || dispatch));
  const nextMetadata = {
    silenceCount: decision.nextSilenceCount,
    wakeGate: { ...decision.auditEvent, at: now },
    ...(advance && current ? { lastSeenProbeDigest: current } : {}),
  };
  const nextWork: WorkItemRecord | undefined = observed === state && !dispatch ? undefined : {
    ...work, updatedAt: Math.max(now, work.updatedAt),
    metadata: {
      ...work.metadata, [WORK_REVISION_METADATA_KEY]: workRevisionOf(work) + 1,
      runState: dispatch ? { ...observed, turns: (state.turns ?? 0) + 1, lastSeenProbeDigest: current } : observed,
    },
  };
  return { decision, nextMetadata, nextWork };
}
