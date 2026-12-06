export type TraceHarness = "codex-background" | "codex" | "claude";

export type DiscoveredTrace = {
  id: string;
  harness: TraceHarness;
  sourcePath: string;
  sizeBytes: number;
  mtimeMs: number;
  openByProcess: boolean;
};

export type TraceDigest = {
  id: string;
  harness: TraceHarness;
  title: string;
  cwd: string | null;
  startedAt: string | null;
  endedAt: string | null;
  turnCount: number;
  sourceBytes: number;
  prs: string[];
  commits: string[];
  markdown: string;
  redactionsCount: number;
};

export type TraceArchiveBackendKind = "local" | "github" | "object-http";

export type TraceArchiveReceipt = {
  traceId: string;
  harness: TraceHarness;
  host: string;
  backend: TraceArchiveBackendKind;
  sha256: string;
  rawBytes: number;
  compressedBytes: number;
  redactionsCount: number;
  digestRef?: string;
  blobRef: string;
  sourcePath: string;
  archivedAt: string;
};

export type TraceDigestUploadInput = {
  trace: DiscoveredTrace;
  digest: TraceDigest;
  host: string;
  dryRun?: boolean;
};

export type TraceBlobUploadInput = {
  trace: DiscoveredTrace;
  digest: TraceDigest;
  compressed: Buffer;
  sha256: string;
  extension: ".jsonl.gz";
  host: string;
  dryRun?: boolean;
};

export interface TraceArchiveBackend {
  readonly kind: TraceArchiveBackendKind;
  putDigest?(input: TraceDigestUploadInput): Promise<string | undefined>;
  putBlob(input: TraceBlobUploadInput): Promise<TraceArchiveReceipt>;
  fetchBlob(blobRef: string): Promise<Buffer>;
  finalize?(options: { host: string; dryRun?: boolean; receipts: TraceArchiveReceipt[] }): Promise<void>;
}

export type TraceRotationError = {
  traceId: string;
  sourcePath: string;
  error: string;
};

export type TraceRotationReport = {
  dryRun: boolean;
  evictRaw: boolean;
  backend: TraceArchiveBackendKind;
  host: string;
  olderThanMs: number;
  harnesses: TraceHarness[];
  discovered: number;
  eligible: number;
  skippedOpen: number;
  skippedTooNew: number;
  skippedAlreadyArchived: number;
  archived: number;
  evicted: number;
  rawBytesProcessed: number;
  compressedBytesWritten: number;
  bytesFreed: number;
  redactionsTotal: number;
  receipts: TraceArchiveReceipt[];
  errors: TraceRotationError[];
};
