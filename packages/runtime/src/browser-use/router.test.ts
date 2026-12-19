import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BrowserActionRequest, BrowserAdapterHealth, BrowserReceipt } from "@openscout/protocol";
import { BrowserRouter, type BrowserAdapter } from "./adapter.js";
import { createBrowserUseAdapter } from "./browser-use.js";
import { createScoutCompanionAdapter } from "./scout-companion.js";
import { createScoutNativeBrowserAdapter } from "./scout-native.js";
import { createScoutSafariAdapter } from "./scout-safari.js";

function fakeAdapter(
  id: BrowserAdapter["id"],
  available: boolean,
  mode: BrowserAdapterHealth["mode"] = "managed",
): BrowserAdapter {
  return {
    id,
    async health() {
      return { id, available, mode };
    },
    async execute(request: BrowserActionRequest): Promise<BrowserReceipt> {
      return {
        ok: true,
        action: request.action,
        adapter: id,
        mode,
        url: request.url,
        controlAvailable: true,
        at: 1_000,
      };
    },
  };
}

describe("BrowserRouter", () => {
  test("selects scout-companion first, then scout-native, then browser-use", async () => {
    const router = new BrowserRouter([
      fakeAdapter("browser-use", true, "managed"),
      fakeAdapter("scout-native", true, "managed"),
      fakeAdapter("scout-companion", true, "companion"),
    ]);
    const receipt = await router.execute({ action: "snapshot", driverId: "agent-1" });
    expect(receipt.ok).toBe(true);
    expect(receipt.adapter).toBe("scout-companion");

    const fallbackRouter = new BrowserRouter([
      fakeAdapter("scout-companion", false, "companion"),
      fakeAdapter("scout-native", false, "managed"),
      fakeAdapter("browser-use", true, "managed"),
    ]);
    const fallback = await fallbackRouter.execute({ action: "snapshot", driverId: "agent-1" });
    expect(fallback.ok).toBe(true);
    expect(fallback.adapter).toBe("browser-use");
  });

  test("the Scout default keeps opens and follow-ups in regular Chrome when the extension disconnects", async () => {
    const native = fakeAdapter("scout-native", true);
    const router = new BrowserRouter([
      fakeAdapter("scout-companion", false, "companion"),
      fakeAdapter("scout-desktop", true),
      { ...native, execute: async (req) => ({ ...await native.execute(req), mode: req.mode ?? "managed" }) },
    ], { platform: "darwin", defaultToScoutProfile: true });
    for (const action of ["open", "snapshot"] as const) {
      const receipt = await router.execute({ action, driverId: "agent-1", url: "https://example.com" });
      expect(receipt).toMatchObject({ adapter: "scout-native", mode: "regular" });
    }
    const explicit = await router.execute({ action: "open", driverId: "agent-1", mode: "managed", url: "https://example.com" });
    expect(explicit.mode).toBe("managed");
  });

  test("honors mode=managed/regular and mode=companion when adapter is omitted", async () => {
    const router = new BrowserRouter([
      fakeAdapter("scout-companion", true, "companion"),
      fakeAdapter("scout-native", true, "managed"),
      fakeAdapter("scout-safari", true, "managed"),
    ]);
    const managed = await router.execute({ action: "open", driverId: "agent-1", mode: "managed", url: "https://example.com" });
    expect(managed.ok).toBe(true);
    expect(managed.adapter).toBe("scout-native");

    const regular = await router.execute({ action: "open", driverId: "agent-1", mode: "regular", url: "https://example.com" });
    expect(regular.ok).toBe(true);
    expect(regular.adapter).toBe("scout-native");

    const companion = await router.execute({ action: "open", driverId: "agent-1", mode: "companion", url: "https://example.com" });
    expect(companion.ok).toBe(true);
    expect(companion.adapter).toBe("scout-companion");
  });

  test("enforces single-driver lease exclusivity", async () => {
    const router = new BrowserRouter([fakeAdapter("scout-companion", true, "companion")], { now: () => 10_000 });
    const acquired = await router.acquireLease({ driverId: "agent-a" });
    expect(acquired.ok).toBe(true);

    const blocked = await router.acquireLease({ driverId: "agent-b" });
    expect(blocked.ok).toBe(false);

    const refused = await router.execute({ action: "snapshot", driverId: "agent-b" });
    expect(refused.ok).toBe(false);
    expect(refused.error).toContain("agent-a");

    expect(router.releaseLease("agent-a")).toBe(true);
    const next = await router.acquireLease({ driverId: "agent-b" });
    expect(next.ok).toBe(true);
  });

  test("blocks disallowed origins and secret-cutoff observations", async () => {
    const router = new BrowserRouter([fakeAdapter("scout-companion", true, "companion")]);
    const denied = await router.execute({
      action: "open",
      driverId: "agent-a",
      url: "https://other.example/page",
      policy: { allowOrigins: ["https://allowed.example"] },
    });
    expect(denied.ok).toBe(false);
    expect(denied.error).toContain("Origin not permitted");

    const cutoff = await router.execute({
      action: "screenshot",
      driverId: "agent-a",
      url: "https://console.example/api-keys",
      policy: { secretCutoffOrigins: ["https://console.example"] },
    });
    expect(cutoff.ok).toBe(false);
    expect(cutoff.error).toContain("secret cutoff");
  });

  test("browser-use adapter runs open and goal actions via injected runner", async () => {
    const calls: string[][] = [];
    const adapter = createBrowserUseAdapter({
      binary: "/usr/local/bin/browser-use",
      runImpl: async (_cmd, args) => {
        calls.push(args);
        return { code: 0, stdout: "ok", stderr: "" };
      },
    });
    const res = await adapter.execute({ action: "open", driverId: "a", url: "https://example.com" });
    expect(res.ok).toBe(true);
    expect(calls).toEqual([["open", "https://example.com"]]);
  });

  test("scout-safari adapter opens URLs and snapshots active tab via injected osascript", async () => {
    const adapter = createScoutSafariAdapter({
      platform: "darwin",
      safariExists: async () => true,
      runScript: async (_script, args) => {
        if (args?.[0]?.startsWith("https://")) return { code: 0, stdout: args[0], stderr: "" };
        return { code: 0, stdout: JSON.stringify({ url: "https://example.com", title: "Example", interactive: [] }), stderr: "" };
      },
    });
    expect((await adapter.health()).available).toBe(true);
    const opened = await adapter.execute({ action: "open", driverId: "a", url: "https://example.com" });
    expect(opened.ok).toBe(true);
    const snap = await adapter.execute({ action: "snapshot", driverId: "a" });
    expect(snap.ok).toBe(true);
    expect(snap.title).toBe("Example");
  });

  test("prefers scout-companion and scout-desktop over scout-native on macOS without Chrome for Testing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-router-native-"));
    try {
      const onlyPersonalAndCft = (p: string) =>
        p === "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
        || p === "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
      const realNative = createScoutNativeBrowserAdapter({
        supportDir: dir,
        platform: "darwin",
        existsSyncImpl: onlyPersonalAndCft,
        env: {},
        fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch,
      });

      // Companion online -> routes to scout-companion
      const withCompanion = new BrowserRouter([
        fakeAdapter("scout-companion", true, "companion"),
        fakeAdapter("scout-desktop", true, "managed"),
        realNative,
      ]);
      const companionRes = await withCompanion.execute({ action: "open", driverId: "agent-1", url: "https://openscout.app" });
      expect(companionRes.ok).toBe(true);
      expect(companionRes.adapter).toBe("scout-companion");

      // Companion offline, Scout Desktop online -> routes to scout-desktop cleanly (both default and mode='managed')
      const withDesktop = new BrowserRouter([
        fakeAdapter("scout-companion", false, "companion"),
        fakeAdapter("scout-desktop", true, "managed"),
        realNative,
      ]);
      const desktopDefault = await withDesktop.execute({ action: "open", driverId: "agent-1", url: "https://openscout.app" });
      expect(desktopDefault.ok).toBe(true);
      expect(desktopDefault.adapter).toBe("scout-desktop");

      const desktopManaged = await withDesktop.execute({ action: "open", driverId: "agent-1", mode: "managed", url: "https://openscout.app" });
      expect(desktopManaged.ok).toBe(true);
      expect(desktopManaged.adapter).toBe("scout-desktop");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("enforces Mode 2 personal-profile permission gate on router leases and execution", async () => {
    const router = new BrowserRouter([
      fakeAdapter("scout-companion", true, "companion"),
      fakeAdapter("scout-native", false, "regular"),
    ], { now: () => 10_000 });

    // Refuses acquiring a personal-profile lease without allowPersonalProfile
    const deniedLease = await router.acquireLease({
      driverId: "agent-1",
      profile: "Work",
      profileScope: "personal",
    });
    expect(deniedLease.ok).toBe(false);

    // Refuses executing with profileScope='personal' without explicit permission or lease
    const deniedExec = await router.execute({
      action: "open",
      driverId: "agent-1",
      mode: "regular",
      profile: "Work",
      profileScope: "personal",
      url: "https://example.com",
    });
    expect(deniedExec.ok).toBe(false);
    expect((deniedExec.data as { code?: string }).code).toBe("personal_profile_permission_required");

    // Acquiring a personal-profile lease with allowPersonalProfile=true permits subsequent execution
    const grantedLease = await router.acquireLease({
      driverId: "agent-1",
      mode: "regular",
      profile: "Work",
      profileScope: "personal",
      allowPersonalProfile: true,
    });
    expect(grantedLease.ok).toBe(true);
    if (grantedLease.ok) {
      expect(grantedLease.lease.personalProfilePermitted).toBe(true);
      expect(grantedLease.lease.profileScope).toBe("personal");
    }

    const allowedExec = await router.execute({
      action: "open",
      driverId: "agent-1",
      mode: "regular",
      profile: "Work",
      profileScope: "personal",
      url: "https://example.com",
    });
    expect(allowedExec.ok).toBe(true);
  });

  test("scout-companion sends Scout-profile commands to the chrome-scout connection and checks the reply's role", async () => {
    const sent: Array<Record<string, unknown>> = [];
    let replyRole = "scout";
    const companion = createScoutCompanionAdapter({
      bridgeUrl: "http://127.0.0.1:4321",
      fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
        if (String(url).endsWith("/health")) {
          return Response.json({ ok: true, connected: true, browsers: ["chrome-scout"], pending: 0 });
        }
        sent.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
        return Response.json({ ok: true, profileRole: replyRole, url: "https://openscout.app", title: "OpenScout" });
      }) as typeof fetch,
    });

    const health = await companion.health();
    expect(health).toMatchObject({ available: true, mode: "regular" });
    expect(health.profiles).toEqual([{ name: "Scout", source: "chrome", mode: "regular", profileScope: "scout-scoped" }]);

    const receipt = await companion.execute({ action: "open", driverId: "agent-1", url: "https://openscout.app", mode: "regular" });
    expect(receipt).toMatchObject({ ok: true, adapter: "scout-companion", mode: "regular", title: "OpenScout" });
    expect(receipt.data).toMatchObject({ profile: "Scout", profileScope: "scout-scoped" });
    expect(sent[0]).toMatchObject({ browser: "chrome-scout", profileRole: "scout", action: "open", url: "https://openscout.app" });
    expect(sent[0]!.allowPersonalProfile).toBeUndefined();

    // The role alone cannot prove a requested directory. Avoid sending the command at all.
    for (const profile of ["Scout", "Scout-Staging"]) {
      const explicit = await companion.execute({ action: "tabs", driverId: "agent-1", mode: "regular", profile });
      expect(explicit.ok).toBe(false);
      expect(explicit.data).toMatchObject({ code: "companion_profile_mismatch" });
    }
    expect(sent).toHaveLength(1);

    // A reply from an extension in another profile is refused.
    replyRole = "personal";
    const mismatch = await companion.execute({ action: "snapshot", driverId: "agent-1" });
    expect(mismatch.ok).toBe(false);
    expect((mismatch.data as { code?: string }).code).toBe("companion_profile_mismatch");

    // A personal profile needs the grant, and then a personal connection.
    const refused = await companion.execute({ action: "snapshot", driverId: "agent-1", profile: "Default" });
    expect((refused.data as { code?: string }).code).toBe("personal_profile_permission_required");
    const noPersonal = await companion.execute({ action: "snapshot", driverId: "agent-1", profile: "Default", allowPersonalProfile: true });
    expect((noPersonal.data as { code?: string }).code).toBe("companion_not_connected");
    expect(sent).toHaveLength(2);
  });

  test("scout-companion writes screenshots to disk and says when the extension is not set up", async () => {
    const { mkdtemp, readFile, rm } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "scout-companion-test-"));
    let browsers = ["chrome-scout"];
    const companion = createScoutCompanionAdapter({
      bridgeUrl: "http://127.0.0.1:4321",
      fetchImpl: (async (url: string | URL | Request) => {
        if (String(url).endsWith("/health")) return Response.json({ ok: true, connected: true, browsers });
        return Response.json({
          ok: true,
          profileRole: "scout",
          url: "https://openscout.app",
          screenshot: { format: "png", data: Buffer.from("png-bytes").toString("base64") },
        });
      }) as typeof fetch,
    });
    try {
      const out = join(dir, "shot.png");
      const shot = await companion.execute({ action: "screenshot", driverId: "agent-1", outputPath: out });
      expect(shot.ok).toBe(true);
      expect(shot.artifactPath).toBe(out);
      expect(await readFile(out, "utf8")).toBe("png-bytes");
      expect(JSON.stringify(shot.data)).not.toContain("cG5nLWJ5dGVz");

      // A large capture arrives in pieces.
      const chunked = createScoutCompanionAdapter({
        bridgeUrl: "http://127.0.0.1:4321",
        fetchImpl: (async (url: string | URL | Request, init?: RequestInit) => {
          if (String(url).endsWith("/health")) return Response.json({ ok: true, browsers: ["chrome-scout"] });
          const body = JSON.parse(String(init?.body ?? "{}")) as { action: string; index?: number; captureId?: string };
          if (body.action === "screenshot") {
            return Response.json({ ok: true, profileRole: "scout", screenshot: { format: "png", captureId: "cap-1", chunks: 2 } });
          }
          const parts = [Buffer.from("png-").toString("base64").slice(0, 4), Buffer.from("png-").toString("base64").slice(4)];
          return Response.json({ ok: true, profileRole: "scout", chunk: { captureId: body.captureId, index: body.index, data: parts[body.index!], last: body.index === 1 } });
        }) as typeof fetch,
      });
      const big = join(dir, "big.png");
      const bigShot = await chunked.execute({ action: "screenshot", driverId: "agent-1", outputPath: big });
      expect(bigShot.ok).toBe(true);
      expect(await readFile(big, "utf8")).toBe("png-");

      browsers = ["chrome"];
      const health = await companion.health();
      expect(health.available).toBe(false);
      expect(health.reason).toContain("This is Scout's profile");
      const blocked = await companion.execute({ action: "snapshot", driverId: "agent-1" });
      expect((blocked.data as { code?: string }).code).toBe("companion_not_connected");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("regular mode goes to the companion only when it is set up in that kind of profile", async () => {
    const companionFor = (profiles: BrowserAdapterHealth["profiles"]): BrowserAdapter => ({
      ...fakeAdapter("scout-companion", true, "regular"),
      async health() {
        return { id: "scout-companion", available: true, mode: "regular", profiles };
      },
    });
    const scoutOnly = [{ name: "Scout", source: "chrome" as const, mode: "regular" as const, profileScope: "scout-scoped" as const }];
    const router = new BrowserRouter([companionFor(scoutOnly), fakeAdapter("scout-native", true, "regular")]);
    expect((await router.execute({ action: "open", driverId: "a", url: "https://openscout.app", mode: "regular" })).adapter).toBe("scout-companion");
    expect((await router.execute({
      action: "open", driverId: "a", url: "https://openscout.app", mode: "regular", profile: "Default", allowPersonalProfile: true,
    })).adapter).toBe("scout-native");

    for (const profile of ["Scout", "Scout-Staging"]) {
      const open = await router.execute({ action: "open", driverId: "a", url: "https://openscout.app", mode: "regular", profile });
      expect(open.adapter).toBe("scout-native");
    }

    const unset = new BrowserRouter([companionFor([]), fakeAdapter("scout-native", true, "regular")]);
    expect((await unset.execute({ action: "open", driverId: "a", url: "https://openscout.app", mode: "regular" })).adapter).toBe("scout-native");
  });

  test("B2, B7, B8: router rejects switch URLs, blocks lease profile/adapter escalation, enforces adapter/mode compatibility, and refuses regular browser close", async () => {
    const router = new BrowserRouter([
      fakeAdapter("scout-companion", true, "companion"),
      fakeAdapter("scout-desktop", true, "managed"),
      fakeAdapter("scout-native", false, "regular"),
      fakeAdapter("scout-safari", true, "managed"),
    ], { now: () => 10_000 });

    // B2: switch-shaped URL rejected before reaching any adapter
    const badUrl = await router.execute({
      action: "open",
      driverId: "agent-1",
      mode: "regular",
      url: "--user-data-dir=/foreign",
    });
    expect(badUrl.ok).toBe(false);
    expect((badUrl.data as { code?: string }).code).toBe("invalid_browser_url");

    // B7: wildcard personal lease (missing profile) is refused
    const wildcardLease = await router.acquireLease({
      driverId: "agent-1",
      mode: "regular",
      profileScope: "personal",
      allowPersonalProfile: true,
    });
    expect(wildcardLease.ok).toBe(false);

    // Acquire bound lease on Default
    const defaultLease = await router.acquireLease({
      driverId: "agent-1",
      mode: "regular",
      profile: "Default",
      profileScope: "personal",
      allowPersonalProfile: true,
    });
    expect(defaultLease.ok).toBe(true);
    if (defaultLease.ok) {
      expect(defaultLease.lease.adapter).toBe("scout-native");
      expect(defaultLease.lease.profile).toBe("Default");
      expect(defaultLease.lease.personalProfilePermitted).toBe(true);
    }

    // B7: reacquiring same driver with a DIFFERENT profile (Profile 1) without fresh allowPersonalProfile is REFUSED
    const escalated = await router.acquireLease({
      driverId: "agent-1",
      mode: "regular",
      profile: "Profile 1",
      profileScope: "personal",
    });
    expect(escalated.ok).toBe(false);

    // B7: executing on Profile 1 while lease is bound to Default is REFUSED
    const crossProfile = await router.execute({
      action: "open",
      driverId: "agent-1",
      mode: "regular",
      profile: "Profile 1",
      profileScope: "personal",
      url: "https://example.com",
    });
    expect(crossProfile.ok).toBe(false);
    expect((crossProfile.data as { code?: string }).code).toBe("personal_profile_permission_required");

    // B7: switching lease to scout-scoped clears personalProfilePermitted
    const downgraded = await router.acquireLease({
      driverId: "agent-1",
      mode: "regular",
      profile: "Scout",
      profileScope: "scout-scoped",
    });
    expect(downgraded.ok).toBe(true);
    if (downgraded.ok) {
      expect(downgraded.lease.personalProfilePermitted).toBeUndefined();
    }

    // B8: incompatible adapter + mode combinations are rejected centrally
    const badCombo1 = await router.execute({
      action: "open",
      driverId: "agent-1",
      adapter: "scout-desktop",
      mode: "regular",
      url: "https://example.com",
    });
    expect(badCombo1.ok).toBe(false);
    expect((badCombo1.data as { code?: string }).code).toBe("incompatible_adapter_mode");

    const badCombo2 = await router.execute({
      action: "open",
      driverId: "agent-1",
      adapter: "scout-native",
      mode: "companion",
      url: "https://example.com",
    });
    expect(badCombo2.ok).toBe(false);
    expect((badCombo2.data as { code?: string }).code).toBe("incompatible_adapter_mode");

    // B8: router centrally refuses close scope='browser' on regular, companion, and scout-scoped/personal
    for (const req of [
      { action: "close" as const, driverId: "agent-1", mode: "regular" as const, scope: "browser" as const },
      { action: "close" as const, driverId: "agent-1", adapter: "scout-companion" as const, scope: "browser" as const },
      { action: "close" as const, driverId: "agent-1", adapter: "scout-safari" as const, mode: "regular" as const, scope: "browser" as const },
    ]) {
      const closed = await router.execute(req);
      expect(closed.ok).toBe(false);
      expect((closed.data as { code?: string }).code).toBe("regular_browser_close_refused");
    }

    // B8 defense-in-depth: scout-companion and scout-safari refuse regular browser close directly
    const companion = createScoutCompanionAdapter({
      bridgeUrl: "http://127.0.0.1:4321",
      fetchImpl: (async () => { throw new Error("bridge must not be called"); }) as typeof fetch,
    });
    const compClose = await companion.execute({ action: "close", driverId: "agent-1", scope: "browser" });
    expect(compClose.ok).toBe(false);
    expect((compClose.data as { code?: string }).code).toBe("regular_browser_close_refused");

    let safariRan = false;
    const safari = createScoutSafariAdapter({
      platform: "darwin",
      safariExists: async () => true,
      runScript: async () => {
        safariRan = true;
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const safariClose = await safari.execute({ action: "close", driverId: "agent-1", mode: "regular", scope: "browser" });
    expect(safariClose.ok).toBe(false);
    expect((safariClose.data as { code?: string }).code).toBe("regular_browser_close_refused");
    expect(safariRan).toBe(false);

    // Round 2 #5: Regular Safari lease with omitted mode on close scope='browser' MUST be refused at router AND forward effective mode
    let safariCalledWithLease = false;
    const safariRouter = new BrowserRouter([
      createScoutSafariAdapter({
        platform: "darwin",
        safariExists: async () => true,
        runScript: async () => {
          safariCalledWithLease = true;
          return { code: 0, stdout: "", stderr: "" };
        },
      }),
    ], { now: () => 10_000 });
    const safariLease = await safariRouter.acquireLease({
      driverId: "agent-safari",
      prefer: "scout-safari",
      mode: "regular",
    });
    expect(safariLease.ok).toBe(true);
    const omittedModeClose = await safariRouter.execute({
      action: "close",
      driverId: "agent-safari",
      scope: "browser",
    });
    expect(omittedModeClose.ok).toBe(false);
    expect((omittedModeClose.data as { code?: string }).code).toBe("regular_browser_close_refused");
    expect(safariCalledWithLease).toBe(false);

    // Round 3 B5: mode: "managed" override under an active regular lease MUST be refused at router AND directly at Safari adapter
    const managedOverrideAtRouter = await safariRouter.execute({
      action: "close",
      driverId: "agent-safari",
      mode: "managed",
      scope: "browser",
    });
    expect(managedOverrideAtRouter.ok).toBe(false);
    expect((managedOverrideAtRouter.data as { code?: string }).code).toBe("lease_mode_downgrade_refused");
    expect(safariCalledWithLease).toBe(false);

    const directSafariRegularLease = safariLease.ok ? safariLease.lease : undefined;
    const directSafariManagedOverride = await safari.execute(
      { action: "close", driverId: "agent-safari", mode: "managed", scope: "browser" },
      directSafariRegularLease,
    );
    expect(directSafariManagedOverride.ok).toBe(false);
    expect((directSafariManagedOverride.data as { code?: string }).code).toBe("regular_browser_close_refused");
    expect(safariRan).toBe(false);

    const directSafariOmittedMode = await safari.execute(
      { action: "close", driverId: "agent-safari", scope: "browser" },
      directSafariRegularLease,
    );
    expect(directSafariOmittedMode.ok).toBe(false);
    expect((directSafariOmittedMode.data as { code?: string }).code).toBe("regular_browser_close_refused");
    expect(safariRan).toBe(false);

    // Round 3 B7: direct Safari & Companion adapters reject blank/whitespace tabId
    const directSafariBlankTab = await safari.execute({
      action: "close",
      driverId: "agent-safari",
      tabId: "   ",
    });
    expect(directSafariBlankTab.ok).toBe(false);
    expect((directSafariBlankTab.data as { code?: string }).code).toBe("invalid_tab_id");
    expect(safariRan).toBe(false);

    const directCompanionBlankTab = await companion.execute({
      action: "close",
      driverId: "agent-1",
      tabId: "",
    });
    expect(directCompanionBlankTab.ok).toBe(false);
    expect((directCompanionBlankTab.data as { code?: string }).code).toBe("invalid_tab_id");

    // Round 3 B4: BrowserRouter freezes canonical profileDirectory at acquireLease and blocks post-mutation display-name swap
    let workDirectory = "Profile 1";
    const dynamicNative: BrowserAdapter = {
      id: "scout-native",
      async health() {
        return { id: "scout-native", available: true, mode: "regular" };
      },
      async resolveProfileDirectory(profile: string) {
        if (profile.toLowerCase() === "work") return workDirectory;
        if (profile.toLowerCase() === "profile 1") return "Profile 1";
        if (profile.toLowerCase() === "profile 2") return "Profile 2";
        return null;
      },
      async execute(request: BrowserActionRequest) {
        return {
          ok: true,
          action: request.action,
          adapter: "scout-native",
          mode: "regular",
          url: request.url,
          controlAvailable: true,
          at: 10_000,
        };
      },
    };
    const driftRouter = new BrowserRouter([dynamicNative], { now: () => 10_000 });
    const workLeaseRes = await driftRouter.acquireLease({
      driverId: "agent-drift",
      mode: "regular",
      profile: "Work",
      profileScope: "personal",
      allowPersonalProfile: true,
    });
    expect(workLeaseRes.ok).toBe(true);
    if (workLeaseRes.ok) {
      expect(workLeaseRes.lease.profileDirectory).toBe("Profile 1");
    }
    // Before mutation: "Work" resolves to Profile 1 -> allowed
    const beforeMutation = await driftRouter.execute({
      action: "open",
      driverId: "agent-drift",
      mode: "regular",
      profile: "Work",
      url: "https://example.com",
    });
    expect(beforeMutation.ok).toBe(true);

    // Mutate inventory so "Work" now points to Profile 2 -> MUST be refused!
    workDirectory = "Profile 2";
    const afterMutation = await driftRouter.execute({
      action: "open",
      driverId: "agent-drift",
      mode: "regular",
      profile: "Work",
      url: "https://example.com",
    });
    expect(afterMutation.ok).toBe(false);
    expect((afterMutation.data as { code?: string }).code).toBe("personal_profile_permission_required");

    // Round 4 B4: On Linux (case-sensitive), BrowserRouter lease bound to "Work" refuses "work"
    const linuxAdapter: BrowserAdapter = {
      id: "scout-native",
      platform: "linux",
      async health() {
        return { id: "scout-native", available: true, mode: "regular" };
      },
      async resolveProfileDirectory(profile: string) {
        if (profile === "Work" || profile === "work") return profile;
        return null;
      },
      async execute(request: BrowserActionRequest) {
        return {
          ok: true,
          action: request.action,
          adapter: "scout-native",
          mode: "regular",
          url: request.url,
          controlAvailable: true,
          at: 10_000,
        };
      },
    };
    const linuxRouter = new BrowserRouter([linuxAdapter], { now: () => 10_000, platform: "linux" });
    const linuxLease = await linuxRouter.acquireLease({
      driverId: "agent-linux",
      mode: "regular",
      profile: "Work",
      profileScope: "personal",
      allowPersonalProfile: true,
    });
    expect(linuxLease.ok).toBe(true);
    const linuxSameCase = await linuxRouter.execute({
      action: "open",
      driverId: "agent-linux",
      mode: "regular",
      profile: "Work",
      url: "https://example.com",
    });
    expect(linuxSameCase.ok).toBe(true);
    const linuxLowerCase = await linuxRouter.execute({
      action: "open",
      driverId: "agent-linux",
      mode: "regular",
      profile: "work",
      url: "https://example.com",
    });
    expect(linuxLowerCase.ok).toBe(false);
    expect((linuxLowerCase.data as { code?: string }).code).toBe("personal_profile_permission_required");

    // Round 2 #8: Empty/whitespace tabId rejected centrally by BrowserRouter
    const emptyTabId = await router.execute({
      action: "close",
      driverId: "agent-1",
      mode: "managed",
      tabId: "  ",
    });
    expect(emptyTabId.ok).toBe(false);
    expect((emptyTabId.data as { code?: string }).code).toBe("invalid_tab_id");
  });
});
