import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  MAX_TURN_RECOVERY_ATTEMPTS,
  TurnRecoveryTracker,
  buildGroundedContinuePrompt,
  buildInterruptedTurnRecoveryPrompt,
} from "./turn-recovery.js";

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "scout-turn-recovery-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("grounded continuation prompts", () => {
  test("never emits a bare Continue and adapts to failed, waiting, and completed flights", () => {
    const failed = buildGroundedContinuePrompt(
      { id: "flt-1", state: "failed", error: "runner disconnected" },
      { id: "inv-1", task: "Run migrations" },
    );
    expect(failed).toContain("inv-1");
    expect(failed).toContain("runner disconnected");
    expect(failed).toContain("Check the outcome of any interrupted operation before repeating it");

    const waiting = buildGroundedContinuePrompt({ id: "flt-2", state: "waiting" });
    expect(waiting).toContain("checkpoint");
    expect(waiting).not.toBe("Continue");

    const completed = buildGroundedContinuePrompt({ id: "flt-3", state: "completed" });
    expect(completed).toContain("if nothing concrete remains, say so concisely");
    expect(completed).not.toBe("Continue");

    const recovery = buildInterruptedTurnRecoveryPrompt({ flightId: "flt-4", summary: "SIGKILL" });
    expect(recovery).toContain("flight flt-4");
    expect(recovery).toContain("SIGKILL");
  });
});

describe("TurnRecoveryTracker durable state machine", () => {
  test("persists pending -> launching -> dispatching -> submitted transitions across restarts", () => {
    let clock = 1_000;
    const storePath = join(dir, "turn-recovery.json");
    const first = new TurnRecoveryTracker({ storePath, now: () => clock });
    const scheduled = first.schedule({
      flightId: "flt-a",
      invocationId: "inv-a",
      sessionId: "sess-1",
      reason: "harness exited unexpectedly",
    });
    expect(scheduled).toMatchObject({ state: "pending", attempts: 0, maxAttempts: MAX_TURN_RECOVERY_ATTEMPTS });

    clock += 10;
    expect(first.beginAttempt("flt-a")).toMatchObject({ state: "launching", attempts: 1 });
    clock += 10;
    expect(first.markDispatching("flt-a")).toMatchObject({ state: "dispatching", attempts: 1 });

    // Reload from disk mid-flight and finish submission.
    const reloaded = new TurnRecoveryTracker({ storePath, now: () => clock });
    expect(reloaded.get("flt-a")).toMatchObject({ state: "dispatching", attempts: 1, sessionId: "sess-1" });
    clock += 10;
    expect(reloaded.markSubmitted("flt-a")).toMatchObject({ state: "submitted", attempts: 1 });
    // Rescheduling an already-submitted flight is a no-op.
    expect(reloaded.schedule({ flightId: "flt-a", invocationId: "inv-a", reason: "dup" }).state).toBe("submitted");
  });

  test("transitions permanently to exhausted once maxAttempts fails", () => {
    const storePath = join(dir, "turn-recovery.json");
    const tracker = new TurnRecoveryTracker({ storePath, maxAttempts: 3 });
    tracker.schedule({ flightId: "flt-b", invocationId: "inv-b", reason: "crash" });

    for (let i = 1; i <= 3; i += 1) {
      const attempt = tracker.beginAttempt("flt-b");
      expect(attempt?.attempts).toBe(i);
      const after = tracker.markAttemptFailed("flt-b", `attempt ${i} failed`);
      expect(after?.state).toBe(i < 3 ? "pending" : "exhausted");
    }

    expect(tracker.beginAttempt("flt-b")).toBeNull();
    // Scheduling again cannot reset an exhausted flight into an infinite retry loop.
    expect(tracker.schedule({ flightId: "flt-b", invocationId: "inv-b", reason: "crash again" }).state).toBe("exhausted");

    const reloaded = new TurnRecoveryTracker({ storePath, maxAttempts: 3 });
    expect(reloaded.get("flt-b")).toMatchObject({ state: "exhausted", attempts: 3, lastError: "attempt 3 failed" });
  });
});
