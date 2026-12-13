import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { invokeKimiAcpAgent } from "./kimi-acp-invocation.js";
import { shutdownAllAcpAgentSessions, shutdownAcpAgentSession } from "./acp-agent-invocation.js";

const originalKimiCliBin = process.env.KIMI_CLI_BIN;
const originalLog = process.env.OPENSCOUT_TEST_KIMI_LOG;
const originalMode = process.env.OPENSCOUT_TEST_KIMI_MODE;
const tempDirs = new Set<string>();

afterEach(async () => {
  await shutdownAllAcpAgentSessions();
  if (originalKimiCliBin === undefined) delete process.env.KIMI_CLI_BIN;
  else process.env.KIMI_CLI_BIN = originalKimiCliBin;
  if (originalLog === undefined) delete process.env.OPENSCOUT_TEST_KIMI_LOG;
  else process.env.OPENSCOUT_TEST_KIMI_LOG = originalLog;
  if (originalMode === undefined) delete process.env.OPENSCOUT_TEST_KIMI_MODE;
  else process.env.OPENSCOUT_TEST_KIMI_MODE = originalMode;
  for (const directory of tempDirs) rmSync(directory, { recursive: true, force: true });
  tempDirs.clear();
});

describe("invokeKimiAcpAgent", () => {
  test("keeps Kimi attached and cold-loads its provider session after detachment", async () => {
    const directory = mkdtempSync(join(tmpdir(), "openscout-kimi-acp-"));
    tempDirs.add(directory);
    const logPath = join(directory, "kimi.log");
    const kimiPath = join(directory, "kimi");
    writeFileSync(kimiPath, `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
import readline from "node:readline";

const logPath = process.env.OPENSCOUT_TEST_KIMI_LOG;
appendFileSync(logPath, \`argv:\${process.argv.slice(2).join(" ")}\\n\`);
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let promptRequestId = null;
for await (const line of rl) {
  const message = JSON.parse(line);
  const { id, method } = message;
  const params = message.params ?? {};
  if (method) appendFileSync(logPath, method + ":" + (params.sessionId ?? "") + "\\n");
  if (method === "initialize") {
    console.log(JSON.stringify({
      jsonrpc: "2.0", id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { promptCapabilities: { image: true }, sessionCapabilities: { close: {} }, loadSession: true },
        agentInfo: { name: "Kimi Code CLI", version: "test" },
        authMethods: [{ id: "login" }]
      }
    }));
  } else if (method === "authenticate") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
  } else if (method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: "fake-kimi-session" } }));
  } else if (method === "session/load") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
  } else if (method === "session/prompt") {
    promptRequestId = id;
    console.log(JSON.stringify({
      jsonrpc: "2.0", method: "session/update",
      params: { sessionId: params.sessionId, update: {
        sessionUpdate: "tool_call", toolCallId: "kimi-tool-1",
        title: "Write proof file", kind: "edit", status: "pending"
      } }
    }));
    console.log(JSON.stringify({
      jsonrpc: "2.0", id: "kimi-permission-1", method: "session/request_permission",
      params: {
        sessionId: params.sessionId,
        toolCall: { toolCallId: "kimi-tool-1", title: "Write proof file", status: "pending" },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" }
        ]
      }
    }));
  } else if (id === "kimi-permission-1" && message.result) {
    appendFileSync(logPath, "permission:" + JSON.stringify(message.result) + "\\n");
    console.log(JSON.stringify({
      jsonrpc: "2.0", method: "session/update",
      params: { sessionId: "fake-kimi-session", update: {
        sessionUpdate: "tool_call_update", toolCallId: "kimi-tool-1",
        status: "completed", content: [{ type: "content", content: { type: "text", text: "written" } }]
      } }
    }));
    console.log(JSON.stringify({
      jsonrpc: "2.0", method: "session/update",
      params: { sessionId: "fake-kimi-session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "kimi-acp-ok" } } }
    }));
    console.log(JSON.stringify({ jsonrpc: "2.0", id: promptRequestId, result: { stopReason: "end_turn" } }));
  } else if (method === "session/close") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
  }
}
`, "utf8");
    chmodSync(kimiPath, 0o755);
    process.env.KIMI_CLI_BIN = kimiPath;
    process.env.OPENSCOUT_TEST_KIMI_LOG = logPath;

    const result = await invokeKimiAcpAgent({
      sessionId: "kimi-runtime-test",
      cwd: directory,
      prompt: "reply",
      timeoutMs: 2_000,
    });

    expect(result.output).toContain("kimi-acp-ok");
    expect(result.sessionId).toBe("fake-kimi-session");
    expect(result.metadata).toMatchObject({ adapterType: "kimi-acp" });
    const initialLog = readFileSync(logPath, "utf8");
    expect(initialLog).toContain("argv:acp");
    expect(initialLog).toContain('permission:{"outcome":{"outcome":"selected","optionId":"allow-once"}}');
    expect(initialLog).not.toContain("session/close:");

    await shutdownAcpAgentSession({
      adapterType: "kimi-acp",
      sessionId: "kimi-runtime-test",
    });
    await invokeKimiAcpAgent({
      sessionId: "kimi-runtime-test",
      resumeSessionId: result.sessionId,
      cwd: directory,
      prompt: "reply after restart",
      timeoutMs: 2_000,
    });

    const log = readFileSync(logPath, "utf8");
    expect(log.match(/initialize:/g)).toHaveLength(2);
    expect(log.match(/session\/new:/g)).toHaveLength(1);
    expect(log).toContain("session/load:fake-kimi-session");
    expect(log.match(/permission:/g)).toHaveLength(2);
    expect(log).toContain("session/close:");
  });

  // A Kimi turn goes quiet after an approved tool while the model writes its
  // answer. The turn must wait for that answer, and a Kimi process that dies
  // in that gap must fail the invocation with its error, never complete it.
  function writeQuietAfterToolKimi(directory: string): string {
    const kimiPath = join(directory, "kimi");
    writeFileSync(kimiPath, `#!/usr/bin/env bun
import { writeSync } from "node:fs";
import readline from "node:readline";

const mode = process.env.OPENSCOUT_TEST_KIMI_MODE;
const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
const update = (update) => send({ method: "session/update", params: { sessionId: "quiet-kimi-session", update } });
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let promptRequestId = null;
for await (const line of rl) {
  const message = JSON.parse(line);
  const { id, method } = message;
  if (method === "initialize") {
    send({ id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "Kimi Code CLI", version: "test" }, authMethods: [{ id: "login" }] } });
  } else if (method === "authenticate") {
    send({ id, result: {} });
  } else if (method === "session/new") {
    send({ id, result: { sessionId: "quiet-kimi-session" } });
  } else if (method === "session/prompt") {
    promptRequestId = id;
    update({ sessionUpdate: "tool_call", toolCallId: "ls-1", title: "ls", kind: "execute", status: "pending" });
    send({
      id: "quiet-permission-1", method: "session/request_permission",
      params: {
        sessionId: "quiet-kimi-session",
        toolCall: { toolCallId: "ls-1", title: "ls", status: "pending" },
        options: [
          { optionId: "allow-once", name: "Approve once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" }
        ]
      }
    });
  } else if (id === "quiet-permission-1" && message.result) {
    const outcome = message.result.outcome;
    if (outcome?.outcome !== "selected" || outcome?.optionId !== "allow-once") {
      send({ id: promptRequestId, error: { code: -32000, message: "unexpected permission outcome: " + JSON.stringify(outcome) } });
      continue;
    }
    update({ sessionUpdate: "tool_call_update", toolCallId: "ls-1", status: "completed" });
    // The next model step streams nothing for a while.
    await new Promise((resolve) => setTimeout(resolve, 400));
    if (mode === "exit") {
      writeSync(2, "kimi: upstream connection reset\\n");
      process.exit(3);
    }
    if (mode === "rpc-error") {
      send({ id: promptRequestId, error: { code: -32000, message: "upstream model failed after tool" } });
      continue;
    }
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "final answer after the tool" } });
    send({ id: promptRequestId, result: { stopReason: "end_turn" } });
  }
}
`, "utf8");
    chmodSync(kimiPath, 0o755);
    return kimiPath;
  }

  test("waits through a quiet step after an approved tool for the final answer", async () => {
    const directory = mkdtempSync(join(tmpdir(), "openscout-kimi-acp-quiet-"));
    tempDirs.add(directory);
    process.env.KIMI_CLI_BIN = writeQuietAfterToolKimi(directory);
    process.env.OPENSCOUT_TEST_KIMI_MODE = "finish";

    const result = await invokeKimiAcpAgent({
      sessionId: "kimi-quiet-finish",
      cwd: directory,
      prompt: "explain, then run ls",
      timeoutMs: 5_000,
    });

    expect(result.output).toBe("final answer after the tool");
    expect(result.sessionId).toBe("quiet-kimi-session");
  });

  test("fails with Kimi's error when the process exits before its final answer", async () => {
    const directory = mkdtempSync(join(tmpdir(), "openscout-kimi-acp-exit-"));
    tempDirs.add(directory);
    process.env.KIMI_CLI_BIN = writeQuietAfterToolKimi(directory);
    process.env.OPENSCOUT_TEST_KIMI_MODE = "exit";

    const invocation = invokeKimiAcpAgent({
      sessionId: "kimi-quiet-exit",
      cwd: directory,
      prompt: "explain, then run ls",
      timeoutMs: 5_000,
    });

    await expect(invocation).rejects.toThrow(/ACP agent exited with code 3.*upstream connection reset/);
  });

  test("fails when session/prompt returns an RPC error after an approved tool", async () => {
    const directory = mkdtempSync(join(tmpdir(), "openscout-kimi-acp-rpc-error-"));
    tempDirs.add(directory);
    process.env.KIMI_CLI_BIN = writeQuietAfterToolKimi(directory);
    process.env.OPENSCOUT_TEST_KIMI_MODE = "rpc-error";

    const invocation = invokeKimiAcpAgent({
      sessionId: "kimi-quiet-rpc-error",
      cwd: directory,
      prompt: "explain, then run ls",
      timeoutMs: 5_000,
    });

    await expect(invocation).rejects.toThrow(/upstream model failed after tool/);
  });
});
