#!/usr/bin/env bun
// Deterministic real-stdio wire-faithful mock for `claude --print --input-format stream-json --output-format stream-json`.
// Exercises 100% of real ClaudeCodeAdapter process spawning, stdin/stdout NDJSON framing,
// --session-id, --resume, --fork-session, --model, --tools, control_request interrupts, and crash injection
// with ZERO LLM calls and ZERO API keys.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const argv = process.argv.slice(2);
function flagVal(name: string): string | null {
  const idx = argv.indexOf(name);
  return idx >= 0 && idx + 1 < argv.length ? argv[idx + 1] ?? null : null;
}
const hasFlag = (name: string) => argv.includes(name);

const stateDir = process.env.SCOUT_MOCK_CLAUDE_STATE_DIR ?? join(tmpdir(), "scout-mock-claude");
mkdirSync(stateDir, { recursive: true });

const resumeId = flagVal("--resume");
const isFork = hasFlag("--fork-session");
const explicitId = flagVal("--session-id");
const model = flagVal("--model") ?? "mock-claude-sonnet";
const tools = flagVal("--tools") ?? "all";

let sessionId = explicitId ?? resumeId ?? randomUUID();
if (resumeId && isFork) {
  sessionId = randomUUID();
}

const memoryFile = (id: string) => join(stateDir, `${id}.json`);
let memory: { history: string[]; token?: string; model: string; tools: string } = {
  history: [],
  model,
  tools,
};

if (resumeId && existsSync(memoryFile(resumeId))) {
  try {
    const loaded = JSON.parse(readFileSync(memoryFile(resumeId), "utf8")) as typeof memory;
    memory = { ...loaded, history: [...(loaded.history ?? [])], model, tools };
  } catch {
    // start fresh
  }
}

function saveMemory() {
  writeFileSync(memoryFile(sessionId), JSON.stringify(memory), "utf8");
}

function emit(obj: Record<string, unknown>) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

let inited = false;
let pendingTimer: ReturnType<typeof setTimeout> | null = null;

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return;
  }

  // Handle Claude stream-json interrupt control_request
  if (msg.type === "control_request") {
    const req = (msg.request ?? {}) as Record<string, unknown>;
    if (req.subtype === "interrupt") {
      if (pendingTimer) {
        clearTimeout(pendingTimer);
        pendingTimer = null;
      }
      emit({
        type: "control_response",
        response: { subtype: "success", request_id: msg.request_id },
      });
      emit({
        type: "result",
        subtype: "interrupted",
        is_error: false,
        session_id: sessionId,
        uuid: randomUUID(),
        result: "",
      });
    }
    return;
  }

  if (msg.type !== "user") return;

  if (!inited) {
    inited = true;
    emit({
      type: "system",
      subtype: "init",
      session_id: sessionId,
      cwd: process.cwd(),
      model,
      apiKeySource: "mock",
    });
  }

  const userMsg = (msg.message ?? {}) as Record<string, unknown>;
  const content = typeof userMsg.content === "string" ? userMsg.content : JSON.stringify(userMsg.content ?? "");
  memory.history.push(content);

  // Directive-driven fault & memory scenarios:
  if (content.includes("[[CRASH]]")) {
    process.stderr.write("mock-claude simulated fatal crash\n");
    process.exit(1);
  }

  if (content.includes("[[HANG]]")) {
    // Stay silent until interrupted via control_request.
    pendingTimer = setTimeout(() => {}, 60_000);
    return;
  }

  const rememberMatch = content.match(/REMEMBER:([A-Z0-9_]+)/);
  if (rememberMatch) {
    memory.token = rememberMatch[1];
  }
  saveMemory();

  let reply = `MOCK_OK(${model}|tools=${tools})`;
  if (content.includes("RECALL")) {
    reply = memory.token ? `RECALLED:${memory.token}` : "RECALLED:NONE";
  } else if (rememberMatch) {
    reply = `ACK:${rememberMatch[1]}`;
  } else if (content.includes("PONG")) {
    reply = "PONG";
  }

  const msgId = `msg_${randomUUID().slice(0, 8)}`;
  emit({
    type: "stream_event",
    session_id: sessionId,
    event: { type: "message_start", message: { id: msgId, role: "assistant", model } },
  });
  emit({
    type: "stream_event",
    session_id: sessionId,
    event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  });
  emit({
    type: "stream_event",
    session_id: sessionId,
    event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: reply } },
  });
  emit({
    type: "stream_event",
    session_id: sessionId,
    event: { type: "content_block_stop", index: 0 },
  });
  emit({
    type: "assistant",
    session_id: sessionId,
    message: { id: msgId, role: "assistant", model, content: [{ type: "text", text: reply }] },
  });
  emit({
    type: "result",
    subtype: "success",
    is_error: false,
    session_id: sessionId,
    uuid: randomUUID(),
    result: reply,
  });
});
