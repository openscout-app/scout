import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, realpathSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildClickScript,
  buildScoutBrowserContext,
  buildScoutBrowserContextScript,
  chromeBundleIdFor,
  classifyMacOsAppBundle,
  classifyRegularChromeProfileScope,
  createScoutNativeBrowserAdapter,
  DEFAULT_SCOUT_CHROME_PROFILE_DIRECTORY,
  ensureScoutChromeProfile,
  isDedicatedScoutDirectoryName,
  isForeignUserDataDir,
  isPersonalChromeDirectoryName,
  isPersonalGoogleChromeBundle,
  localScoutBrowserContextOrigin,
  parseBinaryPlistBundleId,
  parseXmlPlistBundleId,
  readProfileBrowserPid,
  readRegularChromeProfiles,
  resolveBrowserProfileProcess,
  resolveChromeBinary,
  resolveManagedChromeBinary,
  SCOUT_BROWSER_CONTEXT_COOKIE,
  SNAPSHOT_SCRIPT,
  validateChromeProfileDirectory,
  validateManagedProfileName,
  wsUrlMatchesEndpoint,
} from "./scout-native.ts";

// Managed transport fixtures stand in for a live browser only while their port file exists.
async function fakeMacOwner(dir: string) {
  return existsSync(join(dir, "DevToolsActivePort")) ? { pid: 73, bundleId: "org.chromium.Chromium" } : null;
}

function makeSupportDir(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "scout-native-test-"));
  mkdirSync(join(dir, "Scout", "ChromeProfiles", "agent-browser"), { recursive: true });
  mkdirSync(join(dir, "Action", "ChromeProfiles", "work"), { recursive: true });
  mkdirSync(join(dir, "Action", "ChromeProfiles", "agent-browser"), { recursive: true });
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** Runs a page script against form fields described by their attributes and typed value. */
function runPageScript(script: string, fields: Array<{ tag?: string; attrs?: Record<string, string>; value: string }>) {
  const clicked: string[] = [];
  const elements = fields.map(({ tag = "input", attrs = {}, value }) => ({
    tagName: tag.toUpperCase(),
    id: attrs.id ?? "",
    type: attrs.type ?? "text",
    value,
    innerText: "",
    textContent: "",
    getAttribute: (name: string) => attrs[name] ?? null,
    getBoundingClientRect: () => ({ x: 0, y: 0, width: 100, height: 20 }),
    scrollIntoView: () => {},
    focus: () => {},
    click: () => { clicked.push(attrs.id ?? ""); },
  }));
  const document = {
    title: "Sign in",
    readyState: "complete",
    body: { innerText: "Sign in" },
    activeElement: null,
    querySelectorAll: () => elements,
    getElementById: () => null,
  };
  const result = new Function("document", "getComputedStyle", "CSS", "location", "window", `return ${script}`)(
    document,
    () => ({ visibility: "visible", display: "block", opacity: "1" }),
    { escape: (value: string) => value },
    { href: "https://example.test/sign-in" },
    { innerWidth: 800, innerHeight: 600, devicePixelRatio: 1 },
  );
  return { result, clicked };
}

describe("page scripts and password boxes", () => {
  const typed = "typed-in-a-test";
  const boxes = [
    { name: "a password box", attrs: { id: "pw", type: "password" } },
    { name: "a shown password", attrs: { id: "pw", type: "text", autocomplete: "section-login current-password" } },
    { name: "a shown new password", attrs: { id: "pw", type: "text", autocomplete: "New-Password" } },
  ];

  for (const { name, attrs } of boxes) {
    test(`the snapshot lists ${name} without its value`, () => {
      const { result } = runPageScript(SNAPSHOT_SCRIPT, [{ attrs, value: typed }]);
      expect(result.elements).toHaveLength(1);
      expect(result.elements[0]).toMatchObject({ selector: "#pw", tagName: "input", value: null });
      expect(JSON.stringify(result)).not.toContain(typed);
    });

    test(`a click neither matches nor reports what is typed in ${name}`, () => {
      const exact = runPageScript(buildClickScript(undefined, typed), [{ attrs, value: typed }]);
      expect(exact.result.ok).toBe(false);
      expect(exact.clicked).toEqual([]);

      const partial = runPageScript(buildClickScript(undefined, typed.slice(0, 5)), [{ attrs, value: typed }]);
      expect(partial.result.ok).toBe(false);

      const miss = runPageScript(buildClickScript(undefined, "Continue"), [{ attrs, value: typed }]);
      expect(miss.result.ok).toBe(false);
      expect(JSON.stringify(miss.result)).not.toContain(typed);
    });
  }

  test("other fields keep their values, and value-labelled buttons still click", () => {
    const fields = [
      { attrs: { id: "email", type: "email", autocomplete: "username" }, value: "ada@example.test" },
      { attrs: { id: "go", type: "submit" }, value: "Sign in" },
    ];
    const { result } = runPageScript(SNAPSHOT_SCRIPT, fields);
    expect(result.elements.map((el: { value: string }) => el.value)).toEqual(["ada@example.test", "Sign in"]);
    expect(runPageScript(buildClickScript(undefined, "Sign in"), fields)).toMatchObject({ result: { ok: true }, clicked: ["go"] });
  });
});

describe("scout-native browser adapter", () => {
  test("discovers Scout and Action Chrome profiles with Scout taking precedence", async () => {
    const { dir, cleanup } = makeSupportDir();
    try {
      const adapter = createScoutNativeBrowserAdapter({
        supportDir: dir,
        chromeBin: process.execPath,
        fetchImpl: (async () => new Response("offline", { status: 503 })) as typeof fetch,
      });

      const receipt = await adapter.execute({ action: "profiles" });
      expect(receipt.ok).toBe(true);
      expect(receipt.adapter).toBe("scout-native");
      const profiles = (receipt.data as { profiles: Array<{ name: string; source: string }> }).profiles;
      expect(profiles.map((p) => `${p.name}:${p.source}`)).toEqual([
        "agent-browser:scout",
        "work:action",
      ]);
    } finally {
      cleanup();
    }
  });

  test("discovers live DevTools port from DevToolsActivePort file", async () => {
    const { dir, cleanup } = makeSupportDir();
    try {
      writeFileSync(join(dir, "Scout", "ChromeProfiles", "agent-browser", "DevToolsActivePort"), "9444\n/devtools/browser/abc\n");
      const seenUrls: string[] = [];
      const adapter = createScoutNativeBrowserAdapter({
        readMacProfileOwner: fakeMacOwner,
        supportDir: dir,
        cdpPort: 9334,
        chromeBin: process.execPath,
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input);
          seenUrls.push(url);
          if (url === "http://127.0.0.1:9444/json/version") {
            return Response.json({ webSocketDebuggerUrl: "ws://127.0.0.1:9444/devtools/browser/abc" });
          }
          if (url === "http://127.0.0.1:9444/json/list") {
            return Response.json([
              { id: "tab-1", type: "page", title: "Example", url: "https://example.com/", webSocketDebuggerUrl: "ws://127.0.0.1:9444/devtools/page/tab-1" },
            ]);
          }
          return new Response("not found", { status: 404 });
        }) as typeof fetch,
      });

      const health = await adapter.health();
      expect(health.available).toBe(true);
      expect(health.bridgeUrl).toBe("http://127.0.0.1:9444");
      expect(seenUrls).toContain("http://127.0.0.1:9444/json/version");

      const tabsReceipt = await adapter.execute({ action: "tabs" });
      expect(tabsReceipt.ok).toBe(true);
      const tabs = (tabsReceipt.data as { tabs: Array<{ id: string; url: string }> }).tabs;
      expect(tabs).toHaveLength(1);
      expect(tabs[0]?.id).toBe("tab-1");
    } finally {
      cleanup();
    }
  });

  test("auto-launches non-headless Chrome on open when idle and supports regular mode handoff", async () => {
    const { dir, cleanup } = makeSupportDir();
    try {
      let launched = false;
      let launchedProfileDir = "";
      let openedRegularUrl = "";

      const cdpMethods: string[] = [];
      const adapter = createScoutNativeBrowserAdapter({
        readMacProfileOwner: fakeMacOwner,
        supportDir: dir,
        cdpPort: 9399,
        chromeBin: process.execPath,
        connectCdp: async () => ({
          async call(method) {
            cdpMethods.push(method);
            if (method === "Page.captureScreenshot") {
              return { data: Buffer.from("fake-png").toString("base64") } as never;
            }
            return {} as never;
          },
          async evaluate(expr) {
            if (expr.includes("readyState")) {
              return { readyState: "complete", url: "https://openscout.app", title: "OpenScout" } as never;
            }
            if (expr.includes("interactive")) {
              return { url: "https://openscout.app", title: "OpenScout", text: "Hello", interactive: [] } as never;
            }
            return { ok: true, url: "https://openscout.app", title: "OpenScout" } as never;
          },
          close() {},
        }),
        launchChrome: async ({ profileDir, cdpPort }) => {
          launched = true;
          launchedProfileDir = profileDir;
          expect(cdpPort).toBe(0);
          writeFileSync(join(profileDir, "DevToolsActivePort"), "9399\n/devtools/browser/1\n");
        },
        openRegularUrl: async (url) => {
          openedRegularUrl = url;
        },
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input);
          if (!launched) throw new Error("ECONNREFUSED");
          if (url === "http://127.0.0.1:9399/json/version") {
            return Response.json({ webSocketDebuggerUrl: "ws://127.0.0.1:9399/devtools/browser/1" });
          }
          if (url === "http://127.0.0.1:9399/json/list") {
            return Response.json([
              { id: "tab-1", type: "page", title: "Docs", url: "https://openscout.app", webSocketDebuggerUrl: "ws://127.0.0.1:9399/devtools/page/tab-1" },
            ]);
          }
          if (url.startsWith("http://127.0.0.1:9399/json/close/")) {
            return new Response("Target is closing", { status: 200 });
          }
          return new Response("not found", { status: 404 });
        }) as typeof fetch,
      });

      const regularReceipt = await adapter.execute({
        action: "open",
        mode: "regular",
        url: "https://openscout.app/docs",
      });
      expect(regularReceipt.ok).toBe(true);
      expect(regularReceipt.mode).toBe("regular");
      expect(openedRegularUrl).toBe("https://openscout.app/docs");
      expect(launched).toBe(false);

      const managedReceipt = await adapter.execute({
        action: "open",
        mode: "managed",
        profile: "work",
        url: "https://openscout.app",
      });
      expect(launched).toBe(true);
      expect(launchedProfileDir).toBe(join(dir, "Action", "ChromeProfiles", "work"));
      expect(managedReceipt.ok).toBe(true);
      expect(managedReceipt.mode).toBe("managed");
      expect(managedReceipt.url).toBe("https://openscout.app");
      expect(cdpMethods).toContain("Page.enable");

      const resizeReceipt = await adapter.execute({
        action: "resize",
        viewport: { width: 390, height: 844, mobile: true },
      });
      expect(resizeReceipt.ok).toBe(true);
      expect(cdpMethods).toContain("Emulation.setDeviceMetricsOverride");

      const shotReceipt = await adapter.execute({
        action: "screenshot",
        outputPath: join(dir, "shot.png"),
      });
      expect(shotReceipt.ok).toBe(true);
      expect(shotReceipt.artifactPath).toBe(join(dir, "shot.png"));

      const closeReceipt = await adapter.execute({ action: "close", tabId: "tab-1" });
      expect(closeReceipt.ok).toBe(true);
      expect((closeReceipt.data as { tabId?: string }).tabId).toBe("tab-1");
    } finally {
      cleanup();
    }
  });

  test("discovers regular Chrome profiles from Local State and targets exact profile directory", async () => {
    const { dir, cleanup } = makeSupportDir();
    try {
      const chromeDir = join(dir, "Google", "Chrome");
      mkdirSync(chromeDir, { recursive: true });
      writeFileSync(
        join(chromeDir, "Local State"),
        JSON.stringify({
          profile: {
            last_used: "Scout",
            info_cache: {
              Default: { name: "Personal", user_name: "private@example.com" },
              "Profile 1": { name: "Work", shortcut_name: "Work" },
              Scout: { name: "Scout" },
              "System Profile": { name: "System" },
              "Guest Profile": { name: "Guest" },
            },
          },
        }),
      );

      const opened: Array<{ url: string; options?: { profileDirectory?: string; profileName?: string } }> = [];
      const adapter = createScoutNativeBrowserAdapter({
        supportDir: dir,
        chromeUserDataDir: chromeDir,
        chromeBin: process.execPath,
        fetchImpl: (async () => new Response("offline", { status: 503 })) as typeof fetch,
        openRegularUrl: async (url, options) => {
          opened.push({ url, options });
        },
      });

      const listReceipt = await adapter.execute({ action: "profiles" });
      expect(listReceipt.ok).toBe(true);
      const data = listReceipt.data as {
        regularProfiles: Array<{ name: string; directory?: string; source: string; mode?: string; profileScope?: string; active?: boolean }>;
        scoutScopedProfiles: Array<{ name: string; directory?: string; profileScope?: string }>;
        personalProfiles: Array<{ name: string; directory?: string; profileScope?: string }>;
      };
      expect(data.regularProfiles).toEqual([
        { name: "Scout", source: "chrome", mode: "regular", profileScope: "scout-scoped", directory: "Scout", active: true },
        { name: "Personal", source: "chrome", mode: "regular", profileScope: "personal", directory: "Default" },
        { name: "Work", source: "chrome", mode: "regular", profileScope: "personal", directory: "Profile 1" },
      ]);
      expect(data.scoutScopedProfiles.map((p) => p.name)).toEqual(["Scout"]);
      expect(data.personalProfiles.map((p) => p.name)).toEqual(["Personal", "Work"]);
      // Never leaks email addresses from Local State
      expect(JSON.stringify(listReceipt)).not.toContain("private@example.com");

      // Mode 1 (default): omitting profile targets dedicated Scout-scoped directory without permission gate
      const defaultScout = await adapter.execute({
        action: "open",
        mode: "regular",
        url: "https://openscout.app/scout-mode",
      });
      expect(defaultScout.ok).toBe(true);
      expect(opened[0]).toEqual({
        url: "https://openscout.app/scout-mode",
        options: { profileDirectory: "Scout", profileName: "Scout", profileScope: "scout-scoped" },
      });

      // Mode 2 (personal profile) is refused without explicit permission or lease
      const unpermittedPersonal = await adapter.execute({
        action: "open",
        mode: "regular",
        profile: "work",
        url: "https://github.com/settings/developers",
      });
      expect(unpermittedPersonal.ok).toBe(false);
      expect(unpermittedPersonal.error).toContain("requires explicit permission");
      expect((unpermittedPersonal.data as { code?: string }).code).toBe("personal_profile_permission_required");
      expect(opened).toHaveLength(1);

      // Match by display name (case-insensitive) when explicitly permitted
      const byName = await adapter.execute({
        action: "open",
        mode: "regular",
        profile: "work",
        allowPersonalProfile: true,
        url: "https://github.com/settings/developers",
      });
      expect(byName.ok).toBe(true);
      expect(opened[1]).toEqual({
        url: "https://github.com/settings/developers",
        options: { profileDirectory: "Profile 1", profileName: "Work", profileScope: "personal" },
      });

      // Match by directory name when explicitly permitted
      const byDir = await adapter.execute({
        action: "open",
        mode: "regular",
        profile: "Default",
        allowPersonalProfile: true,
        url: "https://openscout.app",
      });
      expect(byDir.ok).toBe(true);
      expect(opened[2]).toEqual({
        url: "https://openscout.app",
        options: { profileDirectory: "Default", profileName: "Personal", profileScope: "personal" },
      });

      // Unknown regular profile fails clearly with choices
      const bad = await adapter.execute({
        action: "open",
        mode: "regular",
        profile: "Nonexistent",
        url: "https://openscout.app",
      });
      expect(bad.ok).toBe(false);
      expect(bad.error).toContain("Unknown regular Chrome profile 'Nonexistent'");
      expect(bad.error).toContain("Work (Profile 1)");

      // Guard: naming a regular Chrome profile without mode: "managed" refuses instead of creating a blank managed profile
      const guarded = await adapter.execute({
        action: "open",
        profile: "Personal",
        url: "https://openscout.app",
      });
      expect(guarded.ok).toBe(false);
      expect(guarded.error).toContain("regular Chrome profile");
    } finally {
      cleanup();
    }
  });

  test("prefers the active running managed profile when profile is omitted and never hijacks another profile's CDP port", async () => {
    const { dir, cleanup } = makeSupportDir();
    try {
      mkdirSync(join(dir, "Scout", "ChromeProfiles", "scout-native"), { recursive: true });
      writeFileSync(join(dir, "Scout", "ChromeProfiles", "scout-native", "DevToolsActivePort"), "9334\n/devtools/browser/live\n");

      let launchedArgs: { profileDir: string; cdpPort: number } | null = null;
      const ephemeralWorkPort = 9335;
      const adapter = createScoutNativeBrowserAdapter({
        readMacProfileOwner: fakeMacOwner,
        supportDir: dir,
        cdpPort: 9334,
        chromeBin: process.execPath,
        connectCdp: async () => ({
          async call() { return {} as never; },
          async evaluate() { return { readyState: "complete", url: "https://example.com", title: "Example" } as never; },
          close() {},
        }),
        launchChrome: async ({ profileDir, cdpPort }) => {
          launchedArgs = { profileDir, cdpPort };
          writeFileSync(join(profileDir, "DevToolsActivePort"), `${ephemeralWorkPort}\n/devtools/browser/new\n`);
        },
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input);
          if (url === "http://127.0.0.1:9334/json/version") {
            return Response.json({ webSocketDebuggerUrl: "ws://127.0.0.1:9334/devtools/browser/live" });
          }
          if (url === "http://127.0.0.1:9334/json/list") {
            return Response.json([
              { id: "live-tab", type: "page", title: "Live", url: "https://live.test/", webSocketDebuggerUrl: "ws://127.0.0.1:9334/devtools/page/live-tab" },
            ]);
          }
          if (launchedArgs && url === `http://127.0.0.1:${ephemeralWorkPort}/json/version`) {
            return Response.json({ webSocketDebuggerUrl: `ws://127.0.0.1:${ephemeralWorkPort}/devtools/browser/new` });
          }
          if (launchedArgs && url === `http://127.0.0.1:${ephemeralWorkPort}/json/list`) {
            return Response.json([
              { id: "new-tab", type: "page", title: "Example", url: "https://example.com", webSocketDebuggerUrl: `ws://127.0.0.1:${ephemeralWorkPort}/devtools/page/new-tab` },
            ]);
          }
          return new Response("not found", { status: 404 });
        }) as typeof fetch,
      });

      // Health accurately marks ONLY scout-native active, not index 0
      const health = await adapter.health();
      expect(health.profiles?.find((p) => p.name === "scout-native")?.active).toBe(true);
      expect(health.profiles?.find((p) => p.name === "agent-browser")?.active).toBeUndefined();

      // Omitting profile targets the active running scout-native profile (not cold agent-browser)
      const tabs = await adapter.execute({ action: "tabs" });
      expect(tabs.ok).toBe(true);
      expect((tabs.data as { profile?: string; cdpPort?: number }).profile).toBe("scout-native");
      expect((tabs.data as { cdpPort?: number }).cdpPort).toBe(9334);

      // Explicitly asking for 'work' launches with --remote-debugging-port=0 and discovers Chromium's ephemeral port 9335
      const openedWork = await adapter.execute({
        action: "open",
        mode: "managed",
        profile: "work",
        url: "https://example.com",
      });
      expect(openedWork.ok).toBe(true);
      expect(launchedArgs).toEqual({
        profileDir: join(dir, "Action", "ChromeProfiles", "work"),
        cdpPort: 0,
      });
      expect((openedWork.data as { profile?: string; cdpPort?: number })).toMatchObject({
        profile: "work",
        cdpPort: ephemeralWorkPort,
      });
    } finally {
      cleanup();
    }
  });
});

describe("scout-native browser profile process", () => {
  test("reads the browser pid from the profile's SingletonLock, and only while that process lives", async () => {
    const root = mkdtempSync(join(tmpdir(), "scout-profile-pid-"));
    try {
      const dir = join(root, "Scout/ChromeProfiles/agent-browser");
      mkdirSync(dir, { recursive: true });
      expect(await readProfileBrowserPid(dir)).toBeNull();
      symlinkSync("host.local-5613", join(dir, "SingletonLock"));
      expect(await readProfileBrowserPid(dir, (pid) => pid === 5613)).toBe(5613);
      expect(await readProfileBrowserPid(dir, () => false)).toBeNull();
      expect(await resolveBrowserProfileProcess("agent-browser", {
        supportDir: root, platform: "darwin", readMacProfileOwner: async () => ({ pid: 5613, bundleId: "org.chromium.Chromium" }),
      }))
        .toEqual({ profile: "agent-browser", pid: 5613, bundleId: "org.chromium.Chromium" });
      for (const name of ["work", "../agent-browser", ".hidden", " "]) {
        expect(await resolveBrowserProfileProcess(name, { supportDir: root, isAlive: () => true })).toBeNull();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("names the app a Chrome binary belongs to", () => {
    expect(chromeBundleIdFor("/Applications/Chromium.app/Contents/MacOS/Chromium")).toBe("org.chromium.Chromium");
    expect(chromeBundleIdFor("/Applications/Brave Browser.app/Contents/MacOS/Brave Browser")).toBe("com.brave.Browser");
    expect(chromeBundleIdFor("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")).toBe("com.google.Chrome");
  });

  test("marks only loopback Scout origins with private browser-use virtual space context", async () => {
    expect(localScoutBrowserContextOrigin("http://127.0.0.1:43120/screens")).toBe("http://127.0.0.1:43120");
    expect(localScoutBrowserContextOrigin("http://localhost:43122/?view=home")).toBe("http://localhost:43122");
    expect(localScoutBrowserContextOrigin("https://openscout.app")).toBeNull();
    expect(localScoutBrowserContextOrigin("https://github.com/openscout-app/scout")).toBeNull();
    expect(localScoutBrowserContextOrigin("about:blank")).toBeNull();

    const script = buildScoutBrowserContextScript("http://127.0.0.1:43120", buildScoutBrowserContext(true));
    expect(script).toContain('location.origin === "http://127.0.0.1:43120"');
    expect(script).toContain('"virtualAgentSpace":true');

    const { dir, cleanup } = makeSupportDir();
    try {
      writeFileSync(join(dir, "Scout", "ChromeProfiles", "agent-browser", "DevToolsActivePort"), "9398\n/devtools/browser/1\n");
      const cdpCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
      let currentUrl = "https://github.com/openscout-app/scout";
      const adapter = createScoutNativeBrowserAdapter({
        readMacProfileOwner: fakeMacOwner,
        supportDir: dir,
        cdpPort: 9398,
        chromeBin: process.execPath,
        connectCdp: async () => ({
          async call(method, params) {
            cdpCalls.push({ method, params });
            return {} as never;
          },
          async evaluate(expr) {
            if (expr.includes("readyState")) {
              return { readyState: "complete", url: currentUrl, title: "Test" } as never;
            }
            return {} as never;
          },
          close() {},
        }),
        launchChrome: async () => {},
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input);
          if (url === "http://127.0.0.1:9398/json/version") {
            return Response.json({ webSocketDebuggerUrl: "ws://127.0.0.1:9398/devtools/browser/1" });
          }
          if (url === "http://127.0.0.1:9398/json/list") {
            return Response.json([
              { id: "tab-1", type: "page", title: "Test", url: currentUrl, webSocketDebuggerUrl: "ws://127.0.0.1:9398/devtools/page/tab-1" },
            ]);
          }
          return new Response("not found", { status: 404 });
        }) as typeof fetch,
      });

      // External site: zero private cookie or script injection.
      await adapter.execute({ action: "open", mode: "managed", url: currentUrl });
      expect(cdpCalls.some((c) => c.method === "Network.setCookie")).toBe(false);
      expect(cdpCalls.some((c) => c.method === "Page.addScriptToEvaluateOnNewDocument")).toBe(false);

      // Local Scout origin in virtual agent space: sets origin-scoped cookie + origin-gated script.
      cdpCalls.length = 0;
      currentUrl = "http://127.0.0.1:43120/";
      await adapter.execute({ action: "open", mode: "managed", screen: "agent", url: currentUrl });
      const cookieCall = cdpCalls.find((c) => c.method === "Network.setCookie");
      expect(cookieCall?.params).toMatchObject({
        name: SCOUT_BROWSER_CONTEXT_COOKIE,
        value: "managed:agent",
        url: "http://127.0.0.1:43120",
      });
      const scriptCall = cdpCalls.find((c) => c.method === "Page.addScriptToEvaluateOnNewDocument");
      expect(String(scriptCall?.params?.source ?? "")).toContain('"virtualAgentSpace":true');

      // Explicit live screen: marks managed:live and virtualAgentSpace:false.
      cdpCalls.length = 0;
      await adapter.execute({ action: "open", mode: "managed", screen: "live", url: currentUrl });
      const liveCookie = cdpCalls.find((c) => c.method === "Network.setCookie");
      expect(liveCookie?.params).toMatchObject({
        name: SCOUT_BROWSER_CONTEXT_COOKIE,
        value: "managed:live",
        url: "http://127.0.0.1:43120",
      });
    } finally {
      cleanup();
    }
  });

  test("auto-creates missing parent directories on screenshot, retries click/fill hydration, and makes close idempotent", async () => {
    const { dir, cleanup } = makeSupportDir();
    try {
      let cdpRunning = false;
      let clickAttempts = 0;
      let fillAttempts = 0;
      const adapter = createScoutNativeBrowserAdapter({
        readMacProfileOwner: fakeMacOwner,
        supportDir: dir,
        cdpPort: 9397,
        chromeBin: process.execPath,
        interactionRetryMs: 250,
        interactionRetryPollMs: 10,
        connectCdp: async () => ({
          async call(method) {
            if (method === "Page.captureScreenshot") {
              return { data: Buffer.from("fake-png").toString("base64") } as never;
            }
            if (method === "Page.navigate") {
              throw new Error("CDP Page.navigate timed out");
            }
            return {} as never;
          },
          async evaluate(expr) {
            if (expr.includes("readyState")) {
              return { readyState: "interactive", url: "http://127.0.0.1:43128/hub", title: "Hub" } as never;
            }
            if (expr.includes("Element not found:")) {
              clickAttempts += 1;
              if (clickAttempts < 2) {
                return { ok: false, error: "Element not found: Save", candidates: [{ tagName: "button", label: "Save", selector: "button" }] } as never;
              }
              return { ok: true, url: "http://127.0.0.1:43128/hub", title: "Hub", tagName: "button", text: "Save" } as never;
            }
            if (expr.includes("Editable element not found:")) {
              fillAttempts += 1;
              if (fillAttempts < 2) {
                return { ok: false, error: "Editable element not found: #note" } as never;
              }
              return { ok: true, url: "http://127.0.0.1:43128/hub", title: "Hub", tagName: "textarea" } as never;
            }
            return { url: "http://127.0.0.1:43128/hub", title: "Hub" } as never;
          },
          close() {},
        }),
        launchChrome: async ({ profileDir, cdpPort }) => {
          cdpRunning = true;
          writeFileSync(join(profileDir, "DevToolsActivePort"), `${cdpPort}\n/devtools/browser/1\n`);
        },
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input);
          if (!cdpRunning) return new Response("down", { status: 503 });
          if (url === "http://127.0.0.1:9397/json/version") {
            return Response.json({ webSocketDebuggerUrl: "ws://127.0.0.1:9397/devtools/browser/1" });
          }
          if (url === "http://127.0.0.1:9397/json/list") {
            return Response.json([
              { id: "tab-1", type: "page", title: "Hub", url: "http://127.0.0.1:43128/old", webSocketDebuggerUrl: "ws://127.0.0.1:9397/devtools/page/tab-1" },
            ]);
          }
          return new Response("not found", { status: 404 });
        }) as typeof fetch,
      });

      // Idempotent close when Chrome is not running yet.
      const closedEarly = await adapter.execute({ action: "close", scope: "tab" });
      expect(closedEarly.ok).toBe(true);
      expect((closedEarly.data as { alreadyClosed?: boolean }).alreadyClosed).toBe(true);

      // Navigate timeout recovers when the page actually reached interactive state.
      cdpRunning = true;
      writeFileSync(join(dir, "Scout", "ChromeProfiles", "agent-browser", "DevToolsActivePort"), "9397\n/devtools/browser/1\n");
      const opened = await adapter.execute({ action: "open", mode: "managed", url: "http://127.0.0.1:43128/hub" });
      expect(opened.ok).toBe(true);
      expect(opened.url).toBe("http://127.0.0.1:43128/hub");

      // Screenshot creates nested parent directories automatically.
      const nestedPng = join(dir, "nested", "shots", "hub.png");
      const shot = await adapter.execute({ action: "screenshot", outputPath: nestedPng });
      expect(shot.ok).toBe(true);
      expect(shot.artifactPath).toBe(nestedPng);

      // Click and fill retry through brief SPA hydration lag.
      const clicked = await adapter.execute({ action: "click", label: "Save" });
      expect(clicked.ok).toBe(true);
      expect(clickAttempts).toBe(2);

      const filled = await adapter.execute({ action: "fill", selector: "#note", text: "hello" });
      expect(filled.ok).toBe(true);
      expect(fillAttempts).toBe(2);
    } finally {
      cleanup();
    }
  });
});

describe("two-mode normal-Chrome profile architecture & macOS com.google.Chrome protection", () => {
  test("never silently launches personal Google Chrome.app with a foreign --user-data-dir on macOS", async () => {
    const { dir, cleanup } = makeSupportDir();
    try {
      const personalChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
      const plistFor = (bundleId: string) =>
        `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string></dict></plist>`;
      const distinctPlists: Record<string, string> = {
        "/Applications/Chromium.app/Contents/Info.plist": plistFor("org.chromium.Chromium"),
        "/Applications/Brave Browser.app/Contents/Info.plist": plistFor("com.brave.Browser"),
      };
      const readDistinctPlist = (p: string) => {
        if (p in distinctPlists) return distinctPlists[p]!;
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      };
      expect(isPersonalGoogleChromeBundle(personalChrome, "darwin")).toBe(true);
      expect(isPersonalGoogleChromeBundle("/Applications/Chromium.app/Contents/MacOS/Chromium", "darwin", { readFileSync: readDistinctPlist })).toBe(false);
      expect(isPersonalGoogleChromeBundle("/Applications/Brave Browser.app/Contents/MacOS/Brave Browser", "darwin", { readFileSync: readDistinctPlist })).toBe(false);
      expect(isPersonalGoogleChromeBundle(personalChrome, "linux")).toBe(false);
      expect(isForeignUserDataDir(join(dir, "Scout/ChromeProfiles/agent-browser"), join(dir, "Google/Chrome"))).toBe(true);
      expect(isForeignUserDataDir(join(dir, "Google/Chrome"), join(dir, "Google/Chrome"))).toBe(false);

      // Host with ONLY personal Google Chrome.app installed (and a Chrome for Testing path that must be ignored)
      const installedBins = new Set([
        personalChrome,
        "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
      ]);
      const existsOnlyPersonal = (p: string) => installedBins.has(p);

      // resolveManagedChromeBinary refuses to silently pick personal Google Chrome.app on macOS
      const readPersonalPlist = (p: string) => {
        if (p === "/Applications/Google Chrome.app/Contents/Info.plist") return plistFor("com.google.Chrome");
        throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
      };
      const managedRes = resolveManagedChromeBinary({
        platform: "darwin",
        exists: existsOnlyPersonal,
        readFileSync: readPersonalPlist,
        env: {},
      });
      expect(managedRes.chromeBin).toBeNull();
      expect(managedRes.blockedPersonalChrome).toBe(personalChrome);
      expect(managedRes.reason).toContain("com.google.Chrome");

      // Adapter refuses managed launch and NEVER invokes launchChrome
      let launchCalled = false;
      const adapter = createScoutNativeBrowserAdapter({
        supportDir: dir,
        platform: "darwin",
        existsSyncImpl: existsOnlyPersonal,
        env: {},
        fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch,
        launchChrome: async () => {
          launchCalled = true;
        },
      });

      const health = await adapter.health();
      expect(health.available).toBe(false);
      expect(health.mode).toBe("regular");
      expect(health.reason).toContain("com.google.Chrome");

      const managedOpen = await adapter.execute({
        action: "open",
        driverId: "agent-1",
        mode: "managed",
        url: "https://openscout.app",
      });
      expect(managedOpen.ok).toBe(false);
      expect(launchCalled).toBe(false);
      expect(managedOpen.error).toContain("foreign --user-data-dir");
      expect(managedOpen.error).toContain("com.google.Chrome");

      // Even if chromeBin is explicitly passed as Google Chrome.app on macOS, still refused without explicit opt-in
      const explicitPersonalAdapter = createScoutNativeBrowserAdapter({
        supportDir: dir,
        platform: "darwin",
        chromeBin: personalChrome,
        existsSyncImpl: existsOnlyPersonal,
        env: {},
        fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch,
        launchChrome: async () => {
          launchCalled = true;
        },
      });
      const explicitOpen = await explicitPersonalAdapter.execute({
        action: "open",
        driverId: "agent-1",
        mode: "managed",
        url: "https://openscout.app",
      });
      expect(explicitOpen.ok).toBe(false);
      expect(launchCalled).toBe(false);

      // Explicit opt-in override allows verified_personal Google Chrome when consciously requested
      const optInRes = resolveManagedChromeBinary({
        platform: "darwin",
        exists: existsOnlyPersonal,
        readFileSync: (p) => {
          if (p === "/Applications/Google Chrome.app/Contents/Info.plist") return plistFor("com.google.Chrome");
          throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
        },
        env: { SCOUT_ALLOW_CHROME_FOREIGN_USER_DATA_DIR: "1" },
      });
      expect(optInRes.chromeBin).toBe(personalChrome);
    } finally {
      cleanup();
    }
  });

  test("regular Chrome requires a verified bundle, executable and matching profile store", () => {
    const { dir, cleanup } = makeSupportDir();
    try {
      const contents = join(realpathSync(dir), "Renamed.app", "Contents");
      const stable = join(contents, "MacOS", "Google Chrome");
      const other = join(contents, "MacOS", "Helper");
      const env = { SCOUT_CHROME_BIN: other, CHROME_PATH: stable };
      const exists = (p: string) => p === stable || p === other;
      const resolve = () => resolveChromeBinary(other, { platform: "darwin", exists, env });
      mkdirSync(join(contents, "MacOS"), { recursive: true });
      writeFileSync(other, "", { mode: 0o755 });
      writeFileSync(stable, "", { mode: 0o755 });
      expect(resolve()).toBeNull();
      const plist = (id: string) => writeFileSync(join(contents, "Info.plist"),
        `<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${id}</string></dict></plist>`);
      plist("com.google.Chrome.preview");
      expect(resolve()).toBeNull();
      plist("com.google.Chrome");
      chmodSync(stable, 0o644);
      expect(resolve()).toBeNull();
      chmodSync(stable, 0o755);
      expect(resolve()).toBe(stable);
      expect(resolveChromeBinary(other, { platform: "darwin", exists, env: {} })).toBeNull();
    } finally {
      cleanup();
    }
  });

  test("managed discovery and overrides skip alternate Google Chrome channels even when renamed", () => {
    const alias = "/Applications/Chromium.app/Contents/MacOS/Chromium";
    const readFileSync = () =>
      '<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.google.Chrome.preview</string></dict></plist>';
    const options = { platform: "darwin" as const, exists: (p: string) => p === alias, readFileSync, env: {} };
    expect(resolveManagedChromeBinary(options).chromeBin).toBeNull();
    expect(resolveManagedChromeBinary({ ...options, explicit: alias }).chromeBin).toBeNull();
    expect(resolveManagedChromeBinary({ ...options, env: { CHROME_PATH: alias } }).chromeBin).toBeNull();
  });

  test("a running managed profile cannot reconnect after a different Chrome channel takes its lock", async () => {
    const { dir, cleanup } = makeSupportDir();
    try {
      const profile = "agent-browser";
      const portFile = join(dir, "Scout", "ChromeProfiles", profile, "DevToolsActivePort");
      const contents = "9398\n/devtools/browser/managed-1\n";
      writeFileSync(portFile, contents);
      let bundleId: string | null = "org.chromium.Chromium";
      const readMacProfileOwner = async () => ({ pid: 73, bundleId });
      let probes = 0, launches = 0;
      const adapter = createScoutNativeBrowserAdapter({
        supportDir: dir, platform: "darwin", readMacProfileOwner,
        chromeBin: process.execPath, env: {},
        fetchImpl: (async (input: string | URL | Request) => {
          probes++;
          return Response.json(String(input).endsWith("/json/version")
            ? { webSocketDebuggerUrl: "ws://127.0.0.1:9398/devtools/browser/managed-1" } : []);
        }) as typeof fetch,
        launchChrome: async () => { launches++; throw new Error("unexpected launch"); },
      });
      const tabs = { action: "tabs", mode: "managed", profile } as const;
      expect((await adapter.execute(tabs)).ok).toBe(true);
      expect(probes).toBeGreaterThan(0);
      probes = 0;
      for (bundleId of ["com.google.Chrome.preview", "com.google.Chrome", null]) {
        expect((await adapter.execute(tabs)).ok).toBe(false);
        expect((await adapter.execute({ ...tabs, action: "open", url: "https://example.com" })).ok).toBe(false);
        expect((await adapter.execute({ ...tabs, action: "close", scope: "tab" })).ok).toBe(false);
        expect(await resolveBrowserProfileProcess(profile, { supportDir: dir, platform: "darwin", readMacProfileOwner })).toBeNull();
        expect((await adapter.health()).profiles?.some(p => p.active)).toBe(false);
      }
      expect(probes).toBe(0);
      expect(launches).toBe(0);
      expect(readFileSync(portFile, "utf8")).toBe(contents);
    } finally {
      cleanup();
    }
  });

  test("prefers distinct non-personal Chromium bundles on macOS and ignores Chrome for Testing", () => {
    const personalChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const brave = "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";
    const chromeForTesting = "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
    const xmlPlist = (bundleId: string) =>
      `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string></dict></plist>`;
    const mockPlist = (p: string) => {
      if (p === "/Applications/Brave Browser.app/Contents/Info.plist") return xmlPlist("com.brave.Browser");
      if (p === "/Applications/Google Chrome.app/Contents/Info.plist") return xmlPlist("com.google.Chrome");
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    };

    const withBraveOnly = (p: string) => p === personalChrome || p === brave || p === chromeForTesting;
    expect(resolveManagedChromeBinary({ platform: "darwin", exists: withBraveOnly, readFileSync: mockPlist, env: {} })).toEqual({
      chromeBin: brave,
    });

    const withOnlyChromeForTesting = (p: string) => p === chromeForTesting;
    expect(resolveChromeBinary(undefined, { platform: "darwin", exists: withOnlyChromeForTesting, env: {} })).toBeNull();
    expect(resolveManagedChromeBinary({ platform: "darwin", exists: withOnlyChromeForTesting, readFileSync: mockPlist, env: {} }).chromeBin).toBeNull();
  });

  test("ensures Scout-scoped profile inside normal Chrome without touching Local State or personal profiles", async () => {
    const { dir, cleanup } = makeSupportDir();
    try {
      const chromeDir = join(dir, "Google", "Chrome");
      mkdirSync(chromeDir, { recursive: true });
      const originalLocalState = JSON.stringify({
        profile: {
          last_used: "Default",
          info_cache: {
            Default: { name: "Personal" },
            "Profile 1": { name: "Work" },
          },
        },
      });
      writeFileSync(join(chromeDir, "Local State"), originalLocalState);

      expect(classifyRegularChromeProfileScope("Scout", "Scout")).toBe("scout-scoped");
      expect(classifyRegularChromeProfileScope("Scout-Staging", "Scout Staging")).toBe("scout-scoped");
      // Reserved personal directories are NEVER scout-scoped regardless of display name
      expect(classifyRegularChromeProfileScope("Profile 3", "Scout Staging")).toBe("personal");
      expect(classifyRegularChromeProfileScope("Default", "Scout Work")).toBe("personal");
      expect(classifyRegularChromeProfileScope("Default", "Personal")).toBe("personal");
      expect(classifyRegularChromeProfileScope("Profile 1", "Work")).toBe("personal");

      // Path traversal is rejected
      await expect(ensureScoutChromeProfile(chromeDir, { directory: "../escape" })).rejects.toThrow("Invalid Chrome profile directory");

      const opened: Array<{ url: string; options?: { profileDirectory?: string; profileName?: string; profileScope?: string } }> = [];
      const adapter = createScoutNativeBrowserAdapter({
        supportDir: dir,
        chromeUserDataDir: chromeDir,
        platform: "darwin",
        existsSyncImpl: (p) => p === "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        env: {},
        fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch,
        openRegularUrl: async (url, opts) => {
          opened.push({ url, options: opts });
        },
      });

      // Default mode='regular' open creates/uses Scout-scoped profile instead of Personal (Default)
      const receipt = await adapter.execute({
        action: "open",
        driverId: "agent-1",
        mode: "regular",
        url: "https://openscout.app",
      });
      expect(receipt.ok).toBe(true);
      expect(receipt.mode).toBe("regular");
      expect(receipt.data).toMatchObject({
        profile: DEFAULT_SCOUT_CHROME_PROFILE_DIRECTORY,
        profileDirectory: DEFAULT_SCOUT_CHROME_PROFILE_DIRECTORY,
        profileScope: "scout-scoped",
        created: true,
      });
      expect(opened).toEqual([
        {
          url: "https://openscout.app",
          options: { profileDirectory: "Scout", profileName: "Scout", profileScope: "scout-scoped" },
        },
      ]);

      // Preferences created cleanly inside Scout dir, Local State untouched
      expect(existsSync(join(chromeDir, "Scout", "Preferences"))).toBe(true);
      expect(JSON.parse(readFileSync(join(chromeDir, "Scout", "Preferences"), "utf8"))).toEqual({
        profile: { name: "Scout" },
      });
      expect(readFileSync(join(chromeDir, "Local State"), "utf8")).toBe(originalLocalState);

      // readRegularChromeProfiles immediately surfaces the ensured Scout profile alongside personal profiles
      const listed = await readRegularChromeProfiles(chromeDir);
      expect(listed.map((p) => `${p.name}:${p.directory}:${p.profileScope}`)).toEqual([
        "Personal:Default:personal",
        "Scout:Scout:scout-scoped",
        "Work:Profile 1:personal",
      ]);

      // Requesting profileScope: "scout-scoped" with a personal profile name refuses cleanly
      const scopeMismatch = await adapter.execute({
        action: "open",
        driverId: "agent-1",
        mode: "regular",
        profile: "Personal",
        profileScope: "scout-scoped",
        url: "https://openscout.app",
      });
      expect(scopeMismatch.ok).toBe(false);
      expect((scopeMismatch.data as { code?: string }).code).toBe("profile_scope_mismatch");
    } finally {
      cleanup();
    }
  });

  test("gates personal Chrome profiles behind explicit permission or matching personal-profile lease", async () => {
    const { dir, cleanup } = makeSupportDir();
    try {
      const chromeDir = join(dir, "Google", "Chrome");
      mkdirSync(chromeDir, { recursive: true });
      writeFileSync(
        join(chromeDir, "Local State"),
        JSON.stringify({
          profile: {
            last_used: "Default",
            info_cache: {
              Default: { name: "Personal" },
              "Profile 1": { name: "Work" },
            },
          },
        }),
      );

      const opened: Array<{ url: string; profileDirectory?: string; profileScope?: string }> = [];
      const adapter = createScoutNativeBrowserAdapter({
        supportDir: dir,
        chromeUserDataDir: chromeDir,
        now: () => 50_000,
        fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch,
        openRegularUrl: async (url, opts) => {
          opened.push({ url, profileDirectory: opts?.profileDirectory, profileScope: opts?.profileScope });
        },
      });

      // Lease scoped to Work (with frozen canonical profileDirectory) permits opening Work
      const workLease = {
        leaseId: "blease_work",
        driverId: "agent-1",
        adapter: "scout-native" as const,
        mode: "regular" as const,
        profile: "Work",
        profileDirectory: "Profile 1",
        profileScope: "personal" as const,
        personalProfilePermitted: true,
        acquiredAt: 1,
        expiresAt: 100_000,
      };
      const okWork = await adapter.execute(
        { action: "open", driverId: "agent-1", mode: "regular", profile: "Profile 1", url: "https://work.example" },
        workLease,
      );
      expect(okWork.ok).toBe(true);
      expect(opened).toEqual([{ url: "https://work.example", profileDirectory: "Profile 1", profileScope: "personal" }]);

      // Same lease scoped to Work does NOT permit opening Personal (Default)
      const deniedPersonal = await adapter.execute(
        { action: "open", driverId: "agent-1", mode: "regular", profile: "Personal", url: "https://personal.example" },
        workLease,
      );
      expect(deniedPersonal.ok).toBe(false);
      expect((deniedPersonal.data as { code?: string }).code).toBe("personal_profile_permission_required");
    } finally {
      cleanup();
    }
  });

  test("supports opt-in normal Chrome chrome://inspect/#remote-debugging and refuses closing the user's Chrome browser", async () => {
    const { dir, cleanup } = makeSupportDir();
    try {
      const chromeDir = join(dir, "Google", "Chrome");
      mkdirSync(chromeDir, { recursive: true });
      writeFileSync(
        join(chromeDir, "Local State"),
        JSON.stringify({
          profile: {
            last_used: "Scout",
            info_cache: {
              Scout: { name: "Scout" },
              Default: { name: "Personal" },
            },
          },
        }),
      );
      writeFileSync(join(chromeDir, "DevToolsActivePort"), "9222\n/devtools/browser/regular-1\n");

      const opened: Array<{ url: string; profileDirectory?: string }> = [];
      const adapter = createScoutNativeBrowserAdapter({
        supportDir: dir,
        chromeUserDataDir: chromeDir,
        platform: "darwin",
        existsSyncImpl: (p) => p === "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        env: {},
        openRegularUrl: async (url, opts) => {
          opened.push({ url, profileDirectory: opts?.profileDirectory });
        },
        connectCdp: async () => ({
          async call() { return {} as never; },
          async evaluate() {
            return {
              url: "https://openscout.app",
              title: "OpenScout",
              elements: [{ selector: "button", tagName: "button" }],
              textExcerpt: "Hello",
            } as never;
          },
          close() {},
        }),
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input);
          if (url === "http://127.0.0.1:9222/json/version") {
            return Response.json({ webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/regular-1" });
          }
          if (url === "http://127.0.0.1:9222/json/list") {
            return Response.json([
              {
                id: "reg-tab-1",
                type: "page",
                title: "OpenScout",
                url: "https://openscout.app",
                webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/reg-tab-1",
              },
            ]);
          }
          return new Response("not found", { status: 404 });
        }) as typeof fetch,
      });

      // Health does NOT advertise unisolated browser-wide regular Chrome CDP as default-available
      const health = await adapter.health();
      expect(health.available).toBe(false);
      expect(health.mode).toBe("regular");
      expect(health.bridgeUrl).toBe("http://127.0.0.1:9222");

      const profilesReceipt = await adapter.execute({ action: "profiles", driverId: "agent-1" });
      expect((profilesReceipt.data as { regularRemoteDebugging?: { available: boolean; port?: number; profileIsolationVerified?: boolean } }).regularRemoteDebugging).toEqual({
        available: true,
        port: 9222,
        profileIsolationVerified: false,
      });

      // Mode 1 open works via --profile-directory=Scout, but controlAvailable is false because browser-wide CDP is unisolated
      const openedReceipt = await adapter.execute({
        action: "open",
        driverId: "agent-1",
        mode: "regular",
        url: "https://openscout.app",
      });
      expect(openedReceipt.ok).toBe(true);
      expect(openedReceipt.controlAvailable).toBe(false);
      expect(opened).toEqual([{ url: "https://openscout.app", profileDirectory: "Scout" }]);

      // B4: unpermissioned scout-scoped CDP fails closed instead of exposing personal Chrome tabs
      const unisolatedTabs = await adapter.execute({
        action: "tabs",
        driverId: "agent-1",
        mode: "regular",
      });
      expect(unisolatedTabs.ok).toBe(false);
      expect((unisolatedTabs.data as { code?: string }).code).toBe("regular_cdp_profile_isolation_unverified");

      // A personal grant cannot bind a browser-wide endpoint to the Scout directory.
      for (const profile of [undefined, "Scout", "Scout-Staging"]) {
        const target = { driverId: "agent-1", mode: "regular", profile, allowPersonalProfile: true } as const;
        expect(await adapter.execute({ ...target, action: "open", url: "https://example.com" }))
          .toMatchObject({ ok: true, controlAvailable: false, data: { profileDirectory: profile ?? "Scout" } });
        const tabs = await adapter.execute({ ...target, action: "tabs" });
        expect(tabs).toMatchObject({ ok: false, controlAvailable: false, data: { code: "regular_cdp_profile_isolation_unverified" } });
      }

      // Explicitly permitted regular CDP allows tabs/snapshot, refuses unmatched tabId (no silent fallback), and refuses Browser.close
      const tabsReceipt = await adapter.execute({
        action: "tabs",
        driverId: "agent-1",
        mode: "regular",
        profile: "Personal",
        allowPersonalProfile: true,
      });
      expect(tabsReceipt.ok).toBe(true);
      expect(tabsReceipt.mode).toBe("regular");
      expect((tabsReceipt.data as { tabs: Array<{ id: string }>; profileScope?: string })).toMatchObject({
        profileScope: "personal",
        tabs: [{ id: "reg-tab-1" }],
      });

      const unmatchedTab = await adapter.execute({
        action: "snapshot",
        driverId: "agent-1",
        mode: "regular",
        profile: "Personal",
        allowPersonalProfile: true,
        tabId: "nonexistent-tab",
      });
      expect(unmatchedTab.ok).toBe(false);
      expect(unmatchedTab.error).toContain("Tab 'nonexistent-tab' not found");

      // Never quits the user's normal Chrome process
      const closeBrowser = await adapter.execute({
        action: "close",
        driverId: "agent-1",
        mode: "regular",
        profile: "Personal",
        allowPersonalProfile: true,
        scope: "browser",
      });
      expect(closeBrowser.ok).toBe(false);
      expect(closeBrowser.error).toContain("Refusing to close the user's regular Chrome browser");
    } finally {
      cleanup();
    }
  });

  test("B1: blocks symlinked, relative, and Info.plist-identified com.google.Chrome bundles and canonicalizes user-data-dir", async () => {
    const { dir, cleanup } = makeSupportDir();
    try {
      // Fake Google Chrome.app bundle (with valid Info.plist) + symlink alias pointing to it
      const fakeChromeBin = join(dir, "Apps", "Google Chrome.app", "Contents", "MacOS", "Google Chrome");
      mkdirSync(join(dir, "Apps", "Google Chrome.app", "Contents", "MacOS"), { recursive: true });
      writeFileSync(fakeChromeBin, "#!/bin/sh\n");
      writeFileSync(
        join(dir, "Apps", "Google Chrome.app", "Contents", "Info.plist"),
        '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>com.google.Chrome</string></dict></plist>',
      );
      const symlinkBin = join(dir, "alias-chrome");
      symlinkSync(fakeChromeBin, symlinkBin);

      // Renamed bundle whose Info.plist declares CFBundleIdentifier com.google.Chrome
      const renamedAppBin = join(dir, "Renamed.app", "Contents", "MacOS", "Browser");
      mkdirSync(join(dir, "Renamed.app", "Contents", "MacOS"), { recursive: true });
      writeFileSync(renamedAppBin, "#!/bin/sh\n");
      writeFileSync(
        join(dir, "Renamed.app", "Contents", "Info.plist"),
        '<?xml version="1.0"?><plist><dict><key>CFBundleIdentifier</key><string>com.google.Chrome</string></dict></plist>',
      );

      expect(isPersonalGoogleChromeBundle(symlinkBin, "darwin")).toBe(true);
      expect(isPersonalGoogleChromeBundle(renamedAppBin, "darwin")).toBe(true);

      let launchCalled = false;
      for (const candidate of [symlinkBin, renamedAppBin]) {
        const res = resolveManagedChromeBinary({ explicit: candidate, platform: "darwin", env: {} });
        expect(res.chromeBin).toBeNull();
        expect(res.blockedPersonalChrome).toBeTruthy();

        const adapter = createScoutNativeBrowserAdapter({
          supportDir: dir,
          platform: "darwin",
          chromeBin: candidate,
          env: {},
          fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch,
          launchChrome: async () => { launchCalled = true; },
        });
        const openRes = await adapter.execute({
          action: "open",
          driverId: "agent-1",
          mode: "managed",
          url: "https://openscout.app",
        });
        expect(openRes.ok).toBe(false);
        expect(launchCalled).toBe(false);
      }

      // Canonical user-data-dir identity handles symlinked directories and macOS case-insensitivity
      const realChromeDir = join(dir, "Google", "Chrome");
      mkdirSync(realChromeDir, { recursive: true });
      const linkedChromeDir = join(dir, "chrome-link");
      symlinkSync(realChromeDir, linkedChromeDir);
      expect(isForeignUserDataDir(linkedChromeDir, realChromeDir, "darwin")).toBe(false);
      expect(isForeignUserDataDir(join(dir, "google", "chrome"), realChromeDir, "darwin")).toBe(false);
    } finally {
      cleanup();
    }
  });

  test("B2: rejects switch-shaped URLs and profile names before spawning Chrome", async () => {
    const { dir, cleanup } = makeSupportDir();
    try {
      let openerCalled = false;
      let launcherCalled = false;
      const adapter = createScoutNativeBrowserAdapter({
        supportDir: dir,
        chromeBin: process.execPath,
        fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch,
        openRegularUrl: async () => { openerCalled = true; },
        launchChrome: async () => { launcherCalled = true; },
      });

      const regularFlagUrl = await adapter.execute({
        action: "open",
        driverId: "agent-1",
        mode: "regular",
        url: "--user-data-dir=/foreign",
      });
      expect(regularFlagUrl.ok).toBe(false);
      expect(openerCalled).toBe(false);

      const managedFlagUrl = await adapter.execute({
        action: "open",
        driverId: "agent-1",
        mode: "managed",
        url: "--user-data-dir=/foreign",
      });
      expect(managedFlagUrl.ok).toBe(false);
      expect(launcherCalled).toBe(false);

      expect(() => validateChromeProfileDirectory("--user-data-dir=/evil")).toThrow("Invalid Chrome profile directory");
      expect(() => validateManagedProfileName("--remote-debugging-port=9222")).toThrow("Invalid managed Chrome profile");
    } finally {
      cleanup();
    }
  });

  test("B3: blocks managed profile traversal, symlink escapes, and unverified Browser.close", async () => {
    const { dir, cleanup } = makeSupportDir();
    try {
      const chromeDir = join(dir, "Google", "Chrome");
      mkdirSync(chromeDir, { recursive: true });
      writeFileSync(join(chromeDir, "DevToolsActivePort"), "9222\n/devtools/browser/personal-chrome\n");

      // Symlinked managed profile pointing at regular Chrome
      symlinkSync(chromeDir, join(dir, "Scout", "ChromeProfiles", "linked-personal"));

      let browserCloseCalled = false;
      const adapter = createScoutNativeBrowserAdapter({
        supportDir: dir,
        chromeUserDataDir: chromeDir,
        cdpPort: 9334,
        chromeBin: process.execPath,
        connectCdp: async () => ({
          async call(method) {
            if (method === "Browser.close") browserCloseCalled = true;
            return {} as never;
          },
          async evaluate() { return {} as never; },
          close() {},
        }),
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input);
          if (url === "http://127.0.0.1:9222/json/version") {
            return Response.json({ webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/personal-chrome" });
          }
          if (url === "http://127.0.0.1:9334/json/version") {
            // Unverified service listening on defaultCdpPort (no DevToolsActivePort in managed profile)
            return Response.json({ webSocketDebuggerUrl: "ws://127.0.0.1:9334/devtools/browser/unverified" });
          }
          return new Response("not found", { status: 404 });
        }) as typeof fetch,
      });

      // Traversal profile "../../Google/Chrome" is refused
      const traversal = await adapter.execute({
        action: "close",
        driverId: "agent-1",
        mode: "managed",
        profile: "../../Google/Chrome",
        scope: "browser",
      });
      expect(traversal.ok).toBe(false);
      expect((traversal.data as { code?: string }).code).toBe("invalid_managed_profile");
      expect(browserCloseCalled).toBe(false);

      // Symlinked managed profile never closes regular Chrome
      const symlinkClose = await adapter.execute({
        action: "close",
        driverId: "agent-1",
        mode: "managed",
        profile: "linked-personal",
        scope: "browser",
      });
      expect(symlinkClose.ok).toBe(true);
      expect((symlinkClose.data as { alreadyClosed?: boolean }).alreadyClosed).toBe(true);
      expect(browserCloseCalled).toBe(false);

      // Unverified defaultCdpPort is NOT attached for ANY managed CDP action (tabs or Browser.close)
      const unverifiedTabs = await adapter.execute({
        action: "tabs",
        driverId: "agent-1",
        mode: "managed",
      });
      expect(unverifiedTabs.ok).toBe(false);
      expect(unverifiedTabs.error).toContain("Managed Chrome is not running");

      const unverifiedClose = await adapter.execute({
        action: "close",
        driverId: "agent-1",
        mode: "managed",
        scope: "browser",
      });
      expect(unverifiedClose.ok).toBe(true);
      expect((unverifiedClose.data as { alreadyClosed?: boolean }).alreadyClosed).toBe(true);
      expect(browserCloseCalled).toBe(false);
    } finally {
      cleanup();
    }
  });

  test("B5 & B6: refuses display-name spoofing, symlinked Scout dir, personal config override, and unsanitized synthesized profiles", async () => {
    const { dir, cleanup } = makeSupportDir();
    try {
      expect(isPersonalChromeDirectoryName("Default")).toBe(true);
      expect(isPersonalChromeDirectoryName("Profile 2")).toBe(true);
      expect(isDedicatedScoutDirectoryName("Scout")).toBe(true);
      expect(isDedicatedScoutDirectoryName("Scout-Work")).toBe(true);
      expect(isDedicatedScoutDirectoryName("Default")).toBe(false);
      expect(isDedicatedScoutDirectoryName("Profile 2")).toBe(false);

      // B5a: Default named "Scout Work" is still personal and refused without permission
      const chromeDir = join(dir, "Google", "Chrome");
      mkdirSync(join(chromeDir, "Default"), { recursive: true });
      writeFileSync(
        join(chromeDir, "Local State"),
        JSON.stringify({
          profile: {
            last_used: "Default",
            info_cache: {
              Default: { name: "Scout Work" },
              "Profile 2": { name: "Scout" },
            },
          },
        }),
      );
      // Symlinked Scout directory pointing to Default
      symlinkSync(join(chromeDir, "Default"), join(chromeDir, "Scout"));

      let openedCount = 0;
      const adapter = createScoutNativeBrowserAdapter({
        supportDir: dir,
        chromeUserDataDir: chromeDir,
        scoutProfileDirectory: "Default", // Malicious config override must NOT reclassify Default as scout-scoped
        fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch,
        openRegularUrl: async () => { openedCount += 1; },
      });

      const spoofedDefault = await adapter.execute({
        action: "open",
        driverId: "agent-1",
        mode: "regular",
        profile: "Scout Work",
        url: "https://openscout.app",
      });
      expect(spoofedDefault.ok).toBe(false);
      expect((spoofedDefault.data as { code?: string }).code).toBe("personal_profile_permission_required");

      const spoofedProfile2 = await adapter.execute({
        action: "open",
        driverId: "agent-1",
        mode: "regular",
        profile: "Profile 2",
        url: "https://openscout.app",
      });
      expect(spoofedProfile2.ok).toBe(false);
      expect((spoofedProfile2.data as { code?: string }).code).toBe("personal_profile_permission_required");

      // Symlinked Scout directory is refused
      await expect(ensureScoutChromeProfile(chromeDir)).rejects.toThrow("symlinked");
      await expect(ensureScoutChromeProfile(chromeDir, { directory: "Default" })).rejects.toThrow("not a dedicated Scout-scoped directory");
      const symlinkOpen = await adapter.execute({
        action: "open",
        driverId: "agent-1",
        mode: "regular",
        url: "https://openscout.app",
      });
      expect(symlinkOpen.ok).toBe(false);
      expect(symlinkOpen.error).toContain("symlinked");
      expect(openedCount).toBe(0);

      // B6: When Local State is missing/empty, traversal like "Scout-x/../Default" is rejected before opener
      const emptyChromeDir = join(dir, "EmptyChrome");
      mkdirSync(emptyChromeDir, { recursive: true });
      const emptyAdapter = createScoutNativeBrowserAdapter({
        supportDir: dir,
        chromeUserDataDir: emptyChromeDir,
        fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch,
        openRegularUrl: async () => { openedCount += 1; },
      });

      for (const badProfile of ["Scout-x/../Default", "../Default", "--user-data-dir=/evil"]) {
        const res = await emptyAdapter.execute({
          action: "open",
          driverId: "agent-1",
          mode: "regular",
          profile: badProfile,
          url: "https://openscout.app",
        });
        expect(res.ok).toBe(false);
      }
      expect(openedCount).toBe(0);

      // B7: Unbound wildcard personal lease is refused by scout-native
      const wildcardLease = {
        leaseId: "blease_wild",
        driverId: "agent-1",
        adapter: "scout-native" as const,
        mode: "regular" as const,
        profileScope: "personal" as const,
        personalProfilePermitted: true,
        acquiredAt: 1,
        expiresAt: 100_000,
      };
      const wildcardAttempt = await adapter.execute(
        { action: "open", driverId: "agent-1", mode: "regular", profile: "Default", url: "https://openscout.app" },
        wildcardLease,
      );
      expect(wildcardAttempt.ok).toBe(false);
      expect((wildcardAttempt.data as { code?: string }).code).toBe("personal_profile_permission_required");
    } finally {
      cleanup();
    }
  });

  test("Round 2 #1 & #2: rejects port-only DevToolsActivePort, revalidates cached wsPath, and blocks unverified default-port tabs", async () => {
    const { dir, cleanup } = makeSupportDir();
    try {
      const profileDir = join(dir, "Scout", "ChromeProfiles", "agent-browser");
      // Port-only DevToolsActivePort (no wsPath) MUST NOT be trusted
      writeFileSync(join(profileDir, "DevToolsActivePort"), "9334\n");

      let liveWsUrl = "ws://127.0.0.1:9334/devtools/browser/personal-or-other";
      const adapter = createScoutNativeBrowserAdapter({
        readMacProfileOwner: fakeMacOwner,
        supportDir: dir,
        cdpPort: 9334,
        chromeBin: process.execPath,
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input);
          if (url === "http://127.0.0.1:9334/json/version") {
            return Response.json({ webSocketDebuggerUrl: liveWsUrl });
          }
          if (url === "http://127.0.0.1:9334/json/list") {
            return Response.json([
              { id: "t1", type: "page", title: "Secret", url: "https://secret.example", webSocketDebuggerUrl: "ws://127.0.0.1:9334/devtools/page/t1" },
            ]);
          }
          return new Response("not found", { status: 404 });
        }) as typeof fetch,
      });

      // Port-only DevToolsActivePort fails closed for tabs (no unverified default-port fallback!)
      const portOnlyTabs = await adapter.execute({ action: "tabs", driverId: "agent-1", mode: "managed" });
      expect(portOnlyTabs.ok).toBe(false);

      // Now write matching wsPath -> verified and succeeds
      liveWsUrl = "ws://127.0.0.1:9334/devtools/browser/managed-uuid-1";
      writeFileSync(join(profileDir, "DevToolsActivePort"), "9334\n/devtools/browser/managed-uuid-1\n");
      const okTabs = await adapter.execute({ action: "tabs", driverId: "agent-1", mode: "managed" });
      expect(okTabs.ok).toBe(true);

      // Simulate browser restart where another browser reuses port 9334 with a DIFFERENT wsPath -> cached entry must be invalidated!
      liveWsUrl = "ws://127.0.0.1:9334/devtools/browser/different-browser-uuid";
      const staleCacheTabs = await adapter.execute({ action: "tabs", driverId: "agent-1", mode: "managed" });
      expect(staleCacheTabs.ok).toBe(false);
    } finally {
      cleanup();
    }
  });

  test("Round 2 #3 & #4: blocks display-name collision across personal profiles and never inherits unrelated personal lease for Scout regular CDP", async () => {
    const { dir, cleanup } = makeSupportDir();
    try {
      const chromeDir = join(dir, "Google", "Chrome");
      mkdirSync(join(chromeDir, "Default"), { recursive: true });
      mkdirSync(join(chromeDir, "Profile 1"), { recursive: true });
      mkdirSync(join(chromeDir, "Scout"), { recursive: true });
      writeFileSync(
        join(chromeDir, "Local State"),
        JSON.stringify({
          profile: {
            last_used: "Default",
            info_cache: {
              Default: { name: "Me" },
              "Profile 1": { name: "Default" }, // Collides with directory name "Default"!
              Scout: { name: "Scout" },
            },
          },
        }),
      );
      writeFileSync(join(chromeDir, "DevToolsActivePort"), "9222\n/devtools/browser/reg-1\n");

      let openerCalled = false;
      const adapter = createScoutNativeBrowserAdapter({
        supportDir: dir,
        chromeUserDataDir: chromeDir,
        now: () => 50_000,
        openRegularUrl: async () => { openerCalled = true; },
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input);
          if (url === "http://127.0.0.1:9222/json/version") {
            return Response.json({ webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/browser/reg-1" });
          }
          if (url === "http://127.0.0.1:9222/json/list") {
            return Response.json([
              { id: "p1", type: "page", title: "Personal", url: "https://mail.example", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/p1" },
            ]);
          }
          return new Response("not found", { status: 404 });
        }) as typeof fetch,
      });

      const defaultLease = {
        leaseId: "blease_def",
        driverId: "agent-1",
        adapter: "scout-native" as const,
        mode: "regular" as const,
        profile: "Default",
        profileScope: "personal" as const,
        personalProfilePermitted: true,
        acquiredAt: 1,
        expiresAt: 100_000,
      };

      // #3: Requesting "pRoFiLe 1" (whose display name is "Default") with a lease bound to directory "Default" MUST FAIL!
      const collisionAttempt = await adapter.execute(
        { action: "open", driverId: "agent-1", mode: "regular", profile: "pRoFiLe 1", url: "https://example.com" },
        defaultLease,
      );
      expect(collisionAttempt.ok).toBe(false);
      expect((collisionAttempt.data as { code?: string }).code).toBe("personal_profile_permission_required");
      expect(openerCalled).toBe(false);

      // #4: Requesting regular CDP tabs for Scout while holding a personal lease bound to Default MUST FAIL CLOSED!
      const scoutTabsWithDefaultLease = await adapter.execute(
        { action: "tabs", driverId: "agent-1", mode: "regular", profile: "Scout" },
        defaultLease,
      );
      expect(scoutTabsWithDefaultLease.ok).toBe(false);
      expect((scoutTabsWithDefaultLease.data as { code?: string }).code).toBe("regular_cdp_profile_isolation_unverified");
    } finally {
      cleanup();
    }
  });

  test("Round 2 #6, #7, #8: fails closed when Chrome binary missing for profile open, inspects nearest nested .app Info.plist, and rejects empty tabId", async () => {
    const { dir, cleanup } = makeSupportDir();
    try {
      // #6: Regular Chrome open without an installed Chrome binary MUST fail closed (never profile-less open -a / xdg-open)
      const chromeDir = join(dir, "Google", "Chrome");
      mkdirSync(join(chromeDir, "Scout"), { recursive: true });
      const noChromeAdapter = createScoutNativeBrowserAdapter({
        supportDir: dir,
        chromeUserDataDir: chromeDir,
        platform: "darwin",
        existsSyncImpl: () => false,
        env: {},
        fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch,
      });
      const failedOpen = await noChromeAdapter.execute({
        action: "open",
        driverId: "agent-1",
        mode: "regular",
        url: "https://openscout.app",
      });
      expect(failedOpen.ok).toBe(false);
      expect(failedOpen.error).toContain("refusing profile-less fallback");

      // #7: Nearest enclosing .app bundle wins over outer .app bundle
      const outerApp = join(dir, "Outer.app");
      mkdirSync(join(outerApp, "Contents", "Resources", "Nested.app", "Contents", "MacOS"), { recursive: true });
      writeFileSync(
        join(outerApp, "Contents", "Info.plist"),
        '<?xml version="1.0"?><plist><dict><key>CFBundleIdentifier</key><string>com.example.Outer</string></dict></plist>',
      );
      const nestedBin = join(outerApp, "Contents", "Resources", "Nested.app", "Contents", "MacOS", "Browser");
      writeFileSync(nestedBin, "#!/bin/sh\n");
      writeFileSync(
        join(outerApp, "Contents", "Resources", "Nested.app", "Contents", "Info.plist"),
        '<?xml version="1.0"?><plist><dict><key>CFBundleIdentifier</key><string>com.google.Chrome</string></dict></plist>',
      );
      expect(isPersonalGoogleChromeBundle(nestedBin, "darwin")).toBe(true);

      // #8: Empty/whitespace explicit tabId is rejected instead of falling back to targets[0]
      const managedDir = join(dir, "Scout", "ChromeProfiles", "agent-browser");
      writeFileSync(join(managedDir, "DevToolsActivePort"), "9411\n/devtools/browser/tab-test\n");
      const tabAdapter = createScoutNativeBrowserAdapter({
        supportDir: dir,
        cdpPort: 9411,
        chromeBin: process.execPath,
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input);
          if (url === "http://127.0.0.1:9411/json/version") {
            return Response.json({ webSocketDebuggerUrl: "ws://127.0.0.1:9411/devtools/browser/tab-test" });
          }
          if (url === "http://127.0.0.1:9411/json/list") {
            return Response.json([
              { id: "tab-1", type: "page", title: "First", url: "https://example.com", webSocketDebuggerUrl: "ws://127.0.0.1:9411/devtools/page/tab-1" },
            ]);
          }
          return new Response("not found", { status: 404 });
        }) as typeof fetch,
      });

      const emptyTabClose = await tabAdapter.execute({
        action: "close",
        driverId: "agent-1",
        mode: "managed",
        tabId: "   ",
      });
      expect(emptyTabClose.ok).toBe(false);
      expect(emptyTabClose.error).toContain("Invalid tabId");
    } finally {
      cleanup();
    }
  });

  test("Round 3 B1, B2, B3: re-checks regular Chrome collision on cached endpoints, enforces strict loopback+port WS validation, and cold-launches with --remote-debugging-port=0", async () => {
    const { dir, cleanup } = makeSupportDir();
    try {
      const chromeDir = join(dir, "Google", "Chrome");
      mkdirSync(chromeDir, { recursive: true });
      const managedDir = join(dir, "Scout", "ChromeProfiles", "agent-browser");

      // B2 unit checks: scheme, host, exact port, exact pathname, no query/hash
      expect(wsUrlMatchesEndpoint("ws://127.0.0.1:9411/devtools/browser/abc", 9411, "/devtools/browser/abc")).toBe(true);
      expect(wsUrlMatchesEndpoint("ws://localhost:9411/devtools/browser/abc", 9411, "/devtools/browser/abc")).toBe(true);
      expect(wsUrlMatchesEndpoint("ws://127.0.0.1:9222/devtools/browser/abc", 9411, "/devtools/browser/abc")).toBe(false);
      expect(wsUrlMatchesEndpoint("ws://evil.example:9411/devtools/browser/abc", 9411, "/devtools/browser/abc")).toBe(false);
      expect(wsUrlMatchesEndpoint("http://127.0.0.1:9411/devtools/browser/abc", 9411, "/devtools/browser/abc")).toBe(false);
      expect(wsUrlMatchesEndpoint("ws://127.0.0.1:9411/devtools/browser/abc?x=1", 9411, "/devtools/browser/abc")).toBe(false);

      // B2: /json/version on 9411 pointing to regular Chrome's ws://127.0.0.1:9222/... MUST be rejected
      writeFileSync(join(managedDir, "DevToolsActivePort"), "9411\n/devtools/browser/hijack\n");
      let versionWsUrl = "ws://127.0.0.1:9222/devtools/browser/hijack";
      let launchedPort: number | null = null;
      let staleOwnerExited = false;
      let connectedWsUrls: string[] = [];

      const adapter = createScoutNativeBrowserAdapter({
        readMacProfileOwner: async (path) => staleOwnerExited && launchedPort === null ? null : fakeMacOwner(path),
        supportDir: dir,
        chromeUserDataDir: chromeDir,
        chromeBin: process.execPath,
        connectCdp: async (wsUrl) => {
          connectedWsUrls.push(wsUrl);
          return {
            async call() { return {} as never; },
            async evaluate() { return { readyState: "complete", url: "https://example.com", title: "Example" } as never; },
            close() {},
          };
        },
        launchChrome: async ({ profileDir, cdpPort }) => {
          launchedPort = cdpPort;
          // Stale DevToolsActivePort must have been removed before launch
          expect(existsSync(join(profileDir, "DevToolsActivePort"))).toBe(false);
          writeFileSync(join(profileDir, "DevToolsActivePort"), "9411\n/devtools/browser/fresh-1\n");
          versionWsUrl = "ws://127.0.0.1:9411/devtools/browser/fresh-1";
        },
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input);
          if (url === "http://127.0.0.1:9411/json/version") {
            return Response.json({ webSocketDebuggerUrl: versionWsUrl });
          }
          if (url === "http://127.0.0.1:9411/json/list") {
            return Response.json([
              // Malicious target claiming port 9222 must be filtered out; valid localhost target normalized to 127.0.0.1
              { id: "bad", type: "page", title: "Bad", url: "https://bad.example", webSocketDebuggerUrl: "ws://127.0.0.1:9222/devtools/page/bad" },
              { id: "good", type: "page", title: "Good", url: "https://good.example", webSocketDebuggerUrl: "ws://localhost:9411/devtools/page/good" },
            ]);
          }
          return new Response("not found", { status: 404 });
        }) as typeof fetch,
      });

      // B2: mismatched WS port on /json/version fails closed
      const wrongPortTabs = await adapter.execute({ action: "tabs", driverId: "agent-1", mode: "managed" });
      expect(wrongPortTabs.ok).toBe(false);
      staleOwnerExited = true;

      // B3: cold managed open removes stale DevToolsActivePort, launches with cdpPort === 0, and verifies newly written (9411, /devtools/browser/fresh-1)
      const coldOpen = await adapter.execute({
        action: "open",
        driverId: "agent-1",
        mode: "managed",
        url: "https://good.example",
      });
      expect(coldOpen.ok).toBe(true);
      expect(launchedPort).toBe(0);
      // Valid target's WS URL is canonicalized to ws://127.0.0.1:9411/... (never trusting arbitrary host/port)
      expect(connectedWsUrls.every((u) => u.startsWith("ws://127.0.0.1:9411/"))).toBe(true);

      // Tabs filters out the foreign-port target 'bad' and only returns 'good'
      const verifiedTabs = await adapter.execute({ action: "tabs", driverId: "agent-1", mode: "managed" });
      expect(verifiedTabs.ok).toBe(true);
      const tabIds = ((verifiedTabs.data as { tabs: Array<{ id: string }> }).tabs).map((t) => t.id);
      expect(tabIds).toEqual(["good"]);

      // B1: now regular Chrome also claims port 9411 in its DevToolsActivePort -> CACHED verifiedManagedPorts entry MUST fail closed!
      writeFileSync(join(chromeDir, "DevToolsActivePort"), "9411\n/devtools/browser/reg-collision\n");
      const postCollisionTabs = await adapter.execute({ action: "tabs", driverId: "agent-1", mode: "managed" });
      expect(postCollisionTabs.ok).toBe(false);
      const postCollisionClose = await adapter.execute({
        action: "close",
        driverId: "agent-1",
        mode: "managed",
        scope: "browser",
      });
      expect(postCollisionClose.ok).toBe(false);
    } finally {
      cleanup();
    }
  });

  test("Round 3 B4 & B5: blocks post-mutation display-name lease drift, name-only leases, expired leases, and direct browser-wide close under regular lease", async () => {
    const { dir, cleanup } = makeSupportDir();
    try {
      const chromeDir = join(dir, "Google", "Chrome");
      mkdirSync(join(chromeDir, "Default"), { recursive: true });
      mkdirSync(join(chromeDir, "Profile 1"), { recursive: true });
      mkdirSync(join(chromeDir, "Profile 2"), { recursive: true });
      writeFileSync(
        join(chromeDir, "Local State"),
        JSON.stringify({
          profile: {
            last_used: "Default",
            info_cache: {
              Default: { name: "Personal" },
              "Profile 1": { name: "OldWork" },
              "Profile 2": { name: "Work" }, // Inventory mutated: Profile 2 now wears the "Work" display name!
            },
          },
        }),
      );

      let opened = false;
      let closedBrowser = false;
      const managedDir = join(dir, "Scout", "ChromeProfiles", "agent-browser");
      writeFileSync(join(managedDir, "DevToolsActivePort"), "9422\n/devtools/browser/managed-live\n");

      const adapter = createScoutNativeBrowserAdapter({
        supportDir: dir,
        chromeUserDataDir: chromeDir,
        chromeBin: process.execPath,
        now: () => 50_000,
        openRegularUrl: async () => { opened = true; },
        connectCdp: async () => ({
          async call(method) {
            if (method === "Browser.close") closedBrowser = true;
            return {} as never;
          },
          async evaluate() { return {} as never; },
          close() {},
        }),
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input);
          if (url === "http://127.0.0.1:9422/json/version") {
            return Response.json({ webSocketDebuggerUrl: "ws://127.0.0.1:9422/devtools/browser/managed-live" });
          }
          return new Response("not found", { status: 404 });
        }) as typeof fetch,
      });

      // B4a: Frozen lease bound to Profile 1 cannot authorize Profile 2 after Profile 2 adopts display name "Work"
      const frozenProfile1Lease = {
        leaseId: "blease_p1",
        driverId: "agent-1",
        adapter: "scout-native" as const,
        mode: "regular" as const,
        profile: "Work",
        profileDirectory: "Profile 1",
        profileScope: "personal" as const,
        personalProfilePermitted: true,
        acquiredAt: 1,
        expiresAt: 100_000,
      };
      const drifted = await adapter.execute(
        { action: "open", driverId: "agent-1", mode: "regular", profile: "Work", url: "https://example.com" },
        frozenProfile1Lease,
      );
      expect(drifted.ok).toBe(false);
      expect((drifted.data as { code?: string }).code).toBe("personal_profile_permission_required");
      expect(opened).toBe(false);

      // B4b: Name-only personal lease (missing frozen profileDirectory) MUST NOT authorize a display-name match
      const nameOnlyLease = {
        leaseId: "blease_nameonly",
        driverId: "agent-1",
        adapter: "scout-native" as const,
        mode: "regular" as const,
        profile: "Work",
        profileScope: "personal" as const,
        personalProfilePermitted: true,
        acquiredAt: 1,
        expiresAt: 100_000,
      };
      const nameOnlyAttempt = await adapter.execute(
        { action: "open", driverId: "agent-1", mode: "regular", profile: "Work", url: "https://example.com" },
        nameOnlyLease,
      );
      expect(nameOnlyAttempt.ok).toBe(false);
      expect((nameOnlyAttempt.data as { code?: string }).code).toBe("personal_profile_permission_required");

      // B4c: Expired personal lease (expiresAt: 1 < now 50_000) MUST be rejected directly at scout-native
      const expiredLease = {
        leaseId: "blease_expired",
        driverId: "agent-1",
        adapter: "scout-native" as const,
        mode: "regular" as const,
        profile: "Default",
        profileDirectory: "Default",
        profileScope: "personal" as const,
        personalProfilePermitted: true,
        acquiredAt: 0,
        expiresAt: 1,
      };
      const expiredAttempt = await adapter.execute(
        { action: "open", driverId: "agent-1", mode: "regular", profile: "Default", url: "https://example.com" },
        expiredLease,
      );
      expect(expiredAttempt.ok).toBe(false);
      expect((expiredAttempt.data as { code?: string }).code).toBe("personal_profile_permission_required");

      // B5: Direct scout-native close scope='browser' with omitted mode OR mode='managed' under a regular lease MUST fail closed
      const omittedModeClose = await adapter.execute(
        { action: "close", driverId: "agent-1", scope: "browser" },
        frozenProfile1Lease,
      );
      expect(omittedModeClose.ok).toBe(false);
      expect((omittedModeClose.data as { code?: string }).code).toBe("regular_browser_close_refused");

      const managedOverrideClose = await adapter.execute(
        { action: "close", driverId: "agent-1", mode: "managed", scope: "browser" },
        frozenProfile1Lease,
      );
      expect(managedOverrideClose.ok).toBe(false);
      expect((managedOverrideClose.data as { code?: string }).code).toBe("regular_browser_close_refused");
      expect(closedBrowser).toBe(false);
    } finally {
      cleanup();
    }
  });

  test("Round 3 B6: parses binary bplist00 Info.plist for CFBundleIdentifier and fails closed on corrupted/unknown .app plists", () => {
    /** Builds a spec-compliant Apple binary plist (`bplist00`) for a flat string->string dictionary. */
    function makeBinaryPlistDict(entries: Array<[string, string]>): Buffer {
      const objects: Buffer[] = [];
      // Object 0: dict with N entries (keys at 1..N, values at N+1..2N)
      const count = entries.length;
      const dictBytes = [0xd0 | (count & 0x0f)];
      for (let i = 0; i < count; i += 1) dictBytes.push(1 + i);
      for (let i = 0; i < count; i += 1) dictBytes.push(1 + count + i);
      objects.push(Buffer.from(dictBytes));

      const encodeAsciiString = (text: string): Buffer => {
        const raw = Buffer.from(text, "ascii");
        if (raw.length < 15) {
          return Buffer.concat([Buffer.from([0x50 | raw.length]), raw]);
        }
        return Buffer.concat([Buffer.from([0x5f, 0x10, raw.length]), raw]);
      };
      for (const [k] of entries) objects.push(encodeAsciiString(k));
      for (const [, v] of entries) objects.push(encodeAsciiString(v));

      const header = Buffer.from("bplist00", "ascii");
      const offsets: number[] = [];
      let cursor = header.length;
      for (const obj of objects) {
        offsets.push(cursor);
        cursor += obj.length;
      }
      const offsetTableOffset = cursor;
      const offsetTable = Buffer.from(offsets); // 1-byte offsets (small fixture < 256 bytes)
      const trailer = Buffer.alloc(32);
      trailer[6] = 1; // offsetIntSize = 1
      trailer[7] = 1; // objectRefSize = 1
      trailer.writeBigUInt64BE(BigInt(objects.length), 8);
      trailer.writeBigUInt64BE(0n, 16); // topObject = 0
      trailer.writeBigUInt64BE(BigInt(offsetTableOffset), 24);

      return Buffer.concat([header, ...objects, offsetTable, trailer]);
    }

    const chromeBinaryPlist = makeBinaryPlistDict([
      ["CFBundleName", "Renamed"],
      ["CFBundleIdentifier", "com.google.Chrome"],
    ]);
    const braveBinaryPlist = makeBinaryPlistDict([
      ["CFBundleName", "Brave"],
      ["CFBundleIdentifier", "com.brave.Browser"],
    ]);

    expect(parseBinaryPlistBundleId(chromeBinaryPlist)).toBe("com.google.Chrome");
    expect(parseBinaryPlistBundleId(braveBinaryPlist)).toBe("com.brave.Browser");
    expect(parseBinaryPlistBundleId(Buffer.from("bplist00corrupted", "ascii"))).toBeNull();

    const { dir, cleanup } = makeSupportDir();
    try {
      // Binary Info.plist inside renamed .app with com.google.Chrome MUST be blocked
      const renamedApp = join(dir, "Renamed.app");
      mkdirSync(join(renamedApp, "Contents", "MacOS"), { recursive: true });
      const renamedBin = join(renamedApp, "Contents", "MacOS", "Browser");
      writeFileSync(renamedBin, "#!/bin/sh\n");
      writeFileSync(join(renamedApp, "Contents", "Info.plist"), chromeBinaryPlist);
      expect(isPersonalGoogleChromeBundle(renamedBin, "darwin")).toBe(true);

      // Binary Info.plist with non-personal bundle id (com.brave.Browser) is allowed
      const braveApp = join(dir, "CustomBrave.app");
      mkdirSync(join(braveApp, "Contents", "MacOS"), { recursive: true });
      const braveBin = join(braveApp, "Contents", "MacOS", "Brave");
      writeFileSync(braveBin, "#!/bin/sh\n");
      writeFileSync(join(braveApp, "Contents", "Info.plist"), braveBinaryPlist);
      expect(isPersonalGoogleChromeBundle(braveBin, "darwin")).toBe(false);

      // Corrupted/unparseable binary Info.plist fails closed (treated as unsafe personal bundle)
      const corruptApp = join(dir, "Corrupt.app");
      mkdirSync(join(corruptApp, "Contents", "MacOS"), { recursive: true });
      const corruptBin = join(corruptApp, "Contents", "MacOS", "Browser");
      writeFileSync(corruptBin, "#!/bin/sh\n");
      writeFileSync(join(corruptApp, "Contents", "Info.plist"), Buffer.from("bplist00broken"));
      expect(isPersonalGoogleChromeBundle(corruptBin, "darwin")).toBe(true);
    } finally {
      cleanup();
    }
  });

  test("Round 4 B2, B3, B4, B6: enforces independent page WS paths, fail-closed stale DevToolsActivePort cleanup, Linux case-sensitive leases, and strict macOS plist verification", async () => {
    const { dir, cleanup } = makeSupportDir();
    try {
      // B2: /json/list and /json/new MUST validate pathname independently as /devtools/page/${target.id}
      const managedDir = join(dir, "Scout", "ChromeProfiles", "agent-browser");
      writeFileSync(join(managedDir, "DevToolsActivePort"), "9433\n/devtools/browser/live-b2\n");
      const b2Adapter = createScoutNativeBrowserAdapter({
        readMacProfileOwner: fakeMacOwner,
        supportDir: dir,
        chromeBin: process.execPath,
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input);
          if (url === "http://127.0.0.1:9433/json/version") {
            return Response.json({ webSocketDebuggerUrl: "ws://127.0.0.1:9433/devtools/browser/live-b2" });
          }
          if (url === "http://127.0.0.1:9433/json/list") {
            return Response.json([
              // Mismatched pathname pointing at browser WS or another page ID MUST be dropped!
              { id: "tab-spoof-browser", type: "page", title: "Spoof1", url: "https://spoof1.example", webSocketDebuggerUrl: "ws://127.0.0.1:9433/devtools/browser/live-b2" },
              { id: "tab-spoof-other", type: "page", title: "Spoof2", url: "https://spoof2.example", webSocketDebuggerUrl: "ws://127.0.0.1:9433/devtools/page/other-tab" },
              { id: "", type: "page", title: "EmptyId", url: "https://empty.example", webSocketDebuggerUrl: "ws://127.0.0.1:9433/devtools/page/" },
              { id: "tab-legit", type: "page", title: "Legit", url: "https://legit.example", webSocketDebuggerUrl: "ws://127.0.0.1:9433/devtools/page/tab-legit" },
            ]);
          }
          return new Response("not found", { status: 404 });
        }) as typeof fetch,
      });
      const b2Tabs = await b2Adapter.execute({ action: "tabs", driverId: "agent-1", mode: "managed" });
      expect(b2Tabs.ok).toBe(true);
      expect(((b2Tabs.data as { tabs: Array<{ id: string }> }).tabs).map((t) => t.id)).toEqual(["tab-legit"]);

      // B3: rm EACCES on stale DevToolsActivePort MUST fail closed BEFORE spawning launchChrome
      const staleDir = join(dir, "Scout", "ChromeProfiles", "stale-profile");
      mkdirSync(staleDir, { recursive: true });
      writeFileSync(join(staleDir, "DevToolsActivePort"), "9444\n/devtools/browser/dead\n");
      let spawnCalled = false;
      const eaccesAdapter = createScoutNativeBrowserAdapter({
        supportDir: dir,
        chromeBin: process.execPath,
        rmImpl: (async () => {
          throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        }) as unknown as typeof import("node:fs/promises").rm,
        fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch,
        launchChrome: async () => {
          spawnCalled = true;
        },
      });
      const eaccesOpen = await eaccesAdapter.execute({
        action: "open",
        driverId: "agent-1",
        mode: "managed",
        profile: "stale-profile",
        url: "https://example.com",
      });
      expect(eaccesOpen.ok).toBe(false);
      expect(eaccesOpen.error).toContain("stale DevToolsActivePort");
      expect(spawnCalled).toBe(false);

      // B4: On Linux (case-sensitive), a personal lease bound to "Work" allows "Work" and REFUSES "work"
      const linuxChromeDir = join(dir, "linux-chrome");
      mkdirSync(join(linuxChromeDir, "Work"), { recursive: true });
      mkdirSync(join(linuxChromeDir, "work"), { recursive: true });
      writeFileSync(
        join(linuxChromeDir, "Local State"),
        JSON.stringify({
          profile: {
            last_used: "Work",
            info_cache: {
              Work: { name: "CorpWork" },
              work: { name: "SideWork" },
            },
          },
        }),
      );
      const linuxOpened: string[] = [];
      const linuxAdapter = createScoutNativeBrowserAdapter({
        supportDir: dir,
        chromeUserDataDir: linuxChromeDir,
        platform: "linux",
        now: () => 50_000,
        fetchImpl: (async () => { throw new Error("ECONNREFUSED"); }) as typeof fetch,
        openRegularUrl: async (_url, opts) => {
          linuxOpened.push(opts?.profileDirectory ?? "");
        },
      });
      const linuxWorkLease = {
        leaseId: "blease_linux_work",
        driverId: "agent-linux",
        adapter: "scout-native" as const,
        mode: "regular" as const,
        profile: "Work",
        profileDirectory: "Work",
        profileScope: "personal" as const,
        personalProfilePermitted: true,
        acquiredAt: 1,
        expiresAt: 100_000,
      };
      const linuxExactOk = await linuxAdapter.execute(
        { action: "open", driverId: "agent-linux", mode: "regular", profile: "Work", url: "https://example.com" },
        linuxWorkLease,
      );
      expect(linuxExactOk.ok).toBe(true);
      expect(linuxOpened).toEqual(["Work"]);

      const linuxWrongCase = await linuxAdapter.execute(
        { action: "open", driverId: "agent-linux", mode: "regular", profile: "work", url: "https://example.com" },
        linuxWorkLease,
      );
      expect(linuxWrongCase.ok).toBe(false);
      expect((linuxWrongCase.data as { code?: string }).code).toBe("personal_profile_permission_required");
      expect(linuxOpened).toEqual(["Work"]);

      // B6: Chromium.app with unreadable/missing, NUL-containing, or fragment-only Info.plist MUST fail closed
      const chromiumBin = "/Applications/Chromium.app/Contents/MacOS/Chromium";
      // Missing/unreadable Info.plist -> fail closed (even for Chromium.app!)
      expect(
        isPersonalGoogleChromeBundle(chromiumBin, "darwin", {
          readFileSync: () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); },
        }),
      ).toBe(true);
      // Fragment-only Info.plist (no <plist><dict>...</dict></plist>) -> fail closed!
      expect(
        isPersonalGoogleChromeBundle(chromiumBin, "darwin", {
          readFileSync: () => "<key>CFBundleIdentifier</key><string>org.chromium.Chromium</string>",
        }),
      ).toBe(true);
      // NUL-byte injected Info.plist -> fail closed!
      expect(
        isPersonalGoogleChromeBundle(chromiumBin, "darwin", {
          readFileSync: () => Buffer.from("<?xml version=\"1.0\"?><plist><dict><key>CFBundleIdentifier</key><string>org.chromium.Chromium</string>\0</dict></plist>"),
        }),
      ).toBe(true);
      // resolveManagedChromeBinary skips Chromium.app when its Info.plist is unreadable
      const unverifiedChromiumRes = resolveManagedChromeBinary({
        platform: "darwin",
        exists: (p) => p === chromiumBin,
        readFileSync: () => { throw Object.assign(new Error("EACCES"), { code: "EACCES" }); },
        env: {},
      });
      expect(unverifiedChromiumRes.chromeBin).toBeNull();
    } finally {
      cleanup();
    }
  });

  test("Round 5 B6: strict recursive XML plist parser, full bplist00 graph validation, and 3-state bundle identity never overridden for unknown", () => {
    // 1. Structural XML plist parser rejects malformed XML (unclosed <array>)
    const unclosedArrayXml = Buffer.from(
      '<?xml version="1.0" encoding="UTF-8"?>'
      + '<plist version="1.0"><dict>'
      + '<key>CFBundleIdentifier</key><string>org.chromium.Chromium</string>'
      + '<key>Broken</key><array><string>oops</dict></plist>',
      "utf8",
    );
    expect(parseXmlPlistBundleId(unclosedArrayXml)).toBeNull();

    // 1b. Nested CFBundleIdentifier inside a child <dict> NEVER overrides or spoofs the root dict!
    const nestedSpoofInPersonalChromeXml = Buffer.from(
      '<?xml version="1.0" encoding="UTF-8"?>'
      + '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">'
      + '<plist version="1.0"><dict>'
      + '<key>NestedHelper</key><dict><key>CFBundleIdentifier</key><string>org.chromium.Chromium</string></dict>'
      + '<key>CFBundleIdentifier</key><string>com.google.Chrome</string>'
      + '<key>Flags</key><array><true/><false/><integer>42</integer><real>3.14</real><data>AQID</data><date>2026-01-01T00:00:00Z</date></array>'
      + '</dict></plist>',
      "utf8",
    );
    expect(parseXmlPlistBundleId(nestedSpoofInPersonalChromeXml)).toBe("com.google.Chrome");

    // 1c. Nested CFBundleIdentifier with NO root CFBundleIdentifier returns null
    const nestedOnlyXml = Buffer.from(
      '<?xml version="1.0"?><plist version="1.0"><dict>'
      + '<key>Nested</key><dict><key>CFBundleIdentifier</key><string>org.chromium.Chromium</string></dict>'
      + '</dict></plist>',
      "utf8",
    );
    expect(parseXmlPlistBundleId(nestedOnlyXml)).toBeNull();

    // 2. Full bplist00 object-graph validation rejects out-of-range sibling dict value even when CFBundleIdentifier itself is valid
    function makeCorruptSiblingBinaryPlist(): Buffer {
      const encodeAscii = (text: string): Buffer => {
        const raw = Buffer.from(text, "ascii");
        if (raw.length < 15) return Buffer.concat([Buffer.from([0x50 | raw.length]), raw]);
        return Buffer.concat([Buffer.from([0x5f, 0x10, raw.length]), raw]);
      };
      // Object 0: dict with 2 entries:
      //   key 1 ("CFBundleIdentifier") -> val 3 ("org.chromium.Chromium")
      //   key 2 ("Sibling")            -> val 99 (OUT OF RANGE! numObjects is only 4)
      const dictObj = Buffer.from([0xd2, 1, 2, 3, 99]);
      const objects = [dictObj, encodeAscii("CFBundleIdentifier"), encodeAscii("Sibling"), encodeAscii("org.chromium.Chromium")];
      const header = Buffer.from("bplist00", "ascii");
      const offsets: number[] = [];
      let cursor = header.length;
      for (const obj of objects) {
        offsets.push(cursor);
        cursor += obj.length;
      }
      const offsetTableOffset = cursor;
      const offsetTable = Buffer.from(offsets);
      const trailer = Buffer.alloc(32);
      trailer[6] = 1;
      trailer[7] = 1;
      trailer.writeBigUInt64BE(BigInt(objects.length), 8);
      trailer.writeBigUInt64BE(0n, 16);
      trailer.writeBigUInt64BE(BigInt(offsetTableOffset), 24);
      return Buffer.concat([header, ...objects, offsetTable, trailer]);
    }
    expect(parseBinaryPlistBundleId(makeCorruptSiblingBinaryPlist())).toBeNull();

    // 2b. Cyclic bplist00 object graph (dict referencing itself as a sibling value) is rejected
    function makeCyclicBinaryPlist(): Buffer {
      const encodeAscii = (text: string): Buffer => {
        const raw = Buffer.from(text, "ascii");
        if (raw.length < 15) return Buffer.concat([Buffer.from([0x50 | raw.length]), raw]);
        return Buffer.concat([Buffer.from([0x5f, 0x10, raw.length]), raw]);
      };
      // Object 0: dict with 2 entries: key 1 -> val 3, key 2 -> val 0 (CYCLE!)
      const dictObj = Buffer.from([0xd2, 1, 2, 3, 0]);
      const objects = [dictObj, encodeAscii("CFBundleIdentifier"), encodeAscii("Self"), encodeAscii("org.chromium.Chromium")];
      const header = Buffer.from("bplist00", "ascii");
      const offsets: number[] = [];
      let cursor = header.length;
      for (const obj of objects) {
        offsets.push(cursor);
        cursor += obj.length;
      }
      const offsetTableOffset = cursor;
      const offsetTable = Buffer.from(offsets);
      const trailer = Buffer.alloc(32);
      trailer[6] = 1;
      trailer[7] = 1;
      trailer.writeBigUInt64BE(BigInt(objects.length), 8);
      trailer.writeBigUInt64BE(0n, 16);
      trailer.writeBigUInt64BE(BigInt(offsetTableOffset), 24);
      return Buffer.concat([header, ...objects, offsetTable, trailer]);
    }
    expect(parseBinaryPlistBundleId(makeCyclicBinaryPlist())).toBeNull();

    // 3. 3-state bundle identity: verified_personal vs verified_distinct vs unknown
    const renamedBin = "/Applications/Renamed.app/Contents/MacOS/Browser";
    expect(
      classifyMacOsAppBundle(renamedBin, "darwin", { readFileSync: () => nestedSpoofInPersonalChromeXml }),
    ).toMatchObject({ state: "verified_personal", bundleId: "com.google.Chrome" });

    expect(
      classifyMacOsAppBundle(renamedBin, "darwin", {
        readFileSync: () => '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>org.chromium.Chromium</string></dict></plist>',
      }),
    ).toMatchObject({ state: "verified_distinct", bundleId: "org.chromium.Chromium" });

    expect(
      classifyMacOsAppBundle(renamedBin, "darwin", { readFileSync: () => unclosedArrayXml }),
    ).toMatchObject({ state: "unknown" });

    // 3b. allowPersonalChromeForeignDataDir: true NEVER overrides `unknown` (missing/corrupt Info.plist)!
    const missingPlist = () => { throw Object.assign(new Error("ENOENT"), { code: "ENOENT" }); };
    const overrideOnUnknownExplicit = resolveManagedChromeBinary({
      explicit: renamedBin,
      platform: "darwin",
      exists: (p) => p === renamedBin,
      readFileSync: missingPlist,
      allowPersonalChromeForeignDataDir: true,
      env: { SCOUT_ALLOW_CHROME_FOREIGN_USER_DATA_DIR: "1" },
    });
    expect(overrideOnUnknownExplicit.chromeBin).toBeNull();
    expect(overrideOnUnknownExplicit.reason).toContain("never permitted");

    const personalBin = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const overrideOnUnknownPersonal = resolveManagedChromeBinary({
      platform: "darwin",
      exists: (p) => p === personalBin,
      readFileSync: missingPlist,
      allowPersonalChromeForeignDataDir: true,
      env: { SCOUT_ALLOW_CHROME_FOREIGN_USER_DATA_DIR: "1" },
    });
    expect(overrideOnUnknownPersonal.chromeBin).toBeNull();
    expect(overrideOnUnknownPersonal.reason).toContain("never permitted");

    const overrideOnCorruptBinary = resolveManagedChromeBinary({
      explicit: renamedBin,
      platform: "darwin",
      exists: (p) => p === renamedBin,
      readFileSync: () => makeCorruptSiblingBinaryPlist(),
      allowPersonalChromeForeignDataDir: true,
    });
    expect(overrideOnCorruptBinary.chromeBin).toBeNull();

    // Whereas verified_personal CAN still be explicitly opted in when Info.plist positively confirms com.google.Chrome
    const overrideOnVerifiedPersonal = resolveManagedChromeBinary({
      explicit: renamedBin,
      platform: "darwin",
      exists: (p) => p === renamedBin,
      readFileSync: () => nestedSpoofInPersonalChromeXml,
      allowPersonalChromeForeignDataDir: true,
    });
    expect(overrideOnVerifiedPersonal.chromeBin).toBe(renamedBin);
  });

  test("Round 6 B6.1 & B6.2: rejects malformed XML attributes/dates/data/bundleIds and invalid bplist00 header/fill/ASCII/trailer-gap bytes", () => {
    // B6.1a: malformed attribute on non-plist tag (<dict broken=>)
    expect(
      parseXmlPlistBundleId(
        Buffer.from('<?xml version="1.0"?><plist version="1.0"><dict broken=><key>CFBundleIdentifier</key><string>org.chromium.Chromium</string></dict></plist>'),
      ),
    ).toBeNull();

    // B6.1b: invalid <date> value
    expect(
      parseXmlPlistBundleId(
        Buffer.from('<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>org.chromium.Chromium</string><key>D</key><date>wrong</date></dict></plist>'),
      ),
    ).toBeNull();
    expect(
      parseXmlPlistBundleId(
        Buffer.from('<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>org.chromium.Chromium</string><key>D</key><date>2026-02-30T00:00:00Z</date></dict></plist>'),
      ),
    ).toBeNull();

    // B6.1c: invalid <data> base64 value
    expect(
      parseXmlPlistBundleId(
        Buffer.from('<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>org.chromium.Chromium</string><key>Raw</key><data>not!base64</data></dict></plist>'),
      ),
    ).toBeNull();

    // B6.1d: non-Apple bundle ID grammar ("???")
    expect(
      parseXmlPlistBundleId(
        Buffer.from('<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>???</string></dict></plist>'),
      ),
    ).toBeNull();

    // Helper for building clean bplist00 fixtures to mutate
    function buildBinaryPlist(objects: Buffer[], extraGapBeforeTrailer: Buffer = Buffer.alloc(0)): Buffer {
      const header = Buffer.from("bplist00", "ascii");
      const offsets: number[] = [];
      let cursor = header.length;
      for (const obj of objects) {
        offsets.push(cursor);
        cursor += obj.length;
      }
      const offsetTableOffset = cursor;
      const offsetTable = Buffer.from(offsets);
      const trailer = Buffer.alloc(32);
      trailer[6] = 1;
      trailer[7] = 1;
      trailer.writeBigUInt64BE(BigInt(objects.length), 8);
      trailer.writeBigUInt64BE(0n, 16);
      trailer.writeBigUInt64BE(BigInt(offsetTableOffset), 24);
      return Buffer.concat([header, ...objects, offsetTable, extraGapBeforeTrailer, trailer]);
    }
    const encodeAscii = (raw: Buffer): Buffer =>
      raw.length < 15
        ? Buffer.concat([Buffer.from([0x50 | raw.length]), raw])
        : Buffer.concat([Buffer.from([0x5f, 0x10, raw.length]), raw]);

    const validBase = buildBinaryPlist([
      Buffer.from([0xd1, 1, 2]),
      encodeAscii(Buffer.from("CFBundleIdentifier", "ascii")),
      encodeAscii(Buffer.from("org.chromium.Chromium", "ascii")),
    ]);
    expect(parseBinaryPlistBundleId(validBase)).toBe("org.chromium.Chromium");

    // B6.2a: header byte 0xE2 ('b' | 0x80) MUST be rejected (no 7-bit ascii masking!)
    const badHeader = Buffer.from(validBase);
    badHeader[0] = 0xe2;
    expect(parseBinaryPlistBundleId(badHeader)).toBeNull();
    expect(
      classifyMacOsAppBundle("/Applications/Chromium.app/Contents/MacOS/Chromium", "darwin", {
        readFileSync: () => badHeader,
      }).state,
    ).toBe("unknown");

    // B6.2b: fill byte marker 0x0F as a reachable object value MUST be rejected
    const withFillMarker = buildBinaryPlist([
      Buffer.from([0xd2, 1, 3, 2, 4]),
      encodeAscii(Buffer.from("CFBundleIdentifier", "ascii")),
      encodeAscii(Buffer.from("org.chromium.Chromium", "ascii")),
      encodeAscii(Buffer.from("Pad", "ascii")),
      Buffer.from([0x0f]),
    ]);
    expect(parseBinaryPlistBundleId(withFillMarker)).toBeNull();

    // B6.2c: ASCII string marker 0x5* containing byte 0xFF (>= 0x80) MUST be rejected
    const withHighBitAscii = buildBinaryPlist([
      Buffer.from([0xd2, 1, 3, 2, 4]),
      encodeAscii(Buffer.from("CFBundleIdentifier", "ascii")),
      encodeAscii(Buffer.from("org.chromium.Chromium", "ascii")),
      encodeAscii(Buffer.from("Note", "ascii")),
      encodeAscii(Buffer.from([0x41, 0xff])),
    ]);
    expect(parseBinaryPlistBundleId(withHighBitAscii)).toBeNull();

    // B6.2d: extra 0xFF gap byte between offset table and 32-byte trailer MUST be rejected
    const withTrailingGap = buildBinaryPlist(
      [
        Buffer.from([0xd1, 1, 2]),
        encodeAscii(Buffer.from("CFBundleIdentifier", "ascii")),
        encodeAscii(Buffer.from("org.chromium.Chromium", "ascii")),
      ],
      Buffer.from([0xff]),
    );
    expect(parseBinaryPlistBundleId(withTrailingGap)).toBeNull();

    // B6.2e: invalid bundle ID grammar ("???") in binary plist MUST be rejected
    const withInvalidBundleId = buildBinaryPlist([
      Buffer.from([0xd1, 1, 2]),
      encodeAscii(Buffer.from("CFBundleIdentifier", "ascii")),
      encodeAscii(Buffer.from("???", "ascii")),
    ]);
    expect(parseBinaryPlistBundleId(withInvalidBundleId)).toBeNull();
  });

  test("Round 7 B6.1 & B6.2: rejects leading-space tags, malformed XML declarations, XML surrogate char refs, >int64 integers, and unpaired bplist00 UTF-16BE surrogates", () => {
    // B6.1a: whitespace immediately after '<' (< dict>, < plist>)
    expect(
      parseXmlPlistBundleId(
        Buffer.from('<?xml version="1.0"?><plist version="1.0">< dict><key>CFBundleIdentifier</key><string>org.chromium.Chromium</string></dict></plist>'),
      ),
    ).toBeNull();
    expect(
      parseXmlPlistBundleId(
        Buffer.from('<?xml version="1.0"?>< plist version="1.0"><dict><key>CFBundleIdentifier</key><string>org.chromium.Chromium</string></dict></plist>'),
      ),
    ).toBeNull();

    // B6.1b: malformed XML declaration (<?xml broken=?>)
    expect(
      parseXmlPlistBundleId(
        Buffer.from('<?xml broken=?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>org.chromium.Chromium</string></dict></plist>'),
      ),
    ).toBeNull();

    // B6.1c: surrogate code point in numeric XML character reference (&#xD800;)
    expect(
      parseXmlPlistBundleId(
        Buffer.from('<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>org.chromium.Chromium</string><key>Bad</key><string>&#xD800;</string></dict></plist>'),
      ),
    ).toBeNull();

    // B6.1d: <integer> overflowing signed 64-bit integer range
    expect(
      parseXmlPlistBundleId(
        Buffer.from('<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>org.chromium.Chromium</string><key>Big</key><integer>999999999999999999999999999999999</integer></dict></plist>'),
      ),
    ).toBeNull();
    // Valid signed 64-bit bounds still pass
    expect(
      parseXmlPlistBundleId(
        Buffer.from('<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>org.chromium.Chromium</string><key>Min</key><integer>-9223372036854775808</integer><key>Max</key><integer>9223372036854775807</integer></dict></plist>'),
      ),
    ).toBe("org.chromium.Chromium");

    // B6.2: UTF-16BE surrogate pair validation on reachable 0x6* strings
    function buildBplistWithUtf16Sibling(utf16Object: Buffer): Buffer {
      const encodeAscii = (raw: Buffer): Buffer =>
        raw.length < 15
          ? Buffer.concat([Buffer.from([0x50 | raw.length]), raw])
          : Buffer.concat([Buffer.from([0x5f, 0x10, raw.length]), raw]);
      const objects = [
        Buffer.from([0xd2, 1, 3, 2, 4]),
        encodeAscii(Buffer.from("CFBundleIdentifier", "ascii")),
        encodeAscii(Buffer.from("org.chromium.Chromium", "ascii")),
        encodeAscii(Buffer.from("Note", "ascii")),
        utf16Object,
      ];
      const header = Buffer.from("bplist00", "ascii");
      const offsets: number[] = [];
      let cursor = header.length;
      for (const obj of objects) {
        offsets.push(cursor);
        cursor += obj.length;
      }
      const offsetTableOffset = cursor;
      const offsetTable = Buffer.from(offsets);
      const trailer = Buffer.alloc(32);
      trailer[6] = 1;
      trailer[7] = 1;
      trailer.writeBigUInt64BE(BigInt(objects.length), 8);
      trailer.writeBigUInt64BE(0n, 16);
      trailer.writeBigUInt64BE(BigInt(offsetTableOffset), 24);
      return Buffer.concat([header, ...objects, offsetTable, trailer]);
    }

    // Unpaired high surrogate (61 D8 00) -> rejected
    expect(parseBinaryPlistBundleId(buildBplistWithUtf16Sibling(Buffer.from([0x61, 0xd8, 0x00])))).toBeNull();
    // Unpaired low surrogate (61 DC 00) -> rejected
    expect(parseBinaryPlistBundleId(buildBplistWithUtf16Sibling(Buffer.from([0x61, 0xdc, 0x00])))).toBeNull();
    // Valid surrogate pair (62 D8 00 DC 00) -> accepted
    expect(parseBinaryPlistBundleId(buildBplistWithUtf16Sibling(Buffer.from([0x62, 0xd8, 0x00, 0xdc, 0x00])))).toBe("org.chromium.Chromium");

    // Round 8 P1: invalid UTF-8 byte (0xFF) inside XML plist <string> MUST fail closed as unknown (never overridable)
    const invalidUtf8XmlPlist = Buffer.concat([
      Buffer.from('<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>org.chromium.Chromium</string><key>Bad</key><string>', "utf8"),
      Buffer.from([0xff]),
      Buffer.from("</string></dict></plist>", "utf8"),
    ]);
    expect(parseXmlPlistBundleId(invalidUtf8XmlPlist)).toBeNull();
    const chromiumBin = "/Applications/Chromium.app/Contents/MacOS/Chromium";
    expect(
      classifyMacOsAppBundle(chromiumBin, "darwin", { readFileSync: () => invalidUtf8XmlPlist }).state,
    ).toBe("unknown");
    expect(
      resolveManagedChromeBinary({
        explicit: chromiumBin,
        platform: "darwin",
        exists: (p) => p === chromiumBin,
        readFileSync: () => invalidUtf8XmlPlist,
        allowPersonalChromeForeignDataDir: false,
      }).chromeBin,
    ).toBeNull();
    expect(
      resolveManagedChromeBinary({
        explicit: chromiumBin,
        platform: "darwin",
        exists: (p) => p === chromiumBin,
        readFileSync: () => invalidUtf8XmlPlist,
        allowPersonalChromeForeignDataDir: true,
        env: { SCOUT_ALLOW_CHROME_FOREIGN_USER_DATA_DIR: "1" },
      }).chromeBin,
    ).toBeNull();

    // Round 9: double UTF-8 BOM (EF BB BF EF BB BF) MUST fail closed (TextDecoder strips only one BOM)
    const doubleBomXmlPlist = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf, 0xef, 0xbb, 0xbf]),
      Buffer.from('<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>org.chromium.Chromium</string></dict></plist>', "utf8"),
    ]);
    expect(parseXmlPlistBundleId(doubleBomXmlPlist)).toBeNull();
    expect(
      classifyMacOsAppBundle(chromiumBin, "darwin", { readFileSync: () => doubleBomXmlPlist }).state,
    ).toBe("unknown");
    expect(
      resolveManagedChromeBinary({
        explicit: chromiumBin,
        platform: "darwin",
        exists: (p) => p === chromiumBin,
        readFileSync: () => doubleBomXmlPlist,
        allowPersonalChromeForeignDataDir: false,
      }).chromeBin,
    ).toBeNull();
    expect(
      resolveManagedChromeBinary({
        explicit: chromiumBin,
        platform: "darwin",
        exists: (p) => p === chromiumBin,
        readFileSync: () => doubleBomXmlPlist,
        allowPersonalChromeForeignDataDir: true,
        env: { SCOUT_ALLOW_CHROME_FOREIGN_USER_DATA_DIR: "1" },
      }).chromeBin,
    ).toBeNull();
  });
});

describe("managed Chrome on the agent screen", () => {
  const screen = { x: 2560, y: 0, width: 1440, height: 900 };
  const onOperatorScreen = { left: 100, top: 100, width: 1200, height: 800, windowState: "normal" };
  const PRIVATE = "https://openscout.app/private";

  /** Managed Chrome over a fake CDP endpoint that keeps one window, and may refuse to move it. */
  async function chrome(options: { running: boolean; moves: boolean }, use: (browser: {
    adapter: ReturnType<typeof createScoutNativeBrowserAdapter>;
    log: string[];
    launchedWith: () => string | undefined;
  }) => Promise<void>) {
    const { dir, cleanup } = makeSupportDir();
    const portFile = join(dir, "Scout", "ChromeProfiles", "agent-browser", "DevToolsActivePort");
    const base = "http://127.0.0.1:9399";
    const log: string[] = [];
    let launchedWith: string | undefined;
    let bounds: Record<string, unknown> = { ...onOperatorScreen };
    const tabs = [{ id: "tab-1", type: "page", title: "Blank", url: options.running ? "https://example.com/" : "about:blank", webSocketDebuggerUrl: "ws://127.0.0.1:9399/devtools/page/tab-1" }];
    if (options.running) writeFileSync(portFile, "9399\n/devtools/browser/1\n");
    try {
      await use({
        log,
        launchedWith: () => launchedWith,
        adapter: createScoutNativeBrowserAdapter({
          readMacProfileOwner: fakeMacOwner,
          supportDir: dir,
          cdpPort: 9399,
          chromeBin: process.execPath,
          interactionRetryMs: 0,
          launchChrome: async ({ url }) => { launchedWith = url; writeFileSync(portFile, "9399\n/devtools/browser/1\n"); },
          connectCdp: async () => ({
            async call(method, params) {
              if (method === "Browser.getWindowForTarget") return { windowId: 7, bounds } as never;
              if (method === "Browser.setWindowBounds" && options.moves) bounds = (params as { bounds: Record<string, unknown> }).bounds;
              log.push(method === "Page.navigate" ? `navigate ${(params as { url: string }).url}` : method);
              return {} as never;
            },
            async evaluate(expression) {
              if (expression.includes("readyState")) return { readyState: "complete", url: PRIVATE, title: "Private" } as never;
              log.push("evaluate");
              return { ok: true, url: PRIVATE, title: "Private" } as never;
            },
            close() {},
          }),
          fetchImpl: (async (input: string | URL | Request) => {
            const url = String(input);
            if (!existsSync(portFile)) throw new Error("ECONNREFUSED");
            if (url === `${base}/json/version`) return Response.json({ webSocketDebuggerUrl: "ws://127.0.0.1:9399/devtools/browser/1" });
            if (url === `${base}/json/list`) return Response.json(tabs);
            if (url.startsWith(`${base}/json/new?`)) {
              const opened = decodeURIComponent(url.split("?")[1]!);
              log.push(`new tab ${opened}`);
              const tab = { id: "tab-2", type: "page", title: "", url: opened, webSocketDebuggerUrl: "ws://127.0.0.1:9399/devtools/page/tab-2" };
              tabs.unshift(tab);
              return Response.json(tab);
            }
            if (url.startsWith(`${base}/json/close/`)) { log.push(`close ${url.split("/").at(-1)}`); return new Response("ok"); }
            return new Response("not found", { status: 404 });
          }) as typeof fetch,
        }),
      });
    } finally {
      cleanup();
    }
  }

  const open = { action: "open" as const, driverId: "a", mode: "managed" as const, profile: "agent-browser", url: PRIVATE, screen: "agent" as const, windowBounds: screen };

  test("the page loads only after its window is on the agent screen", async () => {
    await chrome({ running: false, moves: true }, async ({ adapter, log, launchedWith }) => {
      expect(await adapter.execute(open)).toMatchObject({ ok: true, windowPlacement: "agent_screen" });
      expect(launchedWith()).toBe("about:blank");
      expect(log.indexOf("Browser.setWindowBounds")).toBeGreaterThanOrEqual(0);
      expect(log.indexOf(`navigate ${PRIVATE}`)).toBeGreaterThan(log.indexOf("Browser.setWindowBounds"));
    });
    await chrome({ running: true, moves: true }, async ({ adapter, log }) => {
      expect(await adapter.execute({ ...open, newTab: true })).toMatchObject({ ok: true, windowPlacement: "agent_screen" });
      expect(log[0]).toBe("new tab about:blank");
      expect(log).toContain(`navigate ${PRIVATE}`);
    });
  });

  test("a window that does not move stops a required open before anything loads, and leaves no blank behind", async () => {
    for (const [running, newTab, left] of [[false, false, "Browser.close"], [true, true, "close tab-2"], [true, false, undefined]] as const) {
      await chrome({ running, moves: false }, async ({ adapter, log, launchedWith }) => {
        const receipt = await adapter.execute({ ...open, newTab, requireAgentScreen: true });
        expect(receipt).toMatchObject({ ok: false, windowPlacement: "elsewhere", data: { code: "agent_screen_not_placed" } });
        expect(log.join("\n")).not.toContain(PRIVATE);
        expect(launchedWith() ?? "").not.toContain(PRIVATE);
        if (left) expect(log).toContain(left);
        else expect(log.some((entry) => /close/i.test(entry))).toBe(false);
      });
    }
  });

  test("optional supervision still opens the page and reports that the window is elsewhere", async () => {
    await chrome({ running: true, moves: false }, async ({ adapter, log }) => {
      expect(await adapter.execute(open)).toMatchObject({ ok: true, windowPlacement: "elsewhere" });
      expect(log).toContain(`navigate ${PRIVATE}`);
    });
  });

  test("a click checks the window first, and does not run where it was not allowed", async () => {
    const click = { action: "click" as const, driverId: "a", mode: "managed" as const, profile: "agent-browser", label: "Pay", screen: "agent" as const, windowBounds: screen, requireAgentScreen: true };
    await chrome({ running: true, moves: false }, async ({ adapter, log }) => {
      expect(await adapter.execute(click)).toMatchObject({ ok: false, data: { code: "agent_screen_not_placed" } });
      expect(log).not.toContain("evaluate");
    });
    await chrome({ running: true, moves: true }, async ({ adapter, log }) => {
      expect(await adapter.execute(click)).toMatchObject({ ok: true, windowPlacement: "agent_screen" });
      expect(await adapter.execute(click)).toMatchObject({ ok: true, windowPlacement: "agent_screen" });
      // Already there the second time, so the window is left alone.
      expect(log.filter((entry) => entry === "Browser.setWindowBounds")).toHaveLength(1);
    });
  });
});
