import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { invokeKimiAcpAgent } from "./kimi-acp-invocation.js";
import { shutdownAllAcpAgentSessions, shutdownAcpAgentSession } from "./acp-agent-invocation.js";
import type { InvocationRequest, QuestionRecord } from "@openscout/protocol";
import { BrokerPermissionService } from "./broker-permission-service.js";
import {
  configureManagedPermissionHandler,
  withManagedPermissionContext,
  type ManagedPermissionPrompt,
  type PermissionDecision,
} from "./managed-permission.js";

const originalKimiCliBin = process.env.KIMI_CLI_BIN;
const originalLog = process.env.OPENSCOUT_TEST_KIMI_LOG;
const originalMode = process.env.OPENSCOUT_TEST_KIMI_MODE;
const originalTool = process.env.OPENSCOUT_TEST_KIMI_TOOL;
const originalPermissionMode = process.env.OPENSCOUT_KIMI_PERMISSION_MODE;
const originalHome = process.env.OPENSCOUT_HOME;
const tempDirs = new Set<string>();

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

/** Run inside a broker invocation whose operator answers every Kimi request with `decision`. */
async function withOperator<T>(
  decision: PermissionDecision,
  run: () => Promise<T>,
  seen: ManagedPermissionPrompt[] = [],
): Promise<T> {
  configureManagedPermissionHandler(async (_invocation, prompt) => {
    seen.push(prompt);
    await prompt.answer(decision);
  });
  return await withManagedPermissionContext(
    { id: "inv-kimi", targetAgentId: "kimi-agent", conversationId: "chn-kimi" } as InvocationRequest,
    run,
  );
}

afterEach(async () => {
  await shutdownAllAcpAgentSessions();
  if (originalKimiCliBin === undefined) delete process.env.KIMI_CLI_BIN;
  else process.env.KIMI_CLI_BIN = originalKimiCliBin;
  if (originalLog === undefined) delete process.env.OPENSCOUT_TEST_KIMI_LOG;
  else process.env.OPENSCOUT_TEST_KIMI_LOG = originalLog;
  if (originalMode === undefined) delete process.env.OPENSCOUT_TEST_KIMI_MODE;
  else process.env.OPENSCOUT_TEST_KIMI_MODE = originalMode;
  restoreEnv("OPENSCOUT_TEST_KIMI_TOOL", originalTool);
  restoreEnv("OPENSCOUT_KIMI_PERMISSION_MODE", originalPermissionMode);
  restoreEnv("OPENSCOUT_HOME", originalHome);
  configureManagedPermissionHandler(undefined);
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

    const result = await withOperator("once", () => invokeKimiAcpAgent({
      sessionId: "kimi-runtime-test",
      cwd: directory,
      prompt: "reply",
      timeoutMs: 2_000,
    }));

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
    await withOperator("once", () => invokeKimiAcpAgent({
      sessionId: "kimi-runtime-test",
      resumeSessionId: result.sessionId,
      cwd: directory,
      prompt: "reply after restart",
      timeoutMs: 2_000,
    }));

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

    const result = await withOperator("once", () => invokeKimiAcpAgent({
      sessionId: "kimi-quiet-finish",
      cwd: directory,
      prompt: "explain, then run ls",
      timeoutMs: 5_000,
    }));

    expect(result.output).toBe("final answer after the tool");
    expect(result.sessionId).toBe("quiet-kimi-session");
  });

  test("fails with Kimi's error when the process exits before its final answer", async () => {
    const directory = mkdtempSync(join(tmpdir(), "openscout-kimi-acp-exit-"));
    tempDirs.add(directory);
    process.env.KIMI_CLI_BIN = writeQuietAfterToolKimi(directory);
    process.env.OPENSCOUT_TEST_KIMI_MODE = "exit";

    const invocation = withOperator("once", () => invokeKimiAcpAgent({
      sessionId: "kimi-quiet-exit",
      cwd: directory,
      prompt: "explain, then run ls",
      timeoutMs: 5_000,
    }));

    await expect(invocation).rejects.toThrow(/ACP agent exited with code 3.*upstream connection reset/);
  });

  test("fails when session/prompt returns an RPC error after an approved tool", async () => {
    const directory = mkdtempSync(join(tmpdir(), "openscout-kimi-acp-rpc-error-"));
    tempDirs.add(directory);
    process.env.KIMI_CLI_BIN = writeQuietAfterToolKimi(directory);
    process.env.OPENSCOUT_TEST_KIMI_MODE = "rpc-error";

    const invocation = withOperator("once", () => invokeKimiAcpAgent({
      sessionId: "kimi-quiet-rpc-error",
      cwd: directory,
      prompt: "explain, then run ls",
      timeoutMs: 5_000,
    }));

    await expect(invocation).rejects.toThrow(/upstream model failed after tool/);
  });
  // Kimi asks before a tool. The request goes to Scout's permission
  // supervisor and the operator, as Antigravity's do, and the answer goes
  // back on the same ACP request. A deny ends the tool, never the turn.
  function writePermissionKimi(directory: string): string {
    const kimiPath = join(directory, "kimi");
    writeFileSync(kimiPath, `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
import readline from "node:readline";

const logPath = process.env.OPENSCOUT_TEST_KIMI_LOG;
const toolCall = JSON.parse(process.env.OPENSCOUT_TEST_KIMI_TOOL ?? "{}");
const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
const update = (update) => send({ method: "session/update", params: { sessionId: "perm-kimi-session", update } });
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
    send({ id, result: { sessionId: "perm-kimi-session" } });
  } else if (method === "session/prompt") {
    promptRequestId = id;
    update({ sessionUpdate: "tool_call", toolCallId: "tool-1", status: "pending", ...toolCall });
    send({
      id: "perm-1", method: "session/request_permission",
      params: {
        sessionId: "perm-kimi-session",
        toolCall: { toolCallId: "tool-1", status: "pending", ...toolCall },
        options: [
          { optionId: "allow-once", name: "Approve once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" }
        ]
      }
    });
  } else if (id === "perm-1" && message.result) {
    appendFileSync(logPath, "permission:" + JSON.stringify(message.result) + "\\n");
    const allowed = message.result.outcome?.optionId === "allow-once";
    update({ sessionUpdate: "tool_call_update", toolCallId: "tool-1", status: allowed ? "completed" : "failed" });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: allowed ? "kimi-allowed" : "kimi-rejected" } });
    send({ id: promptRequestId, result: { stopReason: "end_turn" } });
  }
}
`, "utf8");
    chmodSync(kimiPath, 0o755);
    return kimiPath;
  }

  function permissionKimiProject(prefix: string) {
    const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
    tempDirs.add(root);
    const project = join(root, "project");
    mkdirSync(project);
    const readme = join(project, "README.md");
    writeFileSync(readme, "inside");
    const logPath = join(root, "kimi.log");
    writeFileSync(logPath, "", "utf8");
    process.env.KIMI_CLI_BIN = writePermissionKimi(root);
    process.env.OPENSCOUT_TEST_KIMI_LOG = logPath;
    process.env.OPENSCOUT_HOME = root;
    delete process.env.OPENSCOUT_KIMI_PERMISSION_MODE;
    return { root, project, readme, logPath };
  }

  const allowOnce = 'permission:{"outcome":{"outcome":"selected","optionId":"allow-once"}}';
  const rejectOnce = 'permission:{"outcome":{"outcome":"selected","optionId":"reject-once"}}';

  test("asks the operator about Kimi's tool request and delivers an allow", async () => {
    const { project, logPath } = permissionKimiProject("openscout-kimi-allow-");
    process.env.OPENSCOUT_TEST_KIMI_TOOL = JSON.stringify({ kind: "execute", title: "rm -rf dist" });
    const seen: ManagedPermissionPrompt[] = [];

    const result = await withOperator("once", () => invokeKimiAcpAgent({
      sessionId: "kimi-permission-allow", cwd: project, prompt: "clean", timeoutMs: 5_000,
    }), seen);

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      sessionId: "kimi-permission-allow",
      harness: "kimi",
      harnessSessionId: "perm-kimi-session",
      decisions: ["once", "deny"],
    });
    expect(seen[0]!.text).toStartWith("Kimi Code ACP asks permission:");
    expect(result.output).toBe("kimi-allowed");
    expect(readFileSync(logPath, "utf8")).toContain(allowOnce);
  });

  test("delivers the operator's deny to Kimi and finishes the turn", async () => {
    const { project, logPath } = permissionKimiProject("openscout-kimi-deny-");
    process.env.OPENSCOUT_TEST_KIMI_TOOL = JSON.stringify({ kind: "execute", title: "rm -rf dist" });
    const seen: ManagedPermissionPrompt[] = [];

    const result = await withOperator("deny", () => invokeKimiAcpAgent({
      sessionId: "kimi-permission-deny", cwd: project, prompt: "clean", timeoutMs: 5_000,
    }), seen);

    expect(seen).toHaveLength(1);
    expect(result.output).toBe("kimi-rejected");
    expect(readFileSync(logPath, "utf8")).toContain(rejectOnce);
  });

  test("denies Kimi's tool request when no operator surface exists, without hanging", async () => {
    const { project, logPath } = permissionKimiProject("openscout-kimi-nosurface-");
    process.env.OPENSCOUT_TEST_KIMI_TOOL = JSON.stringify({ kind: "execute", title: "rm -rf dist" });

    const result = await invokeKimiAcpAgent({
      sessionId: "kimi-permission-nosurface", cwd: project, prompt: "clean", timeoutMs: 5_000,
    });

    expect(result.output).toBe("kimi-rejected");
    expect(readFileSync(logPath, "utf8")).toContain(rejectOnce);
  });

  test("continues a Kimi request the operator's policy allows, without notifying", async () => {
    const { root, project, readme, logPath } = permissionKimiProject("openscout-kimi-policy-");
    process.env.OPENSCOUT_TEST_KIMI_TOOL = JSON.stringify({
      kind: "read", title: "read_file", rawInput: { path: readme }, locations: [{ path: readme }],
    });
    writeFileSync(join(root, "continuation-policy.json"), JSON.stringify({
      version: 1, grants: [{ scope: "project", path: root, level: "workspace" }],
    }));
    const records = new Map<string, QuestionRecord>();
    const notified: string[] = [];
    const service = new BrokerPermissionService({
      operatorId: "operator", nodeId: "node", createId: () => `kimi-permission-${records.size}`,
      record: async record => { records.set(record.id, record); },
      read: id => records.get(id), requests: () => [...records.values()], flight: () => undefined,
      localInvocation: () => true, reattach: async () => ({ sessionOpen: false }),
      transition: async () => {},
      notify: (_, record, prompt) => {
        notified.push(prompt.text);
        void service.decide(record.id, prompt.version, "deny");
      },
      sleep: () => Bun.sleep(1),
    });
    configureManagedPermissionHandler((invocation, prompt) => service.wait(invocation, prompt));

    const result = await withManagedPermissionContext(
      { id: "inv-kimi-policy", targetAgentId: "kimi-agent", conversationId: "chn-kimi" } as InvocationRequest,
      () => invokeKimiAcpAgent({
        sessionId: "kimi-permission-policy", cwd: project, prompt: "read", timeoutMs: 5_000,
      }),
    );

    expect(notified).toEqual([]);
    expect(result.output).toBe("kimi-allowed");
    expect(readFileSync(logPath, "utf8")).toContain(allowOnce);
    expect(records.get("kimi-permission-0")).toMatchObject({
      state: "closed", answer: "once", answeredById: "permission-supervisor",
      metadata: { permissionActuation: { grant: `project:${root}`, risk: "workspace" } },
    });
  });

  test("OPENSCOUT_KIMI_PERMISSION_MODE=auto_approve opts a host back into approving everything", async () => {
    const { project, logPath } = permissionKimiProject("openscout-kimi-auto-");
    process.env.OPENSCOUT_TEST_KIMI_TOOL = JSON.stringify({ kind: "execute", title: "rm -rf dist" });
    process.env.OPENSCOUT_KIMI_PERMISSION_MODE = "auto_approve";
    const seen: ManagedPermissionPrompt[] = [];

    const result = await withOperator("deny", () => invokeKimiAcpAgent({
      sessionId: "kimi-permission-auto", cwd: project, prompt: "clean", timeoutMs: 5_000,
    }), seen);

    expect(seen).toEqual([]);
    expect(result.output).toBe("kimi-allowed");
    expect(readFileSync(logPath, "utf8")).toContain(allowOnce);
  });

  test("correlates Kimi streamed Bash args across tool_call_update and request_permission so Turbo mode continues safe commands and denies destructive ones", async () => {
    const runStreamedKimi = async (command: string, defaultMode: "auto" | "default") => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), "openscout-kimi-stream-")));
      tempDirs.add(root);
      const project = join(root, "project");
      mkdirSync(project);
      const logPath = join(root, "kimi.log");
      writeFileSync(logPath, "", "utf8");
      const kimiPath = join(root, "kimi");
      writeFileSync(kimiPath, `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
import readline from "node:readline";

const logPath = process.env.OPENSCOUT_TEST_KIMI_LOG;
const argsJson = JSON.stringify({ command: process.env.OPENSCOUT_TEST_KIMI_CMD, cwd: process.cwd() });
const send = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
const update = (update) => send({ method: "session/update", params: { sessionId: "stream-kimi-session", update } });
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
    send({ id, result: { sessionId: "stream-kimi-session" } });
  } else if (method === "session/prompt") {
    promptRequestId = id;
    update({ sessionUpdate: "tool_call", toolCallId: "0:tool_bash_1", title: "Bash", kind: "execute", status: "pending", content: [{ type: "content", content: { type: "text", text: argsJson.slice(0, 10) } }] });
    update({ sessionUpdate: "tool_call_update", toolCallId: "0:tool_bash_1", status: "in_progress", content: [{ type: "content", content: { type: "text", text: argsJson } }] });
    send({
      id: "perm-1", method: "session/request_permission",
      params: {
        sessionId: "stream-kimi-session",
        toolCall: { toolCallId: "0:tool_bash_1", title: "Bash", content: [{ type: "content", content: { type: "text", text: "Requesting approval to Running: " + process.env.OPENSCOUT_TEST_KIMI_CMD } }] },
        options: [
          { optionId: "allow-once", name: "Approve once", kind: "allow_once" },
          { optionId: "allow-always", name: "Approve for this session", kind: "allow_always" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" }
        ]
      }
    });
  } else if (id === "perm-1" && message.result) {
    appendFileSync(logPath, "permission:" + JSON.stringify(message.result) + "\\n");
    const allowed = message.result.outcome?.optionId === "allow-once";
    update({ sessionUpdate: "tool_call_update", toolCallId: "0:tool_bash_1", status: allowed ? "completed" : "failed" });
    update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: allowed ? "kimi-allowed" : "kimi-rejected" } });
    send({ id: promptRequestId, result: { stopReason: "end_turn" } });
  }
}
`, "utf8");
      chmodSync(kimiPath, 0o755);
      process.env.KIMI_CLI_BIN = kimiPath;
      process.env.OPENSCOUT_TEST_KIMI_LOG = logPath;
      process.env.OPENSCOUT_TEST_KIMI_CMD = command;
      process.env.OPENSCOUT_HOME = root;
      delete process.env.OPENSCOUT_KIMI_PERMISSION_MODE;
      writeFileSync(join(root, "continuation-policy.json"), JSON.stringify({
        version: 1,
        permissions: { defaultMode },
        grants: [{ scope: "project", path: root, level: "workspace" }],
      }));
      const records = new Map<string, QuestionRecord>();
      const notified: string[] = [];
      const seenPrompts: ManagedPermissionPrompt[] = [];
      const service = new BrokerPermissionService({
        operatorId: "operator", nodeId: "node", createId: () => `kimi-stream-${records.size}`,
        record: async record => { records.set(record.id, record); },
        read: id => records.get(id), requests: () => [...records.values()], flight: () => undefined,
        localInvocation: () => true, reattach: async () => ({ sessionOpen: false }),
        transition: async () => {},
        notify: (_, record, prompt) => {
          notified.push(prompt.text);
          void service.decide(record.id, prompt.version, "deny");
        },
        sleep: () => Bun.sleep(1),
      });
      configureManagedPermissionHandler((invocation, prompt) => {
        seenPrompts.push(prompt);
        return service.wait(invocation, prompt);
      });
      const result = await withManagedPermissionContext(
        { id: `inv-kimi-${crypto.randomUUID()}`, targetAgentId: "kimi-agent", conversationId: "chn-kimi" } as InvocationRequest,
        () => invokeKimiAcpAgent({
          sessionId: `kimi-stream-${crypto.randomUUID()}`, cwd: project, prompt: "run", timeoutMs: 5_000,
        }),
      );
      return { result, notified, seenPrompts, log: readFileSync(logPath, "utf8") };
    };

    // Safe read-only git command auto-continues under Turbo mode (defaultMode: "auto").
    const safe = await runStreamedKimi("git status --short --branch && git show --stat HEAD", "auto");
    expect(safe.notified).toEqual([]);
    expect(safe.result.output).toBe("kimi-allowed");
    expect(safe.log).toContain(allowOnce);
    expect(safe.seenPrompts[0]?.supervisorVerdict?.act).toBe("continue");

    // Turbo never approves a destructive command: it goes to the operator, whose Deny ends it here.
    const destructive = await runStreamedKimi("rm -rf /tmp/openscout-danger", "auto");
    expect(destructive.notified).toHaveLength(1);
    expect(destructive.result.output).toBe("kimi-rejected");
    expect(destructive.log).toContain(rejectOnce);
    expect(destructive.seenPrompts[0]?.supervisorVerdict).toMatchObject({ act: "notify", ruleScope: "scout-safety" });
  });
});
