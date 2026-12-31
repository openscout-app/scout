import { closeSync, fstatSync, openSync, readSync } from "node:fs";

const CHUNK_BYTES = 256 * 1024;
const PAGE_BYTES = 4 * 1024 * 1024;
// Keep only counts. A polled transcript can be hundreds of MB and contain
// private prompts. Neither the text nor an offset per line belongs in a cache.
const counts = new Map<string, number>();

function readAt(fd: number, buffer: Buffer, offset: number, length: number) {
  for (let done = 0; done < length;) {
    const n = readSync(fd, buffer, done, length - done, offset + done);
    if (!n) throw new Error("Transcript truncated during read");
    done += n;
  }
}

// Scan backwards in bytes so even an unterminated, multi-chunk attachment
// never has to be buffered to find the next record. Blank lines have never
// counted towards the phone's before cursor or stable step ids.
function* records(fd: number, size: number) {
  const chunk = Buffer.allocUnsafe(CHUNK_BYTES);
  let end = size;
  let nonblank = false;
  for (let pos = size; pos > 0;) {
    const length = Math.min(pos, CHUNK_BYTES);
    pos -= length;
    readAt(fd, chunk, pos, length);
    let right = length;
    while (right > 0) {
      const newline = chunk.lastIndexOf(10, right - 1);
      for (let i = newline + 1; !nonblank && i < right; i++) {
        const byte = chunk[i];
        nonblank = byte !== 32 && (byte < 9 || byte > 13);
      }
      if (newline < 0) break;
      if (nonblank) yield { start: pos + newline + 1, end };
      nonblank = false;
      end = pos + newline;
      right = newline;
    }
  }
  if (nonblank) yield { start: 0, end };
}

export function readTranscriptPage(path: string, options: {
  before?: number;
  limit: number;
  project?: (line: string, index: number) => string | null;
  checkOlderMatches?: boolean;
}) {
  const fd = openSync(path, "r");
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error("Expected a transcript file");
    const key = [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
    let lineCount = counts.get(key);
    if (lineCount === undefined) {
      lineCount = 0;
      for (const _ of records(fd, stat.size)) lineCount++;
      if (counts.size >= 64) {
        for (const oldest of counts.keys()) { counts.delete(oldest); break; }
      }
      counts.set(key, lineCount);
    }
    let start = Math.min(options.before ?? lineCount, lineCount);
    let index = lineCount;
    let hasOlder = false;
    let bytes = 0;
    let skippedOversize = 0;
    const lines: string[] = [];
    let buffer = Buffer.allocUnsafe(0);
    for (const record of records(fd, stat.size)) {
      if (--index >= start) continue;
      const length = record.end - record.start;
      let line: string | null = null;
      if (length <= PAGE_BYTES) {
        if (length > buffer.length) buffer = Buffer.allocUnsafe(Math.max(length, CHUNK_BYTES));
        readAt(fd, buffer, record.start, length);
        const raw = buffer.toString("utf8", 0, length);
        line = options.project ? options.project(raw, index) : raw;
      }
      const cost = line === null ? 0 : Buffer.byteLength(line);
      const oversize = length > PAGE_BYTES || cost > PAGE_BYTES;
      // Message-only pages peek past the cursor for one more matching row.
      if (lines.length === options.limit) {
        if (line === null || oversize) continue;
        hasOlder = true;
        break;
      }
      if (oversize) {
        skippedOversize++;
      } else if (line !== null) {
        if (bytes + cost > PAGE_BYTES) {
          hasOlder = true;
          break; // Leave this row for the next page.
        }
        lines.push(line);
        bytes += cost;
      }
      start = index;
      if (lines.length === options.limit && !options.checkOlderMatches) {
        hasOlder = start > 0;
        break;
      }
    }
    return { lineCount, lines: lines.reverse(), start, hasOlder, ...(skippedOversize ? { skippedOversize } : {}) };
  } finally {
    closeSync(fd);
  }
}

// Session previews also reconstruct observe events before requesting a page.
// Match Tail's session read window and never parse the front of a split row.
// A caller asking for an exact snapshot must not receive a partial replay.
export const REPLAY_BYTES = 8 * 1024 * 1024;

export function readTranscriptReplay(path: string, mode: "recent" | "full"): string {
  const fd = openSync(path, "r");
  try {
    const { size } = fstatSync(fd);
    if (size > REPLAY_BYTES && mode === "full") {
      throw new Error("Transcript exceeds the 8 MiB replay limit. Use history.read to page through it.");
    }
    const offset = Math.max(0, size - REPLAY_BYTES - 1);
    const buffer = Buffer.allocUnsafe(size - offset);
    readAt(fd, buffer, offset, buffer.length);
    if (size <= REPLAY_BYTES) return buffer.toString("utf8");
    const boundary = buffer.indexOf(10);
    return boundary < 0 ? "" : buffer.toString("utf8", boundary + 1);
  } finally {
    closeSync(fd);
  }
}
