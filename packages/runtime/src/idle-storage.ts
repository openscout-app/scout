import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, linkSync, lstatSync, renameSync, unlinkSync, type Stats } from "node:fs";
import { lstat, readdir, statfs, unlink, utimes } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";
import * as zlib from "node:zlib";

import { assertNoSymlinkPath } from "./spine/path-safety.js";
import { execSystemFile } from "./system-probes/exec.js";

export type IdleProbe = (paths: string[]) => Promise<boolean>;

// A missing tool, timeout, inaccessible file or partial result is NOT proof
// that a worker has exited. Probe the main file and all present sidecars.
export const filesIdle: IdleProbe = async paths => {
  try {
    await execSystemFile("lsof", ["-nP", "-t", "--", ...paths], { timeoutMs: 3000, maxStdoutBytes: 4096 });
    return false;
  } catch (error) {
    const failure = error as { exitCode?: number; stderr?: string };
    return failure.exitCode === 1 && !failure.stderr?.trim();
  }
};

// Recheck at publication too: a worker may start during a long pack.
// Ignore stale writer locks only when lsof positively confirms they are idle.
export function codexIdleProbe(home: string, idle: IdleProbe): IdleProbe {
  return async paths => {
    try {
      const probes = new Set(paths);
      const locks = assertNoSymlinkPath(join(home, "thread-writer-locks"), "Codex locks", "dir");
      if (lstatSync(locks, { throwIfNoEntry: false })) {
        for (const name of await readdir(locks)) probes.add(join(locks, name));
      }
      for (const name of await readdir(home)) {
        if (/\.sqlite(?:-wal|-shm|-journal)?$/u.test(name)) probes.add(join(home, name));
      }
      for (const path of probes) {
        if (!lstatSync(path).isFile()) return false;
      }
      return await idle([...probes]);
    } catch {
      return false;
    }
  };
}

export function unchanged(path: string, before: Stats): boolean {
  const now = lstatSync(path, { throwIfNoEntry: false });
  return !!now?.isFile() && now.nlink === 1 && now.dev === before.dev && now.ino === before.ino
    && now.size === before.size && now.mtimeMs === before.mtimeMs;
}

// Pending hooks are not disposable, even after SessionEnd. Move them out
// of the append path, retaining a drainable queue. Codex itself reads native
// .jsonl.zst siblings. Neither archive enters the generic LRU.
export async function packIdleFile(
  path: string, before: Stats, spool: boolean, idle: IdleProbe, signal?: AbortSignal,
): Promise<{ archivePath: string; afterBytes: number } | null> {
  const archivePath = spool
    ? join(dirname(path), `.cold-${Math.floor(before.mtimeMs)}-${randomUUID()}.ndjson.gz`)
    : path + ".zst";
  const temp = archivePath + "." + randomUUID();
  try {
    if (!unchanged(path, before) || lstatSync(archivePath, { throwIfNoEntry: false })) return null;
    const original = createHash("sha256");
    const compressor = spool ? zlib.createGzip() : zlib.createZstdCompress();
    const input = createReadStream(path);
    input.on("data", chunk => original.update(chunk));
    await pipeline(input, compressor,
      createWriteStream(temp, { flags: "wx", mode: 0o600 }), { signal });
    const afterBytes = (await lstat(temp)).size;
    if (afterBytes >= before.size) return null;
    const check = createHash("sha256");
    await pipeline(createReadStream(temp), spool ? zlib.createGunzip() : zlib.createZstdDecompress(), check, { signal });
    if (!original.digest().equals(check.digest())) return null;
    await utimes(temp, before.atime, before.mtime);
    if (!(await idle([path])) || !unchanged(path, before)) return null;
    signal?.throwIfAborted();
    // Claim the append name first. Even a crash leaves a drainable raw queue.
    let source = path;
    if (spool) {
      source = join(dirname(path), `.pending-${randomUUID()}.ndjson`);
      renameSync(path, source);
      // A hook could have opened the old inode just before the rename.
      // No new hook can open it now. On doubt, leave it for the normal drain.
      if (!(await idle([source])) || !unchanged(source, before)) return null;
    }
    linkSync(temp, archivePath); // never clobber an existing archive
    try {
      unlinkSync(source);
    } catch (error) {
      // A concurrent drain may have claimed the raw queue.
      unlinkSync(archivePath);
      throw error;
    }
    return { archivePath, afterBytes };
  } catch {
    signal?.throwIfAborted();
    return null;
  } finally {
    await unlink(temp).catch(() => {});
  }
}

// Codex owns the rows. A size threshold is a trigger to reclaim slack, not
// permission to drop live thread projections or rename an SQLite file out
// from under its WAL. Run the potentially large rewrite off the broker loop.
export async function vacuumIdleCodex(
  path: string, before: Stats, idle: IdleProbe, dryRun: boolean,
): Promise<number> {
  try {
    const limit = (basename(path).startsWith("logs_") ? 8 : 32) * 1024 * 1024;
    if (before.size <= limit || before.nlink !== 1) return 0;
    const files = [path];
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      const sidecar = assertNoSymlinkPath(path + suffix, "Codex sidecar", "file");
      const st = lstatSync(sidecar, { throwIfNoEntry: false });
      if (st && (st.nlink !== 1 || st.size > 0)) return 0;
      if (st) files.push(sidecar);
    }
    const fs = await statfs(dirname(path));
    if (fs.bavail * fs.bsize < before.size * 2 || !(await idle(files)) || !unchanged(path, before)) return 0;
    const url = pathToFileURL(path).href;
    const args = ["-batch", "-bail", "-init", "/dev/null"];
    const { stdout } = await execSystemFile("sqlite3", [...args, url + "?immutable=1",
      "SELECT page_size * freelist_count FROM pragma_page_size, pragma_freelist_count;"], { timeoutMs: 3000 });
    const free = Number(stdout.trim());
    if (!Number.isSafeInteger(free) || free < 1024 * 1024) return 0;
    if (dryRun) return free;
    if (!(await idle(files)) || !unchanged(path, before)) return 0;
    await execSystemFile("sqlite3", [...args, url + "?mode=rw",
      "PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; VACUUM;"],
      { timeoutMs: 60_000 });
    return Math.max(0, before.size - (await lstat(path)).size);
  } catch {
    return 0;
  }
}
