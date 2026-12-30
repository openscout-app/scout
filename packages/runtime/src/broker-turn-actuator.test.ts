import { resolveSessionDeliveryLadder } from "./in-place/ladder.js";
import { describe, expect, test } from "bun:test";
import type { AgentEndpoint } from "@openscout/protocol";

import {
  ActiveTurnTracker,
  interruptEndpointTurn,
  isInterruptibleLocalEndpoint,
  isSafeTargetPid,
  makeManagedAgentsSessionEndpoint,
  makeObservedSessionEndpoint,
  resolveRemoteFlightExecutionNodeId,
  resolveTmuxSessionTarget,
  steerEndpointTurn,
  type BrokerTurnActuatorDeps,
} from "./broker-turn-actuator.js";
import type { LocalAgentRecord } from "./local-agents.js";

function makeEndpoint(overrides: Partial<AgentEndpoint> = {}): AgentEndpoint {
  return {
    id: "ep-1",
    agentId: "worker-a",
    nodeId: "node-local",
    harness: "codex",
    transport: "codex_app_server",
    state: "active",
    sessionId: "sess-1",
    cwd: "/tmp/workspace-a",
    projectRoot: "/tmp/workspace-a",
    ...overrides,
  };
}

function makeRegistryRecord(overrides: Partial<LocalAgentRecord> = {}): LocalAgentRecord {
  return {
    definitionId: "worker-a",
    project: "workspace-a",
    projectRoot: "/tmp/workspace-a",
    tmuxSession: "relay-worker-a",
    cwd: "/tmp/workspace-a",
    startedAt: 1_700_000_000,
    harness: "codex",
    transport: "codex_app_server",
    capabilities: [],
    launchArgs: [],
    ...overrides,
  };
}

describe("broker turn actuator", () => {
  test("ActiveTurnTracker aborts matching controllers and rejects unsafe PIDs", () => {
    const tracker = new ActiveTurnTracker();
    const controller = new AbortController();
    const handle = tracker.register({
      flightId: "flt-1",
      invocationId: "inv-1",
      endpointId: "ep-1",
      sessionId: "sess-1",
      agentId: "worker-a",
      controller,
    });
    handle.setPid(1);
    handle.setPid(process.pid);
    expect(tracker.pidsMatching({ flightId: "flt-1" })).toEqual([]);
    expect(isSafeTargetPid(0)).toBe(false);
    expect(isSafeTargetPid(1)).toBe(false);
    expect(isSafeTargetPid(-5)).toBe(false);
    expect(isSafeTargetPid(process.pid)).toBe(false);
    expect(isSafeTargetPid(999_991)).toBe(true);

    handle.setPid(999_991);
    expect(tracker.hasActive({ flightId: "flt-1" })).toBe(true);
    const result = tracker.abortMatching({ flightId: "flt-1" }, "operator cancel");
    expect(result.aborted).toBe(true);
    expect(result.pids).toEqual([999_991]);
    expect(controller.signal.aborted).toBe(true);

    handle.dispose();
    expect(tracker.hasActive({ flightId: "flt-1" })).toBe(false);
  });

  test("specific turns never widen to a shared session, endpoint, or a conflicting identifier", async () => {
    const tracker = new ActiveTurnTracker();
    const endpoint = makeEndpoint({ transport: "tmux" });
    const surface = { endpointId: endpoint.id, sessionId: endpoint.sessionId };
    const first = new AbortController();
    const second = new AbortController();
    const ids = { flightId: "f1", invocationId: "i1" };
    tracker.register({ ...surface, ...ids, controller: first, pid: 424242 });
    const actions: string[] = [];
    const deps: BrokerTurnActuatorDeps = {
      tracker,
      readRegistry: async () => ({}),
      sendTmuxCtrlC: async () => { actions.push("interrupt"); return true; },
      sendTmuxSteer: async (_, prompt) => { actions.push(prompt); },
    };
    for (const options of [{ flightId: "other" }, { invocationId: "other" }, { ...ids, invocationId: "other" }]) {
      expect(tracker.hasActive({ ...surface, ...options })).toBe(false);
      expect(tracker.pidsMatching({ ...surface, ...options })).toEqual([]);
      expect(await interruptEndpointTurn(endpoint, options, deps)).toMatchObject({ acted: false, reason: "no_active_turn" });
      expect(await steerEndpointTurn(endpoint, "stale", options, deps)).toMatchObject({ acted: false, reason: "no_active_turn" });
    }
    expect(first.signal.aborted).toBe(false);
    expect((await steerEndpointTurn(endpoint, "exact", ids, deps)).acted).toBe(true);
    tracker.register({ ...surface, flightId: "f2", invocationId: "i2", controller: second, pid: 424243 });
    expect(tracker.pidsMatching({ ...surface, invocationId: "i2" })).toEqual([424243]);
    expect((await steerEndpointTurn(endpoint, "ambiguous", ids, deps)).acted).toBe(false);
    expect((await interruptEndpointTurn(endpoint, { flightId: "f1" }, deps)).method).toBe("abort_controller");
    expect(first.signal.aborted).toBe(true);
    expect(second.signal.aborted).toBe(false);
    expect(actions).toEqual(["exact"]);
    expect(tracker.abortMatching({ sessionId: endpoint.sessionId }).aborted).toBe(true);
    expect(second.signal.aborted).toBe(true);
  });

  test("Rung 1: codex_app_server interrupts and steers card-backed and cardless endpoints", async () => {
    const interrupted: Array<{ agentName: string; sessionId: string; runtimeDirectory: string }> = [];
    const steered: Array<{ agentName: string; sessionId: string; prompt: string }> = [];
    const deps: BrokerTurnActuatorDeps = {
      readRegistry: async () => ({ "worker-a": makeRegistryRecord() }),
      isCodexAlive: () => true,
      interruptCodex: async (opts) => {
        interrupted.push({
          agentName: opts.agentName,
          sessionId: opts.sessionId,
          runtimeDirectory: opts.runtimeDirectory,
        });
      },
      steerCodex: async (opts) => {
        steered.push({ agentName: opts.agentName, sessionId: opts.sessionId, prompt: opts.prompt });
      },
    };

    const cardBacked = makeEndpoint();
    const resInterrupt = await interruptEndpointTurn(cardBacked, { flightId: "flt-codex" }, deps);
    expect(resInterrupt).toMatchObject({
      ok: true,
      acted: true,
      method: "protocol:codex_turn_interrupt",
      transport: "codex_app_server",
    });
    expect(interrupted[0]?.agentName).toBe("worker-a");
    expect(interrupted[0]?.sessionId).toBe("relay-worker-a");

    const resSteer = await steerEndpointTurn(cardBacked, "Focus on parser tests", {}, deps);
    expect(resSteer).toMatchObject({
      ok: true,
      acted: true,
      method: "protocol:codex_turn_steer",
      transport: "codex_app_server",
    });
    expect(steered[0]?.prompt).toBe("Focus on parser tests");

    // Cardless / isolated Codex endpoint (no registry record, runtimeInstanceId in metadata)
    const cardless = makeEndpoint({
      id: "ep-cardless-codex",
      agentId: "session-mxs123",
      sessionId: "session-mxs123",
      metadata: {
        isolatedExecution: true,
        runtimeInstanceId: "mxs123-runtime",
        agentName: "session-mxs123",
      },
    });
    const resCardlessInterrupt = await interruptEndpointTurn(cardless, {}, deps);
    expect(resCardlessInterrupt).toMatchObject({
      ok: true,
      acted: true,
      method: "protocol:codex_turn_interrupt",
      transport: "codex_app_server",
    });
    expect(interrupted[1]?.agentName).toBe("session-mxs123");
    expect(interrupted[1]?.sessionId).toBe("mxs123-runtime");

    const resCardlessSteer = await steerEndpointTurn(cardless, "Tighten the diff", {}, deps);
    expect(resCardlessSteer).toMatchObject({
      ok: true,
      acted: true,
      method: "protocol:codex_turn_steer",
      transport: "codex_app_server",
    });
    expect(steered[1]?.agentName).toBe("session-mxs123");
    expect(steered[1]?.sessionId).toBe("mxs123-runtime");
  });

  test("Rung 1: claude_stream_json interrupts cleanly and reports honest steer_unsupported", async () => {
    const calls: string[] = [];
    const endpoint = makeEndpoint({
      id: "ep-claude",
      agentId: "session-mxs-claude",
      harness: "claude",
      transport: "claude_stream_json",
      sessionId: "session-mxs-claude",
      metadata: { runtimeInstanceId: "claude-inst-1" },
    });
    const deps: BrokerTurnActuatorDeps = {
      readRegistry: async () => ({}),
      isClaudeAlive: () => true,
      interruptClaude: async (opts) => {
        calls.push(`${opts.agentName}:${opts.sessionId}`);
      },
    };

    const interrupted = await interruptEndpointTurn(endpoint, {}, deps);
    expect(interrupted).toMatchObject({
      ok: true,
      acted: true,
      method: "protocol:claude_stream_interrupt",
      transport: "claude_stream_json",
    });
    expect(calls).toEqual(["session-mxs-claude:claude-inst-1"]);

    const steered = await steerEndpointTurn(endpoint, "Change direction", {}, deps);
    expect(steered).toMatchObject({
      ok: false,
      acted: false,
      method: null,
      transport: "claude_stream_json",
      reason: "steer_unsupported",
      detail: "Not sent: a Claude stream-json session takes no input during a turn.",
    });
  });

  test("Rung 1: ACP supports interrupt and native steer (with honest steer_unsupported on non-steering adapters)", async () => {
    const antigravityEndpoint = makeEndpoint({
      id: "ep-agy",
      agentId: "agy-worker",
      harness: "antigravity",
      transport: "antigravity_acp",
    });
    const interruptedKeys: string[] = [];
    const deps: BrokerTurnActuatorDeps = {
      readRegistry: async () => ({}),
      interruptAcp: async (input) => {
        interruptedKeys.push(input.poolKey ?? "");
        return true;
      },
      steerAcp: async (input) => {
        if (input.adapterType === "antigravity-acp") {
          return { ok: true, detail: "acp_steer_requested" };
        }
        return { ok: false, reason: "steer_unsupported", detail: "Not supported by adapter." };
      },
    };

    const resCancel = await interruptEndpointTurn(antigravityEndpoint, {}, deps);
    expect(resCancel).toMatchObject({
      ok: true,
      acted: true,
      method: "protocol:acp_session_cancel",
      transport: "antigravity_acp",
    });
    expect(interruptedKeys).toEqual(["ep-agy"]);

    const resSteer = await steerEndpointTurn(antigravityEndpoint, "Check edge case", {}, deps);
    expect(resSteer).toMatchObject({
      ok: true,
      acted: true,
      method: "protocol:acp_turn_steer",
      transport: "antigravity_acp",
    });

    const grokEndpoint = makeEndpoint({
      id: "ep-grok",
      agentId: "grok-worker",
      harness: "grok",
      transport: "grok_acp",
    });
    const resGrokSteer = await steerEndpointTurn(grokEndpoint, "Check edge case", {}, deps);
    expect(resGrokSteer).toMatchObject({
      ok: false,
      acted: false,
      method: null,
      transport: "grok_acp",
      reason: "steer_unsupported",
    });
  });

  test("Rung 1: pi_rpc aborts and steers via protocol", async () => {
    const aborted: string[] = [];
    const endpoint = makeEndpoint({
      id: "ep-pi",
      agentId: "pi-worker",
      harness: "pi",
      transport: "pi_rpc",
      sessionId: "pi-sess-7",
      metadata: { runtimeInstanceId: "pi-sess-7" },
    });
    const deps: BrokerTurnActuatorDeps = {
      readRegistry: async () => ({}),
      interruptPiRpc: ({ sessionId }) => {
        aborted.push(sessionId);
        return true;
      },
    };

    const resAbort = await interruptEndpointTurn(endpoint, {}, deps);
    expect(resAbort).toMatchObject({
      ok: true,
      acted: true,
      method: "protocol:pi_rpc_abort",
      transport: "pi_rpc",
    });
    expect(aborted).toEqual(["pi-sess-7"]);

    const steers: Array<{ sessionId: string; prompt: string }> = [];
    const resSteer = await steerEndpointTurn(endpoint, "  Try again  ", {}, {
      ...deps,
      steerPiRpc: async (input) => {
        steers.push(input);
        return { ok: true, detail: "Pi accepted the steer." };
      },
    });
    expect(resSteer).toMatchObject({
      ok: true,
      acted: true,
      method: "protocol:pi_rpc_steer",
      transport: "pi_rpc",
      surface: "protocol",
      detail: "Pi accepted the steer.",
    });
    expect(steers).toEqual([{ sessionId: "pi-sess-7", prompt: "Try again" }]);
  });

  test("pi_rpc steer tries the endpoint session only after the registry session took nothing", async () => {
    const endpoint = makeEndpoint({
      harness: "pi",
      transport: "pi_rpc",
      sessionId: "pi-endpoint",
      metadata: { runtimeInstanceId: "pi-endpoint" },
    });
    const steer = async (first: "no_active_turn" | "refused" | "unconfirmed" | "turn_changed") => {
      const tried: string[] = [];
      const result = await steerEndpointTurn(endpoint, "Try again", {}, {
        readRegistry: async () => ({
          "worker-a": makeRegistryRecord({ harness: "pi", transport: "pi_rpc", tmuxSession: "pi-registry" }),
        }),
        steerPiRpc: async ({ sessionId }) => {
          tried.push(sessionId);
          return sessionId === "pi-registry" ? { ok: false, reason: first, detail: first } : { ok: true };
        },
      });
      return { tried, ok: result.ok, reason: result.reason };
    };

    expect(await steer("no_active_turn")).toEqual({ tried: ["pi-registry", "pi-endpoint"], ok: true, reason: undefined });
    expect(await steer("refused")).toEqual({ tried: ["pi-registry"], ok: false, reason: "steer_failed" });
    expect(await steer("unconfirmed")).toEqual({ tried: ["pi-registry"], ok: false, reason: "steer_unconfirmed" });
    expect(await steer("turn_changed")).toEqual({ tried: ["pi-registry"], ok: false, reason: "turn_changed" });
  });

  test("pi_rpc steer reports no_active_turn when no Pi session is running", async () => {
    const result = await steerEndpointTurn(
      makeEndpoint({ harness: "pi", transport: "pi_rpc", sessionId: "pi-not-running" }),
      "Try again", {}, { readRegistry: async () => ({}) },
    );
    expect(result).toMatchObject({ ok: false, acted: false, method: null, transport: "pi_rpc", reason: "no_active_turn" });
  });

  test("Rung 2: tmux interrupts with Ctrl-C and steers via send_keys for cardless endpoints", async () => {
    const ctrlC: string[] = [];
    const sent: Array<{ target: string; prompt: string }> = [];
    const endpoint = makeEndpoint({
      id: "ep-tmux-cardless",
      agentId: "session-tmux-1",
      harness: "claude",
      transport: "tmux",
      sessionId: "flat-claude-abc",
      address: "tmux:flat-claude-abc",
    });
    expect(resolveTmuxSessionTarget(endpoint)).toBe("flat-claude-abc");

    const deps: BrokerTurnActuatorDeps = {
      readRegistry: async () => ({}),
      sendTmuxCtrlC: async (target) => {
        ctrlC.push(target);
        return true;
      },
      sendTmuxSteer: async (target, prompt) => {
        sent.push({ target, prompt });
      },
    };

    const resInterrupt = await interruptEndpointTurn(endpoint, {}, deps);
    expect(resInterrupt).toMatchObject({
      ok: true,
      acted: true,
      method: "tmux:ctrl_c",
      transport: "tmux",
    });
    expect(ctrlC).toEqual(["flat-claude-abc"]);

    const resSteer = await steerEndpointTurn(endpoint, "Stop and summarize", {}, deps);
    expect(resSteer).toMatchObject({
      ok: true,
      acted: true,
      method: "tmux:send_keys",
      transport: "tmux",
    });
    expect(sent).toEqual([{ target: "flat-claude-abc", prompt: "Stop and summarize" }]);
  });

  test("Rung 2: direct PID fallback sends SIGINT and escalates to SIGTERM when force is true", async () => {
    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 }> = [];
    const endpoint = makeEndpoint({
      id: "ep-pid",
      transport: "codex_app_server",
      metadata: { pid: 424242 },
    });

    const baseDeps: BrokerTurnActuatorDeps = {
      readRegistry: async () => ({}),
      isCodexAlive: () => false,
      verifyProcess: async () => "verified-child",
      sleep: async (ms) => { expect(ms).toBe(250); },
      signalProcess: (pid, signal) => {
        signals.push({ pid, signal });
      },
    };

    const gentle = await interruptEndpointTurn(endpoint, {}, baseDeps);
    expect(gentle).toMatchObject({
      ok: true,
      acted: true,
      method: "process:sigint",
      transport: "codex_app_server",
    });
    expect(signals).toEqual([{ pid: 424242, signal: "SIGINT" }]);

    signals.length = 0;
    const forced = await interruptEndpointTurn(endpoint, { force: true }, baseDeps);
    expect(forced).toMatchObject({
      ok: true,
      acted: true,
      method: "process:sigterm",
      transport: "codex_app_server",
    });
    expect(signals).toEqual([
      { pid: 424242, signal: "SIGINT" },
      { pid: 424242, signal: "SIGTERM" },
    ]);

    // Unsafe PID (process.pid or <= 1) is never signalled
    signals.length = 0;
    const unsafeEndpoint = makeEndpoint({
      id: "ep-self-pid",
      transport: "codex_app_server",
      metadata: { pid: process.pid },
    });
    const skipped = await interruptEndpointTurn(unsafeEndpoint, {}, baseDeps);
    expect(skipped).toMatchObject({ ok: false, acted: false, method: null, reason: "no_active_turn" });
    expect(signals).toEqual([]);
  });

  test("PID fallback skips unverified targets and never escalates after exit or PID reuse", async () => {
    const endpoint = makeEndpoint({ metadata: { processId: "424242" } });
    for (const identities of [[null], ["child", null], ["child", "replacement"], ["child", "error"], ["error"]]) {
      const expected = identities[0] === "child" ? ["SIGINT"] : [];
      const signals: Array<NodeJS.Signals | 0> = [];
      const result = await interruptEndpointTurn(endpoint, { force: true }, {
        readRegistry: async () => ({}),
        isCodexAlive: () => false,
        verifyProcess: async () => {
          const identity = identities.shift();
          if (identity === "error") throw new Error("probe failed");
          return identity ?? null;
        },
        sleep: async () => {},
        signalProcess: (_, signal) => { signals.push(signal); },
      });
      expect(identities).toEqual([]);
      expect(signals).toEqual(expected);
      expect(result.method).toBe(expected.length ? "process:sigint" : null);
    }
  });

  test("a live owner outranks preferences; dormant sessions use available controls", () => {
    expect(resolveSessionDeliveryLadder(null)).toEqual(["protocol", "terminal", "gui"]);
    expect(resolveSessionDeliveryLadder(null, ["gui", "terminal"])).toEqual(["terminal", "gui"]);
    expect(resolveSessionDeliveryLadder(null, undefined, ["gui"])).toEqual(["gui", "protocol", "terminal"]);
    for (const owner of ["protocol", "terminal", "gui"] as const) {
      expect(resolveSessionDeliveryLadder(owner, undefined, ["terminal"])).toEqual([owner]);
    }
  });

  test("a dormant tmux launch target never steals actuation from a live desktop", async () => {
    const endpoint = makeEndpoint({ harness: "claude", transport: "tmux",
      metadata: { flatDispatch: true, nativeSessionId: "native" } });
    const deps: BrokerTurnActuatorDeps = {
      readRegistry: async () => ({}),
      isManagedAlive: async () => false,
      probeSession: async () => ({ live: true, via: "scout-computer", location: "the Claude desktop app", activity: "idle" }),
      isUiFallbackAllowed: () => true,
      steerInPlaceSession: async () => ({ ok: true }),
      interruptInPlaceSession: async () => ({ ok: true }),
      sendTmuxCtrlC: async () => { throw new Error("wrong surface"); },
      sendTmuxSteer: async () => { throw new Error("wrong surface"); },
    };
    const receipt = { surface: "gui", transport: "scout-computer", ladderAttempted: ["gui"] };
    expect(await interruptEndpointTurn(endpoint, {}, deps)).toMatchObject({ ...receipt, method: "ui:escape" });
    expect(await steerEndpointTurn(endpoint, "continue", {}, deps)).toMatchObject({ ...receipt, method: "ui:steer" });
  });

  test("Rung 3: in-place UI fallback respects computerPolicy and reports ui:escape / ui:steer", async () => {
    const inPlaceEndpoint = makeEndpoint({
      id: "ep-in-place",
      harness: "claude",
      transport: "claude_stream_json",
      metadata: { flatDispatch: true, nativeSessionId: "claude-native-99" },
    });

    for (const isUiFallbackAllowed of [undefined, () => false]) {
      let calls = 0;
      const ui = async () => { calls++; return { ok: true }; };
      const deps = {
        readRegistry: async () => ({}),
        isClaudeAlive: () => false,
        isUiFallbackAllowed,
        interruptInPlaceSession: ui,
        steerInPlaceSession: ui,
      };
      const denied = { ok: false, acted: false, method: null, reason: "ui_policy_denied" };
      expect(await interruptEndpointTurn(inPlaceEndpoint, {}, deps)).toMatchObject(denied);
      expect(await steerEndpointTurn(inPlaceEndpoint, "stop", {}, deps)).toMatchObject(denied);
      expect(calls).toBe(0);
    }

    const escaped = await interruptEndpointTurn(inPlaceEndpoint, {}, {
      readRegistry: async () => ({}),
      isClaudeAlive: () => false,
      isUiFallbackAllowed: () => true,
      interruptInPlaceSession: async (_ep, target) => ({
        ok: true,
        detail: `Sent Escape to ${target?.sessionId}`,
      }),
    });
    expect(escaped).toMatchObject({
      ok: true,
      acted: true,
      method: "ui:escape",
      detail: "Sent Escape to claude-native-99",
    });

    const steered = await steerEndpointTurn(inPlaceEndpoint, "Keep going with tests", {}, {
      readRegistry: async () => ({}),
      isClaudeAlive: () => false,
      isUiFallbackAllowed: () => true,
      steerInPlaceSession: async (_ep, prompt, target) => ({
        ok: true,
        detail: `Steered ${target?.sessionId}: ${prompt}`,
      }),
    });
    expect(steered).toMatchObject({
      ok: true,
      acted: true,
      method: "ui:steer",
      detail: "Steered claude-native-99: Keep going with tests",
    });
  });

  test("waking turn with active AbortController aborts via abort_controller when no protocol session is live yet", async () => {
    const tracker = new ActiveTurnTracker();
    const controller = new AbortController();
    const handle = tracker.register({
      flightId: "flt-waking",
      invocationId: "inv-waking",
      endpointId: "ep-waking",
      controller,
    });
    try {
      const endpoint = makeEndpoint({ id: "ep-waking", transport: "codex_app_server" });
      const res = await interruptEndpointTurn(endpoint, { flightId: "flt-waking" }, {
        tracker,
        readRegistry: async () => ({}),
        isCodexAlive: () => false,
      });
      expect(res).toMatchObject({
        ok: true,
        acted: true,
        method: "abort_controller",
        transport: "codex_app_server",
      });
      expect(controller.signal.aborted).toBe(true);
    } finally {
      handle.dispose();
    }
  });

  test("isInterruptibleLocalEndpoint covers all structured, terminal, and in-place transports", () => {
    for (const transport of [
      "codex_app_server",
      "claude_stream_json",
      "antigravity_acp",
      "grok_acp",
      "kimi_acp",
      "cursor_acp",
      "opencode_acp",
      "devin_acp",
      "pi_rpc",
      "tmux",
    ] as const) {
      expect(isInterruptibleLocalEndpoint(makeEndpoint({ transport }))).toBe(true);
    }
    expect(isInterruptibleLocalEndpoint(makeEndpoint({ transport: "a2a_http" }))).toBe(false);
    expect(isInterruptibleLocalEndpoint(makeEndpoint({
      transport: "a2a_http",
      metadata: { inPlace: true },
    }))).toBe(true);
  });

  test("resolveRemoteFlightExecutionNodeId uses execution node instead of requester taskHomeNodeId on both requester and executor", () => {
    const flight = {
      targetAgentId: "session-remote-1",
      metadata: {
        taskHomeNodeId: "node-requester",
        dispatchAck: { nodeId: "node-executor" },
      },
    };
    const invocation = {
      targetAgentId: "session-remote-1",
      targetNodeId: "node-executor",
    };

    // On requester: must forward to executor even though taskHomeNodeId === localNodeId.
    expect(resolveRemoteFlightExecutionNodeId({
      localNodeId: "node-requester",
      flight,
      invocation,
      traceNodeId: "node-executor",
    })).toBe("node-executor");

    // On executor: must execute locally even though taskHomeNodeId === node-requester.
    expect(resolveRemoteFlightExecutionNodeId({
      localNodeId: "node-executor",
      flight,
      invocation,
      traceNodeId: "node-executor",
    })).toBeNull();
  });

  test("resolveRemoteFlightExecutionNodeId falls back through dispatchAck, invocation targetNodeId, agent authority, and endpoint", () => {
    expect(resolveRemoteFlightExecutionNodeId({
      localNodeId: "node-a",
      flight: { targetAgentId: "sess-1", metadata: { dispatchAck: { nodeId: "node-b" } } },
    })).toBe("node-b");

    expect(resolveRemoteFlightExecutionNodeId({
      localNodeId: "node-a",
      flight: { targetAgentId: "sess-1", metadata: {} },
      invocation: { targetAgentId: "sess-1", targetNodeId: "node-c" },
    })).toBe("node-c");

    expect(resolveRemoteFlightExecutionNodeId({
      localNodeId: "node-a",
      flight: { targetAgentId: "agent-d", metadata: {} },
      agents: { "agent-d": { authorityNodeId: "node-d" } },
    })).toBe("node-d");

    expect(resolveRemoteFlightExecutionNodeId({
      localNodeId: "node-a",
      flight: { targetAgentId: "sess-e", metadata: {} },
      endpoints: { "ep-e": { nodeId: "node-e", agentId: "sess-e", sessionId: "sess-e" } },
    })).toBe("node-e");

    expect(resolveRemoteFlightExecutionNodeId({
      localNodeId: "node-a",
      flight: { targetAgentId: "sess-local", metadata: { taskHomeNodeId: "node-other" } },
      traceNodeId: "node-a",
    })).toBeNull();
  });

  test("Phase 0: parked/idle codex_app_server interrupt returns no_active_turn instead of false acted:true", async () => {
    const endpoint = makeEndpoint({ transport: "codex_app_server" });
    const res = await interruptEndpointTurn(endpoint, {}, {
      readRegistry: async () => ({ "worker-a": makeRegistryRecord() }),
      isCodexAlive: () => true,
      interruptCodex: async () => false,
    });
    expect(res).toMatchObject({
      ok: false,
      acted: false,
      method: null,
      transport: "codex_app_server",
      reason: "no_active_turn",
    });
  });

  test("Phase 0: observed GUI interrupt calls composer.interrupt and refuses when blocked on a modal", async () => {
    const endpoint = makeEndpoint({
      id: "ep-codex-app",
      agentId: "codex-app-1",
      harness: "codex",
      transport: "codex_app_server",
      sessionId: "01a2a7df-cfa6-7ab3-af12-3e5a4d1c6ddc",
      metadata: { inPlace: true, nativeSessionId: "01a2a7df-cfa6-7ab3-af12-3e5a4d1c6ddc" },
    });
    const calls: Array<{ method: string; params?: Record<string, string> }> = [];
    const blocked = await interruptEndpointTurn(endpoint, {}, {
      readRegistry: async () => ({}),
      isCodexAlive: () => false,
      isUiFallbackAllowed: () => true,
      probeSession: async () => ({
        live: true,
        via: "scout-computer",
        location: "the ChatGPT app’s Codex",
        activity: "blocked",
      }),
      computerAgentCall: async (method, params) => {
        calls.push({ method, params });
        return { ok: true };
      },
    });
    expect(blocked).toMatchObject({
      ok: false,
      acted: false,
      reason: "session_blocked",
    });
    expect(calls).toEqual([]);

    const busy = await interruptEndpointTurn(endpoint, {}, {
      readRegistry: async () => ({}),
      isCodexAlive: () => false,
      isUiFallbackAllowed: () => true,
      probeSession: async () => ({
        live: true,
        via: "scout-computer",
        location: "the ChatGPT app’s Codex",
        activity: "busy",
      }),
      computerAgentCall: async (method, params) => {
        calls.push({ method, params });
        return { ok: true };
      },
    });
    expect(busy).toMatchObject({
      ok: true,
      acted: true,
      method: "ui:escape",
    });
    expect(calls).toEqual([{
      method: "composer.interrupt",
      params: {
        bundleId: "com.openai.codex",
        sessionId: "01a2a7df-cfa6-7ab3-af12-3e5a4d1c6ddc",
        harness: "codex",
        surface: "the ChatGPT app’s Codex",
      },
    }]);
  });

  test("Phase 0: observed tmux guards half-typed drafts on steer and idle panes on interrupt", async () => {
    const endpoint = makeEndpoint({
      id: "ep-claude-tmux",
      agentId: "claude-tmux-1",
      harness: "claude",
      transport: "claude_stream_json",
      sessionId: "claude-tmux-sess",
      metadata: { inPlace: true, nativeSessionId: "claude-tmux-sess" },
    });
    const sent: string[] = [];
    const draftSteer = await steerEndpointTurn(endpoint, "Focus on auth", {}, {
      readRegistry: async () => ({}),
      isClaudeAlive: () => false,
      isUiFallbackAllowed: () => true,
      probeSession: async () => ({
        live: true,
        via: "tmux",
        location: "tmux work:%3",
        tmuxTarget: "%3",
        activity: "busy",
      }),
      readTmuxComposerDraft: async () => "half typed prompt",
      sendTmuxSteer: async (_target, prompt) => { sent.push(prompt); },
    });
    expect(draftSteer).toMatchObject({
      ok: false,
      acted: false,
      reason: "user_draft_present",
    });
    expect(sent).toEqual([]);

    let ctrlCCount = 0;
    const idleInterrupt = await interruptEndpointTurn(endpoint, {}, {
      readRegistry: async () => ({}),
      isClaudeAlive: () => false,
      isUiFallbackAllowed: () => true,
      probeSession: async () => ({
        live: true,
        via: "tmux",
        location: "tmux work:%3",
        tmuxTarget: "%3",
        activity: "idle",
      }),
      sendTmuxCtrlC: async () => { ctrlCCount += 1; return true; },
    });
    expect(idleInterrupt).toMatchObject({
      ok: false,
      acted: false,
      reason: "no_active_turn",
    });
    expect(ctrlCCount).toBe(0);

    const forcedInterrupt = await interruptEndpointTurn(endpoint, { force: true }, {
      readRegistry: async () => ({}),
      isClaudeAlive: () => false,
      isUiFallbackAllowed: () => true,
      probeSession: async () => ({
        live: true,
        via: "tmux",
        location: "tmux work:%3",
        tmuxTarget: "%3",
        activity: "idle",
      }),
      sendTmuxCtrlC: async () => { ctrlCCount += 1; return true; },
    });
    expect(forcedInterrupt).toMatchObject({
      ok: true,
      acted: true,
      method: "tmux:ctrl_c",
    });
    expect(ctrlCCount).toBe(1);
  });

  test("Phase 1: observed Codex managed daemon steers strictly and interrupts via protocol before GUI fallback", async () => {
    const endpoint = makeObservedSessionEndpoint({
      sessionId: "01a2a7df-cfa6-7ab3-af12-3e5a4d1c6ddc",
      harness: "codex",
      nodeId: "node-local",
    });
    const guiCalls: string[] = [];
    const deps: BrokerTurnActuatorDeps = {
      readRegistry: async () => ({}),
      isCodexAlive: () => false,
      // Even with UI fallback disabled (e.g. remote control peer), protocol rung succeeds!
      isUiFallbackAllowed: () => false,
      probeSession: async () => ({
        live: true,
        via: "codex-daemon",
        location: "Codex managed daemon",
        activity: "busy",
      }),
      inspectLoadedCodex: async () => ({ state: "active", turnId: "turn-88" }),
      steerLoadedCodex: async (_id, expectedTurnId, _text) => ({
        status: "accepted",
        outcome: "steered",
        turnId: expectedTurnId,
      }),
      interruptLoadedCodex: async (_id, expectedTurnId) => ({
        status: "accepted",
        turnId: expectedTurnId ?? "turn-88",
      }),
      computerAgentCall: async (method) => {
        guiCalls.push(method);
        return { ok: true };
      },
    };

    expect(await steerEndpointTurn(endpoint, "Focus on iPad layout", { expectedTurnId: "turn-88" }, deps)).toMatchObject({
      ok: true,
      acted: true,
      method: "protocol:codex_turn_steer",
      transport: "codex-daemon",
    });
    expect(await steerEndpointTurn(endpoint, "Stale turn", { expectedTurnId: "turn-old" }, deps)).toMatchObject({
      ok: false,
      acted: false,
      reason: "turn_changed",
      transport: "codex-daemon",
    });
    expect(await interruptEndpointTurn(endpoint, { expectedTurnId: "turn-88" }, deps)).toMatchObject({
      ok: true,
      acted: true,
      method: "protocol:codex_turn_interrupt",
      transport: "codex-daemon",
    });
    expect(guiCalls).toEqual([]);
  });

  test("Rung 1: managed_agents endpoints steer and interrupt through cloud protocol", async () => {
    const endpoint = makeManagedAgentsSessionEndpoint({
      sessionId: "sesn_014ymJaV6VrVE4b3ErmXizRi",
      nodeId: "node-local",
    });
    expect(isInterruptibleLocalEndpoint(endpoint)).toBe(true);
    const steered: Array<{ sessionId: string; prompt: string }> = [];
    const interrupted: string[] = [];
    const deps: BrokerTurnActuatorDeps = {
      readRegistry: async () => ({}),
      steerManagedAgents: async (sessionId, prompt) => {
        steered.push({ sessionId, prompt });
        return { ok: true, sessionId, code: "accepted", detail: "Sent user.message." };
      },
      interruptManagedAgents: async (sessionId) => {
        interrupted.push(sessionId);
        return { ok: true, sessionId, code: "accepted", detail: "Sent user.interrupt." };
      },
    };

    expect(await steerEndpointTurn(endpoint, "Switch to plan B", {}, deps)).toMatchObject({
      ok: true,
      acted: true,
      method: "protocol:managed_agents_steer",
      transport: "managed_agents",
    });
    expect(await interruptEndpointTurn(endpoint, {}, deps)).toMatchObject({
      ok: true,
      acted: true,
      method: "protocol:managed_agents_interrupt",
      transport: "managed_agents",
    });
    expect(steered).toEqual([{ sessionId: "sesn_014ymJaV6VrVE4b3ErmXizRi", prompt: "Switch to plan B" }]);
    expect(interrupted).toEqual(["sesn_014ymJaV6VrVE4b3ErmXizRi"]);
  });
});
