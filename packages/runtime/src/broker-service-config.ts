import type { RuntimeEnv, RuntimePlatform } from "./portable-types.js";
import { existsSync, readFileSync } from "node:fs";
import { homedir, networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveOpenScoutSupportPaths } from "./support-paths.js";
import { deriveOpenScoutInstanceLayout } from "./instance.js";
import { isUnreachableMeshBrokerUrl, isWildcardHost, readPersistedAdvertiseScope, resolveAdvertiseScope, type BrokerAdvertiseScope } from "./broker-advertise-scope.js";
import { readTailscaleSelfWebHostsSync } from "./tailscale.js";
import { resolveBrokerListenPort, resolveBrokerListenSocketPath } from "./broker-socket-path.js";
import { OPENSCOUT_PORTS } from "./local-config.js";
import { resolveExecutableFromSearch, resolveBunExecutable as resolveResolvedBunExecutable } from "./tool-resolution.js";
import { defaultServiceAdapterForPlatform, type RuntimeServiceAdapterKind } from "./runtime-adapters.js";

export type BrokerServiceMode = "dev" | "prod" | "custom";
export type BrokerServiceConfig = {
  label: string;
  mode: BrokerServiceMode;
  uid: number;
  domainTarget: string;
  serviceTarget: string;
  launchAgentPath: string;
  supportDirectory: string;
  runtimeDirectory: string;
  logsDirectory: string;
  stdoutLogPath: string;
  stderrLogPath: string;
  controlHome: string;
  runtimePackageDir: string;
  bunExecutable: string | null;
  brokerHost: string;
  brokerPort: number;
  brokerUrl: string;
  brokerSocketPath: string;
  advertiseScope: BrokerAdvertiseScope;
  coreAgents: string[];
};

export const DEFAULT_BROKER_HOST = "127.0.0.1";
/**
 * @deprecated P1.5 retires the mesh-scope `0.0.0.0` plaintext default
 * (docs/proposals/mesh-trust-cone.md §11.3). Mesh posture is loopback
 * plaintext + non-loopback TLS. Kept as a named constant for tests and
 * legacy config readers that still compare against the old wildcard.
 */
export const DEFAULT_BROKER_HOST_MESH = "0.0.0.0";
export const DEFAULT_BROKER_PORT: number = OPENSCOUT_PORTS.broker;

/**
 * Host for the *plaintext* TCP listener. P1.5 always binds loopback for
 * plaintext (§11.3); mesh exposure is non-loopback TLS, not a wildcard
 * plaintext bind. Explicit `0.0.0.0`/`::` is normalized to loopback so legacy
 * service plists stop opening a LAN-facing plaintext socket.
 */
export function resolveBrokerHost(
  _scope: BrokerAdvertiseScope = resolveAdvertiseScope(),
  env: RuntimeEnv = process.env,
): string {
  const explicit = env.OPENSCOUT_BROKER_HOST?.trim();
  if (explicit && !isWildcardHost(explicit)) {
    // Explicit non-wildcard host still allowed for specialized installs, but
    // mesh scope no longer upgrades loopback → 0.0.0.0.
    return explicit;
  }
  return DEFAULT_BROKER_HOST;
}

function localBrokerControlHost(host: string): string {
  const trimmed = host.trim();
  if (!trimmed || isWildcardHost(trimmed)) {
    return DEFAULT_BROKER_HOST;
  }
  return trimmed;
}

export function buildDefaultBrokerUrl(host = DEFAULT_BROKER_HOST, port = DEFAULT_BROKER_PORT): string {
  return `http://${host}:${port}`;
}

/** Peer-facing HTTPS URL for a non-loopback TLS bind (§11.3 card endpoints). */
export function buildDefaultBrokerHttpsUrl(host: string, port = DEFAULT_BROKER_PORT): string {
  return `https://${host}:${port}`;
}

export function resolveBrokerUrl(
  host: string,
  port: number,
  scope: BrokerAdvertiseScope,
  env: RuntimeEnv = process.env,
  lanHost: string | null = findLanIPv4Address(),
): string {
  const explicit = env.OPENSCOUT_BROKER_URL?.trim();
  if (explicit && !(scope === "mesh" && isUnreachableMeshBrokerUrl(explicit))) {
    return explicit;
  }
  if (scope === "mesh") {
    // LAN before Tailscale: same-house peers dial RFC1918 first. MagicDNS/CGNAT
    // stay advertised as fallback when the LAN path is unreachable.
    if (lanHost) {
      return buildDefaultBrokerHttpsUrl(lanHost, port);
    }
    const tailnetHost = readTailscaleSelfWebHostsSync(env)[0];
    if (tailnetHost) {
      return buildDefaultBrokerHttpsUrl(tailnetHost, port);
    }
  }
  return buildDefaultBrokerUrl(host, port);
}

/**
 * Best private LAN IPv4 for announcing to same-LAN peers (physical `en*`
 * interfaces first; link-local and Tailscale ranges skipped). Returns null
 * when the machine has no usable LAN address.
 */
export function findLanIPv4Address(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): string | null {
  const candidates: Array<{ name: string; address: string }> = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal) continue;
      // family may be the number 4 on some Node versions
      if (entry.family !== "IPv4" && entry.family !== (4 as never)) continue;
      if (!isPrivateIPv4(entry.address) || isLinkLocalIPv4(entry.address) || isTailscaleIPv4(entry.address)) continue;
      candidates.push({ name, address: entry.address });
    }
  }
  candidates.sort((left, right) => {
    const scoreDelta = lanInterfaceScore(left.name) - lanInterfaceScore(right.name);
    return scoreDelta !== 0 ? scoreDelta : left.address.localeCompare(right.address);
  });
  return candidates[0]?.address ?? null;
}

/**
 * Best Tailscale IPv4 (CGNAT 100.64/10) for §11.3 TLS bind on the tailnet
 * interface. Returns null when Tailscale is absent or has no IPv4.
 */
export function findTailscaleIPv4Address(
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces(),
): string | null {
  const candidates: string[] = [];
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal) continue;
      if (entry.family !== "IPv4" && entry.family !== 4 as never) continue;
      if (isTailscaleIPv4(entry.address)) {
        candidates.push(entry.address);
      }
    }
  }
  candidates.sort();
  return candidates[0] ?? null;
}

function lanInterfaceScore(name: string): number {
  if (/^en\d+$/i.test(name)) return 0;
  if (/^bridge\d*$/i.test(name)) return 2;
  return 1;
}

function isPrivateIPv4(address: string): boolean {
  const octets = parseIPv4(address);
  if (!octets) return false;
  const [first, second] = octets;
  return first === 10
    || (first === 172 && second >= 16 && second <= 31)
    || (first === 192 && second === 168);
}

function isLinkLocalIPv4(address: string): boolean {
  const octets = parseIPv4(address);
  return Boolean(octets && octets[0] === 169 && octets[1] === 254);
}

function isTailscaleIPv4(address: string): boolean {
  const octets = parseIPv4(address);
  return Boolean(octets && octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127);
}

function parseIPv4(address: string): [number, number, number, number] | null {
  const octets = address.split(".");
  if (octets.length !== 4) return null;
  const numbers = octets.map((octet) => Number(octet));
  if (numbers.some((value) => !Number.isInteger(value) || value < 0 || value > 255)) return null;
  return numbers as [number, number, number, number];
}

export function buildLocalBrokerControlUrl(host = DEFAULT_BROKER_HOST, port = DEFAULT_BROKER_PORT): string {
  return buildDefaultBrokerUrl(localBrokerControlHost(host), port);
}

export const DEFAULT_BROKER_URL = buildDefaultBrokerUrl();

function runtimePackageDir(): string {
  // 1. Explicit override — always wins (useful for development)
  const explicit = process.env.OPENSCOUT_RUNTIME_PACKAGE_DIR?.trim();
  if (explicit) return explicit;

  // 2. Prefer the package that bundled this code. In published installs this
  // is @openscout/scout, which carries a private openscout-runtime shim.
  const fromBundledPackage = findBundledRuntimeDir();
  if (fromBundledPackage) return fromBundledPackage;

  // 3. Monorepo workspace fallback (dev only)
  const fromCwd = findWorkspaceRuntimeDir(process.cwd());
  if (fromCwd) return fromCwd;

  // 4. Compatibility with old installs that still have a separate runtime pkg.
  const fromGlobal = findGlobalRuntimeDir();
  if (fromGlobal) return fromGlobal;

  // 5. Last resort: relative to this module.
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  return resolve(moduleDir, "..");
}

function isInstalledRuntimePackageDir(candidate: string): boolean {
  return existsSync(join(candidate, "package.json"))
    && existsSync(join(candidate, "bin", "openscout-runtime.mjs"));
}

function findGlobalRuntimeDir(): string | null {
  // Static candidates: bun global install layouts
  const candidates = [
    join(homedir(), ".bun", "node_modules", "@openscout", "runtime"),
    join(homedir(), ".bun", "install", "global", "node_modules", "@openscout", "runtime"),
    join(homedir(), ".bun", "install", "global", "node_modules", "@openscout", "scout", "node_modules", "@openscout", "runtime"),
  ];

  for (const c of candidates) {
    if (isInstalledRuntimePackageDir(c)) return c;
  }

  // Search PATH without starting a subprocess in the base daemon.
  const scoutBin = resolveExecutableFromSearch({ names: ["scout"], commonDirectories: [] })?.path;
  if (scoutBin) {
    // scout bin → ../../lib/node_modules/@openscout/scout
    const scoutPkg = resolve(scoutBin, "..", "..");
    if (isInstalledRuntimePackageDir(scoutPkg)) return scoutPkg;

    // Legacy layouts: scout bin → ../../lib/node_modules/@openscout/scout/node_modules/@openscout/runtime
    const nested = join(scoutPkg, "node_modules", "@openscout", "runtime");
    if (isInstalledRuntimePackageDir(nested)) return nested;
    // or runtime is a sibling: ../../lib/node_modules/@openscout/runtime
    const sibling = resolve(scoutPkg, "..", "runtime");
    if (isInstalledRuntimePackageDir(sibling)) return sibling;
  }

  return null;
}

function findBundledRuntimeDir(): string | null {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  return resolveBundledRuntimeDirFromModuleDir(moduleDir);
}

export function resolveBundledRuntimeDirFromModuleDir(moduleDir: string): string | null {
  const candidates = [
    // @openscout/runtime/dist/broker-process-manager.js
    resolve(moduleDir, ".."),
    // @openscout/scout/dist/runtime/broker-process-manager.mjs
    resolve(moduleDir, "..", ".."),
  ];

  for (const candidate of candidates) {
    if (!isInstalledRuntimePackageDir(candidate)) continue;

    // The source-linked CLI has the same private runtime shim as the
    // published package, but the shared dev service is owned by the sibling
    // packages/runtime directory. Keep that stable owner instead of making
    // every CLI command try to repoint launchd from runtime to cli.
    const sourceWorkspaceRuntime = resolveSourceWorkspaceRuntimeDir(candidate);
    if (sourceWorkspaceRuntime) return sourceWorkspaceRuntime;

    return candidate;
  }

  return null;
}

function resolveSourceWorkspaceRuntimeDir(bundledPackageDir: string): string | null {
  const packagesDir = dirname(bundledPackageDir);
  if (resolve(packagesDir, "cli") !== resolve(bundledPackageDir)) return null;

  const runtimeDir = join(packagesDir, "runtime");
  if (!existsSync(join(runtimeDir, "src"))) return null;
  if (!isInstalledRuntimePackageDir(runtimeDir)) return null;

  try {
    const cliPackage = JSON.parse(readFileSync(join(bundledPackageDir, "package.json"), "utf8")) as { name?: unknown };
    const runtimePackage = JSON.parse(readFileSync(join(runtimeDir, "package.json"), "utf8")) as { name?: unknown };
    return cliPackage.name === "@openscout/scout" && runtimePackage.name === "@openscout/runtime"
      ? runtimeDir
      : null;
  } catch {
    return null;
  }
}

function findWorkspaceRuntimeDir(startDir: string): string | null {
  let current = resolve(startDir);
  while (true) {
    const candidate = join(current, "packages", "runtime");
    if (existsSync(join(candidate, "package.json")) && existsSync(join(candidate, "src"))) {
      return candidate;
    }
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

function resolveBunExecutable(): string {
  const bun = resolveOptionalBunExecutable();
  if (bun) {
    return bun;
  }

  throw new Error("Unable to locate Bun for broker service management. Install Bun or set OPENSCOUT_BUN_BIN.");
}

function resolveOptionalBunExecutable(): string | null {
  return resolveResolvedBunExecutable(process.env)?.path ?? null;
}

function resolveBrokerServiceMode(): BrokerServiceMode {
  const explicit = (process.env.OPENSCOUT_BROKER_SERVICE_MODE ?? "").trim().toLowerCase();
  if (explicit === "prod" || explicit === "production") {
    return "prod";
  }
  if (explicit === "custom") {
    return "custom";
  }
  return "dev";
}

function resolveBrokerServiceLabel(mode: BrokerServiceMode): string {
  const explicit = process.env.OPENSCOUT_SERVICE_LABEL?.trim()
    || process.env.OPENSCOUT_BROKER_SERVICE_LABEL?.trim();
  if (explicit) {
    return explicit;
  }

  // A non-prod OPENSCOUT_INSTANCE owns its own label (app.openscout.<name>).
  const layout = deriveOpenScoutInstanceLayout();
  if (!layout.isProd) {
    return layout.serviceLabel;
  }
  return mode === "custom" ? "app.openscout.custom" : layout.serviceLabel;
}

export function resolveBrokerServiceConfig(): BrokerServiceConfig {
  const mode = resolveBrokerServiceMode();
  const label = resolveBrokerServiceLabel(mode);
  const serviceAdapter = resolveBrokerServiceAdapter();
  const uid = typeof process.getuid === "function" ? process.getuid() : Number.parseInt(process.env.UID ?? "0", 10);
  // Explicit OPENSCOUT_SUPPORT_DIRECTORY / OPENSCOUT_CONTROL_HOME always win
  // for the running process (the broker socket and journal must land where
  // the caller said). Only the *persisted* service definition swaps transient
  // /tmp paths for durable defaults: see persistentBrokerServiceConfig.
  const supportPaths = resolveOpenScoutSupportPaths();
  const supportDirectory = supportPaths.supportDirectory;
  const runtimeDirectory = join(supportDirectory, "runtime");
  const logsDirectory = join(supportDirectory, "logs", "broker");
  const controlHome = supportPaths.controlHome;
  const advertiseScope = resolveAdvertiseScope(
    process.env,
    () => readPersistedAdvertiseScope(supportDirectory),
  );
  const brokerHost = resolveBrokerHost(advertiseScope);
  const brokerPort = resolveBrokerListenPort();
  const brokerUrl = resolveBrokerUrl(brokerHost, brokerPort, advertiseScope);
  const brokerSocketPath = resolveBrokerListenSocketPath();
  const launchAgentPath = join(homedir(), "Library", "LaunchAgents", `${label}.plist`);

  return {
    label,
    mode,
    uid,
    domainTarget: `gui/${uid}`,
    serviceTarget: `gui/${uid}/${label}`,
    launchAgentPath,
    supportDirectory,
    runtimeDirectory,
    logsDirectory,
    stdoutLogPath: join(logsDirectory, "stdout.log"),
    stderrLogPath: join(logsDirectory, "stderr.log"),
    controlHome,
    runtimePackageDir: runtimePackageDir(),
    bunExecutable: serviceAdapter === "macos-scoutd"
      ? resolveBunExecutable()
      : resolveOptionalBunExecutable(),
    brokerHost,
    brokerPort,
    brokerUrl,
    brokerSocketPath,
    advertiseScope,
    coreAgents: readCoreAgentsSync(),
  };
}

export function resolveBrokerServiceAdapter(
  env: RuntimeEnv = process.env,
  platform: RuntimePlatform = process.platform,
): RuntimeServiceAdapterKind {
  return defaultServiceAdapterForPlatform(platform, env);
}

function readCoreAgentsSync(): string[] {
  try {
    const settingsPath = resolveOpenScoutSupportPaths().settingsPath;
    const raw = readFileSync(settingsPath, "utf8");
    const settings = JSON.parse(raw) as { agents?: { coreAgents?: unknown } };
    const raw_agents = settings?.agents?.coreAgents;
    if (Array.isArray(raw_agents)) {
      return raw_agents.filter((v): v is string => typeof v === "string" && v.trim().length > 0);
    }
  } catch {
    // settings.json missing or malformed — no core agents
  }
  return [];
}
