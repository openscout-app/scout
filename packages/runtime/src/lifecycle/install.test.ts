import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "jsonc-parser";

import { LifecycleHooks } from "./install.js";

let home: string;
let hooks: LifecycleHooks;
let settingsPath: string;
let wrapperPath: string;

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "scout-lifecycle-"));
  settingsPath = join(home, ".claude", "settings.json");
  wrapperPath = join(home, "runtime", "hooks", "openscout-lifecycle.sh");
  await Bun.write(join(home, ".claude", ".keep"), "");
  hooks = new LifecycleHooks({ settingsPath, wrapperPath, socketPath: join(home, "broker.sock") });
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

const FIXTURES: Record<string, string> = {
  comments: '{\n  // the operator\'s note\n  "model": "opus",\n  /* block */ "hooks": {}\n}\n',
  "odd indentation": '{\n\t"env" :{ "A":"1" },\n      "permissions":   {"allow":[]}\n}',
  "other tools' hooks": '{"hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"guard.sh"}]}],"Stop":[{"hooks":[{"type":"command","command":"notify.sh"}]}]}}\n',
};

for (const [name, original] of Object.entries(FIXTURES)) {
  test(`apply then remove restores settings byte for byte: ${name}`, async () => {
    await writeFile(settingsPath, original);
    expect((await hooks.run("apply")).length).toBe(2);
    const applied = await readFile(settingsPath, "utf8");
    expect(parse(applied)).toBeTruthy();
    expect((await hooks.status({ harness: "claude" })).every(point => point.state === "applied")).toBe(true);
    await hooks.run("remove");
    expect(await readFile(settingsPath, "utf8")).toBe(original);
    expect(existsSync(wrapperPath)).toBe(false);
  });
}

test("apply is idempotent", async () => {
  await writeFile(settingsPath, FIXTURES["other tools' hooks"]!);
  await hooks.run("apply");
  const once = await readFile(settingsPath, "utf8");
  expect(await hooks.run("apply")).toEqual([]);
  expect(await readFile(settingsPath, "utf8")).toBe(once);
});

test("dry run reports changes and writes nothing", async () => {
  await writeFile(settingsPath, FIXTURES.comments!);
  const changes = await hooks.plan("apply");
  expect(changes.map(change => change.path).sort()).toEqual([settingsPath, wrapperPath].sort());
  expect(await readFile(settingsPath, "utf8")).toBe(FIXTURES.comments!);
  expect(existsSync(wrapperPath)).toBe(false);
});

test("a settings file Scout created is deleted on remove", async () => {
  await hooks.run("apply");
  expect(existsSync(settingsPath)).toBe(true);
  expect((await stat(wrapperPath)).mode & 0o777).toBe(0o755);
  await hooks.run("remove");
  expect(existsSync(settingsPath)).toBe(false);
});

test("stale entries are repaired to one per point", async () => {
  await writeFile(settingsPath, "{}\n");
  await hooks.run("apply");
  // A duplicate entry and a wrapper aimed at another socket.
  const text = await readFile(settingsPath, "utf8");
  const settings = parse(text);
  settings.hooks.Stop.push(settings.hooks.Stop[0]);
  await writeFile(settingsPath, JSON.stringify(settings, null, 2));
  await writeFile(wrapperPath, "#!/bin/sh\nexit 0\n");
  const status = await hooks.status({ harness: "claude" });
  expect(status.find(point => point.hook === "Stop")?.state).toBe("stale");
  expect(status.filter(point => point.state === "stale").length).toBeGreaterThan(1);
  await hooks.run("apply");
  expect((await hooks.status({ harness: "claude" })).every(point => point.state === "applied")).toBe(true);
  expect(parse(await readFile(settingsPath, "utf8")).hooks.Stop).toHaveLength(1);
});

test("Antigravity points follow the permission entry", async () => {
  const off = await hooks.status({ harness: "antigravity", permissionApplied: () => false });
  expect(off.every(point => point.state === "absent")).toBe(true);
  const on = await hooks.status({ harness: "antigravity", permissionApplied: () => true });
  expect(on.length).toBeGreaterThan(0);
  expect(on.every(point => point.state === "via-permission-entry")).toBe(true);
});

test("refreshScript upgrades an installed hook script and leaves an absent one absent", async () => {
  expect(await hooks.refreshScript()).toBe(false);
  expect(existsSync(wrapperPath)).toBe(false);
  await hooks.run("apply");
  const settingsBefore = await readFile(settingsPath, "utf8");
  const current = await readFile(wrapperPath, "utf8");
  expect(current).toContain(hooks.spoolPath);
  await writeFile(wrapperPath, "#!/bin/sh\n# Scout lifecycle hook 1\nexit 0\n");
  expect(await hooks.refreshScript()).toBe(true);
  expect(await readFile(wrapperPath, "utf8")).toBe(current);
  expect((await stat(wrapperPath)).mode & 0o777).toBe(0o755);
  expect(await hooks.refreshScript()).toBe(false);
  // Harness settings are the operator's: a refresh never edits them.
  expect(await readFile(settingsPath, "utf8")).toBe(settingsBefore);
});

test("remove takes out a symlinked hook script's link and leaves the shared file", async () => {
  await hooks.run("apply");
  const shared = join(home, "shared-lifecycle.sh");
  await writeFile(shared, await readFile(wrapperPath, "utf8"));
  await rm(wrapperPath);
  await symlink(shared, wrapperPath);
  await hooks.run("remove");
  expect(existsSync(wrapperPath)).toBe(false);
  expect(await readFile(shared, "utf8")).toContain(hooks.spoolPath);
});

test("a refresh racing remove does not put the hook script back", async () => {
  await hooks.run("apply");
  await writeFile(wrapperPath, "#!/bin/sh\n# Scout lifecycle hook 1\nexit 0\n");
  await Promise.all([hooks.refreshScript(), hooks.run("remove"), hooks.refreshScript()]);
  expect(existsSync(wrapperPath)).toBe(false);
  expect(existsSync(join(home, "runtime", ".lifecycle-hooks.lock"))).toBe(false);
  // Apply and remove take turns too: settings never point at a script that is gone.
  await Promise.all([hooks.run("apply"), hooks.run("remove")]);
  const settings = await readFile(settingsPath, "utf8").catch(() => "");
  expect(settings.includes("openscout-lifecycle.sh")).toBe(existsSync(wrapperPath));
});
