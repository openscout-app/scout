import { execFile } from "node:child_process";
import { access, stat } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const SCOUT_COMPUTER_BUNDLE_ID = "app.openscout.scout.computer";
export const SCOUT_COMPUTER_LAUNCHD_LABEL = "app.openscout.scout.computer";
export const SCOUT_COMPUTER_STANDARD_BUNDLES = [
  "/Applications/Scout.app/Contents/Library/LoginItems/ScoutComputer.app",
  "/Applications/Scout Desktop.app/Contents/Library/LoginItems/ScoutComputer.app",
] as const;

const EXECUTABLE_RELATIVE = join("Contents", "MacOS", "ScoutComputer");
const DEFAULT_COOLDOWN_MS = 5_000;

export type ComputerBundleResolution =
  | { ok: true; bundlePath: string; executablePath: string; skippedBroken: string[] }
  | { ok: false; error: string; skippedBroken: string[] };

export type ComputerLauncherState = "idle" | "starting" | "ready" | "not_installed" | "failed";

export type ComputerStartResult =
  | { ok: true; started: boolean; alreadyRunning: boolean; state: "ready" | "starting"; method: "already_running" | "launchd" | "open"; bundlePath?: string }
  | { ok: false; code: "host_agent_not_installed" | "host_agent_starting" | "host_agent_unsupported" | "host_agent_unavailable"; detail: string; bundlePath?: string };

export type ComputerLauncherDeps = {
  platform?: string;
  env?: NodeJS.ProcessEnv;
  uid?: number | null;
  isDirectory?: (path: string) => Promise<boolean>;
  isExecutable?: (path: string) => Promise<boolean>;
  tryLaunchdKickstart?: (label: string, uid: number) => Promise<boolean>;
  launchBundle?: (bundlePath: string) => Promise<void>;
  probeReady: () => Promise<boolean>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  cooldownMs?: number;
};

async function defaultIsDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

async function defaultIsExecutable(path: string): Promise<boolean> {
  try {
    const info = await stat(path);
    if (!info.isFile()) return false;
    await access(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function defaultTryLaunchdKickstart(label: string, uid: number): Promise<boolean> {
  const target = `gui/${uid}/${label}`;
  try {
    await execFileAsync("/bin/launchctl", ["print", target], { timeout: 2_000 });
  } catch {
    return false;
  }
  try {
    await execFileAsync("/bin/launchctl", ["kickstart", target], { timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

async function defaultLaunchBundle(bundlePath: string): Promise<void> {
  // `-g -j` launches hidden in the background without stealing focus.
  await execFileAsync("/usr/bin/open", ["-g", "-j", "-a", bundlePath, "--args", "agent"], {
    timeout: 10_000,
  });
}

/** Opens a `scout-computer://setup?...` URL on macOS so the compact native setup card surfaces. */
export async function openScoutComputerSetupUrl(url: string): Promise<void> {
  if (process.platform !== "darwin") return;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (
    parsed.protocol !== "scout-computer:"
    || parsed.hostname !== "setup"
    || (parsed.pathname !== "" && parsed.pathname !== "/")
    || parsed.username !== ""
    || parsed.password !== ""
    || parsed.port !== ""
  ) {
    return;
  }
  await execFileAsync("/usr/bin/open", [parsed.toString()], { timeout: 5_000 });
}

export async function resolveScoutComputerBundlePath(
  env: Record<string, string | undefined> = process.env,
  deps: Pick<ComputerLauncherDeps, "isDirectory" | "isExecutable"> = {},
): Promise<ComputerBundleResolution> {
  const isDirectory = deps.isDirectory ?? defaultIsDirectory;
  const isExecutable = deps.isExecutable ?? defaultIsExecutable;

  const override = env.SCOUT_COMPUTER_APP_PATH?.trim();
  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (value: string) => {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    candidates.push(trimmed);
  };

  if (override) {
    add(override);
  } else {
    // Only check standard /Applications installs (never Spotlight/mdfind) so dev builds are not launched accidentally.
    for (const bundle of SCOUT_COMPUTER_STANDARD_BUNDLES) add(bundle);
  }

  const skippedBroken: string[] = [];
  for (const bundlePath of candidates) {
    if (!(await isDirectory(bundlePath))) continue;
    const executablePath = join(bundlePath, EXECUTABLE_RELATIVE);
    if (await isExecutable(executablePath)) {
      return { ok: true, bundlePath, executablePath, skippedBroken };
    }
    skippedBroken.push(bundlePath);
  }

  if (skippedBroken.length > 0) {
    return {
      ok: false,
      skippedBroken,
      error: `ScoutComputer.app at ${skippedBroken[0]} has no executable (it may be mid-rebuild or damaged). Wait for any active build to finish or run \`scout desktop install\`.`,
    };
  }

  return {
    ok: false,
    skippedBroken,
    error: override
      ? `ScoutComputer.app not found at SCOUT_COMPUTER_APP_PATH (${override}). Correct the path or unset SCOUT_COMPUTER_APP_PATH.`
      : "ScoutComputer.app is not installed in /Applications. Run `scout desktop install` or set SCOUT_COMPUTER_APP_PATH.",
  };
}

export type ScoutComputerLauncher = {
  readonly state: ComputerLauncherState;
  readonly lastError: string | null;
  ensureStarted(options?: { wait?: boolean; timeoutMs?: number }): Promise<ComputerStartResult>;
};

export function createScoutComputerLauncher(deps: ComputerLauncherDeps): ScoutComputerLauncher {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const uid = deps.uid !== undefined ? deps.uid : (typeof process.getuid === "function" ? process.getuid() : null);
  const tryKickstart = deps.tryLaunchdKickstart ?? defaultTryLaunchdKickstart;
  const launchBundle = deps.launchBundle ?? defaultLaunchBundle;
  const sleep = deps.sleep ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
  const now = deps.now ?? (() => Date.now());
  const cooldownMs = deps.cooldownMs ?? DEFAULT_COOLDOWN_MS;

  let state: ComputerLauncherState = "idle";
  let lastError: string | null = null;
  let lastAttemptAt = 0;
  let inFlight: Promise<ComputerStartResult> | null = null;

  async function waitUntilReady(timeoutMs: number): Promise<boolean> {
    const deadline = now() + timeoutMs;
    while (now() < deadline) {
      await sleep(250);
      if (await deps.probeReady().catch(() => false)) {
        state = "ready";
        lastError = null;
        return true;
      }
    }
    return false;
  }

  async function performStart(wait: boolean, timeoutMs: number): Promise<ComputerStartResult> {
    if (platform !== "darwin") {
      state = "not_installed";
      lastError = "Scout Computer requires macOS.";
      return { ok: false, code: "host_agent_unsupported", detail: lastError };
    }

    if (await deps.probeReady().catch(() => false)) {
      state = "ready";
      lastError = null;
      return { ok: true, started: false, alreadyRunning: true, state: "ready", method: "already_running" };
    }

    // Avoid launch storms if an immediate previous launch is still starting or just failed.
    if (state === "starting" && now() - lastAttemptAt < cooldownMs) {
      if (wait && await waitUntilReady(timeoutMs)) {
        return { ok: true, started: true, alreadyRunning: false, state: "ready", method: "open" };
      }
      return {
        ok: false,
        code: "host_agent_starting",
        detail: "Scout Computer is starting on demand. Retry shortly.",
      };
    }

    state = "starting";
    lastAttemptAt = now();
    lastError = null;

    // 1. Prefer launchd socket-activated/managed LaunchAgent when loaded.
    let method: "launchd" | "open" = "open";
    let bundlePath: string | undefined;
    const kickstarted = uid !== null && await tryKickstart(SCOUT_COMPUTER_LAUNCHD_LABEL, uid).catch(() => false);
    if (kickstarted) {
      method = "launchd";
    } else {
      const resolved = await resolveScoutComputerBundlePath(env, deps);
      if (!resolved.ok) {
        state = "not_installed";
        lastError = resolved.error;
        return { ok: false, code: "host_agent_not_installed", detail: resolved.error };
      }
      bundlePath = resolved.bundlePath;
      try {
        await launchBundle(bundlePath);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        state = "failed";
        lastError = `Failed to launch ScoutComputer.app at ${bundlePath}: ${message}`;
        return { ok: false, code: "host_agent_unavailable", detail: lastError, bundlePath };
      }
    }

    if (!wait) {
      return { ok: true, started: true, alreadyRunning: false, state: "starting", method, ...(bundlePath ? { bundlePath } : {}) };
    }

    if (await waitUntilReady(timeoutMs)) {
      return { ok: true, started: true, alreadyRunning: false, state: "ready", method, ...(bundlePath ? { bundlePath } : {}) };
    }

    return {
      ok: false,
      code: "host_agent_starting",
      detail: `Scout Computer was launched${bundlePath ? ` (${bundlePath})` : ""} and is still starting; retry shortly or run \`scout computer doctor\`.`,
      ...(bundlePath ? { bundlePath } : {}),
    };
  }

  return {
    get state() { return state; },
    get lastError() { return lastError; },
    async ensureStarted(options = {}) {
      const wait = options.wait ?? true;
      const timeoutMs = options.timeoutMs ?? 6_000;
      if (inFlight) return inFlight;
      inFlight = performStart(wait, timeoutMs).finally(() => { inFlight = null; });
      return inFlight;
    },
  };
}
