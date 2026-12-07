import { describe, expect, test } from "bun:test";

import type { OneShotPromptInput, OneShotPromptResult } from "@openscout/runtime/harnesses";

import { createScoutCommandContext } from "../context.ts";
import { harnessOrderFromQuotas, parsePromptArgs, runPromptCommand } from "./prompt.ts";

function capture(outputMode: "plain" | "json" = "plain") {
  const out: string[] = [];
  const err: string[] = [];
  const context = createScoutCommandContext({ outputMode, stdout: line => out.push(line), stderr: line => err.push(line), isTty: false, cwd: "/work" });
  return { context, out, err };
}

function answer(input: OneShotPromptInput, extra: Partial<OneShotPromptResult> = {}): OneShotPromptResult {
  return { schema: "scout.prompt/v1", text: `answer to ${input.prompt}`, harness: input.harness ?? "claude", model: "sonnet",
    access: input.access ?? "none", durationMs: 1, usage: null, fallbacks: [], ...extra };
}

describe("parsePromptArgs", () => {
  test("joins words and reads flags in either form", () => {
    expect(parsePromptArgs(["name", "three", "risks", "--harness", "codex", "-m", "astra", "--timeout=90s"]))
      .toMatchObject({ prompt: "name three risks", harness: "codex", model: "astra", timeoutMs: 90_000, read: false });
  });

  test("--cwd implies --read; -- ends options", () => {
    expect(parsePromptArgs(["-C", "/repo", "summarize"])).toMatchObject({ read: true, cwd: "/repo", prompt: "summarize" });
    expect(parsePromptArgs(["--", "--read", "means", "what"])).toMatchObject({ read: false, prompt: "--read means what" });
  });

  test("rejects unknown options, bad harnesses and bad durations", () => {
    expect(() => parsePromptArgs(["hi", "--bogus"])).toThrow("unknown option for prompt: --bogus");
    expect(() => parsePromptArgs(["hi", "--harness", "gemini"])).toThrow("--harness must be claude or codex");
    expect(() => parsePromptArgs(["hi", "--model"])).toThrow("--model needs a value");
    expect(() => parsePromptArgs(["hi", "--timeout", "soon"])).toThrow("--timeout needs a duration");
    expect(() => parsePromptArgs(["hi", "--effort", "extreme"])).toThrow("--effort must be one of");
  });

  test("reads --effort and leaves it unset by default", () => {
    expect(parsePromptArgs(["hi", "--effort", "High"])).toMatchObject({ effort: "high" });
    expect(parsePromptArgs(["hi", "--effort=ultra", "--harness", "codex"])).toMatchObject({ effort: "ultra", harness: "codex" });
    expect(parsePromptArgs(["hi"]).effort).toBeNull();
  });
});

describe("harnessOrderFromQuotas", () => {
  test("puts the harness with more room first", () => {
    const read = { schema: "scout.provider-quotas/v1", generatedAt: 0, availability: "available", refresh: "not_requested",
      coverage: { endpointsScanned: 2, truncated: false },
      windows: [{ provider: "anthropic", usedPercent: 90 }, { provider: "openai", percentRemaining: 80 }] } as never;
    expect(harnessOrderFromQuotas(read)).toEqual(["codex", "claude"]);
  });
});

describe("runPromptCommand", () => {
  test("prints only the answer, with piped input after the prompt", async () => {
    const { context, out } = capture();
    let seen: OneShotPromptInput | null = null;
    await runPromptCommand(context, ["review", "this"], {
      readStdin: async () => "diff --git a b\n",
      harnessOrder: async () => ["codex", "claude"],
      run: async (input) => { seen = input; return answer(input); },
    });
    expect(seen).toMatchObject({ prompt: "review this\n\ndiff --git a b", access: "none", order: ["codex", "claude"], cwd: "/work" });
    expect(out).toEqual(["answer to review this\n\ndiff --git a b"]);
  });

  test("a pinned model skips the quota read and keeps read access", async () => {
    const { context } = capture();
    let seen: OneShotPromptInput | null = null;
    await runPromptCommand(context, ["hi", "-m", "astra", "--read"], {
      readStdin: async () => "",
      harnessOrder: async () => { throw new Error("should not read quotas"); },
      run: async (input) => { seen = input; return answer(input); },
    });
    expect(seen).toMatchObject({ model: "astra", access: "read", order: [] });
  });

  test("--json prints the record; a fallback is noted on stderr", async () => {
    const { context, out, err } = capture("json");
    await runPromptCommand(context, ["hi"], {
      readStdin: async () => "",
      harnessOrder: async () => [],
      run: async (input) => answer(input, { harness: "codex", fallbacks: [{ harness: "claude", error: "quota exhausted" }] }),
    });
    expect(JSON.parse(out.join("\n"))).toMatchObject({ schema: "scout.prompt/v1", harness: "codex", text: "answer to hi" });
    expect(err).toEqual(["claude failed (quota exhausted); answered by codex"]);
  });

  test("no prompt and no piped input is a usage error", async () => {
    const { context } = capture();
    await expect(runPromptCommand(context, [], { readStdin: async () => "" })).rejects.toThrow("scout -p needs a prompt");
  });
});
