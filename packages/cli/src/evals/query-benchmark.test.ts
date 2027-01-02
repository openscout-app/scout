import { describe, expect, test } from "bun:test";
import {
  evaluateScoutQueryKillCriterion,
  formatScoutQueryBenchmarkReport,
  runScoutQueryBenchmark,
} from "./query-benchmark.ts";

describe("query benchmark harness and kill criterion", () => {
  test("runs all fixture scenarios end-to-end with 100% semantic equivalence and measurable join savings", async () => {
    const report = await runScoutQueryBenchmark({ mode: "fixture" });

    expect(report.schema).toBe("scout.query-benchmark/v1");
    expect(report.mode).toBe("fixture");
    expect(report.scenarios.length).toBe(5);
    expect(report.aggregates.correctCount).toBe(5);
    expect(report.aggregates.comparableJoinCount).toBe(3);

    // Profile schema budget verification (coordination keeps core views while omitting scua_*).
    expect(report.profiles.coordination.visibleTools).toBeLessThan(report.profiles.default.visibleTools);
    expect(report.profiles.coordinationSavingsPct).toBeGreaterThanOrEqual(20);
    expect(report.profiles.querySchemaDeltaBytes).toBeGreaterThan(0);
    expect(report.profiles.querySchemaDeltaBytes).toBeLessThanOrEqual(2048);

    // Control scenario proves single lookups do not artificially beat typed tools.
    const control = report.scenarios.find((s) => s.id === "single_whoami")!;
    expect(control.isJoin).toBe(false);
    expect(control.queryWarm.correct).toBe(true);
    expect(control.queryWarm.toolCalls).toBe(1);
    expect(control.typed!.toolCalls).toBe(1);

    // Multi-source joins cut tool calls and context payload dramatically.
    expect(report.aggregates.warmJoinCallReductionPct).toBeGreaterThanOrEqual(50);
    expect(report.aggregates.warmJoinPayloadReductionPct).toBeGreaterThanOrEqual(35);
    expect(report.killCriterion.verdict).toBe("keep");

    const rendered = formatScoutQueryBenchmarkReport(report);
    expect(rendered).toContain("query benchmark (fixture)");
    expect(rendered).toContain("Verdict: KEEP");
  });

  test("kill criterion classifies keep, keep_opt_in, and delete deterministically", () => {
    const baseProfiles = {
      default: { profile: "default", totalTools: 73, visibleTools: 61, appOnlyTools: 12, visibleSchemaBytes: 70_000, estimatedSchemaTokens: 17_500 },
      coordination: { profile: "coordination", totalTools: 40, visibleTools: 28, appOnlyTools: 12, visibleSchemaBytes: 34_000, estimatedSchemaTokens: 8_500 },
      coordinationQuery: { profile: "coordination,query", totalTools: 41, visibleTools: 29, appOnlyTools: 12, visibleSchemaBytes: 35_100, estimatedSchemaTokens: 8_775 },
      querySchemaDeltaBytes: 1100,
      coordinationSavingsPct: 51.4,
    };

    const passingAggregates = {
      comparableJoinCount: 3,
      correctCount: 5,
      totalCount: 5,
      typedJoinCalls: 10,
      queryColdJoinCalls: 6,
      queryWarmJoinCalls: 3,
      typedJoinPayloadBytes: 12_000,
      queryColdJoinPayloadBytes: 9_000,
      queryWarmJoinPayloadBytes: 1_800,
      warmJoinCallReductionPct: 70,
      warmJoinPayloadReductionPct: 85,
      coldJoinPayloadReductionPct: 25,
      medianWarmLatencyDeltaMs: 18,
    };

    expect(evaluateScoutQueryKillCriterion({ profiles: baseProfiles, aggregates: passingAggregates }).verdict).toBe("keep");

    // Partial win (e.g., latency overhead exceeds 150ms) stays opt-in.
    expect(
      evaluateScoutQueryKillCriterion({
        profiles: baseProfiles,
        aggregates: { ...passingAggregates, medianWarmLatencyDeltaMs: 220 },
      }).verdict,
    ).toBe("keep_opt_in");

    // Any semantic correctness failure triggers delete.
    expect(
      evaluateScoutQueryKillCriterion({
        profiles: baseProfiles,
        aggregates: { ...passingAggregates, correctCount: 4 },
      }).verdict,
    ).toBe("delete");

    // Failing both call reduction and payload reduction triggers delete.
    expect(
      evaluateScoutQueryKillCriterion({
        profiles: baseProfiles,
        aggregates: { ...passingAggregates, warmJoinCallReductionPct: 20, warmJoinPayloadReductionPct: 10 },
      }).verdict,
    ).toBe("delete");
  });
});
