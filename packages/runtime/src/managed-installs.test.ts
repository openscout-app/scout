import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  managedAppInstall,
  managedInstallPresence,
  managedInstallSourceForPath,
  managedLaunchAgentInstall,
  parseManagedInstallsFile,
  readManagedInstallsAt,
  recordManagedInstall,
  upsertManagedInstall,
} from "./managed-installs.js";

let root: string;
let ledgerPath: string;
const previousSupport = process.env.OPENSCOUT_SUPPORT_DIRECTORY;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "scout-managed-installs-"));
  process.env.OPENSCOUT_SUPPORT_DIRECTORY = join(root, "support");
  ledgerPath = join(root, "support", "managed-installs.json");
});

afterEach(() => {
  if (previousSupport === undefined) delete process.env.OPENSCOUT_SUPPORT_DIRECTORY;
  else process.env.OPENSCOUT_SUPPORT_DIRECTORY = previousSupport;
  rmSync(root, { recursive: true, force: true });
});

describe("managed-installs app and launch-agent rows", () => {
  test("round-trip with provenance and report a missing target as missing, never installed", async () => {
    const appPath = join(root, "Applications", "Scout.app");
    const plistPath = join(root, "LaunchAgents", "app.openscout.plist");
    mkdirSync(appPath, { recursive: true });

    const app = await upsertManagedInstall(managedAppInstall({
      name: "scout-desktop", title: "Scout Desktop", path: appPath,
      bundleId: "app.openscout.desktop", source: "release", version: "0.10.1",
    }), 1_000, ledgerPath);
    const agent = await upsertManagedInstall(managedLaunchAgentInstall({
      name: "runtime-service", title: "Runtime service app.openscout", label: "app.openscout",
      path: plistPath, source: "checkout",
    }), 2_000, ledgerPath);

    const rows = await readManagedInstallsAt(ledgerPath);
    expect(rows).not.toBeNull();
    const byKind = Object.fromEntries(rows!.map((row) => [row.kind, row]));
    expect(byKind.app).toMatchObject({
      id: app.id, kind: "app", owner: "openscout", targetPath: appPath, bundleId: "app.openscout.desktop",
      source: "release", version: "0.10.1", installedAt: 1_000, uninstall: { strategy: "manual" },
    });
    expect(byKind["launch-agent"]).toMatchObject({
      id: agent.id, kind: "launch-agent", targetPath: plistPath, launchdLabel: "app.openscout", source: "checkout", installedAt: 2_000,
    });

    // Presence is probed, not trusted: the plist was never written.
    const exists = (path: string) => path === appPath;
    expect(managedInstallPresence(byKind.app!, exists)).toBe("installed");
    expect(managedInstallPresence(byKind["launch-agent"]!, exists)).toBe("missing");
    expect(managedInstallPresence(byKind.app!, () => null)).toBe("unknown");
    expect(managedInstallPresence({ targetPath: undefined }, exists)).toBe("unknown");

    // Re-recording the same part keeps its first install time.
    const again = await upsertManagedInstall(managedAppInstall({
      name: "scout-desktop", title: "Scout Desktop", path: appPath,
      bundleId: "app.openscout.desktop", source: "release", version: "0.10.2",
    }), 3_000, ledgerPath);
    expect(again.id).toBe(app.id);
    expect(again.installedAt).toBe(1_000);
    expect(again.version).toBe("0.10.2");
    expect((await readManagedInstallsAt(ledgerPath))!.filter((row) => row.kind === "app")).toHaveLength(1);
  });

  test("older ledgers keep reading, and unknown kinds survive", async () => {
    mkdirSync(join(root, "support"), { recursive: true });
    const legacy = {
      version: 1,
      updatedAt: 5,
      installs: [
        { id: "install.a", kind: "skill", owner: "openscout", name: "scout", title: "Scout skill", status: "active", installedAt: 1, updatedAt: 1 },
        { id: "install.b", kind: "future-kind", owner: "openscout", name: "x", title: "X", status: "active", installedAt: 1, updatedAt: 1 },
        { kind: "skill" },
        null,
      ],
    };
    writeFileSync(ledgerPath, JSON.stringify(legacy));
    const rows = await readManagedInstallsAt(ledgerPath);
    expect(rows!.map((row) => row.id)).toEqual(["install.a", "install.b"]);
    expect(parseManagedInstallsFile(legacy).installs).toHaveLength(2);

    await upsertManagedInstall(managedAppInstall({
      name: "scout-desktop", title: "Scout Desktop", path: "/Applications/Scout.app", bundleId: "app.openscout.desktop", source: "release",
    }), 9, ledgerPath);
    const written = JSON.parse(readFileSync(ledgerPath, "utf8"));
    expect(written.version).toBe(1);
    expect(written.installs.map((row: { id: string }) => row.id)).toEqual(expect.arrayContaining(["install.a", "install.b"]));
  });

  test("a missing ledger is empty, an unreadable one is unknown", async () => {
    expect(await readManagedInstallsAt(join(root, "nope.json"))).toEqual([]);
    mkdirSync(join(root, "support"), { recursive: true });
    writeFileSync(ledgerPath, "{ not json");
    expect(await readManagedInstallsAt(ledgerPath)).toBeNull();
  });

  test("recording never throws into the install that called it", async () => {
    // A ledger path under a regular file cannot be created.
    const blocker = join(root, "file");
    writeFileSync(blocker, "");
    const row = await recordManagedInstall(managedLaunchAgentInstall({
      name: "runtime-service", title: "Runtime", label: "app.openscout", path: "/tmp/x.plist", source: "npm",
    }), 1, join(blocker, "ledger.json"));
    expect(row).toBeNull();
  });

  test("recording skips the write when the existing ledger cannot be read or parsed, and creates one only when absent", async () => {
    const row = () => managedAppInstall({
      name: "scout-desktop", title: "Scout Desktop", path: "/Applications/Scout Desktop.app",
      bundleId: "app.openscout.desktop", source: "release",
    });
    mkdirSync(join(root, "support"), { recursive: true });
    for (const text of ["{ not json", "[]", "\"text\"", "{\"version\":1}"]) {
      writeFileSync(ledgerPath, text);
      expect(await recordManagedInstall(row(), 1, ledgerPath)).toBeNull();
      expect(readFileSync(ledgerPath, "utf8")).toBe(text);
    }
    // Unreadable: a directory where the ledger should be.
    const unreadable = join(root, "support", "dir-ledger.json");
    mkdirSync(unreadable);
    expect(await recordManagedInstall(row(), 1, unreadable)).toBeNull();

    // A ledger with rows keeps them when a new row is recorded.
    const prior = { version: 1, updatedAt: 1, installs: [{ id: "skill-x", kind: "skill", owner: "openscout", name: "x", title: "X", status: "active" }] };
    writeFileSync(ledgerPath, JSON.stringify(prior));
    expect(await recordManagedInstall(row(), 2, ledgerPath)).not.toBeNull();
    expect((await readManagedInstallsAt(ledgerPath))!.map((entry) => entry.kind).sort()).toEqual(["app", "skill"]);

    // Absent: created.
    const fresh = join(root, "support", "fresh.json");
    expect(await recordManagedInstall(row(), 3, fresh)).not.toBeNull();
    expect((await readManagedInstallsAt(fresh))!.map((entry) => entry.kind)).toEqual(["app"]);
  });

  test("source is read from the install path", () => {
    expect(managedInstallSourceForPath("/Users/a/.bun/install/global/node_modules/@openscout/scout/bin/scout.mjs")).toBe("bun");
    expect(managedInstallSourceForPath("/usr/local/lib/node_modules/@openscout/scout/bin/scout.mjs")).toBe("npm");
    expect(managedInstallSourceForPath("/opt/homebrew/Cellar/scout/1.0/bin/scout")).toBe("brew");
    expect(managedInstallSourceForPath("/src/scout/packages/runtime", () => true)).toBe("checkout");
    expect(managedInstallSourceForPath("/opt/scout/bin/scout")).toBe("local");
    expect(managedInstallSourceForPath(null)).toBeNull();
  });
});
