import { describe, expect, test } from "bun:test";
import {
  evaluateRunStop,
  RUN_CONTRACT_SCHEMA,
  RUN_STOP_REASONS,
  type RunContract,
  type RunObservedState,
  type RunStopDecision,
  type RunStopReason,
} from "@openscout/protocol";

import {
  evaluateWakeGate,
  WAKE_GATE_AUDIT_KIND,
  WAKE_TRIGGERS,
  wakeGateDigestState,
  type PriorOfferState,
  type WakeGateInput,
  type WakeTrigger,
} from "./wake-gate.js";

const CONTINUE: RunStopDecision = { act: "continue", probes: [], doneRefusals: [] };
const REVIEW: RunStopDecision = { act: "review", probes: [], doneRefusals: [] };
const DONE: RunStopDecision = { act: "done", reason: "accepted", probes: [] };

function stopVerdict(reason: Exclude<RunStopReason, "accepted">): RunStopDecision {
  return { act: "stop", reason, nextMoveOwnerId: "requester", probes: [], doneRefusals: [] };
}

function input(overrides: Partial<WakeGateInput> = {}): WakeGateInput {
  return {
    trigger: "timer",
    currentProbeDigest: "digest-a",
    lastSeenProbeDigest: "digest-a",
    workItemStopVerdict: CONTINUE,
    priorOfferState: "known",
    dailyOperatorPostsUsed: 0,
    operatorPostsPerDayCap: 1,
    silenceCount: 0,
    ...overrides,
  };
}

const HARD_STOPS = RUN_STOP_REASONS.filter(
  (reason): reason is Exclude<RunStopReason, "accepted"> => reason !== "accepted",
);

describe("wakeGateDigestState", () => {
  test("reads changed, unchanged and unknown", () => {
    expect(wakeGateDigestState("a", "b")).toBe("changed");
    expect(wakeGateDigestState("a", "a")).toBe("unchanged");
    expect(wakeGateDigestState(undefined, "a")).toBe("unknown");
    expect(wakeGateDigestState("a", null)).toBe("unknown");
    expect(wakeGateDigestState("", "a")).toBe("unknown");
    expect(wakeGateDigestState(undefined, undefined)).toBe("unknown");
  });
});

describe("evaluateWakeGate: the completion gate comes first", () => {
  test("done stops the run for every trigger", () => {
    for (const trigger of WAKE_TRIGGERS) {
      const decision = evaluateWakeGate(
        input({ trigger, workItemStopVerdict: DONE, lastSeenProbeDigest: "digest-b", silenceCount: 4 }),
      );
      expect(decision.action).toBe("stop");
      expect(decision.reason).toBe("accepted");
      expect(decision.allowOperatorPost).toBe(false);
      expect(decision.nextSilenceCount).toBe(4);
    }
  });

  test("every hard stop stops the run for every trigger, even with a changed digest", () => {
    expect(HARD_STOPS).toEqual([
      "deadline",
      "turns_spent",
      "zero_delta",
      "retries_spent",
      "quota_no_rung",
      "writer_lost",
      "cancelled",
    ]);
    for (const reason of HARD_STOPS) {
      for (const trigger of WAKE_TRIGGERS) {
        const decision = evaluateWakeGate(
          input({ trigger, workItemStopVerdict: stopVerdict(reason), lastSeenProbeDigest: "digest-b" }),
        );
        expect(decision.action).toBe("stop");
        expect(decision.reason).toBe(reason);
        expect(decision.allowOperatorPost).toBe(false);
        expect(decision.auditEvent.verdict).toBe("stop");
      }
    }
  });

  test("review stays silent for every trigger: the next move is the requester's", () => {
    for (const trigger of WAKE_TRIGGERS) {
      const decision = evaluateWakeGate(
        input({ trigger, workItemStopVerdict: REVIEW, lastSeenProbeDigest: "digest-b", silenceCount: 2 }),
      );
      expect(decision.action).toBe("stay_silent");
      expect(decision.reason).toBe("awaiting_acceptance");
      expect(decision.nextSilenceCount).toBe(3);
      expect(decision.allowOperatorPost).toBe(false);
    }
  });

  test("a real evaluateRunStop verdict flows through", () => {
    const contract: RunContract = {
      schema: RUN_CONTRACT_SCHEMA,
      doneWhen: [{ kind: "gh-pr", repo: "openscout-app/scout", pr: 1 }],
      acceptance: { by: "requester", required: true },
      writer: { ownerId: "writer", worktree: "wt", branch: "b" },
      mode: "work",
      budgets: {
        deadlineAt: 1_000,
        maxTurns: 10,
        maxZeroDeltaTurns: 2,
        maxRetriesPerFailure: 3,
        operatorPostsPerDay: 1,
      },
    };
    const observed: RunObservedState = {
      now: 500,
      acceptanceState: "none",
      probeResults: {},
      turns: 0,
      zeroDeltaTurns: 0,
      retriesByDigest: {},
    };
    const live = evaluateRunStop(contract, observed);
    expect(live.act).toBe("continue");
    expect(
      evaluateWakeGate(input({ trigger: "probe_change", workItemStopVerdict: live, lastSeenProbeDigest: "x" }))
        .action,
    ).toBe("wake");

    const pastDeadline = evaluateRunStop(contract, { ...observed, now: 1_000 });
    const decision = evaluateWakeGate(input({ trigger: "operator_event", workItemStopVerdict: pastDeadline }));
    expect(decision.action).toBe("stop");
    expect(decision.reason).toBe("deadline");
  });
});

describe("evaluateWakeGate: a timer never starts a turn on its own", () => {
  test("a timer with an unchanged digest stays silent and counts the silence", () => {
    let silenceCount = 0;
    for (let tick = 1; tick <= 5; tick += 1) {
      const decision = evaluateWakeGate(input({ silenceCount }));
      expect(decision.action).toBe("stay_silent");
      expect(decision.reason).toBe("unchanged_digest");
      expect(decision.nextSilenceCount).toBe(tick);
      expect(decision.allowOperatorPost).toBe(false);
      expect(decision.auditEvent.nextSilenceCount).toBe(tick);
      silenceCount = decision.nextSilenceCount;
    }
  });

  test("a timer with an unknown digest stays silent", () => {
    for (const digests of [
      { currentProbeDigest: undefined },
      { lastSeenProbeDigest: undefined },
      { currentProbeDigest: null, lastSeenProbeDigest: null },
    ]) {
      const decision = evaluateWakeGate(input(digests));
      expect(decision.action).toBe("stay_silent");
      expect(decision.reason).toBe("digest_unknown");
      expect(decision.nextSilenceCount).toBe(1);
    }
  });

  test("no timer input wakes the run without a changed digest", () => {
    const offerStates: PriorOfferState[] = ["known", "unknown", "stale"];
    const digestPairs: Array<[string | undefined, string | undefined]> = [
      ["a", "a"],
      [undefined, "a"],
      ["a", undefined],
      [undefined, undefined],
    ];
    for (const priorOfferState of offerStates) {
      for (const [currentProbeDigest, lastSeenProbeDigest] of digestPairs) {
        for (const dailyOperatorPostsUsed of [0, 5]) {
          const decision = evaluateWakeGate(
            input({ priorOfferState, currentProbeDigest, lastSeenProbeDigest, dailyOperatorPostsUsed }),
          );
          expect(decision.action).toBe("stay_silent");
          expect(decision.allowOperatorPost).toBe(false);
        }
      }
    }
  });

  test("a timer that sees a changed digest wakes on the digest, not the timer", () => {
    const decision = evaluateWakeGate(input({ lastSeenProbeDigest: "digest-b", silenceCount: 3 }));
    expect(decision.action).toBe("wake");
    expect(decision.reason).toBe("digest_changed");
    expect(decision.nextSilenceCount).toBe(0);
    expect(decision.allowOperatorPost).toBe(true);
  });
});

describe("evaluateWakeGate: unknown or stale offer state fails quiet", () => {
  for (const priorOfferState of ["unknown", "stale"] as const) {
    test(`a timer with a ${priorOfferState} offer state stays silent even on a changed digest`, () => {
      const decision = evaluateWakeGate(input({ priorOfferState, lastSeenProbeDigest: "digest-b" }));
      expect(decision.action).toBe("stay_silent");
      expect(decision.reason).toBe(`offer_state_${priorOfferState}`);
      expect(decision.allowOperatorPost).toBe(false);
      expect(decision.nextSilenceCount).toBe(1);
    });

    test(`an operator event with a ${priorOfferState} offer state wakes but allows no post`, () => {
      const decision = evaluateWakeGate(input({ priorOfferState, trigger: "operator_event" }));
      expect(decision.action).toBe("wake");
      expect(decision.allowOperatorPost).toBe(false);
    });

    test(`a probe change with a ${priorOfferState} offer state wakes but allows no post`, () => {
      const decision = evaluateWakeGate(
        input({ priorOfferState, trigger: "probe_change", lastSeenProbeDigest: "digest-b" }),
      );
      expect(decision.action).toBe("wake");
      expect(decision.allowOperatorPost).toBe(false);
    });
  }

  test("an offer state outside the known values fails quiet on a timer", () => {
    const decision = evaluateWakeGate(
      input({ priorOfferState: "bogus" as PriorOfferState, lastSeenProbeDigest: "digest-b" }),
    );
    expect(decision.action).toBe("stay_silent");
    expect(decision.reason).toBe("offer_state_unknown");
    expect(decision.allowOperatorPost).toBe(false);
  });
});

describe("evaluateWakeGate: events wake a live run", () => {
  test("an operator event wakes regardless of the digest", () => {
    for (const lastSeenProbeDigest of ["digest-a", "digest-b", undefined]) {
      const decision = evaluateWakeGate(input({ trigger: "operator_event", lastSeenProbeDigest, silenceCount: 7 }));
      expect(decision.action).toBe("wake");
      expect(decision.reason).toBe("operator_event");
      expect(decision.nextSilenceCount).toBe(0);
      expect(decision.allowOperatorPost).toBe(true);
    }
  });

  test("a manual request wakes", () => {
    const decision = evaluateWakeGate(input({ trigger: "manual" }));
    expect(decision.action).toBe("wake");
    expect(decision.reason).toBe("manual");
  });

  test("a probe change wakes on a changed digest", () => {
    const decision = evaluateWakeGate(input({ trigger: "probe_change", lastSeenProbeDigest: "digest-b" }));
    expect(decision.action).toBe("wake");
    expect(decision.reason).toBe("digest_changed");
  });

  test("a probe change with an unchanged or unknown digest stays silent", () => {
    const unchanged = evaluateWakeGate(input({ trigger: "probe_change" }));
    expect(unchanged.action).toBe("stay_silent");
    expect(unchanged.reason).toBe("unchanged_digest");
    const unknown = evaluateWakeGate(input({ trigger: "probe_change", currentProbeDigest: undefined }));
    expect(unknown.action).toBe("stay_silent");
    expect(unknown.reason).toBe("digest_unknown");
  });

  test("an unrecognized trigger stays silent", () => {
    const decision = evaluateWakeGate(
      input({ trigger: "cron" as WakeTrigger, lastSeenProbeDigest: "digest-b" }),
    );
    expect(decision.action).toBe("stay_silent");
    expect(decision.reason).toBe("unknown_trigger");
    expect(decision.auditEvent.trigger).toBe("cron");
  });
});

describe("evaluateWakeGate: operator posts per day", () => {
  test("a wake allows a post only while posts remain under the cap", () => {
    const wake = (dailyOperatorPostsUsed: number, operatorPostsPerDayCap: number) =>
      evaluateWakeGate(input({ trigger: "operator_event", dailyOperatorPostsUsed, operatorPostsPerDayCap }));
    expect(wake(0, 1).allowOperatorPost).toBe(true);
    expect(wake(1, 1).allowOperatorPost).toBe(false);
    expect(wake(2, 1).allowOperatorPost).toBe(false);
    expect(wake(2, 3).allowOperatorPost).toBe(true);
    expect(wake(0, 0).allowOperatorPost).toBe(false);
  });

  test("a spent cap does not stop the turn, only the post", () => {
    const decision = evaluateWakeGate(
      input({ trigger: "operator_event", dailyOperatorPostsUsed: 1, operatorPostsPerDayCap: 1 }),
    );
    expect(decision.action).toBe("wake");
    expect(decision.allowOperatorPost).toBe(false);
    expect(decision.auditEvent.operatorPosts).toEqual({ used: 1, cap: 1, allowed: false });
  });

  test("invalid counters fail quiet", () => {
    for (const dailyOperatorPostsUsed of [-1, 0.5, Number.NaN]) {
      expect(
        evaluateWakeGate(input({ trigger: "manual", dailyOperatorPostsUsed })).allowOperatorPost,
      ).toBe(false);
    }
    for (const operatorPostsPerDayCap of [-1, 1.5, Number.POSITIVE_INFINITY]) {
      expect(
        evaluateWakeGate(input({ trigger: "manual", operatorPostsPerDayCap })).allowOperatorPost,
      ).toBe(false);
    }
    expect(evaluateWakeGate(input({ silenceCount: -3 })).nextSilenceCount).toBe(1);
    expect(evaluateWakeGate(input({ silenceCount: Number.NaN })).nextSilenceCount).toBe(1);
  });
});

describe("evaluateWakeGate: audit event", () => {
  test("records the whole decision", () => {
    const decision = evaluateWakeGate(input({ silenceCount: 2 }));
    expect(decision.auditEvent).toEqual({
      kind: WAKE_GATE_AUDIT_KIND,
      trigger: "timer",
      action: "stay_silent",
      reason: "unchanged_digest",
      verdict: "continue",
      digestState: "unchanged",
      currentProbeDigest: "digest-a",
      lastSeenProbeDigest: "digest-a",
      priorOfferState: "known",
      silenceCount: 2,
      nextSilenceCount: 3,
      operatorPosts: { used: 0, cap: 1, allowed: false },
    });
  });

  test("matches the decision on every branch", () => {
    const cases: WakeGateInput[] = [
      input({ workItemStopVerdict: DONE }),
      input({ workItemStopVerdict: stopVerdict("deadline") }),
      input({ workItemStopVerdict: REVIEW }),
      input({ trigger: "operator_event" }),
      input({ trigger: "manual" }),
      input({ priorOfferState: "stale" }),
      input({ lastSeenProbeDigest: "digest-b" }),
      input(),
    ];
    for (const gateInput of cases) {
      const decision = evaluateWakeGate(gateInput);
      expect(decision.auditEvent.action).toBe(decision.action);
      expect(decision.auditEvent.reason).toBe(decision.reason);
      expect(decision.auditEvent.nextSilenceCount).toBe(decision.nextSilenceCount);
      expect(decision.auditEvent.operatorPosts.allowed).toBe(decision.allowOperatorPost);
    }
  });

  test("does not mutate its input", () => {
    const gateInput = input({ lastSeenProbeDigest: "digest-b" });
    const snapshot = structuredClone(gateInput);
    evaluateWakeGate(gateInput);
    expect(gateInput).toEqual(snapshot);
  });
});
