import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { OPERATOR_ONLY_EFFECTS } from "@openscout/protocol";
import { DeputyEvaluator } from "./deputy-evaluator.js";

const request = { effect: "retry_harness_start", scope: "flight:1" };
const rule = {
  ...request, id: "retry-once", authoredBy: "operator", createdAt: 1_000,
  dryRunOnly: false, undo: { reversible: true, undoAction: "cancel_retry" },
};
const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "deputy-"));
  homes.push(home);
  const path = join(home, "deputy.json");
  const configure = (...rules: unknown[]) => writeFileSync(path, JSON.stringify({ version: 1, rules }));
  const evaluator = new DeputyEvaluator({ home, now: () => 2_000 });
  return { home, path, configure, evaluator };
}

test("preview reloads host policy, forces dry run and leaves no side effects", () => {
  const { home, path, configure, evaluator } = fixture();
  expect(evaluator.preview(request).verdict).toBe("deny_no_rule");
  configure({ ...rule, undo: { reversible: true, undoCommand: `touch ${join(home, "unexpected")}` } });
  expect(evaluator.preview(request)).toEqual({
    verdict: "dry_run_allow", tier: 2, requiresOperator: true, matchedRuleId: "retry-once",
    reason: "Rule retry-once matches retry_harness_start in flight:1. Dry run only.",
  });
  expect(evaluator.lease(rule.id)).toMatchObject({ fireCount: 0, undoCount: 0 });
  expect(readdirSync(home)).toEqual(["deputy.json"]);
  configure({ ...rule, expiresAt: 2_000 });
  expect(evaluator.recordApproved(request, "stale").verdict).toBe("deny_expired_lease");
  configure({ ...rule, undo: undefined });
  expect(evaluator.preview(request).verdict).toBe("deny_missing_undo");
  configure();
  expect(evaluator.preview(request).verdict).toBe("deny_no_rule");
  writeFileSync(path, "{");
  expect(() => evaluator.preview(request)).toThrow();
});

test("only approved evaluations count, undo is idempotent and renewal starts fresh", () => {
  const { home, configure, evaluator } = fixture();
  configure({ ...rule, dryRunOnly: true });
  expect(evaluator.recordApproved(request, "eval-1").verdict).toBe("dry_run_allow");
  configure(rule);
  expect(evaluator.recordPreview(request).verdict).toBe("dry_run_allow");
  expect(evaluator.lease(rule.id).fireCount).toBe(0);
  expect(evaluator.recordApproved(request, "eval-1").verdict).toBe("allow");
  expect(() => evaluator.recordApproved(request, "eval-1")).toThrow();
  expect(evaluator.lease(rule.id)).toMatchObject({ fireCount: 1, undoCount: 0 });
  expect(() => evaluator.recordUndo("not-approved")).toThrow();
  evaluator.recordUndo("eval-1");
  evaluator.recordUndo("eval-1");
  expect(new DeputyEvaluator({ home }).lease(rule.id)).toMatchObject({ fireCount: 1, undoCount: 1 });
  const log = readFileSync(join(home, "logs", "deputy-evaluations.jsonl"), "utf8");
  expect(log.trim().split("\n").map(line => JSON.parse(line).kind)).toEqual(["preview", "approved", "undo"]);
  expect(log).not.toContain("cancel_retry");
  configure({ ...rule, createdAt: 2_000 });
  expect(evaluator.lease(rule.id)).toMatchObject({ fireCount: 0, undoCount: 0 });
});

test("even explicit recording cannot approve forbidden effects", () => {
  const { home, configure, evaluator } = fixture();
  for (const effect of OPERATOR_ONLY_EFFECTS) {
    configure(rule, { ...rule, id: "forged", effect });
    expect(evaluator.recordApproved({ ...request, effect }, effect).verdict).toBe("deny_operator_only");
    expect(evaluator.recordApproved({ ...request, effects: [effect] }, effect).verdict).toBe("deny_operator_only");
  }
  expect(readdirSync(home)).toEqual(["deputy.json"]);
});

test("rejects symlinked policy or log, tolerates torn JSONL lines and never double-counts", () => {
  const { home, path, configure, evaluator } = fixture();
  const outside = mkdtempSync(join(tmpdir(), "deputy-outside-"));
  homes.push(outside);
  const externalPolicy = join(outside, "deputy.json");
  writeFileSync(externalPolicy, JSON.stringify({ version: 1, rules: [rule] }));
  symlinkSync(externalPolicy, path);
  expect(() => evaluator.listLeases()).toThrow();
  expect(() => evaluator.preview(request)).toThrow();
  rmSync(path);

  configure({ ...rule, fireCount: 7, undoCount: 3 });
  expect(evaluator.recordApproved(request, "eval-1").verdict).toBe("allow");
  const logPath = join(home, "logs", "deputy-evaluations.jsonl");
  const firstLine = readFileSync(logPath, "utf8").trim();
  writeFileSync(logPath, [firstLine, firstLine, '{"kind":"approved","broken', "", "null"].join("\n"));
  expect(evaluator.lease(rule.id)).toMatchObject({ fireCount: 1, undoCount: 0 });
  evaluator.recordUndo("eval-1");
  expect(evaluator.lease(rule.id)).toMatchObject({ fireCount: 1, undoCount: 1 });

  rmSync(logPath);
  symlinkSync(join(outside, "stolen.jsonl"), logPath);
  expect(() => evaluator.recordPreview(request)).toThrow();
});

test("listing folds each lease's history once, reports invalid slots and observes exact expiry", () => {
  const { path, configure, evaluator } = fixture();
  expect(evaluator.listLeases()).toEqual({ leases: [], invalid: [] });
  configure(rule);
  evaluator.recordApproved(request, "eval-1");
  evaluator.recordUndo("eval-1");
  configure(
    { ...rule, expiresAt: 2_000 }, null,
    { ...rule, id: "next", scope: "flight:2", expiresAt: 2_001, fireCount: 5, undoCount: 1 },
    { ...rule, id: "later", scope: "flight:3", createdAt: 2_001 },
    { ...rule, id: "missing-undo", scope: "flight:4", undo: undefined },
  );
  const before = readFileSync(path, "utf8");
  const { leases, invalid } = evaluator.listLeases();
  expect(leases).toMatchObject([
    { id: rule.id, expired: true, remainingMs: 0, fireCount: 1, undoCount: 1 },
    { id: "next", expired: false, pending: false, remainingMs: 1, fireCount: 0, undoCount: 0 },
    { id: "later", expired: false, pending: true, fireCount: 0, undoCount: 0 },
  ]);
  expect(invalid.map(item => item.index)).toEqual([1, 4]);
  expect(invalid[1]!.reason).toContain("undo");
  expect(readFileSync(path, "utf8")).toBe(before);
  for (const duplicate of [{ id: rule.id }, { ...rule, id: "other" }]) {
    configure(rule, duplicate);
    expect(evaluator.listLeases()).toMatchObject({ leases: [], invalid: [{ index: 0 }, { index: 1 }] });
  }
});

test("listing cannot present leases as active with an invalid clock", () => {
  const { home, configure } = fixture();
  configure(rule);
  for (const now of [NaN, Infinity, 1234.5]) {
    expect(() => new DeputyEvaluator({ home, now: () => now }).listLeases()).toThrow("clock");
  }
});

test("listing fails closed on a corrupt, oversized or non-regular policy", () => {
  const { path, evaluator } = fixture();
  for (const text of ["{", '{"version":2,"rules":[]}', " ".repeat(1024 * 1024) + '{"version":1,"rules":[]}']) {
    writeFileSync(path, text);
    expect(() => evaluator.listLeases()).toThrow();
  }
  rmSync(path);
  mkdirSync(path);
  expect(() => evaluator.listLeases()).toThrow("regular file");
});
