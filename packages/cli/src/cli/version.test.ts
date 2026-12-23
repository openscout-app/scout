import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const tempRoots: string[] = [];
afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

import { resolveCliVersionInfo } from "./version.ts";
import { SCOUT_APP_VERSION } from "../lib/shared/product.ts";

const packageDir = resolve(import.meta.dir, "../..");
const launcherEntry = resolve(packageDir, "bin/scout.mjs");
const sourceEntry = resolve(packageDir, "src/main.ts");
const packageVersion = (JSON.parse(readFileSync(resolve(packageDir, "package.json"), "utf8")) as { version: string }).version;

async function runEntry(entry: string, args: string[], extraEnv: Record<string, string> = {}) {
  const child = Bun.spawn([process.execPath, entry, ...args], {
    cwd: packageDir,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0",
      ...extraEnv,
    },
  });
  const [stdout, stderr, status] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { status, stdout, stderr };
}

describe("scout version contract", () => {
  test("SCOUT_APP_VERSION matches package.json and ignores SCOUT_APP_VERSION env drift", () => {
    expect(SCOUT_APP_VERSION).toBe(packageVersion);
    const info = resolveCliVersionInfo();
    expect(info.ok).toBe(true);
    expect(info.schema).toBe("scout.version/v1");
    expect(info.version).toBe(packageVersion);
    expect(info.source).toBe("checkout");
    expect(info.commit).toMatch(/^[0-9a-f]{40}$/);
  });

  test("exposes built dist manifest provenance alongside checkout identity and flags stale dist", () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-version-build-"));
    tempRoots.push(dir);
    mkdirSync(join(dir, "src"), { recursive: true });
    mkdirSync(join(dir, "dist"), { recursive: true });
    mkdirSync(join(dir, ".git"), { recursive: true });
    writeFileSync(join(dir, "src/main.ts"), "// checkout marker\n", "utf8");
    writeFileSync(join(dir, ".git/HEAD"), "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n", "utf8");
    writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "0.11.0" }), "utf8");
    writeFileSync(join(dir, "dist/build-manifest.json"), JSON.stringify({
      version: "0.10.4",
      commit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      builtAt: "2026-04-01T00:00:00.000Z",
    }), "utf8");

    const staleInfo = resolveCliVersionInfo({ packageDirectory: dir, executable: "/tmp/scout" });
    expect(staleInfo).toMatchObject({
      ok: true,
      schema: "scout.version/v1",
      version: "0.11.0",
      commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      source: "checkout",
      build: {
        version: "0.10.4",
        commit: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        builtAt: "2026-04-01T00:00:00.000Z",
        stale: true,
      },
    });

    writeFileSync(join(dir, "dist/build-manifest.json"), JSON.stringify({
      version: "0.11.0",
      commit: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      builtAt: "2026-04-02T00:00:00.000Z",
    }), "utf8");
    const freshInfo = resolveCliVersionInfo({ packageDirectory: dir, executable: "/tmp/scout" });
    expect(freshInfo.build?.stale).toBe(false);
  });

  for (const [label, entry] of [["launcher", launcherEntry], ["source", sourceEntry]] as const) {
    test(`${label}: --version, -v, -V, and version return one bare semver line with no SCOUT_APP_VERSION drift`, async () => {
      for (const flag of ["--version", "-v", "-V", "version"]) {
        const result = await runEntry(entry, [flag], { SCOUT_APP_VERSION: "9.9.9" });
        expect(result.status, `${label} ${flag}: ${result.stderr}`).toBe(0);
        expect(result.stderr).toBe("");
        expect(result.stdout).toBe(`${packageVersion}\n`);
      }
    });

    test(`${label}: --json works with every version form and returns unified metadata`, async () => {
      for (const args of [
        ["version", "--json"],
        ["--version", "--json"],
        ["--json", "--version"],
        ["-v", "--json"],
        ["-V", "--json"],
      ]) {
        const result = await runEntry(entry, args, { SCOUT_APP_VERSION: "9.9.9" });
        expect(result.status, `${label} ${args.join(" ")}: ${result.stderr}`).toBe(0);
        expect(result.stderr).toBe("");
        const payload = JSON.parse(result.stdout) as Record<string, unknown>;
        expect(payload).toMatchObject({
          ok: true,
          schema: "scout.version/v1",
          version: packageVersion,
          source: "checkout",
        });
        expect(typeof payload.executable).toBe("string");
        expect(String(payload.executable).length).toBeGreaterThan(0);
        expect(payload.commit).toMatch(/^[0-9a-f]{40}$/);
      }
    });

    test(`${label}: rejects stray positional arguments on version`, async () => {
      for (const args of [["version", "extra"], ["--version", "extra"]]) {
        const result = await runEntry(entry, args);
        expect(result.status, `${label} ${args.join(" ")}`).toBe(1);
        expect(result.stdout).toBe("");
        expect(result.stderr).toContain("unexpected arguments for version: extra");
      }
    });

    test(`${label}: version --help prints usage and exits 0`, async () => {
      const result = await runEntry(entry, ["version", "--help"]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("Usage: scout version [--drift] [--json]");
    });

    test(`${label}: structured JSON help works for help version --json and version --help --json`, async () => {
      for (const args of [
        ["help", "version", "--json"],
        ["version", "--help", "--json"],
        ["--version", "--help", "--json"],
      ]) {
        const result = await runEntry(entry, args);
        expect(result.status, `${label} ${args.join(" ")}: ${result.stderr}`).toBe(0);
        expect(result.stderr).toBe("");
        const payload = JSON.parse(result.stdout) as Record<string, unknown>;
        expect(payload).toMatchObject({
          schemaVersion: 1,
          name: "version",
          provider: "builtin",
        });
      }
    });
  }
});

describe("scout desktop and scout app alias", () => {
  test("scout desktop and scout app route cleanly without stderr noise", async () => {
    const desktopHelp = await runEntry(sourceEntry, ["desktop", "--help"]);
    expect(desktopHelp.status, desktopHelp.stderr).toBe(0);
    expect(desktopHelp.stdout).toContain("scout desktop — open, install, update, and run the Scout desktop app");
    expect(desktopHelp.stderr).toBe("");

    // `scout app update --help` shows the desktop install help
    const appNoInstall = await runEntry(sourceEntry, ["app", "update", "--help"]);
    expect(appNoInstall.status, appNoInstall.stderr).toBe(0);
    expect(appNoInstall.stdout).toContain("scout desktop install — install or update the signed Scout desktop apps");

    const dir = mkdtempSync(join(tmpdir(), "scout-desktop-alias-"));
    tempRoots.push(dir);
    const preload = join(dir, "preload.ts");
    const appModule = resolve(import.meta.dir, "./commands/app.ts");
    const brokerUpdateModule = resolve(import.meta.dir, "./broker-update.ts");
    writeFileSync(preload, `
      import { mock } from "bun:test";
      mock.module(${JSON.stringify(brokerUpdateModule)}, () => ({
        brokerUpdateDebugEnabled: () => false,
        ensureBrokerUptodate: async () => {},
      }));
      mock.module(${JSON.stringify(appModule)}, () => ({
        runAppCommand: async (context, args) => {
          context.output.writeValue({ ok: true, handler: "desktop", args }, () => "desktop ok");
        },
      }));
    `);

    const runWithPreload = async (args: string[]) => {
      const child = Bun.spawn([process.execPath, "--preload", preload, sourceEntry, ...args], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0", HOME: dir },
      });
      const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { status, stdout, stderr };
    };

    const viaBareApp = await runWithPreload(["app", "--json"]);
    expect(viaBareApp.status, viaBareApp.stderr).toBe(0);
    expect(viaBareApp.stderr).toBe("");
    expect(JSON.parse(viaBareApp.stdout)).toEqual({ ok: true, handler: "desktop", args: [] });

    const viaApp = await runWithPreload(["app", "status", "--json"]);
    expect(viaApp.status, viaApp.stderr).toBe(0);
    expect(viaApp.stderr).toBe("");
    expect(JSON.parse(viaApp.stdout)).toEqual({ ok: true, handler: "desktop", args: ["status"] });

    const viaDesktop = await runWithPreload(["desktop", "status", "--json"]);
    expect(viaDesktop.status, viaDesktop.stderr).toBe(0);
    expect(viaDesktop.stderr).toBe("");
    expect(JSON.parse(viaDesktop.stdout)).toEqual({ ok: true, handler: "desktop", args: ["status"] });
  });
});
