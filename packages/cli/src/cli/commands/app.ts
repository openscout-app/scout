import {
  parseAppCommand as parseLifecycleAppCommand,
  renderAppCommandHelp,
  type ScoutAppCommand as ScoutAppGrammarCommand,
  type ScoutAppLifecycleCommand,
} from "../../../bin/lifecycle-preflight.mjs";
export { renderAppCommandHelp };
type ScoutAppCommand = ScoutAppLifecycleCommand;
function parseAppGrammar(args: string[]): ScoutAppGrammarCommand {
  try { return parseLifecycleAppCommand(args); } catch (error) { throw new ScoutCliError((error as Error).message); }
}
export function parseAppCommand(args: string[]): ScoutAppLifecycleCommand {
  const command = parseAppGrammar(args);
  if ("args" in command) {
    throw new ScoutCliError(`scout desktop ${command.action} is not a lifecycle action`);
  }
  return command;
}
import { spawnSync } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync, readdirSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";

import {
  type AppBundlePaths,
  type LifecycleLayerName,
  type LifecycleTree,
  type StopScope,
  bootoutLaunchdJob,
  classifyProcesses,
  describeStopStep,
  detachedExpectedProcesses,
  isRunning,
  LAUNCH_SERVICES_LAYERS,
  layerProcesses,
  ownedSweepSurvivorPids,
  planStop,
  readBundleIdentifier,
  readProcessTable,
  REPORTED_LAYERS,
  resolveAppBundlePaths,
  resolveLaunchdLabel,
  startLaunchdJob,
  REQUIRED_SUPERVISED_LAYERS,
  SUPERVISED_LAYERS,
  terminateProcesses,
  verifyTree,
} from "../app-lifecycle.ts";
import {
  describeActiveFlight,
  formatDuration,
  readActiveFlights,
  resolveControlPlaneDbPath,
  waitForIdleFleet,
} from "../app-drain.ts";
import type { ScoutCommandContext } from "../context.ts";
import { defaultScoutContextDirectory } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { SCOUT_APP_VERSION } from "../../lib/shared/product.ts";
import {
  classifyScoutBundleId,
  RETIRED_SCOUT_SWIFT_APP_BUNDLE_ID,
  RETIRED_SCOUT_SWIFT_APP_NAME,
  SCOUT_DESKTOP_APP_NAMES,
  SCOUT_DESKTOP_BUNDLE_ID,
} from "../../lib/host/app-identity.ts";
import {
  runAppInstallCommand,
  runAppUpdateCommand,
  renderInstallCommandHelp,
  type ScoutInstallDependencies,
} from "./install.ts";

export type ScoutAppAction = "open" | "status" | "stop" | "start" | "restart";

const HELP_FLAGS = new Set(["help", "--help", "-h"]);
/**
 * Bundle names an installed Scout app may have. Scout Desktop
 * (`app.openscout.desktop`) is Scout.app, or Scout Desktop.app from before its
 * rename; the retired Swift app (`app.openscout.scout`) was Scout.app, or
 * OpenScout.app through 0.2.105. The name finds a candidate; the bundle id
 * decides what it is.
 */
const INSTALLED_APP_BUNDLE_NAMES: readonly string[] = [...SCOUT_DESKTOP_APP_NAMES, RETIRED_SCOUT_SWIFT_APP_NAME];
const READY_TIMEOUT_MS = 30_000;
// `scoutd start` historically waited this long for broker health before the
// lifecycle command performed its final app/tree check. Opening Scout earlier
// must not shorten that complete supervised-tree reporting window.
const SUPERVISED_READY_TIMEOUT_MS = 120_000;
// scoutd gives its child tree 18 seconds to drain. Let that ownership contract
// run before directly signalling only the still-owned pre-bootout survivors.
const SUPERVISED_DRAIN_TIMEOUT_MS = 20_000;
const POLL_MS = 250;

type LayerReport = {
  layer: LifecycleLayerName;
  pids: number[];
};

type ScoutAppResult = {
  action: ScoutAppAction;
  bundlePath: string;
  menuBundlePath: string;
  running: boolean;
  layers: LayerReport[];
  foreign: Array<{ layer: LifecycleLayerName; pid: number; executable: string }>;
  /** Retired Scout helpers (ScoutMenu) running beside Scout Desktop. */
  retired: Array<{ layer: LifecycleLayerName; pid: number; executable: string }>;
  problems: string[];
  steps: string[];
  message: string;
};

function immediateChildDirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && !entry.name.startsWith("."))
      .map((entry) => join(dir, entry.name));
  } catch {
    return [];
  }
}

function safeRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

function isDisallowedRepoCandidate(
  candidate: string,
  realPathOf: (path: string) => string,
): boolean {
  const canonical = realPathOf(resolve(candidate));
  return canonical.includes(".openscout-previous")
    || isElectronRollbackBackup(canonical)
    || canonical.startsWith("/Volumes/")
    || canonical.startsWith("/tmp/")
    || canonical.startsWith("/private/tmp/")
    || canonical.includes("/AppTranslocation/")
    || canonical.includes("/.Trash/");
}

export function findRepoDistDirectory(
  startDirectory: string,
  pathExists: (path: string) => boolean = existsSync,
  listChildDirs: (dir: string) => string[] = pathExists === existsSync ? immediateChildDirs : () => [],
  realPathOf: (path: string) => string = pathExists === existsSync ? safeRealpath : resolve,
): string | null {
  const start = resolve(startDirectory);
  const candidates = (root: string): string[] => [
    join(root, "apps", "electron", "dist", "release", "mac-arm64", "Scout.app"),
    join(root, "apps", "macos", "dist", "Scout.app"),
  ];

  const roots: string[] = [];
  const seen = new Set<string>();
  const add = (dir: string) => {
    const normalized = resolve(dir);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      roots.push(normalized);
    }
  };
  add(start);
  for (const child of listChildDirs(start)) add(child);
  let current = dirname(start);
  while (true) {
    add(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }

  for (const root of roots) {
    for (const candidate of candidates(root)) {
      if (pathExists(candidate) && !isDisallowedRepoCandidate(candidate, realPathOf)) {
        return candidate;
      }
    }
  }
  return null;
}

/** A repo checkout build (`apps/macos/dist/Scout.app` or `apps/electron/dist/release/.../Scout.app`), not an install. */
function isRepoBuildOutput(bundlePath: string): boolean {
  const normalized = resolve(bundlePath);
  const distDir = dirname(normalized);
  if (basename(distDir) === "dist" && basename(dirname(distDir)) === "macos") {
    return true;
  }
  return normalized.includes("/apps/electron/dist/release/");
}

function isElectronRollbackBackup(bundlePath: string): boolean {
  const normalized = resolve(bundlePath);
  return normalized.includes("/apps/electron/dist/previous/")
    || normalized.includes("/apps/electron/dist/release.prev/");
}

export type InstalledAppSelectionOptions = {
  pathExists?: (path: string) => boolean;
  /** Temporary directory of this process; paths under it are never launched. */
  tmpdir?: string;
  /** Whether a path on a mounted volume can be written. A disk image mounts read-only. */
  isWritable?: (path: string) => boolean;
  /** A bundle's CFBundleIdentifier, or null when it cannot be read. */
  bundleIdOf?: (path: string) => string | null;
};

function isUnder(path: string, root: string): boolean {
  const normalized = root.endsWith(sep) ? root.slice(0, -1) : root;
  return normalized.length > 0 && (path === normalized || path.startsWith(`${normalized}${sep}`));
}

function defaultIsWritable(path: string): boolean {
  try {
    accessSync(path, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Why a Spotlight hit is not an installed app, or null when it is one.
 *
 * Spotlight indexes every copy of the bundle id: a download, the Trash, an
 * unpacked backup, a mounted DMG, the installer's own rollback copy. None of
 * those is the app the operator installed, and launching one starts old code
 * against the current runtime.
 */
export function excludedAppLocation(
  candidate: string,
  home: string,
  options: InstalledAppSelectionOptions = {},
): string | null {
  if (isRepoBuildOutput(candidate)) return "a checkout build";
  if (candidate.includes(".openscout-previous") || isElectronRollbackBackup(candidate)) return "an install backup";
  if (isUnder(candidate, join(home, "Downloads"))) return "Downloads";
  if (isUnder(candidate, join(home, ".Trash")) || /\/\.Trash(?:es)?(?:\/|$)/.test(candidate)) return "the Trash";
  const temporary = ["/tmp", "/private/tmp", "/var/folders", "/private/var/folders", options.tmpdir ?? tmpdir()];
  if (temporary.some((root) => isUnder(candidate, root))) return "a temporary folder";
  if (isUnder(candidate, "/Volumes") && !(options.isWritable ?? defaultIsWritable)(candidate)) {
    return "a read-only volume (a mounted disk image)";
  }
  return null;
}

export function selectInstalledAppBundle(
  indexedPaths: string[],
  home: string,
  pathExistsOrOptions: ((path: string) => boolean) | InstalledAppSelectionOptions = {},
): string | null {
  const options = typeof pathExistsOrOptions === "function"
    ? { pathExists: pathExistsOrOptions }
    : pathExistsOrOptions;
  const pathExists = options.pathExists ?? existsSync;
  const bundleIdOf = options.bundleIdOf ?? readBundleIdentifier;
  const names = INSTALLED_APP_BUNDLE_NAMES;
  const conventional: string[] = [];
  for (const name of names) {
    for (const root of ["/Applications", join(home, "Applications")]) {
      const candidate = join(root, name);
      if (pathExists(candidate)) conventional.push(candidate);
    }
  }

  // Repo builds share the bundle identifier, so an unfiltered Spotlight result
  // can select an arbitrary worktree's bundle when the caller meant the
  // installed one. A relocated install (a writable external volume, say) stays
  // findable; downloads, the Trash, temporary folders, install backups and
  // mounted disk images do not.
  const eligible = indexedPaths
    .map((line) => line.trim())
    .filter((candidate) => names.includes(basename(candidate)))
    .filter((candidate) => excludedAppLocation(candidate, home, options) === null)
    .filter(pathExists);
  const indexed = names.flatMap((name) => eligible.filter((candidate) => basename(candidate) === name));

  // Scout Desktop first, then the retired Swift app, then a bundle whose id
  // cannot be read; conventional locations before Spotlight within each.
  // A bundle with any other id is not Scout, whatever its name.
  const ordered = [...new Set([...conventional, ...indexed])];
  const rank = (path: string): number => {
    const bundleId = bundleIdOf(path);
    if (bundleId === null) return 2;
    const kind = classifyScoutBundleId(bundleId);
    return kind === "desktop" ? 0 : kind === "retired-swift-app" ? 1 : -1;
  };
  let best: { path: string; rank: number } | null = null;
  for (const path of ordered) {
    const value = rank(path);
    if (value < 0) continue;
    if (!best || value < best.rank) best = { path, rank: value };
    if (value === 0) break;
  }
  return best?.path ?? null;
}

/** major.minor of a version string, or null when it has none. */
function majorMinor(version: string): [number, number] | null {
  const match = /^v?(\d+)\.(\d+)/.exec(version.trim());
  return match ? [Number(match[1]), Number(match[2])] : null;
}

/**
 * Refuse an installed app older (by major.minor) than this CLI. An unreadable
 * version is not refused: there is nothing to compare.
 */
export function assertAppNotOlderThanCli(
  bundlePath: string,
  appVersion: string | null,
  cliVersion: string,
): void {
  if (!appVersion) return;
  const app = majorMinor(appVersion);
  const cli = majorMinor(cliVersion);
  if (!app || !cli) return;
  if (app[0] < cli[0] || (app[0] === cli[0] && app[1] < cli[1])) {
    throw new ScoutCliError(
      `${basename(bundlePath)} ${appVersion} at ${bundlePath} is older than this CLI (${cliVersion}). Run \`scout desktop update\`.`,
    );
  }
}

function readBundleVersion(bundlePath: string): string | null {
  const result = spawnSync("plutil", [
    "-extract", "CFBundleShortVersionString", "raw", "-o", "-", join(bundlePath, "Contents", "Info.plist"),
  ], { encoding: "utf8" });
  return (result.status ?? 1) === 0 ? (result.stdout ?? "").trim() || null : null;
}

function findInstalledAppBundle(env: NodeJS.ProcessEnv): string | null {
  const desktopSpotlight = spawnSync("mdfind", [`kMDItemCFBundleIdentifier == '${SCOUT_DESKTOP_BUNDLE_ID}'`], {
    encoding: "utf8",
    env,
  });
  const legacySpotlight = spawnSync("mdfind", [`kMDItemCFBundleIdentifier == '${RETIRED_SCOUT_SWIFT_APP_BUNDLE_ID}'`], {
    encoding: "utf8",
    env,
  });
  const hits = [
    ...(desktopSpotlight.stdout ?? "").split("\n"),
    ...(legacySpotlight.stdout ?? "").split("\n"),
  ];
  return selectInstalledAppBundle(hits, homedir());
}

/**
 * Resolve the Scout desktop app bundle to manage. Installed Scout Desktop
 * (bundle id app.openscout.desktop) wins over a Swift checkout build; when it
 * is not installed, a repo checkout build or the retired Swift Scout.app is used.
 */
function resolveBundlePaths(context: ScoutCommandContext): AppBundlePaths {
  const installed = findInstalledAppBundle(context.env);
  const installedId = installed ? readBundleIdentifier(installed) : null;
  if (installed && installedId === SCOUT_DESKTOP_BUNDLE_ID) {
    assertAppNotOlderThanCli(installed, readBundleVersion(installed), SCOUT_APP_VERSION);
    return resolveAppBundlePaths(installed, { bundleId: installedId });
  }

  const repoBundle = findRepoDistDirectory(defaultScoutContextDirectory(context));
  if (repoBundle) return resolveAppBundlePaths(repoBundle);

  if (installed) {
    assertAppNotOlderThanCli(installed, readBundleVersion(installed), SCOUT_APP_VERSION);
    return resolveAppBundlePaths(installed);
  }

  throw new ScoutCliError(
    "Scout Desktop is not installed. Run `scout desktop install`.",
  );
}

function readTree(paths: AppBundlePaths): LifecycleTree {
  return classifyProcesses(readProcessTable(), paths);
}

function toLayerReports(tree: LifecycleTree): LayerReport[] {
  return [...SUPERVISED_LAYERS].reverse().concat(LAUNCH_SERVICES_LAYERS, REPORTED_LAYERS).map((layer) => ({
    layer,
    pids: tree.layers[layer].map((entry) => entry.pid),
  }));
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

async function waitFor(
  paths: AppBundlePaths,
  predicate: (tree: LifecycleTree) => boolean,
  timeoutMs: number,
): Promise<LifecycleTree> {
  const deadline = Date.now() + timeoutMs;
  let tree = readTree(paths);
  while (!predicate(tree) && Date.now() < deadline) {
    await delay(POLL_MS);
    tree = readTree(paths);
  }
  return tree;
}

export function startTreeReady(tree: LifecycleTree, scope: StopScope): boolean {
  const needsMenu = tree.expected.menuRequired !== false;
  const appsReady = tree.layers.app.length > 0 && (!needsMenu || tree.layers.menu.length > 0);
  if (!appsReady || scope === "apps") {
    return appsReady;
  }
  return REQUIRED_SUPERVISED_LAYERS.every((layer) => tree.layers[layer].length > 0);
}

async function stopSuite(paths: AppBundlePaths, steps: string[], scope: StopScope): Promise<LifecycleTree> {
  const tree = readTree(paths);
  const uid = process.getuid?.() ?? 0;

  for (const step of planStop(tree, scope)) {
    const label = describeStopStep(step);

    if (step.kind === "bootout") {
      const result = bootoutLaunchdJob(step.label, uid);
      steps.push(result.ok ? label : `${label} — failed: ${result.detail || "unknown error"}`);
      continue;
    }

    let pids = step.pids;
    if (step.kind === "sweep") {
      const drainedTree = await waitFor(
        paths,
        (candidate) => ownedSweepSurvivorPids(step, candidate).length === 0,
        SUPERVISED_DRAIN_TIMEOUT_MS,
      );
      pids = ownedSweepSurvivorPids(step, drainedTree);
    }

    const { escalated, survivors } = await terminateProcesses(pids);
    const notes: string[] = [];
    if (escalated.length > 0) notes.push(`escalated to SIGKILL: ${escalated.join(", ")}`);
    if (survivors.length > 0) notes.push(`still alive: ${survivors.join(", ")}`);
    steps.push(notes.length > 0 ? `${label} — ${notes.join("; ")}` : label);
  }

  // Confirm rather than assume. A stop that leaves its targets standing has to say so.
  const settled = (candidate: LifecycleTree) => scope === "apps"
    ? layerProcesses(candidate, LAUNCH_SERVICES_LAYERS).length === 0
    : !isRunning(candidate);
  return await waitFor(paths, settled, 10_000);
}

async function startSuite(
  paths: AppBundlePaths,
  steps: string[],
  scope: StopScope,
  options: { restart?: boolean } = {},
): Promise<LifecycleTree> {
  const uid = process.getuid?.() ?? 0;
  let supervisedReadiness: Promise<LifecycleTree> | null = null;

  // `--apps-only` has to scope the start as well as the stop. Scoping only half
  // of a restart is worse than not scoping it: the stop leaves the services up,
  // then the start bounces them anyway, so the flag reads as honoured while
  // every agent's connection drops.
  if (scope === "apps") {
    steps.push("skip launchd (--apps-only)");
  } else {
    const label = resolveLaunchdLabel();
    const launched = startLaunchdJob(label, uid, homedir(), {
      restart: options.restart,
      serviceRoot: paths.serviceRoot,
      // `startSuite` owns the complete-tree readiness wait below. Asking
      // scoutd to perform the same broker-health wait here would keep this
      // synchronous call between the launchd kick and opening native Scout.
      waitForHealth: false,
    });
    steps.push(launched.ok
      ? `${launched.method} ${label}`
      : `${launched.method} ${label} — failed: ${launched.detail || "unknown error"}`);

    supervisedReadiness = waitFor(
      paths,
      (tree) => REQUIRED_SUPERVISED_LAYERS.every((layer) => tree.layers[layer].length > 0),
      SUPERVISED_READY_TIMEOUT_MS,
    );
  }

  // The native Messages surface is backed by the last materialized snapshot,
  // so opening the app does not need to wait for broker projection recovery or
  // the web child. Keep the readiness promise running in parallel and still
  // report the complete supervised result before this command returns.
  const open = spawnSync("open", [paths.appBundlePath], { encoding: "utf8" });
  steps.push((open.status ?? 1) === 0
    ? `open ${paths.appBundlePath}`
    : `open ${paths.appBundlePath} — failed: ${(open.stderr ?? "").trim() || "unknown error"}`);

  if (supervisedReadiness) {
    const supervised = await supervisedReadiness;
    const missing = REQUIRED_SUPERVISED_LAYERS.filter((layer) => supervised.layers[layer].length === 0);
    steps.push(missing.length === 0
      ? "supervised tree ready"
      : `supervised tree still starting — missing ${missing.join(", ")}`);
  }

  const tree = await waitFor(
    paths,
    (candidate) => startTreeReady(candidate, scope),
    READY_TIMEOUT_MS,
  );
  const needsMenu = paths.menuRequired !== false;
  const appsMissing = LAUNCH_SERVICES_LAYERS.filter(
    (layer) => layer !== "pairing" && (needsMenu || layer !== "menu") && tree.layers[layer].length === 0,
  );
  const ready = paths.kind === "desktop"
    ? `Scout Desktop ready${tree.layers.menu.length > 0 ? " (ScoutDesk running)" : ""}`
    : needsMenu ? "Scout and embedded ScoutMenu ready" : "Scout ready";
  steps.push(appsMissing.length === 0 ? ready : `apps incomplete — missing ${appsMissing.join(", ")}`);

  return tree;
}

function summarize(action: ScoutAppAction, scope: StopScope, tree: LifecycleTree, problems: string[]): string {
  switch (action) {
    case "stop":
      if (scope === "apps") {
        return problems.length === 0
          ? "Stopped the OpenScout app and its menu helper. Services left running."
          : "The OpenScout app did not fully stop.";
      }
      return problems.length === 0
        ? "OpenScout stopped."
        : "OpenScout did not fully stop.";
    case "start":
    case "restart":
      return problems.length === 0
        ? `OpenScout ${action === "restart" ? "restarted" : "started"}.`
        : `OpenScout ${action === "restart" ? "restarted" : "started"} with ${problems.length} problem${problems.length === 1 ? "" : "s"}.`;
    case "status":
    default:
      if (!isRunning(tree)) return "OpenScout is not running.";
      return problems.length === 0
        ? "OpenScout is running and correctly owned."
        : `OpenScout is running with ${problems.length} problem${problems.length === 1 ? "" : "s"}.`;
  }
}

/**
 * Command-failing lifecycle problems for the suite this invocation owns.
 *
 * True sibling-checkout processes are reported separately for operator context
 * and cannot make this checkout's action fail. A stop fails only when one of
 * its own targeted layers is still alive after the bounded settle wait.
 */
export function lifecycleProblems(
  action: ScoutAppAction,
  scope: StopScope,
  tree: LifecycleTree,
): string[] {
  if (action === "stop") {
    const targetedLayers = scope === "apps"
      ? LAUNCH_SERVICES_LAYERS
      : [...SUPERVISED_LAYERS, ...LAUNCH_SERVICES_LAYERS];
    const detachedSurvivors = detachedExpectedProcesses(tree).filter((entry) =>
      targetedLayers.includes(entry.layer)
    );
    return [...layerProcesses(tree, targetedLayers), ...detachedSurvivors].map(
      (survivor) => `${survivor.layer} pid ${survivor.pid} is still running after stop`,
    );
  }
  if (action === "status" && !isRunning(tree)) {
    return detachedExpectedProcesses(tree).map(
      (stray) => `${stray.layer} pid ${stray.pid} references this checkout but is detached from its expected process tree: ${stray.executable}`,
    );
  }
  return verifyTree(tree).map((problem) => problem.message);
}

/**
 * Wait for in-flight work before the supervised tree comes down. Throws
 * (stopping nothing) when the fleet does not go quiet within the timeout.
 */
async function drainFleet(
  context: ScoutCommandContext,
  command: ScoutAppCommand,
  steps: string[],
): Promise<void> {
  const dbPath = resolveControlPlaneDbPath(context.env);
  const readFlights = () => {
    try {
      return readActiveFlights(dbPath);
    } catch (error) {
      throw new ScoutCliError(
        `cannot read in-flight work from ${dbPath}: ${error instanceof Error ? error.message : String(error)}. `
          + `Re-run with --now to ${command.action} without waiting.`,
      );
    }
  };
  const result = await waitForIdleFleet({
    readFlights,
    timeoutMs: command.drainTimeoutMs,
    onWaiting: (state, waitedMs) => {
      const clock = Date.now();
      context.stderr(
        `Waiting for ${state.blocking.length} in-flight flight${state.blocking.length === 1 ? "" : "s"} before ${command.action}`
          + ` (${formatDuration(waitedMs)} of ${formatDuration(command.drainTimeoutMs)}; --now skips):`,
      );
      for (const flight of state.blocking) context.stderr(`  ${describeActiveFlight(flight, clock)}`);
    },
  });
  const clock = Date.now();
  for (const flight of result.stale) {
    steps.push(`ignored stale flight ${describeActiveFlight(flight, clock)}`);
  }
  if (!result.idle) {
    throw new ScoutCliError(
      [
        `Still ${result.blocking.length} flight${result.blocking.length === 1 ? "" : "s"} in flight after ${formatDuration(result.waitedMs)}; nothing was stopped.`,
        ...result.blocking.map((flight) => `  ${describeActiveFlight(flight, clock)}`),
        `Wait longer with --timeout, or ${command.action} anyway with --now.`,
      ].join("\n"),
    );
  }
  steps.push(result.waitedMs > 0
    ? `waited ${formatDuration(result.waitedMs)} for in-flight work`
    : "no in-flight work");
}

function renderAppResult(result: ScoutAppResult): string {
  const lines: string[] = [result.message, ""];

  lines.push(`Bundle: ${result.bundlePath}`);

  if (result.steps.length > 0) {
    lines.push("", "Steps:");
    for (const step of result.steps) lines.push(`  ${step}`);
  }

  if (result.running || result.action === "status") {
    lines.push("", "Processes:");
    for (const layer of result.layers) {
      const value = layer.pids.length > 0 ? layer.pids.join(", ") : "—";
      lines.push(`  ${layer.layer.padEnd(8)} ${value}`);
    }
  }

  if (result.foreign.length > 0) {
    lines.push("", "Foreign (matched by name, not by path — not touched):");
    for (const stray of result.foreign) {
      lines.push(`  ${stray.layer.padEnd(8)} ${stray.pid}  ${stray.executable}`);
    }
  }

  if (result.retired.length > 0) {
    lines.push("", "Retired Scout helpers still running (not touched; quit them or run `scout uninstall`):");
    for (const stray of result.retired) {
      lines.push(`  ${stray.layer.padEnd(8)} ${stray.pid}  ${stray.executable}`);
    }
  }

  if (result.problems.length > 0) {
    lines.push("", "Problems:");
    for (const problem of result.problems) lines.push(`  ${problem}`);
  }

  return lines.join("\n");
}

export type ScoutAppCommandDependencies = {
  install?: ScoutInstallDependencies;
  resolveBundle?: (context: ScoutCommandContext) => AppBundlePaths;
  openBundle?: (bundlePath: string) => { status: number | null; stderr?: string };
};

export async function runAppCommand(
  context: ScoutCommandContext,
  args: string[],
  dependencies: ScoutAppCommandDependencies = {},
): Promise<void> {
  const verb = args.find((arg) => !arg.startsWith("-"));
  if (verb === "install" || verb === "update") {
    const rest = [...args];
    rest.splice(rest.indexOf(verb), 1);
    if (verb === "install") await runAppInstallCommand(context, rest, dependencies.install);
    else if (rest.some((arg) => HELP_FLAGS.has(arg))) context.output.writeText(renderInstallCommandHelp());
    else await runAppUpdateCommand(context, rest, dependencies.install);
    return;
  }

  // Anywhere in argv, not just first: `scout app restart --help` used to fall
  // through and perform the restart.
  if (args.some((arg) => HELP_FLAGS.has(arg))) {
    context.output.writeText(renderAppCommandHelp());
    return;
  }

  if (process.platform !== "darwin") {
    throw new ScoutCliError("scout desktop is only supported on macOS.");
  }

  const command = parseAppCommand(args);
  const resolveBundle = dependencies.resolveBundle ?? resolveBundlePaths;

  if (command.action === "open") {
    const paths = resolveBundle(context);
    const opener = dependencies.openBundle ?? ((bundlePath: string) =>
      spawnSync("open", [bundlePath], { encoding: "utf8" }));
    const opened = opener(paths.appBundlePath);
    if ((opened.status ?? 1) !== 0) {
      throw new ScoutCliError(
        `failed to open ${paths.appBundlePath}: ${(opened.stderr ?? "").trim() || "unknown error"}`,
      );
    }
    const label = paths.kind === "desktop" ? "Scout Desktop" : basename(paths.appBundlePath, ".app") || "Scout";
    const message = `Opened ${label} (${paths.appBundlePath}).`;
    context.output.writeValue(
      {
        action: "open" as const,
        bundlePath: paths.appBundlePath,
        launched: true,
        message,
      },
      (value) => value.message,
    );
    return;
  }

  // Nothing to stop is a stopped suite, not an error. `scout:up` opens with a
  // stop, so throwing here killed the very first step on a fresh clone — the
  // checkout that most needs the script to run is the one with no bundle yet.
  let paths: AppBundlePaths;
  try {
    paths = resolveBundle(context);
  } catch (error) {
    if (command.action === "stop") {
      context.output.writeValue(
        {
          action: command.action,
          bundlePath: null,
          menuBundlePath: null,
          running: false,
          layers: [],
          foreign: [],
          retired: [],
          problems: [],
          steps: ["no app bundle found — nothing to stop"],
          message: "No OpenScout app bundle found; nothing to stop.",
        },
        (value) => `${value.message}`,
      );
      return;
    }
    throw error;
  }
  const steps: string[] = [];

  if (
    (command.action === "stop" || command.action === "restart")
    && command.scope === "all"
    && !command.now
  ) {
    await drainFleet(context, command, steps);
  }

  let tree: LifecycleTree;
  switch (command.action) {
    case "stop":
      tree = await stopSuite(paths, steps, command.scope);
      break;
    case "start":
      tree = await startSuite(paths, steps, command.scope);
      break;
    case "restart":
      await stopSuite(paths, steps, command.scope);
      tree = await startSuite(paths, steps, command.scope, { restart: true });
      break;
    case "status":
    default:
      tree = readTree(paths);
      break;
  }

  const problems = lifecycleProblems(command.action, command.scope, tree);

  const result: ScoutAppResult = {
    action: command.action,
    bundlePath: paths.appBundlePath,
    menuBundlePath: paths.menuBundlePath,
    running: isRunning(tree),
    layers: toLayerReports(tree),
    foreign: tree.foreign.map((stray) => ({ layer: stray.layer, pid: stray.pid, executable: stray.executable })),
    retired: tree.retired.map((stray) => ({ layer: stray.layer, pid: stray.pid, executable: stray.executable })),
    problems,
    steps,
    message: summarize(command.action, command.scope, tree, problems),
  };

  context.output.writeValue(result, renderAppResult);

  if (result.problems.length > 0 && command.action !== "status") {
    throw new ScoutCliError(result.message);
  }
}
