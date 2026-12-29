/**
 * Zero-lingering host sweep (`scout.host.sweep/v1`).
 *
 * Ensures dev and production Scout upgrades move the entire local machine
 * forward together with zero lingering processes, shadow binaries, stale IDE
 * plugins/sidecars, dead sockets, or orphaned cardless tmux sessions.
 */
import { execFile } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

import { resolveBrokerControlUrl } from "@openscout/runtime/config";

import { readProcessTable, type ProcessRecord } from "./app-lifecycle.ts";
import { resolveCliPackageRoot, resolveCliVersionInfo } from "../shared/version.ts";
import { findMcpStdioClients } from "./version-drift.ts";

export const SCOUT_HOST_SWEEP_SCHEMA = "scout.host.sweep/v1" as const;

export type HostSweepCategory =
  | "plugin"
  | "binary"
  | "process"
  | "socket"
  | "tmux";

export type HostSweepItemStatus =
  | "applied"
  | "planned"
  | "current"
  | "protected"
  | "skipped"
  | "failed";

export type HostSweepActionItem = {
  category: HostSweepCategory;
  target: string;
  action: string;
  status: HostSweepItemStatus;
  detail: string;
  pid?: number;
};

export type HostSweepResult = {
  ok: boolean;
  schema: typeof SCOUT_HOST_SWEEP_SCHEMA;
  dryRun: boolean;
  observedAt: string;
  cliVersion: string;
  cliSource: string | null;
  pluginsRoot: string | null;
  items: HostSweepActionItem[];
  counts: {
    pluginsSynced: number;
    binariesCleaned: number;
    processesRecycled: number;
    socketsPruned: number;
    tmuxReaped: number;
    failed: number;
  };
};

export type HostSweepOptions = {
  dryRun?: boolean;
  force?: boolean;
  /** Recycle superseded unbridged stdio `scout mcp` processes (enabled by `force`). */
  recycleMcpStdio?: boolean;
  /** True when the caller already stopped the broker (e.g. `suite:up` stop window). */
  brokerStopped?: boolean;
  skipPlugins?: boolean;
  skipBinaries?: boolean;
  skipProcesses?: boolean;
  skipTmux?: boolean;
  env?: NodeJS.ProcessEnv;
  home?: string;
  selfPid?: number;
  now?: () => number;
  pluginsRoot?: string | null;
  cliSource?: string | null;
  activeCliPath?: string | null;
  cliVersion?: string;
  cliDistMtimeMs?: number | null;
  processes?: () => ProcessRecord[] | null;
  isPidAlive?: (pid: number) => boolean;
  probeUnixSocket?: (
    sockPath: string,
  ) => ("open" | "dead" | "unknown") | Promise<"open" | "dead" | "unknown">;
  signalProcess?: (pid: number, signal: NodeJS.Signals) => void;
  listTmuxSessions?: () => (string[] | null) | Promise<string[] | null>;
  killTmuxSession?: (sessionName: string) => boolean | Promise<boolean>;
  listActiveFlightIdentifiers?: () => Promise<Set<string> | null>;
};

const CARDLESS_TMUX_SESSION_RE = /^session-[a-z0-9]{6,}-[a-z0-9]{4,}$/;
const ACTIVE_FLIGHT_STATES = new Set(["queued", "waking", "running", "waiting"]);

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function buildAncestorPidSet(
  selfPid: number,
  processes: readonly ProcessRecord[],
): Set<number> {
  const protectedPids = new Set<number>([1]);
  if (Number.isInteger(selfPid) && selfPid > 1) {
    protectedPids.add(selfPid);
  }
  const byPid = new Map<number, ProcessRecord>();
  for (const proc of processes) {
    byPid.set(proc.pid, proc);
  }
  let cursor = selfPid;
  for (let depth = 0; depth < 32; depth += 1) {
    const record = byPid.get(cursor);
    if (!record || record.ppid <= 1 || protectedPids.has(record.ppid)) break;
    protectedPids.add(record.ppid);
    cursor = record.ppid;
  }
  return protectedPids;
}

export function resolveBundledPluginsRoot(cliPackageRoot = resolveCliPackageRoot()): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "plugins"),
    resolve(here, "..", "plugins"),
    ...(cliPackageRoot
      ? [
          resolve(cliPackageRoot, "dist", "plugins"),
          resolve(cliPackageRoot, "..", "..", "plugins"),
        ]
      : []),
  ];
  for (const candidate of candidates) {
    if (existsSync(join(candidate, "antigravity", "plugin.json"))) {
      return candidate;
    }
  }
  return null;
}

function resolveCliDistMtimeMs(cliPackageRoot = resolveCliPackageRoot()): number | null {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, "build-manifest.json"),
    resolve(here, "main.mjs"),
    resolve(here, "..", "build-manifest.json"),
    ...(cliPackageRoot
      ? [
          resolve(cliPackageRoot, "dist", "build-manifest.json"),
          resolve(cliPackageRoot, "dist", "main.mjs"),
        ]
      : []),
  ];
  for (const candidate of candidates) {
    try {
      return statSync(candidate).mtimeMs;
    } catch {
      // Continue.
    }
  }
  return null;
}

function safeRealpath(targetPath: string): string | null {
  try {
    return realpathSync(targetPath);
  } catch {
    return null;
  }
}

function splitCommandTokens(args: string): string[] {
  return args
    .trim()
    .split(/\s+/)
    .map((token) => token.replace(/^['"]+|['"]+$/g, "").replace(/\\/g, "/"))
    .filter(Boolean);
}

function isJsRuntimeExecutableToken(token: string): boolean {
  const base = basename(token);
  return base === "node" || base === "bun" || /^node(?:\d+(?:\.\d+)*)?$/.test(base);
}

export function isAntigravitySidecarProcess(proc: Pick<ProcessRecord, "args" | "executable"> | undefined): boolean {
  if (!proc) return false;
  const normalizedArgs = proc.args.replace(/\\/g, "/");
  const tokens = splitCommandTokens(proc.args);
  if (tokens.length === 0) return false;
  const isSidecarScript = (token: string) =>
    token.includes("/sidecars/scout-events/") && token.endsWith(".mjs");
  if (isSidecarScript(tokens[0]!)) return true;
  if (isJsRuntimeExecutableToken(tokens[0]!) && tokens.slice(1).some(isSidecarScript)) {
    return true;
  }
  const lowerArgs = normalizedArgs.toLowerCase();
  const lowerExe = (proc.executable || "").replace(/\\/g, "/").toLowerCase();
  if (
    normalizedArgs.includes("sidecar_sdk/register_loader")
    && (lowerArgs.includes("antigravity") || lowerExe.includes("antigravity"))
  ) {
    return true;
  }
  return false;
}

function defaultProbeUnixSocket(sockPath: string, timeoutMs = 400): Promise<"open" | "dead" | "unknown"> {
  return new Promise((resolveProbe) => {
    let settled = false;
    const socket = createConnection({ path: sockPath });
    const finish = (state: "open" | "dead" | "unknown") => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolveProbe(state);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish("open"));
    socket.once("timeout", () => finish("unknown"));
    socket.once("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ECONNREFUSED" || err.code === "ENOENT" || err.code === "ENOTSOCK") {
        finish("dead");
      } else {
        finish("unknown");
      }
    });
  });
}

function findNearestPackageRoot(targetPath: string): string | null {
  let cursor = dirname(targetPath);
  for (let depth = 0; depth < 4; depth += 1) {
    if (existsSync(join(cursor, "package.json"))) {
      return cursor;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return null;
}

function directoriesEqual(srcPath: string, destPath: string): boolean {
  let srcStat;
  let destStat;
  try {
    srcStat = lstatSync(srcPath);
    destStat = lstatSync(destPath);
  } catch {
    return false;
  }
  if (srcStat.isSymbolicLink() || destStat.isSymbolicLink()) {
    if (!srcStat.isSymbolicLink() || !destStat.isSymbolicLink()) return false;
    try {
      return readlinkSync(srcPath) === readlinkSync(destPath);
    } catch {
      return false;
    }
  }
  if (srcStat.isDirectory() !== destStat.isDirectory()) return false;
  if (srcStat.isFile() !== destStat.isFile()) return false;
  if (srcStat.isFile()) {
    if (srcStat.size !== destStat.size) return false;
    try {
      return readFileSync(srcPath).equals(readFileSync(destPath));
    } catch {
      return false;
    }
  }
  if (!srcStat.isDirectory()) return false;
  let srcEntries: string[];
  let destEntries: string[];
  try {
    srcEntries = readdirSync(srcPath).sort();
    destEntries = readdirSync(destPath).sort();
  } catch {
    return false;
  }
  if (srcEntries.length !== destEntries.length) return false;
  for (let i = 0; i < srcEntries.length; i += 1) {
    if (srcEntries[i] !== destEntries[i]) return false;
    if (!directoriesEqual(join(srcPath, srcEntries[i]!), join(destPath, destEntries[i]!))) {
      return false;
    }
  }
  return true;
}

function syncDirectoryTree(input: {
  category: "plugin";
  target: string;
  src: string;
  dest: string;
  dryRun: boolean;
  force: boolean;
  replaceDirectory?: boolean;
}): HostSweepActionItem {
  if (!existsSync(input.src)) {
    return {
      category: input.category,
      target: input.target,
      action: "sync-plugin",
      status: "skipped",
      detail: `Bundled source ${input.src} not present.`,
    };
  }
  let isSymlink = false;
  let brokenSymlink = false;
  try {
    isSymlink = lstatSync(input.dest).isSymbolicLink();
    brokenSymlink = isSymlink && !existsSync(input.dest);
  } catch {
    isSymlink = false;
  }
  if (isSymlink && !brokenSymlink) {
    return {
      category: input.category,
      target: input.target,
      action: "sync-plugin",
      status: "current",
      detail: `Preserved live symlink ${input.dest}.`,
    };
  }
  if (!isSymlink && existsSync(input.dest) && directoriesEqual(input.src, input.dest)) {
    return {
      category: input.category,
      target: input.target,
      action: "sync-plugin",
      status: "current",
      detail: `Already current at ${input.dest}.`,
    };
  }
  if (input.dryRun) {
    return {
      category: input.category,
      target: input.target,
      action: "sync-plugin",
      status: "planned",
      detail: brokenSymlink
        ? `Would replace broken symlink ${input.dest} from ${input.src}.`
        : `Would sync ${input.dest} from ${input.src}.`,
    };
  }
  const stagingDir = `${input.dest}.staging-${process.pid}-${Date.now()}`;
  const backupDir = `${input.dest}.backup-${process.pid}-${Date.now()}`;
  try {
    mkdirSync(dirname(input.dest), { recursive: true });
    rmSync(stagingDir, { recursive: true, force: true });
    cpSync(input.src, stagingDir, { recursive: true, force: true });
    if (isSymlink) {
      unlinkSync(input.dest);
      renameSync(stagingDir, input.dest);
    } else if (input.replaceDirectory && existsSync(input.dest)) {
      renameSync(input.dest, backupDir);
      try {
        renameSync(stagingDir, input.dest);
      } catch (swapError) {
        try {
          renameSync(backupDir, input.dest);
        } catch {
          // Best-effort rollback.
        }
        throw swapError;
      }
      rmSync(backupDir, { recursive: true, force: true });
    } else if (existsSync(input.dest)) {
      cpSync(stagingDir, input.dest, { recursive: true, force: true });
      rmSync(stagingDir, { recursive: true, force: true });
    } else {
      renameSync(stagingDir, input.dest);
    }
    return {
      category: input.category,
      target: input.target,
      action: "sync-plugin",
      status: "applied",
      detail: `Synced ${input.dest}.`,
    };
  } catch (error) {
    return {
      category: input.category,
      target: input.target,
      action: "sync-plugin",
      status: "failed",
      detail: `Failed syncing ${input.dest}: ${error instanceof Error ? error.message : String(error)}`,
    };
  } finally {
    rmSync(stagingDir, { recursive: true, force: true });
  }
}

function syncInstalledHostPlugins(input: {
  home: string;
  env: NodeJS.ProcessEnv;
  pluginsRoot: string | null;
  dryRun: boolean;
  force: boolean;
}): { items: HostSweepActionItem[]; antigravityUpdated: boolean } {
  const items: HostSweepActionItem[] = [];
  let antigravityUpdated = false;
  if (!input.pluginsRoot) {
    return { items, antigravityUpdated };
  }
  const xdgConfig = input.env.XDG_CONFIG_HOME?.trim() || join(input.home, ".config");

  // 1. Antigravity canonical plugin + retire duplicate `scout-antigravity`
  const agyConfigDir = join(input.home, ".gemini", "config");
  if (existsSync(agyConfigDir)) {
    const agyPluginsDir = join(agyConfigDir, "plugins");
    const agyItem = syncDirectoryTree({
      category: "plugin",
      target: "antigravity:scout",
      src: join(input.pluginsRoot, "antigravity"),
      dest: join(agyPluginsDir, "scout"),
      dryRun: input.dryRun,
      force: input.force,
      replaceDirectory: true,
    });
    items.push(agyItem);
    if (agyItem.status === "applied") {
      antigravityUpdated = true;
    }

    const legacyAgy = join(agyPluginsDir, "scout-antigravity");
    if (existsSync(legacyAgy)) {
      if (input.dryRun) {
        items.push({
          category: "plugin",
          target: "antigravity:scout-antigravity",
          action: "remove-retired-plugin",
          status: "planned",
          detail: `Would remove retired duplicate plugin ${legacyAgy}.`,
        });
      } else {
        rmSync(legacyAgy, { recursive: true, force: true });
        items.push({
          category: "plugin",
          target: "antigravity:scout-antigravity",
          action: "remove-retired-plugin",
          status: "applied",
          detail: `Removed retired duplicate plugin ${legacyAgy}.`,
        });
      }
    }
  }

  // 2. Claude Code installed plugin directory (if installed locally)
  for (const name of ["openscout", "scout"]) {
    const claudePluginDest = join(input.home, ".claude", "plugins", name);
    if (existsSync(claudePluginDest)) {
      items.push(
        syncDirectoryTree({
          category: "plugin",
          target: `claude:${name}`,
          src: join(input.pluginsRoot, "claude-code"),
          dest: claudePluginDest,
          dryRun: input.dryRun,
          force: input.force,
          replaceDirectory: true,
        }),
      );
    }
  }

  // 3. Skill-directory ADEs (`t3-code`, `cursor`, `opencode`, `hermes`)
  const skillTargets: Array<{ label: string; pluginDir: string; detectDir: string; skillsDest: string }> = [
    { label: "t3", pluginDir: "t3-code", detectDir: join(input.home, ".t3"), skillsDest: join(input.home, ".t3", "skills") },
    { label: "cursor", pluginDir: "cursor", detectDir: join(input.home, ".cursor"), skillsDest: join(input.home, ".cursor", "skills") },
    { label: "opencode", pluginDir: "opencode", detectDir: join(xdgConfig, "opencode"), skillsDest: join(xdgConfig, "opencode", "skills") },
    { label: "hermes", pluginDir: "hermes", detectDir: join(input.home, ".hermes"), skillsDest: join(input.home, ".hermes", "skills") },
  ];
  for (const target of skillTargets) {
    if (!existsSync(target.detectDir)) continue;
    const bundledSkillsDir = join(input.pluginsRoot, target.pluginDir, "skills");
    if (!existsSync(bundledSkillsDir)) continue;
    let skillNames: string[] = [];
    try {
      skillNames = readdirSync(bundledSkillsDir);
    } catch {
      continue;
    }
    for (const skillName of skillNames) {
      const srcSkill = join(bundledSkillsDir, skillName);
      try {
        if (!statSync(srcSkill).isDirectory()) continue;
      } catch {
        continue;
      }
      items.push(
        syncDirectoryTree({
          category: "plugin",
          target: `${target.label}:skill:${skillName}`,
          src: srcSkill,
          dest: join(target.skillsDest, skillName),
          dryRun: input.dryRun,
          force: input.force,
          replaceDirectory: true,
        }),
      );
    }
  }

  return { items, antigravityUpdated };
}

function findReferencingMcpConfig(
  home: string,
  env: NodeJS.ProcessEnv,
  binPath: string,
  candidateReal: string,
): string | null {
  const xdgConfig = env.XDG_CONFIG_HOME?.trim() || join(home, ".config");
  const configPaths = [
    join(home, ".cursor", "mcp.json"),
    join(home, ".claude.json"),
    join(home, ".codex", "config.toml"),
    join(home, ".gemini", "config", "mcp_config.json"),
    join(home, ".gemini", "config", "plugins", "scout", "mcp_config.json"),
    join(home, ".gemini", "antigravity", "mcp_config.json"),
    join(home, ".gemini", "antigravity-cli", "mcp_config.json"),
    join(xdgConfig, "opencode", "opencode.json"),
    join(home, ".hermes", "config.yaml"),
    join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json"),
  ];
  for (const cfgPath of configPaths) {
    if (!existsSync(cfgPath)) continue;
    try {
      const content = readFileSync(cfgPath, "utf8");
      if (content.includes(binPath) || content.includes(candidateReal)) {
        return cfgPath;
      }
    } catch {
      // Ignore unreadable config file.
    }
  }
  return null;
}

function reconcileShadowBinaries(input: {
  home: string;
  env: NodeJS.ProcessEnv;
  cliSource: string | null;
  activeCliPath: string | null;
  dryRun: boolean;
  force: boolean;
}): HostSweepActionItem[] {
  const items: HostSweepActionItem[] = [];
  const candidateBins = new Set<string>([
    join(input.home, ".local", "bin", "scout"),
    join(input.home, ".bun", "bin", "scout"),
    join(input.home, ".local", "lib", "node_modules", ".bin", "scout"),
  ]);
  for (const dir of (input.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    candidateBins.add(join(dir, "scout"));
  }

  const activeReal = input.activeCliPath ? (safeRealpath(input.activeCliPath) ?? resolve(input.activeCliPath)) : null;
  const activePackageRoot = activeReal ? findNearestPackageRoot(activeReal) : null;

  for (const binPath of candidateBins) {
    let st;
    try {
      st = lstatSync(binPath);
    } catch {
      continue;
    }
    const isLink = st.isSymbolicLink();
    const targetExists = existsSync(binPath);
    if (isLink && !targetExists) {
      if (input.dryRun) {
        items.push({
          category: "binary",
          target: binPath,
          action: "remove-broken-shim",
          status: "planned",
          detail: `Would remove broken scout symlink ${binPath}.`,
        });
      } else {
        try {
          unlinkSync(binPath);
          items.push({
            category: "binary",
            target: binPath,
            action: "remove-broken-shim",
            status: "applied",
            detail: `Removed broken scout symlink ${binPath}.`,
          });
        } catch (error) {
          items.push({
            category: "binary",
            target: binPath,
            action: "remove-broken-shim",
            status: "failed",
            detail: `Failed removing ${binPath}: ${error instanceof Error ? error.message : String(error)}`,
          });
        }
      }
      continue;
    }

    if (!activeReal) continue;
    const candidateReal = safeRealpath(binPath) ?? resolve(binPath);
    if (candidateReal === activeReal) continue;
    const candidatePackageRoot = findNearestPackageRoot(candidateReal);
    if (activePackageRoot && candidatePackageRoot === activePackageRoot) continue;

    // Never treat a canonical checkout launcher (`~/.local/bin/scout -> <repo>/packages/cli/bin/scout`)
    // as a shadow shim, even when `--force` runs or `deliver --sweep` runs from a linked worktree.
    const isCheckoutLauncher = Boolean(
      candidatePackageRoot
      && (existsSync(resolve(candidatePackageRoot, "..", "..", ".git")) || existsSync(resolve(candidatePackageRoot, ".git"))),
    );
    if (isCheckoutLauncher) {
      items.push({
        category: "binary",
        target: binPath,
        action: "keep-checkout-launcher",
        status: "current",
        detail: `Kept checkout launcher ${binPath} (-> ${candidateReal}).`,
      });
      continue;
    }

    const referencingConfig = findReferencingMcpConfig(input.home, input.env, binPath, candidateReal);
    if (referencingConfig) {
      items.push({
        category: "binary",
        target: binPath,
        action: "keep-referenced-binary",
        status: "protected",
        detail: `Protected ${binPath}: referenced by MCP config ${referencingConfig}; repoint that config before removing.`,
      });
      continue;
    }

    // Never remove a non-broken shadow binary unless `--force` is explicitly passed.
    if (!input.force) {
      items.push({
        category: "binary",
        target: binPath,
        action: "flag-shadow-binary",
        status: "protected",
        detail: `Shadow scout binary ${binPath} (-> ${candidateReal}) differs from active ${activeReal}; pass --force to remove.`,
      });
      continue;
    }

    if (input.dryRun) {
      items.push({
        category: "binary",
        target: binPath,
        action: "remove-shadow-binary",
        status: "planned",
        detail: `Would remove shadow scout binary ${binPath} (-> ${candidateReal}).`,
      });
    } else {
      try {
        unlinkSync(binPath);
        items.push({
          category: "binary",
          target: binPath,
          action: "remove-shadow-binary",
          status: "applied",
          detail: `Removed shadow scout binary ${binPath} (-> ${candidateReal}).`,
        });
      } catch (error) {
        items.push({
          category: "binary",
          target: binPath,
          action: "remove-shadow-binary",
          status: "failed",
          detail: `Failed removing ${binPath}: ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    }
  }

  return items;
}

export function parseUnattachedTmuxSessions(stdout: string): string[] {
  const result: string[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const [namePart, attachedPart] = trimmed.split("\t");
    const name = namePart?.trim() ?? "";
    if (!name) continue;
    if (attachedPart !== undefined) {
      const attachedCount = Number.parseInt(attachedPart.trim(), 10);
      if (Number.isFinite(attachedCount) && attachedCount > 0) {
        continue;
      }
    }
    result.push(name);
  }
  return result;
}

async function defaultListTmuxSessions(): Promise<string[] | null> {
  try {
    const { stdout } = await execFileAsync("tmux", ["list-sessions", "-F", "#{session_name}\t#{session_attached}"], {
      encoding: "utf8",
      timeout: 3_000,
    });
    return parseUnattachedTmuxSessions(stdout);
  } catch (error) {
    const stderr = typeof (error as { stderr?: unknown })?.stderr === "string"
      ? ((error as { stderr: string }).stderr).toLowerCase()
      : "";
    const code = (error as { code?: unknown })?.code;
    if (code === "ENOENT" || stderr.includes("no server running") || stderr.includes("error connecting")) {
      return [];
    }
    return null;
  }
}

async function defaultKillTmuxSession(sessionName: string): Promise<boolean> {
  try {
    await execFileAsync("tmux", ["kill-session", "-t", `=${sessionName}`], {
      encoding: "utf8",
      timeout: 5_000,
    });
    return true;
  } catch {
    return false;
  }
}

export function parseActiveFlightIdentifiers(payload: unknown): Set<string> | null {
  let flights: unknown[] | null = null;
  if (Array.isArray(payload)) {
    flights = payload;
  } else if (payload && typeof payload === "object") {
    const record = payload as { flights?: unknown; items?: unknown };
    if (Array.isArray(record.flights)) {
      flights = record.flights;
    } else if (Array.isArray(record.items)) {
      flights = record.items;
    }
  }
  if (flights === null) {
    return null;
  }
  const activeIds = new Set<string>();
  for (const raw of flights) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return null;
    }
    const flight = raw as Record<string, unknown>;
    if (typeof flight.state !== "string" || !flight.state.trim()) {
      return null;
    }
    const state = flight.state.trim();
    if (!ACTIVE_FLIGHT_STATES.has(state)) continue;
    let recordedForFlight = 0;
    for (const field of [
      flight.targetAgentId,
      flight.sessionId,
      (flight.metadata as Record<string, unknown> | undefined)?.targetSessionId,
    ]) {
      if (typeof field === "string" && field.trim()) {
        activeIds.add(field.trim());
        recordedForFlight += 1;
      }
    }
    if (recordedForFlight === 0) {
      return null;
    }
  }
  return activeIds;
}

async function defaultListActiveFlightIdentifiers(env: NodeJS.ProcessEnv): Promise<Set<string> | null> {
  try {
    const brokerUrl = (env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl()).replace(/\/+$/, "");
    const response = await fetch(`${brokerUrl}/v1/flights?active=1`, {
      signal: AbortSignal.timeout(2_500),
    });
    if (!response.ok) return null;
    const payload = (await response.json()) as unknown;
    return parseActiveFlightIdentifiers(payload);
  } catch {
    return null;
  }
}

export async function runHostSweep(options: HostSweepOptions = {}): Promise<HostSweepResult> {
  const env = options.env ?? process.env;
  const home = options.home ?? (env.HOME?.trim() || homedir());
  const dryRun = Boolean(options.dryRun);
  const force = Boolean(options.force);
  const nowMs = (options.now ?? Date.now)();
  const selfPid = options.selfPid ?? process.pid;
  const cliInfo = resolveCliVersionInfo();
  const cliVersion = options.cliVersion ?? cliInfo.version;
  const cliSource = options.cliSource !== undefined ? options.cliSource : cliInfo.source;
  const activeCliPath = options.activeCliPath !== undefined ? options.activeCliPath : cliInfo.executable;
  const pluginsRoot = options.pluginsRoot !== undefined ? options.pluginsRoot : resolveBundledPluginsRoot();
  const cliDistMtimeMs = options.cliDistMtimeMs !== undefined ? options.cliDistMtimeMs : resolveCliDistMtimeMs();
  const isPidAlive = options.isPidAlive ?? defaultIsPidAlive;
  const probeUnixSocket = options.probeUnixSocket ?? ((sockPath: string) => defaultProbeUnixSocket(sockPath));
  const signalProcess = options.signalProcess ?? ((pid: number, sig: NodeJS.Signals) => {
    process.kill(pid, sig);
  });

  const items: HostSweepActionItem[] = [];

  // 1. Sync IDE/ADE plugins & skills
  let antigravityUpdated = false;
  if (!options.skipPlugins) {
    const pluginSync = syncInstalledHostPlugins({
      home,
      env,
      pluginsRoot,
      dryRun,
      force,
    });
    items.push(...pluginSync.items);
    antigravityUpdated = pluginSync.antigravityUpdated;
  }

  // 2. Shadow / broken `scout` binary hygiene
  if (!options.skipBinaries) {
    items.push(
      ...reconcileShadowBinaries({
        home,
        env,
        cliSource,
        activeCliPath,
        dryRun,
        force,
      }),
    );
  }

  // 3. Process table sweep + Antigravity sidecar sockets
  if (!options.skipProcesses) {
    const processes = options.processes
      ? options.processes()
      : (() => {
          try {
            return readProcessTable();
          } catch {
            return null;
          }
        })();
    const protectedPids = processes ? buildAncestorPidSet(selfPid, processes) : new Set<number>([1, selfPid]);
    const signaledPids = new Set<number>();

    const terminatePid = (pid: number, target: string, action: string, label: string) => {
      if (signaledPids.has(pid)) return;
      if (protectedPids.has(pid)) {
        items.push({
          category: "process",
          target,
          action,
          status: "protected",
          pid,
          detail: `Skipped ancestor/current process ${label} (pid ${pid}).`,
        });
        return;
      }
      signaledPids.add(pid);
      if (dryRun) {
        items.push({
          category: "process",
          target,
          action,
          status: "planned",
          pid,
          detail: `Would recycle ${label} (pid ${pid}).`,
        });
        return;
      }
      try {
        signalProcess(pid, "SIGTERM");
        items.push({
          category: "process",
          target,
          action,
          status: "applied",
          pid,
          detail: `Recycled ${label} (pid ${pid}).`,
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === "ESRCH") {
          items.push({
            category: "process",
            target,
            action,
            status: "applied",
            pid,
            detail: `Process ${label} (pid ${pid}) already exited.`,
          });
          return;
        }
        items.push({
          category: "process",
          target,
          action,
          status: "failed",
          pid,
          detail: `Failed recycling ${label} (pid ${pid}): ${error instanceof Error ? error.message : String(error)}`,
        });
      }
    };

    if (processes) {
      // 3a. Superseded unbridged `scout mcp` stdio servers (opt-in via `force` or `recycleMcpStdio` so active sessions aren't severed mid-turn)
      const shouldRecycleMcpStdio = Boolean(options.recycleMcpStdio || force);
      const stdioClients = findMcpStdioClients(processes, nowMs, cliDistMtimeMs);
      for (const client of stdioClients) {
        if (!client.superseded || client.bridged) continue;
        if (!shouldRecycleMcpStdio) {
          items.push({
            category: "process",
            target: `mcp-stdio:${client.pid}`,
            action: "flag-mcp-stdio",
            status: "protected",
            pid: client.pid,
            detail: `Protected live ${client.parentHarness} scout mcp server (pid ${client.pid}); pass --force to recycle active session pipes.`,
          });
          continue;
        }
        terminatePid(
          client.pid,
          `mcp-stdio:${client.pid}`,
          "recycle-mcp-stdio",
          `superseded ${client.parentHarness} scout mcp server`,
        );
      }
    }

    // 3b. Antigravity App sidecar sockets (`~/.openscout/run/agy-app/<pid>.sock`)
    const openscoutHome = env.OPENSCOUT_HOME?.trim() || join(home, ".openscout");
    const agySockDir = env.OPENSCOUT_ANTIGRAVITY_APP_SOCKET_DIR?.trim() || join(openscoutHome, "run", "agy-app");
    const sidecarBridgePath = join(home, ".gemini", "config", "plugins", "scout", "sidecars", "scout-events", "bridge.mjs");
    let sidecarMtimeMs: number | null = null;
    try {
      sidecarMtimeMs = statSync(sidecarBridgePath).mtimeMs;
    } catch {
      sidecarMtimeMs = null;
    }
    const processByPid = processes ? new Map(processes.map((proc) => [proc.pid, proc])) : null;
    if (existsSync(agySockDir)) {
      let sockNames: string[] = [];
      try {
        sockNames = readdirSync(agySockDir);
      } catch {
        sockNames = [];
      }
      for (const name of sockNames) {
        const match = /^(\d+)\.sock$/.exec(name);
        if (!match) continue;
        const sockPid = Number.parseInt(match[1]!, 10);
        const sockPath = join(agySockDir, name);
        const pidAlive = isPidAlive(sockPid);
        const sockState = pidAlive ? await probeUnixSocket(sockPath) : "dead";
        if (!pidAlive || sockState === "dead") {
          const reasonLabel = pidAlive ? "orphaned (socket dead / PID reused)" : "dead";
          if (dryRun) {
            items.push({
              category: "socket",
              target: sockPath,
              action: "prune-dead-socket",
              status: "planned",
              pid: sockPid,
              detail: `Would prune ${reasonLabel} Antigravity sidecar socket ${sockPath}.`,
            });
          } else {
            try {
              unlinkSync(sockPath);
              items.push({
                category: "socket",
                target: sockPath,
                action: "prune-dead-socket",
                status: "applied",
                pid: sockPid,
                detail: `Pruned ${reasonLabel} Antigravity sidecar socket ${sockPath}.`,
              });
            } catch (error) {
              items.push({
                category: "socket",
                target: sockPath,
                action: "prune-dead-socket",
                status: "failed",
                pid: sockPid,
                detail: `Failed pruning ${sockPath}: ${error instanceof Error ? error.message : String(error)}`,
              });
            }
          }
          continue;
        }
        // Socket is actively open (or unknown while PID is alive): never unlink it!
        let sockMtimeMs: number | null = null;
        try {
          sockMtimeMs = statSync(sockPath).mtimeMs;
        } catch {
          sockMtimeMs = null;
        }
        const sidecarStale = antigravityUpdated
          || Boolean(sidecarMtimeMs !== null && sockMtimeMs !== null && sidecarMtimeMs > sockMtimeMs + 1_000);
        if (sidecarStale && sockState === "open") {
          const verifiedSidecarOwner =
            processByPid !== null && isAntigravitySidecarProcess(processByPid.get(sockPid));
          if (!verifiedSidecarOwner) {
            items.push({
              category: "process",
              target: `sidecar:scout-events:${sockPid}`,
              action: "recycle-sidecar",
              status: "skipped",
              pid: sockPid,
              detail: `Skipped signaling pid ${sockPid} for live socket ${sockPath}: could not verify Antigravity sidecar ownership.`,
            });
            continue;
          }
          terminatePid(
            sockPid,
            `sidecar:scout-events:${sockPid}`,
            "recycle-sidecar",
            "stale Antigravity scout-events sidecar",
          );
        }
      }
    }
  }

  // 4. Reap idle Scout cardless `tmux` sessions (`session-<ts>-<rand>`)
  if (!options.skipTmux) {
    const tmuxSessions = await (options.listTmuxSessions ?? defaultListTmuxSessions)();
    const cardlessTmux = (tmuxSessions ?? []).filter((name) => CARDLESS_TMUX_SESSION_RE.test(name));
    if (cardlessTmux.length > 0) {
      const activeIds = options.brokerStopped
        ? (options.listActiveFlightIdentifiers ? await options.listActiveFlightIdentifiers() : null)
        : await (options.listActiveFlightIdentifiers ?? (() => defaultListActiveFlightIdentifiers(env)))();
      if (activeIds === null) {
        items.push({
          category: "tmux",
          target: "tmux:cardless",
          action: "reap-idle-tmux",
          status: "skipped",
          detail: options.brokerStopped
            ? `Skipped reaping ${cardlessTmux.length} cardless tmux session(s): runtime is stopped so active flight state is unavailable.`
            : `Skipped reaping ${cardlessTmux.length} cardless tmux session(s): active flight state unavailable.`,
        });
      } else {
        const killTmux = options.killTmuxSession ?? defaultKillTmuxSession;
        for (const sessionName of cardlessTmux) {
          if (activeIds.has(sessionName)) {
            items.push({
              category: "tmux",
              target: sessionName,
              action: "reap-idle-tmux",
              status: "protected",
              detail: `Kept active cardless tmux session ${sessionName} (flight in progress).`,
            });
            continue;
          }
          if (dryRun) {
            items.push({
              category: "tmux",
              target: sessionName,
              action: "reap-idle-tmux",
              status: "planned",
              detail: `Would reap idle cardless tmux session ${sessionName}.`,
            });
          } else {
            const killed = await killTmux(sessionName);
            items.push({
              category: "tmux",
              target: sessionName,
              action: "reap-idle-tmux",
              status: killed ? "applied" : "failed",
              detail: killed
                ? `Reaped idle cardless tmux session ${sessionName}.`
                : `Failed reaping cardless tmux session ${sessionName}.`,
            });
          }
        }
      }
    }
  }

  const countWhere = (category: HostSweepCategory) =>
    items.filter((item) => item.category === category && (item.status === "applied" || (dryRun && item.status === "planned"))).length;
  const failed = items.filter((item) => item.status === "failed").length;

  return {
    ok: failed === 0,
    schema: SCOUT_HOST_SWEEP_SCHEMA,
    dryRun,
    observedAt: new Date(nowMs).toISOString(),
    cliVersion,
    cliSource,
    pluginsRoot,
    items,
    counts: {
      pluginsSynced: countWhere("plugin"),
      binariesCleaned: countWhere("binary"),
      processesRecycled: countWhere("process"),
      socketsPruned: countWhere("socket"),
      tmuxReaped: countWhere("tmux"),
      failed,
    },
  };
}

export function renderHostSweepSummary(result: HostSweepResult): string {
  const mode = result.dryRun ? "dry-run" : "applied";
  const actionable = result.items.filter((item) => item.status !== "current");
  if (actionable.length === 0) {
    return `Host sweep (${mode}): clean — zero lingering processes, shadow binaries, or stale plugins.`;
  }
  const lines = [
    `Host sweep (${mode}) — plugins:${result.counts.pluginsSynced} binaries:${result.counts.binariesCleaned} processes:${result.counts.processesRecycled} sockets:${result.counts.socketsPruned} tmux:${result.counts.tmuxReaped}`,
  ];
  for (const item of actionable) {
    lines.push(`  [${item.status.padEnd(9, " ")}] ${item.category.padEnd(7, " ")} ${item.detail}`);
  }
  return lines.join("\n");
}
