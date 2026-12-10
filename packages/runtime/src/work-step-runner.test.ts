import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import type { WorkStationStep } from "@openscout/protocol";

import { migrateControlPlaneDatabaseSchema } from "./control-plane-migrations.js";
import { computeWorkStepInputDigest, planStationSteps, WorkStepRunner } from "./work-step-runner.js";

function createFixture(initialNow = 1_700_000_000_000) {
  let clock = initialNow;
  const db = new Database(":memory:");
  migrateControlPlaneDatabaseSchema(db);
  const runner = new WorkStepRunner(db, () => clock);
  const run = runner.runs.createRun({
    connectionId: "local",
    lifecycleId: "scout.design-sweep",
    lifecycleVersion: 1,
    lifecycleHash: computeWorkStepInputDigest("design-sweep-v1"),
    rootWorkId: "work-sweep-1",
    baseSha: "base111",
    briefRev: "brief-r1",
    captureSettingsHash: computeWorkStepInputDigest("1440x900"),
    maxFailures: 2,
  });
  return {
    db,
    runner,
    run,
    advance(ms: number) { clock += ms; },
  };
}

const VERIFYING_STEPS: WorkStationStep[] = [
  { id: "author", kind: "agent_turn", produces: ["commit"], replayPolicy: "reconcile_only" },
  { id: "capture", kind: "capture", needs: ["author"], produces: ["screenshot.after"], resources: ["port:devserver", "capture:screen"], replayPolicy: "safe", maxAttempts: 3 },
  { id: "check", kind: "check", needs: ["author"], produces: ["check_result"], replayPolicy: "safe", maxAttempts: 2 },
];

test("kill/restart after Opus commits retries only flaky capture without re-launching Opus", () => {
  const { runner, run, db } = createFixture();
  const authorDigest = computeWorkStepInputDigest({ page: "/chats", baseSha: "base111", briefRev: "brief-r1" });

  // 1) Authoring turn commits headSha and records commit evidence
  const authorIntent = runner.recordIntent({
    runId: run.id,
    workId: "work-page-1",
    station: "authoring",
    stepId: "author",
    kind: "agent_turn",
    round: 1,
    inputDigest: authorDigest,
    flightId: "flt-opus-1",
    branchRef: "scout/sweep-1/page-1",
  });
  expect(authorIntent.memoized).toBe(false);
  runner.markRunning(authorIntent.step.id, { leaseGeneration: 1 });
  const commitSha = "head222";
  const commitDigest = computeWorkStepInputDigest(commitSha);
  runner.markCompleted(authorIntent.step.id, {
    headSha: commitSha,
    result: { commitSha },
    evidence: [{ kind: "commit", ref: `git:${commitSha}`, sha256: commitDigest }],
  });

  // Confirm backing durable_actions row and checkpoint were committed
  const actionRow = db.query("SELECT state FROM durable_actions WHERE id = ?1").get(authorIntent.step.actionId) as { state: string };
  expect(actionRow.state).toBe("completed");

  // 2) Capture starts on headSha, then runtime crashes mid-capture
  const captureDigest = computeWorkStepInputDigest({ headSha: commitSha, captureSettings: "1440x900" });
  const checkDigest = computeWorkStepInputDigest({ headSha: commitSha, cmd: "bun run check" });
  const captureIntent = runner.recordIntent({
    runId: run.id,
    workId: "work-page-1",
    station: "verifying",
    stepId: "capture",
    kind: "capture",
    round: 1,
    inputDigest: captureDigest,
  });
  runner.markRunning(captureIntent.step.id, { leaseGeneration: 2 });

  // 3) Simulated runtime restart -> reconcileOnBoot marks safe capture interrupted
  const reconciled = runner.reconcileOnBoot(run.id);
  expect(reconciled.safeMarkedForRetry.map((s) => s.stepId)).toEqual(["capture"]);
  expect(reconciled.adopted).toEqual([]);
  expect(reconciled.interrupted).toEqual([]);

  // 4) Planner skips memoized `author` and schedules ONLY `capture` (retry) + `check`
  const plan = planStationSteps({
    steps: VERIFYING_STEPS,
    existing: runner.listSteps({ workId: "work-page-1", round: 1 }),
    inputDigests: { author: authorDigest, capture: captureDigest, check: checkDigest },
  });
  expect(plan.completed.map((s) => s.stepId)).toEqual(["author"]);
  expect(plan.runnable.map((r) => ({ id: r.step.id, retryOf: r.retryOfStepId }))).toEqual([
    { id: "capture", retryOf: captureIntent.step.id },
    { id: "check", retryOf: null },
  ]);

  // Recording intent for `author` again returns memoized: true (never launches Opus twice)
  const repeatAuthor = runner.recordIntent({
    runId: run.id,
    workId: "work-page-1",
    station: "authoring",
    stepId: "author",
    kind: "agent_turn",
    round: 1,
    inputDigest: authorDigest,
  });
  expect(repeatAuthor.memoized).toBe(true);
  expect(repeatAuthor.step.attempts).toBe(1);

  // Retrying `capture` increments attempts to 2 and completes cleanly
  const retryCapture = runner.recordIntent({
    runId: run.id,
    workId: "work-page-1",
    station: "verifying",
    stepId: "capture",
    kind: "capture",
    round: 1,
    inputDigest: captureDigest,
  });
  expect(retryCapture.memoized).toBe(false);
  expect(retryCapture.step.attempts).toBe(2);
  runner.markCompleted(retryCapture.step.id, {
    headSha: commitSha,
    evidence: [{ kind: "screenshot.after", ref: "blobs/r1-after.png", sha256: computeWorkStepInputDigest("png-r1") }],
  });
});

test("reconcileOnBoot adopts landed reconcile_only commits or marks unknown ones interrupted without blind rerun", () => {
  const { runner, run } = createFixture();
  const d1 = computeWorkStepInputDigest("page-a");
  const d2 = computeWorkStepInputDigest("page-b");

  const s1 = runner.recordIntent({ runId: run.id, workId: "work-a", station: "authoring", stepId: "author", kind: "agent_turn", round: 1, inputDigest: d1, flightId: "flt-a" });
  runner.markRunning(s1.step.id);

  const s2 = runner.recordIntent({ runId: run.id, workId: "work-b", station: "authoring", stepId: "author", kind: "agent_turn", round: 1, inputDigest: d2, flightId: "flt-b" });
  runner.markRunning(s2.step.id);

  const boot = runner.reconcileOnBoot(run.id, (step) => {
    if (step.flightId === "flt-a") {
      return {
        action: "adopt",
        headSha: "adopted999",
        evidence: [{ kind: "commit", ref: "git:adopted999", sha256: computeWorkStepInputDigest("adopted999") }],
      };
    }
    return { action: "interrupt", reason: "Flight flt-b vanished before committing." };
  });

  expect(boot.adopted.map((s) => s.headSha)).toEqual(["adopted999"]);
  expect(boot.interrupted.map((s) => s.workId)).toEqual(["work-b"]);

  // Attempting to automatically retry reconcile_only step `work-b` throws fail-closed
  expect(() => runner.recordIntent({
    runId: run.id,
    workId: "work-b",
    station: "authoring",
    stepId: "author",
    kind: "agent_turn",
    round: 1,
    inputDigest: d2,
  })).toThrow(/reconcile_only/);
});

test("CAS round approvals reject stale round-1 approvals after revision and publish run-level direction on round-2 approval", () => {
  const { runner, run } = createFixture();
  const r1ShotDigest = computeWorkStepInputDigest("after-r1.png");
  const r2ShotDigest = computeWorkStepInputDigest("after-r2.png");
  const directionDigest = computeWorkStepInputDigest("approved-direction-v2");

  // Round 1 proof lands
  runner.runs.recordEvidence({
    runId: run.id,
    workId: "work-page-1",
    round: 1,
    kind: "screenshot.after",
    ref: "blobs/page-1/r1/after.png",
    sha256: r1ShotDigest,
  });

  // Operator requests revision on round 1 -> supersedes round 1 and advances to round 2
  const rev = runner.decideRoundApproval({
    runId: run.id,
    workId: "work-page-1",
    round: 1,
    proofKind: "screenshot.after",
    expectedProofSha256: r1ShotDigest,
    verdict: "request_revision",
    decidedBy: "operator",
    note: "Tighten header spacing and reduce badge contrast.",
  });
  expect(rev.status).toBe("revision_requested");
  if (rev.status === "revision_requested") {
    expect(rev.nextRound).toBe(2);
    expect(rev.supersededCount).toBe(2); // screenshot.after + critique recorded on round 1
  }

  // Round 2 proof lands + operator_gate step opens
  runner.runs.recordEvidence({
    runId: run.id,
    workId: "work-page-1",
    round: 2,
    kind: "screenshot.after",
    ref: "blobs/page-1/r2/after.png",
    sha256: r2ShotDigest,
  });
  const gateStep = runner.recordIntent({
    runId: run.id,
    workId: "work-page-1",
    station: "review",
    stepId: "approve",
    kind: "operator_gate",
    round: 2,
    inputDigest: r2ShotDigest,
  });

  // Clicking the OLD round-1 approval card MUST fail closed as stale and NOT publish direction
  const stale = runner.decideRoundApproval({
    runId: run.id,
    workId: "work-page-1",
    round: 1,
    proofKind: "screenshot.after",
    expectedProofSha256: r1ShotDigest,
    verdict: "approve",
    decidedBy: "operator",
    publishDirection: { ref: "blobs/stale-direction.md", sha256: directionDigest },
  });
  expect(stale.status).toBe("stale");
  expect(runner.runs.listEvidence({ runId: run.id, workId: null, kind: "direction" })).toEqual([]);

  // Approving round 2 with matching digest succeeds atomically, completes gate step, and writes run-level direction
  const approved = runner.decideRoundApproval({
    runId: run.id,
    workId: "work-page-1",
    round: 2,
    proofKind: "screenshot.after",
    expectedProofSha256: r2ShotDigest,
    verdict: "approve",
    decidedBy: "operator",
    publishDirection: { ref: "blobs/direction-r2.md", sha256: directionDigest },
    gateStepRowId: gateStep.step.id,
  });
  expect(approved.status).toBe("approved");
  if (approved.status === "approved") {
    expect(approved.round).toBe(2);
    expect(approved.direction?.workId).toBeNull();
    expect(approved.direction?.sha256).toBe(directionDigest);
  }
  expect(runner.getStep(gateStep.step.id)?.state).toBe("completed");
  expect(runner.runs.listEvidence({ runId: run.id, workId: null, kind: "direction" })).toHaveLength(1);

  // Double-clicking round 2 approve also returns stale
  const dup = runner.decideRoundApproval({
    runId: run.id,
    workId: "work-page-1",
    round: 2,
    proofKind: "screenshot.after",
    expectedProofSha256: r2ShotDigest,
    verdict: "approve",
    decidedBy: "operator",
  });
  expect(dup.status).toBe("stale");

  // Requesting revision on an already-approved round MUST fail closed as stale (never reversing approval)
  const lateRevision = runner.decideRoundApproval({
    runId: run.id,
    workId: "work-page-1",
    round: 2,
    proofKind: "screenshot.after",
    expectedProofSha256: r2ShotDigest,
    verdict: "request_revision",
    decidedBy: "operator",
    note: "Late click after approval",
  });
  expect(lateRevision.status).toBe("stale");
  // Round-2 screenshot and approval remain unsuperseded
  expect(runner.runs.listEvidence({ runId: run.id, workId: "work-page-1", round: 2, kind: "approval" })).toHaveLength(1);
  expect(runner.runs.listEvidence({ runId: run.id, workId: "work-page-1", round: 2, kind: "screenshot.after" })).toHaveLength(1);
});

test("isolates step memoization per run_id and allows only one concurrent worker to claim intent -> running", () => {
  const { runner } = createFixture();
  const run1 = runner.runs.createRun({
    id: "run-a",
    lifecycleId: "scout.design-sweep",
    lifecycleVersion: 1,
    lifecycleHash: "hash-a",
    rootWorkId: "work-root-a",
  });
  const run2 = runner.runs.createRun({
    id: "run-b",
    lifecycleId: "scout.design-sweep",
    lifecycleVersion: 1,
    lifecycleHash: "hash-a",
    rootWorkId: "work-root-b",
  });
  const digest = computeWorkStepInputDigest({ page: "/chats", brief: "v1" });

  // Run 1 completes author step for work-page-1
  const r1Intent = runner.recordIntent({
    runId: run1.id,
    workId: "work-page-1",
    station: "authoring",
    stepId: "author",
    kind: "agent_turn",
    round: 1,
    inputDigest: digest,
  });
  const claim1 = runner.claimRunning(r1Intent.step.id);
  const claim2 = runner.claimRunning(r1Intent.step.id);
  expect(claim1.claimed).toBe(true);
  expect(claim2.claimed).toBe(false);
  runner.markCompleted(r1Intent.step.id, { headSha: "sha-run1", expectedAttempt: claim1.step.attempts });

  // Run 2 with the SAME workId and inputDigest MUST NOT reuse run 1's memoized step!
  const r2Intent = runner.recordIntent({
    runId: run2.id,
    workId: "work-page-1",
    station: "authoring",
    stepId: "author",
    kind: "agent_turn",
    round: 1,
    inputDigest: digest,
  });
  expect(r2Intent.memoized).toBe(false);
  expect(r2Intent.step.runId).toBe(run2.id);
  expect(r2Intent.step.id).not.toBe(r1Intent.step.id);

  // Same stepId in a different station MUST NOT collide with authoring's memoized step.
  const otherStation = runner.recordIntent({
    runId: run1.id,
    workId: "work-page-1",
    station: "integrating",
    stepId: "author",
    kind: "integrate",
    round: 1,
    inputDigest: digest,
  });
  expect(otherStation.memoized).toBe(false);
  expect(otherStation.step.station).toBe("integrating");

  // Interrupted reconcile_only step can be adopted later via adoptInterrupted or includeInterrupted boot sweep.
  runner.claimRunning(otherStation.step.id);
  runner.markInterrupted(otherStation.step.id, "Lost lease right after commit landed.");
  const adopted = runner.adoptInterrupted(otherStation.step.id, { headSha: "sha-landed" });
  expect(adopted.step.state).toBe("completed");
  expect(adopted.step.headSha).toBe("sha-landed");

  // Paused or cancelled runs refuse new step intents.
  runner.runs.setRunState(run2.id, "cancelled");
  expect(() => runner.recordIntent({
    runId: run2.id,
    workId: "work-page-2",
    station: "authoring",
    stepId: "author",
    kind: "agent_turn",
    round: 1,
    inputDigest: digest,
  })).toThrow(/cancelled/);
});
