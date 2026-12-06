import { execFile } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { promisify } from "node:util";

import { isTestRunnerProcess, type OpenScoutSupportPaths } from "./support-paths.js";

const execFileAsync = promisify(execFile);

export const SPOTLIGHT_NOINDEX_SUFFIX = ".noindex";
export const METADATA_NEVER_INDEX_FILE = ".metadata_never_index";

export type MacosHygieneExec = (
  file: string,
  args: string[],
) => Promise<{ stdout: string; stderr: string }>;

export type MacosPathHygieneStatus = {
  path: string;
  exists: boolean;
  isDotDir: boolean;
  hasNoIndexSuffix: boolean;
  hasMetadataNeverIndex: boolean;
  timeMachineExcluded: boolean | null;
  spotlightSpared: boolean;
};

export type MacosStorageHygieneReport = {
  platform: NodeJS.Platform;
  applied: boolean;
  excludedPaths: string[];
  failedPaths: Array<{ path: string; error: string }>;
};

const defaultExec: MacosHygieneExec = async (file, args) => {
  const { stdout, stderr } = await execFileAsync(file, args, {
    timeout: 5_000,
    maxBuffer: 256 * 1024,
  });
  return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
};

/**
 * Returns true if any path segment is a dot-directory (skipped by Spotlight by
 * default) or carries the `.noindex` suffix (unconditionally skipped by
 * Spotlight on all macOS versions).
 */
export function isPathSparedBySpotlight(targetPath: string): boolean {
  const parts = targetPath.split("/").filter(Boolean);
  return parts.some((segment) => segment.startsWith(".") || segment.endsWith(SPOTLIGHT_NOINDEX_SUFFIX));
}

/**
 * Resolve a Scout-managed churn directory with `.noindex` on macOS for fresh
 * installs, while keeping an existing un-suffixed directory intact.
 */
export function resolveNoIndexSubdir(
  parentDir: string,
  baseName: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const noIndexPath = join(parentDir, `${baseName}${SPOTLIGHT_NOINDEX_SUFFIX}`);
  const plainPath = join(parentDir, baseName);
  if (existsSync(noIndexPath)) return noIndexPath;
  if (existsSync(plainPath)) return plainPath;
  return platform === "darwin" ? noIndexPath : plainPath;
}

/**
 * Best-effort Time Machine exclusion (`tmutil addexclusion`) + `.metadata_never_index`
 * marker for Scout-owned churn directories on macOS. Does not require sudo and
 * never throws into caller startup paths.
 */
export async function applyMacosChurnExclusion(
  paths: readonly string[],
  options: {
    platform?: NodeJS.Platform;
    exec?: MacosHygieneExec;
    allowInTests?: boolean;
    createMissing?: boolean;
  } = {},
): Promise<MacosStorageHygieneReport> {
  const platform = options.platform ?? process.platform;
  if (platform !== "darwin") {
    return { platform, applied: false, excludedPaths: [], failedPaths: [] };
  }
  if (!options.allowInTests && isTestRunnerProcess()) {
    return { platform, applied: false, excludedPaths: [], failedPaths: [] };
  }

  const exec = options.exec ?? defaultExec;
  const excludedPaths: string[] = [];
  const failedPaths: Array<{ path: string; error: string }> = [];

  for (const target of paths) {
    try {
      if (!existsSync(target)) {
        if (!options.createMissing) continue;
        mkdirSync(target, { recursive: true });
      }
      const marker = join(target, METADATA_NEVER_INDEX_FILE);
      if (!existsSync(marker)) {
        writeFileSync(marker, "", { flag: "wx" });
      }
      await exec("tmutil", ["addexclusion", target]);
      excludedPaths.push(target);
    } catch (error) {
      failedPaths.push({
        path: target,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    platform,
    applied: excludedPaths.length > 0,
    excludedPaths,
    failedPaths,
  };
}

export async function inspectMacosPathHygiene(
  paths: readonly string[],
  options: {
    platform?: NodeJS.Platform;
    exec?: MacosHygieneExec;
  } = {},
): Promise<MacosPathHygieneStatus[]> {
  const platform = options.platform ?? process.platform;
  const exec = options.exec ?? defaultExec;
  const results: MacosPathHygieneStatus[] = [];

  for (const target of paths) {
    const exists = existsSync(target);
    const name = basename(target);
    const isDotDir = target.split("/").filter(Boolean).some((part) => part.startsWith("."));
    const hasNoIndexSuffix = target.split("/").filter(Boolean).some((part) => part.endsWith(SPOTLIGHT_NOINDEX_SUFFIX));
    const hasMetadataNeverIndex = exists && existsSync(join(target, METADATA_NEVER_INDEX_FILE));
    let timeMachineExcluded: boolean | null = null;

    if (platform === "darwin" && exists) {
      try {
        const { stdout } = await exec("tmutil", ["isexcluded", target]);
        if (stdout.includes("[Excluded]")) timeMachineExcluded = true;
        else if (stdout.includes("[Included]")) timeMachineExcluded = false;
      } catch {
        timeMachineExcluded = null;
      }
    }

    results.push({
      path: target,
      exists,
      isDotDir,
      hasNoIndexSuffix,
      hasMetadataNeverIndex,
      timeMachineExcluded,
      spotlightSpared: isDotDir || hasNoIndexSuffix || name.endsWith(SPOTLIGHT_NOINDEX_SUFFIX),
    });
  }

  return results;
}

export function scoutStorageHygieneDirectories(
  supportPaths: Pick<OpenScoutSupportPaths, "runtimeDirectory" | "logsDirectory" | "controlHome" | "supportDirectory">,
): string[] {
  return [
    supportPaths.runtimeDirectory,
    join(supportPaths.runtimeDirectory, "codex-background-home"),
    join(supportPaths.runtimeDirectory, `codex-background-home${SPOTLIGHT_NOINDEX_SUFFIX}`),
    supportPaths.logsDirectory,
    join(supportPaths.controlHome, "history"),
    join(supportPaths.supportDirectory, `trace-archives${SPOTLIGHT_NOINDEX_SUFFIX}`),
  ];
}

export async function applyScoutStorageHygiene(
  supportPaths: Pick<OpenScoutSupportPaths, "runtimeDirectory" | "logsDirectory" | "controlHome" | "supportDirectory">,
  options: {
    platform?: NodeJS.Platform;
    exec?: MacosHygieneExec;
    allowInTests?: boolean;
  } = {},
): Promise<MacosStorageHygieneReport> {
  return applyMacosChurnExclusion(scoutStorageHygieneDirectories(supportPaths), options);
}
