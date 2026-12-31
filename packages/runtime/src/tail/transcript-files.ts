import { resolveTailDiscoveryCutoffMs, resolveTailDiscoveryLimit, TAIL_SHALLOW_DISCOVERY_WINDOW_MS, TAIL_METADATA_CACHE_LIMIT } from "./lifecycle-policy.js";
import type { DiscoveredTranscript, TranscriptSource } from "./types.js";
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, type Dirent, readSync, statSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { basename, join } from "node:path";

/** Optional harness stores need not exist. A present but unreadable store is a failed scan. */
export function emptyIfMissing(error: unknown): [] {
  if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return [];
  throw error;
}

export function discoveryDirectoryEntries(path: string): string[] {
  try { return readdirSync(path); }
  catch (error) { return emptyIfMissing(error); }
}

/** As discoveryDirectoryEntries, with each entry's type, so a scan need not stat every name. */
function discoveryDirectoryDirents(path: string): Dirent[] {
  try { return readdirSync(path, { withFileTypes: true }); }
  catch (error) { return emptyIfMissing(error); }
}

export function cacheMetadata<T extends TranscriptFileStat>(cache: Map<string, T>, entry: T): void {
  cache.delete(entry.path);
  cache.set(entry.path, entry);
  if (cache.size > TAIL_METADATA_CACHE_LIMIT) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
}

export function parseTimestamp(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value < 1e12 ? value * 1000 : value;
  const parsed = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

export function metadataRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

export function parseJsonRecord(text: string): Record<string, unknown> | null {
  try { return metadataRecord(JSON.parse(text)); }
  catch { return null; }
}

export function nestedRecord(record: Record<string, unknown> | null | undefined, key: string) {
  return metadataRecord(record?.[key]);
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
  for (let dir; (dir = stack.pop()) !== undefined;) {
    if (++work % batchSize === 0) yield;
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

// Cursor rotates several process logs under one app session; key those by path.
export function sessionRegistryKey({ source, sessionId, transcriptPath }: DiscoveredTranscript): string {
  return source + ":" + (source === "cursor" ? transcriptPath : sessionId?.trim() || transcriptPath);
}

function listMirrorFiles(root: string): TranscriptFileStat[] {
  const found: TranscriptFileStat[] = [];
  const labels = discoveryDirectoryEntries(root);
  for (const label of labels) {
    let names: string[] = [];
    try { names = discoveryDirectoryEntries(join(root, label)); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOTDIR") continue;
      throw error;
    }
    for (const name of names) {
      if (!name.endsWith(".jsonl")) continue;
      const path = join(root, label, name);
      try {
        const stats = statSync(path);
        if (stats.isFile()) found.push({ path, mtimeMs: stats.mtimeMs, size: stats.size });
      } catch { /* removed while listing */ }
    }
  }
  return found;
}

/** Cloud sources share the same label/session.jsonl layout, not their event formats. */
export function mirrorDiscovery(
  rootForScan: () => string | null,
  transcriptFor: (path: string, mtimeMs: number, size: number) => DiscoveredTranscript,
): Pick<TranscriptSource, "discoverProcesses" | "discoverTranscripts" | "findTranscript"> {
  return {
    discoverProcesses: () => [],
    discoverTranscripts(_, scope = "shallow") {
      const root = rootForScan();
      if (!root) return [];
      const cutoff = resolveTailDiscoveryCutoffMs(scope, { defaults: { deep: 7 * TAIL_SHALLOW_DISCOVERY_WINDOW_MS } });
      return listMirrorFiles(root)
        .filter(file => file.mtimeMs >= cutoff)
        .sort((a, b) => b.mtimeMs - a.mtimeMs)
        .slice(0, resolveTailDiscoveryLimit(scope))
        .map(file => transcriptFor(file.path, file.mtimeMs, file.size));
    },
    findTranscript(sessionRef) {
      const root = rootForScan();
      const ref = sessionRef.trim();
      if (!root || !ref || ref.includes("/") || ref.includes("..")) return null;
      const file = listMirrorFiles(root).find(file => basename(file.path, ".jsonl") === ref);
      return file ? transcriptFor(file.path, file.mtimeMs, file.size) : null;
    },
  };
}
