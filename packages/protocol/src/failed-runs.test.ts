import { expect, test } from "bun:test";
import { FAILED_RUN_CAUSES, failedRunCause, failedRunCauseFromDeathCause, failedRunRetryable, FAILED_RUN_ACTIONS } from "./failed-runs.js";
import { DEAD_FLIGHT_CAUSES } from "./flight-outcome.js";

test.each([...FAILED_RUN_CAUSES])("%s is a closed cause with an explicit next action", cause => {
  expect(failedRunCause({ metadata: { failureCause: cause } })).toBe(cause);
  expect(failedRunRetryable(cause)).toBe(cause === "endpoint_lost" || cause === "harness_start");
  expect(FAILED_RUN_ACTIONS[cause].length).toBeGreaterThan(20);
});

test("legacy and unrecognized causes are unknown without parsing error prose", () => {
  expect(failedRunCause({})).toBe("unknown");
  expect(failedRunCause({ metadata: { failureCause: "typo", summary: "disk full; superseded" } })).toBe("unknown");
});

test("every death cause maps to the cause and retry hint its card shows", () => {
  const mapped = Object.fromEntries(DEAD_FLIGHT_CAUSES.map(deathCause => {
    const cause = failedRunCause({ metadata: { outcome: "dead", deathCause } });
    return [deathCause, [cause, failedRunRetryable(cause)]];
  }));
  expect(mapped).toEqual({
    session_gone: ["endpoint_lost", true],
    session_moved_on: ["superseded", false],
    agent_retired: ["endpoint_lost", true],
    no_progress: ["harness_error", false],
    handoff_unconfirmed: ["endpoint_lost", true],
    owner_unreachable: ["endpoint_lost", true],
    legacy_reconciled: ["unknown", false],
  });
});

test("a recorded failure cause wins over the death cause, and only known death causes map", () => {
  expect(failedRunCause({ metadata: { failureCause: "disk_full", deathCause: "session_gone" } })).toBe("disk_full");
  expect(failedRunCause({ metadata: { failureCause: "typo", deathCause: "session_gone" } })).toBe("unknown");
  for (const deathCause of [undefined, null, 7, "typo", "toString"]) {
    expect(failedRunCauseFromDeathCause(deathCause)).toBeUndefined();
  }
});
