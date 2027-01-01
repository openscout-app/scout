import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { findScoutCliPackage, loadScoutHostManifest } from "./host-manifest.js";
import type { HostInventory } from "./inventory.js";
import { readLegacyAppsSettings } from "./legacy-apps-settings.js";
import { readBrowserCompanion } from "./probes.js";
import { createHostInventoryReader } from "./reader.js";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function temporary(): string {
  const root = mkdtempSync(join(tmpdir(), "host-inventory-"));
  roots.push(root);
  return root;
}

function write(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
}

describe("Browser Companion probe", () => {
  const files = ["service-worker.js", "setup.html", "setup-page.js", "bridge.html", "bridge-page.js"];
  function stage(directory: string) {
    for (const file of files) write(join(directory, file), "x");
    write(join(directory, "manifest.json"), { version: "1.2.0" });
  }
  const answering = (async () => Response.json({ ok: true, browsers: ["chrome-scout"] })) as unknown as typeof fetch;
  const refused = (async () => { throw new Error("ECONNREFUSED"); }) as unknown as typeof fetch;

  test("reads the staged extension and the bridge", async () => {
    const home = temporary();
    const directory = join(home, ".openscout", "browser-companion");
    expect(await readBrowserCompanion({ env: {}, home, fetchImpl: refused })).toMatchObject({
      directory, staged: false, version: null, bridgeUrl: "http://127.0.0.1:4321", bridge: { running: false },
    });
    stage(directory);
    expect(await readBrowserCompanion({ env: {}, home, fetchImpl: answering })).toMatchObject({
      directory, staged: true, version: "1.2.0", bridge: { running: true, roles: ["scout"] },
    });
    // One missing file means Chrome cannot load it.
    rmSync(join(directory, "bridge-page.js"));
    expect((await readBrowserCompanion({ env: {}, home, fetchImpl: answering })).staged).toBe(false);
  });

  test("follows the same directory override as browser setup", async () => {
    const root = temporary();
    stage(join(root, "dist"));
    expect(await readBrowserCompanion({ env: { SCOUT_BROWSER_COMPANION_DIR: root }, home: "/none", fetchImpl: refused }))
      .toMatchObject({ directory: join(root, "dist"), staged: true });
  });
});

test("retired app settings are read as written, and anything unreadable is nothing to report", () => {
  const path = join(temporary(), "settings.json");
  expect(readLegacyAppsSettings(path)).toBeNull();
  for (const content of ["{", "null", "[]", { version: 1 }, { apps: null }]) {
    write(path, content);
    expect(readLegacyAppsSettings(path)).toBeNull();
  }
  write(path, { apps: { scoutAppPath: "/work/dist/Scout.app/", menu: { enabled: true } } });
  expect(readLegacyAppsSettings(path)).toEqual({ path, menuEnabled: true, scoutAppPath: "/work/dist/Scout.app" });
  write(path, { apps: { scoutAppPath: "dist/Scout.app", menu: { enabled: "yes" } } });
  expect(readLegacyAppsSettings(path)).toEqual({ path, menuEnabled: false, scoutAppPath: null });
});

describe("the CLI package a runtime ships with", () => {
  test("is the install around a bundled runtime, with its built manifest", () => {
    const root = join(temporary(), "node_modules", "@openscout", "scout");
    write(join(root, "package.json"), { name: "@openscout/scout", version: "1.4.0" });
    write(join(root, "dist", "build-manifest.json"), { commit: "abc123" });
    write(join(root, "dist", "host-manifest.json"), {
      schema: "scout.host.manifest/v1", cliVersion: "1.4.0", coreToolCatalogDigest: "d", bundledExtensions: {},
    });
    const cli = findScoutCliPackage(join(root, "dist", "runtime"));
    expect(cli).toEqual({ root, version: "1.4.0", builtCommit: "abc123", checkout: false });
    expect(loadScoutHostManifest(cli)).toMatchObject({ cliVersion: "1.4.0", source: "dist" });
  });

  test("is packages/cli beside a runtime in a checkout, and null when there is none", () => {
    const root = temporary();
    write(join(root, "packages", "cli", "package.json"), { name: "@openscout/scout", version: "1.5.0" });
    write(join(root, "packages", "cli", "src", "main.ts"), "");
    write(join(root, "packages", "runtime", "package.json"), { name: "@openscout/runtime", version: "9.9.9" });
    const cli = findScoutCliPackage(join(root, "packages", "runtime", "src", "host-inventory"));
    expect(cli).toMatchObject({ root: join(root, "packages", "cli"), version: "1.5.0", checkout: true });
    expect(loadScoutHostManifest(cli)).toMatchObject({ cliVersion: "1.5.0", source: "live" });
    expect(findScoutCliPackage(join(temporary(), "elsewhere"))).toBeNull();
  });
});

test("readers share cold and expired inspections, keeping the last observation during failure", async () => {
  let loads = 0, clock = 0;
  const second = Promise.withResolvers<HostInventory>();
  const read = createHostInventoryReader(async () => {
    loads += 1;
    if (loads === 2) return second.promise;
    return { observedAt: loads } as HostInventory;
  }, { ttlMs: 100, now: () => clock });
  expect(read.projection?.()).toEqual({ observedAt: null, stale: true, refreshing: true });
  expect((await Promise.all([read(), read(), read()])).map((entry) => entry.observedAt)).toEqual([1, 1, 1]);
  clock = 99;
  expect(await read()).toEqual({ observedAt: 1 });
  clock = 100;
  const expired = { observedAt: 1, stale: true, refreshing: true };
  expect(await Promise.all([read(), read()])).toEqual([expired, expired]);
  const waiting = read({ wait: true });
  await new Promise<void>((resolve) => setImmediate(resolve));
  expect(loads).toBe(2);
  second.reject(new Error("probe failed"));
  await expect(waiting).rejects.toThrow("probe failed");
  expect(await read()).toEqual({ ...expired, refreshing: false });
  expect(loads).toBe(2);
  clock += 100;
  expect(await read()).toEqual(expired);
  expect((await read({ wait: true })).observedAt).toBe(3);
  expect((await read({ refresh: true })).observedAt).toBe(4);
});
