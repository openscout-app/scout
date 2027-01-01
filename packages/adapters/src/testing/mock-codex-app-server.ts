#!/usr/bin/env bun
// Deterministic real-stdio wire-faithful mock for `codex app-server` JSON-RPC.
// Exercises 100% of real CodexAdapter process spawning, initialize, thread/start,
// thread/resume, turn/start, turn/interrupt, item/agentMessage/delta streaming,
// cold-resume thread memory, and crash injection with ZERO LLM calls.

import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const stateDir = process.env.SCOUT_MOCK_CODEX_STATE_DIR ?? join(tmpdir(), "scout-mock-codex");
mkdirSync(stateDir, { recursive: true });

interface ThreadMemory {
  readonly id: string;
  token?: string;
  history: string[];
}

function memoryPath(threadId: string): string {
  return join(stateDir, `${threadId}.json`);
}

function loadMemory(threadId: string): ThreadMemory {
  const path = memoryPath(threadId);
  if (existsSync(path)) {
    try {
      return JSON.parse(readFileSync(path, "utf8")) as ThreadMemory;
    } catch {
      // fall through
    }
  }
  return { id: threadId, history: [] };
}

function saveMemory(mem: ThreadMemory): void {
  writeFileSync(memoryPath(mem.id), JSON.stringify(mem), "utf8");
}

function emit(obj: Record<string, unknown>): void {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

let activeHangTimer: ReturnType<typeof setTimeout> | null = null;
let activeTurn: { threadId: string; turnId: string } | null = null;

function extractPromptText(params: Record<string, unknown>): string {
  const input = params.input;
  if (typeof input === "string") return input;
  if (Array.isArray(input)) {
    return input
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
          return (part as { text: string }).text;
        }
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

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

  const id = msg.id;
  const method = typeof msg.method === "string" ? msg.method : "";
  const params = (msg.params ?? {}) as Record<string, unknown>;

  if (method === "initialize") {
    emit({ id, result: { serverInfo: { name: "mock-codex-app-server", version: "1.0.0" } } });
    return;
  }

  if (method === "thread/start" || method === "thread/resume") {
    const requestedId = typeof params.threadId === "string" && params.threadId.trim() ? params.threadId.trim() : null;
    const threadId = requestedId ?? randomUUID();
    const mem = loadMemory(threadId);
    saveMemory(mem);
    const thread = {
      id: threadId,
      path: join(stateDir, `rollout-mock-${threadId}.jsonl`),
      cwd: typeof params.cwd === "string" ? params.cwd : process.cwd(),
      name: "Mock Codex",
    };
    emit({ id, result: { thread } });
    emit({ method: "thread/started", params: { thread } });
    emit({ method: "thread/status/changed", params: { threadId, status: { type: "idle" } } });
    return;
  }

  if (method === "turn/interrupt") {
    if (activeHangTimer) {
      clearTimeout(activeHangTimer);
      activeHangTimer = null;
    }
    emit({ id, result: {} });
    if (activeTurn) {
      const { threadId, turnId } = activeTurn;
      activeTurn = null;
      emit({
        method: "turn/completed",
        params: { threadId, turn: { id: turnId, status: "interrupted", error: null } },
      });
    }
    return;
  }

  if (method === "turn/start") {
    const threadId = typeof params.threadId === "string" && params.threadId.trim() ? params.threadId.trim() : randomUUID();
    const turnId = `turn_${randomUUID().slice(0, 8)}`;
    const itemId = `msg_${randomUUID().slice(0, 8)}`;
    const text = extractPromptText(params);
    const mem = loadMemory(threadId);
    mem.history.push(text);

    emit({ id, result: { turn: { id: turnId } } });
    emit({ method: "turn/started", params: { threadId, turn: { id: turnId, status: "inProgress" } } });

    if (text.includes("[[CRASH]]")) {
      process.stderr.write("mock-codex simulated fatal crash\n");
      process.exit(1);
    }

    if (text.includes("[[HANG]]")) {
      activeTurn = { threadId, turnId };
      activeHangTimer = setTimeout(() => {}, 60_000);
      return;
    }

    const rememberMatch = text.match(/REMEMBER:([A-Z0-9_]+)/);
    if (rememberMatch) {
      mem.token = rememberMatch[1];
    }
    saveMemory(mem);

    const streamMatch = text.match(/\[\[STREAM:(\d+)\]\]/);
    emit({
      method: "item/started",
      params: { threadId, turnId, item: { type: "agentMessage", id: itemId, text: "" } },
    });

    let finalText = "MOCK_CODEX_OK";
    if (streamMatch) {
      const count = Math.min(50, Math.max(1, Number.parseInt(streamMatch[1]!, 10)));
      const chunks: string[] = [];
      for (let i = 0; i < count; i++) {
        const chunk = i === count - 1 ? `tok-${i}` : `tok-${i} `;
        chunks.push(chunk);
        emit({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId, delta: chunk } });
      }
      finalText = chunks.join("");
    } else {
      if (text.includes("RECALL")) {
        finalText = mem.token ? `RECALLED:${mem.token}` : "RECALLED:NONE";
      } else if (rememberMatch) {
        finalText = `ACK:${rememberMatch[1]}`;
      } else if (text.includes("PONG")) {
        finalText = "PONG";
      }
      emit({ method: "item/agentMessage/delta", params: { threadId, turnId, itemId, delta: finalText } });
    }

    emit({
      method: "item/completed",
      params: { threadId, turnId, item: { type: "agentMessage", id: itemId, text: finalText } },
    });
    emit({
      method: "turn/completed",
      params: { threadId, turn: { id: turnId, status: "completed", error: null } },
    });
    return;
  }

  if (id !== undefined) {
    emit({ id, result: {} });
  }
});
