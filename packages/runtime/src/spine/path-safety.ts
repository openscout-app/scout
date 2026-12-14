import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
} from "node:fs";
import { parse, resolve, sep } from "node:path";

export type SafeOpenedFile = {
  fd: number;
  size: number;
  dev: number;
  ino: number;
};

export type ExpectedPathKind = "file" | "dir" | "any";

const MACOS_ROOT_SYSTEM_SYMLINKS = new Map<string, string>([
  ["/var", "private/var"],
  ["/tmp", "private/tmp"],
  ["/etc", "private/etc"],
]);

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

function isAllowedOsSystemSymlink(pathSoFar: string, depth: number): boolean {
  if (process.platform !== "darwin" || depth !== 1) return false;
  const expectedTarget = MACOS_ROOT_SYSTEM_SYMLINKS.get(pathSoFar);
  if (!expectedTarget) return false;
  try {
    const linkTarget = readlinkSync(pathSoFar);
    return linkTarget === expectedTarget || linkTarget === `/${expectedTarget}`;
  } catch {
    return false;
  }
}

/**
 * Walks EVERY ancestor component from filesystem root down to `targetPath`,
 * rejecting symlinks at any depth (except verified macOS root-level OS
 * directory symlinks `/var`, `/tmp`, `/etc`).
 *
 * Also validates existing leaf file type when `expectedKind` is `"file"` or
 * `"dir"`, rejecting FIFOs, sockets, devices, or mismatched node types before
 * any descriptor is opened or created.
 */
export function assertNoSymlinkPath(
  targetPath: string,
  label: string,
  expectedKind: ExpectedPathKind = "any",
): void {
  const absTarget = resolve(targetPath);
  const parsed = parse(absTarget);
  const root = parsed.root || sep;
  const remainder = absTarget.slice(root.length);
  const segments = remainder.split(sep).filter(Boolean);

  let cursor = root;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    cursor = cursor === root ? `${root}${seg}` : `${cursor}${sep}${seg}`;
    const isLeaf = i === segments.length - 1;
    const st = lstatIfPresent(cursor);
    if (!st) {
      // Non-existent intermediate/leaf path — nothing further down can exist.
      return;
    }
    if (st.isSymbolicLink()) {
      if (!isLeaf && isAllowedOsSystemSymlink(cursor, i + 1)) {
        continue;
      }
      throw new Error(`Refusing to follow symlink at ${label} (${cursor}).`);
    }
    if (!isLeaf) {
      if (!st.isDirectory()) {
        throw new Error(`Refusing to traverse non-directory ancestor for ${label} (${cursor}).`);
      }
      continue;
    }
    // Leaf exists and is not a symlink — enforce expected file/directory type.
    if (expectedKind === "file" && !st.isFile()) {
      throw new Error(`Refusing to use non-regular file at ${label} (${cursor}).`);
    }
    if (expectedKind === "dir" && !st.isDirectory()) {
      throw new Error(`Refusing to use non-directory at ${label} (${cursor}).`);
    }
  }
}

/**
 * Validates that a broker journal path and all of its ancestors contain no
 * symlinks and that an existing journal is a regular file (never a FIFO/device).
 */
export function assertSafeJournalPath(journalPath: string): void {
  assertNoSymlinkPath(journalPath, "broker journal", "file");
}

/**
 * Validates that a Spine SQLite database path, its `-wal`/`-shm` sidecars,
 * and its content-addressed blobs directory contain no ancestor or leaf
 * symlinks and no non-regular files (e.g. FIFOs) before opening or creating.
 */
export function assertSafeSpineStoragePaths(
  dbPath: string,
  blobsDir?: string | null,
): void {
  if (dbPath === ":memory:") return;
  assertNoSymlinkPath(dbPath, "spine database", "file");
  assertNoSymlinkPath(`${dbPath}-wal`, "spine WAL sidecar", "file");
  assertNoSymlinkPath(`${dbPath}-shm`, "spine SHM sidecar", "file");
  if (blobsDir) {
    assertNoSymlinkPath(blobsDir, "spine blobs directory", "dir");
  }
}

/**
 * Opens an existing file read-only with `O_NOFOLLOW | O_NONBLOCK` (so a FIFO
 * never hangs `open()`) and verifies via `fstat` that it is a regular file
 * (rejecting symlinks, directories, FIFOs, sockets, and devices with zero
 * TOCTOU window).
 */
export function openRegularFileNoFollow(
  filePath: string,
  label: string,
): SafeOpenedFile {
  assertNoSymlinkPath(filePath, label, "file");

  const flags = constants.O_RDONLY
    | (typeof constants.O_NOFOLLOW === "number" ? constants.O_NOFOLLOW : 0)
    | (typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0);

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
