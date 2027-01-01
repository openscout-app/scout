import { required } from "../shared/errors.ts";
import { describe, expect, test } from "bun:test";

import type { ManagedInstallRecord } from "@openscout/runtime/managed-installs";

import { doctorHostCheck } from "../../cli/doctor-checks.ts";
import type { ProcessRecord } from "../../cli/app-lifecycle.ts";
import {
  bundleExecutablePath,
  HOST_FACET_IDS,
  HOST_INVENTORY_SCHEMA,
  inspectHostInventory,
  parseLaunchctlPrint,
  parseSystemdUnit,
  worstHostVerdict,
  type HostBundleInfo,
  type HostInventory,
  type HostInventoryDeps,
  type HostLaunchdJob,
  type HostRuntimeHealth,
  type HostServiceDefinitionFile,
} from "./inventory.ts";

const HOME = "/Users/tester";
const SUPPORT = `${HOME}/.openscout/state`;
const APP = "/Applications/Scout.app";
const LEGACY = "/Applications/Scout Desktop.app";
const LOGIN = `${APP}/Contents/Library/LoginItems`;
const DESK = `${LOGIN}/ScoutDesk.app`;
const COMPUTER = `${LOGIN}/ScoutComputer.app`;
const AGENT_EXE = `${COMPUTER}/Contents/MacOS/ScoutComputerAgent`;
const RUNTIME_PLIST = `${HOME}/Library/LaunchAgents/app.openscout.plist`;
const COMPUTER_PLIST = `${HOME}/Library/LaunchAgents/app.openscout.scout.computer.plist`;
const SCOUTD = "/opt/scout/lib/node_modules/@openscout/scout/bin/scoutd";
const NOW = 1_000_000_000;

type World = {
  platform?: NodeJS.Platform;
  /** Paths that exist; a path maps to true, or null when it cannot be stat'd. */
  paths: Record<string, boolean | null>;
  bundles: Record<string, HostBundleInfo | null>;
  definitions: Record<string, HostServiceDefinitionFile | null>;
  jobs: Record<string, HostLaunchdJob | null>;
  launchAgents?: string[] | null;
  processes: ProcessRecord[] | null;
  mtimes?: Record<string, number>;
  health?: HostRuntimeHealth | "throw";
  ledger?: ManagedInstallRecord[] | null;
  cliVersion?: string;
};

function proc(pid: number, args: string, elapsedSeconds = 60, ppid = 1): ProcessRecord {
  const head = args.split(/\s+/)[0] ?? "";
  return { pid, ppid, args, command: head, executable: head, elapsedSeconds };
}

function bundle(bundleId: string, version = "0.10.1", build = "7374", executable: string | null = null): HostBundleInfo {
  return { bundleId, version, build, executable };
}

function health(input: Partial<HostRuntimeHealth> = {}): HostRuntimeHealth {
  return {
    reachable: true, ok: true, nodeId: "node-a", version: "0.10.1", commit: null, mode: "production",
    services: { web: { state: "running", pid: 42, healthy: true, url: "http://127.0.0.1:43120", expected: true } },
    error: null,
    ...input,
  };
}

function deps(world: World): HostInventoryDeps {
  const platform = world.platform ?? "darwin";
  return {
    platform,
    arch: "arm64",
    home: HOME,
    now: () => NOW,
    exists: (path) => (path in world.paths ? world.paths[path] : false),
    listDirectory: (path) => (path === `${HOME}/Library/LaunchAgents` ? (world.launchAgents === undefined ? [] : world.launchAgents) : []),
    readBundle: (path) => world.bundles[path] ?? null,
    readServiceDefinition: (path) => world.definitions[path] ?? null,
    launchdJob: (label) => (label in world.jobs ? world.jobs[label] : { loaded: false, pid: null, state: null }),
    processes: () => world.processes,
    fileModifiedAt: (path) => world.mtimes?.[path] ?? null,
    cli: () => ({ executable: "/opt/scout/bin/scout", realPath: "/opt/scout/lib/node_modules/@openscout/scout/bin/scout.mjs", version: world.cliVersion ?? "0.10.1", commit: null, checkout: false }),
    runtimeHealth: async () => {
      if (world.health === "throw") throw new Error("connect ECONNREFUSED");
      return world.health ?? health();
    },
    ledger: async () => (world.ledger === undefined ? [] : world.ledger),
    ledgerPath: `${SUPPORT}/managed-installs.json`,
    expectedSupportDirectory: SUPPORT,
    serviceLabel: "app.openscout",
    serviceDefinitionPath: platform === "darwin" ? RUNTIME_PLIST : platform === "linux" ? `${HOME}/.config/systemd/user/openscout.service` : null,
    brokerUrl: "http://127.0.0.1:43110",
  };
}

/** A healthy Electron host: Scout Desktop with its helpers, runtime service up, Scout Computer idle. */
function healthyWorld(): World {
  return {
    paths: {
      [APP]: true, [DESK]: true, [COMPUTER]: true, [RUNTIME_PLIST]: true, [COMPUTER_PLIST]: true, [SCOUTD]: true,
    },
    bundles: {
      [APP]: bundle("app.openscout.desktop", "0.10.1", "7374", "Scout"),
      [DESK]: bundle("app.openscout.desk", "0.10.1", "7374", "scout-desk"),
      [COMPUTER]: bundle("app.openscout.scout.computer", "0.10.1", "7374", "ScoutComputer"),
    },
    definitions: {
      [RUNTIME_PLIST]: { label: "app.openscout", programArguments: [SCOUTD, "supervise"], environment: { OPENSCOUT_SUPPORT_DIRECTORY: SUPPORT } },
      [COMPUTER_PLIST]: { label: "app.openscout.scout.computer", programArguments: [AGENT_EXE, "agent", "--launchd"], environment: {} },
    },
    jobs: {
      "app.openscout": { loaded: true, pid: 100, state: "running" },
      // Socket-activated: loaded, no process until a client connects.
      "app.openscout.scout.computer": { loaded: true, pid: null, state: "waiting" },
    },
    processes: [
      proc(100, `${SCOUTD} supervise`),
      proc(101, "scout-broker", 60, 100),
      proc(102, "scout-web", 60, 100),
      proc(103, "/opt/scout/bin/bun /opt/scout/lib/pairing-runtime-controller.mjs", 60, 100),
      proc(200, `${APP}/Contents/MacOS/Scout`),
      proc(201, `${APP}/Contents/Frameworks/Scout Helper.app/Contents/MacOS/Scout Helper --type=utility`, 60, 200),
      proc(202, `${APP}/Contents/Frameworks/Scout Helper (Renderer).app/Contents/MacOS/Scout Helper (Renderer) --type=renderer`, 60, 200),
      proc(210, `${DESK}/Contents/MacOS/scout-desk`),
    ],
  };
}

async function inventoryOf(world: World): Promise<HostInventory> {
  return inspectHostInventory(deps(world));
}

function codes(inventory: HostInventory): string[] {
  return inventory.findings.map((finding) => finding.code).sort();
}

describe("host inventory", () => {
  test("healthy macOS Electron host, with an idle socket-activated Scout Computer agent", async () => {
    const inventory = await inventoryOf(healthyWorld());
    expect(inventory.schema).toBe(HOST_INVENTORY_SCHEMA);
    expect(Object.keys(inventory.facets)).toEqual([...HOST_FACET_IDS]);
    expect(inventory.verdict).toBe("ok");
    expect(inventory.complete).toBe(true);
    expect(inventory.findings).toEqual([]);

    const { cli, runtime, desktop, desk, computer, web, pairing, retired } = inventory.facets;
    expect(cli).toMatchObject({ install: "installed", source: "npm", version: "0.10.1" });
    expect(runtime).toMatchObject({ install: "installed", run: "running", source: "npm", version: "0.10.1", verdict: "ok" });
    expect(runtime.service).toMatchObject({ label: "app.openscout", supportDirectory: SUPPORT, loaded: true, pid: 100 });
    expect(runtime.processes).toEqual([expect.objectContaining({ pid: 100, path: SCOUTD, fromInstalledCopy: true })]);
    expect(runtime.details).toMatchObject({ nodeId: "node-a", reachable: true, versionMatchesCli: true });

    expect(desktop).toMatchObject({ install: "installed", run: "running", version: "0.10.1", build: "7374", path: APP });
    // Electron's helpers are not counted as copies of the app.
    expect(desktop.processes.map((process) => process.pid)).toEqual([200]);
    expect(desk).toMatchObject({ install: "installed", run: "running", path: DESK });
    expect(computer).toMatchObject({ install: "installed", run: "idle", verdict: "ok" });
    expect(computer.details).toMatchObject({ socketActivated: true });
    expect(web).toMatchObject({ run: "running", details: { url: "http://127.0.0.1:43120" } });
    expect(pairing).toMatchObject({ run: "running", details: { controllers: 1 } });
    expect(retired).toMatchObject({ install: "missing", run: "stopped", verdict: "ok" });

    expect(doctorHostCheck(inventory)).toMatchObject({ name: "host", state: "working" });
    // Stable, serializable JSON.
    expect(JSON.parse(JSON.stringify(inventory))).toEqual(inventory);
  });

  test("a Scout Computer agent and Scout Desk running from another copy are stale processes", async () => {
    const world = healthyWorld();
    const otherAgent = "/Users/tester/dev/apps/dist/Scout.app/Contents/Library/LoginItems/ScoutComputer.app/Contents/MacOS/ScoutComputerAgent";
    const otherDesk = "/Users/tester/dev/apps/dist/Scout.app/Contents/Library/LoginItems/ScoutDesk.app/Contents/MacOS/scout-desk";
    world.processes = [
      ...required(world.processes, "world").filter((record) => record.pid !== 210),
      proc(300, `${otherAgent} agent --launchd`),
      proc(301, otherDesk),
      // Same path as installed, but the bundle was replaced after it started.
      proc(302, `${COMPUTER}/Contents/MacOS/ScoutComputer`, 3_600),
    ];
    world.paths[otherAgent] = true;
    world.paths[`${COMPUTER}/Contents/MacOS/ScoutComputer`] = true;
    world.mtimes = { [`${COMPUTER}/Contents/MacOS/ScoutComputer`]: NOW - 60_000 };
    // launchd still names a pid that is gone.
    world.jobs["app.openscout.scout.computer"] = { loaded: true, pid: 999, state: "running" };

    const inventory = await inventoryOf(world);
    expect(inventory.verdict).toBe("stale-process");
    expect(codes(inventory)).toEqual(["computer.running-other-copy", "computer.stale-pid", "computer.superseded", "desk.running-other-copy"]);
    expect(inventory.facets.computer.run).toBe("running");
    const agent = inventory.facets.computer.processes.find((process) => process.pid === 300);
    expect(agent).toMatchObject({ role: "computer-agent", path: otherAgent, fromInstalledCopy: false });
    expect(inventory.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "restart-process", facet: "computer", pid: 300, path: otherAgent }),
      expect.objectContaining({ kind: "restart-process", facet: "desk", pid: 301 }),
    ]));
    expect(doctorHostCheck(inventory)).toMatchObject({ state: "impaired", next: "scout doctor --host" });
  });

  test("a helper running from a deleted copy is stale", async () => {
    const world = healthyWorld();
    world.jobs["app.openscout.scout.computer"] = { loaded: true, pid: 400, state: "running" };
    world.processes = [...required(world.processes, "world"), proc(400, `${AGENT_EXE} agent --launchd`)];
    world.paths[AGENT_EXE] = false;
    const inventory = await inventoryOf(world);
    expect(codes(inventory)).toEqual(["computer.running-deleted-copy"]);
  });

  test("retired Swift Scout.app, ScoutMenu.app and a dev.openscout launch agent are retired-present", async () => {
    const menuApp = "/Applications/ScoutMenu.app";
    const retiredPlist = `${HOME}/Library/LaunchAgents/dev.openscout.broker.plist`;
    const world: World = {
      paths: { [APP]: true, [menuApp]: true, [retiredPlist]: true },
      bundles: {
        [APP]: bundle("app.openscout.scout", "0.6.0", "600", "Scout"),
        [menuApp]: bundle("app.openscout.scout.menu", "0.6.0", "600", "ScoutMenu"),
      },
      definitions: { [retiredPlist]: { label: "dev.openscout.broker", programArguments: ["/usr/local/bin/broker"], environment: {} } },
      jobs: { "dev.openscout.broker": { loaded: true, pid: null, state: "waiting" } },
      launchAgents: ["dev.openscout.broker.plist", "com.example.other.plist"],
      processes: [
        proc(500, `${APP}/Contents/MacOS/Scout`),
        proc(501, `${APP}/Contents/Library/LoginItems/ScoutMenu.app/Contents/MacOS/ScoutMenu`),
      ],
      health: health({ reachable: false, ok: null, version: null, nodeId: null, services: {}, error: "ECONNREFUSED" }),
    };
    const inventory = await inventoryOf(world);
    expect(inventory.verdict).toBe("retired-present");
    // The retired Swift app at Scout.app is not Scout Desktop.
    expect(inventory.facets.desktop).toMatchObject({ install: "missing", run: "stopped", processes: [] });
    expect(inventory.facets.desk.install).toBe("missing");
    expect(inventory.facets.computer.install).toBe("missing");
    const retired = inventory.facets.retired;
    expect(retired).toMatchObject({ install: "installed", run: "running", verdict: "retired-present" });
    expect(retired.bundles.map((entry) => entry.kind).sort()).toEqual(["retired-menu", "retired-swift-app"]);
    expect(codes(inventory)).toEqual([
      "retired.bundle-present", "retired.bundle-present", "retired.launch-agent-loaded",
      "retired.process-running", "retired.process-running",
    ]);
    expect(inventory.actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "remove-bundle", target: APP }),
      expect.objectContaining({ kind: "remove-bundle", target: menuApp }),
      expect.objectContaining({ kind: "unload-launch-agent", label: "dev.openscout.broker" }),
      expect.objectContaining({ kind: "quit-process", pid: 501 }),
    ]));
    expect(doctorHostCheck(inventory).state).toBe("impaired");
  });

  test("Scout.app and Scout Desktop.app both installed stay visible as drift", async () => {
    const world = healthyWorld();
    world.paths[LEGACY] = true;
    world.bundles[LEGACY] = bundle("app.openscout.desktop", "0.9.0", "7000", "Scout");
    const inventory = await inventoryOf(world);
    const { desktop } = inventory.facets;
    expect(desktop.bundles.map((entry) => [entry.path, entry.canonical, entry.legacyFilename])).toEqual([
      [APP, true, false],
      [LEGACY, false, true],
    ]);
    expect(desktop.path).toBe(APP);
    expect(desktop.verdict).toBe("drift");
    expect(codes(inventory)).toEqual(["desktop.duplicate-bundle"]);
    expect(inventory.actions).toEqual([expect.objectContaining({ kind: "remove-bundle", target: LEGACY })]);
    // Drift is reported but does not impair doctor.
    expect(doctorHostCheck(inventory)).toMatchObject({ state: "working" });
    expect(doctorHostCheck(inventory).detail).toContain("drift");
  });

  test("a dev checkout runtime on a different version is healthy, not drift", async () => {
    const world = healthyWorld();
    const checkoutScoutd = "/Users/tester/src/scout/packages/scoutd-darwin-arm64/bin/scoutd";
    world.paths[checkoutScoutd] = true;
    world.paths["/Users/tester/src/scout/.git"] = true;
    world.definitions[RUNTIME_PLIST] = { label: "app.openscout", programArguments: [checkoutScoutd, "supervise"], environment: {} };
    world.processes = required(world.processes, "world").map((record) => (record.pid === 100 ? proc(100, `${checkoutScoutd} supervise`) : record));
    world.health = health({ version: "0.11.0-dev.3", mode: "dev" });
    const inventory = await inventoryOf(world);
    expect(inventory.facets.runtime).toMatchObject({ source: "checkout", version: "0.11.0-dev.3", verdict: "ok" });
    expect(inventory.facets.runtime.details).toMatchObject({ versionMatchesCli: false });
    expect(inventory.verdict).toBe("ok");
  });

  test("a service definition naming another support directory is drift", async () => {
    const world = healthyWorld();
    world.definitions[RUNTIME_PLIST] = {
      label: "app.openscout", programArguments: [SCOUTD, "supervise"],
      environment: { OPENSCOUT_SUPPORT_DIRECTORY: `${HOME}/Library/Application Support/OpenScout` },
    };
    const inventory = await inventoryOf(world);
    expect(codes(inventory)).toEqual(["runtime.support-directory-drift"]);
    expect(inventory.facets.runtime.verdict).toBe("drift");
    expect(inventory.facets.runtime.findings[0].actions).toEqual([
      expect.objectContaining({ kind: "rewrite-service-definition", path: RUNTIME_PLIST, label: "app.openscout" }),
    ]);
  });

  test("broker down and process table unreadable: a partial inventory, never a throw", async () => {
    const world = healthyWorld();
    world.health = "throw";
    world.processes = null;
    world.jobs["app.openscout"] = { loaded: true, pid: null, state: "not running" };
    const inventory = await inventoryOf(world);
    expect(inventory.facets.runtime).toMatchObject({ install: "installed", run: "stopped", verdict: "attention" });
    expect(inventory.facets.runtime.details).toMatchObject({ reachable: false, healthError: "connect ECONNREFUSED" });
    expect(codes(inventory)).toEqual(["runtime.unreachable"]);
    // Disk state is still read; process state is unknown, not "stopped".
    expect(inventory.facets.desktop).toMatchObject({ install: "installed", run: "unknown" });
    expect(inventory.facets.desk.run).toBe("unknown");
    expect(inventory.facets.pairing.run).toBe("unknown");
    expect(inventory.complete).toBe(false);
    expect(inventory.unknown).toEqual(expect.arrayContaining(["desktop", "desk", "pairing", "web"]));
  });

  test("probes that throw outright still yield an inventory", async () => {
    const base = deps(healthyWorld());
    const inventory = await inspectHostInventory({
      ...base,
      processes: () => { throw new Error("ps failed"); },
      readBundle: () => { throw new Error("plutil failed"); },
      ledger: async () => { throw new Error("EACCES"); },
      cli: () => { throw new Error("no package root"); },
    });
    expect(inventory.schema).toBe(HOST_INVENTORY_SCHEMA);
    expect(inventory.facets.desktop.install).toBe("unknown");
    expect(inventory.facets.cli.install).toBe("unknown");
    expect(inventory.ledger.readable).toBe(false);
    expect(inventory.complete).toBe(false);
    expect(doctorHostCheck(inventory).state).toBe("inconclusive");
  });

  test("an unreadable install path is unknown, never missing", async () => {
    const world = healthyWorld();
    world.paths[APP] = null;
    const inventory = await inventoryOf(world);
    expect(inventory.facets.desktop.install).toBe("unknown");
    expect(inventory.facets.desk.install).toBe("unknown");
    expect(inventory.unknown).toContain("desktop");
  });

  test("a Linux package shim resolves to its owner even when health reports dev mode", async () => {
    const unit = `${HOME}/.config/systemd/user/openscout.service`;
    const shim = `${HOME}/.bun/bin/openscout-runtime`;
    const inputs = deps({ platform: "linux", paths: { [unit]: true, [shim]: true }, bundles: {}, jobs: {}, processes: [],
      definitions: { [unit]: parseSystemdUnit(`[Service]\nExecStart=${shim} broker\n`, HOME) }, health: health({ mode: "dev" }) });
    inputs.realPath = () => `${HOME}/.bun/install/global/node_modules/@openscout/scout/bin/openscout-runtime.mjs`;
    expect((await inspectHostInventory(inputs)).facets.runtime.source).toBe("bun");
    inputs.realPath = () => "/work/scout/bin/openscout-runtime.mjs";
    expect((await inspectHostInventory(inputs)).facets.runtime.source).toBe("checkout");
  });

  test("Linux or headless: app bundles and launchd are not applicable", async () => {
    const unit = `${HOME}/.config/systemd/user/openscout.service`;
    const world: World = {
      platform: "linux",
      paths: { [unit]: true, "/usr/bin/scoutd": true },
      bundles: {},
      definitions: { [unit]: parseSystemdUnit(`[Service]\nExecStart=/usr/bin/scoutd supervise\nEnvironment="OPENSCOUT_SUPPORT_DIRECTORY=${SUPPORT}"\n`, HOME) },
      jobs: {},
      processes: [proc(10, "scout-web")],
      health: health({ services: {} }),
    };
    const inventory = await inventoryOf(world);
    for (const id of ["desktop", "desk", "computer", "retired"] as const) {
      expect(inventory.facets[id]).toMatchObject({ install: "not-applicable", run: "not-applicable", verdict: "ok" });
    }
    expect(inventory.facets.runtime).toMatchObject({ install: "installed", run: "running", path: unit });
    expect(inventory.facets.runtime.service).toMatchObject({ supportDirectory: SUPPORT, loaded: null });
    expect(inventory.facets.web).toMatchObject({ run: "running", details: { observedBy: "process-table" } });
    expect(inventory.verdict).toBe("ok");
    expect(inventory.complete).toBe(true);
  });

  test("a healthy Linux unit rendered with %h and quoted arguments reports no missing program", async () => {
    const unit = `${HOME}/.config/systemd/user/openscout.service`;
    const scoutd = `${HOME}/.bun/install/global/node_modules/@openscout/scout/bin/scoutd`;
    const world: World = {
      platform: "linux",
      paths: { [unit]: true, [scoutd]: true },
      bundles: {},
      definitions: {
        [unit]: parseSystemdUnit(`[Service]\nEnvironment="OPENSCOUT_SUPPORT_DIRECTORY=%h/.openscout/state"\nExecStart="%h/.bun/install/global/node_modules/@openscout/scout/bin/scoutd" supervise\n`, HOME),
      },
      jobs: {},
      processes: [proc(10, "scout-web")],
      health: health({ services: {} }),
    };
    const inventory = await inventoryOf(world);
    expect(codes(inventory)).toEqual([]);
    expect(inventory.facets.runtime.service).toMatchObject({ programArguments: [scoutd, "supervise"], supportDirectory: SUPPORT });
    expect(inventory.verdict).toBe("ok");
    expect(doctorHostCheck(inventory).state).toBe("working");
  });

  test("an unreadable service definition is unknown, never installed with no program", async () => {
    const world = healthyWorld();
    world.definitions[RUNTIME_PLIST] = null;
    world.definitions[COMPUTER_PLIST] = null;
    world.health = health({ reachable: false, ok: null, version: null, mode: null, services: {}, error: "down" });
    const inventory = await inventoryOf(world);
    expect(inventory.facets.runtime).toMatchObject({ install: "unknown", run: "unknown", service: null });
    expect(inventory.facets.computer.run).toBe("unknown");
    expect(inventory.complete).toBe(false);
    expect(inventory.unknown).toEqual(expect.arrayContaining(["runtime", "computer"]));
    expect(doctorHostCheck(inventory).state).toBe("inconclusive");
  });

  test("a failed launchd probe leaves run state unknown, not stopped", async () => {
    const world = healthyWorld();
    world.jobs["app.openscout"] = null;
    world.jobs["app.openscout.scout.computer"] = null;
    world.health = health({ reachable: false, ok: null, version: null, mode: null, services: {}, error: "down" });
    world.processes = required(world.processes, "world").filter((record) => record.pid !== 100);
    const inventory = await inventoryOf(world);
    expect(inventory.facets.runtime).toMatchObject({ install: "installed", run: "unknown" });
    expect(inventory.facets.computer).toMatchObject({ install: "installed", run: "unknown" });
    expect(inventory.complete).toBe(false);
    expect(doctorHostCheck(inventory).state).toBe("inconclusive");
  });

  test("an unreadable Scout Desktop bundle leaves Scout Computer unknown, never orphaned", async () => {
    const world = healthyWorld();
    world.bundles[APP] = null;
    const inventory = await inventoryOf(world);
    expect(inventory.facets.desktop.install).toBe("unknown");
    expect(inventory.facets.computer.install).toBe("unknown");
    expect(codes(inventory)).not.toContain("computer.plist-orphaned");
    expect(inventory.actions.some((action) => action.kind === "unload-launch-agent")).toBe(false);
    expect(inventory.complete).toBe(false);
    expect(doctorHostCheck(inventory).state).toBe("inconclusive");

    // Confirmed absent: orphaned.
    const absent = healthyWorld();
    absent.paths[APP] = false;
    expect(codes(await inventoryOf(absent))).toContain("computer.plist-orphaned");
  });

  test("ledger app and launch-agent rows attach to their parts; a missing target is missing", async () => {
    const world = healthyWorld();
    world.ledger = [
      {
        id: "install.app", kind: "app", owner: "openscout", name: "scout-desktop", title: "Scout Desktop", status: "active",
        targetPath: APP, bundleId: "app.openscout.desktop", source: "release", version: "0.10.1",
        installedAt: 10, updatedAt: 10, uninstall: { strategy: "manual", command: "scout uninstall" },
      },
      {
        id: "install.legacy", kind: "app", owner: "openscout", name: "scout-desktop", title: "Scout Desktop", status: "active",
        targetPath: LEGACY, bundleId: "app.openscout.desktop", source: "release", installedAt: 5, updatedAt: 5,
      },
      {
        id: "install.service", kind: "launch-agent", owner: "openscout", name: "runtime-service", title: "Runtime", status: "active",
        targetPath: RUNTIME_PLIST, launchdLabel: "app.openscout", source: "npm", installedAt: 11, updatedAt: 11,
      },
      { id: "install.skill", kind: "skill", owner: "openscout", name: "scout", title: "Scout skill", status: "active", installedAt: 1, updatedAt: 1 },
    ];
    const inventory = await inventoryOf(world);
    expect(inventory.ledger.rows.map((row) => [row.id, row.presence])).toEqual([
      ["install.app", "installed"],
      ["install.legacy", "missing"],
      ["install.service", "installed"],
      ["install.skill", "unknown"],
    ]);
    const { desktop, runtime } = inventory.facets;
    expect(desktop.ownership.map((row) => row.id)).toEqual(["install.app", "install.legacy"]);
    expect(desktop.source).toBe("release");
    expect(runtime.ownership.map((row) => row.id)).toEqual(["install.service"]);
    expect(codes(inventory)).toEqual(["desktop.ledger-target-missing"]);
    expect(inventory.actions).toEqual([expect.objectContaining({ kind: "forget-ledger-row", target: "install.legacy" })]);
  });
});

describe("host inventory helpers", () => {
  test("bundle executable paths are exact with spaces, and helpers are not the app", () => {
    expect(bundleExecutablePath(proc(1, "/Users/First Last/Scout.app/Contents/MacOS/Scout --flag"), "Scout"))
      .toBe("/Users/First Last/Scout.app/Contents/MacOS/Scout");
    expect(bundleExecutablePath(proc(1, "/A/Scout.app/Contents/Frameworks/Scout Helper.app/Contents/MacOS/Scout Helper --type=gpu"), "Scout"))
      .toBe("/A/Scout.app/Contents/Frameworks/Scout Helper.app/Contents/MacOS/Scout");
    expect(bundleExecutablePath(proc(1, "/A/Other.app/Contents/MacOS/Scoutish"), "Scout")).toBeNull();
  });

  test("launchctl print and systemd units are parsed", () => {
    expect(parseLaunchctlPrint("gui/501/x = {\n\tstate = running\n\tpid = 72969\n}")).toEqual({ loaded: true, pid: 72969, state: "running" });
    expect(parseLaunchctlPrint("gui/501/x = {\n\tstate = waiting\n}")).toEqual({ loaded: true, pid: null, state: "waiting" });
    expect(parseSystemdUnit("ExecStart=/usr/bin/scoutd supervise\nEnvironment=OPENSCOUT_STATE_DIR=/srv/scout A=b\n", HOME)).toEqual({
      label: null, programArguments: ["/usr/bin/scoutd", "supervise"], environment: { OPENSCOUT_STATE_DIR: "/srv/scout", A: "b" },
    });
  });

  test("systemd ExecStart: quoted arguments stay whole and %h resolves against home", () => {
    const unit = [
      "[Service]",
      'Environment="PATH=%h/.bun/bin:/usr/bin" "OPENSCOUT_SUPPORT_DIRECTORY=%h/Scout Data/state"',
      'ExecStart="%h/.bun/install/global/node_modules/@openscout/scout/bin/scoutd" supervise "--note=50%% \\"done\\"" $$HOME',
    ].join("\n");
    expect(parseSystemdUnit(unit, HOME)).toEqual({
      label: null,
      programArguments: [`${HOME}/.bun/install/global/node_modules/@openscout/scout/bin/scoutd`, "supervise", '--note=50% "done"', "$HOME"],
      environment: { PATH: `${HOME}/.bun/bin:/usr/bin`, OPENSCOUT_SUPPORT_DIRECTORY: `${HOME}/Scout Data/state` },
    });
    // A path with a space under home, quoted by the renderer.
    expect(required(parseSystemdUnit('ExecStart="%h/My Tools/scoutd" supervise', HOME), "parseSystemdUnit").programArguments)
      .toEqual([`${HOME}/My Tools/scoutd`, "supervise"]);
    // An executable prefix is not part of the path.
    expect(required(parseSystemdUnit("ExecStart=-/usr/bin/scoutd supervise", HOME), "parseSystemdUnit").programArguments[0]).toBe("/usr/bin/scoutd");
    // A specifier or variable only systemd can resolve, or an unbalanced quote: unreadable, not a program to look for.
    expect(parseSystemdUnit("ExecStart=%t/scoutd supervise", HOME)).toBeNull();
    expect(parseSystemdUnit("ExecStart=$SCOUTD supervise", HOME)).toBeNull();
    expect(parseSystemdUnit('ExecStart="/usr/bin/scoutd supervise', HOME)).toBeNull();
  });

  test("verdicts rank attention over stale processes over retired remnants over drift", () => {
    expect(worstHostVerdict([])).toBe("ok");
    expect(worstHostVerdict(["drift", "retired-present"])).toBe("retired-present");
    expect(worstHostVerdict(["retired-present", "stale-process", "drift"])).toBe("stale-process");
    expect(worstHostVerdict(["stale-process", "attention"])).toBe("attention");
  });

  test("v2 facets report mesh extension digest drift, conflicting legacy identity, and deterministic nextAction", async () => {
    const testDeps = deps(healthyWorld());
    testDeps.hostManifest = () => ({
      schema: "scout.host.manifest/v1",
      cliVersion: "0.10.1",
      commit: "abcdef123456",
      coreToolCatalogDigest: "1122334455667788",
      bundledExtensions: {
        mesh: { version: "0.10.1", treeDigest: "expected-digest-0001", relativePath: "dist/extensions/mesh" },
      },
      source: "dist",
    });
    testDeps.nodeIdentity = () => ({
      home: { directory: `${HOME}/.openscout/identity`, canonical: true, legacyDirectories: [] },
      path: `${HOME}/.openscout/identity/node-identity.json`,
      pendingAdoption: false,
      keyId: "key-1",
      fingerprint: "osc1:aaaa-bbbb",
      origin: null,
      conflictingLegacyFiles: [`${HOME}/Library/Application Support/OpenScout/node-identity.json`],
      duplicateLegacyFiles: [`${HOME}/.openscout/state/node-identity.json`],
    });
    testDeps.localAccount = () => ({
      schema: "scout.local.account/v1",
      updatedAt: "2026-12-16T00:00:00.000Z",
      login: "arach",
      plan: "Pro",
      checkedAt: "2026-12-16T00:00:00.000Z",
      accountKey: { present: true, where: "keychain", label: "Scout on arts-mini" },
      host: { enrolled: true, node: "arts-mini", relayUrl: "https://mcp.openscout.app", credentialId: "cred-1" },
      desktop: { connected: false, computerId: null, label: null },
    });
    testDeps.meshBridge = () => ({
      desired: { run: true, configPath: `${HOME}/.openscout/state/mcp-bridge.json`, configMtimeMs: 1, configDigest: "cfg" },
      extension: {
        state: "ready",
        key: "stale-digest-9999",
        digest: "stale-digest-9999",
        command: `${HOME}/.openscout/extensions/mesh/bin/scout-mesh`,
        extension: { name: "mesh", version: "0.3.9", command: `${HOME}/.openscout/extensions/mesh/bin/scout-mesh`, root: `${HOME}/.openscout/extensions/mesh` },
      },
      credentialCheck: { ok: true, detail: "Stored bridge config is valid." },
      overrideBin: null,
    });
    testDeps.sharedMcp = () => ({
      optIn: null,
      path: `${HOME}/.openscout/state/shared-mcp.json`,
    });

    const inventory = await inspectHostInventory(testDeps);
    expect(inventory.schema).toBe("scout.host.inventory/v2");
    expect(inventory.manifest.coreToolCatalogDigest).toBe("1122334455667788");
    expect(inventory.facets.account.summary).toContain("@arach");
    expect(inventory.facets.identity.findings.map((f) => f.code)).toEqual([
      "identity.legacy-conflict",
      "identity.legacy-copy",
    ]);
    expect(inventory.facets.identity.findings[0].message).toContain("Application Support");
    expect(inventory.facets.identity.findings[0].actions[0].kind).toBe("quarantine-identity-file");
    expect(inventory.facets.mesh.findings.map((f) => f.code)).toEqual(["extension.mesh.digest-drift"]);
    expect(inventory.facets.mesh.verdict).toBe("attention");
    expect(inventory.nextAction).not.toBeNull();
    expect(required(inventory.nextAction, "inventory").verdict).toBe("attention");
  });

  const WEB_CONFIG = `${SUPPORT}/legacy-app-services.json`;
  const BUNDLED_WEB = `${APP}/Contents/Resources/scout-web/scout-web-embed.mjs`;
  const CHECKOUT_WEB = "/work/scout-ui/packages/web/server/index.ts";

  async function webFacet(input: { definition?: string; config?: string | null; environment?: string }) {
    const world = healthyWorld();
    world.paths["/work/scout-ui/.git"] = true;
    if (input.definition !== undefined) required(world.definitions[RUNTIME_PLIST], "world").environment.OPENSCOUT_WEB_SERVER_ENTRY = input.definition;
    const inventory = await inspectHostInventory({
      ...deps(world),
      webEntryConfig: () => ({ path: WEB_CONFIG, entry: input.config ?? null, error: null }),
      webEntryEnvironment: () => input.environment,
    });
    return inventory.facets.web;
  }

  test("the web facet says where the web server entry comes from", async () => {
    expect(await webFacet({ config: BUNDLED_WEB })).toMatchObject({
      path: BUNDLED_WEB, owner: "bundled", verdict: "ok", details: { provenance: "bundled", entryKind: "bundled", configPath: WEB_CONFIG },
    });
    expect(await webFacet({ config: CHECKOUT_WEB })).toMatchObject({ source: "checkout", owner: "checkout", details: { provenance: "checkout" } });
    expect(await webFacet({ config: "/opt/web/server.mjs" })).toMatchObject({ owner: "independent", details: { provenance: "external" } });
    expect(await webFacet({ definition: CHECKOUT_WEB })).toMatchObject({
      path: CHECKOUT_WEB, verdict: "ok", details: { provenance: "override", entryKind: "checkout", environmentEntry: CHECKOUT_WEB },
    });
    // Without a service definition, the runtime's own environment decides.
    expect((await webFacet({ environment: CHECKOUT_WEB })).details).toMatchObject({ provenance: "override", entry: CHECKOUT_WEB });
    expect((await webFacet({})).details).toMatchObject({ provenance: null, entry: null });
  });

  test("the web facet reports the override the runtime itself holds only when the runtime is asked", async () => {
    // The definition was edited after the runtime started.
    expect((await webFacet({ definition: BUNDLED_WEB, environment: CHECKOUT_WEB })).details)
      .toMatchObject({ environmentEntry: BUNDLED_WEB, runtimeEnvironmentEntry: CHECKOUT_WEB });
    expect((await webFacet({ config: BUNDLED_WEB })).details).toMatchObject({ runtimeEnvironmentEntry: null });
    expect((await inventoryOf(healthyWorld())).facets.web.details).not.toHaveProperty("runtimeEnvironmentEntry");
  });

  test("the web entry is read from the support directory the service uses", async () => {
    const world = healthyWorld();
    required(world.definitions[RUNTIME_PLIST], "world").environment.OPENSCOUT_SUPPORT_DIRECTORY = "/elsewhere/state";
    const asked: Array<string | null> = [];
    const webEntryConfig = (directory: string | null) => { asked.push(directory); return { path: WEB_CONFIG, entry: null, error: null }; };
    await inspectHostInventory({ ...deps(world), webEntryConfig });
    world.paths[RUNTIME_PLIST] = false;
    await inspectHostInventory({ ...deps(world), webEntryConfig });
    expect(asked).toEqual(["/elsewhere/state", null]);
  });

  test("a service definition and app services file that name different web entries conflict", async () => {
    const conflict = await webFacet({ definition: CHECKOUT_WEB, config: BUNDLED_WEB });
    expect(conflict).toMatchObject({ path: CHECKOUT_WEB, verdict: "drift" });
    expect(conflict.findings).toEqual([expect.objectContaining({
      code: "web.provenance-conflict", verdict: "drift",
      actions: [expect.objectContaining({ kind: "review-config", path: RUNTIME_PLIST, label: "app.openscout", command: "scout server status" })],
    })]);
    for (const part of [CHECKOUT_WEB, BUNDLED_WEB, WEB_CONFIG, "scout server use bundled", "scout server use checkout"]) {
      expect(conflict.findings[0].message).toContain(part);
    }

    expect((await webFacet({ definition: BUNDLED_WEB, config: BUNDLED_WEB })).findings).toEqual([]);
    // Empty turns web off on purpose; it names no other entry.
    expect(await webFacet({ definition: "", config: BUNDLED_WEB })).toMatchObject({ path: null, findings: [], details: { provenance: "override", entry: null } });
  });

  test("Browser Companion reports the staged extension and its bridge, and is never a finding", async () => {
    const directory = `${HOME}/.openscout/browser-companion`;
    const inspect = async (browserCompanion: HostInventoryDeps["browserCompanion"]) =>
      inspectHostInventory({ ...deps(healthyWorld()), browserCompanion });
    const bridge = { running: true, connections: ["chrome-scout"], roles: ["scout" as const], unassigned: [] };
    const on = await inspect(async () => ({ directory, staged: true, version: "1.2.0", bridgeUrl: "http://127.0.0.1:4321", bridge }));
    expect(on.facets["browser-companion"]).toMatchObject({
      install: "installed", run: "running", version: "1.2.0", path: directory, details: { bridgeReachable: true, roles: ["scout"] },
    });
    const off = await inspect(async () => ({
      directory, staged: false, version: null, bridgeUrl: "http://127.0.0.1:4321",
      bridge: { running: false, connections: [], roles: [], unassigned: [] },
    }));
    expect(off.facets["browser-companion"]).toMatchObject({ install: "missing", run: "stopped", verdict: "ok", findings: [] });
    expect(off).toMatchObject({ verdict: "ok", complete: true });
    const failed = await inspect(async () => { throw new Error("probe failed"); });
    expect(failed.unknown).toEqual(["browser-companion"]);
  });

  test("leftover settings for the retired menu helper are drift, and nothing is started for them", async () => {
    const settings = `${SUPPORT}/settings.json`;
    const inspect = async (apps: { menuEnabled: boolean; scoutAppPath: string | null }, platform: NodeJS.Platform = "darwin") => {
      const world = healthyWorld();
      world.platform = platform;
      world.bundles["/work/dist/Scout.app"] = bundle("app.openscout.scout");
      return (await inspectHostInventory({ ...deps(world), legacyApps: () => ({ path: settings, ...apps }) })).facets.config.findings;
    };
    expect(await inspect({ menuEnabled: true, scoutAppPath: "/work/dist/Scout.app" })).toEqual([
      expect.objectContaining({ code: "config.retired-menu-setting", verdict: "drift",
        actions: [expect.objectContaining({ kind: "review-config", path: settings, command: "scout setup" })] }),
      expect.objectContaining({ code: "config.retired-app-path", verdict: "drift" }),
    ]);
    // Scout Desktop is not retired, and the setting never did anything off macOS.
    expect(await inspect({ menuEnabled: false, scoutAppPath: APP })).toEqual([]);
    expect(await inspect({ menuEnabled: true, scoutAppPath: null }, "linux")).toEqual([]);
  });

  test("config facet is not-applicable when probe is omitted and surfaces all 5 config issue codes when present", async () => {
    const withoutProbe = await inventoryOf(healthyWorld());
    expect(withoutProbe.facets.config.install).toBe("not-applicable");
    expect(withoutProbe.facets.config.verdict).toBe("ok");

    const withIssues = deps(healthyWorld());
    withIssues.layeredConfig = () => ({
      effective: { defaultHarness: "codex" },
      provenance: {
        defaultHarness: { value: "codex", layer: "project", file: "/repo/.openscout/settings.json" },
      },
      projectRoot: "/repo",
      files: {
        global: `${HOME}/.openscout/settings.json`,
        globalLegacy: null,
        project: "/repo/.openscout/settings.json",
        projectLocal: "/repo/.openscout/settings.local.json",
        trust: `${SUPPORT}/project-trust.json`,
      },
      issues: [
        {
          code: "config.invalid",
          severity: "error",
          layer: "global",
          file: `${HOME}/.openscout/settings.json`,
          message: "Malformed JSON in settings.json.",
        },
        {
          code: "config.project-disallowed-key",
          severity: "error",
          layer: "project",
          file: "/repo/.openscout/settings.json",
          key: "relayUrl",
          message: "Host-only setting relayUrl is not allowed in project config.",
        },
        {
          code: "config.untrusted-definition",
          severity: "warning",
          layer: "project",
          file: "/repo/.openscout/settings.json",
          key: "hooks",
          trusted: false,
          message: "Code-executing setting hooks stays inert until approved.",
        },
        {
          code: "config.secret-in-project",
          severity: "error",
          layer: "project-local",
          file: "/repo/.openscout/settings.local.json",
          key: "routing.token",
          message: "Dropped secret-looking value at routing.token.",
        },
        {
          code: "config.symlink-rejected",
          severity: "error",
          layer: "project",
          file: "/repo/.openscout/settings.json",
          message: "Refusing to read symlinked config file.",
        },
      ],
    });

    const inventory = await inspectHostInventory(withIssues);
    expect(inventory.facets.config.install).toBe("installed");
    expect(inventory.facets.config.verdict).toBe("attention");
    expect(inventory.facets.config.findings.map((finding) => finding.code)).toEqual([
      "config.invalid",
      "config.project-disallowed-key",
      "config.untrusted-definition",
      "config.secret-in-project",
      "config.symlink-rejected",
    ]);
    for (const finding of inventory.facets.config.findings) {
      expect(finding.actions[0]?.kind).toBe("review-config");
      expect(finding.actions[0]?.command).toContain("scout config show --effective");
    }
    expect(inventory.nextAction).toMatchObject({
      facet: "config",
      verdict: "attention",
      requiresOperator: true,
    });
  });
});
