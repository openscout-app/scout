import { describe, expect, test } from "bun:test";
import {
  deriveWorkPlanTitle,
  inferWorkPlanMode,
  parseWorkWorkerSpec,
} from "./work-plan.js";

describe("work-plan protocol helpers", () => {
  test("parses harnesses, RuntimeSpecs, profiles, crew roles, labels, hosts, and agent targets", () => {
    expect(parseWorkWorkerSpec("codex")).toEqual({
      raw: "codex",
      label: null,
      kind: "runtime",
      harness: "codex",
    });
    expect(parseWorkWorkerSpec("codex/gpt-6.2-astra/high")).toEqual({
      raw: "codex/gpt-6.2-astra/high",
      label: null,
      kind: "runtime",
      harness: "codex",
      model: "gpt-6.2-astra",
      reasoningEffort: "high",
    });
    expect(parseWorkWorkerSpec("opus@build-host")).toEqual({
      raw: "opus@build-host",
      label: null,
      kind: "profile",
      profile: "opus",
      host: "build-host",
    });
    expect(parseWorkWorkerSpec("architect:codex/gpt-6.2-astra@mini")).toEqual({
      raw: "architect:codex/gpt-6.2-astra@mini",
      label: "architect",
      kind: "runtime",
      harness: "codex",
      model: "gpt-6.2-astra",
      host: "mini",
    });
    expect(parseWorkWorkerSpec("worker")).toEqual({
      raw: "worker",
      label: null,
      kind: "role",
      role: "worker",
    });
    expect(parseWorkWorkerSpec("@hudson")).toEqual({
      raw: "@hudson",
      label: null,
      kind: "agent",
      agentTarget: "hudson",
    });
    expect(parseWorkWorkerSpec("reviewer:@hudson")).toEqual({
      raw: "reviewer:@hudson",
      label: "reviewer",
      kind: "agent",
      agentTarget: "hudson",
    });
    expect(() => parseWorkWorkerSpec("unknownharness/model")).toThrow(/Unknown harness/);
    expect(() => parseWorkWorkerSpec("codex/gpt-6/turbo")).toThrow(/Invalid reasoning effort/);
    expect(parseWorkWorkerSpec("opencode/opencode-go/kimi-k3")).toMatchObject({ harness: "opencode", model: "opencode-go/kimi-k3" });
    expect(parseWorkWorkerSpec("pi/openai/gpt-6.3-astra/high")).toMatchObject({ model: "openai/gpt-6.3-astra", reasoningEffort: "high" });
  });

  test("infers work plan mode from spec fields and derives concise titles", () => {
    expect(inferWorkPlanMode({ brief: "Review auth" })).toBe("panel");
    expect(inferWorkPlanMode({ brief: "Polish pages", representativePage: "/home" })).toBe("sweep");
    expect(inferWorkPlanMode({ brief: "Audit routes", items: ["/home", "/work"] })).toBe("pool");
    expect(inferWorkPlanMode({ brief: "Compare", worktrees: true })).toBe("bakeoff");
    expect(() => inferWorkPlanMode({ brief: "Compare", mode: "unknown" as never })).toThrow(/Invalid work mode/);
    expect(inferWorkPlanMode({ brief: "Pipeline", mode: "relay" })).toBe("relay");

    expect(deriveWorkPlanTitle("  First line\nSecond line")).toBe("First line");
    expect(deriveWorkPlanTitle("x".repeat(120)).length).toBeLessThanOrEqual(96);
  });
});
