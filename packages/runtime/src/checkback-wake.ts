import { createHash } from "node:crypto";
import {
  readScoutRoutineOfferLedger, runContractProbeKey, workRevisionOf, WORK_REVISION_METADATA_KEY,
  type CollaborationRecord, type DurableCheckbackMetadata, type RunContract, type RunProbeObservation,
  type RunProbeStatus, type RunStopDecision, type ScoutRoutineOfferLedger, type ScoutTrackerProbe, type WorkItemRecord,
} from "@openscout/protocol";
import { evaluateWakeGate, type WakeTrigger } from "./wake-gate.js";
import { runStateOf, workRunStop, type RunState } from "./work-run.js";

const DAILY_POST_WINDOW_MS = 86_400_000;

type ContractedWork = WorkItemRecord & { runContract: RunContract };
export type CheckbackWorkReader = (id: string) => CollaborationRecord | undefined;

export function linkedRun(recordId: string | undefined, read?: CheckbackWorkReader): ContractedWork | undefined {
  const work = recordId && read?.(recordId);
  return work && work.kind === "work_item" && work.runContract ? work as ContractedWork : undefined;
}

export function appendDailyOfferLedger(
  ledger: ScoutRoutineOfferLedger | undefined,
  postedAts: readonly number[],
  now: number,
): ScoutRoutineOfferLedger {
  const posts = [...(ledger?.posts ?? []), ...postedAts].filter(at => now - at < DAILY_POST_WINDOW_MS);
  return {
    posts,
    ...(ledger?.heldUntil !== undefined && ledger.heldUntil > now ? { heldUntil: ledger.heldUntil } : {}),
  };
}

export function recordContractOperatorPosts(
  work: ContractedWork,
  postedAts: readonly number[],
  now: number,
): WorkItemRecord {
  const state = runStateOf(work);
  const operatorPostTimestamps = [...(state.operatorPostTimestamps ?? []), ...postedAts]
    .filter(at => now - at < DAILY_POST_WINDOW_MS);
  return {
    ...work,
    updatedAt: Math.max(now, work.updatedAt),
    metadata: {
      ...work.metadata,
      [WORK_REVISION_METADATA_KEY]: workRevisionOf(work) + 1,
      runState: { ...state, operatorPostTimestamps },
    },
  };
}

function digest(probes: RunProbeStatus[]): string {
  // A probe nobody has run yet stands for its state, so it never hides a change in the others.
  if (probes.length === 1 && probes[0].digest) return probes[0].digest;
  return createHash("sha256").update(JSON.stringify(probes.map(p => p.digest ?? p.state))).digest("hex");
}

function observationId(observation: RunProbeObservation | undefined): string {
  return observation ? JSON.stringify([observation.state, observation.digest ?? null]) : "unobserved";
}

export function initialWakeMetadata(work: ContractedWork, now: number, probe?: ScoutTrackerProbe) {
  return {
    offerLedger: { posts: [] }, silenceCount: 0,
    ...(probe
      ? { observed: { id: observationId(runStateOf(work).probeResults?.[runContractProbeKey(probe)]), at: now } }
      : { lastSeenProbeDigest: digest(workRunStop(work, now).probes) }),
  };
}

/** What the requester must hear when the run needs them. Acceptance and cancellation are their own doing. */
function requesterNotice(work: ContractedWork, verdict: RunStopDecision): string | undefined {
  if (verdict.act === "review") return `"${work.title}" is ready for your acceptance: every check passed.`;
  if (verdict.act !== "stop" || verdict.reason === "cancelled") return undefined;
  return `"${work.title}" stopped (${verdict.reason.replaceAll("_", " ")}). The next move is yours.`;
}

export interface TrackerCheckback {
  probe: ScoutTrackerProbe;
  observation: RunProbeObservation;
  /** The tracker has its final outcome; it will not check again. */
  settled: boolean;
  dispatch: boolean;
  createdAt: number;
}

/** Read live state under the action writer. Only an actual model dispatch spends a turn. */
export function planCheckbackWake(
  work: ContractedWork, metadata: DurableCheckbackMetadata, now: number,
  { tracker, trigger = "timer" }: { tracker?: TrackerCheckback; trigger?: WakeTrigger } = {},
) {
  const state = runStateOf(work);
  const key = tracker && runContractProbeKey(tracker.probe);
  const before = workRunStop(work, now);
  const prior = key && state.probeResults?.[key];
  // A spent budget stops turns, not evidence: a late green must still be able to settle the work.
  const observed = tracker && key && before.act !== "done" && work.state !== "cancelled"
    && (!prior || prior.state !== tracker.observation.state || prior.digest !== tracker.observation.digest)
    && work.runContract.doneWhen.some(probe => runContractProbeKey(probe) === key)
    ? { ...state, probeResults: { ...state.probeResults, [key]: tracker.observation } }
    : state;
  const verdict = observed === state ? before : workRunStop(work, now, observed);
  const recentWorkPosts = (state.operatorPostTimestamps ?? []).filter(at => now - at < DAILY_POST_WINDOW_MS);
  // The work record holds the run's posts, so a checkback that predates the contract can rebuild its ledger.
  const storedLedger = readScoutRoutineOfferLedger(metadata.offerLedger);
  const ledger = storedLedger ?? { posts: recentWorkPosts };
  const recentLedgerPosts = ledger.posts.filter(at => now - at < DAILY_POST_WINDOW_MS).length;
  const dailyOperatorPostsUsed = Math.max(recentWorkPosts.length, recentLedgerPosts);
  const operatorPostsPerDayCap = work.runContract.budgets.operatorPostsPerDay;

  let current = digest(verdict.probes);
  let last = typeof metadata.lastSeenProbeDigest === "string" ? metadata.lastSeenProbeDigest : undefined;
  const seen = metadata.observed as { id: string; at: number } | undefined;
  const seenAt = seen?.at ?? tracker?.createdAt ?? now;
  if (tracker && key) {
    // A tracker compares its own probe only. The same failure is news again when
    // this tracker looked after the last turn that failure started.
    current = observationId(tracker.observation);
    last = seen?.id ?? observationId(undefined);
    const turn = state.turnByProbe?.[key];
    if (turn?.id === current) last = turn.at < seenAt ? `before:${current}` : current;
  }
  const decision = evaluateWakeGate({
    trigger, workItemStopVerdict: verdict,
    currentProbeDigest: current, lastSeenProbeDigest: last,
    priorOfferState: (ledger.heldUntil ?? 0) > now ? "stale" : "known",
    dailyOperatorPostsUsed,
    operatorPostsPerDayCap,
    silenceCount: typeof metadata.silenceCount === "number" ? metadata.silenceCount : 0,
  });
  const dispatch = Boolean(tracker?.dispatch && decision.action === "wake");
  const text = tracker?.settled ? requesterNotice(work, verdict) : undefined;
  // Trackers that ran side by side reach the same ending; the requester hears it once.
  const notice = text && !(state.notified?.text === text && state.notified.at >= seenAt) ? text : undefined;
  const nextMetadata = {
    silenceCount: decision.nextSilenceCount,
    wakeGate: { ...decision.auditEvent, at: now },
    // An attention budget owns its ledger and has its own recovery for a missing one.
    ...(!storedLedger && metadata.attentionBudget === undefined ? { offerLedger: ledger } : {}),
    // Without a baseline the first look sets one; it is never a reason to run.
    ...(tracker ? { observed: { id: current, at: now } }
      : !last || decision.action === "wake" ? { lastSeenProbeDigest: current } : {}),
  };
  const nextState: RunState = { ...observed, ...(notice ? { notified: { text: notice, at: now } } : {}) };
  if (dispatch && tracker && key) {
    nextState.turns = (state.turns ?? 0) + 1;
    nextState.turnByProbe = { ...state.turnByProbe, [key]: { id: current, at: now } };
    if (tracker.observation.state === "failed") {
      const failure = tracker.observation.digest ?? key;
      nextState.retriesByDigest = { ...state.retriesByDigest, [failure]: (state.retriesByDigest?.[failure] ?? 0) + 1 };
    }
  }
  const nextWork: WorkItemRecord | undefined = observed === state && !dispatch && !notice ? undefined : {
    ...work, updatedAt: Math.max(now, work.updatedAt),
    ...(dispatch ? { nextMoveOwnerId: work.runContract.writer.ownerId }
      : (verdict.act === "review" || text) && work.metadata?.planIntegrationReady !== false
        ? { nextMoveOwnerId: work.runContract.acceptance.by } : {}),
    metadata: { ...work.metadata, [WORK_REVISION_METADATA_KEY]: workRevisionOf(work) + 1, runState: nextState },
  };
  return { decision, dispatch, notice, nextMetadata, nextWork, dailyOperatorPostsUsed, operatorPostsPerDayCap };
}

/** After a restart, a reserved turn may still start if nothing else ended the run. Its budget is already spent. */
export function resumeReservedDelivery<T extends { dispatch: boolean; notice?: string }>(
  work: ContractedWork, reserved: T, now: number,
): T {
  const state = runStateOf(work);
  const verdict = workRunStop(work, now, reserved.dispatch ? { ...state, turns: 0, retriesByDigest: {} } : state);
  return { ...reserved, dispatch: reserved.dispatch && verdict.act === "continue", notice: requesterNotice(work, verdict) };
}
