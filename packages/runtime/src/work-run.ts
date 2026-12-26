import { isDeepStrictEqual } from "node:util";
import {
  evaluateRunStop, HANDOFF_SCHEMA, validateHandoff, validateRunContract,
  type CollaborationRecord, type RunDoneRefusal, type RunObservedState,
  type RunStopDecision, type ScoutHandoff, type WorkItemRecord, type WorkTaskCheckpoint,
} from "@openscout/protocol";

/** Only the checkpoint, acceptance and tracker writers populate this ledger. */
export type RunState = Partial<Pick<RunObservedState,
  "acceptedById" | "probeResults" | "turns" | "zeroDeltaTurns" | "retriesByDigest" | "writerLost" | "quotaNoRung"
>> & { acceptedHead?: string; handoff?: ScoutHandoff; handoffSeq?: number; operatorPostTimestamps?: number[];
  /** The observation that last started a turn, per probe. */
  turnByProbe?: Record<string, { id: string; at: number }>;
  /** The last ending the requester was told about. */
  notified?: { text: string; at: number };
};

export function runStateOf(record: WorkItemRecord): RunState {
  return (record.metadata?.runState ?? {}) as RunState;
}

export function workRunStop(record: WorkItemRecord, now: number, state = runStateOf(record)): RunStopDecision {
  return evaluateRunStop(record.runContract!, {
    now, acceptanceState: record.acceptanceState, acceptedById: state.acceptedById,
    checkpoint: state.handoff?.checkpoint, probeResults: state.probeResults ?? {},
    turns: state.turns ?? 0, zeroDeltaTurns: state.zeroDeltaTurns ?? 0,
    retriesByDigest: state.retriesByDigest ?? {}, cancelled: record.state === "cancelled",
    writerLost: state.writerLost, quotaNoRung: state.quotaNoRung,
  });
}

export class RunDoneRefused extends Error {
  readonly status = 409;
  readonly code = "run_done_refused";
  constructor(readonly workId: string, readonly refusals: RunDoneRefusal[]) {
    super("run_done_refused");
  }
  toJSON() {
    return { error: this.code, code: this.code, workId: this.workId, refusals: this.refusals };
  }
}

/** Stamp the actor at acceptance, never at a subsequent close. A reviewer cannot accept. */
export function enforceRunTransition(
  before: WorkItemRecord | undefined, next: WorkItemRecord, now: number, actorId?: string,
): WorkItemRecord {
  const contract = next.runContract;
  if (!contract) return next;
  const accepting = next.acceptanceState === "accepted" && before?.acceptanceState !== "accepted";
  if ((accepting || next.state === "done") && before?.metadata?.planIntegrationReady === false) {
    throw Object.assign(new Error("Plan integration is not ready for acceptance"), { status: 409, code: "plan_not_ready" });
  }
  if (accepting) {
    const state = runStateOf(next);
    next = { ...next, metadata: { ...next.metadata, runState: {
      ...state, acceptedById: actorId, acceptedHead: state.handoff?.checkpoint.subject.head,
    } } };
  } else if (before?.acceptanceState === "accepted" && next.acceptanceState === "accepted") {
    const state = runStateOf(next);
    const prior = runStateOf(before);
    // Legacy approvals predate acceptedHead. Compare against the previous
    // checkpoint even then. Replaying the same green result is harmless.
    const acceptedHead = prior.acceptedHead ?? prior.handoff?.checkpoint.subject.head;
    if (acceptedHead !== state.handoff?.checkpoint.subject.head ||
      workRunStop(next, now).probes.some(p => p.state !== "succeeded")) {
      const { acceptedHead: _head, acceptedById: _actor, ...pending } = state;
      next = { ...next, acceptanceState: "pending", metadata: { ...next.metadata, runState: pending } };
    }
  }
  if (next.state === "done" || accepting) {
    const verdict = workRunStop(next, now);
    // evaluateRunStop returns listRunDoneRefusals in contract order.
    if (verdict.act !== "done") {
      throw new RunDoneRefused(next.id, verdict.doneRefusals);
    }
  }
  return next;
}

/** Raw upserts have no acceptance event. Never let a replacement invent evidence or strip the contract. */
export function reconcileRunWrite(existing: CollaborationRecord | undefined, incoming: CollaborationRecord, planRoot = false): CollaborationRecord {
  const prior = existing?.kind === "work_item" && existing.runContract ? existing : undefined;
  if (incoming.kind !== "work_item") {
    if (prior) throw new Error("Cannot replace an active run contract");
    return incoming;
  }
  const contract = incoming.runContract ?? prior?.runContract;
  if (!contract) return incoming;
  const checked = validateRunContract(contract, { requestedById: incoming.requestedById });
  if (!checked.ok || !incoming.requestedById || (prior && !isDeepStrictEqual(prior.runContract, checked.contract))) {
    throw new Error("Cannot replace an active run contract");
  }
  const metadata = { ...incoming.metadata };
  if (!planRoot) {
    if (prior?.metadata?.planIntegrationReady !== undefined) metadata.planIntegrationReady = prior.metadata.planIntegrationReady;
    else delete metadata.planIntegrationReady;
  }
  if (prior?.metadata?.runState !== undefined) metadata.runState = prior.metadata.runState;
  else delete metadata.runState;
  return enforceRunTransition(prior, { ...incoming, runContract: checked.contract, metadata }, Date.now());
}

/** Use the writer's fenced verification, never a check result from a metadata patch. */
export function checkpointRunState(record: WorkItemRecord, checkpoint: WorkTaskCheckpoint): RunState {
  const state = runStateOf(record);
  const verification = checkpoint.verification;
  if (!verification || checkpoint.actorId !== record.runContract!.writer.ownerId
    || (checkpoint.headCommit && checkpoint.headCommit !== verification.subject.head)) {
    // A new boundary without bound evidence invalidates the previous green check.
    return { ...state, handoff: undefined };
  }
  const result = validateHandoff({
    schema: HANDOFF_SCHEMA, workId: record.id, seq: (state.handoffSeq ?? 0) + 1,
    boundary: "turn_end", checkpoint: verification, nextStep: "", openQuestions: [], doNotRepeat: [],
    refs: { flightIds: [], postIds: [] }, writtenById: checkpoint.actorId, createdAt: checkpoint.createdAt,
  });
  if (!result.ok) throw new Error(result.errors.join("; "));
  return { ...state, handoff: result.handoff, handoffSeq: result.handoff.seq };
}
