import { createHash, randomBytes } from "node:crypto";
import { closeSync, existsSync, lstatSync, readSync, renameSync } from "node:fs";
import { performance } from "node:perf_hooks";

import type { BrokerJournalEntry } from "../broker-mutations.js";
import type { SQLiteControlPlaneStore } from "../sqlite-store.js";
import type { SpineKernel } from "./index.js";
import { assertSafeJournalPath, openRegularFileNoFollow } from "./path-safety.js";

export const LEGACY_JOURNAL_BATCH_KIND = "journal.batch.v1";
export const LEGACY_JOURNAL_GENERATION_KIND = "journal.generation.v1";
const MAX_LEGACY_LINE_BYTES = 16 * 1024 * 1024;
const MAX_LEGACY_BATCH_ENTRIES = 10_000;
const READ_CHUNK_BYTES = 256 * 1024;
const FLUSH_BATCH_ENTRIES = 256;

export class LegacyJournalFrameLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LegacyJournalFrameLimitError";
  }
}

export class UnsupportedLegacyJournalFrameError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsupportedLegacyJournalFrameError";
  }
}

/**
 * Decode one non-empty JSONL line from a legacy `broker-journal.jsonl` file.
 * Supports single-entry lines, `journal.batch.v1` arrays, and skips
 * `journal.generation.v1` framing headers.
 */
export function decodeLegacyJournalLine(line: string): BrokerJournalEntry[] {
  if (Buffer.byteLength(line, "utf8") > MAX_LEGACY_LINE_BYTES) {
    throw new LegacyJournalFrameLimitError("Legacy journal line exceeds maximum frame size.");
  }
  const parsed = JSON.parse(line) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Legacy journal line must be a JSON object.");
  }
  const record = parsed as Record<string, unknown>;
  if (record.kind === LEGACY_JOURNAL_GENERATION_KIND) {
    return [];
  }
  if (record.kind === LEGACY_JOURNAL_BATCH_KIND) {
    if (!Array.isArray(record.entries)) {
      throw new UnsupportedLegacyJournalFrameError("Malformed journal.batch.v1 frame.");
    }
    if (record.entries.length > MAX_LEGACY_BATCH_ENTRIES) {
      throw new LegacyJournalFrameLimitError("Legacy journal batch exceeds entry limit.");
    }
    const out: BrokerJournalEntry[] = [];
    for (const item of record.entries) {
      if (item && typeof item === "object" && !Array.isArray(item) && typeof (item as { kind?: unknown }).kind === "string") {
        out.push(item as BrokerJournalEntry);
      }
    }
    return out;
  }
  if (typeof record.kind !== "string") {
    throw new Error("Legacy journal entry missing string kind.");
  }
  return [record as BrokerJournalEntry];
}

export async function* legacyJournalLines(
  input: string | AsyncIterable<Buffer | string>,
): AsyncGenerator<{ raw: Buffer; offset: number }> {
  if (typeof input === "string") {
    let offset = 0;
    let start = 0;
    while (start <= input.length) {
      const nl = input.indexOf("\n", start);
      const end = nl === -1 ? input.length : nl;
      const slice = input.slice(start, end);
      const raw = Buffer.from(slice, "utf8");
      if (slice.trim().length > 0) {
        yield { raw, offset };
      }
      offset += raw.length + (nl === -1 ? 0 : 1);
      if (nl === -1) break;
      start = nl + 1;
    }
    return;
  }
  let carry = Buffer.alloc(0);
  let offset = 0;
  for await (const chunk of input) {
    const part = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
    const buf = carry.length > 0 ? Buffer.concat([carry, part]) : part;
    let cursor = 0;
    while (cursor < buf.length) {
      const nl = buf.indexOf(0x0a, cursor);
      if (nl === -1) break;
      const lineBuf = buf.subarray(cursor, nl);
      if (lineBuf.toString("utf8").trim().length > 0) {
        yield { raw: Buffer.from(lineBuf), offset };
      }
      offset += (nl - cursor) + 1;
      cursor = nl + 1;
    }
    carry = cursor < buf.length ? Buffer.from(buf.subarray(cursor)) : Buffer.alloc(0);
  }
  if (carry.length > 0 && carry.toString("utf8").trim().length > 0) {
    yield { raw: carry, offset };
  }
}

export function applyAuxEntryToSqlite(
  aux: SQLiteControlPlaneStore,
  entry: BrokerJournalEntry,
): void {
  switch (entry.kind) {
    case "binding.upsert":
      aux.upsertBinding(entry.binding);
      return;
    case "collaboration.record":
      aux.recordCollaborationRecord(entry.record);
      return;
    case "collaboration.event.record":
      aux.recordCollaborationEvent(entry.event);
      return;
    case "delivery.attempt.record":
      aux.recordDeliveryAttempt(entry.attempt);
      return;
    case "durable.action.record":
      aux.recordDurableAction(entry.action);
      return;
    case "durable.action.heartbeat":
      aux.heartbeatDurableAction(entry.input);
      return;
    case "durable.attempt.record":
      aux.recordDurableAttempt(entry.attempt);
      return;
    case "durable.checkpoint.record":
      aux.commitDurableCheckpoint(entry.checkpoint);
      return;
    case "durable.signal.record":
      aux.emitDurableSignal(entry.signal);
      return;
    case "invocation.dispatch_job.record":
      aux.upsertInvocationDispatchJob(entry.job);
      return;
    case "scout.dispatch.record":
      aux.recordScoutDispatch(entry.dispatch);
      return;
    default:
      return;
  }
}

export function isAuxBrokerEntry(entry: BrokerJournalEntry): boolean {
  switch (entry.kind) {
    case "binding.upsert":
    case "collaboration.record":
    case "collaboration.event.record":
    case "delivery.attempt.record":
    case "durable.action.record":
    case "durable.action.heartbeat":
    case "durable.attempt.record":
    case "durable.checkpoint.record":
    case "durable.signal.record":
    case "invocation.dispatch_job.record":
    case "scout.dispatch.record":
      return true;
    default:
      return false;
  }
}

export type LegacyJournalMigrationReport = {
  attempted: boolean;
  migrated: boolean;
  renamedTo: string | null;
  linesRead: number;
  entriesDecoded: number;
  auxEntriesApplied: number;
  malformedLinesSkipped: number;
  durationMs: number;
  resultingSeq: number;
};

function renameMigratedJournal(journalPath: string): string | null {
  const baseTarget = `${journalPath}.migrated`;
  const target = existsSync(baseTarget) ? `${baseTarget}.${Date.now()}` : baseTarget;
  try {
    renameSync(journalPath, target);
    return target;
  } catch {
    return null;
  }
}

function isAlreadyCompletedCheckpoint(raw: string | null): boolean {
  if (!raw) return false;
  try {
    const parsed = JSON.parse(raw) as { status?: unknown };
    return parsed?.status === "complete";
  } catch {
    return false;
  }
}

/**
 * One-shot streaming migration from legacy `broker-journal.jsonl` into
 * `spine.sqlite` (core entities) and `control-plane.sqlite` (aux tables).
 * Seals the Spine migration checkpoint and renames `broker-journal.jsonl` to
 * `broker-journal.jsonl.migrated` so subsequent boots take 0 ms.
 */
export function migrateLegacyJournalOnce(input: {
  journalPath: string;
  kernel: SpineKernel;
  auxStore?: SQLiteControlPlaneStore | null;
  log?: (message: string) => void;
}): LegacyJournalMigrationReport {
  const startedAt = performance.now();
  const { journalPath, kernel, auxStore, log } = input;

  try {
    lstatSync(journalPath);
  } catch {
    return {
      attempted: false,
      migrated: false,
      renamedTo: null,
      linesRead: 0,
      entriesDecoded: 0,
      auxEntriesApplied: 0,
      malformedLinesSkipped: 0,
      durationMs: 0,
      resultingSeq: kernel.reader.head().seq,
    };
  }

  assertSafeJournalPath(journalPath);

  if (isAlreadyCompletedCheckpoint(kernel.writer.getJournalSyncJson())) {
    const renamedTo = renameMigratedJournal(journalPath);
    if (renamedTo) {
      log?.(`[openscout-runtime] spine migration already complete; archived legacy journal to ${renamedTo}`);
    }
    return {
      attempted: false,
      migrated: false,
      renamedTo,
      linesRead: 0,
      entriesDecoded: 0,
      auxEntriesApplied: 0,
      malformedLinesSkipped: 0,
      durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
      resultingSeq: kernel.reader.head().seq,
    };
  }

  const mirror = kernel.createShadowMirror();
  const generationId = randomBytes(16).toString("hex");
  const idemPrefix = `legacy_migrate:${generationId}`;

  let linesRead = 0;
  let entriesDecoded = 0;
  let auxEntriesApplied = 0;
  let malformedLinesSkipped = 0;
  let totalBytes = 0;

  let pendingSpine: BrokerJournalEntry[] = [];
  let pendingAux: BrokerJournalEntry[] = [];
  let batchStartEntryIndex = 0;

  const flushBatch = (): void => {
    if (pendingSpine.length > 0) {
      const batch = mirror.beginBatch({ idemPrefix, startEntryIndex: batchStartEntryIndex });
      let appended = 0;
      for (const entry of pendingSpine) {
        try {
          batch.appendFrame([entry]);
          appended += 1;
        } catch {
          malformedLinesSkipped += 1;
        }
      }
      if (appended > 0) {
        mirror.commitBatch(batch);
      }
      batchStartEntryIndex += appended;
      pendingSpine = [];
    }
    if (pendingAux.length > 0 && auxStore) {
      const auxBatch = pendingAux;
      pendingAux = [];
      auxStore.enableAuxMode();
      auxStore.runReplayTransaction(() => {
        for (const entry of auxBatch) {
          try {
            applyAuxEntryToSqlite(auxStore, entry);
            auxEntriesApplied += 1;
          } catch {
            // Best-effort migration for historical aux rows.
          }
        }
      });
    } else {
      pendingAux = [];
    }
  };

  const opened = openRegularFileNoFollow(journalPath, "broker journal");
  const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
  let carry = Buffer.alloc(0);

  try {
    while (true) {
      const bytesRead = readSync(opened.fd, chunk, 0, READ_CHUNK_BYTES, totalBytes);
      if (bytesRead <= 0) break;
      totalBytes += bytesRead;
      const buf = carry.length > 0
        ? Buffer.concat([carry, chunk.subarray(0, bytesRead)])
        : chunk.subarray(0, bytesRead);
      let cursor = 0;
      while (cursor < buf.length) {
        const nl = buf.indexOf(0x0a, cursor);
        if (nl === -1) break;
        const rawLine = buf.subarray(cursor, nl).toString("utf8").trim();
        cursor = nl + 1;
        if (!rawLine) continue;
        linesRead += 1;
        try {
          const entries = decodeLegacyJournalLine(rawLine);
          for (const entry of entries) {
            entriesDecoded += 1;
            if (isAuxBrokerEntry(entry)) {
              pendingAux.push(entry);
            } else {
              pendingSpine.push(entry);
            }
          }
          if (pendingSpine.length >= FLUSH_BATCH_ENTRIES || pendingAux.length >= FLUSH_BATCH_ENTRIES) {
            flushBatch();
          }
        } catch {
          malformedLinesSkipped += 1;
        }
      }
      carry = cursor < buf.length ? Buffer.from(buf.subarray(cursor)) : Buffer.alloc(0);
    }
    if (carry.length > 0) {
      const trailing = carry.toString("utf8").trim();
      if (trailing) {
        linesRead += 1;
        try {
          const entries = decodeLegacyJournalLine(trailing);
          for (const entry of entries) {
            entriesDecoded += 1;
            if (isAuxBrokerEntry(entry)) {
              pendingAux.push(entry);
            } else {
              pendingSpine.push(entry);
            }
          }
        } catch {
          malformedLinesSkipped += 1;
        }
      }
    }
    flushBatch();
  } finally {
    closeSync(opened.fd);
  }

  const emptySha = createHash("sha256").digest("hex");
  const completeCheckpoint = JSON.stringify({
    version: 2,
    status: "complete",
    generationId,
    fullBlocks: 0,
    fullBlocksChainSha256: emptySha,
    tailSha256: emptySha,
    byteOffset: totalBytes,
    entryIndex: batchStartEntryIndex,
    linesRead,
    malformedLinesSkipped,
    malformedEntriesSkipped: 0,
    updatedAt: Date.now(),
  });
  kernel.writer.commitBatch([], { journalSyncJson: completeCheckpoint });

  const renamedTo = renameMigratedJournal(journalPath);
  const durationMs = Math.round((performance.now() - startedAt) * 100) / 100;
  log?.(
    `[openscout-runtime] migrated legacy journal (${entriesDecoded} entries, ${auxEntriesApplied} aux, ${durationMs}ms)`
    + (renamedTo ? ` -> ${renamedTo}` : ""),
  );

  return {
    attempted: true,
    migrated: true,
    renamedTo,
    linesRead,
    entriesDecoded,
    auxEntriesApplied,
    malformedLinesSkipped,
    durationMs,
    resultingSeq: kernel.reader.head().seq,
  };
}
