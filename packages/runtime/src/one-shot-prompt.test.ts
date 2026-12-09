import { describe, expect, test } from "bun:test";

import type { complete } from "@openscout/agent-sessions/local";

import {
  normalizeOneShotModel,
  oneShotHarnessForModel,
  OneShotPromptError,
  planOneShotHarnesses,
  runOneShotPrompt,
} from "./one-shot-prompt.js";

describe("one-shot prompt planning", () => {
  test("a model name implies its harness", () => {
    expect(oneShotHarnessForModel("sonnet")).toBe("claude");
    expect(oneShotHarnessForModel("claude-opus-5-5")).toBe("claude");
    expect(oneShotHarnessForModel("astra")).toBe("codex");
    expect(oneShotHarnessForModel("5.5")).toBe("codex");
    expect(oneShotHarnessForModel("gpt-6-luna")).toBe("codex");
    expect(oneShotHarnessForModel("mystery")).toBeNull();
  });

  test("codex shorthand resolves to the full model id; defaults fill in", () => {
    expect(normalizeOneShotModel("codex", "astra")).toBe("gpt-6-astra");
    expect(normalizeOneShotModel("codex", "5.5")).toBe("gpt-5.5");
    expect(normalizeOneShotModel("claude", "opus")).toBe("opus");
    expect(normalizeOneShotModel("claude", null)).toBe("sonnet");
  });

  test("a pinned harness or model runs alone; otherwise the order, then the rest", () => {
    expect(planOneShotHarnesses({ harness: "codex" })).toEqual(["codex"]);
    expect(planOneShotHarnesses({ model: "astra" })).toEqual(["codex"]);
    expect(planOneShotHarnesses({ order: ["codex"] })).toEqual(["codex", "claude"]);
    expect(planOneShotHarnesses({})).toEqual(["claude", "codex"]);
    expect(() => planOneShotHarnesses({ harness: "claude", model: "astra" })).toThrow(OneShotPromptError);
  });
});

describe("runOneShotPrompt", () => {
  type Call = Parameters<typeof complete>[0];
  /** A stand-in for agent-sessions' complete(): records each call, answers per harness. */
  function fakeComplete(answers: Partial<Record<string, string | Error>>) {
    const calls: Call[] = [];
    const run = (async (options: Call) => {
      calls.push(options);
      const answer = answers[options.harness];
      if (answer instanceof Error) throw answer;
      if (answer === undefined) throw new Error(`${options.harness} not set up`);
      return { text: answer, harness: options.harness, tools: "none", durationMs: 1,
        usage: { inputTokens: 5, outputTokens: 1, costUsd: 0.01 } };
    }) as typeof complete;
    return { calls, run };
  }

  test("no access asks for the least each harness allows, in its own scratch folder", async () => {
    const fake = fakeComplete({ claude: "hi" });
    const result = await runOneShotPrompt({ prompt: "hello", system: "be brief", effort: "high" }, { complete: fake.run });
    expect(result).toMatchObject({ schema: "scout.prompt/v1", text: "hi", harness: "claude", model: "sonnet", access: "none",
      usage: { inputTokens: 5, outputTokens: 1, costUsd: 0.01 } });
    expect(fake.calls[0]).toMatchObject({ harness: "claude", input: "hello", systemPrompt: "be brief", model: "sonnet", effort: "high", tools: "least" });
    expect(fake.calls[0]!.cwd).toBeUndefined();
  });

  test("read access reads the given folder", async () => {
    const fake = fakeComplete({ codex: "ok" });
    await runOneShotPrompt({ prompt: "hello", harness: "codex", model: "astra", access: "read", cwd: "/work" }, { complete: fake.run });
    expect(fake.calls[0]).toMatchObject({ harness: "codex", model: "gpt-6-astra", tools: "read", cwd: "/work" });
  });

  test("falls back to the other harness and reports why", async () => {
    const fake = fakeComplete({ claude: new Error("quota exhausted"), codex: "codex answer" });
    const result = await runOneShotPrompt({ prompt: "hello" }, { complete: fake.run });
    expect(result).toMatchObject({ text: "codex answer", harness: "codex", model: "gpt-6-luna" });
    expect(result.fallbacks).toEqual([{ harness: "claude", error: "quota exhausted" }]);
  });

  test("a pinned harness does not fall back", async () => {
    const fake = fakeComplete({ claude: new Error("quota exhausted"), codex: "unused" });
    await expect(runOneShotPrompt({ prompt: "hello", harness: "claude" }, { complete: fake.run }))
      .rejects.toThrow("claude: quota exhausted");
    expect(fake.calls).toHaveLength(1);
  });

  test("an empty prompt fails before any harness runs", async () => {
    await expect(runOneShotPrompt({ prompt: "  " })).rejects.toThrow("prompt is empty");
  });
});
