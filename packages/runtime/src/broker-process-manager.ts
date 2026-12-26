import { enforceBunVersion } from "../bin/bun-preflight.mjs";
import { type BrokerServiceMode, type BrokerServiceConfig, resolveBrokerServiceConfig, resolveBrokerServiceAdapter } from "./broker-service-config.js";
export * from "./broker-service-config.js";
import type { RuntimeEnv } from "./portable-types.js";
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type {
  ScoutBrokerHealthPayload,
  ScoutBrokerStorageStatus,
  ScoutBrokerBuildIdentity,
  ScoutBrokerChildServiceSnapshots,
  ScoutBrokerJsonRequestTrace,
} from "./broker-api.js";
import { requestScoutBrokerJsonWithTrace } from "./broker-api.js";
import { CONTROL_PLANE_SCHEMA_VERSION } from "./schema-version.js";
import { openControlPlaneSqliteDatabase } from "./sqlite-adapter.js";
import {
  defaultOpenScoutControlHome,
  defaultOpenScoutSupportDirectory,
  resolveOpenScoutSupportPaths,
} from "./support-paths.js";
import {
  applyOpenScoutInstanceEnvironment,
  assertOpenScoutInstanceIsolation,
  deriveOpenScoutInstanceLayout,
  resolveOpenScoutInstanceName,
} from "./instance.js";
import {
  assertSystemctlOk,
  assertSystemdUnitOwnership,
  buildSystemdUserUnitSpec,
  systemdUserLingerWarning,
  readSystemdUserUnitState,
  removeSystemdUserUnit,
  renderSystemdUserUnit,
  runSystemctlUser,
  systemdUserUnitDirectory,
  writeSystemdUserUnit,
  withOperatorUnitEnvironment,
  type SystemctlRunner,
} from "./systemd-user-service.js";
import {
  DEFAULT_ADVERTISE_SCOPE,
  MESH_BIND_CONFIG_FILE,
  isLoopbackHost,
  meshBindConfigPath,
  readPersistedAdvertiseScope,
  resolveAdvertiseScope,
  writePersistedAdvertiseScope,
  type BrokerAdvertiseScope,
  type MeshBindPersistedConfig,
  type PersistedAdvertiseScopeReader,
} from "./broker-advertise-scope.js";
export {
  DEFAULT_ADVERTISE_SCOPE,
  MESH_BIND_CONFIG_FILE,
  isLoopbackHost,
  meshBindConfigPath,
  readPersistedAdvertiseScope,
  resolveAdvertiseScope,
  writePersistedAdvertiseScope,
  type BrokerAdvertiseScope,
  type MeshBindPersistedConfig,
  type PersistedAdvertiseScopeReader,
};
import { managedInstallSourceForPath, managedLaunchAgentInstall, recordManagedInstall } from "./managed-installs.js";
import { isTmpPath } from "./broker-socket-path.js";
export { buildDefaultBrokerSocketPath, resolveBrokerSocketPathForBaseUrl } from "./broker-socket-path.js";
import { resolveBrokerControlUrl } from "./local-config.js";
import {
  expandHomePath,
  isExecutablePath,
  resolveExecutableFromSearch,
} from "./tool-resolution.js";
import {
  type RuntimeServiceAdapterKind,
} from "./runtime-adapters.js";

enforceBunVersion();

export type BrokerHealthTransport = ScoutBrokerJsonRequestTrace["transport"] | "in_process";

export type BrokerHealthSnapshot = {
  state?: string;
  durationMs?: number;
  reachable: boolean;
  ok: boolean;
  checkedAt: number;
  transport?: BrokerHealthTransport;
  socketPath?: string;
  socketFallbackError?: string;
  nodeId?: string;
  meshId?: string;
  build?: ScoutBrokerBuildIdentity;
  services?: ScoutBrokerChildServiceSnapshots;
  storage?: ScoutBrokerStorageStatus;
  counts?: {
    nodes: number;
    actors: number;
    agents: number;
    agentRecords?: number;
    rawAgentRecords?: number;
    configuredAgents?: number;
    scoutManagedAgents?: number;
    currentAgentRegistrations?: number;
    localAgentRegistrations?: number;
    remoteAgentRegistrations?: number;
    staleAgentRegistrations?: number;
    retiredAgentRegistrations?: number;
    oneTimeAgentCards?: number;
    persistentAgentCards?: number;
    conversations: number;
    messages: number | null;
    flights: number;
    collaborationRecords: number;
  };
  error?: string;
};

export type BrokerRuntimeFreshness = {
  state: "current" | "pinned" | "stale" | "unverified" | string;
  intentional: boolean;
  basis: string;
  reasonCode: string | null;
  artifactCommit: string | null;
  expectedCommit: string | null;
  pin: string | null;
  pinReason: string | null;
  manifestPath: string | null;
  version: string | null;
  actualBuiltAt: string | null;
  expectedBuiltAt: string | null;
  /** @deprecated Use actualBuiltAt. */
  builtAt: string | null;
  sourceDirty: boolean | null;
  detail: string;
};

export type BrokerServiceStatus = {
  serviceAdapter?: RuntimeServiceAdapterKind;
  /** OPENSCOUT_INSTANCE this status describes (`prod` unless isolated). */
  instance?: string;
  label: string;
  mode: BrokerServiceMode;
  launchAgentPath: string;
  bootoutCommand: string;
  brokerUrl: string;
  brokerSocketPath: string;
  supportDirectory: string;
  runtimeDirectory: string;
  controlHome: string;
  stdoutLogPath: string;
  stderrLogPath: string;
  installed: boolean;
  loaded: boolean;
  pid: number | null;
  launchdState: string | null;
  lastExitStatus: number | null;
  usesLaunchAgent: boolean;
  reachable: boolean;
  health: BrokerHealthSnapshot;
  runtimeFreshness?: BrokerRuntimeFreshness;
  lastLogLine: string | null;
  /** Non-fatal service advisories (for example systemd lingering off). */
  warnings?: string[];
};

export type BrokerServiceCommand = "install" | "start" | "stop" | "restart" | "uninstall" | "status";

/** Same-machine broker API URL — ~/.openscout/config.json (+ env overlays). */
export function resolveScoutBrokerControlUrl(
  _config: BrokerServiceConfig = resolveBrokerServiceConfig(),
): string {
  return resolveBrokerControlUrl();
}

/**
 * The config a persistent service (launchd plist, systemd unit) should carry.
 * Remote-install sessions point OPENSCOUT_SUPPORT_DIRECTORY / CONTROL_HOME at
 * transient /tmp dirs that do not survive a reboot; a service definition gets
 * the durable instance defaults instead. The running process keeps honouring
 * its explicit env (resolveBrokerServiceConfig).
 */
export function persistentBrokerServiceConfig(config: BrokerServiceConfig): BrokerServiceConfig {
  const supportTransient = isTmpPath(config.supportDirectory);
  const controlTransient = isTmpPath(config.controlHome);
  if (!supportTransient && !controlTransient) return config;
  const supportDirectory = supportTransient ? defaultOpenScoutSupportDirectory() : config.supportDirectory;
  const runtimeDirectory = join(supportDirectory, "runtime");
  const logsDirectory = join(supportDirectory, "logs", "broker");
  return {
    ...config,
    supportDirectory,
    runtimeDirectory,
    logsDirectory,
    stdoutLogPath: join(logsDirectory, "stdout.log"),
    stderrLogPath: join(logsDirectory, "stderr.log"),
    controlHome: controlTransient ? defaultOpenScoutControlHome() : config.controlHome,
    brokerSocketPath: isTmpPath(config.brokerSocketPath)
      ? deriveOpenScoutInstanceLayout().brokerSocketPath
      : config.brokerSocketPath,
  };
}

type ScoutdCommand = {
  path: string;
  source: "env" | "package" | "workspace" | "path";
};

type NativeServiceStatus = Record<string, unknown> & {
  health?: unknown;
};

type HeadlessBrokerHealthReader = (
  config: BrokerServiceConfig,
) => Promise<{
  health: ScoutBrokerHealthPayload;
  trace: ScoutBrokerJsonRequestTrace;
}>;

function executableCandidate(path: string | undefined | null): string | null {
  return isExecutablePath(path) ? path : null;
}

function resolveExecutableName(name: string): string | null {
  return resolveExecutableFromSearch({ names: [name] })?.path ?? null;
}

function resolveEnvExecutable(value: string | undefined): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  if (trimmed.includes("/") || trimmed.startsWith(".")) {
    const expanded = resolve(expandHomePath(trimmed));
    return executableCandidate(expanded);
  }
  return resolveExecutableName(trimmed);
}

function findWorkspaceRootFromRuntimeDir(runtimePackageDir: string): string | null {
  let current = resolve(runtimePackageDir);
  while (true) {
    if (
      existsSync(join(current, "Cargo.toml"))
      && existsSync(join(current, "crates", "scoutd", "Cargo.toml"))
    ) {
      return current;
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function workspaceScoutdAllowed(): boolean {
  const raw = process.env.OPENSCOUT_ALLOW_WORKSPACE_SCOUTD?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

/** macOS ships a native supervisor. Other platforms must not resolve or spawn it. */
export function nativeSupervisorNotApplicableDetail(platform: NodeJS.Platform = process.platform): string {
  return platform === "linux"
    ? "native supervisor: not applicable on linux"
    : `native supervisor: not applicable on ${platform}`;
}

const SCOUTD_PLATFORM_PACKAGE_SHORT_NAMES: Partial<Record<string, string>> = {
  "darwin-arm64": "scoutd-darwin-arm64",
};

export function scoutdPlatformPackageShortName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | null {
  return SCOUTD_PLATFORM_PACKAGE_SHORT_NAMES[`${platform}-${arch}`] ?? null;
}

function platformScoutdCandidates(runtimePackageDir: string): string[] {
  const shortName = scoutdPlatformPackageShortName();
  if (!shortName) return [];

  const candidates: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string | null) => {
    if (!candidate) return;
    const normalized = resolve(candidate);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      candidates.push(normalized);
    }
  };

  add(join(runtimePackageDir, "node_modules", "@openscout", shortName, "bin", "scoutd"));
  add(join(dirname(runtimePackageDir), shortName, "bin", "scoutd"));
  let current = resolve(runtimePackageDir);
  while (true) {
    add(join(current, "node_modules", "@openscout", shortName, "bin", "scoutd"));
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return candidates;
}

export function resolveScoutdCommand(config: BrokerServiceConfig = resolveBrokerServiceConfig()): ScoutdCommand | null {
  if (process.platform !== "darwin") return null;

  const explicit = resolveEnvExecutable(process.env.OPENSCOUT_SCOUTD_BIN);
  if (explicit) {
    return { path: explicit, source: "env" };
  }

  const workspaceRoot = findWorkspaceRootFromRuntimeDir(config.runtimePackageDir);
  const platformShortName = scoutdPlatformPackageShortName();
  const packageCandidates = [
    join(config.runtimePackageDir, "bin", "scoutd"),
    join(config.runtimePackageDir, "native", "scoutd"),
    join(config.runtimePackageDir, "scoutd"),
    ...platformScoutdCandidates(config.runtimePackageDir),
    workspaceRoot ? join(workspaceRoot, "packages", "cli", "bin", "scoutd") : null,
    workspaceRoot && platformShortName
      ? join(workspaceRoot, "packages", platformShortName, "bin", "scoutd")
      : null,
    workspaceRoot ? join(workspaceRoot, "packages", "runtime", "bin", "scoutd") : null,
    join(config.runtimeDirectory, "scoutd"),
    join(dirname(config.runtimePackageDir), "scout", "bin", "scoutd"),
  ];
  for (const candidate of packageCandidates) {
    const resolved = executableCandidate(candidate);
    if (resolved) {
      return { path: resolved, source: "package" };
    }
  }

  const fromPath = resolveExecutableName("scoutd");
  if (fromPath) {
    return { path: fromPath, source: "path" };
  }

  if (workspaceRoot && workspaceScoutdAllowed()) {
    for (const candidate of [
      join(workspaceRoot, "target", "release", "scoutd"),
      join(workspaceRoot, "target", "debug", "scoutd"),
    ]) {
      const resolved = executableCandidate(candidate);
      if (resolved) {
        return { path: resolved, source: "workspace" };
      }
    }
  }

  return null;
}

function nativeServiceEnvironment(serviceConfig: BrokerServiceConfig, scoutdPath: string): RuntimeEnv {
  const config = persistentBrokerServiceConfig(serviceConfig);
  const env: RuntimeEnv = {
    ...process.env,
    OPENSCOUT_SCOUTD_BIN: scoutdPath,
    // Pinned on every service child: checkout code never takes a dev default.
    OPENSCOUT_INSTANCE: resolveOpenScoutInstanceName(),
    OPENSCOUT_RUNTIME_PACKAGE_DIR: config.runtimePackageDir,
    OPENSCOUT_SUPPORT_DIRECTORY: config.supportDirectory,
    OPENSCOUT_CONTROL_HOME: config.controlHome,
    OPENSCOUT_BROKER_HOST: config.brokerHost,
    OPENSCOUT_BROKER_PORT: String(config.brokerPort),
    OPENSCOUT_BROKER_URL: config.brokerUrl,
    OPENSCOUT_BROKER_SOCKET_PATH: config.brokerSocketPath,
    OPENSCOUT_BROKER_SERVICE_MODE: config.mode,
    OPENSCOUT_BROKER_SERVICE_LABEL: config.label,
    OPENSCOUT_SERVICE_LABEL: config.label,
    OPENSCOUT_ADVERTISE_SCOPE: config.advertiseScope,
  };
  if (config.bunExecutable) {
    env.OPENSCOUT_BUN_BIN = config.bunExecutable;
  }
  if (config.coreAgents.length > 0) {
    env.OPENSCOUT_CORE_AGENTS = config.coreAgents.join(",");
  }
  return env;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

function readBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function readHealthTransport(value: unknown): BrokerHealthTransport | undefined {
  return value === "unix_socket" || value === "http" || value === "in_process" ? value : undefined;
}

function readRuntimeFreshness(value: unknown): BrokerRuntimeFreshness | undefined {
  if (!isRecord(value)) return undefined;
  const state = readString(value.state);
  const basis = readString(value.basis);
  const detail = readString(value.detail);
  if (!state || !basis || !detail) return undefined;
  return {
    state,
    intentional: readBoolean(value.intentional) ?? false,
    basis,
    reasonCode: readString(value.reasonCode) ?? null,
    artifactCommit: readString(value.artifactCommit) ?? null,
    expectedCommit: readString(value.expectedCommit) ?? null,
    pin: readString(value.pin) ?? null,
    pinReason: readString(value.pinReason) ?? null,
    manifestPath: readString(value.manifestPath) ?? null,
    version: readString(value.version) ?? null,
    actualBuiltAt: readString(value.actualBuiltAt) ?? readString(value.builtAt) ?? null,
    expectedBuiltAt: readString(value.expectedBuiltAt) ?? null,
    builtAt: readString(value.builtAt) ?? readString(value.actualBuiltAt) ?? null,
    sourceDirty: readBoolean(value.sourceDirty) ?? null,
    detail,
  };
}

function readNativeStorageStatus(health: Record<string, unknown>): ScoutBrokerStorageStatus | undefined {
  let storage = health.storage;
  // scoutd forwards the HTTP payload as a JSON string, not flattened fields.
  if (!isRecord(storage) && typeof health.body === "string") {
    try { storage = JSON.parse(health.body)?.storage; } catch { return undefined; }
  }
  if (!isRecord(storage) || !isRecord(storage.journal)) return undefined;
  const journal = storage.journal;
  if (journal.state === "ok") return { journal: { state: "ok" } };
  if (journal.state !== "failing" || readNumber(journal.since) === undefined
    || readNumber(journal.lastFailedAt) === undefined || readNumber(journal.failures) === undefined
    || typeof journal.error !== "string" || (journal.code !== null && typeof journal.code !== "string")) return undefined;
  return { journal: journal as ScoutBrokerStorageStatus["journal"] };
}

function readNativeChildServices(health: Record<string, unknown>): ScoutBrokerChildServiceSnapshots | undefined {
  if (isRecord(health.services)) return health.services as ScoutBrokerChildServiceSnapshots;
  if (typeof health.body !== "string") return undefined;
  try {
    const services = JSON.parse(health.body)?.services;
    return isRecord(services) ? services as ScoutBrokerChildServiceSnapshots : undefined;
  } catch { return undefined; }
}

function normalizeNativeServiceStatus(input: NativeServiceStatus, config: BrokerServiceConfig): BrokerServiceStatus {
  const healthRecord = isRecord(input.health) ? input.health : {};
  const healthReachable = readBoolean(healthRecord.reachable) ?? readBoolean(input.reachable) ?? false;
  const healthOk = readBoolean(healthRecord.ok)
    ?? (typeof input.health === "boolean" ? input.health : undefined)
    ?? false;
  const healthError = readString(healthRecord.error) ?? readString(input.healthError);
  const healthTransport = readHealthTransport(healthRecord.transport) ?? readHealthTransport(input.healthTransport);
  const healthNodeId = readString(healthRecord.nodeId);
  const healthMeshId = readString(healthRecord.meshId);
  const healthSocketFallbackError = readString(healthRecord.socketFallbackError);
  const healthCounts = isRecord(healthRecord.counts)
    ? healthRecord.counts as BrokerHealthSnapshot["counts"]
    : undefined;
  const installed = readBoolean(input.installed) ?? existsSync(config.launchAgentPath);
  const loaded = readBoolean(input.loaded) ?? false;
  const stdoutLogPath = readString(input.stdoutLogPath) ?? config.stdoutLogPath;
  const stderrLogPath = readString(input.stderrLogPath) ?? config.stderrLogPath;
  const lastLogLine = readString(input.lastLogLine)
    ?? (healthReachable
      ? readLastLogLine([stdoutLogPath, stderrLogPath])
      : readLastLogLine([stderrLogPath, stdoutLogPath]));
  const runtimeFreshness = readRuntimeFreshness(input.runtimeFreshness);

  return {
    label: readString(input.label) ?? config.label,
    mode: (readString(input.mode) as BrokerServiceMode | undefined) ?? config.mode,
    launchAgentPath: readString(input.launchAgentPath) ?? config.launchAgentPath,
    bootoutCommand: readString(input.bootoutCommand) ?? bootoutCommand(config),
    brokerUrl: readString(input.brokerUrl) ?? config.brokerUrl,
    brokerSocketPath: readString(input.brokerSocketPath) ?? config.brokerSocketPath,
    supportDirectory: readString(input.supportDirectory) ?? config.supportDirectory,
    runtimeDirectory: readString(input.runtimeDirectory) ?? config.runtimeDirectory,
    controlHome: readString(input.controlHome) ?? config.controlHome,
    stdoutLogPath,
    stderrLogPath,
    installed,
    loaded,
    pid: readNumber(input.pid) ?? null,
    launchdState: readString(input.launchdState) ?? null,
    lastExitStatus: readNumber(input.lastExitStatus) ?? null,
    usesLaunchAgent: readBoolean(input.usesLaunchAgent) ?? (installed || loaded),
    reachable: healthReachable,
    serviceAdapter: "macos-scoutd",
    health: {
      reachable: healthReachable,
      ok: healthOk,
      checkedAt: readNumber(healthRecord.checkedAt) ?? Date.now(),
      state: readString(healthRecord.state),
      durationMs: readNumber(healthRecord.durationMs),
      transport: healthTransport,
      socketPath: config.brokerSocketPath,
      ...(healthSocketFallbackError ? { socketFallbackError: healthSocketFallbackError } : {}),
      ...(healthNodeId ? { nodeId: healthNodeId } : {}),
      ...(healthMeshId ? { meshId: healthMeshId } : {}),
      ...(healthCounts ? { counts: healthCounts } : {}),
      ...(isRecord(healthRecord.build)
        ? { build: healthRecord.build as ScoutBrokerBuildIdentity }
        : {}),
      services: readNativeChildServices(healthRecord),
      storage: readNativeStorageStatus(healthRecord),
      error: healthError,
    },
    ...(runtimeFreshness
      ? { runtimeFreshness }
      : {}),
    lastLogLine,
  };
}

/** Cap on combined stdout/stderr captured from scoutd. */
const SCOUTD_MAX_BUFFER = 2 * 1024 * 1024;
/**
 * Default timeout for a scoutd service command. scoutd's `start` waits up to
 * 15s internally and `stop` up to 20s; 45s sits comfortably above both so we
 * only fire on a genuinely wedged process.
 */
const SCOUTD_DEFAULT_TIMEOUT_MS = 45_000;
/** Grace period between SIGTERM and SIGKILL when terminating a wedged scoutd. */
const SCOUTD_KILL_GRACE_MS = 250;

/**
 * Run `scoutd <command> --json` and return its parsed stdout. Uses an async
 * `spawn` (not `spawnSync`) so a wedged scoutd can never block the host event
 * loop: output is bounded by {@link SCOUTD_MAX_BUFFER}, and the call is bounded
 * by `timeoutMs` with SIGTERM→SIGKILL escalation on timeout.
 */
function spawnScoutdJson(
  scoutdPath: string,
  command: BrokerServiceCommand,
  env: RuntimeEnv,
  timeoutMs: number,
): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(scoutdPath, [command, "--json"], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;

    const killTimer = setTimeout(() => {
      timedOut = true;
      terminate();
      fail(new Error(`scoutd ${command} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    killTimer.unref?.();

    function terminate(): void {
      child.kill("SIGTERM");
      const hardKillTimer = setTimeout(() => child.kill("SIGKILL"), SCOUTD_KILL_GRACE_MS);
      hardKillTimer.unref?.();
    }

    function cleanup(): void {
      clearTimeout(killTimer);
    }

    function fail(error: Error): void {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    }

    function succeed(output: string): void {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(output);
    }

    function append(kind: "stdout" | "stderr", chunk: unknown): void {
      const text = typeof chunk === "string" ? chunk : String(chunk);
      if (kind === "stdout") stdout += text;
      else stderr += text;
      if (stdout.length + stderr.length > SCOUTD_MAX_BUFFER) {
        terminate();
        fail(new Error(`scoutd ${command} exceeded output limit`));
      }
    }

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => append("stdout", chunk));
    child.stderr.on("data", (chunk) => append("stderr", chunk));
    child.on("error", (error) => fail(new Error(`scoutd ${command} failed: ${error.message}`)));
    child.on("close", (code, signal) => {
      if (settled || timedOut) return;
      const trimmedStdout = stdout.trim();
      const trimmedStderr = stderr.trim();
      if ((code ?? 1) !== 0) {
        const detail = trimmedStderr || trimmedStdout || `exit ${signal ?? code ?? "unknown status"}`;
        fail(new Error(`scoutd ${command} failed: ${detail}`));
        return;
      }
      succeed(trimmedStdout);
    });
  });
}

type ScoutdJsonRunner = (
  scoutdPath: string,
  command: BrokerServiceCommand,
  env: RuntimeEnv,
  timeoutMs: number,
) => Promise<string>;

const SCHEMA_GUARDED_SERVICE_COMMANDS = new Set<BrokerServiceCommand>([
  "install",
  "start",
  "restart",
]);

export function assertBrokerServiceSchemaCompatible(config: BrokerServiceConfig): void {
  const databasePath = join(config.controlHome, "control-plane.sqlite");
  if (!existsSync(databasePath)) return;

  const database = openControlPlaneSqliteDatabase(databasePath, { readonly: true });
  try {
    const row = database.query<{ user_version: number }>("PRAGMA user_version").get();
    const databaseVersion = row?.user_version ?? 0;
    if (databaseVersion > CONTROL_PLANE_SCHEMA_VERSION) {
      throw new Error(
        `Refusing to change the Scout service: candidate runtime schema v${CONTROL_PLANE_SCHEMA_VERSION} ` +
          `is older than control-plane database schema v${databaseVersion}. ` +
          "The existing service was left untouched. Update or rebase this checkout before restarting Scout.",
      );
    }
  } finally {
    database.close?.();
  }
}

export async function runScoutdServiceCommand(
  command: BrokerServiceCommand,
  config: BrokerServiceConfig,
  timeoutMs: number = SCOUTD_DEFAULT_TIMEOUT_MS,
  runScoutdJson: ScoutdJsonRunner = spawnScoutdJson,
): Promise<BrokerServiceStatus> {
  if (SCHEMA_GUARDED_SERVICE_COMMANDS.has(command)) {
    assertBrokerServiceSchemaCompatible(config);
  }

  const scoutd = resolveScoutdCommand(config);
  if (!scoutd) {
    if (process.platform !== "darwin") {
      throw new Error(nativeSupervisorNotApplicableDetail());
    }
    throw new Error(
      "Unable to locate scoutd for broker service management. Build scoutd with `npm run scoutd:build`, install a package that includes scoutd, or set OPENSCOUT_SCOUTD_BIN.",
    );
  }

  const stdout = await runScoutdJson(
    scoutd.path,
    command,
    nativeServiceEnvironment(config, scoutd.path),
    timeoutMs,
  );

  let parsed: NativeServiceStatus;
  try {
    parsed = JSON.parse(stdout) as NativeServiceStatus;
  } catch {
    throw new Error(`scoutd ${command} returned non-JSON stdout: ${stdout.slice(0, 400)}`);
  }
  return normalizeNativeServiceStatus(parsed, config);
}

function bootoutCommand(config: BrokerServiceConfig): string {
  return `/bin/launchctl bootout ${config.serviceTarget}`;
}

function readLogLines(path: string): string[] {
  if (!existsSync(path)) {
    return [];
  }

  return readFileSync(path, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function isPackageScriptBanner(line: string): boolean {
  return /^\$\s*(bun run|npm run|pnpm\b|yarn\b)/.test(line);
}

export function selectLastRelevantLogLine(lines: string[]): string | null {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index];
    if (!isPackageScriptBanner(line)) {
      return line;
    }
  }
  return lines.at(-1) ?? null;
}

function readLastLogLine(paths: string[]): string | null {
  let fallback: string | null = null;

  for (const path of paths) {
    const lines = readLogLines(path);
    if (lines.length === 0) {
      continue;
    }

    const relevantLine = selectLastRelevantLogLine(lines);
    if (!relevantLine) {
      continue;
    }
    if (!isPackageScriptBanner(relevantLine)) {
      return relevantLine;
    }
    fallback ??= relevantLine;
  }

  return fallback;
}

async function readHeadlessBrokerHealth(
  config: BrokerServiceConfig,
): Promise<{
  health: ScoutBrokerHealthPayload;
  trace: ScoutBrokerJsonRequestTrace;
}> {
  const result = await requestScoutBrokerJsonWithTrace<ScoutBrokerHealthPayload>(
    resolveScoutBrokerControlUrl(config),
    "/health",
    { socketPath: config.brokerSocketPath },
  );
  return {
    health: result.value,
    trace: result.trace,
  };
}

function headlessLifecycleError(command: BrokerServiceCommand): Error {
  return new Error(
    `Next step: run \`openscout-runtime broker\` in this shell or under your process manager. `
    + `The headless service adapter leaves broker ${command} to that foreground process.`,
  );
}

export async function runHeadlessForegroundServiceCommand(
  command: BrokerServiceCommand,
  config: BrokerServiceConfig,
  readHealth: HeadlessBrokerHealthReader = readHeadlessBrokerHealth,
): Promise<BrokerServiceStatus> {
  if (command !== "status") {
    throw headlessLifecycleError(command);
  }

  const checkedAt = Date.now();
  try {
    const { health, trace } = await readHealth(config);
    const reachable = true;
    return {
      serviceAdapter: "headless-foreground",
      label: config.label,
      mode: config.mode,
      launchAgentPath: config.launchAgentPath,
      bootoutCommand: "headless-foreground does not use launchd",
      brokerUrl: config.brokerUrl,
      brokerSocketPath: config.brokerSocketPath,
      supportDirectory: config.supportDirectory,
      runtimeDirectory: config.runtimeDirectory,
      controlHome: config.controlHome,
      stdoutLogPath: config.stdoutLogPath,
      stderrLogPath: config.stderrLogPath,
      installed: false,
      loaded: reachable,
      pid: null,
      launchdState: null,
      lastExitStatus: null,
      usesLaunchAgent: false,
      reachable,
      health: {
        reachable,
        ok: Boolean(health.ok),
        checkedAt,
        transport: trace.transport,
        socketPath: trace.socketPath,
        socketFallbackError: trace.socketFallbackError,
        nodeId: health.nodeId ?? undefined,
        meshId: health.meshId ?? undefined,
        counts: health.counts ?? undefined,
        build: health.build,
        services: health.services,
        storage: health.storage,
      },
      lastLogLine: readLastLogLine([config.stderrLogPath, config.stdoutLogPath]),
    };
  } catch (error) {
    return {
      serviceAdapter: "headless-foreground",
      label: config.label,
      mode: config.mode,
      launchAgentPath: config.launchAgentPath,
      bootoutCommand: "headless-foreground does not use launchd",
      brokerUrl: config.brokerUrl,
      brokerSocketPath: config.brokerSocketPath,
      supportDirectory: config.supportDirectory,
      runtimeDirectory: config.runtimeDirectory,
      controlHome: config.controlHome,
      stdoutLogPath: config.stdoutLogPath,
      stderrLogPath: config.stderrLogPath,
      installed: false,
      loaded: false,
      pid: null,
      launchdState: null,
      lastExitStatus: null,
      usesLaunchAgent: false,
      reachable: false,
      health: {
        reachable: false,
        ok: false,
        checkedAt,
        error: error instanceof Error ? error.message : String(error),
      },
      lastLogLine: readLastLogLine([config.stderrLogPath, config.stdoutLogPath]),
    };
  }
}

export type SystemdUserServiceDeps = {
  systemctl?: SystemctlRunner;
  healthTimeoutMs?: number;
  lingerWarning?: () => string | null;
  readHealth?: HeadlessBrokerHealthReader;
  env?: RuntimeEnv;
  home?: string;
  bunGlobalBinDirectory?: string | null;
};

/** Render the broker's systemd --user unit (path + contents) for this process's instance. */
export function renderBrokerSystemdUserUnit(
  config: BrokerServiceConfig = resolveBrokerServiceConfig(),
  deps: Pick<SystemdUserServiceDeps, "env" | "home" | "bunGlobalBinDirectory"> = {},
): { unitName: string; unitPath: string; contents: string } {
  const env = deps.env ?? process.env;
  const home = deps.home ?? homedir();
  const persistent = persistentBrokerServiceConfig(config);
  const baseSpec = buildSystemdUserUnitSpec({
    env,
    home,
    runtimePackageDir: persistent.runtimePackageDir,
    bunExecutable: persistent.bunExecutable,
    bunGlobalBinDirectory: deps.bunGlobalBinDirectory,
  });
  const unitPath = join(systemdUserUnitDirectory(env, home), baseSpec.unitName);
  // Keep Environment= lines the operator added to an existing unit.
  const spec = withOperatorUnitEnvironment(baseSpec, unitPath);
  return {
    unitName: spec.unitName,
    unitPath,
    contents: renderSystemdUserUnit(spec, home),
  };
}

export async function runSystemdUserServiceCommand(
  command: BrokerServiceCommand,
  config: BrokerServiceConfig,
  deps: SystemdUserServiceDeps = {},
): Promise<BrokerServiceStatus> {
  const env = deps.env ?? process.env;
  const systemctl = deps.systemctl ?? runSystemctlUser;
  const rendered = renderBrokerSystemdUserUnit(config, deps);
  const { unitName, unitPath } = rendered;

  if (command !== "status") {
    // A non-prod instance must never install, start, stop or remove prod's
    // unit, nor run on prod's ports or directories.
    assertOpenScoutInstanceIsolation(`the ${unitName} service`, {
      env,
      home: deps.home,
      extraPorts: [{ label: "broker port", port: config.brokerPort }],
      extraPaths: [
        { label: "support directory", value: config.supportDirectory },
        { label: "control home", value: config.controlHome },
        { label: "broker socket", value: config.brokerSocketPath },
      ],
    });
  }

  if (SCHEMA_GUARDED_SERVICE_COMMANDS.has(command)) {
    assertBrokerServiceSchemaCompatible(config);
  }

  const install = (): "written" | "unchanged" => {
    const outcome = writeSystemdUserUnit(unitPath, rendered.contents, env);
    if (outcome === "written") {
      assertSystemctlOk(systemctl(["daemon-reload"]), "daemon-reload");
    }
    assertSystemctlOk(systemctl(["enable", unitName]), `enable ${unitName}`);
    return outcome;
  };
  const isActive = () => {
    const active = readSystemdUserUnitState(unitName, systemctl).activeState;
    return active === "active" || active === "activating" || active === "reloading";
  };

  switch (command) {
    case "install":
      install();
      break;
    case "start": {
      // A running unit whose definition just changed must restart to pick it up.
      const outcome = install();
      const verb = outcome === "written" && isActive() ? "restart" : "start";
      assertSystemctlOk(systemctl([verb, unitName]), `${verb} ${unitName}`);
      break;
    }
    case "restart":
      install();
      assertSystemctlOk(systemctl(["restart", unitName]), `restart ${unitName}`);
      break;
    case "stop":
      assertSystemdUnitOwnership(unitPath, rendered.contents, env, "stop");
      assertSystemctlOk(systemctl(["stop", unitName]), `stop ${unitName}`);
      break;
    case "uninstall":
      assertSystemdUnitOwnership(unitPath, rendered.contents, env, "uninstall");
      systemctl(["stop", unitName]);
      systemctl(["disable", unitName]);
      if (removeSystemdUserUnit(unitPath)) {
        assertSystemctlOk(systemctl(["daemon-reload"]), "daemon-reload");
      }
      break;
    case "status":
      break;
  }

  if (command === "start" || command === "restart") {
    const healthy = await waitForSystemdBrokerHealth(
      config,
      deps.readHealth ?? readHeadlessBrokerHealth,
      deps.healthTimeoutMs,
    );
    if (!healthy) {
      // A crash-looping unit must not report "started".
      const failed = readSystemdUserUnitState(unitName, systemctl);
      throw new Error(
        `${unitName} did not become healthy on ${config.brokerUrl} `
          + `(state ${[failed.activeState, failed.subState].filter(Boolean).join("/") || "unknown"}`
          + `${failed.execMainStatus !== null ? `, last exit ${failed.execMainStatus}` : ""}). `
          + `See \`journalctl --user -u ${unitName} -n 50\`.`,
      );
    }
  }

  const state = readSystemdUserUnitState(unitName, systemctl);
  const headless = await runHeadlessForegroundServiceCommand("status", config, deps.readHealth);
  const installed = existsSync(unitPath);
  const lingerWarning = installed
    ? (deps.lingerWarning ? deps.lingerWarning() : systemdUserLingerWarning(undefined, env))
    : null;
  return {
    ...headless,
    ...(lingerWarning ? { warnings: [lingerWarning] } : {}),
    serviceAdapter: "linux-systemd-user",
    instance: resolveOpenScoutInstanceName(env),
    launchAgentPath: unitPath,
    bootoutCommand: `systemctl --user stop ${unitName}`,
    installed,
    loaded: state.activeState === "active" || state.activeState === "activating" || state.activeState === "reloading",
    pid: state.mainPid,
    launchdState: [state.activeState, state.subState].filter(Boolean).join("/") || null,
    lastExitStatus: state.execMainStatus,
    usesLaunchAgent: installed,
  };
}

async function waitForSystemdBrokerHealth(
  config: BrokerServiceConfig,
  readHealth: HeadlessBrokerHealthReader,
  timeoutMs = 20_000,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const { health } = await readHealth(config);
      if (health.ok) return true;
    } catch {
      // still starting
    }
    await new Promise((resolveSleep) => setTimeout(resolveSleep, 250));
  }
  return false;
}

async function runBrokerServiceCommand(
  command: BrokerServiceCommand,
  config: BrokerServiceConfig,
): Promise<BrokerServiceStatus> {
  const status = await runBrokerServiceAdapterCommand(command, config);
  return { ...status, instance: status.instance ?? resolveOpenScoutInstanceName() };
}

async function runBrokerServiceAdapterCommand(
  command: BrokerServiceCommand,
  config: BrokerServiceConfig,
): Promise<BrokerServiceStatus> {
  const adapter = resolveBrokerServiceAdapter();
  switch (adapter) {
    case "macos-scoutd":
      return await runScoutdServiceCommand(command, config);
    case "headless-foreground":
      return await runHeadlessForegroundServiceCommand(command, config);
    case "linux-systemd-user":
      return await runSystemdUserServiceCommand(command, config);
    case "windows-service":
      throw new Error(
        "The windows-service adapter is not implemented yet. "
        + "Use OPENSCOUT_SERVICE_ADAPTER=headless-foreground and run `openscout-runtime broker` from a shell.",
      );
  }
}

export async function brokerServiceStatus(config: BrokerServiceConfig = resolveBrokerServiceConfig()): Promise<BrokerServiceStatus> {
  return runBrokerServiceCommand("status", config);
}

export async function installBrokerService(config: BrokerServiceConfig = resolveBrokerServiceConfig()): Promise<BrokerServiceStatus> {
  const status = await runBrokerServiceCommand("install", config);
  await recordBrokerServiceOwnership(status, config);
  return status;
}

/** A runtime package directory inside a git checkout (`<root>/packages/runtime`). */
function runtimePackageIsCheckout(packageDirectory: string): boolean {
  return existsSync(join(packageDirectory, "..", "..", ".git"));
}

/**
 * Ledger the service definition `install` wrote. Best effort: the ledger
 * records ownership, it never decides whether the install worked.
 */
async function recordBrokerServiceOwnership(status: BrokerServiceStatus, config: BrokerServiceConfig): Promise<void> {
  if (!status.installed) return;
  const definitionPath = status.launchAgentPath || config.launchAgentPath;
  if (!definitionPath) return;
  await recordManagedInstall(managedLaunchAgentInstall({
    name: "runtime-service",
    title: `Runtime service ${status.label || config.label}`,
    label: status.label || config.label,
    path: definitionPath,
    source: managedInstallSourceForPath(config.runtimePackageDir, runtimePackageIsCheckout) ?? "local",
    uninstallCommand: "openscout-runtime service uninstall",
    metadata: { runtimePackageDir: config.runtimePackageDir, supportDirectory: config.supportDirectory },
  }));
}

export async function startBrokerService(config: BrokerServiceConfig = resolveBrokerServiceConfig()): Promise<BrokerServiceStatus> {
  return runBrokerServiceCommand("start", config);
}

export async function stopBrokerService(config: BrokerServiceConfig = resolveBrokerServiceConfig()): Promise<BrokerServiceStatus> {
  return runBrokerServiceCommand("stop", config);
}

export async function restartBrokerService(config: BrokerServiceConfig = resolveBrokerServiceConfig()): Promise<BrokerServiceStatus> {
  return runBrokerServiceCommand("restart", config);
}

export async function uninstallBrokerService(config: BrokerServiceConfig = resolveBrokerServiceConfig()): Promise<BrokerServiceStatus> {
  return runBrokerServiceCommand("uninstall", config);
}

async function main() {
  applyOpenScoutInstanceEnvironment(process.env);
  const command = (process.argv[2] ?? "status") as BrokerServiceCommand | string;

  const json = process.argv.includes("--json");
  const config = resolveBrokerServiceConfig();

  let status: BrokerServiceStatus;
  switch (command) {
    case "install":
      status = await installBrokerService(config);
      break;
    case "start":
      status = await startBrokerService(config);
      break;
    case "stop":
      status = await stopBrokerService(config);
      break;
    case "restart":
      status = await restartBrokerService(config);
      break;
    case "uninstall":
      status = await uninstallBrokerService(config);
      break;
    case "status":
      status = await brokerServiceStatus(config);
      break;
    default:
      console.error(`Unknown broker service command: ${command}`);
      process.exit(1);
  }

  if (json) {
    console.log(JSON.stringify(status, null, 2));
    return;
  }

  console.log(formatBrokerServiceStatus(status));
}

function formatBrokerServiceStatus(status: BrokerServiceStatus): string {
  const lines = [
    `instance: ${status.instance ?? resolveOpenScoutInstanceName()}`,
    `service adapter: ${status.serviceAdapter ?? "unknown"}`,
    `label: ${status.label}`,
    `mode: ${status.mode}`,
    `launch agent: ${status.installed ? status.launchAgentPath : "not installed"}`,
    `bootout: ${status.bootoutCommand}`,
    `loaded: ${status.loaded ? "yes" : "no"}`,
    `pid: ${status.pid ?? "—"}`,
    `launchd state: ${status.launchdState ?? "—"}`,
    `broker url: ${status.brokerUrl}`,
    `broker socket: ${status.brokerSocketPath}`,
    `reachable: ${status.reachable ? "yes" : "no"}`,
    `health: ${status.health.ok ? "ok" : status.health.error ?? "unreachable"}`,
    `health transport: ${status.health.transport ?? "unknown"}`,
    `runtime freshness: ${status.runtimeFreshness?.state ?? "unavailable"}`,
    `logs: ${status.stdoutLogPath}`,
  ];

  if (status.runtimeFreshness) {
    lines.push(`runtime freshness detail: ${status.runtimeFreshness.detail}`);
    if (status.runtimeFreshness.reasonCode) {
      lines.push(`runtime freshness reason: ${status.runtimeFreshness.reasonCode}`);
    }
  }

  if (status.health.socketFallbackError) {
    lines.push(`socket fallback: ${status.health.socketFallbackError}`);
  }

  const journalWrites = status.health.storage?.journal;
  if (journalWrites?.state === "failing") {
    lines.push(`journal writes: failing ×${journalWrites.failures} since ${new Date(journalWrites.since).toISOString()} (${journalWrites.code ?? journalWrites.error})`);
  }

  if (status.lastLogLine) {
    lines.push(`last log: ${status.lastLogLine}`);
  }
  for (const warning of status.warnings ?? []) {
    lines.push(`warning: ${warning}`);
  }

  return lines.join("\n");
}

export function isBrokerServiceEntrypoint(moduleUrl: string, argvEntry: string | undefined): boolean {
  if (!argvEntry) return false;
  const modulePath = fileURLToPath(moduleUrl);
  // Bundling collapses imported modules' URLs to the containing entry. A broker
  // or CLI bundle must not auto-run this imported service-management command.
  return modulePath === argvEntry
    && ["broker-process-manager.ts", "broker-process-manager.js", "broker-process-manager.mjs"]
      .includes(basename(modulePath));
}

export { main as runBrokerServiceMain };

if (isBrokerServiceEntrypoint(import.meta.url, process.argv[1])) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
