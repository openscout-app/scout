import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { expect, test } from "bun:test";

import { migrateControlPlaneDatabaseSchema } from "./control-plane-migrations.js";
import { WorkRunStore } from "./work-evidence.js";

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function createFixture(initialNow = 1_700_000_000_000) {
  let clock = initialNow;
  const db = new Database(":memory:");
  migrateControlPlaneDatabaseSchema(db);
  const store = new WorkRunStore(db, () => clock);
  return {
    store,
    db,
    advance(ms: number) { clock += ms; },
  };
}

test("pins lifecycle_hash and frozen inputs per run and trips deterministic max_failures circuit breaker", () => {
  const { store } = createFixture();
  const run = store.createRun({
    connectionId: "local",
    lifecycleId: "scout.design-sweep",
    lifecycleVersion: 1,
    lifecycleHash: sha256("lifecycle-v1"),
    rootWorkId: "work-sweep-1",
    baseSha: "168a83e0b",
    briefRev: "brief-r1",
    captureSettingsHash: sha256("1440x900-light-dark"),
    params: { pages: ["/chats", "/home", "/ops"] },
    maxFailures: 2,
  });

  expect(run.state).toBe("active");
  expect(run.lifecycleHash).toBe(sha256("lifecycle-v1"));
  expect(run.baseSha).toBe("168a83e0b");
  expect(run.params).toEqual({ pages: ["/chats", "/home", "/ops"] });
  expect(store.listRuns({ connectionId: "local", state: "active" })).toHaveLength(1);

  const firstFail = store.recordFailure(run.id);
  expect(firstFail.paused).toBe(false);
  expect(firstFail.run.state).toBe("active");
  expect(firstFail.run.failureCount).toBe(1);

  const secondFail = store.recordFailure(run.id);
  expect(secondFail.paused).toBe(true);
  expect(secondFail.run.state).toBe("paused");
  expect(secondFail.run.failureCount).toBe(2);

  // Operator resumes run explicitly
  const resumed = store.setRunState(run.id, "active");
  expect(resumed.state).toBe("active");
});

test("records run-level direction evidence, supersedes rounds on revision, and fences CAS digest verification", () => {
  const { store, advance } = createFixture();
  const run = store.createRun({
    lifecycleId: "scout.design-sweep",
    lifecycleVersion: 1,
    lifecycleHash: sha256("lifecycle-v1"),
    rootWorkId: "work-sweep-2",
  });

  const beforeDigest = sha256("before-png-bytes");
  const afterR1Digest = sha256("after-round-1-bytes");
  const afterR2Digest = sha256("after-round-2-bytes");
  const directionDigest = sha256("approved-direction-notes");

  store.recordEvidence({
    runId: run.id,
    workId: "work-page-1",
    round: 1,
    kind: "screenshot.before",
    ref: "blobs/run-2/page-1/before.png",
    sha256: beforeDigest,
  });
  const afterR1 = store.recordEvidence({
    runId: run.id,
    workId: "work-page-1",
    round: 1,
    kind: "screenshot.after",
    ref: "blobs/run-2/page-1/r1-after.png",
    sha256: afterR1Digest,
    producedByStepId: "step-capture-r1",
  });

  // CAS digest matches active round 1 proof
  expect(store.verifyActiveEvidenceDigest({
    runId: run.id,
    workId: "work-page-1",
    round: 1,
    kind: "screenshot.after",
    expectedSha256: afterR1Digest,
  })?.id).toBe(afterR1.id);

  // Operator requests revision -> supersede round 1 and record round 2 proof
  advance(1_000);
  const supersededCount = store.supersedeRound(run.id, "work-page-1", 1, "revision:round-2");
  expect(supersededCount).toBe(2);

  // Old round-1 approval digest now fails CAS verification
  expect(store.verifyActiveEvidenceDigest({
    runId: run.id,
    workId: "work-page-1",
    round: 1,
    kind: "screenshot.after",
    expectedSha256: afterR1Digest,
  })).toBeNull();

  const afterR2 = store.recordEvidence({
    runId: run.id,
    workId: "work-page-1",
    round: 2,
    kind: "screenshot.after",
    ref: "blobs/run-2/page-1/r2-after.png",
    sha256: afterR2Digest,
    producedByStepId: "step-capture-r2",
  });
  expect(store.verifyActiveEvidenceDigest({
    runId: run.id,
    workId: "work-page-1",
    round: 2,
    kind: "screenshot.after",
    expectedSha256: afterR2Digest,
  })?.id).toBe(afterR2.id);

  // Run-level approved direction evidence is queryable with workId: null for sibling items
  const direction = store.recordEvidence({
    runId: run.id,
    workId: null,
    round: 2,
    kind: "direction",
    ref: "blobs/run-2/direction.md",
    sha256: directionDigest,
    metadata: { approvedFromWorkId: "work-page-1", approvedRound: 2 },
  });
  const activeRunDirection = store.listEvidence({ runId: run.id, workId: null, kind: "direction" });
  expect(activeRunDirection.map((e) => e.id)).toEqual([direction.id]);

  // History stays inspectable when includeSuperseded is true
  const allPage1 = store.listEvidence({ runId: run.id, workId: "work-page-1", includeSuperseded: true });
  expect(allPage1).toHaveLength(3);
  expect(allPage1.filter((e) => e.supersededBy === "revision:round-2")).toHaveLength(2);
});

test("rejects malformed evidence kinds and non-sha256 digests fail-closed", () => {
  const { store } = createFixture();
  const run = store.createRun({
    lifecycleId: "scout.default",
    lifecycleVersion: 1,
    lifecycleHash: sha256("default"),
    rootWorkId: "work-root",
  });

  expect(() => store.recordEvidence({
    runId: run.id,
    workId: "work-1",
    kind: "INVALID KIND!",
    ref: "blobs/x.png",
    sha256: sha256("ok"),
  })).toThrow(/Invalid evidence kind/);

  expect(() => store.recordEvidence({
    runId: run.id,
    workId: "work-1",
    kind: "screenshot.after",
    ref: "blobs/x.png",
    sha256: "not-a-sha256",
  })).toThrow(/sha256/);
});
