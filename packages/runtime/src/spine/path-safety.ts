import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  realpathSync,
} from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";

export type SafeOpenedFile = {
  fd: number;
  size: number;
  dev: number;
  ino: number;
};

function lstatIfPresent(targetPath: string) {
  try {
    return lstatSync(targetPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/**
 * Rejects symlinks on `targetPath` itself and on any path component at or below
 * `boundaryRoot` (when `targetPath` resides inside `boundaryRoot`).
 *
 * Checking from `boundaryRoot` downward prevents false positives on OS-managed
 * top-level directory symlinks (such as `/var` -> `/private/var` in temp roots)
 * while still rejecting symlinks at `boundaryRoot`, inside `boundaryRoot`, or
 * at `targetPath` itself (including broken symlinks).
 */
export function assertNoSymlinkPath(
  targetPath: string,
  label: string,
  boundaryRoot?: string,
): void {
  const absTarget = resolve(targetPath);

  const leafStat = lstatIfPresent(absTarget);
  if (leafStat?.isSymbolicLink()) {
    throw new Error(`Refusing to follow symlink at ${label} (${targetPath}).`);
  }

  // Also check immediate parent directory even when no boundaryRoot is given.
  const parentDir = dirname(absTarget);
  if (parentDir && parentDir !== absTarget) {
    const parentStat = lstatIfPresent(parentDir);
    if (parentStat?.isSymbolicLink()) {
      throw new Error(`Refusing to follow symlinked parent directory for ${label} (${parentDir}).`);
    }
  }

  if (!boundaryRoot) return;

  const absBoundary = resolve(boundaryRoot);
  const boundaryStat = lstatIfPresent(absBoundary);
  if (boundaryStat?.isSymbolicLink()) {
    throw new Error(`Refusing to use symlinked storage root for ${label} (${boundaryRoot}).`);
  }

  // Resolve realpath of existing boundary ancestor so relative() works cleanly across /var vs /private/var.
  let effectiveBoundary = absBoundary;
  let effectiveTarget = absTarget;
  if (boundaryStat) {
    try {
      const realBoundary = realpathSync(absBoundary);
      if (absTarget === absBoundary || absTarget.startsWith(`${absBoundary}${sep}`)) {
        effectiveBoundary = realBoundary;
        effectiveTarget = join(realBoundary, relative(absBoundary, absTarget));
      }
    } catch {
      // Fall back to lexical paths.
    }
  }

  const rel = relative(effectiveBoundary, effectiveTarget);
  if (rel === "" || rel.startsWith("..") || rel.startsWith(sep)) {
    return;
  }

  const segments = rel.split(sep).filter(Boolean);
  let cursor = effectiveBoundary;
  for (const segment of segments) {
    cursor = join(cursor, segment);
    const st = lstatIfPresent(cursor);
    if (!st) break;
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to follow symlink component in ${label} (${cursor}).`);
    }
  }
}

/**
 * Validates that a Spine SQLite database path, its `-wal`/`-shm` sidecars,
 * and its content-addressed blobs directory contain no symlinks before any
 * file descriptor or directory is opened or created.
 */
export function assertSafeSpineStoragePaths(
  dbPath: string,
  blobsDir?: string | null,
  boundaryRoot?: string,
): void {
  if (dbPath === ":memory:") return;
  const root = boundaryRoot ?? dirname(resolve(dbPath));
  assertNoSymlinkPath(dbPath, "spine database", root);
  assertNoSymlinkPath(`${dbPath}-wal`, "spine WAL sidecar", root);
  assertNoSymlinkPath(`${dbPath}-shm`, "spine SHM sidecar", root);
  if (blobsDir) {
    assertNoSymlinkPath(blobsDir, "spine blobs directory", root);
  }
}

/**
 * Opens an existing file read-only with `O_NOFOLLOW` and verifies via `fstat`
 * that it is a regular file (rejecting symlinks, directories, FIFOs, sockets,
 * and devices with zero TOCTOU window).
 */
export function openRegularFileNoFollow(
  filePath: string,
  label: string,
  boundaryRoot?: string,
): SafeOpenedFile {
  assertNoSymlinkPath(filePath, label, boundaryRoot);

  const flags = constants.O_RDONLY | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0);
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ELOOP") {
      throw new Error(`Refusing to follow symlink at ${label} (${filePath}).`);
    }
    throw error;
  }

  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new Error(`Refusing to read non-regular file at ${label} (${filePath}).`);
    }
    return {
      fd,
      size: stat.size,
      dev: stat.dev,
      ino: stat.ino,
    };
  } catch (error) {
    try { closeSync(fd); } catch {}
    throw error;
  }
}
