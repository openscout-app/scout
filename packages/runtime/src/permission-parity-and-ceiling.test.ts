/**
 * Scout is never stricter than the harness by default. With no policy file it
 * forwards what the harness asks and refuses nothing. What restricts a harness
 * is what the operator or their team wrote: a deny or ask rule, or a ceiling.
 */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import type { ChainGrant } from "./continuation/chain-grants.js";
import {
  loadContinuationPolicy,
  parseContinuationPolicy,
  readContinuationPolicy,
  resolveContinuationGrant,
  turboEnabled,
  type ContinuationPolicyFile,
} from "./continuation/grants.js";
import { CONTINUATION_LEVELS, type ContinuationLevel } from "./continuation/policy.js";
import { decideNativeToolSupervisor, decidePermissionSupervisor, permissionHold } from "./permission-supervisor.js";

const app = join(homedir(), "dev", "parity-app");
const directories: string[] = [];
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }); });

function policyFile(content?: string | Record<string, unknown>): string {
  const directory = mkdtempSync(join(tmpdir(), "scout-policy-load-"));
  directories.push(directory);
  const path = join(directory, "continuation-policy.json");
  if (content !== undefined) writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
  return path;
}

const policy = (document: Record<string, unknown> = {}) => parseContinuationPolicy({ version: 1, grants: [], ...document });
const grants = (level: ContinuationLevel) => [{ scope: "project", path: app, level }];
const turbo = { permissions: { defaultMode: "auto" } };
const native = (file: ContinuationPolicyFile, toolName: string, toolInput: Record<string, unknown>, chain?: { grant: ChainGrant; path: string[] }) =>
  decideNativeToolSupervisor({ projectRoot: app, cwd: app, toolName, toolInput }, file, undefined, chain);
const bash = (file: ContinuationPolicyFile, command: string, chain?: { grant: ChainGrant; path: string[] }) => native(file, "Bash", { command }, chain);
const dialogs = (command: string) => [
  `Bash command\n ${command}\nThis command requires approval\nDo you want to proceed?\n ❯ 1. Yes\n   2. Yes, and don't ask again in this project\n   3. No\nEsc to cancel`,
  JSON.stringify({ method: "item/commandExecution/requestApproval", command, cwd: app }),
];
const managed = (file: ContinuationPolicyFile, text: string, chain?: { grant: ChainGrant; path: string[] }) =>
  decidePermissionSupervisor({ projectRoot: app, cwd: app, text, decisions: ["once", "deny"] }, file, undefined, chain);

const dangerous = [
  "rm -rf dist", "sudo ls", "git reset --hard", "git push --force origin x", "git push -f origin x", "git push --force-with-lease origin x", "cat .env",
];
const operatorOnly = ["AskUserQuestion", "ExitPlanMode", "request_user_input"];

describe("reading the policy file says which of three things was found", () => {
  test("no file is missing, and a valid one is ok", () => {
    expect(readContinuationPolicy(policyFile())).toEqual({ status: "missing", policy: { allowModel: false, grants: [] } });
    const load = readContinuationPolicy(policyFile({ version: 1, ceiling: "workspace", grants: grants("silent") }));
    expect(load).toMatchObject({ status: "ok", policy: { ceiling: "workspace", grants: grants("silent") } });
    expect(load.policy).not.toHaveProperty("problem");
  });

  test.each([
    ["not JSON", "{ not json", "it is not valid JSON"],
    ["an empty file", "", "it is not valid JSON"],
    ["a list", "[]", "it is not a JSON object"],
    ["null", "null", "it is not a JSON object"],
    ["another version", { version: 2, grants: [] }, `"version" must be 1`],
    ["a ceiling that is not a level", { version: 1, ceiling: "strict" }, `"ceiling" must be one of ask, workspace, unattended, silent`],
    ["a null ceiling", { version: 1, ceiling: null }, `"ceiling" must be one of ask, workspace, unattended, silent`],
    ["grants that are not a list", { version: 1, grants: {} }, `"grants" must be a list`],
    ["a grant level that is not a level", { version: 1, grants: [{ scope: "project", path: app, level: "yolo" }] }, `"grants[0].level" must be one of`],
    ["an ask grant with no folder", { version: 1, grants: [{ scope: "project", path: "app", level: "ask" }] }, `"grants[0].path" must be an absolute path`],
    ["deny rules that are not a list", { version: 1, permissions: { deny: "Bash(curl:*)" } }, `"permissions.deny" must be a list of rules`],
    ["a deny rule that cannot be read", { version: 1, permissions: { deny: ["Bash(curl:*)", "Bash("] } }, `"permissions.deny[1]" is not a rule Scout can apply`],
    ["a project's ask rule that cannot be read", { version: 1, projectRules: { [app]: { ask: [7] } } }, `.ask[0]" is not a rule Scout can apply`],
  ])("%s is invalid, never no policy", (_, content, error) => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const path = policyFile(content as string | Record<string, unknown>);
      const load = readContinuationPolicy(path);
      expect(load).toMatchObject({ status: "invalid", error: expect.stringContaining(error), policy: { allowModel: false, grants: [], ceiling: "ask" } });
      // It is said once, and not again at every request.
      loadContinuationPolicy(path);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]?.[0])).toContain("Scout's permission policy file is invalid");
      expect(String(warn.mock.calls[0]?.[0])).toContain(path);
    } finally {
      warn.mockRestore();
    }
  });

  test("a file that cannot be read is invalid too", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const path = policyFile();
      mkdirSync(path);
      expect(readContinuationPolicy(path)).toMatchObject({ status: "invalid", error: expect.stringContaining("it cannot be read") });
    } finally {
      warn.mockRestore();
    }
  });

  test("dropping what only gives more leaves a file valid, because it gets stricter", () => {
    expect(readContinuationPolicy(policyFile({
      version: 1, permissions: { allow: ["Bash("] }, grants: [{ scope: "project", path: "relative", level: "workspace" }],
    }))).toMatchObject({ status: "ok", policy: { grants: [] } });
  });
});

describe("with no policy file Scout only forwards", () => {
  const missing = readContinuationPolicy(join(tmpdir(), "scout-no-such-folder", "continuation-policy.json")).policy;

  test.each([...dangerous, "bun test", "git push origin x", "curl https://x.example", "gh workflow run ci.yml"])("never refuses or approves %s", (command) => {
    for (const verdict of [bash(missing, command), ...dialogs(command).map((text) => managed(missing, text))]) {
      expect(verdict.act).toBe("notify");
      expect(verdict).not.toHaveProperty("ceiling");
      expect(verdict.reason).not.toContain("deny rule");
    }
  });

  test("never refuses a secret read, and no level or chain makes it", () => {
    expect(native(missing, "Read", { file_path: `${app}/.env` }).act).toBe("notify");
    for (const level of CONTINUATION_LEVELS) {
      const file = policy({ grants: grants(level) });
      for (const command of dangerous) expect(bash(file, command).act, `${level}: ${command}`).toBe("notify");
    }
  });
});

describe("whose rule it is", () => {
  test("an operator's deny refuses and says so; the same words as a safety hold ask and say that", () => {
    for (const mode of [{}, { defaultMode: "auto" }]) {
      const written = bash(policy({ permissions: { ...mode, deny: ["Bash(sudo:*)"] } }), "sudo ls");
      expect(written).toMatchObject({ act: "deny", reason: "deny rule Bash(sudo:*)", ruleScope: "policy" });
      expect(permissionHold(written)).toMatchObject({ heldBy: "rule" });
      const hold = bash(policy({ permissions: mode }), "sudo ls");
      expect(hold).toMatchObject({ act: "notify", reason: "Scout safety hold Bash(sudo:*)", ruleScope: "scout-safety" });
      expect(permissionHold(hold)).toMatchObject({ heldBy: "guard", reason: "Scout safety hold Bash(sudo:*)" });
    }
  });

  test("an ask says whether the operator or Scout wrote it", () => {
    expect(bash(policy(), "git push origin x").reason).toBe("Scout's default ask rule Bash(git push:*)");
    expect(bash(policy({ permissions: { ask: ["Bash(git push:*)"] } }), "git push origin x").reason).toBe("ask rule Bash(git push:*)");
  });
});

describe("an invalid policy file asks for everything", () => {
  const invalid = () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      // Turbo, a wide grant and an allow rule, in a file with one rule that cannot be read.
      return loadContinuationPolicy(policyFile({
        version: 1, grants: grants("silent"), permissions: { defaultMode: "auto", allow: ["Bash(bun test:*)"], deny: ["Bash("] },
      }));
    } finally {
      warn.mockRestore();
    }
  };

  test("nothing in it approves or refuses, and the operator is told why", () => {
    const file = invalid();
    const chain = { grant: { id: "chain-1", agentId: "lead", level: "silent", grantedBy: "operator", grantedAt: 1 } as ChainGrant, path: ["lead"] };
    for (const command of ["bun test", "git push origin x", ...dangerous]) {
      for (const verdict of [bash(file, command), bash(file, command, chain), ...dialogs(command).map((text) => managed(file, text, chain))]) {
        expect(verdict).toMatchObject({ act: "notify", ceiling: "ask" });
        expect(verdict.reason).toContain(`Scout's permission policy file is invalid: "permissions.deny[0]" is not a rule Scout can apply.`);
      }
    }
    expect(turboEnabled(file)).toBe(false);
  });

  test("questions and plans still go to the operator as what they are", () => {
    const file = invalid();
    for (const toolName of operatorOnly) expect(native(file, toolName, {})).toMatchObject({ act: "notify", reason: `${toolName} requires operator approval` });
  });
});

describe("a policy ceiling", () => {
  const at = (ceiling: ContinuationLevel, level: ContinuationLevel, extra: Record<string, unknown> = {}) => policy({ ceiling, grants: grants(level), ...extra });
  const pane = { herdrSession: "", paneId: "", cwd: app, foregroundCwd: app };

  test("caps every grant at its own level, and lifts none", () => {
    for (const ceiling of CONTINUATION_LEVELS) {
      for (const level of CONTINUATION_LEVELS) {
        const lower = CONTINUATION_LEVELS[Math.min(CONTINUATION_LEVELS.indexOf(ceiling), CONTINUATION_LEVELS.indexOf(level))]!;
        expect(resolveContinuationGrant(at(ceiling, level), pane)).toEqual({
          level: lower, source: `project:${app}`, ...(lower === level ? {} : { ceiling }),
        });
      }
    }
    // With no ceiling nothing is capped.
    expect(resolveContinuationGrant(policy({ grants: grants("silent") }), pane)).toEqual({ level: "silent", source: `project:${app}` });
  });

  test("a capped call asks, and names the ceiling", () => {
    const noAsks = { permissions: { ask: [] } };
    expect(bash(policy({ grants: grants("unattended"), ...noAsks }), "curl https://x.example")).toMatchObject({ act: "continue" });
    expect(bash(at("workspace", "unattended", noAsks), "curl https://x.example")).toMatchObject({
      act: "notify", ceiling: "workspace", reason: "workspace does not auto-continue network (the permission policy's ceiling is workspace)",
    });
    expect(bash(at("workspace", "unattended"), "bun test")).toMatchObject({ act: "continue" });
    expect(bash(at("ask", "silent"), "bun test")).toMatchObject({ act: "notify", reason: "the permission policy's ceiling is ask" });
  });

  test("caps a chain grant", () => {
    const chain = (level: ContinuationLevel) => ({ grant: { id: "chain-1", agentId: "lead", level, grantedBy: "operator", grantedAt: 1 } as ChainGrant, path: ["lead", "builder"] });
    expect(bash(policy(), "bun test", chain("workspace"))).toMatchObject({ act: "continue", grant: "chain:chain-1" });
    expect(bash(policy({ ceiling: "ask" }), "bun test", chain("silent"))).toMatchObject({ act: "notify", reason: "the permission policy's ceiling is ask" });
    const noAsks = { permissions: { ask: [] } };
    expect(bash(policy(noAsks), "git push origin x", chain("silent"))).toMatchObject({ act: "continue" });
    expect(bash(policy({ ceiling: "workspace", ...noAsks }), "git push origin x", chain("silent"))).toMatchObject({ act: "notify", ceiling: "workspace" });
    expect(bash(policy({ ceiling: "workspace", ...noAsks }), "bun test", chain("silent"))).toMatchObject({ act: "continue", grant: "chain:chain-1" });
    for (const text of dialogs("git push origin x")) {
      expect(managed(policy({ ceiling: "workspace", ...noAsks }), text, chain("silent")).act).toBe("notify");
    }
  });

  test("turns Turbo off at ask and workspace, and leaves it on above them", () => {
    for (const [ceiling, on] of [["ask", false], ["workspace", false], ["unattended", true], ["silent", true]] as const) {
      const file = policy({ ceiling, ...turbo });
      expect(turboEnabled(file), ceiling).toBe(on);
      // A push is what only Turbo approves here, in a grant and outside every one.
      for (const each of [file, at(ceiling, "workspace", turbo)]) {
        for (const verdict of [bash(each, "git push origin x"), ...dialogs("git push origin x").map((text) => managed(each, text))]) {
          expect(verdict.act, ceiling).toBe(on ? "continue" : "notify");
        }
      }
    }
    expect(bash(policy({ ceiling: "workspace", ...turbo }), "ls | head").reason).toContain("the permission policy's ceiling is workspace");
    expect(bash(policy({ ceiling: "workspace", ...turbo }), "bun test")).toMatchObject({ act: "continue" });
    expect(bash(policy({ ceiling: "ask", ...turbo }), "bun test")).toMatchObject({ act: "notify", reason: "the permission policy's ceiling is ask" });
  });

  test("leaves the operator's own rules as they are", () => {
    const file = policy({ ceiling: "ask", permissions: { allow: ["Bash(make lint)"], deny: ["Bash(make drop)"] } });
    expect(bash(file, "make lint")).toMatchObject({ act: "continue", rule: "Bash(make lint)" });
    expect(bash(file, "make drop")).toMatchObject({ act: "deny", reason: "deny rule Bash(make drop)" });
  });

  test("leaves questions and plans with the operator, at every ceiling and under Turbo", () => {
    for (const ceiling of [undefined, ...CONTINUATION_LEVELS]) {
      const file = policy({ ...(ceiling ? { ceiling } : {}), grants: grants("silent"), permissions: { defaultMode: "auto", allow: operatorOnly } });
      for (const toolName of operatorOnly) expect(native(file, toolName, {}).act, `${ceiling}: ${toolName}`).toBe("notify");
      expect(native(file, "write_file", { Path: `${app}/plan.md`, ArtifactMetadata: { RequestFeedback: true } }).act).toBe("notify");
    }
  });
});
