import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import { basename, extname, isAbsolute, relative, resolve, sep } from "node:path";

import {
  HUB_MAX_BLOB_BYTES,
  HUB_MAX_DIFF_PATCH_BYTES,
  HUB_MAX_REVISION_BYTES,
  type HubArtifactFormat,
  type HubArtifactReserveRequest,
  type HubArtifactReserveResponse,
  type HubEventInput,
} from "@openscout/protocol";

import { execSystemFile } from "../system-probes/exec.js";
import { sessionHubArtifactsReserveUrl } from "./config.js";

export interface ArtifactClassification {
  allowed: boolean;
  reason?: string;
  format?: HubArtifactFormat;
  mediaType?: string;
}

export interface ArtifactSidecarOptions {
  hubUrl: string;
  token: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  maxBlobBytes?: number;
  maxRevisionBytes?: number;
  isGitIgnored?: (filePath: string, projectRoot?: string) => Promise<boolean>;
}

export interface ProcessArtifactsInput {
  sessionId: string;
  paths: readonly string[];
  projectRoot?: string;
  provenance?: string;
  gitCommit?: string;
  turnId?: string | null;
}

export interface SkippedArtifact {
  path: string;
  reason: string;
}

export interface ProcessArtifactsResult {
  events: HubEventInput[];
  uploadedBlobs: number;
  dedupedBlobs: number;
  skipped: SkippedArtifact[];
}

export interface GitShadowRefResult {
  ok: boolean;
  ref?: string;
  error?: string;
}

export interface CaptureGitDiffResult {
  events: HubEventInput[];
  gitBranch?: string;
  gitHead?: string;
  diffBytes: number;
  skippedReason?: string;
}

const ALLOWED_EXTENSIONS: ReadonlyArray<{
  suffix: string;
  format: HubArtifactFormat;
  mediaType: string;
}> = [
  { suffix: ".arc.json", format: "arc", mediaType: "application/vnd.openscout.arc+json" },
  { suffix: ".png", format: "image", mediaType: "image/png" },
  { suffix: ".jpg", format: "image", mediaType: "image/jpeg" },
  { suffix: ".jpeg", format: "image", mediaType: "image/jpeg" },
  { suffix: ".webp", format: "image", mediaType: "image/webp" },
  { suffix: ".gif", format: "image", mediaType: "image/gif" },
  { suffix: ".mp4", format: "video", mediaType: "video/mp4" },
  { suffix: ".html", format: "html", mediaType: "text/html" },
  { suffix: ".md", format: "markdown", mediaType: "text/markdown" },
  { suffix: ".pdf", format: "document", mediaType: "application/pdf" },
];

const DENIED_SEGMENTS = new Set([
  ".ssh",
  "node_modules",
  ".git",
  ".aws",
  ".gnupg",
]);

const DENIED_EXTENSIONS = new Set([
  ".pem",
  ".key",
  ".p12",
  ".pfx",
  ".jks",
  ".keystore",
]);

function splitPathSegments(filePath: string): string[] {
  return filePath.split(/[\\/]+/).filter(Boolean);
}

function hasDeniedNameOrSegment(targetPath: string, relativePath?: string): string | null {
  const fullSegments = splitPathSegments(targetPath);
  for (const segment of fullSegments) {
    if (DENIED_SEGMENTS.has(segment.toLowerCase())) {
      return `denied directory segment: ${segment}`;
    }
  }

  const checkSegments = relativePath ? splitPathSegments(relativePath) : [basename(targetPath)];
  for (const segment of checkSegments) {
    const lower = segment.toLowerCase();
    if (lower === ".env" || lower.startsWith(".env.")) {
      return "denied env file";
    }
    if (lower.includes("credential") || lower.includes("secret")) {
      return "denied credential or secret path";
    }
    const ext = extname(lower);
    if (ext && DENIED_EXTENSIONS.has(ext)) {
      return `denied key/certificate extension: ${ext}`;
    }
  }

  const base = basename(targetPath).toLowerCase();
  if (base === ".env" || base.startsWith(".env.")) {
    return "denied env file";
  }
  if (base.includes("credential") || base.includes("secret")) {
    return "denied credential or secret file";
  }
  const baseExt = extname(base);
  if (baseExt && DENIED_EXTENSIONS.has(baseExt)) {
    return `denied key/certificate extension: ${baseExt}`;
  }

  return null;
}

export function classifyArtifactPath(filePath: string, projectRoot?: string): ArtifactClassification {
  const trimmed = filePath.trim();
  if (!trimmed || trimmed.includes("\0")) {
    return { allowed: false, reason: "invalid path" };
  }

  const rel = projectRoot ? relative(projectRoot, trimmed) : undefined;
  const normalizedRel = rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : undefined;

  const denied = hasDeniedNameOrSegment(trimmed, normalizedRel);
  if (denied) {
    return { allowed: false, reason: denied };
  }

  const lowerBase = basename(trimmed).toLowerCase();
  for (const entry of ALLOWED_EXTENSIONS) {
    if (lowerBase.endsWith(entry.suffix)) {
      return {
        allowed: true,
        format: entry.format,
        mediaType: entry.mediaType,
      };
    }
  }

  return { allowed: false, reason: "extension not in artifact allowlist" };
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "___GLOBSTAR___")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, "[^/]")
    .replace(/___GLOBSTAR___/g, ".*");
  return new RegExp(`^${escaped}$`);
}

async function matchesLocalGitignoreFile(relPath: string, projectRoot: string): Promise<boolean> {
  const ignorePath = resolve(projectRoot, ".gitignore");
  if (!existsSync(ignorePath)) return false;
  let content: string;
  try {
    content = await readFile(ignorePath, "utf8");
  } catch {
    return false;
  }

  const posixRel = relPath.split(sep).join("/");
  const base = basename(posixRel);
  let ignored = false;

  for (const rawLine of content.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const negated = trimmed.startsWith("!");
    const pattern = (negated ? trimmed.slice(1) : trimmed).replace(/\/+$/, "");
    if (!pattern) continue;

    let matched = false;
    if (pattern.startsWith("/")) {
      matched = globToRegExp(pattern.slice(1)).test(posixRel);
    } else if (pattern.includes("/")) {
      matched = globToRegExp(pattern).test(posixRel) || posixRel.startsWith(`${pattern}/`);
    } else {
      const re = globToRegExp(pattern);
      matched = re.test(base)
        || posixRel.split("/").some((segment) => re.test(segment));
    }

    if (matched) {
      ignored = !negated;
    }
  }

  return ignored;
}

export async function defaultIsGitIgnored(filePath: string, projectRoot?: string): Promise<boolean> {
  if (!projectRoot) return false;
  const rel = relative(projectRoot, filePath);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return false;
  const posixRel = rel.split(sep).join("/");

  try {
    const result = await execSystemFile("git", ["check-ignore", "-q", "--", posixRel], {
      cwd: projectRoot,
      timeoutMs: 2_000,
      maxStdoutBytes: 4096,
      maxStderrBytes: 4096,
      probeId: "session-hub.git-check-ignore",
    });
    if (result.exitCode === 0) return true;
    if (result.exitCode === 1) return false;
  } catch (error) {
    const exitCode = (error as { exitCode?: number | null })?.exitCode;
    if (exitCode === 0) return true;
    if (exitCode === 1) return false;
  }

  return matchesLocalGitignoreFile(posixRel, projectRoot);
}

function readPngDimensions(bytes: Buffer): { width: number; height: number } | undefined {
  if (bytes.length < 24) return undefined;
  const pngMagic = bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
  if (!pngMagic) return undefined;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  if (width > 0 && height > 0) return { width, height };
  return undefined;
}

function sha256Hex(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function artifactIdFor(sessionId: string, relPath: string, sha256: string): string {
  return `art_${createHash("sha256").update(`${sessionId}\0${relPath}\0${sha256}`).digest("hex").slice(0, 20)}`;
}

function artifactEventIdFor(sessionId: string, relPath: string, sha256: string): string {
  return `ev_art_${createHash("sha256").update(`${sessionId}\0${relPath}\0${sha256}`).digest("hex").slice(0, 20)}`;
}

function sanitizeGitRefSegment(value: string): string {
  const cleaned = value.trim().replace(/[^a-zA-Z0-9._-]+/g, "-").replace(/^\.+|\.+$/g, "").replace(/\.{2,}/g, ".");
  return cleaned || "session";
}

export class ArtifactSidecar {
  private readonly hubUrl: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly maxBlobBytes: number;
  private readonly maxRevisionBytes: number;
  private readonly isGitIgnored: (filePath: string, projectRoot?: string) => Promise<boolean>;
  private readonly uploadedHashesBySession = new Map<string, Set<string>>();
  private readonly emittedArtifactsBySession = new Map<string, Set<string>>();

  constructor(options: ArtifactSidecarOptions) {
    this.hubUrl = options.hubUrl.replace(/\/+$/, "");
    this.token = options.token;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
    this.maxBlobBytes = options.maxBlobBytes ?? HUB_MAX_BLOB_BYTES;
    this.maxRevisionBytes = options.maxRevisionBytes ?? HUB_MAX_REVISION_BYTES;
    this.isGitIgnored = options.isGitIgnored ?? defaultIsGitIgnored;
  }

  private uploadedHashesFor(sessionId: string): Set<string> {
    let set = this.uploadedHashesBySession.get(sessionId);
    if (!set) {
      set = new Set<string>();
      this.uploadedHashesBySession.set(sessionId, set);
    }
    return set;
  }

  private emittedArtifactsFor(sessionId: string): Set<string> {
    let set = this.emittedArtifactsBySession.get(sessionId);
    if (!set) {
      set = new Set<string>();
      this.emittedArtifactsBySession.set(sessionId, set);
    }
    return set;
  }

  async processPaths(input: ProcessArtifactsInput): Promise<ProcessArtifactsResult> {
    const skipped: SkippedArtifact[] = [];
    const candidates: Array<{
      resolvedPath: string;
      displayPath: string;
      title: string;
      format: HubArtifactFormat;
      mediaType: string;
      bytes: Buffer;
      sha256: string;
      width?: number;
      height?: number;
    }> = [];

    const realRoot = input.projectRoot ? await realpath(input.projectRoot).catch(() => resolve(input.projectRoot!)) : null;
    const seenInputPaths = new Set<string>();
    let revisionBytes = 0;

    for (const rawPath of input.paths) {
      const resolvedPath = isAbsolute(rawPath)
        ? rawPath
        : input.projectRoot
          ? resolve(input.projectRoot, rawPath)
          : resolve(rawPath);

      if (seenInputPaths.has(resolvedPath)) continue;
      seenInputPaths.add(resolvedPath);

      const classification = classifyArtifactPath(resolvedPath, input.projectRoot);
      if (!classification.allowed || !classification.format || !classification.mediaType) {
        skipped.push({ path: rawPath, reason: classification.reason ?? "not allowed" });
        continue;
      }

      let linkStat;
      try {
        linkStat = await lstat(resolvedPath);
      } catch {
        skipped.push({ path: rawPath, reason: "file not found" });
        continue;
      }

      let realFilePath = resolvedPath;
      if (linkStat.isSymbolicLink()) {
        try {
          realFilePath = await realpath(resolvedPath);
        } catch {
          skipped.push({ path: rawPath, reason: "broken symlink" });
          continue;
        }
        if (realRoot && realFilePath !== realRoot && !realFilePath.startsWith(`${realRoot}${sep}`)) {
          skipped.push({ path: rawPath, reason: "symlink escapes project root" });
          continue;
        }
        const realClassification = classifyArtifactPath(realFilePath, realRoot ?? undefined);
        if (!realClassification.allowed) {
          skipped.push({ path: rawPath, reason: realClassification.reason ?? "symlink target denied" });
          continue;
        }
      } else if (!linkStat.isFile()) {
        skipped.push({ path: rawPath, reason: "not a regular file" });
        continue;
      }

      if (input.projectRoot && await this.isGitIgnored(resolvedPath, input.projectRoot)) {
        skipped.push({ path: rawPath, reason: "ignored by .gitignore" });
        continue;
      }

      let bytes: Buffer;
      try {
        bytes = await readFile(realFilePath);
      } catch {
        skipped.push({ path: rawPath, reason: "unreadable file" });
        continue;
      }

      if (bytes.byteLength === 0) {
        skipped.push({ path: rawPath, reason: "empty file" });
        continue;
      }

      if (bytes.byteLength > this.maxBlobBytes) {
        skipped.push({
          path: rawPath,
          reason: `exceeds per-blob limit (${bytes.byteLength} > ${this.maxBlobBytes})`,
        });
        continue;
      }

      if (revisionBytes + bytes.byteLength > this.maxRevisionBytes) {
        skipped.push({
          path: rawPath,
          reason: `exceeds per-revision limit (${this.maxRevisionBytes})`,
        });
        continue;
      }
      revisionBytes += bytes.byteLength;

      const sha256 = sha256Hex(bytes);
      const displayPath = input.projectRoot
        ? (() => {
            const rel = relative(input.projectRoot, resolvedPath);
            return rel && !rel.startsWith("..") && !isAbsolute(rel)
              ? rel.split(sep).join("/")
              : basename(resolvedPath);
          })()
        : basename(resolvedPath);
      const dims = classification.mediaType === "image/png" ? readPngDimensions(bytes) : undefined;

      candidates.push({
        resolvedPath,
        displayPath,
        title: basename(displayPath),
        format: classification.format,
        mediaType: classification.mediaType,
        bytes,
        sha256,
        ...(dims ? { width: dims.width, height: dims.height } : {}),
      });
    }

    if (candidates.length === 0) {
      return { events: [], uploadedBlobs: 0, dedupedBlobs: 0, skipped };
    }

    return this.uploadPreparedCandidates(
      input.sessionId,
      candidates,
      input.provenance ?? "hook",
      input.gitCommit,
      input.turnId,
      skipped,
    );
  }

  async uploadBufferArtifact(input: {
    sessionId: string;
    path: string;
    title: string;
    format: HubArtifactFormat;
    mediaType: string;
    bytes: Buffer;
    provenance: string;
    gitCommit?: string;
    turnId?: string | null;
    maxBytes?: number;
  }): Promise<ProcessArtifactsResult> {
    const cap = Math.min(input.maxBytes ?? this.maxBlobBytes, this.maxBlobBytes);
    if (input.bytes.byteLength === 0) {
      return { events: [], uploadedBlobs: 0, dedupedBlobs: 0, skipped: [{ path: input.path, reason: "empty buffer" }] };
    }
    if (input.bytes.byteLength > cap) {
      return {
        events: [],
        uploadedBlobs: 0,
        dedupedBlobs: 0,
        skipped: [{ path: input.path, reason: `exceeds limit (${input.bytes.byteLength} > ${cap})` }],
      };
    }

    const sha256 = sha256Hex(input.bytes);
    const dims = input.mediaType === "image/png" ? readPngDimensions(input.bytes) : undefined;
    return this.uploadPreparedCandidates(
      input.sessionId,
      [{
        resolvedPath: input.path,
        displayPath: input.path,
        title: input.title,
        format: input.format,
        mediaType: input.mediaType,
        bytes: input.bytes,
        sha256,
        ...(dims ? { width: dims.width, height: dims.height } : {}),
      }],
      input.provenance,
      input.gitCommit,
      input.turnId,
      [],
    );
  }

  private async uploadPreparedCandidates(
    sessionId: string,
    candidates: Array<{
      resolvedPath: string;
      displayPath: string;
      title: string;
      format: HubArtifactFormat;
      mediaType: string;
      bytes: Buffer;
      sha256: string;
      width?: number;
      height?: number;
    }>,
    provenance: string,
    gitCommit: string | undefined,
    turnId: string | null | undefined,
    skipped: SkippedArtifact[],
  ): Promise<ProcessArtifactsResult> {
    const uploadedSet = this.uploadedHashesFor(sessionId);
    const emittedSet = this.emittedArtifactsFor(sessionId);

    const uniqueBlobsToReserve = new Map<string, { sha256: string; mediaType: string; byteSize: number; bytes: Buffer }>();
    let dedupedBlobs = 0;

    for (const candidate of candidates) {
      if (uploadedSet.has(candidate.sha256)) {
        dedupedBlobs += 1;
        continue;
      }
      if (!uniqueBlobsToReserve.has(candidate.sha256)) {
        uniqueBlobsToReserve.set(candidate.sha256, {
          sha256: candidate.sha256,
          mediaType: candidate.mediaType,
          byteSize: candidate.bytes.byteLength,
          bytes: candidate.bytes,
        });
      }
    }

    let uploadedBlobs = 0;
    const failedHashes = new Set<string>();

    if (uniqueBlobsToReserve.size > 0) {
      const reservePayload: HubArtifactReserveRequest = {
        blobs: [...uniqueBlobsToReserve.values()].map(({ sha256, mediaType, byteSize }) => ({
          sha256,
          mediaType,
          byteSize,
        })),
      };

      const reserveUrl = sessionHubArtifactsReserveUrl(this.hubUrl, sessionId);
      const reserveRes = await this.fetchImpl(reserveUrl, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(reservePayload),
      });

      if (!reserveRes.ok) {
        throw new Error(`Artifact reserve failed with HTTP ${reserveRes.status}`);
      }

      const reserveJson = (await reserveRes.json()) as HubArtifactReserveResponse;
      const missingList = Array.isArray(reserveJson.missing) ? reserveJson.missing : [];
      const missingShas = new Set(missingList.map((entry) => entry.sha256));

      for (const sha of uniqueBlobsToReserve.keys()) {
        if (!missingShas.has(sha)) {
          uploadedSet.add(sha);
          dedupedBlobs += 1;
        }
      }

      for (const entry of missingList) {
        const blob = uniqueBlobsToReserve.get(entry.sha256);
        if (!blob) continue;

        let putUrl: string;
        const headers: Record<string, string> = {
          "content-type": blob.mediaType,
        };

        if (entry.upload.mode === "signed_put") {
          putUrl = entry.upload.url;
          if (entry.upload.headers) {
            for (const [k, v] of Object.entries(entry.upload.headers)) {
              headers[k] = v;
            }
          }
        } else {
          putUrl = new URL(entry.putPath, `${this.hubUrl}/`).toString();
          headers.authorization = `Bearer ${this.token}`;
        }

        const putRes = await this.fetchImpl(putUrl, {
          method: "PUT",
          headers,
          body: new Uint8Array(blob.bytes),
        });

        if (!putRes.ok) {
          failedHashes.add(entry.sha256);
          skipped.push({
            path: entry.sha256,
            reason: `blob upload failed with HTTP ${putRes.status}`,
          });
          continue;
        }

        uploadedSet.add(entry.sha256);
        uploadedBlobs += 1;
      }
    }

    const events: HubEventInput[] = [];
    const at = this.now();

    for (const candidate of candidates) {
      if (failedHashes.has(candidate.sha256)) continue;
      const emitKey = `${candidate.displayPath}\0${candidate.sha256}`;
      if (emittedSet.has(emitKey)) continue;
      emittedSet.add(emitKey);

      events.push({
        eventId: artifactEventIdFor(sessionId, candidate.displayPath, candidate.sha256),
        kind: "artifact.ready",
        ...(turnId !== undefined ? { turnId } : {}),
        payload: {
          artifactId: artifactIdFor(sessionId, candidate.displayPath, candidate.sha256),
          path: candidate.displayPath,
          title: candidate.title,
          format: candidate.format,
          mediaType: candidate.mediaType,
          byteSize: candidate.bytes.byteLength,
          blobSha256: candidate.sha256,
          ...(candidate.width !== undefined ? { width: candidate.width } : {}),
          ...(candidate.height !== undefined ? { height: candidate.height } : {}),
          provenance,
          ...(gitCommit ? { gitCommit } : {}),
        },
        at,
      });
    }

    return {
      events,
      uploadedBlobs,
      dedupedBlobs,
      skipped,
    };
  }

  async captureGitDiffArtifact(input: {
    sessionId: string;
    projectRoot: string;
    turnId?: string | null;
  }): Promise<CaptureGitDiffResult> {
    const at = this.now();
    let gitBranch: string | undefined;
    let gitHead: string | undefined;

    try {
      const branchRes = await execSystemFile("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd: input.projectRoot,
        timeoutMs: 3_000,
        probeId: "session-hub.git-branch",
      });
      if (branchRes.exitCode === 0 && branchRes.stdout.trim()) {
        gitBranch = branchRes.stdout.trim();
      }
    } catch {
      // Not a git repository or unborn HEAD.
    }

    try {
      const headRes = await execSystemFile("git", ["rev-parse", "HEAD"], {
        cwd: input.projectRoot,
        timeoutMs: 3_000,
        probeId: "session-hub.git-head",
      });
      if (headRes.exitCode === 0 && headRes.stdout.trim()) {
        gitHead = headRes.stdout.trim();
      }
    } catch {
      // Unborn HEAD.
    }

    let diffText = "";
    try {
      const diffArgs = gitHead ? ["diff", "HEAD"] : ["diff"];
      const diffRes = await execSystemFile("git", diffArgs, {
        cwd: input.projectRoot,
        timeoutMs: 5_000,
        maxStdoutBytes: HUB_MAX_DIFF_PATCH_BYTES + 1024,
        probeId: "session-hub.git-diff",
      });
      if (diffRes.exitCode === 0) {
        diffText = diffRes.stdout;
      }
    } catch (error) {
      return {
        events: [],
        ...(gitBranch ? { gitBranch } : {}),
        ...(gitHead ? { gitHead } : {}),
        diffBytes: 0,
        skippedReason: error instanceof Error ? error.message : "git diff failed",
      };
    }

    const diffBytes = Buffer.byteLength(diffText, "utf8");
    if (diffBytes === 0) {
      return {
        events: [],
        ...(gitBranch ? { gitBranch } : {}),
        ...(gitHead ? { gitHead } : {}),
        diffBytes: 0,
      };
    }

    if (diffBytes > HUB_MAX_DIFF_PATCH_BYTES) {
      return {
        events: [],
        ...(gitBranch ? { gitBranch } : {}),
        ...(gitHead ? { gitHead } : {}),
        diffBytes,
        skippedReason: `git diff exceeds ${HUB_MAX_DIFF_PATCH_BYTES} byte cap`,
      };
    }

    const diffBuffer = Buffer.from(diffText, "utf8");
    const uploadResult = await this.uploadBufferArtifact({
      sessionId: input.sessionId,
      path: "working-tree.diff",
      title: "Working tree diff",
      format: "diff",
      mediaType: "text/x-diff",
      bytes: diffBuffer,
      provenance: "git-diff",
      gitCommit: gitHead,
      turnId: input.turnId,
      maxBytes: HUB_MAX_DIFF_PATCH_BYTES,
    });

    const events = [...uploadResult.events];
    if (gitBranch || gitHead || events.length > 0) {
      const diffSha = sha256Hex(diffBuffer);
      events.push({
        eventId: `ev_git_${createHash("sha256").update(`${input.sessionId}\0${gitHead ?? ""}\0${diffSha}`).digest("hex").slice(0, 20)}`,
        kind: "git.updated",
        ...(input.turnId !== undefined ? { turnId: input.turnId } : {}),
        payload: {
          ...(gitBranch ? { gitBranch } : {}),
          ...(gitHead ? { gitHead } : {}),
          diffBytes,
          diffSha256: diffSha,
        },
        at,
      });
    }

    return {
      events,
      ...(gitBranch ? { gitBranch } : {}),
      ...(gitHead ? { gitHead } : {}),
      diffBytes,
    };
  }
}

export async function pushSessionShadowRef(input: {
  projectRoot: string;
  sessionId: string;
  remote?: string;
  timeoutMs?: number;
}): Promise<GitShadowRefResult> {
  const safeSessionId = sanitizeGitRefSegment(input.sessionId);
  const remote = input.remote?.trim() || "origin";
  const ref = `refs/scout/sessions/${safeSessionId}`;
  try {
    const res = await execSystemFile(
      "git",
      ["push", "--no-verify", remote, `HEAD:${ref}`],
      {
        cwd: input.projectRoot,
        timeoutMs: input.timeoutMs ?? 15_000,
        maxStdoutBytes: 32 * 1024,
        maxStderrBytes: 32 * 1024,
        probeId: "session-hub.git-shadow-ref",
      },
    );
    if (res.exitCode !== 0) {
      return { ok: false, ref, error: res.stderr.trim() || `git push exited ${res.exitCode}` };
    }
    return { ok: true, ref };
  } catch (error) {
    return {
      ok: false,
      ref,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
