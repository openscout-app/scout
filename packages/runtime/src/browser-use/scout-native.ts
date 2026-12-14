/**
 * Scout native managed-Chrome adapter: discovers persistent non-headless Chrome
 * identities under Scout's (and existing Action's) ChromeProfiles roots,
 * auto-launches real Chrome when idle, discovers its active DevTools port
 * (via DevToolsActivePort or configured port), and drives pages over native
 * WebSocket CDP with zero external browser binaries.
 */
import { execFile, spawn } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { mkdir, readdir, readFile, readlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import type {
  BrowserActionRequest,
  BrowserAdapterHealth,
  BrowserLease,
  BrowserProfileInfo,
  BrowserReceipt,
  BrowserWindowBounds,
} from "@openscout/protocol";
import type { BrowserAdapter } from "./adapter.js";

const execFileAsync = promisify(execFile);

const DEFAULT_CDP_PORT = 9334;
const DEFAULT_PROFILE_NAME = "agent-browser";
const CDP_CALL_TIMEOUT_MS = 12_000;
const CHROME_LAUNCH_TIMEOUT_MS = 8_000;

export interface CdpSessionLike {
  call<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T>;
  evaluate<T = unknown>(expression: string): Promise<T>;
  close(): void;
}

export type ScoutNativeBrowserOptions = {
  supportDir?: string;
  /** Override regular Chrome's User Data directory (defaults to <supportDir>/Google/Chrome on macOS). */
  chromeUserDataDir?: string;
  cdpPort?: number;
  chromeBin?: string;
  defaultProfile?: string;
  fetchImpl?: typeof fetch;
  /** Optional injection for unit tests to avoid opening a real CDP WebSocket. */
  connectCdp?: (wsUrl: string) => Promise<CdpSessionLike>;
  /** Optional injection for unit tests to avoid spawning real Chrome. */
  launchChrome?: (args: {
    chromeBin: string;
    profileDir: string;
    cdpPort: number;
    url?: string;
    background?: boolean;
    windowBounds?: BrowserWindowBounds;
  }) => Promise<void>;
  /** Optional override for click/fill hydration retry window (defaults to 1500ms). */
  interactionRetryMs?: number;
  /** Optional override for click/fill retry poll interval (defaults to 150ms). */
  interactionRetryPollMs?: number;
  /** Optional injection for opening a URL in the user's regular Chrome. */
  openRegularUrl?: (url: string, options?: { profileDirectory?: string; profileName?: string }) => Promise<void>;
  /** Optional overrides for Chrome binary discovery (mainly for deterministic unit tests). */
  resolveChromeOptions?: ResolveChromeBinaryOptions;
};

interface CdpTarget {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

class CdpSession {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener("message", (event) => {
      let message: { id?: number; result?: unknown; error?: { message?: string } };
      try {
        message = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message?: string } };
      } catch {
        return;
      }
      if (message.id === undefined) return;
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message ?? "CDP command failed"));
      else waiter.resolve(message.result);
    });
    socket.addEventListener("close", () => {
      for (const waiter of this.pending.values()) {
        waiter.reject(new Error("CDP WebSocket closed"));
      }
      this.pending.clear();
    });
  }

  static async connect(wsUrl: string): Promise<CdpSession> {
    const socket = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP WebSocket connect timed out")), CDP_CALL_TIMEOUT_MS);
      socket.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener("error", () => { clearTimeout(timer); reject(new Error("CDP WebSocket connect failed")); }, { once: true });
    });
    return new CdpSession(socket);
  }

  call<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, CDP_CALL_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value as T); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate<T = unknown>(expression: string): Promise<T> {
    const reply = await this.call<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    });
    if (reply.exceptionDetails) {
      throw new Error(
        reply.exceptionDetails.exception?.description
        ?? reply.exceptionDetails.text
        ?? "Page script threw",
      );
    }
    return reply.result?.value as T;
  }

  close(): void {
    try {
      this.socket.close();
    } catch {
      // ignore close races
    }
  }
}

export const PERSONAL_CHROME_BUNDLE_ID = "com.google.Chrome";

export type ResolveChromeBinaryOptions = {
  platform?: NodeJS.Platform;
  arch?: string;
  env?: Record<string, string | undefined>;
  homeDir?: string;
  supportDir?: string;
  exists?: (path: string) => boolean;
  readDir?: (path: string) => string[];
};

export type ChromeResolution = {
  binary: string;
  bundleId: string;
  /** True on macOS when the resolved binary shares com.google.Chrome with personal Chrome. */
  sharesPersonalChromeBundle: boolean;
  /** Actionable remediation note when sharesPersonalChromeBundle is true. */
  isolationWarning?: string;
};

function defaultReadDir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function compareDescNatural(a: string, b: string): number {
  return b.localeCompare(a, undefined, { numeric: true, sensitivity: "base" });
}

function macArchFolders(arch: string): string[] {
  return arch === "arm64"
    ? ["chrome-mac-arm64", "chrome-mac-x64", "chrome-mac"]
    : ["chrome-mac-x64", "chrome-mac-arm64", "chrome-mac"];
}

function cachedMacChromeCandidates(
  root: string,
  arch: string,
  readDir: (path: string) => string[],
  entryFilter?: (name: string) => boolean,
): string[] {
  const entries = readDir(root)
    .filter((name) => !name.startsWith(".") && (!entryFilter || entryFilter(name)))
    .sort((a, b) => {
      if (arch === "arm64") {
        const aArm = a.includes("arm");
        const bArm = b.includes("arm");
        if (aArm && !bArm) return -1;
        if (!aArm && bArm) return 1;
      }
      return compareDescNatural(a, b);
    });

  const archDirs = macArchFolders(arch);
  const out: string[] = [];
  for (const entry of entries) {
    const base = join(root, entry);
    for (const archDir of archDirs) {
      out.push(
        join(base, archDir, "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
        join(base, archDir, "Chromium.app/Contents/MacOS/Chromium"),
      );
    }
    out.push(
      join(base, "Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
      join(base, "Chromium.app/Contents/MacOS/Chromium"),
    );
  }
  return out;
}

/**
 * True when `chromeBin` points to the regular macOS `Google Chrome.app` bundle
 * (`com.google.Chrome`), excluding distinct-bundle variants like Chrome for
 * Testing, Chrome Canary, Chrome Beta, Chrome Dev, Chromium, or Brave.
 */
export function isPersonalChromeAppBinary(chromeBin: string): boolean {
  return /(?:^|\/)Google Chrome\.app(?:\/|$)/.test(chromeBin);
}

/**
 * Resolves the managed Chromium binary for Scout's `agent-browser` profiles.
 *
 * On macOS, distinct-bundle browsers (Chrome for Testing, Chromium, Chrome
 * Canary/Dev/Beta, Brave) are preferred ahead of `/Applications/Google Chrome.app`.
 * Launching `/Applications/Google Chrome.app` registers a second process under
 * `com.google.Chrome` in LaunchServices, which causes Dock clicks and external
 * links to hijack into the signed-out agent profile while running. A custom
 * `.app` bundle wrapper around `Google Chrome.app` is intentionally not used:
 * macOS AMFI sends `SIGKILL` to copied Chrome binaries whose restricted
 * entitlements/provisioning profile do not match a renamed `CFBundleIdentifier`,
 * and ad-hoc re-signing breaks Mach port rendezvous with signed
 * `Google Chrome Helper.app` processes (`SIGTRAP`).
 */
export function resolveChromeBinary(
  explicit?: string,
  options: ResolveChromeBinaryOptions = {},
): string | null {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();
  const supportDir = options.supportDir ?? join(home, "Library/Application Support");
  const exists = options.exists ?? existsSync;
  const readDir = options.readDir ?? defaultReadDir;

  const explicitCandidates = [
    explicit,
    env.SCOUT_CHROME_BIN,
    env.CHROME_PATH,
  ].filter((candidate): candidate is string => Boolean(candidate));

  for (const candidate of explicitCandidates) {
    if (exists(candidate)) return candidate;
  }

  const discoveredCandidates = platform === "darwin"
    ? [
        // 1. Purpose-built Chrome for Testing installs (never collides with personal Chrome).
        "/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
        join(home, "Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
        join(supportDir, "Scout/Browsers/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing"),
        ...cachedMacChromeCandidates(join(supportDir, "Scout/Browsers/chrome"), arch, readDir),
        ...cachedMacChromeCandidates(join(home, ".cache/puppeteer/chrome"), arch, readDir),
        ...cachedMacChromeCandidates(
          join(home, "Library/Caches/ms-playwright"),
          arch,
          readDir,
          (name) => name.startsWith("chromium-") && !name.startsWith("chromium_headless_shell"),
        ),
        ...cachedMacChromeCandidates("/opt/homebrew/Caskroom/google-chrome-for-testing", arch, readDir),
        ...cachedMacChromeCandidates("/usr/local/Caskroom/google-chrome-for-testing", arch, readDir),

        // 2. Distinct-bundle Chromium apps on macOS.
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        join(home, "Applications/Chromium.app/Contents/MacOS/Chromium"),
        ...cachedMacChromeCandidates("/opt/homebrew/Caskroom/chromium", arch, readDir),
        ...cachedMacChromeCandidates("/usr/local/Caskroom/chromium", arch, readDir),
        "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
        join(home, "Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary"),
        "/Applications/Google Chrome Dev.app/Contents/MacOS/Google Chrome Dev",
        join(home, "Applications/Google Chrome Dev.app/Contents/MacOS/Google Chrome Dev"),
        "/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta",
        join(home, "Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta"),
        "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
        join(home, "Applications/Brave Browser.app/Contents/MacOS/Brave Browser"),

        // 3. Last-resort fallback: regular Google Chrome (shares com.google.Chrome).
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        join(home, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
      ]
    : [
        "/usr/bin/google-chrome",
        "/usr/bin/google-chrome-stable",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
      ];

  for (const candidate of discoveredCandidates) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

/**
 * Resolves the operator's regular Google Chrome binary for `mode: "regular"`
 * handoffs so regular-profile opens stay on personal Chrome even when managed
 * profiles use an isolated browser such as Chrome for Testing or Chromium.
 */
export function resolveRegularChromeBinary(
  explicit?: string,
  options: ResolveChromeBinaryOptions = {},
): string | null {
  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? homedir();
  const exists = options.exists ?? existsSync;

  const candidates = [
    explicit,
    ...(platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          join(home, "Applications/Google Chrome.app/Contents/MacOS/Google Chrome"),
        ]
      : [
          "/usr/bin/google-chrome",
          "/usr/bin/google-chrome-stable",
          "/usr/bin/chromium",
          "/usr/bin/chromium-browser",
        ]),
  ].filter((candidate): candidate is string => Boolean(candidate));

  for (const candidate of candidates) {
    if (exists(candidate)) return candidate;
  }
  return null;
}

export function resolveManagedChrome(
  explicit?: string,
  options: ResolveChromeBinaryOptions = {},
): ChromeResolution | null {
  const binary = resolveChromeBinary(explicit, options);
  if (!binary) return null;
  const platform = options.platform ?? process.platform;
  const bundleId = chromeBundleIdFor(binary);
  const sharesPersonalChromeBundle = platform === "darwin" && isPersonalChromeAppBinary(binary);
  return {
    binary,
    bundleId,
    sharesPersonalChromeBundle,
    ...(sharesPersonalChromeBundle
      ? {
          isolationWarning:
            "Managed browser is using Google Chrome (com.google.Chrome), which shares a macOS bundle ID with personal Chrome and can hijack Dock clicks or external links into the agent profile while running. Install an isolated Chromium browser (for example: `npx @puppeteer/browsers install chrome`, `brew install --cask chromium`, or Google Chrome Canary) or set SCOUT_CHROME_BIN.",
        }
      : {}),
  };
}

async function listProfileDir(root: string, source: "scout" | "action"): Promise<BrowserProfileInfo[]> {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith("."))
      .map((entry) => ({ name: entry.name, source, mode: "managed" as const }));
  } catch {
    return [];
  }
}

const SKIPPED_CHROME_PROFILE_DIRS = new Set(["System Profile", "Guest Profile"]);

/**
 * Reads only non-secret profile directory + display-name metadata from Chrome's
 * Local State (`profile.last_used` and `profile.info_cache[*].name`). Never reads
 * emails, account IDs, cookies, or credentials.
 */
async function readRegularChromeProfiles(chromeUserDataDir: string): Promise<BrowserProfileInfo[]> {
  try {
    const raw = await readFile(join(chromeUserDataDir, "Local State"), "utf8");
    const parsed = JSON.parse(raw) as {
      profile?: {
        last_used?: unknown;
        info_cache?: Record<string, { name?: unknown; shortcut_name?: unknown } | null>;
      };
    };
    const infoCache = parsed.profile?.info_cache;
    if (!infoCache || typeof infoCache !== "object") return [];
    const lastUsed = typeof parsed.profile?.last_used === "string" ? parsed.profile.last_used : null;
    const profiles: BrowserProfileInfo[] = [];
    for (const [directory, entry] of Object.entries(infoCache)) {
      if (!directory || SKIPPED_CHROME_PROFILE_DIRS.has(directory)) continue;
      if (!entry || typeof entry !== "object") continue;
      const rawName = typeof entry.name === "string" && entry.name.trim()
        ? entry.name.trim()
        : typeof entry.shortcut_name === "string" && entry.shortcut_name.trim()
          ? entry.shortcut_name.trim()
          : directory;
      profiles.push({
        name: rawName,
        source: "chrome",
        mode: "regular",
        directory,
        ...(lastUsed === directory ? { active: true } : {}),
      });
    }
    return profiles.sort((a, b) => {
      if (a.active && !b.active) return -1;
      if (!a.active && b.active) return 1;
      if (a.directory === "Default" && b.directory !== "Default") return -1;
      if (a.directory !== "Default" && b.directory === "Default") return 1;
      return a.name.localeCompare(b.name);
    });
  } catch {
    return [];
  }
}

async function readDevToolsActivePort(profileDir: string): Promise<number | null> {
  try {
    const raw = await readFile(join(profileDir, "DevToolsActivePort"), "utf8");
    const firstLine = raw.split(/\r?\n/)[0]?.trim();
    const port = firstLine ? Number(firstLine) : NaN;
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
  } catch {
    return null;
  }
}

/** The macOS app a Chrome binary belongs to, by bundle id: what a lease names to move its windows. */
export function chromeBundleIdFor(chromeBin: string): string {
  if (chromeBin.includes("Google Chrome for Testing.app")) return "com.google.chrome.for.testing";
  if (chromeBin.includes("Google Chrome Canary.app")) return "com.google.Chrome.canary";
  if (chromeBin.includes("Google Chrome Dev.app")) return "com.google.Chrome.dev";
  if (chromeBin.includes("Google Chrome Beta.app")) return "com.google.Chrome.beta";
  if (chromeBin.includes("Chromium.app")) return "org.chromium.Chromium";
  if (chromeBin.includes("Brave Browser.app")) return "com.brave.Browser";
  if (chromeBin.includes("Microsoft Edge.app")) return "com.microsoft.edgemac";
  if (chromeBin.includes("Vivaldi.app")) return "com.vivaldi.Vivaldi";
  return PERSONAL_CHROME_BUNDLE_ID;
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * The browser process that holds a profile directory, or null when none is alive.
 * Chrome writes `SingletonLock` as a symlink to `<host>-<pid>` while it runs, so this
 * names the process whichever way it was launched (`open -n` hides the pid otherwise).
 */
export async function readProfileBrowserPid(
  profileDir: string,
  isAlive: (pid: number) => boolean = processAlive,
): Promise<number | null> {
  try {
    const target = await readlink(join(profileDir, "SingletonLock"));
    const pid = Number(target.slice(target.lastIndexOf("-") + 1));
    return Number.isInteger(pid) && pid > 0 && isAlive(pid) ? pid : null;
  } catch {
    return null;
  }
}

/** A profile's directory under Scout's root, then Action's, without creating one. */
function existingProfileDir(supportDir: string, profileName: string): string | null {
  for (const root of ["Scout/ChromeProfiles", "Action/ChromeProfiles"]) {
    const dir = join(supportDir, root, profileName);
    if (existsSync(dir)) return dir;
  }
  return null;
}

export type BrowserProfileProcess = { profile: string; pid: number; bundleId: string };

/**
 * The running browser behind a Scout browser profile: its pid and its app's bundle id.
 * The agent screen moves exactly this process, never another instance of the same app
 * (such as the operator's own Chrome). Null when the profile has no live browser.
 */
export async function resolveBrowserProfileProcess(
  profileName: string,
  options: {
    supportDir?: string;
    chromeBin?: string;
    isAlive?: (pid: number) => boolean;
    resolveChromeOptions?: ResolveChromeBinaryOptions;
  } = {},
): Promise<BrowserProfileProcess | null> {
  const name = profileName.trim();
  if (!name || name.includes("/") || name.startsWith(".")) return null;
  const supportDir = options.supportDir ?? join(homedir(), "Library/Application Support");
  const dir = existingProfileDir(supportDir, name);
  if (!dir) return null;
  const pid = await readProfileBrowserPid(dir, options.isAlive);
  if (pid === null) return null;
  const chromeBin = resolveChromeBinary(options.chromeBin, {
    supportDir,
    ...options.resolveChromeOptions,
  });
  return { profile: name, pid, bundleId: chromeBundleIdFor(chromeBin ?? "") };
}

/** Page script: the visible interactive elements and a text excerpt. Shared with scout-desktop. */
export const SNAPSHOT_SCRIPT = `(() => {
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const s = getComputedStyle(el);
    return s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0;
  };
  const cssSelector = (el) => {
    if (el.id) return "#" + CSS.escape(el.id);
    const testId = el.getAttribute("data-testid");
    if (testId) return '[data-testid="' + CSS.escape(testId) + '"]';
    const aria = el.getAttribute("aria-label");
    if (aria && aria.length <= 60) return el.tagName.toLowerCase() + '[aria-label="' + CSS.escape(aria) + '"]';
    const name = el.getAttribute("name");
    if (name) return el.tagName.toLowerCase() + '[name="' + CSS.escape(name) + '"]';
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 4; depth++) {
      let part = cur.tagName.toLowerCase();
      if (cur.id) { parts.unshift("#" + CSS.escape(cur.id)); break; }
      const parent = cur.parentElement;
      if (parent) {
        const same = [...parent.children].filter((c) => c.tagName === cur.tagName);
        if (same.length > 1) part += ":nth-of-type(" + (same.indexOf(cur) + 1) + ")";
      }
      parts.unshift(part);
      cur = parent;
    }
    return parts.join(" > ");
  };
  const interactiveSelector = 'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="tab"], [role="textbox"], [role="checkbox"], [role="menuitem"], [contenteditable="true"]';
  const elements = [];
  for (const el of document.querySelectorAll(interactiveSelector)) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    const text = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 120);
    elements.push({
      selector: cssSelector(el),
      tagName: el.tagName.toLowerCase(),
      role: el.getAttribute("role") || null,
      label: el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("placeholder") || text || null,
      text,
      value: typeof el.value === "string" ? el.value.slice(0, 120) : null,
      href: el.getAttribute("href") || null,
      rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
    });
    if (elements.length >= 100) break;
  }
  const active = document.activeElement && document.activeElement !== document.body
    ? { tagName: document.activeElement.tagName.toLowerCase(), selector: cssSelector(document.activeElement) }
    : null;
  const textExcerpt = (document.body?.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 2400);
  return {
    url: location.href,
    title: document.title,
    readyState: document.readyState,
    viewport: { width: window.innerWidth, height: window.innerHeight, deviceScaleFactor: window.devicePixelRatio || 1 },
    activeElement: active,
    elements,
    textExcerpt,
  };
})()`;

export function buildClickScript(selector?: string, label?: string): string {
  return `(() => {
    const query = ${JSON.stringify({ selector: selector ?? null, label: label ?? null })};
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const s = getComputedStyle(el);
      return s.visibility !== "hidden" && s.display !== "none";
    };
    const queryAllDeep = (sel) => {
      const out = [];
      const seen = new Set();
      const visit = (root) => {
        try {
          for (const el of root.querySelectorAll(sel)) {
            if (!seen.has(el)) { seen.add(el); out.push(el); }
          }
        } catch {}
        for (const el of root.querySelectorAll("*")) {
          if (el.shadowRoot) visit(el.shadowRoot);
        }
      };
      visit(document);
      return out;
    };
    const labelledByText = (el) => {
      const ids = (el.getAttribute("aria-labelledby") || "").trim().split(/\\s+/).filter(Boolean);
      if (!ids.length) return "";
      return ids.map((id) => document.getElementById(id)?.textContent || "").join(" ").replace(/\\s+/g, " ").trim();
    };
    const labelOf = (el) => [
      el.getAttribute("aria-label"),
      labelledByText(el),
      el.getAttribute("title"),
      el.getAttribute("placeholder"),
      el.innerText,
      el.textContent,
      el.value,
    ]
      .filter((v) => typeof v === "string")
      .map((v) => v.replace(/\\s+/g, " ").trim().toLowerCase())
      .filter(Boolean);
    const shortSelector = (el) => {
      if (el.id) return "#" + CSS.escape(el.id);
      const testId = el.getAttribute("data-testid");
      if (testId) return '[data-testid="' + testId.replace(/"/g, '\\\\"') + '"]';
      const aria = el.getAttribute("aria-label");
      if (aria) return el.tagName.toLowerCase() + '[aria-label="' + aria.replace(/"/g, '\\\\"') + '"]';
      return el.tagName.toLowerCase();
    };
    let target = null;
    if (query.selector) {
      try {
        const matches = queryAllDeep(query.selector);
        target = matches.find(visible) || matches[0] || null;
      } catch {
        // selector might actually be a human label
      }
    }
    const want = (query.label || (!target && query.selector) || "").trim().toLowerCase();
    const candidates = queryAllDeep('a, button, input, textarea, select, [role="button"], [role="link"], [role="tab"], [role="menuitem"], label').filter(visible);
    if (!target && want) {
      target = candidates.find((el) => labelOf(el).some((v) => v === want))
        || candidates.find((el) => labelOf(el).some((v) => v.includes(want)));
    }
    if (!target) {
      const tokens = want.split(/\\s+/).filter((t) => t.length > 1);
      const ranked = candidates
        .map((el) => {
          const labels = labelOf(el);
          const display = (el.getAttribute("aria-label") || el.innerText || el.textContent || el.getAttribute("title") || el.value || "").replace(/\\s+/g, " ").trim().slice(0, 80);
          let score = 0;
          for (const tok of tokens) {
            if (labels.some((v) => v.includes(tok))) score += 2;
          }
          return { el, display, score };
        })
        .filter((item) => item.display)
        .sort((a, b) => b.score - a.score)
        .slice(0, 5)
        .map((item) => ({ tagName: item.el.tagName.toLowerCase(), label: item.display, selector: shortSelector(item.el) }));
      const hint = ranked.length > 0 ? " Closest interactive elements: " + ranked.map((c) => JSON.stringify(c.label)).join(", ") : "";
      return { ok: false, error: "Element not found: " + (query.selector || query.label) + hint, candidates: ranked };
    }
    target.scrollIntoView({ block: "center", inline: "center" });
    if (typeof target.focus === "function") target.focus();
    target.click();
    return {
      ok: true,
      url: location.href,
      title: document.title,
      tagName: target.tagName.toLowerCase(),
      text: (target.innerText || target.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 120),
    };
  })()`;
}

export function buildFillScript(selector: string | undefined, label: string | undefined, text: string): string {
  return `(() => {
    const query = ${JSON.stringify({ selector: selector ?? null, label: label ?? null, text })};
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const s = getComputedStyle(el);
      return s.visibility !== "hidden" && s.display !== "none";
    };
    const queryAllDeep = (sel) => {
      const out = [];
      const seen = new Set();
      const visit = (root) => {
        try {
          for (const el of root.querySelectorAll(sel)) {
            if (!seen.has(el)) { seen.add(el); out.push(el); }
          }
        } catch {}
        for (const el of root.querySelectorAll("*")) {
          if (el.shadowRoot) visit(el.shadowRoot);
        }
      };
      visit(document);
      return out;
    };
    const associatedLabel = (el) => {
      const parts = [];
      if (el.labels && el.labels.length) {
        for (const l of el.labels) parts.push(l.textContent || "");
      }
      const closestLabel = el.closest && el.closest("label");
      if (closestLabel) parts.push(closestLabel.textContent || "");
      const ids = (el.getAttribute("aria-labelledby") || "").trim().split(/\\s+/).filter(Boolean);
      for (const id of ids) parts.push(document.getElementById(id)?.textContent || "");
      return parts.join(" ").replace(/\\s+/g, " ").trim();
    };
    const labelOf = (el) => [
      el.getAttribute("aria-label"),
      associatedLabel(el),
      el.getAttribute("placeholder"),
      el.getAttribute("name"),
      el.getAttribute("title"),
      el.id,
    ]
      .filter((v) => typeof v === "string")
      .map((v) => v.replace(/\\s+/g, " ").trim().toLowerCase())
      .filter(Boolean);
    const shortSelector = (el) => {
      if (el.id) return "#" + CSS.escape(el.id);
      const name = el.getAttribute("name");
      if (name) return el.tagName.toLowerCase() + '[name="' + name.replace(/"/g, '\\\\"') + '"]';
      const placeholder = el.getAttribute("placeholder");
      if (placeholder) return el.tagName.toLowerCase() + '[placeholder="' + placeholder.replace(/"/g, '\\\\"') + '"]';
      return el.tagName.toLowerCase();
    };
    let target = null;
    if (query.selector) {
      try {
        const matches = queryAllDeep(query.selector);
        target = matches.find(visible) || matches[0] || null;
      } catch {}
    }
    const want = (query.label || (!target && query.selector) || "").trim().toLowerCase();
    const candidates = queryAllDeep('input, textarea, [contenteditable="true"], [role="textbox"]').filter(visible);
    if (!target && want) {
      target = candidates.find((el) => labelOf(el).some((v) => v === want))
        || candidates.find((el) => labelOf(el).some((v) => v.includes(want)));
    }
    if (!target) {
      const tokens = want.split(/\\s+/).filter((t) => t.length > 1);
      const ranked = candidates
        .map((el) => {
          const labels = labelOf(el);
          const display = (el.getAttribute("aria-label") || associatedLabel(el) || el.getAttribute("placeholder") || el.getAttribute("name") || el.id || "").replace(/\\s+/g, " ").trim().slice(0, 80);
          let score = 0;
          for (const tok of tokens) {
            if (labels.some((v) => v.includes(tok))) score += 2;
          }
          return { el, display, score };
        })
        .filter((item) => item.display)
        .sort((a, b) => b.score - a.score)
        .slice(0, 5)
        .map((item) => ({ tagName: item.el.tagName.toLowerCase(), label: item.display, selector: shortSelector(item.el) }));
      const hint = ranked.length > 0 ? " Closest editable elements: " + ranked.map((c) => JSON.stringify(c.label)).join(", ") : "";
      return { ok: false, error: "Editable element not found: " + (query.selector || query.label) + hint, candidates: ranked };
    }
    target.scrollIntoView({ block: "center", inline: "center" });
    if (typeof target.focus === "function") target.focus();
    if (target.isContentEditable) {
      target.textContent = query.text;
    } else {
      const proto = target instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(target, query.text);
      else target.value = query.text;
    }
    target.dispatchEvent(new Event("input", { bubbles: true }));
    target.dispatchEvent(new Event("change", { bubbles: true }));
    return {
      ok: true,
      url: location.href,
      title: document.title,
      tagName: target.tagName.toLowerCase(),
    };
  })()`;
}

export const SCOUT_BROWSER_CONTEXT_COOKIE = "scout_browser_context";
export const SCOUT_BROWSER_CONTEXT_GLOBAL = "__SCOUT_BROWSER_CONTEXT__";

export type ScoutBrowserPageContext = {
  managed: true;
  screen: "agent" | "live";
  virtualAgentSpace: boolean;
};

/**
 * Returns the canonical loopback origin when `url` targets a local host
 * surface (`127.0.0.1`, `localhost`, or `::1`). Returns null for all external
 * sites so private Scout browser-automation flags are never exposed off-host.
 */
export function localScoutBrowserContextOrigin(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const host = parsed.hostname.toLowerCase();
    if (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]") {
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
}

export function buildScoutBrowserContext(isAgentSpace: boolean): ScoutBrowserPageContext {
  return {
    managed: true,
    screen: isAgentSpace ? "agent" : "live",
    virtualAgentSpace: isAgentSpace,
  };
}

export function buildScoutBrowserContextScript(origin: string, context: ScoutBrowserPageContext): string {
  return `(() => { if (location.origin === ${JSON.stringify(origin)}) { window.${SCOUT_BROWSER_CONTEXT_GLOBAL} = Object.freeze(${JSON.stringify(context)}); } })();`;
}

export function createScoutNativeBrowserAdapter(options: ScoutNativeBrowserOptions = {}): BrowserAdapter {
  const supportDir = options.supportDir ?? join(homedir(), "Library/Application Support");
  const chromeUserDataDir = options.chromeUserDataDir
    ?? (process.platform === "darwin"
      ? join(supportDir, "Google/Chrome")
      : join(homedir(), ".config/google-chrome"));
  const defaultCdpPort = options.cdpPort
    ?? Number(process.env.SCOUT_BROWSER_DEBUG_PORT ?? process.env.ACTION_BROWSER_DEBUG_PORT ?? DEFAULT_CDP_PORT);
  const defaultProfile = options.defaultProfile ?? process.env.SCOUT_BROWSER_PROFILE ?? DEFAULT_PROFILE_NAME;
  const fetchImpl = options.fetchImpl ?? fetch;
  const resolveChromeOptions: ResolveChromeBinaryOptions = {
    supportDir,
    ...options.resolveChromeOptions,
  };
  const resolveManaged = () => resolveManagedChrome(options.chromeBin, resolveChromeOptions);

  async function discoverManagedProfiles(probeLive = false): Promise<BrowserProfileInfo[]> {
    const [scoutProfiles, actionProfiles] = await Promise.all([
      listProfileDir(join(supportDir, "Scout/ChromeProfiles"), "scout"),
      listProfileDir(join(supportDir, "Action/ChromeProfiles"), "action"),
    ]);
    const seen = new Set(scoutProfiles.map((p) => p.name));
    const merged = [...scoutProfiles, ...actionProfiles.filter((p) => !seen.has(p.name))];
    if (!probeLive) return merged;
    return Promise.all(merged.map(async (profile) => {
      const dir = existingProfileDir(supportDir, profile.name);
      if (!dir) return profile;
      const activePort = await readDevToolsActivePort(dir);
      if (!activePort) return profile;
      const hit = await probeCdpPort(activePort);
      if (!hit) return profile;
      return { ...profile, active: true, cdpPort: hit.port };
    }));
  }

  async function discoverProfiles(probeLive = false): Promise<{
    managed: BrowserProfileInfo[];
    regular: BrowserProfileInfo[];
    all: BrowserProfileInfo[];
  }> {
    const [managed, regular] = await Promise.all([
      discoverManagedProfiles(probeLive),
      readRegularChromeProfiles(chromeUserDataDir),
    ]);
    return { managed, regular, all: [...managed, ...regular] };
  }

  async function resolveProfileDir(profileName: string): Promise<string> {
    const existing = existingProfileDir(supportDir, profileName);
    if (existing) return existing;
    const scoutDir = join(supportDir, "Scout/ChromeProfiles", profileName);
    await mkdir(scoutDir, { recursive: true });
    return scoutDir;
  }

  async function profilePid(profileName: string): Promise<{ pid?: number }> {
    const dir = existingProfileDir(supportDir, profileName);
    const pid = dir ? await readProfileBrowserPid(dir) : null;
    return pid === null ? {} : { pid };
  }

  async function probeCdpPort(port: number): Promise<{ port: number; wsUrl?: string } | null> {
    try {
      const response = await fetchImpl(`http://127.0.0.1:${port}/json/version`, {
        signal: AbortSignal.timeout(1_200),
      });
      if (!response.ok) return null;
      const payload = (await response.json().catch(() => ({}))) as { webSocketDebuggerUrl?: string };
      return { port, wsUrl: payload.webSocketDebuggerUrl };
    } catch {
      return null;
    }
  }

  async function findLiveCdpPortForProfile(profileName: string): Promise<{ port: number; wsUrl?: string } | null> {
    for (const root of ["Scout/ChromeProfiles", "Action/ChromeProfiles"]) {
      const activePort = await readDevToolsActivePort(join(supportDir, root, profileName));
      if (activePort) {
        const hit = await probeCdpPort(activePort);
        if (hit) return hit;
      }
    }
    return null;
  }

  async function findLiveCdpPort(profileName?: string, explicit = false): Promise<{ port: number; wsUrl?: string; profile?: string } | null> {
    if (profileName) {
      const direct = await findLiveCdpPortForProfile(profileName);
      if (direct) return { ...direct, profile: profileName };
    }
    // Check whether any other managed profile currently owns defaultCdpPort.
    const managed = await discoverManagedProfiles(true);
    const activeProfiles = managed.filter((p) => p.active && p.cdpPort !== undefined);
    if (!explicit) {
      if (activeProfiles[0]) {
        const hit = await probeCdpPort(activeProfiles[0].cdpPort!);
        if (hit) return { ...hit, profile: activeProfiles[0].name };
      }
      const fallback = await probeCdpPort(defaultCdpPort);
      return fallback ? { ...fallback, profile: profileName ?? defaultProfile } : null;
    }
    // When an explicit profile was requested, never silently hijack a different running profile's port.
    const ownerOfDefault = activeProfiles.find((p) => p.cdpPort === defaultCdpPort && p.name !== profileName);
    if (ownerOfDefault) return null;
    const fallback = await probeCdpPort(defaultCdpPort);
    return fallback ? { ...fallback, profile: profileName } : null;
  }

  async function allocateCdpPort(): Promise<number> {
    const managed = await discoverManagedProfiles(true);
    const usedPorts = new Set(managed.map((p) => p.cdpPort).filter((p): p is number => typeof p === "number"));
    for (let offset = 0; offset < 20; offset += 1) {
      const candidate = defaultCdpPort + offset;
      if (usedPorts.has(candidate)) continue;
      const busy = await probeCdpPort(candidate);
      if (!busy) return candidate;
    }
    return defaultCdpPort;
  }

  async function defaultLaunchChrome(args: {
    chromeBin: string;
    profileDir: string;
    cdpPort: number;
    url?: string;
    background?: boolean;
    windowBounds?: BrowserWindowBounds;
  }): Promise<void> {
    const chromeArgs = [
      `--user-data-dir=${args.profileDir}`,
      `--remote-debugging-port=${args.cdpPort}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-timer-throttling",
      ...(args.windowBounds
        ? [
            `--window-position=${args.windowBounds.x},${args.windowBounds.y}`,
            `--window-size=${args.windowBounds.width},${args.windowBounds.height}`,
          ]
        : []),
      ...(args.url ? [args.url] : ["about:blank"]),
    ];
    if (process.platform === "darwin" && (args.background || Boolean(args.windowBounds))) {
      const appBundle = args.chromeBin.includes(".app/Contents/MacOS/")
        ? args.chromeBin.slice(0, args.chromeBin.indexOf(".app/Contents/MacOS/") + 4)
        : args.chromeBin;
      const child = spawn("open", ["-n", "-g", "-a", appBundle, "--args", ...chromeArgs], {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      return;
    }
    const child = spawn(args.chromeBin, chromeArgs, {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  }

  async function ensureCdpReady(
    profileName: string,
    explicitProfile: boolean,
    url?: string,
    background?: boolean,
    windowBounds?: BrowserWindowBounds,
  ): Promise<{ port: number; wsUrl?: string }> {
    const existing = await findLiveCdpPort(profileName, explicitProfile);
    if (existing) return existing;

    const resolved = resolveManaged();
    const chromeBin = resolved?.binary ?? null;
    if (!chromeBin) {
      throw new Error("No Chromium-based browser was found on this host. Install Chrome for Testing, Chromium, or Google Chrome, or set SCOUT_CHROME_BIN.");
    }
    const profileDir = await resolveProfileDir(profileName);
    const cdpPort = await allocateCdpPort();
    const launcher = options.launchChrome ?? defaultLaunchChrome;
    await launcher({ chromeBin, profileDir, cdpPort, url, background, windowBounds });

    const deadline = Date.now() + CHROME_LAUNCH_TIMEOUT_MS;
    while (Date.now() < deadline) {
      const activePort = (await readDevToolsActivePort(profileDir)) ?? cdpPort;
      const ready = await probeCdpPort(activePort);
      if (ready) return ready;
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`Managed Chrome launched with profile '${profileName}' but DevTools did not respond on port ${cdpPort}.`);
  }

  async function listPageTargets(port: number): Promise<CdpTarget[]> {
    const response = await fetchImpl(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) throw new Error(`Chrome CDP /json/list returned HTTP ${response.status}`);
    const targets = (await response.json()) as CdpTarget[];
    return targets.filter((t) => t.type === "page" && Boolean(t.webSocketDebuggerUrl));
  }

  async function pickTarget(port: number, request: BrowserActionRequest): Promise<CdpTarget> {
    const targets = await listPageTargets(port);
    if (targets.length === 0) {
      throw new Error("Managed Chrome has no open page tabs. Call scua_browser_open first.");
    }
    if (request.tabId) {
      const exact = targets.find((t) => t.id === request.tabId);
      if (exact) return exact;
    }
    if (request.url) {
      const matched = targets.find((t) => t.url === request.url || t.url.startsWith(request.url!));
      if (matched) return matched;
    }
    return targets[0]!;
  }

  async function openNewTab(port: number, url: string): Promise<CdpTarget> {
    const encoded = encodeURIComponent(url);
    for (const method of ["PUT", "GET"] as const) {
      try {
        const res = await fetchImpl(`http://127.0.0.1:${port}/json/new?${encoded}`, {
          method,
          signal: AbortSignal.timeout(5_000),
        });
        if (res.ok) {
          const target = (await res.json()) as CdpTarget;
          if (target.webSocketDebuggerUrl) return target;
        }
      } catch {
        // try fallback method
      }
    }
    const targets = await listPageTargets(port);
    if (targets[0]) return targets[0];
    throw new Error("Could not create a new tab in managed Chrome.");
  }

  const connectCdp = options.connectCdp ?? ((wsUrl: string) => CdpSession.connect(wsUrl));

  async function withPage<T>(target: CdpTarget, fn: (session: CdpSessionLike) => Promise<T>): Promise<T> {
    const session = await connectCdp(target.webSocketDebuggerUrl!);
    try {
      return await fn(session);
    } finally {
      session.close();
    }
  }

  async function defaultOpenRegularUrl(
    url: string,
    regularOptions?: { profileDirectory?: string; profileName?: string },
  ): Promise<void> {
    if (process.platform === "darwin") {
      if (regularOptions?.profileDirectory) {
        const chromeBin = resolveRegularChromeBinary(options.chromeBin, resolveChromeOptions);
        if (chromeBin) {
          // Invoking the Chrome binary directly hands off over Chrome's singleton IPC
          // to that exact profile window, whereas `open -a ... --args` drops `--args`
          // when Chrome is already running.
          const child = spawn(chromeBin, [`--profile-directory=${regularOptions.profileDirectory}`, url], {
            detached: true,
            stdio: "ignore",
          });
          child.unref();
          return;
        }
      }
      await execFileAsync("open", ["-a", "Google Chrome", url], { timeout: 5_000 });
      return;
    }
    if (regularOptions?.profileDirectory) {
      const chromeBin = resolveRegularChromeBinary(options.chromeBin, resolveChromeOptions);
      if (chromeBin) {
        const child = spawn(chromeBin, [`--profile-directory=${regularOptions.profileDirectory}`, url], {
          detached: true,
          stdio: "ignore",
        });
        child.unref();
        return;
      }
    }
    await execFileAsync("xdg-open", [url], { timeout: 5_000 });
  }

  function matchRegularProfile(
    requested: string | undefined,
    regularProfiles: BrowserProfileInfo[],
  ): { match: BrowserProfileInfo | null; error?: string } {
    if (!requested) {
      const lastUsed = regularProfiles.find((p) => p.active) ?? regularProfiles[0] ?? null;
      return { match: lastUsed };
    }
    const needle = requested.trim().toLowerCase();
    const byDir = regularProfiles.find((p) => p.directory?.toLowerCase() === needle);
    if (byDir) return { match: byDir };
    const byName = regularProfiles.find((p) => p.name.toLowerCase() === needle);
    if (byName) return { match: byName };
    if (regularProfiles.length > 0) {
      const choices = regularProfiles
        .map((p) => (p.directory && p.directory !== p.name ? `${p.name} (${p.directory})` : p.name))
        .join(", ");
      return {
        match: null,
        error: `Unknown regular Chrome profile '${requested}'. Available regular Chrome profiles: ${choices}.`,
      };
    }
    return {
      match: { name: requested.trim(), source: "chrome", mode: "regular", directory: requested.trim() },
    };
  }

  return {
    id: "scout-native",

    async health(): Promise<BrowserAdapterHealth> {
      const discovered = await discoverProfiles(true);
      const live = await findLiveCdpPort();
      const resolved = resolveManaged();
      const chromeBin = resolved?.binary ?? null;
      if (live) {
        return {
          id: "scout-native",
          available: true,
          mode: "managed",
          bridgeUrl: `http://127.0.0.1:${live.port}`,
          profiles: discovered.all,
          ...(resolved?.isolationWarning ? { reason: resolved.isolationWarning } : {}),
        };
      }
      const readyReason = chromeBin
        ? discovered.managed.length > 0
          ? "Managed non-headless Chrome ready (auto-launches on first open)."
          : `Non-headless Chrome ready (auto-creates '${defaultProfile}' profile on first open).`
        : "Google Chrome binary not found on this host.";
      return {
        id: "scout-native",
        available: Boolean(chromeBin),
        mode: "managed",
        bridgeUrl: `http://127.0.0.1:${defaultCdpPort}`,
        profiles: discovered.all,
        reason: resolved?.isolationWarning ? `${readyReason} Warning: ${resolved.isolationWarning}` : readyReason,
      };
    },

    async execute(request: BrowserActionRequest, lease?: BrowserLease): Promise<BrowserReceipt> {
      const at = Date.now();

      if (request.action === "profiles") {
        const discovered = await discoverProfiles(true);
        const activeManagedProfile = discovered.managed.find((p) => p.active)?.name ?? null;
        const resolved = resolveManaged();
        return {
          ok: true,
          action: "profiles",
          adapter: "scout-native",
          mode: "managed",
          leaseId: lease?.leaseId,
          controlAvailable: true,
          data: {
            profiles: discovered.all,
            managedProfiles: discovered.managed,
            regularProfiles: discovered.regular,
            activeManagedProfile,
            defaultProfile,
            ...(resolved
              ? {
                  managedBrowser: {
                    binary: resolved.binary,
                    bundleId: resolved.bundleId,
                    isolated: !resolved.sharesPersonalChromeBundle,
                    ...(resolved.isolationWarning ? { warning: resolved.isolationWarning } : {}),
                  },
                }
              : {}),
          },
          at,
        };
      }

      if (request.mode === "regular") {
        if (request.action === "open" && request.url) {
          try {
            const regularProfiles = await readRegularChromeProfiles(chromeUserDataDir);
            const resolved = matchRegularProfile(request.profile, regularProfiles);
            if (resolved.error) {
              return {
                ok: false,
                action: "open",
                adapter: "scout-native",
                mode: "regular",
                leaseId: lease?.leaseId,
                url: request.url,
                controlAvailable: false,
                error: resolved.error,
                data: { regularProfiles },
                at,
              };
            }
            const opener = options.openRegularUrl ?? defaultOpenRegularUrl;
            const profileDirectory = resolved.match?.directory;
            const profileName = resolved.match?.name;
            await opener(
              request.url,
              profileDirectory ? { profileDirectory, profileName } : undefined,
            );
            return {
              ok: true,
              action: "open",
              adapter: "scout-native",
              mode: "regular",
              leaseId: lease?.leaseId,
              url: request.url,
              controlAvailable: false,
              data: {
                ...(profileName ? { profile: profileName } : {}),
                ...(profileDirectory ? { profileDirectory } : {}),
                note: "Opened in regular Chrome (open-only handoff; use Scout Computer or Scout Browser Companion for DOM control).",
              },
              at,
            };
          } catch (error) {
            return {
              ok: false,
              action: "open",
              adapter: "scout-native",
              mode: "regular",
              leaseId: lease?.leaseId,
              url: request.url,
              controlAvailable: false,
              error: error instanceof Error ? error.message : String(error),
              at,
            };
          }
        }
        return {
          ok: false,
          action: request.action,
          adapter: "scout-native",
          mode: "regular",
          leaseId: lease?.leaseId,
          url: request.url,
          controlAvailable: false,
          error: "Regular Chrome is open-only; use managed Chrome (scout-native), Scout Browser Companion (scout-companion), or scua_* tools.",
          at,
        };
      }

      const explicitProfile = Boolean(request.profile);
      let profileName = request.profile ?? lease?.profile;
      if (!profileName) {
        const managed = await discoverManagedProfiles(true);
        profileName = managed.find((p) => p.active)?.name ?? defaultProfile;
      } else if (request.action === "open" && request.mode === undefined && !existingProfileDir(supportDir, profileName)) {
        // Guard against accidentally creating a blank managed profile when the caller named a regular Chrome profile.
        const regularProfiles = await readRegularChromeProfiles(chromeUserDataDir);
        const regularMatch = matchRegularProfile(profileName, regularProfiles).match;
        if (regularMatch) {
          return {
            ok: false,
            action: "open",
            adapter: "scout-native",
            mode: "managed",
            leaseId: lease?.leaseId,
            url: request.url,
            controlAvailable: true,
            error: `Profile '${profileName}' is a regular Chrome profile (${regularMatch.directory}), not a managed Chrome profile. Pass mode: "regular" to open it in regular Chrome, or pass mode: "managed" to create a new managed profile.`,
            data: { regularProfile: regularMatch },
            at,
          };
        }
      }

      try {
        if (request.action === "open") {
          if (!request.url) {
            return {
              ok: false,
              action: "open",
              adapter: "scout-native",
              mode: "managed",
              leaseId: lease?.leaseId,
              controlAvailable: true,
              error: "browser open requires a url.",
              at,
            };
          }
          const wasRunning = Boolean(await findLiveCdpPort(profileName, explicitProfile));
          const isAgentSpace = request.screen !== "live";
          const keepBackground = request.background ?? isAgentSpace;
          const cdp = await ensureCdpReady(profileName, explicitProfile, request.url, keepBackground, request.windowBounds);
          let target: CdpTarget;
          if (!wasRunning) {
            target = await pickTarget(cdp.port, { ...request, url: request.url });
          } else if (request.newTab) {
            target = await openNewTab(cdp.port, request.url);
          } else {
            const targets = await listPageTargets(cdp.port);
            target = targets[0] ?? await openNewTab(cdp.port, request.url);
          }
          const pageInfo = await withPage(target, async (session) => {
            await session.call("Page.enable");
            const localOrigin = localScoutBrowserContextOrigin(request.url!);
            if (localOrigin) {
              const browserContext = buildScoutBrowserContext(isAgentSpace);
              const cookieValue = isAgentSpace ? "managed:agent" : "managed:live";
              await session
                .call("Network.setCookie", {
                  name: SCOUT_BROWSER_CONTEXT_COOKIE,
                  value: cookieValue,
                  url: localOrigin,
                  path: "/",
                  sameSite: "Lax",
                })
                .catch(() => {});
              const contextScript = buildScoutBrowserContextScript(localOrigin, browserContext);
              await session
                .call("Page.addScriptToEvaluateOnNewDocument", { source: contextScript })
                .catch(() => {});
              await session.evaluate(contextScript).catch(() => {});
            }
            if (request.windowBounds) {
              const win = await session
                .call<{ windowId?: number }>("Browser.getWindowForTarget", { targetId: target.id })
                .catch(() => null);
              if (typeof win?.windowId === "number") {
                await session
                  .call("Browser.setWindowBounds", {
                    windowId: win.windowId,
                    bounds: {
                      left: request.windowBounds.x,
                      top: request.windowBounds.y,
                      width: request.windowBounds.width,
                      height: request.windowBounds.height,
                      windowState: "normal",
                    },
                  })
                  .catch(() => {});
              }
            }
            if (!keepBackground) {
              await session.call("Page.bringToFront").catch(() => {});
            }
            if (wasRunning && !request.newTab && target.url !== request.url) {
              try {
                await session.call("Page.navigate", { url: request.url! });
              } catch (navError) {
                const msg = navError instanceof Error ? navError.message : String(navError);
                if (!/timed out/i.test(msg)) throw navError;
                // Slow dev routes can finish DOM load even when Page.navigate stalls waiting on subresources.
                const probed = await session.evaluate<{ readyState: string; url: string; title: string }>(
                  "({ readyState: document.readyState, url: location.href, title: document.title })",
                ).catch(() => null);
                if (!probed || probed.url === "about:blank") {
                  throw navError;
                }
                return probed;
              }
            }
            // Wait briefly for initial DOM ready so immediate snapshot/screenshot sees the page.
            const waitDeadline = Date.now() + 4_000;
            while (Date.now() < waitDeadline) {
              const state = await session.evaluate<{ readyState: string; url: string; title: string }>(
                "({ readyState: document.readyState, url: location.href, title: document.title })",
              ).catch(() => null);
              if (state && state.readyState !== "loading" && (state.url !== "about:blank" || request.url === "about:blank")) {
                return state;
              }
              await new Promise((resolve) => setTimeout(resolve, 150));
            }
            return session.evaluate<{ readyState: string; url: string; title: string }>(
              "({ readyState: document.readyState, url: location.href, title: document.title })",
            );
          });
          const resolved = resolveManaged();
          return {
            ok: true,
            action: "open",
            adapter: "scout-native",
            mode: "managed",
            leaseId: lease?.leaseId,
            url: pageInfo.url || request.url,
            title: pageInfo.title,
            controlAvailable: true,
            data: {
              tabId: target.id,
              cdpPort: cdp.port,
              profile: profileName,
              ...(resolved
                ? {
                    bundleId: resolved.bundleId,
                    ...(resolved.isolationWarning ? { isolationWarning: resolved.isolationWarning } : {}),
                  }
                : {}),
              // The browser process, so the agent screen can take this instance alone.
              ...(await profilePid(profileName)),
            },
            at,
          };
        }

        const cdp = await findLiveCdpPort(profileName, explicitProfile);
        if (!cdp) {
          if (request.action === "close") {
            return {
              ok: true,
              action: "close",
              adapter: "scout-native",
              mode: "managed",
              leaseId: lease?.leaseId,
              controlAvailable: false,
              data: {
                closed: request.scope === "browser" ? "browser" : "tab",
                alreadyClosed: true,
                profile: profileName,
              },
              at,
            };
          }
          return {
            ok: false,
            action: request.action,
            adapter: "scout-native",
            mode: "managed",
            leaseId: lease?.leaseId,
            controlAvailable: false,
            error: `Managed Chrome is not running for profile '${profileName}'. Call scua_browser_open first.`,
            at,
          };
        }

        if (request.action === "tabs") {
          const targets = await listPageTargets(cdp.port);
          return {
            ok: true,
            action: "tabs",
            adapter: "scout-native",
            mode: "managed",
            leaseId: lease?.leaseId,
            controlAvailable: true,
            data: {
              cdpPort: cdp.port,
              profile: cdp.profile ?? profileName,
              tabs: targets.map((t, idx) => ({ id: t.id, title: t.title, url: t.url, active: idx === 0 })),
            },
            at,
          };
        }

        if (request.action === "close") {
          if (request.scope === "browser" && cdp.wsUrl) {
            const browserSession = await connectCdp(cdp.wsUrl);
            try {
              await browserSession.call("Browser.close");
            } finally {
              browserSession.close();
            }
            return {
              ok: true,
              action: "close",
              adapter: "scout-native",
              mode: "managed",
              leaseId: lease?.leaseId,
              controlAvailable: true,
              data: { closed: "browser", cdpPort: cdp.port },
              at,
            };
          }
          const target = await pickTarget(cdp.port, request);
          await fetchImpl(`http://127.0.0.1:${cdp.port}/json/close/${encodeURIComponent(target.id)}`, {
            signal: AbortSignal.timeout(3_000),
          });
          return {
            ok: true,
            action: "close",
            adapter: "scout-native",
            mode: "managed",
            leaseId: lease?.leaseId,
            url: target.url,
            title: target.title,
            controlAvailable: true,
            data: { closed: "tab", tabId: target.id },
            at,
          };
        }

        const target = await pickTarget(cdp.port, request);

        if (request.action === "snapshot") {
          const snapshot = await withPage(target, (session) =>
            session.evaluate<{
              url: string;
              title: string;
              viewport?: { width: number; height: number; deviceScaleFactor?: number };
              elements: unknown[];
              textExcerpt: string;
            }>(SNAPSHOT_SCRIPT),
          );
          return {
            ok: true,
            action: "snapshot",
            adapter: "scout-native",
            mode: "managed",
            leaseId: lease?.leaseId,
            url: snapshot.url,
            title: snapshot.title,
            viewport: snapshot.viewport,
            controlAvailable: true,
            snapshot,
            data: { tabId: target.id, elementCount: snapshot.elements.length },
            at,
          };
        }

        if (request.action === "click") {
          const retryMs = options.interactionRetryMs ?? 1_500;
          const pollMs = Math.max(10, options.interactionRetryPollMs ?? 150);
          const script = buildClickScript(request.selector, request.label);
          const result = await withPage(target, async (session) => {
            const deadline = Date.now() + Math.max(0, retryMs);
            let latest = await session.evaluate<{ ok: boolean; error?: string; url?: string; title?: string; tagName?: string; text?: string; candidates?: unknown[] }>(script);
            while (!latest.ok && Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, pollMs));
              latest = await session.evaluate<{ ok: boolean; error?: string; url?: string; title?: string; tagName?: string; text?: string; candidates?: unknown[] }>(script);
            }
            return latest;
          });
          return {
            ok: result.ok,
            action: "click",
            adapter: "scout-native",
            mode: "managed",
            leaseId: lease?.leaseId,
            url: result.url ?? target.url,
            title: result.title ?? target.title,
            controlAvailable: true,
            data: result,
            error: result.ok ? undefined : (result.error ?? "Click failed"),
            at,
          };
        }

        if (request.action === "fill") {
          const retryMs = options.interactionRetryMs ?? 1_500;
          const pollMs = Math.max(10, options.interactionRetryPollMs ?? 150);
          const script = buildFillScript(request.selector, request.label, request.text ?? "");
          const result = await withPage(target, async (session) => {
            const deadline = Date.now() + Math.max(0, retryMs);
            let latest = await session.evaluate<{ ok: boolean; error?: string; url?: string; title?: string; tagName?: string; candidates?: unknown[] }>(script);
            while (!latest.ok && Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, pollMs));
              latest = await session.evaluate<{ ok: boolean; error?: string; url?: string; title?: string; tagName?: string; candidates?: unknown[] }>(script);
            }
            return latest;
          });
          return {
            ok: result.ok,
            action: "fill",
            adapter: "scout-native",
            mode: "managed",
            leaseId: lease?.leaseId,
            url: result.url ?? target.url,
            title: result.title ?? target.title,
            controlAvailable: true,
            data: result,
            error: result.ok ? undefined : (result.error ?? "Fill failed"),
            at,
          };
        }

        if (request.action === "resize") {
          await withPage(target, async (session) => {
            if (request.reset || !request.viewport) {
              await session.call("Emulation.clearDeviceMetricsOverride");
            } else {
              await session.call("Emulation.setDeviceMetricsOverride", {
                width: request.viewport.width,
                height: request.viewport.height,
                deviceScaleFactor: request.viewport.deviceScaleFactor ?? 2,
                mobile: Boolean(request.viewport.mobile),
              });
            }
          });
          return {
            ok: true,
            action: "resize",
            adapter: "scout-native",
            mode: "managed",
            leaseId: lease?.leaseId,
            url: target.url,
            title: target.title,
            viewport: request.reset ? undefined : request.viewport,
            controlAvailable: true,
            data: { reset: Boolean(request.reset), tabId: target.id },
            at,
          };
        }

        if (request.action === "screenshot") {
          const shot = await withPage(target, async (session) => {
            await session.call("Page.enable");
            const { data } = await session.call<{ data: string }>("Page.captureScreenshot", {
              format: "png",
            });
            const meta = await session.evaluate<{ url: string; title: string }>(
              "({ url: location.href, title: document.title })",
            ).catch(() => ({ url: target.url, title: target.title }));
            return { data, ...meta };
          });
          const outPath = request.outputPath?.trim()
            || join(tmpdir(), `scout-browser-${at}.png`);
          const bytes = Buffer.from(shot.data, "base64");
          await mkdir(dirname(outPath), { recursive: true });
          await writeFile(outPath, bytes);
          return {
            ok: true,
            action: "screenshot",
            adapter: "scout-native",
            mode: "managed",
            leaseId: lease?.leaseId,
            url: shot.url,
            title: shot.title,
            controlAvailable: true,
            artifactPath: outPath,
            data: { bytes: bytes.length, tabId: target.id },
            at,
          };
        }

        return {
          ok: false,
          action: request.action,
          adapter: "scout-native",
          mode: "managed",
          leaseId: lease?.leaseId,
          url: target.url,
          controlAvailable: true,
          error: `Action '${request.action}' is not supported by scout-native.`,
          at,
        };
      } catch (error) {
        return {
          ok: false,
          action: request.action,
          adapter: "scout-native",
          mode: "managed",
          leaseId: lease?.leaseId,
          url: request.url,
          controlAvailable: false,
          error: error instanceof Error ? error.message : String(error),
          at,
        };
      }
    },
  };
}
