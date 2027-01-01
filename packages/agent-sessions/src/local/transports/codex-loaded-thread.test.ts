import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  inspectLoadedCodexThread,
  sampleLoadedCodexThread,
  interruptLoadedCodexThread,
  steerLoadedCodexThread,
} from "./codex-loaded-thread.js";

type RpcHandler = (
  method: string,
  params: Record<string, unknown>,
) => { result?: unknown; error?: { code?: number; message: string }; drop?: boolean } | void;

async function withMockCodexDaemon(handler: RpcHandler, run: (socketPath: string, methods: string[]) => Promise<void>, userAgent = "Codex/0.180.0") {
  const dir = mkdtempSync(join(tmpdir(), "codex-loaded-"));
  const socketPath = join(dir, "control.sock");
  const methods: string[] = [];
  const server = Bun.serve({
    unix: socketPath,
    fetch(req, srv) {
      if (srv.upgrade(req)) return undefined;
      return new Response("upgrade required", { status: 426 });
    },
    websocket: {
      message(ws, raw) {
        const text = typeof raw === "string" ? raw : Buffer.from(raw).toString("utf8");
        const msg = JSON.parse(text) as { id?: string; method?: string; params?: Record<string, unknown> };
        if (!msg.method) return;
        methods.push(msg.method);
        if (msg.method === "initialize") {
          ws.send(JSON.stringify({ id: msg.id, result: { ok: true, userAgent } }));
          return;
        }
        if (msg.method === "initialized" || !msg.id) return;
        const reply = handler(msg.method, msg.params ?? {});
        if (!reply || reply.drop) {
          ws.close();
          return;
        }
        if (reply.error) {
          ws.send(JSON.stringify({ id: msg.id, error: reply.error }));
        } else {
          ws.send(JSON.stringify({ id: msg.id, result: reply.result ?? {} }));
        }
      },
    },
  });

  try {
    await run(socketPath, methods);
  } finally {
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a loaded thread sample is pinned, ephemeral and never retried as a real turn", async () => {
  const input = { threadId: "thread", expectedTurnId: "finished", model: "sample-model", prompt: "Suggest" };
  let state = "idle";
  let outcome = "ok";
  const calls: Record<string, unknown>[] = [];
  await withMockCodexDaemon((method, params) => {
    if (method === "thread/read") return { result: { thread: { id: "thread", modelProvider: "openai", status: { type: state } } } };
    calls.push(params);
    if (outcome === "drop") return { drop: true };
    if (outcome === "unsupported") return { error: { code: -32601, message: "Unknown method" } };
    return { result: { sourceTurnId: outcome === "stale" ? "other" : "finished", text: null, inputTokens: 100, cachedInputTokens: 70 } };
  }, async (path, methods) => {
    const sample = () => sampleLoadedCodexThread(input, path);
    expect(await sample()).toEqual({ status: "sampled", text: null, inputTokens: 100, cachedInputTokens: 70 });
    expect(calls[0]).toEqual({ ...input, effort: "low", disableMcp: true, interruptOnCancel: true });
    for (outcome of ["stale", "drop", "unsupported"]) {
      expect((await sample()).status).toBe(outcome === "unsupported" ? "unavailable" : "skipped");
    }
    state = "active";
    expect((await sample()).status).toBe("skipped");
    state = "notLoaded";
    expect((await sample()).status).toBe("unavailable");
    expect(calls).toHaveLength(4);
    expect([...new Set(methods)]).toEqual(["initialize", "initialized", "thread/read", "thread/sample"]);
  });
  await withMockCodexDaemon(() => undefined, async (path, methods) => {
    expect((await sampleLoadedCodexThread(input, path)).status).toBe("unavailable");
    expect(methods).not.toContain("thread/sample");
  }, "Codex/0.172.0");
});

describe("codex-loaded-thread strict steer and interrupt", () => {
  test("steerLoadedCodexThread steers active turn and never promotes to turn/start when turn ends", async () => {
    let steerCount = 0;
    await withMockCodexDaemon((method, params) => {
      if (method === "thread/read") {
        return { result: { thread: { id: params.threadId, status: { type: "active", activeFlags: [] } } } };
      }
      if (method === "thread/turns/list") {
        return { result: { data: [{ id: "turn-42", status: "inProgress" }] } };
      }
      if (method === "turn/steer") {
        steerCount += 1;
        if (steerCount === 1) {
          return { result: { turnId: params.expectedTurnId } };
        }
        return { error: { code: -32000, message: "No active turn in progress (turn completed)" } };
      }
      return { result: {} };
    }, async (socketPath, methods) => {
      expect(await inspectLoadedCodexThread("thread-1", socketPath)).toEqual({ state: "active", turnId: "turn-42" });

      const steered = await steerLoadedCodexThread("thread-1", "turn-42", "Focus on tests", socketPath);
      expect(steered).toEqual({ status: "accepted", outcome: "steered", turnId: "turn-42" });

      // Turn ended between inspection and steer: must return "changed" and NEVER call turn/start.
      const ended = await steerLoadedCodexThread("thread-1", "turn-42", "Late steer", socketPath);
      expect(ended.status).toBe("changed");
      expect(methods).not.toContain("turn/start");

      // Wrong expectedTurnId returns "changed" before submitting.
      const stale = await steerLoadedCodexThread("thread-1", "turn-99", "Wrong turn", socketPath);
      expect(stale.status).toBe("changed");
    });
  });

  test("interruptLoadedCodexThread returns not_active on idle, refused on blocked, accepted on active, and unconfirmed on drop", async () => {
    let mode: "idle" | "blocked" | "active" | "drop" = "idle";
    const interrupted: Array<Record<string, unknown>> = [];
    await withMockCodexDaemon((method, params) => {
      if (method === "thread/read") {
        if (mode === "idle") {
          return { result: { thread: { id: params.threadId, status: { type: "idle" } } } };
        }
        if (mode === "blocked") {
          return { result: { thread: { id: params.threadId, status: { type: "active", activeFlags: ["waitingOnApproval"] } } } };
        }
        return { result: { thread: { id: params.threadId, status: { type: "active", activeFlags: [] } } } };
      }
      if (method === "thread/turns/list") {
        return { result: { data: [{ id: "turn-7", status: "inProgress" }] } };
      }
      if (method === "turn/interrupt") {
        interrupted.push(params);
        if (mode === "drop") return { drop: true };
        return { result: {} };
      }
      return { result: {} };
    }, async (socketPath) => {
      expect(await interruptLoadedCodexThread("thread-1", undefined, socketPath)).toEqual({ status: "not_active" });

      mode = "blocked";
      expect(await interruptLoadedCodexThread("thread-1", undefined, socketPath)).toEqual({
        status: "refused",
        detail: "session_blocked:approval",
      });

      mode = "active";
      expect(await interruptLoadedCodexThread("thread-1", "turn-wrong", socketPath)).toEqual({
        status: "changed",
        turnId: "turn-7",
      });
      expect(await interruptLoadedCodexThread("thread-1", "turn-7", socketPath)).toEqual({
        status: "accepted",
        turnId: "turn-7",
      });

      mode = "drop";
      const dropped = await interruptLoadedCodexThread("thread-1", "turn-7", socketPath);
      expect(dropped.status).toBe("unconfirmed");
      expect(dropped.turnId).toBe("turn-7");
      expect(interrupted).toEqual([
        { threadId: "thread-1", turnId: "turn-7" },
        { threadId: "thread-1", turnId: "turn-7" },
      ]);
    });
  });
});
