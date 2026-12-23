import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { AgentSessionStreamEvent } from "../../protocol/primitives.js";
import { antigravitySpawnEnvironment, parseAntigravityVersion } from "../acp/adapter.js";
import { createAdapter } from "./adapter.js";
import { antigravityTurnOutcome, classifyAntigravityError } from "./turn-outcome.js";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(prefix: string) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

// A fake agy. A prompt's text picks its behavior:
//   slow  - send "A", then wait. A second prompt steers (the first answers end_turn),
//           and session/cancel answers "cancelled".
//   wake  - answer at once, then wake itself 3 s later with no prompt open.
//   env   - reply with the spawn environment it sees.
const FAKE_AGY = `#!/usr/bin/env bun
import { createInterface } from "node:readline";
const out = (message) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
const chunk = (sessionId, text) => out({ method: "session/update", params: { sessionId,
  update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
let pending = null;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === "initialize") {
    out({ id, result: { protocolVersion: 1, authMethods: [],
      agentInfo: { name: "agy", version: process.env.FAKE_AGY_VERSION || "1.5.20" },
      agentCapabilities: { loadSession: true, sessionCapabilities: { resume: {} } } } });
  } else if (method === "session/new" || method === "session/resume") {
    out({ id, result: { sessionId: "native-session" } });
  } else if (method === "session/cancel") {
    if (pending) { out({ id: pending, result: { stopReason: "cancelled" } }); pending = null; }
  } else if (method === "session/prompt") {
    const text = params.prompt?.[0]?.text ?? "";
    if (pending) {
      out({ id: pending, result: { stopReason: "end_turn" } });
      pending = null;
      chunk(params.sessionId, "B");
      out({ id, result: { stopReason: "end_turn" } });
    } else if (text === "slow") {
      chunk(params.sessionId, "A");
      pending = id;
    } else if (text === "wake") {
      chunk(params.sessionId, "first");
      out({ id, result: { stopReason: "end_turn" } });
      setTimeout(() => chunk(params.sessionId, "woke"), 3000);
    } else if (text === "env") {
      chunk(params.sessionId, JSON.stringify({ tmp: process.env.TMPDIR,
        autoUpdate: process.env.AGY_CLI_DISABLE_AUTO_UPDATE, key: process.env.GEMINI_API_KEY ?? null }));
      out({ id, result: { stopReason: "end_turn" } });
    }
  } else if (id !== undefined) {
    out({ id, result: {} });
  }
}`;

function fixture(env: Record<string, string> = {}) {
  const dir = tempDir("scout-agy-parity-");
  const command = join(dir, "agy");
  writeFileSync(command, FAKE_AGY, { mode: 0o700 });
  const adapter = createAdapter({
    sessionId: "scout-session", name: "Antigravity", cwd: dir, env,
    options: { command, startupTimeoutMs: 3000 },
  });
  const events: AgentSessionStreamEvent[] = [];
  const waiters = new Set<() => void>();
  adapter.on("event", (event) => {
    events.push(event);
    for (const waiter of waiters) waiter();
  });
  const waitFor = (predicate: () => boolean, timeoutMs = 10_000) => new Promise<void>((resolve, reject) => {
    if (predicate()) return resolve();
    const timer = setTimeout(() => { waiters.delete(check); reject(new Error("timed out")); }, timeoutMs);
    const check = () => { if (predicate()) { clearTimeout(timer); waiters.delete(check); resolve(); } };
    waiters.add(check);
  });
  const ends = () => events.filter((event) => event.event === "turn:end");
  const text = () => events.filter((event) => event.event === "block:delta").map((event) => event.text).join("");
  return { adapter, events, waitFor, ends, text };
}

test("parses the versions agy reports", () => {
  expect(parseAntigravityVersion("1.5.20")).toEqual([1, 5, 20]);
  expect(parseAntigravityVersion("agy_acp_server_1.5.1")).toEqual([1, 5, 1]);
  expect(parseAntigravityVersion("dev")).toBeNull();
});

test("refuses an agy older than 1.5.1 and names the fix", async () => {
  const { adapter } = fixture({ FAKE_AGY_VERSION: "1.4.9" });
  try {
    await expect(adapter.start()).rejects.toThrow("agy update");
  } finally { await adapter.shutdown(); }
});

test("spawns agy with auto-update off, its own temp directory, and no Google API keys", async () => {
  const env = antigravitySpawnEnvironment({ PATH: "/bin", GEMINI_API_KEY: "k", GOOGLE_CLOUD_PROJECT: "p", HOME: "/h" }, "/t");
  expect(env).toEqual({ PATH: "/bin", HOME: "/h", AGY_CLI_DISABLE_AUTO_UPDATE: "true", TMPDIR: "/t" });

  const { adapter, ends, text, waitFor } = fixture();
  try {
    await adapter.start();
    adapter.send({ sessionId: "scout-session", text: "env" });
    await waitFor(() => ends().length === 1);
    const seen = JSON.parse(text());
    expect(seen.autoUpdate).toBe("true");
    expect(seen.tmp).toContain("scout-agy-");
    expect(existsSync(seen.tmp)).toBe(true);
    await adapter.shutdown();
    expect(existsSync(seen.tmp)).toBe(false);
  } finally { await adapter.shutdown(); }
});

test("a steer carries the running turn: one turn, both replies, no cancel", async () => {
  const { adapter, ends, text, waitFor } = fixture();
  try {
    await adapter.start();
    adapter.send({ sessionId: "scout-session", text: "slow" });
    await waitFor(() => text() === "A");
    const observed = adapter.observeExisting();
    expect(observed).toMatchObject({ state: "active", steer: true });
    const result = adapter.submitExisting({ sessionId: observed.sessionId!, token: observed.token }, "steer", "also B");
    expect(result.accepted).toBe(true);
    await waitFor(() => ends().length === 1);
    expect(text()).toBe("AB");
    expect(ends()[0]).toMatchObject({ status: "completed" });
  } finally { await adapter.shutdown(); }
});

test("a cancel ends the turn when agy answers cancelled", async () => {
  const { adapter, ends, text, waitFor } = fixture();
  try {
    await adapter.start();
    adapter.send({ sessionId: "scout-session", text: "slow" });
    await waitFor(() => text() === "A");
    adapter.interrupt();
    await waitFor(() => ends().length === 1);
    expect(ends()[0]).toMatchObject({ status: "stopped" });
  } finally { await adapter.shutdown(); }
});

test("work agy starts on its own opens a turn instead of being dropped", async () => {
  const { adapter, ends, text, waitFor } = fixture();
  try {
    await adapter.start();
    adapter.send({ sessionId: "scout-session", text: "wake" });
    await waitFor(() => ends().length === 2, 15_000);
    expect(text()).toBe("firstwoke");
    expect(ends().map((end) => end.event === "turn:end" && end.status)).toEqual(["completed", "completed"]);
  } finally { await adapter.shutdown(); }
}, 20_000);

test("classifies agy's error steps", () => {
  expect(classifyAntigravityError("Error 429, Message: Resource has been exhausted, Status: RESOURCE_EXHAUSTED"))
    .toMatchObject({ kind: "failed", reason: "usage_limit" });
  expect(classifyAntigravityError("INVALID_ARGUMENT (code 400): messages.3.content.0.thinking.signature: Field required"))
    .toMatchObject({ kind: "failed", reason: "broken_session" });
  expect(classifyAntigravityError("Error 500, Message: backend fell over, Status: INTERNAL"))
    .toEqual({ kind: "failed", reason: "error", message: "Antigravity failed: backend fell over (INTERNAL, HTTP 500)" });
});

test("reads only the steps the current prompt added", async () => {
  const home = tempDir("scout-agy-home-");
  const dir = join(home, ".gemini", "antigravity-cli", "conversations");
  mkdirSync(dir, { recursive: true });
  const database = new DatabaseSync(join(dir, "native-session.db"));
  database.exec("PRAGMA journal_mode = WAL; CREATE TABLE steps (idx INTEGER, step_type INTEGER, status INTEGER, step_payload BLOB)");
  const insert = database.prepare("INSERT INTO steps VALUES (?, ?, 3, ?)");
  insert.run(0, 17, new TextEncoder().encode("Error 500, Message: old failure, Status: INTERNAL"));
  insert.run(1, 15, new TextEncoder().encode("reply"));
  expect(await antigravityTurnOutcome("native-session", 0, home)).toEqual({ kind: "ok" });
  insert.run(2, 17, new TextEncoder().encode("Error 429, Message: quota, Status: RESOURCE_EXHAUSTED"));
  expect(await antigravityTurnOutcome("native-session", 1, home)).toMatchObject({ reason: "usage_limit" });
  database.close();
  expect(await antigravityTurnOutcome("../escape", 0, home)).toEqual({ kind: "ok" });
});

test("reads turn outcome errors from desktop antigravity conversation logs", async () => {
  const home = tempDir("scout-agy-desktop-outcome-");
  const dir = join(home, ".gemini", "antigravity", "conversations");
  mkdirSync(dir, { recursive: true });
  const database = new DatabaseSync(join(dir, "desktop-session.db"));
  database.exec("PRAGMA journal_mode = WAL; CREATE TABLE steps (idx INTEGER, step_type INTEGER, status INTEGER, step_payload BLOB)");
  const insert = database.prepare("INSERT INTO steps VALUES (?, ?, 3, ?)");
  insert.run(0, 15, new TextEncoder().encode("reply"));
  insert.run(1, 17, new TextEncoder().encode("Error 429, Message: quota, Status: RESOURCE_EXHAUSTED"));
  expect(await antigravityTurnOutcome("desktop-session", 0, home)).toMatchObject({ reason: "usage_limit" });
  expect(await antigravityTurnOutcome("desktop-session", 0, home, "antigravity")).toMatchObject({ reason: "usage_limit" });
  expect(await antigravityTurnOutcome("desktop-session", 0, home, "../escape")).toEqual({ kind: "ok" });
  database.close();
});
