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

type ScoutMenuHelperKind = "companion" | "menu";

export type ResolvedInstalledMenuTarget = {
  appBundlePath: string;
  helperPath: string | null;
  helperKind: ScoutMenuHelperKind;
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

const COMPANION_BUNDLE_ID = "app.openscout.desk";
const COMPANION_PROCESS_NAME = "scout-desk";
const EMBEDDED_COMPANION_RELATIVE_PATH = join("Contents", "Library", "LoginItems", "ScoutCompanion.app");
const MENU_BUNDLE_ID = "app.openscout.scout.menu";
const MENU_PROCESS_NAME = "ScoutMenu";
const APP_BUNDLE_NAME = "Scout.app";
/** Shipped under these names across legacy Swift and transitional Electron builds. */
const LEGACY_APP_BUNDLE_NAMES = ["Scout Desktop.app", "OpenScout.app"] as const;
const EMBEDDED_MENU_RELATIVE_PATH = join("Contents", "Library", "LoginItems", "ScoutMenu.app");
const COMPANION_CHILD_WORKER_FLAGS = ["--fab-mic-worker", "--fab-hyper-guard"] as const;
const HELP_FLAGS = new Set(["help", "--help", "-h"]);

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

export function resolveInstalledMenuTarget(options: {
  env?: NodeJS.ProcessEnv;
  home?: string;
  exists?: (path: string) => boolean;
} = {}): ResolvedInstalledMenuTarget | null {
  const env = options.env ?? process.env;
  const exists = options.exists ?? existsSync;
  const explicitHelper = env.OPENSCOUT_MENU_BUNDLE_PATH?.trim();
  if (explicitHelper && !isDisallowedMenuBundlePath(explicitHelper) && exists(explicitHelper)) {
    const isCompanion = explicitHelper.endsWith("ScoutCompanion.app") || explicitHelper.endsWith("Scout Desk.app");
    return {
      appBundlePath: resolve(explicitHelper, "..", "..", "..", ".."),
      helperPath: resolve(explicitHelper),
      helperKind: isCompanion ? "companion" : "menu",
      bundleId: isCompanion ? COMPANION_BUNDLE_ID : MENU_BUNDLE_ID,
      processName: isCompanion ? COMPANION_PROCESS_NAME : MENU_PROCESS_NAME,
    };
  }

  const explicitApp = env.OPENSCOUT_SCOUT_APP_PATH?.trim();
  const candidates = [
    ...(explicitApp ? [resolve(explicitApp)] : []),
    ...standardAppBundlePaths(options.home),
  ];

  let fallbackAppWithoutHelper: string | null = null;
  for (const appBundlePath of candidates) {
    if (isDisallowedMenuBundlePath(appBundlePath) || !exists(appBundlePath)) continue;
    const companionPath = join(appBundlePath, EMBEDDED_COMPANION_RELATIVE_PATH);
    if (exists(companionPath)) {
      return {
        appBundlePath,
        helperPath: companionPath,
        helperKind: "companion",
        bundleId: COMPANION_BUNDLE_ID,
        processName: COMPANION_PROCESS_NAME,
      };
    }
    const legacyMenuPath = join(appBundlePath, EMBEDDED_MENU_RELATIVE_PATH);
    if (exists(legacyMenuPath)) {
      return {
        appBundlePath,
        helperPath: legacyMenuPath,
        helperKind: "menu",
        bundleId: MENU_BUNDLE_ID,
        processName: MENU_PROCESS_NAME,
      };
    }
    fallbackAppWithoutHelper ??= appBundlePath;
  }

  if (fallbackAppWithoutHelper) {
    return {
      appBundlePath: fallbackAppWithoutHelper,
      helperPath: null,
      helperKind: "companion",
      bundleId: COMPANION_BUNDLE_ID,
      processName: COMPANION_PROCESS_NAME,
    };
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
function isHelperChildWorker(commandLine: string): boolean {
  return COMPANION_CHILD_WORKER_FLAGS.some((flag) => commandLine.includes(flag));
}

function menuProcesses(
  helperBundlePath: string | null,
  processName: string = MENU_PROCESS_NAME,
): { ours: number[]; others: Array<{ pid: number; executable: string }> } {
  const expected = helperBundlePath
    ? join(helperBundlePath, "Contents", "MacOS", processName)
    : null;
  const ours: number[] = [];
  const others: Array<{ pid: number; executable: string }> = [];

  for (const record of readProcessTable()) {
    const isLegacyMenu = record.command === MENU_PROCESS_NAME || record.executable.endsWith(`/${MENU_PROCESS_NAME}`);
    const isCompanion = record.command === COMPANION_PROCESS_NAME || record.executable.endsWith(`/${COMPANION_PROCESS_NAME}`);
    if (!isLegacyMenu && !isCompanion) continue;
    if (isCompanion && isHelperChildWorker(record.args)) continue;
    if (expected && record.executable === expected) ours.push(record.pid);
    else others.push({ pid: record.pid, executable: record.executable });
  }

  return { ours, others };
}

function isMenuRunning(helperBundlePath: string | null, processName: string = MENU_PROCESS_NAME): boolean {
  const { ours, others } = menuProcesses(helperBundlePath, processName);
  return helperBundlePath ? ours.length > 0 : others.length > 0;
}

/** Stops only the helper we own, and waits to confirm it actually exited. */
async function stopRunningMenu(helperBundlePath: string | null, processName: string = MENU_PROCESS_NAME): Promise<boolean> {
  const { ours, others } = menuProcesses(helperBundlePath, processName);
  const targets = helperBundlePath ? ours : others.map((entry) => entry.pid);
  if (targets.length === 0) return true;
  const { survivors } = await terminateProcesses(targets);
  return survivors.length === 0;
}

function openInstalledMenuApp(helperPath: string | null, appBundlePath: string | null, env: NodeJS.ProcessEnv): void {
  if (!helperPath) {
    throw new ScoutCliError(
      appBundlePath
        ? `${appBundlePath} does not embed ScoutCompanion.app or ScoutMenu.app. Reinstall the latest Scout.app via \`scout install\`.`
        : "OpenScout is not installed. Run `scout install` to download the macOS app.",
    );
  }

  // Open the exact helper bundle path directly — never `open -b <bundleId>`,
  // which lets LaunchServices revive a stale backup or archive copy on disk.
  const result = runProcess("open", ["-g", helperPath], { env, allowFailure: true });
  if (result.ok) {
    return;
  }
  const detail = result.stderr || result.stdout || `Failed to open ${helperPath}.`;
  throw new ScoutCliError(
    `${detail} Run \`scout install\` to download the OpenScout app, or run from the repo to build it.`,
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
  const bundleId = resolvedTarget?.bundleId ?? COMPANION_BUNDLE_ID;
  const processName = resolvedTarget?.processName ?? COMPANION_PROCESS_NAME;

  if (!appBundlePath && command.action !== "status") {
    throw new ScoutCliError(
      "OpenScout is not installed. Run `scout install` to download the macOS app.",
    );
  }

  switch (command.action) {
    case "launch":
      if (!isMenuRunning(helperPath, processName)) {
        openInstalledMenuApp(helperPath, appBundlePath, context.env);
      }
      break;
    case "restart":
      await stopRunningMenu(helperPath, processName);
      openInstalledMenuApp(helperPath, appBundlePath, context.env);
      break;
    case "quit":
      await stopRunningMenu(helperPath, processName);
      break;
    case "status":
      break;
    default:
      break;
  }

  const { ours, others } = menuProcesses(helperPath, processName);
  const running = command.action === "quit" ? false : (helperPath ? ours.length > 0 : others.length > 0);
  const installed = Boolean(helperPath) || running;
  const warnings: string[] = [];
  if (appBundlePath && !helperPath) {
    warnings.push(`${appBundlePath} has no embedded ScoutCompanion.app or ScoutMenu.app helper.`);
  }
  for (const other of others) {
    warnings.push(`Another menu helper is running (pid ${other.pid}): ${other.executable}`);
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
      : "OpenScout is not installed. Run `scout install` to download the macOS app.",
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
