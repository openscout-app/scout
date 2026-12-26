/** The real, read-only probes behind host inventory. Nothing here writes, starts or stops anything. */
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { readLocalAccountRecord } from "../account-record.js";
import { createScoutCompanionAdapter, resolveCompanionBridgeUrl } from "../browser-use/scout-companion.js";
import { companionBuilt } from "../browser-use/scout-profile-setup.js";
import { deriveOpenScoutInstanceLayout } from "../instance.js";
import { loadLayeredConfig } from "../layered-config.js";
import { readLegacyWebEntryConfig } from "../legacy-app-services.js";
import { resolveBrokerControlUrl } from "../local-config.js";
import { readManagedInstallsAt } from "../managed-installs.js";
import { inspectMeshBridgeCredentialConfig } from "../mesh-bridge-config.js";
import { resolveMeshBridgeExtension } from "../mesh-bridge-extension.js";
import { resolveMeshBridgeDesiredState } from "../mesh-bridge-supervisor.js";
import { resolveMeshRendezvousPublishConfig } from "../mesh-rendezvous.js";
import { inspectNodeIdentity } from "../node-identity.js";
import { readSharedMcpOptIn, sharedMcpOptInPath } from "../shared-mcp.js";
import { resolveOpenScoutSupportPaths } from "../support-paths.js";
import { execProbeFile, ProbeCommandError } from "../system-probes/exec.js";
import { readSystemdUnitServiceDefinition, resolveSystemdUserUnitName, systemdUserUnitDirectory } from "../systemd-user-service.js";
import { findScoutCliPackage, loadScoutHostManifest } from "./host-manifest.js";
import {
  inspectHostInventory,
  type HostBrowserCompanion,
  type HostCliInfo,
  type HostInventory,
  type HostInventoryDeps,
  type HostLaunchdJob,
  type HostRuntimeHealth,
  type HostServiceDefinitionFile,
} from "./inventory.js";
import { readLegacyAppsSettings } from "./legacy-apps-settings.js";
import { parseProcessTable, PROCESS_TABLE_ARGS } from "./process-table.js";

const PROBE_TIMEOUT_MS = 3_000;
const HEALTH_TIMEOUT_MS = 1_500;
/** The bridge is optional, so a host without one must not wait for it. */
const BRIDGE_TIMEOUT_MS = 500;
const PROBE_OUTPUT_LIMIT_BYTES = 8 * 1024 * 1024;

type CommandResult = { status: number | null; stdout: string; stderr: string };

/** `status` is null when the command could not run, was stopped, or timed out. */
async function run(command: string, args: readonly string[]): Promise<CommandResult> {
  try {
    const result = await execProbeFile({
      probeId: "host.inventory",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      timeoutMs: PROBE_TIMEOUT_MS,
      startedAt: Date.now(),
    }, command, args, { maxStdoutBytes: PROBE_OUTPUT_LIMIT_BYTES });
    return { status: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    if (!(error instanceof ProbeCommandError)) return { status: null, stdout: "", stderr: "" };
    return { status: error.exitCode ?? null, stdout: "", stderr: error.stderr ?? "" };
  }
}

async function readPlistJson(path: string): Promise<Record<string, unknown> | null> {
  const result = await run("/usr/bin/plutil", ["-convert", "json", "-o", "-", path]);
  if (result.status !== 0) return null;
  try {
    const parsed = JSON.parse(result.stdout) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

const str = (value: unknown): string | null => typeof value === "string" && value.trim() ? value.trim() : null;

/**
 * `systemd` unit text: Environment= pairs and ExecStart=, quoting undone and
 * `%h` resolved against `home` as systemd would. Null when the unit cannot be
 * read that way, so its program is unknown rather than missing.
 */
export function parseSystemdUnit(text: string, home: string): HostServiceDefinitionFile | null {
  const unit = readSystemdUnitServiceDefinition(text, home);
  return unit ? { label: null, programArguments: unit.execStart, environment: unit.environment } : null;
}

/** `launchctl print` output: whether the job is loaded, its pid and state. */
export function parseLaunchctlPrint(output: string): HostLaunchdJob {
  const pid = /^\s*pid = (\d+)\s*$/m.exec(output);
  const state = /^\s*state = (\S+)\s*$/m.exec(output);
  return { loaded: true, pid: pid ? Number(pid[1]) : null, state: state ? state[1]! : null };
}

const NO_HEALTH = { ok: null, nodeId: null, version: null, commit: null, mode: null } as const;

/** The runtime's `/health` body as host inventory reads it. */
export function parseRuntimeHealth(value: unknown, status = 200): HostRuntimeHealth {
  if (!value || typeof value !== "object") {
    return { ...NO_HEALTH, reachable: true, ok: false, services: {}, error: `HTTP ${status}` };
  }
  const body = value as Record<string, unknown>;
  const build = body.build && typeof body.build === "object" ? body.build as Record<string, unknown> : {};
  const services: HostRuntimeHealth["services"] = {};
  if (body.services && typeof body.services === "object") {
    for (const [name, value] of Object.entries(body.services as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const entry = value as Record<string, unknown>;
      services[name] = {
        state: str(entry.state) ?? "unknown",
        pid: typeof entry.pid === "number" ? entry.pid : null,
        healthy: typeof entry.healthy === "boolean" ? entry.healthy : null,
        url: str(entry.url),
        expected: typeof entry.expected === "boolean" ? entry.expected : null,
      };
    }
  }
  return {
    reachable: true,
    ok: typeof body.ok === "boolean" ? body.ok : null,
    nodeId: str(body.nodeId),
    version: str(build.version),
    commit: str(build.commit),
    mode: build.mode === "dev" || build.mode === "production" ? build.mode : null,
    services,
    error: null,
  };
}

async function readRuntimeHealth(brokerUrl: string): Promise<HostRuntimeHealth> {
  try {
    const response = await fetch(new URL("/health", brokerUrl), { signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) });
    return parseRuntimeHealth(await response.json().catch(() => null), response.status);
  } catch (error) {
    return { ...NO_HEALTH, reachable: false, services: {}, error: error instanceof Error ? error.message : String(error) };
  }
}

/** The CLI package this runtime ships with. Throws when there is none to describe. */
async function readCliPackage(): Promise<HostCliInfo> {
  const cli = findScoutCliPackage();
  if (!cli?.version) throw new Error("this runtime does not ship with a Scout CLI package");
  const executable = join(cli.root, "bin", "scout");
  let realPath: string | null = null;
  try { realPath = realpathSync(executable); } catch { realPath = null; }
  // Source runs at HEAD, whatever the last build was made from.
  const head = cli.checkout ? await run("git", ["-C", cli.root, "rev-parse", "HEAD"]) : null;
  return {
    executable,
    realPath,
    version: cli.version,
    commit: head ? (head.status === 0 ? head.stdout.trim() : null) : cli.builtCommit,
    checkout: cli.checkout,
  };
}

/** The staged extension, and one short health read of the bridge it connects to. */
export async function readBrowserCompanion(input: {
  env: NodeJS.ProcessEnv;
  home: string;
  fetchImpl?: typeof fetch;
}): Promise<HostBrowserCompanion> {
  const override = input.env.SCOUT_BROWSER_COMPANION_DIR?.trim();
  const candidates = override
    ? [resolve(override), join(resolve(override), "dist")]
    // Where `scout browser setup` stages it, on every platform.
    : [join(input.home, ".openscout", "browser-companion")];
  const staged = candidates.find((directory) => companionBuilt(directory));
  const directory = staged ?? candidates[0]!;
  let version: string | null = null;
  if (staged) {
    try {
      version = str((JSON.parse(readFileSync(join(staged, "manifest.json"), "utf8")) as { version?: unknown } | null)?.version);
    } catch {
      version = null;
    }
  }
  const bridgeUrl = resolveCompanionBridgeUrl(input.env);
  const bridge = await createScoutCompanionAdapter({
    bridgeUrl,
    healthTimeoutMs: BRIDGE_TIMEOUT_MS,
    ...(input.fetchImpl ? { fetchImpl: input.fetchImpl } : {}),
  }).bridgeState();
  return { directory, staged: Boolean(staged), version, bridgeUrl, bridge };
}

export type HostInventoryInput = {
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** Where project config is looked up. Null reads the global layers only. */
  cwd?: string | null;
};

export function createHostInventoryDeps(input: HostInventoryInput = {}): HostInventoryDeps {
  const env = input.env ?? process.env;
  const home = input.home ?? homedir();
  const platform = process.platform;
  const layout = deriveOpenScoutInstanceLayout();
  const support = resolveOpenScoutSupportPaths();
  const brokerUrl = resolveBrokerControlUrl();
  const serviceDefinitionPath = platform === "darwin"
    ? join(home, "Library", "LaunchAgents", `${layout.serviceLabel}.plist`)
    : platform === "linux"
      ? join(systemdUserUnitDirectory({ ...env, HOME: home }, home), resolveSystemdUserUnitName(env))
      : null;

  return {
    platform,
    arch: process.arch,
    home,
    now: () => Date.now(),
    realPath: (path) => { try { return realpathSync(path); } catch { return null; } },
    exists: (path) => {
      try {
        statSync(path);
        return true;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        return code === "ENOENT" || code === "ENOTDIR" ? false : null;
      }
    },
    listDirectory: (path) => {
      try {
        return readdirSync(path);
      } catch (error) {
        return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ? [] : null;
      }
    },
    readBundle: async (bundlePath) => {
      const plist = await readPlistJson(join(bundlePath, "Contents", "Info.plist"));
      if (!plist) return null;
      return {
        bundleId: str(plist.CFBundleIdentifier),
        version: str(plist.CFBundleShortVersionString),
        build: str(plist.CFBundleVersion),
        executable: str(plist.CFBundleExecutable),
      };
    },
    readServiceDefinition: async (path) => {
      if (!path.endsWith(".plist")) {
        try {
          return parseSystemdUnit(readFileSync(path, "utf8"), home);
        } catch {
          return null;
        }
      }
      const plist = await readPlistJson(path);
      if (!plist) return null;
      const environment = plist.EnvironmentVariables && typeof plist.EnvironmentVariables === "object"
        ? Object.fromEntries(Object.entries(plist.EnvironmentVariables as Record<string, unknown>)
          .filter((entry): entry is [string, string] => typeof entry[1] === "string"))
        : {};
      return {
        label: str(plist.Label),
        programArguments: Array.isArray(plist.ProgramArguments) ? plist.ProgramArguments.filter((arg): arg is string => typeof arg === "string") : [],
        environment,
      };
    },
    launchdJob: async (label) => {
      const uid = process.getuid?.();
      if (uid === undefined) return null;
      const result = await run("/bin/launchctl", ["print", `gui/${uid}/${label}`]);
      if (result.status === 0) return parseLaunchctlPrint(result.stdout);
      if (result.status === 113 || /could not find service/i.test(`${result.stdout}${result.stderr}`)) {
        return { loaded: false, pid: null, state: null };
      }
      return null;
    },
    processes: async () => {
      const result = await run("ps", PROCESS_TABLE_ARGS);
      return result.status === 0 ? parseProcessTable(result.stdout) : null;
    },
    fileModifiedAt: (path) => {
      try {
        return statSync(path).mtimeMs;
      } catch {
        return null;
      }
    },
    cli: readCliPackage,
    runtimeHealth: () => readRuntimeHealth(brokerUrl),
    ledger: () => readManagedInstallsAt(support.managedInstallsPath, true),
    ledgerPath: support.managedInstallsPath,
    expectedSupportDirectory: support.supportDirectory,
    serviceLabel: layout.serviceLabel,
    serviceDefinitionPath,
    brokerUrl,
    hostManifest: () => loadScoutHostManifest(),
    nodeIdentity: () => inspectNodeIdentity({ supportDirectory: support.supportDirectory, env, home, platform }),
    localAccount: () => readLocalAccountRecord(support.supportDirectory),
    meshBridge: () => {
      const rendezvous = resolveMeshRendezvousPublishConfig(env);
      return {
        desired: resolveMeshBridgeDesiredState({ supportDirectory: support.supportDirectory, env, home }),
        extension: resolveMeshBridgeExtension(env),
        credentialCheck: inspectMeshBridgeCredentialConfig(
          support.supportDirectory,
          rendezvous?.hostCredential ? rendezvous.url : undefined,
        ),
        overrideBin: env.OPENSCOUT_MESH_BRIDGE_BIN?.trim() || null,
      };
    },
    sharedMcp: () => ({
      optIn: readSharedMcpOptIn(support.supportDirectory),
      path: sharedMcpOptInPath(support.supportDirectory),
    }),
    layeredConfig: () => loadLayeredConfig({
      ...(input.cwd === null ? { projectRoot: null } : { currentDirectory: input.cwd ?? process.cwd() }),
      env,
    }),
    legacyApps: () => readLegacyAppsSettings(support.settingsPath),
    webEntryConfig: (supportDirectory) => readLegacyWebEntryConfig({
      ...env, HOME: home, ...(supportDirectory ? { OPENSCOUT_SUPPORT_DIRECTORY: supportDirectory } : {}),
    }),
    browserCompanion: () => readBrowserCompanion({ env, home }),
  };
}

/** Inspect this host with the real probes. Read-only; never throws. */
export async function loadHostInventory(input: HostInventoryInput = {}): Promise<HostInventory> {
  return inspectHostInventory(createHostInventoryDeps(input));
}
