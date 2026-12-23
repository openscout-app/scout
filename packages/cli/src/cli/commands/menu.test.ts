import { describe, expect, test } from "bun:test";

import type { ProcessRecord } from "../app-lifecycle.ts";
import {
  classifyMenuProcesses,
  findRepoDeskBuildScript,
  findRepoLegacyMenuHelper,
  isDeskWorkerArgs,
  isDisallowedMenuBundlePath,
  parseMenuCommand,
  renderMenuCommandHelp,
  resolveInstalledMenuTarget,
  resolveRepoMenuTarget,
  runMenuCommand,
  verifyBuiltStandaloneDeskBundle,
} from "./menu.ts";

function proc(pid: number, args: string): ProcessRecord {
  const head = args.split(/\s+/)[0] ?? "";
  return {
    pid,
    ppid: 1,
    elapsedSeconds: 10,
    command: head,
    args,
    executable: head,
  };
}

describe("menu command helpers", () => {
  test("documents Scout Desk quick launch flow and aliases", () => {
    const help = renderMenuCommandHelp();
    expect(help).toContain("scout menu");
    expect(help).toContain("scout menu restart");
    expect(help).toContain("scout desk open");
    expect(help).toContain("Scout Desk");
  });

  test("defaults to launch", () => {
    expect(parseMenuCommand([])).toEqual({
      action: "launch",
      legacy: false,
      passthroughArgs: [],
    });
  });

  test("normalizes common aliases and --legacy", () => {
    expect(parseMenuCommand(["open"]).action).toBe("launch");
    expect(parseMenuCommand(["start"]).action).toBe("launch");
    expect(parseMenuCommand(["stop"]).action).toBe("quit");
    expect(parseMenuCommand(["restart", "--legacy"])).toEqual({
      action: "restart",
      legacy: true,
      passthroughArgs: [],
    });
  });

  test("treats leading flags as launch passthrough", () => {
    expect(parseMenuCommand(["--version", "0.2.16"])).toEqual({
      action: "launch",
      legacy: false,
      passthroughArgs: ["--version", "0.2.16"],
    });
  });

  test("prefers ScoutDesk.app embedded inside installed Scout.app", () => {
    const files = new Set([
      "/Applications/Scout.app",
      "/Applications/Scout.app/Contents/Library/LoginItems/ScoutDesk.app",
      "/Applications/ScoutMenu.app",
    ]);
    expect(resolveInstalledMenuTarget({
      env: {},
      home: "/Users/example",
      exists: (path) => files.has(path),
    })).toEqual({
      kind: "desk",
      appBundlePath: "/Applications/Scout.app",
      helperPath: "/Applications/Scout.app/Contents/Library/LoginItems/ScoutDesk.app",
      bundleId: "app.openscout.desk",
      processName: "scout-desk",
      mode: "installed-app",
    });
  });

  test("supports earlier ScoutCompanion.app helper name inside Electron Scout.app", () => {
    const files = new Set([
      "/Applications/Scout.app",
      "/Applications/Scout.app/Contents/Library/LoginItems/ScoutCompanion.app",
    ]);
    expect(resolveInstalledMenuTarget({
      env: {},
      home: "/Users/example",
      exists: (path) => files.has(path),
    })).toEqual({
      kind: "desk",
      appBundlePath: "/Applications/Scout.app",
      helperPath: "/Applications/Scout.app/Contents/Library/LoginItems/ScoutCompanion.app",
      bundleId: "app.openscout.desk",
      processName: "scout-desk",
      mode: "installed-app",
    });
  });

  test("resolves standalone /Applications/Scout Desk.app when Scout.app is absent", () => {
    const files = new Set(["/Applications/Scout Desk.app"]);
    expect(resolveInstalledMenuTarget({
      env: {},
      home: "/Users/example",
      exists: (path) => files.has(path),
    })).toEqual({
      kind: "desk",
      appBundlePath: "/Applications/Scout Desk.app",
      helperPath: "/Applications/Scout Desk.app",
      bundleId: "app.openscout.desk",
      processName: "scout-desk",
      mode: "installed-app",
    });
  });

  test("rejects foreign bundles wearing a Scout Desk filename", () => {
    const files = new Set(["/Applications/Scout Desk.app"]);
    expect(resolveInstalledMenuTarget({
      env: {},
      home: "/Users/example",
      exists: (path) => files.has(path),
      bundleIdOf: () => "com.example.not-scout",
    })).toBeNull();
  });

  test("falls back to retired ScoutMenu.app when no Desk bundle exists or when --legacy is set", () => {
    const retiredOnly = new Set([
      "/Applications/Scout.app",
      "/Applications/Scout.app/Contents/Library/LoginItems/ScoutMenu.app",
    ]);
    expect(resolveInstalledMenuTarget({
      env: {},
      home: "/Users/example",
      exists: (path) => retiredOnly.has(path),
    })).toEqual({
      kind: "retired-menu",
      appBundlePath: "/Applications/Scout.app",
      helperPath: "/Applications/Scout.app/Contents/Library/LoginItems/ScoutMenu.app",
      bundleId: "app.openscout.scout.menu",
      processName: "ScoutMenu",
      mode: "installed-app",
    });

    const both = new Set([
      "/Applications/Scout.app",
      "/Applications/Scout.app/Contents/Library/LoginItems/ScoutDesk.app",
      "/Applications/ScoutMenu.app",
    ]);
    expect(resolveInstalledMenuTarget({
      env: {},
      home: "/Users/example",
      exists: (path) => both.has(path),
      legacy: true,
    })).toEqual({
      kind: "retired-menu",
      appBundlePath: "/Applications/ScoutMenu.app",
      helperPath: "/Applications/ScoutMenu.app",
      bundleId: "app.openscout.scout.menu",
      processName: "ScoutMenu",
      mode: "installed-app",
    });
  });

  test("resolves local checkout Desk builds from either an app checkout or workspace root", () => {
    const standaloneFiles = new Set([
      "/workspace/app-repo/apps/companion/app/dist/Scout Desk.app",
    ]);
    expect(resolveRepoMenuTarget("/workspace", {
      exists: (path) => standaloneFiles.has(path),
      listChildDirs: (dir) => dir === "/workspace" ? ["/workspace/app-repo"] : [],
    })).toEqual({
      kind: "desk",
      appBundlePath: "/workspace/app-repo/apps/companion/app/dist/Scout Desk.app",
      helperPath: "/workspace/app-repo/apps/companion/app/dist/Scout Desk.app",
      bundleId: "app.openscout.desk",
      processName: "scout-desk",
      mode: "repo-build",
    });

    const electronFiles = new Set([
      "/workspace/desktop-repo/apps/electron/dist/release/mac-arm64/Scout.app",
      "/workspace/desktop-repo/apps/electron/dist/release/mac-arm64/Scout.app/Contents/Library/LoginItems/ScoutDesk.app",
    ]);
    expect(resolveRepoMenuTarget("/workspace", {
      exists: (path) => electronFiles.has(path),
      listChildDirs: (dir) => dir === "/workspace" ? ["/workspace/desktop-repo"] : [],
    })).toEqual({
      kind: "desk",
      appBundlePath: "/workspace/desktop-repo/apps/electron/dist/release/mac-arm64/Scout.app",
      helperPath: "/workspace/desktop-repo/apps/electron/dist/release/mac-arm64/Scout.app/Contents/Library/LoginItems/ScoutDesk.app",
      bundleId: "app.openscout.desk",
      processName: "scout-desk",
      mode: "repo-build",
    });
  });

  test("rejects backup, archive, previous-swap, Trash, DMG, and AppTranslocation bundle paths", () => {
    expect(isDisallowedMenuBundlePath("/Users/example/scout-backup-20261005-203548/Applications/Scout.app")).toBe(true);
    expect(isDisallowedMenuBundlePath("/Users/example/repo/apps/electron/dist/previous/Scout.app/Contents/Library/LoginItems/ScoutDesk.app")).toBe(true);
    expect(isDisallowedMenuBundlePath("/Users/example/repo/apps/electron/dist/release.prev/mac-arm64/Scout.app")).toBe(true);
    expect(isDisallowedMenuBundlePath("/Volumes/Scout/ScoutDesk.app")).toBe(true);
    expect(isDisallowedMenuBundlePath("/Users/example/.Trash/ScoutMenu.app")).toBe(true);
    expect(isDisallowedMenuBundlePath("/private/var/folders/x/AppTranslocation/abc/d/ScoutMenu.app")).toBe(true);
    expect(isDisallowedMenuBundlePath("/Applications/Scout.app")).toBe(false);

    // Explicit env override pointing at a backup folder is ignored.
    expect(resolveInstalledMenuTarget({
      env: { OPENSCOUT_DESK_BUNDLE_PATH: "/Users/example/repo/apps/electron/dist/previous/Scout.app/Contents/Library/LoginItems/ScoutDesk.app" },
      home: "/Users/example",
      exists: (path) => path === "/Applications/Scout Desk.app" || path.includes("dist/previous"),
    })?.helperPath).toBe("/Applications/Scout Desk.app");
  });

  test("separates main scout-desk process from mic/hyper-guard workers and foreign/retired copies", () => {
    expect(isDeskWorkerArgs("/Applications/Scout Desk.app/Contents/MacOS/scout-desk --fab-mic-worker --fab-mic-warm")).toBe(true);
    expect(isDeskWorkerArgs("/Applications/Scout Desk.app/Contents/MacOS/scout-desk --fab-hyper-guard")).toBe(true);
    expect(isDeskWorkerArgs("/Applications/Scout Desk.app/Contents/MacOS/scout-desk")).toBe(false);

    const target = {
      kind: "desk" as const,
      helperPath: "/Applications/Scout Desk.app",
      processName: "scout-desk",
    };
    const snapshot = classifyMenuProcesses([
      proc(10, "/Applications/Scout Desk.app/Contents/MacOS/scout-desk"),
      proc(11, "/Applications/Scout Desk.app/Contents/MacOS/scout-desk --fab-mic-worker --fab-mic-warm"),
      proc(12, "/Applications/Scout Desk.app/Contents/MacOS/scout-desk --fab-hyper-guard"),
      proc(20, "/Users/example/other/ScoutDesk.app/Contents/MacOS/scout-desk"),
      proc(21, "/Users/example/other/ScoutDesk.app/Contents/MacOS/scout-desk --fab-mic-worker"),
      proc(30, "/Applications/ScoutMenu.app/Contents/MacOS/ScoutMenu"),
    ], target);

    expect(snapshot.ours).toEqual([10]);
    expect(snapshot.ourWorkers).toEqual([11, 12]);
    expect(snapshot.others).toEqual([{ pid: 20, executable: "/Users/example/other/ScoutDesk.app/Contents/MacOS/scout-desk" }]);
    expect(snapshot.retired).toEqual([{ pid: 30, executable: "/Applications/ScoutMenu.app/Contents/MacOS/ScoutMenu" }]);
  });
});

describe("runMenuCommand lifecycle", () => {
  function mockContext() {
    const values: Array<{ value: unknown; rendered: string }> = [];
    const texts: string[] = [];
    const context = {
      cwd: "/workspace",
      env: {},
      output: {
        writeText: (text: string) => texts.push(text),
        writeValue: (value: unknown, render: (v: unknown) => string) => {
          values.push({ value, rendered: render(value) });
        },
      },
    } as unknown as Parameters<typeof runMenuCommand>[0];
    return { context, values, texts };
  }

  test("launches Scout Desk even when only orphaned background workers are running", async () => {
    const { context, values } = mockContext();
    const opened: string[] = [];
    const helperPath = "/Applications/Scout.app/Contents/Library/LoginItems/ScoutDesk.app";
    let launched = false;

    await runMenuCommand(context, [], {
      platform: "darwin",
      ensureTelemetry: async () => {},
      resolveInstalled: () => ({
        kind: "desk",
        appBundlePath: "/Applications/Scout.app",
        helperPath,
        bundleId: "app.openscout.desk",
        processName: "scout-desk",
        mode: "installed-app",
      }),
      readProcesses: () => launched
        ? [proc(100, `${helperPath}/Contents/MacOS/scout-desk`), proc(101, `${helperPath}/Contents/MacOS/scout-desk --fab-mic-worker`)]
        : [proc(101, `${helperPath}/Contents/MacOS/scout-desk --fab-mic-worker`)],
      openBundle: (path) => {
        opened.push(path);
        launched = true;
        return { ok: true, stdout: "", stderr: "" };
      },
    });

    expect(opened).toEqual([helperPath]);
    expect(values[0]?.rendered).toContain("Opened Scout Desk.");
  });

  test("restart stops owned main process and workers without touching foreign copies", async () => {
    const { context, values } = mockContext();
    const stopped: number[][] = [];
    const opened: string[] = [];
    const helperPath = "/Applications/Scout.app/Contents/Library/LoginItems/ScoutDesk.app";

    await runMenuCommand(context, ["restart"], {
      platform: "darwin",
      ensureTelemetry: async () => {},
      resolveInstalled: () => ({
        kind: "desk",
        appBundlePath: "/Applications/Scout.app",
        helperPath,
        bundleId: "app.openscout.desk",
        processName: "scout-desk",
        mode: "installed-app",
      }),
      readProcesses: () => [
        proc(100, `${helperPath}/Contents/MacOS/scout-desk`),
        proc(101, `${helperPath}/Contents/MacOS/scout-desk --fab-hyper-guard`),
        proc(200, "/Users/example/other/ScoutDesk.app/Contents/MacOS/scout-desk"),
      ],
      stopPids: async (pids) => {
        stopped.push(pids);
        return { survivors: [] };
      },
      openBundle: (path) => {
        opened.push(path);
        return { ok: true, stdout: "", stderr: "" };
      },
    });

    expect(stopped).toEqual([[100, 101]]);
    expect(opened).toEqual([helperPath]);
    expect(values[0]?.rendered).toContain("Restarted Scout Desk.");
    expect(values[0]?.rendered).toContain("Another Scout Desk process is running (pid 200)");
  });

  test("quit and restart fail on surviving processes and restart never reopens after a failed stop", async () => {
    const { context } = mockContext();
    const opened: string[] = [];
    const helperPath = "/Applications/Scout.app/Contents/Library/LoginItems/ScoutDesk.app";
    const deps = {
      platform: "darwin" as const,
      ensureTelemetry: async () => {},
      resolveInstalled: () => ({
        kind: "desk" as const,
        appBundlePath: "/Applications/Scout.app",
        helperPath,
        bundleId: "app.openscout.desk",
        processName: "scout-desk",
        mode: "installed-app" as const,
      }),
      readProcesses: () => [proc(42, `${helperPath}/Contents/MacOS/scout-desk`)],
      stopPids: async () => ({ survivors: [42] }),
      openBundle: (path: string) => {
        opened.push(path);
        return { ok: true, stdout: "", stderr: "" };
      },
    };

    await expect(runMenuCommand(context, ["quit"], deps)).rejects.toThrow("still running (pid 42)");
    await expect(runMenuCommand(context, ["restart"], deps)).rejects.toThrow("still running (pid 42)");
    expect(opened).toEqual([]);
  });

  test("launch reports running: false when open returns 0 but no matching process is observed", async () => {
    const { context, values } = mockContext();
    const helperPath = "/Applications/Scout.app/Contents/Library/LoginItems/ScoutDesk.app";

    await runMenuCommand(context, ["launch"], {
      platform: "darwin",
      ensureTelemetry: async () => {},
      resolveInstalled: () => ({
        kind: "desk",
        appBundlePath: "/Applications/Scout.app",
        helperPath,
        bundleId: "app.openscout.desk",
        processName: "scout-desk",
        mode: "installed-app",
      }),
      readProcesses: () => [],
      openBundle: () => ({ ok: true, stdout: "", stderr: "" }),
      launchPollAttempts: 2,
      launchPollIntervalMs: 0,
    });

    expect(values[0]?.value).toMatchObject({ action: "launch", running: false });
    expect(values[0]?.rendered).toContain("no matching process was observed yet");
  });

  test("Desk and legacy helpers cannot escape the owning checkout", () => {
    for (const [find, suffix] of [
      [findRepoDeskBuildScript, "apps/companion/app/scripts/build-desk.sh"],
      [findRepoLegacyMenuHelper, "apps/macos/bin/openscout-menu.ts"],
    ] as const) {
      const files = new Set(["/outer/.git", "/outer/project/.git", `/outer/${suffix}`]);
      const exists = (path: string) => files.has(path);
      expect(find("/outer/project/src", exists, {})).toBeNull();
      files.add(`/outer/project/${suffix}`);
      expect(find("/outer/project/src", exists, {})).toBe(`/outer/project/${suffix}`);
      expect(find("/outer/project/src", exists, { OPENSCOUT_APP_REPO_DIR: "/missing" })).toBeNull();
    }
  });

  test("build ignores unrelated sibling scripts and fails when the expected bundle is not produced", async () => {
    // Sibling repo under parent directory must never be executed from an empty project.
    const siblingScript = "/workspace/other-repo/apps/companion/app/scripts/build-desk.sh";
    expect(findRepoDeskBuildScript(
      "/workspace/empty-project",
      (path) => path === siblingScript,
      {},
    )).toBeNull();

    // Explicit OPENSCOUT_APP_REPO_DIR selects an out-of-tree checkout intentionally.
    expect(findRepoDeskBuildScript(
      "/workspace/empty-project",
      (path) => path === siblingScript,
      { OPENSCOUT_APP_REPO_DIR: "/workspace/other-repo" },
    )).toBe(siblingScript);

    // If build runs without producing a valid standalone Desk bundle, fail instead of claiming success.
    const { context } = mockContext();
    await expect(runMenuCommand(context, ["build"], {
      platform: "darwin",
      ensureTelemetry: async () => {},
      findDeskBuildScript: () => "/workspace/app-repo/apps/companion/app/scripts/build-desk.sh",
      runBuild: () => {},
      verifyBuiltDesk: () => null,
      readProcesses: () => [],
    })).rejects.toThrow("no valid Desk bundle");

    // Pre-existing Electron embedded helper or empty regular file named Scout Desk.app must NOT satisfy build verification.
    const onlyRegularFile = "/workspace/app-repo/apps/companion/app/dist/Scout Desk.app";
    expect(verifyBuiltStandaloneDeskBundle("/workspace/app-repo", {}, {
      stat: (path) => {
        if (path === onlyRegularFile) return { isDirectory: () => false, isFile: () => true };
        throw new Error("ENOENT");
      },
      bundleIdOf: () => "app.openscout.desk",
      realPathOf: (p) => p,
    })).toBeNull();

    // Directory without Contents/MacOS/scout-desk executable must NOT satisfy build verification.
    expect(verifyBuiltStandaloneDeskBundle("/workspace/app-repo", {}, {
      stat: (path) => {
        if (path === onlyRegularFile) return { isDirectory: () => true, isFile: () => false };
        throw new Error("ENOENT");
      },
      bundleIdOf: () => "app.openscout.desk",
      realPathOf: (p) => p,
    })).toBeNull();

    // Real standalone Desk bundle directory with executable and app.openscout.desk id passes.
    const validExec = `${onlyRegularFile}/Contents/MacOS/scout-desk`;
    expect(verifyBuiltStandaloneDeskBundle("/workspace/app-repo", {}, {
      stat: (path) => {
        if (path === onlyRegularFile) return { isDirectory: () => true, isFile: () => false };
        if (path === validExec) return { isDirectory: () => false, isFile: () => true };
        throw new Error("ENOENT");
      },
      bundleIdOf: () => "app.openscout.desk",
      realPathOf: (p) => p,
    })).toEqual({
      kind: "desk",
      appBundlePath: onlyRegularFile,
      helperPath: onlyRegularFile,
      bundleId: "app.openscout.desk",
      processName: "scout-desk",
      mode: "repo-build",
    });
  });

  test("rejects symlinked rollback targets in both installed and repo menu resolution", () => {
    const releaseDesk = "/workspace/app-repo/apps/electron/dist/release/mac-arm64/Scout.app/Contents/Library/LoginItems/ScoutDesk.app";
    const previousDesk = "/workspace/app-repo/apps/electron/dist/previous/Scout.app/Contents/Library/LoginItems/ScoutDesk.app";
    expect(isDisallowedMenuBundlePath(releaseDesk, () => previousDesk)).toBe(true);
    expect(resolveRepoMenuTarget("/workspace/app-repo", {
      exists: (path) => path === releaseDesk || path === "/workspace/app-repo/apps/electron/dist/release/mac-arm64/Scout.app",
      realPathOf: (path) => path.replace("/dist/release/mac-arm64/", "/dist/previous/"),
    })).toBeNull();
  });
});
