import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";

const HISTORY_LIMIT = 4 * 1024 * 1024;

// Keep a ring of whole JSONL records, not an unbounded .1 backup. Both capture
// and maintenance can discover an oversized legacy file. Never read it whole.
export function trimStatuslineHistory(path: string, dryRun = false): number {
  const before = lstatSync(path, { throwIfNoEntry: false });
  if (!before?.isFile() || before.size <= HISTORY_LIMIT || before.nlink !== 1) return 0;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const file = fstatSync(fd);
    if (file.ino !== before.ino || file.size !== before.size) return 0;
    const tail = Buffer.alloc(HISTORY_LIMIT / 2);
    if (readSync(fd, tail, 0, tail.length, file.size - tail.length) !== tail.length) return 0;
    const boundary = tail.indexOf(10);
    if (tail[tail.length - 1] !== 10) return 0;
    const kept = tail.subarray(boundary + 1);
    if (!dryRun) {
      const tmp = path + "." + randomUUID();
      try {
        writeFileSync(tmp, kept, { flag: "wx", mode: 0o600 });
        const current = lstatSync(path);
        if (current.ino !== file.ino || current.size !== file.size || current.mtimeMs !== file.mtimeMs) return 0;
        renameSync(tmp, path);
      } finally {
        if (lstatSync(tmp, { throwIfNoEntry: false })) unlinkSync(tmp);
      }
    }
    return file.size - kept.length;
  } finally {
    closeSync(fd);
  }
}
