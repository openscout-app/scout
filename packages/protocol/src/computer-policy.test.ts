import { describe, expect, test } from "bun:test";
import {
  applyComputerPolicyChange,
  cloneDefaultComputerPolicy,
  evaluateComputerPolicy,
  parseComputerPolicy,
  parseComputerPolicyCapability,
  parseComputerPolicyChange,
} from "./computer-policy.js";

describe("computer-policy", () => {
  test("default posture allows local agent_screen, denies live_desktop, and always denies remote", () => {
    const policy = cloneDefaultComputerPolicy();

    expect(evaluateComputerPolicy(policy, { agent: "claude", local: true }, "agent_screen")).toMatchObject({
      effect: "allow",
      reason: "local_default_allow",
    });
    expect(evaluateComputerPolicy(policy, { agent: "claude", local: true }, "live_desktop")).toMatchObject({
      effect: "deny",
      reason: "local_default_deny",
    });

    for (const cap of ["agent_screen", "live_desktop"] as const) {
      expect(evaluateComputerPolicy(policy, { agent: "claude", local: false, identityVerified: true }, cap)).toMatchObject({
        effect: "deny",
        reason: "remote_denied",
      });
    }
  });

  test("accepts legacy start/observe/read names as silent aliases for agent_screen", () => {
    expect(parseComputerPolicyCapability("start")).toBe("agent_screen");
    expect(parseComputerPolicyCapability("observe")).toBe("agent_screen");
    expect(parseComputerPolicyCapability("read")).toBe("agent_screen");
    expect(parseComputerPolicyCapability("agent-screen")).toBe("agent_screen");
    expect(parseComputerPolicyCapability("live-desktop")).toBe("live_desktop");

    const migrated = parseComputerPolicy({
      localDefaults: ["start", "observe", "agent_screen"],
      rules: [{ agent: "builder", effect: "allow", capabilities: ["start", "observe", "live-desktop"] }],
    });
    expect(migrated).toEqual({
      localDefaults: ["agent_screen"],
      rules: [{ agent: "builder", effect: "allow", capabilities: ["agent_screen", "live_desktop"] }],
    });
  });

  test("requires identityVerified for exact-agent allow rules and enforces precedence", () => {
    const policy = parseComputerPolicy({
      localDefaults: ["agent_screen"],
      rules: [
        { agent: "*", effect: "deny", capabilities: ["agent_screen"] },
        { agent: "builder", effect: "allow", capabilities: ["agent_screen", "live_desktop"] },
        { agent: "reviewer", effect: "deny", capabilities: ["agent_screen"] },
        { agent: "conflicted", effect: "allow", capabilities: ["live_desktop"] },
        { agent: "conflicted", effect: "deny", capabilities: ["live_desktop"] },
      ],
    });

    // Wildcard deny overrides local default
    expect(evaluateComputerPolicy(policy, { agent: "other", local: true }, "agent_screen")).toMatchObject({
      effect: "deny",
      reason: "wildcard_rule_deny",
    });

    // Unverified caller claiming "builder" cannot borrow builder's exact-agent allow
    expect(evaluateComputerPolicy(policy, { agent: "builder", local: true, identityVerified: false }, "agent_screen")).toMatchObject({
      effect: "deny",
      reason: "wildcard_rule_deny",
    });
    expect(evaluateComputerPolicy(policy, { agent: "builder", local: true }, "live_desktop")).toMatchObject({
      effect: "deny",
      reason: "local_default_deny",
    });

    // Broker-verified "builder" matches exact-agent allow
    expect(evaluateComputerPolicy(policy, { agent: "builder", local: true, identityVerified: true }, "agent_screen")).toMatchObject({
      effect: "allow",
      reason: "agent_rule_allow",
    });
    expect(evaluateComputerPolicy(policy, { agent: "builder", local: true, identityVerified: true }, "live_desktop")).toMatchObject({
      effect: "allow",
      reason: "agent_rule_allow",
    });

    // Exact agent deny blocks reviewer
    expect(evaluateComputerPolicy(policy, { agent: "reviewer", local: true, identityVerified: true }, "agent_screen")).toMatchObject({
      effect: "deny",
      reason: "agent_rule_deny",
    });
    // Deny wins over allow at the same specificity
    expect(evaluateComputerPolicy(policy, { agent: "conflicted", local: true, identityVerified: true }, "live_desktop")).toMatchObject({
      effect: "deny",
      reason: "agent_rule_deny",
    });
    // Remote is still denied even for a verified allowed agent
    expect(evaluateComputerPolicy(policy, { agent: "builder", local: false, identityVerified: true }, "live_desktop")).toMatchObject({
      effect: "deny",
      reason: "remote_denied",
    });
  });

  test("applyComputerPolicyChange merges upsertRule, flips opposite effect, removes agent, and resets", () => {
    let policy = cloneDefaultComputerPolicy();

    policy = applyComputerPolicyChange(policy, parseComputerPolicyChange({
      upsertRule: { agent: "builder", effect: "allow", capabilities: ["live-desktop"] },
    }));
    expect(evaluateComputerPolicy(policy, { agent: "builder", local: true, identityVerified: true }, "live_desktop").effect).toBe("allow");

    // Switching the same agent+capability to deny removes it from the allow rule cleanly
    policy = applyComputerPolicyChange(policy, parseComputerPolicyChange({
      upsertRule: { agent: "builder", effect: "deny", capabilities: ["live_desktop", "agent_screen"] },
    }));
    expect(evaluateComputerPolicy(policy, { agent: "builder", local: true, identityVerified: true }, "live_desktop").effect).toBe("deny");
    expect(evaluateComputerPolicy(policy, { agent: "builder", local: true, identityVerified: true }, "agent_screen").effect).toBe("deny");
    expect(policy.rules).toEqual([{ agent: "builder", effect: "deny", capabilities: ["agent_screen", "live_desktop"] }]);

    policy = applyComputerPolicyChange(policy, parseComputerPolicyChange({ removeAgent: "builder" }));
    expect(policy.rules).toEqual([]);

    policy = applyComputerPolicyChange(policy, parseComputerPolicyChange({ localDefaults: [] }));
    expect(evaluateComputerPolicy(policy, { agent: "scout", local: true }, "agent_screen").effect).toBe("deny");

    policy = applyComputerPolicyChange(policy, parseComputerPolicyChange({ reset: true }));
    expect(policy).toEqual(cloneDefaultComputerPolicy());
  });
});
