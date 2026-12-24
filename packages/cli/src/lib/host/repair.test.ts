import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { readManagedInstallsAt, managedAppInstall, upsertManagedInstall } from "@openscout/runtime/managed-installs";
import { createHostInventoryDeps, inspectHostInventory, type HostInventoryDeps } from "./inventory.ts";
import { SCOUT_COMPUTER_LAUNCHD_LABEL, scoutDesktopHelperPaths } from "./app-identity.ts";
import { executeHostRepair, planHostRepair, type RepairActions } from "./repair.ts";

let home: string;
const support = process.env.OPENSCOUT_SUPPORT_DIRECTORY;
afterEach(() => {
  if (support === undefined) delete process.env.OPENSCOUT_SUPPORT_DIRECTORY;
  else process.env.OPENSCOUT_SUPPORT_DIRECTORY = support;
  rmSync(home, { recursive: true, force: true });
});

function fixture() {
  home = mkdtempSync(join(tmpdir(), "host-repair-"));
  process.env.OPENSCOUT_SUPPORT_DIRECTORY = home;
  const ledgerPath = join(home, "managed-installs.json");
  const ids = new Map<string, string>();
  const definitions = new Map<string, string>();
  const agents = join(home, "Library/LaunchAgents");
  const running = new Map<number, string>();
  const calls: string[] = [];
  function bundle(name: string, id: string) {
    const path = join(home, "Applications", name);
    mkdirSync(path, { recursive: true });
    ids.set(path, id);
    return path;
  }
  function plist(label: string, program: string) {
    const path = join(agents, label + ".plist");
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, label);
    definitions.set(path, program);
    return path;
  }
  const deps: HostInventoryDeps = {
    ...createHostInventoryDeps({ home }), platform: "darwin",
    exists: (path) => path.startsWith(home + "/") && existsSync(path),
    readBundle: (path) => ({ bundleId: ids.get(path) ?? null, version: "1", build: null, executable: null }),
    processes: () => [...running].map(([pid, args]) => ({ pid, args, ppid: 1, command: args, executable: args, elapsedSeconds: 5 })),
    readServiceDefinition: (path) => ({ label: readFileSync(path, "utf8"), programArguments: [definitions.get(path)!],
      environment: { OPENSCOUT_SUPPORT_DIRECTORY: "/old" } }),
    serviceLabel: "app.openscout", serviceDefinitionPath: join(agents, "app.openscout.plist"),
    launchdJob: () => ({ loaded: true, pid: 72, state: "running" }),
    ledger: () => readManagedInstallsAt(ledgerPath, true), ledgerPath,
    runtimeHealth: async () => { throw new Error("offline"); },
    // Without this the fixture reads the extension installed on the real host.
    meshBridge: undefined,
    cli: () => ({ version: "1", checkout: true, executable: "/bin/scout", realPath: null, commit: null }),
  };
  const run: RepairActions = {
    replaceSupport: async () => { throw new Error("unexpected service edit"); },
    quit: (pid) => { calls.push("quit " + pid); running.delete(pid); },
    bootout: (label) => { calls.push("bootout " + label); return { ok: true, detail: "" }; },
    kickstart: (label, _uid, options) => { calls.push(`kickstart ${options?.restart ? "-k " : ""}${label}`); return { ok: true, detail: "" }; },
  };
  const plan = async () => planHostRepair(await inspectHostInventory(deps));
  return { deps, bundle, plist, running, calls, run, plan, ids };
}

test("preview does not mutate; quit only identified processes and Trash only retired bundles", async () => {
  const { deps, bundle, running, calls, run, plan, ids } = fixture();
  const menu = bundle("ScoutMenu.app", "app.openscout.scout.menu");
  const swift = bundle("Scout.app", "app.openscout.scout");
  const swapped = bundle("OpenScout.app", "app.openscout.scout");
  running.set(11, menu + "/Contents/MacOS/ScoutMenu");
  running.set(12, swift + "/Contents/MacOS/Scout");
  running.set(13, home + "/dist/ScoutMenu.app/Contents/MacOS/ScoutMenu");
  const preview = await plan();
  expect(preview.holds.some((s) => s.pid === 13)).toBe(true);
  expect(calls).toEqual([]);
  expect(existsSync(menu)).toBe(true);
  ids.set(swapped, "foreign");
  const results = await executeHostRepair(preview, deps, run);
  expect(results.find((r) => r.path === swapped)?.status).toBe("failed");
  expect(calls).toEqual(["quit 11", "quit 12"]);
  expect(existsSync(swapped)).toBe(true);
  expect(existsSync(menu) || existsSync(swift)).toBe(false);
  expect(readdirSync(join(home, ".Trash"))).toHaveLength(2);
});

test("kickstart only the stale job, verify retired Labels again and hold runtime drift", async () => {
  const { deps, bundle, plist, calls, run, plan } = fixture();
  const app = bundle("Scout.app", "app.openscout.desktop");
  const paths = scoutDesktopHelperPaths(app);
  bundle(paths.computer.slice(dirname(app).length + 1), SCOUT_COMPUTER_LAUNCHD_LABEL);
  plist(SCOUT_COMPUTER_LAUNCHD_LABEL, paths.computerAgentExecutable);
  const runtime = plist("app.openscout", "/bin/scoutd");
  const old = plist("dev.openscout", "/old");
  const changed = plist("dev.openscout.other", "/old");
  const preview = await plan();
  expect(preview.proposals[0]?.reason).toContain("OPENSCOUT_SUPPORT_DIRECTORY");
  writeFileSync(changed, "foreign");
  await executeHostRepair(preview, deps, run);
  expect(calls).toEqual(["kickstart -k " + SCOUT_COMPUTER_LAUNCHD_LABEL, "bootout dev.openscout"]);
  expect(existsSync(old)).toBe(false);
  expect(existsSync(runtime) && existsSync(changed)).toBe(true);
});

test("strict removal refuses a malformed ledger even after preview", async () => {
  const { deps, plan, run } = fixture();
  const row = managedAppInstall({ name: "desktop", title: "Desktop", path: join(home, "gone.app"), bundleId: "app.openscout.desktop", source: "release" });
  await upsertManagedInstall(row, 1, deps.ledgerPath);
  const preview = await plan();
  const good = readFileSync(deps.ledgerPath, "utf8");
  for (const bad of ["{", JSON.stringify({ ...JSON.parse(good), installs: [...JSON.parse(good).installs, null] })]) {
    writeFileSync(deps.ledgerPath, bad);
    expect((await executeHostRepair(preview, deps, run))[0]?.status).toBe("failed");
    expect(readFileSync(deps.ledgerPath, "utf8")).toBe(bad);
  }
  writeFileSync(deps.ledgerPath, good);
  expect((await executeHostRepair(preview, deps, run))[0]?.status).toBe("applied");
  expect(await deps.ledger()).toEqual([]);
});

test("checkout support drift requires both confirmation and force, and changes only the support key", async () => {
  const { deps, plist, run } = fixture();
  plist("app.openscout", join(home, "packages/runtime/scoutd"));
  mkdirSync(join(home, ".git"));
  let supportDirectory = "/old";
  const read = deps.readServiceDefinition;
  deps.readServiceDefinition = (path) => ({ ...read(path)!, environment: { OPENSCOUT_SUPPORT_DIRECTORY: supportDirectory } });
  run.replaceSupport = async (_path, value) => { supportDirectory = value; };
  const host = await inspectHostInventory(deps);
  expect(host.facets.runtime.source).toBe("checkout");
  expect(planHostRepair(host, { yes: true }).steps).toEqual([]);
  const confirmed = planHostRepair(host, { yes: true, force: true });
  expect((await executeHostRepair(confirmed, deps, run))[0]?.status).toBe("applied");
  expect(supportDirectory).toBe(deps.expectedSupportDirectory);
});

test("only a confirmed orphan is unloaded and unknown launchd jobs are held", async () => {
  const { deps, plist, run, plan, calls } = fixture();
  const orphan = plist(SCOUT_COMPUTER_LAUNCHD_LABEL, "/missing/ScoutComputerAgent");
  const unknown = plist("dev.openscout.unknown", "/old");
  const job = deps.launchdJob;
  deps.launchdJob = (label) => label.endsWith(".unknown") ? null : job(label);
  const preview = await plan();
  expect(preview.holds.some((s) => s.path === unknown)).toBe(true);
  await executeHostRepair(preview, deps, run);
  expect(calls).toEqual(["bootout " + SCOUT_COMPUTER_LAUNCHD_LABEL]);
  expect(existsSync(orphan)).toBe(false);
  expect(existsSync(unknown)).toBe(true);
});

test("quarantine-identity-file requires --yes --force and moves (never deletes) legacy identity into backup", async () => {
  const { deps, run } = fixture();
  const home = deps.home;
  const canonicalDir = join(home, ".openscout", "identity");
  const legacyDir = join(home, "Library", "Application Support", "OpenScout");
  mkdirSync(canonicalDir, { recursive: true });
  mkdirSync(legacyDir, { recursive: true });
  const canonicalPath = join(canonicalDir, "node-identity.json");
  const legacyPath = join(legacyDir, "node-identity.json");
  writeFileSync(canonicalPath, '{"version":1,"publicKey":"canonical"}\n');
  writeFileSync(legacyPath, '{"version":1,"publicKey":"legacy"}\n');

  deps.nodeIdentity = () => ({
    home: { directory: canonicalDir, canonical: true, legacyDirectories: [legacyDir] },
    path: canonicalPath,
    pendingAdoption: false,
    keyId: "key-1",
    fingerprint: "osc1:aaaa-bbbb",
    origin: null,
    conflictingLegacyFiles: [legacyPath],
    duplicateLegacyFiles: [],
  });

  const host = await inspectHostInventory(deps);
  const preview = planHostRepair(host, { yes: true });
  expect(preview.proposals.some((p) => p.kind === "quarantine-identity-file")).toBe(true);
  expect(preview.steps.some((s) => s.kind === "quarantine-identity-file")).toBe(false);

  const confirmed = planHostRepair(host, { yes: true, force: true });
  const outcomes = await executeHostRepair(confirmed, deps, run);
  expect(outcomes.find((o) => o.kind === "quarantine-identity-file")?.status).toBe("applied");
  expect(existsSync(legacyPath)).toBe(false);
  expect(existsSync(canonicalPath)).toBe(true);
  expect(existsSync(join(home, ".openscout", "backup", "identity-quarantine"))).toBe(true);
});
