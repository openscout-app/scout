import {
  existsSync,
  lstatSync,
  readdirSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
  watch,
} from "node:fs";
import { homedir, uptime } from "node:os";
import { dirname, join } from "node:path";
import { resolveOpenScoutPairingHomeForEnv } from "./support-paths.js";

export const SCOUT_PAIRING_SUPERVISOR_INTENT_FILE = "supervisor.json";
export const SCOUT_PAIRING_RUNTIME_PID_FILE = "runtime.pid";
export const SCOUT_PAIRING_SUPERVISOR_PID_FILE = "supervisor.pid";

export type ScoutPairingControlAction = "start" | "stop" | "restart";
export type ScoutPairingDesiredState = "running" | "stopped";

export type ScoutPairingSupervisorIntent = {
  desiredState: ScoutPairingDesiredState | null;
  restartGeneration: number;
};

export type ScoutPairingSupervisorPaths = {
  rootDir: string;
  intentPath: string;
  runtimePidPath: string;
  supervisorPidPath: string;
};

type PairingIntentRecord = {
  policy?: PairingPolicy;
  desiredState?: ScoutPairingDesiredState;
  restartGeneration?: number;
};

export function resolveScoutPairingSupervisorPaths(
  env: NodeJS.ProcessEnv = process.env,
): ScoutPairingSupervisorPaths {
  const rootDir = resolveOpenScoutPairingHomeForEnv(env);
  return {
    rootDir,
    intentPath: join(rootDir, SCOUT_PAIRING_SUPERVISOR_INTENT_FILE),
    runtimePidPath: join(rootDir, SCOUT_PAIRING_RUNTIME_PID_FILE),
    supervisorPidPath: join(rootDir, SCOUT_PAIRING_SUPERVISOR_PID_FILE),
  };
}

export function readScoutPairingSupervisorIntent(
  intentPath: string = resolveScoutPairingSupervisorPaths().intentPath,
): ScoutPairingSupervisorIntent {
  const intent = readPairingIntent(intentPath);
  return {
    desiredState: intent.desiredState === "running" || intent.desiredState === "stopped"
      ? intent.desiredState
      : null,
    restartGeneration: validRestartGeneration(intent.restartGeneration),
  };
}

export function updateScoutPairingSupervisorIntent(
  action: ScoutPairingControlAction,
  intentPath: string = resolveScoutPairingSupervisorPaths().intentPath,
): ScoutPairingSupervisorIntent {
  const intent = readPairingIntent(intentPath);
  if (action === "restart" && intent.desiredState === undefined) intent.policy = "automatic";
  if (action === "stop") delete intent.policy;
  else if (intent.policy === "disabled") intent.policy = "automatic";
  intent.desiredState = action === "stop" ? "stopped" : "running";
  if (action === "restart") {
    intent.restartGeneration = Math.max(
      Date.now(),
      validRestartGeneration(intent.restartGeneration) + 1,
    );
  }
  writePairingIntent(intentPath, intent);
  return readScoutPairingSupervisorIntent(intentPath);
}

// Absorbs small clock steps right after boot, so a pid file from this boot still counts.
const PID_FILE_BOOT_SLACK_MS = 30_000;

function currentBootTimeMs(): number | null {
  try {
    const seconds = uptime();
    return Number.isFinite(seconds) && seconds > 0 ? Date.now() - seconds * 1000 : null;
  } catch {
    return null;
  }
}

/**
 * True when the file at `path` was last written before this boot. When the boot
 * time cannot be read, the file counts as current.
 */
export function isScoutPairingFileFromPreviousBoot(
  path: string,
  bootTimeMs: number | null = currentBootTimeMs(),
): boolean {
  if (bootTimeMs === null) return false;
  try {
    return statSync(path).mtimeMs < bootTimeMs - PID_FILE_BOOT_SLACK_MS;
  } catch {
    return false;
  }
}

/**
 * The pid recorded at `path`, or null. A file written before this boot names a
 * process that ended with the previous boot, and the pid may now belong to any
 * process, so it counts as absent.
 */
export function readScoutPairingProcessPid(path: string): number | null {
  if (!existsSync(path)) return null;
  try {
    if (isScoutPairingFileFromPreviousBoot(path)) return null;
    const pid = Number.parseInt(readFileSync(path, "utf8").trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function isScoutPairingProcessRunning(pid: number | null): boolean {
  if (!pid || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function readLiveScoutPairingSupervisorPid(
  supervisorPidPath: string = resolveScoutPairingSupervisorPaths().supervisorPidPath,
): number | null {
  const pid = readScoutPairingProcessPid(supervisorPidPath);
  return isScoutPairingProcessRunning(pid) ? pid : null;
}

export function claimScoutPairingSupervision(
  pid: number = process.pid,
  supervisorPidPath: string = resolveScoutPairingSupervisorPaths().supervisorPidPath,
): void {
  const currentPid = readLiveScoutPairingSupervisorPid(supervisorPidPath);
  if (currentPid && currentPid !== pid) {
    throw new Error(`Scout pairing is already supervised by pid ${currentPid}.`);
  }
  mkdirSync(dirname(supervisorPidPath), { recursive: true });
  writeFileAtomically(supervisorPidPath, `${pid}\n`);
}

export function releaseScoutPairingSupervision(
  pid: number = process.pid,
  supervisorPidPath: string = resolveScoutPairingSupervisorPaths().supervisorPidPath,
): void {
  if (readScoutPairingProcessPid(supervisorPidPath) !== pid) return;
  rmSync(supervisorPidPath, { force: true });
}

function readPairingIntent(intentPath: string): PairingIntentRecord {
  if (!existsSync(intentPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(intentPath, "utf8")) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { desiredState: "stopped" };
    }
    const intent = parsed as PairingIntentRecord;
    if (intent.policy === "automatic" || intent.policy === "always-on") intent.desiredState = "running";
    else if (intent.policy === "disabled") intent.desiredState = "stopped";
    else if (intent.policy !== undefined) return { desiredState: "stopped" };
    if (intent.desiredState !== "running" && intent.desiredState !== "stopped") {
      intent.desiredState = "stopped";
    }
    return intent;
  } catch {
    return { desiredState: "stopped" };
  }
}

function writePairingIntent(intentPath: string, intent: PairingIntentRecord): void {
  mkdirSync(dirname(intentPath), { recursive: true });
  writeFileAtomically(intentPath, `${JSON.stringify(intent, null, 2)}\n`);
}

function writeFileAtomically(path: string, contents: string): void {
  const temporaryPath = `${path}.${process.pid}.${Date.now()}.tmp`;
  try {
    writeFileSync(temporaryPath, contents);
    renameSync(temporaryPath, path);
  } finally {
    rmSync(temporaryPath, { force: true });
  }
}

function validRestartGeneration(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0
    ? value
    : 0;
}

export type PairingPolicy = "automatic" | "always-on" | "disabled";
export type PairingExecution = "stopped" | "starting" | "listening" | "active" | "draining";

export function pairingPolicy(paths = resolveScoutPairingSupervisorPaths()): PairingPolicy {
  const intent = readPairingIntent(paths.intentPath);
  if (intent.desiredState === "stopped") return "disabled";
  return intent.policy ?? (intent.desiredState === "running" ? "always-on" : "automatic");
}

export function setPairingPolicy(policy: PairingPolicy, paths = resolveScoutPairingSupervisorPaths()) {
  writePairingIntent(paths.intentPath, {
    policy, desiredState: policy === "disabled" ? "stopped" : "running",
    restartGeneration: readScoutPairingSupervisorIntent(paths.intentPath).restartGeneration,
  });
}

export function pairingIdleGraceMs() {
  const value = Number(process.env.OPENSCOUT_PAIRING_IDLE_MS);
  return Number.isSafeInteger(value) && value > 0 ? value : 105_000;
}

// Local IPC authenticated by the OS user. No HTTP endpoint, bearer in argv,
// or shared read-modify-write lease list. Each caller owns one random ticket.
function leaseDirectory(root: string) {
  const dir = join(root, "wake-leases");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stat = lstatSync(dir);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) {
    throw new Error("Pairing wake directory must be private to the supervisor user");
  }
  return dir;
}

// The two-second reconcile tick remains the fallback for dropped events.
export function watchPairingLeases(root: string, wake: () => void) {
  const watcher = watch(leaseDirectory(root), { persistent: false }, wake);
  watcher.on("error", () => watcher.close());
  return watcher;
}

export function hasPairingLease(root: string, now = Date.now()) {
  if (!existsSync(join(root, "wake-leases"))) return false;
  const dir = leaseDirectory(root);
  let live = false;
  for (const name of readdirSync(dir)) {
    const match = /^(\d+)-[a-f0-9-]{36}$/.exec(name);
    if (!match) continue;
    const path = join(dir, name);
    if (Number(match[1]) <= now) rmSync(path, { force: true });
    else {
      const stat = lstatSync(path, { throwIfNoEntry: false });
      if (stat?.isFile() && stat.uid === process.getuid?.() && !(stat.mode & 0o077)) live = true;
    }
  }
  return live;
}

// Inject the Bun-only activity database probe: the control client and
// pairing authority capsule also use this module under Node.
export async function pairingDemand(paths: ScoutPairingSupervisorPaths, hasLiveActivityPushTokens: () => boolean) {
  const policy = pairingPolicy(paths);
  if (policy !== "automatic") return policy === "always-on";
  if (hasPairingLease(paths.rootDir)) return true;
  return (await import("./pairing-obligations.js")).hasPersistentPairingDuty(paths.rootDir, hasLiveActivityPushTokens);
}

export function publishPairingExecution(state: PairingExecution, paths = resolveScoutPairingSupervisorPaths()) {
  writeFileAtomically(join(paths.rootDir, "execution.json"), JSON.stringify({ pid: process.pid, state }));
}

export function pairingExecution(paths = resolveScoutPairingSupervisorPaths()): PairingExecution {
  const pid = readScoutPairingProcessPid(paths.runtimePidPath);
  if (!isScoutPairingProcessRunning(pid)) return "stopped";
  try {
    const report = JSON.parse(readFileSync(join(paths.rootDir, "execution.json"), "utf8"));
    if (report.pid === pid) return report.state;
  } catch { /* Listener has not reported readiness yet. */ }
  return "starting";
}

const waking = new Map<string, Promise<void>>();
export async function ensurePairingRunning(paths = resolveScoutPairingSupervisorPaths(), ttlMs = 300_000) {
  if (!readLiveScoutPairingSupervisorPid(paths.supervisorPidPath)) throw new Error("Start scout-base before pairing");
  if (pairingPolicy(paths) === "disabled") throw new Error("Enable pairing before opening a window");
  if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0 || ttlMs > 300_000) throw new Error("Invalid pairing lease TTL");
  const expiresAt = Date.now() + ttlMs;
  const path = join(leaseDirectory(paths.rootDir), `${expiresAt}-${crypto.randomUUID()}`);
  writeFileSync(path, "", { flag: "wx", mode: 0o600 });
  const release = () => rmSync(path, { force: true });
  let ready = waking.get(paths.rootDir);
  if (!ready) {
    ready = (async () => {
      const deadline = Date.now() + 12_000;
      while (Date.now() < deadline) {
        const state = pairingExecution(paths);
        if (state === "listening" || state === "active") return;
        await new Promise(resolve => setTimeout(resolve, 40));
      }
      throw new Error("Pairing listener not ready after 12s; check pairing.stderr.log and relay settings");
    })().finally(() => waking.delete(paths.rootDir));
    waking.set(paths.rootDir, ready);
  }
  try {
    await ready;
    if (expiresAt <= Date.now()) throw new Error("Pairing wake lease expired during startup");
    return { expiresAt, release };
  } catch (error) {
    release();
    throw error;
  }
}
