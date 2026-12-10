import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ensureProviderTelemetryBootstrap } from "@openscout/runtime";
import { readProcessTable, terminateProcesses } from "../app-lifecycle.ts";
import type { ScoutCommandContext } from "../context.ts";
import { defaultScoutContextDirectory } from "../context.ts";
import { ScoutCliError } from "../errors.ts";

export type ScoutMenuAction = "launch" | "restart" | "quit" | "status" | "build" | "dmg";

type ScoutMenuCommand = {
  action: ScoutMenuAction;
  passthroughArgs: string[];
};

export type ResolvedInstalledMenuTarget = {
  appBundlePath: string;
  helperPath: string;
  bundleId: string;
  processName: string;
};

type ScoutMenuResult = {
  action: ScoutMenuAction;
  mode: "repo-helper" | "installed-app";
  bundleId: string;
  bundlePath: string | null;
  helperPath: string | null;
  installed: boolean;
  running: boolean;
  warnings?: string[];
  message: string;
};

const MENU_BUNDLE_ID = "app.openscout.scout.menu";
const MENU_BUNDLE_NAME = "ScoutMenu.app";
const MENU_PROCESS_NAME = "ScoutMenu";
const APP_BUNDLE_NAME = "Scout.app";
/** Shipped as this through 0.2.105; still on machines that installed one. */
const LEGACY_APP_BUNDLE_NAMES = ["OpenScout.app"] as const;
const EMBEDDED_MENU_RELATIVE_PATH = join("Contents", "Library", "LoginItems", MENU_BUNDLE_NAME);
const HELP_FLAGS = new Set(["help", "--help", "-h"]);

function standardStandaloneMenuPaths(home: string = homedir()): string[] {
  return [
    join("/Applications", MENU_BUNDLE_NAME),
    join(home, "Applications", MENU_BUNDLE_NAME),
  ];
}

function standardAppBundlePaths(home: string = homedir()): string[] {
  return [APP_BUNDLE_NAME, ...LEGACY_APP_BUNDLE_NAMES].flatMap(
    (name) => [join("/Applications", name), join(home, "Applications", name)],
  );
}

/** Reject backup, archive, Trash, DMG, or temp copies so LaunchServices/Spotlight never revive a stale app. */
export function isDisallowedMenuBundlePath(bundlePath: string): boolean {
  const normalized = resolve(bundlePath);
  if (normalized.startsWith("/Volumes/") || normalized.startsWith("/tmp/") || normalized.startsWith("/private/tmp/")) {
    return true;
  }
  if (normalized.includes("/AppTranslocation/") || normalized.includes("/.Trash/")) {
    return true;
  }
  return /(?:^|\/)(?:scout-backup[^/]*|backups?|archives?)(?:\/|$)/iu.test(normalized);
}

/**
 * Resolve the installed native Swift `ScoutMenu.app` bundle:
 * 1. Explicit `OPENSCOUT_MENU_BUNDLE_PATH` (if not in a backup/disallowed folder)
 * 2. Standalone `/Applications/ScoutMenu.app` or `~/Applications/ScoutMenu.app`
 * 3. Embedded `Contents/Library/LoginItems/ScoutMenu.app` inside installed `/Applications/Scout.app`
 *    (or `OPENSCOUT_SCOUT_APP_PATH` / `~/Applications/Scout.app` / `OpenScout.app`)
 * Never falls back to Spotlight searches that can pick up backup/archive folders.
 */
export function resolveInstalledMenuTarget(options: {
  env?: NodeJS.ProcessEnv;
  home?: string;
  exists?: (path: string) => boolean;
} = {}): ResolvedInstalledMenuTarget | null {
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;

  const explicitHelper = env.OPENSCOUT_MENU_BUNDLE_PATH?.trim();
  if (explicitHelper && !isDisallowedMenuBundlePath(explicitHelper) && exists(explicitHelper)) {
    const resolvedHelper = resolve(explicitHelper);
    return {
      appBundlePath: resolvedHelper,
      helperPath: resolvedHelper,
      bundleId: MENU_BUNDLE_ID,
      processName: MENU_PROCESS_NAME,
    };
  }

  for (const standalonePath of standardStandaloneMenuPaths(options.home)) {
    if (isDisallowedMenuBundlePath(standalonePath) || !exists(standalonePath)) continue;
    return {
      appBundlePath: standalonePath,
      helperPath: standalonePath,
      bundleId: MENU_BUNDLE_ID,
      processName: MENU_PROCESS_NAME,
    };
  }

  const explicitApp = env.OPENSCOUT_SCOUT_APP_PATH?.trim();
  const appCandidates = [
    ...(explicitApp ? [resolve(explicitApp)] : []),
    ...standardAppBundlePaths(options.home),
  ];

  for (const appBundlePath of appCandidates) {
    if (isDisallowedMenuBundlePath(appBundlePath) || !exists(appBundlePath)) continue;
    const embeddedMenuPath = join(appBundlePath, EMBEDDED_MENU_RELATIVE_PATH);
    if (exists(embeddedMenuPath)) {
      return {
        appBundlePath,
        helperPath: embeddedMenuPath,
        bundleId: MENU_BUNDLE_ID,
        processName: MENU_PROCESS_NAME,
      };
    }
  }

  return null;
}

export function renderMenuCommandHelp(): string {
  return [
    "scout menu — macOS menu bar app",
    "",
    "Usage:",
    "  scout menu",
    "  scout menu launch",
    "  scout menu status",
    "  scout menu restart",
    "  scout menu quit",
    "  scout menu build",
    "  scout menu dmg",
    "",
    "Aliases:",
    "  launch = open = start",
    "  quit   = stop",
    "",
    "Behavior:",
    "  On macOS, `scout menu` loads the menu bar app from the installed Scout.app",
    "  (the menu ships as an embedded helper). If Scout.app is not installed, a",
    "  repo checkout can fall back to `apps/macos/bin/openscout-menu.ts` for local",
    "  development. `scout menu build` and `scout menu dmg` always require a checkout.",
    "",
    "Examples:",
    "  scout menu",
    "  scout menu status",
    "  scout menu restart",
    "  scout menu build --version 0.2.16",
  ].join("\n");
}

export function parseMenuCommand(args: string[]): ScoutMenuCommand {
  const [first, ...rest] = args;
  if (!first) {
    return { action: "launch", passthroughArgs: [] };
  }

  if (first.startsWith("-")) {
    return { action: "launch", passthroughArgs: args };
  }

  switch (first) {
    case "launch":
    case "open":
    case "start":
      return { action: "launch", passthroughArgs: rest };
    case "restart":
      return { action: "restart", passthroughArgs: rest };
    case "quit":
    case "stop":
      return { action: "quit", passthroughArgs: rest };
    case "status":
      return { action: "status", passthroughArgs: rest };
    case "build":
      return { action: "build", passthroughArgs: rest };
    case "dmg":
      return { action: "dmg", passthroughArgs: rest };
    default:
      throw new ScoutCliError(`unknown subcommand: ${first} (try: scout menu)`);
  }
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

function findRepoMenuHelper(startDirectory: string): string | null {
  let current = resolve(startDirectory);

  while (true) {
    const candidate = join(current, "apps", "macos", "bin", "openscout-menu.ts");
    if (existsSync(candidate)) {
      return candidate;
    }

    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }

  const sourceRelativeCandidate = fileURLToPath(new URL("../../../../macos/bin/openscout-menu.ts", import.meta.url).toString());
  return existsSync(sourceRelativeCandidate) ? sourceRelativeCandidate : null;
}

/**
 * The helper a checkout actually runs is the one embedded in `Scout.app`, not
 * the standalone `dist/ScoutMenu.app`. They share a bundle identifier and
 * diverge freely — the standalone was nine days stale when this was written —
 * so pointing liveness checks at the standalone reported "not running" while the
 * embedded helper sat in the menu bar, and `launch` then started a second one.
 *
 * The standalone bundle is no longer a lifecycle target. `macos:build` may still
 * produce it, but nothing here starts, stops, or counts it.
 */
function resolveRepoBundlePath(helperPath: string): string {
  return resolve(dirname(helperPath), "..", "dist", "Scout.app", EMBEDDED_MENU_RELATIVE_PATH);
}

/**
 * Menu processes launched from `helperBundlePath`, and everything else wearing
 * the same name.
 *
 * `pgrep -x ScoutMenu` cannot tell these apart, and `pkill -x ScoutMenu` used to
 * kill both — including a helper belonging to another checkout. The repo builds
 * two ScoutMenu bundles (a standalone `dist/ScoutMenu.app` and the copy embedded
 * in Scout.app) that share a bundle identifier, so "is the menu running" is only
 * a meaningful question once you say *which* menu.
 */
function menuProcesses(
  helperBundlePath: string | null,
): { ours: number[]; others: Array<{ pid: number; executable: string }> } {
  const expected = helperBundlePath
    ? join(helperBundlePath, "Contents", "MacOS", MENU_PROCESS_NAME)
    : null;
  const ours: number[] = [];
  const others: Array<{ pid: number; executable: string }> = [];

  for (const record of readProcessTable()) {
    if (record.command !== MENU_PROCESS_NAME && !record.executable.endsWith(`/${MENU_PROCESS_NAME}`)) continue;
    if (expected && record.executable === expected) ours.push(record.pid);
    else others.push({ pid: record.pid, executable: record.executable });
  }

  return { ours, others };
}

function isMenuRunning(helperBundlePath: string | null): boolean {
  const { ours, others } = menuProcesses(helperBundlePath);
  return helperBundlePath ? ours.length > 0 : others.length > 0;
}

/** Stops only the helper we own, and waits to confirm it actually exited. */
async function stopRunningMenu(helperBundlePath: string | null): Promise<boolean> {
  const { ours, others } = menuProcesses(helperBundlePath);
  const targets = helperBundlePath ? ours : others.map((entry) => entry.pid);
  if (targets.length === 0) return true;
  const { survivors } = await terminateProcesses(targets);
  return survivors.length === 0;
}

function openInstalledMenuApp(helperPath: string | null, env: NodeJS.ProcessEnv): void {
  if (!helperPath) {
    throw new ScoutCliError(
      "ScoutMenu.app is not installed in /Applications. Install ScoutMenu.app (e.g. `bun run menu:install` from scout-apps) or run `scout menu` from a checkout.",
    );
  }

  // Open the exact ScoutMenu.app bundle path directly — never `open -b <bundleId>`,
  // which lets LaunchServices revive a stale backup or archive copy on disk.
  const result = runProcess("open", ["-g", helperPath], { env, allowFailure: true });
  if (result.ok) {
    return;
  }
  const detail = result.stderr || result.stdout || `Failed to open ${helperPath}.`;
  throw new ScoutCliError(
    `${detail} Install ScoutMenu.app to /Applications or run from a checkout to build it.`,
  );
}

function renderMenuResult(result: ScoutMenuResult): string {
  if (result.action === "status") {
    const lines = [
      `Installed: ${result.installed ? "yes" : "no"}`,
      `Running: ${result.running ? "yes" : "no"}`,
    ];
    if (result.bundlePath) {
      lines.splice(1, 0, `Bundle: ${result.bundlePath}`);
    }
    if (result.helperPath) {
      lines.push(`Helper: ${result.helperPath}`);
    }
    for (const warning of result.warnings ?? []) {
      lines.push(`Warning: ${warning}`);
    }
    if (!result.installed) {
      lines.push("Run `scout install` to download the macOS app.");
    }
    return lines.join("\n");
  }

  const lines = [result.message];
  if (result.bundlePath) {
    lines.push(`Bundle: ${result.bundlePath}`);
  }
  if (result.helperPath) {
    lines.push(`Helper: ${result.helperPath}`);
  }
  for (const warning of result.warnings ?? []) {
    lines.push(`Warning: ${warning}`);
  }
  return lines.join("\n");
}

function renderActionMessage(action: ScoutMenuAction): string {
  switch (action) {
    case "build":
      return "Built the OpenScout menu app bundle.";
    case "dmg":
      return "Built the OpenScout menu app DMG.";
    case "restart":
      return "Restarted the OpenScout menu app.";
    case "quit":
      return "Stopped the OpenScout menu app.";
    case "status":
      return "Checked the OpenScout menu app status.";
    case "launch":
    default:
      return "Opened the OpenScout menu app.";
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

async function runWithRepoHelper(
  context: ScoutCommandContext,
  helperPath: string,
  command: ScoutMenuCommand,
): Promise<ScoutMenuResult> {
  const bundlePath = resolveRepoBundlePath(helperPath);

  // `quit` and `restart` are handled here rather than delegated, because
  // `openscout-menu.ts` stops the helper with `pkill -x ScoutMenu` — a
  // name-matched kill that reaches into every other checkout on the machine.
  // That is the exact behaviour this command exists to replace, and leaving the
  // repo branch delegating meant it survived in the one case (a dev checkout)
  // where two helpers are most likely to be running.
  if (command.action === "quit" || command.action === "restart") {
    await stopRunningMenu(bundlePath);
  }
  if (command.action !== "quit") {
    runProcess(process.execPath, [helperPath, command.action, ...command.passthroughArgs], {
      cwd: defaultScoutContextDirectory(context),
      env: context.env,
    });
  }

  const running = command.action === "quit" ? false : isMenuRunning(bundlePath);
  const installed = existsSync(bundlePath) || running;

  return {
    action: command.action,
    mode: "repo-helper",
    bundleId: MENU_BUNDLE_ID,
    bundlePath,
    helperPath,
    installed,
    running,
    message: renderActionMessage(command.action),
  };
}

async function runWithInstalledApp(
  context: ScoutCommandContext,
  command: ScoutMenuCommand,
  resolvedTarget: ResolvedInstalledMenuTarget | null,
): Promise<ScoutMenuResult> {
  if (command.action === "build" || command.action === "dmg") {
    throw new ScoutCliError(
      `scout menu ${command.action} requires an OpenScout repo checkout. Run from the repo root or use bun run macos:${command.action}.`,
    );
  }

  const appBundlePath = resolvedTarget?.appBundlePath ?? null;
  const helperPath = resolvedTarget?.helperPath ?? null;
  const bundleId = resolvedTarget?.bundleId ?? MENU_BUNDLE_ID;

  if (!helperPath && command.action !== "status") {
    throw new ScoutCliError(
      "ScoutMenu.app is not installed in /Applications. Install ScoutMenu.app or run from a checkout to build it.",
    );
  }

  switch (command.action) {
    case "launch":
      if (!isMenuRunning(helperPath)) {
        openInstalledMenuApp(helperPath, context.env);
      }
      break;
    case "restart":
      await stopRunningMenu(helperPath);
      openInstalledMenuApp(helperPath, context.env);
      break;
    case "quit":
      await stopRunningMenu(helperPath);
      break;
    case "status":
      break;
    default:
      break;
  }

  const { ours, others } = menuProcesses(helperPath);
  const running = command.action === "quit" ? false : (helperPath ? ours.length > 0 : others.length > 0);
  const installed = Boolean(helperPath);
  const warnings: string[] = [];
  for (const other of others) {
    warnings.push(`Another ScoutMenu process is running (pid ${other.pid}): ${other.executable}`);
  }

  return {
    action: command.action,
    mode: "installed-app",
    bundleId,
    bundlePath: appBundlePath,
    helperPath,
    installed,
    running,
    ...(warnings.length > 0 ? { warnings } : {}),
    message: installed
      ? renderActionMessage(command.action)
      : "ScoutMenu.app is not installed in /Applications.",
  };
}

export async function runMenuCommand(context: ScoutCommandContext, args: string[]): Promise<void> {
  if (HELP_FLAGS.has(args[0] ?? "")) {
    context.output.writeText(renderMenuCommandHelp());
    return;
  }

  if (process.platform !== "darwin") {
    throw new ScoutCliError("scout menu is only supported on macOS.");
  }

  const command = parseMenuCommand(args);
  await ensureMenuProviderTelemetry(context, command.action);
  const installedTarget = resolveInstalledMenuTarget({ env: context.env });
  const repoHelperPath = findRepoMenuHelper(defaultScoutContextDirectory(context));
  const preferRepoHelper = command.action === "build" || command.action === "dmg";
  const result = preferRepoHelper && repoHelperPath
    ? await runWithRepoHelper(context, repoHelperPath, command)
    : installedTarget
      ? await runWithInstalledApp(context, command, installedTarget)
      : repoHelperPath
        ? await runWithRepoHelper(context, repoHelperPath, command)
        : await runWithInstalledApp(context, command, null);

  context.output.writeValue(result, renderMenuResult);
}
