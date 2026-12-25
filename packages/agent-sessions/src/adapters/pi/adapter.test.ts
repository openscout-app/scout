import { describe, expect, test } from "bun:test";

import { StateTracker } from "../../state.ts";
import { buildPiLaunchArgs, buildPiProcessEnv, PiAdapter } from "./adapter.ts";

describe("buildPiLaunchArgs", () => {
  test("keeps Scout session ids out of Pi argv and resumes a native session with --session", () => {
    expect(buildPiLaunchArgs({
      model: "MiniMax-M3",
      provider: "minimax",
      thinking: "none",
      sessionId: "scout-control-plane-id",
      session: "native-pi-session",
      sessionDir: "/runtime/pi-sessions",
    })).toEqual([
      "--mode",
      "rpc",
      "--model",
      "MiniMax-M3",
      "--provider",
      "minimax",
      "--thinking",
      "off",
      "--session",
      "native-pi-session",
      "--session-dir",
      "/runtime/pi-sessions",
    ]);
  });

  test("never passes --resume, which upstream Pi reads as a request for its session picker", () => {
    for (const session of ["01a2aaaa-1111-7222-8333-444455556666", "/runtime/pi-sessions/one.jsonl"]) {
      const args = buildPiLaunchArgs({ session });
      expect(args).toEqual(["--mode", "rpc", "--session", session]);
    }
    expect(buildPiLaunchArgs({ resume: true })).toEqual(["--mode", "rpc", "--continue"]);
    expect(buildPiLaunchArgs({})).toEqual(["--mode", "rpc"]);
  });
});

describe("buildPiProcessEnv", () => {
  test("passes only MiniMax API key credentials for the MiniMax provider", () => {
    const env = buildPiProcessEnv(
      {
        env: {
          PATH: "/custom/bin",
          GITHUB_TOKEN: "do-not-forward",
          MINIMAX_API_KEY: "adapter-key",
          OPENAI_API_KEY: "do-not-forward",
        },
        options: {
          provider: "minimax",
          model: "MiniMax-M2.7",
        },
      },
      {
        HOME: "/Users/tester",
        PATH: "/usr/bin",
        SSH_AUTH_SOCK: "/tmp/agent.sock",
        MINIMAX_TOKEN: "source-token",
        ANTHROPIC_API_KEY: "do-not-forward",
      },
    );

    expect(env.PATH).toBe("/custom/bin");
    expect(env.HOME).toBe("/Users/tester");
    expect(env.MINIMAX_API_KEY).toBe("adapter-key");
    expect(env).not.toHaveProperty("MINIMAX_TOKEN");
    expect(env).not.toHaveProperty("GITHUB_TOKEN");
    expect(env).not.toHaveProperty("OPENAI_API_KEY");
    expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
    expect(env).not.toHaveProperty("SSH_AUTH_SOCK");
  });

  test("maps MINIMAX_TOKEN to MINIMAX_API_KEY without forwarding the alias", () => {
    const env = buildPiProcessEnv(
      {
        env: {
          MINIMAX_TOKEN: "adapter-token",
        },
        options: {
          provider: "minimax",
        },
      },
      {
        MINIMAX_API_KEY: "source-key",
      },
    );

    expect(env.MINIMAX_API_KEY).toBe("adapter-token");
    expect(env).not.toHaveProperty("MINIMAX_TOKEN");
  });

  test("forwards XAI_API_KEY for Grok models", () => {
    const env = buildPiProcessEnv(
      {
        env: {
          XAI_API_KEY: "adapter-xai-key",
        },
        options: {
          model: "grok-4.3",
        },
      },
      {
        XAI_API_KEY: "source-xai-key",
      },
    );

    expect(env.XAI_API_KEY).toBe("adapter-xai-key");
  });

  test("maps SCOUT_XAI_API_KEY to XAI_API_KEY for Grok models", () => {
    const env = buildPiProcessEnv(
      {
        env: {
          SCOUT_XAI_API_KEY: "adapter-scout-xai-key",
        },
        options: {
          model: "grok-4.3",
        },
      },
      {
        XAI_API_KEY: "source-xai-key",
      },
    );

    expect(env.XAI_API_KEY).toBe("adapter-scout-xai-key");
    expect(env).not.toHaveProperty("SCOUT_XAI_API_KEY");
  });

  test("does not forward provider credentials when no provider can be inferred", () => {
    const env = buildPiProcessEnv(
      {
        env: {
          MINIMAX_API_KEY: "do-not-forward",
        },
        options: {
          model: "unknown-model",
        },
      },
      {
        OPENAI_API_KEY: "do-not-forward",
      },
    );

    expect(env).not.toHaveProperty("MINIMAX_API_KEY");
    expect(env).not.toHaveProperty("OPENAI_API_KEY");
  });
});

describe("PiAdapter event mapping", () => {
  test("projects final assistant message records into text blocks", () => {
    const adapter = new PiAdapter({
      sessionId: "pi-session-1",
      name: "Pi test",
      cwd: "/Users/tester/project",
    });
    const tracker = new StateTracker();
    tracker.createSession(adapter.session.id, adapter.session);
    adapter.on("event", (event) => {
      tracker.trackEvent(adapter.session.id, event);
    });

    const handleEvent = (adapter as unknown as { handleEvent(event: unknown): void }).handleEvent.bind(adapter);
    handleEvent({ type: "turn_start" });
    handleEvent({
      type: "message",
      provider: "minimax",
      model: "MiniMax-M3",
      message: {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "private reasoning should not render" },
          { type: "text", text: "Smoke test reply from Pi." },
        ],
      },
    });
    handleEvent({ type: "turn_end" });

    const snapshot = tracker.getSessionState(adapter.session.id);
    const turn = snapshot?.turns[0];
    const block = turn?.blocks[0]?.block;
    expect(snapshot?.session.model).toBe("MiniMax-M3");
    expect(snapshot?.session.providerMeta?.provider).toBe("minimax");
    expect(turn?.status).toBe("completed");
    expect(block).toEqual(expect.objectContaining({
      type: "text",
      text: "Smoke test reply from Pi.",
      status: "completed",
    }));
  });

  test("projects xAI/Grok token usage into observe-usage metadata", () => {
    const adapter = new PiAdapter({
      sessionId: "pi-session-grok",
      name: "Grok test",
      cwd: "/Users/tester/project",
    });
    const tracker = new StateTracker();
    tracker.createSession(adapter.session.id, adapter.session);
    adapter.on("event", (event) => {
      tracker.trackEvent(adapter.session.id, event);
    });

    const handleEvent = (adapter as unknown as { handleEvent(event: unknown): void }).handleEvent.bind(adapter);
    handleEvent({ type: "turn_start" });
    // Pi normalizes xAI's OpenAI-compatible usage
    //   { prompt_tokens, completion_tokens, total_tokens,
    //     prompt_tokens_details.cached_tokens, completion_tokens_details.reasoning_tokens }
    // into its own Usage shape before emitting it on the assistant message.
    handleEvent({
      type: "turn_end",
      message: {
        role: "assistant",
        provider: "xai",
        model: "grok-4.3",
        stopReason: "stop",
        content: [{ type: "text", text: "Done." }],
        usage: {
          input: 900,
          output: 250,
          cacheRead: 100,
          cacheWrite: 0,
          totalTokens: 1250,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
      toolResults: [],
    });

    const snapshot = tracker.getSessionState(adapter.session.id);
    expect(snapshot?.session.providerMeta?.provider).toBe("xai");
    expect(snapshot?.session.providerMeta?.observeUsage).toEqual(expect.objectContaining({
      inputTokens: 900,
      outputTokens: 250,
      cacheReadInputTokens: 100,
      totalTokens: 1250,
      // full prompt for the latest turn = input + cacheRead + cacheWrite
      contextInputTokens: 1000,
    }));
    // cacheWrite was 0 — we never fabricate zero-valued fields.
    expect(snapshot?.session.providerMeta?.observeUsage).not.toHaveProperty("cacheCreationInputTokens");
  });

  test("derives total usage when the model omits totalTokens", () => {
    const adapter = new PiAdapter({
      sessionId: "pi-session-grok-2",
      name: "Grok test",
      cwd: "/Users/tester/project",
    });
    const tracker = new StateTracker();
    tracker.createSession(adapter.session.id, adapter.session);
    adapter.on("event", (event) => {
      tracker.trackEvent(adapter.session.id, event);
    });

    const handleEvent = (adapter as unknown as { handleEvent(event: unknown): void }).handleEvent.bind(adapter);
    handleEvent({ type: "turn_start" });
    handleEvent({
      type: "message_end",
      message: {
        role: "assistant",
        provider: "xai",
        model: "grok-4.3",
        content: [{ type: "text", text: "Reply." }],
        usage: {
          input: 400,
          output: 80,
          cacheRead: 0,
          cacheWrite: 20,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
      },
    });
    handleEvent({ type: "turn_end", toolResults: [] });

    const snapshot = tracker.getSessionState(adapter.session.id);
    expect(snapshot?.session.providerMeta?.observeUsage).toEqual(expect.objectContaining({
      inputTokens: 400,
      outputTokens: 80,
      cacheCreationInputTokens: 20,
      // 400 + 80 + 0 + 20
      totalTokens: 500,
      contextInputTokens: 420,
    }));
  });

  test("keeps tool-use turns observable and projects the following final turn", () => {
    const adapter = new PiAdapter({
      sessionId: "pi-session-2",
      name: "Pi test",
      cwd: "/Users/tester/project",
    });
    const tracker = new StateTracker();
    tracker.createSession(adapter.session.id, adapter.session);
    adapter.on("event", (event) => {
      tracker.trackEvent(adapter.session.id, event);
    });

    const handleEvent = (adapter as unknown as { handleEvent(event: unknown): void }).handleEvent.bind(adapter);
    handleEvent({
      type: "response",
      command: "get_state",
      success: true,
      data: {
        sessionId: "review-pi",
        sessionFile: "/Users/tester/project/pi-sessions/review-pi.jsonl",
        followUpMode: "one-at-a-time",
        pendingMessageCount: 0,
      },
    });
    handleEvent({ type: "turn_start" });
    handleEvent({
      type: "message_update",
      message: {
        role: "assistant",
        provider: "minimax",
        model: "MiniMax-M3",
        content: [
          { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "pwd" } },
        ],
      },
      assistantMessageEvent: { type: "toolcall_end", contentIndex: 0 },
    });
    handleEvent({
      type: "tool_execution_start",
      toolCallId: "call-1",
      toolName: "bash",
      args: { command: "pwd" },
    });
    handleEvent({
      type: "tool_execution_update",
      toolCallId: "call-1",
      toolName: "bash",
      partialResult: { content: [{ type: "text", text: "/Users/tester/project\n" }] },
    });
    handleEvent({
      type: "tool_execution_end",
      toolCallId: "call-1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "/Users/tester/project\n" }] },
      exitCode: 0,
    });
    handleEvent({
      type: "turn_end",
      message: {
        role: "assistant",
        provider: "minimax",
        model: "MiniMax-M3",
        stopReason: "toolUse",
        content: [
          { type: "toolCall", id: "call-1", name: "bash", arguments: { command: "pwd" } },
        ],
      },
      toolResults: [
        {
          role: "toolResult",
          toolCallId: "call-1",
          toolName: "bash",
          content: [{ type: "text", text: "/Users/tester/project\n" }],
          isError: false,
        },
      ],
    });
    handleEvent({ type: "turn_start" });
    handleEvent({
      type: "turn_end",
      message: {
        role: "assistant",
        provider: "minimax",
        model: "MiniMax-M3",
        stopReason: "stop",
        content: [{ type: "text", text: "FINAL: workspace is clean." }],
      },
      toolResults: [],
    });

    const snapshot = tracker.getSessionState(adapter.session.id);
    expect(snapshot?.session.providerMeta?.externalSessionId).toBe("review-pi");
    expect(snapshot?.session.providerMeta?.threadPath).toBe("/Users/tester/project/pi-sessions/review-pi.jsonl");
    expect(snapshot?.session.model).toBe("MiniMax-M3");
    expect(snapshot?.turns).toHaveLength(2);
    expect(snapshot?.turns[0]?.status).toBe("completed");
    expect(snapshot?.turns[0]?.blocks[0]?.block).toEqual(expect.objectContaining({
      type: "action",
      action: expect.objectContaining({
        kind: "command",
        command: "pwd",
        output: "/Users/tester/project\n",
        status: "completed",
      }),
    }));
    expect(snapshot?.turns[1]?.blocks[0]?.block).toEqual(expect.objectContaining({
      type: "text",
      text: "FINAL: workspace is clean.",
      status: "completed",
    }));
  });
});

describe("Pi setup and runtime evidence", () => {
  test("reports interactive extension setup instead of silently waiting", () => {
    const adapter = new PiAdapter({ sessionId: "setup", name: "setup", cwd: "/tmp" });
    const errors: Error[] = [];
    adapter.on("error", error => errors.push(error));
    (adapter as any).handleEvent({
      type: "extension_ui_request", id: "setup-1", method: "select",
      title: "Choose provider", options: ["Attached integration"],
    });
    expect(errors[0]?.message).toContain("Run pi in this project");
    expect(adapter.session.status).toBe("closed");
  });

  test("normalizes native off effort and waits through nonterminal recovery", () => {
    const adapter = new PiAdapter({ sessionId: "recovery", name: "recovery", cwd: "/tmp" });
    const event = (value: unknown) => (adapter as any).handleEvent(value);
    event({ type: "response", command: "get_state", success: true,
      data: { model: { id: "org/model", provider: "fixture" }, thinkingLevel: "off" } });
    expect(adapter.session.reasoningEffort).toBe("none");
    expect(adapter.session.providerMeta?.observeRuntime).toMatchObject({ model: "org/model", modelProvider: "fixture", effort: "off" });
    event({ type: "agent_start" });
    event({ type: "agent_end", isTerminal: false });
    expect(adapter.session.providerMeta?.turnPhase).toBe("continuing");
    event({ type: "auto_retry_start" });
    event({ type: "agent_end" });
    expect(adapter.session.providerMeta?.turnPhase).toBe("continuing");
    event({ type: "auto_retry_end", success: true });
    event({ type: "agent_end", isTerminal: true });
    expect(adapter.session.providerMeta?.turnPhase).toBe("idle");
  });

  test("records observed get_state defaults without requested launch flags", () => {
    const adapter = new PiAdapter({ sessionId: "observed", name: "observed", cwd: "/tmp" });
    (adapter as any).handleEvent({
      type: "response", command: "get_state", success: true,
      data: { model: { id: "native-default", provider: "attached-provider" }, thinkingLevel: "low" },
    });
    expect(adapter.session.model).toBe("native-default");
    expect(adapter.session.reasoningEffort).toBe("low");
    expect(adapter.session.providerMeta?.observeRuntime).toEqual({
      source: "pi_rpc", model: "native-default", modelProvider: "attached-provider", effort: "low",
    });
    expect(buildPiProcessEnv({}, { PI_CODING_AGENT_DIR: "/tmp/isolated-pi" }).PI_CODING_AGENT_DIR)
      .toBe("/tmp/isolated-pi");
  });
});

describe("Pi live input", () => {
  function livePi() {
    const adapter = new PiAdapter({ sessionId: "live", name: "live", cwd: "/tmp" });
    const sent: Array<Record<string, any>> = [];
    const errors: Error[] = [];
    adapter.on("error", (error) => errors.push(error));
    const internals = adapter as any;
    internals.process = { stdin: { writable: true, write: (line: string) => sent.push(JSON.parse(line)) } };
    return {
      adapter,
      errors,
      internals,
      event: (value: unknown) => internals.handleEvent(value),
      sent: (type: string) => sent.filter((command) => command.type === type),
      phase: () => adapter.session.providerMeta?.turnPhase,
    };
  }
  const prompt = (text: string) => ({ sessionId: "live", text });

  test("steers the running turn and leaves its lifecycle to Pi", async () => {
    const pi = livePi();
    const turnEvents: string[] = [];
    pi.adapter.on("event", (event) => {
      if (event.event.startsWith("turn:")) turnEvents.push(event.event);
    });
    pi.event({ type: "agent_start" });
    pi.event({ type: "turn_start" });
    const receipt = pi.adapter.steer({
      ...prompt("Use the staging fixture"),
      images: [{ mimeType: "image/png", data: "AAAA" }],
    });
    expect(pi.sent("steer")).toEqual([{
      id: expect.any(String),
      type: "steer",
      message: "Use the staging fixture",
      images: [{ type: "image", mimeType: "image/png", data: "AAAA" }],
    }]);
    expect(pi.sent("prompt")).toEqual([]);
    expect(pi.sent("abort")).toEqual([]);

    pi.event({ type: "queue_update", steering: ["Use the staging fixture"], followUp: [] });
    expect(pi.adapter.session.providerMeta?.pendingMessageCount).toBe(1);
    pi.event({ id: pi.sent("steer")[0]!.id, type: "response", command: "steer", success: true, data: { disposition: "queued" } });
    expect(await receipt).toMatchObject({ ok: true });
    expect(turnEvents).toEqual(["turn:start"]);

    pi.event({ type: "turn_end", message: { role: "assistant", content: [], stopReason: "toolUse" } });
    pi.event({ type: "queue_update", steering: [], followUp: [] });
    pi.event({ type: "turn_start" });
    pi.event({ type: "turn_end", message: { role: "assistant", content: [], stopReason: "stop" } });
    pi.event({ type: "agent_end", willRetry: false });
    expect(turnEvents).toEqual(["turn:start", "turn:end", "turn:start", "turn:end"]);
    expect(pi.phase()).toBe("idle");
    expect(pi.errors).toEqual([]);
  });

  test("queues a follow-up as follow_up, never as a steer or a prompt", async () => {
    const pi = livePi();
    pi.event({ type: "agent_start" });
    const receipt = pi.adapter.followUp(prompt("Then update the changelog"));
    expect(pi.sent("follow_up")).toEqual([
      { id: expect.any(String), type: "follow_up", message: "Then update the changelog" },
    ]);
    expect([...pi.sent("steer"), ...pi.sent("prompt")]).toEqual([]);
    // The fork answers without a disposition.
    pi.event({ id: pi.sent("follow_up")[0]!.id, type: "response", command: "follow_up", success: true });
    expect(await receipt).toMatchObject({ ok: true });
  });

  test("writes nothing when no run is active", async () => {
    const pi = livePi();
    const refused = { ok: false, reason: "no_active_turn" };
    expect(await pi.adapter.steer(prompt("early"))).toMatchObject(refused);
    pi.event({ type: "agent_start" });
    pi.event({ type: "agent_end" });
    expect(await pi.adapter.steer(prompt("late"))).toMatchObject(refused);
    expect(await pi.adapter.followUp(prompt("late"))).toMatchObject(refused);
    pi.event({ type: "agent_start" });
    pi.adapter.interrupt();
    expect(await pi.adapter.steer(prompt("after stop"))).toMatchObject(refused);
    expect([...pi.sent("steer"), ...pi.sent("follow_up")]).toEqual([]);
  });

  test("a refused steer fails the steer, not the session", async () => {
    const pi = livePi();
    pi.event({ type: "agent_start" });
    pi.event({ type: "turn_start" });
    const receipt = pi.adapter.steer(prompt("/deploy"));
    pi.event({ id: pi.sent("steer")[0]!.id, type: "response", command: "steer", success: false, error: "Extension command cannot be queued" });
    expect(await receipt).toMatchObject({ ok: false, reason: "refused", detail: expect.stringContaining("cannot be queued") });
    expect(pi.errors).toEqual([]);
    expect(pi.phase()).toBe("running");
  });

  test("reports an unanswered steer as unconfirmed on timeout and on exit", async () => {
    const pi = livePi();
    pi.event({ type: "agent_start" });
    pi.internals.liveInputTimeoutMs = 5;
    expect(await pi.adapter.steer(prompt("slow"))).toMatchObject({ ok: false, reason: "unconfirmed" });
    pi.internals.liveInputTimeoutMs = 60_000;
    const receipt = pi.adapter.steer(prompt("lost"));
    await pi.adapter.shutdown();
    expect(await receipt).toMatchObject({ ok: false, reason: "unconfirmed" });
    expect(pi.internals.pendingResponses.size).toBe(0);
  });

  test("drops a steer that lands after the run ended, so it cannot join the next prompt", async () => {
    const pi = livePi();
    pi.event({ type: "agent_start" });
    const receipt = pi.adapter.steer(prompt("too late"));
    pi.event({ type: "agent_end", willRetry: false });
    pi.event({ type: "queue_update", steering: ["too late"], followUp: [] });
    pi.event({ id: pi.sent("steer")[0]!.id, type: "response", command: "steer", success: true, data: { disposition: "queued" } });
    expect(await receipt).toMatchObject({ ok: false, reason: "turn_changed" });
    expect(pi.sent("clear_queue")).toHaveLength(1);
    // A Pi without clear_queue refuses it; that is not a session error.
    pi.event({ id: pi.sent("clear_queue")[0]!.id, type: "response", command: "clear_queue", success: false, error: "Unknown command" });
    expect(pi.errors).toEqual([]);
  });

  test("interrupt clears input Pi still holds, and only then", () => {
    const pi = livePi();
    pi.event({ type: "agent_start" });
    pi.adapter.interrupt();
    expect(pi.sent("clear_queue")).toEqual([]);
    pi.event({ type: "agent_start" });
    pi.event({ type: "queue_update", steering: ["stale"], followUp: ["stale too"] });
    pi.adapter.interrupt();
    expect(pi.sent("clear_queue")).toHaveLength(1);
    expect(pi.sent("abort")).toHaveLength(2);
    pi.event({ type: "agent_end", willRetry: false });
    expect(pi.phase()).toBe("idle");
  });

  test("keeps the run open while Pi still holds input, and settles when Pi says so", async () => {
    const pi = livePi();
    pi.event({ type: "agent_start" });
    pi.event({ type: "queue_update", steering: [], followUp: ["one more"] });
    pi.event({ type: "agent_end", willRetry: false });
    expect(pi.phase()).toBe("continuing");
    pi.event({ type: "agent_start" });
    pi.event({ type: "queue_update", steering: [], followUp: [] });
    pi.event({ type: "agent_end", willRetry: false });
    expect(pi.phase()).toBe("idle");

    pi.event({ type: "agent_start" });
    pi.event({ type: "agent_end", willRetry: true });
    expect(pi.phase()).toBe("continuing");
    pi.event({ type: "agent_settled", aborted: false });
    expect(pi.phase()).toBe("idle");

    pi.event({ type: "agent_start" });
    pi.event({ type: "agent_end", willRetry: true });
    pi.adapter.interrupt();
    expect(pi.phase()).toBe("idle");
    expect(await pi.adapter.steer(prompt("late"))).toMatchObject({ ok: false, reason: "no_active_turn" });
  });
});
