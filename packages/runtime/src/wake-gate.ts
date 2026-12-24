/**
 * The wake gate for long-running work items.
 *
 * Invariant: a timer never starts a model turn on its own. A timer only asks
 * the gate to look; a turn starts when something moved (an operator event, a
 * changed probe digest) or when someone asked for it by hand.
 *
 * Rules, all decided by code in this module:
 * - The completion gate (`evaluateRunStop`) runs first. `done` or a hard stop
 *   ends the run: the gate returns `stop` and never wakes it again.
 * - `review` means the probes are green and the next move is the requester's:
 *   the gate stays silent whatever woke it.
 * - A timer whose probe digest did not change stays silent. So does a timer
 *   when the digest is unknown, or when the prior offer state is unknown or
 *   stale: the gate fails quiet.
 * - Every silence increments `nextSilenceCount`, so each one is auditable.
 * - An unsolicited operator post is allowed only on a wake, with a known prior
 *   offer state and room left under the daily cap.
 *
 * Pure: no clock, no I/O. The caller records `auditEvent` with its own time.
 */

import type { RunStopDecision, RunStopReason } from "@openscout/protocol";

export const WAKE_GATE_AUDIT_KIND = "wake_gate.decision" as const;

export const WAKE_TRIGGERS = ["timer", "operator_event", "probe_change", "manual"] as const;
export type WakeTrigger = (typeof WAKE_TRIGGERS)[number];

export type PriorOfferState = "known" | "unknown" | "stale";

export type WakeGateAction = "wake" | "stay_silent" | "stop";

export type WakeGateWakeReason = "operator_event" | "manual" | "digest_changed";

export type WakeGateSilentReason =
  | "unchanged_digest"
  | "digest_unknown"
  | "offer_state_unknown"
  | "offer_state_stale"
  | "awaiting_acceptance"
  | "unknown_trigger";

/** `accepted` is the `done` verdict; the rest are the completion gate's hard stops. */
export type WakeGateStopReason = RunStopReason;

export type WakeGateReason = WakeGateWakeReason | WakeGateSilentReason | WakeGateStopReason;

export type WakeGateDigestState = "changed" | "unchanged" | "unknown";

export interface WakeGateInput {
  trigger: WakeTrigger;
  /** Digest of the probes as observed now. Missing means unknown. */
  currentProbeDigest?: string | null;
  /** Digest the run last acted on. Missing means unknown. */
  lastSeenProbeDigest?: string | null;
  /** The completion gate's verdict for the work item. */
  workItemStopVerdict: RunStopDecision;
  /** Whether the offer ledger for this run could be read and is current. */
  priorOfferState: PriorOfferState;
  /** Unsolicited operator posts already made in the current 24-hour window. */
  dailyOperatorPostsUsed: number;
  /** The contract's `budgets.operatorPostsPerDay`. */
  operatorPostsPerDayCap: number;
  /** Consecutive silences before this decision. */
  silenceCount: number;
}

export interface WakeGateAuditEvent {
  kind: typeof WAKE_GATE_AUDIT_KIND;
  trigger: string;
  action: WakeGateAction;
  reason: WakeGateReason;
  verdict: RunStopDecision["act"];
  digestState: WakeGateDigestState;
  currentProbeDigest: string | null;
  lastSeenProbeDigest: string | null;
  priorOfferState: PriorOfferState;
  silenceCount: number;
  nextSilenceCount: number;
  operatorPosts: { used: number; cap: number; allowed: boolean };
}

export interface WakeGateDecision {
  action: WakeGateAction;
  reason: WakeGateReason;
  nextSilenceCount: number;
  allowOperatorPost: boolean;
  auditEvent: WakeGateAuditEvent;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function knownDigest(value: string | null | undefined): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Compares the two digests. Either one missing is `unknown`, never `changed`. */
export function wakeGateDigestState(
  current: string | null | undefined,
  lastSeen: string | null | undefined,
): WakeGateDigestState {
  const now = knownDigest(current);
  const before = knownDigest(lastSeen);
  if (now === null || before === null) return "unknown";
  return now === before ? "unchanged" : "changed";
}

/**
 * Decides whether a long-running work item takes a model turn now.
 *
 * Order of decisions:
 * 1. `done` or a hard stop from the completion gate is `stop`.
 * 2. `review` stays silent: the next move is the requester's.
 * 3. An operator event or a manual request wakes the run.
 * 4. A timer with an unknown or stale offer state stays silent.
 * 5. A timer or probe event wakes the run only on a changed digest; an
 *    unchanged or unknown digest stays silent.
 *
 * Invalid counters fail quiet: a bad post count or cap allows no post, and a
 * bad silence count is read as zero.
 */
export function evaluateWakeGate(input: WakeGateInput): WakeGateDecision {
  const verdict = input.workItemStopVerdict;
  const silenceCount = isNonNegativeInteger(input.silenceCount) ? input.silenceCount : 0;
  const postsUsed = isNonNegativeInteger(input.dailyOperatorPostsUsed) ? input.dailyOperatorPostsUsed : null;
  const postsCap = isNonNegativeInteger(input.operatorPostsPerDayCap) ? input.operatorPostsPerDayCap : 0;
  const digestState = wakeGateDigestState(input.currentProbeDigest, input.lastSeenProbeDigest);
  const offerKnown = input.priorOfferState === "known";

  const decide = (action: WakeGateAction, reason: WakeGateReason): WakeGateDecision => {
    const nextSilenceCount =
      action === "stay_silent" ? silenceCount + 1 : action === "wake" ? 0 : silenceCount;
    const allowOperatorPost =
      action === "wake" && offerKnown && postsUsed !== null && postsUsed < postsCap;
    return {
      action,
      reason,
      nextSilenceCount,
      allowOperatorPost,
      auditEvent: {
        kind: WAKE_GATE_AUDIT_KIND,
        trigger: String(input.trigger),
        action,
        reason,
        verdict: verdict.act,
        digestState,
        currentProbeDigest: knownDigest(input.currentProbeDigest),
        lastSeenProbeDigest: knownDigest(input.lastSeenProbeDigest),
        priorOfferState: input.priorOfferState,
        silenceCount,
        nextSilenceCount,
        operatorPosts: { used: postsUsed ?? 0, cap: postsCap, allowed: allowOperatorPost },
      },
    };
  };

  if (verdict.act === "done") return decide("stop", verdict.reason);
  if (verdict.act === "stop") return decide("stop", verdict.reason);
  if (verdict.act === "review") return decide("stay_silent", "awaiting_acceptance");

  switch (input.trigger) {
    case "operator_event":
      return decide("wake", "operator_event");
    case "manual":
      return decide("wake", "manual");
    case "timer":
      if (input.priorOfferState === "unknown") return decide("stay_silent", "offer_state_unknown");
      if (input.priorOfferState === "stale") return decide("stay_silent", "offer_state_stale");
      if (!offerKnown) return decide("stay_silent", "offer_state_unknown");
      break;
    case "probe_change":
      break;
    default:
      return decide("stay_silent", "unknown_trigger");
  }

  if (digestState === "changed") return decide("wake", "digest_changed");
  if (digestState === "unchanged") return decide("stay_silent", "unchanged_digest");
  return decide("stay_silent", "digest_unknown");
}
