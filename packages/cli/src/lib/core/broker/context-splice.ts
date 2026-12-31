import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
} from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { execSystemFile } from "@openscout/runtime/setup";

export const DEFAULT_MAX_SPLICE_FILES = 16;
export const DEFAULT_MAX_FILE_BYTES = 32 * 1024;
export const DEFAULT_MAX_DIFF_BYTES = 48 * 1024;
export const DEFAULT_MAX_TOTAL_SPLICE_BYTES = 64 * 1024;

export interface ContextSpliceItemSummary {
  kind: "diff" | "file";
  label: string;
  sha256: string;
  bytes: number;
  originalBytes: number;
  truncated: boolean;
}

export interface ContextSpliceSummary {
  bundleSha256: string;
  totalBytes: number;
  truncated: boolean;
  items: ContextSpliceItemSummary[];
}

export interface ContextSpliceItem extends ContextSpliceItemSummary {
  content: string;
}

export interface BuiltContextSplice {
  summary: ContextSpliceSummary;
  items: ContextSpliceItem[];
  block: string;
}

export interface BuildContextSpliceInput {
  currentDirectory: string;
  attachDiff?: boolean | string;
  attachFiles?: readonly string[];
  maxFileBytes?: number;
  maxDiffBytes?: number;
  maxTotalBytes?: number;
  maxFiles?: number;
}

export class ContextSpliceError extends Error {
  readonly code:
    | "invalid_revision"
    | "too_many_files"
    | "path_outside_root"
    | "secret_file_blocked"
    | "unsupported_file_type"
    | "binary_file_rejected"
    | "file_not_found"
    | "diff_failed";

  constructor(code: ContextSpliceError["code"], message: string) {
    super(message);
    this.name = "ContextSpliceError";
    this.code = code;
  }
}

const SAFE_GIT_REV_PATTERN = /^[A-Za-z0-9._/~^@+-]+(\.\.\.?[A-Za-z0-9._/~^@+-]+)?$/u;

const ENV_ALLOWLIST_BASENAMES = new Set([
  ".env.example",
  ".env.sample",
  ".env.template",
  ".env.dist",
]);

const SECRET_EXACT_BASENAMES = new Set([
  ".env",
  ".npmrc",
  ".pypirc",
  ".netrc",
  ".dockercfg",
  ".git-credentials",
  ".htpasswd",
  "authorized_keys",
  "known_hosts",
  "master.key",
  "credentials.yml.enc",
  "credentials.json",
  "secrets.json",
  "secrets.yml",
  "secrets.yaml",
  "secret.json",
  "secret.yml",
  "secret.yaml",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "id_dsa",
]);

const SECRET_EXTENSIONS = [
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".keystore",
  ".kdbx",
  ".ppk",
  ".age",
  ".gpg",
  ".asc",
] as const;

const SECRET_DIR_SEGMENTS = new Set([
  ".ssh",
  ".gnupg",
  ".aws",
  ".kube",
]);

export function isSecretPathBlocked(candidatePath: string): boolean {
  const normalized = candidatePath.replace(/\\/gu, "/");
  const segments = normalized
    .split("/")
    .map((segment) => segment.trim().toLowerCase())
    .filter((segment) => segment.length > 0 && segment !== ".");
  if (segments.length === 0) return false;

  const base = segments[segments.length - 1];

  // Directory-level prohibitions MUST run BEFORE any basename allowlist
  // (e.g. `.ssh/.env.example` is always blocked).
  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    if (SECRET_DIR_SEGMENTS.has(seg)) {
      return true;
    }
    if (seg === ".docker" && base === "config.json") {
      return true;
    }
    if (
      seg === ".openscout"
      && segments.slice(i + 1).some((part) => part.startsWith("secret") || part.startsWith("auth") || part.startsWith("key") || part.includes("token"))
    ) {
      return true;
    }
  }

  if (ENV_ALLOWLIST_BASENAMES.has(base)) {
    return false;
  }
  if (base === ".env" || base.startsWith(".env.")) {
    return true;
  }
  if (SECRET_EXACT_BASENAMES.has(base)) {
    return true;
  }
  if (/^id_(?:rsa|ed25519|ecdsa|dsa)(?:\..+)?$/u.test(base)) {
    return true;
  }
  if (SECRET_EXTENSIONS.some((ext) => base.endsWith(ext))) {
    return true;
  }
  if (base.includes("service-account") && base.endsWith(".json")) {
    return true;
  }
  if (/^.*(?:secret|credential|token|apikey|api_key|private[_-]?key).*\.(?:json|ya?ml|toml|ini|conf|cfg|txt|env)$/u.test(base)) {
    return true;
  }
  return false;
}

function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function isWithinRoot(canonicalRoot: string, canonicalTarget: string): boolean {
  const rel = relative(canonicalRoot, canonicalTarget);
  if (rel === "") return true;
  return !rel.startsWith("..") && !isAbsolute(rel) && rel !== "..";
}

function isSensitiveDirectoryRoot(dirPath: string): boolean {
  return isSecretPathBlocked(dirPath) || isSecretPathBlocked(join(dirPath, "__probe__"));
}

function pinRealDirectory(dirPath: string, label = "Containment root"): { dev: number; ino: number } {
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(dirPath);
  } catch {
    throw new ContextSpliceError("path_outside_root", `${label} is no longer accessible.`);
  }
  if (!st.isDirectory() || st.isSymbolicLink()) {
    throw new ContextSpliceError("path_outside_root", `${label} must be a real directory.`);
  }
  return { dev: Number(st.dev), ino: Number(st.ino) };
}

function assertPinnedDirectoryUnchanged(
  dirPath: string,
  expectedDev: number,
  expectedIno: number,
  label = "Containment root",
): void {
  const current = pinRealDirectory(dirPath, label);
  if (current.dev !== expectedDev || current.ino !== expectedIno) {
    throw new ContextSpliceError("path_outside_root", `${label} changed during splice verification.`);
  }
}

function verifySymlinkFreeDirChain(
  canonicalRoot: string,
  expectedRootDev: number,
  expectedRootIno: number,
  targetDir: string,
  expectedTargetDev: number,
  expectedTargetIno: number,
): void {
  assertPinnedDirectoryUnchanged(canonicalRoot, expectedRootDev, expectedRootIno, "Containment root");
  const rel = relative(canonicalRoot, targetDir).split(sep).join("/");
  if (!rel) {
    if (expectedRootDev !== expectedTargetDev || expectedRootIno !== expectedTargetIno) {
      throw new ContextSpliceError("path_outside_root", "Workspace identity mismatch against containment root.");
    }
    return;
  }
  const parts = rel.split("/").filter((segment) => segment.length > 0);
  if (parts.some((segment) => segment === "." || segment === "..")) {
    throw new ContextSpliceError("path_outside_root", "Workspace resolves outside containment root.");
  }
  let cursor = canonicalRoot;
  for (const part of parts) {
    cursor = join(cursor, part);
    pinRealDirectory(cursor, "Workspace ancestor");
  }
  assertPinnedDirectoryUnchanged(cursor, expectedTargetDev, expectedTargetIno, "Workspace root");
}

export async function resolveCanonicalContainmentRoot(currentDirectory: string): Promise<{
  root: string;
  rootDev: number;
  rootIno: number;
  canonicalCwd: string;
  cwdDev: number;
  cwdIno: number;
  gitTopLevel: string | null;
}> {
  const trimmedCwd = currentDirectory?.trim();
  if (!trimmedCwd) {
    throw new ContextSpliceError("path_outside_root", "Context splicing requires a configured workspace root.");
  }
  // Pin the initial canonical workspace identity SYNCHRONOUSLY before any async
  // Git discovery so replacing the directory during `git rev-parse` fails closed.
  const canonicalCwd = realpathSync(resolve(trimmedCwd));
  if (canonicalCwd === "/") {
    throw new ContextSpliceError("path_outside_root", "Refused to splice from filesystem root '/'.");
  }
  if (isSensitiveDirectoryRoot(canonicalCwd)) {
    throw new ContextSpliceError(
      "secret_file_blocked",
      `Refused to splice from secret or credential directory "${basename(canonicalCwd)}".`,
    );
  }
  const initialCwd = pinRealDirectory(canonicalCwd, "Workspace root");

  let gitRootOutput = "";
  try {
    const gitCheck = await execSystemFile("git", ["-C", canonicalCwd, "rev-parse", "--show-toplevel"], {
      timeoutMs: 3_000,
      maxStdoutBytes: 8 * 1024,
    });
    gitRootOutput = gitCheck.stdout.trim();
  } catch {
    // Not a git repository or git unavailable: stay strictly inside canonicalCwd.
  }

  // Re-verify the original workspace identity immediately after async discovery.
  assertPinnedDirectoryUnchanged(canonicalCwd, initialCwd.dev, initialCwd.ino, "Workspace root");

  if (gitRootOutput) {
    let canonicalGitRoot: string;
    try {
      canonicalGitRoot = realpathSync(gitRootOutput);
    } catch {
      throw new ContextSpliceError("path_outside_root", "Git repository root is not accessible.");
    }
    if (canonicalGitRoot === "/") {
      throw new ContextSpliceError("path_outside_root", "Refused to splice from filesystem root '/'.");
    }
    if (!isWithinRoot(canonicalGitRoot, canonicalCwd)) {
      throw new ContextSpliceError("path_outside_root", "Workspace does not reside inside reported git repository root.");
    }
    if (isSensitiveDirectoryRoot(canonicalGitRoot)) {
      throw new ContextSpliceError(
        "secret_file_blocked",
        `Refused to splice from secret or credential directory "${basename(canonicalGitRoot)}".`,
      );
    }
    const pinnedGitRoot = pinRealDirectory(canonicalGitRoot, "Containment root");
    verifySymlinkFreeDirChain(
      canonicalGitRoot,
      pinnedGitRoot.dev,
      pinnedGitRoot.ino,
      canonicalCwd,
      initialCwd.dev,
      initialCwd.ino,
    );
    return {
      root: canonicalGitRoot,
      rootDev: pinnedGitRoot.dev,
      rootIno: pinnedGitRoot.ino,
      canonicalCwd,
      cwdDev: initialCwd.dev,
      cwdIno: initialCwd.ino,
      gitTopLevel: canonicalGitRoot,
    };
  }

  return {
    root: canonicalCwd,
    rootDev: initialCwd.dev,
    rootIno: initialCwd.ino,
    canonicalCwd,
    cwdDev: initialCwd.dev,
    cwdIno: initialCwd.ino,
    gitTopLevel: null,
  };
}

function decodeStrictBoundedUtf8(input: Buffer, maxBytes: number, truncatedInput: boolean, label: string): {
  text: string;
  bytes: number;
  truncated: boolean;
} {
  const sampleLen = Math.min(input.byteLength, 8_192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (input[i] === 0) {
      throw new ContextSpliceError(
        "binary_file_rejected",
        `Refused to splice binary file "${label}". Use --image / image for screenshots or images.`,
      );
    }
  }

  const willTruncate = truncatedInput || input.byteLength > maxBytes;
  let end = Math.min(input.byteLength, maxBytes);
  if (willTruncate && end > 0) {
    // Walk back past any incomplete UTF-8 multi-byte sequence at the cut boundary.
    while (end > 0 && (input[end - 1] & 0xc0) === 0x80 && end < input.byteLength) {
      // Only strip continuation bytes if we cut mid-sequence; check lead byte next.
      break;
    }
    let leadIndex = end - 1;
    let contCount = 0;
    while (leadIndex >= 0 && (input[leadIndex] & 0xc0) === 0x80 && contCount < 3) {
      leadIndex -= 1;
      contCount += 1;
    }
    if (leadIndex >= 0) {
      const lead = input[leadIndex];
      const expectedLen = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
      const actualLen = end - leadIndex;
      if (expectedLen > 1 && actualLen < expectedLen) {
        end = leadIndex;
      }
    }
  }

  const slice = input.subarray(0, end);
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(slice);
  } catch {
    throw new ContextSpliceError(
      "binary_file_rejected",
      `Refused to splice non-UTF-8 or binary file "${label}".`,
    );
  }
  const encodedBytes = Buffer.byteLength(text, "utf8");
  return {
    text,
    bytes: encodedBytes,
    truncated: willTruncate || encodedBytes < input.byteLength,
  };
}

interface VerifiedSegmentStat {
  path: string;
  dev: number;
  ino: number;
  isDir: boolean;
}

function captureAndVerifyNoSymlinkPath(
  canonicalRoot: string,
  expectedRootDev: number,
  expectedRootIno: number,
  relFromRoot: string,
): VerifiedSegmentStat[] {
  // Verify the containment root itself has not been replaced or turned into a symlink.
  let rootStat: ReturnType<typeof lstatSync>;
  try {
    rootStat = lstatSync(canonicalRoot);
  } catch {
    throw new ContextSpliceError("path_outside_root", "Containment root is no longer accessible.");
  }
  if (
    rootStat.isSymbolicLink()
    || !rootStat.isDirectory()
    || Number(rootStat.dev) !== expectedRootDev
    || Number(rootStat.ino) !== expectedRootIno
  ) {
    throw new ContextSpliceError("path_outside_root", "Containment root changed during splice verification.");
  }

  const parts = relFromRoot.split("/").filter((segment) => segment.length > 0);
  if (parts.length === 0 || parts.some((segment) => segment === "." || segment === "..")) {
    throw new ContextSpliceError("path_outside_root", `Invalid relative path "${relFromRoot}".`);
  }

  const verified: VerifiedSegmentStat[] = [
    { path: canonicalRoot, dev: expectedRootDev, ino: expectedRootIno, isDir: true },
  ];
  let cursor = canonicalRoot;
  for (let i = 0; i < parts.length; i += 1) {
    cursor = join(cursor, parts[i]);
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(cursor);
    } catch {
      throw new ContextSpliceError("file_not_found", `Attach file not found: "${relFromRoot}".`);
    }
    if (st.isSymbolicLink()) {
      throw new ContextSpliceError(
        "path_outside_root",
        `Refused to splice "${relFromRoot}": symbolic links are not permitted in spliced paths.`,
      );
    }
    const isLast = i === parts.length - 1;
    if (!isLast && !st.isDirectory()) {
      throw new ContextSpliceError("unsupported_file_type", `Refused to splice "${relFromRoot}": ancestor is not a directory.`);
    }
    if (isLast && !st.isFile()) {
      throw new ContextSpliceError("unsupported_file_type", `Refused to splice "${relFromRoot}": only regular files are allowed.`);
    }
    verified.push({
      path: cursor,
      dev: Number(st.dev),
      ino: Number(st.ino),
      isDir: !isLast,
    });
  }
  return verified;
}

export function readContainedRegularFile(
  inputPath: string,
  containment: {
    root: string;
    rootDev: number;
    rootIno: number;
    canonicalCwd: string;
    cwdDev: number;
    cwdIno: number;
  },
  maxBytes: number,
): ContextSpliceItem {
  const {
    root: canonicalRoot,
    rootDev,
    rootIno,
    canonicalCwd: currentDirectory,
    cwdDev,
    cwdIno,
  } = containment;
  const trimmed = inputPath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    throw new ContextSpliceError("path_outside_root", `Invalid attach file path "${inputPath}".`);
  }
  if (isSecretPathBlocked(trimmed)) {
    throw new ContextSpliceError(
      "secret_file_blocked",
      `Refused to splice secret or credential file "${trimmed}".`,
    );
  }

  // Re-verify the pinned repository root AND original configured workspace identity
  // (including symlink-free directory chain from Git root to nested workspace) before resolving/opening.
  verifySymlinkFreeDirChain(canonicalRoot, rootDev, rootIno, currentDirectory, cwdDev, cwdIno);

  const resolvedPath = resolve(currentDirectory, trimmed);
  if (!isWithinRoot(canonicalRoot, resolvedPath)) {
    throw new ContextSpliceError(
      "path_outside_root",
      `Refused to splice "${trimmed}": resolves outside repository/workspace root.`,
    );
  }

  const relFromRoot = relative(canonicalRoot, resolvedPath).split(sep).join("/");
  if (!relFromRoot || isSecretPathBlocked(relFromRoot) || isSecretPathBlocked(resolvedPath)) {
    throw new ContextSpliceError(
      "secret_file_blocked",
      `Refused to splice secret or credential file "${relFromRoot || basename(resolvedPath)}".`,
    );
  }

  // Root-anchored component-by-component walk: pin containment root + refuse any
  // symlink at any ancestor or leaf, and record exact (dev, ino) before open.
  const preVerified = captureAndVerifyNoSymlinkPath(canonicalRoot, rootDev, rootIno, relFromRoot);
  const preLeaf = preVerified[preVerified.length - 1];

  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(preLeaf.path, openFlags);
  } catch {
    throw new ContextSpliceError(
      "path_outside_root",
      `Refused to open "${relFromRoot}": file could not be safely opened without following links.`,
    );
  }

  try {
    const fdStat = fstatSync(fd);
    if (!fdStat.isFile()) {
      throw new ContextSpliceError(
        "unsupported_file_type",
        `Refused to splice "${relFromRoot}": only regular files are allowed.`,
      );
    }

    // Post-open TOCTOU verification: confirm the opened descriptor's (dev, ino)
    // matches our pre-verified leaf AND the root + every ancestor along the path
    // still has the identical directory (dev, ino) with zero symlinks.
    if (Number(fdStat.dev) !== preLeaf.dev || Number(fdStat.ino) !== preLeaf.ino) {
      throw new ContextSpliceError(
        "path_outside_root",
        `Refused to splice "${relFromRoot}": file changed during containment check.`,
      );
    }
    const postVerified = captureAndVerifyNoSymlinkPath(canonicalRoot, rootDev, rootIno, relFromRoot);
    verifySymlinkFreeDirChain(canonicalRoot, rootDev, rootIno, currentDirectory, cwdDev, cwdIno);
    if (postVerified.length !== preVerified.length) {
      throw new ContextSpliceError(
        "path_outside_root",
        `Refused to splice "${relFromRoot}": path changed during containment check.`,
      );
    }
    for (let i = 0; i < preVerified.length; i += 1) {
      if (
        postVerified[i].dev !== preVerified[i].dev
        || postVerified[i].ino !== preVerified[i].ino
      ) {
        throw new ContextSpliceError(
          "path_outside_root",
          `Refused to splice "${relFromRoot}": directory hierarchy changed during open.`,
        );
      }
    }

    // On Linux, also verify /proc/self/fd/<fd> resolves strictly within canonicalRoot.
    try {
      const fdRealPath = realpathSync(`/proc/self/fd/${fd}`);
      if (!isWithinRoot(canonicalRoot, fdRealPath) || isSecretPathBlocked(relative(canonicalRoot, fdRealPath))) {
        throw new ContextSpliceError(
          "path_outside_root",
          `Refused to splice "${relFromRoot}": descriptor resolves outside containment root.`,
        );
      }
    } catch (error) {
      if (error instanceof ContextSpliceError) throw error;
      // /proc/self/fd is unavailable on macOS; pre/post ancestor + (dev, ino) checks guard it.
    }

    const originalBytes = fdStat.size;
    const toRead = Math.min(originalBytes, maxBytes + 4);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const readNow = readSync(fd, buf, offset, toRead - offset, offset);
      if (readNow <= 0) break;
      offset += readNow;
    }
    const readBuf = buf.subarray(0, offset);
    const decoded = decodeStrictBoundedUtf8(readBuf, maxBytes, originalBytes > maxBytes, relFromRoot);

    return {
      kind: "file",
      label: relFromRoot,
      sha256: sha256Hex(decoded.text),
      bytes: decoded.bytes,
      originalBytes,
      truncated: originalBytes > maxBytes || decoded.truncated,
      content: decoded.text,
    };
  } finally {
    closeSync(fd);
  }
}

/**
 * Parse `git diff --name-status -z -M -C --find-copies-harder` output into safe
 * non-secret paths AND explicit blocked paths (evaluated against both relative
 * and canonical repo paths). If a rename/copy touches a secret path on EITHER
 * side, BOTH sides are placed in `blockedPaths`.
 */
function parseDiffPathPolicyFromNameStatusZ(
  raw: string,
  gitTopLevel: string,
): { safePaths: string[]; blockedPaths: string[] } {
  const tokens = raw.split("\0");
  const safePaths = new Set<string>();
  const blockedPaths = new Set<string>();

  const isBlockedRepoPath = (relPath: string): boolean =>
    isSecretPathBlocked(relPath) || isSecretPathBlocked(join(gitTopLevel, relPath));

  let i = 0;
  while (i < tokens.length) {
    const status = tokens[i++];
    if (!status) continue;
    const code = status[0];
    if (code === "R" || code === "C") {
      const oldPath = tokens[i++];
      const newPath = tokens[i++];
      if (!oldPath || !newPath) continue;
      if (isBlockedRepoPath(oldPath) || isBlockedRepoPath(newPath)) {
        blockedPaths.add(oldPath);
        blockedPaths.add(newPath);
      } else {
        safePaths.add(oldPath);
        safePaths.add(newPath);
      }
    } else {
      const filePath = tokens[i++];
      if (!filePath) continue;
      if (isBlockedRepoPath(filePath)) {
        blockedPaths.add(filePath);
      } else {
        safePaths.add(filePath);
      }
    }
  }

  for (const blocked of blockedPaths) {
    safePaths.delete(blocked);
  }
  return {
    safePaths: [...safePaths],
    blockedPaths: [...blockedPaths],
  };
}

async function runContainedGitDiffRange(
  gitTopLevel: string,
  rootDev: number,
  rootIno: number,
  canonicalCwd: string,
  cwdDev: number,
  cwdIno: number,
  diffArgs: readonly string[],
  maxBytes: number,
): Promise<string> {
  verifySymlinkFreeDirChain(gitTopLevel, rootDev, rootIno, canonicalCwd, cwdDev, cwdIno);

  // First pass uses global `--literal-pathspecs` + `-M -C --find-copies-harder`
  // to collect NUL-delimited exact changed paths and classify safe vs blocked.
  // Note: filtering is path-policy based, not content-level secret scanning.
  const statusRes = await execSystemFile(
    "git",
    [
      "--literal-pathspecs",
      "-C",
      gitTopLevel,
      "diff",
      "--name-status",
      "-z",
      "-M",
      "-C",
      "--find-copies-harder",
      "--no-ext-diff",
      "--no-textconv",
      ...diffArgs,
      "--",
    ],
    {
      timeoutMs: 5_000,
      maxStdoutBytes: 2 * 1024 * 1024,
    },
  );
  verifySymlinkFreeDirChain(gitTopLevel, rootDev, rootIno, canonicalCwd, cwdDev, cwdIno);

  const { safePaths, blockedPaths } = parseDiffPathPolicyFromNameStatusZ(statusRes.stdout, gitTopLevel);
  if (safePaths.length === 0) {
    return "";
  }

  // Second pass uses explicit `:(literal)<path>` for every safe path AND
  // `:(exclude,literal)<path>` for every blocked path so:
  // 1) Filenames containing `*`, `:(glob)*`, etc. stay 100% literal (no globbing), AND
  // 2) A deleted/added safe path (e.g. `D entry`) NEVER implicitly selects a
  //    blocked descendant (e.g. `A entry/.env`) via Git directory-prefix matching.
  const literalPathspecs = [
    ...safePaths.map((p) => `:(literal)${p}`),
    ...blockedPaths.map((b) => `:(exclude,literal)${b}`),
  ];

  const diffRes = await execSystemFile(
    "git",
    [
      "-C",
      gitTopLevel,
      "diff",
      "-M",
      "-C",
      "--find-copies-harder",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      ...diffArgs,
      "--",
      ...literalPathspecs,
    ],
    {
      timeoutMs: 5_000,
      maxStdoutBytes: Math.max(maxBytes * 8, 4 * 1024 * 1024),
    },
  );
  verifySymlinkFreeDirChain(gitTopLevel, rootDev, rootIno, canonicalCwd, cwdDev, cwdIno);
  return diffRes.stdout;
}

export async function readContainedGitDiff(
  attachDiff: boolean | string,
  containment: {
    gitTopLevel: string | null;
    rootDev: number;
    rootIno: number;
    canonicalCwd: string;
    cwdDev: number;
    cwdIno: number;
  },
  maxBytes: number,
): Promise<ContextSpliceItem> {
  const { gitTopLevel, rootDev, rootIno, canonicalCwd, cwdDev, cwdIno } = containment;
  if (!gitTopLevel) {
    throw new ContextSpliceError(
      "diff_failed",
      "Cannot attach diff: current directory is not inside a git repository.",
    );
  }
  verifySymlinkFreeDirChain(gitTopLevel, rootDev, rootIno, canonicalCwd, cwdDev, cwdIno);

  let revRange: string | null = null;
  if (typeof attachDiff === "string") {
    const trimmed = attachDiff.trim();
    if (
      !trimmed
      || trimmed.startsWith("-")
      || (trimmed.includes("..") && !/^[A-Za-z0-9._/~^@+-]+\.\.\.?[A-Za-z0-9._/~^@+-]+$/u.test(trimmed))
      || !SAFE_GIT_REV_PATTERN.test(trimmed)
    ) {
      throw new ContextSpliceError(
        "invalid_revision",
        `Invalid git revision or range "${attachDiff}" for attachDiff.`,
      );
    }
    revRange = trimmed;
  }

  let rawText = "";
  let label: string;
  if (revRange) {
    try {
      rawText = await runContainedGitDiffRange(gitTopLevel, rootDev, rootIno, canonicalCwd, cwdDev, cwdIno, [revRange], maxBytes);
    } catch (error) {
      if (error instanceof ContextSpliceError) throw error;
      throw new ContextSpliceError(
        "diff_failed",
        `git diff ${revRange} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    label = `git diff ${revRange}`;
  } else {
    let hasHead = false;
    try {
      await execSystemFile("git", ["-C", gitTopLevel, "rev-parse", "--verify", "HEAD"], {
        timeoutMs: 3_000,
        maxStdoutBytes: 1024,
      });
      hasHead = true;
    } catch {
      hasHead = false;
    }

    if (hasHead) {
      try {
        rawText = await runContainedGitDiffRange(gitTopLevel, rootDev, rootIno, canonicalCwd, cwdDev, cwdIno, ["HEAD"], maxBytes);
      } catch (error) {
        if (error instanceof ContextSpliceError) throw error;
        throw new ContextSpliceError(
          "diff_failed",
          `git diff HEAD failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      label = "git diff HEAD";
    } else {
      try {
        const staged = await runContainedGitDiffRange(gitTopLevel, rootDev, rootIno, canonicalCwd, cwdDev, cwdIno, ["--cached"], maxBytes);
        const unstaged = await runContainedGitDiffRange(gitTopLevel, rootDev, rootIno, canonicalCwd, cwdDev, cwdIno, [], maxBytes);
        rawText = `${staged}${unstaged}`;
      } catch (error) {
        if (error instanceof ContextSpliceError) throw error;
        throw new ContextSpliceError(
          "diff_failed",
          `git diff failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      label = "git diff (unborn HEAD)";
    }
  }

  const rawBuf = Buffer.from(rawText, "utf8");
  const bounded = decodeStrictBoundedUtf8(rawBuf, maxBytes, rawBuf.byteLength > maxBytes, label);
  return {
    kind: "diff",
    label,
    sha256: sha256Hex(bounded.text),
    bytes: bounded.bytes,
    originalBytes: rawBuf.byteLength,
    truncated: bounded.truncated,
    content: bounded.text,
  };
}

/**
 * Caller-side context splicing (`+diff` / `+file`) for `scout ask` and MCP `ask`.
 * Reads bytes strictly using the caller's cwd/permissions, enforces canonical
 * repo/cwd containment and a secret-file blocklist, bounds bytes, and seals
 * every spliced item with SHA-256 so exact bytes travel cleanly across hosts.
 */
export async function buildCallerContextSplice(
  input: BuildContextSpliceInput,
): Promise<BuiltContextSplice | null> {
  const { attachDiff } = input;
  const hasDiff = attachDiff !== undefined && attachDiff !== false;
  const rawFiles = (input.attachFiles ?? []).filter((entry) => entry.length > 0);
  if (!hasDiff && rawFiles.length === 0) {
    return null;
  }

  const maxFiles = input.maxFiles ?? DEFAULT_MAX_SPLICE_FILES;
  if (rawFiles.length > maxFiles) {
    throw new ContextSpliceError(
      "too_many_files",
      `At most ${maxFiles} files may be spliced per ask (received ${rawFiles.length}).`,
    );
  }

  const maxFileBytes = input.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  const maxDiffBytes = input.maxDiffBytes ?? DEFAULT_MAX_DIFF_BYTES;
  const maxTotalBytes = input.maxTotalBytes ?? DEFAULT_MAX_TOTAL_SPLICE_BYTES;

  const containment = await resolveCanonicalContainmentRoot(input.currentDirectory);
  const rawItems: ContextSpliceItem[] = [];

  if (hasDiff) {
    rawItems.push(await readContainedGitDiff(attachDiff, containment, maxDiffBytes));
  }

  const seenCanonicalLabels = new Set<string>();
  for (const filePath of rawFiles) {
    const item = readContainedRegularFile(filePath, containment, maxFileBytes);
    if (seenCanonicalLabels.has(item.label)) {
      continue;
    }
    seenCanonicalLabels.add(item.label);
    rawItems.push(item);
  }

  // Enforce total byte budget deterministically across all spliced items.
  let remainingTotal = maxTotalBytes;
  const items: ContextSpliceItem[] = [];
  for (const item of rawItems) {
    if (remainingTotal <= 0) {
      items.push({
        ...item,
        content: "",
        bytes: 0,
        sha256: sha256Hex(""),
        truncated: true,
      });
      continue;
    }
    if (item.bytes <= remainingTotal) {
      remainingTotal -= item.bytes;
      items.push(item);
      continue;
    }
    const clipped = decodeStrictBoundedUtf8(
      Buffer.from(item.content, "utf8"),
      remainingTotal,
      true,
      item.label,
    );
    remainingTotal = Math.max(0, remainingTotal - clipped.bytes);
    items.push({
      ...item,
      content: clipped.text,
      bytes: clipped.bytes,
      sha256: sha256Hex(clipped.text),
      truncated: true,
    });
  }

  const totalBytes = items.reduce((sum, item) => sum + item.bytes, 0);
  const truncated = items.some((item) => item.truncated);
  const summaries: ContextSpliceItemSummary[] = items.map(({ content: _content, ...summary }) => summary);
  const bundleSha256 = sha256Hex(
    JSON.stringify(items.map((item) => ({ kind: item.kind, label: item.label, sha256: item.sha256, bytes: item.bytes }))),
  );

  const renderedSections = items.map((item) => {
    const fenceLang = item.kind === "diff" ? "diff" : "";
    const meta = `kind=${item.kind} label=${JSON.stringify(item.label)} sha256=${item.sha256} bytes=${item.bytes}/${item.originalBytes}${item.truncated ? " truncated=true" : ""}`;
    const bodyText = item.content.length > 0 ? item.content : "(empty)";
    return `[scout-context ${meta}]\n\`\`\`${fenceLang}\n${bodyText}\n\`\`\``;
  });

  const block = [
    `--- scout-context-splice sha256=${bundleSha256} bytes=${totalBytes}${truncated ? " truncated=true" : ""} ---`,
    ...renderedSections,
    "--- end scout-context-splice ---",
  ].join("\n\n");

  return {
    summary: {
      bundleSha256,
      totalBytes,
      truncated,
      items: summaries,
    },
    items,
    block,
  };
}

export function appendContextSpliceToBody(body: string, splice: BuiltContextSplice | null): string {
  if (!splice) return body;
  const trimmed = body.trimEnd();
  return `${trimmed}\n\n${splice.block}`;
}
