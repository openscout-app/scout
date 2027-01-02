import { closeSync, constants, mkdirSync, openSync, renameSync, statSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

import { isProdOpenScoutInstance, resolveOpenScoutInstanceName } from "./instance.js";
import {
  isTestRunnerProcess,
  resolveOpenScoutStateDirectory,
  resolveOpenScoutSupportPaths,
} from "./support-paths.js";

type Env = Record<string, string | undefined>;

function hasIsolatedSupportDirectory(env: Env): boolean {
  return Boolean(
    env.OPENSCOUT_SUPPORT_DIRECTORY?.trim()
    || env.OPENSCOUT_STATE_DIR?.trim()
    || env.OPENSCOUT_HOME?.trim()
    || env.SCOUT_HOME?.trim(),
  ) || !isProdOpenScoutInstance(resolveOpenScoutInstanceName(env));
}

/**
 * Where a log that several Scout processes append to lives, or null when a test
 * run would write into the installed instance's logs.
 */
export function resolveSharedLogPath(filename: string, override: string | undefined, env: Env = process.env): string | null {
  if (override?.trim()) return override.trim();
  if (isTestRunnerProcess() && !hasIsolatedSupportDirectory(env)) return null;
  const logsDirectory = env === process.env
    ? resolveOpenScoutSupportPaths().logsDirectory
    : join(resolveOpenScoutStateDirectory(env), "logs");
  return join(logsDirectory, filename);
}

/** One line, whatever the text held. */
export function logText(raw: string | undefined, maxChars = 512): string {
  const collapsed = (raw ?? "").replace(/[\r\n\t]+/g, " ").trim();
  return collapsed.length <= maxChars ? collapsed : `${collapsed.slice(0, maxChars)}...`;
}

/**
 * Appends one JSON line with `O_APPEND`, so processes can share the file. Above
 * `maxBytes` the file moves to `.1` first. Best effort: false, never a throw.
 */
export function appendSharedLog(logPath: string, record: unknown, maxBytes: number): boolean {
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    try {
      const stat = statSync(logPath);
      if (stat.isFile() && stat.size > maxBytes) renameSync(logPath, `${logPath}.1`);
    } catch {
      // The file may not exist yet, or another writer may have just rotated it.
    }
    const fd = openSync(logPath, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, 0o644);
    try {
      writeSync(fd, `${JSON.stringify(record)}\n`, undefined, "utf8");
    } finally {
      closeSync(fd);
    }
    return true;
  } catch {
    return false;
  }
}
