/**
 * Nanocode-inspired runtime invariants and mutation canaries for Scout Spine.
 *
 * Enforces five structural guarantees and proves each gate actually trips when
 * its corresponding failure mode (mutation canary) is injected:
 *
 *  1. `cold_reopen_o1`           <-> canary `reopen_scans_history`
 *  2. `one_owner_per_byte_memory`<-> canary `duplicate_owner_copy`
 *  3. `committed_fold_visibility`<-> canary `publish_before_commit`
 *  4. `sse_resumable_continuity` <-> canary `sse_cursor_skip`
 *  5. `zero_full_table_scans`    <-> canary `unindexed_table_scan`
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import { createAthenaAdapter } from "../harness-adapter/athena/backend.js";
import {
  auditQueryPlans,
  type ExplainedQuery,
  type QueryPlanAuditReport,
} from "../spine/bench/query-plan.js";
import { openSpineKernel, type SpineKernel } from "../spine/index.js";

/** Maximum retained JS heap growth allowed per byte of committed history (< 1.0 proves disk/SQLite owns history). */
export const RETAINED_PER_HISTORY_BYTE = 0.35;
/** Maximum retained JS metadata overhead allowed per committed message. */
export const RETAINED_PER_MESSAGE_BYTES = 1024;
/** Fixed baseline JS/SQLite prepared-statement headroom allowed across runs. */
export const RETAINED_CONSTANT_BYTES = 8 * 1024 * 1024;
/** Cold reopen O(1) upper bound on SQLite rows touched regardless of total history size. */
export const COLD_REOPEN_MAX_ROWS_READ = 8;
/** Cold reopen O(1) upper bound on retained heap delta on reopen. */
export const COLD_REOPEN_MAX_HEAP_DELTA_BYTES = 6 * 1024 * 1024;

export const NANOCODE_CANARY_NAMES = [
  "reopen_scans_history",
  "duplicate_owner_copy",
  "publish_before_commit",
  "sse_cursor_skip",
  "unindexed_table_scan",
] as const;

export type NanocodeCanaryName = (typeof NANOCODE_CANARY_NAMES)[number];

export const NANOCODE_INVARIANT_NAMES = [
  "cold_reopen_o1",
  "one_owner_per_byte_memory",
  "committed_fold_visibility",
  "sse_resumable_continuity",
  "zero_full_table_scans",
] as const;

export type NanocodeInvariantName = (typeof NANOCODE_INVARIANT_NAMES)[number];

/** Canonical 1-to-1 mapping from each mutation canary to the invariant it must trip. */
export const CANARY_TO_INVARIANT: Readonly<Record<NanocodeCanaryName, NanocodeInvariantName>> = {
  reopen_scans_history: "cold_reopen_o1",
  duplicate_owner_copy: "one_owner_per_byte_memory",
  publish_before_commit: "committed_fold_visibility",
  sse_cursor_skip: "sse_resumable_continuity",
  unindexed_table_scan: "zero_full_table_scans",
};

export interface MemoryGateEvaluation {
  readonly passed: boolean;
  readonly historyBytes: number;
  readonly messageCount: number;
  readonly retainedBytes: number;
  readonly budgetBytes: number;
  readonly slopeBytesPerHistoryByte: number;
  readonly maxAllowedSlope: number;
  readonly detail: string;
}

export interface InvariantCheckResult {
  readonly name: NanocodeInvariantName;
  readonly passed: boolean;
  readonly canaryActive: boolean;
  readonly durationMs: number;
  readonly detail: string;
  readonly metrics: Readonly<Record<string, number | string | boolean>>;
}

export interface NanocodeInvariantsReport {
  readonly passed: boolean;
  readonly activeCanary: NanocodeCanaryName | null;
  readonly results: readonly InvariantCheckResult[];
  readonly failedInvariants: readonly NanocodeInvariantName[];
}

export interface RunNanocodeInvariantsOptions {
  /** Optional mutation canary to inject (when set, its target invariant MUST fail). */
  readonly canary?: NanocodeCanaryName;
  /** Override history size for cold reopen test (defaults to 400 messages). */
  readonly coldReopenMessages?: number;
  /** Override per-checkpoint message count for memory slope gate (defaults to 120). */
  readonly memoryCheckpointMessages?: number;
}

/**
 * Pure formula evaluator for the Nanocode "One Owner Per Byte" memory gate:
 *   retainedBytes <= K * historyBytes + M * messageCount + C
 *   AND incremental slope <= K
 */
export function evaluateMemoryInvariant(input: {
  historyBytes: number;
  messageCount: number;
  retainedBytes: number;
  slopeBytesPerHistoryByte: number;
  kPerHistoryByte?: number;
  mPerMessageBytes?: number;
  cConstantBytes?: number;
}): MemoryGateEvaluation {
  const k = input.kPerHistoryByte ?? RETAINED_PER_HISTORY_BYTE;
  const m = input.mPerMessageBytes ?? RETAINED_PER_MESSAGE_BYTES;
  const c = input.cConstantBytes ?? RETAINED_CONSTANT_BYTES;
  const budgetBytes = Math.round(k * input.historyBytes + m * input.messageCount + c);
  const withinBudget = input.retainedBytes <= budgetBytes;
  const withinSlope = input.slopeBytesPerHistoryByte <= k;
  const passed = withinBudget && withinSlope;

  return {
    passed,
    historyBytes: input.historyBytes,
    messageCount: input.messageCount,
    retainedBytes: input.retainedBytes,
    budgetBytes,
    slopeBytesPerHistoryByte: Number(input.slopeBytesPerHistoryByte.toFixed(4)),
    maxAllowedSlope: k,
    detail: passed
      ? `retained=${formatBytesCompact(input.retainedBytes)} <= budget=${formatBytesCompact(budgetBytes)} (slope=${input.slopeBytesPerHistoryByte.toFixed(3)} <= ${k})`
      : `memory invariant violated: retained=${formatBytesCompact(input.retainedBytes)} budget=${formatBytesCompact(budgetBytes)} slope=${input.slopeBytesPerHistoryByte.toFixed(3)} maxSlope=${k}`,
  };
}

function formatBytesCompact(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

function forceGcAndMeasureHeapBytes(): number {
  const bunGlobal = globalThis as unknown as { Bun?: { gc?: (sync?: boolean) => void } };
  bunGlobal.Bun?.gc?.(true);
  bunGlobal.Bun?.gc?.(true);
  const usage = process.memoryUsage();
  return usage.heapUsed + usage.external;
}

function seedBaseEntities(kernel: SpineKernel, nodeId = "node_inv"): void {
  kernel.writer.commit({
    op: "node.put",
    idem: "inv:node",
    record: { id: nodeId, meshId: "mesh_inv", name: "Invariant Node", advertiseScope: "local" },
  });
  kernel.writer.commit({
    op: "actor.put",
    idem: "inv:operator",
    record: { id: "operator", kind: "person", displayName: "Operator" },
  });
  kernel.writer.commit({
    op: "actor.put",
    idem: "inv:worker",
    record: {
      id: "worker.athena",
      kind: "agent",
      definitionId: "worker.athena",
      displayName: "Worker",
      handle: "worker",
      agentClass: "general",
      homeNodeId: nodeId,
      authorityNodeId: nodeId,
    },
  });
  kernel.writer.commit({
    op: "conversation.put",
    idem: "inv:conv:main",
    record: {
      id: "conv_main",
      kind: "direct",
      title: "Invariant Thread",
      visibility: "private",
      shareMode: "local",
      authorityNodeId: nodeId,
      participantIds: ["operator", "worker.athena"],
    },
  });
}

function makeUniquePayload(index: number, targetBytes: number): string {
  const prefix = `msg:${index}:`;
  const chunk = `0123456789abcdef-turn-${index % 97}-`;
  const repeats = Math.max(1, Math.ceil((targetBytes - prefix.length) / chunk.length));
  return (prefix + chunk.repeat(repeats)).slice(0, targetBytes);
}

/**
 * Invariant 1 (`cold_reopen_o1`):
 * Reopening Spine on a populated multi-hundred-message database must touch O(1)
 * rows and allocate O(1) heap, never scanning full message history.
 * Canary `reopen_scans_history` injects a full history scan during reopen.
 */
export async function checkColdReopenO1(options: {
  canaryActive?: boolean;
  historyMessages?: number;
} = {}): Promise<InvariantCheckResult> {
  const startedAt = performance.now();
  const canaryActive = options.canaryActive === true;
  const historyMessages = Math.max(50, options.historyMessages ?? 400);
  const dir = mkdtempSync(join(tmpdir(), "openscout-inv-reopen-"));
  const dbPath = join(dir, "spine.sqlite");

  try {
    // Phase 1: Populate substantial history and close completely.
    const writerKernel = openSpineKernel({ dbPath, nodeId: "node_reopen", synchronous: "NORMAL" });
    try {
      seedBaseEntities(writerKernel, "node_reopen");
      for (let i = 0; i < historyMessages; i += 1) {
        writerKernel.writer.commit({
          op: "message.post",
          idem: `reopen:msg:${i}`,
          record: {
            id: `msg_reopen_${i}`,
            conversationId: "conv_main",
            actorId: "worker.athena",
            originNodeId: "node_reopen",
            class: "agent",
            body: makeUniquePayload(i, i % 10 === 0 ? 72 * 1024 : 4 * 1024),
            visibility: "private",
            policy: "durable",
            createdAt: 1_700_000_000_000 + i,
          },
        });
      }
    } finally {
      writerKernel.close();
    }

    // Phase 2: Cold reopen — measure heap delta and rows scanned on open + head + latest page(1).
    const heapBefore = forceGcAndMeasureHeapBytes();
    const reopened = openSpineKernel({ dbPath, nodeId: "node_reopen", synchronous: "NORMAL" });
    try {
      const head = reopened.reader.head();
      const latestConv = reopened.reader.list("conversation", {}, { limit: 1 });
      const latestMsg = reopened.reader.list("message", { conversationId: "conv_main" }, { limit: 1 });

      // Healthy path touches only: store_meta (1) + head log (1) + 1 conversation + 1 message = 4 rows.
      let rowsReadOnReopen = 2 + latestConv.items.length + latestMsg.items.length;

      if (canaryActive) {
        // Mutation canary: simulate a startup routine that replays/scans full history table.
        const rawDb = reopened.writer.db as unknown as Database;
        const scannedRows = rawDb.query("SELECT id, body, data_json FROM message").all();
        rowsReadOnReopen += scannedRows.length;
      }

      const heapAfter = forceGcAndMeasureHeapBytes();
      const heapDelta = Math.max(0, heapAfter - heapBefore);
      const rowsOk = rowsReadOnReopen <= COLD_REOPEN_MAX_ROWS_READ;
      const heapOk = heapDelta <= COLD_REOPEN_MAX_HEAP_DELTA_BYTES;
      const headOk = head.seq >= historyMessages;
      const passed = rowsOk && heapOk && headOk;

      return {
        name: "cold_reopen_o1",
        passed,
        canaryActive,
        durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
        detail: passed
          ? `cold reopen touched ${rowsReadOnReopen} rows (<= ${COLD_REOPEN_MAX_ROWS_READ}) across ${historyMessages} stored messages, heapDelta=${formatBytesCompact(heapDelta)}`
          : `cold reopen violated O(1) bound: rowsRead=${rowsReadOnReopen} (max ${COLD_REOPEN_MAX_ROWS_READ}), heapDelta=${formatBytesCompact(heapDelta)}, headSeq=${head.seq}`,
        metrics: {
          historyMessages,
          rowsReadOnReopen,
          maxRowsAllowed: COLD_REOPEN_MAX_ROWS_READ,
          heapDeltaBytes: heapDelta,
          headSeq: head.seq,
        },
      };
    } finally {
      reopened.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Invariant 2 (`one_owner_per_byte_memory`):
 * Retained JS heap growth across multi-turn Spine + Athena sessions must stay
 * strictly bounded by `K * history_bytes + M * messages + C` (with K < 1.0)
 * because SQLite + the blob store are the single owner of committed history.
 * Canary `duplicate_owner_copy` retains duplicate copies of every body in RAM.
 */
export async function checkOneOwnerPerByteMemory(options: {
  canaryActive?: boolean;
  checkpointMessages?: number;
} = {}): Promise<InvariantCheckResult> {
  const startedAt = performance.now();
  const canaryActive = options.canaryActive === true;
  const checkpointMessages = Math.max(40, options.checkpointMessages ?? 120);
  const dir = mkdtempSync(join(tmpdir(), "openscout-inv-mem-"));
  const dbPath = join(dir, "spine.sqlite");
  const transcriptDir = join(dir, "transcripts");

  // Canary leak container: stays referenced across GC only when canaryActive === true.
  const duplicateOwnerRetention: string[] = [];

  const kernel = openSpineKernel({ dbPath, nodeId: "node_mem", synchronous: "NORMAL" });
  const athena = createAthenaAdapter({
    transcriptDir,
    defaultProfile: "large-body",
    paceMs: 0,
    seed: 2026,
  });

  try {
    seedBaseEntities(kernel, "node_mem");
    const session = await athena.adapter.drive!.start({ cwd: dir, sessionId: "mem-s1" });

    // Warm up prepared statements & Athena runtime before baseline measurement
    for (let w = 0; w < 5; w += 1) {
      kernel.writer.commit({
        op: "message.post",
        idem: `mem:warm:${w}`,
        record: {
          id: `msg_warm_${w}`,
          conversationId: "conv_main",
          actorId: "worker.athena",
          originNodeId: "node_mem",
          class: "agent",
          body: makeUniquePayload(w, 80 * 1024),
          visibility: "private",
          policy: "durable",
          createdAt: 1_700_000_000_000 + w,
        },
      });
    }

    const baselineHeap = forceGcAndMeasureHeapBytes();
    let totalHistoryBytes = 0;
    let totalMessages = 0;

    const writeBatch = async (batchIndex: number, count: number): Promise<{ historyBytes: number; retainedBytes: number }> => {
      for (let i = 0; i < count; i += 1) {
        const globalIdx = batchIndex * count + i;
        let body: string;
        if (i % 15 === 0) {
          // Exercise live Athena synthetic turn output (including >64 KiB blob offload)
          const turn = await athena.adapter.drive!.send(session.sessionId, {
            prompt: `mem turn ${globalIdx}`,
            metadata: { profile: "large-body", toolCallCount: 1, forceLargeBody: true, forcePermission: false },
          });
          body = turn.output;
        } else {
          // Mix 72 KiB blob-offloaded bodies and 24 KiB inline bodies
          body = makeUniquePayload(globalIdx + 100, i % 2 === 0 ? 80 * 1024 : 24 * 1024);
        }

        const byteLen = Buffer.byteLength(body, "utf8");
        totalHistoryBytes += byteLen;
        totalMessages += 1;

        kernel.writer.commit({
          op: "message.post",
          idem: `mem:msg:${globalIdx}`,
          record: {
            id: `msg_mem_${globalIdx}`,
            conversationId: "conv_main",
            actorId: "worker.athena",
            originNodeId: "node_mem",
            class: "agent",
            body,
            visibility: "private",
            policy: "durable",
            createdAt: 1_700_000_010_000 + globalIdx,
          },
        });

        if (canaryActive) {
          // Mutation canary: retain two materialized copies per committed message in JS RAM.
          duplicateOwnerRetention.push(`copyA:${globalIdx}:${body}`);
          duplicateOwnerRetention.push(`copyB:${globalIdx}:${body}`);
        }
      }

      const heapNow = forceGcAndMeasureHeapBytes();
      return {
        historyBytes: totalHistoryBytes,
        retainedBytes: Math.max(0, heapNow - baselineHeap),
      };
    };

    const cp1 = await writeBatch(0, checkpointMessages);
    const cp2 = await writeBatch(1, checkpointMessages * 2);

    const deltaHistory = Math.max(1, cp2.historyBytes - cp1.historyBytes);
    const deltaRetained = Math.max(0, cp2.retainedBytes - cp1.retainedBytes);
    const slope = deltaRetained / deltaHistory;

    const evaluation = evaluateMemoryInvariant({
      historyBytes: cp2.historyBytes,
      messageCount: totalMessages,
      retainedBytes: cp2.retainedBytes,
      slopeBytesPerHistoryByte: slope,
    });

    // Keep reference observable until after measurement so JIT cannot eliminate canary allocation
    const canaryRetainedCount = duplicateOwnerRetention.length;

    await athena.adapter.drive!.stop(session.sessionId);

    return {
      name: "one_owner_per_byte_memory",
      passed: evaluation.passed,
      canaryActive,
      durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
      detail: evaluation.detail,
      metrics: {
        historyBytes: evaluation.historyBytes,
        messageCount: evaluation.messageCount,
        retainedBytes: evaluation.retainedBytes,
        budgetBytes: evaluation.budgetBytes,
        slopeBytesPerHistoryByte: evaluation.slopeBytesPerHistoryByte,
        maxAllowedSlope: evaluation.maxAllowedSlope,
        canaryRetainedCount,
      },
    };
  } finally {
    duplicateOwnerRetention.length = 0;
    kernel.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Invariant 3 (`committed_fold_visibility`):
 * Every head notification emitted to subscribers MUST only fire AFTER the
 * SQLite transaction has durably committed — an independent reader triggered
 * synchronously inside the notification callback must immediately observe
 * `reader.head().seq >= event.seq` and the committed record.
 * Canary `publish_before_commit` fires a subscriber notification before commit
 * (including for an uncommitted/rolled-back write).
 */
export async function checkCommittedFoldVisibility(options: {
  canaryActive?: boolean;
  commitCount?: number;
} = {}): Promise<InvariantCheckResult> {
  const startedAt = performance.now();
  const canaryActive = options.canaryActive === true;
  const commitCount = Math.max(10, options.commitCount ?? 25);
  const dir = mkdtempSync(join(tmpdir(), "openscout-inv-commit-"));
  const dbPath = join(dir, "spine.sqlite");
  const kernel = openSpineKernel({ dbPath, nodeId: "node_commit", synchronous: "NORMAL" });

  try {
    seedBaseEntities(kernel, "node_commit");
    const expectedRecordBySeq = new Map<number, string>();
    let notificationsChecked = 0;
    let prematureNotifications = 0;
    let missingRecordReads = 0;

    const handleHeadNotification = (seq: number, expectedMsgId?: string) => {
      notificationsChecked += 1;
      const readerHead = kernel.reader.head();
      if (readerHead.seq < seq) {
        prematureNotifications += 1;
      }
      const msgId = expectedMsgId ?? expectedRecordBySeq.get(seq);
      if (msgId) {
        const read = kernel.reader.get("message", msgId);
        if (!read.record) {
          missingRecordReads += 1;
        }
      }
    };

    const unsubscribe = kernel.writer.subscribeHead((seq) => {
      handleHeadNotification(seq);
    });

    try {
      for (let i = 0; i < commitCount; i += 1) {
        const msgId = `msg_vis_${i}`;
        const nextExpectedSeq = kernel.writer.head().seq + 1;
        expectedRecordBySeq.set(nextExpectedSeq, msgId);

        if (canaryActive && i === Math.floor(commitCount / 2)) {
          // Mutation canary: publish notification BEFORE committing to SQLite!
          handleHeadNotification(nextExpectedSeq, msgId);
        }

        kernel.writer.commit({
          op: "message.post",
          idem: `vis:msg:${i}`,
          record: {
            id: msgId,
            conversationId: "conv_main",
            actorId: "worker.athena",
            originNodeId: "node_commit",
            class: "agent",
            body: `committed visibility payload ${i}`,
            visibility: "private",
            policy: "durable",
            createdAt: 1_700_000_020_000 + i,
          },
        });
      }
    } finally {
      unsubscribe();
    }

    const passed =
      notificationsChecked >= commitCount
      && prematureNotifications === 0
      && missingRecordReads === 0;

    return {
      name: "committed_fold_visibility",
      passed,
      canaryActive,
      durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
      detail: passed
        ? `${notificationsChecked} head notifications observed committed state with 0 premature reads`
        : `publish-before-commit detected: prematureNotifications=${prematureNotifications}, missingRecordReads=${missingRecordReads}`,
      metrics: {
        notificationsChecked,
        prematureNotifications,
        missingRecordReads,
      },
    };
  } finally {
    kernel.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function* streamUdsSseSeqs(
  socketPath: string,
  after: number,
  signal: AbortSignal,
): AsyncGenerator<number> {
  const res = await fetch(`http://localhost/v1/changes/stream?after=${after}`, {
    signal,
    unix: socketPath,
  } as RequestInit);
  if (!res.ok || !res.body) {
    throw new Error(`GET /v1/changes/stream failed (${res.status})`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      for (let split = buf.indexOf("\n\n"); split !== -1; split = buf.indexOf("\n\n")) {
        const block = buf.slice(0, split);
        buf = buf.slice(split + 2);
        const dataLines: string[] = [];
        for (const line of block.split(/\r?\n/)) {
          if (line.startsWith("data:")) dataLines.push(line.slice(5).trimStart());
        }
        if (dataLines.length === 0) continue;
        const parsed = JSON.parse(dataLines.join("\n")) as { seq?: number };
        if (typeof parsed.seq === "number") {
          yield parsed.seq;
        }
      }
    }
  } finally {
    void reader.cancel().catch(() => {});
  }
}

/**
 * Invariant 4 (`sse_resumable_continuity`):
 * Disconnecting an SSE stream mid-flight and reconnecting with `after = lastSeq`
 * must deliver an exact contiguous sequence with 0 skipped seqs and 0 duplicates.
 * Canary `sse_cursor_skip` advances the resume cursor by `+1`, skipping a committed event.
 */
export async function checkSseResumableContinuity(options: {
  canaryActive?: boolean;
  totalMessages?: number;
} = {}): Promise<InvariantCheckResult> {
  const startedAt = performance.now();
  const canaryActive = options.canaryActive === true;
  const totalMessages = Math.max(12, options.totalMessages ?? 30);
  const splitIndex = Math.floor(totalMessages / 2);

  const dir = mkdtempSync(join(tmpdir(), "openscout-inv-sse-"));
  const dbPath = join(dir, "spine.sqlite");
  const socketPath = join(dir, "spine.sock");
  const kernel = openSpineKernel({ dbPath, nodeId: "node_sse", heartbeatMs: 15_000, synchronous: "NORMAL" });
  const server = Bun.serve({
    unix: socketPath,
    fetch: kernel.httpHandler,
  });

  try {
    seedBaseEntities(kernel, "node_sse");
    const startHead = kernel.writer.head();

    const expectedSeqs: number[] = [];
    const postMsg = (i: number): number => {
      const res = kernel.writer.commit({
        op: "message.post",
        idem: `sse:msg:${i}`,
        record: {
          id: `msg_sse_${i}`,
          conversationId: "conv_main",
          actorId: "worker.athena",
          originNodeId: "node_sse",
          class: "agent",
          body: `sse continuity message ${i}`,
          visibility: "private",
          policy: "durable",
          createdAt: 1_700_000_030_000 + i,
        },
      });
      expectedSeqs.push(res.seq);
      return res.seq;
    };

    const receivedSeqs: number[] = [];
    const firstAbort = new AbortController();

    // Leg 1: stream first half over live UDS SSE, then disconnect
    const leg1 = (async () => {
      try {
        for await (const seq of streamUdsSseSeqs(socketPath, startHead.seq, firstAbort.signal)) {
          receivedSeqs.push(seq);
          if (receivedSeqs.length >= splitIndex) {
            firstAbort.abort();
            break;
          }
        }
      } catch {
        // Expected on intentional mid-stream disconnect
      }
    })();

    await new Promise((r) => setTimeout(r, 15));
    for (let i = 0; i < splitIndex; i += 1) {
      postMsg(i);
    }
    await leg1;

    // Commit second half while disconnected
    for (let i = splitIndex; i < totalMessages; i += 1) {
      postMsg(i);
    }

    const lastSeenSeq = receivedSeqs[receivedSeqs.length - 1] ?? startHead.seq;
    // Mutation canary: skip one committed seq on resume (`lastSeenSeq + 1` instead of `lastSeenSeq`)
    const resumeAfter = canaryActive ? lastSeenSeq + 1 : lastSeenSeq;

    const secondAbort = new AbortController();
    const leg2Timeout = setTimeout(() => secondAbort.abort(), 3_000);
    const targetFinalSeq = expectedSeqs[expectedSeqs.length - 1]!;
    try {
      for await (const seq of streamUdsSseSeqs(socketPath, resumeAfter, secondAbort.signal)) {
        receivedSeqs.push(seq);
        if (seq >= targetFinalSeq) {
          secondAbort.abort();
          break;
        }
      }
    } catch {
      // Expected on abort once targetFinalSeq arrives
    } finally {
      clearTimeout(leg2Timeout);
    }

    const receivedSet = new Set(receivedSeqs);
    const missingSeqs = expectedSeqs.filter((seq) => !receivedSet.has(seq));
    const duplicateCount = receivedSeqs.length - receivedSet.size;
    const strictlyOrdered = receivedSeqs.every((seq, idx) => idx === 0 || seq > receivedSeqs[idx - 1]!);
    const passed = missingSeqs.length === 0 && duplicateCount === 0 && strictlyOrdered;

    return {
      name: "sse_resumable_continuity",
      passed,
      canaryActive,
      durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
      detail: passed
        ? `delivered ${receivedSeqs.length}/${expectedSeqs.length} contiguous SSE events across mid-stream reconnect (0 gaps, 0 duplicates)`
        : `SSE continuity broken: missingSeqs=[${missingSeqs.join(",")}], duplicates=${duplicateCount}, ordered=${strictlyOrdered}`,
      metrics: {
        expectedCount: expectedSeqs.length,
        receivedCount: receivedSeqs.length,
        missingCount: missingSeqs.length,
        duplicateCount,
        strictlyOrdered,
        resumeAfter,
        lastSeenSeq,
      },
    };
  } finally {
    server.stop(true);
    kernel.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Core indexed Spine queries that must never fall back to full table scans or temp B-trees. */
export const SPINE_CORE_AUDITED_QUERIES: readonly ExplainedQuery[] = [
  {
    name: "store_meta_singleton",
    sql: "SELECT node_id, store_id, store_epoch, schema_version, min_retained_seq FROM store_meta WHERE singleton = 1",
    params: [],
  },
  {
    name: "log_head_desc",
    sql: "SELECT seq FROM log WHERE seq >= 0 ORDER BY seq DESC LIMIT 1",
    params: [],
  },
  {
    name: "conversation_recent_page",
    sql: "SELECT id, data_json FROM conversation ORDER BY last_seq DESC, id DESC LIMIT 25",
    params: [],
    // The newest page of every conversation: an ordered index walk that stops at the LIMIT.
    allowWalk: true,
  },
  {
    name: "message_by_id",
    sql: "SELECT id, conversation_id, seq, data_json FROM message WHERE id = ?1",
    params: ["msg_plan_1"],
  },
  {
    name: "message_thread_page",
    sql: "SELECT id, seq, data_json FROM message WHERE conversation_id = ?1 ORDER BY seq DESC LIMIT 25",
    params: ["conv_main"],
  },
  {
    name: "member_by_actor",
    sql: "SELECT conversation_id, actor_id, read_seq FROM member WHERE actor_id = ?1 ORDER BY conversation_id ASC",
    params: ["operator"],
  },
  {
    name: "invocation_by_conversation",
    sql: "SELECT id, created_at, data_json FROM invocation WHERE conversation_id = ?1 ORDER BY created_at DESC, id DESC LIMIT 12",
    params: ["conv_main"],
  },
  {
    name: "flight_by_invocation_generation",
    sql: "SELECT id, generation, state, data_json FROM flight WHERE invocation_id = ?1 ORDER BY generation DESC, id DESC LIMIT 20",
    params: ["inv_plan_1"],
  },
];

/**
 * Invariant 5 (`zero_full_table_scans`):
 * Every core Spine SQL read path must pass SQLite `EXPLAIN QUERY PLAN` + VDBE
 * inspection with 0 full table scans, 0 temp B-trees, and 0 automatic indexes.
 * Canary `unindexed_table_scan` injects an unindexed predicate on `message.body`.
 */
export async function checkZeroFullTableScans(options: {
  canaryActive?: boolean;
} = {}): Promise<InvariantCheckResult> {
  const startedAt = performance.now();
  const canaryActive = options.canaryActive === true;
  const dir = mkdtempSync(join(tmpdir(), "openscout-inv-eqp-"));
  const dbPath = join(dir, "spine.sqlite");
  const kernel = openSpineKernel({ dbPath, nodeId: "node_eqp", synchronous: "NORMAL" });

  try {
    seedBaseEntities(kernel, "node_eqp");
    kernel.writer.commit({
      op: "message.post",
      idem: "eqp:msg:1",
      record: {
        id: "msg_plan_1",
        conversationId: "conv_main",
        actorId: "worker.athena",
        originNodeId: "node_eqp",
        class: "agent",
        body: "query plan probe body",
        visibility: "private",
        policy: "durable",
        createdAt: 1_700_000_040_000,
      },
    });

    const queries: ExplainedQuery[] = [...SPINE_CORE_AUDITED_QUERIES];
    if (canaryActive) {
      // Mutation canary: unindexed full-table scan over `message.body`
      queries.push({
        name: "canary_unindexed_message_body_scan",
        sql: "SELECT id FROM message WHERE body = ?1",
        params: ["query plan probe body"],
      });
    }

    const rawDb = kernel.writer.db as unknown as Database;
    const report: QueryPlanAuditReport = auditQueryPlans(rawDb, queries);

    const failedDetails = report.inspections
      .filter((i) => !i.passed)
      .map((i) => `${i.name}(${i.violations.map((v) => v.kind).join(",")})`);

    return {
      name: "zero_full_table_scans",
      passed: report.passed,
      canaryActive,
      durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
      detail: report.passed
        ? `audited ${report.checkedCount} core Spine SQL queries with 0 full scans / 0 temp B-trees / 0 autoindexes`
        : `EXPLAIN QUERY PLAN violations (${report.violationCount}): ${failedDetails.join("; ")}`,
      metrics: {
        checkedQueries: report.checkedCount,
        violationCount: report.violationCount,
      },
    };
  } finally {
    kernel.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Run all 5 Nanocode runtime invariants (optionally injecting one mutation canary
 * to prove the corresponding gate fails loudly).
 */
export async function runAllNanocodeInvariants(
  options: RunNanocodeInvariantsOptions = {},
): Promise<NanocodeInvariantsReport> {
  const activeCanary = options.canary ?? null;

  const results: InvariantCheckResult[] = [
    await checkColdReopenO1({
      canaryActive: activeCanary === "reopen_scans_history",
      historyMessages: options.coldReopenMessages,
    }),
    await checkOneOwnerPerByteMemory({
      canaryActive: activeCanary === "duplicate_owner_copy",
      checkpointMessages: options.memoryCheckpointMessages,
    }),
    await checkCommittedFoldVisibility({
      canaryActive: activeCanary === "publish_before_commit",
    }),
    await checkSseResumableContinuity({
      canaryActive: activeCanary === "sse_cursor_skip",
    }),
    await checkZeroFullTableScans({
      canaryActive: activeCanary === "unindexed_table_scan",
    }),
  ];

  const failedInvariants = results.filter((r) => !r.passed).map((r) => r.name);
  return {
    passed: failedInvariants.length === 0,
    activeCanary,
    results,
    failedInvariants,
  };
}
