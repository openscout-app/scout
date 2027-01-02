import { closeSync, fstatSync, lstatSync, openSync, readSync, statSync, watch, type FSWatcher } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";

import { discoveryDirectoryDirents } from "./discovery-directory.js";

// Already active readers may see a previously idle writer before the
// platform reports the directory change. A hint never starts a tail reader.
const transcriptObservers = new Set<(path: string) => void>();

export function onTranscriptChange(handle: (path: string) => void) {
  transcriptObservers.add(handle);
  return () => { transcriptObservers.delete(handle); };
}

export function reportTranscriptChange(path: string) {
  for (const listener of transcriptObservers) listener(path);
}

/** Enough of the last line read to tell an appended file from a rewritten one. */
const ANCHOR_BYTES = 256;
/** First read of a head; each further one doubles. Most headers are one short line. */
const HEAD_CHUNK_BYTES = 8 * 1024;
const APPEND_CHUNK_BYTES = 1024 * 1024;
const NEWLINE = 10;

/**
 * Where a read of an append-only transcript stopped. `anchor` holds the bytes
 * just before `offset`: when they are still there, everything read so far is
 * still the file's prefix, and only what follows has to be read. A truncated,
 * rotated or rewritten file fails the comparison and is read again whole.
 */
export type ResumePoint = { offset: number; anchor: Buffer };

/** `bytes` holds the file from `bytesStart`; `offset` is a file position inside it. */
export function resumePointAt(bytes: Buffer, bytesStart: number, offset: number): ResumePoint {
  const end = offset - bytesStart;
  // Copied, so a small anchor does not keep a large read alive.
  return { offset, anchor: Buffer.from(bytes.subarray(Math.max(0, end - ANCHOR_BYTES), end)) };
}

/** Move a resume point past `bytes`, read from its offset on. */
export function advanceResumePoint(point: ResumePoint | null, bytesStart: number, bytes: Buffer): ResumePoint {
  const joined = point?.offset === bytesStart && bytes.length < ANCHOR_BYTES
    ? Buffer.concat([point.anchor, bytes])
    : bytes;
  const end = bytesStart + bytes.length;
  return resumePointAt(joined, end - joined.length, end);
}

function matchesAnchor(point: ResumePoint, bytes: Buffer): boolean {
  return bytes.length >= point.anchor.length
    && bytes.subarray(0, point.anchor.length).equals(point.anchor);
}

export type AppendedBytes = {
  /** The anchor followed by what the file gained. */
  bytes: Buffer;
  /** File position of `bytes[0]`. */
  bytesStart: number;
};

/** What the file holds past the resume point, or null when it is no longer the same content. */
export async function readAppended(
  handle: FileHandle,
  point: ResumePoint,
  size: number,
): Promise<AppendedBytes | null> {
  if (size < point.offset) return null;
  const bytesStart = point.offset - point.anchor.length;
  const bytes = await readRange(handle, bytesStart, size);
  return matchesAnchor(point, bytes) ? { bytes, bytesStart } : null;
}

export async function readRange(handle: FileHandle, start: number, end: number): Promise<Buffer> {
  const buffer = Buffer.allocUnsafe(Math.max(0, end - start));
  let filled = 0;
  while (filled < buffer.length) {
    const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, start + filled);
    if (bytesRead <= 0) break;
    filled += bytesRead;
  }
  return buffer.subarray(0, filled);
}

/** One non-empty line: its file positions, without the newline. */
export type LineSpan = { start: number; end: number; text: string; terminated: boolean };

/** Lines from `from` (an index into `bytes`) on. Only the last one can be unterminated. */
export function splitLineSpans(bytes: Buffer, bytesStart: number, from = 0): LineSpan[] {
  const lines: LineSpan[] = [];
  let start = from;
  while (start < bytes.length) {
    const newline = bytes.indexOf(NEWLINE, start);
    const end = newline < 0 ? bytes.length : newline;
    if (end > start) {
      lines.push({
        start: bytesStart + start,
        end: bytesStart + end,
        text: bytes.toString("utf8", start, end),
        terminated: newline >= 0,
      });
    }
    start = end + 1;
  }
  return lines;
}

/** File position just past the last newline in `bytes`, or null when there is none. */
export function offsetPastLastNewline(bytes: Buffer, bytesStart: number): number | null {
  const newline = bytes.lastIndexOf(NEWLINE);
  return newline < 0 ? null : bytesStart + newline + 1;
}

/**
 * Give `visit` each line in the file's first `maxBytes` until it returns true.
 * Harness headers sit in the first line or two, so this seldom reads more than
 * a chunk, instead of decoding the whole head.
 */
export function visitHeadLines(filePath: string, maxBytes: number, visit: (line: string) => boolean): void {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    let pending = Buffer.alloc(0);
    let offset = 0;
    while (offset < maxBytes) {
      const chunk = Buffer.allocUnsafe(Math.min(Math.max(HEAD_CHUNK_BYTES, offset), maxBytes - offset));
      const bytesRead = readSync(fd, chunk, 0, chunk.length, offset);
      if (bytesRead <= 0) break;
      offset += bytesRead;
      pending = Buffer.concat([pending, chunk.subarray(0, bytesRead)]);
      let start = 0;
      for (let end = pending.indexOf(NEWLINE); end >= 0; end = pending.indexOf(NEWLINE, start)) {
        if (visit(pending.toString("utf8", start, end))) return;
        start = end + 1;
      }
      pending = pending.subarray(start);
    }
    if (pending.length > 0) visit(pending.toString("utf8"));
  } catch {
    // Missing or unreadable: the caller keeps what it could learn elsewhere.
  } finally {
    closeQuietly(fd);
  }
}

/** The file's first bytes, for telling whether its header is still the one already read. */
export function readHeadBytes(filePath: string, length = ANCHOR_BYTES): Buffer | null {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const buffer = Buffer.alloc(length);
    return buffer.subarray(0, readSync(fd, buffer, 0, length, 0));
  } catch {
    return null;
  } finally {
    closeQuietly(fd);
  }
}

/** A resume point in one particular file: what it summarizes reaches back to that file's start. */
export type FollowPoint = ResumePoint & { dev: number; ino: number };

/**
 * Follow an append-only file synchronously: visit each line past `point`, in
 * order, and return where to continue. `restart` runs first when the file was
 * replaced or there is no point yet. An unterminated last line is visited
 * again once it is complete, unless `visit` reports it already was.
 */
export function visitAppendedLines(
  filePath: string,
  point: FollowPoint | null,
  restart: () => void,
  visit: (line: string) => boolean,
): FollowPoint {
  const fd = openSync(filePath, "r");
  try {
    const { size, dev, ino } = fstatSync(fd);
    let from: ResumePoint | null = point && point.dev === dev && point.ino === ino ? point : null;
    if (from) {
      const anchor = Buffer.alloc(from.anchor.length);
      const start = from.offset - anchor.length;
      const intact = size >= from.offset
        && readSync(fd, anchor, 0, anchor.length, start) === anchor.length
        && anchor.equals(from.anchor);
      if (!intact) from = null;
    }
    if (!from) restart();

    let settled: ResumePoint = from ?? { offset: 0, anchor: Buffer.alloc(0) };
    // `pending` begins at the settled offset, preceded by its anchor.
    let pending = settled.anchor;
    let position = settled.offset;
    while (position < size) {
      const chunk = Buffer.allocUnsafe(Math.min(APPEND_CHUNK_BYTES, size - position));
      const bytesRead = readSync(fd, chunk, 0, chunk.length, position);
      if (bytesRead <= 0) break;
      position += bytesRead;
      const lineFrom = settled.anchor.length;
      const bytesStart = settled.offset - lineFrom;
      pending = Buffer.concat([pending, chunk.subarray(0, bytesRead)]);
      let start = lineFrom;
      for (let end = pending.indexOf(NEWLINE, start); end >= 0; end = pending.indexOf(NEWLINE, start)) {
        if (end > start) visit(pending.toString("utf8", start, end));
        start = end + 1;
      }
      if (start > lineFrom) {
        settled = resumePointAt(pending, bytesStart, bytesStart + start);
        pending = Buffer.concat([settled.anchor, pending.subarray(start)]);
      }
    }
    if (pending.length > settled.anchor.length && visit(pending.toString("utf8", settled.anchor.length))) {
      settled = resumePointAt(pending, settled.offset - settled.anchor.length, position);
    }
    return { offset: settled.offset, anchor: settled.anchor, dev, ino };
  } finally {
    closeQuietly(fd);
  }
}

function closeQuietly(fd: number | null): void {
  if (fd == null) return;
  try {
    closeSync(fd);
  } catch {
    /* already closed */
  }
}

export type TranscriptFileStat = { path: string; mtimeMs: number; size: number };

/**
 * Every file under `root` that `matches` by name and changed since `cutoff`.
 * Directory entries already say what is a file, so only matching names cost a
 * stat; a session folder holds many files that are not transcripts. Links are
 * followed unless `followLinks` is false.
 */
export function walkRecentFiles(
  root: string,
  cutoff: number,
  matches: (name: string) => boolean,
  options: { followLinks?: boolean } = {},
): TranscriptFileStat[] {
  const walk = recentFileBatches(root, cutoff, matches, options.followLinks ?? true);
  let step = walk.next();
  while (!step.done) step = walk.next();
  return step.value;
}

/** Give broker probes an event-loop turn between batches, even in trees with no matches. */
export async function walkRecentFilesAsync(
  root: string,
  cutoff: number,
  matches: (name: string) => boolean,
): Promise<TranscriptFileStat[]> {
  const walk = recentFileBatches(root, cutoff, matches, true);
  for (;;) {
    const step = walk.next();
    if (step.done) return step.value;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function* recentFileBatches(
  root: string,
  cutoff: number,
  matches: (name: string) => boolean,
  followLinks: boolean,
): Generator<void, TranscriptFileStat[]> {
  // Count both directory reads and entries so empty folders and wide folders both yield.
  const batchSize = 64;
  let work = 0;
  const found: TranscriptFileStat[] = [];
  const stack = [root];
  while (stack.length > 0) {
    if (++work % batchSize === 0) yield;
    const dir = stack.pop()!;
    for (const entry of discoveryDirectoryDirents(dir)) {
      if (++work % batchSize === 0) yield;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(path);
        continue;
      }
      const known = entry.isFile();
      if (known && !matches(entry.name)) continue;
      if (entry.isSymbolicLink() && !followLinks) continue;
      let stats;
      try {
        stats = followLinks ? statSync(path) : lstatSync(path);
      } catch {
        continue;
      }
      if (stats.isDirectory()) {
        stack.push(path);
        continue;
      }
      if (!followLinks && !stats.isFile()) continue;
      if (!matches(entry.name) || stats.mtimeMs < cutoff) continue;
      found.push({ path, mtimeMs: stats.mtimeMs, size: stats.size });
    }
  }
  return found;
}

type Transcript = {
  source: { name: string };
  transcriptPath: string;
  storeWatchPath?: string | null;
};

// Only share known rollout folders. Store-backed sessions watch a separate
// file, and a shared directory must never discover or open an unknown path.
function folder(row: Transcript): string | undefined {
  if (row.storeWatchPath || (row.source.name !== "codex" && row.source.name !== "claude")) return;
  if (isAbsolute(row.transcriptPath) && row.transcriptPath.endsWith(".jsonl")) return dirname(row.transcriptPath);
}

type Group<T> = { handle: FSWatcher; files: Map<string, Set<T>> };

function closeWatch(handle: FSWatcher) {
  try {
    handle.close();
  } catch {
    // An OS error or a concurrent close may have released the handle.
  }
}

/** Keep direct watches for small inventories. Under pressure, count a
 * directory of related transcripts once against the same handle budget. */
export class TranscriptWatches<T extends Transcript> {
  private readonly groups = new Map<T | string, Group<T>>();
  private readonly assigned = new Map<T, T | string>();

  constructor(private readonly limit: number, private readonly changed: (row: T) => void) {}
  get size() { return this.groups.size; }

  reconcile(ranked: readonly T[]) {
    const counts = new Map<string, number>();
    if (ranked.length > this.limit) {
      for (const row of ranked) {
        const dir = folder(row);
        if (dir) counts.set(dir, (counts.get(dir) ?? 0) + 1);
      }
    }
    // Take the highest-ranked watch targets, then keep every sibling
    // covered by one of them, even at the end of the ranking.
    const wanted = new Map<T, T | string>();
    const keys = new Set<T | string>();
    for (const row of ranked) {
      const dir = counts.size ? folder(row) : undefined;
      const key = dir && (counts.get(dir) ?? 0) > 1 ? dir : row;
      if (keys.size >= this.limit && !keys.has(key)) continue;
      wanted.set(row, key);
      keys.add(key);
    }
    for (const [row, key] of this.assigned) if (wanted.get(row) !== key) this.remove(row);
    const failed = new Set<string>();
    for (const [row, key] of wanted) {
      if (this.assigned.has(row)) continue;
      if (typeof key === "string" && !failed.has(key)) {
        if (this.attach(row, key)) continue;
        failed.add(key);
      }
      this.attach(row, row);
    }
  }

  add(row: T) {
    const dir = folder(row);
    this.attach(row, dir && this.groups.has(dir) ? dir : row);
  }

  private attach(row: T, key: T | string): boolean {
    if (this.assigned.has(row)) return true;
    let group = this.groups.get(key);
    if (!group) {
      if (this.groups.size >= this.limit) return false;
      const path = typeof key === "string" ? key : row.storeWatchPath ?? row.transcriptPath;
      try {
        const handle = watch(path, { persistent: false }, (event, name) => {
          const current = this.groups.get(key);
          if (current?.handle !== handle) return;
          if (typeof key !== "string") {
            // After an atomic replacement the old inode is no longer useful.
            if (event === "rename") this.remove(key);
            this.changed(key);
          } else if (name) {
            // An ambiguous event waits for normal reconciliation.
            for (const member of current.files.get(name) ?? []) this.changed(member);
          }
        });
        const forget = () => {
          const current = this.groups.get(key);
          if (current?.handle !== handle) return;
          this.groups.delete(key);
          for (const members of current.files.values()) {
            for (const member of members) this.assigned.delete(member);
          }
        };
        handle.on("error", () => {
          forget();
          closeWatch(handle);
        });
        handle.once("close", forget);
        group = { handle, files: new Map() };
        this.groups.set(key, group);
      } catch {
        // Retry a file watch if the directory cannot be observed. If both
        // fail the ordinary periodic pump still owns repair.
        return false;
      }
    }
    const name = basename(row.transcriptPath);
    let members = group.files.get(name);
    if (!members) {
      members = new Set();
      group.files.set(name, members);
    }
    members.add(row);
    this.assigned.set(row, key);
    return true;
  }

  remove(row: T) {
    const key = this.assigned.get(row);
    if (!key) return;
    this.assigned.delete(row);
    const group = this.groups.get(key)!;
    const name = basename(row.transcriptPath);
    const members = group.files.get(name)!;
    members.delete(row);
    if (!members.size) group.files.delete(name);
    if (!group.files.size) {
      this.groups.delete(key);
      closeWatch(group.handle);
    }
  }
}
