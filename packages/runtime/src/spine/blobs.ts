import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export type StoredBlobInfo = {
  sha256: string;
  bytes: number;
  created: boolean;
};

/**
 * Content-addressed external blob store for payloads exceeding the inline cap.
 * Writes are performed strictly outside SQLite transactions via temp-file + fsync + atomic rename.
 */
export class SpineBlobStore {
  private readonly storage: string | Map<string, string>;

  constructor(blobsDir: string | null) {
    this.storage = blobsDir ?? new Map();
  }

  get directory(): string | null {
    return typeof this.storage === "string" ? this.storage : null;
  }

  writeUtf8(content: string): StoredBlobInfo {
    const buffer = Buffer.from(content, "utf8");
    const sha256 = createHash("sha256").update(buffer).digest("hex");
    const bytes = buffer.byteLength;

    if (typeof this.storage !== "string") {
      const existed = this.storage.has(sha256);
      if (!existed) {
        this.storage.set(sha256, content);
      }
      return { sha256, bytes, created: !existed };
    }

    const dir = this.storage;
    const targetPath = join(dir, sha256);
    if (existsSync(targetPath)) {
      return { sha256, bytes, created: false };
    }

    mkdirSync(dir, { recursive: true });
    const tempPath = join(dir, `.tmp-${sha256}-${process.pid}-${randomBytes(6).toString("hex")}`);
    let fd: number | null = null;
    try {
      fd = openSync(tempPath, "wx", 0o600);
      let written = 0;
      while (written < buffer.byteLength) {
        written += writeSync(fd, buffer, written, buffer.byteLength - written);
      }
      fsyncSync(fd);
      closeSync(fd);
      fd = null;
      renameSync(tempPath, targetPath);
    } catch (error) {
      if (fd !== null) {
        try { closeSync(fd); } catch {}
      }
      try { unlinkSync(tempPath); } catch {}
      if (!existsSync(targetPath)) {
        throw error;
      }
    }

    return { sha256, bytes, created: true };
  }

  delete(sha256: string): void {
    if (!SHA256_HEX_RE.test(sha256)) return;
    if (typeof this.storage !== "string") {
      this.storage.delete(sha256);
      return;
    }
    const targetPath = join(this.storage, sha256);
    try { unlinkSync(targetPath); } catch {}
  }

  readUtf8(sha256: string): string | null {
    if (!SHA256_HEX_RE.test(sha256)) {
      return null;
    }
    if (typeof this.storage !== "string") {
      return this.storage.get(sha256) ?? null;
    }
    const targetPath = join(this.storage, sha256);
    if (!existsSync(targetPath)) {
      return null;
    }
    return readFileSync(targetPath, "utf8");
  }

  has(sha256: string): boolean {
    return this.sizeBytes(sha256) !== null;
  }

  sizeBytes(sha256: string): number | null {
    if (!SHA256_HEX_RE.test(sha256)) {
      return null;
    }
    if (typeof this.storage !== "string") {
      const value = this.storage.get(sha256);
      return value === undefined ? null : Buffer.byteLength(value, "utf8");
    }
    const targetPath = join(this.storage, sha256);
    if (!existsSync(targetPath)) {
      return null;
    }
    try {
      return statSync(targetPath).size;
    } catch {
      return null;
    }
  }
}
