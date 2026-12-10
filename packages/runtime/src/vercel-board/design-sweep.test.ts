import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { CONTROL_PLANE_SQLITE_SCHEMA } from "../schema.js";
import { HostResourceLeaseError } from "../host-resource-leases.js";
import { computeWorkStepInputDigest } from "../work-step-runner.js";
import { DesignSweepCoordinator } from "./design-sweep.js";
import { VERCEL_BOARD_SQLITE_SCHEMA } from "./schema.js";

function createTestDatabase(): Database {
  const db = new Database(":memory:");
  db.exec(CONTROL_PLANE_SQLITE_SCHEMA);
  db.exec(VERCEL_BOARD_SQLITE_SCHEMA);
  return db;
}

const digest = (label: string) => computeWorkStepInputDigest({ label });

function listOutboxRows(db: Database, connectionId: string) {
  return db
    .query<{ client_id: string; lane: string; kind: string; request: string; state: string }>(
      "SELECT client_id, lane, kind, request, state FROM vercel_board_outbox WHERE connection_id = ?1 ORDER BY rowid ASC",
    )
    .all(connectionId)
    .map((row) => ({
      clientId: row.client_id,
      lane: row.lane,
      kind: row.kind,
      state: row.state,
      request: JSON.parse(row.request) as {
        channel: string;
        tasks: Array<{ key?: string; text: string; labels?: Record<string, string>; for?: string }>;
        follow?: { planId: string; channel: string; lead: string | null };
      },
    }));
}

describe("DesignSweepCoordinator (end-to-end ship test)", () => {
  test("survives mid-capture crash without re-running author, blocks stale round-1 approval, fans out siblings atomically, serializes capture and integration", async () => {
    const db = createTestDatabase();
    let clock = 10_000;
    const now = () => (clock += 100);

    const coordinator = new DesignSweepCoordinator({ database: db, now, bootId: "boot-1" });
    const connectionId = "vb-local";
    const captureSettingsHash = digest("viewport-1440x900-dark");

    // 1. Start a 3-page sweep: /chats is the representative page; /home and /ops wait behind calibration.
    const started = coordinator.startSweep({
      runId: "sweep-001",
      connectionId,
      channel: "design",
      rootWorkId: "work-sweep-root",
      repoRoot: "/repo/app",
      baseSha: "base0001",
      brief: "Tighten visual rhythm, unify typography scale, and align card borders.",
      briefRev: "brief-v1",
      captureSettingsHash,
      representativePage: "/chats",
      role: "designer",
      lead: "coordinator",
      pages: [
        {
          pageKey: "/chats",
          workId: "work-chats",
          route: "/chats",
          beforeScreenshotRef: "evidence/chats-before.png",
          beforeScreenshotSha256: digest("chats-before.png"),
        },
        {
          pageKey: "/home",
          workId: "work-home",
          route: "/home",
          beforeScreenshotRef: "evidence/home-before.png",
          beforeScreenshotSha256: digest("home-before.png"),
        },
        {
          pageKey: "/ops",
          workId: "work-ops",
          route: "/ops",
          beforeScreenshotRef: "evidence/ops-before.png",
          beforeScreenshotSha256: digest("ops-before.png"),
        },
      ],
    });

    expect(started.run.lifecycleId).toBe("scout.design-sweep");
    expect(started.beforeEvidence).toHaveLength(3);

    // Only the representative page (/chats) round-1 task is enqueued in vercel_board_outbox.
    const outboxAfterStart = listOutboxRows(db, connectionId);
    expect(outboxAfterStart).toHaveLength(1);
    expect(outboxAfterStart[0]!.kind).toBe("plan");
    expect(outboxAfterStart[0]!.request.tasks).toHaveLength(1);
    expect(outboxAfterStart[0]!.request.tasks[0]!.labels).toMatchObject({
      "scout.run": "sweep-001",
      "scout.page": "/chats",
      "scout.round": "1",
      "scout.sweep.role": "representative",
      "scout.role": "designer",
    });

    // 2. Round 1 on /chats: Opus authors and commits headSha1.
    const r1AuthorDigest = computeWorkStepInputDigest({ baseSha: "base0001", briefRev: "brief-v1", page: "/chats" });
    let opusCalls = 0;
    const authorResult = await coordinator.executeLeasedStep({
      runId: "sweep-001",
      pageKey: "/chats",
      station: "authoring",
      stepId: "author",
      round: 1,
      inputDigest: r1AuthorDigest,
      execute: async () => {
        opusCalls += 1;
        return {
          headSha: "head-chats-r1",
          branchRef: "feat/chats-r1",
          flightId: "flt-opus-chats-r1",
          evidence: [
            { kind: "commit", ref: "head-chats-r1", sha256: digest("head-chats-r1") },
          ],
        };
      },
    });
    expect(authorResult.status).toBe("completed");
    expect(opusCalls).toBe(1);

    // 3. Round 1 capture starts (`running`) and then the runtime crashes before capture completes.
    const r1CaptureDigest = computeWorkStepInputDigest({ headSha: "head-chats-r1", captureSettingsHash });
    const r1CheckDigest = computeWorkStepInputDigest({ headSha: "head-chats-r1", captureDigest: r1CaptureDigest });
    const crashedCaptureIntent = coordinator.stepRunner.recordIntent({
      runId: "sweep-001",
      connectionId,
      workId: "work-chats",
      station: "verifying",
      stepId: "capture",
      kind: "capture",
      round: 1,
      inputDigest: r1CaptureDigest,
      replayPolicy: "safe",
      maxAttempts: 3,
    });
    coordinator.stepRunner.markRunning(crashedCaptureIntent.step.id);

    // Simulate runtime restart with a new coordinator and bootId.
    const restarted = new DesignSweepCoordinator({ database: db, now, bootId: "boot-2" });
    const reconciled = restarted.reconcileOnBoot("sweep-001");
    expect(reconciled.safeMarkedForRetry.map((step) => step.stepId)).toEqual(["capture"]);

    // Authoring station is already memoized; re-invoking author must NOT run Opus again.
    const authorPlanAfterRestart = restarted.planPageStation({
      runId: "sweep-001",
      pageKey: "/chats",
      station: "authoring",
      round: 1,
      inputDigests: { author: r1AuthorDigest },
    });
    expect(authorPlanAfterRestart.runnable).toHaveLength(0);
    expect(authorPlanAfterRestart.completed.map((step) => step.stepId)).toEqual(["author"]);

    const memoizedAuthor = await restarted.executeLeasedStep({
      runId: "sweep-001",
      pageKey: "/chats",
      station: "authoring",
      stepId: "author",
      round: 1,
      inputDigest: r1AuthorDigest,
      execute: async () => {
        opusCalls += 1;
        throw new Error("Author must never re-run after memoized commit.");
      },
    });
    expect(memoizedAuthor.status).toBe("memoized");
    expect(opusCalls).toBe(1);

    // Verifying station retries ONLY `capture` (while `check` waits on `capture`).
    const verifyPlan = restarted.planPageStation({
      runId: "sweep-001",
      pageKey: "/chats",
      station: "verifying",
      round: 1,
      inputDigests: { capture: r1CaptureDigest, check: r1CheckDigest },
    });
    expect(verifyPlan.runnable.map((entry) => entry.step.id)).toEqual(["capture"]);
    expect(verifyPlan.waiting.map((entry) => entry.stepId)).toEqual(["check"]);

    const r1AfterSha = digest("chats-r1-after.png");
    const captureR1 = await restarted.executeLeasedStep({
      runId: "sweep-001",
      pageKey: "/chats",
      station: "verifying",
      stepId: "capture",
      round: 1,
      inputDigest: r1CaptureDigest,
      resources: [
        { resource: "capture:screen", slot: "default" },
        { resource: "port:devserver", slot: "43122" },
      ],
      execute: async ({ grants }) => {
        // Leases acquired in canonical order (port: before capture:).
        expect(grants.map((g) => g.resource)).toEqual(["port:devserver", "capture:screen"]);
        return {
          evidence: [{ kind: "screenshot.after", ref: "evidence/chats-r1-after.png", sha256: r1AfterSha }],
        };
      },
    });
    expect(captureR1.status).toBe("completed");
    // Host resource leases are released immediately after capture, never held across review.
    expect(restarted.leases.observe({ resource: "capture:screen", slot: "default" })?.state).toBe("released");
    expect(restarted.leases.observe({ resource: "port:devserver", slot: "43122" })?.state).toBe("released");

    // 4. Operator requests revision on round 1 -> supersedes round 1 and enqueues fresh round-2 Board task atomically.
    const revision = restarted.requestRevision({
      runId: "sweep-001",
      pageKey: "/chats",
      round: 1,
      expectedProofSha256: r1AfterSha,
      decidedBy: "operator",
      note: "Increase header breathing room and soften sidebar divider contrast.",
    });
    expect(revision.status).toBe("revision_requested");
    if (revision.status !== "revision_requested") throw new Error("expected revision_requested");
    expect(revision.nextRound).toBe(2);

    const outboxAfterRevision = listOutboxRows(db, connectionId);
    expect(outboxAfterRevision).toHaveLength(2);
    expect(outboxAfterRevision[1]!.request.tasks).toHaveLength(1);
    expect(outboxAfterRevision[1]!.request.tasks[0]!.labels).toMatchObject({
      "scout.page": "/chats",
      "scout.round": "2",
      "scout.supersedes_round": "1",
      "scout.sweep.role": "representative",
    });
    expect(outboxAfterRevision[1]!.request.tasks[0]!.text).toContain("Increase header breathing room");

    // 5. Round 2 on /chats commits headSha2 and captures r2-after.png.
    const r2AuthorDigest = computeWorkStepInputDigest({ baseSha: "base0001", round: 2, critique: revision.critique.id });
    await restarted.executeLeasedStep({
      runId: "sweep-001",
      pageKey: "/chats",
      station: "authoring",
      stepId: "author",
      round: 2,
      inputDigest: r2AuthorDigest,
      execute: async () => ({
        headSha: "head-chats-r2",
        branchRef: "feat/chats-r2",
        evidence: [{ kind: "commit", ref: "head-chats-r2", sha256: digest("head-chats-r2") }],
      }),
    });

    const r2AfterSha = digest("chats-r2-after.png");
    await restarted.executeLeasedStep({
      runId: "sweep-001",
      pageKey: "/chats",
      station: "verifying",
      stepId: "capture",
      round: 2,
      inputDigest: computeWorkStepInputDigest({ headSha: "head-chats-r2", captureSettingsHash }),
      resources: [
        { resource: "port:devserver", slot: "43122" },
        { resource: "capture:screen", slot: "default" },
      ],
      execute: async () => ({
        evidence: [{ kind: "screenshot.after", ref: "evidence/chats-r2-after.png", sha256: r2AfterSha }],
      }),
    });

    // 6. Stale approval attack: clicking the old round-1 approval card fails closed with zero side effects.
    const staleApproval = restarted.approveRound({
      runId: "sweep-001",
      pageKey: "/chats",
      round: 1,
      expectedProofSha256: r1AfterSha,
      decidedBy: "operator",
      direction: {
        ref: "direction/stale.md",
        sha256: digest("direction-stale"),
      },
    });
    expect(staleApproval.status).toBe("stale");
    expect(listOutboxRows(db, connectionId)).toHaveLength(2);
    expect(restarted.runs.listEvidence({ runId: "sweep-001", workId: null, kind: "direction" })).toHaveLength(0);

    // 7. Approve round 2 -> publishes run-level direction and atomically enqueues sibling /home + /ops tasks.
    const directionSha = digest("direction-v1-chats-r2");
    const approved = restarted.approveRound({
      runId: "sweep-001",
      pageKey: "/chats",
      round: 2,
      expectedProofSha256: r2AfterSha,
      decidedBy: "operator",
      note: "Looks crisp. Apply this palette and spacing across sibling pages.",
      direction: {
        ref: "direction/sweep-001-r2.md",
        sha256: directionSha,
        summary: "Soft hairline borders, 16px card gutter, muted slate secondary text.",
      },
    });
    expect(approved.status).toBe("approved");
    if (approved.status !== "approved") throw new Error("expected approved");
    expect(approved.calibrationOpened).toBe(true);
    expect(approved.direction?.ref).toBe("direction/sweep-001-r2.md");
    expect(approved.siblingOutboxRow).not.toBeNull();

    const outboxAfterCalibration = listOutboxRows(db, connectionId);
    expect(outboxAfterCalibration).toHaveLength(3);
    const siblingTasks = outboxAfterCalibration[2]!.request.tasks;
    expect(siblingTasks.map((task) => task.labels?.["scout.page"])).toEqual(["/home", "/ops"]);
    for (const task of siblingTasks) {
      expect(task.labels).toMatchObject({
        "scout.sweep.role": "sibling",
        "scout.round": "1",
        "scout.direction.ref": "direction/sweep-001-r2.md",
        "scout.direction.sha256": directionSha,
      });
    }

    // 8. Concurrent sibling capture is serialized by the fenced capture:screen lease.
    let releaseHomeCapture!: () => void;
    const homeCaptureGate = new Promise<void>((resolve) => {
      releaseHomeCapture = resolve;
    });
    const homeAfterSha = digest("home-r1-after.png");
    const opsAfterSha = digest("ops-r1-after.png");

    await restarted.executeLeasedStep({
      runId: "sweep-001",
      pageKey: "/home",
      station: "authoring",
      stepId: "author",
      round: 1,
      inputDigest: digest("home-author-r1"),
      execute: async () => ({
        headSha: "head-home-r1",
        branchRef: "feat/home-r1",
        evidence: [{ kind: "commit", ref: "head-home-r1", sha256: digest("head-home-r1") }],
      }),
    });
    await restarted.executeLeasedStep({
      runId: "sweep-001",
      pageKey: "/ops",
      station: "authoring",
      stepId: "author",
      round: 1,
      inputDigest: digest("ops-author-r1"),
      execute: async () => ({
        headSha: "head-ops-r1",
        branchRef: "feat/ops-r1",
        evidence: [{ kind: "commit", ref: "head-ops-r1", sha256: digest("head-ops-r1") }],
      }),
    });

    const homeCapturePromise = restarted.executeLeasedStep({
      runId: "sweep-001",
      pageKey: "/home",
      station: "verifying",
      stepId: "capture",
      round: 1,
      inputDigest: digest("home-capture-r1"),
      resources: [
        { resource: "port:devserver", slot: "43122" },
        { resource: "capture:screen", slot: "default" },
      ],
      execute: async () => {
        await homeCaptureGate;
        return {
          evidence: [{ kind: "screenshot.after", ref: "evidence/home-r1-after.png", sha256: homeAfterSha }],
        };
      },
    });

    // While /home holds capture:screen, /ops fails fast with resource_busy (without burning an attempt).
    let opsContentionError: unknown = null;
    try {
      await restarted.executeLeasedStep({
        runId: "sweep-001",
        pageKey: "/ops",
        station: "verifying",
        stepId: "capture",
        round: 1,
        inputDigest: digest("ops-capture-r1"),
        resources: [
          { resource: "port:devserver", slot: "43122" },
          { resource: "capture:screen", slot: "default" },
        ],
        execute: async () => ({
          evidence: [{ kind: "screenshot.after", ref: "evidence/ops-r1-after.png", sha256: opsAfterSha }],
        }),
      });
    } catch (error) {
      opsContentionError = error;
    }
    expect(opsContentionError).toBeInstanceOf(HostResourceLeaseError);
    expect((opsContentionError as HostResourceLeaseError).code).toBe("resource_busy");

    releaseHomeCapture();
    await homeCapturePromise;

    // Now /ops acquires cleanly and completes.
    const opsCapture = await restarted.executeLeasedStep({
      runId: "sweep-001",
      pageKey: "/ops",
      station: "verifying",
      stepId: "capture",
      round: 1,
      inputDigest: digest("ops-capture-r1"),
      resources: [
        { resource: "port:devserver", slot: "43122" },
        { resource: "capture:screen", slot: "default" },
      ],
      execute: async () => ({
        evidence: [{ kind: "screenshot.after", ref: "evidence/ops-r1-after.png", sha256: opsAfterSha }],
      }),
    });
    expect(opsCapture.status).toBe("completed");

    // Approve /home and /ops (sibling approvals do NOT re-open calibration or re-enqueue siblings).
    const homeApproved = restarted.approveRound({
      runId: "sweep-001",
      pageKey: "/home",
      round: 1,
      expectedProofSha256: homeAfterSha,
      decidedBy: "operator",
    });
    const opsApproved = restarted.approveRound({
      runId: "sweep-001",
      pageKey: "/ops",
      round: 1,
      expectedProofSha256: opsAfterSha,
      decidedBy: "operator",
    });
    expect(homeApproved.status === "approved" && homeApproved.calibrationOpened).toBe(false);
    expect(opsApproved.status === "approved" && opsApproved.calibrationOpened).toBe(false);
    expect(listOutboxRows(db, connectionId)).toHaveLength(3);

    // 9. Serial integration under repo:<root>:integrate lock.
    const integratedOrder: string[] = [];
    const integrated = await restarted.integrateApproved({
      runId: "sweep-001",
      integratePage: async ({ page, commitEvidence, lease }) => {
        expect(lease.resource).toBe("repo:/repo/app:integrate");
        integratedOrder.push(`${page.pageKey}@${commitEvidence?.ref}`);
        return {
          status: "merged",
          mergeSha: `merge-${page.pageKey.slice(1)}`,
          branchRef: `main`,
        };
      },
    });
    expect(integrated.conflict).toBeNull();
    expect(integratedOrder).toEqual([
      "/chats@head-chats-r2",
      "/home@head-home-r1",
      "/ops@head-ops-r1",
    ]);
    expect(integrated.merged.map((entry) => entry.mergeSha)).toEqual([
      "merge-chats",
      "merge-home",
      "merge-ops",
    ]);
    expect(restarted.leases.observe({ resource: "repo:/repo/app:integrate", slot: "main" })?.state).toBe("released");
  });

  test("refuses integration of unapproved pages, surfaces conflicts explicitly, and bounds revision rounds", async () => {
    const db = createTestDatabase();
    let clock = 50_000;
    const coordinator = new DesignSweepCoordinator({ database: db, now: () => (clock += 100), bootId: "boot-c" });

    coordinator.startSweep({
      runId: "sweep-conflict",
      connectionId: "vb-local",
      channel: "design",
      rootWorkId: "work-root-2",
      repoRoot: "/repo/conflict",
      baseSha: "base9999",
      brief: "Audit layout spacing.",
      briefRev: "brief-v2",
      captureSettingsHash: digest("settings-2"),
      representativePage: "/a",
      pages: [
        { pageKey: "/a", workId: "work-a", route: "/a", beforeScreenshotRef: "a0.png", beforeScreenshotSha256: digest("a0") },
        { pageKey: "/b", workId: "work-b", route: "/b", beforeScreenshotRef: "b0.png", beforeScreenshotSha256: digest("b0") },
      ],
    });

    // Unapproved pages cannot integrate.
    await expect(
      coordinator.integrateApproved({
        runId: "sweep-conflict",
        integratePage: async () => ({ status: "merged", mergeSha: "x", branchRef: "main" }),
      }),
    ).rejects.toThrow(/no active approval/);

    // Approve both pages, then simulate conflict on /b.
    const aSha = digest("a1");
    const bSha = digest("b1");
    coordinator.runs.recordEvidence({ runId: "sweep-conflict", workId: "work-a", round: 1, kind: "screenshot.after", ref: "a1.png", sha256: aSha });
    coordinator.runs.recordEvidence({ runId: "sweep-conflict", workId: "work-b", round: 1, kind: "screenshot.after", ref: "b1.png", sha256: bSha });
    coordinator.approveRound({ runId: "sweep-conflict", pageKey: "/a", round: 1, expectedProofSha256: aSha, decidedBy: "operator" });
    coordinator.approveRound({ runId: "sweep-conflict", pageKey: "/b", round: 1, expectedProofSha256: bSha, decidedBy: "operator" });

    const result = await coordinator.integrateApproved({
      runId: "sweep-conflict",
      integratePage: async ({ page }) => {
        if (page.pageKey === "/b") {
          return { status: "conflict", reason: "Conflicting edits in shared layout tokens.", conflictedFiles: ["src/tokens.css"] };
        }
        return { status: "merged", mergeSha: "merge-a", branchRef: "main" };
      },
    });
    expect(result.merged).toHaveLength(1);
    expect(result.conflict).toEqual({
      pageKey: "/b",
      workId: "work-b",
      round: 1,
      reason: "Conflicting edits in shared layout tokens.",
      conflictedFiles: ["src/tokens.css"],
    });
    expect(coordinator.leases.observe({ resource: "repo:/repo/conflict:integrate", slot: "main" })?.state).toBe("released");

    // Enforces maxRounds (5 on scout.design-sweep).
    const maxHit = coordinator.requestRevision({
      runId: "sweep-conflict",
      pageKey: "/a",
      round: 5,
      expectedProofSha256: aSha,
      decidedBy: "operator",
      note: "One more tweak",
    });
    expect(maxHit).toEqual({ status: "max_rounds_exceeded", maxRounds: 5 });
  });

  test("prevents concurrent double-execution, isolates runs, blocks late revision after approval, and avoids route slug collisions", async () => {
    const db = createTestDatabase();
    let clock = 80_000;
    const coordinator = new DesignSweepCoordinator({ database: db, now: () => (clock += 100), bootId: "boot-h" });

    // Routes `/a/b` and `/a-b` share the same lossy slug but MUST NOT collide.
    coordinator.startSweep({
      runId: "sweep-hard-1",
      connectionId: "vb-local",
      channel: "design",
      rootWorkId: "work-hard-1",
      repoRoot: "/repo/hard",
      baseSha: "base1",
      brief: "Test concurrency and route encoding.",
      briefRev: "v1",
      captureSettingsHash: digest("cap-h"),
      representativePage: "/rep",
      pages: [
        { pageKey: "/rep", workId: "work-rep", route: "/rep", beforeScreenshotRef: "rep0.png", beforeScreenshotSha256: digest("rep0") },
        { pageKey: "/a/b", workId: "work-ab-slash", route: "/a/b", beforeScreenshotRef: "ab1.png", beforeScreenshotSha256: digest("ab1") },
        { pageKey: "/a-b", workId: "work-ab-dash", route: "/a-b", beforeScreenshotRef: "ab2.png", beforeScreenshotSha256: digest("ab2") },
      ],
    });

    // 1. Two concurrent executeLeasedStep calls for the same author step MUST run the callback once.
    let releaseAuthor!: () => void;
    const authorGate = new Promise<void>((resolve) => { releaseAuthor = resolve; });
    let authorCalls = 0;
    const authorDigest = digest("author-rep-r1");
    const first = coordinator.executeLeasedStep({
      runId: "sweep-hard-1",
      pageKey: "/rep",
      station: "authoring",
      stepId: "author",
      round: 1,
      inputDigest: authorDigest,
      execute: async () => {
        authorCalls += 1;
        await authorGate;
        return { headSha: "sha-rep-1" };
      },
    });
    const second = coordinator.executeLeasedStep({
      runId: "sweep-hard-1",
      pageKey: "/rep",
      station: "authoring",
      stepId: "author",
      round: 1,
      inputDigest: authorDigest,
      execute: async () => {
        authorCalls += 1;
        return { headSha: "sha-rep-dup" };
      },
    });
    releaseAuthor();
    const [res1, res2] = await Promise.all([first, second]);
    expect(authorCalls).toBe(1);
    expect([res1.status, res2.status].sort()).toEqual(["completed", "in_progress"]);

    // 2. A second run with the SAME workId and inputDigest runs its own author step (no cross-run reuse).
    coordinator.startSweep({
      runId: "sweep-hard-2",
      connectionId: "vb-local",
      channel: "design",
      rootWorkId: "work-hard-2",
      repoRoot: "/repo/hard",
      baseSha: "base1",
      brief: "Second run.",
      briefRev: "v1",
      captureSettingsHash: digest("cap-h"),
      representativePage: "/rep",
      pages: [
        { pageKey: "/rep", workId: "work-rep", route: "/rep", beforeScreenshotRef: "rep0.png", beforeScreenshotSha256: digest("rep0") },
      ],
    });
    const secondRunAuthor = await coordinator.executeLeasedStep({
      runId: "sweep-hard-2",
      pageKey: "/rep",
      station: "authoring",
      stepId: "author",
      round: 1,
      inputDigest: authorDigest,
      execute: async () => {
        authorCalls += 1;
        return { headSha: "sha-rep-run2" };
      },
    });
    expect(secondRunAuthor.status).toBe("completed");
    expect(secondRunAuthor.step.runId).toBe("sweep-hard-2");
    expect(authorCalls).toBe(2);

    // 3. Approve representative page -> siblings `/a/b` and `/a-b` get distinct Board task keys.
    const repAfterSha = digest("rep-after-r1");
    coordinator.runs.recordEvidence({
      runId: "sweep-hard-1",
      workId: "work-rep",
      round: 1,
      kind: "screenshot.after",
      ref: "rep-after.png",
      sha256: repAfterSha,
    });
    const approved = coordinator.approveRound({
      runId: "sweep-hard-1",
      pageKey: "/rep",
      round: 1,
      expectedProofSha256: repAfterSha,
      decidedBy: "operator",
    });
    expect(approved.status).toBe("approved");
    if (approved.status !== "approved") throw new Error("expected approved");
    const siblingKeys = (approved.siblingOutboxRow?.request as { tasks: Array<{ key?: string }> }).tasks.map((t) => t.key);
    expect(siblingKeys).toHaveLength(2);
    expect(new Set(siblingKeys).size).toBe(2);

    // 4. Late revision click on already-approved representative round fails closed with stale and enqueues nothing.
    const outboxBefore = listOutboxRows(db, "vb-local").length;
    const lateRev = coordinator.requestRevision({
      runId: "sweep-hard-1",
      pageKey: "/rep",
      round: 1,
      expectedProofSha256: repAfterSha,
      decidedBy: "operator",
      note: "Too late",
    });
    expect(lateRev.status).toBe("stale");
    expect(listOutboxRows(db, "vb-local")).toHaveLength(outboxBefore);

    // 5. Caller round must match active pageRounds[pageKey] (fencing out-of-band round numbers).
    await expect(
      coordinator.executeLeasedStep({
        runId: "sweep-hard-1",
        pageKey: "/rep",
        station: "verifying",
        stepId: "capture",
        round: 2,
        inputDigest: digest("out-of-band-round-2"),
        execute: async () => ({}),
      }),
    ).rejects.toThrow(/is on round 1, not round 2/);

    // 6. Cancelled or paused runs refuse new step execution and integration.
    coordinator.runs.setRunState("sweep-hard-2", "cancelled");
    await expect(
      coordinator.executeLeasedStep({
        runId: "sweep-hard-2",
        pageKey: "/rep",
        station: "verifying",
        stepId: "capture",
        round: 1,
        inputDigest: digest("cap-cancelled"),
        execute: async () => ({}),
      }),
    ).rejects.toThrow(/cancelled/);

    // 7. Reconcile-only step whose lease expires after execute finishes is marked interrupted (adoptable), not failed.
    const leaseLossDigest = digest("author-lease-loss");
    await expect(
      coordinator.executeLeasedStep({
        runId: "sweep-hard-1",
        pageKey: "/a/b",
        station: "authoring",
        stepId: "author",
        round: 1,
        inputDigest: leaseLossDigest,
        resources: [{ resource: "harness:opus", slot: "slot-1" }],
        leaseTtlMs: 1_000,
        execute: async () => {
          clock += 5_000;
          return { headSha: "sha-landed-before-expiry" };
        },
      }),
    ).rejects.toThrow(/expired/);
    const stranded = coordinator.stepRunner.findStepByDigest("sweep-hard-1", "work-ab-slash", "authoring", "author", 1, leaseLossDigest)!;
    expect(stranded.state).toBe("interrupted");
    const adopted = coordinator.stepRunner.adoptInterrupted(stranded.id, { headSha: "sha-landed-before-expiry" });
    expect(adopted.step.state).toBe("completed");
  });
});
