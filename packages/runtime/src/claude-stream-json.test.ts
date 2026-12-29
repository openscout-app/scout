import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import {
  claudeStreamJsonResumeArgs,
  buildClaudeStreamJsonSessionSnapshot,
  connectClaudeDeck,
  ensureClaudeStreamJsonAgentOnline,
  interruptClaudeStreamJsonAgent,
  invokeClaudeStreamJsonAgent,
  resolveClaudeStreamJsonOutput,
  shutdownClaudeStreamJsonAgent,
} from "./claude-stream-json";

const tempPaths = new Set<string>();
const originalPath = process.env.PATH;

afterEach(() => {
  if (originalPath === undefined) {
    delete process.env.PATH;
  } else {
    process.env.PATH = originalPath;
  }
  delete process.env.OPENSCOUT_CLAUDE_BIN;
  delete process.env.OPENSCOUT_SECRET_BIN;

  for (const path of tempPaths) {
    rmSync(path, { recursive: true, force: true });
  }
  tempPaths.clear();
});

function writeFakeClaudeExecutable(baseDirectory: string): string {
  const executablePath = join(baseDirectory, "claude");
  writeFileSync(executablePath, `#!/usr/bin/env bun
import readline from "node:readline";

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});
let turnIndex = 0;

console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "claude-test-session", apiKeySource: "none" }));

for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  const message = JSON.parse(trimmed);
  const content = message?.message?.content;
  const text = typeof content === "string" ? content : JSON.stringify(content);
  turnIndex += 1;
  const currentTurn = turnIndex;
  if (currentTurn === 1) {
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  console.log(JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "text", text: \`draft \${currentTurn}: \${text}\` }] },
  }));
  console.log(JSON.stringify({ type: "result", usage: { input_tokens: currentTurn }, total_cost_usd: 0.05, result: \`reply \${currentTurn}: \${text}\` }));
}
`);
  chmodSync(executablePath, 0o755);
  return executablePath;
}

function writeFakeClaudeExecutableWithResult(baseDirectory: string, resultEvent: Record<string, unknown>): string {
  const executablePath = join(baseDirectory, "claude");
  writeFileSync(executablePath, `#!/usr/bin/env bun
import readline from "node:readline";

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "claude-test-session" }));

for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  console.log(JSON.stringify(${JSON.stringify(resultEvent)}));
}
`);
  chmodSync(executablePath, 0o755);
  return executablePath;
}

function writeFakeClaudeExecutableWithStaleResumeRecovery(baseDirectory: string): string {
  const executablePath = join(baseDirectory, "claude");
  writeFileSync(executablePath, `#!/usr/bin/env bun
import readline from "node:readline";

const args = process.argv.slice(2);
const staleResume = args.includes("--resume");
const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

if (!staleResume) {
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "fresh-claude-session" }));
}

for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  if (staleResume) {
    console.log(JSON.stringify({
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["No conversation found with session ID: stale-claude-session"],
    }));
    continue;
  }

  const message = JSON.parse(trimmed);
  const content = message?.message?.content;
  console.log(JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "text", text: \`recovered: \${content}\` }] },
  }));
  console.log(JSON.stringify({ type: "result", result: \`recovered: \${content}\` }));
}
`);
  chmodSync(executablePath, 0o755);
  return executablePath;
}

// Emits init and result in a single stdout write so both events arrive in one
// chunk: the turn resolves while the init catalog write is still in flight.
function writeFakeClaudeExecutableWithSameChunkInit(baseDirectory: string, sessionId: string): string {
  const executablePath = join(baseDirectory, "claude");
  writeFileSync(executablePath, `#!/usr/bin/env bun
import readline from "node:readline";

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  const message = JSON.parse(trimmed);
  const content = message?.message?.content;
  process.stdout.write(
    JSON.stringify({ type: "system", subtype: "init", session_id: ${JSON.stringify(sessionId)} }) + "\\n"
      + JSON.stringify({ type: "result", result: \`reply: \${content}\` }) + "\\n",
  );
}
`);
  chmodSync(executablePath, 0o755);
  return executablePath;
}

function readCatalogFile(runtimeDirectory: string): { activeSessionId: string | null; sessions: Array<{ id: string; endedAt?: number }> } {
  return JSON.parse(readFileSync(join(runtimeDirectory, "session-catalog.json"), "utf8"));
}

describe("resolveClaudeStreamJsonOutput", () => {
  test("prefers the final result payload over earlier assistant text", () => {
    const output = resolveClaudeStreamJsonOutput(
      "Final answer",
      ["Let me research this.", " Interim note."],
    );

    expect(output).toBe("Final answer");
  });

  test("falls back to accumulated assistant text when the result payload is empty", () => {
    const output = resolveClaudeStreamJsonOutput(
      "   ",
      ["First part.", " Second part."],
    );

    expect(output).toBe("First part. Second part.");
  });
});

describe("invokeClaudeStreamJsonAgent", () => {
  test("queues a second invocation behind the active stream-json turn", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-queue-test-"));
    tempPaths.add(tempRoot);
    const fakeClaude = writeFakeClaudeExecutable(tempRoot);
    process.env.OPENSCOUT_CLAUDE_BIN = fakeClaude;
    process.env.PATH = [tempRoot, originalPath ?? ""].filter(Boolean).join(delimiter);

    const options = {
      captureInitialContext: async () => "pinned: ",
      agentName: "hudson-copy-affordances",
      sessionId: "relay-hudson-copy-affordances",
      cwd: process.cwd(),
      systemPrompt: "You are a test Claude relay agent.",
      runtimeDirectory: join(tempRoot, "runtime"),
      logsDirectory: join(tempRoot, "logs"),
      launchArgs: [],
    } as const;

    await ensureClaudeStreamJsonAgentOnline(options);
    const first = invokeClaudeStreamJsonAgent({
      ...options,
      prompt: "first prompt",
      timeoutMs: 5_000,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const second = invokeClaudeStreamJsonAgent({
      ...options,
      prompt: "second prompt",
      timeoutMs: 5_000,
    });

    await expect(Promise.all([first, second])).resolves.toEqual([
      { output: "reply 1: pinned: first prompt", sessionId: "claude-test-session",
        usage: { input_tokens: 1, estimatedUsd: 0.05, apiKeySource: "none" } },
      { output: "reply 2: second prompt", sessionId: "claude-test-session",
        usage: { input_tokens: 2, estimatedUsd: 0.05, apiKeySource: "none" } },
    ]);

    await shutdownClaudeStreamJsonAgent(options);
  });

  function writeCredentialProbe(baseDirectory: string, secretBody: string): { seen: string; started: string } {
    const seen = join(baseDirectory, "seen-token");
    const started = join(baseDirectory, "secret-started");
    writeFileSync(join(baseDirectory, "claude"), `#!/usr/bin/env bun
import readline from "node:readline";
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ token: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null, argv: process.argv }));
for await (const line of readline.createInterface({ input: process.stdin })) {
  if (line.trim()) console.log(JSON.stringify({ type: "result", result: "done" }));
}
`);
    chmodSync(join(baseDirectory, "claude"), 0o755);
    const secret = join(baseDirectory, "secret");
    writeFileSync(secret, `#!/bin/sh\n: > "${started}"\n${secretBody}\n`);
    chmodSync(secret, 0o755);
    process.env.OPENSCOUT_CLAUDE_BIN = join(baseDirectory, "claude");
    process.env.OPENSCOUT_SECRET_BIN = secret;
    return { seen, started };
  }

  // The test process may itself run inside a session that chose a sign-in.
  const signInKeys = ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_UNIX_SOCKET", "CLAUDE_CONFIG_DIR"];
  async function withoutSignIn(body: () => Promise<void>): Promise<void> {
    const saved = signInKeys.map((key) => [key, process.env[key]] as const);
    for (const key of signInKeys) delete process.env[key];
    try {
      await body();
    } finally {
      for (const [key, value] of saved) if (value !== undefined) process.env[key] = value;
    }
  }

  test("starts Claude with the stored token in its environment only", () => withoutSignIn(async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-token-"));
    tempPaths.add(tempRoot);
    const probe = writeCredentialProbe(tempRoot, "echo fake-stream-json-token");
    const options = {
      agentName: "token-agent",
      sessionId: `token-${crypto.randomUUID()}`,
      cwd: tempRoot,
      systemPrompt: "test",
      runtimeDirectory: join(tempRoot, "runtime"),
      logsDirectory: join(tempRoot, "logs"),
    };
    await invokeClaudeStreamJsonAgent({ ...options, prompt: "go", timeoutMs: 5_000 });
    const seen = JSON.parse(readFileSync(probe.seen, "utf8"));
    expect(seen.token).toBe("fake-stream-json-token");
    expect(JSON.stringify(seen.argv)).not.toContain("fake-stream-json-token");
    await shutdownClaudeStreamJsonAgent(options);
  }));

  test("starts no process when it is shut down during the token lookup", () => withoutSignIn(async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-token-"));
    tempPaths.add(tempRoot);
    const probe = writeCredentialProbe(tempRoot, "sleep 0.4; echo fake-stream-json-late");
    const options = {
      agentName: "token-agent",
      sessionId: `token-${crypto.randomUUID()}`,
      cwd: tempRoot,
      systemPrompt: "test",
      runtimeDirectory: join(tempRoot, "runtime"),
      logsDirectory: join(tempRoot, "logs"),
    };
    const starting = connectClaudeDeck(options).then(() => null, (error: Error) => error);
    while (!existsSync(probe.started)) await Bun.sleep(5);
    await shutdownClaudeStreamJsonAgent(options);
    expect((await starting)?.message).toContain("was shut down");
    await Bun.sleep(200);
    expect(existsSync(probe.seen)).toBe(false);
  }));

  test("rejects stream-json result errors instead of returning empty output", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-error-test-"));
    tempPaths.add(tempRoot);
    const fakeClaude = writeFakeClaudeExecutableWithResult(tempRoot, {
      type: "result",
      subtype: "error_during_execution",
      is_error: true,
      errors: ["No conversation found with session ID: claude-test-session"],
    });
    process.env.OPENSCOUT_CLAUDE_BIN = fakeClaude;
    process.env.PATH = [tempRoot, originalPath ?? ""].filter(Boolean).join(delimiter);

    const options = {
      agentName: "hudson-error-result",
      sessionId: "relay-hudson-error-result",
      cwd: process.cwd(),
      systemPrompt: "You are a test Claude relay agent.",
      runtimeDirectory: join(tempRoot, "runtime"),
      logsDirectory: join(tempRoot, "logs"),
      launchArgs: [],
    } as const;

    await ensureClaudeStreamJsonAgentOnline(options);
    await expect(invokeClaudeStreamJsonAgent({
      ...options,
      prompt: "trigger error",
      timeoutMs: 5_000,
    })).rejects.toThrow("No conversation found with session ID");

    await shutdownClaudeStreamJsonAgent(options);
  });

  test("resets stale Claude resume ids and retries once", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-stale-resume-test-"));
    tempPaths.add(tempRoot);
    const fakeClaude = writeFakeClaudeExecutableWithStaleResumeRecovery(tempRoot);
    process.env.OPENSCOUT_CLAUDE_BIN = fakeClaude;
    process.env.PATH = [tempRoot, originalPath ?? ""].filter(Boolean).join(delimiter);

    const runtimeDirectory = join(tempRoot, "runtime");
    mkdirSync(runtimeDirectory, { recursive: true });
    writeFileSync(join(runtimeDirectory, "session-catalog.json"), JSON.stringify({
      activeSessionId: "stale-claude-session",
      sessions: [{ id: "stale-claude-session", startedAt: 1, cwd: process.cwd() }],
    }));

    const options = {
      agentName: "hudson-stale-resume",
      sessionId: "relay-hudson-stale-resume",
      cwd: process.cwd(),
      systemPrompt: "You are a test Claude relay agent.",
      runtimeDirectory,
      logsDirectory: join(tempRoot, "logs"),
      launchArgs: [],
    } as const;

    await expect(invokeClaudeStreamJsonAgent({
      ...options,
      prompt: "retry prompt",
      timeoutMs: 5_000,
    })).resolves.toEqual({
      output: "recovered: retry prompt",
      sessionId: "fresh-claude-session",
    });

    await shutdownClaudeStreamJsonAgent(options);
  });

  test("reset shutdown creates a missing runtime directory catalog", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-missing-runtime-test-"));
    tempPaths.add(tempRoot);
    const runtimeDirectory = join(tempRoot, "missing", "runtime");
    const options = {
      agentName: "hudson-missing-runtime",
      sessionId: "relay-hudson-missing-runtime",
      cwd: process.cwd(),
      systemPrompt: "You are a test Claude relay agent.",
      runtimeDirectory,
      logsDirectory: join(tempRoot, "logs"),
      launchArgs: [],
    } as const;

    await expect(shutdownClaudeStreamJsonAgent(options, { resetSession: true })).resolves.toBeUndefined();

    const catalog = JSON.parse(readFileSync(join(runtimeDirectory, "session-catalog.json"), "utf8")) as {
      activeSessionId?: string | null;
      sessions?: unknown[];
    };
    expect(catalog).toEqual({ activeSessionId: null, sessions: [] });
  });

  test("rejects completed stream-json turns with no visible output", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-empty-test-"));
    tempPaths.add(tempRoot);
    const fakeClaude = writeFakeClaudeExecutableWithResult(tempRoot, {
      type: "result",
      subtype: "success",
      result: "",
    });
    process.env.OPENSCOUT_CLAUDE_BIN = fakeClaude;
    process.env.PATH = [tempRoot, originalPath ?? ""].filter(Boolean).join(delimiter);

    const options = {
      agentName: "hudson-empty-result",
      sessionId: "relay-hudson-empty-result",
      cwd: process.cwd(),
      systemPrompt: "You are a test Claude relay agent.",
      runtimeDirectory: join(tempRoot, "runtime"),
      logsDirectory: join(tempRoot, "logs"),
      launchArgs: [],
    } as const;

    await ensureClaudeStreamJsonAgentOnline(options);
    await expect(invokeClaudeStreamJsonAgent({
      ...options,
      prompt: "trigger empty",
      timeoutMs: 5_000,
    })).rejects.toThrow("completed without broker-visible output");

    await shutdownClaudeStreamJsonAgent(options);
  });

  test("shutdown drains the in-flight init catalog write before resolving", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-drain-test-"));
    tempPaths.add(tempRoot);
    const fakeClaude = writeFakeClaudeExecutableWithSameChunkInit(tempRoot, "drained-claude-session");
    process.env.OPENSCOUT_CLAUDE_BIN = fakeClaude;
    process.env.PATH = [tempRoot, originalPath ?? ""].filter(Boolean).join(delimiter);

    const runtimeDirectory = join(tempRoot, "runtime");
    const options = {
      agentName: "hudson-catalog-drain",
      sessionId: "relay-hudson-catalog-drain",
      cwd: process.cwd(),
      systemPrompt: "You are a test Claude relay agent.",
      runtimeDirectory,
      logsDirectory: join(tempRoot, "logs"),
      launchArgs: [],
    } as const;

    await expect(invokeClaudeStreamJsonAgent({
      ...options,
      prompt: "drain prompt",
      timeoutMs: 5_000,
    })).resolves.toEqual({ output: "reply: drain prompt", sessionId: "drained-claude-session" });

    await shutdownClaudeStreamJsonAgent(options);

    const catalog = readCatalogFile(runtimeDirectory);
    expect(catalog.activeSessionId).toBe("drained-claude-session");
    expect(catalog.sessions.map((session) => session.id)).toEqual(["drained-claude-session"]);
    expect(readdirSync(runtimeDirectory).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  test("reset shutdown lands after a pending init catalog record", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-reset-order-test-"));
    tempPaths.add(tempRoot);
    const fakeClaude = writeFakeClaudeExecutableWithSameChunkInit(tempRoot, "ordered-claude-session");
    process.env.OPENSCOUT_CLAUDE_BIN = fakeClaude;
    process.env.PATH = [tempRoot, originalPath ?? ""].filter(Boolean).join(delimiter);

    const runtimeDirectory = join(tempRoot, "runtime");
    const options = {
      agentName: "hudson-catalog-reset-order",
      sessionId: "relay-hudson-catalog-reset-order",
      cwd: process.cwd(),
      systemPrompt: "You are a test Claude relay agent.",
      runtimeDirectory,
      logsDirectory: join(tempRoot, "logs"),
      launchArgs: [],
    } as const;

    await invokeClaudeStreamJsonAgent({ ...options, prompt: "order prompt", timeoutMs: 5_000 });
    await shutdownClaudeStreamJsonAgent(options, { resetSession: true });

    const catalog = readCatalogFile(runtimeDirectory);
    expect(catalog.activeSessionId).toBeNull();
    expect(catalog.sessions.map((session) => session.id)).toEqual(["ordered-claude-session"]);
  });

  // SIGINT ends a headless Claude, so the next turn runs in a new child while the
  // old one may still be writing. This old child leaves its last line cut short
  // and finishes it only after the new child has read the next prompt.
  test("a line the stopped child never finished stays out of the next child's output", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-cut-line-"));
    tempPaths.add(tempRoot);
    const executablePath = join(tempRoot, "claude");
    writeFileSync(executablePath, `#!/usr/bin/env bun
import readline from "node:readline";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const until = async (path) => { while (!existsSync(path)) await Bun.sleep(2); };
const line = (record) => JSON.stringify(record) + "\\n";
const resumed = args.includes("--resume");
const conversation = resumed ? JSON.parse(readFileSync("conversation", "utf8")) : [];
const stopResult = line({ type: "result", subtype: "error_during_execution", is_error: true });
let turn = "";
process.on("SIGINT", async () => {
  writeFileSync("cut-" + conversation.length, "");
  process.stdout.write(stopResult + stopResult.slice(0, 10));
  await until("read-" + (conversation.length + 1));
  process.stdout.write(stopResult.slice(10), () => {
    writeFileSync("finished-" + conversation.length, "");
    process.exit(130);
  });
});
for await (const input of readline.createInterface({ input: process.stdin })) {
  turn = JSON.parse(input).message.content;
  const before = conversation.length;
  conversation.push(turn);
  writeFileSync("conversation", JSON.stringify(conversation));
  appendFileSync("prompts", turn + "\\n");
  writeFileSync("read-" + conversation.length, "");
  if (existsSync("cut-" + before)) await until("finished-" + before);
  process.stdout.write(line({ type: "system", subtype: "init", session_id: "native" }));
  if (turn.startsWith("hold")) continue;
  process.stdout.write(turn === "fail" ? stopResult
    : line({ type: "result", session_id: "native", result: conversation.join(" > ") }));
}
`);
    chmodSync(executablePath, 0o755);
    process.env.OPENSCOUT_CLAUDE_BIN = executablePath;
    const options = {
      agentName: "cut-line",
      sessionId: `cut-line-${crypto.randomUUID()}`,
      cwd: tempRoot,
      systemPrompt: "test",
      runtimeDirectory: join(tempRoot, "runtime"),
      logsDirectory: join(tempRoot, "logs"),
    };
    const invoke = (prompt: string) => invokeClaudeStreamJsonAgent({ ...options, prompt, timeoutMs: 5_000 });
    const holdThenStop = async (prompt: string) => {
      const running = Promise.withResolvers<string>();
      const held = invokeClaudeStreamJsonAgent({ ...options, prompt, timeoutMs: 5_000, onNativeSession: running.resolve })
        .then(() => "completed", (error: Error) => error.message);
      expect(await Promise.race([running.promise, held])).toBe("native");
      await interruptClaudeStreamJsonAgent(options);
      expect(await held).toBe("error_during_execution");
    };
    try {
      await holdThenStop("hold 1");
      await holdThenStop("hold 2");
      expect(await invoke("next")).toMatchObject({ output: "hold 1 > hold 2 > next", sessionId: "native" });
      // The log starts the new child on its own line too, so its init survives.
      expect(readFileSync(join(options.logsDirectory, "stdout.log"), "utf8").split("\n")
        .filter((entry) => entry.includes('"init"')).map((entry) => JSON.parse(entry).session_id)).toEqual(["native", "native", "native"]);

      // An immediate failure of the next turn is still its own.
      await holdThenStop("hold 3");
      await expect(invoke("fail")).rejects.toThrow("error_during_execution");
      expect((await invoke("last")).output).toBe("hold 1 > hold 2 > next > hold 3 > fail > last");
      expect(readFileSync(join(tempRoot, "prompts"), "utf8").trim().split("\n"))
        .toEqual(["hold 1", "hold 2", "next", "hold 3", "fail", "last"]);
    } finally {
      await shutdownClaudeStreamJsonAgent(options);
    }
  });

  test("reports init catalog write failures instead of leaving them unhandled", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-catalog-error-test-"));
    tempPaths.add(tempRoot);
    const fakeClaude = writeFakeClaudeExecutableWithSameChunkInit(tempRoot, "unwritable-claude-session");
    process.env.OPENSCOUT_CLAUDE_BIN = fakeClaude;
    process.env.PATH = [tempRoot, originalPath ?? ""].filter(Boolean).join(delimiter);

    const runtimeDirectory = join(tempRoot, "runtime");
    const logsDirectory = join(tempRoot, "logs");
    // A directory where the catalog file belongs makes the atomic rename fail.
    mkdirSync(join(runtimeDirectory, "session-catalog.json"), { recursive: true });

    const options = {
      agentName: "hudson-catalog-error",
      sessionId: "relay-hudson-catalog-error",
      cwd: process.cwd(),
      systemPrompt: "You are a test Claude relay agent.",
      runtimeDirectory,
      logsDirectory,
      launchArgs: [],
    } as const;

    const originalConsoleError = console.error;
    const consoleErrors: string[] = [];
    console.error = (...args: unknown[]) => {
      consoleErrors.push(args.map(String).join(" "));
    };
    try {
      await expect(invokeClaudeStreamJsonAgent({
        ...options,
        prompt: "error prompt",
        timeoutMs: 5_000,
      })).resolves.toEqual({ output: "reply: error prompt", sessionId: "unwritable-claude-session" });
      await shutdownClaudeStreamJsonAgent(options);
    } finally {
      console.error = originalConsoleError;
    }

    expect(consoleErrors.some((line) => line.includes("failed to record Claude session unwritable-claude-session"))).toBe(true);
    expect(readFileSync(join(logsDirectory, "stderr.log"), "utf8")).toContain(
      "failed to record Claude session unwritable-claude-session in catalog for hudson-catalog-error",
    );
    expect(readdirSync(runtimeDirectory).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });
});

describe("buildClaudeStreamJsonSessionSnapshot", () => {
  test.each([["claude-opus-5-6", "text"], ["claude-opus-4-8", "reasoning"]])("a thinking block with text from %s reads as %s", (model, type) => {
    const event = (body: object) => JSON.stringify({ type: "stream_event", session_id: "s", event: body });
    const snapshot = buildClaudeStreamJsonSessionSnapshot([
      JSON.stringify({ type: "system", subtype: "init", session_id: "s", cwd: "/repo", model: "opus" }),
      event({ type: "message_start", message: { id: "m", model } }),
      event({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } }),
      event({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Both checks " } }),
      event({ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "pass." } }),
      event({ type: "content_block_stop", index: 0 }),
    ].join("\n"), { agentName: "a", sessionId: "relay", cwd: "/repo" }, "s");
    expect(snapshot?.turns[0]?.blocks.map(({ block }) => block)).toMatchObject([{ type, text: "Both checks pass.", status: "completed" }]);
  });

  test("projects reasoning and pending AskUserQuestion blocks from stream-json history", () => {
    const raw = [
      JSON.stringify({
        type: "system",
        subtype: "init",
        session_id: "claude-session-1",
        cwd: "/repo",
        model: "claude-sonnet-4-6",
      }),
      JSON.stringify({
        type: "stream_event",
        session_id: "claude-session-1",
        event: {
          type: "message_start",
          message: { id: "msg-1" },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        session_id: "claude-session-1",
        event: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "thinking", thinking: "" },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        session_id: "claude-session-1",
        event: {
          type: "content_block_delta",
          index: 0,
          delta: { type: "thinking_delta", thinking: "Need an answer." },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        session_id: "claude-session-1",
        event: { type: "content_block_stop", index: 0 },
      }),
      JSON.stringify({
        type: "stream_event",
        session_id: "claude-session-1",
        event: {
          type: "content_block_start",
          index: 1,
          content_block: {
            type: "tool_use",
            id: "toolu_question_1",
            name: "AskUserQuestion",
            input: {},
          },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        session_id: "claude-session-1",
        event: {
          type: "content_block_delta",
          index: 1,
          delta: {
            type: "input_json_delta",
            partial_json: "{\"questions\":[{\"header\":\"Mode\",\"question\":\"Choose one\",\"options\":[{\"label\":\"Ship\"},{\"label\":\"Wait\"}],\"multiSelect\":false}]}",
          },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        session_id: "claude-session-1",
        event: { type: "content_block_stop", index: 1 },
      }),
    ].join("\n");

    const snapshot = buildClaudeStreamJsonSessionSnapshot(raw, {
      agentName: "reviewer",
      sessionId: "relay-reviewer",
      cwd: "/repo",
    }, "claude-session-1");

    expect(snapshot).not.toBeNull();
    expect(snapshot?.session.model).toBe("claude-sonnet-4-6");
    expect(snapshot?.turns).toHaveLength(1);
    expect(snapshot?.turns[0]?.blocks).toHaveLength(2);
    expect(snapshot?.turns[0]?.blocks[0]?.block.type).toBe("reasoning");
    expect(snapshot?.turns[0]?.blocks[0]?.block.type === "reasoning" && snapshot.turns[0].blocks[0].block.text).toBe("Need an answer.");
    expect(snapshot?.turns[0]?.blocks[1]?.block.type).toBe("question");
    if (snapshot?.turns[0]?.blocks[1]?.block.type === "question") {
      expect(snapshot.turns[0].blocks[1].block.id).toBe("toolu_question_1");
      expect(snapshot.turns[0].blocks[1].block.questionStatus).toBe("awaiting_answer");
      expect(snapshot.turns[0].blocks[1].block.options.map((option) => option.label)).toEqual(["Ship", "Wait"]);
    }
  });

  test("ignores non-global history lines without a session id after the target session is known", () => {
    const raw = [
      JSON.stringify({
        type: "system",
        subtype: "init",
        session_id: "claude-session-1",
        cwd: "/repo",
        model: "claude-sonnet-4-6",
      }),
      JSON.stringify({
        type: "stream_event",
        event: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "wrong session bleed" },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        session_id: "claude-session-1",
        event: {
          type: "message_start",
          message: { id: "msg-1" },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        session_id: "claude-session-1",
        event: {
          type: "content_block_start",
          index: 0,
          content_block: { type: "text", text: "kept" },
        },
      }),
      JSON.stringify({
        type: "stream_event",
        session_id: "claude-session-1",
        event: {
          type: "content_block_stop",
          index: 0,
        },
      }),
    ].join("\n");

    const snapshot = buildClaudeStreamJsonSessionSnapshot(raw, {
      agentName: "reviewer",
      sessionId: "relay-reviewer",
      cwd: "/repo",
    }, "claude-session-1");

    expect(snapshot).not.toBeNull();
    expect(snapshot?.turns).toHaveLength(1);
    expect(snapshot?.turns[0]?.blocks).toHaveLength(1);
    expect(snapshot?.turns[0]?.blocks[0]?.block.type).toBe("text");
    expect(snapshot?.turns[0]?.blocks[0]?.block.type === "text" && snapshot.turns[0].blocks[0].block.text).toBe("kept");
  });
});

describe("claudeStreamJsonResumeArgs", () => {
  const exists = (ids: string[]) => (id: string) => ids.includes(id);

  test("a fork's first launch branches the source into the fork's id", () => {
    expect(claudeStreamJsonResumeArgs(null, { id: "fork-1", forkFrom: "parent-1" }, exists(["parent-1"])))
      .toEqual(["--resume", "parent-1", "--fork-session", "--session-id", "fork-1"]);
  });

  test("once the fork exists, a relaunch resumes the fork itself", () => {
    expect(claudeStreamJsonResumeArgs(null, { id: "fork-1", forkFrom: "parent-1" }, exists(["parent-1", "fork-1"])))
      .toEqual(["--resume", "fork-1"]);
  });

  test("the worker's own catalog wins over the endpoint's native session", () => {
    expect(claudeStreamJsonResumeArgs("fork-1", { id: "fork-1", forkFrom: "parent-1" }, exists([])))
      .toEqual(["--resume", "fork-1"]);
  });

  test("an exact session resumes its native id, and an agent card keeps its catalog", () => {
    expect(claudeStreamJsonResumeArgs(null, { id: "native-1" }, exists(["native-1"]))).toEqual(["--resume", "native-1"]);
    // A missing exact session is resumed anyway, so it fails instead of starting fresh.
    expect(claudeStreamJsonResumeArgs(null, { id: "native-1" }, exists([]))).toEqual(["--resume", "native-1"]);
    expect(claudeStreamJsonResumeArgs(null, undefined, exists([]))).toEqual([]);
  });
});
