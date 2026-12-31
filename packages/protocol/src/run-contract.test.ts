import { required } from "../tests/required.js";
import { describe, expect, test } from "bun:test";

import { CHECKPOINT_SCHEMA, type ScoutCheckpoint } from "./checkpoint.js";
import { validateCollaborationRecord, type WorkItemRecord } from "./collaboration.js";
import {
  RUN_BUDGET_DEFAULTS,
  RUN_CONTRACT_SCHEMA,
  evaluateCheckProbe,
  evaluateRunStop,
  hasRunDelta,
  listRunDoneRefusals,
  nextZeroDeltaTurns,
  runContractProbeKey,
  validateRunContract,
  type RunContract,
  type RunContractProbe,
  type RunObservedState,
} from "./run-contract.js";

const HEAD = "049929c7a1b2c3d4e5f60718293a4b5c6d7e8f90";
const OTHER = "111122223333444455556666777788889999aaaa";
const NOW = 1_800_000_000_000;

const CHECK_PROBE: RunContractProbe = { kind: "check", command: "bun test" };
const PR_PROBE: RunContractProbe = { kind: "gh-pr", repo: "example/project", pr: 12 };
const PR_KEY = runContractProbeKey(PR_PROBE);

function makeContract(overrides: Partial<RunContract> = {}): RunContract {
  return {
    schema: RUN_CONTRACT_SCHEMA,
    doneWhen: [CHECK_PROBE, PR_PROBE],
    acceptance: { by: "operator", required: true },
    writer: { ownerId: "agent-worker", worktree: "project/feat-example", branch: "feat-example" },
    mode: "work",
    budgets: {
      deadlineAt: NOW + 86_400_000,
      maxTurns: 20,
      maxZeroDeltaTurns: 2,
      maxRetriesPerFailure: 3,
      operatorPostsPerDay: 1,
    },
    ...overrides,
  };
}

function makeCheckpoint(
  checks: Array<{ command: string; exitCode: number; revision: string | null; cwd?: string }>,
): ScoutCheckpoint {
  return {
    schema: CHECKPOINT_SCHEMA,
    createdAt: NOW - 1000,
    subject: {
      vcs: "git",
      objectFormat: "sha1",
      head: HEAD,
      base: null,
      remotes: [],
      branch: "feat-example",
      dirty: false,
    },
    checks: checks.map((check) => ({
      command: check.command,
      cwd: check.cwd ?? ".",
      exitCode: check.exitCode,
      revision: check.revision,
      evidence: "observed" as const,
      durationMs: 10,
    })),
    assets: [],
    source: null,
    note: null,
    missing: ["base_unknown"],
  };
}

const GREEN_CHECKPOINT = makeCheckpoint([{ command: "bun test", exitCode: 0, revision: HEAD }]);
const RED_CHECKPOINT = makeCheckpoint([{ command: "bun test", exitCode: 1, revision: HEAD }]);

/** All probes green, nothing spent, acceptance pending. */
function makeObserved(overrides: Partial<RunObservedState> = {}): RunObservedState {
  return {
    now: NOW,
    acceptanceState: "pending",
    probeResults: { [PR_KEY]: { state: "succeeded", digest: "pr:merged" } },
    checkpoint: GREEN_CHECKPOINT,
    turns: 3,
    zeroDeltaTurns: 0,
    retriesByDigest: {},
    ...overrides,
  };
}

function makeWorkItem(overrides: Partial<WorkItemRecord> = {}): WorkItemRecord {
  return {
    id: "work-1",
    kind: "work_item",
    title: "Move the session route",
    createdById: "operator",
    requestedById: "operator",
    ownerId: "agent-worker",
    nextMoveOwnerId: "agent-worker",
    state: "working",
    acceptanceState: "pending",
    createdAt: NOW - 5000,
    updatedAt: NOW,
    ...overrides,
  };
}

describe("run contract validation", () => {
  test("accepts a contract and returns a normalized copy", () => {
    const res = validateRunContract(makeContract(), { requestedById: "operator" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.contract).toEqual(makeContract());
  });

  test("fills budget defaults", () => {
    const res = validateRunContract({
      ...makeContract(),
      budgets: { deadlineAt: NOW + 1000, maxTurns: 5 },
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.contract.budgets).toEqual({ deadlineAt: NOW + 1000, maxTurns: 5, ...RUN_BUDGET_DEFAULTS });
    expect(RUN_BUDGET_DEFAULTS).toEqual({ maxZeroDeltaTurns: 2, maxRetriesPerFailure: 3, operatorPostsPerDay: 1 });
  });

  test("accepts every existing tracker probe kind and the check probe", () => {
    const res = validateRunContract(
      makeContract({
        doneWhen: [
          { kind: "check", command: "bun run check", cwd: "packages/protocol" },
          { kind: "gh-run", repo: "example/project", workflow: "ci", branch: "main" },
          { kind: "gh-pr", repo: "example/project", pr: 3 },
          { kind: "npm", package: "@example/pkg", version: "1.2.3" },
          { kind: "http", url: "https://example.com/health", expectStatus: 200 },
        ],
      }),
    );
    expect(res.ok).toBe(true);
  });

  const failing: Array<[string, unknown, string]> = [
    ["non-object", null, "run contract must be a JSON object"],
    ["wrong schema", { ...makeContract(), schema: "x" }, "schema must be scout.run-contract/v1"],
    ["unknown field", { ...makeContract(), loop: true }, "unexpected run contract field: loop"],
    ["empty doneWhen", makeContract({ doneWhen: [] }), "doneWhen must name at least one probe"],
    ["duplicate probe", makeContract({ doneWhen: [CHECK_PROBE, CHECK_PROBE] }), "doneWhen[1] duplicates"],
    [
      "prose completion criterion",
      { ...makeContract(), doneWhen: [{ kind: "prose", text: "looks done" }] },
      "doneWhen[0].kind must be one of",
    ],
    [
      "check without command",
      { ...makeContract(), doneWhen: [{ kind: "check", command: "" }] },
      "doneWhen[0].command must be",
    ],
    [
      "optional acceptance",
      { ...makeContract(), acceptance: { by: "operator", required: false } },
      "acceptance.required must be true",
    ],
    ["missing writer", { ...makeContract(), writer: undefined }, "writer must be an object"],
    [
      "second writer",
      { ...makeContract(), writer: { ...makeContract().writer, alsoOwnerId: "agent-helper" } },
      "unexpected writer field: alsoOwnerId",
    ],
    [
      "writer list",
      { ...makeContract(), writer: [makeContract().writer, makeContract().writer] },
      "writer must be an object",
    ],
    ["empty worktree", makeContract({ writer: { ...makeContract().writer, worktree: "" } }), "writer.worktree must be"],
    ["bad mode", { ...makeContract(), mode: "loop" }, "mode must be 'work' or 'workload'"],
    ["workload without slug", makeContract({ mode: "workload" }), "workload is required when mode is 'workload'"],
    ["missing budgets", { ...makeContract(), budgets: undefined }, "budgets must be an object"],
    [
      "missing deadline",
      { ...makeContract(), budgets: { maxTurns: 5 } },
      "budgets.deadlineAt must be a positive integer",
    ],
    [
      "zero turns",
      makeContract({ budgets: { ...makeContract().budgets, maxTurns: 0 } }),
      "budgets.maxTurns must be an integer between 1 and",
    ],
    [
      "zero zero-delta limit",
      makeContract({ budgets: { ...makeContract().budgets, maxZeroDeltaTurns: 0 } }),
      "budgets.maxZeroDeltaTurns must be a positive integer",
    ],
    [
      "zero retries",
      makeContract({ budgets: { ...makeContract().budgets, maxRetriesPerFailure: 0 } }),
      "budgets.maxRetriesPerFailure must be a positive integer",
    ],
  ];

  for (const [name, input, message] of failing) {
    test(`rejects ${name}`, () => {
      const res = validateRunContract(input);
      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.errors.some((error) => error.includes(message))).toBe(true);
    });
  }

  test("acceptance must belong to the requester", () => {
    const res = validateRunContract(makeContract({ acceptance: { by: "agent-reviewer", required: true } }), {
      requestedById: "operator",
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.errors).toEqual(["acceptance.by must be the work item's requester; a reviewer cannot accept"]);
  });

  test("workload mode with a slug is accepted", () => {
    expect(validateRunContract(makeContract({ mode: "workload", workload: "nightly-triage" })).ok).toBe(true);
  });

  test("probe keys are stable and distinguish probes", () => {
    expect(runContractProbeKey({ kind: "check", command: "bun test" })).toBe(
      runContractProbeKey({ kind: "check", command: "bun test" }),
    );
    expect(runContractProbeKey({ kind: "check", command: "bun test" })).not.toBe(
      runContractProbeKey({ kind: "check", command: "bun test", cwd: "packages/protocol" }),
    );
    expect(runContractProbeKey({ kind: "gh-pr", repo: "a/b", pr: 1 })).not.toBe(
      runContractProbeKey({ kind: "gh-pr", repo: "a/b", pr: 2 }),
    );
  });
});

describe("check probe", () => {
  const probe = { kind: "check" as const, command: "bun test" };

  test("succeeds only for exit 0 bound to HEAD", () => {
    expect(evaluateCheckProbe(probe, GREEN_CHECKPOINT).state).toBe("succeeded");
  });

  test("no checkpoint or no matching command is pending", () => {
    expect(evaluateCheckProbe(probe, null)).toEqual({ state: "pending", reason: "no_checkpoint" });
    expect(evaluateCheckProbe(probe, makeCheckpoint([{ command: "bun run lint", exitCode: 0, revision: HEAD }]))).toEqual({
      state: "pending",
      reason: "not_observed",
    });
  });

  test("a check on a dirty tree (unbound revision) does not satisfy the stop", () => {
    const res = evaluateCheckProbe(probe, makeCheckpoint([{ command: "bun test", exitCode: 0, revision: null }]));
    expect(res.state).toBe("pending");
    expect(res.reason).toBe("unbound");
    const dirty = { ...GREEN_CHECKPOINT, subject: { ...GREEN_CHECKPOINT.subject, dirty: true } };
    expect(evaluateCheckProbe(probe, dirty)).toMatchObject({ state: "pending", reason: "unbound" });
  });

  test("a check bound to another revision does not satisfy the stop", () => {
    const res = evaluateCheckProbe(probe, makeCheckpoint([{ command: "bun test", exitCode: 0, revision: OTHER }]));
    expect(res.state).toBe("pending");
  });

  test("a non-zero exit is failed, with a digest for retry counting", () => {
    const res = evaluateCheckProbe(probe, RED_CHECKPOINT);
    expect(res.state).toBe("failed");
    expect(res.reason).toBe("exit_nonzero");
    expect(typeof res.digest).toBe("string");
  });

  test("the last matching check wins in both directions", () => {
    const fixed = makeCheckpoint([
      { command: "bun test", exitCode: 1, revision: HEAD },
      { command: "bun test", exitCode: 0, revision: HEAD },
    ]);
    const broken = makeCheckpoint([
      { command: "bun test", exitCode: 0, revision: HEAD },
      { command: "bun test", exitCode: 1, revision: HEAD },
    ]);
    expect(evaluateCheckProbe(probe, fixed).state).toBe("succeeded");
    expect(evaluateCheckProbe(probe, broken).state).toBe("failed");
  });

  test("cwd must match when the probe names one", () => {
    const scoped = { kind: "check" as const, command: "bun test", cwd: "packages/protocol" };
    expect(evaluateCheckProbe(scoped, GREEN_CHECKPOINT).state).toBe("pending");
    expect(
      evaluateCheckProbe(
        scoped,
        makeCheckpoint([{ command: "bun test", exitCode: 0, revision: HEAD, cwd: "packages/protocol" }]),
      ).state,
    ).toBe("succeeded");
  });
});

describe("completion gate", () => {
  test("green probes and the requester's acceptance is done", () => {
    const decision = evaluateRunStop(
      makeContract(),
      makeObserved({ acceptanceState: "accepted", acceptedById: "operator" }),
    );
    expect(decision.act).toBe("done");
    if (decision.act !== "done") return;
    expect(decision.reason).toBe("accepted");
    expect(decision.probes.every((probe) => probe.state === "succeeded")).toBe(true);
  });

  test("a clean check on a different branch cannot satisfy the writer's contract", () => {
    const checkpoint = { ...GREEN_CHECKPOINT, subject: { ...GREEN_CHECKPOINT.subject, branch: "other" } };
    expect(listRunDoneRefusals(makeContract(), makeObserved({
      checkpoint, acceptanceState: "accepted", acceptedById: "operator",
    }))).toMatchObject([{ code: "probe_not_succeeded", state: "pending" }]);
  });

  test("green probes without acceptance is review, never done", () => {
    for (const acceptanceState of ["none", "pending", "reopened"] as const) {
      const decision = evaluateRunStop(makeContract(), makeObserved({ acceptanceState }));
      expect(decision.act).toBe("review");
      if (decision.act !== "review") return;
      expect(decision.doneRefusals).toEqual([{ code: "acceptance_not_granted", acceptanceState }]);
    }
  });

  test("acceptance without green probes is refused", () => {
    const observed = makeObserved({
      acceptanceState: "accepted",
      acceptedById: "operator",
      checkpoint: RED_CHECKPOINT,
    });
    const decision = evaluateRunStop(makeContract(), observed);
    expect(decision.act).toBe("continue");
    if (decision.act !== "continue") return;
    expect(decision.doneRefusals).toEqual([
      { code: "probe_not_succeeded", probeKey: runContractProbeKey(CHECK_PROBE), state: "failed" },
    ]);
  });

  test("acceptance with a pending remote probe is refused", () => {
    const decision = evaluateRunStop(
      makeContract(),
      makeObserved({ acceptanceState: "accepted", acceptedById: "operator", probeResults: {} }),
    );
    expect(decision.act).toBe("continue");
    expect(listRunDoneRefusals(makeContract(), makeObserved({ acceptanceState: "accepted", acceptedById: "operator", probeResults: {} }))).toEqual([
      { code: "probe_not_succeeded", probeKey: PR_KEY, state: "pending" },
    ]);
  });

  test("one red probe among green ones is enough to refuse", () => {
    const decision = evaluateRunStop(
      makeContract(),
      makeObserved({
        acceptanceState: "accepted",
        acceptedById: "operator",
        probeResults: { [PR_KEY]: { state: "failed", digest: "pr:closed" } },
      }),
    );
    expect(decision.act).not.toBe("done");
  });

  test("acceptance by anyone but the requester is refused", () => {
    for (const acceptedById of ["agent-reviewer", "agent-worker", undefined]) {
      const decision = evaluateRunStop(makeContract(), makeObserved({ acceptanceState: "accepted", acceptedById }));
      expect(decision.act).toBe("review");
      if (decision.act !== "review") return;
      expect(decision.doneRefusals).toEqual([
        { code: "accepted_by_non_requester", acceptedById: acceptedById ?? null },
      ]);
    }
  });

  test("a contract with no probes is never done", () => {
    const empty = makeContract({ doneWhen: [] });
    const decision = evaluateRunStop(empty, makeObserved({ acceptanceState: "accepted", acceptedById: "operator" }));
    expect(decision.act).toBe("continue");
  });

  test("done is reachable only through the two facts, across every combination", () => {
    for (const checkpoint of [GREEN_CHECKPOINT, RED_CHECKPOINT, null]) {
      for (const pr of ["succeeded", "failed", "pending"] as const) {
        for (const acceptanceState of ["none", "pending", "accepted", "reopened"] as const) {
          for (const acceptedById of ["operator", "agent-reviewer"]) {
            const decision = evaluateRunStop(
              makeContract(),
              makeObserved({ checkpoint, probeResults: { [PR_KEY]: { state: pr } }, acceptanceState, acceptedById }),
            );
            const expected =
              checkpoint === GREEN_CHECKPOINT &&
              pr === "succeeded" &&
              acceptanceState === "accepted" &&
              acceptedById === "operator";
            expect(decision.act === "done").toBe(expected);
          }
        }
      }
    }
  });

  test("is deterministic and does not mutate its inputs", () => {
    const contract = makeContract();
    const observed = makeObserved({ checkpoint: RED_CHECKPOINT, turns: 20 });
    const before = JSON.stringify([contract, observed]);
    const a = evaluateRunStop(contract, observed);
    const b = evaluateRunStop(contract, observed);
    expect(a).toEqual(b);
    expect(JSON.stringify([contract, observed])).toBe(before);
  });
});

describe("budget stops", () => {
  /** A run still in progress: the local check is red. */
  const working = (overrides: Partial<RunObservedState> = {}): RunObservedState =>
    makeObserved({ checkpoint: RED_CHECKPOINT, ...overrides });

  function expectStop(observed: RunObservedState, reason: string, contract: RunContract = makeContract()): void {
    const decision = evaluateRunStop(contract, observed);
    expect(decision.act).toBe("stop");
    if (decision.act !== "stop") return;
    expect(decision.reason).toBe(reason as typeof decision.reason);
    expect(decision.nextMoveOwnerId).toBe("operator");
    expect(decision.doneRefusals.length).toBeGreaterThan(0);
  }

  test("a run inside every budget continues", () => {
    expect(evaluateRunStop(makeContract(), working()).act).toBe("continue");
  });

  test("deadline: stops at the deadline, not before", () => {
    const deadlineAt = makeContract().budgets.deadlineAt;
    expect(evaluateRunStop(makeContract(), working({ now: deadlineAt - 1 })).act).toBe("continue");
    expectStop(working({ now: deadlineAt }), "deadline");
    expectStop(working({ now: deadlineAt + 1 }), "deadline");
  });

  test("turns: stops when the turn budget is spent", () => {
    expect(evaluateRunStop(makeContract(), working({ turns: 19 })).act).toBe("continue");
    expectStop(working({ turns: 20 }), "turns_spent");
    expectStop(working({ turns: 21 }), "turns_spent");
  });

  test("zero delta: stops after the configured streak", () => {
    expect(evaluateRunStop(makeContract(), working({ zeroDeltaTurns: 1 })).act).toBe("continue");
    expectStop(working({ zeroDeltaTurns: 2 }), "zero_delta");
    const patient = makeContract({ budgets: { ...makeContract().budgets, maxZeroDeltaTurns: 4 } });
    expect(evaluateRunStop(patient, working({ zeroDeltaTurns: 3 })).act).toBe("continue");
    expectStop(working({ zeroDeltaTurns: 4 }), "zero_delta", patient);
  });

  test("retries: stops when the same failure reached the cap", () => {
    const digest = required(evaluateCheckProbe({ kind: "check", command: "bun test" }, RED_CHECKPOINT).digest);
    expect(evaluateRunStop(makeContract(), working({ retriesByDigest: { [digest]: 2 } })).act).toBe("continue");
    expectStop(working({ retriesByDigest: { [digest]: 3 } }), "retries_spent");
  });

  test("retries: a different failure is a new key", () => {
    const decision = evaluateRunStop(makeContract(), working({ retriesByDigest: { "some-older-failure": 9 } }));
    expect(decision.act).toBe("continue");
  });

  test("retries: counted for remote probes by their digest, or by probe key without one", () => {
    const base = { checkpoint: GREEN_CHECKPOINT };
    expectStop(
      makeObserved({
        ...base,
        probeResults: { [PR_KEY]: { state: "failed", digest: "pr:checks-red" } },
        retriesByDigest: { "pr:checks-red": 3 },
      }),
      "retries_spent",
    );
    expectStop(
      makeObserved({
        ...base,
        probeResults: { [PR_KEY]: { state: "failed" } },
        retriesByDigest: { [PR_KEY]: 3 },
      }),
      "retries_spent",
    );
  });

  test("retries: a pending probe is not a retried failure", () => {
    const decision = evaluateRunStop(
      makeContract(),
      makeObserved({ probeResults: { [PR_KEY]: { state: "pending", digest: "pr:open" } }, retriesByDigest: { "pr:open": 9 } }),
    );
    expect(decision.act).toBe("continue");
  });

  test("stop reasons follow a fixed order when several budgets are spent", () => {
    const digest = required(evaluateCheckProbe({ kind: "check", command: "bun test" }, RED_CHECKPOINT).digest);
    const all = working({
      now: NOW + 86_400_000,
      turns: 99,
      zeroDeltaTurns: 9,
      retriesByDigest: { [digest]: 9 },
      quotaNoRung: true,
    });
    expectStop(all, "deadline");
    expectStop({ ...all, now: NOW }, "turns_spent");
    expectStop({ ...all, now: NOW, turns: 1 }, "zero_delta");
    expectStop({ ...all, now: NOW, turns: 1, zeroDeltaTurns: 0 }, "retries_spent");
    expectStop({ ...all, now: NOW, turns: 1, zeroDeltaTurns: 0, retriesByDigest: {} }, "quota_no_rung");
  });

  test("a spent budget never turns into done, even with acceptance", () => {
    expectStop(working({ turns: 20, acceptanceState: "accepted", acceptedById: "operator" }), "turns_spent");
  });

  test("green probes awaiting acceptance ask for review instead of stopping on a turn budget", () => {
    const decision = evaluateRunStop(makeContract(), makeObserved({ turns: 20, zeroDeltaTurns: 5 }));
    expect(decision.act).toBe("review");
  });

  test("the two facts still close a run after its deadline", () => {
    const decision = evaluateRunStop(
      makeContract(),
      makeObserved({ now: NOW + 86_400_001, acceptanceState: "accepted", acceptedById: "operator" }),
    );
    expect(decision.act).toBe("done");
  });

  test("cancelled and writer_lost stop the run", () => {
    expectStop(working({ cancelled: true }), "cancelled");
    expectStop(working({ writerLost: true }), "writer_lost");
    // A lost writer outranks a request for review: something else wrote there.
    expectStop(makeObserved({ writerLost: true }), "writer_lost");
    // Cancel outranks done.
    expectStop(
      { ...makeObserved({ acceptanceState: "accepted", acceptedById: "operator", cancelled: true }), checkpoint: RED_CHECKPOINT },
      "cancelled",
    );
  });
});

describe("delta", () => {
  const snapshot = { head: HEAD, probeDigests: ["a", "b"], openQuestionCount: 1 };

  test("the first turn always has a delta", () => {
    expect(hasRunDelta(null, snapshot)).toBe(true);
  });

  test("nothing moved is zero delta, whatever the digest order", () => {
    expect(hasRunDelta(snapshot, { ...snapshot, probeDigests: ["b", "a"] })).toBe(false);
  });

  test("HEAD, a probe digest or the open-question count is a delta", () => {
    expect(hasRunDelta(snapshot, { ...snapshot, head: OTHER })).toBe(true);
    expect(hasRunDelta(snapshot, { ...snapshot, probeDigests: ["a", "c"] })).toBe(true);
    expect(hasRunDelta(snapshot, { ...snapshot, probeDigests: ["a"] })).toBe(true);
    expect(hasRunDelta(snapshot, { ...snapshot, openQuestionCount: 0 })).toBe(true);
  });

  test("the streak grows on zero delta and resets on a delta", () => {
    expect(nextZeroDeltaTurns(1, snapshot, snapshot)).toBe(2);
    expect(nextZeroDeltaTurns(1, snapshot, { ...snapshot, head: OTHER })).toBe(0);
  });

  test("two status-only turns reach the default stop", () => {
    let streak = 0;
    streak = nextZeroDeltaTurns(streak, snapshot, snapshot);
    streak = nextZeroDeltaTurns(streak, snapshot, snapshot);
    const decision = evaluateRunStop(
      makeContract(),
      makeObserved({ checkpoint: RED_CHECKPOINT, zeroDeltaTurns: streak }),
    );
    expect(decision.act).toBe("stop");
    if (decision.act === "stop") expect(decision.reason).toBe("zero_delta");
  });
});

describe("work item hook and backwards compatibility", () => {
  test("a work item without a contract validates as before", () => {
    expect(validateCollaborationRecord(makeWorkItem())).toEqual([]);
    expect("runContract" in makeWorkItem()).toBe(false);
  });

  test("a work item with a valid contract validates", () => {
    expect(validateCollaborationRecord(makeWorkItem({ runContract: makeContract() }))).toEqual([]);
  });

  test("a contract whose acceptance is not the requester is refused on the work item", () => {
    const errors = validateCollaborationRecord(
      makeWorkItem({ runContract: makeContract({ acceptance: { by: "agent-reviewer", required: true } }) }),
    );
    expect(errors).toEqual(["runContract: acceptance.by must be the work item's requester; a reviewer cannot accept"]);
  });

  test("a contract on a work item with no requester is refused", () => {
    const errors = validateCollaborationRecord(
      makeWorkItem({ requestedById: undefined, acceptanceState: "none", runContract: makeContract() }),
    );
    expect(errors).toContain("runContract requires requestedById; only the requester can accept");
  });

  test("a malformed contract is reported with a prefix", () => {
    const errors = validateCollaborationRecord(
      makeWorkItem({ runContract: { ...makeContract(), doneWhen: [] } }),
    );
    expect(errors).toEqual(["runContract: doneWhen must name at least one probe; a contract with no probe has no stop"]);
  });

  test("a stored contract survives a JSON round trip", () => {
    const record = makeWorkItem({ runContract: makeContract() });
    const revived = JSON.parse(JSON.stringify(record)) as WorkItemRecord;
    expect(validateCollaborationRecord(revived)).toEqual([]);
    expect(revived.runContract).toEqual(makeContract());
  });
});
