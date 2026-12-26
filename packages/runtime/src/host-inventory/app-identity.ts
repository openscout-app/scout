/**
 * The Scout Mac app's identity: one place that says what Scout's bundles are,
 * where they live, which helpers they carry, where their releases are
 * published, and which older artifacts are retired.
 *
 * `scout desktop install`, `scout desktop update`, `scout uninstall`, and
 * `scout desktop status|start|stop` read this module, and host inventory builds
 * on it. A bundle counts as Scout's only by its `CFBundleIdentifier`; a bundle
 * name alone never decides ownership, because anything can be named
 * `Scout.app`.
 */

import { basename, join } from "node:path";

// --- Scout Desktop ----------------------------------------------------------

/** Scout Desktop (Electron). This is the Scout Mac app. Not user-configurable. */
export const SCOUT_DESKTOP_BUNDLE_ID = "app.openscout.desktop";
/** The bundle name Scout Desktop installs under. */
export const SCOUT_DESKTOP_APP_NAME = "Scout.app";
/** Earlier filename of the same bundle; recognized by bundle id, retired after install. */
export const SCOUT_DESKTOP_LEGACY_APP_NAME = "Scout Desktop.app";
/** Every bundle name Scout Desktop has shipped under, canonical first. */
export const SCOUT_DESKTOP_APP_NAMES = [SCOUT_DESKTOP_APP_NAME, SCOUT_DESKTOP_LEGACY_APP_NAME] as const;
export const SCOUT_APPLICATIONS_DIRECTORY = "/Applications";
export const DEFAULT_SCOUT_DESKTOP_APP_PATH = join(SCOUT_APPLICATIONS_DIRECTORY, SCOUT_DESKTOP_APP_NAME);
/** `CFBundleExecutable` of Scout Desktop: `Scout.app/Contents/MacOS/Scout`. */
export const SCOUT_DESKTOP_EXECUTABLE_NAME = "Scout";

/** Login-item helpers ride inside the app bundle here. */
export const SCOUT_LOGIN_ITEMS_RELATIVE = join("Contents", "Library", "LoginItems");

/** Scout Desk: the menu bar helper that Scout Desktop carries. */
export const SCOUT_DESK_BUNDLE_ID = "app.openscout.desk";
export const SCOUT_DESK_HELPER_NAME = "ScoutDesk.app";
/** Helper names Scout Desk has shipped under, canonical first. */
export const SCOUT_DESK_HELPER_NAMES = [SCOUT_DESK_HELPER_NAME, "Scout Desk.app", "ScoutCompanion.app"] as const;
export const SCOUT_DESK_EXECUTABLE_NAME = "scout-desk";

/** Scout Computer: the computer-use helper that Scout Desktop carries. */
export const SCOUT_COMPUTER_BUNDLE_ID = "app.openscout.scout.computer";
/** The launch agent that runs Scout Computer's agent on demand. */
export const SCOUT_COMPUTER_LAUNCHD_LABEL = "app.openscout.scout.computer";
export const SCOUT_COMPUTER_HELPER_NAME = "ScoutComputer.app";
export const SCOUT_COMPUTER_EXECUTABLE_NAME = "ScoutComputer";
/** Scout Computer's nested agent, relative to ScoutComputer.app. */
export const SCOUT_COMPUTER_AGENT_RELATIVE = join("Contents", "Helpers", "ScoutComputerAgent.app");
export const SCOUT_COMPUTER_AGENT_EXECUTABLE_NAME = "ScoutComputerAgent";

export type ScoutDesktopHelperPaths = {
  loginItems: string;
  /** The canonical Scout Desk helper path. */
  desk: string;
  /** Every Scout Desk helper path this bundle may carry, canonical first. */
  deskCandidates: string[];
  deskExecutables: string[];
  computer: string;
  computerExecutable: string;
  computerAgent: string;
  computerAgentExecutable: string;
};

/** The helpers inside one Scout Desktop bundle. Paths only; nothing is read. */
export function scoutDesktopHelperPaths(appPath: string): ScoutDesktopHelperPaths {
  const loginItems = join(appPath, SCOUT_LOGIN_ITEMS_RELATIVE);
  const deskCandidates = SCOUT_DESK_HELPER_NAMES.map((name) => join(loginItems, name));
  const computer = join(loginItems, SCOUT_COMPUTER_HELPER_NAME);
  const computerAgent = join(computer, SCOUT_COMPUTER_AGENT_RELATIVE);
  return {
    loginItems,
    desk: deskCandidates[0]!,
    deskCandidates,
    deskExecutables: deskCandidates.map((path) => join(path, "Contents", "MacOS", SCOUT_DESK_EXECUTABLE_NAME)),
    computer,
    computerExecutable: join(computer, "Contents", "MacOS", SCOUT_COMPUTER_EXECUTABLE_NAME),
    computerAgent,
    computerAgentExecutable: join(computerAgent, "Contents", "MacOS", SCOUT_COMPUTER_AGENT_EXECUTABLE_NAME),
  };
}

/** Where a Scout Desktop bundle can be installed, canonical first. */
export function scoutDesktopInstallCandidates(home?: string): string[] {
  const roots = [SCOUT_APPLICATIONS_DIRECTORY, ...(home ? [join(home, "Applications")] : [])];
  return roots.flatMap((root) => SCOUT_DESKTOP_APP_NAMES.map((name) => join(root, name)));
}

// --- Release feed -----------------------------------------------------------

/** The canonical Scout Desktop release feed: `{ version, url, sha256? }`. */
export const SCOUT_DESKTOP_RELEASE_FEED_URL = "https://openscout.app/desktop-release.json";
/** The only download origin the feed may name. */
export const SCOUT_DESKTOP_RELEASE_DOWNLOAD_PREFIX = "https://github.com/openscout-app/scout/releases/download/";

export type ScoutDesktopRelease = {
  /** Bare version, e.g. `0.9.2`. */
  version: string;
  /** The DMG URL, under SCOUT_DESKTOP_RELEASE_DOWNLOAD_PREFIX. */
  url: string;
  /** The release tag the URL names, e.g. `v0.9.2`. */
  tag: string;
  /** The DMG file name. */
  assetName: string;
  /** Lowercase hex SHA-256 of the DMG, when the feed publishes one. */
  sha256: string | null;
};

const FEED_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,40})?$/;
const FEED_TAG = /^[0-9A-Za-z][0-9A-Za-z._-]{0,79}$/;
const FEED_ASSET = /^[0-9A-Za-z][0-9A-Za-z._-]{0,199}\.dmg$/;
const FEED_SHA256 = /^[0-9a-f]{64}$/;

/**
 * The feed's release, or null when it is not one Scout may install.
 *
 * The URL must be exactly `<prefix><tag>/<name>.dmg`: no query, no fragment,
 * no extra path segments, no traversal. A sha256 that is present but malformed
 * rejects the feed rather than being dropped, so a damaged feed cannot quietly
 * downgrade verification.
 */
export function parseScoutDesktopRelease(raw: unknown): ScoutDesktopRelease | null {
  let parsed: unknown = raw;
  if (typeof raw === "string") {
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const version = typeof record.version === "string" ? record.version.trim().replace(/^v/, "") : "";
  const url = typeof record.url === "string" ? record.url.trim() : "";
  if (!FEED_VERSION.test(version)) return null;
  if (!url.startsWith(SCOUT_DESKTOP_RELEASE_DOWNLOAD_PREFIX) || !url.endsWith(".dmg")) return null;
  const parts = url.slice(SCOUT_DESKTOP_RELEASE_DOWNLOAD_PREFIX.length).split("/");
  if (parts.length !== 2) return null;
  const [tag, assetName] = parts as [string, string];
  if (!FEED_TAG.test(tag) || !FEED_ASSET.test(assetName) || tag.includes("..") || assetName.includes("..")) return null;
  let sha256: string | null = null;
  if (record.sha256 !== undefined && record.sha256 !== null) {
    if (typeof record.sha256 !== "string") return null;
    const value = record.sha256.trim().toLowerCase();
    if (!FEED_SHA256.test(value)) return null;
    sha256 = value;
  }
  return { version, url, tag, assetName, sha256 };
}

// --- Retired artifacts ------------------------------------------------------

/** The Swift Scout.app (and OpenScout.app before it). Retired. */
export const RETIRED_SCOUT_SWIFT_APP_BUNDLE_ID = "app.openscout.scout";
/** The Swift menu bar app, ScoutMenu.app. Retired. */
export const RETIRED_SCOUT_MENU_BUNDLE_ID = "app.openscout.scout.menu";
export const RETIRED_SCOUT_BUNDLE_IDS = [RETIRED_SCOUT_SWIFT_APP_BUNDLE_ID, RETIRED_SCOUT_MENU_BUNDLE_ID] as const;
/** The Swift app's name before the rename to Scout.app. */
export const RETIRED_SCOUT_SWIFT_APP_NAME = "OpenScout.app";
export const RETIRED_SCOUT_MENU_APP_NAME = "ScoutMenu.app";
/** Bundle names that only retired Scout products used. */
export const RETIRED_SCOUT_APP_NAMES = [RETIRED_SCOUT_SWIFT_APP_NAME, RETIRED_SCOUT_MENU_APP_NAME] as const;
/** The menu helper the Swift Scout.app embedded. */
export const RETIRED_SCOUT_MENU_HELPER_RELATIVE = join(SCOUT_LOGIN_ITEMS_RELATIVE, RETIRED_SCOUT_MENU_APP_NAME);
export const RETIRED_SCOUT_MENU_EXECUTABLE_NAME = "ScoutMenu";
/** Launch agent label prefixes of retired Scout services. */
export const RETIRED_SCOUT_LAUNCHD_PREFIXES = ["dev.openscout"] as const;

export function isRetiredScoutLaunchdLabel(label: string): boolean {
  return RETIRED_SCOUT_LAUNCHD_PREFIXES.some((prefix) => label === prefix || label.startsWith(`${prefix}.`));
}

// --- Classification ---------------------------------------------------------

export type ScoutBundleKind =
  | "desktop"
  | "desk-helper"
  | "computer-helper"
  | "retired-swift-app"
  | "retired-menu"
  | "foreign";

/** What a bundle is, from its CFBundleIdentifier alone. Null or unknown is foreign. */
export function classifyScoutBundleId(bundleId: string | null | undefined): ScoutBundleKind {
  switch (bundleId?.trim()) {
    case SCOUT_DESKTOP_BUNDLE_ID: return "desktop";
    case SCOUT_DESK_BUNDLE_ID: return "desk-helper";
    case SCOUT_COMPUTER_BUNDLE_ID: return "computer-helper";
    case RETIRED_SCOUT_SWIFT_APP_BUNDLE_ID: return "retired-swift-app";
    case RETIRED_SCOUT_MENU_BUNDLE_ID: return "retired-menu";
    default: return "foreign";
  }
}

export type ScoutBundleClassification = {
  kind: ScoutBundleKind;
  /** A retired Scout product: removable by uninstall, replaceable by Scout Desktop. */
  retired: boolean;
  /** Scout Desktop under its earlier `Scout Desktop.app` filename. */
  legacyFilename: boolean;
};

/** A bundle found on disk: what it is, by bundle id, and whether its name is a retired one. */
export function classifyScoutBundle(input: { path: string; bundleId: string | null | undefined }): ScoutBundleClassification {
  const kind = classifyScoutBundleId(input.bundleId);
  return {
    kind,
    retired: kind === "retired-swift-app" || kind === "retired-menu",
    legacyFilename: kind === "desktop" && basename(input.path) === SCOUT_DESKTOP_LEGACY_APP_NAME,
  };
}

/** A top-level Scout app bundle that uninstall may remove: Scout Desktop or a retired Scout app. */
export function isRemovableScoutAppBundleId(bundleId: string | null | undefined): boolean {
  const kind = classifyScoutBundleId(bundleId);
  return kind === "desktop" || kind === "retired-swift-app" || kind === "retired-menu";
}

/** Top-level bundle paths uninstall checks, by name. Each is still verified by bundle id. */
export function scoutAppUninstallCandidates(home: string): string[] {
  const names = [...SCOUT_DESKTOP_APP_NAMES, ...RETIRED_SCOUT_APP_NAMES];
  return [SCOUT_APPLICATIONS_DIRECTORY, join(home, "Applications")].flatMap((root) => names.map((name) => join(root, name)));
}

export type ScoutProcessKind =
  | "desktop-helper"
  | "desk"
  | "computer"
  | "computer-agent"
  | "retired-menu";

const HELPER_COMMANDS: Array<[RegExp, ScoutProcessKind]> = [
  [/\/ScoutComputerAgent\.app\/Contents\/MacOS\/ScoutComputerAgent(?:\s|$)/, "computer-agent"],
  [/\/ScoutComputer\.app\/Contents\/MacOS\/ScoutComputer(?:\s|$)/, "computer"],
  [/\/(?:ScoutDesk|Scout Desk|ScoutCompanion)\.app\/Contents\/MacOS\/scout-desk(?:\s|$)/, "desk"],
  [/\/ScoutMenu\.app\/Contents\/MacOS\/ScoutMenu(?:\s|$)/, "retired-menu"],
  [/\.app\/Contents\/Frameworks\/Scout(?: Desktop)? Helper(?: \([^)]*\))?\.app\/Contents\/MacOS\//, "desktop-helper"],
];

const DESK_CHILD_WORKER_FLAG = /\s--fab-(?:mic-worker|hyper-guard)(?:\s|$)/;

/** True when a `scout-desk` process is a child worker subprocess rather than the menu bar app itself. */
export function isScoutDeskChildWorkerCommand(commandLine: string): boolean {
  return DESK_CHILD_WORKER_FLAG.test(commandLine);
}

/**
 * What a running Scout helper process is, from its command line (`ps -o
 * args=`), by bundle layout: a path with spaces in it still matches. Whether it
 * belongs to a particular install is a path question the caller answers. The
 * main app executable is `Scout` in both Scout Desktop and the retired Swift
 * Scout.app, so it is never classified here; it is matched by bundle path.
 */
export function classifyScoutProcessCommand(commandLine: string): ScoutProcessKind | null {
  const head = commandLine.trimStart();
  for (const [pattern, kind] of HELPER_COMMANDS) {
    const match = pattern.exec(head);
    // The helper must be argv[0], not a path in another process's arguments:
    // argv[0] is absolute, and nothing before the match starts a new argument.
    if (match && head.startsWith("/") && !/\s[-/]/.test(head.slice(0, match.index))) return kind;
  }
  const argvZero = head.split(/\s+/)[0] ?? "";
  const named = (name: string) => argvZero === name || argvZero.endsWith(`/${name}`);
  if (named(SCOUT_COMPUTER_AGENT_EXECUTABLE_NAME)) return "computer-agent";
  if (named(SCOUT_COMPUTER_EXECUTABLE_NAME)) return "computer";
  if (named(SCOUT_DESK_EXECUTABLE_NAME)) return "desk";
  if (named(RETIRED_SCOUT_MENU_EXECUTABLE_NAME)) return "retired-menu";
  return null;
}
