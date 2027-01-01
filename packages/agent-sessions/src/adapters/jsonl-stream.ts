import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { normalize, sep } from "node:path";
import type { ObservedHarnessSourceRef } from "../protocol/primitives.js";
import { isRecord as isObject, stringValue } from "../protocol/normalizer.js";

export const DEFAULT_JSONL_CHUNK_BYTES = 64 * 1024;
export const DEFAULT_MAX_JSONL_LINE_BYTES = 512 * 1024;
export const DEFAULT_OVERSIZED_PREFIX_BYTES = 4 * 1024;
export const DEFAULT_OVERSIZED_TAIL_BYTES = 1024;

export type FileStatSignature = {
  mtimeMs: number;
  size: number;
  ino: number;
};

export function statFileSignature(path: string): FileStatSignature | null {
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return null;
    return {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      ino: stat.ino,
    };
  } catch {
    return null;
  }
}

type CacheEntry<T> = FileStatSignature & {
  value: T;
};

/**
 * Small bounded LRU cache keyed by file path and validated against
 * `(mtimeMs, size, ino)` so repeated topology scans skip unchanged files.
 */
export class BoundedFileCache<T> {
  private readonly entries = new Map<string, CacheEntry<T>>();
  private readonly maxEntries: number;

  constructor(maxEntries = 256) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  get(path: string, sig: FileStatSignature): T | undefined {
    const entry = this.entries.get(path);
    if (!entry) return undefined;
    if (entry.mtimeMs !== sig.mtimeMs || entry.size !== sig.size || entry.ino !== sig.ino) {
      this.entries.delete(path);
      return undefined;
    }
    this.entries.delete(path);
    this.entries.set(path, entry);
    return entry.value;
  }

  set(path: string, sig: FileStatSignature, value: T): void {
    if (this.entries.has(path)) {
      this.entries.delete(path);
    } else if (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(path, {
      mtimeMs: sig.mtimeMs,
      size: sig.size,
      ino: sig.ino,
      value,
    });
  }

  clear(): void {
    this.entries.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}

export type StreamJsonlHandlers = {
  /**
   * Called with a trimmed, non-empty line buffer (`<= maxLineBytes`).
   * The buffer is only valid for the duration of the callback (do not retain it).
   * Return `false` to stop reading the file immediately.
   */
  onLine: (line: Buffer) => boolean | void;
  /**
   * Called for a non-empty line whose byte length exceeded `maxLineBytes`.
   * Receives bounded prefix and tail slices instead of allocating the full line.
   * Return `false` to stop reading the file immediately.
   */
  onOversizedLine?: (prefix: Buffer, tail: Buffer, totalBytes: number) => boolean | void;
};

export type StreamJsonlOptions = {
  chunkBytes?: number;
  maxLineBytes?: number;
  oversizedPrefixBytes?: number;
  oversizedTailBytes?: number;
};

const sharedReadBuffer = Buffer.allocUnsafe(DEFAULT_JSONL_CHUNK_BYTES);
const sharedLineBuffer = Buffer.allocUnsafe(DEFAULT_MAX_JSONL_LINE_BYTES);
const sharedPrefixBuffer = Buffer.allocUnsafe(DEFAULT_OVERSIZED_PREFIX_BYTES);
const sharedTailBuffer = Buffer.allocUnsafe(DEFAULT_OVERSIZED_TAIL_BYTES);
let sharedBuffersInUse = false;

function isAsciiWhitespace(byte: number): boolean {
  return byte === 0x20 || byte === 0x09 || byte === 0x0d;
}

function trimBufferSlice(buf: Buffer): Buffer {
  let start = 0;
  let end = buf.length;
  while (start < end && isAsciiWhitespace(buf[start])) start += 1;
  while (end > start && isAsciiWhitespace(buf[end - 1])) end -= 1;
  return start === 0 && end === buf.length ? buf : buf.subarray(start, end);
}

function appendRollingTail(
  tailBuf: Buffer,
  tailLen: number,
  chunk: Buffer,
): number {
  const cap = tailBuf.length;
  if (chunk.length >= cap) {
    chunk.copy(tailBuf, 0, chunk.length - cap, chunk.length);
    return cap;
  }
  const combined = tailLen + chunk.length;
  if (combined <= cap) {
    chunk.copy(tailBuf, tailLen, 0, chunk.length);
    return combined;
  }
  const drop = combined - cap;
  tailBuf.copyWithin(0, drop, tailLen);
  const keep = tailLen - drop;
  chunk.copy(tailBuf, keep, 0, chunk.length);
  return cap;
}

/**
 * Streams newline-delimited bytes from a file using fixed reusable scratch buffers
 * (zero per-line Buffer allocations). Lines up to `maxLineBytes` are delivered whole;
 * lines exceeding `maxLineBytes` are never fully materialized in memory.
 * Yields after each processed chunk. Drain or close the iterator to release
 * the file descriptor and scratch buffers.
 */
export function* streamJsonlLineSteps(
  path: string,
  handlers: StreamJsonlHandlers,
  options: StreamJsonlOptions = {},
): Generator<void, boolean> {
  const chunkBytes = Math.max(4096, options.chunkBytes ?? DEFAULT_JSONL_CHUNK_BYTES);
  const maxLineBytes = Math.max(4096, options.maxLineBytes ?? DEFAULT_MAX_JSONL_LINE_BYTES);
  const prefixCap = Math.min(maxLineBytes, Math.max(256, options.oversizedPrefixBytes ?? DEFAULT_OVERSIZED_PREFIX_BYTES));
  const tailCap = Math.min(maxLineBytes, Math.max(256, options.oversizedTailBytes ?? DEFAULT_OVERSIZED_TAIL_BYTES));

  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch {
    return false;
  }

  const canUseShared =
    !sharedBuffersInUse
    && chunkBytes <= sharedReadBuffer.length
    && maxLineBytes <= sharedLineBuffer.length
    && prefixCap <= sharedPrefixBuffer.length
    && tailCap <= sharedTailBuffer.length;

  const readBuf = canUseShared ? sharedReadBuffer.subarray(0, chunkBytes) : Buffer.allocUnsafe(chunkBytes);
  const lineBuf = canUseShared ? sharedLineBuffer.subarray(0, maxLineBytes) : Buffer.allocUnsafe(maxLineBytes);
  const prefixBuf = canUseShared ? sharedPrefixBuffer.subarray(0, prefixCap) : Buffer.allocUnsafe(prefixCap);
  const tailBuf = canUseShared ? sharedTailBuffer.subarray(0, tailCap) : Buffer.allocUnsafe(tailCap);
  if (canUseShared) sharedBuffersInUse = true;

  let pendingBytes = 0;
  let oversized = false;
  let oversizedTotalBytes = 0;
  let oversizedPrefixLen = 0;
  let oversizedTailLen = 0;

  const enterOversized = (nextSlice: Buffer): void => {
    oversized = true;
    const existing = lineBuf.subarray(0, pendingBytes);
    let prefixFilled = Math.min(existing.length, prefixCap);
    if (prefixFilled > 0) {
      existing.copy(prefixBuf, 0, 0, prefixFilled);
    }
    if (prefixFilled < prefixCap && nextSlice.length > 0) {
      const take = Math.min(nextSlice.length, prefixCap - prefixFilled);
      nextSlice.copy(prefixBuf, prefixFilled, 0, take);
      prefixFilled += take;
    }

    let tailFilled = 0;
    if (existing.length > 0) {
      tailFilled = appendRollingTail(tailBuf, tailFilled, existing);
    }
    if (nextSlice.length > 0) {
      tailFilled = appendRollingTail(tailBuf, tailFilled, nextSlice);
    }

    oversizedTotalBytes = pendingBytes + nextSlice.length;
    oversizedPrefixLen = prefixFilled;
    oversizedTailLen = tailFilled;
    pendingBytes = 0;
  };

  const resetLine = (): void => {
    pendingBytes = 0;
    oversized = false;
    oversizedTotalBytes = 0;
    oversizedPrefixLen = 0;
    oversizedTailLen = 0;
  };

  const emitLine = (finalSlice: Buffer): boolean => {
    if (oversized) {
      if (finalSlice.length > 0) {
        oversizedTotalBytes += finalSlice.length;
        oversizedTailLen = appendRollingTail(tailBuf, oversizedTailLen, finalSlice);
      }
      const prefix = trimBufferSlice(prefixBuf.subarray(0, oversizedPrefixLen));
      const tail = trimBufferSlice(tailBuf.subarray(0, oversizedTailLen));
      const total = oversizedTotalBytes;
      resetLine();
      if (total === 0 || (prefix.length === 0 && tail.length === 0)) {
        return true;
      }
      return handlers.onOversizedLine?.(prefix, tail, total) !== false;
    }

    if (pendingBytes === 0) {
      if (finalSlice.length > maxLineBytes) {
        enterOversized(finalSlice);
        return emitLine(Buffer.alloc(0));
      }
      const trimmed = trimBufferSlice(finalSlice);
      if (trimmed.length === 0) return true;
      return handlers.onLine(trimmed) !== false;
    }

    if (pendingBytes + finalSlice.length > maxLineBytes) {
      enterOversized(finalSlice);
      return emitLine(Buffer.alloc(0));
    }

    if (finalSlice.length > 0) {
      finalSlice.copy(lineBuf, pendingBytes, 0, finalSlice.length);
      pendingBytes += finalSlice.length;
    }
    const assembled = lineBuf.subarray(0, pendingBytes);
    resetLine();
    const trimmed = trimBufferSlice(assembled);
    if (trimmed.length === 0) return true;
    return handlers.onLine(trimmed) !== false;
  };

  try {
    for (;;) {
      const bytesRead = readSync(fd, readBuf, 0, readBuf.length, null);
      if (bytesRead <= 0) break;

      const view = readBuf.subarray(0, bytesRead);
      let cursor = 0;

      for (;;) {
        const nl = view.indexOf(0x0a, cursor);
        if (nl === -1) {
          const remainder = view.subarray(cursor);
          if (remainder.length > 0) {
            if (oversized) {
              oversizedTotalBytes += remainder.length;
              oversizedTailLen = appendRollingTail(tailBuf, oversizedTailLen, remainder);
            } else if (pendingBytes + remainder.length > maxLineBytes) {
              enterOversized(remainder);
            } else {
              remainder.copy(lineBuf, pendingBytes, 0, remainder.length);
              pendingBytes += remainder.length;
            }
          }
          break;
        }

        const slice = view.subarray(cursor, nl);
        cursor = nl + 1;
        if (!emitLine(slice)) {
          return true;
        }
      }
      yield;
    }

    if (oversized || pendingBytes > 0) {
      emitLine(Buffer.alloc(0));
    }
    return true;
  } finally {
    if (canUseShared) sharedBuffersInUse = false;
    try {
      closeSync(fd);
    } catch {
      /* ignore close errors */
    }
  }
}

export function streamJsonlLines(
  path: string,
  handlers: StreamJsonlHandlers,
  options: StreamJsonlOptions = {},
): boolean {
  return runScan(streamJsonlLineSteps(path, handlers, options));
}

/** Drain the same discovery and JSONL checkpoints for synchronous consumers. */
export function runScan<T>(steps: Generator<void, T>): T {
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
  }
}

/** Let the broker handle sockets even during a single very large transcript. */
export async function runScanAsync<T>(steps: Generator<void, T>): Promise<T> {
  const budgetMs = 4;
  let deadline = performance.now() + budgetMs;
  for (;;) {
    const step = steps.next();
    if (step.done) return step.value;
    if (performance.now() >= deadline) {
      await new Promise<void>(resolve => setImmediate(resolve));
      deadline = performance.now() + budgetMs;
    }
  }
}

/**
 * Checks whether `token` appears in `buf` without a preceding backslash escape.
 * Used as a fast SIMD pre-filter before calling `JSON.parse`.
 */
export function hasUnescapedToken(buf: Buffer, token: Buffer): boolean {
  let offset = 0;
  for (;;) {
    const idx = buf.indexOf(token, offset);
    if (idx === -1) return false;
    if (idx === 0 || buf[idx - 1] !== 0x5c) return true;
    offset = idx + 1;
  }
}

export function hasAnyBuffer(buf: Buffer, tokens: readonly Buffer[]): boolean {
  for (let i = 0; i < tokens.length; i += 1) {
    if (buf.indexOf(tokens[i]) !== -1) return true;
  }
  return false;
}

export type JsonHeaderFields = {
  type?: string;
  timestamp?: string;
  cwd?: string;
  payloadType?: string;
  payloadName?: string;
};

export type ScanJsonHeaderOptions = {
  maxScanBytes?: number;
  wantTimestamp?: boolean;
  wantCwd?: boolean;
  wantPayload?: boolean;
};

const KEY_NONE = 0;
const KEY_TYPE = 1;
const KEY_TIMESTAMP = 2;
const KEY_CWD = 3;
const KEY_PAYLOAD = 4;
const KEY_NAME = 5;

function matchHeaderKey(buf: Buffer, start: number, end: number): number {
  const len = end - start;
  if (len === 3) {
    // "cwd"
    if (buf[start] === 0x63 && buf[start + 1] === 0x77 && buf[start + 2] === 0x64) {
      return KEY_CWD;
    }
    return KEY_NONE;
  }
  if (len === 4) {
    // "type" or "name"
    const b0 = buf[start];
    if (b0 === 0x74 && buf[start + 1] === 0x79 && buf[start + 2] === 0x70 && buf[start + 3] === 0x65) {
      return KEY_TYPE;
    }
    if (b0 === 0x6e && buf[start + 1] === 0x61 && buf[start + 2] === 0x6d && buf[start + 3] === 0x65) {
      return KEY_NAME;
    }
    return KEY_NONE;
  }
  if (len === 7) {
    // "payload"
    if (
      buf[start] === 0x70
      && buf[start + 1] === 0x61
      && buf[start + 2] === 0x79
      && buf[start + 3] === 0x6c
      && buf[start + 4] === 0x6f
      && buf[start + 5] === 0x61
      && buf[start + 6] === 0x64
    ) {
      return KEY_PAYLOAD;
    }
    return KEY_NONE;
  }
  if (len === 9) {
    // "timestamp"
    if (
      buf[start] === 0x74
      && buf[start + 1] === 0x69
      && buf[start + 2] === 0x6d
      && buf[start + 3] === 0x65
      && buf[start + 4] === 0x73
      && buf[start + 5] === 0x74
      && buf[start + 6] === 0x61
      && buf[start + 7] === 0x6d
      && buf[start + 8] === 0x70
    ) {
      return KEY_TIMESTAMP;
    }
  }
  return KEY_NONE;
}

function decodeJsonStringSlice(buf: Buffer, quoteStart: number, contentStart: number, contentEnd: number, hasEscape: boolean): string {
  if (!hasEscape) {
    return buf.toString("utf8", contentStart, contentEnd);
  }
  try {
    const parsed = JSON.parse(buf.toString("utf8", quoteStart, contentEnd + 1)) as unknown;
    return typeof parsed === "string" ? parsed : "";
  } catch {
    return "";
  }
}

/**
 * Fast, low-allocation prefix scanner for a JSON object line.
 * Compares key bytes directly (zero key string allocations) and only decodes
 * requested string values, stopping early once the requested header fields are read.
 */
export function scanJsonHeaderFields(
  buf: Buffer,
  options: number | ScanJsonHeaderOptions = {},
): JsonHeaderFields {
  const opts = typeof options === "number" ? { maxScanBytes: options } : options;
  const maxScanBytes = opts.maxScanBytes ?? 512;
  const wantTimestamp = opts.wantTimestamp ?? true;
  const wantCwd = opts.wantCwd ?? true;
  const wantPayload = opts.wantPayload ?? true;

  const result: JsonHeaderFields = {};
  const limit = Math.min(buf.length, maxScanBytes);
  let i = 0;
  while (i < limit && isAsciiWhitespace(buf[i])) i += 1;
  if (i >= limit || buf[i] !== 0x7b) return result;

  let depth = 0;
  let inPayloadObject = false;
  let currentKey = KEY_NONE;
  let expectingValue = false;

  while (i < limit) {
    const b = buf[i];
    if (b === 0x20 || b === 0x09 || b === 0x0d || b === 0x0a) {
      i += 1;
      continue;
    }

    if (b === 0x7b) {
      // '{'
      depth += 1;
      if (wantPayload && expectingValue && depth === 2 && currentKey === KEY_PAYLOAD) {
        inPayloadObject = true;
      }
      currentKey = KEY_NONE;
      expectingValue = false;
      i += 1;
      continue;
    }

    if (b === 0x7d) {
      // '}'
      if (inPayloadObject && depth === 2) {
        inPayloadObject = false;
      }
      depth -= 1;
      currentKey = KEY_NONE;
      expectingValue = false;
      i += 1;
      if (depth <= 0) break;
      continue;
    }

    if (b === 0x5b) {
      // '['
      depth += 1;
      currentKey = KEY_NONE;
      expectingValue = false;
      i += 1;
      continue;
    }

    if (b === 0x5d) {
      // ']'
      depth -= 1;
      currentKey = KEY_NONE;
      expectingValue = false;
      i += 1;
      continue;
    }

    if (b === 0x3a) {
      // ':'
      expectingValue = true;
      i += 1;
      continue;
    }

    if (b === 0x2c) {
      // ','
      currentKey = KEY_NONE;
      expectingValue = false;
      i += 1;
      continue;
    }

    if (b === 0x22) {
      // '"' — scan to closing quote without allocating unless needed
      const quoteStart = i;
      const contentStart = i + 1;
      let pos = contentStart;
      let hasEscape = false;
      let closed = false;
      while (pos < limit) {
        const ch = buf[pos];
        if (ch === 0x5c) {
          hasEscape = true;
          pos += 2;
          continue;
        }
        if (ch === 0x22) {
          closed = true;
          break;
        }
        pos += 1;
      }
      if (!closed) break;
      i = pos + 1;

      if (!expectingValue) {
        if (!hasEscape && (depth === 1 || (inPayloadObject && depth === 2))) {
          currentKey = matchHeaderKey(buf, contentStart, pos);
        } else {
          currentKey = KEY_NONE;
        }
      } else {
        if (depth === 1 && currentKey !== KEY_NONE) {
          if (currentKey === KEY_TYPE && result.type === undefined) {
            result.type = decodeJsonStringSlice(buf, quoteStart, contentStart, pos, hasEscape);
          } else if (wantTimestamp && currentKey === KEY_TIMESTAMP && result.timestamp === undefined) {
            result.timestamp = decodeJsonStringSlice(buf, quoteStart, contentStart, pos, hasEscape);
          } else if (wantCwd && currentKey === KEY_CWD && result.cwd === undefined) {
            result.cwd = decodeJsonStringSlice(buf, quoteStart, contentStart, pos, hasEscape);
          }
        } else if (inPayloadObject && depth === 2 && currentKey !== KEY_NONE) {
          if (currentKey === KEY_TYPE && result.payloadType === undefined) {
            result.payloadType = decodeJsonStringSlice(buf, quoteStart, contentStart, pos, hasEscape);
          } else if (currentKey === KEY_NAME && result.payloadName === undefined) {
            result.payloadName = decodeJsonStringSlice(buf, quoteStart, contentStart, pos, hasEscape);
          }
        }
        currentKey = KEY_NONE;
        expectingValue = false;

        // Early stop when all requested fields are resolved.
        if (
          result.type !== undefined
          && (!wantTimestamp || result.timestamp !== undefined)
          && (!wantCwd || result.cwd !== undefined)
          && (
            !wantPayload
            || (
              result.payloadType !== undefined
              && (result.payloadType !== "function_call" || result.payloadName !== undefined)
            )
          )
        ) {
          break;
        }
      }
      continue;
    }

    if (expectingValue) {
      currentKey = KEY_NONE;
      expectingValue = false;
    }
    i += 1;
  }

  return result;
}

/**
 * Extracts a simple JSON string value for `keyToken` (e.g. `Buffer.from('"timestamp"')`)
 * from `buf` without decoding the whole buffer into a JS string.
 */
export function extractJsonStringProperty(buf: Buffer, keyToken: Buffer): string | undefined {
  let offset = 0;
  for (;;) {
    const idx = buf.indexOf(keyToken, offset);
    if (idx === -1) return undefined;
    offset = idx + keyToken.length;
    if (idx > 0 && buf[idx - 1] === 0x5c) continue;
    let pos = offset;
    while (pos < buf.length && isAsciiWhitespace(buf[pos])) pos += 1;
    if (pos >= buf.length || buf[pos] !== 0x3a) continue;
    pos += 1;
    while (pos < buf.length && isAsciiWhitespace(buf[pos])) pos += 1;
    if (pos >= buf.length || buf[pos] !== 0x22) continue;
    const strStart = pos + 1;
    let strEnd = strStart;
    let hasEscape = false;
    while (strEnd < buf.length) {
      const b = buf[strEnd];
      if (b === 0x5c) {
        hasEscape = true;
        strEnd += 2;
        continue;
      }
      if (b === 0x22) {
        if (!hasEscape) {
          const val = buf.toString("utf8", strStart, strEnd).trim();
          return val.length > 0 ? val : undefined;
        }
        try {
          const parsed = JSON.parse(buf.toString("utf8", pos, strEnd + 1)) as unknown;
          if (typeof parsed === "string" && parsed.trim().length > 0) {
            return parsed.trim();
          }
        } catch {
          return undefined;
        }
        return undefined;
      }
      strEnd += 1;
    }
    return undefined;
  }
}

export { isObject, stringValue };

export function stableSegment(value: string): string {
  return value.trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
}

export function sourceRefId(kind: string, value: string): string {
  return `${kind}:${stableSegment(value)}`;
}

export function statIsDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function statIsFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function statMtimeMs(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

export function readText(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

export function readJsonObject(path: string): Record<string, unknown> | null {
  const raw = readText(path);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function normalizePathForCompare(path: string): string {
  return normalize(path).replace(/[\\/]+$/u, "");
}

export function pathContains(left: string, right: string): boolean {
  const a = normalizePathForCompare(left);
  const b = normalizePathForCompare(right);
  return a === b || a.startsWith(`${b}${sep}`) || b.startsWith(`${a}${sep}`);
}

export function appendSourceRef(
  sourceRefs: ObservedHarnessSourceRef[],
  seen: Set<string>,
  sourceRef: ObservedHarnessSourceRef,
): void {
  if (seen.has(sourceRef.id)) return;
  seen.add(sourceRef.id);
  sourceRefs.push(sourceRef);
}

export function firstString(record: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = stringValue(record[key]);
    if (value) return value;
  }
  return undefined;
}
