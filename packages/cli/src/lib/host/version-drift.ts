/**
 * Unified local version drift collector (`scout.version-drift/v1`).
 *
 * Composes `loadHostInventory()` with live probes of the shared MCP daemon
 * (`/health` and `/stats`), running stdio `scout mcp` child processes, local
 * Scout web, and installed harness plugins so both people and agents get one
 * complete, read-only picture of what is on disk vs what is currently running.
 *
 * Strictly read-only: never starts, stops, installs, or restarts anything.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

import {
  probeSharedMcpHealth,
  probeSharedMcpServer,
  resolveSharedMcpSupportDirectories,
  type SharedMcpHealthProbe,
  type SharedMcpListenerProbe,
} from "@openscout/runtime/extensions";

import { readProcessTable, type ProcessRecord } from "./app-lifecycle.ts";
import { loadHostInventory, type HostInventory } from "./inventory.ts";
import { resolveCliPackageRoot, resolveCliVersionInfo, type ScoutVersionInfo } from "../shared/version.ts";

export const SCOUT_VERSION_DRIFT_SCHEMA = "scout.version-drift/v1" as const;

export type DriftSurfaceId =
  | "cli"
  | "runtime"
  | "mcp-daemon"
  | "mcp-stdio"
  | "web"
  | "desktop"
  | "plugins";

export type DriftSurfaceStatus =
  | "up-to-date"
  | "stale"
  | "stopped"
  | "not-installed"
  | "not-applicable"
  | "unknown";

export type DriftSurfaceEntry = {
  id: DriftSurfaceId;
  label: string;
  status: DriftSurfaceStatus;
  targetVersion: string | null;
  runningVersion: string | null;
  source: string | null;
  path: string | null;
  detail: string;
  pid?: number | null;
  profile?: string | null;
  connections?: number | null;
};

export type McpStdioClientProcess = {
  pid: number;
  ppid: number;
  parentHarness: string;
  parentCommand: string | null;
  elapsedSeconds: number | null;
  startedAt: string | null;
  bridged: boolean;
  superseded: boolean;
  args: string;
};

export type InstalledPluginDrift = {
  id: string;
  harness: string;
  version: string | null;
  path: string;
  stale: boolean;
};

export type DriftRecommendation = {
  code: string;
  surface: DriftSurfaceId;
  summary: string;
  command: string | null;
  requiresOperator: boolean;
};

export type ScoutVersionDriftReport = {
  ok: true;
  schema: typeof SCOUT_VERSION_DRIFT_SCHEMA;
  observedAt: string;
  status: "up-to-date" | "drift" | "stale-processes" | "attention";
  targetVersion: string;
  cliSource: string | null;
  cliCommit: string | null;
  buildStale: boolean;
  staleCount: number;
  surfaces: DriftSurfaceEntry[];
  mcpStdioClients: McpStdioClientProcess[];
  plugins: InstalledPluginDrift[];
  recommendations: DriftRecommendation[];
};

export type VersionDriftDeps = {
  env?: NodeJS.ProcessEnv;
  home?: string;
  now?: () => number;
  inventory?: () => Promise<HostInventory>;
  cliVersionInfo?: () => ScoutVersionInfo;
  processes?: () => ProcessRecord[] | null;
  cliDistMtimeMs?: () => number | null;
  probeMcpHealth?: (port: number, timeoutMs?: number) => Promise<SharedMcpHealthProbe>;
  probeMcpStats?: (port: number, timeoutMs?: number, supportDirectory?: string) => Promise<SharedMcpListenerProbe>;
  probeWebVersion?: (webUrl: string) => Promise<string | null>;
  readInstalledPlugins?: (home: string) => InstalledPluginDrift[];
};

function normalizeVersion(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/^v(?=\d)/i, "");
  return trimmed || null;
}

function versionsMatch(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = normalizeVersion(a);
  const right = normalizeVersion(b);
  return Boolean(left && right && left === right);
}

/** Identify the host harness from a parent command line. */
export function classifyParentHarness(commandLine: string | null | undefined): string {
  const lower = (commandLine ?? "").toLowerCase();
  if (!lower) return "unknown";
  if (lower.includes("antigravity") || /\bagy\b/.test(lower)) return "antigravity";
  if (lower.includes("claude")) return lower.includes("claude.app") ? "claude-desktop" : "claude";
  if (lower.includes("codex")) return "codex";
  if (lower.includes("cursor")) return "cursor";
  if (lower.includes("zed")) return "zed";
  if (lower.includes("herdr")) return "herdr";
  if (lower.includes("opencode")) return "opencode";
  if (lower.includes("hermes")) return "hermes";
  if (/\bpi\b/.test(lower)) return "pi";
  return basename(lower.split(/\s+/)[0] || "unknown") || "unknown";
}

function hasPositiveScoutCliPackageOwnership(entryToken: string): boolean {
  if (entryToken.startsWith("/")) {
    let cursor = dirname(entryToken);
    for (let depth = 0; depth < 4; depth += 1) {
      const pkgPath = join(cursor, "package.json");
      if (existsSync(pkgPath)) {
        try {
          const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { name?: unknown };
          return pkg.name === "@openscout/scout" || pkg.name === "@openscout/cli";
        } catch {
          return false;
        }
      }
      const parent = dirname(cursor);
      if (parent === cursor) break;
      cursor = parent;
    }
  }
  return /(?:^|\/)node_modules\/@openscout\/(?:scout|cli)\/(?:dist\/(?:node\/)?main\.mjs|src\/main\.ts)$/.test(entryToken)
    || /(?:^|\/)(?:openscout|scout)\/packages\/cli\/(?:dist\/(?:node\/)?main\.mjs|src\/main\.ts)$/.test(entryToken);
}

/** True when a process command line represents a stdio `scout mcp` child (not a shell wrapper or `serve`/`install`/`describe`). */
export function isStdioMcpProcessArgs(args: string): boolean {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  if (tokens.length < 2) return false;
  const isScoutEntry = (token: string | undefined): boolean => {
    if (!token) return false;
    const normalized = token.replace(/^['"]+|['"]+$/g, "").replace(/\\/g, "/");
    const base = basename(normalized);
    if (base === "scout" || base === "scout.mjs") return true;
    if (base === "main.mjs" || base === "main.ts") {
      return hasPositiveScoutCliPackageOwnership(normalized);
    }
    return false;
  };
  const isRuntimeWrapper = (token: string | undefined): boolean => {
    if (!token) return false;
    const base = basename(token.replace(/^['"]+|['"]+$/g, "").replace(/\\/g, "/"));
    return base === "bun" || base === "node" || base === "env" || /^node(?:\d+(?:\.\d+)*)?$/.test(base);
  };
  let mcpIdx = -1;
  if (isScoutEntry(tokens[0]) && tokens[1] === "mcp") {
    mcpIdx = 1;
  } else if (isRuntimeWrapper(tokens[0]) && isScoutEntry(tokens[1]) && tokens[2] === "mcp") {
    mcpIdx = 2;
  }
  if (mcpIdx < 0) return false;
  const next = tokens[mcpIdx + 1];
  if (next && ["serve", "install", "describe", "help", "--help", "-h"].includes(next)) {
    return false;
  }
  return true;
}

/** Resolve the dist bundle mtime corresponding to a launched `scout` binary/script path. */
function resolveDistMtimeForLaunchArgs(args: string): number | null {
  const tokens = args.trim().split(/\s+/).filter(Boolean);
  const scoutToken = tokens.find((token) => {
    const base = basename(token);
    return base === "scout" || base === "scout.mjs" || base === "main.mjs";
  });
  if (!scoutToken || !scoutToken.startsWith("/")) return null;
  const base = basename(scoutToken);
  const candidates = base === "main.mjs"
    ? [scoutToken]
    : [
        resolve(dirname(scoutToken), "..", "dist", "main.mjs"),
        resolve(dirname(scoutToken), "..", "dist", "build-manifest.json"),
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

/** Walk up to 3 ancestors to identify the harness that spawned a stdio `scout mcp` child. */
export function findMcpStdioClients(
  processes: readonly ProcessRecord[],
  nowMs: number,
  cliDistMtimeMs: number | null,
): McpStdioClientProcess[] {
  const byPid = new Map<number, ProcessRecord>();
  for (const record of processes) byPid.set(record.pid, record);

  const clients: McpStdioClientProcess[] = [];
  for (const record of processes) {
    if (!isStdioMcpProcessArgs(record.args)) continue;
    let parent = byPid.get(record.ppid) ?? null;
    let parentHarness = "unknown";
    let parentCommand: string | null = parent?.args ?? null;
    for (let depth = 0; parent && depth < 4; depth += 1) {
      const candidate = classifyParentHarness(parent.args);
      if (candidate !== "unknown" && !["sh", "zsh", "bash", "node", "bun", "env"].includes(candidate)) {
        parentHarness = candidate;
        parentCommand = parent.args;
        break;
      }
      parent = byPid.get(parent.ppid) ?? null;
    }
    if (parentHarness === "unknown" && parentCommand) {
      parentHarness = classifyParentHarness(parentCommand);
    }
    const elapsedSeconds = Number.isFinite(record.elapsedSeconds) ? record.elapsedSeconds : null;
    const startedMs = elapsedSeconds !== null ? nowMs - elapsedSeconds * 1_000 : null;
    const effectiveDistMtimeMs = resolveDistMtimeForLaunchArgs(record.args) ?? cliDistMtimeMs;
    const superseded = Boolean(
      effectiveDistMtimeMs !== null
      && startedMs !== null
      && effectiveDistMtimeMs > startedMs + 1_000,
    );
    const bridged = /\s--bridge(?:\s|$)/.test(record.args);
    clients.push({
      pid: record.pid,
      ppid: record.ppid,
      parentHarness,
      parentCommand,
      elapsedSeconds,
      startedAt: startedMs !== null ? new Date(startedMs).toISOString() : null,
      bridged,
      superseded,
      args: record.args,
    });
  }
  return clients.sort((a, b) => a.pid - b.pid);
}

function readJsonObject(filePath: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function readPluginManifestVersion(pluginDir: string): { name: string | null; version: string | null } {
  const candidates = [
    join(pluginDir, ".claude-plugin", "plugin.json"),
    join(pluginDir, "plugin.json"),
    join(pluginDir, "package.json"),
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const parsed = readJsonObject(candidate);
    if (!parsed) continue;
    const version = typeof parsed.version === "string" && parsed.version.trim() ? parsed.version.trim() : null;
    const name = typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : null;
    if (version || name) return { name, version };
  }
  return { name: null, version: null };
}

/** Discover installed Scout harness plugins under standard local plugin roots. */
export function discoverInstalledScoutPlugins(home: string): InstalledPluginDrift[] {
  const roots: Array<{ harness: string; dir: string }> = [
    { harness: "antigravity", dir: join(home, ".gemini", "config", "plugins") },
    { harness: "claude", dir: join(home, ".claude", "plugins") },
    { harness: "codex", dir: join(home, ".codex", "plugins") },
    { harness: "cursor", dir: join(home, ".cursor", "plugins") },
  ];
  const found: InstalledPluginDrift[] = [];
  for (const root of roots) {
    if (!existsSync(root.dir)) continue;
    let entries: string[];
    try {
      entries = readdirSync(root.dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.toLowerCase().includes("scout")) continue;
      const fullPath = join(root.dir, entry);
      try {
        if (!statSync(fullPath).isDirectory()) continue;
      } catch {
        continue;
      }
      const manifest = readPluginManifestVersion(fullPath);
      if (!manifest.name && !manifest.version) continue;
      found.push({
        id: manifest.name ?? entry,
        harness: root.harness,
        version: manifest.version,
        path: fullPath,
        stale: false,
      });
    }
  }
  return found.sort((a, b) => `${a.harness}:${a.id}`.localeCompare(`${b.harness}:${b.id}`));
}

async function defaultProbeWebVersion(webUrl: string): Promise<string | null> {
  const base = webUrl.replace(/\/+$/, "");
  for (const path of ["/api/host/parts", "/api/updates"]) {
    try {
      const response = await fetch(`${base}${path}`, {
        redirect: "error",
        signal: AbortSignal.timeout(1_200),
      });
      if (!response.ok) continue;
      const body = await response.json().catch(() => null) as Record<string, unknown> | null;
      if (!body) continue;
      if (path === "/api/host/parts" && Array.isArray(body.parts)) {
        const webPart = (body.parts as Array<{ id?: unknown; version?: unknown }>).find((p) => p?.id === "web");
        if (typeof webPart?.version === "string" && webPart.version.trim()) return webPart.version.trim();
      }
      if (path === "/api/updates" && typeof body.current === "string" && body.current.trim()) {
        return body.current.trim();
      }
    } catch {
      // Try next endpoint or degrade gracefully.
    }
  }
  return null;
}

function defaultCliDistMtimeMs(cliPath: string | null): number | null {
  const candidates: string[] = [];
  const root = resolveCliPackageRoot();
  if (root) {
    candidates.push(join(root, "dist", "main.mjs"), join(root, "dist", "build-manifest.json"));
  }
  if (cliPath) {
    const dir = dirname(cliPath);
    candidates.push(resolve(dir, "..", "dist", "main.mjs"), resolve(dir, "..", "dist", "build-manifest.json"));
  }
  for (const candidate of candidates) {
    try {
      return statSync(candidate).mtimeMs;
    } catch {
      // Continue.
    }
  }
  return null;
}

/**
 * Collect one unified, read-only version drift report across all Scout surfaces
 * on this host.
 */
export async function collectVersionDrift(deps: VersionDriftDeps = {}): Promise<ScoutVersionDriftReport> {
  const env = deps.env ?? process.env;
  const home = deps.home ?? homedir();
  const nowMs = (deps.now ?? Date.now)();
  const cliInfo = (deps.cliVersionInfo ?? resolveCliVersionInfo)();
  const inventory = await (deps.inventory ?? (() => loadHostInventory({ env, home })))();
  const processes = deps.processes ? deps.processes() : (() => {
    try { return readProcessTable(); } catch { return null; }
  })();

  const targetVersion = normalizeVersion(cliInfo.version) ?? normalizeVersion(inventory.facets.cli.version) ?? "0.0.0";
  const cliDistMtimeMs = deps.cliDistMtimeMs
    ? deps.cliDistMtimeMs()
    : defaultCliDistMtimeMs(inventory.facets.cli.path);
  const buildStale = Boolean(cliInfo.build?.stale);

  // 1. CLI
  const cliSurface: DriftSurfaceEntry = {
    id: "cli",
    label: "CLI",
    status: buildStale ? "stale" : "up-to-date",
    targetVersion,
    runningVersion: normalizeVersion(cliInfo.build?.version) ?? targetVersion,
    source: inventory.facets.cli.source ?? cliInfo.source,
    path: inventory.facets.cli.path ?? cliInfo.executable,
    detail: buildStale
      ? `dist bundle (${cliInfo.build?.version ?? "unknown"}) lags checkout (${targetVersion})`
      : `${inventory.facets.cli.source ?? cliInfo.source} · ${targetVersion}`,
  };

  // 2. Runtime (scoutd / broker)
  const runtimeFacet = inventory.facets.runtime;
  const runtimeRunningVersion = normalizeVersion(runtimeFacet.version);
  const runtimeStale = runtimeFacet.run === "running" && Boolean(
    (runtimeRunningVersion && !versionsMatch(runtimeRunningVersion, targetVersion))
    || runtimeFacet.processes.some((p) => p.superseded),
  );
  const runtimeSurface: DriftSurfaceEntry = {
    id: "runtime",
    label: "Runtime",
    status: runtimeFacet.run === "stopped"
      ? "stopped"
      : runtimeFacet.run === "unknown"
        ? "unknown"
        : runtimeStale
          ? "stale"
          : runtimeRunningVersion
            ? "up-to-date"
            : "unknown",
    targetVersion,
    runningVersion: runtimeRunningVersion,
    source: runtimeFacet.source,
    path: runtimeFacet.path,
    detail: runtimeFacet.run !== "running"
      ? runtimeFacet.summary
      : runtimeStale
        ? `running ${runtimeRunningVersion ?? "older build"}, target is ${targetVersion}`
        : `running ${runtimeRunningVersion ?? targetVersion}`,
  };

  // 3. Shared MCP daemon
  const sharedMcpFacet = inventory.facets["shared-mcp"];
  const sharedPort = typeof sharedMcpFacet.details.port === "number" ? sharedMcpFacet.details.port : null;
  let mcpDaemonSurface: DriftSurfaceEntry;
  if (sharedPort !== null) {
    const supportDir = resolveSharedMcpSupportDirectories({ env, home }).effectiveSupportDirectory;
    const probeHealth = deps.probeMcpHealth ?? probeSharedMcpHealth;
    const probeStats = deps.probeMcpStats ?? probeSharedMcpServer;
    const [health, stats] = await Promise.all([
      probeHealth(sharedPort, 800),
      probeStats(sharedPort, 800, supportDir),
    ]);
    const reachable = health.reachable || stats.reachable;
    const runningVersion = normalizeVersion(health.version ?? stats.version);
    const profile = health.profile ?? stats.profile ?? (typeof sharedMcpFacet.details.profile === "string" ? sharedMcpFacet.details.profile : null);
    const pid = health.pid ?? stats.pid ?? null;
    const connections = health.connections ?? stats.connections ?? null;
    const stale = reachable && runningVersion !== null && !versionsMatch(runningVersion, targetVersion);
    mcpDaemonSurface = {
      id: "mcp-daemon",
      label: "Shared MCP",
      status: !reachable
        ? "stopped"
        : stale
          ? "stale"
          : runningVersion
            ? "up-to-date"
            : "unknown",
      targetVersion,
      runningVersion,
      source: runtimeFacet.source,
      path: sharedMcpFacet.path,
      pid,
      profile,
      connections,
      detail: !reachable
        ? `configured on :${sharedPort}, not answering`
        : stale
          ? `:${sharedPort} (${profile ?? "default"}) running ${runningVersion}, target is ${targetVersion}`
          : runningVersion
            ? `:${sharedPort} (${profile ?? "default"}), ${connections ?? 0} session(s)`
            : `:${sharedPort} (${profile ?? "default"}), version not reported (older listener)`,
    };
  } else {
    mcpDaemonSurface = {
      id: "mcp-daemon",
      label: "Shared MCP",
      status: "not-installed",
      targetVersion,
      runningVersion: null,
      source: null,
      path: sharedMcpFacet.path,
      detail: "off (per-session stdio MCP)",
    };
  }

  // 4. Stdio MCP clients
  const mcpStdioClients = processes ? findMcpStdioClients(processes, nowMs, cliDistMtimeMs) : [];
  const staleStdioClients = mcpStdioClients.filter((client) => client.superseded && !client.bridged);
  const mcpStdioSurface: DriftSurfaceEntry = {
    id: "mcp-stdio",
    label: "MCP stdio clients",
    status: processes === null
      ? "unknown"
      : staleStdioClients.length > 0
        ? "stale"
        : mcpStdioClients.length > 0
          ? "up-to-date"
          : "stopped",
    targetVersion,
    runningVersion: staleStdioClients.length > 0 ? "superseded" : mcpStdioClients.length > 0 ? targetVersion : null,
    source: null,
    path: null,
    connections: mcpStdioClients.length,
    detail: processes === null
      ? "process table unavailable"
      : staleStdioClients.length > 0
        ? `${staleStdioClients.length} of ${mcpStdioClients.length} client(s) started before latest build (${staleStdioClients.map((c) => `${c.parentHarness}#${c.pid}`).join(", ")})`
        : mcpStdioClients.length > 0
          ? `${mcpStdioClients.length} client(s) current`
          : "none running",
  };

  // 5. Web
  const webFacet = inventory.facets.web;
  const webUrl = typeof webFacet.details.url === "string" ? webFacet.details.url : null;
  let webVersion: string | null = normalizeVersion(webFacet.version);
  if (webFacet.run === "running" && webUrl && !webVersion) {
    webVersion = normalizeVersion(await (deps.probeWebVersion ?? defaultProbeWebVersion)(webUrl));
  }
  const webStale = webFacet.run === "running" && webVersion !== null && !versionsMatch(webVersion, targetVersion);
  const webSurface: DriftSurfaceEntry = {
    id: "web",
    label: "Web",
    status: webFacet.install === "not-applicable"
      ? "not-applicable"
      : webFacet.run === "stopped"
        ? "stopped"
        : webFacet.run === "unknown"
          ? "unknown"
          : webStale
            ? "stale"
            : webVersion
              ? "up-to-date"
              : "unknown",
    targetVersion,
    runningVersion: webVersion,
    source: webFacet.source ?? runtimeFacet.source,
    path: webUrl ?? webFacet.path,
    detail: webFacet.run !== "running"
      ? webFacet.summary
      : webStale
        ? `${webUrl ?? "running"} on ${webVersion}, target is ${targetVersion}`
        : webVersion
          ? `${webUrl ?? "running"} on ${webVersion}`
          : `${webUrl ?? "running"} (version unknown)`,
  };

  // 6. Desktop app
  const desktopFacet = inventory.facets.desktop;
  const desktopVersion = normalizeVersion(desktopFacet.version);
  const desktopSuperseded = desktopFacet.processes.some((p) => p.superseded);
  const desktopDrift = desktopFacet.install === "installed"
    && Boolean((desktopVersion && !versionsMatch(desktopVersion, targetVersion)) || desktopSuperseded);
  const desktopSurface: DriftSurfaceEntry = {
    id: "desktop",
    label: "App",
    status: desktopFacet.install === "not-applicable"
      ? "not-applicable"
      : desktopFacet.install === "missing"
        ? "not-installed"
        : desktopFacet.install === "unknown"
          ? "unknown"
          : desktopDrift
            ? "stale"
            : "up-to-date",
    targetVersion,
    runningVersion: desktopVersion,
    source: desktopFacet.source,
    path: desktopFacet.path,
    detail: desktopFacet.install !== "installed"
      ? desktopFacet.summary
      : desktopSuperseded
        ? `running copy started before ${desktopFacet.path ?? "Scout.app"} was updated`
        : desktopDrift
          ? `installed ${desktopVersion ?? "unknown"}, target is ${targetVersion}`
          : `${desktopVersion ?? "installed"}, ${desktopFacet.run}`,
  };

  // 7. Harness plugins
  const rawPlugins = (deps.readInstalledPlugins ?? discoverInstalledScoutPlugins)(home);
  const plugins: InstalledPluginDrift[] = rawPlugins.map((plugin) => ({
    ...plugin,
    // Plugins maintain their own semver or track core version; flag only when explicitly behind major/minor or mismatched on core-versioned plugins.
    stale: Boolean(plugin.version && plugin.stale),
  }));
  const stalePlugins = plugins.filter((plugin) => plugin.stale);
  const pluginsSurface: DriftSurfaceEntry = {
    id: "plugins",
    label: "Plugins",
    status: plugins.length === 0
      ? "not-installed"
      : stalePlugins.length > 0
        ? "stale"
        : "up-to-date",
    targetVersion: null,
    runningVersion: plugins.length > 0 ? `${plugins.length} installed` : null,
    source: null,
    path: null,
    detail: plugins.length === 0
      ? "no local Scout harness plugins found"
      : plugins.map((p) => `${p.harness}:${p.id}${p.version ? `@${p.version}` : ""}`).join(", "),
  };

  const surfaces: DriftSurfaceEntry[] = [
    cliSurface,
    runtimeSurface,
    mcpDaemonSurface,
    mcpStdioSurface,
    webSurface,
    desktopSurface,
    pluginsSurface,
  ];

  const recommendations: DriftRecommendation[] = [];
  if (buildStale) {
    recommendations.push({
      code: "cli.build-stale",
      surface: "cli",
      summary: `Rebuild the Scout CLI checkout so dist/ matches ${targetVersion}.`,
      command: "scout deliver --check",
      requiresOperator: false,
    });
  }
  if (runtimeSurface.status === "stale") {
    recommendations.push({
      code: "runtime.version-drift",
      surface: "runtime",
      summary: `Restart the runtime so it upgrades from ${runtimeRunningVersion ?? "older build"} to ${targetVersion}.`,
      command: "scout deliver --apply",
      requiresOperator: false,
    });
  }
  if (mcpDaemonSurface.status === "stale") {
    recommendations.push({
      code: "mcp-daemon.version-drift",
      surface: "mcp-daemon",
      summary: `Restart the shared MCP server so connected sessions move from ${mcpDaemonSurface.runningVersion ?? "older build"} to ${targetVersion}.`,
      command: "scout deliver --apply",
      requiresOperator: false,
    });
  } else if (mcpDaemonSurface.status === "not-installed" && staleStdioClients.length > 0) {
    recommendations.push({
      code: "mcp.enable-shared-bridge",
      surface: "mcp-daemon",
      summary: "Enable the shared MCP server so stdio IDE sessions reconnect automatically across upgrades.",
      command: "scout mcp install --shared",
      requiresOperator: true,
    });
  }
  for (const client of staleStdioClients) {
    recommendations.push({
      code: "mcp-stdio.superseded",
      surface: "mcp-stdio",
      summary: `Reload the Scout MCP server in ${client.parentHarness} (pid ${client.pid} started before the latest CLI build).`,
      command: null,
      requiresOperator: true,
    });
  }
  if (desktopSurface.status === "stale") {
    recommendations.push({
      code: desktopSuperseded ? "desktop.superseded" : "desktop.version-drift",
      surface: "desktop",
      summary: desktopSuperseded
        ? "Relaunch the Scout app so it runs the updated bundle on disk."
        : `Update the Scout app from ${desktopVersion ?? "unknown"} to ${targetVersion}.`,
      command: desktopSuperseded ? "scout desktop restart" : "scout desktop update",
      requiresOperator: true,
    });
  }
  if (webSurface.status === "stale") {
    recommendations.push({
      code: "web.version-drift",
      surface: "web",
      summary: `Refresh Scout web from ${webVersion ?? "older build"} to ${targetVersion}.`,
      command: cliSurface.source === "checkout" ? "scout deliver --check" : "scout web install",
      requiresOperator: true,
    });
  }

  const staleSurfaces = surfaces.filter((s) => s.status === "stale");
  const hasStaleProcesses = staleStdioClients.length > 0 || desktopSuperseded || runtimeFacet.processes.some((p) => p.superseded);
  const status: ScoutVersionDriftReport["status"] =
    runtimeFacet.verdict === "attention"
      ? "attention"
      : hasStaleProcesses
        ? "stale-processes"
        : staleSurfaces.length > 0
          ? "drift"
          : "up-to-date";

  return {
    ok: true,
    schema: SCOUT_VERSION_DRIFT_SCHEMA,
    observedAt: new Date(nowMs).toISOString(),
    status,
    targetVersion,
    cliSource: cliSurface.source,
    cliCommit: cliInfo.commit,
    buildStale,
    staleCount: staleSurfaces.length,
    surfaces,
    mcpStdioClients,
    plugins,
    recommendations,
  };
}

export function renderVersionDriftReport(report: ScoutVersionDriftReport): string {
  const lines: string[] = [
    `Scout version drift — target ${report.targetVersion} (${report.status})`,
    "",
  ];
  for (const surface of report.surfaces) {
    const badge = surface.status === "up-to-date"
      ? "[ok]"
      : surface.status === "stale"
        ? "[stale]"
        : `[${surface.status}]`;
    const versionPart = surface.runningVersion ? surface.runningVersion : "";
    lines.push(`  ${badge.padEnd(16, " ")} ${surface.label.padEnd(18, " ")} ${versionPart.padEnd(14, " ")} ${surface.detail}`);
  }
  if (report.mcpStdioClients.length > 0) {
    lines.push("");
    lines.push("Running MCP stdio clients:");
    for (const client of report.mcpStdioClients) {
      const state = client.bridged ? "bridged" : client.superseded ? "stale" : "current";
      lines.push(`  pid ${String(client.pid).padEnd(7, " ")} ${client.parentHarness.padEnd(14, " ")} [${state}]${client.startedAt ? ` started ${client.startedAt}` : ""}`);
    }
  }
  if (report.recommendations.length > 0) {
    lines.push("");
    lines.push("Next steps:");
    for (const rec of report.recommendations) {
      lines.push(`  - ${rec.summary}${rec.command ? ` (${rec.command})` : ""}`);
    }
  }
  return lines.join("\n");
}
