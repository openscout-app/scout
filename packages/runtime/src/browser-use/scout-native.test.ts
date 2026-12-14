import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildScoutBrowserContext,
  buildScoutBrowserContextScript,
  chromeBundleIdFor,
  createScoutNativeBrowserAdapter,
  isPersonalChromeAppBinary,
  localScoutBrowserContextOrigin,
  readProfileBrowserPid,
  resolveBrowserProfileProcess,
  resolveChromeBinary,
  resolveManagedChrome,
  resolveRegularChromeBinary,
  SCOUT_BROWSER_CONTEXT_COOKIE,
} from "./scout-native.ts";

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
        launchChrome: async ({ profileDir }) => {
          launched = true;
          launchedProfileDir = profileDir;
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
            last_used: "Profile 2",
            info_cache: {
              Default: { name: "Personal", user_name: "private@example.com" },
              "Profile 1": { name: "Work", shortcut_name: "Work" },
              "Profile 2": { name: "Scout" },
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
        regularProfiles: Array<{ name: string; directory?: string; source: string; mode?: string; active?: boolean }>;
      };
      expect(data.regularProfiles).toEqual([
        { name: "Scout", source: "chrome", mode: "regular", directory: "Profile 2", active: true },
        { name: "Personal", source: "chrome", mode: "regular", directory: "Default" },
        { name: "Work", source: "chrome", mode: "regular", directory: "Profile 1" },
      ]);
      // Never leaks email addresses from Local State
      expect(JSON.stringify(listReceipt)).not.toContain("private@example.com");

      // Match by display name (case-insensitive)
      const byName = await adapter.execute({
        action: "open",
        mode: "regular",
        profile: "work",
        url: "https://github.com/settings/developers",
      });
      expect(byName.ok).toBe(true);
      expect(opened[0]).toEqual({
        url: "https://github.com/settings/developers",
        options: { profileDirectory: "Profile 1", profileName: "Work" },
      });

      // Match by directory name
      const byDir = await adapter.execute({
        action: "open",
        mode: "regular",
        profile: "Default",
        url: "https://openscout.app",
      });
      expect(byDir.ok).toBe(true);
      expect(opened[1]).toEqual({
        url: "https://openscout.app",
        options: { profileDirectory: "Default", profileName: "Personal" },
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
      const adapter = createScoutNativeBrowserAdapter({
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
          writeFileSync(join(profileDir, "DevToolsActivePort"), `${cdpPort}\n/devtools/browser/new\n`);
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
          if (launchedArgs && url === `http://127.0.0.1:${launchedArgs.cdpPort}/json/version`) {
            return Response.json({ webSocketDebuggerUrl: `ws://127.0.0.1:${launchedArgs.cdpPort}/devtools/browser/new` });
          }
          if (launchedArgs && url === `http://127.0.0.1:${launchedArgs.cdpPort}/json/list`) {
            return Response.json([
              { id: "new-tab", type: "page", title: "Example", url: "https://example.com", webSocketDebuggerUrl: `ws://127.0.0.1:${launchedArgs.cdpPort}/devtools/page/new-tab` },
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

      // Explicitly asking for 'work' launches it on a distinct free port instead of hijacking 9334
      const openedWork = await adapter.execute({
        action: "open",
        mode: "managed",
        profile: "work",
        url: "https://example.com",
      });
      expect(openedWork.ok).toBe(true);
      expect(launchedArgs).toEqual({
        profileDir: join(dir, "Action", "ChromeProfiles", "work"),
        cdpPort: 9335,
      });
      expect((openedWork.data as { profile?: string; cdpPort?: number })).toMatchObject({
        profile: "work",
        cdpPort: 9335,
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
      expect(await resolveBrowserProfileProcess("agent-browser", { supportDir: root, chromeBin: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", isAlive: () => true }))
        .toEqual({ profile: "agent-browser", pid: 5613, bundleId: "com.google.Chrome" });
      for (const name of ["work", "../agent-browser", ".hidden", " "]) {
        expect(await resolveBrowserProfileProcess(name, { supportDir: root, isAlive: () => true })).toBeNull();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("names the app a Chrome binary belongs to", () => {
    expect(chromeBundleIdFor("/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing")).toBe("com.google.chrome.for.testing");
    expect(chromeBundleIdFor("/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary")).toBe("com.google.Chrome.canary");
    expect(chromeBundleIdFor("/Applications/Google Chrome Dev.app/Contents/MacOS/Google Chrome Dev")).toBe("com.google.Chrome.dev");
    expect(chromeBundleIdFor("/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta")).toBe("com.google.Chrome.beta");
    expect(chromeBundleIdFor("/Applications/Chromium.app/Contents/MacOS/Chromium")).toBe("org.chromium.Chromium");
    expect(chromeBundleIdFor("/Applications/Brave Browser.app/Contents/MacOS/Brave Browser")).toBe("com.brave.Browser");
    expect(chromeBundleIdFor("/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge")).toBe("com.microsoft.edgemac");
    expect(chromeBundleIdFor("/Applications/Vivaldi.app/Contents/MacOS/Vivaldi")).toBe("com.vivaldi.Vivaldi");
    expect(chromeBundleIdFor("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")).toBe("com.google.Chrome");

    expect(isPersonalChromeAppBinary("/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")).toBe(true);
    expect(isPersonalChromeAppBinary("/Users/dev/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")).toBe(true);
    expect(isPersonalChromeAppBinary("/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing")).toBe(false);
    expect(isPersonalChromeAppBinary("/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary")).toBe(false);
    expect(isPersonalChromeAppBinary("/Applications/Chromium.app/Contents/MacOS/Chromium")).toBe(false);
    expect(isPersonalChromeAppBinary(process.execPath)).toBe(false);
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
      const cdpCalls: Array<{ method: string; params?: Record<string, unknown> }> = [];
      let currentUrl = "https://github.com/openscout-app/scout";
      const adapter = createScoutNativeBrowserAdapter({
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
        launchChrome: async () => { cdpRunning = true; },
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

describe("macOS agent-browser Chrome bundle isolation", () => {
  const MAC_HOME = "/Users/tester";
  const MAC_SUPPORT = "/Users/tester/Library/Application Support";
  const REGULAR_CHROME = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  const CHROME_FOR_TESTING = "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing";
  const CHROMIUM = "/Applications/Chromium.app/Contents/MacOS/Chromium";
  const CANARY = "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary";
  const DEV = "/Applications/Google Chrome Dev.app/Contents/MacOS/Google Chrome Dev";
  const BETA = "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta";
  const BRAVE = "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser";

  function macOpts(installed: readonly string[], dirs: Record<string, string[]> = {}, env: Record<string, string | undefined> = {}) {
    const present = new Set(installed);
    return {
      platform: "darwin" as const,
      arch: "arm64",
      env,
      homeDir: MAC_HOME,
      supportDir: MAC_SUPPORT,
      exists: (p: string) => present.has(p),
      readDir: (p: string) => dirs[p] ?? [],
    };
  }

  test("prefers distinct-bundle Chromium browsers ahead of regular Google Chrome on macOS", () => {
    // Chrome for Testing beats everything else including regular Chrome.
    expect(resolveChromeBinary(undefined, macOpts([REGULAR_CHROME, BRAVE, CANARY, CHROMIUM, CHROME_FOR_TESTING]))).toBe(CHROME_FOR_TESTING);

    // Distinct-bundle apps follow Chrome for Testing in priority order.
    expect(resolveChromeBinary(undefined, macOpts([REGULAR_CHROME, BRAVE, BETA, DEV, CANARY, CHROMIUM]))).toBe(CHROMIUM);
    expect(resolveChromeBinary(undefined, macOpts([REGULAR_CHROME, BRAVE, BETA, DEV, CANARY]))).toBe(CANARY);
    expect(resolveChromeBinary(undefined, macOpts([REGULAR_CHROME, BRAVE, BETA, DEV]))).toBe(DEV);
    expect(resolveChromeBinary(undefined, macOpts([REGULAR_CHROME, BRAVE, BETA]))).toBe(BETA);
    expect(resolveChromeBinary(undefined, macOpts([REGULAR_CHROME, BRAVE]))).toBe(BRAVE);

    // Regular Google Chrome is only used as a last-resort fallback.
    expect(resolveChromeBinary(undefined, macOpts([REGULAR_CHROME]))).toBe(REGULAR_CHROME);
    expect(resolveChromeBinary(undefined, macOpts([]))).toBeNull();
  });

  test("discovers Puppeteer and Playwright Chrome for Testing caches (newest version + native arch, skipping headless shell)", () => {
    const puppeteerRoot = join(MAC_HOME, ".cache/puppeteer/chrome");
    const puppeteerOld = join(puppeteerRoot, "mac_arm-131.0.6778.204/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
    const puppeteerNew = join(puppeteerRoot, "mac_arm-140.0.7339.80/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
    const puppeteerIntel = join(puppeteerRoot, "mac-141.0.7390.1/chrome-mac-x64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");

    expect(
      resolveChromeBinary(
        undefined,
        macOpts(
          [REGULAR_CHROME, CHROMIUM, puppeteerOld, puppeteerNew, puppeteerIntel],
          { [puppeteerRoot]: ["mac_arm-131.0.6778.204", "mac-141.0.7390.1", "mac_arm-140.0.7339.80"] },
        ),
      ),
    ).toBe(puppeteerNew);

    const playwrightRoot = join(MAC_HOME, "Library/Caches/ms-playwright");
    const playwrightOld = join(playwrightRoot, "chromium-1148/chrome-mac/Chromium.app/Contents/MacOS/Chromium");
    const playwrightNew = join(playwrightRoot, "chromium-1208/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");
    const headlessShell = join(playwrightRoot, "chromium_headless_shell-1300/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing");

    expect(
      resolveChromeBinary(
        undefined,
        macOpts(
          [REGULAR_CHROME, playwrightOld, playwrightNew, headlessShell],
          { [playwrightRoot]: ["chromium-1148", "chromium_headless_shell-1300", "chromium-1208"] },
        ),
      ),
    ).toBe(playwrightNew);
  });

  test("honors explicit override, SCOUT_CHROME_BIN, and CHROME_PATH ahead of auto-discovery", () => {
    const customBin = "/opt/custom/Chromium.app/Contents/MacOS/Chromium";
    const envBin = "/opt/env/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary";
    const chromePathBin = "/opt/path/Brave Browser.app/Contents/MacOS/Brave Browser";

    const installed = [REGULAR_CHROME, CHROME_FOR_TESTING, customBin, envBin, chromePathBin];
    expect(
      resolveChromeBinary(
        customBin,
        macOpts(installed, {}, { SCOUT_CHROME_BIN: envBin, CHROME_PATH: chromePathBin }),
      ),
    ).toBe(customBin);
    expect(
      resolveChromeBinary(
        undefined,
        macOpts(installed, {}, { SCOUT_CHROME_BIN: envBin, CHROME_PATH: chromePathBin }),
      ),
    ).toBe(envBin);
    expect(
      resolveChromeBinary(
        undefined,
        macOpts(installed, {}, { CHROME_PATH: chromePathBin }),
      ),
    ).toBe(chromePathBin);
  });

  test("keeps regular Chrome handoffs targeting Google Chrome.app even when isolated browsers exist", () => {
    expect(
      resolveRegularChromeBinary(undefined, macOpts([REGULAR_CHROME, CHROME_FOR_TESTING, CHROMIUM, CANARY])),
    ).toBe(REGULAR_CHROME);
    expect(
      resolveRegularChromeBinary(CANARY, macOpts([REGULAR_CHROME, CANARY])),
    ).toBe(CANARY);
  });

  test("surfaces macOS com.google.Chrome collision warnings in health, profiles, and open receipts when falling back", async () => {
    // 1. Direct resolution metadata: isolated vs colliding vs Linux.
    const isolated = resolveManagedChrome(undefined, macOpts([REGULAR_CHROME, CHROME_FOR_TESTING]));
    expect(isolated).toEqual({
      binary: CHROME_FOR_TESTING,
      bundleId: "com.google.chrome.for.testing",
      sharesPersonalChromeBundle: false,
    });

    const colliding = resolveManagedChrome(undefined, macOpts([REGULAR_CHROME]));
    expect(colliding?.binary).toBe(REGULAR_CHROME);
    expect(colliding?.bundleId).toBe("com.google.Chrome");
    expect(colliding?.sharesPersonalChromeBundle).toBe(true);
    expect(colliding?.isolationWarning).toContain("com.google.Chrome");
    expect(colliding?.isolationWarning).toContain("SCOUT_CHROME_BIN");

    const linux = resolveManagedChrome(undefined, {
      platform: "linux",
      env: {},
      exists: (p) => p === "/usr/bin/google-chrome",
      readDir: () => [],
    });
    expect(linux).toEqual({
      binary: "/usr/bin/google-chrome",
      bundleId: "com.google.Chrome",
      sharesPersonalChromeBundle: false,
    });

    // 2. Adapter health(), profiles, and open surface the warning when only Google Chrome.app exists.
    const { dir, cleanup } = makeSupportDir();
    try {
      let launched = false;
      const collidingAdapter = createScoutNativeBrowserAdapter({
        supportDir: dir,
        cdpPort: 9411,
        resolveChromeOptions: macOpts([REGULAR_CHROME]),
        connectCdp: async () => ({
          async call() { return {} as never; },
          async evaluate() { return { readyState: "complete", url: "https://openscout.app", title: "OpenScout" } as never; },
          close() {},
        }),
        launchChrome: async () => { launched = true; },
        fetchImpl: (async (input: string | URL | Request) => {
          const url = String(input);
          if (!launched) return new Response("offline", { status: 503 });
          if (url === "http://127.0.0.1:9411/json/version") {
            return Response.json({ webSocketDebuggerUrl: "ws://127.0.0.1:9411/devtools/browser/1" });
          }
          if (url === "http://127.0.0.1:9411/json/list") {
            return Response.json([
              { id: "tab-1", type: "page", title: "OpenScout", url: "https://openscout.app", webSocketDebuggerUrl: "ws://127.0.0.1:9411/devtools/page/tab-1" },
            ]);
          }
          return new Response("not found", { status: 404 });
        }) as typeof fetch,
      });

      const idleHealth = await collidingAdapter.health();
      expect(idleHealth.available).toBe(true);
      expect(idleHealth.reason).toContain("com.google.Chrome");

      const profilesReceipt = await collidingAdapter.execute({ action: "profiles" });
      expect(profilesReceipt.ok).toBe(true);
      expect((profilesReceipt.data as { managedBrowser?: { bundleId: string; isolated: boolean; warning?: string } }).managedBrowser).toMatchObject({
        bundleId: "com.google.Chrome",
        isolated: false,
      });
      expect((profilesReceipt.data as { managedBrowser?: { warning?: string } }).managedBrowser?.warning).toContain("com.google.Chrome");

      const openReceipt = await collidingAdapter.execute({ action: "open", mode: "managed", url: "https://openscout.app" });
      expect(openReceipt.ok).toBe(true);
      expect((openReceipt.data as { bundleId?: string; isolationWarning?: string }).bundleId).toBe("com.google.Chrome");
      expect((openReceipt.data as { isolationWarning?: string }).isolationWarning).toContain("com.google.Chrome");

      const liveHealth = await collidingAdapter.health();
      expect(liveHealth.available).toBe(true);
      expect(liveHealth.reason).toContain("com.google.Chrome");

      // 3. When an isolated browser (Chrome for Testing) is present, no collision warning is emitted.
      const isolatedAdapter = createScoutNativeBrowserAdapter({
        supportDir: dir,
        cdpPort: 9412,
        resolveChromeOptions: macOpts([REGULAR_CHROME, CHROME_FOR_TESTING]),
        fetchImpl: (async () => new Response("offline", { status: 503 })) as typeof fetch,
      });
      const isolatedHealth = await isolatedAdapter.health();
      expect(isolatedHealth.available).toBe(true);
      expect(isolatedHealth.reason).not.toContain("Warning:");

      const isolatedProfiles = await isolatedAdapter.execute({ action: "profiles" });
      expect((isolatedProfiles.data as { managedBrowser?: { bundleId: string; isolated: boolean; warning?: string } }).managedBrowser).toEqual({
        binary: CHROME_FOR_TESTING,
        bundleId: "com.google.chrome.for.testing",
        isolated: true,
      });
    } finally {
      cleanup();
    }
  });

  test("resolves isolated browser bundle id for a running profile process", async () => {
    const root = mkdtempSync(join(tmpdir(), "scout-profile-isolated-"));
    try {
      const dir = join(root, "Scout/ChromeProfiles/agent-browser");
      mkdirSync(dir, { recursive: true });
      symlinkSync("host.local-7788", join(dir, "SingletonLock"));
      const resolved = await resolveBrowserProfileProcess("agent-browser", {
        supportDir: root,
        isAlive: (pid) => pid === 7788,
        resolveChromeOptions: macOpts([REGULAR_CHROME, CHROME_FOR_TESTING]),
      });
      expect(resolved).toEqual({
        profile: "agent-browser",
        pid: 7788,
        bundleId: "com.google.chrome.for.testing",
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
