import { describe, expect, test } from "bun:test";
import {
  ACKNOWLEDGED_FLIGHT_STATES,
  ACTIVE_FLIGHT_STATES,
  advanceObservedGenerationFloor,
  assertValidFlightTransition,
  canAdoptFlightCandidate,
  CANONICAL_FLIGHT_STATES,
  canTransitionFlightState,
  compareFlightCandidates,
  createFlightMonotonicTracker,
  FLIGHT_TRANSITION_TABLE,
  FlightTransitionError,
  isActiveFlightState,
  isAcknowledgedFlightState,
  isCanonicalFlightState,
  isFlightSupersededAtGeneration,
  isTerminalFlightState,
  normalizeFlightState,
  recordFlightSupersession,
  resolveAuthoritativeFlight,
  TERMINAL_FLIGHT_STATES,
  toProtocolFlightState,
  walkSameGenerationSuccessorChain,
  type CanonicalFlightState,
  type FlightCandidateSnapshot,
} from "./flight-machine.js";

describe("Spine declarative flight lifecycle state machine", () => {
  test("state sets partition CANONICAL_FLIGHT_STATES cleanly and project to @openscout/protocol", () => {
    expect(CANONICAL_FLIGHT_STATES.length).toBe(9);
    for (const state of CANONICAL_FLIGHT_STATES) {
      expect(isCanonicalFlightState(state)).toBe(true);
      const isTerm = isTerminalFlightState(state);
      const isAct = isActiveFlightState(state);
      expect(isTerm !== isAct).toBe(true);
      expect(FLIGHT_TRANSITION_TABLE[state]).toBeDefined();
    }

    expect(ACTIVE_FLIGHT_STATES.size + TERMINAL_FLIGHT_STATES.size).toBe(CANONICAL_FLIGHT_STATES.length);
    expect(isAcknowledgedFlightState("queued")).toBe(false);
    for (const state of CANONICAL_FLIGHT_STATES) {
      if (state !== "queued") {
        expect(ACKNOWLEDGED_FLIGHT_STATES.has(state)).toBe(true);
      }
    }

    expect(toProtocolFlightState("waiting_permission")).toBe("waiting");
    expect(toProtocolFlightState("timed_out")).toBe("failed");
    expect(toProtocolFlightState("running")).toBe("running");

    expect(normalizeFlightState("working")).toBe("running");
    expect(normalizeFlightState("canceled")).toBe("cancelled");
    expect(normalizeFlightState("error")).toBe("failed");
    expect(normalizeFlightState("unknown_state")).toBeNull();
  });

  test("enforces every legal and illegal same-generation transition and terminal immutability", () => {
    // Legal forward transitions
    expect(canTransitionFlightState("queued", "waking")).toBe(true);
    expect(canTransitionFlightState("waking", "running")).toBe(true);
    expect(canTransitionFlightState("running", "waiting_permission")).toBe(true);
    expect(canTransitionFlightState("waiting_permission", "running")).toBe(true);
    expect(canTransitionFlightState("running", "completed")).toBe(true);
    expect(canTransitionFlightState("waiting_permission", "timed_out")).toBe(true);

    // Illegal backward rewinds at same generation
    expect(canTransitionFlightState("running", "queued")).toBe(false);
    expect(canTransitionFlightState("running", "waking")).toBe(false);
    expect(canTransitionFlightState("waiting", "queued")).toBe(false);
    expect(canTransitionFlightState("waiting_permission", "waking")).toBe(false);

    // Terminal states are strictly immutable at the same generation
    for (const terminal of TERMINAL_FLIGHT_STATES) {
      for (const next of CANONICAL_FLIGHT_STATES) {
        expect(canTransitionFlightState(terminal, next)).toBe(false);
      }
      // Idempotent terminal re-delivery only allowed when explicitly opted in
      expect(canTransitionFlightState(terminal, terminal, { allowIdempotentTerminal: true })).toBe(true);
      // Higher generation supersedes a terminal flight cleanly
      expect(canTransitionFlightState(terminal, "running", { fromGeneration: 1, toGeneration: 2 })).toBe(true);
    }

    // Generation regression is ALWAYS illegal
    expect(canTransitionFlightState("running", "completed", { fromGeneration: 2, toGeneration: 1 })).toBe(false);
    expect(() =>
      assertValidFlightTransition("completed", "running", { fromGeneration: 2, toGeneration: 2 }),
    ).toThrow(FlightTransitionError);
    expect(() =>
      assertValidFlightTransition("running", "completed", { fromGeneration: 3, toGeneration: 2 }),
    ).toThrow(FlightTransitionError);
  });

  test("enforces monotonic generation floor even for same-ID candidates and prevents below-floor supersession poisoning", () => {
    const tracker = createFlightMonotonicTracker({
      observedGenerationFloor: 2,
      trackedFlightId: "flight-home",
      trackedGeneration: 2,
      trackedState: "running",
    });

    // Same-ID lower generation MUST be rejected before any same-ID fast path
    expect(
      canAdoptFlightCandidate(tracker, {
        id: "flight-home",
        invocationId: "inv-1",
        generation: 1,
        state: "completed",
      }),
    ).toBe(false);

    // Below-floor supersession MUST NOT poison generation 2
    expect(recordFlightSupersession(tracker, "flight-home", 1)).toBe(false);
    expect(isFlightSupersededAtGeneration(tracker, "flight-home", 2)).toBe(false);

    // Genuine generation 2 completion succeeds
    expect(
      canAdoptFlightCandidate(tracker, {
        id: "flight-home",
        invocationId: "inv-1",
        generation: 2,
        state: "completed",
      }),
    ).toBe(true);

    // At-floor supersession DOES disqualify generation 2 (and not generation 3)
    expect(recordFlightSupersession(tracker, "flight-home", 2)).toBe(true);
    expect(isFlightSupersededAtGeneration(tracker, "flight-home", 2)).toBe(true);
    expect(isFlightSupersededAtGeneration(tracker, "flight-home", 3)).toBe(false);
  });

  test("higher generation always wins; equal-gen explicit successor chain beats unrelated terminal; never substitutes while awaiting uncommitted successor", () => {
    // 1. Higher generation always beats lower-gen preferred chain
    const trackerHigher = createFlightMonotonicTracker();
    const resHigher = resolveAuthoritativeFlight(
      [
        { id: "flight-local", invocationId: "inv-1", generation: 1, state: "running", supersededByFlightId: "flight-mid" },
        { id: "flight-mid", invocationId: "inv-1", generation: 2, state: "completed" },
        { id: "flight-home", invocationId: "inv-1", generation: 3, state: "completed" },
      ],
      {
        tracker: trackerHigher,
        expectedInvocationId: "inv-1",
        requestedSuccessor: { flightId: "flight-mid", generation: 1 },
      },
    );
    expect(resHigher.winner?.id).toBe("flight-home");
    expect(resHigher.floorGeneration).toBe(3);

    // 2. Equal-generation explicit successor chain beats unrelated terminal flight with later timestamp
    const trackerEqual = createFlightMonotonicTracker();
    const resEqual = resolveAuthoritativeFlight(
      [
        { id: "flight-side", invocationId: "inv-1", generation: 1, state: "running", supersededByFlightId: "flight-old" },
        { id: "flight-old", invocationId: "inv-1", generation: 1, state: "completed", completedAt: 9_999 },
        { id: "flight-local", invocationId: "inv-1", generation: 1, state: "running", supersededByFlightId: "flight-home" },
        { id: "flight-home", invocationId: "inv-1", generation: 1, state: "running", updatedAt: 100 },
      ],
      {
        tracker: trackerEqual,
        expectedInvocationId: "inv-1",
        requestedSuccessor: { flightId: "flight-home", generation: 1 },
      },
    );
    expect(resEqual.winner?.id).toBe("flight-home");

    // 3. While awaiting uncommitted explicit successor at equal generation, NEVER substitute unrelated terminal
    const trackerAwait = createFlightMonotonicTracker();
    const resPending = resolveAuthoritativeFlight(
      [
        { id: "flight-old", invocationId: "inv-1", generation: 1, state: "completed", completedAt: 9_999 },
        { id: "flight-local", invocationId: "inv-1", generation: 1, state: "running", supersededByFlightId: "flight-mid" },
        { id: "flight-mid", invocationId: "inv-1", generation: 1, state: "running", supersededByFlightId: "flight-missing" },
      ],
      {
        tracker: trackerAwait,
        expectedInvocationId: "inv-1",
        requestedSuccessor: { flightId: "flight-mid", generation: 1 },
      },
    );
    expect(resPending.winner).toBeNull();
    expect(resPending.awaitedReplacement?.flightId).toBe("flight-missing");
    // Intermediate chain node `flight-mid` is retained so retargeting wakes reconciliation
    expect(resPending.awaitedReplacement?.chainIds.has("flight-mid")).toBe(true);
    expect(resPending.awaitedReplacement?.chainIds.has("flight-missing")).toBe(true);
    // Unrelated flight is rejected while awaiting explicit successor
    expect(
      canAdoptFlightCandidate(trackerAwait, {
        id: "flight-old",
        invocationId: "inv-1",
        generation: 1,
        state: "completed",
      }),
    ).toBe(false);

    // 4. Advancing floor past awaited generation clears stale awaitedReplacement
    advanceObservedGenerationFloor(trackerAwait, 2);
    expect(trackerAwait.awaitedReplacement).toBeNull();
  });

  test("walkSameGenerationSuccessorChain handles cycles safely and compareFlightCandidates uses UTF-8 byte tie-breaking", () => {
    const byId = new Map<string, FlightCandidateSnapshot>([
      ["a", { id: "a", generation: 1, state: "running", supersededByFlightId: "b" }],
      ["b", { id: "b", generation: 1, state: "running", supersededByFlightId: "a" }],
    ]);
    const walked = walkSameGenerationSuccessorChain("a", 1, byId);
    expect(walked.visitedIds.size).toBe(2);
    expect(walked.visitedIds.has("a")).toBe(true);
    expect(walked.visitedIds.has("b")).toBe(true);

    // Non-BMP UTF-8 tie-break matches SQLite ORDER BY id DESC: U+1F600 (0xF0) > U+FF3A (0xEF)
    const emoji: FlightCandidateSnapshot = { id: "flt_\u{1F600}", generation: 1, state: "completed", completedAt: 100 };
    const fullwidthZ: FlightCandidateSnapshot = { id: "flt_\uFF3A", generation: 1, state: "completed", completedAt: 100 };
    expect(compareFlightCandidates(emoji, fullwidthZ)).toBeLessThan(0);

    // Already-adopted trackedFlightId wins equal-gen tie against unrelated terminal with later timestamp
    const tracked: FlightCandidateSnapshot = { id: "flight-home", generation: 1, state: "running", updatedAt: 10 };
    const unrelated: FlightCandidateSnapshot = { id: "flight-old", generation: 1, state: "completed", completedAt: 9999 };
    expect(compareFlightCandidates(tracked, unrelated, { trackedFlightId: "flight-home" })).toBeLessThan(0);

    // Verify all canonical states work through comparator without throwing
    const sample = CANONICAL_FLIGHT_STATES.map((state: CanonicalFlightState, idx) => ({
      id: `flt_${idx}`,
      generation: 1,
      state,
      updatedAt: idx,
    }));
    const sorted = [...sample].sort((a, b) => compareFlightCandidates(a, b));
    expect(TERMINAL_FLIGHT_STATES.has(sorted[0]!.state)).toBe(true);
  });
});
