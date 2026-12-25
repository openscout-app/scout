import { describe, expect, test } from "bun:test";
import {
  BUILTIN_WORK_LIFECYCLES,
  DEFAULT_WORK_LIFECYCLE,
  DESIGN_SWEEP_WORK_LIFECYCLE,
  DEV_REVIEW_WORK_LIFECYCLE,
  WORK_LIFECYCLE_SCHEMA,
  compileWorkLifecycle,
  decideWorkMove,
  validateWorkLifecycle,
  workLifecycleToXState,
  type WorkLifecycle,
  type WorkMoveInput,
} from "./work-lifecycle.js";

const machine = compileWorkLifecycle(DEFAULT_WORK_LIFECYCLE);
// Stored rows carry null where the record type leaves the field out.
const item = (over: Record<string, unknown> = {}) => ({ state: "open", ownerId: null, labels: [], waitingOn: null, ...over }) as unknown as WorkMoveInput["item"];

describe("work lifecycle", () => {
  test("default lifecycle is valid and maps states to primary stations", () => {
    expect(validateWorkLifecycle(DEFAULT_WORK_LIFECYCLE)).toEqual([]);
    expect(machine.stationForState("open")).toBe("ready");
    expect(machine.stationForState("working")).toBe("doing");
    expect(machine.stationForState("cancelled")).toBe("dropped");
    expect(machine.nextStations("review")).toEqual(["doing", "done", "dropped"]);
  });

  test("rejects a station that cannot reach a terminal station", () => {
    const doc: WorkLifecycle = {
      schema: WORK_LIFECYCLE_SCHEMA, id: "x", name: "X", version: 1,
      stations: [{ id: "a", name: "A", state: "open" }, { id: "b", name: "B", state: "working" }, { id: "z", name: "Z", state: "done" }],
      transitions: [{ from: "a", to: "b" }, { from: "b", to: "a" }],
    };
    expect(validateWorkLifecycle(doc).join(" ")).toContain("cannot reach");
  });

  test("denies a move that is not in the graph", () => {
    const d = decideWorkMove(machine, { item: item(), to: "review", moverId: "a" });
    expect(d.verdict).toBe("deny");
    expect(d.reasons[0]?.scope).toBe("graph");
  });

  test("holds Doing for anyone but the owner", () => {
    expect(decideWorkMove(machine, { item: item({ ownerId: "b" }), to: "doing", moverId: "a" }).verdict).toBe("hold");
    const ok = decideWorkMove(machine, { item: item({ ownerId: "a" }), to: "doing", moverId: "a" });
    expect(ok.verdict).toBe("allow");
    expect(ok.toState).toBe("working");
  });

  test("dropping needs a note and deny wins over hold", () => {
    expect(decideWorkMove(machine, { item: item(), to: "dropped", moverId: "a" }).verdict).toBe("deny");
    expect(decideWorkMove(machine, { item: item(), to: "dropped", moverId: "a", note: "dup" }).verdict).toBe("allow");
  });

  test("done with judges is pending review; unsettled children hold it", () => {
    const working = item({ state: "working", ownerId: "a" });
    const d = decideWorkMove(machine, { item: working, to: "done", moverId: "a", children: [{ state: "done" }] });
    expect(d.verdict).toBe("allow");
    expect(d.review).toBe("pending");
    expect(d.judges).toEqual(["definition-of-done"]);
    const held = decideWorkMove(machine, { item: working, to: "done", moverId: "a", children: [{ state: "working" }] });
    expect(held.verdict).toBe("hold");
    expect(held.review).toBe("not_needed");
  });

  test("placement wins over state, shadow rules never change the verdict", () => {
    const doc: WorkLifecycle = {
      ...DEFAULT_WORK_LIFECYCLE, id: "shadow",
      stations: DEFAULT_WORK_LIFECYCLE.stations.map((s) => s.id === "ready"
        ? { ...s, rules: [{ id: "ready-labelled", check: { kind: "has_label", label: "sized" }, effect: "deny", message: "Size it.", shadow: true }] }
        : s),
    };
    const m = compileWorkLifecycle(doc);
    const placed = item({ placement: { lifecycleId: "shadow", lifecycleVersion: 1, station: "backlog", revision: 1, movedAt: 0 } });
    const d = decideWorkMove(m, { item: placed, to: "ready", moverId: "a" });
    expect(d.from).toBe("backlog");
    expect(d.verdict).toBe("allow");
    expect(d.reasons.find((r) => r.ruleId === "ready-labelled")).toMatchObject({ outcome: "fail", shadow: true });
  });

  test("a placement whose station no longer matches the state falls back to the state", () => {
    const stale = item({ state: "done", placement: { lifecycleId: "scout.default", lifecycleVersion: 1, station: "doing", revision: 3, movedAt: 0 } });
    expect(decideWorkMove(machine, { item: stale, to: "doing", moverId: "a" }).from).toBe("done");
  });

  test("hash is stable and the XState export carries every station", () => {
    expect(compileWorkLifecycle(structuredClone(DEFAULT_WORK_LIFECYCLE)).hash).toBe(machine.hash);
    const x = workLifecycleToXState(machine) as { initial: string; states: Record<string, { on: Record<string, unknown> }> };
    expect(x.initial).toBe("ready");
    expect(Object.keys(x.states)).toEqual(machine.order);
    expect(x.states.doing!.on["MOVE.review"]).toEqual({ target: "review" });
  });

  test("validates station steps, rejects intra-station cycles and unbounded stepped cycles, and allows gated cycles", () => {
    const unbounded: WorkLifecycle = {
      schema: WORK_LIFECYCLE_SCHEMA,
      id: "unbounded-sweep",
      name: "Unbounded",
      version: 1,
      stations: [
        { id: "authoring", name: "Authoring", state: "working", steps: [{ id: "author", kind: "agent_turn", produces: ["commit"] }] },
        { id: "verifying", name: "Verifying", state: "review", steps: [{ id: "capture", kind: "capture", produces: ["screenshot.after"], resources: ["port:devserver", "capture:screen"] }] },
        { id: "done", name: "Done", state: "done" },
      ],
      transitions: [
        { from: "authoring", to: "verifying" },
        { from: "verifying", to: "authoring" },
        { from: "verifying", to: "done" },
      ],
    };
    expect(validateWorkLifecycle(unbounded).join(" ")).toContain("unbounded cycle");

    // Adding an operator_gate step in the cycle makes it bounded and valid
    const gated: WorkLifecycle = {
      ...unbounded,
      id: "gated-sweep",
      stations: [
        unbounded.stations[0]!,
        unbounded.stations[1]!,
        { id: "review", name: "Review", state: "review", steps: [{ id: "approve", kind: "operator_gate", produces: ["approval"] }] },
        unbounded.stations[2]!,
      ],
      transitions: [
        { from: "authoring", to: "verifying" },
        { from: "verifying", to: "review" },
        { from: "review", to: "authoring" },
        { from: "review", to: "done" },
      ],
    };
    expect(validateWorkLifecycle(gated)).toEqual([]);

    // Adding maxRounds also bounds the cycle
    expect(validateWorkLifecycle({ ...unbounded, maxRounds: 3 })).toEqual([]);

    // Intra-station step cycle is rejected
    const badSteps: WorkLifecycle = {
      ...gated,
      stations: [
        {
          id: "authoring",
          name: "Authoring",
          state: "working",
          steps: [
            { id: "a", kind: "check", needs: ["b"] },
            { id: "b", kind: "check", needs: ["a"] },
          ],
        },
        ...gated.stations.slice(1),
      ],
    };
    expect(validateWorkLifecycle(badSteps).join(" ")).toContain("dependency cycle");
  });

  test("evaluates v2 deterministic checks: dependencies_settled, evidence_current, gate_open, approval_matches_round", () => {
    const doc: WorkLifecycle = {
      schema: WORK_LIFECYCLE_SCHEMA,
      id: "sweep-checks",
      name: "Sweep Checks",
      version: 1,
      stations: [
        { id: "ready", name: "Ready", state: "open", primary: true },
        {
          id: "authoring",
          name: "Authoring",
          state: "working",
          steps: [{ id: "author", kind: "agent_turn", produces: ["commit"] }],
          rules: [
            { id: "gate-calibrated", check: { kind: "gate_open", gate: "calibration_approved" }, effect: "hold", message: "Waiting on representative approval." },
            { id: "deps-done", check: { kind: "dependencies_settled" }, effect: "hold", message: "Upstream dependencies not settled." },
          ],
        },
        {
          id: "approved",
          name: "Approved",
          state: "done",
          rules: [
            { id: "after-shot", check: { kind: "evidence_current", evidence: "screenshot.after" }, effect: "deny", message: "Need current round after screenshot." },
            { id: "round-approved", check: { kind: "approval_matches_round" }, effect: "hold", message: "Approval must match current round." },
          ],
        },
      ],
      transitions: [
        { from: "ready", to: "authoring" },
        { from: "authoring", to: "approved" },
      ],
    };
    const compiled = compileWorkLifecycle(doc);

    expect(decideWorkMove(compiled, {
      item: item(),
      to: "authoring",
      moverId: "opus",
      dependencies: [{ state: "working" }],
      openGates: [],
    }).verdict).toBe("hold");

    expect(decideWorkMove(compiled, {
      item: item(),
      to: "authoring",
      moverId: "opus",
      dependencies: [{ state: "done" }],
      openGates: ["calibration_approved"],
    }).verdict).toBe("allow");

    // Missing current-round evidence denies; present evidence + stale approval holds; both pass -> allow
    const authoringItem = item({ state: "working" });
    expect(decideWorkMove(compiled, {
      item: authoringItem,
      to: "approved",
      moverId: "operator",
      currentRoundEvidence: [],
      approvalMatchesRound: false,
    }).verdict).toBe("deny");

    expect(decideWorkMove(compiled, {
      item: authoringItem,
      to: "approved",
      moverId: "operator",
      currentRoundEvidence: ["screenshot.after"],
      approvalMatchesRound: false,
    }).verdict).toBe("hold");

    expect(decideWorkMove(compiled, {
      item: authoringItem,
      to: "approved",
      moverId: "operator",
      currentRoundEvidence: ["screenshot.after"],
      approvalMatchesRound: true,
    }).verdict).toBe("allow");

    // Enforces maxRounds in decideWorkMove and rejects explicit stepped self-loops.
    const capped: WorkLifecycle = { ...doc, maxRounds: 2 };
    const cappedCompiled = compileWorkLifecycle(capped);
    expect(decideWorkMove(cappedCompiled, {
      item: item({ ownerId: "a" }),
      to: "authoring",
      moverId: "a",
      round: 3,
    })).toMatchObject({ verdict: "deny" });

    const selfLoop: WorkLifecycle = {
      ...capped,
      transitions: [...capped.transitions, { from: "authoring", to: "authoring" }],
    };
    expect(validateWorkLifecycle(selfLoop).some((err) => err.includes("self-loop"))).toBe(true);
  });

  test("built-in presets validate, compile, and enforce calibration and approval checks", () => {
    expect(BUILTIN_WORK_LIFECYCLES.map((entry) => entry.id)).toEqual([
      "scout.default",
      "scout.design-sweep",
      "scout.dev-review",
    ]);
    for (const preset of BUILTIN_WORK_LIFECYCLES) {
      expect(validateWorkLifecycle(preset)).toEqual([]);
      const compiled = compileWorkLifecycle(preset);
      expect(workLifecycleToXState(compiled)).toMatchObject({ id: preset.id });
    }

    const sweep = compileWorkLifecycle(DESIGN_SWEEP_WORK_LIFECYCLE);
    // Representative page starts directly from inventory without waiting for calibration.
    const representative = item({ state: "open", ownerId: "opus-1" });
    expect(decideWorkMove(sweep, { item: representative, to: "authoring", moverId: "opus-1" }).verdict).toBe("allow");

    // Sibling page in ready is held until calibration_approved opens.
    const sibling = item({
      state: "open",
      ownerId: "opus-2",
      placement: { lifecycleId: sweep.id, lifecycleVersion: sweep.version, station: "ready", revision: 1, movedAt: 10 },
    });
    expect(decideWorkMove(sweep, { item: sibling, to: "authoring", moverId: "opus-2", openGates: [] }).verdict).toBe("hold");
    expect(decideWorkMove(sweep, {
      item: sibling,
      to: "authoring",
      moverId: "opus-2",
      openGates: ["calibration_approved"],
    }).verdict).toBe("allow");

    // Dev review holds review until current-round check_result exists.
    const dev = compileWorkLifecycle(DEV_REVIEW_WORK_LIFECYCLE);
    const verifying = item({
      state: "working",
      ownerId: "codex-1",
      placement: { lifecycleId: dev.id, lifecycleVersion: dev.version, station: "verifying", revision: 2, movedAt: 20 },
    });
    expect(decideWorkMove(dev, { item: verifying, to: "review", moverId: "codex-1", currentRoundEvidence: [] }).verdict).toBe("hold");
    expect(decideWorkMove(dev, { item: verifying, to: "review", moverId: "codex-1", currentRoundEvidence: ["check_result"] }).verdict).toBe("allow");
  });
});
