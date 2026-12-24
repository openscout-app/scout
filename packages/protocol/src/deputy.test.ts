import { expect, test } from "bun:test";
import {
  DEPUTY_ACTIONS, DeputyRuleLeaseSchema, evaluateDeputyRule, OPERATOR_ONLY_EFFECTS,
} from "./index.js";

const now = 1_800_000_000_000;
const day = 86_400_000;
const request = { effect: "snooze_notice", scope: "notice:progress" };
const lease = {
  ...request, id: "quiet-progress", authoredBy: "operator", createdAt: now,
  undo: { reversible: true, undoAction: "unsnooze" },
};

test("the operator ceiling wins over forged leases and secondary effects", () => {
  expect(OPERATOR_ONLY_EFFECTS).toEqual(["git_push", "pr_merge", "release", "access_change", "external_message", "spend"]);
  for (const spec of Object.values(DEPUTY_ACTIONS)) {
    expect(spec.effects.some(effect => (OPERATOR_ONLY_EFFECTS as readonly string[]).includes(effect))).toBe(false);
  }
  for (const effect of OPERATOR_ONLY_EFFECTS) {
    const forged = { ...lease, effect, dryRunOnly: false };
    expect(DeputyRuleLeaseSchema.safeParse(forged).success).toBe(false);
    expect(DeputyRuleLeaseSchema.safeParse({ ...lease, undo: { reversible: true, undoAction: effect } }).success).toBe(false);
    expect(DeputyRuleLeaseSchema.safeParse({ ...lease, undo: { reversible: true, undoCommand: effect } }).success).toBe(false);
    const deny = { verdict: "deny_operator_only", tier: 3, requiresOperator: true };
    expect(evaluateDeputyRule({ ...request, effect }, [forged], { now })).toMatchObject(deny);
    expect(evaluateDeputyRule({ ...request, effects: ["notification.state", effect] }, [lease], { now })).toMatchObject(deny);
    expect(evaluateDeputyRule(request, [{ ...lease, effects: [effect] }], { now })).toMatchObject(deny);
    expect(evaluateDeputyRule(request, [{ ...lease, dryRunOnly: false, undo: { reversible: true, undoAction: effect } }], { now })).toMatchObject(deny);
    expect(evaluateDeputyRule(request, [{ ...lease, dryRunOnly: false, undo: { reversible: true, undoCommand: effect } }], { now })).toMatchObject(deny);
  }
});

test("each bounded action needs an actual inverse; a command is data, not executed", () => {
  for (const effect of ["retry_harness_start", "snooze_notice", "collapse_notice", "switch_crew_rung", "re_run_check"]) {
    for (const undo of [undefined, { reversible: true }, { reversible: false, undoAction: "reset" },
      { reversible: true, undoCommand: "  " }, { reversible: true, undoAction: {} }]) {
      const rule = { ...lease, effect, undo };
      expect(DeputyRuleLeaseSchema.safeParse(rule).success).toBe(false);
      expect(evaluateDeputyRule({ ...request, effect }, [rule], { now }).verdict).toBe("deny_missing_undo");
    }
    const rule = { ...lease, effect, undo: { reversible: true, undoCommand: "restore previous state" } };
    expect(evaluateDeputyRule({ ...request, effect }, [rule], { now })).toMatchObject({ verdict: "dry_run_allow", tier: 2 });
  }
});

test("tiers can stage a reversible action, never turn a draft into an action", () => {
  const { undo, ...base } = lease;
  for (const [effect, tier] of [["post_brief", 0], ["stage_worktree_park", 1], ["route_review", 1]] as const) {
    const rule = { ...base, effect };
    expect(evaluateDeputyRule({ ...request, effect }, [rule], { now })).toMatchObject({ verdict: "dry_run_allow", tier });
    expect(DeputyRuleLeaseSchema.safeParse({ ...rule, tier: tier + 1, undo }).success).toBe(false);
  }
  expect(evaluateDeputyRule(request, [{ ...base, tier: 1 }], { now })).toMatchObject({ verdict: "dry_run_allow", tier: 1 });
});

test("leases default to 14 days from creation, not from read; expiration is exclusive", () => {
  const expiresAt = now + 14 * day;
  expect(DeputyRuleLeaseSchema.parse(lease)).toMatchObject({ expiresAt, dryRunOnly: true, fireCount: 0, undoCount: 0 });
  expect(evaluateDeputyRule(request, [lease], { now: expiresAt - 1 }).verdict).toBe("dry_run_allow");
  for (const time of [now - 1, expiresAt, NaN]) {
    expect(evaluateDeputyRule(request, [lease], { now: time })).toMatchObject({
      verdict: "deny_expired_lease", matchedRuleId: lease.id, requiresOperator: true,
    });
  }
  expect(DeputyRuleLeaseSchema.safeParse({ ...lease, expiresAt: now + 30 * day }).success).toBe(true);
  for (const invalid of [now, now + 30 * day + 1, null, Infinity]) {
    expect(DeputyRuleLeaseSchema.safeParse({ ...lease, expiresAt: invalid }).success).toBe(false);
  }
});

test("unknown, out-of-scope, ambiguous and non-operator leases fail closed", () => {
  for (const effect of ["toString", "__proto__", "deploy"]) {
    expect(evaluateDeputyRule({ ...request, effect }, [{ ...lease, effect }], { now }).verdict).toBe("deny_no_rule");
  }
  for (const rules of [[], [null], [lease, { ...lease, id: "other" }], [lease, { ...lease, scope: "other" }],
    [{ ...lease, scope: "notice:*" }], [{ ...lease, authoredBy: "agent" }],
    [{ ...lease, authoredBy: "agent", undo: { reversible: false, undoAction: "x" } }],
    [{ ...lease, dryRunOnly: null }],
    [{ ...lease, undoCount: 1 }], [{ ...lease, when: { unsupported: true } }]]) {
    expect(evaluateDeputyRule(request, rules, { now }).verdict).toBe("deny_no_rule");
  }
  expect(evaluateDeputyRule({ ...request, effects: ["unknown"] }, [lease], { now }).verdict).toBe("deny_no_rule");
});

test("the rule and rationale are exact; only explicit opt-in can lift a preview", () => {
  expect(evaluateDeputyRule(request, [lease], { now })).toEqual({
    verdict: "dry_run_allow", matchedRuleId: lease.id, tier: 2, requiresOperator: true,
    reason: "Rule quiet-progress matches snooze_notice in notice:progress. Dry run only.",
  });
  expect(evaluateDeputyRule(request, [{ ...lease, dryRunOnly: false }], { now })).toMatchObject({
    verdict: "allow", matchedRuleId: lease.id, tier: 2, requiresOperator: false,
  });
});
