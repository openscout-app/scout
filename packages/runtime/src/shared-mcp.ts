/**
 * The shared Scout MCP server as a supervised service.
 *
 * One `scout mcp serve` process can serve every local Claude and Codex
 * session (see packages/cli/src/mcp/transport/shared-http.ts). It is opt-in:
 * `scout mcp install --shared` writes an opt-in file in the instance's
 * support directory, and scout-base runs the server on the instance's `mcp`
 * port while that file exists.
 *
 * `scout mcp install --force` turns it off by draining, not stopping: new
 * launches stop getting the shared URL, but sessions already pointed at it
 * keep it (a Codex app-server's launch flags and a running session's loaded
 * config can't be changed from outside). Every process pointed at the server
 * is registered as an empty file named by its pid in `shared-mcp-clients/`:
 * by the runtime when it starts a Codex app-server with the URL, and by the
 * server when a session opens, before it answers. scout-base removes the
 * opt-in, which stops the server, once no registered process is alive.
 */
import { readLoopbackKey, sharedMcpKeyFile } from "./loopback-key-file.js";
import { loopbackProofHeaders } from "./loopback-proof.js";
import { resolveOpenScoutStateDirectory } from "./support-paths.js";
import type { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { deriveOpenScoutInstanceLayout } from "./instance.js";

export const SHARED_MCP_OPT_IN_FILE = "shared-mcp.json";

export type SharedMcpOptIn = {
  /** Local tool profile selected at install. Older opt-ins use the default. */
  profile?: string;
  url: string;
  port: number;
  enabledAt: number;
  /** "draining": off for new launches, kept up while a registered client is alive. */
  state: "on" | "draining";
  /** When the drain started; set only while draining. */
  drainingSince?: number;
};

/**
 * A drain ends no sooner than this after it starts. A launch that read the
 * shared URL just before the drain registers its pid only after it spawns
 * (Codex config inspection and the spawn come first), so without this wait a
 * tick in between could stop the server the new session points at.
 */
export const SHARED_MCP_DRAIN_GRACE_MS = 30_000;

export const SHARED_MCP_CLIENTS_DIRECTORY = "shared-mcp-clients";

export function sharedMcpClientsDirectory(supportDirectory: string): string {
  return join(supportDirectory, SHARED_MCP_CLIENTS_DIRECTORY);
}

/**
 * Registers a process as pointed at the shared server: an empty file named by
 * its pid. One file per process, so writers never race. The server and
 * agent-sessions write the same file shape (OPENSCOUT_MCP_SHARED_CLIENTS_DIR).
 */
export function registerSharedMcpClient(clientsDirectory: string, pid: number): void {
  mkdirSync(clientsDirectory, { recursive: true });
  writeFileSync(join(clientsDirectory, String(pid)), "");
}

/** Registered clients still alive; the files of exited ones are removed. */
export function liveSharedMcpClients(supportDirectory: string, isAlive: (pid: number) => boolean = isSharedMcpClientAlive): number[] {
  const directory = sharedMcpClientsDirectory(supportDirectory);
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    return [];
  }
  const live: number[] = [];
  for (const name of names) {
    const pid = Number(name);
    if (Number.isInteger(pid) && pid > 1 && isAlive(pid)) {
      live.push(pid);
    } else {
      rmSync(join(directory, name), { force: true });
    }
  }
  return live.sort((a, b) => a - b);
}

export function sharedMcpOptInPath(supportDirectory: string): string {
  return join(supportDirectory, SHARED_MCP_OPT_IN_FILE);
}

/** The shared server's port for the current instance (prod: 43115). */
export function sharedMcpPort(env: NodeJS.ProcessEnv = process.env): number {
  return deriveOpenScoutInstanceLayout({ env }).ports.mcp;
}

export function sharedMcpUrl(port: number): string {
  return `http://127.0.0.1:${port}/mcp`;
}

/** The opt-in, or null when the shared server is off (or the file is unreadable). */
export function readSharedMcpOptIn(supportDirectory: string): SharedMcpOptIn | null {
  try {
    const value = JSON.parse(readFileSync(sharedMcpOptInPath(supportDirectory), "utf8")) as Partial<SharedMcpOptIn>;
    if (typeof value.port !== "number" || !Number.isInteger(value.port) || value.port <= 0) return null;
    return {
      url: sharedMcpUrl(value.port),
      ...(typeof value.profile === "string" ? { profile: value.profile } : {}),
      port: value.port,
      enabledAt: Number(value.enabledAt) || 0,
      state: value.state === "draining" ? "draining" : "on",
      ...(value.state === "draining" ? { drainingSince: Number(value.drainingSince) || 0 } : {}),
    };
  } catch {
    return null;
  }
}

function saveOptIn(supportDirectory: string, optIn: SharedMcpOptIn): SharedMcpOptIn {
  const path = sharedMcpOptInPath(supportDirectory);
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(optIn, null, 2)}\n`);
  renameSync(temp, path);
  return optIn;
}

/** Turns the shared server on, or back on from draining. */
export function writeSharedMcpOptIn(supportDirectory: string, endpoint: number | { port: number; profile: string }, now = Date.now()): SharedMcpOptIn {
  const previous = readSharedMcpOptIn(supportDirectory);
  const { port, profile } = typeof endpoint === "number"
    ? { port: endpoint, profile: previous?.port === endpoint ? previous.profile : undefined }
    : endpoint;
  return saveOptIn(supportDirectory, {
    url: sharedMcpUrl(port),
    port,
    ...(profile === undefined ? {} : { profile }),
    enabledAt: previous?.port === port ? previous.enabledAt : now,
    state: "on",
  });
}

/** Puts back an opt-in exactly as it was read (used to undo a failed enable). */
export function restoreSharedMcpOptIn(supportDirectory: string, optIn: SharedMcpOptIn): void {
  saveOptIn(supportDirectory, optIn);
}

/** Off for new launches; scout-base stops the server once its clients have exited. False when it was not on. */
export function drainSharedMcpOptIn(supportDirectory: string, now = Date.now()): boolean {
  const optIn = readSharedMcpOptIn(supportDirectory);
  if (!optIn) return false;
  if (optIn.state !== "draining") saveOptIn(supportDirectory, { ...optIn, state: "draining", drainingSince: now });
  return true;
}

export function isSharedMcpClientAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * One scout-base step before reconcile: a draining opt-in with no registered
 * client alive, and past SHARED_MCP_DRAIN_GRACE_MS, is removed, so reconcile
 * stops the server. The opt-in is read
 * again after the clients are listed, so a `scout mcp install --shared` that
 * ran meanwhile wins.
 */
export function settleSharedMcpOptIn(
  supportDirectory: string,
  options: { isAlive?: (pid: number) => boolean; log?: (message: string, detail?: unknown) => void; now?: () => number } = {},
): SharedMcpOptIn | null {
  const optIn = readSharedMcpOptIn(supportDirectory);
  if (!optIn) return null;
  const live = liveSharedMcpClients(supportDirectory, options.isAlive);
  if (optIn.state !== "draining" || live.length > 0) return optIn;
  if ((options.now ?? Date.now)() - (optIn.drainingSince ?? 0) < SHARED_MCP_DRAIN_GRACE_MS) return optIn;
  if (readSharedMcpOptIn(supportDirectory)?.state !== "draining") return readSharedMcpOptIn(supportDirectory);
  removeSharedMcpOptIn(supportDirectory);
  options.log?.("shared MCP server drained: no process pointed at it is still running");
  return null;
}

/** True when there was an opt-in to remove. */
export function removeSharedMcpOptIn(supportDirectory: string): boolean {
  const path = sharedMcpOptInPath(supportDirectory);
  if (!existsSync(path)) return false;
  rmSync(path, { force: true });
  return true;
}

/**
 * Environment for a harness that Scout starts, so its launch can point Scout
 * MCP at the shared server. Empty when the shared server is off or draining.
 */
export function sharedMcpLaunchEnvironment(supportDirectory: string): Record<string, string> {
  const optIn = readSharedMcpOptIn(supportDirectory);
  return optIn?.state === "on"
    ? { OPENSCOUT_MCP_SHARED_URL: optIn.url, OPENSCOUT_MCP_SHARED_CLIENTS_DIR: sharedMcpClientsDirectory(supportDirectory) }
    : {};
}

export type SharedMcpCommand = { command: string; args: string[]; cwd: string };

/**
 * How scout-base starts the shared server: the CLI entrypoint run with Bun,
 * since the server uses Bun.serve. An explicit OPENSCOUT_CLI_BIN wins; then
 * the source checkout's CLI; then the CLI packaged beside this runtime.
 */
export function resolveSharedMcpCommand(options: {
  profile?: string;
  port: number;
  bunExecutable: string | null;
  repoRoot: string | null;
  runtimePackageDir: string;
  env?: NodeJS.ProcessEnv;
  exists?: (path: string) => boolean;
}): SharedMcpCommand | null {
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const serveArgs = ["mcp", "serve", "--host", "127.0.0.1", "--port", String(options.port)];
  if (options.profile) serveArgs.push("--profile", options.profile);
  if (env.OPENSCOUT_MCP_ENABLE_NOTIFICATIONS === "1") serveArgs.push("--notifications");

  const explicit = [env.OPENSCOUT_CLI_BIN, env.SCOUT_CLI_BIN].map((value) => value?.trim()).find((value) => value && exists(value));
  if (explicit) return { command: explicit, args: serveArgs, cwd: options.runtimePackageDir };

  if (!options.bunExecutable) return null;
  const entrypoints = [
    options.repoRoot ? join(options.repoRoot, "packages", "cli", "bin", "scout.mjs") : null,
    join(options.runtimePackageDir, "bin", "scout.mjs"),
  ];
  const entrypoint = entrypoints.find((candidate): candidate is string => Boolean(candidate) && exists(candidate!));
  return entrypoint
    ? { command: options.bunExecutable, args: [entrypoint, ...serveArgs], cwd: options.runtimePackageDir }
    : null;
}

export const SHARED_MCP_MIN_RESTART_MS = 1_000;
export const SHARED_MCP_MAX_RESTART_MS = 60_000;
/** A server that ran this long was healthy; its next restart starts from the minimum delay. */
export const SHARED_MCP_STABLE_AFTER_MS = 60_000;

/**
 * Keeps one shared server running while `desired()` is true, and none while
 * it is false. Call `reconcile()` on a timer. A server that exits is
 * restarted with a doubling delay. Process and time edges are injectable, so
 * tests never touch the live supervisor.
 */
export function createSharedMcpSupervisor(options: {
  desired: () => boolean;
  spawn: () => ChildProcess;
  terminate: (child: ChildProcess) => Promise<void>;
  log: (message: string, detail?: unknown) => void;
  warn: (message: string, detail?: unknown) => void;
  now?: () => number;
}) {
  const now = options.now ?? Date.now;
  let child: ChildProcess | null = null;
  let startedAt = 0;
  let nextStartAt = 0;
  let delay = SHARED_MCP_MIN_RESTART_MS;
  let busy = false;
  let stopped = false;

  const scheduleRestart = () => {
    nextStartAt = now() + delay;
    delay = Math.min(delay * 2, SHARED_MCP_MAX_RESTART_MS);
  };

  const start = () => {
    let current: ChildProcess;
    try {
      current = options.spawn();
    } catch (error) {
      options.warn("shared MCP server could not start; retrying", error instanceof Error ? error.message : String(error));
      scheduleRestart();
      return;
    }
    child = current;
    startedAt = now();
    options.log("shared MCP server started", { pid: current.pid });
    let ended = false;
    const end = (code?: number | Error | null, signal?: NodeJS.Signals | null) => {
      if (ended) return;
      ended = true;
      if (child !== current) return;
      child = null;
      if (stopped) return;
      if (now() - startedAt >= SHARED_MCP_STABLE_AFTER_MS) delay = SHARED_MCP_MIN_RESTART_MS;
      scheduleRestart();
      options.warn("shared MCP server exited; restarting", { code: code instanceof Error ? code.message : code, signal, retryInMs: nextStartAt - now() });
    };
    current.once("exit", end);
    current.once("error", end);
  };

  return {
    async reconcile(): Promise<void> {
      if (busy || stopped) return;
      busy = true;
      try {
        if (!options.desired()) {
          delay = SHARED_MCP_MIN_RESTART_MS;
          nextStartAt = 0;
          const current = child;
          if (current) {
            child = null;
            options.log("stopping shared MCP server: the opt-in was removed", { pid: current.pid });
            await options.terminate(current);
          }
          return;
        }
        if (!child && now() >= nextStartAt) start();
      } finally {
        busy = false;
      }
    },
    running: () => child !== null,
    async stop(): Promise<void> {
      stopped = true;
      const current = child;
      child = null;
      if (current) await options.terminate(current);
    },
  };
}

export type ServiceDefinitionEnvironment = {
  values: Record<string, string>;
  source: string;
};

export type SharedMcpSupportResolution = {
  cliSupportDirectory: string;
  serviceSupportDirectory: string | null;
  serviceSupportSource: string | null;
  effectiveSupportDirectory: string;
  mismatch: boolean;
  explicitEnvOverride: boolean;
};

export type SharedMcpListenerProbe = {
  reachable: boolean;
  profile: string | null;
  status: number | null;
  error: string | null;
  version?: string | null;
  pid?: number | null;
  startedAt?: string | null;
  connections?: number | null;
};

export type SharedMcpHealthProbe = {
  reachable: boolean;
  ok: boolean;
  version: string | null;
  profile: string | null;
  multiProfile?: boolean;
  pid: number | null;
  startedAt: string | null;
  connections: number | null;
  status: number | null;
  error: string | null;
};

function decodeXmlEntities(text: string): string {
  return text
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", "\"")
    .replaceAll("&apos;", "'");
}

function parseLaunchAgentEnvironmentVariables(plistXml: string): Record<string, string> {
  const envBlockMatch = plistXml.match(
    /<key>\s*EnvironmentVariables\s*<\/key>\s*<dict>([\s\S]*?)<\/dict>/,
  );
  if (!envBlockMatch) return {};
  const values: Record<string, string> = {};
  const entryPattern = /<key>([\s\S]*?)<\/key>\s*<string>([\s\S]*?)<\/string>/g;
  for (const match of envBlockMatch[1]!.matchAll(entryPattern)) {
    const key = decodeXmlEntities(match[1]!.trim());
    const value = decodeXmlEntities(match[2]!.trim());
    if (key) values[key] = value;
  }
  return values;
}

function parseSystemdEnvironmentVariables(unitText: string): Record<string, string> {
  const values: Record<string, string> = {};
  for (const rawLine of unitText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("Environment=")) continue;
    let body = line.slice("Environment=".length).trim();
    if ((body.startsWith("\"") && body.endsWith("\"")) || (body.startsWith("'") && body.endsWith("'"))) {
      body = body.slice(1, -1);
    }
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    const key = body.slice(0, eq).trim();
    const value = body.slice(eq + 1).trim();
    if (key) values[key] = value;
  }
  return values;
}

/**
 * Inspect the installed LaunchAgent plist (macOS) or user systemd unit (Linux)
 * to read the environment variables configured for the running Scout service.
 */
export function readServiceDefinitionEnvironment(options: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
  serviceLabel?: string;
} = {}): ServiceDefinitionEnvironment | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.home ?? env.HOME?.trim() ?? homedir();
  const layout = deriveOpenScoutInstanceLayout({ env, home });

  if (platform === "darwin") {
    const label = options.serviceLabel ?? env.OPENSCOUT_SERVICE_LABEL?.trim() ?? env.OPENSCOUT_BROKER_SERVICE_LABEL?.trim() ?? layout.serviceLabel;
    const plistPath = join(home, "Library", "LaunchAgents", `${label}.plist`);
    if (!existsSync(plistPath)) return null;
    try {
      const xml = readFileSync(plistPath, "utf8");
      return { values: parseLaunchAgentEnvironmentVariables(xml), source: plistPath };
    } catch {
      return null;
    }
  }

  if (platform === "linux") {
    const unitName = options.serviceLabel ?? (layout.isProd ? "openscout-broker.service" : `openscout-broker-${layout.name}.service`);
    const unitPath = join(home, ".config", "systemd", "user", unitName);
    if (!existsSync(unitPath)) return null;
    try {
      const unitText = readFileSync(unitPath, "utf8");
      return { values: parseSystemdEnvironmentVariables(unitText), source: unitPath };
    } catch {
      return null;
    }
  }

  return null;
}

/**
 * Discover the support/state directory configured on the installed Scout service
 * definition, if any. Useful when the service runs with an explicit
 * OPENSCOUT_SUPPORT_DIRECTORY or OPENSCOUT_STATE_DIR that differs from the CLI default.
 */
export function readServiceSupportDirectory(options: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  home?: string;
  serviceLabel?: string;
} = {}): { supportDirectory: string; source: string } | null {
  const serviceEnv = readServiceDefinitionEnvironment(options);
  if (!serviceEnv) return null;
  const raw = serviceEnv.values.OPENSCOUT_STATE_DIR?.trim() || serviceEnv.values.OPENSCOUT_SUPPORT_DIRECTORY?.trim();
  if (!raw) return null;
  return { supportDirectory: resolve(raw), source: serviceEnv.source };
}

/**
 * Compare the CLI's resolved state directory against the running/installed
 * scout-base service's configured state directory. When the caller did not
 * explicitly override OPENSCOUT_STATE_DIR/OPENSCOUT_SUPPORT_DIRECTORY and a
 * service directory is discovered, effectiveSupportDirectory follows the
 * service so `shared-mcp.json` lands where scout-base watches it.
 */
export function resolveSharedMcpSupportDirectories(options: {
  env?: NodeJS.ProcessEnv;
  supportDirectory?: string;
  serviceSupportDirectory?: string | null;
  serviceSupportSource?: string | null;
  platform?: NodeJS.Platform;
  home?: string;
} = {}): SharedMcpSupportResolution {
  const env = options.env ?? process.env;
  const explicitEnv = env.OPENSCOUT_STATE_DIR?.trim() || env.OPENSCOUT_SUPPORT_DIRECTORY?.trim() || null;
  const home = options.home ?? (env.HOME?.trim() || undefined);
  const layout = deriveOpenScoutInstanceLayout({ env, ...(home ? { home } : {}) });
  const cliSupportDirectory = resolve(options.supportDirectory ?? explicitEnv ?? layout.supportDirectory);

  const discoveredService = options.serviceSupportDirectory !== undefined
    ? (options.serviceSupportDirectory
        ? { supportDirectory: resolve(options.serviceSupportDirectory), source: options.serviceSupportSource ?? "running service" }
        : null)
    : readServiceSupportDirectory({ env, platform: options.platform, home });

  const serviceSupportDirectory = discoveredService?.supportDirectory ?? null;
  const serviceSupportSource = discoveredService?.source ?? null;
  const mismatch = serviceSupportDirectory !== null && serviceSupportDirectory !== cliSupportDirectory;
  const explicitEnvOverride = Boolean(explicitEnv);
  const effectiveSupportDirectory = options.supportDirectory
    ? resolve(options.supportDirectory)
    : (!explicitEnvOverride && serviceSupportDirectory ? serviceSupportDirectory : cliSupportDirectory);

  return {
    cliSupportDirectory,
    serviceSupportDirectory,
    serviceSupportSource,
    effectiveSupportDirectory,
    mismatch,
    explicitEnvOverride,
  };
}

/** Read at use: a listener restart rotates the key even if the port stays put. */
export function sharedMcpDiagnosticsHeaders(directory: string, port: number, path: "/stats" | "/sessions") {
  return loopbackProofHeaders(readLoopbackKey(sharedMcpKeyFile(directory, port)), "shared-mcp", { method: "GET", path });
}

/** Fast unauthenticated loopback probe against the shared Scout MCP HTTP listener (/health). */
export async function probeSharedMcpHealth(port: number, timeoutMs = 1_000): Promise<SharedMcpHealthProbe> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, {
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      return {
        reachable: false, ok: false, version: null, profile: null, pid: null,
        startedAt: null, connections: null, status: response.status, error: `HTTP ${response.status}`,
      };
    }
    const payload = await response.json().catch(() => null) as {
      ok?: unknown; version?: unknown; profile?: unknown; multiProfile?: unknown; pid?: unknown; startedAt?: unknown; connections?: unknown;
    } | null;
    return {
      reachable: true,
      ok: payload?.ok === true,
      version: typeof payload?.version === "string" ? payload.version : null,
      profile: typeof payload?.profile === "string" ? payload.profile : null,
      ...(payload?.multiProfile === true ? { multiProfile: true } : {}),
      pid: typeof payload?.pid === "number" ? payload.pid : null,
      startedAt: typeof payload?.startedAt === "string" ? payload.startedAt : null,
      connections: typeof payload?.connections === "number" ? payload.connections : null,
      status: response.status,
      error: null,
    };
  } catch (error) {
    const cause = error && typeof error === "object" && "cause" in error
      ? (error as { cause?: { code?: string; message?: string } }).cause
      : undefined;
    const code = cause?.code ?? (error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : null);
    const detail = code || (error instanceof Error ? error.message : String(error));
    return {
      reachable: false, ok: false, version: null, profile: null, pid: null,
      startedAt: null, connections: null, status: null, error: detail,
    };
  }
}

/** Single fast probe against the shared Scout MCP HTTP listener (/stats). */
export async function probeSharedMcpServer(port: number, timeoutMs = 1_000, supportDirectory = resolveOpenScoutStateDirectory()): Promise<SharedMcpListenerProbe> {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/stats`, {
      headers: sharedMcpDiagnosticsHeaders(supportDirectory, port, "/stats"), redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      return { reachable: false, profile: null, status: response.status, error: `HTTP ${response.status}` };
    }
    const payload = await response.json().catch(() => null) as {
      profile?: unknown; version?: unknown; pid?: unknown; startedAt?: unknown; connections?: unknown;
    } | null;
    const profile = typeof payload?.profile === "string" ? payload.profile : null;
    return {
      reachable: true,
      profile,
      status: response.status,
      error: null,
      ...(typeof payload?.version === "string" ? { version: payload.version } : {}),
      ...(typeof payload?.pid === "number" ? { pid: payload.pid } : {}),
      ...(typeof payload?.startedAt === "string" ? { startedAt: payload.startedAt } : {}),
      ...(typeof payload?.connections === "number" ? { connections: payload.connections } : {}),
    };
  } catch (error) {
    const cause = error && typeof error === "object" && "cause" in error
      ? (error as { cause?: { code?: string; message?: string } }).cause
      : undefined;
    const code = cause?.code ?? (error && typeof error === "object" && "code" in error ? String((error as { code?: unknown }).code) : null);
    const detail = code || (error instanceof Error ? error.message : String(error));
    return { reachable: false, profile: null, status: null, error: detail };
  }
}
