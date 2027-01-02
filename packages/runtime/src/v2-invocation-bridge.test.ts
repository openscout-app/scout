import { DispatchStalledError } from "./dispatch-stalled.js";
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAcpAdapter } from "@openscout/agent-sessions";
import { acpPlugin, claudePlugin, createScoutRuntime } from "@openscout/adapters";
import type { AgentEndpoint, InvocationRequest } from "@openscout/protocol";
import { invokeLocalEndpointViaV2, isV2StructuredTransport } from "./v2-invocation-bridge.js";

const MOCK_CLAUDE_BIN = join(import.meta.dir, "..", "..", "adapters", "src", "testing", "mock-claude-cli.ts");
const MOCK_ACP_BIN = join(import.meta.dir, "..", "..", "adapters", "src", "testing", "mock-acp-cli.ts");
chmodSync(MOCK_CLAUDE_BIN, 0o755);
chmodSync(MOCK_ACP_BIN, 0o755);

function makeEndpoint(overrides: Partial<AgentEndpoint>): AgentEndpoint {
  return {
    id: "ep-1",
    agentId: "agent-1",
    nodeId: "node-1",
    harness: "claude",
    transport: "claude_stream_json",
    state: "idle",
    cwd: "/tmp",
    ...overrides,
  };
}

function makeInvocation(overrides: Partial<InvocationRequest>): InvocationRequest {
  return {
    id: `inv_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    requesterId: "operator",
    requesterNodeId: "node-1",
    targetAgentId: "agent-1",
    action: "consult",
    task: "PONG",
    createdAt: Date.now(),
    ...overrides,
  };
}

describe("Seam 2: v2-invocation-bridge (zero-LLM real-stdio subprocess mocks)", () => {
  test("routes claude_stream_json through shared v2 ScoutRuntime, observes nativeId immediately, and remembers across cold resume", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-seam2-claude-"));
    const prevBin = process.env.OPENSCOUT_CLAUDE_BIN;
    const prevState = process.env.SCOUT_MOCK_CLAUDE_STATE_DIR;
    process.env.OPENSCOUT_CLAUDE_BIN = MOCK_CLAUDE_BIN;
    process.env.SCOUT_MOCK_CLAUDE_STATE_DIR = join(dir, "mock-state");

    const runtime = createScoutRuntime({
      localNodeId: "seam2-broker",
      storePath: join(dir, "v2.sqlite"),
      plugins: [claudePlugin({ provider: { claudeDir: join(dir, ".claude") } })],
    });

    try {
      const observed: string[] = [];
      const ep1 = makeEndpoint({ cwd: dir, transport: "claude_stream_json" });

      const peer = { requesterId: "lead", conversationId: "dm", messageId: "msg-1" };
      const history = (id: string) => JSON.parse(readFileSync(join(dir, "mock-state", id + ".json"), "utf8")).history;
      const r1 = await invokeLocalEndpointViaV2(
        ep1,
        makeInvocation({ ...peer, task: "REMEMBER:SEAM2_TOKEN" }),
        {
          onSessionObserved(meta) {
            if (typeof meta.externalSessionId === "string") observed.push(meta.externalSessionId);
          },
        },
        { runtime },
      );

      expect(r1.output).toBe("ACK:SEAM2_TOKEN");
      expect(r1.externalSessionId).toBeTruthy();
      expect(observed).toContain(r1.externalSessionId!);

      // Close live handle completely and invoke again with externalSessionId -> cold resume remembers token!
      const v2SessionId = String(r1.metadata?.v2SessionId);
      await runtime.pipeline.control({ target: { kind: "session", id: v2SessionId }, action: "close", senderId: "test" });

      const ep2 = makeEndpoint({
        cwd: dir,
        transport: "claude_stream_json",
        metadata: { ...r1.metadata, externalSessionId: r1.externalSessionId },
      });
      const r2 = await invokeLocalEndpointViaV2(
        ep2,
        makeInvocation({ ...peer, messageId: "msg-2", task: "RECALL" }),
        {},
        { runtime },
      );
      expect(r2.output).toBe("RECALLED:SEAM2_TOKEN");
      expect(r2.externalSessionId).toBe(r1.externalSessionId);
      const [initial, follow] = history(r1.externalSessionId!);
      expect(initial).toContain("Scout connects agents");
      expect(follow).toContain("Your final answer is the reply.");
      expect(follow).not.toContain("Scout connects agents");
      const fresh = await invokeLocalEndpointViaV2(ep2, makeInvocation({
        ...peer, messageId: "msg-3", task: "RECALL", execution: { session: "new" },
      }), {}, { runtime });
      expect(fresh.output).toBe("RECALLED:NONE");
      expect(fresh.externalSessionId).not.toBe(r1.externalSessionId);
      expect(history(fresh.externalSessionId!)[0]).toContain("Scout connects agents");
    } finally {
      await runtime.shutdown();
      if (prevBin === undefined) delete process.env.OPENSCOUT_CLAUDE_BIN;
      else process.env.OPENSCOUT_CLAUDE_BIN = prevBin;
      if (prevState === undefined) delete process.env.SCOUT_MOCK_CLAUDE_STATE_DIR;
      else process.env.SCOUT_MOCK_CLAUDE_STATE_DIR = prevState;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("routes ACP transports through v2 and delegates legacy tmux to fallbackInvoke cleanly", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-seam2-acp-"));
    const runtime = createScoutRuntime({
      localNodeId: "seam2-broker",
      storePath: join(dir, "v2.sqlite"),
      plugins: [
        acpPlugin({
          harness: "kimi",
          adapterId: "kimi-acp",
          binaryCheck: { command: MOCK_ACP_BIN },
          factory: (cfg) =>
            createAcpAdapter({
              ...cfg,
              options: { ...cfg.options, adapterType: "kimi-acp", command: MOCK_ACP_BIN, args: [], requireAuth: false },
            }),
        }),
      ],
    });

    try {
      expect(isV2StructuredTransport("claude_stream_json")).toBe(true);
      expect(isV2StructuredTransport("kimi_acp")).toBe(true);
      expect(isV2StructuredTransport("tmux")).toBe(false);

      const rAcp = await invokeLocalEndpointViaV2(
        makeEndpoint({ cwd: dir, harness: "kimi" as never, transport: "kimi_acp" as never }),
        makeInvocation({ task: "PONG" }),
        {},
        { runtime },
      );
      expect(rAcp.output).toBe("PONG");
      expect(rAcp.externalSessionId).toMatch(/^acp_/);

      let fallbackCalled = 0;
      const rTmux = await invokeLocalEndpointViaV2(
        makeEndpoint({ cwd: dir, transport: "tmux" }),
        makeInvocation({ task: "legacy tmux prompt" }),
        {},
        {
          runtime,
          fallbackInvoke: async () => {
            fallbackCalled += 1;
            return { output: "from-legacy-tmux" };
          },
        },
      );
      expect(fallbackCalled).toBe(1);
      expect(rTmux.output).toBe("from-legacy-tmux");

      // Keep the broker's submission-unknown signal intact across the bridge.
      const stalled = new DispatchStalledError({ sessionName: "live", paneTail: "", retries: 0 });
      let attempts = 0;
      await expect(invokeLocalEndpointViaV2(
        makeEndpoint({ cwd: dir, transport: "tmux" }),
        makeInvocation({ task: "delayed paste" }),
        {},
        { runtime, fallbackInvoke: async () => { attempts++; throw stalled; } },
      )).rejects.toBe(stalled);
      expect(attempts).toBe(1);
    } finally {
      await runtime.shutdown();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("honors hooks.shouldContinue() by interrupting live turn via v2 control (never returns empty success)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-seam2-cancel-"));
    const prevBin = process.env.OPENSCOUT_CLAUDE_BIN;
    const prevState = process.env.SCOUT_MOCK_CLAUDE_STATE_DIR;
    process.env.OPENSCOUT_CLAUDE_BIN = MOCK_CLAUDE_BIN;
    process.env.SCOUT_MOCK_CLAUDE_STATE_DIR = join(dir, "mock-state");

    const runtime = createScoutRuntime({
      localNodeId: "seam2-broker",
      storePath: join(dir, "v2.sqlite"),
      plugins: [claudePlugin({ provider: { claudeDir: join(dir, ".claude") } })],
    });

    try {
      let allowContinue = true;
      setTimeout(() => {
        allowContinue = false;
      }, 250);

      let caught: Error | null = null;
      try {
        await invokeLocalEndpointViaV2(
          makeEndpoint({ cwd: dir, transport: "claude_stream_json" }),
          makeInvocation({ task: "[[HANG]]" }),
          { shouldContinue: () => allowContinue },
          { runtime },
        );
      } catch (err) {
        caught = err as Error;
      }

      expect(caught).not.toBeNull();
      expect(caught!.message).toContain("cancelled:");
    } finally {
      await runtime.shutdown();
      if (prevBin === undefined) delete process.env.OPENSCOUT_CLAUDE_BIN;
      else process.env.OPENSCOUT_CLAUDE_BIN = prevBin;
      if (prevState === undefined) delete process.env.SCOUT_MOCK_CLAUDE_STATE_DIR;
      else process.env.SCOUT_MOCK_CLAUDE_STATE_DIR = prevState;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("preserves full endpointInvocationPrompt context/attachments and falls back on live_session_not_attachable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-seam2-prompt-"));
    const prevBin = process.env.OPENSCOUT_CLAUDE_BIN;
    const prevState = process.env.SCOUT_MOCK_CLAUDE_STATE_DIR;
    process.env.OPENSCOUT_CLAUDE_BIN = MOCK_CLAUDE_BIN;
    process.env.SCOUT_MOCK_CLAUDE_STATE_DIR = join(dir, "mock-state");

    const runtime = createScoutRuntime({
      localNodeId: "seam2-broker",
      storePath: join(dir, "v2.sqlite"),
      plugins: [claudePlugin({ provider: { claudeDir: join(dir, ".claude") } })],
    });

    try {
      // Context carries REMEMBER:CTX_TOKEN so only a prompt-preserving bridge remembers it.
      const r1 = await invokeLocalEndpointViaV2(
        makeEndpoint({ cwd: dir, transport: "claude_stream_json" }),
        makeInvocation({
          task: "hello",
          context: { extraNote: "REMEMBER:CTX_TOKEN" },
        }),
        {},
        { runtime },
      );
      expect(r1.output).toBe("ACK:CTX_TOKEN");

      // Simulate live_session_not_attachable by passing a stubbed runtime pipeline that refuses attachment.
      let fallbackCount = 0;
      const stubRuntime = {
        ...runtime,
        pipeline: {
          ...runtime.pipeline,
          localNodeId: "seam2-broker",
          dispatch: async () => ({
            ok: false as const,
            error: {
              code: "live_session_not_attachable" as const,
              message: "Session is live in an interactive terminal.",
              nothingSent: true,
              retryable: false,
            },
          }),
        },
      } as unknown as typeof runtime;

      const rFallback = await invokeLocalEndpointViaV2(
        makeEndpoint({ cwd: dir, transport: "claude_stream_json" }),
        makeInvocation({ task: "PONG" }),
        {},
        {
          runtime: stubRuntime,
          fallbackInvoke: async () => {
            fallbackCount += 1;
            return { output: "delivered-to-open-terminal" };
          },
        },
      );
      expect(fallbackCount).toBe(1);
      expect(rFallback.output).toBe("delivered-to-open-terminal");
    } finally {
      await runtime.shutdown();
      if (prevBin === undefined) delete process.env.OPENSCOUT_CLAUDE_BIN;
      else process.env.OPENSCOUT_CLAUDE_BIN = prevBin;
      if (prevState === undefined) delete process.env.SCOUT_MOCK_CLAUDE_STATE_DIR;
      else process.env.SCOUT_MOCK_CLAUDE_STATE_DIR = prevState;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
