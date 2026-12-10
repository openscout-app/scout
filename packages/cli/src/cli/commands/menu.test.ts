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

  test("resolves ScoutCompanion.app from installed /Applications/Scout.app and falls back to legacy ScoutMenu.app", () => {
    const electronFiles = new Set([
      "/Applications/Scout.app",
      "/Applications/Scout.app/Contents/Library/LoginItems/ScoutCompanion.app",
    ]);
    expect(resolveInstalledMenuTarget({
      env: {},
      home: "/Users/example",
      exists: (path) => electronFiles.has(path),
    })).toEqual({
      appBundlePath: "/Applications/Scout.app",
      helperPath: "/Applications/Scout.app/Contents/Library/LoginItems/ScoutCompanion.app",
      helperKind: "companion",
      bundleId: "app.openscout.desk",
      processName: "scout-desk",
    });

    const legacyFiles = new Set([
      "/Applications/Scout.app",
      "/Applications/Scout.app/Contents/Library/LoginItems/ScoutMenu.app",
    ]);
    expect(resolveInstalledMenuTarget({
      env: {},
      home: "/Users/example",
      exists: (path) => legacyFiles.has(path),
    })).toEqual({
      appBundlePath: "/Applications/Scout.app",
      helperPath: "/Applications/Scout.app/Contents/Library/LoginItems/ScoutMenu.app",
      helperKind: "menu",
      bundleId: "app.openscout.scout.menu",
      processName: "ScoutMenu",
    });
  });

  test("rejects backup, archive, Trash, DMG, and AppTranslocation bundle paths", () => {
    expect(isDisallowedMenuBundlePath("/Users/example/scout-backup-20261005-203548/Applications/Scout.app")).toBe(true);
    expect(isDisallowedMenuBundlePath("/Volumes/Scout/Scout.app")).toBe(true);
    expect(isDisallowedMenuBundlePath("/Users/example/.Trash/Scout.app")).toBe(true);
    expect(isDisallowedMenuBundlePath("/private/var/folders/x/AppTranslocation/abc/d/Scout.app")).toBe(true);
    expect(isDisallowedMenuBundlePath("/Applications/Scout.app")).toBe(false);

    // Explicit env override pointing at a backup folder is ignored.
    expect(resolveInstalledMenuTarget({
      env: { OPENSCOUT_SCOUT_APP_PATH: "/Users/example/scout-backup-20261005-203548/Applications/Scout.app" },
      home: "/Users/example",
      exists: () => true,
    })?.appBundlePath).toBe("/Applications/Scout.app");
  });
});
