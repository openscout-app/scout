import { INSTALL_HELP } from "../../../bin/lifecycle-preflight.mjs";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  statSync,
  existsSync as fsExistsSync,
  lstatSync,
  realpathSync,
  mkdirSync as fsMkdirSync,
  mkdtempSync as fsMkdtempSync,
  renameSync as fsRenameSync,
  rmSync as fsRmSync,
  writeFileSync as fsWriteFileSync,
  readFileSync,
} from "node:fs";
import { pipeline } from "node:stream/promises";
import { tmpdir as osTmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  DEFAULT_SCOUT_DESKTOP_APP_PATH as IDENTITY_DEFAULT_SCOUT_DESKTOP_APP_PATH,
  parseScoutDesktopRelease,
  RETIRED_SCOUT_SWIFT_APP_BUNDLE_ID,
  RETIRED_SCOUT_SWIFT_APP_NAME,
  SCOUT_DESKTOP_APP_NAME as IDENTITY_SCOUT_DESKTOP_APP_NAME,
  SCOUT_DESKTOP_BUNDLE_ID as IDENTITY_SCOUT_DESKTOP_BUNDLE_ID,
  SCOUT_DESKTOP_LEGACY_APP_NAME,
  SCOUT_DESKTOP_RELEASE_FEED_URL,
  SCOUT_LOGIN_ITEMS_RELATIVE,
} from "../../lib/host/app-identity.ts";
import { managedAppInstall, recordManagedInstall, type ManagedInstallInput } from "@openscout/runtime/managed-installs";
import type { ScoutCommandContext } from "../context.ts";
import { ScoutCliError } from "../errors.ts";
import { NATIVE_CANDIDATE_SOURCE_REPOSITORIES } from "../../lib/native-source.ts";
import { runInstallAll, type InstallAllDependencies } from "./install-all.ts";

export const OPENSCOUT_RELEASE_OWNER = "openscout-app";
export const OPENSCOUT_RELEASE_REPOSITORY = "scout";
/**
 * The retired Swift Scout.app (`app.openscout.scout`). It is still installable
 * by name (`scout desktop install legacy`, signed local candidates), and it
 * used the same /Applications/Scout.app path that Scout Desktop now owns, so
 * each install refuses to replace a bundle that carries the other's bundle id.
 */
export const OPENSCOUT_APP_NAME = "Scout.app";
/**
 * The Swift app's bundle name before the rename. A CLI this new can still be
 * pointed at one of those releases (`--version v0.2.103`), and a machine that
 * installed one may still have it in /Applications, so it is read, and the old
 * bundle is retired rather than left beside the new one.
 */
export const LEGACY_APP_BUNDLE_NAMES = [RETIRED_SCOUT_SWIFT_APP_NAME] as const;
/** Bundle id of the retired Swift Scout.app. Not user-configurable. */
export const OPENSCOUT_APP_BUNDLE_ID = RETIRED_SCOUT_SWIFT_APP_BUNDLE_ID;
/** Verified Developer ID TeamIdentifier. Not user-configurable. */
export const OPENSCOUT_SIGNING_TEAM_ID = "2U83JFPW66";
export const DEFAULT_OPENSCOUT_APP_PATH = `/Applications/${OPENSCOUT_APP_NAME}`;
/** Scout Desktop, the Scout Mac app. Installs as /Applications/Scout.app. */
export const SCOUT_DESKTOP_APP_NAME = IDENTITY_SCOUT_DESKTOP_APP_NAME;
/** Verified Scout Desktop bundle id. Not user-configurable. */
export const SCOUT_DESKTOP_BUNDLE_ID = IDENTITY_SCOUT_DESKTOP_BUNDLE_ID;
export const DEFAULT_SCOUT_DESKTOP_APP_PATH = IDENTITY_DEFAULT_SCOUT_DESKTOP_APP_PATH;
const GITHUB_ASSET_DIGEST_ALGORITHM = "sha256";
const GITHUB_ASSET_DIGEST_HEX_LENGTH = 64;
const LATEST_DMG_ALIAS = "OpenScout.dmg";

const USER_AGENT = "scout-cli";
const BACKUP_SUFFIX = ".openscout-previous";
const INSTALL_LOCK_SUFFIX = ".openscout-install.lock";
const SHLOCK_PATH = "/usr/bin/shlock";
const STOP_POLL_ATTEMPTS = 50;
const STOP_POLL_MS = 100;
const MENU_PROCESS_EXECUTABLE = "ScoutMenu";
const HELP_FLAGS = new Set(["help", "--help", "-h"]);

export type ScoutAppTargetName = "desktop" | "legacy";

/** One installable app: where it goes, what it must be signed as, which asset carries it. */
export type ScoutAppTarget = {
  name: ScoutAppTargetName;
  /** Product name used in messages. */
  label: string;
  /** Bundle name in the disk image and in /Applications. */
  bundleName: string;
  bundleId: string;
  /** Earlier names of the same bundle: read from a DMG, retired after install. */
  previousBundleNames: readonly string[];
  /** Bundle names accepted inside a mounted DMG, in preference order. */
  mountedBundleNames?: readonly string[];
  /** Release asset names, in preference order. */
  dmgAssetNames: (version: string, arch: string) => string[];
  /**
   * Bundle ids, besides `bundleId`, that a bundle already at the install path
   * may carry and still be replaced. Anything else there is not ours to touch.
   */
  replaceableBundleIds: readonly string[];
  /**
   * Whether stale ScoutMenu helpers outside the bundle block the install. Only
   * the retired Swift app embeds ScoutMenu. Desktop updates must defer to a
   * running login item until its owner confirms it is safe to stop.
   */
  reapsMenuHelpers: boolean;
};

export const SCOUT_DESKTOP_APP: ScoutAppTarget = {
  name: "desktop",
  label: "Scout Desktop",
  bundleName: SCOUT_DESKTOP_APP_NAME,
  bundleId: SCOUT_DESKTOP_BUNDLE_ID,
  // Same bundle id under its earlier filename: two copies would be two
  // LaunchServices candidates and two sets of login-item helpers.
  previousBundleNames: [SCOUT_DESKTOP_LEGACY_APP_NAME],
  mountedBundleNames: [SCOUT_DESKTOP_APP_NAME, SCOUT_DESKTOP_LEGACY_APP_NAME],
  dmgAssetNames: (version, arch) => [
    `Scout-${version}-${arch}.dmg`,
    `Scout-Desktop-${version}-${arch}.dmg`,
  ],
  // Scout Desktop takes /Applications/Scout.app over from the retired Swift app.
  replaceableBundleIds: [RETIRED_SCOUT_SWIFT_APP_BUNDLE_ID],
  reapsMenuHelpers: false,
};

export const SCOUT_LEGACY_APP: ScoutAppTarget = {
  name: "legacy",
  label: "Scout.app",
  bundleName: OPENSCOUT_APP_NAME,
  bundleId: OPENSCOUT_APP_BUNDLE_ID,
  previousBundleNames: LEGACY_APP_BUNDLE_NAMES,
  dmgAssetNames: (version) => [`OpenScout-${version}.dmg`, LATEST_DMG_ALIAS],
  // Never over Scout Desktop.
  replaceableBundleIds: [],
  reapsMenuHelpers: true,
};

export const SCOUT_APP_TARGETS: Record<ScoutAppTargetName, ScoutAppTarget> = {
  desktop: SCOUT_DESKTOP_APP,
  legacy: SCOUT_LEGACY_APP,
};

export function defaultAppPath(app: ScoutAppTarget): string {
  return `/Applications/${app.bundleName}`;
}

export type ScoutInstallOptions = {
  check: boolean;
  force: boolean;
  version: string | null;
  restart: boolean;
  /** Install every part of Scout, not only the app. See install-all.ts. */
  all?: boolean;
  candidate?: string;
  dmg?: string;
};

export type GithubReleaseAsset = {
  name: string;
  browser_download_url: string;
  size: number;
  digest?: string | null;
};

export type GithubRelease = {
  tag_name: string;
  name: string;
  assets: GithubReleaseAsset[];
};

export type GithubAssetDigest = {
  algorithm: string;
  hex: string;
};

export type ScoutInstallStatus =
  | "installed"
  | "updated"
  | "up-to-date"
  | "not-installed"
  | "repair-needed"
  | "update-available";

export type ScoutInstallResult = {
  action: "install" | "check";
  status: ScoutInstallStatus;
  installed: string | null;
  target: string | null;
  bundlePath: string;
  message: string;
};

export type ScoutInstallCommandResult = {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
};

export type ScoutInstallCommandRunner = (
  command: string,
  args: readonly string[],
) => ScoutInstallCommandResult;

export type ScoutInstallFetcher = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export type ScoutInstallDependencies = {
  /** `scout install` on Linux is `scout update`; the command registry supplies it. */
  runLinuxUpdate?: (context: ScoutCommandContext, args: string[]) => Promise<void>;
  platform?: NodeJS.Platform;
  fetch?: ScoutInstallFetcher;
  run?: ScoutInstallCommandRunner;
  existsSync?: (path: string) => boolean;
  mkdirSync?: (path: string, options?: { recursive?: boolean }) => void;
  mkdtempSync?: (prefix: string) => string;
  writeFileSync?: (path: string, data: Uint8Array) => void;
  rmSync?: (path: string, options?: { recursive?: boolean; force?: boolean }) => void;
  renameSync?: (from: string, to: string) => void;
  tmpdir?: () => string;
  sleep?: (ms: number) => void;
  /** CPU architecture used to pick a Scout Desktop asset. Defaults to this process's. */
  arch?: string;
  /** The app to install or verify. Defaults to Scout.app for the exported helpers. */
  app?: ScoutAppTarget;
  /** Overrides the install path of whichever app is selected. */
  appPath?: string;
  /** Per-app install paths, for commands that look at both apps. */
  appPaths?: Partial<Record<ScoutAppTargetName, string>>;
  /** Overrides for `--all`; the release lookup always comes from this module. */
  all?: Omit<InstallAllDependencies, "resolveTarget">;
  /** Records the ownership row for an installed bundle. Never fails the install. */
  recordInstall?: (input: ManagedInstallInput) => Promise<unknown>;
};

type ResolvedInstallDependencies = {
  platform: NodeJS.Platform;
  fetch: ScoutInstallFetcher;
  run: ScoutInstallCommandRunner;
  existsSync: (path: string) => boolean;
  mkdirSync: (path: string, options?: { recursive?: boolean }) => void;
  mkdtempSync: (prefix: string) => string;
  writeFileSync: (path: string, data: Uint8Array) => void;
  rmSync: (path: string, options?: { recursive?: boolean; force?: boolean }) => void;
  renameSync: (from: string, to: string) => void;
  tmpdir: () => string;
  sleep: (ms: number) => void;
  arch: string;
  app: ScoutAppTarget;
  appPath: string;
  recordInstall: (input: ManagedInstallInput) => Promise<unknown>;
};

export function renderInstallCommandHelp(): string {
  return INSTALL_HELP;
}

export function parseInstallArgs(args: string[]): ScoutInstallOptions {
  const options: ScoutInstallOptions = {
    check: false,
    force: false,
    version: null,
    restart: true,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--candidate" || arg === "--dmg") {
      const value = args[++index];
      if (!value || value.startsWith("-")) throw new ScoutCliError(`${arg} requires a path`);
      options[arg === "--candidate" ? "candidate" : "dmg"] = value;
      continue;
    }
    if (arg === "--json") {
      // Global flag is handled by the argv parser; tolerate a stray pass-through.
      continue;
    }
    if (arg === "check" || arg === "--check") {
      options.check = true;
      continue;
    }
    if (arg === "--force" || arg === "-f") {
      options.force = true;
      continue;
    }
    if (arg === "--all") {
      options.all = true;
      continue;
    }
    if (arg === "--no-restart") {
      options.restart = false;
      continue;
    }
    if (arg === "--version" || arg === "--tag") {
      const value = args[index + 1];
      if (!value || value.startsWith("-")) {
        throw new ScoutCliError(`${arg} requires a release tag (e.g. ${arg} v0.2.70)`);
      }
      options.version = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--version=")) {
      const value = arg.slice("--version=".length);
      if (!value) {
        throw new ScoutCliError("--version requires a release tag (e.g. --version v0.2.70)");
      }
      options.version = value;
      continue;
    }
    if (arg.startsWith("--tag=")) {
      const value = arg.slice("--tag=".length);
      if (!value) {
        throw new ScoutCliError("--tag requires a release tag (e.g. --tag v0.2.70)");
      }
      options.version = value;
      continue;
    }
    throw new ScoutCliError(`unknown option for install: ${arg} (try: scout desktop install --help)`);
  }

  if (Boolean(options.candidate) !== Boolean(options.dmg)) {
    throw new ScoutCliError("--candidate and --dmg must be provided together");
  }
  if (options.candidate && options.version) throw new ScoutCliError("Use either --candidate or --version");
  if (options.all && options.candidate) {
    throw new ScoutCliError("--all installs a published release; a local candidate carries only the app");
  }
  return options;
}

export { NATIVE_CANDIDATE_SOURCE_REPOSITORIES };

/** A local candidate remains unpublished. Receipt integrity supplements, never
 * replaces, the installer's pinned Apple identity and Gatekeeper checks. */
export function loadInstallCandidate(receiptPath: string, dmgPath: string): GithubRelease {
  const receipt = JSON.parse(readFileSync(receiptPath, "utf8"));
  if (receipt.schema !== "openscout-native-candidate-v1"
    || !NATIVE_CANDIDATE_SOURCE_REPOSITORIES.includes(receipt.source?.repository)
    || !/^[a-f0-9]{40}$/.test(receipt.source?.commit ?? "")
    || receipt.verification?.release !== true
    || receipt.verification?.team !== OPENSCOUT_SIGNING_TEAM_ID
    || !/^[a-f0-9]{64}$/.test(receipt.artifact?.sha256 ?? "")) {
    throw new ScoutCliError("Invalid signed native candidate receipt");
  }
  const version = normalizeReleaseVersion(receipt.version);
  const asset = {
    name: `OpenScout-${version}.dmg`, browser_download_url: dmgPath,
    size: receipt.artifact.size, digest: `sha256:${receipt.artifact.sha256}`,
  };
  verifyDownloadedAsset(readFileSync(dmgPath), asset);
  return { tag_name: `v${version}`, name: `Local candidate ${version}`, assets: [asset] };
}

function stripLeadingV(tag: string): string {
  const trimmed = tag.trim();
  return trimmed.startsWith("v") ? trimmed.slice(1) : trimmed;
}

function normalizeReleaseVersion(tag: string): string {
  const version = stripLeadingV(tag);
  if (!/^\d+\.\d+\.\d+$/.test(version)) {
    throw new ScoutCliError(`unsupported Scout release tag: ${tag}`);
  }
  return version;
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "unknown size";
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function combinedOutput(result: ScoutInstallCommandResult): string {
  return `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
}

function permissionDeniedMessage(destination: string, detail?: string): string {
  const suffix = detail?.trim() ? `: ${detail.trim()}` : ".";
  return `could not replace ${destination} (permission denied)${suffix} Grant write access to the destination and retry.`;
}

function isPermissionError(error: unknown, result?: ScoutInstallCommandResult): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EACCES" || code === "EPERM") return true;
  const output = `${error instanceof Error ? error.message : ""} ${result?.stderr ?? ""} ${result?.stdout ?? ""}`.toLowerCase();
  return output.includes("permission denied") || output.includes("operation not permitted");
}

function defaultRun(command: string, args: readonly string[]): ScoutInstallCommandResult {
  const result = spawnSync(command, [...args], { encoding: "utf8" });
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error,
  };
}

function defaultSleep(ms: number): void {
  Bun.sleepSync(ms);
}

function resolveInstallDependencies(
  dependencies: ScoutInstallDependencies = {},
): ResolvedInstallDependencies {
  const app = dependencies.app ?? SCOUT_LEGACY_APP;
  return {
    platform: dependencies.platform ?? process.platform,
    fetch: dependencies.fetch ?? fetch,
    run: dependencies.run ?? defaultRun,
    existsSync: dependencies.existsSync ?? fsExistsSync,
    mkdirSync: dependencies.mkdirSync ?? ((path, options) => {
      fsMkdirSync(path, options);
    }),
    mkdtempSync: dependencies.mkdtempSync ?? fsMkdtempSync,
    writeFileSync: dependencies.writeFileSync ?? ((path, data) => {
      fsWriteFileSync(path, data);
    }),
    rmSync: dependencies.rmSync ?? fsRmSync,
    renameSync: dependencies.renameSync ?? fsRenameSync,
    tmpdir: dependencies.tmpdir ?? osTmpdir,
    sleep: dependencies.sleep ?? defaultSleep,
    arch: dependencies.arch ?? process.arch,
    app,
    appPath: dependencies.appPaths?.[app.name] ?? dependencies.appPath ?? defaultAppPath(app),
    recordInstall: dependencies.recordInstall ?? ((input) => recordManagedInstall(input)),
  };
}

/** Ledger the bundle this install put (or found verified) at its path. */
async function recordAppOwnership(
  deps: ResolvedInstallDependencies,
  options: ScoutInstallOptions,
  version: string,
): Promise<void> {
  try {
    await deps.recordInstall(managedAppInstall({
      name: deps.app.name === "desktop" ? "scout-desktop" : "scout-legacy-app",
      title: deps.app.label,
      path: deps.appPath,
      bundleId: deps.app.bundleId,
      source: options.candidate ? "local" : "release",
      version,
    }));
  } catch {
    // The ledger records ownership; it never decides whether an install worked.
  }
}

function requireSuccess(
  result: ScoutInstallCommandResult,
  message: string,
): ScoutInstallCommandResult {
  if (result.error && (result.error as NodeJS.ErrnoException).code === "ENOENT") {
    throw new ScoutCliError(`${message}: ${result.error.message}`);
  }
  if ((result.status ?? 1) !== 0) {
    throw new ScoutCliError(
      `${message}: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.status ?? "unknown"}`}`,
    );
  }
  return result;
}

export function parseGithubAssetDigest(digest: string): GithubAssetDigest {
  const trimmed = digest.trim();
  const separator = trimmed.indexOf(":");
  if (separator <= 0) {
    throw new ScoutCliError(`unsupported GitHub asset digest: ${digest}`);
  }
  // GitHub release assets publish `digest` as `sha256:<hex>` plus `size`.
  const algorithm = trimmed.slice(0, separator).trim().toLowerCase();
  const hex = trimmed.slice(separator + 1).trim().toLowerCase();
  if (
    algorithm !== GITHUB_ASSET_DIGEST_ALGORITHM
    || !/^[0-9a-f]+$/.test(hex)
    || hex.length !== GITHUB_ASSET_DIGEST_HEX_LENGTH
  ) {
    throw new ScoutCliError(`unsupported GitHub asset digest: ${digest}`);
  }
  return { algorithm, hex };
}

export function verifyDownloadedAsset(
  buffer: Uint8Array,
  asset: Pick<GithubReleaseAsset, "name" | "size" | "digest">,
): void {
  verifyAssetBytes(asset, buffer.byteLength, () => createHash("sha256").update(buffer).digest("hex"));
}

type AssetMetadata = Pick<GithubReleaseAsset, "name" | "size" | "digest">;

function verifyAssetBytes(asset: AssetMetadata, size: number, sha256: () => string): void {
  const digest = asset.digest?.trim();
  const hasSize = typeof asset.size === "number" && Number.isFinite(asset.size) && asset.size >= 0;
  // An exact size is required unless a sha256 pins the bytes outright (a
  // release feed entry that carries no size).
  if (!hasSize && !digest) {
    throw new ScoutCliError(`release asset ${asset.name} is missing an exact byte size`);
  }
  if (hasSize && size !== asset.size) {
    throw new ScoutCliError(
      `download size mismatch for ${asset.name}: expected ${asset.size} bytes, got ${size}`,
    );
  }
  if (size === 0) {
    throw new ScoutCliError("download failed: empty response body");
  }

  if (!digest) return;

  const parsed = parseGithubAssetDigest(digest);
  const actual = sha256();
  if (actual !== parsed.hex) {
    throw new ScoutCliError(
      `download digest mismatch for ${asset.name}: expected ${digest}, got ${parsed.algorithm}:${actual}`,
    );
  }
}

/**
 * Pick the product DMG. Only exact names derived from `release.tag_name` are
 * accepted: for Scout.app, OpenScout-<version>.dmg or the exact OpenScout.dmg
 * latest alias; for Scout Desktop, Scout-<version>-<arch>.dmg (or the legacy
 * Scout-Desktop-<version>-<arch>.dmg name).
 */
export function findAppDmgAsset(
  release: GithubRelease,
  app: ScoutAppTarget = SCOUT_LEGACY_APP,
  arch = "arm64",
): GithubReleaseAsset {
  const assets = release.assets ?? [];
  for (const name of app.dmgAssetNames(normalizeReleaseVersion(release.tag_name), arch)) {
    const match = assets.find((asset) => asset.name === name);
    if (match) return match;
  }

  throw new ScoutCliError(
    `no product DMG for ${app.label}${app.name === "desktop" ? ` (${arch})` : ""} found in release ${release.tag_name}. Assets: ${
      assets.map((asset) => asset.name).join(", ") || "(none)"
    }`,
  );
}

function infoPlistPath(appPath: string): string {
  return join(appPath, "Contents", "Info.plist");
}

function readPlistString(
  deps: ResolvedInstallDependencies,
  plistPath: string,
  key: string,
): string | null {
  if (!deps.existsSync(plistPath)) return null;
  const result = deps.run("plutil", ["-extract", key, "raw", "-o", "-", plistPath]);
  if ((result.status ?? 1) !== 0) return null;
  const value = result.stdout.trim();
  return value || null;
}

function readBundleId(deps: ResolvedInstallDependencies, appPath: string): string | null {
  return readPlistString(deps, infoPlistPath(appPath), "CFBundleIdentifier");
}

/** Whether a bundle with this id may be replaced or retired by `app`'s install. */
function isReplaceableBy(app: ScoutAppTarget, bundleId: string): boolean {
  return bundleId === app.bundleId || app.replaceableBundleIds.includes(bundleId);
}

/**
 * Refuse to replace a bundle at the install path that is not this app (or a
 * retired app it supersedes). /Applications/Scout.app has belonged to more
 * than one product, and it can hold something that is not Scout at all.
 *
 * A bundle whose id cannot be read is not shown to be Scout's, so it fails
 * closed too: only `--force` replaces it. A bundle with another id is refused
 * even then.
 */
function assertInstallPathReplaceable(deps: ResolvedInstallDependencies, force: boolean): void {
  if (!deps.existsSync(deps.appPath)) return;
  const bundleId = readBundleId(deps, deps.appPath);
  if (bundleId === null) {
    if (force) return;
    throw new ScoutCliError(
      `refusing to replace ${deps.appPath}: its bundle id cannot be read, so it is not known to be ${deps.app.label}. `
        + `Move it aside and retry, or rerun with --force to replace it.`,
    );
  }
  if (isReplaceableBy(deps.app, bundleId)) return;
  const owner = bundleId === SCOUT_DESKTOP_BUNDLE_ID ? "Scout Desktop" : `bundle id ${bundleId}`;
  throw new ScoutCliError(
    `refusing to replace ${deps.appPath}: it is ${owner}, not ${deps.app.label}. Move it aside and retry.`,
  );
}

function getInstalledVersion(deps: ResolvedInstallDependencies): string | null {
  return readPlistString(deps, infoPlistPath(deps.appPath), "CFBundleShortVersionString");
}

async function fetchRelease(
  version: string | null,
  deps: ResolvedInstallDependencies,
): Promise<GithubRelease> {
  // Release tags carry a `v`; accept a bare version too (0.7.1 → v0.7.1).
  if (version && /^\d/.test(version)) version = `v${version}`;
  const base = `https://api.github.com/repos/${OPENSCOUT_RELEASE_OWNER}/${OPENSCOUT_RELEASE_REPOSITORY}/releases`;
  const apiUrl = version ? `${base}/tags/${encodeURIComponent(version)}` : `${base}/latest`;

  try {
    const response = await deps.fetch(apiUrl, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": USER_AGENT },
    });
    if (response.ok) {
      return (await response.json()) as GithubRelease;
    }
  } catch {
    // Fall through to the gh CLI fallback.
  }

  const apiPath = version
    ? `repos/${OPENSCOUT_RELEASE_OWNER}/${OPENSCOUT_RELEASE_REPOSITORY}/releases/tags/${version}`
    : `repos/${OPENSCOUT_RELEASE_OWNER}/${OPENSCOUT_RELEASE_REPOSITORY}/releases/latest`;
  const gh = deps.run("gh", ["api", apiPath]);
  if ((gh.status ?? 1) === 0 && gh.stdout.trim()) {
    return JSON.parse(gh.stdout) as GithubRelease;
  }

  throw new ScoutCliError(
    version
      ? `release "${version}" not found on GitHub (${OPENSCOUT_RELEASE_OWNER}/${OPENSCOUT_RELEASE_REPOSITORY})`
      : `could not fetch the latest Scout release from GitHub (${OPENSCOUT_RELEASE_OWNER}/${OPENSCOUT_RELEASE_REPOSITORY})`,
  );
}

/**
 * The Scout Desktop release named by the canonical feed
 * (https://openscout.app/desktop-release.json), not GitHub's `releases/latest`,
 * which can be a release that carries no Desktop DMG.
 *
 * The feed decides the version. The GitHub release for that tag supplies the
 * exact size and digest of each asset when it is reachable; when it is not,
 * the feed's own entry is used and must carry a sha256. A feed sha256 that
 * disagrees with GitHub's digest for the same asset fails the install.
 */
export async function fetchDesktopFeedRelease(deps: Pick<ResolvedInstallDependencies, "fetch" | "run">): Promise<GithubRelease> {
  let body: string;
  try {
    const response = await deps.fetch(SCOUT_DESKTOP_RELEASE_FEED_URL, {
      headers: { Accept: "application/json", "User-Agent": USER_AGENT },
    });
    if (!response.ok) {
      throw new ScoutCliError(`HTTP ${response.status}`);
    }
    body = await response.text();
  } catch (error) {
    throw new ScoutCliError(
      `could not read the Scout Desktop release feed ${SCOUT_DESKTOP_RELEASE_FEED_URL} (${
        error instanceof Error ? error.message : String(error)
      }). Retry, or pick a release with --version <tag>.`,
    );
  }
  const feed = parseScoutDesktopRelease(body);
  if (!feed) {
    throw new ScoutCliError(
      `the Scout Desktop release feed ${SCOUT_DESKTOP_RELEASE_FEED_URL} names no release Scout can install. Pick a release with --version <tag>.`,
    );
  }
  const tag = `v${normalizeReleaseVersion(feed.version)}`;
  const feedAsset: GithubReleaseAsset = {
    name: feed.assetName,
    browser_download_url: feed.url,
    size: Number.NaN,
    digest: feed.sha256 ? `sha256:${feed.sha256}` : null,
  };

  let published: GithubRelease | null = null;
  try {
    published = await fetchRelease(tag, deps as ResolvedInstallDependencies);
  } catch {
    published = null;
  }
  if (published && published.tag_name?.trim() === tag) {
    const listed = (published.assets ?? []).find((asset) => asset.name === feed.assetName);
    if (listed && feed.sha256 && listed.digest?.trim()
      && parseGithubAssetDigest(listed.digest).hex !== feed.sha256) {
      throw new ScoutCliError(
        `the release feed's sha256 for ${feed.assetName} does not match GitHub's digest for release ${tag}`,
      );
    }
    const assets = published.assets ?? [];
    if (!listed) return { ...published, assets: [feedAsset, ...assets] };
    if (listed.digest?.trim() || !feed.sha256) return published;
    // GitHub lists the asset without a digest: keep the feed's sha256 so the
    // download is checked against it as well as against GitHub's byte size.
    return { ...published, assets: assets.map((asset) => asset === listed ? { ...listed, digest: feedAsset.digest } : asset) };
  }
  if (!feed.sha256) {
    throw new ScoutCliError(
      `could not read GitHub release ${tag} for the size and digest of ${feed.assetName}, and the release feed carries no sha256. Retry when GitHub is reachable.`,
    );
  }
  return { tag_name: tag, name: `Scout ${feed.version}`, assets: [feedAsset] };
}

async function downloadDmg(
  asset: GithubReleaseAsset,
  destination: string,
  context: ScoutCommandContext,
  deps: ResolvedInstallDependencies,
): Promise<void> {
  context.stderr(`Downloading ${asset.name} (${formatBytes(asset.size)})…`);
  const response = await deps.fetch(asset.browser_download_url, {
    redirect: "follow",
    headers: { "User-Agent": USER_AGENT },
  });
  await saveDmgResponse(response, destination, asset);
}

// The destination lives in the installer's private mkdtemp directory.
export async function saveDmgResponse(
  response: Response,
  destination: string,
  asset: AssetMetadata & { browser_download_url: string },
): Promise<void> {
  if (!response.ok) {
    throw new ScoutCliError(`download failed: HTTP ${response.status} for ${asset.browser_download_url}`);
  }
  if (!response.body) throw new ScoutCliError("download failed: empty response body");

  const partial = destination + ".part";
  try {
    if (typeof Bun !== "undefined") {
      await Bun.write(partial, response);
    } else {
      await pipeline(response.body, createWriteStream(partial));
    }
    // Verify the staged bytes, not the HTTP headers, before publishing.
    const hash = createHash("sha256");
    if (asset.digest?.trim()) {
      for await (const chunk of createReadStream(partial)) hash.update(chunk);
    }
    verifyAssetBytes(asset, statSync(partial).size, () => hash.digest("hex"));
    fsRenameSync(partial, destination);
  } finally {
    fsRmSync(partial, { force: true });
  }
}

function mountDmg(dmgPath: string, mountPoint: string, deps: ResolvedInstallDependencies): void {
  deps.mkdirSync(mountPoint, { recursive: true });
  // Do not pass -noverify: hdiutil must checksum the disk image before attach.
  const result = deps.run("hdiutil", [
    "attach",
    dmgPath,
    "-mountpoint",
    mountPoint,
    "-nobrowse",
    "-readonly",
    "-noautoopen",
  ]);
  if ((result.status ?? 1) !== 0) {
    throw new ScoutCliError(
      `could not mount ${dmgPath}: ${result.stderr.trim() || result.stdout.trim() || "hdiutil attach failed"}`,
    );
  }
}

function unmountDmg(mountPoint: string, deps: ResolvedInstallDependencies): void {
  const detached = deps.run("hdiutil", ["detach", mountPoint, "-quiet"]);
  if ((detached.status ?? 1) === 0) return;
  deps.run("hdiutil", ["detach", mountPoint, "-force", "-quiet"]);
}

function requireMountedOpenScoutApp(mountPoint: string, deps: ResolvedInstallDependencies): string {
  // Releases up to 0.2.105 carry `OpenScout.app`, and Desktop 0.8.4+ carries
  // `Scout.app` inside `Scout-<version>-<arch>.dmg`. The staged copy is written
  // under the target's bundleName.
  const candidates = deps.app.mountedBundleNames
    ? [...deps.app.mountedBundleNames]
    : [deps.app.bundleName, ...deps.app.previousBundleNames];
  for (const name of candidates) {
    const source = join(mountPoint, name);
    if (deps.existsSync(source) && deps.existsSync(infoPlistPath(source))) return source;
  }
  const names = candidates.join(" or ");
  throw new ScoutCliError(`no ${names} found in the mounted DMG at ${mountPoint}`);
}

function codesignField(output: string, key: string): string | null {
  const match = output.match(new RegExp(`^${key}=(.+)$`, "m"));
  return match ? match[1].trim() : null;
}

export function verifyDownloadedDmg(
  dmgPath: string,
  deps: ScoutInstallDependencies = {},
): void {
  const resolved = resolveInstallDependencies(deps);
  requireSuccess(
    resolved.run("codesign", ["--verify", "--strict", dmgPath]),
    `codesign --verify --strict failed for ${dmgPath}`,
  );
  requireSuccess(
    resolved.run("spctl", [
      "--assess",
      "--type",
      "open",
      "--context",
      "context:primary-signature",
      "-vv",
      dmgPath,
    ]),
    `Gatekeeper rejected ${dmgPath}`,
  );
}

export function verifyStagedOpenScoutApp(
  bundlePath: string,
  deps: ScoutInstallDependencies = {},
  expectedVersion?: string,
): string {
  const resolved = resolveInstallDependencies(deps);
  const { bundleId: expectedBundleId, label } = resolved.app;
  if (!resolved.existsSync(infoPlistPath(bundlePath))) {
    throw new ScoutCliError(`${bundlePath} is missing Contents/Info.plist`);
  }

  const bundleId = readPlistString(resolved, infoPlistPath(bundlePath), "CFBundleIdentifier");
  if (bundleId !== expectedBundleId) {
    throw new ScoutCliError(
      `${label} bundle id is ${bundleId ?? "(missing)"}; expected ${expectedBundleId}`,
    );
  }

  const version = readPlistString(resolved, infoPlistPath(bundlePath), "CFBundleShortVersionString");
  if (!version) {
    throw new ScoutCliError(`${label} is missing CFBundleShortVersionString`);
  }
  if (expectedVersion && version !== expectedVersion) {
    throw new ScoutCliError(
      `${label} version is ${version}; expected release ${expectedVersion}`,
    );
  }

  requireSuccess(
    resolved.run("codesign", ["--verify", "--deep", "--strict", bundlePath]),
    `codesign --verify --deep --strict failed for ${bundlePath}`,
  );

  const details = requireSuccess(
    resolved.run("codesign", ["-dvv", bundlePath]),
    `could not read codesign details for ${bundlePath}`,
  );
  const detailsOutput = combinedOutput(details);

  const identifier = codesignField(detailsOutput, "Identifier");
  if (identifier !== expectedBundleId) {
    throw new ScoutCliError(
      `${label} signature identifier is ${identifier ?? "(missing)"}; expected ${expectedBundleId}`,
    );
  }

  const teamId = codesignField(detailsOutput, "TeamIdentifier");
  if (teamId !== OPENSCOUT_SIGNING_TEAM_ID) {
    throw new ScoutCliError(
      `${label} signing Team ID is ${teamId ?? "(missing)"}; expected ${OPENSCOUT_SIGNING_TEAM_ID}`,
    );
  }

  if (!/^Authority=Developer ID Application:/m.test(detailsOutput)) {
    throw new ScoutCliError(`${label} is not signed with Developer ID Application`);
  }

  requireSuccess(
    resolved.run("spctl", ["--assess", "--type", "execute", "-vv", bundlePath]),
    `Gatekeeper rejected ${bundlePath}`,
  );

  return version;
}

function copyApp(source: string, destination: string, deps: ResolvedInstallDependencies): void {
  const copied = deps.run("ditto", [source, destination]);
  if ((copied.status ?? 1) !== 0) {
    if (isPermissionError(copied.error, copied)) {
      throw new ScoutCliError(permissionDeniedMessage(destination, copied.stderr));
    }
    throw new ScoutCliError(
      `could not copy the app to ${destination}: ${copied.stderr.trim() || copied.stdout.trim() || "ditto failed"}`,
    );
  }
}

function moveReplacing(
  source: string,
  destination: string,
  deps: ResolvedInstallDependencies,
): void {
  try {
    deps.renameSync(source, destination);
    return;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code !== "EXDEV") {
      if (isPermissionError(error)) {
        throw new ScoutCliError(permissionDeniedMessage(destination));
      }
      throw new ScoutCliError(
        `could not move ${source} to ${destination}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  copyApp(source, destination, deps);
  deps.rmSync(source, { recursive: true, force: true });
}

function backupPathFor(appPath: string): string {
  return `${appPath}${BACKUP_SUFFIX}`;
}

function installLockPathFor(appPath: string): string {
  return `${appPath}${INSTALL_LOCK_SUFFIX}`;
}

function acquireInstallLock(deps: ResolvedInstallDependencies): () => void {
  const lockPath = installLockPathFor(deps.appPath);
  // macOS shlock uses an atomic link, validates the recorded PID with kill(0),
  // and replaces a stale owner before returning success.
  const result = deps.run(SHLOCK_PATH, ["-f", lockPath, "-p", String(process.pid)]);
  if ((result.status ?? 1) !== 0) {
    if (isPermissionError(result.error, result)) {
      throw new ScoutCliError(permissionDeniedMessage(lockPath, result.stderr));
    }
    throw new ScoutCliError(
      `another scout install is already updating ${deps.appPath}. `
      + `If no installer is running, remove the stale lock at ${lockPath} and retry.`,
    );
  }

  let released = false;
  return () => {
    if (released) return;
    released = true;
    deps.rmSync(lockPath, { force: true });
  };
}

// Verification can take time. Check immediately before moving or removing a bundle.
function checkDesktopHelpers(deps: ResolvedInstallDependencies): void {
  if (deps.app.name === "desktop") inspectInstallProcessIds(deps);
}

function recoverIncompleteInstall(deps: ResolvedInstallDependencies): void {
  const backupPath = backupPathFor(deps.appPath);
  const destExists = deps.existsSync(deps.appPath);
  const backupExists = deps.existsSync(backupPath);
  if (!destExists && backupExists) {
    verifyStagedOpenScoutApp(backupPath, deps);
    checkDesktopHelpers(deps);
    deps.renameSync(backupPath, deps.appPath);
    return;
  }
  if (destExists && backupExists) {
    let destinationError: unknown = null;
    try {
      verifyStagedOpenScoutApp(deps.appPath, deps);
    } catch (error) {
      destinationError = error;
    }
    if (!destinationError) {
      // The replacement committed before the previous process exited. Keep the
      // verified destination and finish the post-commit cleanup. This cleanup
      // is not a rollback boundary.
      checkDesktopHelpers(deps);
      deps.rmSync(backupPath, { recursive: true, force: true });
      return;
    }
    try {
      verifyStagedOpenScoutApp(backupPath, deps);
    } catch (backupError) {
      throw new ScoutCliError(
        `incomplete prior install found, but neither ${deps.appPath} nor ${backupPath} passed verification: `
        + `${destinationError instanceof Error ? destinationError.message : String(destinationError)}; `
        + `${backupError instanceof Error ? backupError.message : String(backupError)}`,
      );
    }
    checkDesktopHelpers(deps);
    deps.rmSync(deps.appPath, { recursive: true, force: true });
    deps.renameSync(backupPath, deps.appPath);
  }
}

function replaceAppTransactionally(
  stagedPath: string,
  deps: ResolvedInstallDependencies,
  expectedVersion: string,
): { version: string; cleanupWarning?: string } {
  const backupPath = backupPathFor(deps.appPath);
  const hadPriorApp = deps.existsSync(deps.appPath);
  let backedUp = false;
  let installedVersion = "";

  try {
    if (hadPriorApp) {
      try {
        deps.renameSync(deps.appPath, backupPath);
      } catch (error) {
        if (isPermissionError(error)) {
          throw new ScoutCliError(permissionDeniedMessage(deps.appPath));
        }
        throw new ScoutCliError(
          `could not move the installed app aside: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      backedUp = true;
    }

    moveReplacing(stagedPath, deps.appPath, deps);
    installedVersion = verifyStagedOpenScoutApp(deps.appPath, deps, expectedVersion);
  } catch (error) {
    if (backedUp || (!hadPriorApp && deps.existsSync(deps.appPath))) {
      try {
        checkDesktopHelpers(deps);
      } catch (busy) {
        const detail = busy instanceof Error ? busy.message : String(busy);
        throw new ScoutCliError(
          `Install failed and rollback was deferred. Do not launch the unverified app. ${detail}`,
        );
      }
    }
    if (backedUp) {
      if (deps.existsSync(deps.appPath)) {
        deps.rmSync(deps.appPath, { recursive: true, force: true });
      }
      if (deps.existsSync(backupPath)) {
        try {
          deps.renameSync(backupPath, deps.appPath);
        } catch {
          throw new ScoutCliError(
            `install failed and rollback failed. The previous app is at ${backupPath}. ${
              error instanceof Error ? error.message : String(error)
            }`,
          );
        }
      }
    } else if (!hadPriorApp && deps.existsSync(deps.appPath)) {
      deps.rmSync(deps.appPath, { recursive: true, force: true });
    }
    throw error;
  }

  // Verification commits the transaction. Backup cleanup is deliberately
  // outside the rollback region: a cleanup error must never delete a verified
  // new app or try to restore a partially removed backup.
  if (!installedVersion) {
    throw new ScoutCliError(`installed ${deps.app.label} has no verified version`);
  }
  if (backedUp && deps.existsSync(backupPath)) {
    try {
      checkDesktopHelpers(deps);
    } catch (busy) {
      // The new app is verified. Record its ownership and leave cleanup for recovery.
      const detail = busy instanceof Error ? busy.message : String(busy);
      return { version: installedVersion, cleanupWarning: `Kept ${backupPath}. ${detail}` };
    }
    deps.rmSync(backupPath, { recursive: true, force: true });
  }
  return { version: installedVersion };
}

function executableIsInsideApp(executable: string, appPath: string): boolean {
  const normalizedApp = appPath.endsWith("/") ? appPath.slice(0, -1) : appPath;
  return executable === normalizedApp || executable.startsWith(`${normalizedApp}/`);
}

export function processIdsForInstalledApp(psOutput: string, appPath: string): number[] {
  const pids: number[] = [];
  for (const rawLine of psOutput.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^(\d+)\s+(\S+)/);
    if (!match) continue;
    const pid = Number(match[1]);
    const executable = match[2];
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (executableIsInsideApp(executable, appPath)) pids.push(pid);
  }
  return pids;
}

/**
 * ScoutMenu helpers from repo builds and sibling checkouts share a bundle id
 * with the installed helper. Install must reap them by executable path, not by
 * name, so a dev checkout cannot keep serving a stale menu bar after update.
 */
export function processIdsForMenuOutsideApp(psOutput: string, appPath: string): number[] {
  const pids: number[] = [];
  for (const rawLine of psOutput.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^(\d+)\s+(\S+)/);
    if (!match) continue;
    const pid = Number(match[1]);
    const executable = match[2];
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (
      executable !== MENU_PROCESS_EXECUTABLE
      && !executable.endsWith(`/${MENU_PROCESS_EXECUTABLE}`)
    ) {
      continue;
    }
    if (executableIsInsideApp(executable, appPath)) continue;
    pids.push(pid);
  }
  return pids;
}

// Only the desktop updater can negotiate an idle quit. Never send process
// signals to embedded helpers or move a bundle they still use. Check every
// process snapshot, including retries and retirement of a previous filename.
function desktopInstallPids(deps: ResolvedInstallDependencies, appPath: string): number[] {
  // comm gives us the executable path, including spaces, without its arguments.
  const result = deps.run("ps", ["-axww", "-o", "pid=,comm="]);
  requireSuccess(result, "could not inspect running Scout processes");
  const previous = deps.app.previousBundleNames.map(name => join(dirname(deps.appPath), name));
  const roots = [deps.appPath, backupPathFor(deps.appPath), ...previous]
    .map(path => ({ path, helpers: join(path, SCOUT_LOGIN_ITEMS_RELATIVE) + "/" }));
  const installed: number[] = [];
  for (const line of result.stdout.split("\n")) {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!match || Number(match[1]) <= 1) continue;
    const executable = match[2];
    const owner = roots.find(root => executable.startsWith(root.helpers));
    if (owner) {
      // An unrelated app at the previous filename is never retired.
      if (owner.path !== appPath && previous.includes(owner.path)
        && !isReplaceableBy(deps.app, readBundleId(deps, owner.path) ?? "")) continue;
      throw new ScoutCliError(
        "A Scout helper is running. Finish any recording or computer session, then use the app updater or quit the helper and retry.",
      );
    }
    if (executableIsInsideApp(executable, appPath)) installed.push(Number(match[1]));
  }
  return installed;
}

function inspectInstallProcessIds(
  deps: ResolvedInstallDependencies,
  appPath = deps.appPath,
): { installed: number[]; staleMenus: number[] } {
  if (deps.app.name === "desktop") return { installed: desktopInstallPids(deps, appPath), staleMenus: [] };
  const result = deps.run("ps", ["-axo", "pid=,args="]);
  requireSuccess(result, "could not inspect running Scout processes");
  return {
    installed: processIdsForInstalledApp(result.stdout, appPath),
    staleMenus: deps.app.reapsMenuHelpers ? processIdsForMenuOutsideApp(result.stdout, appPath) : [],
  };
}

function listPidsBlockingInstall(deps: ResolvedInstallDependencies): number[] {
  const { installed, staleMenus } = inspectInstallProcessIds(deps);
  return [...new Set([...installed, ...staleMenus])];
}

function isInstallBlocked(deps: ResolvedInstallDependencies): boolean {
  return listPidsBlockingInstall(deps).length > 0;
}

function waitUntilInstallUnblocked(deps: ResolvedInstallDependencies, attempts: number): boolean {
  for (let index = 0; index < attempts; index += 1) {
    if (!isInstallBlocked(deps)) return true;
    if (index + 1 < attempts) deps.sleep(STOP_POLL_MS);
  }
  return !isInstallBlocked(deps);
}

function stopRunningApp(deps: ResolvedInstallDependencies): boolean {
  const { installed, staleMenus } = inspectInstallProcessIds(deps);
  const hadInstalledRunning = installed.length > 0;
  const initialPids = [...new Set([...installed, ...staleMenus])];
  if (initialPids.length === 0) return false;

  for (const pid of initialPids) {
    deps.run("kill", [String(pid)]);
  }
  if (waitUntilInstallUnblocked(deps, STOP_POLL_ATTEMPTS)) return hadInstalledRunning;

  for (const pid of listPidsBlockingInstall(deps)) {
    deps.run("kill", ["-9", String(pid)]);
  }
  if (waitUntilInstallUnblocked(deps, STOP_POLL_ATTEMPTS)) return hadInstalledRunning;

  throw new ScoutCliError(`could not stop ${deps.app.label} before replacing it`);
}

/**
 * Stop whatever is running out of one bundle, by executable path.
 *
 * `stopRunningApp` only knows `deps.appPath`, so on the install that performs
 * the rename the still-running pre-rename app is invisible to it.
 */
function stopAppAtPath(appPath: string, deps: ResolvedInstallDependencies): boolean {
  const scan = () => inspectInstallProcessIds(deps, appPath).installed;

  if (scan().length === 0) return false;
  for (const pid of scan()) deps.run("kill", [String(pid)]);
  for (let attempt = 0; attempt < STOP_POLL_ATTEMPTS; attempt += 1) {
    if (scan().length === 0) return true;
    deps.sleep(STOP_POLL_MS);
  }
  for (const pid of scan()) deps.run("kill", ["-9", String(pid)]);
  for (let attempt = 0; attempt < STOP_POLL_ATTEMPTS; attempt += 1) {
    if (scan().length === 0) return true;
    deps.sleep(STOP_POLL_MS);
  }
  throw new ScoutCliError(`could not stop the pre-rename app at ${appPath}`);
}

/**
 * Retire bundles from before the `OpenScout.app` → `Scout.app` rename.
 *
 * Runs only after the new bundle is in place and verified, so a failed install
 * never costs the operator their working app. Failing to remove one is untidy,
 * not fatal: the install already succeeded, so it is reported and not thrown.
 */
function retireLegacyAppBundles(
  deps: ResolvedInstallDependencies,
  context: ScoutCommandContext,
): { removed: string[]; hadRunning: boolean; blocked: boolean } {
  const removed: string[] = [];
  let hadRunning = false;
  let blocked = false;
  for (const name of deps.app.previousBundleNames) {
    const legacyPath = join(dirname(deps.appPath), name);
    if (legacyPath === deps.appPath || !deps.existsSync(legacyPath)) continue;
    const legacyBundleId = readBundleId(deps, legacyPath);
    if (legacyBundleId !== deps.app.bundleId && !deps.app.replaceableBundleIds.includes(legacyBundleId ?? "")) {
      context.stderr(`Kept ${legacyPath}: its bundle id is ${legacyBundleId ?? "(none)"}, not ${deps.app.bundleId}.`);
      continue;
    }
    try {
      if (stopAppAtPath(legacyPath, deps)) hadRunning = true;
    } catch (error) {
      blocked = true;
      context.stderr(`Kept ${legacyPath}; automatic relaunch skipped: ${error instanceof Error ? error.message : String(error)}`);
      continue;
    }
    try {
      deps.rmSync(legacyPath, { recursive: true, force: true });
      removed.push(legacyPath);
      context.stderr(`Removed the pre-rename bundle at ${legacyPath}.`);
    } catch (error) {
      context.stderr(
        `Could not remove the pre-rename bundle at ${legacyPath}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  }
  return { removed, hadRunning, blocked };
}

function launchApp(deps: ResolvedInstallDependencies): void {
  requireSuccess(deps.run("open", [deps.appPath]), `could not relaunch ${deps.appPath}`);
}

function renderInstallResult(result: ScoutInstallResult): string {
  if (result.action === "check") {
    const lines = [
      `Installed: ${result.installed ?? "not installed"}`,
      `Latest:    ${result.target ?? "unknown"}`,
    ];
    lines.push(result.message);
    return lines.join("\n");
  }
  return result.message;
}

function installCommandFor(app: ScoutAppTarget): string {
  return app.name === "desktop" ? "scout desktop install" : "scout desktop install legacy";
}

function checkInstalledApp(
  release: GithubRelease,
  deps: ResolvedInstallDependencies,
): ScoutInstallResult {
  const { app } = deps;
  const command = installCommandFor(app);
  const target = normalizeReleaseVersion(release.tag_name);
  let installed = getInstalledVersion(deps);

  let status: ScoutInstallStatus;
  let message: string;
  if (!deps.existsSync(deps.appPath)) {
    if (deps.existsSync(backupPathFor(deps.appPath))) {
      status = "repair-needed";
      message = `An interrupted ${app.label} install needs repair — run \`${command} --force\`.`;
    } else {
      status = "not-installed";
      message = `${app.label} is not installed — run \`${command}\`.`;
    }
  } else {
    try {
      installed = verifyStagedOpenScoutApp(deps.appPath, deps);
      if (installed === target) {
        status = "up-to-date";
        message = `${app.label} ${installed} is up to date.`;
      } else {
        status = "update-available";
        message = `Update available: ${app.label} ${installed} → ${target}. Run \`${command}\`.`;
      }
    } catch (error) {
      status = "repair-needed";
      message = `${app.label} needs repair (${error instanceof Error ? error.message : String(error)}). `
        + `Run \`${command} --force\`.`;
    }
  }

  return { action: "check", status, installed, target, bundlePath: deps.appPath, message };
}

/**
 * The release to install: the explicit local candidate, the named release, or
 * the latest one. Latest Scout Desktop comes from the Desktop release feed;
 * latest Swift Scout.app from GitHub's latest release.
 */
async function loadRelease(
  options: ScoutInstallOptions,
  deps: ResolvedInstallDependencies,
): Promise<GithubRelease> {
  if (options.candidate && options.dmg) return loadInstallCandidate(options.candidate, options.dmg);
  if (!options.version && deps.app.name === "desktop") return await fetchDesktopFeedRelease(deps);
  return await fetchRelease(options.version, deps);
}

function fetchingMessage(options: ScoutInstallOptions, app: ScoutAppTarget): string {
  if (options.candidate) return "Verifying explicit local candidate (unpublished)…";
  if (options.version) return `Fetching release ${options.version}…`;
  return app.name === "desktop"
    ? `Reading the Scout Desktop release feed (${SCOUT_DESKTOP_RELEASE_FEED_URL})…`
    : "Fetching the latest Scout release…";
}

/** Use the signed Desktop transaction, pinned to the feed version we planned. */
export async function updateInstalledDesktop(context: ScoutCommandContext, path: string, version: string, force: boolean) {
  // A coordinated update owns only this copy, not sibling or retired bundles.
  const deps = resolveInstallDependencies({ app: { ...SCOUT_DESKTOP_APP, previousBundleNames: [] }, appPath: path });
  const release = await fetchDesktopFeedRelease(deps);
  if (normalizeReleaseVersion(release.tag_name) !== version) throw new ScoutCliError("Desktop release changed; check again.");
  return installAppFromRelease(context, { check: false, force, version: null, restart: true }, release, deps, true);
}

/** Install one app from a release, verified, staged and rolled back on failure. */
async function installAppFromRelease(
  context: ScoutCommandContext,
  options: ScoutInstallOptions,
  release: GithubRelease,
  deps: ResolvedInstallDependencies,
  installedOnly = false,
): Promise<ScoutInstallResult> {
  const { app } = deps;
  const target = normalizeReleaseVersion(release.tag_name);
  const releaseInstallLock = acquireInstallLock(deps);

  const confirmInstalled = () => {
    if (installedOnly && (!lstatSync(deps.appPath).isDirectory() || realpathSync(deps.appPath).includes("/dist/")
      || readBundleId(deps, deps.appPath) !== SCOUT_DESKTOP_BUNDLE_ID)) {
      throw new ScoutCliError("Installed Desktop identity changed; check again.");
    }
  };
  try {
    confirmInstalled();
    assertInstallPathReplaceable(deps, options.force);
    recoverIncompleteInstall(deps);
    const hadInstalledApp = deps.existsSync(deps.appPath);
    const installedBefore = getInstalledVersion(deps);
    let repairingInstalledApp = false;

    if (!options.force && installedBefore === target) {
      try {
        const verifiedVersion = verifyStagedOpenScoutApp(deps.appPath, deps, target);
        // Nothing was written: an already-current copy may have been installed by
        // hand, so this run claims no ownership and records no provenance for it.
        return {
          action: "install",
          status: "up-to-date",
          installed: verifiedVersion,
          target,
          bundlePath: deps.appPath,
          message: `${app.label} ${target} is already installed (use --force to reinstall).`,
        };
      } catch (error) {
        repairingInstalledApp = true;
        context.stderr(
          `Installed ${app.label} ${target} failed verification; repairing it: ${
            error instanceof Error ? error.message : String(error)
          }`,
        );
      }
    }

    // Avoid downloading a disk image when a helper is already using the app.
    // stopRunningApp checks again after staging and before sending any signal.
    checkDesktopHelpers(deps);
    const asset = findAppDmgAsset(release, app, deps.arch);
    const workDir = deps.mkdtempSync(join(deps.tmpdir(), "scout-install-"));
    const dmgPath = join(workDir, asset.name);
    const mountPoint = join(workDir, "mnt");
    const stagedPath = join(workDir, app.bundleName);
    let mounted = false;
    let wasRunning = false;
    let replacement: ReturnType<typeof replaceAppTransactionally>;

    try {
      if (options.dmg) {
        const bytes = readFileSync(options.dmg);
        verifyDownloadedAsset(bytes, asset);
        deps.writeFileSync(dmgPath, bytes);
      } else {
        await downloadDmg(asset, dmgPath, context, deps);
      }
      context.stderr(`Installing ${app.label} ${target} to ${deps.appPath}…`);
      verifyDownloadedDmg(dmgPath, deps);
      mountDmg(dmgPath, mountPoint, deps);
      mounted = true;
      const source = requireMountedOpenScoutApp(mountPoint, deps);
      copyApp(source, stagedPath, deps);
      verifyStagedOpenScoutApp(stagedPath, deps, target);
      confirmInstalled();
      wasRunning = stopRunningApp(deps);
      confirmInstalled();
      replacement = replaceAppTransactionally(stagedPath, deps, target);
    } finally {
      if (mounted) unmountDmg(mountPoint, deps);
      deps.rmSync(workDir, { recursive: true, force: true });
    }

    // The pre-rename bundle shares this one's bundle id, so it is retired only
    // now — after the replacement is staged, moved and verified. If it was the
    // copy the operator had running, the relaunch below is what they expect.
    const { version: installedAfter, cleanupWarning } = replacement;
    if (cleanupWarning) context.stderr(cleanupWarning);
    const retirement = cleanupWarning
      ? { blocked: true, hadRunning: false }
      : retireLegacyAppBundles(deps, context);
    if (retirement.hadRunning) wasRunning = true;

    if (wasRunning && options.restart && !retirement.blocked) {
      launchApp(deps);
    }

    await recordAppOwnership(deps, options, installedAfter);
    const status: ScoutInstallStatus = hadInstalledApp ? "updated" : "installed";
    const relaunchNote = cleanupWarning
      ? " (backup cleanup deferred, automatic relaunch skipped)"
      : retirement.blocked
      ? " (legacy app cleanup incomplete; automatic relaunch skipped)"
      : wasRunning
      ? options.restart
        ? " (relaunched)"
        : ` (restart ${app.label} to use the new version)`
      : "";
    let verb = "Installed";
    if (repairingInstalledApp || (hadInstalledApp && !installedBefore)) {
      verb = "Repaired";
    } else if (installedBefore) {
      verb = `Updated ${installedBefore} →`;
    }

    return {
      action: "install",
      status,
      installed: installedAfter,
      target,
      bundlePath: deps.appPath,
      message: `${verb} ${app.label} ${installedAfter} → ${deps.appPath}${relaunchNote}`,
    };
  } finally {
    releaseInstallLock();
  }
}

/** Split a leading `desktop` or `legacy` off install arguments. */
export function parseAppTargetArgs(args: string[]): { app: ScoutAppTargetName | null; rest: string[] } {
  const index = args.findIndex((arg) => !arg.startsWith("-"));
  const word = index >= 0 ? args[index] : undefined;
  if (word === "desktop" || word === "legacy") {
    return { app: word, rest: [...args.slice(0, index), ...args.slice(index + 1)] };
  }
  return { app: null, rest: args };
}

/**
 * The app an install means. A signed local candidate is a Scout.app build, so
 * it selects Scout.app; otherwise the default is Scout Desktop.
 */
export function selectInstallTarget(app: ScoutAppTargetName | null, options: ScoutInstallOptions): ScoutAppTarget {
  if (options.candidate || options.dmg) {
    if (app === "desktop") {
      throw new ScoutCliError("--candidate installs a signed Scout.app build; use `scout desktop install legacy --candidate …`.");
    }
    return SCOUT_LEGACY_APP;
  }
  return SCOUT_APP_TARGETS[app ?? "desktop"];
}

function requireMacOS(platform: NodeJS.Platform, command: string): void {
  if (platform !== "darwin") {
    throw new ScoutCliError(`${command} is only supported on macOS.`);
  }
}

/**
 * `scout app install [desktop|legacy]`: install or update one signed app.
 * `--all` keeps its meaning from `scout install --all`.
 */
export async function runAppInstallCommand(
  context: ScoutCommandContext,
  args: string[],
  dependencies: ScoutInstallDependencies = {},
): Promise<void> {
  if (args.some((arg) => HELP_FLAGS.has(arg))) {
    context.output.writeText(renderInstallCommandHelp());
    return;
  }

  const base = resolveInstallDependencies(dependencies);
  requireMacOS(base.platform, "scout desktop install");

  const { app: requested, rest } = parseAppTargetArgs(args);
  const options = parseInstallArgs(rest);
  if (options.version) normalizeReleaseVersion(options.version);

  if (options.all) {
    if (requested) throw new ScoutCliError("--all installs every part of Scout; drop the app name.");
    await runInstallAll(context, options, {
      ...dependencies.all,
      resolveTarget: async (version) => normalizeReleaseVersion((await fetchRelease(version, base)).tag_name),
    });
    return;
  }

  const deps = resolveInstallDependencies({ ...dependencies, app: selectInstallTarget(requested, options) });

  if (options.check) {
    context.output.writeValue(checkInstalledApp(await loadRelease(options, deps), deps), renderInstallResult);
    return;
  }

  context.stderr(fetchingMessage(options, deps.app));
  const release = await loadRelease(options, deps);
  context.output.writeValue(await installAppFromRelease(context, options, release, deps), renderInstallResult);
}

/**
 * `scout install`: kept for existing scripts as an alias of `scout app install`.
 * `scout install --all` still brings every part of Scout to the release.
 */
export async function runInstallCommand(
  context: ScoutCommandContext,
  args: string[],
  dependencies: ScoutInstallDependencies = {},
): Promise<void> {
  if (args.some((arg) => HELP_FLAGS.has(arg))) {
    context.output.writeText(renderInstallCommandHelp());
    return;
  }
  if ((dependencies.platform ?? process.platform) === "linux" && !parseAppTargetArgs(args).app) {
    if (!dependencies.runLinuxUpdate) throw new ScoutCliError("On Linux, run `scout update`.");
    return dependencies.runLinuxUpdate(context, args);
  }
  if (!args.includes("--all")) {
    context.stderr("`scout install` is now `scout desktop install`; `scout update` updates the CLI and runtime.");
  }
  await runAppInstallCommand(context, args, dependencies);
}

export type ScoutInstalledApp = {
  app: ScoutAppTargetName;
  label: string;
  bundlePath: string;
  /** Null when the bundle is there but its version cannot be read. */
  version: string | null;
};

/**
 * Apps installed at their install paths, told apart by bundle id: Scout
 * Desktop and the retired Swift app have both shipped as /Applications/Scout.app.
 * An interrupted install (only its backup left) counts as installed so an
 * update can repair it; the earlier filename of each app (Scout Desktop.app,
 * OpenScout.app) counts as that app. A bundle with no readable id at the
 * shared path is taken to be Scout Desktop, the current app.
 */
export function findInstalledApps(dependencies: ScoutInstallDependencies = {}): ScoutInstalledApp[] {
  const found: ScoutInstalledApp[] = [];
  for (const app of [SCOUT_DESKTOP_APP, SCOUT_LEGACY_APP]) {
    const deps = resolveInstallDependencies({ ...dependencies, app });
    const previous = app.previousBundleNames.map((name) => join(dirname(deps.appPath), name));
    const isThisApp = (path: string) => {
      const bundleId = readBundleId(deps, path);
      return bundleId === app.bundleId || (bundleId === null && app.name === "desktop");
    };
    const present = [deps.appPath, backupPathFor(deps.appPath), ...previous]
      .find((path) => deps.existsSync(path) && isThisApp(path));
    if (!present) continue;
    const bundlePath = present === backupPathFor(deps.appPath) ? deps.appPath : present;
    found.push({
      app: app.name,
      label: app.label,
      bundlePath,
      version: readPlistString(deps, infoPlistPath(present), "CFBundleShortVersionString"),
    });
  }
  return found;
}

export type ScoutAppUpdateResult = {
  action: "app-update";
  check: boolean;
  target: string | null;
  apps: ScoutInstallResult[];
  message: string;
};

function renderAppUpdateResult(result: ScoutAppUpdateResult): string {
  const lines = result.apps.map(renderInstallResult);
  return [...lines, ...(lines.length > 0 ? [] : [result.message])].join("\n\n");
}

/**
 * `scout app update`: update the apps that are already installed, and only
 * those. With none installed it changes nothing and says how to install one.
 */
export async function runAppUpdateCommand(
  context: ScoutCommandContext,
  args: string[],
  dependencies: ScoutInstallDependencies = {},
): Promise<ScoutAppUpdateResult> {
  const base = resolveInstallDependencies(dependencies);
  requireMacOS(base.platform, "scout desktop update");

  const { app: requested, rest } = parseAppTargetArgs(args);
  const options = parseInstallArgs(rest);
  if (options.all) throw new ScoutCliError("`scout desktop update` updates the apps only; `scout update` updates the CLI and runtime.");
  if (options.version) normalizeReleaseVersion(options.version);
  if (options.candidate && requested === "desktop") selectInstallTarget(requested, options);

  const installed = findInstalledApps(dependencies)
    .filter((entry) => !requested || entry.app === requested)
    // A signed candidate is a Scout.app build; it never touches Scout Desktop.
    .filter((entry) => !options.candidate || entry.app === "legacy");

  if (installed.length === 0) {
    const result: ScoutAppUpdateResult = {
      action: "app-update",
      check: options.check,
      target: null,
      apps: [],
      message: requested
        ? `${SCOUT_APP_TARGETS[requested].label} is not installed; nothing to update. Run \`${installCommandFor(SCOUT_APP_TARGETS[requested])}\` to install it.`
        : "No Scout app is installed; nothing to update. Run `scout desktop install` to install Scout Desktop.",
    };
    context.output.writeValue(result, renderAppUpdateResult);
    return result;
  }

  // Scout Desktop installs to the path the retired Swift app used: when both
  // are installed there, Desktop's update replaces the Swift app, so the Swift
  // app is not updated on its own over the bundle Desktop just installed.
  const desktopPath = resolveInstallDependencies({ ...dependencies, app: SCOUT_DESKTOP_APP }).appPath;
  const supersededLegacy = installed.some((entry) => entry.app === "desktop")
    && resolveInstallDependencies({ ...dependencies, app: SCOUT_LEGACY_APP }).appPath === desktopPath
    && SCOUT_DESKTOP_APP.replaceableBundleIds.includes(SCOUT_LEGACY_APP.bundleId);
  const updating = installed.filter((entry) => {
    if (!supersededLegacy || entry.app !== "legacy") return true;
    context.stderr(`Scout Desktop replaces the retired ${SCOUT_LEGACY_APP.label} at ${desktopPath}; it is not updated separately.`);
    return false;
  });

  // Each app reads its own release source: Scout Desktop the Desktop feed,
  // the Swift app GitHub's latest release.
  const apps: ScoutInstallResult[] = [];
  let target: string | null = null;
  for (const entry of updating) {
    const app = SCOUT_APP_TARGETS[entry.app];
    const deps = resolveInstallDependencies(options.check
      // --check reports the bundle that is there, even under an earlier name.
      ? { ...dependencies, app, appPaths: { ...dependencies.appPaths, [entry.app]: entry.bundlePath } }
      : { ...dependencies, app });
    if (!options.check) context.stderr(fetchingMessage(options, deps.app));
    const release = await loadRelease(options, deps);
    target ??= normalizeReleaseVersion(release.tag_name);
    apps.push(options.check
      ? checkInstalledApp(release, deps)
      : await installAppFromRelease(context, options, release, deps));
  }
  const result: ScoutAppUpdateResult = {
    action: "app-update",
    check: options.check,
    target,
    apps,
    message: apps.map((entry) => entry.message).join(" "),
  };
  context.output.writeValue(result, renderAppUpdateResult);
  return result;
}
