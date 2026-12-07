import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  buildClaudeOneShotArgs,
  buildCodexOneShotArgs,
  normalizeOneShotModel,
  oneShotHarnessForModel,
  OneShotPromptError,
  parseClaudeOneShotOutput,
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

describe("runOneShotPrompt", () => {
  async function fakeHarnesses() {
    const dir = await mkdtemp(join(tmpdir(), "one-shot-test-"));
    const claude = join(dir, "claude");
    const codex = join(dir, "codex");
    const seen = join(dir, "codex-stdin");
    await writeFile(claude, "#!/bin/sh\necho 'quota exhausted' >&2\nexit 1\n");
    // Write stdin to a file and the answer to the -o target.
    await writeFile(codex, `#!/bin/sh\nout=""\nwhile [ $# -gt 0 ]; do if [ "$1" = "--output-last-message" ]; then out="$2"; fi; shift; done\ncat > "${seen}"\necho "codex answer" > "$out"\n`);
    await chmod(claude, 0o755);
    await chmod(codex, 0o755);
    return { dir, seen, env: { ...process.env, CLAUDE_BIN: claude, CODEX_BIN: codex } };
  }

  test("falls back to the other harness and reports why", async () => {
    const fake = await fakeHarnesses();
    try {
      const result = await runOneShotPrompt({ prompt: "hello", system: "be brief", env: fake.env });
      expect(result).toMatchObject({ schema: "scout.prompt/v1", text: "codex answer", harness: "codex", model: "gpt-6-luna", access: "none" });
      expect(result.fallbacks).toEqual([{ harness: "claude", error: "quota exhausted" }]);
      expect(await readFile(fake.seen, "utf8")).toBe("be brief\n\nhello");
    } finally {
      await rm(fake.dir, { recursive: true, force: true });
    }
  });

  test("a pinned harness does not fall back", async () => {
    const fake = await fakeHarnesses();
    try {
      await expect(runOneShotPrompt({ prompt: "hello", harness: "claude", env: fake.env }))
        .rejects.toThrow("claude: quota exhausted");
    } finally {
      await rm(fake.dir, { recursive: true, force: true });
    }
  });

  test("a hung harness is stopped at the deadline", async () => {
    const dir = await mkdtemp(join(tmpdir(), "one-shot-test-"));
    const claude = join(dir, "claude");
    await writeFile(claude, "#!/bin/sh\nsleep 30\n");
    await chmod(claude, 0o755);
    try {
      const started = Date.now();
      await expect(runOneShotPrompt({ prompt: "hello", harness: "claude", timeoutMs: 300, env: { ...process.env, CLAUDE_BIN: claude } }))
        .rejects.toThrow("timed out");
      expect(Date.now() - started).toBeLessThan(5_000);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("an empty prompt fails before any harness runs", async () => {
    await expect(runOneShotPrompt({ prompt: "  " })).rejects.toThrow("prompt is empty");
  });
});
