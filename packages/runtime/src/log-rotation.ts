import {
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { gzipSync } from "node:zlib";

export const DEFAULT_LOG_ROTATE_MAX_BYTES = 20 * 1024 * 1024; // 20 MiB
export const DEFAULT_LOG_ROTATE_MAX_FILES = 3;

export type LogRotationOptions = {
  maxBytes?: number;
  maxFiles?: number;
  compress?: boolean;
  /**
   * When true, write the rotated archive and truncate the active file in place
   * instead of renaming it. Required when a running child holds an open
   * O_APPEND descriptor to the log file (e.g. supervised-web.log).
   */
  copyTruncate?: boolean;
};

export type LogRotationResult = {
  path: string;
  rotated: boolean;
  previousBytes: number;
  archivePath?: string;
  archiveBytes?: number;
};

function rotatedPath(logPath: string, index: number, compress: boolean): string {
  return compress ? `${logPath}.${index}.gz` : `${logPath}.${index}`;
}

function shiftRotatedFiles(logPath: string, maxFiles: number, compress: boolean): void {
  const oldest = rotatedPath(logPath, maxFiles, compress);
  if (existsSync(oldest)) {
    unlinkSync(oldest);
  }
  for (let i = maxFiles - 1; i >= 1; i -= 1) {
    const src = rotatedPath(logPath, i, compress);
    const dst = rotatedPath(logPath, i + 1, compress);
    if (existsSync(src)) {
      renameSync(src, dst);
    }
  }
}

/**
 * Rotate a single log file when it meets or exceeds `maxBytes`.
 * Keeps up to `maxFiles` rotated generations (gzipped by default).
 */
export function rotateLogFileIfNeeded(
  logPath: string,
  options: LogRotationOptions = {},
): LogRotationResult {
  const maxBytes = Math.max(1, Math.floor(options.maxBytes ?? DEFAULT_LOG_ROTATE_MAX_BYTES));
  const maxFiles = Math.max(1, Math.floor(options.maxFiles ?? DEFAULT_LOG_ROTATE_MAX_FILES));
  const compress = options.compress !== false;
  const copyTruncate = options.copyTruncate === true;

  if (!existsSync(logPath)) {
    return { path: logPath, rotated: false, previousBytes: 0 };
  }

  let size = 0;
  try {
    const stat = statSync(logPath);
    if (!stat.isFile()) {
      return { path: logPath, rotated: false, previousBytes: 0 };
    }
    size = stat.size;
  } catch {
    return { path: logPath, rotated: false, previousBytes: 0 };
  }

  if (size < maxBytes) {
    return { path: logPath, rotated: false, previousBytes: size };
  }

  shiftRotatedFiles(logPath, maxFiles, compress);
  const target = rotatedPath(logPath, 1, compress);
  const tempTarget = join(dirname(logPath), `.${basename(target)}.tmp-${process.pid}-${Date.now()}`);

  if (compress) {
    const raw = readFileSync(logPath);
    const gz = gzipSync(raw, { level: 6 });
    writeFileSync(tempTarget, gz);
    renameSync(tempTarget, target);
    if (copyTruncate) {
      truncateSync(logPath, 0);
    } else {
      unlinkSync(logPath);
    }
    return {
      path: logPath,
      rotated: true,
      previousBytes: size,
      archivePath: target,
      archiveBytes: gz.byteLength,
    };
  }

  if (copyTruncate) {
    const raw = readFileSync(logPath);
    writeFileSync(tempTarget, raw);
    renameSync(tempTarget, target);
    truncateSync(logPath, 0);
    return {
      path: logPath,
      rotated: true,
      previousBytes: size,
      archivePath: target,
      archiveBytes: raw.byteLength,
    };
  }

  renameSync(logPath, target);
  return {
    path: logPath,
    rotated: true,
    previousBytes: size,
    archivePath: target,
    archiveBytes: size,
  };
}

/**
 * Rotate all `.log` files directly inside `directory` (non-recursive).
 */
export function rotateLogsInDirectory(
  directory: string,
  options: LogRotationOptions = {},
): LogRotationResult[] {
  if (!existsSync(directory)) return [];
  const results: LogRotationResult[] = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".log")) continue;
    results.push(rotateLogFileIfNeeded(join(directory, entry.name), options));
  }
  return results;
}
