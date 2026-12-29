#!/usr/bin/env bun
// Deterministic real-stdio wire-faithful mock for ACP harnesses (Antigravity, Kimi, Grok, OpenCode, Cursor, Devin).
// Enforces real ACP wire contracts: requires `mcpServers` array on `session/new`, handles `session/resume`,
// `session/prompt`, `session/update` (thought + text blocks), `session/request_permission`, and `session/cancel`.

import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

function send(obj: Record<string, unknown>) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

let currentSessionId: string | null = null;
const memoryBySession = new Map<string, string>();
let pendingPermResolve: ((approved: boolean) => void) | null = null;

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", async (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return;
  }

  // Response to our server -> client `session/request_permission`
  if (msg.id !== undefined && msg.method === undefined && pendingPermResolve) {
    const res = (msg.result ?? {}) as { outcome?: { outcome?: string; optionId?: string } };
    const approved = res.outcome?.outcome === "selected" && res.outcome?.optionId !== "reject_once";
    const fn = pendingPermResolve;
    pendingPermResolve = null;
    fn(approved);
    return;
  }

  const id = msg.id;
  const method = typeof msg.method === "string" ? msg.method : "";
  const params = (msg.params ?? {}) as Record<string, unknown>;

  if (method === "initialize") {
    send({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: "mock-acp", version: "1.6.0" },
        agentCapabilities: {
          loadSession: false,
          sessionCapabilities: { resume: {}, close: {} },
        },
      },
    });
    return;
  }

  if (method === "session/new") {
    // Enforce real ACP spec rule that 4/6 real CLIs enforce!
    if (!Array.isArray(params.mcpServers)) {
      send({
        jsonrpc: "2.0",
        id,
        error: { code: -32602, message: "Invalid params: mcpServers array is required" },
      });
      return;
    }
    currentSessionId = `acp_${randomUUID().slice(0, 12)}`;
    send({ jsonrpc: "2.0", id, result: { sessionId: currentSessionId } });
    return;
  }

  if (method === "session/resume") {
    currentSessionId = typeof params.sessionId === "string" ? params.sessionId : `acp_${randomUUID().slice(0, 12)}`;
    send({ jsonrpc: "2.0", id, result: { sessionId: currentSessionId } });
    return;
  }

  if (method === "session/prompt") {
    const sid = typeof params.sessionId === "string" ? params.sessionId : currentSessionId ?? "acp_unknown";
    const promptBlocks = Array.isArray(params.prompt) ? (params.prompt as Array<{ text?: string }>) : [];
    const text = promptBlocks.map((b) => b.text ?? "").join(" ");

    // Emit a reasoning/thought chunk first to verify AgentSessionTransport filters it out of final text output!
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "INTERNAL_THOUGHT_MUST_NOT_LEAK" },
        },
      },
    });

    if (text.includes("[[REQUIRE_APPROVAL]]") || text.includes("[[GATE]]")) {
      const permReqId = `perm_${randomUUID().slice(0, 8)}`;
      const approved = await new Promise<boolean>((resolve) => {
        pendingPermResolve = resolve;
        send({
          jsonrpc: "2.0",
          id: permReqId,
          method: "session/request_permission",
          params: {
            sessionId: sid,
            toolCall: { toolCallId: "tc_1", title: "Run mock shell check", kind: "execute" },
            options: [
              { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
              { optionId: "reject_once", name: "Reject", kind: "reject_once" },
            ],
          },
        });
      });
      const reply = approved ? "APPROVED_AND_DONE" : "DENIED_BY_OPERATOR";
      send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: sid,
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } },
        },
      });
      send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
      return;
    }

    const remember = text.match(/REMEMBER:([A-Z0-9_]+)/);
    if (remember) memoryBySession.set(sid, remember[1]!);

    const reply = text.includes("RECALL")
      ? `RECALLED:${memoryBySession.get(sid) ?? "NONE"}`
      : remember
        ? `ACK:${remember[1]}`
        : "PONG";

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId: sid,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: reply },
        },
      },
    });
    send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn" } });
    return;
  }

  if (method === "session/cancel") {
    return;
  }

  if (id !== undefined) {
    send({ jsonrpc: "2.0", id, result: {} });
  }
});
