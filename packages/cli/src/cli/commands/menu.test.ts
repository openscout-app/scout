import { describe, expect, test } from "bun:test";

import {
  isDisallowedMenuBundlePath,
  parseMenuCommand,
  renderMenuCommandHelp,
  resolveInstalledMenuTarget,
} from "./menu.ts";

describe("menu command helpers", () => {
  test("documents the quick launch flow", () => {
    expect(renderMenuCommandHelp()).toContain("scout menu");
    expect(renderMenuCommandHelp()).toContain("scout menu restart");
  });

  test("defaults to launch", () => {
    expect(parseMenuCommand([])).toEqual({
      action: "launch",
      passthroughArgs: [],
    });
  });

  test("normalizes common aliases", () => {
    expect(parseMenuCommand(["open"]).action).toBe("launch");
    expect(parseMenuCommand(["start"]).action).toBe("launch");
    expect(parseMenuCommand(["stop"]).action).toBe("quit");
  });

  test("treats leading flags as launch passthrough", () => {
    expect(parseMenuCommand(["--version", "0.2.16"])).toEqual({
      action: "launch",
      passthroughArgs: ["--version", "0.2.16"],
    });
  });

  test("resolves standalone /Applications/ScoutMenu.app first and falls back to embedded ScoutMenu.app", () => {
    const standaloneFiles = new Set(["/Applications/ScoutMenu.app"]);
    expect(resolveInstalledMenuTarget({
      env: {},
      home: "/Users/example",
      exists: (path) => standaloneFiles.has(path),
    })).toEqual({
      appBundlePath: "/Applications/ScoutMenu.app",
      helperPath: "/Applications/ScoutMenu.app",
      bundleId: "app.openscout.scout.menu",
      processName: "ScoutMenu",
    });

    const embeddedFiles = new Set([
      "/Applications/Scout.app",
      "/Applications/Scout.app/Contents/Library/LoginItems/ScoutMenu.app",
    ]);
    expect(resolveInstalledMenuTarget({
      env: {},
      home: "/Users/example",
      exists: (path) => embeddedFiles.has(path),
    })).toEqual({
      appBundlePath: "/Applications/Scout.app",
      helperPath: "/Applications/Scout.app/Contents/Library/LoginItems/ScoutMenu.app",
      bundleId: "app.openscout.scout.menu",
      processName: "ScoutMenu",
    });

    // Electron Scout.app without ScoutMenu.app returns null (never launches ScoutCompanion or backups).
    const electronOnly = new Set([
      "/Applications/Scout.app",
      "/Applications/Scout.app/Contents/Library/LoginItems/ScoutCompanion.app",
    ]);
    expect(resolveInstalledMenuTarget({
      env: {},
      home: "/Users/example",
      exists: (path) => electronOnly.has(path),
    })).toBeNull();
  });

  test("rejects backup, archive, Trash, DMG, and AppTranslocation bundle paths", () => {
    expect(isDisallowedMenuBundlePath("/Users/example/scout-backup-20261005-203548/Applications/Scout.app")).toBe(true);
    expect(isDisallowedMenuBundlePath("/Volumes/Scout/ScoutMenu.app")).toBe(true);
    expect(isDisallowedMenuBundlePath("/Users/example/.Trash/ScoutMenu.app")).toBe(true);
    expect(isDisallowedMenuBundlePath("/private/var/folders/x/AppTranslocation/abc/d/ScoutMenu.app")).toBe(true);
    expect(isDisallowedMenuBundlePath("/Applications/ScoutMenu.app")).toBe(false);

    // Explicit env override pointing at a backup folder is ignored.
    expect(resolveInstalledMenuTarget({
      env: { OPENSCOUT_MENU_BUNDLE_PATH: "/Users/example/scout-backup-20261005-203548/Applications/Scout.app/Contents/Library/LoginItems/ScoutMenu.app" },
      home: "/Users/example",
      exists: (path) => path === "/Applications/ScoutMenu.app" || path.includes("scout-backup"),
    })?.helperPath).toBe("/Applications/ScoutMenu.app");
  });
});
