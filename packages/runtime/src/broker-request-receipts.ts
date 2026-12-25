import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, opendir, readdir, rename, rmdir, unlink, type FileHandle } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import { BrokerBusyError } from "./broker-storage-pressure.js";
import type { SpineRequestLedger, SpineRequestLedgerKey } from "./spine/request-ledger.js";
import { resolveOpenScoutSupportPaths } from "./support-paths.js";

export function canonicalRequest(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalRequest).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.entries(value).filter(([, v]) => v !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonicalRequest(v)}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

function withoutRuntimeAttribution(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  const result = { ...payload } as Record<string, unknown>;
  for (const key of ["messageMetadata", "invocationMetadata", "metadata"]) {
    const metadata = result[key];
    if (!metadata || typeof metadata !== "object" || Array.isArray(metadata) || !("attribution" in metadata)) continue;
    const entries = Object.entries(metadata).filter(([name]) => name !== "attribution");
    result[key] = entries.length ? Object.fromEntries(entries) : undefined;
  }
  const workItem = result.workItem as Record<string, unknown> | undefined;
  if (workItem && typeof workItem === "object" && !Array.isArray(workItem) && workItem.metadata && typeof workItem.metadata === "object" && !Array.isArray(workItem.metadata) && "attribution" in workItem.metadata) {
    const metadata = workItem.metadata as Record<string, unknown>;
    const entries = Object.entries(metadata).filter(([name]) => name !== "attribution");
    result.workItem = { ...workItem, metadata: entries.length ? Object.fromEntries(entries) : undefined };
  }
  return result;
}
/** Only operation owners may raise this, after proving that NO local or remote
 * effect occurred. Transport errors alone are never proof. Each new throw site
 * must explain why no local or remote effect can have occurred there. */
export class RetryablePreEffectFailure extends Error {
  override readonly name = "RetryablePreEffectFailure";
}
/** Durable evidence proves the operation failed, rather than an unknown outcome. */
export class ProvenRequestFailure extends Error {
  override readonly name = "ProvenRequestFailure";
  constructor(message: string, readonly code: string, readonly evidence: string) {
    super(message);
    if (!code.trim() || !evidence.trim()) throw new TypeError("proven failures require a code and evidence");
  }
}
export type RequestReceipt = { requesterId: string; requestId: string; operation: string; fingerprint: string; state: "unknown" | "done" | "retryable" | "failed"; result?: unknown; failure?: { message: string; code: string; evidence: string } };
const gunzipAsync = promisify(gunzip);
/** A receipt file, its compressed form, or a temporary file left by either writer. */
const RECEIPT_FILE = /^[0-9a-f]{64}\.json(?:$|\.)/;
/** Receipt files never change once Spine holds the ledger, so one look a day is enough. */
const FILE_SWEEP_CYCLE_MS = 24 * 60 * 60 * 1000;
type ReceiptLease = { resize: (bytes: number) => void; release: () => void };
export type BrokerRequestReceiptOptions = {
  /**
   * The Spine ledger. With it, every receipt is written there and the directory
   * is only read, for receipts an older build wrote. Without it, the directory
   * is the ledger.
   */
  ledger?: Pick<SpineRequestLedger, "read" | "save">;
  maxOperations?: number;
  maxBytes?: number;
  /** Persistence seam for deterministic storage delay/failure checks. */
  sync?: (file: FileHandle, kind: "file" | "directory" | "parent_directory", record: Readonly<RequestReceipt>) => Promise<void>;
};

function corruptReceipt(): Error {
  return new Error("request_outcome_unknown: corrupt request receipt; source preserved for inspection");
}
function parsedObject(payload: string): Record<string, unknown> {
  let parsed: unknown;
  try { parsed = JSON.parse(payload); } catch { throw corruptReceipt(); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw corruptReceipt();
  return parsed as Record<string, unknown>;
}
/** Only an absent receipt means no reservation. Invalid data must never authorize fresh execution. */
function checkedReceipt(record: Record<string, unknown>): RequestReceipt {
  if (typeof record.requesterId !== "string" || !record.requesterId.trim()
    || typeof record.requestId !== "string" || !record.requestId.trim()
    || typeof record.operation !== "string" || !record.operation.trim()
    || typeof record.fingerprint !== "string" || !/^[a-f0-9]{64}$/.test(record.fingerprint)
    || (!["unknown", "done", "retryable", "failed"].includes(record.state as string))) throw corruptReceipt();
  if (record.state === "failed") {
    const failure = record.failure as RequestReceipt["failure"];
    if (!failure || typeof failure.message !== "string" || typeof failure.code !== "string" || !failure.code.trim()
      || typeof failure.evidence !== "string" || !failure.evidence.trim()) throw corruptReceipt();
  }
  return record as RequestReceipt;
}
async function openIfPresent(path: string): Promise<FileHandle | null> {
  try { return await open(path, "r"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}

/** Broker-owned intent/receipt ledger. Never re-execute a reserved but unsettled mutation.
 * A lost response is recoverable; a broker crash during acceptance stays explicitly unknown.
 * Disk flushes and filesystem waits never occupy the broker event loop. Per-key work is registered
 * synchronously, before the first read, so concurrent retries cannot both execute.
 */
export class BrokerRequestReceipts {
  private running = new Map<string, { fingerprint?: string; promise: Promise<RequestReceipt> }>();
  private pendingOperations = 0;
  private pendingBytes = 0;
  private directoryReady?: Promise<void>;
  private directoryParents = new Set<string>();
  private filesRemain?: Promise<boolean>;
  private fileSweep: { names: string[] | null; restartAt: number } = { names: null, restartAt: 0 };
  constructor(
    private readonly directory = join(resolveOpenScoutSupportPaths().controlHome, "request-receipts"),
    private readonly options: BrokerRequestReceiptOptions = {},
  ) {}
  status() { return { pendingOperations: this.pendingOperations, pendingBytes: this.pendingBytes,
    maxOperations: this.options.maxOperations ?? 256, maxBytes: this.options.maxBytes ?? 32 * 1024 * 1024 }; }
  private reserve(bytes: number): ReceiptLease {
    const maxBytes = this.options.maxBytes ?? 32 * 1024 * 1024;
    if (this.pendingOperations >= (this.options.maxOperations ?? 256) || this.pendingBytes + bytes > maxBytes) {
      throw new BrokerBusyError("the request receipt queue is at capacity");
    }
    this.pendingOperations++; this.pendingBytes += bytes;
    let reserved = bytes, released = false;
    return {
      // Charge each pending operation for its largest encoded request/receipt.
      // Stat checks the read size before allocating the file payload.
      resize: next => {
        if (next <= reserved) return;
        if (this.pendingBytes + next - reserved > maxBytes) throw new BrokerBusyError("the request receipt byte queue is at capacity");
        this.pendingBytes += next - reserved; reserved = next;
      },
      release: () => { if (!released) { released = true; this.pendingOperations--; this.pendingBytes -= reserved; } },
    };
  }
  private path(requesterId: string, requestId: string, operation: string) {
    return join(this.directory, `${createHash("sha256").update(canonicalRequest([requesterId, requestId, operation])).digest("hex")}.json`);
  }
  private async read(id: SpineRequestLedgerKey, lease: ReceiptLease): Promise<RequestReceipt | null> {
    const row = this.options.ledger?.read(id);
    if (!row) return this.readFile(id, lease);
    lease.resize(Buffer.byteLength(row.body));
    return checkedReceipt({ ...parsedObject(row.body), ...id, fingerprint: row.fingerprint });
  }
  private async readFile(id: SpineRequestLedgerKey, lease: ReceiptLease): Promise<RequestReceipt | null> {
    if (this.options.ledger && !await this.receiptFilesRemain()) return null;
    const path = this.path(id.requesterId, id.requestId, id.operation);
    // Older builds compressed aged receipts in place: the archive appears
    // before the plain file goes, so this order cannot miss both.
    let compressed = false;
    let file = await openIfPresent(path);
    if (!file) { file = await openIfPresent(`${path}.gz`); compressed = true; }
    if (!file) return null;
    let payload: string;
    try {
      lease.resize((await file.stat()).size);
      if (compressed) {
        const packed = await file.readFile();
        const plain = await gunzipAsync(packed, { maxOutputLength: this.options.maxBytes ?? 32 * 1024 * 1024 })
          .catch(() => { throw corruptReceipt(); });
        lease.resize(plain.byteLength);
        payload = plain.toString("utf8");
      } else payload = await file.readFile("utf8");
    } finally { await file.close(); }
    const record = checkedReceipt(parsedObject(payload));
    if (this.path(record.requesterId, record.requestId, record.operation) !== path) throw corruptReceipt();
    return record;
  }
  /** Nothing adds files while Spine holds the ledger, so an empty directory stays empty. */
  private receiptFilesRemain(): Promise<boolean> {
    return this.filesRemain ??= (async () => {
      let directory;
      try { directory = await opendir(this.directory); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
      try { return await directory.read() !== null; } finally { await directory.close(); }
    })().catch(error => {
      // An unreadable directory is not proof that a request is new.
      this.filesRemain = undefined;
      throw error;
    });
  }
  /**
   * Deletes receipt files last written before `cutoff`, looking at no more than
   * `limit` a call. Calls continue one listing until it ends, then rest for a
   * day. Does nothing without a Spine ledger: the files are then the ledger.
   */
  async sweepFiles(options: { cutoff: number; limit: number; now?: number }): Promise<{ examined: number; deleted: number }> {
    const now = options.now ?? Date.now();
    const run = { examined: 0, deleted: 0 };
    if (!this.options.ledger || now < this.fileSweep.restartAt) return run;
    const names = this.fileSweep.names ??= (await readdir(this.directory).catch(error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    })).filter(name => RECEIPT_FILE.test(name));
    for (const name of names.splice(-Math.max(1, Math.floor(options.limit)))) {
      run.examined++;
      const path = join(this.directory, name);
      const info = await lstat(path).catch(() => null);
      if (!info?.isFile() || info.mtimeMs >= options.cutoff) continue;
      if (await unlink(path).then(() => true, () => false)) run.deleted++;
    }
    if (names.length === 0) {
      this.fileSweep = { names: null, restartAt: now + FILE_SWEEP_CYCLE_MS };
      // Refused while anything is left in it.
      if (await rmdir(this.directory).then(() => true, () => false)) this.filesRemain = Promise.resolve(false);
    }
    return run;
  }
  async get(requesterId: string, requestId: string, operation: string): Promise<RequestReceipt | null> {
    const lease = this.reserve(0);
    try { return await this.read({ requesterId, requestId, operation }, lease); }
    finally { lease.release(); }
  }
  /**
   * Authoritatively resolve or fence a request key without executing it.
   * - If an operation for this key is currently in flight, returns `unknown` immediately.
   * - If a durable receipt exists (`done`, `failed`, or unrecoverable `unknown`), returns it.
   * - If `absent` or `retryable`, durably fences the key as `failed` so no delayed or
   *   overlapping retry with the same key can subsequently execute.
   */
  async closeIfAbsent(
    requesterId: string,
    requestId: string,
    operation: string,
    failure: NonNullable<RequestReceipt["failure"]>,
    reconcile?: () => Promise<unknown | null>,
  ): Promise<RequestReceipt> {
    if (!requesterId || !requestId.trim() || requestId.length > 256 || !operation.trim()) {
      throw new Error("invalid requester/request id");
    }
    if (!failure.code.trim() || !failure.evidence.trim()) {
      throw new TypeError("proven failures require a code and evidence");
    }
    const key = this.path(requesterId, requestId, operation);
    const active = this.running.get(key);
    if (active) {
      return { requesterId, requestId, operation, fingerprint: active.fingerprint ?? "", state: "unknown" };
    }
    const lease = this.reserve(0);
    const pending = Promise.resolve().then(async (): Promise<RequestReceipt> => {
      const prior = await this.read({ requesterId, requestId, operation }, lease);
      if (prior) {
        if (prior.state === "done") return prior;
        if (prior.state === "failed") {
          // A prior save() may have written the failed receipt before its flush
          // failed. Confirm durability again before certifying the fence.
          if (this.options.ledger) await this.save(prior, lease);
          else {
            await this.ensureDirectory(prior);
            await this.syncDirectory(prior);
          }
          return prior;
        }
        if (prior.state === "unknown") {
          const recovered = await reconcile?.();
          if (recovered !== undefined && recovered !== null) {
            const done: RequestReceipt = { ...prior, state: "done", result: recovered };
            await this.save(done, lease);
            return done;
          }
          return prior;
        }
        const fenced: RequestReceipt = { ...prior, state: "failed", failure };
        await this.save(fenced, lease);
        return fenced;
      }
      const fingerprint = createHash("sha256")
        .update(canonicalRequest({ closedUnaccepted: true, requesterId, requestId, operation, code: failure.code, evidence: failure.evidence }))
        .digest("hex");
      const fenced: RequestReceipt = { requesterId, requestId, operation, fingerprint, state: "failed", failure };
      await this.save(fenced, lease);
      return fenced;
    }).finally(() => { this.running.delete(key); lease.release(); });
    this.running.set(key, { promise: pending });
    return pending;
  }
  private ensureDirectory(record: Readonly<RequestReceipt>): Promise<void> {
    if (!this.directoryReady) {
      this.directoryReady = (async () => {
        const firstCreated = await mkdir(this.directory, { recursive: true, mode: 0o700 });
        let parent = dirname(resolve(this.directory));
        const boundary = firstCreated ? dirname(resolve(firstCreated)) : parent;
        // Flush the ledger's parent once per instance, also covering a previous
        // process that failed during creation. Recursive creation additionally
        // needs each new ancestor's entry persisted in its own parent.
        for (;;) {
          this.directoryParents.add(parent);
          if (parent === boundary) break;
          parent = dirname(parent);
        }
        for (const path of this.directoryParents) {
          const directory = await open(path, "r");
          try {
            if (this.options.sync) await this.options.sync(directory, "parent_directory", record); else await directory.sync();
          } finally { await directory.close(); }
        }
        this.directoryParents.clear();
      })().catch(error => {
        // Keep the ancestor set for retry: mkdir may now report that the paths
        // exist even though their previous parent flush did not complete.
        this.directoryReady = undefined;
        throw error;
      });
    }
    return this.directoryReady;
  }
  private async syncDirectory(record: Readonly<RequestReceipt>): Promise<void> {
    const directory = await open(this.directory, "r");
    try {
      if (this.options.sync) await this.options.sync(directory, "directory", record); else await directory.sync();
    } finally { await directory.close(); }
  }
  private async save(record: RequestReceipt, lease: ReceiptLease): Promise<void> {
    const { ledger } = this.options;
    if (ledger) {
      const { requesterId, requestId, operation, fingerprint, ...body } = record;
      const row = { fingerprint, body: JSON.stringify(body) };
      lease.resize(Buffer.byteLength(row.body));
      return ledger.save({ requesterId, requestId, operation }, row);
    }
    const payload = JSON.stringify(record);
    lease.resize(Buffer.byteLength(payload));
    await this.ensureDirectory(record);
    const path = this.path(record.requesterId, record.requestId, record.operation);
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      const file = await open(temporary, "wx", 0o600);
      try {
        await file.writeFile(payload);
        if (this.options.sync) await this.options.sync(file, "file", record); else await file.sync();
      } finally { await file.close(); }
      await rename(temporary, path);
      await this.syncDirectory(record);
    } catch (error) {
      // A failed directory sync may leave an unknown reservation. Preserve it:
      // absence of a successful receipt never authorizes another execution.
      await unlink(temporary).catch(() => {});
      throw error;
    }
  }
  async recover(requesterId: string, requestId: string, operation: string, result: unknown): Promise<RequestReceipt> {
    const key = this.path(requesterId, requestId, operation);
    const active = this.running.get(key);
    if (active) {
      try { return await active.promise; }
      catch { return this.recover(requesterId, requestId, operation, result); }
    }
    const lease = this.reserve(Buffer.byteLength(JSON.stringify(result) ?? "null"));
    const pending = Promise.resolve().then(async () => {
      const record = await this.read({ requesterId, requestId, operation }, lease);
      if (!record) throw new Error("cannot recover an unreserved request");
      if (record.state === "done" || record.state === "failed") return record;
      if (record.state === "retryable") throw new Error("cannot reconcile a released pre-effect reservation");
      const recovered: RequestReceipt = { ...record, state: "done", result };
      await this.save(recovered, lease);
      return recovered;
    }).finally(() => { this.running.delete(key); lease.release(); });
    this.running.set(key, { promise: pending });
    return pending;
  }
  private replay<T>(receipt: RequestReceipt): T {
    if (receipt.state === "failed") {
      const failure = receipt.failure!;
      throw new ProvenRequestFailure(failure.message, failure.code, failure.evidence);
    }
    if (receipt.state !== "done") {
      throw new Error("request_outcome_unknown: reconcile this request; do not replace it");
    }
    return receipt.result as T;
  }
  async run<T>(requesterId: string, requestId: string, operation: string, payload: unknown, execute: () => Promise<T>, reconcile?: () => Promise<T | null>, admit?: () => (() => void)): Promise<T> {
    if (!requesterId || !requestId.trim() || requestId.length > 256) throw new Error("invalid requester/request id");
    const key = this.path(requesterId, requestId, operation);
    const active = this.running.get(key);
    // Reject a new key at the count bound before encoding its body. Replays
    // still validate content but reuse their existing operation's slot.
    const lease = active ? null : this.reserve(0);
    let fingerprint: string;
    try {
      // Transport correlation is fixed on first acceptance, not command content.
      // Exclude only trace correlation and runtime attribution; application metadata stays significant.
      const command = (operation === "deliver" || operation === "invoke") && payload
        && typeof payload === "object" && !Array.isArray(payload)
        ? withoutRuntimeAttribution(Object.fromEntries(Object.entries(payload).filter(([key]) => key !== "traceparent")))
        : payload;
      const encoded = canonicalRequest(command);
      lease?.resize(Buffer.byteLength(encoded));
      fingerprint = createHash("sha256").update(encoded).digest("hex");
    } catch (error) { lease?.release(); throw error; }
    const checkFingerprint = (value: string) => { if (value !== fingerprint) throw new Error("request id already assigned to different content"); };
    if (active) {
      if (active.fingerprint) checkFingerprint(active.fingerprint);
      const receipt = await active.promise;
      checkFingerprint(receipt.fingerprint);
      return this.replay<T>(receipt);
    }
    const ownedLease = lease!;
    const pending = Promise.resolve().then(async (): Promise<RequestReceipt> => {
      const prior = await this.read({ requesterId, requestId, operation }, ownedLease);
      if (prior) {
        checkFingerprint(prior.fingerprint);
        if (prior.state === "done" || prior.state === "failed") return prior;
        if (prior.state === "unknown") {
          const recovered = await reconcile?.();
          if (recovered === undefined || recovered === null) throw new Error("request_outcome_unknown: reconcile this request; do not replace it");
          const receipt: RequestReceipt = { ...prior, state: "done", result: recovered };
          await this.save(receipt, ownedLease);
          return receipt;
        }
      }
      const record: RequestReceipt = { requesterId, requestId, operation, fingerprint, state: "unknown" };
      // Actual command admission follows the read so completed receipts remain
      // observable under command pressure, but precedes durable reservation.
      const release = admit?.();
      try {
        await this.save(record, ownedLease);
        let result: T;
        try { result = await execute(); }
        catch (error) {
          if (error instanceof RetryablePreEffectFailure) {
            // Retain the content binding; the next same-content call must first
            // durably reserve unknown again, before invoking the operation.
            await this.save({ ...record, state: "retryable" }, ownedLease);
          } else if (error instanceof ProvenRequestFailure) {
            const receipt: RequestReceipt = { ...record, state: "failed",
              failure: { message: error.message, code: error.code, evidence: error.evidence } };
            await this.save(receipt, ownedLease);
            return receipt;
          }
          throw error;
        }
        const receipt: RequestReceipt = { ...record, state: "done", result };
        await this.save(receipt, ownedLease);
        return receipt;
      } finally { release?.(); }
    }).finally(() => { this.running.delete(key); ownedLease.release(); });
    this.running.set(key, { fingerprint, promise: pending });
    return this.replay<T>(await pending);
  }
}
