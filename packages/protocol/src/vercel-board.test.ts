import { required } from "../tests/required.js";
import { describe, expect, test } from "bun:test";
import {
  formatVercelBoardPlanLineage,
  normalizeVercelBoardPlanLineage,
  parseVercelBoardLeadTarget,
} from "./vercel-board.js";

describe("vercel-board plan lineage and lead target helpers", () => {
  test("normalizes factual lineage fields and drops empty entries", () => {
    const result = normalizeVercelBoardPlanLineage({
      originSession: " sess.0123456789abcdef@origin-host ",
      originConversationId: "conv-123",
      originHarness: "antigravity",
      originHost: "origin-host",
      originWorkspace: "/workspace/demo",
      parentPlanId: "env-parent",
      operator: "op-1",
    });
    expect(result).toEqual({
      lineage: {
        originSession: "sess.0123456789abcdef@origin-host",
        originConversationId: "conv-123",
        originHarness: "antigravity",
        originHost: "origin-host",
        originWorkspace: "/workspace/demo",
        parentPlanId: "env-parent",
        operator: "op-1",
      },
    });
    expect(formatVercelBoardPlanLineage(required(result.lineage))).toBe(
      "originSession=sess.0123456789abcdef@origin-host, originConversationId=conv-123, originHarness=antigravity, originHost=origin-host, originWorkspace=/workspace/demo, parentPlanId=env-parent, operator=op-1",
    );
    expect(normalizeVercelBoardPlanLineage({ originHost: "   " })).toEqual({});
    expect(normalizeVercelBoardPlanLineage(undefined)).toEqual({});
  });

  test("rejects unknown or malformed lineage fields", () => {
    expect(normalizeVercelBoardPlanLineage("bad").error).toContain("object");
    expect(normalizeVercelBoardPlanLineage({ routingTree: "a->b" }).error).toContain("routingTree");
    expect(normalizeVercelBoardPlanLineage({ originHost: 42 }).error).toContain("string");
    expect(normalizeVercelBoardPlanLineage({ originHost: "line1\nline2" }).error).toContain("single line");
  });

  test("routes session addresses to session_id targets and agent ids to agent_id targets", () => {
    expect(parseVercelBoardLeadTarget("sess.0123456789abcdef@origin-host")).toEqual({
      kind: "session_id",
      sessionId: "sess.0123456789abcdef",
      host: "origin-host",
    });
    expect(parseVercelBoardLeadTarget("session:sess.0123456789abcdef@origin-host")).toEqual({
      kind: "session_id",
      sessionId: "sess.0123456789abcdef",
      host: "origin-host",
    });
    expect(parseVercelBoardLeadTarget("sess.0123456789abcdef")).toEqual({
      kind: "session_id",
      sessionId: "sess.0123456789abcdef",
    });
    expect(parseVercelBoardLeadTarget("agent-lead")).toEqual({
      kind: "agent_id",
      agentId: "agent-lead",
    });
  });
});
