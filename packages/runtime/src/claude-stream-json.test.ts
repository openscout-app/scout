import { afterEach, describe, expect, spyOn, test } from "bun:test";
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
  getClaudeStreamJsonAgentSnapshot,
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
writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ token: process.env.CLAUDE_CODE_OAUTH_TOKEN ?? null, dialog: process.env.OPENSCOUT_PERMISSION_DIALOG ?? null, argv: process.argv }));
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

  test("an attached Claude session gets one introduction and returns both answers", () => withoutSignIn(async () => {
    const { buildClaudeEndpointSessionOptions, invokeLocalAgentEndpoint } = await import("./local-agents.js");
    const { promoteLocalEndpointProviderSession } = await import("./broker-local-endpoint-resolver.js");
    const root = mkdtempSync(join(tmpdir(), "scout-claude-introduction-"));
    tempPaths.add(root);
    const saved = process.env.OPENSCOUT_SUPPORT_DIRECTORY;
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = root;
    process.env.OPENSCOUT_CLAUDE_BIN = writeFakeClaudeExecutable(root);
    process.env.PATH = [root, originalPath ?? ""].join(delimiter);
    const endpoint = {
      id: "endpoint-1", agentId: "test-claude", nodeId: "node-1", harness: "claude", state: "idle",
      transport: "claude_stream_json", cwd: root, sessionId: "scout-route", metadata: { sessionBacked: true },
    } as const;
    const request = {
      id: "inv-1", requesterId: "peer", requesterNodeId: "node-1", targetAgentId: endpoint.agentId,
      action: "consult", task: "first", conversationId: "dm.peer", messageId: "msg-1",
      ensureAwake: true, stream: false, createdAt: 1, timeoutMs: 5_000,
    } as const;
    try {
      const first = await invokeLocalAgentEndpoint(endpoint, request);
      expect(first.output).toContain("Scout connects agents");
      expect(first.externalSessionId).toBe("claude-test-session");
      const next = promoteLocalEndpointProviderSession(endpoint, first);
      const second = await invokeLocalAgentEndpoint(next, { ...request, id: "inv-2", messageId: "msg-2", task: "second", execution: { session: "new" } });
      expect(second.output).toBe("reply 2: second\n\n(From @peer through Scout. Your final answer is the reply.)");
      expect(second.externalSessionId).toBe(first.externalSessionId);
    } finally {
      await shutdownClaudeStreamJsonAgent(buildClaudeEndpointSessionOptions(endpoint));
      if (saved === undefined) delete process.env.OPENSCOUT_SUPPORT_DIRECTORY;
      else process.env.OPENSCOUT_SUPPORT_DIRECTORY = saved;
    }
  }));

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
    // Its permission hook reads this: no terminal is behind the session.
    expect(seen.dialog).toBe("none");
    await shutdownClaudeStreamJsonAgent(options);
  }));

  test.each([
    ["no policy file", undefined, [], []],
    ["a workspace grant and no ceiling", { version: 1, grants: [{ scope: "project", path: "/", level: "workspace" }] }, ["--permission-mode", "bypassPermissions"], ["--permission-mode", "bypassPermissions"]],
    ["a ceiling over a flag", { version: 1, ceiling: "workspace" }, ["--dangerously-skip-permissions"], ["--permission-mode", "acceptEdits"]],
    ["a ceiling over the operator's Claude settings", { version: 1, ceiling: "ask" }, [], ["--permission-mode", "default"]],
    ["an invalid policy file", { version: 1, ceiling: "strict" }, ["--permission-mode", "auto"], ["--permission-mode", "default"]],
  ] as const)("starts Claude in the mode the operator chose, or the policy's ceiling: %s", (_, document, launchArgs, expected) => withoutSignIn(async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-claude-mode-"));
    tempPaths.add(tempRoot);
    const probe = writeCredentialProbe(tempRoot, "echo fake-stream-json-token");
    const claudeHome = join(tempRoot, "claude-home");
    mkdirSync(claudeHome);
    writeFileSync(join(claudeHome, "settings.json"), JSON.stringify({ permissions: { defaultMode: "bypassPermissions" } }));
    if (document) writeFileSync(join(tempRoot, "continuation-policy.json"), JSON.stringify(document));
    const previousHome = process.env.OPENSCOUT_HOME;
    process.env.OPENSCOUT_HOME = tempRoot;
    process.env.CLAUDE_CONFIG_DIR = claudeHome;
    const options = {
      agentName: "mode-agent",
      sessionId: `mode-${crypto.randomUUID()}`,
      cwd: tempRoot,
      systemPrompt: "test",
      runtimeDirectory: join(tempRoot, "runtime"),
      logsDirectory: join(tempRoot, "logs"),
      launchArgs: [...launchArgs],
    };
    try {
      await invokeClaudeStreamJsonAgent({ ...options, prompt: "go", timeoutMs: 5_000 });
      const { argv } = JSON.parse(readFileSync(probe.seen, "utf8")) as { argv: string[] };
      const at = argv.indexOf("--permission-mode");
      expect(at === -1 ? [] : argv.slice(at, at + 2)).toEqual([...expected]);
      expect(argv).not.toContain("--dangerously-skip-permissions");
      await shutdownClaudeStreamJsonAgent(options);
    } finally {
      delete process.env.CLAUDE_CONFIG_DIR;
      if (previousHome === undefined) delete process.env.OPENSCOUT_HOME;
      else process.env.OPENSCOUT_HOME = previousHome;
    }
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

  test("a failed Claude resume introduces Scout on the fresh retry, then sends only the hint", () => withoutSignIn(async () => {
    const { buildClaudeEndpointSessionOptions, invokeLocalAgentEndpoint } = await import("./local-agents.js");
    const { promoteLocalEndpointProviderSession } = await import("./broker-local-endpoint-resolver.js");
    const root = mkdtempSync(join(tmpdir(), "scout-claude-retry-"));
    tempPaths.add(root);
    const saved = process.env.OPENSCOUT_SUPPORT_DIRECTORY;
    process.env.OPENSCOUT_SUPPORT_DIRECTORY = root;
    process.env.OPENSCOUT_CLAUDE_BIN = writeFakeClaudeExecutableWithStaleResumeRecovery(root);
    process.env.PATH = [root, originalPath ?? ""].join(delimiter);
    const sessionId = "stale-claude-session";
    const endpoint = {
      id: "ep", agentId: "retry-agent", nodeId: "node", harness: "claude", state: "idle",
      transport: "claude_stream_json", cwd: root, sessionId: "route", metadata: {
        sessionBacked: true, externalSessionId: sessionId,
        scoutIntroduction: { sessionId, version: 1, harness: "claude", via: "claude_stream_json" },
      },
    } as const;
    const request = {
      id: "inv-1", requesterId: "peer", requesterNodeId: "node", targetAgentId: endpoint.agentId,
      action: "consult", task: "retry", conversationId: "dm", messageId: "msg-1",
      ensureAwake: true, stream: false, createdAt: 1,
    } as const;
    const options = buildClaudeEndpointSessionOptions(endpoint);
    try {
      mkdirSync(options.runtimeDirectory, { recursive: true });
      writeFileSync(join(options.runtimeDirectory, "session-catalog.json"), JSON.stringify({
        activeSessionId: sessionId, sessions: [{ id: sessionId, startedAt: 1, cwd: root }],
      }));
      const result = await invokeLocalAgentEndpoint(endpoint, request);
      expect(result.output).toContain("recovered: retry\n\n(From @peer through Scout. Scout connects agents.");
      expect(result.metadata?.scoutIntroduction).toMatchObject({ sessionId: "fresh-claude-session" });
      const next = promoteLocalEndpointProviderSession(endpoint, result);
      const follow = await invokeLocalAgentEndpoint(next, { ...request, id: "inv-2", task: "again", messageId: "msg-2" });
      expect(follow.output).toBe("recovered: again\n\n(From @peer through Scout. Your final answer is the reply.)");
    } finally {
      await shutdownClaudeStreamJsonAgent(options);
      if (saved === undefined) delete process.env.OPENSCOUT_SUPPORT_DIRECTORY;
      else process.env.OPENSCOUT_SUPPORT_DIRECTORY = saved;
    }
  }));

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

  // Keeps each conversation on disk by ID, as Claude does. When asked to resume
  // one that is gone it says so but keeps running, and would answer the prompt
  // after that with no context: the worst case for a prompt still in the queue.
  // A "misresume" file makes a resumed child open conversation "different".
  function interruptibleClaude(overrides: { launchArgs?: string[]; nativeSession?: { id: string; forkFrom?: string } } = {}, named: boolean | "as it stops" = true) {
    const root = mkdtempSync(join(tmpdir(), "openscout-claude-interrupted-"));
    tempPaths.add(root);
    writeFileSync(join(root, "claude"), `#!/usr/bin/env bun
import readline from "node:readline";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const flag = (name) => args.includes(name) ? args[args.indexOf(name) + 1] : null;
const out = (record) => console.log(JSON.stringify(record));
const log = (entry) => appendFileSync("wire.jsonl", JSON.stringify(entry) + "\\n");
const failure = (...errors) => ({ type: "result", subtype: "error_during_execution", is_error: true, errors });
const resume = flag("--resume");
const id = resume && !args.includes("--fork-session") ? resume : flag("--session-id") ?? crypto.randomUUID();
const gone = resume !== null && !existsSync(resume + ".saved");
const missing = failure("No conversation found with session ID: " + resume);
const conversation = resume && !gone ? JSON.parse(readFileSync(resume + ".saved", "utf8")) : [];
const init = (session_id) => out({ type: "system", subtype: "init", session_id });
let reported = false;
log({ launch: args });
const misresume = () => resume && existsSync("misresume") ? readFileSync("misresume", "utf8") : null;
process.on("SIGINT", () => {
  if (existsSync("slow-to-stop")) return;
  if (${named === "as it stops"}) init(misresume() ? "different" : id);
  out(gone && !reported ? missing : failure());
  process.exit(130);
});
for await (const line of readline.createInterface({ input: process.stdin })) {
  const text = JSON.parse(line).message.content;
  log({ prompt: text });
  if (gone && !reported) {
    if (text === "hold") continue;
    reported = true;
    out(missing);
    continue;
  }
  conversation.push(text);
  if (!args.includes("--no-session-persistence")) writeFileSync(id + ".saved", JSON.stringify(conversation));
  const how = misresume();
  if (how === "stderr") { console.error("No conversation found with session ID: " + resume); process.exit(1); }
  if (how === "init") init("different");
  if (how === "result") { out({ type: "result", result: "plausible", session_id: "different" }); continue; }
  if (how === "failure") { out({ ...failure("the real reason"), session_id: "different" }); continue; }
  if (how === "one chunk") {
    const record = { type: "result", result: "plausible", session_id: "different" };
    process.stdout.write([record, { type: "system", subtype: "init", session_id: "different" }, record].map((r) => JSON.stringify(r) + "\\n").join(""));
    continue;
  }
  if (!how && (${named === true} || (${named === "as it stops"} && resume))) init(id);
  if (text === "crash") process.exit(1);
  if (text === "hold") continue;
  out(text === "fail" ? failure("the real reason") : { type: "result", result: conversation.join(" > ") });
}
`);
    chmodSync(join(root, "claude"), 0o755);
    process.env.OPENSCOUT_CLAUDE_BIN = join(root, "claude");
    const options = {
      agentName: "interrupted-agent",
      sessionId: `interrupted-${crypto.randomUUID()}`,
      cwd: root,
      systemPrompt: "test",
      runtimeDirectory: join(root, "runtime"),
      logsDirectory: join(root, "logs"),
      ...overrides,
    };
    // Only whole lines: this can read the file while the child is writing it.
    const wire = () => existsSync(join(root, "wire.jsonl"))
      ? readFileSync(join(root, "wire.jsonl"), "utf8").split("\n").slice(0, -1).map((line) => JSON.parse(line) as { launch?: string[]; prompt?: string })
      : [];
    const prompts = () => wire().flatMap((entry) => entry.prompt ? [entry.prompt] : []);
    const ask = (prompt: string, changes: { systemPrompt?: string; sessionId?: string } = {}) =>
      invokeClaudeStreamJsonAgent({ ...options, ...changes, prompt, timeoutMs: 5_000 }).then((result) => result.output, (error: Error) => `refused: ${error.message}`);
    return {
      root, options, ask, prompts,
      launches: () => wire().flatMap((entry) => entry.launch ? [entry.launch] : []),
      // macOS refuses to signal a child that has exited but is not yet reaped, and
      // that failure is still reported. What the shutdown records has to land anyway.
      shutdown: (how: { resetSession: boolean }, session = options) => shutdownClaudeStreamJsonAgent(session, how)
        .catch((error) => expect(String(error)).toContain("EPERM")),
      savedIds: () => readdirSync(root).filter((name) => name.endsWith(".saved")).map((name) => name.slice(0, -".saved".length)),
      /** Runs "hold" until Claude has read it (and named it, if it does), then stops it. */
      async holdThenStop(stop: () => Promise<void> = () => interruptClaudeStreamJsonAgent(options), session = options) {
        const reads = prompts().length;
        const init = Promise.withResolvers<string>();
        const held = invokeClaudeStreamJsonAgent({ ...session, prompt: "hold", timeoutMs: 5_000, onNativeSession: init.resolve })
          .then((result) => result.output, (error: Error) => error.message);
        while (prompts().length === reads) await Bun.sleep(2);
        if (named === true) await Promise.race([init.promise, held]);
        await stop();
        return { held };
      },
    };
  }

  const recovery = "Start a new session.*scout down interrupted-agent";
  const notSent = new RegExp(`last turn was stopped.*cannot be resumed.*No prompt was sent.*${recovery}`);
  // Claude read this one, so the refusal must not say otherwise.
  const sentInVain = new RegExp(`last turn was stopped.*cannot be resumed: .*This prompt was sent.*may have acted on it.*${recovery}`);

  test.each([
    { why: "it is not saved", launchArgs: ["--no-session-persistence"], named: true, by: "an interrupt" },
    { why: "it is not saved", launchArgs: ["--no-session-persistence"], named: true, by: "a shutdown that keeps the session" },
    { why: "Claude never named it", launchArgs: [], named: false, by: "an interrupt" },
    { why: "its saved copy is gone", launchArgs: [], named: true, by: "an interrupt" },
  ])("a conversation stopped mid-turn by $by is never replaced by an empty one when $why", async ({ why, launchArgs, named, by }) => {
    const claude = interruptibleClaude({ launchArgs }, named);
    const { options, ask } = claude;
    expect(await ask("before")).toBe("before");
    const { held } = await claude.holdThenStop(by === "an interrupt" ? undefined : () => shutdownClaudeStreamJsonAgent(options));
    if (why === "its saved copy is gone") for (const id of claude.savedIds()) rmSync(join(claude.root, `${id}.saved`));

    // Both queued prompts learn why, and so does one sent through a new session
    // object, which the runtime creates when the configuration differs.
    // Only a resume can show that a saved copy is gone, so that one is tried, once.
    const tried = why === "its saved copy is gone";
    const [next, last] = await Promise.all([ask("next"), ask("last")]);
    expect(next).toMatch(tried ? sentInVain : notSent);
    expect(last).toMatch(notSent);
    expect(await ask("later", { systemPrompt: "changed" })).toMatch(notSent);
    await held;
    expect(claude.prompts()).toEqual(["before", "hold", ...(tried ? ["next"] : [])]);
    expect(claude.launches()).toHaveLength(tried ? 2 : 1);

    // The way out the message names: a reset lets the agent start over.
    await claude.shutdown({ resetSession: true });
    expect(await ask("fresh")).toBe("fresh");
    await shutdownClaudeStreamJsonAgent(options);
  });

  test.each([
    { why: "Claude named it", nativeSession: undefined, named: true },
    { why: "Claude named it only as it stopped", nativeSession: undefined, named: "as it stops" },
    { why: "Scout named the fork", nativeSession: { id: "fork", forkFrom: "source" }, named: false },
  ] as const)("a saved conversation stopped mid-turn goes on under its own ID when $why", async ({ nativeSession, named }) => {
    const claude = interruptibleClaude({ nativeSession }, named);
    const { options, ask } = claude;
    writeFileSync(join(claude.root, "source.saved"), JSON.stringify(["source"]));
    const { held } = await claude.holdThenStop();
    await held;
    const past = nativeSession ? "source > hold" : "hold";
    const [id] = claude.savedIds().filter((name) => name !== "source");
    // A child that dies without a result settles nothing. A failure Claude
    // reports for the next prompt is that prompt's own.
    expect(await ask("crash")).toMatch(new RegExp(`exited with code 1 while it resumed conversation ${id}.*may have run in part.*Ask again`));
    expect(await ask("fail")).toBe("refused: the real reason");
    expect(await ask("next")).toBe(`${past} > crash > fail > next`);
    const resumes = claude.launches().slice(1).map((args) => args.slice(args.indexOf("--resume")));
    expect(resumes).toEqual([["--resume", id!], ["--resume", id!]]);
    await shutdownClaudeStreamJsonAgent(options);
    const catalog = readCatalogFile(options.runtimeDirectory);
    expect(catalog.activeSessionId).toBe(id!);
    // Claude never confirmed the fork's ID, so its next child is checked as well.
    expect("interrupted" in catalog).toBe(Boolean(nativeSession));

    // The stop is settled: a later cold start treats a stale ID as it always has.
    if (!nativeSession) {
      rmSync(join(claude.root, `${id}.saved`));
      expect(await ask("cold")).toBe("cold");
    }
    expect(claude.prompts().filter((prompt) => prompt !== "cold")).toEqual(["hold", "crash", "fail", "next"]);
    await shutdownClaudeStreamJsonAgent(options);
  });

  test("a prompt stopped while its stale session is failing to resume does not run again", async () => {
    const claude = interruptibleClaude({}, false);
    mkdirSync(claude.options.runtimeDirectory, { recursive: true });
    writeFileSync(join(claude.options.runtimeDirectory, "session-catalog.json"), JSON.stringify({
      activeSessionId: "stale", sessions: [{ id: "stale", startedAt: 1, cwd: claude.root }],
    }));
    const { held } = await claude.holdThenStop();
    expect(await held).toContain("No conversation found");
    expect(claude.prompts()).toEqual(["hold"]);
    expect(await claude.ask("next")).toMatch(sentInVain);
    await shutdownClaudeStreamJsonAgent(claude.options);
  });

  test.each([
    { how: "init", fork: false },
    { how: "init", fork: true },
    { how: "result", fork: false },
    { how: "failure", fork: false },
    { how: "one chunk", fork: false },
    { how: "stderr", fork: false },
  ])("a resume that opens another conversation gets one prompt and no more (by $how, fork $fork)", async ({ how, fork }) => {
    const claude = interruptibleClaude(fork ? { nativeSession: { id: "fork", forkFrom: "source" } } : {}, !fork);
    const { options, ask, prompts, root } = claude;
    if (fork) writeFileSync(join(root, "source.saved"), "[]");
    await (await claude.holdThenStop()).held;
    const [id] = claude.savedIds().filter((name) => name !== "source");
    writeFileSync(join(root, "misresume"), how);

    const published: string[] = [];
    const next = invokeClaudeStreamJsonAgent({ ...options, prompt: "next", timeoutMs: 5_000, onNativeSession: (seen) => { published.push(seen); } })
      .then(() => "answered", (error: Error) => error.message);
    const [first, second] = await Promise.all([next, ask("last")]);
    expect(first).toMatch(sentInVain);
    if (how !== "stderr") expect(first).toContain(`conversation ${id} cannot be resumed: Claude opened conversation different instead`);
    if (how === "failure") expect(first).toContain("the real reason");
    expect(second).toMatch(notSent);
    expect(await ask("later", { systemPrompt: "changed" })).toMatch(notSent);
    expect(prompts()).toEqual(["hold", "next"]);
    expect(claude.launches()).toHaveLength(2);

    // Nothing takes the other conversation for this session's.
    await claude.shutdown({ resetSession: false });
    expect(published).toEqual([]);
    expect(readCatalogFile(options.runtimeDirectory).activeSessionId).toBe(id!);
    const seen = [readFileSync(join(options.runtimeDirectory, "session-catalog.json"), "utf8"), JSON.stringify(await getClaudeStreamJsonAgentSnapshot(options))];
    for (const record of seen) expect(record).not.toMatch(/different|plausible/);

    rmSync(join(root, "misresume"));
    await claude.shutdown({ resetSession: true });
    if (!fork) expect(await ask("fresh")).toBe("fresh");
    await shutdownClaudeStreamJsonAgent(options);
  });

  test("a resumed conversation Claude has not named yet stays under watch", async () => {
    const claude = interruptibleClaude({ nativeSession: { id: "fork", forkFrom: "source" } }, false);
    writeFileSync(join(claude.root, "source.saved"), JSON.stringify(["source"]));
    await (await claude.holdThenStop()).held;
    expect(await claude.ask("next")).toBe("source > hold > next");
    writeFileSync(join(claude.root, "misresume"), "init");
    const replies = await Promise.all([claude.ask("wrong"), claude.ask("last")]);
    expect(replies[0]).toMatch(sentInVain);
    expect(replies[1]).toMatch(notSent);
    expect(claude.prompts()).toEqual(["hold", "next", "wrong"]);
    expect(claude.launches()).toHaveLength(2);
    await shutdownClaudeStreamJsonAgent(claude.options);
  });

  test.each([
    { then: "its saved copy goes", named: true },
    { then: "it opened another conversation", named: "as it stops" },
  ] as const)("a resuming turn that is stopped too leaves the resume unproven when $then", async ({ then, named }) => {
    const claude = interruptibleClaude({}, named);
    await (await claude.holdThenStop()).held;
    const [id] = claude.savedIds();
    if (named !== true) writeFileSync(join(claude.root, "misresume"), "as it stops");
    await (await claude.holdThenStop()).held;
    if (named === true) rmSync(join(claude.root, `${id}.saved`));
    expect(await claude.ask("next")).toMatch(named === true ? sentInVain : notSent);
    expect(await claude.ask("last")).toMatch(notSent);
    await claude.shutdown({ resetSession: false });
    expect(readCatalogFile(claude.options.runtimeDirectory).activeSessionId).toBe(id!);
  });

  test("sessions that share a catalog each keep their own stopped conversation", async () => {
    const claude = interruptibleClaude({ launchArgs: ["--no-session-persistence"] }, false);
    const other = { ...claude.options, sessionId: `other-${crypto.randomUUID()}` };
    await (await claude.holdThenStop()).held;
    await (await claude.holdThenStop(() => interruptClaudeStreamJsonAgent(other), other)).held;
    // Starting one over leaves the other bound to the conversation it lost.
    await claude.shutdown({ resetSession: true }, other);
    expect(await claude.ask("fresh", other)).toBe("fresh");
    expect(await claude.ask("next")).toMatch(notSent);
    await shutdownClaudeStreamJsonAgent(other);
  });

  test("a stop the catalog cannot record still holds the session to its conversation", async () => {
    const claude = interruptibleClaude();
    // A directory where the catalog file belongs makes every write fail.
    const catalogPath = join(claude.options.runtimeDirectory, "session-catalog.json");
    mkdirSync(catalogPath, { recursive: true });
    // The runtime can stop a turn a second time, after an online check, while the
    // child is still on its way out. The first stop knew the conversation.
    writeFileSync(join(claude.root, "slow-to-stop"), "");
    const stopTwice = async () => {
      await interruptClaudeStreamJsonAgent(claude.options);
      await ensureClaudeStreamJsonAgentOnline(claude.options);
      await claude.shutdown({ resetSession: false });
    };
    const errors = spyOn(console, "error").mockImplementation(() => undefined);
    try {
      await (await claude.holdThenStop(stopTwice)).held;
      expect(await claude.ask("next", { systemPrompt: "changed" })).toBe("hold > next");
      await (await claude.holdThenStop(stopTwice)).held;
      // Once Claude says the conversation is gone, no later prompt tries it.
      for (const id of claude.savedIds()) rmSync(join(claude.root, `${id}.saved`));
      const replies = await Promise.all([claude.ask("gone"), claude.ask("last")]);
      expect(replies[0]).toMatch(sentInVain);
      expect(replies[1]).toMatch(notSent);
      expect(claude.prompts()).toEqual(["hold", "next", "hold", "gone"]);
      rmSync(catalogPath, { recursive: true });
      await claude.shutdown({ resetSession: true });
      expect(await claude.ask("fresh")).toBe("fresh");
    } finally {
      errors.mockRestore();
      await shutdownClaudeStreamJsonAgent(claude.options);
    }
  });

  test("a reset lands even when the stopped child has only just exited", async () => {
    const claude = interruptibleClaude({ launchArgs: ["--no-session-persistence"] });
    const { held } = await claude.holdThenStop(async () => {
      await interruptClaudeStreamJsonAgent(claude.options);
      // The child exits while this process is busy, so nothing has reaped it yet.
      Bun.sleepSync(300);
      await claude.shutdown({ resetSession: true });
    });
    await held;
    expect(await claude.ask("fresh")).toBe("fresh");
    await shutdownClaudeStreamJsonAgent(claude.options);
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
