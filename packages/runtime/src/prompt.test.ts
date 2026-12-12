import { describe, expect, test } from "bun:test";

import type { run } from "@openscout/agent-sessions/local";

import {
  resolvePromptModel,
  harnessForModel,
  PromptError,
  planPromptHarnesses,
  runPrompt,
} from "./prompt.js";

describe("prompt planning", () => {
  test("a model name implies its harness", () => {
    expect(harnessForModel("sonnet")).toBe("claude");
    expect(harnessForModel("claude-opus-5-5")).toBe("claude");
    expect(harnessForModel("astra")).toBe("codex");
    expect(harnessForModel("5.5")).toBe("codex");
    expect(harnessForModel("gpt-6-luna")).toBe("codex");
    expect(harnessForModel("mystery")).toBeNull();
  });

  test("codex shorthand resolves to the full model id; defaults fill in", () => {
    expect(resolvePromptModel("codex", "astra")).toBe("gpt-6.3-astra");
    expect(resolvePromptModel("codex", "5.5")).toBe("gpt-5.5");
    expect(resolvePromptModel("claude", "opus")).toBe("opus");
    expect(resolvePromptModel("claude", null)).toBe("sonnet");
  });

  test("a pinned harness or model runs alone; otherwise the order, then the rest", () => {
    expect(planPromptHarnesses({ harness: "codex" })).toEqual(["codex"]);
    expect(planPromptHarnesses({ model: "astra" })).toEqual(["codex"]);
    expect(planPromptHarnesses({ order: ["codex"] })).toEqual(["codex", "claude"]);
    expect(planPromptHarnesses({})).toEqual(["claude", "codex"]);
    expect(() => planPromptHarnesses({ harness: "claude", model: "astra" })).toThrow(PromptError);
  });
});

describe("runPrompt", () => {
  type Call = Parameters<typeof run>[0];
  /** A stand-in for agent-sessions' run(): records each call, answers per harness. */
  function fakeRun(answers: Partial<Record<string, string | Error>>) {
    const calls: Call[] = [];
    const fake = (async (options: Call) => {
      calls.push(options);
      const answer = answers[options.harness];
      if (answer instanceof Error) throw answer;
      if (answer === undefined) throw new Error(`${options.harness} not set up`);
      return { text: answer, harness: options.harness, tools: "none", durationMs: 1,
        usage: { inputTokens: 5, outputTokens: 1, costUsd: 0.01 } };
    }) as typeof run;
    return { calls, run: fake };
  }

  test("no access asks for the least each harness allows, in its own scratch folder", async () => {
    const fake = fakeRun({ claude: "hi" });
    const result = await runPrompt({ prompt: "hello", system: "be brief", effort: "high" }, { run: fake.run });
    expect(result).toMatchObject({ schema: "scout.prompt/v1", text: "hi", harness: "claude", model: "sonnet", access: "none",
      usage: { inputTokens: 5, outputTokens: 1, costUsd: 0.01 } });
    expect(fake.calls[0]).toMatchObject({ harness: "claude", input: "hello", systemPrompt: "be brief", model: "sonnet", effort: "high", tools: "least" });
    expect(fake.calls[0]!.cwd).toBeUndefined();
  });

  test("read access reads the given folder", async () => {
    const fake = fakeRun({ codex: "ok" });
    await runPrompt({ prompt: "hello", harness: "codex", model: "astra", access: "read", cwd: "/work" }, { run: fake.run });
    expect(fake.calls[0]).toMatchObject({ harness: "codex", model: "gpt-6.3-astra", tools: "read", cwd: "/work" });
  });

  test("falls back to the other harness and reports why", async () => {
    const fake = fakeRun({ claude: new Error("quota exhausted"), codex: "codex answer" });
    const result = await runPrompt({ prompt: "hello" }, { run: fake.run });
    expect(result).toMatchObject({ text: "codex answer", harness: "codex", model: "gpt-6-luna" });
    expect(result.fallbacks).toEqual([{ harness: "claude", error: "quota exhausted" }]);
  });

  test("a pinned harness does not fall back", async () => {
    const fake = fakeRun({ claude: new Error("quota exhausted"), codex: "unused" });
    await expect(runPrompt({ prompt: "hello", harness: "claude" }, { run: fake.run }))
      .rejects.toThrow("claude: quota exhausted");
    expect(fake.calls).toHaveLength(1);
  });

  test("an empty prompt fails before any harness runs", async () => {
    await expect(runPrompt({ prompt: "  " })).rejects.toThrow("prompt is empty");
  });
});
