import { describe, expect, test } from "bun:test";
import {
  buildBaselineObject,
  classifyHarnessOrModelLiteral,
  evaluateHarnessFence,
  isExcludedFencePath,
  scanSourceForHarnessLiterals,
} from "./check-harness-fence.ts";

describe("check-harness-fence", () => {
  test("classifies hardcoded harness and model literals while ignoring generic strings", () => {
    expect(classifyHarnessOrModelLiteral("claude")).toBe("harness");
    expect(classifyHarnessOrModelLiteral("codex-app-server")).toBe("harness");
    expect(classifyHarnessOrModelLiteral("kimi-acp")).toBe("harness");
    expect(classifyHarnessOrModelLiteral("claude-sonnet-4-5")).toBe("model");
    expect(classifyHarnessOrModelLiteral("gpt-5.1-codex")).toBe("model");
    expect(classifyHarnessOrModelLiteral("openai/gpt-5")).toBe("model");
    expect(classifyHarnessOrModelLiteral("anthropic/claude-opus-4-5")).toBe("model");
    expect(classifyHarnessOrModelLiteral("google/gemini-2.5-pro")).toBe("model");
    expect(classifyHarnessOrModelLiteral("gemini-2.5-pro")).toBe("model");
    expect(classifyHarnessOrModelLiteral("grok-4.3")).toBe("model");
    expect(classifyHarnessOrModelLiteral("generic-jsonl")).toBeNull();
    expect(classifyHarnessOrModelLiteral("allow_once")).toBeNull();
  });

  test("excludes adapter boundary, tail sources, and test files", () => {
    expect(isExcludedFencePath("packages/runtime/src/harness-adapter/acp-config-adapter.ts")).toBe(true);
    expect(isExcludedFencePath("packages/runtime/src/tail/claude-source.ts")).toBe(true);
    expect(isExcludedFencePath("packages/runtime/src/foo.test.ts")).toBe(true);
    expect(isExcludedFencePath("packages/runtime/src/core-service.ts")).toBe(false);
    expect(isExcludedFencePath("packages/protocol/src/invocations.ts")).toBe(false);
  });

  test("ignores module import specifiers and catches runtime string literal comparisons", () => {
    const source = `
      import { x } from "./claude-statusline.js";
      export function pick(h: string) {
        if (h === "claude") return "claude-haiku-4-5";
        return "default";
      }
    `;
    const hits = scanSourceForHarnessLiterals("packages/runtime/src/sample.ts", source);
    expect(hits).toHaveLength(2);
    expect(hits.map((h) => [h.category, h.literal])).toEqual([
      ["harness", "claude"],
      ["model", "claude-haiku-4-5"],
    ]);
  });

  test("ratchet fails on new or increased literals and passes on equal or reduced counts", () => {
    const baseline = buildBaselineObject({
      scannedFiles: 2,
      totalHits: 3,
      filesWithHits: {
        "packages/runtime/src/legacy.ts": 3,
      },
      hits: [],
    });

    // Equal -> passes
    const equalEval = evaluateHarnessFence(
      { scannedFiles: 2, totalHits: 3, filesWithHits: { "packages/runtime/src/legacy.ts": 3 }, hits: [] },
      baseline,
    );
    expect(equalEval.passed).toBe(true);
    expect(equalEval.violations).toEqual([]);

    // Reduced -> passes and reports ratchet improvement
    const reducedEval = evaluateHarnessFence(
      { scannedFiles: 2, totalHits: 1, filesWithHits: { "packages/runtime/src/legacy.ts": 1 }, hits: [] },
      baseline,
    );
    expect(reducedEval.passed).toBe(true);
    expect(reducedEval.ratchetReductions).toHaveLength(1);

    // Increased -> fails
    const regressedEval = evaluateHarnessFence(
      { scannedFiles: 2, totalHits: 4, filesWithHits: { "packages/runtime/src/legacy.ts": 4 }, hits: [] },
      baseline,
    );
    expect(regressedEval.passed).toBe(false);
    expect(regressedEval.violations[0]).toContain("increased from 3 to 4");

    // New file leak -> fails
    const newLeakEval = evaluateHarnessFence(
      {
        scannedFiles: 3,
        totalHits: 4,
        filesWithHits: {
          "packages/runtime/src/legacy.ts": 3,
          "packages/protocol/src/new-leak.ts": 1,
        },
        hits: [],
      },
      baseline,
    );
    expect(newLeakEval.passed).toBe(false);
    expect(newLeakEval.violations[0]).toContain("introduced 1 hardcoded harness/model literal");
  });
});
