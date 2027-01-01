/**
 * Scout native browser adapter:
 * - Normal Chrome two-mode profiles inside the user's installed Chrome User Data
 *   directory (never hijacking com.google.Chrome with a foreign --user-data-dir):
 *   1. Scout-scoped profile (default): --profile-directory=Scout. This adapter opens pages there; the Scout Browser
 *      Companion extension, installed in that profile only, drives them
 *      (scout-companion). `scout browser setup` checks both.
 *   2. Personal Chrome profile (permitted): --profile-directory=Default|Profile N,
 *      gated behind explicit permission (`allowPersonalProfile: true` or a
 *      personal-profile lease).
 * - Isolated managed CDP profiles (under Scout/ChromeProfiles or
 *   Action/ChromeProfiles): auto-launched only when a separate Chromium-family
 *   browser happens to be installed (optional; nothing requires one), never
 *   downloading Chrome for Testing and never launching
 *   /Applications/Google Chrome.app with a foreign --user-data-dir.
 */
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, readdir, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import {
  validateBrowserTabId,
  validateBrowserUrl,
  type BrowserActionRequest,
  type BrowserAdapterHealth,
  type BrowserLease,
  type BrowserProfileInfo,
  type BrowserReceipt,
  type BrowserWindowBounds,
} from "@openscout/protocol";
import type { BrowserAdapter } from "./adapter.js";
import { NAMED_SCOUT_PROFILE_MESSAGE } from "./scout-companion.js";
import { nativeDarwinProcessSource } from "../supervision-handoff/darwin-process-source.js";
import { decodeDarwinExecutablePath } from "../supervision-handoff/process-sampling.js";

const DEFAULT_CDP_PORT = 9334;
const DEFAULT_PROFILE_NAME = "agent-browser";
export const DEFAULT_SCOUT_CHROME_PROFILE_DIRECTORY = "Scout";
const CDP_CALL_TIMEOUT_MS = 12_000;
const CHROME_LAUNCH_TIMEOUT_MS = 8_000;
const PERSONAL_CHROME_FOREIGN_DIR_OVERRIDE_ENV = "SCOUT_ALLOW_CHROME_FOREIGN_USER_DATA_DIR";

export interface CdpSessionLike {
  call<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T>;
  evaluate<T = unknown>(expression: string): Promise<T>;
  close(): void;
}

export type ScoutNativeBrowserOptions = {
  supportDir?: string;
  /** Override regular Chrome's User Data directory (defaults to <supportDir>/Google/Chrome on macOS). */
  chromeUserDataDir?: string;
  /** Default Scout-scoped profile directory inside regular Chrome (defaults to "Scout"). */
  scoutProfileDirectory?: string;
  cdpPort?: number;
  chromeBin?: string;
  defaultProfile?: string;
  /** Override platform detection for deterministic unit tests. */
  platform?: NodeJS.Platform;
  /** Inject the running profile owner in tests without starting a browser. */
  readMacProfileOwner?: typeof readMacProfileOwner;
  /** Override filesystem existence probe for deterministic unit tests. */
  existsSyncImpl?: (path: string) => boolean;
  /** Override process environment for deterministic unit tests. */
  env?: Record<string, string | undefined>;
  /**
   * Explicit opt-in override allowing /Applications/Google Chrome.app to launch
   * with a foreign --user-data-dir on macOS. Defaults to false because doing so
   * hijacks com.google.Chrome Dock clicks and hides personal profiles.
   */
  allowPersonalChromeForeignDataDir?: boolean;
  fetchImpl?: typeof fetch;
  /** Optional injection for unit tests to avoid opening a real CDP WebSocket. */
  connectCdp?: (wsUrl: string) => Promise<CdpSessionLike>;
  /** Optional injection for unit tests to avoid spawning real Chrome. */
  launchChrome?: (args: {
    chromeBin: string;
    profileDir: string;
    cdpPort: number;
    url?: string;
    background?: boolean;
    windowBounds?: BrowserWindowBounds;
  }) => Promise<void>;
  /** Optional override for click/fill hydration retry window (defaults to 1500ms). */
  interactionRetryMs?: number;
  /** Optional override for click/fill retry poll interval (defaults to 150ms). */
  interactionRetryPollMs?: number;
  /** Optional override for filesystem rm in cold-launch DevToolsActivePort tests. */
  rmImpl?: typeof rm;
  /** Override clock for deterministic lease expiration tests. */
  now?: () => number;
  /** Optional injection for opening a URL in the user's regular Chrome. */
  openRegularUrl?: (
    url: string,
    options?: {
      profileDirectory?: string;
      profileName?: string;
      profileScope?: "scout-scoped" | "personal";
    },
  ) => Promise<void>;
};

interface CdpTarget {
  id: string;
  type: string;
  title: string;
  url: string;
  webSocketDebuggerUrl?: string;
}

class CdpSession {
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener("message", (event) => {
      let message: { id?: number; result?: unknown; error?: { message?: string } };
      try {
        message = JSON.parse(String(event.data)) as { id?: number; result?: unknown; error?: { message?: string } };
      } catch {
        return;
      }
      if (message.id === undefined) return;
      const waiter = this.pending.get(message.id);
      if (!waiter) return;
      this.pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message ?? "CDP command failed"));
      else waiter.resolve(message.result);
    });
    socket.addEventListener("close", () => {
      for (const waiter of this.pending.values()) {
        waiter.reject(new Error("CDP WebSocket closed"));
      }
      this.pending.clear();
    });
  }

  static async connect(wsUrl: string): Promise<CdpSession> {
    const socket = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP WebSocket connect timed out")), CDP_CALL_TIMEOUT_MS);
      socket.addEventListener("open", () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener("error", () => { clearTimeout(timer); reject(new Error("CDP WebSocket connect failed")); }, { once: true });
    });
    return new CdpSession(socket);
  }

  call<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timed out`));
      }, CDP_CALL_TIMEOUT_MS);
      this.pending.set(id, {
        resolve: (value) => { clearTimeout(timer); resolve(value as T); },
        reject: (error) => { clearTimeout(timer); reject(error); },
      });
      this.socket.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate<T = unknown>(expression: string): Promise<T> {
    const reply = await this.call<{
      result?: { value?: T };
      exceptionDetails?: { text?: string; exception?: { description?: string } };
    }>("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    });
    if (reply.exceptionDetails) {
      throw new Error(
        reply.exceptionDetails.exception?.description
        ?? reply.exceptionDetails.text
        ?? "Page script threw",
      );
    }
    return reply.result?.value as T;
  }

  close(): void {
    try {
      this.socket.close();
    } catch {
      // ignore close races
    }
  }
}

const MACOS_PERSONAL_CHROME_BIN = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const MACOS_DISTINCT_CHROMIUM_BINS = [
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
] as const;

const LINUX_CHROMIUM_BINS = [
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
] as const;

function isTruthyEnvFlag(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function canonicalizePath(
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
  realpathImpl: (path: string) => string = realpathSync,
): string {
  const abs = resolve(targetPath);
  const trailing: string[] = [];
  let cursor = abs;
  let canonical = abs;
  while (true) {
    try {
      canonical = realpathImpl(cursor);
      break;
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) {
        canonical = abs;
        break;
      }
      trailing.unshift(basename(cursor));
      cursor = parent;
    }
  }
  const combined = trailing.length > 0 ? join(canonical, ...trailing) : canonical;
  return platform === "darwin" ? combined.toLowerCase() : combined;
}

function canonicalizePathPreservingCase(
  targetPath: string,
  realpathImpl: (path: string) => string = realpathSync,
): string {
  const abs = resolve(targetPath);
  const trailing: string[] = [];
  let cursor = abs;
  let canonical = abs;
  while (true) {
    try {
      canonical = realpathImpl(cursor);
      break;
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) {
        canonical = abs;
        break;
      }
      trailing.unshift(basename(cursor));
      cursor = parent;
    }
  }
  return trailing.length > 0 ? join(canonical, ...trailing) : canonical;
}

function readUIntBEBounded(buf: Buffer, offset: number, byteSize: number): number | null {
  if (offset < 0 || byteSize <= 0 || offset + byteSize > buf.length) return null;
  if (byteSize === 1) return buf[offset]!;
  if (byteSize === 2) return buf.readUInt16BE(offset);
  if (byteSize === 4) return buf.readUInt32BE(offset);
  if (byteSize === 8) {
    const hi = buf.readUInt32BE(offset);
    const lo = buf.readUInt32BE(offset + 4);
    const val = hi * 0x1_0000_0000 + lo;
    return Number.isSafeInteger(val) ? val : null;
  }
  return null;
}

const APPLE_BUNDLE_ID_RE = /^[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*$/;

function isValidAppleBundleId(value: string): boolean {
  return value.length > 0 && APPLE_BUNDLE_ID_RE.test(value);
}

function hasBinaryPlistMagic(buf: Buffer): boolean {
  return (
    buf.length >= 8
    && buf[0] === 0x62
    && buf[1] === 0x70
    && buf[2] === 0x6c
    && buf[3] === 0x69
    && buf[4] === 0x73
    && buf[5] === 0x74
    && buf[6] === 0x30
    && buf[7] === 0x30
  );
}

function isStrictSevenBitAscii(buf: Buffer, start: number, count: number): boolean {
  const end = start + count;
  for (let i = start; i < end; i += 1) {
    if (buf[i]! >= 0x80) return false;
  }
  return true;
}

function isValidUtf16Be(buf: Buffer, start: number, charCount: number): boolean {
  const end = start + charCount * 2;
  for (let i = start; i < end; i += 2) {
    const unit = buf.readUInt16BE(i);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      if (i + 2 >= end) return false;
      const next = buf.readUInt16BE(i + 2);
      if (next < 0xdc00 || next > 0xdfff) return false;
      i += 2;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

/**
 * Pure zero-dependency Apple `bplist00` binary plist reader for root-level
 * `CFBundleIdentifier`. Validates exact magic bytes, exact trailer adjacency,
 * strict 7-bit ASCII strings, and the entire reachable binary plist object graph
 * (bounds, types, non-cyclic references, and string keys) before returning.
 * Returns null on any malformed or non-matching plist.
 */
export function parseBinaryPlistBundleId(buf: Buffer): string | null {
  if (buf.length < 40) return null;
  if (!hasBinaryPlistMagic(buf)) return null;

  const trailerOffset = buf.length - 32;
  const offsetIntSize = buf[trailerOffset + 6]!;
  const objectRefSize = buf[trailerOffset + 7]!;
  if (![1, 2, 4, 8].includes(offsetIntSize) || ![1, 2, 4, 8].includes(objectRefSize)) {
    return null;
  }
  const numObjects = readUIntBEBounded(buf, trailerOffset + 8, 8);
  const topObject = readUIntBEBounded(buf, trailerOffset + 16, 8);
  const offsetTableOffset = readUIntBEBounded(buf, trailerOffset + 24, 8);
  if (
    numObjects === null
    || topObject === null
    || offsetTableOffset === null
    || numObjects <= 0
    || topObject >= numObjects
    || offsetTableOffset < 8
    || offsetTableOffset + numObjects * offsetIntSize !== trailerOffset
  ) {
    return null;
  }

  const objectOffset = (ref: number): number | null => {
    if (ref < 0 || ref >= numObjects) return null;
    const off = readUIntBEBounded(buf, offsetTableOffset + ref * offsetIntSize, offsetIntSize);
    if (off === null || off < 8 || off >= offsetTableOffset) return null;
    return off;
  };

  const readCountAndStart = (pos: number): { count: number; dataStart: number } | null => {
    if (pos < 8 || pos >= offsetTableOffset) return null;
    const low = buf[pos]! & 0x0f;
    if (low < 0x0f) {
      return { count: low, dataStart: pos + 1 };
    }
    if (pos + 1 >= offsetTableOffset) return null;
    const intMarker = buf[pos + 1]!;
    if ((intMarker & 0xf0) !== 0x10) return null;
    const intBytes = 1 << (intMarker & 0x0f);
    if (intBytes > 8 || pos + 2 + intBytes > offsetTableOffset) return null;
    const count = readUIntBEBounded(buf, pos + 2, intBytes);
    if (count === null) return null;
    return { count, dataStart: pos + 2 + intBytes };
  };

  const readStringObject = (ref: number): string | null => {
    const pos = objectOffset(ref);
    if (pos === null) return null;
    const type = (buf[pos]! & 0xf0) >> 4;
    if (type !== 0x5 && type !== 0x6) return null;
    const header = readCountAndStart(pos);
    if (!header) return null;
    if (type === 0x5) {
      if (header.dataStart + header.count > offsetTableOffset) return null;
      if (!isStrictSevenBitAscii(buf, header.dataStart, header.count)) return null;
      return buf.subarray(header.dataStart, header.dataStart + header.count).toString("latin1");
    }
    const byteLen = header.count * 2;
    if (header.dataStart + byteLen > offsetTableOffset) return null;
    if (!isValidUtf16Be(buf, header.dataStart, header.count)) return null;
    let out = "";
    for (let i = 0; i < byteLen; i += 2) {
      out += String.fromCharCode(buf.readUInt16BE(header.dataStart + i));
    }
    return out;
  };

  const visiting = new Set<number>();
  const validated = new Set<number>();
  const MAX_DEPTH = 64;

  const validateObject = (ref: number, depth: number): boolean => {
    if (depth > MAX_DEPTH) return false;
    if (visiting.has(ref)) return false;
    if (validated.has(ref)) return true;
    const pos = objectOffset(ref);
    if (pos === null) return false;
    const marker = buf[pos]!;
    const hi = (marker & 0xf0) >> 4;
    const lo = marker & 0x0f;
    visiting.add(ref);
    let ok = false;

    if (hi === 0x0) {
      // Fill byte (0x0F) is NOT a valid reachable object value
      ok = lo === 0x0 || lo === 0x8 || lo === 0x9;
    } else if (hi === 0x1) {
      if (lo <= 4) {
        const byteLen = 1 << lo;
        ok = pos + 1 + byteLen <= offsetTableOffset;
      }
    } else if (hi === 0x2) {
      if (lo === 2 || lo === 3) {
        const byteLen = 1 << lo;
        ok = pos + 1 + byteLen <= offsetTableOffset;
      }
    } else if (hi === 0x3) {
      ok = lo === 3 && pos + 9 <= offsetTableOffset;
    } else if (hi === 0x4) {
      const header = readCountAndStart(pos);
      ok = Boolean(header && header.dataStart + header.count <= offsetTableOffset);
    } else if (hi === 0x5) {
      const header = readCountAndStart(pos);
      ok = Boolean(
        header
        && header.dataStart + header.count <= offsetTableOffset
        && isStrictSevenBitAscii(buf, header.dataStart, header.count),
      );
    } else if (hi === 0x6) {
      const header = readCountAndStart(pos);
      ok = Boolean(
        header
        && header.dataStart + header.count * 2 <= offsetTableOffset
        && isValidUtf16Be(buf, header.dataStart, header.count),
      );
    } else if (hi === 0x8) {
      const byteLen = lo + 1;
      ok = pos + 1 + byteLen <= offsetTableOffset;
    } else if (hi === 0xa || hi === 0xc) {
      const header = readCountAndStart(pos);
      if (header && header.dataStart + header.count * objectRefSize <= offsetTableOffset) {
        ok = true;
        for (let i = 0; i < header.count; i += 1) {
          const elemRef = readUIntBEBounded(buf, header.dataStart + i * objectRefSize, objectRefSize);
          if (elemRef === null || !validateObject(elemRef, depth + 1)) {
            ok = false;
            break;
          }
        }
      }
    } else if (hi === 0xd) {
      const header = readCountAndStart(pos);
      if (header) {
        const keysEnd = header.dataStart + header.count * objectRefSize;
        const valsEnd = keysEnd + header.count * objectRefSize;
        if (valsEnd <= offsetTableOffset) {
          ok = true;
          for (let i = 0; i < header.count; i += 1) {
            const keyRef = readUIntBEBounded(buf, header.dataStart + i * objectRefSize, objectRefSize);
            const valRef = readUIntBEBounded(buf, keysEnd + i * objectRefSize, objectRefSize);
            if (
              keyRef === null
              || valRef === null
              || readStringObject(keyRef) === null
              || !validateObject(keyRef, depth + 1)
              || !validateObject(valRef, depth + 1)
            ) {
              ok = false;
              break;
            }
          }
        }
      }
    }

    visiting.delete(ref);
    if (ok) validated.add(ref);
    return ok;
  };

  // Validate the entire reachable binary plist object graph before trusting any field.
  if (!validateObject(topObject, 0)) return null;

  const rootPos = objectOffset(topObject);
  if (rootPos === null) return null;
  if (((buf[rootPos]! & 0xf0) >> 4) !== 0x0d) return null;
  const dictHeader = readCountAndStart(rootPos);
  if (!dictHeader) return null;
  const keysEnd = dictHeader.dataStart + dictHeader.count * objectRefSize;

  let foundBundleId: string | null = null;
  for (let i = 0; i < dictHeader.count; i += 1) {
    const keyRef = readUIntBEBounded(buf, dictHeader.dataStart + i * objectRefSize, objectRefSize);
    if (keyRef === null) return null;
    if (readStringObject(keyRef) === "CFBundleIdentifier") {
      if (foundBundleId !== null) return null; // duplicate root CFBundleIdentifier
      const valRef = readUIntBEBounded(buf, keysEnd + i * objectRefSize, objectRefSize);
      if (valRef === null) return null;
      const val = readStringObject(valRef)?.trim() ?? "";
      if (!isValidAppleBundleId(val)) return null;
      foundBundleId = val;
    }
  }
  return foundBundleId;
}

function decodeXmlEntities(text: string): string | null {
  let valid = true;
  const decoded = text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_m, ent: string) => {
    if (ent === "amp") return "&";
    if (ent === "lt") return "<";
    if (ent === "gt") return ">";
    if (ent === "quot") return '"';
    if (ent === "apos") return "'";
    const codePoint = ent.startsWith("#x") ? Number.parseInt(ent.slice(2), 16) : Number.parseInt(ent.slice(1), 10);
    const isValidXmlChar =
      codePoint === 0x9
      || codePoint === 0xa
      || codePoint === 0xd
      || (codePoint >= 0x20 && codePoint <= 0xd7ff)
      || (codePoint >= 0xe000 && codePoint <= 0xfffd)
      || (codePoint >= 0x10000 && codePoint <= 0x10ffff);
    if (!Number.isInteger(codePoint) || !isValidXmlChar) {
      valid = false;
      return "";
    }
    return String.fromCodePoint(codePoint);
  });
  if (!valid) return null;
  // Reject dangling/unknown entity references
  if (/&(?!#x[0-9a-fA-F]+;|#[0-9]+;|amp;|lt;|gt;|quot;|apos;)/.test(text)) return null;
  return decoded;
}

/**
 * Strict recursive XML plist parser that validates the complete XML plist tree
 * (balanced tags, valid plist element kinds, zero unclosed elements) and extracts
 * ONLY the root-level `<dict>` `CFBundleIdentifier` `<string>` value.
 */
export function parseXmlPlistBundleId(buf: Buffer): string | null {
  if (buf.includes(0)) return null;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(buf);
  } catch {
    return null;
  }
  const len = text.length;
  let pos = 0;

  const skipWsAndComments = (): boolean => {
    while (pos < len) {
      const ch = text[pos]!;
      if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        pos += 1;
        continue;
      }
      if (text.startsWith("<!--", pos)) {
        const end = text.indexOf("-->", pos + 4);
        if (end < 0) return false;
        pos = end + 3;
        continue;
      }
      break;
    }
    return true;
  };

  const skipPrologue = (): boolean => {
    if (!skipWsAndComments()) return false;
    if (text.startsWith("<?xml", pos)) {
      const end = text.indexOf("?>", pos + 5);
      if (end < 0) return false;
      const decl = text.slice(pos, end + 2);
      if (
        !/^<\?xml\s+version\s*=\s*(?:"1\.0"|'1\.0')(?:\s+encoding\s*=\s*(?:"[A-Za-z][A-Za-z0-9._-]*"|'[A-Za-z][A-Za-z0-9._-]*'))?(?:\s+standalone\s*=\s*(?:"(?:yes|no)"|'(?:yes|no)'))?\s*\?>$/.test(
          decl,
        )
      ) {
        return false;
      }
      pos = end + 2;
      if (!skipWsAndComments()) return false;
    }
    if (text.startsWith("<!DOCTYPE", pos)) {
      const end = text.indexOf(">", pos + 9);
      if (end < 0) return false;
      const doctypeBody = text.slice(pos + 9, end);
      // Reject internal DTD subsets (`<!DOCTYPE ... [...]>`)
      if (doctypeBody.includes("[")) return false;
      pos = end + 1;
      if (!skipWsAndComments()) return false;
    }
    return true;
  };

  type OpenTag = { name: string; selfClosing: boolean };

  const readOpenTag = (allowVersionAttr = false): OpenTag | null => {
    if (pos >= len || text[pos] !== "<") return null;
    if (text[pos + 1] === "/" || text[pos + 1] === "!" || text[pos + 1] === "?") return null;
    const gt = text.indexOf(">", pos + 1);
    if (gt < 0) return null;
    const inside = text.slice(pos + 1, gt);
    if (inside.includes("<")) return null;
    const selfClosing = inside.endsWith("/");
    // Do NOT trim leading whitespace: XML forbids whitespace immediately after '<' (e.g. '< dict>')
    const body = selfClosing ? inside.slice(0, -1) : inside;
    const match = body.match(/^([A-Za-z][A-Za-z0-9_-]*)(?:\s+([\s\S]*))?$/);
    if (!match) return null;
    const name = match[1]!;
    const attrs = match[2]?.trim() ?? "";
    if (attrs) {
      if (!allowVersionAttr || name !== "plist") return null;
      if (!/^version\s*=\s*(?:"1\.0"|'1\.0')$/.test(attrs)) return null;
    }
    pos = gt + 1;
    return { name, selfClosing };
  };

  const isValidIsoDate = (raw: string): boolean => {
    const m = raw.match(/^\s*(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})Z\s*$/);
    if (!m) return false;
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    const hour = Number(m[4]);
    const minute = Number(m[5]);
    const second = Number(m[6]);
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
      return false;
    }
    const d = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
    return (
      d.getUTCFullYear() === year
      && d.getUTCMonth() === month - 1
      && d.getUTCDate() === day
      && d.getUTCHours() === hour
      && d.getUTCMinutes() === minute
      && d.getUTCSeconds() === second
    );
  };

  const isValidBase64Data = (raw: string): boolean => {
    const compact = raw.replace(/\s+/g, "");
    if (compact.length === 0) return true;
    if (compact.length % 4 !== 0) return false;
    return /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(compact);
  };

  const readCloseTag = (expectedName: string): boolean => {
    if (!text.startsWith("</", pos)) return false;
    const gt = text.indexOf(">", pos + 2);
    if (gt < 0) return false;
    const body = text.slice(pos + 2, gt);
    const match = body.match(/^([A-Za-z][A-Za-z0-9_-]*)\s*$/);
    if (!match || match[1] !== expectedName) return false;
    pos = gt + 1;
    return true;
  };

  const readLeafText = (tagName: string, selfClosing: boolean): string | null => {
    if (selfClosing) return "";
    const closeNeedle = `</${tagName}`;
    const lt = text.indexOf("<", pos);
    if (lt < 0 || !text.startsWith(closeNeedle, lt)) return null;
    const raw = text.slice(pos, lt);
    pos = lt;
    if (!readCloseTag(tagName)) return null;
    return decodeXmlEntities(raw);
  };

  const MAX_DEPTH = 64;
  type ParsedValue =
    | { kind: "string"; value: string }
    | { kind: "dict"; entries: Map<string, ParsedValue> }
    | { kind: "other" };

  const parseDict = (selfClosing: boolean, depth: number): ParsedValue | null => {
    if (depth > MAX_DEPTH) return null;
    const entries = new Map<string, ParsedValue>();
    if (selfClosing) return { kind: "dict", entries };
    while (true) {
      if (!skipWsAndComments()) return null;
      if (text.startsWith("</dict", pos)) {
        if (!readCloseTag("dict")) return null;
        return { kind: "dict", entries };
      }
      const keyTag = readOpenTag();
      if (!keyTag || keyTag.name !== "key") return null;
      const keyName = readLeafText("key", keyTag.selfClosing);
      if (keyName === null) return null;
      if (entries.has(keyName) && keyName === "CFBundleIdentifier") return null;
      const val = parseValue(depth + 1);
      if (!val) return null;
      entries.set(keyName, val);
    }
  };

  const parseArray = (selfClosing: boolean, depth: number): ParsedValue | null => {
    if (depth > MAX_DEPTH) return null;
    if (selfClosing) return { kind: "other" };
    while (true) {
      if (!skipWsAndComments()) return null;
      if (text.startsWith("</array", pos)) {
        if (!readCloseTag("array")) return null;
        return { kind: "other" };
      }
      const item = parseValue(depth + 1);
      if (!item) return null;
    }
  };

  const parseValue = (depth: number): ParsedValue | null => {
    if (depth > MAX_DEPTH) return null;
    if (!skipWsAndComments()) return null;
    const tag = readOpenTag();
    if (!tag) return null;
    switch (tag.name) {
      case "dict":
        return parseDict(tag.selfClosing, depth);
      case "array":
        return parseArray(tag.selfClosing, depth);
      case "string": {
        const value = readLeafText("string", tag.selfClosing);
        return value === null ? null : { kind: "string", value };
      }
      case "integer": {
        const value = readLeafText("integer", tag.selfClosing);
        if (value === null) return null;
        const intMatch = value.match(/^\s*([+-])?(0x[0-9a-fA-F]+|[0-9]+)\s*$/);
        if (!intMatch) return null;
        let parsedInt = BigInt(intMatch[2]!);
        if (intMatch[1] === "-") parsedInt = -parsedInt;
        if (parsedInt < -9223372036854775808n || parsedInt > 9223372036854775807n) return null;
        return { kind: "other" };
      }
      case "real": {
        const value = readLeafText("real", tag.selfClosing);
        if (value === null || !/^\s*[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?\s*$|^\s*[+-]?(?:inf|infinity|nan)\s*$/i.test(value)) {
          return null;
        }
        return { kind: "other" };
      }
      case "true":
      case "false": {
        const value = readLeafText(tag.name, tag.selfClosing);
        if (value === null || value.trim().length > 0) return null;
        return { kind: "other" };
      }
      case "data": {
        const value = readLeafText("data", tag.selfClosing);
        if (value === null || !isValidBase64Data(value)) return null;
        return { kind: "other" };
      }
      case "date": {
        const value = readLeafText("date", tag.selfClosing);
        if (value === null || !isValidIsoDate(value)) return null;
        return { kind: "other" };
      }
      default:
        return null;
    }
  };

  if (!skipPrologue()) return null;
  const plistTag = readOpenTag(true);
  if (!plistTag || plistTag.name !== "plist" || plistTag.selfClosing) return null;
  const root = parseValue(0);
  if (!root || root.kind !== "dict") return null;
  if (!skipWsAndComments()) return null;
  if (!readCloseTag("plist")) return null;
  if (!skipWsAndComments()) return null;
  if (pos !== len) return null;

  const bundleEntry = root.entries.get("CFBundleIdentifier");
  if (!bundleEntry || bundleEntry.kind !== "string") return null;
  const bundleId = bundleEntry.value.trim();
  if (!isValidAppleBundleId(bundleId)) return null;
  return bundleId;
}

function enclosingAppBundlePath(binPath: string): string | null {
  const trimmed = binPath.trim();
  if (!trimmed) return null;
  let cursor = trimmed.replace(/\/+$/, "");
  while (cursor) {
    if (basename(cursor).toLowerCase().endsWith(".app")) {
      return cursor;
    }
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return null;
}

function readEnclosingAppBundleInfo(
  binPath: string,
  readFileSyncImpl?: (path: string) => Buffer | string,
): { hasAppBundle: boolean; appBundle: string | null; plistPresent: boolean; bundleId: string | null } {
  const appBundle = enclosingAppBundlePath(binPath);
  if (!appBundle) {
    return { hasAppBundle: false, appBundle: null, plistPresent: false, bundleId: null };
  }
  const plistPath = join(appBundle, "Contents", "Info.plist");
  let raw: Buffer | string;
  try {
    raw = readFileSyncImpl ? readFileSyncImpl(plistPath) : readFileSync(plistPath);
  } catch {
    return { hasAppBundle: true, appBundle, plistPresent: false, bundleId: null };
  }
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8");
  if (hasBinaryPlistMagic(buf)) {
    return {
      hasAppBundle: true,
      appBundle,
      plistPresent: true,
      bundleId: parseBinaryPlistBundleId(buf),
    };
  }
  return {
    hasAppBundle: true,
    appBundle,
    plistPresent: true,
    bundleId: parseXmlPlistBundleId(buf),
  };
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "::1" || lower === "[::1]";
}

/**
 * Validates that a DevTools WebSocket URL uses `ws:` on loopback with the exact
 * expected port and pathname (no foreign host, wrong port, or query/hash tampering).
 */
export function wsUrlMatchesEndpoint(
  wsUrl: string | undefined,
  expectedPort: number,
  expectedWsPath: string | undefined,
): boolean {
  if (!wsUrl || !expectedWsPath || !expectedWsPath.startsWith("/")) return false;
  if (!Number.isInteger(expectedPort) || expectedPort <= 0 || expectedPort >= 65536) return false;
  try {
    const parsed = new URL(wsUrl);
    if (parsed.protocol !== "ws:") return false;
    if (!isLoopbackHostname(parsed.hostname)) return false;
    const actualPort = parsed.port ? Number(parsed.port) : 80;
    if (actualPort !== expectedPort) return false;
    if (parsed.pathname !== expectedWsPath) return false;
    if (parsed.search || parsed.hash) return false;
    return true;
  } catch {
    return false;
  }
}

function buildVerifiedLoopbackWsUrl(port: number, wsPath: string): string {
  return `ws://127.0.0.1:${port}${wsPath}`;
}

export type MacOsAppBundleIdentity =
  | { state: "not_app_bundle" }
  | { state: "verified_personal"; appBundle: string; bundleId: string }
  | { state: "verified_distinct"; appBundle: string; bundleId: string }
  | { state: "unknown"; appBundle: string; reason: string };

/**
 * Classifies a macOS binary's enclosing `.app` bundle identity into a strict 3-state
 * verdict (`verified_personal` | `verified_distinct` | `unknown`), or `not_app_bundle`
 * when not inside a `.app` bundle or not on darwin.
 *
 * `unknown` (missing, unreadable, or malformed `Info.plist`) is ALWAYS refused for
 * managed launch and is NEVER overridable by `SCOUT_ALLOW_CHROME_FOREIGN_USER_DATA_DIR`.
 */
export function classifyMacOsAppBundle(
  chromeBin: string,
  platform: NodeJS.Platform = process.platform,
  options: {
    realpath?: (path: string) => string;
    readFileSync?: (path: string) => Buffer | string;
  } = {},
): MacOsAppBundleIdentity {
  if (platform !== "darwin") return { state: "not_app_bundle" };
  const trimmed = chromeBin.trim();
  if (!trimmed) return { state: "not_app_bundle" };
  const realpathImpl = options.realpath ?? realpathSync;
  const resolvedPath = resolve(trimmed);
  const canonicalPath = canonicalizePathPreservingCase(resolvedPath, realpathImpl);

  let verifiedPersonal: { appBundle: string; bundleId: string } | null = null;
  let verifiedDistinct: { appBundle: string; bundleId: string } | null = null;

  for (const candidate of [trimmed, resolvedPath, canonicalPath]) {
    const info = readEnclosingAppBundleInfo(candidate, options.readFileSync);
    if (info.hasAppBundle) {
      const appBundle = info.appBundle!;
      if (!info.plistPresent) {
        return {
          state: "unknown",
          appBundle,
          reason: `Enclosing macOS app bundle '${appBundle}' has a missing or unreadable Info.plist.`,
        };
      }
      if (!info.bundleId) {
        return {
          state: "unknown",
          appBundle,
          reason: `Enclosing macOS app bundle '${appBundle}' has a malformed Info.plist or lacks a valid root CFBundleIdentifier.`,
        };
      }
      if (info.bundleId.toLowerCase() === "com.google.chrome" || /(?:^|\/)Google Chrome\.app(?:\/|$)/i.test(candidate)) {
        verifiedPersonal = { appBundle, bundleId: info.bundleId };
      } else {
        verifiedDistinct = { appBundle, bundleId: info.bundleId };
      }
    } else if (/(?:^|\/)Google Chrome\.app(?:\/|$)/i.test(candidate)) {
      verifiedPersonal = { appBundle: candidate, bundleId: "com.google.Chrome" };
    }
  }

  if (verifiedPersonal) {
    return { state: "verified_personal", ...verifiedPersonal };
  }
  if (verifiedDistinct) {
    return { state: "verified_distinct", ...verifiedDistinct };
  }
  return { state: "not_app_bundle" };
}

/**
 * True when `chromeBin` points to the user's personal Google Chrome app bundle
 * (`com.google.Chrome`) OR an unverified/unknown macOS `.app` bundle (fail-closed).
 */
export function isPersonalGoogleChromeBundle(
  chromeBin: string,
  platform: NodeJS.Platform = process.platform,
  options: {
    realpath?: (path: string) => string;
    readFileSync?: (path: string) => Buffer | string;
  } = {},
): boolean {
  const identity = classifyMacOsAppBundle(chromeBin, platform, options);
  return identity.state === "verified_personal" || identity.state === "unknown";
}

function unknownAppBundleError(chromeBin: string, reason: string): string {
  return (
    `Refusing to launch ${chromeBin} with a foreign --user-data-dir on macOS because its app bundle identity could not be verified (${reason}). ` +
    `Unknown or malformed macOS .app bundles are never permitted for managed launch (even with ${PERSONAL_CHROME_FOREIGN_DIR_OVERRIDE_ENV}=1).`
  );
}

/**
 * True when `profileDir` differs from normal Chrome's User Data directory after
 * canonicalizing symlinks/ancestors (and case-folding on macOS).
 */
export function isForeignUserDataDir(
  profileDir: string,
  chromeUserDataDir: string,
  platform: NodeJS.Platform = process.platform,
  realpathImpl: (path: string) => string = realpathSync,
): boolean {
  return (
    canonicalizePath(profileDir, platform, realpathImpl)
    !== canonicalizePath(chromeUserDataDir, platform, realpathImpl)
  );
}

function personalChromeForeignDirError(chromeBin: string): string {
  return (
    `Refusing to launch ${chromeBin} with a foreign --user-data-dir on macOS because it hijacks com.google.Chrome ` +
    `(breaking Dock clicks and hiding personal profiles in the profile switcher). ` +
    `Use normal Chrome with the Scout profile instead (mode: "regular", profile "${DEFAULT_SCOUT_CHROME_PROFILE_DIRECTORY}" by default), ` +
    `driven by the Scout Browser Companion extension installed in that profile; \`scout browser setup --dry-run\` shows what is missing. ` +
    `Scout's built-in browser (scout-desktop) needs no Chrome at all.`
  );
}

/** What to say when Scout can open pages in a Chrome profile but has no extension there to drive them. */
export function scoutProfileNotPairedMessage(profileDirectory: string = DEFAULT_SCOUT_CHROME_PROFILE_DIRECTORY): string {
  return (
    `Scout can open pages in Chrome profile '${profileDirectory}' but cannot drive them yet: `
    + `the Scout Browser Companion extension is not connected in that profile. `
    + `Run \`scout browser setup --dry-run\` for the next step.`
  );
}

/**
 * On macOS the Scout profile lives inside normal Google Chrome. A managed
 * browser has a different profile store, even with the same directory name.
 */
export function resolveChromeBinary(
  explicit?: string,
  options: {
    platform?: NodeJS.Platform;
    exists?: (path: string) => boolean;
    env?: Record<string, string | undefined>;
  } = {},
): string | null {
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const env = options.env ?? process.env;
  const candidates = [
    explicit,
    env.SCOUT_CHROME_BIN,
    env.CHROME_PATH,
    ...(platform === "darwin" ? [MACOS_PERSONAL_CHROME_BIN] : LINUX_CHROMIUM_BINS),
  ].filter((candidate): candidate is string => Boolean(candidate));

  for (const candidate of candidates) {
    if (!exists(candidate)) continue;
    if (platform !== "darwin") return candidate;
    const binary = canonicalizePathPreservingCase(candidate);
    const info = readEnclosingAppBundleInfo(binary);
    if (!info.appBundle || info.bundleId?.toLowerCase() !== "com.google.chrome") continue;
    if (binary !== join(info.appBundle, "Contents", "MacOS", "Google Chrome")) continue;
    try {
      if (!lstatSync(binary).isFile()) continue;
      accessSync(binary, constants.X_OK);
      return binary;
    } catch {
      // Incomplete installation or stale override. Try the next regular Chrome candidate.
    }
  }
  return null;
}

// A renamed or explicitly configured alternate channel still owns a separate profile store.
function isAlternateChromeChannel(identity: MacOsAppBundleIdentity | { bundleId: string }): boolean {
  return "bundleId" in identity && identity.bundleId.toLowerCase().startsWith("com.google.chrome.");
}

export type ManagedChromeBinaryResolution = {
  chromeBin: string | null;
  blockedPersonalChrome?: string;
  reason?: string;
};

/**
 * Resolves a Chromium binary that is safe to launch with an isolated foreign
 * `--user-data-dir` for managed CDP. On macOS, skips personal `Google Chrome.app`
 * (`com.google.Chrome`) in favor of distinct installed Chromium bundles.
 * Never discovers Chrome for Testing, Puppeteer, or Playwright binaries.
 */
export function resolveManagedChromeBinary(options: {
  explicit?: string;
  platform?: NodeJS.Platform;
  exists?: (path: string) => boolean;
  env?: Record<string, string | undefined>;
  allowPersonalChromeForeignDataDir?: boolean;
  realpath?: (path: string) => string;
  readFileSync?: (path: string) => Buffer | string;
} = {}): ManagedChromeBinaryResolution {
  const platform = options.platform ?? process.platform;
  const exists = options.exists ?? existsSync;
  const env = options.env ?? process.env;
  const allowForeign = options.allowPersonalChromeForeignDataDir === true
    || isTruthyEnvFlag(env[PERSONAL_CHROME_FOREIGN_DIR_OVERRIDE_ENV]);
  const bundleCheckOpts = { realpath: options.realpath, readFileSync: options.readFileSync };

  const explicitCandidates = [options.explicit, env.SCOUT_CHROME_BIN, env.CHROME_PATH]
    .filter((candidate): candidate is string => Boolean(candidate));

  for (const candidate of explicitCandidates) {
    if (!exists(candidate)) continue;
    const canonicalCandidate = canonicalizePathPreservingCase(candidate, options.realpath ?? realpathSync);
    const identity = classifyMacOsAppBundle(candidate, platform, bundleCheckOpts);
    if (identity.state === "unknown") {
      return {
        chromeBin: null,
        reason: unknownAppBundleError(canonicalCandidate, identity.reason),
      };
    }
    if (isAlternateChromeChannel(identity)) {
      return { chromeBin: null, reason: "Use the Scout profile in regular Google Chrome." };
    }
    if (identity.state === "verified_personal" && !allowForeign) {
      return {
        chromeBin: null,
        blockedPersonalChrome: canonicalCandidate,
        reason: personalChromeForeignDirError(canonicalCandidate),
      };
    }
    return { chromeBin: canonicalCandidate };
  }

  if (platform === "darwin") {
    for (const candidate of MACOS_DISTINCT_CHROMIUM_BINS) {
      if (!exists(candidate)) continue;
      const canonicalCandidate = canonicalizePathPreservingCase(candidate, options.realpath ?? realpathSync);
      const identity = classifyMacOsAppBundle(canonicalCandidate, platform, bundleCheckOpts);
      if (isAlternateChromeChannel(identity)) continue;
      if (identity.state === "verified_distinct") {
        return { chromeBin: canonicalCandidate };
      }
      if (identity.state === "verified_personal" && allowForeign) {
        return { chromeBin: canonicalCandidate };
      }
      // `unknown` bundles are never selected, even when allowForeign is set.
    }
    if (exists(MACOS_PERSONAL_CHROME_BIN)) {
      const identity = classifyMacOsAppBundle(MACOS_PERSONAL_CHROME_BIN, platform, bundleCheckOpts);
      if (identity.state === "unknown") {
        return {
          chromeBin: null,
          reason: unknownAppBundleError(MACOS_PERSONAL_CHROME_BIN, identity.reason),
        };
      }
      if (allowForeign && identity.state === "verified_personal" && !isAlternateChromeChannel(identity)) {
        return { chromeBin: MACOS_PERSONAL_CHROME_BIN };
      }
      return {
        chromeBin: null,
        blockedPersonalChrome: MACOS_PERSONAL_CHROME_BIN,
        reason: personalChromeForeignDirError(MACOS_PERSONAL_CHROME_BIN),
      };
    }
    return { chromeBin: null, reason: "No Chromium browser was found on this host." };
  }

  for (const candidate of LINUX_CHROMIUM_BINS) {
    if (exists(candidate)) return { chromeBin: candidate };
  }
  return { chromeBin: null, reason: "No Chromium browser was found on this host." };
}

async function listProfileDir(root: string, source: "scout" | "action"): Promise<BrowserProfileInfo[]> {
  try {
    const entries = await readdir(root, { withFileTypes: true });
    const profiles: BrowserProfileInfo[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink() || entry.name.startsWith(".")) continue;
      try {
        validateManagedProfileName(entry.name);
      } catch {
        continue;
      }
      profiles.push({
        name: entry.name,
        source,
        mode: "managed" as const,
        profileScope: "managed" as const,
      });
    }
    return profiles;
  } catch {
    return [];
  }
}

const SKIPPED_CHROME_PROFILE_DIRS = new Set(["System Profile", "Guest Profile"]);

/** True when a Chrome profile directory is a reserved personal Chrome profile (`Default`, `Profile N`). */
export function isPersonalChromeDirectoryName(directory: string): boolean {
  const trimmed = directory.trim().toLowerCase();
  return trimmed === "default" || /^profile\s+\d+$/.test(trimmed);
}

/**
 * Validates a single Chrome profile directory name (for `--profile-directory=...`).
 * Rejects path separators, traversal (`..`), leading `.` or `-`, and control characters.
 */
export function validateChromeProfileDirectory(directory: string): string {
  const trimmed = directory.trim();
  if (
    !trimmed
    || trimmed.startsWith(".")
    || trimmed.startsWith("-")
    || trimmed.includes("/")
    || trimmed.includes("\\")
    || trimmed.includes("..")
    || /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    throw new Error(`Invalid Chrome profile directory name: '${directory}'.`);
  }
  return trimmed;
}

/** Validates a single managed Chrome profile directory name under Scout/Action ChromeProfiles. */
export function validateManagedProfileName(profileName: string): string {
  const trimmed = profileName.trim();
  if (
    !trimmed
    || trimmed.startsWith(".")
    || trimmed.startsWith("-")
    || trimmed.includes("/")
    || trimmed.includes("\\")
    || trimmed.includes("..")
    || /[\x00-\x1f\x7f]/.test(trimmed)
  ) {
    throw new Error(`Invalid managed Chrome profile name: '${profileName}'.`);
  }
  return trimmed;
}

/**
 * True when a directory name is a dedicated Scout-scoped normal-Chrome directory
 * (`Scout` or `Scout-<slug>`). Reserved personal Chrome directories (`Default`,
 * `Profile N`) are never dedicated directory names. Discovery may identify a named Scout alias.
 */
export function isDedicatedScoutDirectoryName(directory: string): boolean {
  try {
    const safe = validateChromeProfileDirectory(directory);
    if (isPersonalChromeDirectoryName(safe)) return false;
    const lower = safe.toLowerCase();
    return lower === "scout" || /^scout-[a-z0-9._-]+$/i.test(safe);
  } catch {
    return false;
  }
}

/**
 * Classifies a regular Chrome profile strictly by dedicated directory identity
 * for direct directory requests. Only inventory-level matching can resolve
 * the Scout alias: a single entry cannot establish uniqueness.
 */
export function classifyRegularChromeProfileScope(
  directory: string,
  _name?: string,
  scoutProfileDirectory: string = DEFAULT_SCOUT_CHROME_PROFILE_DIRECTORY,
): "scout-scoped" | "personal" {
  try {
    const safeDir = validateChromeProfileDirectory(directory);
    if (isPersonalChromeDirectoryName(safeDir)) return "personal";
    if (isDedicatedScoutDirectoryName(safeDir)) return "scout-scoped";
    if (isDedicatedScoutDirectoryName(scoutProfileDirectory)) {
      if (safeDir.toLowerCase() === scoutProfileDirectory.trim().toLowerCase()) {
        return "scout-scoped";
      }
    }
    return "personal";
  } catch {
    return "personal";
  }
}

function assertContainedDirectoryNoSymlink(
  rootDir: string,
  entryName: string,
  platform: NodeJS.Platform = process.platform,
  label = "Chrome profile directory",
): string {
  const safeName = validateChromeProfileDirectory(entryName);
  const candidate = join(rootDir, safeName);
  const rootCanonical = canonicalizePath(rootDir, platform);
  try {
    const stat = lstatSync(candidate);
    if (stat.isSymbolicLink()) {
      throw new Error(`Refusing symlinked ${label} '${safeName}'.`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
      throw error;
    }
  }
  const candidateCanonical = canonicalizePath(candidate, platform);
  if (dirname(candidateCanonical) !== rootCanonical) {
    throw new Error(`Refusing ${label} '${safeName}' that escapes its root directory.`);
  }
  return candidate;
}

function assertRegularProfileDirectorySafe(
  chromeUserDataDir: string,
  directory: string,
  platform: NodeJS.Platform = process.platform,
): string {
  const candidate = assertContainedDirectoryNoSymlink(chromeUserDataDir, directory, platform, "regular Chrome profile directory");
  const safeDir = validateChromeProfileDirectory(directory);
  if (isDedicatedScoutDirectoryName(safeDir)) {
    const canonicalCandidate = canonicalizePath(candidate, platform);
    const defaultCanonical = canonicalizePath(join(chromeUserDataDir, "Default"), platform);
    if (canonicalCandidate === defaultCanonical) {
      throw new Error(`Refusing Scout-scoped profile directory '${safeDir}' that aliases Default.`);
    }
  }
  return candidate;
}

function safeResolveScoutProfileDirectory(configured?: string): string {
  const trimmed = configured?.trim();
  if (!trimmed) return DEFAULT_SCOUT_CHROME_PROFILE_DIRECTORY;
  if (!isDedicatedScoutDirectoryName(trimmed)) {
    return DEFAULT_SCOUT_CHROME_PROFILE_DIRECTORY;
  }
  return trimmed;
}

async function readProfileDisplayNameFromPreferences(profileDir: string): Promise<string | null> {
  try {
    const raw = await readFile(join(profileDir, "Preferences"), "utf8");
    const parsed = JSON.parse(raw) as { profile?: { name?: unknown } };
    return typeof parsed.profile?.name === "string" && parsed.profile.name.trim()
      ? parsed.profile.name.trim()
      : null;
  } catch {
    return null;
  }
}

// Only call for operations on Chrome User Data, not managed profiles or launch errors.
export function chromeAccessHint(error: unknown, platform: NodeJS.Platform, env: NodeJS.ProcessEnv = process.env) {
  if (platform !== "darwin" || !["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException)?.code ?? "")) return;
  const host = env.TERM_PROGRAM === "Apple_Terminal" ? "Terminal" :
    env.TERM_PROGRAM || env.__CFBundleIdentifier || basename(process.execPath);
  return 'macOS denied access to Chrome User Data (likely TCC). Run `scout browser setup` for Companion without Full Disk Access, '
    + `or grant the launching terminal/host (${host}) Full Disk Access in System Settings → Privacy & Security, then quit and reopen it.`;
}

// Never guess among duplicate names, redirect a staging profile, or override a real Scout directory.
function scoutMatch(profiles: BrowserProfileInfo[], requested: string) {
  const exact = profiles.find(p => p.directory?.toLowerCase() === requested.toLowerCase());
  if (exact || requested.toLowerCase() !== "scout") return exact;
  return profiles.find(p => p.profileScope === "scout-scoped" && p.name === "Scout"
    && p.directory && !isDedicatedScoutDirectoryName(p.directory));
}

// Local State can outlive a deleted directory. Neither setup nor repair should reuse it.
function existingScoutMatch(root: string, profiles: BrowserProfileInfo[], requested: string) {
  const match = scoutMatch(profiles, requested);
  return match?.directory && lstatSync(join(root, match.directory), { throwIfNoEntry: false })?.isDirectory()
    ? match : undefined;
}

/**
 * Reads only non-secret profile directory + display-name metadata from Chrome's
 * Local State (`profile.last_used` and `profile.info_cache[*].name`). Never reads
 * emails, account IDs, cookies, or credentials.
 */
export async function readRegularChromeProfiles(
  chromeUserDataDir: string,
  options: { scoutProfileDirectory?: string; platform?: NodeJS.Platform; onDenied?: (error: unknown) => void } = {},
): Promise<BrowserProfileInfo[]> {
  const platform = options.platform ?? process.platform;
  const scoutProfileDirectory = safeResolveScoutProfileDirectory(options.scoutProfileDirectory);
  const profiles: BrowserProfileInfo[] = [];
  const seenDirs = new Set<string>();
  const namedScout = new Set<string>();

  try {
    if (platform === "darwin") {
      try {
        accessSync(chromeUserDataDir, constants.R_OK | constants.X_OK);
      } catch (error) {
        if (chromeAccessHint(error, platform)) throw error;
      }
    }
    const raw = await readFile(join(chromeUserDataDir, "Local State"), "utf8");
    const parsed = JSON.parse(raw) as {
      profile?: {
        last_used?: unknown;
        info_cache?: Record<string, { name?: unknown; shortcut_name?: unknown } | null>;
      };
    };
    const infoCache = parsed.profile?.info_cache;
    if (infoCache && typeof infoCache === "object") {
      const lastUsed = typeof parsed.profile?.last_used === "string" ? parsed.profile.last_used : null;
      for (const [directory, entry] of Object.entries(infoCache)) {
        if (!directory || SKIPPED_CHROME_PROFILE_DIRS.has(directory)) continue;
        if (!entry || typeof entry !== "object") continue;
        let safeDir: string;
        try {
          safeDir = validateChromeProfileDirectory(directory);
          assertRegularProfileDirectorySafe(chromeUserDataDir, safeDir, platform);
          if (entry.name === "Scout" && !isDedicatedScoutDirectoryName(safeDir)) namedScout.add(safeDir);
        } catch (error) {
          if (chromeAccessHint(error, platform)) throw error;
          continue;
        }
        const rawName = typeof entry.name === "string" && entry.name.trim()
          ? entry.name.trim()
          : typeof entry.shortcut_name === "string" && entry.shortcut_name.trim()
            ? entry.shortcut_name.trim()
            : safeDir;
        seenDirs.add(safeDir.toLowerCase());
        profiles.push({
          name: rawName,
          source: "chrome",
          mode: "regular",
          profileScope: classifyRegularChromeProfileScope(safeDir, rawName, scoutProfileDirectory),
          directory: safeDir,
          ...(lastUsed === safeDir ? { active: true } : {}),
        });
      }
    }
  } catch (error) {
    if (chromeAccessHint(error, platform)) {
      if (!options.onDenied) throw error;
      options.onDenied(error);
      return [];
    }
    // Local State may not exist yet on a fresh host; still inspect an ensured Scout directory below.
  }

  // If Scout has prepared its dedicated profile directory inside normal Chrome before
  // Chrome has flushed Local State, surface it so profiles and open see it immediately.
  if (!seenDirs.has(scoutProfileDirectory.toLowerCase())) {
    const scoutDirPath = join(chromeUserDataDir, scoutProfileDirectory);
    if (existsSync(scoutDirPath)) {
      try {
        assertRegularProfileDirectorySafe(chromeUserDataDir, scoutProfileDirectory, platform);
        const prefName = await readProfileDisplayNameFromPreferences(scoutDirPath);
        profiles.push({
          name: prefName ?? scoutProfileDirectory,
          source: "chrome",
          mode: "regular",
          profileScope: "scout-scoped",
          directory: scoutProfileDirectory,
        });
      } catch {
        // Ignore symlinked or escaping Scout directory entries.
      }
    }
  }

  if (namedScout.size === 1 && !seenDirs.has("scout") && !existsSync(join(chromeUserDataDir, "Scout"))) {
    const alias = profiles.find(p => p.directory && namedScout.has(p.directory));
    if (alias) alias.profileScope = "scout-scoped";
  }
  return profiles.sort((a, b) => {
    if (a.active && !b.active) return -1;
    if (!a.active && b.active) return 1;
    if (a.profileScope === "scout-scoped" && b.profileScope !== "scout-scoped") return -1;
    if (a.profileScope !== "scout-scoped" && b.profileScope === "scout-scoped") return 1;
    if (a.directory === "Default" && b.directory !== "Default") return -1;
    if (a.directory !== "Default" && b.directory === "Default") return 1;
    return a.name.localeCompare(b.name);
  });
}

export type EnsureScoutChromeProfileOptions = {
  /** Directory name inside Chrome's User Data dir (default: "Scout"; must be Scout or Scout-<slug>). */
  directory?: string;
  /** Display name written to Preferences if newly created (default: directory name). */
  name?: string;
  platform?: NodeJS.Platform;
};

export type EnsuredScoutChromeProfile = {
  directory: string;
  name: string;
  profileScope: "scout-scoped";
  profileDir: string;
  created: boolean;
};

/**
 * Ensures a dedicated Scout-scoped profile exists inside normal Chrome's User
 * Data directory (e.g. `~/Library/Application Support/Google/Chrome/Scout`),
 * reusing the unique matching profile in Local State if present.
 * Never reclassifies `Default` or `Profile N`, refuses symlinks/escapes, and
 * never modifies Chrome's `Local State` or any personal profile directory.
 */
export async function ensureScoutChromeProfile(
  chromeUserDataDir: string,
  options: EnsureScoutChromeProfileOptions = {},
): Promise<EnsuredScoutChromeProfile> {
  const platform = options.platform ?? process.platform;
  const rawDir = options.directory?.trim() || DEFAULT_SCOUT_CHROME_PROFILE_DIRECTORY;
  const targetDir = validateChromeProfileDirectory(rawDir);
  const targetName = options.name?.trim() || targetDir;

  if (!isDedicatedScoutDirectoryName(targetDir)) {
    throw new Error(
      `Profile directory '${targetDir}' is not a dedicated Scout-scoped directory. `
      + `Use '${DEFAULT_SCOUT_CHROME_PROFILE_DIRECTORY}' or 'Scout-<name>' (never Default or Profile N).`,
    );
  }

  const profileDir = assertRegularProfileDirectorySafe(chromeUserDataDir, targetDir, platform);

  const existingRegular = await readRegularChromeProfiles(chromeUserDataDir, {
    scoutProfileDirectory: targetDir,
    platform,
  });
  const matchedExisting = existingScoutMatch(chromeUserDataDir, existingRegular, targetDir);

  if (matchedExisting?.directory) {
    const safeMatchedDir = assertRegularProfileDirectorySafe(chromeUserDataDir, matchedExisting.directory, platform);
    return {
      directory: matchedExisting.directory,
      name: matchedExisting.name,
      profileScope: "scout-scoped",
      profileDir: safeMatchedDir,
      created: false,
    };
  }

  if (existsSync(profileDir)) {
    const prefName = await readProfileDisplayNameFromPreferences(profileDir);
    return {
      directory: targetDir,
      name: prefName ?? targetName,
      profileScope: "scout-scoped",
      profileDir,
      created: false,
    };
  }

  await mkdir(profileDir, { recursive: true });
  const prefsPath = join(profileDir, "Preferences");
  if (!existsSync(prefsPath)) {
    await writeFile(prefsPath, JSON.stringify({ profile: { name: targetName } }, null, 2), "utf8");
  }
  return {
    directory: targetDir,
    name: targetName,
    profileScope: "scout-scoped",
    profileDir,
    created: true,
  };
}

export async function readDevToolsActivePortInfo(
  profileDir: string,
): Promise<{ port: number; wsPath?: string } | null> {
  try {
    const raw = await readFile(join(profileDir, "DevToolsActivePort"), "utf8");
    const lines = raw.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const firstLine = lines[0];
    const port = firstLine ? Number(firstLine) : NaN;
    if (!Number.isInteger(port) || port <= 0 || port >= 65536) return null;
    const wsPath = lines[1]?.startsWith("/") ? lines[1] : undefined;
    return { port, ...(wsPath ? { wsPath } : {}) };
  } catch {
    return null;
  }
}

/** The macOS app a Chrome binary belongs to, by bundle id: what a lease names to move its windows. */
export function chromeBundleIdFor(chromeBin: string): string {
  if (chromeBin.includes("Chromium.app")) return "org.chromium.Chromium";
  if (chromeBin.includes("Brave Browser.app")) return "com.brave.Browser";
  return "com.google.Chrome";
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * The browser process that holds a profile directory, or null when none is alive.
 * Chrome writes `SingletonLock` as a symlink to `<host>-<pid>` while it runs, so this
 * names the process whichever way it was launched (`open -n` hides the pid otherwise).
 */
export async function readProfileBrowserPid(
  profileDir: string,
  isAlive: (pid: number) => boolean = processAlive,
): Promise<number | null> {
  try {
    const target = await readlink(join(profileDir, "SingletonLock"));
    const pid = Number(target.slice(target.lastIndexOf("-") + 1));
    return Number.isInteger(pid) && pid > 0 && isAlive(pid) ? pid : null;
  } catch {
    return null;
  }
}

/** A strictly contained, non-symlink profile directory under Scout's root, then Action's, without creating one. */
function existingProfileDir(
  supportDir: string,
  profileName: string,
  platform: NodeJS.Platform = process.platform,
): string | null {
  let safeName: string;
  try {
    safeName = validateManagedProfileName(profileName);
  } catch {
    return null;
  }
  for (const root of ["Scout/ChromeProfiles", "Action/ChromeProfiles"]) {
    const rootDir = join(supportDir, root);
    const dir = join(rootDir, safeName);
    if (!existsSync(dir)) continue;
    try {
      return assertContainedDirectoryNoSymlink(rootDir, safeName, platform, "managed Chrome profile directory");
    } catch {
      return null;
    }
  }
  return null;
}

export type BrowserProfileProcess = { profile: string; pid: number; bundleId: string };

// The browser already holding a profile may predate the current launch policy.
// Distinguish an unreadable live owner from an unused directory.
async function readMacProfileOwner(dir: string): Promise<{ pid: number; bundleId: string | null } | null> {
  const pid = await readProfileBrowserPid(dir);
  if (pid === null) return null;
  try {
    const bin = decodeDarwinExecutablePath(nativeDarwinProcessSource().executable(pid));
    if (bin) return { pid, bundleId: readEnclosingAppBundleInfo(bin).bundleId };
  } catch {
    // No native process information. Leave this profile alone.
  }
  return { pid, bundleId: null };
}

function allowedMacProfileOwner(
  owner: Awaited<ReturnType<typeof readMacProfileOwner>>,
  allowForeignPersonalChrome: boolean,
): owner is { pid: number; bundleId: string } {
  if (!owner?.bundleId || isAlternateChromeChannel({ bundleId: owner.bundleId })) return false;
  return owner.bundleId.toLowerCase() !== "com.google.chrome" || allowForeignPersonalChrome;
}

/**
 * The running browser behind a Scout browser profile: its pid and its app's bundle id.
 * The agent screen moves exactly this process, never another instance of the same app
 * (such as the operator's own Chrome). Null when the profile has no live browser.
 */
export async function resolveBrowserProfileProcess(
  profileName: string,
  options: Pick<ScoutNativeBrowserOptions, "supportDir" | "platform" | "chromeBin" | "readMacProfileOwner">
    & { isAlive?: (pid: number) => boolean } = {},
): Promise<BrowserProfileProcess | null> {
  const name = profileName.trim();
  if (!name || name.includes("/") || name.startsWith(".")) return null;
  const platform = options.platform ?? process.platform;
  const dir = existingProfileDir(options.supportDir ?? join(homedir(), "Library/Application Support"), name, platform);
  if (!dir) return null;
  if (platform === "darwin") {
    const owner = await (options.readMacProfileOwner ?? readMacProfileOwner)(dir);
    const allowForeign = isTruthyEnvFlag(process.env[PERSONAL_CHROME_FOREIGN_DIR_OVERRIDE_ENV]);
    return allowedMacProfileOwner(owner, allowForeign) ? { profile: name, ...owner } : null;
  }
  const pid = await readProfileBrowserPid(dir, options.isAlive);
  if (pid === null) return null;
  const chromeBin = options.chromeBin
    ? options.chromeBin
    : (resolveManagedChromeBinary().chromeBin ?? resolveChromeBinary());
  return { profile: name, pid, bundleId: chromeBundleIdFor(chromeBin ?? "") };
}

/**
 * Page script: a form field's value, or null for a password box. What the page scripts read goes
 * to an agent, so a typed password must never be part of it. The autocomplete check keeps the box
 * covered while the page's own "show password" button has switched it to plain text.
 */
const READABLE_VALUE_SCRIPT = `const readableValue = (el) => {
    const isPassword = el.type === "password"
      || /(^|\\s)(current|new)-password(\\s|$)/i.test(el.getAttribute("autocomplete") || "");
    return typeof el.value === "string" && !isPassword ? el.value : null;
  };`;

/** Page script: the visible interactive elements and a text excerpt. Shared with scout-desktop. */
export const SNAPSHOT_SCRIPT = `(() => {
  ${READABLE_VALUE_SCRIPT}
  const visible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const s = getComputedStyle(el);
    return s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0;
  };
  const cssSelector = (el) => {
    if (el.id) return "#" + CSS.escape(el.id);
    const testId = el.getAttribute("data-testid");
    if (testId) return '[data-testid="' + CSS.escape(testId) + '"]';
    const aria = el.getAttribute("aria-label");
    if (aria && aria.length <= 60) return el.tagName.toLowerCase() + '[aria-label="' + CSS.escape(aria) + '"]';
    const name = el.getAttribute("name");
    if (name) return el.tagName.toLowerCase() + '[name="' + CSS.escape(name) + '"]';
    const parts = [];
    let cur = el;
    for (let depth = 0; cur && cur.nodeType === 1 && depth < 4; depth++) {
      let part = cur.tagName.toLowerCase();
      if (cur.id) { parts.unshift("#" + CSS.escape(cur.id)); break; }
      const parent = cur.parentElement;
      if (parent) {
        const same = [...parent.children].filter((c) => c.tagName === cur.tagName);
        if (same.length > 1) part += ":nth-of-type(" + (same.indexOf(cur) + 1) + ")";
      }
      parts.unshift(part);
      cur = parent;
    }
    return parts.join(" > ");
  };
  const interactiveSelector = 'a[href], button, input, textarea, select, [role="button"], [role="link"], [role="tab"], [role="textbox"], [role="checkbox"], [role="menuitem"], [contenteditable="true"]';
  const elements = [];
  for (const el of document.querySelectorAll(interactiveSelector)) {
    if (!visible(el)) continue;
    const r = el.getBoundingClientRect();
    const text = (el.innerText || el.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 120);
    elements.push({
      selector: cssSelector(el),
      tagName: el.tagName.toLowerCase(),
      role: el.getAttribute("role") || null,
      label: el.getAttribute("aria-label") || el.getAttribute("title") || el.getAttribute("placeholder") || text || null,
      text,
      value: readableValue(el)?.slice(0, 120) ?? null,
      href: el.getAttribute("href") || null,
      rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
    });
    if (elements.length >= 100) break;
  }
  const active = document.activeElement && document.activeElement !== document.body
    ? { tagName: document.activeElement.tagName.toLowerCase(), selector: cssSelector(document.activeElement) }
    : null;
  const textExcerpt = (document.body?.innerText || "").replace(/\\s+/g, " ").trim().slice(0, 2400);
  return {
    url: location.href,
    title: document.title,
    readyState: document.readyState,
    viewport: { width: window.innerWidth, height: window.innerHeight, deviceScaleFactor: window.devicePixelRatio || 1 },
    activeElement: active,
    elements,
    textExcerpt,
  };
})()`;

export function buildClickScript(selector?: string, label?: string): string {
  return `(() => {
    ${READABLE_VALUE_SCRIPT}
    const query = ${JSON.stringify({ selector: selector ?? null, label: label ?? null })};
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const s = getComputedStyle(el);
      return s.visibility !== "hidden" && s.display !== "none";
    };
    const queryAllDeep = (sel) => {
      const out = [];
      const seen = new Set();
      const visit = (root) => {
        try {
          for (const el of root.querySelectorAll(sel)) {
            if (!seen.has(el)) { seen.add(el); out.push(el); }
          }
        } catch {}
        for (const el of root.querySelectorAll("*")) {
          if (el.shadowRoot) visit(el.shadowRoot);
        }
      };
      visit(document);
      return out;
    };
    const labelledByText = (el) => {
      const ids = (el.getAttribute("aria-labelledby") || "").trim().split(/\\s+/).filter(Boolean);
      if (!ids.length) return "";
      return ids.map((id) => document.getElementById(id)?.textContent || "").join(" ").replace(/\\s+/g, " ").trim();
    };
    const labelOf = (el) => [
      el.getAttribute("aria-label"),
      labelledByText(el),
      el.getAttribute("title"),
      el.getAttribute("placeholder"),
      el.innerText,
      el.textContent,
      readableValue(el),
    ]
      .filter((v) => typeof v === "string")
      .map((v) => v.replace(/\\s+/g, " ").trim().toLowerCase())
      .filter(Boolean);
    const shortSelector = (el) => {
      if (el.id) return "#" + CSS.escape(el.id);
      const testId = el.getAttribute("data-testid");
      if (testId) return '[data-testid="' + testId.replace(/"/g, '\\\\"') + '"]';
      const aria = el.getAttribute("aria-label");
      if (aria) return el.tagName.toLowerCase() + '[aria-label="' + aria.replace(/"/g, '\\\\"') + '"]';
      return el.tagName.toLowerCase();
    };
    let target = null;
    if (query.selector) {
      try {
        const matches = queryAllDeep(query.selector);
        target = matches.find(visible) || matches[0] || null;
      } catch {
        // selector might actually be a human label
      }
    }
    const want = (query.label || (!target && query.selector) || "").trim().toLowerCase();
    const candidates = queryAllDeep('a, button, input, textarea, select, [role="button"], [role="link"], [role="tab"], [role="menuitem"], label').filter(visible);
    if (!target && want) {
      target = candidates.find((el) => labelOf(el).some((v) => v === want))
        || candidates.find((el) => labelOf(el).some((v) => v.includes(want)));
    }
    if (!target) {
      const tokens = want.split(/\\s+/).filter((t) => t.length > 1);
      const ranked = candidates
        .map((el) => {
          const labels = labelOf(el);
          const display = (el.getAttribute("aria-label") || el.innerText || el.textContent || el.getAttribute("title") || readableValue(el) || "").replace(/\\s+/g, " ").trim().slice(0, 80);
          let score = 0;
          for (const tok of tokens) {
            if (labels.some((v) => v.includes(tok))) score += 2;
          }
          return { el, display, score };
        })
        .filter((item) => item.display)
        .sort((a, b) => b.score - a.score)
        .slice(0, 5)
        .map((item) => ({ tagName: item.el.tagName.toLowerCase(), label: item.display, selector: shortSelector(item.el) }));
      const hint = ranked.length > 0 ? " Closest interactive elements: " + ranked.map((c) => JSON.stringify(c.label)).join(", ") : "";
      return { ok: false, error: "Element not found: " + (query.selector || query.label) + hint, candidates: ranked };
    }
    target.scrollIntoView({ block: "center", inline: "center" });
    if (typeof target.focus === "function") target.focus();
    target.click();
    return {
      ok: true,
      url: location.href,
      title: document.title,
      tagName: target.tagName.toLowerCase(),
      text: (target.innerText || target.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 120),
    };
  })()`;
}

export function buildFillScript(selector: string | undefined, label: string | undefined, text: string): string {
  return `(() => {
    const query = ${JSON.stringify({ selector: selector ?? null, label: label ?? null, text })};
    const visible = (el) => {
      const r = el.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return false;
      const s = getComputedStyle(el);
      return s.visibility !== "hidden" && s.display !== "none";
    };
    const queryAllDeep = (sel) => {
      const out = [];
      const seen = new Set();
      const visit = (root) => {
        try {
          for (const el of root.querySelectorAll(sel)) {
            if (!seen.has(el)) { seen.add(el); out.push(el); }
          }
        } catch {}
        for (const el of root.querySelectorAll("*")) {
          if (el.shadowRoot) visit(el.shadowRoot);
        }
      };
      visit(document);
      return out;
    };
    const associatedLabel = (el) => {
      const parts = [];
      if (el.labels && el.labels.length) {
        for (const l of el.labels) parts.push(l.textContent || "");
      }
      const closestLabel = el.closest && el.closest("label");
      if (closestLabel) parts.push(closestLabel.textContent || "");
      const ids = (el.getAttribute("aria-labelledby") || "").trim().split(/\\s+/).filter(Boolean);
      for (const id of ids) parts.push(document.getElementById(id)?.textContent || "");
      return parts.join(" ").replace(/\\s+/g, " ").trim();
    };
    const labelOf = (el) => [
      el.getAttribute("aria-label"),
      associatedLabel(el),
      el.getAttribute("placeholder"),
      el.getAttribute("name"),
      el.getAttribute("title"),
      el.id,
    ]
      .filter((v) => typeof v === "string")
      .map((v) => v.replace(/\\s+/g, " ").trim().toLowerCase())
      .filter(Boolean);
    const shortSelector = (el) => {
      if (el.id) return "#" + CSS.escape(el.id);
      const name = el.getAttribute("name");
      if (name) return el.tagName.toLowerCase() + '[name="' + name.replace(/"/g, '\\\\"') + '"]';
      const placeholder = el.getAttribute("placeholder");
      if (placeholder) return el.tagName.toLowerCase() + '[placeholder="' + placeholder.replace(/"/g, '\\\\"') + '"]';
      return el.tagName.toLowerCase();
    };
    let target = null;
    if (query.selector) {
      try {
        const matches = queryAllDeep(query.selector);
        target = matches.find(visible) || matches[0] || null;
      } catch {}
    }
    const want = (query.label || (!target && query.selector) || "").trim().toLowerCase();
    const candidates = queryAllDeep('input, textarea, [contenteditable="true"], [role="textbox"]').filter(visible);
    if (!target && want) {
      target = candidates.find((el) => labelOf(el).some((v) => v === want))
        || candidates.find((el) => labelOf(el).some((v) => v.includes(want)));
    }
    if (!target) {
      const tokens = want.split(/\\s+/).filter((t) => t.length > 1);
      const ranked = candidates
        .map((el) => {
          const labels = labelOf(el);
          const display = (el.getAttribute("aria-label") || associatedLabel(el) || el.getAttribute("placeholder") || el.getAttribute("name") || el.id || "").replace(/\\s+/g, " ").trim().slice(0, 80);
          let score = 0;
          for (const tok of tokens) {
            if (labels.some((v) => v.includes(tok))) score += 2;
          }
          return { el, display, score };
        })
        .filter((item) => item.display)
        .sort((a, b) => b.score - a.score)
        .slice(0, 5)
        .map((item) => ({ tagName: item.el.tagName.toLowerCase(), label: item.display, selector: shortSelector(item.el) }));
      const hint = ranked.length > 0 ? " Closest editable elements: " + ranked.map((c) => JSON.stringify(c.label)).join(", ") : "";
      return { ok: false, error: "Editable element not found: " + (query.selector || query.label) + hint, candidates: ranked };
    }
    target.scrollIntoView({ block: "center", inline: "center" });
    if (typeof target.focus === "function") target.focus();
    if (target.isContentEditable) {
      target.textContent = query.text;
    } else {
      const proto = target instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
      if (setter) setter.call(target, query.text);
      else target.value = query.text;
    }
    target.dispatchEvent(new Event("input", { bubbles: true }));
    target.dispatchEvent(new Event("change", { bubbles: true }));
    return {
      ok: true,
      url: location.href,
      title: document.title,
      tagName: target.tagName.toLowerCase(),
    };
  })()`;
}

export const SCOUT_BROWSER_CONTEXT_COOKIE = "scout_browser_context";
export const SCOUT_BROWSER_CONTEXT_GLOBAL = "__SCOUT_BROWSER_CONTEXT__";

export type ScoutBrowserPageContext = {
  managed: true;
  screen: "agent" | "live";
  virtualAgentSpace: boolean;
};

/**
 * Returns the canonical loopback origin when `url` targets a local host
 * surface (`127.0.0.1`, `localhost`, or `::1`). Returns null for all external
 * sites so private Scout browser-automation flags are never exposed off-host.
 */
export function localScoutBrowserContextOrigin(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    const host = parsed.hostname.toLowerCase();
    if (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]") {
      return parsed.origin;
    }
    return null;
  } catch {
    return null;
  }
}

export function buildScoutBrowserContext(isAgentSpace: boolean): ScoutBrowserPageContext {
  return {
    managed: true,
    screen: isAgentSpace ? "agent" : "live",
    virtualAgentSpace: isAgentSpace,
  };
}

export function buildScoutBrowserContextScript(origin: string, context: ScoutBrowserPageContext): string {
  return `(() => { if (location.origin === ${JSON.stringify(origin)}) { window.${SCOUT_BROWSER_CONTEXT_GLOBAL} = Object.freeze(${JSON.stringify(context)}); } })();`;
}

export type ScoutProfileSetupStep = {
  id: "chrome" | "profile" | "bridge" | "extension" | "files" | "access";
  status: "ok" | "created" | "would_create" | "missing" | "not_set_up" | "disconnected" | "optional" | "failed";
  detail: string;
  /** What to do when this step is not ok. */
  next?: string;
};

export type ScoutNativeBrowserAdapter = BrowserAdapter & {
  /**
   * Checks, and unless `dryRun` creates, the Scout profile folder inside normal
   * Chrome's own User Data folder. Idempotent; never touches Local State or another profile.
   */
  prepareScoutProfile(options?: { dryRun?: boolean; profile?: string }): Promise<{
    profileDirectory: string;
    steps: ScoutProfileSetupStep[];
  }>;
  /** Opens a window of the given Scout profile in normal Chrome (no URL, no foreign user data folder). */
  openScoutProfileWindow(profileDirectory?: string, purpose?: "setup" | "resume"): Promise<void>;
};

export function createScoutNativeBrowserAdapter(options: ScoutNativeBrowserOptions = {}): ScoutNativeBrowserAdapter {
  const platform = options.platform ?? process.platform;
  const exists = options.existsSyncImpl ?? existsSync;
  const env = options.env ?? process.env;
  const supportDir = options.supportDir ?? join(homedir(), "Library/Application Support");
  const chromeUserDataDir = options.chromeUserDataDir
    ?? (platform === "darwin"
      ? join(supportDir, "Google/Chrome")
      : options.supportDir
        ? join(supportDir, "google-chrome")
        : join(homedir(), ".config/google-chrome"));
  const scoutProfileDirectory = safeResolveScoutProfileDirectory(
    options.scoutProfileDirectory ?? env.SCOUT_CHROME_PROFILE_DIRECTORY,
  );
  const allowForeignPersonalChrome = options.allowPersonalChromeForeignDataDir === true
    || isTruthyEnvFlag(env[PERSONAL_CHROME_FOREIGN_DIR_OVERRIDE_ENV]);
  const defaultCdpPort = options.cdpPort
    ?? Number(env.SCOUT_BROWSER_DEBUG_PORT ?? env.ACTION_BROWSER_DEBUG_PORT ?? DEFAULT_CDP_PORT);
  const defaultProfile = options.defaultProfile ?? env.SCOUT_BROWSER_PROFILE ?? DEFAULT_PROFILE_NAME;
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? (() => Date.now());
  const rmImpl = options.rmImpl ?? rm;
  const isCaseInsensitive = platform === "darwin" || platform === "win32";
  const normalizeDirKey = (value: string | undefined): string | null => {
    const trimmed = value?.trim();
    if (!trimmed) return null;
    return isCaseInsensitive ? trimmed.toLowerCase() : trimmed;
  };
  const verifiedManagedPorts = new Map<number, { profile: string; profileDir: string; wsPath: string }>();
  const macOwner = options.readMacProfileOwner ?? readMacProfileOwner;

  async function verifyManagedEndpointOwnership(
    profileName: string,
    profileDirOverride?: string,
    expected?: { port: number; wsPath: string },
  ): Promise<{ port: number; wsUrl: string; wsPath: string; profile: string; profileDir: string; verifiedManaged: true } | null> {
    let safeName: string;
    try {
      safeName = validateManagedProfileName(profileName);
    } catch {
      return null;
    }
    const dir = profileDirOverride ?? existingProfileDir(supportDir, safeName, platform);
    if (!dir) return null;
    // Re-verify containment, no-symlink, and foreignness from regular Chrome's User Data dir every time.
    const verifiedDir = existingProfileDir(supportDir, safeName, platform);
    if (!verifiedDir || canonicalizePath(verifiedDir, platform) !== canonicalizePath(dir, platform)) {
      return null;
    }
    if (!isForeignUserDataDir(verifiedDir, chromeUserDataDir, platform)) {
      return null;
    }

    const activeInfo = await readDevToolsActivePortInfo(verifiedDir);
    if (!activeInfo?.wsPath) return null;
    if (platform === "darwin" && !allowedMacProfileOwner(await macOwner(verifiedDir), allowForeignPersonalChrome)) return null;
    if (expected && (activeInfo.port !== expected.port || activeInfo.wsPath !== expected.wsPath)) {
      return null;
    }

    // Always check regular Chrome collision (even on cached lookups!).
    const regularDebugInfo = await readDevToolsActivePortInfo(chromeUserDataDir);
    if (
      regularDebugInfo
      && (activeInfo.port === regularDebugInfo.port
        || (regularDebugInfo.wsPath && activeInfo.wsPath === regularDebugInfo.wsPath))
    ) {
      return null;
    }

    const hit = await probeCdpPort(activeInfo.port);
    if (!hit || !wsUrlMatchesEndpoint(hit.wsUrl, activeInfo.port, activeInfo.wsPath)) {
      return null;
    }

    const verifiedWsUrl = buildVerifiedLoopbackWsUrl(activeInfo.port, activeInfo.wsPath);
    verifiedManagedPorts.set(activeInfo.port, {
      profile: safeName,
      profileDir: verifiedDir,
      wsPath: activeInfo.wsPath,
    });
    return {
      port: activeInfo.port,
      wsUrl: verifiedWsUrl,
      wsPath: activeInfo.wsPath,
      profile: safeName,
      profileDir: verifiedDir,
      verifiedManaged: true,
    };
  }

  async function discoverManagedProfiles(probeLive = false): Promise<BrowserProfileInfo[]> {
    const [scoutProfiles, actionProfiles] = await Promise.all([
      listProfileDir(join(supportDir, "Scout/ChromeProfiles"), "scout"),
      listProfileDir(join(supportDir, "Action/ChromeProfiles"), "action"),
    ]);
    const seen = new Set(scoutProfiles.map((p) => p.name));
    const merged = [...scoutProfiles, ...actionProfiles.filter((p) => !seen.has(p.name))];
    if (!probeLive) return merged;
    return Promise.all(merged.map(async (profile) => {
      const verified = await verifyManagedEndpointOwnership(profile.name);
      if (!verified) return profile;
      return { ...profile, active: true, cdpPort: verified.port };
    }));
  }

  async function discoverProfiles(probeLive = false): Promise<{
    accessHint?: string;
    managed: BrowserProfileInfo[];
    regular: BrowserProfileInfo[];
    scoutScoped: BrowserProfileInfo[];
    personal: BrowserProfileInfo[];
    all: BrowserProfileInfo[];
  }> {
    let accessHint: string | undefined;
    const [managed, regular] = await Promise.all([
      discoverManagedProfiles(probeLive),
      readRegularChromeProfiles(chromeUserDataDir, { scoutProfileDirectory, platform, onDenied: e => { accessHint = chromeAccessHint(e, platform, env); } }),
    ]);
    const scoutScoped = regular.filter((p) => p.profileScope === "scout-scoped");
    const personal = regular.filter((p) => p.profileScope !== "scout-scoped");
    return { accessHint, managed, regular, scoutScoped, personal, all: [...managed, ...regular] };
  }

  async function resolveProfileDir(profileName: string): Promise<string> {
    const safeName = validateManagedProfileName(profileName);
    const existing = existingProfileDir(supportDir, safeName, platform);
    if (existing) return existing;
    const rootDir = join(supportDir, "Scout/ChromeProfiles");
    const scoutDir = assertContainedDirectoryNoSymlink(rootDir, safeName, platform, "managed Chrome profile directory");
    if (!isForeignUserDataDir(scoutDir, chromeUserDataDir, platform)) {
      throw new Error(`Managed profile directory '${safeName}' must not alias regular Chrome's User Data directory.`);
    }
    await mkdir(scoutDir, { recursive: true });
    return assertContainedDirectoryNoSymlink(rootDir, safeName, platform, "managed Chrome profile directory");
  }

  async function profilePid(profileName: string): Promise<{ pid?: number }> {
    const dir = existingProfileDir(supportDir, profileName, platform);
    const pid = dir ? await readProfileBrowserPid(dir) : null;
    return pid === null ? {} : { pid };
  }

  async function probeCdpPort(port: number): Promise<{ port: number; wsUrl?: string } | null> {
    try {
      const response = await fetchImpl(`http://127.0.0.1:${port}/json/version`, {
        signal: AbortSignal.timeout(1_200),
      });
      if (!response.ok) return null;
      const payload = (await response.json().catch(() => ({}))) as { webSocketDebuggerUrl?: string };
      return { port, wsUrl: payload.webSocketDebuggerUrl };
    } catch {
      return null;
    }
  }

  async function findRegularChromeRemoteDebugging(): Promise<{ port: number; wsUrl: string } | null> {
    const info = await readDevToolsActivePortInfo(chromeUserDataDir);
    if (!info?.wsPath) return null;
    const hit = await probeCdpPort(info.port);
    if (!hit) return null;
    if (!wsUrlMatchesEndpoint(hit.wsUrl, info.port, info.wsPath)) {
      return null;
    }
    return {
      port: info.port,
      wsUrl: buildVerifiedLoopbackWsUrl(info.port, info.wsPath),
    };
  }

  async function findLiveCdpPortForProfile(
    profileName: string,
  ): Promise<{ port: number; wsUrl: string; verifiedManaged: true } | null> {
    const safeName = validateManagedProfileName(profileName);
    const direct = await verifyManagedEndpointOwnership(safeName);
    if (direct) return direct;
    for (const [port, owned] of [...verifiedManagedPorts.entries()]) {
      if (owned.profile !== safeName) continue;
      const revalidated = await verifyManagedEndpointOwnership(owned.profile, owned.profileDir, {
        port,
        wsPath: owned.wsPath,
      });
      if (revalidated) return revalidated;
      verifiedManagedPorts.delete(port);
    }
    return null;
  }

  async function findLiveCdpPort(
    profileName?: string,
    explicit = false,
  ): Promise<{ port: number; wsUrl: string; profile?: string; verifiedManaged: true } | null> {
    if (profileName) {
      const safeName = validateManagedProfileName(profileName);
      const direct = await findLiveCdpPortForProfile(safeName);
      if (direct) return { ...direct, profile: safeName };
    }
    if (explicit) {
      return null;
    }
    const managed = await discoverManagedProfiles(true);
    const activeProfiles = managed.filter((p) => p.active && p.cdpPort !== undefined);
    if (activeProfiles[0]) {
      const hit = await findLiveCdpPortForProfile(activeProfiles[0].name);
      if (hit) return { ...hit, profile: activeProfiles[0].name };
    }
    for (const [port, owned] of [...verifiedManagedPorts.entries()]) {
      const revalidated = await verifyManagedEndpointOwnership(owned.profile, owned.profileDir, {
        port,
        wsPath: owned.wsPath,
      });
      if (revalidated) return { ...revalidated, profile: owned.profile };
      verifiedManagedPorts.delete(port);
    }
    return null;
  }

  async function defaultLaunchChrome(args: {
    chromeBin: string;
    profileDir: string;
    cdpPort: number;
    url?: string;
    background?: boolean;
    windowBounds?: BrowserWindowBounds;
  }): Promise<void> {
    const canonicalBin = canonicalizePathPreservingCase(args.chromeBin);
    if (isForeignUserDataDir(args.profileDir, chromeUserDataDir, platform)) {
      const binIdentity = classifyMacOsAppBundle(canonicalBin, platform);
      if (binIdentity.state === "unknown") {
        throw new Error(unknownAppBundleError(canonicalBin, binIdentity.reason));
      }
      if (binIdentity.state === "verified_personal" && !allowForeignPersonalChrome) {
        throw new Error(personalChromeForeignDirError(canonicalBin));
      }
    }
    let safeUrl = "about:blank";
    if (args.url !== undefined) {
      const validated = validateBrowserUrl(args.url);
      if (!validated.ok) throw new Error(validated.error);
      safeUrl = validated.url;
    }
    const chromeArgs = [
      `--user-data-dir=${args.profileDir}`,
      `--remote-debugging-port=${args.cdpPort}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-timer-throttling",
      ...(args.windowBounds
        ? [
            `--window-position=${args.windowBounds.x},${args.windowBounds.y}`,
            `--window-size=${args.windowBounds.width},${args.windowBounds.height}`,
          ]
        : []),
      "--",
      safeUrl,
    ];
    if (platform === "darwin" && (args.background || Boolean(args.windowBounds))) {
      const appBundle = enclosingAppBundlePath(canonicalBin) ?? canonicalBin;
      if (isForeignUserDataDir(args.profileDir, chromeUserDataDir, platform)) {
        const bundleIdentity = classifyMacOsAppBundle(appBundle, platform);
        if (bundleIdentity.state === "unknown") {
          throw new Error(unknownAppBundleError(appBundle, bundleIdentity.reason));
        }
        if (bundleIdentity.state === "verified_personal" && !allowForeignPersonalChrome) {
          throw new Error(personalChromeForeignDirError(appBundle));
        }
      }
      const child = spawn("open", ["-n", "-g", "-a", appBundle, "--args", ...chromeArgs], {
        detached: true,
        stdio: "ignore",
      });
      child.unref();
      return;
    }
    const child = spawn(canonicalBin, chromeArgs, {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  }

  async function ensureCdpReady(
    profileName: string,
    explicitProfile: boolean,
    url?: string,
    background?: boolean,
    windowBounds?: BrowserWindowBounds,
  ): Promise<{ port: number; wsUrl?: string; verifiedManaged: boolean }> {
    const safeName = validateManagedProfileName(profileName);
    const existing = await findLiveCdpPort(safeName, explicitProfile);
    if (existing) return existing;

    const managedBinary = resolveManagedChromeBinary({
      explicit: options.chromeBin,
      platform,
      exists,
      env,
      allowPersonalChromeForeignDataDir: allowForeignPersonalChrome,
    });
    if (!managedBinary.chromeBin) {
      throw new Error(
        managedBinary.reason
          ?? "No safe Chromium binary was found on this host for isolated managed CDP.",
      );
    }
    const profileDir = await resolveProfileDir(safeName);
    if (platform === "darwin" && await macOwner(profileDir)) {
      throw new Error("A running browser owns this profile but could not be verified. Use the Scout profile in regular Google Chrome.");
    }
    if (isForeignUserDataDir(profileDir, chromeUserDataDir, platform)) {
      const managedIdentity = classifyMacOsAppBundle(managedBinary.chromeBin, platform);
      if (managedIdentity.state === "unknown") {
        throw new Error(unknownAppBundleError(managedBinary.chromeBin, managedIdentity.reason));
      }
      if (managedIdentity.state === "verified_personal" && !allowForeignPersonalChrome) {
        throw new Error(personalChromeForeignDirError(managedBinary.chromeBin));
      }
    }
    let validatedUrl: string | undefined;
    if (url !== undefined) {
      const checked = validateBrowserUrl(url);
      if (!checked.ok) throw new Error(checked.error);
      validatedUrl = checked.url;
    }
    // Fail-closed cleanup of any stale pre-launch DevToolsActivePort (allow ONLY ENOENT),
    // verify the file is absent prior to spawning, and launch with --remote-debugging-port=0
    // so Chromium allocates an ephemeral port and writes a fresh DevToolsActivePort post-launch.
    const activePortPath = join(profileDir, "DevToolsActivePort");
    try {
      await rmImpl(activePortPath, { force: false });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT") {
        throw new Error(
          `Refusing managed Chrome launch because stale DevToolsActivePort at ${activePortPath} could not be removed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    if (existsSync(activePortPath)) {
      throw new Error(
        `Refusing managed Chrome launch because stale DevToolsActivePort at ${activePortPath} still exists before spawn.`,
      );
    }
    const launcher = options.launchChrome ?? defaultLaunchChrome;
    await launcher({
      chromeBin: managedBinary.chromeBin,
      profileDir,
      cdpPort: 0,
      url: validatedUrl,
      background,
      windowBounds,
    });

    const deadline = Date.now() + CHROME_LAUNCH_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (existsSync(activePortPath)) {
        const verified = await verifyManagedEndpointOwnership(safeName, profileDir);
        if (verified) {
          return verified;
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
    throw new Error(`Managed Chrome launched with profile '${safeName}' (--remote-debugging-port=0) but verified DevToolsActivePort (port + wsPath) did not respond.`);
  }

  function expectedPageWsPathForTargetId(targetId: string | undefined): string | null {
    if (typeof targetId !== "string") return null;
    const id = targetId.trim();
    if (!id || id !== targetId || /[\s/?#\\\x00-\x1f\x7f]/.test(id)) return null;
    return `/devtools/page/${id}`;
  }

  async function listPageTargets(port: number): Promise<CdpTarget[]> {
    const response = await fetchImpl(`http://127.0.0.1:${port}/json/list`, {
      signal: AbortSignal.timeout(3_000),
    });
    if (!response.ok) throw new Error(`Chrome CDP /json/list returned HTTP ${response.status}`);
    const targets = (await response.json()) as CdpTarget[];
    const verified: CdpTarget[] = [];
    for (const t of targets) {
      if (t.type !== "page" || !t.webSocketDebuggerUrl) continue;
      const expectedWsPath = expectedPageWsPathForTargetId(t.id);
      if (!expectedWsPath) continue;
      if (!wsUrlMatchesEndpoint(t.webSocketDebuggerUrl, port, expectedWsPath)) continue;
      verified.push({
        ...t,
        webSocketDebuggerUrl: buildVerifiedLoopbackWsUrl(port, expectedWsPath),
      });
    }
    return verified;
  }

  async function pickTarget(
    port: number,
    request: BrowserActionRequest,
    pickOptions: { allowFallbackToFirst?: boolean } = {},
  ): Promise<CdpTarget> {
    let normalizedTabId: string | undefined;
    if (request.tabId !== undefined) {
      const validated = validateBrowserTabId(request.tabId);
      if (!validated.ok) throw new Error(validated.error);
      normalizedTabId = validated.tabId;
    }
    if (request.url !== undefined && !pickOptions.allowFallbackToFirst) {
      if (!request.url.trim()) {
        throw new Error("Invalid url selector: must be a non-empty string.");
      }
    }
    const targets = await listPageTargets(port);
    if (targets.length === 0) {
      throw new Error("Chrome has no open page tabs. Call scua_browser_open first.");
    }
    if (normalizedTabId !== undefined) {
      const exact = targets.find((t) => t.id === normalizedTabId);
      if (exact) return exact;
      if (!pickOptions.allowFallbackToFirst) {
        throw new Error(`Tab '${normalizedTabId}' not found.`);
      }
    }
    if (request.url !== undefined) {
      const normalizedUrl = request.url.trim();
      const matched = targets.find((t) => t.url === normalizedUrl || t.url.startsWith(normalizedUrl));
      if (matched) return matched;
      if (!pickOptions.allowFallbackToFirst) {
        throw new Error(`No open tab matches URL '${normalizedUrl}'.`);
      }
    }
    return targets[0]!;
  }

  async function openNewTab(port: number, url: string): Promise<CdpTarget> {
    const encoded = encodeURIComponent(url);
    for (const method of ["PUT", "GET"] as const) {
      try {
        const res = await fetchImpl(`http://127.0.0.1:${port}/json/new?${encoded}`, {
          method,
          signal: AbortSignal.timeout(5_000),
        });
        if (res.ok) {
          const target = (await res.json()) as CdpTarget;
          const expectedWsPath = expectedPageWsPathForTargetId(target.id);
          if (expectedWsPath && wsUrlMatchesEndpoint(target.webSocketDebuggerUrl, port, expectedWsPath)) {
            return { ...target, webSocketDebuggerUrl: buildVerifiedLoopbackWsUrl(port, expectedWsPath) };
          }
        }
      } catch {
        // try fallback method
      }
    }
    const targets = await listPageTargets(port);
    if (targets[0]) return targets[0];
    throw new Error("Could not create a new tab in managed Chrome.");
  }

  const connectCdp = options.connectCdp ?? ((wsUrl: string) => CdpSession.connect(wsUrl));

  async function withPage<T>(target: CdpTarget, fn: (session: CdpSessionLike) => Promise<T>): Promise<T> {
    const session = await connectCdp(target.webSocketDebuggerUrl!);
    try {
      return await fn(session);
    } finally {
      session.close();
    }
  }

  /**
   * Whether the tab's window is on the agent screen, moving it there when it is
   * not. The answer is read back from the browser: a move that was asked for is
   * not a move that happened.
   */
  async function placeOnAgentScreen(session: CdpSessionLike, targetId: string, screen: BrowserWindowBounds, fill = false): Promise<boolean> {
    type WindowReading = { windowId?: number; bounds?: { left?: number; top?: number; width?: number; height?: number; windowState?: string } };
    const read = () => session.call<WindowReading>("Browser.getWindowForTarget", { targetId }).catch(() => null);
    const onScreen = (reading: WindowReading | null): boolean => {
      const { left, top, width, height, windowState } = reading?.bounds ?? {};
      if (left === undefined || top === undefined || !width || !height || windowState === "minimized") return false;
      // The host may nudge a window for its menu bar, so the middle of the window decides.
      const x = left + width / 2;
      const y = top + height / 2;
      return x >= screen.x && x < screen.x + screen.width && y >= screen.y && y < screen.y + screen.height;
    };
    const before = await read();
    if (typeof before?.windowId !== "number") return false;
    if (!fill && onScreen(before)) return true;
    await session.call("Browser.setWindowBounds", {
      windowId: before.windowId,
      bounds: { left: screen.x, top: screen.y, width: screen.width, height: screen.height, windowState: "normal" },
    }).catch(() => {});
    for (let attempt = 0; attempt < 5; attempt += 1) {
      if (onScreen(await read())) return true;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return false;
  }

  const notPlacedReceipt = (request: BrowserActionRequest, lease: BrowserLease | undefined, at: number): BrowserReceipt => ({
    ok: false,
    action: request.action,
    adapter: "scout-native",
    mode: "managed",
    leaseId: lease?.leaseId,
    url: request.url,
    controlAvailable: true,
    windowPlacement: "elsewhere",
    error: "The browser window could not be put on the agent screen. The browser action was not run.",
    data: { code: "agent_screen_not_placed", retryable: true, next: "Check the agent screen with scua_layer_status, then open the page again." },
    at,
  });

  async function defaultOpenRegularUrl(
    url: string,
    regularOptions?: {
      profileDirectory?: string;
      profileName?: string;
      profileScope?: "scout-scoped" | "personal";
    },
  ): Promise<void> {
    const validatedUrl = validateBrowserUrl(url);
    if (!validatedUrl.ok) {
      throw new Error(validatedUrl.error);
    }
    return launchRegularWindow(validatedUrl.url, regularOptions?.profileDirectory);
  }

  // Extension settings are a fixed setup destination, never a caller-supplied URL.
  async function launchRegularWindow(safeUrl: string, directory?: string) {
    const safeProfileDir = directory
      ? validateChromeProfileDirectory(directory)
      : undefined;
    if (!safeProfileDir) {
      throw new Error("Regular Chrome open requires a concrete --profile-directory (refusing profile-less launch).");
    }
    assertRegularProfileDirectorySafe(chromeUserDataDir, safeProfileDir, platform);

    const chromeBin = resolveChromeBinary(options.chromeBin, { platform, exists, env });
    if (!chromeBin) {
      throw new Error(
        `Cannot open regular Chrome profile '${safeProfileDir}': Google Chrome binary was not found on this host `
        + `(refusing profile-less fallback that could open in the wrong personal profile).`,
      );
    }
    // Invoking the Chrome binary directly with --profile-directory (and NO foreign
    // --user-data-dir) hands off over Chrome's singleton IPC to that exact profile
    // window inside normal Chrome, whereas `open -a ... --args` drops `--args`
    // when Chrome is already running.
    const child = spawn(chromeBin, [`--profile-directory=${safeProfileDir}`, "--", safeUrl], {
      detached: true,
      stdio: "ignore",
    });
    child.unref();
  }

  function matchRegularProfile(
    requested: string | undefined,
    regularProfiles: BrowserProfileInfo[],
  ): { match: BrowserProfileInfo | null; error?: string } {
    if (!requested || requested.trim().toLowerCase() === "scout") {
      return { match: scoutMatch(regularProfiles, requested?.trim() || scoutProfileDirectory) ?? null };
    }
    const dirNeedle = normalizeDirKey(requested);
    const byDir = dirNeedle ? regularProfiles.find((p) => normalizeDirKey(p.directory) === dirNeedle) : undefined;
    if (byDir) return { match: byDir };
    // A reserved directory may need setup. A mutable display name cannot stand in for it.
    if (isDedicatedScoutDirectoryName(requested)) return { match: null };
    const nameNeedle = requested.trim().toLowerCase();
    const byName = regularProfiles.find((p) => p.name.toLowerCase() === nameNeedle);
    if (byName) return { match: byName };
    if (regularProfiles.length > 0) {
      const choices = regularProfiles
        .map((p) => (p.directory && p.directory !== p.name ? `${p.name} (${p.directory})` : p.name))
        .join(", ");
      return {
        match: null,
        error: `Unknown regular Chrome profile '${requested}'. Available regular Chrome profiles: ${choices}.`,
      };
    }
    let safeDir: string;
    try {
      safeDir = validateChromeProfileDirectory(requested);
      assertRegularProfileDirectorySafe(chromeUserDataDir, safeDir, platform);
    } catch (error) {
      return {
        match: null,
        error: error instanceof Error ? error.message : `Invalid Chrome profile directory name: '${requested}'.`,
      };
    }
    return {
      match: {
        name: safeDir,
        source: "chrome",
        mode: "regular",
        profileScope: classifyRegularChromeProfileScope(safeDir, safeDir, scoutProfileDirectory),
        directory: safeDir,
      },
    };
  }

  async function resolveRegularProfileForRequest(
    request: BrowserActionRequest,
    regularProfiles: BrowserProfileInfo[],
  ): Promise<{
    match: BrowserProfileInfo | null;
    created?: boolean;
    error?: string;
    code?: string;
  }> {
    if (!request.profile) {
      if (request.profileScope === "personal") {
        return {
          match: null,
          code: "personal_profile_permission_required",
          error: "Targeting a personal Chrome profile requires naming the profile (e.g. 'Default' or 'Work') and passing allowPersonalProfile: true (or holding a personal-profile lease).",
        };
      }
      // Mode 1 (default): real normal Chrome, dedicated Scout-scoped user profile (--profile-directory=Scout).
      const existingScout = matchRegularProfile(undefined, regularProfiles).match;
      if (existingScout?.directory) {
        assertRegularProfileDirectorySafe(chromeUserDataDir, existingScout.directory, platform);
        return { match: existingScout };
      }
      const ensured = await ensureScoutChromeProfile(chromeUserDataDir, {
        directory: scoutProfileDirectory,
        platform,
      });
      return {
        match: {
          name: ensured.name,
          source: "chrome",
          mode: "regular",
          profileScope: "scout-scoped",
          directory: ensured.directory,
        },
        created: ensured.created,
      };
    }

    const matched = matchRegularProfile(request.profile, regularProfiles);
    if (matched.match) {
      const dir = matched.match.directory ?? matched.match.name;
      const safeDir = validateChromeProfileDirectory(dir);
      assertRegularProfileDirectorySafe(chromeUserDataDir, safeDir, platform);
      const scope = request.profile.trim().toLowerCase() === "scout" ? matched.match.profileScope
        : classifyRegularChromeProfileScope(safeDir, matched.match.name, scoutProfileDirectory);
      const normalized: BrowserProfileInfo = { ...matched.match, directory: safeDir, profileScope: scope };
      if (request.profileScope === "scout-scoped" && scope === "personal") {
        return {
          match: null,
          code: "profile_scope_mismatch",
          error: `Profile '${normalized.name}' (${normalized.directory}) is a personal Chrome profile, not a Scout-scoped profile. Omit profile or use '${scoutProfileDirectory}' for Scout-scoped browsing, or pass profileScope: "personal" with allowPersonalProfile: true.`,
        };
      }
      return { match: normalized };
    }

    // If the caller explicitly requested a dedicated Scout-scoped profile directory (e.g. "Scout" or "Scout-Staging")
    // that doesn't exist yet in Local State, prepare it cleanly inside normal Chrome's User Data dir.
    const requestedTrimmed = request.profile.trim();
    if (
      request.profileScope !== "personal"
      && isDedicatedScoutDirectoryName(requestedTrimmed)
    ) {
      const ensured = await ensureScoutChromeProfile(chromeUserDataDir, {
        directory: requestedTrimmed,
        name: requestedTrimmed,
        platform,
      });
      return {
        match: {
          name: ensured.name,
          source: "chrome",
          mode: "regular",
          profileScope: "scout-scoped",
          directory: ensured.directory,
        },
        created: ensured.created,
      };
    }

    return { match: null, error: matched.error };
  }

  function resolveFrozenLeaseDirectory(lease: BrowserLease): string | null {
    // Prefer the canonical directory frozen at lease acquisition time (case-sensitive on Linux/POSIX).
    if (lease.profileDirectory?.trim()) {
      return normalizeDirKey(lease.profileDirectory);
    }
    // Never reinterpret a mutable display name against a potentially mutated Local State:
    // accept lease.profile without profileDirectory ONLY if it is already a canonical Chrome directory.
    const raw = lease.profile?.trim();
    if (!raw) return null;
    if (isPersonalChromeDirectoryName(raw) || isDedicatedScoutDirectoryName(raw)) {
      return normalizeDirKey(raw);
    }
    return null;
  }

  function isPersonalProfilePermitted(
    request: BrowserActionRequest,
    lease: BrowserLease | undefined,
    resolved: BrowserProfileInfo,
  ): boolean {
    if (resolved.profileScope !== "personal") return true;
    if (request.allowPersonalProfile === true) return true;
    if (
      lease?.personalProfilePermitted === true
      && typeof lease.expiresAt === "number"
      && lease.expiresAt > now()
      && lease.driverId === request.driverId
      && lease.adapter === "scout-native"
      && lease.mode === "regular"
      && lease.profileScope === "personal"
    ) {
      const resolvedDir = normalizeDirKey(resolved.directory);
      if (!resolvedDir) return false;
      const frozenLeaseDir = resolveFrozenLeaseDirectory(lease);
      if (!frozenLeaseDir) return false;
      return frozenLeaseDir === resolvedDir;
    }
    return false;
  }

  async function executeCdpAction(
    cdp: { port: number; wsUrl?: string; profile?: string; verifiedManaged?: boolean },
    mode: "managed" | "regular",
    profileMeta: { profile?: string; profileDirectory?: string; profileScope?: "scout-scoped" | "personal" | "managed" },
    request: BrowserActionRequest,
    lease: BrowserLease | undefined,
    at: number,
  ): Promise<BrowserReceipt> {
    if (mode === "managed" && cdp.verifiedManaged !== true) {
      return {
        ok: false,
        action: request.action,
        adapter: "scout-native",
        mode: "managed",
        leaseId: lease?.leaseId,
        url: request.url,
        controlAvailable: false,
        error: "Refusing managed CDP action because managed profile ownership could not be verified.",
        data: { code: "unverified_managed_cdp_ownership", cdpPort: cdp.port },
        at,
      };
    }

    if (request.action === "tabs") {
      const targets = await listPageTargets(cdp.port);
      return {
        ok: true,
        action: "tabs",
        adapter: "scout-native",
        mode,
        leaseId: lease?.leaseId,
        controlAvailable: true,
        data: {
          cdpPort: cdp.port,
          ...(cdp.profile ?? profileMeta.profile ? { profile: cdp.profile ?? profileMeta.profile } : {}),
          ...(profileMeta.profileDirectory ? { profileDirectory: profileMeta.profileDirectory } : {}),
          ...(profileMeta.profileScope ? { profileScope: profileMeta.profileScope } : {}),
          tabs: targets.map((t, idx) => ({ id: t.id, title: t.title, url: t.url, active: idx === 0 })),
        },
        at,
      };
    }

    if (request.action === "close") {
      if (request.scope === "browser") {
        if (mode === "regular") {
          return {
            ok: false,
            action: "close",
            adapter: "scout-native",
            mode: "regular",
            leaseId: lease?.leaseId,
            controlAvailable: true,
            error: "Refusing to close the user's regular Chrome browser; close individual tabs or quit Chrome directly.",
            at,
          };
        }
        if (cdp.verifiedManaged !== true) {
          return {
            ok: false,
            action: "close",
            adapter: "scout-native",
            mode: "managed",
            leaseId: lease?.leaseId,
            controlAvailable: false,
            error: "Refusing Browser.close over CDP because managed profile ownership could not be verified.",
            data: { code: "unverified_managed_cdp_ownership", cdpPort: cdp.port },
            at,
          };
        }
        if (cdp.wsUrl) {
          const browserSession = await connectCdp(cdp.wsUrl);
          try {
            await browserSession.call("Browser.close");
          } finally {
            browserSession.close();
          }
          verifiedManagedPorts.delete(cdp.port);
          return {
            ok: true,
            action: "close",
            adapter: "scout-native",
            mode,
            leaseId: lease?.leaseId,
            controlAvailable: true,
            data: { closed: "browser", cdpPort: cdp.port },
            at,
          };
        }
      }
      const target = await pickTarget(cdp.port, request);
      await fetchImpl(`http://127.0.0.1:${cdp.port}/json/close/${encodeURIComponent(target.id)}`, {
        signal: AbortSignal.timeout(3_000),
      });
      return {
        ok: true,
        action: "close",
        adapter: "scout-native",
        mode,
        leaseId: lease?.leaseId,
        url: target.url,
        title: target.title,
        controlAvailable: true,
        data: { closed: "tab", tabId: target.id },
        at,
      };
    }

    const target = await pickTarget(cdp.port, request);
    if (!request.windowBounds) return executePageAction(target, mode, profileMeta, request, lease, at);
    const screen = request.windowBounds;
    const placed = await withPage(target, (session) => placeOnAgentScreen(session, target.id, screen));
    if (!placed && request.requireAgentScreen) return notPlacedReceipt(request, lease, at);
    return {
      ...await executePageAction(target, mode, profileMeta, request, lease, at),
      windowPlacement: placed ? "agent_screen" : "elsewhere",
    };
  }

  /** The actions that read or change one page. */
  async function executePageAction(
    target: CdpTarget,
    mode: "managed" | "regular",
    profileMeta: { profileScope?: "scout-scoped" | "personal" | "managed" },
    request: BrowserActionRequest,
    lease: BrowserLease | undefined,
    at: number,
  ): Promise<BrowserReceipt> {
    if (request.action === "snapshot") {
      const snapshot = await withPage(target, (session) =>
        session.evaluate<{
          url: string;
          title: string;
          viewport?: { width: number; height: number; deviceScaleFactor?: number };
          elements: unknown[];
          textExcerpt: string;
        }>(SNAPSHOT_SCRIPT),
      );
      return {
        ok: true,
        action: "snapshot",
        adapter: "scout-native",
        mode,
        leaseId: lease?.leaseId,
        url: snapshot.url,
        title: snapshot.title,
        viewport: snapshot.viewport,
        controlAvailable: true,
        snapshot,
        data: {
          tabId: target.id,
          elementCount: snapshot.elements.length,
          ...(profileMeta.profileScope ? { profileScope: profileMeta.profileScope } : {}),
        },
        at,
      };
    }

    if (request.action === "click") {
      const retryMs = options.interactionRetryMs ?? 1_500;
      const pollMs = Math.max(10, options.interactionRetryPollMs ?? 150);
      const script = buildClickScript(request.selector, request.label);
      const result = await withPage(target, async (session) => {
        const deadline = Date.now() + Math.max(0, retryMs);
        let latest = await session.evaluate<{ ok: boolean; error?: string; url?: string; title?: string; tagName?: string; text?: string; candidates?: unknown[] }>(script);
        while (!latest.ok && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, pollMs));
          latest = await session.evaluate<{ ok: boolean; error?: string; url?: string; title?: string; tagName?: string; text?: string; candidates?: unknown[] }>(script);
        }
        return latest;
      });
      return {
        ok: result.ok,
        action: "click",
        adapter: "scout-native",
        mode,
        leaseId: lease?.leaseId,
        url: result.url ?? target.url,
        title: result.title ?? target.title,
        controlAvailable: true,
        data: result,
        error: result.ok ? undefined : (result.error ?? "Click failed"),
        at,
      };
    }

    if (request.action === "fill") {
      const retryMs = options.interactionRetryMs ?? 1_500;
      const pollMs = Math.max(10, options.interactionRetryPollMs ?? 150);
      const script = buildFillScript(request.selector, request.label, request.text ?? "");
      const result = await withPage(target, async (session) => {
        const deadline = Date.now() + Math.max(0, retryMs);
        let latest = await session.evaluate<{ ok: boolean; error?: string; url?: string; title?: string; tagName?: string; candidates?: unknown[] }>(script);
        while (!latest.ok && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, pollMs));
          latest = await session.evaluate<{ ok: boolean; error?: string; url?: string; title?: string; tagName?: string; candidates?: unknown[] }>(script);
        }
        return latest;
      });
      return {
        ok: result.ok,
        action: "fill",
        adapter: "scout-native",
        mode,
        leaseId: lease?.leaseId,
        url: result.url ?? target.url,
        title: result.title ?? target.title,
        controlAvailable: true,
        data: result,
        error: result.ok ? undefined : (result.error ?? "Fill failed"),
        at,
      };
    }

    if (request.action === "resize") {
      await withPage(target, async (session) => {
        if (request.reset || !request.viewport) {
          await session.call("Emulation.clearDeviceMetricsOverride");
        } else {
          await session.call("Emulation.setDeviceMetricsOverride", {
            width: request.viewport.width,
            height: request.viewport.height,
            deviceScaleFactor: request.viewport.deviceScaleFactor ?? 2,
            mobile: Boolean(request.viewport.mobile),
          });
        }
      });
      return {
        ok: true,
        action: "resize",
        adapter: "scout-native",
        mode,
        leaseId: lease?.leaseId,
        url: target.url,
        title: target.title,
        viewport: request.reset ? undefined : request.viewport,
        controlAvailable: true,
        data: { reset: Boolean(request.reset), tabId: target.id },
        at,
      };
    }

    if (request.action === "screenshot") {
      const shot = await withPage(target, async (session) => {
        await session.call("Page.enable");
        const { data } = await session.call<{ data: string }>("Page.captureScreenshot", {
          format: "png",
        });
        const meta = await session.evaluate<{ url: string; title: string }>(
          "({ url: location.href, title: document.title })",
        ).catch(() => ({ url: target.url, title: target.title }));
        return { data, ...meta };
      });
      const outPath = request.outputPath?.trim()
        || join(tmpdir(), `scout-browser-${at}.png`);
      const bytes = Buffer.from(shot.data, "base64");
      await mkdir(dirname(outPath), { recursive: true });
      await writeFile(outPath, bytes);
      return {
        ok: true,
        action: "screenshot",
        adapter: "scout-native",
        mode,
        leaseId: lease?.leaseId,
        url: shot.url,
        title: shot.title,
        controlAvailable: true,
        artifactPath: outPath,
        data: { bytes: bytes.length, tabId: target.id },
        at,
      };
    }

    return {
      ok: false,
      action: request.action,
      adapter: "scout-native",
      mode,
      leaseId: lease?.leaseId,
      url: target.url,
      controlAvailable: true,
      error: `Action '${request.action}' is not supported by scout-native.`,
      at,
    };
  }

  return {
    id: "scout-native",
    platform,

    async health(): Promise<BrowserAdapterHealth> {
      const [discovered, live, regularCdp] = await Promise.all([
        discoverProfiles(true),
        findLiveCdpPort(),
        findRegularChromeRemoteDebugging(),
      ]);
      if (live) {
        return {
          id: "scout-native",
          available: true,
          mode: "managed",
          bridgeUrl: `http://127.0.0.1:${live.port}`,
          profiles: discovered.all,
        };
      }
      const managedBinary = resolveManagedChromeBinary({
        explicit: options.chromeBin,
        platform,
        exists,
        env,
        allowPersonalChromeForeignDataDir: allowForeignPersonalChrome,
      });
      if (managedBinary.chromeBin) {
        return {
          id: "scout-native",
          available: true,
          mode: "managed",
          bridgeUrl: `http://127.0.0.1:${defaultCdpPort}`,
          profiles: discovered.all,
          reason: discovered.managed.length > 0
            ? "Managed non-headless Chrome ready (auto-launches on first open)."
            : `Non-headless Chrome ready (auto-creates '${defaultProfile}' profile on first open).`,
        };
      }
      if (regularCdp) {
        // Browser-wide regular Chrome remote debugging cannot isolate Scout-scoped tabs
        // from personal Chrome profiles, so never advertise it as default unpermissioned CDP.
        return {
          id: "scout-native",
          available: false,
          mode: "regular",
          bridgeUrl: `http://127.0.0.1:${regularCdp.port}`,
          profiles: discovered.all,
          reason:
            `Normal Chrome opt-in remote debugging is active on port ${regularCdp.port}, `
            + `but browser-wide CDP cannot isolate '${scoutProfileDirectory}' from personal Chrome profiles. `
            + `Use the Scout Browser Companion extension in the Scout profile (scout-companion), Scout's built-in browser (scout-desktop), or pass mode='regular' with explicit personal-profile permission.`,
        };
      }
      if (managedBinary.blockedPersonalChrome) {
        return {
          id: "scout-native",
          available: false,
          mode: "regular",
          profiles: discovered.all,
          reason: managedBinary.reason,
        };
      }
      return {
        id: "scout-native",
        available: false,
        mode: "managed",
        bridgeUrl: `http://127.0.0.1:${defaultCdpPort}`,
        profiles: discovered.all,
        reason: managedBinary.reason ?? "Google Chrome binary not found on this host.",
      };
    },

    async prepareScoutProfile(setupOptions: { dryRun?: boolean; profile?: string } = {}) {
      const dryRun = setupOptions.dryRun === true;
      const requested = setupOptions.profile?.trim() || scoutProfileDirectory;
      const steps: ScoutProfileSetupStep[] = [];
      if (!isDedicatedScoutDirectoryName(requested)) {
        steps.push({
          id: "profile",
          status: "failed",
          detail: `'${requested}' is not a Scout profile folder.`,
          next: `Use '${DEFAULT_SCOUT_CHROME_PROFILE_DIRECTORY}' or 'Scout-<name>'. Your own profiles need no setup; Scout opens them only with allowPersonalProfile.`,
        });
        return { profileDirectory: requested, steps };
      }
      const chromeBin = resolveChromeBinary(options.chromeBin, { platform, exists, env });
      steps.push(chromeBin
        ? { id: "chrome", status: "ok", detail: chromeBin }
        : { id: "chrome", status: "missing", detail: "Google Chrome was not found on this host.", next: "Install Google Chrome." });

      try {
        const profiles = await readRegularChromeProfiles(chromeUserDataDir, { scoutProfileDirectory: requested, platform });
        const existing = existingScoutMatch(chromeUserDataDir, profiles, requested);
        if (existing?.directory) {
          steps.push({ id: "profile", status: "ok", detail: `Found Chrome profile '${existing.name}' (${existing.directory}).` });
          return { profileDirectory: existing.directory, steps };
        }
        if (dryRun && platform === "darwin" && existsSync(chromeUserDataDir)) {
          accessSync(chromeUserDataDir, constants.W_OK);
        }
        if (dryRun || !chromeBin) {
          steps.push({ id: "profile", status: "would_create", detail: `Would create profile folder '${requested}'.`, next: "Run `scout browser setup`." });
        } else {
          const ensured = await ensureScoutChromeProfile(chromeUserDataDir, { directory: requested, platform });
          steps.push({ id: "profile", status: ensured.created ? "created" : "ok", detail: `Chrome profile '${ensured.name}' (${ensured.directory}).` });
          return { profileDirectory: ensured.directory, steps };
        }
      } catch (error) {
        const hint = chromeAccessHint(error, platform, env);
        steps.push(hint
          ? { id: "access", status: "failed", detail: "macOS TCC denied Chrome User Data access (profile inventory only; paired Companion still works).", next: hint }
          : { id: "profile", status: "failed", detail: String(error), next: "Check the Chrome profile directory and retry setup." });
      }
      return { profileDirectory: requested, steps };
    },

    async openScoutProfileWindow(profileDirectory?: string, purpose = "setup"): Promise<void> {
      const directory = profileDirectory?.trim() || scoutProfileDirectory;
      if (!isDedicatedScoutDirectoryName(directory)
        && scoutMatch(await readRegularChromeProfiles(chromeUserDataDir, { platform }), "Scout")?.directory !== directory) {
        throw new Error(`Refusing to open '${directory}': not a Scout profile folder.`);
      }
      // Recheck after waiting for the worker. Chrome would create a missing directory.
      if (!lstatSync(assertRegularProfileDirectorySafe(chromeUserDataDir, directory, platform),
          { throwIfNoEntry: false })?.isDirectory()) {
        throw new Error("The Scout profile directory is missing.");
      }
      // Wake an existing profile without passing the requested URL before the role handshake.
      const settings = purpose === "resume" ? "about:blank" : "chrome://extensions/";
      if (!options.openRegularUrl) return launchRegularWindow(settings, directory);
      await options.openRegularUrl(settings, { profileDirectory: directory, profileScope: "scout-scoped" });
    },

    async resolveProfileDirectory(profile: string): Promise<string | null> {
      const regularProfiles = await readRegularChromeProfiles(chromeUserDataDir, { scoutProfileDirectory, platform, onDenied: () => {} });
      if (profile.trim().toLowerCase() === "scout") return scoutMatch(regularProfiles, "Scout")?.directory ?? null;
      const dirNeedle = normalizeDirKey(profile);
      if (!dirNeedle) return null;
      const byDir = regularProfiles.find((p) => normalizeDirKey(p.directory) === dirNeedle);
      if (byDir?.directory) return byDir.directory;
      if (isDedicatedScoutDirectoryName(profile)) return null;
      const nameNeedle = profile.trim().toLowerCase();
      const byNameMatches = regularProfiles.filter((p) => p.name.toLowerCase() === nameNeedle && p.directory);
      if (byNameMatches.length === 1 && byNameMatches[0]?.directory) {
        return byNameMatches[0].directory;
      }
      if (regularProfiles.length === 0) {
        try {
          const safe = validateChromeProfileDirectory(profile);
          assertRegularProfileDirectorySafe(chromeUserDataDir, safe, platform);
          return safe;
        } catch {
          return null;
        }
      }
      return null;
    },

    async execute(request: BrowserActionRequest, lease?: BrowserLease): Promise<BrowserReceipt> {
      const at = now();

      if (request.tabId !== undefined) {
        const validatedTabId = validateBrowserTabId(request.tabId);
        if (!validatedTabId.ok) {
          return {
            ok: false,
            action: request.action,
            adapter: "scout-native",
            mode: request.mode ?? lease?.mode ?? "managed",
            leaseId: lease?.leaseId,
            url: request.url,
            controlAvailable: false,
            error: validatedTabId.error,
            data: { code: "invalid_tab_id" },
            at,
          };
        }
      }

      // B5 defense-in-depth: never allow browser-wide close under a regular/companion/personal/scout-scoped
      // request or lease, even if the caller omitted mode or passed mode: "managed".
      if (
        request.action === "close"
        && request.scope === "browser"
        && (request.mode === "regular"
          || lease?.mode === "regular"
          || request.profileScope === "scout-scoped"
          || request.profileScope === "personal"
          || lease?.profileScope === "scout-scoped"
          || lease?.profileScope === "personal")
      ) {
        return {
          ok: false,
          action: "close",
          adapter: "scout-native",
          mode: "regular",
          leaseId: lease?.leaseId,
          controlAvailable: false,
          error: "Refusing to close the user's regular Chrome browser; close individual tabs or quit Chrome directly.",
          data: { code: "regular_browser_close_refused" },
          at,
        };
      }

      if (request.action === "profiles") {
        const [discovered, regularCdp] = await Promise.all([
          discoverProfiles(true),
          findRegularChromeRemoteDebugging(),
        ]);
        const activeManagedProfile = discovered.managed.find((p) => p.active)?.name ?? null;
        return {
          ok: true,
          action: "profiles",
          adapter: "scout-native",
          mode: "managed",
          leaseId: lease?.leaseId,
          controlAvailable: true,
          data: {
            ...(discovered.accessHint ? { code: "chrome_access_denied", next: discovered.accessHint } : {}),
            profiles: discovered.all,
            scoutScopedProfiles: discovered.scoutScoped,
            personalProfiles: discovered.personal,
            managedProfiles: discovered.managed,
            regularProfiles: discovered.regular,
            activeManagedProfile,
            defaultProfile,
            defaultScoutChromeProfile: scoutProfileDirectory,
            regularRemoteDebugging: regularCdp
              ? { available: true, port: regularCdp.port, profileIsolationVerified: false }
              : { available: false },
          },
          at,
        };
      }

      // An unqualified macOS open belongs to the dedicated regular profile, even
      // when a managed session is also available. Explicit modes and leases win.
      if (
        request.mode === undefined
        && lease?.mode === undefined
        && (request.profile === undefined || isDedicatedScoutDirectoryName(request.profile))
      ) {
        if (platform === "darwin" && request.action === "open") {
          request = { ...request, mode: "regular" };
        } else {
          const managedRunnable = Boolean(resolveManagedChromeBinary({
            explicit: options.chromeBin,
            platform,
            exists,
            env,
            allowPersonalChromeForeignDataDir: allowForeignPersonalChrome,
          }).chromeBin);
          if (!managedRunnable && !(await findLiveCdpPort())) {
            request = { ...request, mode: "regular" };
          }
        }
      }

      if (request.mode === "regular") {
        try {
          const regularProfiles = await readRegularChromeProfiles(chromeUserDataDir, { scoutProfileDirectory, platform });
          const resolved = await resolveRegularProfileForRequest(request, regularProfiles);
          if (!resolved.match || resolved.error) {
            return {
              ok: false,
              action: request.action,
              adapter: "scout-native",
              mode: "regular",
              leaseId: lease?.leaseId,
              url: request.url,
              controlAvailable: false,
              error: resolved.error ?? "Could not resolve regular Chrome profile.",
              data: {
                ...(resolved.code ? { code: resolved.code } : {}),
                regularProfiles,
              },
              at,
            };
          }

          const profileMatch = resolved.match;
          const profileScope = profileMatch.profileScope === "personal" ? "personal" : "scout-scoped";
          // Personal permission never identifies the Scout profile on a browser-wide endpoint.
          const personalAuthorized = profileScope === "personal" && isPersonalProfilePermitted(request, lease, profileMatch);

          if (profileScope === "personal" && !personalAuthorized) {
            return {
              ok: false,
              action: request.action,
              adapter: "scout-native",
              mode: "regular",
              leaseId: lease?.leaseId,
              url: request.url,
              controlAvailable: false,
              error: `Personal Chrome profile '${profileMatch.name}' (${profileMatch.directory}) requires explicit permission (pass allowPersonalProfile: true or hold a personal-profile lease). Omit profile or use '${scoutProfileDirectory}' for Scout-scoped browsing.`,
              data: {
                code: "personal_profile_permission_required",
                profile: profileMatch,
                suggestedProfile: scoutProfileDirectory,
              },
              at,
            };
          }

          const namedScout = profileScope === "scout-scoped" && !!request.profile;
          const unavailable = namedScout
            ? { code: "companion_profile_mismatch", message: NAMED_SCOUT_PROFILE_MESSAGE }
            : { code: "companion_not_connected", message: scoutProfileNotPairedMessage(profileMatch.directory ?? scoutProfileDirectory) };
          if (request.action === "open") {
            if (!request.url) {
              return {
                ok: false,
                action: "open",
                adapter: "scout-native",
                mode: "regular",
                leaseId: lease?.leaseId,
                controlAvailable: false,
                error: "browser open requires a url.",
                at,
              };
            }
            const validatedUrl = validateBrowserUrl(request.url);
            if (!validatedUrl.ok) {
              return {
                ok: false,
                action: "open",
                adapter: "scout-native",
                mode: "regular",
                leaseId: lease?.leaseId,
                url: request.url,
                controlAvailable: false,
                error: validatedUrl.error,
                at,
              };
            }
            const opener = options.openRegularUrl ?? defaultOpenRegularUrl;
            const profileDirectory = profileMatch.directory;
            const profileName = profileMatch.name;
            if (!profileDirectory) {
              return {
                ok: false,
                action: "open",
                adapter: "scout-native",
                mode: "regular",
                leaseId: lease?.leaseId,
                url: validatedUrl.url,
                controlAvailable: false,
                error: "Regular Chrome open requires a resolved profile directory.",
                at,
              };
            }
            await opener(validatedUrl.url, { profileDirectory, profileName, profileScope });
            const regularCdp = await findRegularChromeRemoteDebugging();
            const regularCdpAuthorized = Boolean(regularCdp && personalAuthorized);
            return {
              ok: true,
              action: "open",
              adapter: "scout-native",
              mode: "regular",
              leaseId: lease?.leaseId,
              url: validatedUrl.url,
              controlAvailable: regularCdpAuthorized,
              data: {
                ...(profileName ? { profile: profileName } : {}),
                ...(profileDirectory ? { profileDirectory } : {}),
                profileScope,
                ...(resolved.created ? { created: true } : {}),
                ...(regularCdpAuthorized && regularCdp ? { cdpPort: regularCdp.port } : {}),
                note: regularCdpAuthorized && regularCdp
                  ? `Opened in regular Chrome (${profileScope}) with authorized opt-in remote debugging active on port ${regularCdp.port}.`
                  : `Opened in regular Chrome (${profileScope} profile '${profileName ?? profileDirectory}'). ${unavailable.message}`,
                ...(regularCdpAuthorized ? {} : { code: unavailable.code, next: unavailable.message }),
              },
              at,
            };
          }

          if (request.action === "close" && request.scope === "browser") {
            return {
              ok: false,
              action: "close",
              adapter: "scout-native",
              mode: "regular",
              leaseId: lease?.leaseId,
              controlAvailable: false,
              error: "Refusing to close the user's regular Chrome browser; close individual tabs or quit Chrome directly.",
              data: { code: "regular_browser_close_refused" },
              at,
            };
          }

          const regularCdp = await findRegularChromeRemoteDebugging();
          if (regularCdp) {
            if (!personalAuthorized) {
              return {
                ok: false,
                action: request.action,
                adapter: "scout-native",
                mode: "regular",
                leaseId: lease?.leaseId,
                url: request.url,
                controlAvailable: false,
                error:
                  "Browser-wide remote debugging cannot isolate the Scout profile from personal Chrome profiles. "
                  + "Use the Scout Browser Companion extension in the dedicated Scout profile and omit profile.",
                data: {
                  code: "regular_cdp_profile_isolation_unverified",
                  profile: profileMatch.name,
                  ...(profileMatch.directory ? { profileDirectory: profileMatch.directory } : {}),
                  profileScope,
                },
                at,
              };
            }
            return await executeCdpAction(
              { ...regularCdp, profile: profileMatch.name, verifiedManaged: false },
              "regular",
              {
                profile: profileMatch.name,
                profileDirectory: profileMatch.directory,
                profileScope,
              },
              request,
              lease,
              at,
            );
          }

          return {
            ok: false,
            action: request.action,
            adapter: "scout-native",
            mode: "regular",
            leaseId: lease?.leaseId,
            url: request.url,
            controlAvailable: false,
            error: unavailable.message,
            data: {
              code: unavailable.code,
              profile: profileMatch.name,
              ...(profileMatch.directory ? { profileDirectory: profileMatch.directory } : {}),
              profileScope,
            },
            at,
          };
        } catch (error) {
          const path = (error as NodeJS.ErrnoException)?.path;
          const hint = path && (path === chromeUserDataDir || path.startsWith(chromeUserDataDir + "/"))
            ? chromeAccessHint(error, platform, env) : undefined;
          return {
            ok: false,
            action: request.action,
            adapter: "scout-native",
            mode: "regular",
            leaseId: lease?.leaseId,
            url: request.url,
            controlAvailable: false,
            error: hint ?? (error instanceof Error ? error.message : String(error)),
            ...(hint ? { data: { code: "chrome_access_denied", next: hint } } : {}),
            at,
          };
        }
      }

      const explicitProfile = Boolean(request.profile);
      let profileName = request.profile ?? lease?.profile;
      if (!profileName) {
        const managed = await discoverManagedProfiles(true);
        profileName = managed.find((p) => p.active)?.name ?? defaultProfile;
      } else {
        try {
          profileName = validateManagedProfileName(profileName);
        } catch (error) {
          return {
            ok: false,
            action: request.action,
            adapter: "scout-native",
            mode: "managed",
            leaseId: lease?.leaseId,
            url: request.url,
            controlAvailable: false,
            error: error instanceof Error ? error.message : `Invalid managed Chrome profile name: '${profileName}'.`,
            data: { code: "invalid_managed_profile" },
            at,
          };
        }
        if (request.action === "open" && request.mode === undefined && !existingProfileDir(supportDir, profileName, platform)) {
          // Guard against accidentally creating a blank managed profile when the caller named a regular Chrome profile.
          let denied: string | undefined;
          const regularProfiles = await readRegularChromeProfiles(chromeUserDataDir, {
            scoutProfileDirectory, platform, onDenied: error => { denied = chromeAccessHint(error, platform, env); },
          });
          if (denied) return {
            ok: false, action: "open", adapter: "scout-native", mode: "regular", controlAvailable: false,
            error: denied, data: { code: "chrome_access_denied", next: denied }, at,
          };
          const regularMatch = matchRegularProfile(profileName, regularProfiles).match;
          if (regularMatch) {
            return {
              ok: false,
              action: "open",
              adapter: "scout-native",
              mode: "managed",
              leaseId: lease?.leaseId,
              url: request.url,
              controlAvailable: true,
              error: `Profile '${profileName}' is a regular Chrome profile (${regularMatch.directory}), not a managed Chrome profile. Pass mode: "regular" to open it in regular Chrome, or pass mode: "managed" to create a new managed profile.`,
              data: { regularProfile: regularMatch },
              at,
            };
          }
        }
      }

      try {
        if (request.action === "open") {
          if (!request.url) {
            return {
              ok: false,
              action: "open",
              adapter: "scout-native",
              mode: "managed",
              leaseId: lease?.leaseId,
              controlAvailable: true,
              error: "browser open requires a url.",
              at,
            };
          }
          const validatedUrl = validateBrowserUrl(request.url);
          if (!validatedUrl.ok) {
            return {
              ok: false,
              action: "open",
              adapter: "scout-native",
              mode: "managed",
              leaseId: lease?.leaseId,
              url: request.url,
              controlAvailable: false,
              error: validatedUrl.error,
              at,
            };
          }
          const safeUrl = validatedUrl.url;
          const wasRunning = Boolean(await findLiveCdpPort(profileName, explicitProfile));
          const keepBackground = request.background ?? request.screen !== "live";
          const agentScreen = request.windowBounds;
          // The page is loaded only once its window is known to be on the agent screen.
          const firstUrl = agentScreen ? "about:blank" : safeUrl;
          const cdp = await ensureCdpReady(profileName, explicitProfile, firstUrl, keepBackground, agentScreen);
          let target: CdpTarget;
          let openedTab = false;
          if (!wasRunning) {
            target = await pickTarget(cdp.port, { ...request, url: firstUrl }, { allowFallbackToFirst: true });
          } else {
            const targets = await listPageTargets(cdp.port);
            target = (request.newTab ? undefined : targets[0]) ?? await openNewTab(cdp.port, firstUrl);
            openedTab = !targets.some((existing) => existing.id === target.id);
          }
          let windowPlacement: BrowserReceipt["windowPlacement"];
          if (agentScreen) {
            const placed = await withPage(target, (session) => placeOnAgentScreen(session, target.id, agentScreen, true));
            windowPlacement = placed ? "agent_screen" : "elsewhere";
            if (!placed && request.requireAgentScreen) {
              // Nothing was loaded. Leave no blank window or tab behind on the operator's screen.
              if (!wasRunning && cdp.wsUrl) {
                const browserSession = await connectCdp(cdp.wsUrl).catch(() => null);
                await browserSession?.call("Browser.close").catch(() => {});
                browserSession?.close();
                verifiedManagedPorts.delete(cdp.port);
              } else if (openedTab) {
                await fetchImpl(`http://127.0.0.1:${cdp.port}/json/close/${encodeURIComponent(target.id)}`, {
                  signal: AbortSignal.timeout(3_000),
                }).catch(() => {});
              }
              return notPlacedReceipt(request, lease, at);
            }
          }
          const isAgentSpace = agentScreen ? windowPlacement === "agent_screen" : request.screen !== "live";
          const pageInfo = await withPage(target, async (session) => {
            await session.call("Page.enable");
            const localOrigin = localScoutBrowserContextOrigin(safeUrl);
            if (localOrigin) {
              const browserContext = buildScoutBrowserContext(isAgentSpace);
              const cookieValue = isAgentSpace ? "managed:agent" : "managed:live";
              await session
                .call("Network.setCookie", {
                  name: SCOUT_BROWSER_CONTEXT_COOKIE,
                  value: cookieValue,
                  url: localOrigin,
                  path: "/",
                  sameSite: "Lax",
                })
                .catch(() => {});
              const contextScript = buildScoutBrowserContextScript(localOrigin, browserContext);
              await session
                .call("Page.addScriptToEvaluateOnNewDocument", { source: contextScript })
                .catch(() => {});
              await session.evaluate(contextScript).catch(() => {});
            }
            if (!keepBackground) {
              await session.call("Page.bringToFront").catch(() => {});
            }
            if ((agentScreen || (wasRunning && !request.newTab)) && target.url !== safeUrl) {
              try {
                await session.call("Page.navigate", { url: safeUrl });
              } catch (navError) {
                const msg = navError instanceof Error ? navError.message : String(navError);
                if (!/timed out/i.test(msg)) throw navError;
                // Slow dev routes can finish DOM load even when Page.navigate stalls waiting on subresources.
                const probed = await session.evaluate<{ readyState: string; url: string; title: string }>(
                  "({ readyState: document.readyState, url: location.href, title: document.title })",
                ).catch(() => null);
                if (!probed || probed.url === "about:blank") {
                  throw navError;
                }
                return probed;
              }
            }
            // Wait briefly for initial DOM ready so immediate snapshot/screenshot sees the page.
            const waitDeadline = Date.now() + 4_000;
            while (Date.now() < waitDeadline) {
              const state = await session.evaluate<{ readyState: string; url: string; title: string }>(
                "({ readyState: document.readyState, url: location.href, title: document.title })",
              ).catch(() => null);
              if (state && state.readyState !== "loading" && (state.url !== "about:blank" || safeUrl === "about:blank")) {
                return state;
              }
              await new Promise((resolve) => setTimeout(resolve, 150));
            }
            return session.evaluate<{ readyState: string; url: string; title: string }>(
              "({ readyState: document.readyState, url: location.href, title: document.title })",
            );
          });
          return {
            ok: true,
            action: "open",
            adapter: "scout-native",
            mode: "managed",
            leaseId: lease?.leaseId,
            url: pageInfo.url || safeUrl,
            title: pageInfo.title,
            controlAvailable: true,
            ...(windowPlacement ? { windowPlacement } : {}),
            data: {
              tabId: target.id,
              cdpPort: cdp.port,
              profile: profileName,
              // The browser process, so the agent screen can take this instance alone.
              ...(await profilePid(profileName)),
            },
            at,
          };
        }

        const cdp = await findLiveCdpPort(profileName, explicitProfile);
        if (!cdp) {
          if (request.action === "close") {
            // If DevToolsActivePort exists and points to a live but unverified/colliding endpoint
            // (e.g. colliding with regular Chrome), refuse explicitly instead of reporting alreadyClosed.
            const dir = existingProfileDir(supportDir, profileName, platform);
            const staleOrColliding = dir ? await readDevToolsActivePortInfo(dir) : null;
            if (staleOrColliding && (platform === "darwin" || await probeCdpPort(staleOrColliding.port))) {
              return {
                ok: false,
                action: "close",
                adapter: "scout-native",
                mode: "managed",
                leaseId: lease?.leaseId,
                controlAvailable: false,
                error: `Refusing to close unverified or colliding CDP endpoint on port ${staleOrColliding.port} for profile '${profileName}'.`,
                data: { code: "unverified_managed_cdp_ownership", cdpPort: staleOrColliding.port, profile: profileName },
                at,
              };
            }
            return {
              ok: true,
              action: "close",
              adapter: "scout-native",
              mode: "managed",
              leaseId: lease?.leaseId,
              controlAvailable: false,
              data: {
                closed: request.scope === "browser" ? "browser" : "tab",
                alreadyClosed: true,
                profile: profileName,
              },
              at,
            };
          }
          return {
            ok: false,
            action: request.action,
            adapter: "scout-native",
            mode: "managed",
            leaseId: lease?.leaseId,
            controlAvailable: false,
            error: `Managed Chrome is not running for profile '${profileName}'. Call scua_browser_open first.`,
            at,
          };
        }

        return await executeCdpAction(
          cdp,
          "managed",
          { profile: cdp.profile ?? profileName, profileScope: "managed" },
          request,
          lease,
          at,
        );
      } catch (error) {
        return {
          ok: false,
          action: request.action,
          adapter: "scout-native",
          mode: "managed",
          leaseId: lease?.leaseId,
          url: request.url,
          controlAvailable: false,
          error: error instanceof Error ? error.message : String(error),
          at,
        };
      }
    },
  };
}
