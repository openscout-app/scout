import { describe, expect, test } from "bun:test";

import type { LifecycleProcess, LifecycleTree } from "../app-lifecycle.ts";
import {
  assertAppNotOlderThanCli,
  excludedAppLocation,
  findRepoDistDirectory,
  lifecycleProblems,
  parseAppCommand,
  runAppCommand,
  selectInstalledAppBundle,
  startTreeReady,
} from "./app.ts";
import { parseAppCommand as parseAppGrammar } from "../../../bin/lifecycle-preflight.mjs";

function process(layer: LifecycleProcess["layer"], pid: number): LifecycleProcess {
  return {
    pid,
    ppid: 1,
    command: layer,
    args: layer,
    executable: layer,
    elapsedSeconds: 1,
    layer,
    canonical: true,
    superseded: false,
  };
}

function treeWith(input: {
  owned?: LifecycleProcess[];
  foreign?: LifecycleProcess[];
} = {}): LifecycleTree {
  const layers: LifecycleTree["layers"] = {
    scoutd: [],
    base: [],
    probes: [],
    broker: [],
    edge: [],
    web: [],
    app: [],
    menu: [],
    pairing: [],
    bridge: [],
    computer: [],
  };
  for (const entry of input.owned ?? []) layers[entry.layer].push(entry);
  return {
    layers,
    foreign: input.foreign ?? [],
    retired: [],
    expected: {
      appBundlePath: "/repo/Scout.app",
      menuBundlePath: "/repo/ScoutMenu.app",
      appExecutable: "/repo/Scout.app/Scout",
      menuExecutable: "/repo/ScoutMenu.app/ScoutMenu",
      serviceRoot: "/repo",
    },
  };
}

describe("lifecycleProblems", () => {
  test("does not fail stop because a sibling checkout is still running", () => {
    const foreign = { ...process("app", 900), canonical: false };
    expect(lifecycleProblems("stop", "all", treeWith({ foreign: [foreign] }))).toEqual([]);
  });

  test("fails stop when one of our targeted processes survives", () => {
    expect(lifecycleProblems("stop", "all", treeWith({ owned: [process("broker", 300)] })))
      .toEqual(["broker pid 300 is still running after stop"]);
  });

  test("fails stop when an owned service survives after its scoutd root exits", () => {
    const detached = {
      ...process("broker", 301),
      args: "scout-broker run /repo/packages/runtime/bin/openscout-runtime.mjs broker",
      canonical: false,
    };
    expect(lifecycleProblems("stop", "all", treeWith({ foreign: [detached] })))
      .toEqual(["broker pid 301 is still running after stop"]);
  });

  test("apps-only stop ignores intentionally running services", () => {
    expect(lifecycleProblems("stop", "apps", treeWith({ owned: [process("broker", 300)] })))
      .toEqual([]);
  });

  test("status fails for a detached process from this checkout", () => {
    const detached = {
      ...process("broker", 301),
      args: "scout-broker run /repo/packages/runtime/bin/openscout-runtime.mjs broker",
      canonical: false,
    };
    expect(lifecycleProblems("status", "all", treeWith({ foreign: [detached] })))
      .toEqual([
        "broker pid 301 references this checkout but is detached from its expected process tree: broker",
      ]);
  });
});

describe("startTreeReady", () => {
  const supervisedProcesses = [
    process("scoutd", 100),
    process("base", 101),
    process("probes", 102),
    process("broker", 103),
    process("edge", 104),
    process("pairing", 105),
  ];
  const appProcesses = [process("app", 200), process("menu", 201)];

  test("keeps a full start waiting when the web child is still missing", () => {
    expect(startTreeReady(treeWith({
      owned: [...supervisedProcesses, ...appProcesses],
    }), "all")).toBe(false);
  });

  test("accepts a full start only after the complete supervised tree is present", () => {
    expect(startTreeReady(treeWith({
      owned: [...supervisedProcesses, process("web", 106), ...appProcesses],
    }), "all")).toBe(true);
  });

  test("keeps apps-only starts scoped to Scout and its menu helper", () => {
    expect(startTreeReady(treeWith({ owned: appProcesses }), "apps")).toBe(true);
  });

  test("does not wait for the optional ScoutDesk helper on Scout Desktop bundles", () => {
    const desktopTree = treeWith({ owned: [process("app", 200)] });
    desktopTree.expected.kind = "desktop";
    desktopTree.expected.appBundlePath = "/Applications/Scout.app";
    desktopTree.expected.menuRequired = false;
    expect(startTreeReady(desktopTree, "apps")).toBe(true);
  });

  test("waits for the embedded ScoutMenu on the retired Swift app", () => {
    const swiftTree = treeWith({ owned: [process("app", 200)] });
    swiftTree.expected.kind = "retired-swift-app";
    swiftTree.expected.menuRequired = true;
    expect(startTreeReady(swiftTree, "apps")).toBe(false);
  });
});

describe("selectInstalledAppBundle", () => {
  const ids = (map: Record<string, string>) => (path: string) => map[path] ?? null;

  test("prefers Scout Desktop by bundle id over the retired Swift app, whatever the file names", () => {
    const desktop = "/Applications/Scout.app";
    const swift = "/Applications/OpenScout.app";
    const existing = new Set([desktop, swift]);
    expect(selectInstalledAppBundle([], "/Users/you", {
      pathExists: (path) => existing.has(path),
      bundleIdOf: ids({ [desktop]: "app.openscout.desktop", [swift]: "app.openscout.scout" }),
    })).toBe(desktop);

    // The Swift app at /Applications/Scout.app and Scout Desktop under its
    // earlier filename: the bundle id decides, not the name.
    const legacyNamedDesktop = "/Applications/Scout Desktop.app";
    expect(selectInstalledAppBundle([], "/Users/you", {
      pathExists: (path) => path === desktop || path === legacyNamedDesktop,
      bundleIdOf: ids({ [desktop]: "app.openscout.scout", [legacyNamedDesktop]: "app.openscout.desktop" }),
    })).toBe(legacyNamedDesktop);

    const relocatedDesktop = "/Volumes/Apps/Scout Desktop.app";
    const relocatedLegacy = "/Volumes/Apps/Scout.app";
    expect(selectInstalledAppBundle(
      [relocatedLegacy, relocatedDesktop],
      "/Users/you",
      {
        pathExists: (path) => path === relocatedLegacy || path === relocatedDesktop,
        isWritable: () => true,
        bundleIdOf: ids({ [relocatedDesktop]: "app.openscout.desktop", [relocatedLegacy]: "app.openscout.scout" }),
      },
    )).toBe(relocatedDesktop);
  });

  test("never selects a foreign bundle named Scout.app", () => {
    const foreign = "/Applications/Scout.app";
    const swift = "/Applications/OpenScout.app";
    expect(selectInstalledAppBundle([], "/Users/you", {
      pathExists: (path) => path === foreign,
      bundleIdOf: ids({ [foreign]: "com.example.scout" }),
    })).toBeNull();
    expect(selectInstalledAppBundle([], "/Users/you", {
      pathExists: (path) => path === foreign || path === swift,
      bundleIdOf: ids({ [foreign]: "com.example.scout", [swift]: "app.openscout.scout" }),
    })).toBe(swift);
  });

  test("prefers the conventional installed app over Spotlight worktree matches", () => {
    const installed = "/Applications/OpenScout.app";
    const existing = new Set([
      installed,
      "/Users/you/dev/openscout/apps/macos/dist/Scout.app",
    ]);

    expect(selectInstalledAppBundle(
      [...existing].reverse(),
      "/Users/you",
      (path) => existing.has(path),
    )).toBe(installed);
  });

  test("never treats a repo-built Scout.app as an installed fallback", () => {
    const worktreeBuild = "/Users/you/dev/openscout/apps/macos/dist/Scout.app";

    expect(selectInstalledAppBundle(
      [worktreeBuild],
      "/Users/you",
      (path) => path === worktreeBuild,
    )).toBeNull();
  });

  test("accepts a relocated OpenScout.app on a writable volume when no conventional install exists", () => {
    const relocated = "/Volumes/Apps/OpenScout.app";

    expect(selectInstalledAppBundle(
      [relocated],
      "/Users/you",
      { pathExists: (path) => path === relocated, isWritable: () => true },
    )).toBe(relocated);
  });

  const home = "/Users/you";
  const excluded: Array<[string, string]> = [
    ["/Users/you/Downloads/backup-2026-11/Scout.app", "Downloads"],
    ["/Users/you/.Trash/Scout.app", "the Trash"],
    ["/Volumes/External/.Trashes/501/Scout.app", "the Trash"],
    ["/private/var/folders/xy/abc/T/scout-install-1/Scout.app", "a temporary folder"],
    ["/var/folders/xy/abc/T/Scout.app", "a temporary folder"],
    ["/tmp/Scout.app", "a temporary folder"],
    ["/private/tmp/unpacked/Scout.app", "a temporary folder"],
    ["/custom-tmp/Scout.app", "a temporary folder"],
    ["/Users/you/Apps/Scout.app.openscout-previous", "an install backup"],
    ["/Users/you/Apps/Scout.app.openscout-previous/Scout.app", "an install backup"],
    ["/Volumes/Scout 0.6.1/Scout.app", "a read-only volume (a mounted disk image)"],
    ["/Users/you/dev/openscout/apps/macos/dist/Scout.app", "a checkout build"],
    ["/Users/you/dev/openscout/apps/electron/dist/release/mac-arm64/Scout.app", "a checkout build"],
    ["/Users/you/dev/openscout/apps/electron/dist/previous/Scout.app", "an install backup"],
    ["/Users/you/dev/openscout/apps/electron/dist/release.prev/mac-arm64/Scout.app", "an install backup"],
  ];
  for (const [path, reason] of excluded) {
    test(`never launches a Spotlight hit in ${reason}: ${path}`, () => {
      const options = {
        pathExists: (candidate: string) => candidate === path,
        tmpdir: "/custom-tmp",
        isWritable: (candidate: string) => !candidate.startsWith("/Volumes/Scout "),
      };
      expect(excludedAppLocation(path, home, options)).toBe(reason);
      expect(selectInstalledAppBundle([path], home, options)).toBeNull();
    });
  }

  test("skips excluded hits and takes the next installed copy", () => {
    const kept = "/Users/you/Applications/Tools/Scout.app";
    const hits = ["/Users/you/Downloads/old/Scout.app", "/Users/you/.Trash/Scout.app", kept];
    expect(selectInstalledAppBundle(hits, home, { pathExists: (path) => hits.includes(path), tmpdir: "/custom-tmp" }))
      .toBe(kept);
  });

  test("/Applications and ~/Applications win before any Spotlight hit", () => {
    const existing = new Set(["/Users/you/Applications/Scout.app", "/Volumes/Apps/Scout.app"]);
    expect(selectInstalledAppBundle([...existing], home, { pathExists: (path) => existing.has(path), isWritable: () => true }))
      .toBe("/Users/you/Applications/Scout.app");
  });
});

describe("assertAppNotOlderThanCli", () => {
  test("refuses an app whose major.minor is older than the CLI, with the next step", () => {
    expect(() => assertAppNotOlderThanCli("/Applications/Scout.app", "0.6.1", "0.7.1")).toThrow(
      "Scout.app 0.6.1 at /Applications/Scout.app is older than this CLI (0.7.1). Run `scout desktop update`.",
    );
    expect(() => assertAppNotOlderThanCli("/Applications/Scout.app", "0.9.4", "1.0.0")).toThrow("older than this CLI");
  });

  test("accepts the same or a newer major.minor, a patch behind, or an unreadable version", () => {
    for (const version of ["0.7.0", "0.7.1", "0.7.9", "0.8.0", "1.0.0", null, "unknown"]) {
      expect(() => assertAppNotOlderThanCli("/Applications/Scout.app", version, "0.7.1")).not.toThrow();
    }
  });
});

describe("parseAppCommand", () => {
  test("bare command and explicit open default to opening Scout Desktop", () => {
    expect(parseAppCommand([]).action).toBe("open");
    expect(parseAppCommand(["open"]).action).toBe("open");
    expect(parseAppCommand(["status"]).action).toBe("status");
  });

  test("restart waits for in-flight work by default", () => {
    const command = parseAppCommand(["restart"]);
    expect(command.action).toBe("restart");
    expect(command.now).toBe(false);
    expect(command.drainTimeoutMs).toBe(30 * 60_000);
  });

  test("--now and --timeout are parsed, and the timeout value is not a subcommand", () => {
    expect(parseAppCommand(["restart", "--now"]).now).toBe(true);
    expect(parseAppCommand(["restart", "--timeout", "90s"]).drainTimeoutMs).toBe(90_000);
    expect(parseAppCommand(["--timeout=2h", "stop"])).toMatchObject({ action: "stop", drainTimeoutMs: 7_200_000 });
  });

  test("rejects an unreadable --timeout", () => {
    expect(() => parseAppCommand(["restart", "--timeout", "soon"])).toThrow("invalid --timeout");
  });
});

describe("runAppCommand help and open", () => {
  test("bare command opens Scout Desktop without touching services", async () => {
    const opened: string[] = [];
    const values: Array<{ value: unknown; rendered: string }> = [];
    const context = {
      output: {
        writeText: () => { throw new Error("unexpected text"); },
        writeValue: (value: unknown, render: (v: unknown) => string) => {
          values.push({ value, rendered: render(value) });
        },
      },
    } as unknown as Parameters<typeof runAppCommand>[0];
    await runAppCommand(context, [], {
      resolveBundle: () => ({
        kind: "desktop",
        appBundlePath: "/Applications/Scout.app",
        menuBundlePath: "/Applications/Scout.app/Contents/Library/LoginItems/ScoutDesk.app",
        appExecutable: "/Applications/Scout.app/Contents/MacOS/Scout",
        menuExecutable: "/Applications/Scout.app/Contents/Library/LoginItems/ScoutDesk.app/Contents/MacOS/scout-desk",
        computerBundlePath: "/Applications/Scout.app/Contents/Library/LoginItems/ScoutComputer.app",
        serviceRoot: null,
        menuRequired: false,
      }),
      openBundle: (bundlePath) => {
        opened.push(bundlePath);
        return { status: 0, stderr: "" };
      },
    });
    expect(opened).toEqual(["/Applications/Scout.app"]);
    expect(values).toEqual([{
      value: {
        action: "open",
        bundlePath: "/Applications/Scout.app",
        launched: true,
        message: "Opened Scout Desktop (/Applications/Scout.app).",
      },
      rendered: "Opened Scout Desktop (/Applications/Scout.app).",
    }]);
  });

  test("--help after a verb prints help instead of running the verb", async () => {
    const written: string[] = [];
    const context = {
      output: {
        writeText: (text: string) => written.push(text),
        writeValue: () => { throw new Error("lifecycle verb ran"); },
      },
    } as unknown as Parameters<typeof runAppCommand>[0];
    await runAppCommand(context, ["restart", "--help"]);
    expect(written[0]).toContain("scout desktop — open, install, update, and run the Scout desktop app");
  });

  test("install and update help is the installer's help", async () => {
    for (const args of [["install", "--help"], ["update", "-h"]]) {
      const written: string[] = [];
      const context = {
        output: {
          writeText: (text: string) => written.push(text),
          writeValue: () => { throw new Error("installer ran"); },
        },
      } as unknown as Parameters<typeof runAppCommand>[0];
      await runAppCommand(context, args);
      expect(written[0]).toContain("scout desktop install — install or update the signed Scout desktop apps");
    }
  });
});

test("the app grammar hands install and update their own arguments", () => {
  expect(parseAppGrammar(["install", "legacy", "--version", "v0.7.1"]))
    .toEqual({ action: "install", args: ["legacy", "--version", "v0.7.1"], json: false });
  expect(parseAppGrammar(["update", "--check"])).toEqual({ action: "update", args: ["--check"], json: false });
  expect(() => parseAppCommand(["update"])).toThrow("not a lifecycle action");
});

test("findRepoDistDirectory prefers Electron release builds over retired Swift builds and checks workspace children", () => {
  const electronBuild = "/workspace/app-repo/apps/electron/dist/release/mac-arm64/Scout.app";
  const swiftBuild = "/workspace/app-repo/apps/macos/dist/Scout.app";
  expect(findRepoDistDirectory(
    "/workspace",
    (path) => path === electronBuild || path === swiftBuild,
    (dir) => dir === "/workspace" ? ["/workspace/app-repo"] : [],
  )).toBe(electronBuild);
  expect(findRepoDistDirectory("/workspace/app-repo/packages/web", (path) => path === swiftBuild))
    .toBe(swiftBuild);
  // Rejects symlinked release -> previous rollback targets.
  expect(findRepoDistDirectory(
    "/workspace/app-repo",
    (path) => path === electronBuild,
    () => [],
    (path) => path.replace("/dist/release/mac-arm64/", "/dist/previous/"),
  )).toBeNull();
  expect(findRepoDistDirectory("/workspace", () => false)).toBeNull();
});

test("app rejects unsupported flags and extra actions before lifecycle work", () => {
  for (const args of [["restart", "--unsupported"], ["stop", "-x"], ["start", "restart"]]) {
    expect(() => parseAppCommand(args)).toThrow("unexpected");
  }
});
