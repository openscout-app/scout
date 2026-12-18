import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";

import {
  defaultAntigravityPermissionSettingsPaths,
  isAllowedByAntigravityPermissionRules,
  parseAntigravityPermissionRule,
  readAntigravityPermissionRulesFromPaths,
} from "./antigravity-permissions.js";

describe("parseAntigravityPermissionRule", () => {
  test("parses bare tool names, action(target), and wildcards, rejecting malformed entries", () => {
    expect(parseAntigravityPermissionRule("command(git push)")).toEqual({ action: "command", target: "git push" });
    expect(parseAntigravityPermissionRule("  write_file(/tmp/out)  ")).toEqual({ action: "write_file", target: "/tmp/out" });
    expect(parseAntigravityPermissionRule("run_command")).toEqual({ action: "run_command", target: null });
    expect(parseAntigravityPermissionRule("*")).toEqual({ action: "*", target: null });
    expect(parseAntigravityPermissionRule("")).toBeNull();
    expect(parseAntigravityPermissionRule("command()")).toBeNull();
    expect(parseAntigravityPermissionRule("command(a\nb)")).toBeNull();
    expect(parseAntigravityPermissionRule("command(unclosed")).toBeNull();
    expect(parseAntigravityPermissionRule("123bad(x)")).toBeNull();
  });
});

describe("readAntigravityPermissionRulesFromPaths", () => {
  test("merges user and project settings and degrades gracefully on missing, malformed, or symlinked files", () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-agy-perms-"));
    try {
      const userFile = join(dir, "user-settings.json");
      const projectFile = join(dir, "project-settings.json");
      const malformedFile = join(dir, "malformed.json");
      const nonObjectFile = join(dir, "array.json");
      const missingFile = join(dir, "does-not-exist.json");
      const symlinkFile = join(dir, "link.json");

      writeFileSync(userFile, JSON.stringify({
        permissions: {
          allow: ["command(scout)", "command(git push)"],
          deny: ["command(git push --force)"],
        },
      }));
      writeFileSync(projectFile, JSON.stringify({
        permissions: {
          allow: ["command(git push)", "command(bun test)"],
          ask: ["command(gh pr merge)"],
        },
      }));
      const shared = join(dir, "config.json");
      const grants = { allow: [], ask: ["command(git push)"], deny: ["command(sudo)"] };
      writeFileSync(shared, JSON.stringify({ userSettings: { globalPermissionGrants: grants } }));
      expect(readAntigravityPermissionRulesFromPaths([shared])).toEqual(grants);
      const permissions = { allow: ["command(sudo)"], ask: ["command(bun)"], deny: ["command(git push)"] };
      writeFileSync(shared, JSON.stringify({ permissions, userSettings: { globalPermissionGrants: {} } }));
      expect(readAntigravityPermissionRulesFromPaths([shared])).toEqual(permissions);
      writeFileSync(shared, JSON.stringify({ permissions, userSettings: { globalPermissionGrants: grants } }));
      const mixed = readAntigravityPermissionRulesFromPaths([shared]);
      expect(mixed.ask).toEqual(["command(bun)", "command(git push)"]);
      expect(mixed.deny).toEqual(["command(git push)", "command(sudo)"]);
      expect(isAllowedByAntigravityPermissionRules("run_command", { CommandLine: "sudo ls" }, mixed)).toBe(false);
      writeFileSync(malformedFile, "{ not valid json");
      writeFileSync(nonObjectFile, "[]");
      symlinkSync(userFile, symlinkFile);

      expect(readAntigravityPermissionRulesFromPaths([missingFile, malformedFile, nonObjectFile, symlinkFile])).toEqual({
        allow: [],
        ask: [],
        deny: [],
      });

      expect(readAntigravityPermissionRulesFromPaths([userFile, projectFile, missingFile, malformedFile])).toEqual({
        allow: ["command(scout)", "command(git push)", "command(bun test)"],
        ask: ["command(gh pr merge)"],
        deny: ["command(git push --force)"],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("builds default user and project settings paths cleanly", () => {
    const paths = defaultAntigravityPermissionSettingsPaths({
      home: "/home/alice",
      cwd: "/work/repo",
      workspacePaths: ["/work/repo", "/work/extra"],
    });
    expect(paths).toEqual([
      "/home/alice/.gemini/config/config.json",
      "/home/alice/.gemini/antigravity-cli/settings.json",
      "/home/alice/.gemini/settings.json",
      "/work/repo/.gemini/settings.json",
      "/work/extra/.gemini/settings.json",
    ]);
  });
});

describe("isAllowedByAntigravityPermissionRules", () => {
  test("matches command prefixes on safe single commands and rejects unrelated binaries", () => {
    const rules = {
      allow: ["command(scout)", "command(git push)", "command(gh pr list:*)", "command(bun test *)"],
      ask: [],
      deny: [],
    };
    expect(isAllowedByAntigravityPermissionRules("run_command", { CommandLine: "scout" }, rules)).toBe(true);
    expect(isAllowedByAntigravityPermissionRules("run_command", { CommandLine: "scout ask --project /repo --harness codex" }, rules)).toBe(true);
    expect(isAllowedByAntigravityPermissionRules("run_command", { CommandLine: "/usr/local/bin/scout ask --project /repo --harness codex" }, rules)).toBe(true);
    expect(isAllowedByAntigravityPermissionRules("run_command", { CommandLine: "./scout ask --project /repo" }, rules)).toBe(false);
    expect(isAllowedByAntigravityPermissionRules("run_command", { CommandLine: "git push origin feat/fix" }, rules)).toBe(true);
    expect(isAllowedByAntigravityPermissionRules("run_command", { CommandLine: "gh pr list --state open" }, rules)).toBe(true);
    expect(isAllowedByAntigravityPermissionRules("run_command", { CommandLine: "bun test packages/runtime" }, rules)).toBe(true);
    expect(isAllowedByAntigravityPermissionRules("run_command", { CommandLine: 'gh pr list --search "fix (bug)"' }, rules)).toBe(true);

    // Prefix matching must match whole tokens, not substrings.
    expect(isAllowedByAntigravityPermissionRules("run_command", { CommandLine: "scout-other status" }, rules)).toBe(false);
    expect(isAllowedByAntigravityPermissionRules("run_command", { CommandLine: "git push-all origin main" }, rules)).toBe(false);
    expect(isAllowedByAntigravityPermissionRules("run_command", { CommandLine: "git status" }, rules)).toBe(false);
  });

  test("never auto-allows chained commands, pipes, redirects, substitutions, or wrapper binaries unless exact match", () => {
    const rules = {
      allow: ["command(scout)", "command(git status)", "command(env)", "command(sudo)"],
      ask: [],
      deny: [],
    };
    const unsafe = [
      "scout status && rm -rf /tmp/x",
      "scout status || rm -rf /tmp/x",
      "scout status; rm -rf /tmp/x",
      "scout status | sh",
      "scout status > /tmp/out",
      "scout status $(whoami)",
      "scout status `whoami`",
      'scout status "$HOME"',
      "scout status &",
      "scout status {a,b}",
      "scout status\nrm -rf /tmp/x",
      "env FOO=1 scout status",
      "sudo git status",
      "env ls",
      "sudo ls",
    ];
    for (const cmd of unsafe) {
      expect(isAllowedByAntigravityPermissionRules("run_command", { CommandLine: cmd }, rules), cmd).toBe(false);
    }

    // An exact match in permissions.allow still honors Antigravity's exact-string approval fallback.
    const exactRules = {
      allow: ["command(git status && git diff)"],
      ask: [],
      deny: [],
    };
    expect(isAllowedByAntigravityPermissionRules("run_command", { CommandLine: "git status && git diff" }, exactRules)).toBe(true);
    expect(isAllowedByAntigravityPermissionRules("run_command", { CommandLine: "git status && git diff --stat" }, exactRules)).toBe(false);
  });

  test("gives deny and ask rules precedence over allow rules, including inside compound commands", () => {
    const rules = {
      allow: ["command(git push)", "command(git status && sudo rm -rf /tmp/x)"],
      ask: ["command(git push origin main)"],
      deny: ["command(git push --force)", "command(sudo)"],
    };
    expect(isAllowedByAntigravityPermissionRules("run_command", { CommandLine: "git push origin feat" }, rules)).toBe(true);
    expect(isAllowedByAntigravityPermissionRules("run_command", { CommandLine: "git push origin main" }, rules)).toBe(false);
    expect(isAllowedByAntigravityPermissionRules("run_command", { CommandLine: "git push --force origin feat" }, rules)).toBe(false);
    expect(isAllowedByAntigravityPermissionRules("run_command", { CommandLine: "git status && sudo rm -rf /tmp/x" }, rules)).toBe(false);
  });

  test("matches write_file and edit_file path rules and globs while blocking path traversal and sibling prefixes", () => {
    const rules = {
      allow: ["write_file(/work/notes)", "edit_file(~/scratch/*.md)"],
      ask: [],
      deny: ["write_file(/work/notes/secret)"],
    };
    const opts = { cwd: "/work/repo", home: "/home/alice" };

    expect(isAllowedByAntigravityPermissionRules("write_file", { Path: "/work/notes/a.md" }, rules, opts)).toBe(true);
    expect(isAllowedByAntigravityPermissionRules("edit_file", { Path: "/work/notes/sub/b.md" }, rules, opts)).toBe(true);
    expect(isAllowedByAntigravityPermissionRules("edit_file", { Path: "/home/alice/scratch/todo.md" }, rules, opts)).toBe(true);

    // Sibling prefix, path traversal, and deny overrides must not match.
    expect(isAllowedByAntigravityPermissionRules("write_file", { Path: "/work/notes-other/a.md" }, rules, opts)).toBe(false);
    expect(isAllowedByAntigravityPermissionRules("write_file", { Path: "/work/notes/../etc/passwd" }, rules, opts)).toBe(false);
    expect(isAllowedByAntigravityPermissionRules("write_file", { Path: "/work/notes/secret/key.txt" }, rules, opts)).toBe(false);
    expect(isAllowedByAntigravityPermissionRules("write_file", { Path: "/home/alice/scratch/todo.md" }, rules, opts)).toBe(false);
  });
});
