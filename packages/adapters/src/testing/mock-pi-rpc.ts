#!/usr/bin/env bun
// Deterministic real-stdio wire-faithful mock for `pi --mode rpc`.
// Exercises 100% of real PiAdapter process spawning, get_state, prompt, abort,
// assistantMessageEvent text_delta streaming, session memory persistence,
// and crash injection with ZERO LLM calls.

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

const stateDir = process.env.SCOUT_MOCK_PI_STATE_DIR ?? join(tmpdir(), "scout-mock-pi");
mkdirSync(stateDir, { recursive: true });

const sessionId = flagVal("--session") ?? `pi_${randomUUID().slice(0, 8)}`;
const memFile = join(stateDir, `${sessionId.replace(/[^a-zA-Z0-9._-]/g, "_")}.json`);
let memory: { token?: string; history: string[] } = { history: [] };
if (existsSync(memFile)) {
  try {
    memory = JSON.parse(readFileSync(memFile, "utf8")) as typeof memory;
  } catch {
    memory = { history: [] };
  }
}

function saveMemory(): void {
  writeFileSync(memFile, JSON.stringify(memory), "utf8");
}

function emit(obj: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

let activeHangTimer: ReturnType<typeof setTimeout> | null = null;
let isStreaming = false;

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let cmd: Record<string, unknown>;
  try {
    cmd = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return;
  }

  const type = typeof cmd.type === "string" ? cmd.type : "";
  const id = cmd.id;

  if (type === "get_state") {
    emit({
      type: "response",
      id,
      command: "get_state",
      success: true,
      data: { sessionId, isStreaming, model: "mock-pi" },
    });
    return;
  }

  if (type === "abort") {
    if (activeHangTimer) {
      clearTimeout(activeHangTimer);
      activeHangTimer = null;
    }
    isStreaming = false;
    emit({ type: "response", id, command: "abort", success: true });
    emit({ type: "turn_end", toolResults: [] });
    emit({ type: "agent_end", isTerminal: true });
    return;
  }

  if (type === "prompt") {
    const text = typeof cmd.message === "string" ? cmd.message : String(cmd.text ?? "");
    memory.history.push(text);
    emit({ type: "response", id, command: "prompt", success: true });

    if (text.includes("[[CRASH]]")) {
      process.stderr.write("mock-pi simulated fatal crash\n");
      process.exit(1);
    }

    isStreaming = true;
    emit({ type: "agent_start" });
    emit({ type: "turn_start" });

    if (text.includes("[[HANG]]")) {
      activeHangTimer = setTimeout(() => {}, 60_000);
      return;
    }

    const rememberMatch = text.match(/REMEMBER:([A-Z0-9_]+)/);
    if (rememberMatch) {
      memory.token = rememberMatch[1];
    }
    saveMemory();

    let reply = "MOCK_PI_OK";
    const streamMatch = text.match(/\[\[STREAM:(\d+)\]\]/);
    if (streamMatch) {
      const count = Math.min(50, Math.max(1, Number.parseInt(streamMatch[1]!, 10)));
      reply = Array.from({ length: count }, (_, i) => `tok-${i}`).join(" ");
    } else if (text.includes("RECALL")) {
      reply = memory.token ? `RECALLED:${memory.token}` : "RECALLED:NONE";
    } else if (rememberMatch) {
      reply = `ACK:${rememberMatch[1]}`;
    } else if (text.includes("PONG")) {
      reply = "PONG";
    }

    emit({
      type: "message_start",
      message: { role: "assistant", content: [] },
    });
    emit({
      type: "message_update",
      message: { role: "assistant", content: [{ type: "text", text: "" }] },
      assistantMessageEvent: { type: "text_start", contentIndex: 0 },
    });
    emit({
      type: "message_update",
      message: { role: "assistant", content: [{ type: "text", text: reply }] },
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: reply },
    });
    emit({
      type: "message_update",
      message: { role: "assistant", content: [{ type: "text", text: reply }] },
      assistantMessageEvent: { type: "text_end", contentIndex: 0 },
    });
    emit({
      type: "message_end",
      message: { role: "assistant", content: [{ type: "text", text: reply }] },
    });
    emit({ type: "turn_end", toolResults: [] });
    isStreaming = false;
    emit({ type: "agent_end", isTerminal: true });
    return;
  }

  emit({ type: "response", id, command: type, success: true });
});
