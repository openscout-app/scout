import { decideNativeToolSupervisor } from "./permission-supervisor.js";
import { permissionHistory, saveHistoricalRule } from "./continuation/permission-history.js";
import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  appendContinuationAudit,
  loadContinuationPolicy,
  rolledContinuationAuditFiles,
  rotateContinuationAudit,
  type ContinuationAuditEntry,
} from "./continuation/grants.js";
import {
  NO_PERMISSION_VERDICT,
  appendPermissionRule,
  dryRunPermissionRule,
  permissionRecordRow,
  permissionRulesView,
  permissionStats,
  readContinuationAudit,
  readPermissionLog,
  readPermissionMode,
  resetContinuationAuditCache,
} from "./continuation/permission-log.js";
import { DEFAULT_PERMISSION_RULES, SAFETY_HOLD_RULES } from "./continuation/rules.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
function scratch(): { dir: string; audit: string; policy: string } {
  const dir = mkdtempSync(join(tmpdir(), "scout-permission-log-"));
  dirs.push(dir);
  return { dir, audit: join(dir, "logs", "continuation-audit.jsonl"), policy: join(dir, "continuation-policy.json") };
}

const project = "/work/app";
function line(overrides: Partial<ContinuationAuditEntry>): ContinuationAuditEntry {
  return {
    at: 1_000, outcome: "sent", backend: "native:antigravity", sessionId: "s1", projectRoot: project, tool: "run_command",
    level: "workspace", grant: `project:${project}`, command: "bun test", risk: "workspace", keys: null, source: "rules",
    reason: "workspace continues workspace", ...overrides,
  };
}

describe("the record", () => {
  test("reads lines written before decision existed: an automatic send is approved by mode:auto, an operator one is answered", () => {
    expect(permissionRecordRow(line({}))).toMatchObject({ decision: "approved", rule: "mode:auto", list: "mode", via: "watcher" });
    expect(permissionRecordRow(line({ grant: "operator:companion", backend: "tmux" }))).toMatchObject({ decision: "answered", via: "mac-companion", rule: "operator" });
    expect(permissionRecordRow(line({ outcome: "attempt" }))).toBeNull();
    expect(permissionRecordRow(line({ outcome: "claimed-elsewhere" }))).toBeNull();
  });

  test("carries the escalation signal, filters by it, and counts the asks it caused and how they were answered", () => {
    const { audit } = scratch();
    const signal = { signal: "agent-config", signalLine: "Changes .claude/ (.claude/settings.json)" };
    appendContinuationAudit(line({ at: 1, outcome: "asked", decision: "asked", ...signal, held: true }), audit);
    appendContinuationAudit(line({ at: 2, decision: "answered", answer: "once", grant: "operator:ios", ...signal, held: true }), audit);
    appendContinuationAudit(line({ at: 3, outcome: "asked", decision: "asked", signal: "push-scope", signalLine: "Pushes straight to main on origin" }), audit);
    appendContinuationAudit(line({ at: 4, decision: "answered", answer: "deny", grant: "operator:ios", signal: "push-scope" }), audit);
    appendContinuationAudit(line({ at: 5, decision: "approved" }), audit);
    expect(readPermissionLog({ signal: "agent-config" }, audit).map((row) => [row.at, row.held, row.signalLine])).toEqual([
      [2, true, signal.signalLine], [1, true, signal.signalLine],
    ]);
    expect(permissionStats({ since: 0, until: 10 }, audit).bySignal.map(({ signal, total, held, yes, no }) => ({ signal, total, held, yes, no }))).toEqual([
      { signal: "agent-config", total: 1, held: 1, yes: 1, no: 0 },
      { signal: "push-scope", total: 1, held: 0, yes: 0, no: 1 },
    ]);
  });

  test("an unassessed request is distinct from a default-mode verdict even in earlier logs", () => {
    const { audit } = scratch();
    const unassessed = line({
      decision: "asked", outcome: "asked", backend: "managed", risk: "unknown", command: null,
      reason: "no supervisor", list: "mode", rule: "mode:default",
    });
    appendContinuationAudit(unassessed, audit);
    appendContinuationAudit({ ...unassessed, at: 2_000, reason: "no project continuation grant" }, audit);
    appendContinuationAudit({ ...unassessed, at: 3_000, rule: "Read(private)", list: "ask" }, audit);
    const [explicit, defaultMode, missing] = readPermissionLog({}, audit);
    expect(explicit).toMatchObject({ rule: "Read(private)", list: "ask" });
    expect(defaultMode).toMatchObject({ rule: "mode:default", list: "mode" });
    expect(missing).toMatchObject({ decision: "asked", rule: "no verdict", list: "unassessed", label: "no verdict" });
    const current = permissionRecordRow({ ...unassessed, ...NO_PERMISSION_VERDICT, reason: "Tool inputs unavailable" });
    expect(current).toMatchObject({ decision: "asked", rule: missing.rule, list: missing.list, label: missing.label });
    expect(readPermissionLog({ rule: "mode:default" }, audit).map(row => row.at)).toEqual([2_000]);
    expect(permissionRecordRow({ ...unassessed, decision: "answered", rule: "operator", list: "operator" })?.rule).toBe("operator");
  });

  test("filters by decision, agent, rule and window, newest first", () => {
    const { audit } = scratch();
    appendContinuationAudit(line({ at: 1, decision: "approved", rule: "Bash(bun test:*)", list: "allow", agentId: "a1", agentName: "Pixel" }), audit);
    appendContinuationAudit(line({ at: 2, outcome: "asked", decision: "asked", rule: "Bash(git push:*)", list: "ask", command: "git push", agentId: "a2", agentName: "Satie" }), audit);
    appendContinuationAudit(line({ at: 3, outcome: "denied", decision: "denied", rule: "Bash(rm -rf:*)", list: "deny", command: "rm -rf x", agentId: "a2" }), audit);
    appendContinuationAudit(line({ at: 4, decision: "answered", answer: "once", via: "ios", rule: "operator", list: "operator", agentId: "a2" }), audit);
    writeFileSync(audit, `${readFileSync(audit, "utf8")}{torn\n`);
    expect(readPermissionLog({}, audit).map((row) => row.at)).toEqual([4, 3, 2, 1]);
    expect(readPermissionLog({ decision: "asked" }, audit).map((row) => row.rule)).toEqual(["Bash(git push:*)"]);
    expect(readPermissionLog({ agent: "pix" }, audit).map((row) => row.at)).toEqual([1]);
    expect(readPermissionLog({ since: 2, until: 3 }, audit).map((row) => row.at)).toEqual([3, 2]);
    expect(readPermissionLog({ via: "ios" }, audit)).toHaveLength(1);

    const stats = permissionStats({ since: 0 }, audit, 10);
    expect(stats.total).toBe(4);
    expect(stats.byDecision).toEqual({ approved: 1, asked: 1, denied: 1, closed: 0, answered: 1 });
    expect(stats.byAgent[0]).toMatchObject({ agentId: "a2", agentName: "Satie", total: 3 });
    expect(stats.byRule.map((rule) => rule.rule)).toContain("Bash(rm -rf:*)");
    expect(stats.byVia).toEqual(expect.arrayContaining([{ via: "watcher", total: 1 }, { via: "ios", total: 1 }]));
  });
});

describe("rotation", () => {
  test("rolls the live file into a gzipped segment the reader still sees, and prunes segments past retention", () => {
    const { audit } = scratch();
    for (let index = 0; index < 20; index++) appendContinuationAudit(line({ at: index }), audit);
    rotateContinuationAudit(audit, { maxBytes: 100, now: Date.UTC(2026, 10, 27) });
    expect(rolledContinuationAuditFiles(audit)).toHaveLength(1);
    appendContinuationAudit(line({ at: 99 }), audit);
    expect(readPermissionLog({ limit: 100 }, audit)).toHaveLength(21);

    const [segment] = rolledContinuationAuditFiles(audit);
    const old = (Date.now() - 50 * 86_400_000) / 1000;
    utimesSync(segment!, old, old);
    for (let index = 0; index < 20; index++) appendContinuationAudit(line({ at: 100 + index }), audit);
    rotateContinuationAudit(audit, { maxBytes: 100 });
    const left = rolledContinuationAuditFiles(audit);
    expect(left).toHaveLength(1);
    expect(left[0]).not.toBe(segment);
  });

  test("a small file is left alone", () => {
    const { audit } = scratch();
    appendContinuationAudit(line({}), audit);
    rotateContinuationAudit(audit);
    expect(readdirSync(join(audit, ".."))).toEqual(["continuation-audit.jsonl"]);
  });
});

describe("rule writes and the dry run", () => {
  test("approve things like this lists the records a rule matches, and where an ask or deny still wins", () => {
    const { audit, policy } = scratch();
    writeFileSync(policy, JSON.stringify({ version: 1, grants: [{ scope: "project", path: project, level: "workspace" }] }));
    appendContinuationAudit(line({ at: 1, outcome: "asked", decision: "asked", command: "bun run site:build" }), audit);
    appendContinuationAudit(line({ at: 2, outcome: "asked", decision: "asked", command: "bun run build && git push" }), audit);
    appendContinuationAudit(line({ at: 3, outcome: "asked", decision: "asked", command: "git push origin main" }), audit);
    const allow = dryRunPermissionRule({ list: "allow", rule: "Bash(bun run *build)" }, loadContinuationPolicy(policy), audit);
    expect(allow.matches.map((row) => row.command)).toEqual(["bun run site:build"]);
    expect(allow.matches[0]?.wouldBe).toBe("allow");

    const push = dryRunPermissionRule({ list: "allow", rule: "Bash(git push:*)" }, loadContinuationPolicy(policy), audit);
    expect(push.matches[0]).toMatchObject({ wouldBe: "unchanged", shadowedBy: { rule: "Bash(git push:*)", list: "ask" } });
  });

  test("a dry run shows an allow that lifts a safety hold, and the record labels it", () => {
    const { audit, policy } = scratch();
    writeFileSync(policy, JSON.stringify({ version: 1, grants: [{ scope: "project", path: project, level: "workspace" }] }));
    // A refusal from before Scout stopped denying on its own, and a hold as it is recorded now.
    appendContinuationAudit(line({ at: 1, outcome: "denied", decision: "denied", command: "rm -rf ./dist", rule: "Bash(rm -rf:*)", list: "deny" }), audit);
    appendContinuationAudit(line({ at: 2, outcome: "asked", decision: "asked", command: "rm -rf ./src", rule: "Bash(rm -rf:*)", list: "ask", ruleScope: "scout-safety" }), audit);
    const narrow = dryRunPermissionRule({ list: "allow", rule: "Bash(rm -rf ./dist:*)", project }, loadContinuationPolicy(policy), audit);
    expect(narrow.matches).toHaveLength(1);
    expect(narrow.matches[0]).toMatchObject({
      command: "rm -rf ./dist", wouldBe: "allow", overrides: ["Bash(rm -rf:*)"],
      wouldBeLabel: "allow Bash(rm -rf ./dist:*) (overrides Scout safety hold Bash(rm -rf:*))",
    });
    const broad = dryRunPermissionRule({ list: "allow", rule: "Bash(*)", project }, loadContinuationPolicy(policy), audit);
    const shadow = { rule: "Bash(rm -rf:*)", list: "ask", scope: "scout-safety" };
    expect(broad.matches.map((row) => row.shadowedBy)).toEqual([shadow, shadow] as never);

    appendContinuationAudit(line({ at: 3, rule: "Bash(rm -rf ./dist:*)", list: "allow", overrides: ["Bash(rm -rf:*)"], command: "rm -rf ./dist" }), audit);
    expect(readPermissionLog({ since: 3 }, audit)[0]?.label).toBe("allow Bash(rm -rf ./dist:*) (overrides Scout safety hold Bash(rm -rf:*))");
    expect(readPermissionLog({ since: 2, until: 2 }, audit)[0]?.label).toBe("Scout safety hold Bash(rm -rf:*)");
    expect(readPermissionLog({ until: 1 }, audit)[0]?.label).toBe("deny Bash(rm -rf:*)");
  });

  test("the first ask rule written keeps the default asks; a project rule changes no grant", () => {
    const { audit, policy } = scratch();
    const grants = [{ scope: "project", path: project, level: "workspace" }];
    writeFileSync(policy, JSON.stringify({ version: 1, allowModel: false, grants }));
    expect(appendPermissionRule({ list: "ask", rule: "Bash(npm publish:*)" }, policy, audit).added).toBe(true);
    expect(appendPermissionRule({ list: "ask", rule: "Bash(npm publish:*)" }, policy, audit).added).toBe(false);
    appendPermissionRule({ list: "allow", rule: "Bash(make preview)", project }, policy, audit);
    appendPermissionRule({ list: "allow", rule: "Bash(make lint)", project: "/work/other" }, policy, audit);
    const raw = JSON.parse(readFileSync(policy, "utf8"));
    expect(raw.permissions.ask).toEqual([...DEFAULT_PERMISSION_RULES.ask, "Bash(npm publish:*)"]);
    expect(raw.projectRules).toEqual({ [project]: { allow: ["Bash(make preview)"] }, "/work/other": { allow: ["Bash(make lint)"] } });
    // A project without a grant does not get one: an `ask` grant would turn Turbo off there.
    expect(raw.grants).toEqual(grants);
    const view = permissionRulesView(loadContinuationPolicy(policy), policy);
    expect(view.status).toBe("ok");
    expect(view.scopes.find((scope) => scope.scope === "policy")?.lists.deny).toEqual([]);
    expect(view.scopes.find((scope) => scope.scope === "scout-safety")?.lists).toEqual({
      allow: [], deny: [], ask: SAFETY_HOLD_RULES.map((rule) => ({ rule, builtin: true })),
    });
  });

  test("the first deny rule written is the only one: Scout copies none of its own into the file", () => {
    const { audit, policy } = scratch();
    appendPermissionRule({ list: "deny", rule: "Bash(npm publish:*)" }, policy, audit);
    expect(JSON.parse(readFileSync(policy, "utf8")).permissions).toEqual({ deny: ["Bash(npm publish:*)"] });
    expect(permissionRulesView(loadContinuationPolicy(policy), policy).diagnostics).toEqual([]);
  });

  test("the rules view points out denies an older Scout copied in, and says which to delete", () => {
    const { policy } = scratch();
    writeFileSync(policy, JSON.stringify({ version: 1, grants: [], permissions: { deny: [...SAFETY_HOLD_RULES, "Bash(npm publish:*)"] } }));
    const view = permissionRulesView(loadContinuationPolicy(policy), policy);
    expect(view.diagnostics).toMatchObject([{ kind: "copied-denies", scope: "policy", fix: expect.stringContaining(`first ${SAFETY_HOLD_RULES.length} entries`) }]);
    // Until then they read as the operator's own, and refuse.
    expect(decideNativeToolSupervisor({ projectRoot: project, cwd: project, toolName: "Bash", toolInput: { command: "sudo ls" } }, loadContinuationPolicy(policy)))
      .toMatchObject({ act: "deny", ruleScope: "policy", reason: "deny rule Bash(sudo:*)" });
  });

  test("the rules view names a ceiling, and what it holds back", () => {
    const { policy } = scratch();
    writeFileSync(policy, JSON.stringify({
      version: 1, ceiling: "workspace", permissions: { defaultMode: "auto" },
      grants: [{ scope: "project", path: project, level: "silent" }, { scope: "project", path: "/work/other", level: "workspace" }],
    }));
    const view = permissionRulesView(loadContinuationPolicy(policy), policy);
    expect(view).toMatchObject({ status: "ok", ceiling: "workspace" });
    expect(view.diagnostics).toMatchObject([{ kind: "ceiling", message: `The ceiling is workspace, so these get workspace at most: Turbo, project:${project} (silent).` }]);
    expect(readPermissionMode(policy)).toMatchObject({ mode: "auto", ceiling: "workspace" });
  });

  test("the views say when there is no file, and when the one there is invalid", () => {
    const { policy } = scratch();
    expect(permissionRulesView(loadContinuationPolicy(policy), policy)).toMatchObject({ status: "missing", diagnostics: [] });
    writeFileSync(policy, JSON.stringify({ version: 1, ceiling: "strict" }));
    const error = `"ceiling" must be one of ask, workspace, unattended, silent`;
    const view = permissionRulesView(loadContinuationPolicy(policy), policy);
    expect(view).toMatchObject({ status: "invalid", error });
    expect(view).not.toHaveProperty("ceiling");
    expect(view.diagnostics).toMatchObject([{ kind: "invalid-policy", message: expect.stringContaining(error), fix: expect.stringContaining(policy) }]);
    expect(readPermissionMode(policy)).toMatchObject({ mode: "default", error });
  });

  test("refuses a malformed rule, an unknown list, a relative project, and a file it cannot read", () => {
    const { audit, policy } = scratch();
    expect(() => appendPermissionRule({ list: "allow", rule: "Bash(" }, policy, audit)).toThrow("Tool(pattern)");
    expect(() => appendPermissionRule({ list: "always" as never, rule: "Bash" }, policy, audit)).toThrow("allow, ask or deny");
    expect(() => appendPermissionRule({ list: "allow", rule: "Bash", project: "app" }, policy, audit)).toThrow("absolute");
    writeFileSync(policy, "{ not json");
    expect(() => appendPermissionRule({ list: "ask", rule: "Bash(curl:*)" }, policy, audit)).toThrow("not valid JSON");
    const broken = JSON.stringify({ version: 1, permissions: { deny: "Bash(curl:*)" } });
    writeFileSync(policy, broken);
    expect(() => appendPermissionRule({ list: "ask", rule: "Bash(curl:*)" }, policy, audit)).toThrow(`"permissions.deny" must be a list of rules`);
    expect(readFileSync(policy, "utf8")).toBe(broken);
  });
});

test("review a past decision and save only a verified project rule for future calls", () => {
  const { audit, policy } = scratch();
  const files = { auditPath: audit, policyPath: policy };
  appendContinuationAudit(line({ requestId: "previous", decision: "answered", answer: "deny", choices: ["once", "deny"] }), audit);
  const original = readFileSync(audit, "utf8");
  const lookup = () => undefined;
  const row = permissionHistory(files, lookup).requests[0]!;
  expect(row).toMatchObject({ answer: "deny", rules: ["Bash(bun test)"], choices: [{ value: "once", label: "Allow once" }, { value: "deny", label: "Deny" }] });
  const rule = { id: row.id, version: row.version!, project, rule: row.rules[0]! };
  for (const mismatch of [{ project: "/other/project" }, { version: "changed" }, { rule: "Bash" }]) {
    expect(() => saveHistoricalRule({ ...rule, ...mismatch }, files, lookup)).toThrow();
  }
  expect(saveHistoricalRule(rule, files, lookup)).toEqual({ added: true });
  expect(saveHistoricalRule(rule, files, lookup)).toEqual({ added: false });
  expect(permissionHistory(files, lookup, row.id).requests[0]).toMatchObject({ answer: "deny", savedRules: ["Bash(bun test)"] });
  expect(dryRunPermissionRule({ list: "allow", rule: rule.rule, project }, loadContinuationPolicy(policy), audit).matches[0]?.wouldBe).toBe("allow");
  const policyAfter = loadContinuationPolicy(policy);
  expect(policyAfter.grants).toEqual([]);
  const future = { projectRoot: project, toolName: "Bash", toolInput: { command: "bun test" } };
  expect(decideNativeToolSupervisor(future, policyAfter)).toMatchObject({ act: "continue", rule: "Bash(bun test)" });
  expect(decideNativeToolSupervisor({ ...future, projectRoot: "/work/elsewhere" }, policyAfter).act).toBe("notify");
  expect(decideNativeToolSupervisor({ ...future, projectRoot: "/work/elsewhere", cwd: project }, policyAfter).act).toBe("notify");
  expect(decideNativeToolSupervisor({ ...future, cwd: "/work/elsewhere" }, policyAfter).act).toBe("notify");
  expect(decideNativeToolSupervisor({ ...future, toolInput: { command: "bun run other" } }, policyAfter).act).toBe("notify");
  expect(readFileSync(audit, "utf8")).toBe(original);
});

test("history excludes live asks and never promotes redactions, truncation or wildcard text as an exact rule", () => {
  const { audit, policy } = scratch();
  const files = { auditPath: audit, policyPath: policy };
  for (const [i, command] of ["cat *", "x".repeat(500), "git [redacted]", "git …"].entries()) {
    appendContinuationAudit(line({ requestId: String(i), command, decision: "answered", answer: "once" }), audit);
  }
  appendContinuationAudit(line({ requestId: "live", decision: "asked", outcome: "asked" }), audit);
  const rows = permissionHistory(files, () => undefined).requests;
  expect(rows).toHaveLength(4);
  expect(rows.every(row => !row.rules.length && !row.choices.length)).toBe(true);
});

test("history offers only rules the watcher can apply without overriding a protected action", () => {
  const { audit, policy } = scratch();
  const files = { auditPath: audit, policyPath: policy };
  for (const command of ["cd app && bun test", "git push origin main", "cat .env", "sudo ls", "rm -rf ./dist", "bun test"]) {
    appendContinuationAudit(line({ requestId: command, command, decision: "answered", answer: "deny" }), audit);
  }
  const history = permissionHistory(files, () => undefined);
  expect(history.requests.filter(row => row.rules.length).map(row => row.title)).toEqual(["bun test"]);
  const offered = history.requests.find(row => row.title === "bun test")!;
  appendPermissionRule({ list: "allow", rule: "Bash(bun:*)", project }, policy, audit);
  expect(permissionHistory(files, () => undefined, offered.id).requests[0]?.rules).toEqual(["Bash(bun test)"]);
  appendPermissionRule({ list: "ask", rule: "Bash(bun test)" }, policy, audit);
  expect(() => saveHistoricalRule({ id: offered.id, project, rule: offered.rules[0]!, version: offered.version! }, files, () => undefined)).toThrow();
});

describe("incremental reads", () => {
  const cold = (audit: string, since = 0) => { resetContinuationAuditCache(); return readContinuationAudit(audit, since); };
  const ats = (entries: ContinuationAuditEntry[]) => entries.map((entry) => entry.at);

  test("appended lines are read without re-reading the file, and match a cold read", () => {
    const { audit } = scratch();
    for (let index = 0; index < 5; index++) appendContinuationAudit(line({ at: index }), audit);
    expect(ats(readContinuationAudit(audit))).toEqual([0, 1, 2, 3, 4]);
    appendContinuationAudit(line({ at: 5 }), audit);
    appendContinuationAudit(line({ at: 6 }), audit);
    const warm = readContinuationAudit(audit);
    expect(ats(warm)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(warm).toEqual(cold(audit));
    expect(ats(readContinuationAudit(audit, 4))).toEqual([4, 5, 6]);
  });

  test("an array handed out never changes when the file grows", () => {
    const { audit } = scratch();
    appendContinuationAudit(line({ at: 1 }), audit);
    const first = readContinuationAudit(audit);
    appendContinuationAudit(line({ at: 2 }), audit);
    readContinuationAudit(audit);
    expect(ats(first)).toEqual([1]);
  });

  test("a line still being written counts once it parses, and is never counted twice", () => {
    const { audit } = scratch();
    appendContinuationAudit(line({ at: 1 }), audit);
    readContinuationAudit(audit);
    const whole = JSON.stringify(line({ at: 2 }));
    appendFileSync(audit, whole.slice(0, 20));
    expect(ats(readContinuationAudit(audit))).toEqual([1]);
    appendFileSync(audit, whole.slice(20));
    // Complete but unterminated: read, not committed.
    expect(ats(readContinuationAudit(audit))).toEqual([1, 2]);
    appendFileSync(audit, "\n");
    appendContinuationAudit(line({ at: 3 }), audit);
    expect(ats(readContinuationAudit(audit))).toEqual([1, 2, 3]);
    expect(ats(cold(audit))).toEqual([1, 2, 3]);
  });

  test("a roll, a pruned segment and a rewritten file read the same as a cold read", () => {
    const { audit } = scratch();
    for (let index = 0; index < 20; index++) appendContinuationAudit(line({ at: index }), audit);
    readContinuationAudit(audit);
    rotateContinuationAudit(audit, { maxBytes: 100, now: Date.UTC(2026, 10, 27) });
    appendContinuationAudit(line({ at: 99 }), audit);
    const rolled = readContinuationAudit(audit);
    expect(rolled).toHaveLength(21);
    expect(rolled).toEqual(cold(audit));

    const [segment] = rolledContinuationAuditFiles(audit);
    rmSync(segment!);
    expect(ats(readContinuationAudit(audit))).toEqual([99]);

    // Truncated and rewritten in place (shorter): read again from the start.
    writeFileSync(audit, `${JSON.stringify(line({ at: 7 }))}\n`);
    expect(ats(readContinuationAudit(audit))).toEqual([7]);
    expect(ats(cold(audit))).toEqual([7]);
  });

  test("the record and its stats read the cached lines the same as cold ones", () => {
    const { audit } = scratch();
    for (let index = 0; index < 30; index++) appendContinuationAudit(line({ at: index, decision: index % 3 === 0 ? "asked" : "approved", outcome: index % 3 === 0 ? "asked" : "sent" }), audit);
    const warm = readPermissionLog({ limit: 10, since: 5 }, audit);
    const warmStats = permissionStats({ since: 0 }, audit, 100);
    resetContinuationAuditCache();
    expect(readPermissionLog({ limit: 10, since: 5 }, audit)).toEqual(warm);
    expect(permissionStats({ since: 0 }, audit, 100)).toEqual(warmStats);
  });
});
