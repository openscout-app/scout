import { describe, expect, test } from "bun:test";

import { ACCESS_EVALUATOR_CASES, runAccessEvaluatorCases } from "./access-evaluator-cases.js";
import { can } from "./access-evaluator.js";

describe("can", () => {
  test("the shared case table has unique names", () => {
    const names = ACCESS_EVALUATOR_CASES.map((item) => item.name);
    expect(new Set(names).size).toBe(names.length);
  });

  for (const item of ACCESS_EVALUATOR_CASES) {
    test(item.name, () => {
      expect(can(item.principal, item.action, item.resource, item.turn, { now: item.now })).toEqual(item.expect);
    });
  }

  test("runAccessEvaluatorCases reports a disagreeing evaluator", () => {
    expect(runAccessEvaluatorCases(can)).toEqual([]);
    const failures = runAccessEvaluatorCases(() => ({ effect: "allow" }));
    expect(failures.length).toBeGreaterThan(0);
    expect(failures.every((failure) => failure.actual.effect === "allow")).toBe(true);
  });
});

import { evaluatePrincipalAccess, parsePrincipalPolicy, parsePolicyPrincipal } from "./access-evaluator.js";

test("principal policy intersects identity selectors, every constrained dimension, and explicit denials", () => {
  const p = parsePolicyPrincipal({ kind: "mesh_peer", keyId: "peer", tier: "observe" });
  const policy = parsePrincipalPolicy({ selector: { kind: "mesh_peer" }, rules: [
    { effect: "allow", actions: ["read"], hosts: ["n"], domains: ["example.org"], repos: ["/work/demo"], resourceIds: ["one", "two"] },
    { effect: "deny", actions: ["read"], resourceIds: ["two"] },
  ] });
  const target = { action: "read", host: "n", domain: "example.org", repo: "/work/demo", resourceId: "one" } as const;
  expect(evaluatePrincipalAccess([policy], p, target)).toBe("allow");
  for (const key of ["host", "domain", "repo", "resourceId"]) {
    expect(evaluatePrincipalAccess([policy], p, { ...target, [key]: undefined })).toBe("deny");
    expect(evaluatePrincipalAccess([policy], p, { ...target, [key]: "different" })).toBe("deny");
  }
  expect(evaluatePrincipalAccess([policy], p, { ...target, resourceId: "two" })).toBe("deny");
  expect(evaluatePrincipalAccess([policy], p, { ...target, action: "write" })).toBe("deny");
  expect(evaluatePrincipalAccess([policy, { selector: p, rules: [] }], p, target)).toBe("deny");
  expect(evaluatePrincipalAccess([policy], { kind: "local_operator" }, target)).toBe("unmanaged");
  const missingDenyFact = parsePrincipalPolicy({ selector: p, rules: [
    { effect: "allow", actions: ["read"] }, { effect: "deny", actions: ["read"], repos: ["/work/private"] }] });
  expect(evaluatePrincipalAccess([missingDenyFact], p, { action: "read" })).toBe("deny");
  expect(() => parsePrincipalPolicy({ selector: p, rules: [{ effect: "allow", actions: ["read"], ressources: ["one"] }] })).toThrow();
  expect(() => parsePolicyPrincipal({ kind: "mesh_peer" })).toThrow();
});

test("operator policy can cap an existing content role but cannot grant one", () => {
  const principal = { kind: "local_operator" } as const;
  const person = { kind: "person", id: "reader" } as const;
  const doc = { kind: "content", id: "doc", roles: { reader: "viewer" } } as const;
  const evaluate = (action: "read" | "write", rules: import("./access-evaluator.js").PrincipalRule[]) =>
    can(person, action, doc, null, { principalPolicy: { principal, policies: [{ selector: principal, rules }] } });
  expect(evaluate("read", [])).toEqual({ effect: "never", reason: "principal_policy_denied" });
  expect(evaluate("write", [{ effect: "allow", actions: ["write"] }])).toEqual({ effect: "never", reason: "lacks_role" });
});
