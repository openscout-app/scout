import { spawnSync } from "node:child_process";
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
import { basename, isAbsolute, relative, resolve, sep } from "node:path";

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

  const base = segments[segments.length - 1]!;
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

  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i]!;
    if (SECRET_DIR_SEGMENTS.has(seg)) {
      return true;
    }
    if (seg === ".docker" && base === "config.json") {
      return true;
    }
    if (seg === ".openscout" && (base.startsWith("secret") || base.startsWith("auth") || base.startsWith("key") || base.includes("token"))) {
      return true;
    }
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

function resolveCanonicalContainmentRoot(currentDirectory: string): {
  root: string;
  gitTopLevel: string | null;
} {
  const canonicalCwd = realpathSync(resolve(currentDirectory));
  const gitCheck = spawnSync("git", ["-C", canonicalCwd, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 3_000,
  });
  if ((gitCheck.status ?? 1) === 0 && gitCheck.stdout?.trim()) {
    try {
      const canonicalGitRoot = realpathSync(gitCheck.stdout.trim());
      if (isWithinRoot(canonicalGitRoot, canonicalCwd)) {
        return { root: canonicalGitRoot, gitTopLevel: canonicalGitRoot };
      }
    } catch {
      // Fall back to canonicalCwd.
    }
  }
  return { root: canonicalCwd, gitTopLevel: null };
}

function truncateUtf8Bytes(input: Buffer, maxBytes: number): {
  text: string;
  bytes: number;
  truncated: boolean;
} {
  if (input.byteLength <= maxBytes) {
    const text = input.toString("utf8");
    return { text, bytes: Buffer.byteLength(text, "utf8"), truncated: false };
  }
  // Walk back at most 3 bytes if we sliced in the middle of a multi-byte UTF-8 sequence.
  let end = Math.max(0, maxBytes);
  while (end > 0 && (input[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  if (end > 0) {
    const lead = input[end - 1]!;
    const seqLen = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
    if (end - 1 + seqLen > maxBytes) {
      end -= 1;
    }
  }
  const sliced = input.subarray(0, end);
  const text = sliced.toString("utf8");
  return { text, bytes: Buffer.byteLength(text, "utf8"), truncated: true };
}

function assertNotBinary(buf: Buffer, label: string): void {
  const sampleLen = Math.min(buf.byteLength, 8_192);
  for (let i = 0; i < sampleLen; i += 1) {
    if (buf[i] === 0) {
      throw new ContextSpliceError(
        "binary_file_rejected",
        `Refused to splice binary file "${label}". Use --image / image for screenshots or images.`,
      );
    }
  }
}

function readContainedRegularFile(
  inputPath: string,
  currentDirectory: string,
  canonicalRoot: string,
  maxBytes: number,
): ContextSpliceItem {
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

  const resolvedPath = resolve(currentDirectory, trimmed);
  let canonicalPath: string;
  try {
    canonicalPath = realpathSync(resolvedPath);
  } catch {
    throw new ContextSpliceError("file_not_found", `Attach file not found: "${trimmed}".`);
  }

  if (!isWithinRoot(canonicalRoot, canonicalPath)) {
    throw new ContextSpliceError(
      "path_outside_root",
      `Refused to splice "${trimmed}": resolves outside repository/workspace root.`,
    );
  }

  const relFromRoot = relative(canonicalRoot, canonicalPath).split(sep).join("/");
  if (!relFromRoot || isSecretPathBlocked(relFromRoot) || isSecretPathBlocked(canonicalPath)) {
    throw new ContextSpliceError(
      "secret_file_blocked",
      `Refused to splice secret or credential file "${relFromRoot || basename(canonicalPath)}".`,
    );
  }

  const lstat = lstatSync(canonicalPath);
  if (!lstat.isFile()) {
    throw new ContextSpliceError(
      "unsupported_file_type",
      `Refused to splice "${relFromRoot}": only regular files are allowed.`,
    );
  }

  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  const fd = openSync(canonicalPath, openFlags);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new ContextSpliceError(
        "unsupported_file_type",
        `Refused to splice "${relFromRoot}": only regular files are allowed.`,
      );
    }
    const originalBytes = stat.size;
    // Read up to maxBytes + 1 so we accurately detect binary bytes and truncation
    // without allocating multi-gigabyte buffers for huge files.
    const toRead = Math.min(originalBytes, maxBytes + 1);
    const buf = Buffer.allocUnsafe(toRead);
    let offset = 0;
    while (offset < toRead) {
      const readNow = readSync(fd, buf, offset, toRead - offset, offset);
      if (readNow <= 0) break;
      offset += readNow;
    }
    const readBuf = buf.subarray(0, offset);
    assertNotBinary(readBuf, relFromRoot);

    const truncatedByFileSize = originalBytes > maxBytes;
    const bounded = truncateUtf8Bytes(readBuf, maxBytes);
    return {
      kind: "file",
      label: relFromRoot,
      sha256: sha256Hex(bounded.text),
      bytes: bounded.bytes,
      originalBytes,
      truncated: truncatedByFileSize || bounded.truncated,
      content: bounded.text,
    };
  } finally {
    closeSync(fd);
  }
}

function unquoteGitDiffPath(raw: string): string {
  const trimmed = raw.trim();
  const unquoted = trimmed.startsWith("\"") && trimmed.endsWith("\"")
    ? trimmed.slice(1, -1).replace(/\\(.)/gu, "$1")
    : trimmed;
  return unquoted.replace(/^[ab]\//u, "");
}

function sectionTouchesSecretPath(section: string): boolean {
  const lines = section.split(/\r?\n/u);
  const firstLine = lines[0] ?? "";
  // Handle both unquoted `diff --git a/x b/y` and quoted `diff --git "a/x" "b/y"`.
  const quotedMatch = firstLine.match(/^diff --git ("[^"]+"|\S+) ("[^"]+"|\S+)$/u);
  if (quotedMatch) {
    if (
      isSecretPathBlocked(unquoteGitDiffPath(quotedMatch[1]!))
      || isSecretPathBlocked(unquoteGitDiffPath(quotedMatch[2]!))
    ) {
      return true;
    }
  }
  const simpleMatch = firstLine.match(/^diff --git a\/(.+?) b\/(.+?)$/u);
  if (simpleMatch) {
    if (isSecretPathBlocked(simpleMatch[1]!) || isSecretPathBlocked(simpleMatch[2]!)) {
      return true;
    }
  }
  for (let i = 1; i < Math.min(lines.length, 12); i += 1) {
    const line = lines[i]!;
    if (line.startsWith("@@")) break;
    for (const prefix of ["--- ", "+++ ", "rename from ", "rename to ", "copy from ", "copy to "]) {
      if (line.startsWith(prefix)) {
        const candidate = unquoteGitDiffPath(line.slice(prefix.length));
        if (candidate !== "/dev/null" && isSecretPathBlocked(candidate)) {
          return true;
        }
      }
    }
  }
  return false;
}

function filterSecretPathsFromUnifiedDiff(rawDiff: string): string {
  if (!rawDiff) return "";
  const sections = rawDiff.split(/(?=^diff --git )/mu);
  const kept: string[] = [];
  for (const section of sections) {
    if (!section) continue;
    if (sectionTouchesSecretPath(section)) {
      continue;
    }
    kept.push(section);
  }
  return kept.join("");
}

function readContainedGitDiff(
  attachDiff: boolean | string,
  gitTopLevel: string | null,
  maxBytes: number,
): ContextSpliceItem {
  if (!gitTopLevel) {
    throw new ContextSpliceError(
      "diff_failed",
      "Cannot attach diff: current directory is not inside a git repository.",
    );
  }

  let revRange: string | null = null;
  if (typeof attachDiff === "string") {
    const trimmed = attachDiff.trim();
    if (
      !trimmed
      || trimmed.startsWith("-")
      || trimmed.includes("..") && !/^[A-Za-z0-9._/~^@+-]+\.\.\.?[A-Za-z0-9._/~^@+-]+$/u.test(trimmed)
      || !SAFE_GIT_REV_PATTERN.test(trimmed)
    ) {
      throw new ContextSpliceError(
        "invalid_revision",
        `Invalid git revision or range "${attachDiff}" for attachDiff.`,
      );
    }
    revRange = trimmed;
  }

  const runGitDiff = (args: string[]) =>
    spawnSync(
      "git",
      ["-C", gitTopLevel, "diff", "--no-color", "--no-ext-diff", "--no-textconv", ...args, "--"],
      {
        encoding: "buffer",
        maxBuffer: Math.max(maxBytes * 8, 4 * 1024 * 1024),
        timeout: 5_000,
      },
    );

  let rawOutput: Buffer;
  let label: string;
  if (revRange) {
    const res = runGitDiff([revRange]);
    if ((res.status ?? 1) !== 0) {
      const stderr = res.stderr?.toString("utf8").trim() || "git diff failed";
      throw new ContextSpliceError("diff_failed", `git diff ${revRange} failed: ${stderr}`);
    }
    rawOutput = res.stdout ?? Buffer.alloc(0);
    label = `git diff ${revRange}`;
  } else {
    const hasHead = spawnSync("git", ["-C", gitTopLevel, "rev-parse", "--verify", "HEAD"], {
      stdio: "ignore",
      timeout: 3_000,
    }).status === 0;
    if (hasHead) {
      const res = runGitDiff(["HEAD"]);
      if ((res.status ?? 1) !== 0) {
        const stderr = res.stderr?.toString("utf8").trim() || "git diff HEAD failed";
        throw new ContextSpliceError("diff_failed", `git diff HEAD failed: ${stderr}`);
      }
      rawOutput = res.stdout ?? Buffer.alloc(0);
      label = "git diff HEAD";
    } else {
      const staged = runGitDiff(["--cached"]);
      const unstaged = runGitDiff([]);
      rawOutput = Buffer.concat([staged.stdout ?? Buffer.alloc(0), unstaged.stdout ?? Buffer.alloc(0)]);
      label = "git diff (unborn HEAD)";
    }
  }

  const filteredText = filterSecretPathsFromUnifiedDiff(rawOutput.toString("utf8"));
  const filteredBuf = Buffer.from(filteredText, "utf8");
  const bounded = truncateUtf8Bytes(filteredBuf, maxBytes);
  return {
    kind: "diff",
    label,
    sha256: sha256Hex(bounded.text),
    bytes: bounded.bytes,
    originalBytes: filteredBuf.byteLength,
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
export function buildCallerContextSplice(input: BuildContextSpliceInput): BuiltContextSplice | null {
  const hasDiff = input.attachDiff !== undefined && input.attachDiff !== false;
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

  const { root, gitTopLevel } = resolveCanonicalContainmentRoot(input.currentDirectory);
  const rawItems: ContextSpliceItem[] = [];

  if (hasDiff) {
    rawItems.push(readContainedGitDiff(input.attachDiff!, gitTopLevel, maxDiffBytes));
  }

  const seenCanonicalLabels = new Set<string>();
  for (const filePath of rawFiles) {
    const item = readContainedRegularFile(filePath, input.currentDirectory, root, maxFileBytes);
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
    const clipped = truncateUtf8Bytes(Buffer.from(item.content, "utf8"), remainingTotal);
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
