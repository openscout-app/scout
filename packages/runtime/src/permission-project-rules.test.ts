/**
 * Rules saved for a project, and what a linked worktree takes from its
 * repository: the grant and the rules, never the main checkout's folder.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import {
  appendContinuationAudit, loadContinuationPolicy, parseContinuationPolicy, resolveContinuationGrant, type ContinuationPolicyFile,
} from "./continuation/grants.js";
import { permissionHistory, saveHistoricalRule } from "./continuation/permission-history.js";
import { appendPermissionRule, dryRunPermissionRule, permissionRulesView } from "./continuation/permission-log.js";
import type { PermissionList } from "./continuation/rules.js";
import { claudePermissionModeArgsForProject } from "./claude-permission-mode.js";
import { decideNativeToolSupervisor, decidePermissionSupervisor } from "./permission-supervisor.js";
import { execSystemFile } from "./system-probes/exec.js";

const home = realpathSync(mkdtempSync(join(tmpdir(), "scout-project-rules-")));
const main = join(home, "dev", "app");
const trees = join(home, "trees");
const worktree = join(trees, "feature");
const other = join(trees, "other");
const nested = join(main, "nested-trees", "inner");
const forged = join(trees, "forged");
const submodule = join(trees, "submodule");
const policyPath = join(home, "policy.json");
const auditPath = join(home, "audit.jsonl");

beforeAll(async () => {
  for (const folder of ["packages/web/src", "src", "restricted"]) mkdirSync(join(main, folder), { recursive: true });
  const git = (...args: string[]) => execSystemFile("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: main, timeoutMs: 20_000 });
  await git("init", "-q", "-b", "main");
  await git("commit", "-q", "--allow-empty", "-m", "Start");
  for (const tree of [worktree, other, nested]) await git("worktree", "add", "-q", "--detach", tree);
  for (const folder of ["packages/web/src", "src", "restricted"]) mkdirSync(join(worktree, folder), { recursive: true });
  symlinkSync(main, join(worktree, "main-link"));
  symlinkSync(join(main, "new-file.ts"), join(worktree, "dangling-link"));
  mkdirSync(forged);
  writeFileSync(join(forged, ".git"), `gitdir: ${join(main, ".git", "worktrees", "feature")}\n`);
  mkdirSync(submodule);
  mkdirSync(join(main, ".git", "modules", "submodule"), { recursive: true });
  writeFileSync(join(submodule, ".git"), `gitdir: ${join(main, ".git", "modules", "submodule")}\n`);
});
afterAll(() => rmSync(home, { recursive: true, force: true }));
beforeEach(() => { for (const file of [policyPath, auditPath]) rmSync(file, { force: true }); });

const policy = (document: Record<string, unknown>) => parseContinuationPolicy({ version: 1, ...document });
const grant = (path: string, level: string, permissions?: Record<string, string[]>) => ({ scope: "project", path, level, ...(permissions ? { permissions } : {}) });
const turbo = { defaultMode: "auto" };
const call = (file: ContinuationPolicyFile, cwd: string, toolName: string, toolInput: Record<string, unknown>, projectRoot = cwd) =>
  decideNativeToolSupervisor({ projectRoot, cwd, toolName, toolInput }, file);
const bash = (file: ContinuationPolicyFile, cwd: string, command: string, projectRoot = cwd) => call(file, cwd, "Bash", { command }, projectRoot);
const write = (file: ContinuationPolicyFile, cwd: string, path: string, projectRoot = cwd) => call(file, cwd, "Write", { file_path: path }, projectRoot);
const level = (file: ContinuationPolicyFile, cwd: string, foregroundCwd = cwd) => resolveContinuationGrant(file, { herdrSession: "", paneId: "", cwd, foregroundCwd });
const save = (list: PermissionList, rule: string, project: string) => appendPermissionRule({ list, rule, project }, policyPath, auditPath);
const written = () => JSON.parse(readFileSync(policyPath, "utf8"));
/** The flag a grant adds for an operator who set no mode of their own in Claude. */
const claudeFloor = (projectPath: string, launchArgs: readonly string[], file: ContinuationPolicyFile) =>
  claudePermissionModeArgsForProject(projectPath, launchArgs, file, null);

describe("saving a project rule", () => {
  // Turbo judges under any grant that is not `ask`; this one covers the whole fixture.
  const start = { version: 1, allowModel: false, grants: [grant(home, "workspace")], permissions: turbo };
  const outcomes = { allow: "continue", ask: "notify", deny: "deny" } as const;

  test.each(["allow", "ask", "deny"] as const)("an %s rule keeps Turbo on, in subfolders and linked worktrees too", (list) => {
    writeFileSync(policyPath, JSON.stringify(start));
    expect(save(list, "Bash(make ship:*)", join(worktree, "packages", "web"))).toMatchObject({ added: true, dryRun: { scope: `project:${main}` } });
    // Saved once, from anywhere in the repository.
    for (const project of [main, join(main, "packages"), worktree, other]) expect(save(list, "Bash(make ship:*)", project).added).toBe(false);
    expect(written()).toEqual({ ...start, projectRules: { [main]: { [list]: ["Bash(make ship:*)"] } } });

    const file = loadContinuationPolicy(policyPath);
    for (const cwd of [main, join(main, "packages", "web"), worktree, join(worktree, "packages", "web"), other, nested]) {
      expect(bash(file, cwd, "make ship now")).toMatchObject({ act: outcomes[list], list, rule: "Bash(make ship:*)", ruleScope: `project:${main}` });
      // Turbo still decides everything the rule does not name.
      expect(bash(file, cwd, "deploy --now")).toMatchObject({ act: "continue", list: "mode", rule: "mode:auto" });
    }
    for (const cwd of [forged, submodule, trees]) expect(bash(file, cwd, "make ship now").list).toBe("mode");
  });

  test.each(["allow", "ask", "deny"] as const)("an %s rule keeps Turbo on for a project no grant covers", (list) => {
    // Turbo takes folders under the home folder without a grant. Nothing is created there.
    const project = join(homedir(), "scout-project-rules-fixture", "app");
    writeFileSync(policyPath, JSON.stringify({ ...start, grants: [] }));
    save(list, "Bash(make ship:*)", project);
    expect(written()).toEqual({ ...start, grants: [], projectRules: { [project]: { [list]: ["Bash(make ship:*)"] } } });
    for (const cwd of [project, join(project, "packages", "web")]) {
      expect(bash(loadContinuationPolicy(policyPath), cwd, "make ship now")).toMatchObject({ act: outcomes[list], list });
      expect(bash(loadContinuationPolicy(policyPath), cwd, "deploy --now")).toMatchObject({ act: "continue", rule: "mode:auto", grant: "default" });
    }
  });

  test("a folder outside git keeps its rules under its own path, and a grant there is left as it was", () => {
    const plain = join(home, "plain");
    writeFileSync(policyPath, JSON.stringify({ ...start, grants: [grant(plain, "workspace")] }));
    save("deny", "Bash(make ship:*)", plain);
    expect(written()).toMatchObject({ grants: [grant(plain, "workspace")], projectRules: { [plain]: { deny: ["Bash(make ship:*)"] } } });
  });

  test("rules an older Scout saved as projectAllows still apply and are not saved twice", () => {
    const legacy = { ...start, grants: [], permissions: {}, projectAllows: { [main]: ["Bash(make ship:*)"] } };
    writeFileSync(policyPath, JSON.stringify(legacy));
    expect(loadContinuationPolicy(policyPath).projectRules).toEqual({ [main]: { allow: ["Bash(make ship:*)"] } });
    expect(save("allow", "Bash(make ship:*)", worktree).added).toBe(false);
    expect(written()).toEqual(legacy);
    save("allow", "Bash(make lint)", worktree);
    expect(loadContinuationPolicy(policyPath).projectRules).toEqual({ [main]: { allow: ["Bash(make lint)", "Bash(make ship:*)"] } });
    expect(bash(loadContinuationPolicy(policyPath), join(worktree, "src"), "make ship now").act).toBe("continue");
  });

  test("refuses a projectRules value it cannot add to, and changes nothing", () => {
    for (const projectRules of ["all", [], { [main]: [] }]) {
      const before = JSON.stringify({ ...start, projectRules });
      writeFileSync(policyPath, before);
      expect(() => save("deny", "Bash(make ship:*)", main)).toThrow("must be an object");
      expect(readFileSync(policyPath, "utf8")).toBe(before);
    }
  });

  test("relative paths in a rule start at the folder it was saved for", () => {
    const file = policy({ ...start, projectRules: { [main]: { deny: ["Edit(src/keys.ts)", `Edit(/${join(main, "src", "named.ts")})`] } } });
    for (const root of [main, worktree]) {
      for (const cwd of [root, join(root, "packages", "web")]) {
        expect(write(file, cwd, join(root, "src", "keys.ts")).act).toBe("deny");
        expect(write(file, cwd, join(root, "src", "named.ts")).act).toBe("deny");
        expect(write(file, cwd, join(root, "src", "fine.ts")).act).toBe("continue");
      }
    }
    // An allow for `src/` is not one for every folder called `src`.
    const allow = policy({ projectRules: { [main]: { allow: ["Edit(src/**)"] } } });
    for (const root of [main, worktree]) {
      const web = join(root, "packages", "web");
      expect(write(allow, web, join(root, "src", "a.ts")).act).toBe("continue");
      expect(write(allow, web, join(web, "src", "a.ts")).act).toBe("notify");
    }
  });

  test("the dry run and the saved history reach the repository's worktrees", () => {
    const line = { outcome: "sent", decision: "answered", answer: "once", grant: "operator:ios", tool: "Bash", level: "ask", risk: "unknown", keys: null, source: "rules", reason: "asked" } as const;
    for (const [at, projectRoot] of [main, worktree, forged].entries()) {
      appendContinuationAudit({ ...line, at: at + 1, requestId: `r${at}`, projectRoot, command: "make ship now" }, auditPath);
    }
    const dryRun = dryRunPermissionRule({ list: "deny", rule: "Bash(make ship:*)", project: worktree }, policy({}), auditPath);
    expect(dryRun.matches.map((row) => row.project)).toEqual([worktree, main]);

    const files = { policyPath, auditPath };
    const row = permissionHistory(files, () => undefined, "r1").requests[0]!;
    expect(row.rules).toEqual(["Bash(make ship now)"]);
    const input = { id: row.id, version: row.version!, project: worktree, rule: row.rules[0]! };
    expect(saveHistoricalRule(input, files, () => undefined)).toEqual({ added: true });
    expect(written().projectRules).toEqual({ [main]: { allow: ["Bash(make ship now)"] } });
    expect(permissionHistory(files, () => undefined, "r0").requests[0]?.savedRules).toEqual(["Bash(make ship now)"]);
  });
});

describe("which grant a linked worktree gets", () => {
  test("its own, then its repository's, then a broad folder's", () => {
    const broad = grant(trees, "silent");
    const repo = grant(main, "workspace");
    expect(level(policy({ grants: [broad] }), worktree)).toEqual({ level: "silent", source: `project:${trees}` });
    expect(level(policy({ grants: [broad, repo] }), join(worktree, "src"))).toEqual({ level: "workspace", source: `project:${main}`, worktree });
    expect(level(policy({ grants: [broad, repo, grant(worktree, "unattended")] }), worktree)).toEqual({ level: "unattended", source: `project:${worktree}` });
    // A grant on a subfolder of the repository holds in the same subfolder of the worktree.
    const inner = policy({ grants: [broad, repo, grant(join(main, "restricted"), "ask")] });
    expect(level(inner, join(worktree, "restricted")).level).toBe("ask");
    expect(write(inner, worktree, "restricted/notes.md").act).toBe("notify");
    expect(write(inner, worktree, "src/notes.md").act).toBe("continue");
    // A grant on a folder that merely holds the repository says nothing about a worktree elsewhere.
    expect(level(policy({ grants: [grant(join(home, "dev"), "workspace")] }), worktree).source).toBe("default");
  });

  test("a stricter repository beats a broad folder, by level or by rule", () => {
    const broad = grant(trees, "workspace");
    expect(bash(policy({ grants: [broad] }), worktree, "bun test").act).toBe("continue");
    expect(bash(policy({ grants: [broad, grant(main, "ask")] }), worktree, "bun test").act).toBe("notify");
    expect(bash(policy({ grants: [broad], projectRules: { [main]: { deny: ["Bash(bun test:*)"] } } }), worktree, "bun test").act).toBe("deny");
    // Also for a session that runs from the broad folder.
    expect(write(policy({ grants: [broad, grant(main, "ask")] }), trees, join(worktree, "src", "a.ts")).act).toBe("notify");
  });

  test("ask and deny rules add up across the worktree, the repository, broad folders and the file", () => {
    const file = policy({
      permissions: { ...turbo, deny: ["Bash(global:*)"] },
      grants: [grant(trees, "workspace", { ask: ["Bash(broad:*)"] }), grant(main, "workspace", { deny: ["Bash(repo-grant:*)"] })],
      projectRules: { [worktree]: { ask: ["Bash(own:*)"] }, [main]: { deny: ["Bash(repo:*)"] }, [join(home, "dev")]: { ask: ["Bash(above-repo:*)"], allow: ["Bash(above-allow:*)"] } },
    });
    const acts = Object.fromEntries(["global", "broad", "repo-grant", "own", "repo", "above-repo"].map((name) => [name, bash(file, worktree, `${name} x`).act]));
    expect(acts).toEqual({ global: "deny", broad: "notify", "repo-grant": "deny", own: "notify", repo: "deny", "above-repo": "notify" });
    expect(bash(file, worktree, "above-allow x").list).toBe("mode");
  });

  test("a narrower grant keeps its say over a repository's allow rule", () => {
    const projectRules = { [main]: { allow: ["Bash(make ship:*)"] } };
    expect(bash(policy({ projectRules }), worktree, "make ship now").act).toBe("continue");
    expect(bash(policy({ projectRules, grants: [grant(trees, "ask")] }), worktree, "make ship now").act).toBe("continue");
    expect(bash(policy({ projectRules, grants: [grant(worktree, "ask")] }), worktree, "make ship now").act).toBe("notify");
  });

  test("a forged .git file, a submodule and a link out of the worktree inherit nothing", () => {
    const file = policy({ grants: [grant(main, "silent")], projectRules: { [main]: { allow: ["Bash(make ship:*)"] } } });
    const elsewhere = join(home, "elsewhere");
    mkdirSync(elsewhere, { recursive: true });
    if (!existsSync(join(worktree, "way-out"))) symlinkSync(elsewhere, join(worktree, "way-out"));
    for (const cwd of [forged, submodule, join(worktree, "way-out")]) {
      expect(level(file, cwd)).toEqual({ level: "ask", source: "default" });
      expect(bash(file, cwd, "bun test").act).toBe("notify");
      expect(bash(file, cwd, "make ship now").act).toBe("notify");
    }
    expect(bash(file, worktree, "bun test").act).toBe("continue");
  });
});

describe("an inherited grant stays inside the worktree", () => {
  const outside = (cwd = worktree) => [join(main, "src", "a.ts"), "main-link/src/a.ts", join(cwd, "main-link", "src", "a.ts"), join(cwd, "dangling-link"), "../../dev/app/src/a.ts", join(other, "a.ts")];

  test.each(["workspace", "unattended", "silent"])("%s writes in the worktree, never in the main checkout", (name) => {
    for (const grants of [[grant(main, name)], [grant(main, name, { allow: ["Edit", "Bash(cp:*)", "Bash(make:*)"] })]]) {
      const file = policy({ grants });
      expect(write(file, worktree, "src/a.ts").act).toBe("continue");
      expect(write(file, worktree, join(worktree, "src", "a.ts")).act).toBe("continue");
      for (const path of outside()) expect([path, write(file, worktree, path).act]).toEqual([path, "notify"]);
    }
    // Reading through the link leaves the worktree as well.
    expect(bash(policy({ grants: [grant(main, name)] }), worktree, "cat main-link/README.md").act).toBe("notify");
  });

  test("an inherited allow rule does not reach the main checkout either", () => {
    const lists = { allow: ["Edit", "Bash(cp:*)", "Bash(make:*)", "Bash(bash:*)"] };
    for (const file of [policy({ projectRules: { [main]: lists } }), policy({ projectRules: { [home]: lists } })]) {
      expect(write(file, worktree, "src/a.ts").act).toBe("continue");
      for (const path of outside()) expect([path, write(file, worktree, path).act]).toEqual([path, "notify"]);
      expect(bash(file, worktree, "cp src/a.ts src/b.ts").act).toBe("continue");
      for (const command of [
        `cp src/a.ts ${main}/src/a.ts`, "cp src/a.ts main-link/src/a.ts", "cp src/a.ts ../../dev/app/src/a.ts", "cp src/a.ts ~/dev/app/src/a.ts",
        `make -C ${main} install`, `make -C${main} install`, "make -Cmain-link install", `make PREFIX=${main} install`,
        `bash -c 'cp src/a.ts ${main}/src/a.ts'`, `cp src/a.ts 'main-link/src/a.ts'`,
      ]) expect([command, bash(file, worktree, command).act]).toEqual([command, "notify"]);
    }
    // The same holds for a worktree kept inside the main checkout, whose path the rule does cover.
    const file = policy({ projectRules: { [main]: lists } });
    expect(write(file, nested, "a.ts").act).toBe("continue");
    expect(write(file, nested, join(main, "src", "a.ts")).act).toBe("notify");
  });

  test("Turbo does not carry a worktree's write into a granted main checkout", () => {
    const file = policy({ permissions: turbo, grants: [grant(main, "workspace")] });
    expect(write(file, worktree, "src/a.ts").act).toBe("continue");
    for (const path of [join(main, "src", "a.ts"), "main-link/src/a.ts", "dangling-link"]) expect([path, write(file, worktree, path).act]).toEqual([path, "notify"]);
    // Turbo still passes what no grant covers.
    for (const path of [join(other, "a.ts"), join(home, "scratch", "a.ts")]) expect([path, write(file, worktree, path).act]).toEqual([path, "continue"]);
    // A file under another grant asks, as it does from the main checkout.
    const broad = policy({ permissions: turbo, grants: [grant(home, "workspace"), grant(main, "workspace")] });
    for (const cwd of [main, worktree]) expect(write(broad, cwd, join(home, "scratch", "a.ts"))).toMatchObject({ act: "notify", grant: "conflict" });
    expect(bash(broad, other, "make ship", worktree).act).toBe("continue");
  });

  test("managed prompts hold the same line", () => {
    const file = policy({ grants: [grant(main, "workspace")] });
    const codex = (command: string, cwd = worktree) => decidePermissionSupervisor({
      projectRoot: worktree, cwd, decisions: ["once", "deny"], text: JSON.stringify({ method: "item/commandExecution/requestApproval", command, cwd }),
    }, file).act;
    const edit = (path: string) => decidePermissionSupervisor({
      projectRoot: worktree, cwd: worktree, decisions: ["once", "deny"],
      text: `Edit file\n ${path}\nDo you want to proceed?\n ❯ 1. Yes\n   2. Yes, allow all edits during this session\n   3. No\nEsc to cancel`,
    }, file).act;
    expect(codex("bun test")).toBe("continue");
    expect(codex("bun test", main)).toBe("notify");
    expect(codex("cat main-link/README.md")).toBe("notify");
    expect(edit("src/a.ts")).toBe("continue");
    expect(edit("main-link/src/a.ts")).toBe("notify");
  });

  test("folders that are not all one worktree get what folder grants alone give, or less", () => {
    const repo = grant(main, "workspace");
    expect(level(policy({ grants: [repo] }), worktree, main)).toEqual({ level: "ask", source: "conflict" });
    expect(level(policy({ grants: [repo] }), worktree, other)).toEqual({ level: "ask", source: "default" });
    // A session in the parent folder keeps reaching the worktrees under it.
    const parent = policy({ grants: [grant(trees, "workspace"), grant(main, "silent")] });
    expect(level(parent, trees, worktree)).toEqual({ level: "workspace", source: `project:${trees}` });
    expect(write(parent, trees, join(worktree, "src", "a.ts")).act).toBe("continue");
    // So does one in the main checkout, for a worktree kept inside it.
    expect(level(policy({ grants: [repo] }), main, nested)).toEqual({ level: "workspace", source: `project:${main}` });
  });

  test("the record that links a worktree to its repository is never edited unseen", () => {
    const file = policy({ permissions: turbo, grants: [grant(main, "silent")] });
    for (const [cwd, path] of [[worktree, ".git"], [main, ".git/worktrees/new/gitdir"]] as const) {
      expect(write(file, cwd, path)).toMatchObject({ act: "notify", reason: expect.stringContaining("writes agent config (.git") });
    }
  });
});

test("Claude's launch floor follows the repository's grant, and its stricter rules and subfolders", () => {
  const floor = (document: Record<string, unknown>) => claudeFloor(worktree, [], policy(document));
  const grants = [grant(main, "workspace")];
  expect(floor({ grants })).toEqual(["--permission-mode", "acceptEdits"]);
  // `auto` can write outside the worktree without asking Scout, so only the worktree's own grant gives it.
  expect(floor({ grants, permissions: turbo })).toEqual(["--permission-mode", "acceptEdits"]);
  expect(floor({ grants: [grant(main, "unattended")] })).toEqual(["--permission-mode", "acceptEdits"]);
  expect(floor({ grants: [grant(worktree, "unattended")] })).toEqual(["--permission-mode", "auto"]);
  expect(floor({ grants, projectRules: { [main]: { allow: ["Bash(make:*)"] } } })).toEqual(["--permission-mode", "acceptEdits"]);
  expect(floor({ grants, projectRules: { [main]: { deny: [`Edit(/${main}/src/**)`] } } })).toEqual([]);
  expect(floor({ grants, projectRules: { [join(main, "restricted")]: { ask: ["Edit"] } } })).toEqual([]);
  expect(floor({ grants: [...grants, grant(join(main, "restricted"), "ask")] })).toEqual([]);
  expect(claudeFloor(forged, [], policy({ grants }))).toEqual([]);
});

test("the rules view points out ask grants, with the edit that lifts each, and leaves the file alone", () => {
  const document = {
    version: 1, permissions: turbo,
    grants: [grant(main, "ask", { allow: ["Bash(make ship:*)"] }), grant(trees, "ask"), grant(other, "workspace")],
    projectRules: { [main]: { allow: ["Bash(make ship:*)"], deny: ["Bash(make drop:*)"] } },
  };
  const before = JSON.stringify(document);
  writeFileSync(policyPath, before);
  const view = permissionRulesView(loadContinuationPolicy(policyPath), policyPath);
  expect(view.scopes.filter((scope) => scope.scope === `project:${main}`).map((scope) => scope.lists)).toEqual([{
    allow: [{ rule: "Bash(make ship:*)", builtin: false }], ask: [], deny: [{ rule: "Bash(make drop:*)", builtin: false }],
  }]);
  expect(view.diagnostics.map((item) => item.scope)).toEqual([`project:${main}`, `project:${trees}`]);
  expect(view.diagnostics[0]).toMatchObject({ message: expect.stringContaining("even though Turbo is on"), fix: expect.stringContaining(`"projectRules"[${JSON.stringify(main)}]`) });
  expect(view.diagnostics[1]!.fix).toContain(`delete the "ask" grant for ${trees}`);
  expect(readFileSync(policyPath, "utf8")).toBe(before);
  expect(permissionRulesView(policy({ grants: [grant(main, "workspace")] }), policyPath).diagnostics).toEqual([]);
});
