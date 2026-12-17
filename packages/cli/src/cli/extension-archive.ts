import { createHash, timingSafeEqual } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { gunzipSync } from "node:zlib";
import { SCOUT_EXTENSION_TREE_LIMITS } from "./extension-tree-digest.ts";

export const OFFICIAL_SCOUT_RELEASE_REPO = "openscout-app/scout" as const;
export const OFFICIAL_SCOUT_RELEASE_ORIGIN = "https://github.com" as const;
export const OFFICIAL_SCOUT_CHECKSUMS_ASSET = "scout-ext-sha256sums.txt" as const;

export const OFFICIAL_SCOUT_EXTENSIONS = Object.freeze([
  "mesh",
  "vercel-board",
  "callback-sandbox",
] as const);

export type OfficialScoutExtensionName = (typeof OFFICIAL_SCOUT_EXTENSIONS)[number];

const EXTENSION_NAME_PATTERN = /^[a-z][a-z0-9-]{0,39}$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}(?![\s\S])/i;
const RELEASE_TAG_SEMVER = /^v?([0-9]+\.[0-9]+\.[0-9]+(?:[-+][a-zA-Z0-9.-]+)?)$/;
const GITHUB_CDN_HOST_PATTERN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.githubusercontent\.com$/i;

const MAX_ARCHIVE_BYTES = SCOUT_EXTENSION_TREE_LIMITS.bytes;
// Allow tar headers + 512-byte block padding for up to 1,024 entries on top of the 32 MiB file payload limit.
const MAX_TAR_BYTES = SCOUT_EXTENSION_TREE_LIMITS.bytes + 2 * 1024 * 1024;
const MAX_CHECKSUMS_BYTES = 64 * 1024;
const MAX_PAX_HEADER_BYTES = 64 * 1024;
const MAX_GNU_LONGNAME_BYTES = 4096;
const MAX_REDIRECTS = 5;
const DEFAULT_FETCH_TIMEOUT_MS = 30_000;

export type ExtractedScoutExtensionArchive = {
  tempDir: string;
  artifactDir: string;
  sha256: string;
};

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export type FetchReleaseExtensionOptions = {
  tag?: string;
  expectedSha256?: string;
  repo?: string;
  origin?: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
};

export type FetchedReleaseExtensionArchive = {
  archiveBytes: Buffer;
  sha256: string;
  assetName: string;
  tag: string;
  url: string;
};

export function isScoutExtensionArchivePath(value: string): boolean {
  const lower = value.toLowerCase();
  return lower.endsWith(".tar.gz") || lower.endsWith(".tgz");
}

export function isOfficialScoutExtension(name: string): name is OfficialScoutExtensionName {
  return (OFFICIAL_SCOUT_EXTENSIONS as readonly string[]).includes(name);
}

export function normalizeSha256Hex(value: string): string {
  const trimmed = value.trim().toLowerCase();
  if (!SHA256_HEX_PATTERN.test(trimmed)) {
    throw new Error("expected --sha256 to be a 64-character hexadecimal SHA-256 digest");
  }
  return trimmed;
}

export function normalizeReleaseTag(tag: string | undefined): string {
  const trimmed = (tag ?? "latest").trim();
  if (!trimmed || trimmed === "latest") return "latest";
  const match = RELEASE_TAG_SEMVER.exec(trimmed);
  if (!match) {
    throw new Error(`invalid release tag ${JSON.stringify(tag)}; expected "latest" or a version tag such as v0.10.1`);
  }
  return `v${match[1]}`;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function verifyArchiveSha256(bytes: Uint8Array, expectedHex: string, label = "extension archive"): string {
  const normalizedExpected = normalizeSha256Hex(expectedHex);
  const actual = sha256Hex(bytes);
  const expectedBuf = Buffer.from(normalizedExpected, "hex");
  const actualBuf = Buffer.from(actual, "hex");
  if (expectedBuf.length !== actualBuf.length || !timingSafeEqual(expectedBuf, actualBuf)) {
    throw new Error(`SHA-256 mismatch for ${label}: expected ${normalizedExpected}, got ${actual}`);
  }
  return actual;
}

export function parseSha256Sums(content: string): Map<string, string> {
  const result = new Map<string, string>();
  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([a-f0-9]{64})\s+\*?([^\s/\\]+)$/i.exec(line);
    if (!match) {
      throw new Error(`invalid line in ${OFFICIAL_SCOUT_CHECKSUMS_ASSET}: ${JSON.stringify(line.slice(0, 120))}`);
    }
    const digest = match[1]!.toLowerCase();
    const filename = match[2]!;
    if (filename === "." || filename === ".." || filename.includes("\0")) {
      throw new Error(`unsafe filename in ${OFFICIAL_SCOUT_CHECKSUMS_ASSET}: ${JSON.stringify(filename)}`);
    }
    if (result.has(filename)) {
      throw new Error(`duplicate checksum entry for ${filename} in ${OFFICIAL_SCOUT_CHECKSUMS_ASSET}`);
    }
    result.set(filename, digest);
  }
  return result;
}

function isStrictlyInside(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function readTarString(buffer: Buffer, start: number, length: number): string {
  let end = start;
  const max = start + length;
  while (end < max && buffer[end] !== 0) end += 1;
  return buffer.subarray(start, end).toString("utf8");
}

function parseTarNumber(buffer: Buffer, start: number, length: number, fieldName: string): number {
  const first = buffer[start]!;
  // GNU base-256 encoding for positive integers (high bit set).
  if ((first & 0x80) !== 0) {
    if ((first & 0x40) !== 0) {
      throw new Error(`extension archive has negative tar ${fieldName}`);
    }
    let value = BigInt(first & 0x7f);
    for (let i = start + 1; i < start + length; i += 1) {
      value = (value << 8n) | BigInt(buffer[i]!);
    }
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new Error(`extension archive tar ${fieldName} overflows safe integer range`);
    }
    return Number(value);
  }
  const text = readTarString(buffer, start, length).trim();
  if (!text) return 0;
  if (!/^[0-7]+$/.test(text)) {
    throw new Error(`extension archive has invalid octal tar ${fieldName}`);
  }
  const parsed = Number.parseInt(text, 8);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`extension archive tar ${fieldName} is out of range`);
  }
  return parsed;
}

function isZeroBlock(buffer: Buffer, offset: number): boolean {
  for (let i = 0; i < 512; i += 1) {
    if (buffer[offset + i] !== 0) return false;
  }
  return true;
}

function verifyTarChecksum(header: Buffer): void {
  const expected = parseTarNumber(header, 148, 8, "checksum");
  let unsignedSum = 0;
  for (let i = 0; i < 512; i += 1) {
    unsignedSum += (i >= 148 && i < 156) ? 0x20 : header[i]!;
  }
  if (unsignedSum !== expected) {
    throw new Error("extension archive has a corrupt tar header checksum");
  }
}

function parsePaxRecords(data: Buffer): Record<string, string> {
  const records: Record<string, string> = {};
  let offset = 0;
  while (offset < data.length) {
    const spaceIdx = data.indexOf(0x20, offset);
    if (spaceIdx <= offset) {
      throw new Error("extension archive contains a malformed PAX header");
    }
    const lenText = data.subarray(offset, spaceIdx).toString("ascii");
    if (!/^[0-9]+$/.test(lenText)) {
      throw new Error("extension archive contains a malformed PAX record length");
    }
    const recordLength = Number.parseInt(lenText, 10);
    if (!Number.isSafeInteger(recordLength) || recordLength <= spaceIdx - offset + 1 || offset + recordLength > data.length) {
      throw new Error("extension archive contains an out-of-bounds PAX record");
    }
    const recordEnd = offset + recordLength;
    if (data[recordEnd - 1] !== 0x0a) {
      throw new Error("extension archive PAX record is missing a trailing newline");
    }
    const body = data.subarray(spaceIdx + 1, recordEnd - 1).toString("utf8");
    const eqIdx = body.indexOf("=");
    if (eqIdx <= 0) {
      throw new Error("extension archive contains a malformed PAX key/value pair");
    }
    const key = body.slice(0, eqIdx);
    const value = body.slice(eqIdx + 1);
    records[key] = value;
    offset = recordEnd;
  }
  return records;
}

function validateArchiveEntryPath(rawPath: string, isDir: boolean): { relPath: string; segments: string[] } | null {
  if (!rawPath || rawPath.includes("\0")) {
    throw new Error("extension archive contains an empty or NUL-byte path");
  }
  if (rawPath.includes("\\")) {
    throw new Error(`extension archive refuses backslash path: ${JSON.stringify(rawPath)}`);
  }
  if (rawPath.startsWith("/") || /^[a-zA-Z]:/.test(rawPath)) {
    throw new Error(`extension archive refuses absolute path: ${JSON.stringify(rawPath)}`);
  }

  let normalized = rawPath;
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  if (isDir && (normalized === "" || normalized === ".")) {
    return null;
  }
  if (isDir && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
    if (normalized === "" || normalized === ".") {
      return null;
    }
  } else if (!isDir && normalized.endsWith("/")) {
    throw new Error(`extension archive regular file entry cannot end with '/': ${JSON.stringify(rawPath)}`);
  }

  const segments = normalized.split("/");
  if (segments.length === 0) {
    throw new Error(`extension archive contains an invalid path: ${JSON.stringify(rawPath)}`);
  }
  for (const segment of segments) {
    if (!segment || segment === "." || segment === "..") {
      throw new Error(`extension archive refuses path traversal or invalid segment: ${JSON.stringify(rawPath)}`);
    }
  }
  if (segments.length > SCOUT_EXTENSION_TREE_LIMITS.depth) {
    throw new Error(`extension archive exceeds directory depth limit (${SCOUT_EXTENSION_TREE_LIMITS.depth})`);
  }
  return { relPath: segments.join("/"), segments };
}

type ParsedTarEntry =
  | { kind: "dir"; relPath: string; segments: string[]; mode: number }
  | { kind: "file"; relPath: string; segments: string[]; mode: number; data: Buffer };

function parseValidatedTar(tar: Buffer): ParsedTarEntry[] {
  const entries: ParsedTarEntry[] = [];
  const seenPaths = new Map<string, "dir" | "file">();
  let globalPax: Record<string, string> = {};
  let nextPax: Record<string, string> | null = null;
  let nextLongName: string | null = null;
  let offset = 0;
  let totalFileBytes = 0;

  while (offset + 512 <= tar.length) {
    if (isZeroBlock(tar, offset)) {
      break;
    }
    const header = tar.subarray(offset, offset + 512);
    verifyTarChecksum(header);

    const rawName = readTarString(header, 0, 100);
    const mode = parseTarNumber(header, 100, 8, "mode");
    const headerSize = parseTarNumber(header, 124, 12, "size");
    const typeByte = header[156]!;
    const typeFlag = typeByte === 0 ? "0" : String.fromCharCode(typeByte);
    const magic = readTarString(header, 257, 6);
    const prefix = magic.startsWith("ustar") ? readTarString(header, 345, 155) : "";

    if (typeFlag === "x" || typeFlag === "g") {
      if (headerSize > MAX_PAX_HEADER_BYTES) {
        throw new Error("extension archive PAX header exceeds size limit");
      }
      const dataStart = offset + 512;
      const dataEnd = dataStart + headerSize;
      const paddedEnd = dataStart + Math.ceil(headerSize / 512) * 512;
      if (paddedEnd > tar.length) {
        throw new Error("extension archive is truncated inside a PAX header");
      }
      const records = parsePaxRecords(tar.subarray(dataStart, dataEnd));
      if (typeFlag === "x") {
        nextPax = { ...(nextPax ?? {}), ...records };
      } else {
        globalPax = { ...globalPax, ...records };
      }
      offset = paddedEnd;
      continue;
    }

    if (typeFlag === "L") {
      if (headerSize > MAX_GNU_LONGNAME_BYTES) {
        throw new Error("extension archive GNU longname exceeds size limit");
      }
      const dataStart = offset + 512;
      const dataEnd = dataStart + headerSize;
      const paddedEnd = dataStart + Math.ceil(headerSize / 512) * 512;
      if (paddedEnd > tar.length) {
        throw new Error("extension archive is truncated inside a GNU longname entry");
      }
      nextLongName = readTarString(tar, dataStart, headerSize);
      offset = paddedEnd;
      continue;
    }

    const effectivePax = nextPax ? { ...globalPax, ...nextPax } : globalPax;
    const effectiveName = effectivePax.path ?? nextLongName ?? (prefix ? `${prefix}/${rawName}` : rawName);
    let effectiveSize = headerSize;
    if (effectivePax.size !== undefined) {
      if (!/^[0-9]+$/.test(effectivePax.size)) {
        throw new Error("extension archive has an invalid PAX size");
      }
      const paxSize = Number.parseInt(effectivePax.size, 10);
      if (!Number.isSafeInteger(paxSize) || paxSize < 0) {
        throw new Error("extension archive PAX size is out of range");
      }
      effectiveSize = paxSize;
    }
    nextPax = null;
    nextLongName = null;

    if (typeFlag === "1") {
      throw new Error(`extension archive refuses hard link entry: ${JSON.stringify(effectiveName)}`);
    }
    if (typeFlag === "2") {
      throw new Error(`extension archive refuses symbolic link entry: ${JSON.stringify(effectiveName)}`);
    }
    if (typeFlag === "3" || typeFlag === "4" || typeFlag === "6") {
      throw new Error(`extension archive refuses special device or FIFO entry: ${JSON.stringify(effectiveName)}`);
    }
    if (typeFlag !== "0" && typeFlag !== "5") {
      throw new Error(`extension archive contains unsupported tar entry type ${JSON.stringify(typeFlag)}`);
    }

    if (effectiveSize > SCOUT_EXTENSION_TREE_LIMITS.bytes) {
      throw new Error("extension archive exceeds 32 MiB size limit");
    }
    const dataStart = offset + 512;
    const dataEnd = dataStart + effectiveSize;
    const paddedEnd = dataStart + Math.ceil(effectiveSize / 512) * 512;
    if (paddedEnd > tar.length) {
      throw new Error("extension archive is truncated");
    }
    offset = paddedEnd;

    const isDir = typeFlag === "5";
    const validated = validateArchiveEntryPath(effectiveName, isDir);
    if (!validated) continue;

    const existing = seenPaths.get(validated.relPath);
    if (existing) {
      if (isDir && existing === "dir") continue;
      throw new Error(`extension archive contains duplicate or conflicting entry: ${JSON.stringify(validated.relPath)}`);
    }
    seenPaths.set(validated.relPath, isDir ? "dir" : "file");

    if (entries.length + 1 > SCOUT_EXTENSION_TREE_LIMITS.entries) {
      throw new Error(`extension archive exceeds entry limit (${SCOUT_EXTENSION_TREE_LIMITS.entries})`);
    }

    if (isDir) {
      entries.push({ kind: "dir", relPath: validated.relPath, segments: validated.segments, mode });
    } else {
      totalFileBytes += effectiveSize;
      if (totalFileBytes > SCOUT_EXTENSION_TREE_LIMITS.bytes) {
        throw new Error("extension archive exceeds 32 MiB size limit");
      }
      entries.push({
        kind: "file",
        relPath: validated.relPath,
        segments: validated.segments,
        mode,
        data: Buffer.from(tar.subarray(dataStart, dataEnd)),
      });
    }
  }

  if (entries.length === 0) {
    throw new Error("extension archive is empty");
  }
  return entries;
}

/**
 * Verifies optional SHA-256, decompresses with strict bounds, validates every tar
 * entry against traversal/symlinks/size limits, and extracts into a private 0700
 * temp directory. Caller is responsible for deleting `tempDir` in a finally block.
 */
export function extractScoutExtensionArchiveBytes(
  bytes: Uint8Array,
  options: { expectedSha256?: string; label?: string } = {},
): ExtractedScoutExtensionArchive {
  if (bytes.byteLength === 0) {
    throw new Error("extension archive is empty");
  }
  if (bytes.byteLength > MAX_ARCHIVE_BYTES) {
    throw new Error("extension archive exceeds 32 MiB size limit");
  }
  const actualSha256 = options.expectedSha256 !== undefined
    ? verifyArchiveSha256(bytes, options.expectedSha256, options.label)
    : sha256Hex(bytes);

  let tar: Buffer;
  try {
    tar = gunzipSync(bytes, { maxOutputLength: MAX_TAR_BYTES });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ERR_BUFFER_TOO_LARGE") {
      throw new Error("extension archive exceeds 32 MiB uncompressed size limit");
    }
    throw new Error(`failed to decompress gzip extension archive: ${error instanceof Error ? error.message : String(error)}`);
  }

  const entries = parseValidatedTar(tar);

  const tempDir = mkdtempSync(join(tmpdir(), "scout-ext-archive-"));
  chmodSync(tempDir, 0o700);
  const realTempDir = realpathSync(tempDir);

  try {
    for (const entry of entries) {
      const dest = resolve(realTempDir, ...entry.segments);
      if (!isStrictlyInside(realTempDir, dest)) {
        throw new Error(`extension archive entry escapes extraction directory: ${entry.relPath}`);
      }
      if (entry.kind === "dir") {
        mkdirSync(dest, { recursive: true, mode: 0o700 });
        if (!lstatSync(dest).isDirectory()) {
          throw new Error(`extension archive directory collision at ${entry.relPath}`);
        }
      } else {
        const parent = dirname(dest);
        if (parent !== realTempDir) {
          mkdirSync(parent, { recursive: true, mode: 0o700 });
          if (!lstatSync(parent).isDirectory()) {
            throw new Error(`extension archive parent path is not a directory: ${entry.relPath}`);
          }
        }
        writeFileSync(dest, entry.data, {
          flag: "wx",
          mode: (entry.mode & 0o111) ? 0o700 : 0o600,
        });
      }
    }

    let artifactDir: string | undefined;
    if (existsSync(join(realTempDir, "extension.json"))) {
      artifactDir = realTempDir;
    } else {
      const topLevel = readdirSync(realTempDir);
      if (topLevel.length === 1) {
        const candidate = join(realTempDir, topLevel[0]!);
        if (lstatSync(candidate).isDirectory() && existsSync(join(candidate, "extension.json"))) {
          artifactDir = candidate;
        }
      }
    }
    if (!artifactDir) {
      throw new Error("extension archive must contain extension.json at its root or inside a single top-level directory");
    }
    return { tempDir: realTempDir, artifactDir, sha256: actualSha256 };
  } catch (error) {
    rmSync(realTempDir, { recursive: true, force: true });
    throw error;
  }
}

export function extractScoutExtensionArchiveFile(
  archivePath: string,
  options: { expectedSha256?: string } = {},
): ExtractedScoutExtensionArchive {
  const resolved = resolve(archivePath);
  const fd = openSync(resolved, constants.O_RDONLY | constants.O_NONBLOCK);
  let bytes: Buffer;
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) {
      throw new Error("extension archive path must point to a regular file");
    }
    if (info.size > MAX_ARCHIVE_BYTES) {
      throw new Error("extension archive exceeds 32 MiB size limit");
    }
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.alloc(64 * 1024);
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (!n) break;
      total += n;
      if (total > MAX_ARCHIVE_BYTES) {
        throw new Error("extension archive exceeds 32 MiB size limit");
      }
      chunks.push(chunk.subarray(0, n));
    }
    bytes = Buffer.concat(chunks, total);
  } finally {
    closeSync(fd);
  }
  return extractScoutExtensionArchiveBytes(bytes, {
    expectedSha256: options.expectedSha256,
    label: resolved,
  });
}

function assertAllowlistedReleaseUrl(rawUrl: string, allowCdnHost: boolean): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`invalid release download URL: ${JSON.stringify(rawUrl)}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`refused non-HTTPS release download URL: ${parsed.origin}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("refused release download URL with embedded credentials");
  }
  if (parsed.port && parsed.port !== "443") {
    throw new Error(`refused release download URL with non-standard port: ${parsed.host}`);
  }
  const host = parsed.hostname.toLowerCase();
  if (host === "github.com") {
    const expectedPrefix = `/${OFFICIAL_SCOUT_RELEASE_REPO}/releases/`;
    if (!parsed.pathname.startsWith(expectedPrefix)) {
      throw new Error(`refused GitHub release URL outside ${OFFICIAL_SCOUT_RELEASE_REPO}: ${parsed.pathname}`);
    }
    return parsed;
  }
  if (allowCdnHost && GITHUB_CDN_HOST_PATTERN.test(host)) {
    return parsed;
  }
  throw new Error(`refused redirect or download from non-allowlisted host: ${parsed.origin}`);
}

function extractReleaseTagFromUrl(url: URL): string | undefined {
  if (url.hostname.toLowerCase() !== "github.com") return undefined;
  const prefix = `/${OFFICIAL_SCOUT_RELEASE_REPO}/releases/download/`;
  if (!url.pathname.startsWith(prefix)) return undefined;
  const rest = url.pathname.slice(prefix.length);
  const slashIdx = rest.indexOf("/");
  if (slashIdx <= 0) return undefined;
  const candidate = rest.slice(0, slashIdx);
  return RELEASE_TAG_SEMVER.test(candidate) ? candidate : undefined;
}

async function readResponseBounded(response: Response, maxBytes: number, label: string): Promise<Buffer> {
  if (!response.body) {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new Error(`${label} exceeds maximum allowed size (${maxBytes} bytes)`);
    }
    return Buffer.from(ab);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`${label} exceeds maximum allowed size (${maxBytes} bytes)`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

async function fetchAllowlistedHttpsBytes(
  initialUrl: string,
  options: { maxBytes: number; label: string; fetchImpl: FetchLike; timeoutMs: number },
): Promise<{ bytes: Buffer; finalUrl: string; resolvedTag?: string }> {
  let currentUrl = assertAllowlistedReleaseUrl(initialUrl, false).href;
  let resolvedTag = extractReleaseTagFromUrl(new URL(currentUrl));

  for (let hops = 0; hops <= MAX_REDIRECTS; hops += 1) {
    const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(options.timeoutMs)
      : undefined;
    const response = await options.fetchImpl(currentUrl, {
      method: "GET",
      redirect: "manual",
      headers: {
        "User-Agent": "openscout-cli",
        Accept: "application/octet-stream, text/plain;q=0.9",
      },
      ...(signal ? { signal } : {}),
    });

    if ([301, 302, 303, 307, 308].includes(response.status)) {
      const location = response.headers.get("location");
      if (!location) {
        throw new Error(`release download redirect (${response.status}) missing Location header`);
      }
      const nextParsed = assertAllowlistedReleaseUrl(new URL(location, currentUrl).href, true);
      const nextTag = extractReleaseTagFromUrl(nextParsed);
      if (nextTag) resolvedTag = nextTag;
      currentUrl = nextParsed.href;
      continue;
    }

    if (!response.ok) {
      throw new Error(`failed to fetch ${options.label} (${response.status} ${response.statusText || "error"}) from ${currentUrl}`);
    }

    const bytes = await readResponseBounded(response, options.maxBytes, options.label);
    return { bytes, finalUrl: currentUrl, resolvedTag };
  }

  throw new Error(`too many redirects while fetching ${options.label}`);
}

export async function fetchOfficialReleaseExtensionArchive(
  name: string,
  options: FetchReleaseExtensionOptions = {},
): Promise<FetchedReleaseExtensionArchive> {
  if (!EXTENSION_NAME_PATTERN.test(name)) {
    throw new Error("extension name must be a lowercase verb (up to 40 characters)");
  }
  if (!isOfficialScoutExtension(name)) {
    throw new Error(
      `extension ${JSON.stringify(name)} is not in the official OpenScout release catalog (supported: ${OFFICIAL_SCOUT_EXTENSIONS.join(", ")})`,
    );
  }
  const repo = options.repo ?? OFFICIAL_SCOUT_RELEASE_REPO;
  if (repo !== OFFICIAL_SCOUT_RELEASE_REPO) {
    throw new Error(`refused non-allowlisted release repository ${JSON.stringify(repo)}; only ${OFFICIAL_SCOUT_RELEASE_REPO} is allowed`);
  }
  const origin = options.origin ?? OFFICIAL_SCOUT_RELEASE_ORIGIN;
  if (origin !== OFFICIAL_SCOUT_RELEASE_ORIGIN) {
    throw new Error(`refused non-allowlisted release origin ${JSON.stringify(origin)}; only ${OFFICIAL_SCOUT_RELEASE_ORIGIN} is allowed`);
  }
  const normalizedTag = normalizeReleaseTag(options.tag);
  const callerExpectedSha256 = options.expectedSha256 !== undefined
    ? normalizeSha256Hex(options.expectedSha256)
    : undefined;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("fetch is unavailable in this runtime");
  }
  const timeoutMs = options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS;

  const basePath = normalizedTag === "latest"
    ? `/${repo}/releases/latest/download`
    : `/${repo}/releases/download/${normalizedTag}`;
  const checksumsUrl = `${origin}${basePath}/${OFFICIAL_SCOUT_CHECKSUMS_ASSET}`;

  const checksumsResponse = await fetchAllowlistedHttpsBytes(checksumsUrl, {
    maxBytes: MAX_CHECKSUMS_BYTES,
    label: OFFICIAL_SCOUT_CHECKSUMS_ASSET,
    fetchImpl,
    timeoutMs,
  });
  const checksums = parseSha256Sums(checksumsResponse.bytes.toString("utf8"));

  const assetPattern = new RegExp(
    `^scout-ext-${name}-[0-9]+\\.[0-9]+\\.[0-9]+(?:[-+][a-zA-Z0-9.-]+)?\\.(?:tar\\.gz|tgz)$`,
  );
  const matches = [...checksums.entries()].filter(([filename]) => assetPattern.test(filename));
  if (matches.length === 0) {
    throw new Error(`extension ${name} was not listed in ${OFFICIAL_SCOUT_CHECKSUMS_ASSET} for release ${normalizedTag}`);
  }
  if (matches.length > 1) {
    throw new Error(`multiple release archives matched ${name} in ${OFFICIAL_SCOUT_CHECKSUMS_ASSET}`);
  }
  const [assetName, releaseSha256] = matches[0]!;
  if (callerExpectedSha256 && callerExpectedSha256 !== releaseSha256) {
    throw new Error(
      `SHA-256 mismatch for ${assetName}: --sha256 expected ${callerExpectedSha256}, but ${OFFICIAL_SCOUT_CHECKSUMS_ASSET} declares ${releaseSha256}`,
    );
  }

  const effectiveTag = checksumsResponse.resolvedTag ?? normalizedTag;
  const tarballBasePath = effectiveTag === "latest"
    ? `/${repo}/releases/latest/download`
    : `/${repo}/releases/download/${effectiveTag}`;
  const tarballUrl = `${origin}${tarballBasePath}/${assetName}`;

  const tarballResponse = await fetchAllowlistedHttpsBytes(tarballUrl, {
    maxBytes: MAX_ARCHIVE_BYTES,
    label: assetName,
    fetchImpl,
    timeoutMs,
  });

  // Verify exact SHA-256 against scout-ext-sha256sums.txt BEFORE returning bytes for extraction.
  verifyArchiveSha256(tarballResponse.bytes, releaseSha256, assetName);
  if (callerExpectedSha256) {
    verifyArchiveSha256(tarballResponse.bytes, callerExpectedSha256, assetName);
  }

  return {
    archiveBytes: tarballResponse.bytes,
    sha256: releaseSha256,
    assetName,
    tag: effectiveTag,
    url: tarballUrl,
  };
}
