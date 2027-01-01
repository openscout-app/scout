import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScoutCompanionAdapter } from "./scout-companion.ts";
import { chromeAccessHint, createScoutNativeBrowserAdapter, readRegularChromeProfiles } from "./scout-native.ts";
import { setupScoutChromeProfile } from "./scout-profile-setup.ts";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "scout-profile-setup-test-"));
  const chromeDir = join(dir, "Google", "Chrome");
  const contents = join(dir, "Google Chrome.app", "Contents");
  const chromeBin = join(contents, "MacOS", "Google Chrome");
  mkdirSync(join(contents, "MacOS"), { recursive: true });
  writeFileSync(chromeBin, "", { mode: 0o755 });
  writeFileSync(join(contents, "Info.plist"),
    '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.google.Chrome</string></dict></plist>');
  mkdirSync(chromeDir, { recursive: true });
  const localState = JSON.stringify({ profile: { last_used: "Default", info_cache: { Default: { name: "Personal" } } } });
  writeFileSync(join(chromeDir, "Local State"), localState);
  const opened: Array<{ url: string; profileDirectory?: string; profileScope?: string }> = [];
  const native = createScoutNativeBrowserAdapter({
    supportDir: dir,
    chromeUserDataDir: chromeDir,
    platform: "darwin",
    // Only personal Google Chrome is installed: managed launch is refused.
    chromeBin,
    existsSyncImpl: (p) => p === chromeBin,
    env: {},
    fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch,
    openRegularUrl: async (url, opts) => { opened.push({ url, ...opts }); },
  });
  const extensionDir = join(dir, "extension");
  mkdirSync(extensionDir);
  for (const file of ["manifest.json", "service-worker.js", "setup.html", "setup-page.js", "bridge.html", "bridge-page.js"]) {
    writeFileSync(join(extensionDir, file), "{}");
  }
  return { extensionDir, dir, chromeDir, localState, opened, native, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

function companionWith(health: unknown) {
  return createScoutCompanionAdapter({
    bridgeUrl: "http://127.0.0.1:4321",
    fetchImpl: (async (url: string | URL | Request) => {
      if (!String(url).endsWith("/health")) throw new Error("setup must not send commands");
      if (health === null) throw new Error("ECONNREFUSED");
      return Response.json(health);
    }) as typeof fetch,
  });
}

describe("Scout profile setup", () => {
  test("macOS Chrome directory denial directs the host to TCC settings or Companion", async () => {
    for (const code of ["EPERM", "EACCES"]) {
      const hint = chromeAccessHint({ code }, "darwin", { TERM_PROGRAM: "iTerm.app" });
      expect(hint).toContain("iTerm.app");
      expect(hint).toContain("Companion without Full Disk Access");
      expect(chromeAccessHint({ code }, "linux")).toBeUndefined();
    }
    expect(chromeAccessHint({ code: "ENOENT" }, "darwin")).toBeUndefined();

    const f = fixture();
    try {
      const native = { ...f.native, prepareScoutProfile: async () => ({
        profileDirectory: "Scout", steps: [{ id: "access" as const, status: "failed" as const,
          detail: "TCC", next: chromeAccessHint({ code: "EPERM" }, "darwin") }],
      }) };
      const result = await setupScoutChromeProfile({ native, companion: companionWith({ browsers: ["chrome-scout"] }) });
      expect(result.ok).toBe(true);
      const unknown = await setupScoutChromeProfile({ native, companion: companionWith({ browsers: [] }), dryRun: true });
      expect(unknown.steps.at(-1)?.status).toBe("disconnected");
      expect(unknown.next).toContain("existing Scout profile");
      expect(f.opened).toHaveLength(0);
    } finally { f.cleanup(); }
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an unreadable Local State reports the same next step without creating a profile", async () => {
    const f = fixture();
    try {
      chmodSync(join(f.chromeDir, "Local State"), 0);
      const report = await setupScoutChromeProfile({ native: f.native, companion: companionWith(null), dryRun: true });
      expect(report.next).toContain("Start Scout Computer");
      expect(report.steps.find(s => s.id === "access")?.detail).toContain("TCC");
      const options = { native: f.native, companion: companionWith({ browsers: [] }), timeoutMs: 10 };
      const missing = await setupScoutChromeProfile(options);
      expect(missing.steps.at(-1)?.detail).not.toContain("Timed out");
      const expired = await setupScoutChromeProfile({ ...options, extensionDir: f.extensionDir });
      expect(expired.steps.at(-1)?.detail).toContain("Timed out");
      for (const action of ["open", "profiles"] as const) {
        const receipt = await f.native.execute({ action, mode: "regular", driverId: "agent", url: "https://example.com" });
        expect(receipt.data).toMatchObject({ code: "chrome_access_denied", next: expect.stringContaining("TCC") });
      }
      expect(f.opened).toHaveLength(0);
      expect(existsSync(join(f.chromeDir, "Scout"))).toBe(false);
    } finally { f.cleanup(); }
  });

  test("setup and regular open reuse the unique Scout display name and wait for the role", async () => {
    const f = fixture();
    try {
      const state = JSON.stringify({ profile: { info_cache: { "Profile 7": { name: "Scout" } } } });
      writeFileSync(join(f.chromeDir, "Local State"), state);
      mkdirSync(join(f.chromeDir, "Profile 7"));
      const companion = companionWith({ browsers: [] });
      const initial = companion.bridgeState;
      let checks = 0;
      companion.bridgeState = () => ++checks === 1 ? initial() : companionWith({ browsers: ["chrome-scout"] }).bridgeState();
      const report = await setupScoutChromeProfile({ native: f.native, companion, extensionDir: f.extensionDir, timeoutMs: 50 });
      expect(report).toMatchObject({ ok: true, profileDirectory: "Profile 7", openedWindow: true });
      for (const profile of [undefined, "Scout"]) {
        const receipt = await f.native.execute({ action: "open", mode: "regular", driverId: "agent", profile, url: "https://example.com" });
        expect(receipt.ok).toBe(true);
      }
      expect(f.opened.map(o => o.profileDirectory)).toEqual(["Profile 7", "Profile 7", "Profile 7"]);
      expect(existsSync(join(f.chromeDir, "Scout"))).toBe(false);
      expect(readFileSync(join(f.chromeDir, "Local State"), "utf8")).toBe(state);
    } finally { f.cleanup(); }
  });

  test("a past Scout hello never grants control, recreates a missing profile or asks to reapprove", async () => {
    const f = fixture();
    try {
      const companion = companionWith({ browsers: ["chrome-personal"], lastScoutHelloAt: 123 });
      const report = await setupScoutChromeProfile({
        native: f.native, companion, background: true,
        prepareExtension: async () => { throw new Error("must not restage"); },
      });
      expect(report).toMatchObject({ ok: false, lastScoutHelloAt: 123 });
      expect(report.steps.at(-1)).toMatchObject({ id: "extension", status: "disconnected" });
      expect(report.steps.some(step => step.id === "files")).toBe(false);
      expect(report.next).toContain("existing Scout profile");
      expect(f.opened).toEqual([]);
      expect(existsSync(join(f.chromeDir, "Scout"))).toBe(false);
      const refused = await companion.execute({ action: "tabs", driverId: "test", mode: "regular" });
      expect(refused.data).toMatchObject({ code: "companion_not_connected" });
      const reset = await setupScoutChromeProfile({ native: f.native, dryRun: true,
        companion: companionWith({ browsers: ["chrome"], lastScoutHelloAt: 123 }) });
      expect(reset.steps.at(-1)?.status).toBe("not_set_up");
    } finally { f.cleanup(); }
  });

  test("stale inventory cannot wake a deleted directory and only explicit repair restores setup", async () => {
    const f = fixture();
    try {
      writeFileSync(join(f.chromeDir, "Local State"), JSON.stringify({ profile: { info_cache: { "Profile 7": { name: "Scout" } } } }));
      const staging: boolean[] = [];
      const options = {
        native: f.native, companion: companionWith({ browsers: [], lastScoutHelloAt: 123 }),
        prepareExtension: async (dry: boolean) => { staging.push(dry); return { folder: f.extensionDir }; },
      };
      const offline = await setupScoutChromeProfile({ ...options, background: true, repair: true });
      expect(offline.steps.find(s => s.id === "profile")?.status).toBe("would_create");
      expect(offline.next).toContain("--repair");
      await expect(f.native.openScoutProfileWindow("Profile 7", "resume")).rejects.toThrow("missing");
      await expect(f.native.openScoutProfileWindow("Profile 7")).rejects.toThrow("missing");
      expect(staging).toEqual([]);
      await setupScoutChromeProfile({ ...options, repair: true, dryRun: true });
      expect(staging).toEqual([true]);
      expect(f.opened).toEqual([]);
      expect(existsSync(join(f.chromeDir, "Scout"))).toBe(false);
      const repair = await setupScoutChromeProfile({ ...options, repair: true });
      expect(repair.steps.find(s => s.id === "profile")?.status).toBe("created");
      expect(repair.ok).toBe(false);
      expect(staging).toEqual([true, false]);
      expect(f.opened).toMatchObject([{ url: "chrome://extensions/", profileDirectory: "Scout" }]);
      expect(existsSync(join(f.chromeDir, "Profile 7"))).toBe(false);
      const existing = await setupScoutChromeProfile({ ...options, repair: true });
      expect(existing.steps.find(s => s.id === "profile")?.status).toBe("ok");
      expect(staging).toEqual([true, false, false]);
    } finally { f.cleanup(); }
  });

  test("losing the bridge while waiting retains history without granting a connection", async () => {
    const f = fixture();
    try {
      const companion = companionWith({ browsers: [], lastScoutHelloAt: 123 });
      const first = companion.bridgeState;
      companion.bridgeState = async () => {
        companion.bridgeState = companionWith(null).bridgeState;
        return first();
      };
      const report = await setupScoutChromeProfile({ native: f.native, background: true, resume: "wake", companion });
      expect(report).toMatchObject({ ok: false, lastScoutHelloAt: 123 });
      expect(report.steps.find(s => s.id === "bridge")?.status).toBe("missing");
      expect(f.opened).toEqual([]);
    } finally { f.cleanup(); }
  });

  test("a delayed hello cancels recovery, and a closed verified profile wakes without opening setup", async () => {
    const f = fixture();
    try {
      const companion = companionWith({ browsers: [], lastScoutHelloAt: 123 });
      const offline = companion.bridgeState;
      const online = companionWith({ browsers: ["chrome-scout"], lastScoutHelloAt: 456 }).bridgeState;
      let reads = 0;
      companion.bridgeState = () => ++reads === 1 ? offline() : online();
      const options = { native: f.native, background: true, companion, resume: "wake" as const };
      expect((await setupScoutChromeProfile(options)).ok).toBe(true);
      expect(f.opened).toEqual([]);
      writeFileSync(join(f.chromeDir, "Local State"), JSON.stringify({ profile: { info_cache: { "Profile 7": { name: "Scout" } } } }));
      mkdirSync(join(f.chromeDir, "Profile 7"));
      companion.bridgeState = () => f.opened.length ? online() : offline();
      expect((await setupScoutChromeProfile({ ...options, dryRun: true })).ok).toBe(false);
      expect(f.opened).toEqual([]);
      const report = await setupScoutChromeProfile(options);
      expect(report).toMatchObject({ ok: true, openedWindow: true, lastScoutHelloAt: 456 });
      expect(f.opened).toEqual([{ url: "about:blank", profileScope: "scout-scoped", profileDirectory: "Profile 7" }]);
      expect(existsSync(join(f.chromeDir, "Scout"))).toBe(false);
    } finally { f.cleanup(); }
  });

  test("the access hint names the launching host", () => {
    expect(chromeAccessHint({ code: "EPERM" }, "darwin", { TERM_PROGRAM: "Apple_Terminal" })).toContain("(Terminal)");
    expect(chromeAccessHint({ code: "EPERM" }, "darwin", { __CFBundleIdentifier: "com.example.host" })).toContain("(com.example.host)");
    expect(chromeAccessHint({ code: "EPERM" }, "darwin", {})).toMatch(/\(\S+\) Full Disk Access/);
  });

  test("the Scout display name is reused only when unique and no Scout folder exists", async () => {
    const f = fixture();
    try {
      const write = (cache: Record<string, { name: string }>) => {
        writeFileSync(join(f.chromeDir, "Local State"), JSON.stringify({ profile: { info_cache: cache } }));
        for (const dir of Object.keys(cache)) mkdirSync(join(f.chromeDir, dir), { recursive: true });
      };
      const scoped = async () => (await readRegularChromeProfiles(f.chromeDir, { platform: "darwin" }))
        .filter(p => p.profileScope === "scout-scoped").map(p => p.directory);
      write({ "Profile 2": { name: "Scout" }, "Profile 3": { name: "Scout" } });
      expect(await scoped()).toEqual([]);
      write({ "Profile 2": { name: "Scout" } });
      expect(await scoped()).toEqual(["Profile 2"]);
      write({ "Profile 2": { name: "Scout" }, Scout: { name: "Scout" } });
      expect(await scoped()).toEqual(["Scout"]);
    } finally { f.cleanup(); }
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a paired Companion role is accepted when Local State is unreadable", async () => {
    const f = fixture();
    try {
      chmodSync(join(f.chromeDir, "Local State"), 0);
      const companion = companionWith({ browsers: ["chrome-scout"] });
      const report = await setupScoutChromeProfile({ native: f.native, companion });
      expect(report.ok).toBe(true);
      expect(report.steps.find(s => s.id === "access")?.status).toBe("optional");
      expect(report.steps.find(s => s.id === "profile")?.detail).toContain("folder unknown");
      expect(report.steps.at(-1)).toMatchObject({ id: "extension", status: "ok" });
      expect(f.opened).toHaveLength(0);
      expect(existsSync(join(f.chromeDir, "Scout"))).toBe(false);

      const named = await setupScoutChromeProfile({ native: f.native, companion, profile: "Scout-work" });
      expect(named.ok).toBe(false);
      expect(named.steps.at(-1)).toMatchObject({ id: "extension", status: "failed" });
    } finally { f.cleanup(); }
  });

  test("implicit preparation verifies startup, stages once and leaves Chrome untouched", async () => {
    const f = fixture();
    try {
      let starts = 0;
      let stages = 0;
      const companion = companionWith({ unrelated: true });
      const args = {
        native: f.native, companion, background: true,
        startBridge: async () => {
          starts++;
          companion.bridgeState = companionWith({ browsers: ["safari"] }).bridgeState;
        },
        prepareExtension: async (dryRun: boolean) => {
          if (dryRun) return {};
          stages++;
          return { folder: f.extensionDir, fixed: "Staged Companion." };
        },
      };
      await setupScoutChromeProfile({ ...args, dryRun: true });
      expect([starts, stages]).toEqual([0, 0]);
      const report = await setupScoutChromeProfile(args);
      expect(report.autoFixed).toEqual(["Started Companion bridge.", "Staged Companion."]);
      expect(report.next).toContain("allowed origins");
      companion.bridgeState = companionWith({ browsers: ["chrome-scout"] }).bridgeState;
      expect((await setupScoutChromeProfile(args)).ok).toBe(true);
      expect([starts, stages]).toEqual([1, 1]);
      expect(f.opened).toEqual([]);
      expect(existsSync(join(f.chromeDir, "Scout"))).toBe(false);
    } finally { f.cleanup(); }
  });

  test("a dry run changes nothing and names the next step", async () => {
    const f = fixture();
    try {
      const report = await setupScoutChromeProfile({
        native: f.native,
        companion: companionWith({ ok: true, connected: false, browsers: [] }),
        dryRun: true,
        extensionDir: f.extensionDir,
      });
      expect(report.ok).toBe(false);
      expect(report.dryRun).toBe(true);
      expect(report.steps.map((s) => [s.id, s.status])).toEqual([
        ["chrome", "ok"],
        ["profile", "would_create"],
        ["bridge", "ok"],
        ["files", "ok"],
        ["extension", "missing"],
      ]);
      expect(report.next).toContain("allowed origins");
      expect(report.next).toContain(f.extensionDir);
      expect(existsSync(join(f.chromeDir, "Scout"))).toBe(false);
      expect(readFileSync(join(f.chromeDir, "Local State"), "utf8")).toBe(f.localState);
      expect(f.opened).toEqual([]);
    } finally {
      f.cleanup();
    }
  });

  test("a real run creates the profile once, opens a Scout window while the extension is missing, and is idempotent", async () => {
    const f = fixture();
    try {
      const first = await setupScoutChromeProfile({ native: f.native, extensionDir: f.extensionDir, companion: companionWith({ ok: true, browsers: [] }) });
      expect(first.steps.find((s) => s.id === "profile")?.status).toBe("created");
      expect(first.openedWindow).toBe(true);
      expect(f.opened).toEqual([{ url: "chrome://extensions/", profileDirectory: "Scout", profileScope: "scout-scoped" }]);
      expect(readFileSync(join(f.chromeDir, "Local State"), "utf8")).toBe(f.localState);

      const ready = await setupScoutChromeProfile({
        native: f.native,
        companion: companionWith({ ok: true, connected: true, browsers: ["chrome-scout"] }),
      });
      expect(ready.ok).toBe(true);
      expect(ready.next).toBeUndefined();
      expect(ready.steps.find((s) => s.id === "profile")?.status).toBe("ok");
      expect(ready.steps.find((s) => s.id === "extension")?.status).toBe("ok");
      expect(f.opened).toHaveLength(1);
    } finally {
      f.cleanup();
    }
  });

  test("says when the bridge is down or the extension has no profile role yet, and refuses non-Scout profiles", async () => {
    const f = fixture();
    try {
      const down = await setupScoutChromeProfile({ native: f.native, companion: companionWith(null), dryRun: true });
      expect(down.steps.find((s) => s.id === "bridge")?.status).toBe("missing");
      expect(down.next).toContain("Start Scout");

      const unassigned = await setupScoutChromeProfile({
        native: f.native,
        companion: companionWith({ ok: true, connected: true, browsers: ["chrome"] }),
        dryRun: true,
      });
      expect(unassigned.steps.find((s) => s.id === "extension")?.status).toBe("not_set_up");
      expect(unassigned.next).toContain("This is Scout's profile");

      const staging = await setupScoutChromeProfile({
        native: f.native, companion: companionWith({ ok: true, browsers: ["chrome-scout"] }),
        profile: "Scout-Staging", dryRun: true,
      });
      expect(staging.ok).toBe(false);
      expect(staging.steps.at(-1)).toMatchObject({ id: "extension", status: "failed" });

      const personal = await setupScoutChromeProfile({
        native: f.native,
        companion: companionWith({ ok: true, browsers: ["chrome-scout"] }),
        profile: "Default",
      });
      expect(personal.ok).toBe(false);
      expect(personal.steps).toEqual([expect.objectContaining({ id: "profile", status: "failed" })]);
      await expect(f.native.openScoutProfileWindow("Default")).rejects.toThrow("not a Scout profile folder");
      expect(f.opened).toEqual([]);
    } finally {
      f.cleanup();
    }
  });

  test("a different browser or personal profile cannot satisfy regular Scout setup", async () => {
    const f = fixture();
    try {
      for (const key of ["safari-scout", "chrome-personal"]) {
        const companion = companionWith({ ok: true, browsers: [key] });
        const report = await setupScoutChromeProfile({ native: f.native, companion, dryRun: true });
        expect(report.ok).toBe(false);
        expect(report.steps.at(-1)?.status).toBe("missing");
        const receipt = await companion.execute({ action: "tabs", mode: "regular", driverId: "agent-1" });
        expect(receipt.data).toMatchObject({ code: "companion_not_connected" });
      }
    } finally {
      f.cleanup();
    }
  });

  test("an active staging profile and a managed binary cannot steal the default open", async () => {
    const f = fixture();
    try {
      const localState = JSON.stringify({ profile: { last_used: "Scout-Staging", info_cache: {
        "Scout-Staging": { name: "Scout staging" }, Default: { name: "Personal" },
      } } });
      writeFileSync(join(f.chromeDir, "Local State"), localState);
      mkdirSync(join(f.chromeDir, "Scout-Staging"));
      const native = createScoutNativeBrowserAdapter({
        supportDir: f.dir, chromeUserDataDir: f.chromeDir, platform: "darwin",
        chromeBin: process.execPath, env: {},
        openRegularUrl: async (url, opts) => { f.opened.push({ url, ...opts }); },
        launchChrome: async () => { throw new Error("unexpected managed launch"); },
      });
      const receipt = await native.execute({ action: "open", driverId: "agent-1", url: "https://example.com" });
      expect(receipt).toMatchObject({ ok: true, mode: "regular" });
      expect(f.opened[0]?.profileDirectory).toBe("Scout");
      expect(existsSync(join(f.chromeDir, "Scout", "Preferences"))).toBe(true);
      expect(readFileSync(join(f.chromeDir, "Local State"), "utf8")).toBe(localState);
    } finally {
      f.cleanup();
    }
  });

  test("an explicit Scout request never follows another directory's display name", async () => {
    const f = fixture();
    try {
      const state = JSON.stringify({ profile: { last_used: "Scout-Staging", info_cache: {
        "Scout-Staging": { name: "Scout" }, Default: { name: "Personal" },
      } } });
      writeFileSync(join(f.chromeDir, "Local State"), state);
      mkdirSync(join(f.chromeDir, "Scout-Staging"));
      const before = await f.native.resolveProfileDirectory?.("Scout");
      const receipt = await f.native.execute({
        action: "open", driverId: "agent-1", mode: "regular", profile: "Scout", url: "https://example.com",
      });
      expect(receipt).toMatchObject({ ok: true, mode: "regular" });
      expect(f.opened[0]?.profileDirectory).toBe("Scout");
      expect(before).toBeNull();
      expect(await f.native.resolveProfileDirectory?.("Scout")).toBe("Scout");
      expect(await f.native.resolveProfileDirectory?.("Personal")).toBe("Default");
      expect(existsSync(join(f.chromeDir, "Scout", "Preferences"))).toBe(true);
      expect(readFileSync(join(f.chromeDir, "Local State"), "utf8")).toBe(state);
    } finally {
      f.cleanup();
    }
  });

  test("with no mode named and only personal Chrome installed, open goes to the Scout profile and says what is missing", async () => {
    const f = fixture();
    try {
      const receipt = await f.native.execute({ action: "open", driverId: "agent-1", url: "https://openscout.app" });
      expect(receipt).toMatchObject({ ok: true, mode: "regular", controlAvailable: false });
      expect(receipt.data).toMatchObject({ profileDirectory: "Scout", profileScope: "scout-scoped", code: "companion_not_connected" });
      expect(String((receipt.data as { note?: string }).note)).toContain("scout browser setup --dry-run");
      expect(f.opened[0]).toMatchObject({ url: "https://openscout.app", profileDirectory: "Scout" });

      const snapshot = await f.native.execute({ action: "snapshot", driverId: "agent-1", mode: "regular" });
      expect(snapshot.ok).toBe(false);
      expect((snapshot.data as { code?: string }).code).toBe("companion_not_connected");
      expect(snapshot.error).toContain("Scout Browser Companion");
    } finally {
      f.cleanup();
    }
  });
});
