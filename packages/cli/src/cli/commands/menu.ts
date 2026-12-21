import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ensureProviderTelemetryBootstrap } from "@openscout/runtime";
import {
  argvZeroIs,
  type ProcessRecord,
  readBundleIdentifier,
  readProcessTable,
  terminateProcesses,
} from "../app-lifecycle.ts";
import type { ScoutCommandContext } from "../context.ts";
import { defaultScoutContextDirectory } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import {
  classifyScoutBundleId,
  classifyScoutProcessCommand,
  RETIRED_SCOUT_MENU_APP_NAME,
  RETIRED_SCOUT_MENU_BUNDLE_ID,
  RETIRED_SCOUT_MENU_EXECUTABLE_NAME,
  RETIRED_SCOUT_MENU_HELPER_RELATIVE,
  RETIRED_SCOUT_SWIFT_APP_NAME,
  SCOUT_DESK_BUNDLE_ID,
  SCOUT_DESK_EXECUTABLE_NAME,
  SCOUT_DESK_HELPER_NAME,
  SCOUT_DESK_HELPER_NAMES,
  SCOUT_DESKTOP_APP_NAMES,
  scoutDesktopHelperPaths,
} from "../../lib/host/app-identity.ts";

export type ScoutMenuAction = "launch" | "restart" | "quit" | "status" | "build" | "dmg";
export type ScoutMenuTargetKind = "desk" | "retired-menu";

type ScoutMenuCommand = {
  action: ScoutMenuAction;
  legacy: boolean;
  passthroughArgs: string[];
};

export type ResolvedInstalledMenuTarget = {
  kind: ScoutMenuTargetKind;
  appBundlePath: string;
  helperPath: string;
  bundleId: string;
  processName: string;
  mode?: "installed-app" | "repo-build";
};

export type MenuProcessSnapshot = {
  /** Main menu bar processes running from the resolved helper bundle. */
  ours: number[];
  /** Background workers (mic/hyper-guard) spawned from the resolved Desk bundle. */
  ourWorkers: number[];
  /** Main menu bar processes running from a different bundle path. */
  others: Array<{ pid: number; executable: string }>;
  /** Retired ScoutMenu processes running beside Scout Desk. */
  retired: Array<{ pid: number; executable: string }>;
};

type ScoutMenuResult = {
  action: ScoutMenuAction;
  kind: ScoutMenuTargetKind;
  mode: "repo-helper" | "repo-build" | "installed-app";
  bundleId: string;
  bundlePath: string | null;
  helperPath: string | null;
  installed: boolean;
  running: boolean;
  pids?: number[];
  warnings?: string[];
  message: string;
};

const STANDALONE_DESK_NAMES = [SCOUT_DESK_HELPER_NAME, "Scout Desk.app"] as const;
const RETIRED_APP_BUNDLE_NAMES = ["Scout.app", RETIRED_SCOUT_SWIFT_APP_NAME] as const;
const DESK_WORKER_ARG_PATTERN = /(?:^|\s)--fab-(?:mic-worker|hyper-guard)(?:\s|$)/;
const HELP_FLAGS = new Set(["help", "--help", "-h"]);

function standardStandaloneDeskPaths(home: string = homedir()): string[] {
  return STANDALONE_DESK_NAMES.flatMap((name) => [
    join("/Applications", name),
    join(home, "Applications", name),
  ]);
}

function standardDesktopAppBundlePaths(home: string = homedir()): string[] {
  return SCOUT_DESKTOP_APP_NAMES.flatMap((name) => [
    join("/Applications", name),
    join(home, "Applications", name),
  ]);
}

function standardStandaloneRetiredMenuPaths(home: string = homedir()): string[] {
  return [
    join("/Applications", RETIRED_SCOUT_MENU_APP_NAME),
    join(home, "Applications", RETIRED_SCOUT_MENU_APP_NAME),
  ];
}

function standardRetiredAppBundlePaths(home: string = homedir()): string[] {
  return RETIRED_APP_BUNDLE_NAMES.flatMap((name) => [
    join("/Applications", name),
    join(home, "Applications", name),
  ]);
}

function safeRealpath(targetPath: string): string {
  try {
    return realpathSync(targetPath);
  } catch {
    return resolve(targetPath);
  }
}

function isDisallowedPathString(normalized: string): boolean {
  if (normalized.startsWith("/Volumes/") || normalized.startsWith("/tmp/") || normalized.startsWith("/private/tmp/")) {
    return true;
  }
  if (normalized.includes("/AppTranslocation/") || normalized.includes("/.Trash/")) {
    return true;
  }
  if (normalized.includes(".openscout-previous") || normalized.includes("/apps/electron/dist/previous/")) {
    return true;
  }
  if (normalized.includes("/apps/electron/dist/release.prev/")) {
    return true;
  }
  return /(?:^|\/)(?:scout-backup[^/]*|backups?|archives?)(?:\/|$)/iu.test(normalized);
}

/** Reject backup, archive, previous-swap, Trash, DMG, or temp copies (including symlink targets) so LaunchServices never revives a stale app. */
export function isDisallowedMenuBundlePath(
  bundlePath: string,
  realPathOf: (path: string) => string = safeRealpath,
): boolean {
  const normalized = resolve(bundlePath);
  if (isDisallowedPathString(normalized)) return true;
  const canonical = realPathOf(normalized);
  return canonical !== normalized && isDisallowedPathString(canonical);
}

function defaultBundleIdReader(exists: (path: string) => boolean): (path: string) => string | null {
  return exists === existsSync ? readBundleIdentifier : () => null;
}

function isForeignBundle(
  bundlePath: string,
  expectedKind: "desk-helper" | "retired-menu",
  bundleIdOf: (path: string) => string | null,
): boolean {
  const bundleId = bundleIdOf(bundlePath);
  if (!bundleId) return false;
  return classifyScoutBundleId(bundleId) !== expectedKind;
}

function resolveExplicitEnvTarget(
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean,
  bundleIdOf: (path: string) => string | null,
  realPathOf: (path: string) => string,
  legacy: boolean,
): ResolvedInstalledMenuTarget | null {
  const candidates = legacy
    ? [env.OPENSCOUT_MENU_BUNDLE_PATH?.trim()]
    : [env.OPENSCOUT_DESK_BUNDLE_PATH?.trim(), env.OPENSCOUT_MENU_BUNDLE_PATH?.trim()];

  for (const raw of candidates) {
    if (!raw || !exists(raw) || isDisallowedMenuBundlePath(raw, realPathOf)) continue;
    const resolvedPath = resolve(raw);
    const id = bundleIdOf(resolvedPath);
    const idKind = id ? classifyScoutBundleId(id) : null;
    if (idKind === "foreign" || idKind === "desktop" || idKind === "computer-helper" || idKind === "retired-swift-app") {
      continue;
    }
    const isRetired = idKind === "retired-menu"
      || (!idKind && (legacy || basename(resolvedPath) === RETIRED_SCOUT_MENU_APP_NAME));
    if (legacy && !isRetired) continue;
    return isRetired
      ? {
          kind: "retired-menu",
          appBundlePath: resolvedPath,
          helperPath: resolvedPath,
          bundleId: RETIRED_SCOUT_MENU_BUNDLE_ID,
          processName: RETIRED_SCOUT_MENU_EXECUTABLE_NAME,
          mode: "installed-app",
        }
      : {
          kind: "desk",
          appBundlePath: resolvedPath,
          helperPath: resolvedPath,
          bundleId: SCOUT_DESK_BUNDLE_ID,
          processName: SCOUT_DESK_EXECUTABLE_NAME,
          mode: "installed-app",
        };
  }
  return null;
}

/**
 * Resolve the installed macOS menu bar app bundle.
 *
 * By default this prefers Scout Desk (`app.openscout.desk`, embedded inside
 * Scout.app or standalone in /Applications or ~/Applications), falling back to
 * the retired Swift `ScoutMenu.app` only when no Desk bundle is installed (or
 * when `legacy: true` is requested). Never searches Spotlight or disallowed
 * backup/archive/previous folders.
 */
export function resolveInstalledMenuTarget(options: {
  env?: NodeJS.ProcessEnv;
  home?: string;
  exists?: (path: string) => boolean;
  bundleIdOf?: (path: string) => string | null;
  realPathOf?: (path: string) => string;
  legacy?: boolean;
} = {}): ResolvedInstalledMenuTarget | null {
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const bundleIdOf = options.bundleIdOf ?? defaultBundleIdReader(exists);
  const realPathOf = options.realPathOf ?? (exists === existsSync ? safeRealpath : resolve);
  const legacy = options.legacy === true;

  const explicit = resolveExplicitEnvTarget(env, exists, bundleIdOf, realPathOf, legacy);
  if (explicit) return explicit;

  const explicitApp = env.OPENSCOUT_SCOUT_APP_PATH?.trim();

  if (!legacy) {
    const appCandidates = [
      ...(explicitApp ? [resolve(explicitApp)] : []),
      ...standardDesktopAppBundlePaths(options.home),
    ];

    for (const appBundlePath of appCandidates) {
      if (!exists(appBundlePath) || isDisallowedMenuBundlePath(appBundlePath, realPathOf)) continue;
      const helpers = scoutDesktopHelperPaths(appBundlePath);
      for (const candidate of helpers.deskCandidates) {
        if (!exists(candidate) || isDisallowedMenuBundlePath(candidate, realPathOf) || isForeignBundle(candidate, "desk-helper", bundleIdOf)) continue;
        return {
          kind: "desk",
          appBundlePath,
          helperPath: candidate,
          bundleId: SCOUT_DESK_BUNDLE_ID,
          processName: SCOUT_DESK_EXECUTABLE_NAME,
          mode: "installed-app",
        };
      }
    }

    for (const standalonePath of standardStandaloneDeskPaths(options.home)) {
      if (!exists(standalonePath) || isDisallowedMenuBundlePath(standalonePath, realPathOf)) continue;
      if (isForeignBundle(standalonePath, "desk-helper", bundleIdOf)) continue;
      return {
        kind: "desk",
        appBundlePath: standalonePath,
        helperPath: standalonePath,
        bundleId: SCOUT_DESK_BUNDLE_ID,
        processName: SCOUT_DESK_EXECUTABLE_NAME,
        mode: "installed-app",
      };
    }
  }

  for (const standalonePath of standardStandaloneRetiredMenuPaths(options.home)) {
    if (!exists(standalonePath) || isDisallowedMenuBundlePath(standalonePath, realPathOf)) continue;
    if (isForeignBundle(standalonePath, "retired-menu", bundleIdOf)) continue;
    return {
      kind: "retired-menu",
      appBundlePath: standalonePath,
      helperPath: standalonePath,
      bundleId: RETIRED_SCOUT_MENU_BUNDLE_ID,
      processName: RETIRED_SCOUT_MENU_EXECUTABLE_NAME,
      mode: "installed-app",
    };
  }

  const retiredAppCandidates = [
    ...(explicitApp ? [resolve(explicitApp)] : []),
    ...standardRetiredAppBundlePaths(options.home),
  ];

  for (const appBundlePath of retiredAppCandidates) {
    if (!exists(appBundlePath) || isDisallowedMenuBundlePath(appBundlePath, realPathOf)) continue;
    const embeddedMenuPath = join(appBundlePath, RETIRED_SCOUT_MENU_HELPER_RELATIVE);
    if (exists(embeddedMenuPath) && !isDisallowedMenuBundlePath(embeddedMenuPath, realPathOf) && !isForeignBundle(embeddedMenuPath, "retired-menu", bundleIdOf)) {
      return {
        kind: "retired-menu",
        appBundlePath,
        helperPath: embeddedMenuPath,
        bundleId: RETIRED_SCOUT_MENU_BUNDLE_ID,
        processName: RETIRED_SCOUT_MENU_EXECUTABLE_NAME,
        mode: "installed-app",
      };
    }
  }

  return null;
}

function immediateChildDirs(dir: string): string[] {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((entry) => (entry.isDirectory() || entry.isSymbolicLink()) && !entry.name.startsWith("."))
      .map((entry) => join(dir, entry.name));
  } catch {
    return [];
  }
}

/**
 * Ancestor roots for the owning checkout (plus explicit OPENSCOUT_APP_REPO_DIR when set).
 * Never scans unrelated sibling directories when locating executable build scripts.
 */
function owningRepoRoots(startDirectory: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  const add = (dir: string) => {
    const normalized = resolve(dir);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      roots.push(normalized);
    }
  };

  const explicit = env.OPENSCOUT_APP_REPO_DIR?.trim();
  if (explicit) add(explicit);

  let current = resolve(startDirectory);
  while (true) {
    add(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return roots;
}

function candidateAppBundleRoots(
  startDirectory: string,
  env: NodeJS.ProcessEnv = process.env,
  listChildDirs: (dir: string) => string[] = immediateChildDirs,
): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  const add = (dir: string) => {
    const normalized = resolve(dir);
    if (!seen.has(normalized)) {
      seen.add(normalized);
      roots.push(normalized);
    }
  };

  const explicit = env.OPENSCOUT_APP_REPO_DIR?.trim();
  if (explicit) add(explicit);

  const start = resolve(startDirectory);
  add(start);
  // Allow immediate child repos when invoked directly from a multi-repo workspace root,
  // never walking into unrelated sibling directories above startDirectory.
  for (const child of listChildDirs(start)) {
    add(child);
  }

  let current = dirname(start);
  while (true) {
    add(current);
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return roots;
}

/**
 * Resolve a local checkout build of Scout Desk (either `apps/companion/app/dist/Scout Desk.app`
 * or the Desk helper embedded in `apps/electron/dist/release/mac-arm64/Scout.app`).
 */
export function resolveRepoMenuTarget(
  startDirectory: string,
  options: {
    env?: NodeJS.ProcessEnv;
    exists?: (path: string) => boolean;
    bundleIdOf?: (path: string) => string | null;
    realPathOf?: (path: string) => string;
    listChildDirs?: (dir: string) => string[];
    legacy?: boolean;
  } = {},
): ResolvedInstalledMenuTarget | null {
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const bundleIdOf = options.bundleIdOf ?? defaultBundleIdReader(exists);
  const realPathOf = options.realPathOf ?? (exists === existsSync ? safeRealpath : resolve);
  const listChildDirs = options.listChildDirs ?? (exists === existsSync ? immediateChildDirs : () => []);
  if (options.legacy) return null;

  for (const root of candidateAppBundleRoots(startDirectory, env, listChildDirs)) {
    for (const name of STANDALONE_DESK_NAMES) {
      const standaloneBuild = join(root, "apps", "companion", "app", "dist", name);
      if (
        exists(standaloneBuild)
        && !isDisallowedMenuBundlePath(standaloneBuild, realPathOf)
        && !isForeignBundle(standaloneBuild, "desk-helper", bundleIdOf)
      ) {
        return {
          kind: "desk",
          appBundlePath: standaloneBuild,
          helperPath: standaloneBuild,
          bundleId: SCOUT_DESK_BUNDLE_ID,
          processName: SCOUT_DESK_EXECUTABLE_NAME,
          mode: "repo-build",
        };
      }
    }

    const packagedDesktop = join(root, "apps", "electron", "dist", "release", "mac-arm64", "Scout.app");
    if (exists(packagedDesktop) && !isDisallowedMenuBundlePath(packagedDesktop, realPathOf)) {
      const helpers = scoutDesktopHelperPaths(packagedDesktop);
      for (const candidate of helpers.deskCandidates) {
        if (
          exists(candidate)
          && !isDisallowedMenuBundlePath(candidate, realPathOf)
          && !isForeignBundle(candidate, "desk-helper", bundleIdOf)
        ) {
          return {
            kind: "desk",
            appBundlePath: packagedDesktop,
            helperPath: candidate,
            bundleId: SCOUT_DESK_BUNDLE_ID,
            processName: SCOUT_DESK_EXECUTABLE_NAME,
            mode: "repo-build",
          };
        }
      }
    }
  }

  return null;
}

export function verifyBuiltStandaloneDeskBundle(
  buildRepoRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  options: {
    stat?: (path: string) => { isDirectory: () => boolean; isFile: () => boolean };
    bundleIdOf?: (path: string) => string | null;
    realPathOf?: (path: string) => string;
  } = {},
): ResolvedInstalledMenuTarget | null {
  const stat = options.stat ?? statSync;
  const bundleIdOf = options.bundleIdOf ?? readBundleIdentifier;
  const realPathOf = options.realPathOf ?? safeRealpath;
  const outDir = env.DESK_OUT?.trim()
    ? resolve(env.DESK_OUT.trim())
    : join(buildRepoRoot, "apps", "companion", "app", "dist");

  for (const name of ["Scout Desk.app", SCOUT_DESK_HELPER_NAME] as const) {
    const bundlePath = join(outDir, name);
    let bundleStat: { isDirectory: () => boolean; isFile: () => boolean };
    try {
      bundleStat = stat(bundlePath);
    } catch {
      continue;
    }
    if (!bundleStat.isDirectory() || isDisallowedMenuBundlePath(bundlePath, realPathOf)) continue;

    const executablePath = join(bundlePath, "Contents", "MacOS", SCOUT_DESK_EXECUTABLE_NAME);
    let execStat: { isDirectory: () => boolean; isFile: () => boolean };
    try {
      execStat = stat(executablePath);
    } catch {
      continue;
    }
    if (!execStat.isFile()) continue;

    if (classifyScoutBundleId(bundleIdOf(bundlePath)) !== "desk-helper") continue;

    return {
      kind: "desk",
      appBundlePath: bundlePath,
      helperPath: bundlePath,
      bundleId: SCOUT_DESK_BUNDLE_ID,
      processName: SCOUT_DESK_EXECUTABLE_NAME,
      mode: "repo-build",
    };
  }
  return null;
}

export function findRepoDeskBuildScript(
  startDirectory: string,
  exists: (path: string) => boolean = existsSync,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  for (const root of owningRepoRoots(startDirectory, env)) {
    const script = join(root, "apps", "companion", "app", "scripts", "build-desk.sh");
    if (exists(script)) return script;
  }
  return null;
}

function findRepoLegacyMenuHelper(
  startDirectory: string,
  exists: (path: string) => boolean = existsSync,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  for (const root of owningRepoRoots(startDirectory, env)) {
    const candidate = join(root, "apps", "macos", "bin", "openscout-menu.ts");
    if (exists(candidate)) return candidate;
  }
  const sourceRelativeCandidate = fileURLToPath(
    new URL("../../../../macos/bin/openscout-menu.ts", import.meta.url).toString(),
  );
  return exists(sourceRelativeCandidate) ? sourceRelativeCandidate : null;
}

export function renderMenuCommandHelp(): string {
  return [
    "scout menu — macOS menu bar app (Scout Desk)",
    "",
    "Usage:",
    "  scout menu",
    "  scout menu launch",
    "  scout menu status",
    "  scout menu restart",
    "  scout menu quit",
    "  scout menu build",
    "  scout menu dmg [--legacy]",
    "",
    "Aliases:",
    "  launch = open = start  (also `scout desk open|launch|restart|quit`)",
    "  quit   = stop",
    "",
    "Options:",
    "  --legacy  Target the retired Swift ScoutMenu.app instead of Scout Desk",
    "  --json    Structured output",
    "",
    "Behavior:",
    "  On macOS, `scout menu` launches Scout Desk (`app.openscout.desk`) from the",
    "  installed Scout.app bundle (Contents/Library/LoginItems/ScoutDesk.app), a",
    "  standalone /Applications/Scout Desk.app, or a local checkout build.",
    "  Falls back to the retired Swift ScoutMenu.app only when no Desk bundle is",
    "  found or `--legacy` is passed.",
    "",
    "Examples:",
    "  scout menu",
    "  scout menu status",
    "  scout menu restart",
    "  scout desk open",
    "  scout menu build",
  ].join("\n");
}

export function parseMenuCommand(args: string[]): ScoutMenuCommand {
  let legacy = false;
  const remaining: string[] = [];
  for (const arg of args) {
    if (arg === "--legacy") {
      legacy = true;
      continue;
    }
    remaining.push(arg);
  }

  const [first, ...rest] = remaining;
  if (!first) {
    return { action: "launch", legacy, passthroughArgs: [] };
  }

  if (first.startsWith("-")) {
    return { action: "launch", legacy, passthroughArgs: remaining };
  }

  switch (first) {
    case "launch":
    case "open":
    case "start":
      return { action: "launch", legacy, passthroughArgs: rest };
    case "restart":
      return { action: "restart", legacy, passthroughArgs: rest };
    case "quit":
    case "stop":
      return { action: "quit", legacy, passthroughArgs: rest };
    case "status":
      return { action: "status", legacy, passthroughArgs: rest };
    case "build":
      return { action: "build", legacy, passthroughArgs: rest };
    case "dmg":
      return { action: "dmg", legacy, passthroughArgs: rest };
    default:
      throw new ScoutCliError(`unknown subcommand: ${first} (try: scout menu)`);
  }
}

export function isDeskWorkerArgs(args: string): boolean {
  return DESK_WORKER_ARG_PATTERN.test(args);
}

/**
 * Classify running Scout Desk and retired ScoutMenu processes by exact executable path.
 * Background Desk workers (`--fab-mic-worker`, `--fab-hyper-guard`) are tracked separately
 * from the main menu bar app so an orphaned worker never masquerades as a running menu bar,
 * while still getting cleaned up on `quit` / `restart`.
 */
export function classifyMenuProcesses(
  records: ProcessRecord[],
  target: Pick<ResolvedInstalledMenuTarget, "kind" | "helperPath" | "processName"> | null,
): MenuProcessSnapshot {
  const expected = target
    ? join(target.helperPath, "Contents", "MacOS", target.processName)
    : null;
  const ours: number[] = [];
  const ourWorkers: number[] = [];
  const others: Array<{ pid: number; executable: string }> = [];
  const retired: Array<{ pid: number; executable: string }> = [];

  for (const record of records) {
    const processKind = classifyScoutProcessCommand(record.args);
    if (processKind !== "desk" && processKind !== "retired-menu") continue;

    if (target?.kind === "retired-menu") {
      if (processKind !== "retired-menu") continue;
      if (expected && argvZeroIs(record, expected)) ours.push(record.pid);
      else others.push({ pid: record.pid, executable: record.executable });
      continue;
    }

    if (processKind === "retired-menu") {
      retired.push({ pid: record.pid, executable: record.executable });
      continue;
    }

    const worker = isDeskWorkerArgs(record.args);
    if (expected && argvZeroIs(record, expected)) {
      if (worker) ourWorkers.push(record.pid);
      else ours.push(record.pid);
    } else if (!worker) {
      others.push({ pid: record.pid, executable: record.executable });
    }
  }

  return { ours, ourWorkers, others, retired };
}

function runProcess(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env: NodeJS.ProcessEnv;
    allowFailure?: boolean;
  },
): {
  ok: boolean;
  stdout: string;
  stderr: string;
  status: number | null;
} {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
  });

  if (result.error) {
    throw new ScoutCliError(`failed to run ${command}: ${result.error.message}`);
  }

  const stdout = result.stdout.trim();
  const stderr = result.stderr.trim();
  const ok = (result.status ?? 1) === 0;
  if (!ok && !options.allowFailure) {
    const detail = stderr || stdout || `${command} ${args.join(" ")} failed`;
    throw new ScoutCliError(detail);
  }

  return {
    ok,
    stdout,
    stderr,
    status: result.status,
  };
}

function resolveLegacyRepoBundlePath(helperPath: string): string {
  return resolve(dirname(helperPath), "..", "dist", "Scout.app", RETIRED_SCOUT_MENU_HELPER_RELATIVE);
}

function menuLabel(kind: ScoutMenuTargetKind): string {
  return kind === "desk" ? "Scout Desk" : "ScoutMenu (retired)";
}

function renderMenuResult(result: ScoutMenuResult): string {
  if (result.action === "status") {
    const lines = [
      `App: ${menuLabel(result.kind)}`,
      `Installed: ${result.installed ? "yes" : "no"}`,
      `Running: ${result.running ? "yes" : "no"}`,
    ];
    if (result.pids && result.pids.length > 0) {
      lines.push(`PID: ${result.pids.join(", ")}`);
    }
    if (result.bundlePath) {
      lines.splice(2, 0, `Bundle: ${result.bundlePath}`);
    }
    if (result.helperPath) {
      lines.push(`Helper: ${result.helperPath}`);
    }
    for (const warning of result.warnings ?? []) {
      lines.push(`Warning: ${warning}`);
    }
    if (!result.installed) {
      lines.push("Run `scout desktop install` to install Scout Desktop (which includes Scout Desk), or `scout menu build` from an app checkout.");
    }
    return lines.join("\n");
  }

  const lines = [result.message];
  if (result.bundlePath) {
    lines.push(`Bundle: ${result.bundlePath}`);
  }
  if (result.helperPath && result.helperPath !== result.bundlePath) {
    lines.push(`Helper: ${result.helperPath}`);
  }
  for (const warning of result.warnings ?? []) {
    lines.push(`Warning: ${warning}`);
  }
  return lines.join("\n");
}

function renderActionMessage(action: ScoutMenuAction, kind: ScoutMenuTargetKind, alreadyRunning = false): string {
  const label = menuLabel(kind);
  switch (action) {
    case "build":
      return `Built ${label}.`;
    case "dmg":
      return `Built ${label} DMG.`;
    case "restart":
      return `Restarted ${label}.`;
    case "quit":
      return `Stopped ${label}.`;
    case "status":
      return `Checked ${label} status.`;
    case "launch":
    default:
      return alreadyRunning ? `${label} is already running.` : `Opened ${label}.`;
  }
}

async function ensureMenuProviderTelemetry(context: ScoutCommandContext, action: ScoutMenuAction): Promise<void> {
  if (action === "build" || action === "dmg" || action === "quit") {
    return;
  }
  try {
    await ensureProviderTelemetryBootstrap({ env: context.env });
  } catch {
    // Launching the app should not fail because a provider telemetry hook could
    // not be repaired. The web server also retries this on startup.
  }
}

export type ScoutMenuDependencies = {
  platform?: NodeJS.Platform;
  readProcesses?: () => ProcessRecord[];
  stopPids?: (pids: number[]) => Promise<{ survivors: number[] }>;
  openBundle?: (helperPath: string, env: NodeJS.ProcessEnv) => { ok: boolean; stdout: string; stderr: string };
  resolveInstalled?: (options: { env: NodeJS.ProcessEnv; legacy: boolean }) => ResolvedInstalledMenuTarget | null;
  resolveRepo?: (startDirectory: string, options: { env?: NodeJS.ProcessEnv; legacy: boolean }) => ResolvedInstalledMenuTarget | null;
  findDeskBuildScript?: (startDirectory: string, env?: NodeJS.ProcessEnv) => string | null;
  verifyBuiltDesk?: (buildRepoRoot: string, env: NodeJS.ProcessEnv) => ResolvedInstalledMenuTarget | null;
  findLegacyRepoHelper?: (startDirectory: string, env?: NodeJS.ProcessEnv) => string | null;
  runBuild?: (command: string, args: string[], options: { cwd?: string; env: NodeJS.ProcessEnv }) => void;
  ensureTelemetry?: (context: ScoutCommandContext, action: ScoutMenuAction) => Promise<void>;
  sleep?: (ms: number) => Promise<void>;
  launchPollAttempts?: number;
  launchPollIntervalMs?: number;
};

async function waitForMenuSnapshot(
  readProcesses: () => ProcessRecord[],
  target: ResolvedInstalledMenuTarget,
  options: { sleep: (ms: number) => Promise<void>; attempts: number; intervalMs: number },
): Promise<MenuProcessSnapshot> {
  let snapshot = classifyMenuProcesses(readProcesses(), target);
  for (let attempt = 1; attempt < options.attempts && snapshot.ours.length === 0; attempt += 1) {
    if (options.intervalMs > 0) await options.sleep(options.intervalMs);
    snapshot = classifyMenuProcesses(readProcesses(), target);
  }
  return snapshot;
}

async function runWithLegacyRepoHelper(
  context: ScoutCommandContext,
  helperPath: string,
  command: ScoutMenuCommand,
  deps: Required<Pick<ScoutMenuDependencies, "readProcesses" | "stopPids" | "runBuild">>,
): Promise<ScoutMenuResult> {
  const bundlePath = resolveLegacyRepoBundlePath(helperPath);
  const target: ResolvedInstalledMenuTarget = {
    kind: "retired-menu",
    appBundlePath: bundlePath,
    helperPath: bundlePath,
    bundleId: RETIRED_SCOUT_MENU_BUNDLE_ID,
    processName: RETIRED_SCOUT_MENU_EXECUTABLE_NAME,
  };

  if (command.action === "quit" || command.action === "restart") {
    const snap = classifyMenuProcesses(deps.readProcesses(), target);
    if (snap.ours.length > 0) {
      const { survivors } = await deps.stopPids(snap.ours);
      if (survivors.length > 0) {
        throw new ScoutCliError(
          `Failed to stop ${menuLabel("retired-menu")}; still running (pid ${survivors.join(", ")}).`,
        );
      }
    }
  }
  if (command.action !== "quit") {
    deps.runBuild(process.execPath, [helperPath, command.action, ...command.passthroughArgs], {
      cwd: defaultScoutContextDirectory(context),
      env: context.env,
    });
  }

  const after = classifyMenuProcesses(deps.readProcesses(), target);
  const running = command.action === "quit" ? false : after.ours.length > 0;
  const installed = existsSync(bundlePath) || running;

  return {
    action: command.action,
    kind: "retired-menu",
    mode: "repo-helper",
    bundleId: RETIRED_SCOUT_MENU_BUNDLE_ID,
    bundlePath,
    helperPath,
    installed,
    running,
    ...(after.ours.length > 0 ? { pids: after.ours } : {}),
    warnings: ["ScoutMenu.app is retired; Scout Desk (`app.openscout.desk`) is the current menu bar app."],
    message: renderActionMessage(command.action, "retired-menu"),
  };
}

async function runWithResolvedTarget(
  context: ScoutCommandContext,
  command: ScoutMenuCommand,
  resolvedTarget: ResolvedInstalledMenuTarget | null,
  deps: Required<Pick<ScoutMenuDependencies, "readProcesses" | "stopPids" | "openBundle" | "sleep" | "launchPollAttempts" | "launchPollIntervalMs">>,
): Promise<ScoutMenuResult> {
  if (command.action === "dmg") {
    throw new ScoutCliError(
      "scout menu dmg is only available for the retired Swift menu helper (`scout menu dmg --legacy` from an app checkout).",
    );
  }

  const kind: ScoutMenuTargetKind = resolvedTarget?.kind ?? (command.legacy ? "retired-menu" : "desk");
  const mode = resolvedTarget?.mode ?? "installed-app";
  const appBundlePath = resolvedTarget?.appBundlePath ?? null;
  const helperPath = resolvedTarget?.helperPath ?? null;
  const bundleId = resolvedTarget?.bundleId ?? (kind === "desk" ? SCOUT_DESK_BUNDLE_ID : RETIRED_SCOUT_MENU_BUNDLE_ID);

  if (!resolvedTarget && command.action !== "status") {
    throw new ScoutCliError(
      kind === "desk"
        ? "Scout Desk is not installed. Run `scout desktop install` (or `scout menu build` / `bun run desk:build` from an app checkout)."
        : "ScoutMenu.app is not installed in /Applications. Install Scout Desktop (`scout desktop install`) for Scout Desk, or build from a checkout.",
    );
  }

  let alreadyRunning = false;
  if (resolvedTarget) {
    const before = classifyMenuProcesses(deps.readProcesses(), resolvedTarget);
    switch (command.action) {
      case "launch":
        if (before.ours.length > 0) {
          alreadyRunning = true;
        } else {
          const opened = deps.openBundle(resolvedTarget.helperPath, context.env);
          if (!opened.ok) {
            const detail = opened.stderr || opened.stdout || `Failed to open ${resolvedTarget.helperPath}.`;
            throw new ScoutCliError(detail);
          }
        }
        break;
      case "restart": {
        const toStop = [...before.ours, ...before.ourWorkers];
        if (toStop.length > 0) {
          const { survivors } = await deps.stopPids(toStop);
          if (survivors.length > 0) {
            throw new ScoutCliError(
              `Failed to stop ${menuLabel(kind)} before restart; still running (pid ${survivors.join(", ")}).`,
            );
          }
        }
        const opened = deps.openBundle(resolvedTarget.helperPath, context.env);
        if (!opened.ok) {
          const detail = opened.stderr || opened.stdout || `Failed to open ${resolvedTarget.helperPath}.`;
          throw new ScoutCliError(detail);
        }
        break;
      }
      case "quit": {
        const toStop = [...before.ours, ...before.ourWorkers];
        if (toStop.length > 0) {
          const { survivors } = await deps.stopPids(toStop);
          if (survivors.length > 0) {
            throw new ScoutCliError(
              `Failed to stop ${menuLabel(kind)}; still running (pid ${survivors.join(", ")}).`,
            );
          }
        }
        break;
      }
      case "status":
      default:
        break;
    }
  }

  const after = resolvedTarget && (command.action === "launch" || command.action === "restart") && !alreadyRunning
    ? await waitForMenuSnapshot(deps.readProcesses, resolvedTarget, {
        sleep: deps.sleep,
        attempts: deps.launchPollAttempts,
        intervalMs: deps.launchPollIntervalMs,
      })
    : classifyMenuProcesses(deps.readProcesses(), resolvedTarget);

  if (command.action === "quit" && resolvedTarget && (after.ours.length > 0 || after.ourWorkers.length > 0)) {
    const remaining = [...after.ours, ...after.ourWorkers];
    throw new ScoutCliError(
      `Failed to stop ${menuLabel(kind)}; still running (pid ${remaining.join(", ")}).`,
    );
  }

  const running = resolvedTarget ? after.ours.length > 0 : after.others.length > 0;
  const installed = Boolean(resolvedTarget);
  const warnings: string[] = [];
  if (resolvedTarget?.kind === "retired-menu") {
    warnings.push("Using retired ScoutMenu.app; install Scout Desktop (`scout desktop install`) for Scout Desk.");
  }
  if ((command.action === "launch" || command.action === "restart") && resolvedTarget && !running) {
    warnings.push(`${menuLabel(kind)} was opened, but no matching process was observed yet.`);
  }
  for (const other of after.others) {
    warnings.push(`Another ${menuLabel(kind)} process is running (pid ${other.pid}): ${other.executable}`);
  }
  for (const stray of after.retired) {
    warnings.push(`Retired ScoutMenu process is running (pid ${stray.pid}): ${stray.executable}`);
  }

  return {
    action: command.action,
    kind,
    mode,
    bundleId,
    bundlePath: appBundlePath,
    helperPath,
    installed,
    running,
    ...(after.ours.length > 0 ? { pids: after.ours } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
    message: installed
      ? renderActionMessage(command.action, kind, alreadyRunning)
      : kind === "desk"
        ? "Scout Desk is not installed."
        : "ScoutMenu.app is not installed in /Applications.",
  };
}

export async function runMenuCommand(
  context: ScoutCommandContext,
  args: string[],
  dependencies: ScoutMenuDependencies = {},
): Promise<void> {
  if (args.some((arg) => HELP_FLAGS.has(arg))) {
    context.output.writeText(renderMenuCommandHelp());
    return;
  }

  const platform = dependencies.platform ?? process.platform;
  if (platform !== "darwin") {
    throw new ScoutCliError("scout menu is only supported on macOS.");
  }

  const command = parseMenuCommand(args);
  const ensureTelemetry = dependencies.ensureTelemetry ?? ensureMenuProviderTelemetry;
  await ensureTelemetry(context, command.action);

  const readProcesses = dependencies.readProcesses ?? readProcessTable;
  const stopPids = dependencies.stopPids ?? terminateProcesses;
  const openBundle = dependencies.openBundle ?? ((helperPath: string, env: NodeJS.ProcessEnv) =>
    runProcess("open", ["-g", helperPath], { env, allowFailure: true }));
  const resolveInstalled = dependencies.resolveInstalled ?? ((opts) => resolveInstalledMenuTarget(opts));
  const resolveRepo = dependencies.resolveRepo ?? ((dir, opts) => resolveRepoMenuTarget(dir, opts));
  const findDeskBuildScript = dependencies.findDeskBuildScript ?? ((dir, env) => findRepoDeskBuildScript(dir, existsSync, env));
  const verifyBuiltDesk = dependencies.verifyBuiltDesk ?? ((root, env) => verifyBuiltStandaloneDeskBundle(root, env));
  const findLegacyRepoHelper = dependencies.findLegacyRepoHelper ?? ((dir, env) => findRepoLegacyMenuHelper(dir, existsSync, env));
  const runBuild = dependencies.runBuild ?? ((cmd, cmdArgs, opts) => {
    runProcess(cmd, cmdArgs, opts);
  });
  const sleep = dependencies.sleep ?? ((ms: number) => new Promise((done) => setTimeout(done, ms)));
  const launchPollAttempts = dependencies.launchPollAttempts ?? (dependencies.readProcesses ? 2 : 12);
  const launchPollIntervalMs = dependencies.launchPollIntervalMs ?? (dependencies.readProcesses ? 0 : 150);

  const cwd = defaultScoutContextDirectory(context);

  if (command.action === "build") {
    if (!command.legacy) {
      const buildScript = findDeskBuildScript(cwd, context.env);
      if (buildScript) {
        const buildRepoRoot = resolve(dirname(buildScript), "..", "..", "..", "..");
        runBuild("bash", [buildScript, ...command.passthroughArgs], {
          cwd: dirname(buildScript),
          env: context.env,
        });
        const builtTarget = verifyBuiltDesk(buildRepoRoot, context.env);
        if (!builtTarget) {
          const expectedOutDir = context.env.DESK_OUT?.trim()
            ? resolve(context.env.DESK_OUT.trim())
            : join(buildRepoRoot, "apps", "companion", "app", "dist");
          throw new ScoutCliError(
            `Scout Desk build finished, but no valid Desk bundle (with Contents/MacOS/${SCOUT_DESK_EXECUTABLE_NAME} and bundle id ${SCOUT_DESK_BUNDLE_ID}) was found under ${expectedOutDir}.`,
          );
        }
        context.output.writeValue({
          action: "build" as const,
          kind: "desk" as const,
          mode: "repo-build" as const,
          bundleId: SCOUT_DESK_BUNDLE_ID,
          bundlePath: builtTarget.appBundlePath,
          helperPath: builtTarget.helperPath,
          installed: true,
          running: classifyMenuProcesses(readProcesses(), builtTarget).ours.length > 0,
          message: renderActionMessage("build", "desk"),
        }, renderMenuResult);
        return;
      }
      throw new ScoutCliError(
        "scout menu build requires an app checkout (apps/companion/app/scripts/build-desk.sh not found; set OPENSCOUT_APP_REPO_DIR if running outside the checkout).",
      );
    }
    const legacyHelper = findLegacyRepoHelper(cwd, context.env);
    if (!legacyHelper) {
      throw new ScoutCliError("scout menu build --legacy requires an app checkout.");
    }
    const result = await runWithLegacyRepoHelper(context, legacyHelper, command, {
      readProcesses,
      stopPids,
      runBuild,
    });
    context.output.writeValue(result, renderMenuResult);
    return;
  }

  if (command.action === "dmg") {
    const legacyHelper = findLegacyRepoHelper(cwd, context.env);
    if (command.legacy && legacyHelper) {
      const result = await runWithLegacyRepoHelper(context, legacyHelper, command, {
        readProcesses,
        stopPids,
        runBuild,
      });
      context.output.writeValue(result, renderMenuResult);
      return;
    }
    const result = await runWithResolvedTarget(context, command, null, {
      readProcesses,
      stopPids,
      openBundle,
      sleep,
      launchPollAttempts,
      launchPollIntervalMs,
    });
    context.output.writeValue(result, renderMenuResult);
    return;
  }

  const installedTarget = resolveInstalled({ env: context.env, legacy: command.legacy });
  const repoTarget = installedTarget ? null : resolveRepo(cwd, { env: context.env, legacy: command.legacy });
  const resolvedTarget = installedTarget ?? repoTarget;

  if (!resolvedTarget && command.legacy) {
    const legacyHelper = findLegacyRepoHelper(cwd, context.env);
    if (legacyHelper) {
      const result = await runWithLegacyRepoHelper(context, legacyHelper, command, {
        readProcesses,
        stopPids,
        runBuild,
      });
      context.output.writeValue(result, renderMenuResult);
      return;
    }
  }

  const result = await runWithResolvedTarget(context, command, resolvedTarget, {
    readProcesses,
    stopPids,
    openBundle,
    sleep,
    launchPollAttempts,
    launchPollIntervalMs,
  });
  context.output.writeValue(result, renderMenuResult);
}
