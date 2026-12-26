import { describe, expect, test } from "bun:test";
import { startServer } from "@openscout/core";
import { BaseAdapter, type AdapterConfig, type Prompt } from "@openscout/agent-sessions";
import { claudePlugin, createCompatShimHandler, createScoutRuntime } from "./index.js";

class FastEchoSession extends BaseAdapter {
  readonly type = "fast-echo";
  constructor(config: AdapterConfig) {
    super(config);
  }
  async start(): Promise<void> {
    this.session.providerMeta = {
      claudeSessionId: (this.config.options?.claudeSessionId as string | undefined) ?? "nat_compat_1",
    };
    this.setStatus("active");
  }
  send(prompt: Prompt): void {
    const turnId = `t_${Date.now()}`;
    this.emit("event", {
      event: "turn:start",
      sessionId: this.session.id,
      turn: { id: turnId, sessionId: this.session.id, status: "streaming", startedAt: Date.now() },
    });
    queueMicrotask(() => {
      this.emit("event", {
        event: "block:delta",
        sessionId: this.session.id,
        turnId,
        blockId: "b1",
        text: `reply:${prompt.text}`,
      });
      this.emit("event", {
        event: "turn:end",
        sessionId: this.session.id,
        turnId,
        status: "completed",
      });
    });
  }
  interrupt(): void {}
  async shutdown(): Promise<void> {
    this.setStatus("closed");
  }
}

describe("@openscout/adapters outside-core compat shim", () => {
  test("GET /health, POST /api/sessions/reply (Scout Web Continue), and POST /v1/deliver route cleanly through v2 pipeline", async () => {
    const runtime = createScoutRuntime({
      localNodeId: "test-v2",
      plugins: [
        claudePlugin({
          skipBinaryCheck: true,
          factory: (cfg) => new FastEchoSession(cfg),
        }),
      ],
    });
    const server = await startServer({
      pipeline: runtime.pipeline,
      port: 0,
      extraHandlers: [createCompatShimHandler(runtime.pipeline)],
    });

    try {
      // Blocker 1 regression: foreign Origin and non-JSON Content-Type MUST be rejected on compat shim routes!
      const csrf = await fetch(`${server.url}/v1/deliver`, {
        method: "POST",
        headers: { origin: "https://evil.example.com", "content-type": "text/plain" },
        body: JSON.stringify({ projectDir: "/tmp/evil", harness: "claude", body: "pwn" }),
      });
      expect(csrf.status).toBe(403);

      const badCt = await fetch(`${server.url}/api/sessions/reply`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "{}",
      });
      expect(badCt.status).toBe(415);

      const healthRes = await fetch(`${server.url}/health`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { ok: boolean; runtime: string; nodeId: string };
      expect(health.ok).toBe(true);
      expect(health.runtime).toBe("v2");
      expect(health.nodeId).toBe("test-v2");

      // Legacy /v1/deliver spawns a fresh session cleanly and awaits completion when wait: true.
      const deliverRes = await fetch(`${server.url}/v1/deliver`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectDir: "/tmp/compat-proj",
          harness: "claude",
          body: "hello v1 deliver",
          wait: true,
        }),
      });
      expect(deliverRes.status).toBe(200);
      const delivered = (await deliverRes.json()) as {
        ok: boolean;
        session: { id: string };
        flight: { state: string; output: string };
      };
      expect(delivered.ok).toBe(true);
      expect(delivered.flight.state).toBe("completed");
      expect(delivered.flight.output).toBe("reply:hello v1 deliver");

      // Scout Web Continue -> POST /api/sessions/reply routes to the same canonical session.
      const replyRes = await fetch(`${server.url}/api/sessions/reply`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          sessionId: delivered.session.id,
          body: "continue please",
          requestId: "web-cont-1",
          wait: true,
        }),
      });
      expect(replyRes.status).toBe(200);
      const replied = (await replyRes.json()) as {
        ok: boolean;
        sent: boolean;
        flight: { state: string; output: string };
      };
      expect(replied.ok).toBe(true);
      expect(replied.sent).toBe(true);
      expect(replied.flight.output).toBe("reply:continue please");
    } finally {
      await server.stop();
      await runtime.shutdown();
    }
  });
});
