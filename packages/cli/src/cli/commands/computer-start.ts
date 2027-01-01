import { execFile } from "node:child_process";
import { access, stat } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ScoutComputerClient } from "@openscout/runtime";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

const execFileAsync = promisify(execFile);

const USAGE = "Usage: scout computer start [--no-wait] [--timeout <seconds>] [--json]";
const BUNDLE_ID = "app.openscout.scout.computer";
const STANDARD_BUNDLES = [
  "/Applications/Scout.app/Contents/Library/LoginItems/ScoutComputer.app",
  "/Applications/Scout Desktop.app/Contents/Library/LoginItems/ScoutComputer.app",
];
const EXECUTABLE_RELATIVE = join("Contents", "MacOS", "ScoutComputer");
const DEFAULT_TIMEOUT_MS = 15_000;
const POLL_INTERVAL_MS = 300;

export { COMPUTER_START_HINT } from "../../lib/core/computer.ts";

export type ComputerStartDependencies = {
  platform: string;
  isExecutable: (path: string) => Promise<boolean>;
  isDirectory: (path: string) => Promise<boolean>;
  findBundlesByIdentifier: () => Promise<string[]>;
  launchBundle: (bundlePath: string) => Promise<void>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  /** Set when `scout computer start --on <host>` targets a remote mesh host. */
  remoteHost?: string;
};

export type ComputerBundleResolution =
  | { ok: true; bundlePath: string; executablePath: string; skippedBroken: string[] }
  | { ok: false; error: string; skippedBroken: string[] };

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

async function defaultFindBundlesByIdentifier(): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync(
      "/usr/bin/mdfind",
      [`kMDItemCFBundleIdentifier == '${BUNDLE_ID}'`],
      { timeout: 3_000 },
    );
    return stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.endsWith(".app"));
  } catch {
    return [];
  }
}

async function defaultLaunchBundle(bundlePath: string): Promise<void> {
  // `-g` launches in the background without stealing focus from the operator's active app.
  await execFileAsync("/usr/bin/open", ["-g", "-a", bundlePath, "--args", "agent"], {
    timeout: 10_000,
  });
}

export async function resolveScoutComputerBundle(
  env: Record<string, string | undefined>,
  deps: Pick<ComputerStartDependencies, "isDirectory" | "isExecutable" | "findBundlesByIdentifier">,
): Promise<ComputerBundleResolution> {
  const override = env.SCOUT_COMPUTER_APP_PATH?.trim();
  const candidates: string[] = [];
  const seen = new Set<string>();
  const addCandidate = (path: string) => {
    const trimmed = path.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    candidates.push(trimmed);
  };

  if (override) {
    addCandidate(override);
  } else {
    for (const bundle of STANDARD_BUNDLES) addCandidate(bundle);
    for (const discovered of await deps.findBundlesByIdentifier()) addCandidate(discovered);
  }

  const skippedBroken: string[] = [];
  for (const bundlePath of candidates) {
    if (!(await deps.isDirectory(bundlePath))) continue;
    const executablePath = join(bundlePath, EXECUTABLE_RELATIVE);
    if (await deps.isExecutable(executablePath)) {
      return { ok: true, bundlePath, executablePath, skippedBroken };
    }
    skippedBroken.push(bundlePath);
  }

  if (skippedBroken.length > 0) {
    return {
      ok: false,
      skippedBroken,
      error: `ScoutComputer.app at ${skippedBroken[0]} has no executable (it may be mid-rebuild or damaged). Wait for any active build to finish or reinstall Scout Desktop.`,
    };
  }

  return {
    ok: false,
    skippedBroken,
    error: override
      ? `ScoutComputer.app not found at SCOUT_COMPUTER_APP_PATH (${override}). Correct the path or unset SCOUT_COMPUTER_APP_PATH.`
      : "ScoutComputer.app not found. Install Scout Desktop or set SCOUT_COMPUTER_APP_PATH.",
  };
}

function parseStartArgs(args: string[]) {
  let wait = true;
  let timeoutMs = DEFAULT_TIMEOUT_MS;

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? "";
    if (arg === "--help" || arg === "-h") {
      return null;
    }
    if (arg === "--json") continue;
    if (arg === "--wait") { wait = true; continue; }
    if (arg === "--no-wait") { wait = false; continue; }
    if (arg === "--timeout" || arg.startsWith("--timeout=")) {
      const raw = arg.includes("=") ? arg.slice(arg.indexOf("=") + 1) : args[++i];
      const seconds = Number(raw);
      if (!Number.isFinite(seconds) || seconds <= 0) {
        throw new ScoutCliError("--timeout must be a positive number of seconds");
      }
      timeoutMs = Math.round(seconds * 1_000);
      continue;
    }
    throw new ScoutCliError(`unknown option for scout computer start: ${arg}\n${USAGE}`);
  }

  return { wait, timeoutMs };
}

export async function runComputerStartCommand(
  context: ScoutCommandContext,
  args: string[],
  client: Pick<ScoutComputerClient, "status" | "start">,
  overrides: Partial<ComputerStartDependencies> = {},
  restart?: { previousAgents: number[] },
): Promise<void> {
  const parsed = parseStartArgs(args);
  if (!parsed) {
    context.output.writeText(USAGE);
    return;
  }
  const { wait, timeoutMs } = parsed;
  const { remoteHost, ...localOverrides } = overrides;
  const hasLocalOverrides = Object.keys(localOverrides).some(key => !["platform", "now", "sleep"].includes(key));
  const deps: ComputerStartDependencies = {
    platform: process.platform,
    isDirectory: defaultIsDirectory,
    isExecutable: defaultIsExecutable,
    findBundlesByIdentifier: defaultFindBundlesByIdentifier,
    launchBundle: defaultLaunchBundle,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    ...localOverrides,
    ...(remoteHost ? { remoteHost } : {}),
  };

  if (!remoteHost && deps.platform !== "darwin") {
    throw new ScoutCliError("Scout Computer requires macOS. For web browsing on this host, use `scout browser open <url> --direct --mode managed`.");
  }

  // The launcher exits before its agent. Even --no-wait must issue a start
  // instead of accepting the outgoing agent's cached "already running" reply.
  const restartDeadline = deps.now() + timeoutMs;
  const remaining = () => {
    if (!restart) return timeoutMs;
    const ms = restartDeadline - deps.now();
    if (ms <= 0) throw new ScoutCliError("Could not verify a replacement Computer agent in time. Check scout computer status.");
    return ms;
  };
  const status = async () => {
    if (!restart) return client.status().catch(() => null);
    while (true) {
      remaining();
      const current = await client.status({ forceRefresh: true }).catch(() => null);
      const budget = remaining();
      if (current && (!current.agentConnected
        || (current.build?.pid && !restart.previousAgents.includes(current.build.pid)))) return current;
      await deps.sleep(Math.min(POLL_INTERVAL_MS, budget));
    }
  };
  const initial = await status();
  if (initial?.available && initial.agentConnected) {
    const payload = {
      ok: true,
      started: false,
      alreadyRunning: true,
      agentConnected: true,
      permissions: initial.permissions,
    };
    context.output.writeValue(payload, () => "Scout Computer is already running and connected.");
    return;
  }

  // Prefer the runtime's policy-enforced `/v1/host-agent/computer/start` (or remote RPC) route when available.
  if (typeof client.start === "function" && (!hasLocalOverrides || remoteHost)) {
    const start = client.start.bind(client);
    const requestStart = () => start({
      wait,
      timeoutMs: remaining(),
      agent: context.env.OPENSCOUT_AGENT?.trim() || undefined,
    }).catch(() => null);
    let runtimeStart = await requestStart();
    // Even a "started" reply can come from a launch already in progress.
    // Verify a replacement for every waited restart and for any claim that
    // an agent was already running. Only request another start if disconnected.
    while (restart && runtimeStart?.ok && (wait || (runtimeStart.data as { alreadyRunning?: boolean })?.alreadyRunning)) {
      if ((await status())?.agentConnected) break;
      await deps.sleep(Math.min(POLL_INTERVAL_MS, remaining()));
      runtimeStart = await requestStart();
    }
    if (runtimeStart) {
      const code = (runtimeStart.data as { code?: unknown } | undefined)?.code;
      if (runtimeStart.ok) {
        const data = (runtimeStart.data ?? {}) as Record<string, unknown>;
        const payload = {
          ok: true,
          started: data.started !== false,
          alreadyRunning: data.alreadyRunning === true,
          agentConnected: data.reachable !== false && data.state !== "starting",
          ...(typeof data.bundlePath === "string" ? { bundlePath: data.bundlePath } : {}),
          ...(typeof data.method === "string" ? { method: data.method } : {}),
        };
        context.output.writeValue(payload, () =>
          payload.alreadyRunning
            ? "Scout Computer is already running and connected."
            : payload.agentConnected
              ? `Scout Computer started and connected${payload.bundlePath ? ` (${payload.bundlePath})` : ""}.`
              : `Launched Scout Computer${payload.bundlePath ? ` (${payload.bundlePath})` : ""}. Run \`scout computer status\` to confirm connection.`,
        );
        return;
      }
      if (remoteHost || code === "computer_policy_denied" || code === "host_agent_not_installed" || code === "host_agent_starting") {
        throw new ScoutCliError(runtimeStart.error ?? `Scout Computer could not be started${remoteHost ? ` on ${remoteHost}` : ""}.`);
      }
    } else if (remoteHost) {
      throw new ScoutCliError(`Scout Computer could not be started on ${remoteHost}: runtime did not answer.`);
    }
  } else if (remoteHost) {
    throw new ScoutCliError(`Scout Computer could not be started on ${remoteHost}: start is unsupported by this client.`);
  }

  const resolved = await resolveScoutComputerBundle(context.env, deps);
  if (!resolved.ok) {
    throw new ScoutCliError(`${resolved.error}\nFor web browsing without Scout Computer, pass --direct (--screen live) to \`scout browser\`.`);
  }

  if (restart) remaining();
  try {
    await deps.launchBundle(resolved.bundlePath);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ScoutCliError(`Failed to launch ScoutComputer.app at ${resolved.bundlePath}: ${message}`);
  }

  if (!wait) {
    const payload = {
      ok: true,
      started: true,
      alreadyRunning: false,
      agentConnected: false,
      bundlePath: resolved.bundlePath,
    };
    context.output.writeValue(payload, () => `Launched Scout Computer (${resolved.bundlePath}). Run \`scout computer status\` to confirm connection.`);
    return;
  }

  const deadline = restart ? restartDeadline : deps.now() + timeoutMs;
  let lastStatus = initial;
  while (deps.now() < deadline) {
    await deps.sleep(Math.min(POLL_INTERVAL_MS, remaining()));
    lastStatus = await status();
    if (lastStatus?.available && lastStatus.agentConnected) {
      const payload = {
        ok: true,
        started: true,
        alreadyRunning: false,
        agentConnected: true,
        bundlePath: resolved.bundlePath,
        permissions: lastStatus.permissions,
      };
      context.output.writeValue(payload, () => `Scout Computer started and connected (${resolved.bundlePath}).`);
      return;
    }
  }

  const payload = {
    ok: false,
    started: true,
    alreadyRunning: false,
    agentConnected: false,
    bundlePath: resolved.bundlePath,
    error: `Launched ${resolved.bundlePath}, but the host agent did not connect within ${Math.round(timeoutMs / 1000)}s.`,
    next: 'Run `scout computer doctor` (or `open "scout-computer://setup"` if permissions are pending), or browse directly with `scout browser open <url> --direct --mode managed`.',
  };
  if (context.output.mode === "json") {
    context.output.writeValue(payload, () => "");
    return;
  }
  throw new ScoutCliError(`${payload.error}\n${payload.next}`);
}

export type ComputerStopDependencies = {
  /** PIDs of running Scout Computer processes. */
  listPids: () => Promise<number[]>;
  signal: (pid: number, signal: NodeJS.Signals) => void;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
};

async function defaultListComputerPids(name: "ScoutComputer" | "ScoutComputerAgent" = "ScoutComputer"): Promise<number[]> {
  try {
    const { stdout } = await execFileAsync("/usr/bin/pgrep", ["-x", name], { timeout: 3_000 });
    return stdout.split("\n").map((line) => Number(line.trim())).filter((pid) => Number.isInteger(pid) && pid > 0);
  } catch {
    return []; // pgrep exits 1 when nothing matches.
  }
}

/**
 * Stop every Scout Computer process and wait for it to exit: SIGTERM first,
 * SIGKILL for whatever is left after the grace period. Returns the PIDs stopped.
 */
export async function stopScoutComputer(
  overrides: Partial<ComputerStopDependencies> = {},
  graceMs = 5_000,
): Promise<number[]> {
  const deps: ComputerStopDependencies = {
    listPids: defaultListComputerPids,
    signal: (pid, signal) => { try { process.kill(pid, signal); } catch { /* already gone */ } },
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now: () => Date.now(),
    ...overrides,
  };
  const pids = await deps.listPids();
  if (pids.length === 0) return [];
  for (const pid of pids) deps.signal(pid, "SIGTERM");
  const deadline = deps.now() + graceMs;
  let remaining = pids;
  while (deps.now() < deadline) {
    const running = new Set(await deps.listPids());
    remaining = pids.filter((pid) => running.has(pid));
    if (remaining.length === 0) return pids;
    await deps.sleep(POLL_INTERVAL_MS);
  }
  for (const pid of remaining) deps.signal(pid, "SIGKILL");
  return pids;
}

type Launchctl = (args: string[]) => Promise<string>;

const launchctl: Launchctl = async (args) =>
  (await execFileAsync("/bin/launchctl", args, { timeout: 10_000 })).stdout;

async function launchdJob(run: Launchctl, target: string) {
  try {
    const output = await run(["print", target]);
    return { pid: Number(/^\s*pid = (\d+)\s*$/m.exec(output)?.[1]) || null };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code?.toString() === "113" ||
        /could not find service/i.test(String(error))) return null;
    throw error;
  }
}

const RESTART_USAGE = "Usage: scout computer restart [--timeout <seconds>] [--json]";

/**
 * Quit Scout Computer and start it again. macOS reads privacy grants such as
 * Accessibility when a process starts, so a permission granted while Scout
 * Computer runs is seen only after a restart.
 */
export async function runComputerRestartCommand(
  context: ScoutCommandContext,
  args: string[],
  client: Pick<ScoutComputerClient, "status" | "start">,
  overrides: Partial<ComputerStartDependencies & ComputerStopDependencies> & { launchctl?: Launchctl; listAgentPids?: () => Promise<number[]> } = {},
): Promise<void> {
  if (args.includes("--help") || args.includes("-h")) {
    context.output.writeText(RESTART_USAGE);
    return;
  }
  if ((overrides.platform ?? process.platform) !== "darwin") {
    throw new ScoutCliError("Scout Computer requires macOS.");
  }
  const { listPids, listAgentPids, signal, launchctl: run = launchctl, ...startOverrides } = overrides;
  const { timeoutMs, wait } = parseStartArgs(args)!;
  const target = `gui/${process.getuid!()}/${BUNDLE_ID}`;
  const previous = await launchdJob(run, target);
  if (previous) {
    await run(["kickstart", "-k", target]);
    if (!wait) {
      context.output.writeValue({ requested: true, target }, () => "Requested Scout Computer restart through launchd.");
      return;
    }
    const now = overrides.now ?? Date.now;
    const sleep = overrides.sleep ?? ((ms: number) => new Promise(resolve => setTimeout(resolve, ms)));
    const deadline = now() + timeoutMs;
    do {
      const pid = (await launchdJob(run, target))?.pid;
      if (pid && pid !== previous.pid) {
        const status = await client.status({ forceRefresh: true }).catch(() => null);
        const build = status?.build;
        if (status?.available && status.agentConnected && build?.pid === pid && build.version && !build.mismatch) {
          context.output.writeValue({ ok: true, previousPid: previous.pid, pid, version: build.version },
            () => `Restarted Scout Computer via launchd (pid ${pid}, version ${build.version}).`);
          return;
        }
      }
      await sleep(POLL_INTERVAL_MS);
    } while (now() < deadline);
    throw new ScoutCliError(`Could not verify a new connected PID and version for ${target}. Check scout computer status and launchctl print ${target}.`);
  }
  // The app launcher owns the browser bridge. Its agent is a separate process
  // and can still answer status for a short time after the launcher exits.
  const previousAgent = (await client.status({ forceRefresh: true }).catch(() => null))?.build?.pid;
  // A stalled agent may not answer the first probe. Snapshot any local agent
  // PIDs before stopping the launcher so an empty baseline can recover too.
  const previousAgents = previousAgent ? [previousAgent]
    : await (listAgentPids ? listAgentPids() : defaultListComputerPids("ScoutComputerAgent"));
  const stopped = await stopScoutComputer({
    ...(listPids ? { listPids } : {}),
    ...(signal ? { signal } : {}),
    ...(overrides.sleep ? { sleep: overrides.sleep } : {}),
    ...(overrides.now ? { now: overrides.now } : {}),
  });
  if (context.output.mode !== "json") {
    context.output.writeText(stopped.length > 0
      ? `Stopped Scout Computer (pid ${stopped.join(", ")}).`
      : "Scout Computer was not running.");
  }
  await runComputerStartCommand(context, args, client, startOverrides, stopped.length ? { previousAgents } : undefined);
}
