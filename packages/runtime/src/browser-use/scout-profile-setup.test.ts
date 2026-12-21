import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScoutCompanionAdapter } from "./scout-companion.ts";
import { chromeAccessHint, createScoutNativeBrowserAdapter } from "./scout-native.ts";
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
      expect(f.opened).toHaveLength(0);
    } finally { f.cleanup(); }
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an unreadable Local State reports the same next step without creating a profile", async () => {
    const f = fixture();
    try {
      chmodSync(join(f.chromeDir, "Local State"), 0);
      const report = await setupScoutChromeProfile({ native: f.native, companion: companionWith(null), dryRun: true });
      expect(report.next).toContain("TCC");
      const options = { native: f.native, companion: companionWith({ browsers: [] }), timeoutMs: 10 };
      const missing = await setupScoutChromeProfile(options);
      expect(missing.steps.at(-1)?.detail).not.toContain("Timed out");
      const expired = await setupScoutChromeProfile({ ...options, extensionDir: f.extensionDir });
      expect(expired.steps.at(-1)?.detail).toContain("Timed out");
      for (const action of ["open", "profiles"] as const) {
        const receipt = await f.native.execute({ action, mode: "regular", driverId: "agent", url: "https://example.com" });
        expect(receipt.data).toMatchObject({ code: "chrome_access_denied", next: report.next });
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
      expect(report.next).toContain("Load unpacked");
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
      expect(f.opened).toEqual([{ url: "about:blank", profileDirectory: "Scout", profileScope: "scout-scoped" }]);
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
