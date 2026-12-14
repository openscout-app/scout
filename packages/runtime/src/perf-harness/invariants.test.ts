import { describe, expect, test } from "bun:test";
import {
  CANARY_TO_INVARIANT,
  checkColdReopenO1,
  checkCommittedFoldVisibility,
  checkOneOwnerPerByteMemory,
  checkSseResumableContinuity,
  checkZeroFullTableScans,
  evaluateMemoryInvariant,
  NANOCODE_CANARY_NAMES,
  NANOCODE_INVARIANT_NAMES,
  RETAINED_CONSTANT_BYTES,
  RETAINED_PER_HISTORY_BYTE,
  RETAINED_PER_MESSAGE_BYTES,
  runAllNanocodeInvariants,
  type NanocodeCanaryName,
} from "./invariants.js";

describe("Nanocode invariants + One Owner Per Byte memory gate + 5 mutation canaries", () => {
  test("evaluateMemoryInvariant enforces K * history_bytes + M * messages + C and bounded slope", () => {
    const ok = evaluateMemoryInvariant({
      historyBytes: 20 * 1024 * 1024,
      messageCount: 300,
      retainedBytes: 2 * 1024 * 1024,
      slopeBytesPerHistoryByte: 0.04,
    });
    expect(ok.passed).toBe(true);
    expect(ok.budgetBytes).toBe(
      Math.round(
        RETAINED_PER_HISTORY_BYTE * 20 * 1024 * 1024
        + RETAINED_PER_MESSAGE_BYTES * 300
        + RETAINED_CONSTANT_BYTES,
      ),
    );

    const overSlope = evaluateMemoryInvariant({
      historyBytes: 10 * 1024 * 1024,
      messageCount: 100,
      retainedBytes: 4 * 1024 * 1024,
      slopeBytesPerHistoryByte: RETAINED_PER_HISTORY_BYTE + 0.15,
    });
    expect(overSlope.passed).toBe(false);

    const overBudget = evaluateMemoryInvariant({
      historyBytes: 10 * 1024 * 1024,
      messageCount: 100,
      retainedBytes: 30 * 1024 * 1024,
      slopeBytesPerHistoryByte: 0.1,
    });
    expect(overBudget.passed).toBe(false);
  });

  test("all 5 invariants PASS cleanly when healthy (zero canaries active)", async () => {
    const report = await runAllNanocodeInvariants({
      coldReopenMessages: 300,
      memoryCheckpointMessages: 100,
    });

    expect(report.activeCanary).toBeNull();
    expect(report.results.map((r) => r.name)).toEqual([...NANOCODE_INVARIANT_NAMES]);
    expect(report.failedInvariants).toEqual([]);
    expect(report.passed).toBe(true);

    for (const item of report.results) {
      expect(item.passed).toBe(true);
      expect(item.canaryActive).toBe(false);
    }
  });

  test("canary 1/5: reopen_scans_history trips cold_reopen_o1 loudly", async () => {
    const result = await checkColdReopenO1({ canaryActive: true, historyMessages: 250 });
    expect(result.name).toBe(CANARY_TO_INVARIANT.reopen_scans_history);
    expect(result.canaryActive).toBe(true);
    expect(result.passed).toBe(false);
    expect(Number(result.metrics.rowsReadOnReopen)).toBeGreaterThanOrEqual(250);
  });

  test("canary 2/5: duplicate_owner_copy trips one_owner_per_byte_memory loudly", async () => {
    const result = await checkOneOwnerPerByteMemory({ canaryActive: true, checkpointMessages: 100 });
    expect(result.name).toBe(CANARY_TO_INVARIANT.duplicate_owner_copy);
    expect(result.canaryActive).toBe(true);
    expect(result.passed).toBe(false);
    expect(Number(result.metrics.slopeBytesPerHistoryByte)).toBeGreaterThan(RETAINED_PER_HISTORY_BYTE);
  });

  test("canary 3/5: publish_before_commit trips committed_fold_visibility loudly", async () => {
    const result = await checkCommittedFoldVisibility({ canaryActive: true, commitCount: 20 });
    expect(result.name).toBe(CANARY_TO_INVARIANT.publish_before_commit);
    expect(result.canaryActive).toBe(true);
    expect(result.passed).toBe(false);
    expect(Number(result.metrics.prematureNotifications)).toBeGreaterThan(0);
    expect(Number(result.metrics.missingRecordReads)).toBeGreaterThan(0);
  });

  test("canary 4/5: sse_cursor_skip trips sse_resumable_continuity loudly", async () => {
    const result = await checkSseResumableContinuity({ canaryActive: true, totalMessages: 24 });
    expect(result.name).toBe(CANARY_TO_INVARIANT.sse_cursor_skip);
    expect(result.canaryActive).toBe(true);
    expect(result.passed).toBe(false);
    expect(Number(result.metrics.missingCount)).toBe(1);
  });

  test("canary 5/5: unindexed_table_scan trips zero_full_table_scans loudly", async () => {
    const result = await checkZeroFullTableScans({ canaryActive: true });
    expect(result.name).toBe(CANARY_TO_INVARIANT.unindexed_table_scan);
    expect(result.canaryActive).toBe(true);
    expect(result.passed).toBe(false);
    expect(Number(result.metrics.violationCount)).toBeGreaterThan(0);
  });

  test("runAllNanocodeInvariants isolates each canary to its exact target invariant (5/5 matrix)", async () => {
    for (const canary of NANOCODE_CANARY_NAMES as readonly NanocodeCanaryName[]) {
      const report = await runAllNanocodeInvariants({
        canary,
        coldReopenMessages: 120,
        memoryCheckpointMessages: 80,
      });
      const expectedTarget = CANARY_TO_INVARIANT[canary];
      expect(report.passed).toBe(false);
      expect(report.activeCanary).toBe(canary);
      expect(report.failedInvariants).toEqual([expectedTarget]);
    }
  }, 20_000);
});
