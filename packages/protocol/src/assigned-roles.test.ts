import { describe, expect, test } from "bun:test";
import {
  SCOUT_MISSION_LOG_APPEND,
  SCOUT_ORCHESTRATOR_ROLE,
  SCOUT_ORCHESTRATOR_ROLE_ID,
  SCOUT_ROLE_CATALOG,
  activeRoleHoldersForMission,
  agentMayWriteMissionLog,
  assignmentAppliesTo,
  assignmentsMatchingHook,
  scoutRoleAssignmentsForMission,
  scoutRoleDefinition,
  validateMissionLogEntryFields,
  type ScoutRoleAssignment,
  type ScoutRoleDefinition,
} from "./assigned-roles.js";

function assignment(
  overrides: Partial<ScoutRoleAssignment> & Pick<ScoutRoleAssignment, "id" | "agentId" | "scope">,
): ScoutRoleAssignment {
  return {
    roleId: SCOUT_ORCHESTRATOR_ROLE_ID,
    assignedById: "operator",
    assignedAt: 1,
    active: true,
    ...overrides,
  };
}

const QA_FIXTURE_ROLE: ScoutRoleDefinition = {
  id: "qa",
  label: "QA",
  summary: "Fixture role without mission log write.",
  hooks: ["mission.finished"],
  actions: [],
};

const FIXTURE_CATALOG: readonly ScoutRoleDefinition[] = [SCOUT_ORCHESTRATOR_ROLE, QA_FIXTURE_ROLE];

describe("assigned roles", () => {
  test("catalog defines orchestrator with mission_log.append and completion lifecycle bindings", () => {
    expect(scoutRoleDefinition("orchestrator")).toEqual(SCOUT_ORCHESTRATOR_ROLE);
    expect(SCOUT_ROLE_CATALOG.some((role) => role.id === "orchestrator")).toBe(true);
    expect(SCOUT_ORCHESTRATOR_ROLE.actions).toContain(SCOUT_MISSION_LOG_APPEND);

    const lifecycle = SCOUT_ORCHESTRATOR_ROLE.lifecycle ?? [];
    expect(lifecycle.some((b) => b.functionId === "post_ask_summary" && b.on === "ask.completed")).toBe(true);
    expect(lifecycle.some((b) => b.functionId === "post_work_summary" && b.on === "work.completed")).toBe(true);
  });

  test("assignmentAppliesTo matches agent, mission, and project scopes strictly", () => {
    const agentScope = assignment({ id: "a", agentId: "orch-1", scope: { kind: "agent" } });
    const missionScope = assignment({ id: "m", agentId: "orch-1", scope: { kind: "mission", missionId: "mission-1" } });
    const projectScope = assignment({ id: "p", agentId: "orch-1", scope: { kind: "project", projectRoot: "/repo" } });

    expect(assignmentAppliesTo(agentScope, { missionId: "mission-1" })).toBe(true);
    expect(assignmentAppliesTo(missionScope, { missionId: "mission-1" })).toBe(true);
    expect(assignmentAppliesTo(missionScope, { missionId: "other" })).toBe(false);
    expect(assignmentAppliesTo(missionScope, {})).toBe(false);
    expect(assignmentAppliesTo(projectScope, { projectRoot: "/repo" })).toBe(true);
    expect(assignmentAppliesTo(projectScope, { projectRoot: "/other", missionId: "m" })).toBe(false);
  });

  test("agentMayWriteMissionLog enforces active scoped assignments and role actions", () => {
    expect(agentMayWriteMissionLog({ agentId: "orch-1", missionId: "mission-1", assignments: [] })).toBe(false);
    expect(
      agentMayWriteMissionLog({
        agentId: "orch-1",
        missionId: "mission-1",
        assignments: [assignment({ id: "a1", agentId: "orch-1", scope: { kind: "mission", missionId: "mission-1" } })],
      }),
    ).toBe(true);
    expect(
      agentMayWriteMissionLog({
        agentId: "orch-1",
        missionId: "mission-99",
        assignments: [assignment({ id: "a2", agentId: "orch-1", scope: { kind: "agent" } })],
      }),
    ).toBe(true);
    expect(
      agentMayWriteMissionLog({
        agentId: "orch-1",
        missionId: "mission-1",
        assignments: [
          assignment({ id: "a3", agentId: "orch-1", active: false, scope: { kind: "mission", missionId: "mission-1" } }),
          assignment({ id: "a4", agentId: "orch-1", scope: { kind: "mission", missionId: "other" } }),
          assignment({ id: "a5", agentId: "worker-1", scope: { kind: "mission", missionId: "mission-1" } }),
        ],
      }),
    ).toBe(false);
    expect(
      agentMayWriteMissionLog({
        agentId: "qa-1",
        missionId: "mission-1",
        catalog: FIXTURE_CATALOG,
        assignments: [assignment({ id: "q1", agentId: "qa-1", roleId: "qa", scope: { kind: "mission", missionId: "mission-1" } })],
      }),
    ).toBe(false);
  });

  test("filters hook matches, mission assignments (with/without standing), and deduped role holders", () => {
    expect(
      assignmentsMatchingHook({
        hookId: "turn.ended",
        context: { missionId: "mission-1" },
        assignments: [
          assignment({ id: "a1", agentId: "orch-1", scope: { kind: "mission", missionId: "mission-1" } }),
          assignment({ id: "a2", agentId: "orch-2", active: false, scope: { kind: "mission", missionId: "mission-1" } }),
        ],
      }).map((row) => row.id),
    ).toEqual(["a1"]);

    expect(
      assignmentsMatchingHook({
        hookId: "turn.ended",
        context: { missionId: "mission-1" },
        catalog: FIXTURE_CATALOG,
        assignments: [assignment({ id: "q1", agentId: "qa-1", roleId: "qa", scope: { kind: "mission", missionId: "mission-1" } })],
      }),
    ).toEqual([]);

    const missionRows = [
      assignment({ id: "m", agentId: "orch-1", scope: { kind: "mission", missionId: "mission-1" } }),
      assignment({ id: "agent", agentId: "orch-2", scope: { kind: "agent" } }),
    ];
    expect(scoutRoleAssignmentsForMission(missionRows, "mission-1").map((row) => row.id).sort()).toEqual(["agent", "m"]);
    expect(scoutRoleAssignmentsForMission(missionRows, "mission-1", { includeStanding: false }).map((row) => row.id)).toEqual(["m"]);

    expect(
      activeRoleHoldersForMission(
        [
          assignment({ id: "m", agentId: "orch-1", scope: { kind: "mission", missionId: "mission-1" } }),
          assignment({ id: "agent", agentId: "orch-1", scope: { kind: "agent" } }),
          assignment({ id: "other", agentId: "orch-2", scope: { kind: "agent" } }),
        ],
        "mission-1",
        SCOUT_ORCHESTRATOR_ROLE_ID,
      ),
    ).toEqual(["orch-1", "orch-2"]);
  });

  test("validateMissionLogEntryFields accepts short structured fields and rejects empty, non-string, or overly long ones", () => {
    expect(
      validateMissionLogEntryFields({
        kind: "progress",
        intent: "Ship unify-send",
        status: "Linking child asks under mission root",
      }),
    ).toEqual({ ok: true });

    const invalid = validateMissionLogEntryFields({
      kind: "progress",
      intent: "",
      status: "one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty twentyone twentytwo twentythree twentyfour twentyfive",
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.errors.some((error) => error.includes("intent"))).toBe(true);
      expect(invalid.errors.some((error) => error.includes("status"))).toBe(true);
    }

    expect(
      validateMissionLogEntryFields({
        kind: "progress",
        // @ts-expect-error untrusted boundary
        intent: undefined,
        // @ts-expect-error untrusted boundary
        status: undefined,
      }).ok,
    ).toBe(false);
  });
});
