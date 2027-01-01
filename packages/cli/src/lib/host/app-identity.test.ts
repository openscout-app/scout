import { describe, expect, test } from "bun:test";

import {
  classifyScoutBundle,
  classifyScoutBundleId,
  classifyScoutProcessCommand,
  DEFAULT_SCOUT_DESKTOP_APP_PATH,
  isRemovableScoutAppBundleId,
  isRetiredScoutLaunchdLabel,
  isScoutDeskChildWorkerCommand,
  parseScoutDesktopRelease,
  RETIRED_SCOUT_APP_NAMES,
  RETIRED_SCOUT_BUNDLE_IDS,
  RETIRED_SCOUT_LAUNCHD_PREFIXES,
  SCOUT_COMPUTER_LAUNCHD_LABEL,
  SCOUT_DESKTOP_BUNDLE_ID,
  SCOUT_DESKTOP_RELEASE_DOWNLOAD_PREFIX,
  SCOUT_DESKTOP_RELEASE_FEED_URL,
  scoutAppUninstallCandidates,
  scoutDesktopHelperPaths,
  scoutDesktopInstallCandidates,
} from "./app-identity.ts";

const DMG = `${SCOUT_DESKTOP_RELEASE_DOWNLOAD_PREFIX}v0.9.2/Scout-0.9.2-arm64.dmg`;
const SHA = "a".repeat(64);

describe("Scout Desktop identity", () => {
  test("is app.openscout.desktop at /Applications/Scout.app", () => {
    expect(SCOUT_DESKTOP_BUNDLE_ID).toBe("app.openscout.desktop");
    expect(DEFAULT_SCOUT_DESKTOP_APP_PATH).toBe("/Applications/Scout.app");
    expect(scoutDesktopInstallCandidates("/Users/you")).toEqual([
      "/Applications/Scout.app",
      "/Applications/Scout Desktop.app",
      "/Users/you/Applications/Scout.app",
      "/Users/you/Applications/Scout Desktop.app",
    ]);
  });

  test("names the helpers the bundle carries", () => {
    const helpers = scoutDesktopHelperPaths("/Applications/Scout.app");
    expect(helpers.desk).toBe("/Applications/Scout.app/Contents/Library/LoginItems/ScoutDesk.app");
    expect(helpers.deskCandidates).toEqual([
      "/Applications/Scout.app/Contents/Library/LoginItems/ScoutDesk.app",
      "/Applications/Scout.app/Contents/Library/LoginItems/Scout Desk.app",
      "/Applications/Scout.app/Contents/Library/LoginItems/ScoutCompanion.app",
    ]);
    expect(helpers.deskExecutables[0]).toBe(
      "/Applications/Scout.app/Contents/Library/LoginItems/ScoutDesk.app/Contents/MacOS/scout-desk",
    );
    expect(helpers.computer).toBe("/Applications/Scout.app/Contents/Library/LoginItems/ScoutComputer.app");
    expect(helpers.computerAgent).toBe("/Applications/Scout.app/Contents/Library/LoginItems/ScoutComputer.app");
    expect(helpers.computerExecutable).toBe(
      "/Applications/Scout.app/Contents/Library/LoginItems/ScoutComputer.app/Contents/MacOS/ScoutComputer",
    );
    expect(helpers.computerAgentExecutable).toBe(
      "/Applications/Scout.app/Contents/Library/LoginItems/ScoutComputer.app/Contents/MacOS/ScoutComputerAgent",
    );
    expect(SCOUT_COMPUTER_LAUNCHD_LABEL).toBe("app.openscout.scout.computer");
  });

  test("lists the retired artifacts explicitly", () => {
    expect([...RETIRED_SCOUT_BUNDLE_IDS]).toEqual(["app.openscout.scout", "app.openscout.scout.menu"]);
    expect([...RETIRED_SCOUT_APP_NAMES]).toEqual(["OpenScout.app", "ScoutMenu.app"]);
    expect([...RETIRED_SCOUT_LAUNCHD_PREFIXES]).toEqual(["dev.openscout"]);
    expect(isRetiredScoutLaunchdLabel("dev.openscout")).toBe(true);
    expect(isRetiredScoutLaunchdLabel("dev.openscout.broker-fallback")).toBe(true);
    expect(isRetiredScoutLaunchdLabel("dev.openscoutish")).toBe(false);
    expect(isRetiredScoutLaunchdLabel("app.openscout")).toBe(false);
  });
});

describe("parseScoutDesktopRelease", () => {
  test("reads { version, url, sha256? } from the feed", () => {
    expect(SCOUT_DESKTOP_RELEASE_FEED_URL).toBe("https://openscout.app/desktop-release.json");
    expect(parseScoutDesktopRelease({ version: "0.9.2", url: DMG })).toEqual({
      version: "0.9.2", url: DMG, tag: "v0.9.2", assetName: "Scout-0.9.2-arm64.dmg", sha256: null,
    });
    expect(parseScoutDesktopRelease(JSON.stringify({ version: "v0.9.2", url: DMG, sha256: SHA.toUpperCase() })))
      .toMatchObject({ version: "0.9.2", sha256: SHA });
  });

  const rejected: Array<[string, unknown]> = [
    ["malformed JSON", "{"],
    ["an array", [{ version: "0.9.2", url: DMG }]],
    ["a missing version", { url: DMG }],
    ["a non-semver version", { version: "latest", url: DMG }],
    ["another host", { version: "0.9.2", url: "https://example.test/openscout-app/scout/releases/download/v0.9.2/Scout.dmg" }],
    ["another repository", { version: "0.9.2", url: "https://github.com/someone/scout/releases/download/v0.9.2/Scout.dmg" }],
    ["plain http", { version: "0.9.2", url: DMG.replace("https://", "http://") }],
    ["a non-DMG asset", { version: "0.9.2", url: DMG.replace(".dmg", ".zip") }],
    ["a query string", { version: "0.9.2", url: `${DMG}?x=.dmg` }],
    ["extra path segments", { version: "0.9.2", url: `${SCOUT_DESKTOP_RELEASE_DOWNLOAD_PREFIX}v0.9.2/sub/Scout.dmg` }],
    ["traversal", { version: "0.9.2", url: `${SCOUT_DESKTOP_RELEASE_DOWNLOAD_PREFIX}../v0.9.2/Scout.dmg` }],
    ["a malformed sha256", { version: "0.9.2", url: DMG, sha256: "abc" }],
    ["a non-string sha256", { version: "0.9.2", url: DMG, sha256: 42 }],
  ];
  for (const [label, raw] of rejected) {
    test(`rejects ${label}`, () => {
      expect(parseScoutDesktopRelease(raw)).toBeNull();
    });
  }
});

describe("bundle classification", () => {
  test("Scout Desktop, under either filename", () => {
    expect(classifyScoutBundle({ path: "/Applications/Scout.app", bundleId: "app.openscout.desktop" }))
      .toEqual({ kind: "desktop", retired: false, legacyFilename: false });
    expect(classifyScoutBundle({ path: "/Applications/Scout Desktop.app", bundleId: "app.openscout.desktop" }))
      .toEqual({ kind: "desktop", retired: false, legacyFilename: true });
  });

  test("the retired Swift app and ScoutMenu", () => {
    expect(classifyScoutBundle({ path: "/Applications/Scout.app", bundleId: "app.openscout.scout" }))
      .toEqual({ kind: "retired-swift-app", retired: true, legacyFilename: false });
    expect(classifyScoutBundle({ path: "/Applications/OpenScout.app", bundleId: "app.openscout.scout" }).kind)
      .toBe("retired-swift-app");
    expect(classifyScoutBundle({ path: "/Applications/ScoutMenu.app", bundleId: "app.openscout.scout.menu" }))
      .toEqual({ kind: "retired-menu", retired: true, legacyFilename: false });
  });

  test("the bundled helpers", () => {
    expect(classifyScoutBundleId("app.openscout.desk")).toBe("desk-helper");
    expect(classifyScoutBundleId("app.openscout.scout.computer")).toBe("computer-helper");
  });

  test("a foreign bundle named Scout.app is foreign", () => {
    expect(classifyScoutBundle({ path: "/Applications/Scout.app", bundleId: "com.example.scout" }))
      .toEqual({ kind: "foreign", retired: false, legacyFilename: false });
    expect(classifyScoutBundleId(null)).toBe("foreign");
    expect(classifyScoutBundleId("")).toBe("foreign");
  });

  test("uninstall removes Scout Desktop and retired apps, never a helper or a foreign bundle on its own", () => {
    expect(isRemovableScoutAppBundleId("app.openscout.desktop")).toBe(true);
    expect(isRemovableScoutAppBundleId("app.openscout.scout")).toBe(true);
    expect(isRemovableScoutAppBundleId("app.openscout.scout.menu")).toBe(true);
    expect(isRemovableScoutAppBundleId("app.openscout.desk")).toBe(false);
    expect(isRemovableScoutAppBundleId("com.example.scout")).toBe(false);
    expect(isRemovableScoutAppBundleId(null)).toBe(false);
    expect(scoutAppUninstallCandidates("/Users/you")).toEqual([
      "/Applications/Scout.app",
      "/Applications/Scout Desktop.app",
      "/Applications/OpenScout.app",
      "/Applications/ScoutMenu.app",
      "/Users/you/Applications/Scout.app",
      "/Users/you/Applications/Scout Desktop.app",
      "/Users/you/Applications/OpenScout.app",
      "/Users/you/Applications/ScoutMenu.app",
    ]);
  });
});

describe("classifyScoutProcessCommand", () => {
  const app = "/Applications/Scout.app";
  const cases: Array<[string, ReturnType<typeof classifyScoutProcessCommand>]> = [
    [`${app}/Contents/Library/LoginItems/ScoutDesk.app/Contents/MacOS/scout-desk`, "desk"],
    [`${app}/Contents/Library/LoginItems/ScoutDesk.app/Contents/MacOS/scout-desk --fab-mic-worker`, "desk"],
    ["/Users/First Last/dist/Scout Desk.app/Contents/MacOS/scout-desk", "desk"],
    [`${app}/Contents/Library/LoginItems/ScoutCompanion.app/Contents/MacOS/scout-desk`, "desk"],
    [`${app}/Contents/Library/LoginItems/ScoutComputer.app/Contents/MacOS/ScoutComputer`, "computer"],
    [`${app}/Contents/Library/LoginItems/ScoutComputer.app/Contents/MacOS/ScoutComputerAgent agent --launchd`, "computer-agent"],
    [`${app}/Contents/Library/LoginItems/ScoutComputer.app/Contents/Helpers/ScoutComputerAgent.app/Contents/MacOS/ScoutComputerAgent agent --launchd`, "computer-agent"],
    [`${app}/Contents/Library/LoginItems/ScoutMenu.app/Contents/MacOS/ScoutMenu`, "retired-menu"],
    ["/Applications/ScoutMenu.app/Contents/MacOS/ScoutMenu", "retired-menu"],
    [`${app}/Contents/Frameworks/Scout Helper (Renderer).app/Contents/MacOS/Scout Helper (Renderer) --type=renderer`, "desktop-helper"],
    [`${app}/Contents/Frameworks/Scout Helper.app/Contents/MacOS/Scout Helper --type=gpu-process`, "desktop-helper"],
    [`${app}/Contents/MacOS/Scout`, null],
    ["/usr/bin/tail -f /Applications/Scout.app/Contents/Library/LoginItems/ScoutDesk.app/Contents/MacOS/scout-desk", null],
    ["scout-broker", null],
  ];
  for (const [command, kind] of cases) {
    test(`${kind ?? "not a helper"}: ${command}`, () => {
      expect(classifyScoutProcessCommand(command)).toBe(kind);
    });
  }

  test("identifies Scout Desk child worker subprocesses separately from the menu bar item", () => {
    expect(isScoutDeskChildWorkerCommand(`${app}/Contents/Library/LoginItems/ScoutDesk.app/Contents/MacOS/scout-desk`)).toBe(false);
    expect(isScoutDeskChildWorkerCommand(`${app}/Contents/Library/LoginItems/ScoutDesk.app/Contents/MacOS/scout-desk --fab-mic-worker`)).toBe(true);
    expect(isScoutDeskChildWorkerCommand(`${app}/Contents/Library/LoginItems/ScoutDesk.app/Contents/MacOS/scout-desk --fab-hyper-guard`)).toBe(true);
  });
});
