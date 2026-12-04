import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { promisify } from "node:util";

import type {
  TraceArchiveBackend,
  TraceArchiveReceipt,
  TraceBlobUploadInput,
  TraceDigestUploadInput,
} from "./types.js";

const execFileAsync = promisify(execFile);

export type TraceBackendExec = (
  file: string,
  args: string[],
  options?: { cwd?: string },
) => Promise<{ stdout: string; stderr: string }>;

const defaultBackendExec: TraceBackendExec = async (file, args, options) => {
  const { stdout, stderr } = await execFileAsync(file, args, {
    cwd: options?.cwd,
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return { stdout: String(stdout ?? ""), stderr: String(stderr ?? "") };
};

function yearMonthOf(isoOrMs: string | number): string {
  const date = new Date(isoOrMs);
  if (Number.isNaN(date.getTime())) return "unknown";
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

function datePrefixOf(isoOrMs: string | number): string {
  const date = new Date(isoOrMs);
  if (Number.isNaN(date.getTime())) return "unknown-date";
  return date.toISOString().slice(0, 10);
}

function sanitizeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "") || "unknown";
}

function digestRelativePath(host: string, harness: string, startedAt: string | null, mtimeMs: number, id: string): string {
  const stamp = startedAt ?? mtimeMs;
  const ym = yearMonthOf(stamp);
  const day = datePrefixOf(stamp);
  const shortId = sanitizeSegment(id).slice(0, 16);
  return join(sanitizeSegment(host), sanitizeSegment(harness), ym, `${day}-${shortId}.md`);
}

function blobRelativePath(host: string, harness: string, startedAt: string | null, mtimeMs: number, id: string, ext: string): string {
  const stamp = startedAt ?? mtimeMs;
  const ym = yearMonthOf(stamp);
  return join(sanitizeSegment(host), sanitizeSegment(harness), ym, `${sanitizeSegment(id)}${ext}`);
}

/**
 * Local compressed cold archive backend (default: `<supportDirectory>/trace-archives.noindex`).
 * Writes searchable Markdown digests + index.jsonl and gzipped raw traces with
 * SHA-256 verification and optional total local byte cap.
 */
export class LocalTraceArchiveBackend implements TraceArchiveBackend {
  readonly kind = "local" as const;

  constructor(
    private readonly rootDir: string,
    private readonly options: { maxBlobBytes?: number } = {},
  ) {}

  async putDigest(input: TraceDigestUploadInput): Promise<string | undefined> {
    const rel = digestRelativePath(
      input.host,
      input.trace.harness,
      input.digest.startedAt,
      input.trace.mtimeMs,
      input.trace.id,
    );
    const fullPath = join(this.rootDir, "digests", rel);
    if (!input.dryRun) {
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, input.digest.markdown, "utf8");
      const indexPath = join(this.rootDir, "digests", "index.jsonl");
      const indexEntry = {
        id: input.trace.id,
        host: input.host,
        harness: input.trace.harness,
        title: input.digest.title,
        cwd: input.digest.cwd,
        startedAt: input.digest.startedAt,
        endedAt: input.digest.endedAt,
        turnCount: input.digest.turnCount,
        sourceBytes: input.trace.sizeBytes,
        prs: input.digest.prs,
        commitCount: input.digest.commits.length,
        digestPath: rel,
      };
      appendFileSync(indexPath, `${JSON.stringify(indexEntry)}\n`, "utf8");
    }
    return fullPath;
  }

  async putBlob(input: TraceBlobUploadInput): Promise<TraceArchiveReceipt> {
    const rel = blobRelativePath(
      input.host,
      input.trace.harness,
      input.digest.startedAt,
      input.trace.mtimeMs,
      input.trace.id,
      input.extension,
    );
    const fullPath = join(this.rootDir, "blobs", rel);
    if (!input.dryRun) {
      mkdirSync(dirname(fullPath), { recursive: true });
      writeFileSync(fullPath, input.compressed);
      const written = readFileSync(fullPath);
      const verifiedSha = createHash("sha256").update(written).digest("hex");
      if (verifiedSha !== input.sha256) {
        unlinkSync(fullPath);
        throw new Error(`Archive SHA-256 mismatch for ${input.trace.id}`);
      }
      this.enforceBlobCap();
    }
    return {
      traceId: input.trace.id,
      harness: input.trace.harness,
      host: input.host,
      backend: "local",
      sha256: input.sha256,
      rawBytes: input.trace.sizeBytes,
      compressedBytes: input.compressed.byteLength,
      redactionsCount: input.digest.redactionsCount,
      blobRef: fullPath,
      sourcePath: input.trace.sourcePath,
      archivedAt: new Date().toISOString(),
    };
  }

  async fetchBlob(blobRef: string): Promise<Buffer> {
    return readFileSync(blobRef);
  }

  private enforceBlobCap(): void {
    const cap = this.options.maxBlobBytes;
    if (!cap || cap <= 0) return;
    const blobsRoot = join(this.rootDir, "blobs");
    if (!existsSync(blobsRoot)) return;
    const files: Array<{ path: string; size: number; mtimeMs: number }> = [];
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) {
          const st = statSync(full);
          files.push({ path: full, size: st.size, mtimeMs: st.mtimeMs });
        }
      }
    };
    walk(blobsRoot);
    let total = files.reduce((sum, f) => sum + f.size, 0);
    if (total <= cap) return;
    files.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const file of files) {
      if (total <= cap) break;
      try {
        unlinkSync(file.path);
        total -= file.size;
      } catch {
        // best-effort eviction
      }
    }
  }
}

export type GitHubForgeBackendOptions = {
  /** Private GitHub repository in `owner/repo` form. */
  repo: string;
  /** Local scratch checkout directory (e.g. `<supportDirectory>/trace-forge-repo.noindex`). */
  checkoutDir: string;
  /** Temporary staging directory for release asset uploads. */
  stagingDir: string;
  /** Branch to commit digests to (default: `main`). */
  branch?: string;
  /** Optional command executor override for tests. */
  exec?: TraceBackendExec;
  /** When false, skip uploading raw compressed blobs to GitHub Releases (digests only). */
  uploadReleaseBlobs?: boolean;
};

/**
 * GitHub / Git forge backend:
 * - Commits compact, redacted Markdown digests + `index.jsonl` into a private repo.
 * - Uploads compressed `.jsonl.gz` cold trace blobs as monthly/host GitHub Release
 *   assets so raw traces never bloat Git history or hit the 100 MB file ceiling.
 */
export class GitHubForgeTraceBackend implements TraceArchiveBackend {
  readonly kind = "github" as const;
  private readonly exec: TraceBackendExec;
  private readonly branch: string;
  private readonly uploadReleaseBlobs: boolean;
  private repoReady = false;
  private readonly ensuredReleases = new Set<string>();
  private stagedDigests = 0;

  constructor(private readonly options: GitHubForgeBackendOptions) {
    this.exec = options.exec ?? defaultBackendExec;
    this.branch = options.branch ?? "main";
    this.uploadReleaseBlobs = options.uploadReleaseBlobs !== false;
  }

  private async ensureCheckout(): Promise<void> {
    if (this.repoReady) return;
    const { checkoutDir, repo } = this.options;
    if (!existsSync(join(checkoutDir, ".git"))) {
      mkdirSync(dirname(checkoutDir), { recursive: true });
      await this.exec("gh", ["repo", "clone", repo, checkoutDir]);
    } else {
      await this.exec("git", ["pull", "--ff-only", "origin", this.branch], { cwd: checkoutDir }).catch(() => {
        // Empty repo on first push has no remote branch yet.
      });
    }
    this.repoReady = true;
  }

  private async ensureRelease(tag: string): Promise<void> {
    if (this.ensuredReleases.has(tag)) return;
    const { repo } = this.options;
    try {
      await this.exec("gh", ["release", "view", tag, "--repo", repo]);
    } catch {
      await this.exec("gh", [
        "release",
        "create",
        tag,
        "--repo",
        repo,
        "--title",
        tag,
        "--notes",
        "Automated Scout cold trace archive assets (gzipped, secret-redacted).",
      ]);
    }
    this.ensuredReleases.add(tag);
  }

  async putDigest(input: TraceDigestUploadInput): Promise<string | undefined> {
    const rel = digestRelativePath(
      input.host,
      input.trace.harness,
      input.digest.startedAt,
      input.trace.mtimeMs,
      input.trace.id,
    );
    const digestRef = `github://${this.options.repo}/blob/${this.branch}/digests/${rel}`;
    if (input.dryRun) return digestRef;

    await this.ensureCheckout();
    const fullPath = join(this.options.checkoutDir, "digests", rel);
    mkdirSync(dirname(fullPath), { recursive: true });
    writeFileSync(fullPath, input.digest.markdown, "utf8");
    const indexPath = join(this.options.checkoutDir, "digests", "index.jsonl");
    appendFileSync(
      indexPath,
      `${JSON.stringify({
        id: input.trace.id,
        host: input.host,
        harness: input.trace.harness,
        title: input.digest.title,
        cwd: input.digest.cwd,
        startedAt: input.digest.startedAt,
        endedAt: input.digest.endedAt,
        turnCount: input.digest.turnCount,
        sourceBytes: input.trace.sizeBytes,
        prs: input.digest.prs,
        digestPath: `digests/${rel}`,
      })}\n`,
      "utf8",
    );
    this.stagedDigests += 1;
    return digestRef;
  }

  async putBlob(input: TraceBlobUploadInput): Promise<TraceArchiveReceipt> {
    const ym = yearMonthOf(input.digest.startedAt ?? input.trace.mtimeMs);
    const tag = `traces-${sanitizeSegment(input.host)}-${ym}`;
    const assetName = `${sanitizeSegment(input.trace.harness)}-${sanitizeSegment(input.trace.id)}${input.extension}`;
    const blobRef = `github-release://${this.options.repo}/${tag}/${assetName}`;

    if (!input.dryRun && this.uploadReleaseBlobs) {
      await this.ensureRelease(tag);
      mkdirSync(this.options.stagingDir, { recursive: true });
      const stagedPath = join(this.options.stagingDir, assetName);
      writeFileSync(stagedPath, input.compressed);
      try {
        await this.exec("gh", [
          "release",
          "upload",
          tag,
          stagedPath,
          "--repo",
          this.options.repo,
          "--clobber",
        ]);
      } finally {
        if (existsSync(stagedPath)) unlinkSync(stagedPath);
      }
    }

    return {
      traceId: input.trace.id,
      harness: input.trace.harness,
      host: input.host,
      backend: "github",
      sha256: input.sha256,
      rawBytes: input.trace.sizeBytes,
      compressedBytes: input.compressed.byteLength,
      redactionsCount: input.digest.redactionsCount,
      blobRef,
      sourcePath: input.trace.sourcePath,
      archivedAt: new Date().toISOString(),
    };
  }

  async finalize(options: { host: string; dryRun?: boolean; receipts: TraceArchiveReceipt[] }): Promise<void> {
    if (options.dryRun || this.stagedDigests === 0) return;
    await this.ensureCheckout();
    const cwd = this.options.checkoutDir;
    await this.exec("git", ["add", "digests"], { cwd });
    const status = await this.exec("git", ["status", "--porcelain"], { cwd });
    if (!status.stdout.trim()) return;
    await this.exec(
      "git",
      ["commit", "-m", `Archive ${this.stagedDigests} trace digest(s) from ${options.host}`],
      { cwd },
    );
    await this.exec("git", ["push", "origin", this.branch], { cwd });
    this.stagedDigests = 0;
  }

  async fetchBlob(blobRef: string): Promise<Buffer> {
    const match = /^github-release:\/\/([^/]+\/[^/]+)\/([^/]+)\/(.+)$/.exec(blobRef);
    if (!match) {
      throw new Error(`Invalid GitHub release blobRef: ${blobRef}`);
    }
    const [, repo, tag, assetName] = match;
    mkdirSync(this.options.stagingDir, { recursive: true });
    const destPath = join(this.options.stagingDir, assetName!);
    try {
      await this.exec("gh", [
        "release",
        "download",
        tag!,
        "--repo",
        repo!,
        "--pattern",
        assetName!,
        "--output",
        destPath,
        "--clobber",
      ]);
      return readFileSync(destPath);
    } finally {
      if (existsSync(destPath)) unlinkSync(destPath);
    }
  }
}

export type HttpObjectTraceBackendOptions = {
  /** Base logical prefix for blob keys (e.g. `s3://bucket/scout-traces`). */
  prefix: string;
  resolveUploadUrl: (key: string, sha256: string, bytes: number) => Promise<{ url: string; headers?: Record<string, string> }>;
  resolveDownloadUrl: (blobRef: string) => Promise<{ url: string; headers?: Record<string, string> }>;
  fetchImpl?: typeof fetch;
};

/**
 * Pluggable object-storage backend (R2 / S3 / GCS presigned URLs) implementing
 * the same TraceArchiveBackend contract as Local and GitHub Forge.
 */
export class HttpObjectTraceBackend implements TraceArchiveBackend {
  readonly kind = "object-http" as const;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: HttpObjectTraceBackendOptions) {
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async putBlob(input: TraceBlobUploadInput): Promise<TraceArchiveReceipt> {
    const rel = blobRelativePath(
      input.host,
      input.trace.harness,
      input.digest.startedAt,
      input.trace.mtimeMs,
      input.trace.id,
      input.extension,
    );
    const key = `${this.options.prefix.replace(/\/+$/, "")}/${rel}`;
    if (!input.dryRun) {
      const target = await this.options.resolveUploadUrl(key, input.sha256, input.compressed.byteLength);
      const res = await this.fetchImpl(target.url, {
        method: "PUT",
        headers: {
          "content-type": "application/gzip",
          "x-scout-trace-sha256": input.sha256,
          ...target.headers,
        },
        body: new Uint8Array(input.compressed),
      });
      if (!res.ok) {
        throw new Error(`Object trace upload failed (${res.status}) for ${key}`);
      }
    }
    return {
      traceId: input.trace.id,
      harness: input.trace.harness,
      host: input.host,
      backend: "object-http",
      sha256: input.sha256,
      rawBytes: input.trace.sizeBytes,
      compressedBytes: input.compressed.byteLength,
      redactionsCount: input.digest.redactionsCount,
      blobRef: key,
      sourcePath: input.trace.sourcePath,
      archivedAt: new Date().toISOString(),
    };
  }

  async fetchBlob(blobRef: string): Promise<Buffer> {
    const target = await this.options.resolveDownloadUrl(blobRef);
    const res = await this.fetchImpl(target.url, { headers: target.headers });
    if (!res.ok) {
      throw new Error(`Object trace download failed (${res.status}) for ${blobRef}`);
    }
    return Buffer.from(await res.arrayBuffer());
  }
}
