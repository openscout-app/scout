import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScoutCompanionAdapter } from "./scout-companion.ts";
import { createScoutNativeBrowserAdapter } from "./scout-native.ts";
import { setupScoutChromeProfile } from "./scout-profile-setup.ts";

const PERSONAL_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "scout-profile-setup-test-"));
  const chromeDir = join(dir, "Google", "Chrome");
  mkdirSync(chromeDir, { recursive: true });
  const localState = JSON.stringify({ profile: { last_used: "Default", info_cache: { Default: { name: "Personal" } } } });
  writeFileSync(join(chromeDir, "Local State"), localState);
  const opened: Array<{ url: string; profileDirectory?: string; profileScope?: string }> = [];
  const native = createScoutNativeBrowserAdapter({
    supportDir: dir,
    chromeUserDataDir: chromeDir,
    platform: "darwin",
    // Only personal Google Chrome is installed: managed launch is refused.
    existsSyncImpl: (p) => p === PERSONAL_CHROME,
    env: {},
    fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch,
    openRegularUrl: async (url, opts) => { opened.push({ url, ...opts }); },
  });
  return { dir, chromeDir, localState, opened, native, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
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
  test("a dry run changes nothing and names the next step", async () => {
    const f = fixture();
    try {
      const report = await setupScoutChromeProfile({
        native: f.native,
        companion: companionWith({ ok: true, connected: false, browsers: [] }),
        dryRun: true,
        extensionDir: "/opt/scout/browser-companion/dist",
      });
      expect(report.ok).toBe(false);
      expect(report.dryRun).toBe(true);
      expect(report.steps.map((s) => [s.id, s.status])).toEqual([
        ["chrome", "ok"],
        ["profile", "would_create"],
        ["bridge", "ok"],
        ["extension", "missing"],
      ]);
      expect(report.next).toContain("Load unpacked");
      expect(report.next).toContain("/opt/scout/browser-companion/dist");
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
      const first = await setupScoutChromeProfile({ native: f.native, companion: companionWith({ ok: true, browsers: [] }) });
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
