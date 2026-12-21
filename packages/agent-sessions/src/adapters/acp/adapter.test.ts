import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { AgentSessionStreamEvent, TurnStatus } from "../../protocol/primitives.js";
import { createAdapter } from "./adapter.js";

const tempPaths = new Set<string>();

afterEach(() => {
  for (const path of tempPaths) {
    rmSync(path, { recursive: true, force: true });
  }
  tempPaths.clear();
});

function writeFakeAcpExecutable(baseDirectory: string, body: string): string {
  const executablePath = join(baseDirectory, `fake-acp-${crypto.randomUUID()}`);
  writeFileSync(executablePath, body, "utf8");
  chmodSync(executablePath, 0o755);
  return executablePath;
}

function createEventCollector() {
  const events: AgentSessionStreamEvent[] = [];
  const listeners = new Set<() => void>();

  return {
    events,
    push(event: AgentSessionStreamEvent) {
      events.push(event);
      for (const listener of listeners) {
        listener();
      }
    },
    async waitFor(predicate: (events: AgentSessionStreamEvent[]) => boolean, timeoutMs = 5_000): Promise<void> {
      if (predicate(events)) {
        return;
      }

      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => {
          listeners.delete(check);
          reject(new Error(`Timed out waiting for events after ${timeoutMs}ms.`));
        }, timeoutMs);

        const check = () => {
          if (!predicate(events)) {
            return;
          }
          clearTimeout(timeout);
          listeners.delete(check);
          resolve();
        };

        listeners.add(check);
      });
    },
  };
}

describe("AcpAdapter", () => {
  test("creates an ACP session and normalizes prompt updates", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-acp-adapter-"));
    tempPaths.add(tempRoot);
    const methodLogPath = join(tempRoot, "methods.log");

    const executable = writeFakeAcpExecutable(tempRoot, `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const methodLogPath = process.env.METHOD_LOG;

for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  const message = JSON.parse(trimmed);
  const id = message.id;
  const method = message.method;
  const params = message.params ?? {};

  if (methodLogPath && method) {
    appendFileSync(methodLogPath, \`\${method}\\n\`);
  }

  if (method === "initialize") {
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {
          promptCapabilities: { image: true },
          sessionCapabilities: { close: {} }
        },
        agentInfo: { name: "fake-acp", title: "Fake ACP", version: "1.0.0" },
        authMethods: []
      }
    }));
    continue;
  }

  if (method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: "acp-session-1" } }));
    continue;
  }

  if (method === "session/prompt") {
    appendFileSync(methodLogPath, \`prompt:\${params.prompt?.[0]?.text ?? ""}\\n\`);
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "hello from " }
        }
      }
    }));
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "acp" }
        }
      }
    }));
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-1",
          title: "Inspect file",
          kind: "read",
          status: "pending"
        }
      }
    }));
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-1",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "done" } }]
        }
      }
    }));
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } }));
    continue;
  }

  if (method === "session/close") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
    continue;
  }
}
`);

    const sessionId = `acp-test-${crypto.randomUUID()}`;
    const adapter = createAdapter({
      sessionId,
      name: "Fake ACP",
      cwd: tempRoot,
      env: { METHOD_LOG: methodLogPath },
      options: {
        command: executable,
        startupTimeoutMs: 2_000,
        requestTimeoutMs: 2_000,
        promptTimeoutMs: 2_000,
      },
    });

    const collector = createEventCollector();
    adapter.on("event", (event) => collector.push(event));

    await adapter.start();
    adapter.send({ sessionId, text: "say hi" });

    await collector.waitFor((events) => events.some((event) => event.event === "turn:end"));

    const sessionUpdates = collector.events.filter((event) => event.event === "session:update");
    const sessionUpdate = sessionUpdates.at(-1);
    const textDeltas = collector.events
      .filter((event) => event.event === "block:delta")
      .map((event) => event.text)
      .join("");
    const actionOutput = collector.events.find((event) => event.event === "block:action:output");
    const turnEnd = collector.events.find((event) => event.event === "turn:end");
    const methodLog = readFileSync(methodLogPath, "utf8");

    expect(sessionUpdate).toBeDefined();
    if (sessionUpdate?.event === "session:update") {
      expect(sessionUpdate.session.adapterType).toBe("acp");
      expect(sessionUpdate.session.providerMeta?.acp).toMatchObject({
        acpSessionId: "acp-session-1",
      });
    }
    expect(textDeltas).toBe("hello from acp");
    expect(actionOutput).toEqual(expect.objectContaining({ output: "done" }));
    expect(turnEnd).toEqual(expect.objectContaining({ event: "turn:end", status: "completed" }));
    expect(methodLog).toContain("initialize\nsession/new\nsession/prompt\n");
    expect(methodLog).toContain("prompt:say hi");

    await adapter.shutdown();
  });

  test("answers ACP permission requests through decide()", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-acp-permission-"));
    tempPaths.add(tempRoot);
    const decisionLogPath = join(tempRoot, "decision.log");

    const executable = writeFakeAcpExecutable(tempRoot, `#!/usr/bin/env bun
import { appendFileSync } from "node:fs";
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const decisionLogPath = process.env.DECISION_LOG;
let promptRequestId = null;
let acpSessionId = "acp-session-permission";

for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  const message = JSON.parse(trimmed);
  const id = message.id;
  const method = message.method;
  const params = message.params ?? {};

  if (method === "initialize") {
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {},
        agentInfo: { name: "fake-acp-permission", version: "1.0.0" },
        authMethods: []
      }
    }));
    continue;
  }

  if (method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: acpSessionId } }));
    continue;
  }

  if (method === "session/prompt") {
    promptRequestId = id;
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-perm",
          title: "Run protected action",
          kind: "execute",
          status: "pending"
        }
      }
    }));
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id: "permission-1",
      method: "session/request_permission",
      params: {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: "call-perm",
          title: "Run protected action",
          status: "pending"
        },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" }
        ]
      }
    }));
    continue;
  }

  if (id === "permission-1" && message.result) {
    appendFileSync(decisionLogPath, JSON.stringify(message.result) + "\\n");
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: acpSessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call-perm",
          status: "completed",
          content: [{ type: "content", content: { type: "text", text: "approved" } }]
        }
      }
    }));
    console.log(JSON.stringify({ jsonrpc: "2.0", id: promptRequestId, result: { stopReason: "end_turn" } }));
    continue;
  }
}
`);

    const sessionId = `acp-permission-${crypto.randomUUID()}`;
    const adapter = createAdapter({
      sessionId,
      name: "Fake ACP Permission",
      cwd: tempRoot,
      env: { DECISION_LOG: decisionLogPath },
      options: {
        command: executable,
        startupTimeoutMs: 2_000,
        requestTimeoutMs: 2_000,
        promptTimeoutMs: 5_000,
      },
    });

    const collector = createEventCollector();
    adapter.on("event", (event) => collector.push(event));

    await adapter.start();
    adapter.send({ sessionId, text: "run it" });

    await collector.waitFor((events) => events.some((event) => event.event === "block:action:approval"));
    const approval = collector.events.find((event) => event.event === "block:action:approval");
    expect(approval).toBeDefined();
    if (approval?.event !== "block:action:approval") {
      throw new Error("Expected approval event.");
    }

    adapter.decide(approval.turnId, approval.blockId, "approve");
    await collector.waitFor((events) => events.some((event) => event.event === "turn:end"));

    const decisionLog = readFileSync(decisionLogPath, "utf8");
    const turnEnd = collector.events.find((event) => event.event === "turn:end");
    const approvedOutput = collector.events.find(
      (event) => event.event === "block:action:output" && event.output === "approved",
    );

    expect(decisionLog).toContain('"optionId":"allow-once"');
    expect(approvedOutput).toBeDefined();
    expect(turnEnd).toEqual(expect.objectContaining({ event: "turn:end", status: "completed" }));

    await adapter.shutdown();
  });

  test("appends the retained stderr tail to the exit error", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-acp-exit-"));
    tempPaths.add(tempRoot);

    const executable = writeFakeAcpExecutable(tempRoot, `#!/usr/bin/env bun
process.stderr.write("model catalog init timed out\\n");
// Give the parent a beat to capture the stderr chunk before exiting.
setTimeout(() => process.exit(1), 250);
`);

    const adapter = createAdapter({
      sessionId: `acp-exit-${crypto.randomUUID()}`,
      name: "Fake ACP Exit",
      cwd: tempRoot,
      options: {
        command: executable,
        startupTimeoutMs: 3_000,
        requestTimeoutMs: 3_000,
        promptTimeoutMs: 3_000,
      },
    });

    const errors: Error[] = [];
    adapter.on("error", (error) => errors.push(error));

    await expect(adapter.start()).rejects.toThrow(
      /ACP agent exited with code 1 — stderr: model catalog init timed out/,
    );
    expect(errors.at(-1)?.message).toContain("stderr: model catalog init timed out");
  });

  test("maps non-completing ACP stop reasons to non-success statuses and surfaces stopReason", async () => {
    const cases: Array<{ stopReason: string; status: TurnStatus }> = [
      { stopReason: "end_turn", status: "completed" },
      { stopReason: "cancelled", status: "stopped" },
      { stopReason: "max_tokens", status: "failed" },
      { stopReason: "max_turn_requests", status: "failed" },
      { stopReason: "refusal", status: "failed" },
    ];

    for (const { stopReason, status } of cases) {
      const tempRoot = mkdtempSync(join(tmpdir(), "openscout-acp-stop-"));
      tempPaths.add(tempRoot);

      const executable = writeFakeAcpExecutable(tempRoot, `#!/usr/bin/env bun
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  const message = JSON.parse(trimmed);
  const id = message.id;
  const method = message.method;

  if (method === "initialize") {
    console.log(JSON.stringify({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentCapabilities: {},
        agentInfo: { name: "fake-acp-stop", version: "1.0.0" },
        authMethods: []
      }
    }));
    continue;
  }

  if (method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: "acp-session-stop" } }));
    continue;
  }

  if (method === "session/prompt") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { stopReason: process.env.STOP_REASON } }));
    continue;
  }

  if (method === "session/close") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
    continue;
  }
}
`);

      const sessionId = `acp-stop-${crypto.randomUUID()}`;
      const adapter = createAdapter({
        sessionId,
        name: "Fake ACP Stop",
        cwd: tempRoot,
        env: { STOP_REASON: stopReason },
        options: {
          command: executable,
          startupTimeoutMs: 2_000,
          requestTimeoutMs: 2_000,
          promptTimeoutMs: 2_000,
        },
      });

      const collector = createEventCollector();
      adapter.on("event", (event) => collector.push(event));

      await adapter.start();
      adapter.send({ sessionId, text: "go" });

      await collector.waitFor((events) => events.some((event) => event.event === "turn:end"));

      const turnEnd = collector.events.find((event) => event.event === "turn:end");
      const lastUpdate = collector.events.filter((event) => event.event === "session:update").at(-1);

      expect(turnEnd).toEqual(expect.objectContaining({ event: "turn:end", status }));
      expect(lastUpdate).toBeDefined();
      if (lastUpdate?.event === "session:update") {
        expect(lastUpdate.session.providerMeta?.acp).toMatchObject({ lastStopReason: stopReason });
      }

      await adapter.shutdown();
    }
  });
});

describe("working directory validation", () => {
  // A cwd that does not exist makes `spawn` fail with ENOENT naming the
  // *command*, so a stale project path reads as a missing harness binary and
  // sends you hunting PATH, code signing, and TCC for a directory typo.
  test("names the missing directory instead of blaming the harness binary", async () => {
    const adapter = createAdapter({
      sessionId: `acp-badcwd-${crypto.randomUUID()}`,
      name: "Fake ACP",
      cwd: "/nonexistent-openscout-acp-probe",
      options: {
        command: process.execPath,
        startupTimeoutMs: 2_000,
        requestTimeoutMs: 2_000,
        promptTimeoutMs: 2_000,
      },
    });

    await expect(adapter.start()).rejects.toThrow(
      /working directory does not exist: \/nonexistent-openscout-acp-probe/,
    );
  });
});

describe("permission toolCall correlation", () => {
  test("merges prior tool_call kind, rawInput, and locations into request_permission", async () => {
    const tempRoot = mkdtempSync(join(tmpdir(), "openscout-acp-merge-"));
    tempPaths.add(tempRoot);
    const executable = writeFakeAcpExecutable(tempRoot, `#!/usr/bin/env bun
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let promptRequestId = null;
for await (const line of rl) {
  const message = JSON.parse(line);
  const { id, method, params = {} } = message;
  if (method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "Fake", version: "1.0" }, authMethods: [] } }));
  } else if (method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: "s-merge" } }));
  } else if (method === "session/prompt") {
    promptRequestId = id;
    console.log(JSON.stringify({
      jsonrpc: "2.0", method: "session/update",
      params: { sessionId: params.sessionId, update: {
        sessionUpdate: "tool_call", toolCallId: "tc-1", title: "read_file", kind: "read",
        status: "pending", rawInput: { path: "README.md" }, locations: [{ path: "README.md" }]
      } }
    }));
    console.log(JSON.stringify({
      jsonrpc: "2.0", id: "perm-merge", method: "session/request_permission",
      params: {
        sessionId: params.sessionId,
        toolCall: { toolCallId: "tc-1", title: "read_file", status: "pending" },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" }
        ]
      }
    }));
  } else if (id === "perm-merge" && message.result) {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: promptRequestId, result: { stopReason: "end_turn" } }));
  }
}
`);
    const sessionId = `acp-merge-${crypto.randomUUID()}`;
    const adapter = createAdapter({
      sessionId,
      name: "Fake ACP Merge",
      cwd: tempRoot,
      options: { command: executable, startupTimeoutMs: 2_000, requestTimeoutMs: 2_000, promptTimeoutMs: 5_000 },
    });
    const collector = createEventCollector();
    adapter.on("event", (event) => collector.push(event));
    await adapter.start();
    adapter.send({ sessionId, text: "read readme" });
    await collector.waitFor((events) => events.some((event) => event.event === "block:action:approval"));
    const approval = collector.events.find((event) => event.event === "block:action:approval");
    expect(approval?.event).toBe("block:action:approval");
    if (approval?.event === "block:action:approval") {
      expect(approval.approval.acpToolCall).toMatchObject({
        title: "read_file",
        kind: "read",
        rawInput: { path: "README.md" },
        locations: [{ path: "README.md" }],
        offersAllowOnce: true,
      });
      adapter.decide(approval.turnId, approval.blockId, "approve");
    }
    await collector.waitFor((events) => events.some((event) => event.event === "turn:end"));
    await adapter.shutdown();
  });

  test("recovers streamed JSON args for kimi-acp before execution without leaking to other ACP adapters", async () => {
    const tempRoot = realpathSync(mkdtempSync(join(tmpdir(), "openscout-acp-kimi-stream-")));
    tempPaths.add(tempRoot);
    const executable = writeFakeAcpExecutable(tempRoot, `#!/usr/bin/env bun
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let promptRequestId = null;
for await (const line of rl) {
  const message = JSON.parse(line);
  const { id, method, params = {} } = message;
  if (method === "initialize") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "Kimi", version: "1.0" }, authMethods: [] } }));
  } else if (method === "session/new") {
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { sessionId: "s-kimi" } }));
  } else if (method === "session/prompt") {
    promptRequestId = id;
    console.log(JSON.stringify({
      jsonrpc: "2.0", method: "session/update",
      params: { sessionId: params.sessionId, update: {
        sessionUpdate: "tool_call", toolCallId: "0:tool_1", title: "Bash", kind: "execute",
        status: "pending", content: [{ type: "content", content: { type: "text", text: '{"comm' } }]
      } }
    }));
    console.log(JSON.stringify({
      jsonrpc: "2.0", method: "session/update",
      params: { sessionId: params.sessionId, update: {
        sessionUpdate: "tool_call_update", toolCallId: "0:tool_1", status: "in_progress",
        content: [{ type: "content", content: { type: "text", text: '{"command":"git status","cwd":"' + process.cwd() + '"}' } }]
      } }
    }));
    console.log(JSON.stringify({
      jsonrpc: "2.0", id: "perm-kimi", method: "session/request_permission",
      params: {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: "0:tool_1",
          title: "Bash",
          content: [{ type: "content", content: { type: "text", text: "Requesting approval to Running: git status" } }]
        },
        options: [
          { optionId: "approve_once", name: "Approve once", kind: "allow_once" },
          { optionId: "approve_always", name: "Approve for this session", kind: "allow_always" },
          { optionId: "reject", name: "Reject", kind: "reject_once" }
        ]
      }
    }));
  } else if (id === "perm-kimi" && message.result) {
    console.log(JSON.stringify({ jsonrpc: "2.0", id: promptRequestId, result: { stopReason: "end_turn" } }));
  }
}
`);

    for (const adapterType of ["kimi-acp", "acp"] as const) {
      const sessionId = `acp-stream-${adapterType}-${crypto.randomUUID()}`;
      const adapter = createAdapter({
        sessionId,
        name: `Fake ${adapterType}`,
        cwd: tempRoot,
        options: {
          adapterType,
          command: executable,
          startupTimeoutMs: 2_000,
          requestTimeoutMs: 2_000,
          promptTimeoutMs: 5_000,
        },
      });
      const collector = createEventCollector();
      adapter.on("event", (event) => collector.push(event));
      await adapter.start();
      adapter.send({ sessionId, text: "check status" });
      await collector.waitFor((events) => events.some((event) => event.event === "block:action:approval"));
      const approval = collector.events.find((event) => event.event === "block:action:approval");
      expect(approval?.event).toBe("block:action:approval");
      if (approval?.event === "block:action:approval") {
        expect(approval.approval.acpToolCall?.kind).toBe("execute");
        if (adapterType === "kimi-acp") {
          expect(approval.approval.acpToolCall?.rawInput).toEqual({ command: "git status", cwd: tempRoot });
        } else {
          expect(approval.approval.acpToolCall?.rawInput).toBeUndefined();
        }
        adapter.decide(approval.turnId, approval.blockId, "approve");
      }
      await collector.waitFor((events) => events.some((event) => event.event === "turn:end"));
      await adapter.shutdown();
    }
  });
});
