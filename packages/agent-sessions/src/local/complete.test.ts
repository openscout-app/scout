import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { HarnessError, complete, oneShotCapabilities } from "./complete.ts";

const tempPaths = new Set<string>();
const originalPath = process.env.PATH;

afterEach(() => {
  process.env.PATH = originalPath;
  for (const path of tempPaths) rmSync(path, { recursive: true, force: true });
  tempPaths.clear();
});

/** A fake `claude` that records how it was launched, then answers (or fails) once. */
function fakeClaude(behaviour: "answer" | "exit"): { dir: string; record: string } {
  const dir = mkdtempSync(join(tmpdir(), "scout-complete-test-"));
  tempPaths.add(dir);
  const record = join(dir, "record.json");
  const script = behaviour === "exit"
    ? `#!/usr/bin/env bun
console.error("error: unknown option '--bogus'");
process.exit(2);
`
    : `#!/usr/bin/env bun
import readline from "node:readline";
import { writeFileSync } from "node:fs";
console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s", cwd: process.cwd(), model: "claude-test" }));
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  writeFileSync(${JSON.stringify(record)}, JSON.stringify({
    args: process.argv.slice(2),
    cwd: process.cwd(),
    apiKey: process.env.ANTHROPIC_API_KEY ?? null,
    message: JSON.parse(line),
  }));
  console.log(JSON.stringify({ type: "stream_event", event: { type: "message_start" } }));
  console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } } }));
  console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "A short title" } } }));
  console.log(JSON.stringify({ type: "stream_event", event: { type: "content_block_stop", index: 0 } }));
  console.log(JSON.stringify({
    type: "result", subtype: "success", is_error: false, result: "A short title",
    total_cost_usd: 0.0012,
    usage: { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5, output_tokens: 4 },
  }));
  break;
}
`;
  const path = join(dir, "claude");
  writeFileSync(path, script, "utf8");
  chmodSync(path, 0o755);
  return { dir, record };
}

describe("complete", () => {
  test("runs Claude with no tools, no user MCP servers and no transcript, in a temporary folder it removes", async () => {
    const { dir, record } = fakeClaude("answer");
    const result = await complete({
      harness: "claude",
      systemPrompt: "Write a title.",
      input: "notes",
      env: { PATH: `${dir}:${originalPath ?? ""}`, ANTHROPIC_API_KEY: "sk-should-not-reach" },
      timeoutMs: 20_000,
    });

    expect(result.text).toBe("A short title");
    expect(result.tools).toBe("none");
    expect(result.usage).toMatchObject({ inputTokens: 115, outputTokens: 4, cachedInputTokens: 100, cacheWriteTokens: 5, costUsd: 0.0012 });

    const seen = JSON.parse(readFileSync(record, "utf8"));
    expect(seen.args).toContain("--strict-mcp-config");
    expect(seen.args).toContain("--no-session-persistence");
    expect(seen.args[seen.args.indexOf("--tools") + 1]).toBe("");
    expect(seen.args).toContain("--disable-slash-commands");
    expect(seen.apiKey).toBe("");
    expect(seen.cwd).toContain("scout-complete-");
    expect(existsSync(seen.cwd)).toBe(false);
  });

  test("keeps a caller's choices: read tools, inherited MCP, kept history, any billing", async () => {
    const { dir, record } = fakeClaude("answer");
    await complete({
      harness: "claude",
      input: "notes",
      tools: "read",
      mcp: "inherit",
      history: "keep",
      billing: "any",
      cwd: dir,
      env: { PATH: `${dir}:${originalPath ?? ""}`, ANTHROPIC_API_KEY: "sk-allowed" },
      timeoutMs: 20_000,
    });
    const seen = JSON.parse(readFileSync(record, "utf8"));
    expect(seen.args[seen.args.indexOf("--tools") + 1]).toBe("Read,Grep,Glob");
    expect(seen.args).not.toContain("--strict-mcp-config");
    expect(seen.args).not.toContain("--no-session-persistence");
    expect(seen.apiKey).toBe("sk-allowed");
  });

  test("sends images with the input", async () => {
    const { dir, record } = fakeClaude("answer");
    await complete({
      harness: "claude",
      input: "describe",
      images: [{ mimeType: "image/jpeg", data: "AAAA" }],
      env: { PATH: `${dir}:${originalPath ?? ""}` },
      timeoutMs: 20_000,
    });
    const seen = JSON.parse(readFileSync(record, "utf8"));
    expect(seen.message.message.content).toContainEqual({ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "AAAA" } });
  });

  test("fails at once with the harness's own error when it exits early", async () => {
    const { dir } = fakeClaude("exit");
    const started = Date.now();
    const error = await complete({
      harness: "claude",
      input: "notes",
      env: { PATH: `${dir}:${originalPath ?? ""}` },
      timeoutMs: 60_000,
    }).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(HarnessError);
    expect((error as HarnessError).kind).toBe("exited");
    expect((error as HarnessError).message).toContain("unknown option '--bogus'");
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  test("refuses settings a harness cannot honour before starting anything", async () => {
    const refused = async (options: Parameters<typeof complete>[0]) => {
      const error = await complete(options).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(HarnessError);
      expect((error as HarnessError).kind).toBe("unsupported_option");
      return (error as HarnessError).message;
    };

    expect(await refused({ harness: "codex", input: "x", tools: "none" })).toContain("it offers read");
    expect(await refused({ harness: "codex", input: "x", images: [{ mimeType: "image/png", data: "AA" }] })).toContain("take images");
    expect(await refused({ harness: "kimi", input: "x" })).toContain("MCP");
    expect(await refused({ harness: "kimi", input: "x", mcp: "inherit" })).toContain("history");
    expect(await refused({ harness: "kimi", input: "x", mcp: "inherit", history: "keep", model: "k2" })).toContain("choose a model");
  });

  test("says what each harness can do", () => {
    expect(oneShotCapabilities("claude").tools).toEqual(["none", "read"]);
    expect(oneShotCapabilities("codex")).toMatchObject({ tools: ["read"], mcpNone: true, historyNone: true, images: false });
    expect(oneShotCapabilities("grok")).toMatchObject({ tools: ["ask-denied"], apiKeyEnv: ["XAI_API_KEY", "SCOUT_XAI_API_KEY"] });
    expect(oneShotCapabilities("openclaw").tools).toEqual([]);
  });
});
