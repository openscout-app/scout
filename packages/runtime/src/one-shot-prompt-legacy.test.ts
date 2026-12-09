import { describe, expect, test } from "bun:test";

import { buildClaudeOneShotArgs, buildCodexOneShotArgs, parseClaudeOneShotOutput } from "./one-shot-prompt-legacy.js";

// The deprecated helpers keep their old behaviour until they are removed.
describe("one-shot harness arguments", () => {
  test("no access gives Claude no tools and no MCP servers, and saves no session", () => {
    const args = buildClaudeOneShotArgs({ model: "sonnet", access: "none" });
    expect(args.slice(args.indexOf("--tools"), args.indexOf("--tools") + 2)).toEqual(["--tools", ""]);
    expect(args).toContain("--no-session-persistence");
    expect(args).toContain("--strict-mcp-config");
    expect(args).not.toContain("--allowedTools");
  });

  test("read access gives Claude only the read tools", () => {
    const args = buildClaudeOneShotArgs({ model: "sonnet", access: "read", system: "be brief" });
    expect(args.slice(args.indexOf("--tools"), args.indexOf("--tools") + 2)).toEqual(["--tools", "Read,Grep,Glob"]);
    expect(args.slice(args.indexOf("--allowedTools"), args.indexOf("--allowedTools") + 2)).toEqual(["--allowedTools", "Read,Grep,Glob"]);
    expect(args.slice(-2)).toEqual(["--system-prompt", "be brief"]);
  });

  test("Codex always runs read-only and ephemeral", () => {
    const args = buildCodexOneShotArgs({ model: "gpt-6-astra", cwd: "/work", outFile: "/tmp/out" });
    expect(args.slice(args.indexOf("--sandbox"), args.indexOf("--sandbox") + 2)).toEqual(["--sandbox", "read-only"]);
    expect(args).toContain("--ephemeral");
    expect(args.at(-1)).toBe("-");
  });

  test("an effort goes to each harness in its own form, and nothing is added without one", () => {
    const claude = buildClaudeOneShotArgs({ model: "opus", access: "none", effort: "high" });
    expect(claude.slice(claude.indexOf("--effort"), claude.indexOf("--effort") + 2)).toEqual(["--effort", "high"]);
    const codex = buildCodexOneShotArgs({ model: "gpt-6-astra", cwd: "/work", outFile: "/tmp/out", effort: "low" });
    expect(codex).toContain('model_reasoning_effort="low"');
    expect(codex.at(-1)).toBe("-");
    expect(buildClaudeOneShotArgs({ model: "opus", access: "none" })).not.toContain("--effort");
    expect(buildCodexOneShotArgs({ model: "gpt-6-astra", cwd: "/work", outFile: "/tmp/out" }).join(" ")).not.toContain("model_reasoning_effort");
  });

  test("Claude JSON output gives the text and usage, or the error", () => {
    expect(parseClaudeOneShotOutput(JSON.stringify({ result: "hi", usage: { input_tokens: 3, cache_read_input_tokens: 2, output_tokens: 1 }, total_cost_usd: 0.01 })))
      .toEqual({ text: "hi", usage: { inputTokens: 5, outputTokens: 1, costUsd: 0.01 } });
    expect(parseClaudeOneShotOutput(JSON.stringify({ is_error: true, result: "rate limited" }))).toEqual({ error: "rate limited" });
    expect(parseClaudeOneShotOutput("not json")).toEqual({ error: "not json" });
  });
});

