import { createHash } from "node:crypto";
import { closeSync, existsSync, lstatSync, readSync, renameSync } from "node:fs";
import { performance } from "node:perf_hooks";

import type { BrokerJournalEntry } from "../broker-mutations.js";
import type { SQLiteControlPlaneStore } from "../sqlite-store.js";
import type { SpineKernel } from "./index.js";
import { assertSafeJournalPath, openRegularFileNoFollow } from "./path-safety.js";
import { memberCompositeId } from "./types.js";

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
    for (let i = 0; i < record.entries.length; i += 1) {
      const item = record.entries[i];
      if (
        !item
        || typeof item !== "object"
        || Array.isArray(item)
        || typeof (item as { kind?: unknown }).kind !== "string"
        || (item as { kind: string }).kind.trim().length === 0
      ) {
        throw new UnsupportedLegacyJournalFrameError(
          `Malformed entry at index ${i} inside journal.batch.v1 frame.`,
        );
      }
      out.push(item as BrokerJournalEntry);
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
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

type ParsedMigrationCheckpoint = {
  raw: Record<string, unknown>;
  coreComplete: boolean;
  auxMigrated: boolean;
  generationId: string | null;
  sourceEntryIndex: number;
};

function parseMigrationCheckpoint(raw: string | null): ParsedMigrationCheckpoint | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const rawSourceIdx = parsed.sourceEntryIndex;
    const sourceEntryIndex =
      typeof rawSourceIdx === "number" && Number.isSafeInteger(rawSourceIdx) && rawSourceIdx >= 0
        ? rawSourceIdx
        : 0;
    return {
      raw: parsed,
      coreComplete: parsed.status === "complete",
      auxMigrated: parsed.auxMigrated === true,
      generationId: typeof parsed.generationId === "string" && parsed.generationId.trim() ? parsed.generationId.trim() : null,
      sourceEntryIndex,
    };
  } catch {
    return null;
  }
}

function deriveDeterministicJournalId(fd: number): string {
  const probe = Buffer.allocUnsafe(64 * 1024);
  const bytesRead = readSync(fd, probe, 0, probe.length, 0);
  const headSlice = probe.subarray(0, Math.max(0, bytesRead));
  // Prefer an explicit journal.generation.v1 header when present on line 1.
  const nl = headSlice.indexOf(0x0a);
  const firstLine = (nl === -1 ? headSlice : headSlice.subarray(0, nl)).toString("utf8").trim();
  if (firstLine) {
    try {
      const parsed = JSON.parse(firstLine) as { kind?: unknown; generationId?: unknown };
      if (parsed?.kind === LEGACY_JOURNAL_GENERATION_KIND && typeof parsed.generationId === "string" && parsed.generationId.trim()) {
        return parsed.generationId.trim();
      }
    } catch {
      // Fall back to deterministic content hash below.
    }
  }
  return createHash("sha256").update(headSlice).digest("hex").slice(0, 32);
}

const TERMINAL_SPINE_FLIGHT_STATES = new Set(["completed", "failed", "cancelled"]);
const TERMINAL_SPINE_DELIVERY_STATUSES = new Set([
  "completed",
  "acknowledged",
  "delivered",
  "failed",
  "dead_letter",
  "cancelled",
  "expired",
  "skipped",
]);

function numericField(record: Record<string, unknown> | null, key: string): number {
  const value = record?.[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * When migrating into a pre-populated Spine DB without a completed checkpoint,
 * never allow an older journal record or historical delete to overwrite or wipe
 * newer or terminal live state. Returns the filtered entry to apply, or null
 * if the entry should be skipped completely.
 */
function filterCoreEntryOverExistingSpine(
  kernel: SpineKernel,
  entry: BrokerJournalEntry,
): BrokerJournalEntry | null {
  switch (entry.kind) {
    case "node.upsert": {
      const existing = kernel.reader.get("node", entry.node.id).record;
      if (!existing) return entry;
      const incomingAt = Math.max(entry.node.lastSeenAt ?? 0, entry.node.registeredAt ?? 0);
      const existingAt = Math.max(numericField(existing, "lastSeenAt"), numericField(existing, "registeredAt"), numericField(existing, "updatedAt"));
      return existingAt > 0 && existingAt >= incomingAt ? null : entry;
    }
    case "actor.upsert": {
      const existing = kernel.reader.get("actor", entry.actor.id).record;
      if (!existing) return entry;
      const incomingAt = entry.actor.createdAt ?? 0;
      const existingAt = Math.max(numericField(existing, "updatedAt"), numericField(existing, "createdAt"));
      return existingAt > 0 && existingAt >= incomingAt ? null : entry;
    }
    case "agent.upsert": {
      const existing = kernel.reader.get("actor", entry.agent.id).record;
      if (!existing) return entry;
      const incomingAt = entry.agent.createdAt ?? 0;
      const existingAt = Math.max(numericField(existing, "updatedAt"), numericField(existing, "createdAt"));
      return existingAt > 0 && existingAt >= incomingAt ? null : entry;
    }
    case "agent.endpoint.upsert": {
      const existing = kernel.reader.get("endpoint", entry.endpoint.id).record;
      if (!existing) return entry;
      const incomingAt = typeof entry.endpoint.metadata?.leaseUntil === "number" ? entry.endpoint.metadata.leaseUntil : 0;
      const existingAt = Math.max(numericField(existing, "leaseUntil"), numericField(existing, "updatedAt"));
      return existingAt > 0 && existingAt >= incomingAt ? null : entry;
    }
    case "agent.delete": {
      // Never wipe a live agent/actor already present in a pre-populated Spine DB.
      return kernel.reader.get("actor", entry.agentId).record !== null ? null : entry;
    }
    case "actor.delete": {
      return kernel.reader.get("actor", entry.actorId).record !== null ? null : entry;
    }
    case "agent.endpoint.delete": {
      return kernel.reader.get("endpoint", entry.endpointId).record !== null ? null : entry;
    }
    case "conversation.upsert": {
      const existing = kernel.reader.get("conversation", entry.conversation.id).record;
      if (!existing) return entry;
      const incomingAt = entry.conversation.createdAt ?? 0;
      const existingAt = Math.max(numericField(existing, "updatedAt"), numericField(existing, "createdAt"));
      return existingAt > 0 && existingAt >= incomingAt ? null : entry;
    }
    case "conversation.read_cursor.upsert": {
      const existing = kernel.reader.get("member", memberCompositeId(entry.cursor.conversationId, entry.cursor.actorId)).record;
      if (!existing) return entry;
      const existingReadSeq = numericField(existing, "readSeq");
      const incomingReadSeq = entry.cursor.lastReadSeq ?? 0;
      if (existingReadSeq > incomingReadSeq) return null;
      const existingAt = Math.max(numericField(existing, "lastReadAt"), numericField(existing, "updatedAt"));
      const incomingAt = Math.max(entry.cursor.lastReadAt ?? 0, entry.cursor.updatedAt ?? 0);
      return existingAt > 0 && existingAt >= incomingAt ? null : entry;
    }
    case "message.record":
      return kernel.reader.get("message", entry.message.id).record !== null ? null : entry;
    case "invocation.record":
      return kernel.reader.get("invocation", entry.invocation.id).record !== null ? null : entry;
    case "flight.record": {
      const existing = kernel.reader.get("flight", entry.flight.id).record;
      if (!existing) return entry;
      const existingState = typeof existing.state === "string" ? existing.state : "";
      if (TERMINAL_SPINE_FLIGHT_STATES.has(existingState) && !TERMINAL_SPINE_FLIGHT_STATES.has(entry.flight.state)) {
        return null;
      }
      const existingAt = Math.max(numericField(existing, "completedAt"), numericField(existing, "startedAt"), numericField(existing, "updatedAt"));
      const incomingAt = Math.max(entry.flight.completedAt ?? 0, entry.flight.startedAt ?? 0);
      return existingAt > 0 && existingAt >= incomingAt ? null : entry;
    }
    case "delivery.status.update": {
      const existing = kernel.reader.get("delivery", entry.deliveryId).record;
      if (!existing) return entry;
      const existingStatus = typeof existing.status === "string" ? existing.status : "";
      return TERMINAL_SPINE_DELIVERY_STATUSES.has(existingStatus) && !TERMINAL_SPINE_DELIVERY_STATUSES.has(entry.status)
        ? null
        : entry;
    }
    case "deliveries.record": {
      const kept = entry.deliveries.filter((del) => {
        const existing = kernel.reader.get("delivery", del.id).record;
        if (!existing) return true;
        const existingStatus = typeof existing.status === "string" ? existing.status : "";
        return !TERMINAL_SPINE_DELIVERY_STATUSES.has(existingStatus) && existingStatus !== del.status;
      });
      if (kept.length === 0) return null;
      return kept.length === entry.deliveries.length ? entry : { ...entry, deliveries: kept };
    }
    default:
      return entry;
  }
}

/**
 * One-shot streaming migration from legacy `broker-journal.jsonl` into
 * `spine.sqlite` (core entities) and `control-plane.sqlite` (aux tables).
 * Tracks core and aux completion independently, fails closed on any persistence
 * error without sealing or archiving, and renames `broker-journal.jsonl` to
 * `broker-journal.jsonl.migrated` only after both core and aux complete cleanly.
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

  const existingCheckpoint = parseMigrationCheckpoint(kernel.writer.getJournalSyncJson());
  const coreAlreadyComplete = existingCheckpoint?.coreComplete === true;
  const auxAlreadyComplete = existingCheckpoint?.auxMigrated === true;

  if (coreAlreadyComplete && auxAlreadyComplete) {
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

  const opened = openRegularFileNoFollow(journalPath, "broker journal");
  const generationId = existingCheckpoint?.generationId ?? deriveDeterministicJournalId(opened.fd);
  const idemPrefix = `legacy_migrate:${generationId}`;
  const initialHeadSeq = kernel.reader.head().seq;
  const protectExistingSpineRows = !coreAlreadyComplete && initialHeadSeq > 0;
  const mirror = coreAlreadyComplete ? null : kernel.createShadowMirror();
  const resumedCoreWatermark = coreAlreadyComplete ? 0 : (kernel.reader.getShadowWatermark(idemPrefix) ?? 0);
  const resumedSourceEntryIndex =
    !coreAlreadyComplete && existingCheckpoint?.generationId === generationId
      ? existingCheckpoint.sourceEntryIndex
      : 0;
  const migratedAuxKeys = new Set<string>();
  const emptySha = createHash("sha256").digest("hex");

  let linesRead = 0;
  let entriesDecoded = 0;
  let auxEntriesApplied = 0;
  let malformedLinesSkipped = 0;
  let totalBytes = 0;

  let pendingSpine: BrokerJournalEntry[] = [];
  let pendingAux: BrokerJournalEntry[] = [];
  let sourceEntryCursor = 0;
  let lastCheckpointedSourceEntryIndex = resumedSourceEntryIndex;
  let batchStartEntryIndex = resumedCoreWatermark;

  const buildInProgressCheckpoint = (): string =>
    JSON.stringify({
      ...(existingCheckpoint?.raw ?? {}),
      version: 2,
      status: coreAlreadyComplete ? "complete" : "in_progress",
      auxMigrated: auxAlreadyComplete,
      generationId,
      fullBlocks: existingCheckpoint?.raw.fullBlocks ?? 0,
      fullBlocksChainSha256: existingCheckpoint?.raw.fullBlocksChainSha256 ?? emptySha,
      tailSha256: existingCheckpoint?.raw.tailSha256 ?? emptySha,
      byteOffset: totalBytes,
      sourceEntryIndex: sourceEntryCursor,
      entryIndex: batchStartEntryIndex,
      linesRead,
      malformedLinesSkipped,
      malformedEntriesSkipped: 0,
      updatedAt: Date.now(),
    });

  const flushBatch = (): void => {
    // 1. Apply pending aux entries first so any missing auxStore or SQLite failure
    //    aborts before advancing Spine state or the persisted source-entry checkpoint.
    if (pendingAux.length > 0) {
      if (!auxStore) {
        throw new Error(
          `Legacy journal contains ${pendingAux.length} auxiliary entries, but no auxStore was provided for migration.`,
        );
      }
      const auxBatch = pendingAux;
      pendingAux = [];
      auxStore.enableAuxMode();
      auxStore.runReplayTransaction(() => {
        for (const entry of auxBatch) {
          if (auxStore.applyMigratedAuxEntry(entry, migratedAuxKeys)) {
            auxEntriesApplied += 1;
          }
        }
      });
    }

    // 2. Apply pending core Spine entries and persist consumed sourceEntryIndex atomically.
    const shouldAdvanceCheckpoint = !coreAlreadyComplete && sourceEntryCursor > lastCheckpointedSourceEntryIndex;
    if (!coreAlreadyComplete && mirror && pendingSpine.length > 0) {
      const spineBatch = pendingSpine;
      pendingSpine = [];
      const batch = mirror.beginBatch({ idemPrefix, startEntryIndex: batchStartEntryIndex });
      let appendedInBatch = 0;
      for (const entry of spineBatch) {
        const effectiveEntry = protectExistingSpineRows
          ? filterCoreEntryOverExistingSpine(kernel, entry)
          : entry;
        if (!effectiveEntry) {
          continue;
        }
        batch.appendFrame([effectiveEntry]);
        appendedInBatch += 1;
      }
      if (appendedInBatch > 0) {
        const nextEntryIndex = batchStartEntryIndex + appendedInBatch;
        const progressJson = JSON.stringify({
          ...(existingCheckpoint?.raw ?? {}),
          version: 2,
          status: "in_progress",
          auxMigrated: auxAlreadyComplete,
          generationId,
          fullBlocks: existingCheckpoint?.raw.fullBlocks ?? 0,
          fullBlocksChainSha256: existingCheckpoint?.raw.fullBlocksChainSha256 ?? emptySha,
          tailSha256: existingCheckpoint?.raw.tailSha256 ?? emptySha,
          byteOffset: totalBytes,
          sourceEntryIndex: sourceEntryCursor,
          entryIndex: nextEntryIndex,
          linesRead,
          malformedLinesSkipped,
          malformedEntriesSkipped: 0,
          updatedAt: Date.now(),
        });
        mirror.commitBatch(batch, { journalSyncJson: progressJson });
        batchStartEntryIndex = nextEntryIndex;
        lastCheckpointedSourceEntryIndex = sourceEntryCursor;
      } else if (shouldAdvanceCheckpoint) {
        kernel.writer.commitBatch([], { journalSyncJson: buildInProgressCheckpoint() });
        lastCheckpointedSourceEntryIndex = sourceEntryCursor;
      }
    } else {
      pendingSpine = [];
      if (shouldAdvanceCheckpoint) {
        kernel.writer.commitBatch([], { journalSyncJson: buildInProgressCheckpoint() });
        lastCheckpointedSourceEntryIndex = sourceEntryCursor;
      }
    }
  };

  const processDecodedLine = (rawLine: string): void => {
    linesRead += 1;
    let entries: BrokerJournalEntry[];
    try {
      entries = decodeLegacyJournalLine(rawLine);
    } catch (error) {
      // Only genuinely malformed/truncated JSONL syntax lines are skipped;
      // frame limit or unsupported format errors fail closed.
      if (error instanceof SyntaxError) {
        malformedLinesSkipped += 1;
        return;
      }
      throw error;
    }

    for (const entry of entries) {
      entriesDecoded += 1;
      const entrySourceIdx = sourceEntryCursor;
      sourceEntryCursor += 1;
      if (entrySourceIdx < resumedSourceEntryIndex) {
        continue;
      }
      if (isAuxBrokerEntry(entry)) {
        if (!auxAlreadyComplete) {
          pendingAux.push(entry);
        }
      } else if (!coreAlreadyComplete) {
        pendingSpine.push(entry);
      }
    }

    if (pendingSpine.length >= FLUSH_BATCH_ENTRIES || pendingAux.length >= FLUSH_BATCH_ENTRIES) {
      flushBatch();
    }
  };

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
        processDecodedLine(rawLine);
      }
      carry = cursor < buf.length ? Buffer.from(buf.subarray(cursor)) : Buffer.alloc(0);
    }
    if (carry.length > 0) {
      const trailing = carry.toString("utf8").trim();
      if (trailing) {
        processDecodedLine(trailing);
      }
    }
    flushBatch();
  } finally {
    closeSync(opened.fd);
  }

  const completeCheckpoint = JSON.stringify({
    ...(existingCheckpoint?.raw ?? {}),
    version: 2,
    status: "complete",
    auxMigrated: true,
    generationId,
    fullBlocks: existingCheckpoint?.raw.fullBlocks ?? 0,
    fullBlocksChainSha256: existingCheckpoint?.raw.fullBlocksChainSha256 ?? emptySha,
    tailSha256: existingCheckpoint?.raw.tailSha256 ?? emptySha,
    byteOffset: totalBytes,
    sourceEntryIndex: sourceEntryCursor,
    entryIndex: coreAlreadyComplete ? (existingCheckpoint?.raw.entryIndex ?? 0) : batchStartEntryIndex,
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
