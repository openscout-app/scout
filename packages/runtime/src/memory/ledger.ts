import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, fsyncSync, readSync, mkdirSync, openSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { MemoryValidationError, memoryEntryRevision, type MemoryEntry, type MemoryWriter } from "./store.js";

const RETENTION = 90 * 86_400_000;
const MAX_SNAPSHOTS = 1024;
const MAX_BYTES = 8192;
const SECRET = /-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA|AIza)[\w-]{8,}|\bBearer\s+\S+|(?:password|passwd|secret|token|api[_ -]?key|credential)["']?\s*[:=]\s*\S+|:\/\/[^\s:/]+:[^\s@]+@|\beyJ[\w-]+\.[\w-]+\.[\w-]+/i;

export type MemoryMutation = {
  mutationId: string;
  action: "put" | "forget" | "supersede" | "undo" | "redact";
  entryId: string;
  scope: MemoryEntry["scope"];
  timestamp: number;
  writer: MemoryWriter;
  beforeRevision: string | null;
  afterRevision: string;
  replacementId?: string;
  replacementRevision?: string;
  targetMutationId?: string;
  entryExpiresAt?: number;
  undoable: boolean;
  reason?: string;
};

// Entries are immutable except for soft removal and supersession. Store only
// the inverse delta, never another copy of text, tags, source or private keys.
type Snapshot = Pick<MemoryEntry, "writers" | "updatedAt" | "supersededBy" | "forgottenAt"> | null;

// Read from the tail so the common unfiltered page doesn't load the lifetime log.
// Split on bytes, not characters: a flight reference can straddle a UTF-8 boundary.
function* newestFirst(path: string): Generator<MemoryMutation> {
  const fd = openSync(path, "r");
  try {
    let prefix = Buffer.alloc(0);
    let end = fstatSync(fd).size;
    while (end > 0) {
      const size = Math.min(end, 32 * 1024);
      end -= size;
      const block = Buffer.alloc(size);
      if (readSync(fd, block, 0, size, end) !== size) {
        throw new MemoryValidationError("invalid_history", "Memory history changed while reading; retry.");
      }
      const bytes = Buffer.concat([block, prefix]);
      let stop = bytes.length;
      for (let i = stop - 1; i >= 0; i--) {
        if (bytes[i] !== 10) continue;
        if (i + 1 < stop) yield JSON.parse(bytes.toString("utf8", i + 1, stop));
        stop = i;
      }
      prefix = bytes.subarray(0, stop);
    }
    if (prefix.length) yield JSON.parse(prefix.toString("utf8"));
  } finally {
    closeSync(fd);
  }
}

export class MemoryLedger {
  private readonly audit: string;
  private readonly snapshots: string;

  constructor(dir: string, private readonly writer: MemoryWriter, private readonly now: number,
    private readonly exists: (file: string) => boolean) {
    this.audit = join(dir, "history", "audit.jsonl");
    this.snapshots = join(dir, "history", "snapshots");
  }

  private file(record: MemoryMutation) {
    if (!/^[a-f0-9-]{36}$/.test(record.mutationId) || !Number.isSafeInteger(record.timestamp)) {
      throw new MemoryValidationError("invalid_history", "Invalid memory audit record.");
    }
    return join(this.snapshots, String(record.timestamp).padStart(16, "0") + "-" + record.mutationId + ".json");
  }

  private purge(record: MemoryMutation) {
    const file = this.file(record);
    if (this.exists(file)) unlinkSync(file);
  }

  // Called under the store's writer lock. Reserve space before creating a snapshot.
  private prune(reserve = 0) {
    const names = readdirSync(this.snapshots).filter(name => /^\d{16}-[a-f0-9-]{36}\.json$/.test(name)).sort();
    for (const [i, name] of names.entries()) {
      if (i >= names.length + reserve - MAX_SNAPSHOTS && Number(name.slice(0, 16)) > this.now - RETENTION) break;
      const file = join(this.snapshots, name);
      if (this.exists(file)) unlinkSync(file);
    }
  }

  history(matches: (record: MemoryMutation) => boolean, limit: number): MemoryMutation[] {
    if (!this.exists(this.audit)) return [];
    const records: MemoryMutation[] = [];
    const redacted = new Set<string>();
    const undone = new Set<string>();
    const changed = new Set<string>();
    for (const record of newestFirst(this.audit)) {
      if (record.action === "redact") redacted.add(record.targetMutationId!);
      if (record.action === "undo") undone.add(record.targetMutationId!);
      const stale = changed.has(record.entryId) || (record.replacementId && changed.has(record.replacementId));
      if (record.action !== "redact") {
        changed.add(record.entryId);
        if (record.replacementId) changed.add(record.replacementId);
      }
      if (!matches(record)) continue;
      let reason = record.reason;
      if (redacted.has(record.mutationId)) reason = "redacted";
      else if (undone.has(record.mutationId)) reason = "already undone";
      else if (record.undoable) {
        if (record.timestamp <= this.now - RETENTION || (record.entryExpiresAt ?? Infinity) <= this.now) reason = "expired";
        else if (stale) reason = "revision changed";
        else if (!this.exists(this.file(record))) reason = "snapshot unavailable";
      }
      records.push(reason ? { ...record, undoable: false, reason } : record);
      if (records.length === limit) break;
    }
    return records;
  }

  private find(id: string) {
    const target = this.history(record => record.mutationId === id, 1)[0];
    if (!target) throw new MemoryValidationError("not_found", "Unknown mutation; check scout memory history.");
    return target;
  }

  load(id: string) {
    const target = this.find(id);
    if (!target.undoable) {
      if (target.reason === "expired") this.purge(target);
      throw new MemoryValidationError("not_undoable", `Cannot undo: ${target.reason}. Review scout memory history.`);
    }
    const snapshot = JSON.parse(readFileSync(this.file(target), "utf8")) as Snapshot;
    if ((target.action === "put") !== (snapshot === null)) {
      throw new MemoryValidationError("invalid_history", "Invalid undo snapshot. Review memory history.");
    }
    return { target, snapshot };
  }

  redact(id: string) {
    const target = this.find(id);
    const record: MemoryMutation = {
      mutationId: randomUUID(), action: "redact", targetMutationId: id, writer: this.writer,
      timestamp: this.now, scope: target.scope, entryId: target.entryId,
      beforeRevision: target.afterRevision, afterRevision: target.afterRevision,
      undoable: false, reason: "redaction",
    };
    // Durable denial first: a failed unlink can be retried but never re-enables undo.
    this.publish(record, undefined, commit => commit());
    this.purge(target);
    return record;
  }

  record<T>(action: Exclude<MemoryMutation["action"], "redact">, before: MemoryEntry | null,
    after: MemoryEntry, replacement: MemoryEntry | undefined, sensitive: boolean,
    target: MemoryMutation | undefined, change: (commit: () => void) => T): T {
    const snapshot: Snapshot = before && {
      updatedAt: before.updatedAt, writers: before.writers,
      forgottenAt: before.forgottenAt, supersededBy: before.supersededBy,
    };
    const data = JSON.stringify(snapshot);
    let reason: string | undefined;
    if (target) reason = "undo";
    else if (sensitive || SECRET.test(JSON.stringify([before, after, replacement]))) reason = "sensitive";
    else if (Buffer.byteLength(data) > MAX_BYTES) reason = "snapshot too large";
    const expiry = Math.min(after.ttlAt ?? Infinity, replacement?.ttlAt ?? Infinity);
    if (!reason && expiry <= this.now) reason = "expired";
    const record: MemoryMutation = {
      ...(Number.isFinite(expiry) && { entryExpiresAt: expiry }),
      mutationId: randomUUID(), action, entryId: after.id, scope: after.scope,
      beforeRevision: before && memoryEntryRevision(before), afterRevision: memoryEntryRevision(after),
      ...(replacement && { replacementId: replacement.id, replacementRevision: memoryEntryRevision(replacement) }),
      ...(target && { targetMutationId: target.mutationId }),
      timestamp: this.now, writer: this.writer, undoable: !reason, reason,
    };
    return this.publish(record, reason ? undefined : data, change);
  }

  private publish<T>(record: MemoryMutation, data: string | undefined, change: (commit: () => void) => T): T {
    this.exists(this.audit);
    this.exists(this.file(record));
    mkdirSync(this.snapshots, { recursive: true, mode: 0o700 });
    this.prune(data ? 1 : 0);
    const fd = openSync(this.audit, "a", 0o600);
    let committed = false;
    let created = false;
    try {
      if (data) {
        const snapshot = openSync(this.file(record), "wx", 0o600);
        created = true;
        try {
          writeFileSync(snapshot, data);
          fsyncSync(snapshot);
        } finally {
          closeSync(snapshot);
        }
      }
      return change(() => {
        writeFileSync(fd, JSON.stringify(record) + "\n");
        fsyncSync(fd);
        committed = true;
      });
    } finally {
      closeSync(fd);
      if (!committed && created) this.purge(record);
    }
  }
}
