import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  capClaudePermissionMode,
  claudePermissionModeArgsForProject,
  claudeTerminalLaunchArgs,
  configuredClaudePermissionMode,
} from "./claude-permission-mode.js";
import { parseContinuationPolicy } from "./continuation/grants.js";
import type { ContinuationLevel } from "./continuation/policy.js";
import { execSystemFile } from "./system-probes/exec.js";

const project = "/work/app";
const policy = (document: Record<string, unknown> = {}) => parseContinuationPolicy({ version: 1, grants: [], ...document });
const granted = (level: ContinuationLevel, document: Record<string, unknown> = {}) =>
  policy({ grants: [{ scope: "project", path: project, level }], ...document });
const turbo = { permissions: { defaultMode: "auto" } };
const noFile = parseContinuationPolicy(null);
const mode = (value: string) => ["--permission-mode", value];

describe("a grant never lowers the mode the operator configured for Claude", () => {
  test("with no policy file the launch args are left as they are, whatever Claude is configured with", () => {
    for (const configured of [null, "default", "plan", "acceptEdits", "auto", "bypassPermissions", "dontAsk"]) {
      for (const args of [[], ["--model", "opus"], ["--dangerously-skip-permissions"], mode("bypassPermissions")]) {
        expect(claudeTerminalLaunchArgs(project, args, noFile, configured)).toEqual(args);
        expect(capClaudePermissionMode(args, project, noFile, configured)).toEqual(args);
      }
    }
  });

  test.each(["acceptEdits", "auto", "bypassPermissions"])("a workspace grant without Turbo passes no flag over a configured %s", (configured) => {
    expect(claudePermissionModeArgsForProject(project, [], granted("workspace"), configured)).toEqual([]);
  });

  test("a mode this Scout does not know is never replaced", () => {
    expect(claudePermissionModeArgsForProject(project, [], granted("unattended"), "someNewMode")).toEqual([]);
  });

  test("a grant still raises a lower mode, and only that", () => {
    expect(claudePermissionModeArgsForProject(project, [], granted("workspace"), null)).toEqual(mode("acceptEdits"));
    expect(claudePermissionModeArgsForProject(project, [], granted("workspace"), "default")).toEqual(mode("acceptEdits"));
    expect(claudePermissionModeArgsForProject(project, [], granted("workspace", turbo), "acceptEdits")).toEqual(mode("auto"));
    expect(claudePermissionModeArgsForProject(project, [], granted("workspace", turbo), "bypassPermissions")).toEqual([]);
  });

  test("a mode in the launch args always stands", () => {
    for (const args of [mode("plan"), ["--permission-mode=default"], ["--dangerously-skip-permissions"]]) {
      expect(claudeTerminalLaunchArgs(project, args, granted("unattended"), null)).toEqual(args);
    }
  });
});

describe("the policy ceiling caps the mode Claude starts in", () => {
  test.each([
    ["ask", "default"], ["workspace", "acceptEdits"], ["unattended", "auto"],
  ] as const)("a ceiling of %s starts Claude in %s at most", (ceiling, limit) => {
    const file = policy({ ceiling });
    // From the operator's Claude settings, from a flag, and from the flag that skips permissions.
    expect(capClaudePermissionMode([], project, file, "bypassPermissions")).toEqual(mode(limit));
    expect(capClaudePermissionMode(mode("bypassPermissions"), project, file, null)).toEqual(mode(limit));
    expect(capClaudePermissionMode(["--permission-mode=bypassPermissions", "--model", "opus"], project, file, null)).toEqual(["--model", "opus", ...mode(limit)]);
    expect(capClaudePermissionMode(["--dangerously-skip-permissions", "--allow-dangerously-skip-permissions"], project, file, null)).toEqual(mode(limit));
    // A mode at or under the ceiling is kept.
    for (const kept of ["default", "plan", "dontAsk"]) expect(capClaudePermissionMode(mode(kept), project, file, null)).toEqual(mode(kept));
    // A mode this Scout does not know cannot be ranked, so it does not pass.
    expect(capClaudePermissionMode([], project, file, "someNewMode")).toEqual(mode(limit));
  });

  test("a ceiling of silent, like no ceiling, adds and removes nothing", () => {
    for (const file of [policy(), policy({ ceiling: "silent" })]) {
      expect(capClaudePermissionMode(["--dangerously-skip-permissions"], project, file, "auto")).toEqual(["--dangerously-skip-permissions"]);
      expect(capClaudePermissionMode([], project, file, "bypassPermissions")).toEqual([]);
    }
  });

  test("a grant and Turbo raise the mode to the ceiling and no further", () => {
    const start = (document: Record<string, unknown>, level: ContinuationLevel = "unattended") =>
      claudeTerminalLaunchArgs(project, [], granted(level, document), null);
    expect(start({ ceiling: "ask" })).toEqual(mode("default"));
    expect(start({ ceiling: "workspace" })).toEqual(mode("acceptEdits"));
    expect(start({ ceiling: "unattended" })).toEqual(mode("auto"));
    expect(start({ ceiling: "workspace", ...turbo }, "workspace")).toEqual(mode("acceptEdits"));
    expect(start({ ceiling: "ask", ...turbo }, "workspace")).toEqual(mode("default"));
    expect(start({ ceiling: "unattended", ...turbo }, "workspace")).toEqual(mode("auto"));
  });
});

describe("the mode Claude would start in without Scout", () => {
  let root = "";
  let home = "";
  let repo = "";
  let worktree = "";
  const put = (path: string, document: unknown) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof document === "string" ? document : JSON.stringify(document));
  };
  const settings = (defaultMode: string) => ({ permissions: { defaultMode } });
  const read = (folder: string, args: string[] = [], managed = join(root, "no-managed.json")) =>
    configuredClaudePermissionMode(folder, args, { env: { HOME: home }, managedSettingsPath: managed });

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "scout-claude-mode-")));
    home = join(root, "home");
    repo = join(root, "repo");
    worktree = join(root, "trees", "feature");
    mkdirSync(repo, { recursive: true });
    const git = (...args: string[]) => execSystemFile("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], { cwd: repo, timeoutMs: 20_000 });
    await git("init", "-q", "-b", "main");
    await git("commit", "-q", "--allow-empty", "-m", "Start");
    await git("worktree", "add", "-q", "--detach", worktree);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  test("reads Claude's settings in Claude's order", () => {
    expect(read(repo)).toBeNull();
    put(join(home, ".claude", "settings.json"), settings("auto"));
    expect(read(repo)).toBe("auto");
    put(join(repo, ".claude", "settings.json"), settings("plan"));
    expect(read(repo)).toBe("plan");
    put(join(repo, ".claude", "settings.local.json"), settings("acceptEdits"));
    expect(read(repo)).toBe("acceptEdits");
    expect(read(repo, ["--settings", JSON.stringify(settings("bypassPermissions"))])).toBe("bypassPermissions");
    const managed = join(root, "managed.json");
    put(managed, settings("default"));
    expect(read(repo, ["--settings", JSON.stringify(settings("bypassPermissions"))], managed)).toBe("default");
  });

  test("a linked worktree takes the local settings of its main checkout", () => {
    put(join(home, ".claude", "settings.json"), settings("auto"));
    put(join(repo, ".claude", "settings.local.json"), settings("acceptEdits"));
    expect(read(worktree)).toBe("acceptEdits");
    expect(read(worktree, ["--setting-sources", "user"])).toBe("auto");
  });

  test("auto and bypassPermissions do not count in a project's files, as Claude ignores them there", () => {
    put(join(home, ".claude", "settings.json"), settings("acceptEdits"));
    put(join(repo, ".claude", "settings.local.json"), settings("bypassPermissions"));
    put(join(repo, ".claude", "settings.json"), settings("auto"));
    expect(read(repo)).toBe("acceptEdits");
  });

  test("a settings file Claude could not read sets nothing", () => {
    put(join(repo, ".claude", "settings.local.json"), "{ not json");
    put(join(repo, ".claude", "settings.json"), { permissions: "all" });
    put(join(home, ".claude", "settings.json"), settings("auto"));
    expect(read(repo)).toBe("auto");
  });
});
