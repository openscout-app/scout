import { describe, expect, test } from "bun:test";
import {
  applyComputerPolicyChange,
  cloneDefaultComputerPolicy,
  evaluateComputerPolicy,
  parseComputerPolicy,
  parseComputerPolicyChange,
} from "./computer-policy.js";

describe("computer-policy", () => {
  test("default posture allows local start/observe/agent_screen, denies live_desktop, and always denies remote", () => {
    const policy = cloneDefaultComputerPolicy();

    expect(evaluateComputerPolicy(policy, { agent: "claude", local: true }, "start")).toMatchObject({
      effect: "allow",
      reason: "local_default_allow",
    });
    expect(evaluateComputerPolicy(policy, { agent: "claude", local: true }, "observe")).toMatchObject({
      effect: "allow",
      reason: "local_default_allow",
    });
    expect(evaluateComputerPolicy(policy, { agent: "claude", local: true }, "agent_screen")).toMatchObject({
      effect: "allow",
      reason: "local_default_allow",
    });
    expect(evaluateComputerPolicy(policy, { agent: "claude", local: true }, "live_desktop")).toMatchObject({
      effect: "deny",
      reason: "local_default_deny",
    });

    for (const cap of ["start", "observe", "agent_screen", "live_desktop"] as const) {
      expect(evaluateComputerPolicy(policy, { agent: "claude", local: false }, cap)).toMatchObject({
        effect: "deny",
        reason: "remote_denied",
      });
    }
  });

  test("enforces precedence: exact agent deny > exact agent allow > wildcard deny > wildcard allow > localDefaults", () => {
    const policy = parseComputerPolicy({
      localDefaults: ["start", "observe", "agent_screen"],
      rules: [
        { agent: "*", effect: "deny", capabilities: ["agent_screen"] },
        { agent: "builder", effect: "allow", capabilities: ["agent_screen", "live_desktop"] },
        { agent: "reviewer", effect: "deny", capabilities: ["start", "observe", "agent_screen"] },
        { agent: "conflicted", effect: "allow", capabilities: ["live_desktop"] },
        { agent: "conflicted", effect: "deny", capabilities: ["live_desktop"] },
      ],
    });

    // Wildcard deny overrides local default
    expect(evaluateComputerPolicy(policy, { agent: "other", local: true }, "agent_screen")).toMatchObject({
      effect: "deny",
      reason: "wildcard_rule_deny",
    });
    // Exact agent allow overrides wildcard deny and unlocks live_desktop
    expect(evaluateComputerPolicy(policy, { agent: "builder", local: true }, "agent_screen")).toMatchObject({
      effect: "allow",
      reason: "agent_rule_allow",
    });
    expect(evaluateComputerPolicy(policy, { agent: "builder", local: true }, "live_desktop")).toMatchObject({
      effect: "allow",
      reason: "agent_rule_allow",
    });
    // Exact agent deny blocks reviewer from starting or observing
    expect(evaluateComputerPolicy(policy, { agent: "reviewer", local: true }, "start")).toMatchObject({
      effect: "deny",
      reason: "agent_rule_deny",
    });
    // Deny wins over allow at the same specificity
    expect(evaluateComputerPolicy(policy, { agent: "conflicted", local: true }, "live_desktop")).toMatchObject({
      effect: "deny",
      reason: "agent_rule_deny",
    });
    // Remote is still denied even for an explicitly allowed agent
    expect(evaluateComputerPolicy(policy, { agent: "builder", local: false }, "live_desktop")).toMatchObject({
      effect: "deny",
      reason: "remote_denied",
    });
  });

  test("applyComputerPolicyChange merges upsertRule, flips opposite effect, removes agent, and resets", () => {
    let policy = cloneDefaultComputerPolicy();

    policy = applyComputerPolicyChange(policy, parseComputerPolicyChange({
      upsertRule: { agent: "builder", effect: "allow", capabilities: ["live-desktop"] },
    }));
    expect(evaluateComputerPolicy(policy, { agent: "builder", local: true }, "live_desktop").effect).toBe("allow");

    // Switching the same agent+capability to deny removes it from the allow rule cleanly
    policy = applyComputerPolicyChange(policy, parseComputerPolicyChange({
      upsertRule: { agent: "builder", effect: "deny", capabilities: ["live_desktop", "start"] },
    }));
    expect(evaluateComputerPolicy(policy, { agent: "builder", local: true }, "live_desktop").effect).toBe("deny");
    expect(evaluateComputerPolicy(policy, { agent: "builder", local: true }, "start").effect).toBe("deny");
    expect(policy.rules).toEqual([{ agent: "builder", effect: "deny", capabilities: ["start", "live_desktop"] }]);

    policy = applyComputerPolicyChange(policy, parseComputerPolicyChange({ removeAgent: "builder" }));
    expect(policy.rules).toEqual([]);

    policy = applyComputerPolicyChange(policy, parseComputerPolicyChange({ localDefaults: [] }));
    expect(evaluateComputerPolicy(policy, { agent: "scout", local: true }, "observe").effect).toBe("deny");

    policy = applyComputerPolicyChange(policy, parseComputerPolicyChange({ reset: true }));
    expect(policy).toEqual(cloneDefaultComputerPolicy());
  });
});
