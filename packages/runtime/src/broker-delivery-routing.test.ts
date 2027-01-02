import { describe, expect, test } from "bun:test";

import type {
  AgentDefinition,
  ScoutDeliverRequest,
  ScoutDispatchRecord,
} from "@openscout/protocol";

import { createInMemoryControlRuntime } from "./broker.js";
import {
  BrokerDeliveryRouter,
  buildDeliveryReceipt,
  callerContextForDelivery,
  exactSessionRouteTarget,
  executionWithRouteParams,
  normalizeScoutLabels,
  projectPathRouteTarget,
  remediationForDispatch,
  shouldMaterializeProjectAgent,
} from "./broker-delivery-routing.js";

function testPayload(input: Partial<ScoutDeliverRequest> = {}): ScoutDeliverRequest {
  return {
    body: "hello",
    intent: "consult",
    ...input,
  };
}

function testAgent(input: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: "agent-1",
    kind: "agent",
    definitionId: "agent",
    displayName: "Agent One",
    handle: "agent",
    labels: ["agent"],
    selector: "@agent",
    defaultSelector: "@agent",
    metadata: {},
    agentClass: "general",
    capabilities: ["chat", "invoke", "deliver"],
    wakePolicy: "on_demand",
    homeNodeId: "node-1",
    authorityNodeId: "node-1",
    advertiseScope: "local",
    ...input,
  };
}

describe("broker delivery routing", () => {
  test("resolves caller context and label-derived execution preferences", () => {
    expect(callerContextForDelivery(testPayload({
      caller: { actorId: " caller ", nodeId: " node-caller " },
      requesterId: "requester",
      requesterNodeId: "node-requester",
    }), {
      operatorActorId: "operator",
      nodeId: "node-1",
    })).toEqual({
      requesterId: "caller",
      requesterNodeId: "node-caller",
    });

    expect(callerContextForDelivery(testPayload(), {
      operatorActorId: "operator",
      nodeId: "node-1",
    })).toEqual({
      requesterId: "operator",
      requesterNodeId: "node-1",
    });

    expect(executionWithRouteParams(testPayload({
      targetLabel: "@ranger#codex?gpt-5",
    }))).toEqual({
      harness: "codex",
      model: "gpt-5",
    });

    expect(executionWithRouteParams(testPayload({
      targetLabel: "@ranger#codex?gpt-5",
      execution: { harness: "claude" },
    }))).toEqual({
      harness: "claude",
      model: "gpt-5",
    });

    expect(executionWithRouteParams(testPayload({
      target: {
        kind: "session_id",
        sessionId: "native-thread-123",
        harness: "codex",
        value: "session:codex:native-thread-123",
      },
    }))).toEqual({
      harness: "codex",
    });

    expect(executionWithRouteParams(testPayload({
      targetLabel: "session:codex:native-thread-123",
    }))).toBeUndefined();

    const profilePayload = testPayload({
      target: {
        kind: "runtime_profile",
        profile: "Opus",
        projectPath: "/tmp/openscout",
        reasoningEffort: "HIGH",
      },
    });
    expect(executionWithRouteParams(profilePayload)).toEqual({
      harness: "claude",
      model: "opus",
      reasoningEffort: "high",
      session: "new",
    });
    expect(executionWithRouteParams({
      ...profilePayload,
      execution: { model: "claude-opus-5", reasoningEffort: "max" },
    })).toEqual({
      harness: "claude",
      model: "claude-opus-5",
      reasoningEffort: "max",
      session: "new",
    });
    expect(() => executionWithRouteParams({
      ...profilePayload,
      execution: { harness: "codex" },
    })).toThrow("requires harness \"claude\"");
    expect(projectPathRouteTarget(profilePayload)).toBe("/tmp/openscout");
  });

  test("captures implicit project-card materialization policy", () => {
    const resolved = { kind: "resolved" as const, agent: testAgent() };
    const unknown = { kind: "unknown" as const, label: "@agent" };
    const ambiguous = {
      kind: "ambiguous" as const,
      label: "@agent",
      candidates: [testAgent({ id: "agent-a" }), testAgent({ id: "agent-b" })],
    };

    expect(shouldMaterializeProjectAgent({
      resolved,
    })).toBe(false);
    expect(shouldMaterializeProjectAgent({
      projectPath: "/repo",
      resolved,
      projectAgent: { persistence: "one_time" },
    })).toBe(false);
    expect(shouldMaterializeProjectAgent({
      projectPath: "/repo",
      resolved,
      projectAgent: { persistence: "sticky", displayName: "Repo Agent" },
    })).toBe(false);
    expect(shouldMaterializeProjectAgent({
      projectPath: "/repo",
      resolved: unknown,
    })).toBe(false);
    expect(shouldMaterializeProjectAgent({
      projectPath: "/repo",
      resolved: ambiguous,
      execution: { session: "new" },
    })).toBe(false);
    expect(shouldMaterializeProjectAgent({
      projectPath: "/repo",
      resolved: ambiguous,
      execution: { session: "existing" },
    })).toBe(false);
  });

  test("does not materialize a project card before resolving a missing project path", async () => {
    const runtime = createInMemoryControlRuntime({}, { localNodeId: "node-1" });
    const router = new BrokerDeliveryRouter({
      runtimeSnapshot: () => runtime.snapshot(),
      nodeId: "node-1",
      isInactiveLocalAgent: () => false,
    });

    const result = await router.resolveWithImplicitProjectAgent({
      target: { kind: "project_path", projectPath: "/tmp/My App" },
      execution: { harness: "codex", model: "gpt-5" },
    }, {
      requesterId: "operator",
      reason: "test materialization",
    });

    expect(result).toEqual({ kind: "unknown", label: "/tmp/My App" });
  });

  test("normalizes delivery labels, remediation, and receipts", () => {
    expect(normalizeScoutLabels([" ops ", "", "ops", "runtime"])).toEqual(["ops", "runtime"]);

    const dispatch: ScoutDispatchRecord = {
      id: "dispatch-1",
      kind: "unavailable",
      askedLabel: "@ranger",
      detail: "cannot use stale registration",
      candidates: [],
      dispatchedAt: 100,
      dispatcherNodeId: "node-1",
      target: {
        agentId: "agent-1",
        displayName: "Ranger",
        reason: "superseded_registration",
        detail: "newer registration exists",
        endpointState: "offline",
      },
    };
    expect(remediationForDispatch(dispatch)).toEqual(expect.objectContaining({
      kind: "use_current_registration",
      targetAgentId: "agent-1",
      targetLabel: "@ranger",
    }));

    expect(buildDeliveryReceipt({
      requestId: "deliver-1",
      routeKind: "dm",
      requesterId: "operator",
      requesterNodeId: "node-1",
      targetAgentId: "agent-1",
      targetLabel: "@agent",
      conversationId: "conversation-1",
      messageId: "message-1",
      flightId: "flight-1",
    })).toEqual(expect.objectContaining({
      requestId: "deliver-1",
      routeKind: "dm",
      requesterId: "operator",
      targetAgentId: "agent-1",
      targetLabel: "@agent",
      conversationId: "conversation-1",
      messageId: "message-1",
      flightId: "flight-1",
      acceptedAt: expect.any(Number),
    }));
  });

  test("exact session target never falls through to a project/card worker (Blink incident guard)", async () => {
    const runtime = createInMemoryControlRuntime({}, { localNodeId: "node-1" });
    // A tempting wrong agent exists — must not receive exact-session traffic.
    await runtime.upsertAgent(testAgent({
      id: "blink.codex-mobile-trust-release-hardening",
      handle: "blink.codex-mobile-trust-release-hardening",
      selector: "@blink.codex-mobile-trust-release-hardening",
      displayName: "Mobile Trust",
    }));

    let wakeCalls = 0;
    const router = new BrokerDeliveryRouter({
      runtimeSnapshot: () => runtime.snapshot(),
      nodeId: "node-1",
      isInactiveLocalAgent: () => false,
      wakeExactHarnessSession: async () => {
        wakeCalls += 1;
        return {
          ok: false,
          reason: "session_unknown",
          detail: "no harness session store entry",
        };
      },
    });

    const result = await router.resolveWithImplicitProjectAgent({
      target: {
        kind: "session_id",
        sessionId: "019fbee7-2a7f-7eb0-84bf-da22717c74d0",
        harness: "codex",
      },
      execution: { harness: "codex" },
    }, {
      requesterId: "operator",
      currentDirectory: "/Users/you/dev/blink",
      reason: "blink incident guard",
    });

    expect(wakeCalls).toBe(1);
    expect(result.kind).toBe("unknown");
    if (result.kind === "unknown") {
      expect(result.label).toContain("019fbee7");
      expect(result.detail).toContain("no harness session store entry");
    }
    // Must not resolve to the tempting agent card.
    expect(result.kind === "resolved" ? result.agent.id : null).toBeNull();
  });

  test("exact session wake then re-resolves to cardless session endpoint", async () => {
    const runtime = createInMemoryControlRuntime({}, { localNodeId: "node-1" });
    const sessionId = "019fbee7-2a7f-7eb0-84bf-da22717c74d0";
    const scoutSessionId = `flat-codex-${sessionId}`;

    const router = new BrokerDeliveryRouter({
      runtimeSnapshot: () => runtime.snapshot(),
      nodeId: "node-1",
      isInactiveLocalAgent: () => false,
      wakeExactHarnessSession: async () => {
        await runtime.upsertActor({
          id: scoutSessionId,
          kind: "session",
          displayName: "blink:019fbee7",
          handle: scoutSessionId,
          labels: ["cardless-session", "session"],
          metadata: { cardless: true, flatDispatch: true },
        });
        await runtime.upsertEndpoint({
          id: `endpoint.${scoutSessionId}.node-1.codex_app_server`,
          agentId: scoutSessionId,
          nodeId: "node-1",
          harness: "codex",
          transport: "codex_app_server",
          state: "idle",
          cwd: "/Users/you/dev/blink",
          projectRoot: "/Users/you/dev/blink",
          sessionId: scoutSessionId,
          metadata: {
            cardless: true,
            flatDispatch: true,
            externalSessionId: sessionId,
            threadId: sessionId,
            nativeSessionId: sessionId,
          },
        });
        return { ok: true };
      },
    });

    const result = await router.resolveWithImplicitProjectAgent({
      target: {
        kind: "session_id",
        sessionId,
        harness: "codex",
      },
    }, {
      requesterId: "operator",
      currentDirectory: "/Users/you/dev/blink",
      reason: "wake resume",
    });

    expect(result.kind).toBe("resolved_session");
    if (result.kind === "resolved_session") {
      expect(result.session.endpoint.metadata?.externalSessionId).toBe(sessionId);
      expect(result.session.endpoint.metadata?.flatDispatch).toBe(true);
    }
  });

  test("a project path that continues a session routes to that session, not the project", async () => {
    const runtime = createInMemoryControlRuntime({}, { localNodeId: "node-1" });
    const sessionId = "019fbee7-2a7f-7eb0-84bf-da22717c74d0";
    const scoutSessionId = `flat-codex-${sessionId}`;
    const woke: string[] = [];

    const router = new BrokerDeliveryRouter({
      runtimeSnapshot: () => runtime.snapshot(),
      nodeId: "node-1",
      isInactiveLocalAgent: () => false,
      wakeExactHarnessSession: async (input) => {
        woke.push(input.nativeSessionId);
        await runtime.upsertActor({
          id: scoutSessionId,
          kind: "session",
          displayName: "blink:019fbee7",
          handle: scoutSessionId,
          labels: ["cardless-session", "session"],
          metadata: { cardless: true, flatDispatch: true },
        });
        await runtime.upsertEndpoint({
          id: `endpoint.${scoutSessionId}.node-1.codex_app_server`,
          agentId: scoutSessionId,
          nodeId: "node-1",
          harness: "codex",
          transport: "codex_app_server",
          state: "idle",
          cwd: "/Users/you/dev/blink-worktree",
          projectRoot: "/Users/you/dev/blink-worktree",
          sessionId: scoutSessionId,
          metadata: { cardless: true, flatDispatch: true, externalSessionId: sessionId, nativeSessionId: sessionId },
        });
        return { ok: true };
      },
    });

    // A sibling worktree path that no project is registered at, as an older
    // composer sent it: the path says where, the execution names the session.
    const input = {
      target: { kind: "project_path" as const, projectPath: "/Users/you/dev/blink-worktree" },
      execution: { harness: "codex" as const, session: "existing" as const, targetSessionId: sessionId },
    };
    expect(exactSessionRouteTarget(input)).toMatchObject({ nativeSessionId: sessionId, harness: "codex" });

    const result = await router.resolveWithImplicitProjectAgent(input, {
      requesterId: "operator",
      currentDirectory: "/Users/you/dev/blink-worktree",
      reason: "project path continues a session",
    });

    expect(woke).toEqual([sessionId]);
    expect(result.kind).toBe("resolved_session");
    if (result.kind === "resolved_session") {
      expect(result.session.endpoint.metadata?.externalSessionId).toBe(sessionId);
    }
  });

  test("an agent with a session to continue still routes to the agent", () => {
    const execution = { harness: "codex" as const, session: "existing" as const, targetSessionId: "native-1" };
    expect(exactSessionRouteTarget({ target: { kind: "agent_id", agentId: "agent-1" }, execution })).toBeNull();
    expect(exactSessionRouteTarget({ targetAgentId: "agent-1", execution })).toBeNull();
    expect(exactSessionRouteTarget({ targetLabel: "@agent", execution })).toBeNull();
    expect(exactSessionRouteTarget({ execution })).toMatchObject({ nativeSessionId: "native-1", label: "session:codex:native-1" });
  });

  test("fork-if-live is forwarded to wake and routes to the fork, not the live source", async () => {
    const runtime = createInMemoryControlRuntime({}, { localNodeId: "node-1" });
    const sourceId = "4fad8bb9-b4d3-4432-be75-8cfd636e78c0";
    const forkId = "9b1c2d3e-0000-4000-8000-000000000001";
    const scoutSessionId = `flat-claude-${forkId}`;
    const wakeInputs: unknown[] = [];
    const router = new BrokerDeliveryRouter({
      runtimeSnapshot: () => runtime.snapshot(),
      nodeId: "node-1",
      isInactiveLocalAgent: () => false,
      wakeExactHarnessSession: async (input) => {
        wakeInputs.push(input);
        await runtime.upsertActor({
          id: scoutSessionId,
          kind: "session",
          displayName: "openscout:9b1c2d3e",
          handle: scoutSessionId,
          labels: ["cardless-session", "session"],
          metadata: { cardless: true, flatDispatch: true },
        });
        await runtime.upsertEndpoint({
          id: `endpoint.${scoutSessionId}.node-1.tmux`,
          agentId: scoutSessionId,
          nodeId: "node-1",
          harness: "claude",
          transport: "tmux",
          state: "idle",
          cwd: "/Users/you/dev/openscout",
          projectRoot: "/Users/you/dev/openscout",
          sessionId: scoutSessionId,
          metadata: { cardless: true, flatDispatch: true, externalSessionId: forkId, nativeSessionId: forkId, forkedFromSessionId: sourceId },
        });
        return { ok: true, forkedSession: { sourceSessionId: sourceId, sessionId: forkId } };
      },
    });

    const result = await router.resolveWithImplicitProjectAgent({
      target: { kind: "session_id", sessionId: sourceId, harness: "claude", forkIfLive: true },
    }, { requesterId: "operator", reason: "phone reply" });

    expect(wakeInputs).toEqual([{ nativeSessionId: sourceId, harness: "claude", projectPath: undefined, requesterId: "operator", forkIfLive: true }]);
    expect(result.kind).toBe("resolved_session");
    if (result.kind === "resolved_session") {
      expect(result.sessionFork).toEqual({ sourceSessionId: sourceId, sessionId: forkId });
      expect(result.session.endpoint.metadata?.nativeSessionId).toBe(forkId);
    }
  });

  test("exact wake distinguishes Codex modes from Scout policies before touching the host", async () => {
    for (const [harness, sandbox, allowed, permissionProfile] of [
      ["codex", "workspace-write", true],
      ["codex", "workspace-write", false, "external_sandbox"],
      ["codex", "linux-clean", false],
      ["codex", { profile: "linux-clean" }, false],
      ["claude", "workspace-write", false],
    ] as const) {
      const runtime = createInMemoryControlRuntime({}, { localNodeId: "node-1" });
      const sessionId = "4fad8bb9-b4d3-4432-be75-8cfd636e78c0";
      await runtime.upsertActor({ id: "parent", kind: "session", displayName: "parent", metadata: { sandbox, permissionProfile } });
      await runtime.upsertEndpoint({ id: "ep", agentId: "parent", nodeId: "node-1", harness, transport: "tmux",
        state: "idle", sessionId });
      let wakes = 0;
      const router = new BrokerDeliveryRouter({
        runtimeSnapshot: () => runtime.snapshot(), nodeId: "node-1", isInactiveLocalAgent: () => false,
        wakeExactHarnessSession: async () => {
          wakes++;
          return { ok: false, reason: "session_blocked", detail: "waiting" };
        },
      });
      const result = await router.resolveWithImplicitProjectAgent({
        target: { kind: "session_id", sessionId, harness, forkKey: "thread" },
      }, { requesterId: "operator", reason: "test" });
      expect(result).toMatchObject({ sessionWakeReason: allowed ? "session_blocked" : "sandbox_reuse_refused" });
      expect(wakes).toBe(allowed ? 1 : 0);
    }
  });

  test("a thread fork key wakes and forks even when the source resolves", async () => {
    const runtime = createInMemoryControlRuntime({}, { localNodeId: "node-1" });
    const sourceId = "4fad8bb9-b4d3-4432-be75-8cfd636e78c0";
    const forkId = "9b1c2d3e-0000-4000-8000-000000000001";
    const scoutSessionId = `flat-claude-${forkId}`;
    const wakeInputs: unknown[] = [];
    const router = new BrokerDeliveryRouter({
      runtimeSnapshot: () => runtime.snapshot(),
      nodeId: "node-1",
      isInactiveLocalAgent: () => false,
      wakeExactHarnessSession: async (input) => {
        wakeInputs.push(input);
        await runtime.upsertActor({
          id: scoutSessionId,
          kind: "session",
          displayName: "openscout:9b1c2d3e",
          handle: scoutSessionId,
          labels: ["cardless-session", "session"],
          metadata: { cardless: true, flatDispatch: true },
        });
        await runtime.upsertEndpoint({
          id: `endpoint.${scoutSessionId}.node-1.tmux`,
          agentId: scoutSessionId,
          nodeId: "node-1",
          harness: "claude",
          transport: "tmux",
          state: "idle",
          cwd: "/Users/you/dev/openscout",
          projectRoot: "/Users/you/dev/openscout",
          sessionId: scoutSessionId,
          metadata: { cardless: true, flatDispatch: true, externalSessionId: forkId, nativeSessionId: forkId, forkedFromSessionId: sourceId },
        });
        return { ok: true, forkedSession: { sourceSessionId: sourceId, sessionId: forkId } };
      },
    });

    // The parent agent's own session is registered and resolvable.
    const parentSessionId = `flat-claude-${sourceId}`;
    await runtime.upsertActor({
      id: parentSessionId, kind: "session", displayName: "parent", handle: parentSessionId,
      labels: ["cardless-session", "session"], metadata: { cardless: true, flatDispatch: true },
    });
    await runtime.upsertEndpoint({
      id: `endpoint.${parentSessionId}.node-1.tmux`, agentId: parentSessionId, nodeId: "node-1", harness: "claude",
      transport: "tmux", state: "idle", cwd: "/Users/you/dev/openscout", projectRoot: "/Users/you/dev/openscout",
      sessionId: parentSessionId,
      metadata: { cardless: true, flatDispatch: true, externalSessionId: sourceId, nativeSessionId: sourceId },
    });
    expect(router.resolveTarget({ target: { kind: "session_id", sessionId: sourceId, harness: "claude" } }).kind).toBe("resolved_session");

    const result = await router.resolveWithImplicitProjectAgent({
      target: { kind: "session_id", sessionId: sourceId, harness: "claude", forkKey: "thread-a" },
    }, { requesterId: "operator", reason: "phone reply" });

    expect(wakeInputs).toEqual([{ nativeSessionId: sourceId, harness: "claude", projectPath: undefined, requesterId: "operator", forkKey: "thread-a" }]);
    expect(result.kind).toBe("resolved_session");
    if (result.kind === "resolved_session") {
      expect(result.sessionFork).toEqual({ sourceSessionId: sourceId, sessionId: forkId });
      expect(result.session.endpoint.metadata?.nativeSessionId).toBe(forkId);
    }
  });

  test("a thread fork key never falls back to the parent session", async () => {
    const runtime = createInMemoryControlRuntime({}, { localNodeId: "node-1" });
    const sourceId = "4fad8bb9-b4d3-4432-be75-8cfd636e78c0";
    const parentSessionId = `flat-claude-${sourceId}`;
    await runtime.upsertActor({
      id: parentSessionId, kind: "session", displayName: "parent", handle: parentSessionId,
      labels: ["cardless-session", "session"], metadata: { cardless: true, flatDispatch: true },
    });
    await runtime.upsertEndpoint({
      id: `endpoint.${parentSessionId}.node-1.tmux`, agentId: parentSessionId, nodeId: "node-1", harness: "claude",
      transport: "tmux", state: "idle", cwd: "/Users/you/dev/openscout", projectRoot: "/Users/you/dev/openscout",
      sessionId: parentSessionId,
      metadata: { cardless: true, flatDispatch: true, externalSessionId: sourceId, nativeSessionId: sourceId },
    });
    for (const wake of [
      { ok: true as const },
      { ok: false as const, reason: "session_unknown" as const, detail: "no transcript" },
    ]) {
      const router = new BrokerDeliveryRouter({
        runtimeSnapshot: () => runtime.snapshot(),
        nodeId: "node-1",
        isInactiveLocalAgent: () => false,
        wakeExactHarnessSession: async () => wake,
      });
      const result = await router.resolveWithImplicitProjectAgent({
        target: { kind: "session_id", sessionId: sourceId, harness: "claude", forkKey: "thread-a" },
      }, { requesterId: "operator", reason: "thread" });
      expect(result.kind).toBe("unknown");
    }
  });

  describe("a Claude session known only through a shared agent's channel", () => {
    const sourceId = "4fad8bb9-b4d3-4432-be75-8cfd636e78c0";
    const forkId = "9b1c2d3e-0000-4000-8000-000000000002";

    async function claimedRuntime(channelNodeId = "node-1") {
      const runtime = createInMemoryControlRuntime({}, { localNodeId: "node-1" });
      await runtime.upsertAgent({
        id: "shared.node",
        kind: "agent",
        definitionId: "shared",
        displayName: "Shared",
        handle: "shared",
        labels: [],
        selector: "@shared",
        defaultSelector: "@shared",
        agentClass: "general",
        capabilities: ["chat", "invoke"],
        wakePolicy: "on_demand",
        homeNodeId: "node-1",
        authorityNodeId: "node-1",
        advertiseScope: "local",
      });
      for (const [pid, state] of [[100, "offline"], [200, "active"]] as const) {
        await runtime.upsertEndpoint({
          id: `claude-channel:shared.node:${pid}`,
          agentId: "shared.node",
          nodeId: channelNodeId,
          harness: "claude",
          transport: "claude_channel",
          state,
          cwd: "/Users/you",
          projectRoot: "/Users/you",
          sessionId: sourceId,
          metadata: { source: "scout-channel", processId: pid, lastSeenAt: Date.now() },
        });
      }
      return runtime;
    }

    async function addFlatSession(runtime: Awaited<ReturnType<typeof claimedRuntime>>, nativeId: string) {
      const id = `flat-claude-${nativeId}`;
      await runtime.upsertActor({ id, kind: "session", displayName: id, handle: id, labels: ["session"], metadata: { cardless: true, flatDispatch: true } });
      await runtime.upsertEndpoint({
        id: `endpoint.${id}.node-1.tmux`,
        agentId: id,
        nodeId: "node-1",
        harness: "claude",
        transport: "tmux",
        state: "idle",
        cwd: "/Users/you/dev/openscout",
        projectRoot: "/Users/you/dev/openscout",
        sessionId: id,
        metadata: { cardless: true, flatDispatch: true, externalSessionId: nativeId, nativeSessionId: nativeId },
      });
    }

    function routerFor(
      runtime: Awaited<ReturnType<typeof claimedRuntime>>,
      wake: NonNullable<ConstructorParameters<typeof BrokerDeliveryRouter>[0]["wakeExactHarnessSession"]>,
    ) {
      return new BrokerDeliveryRouter({
        runtimeSnapshot: () => runtime.snapshot(),
        nodeId: "node-1",
        isInactiveLocalAgent: () => false,
        wakeExactHarnessSession: wake,
      });
    }

    const target = { kind: "session_id" as const, sessionId: sourceId, harness: "claude" as const };

    test("a copy forks the session instead of going to the shared agent", async () => {
      const runtime = await claimedRuntime();
      const result = await routerFor(runtime, async (input) => {
        expect(input.forkIfLive).toBe(true);
        await addFlatSession(runtime, forkId);
        return { ok: true, forkedSession: { sourceSessionId: sourceId, sessionId: forkId } };
      }).resolveWithImplicitProjectAgent({ target: { ...target, forkIfLive: true } }, { reason: "copy" });
      expect(result).toMatchObject({ kind: "resolved_session", sessionFork: { sourceSessionId: sourceId, sessionId: forkId } });
    });

    test("a plain reply reaches the session itself once it is woken", async () => {
      const runtime = await claimedRuntime();
      const result = await routerFor(runtime, async () => {
        await addFlatSession(runtime, sourceId);
        return { ok: true };
      }).resolveWithImplicitProjectAgent({ target }, { reason: "reply" });
      expect(result).toMatchObject({ kind: "resolved_session", session: { actorId: `flat-claude-${sourceId}` } });
    });

    test("a refusal says why the session cannot be reached", async () => {
      const runtime = await claimedRuntime();
      const result = await routerFor(runtime, async () => ({ ok: false, reason: "session_live_unbound", detail: "already running" }))
        .resolveWithImplicitProjectAgent({ target }, { reason: "reply" });
      expect(result).toMatchObject({ kind: "unknown", sessionWakeReason: "session_live_unbound" });
    });

    test("with no transcript here the channel registration still answers", async () => {
      const runtime = await claimedRuntime();
      const result = await routerFor(runtime, async () => ({ ok: false, reason: "session_unknown", detail: "not here" }))
        .resolveWithImplicitProjectAgent({ target }, { reason: "reply" });
      expect(result).toMatchObject({ kind: "resolved", agent: { id: "shared.node" } });
    });

    test("another host's channel and asks to the agent never wake a local session", async () => {
      const never = async () => { throw new Error("must not wake"); };
      const remote = await claimedRuntime("node-2");
      expect((await routerFor(remote, never).resolveWithImplicitProjectAgent({ target }, { reason: "reply" })).kind).toBe("resolved");
      const local = await claimedRuntime();
      expect(await routerFor(local, never).resolveWithImplicitProjectAgent({ target: { kind: "agent_id", agentId: "shared.node" } }, { reason: "ask" }))
        .toMatchObject({ kind: "resolved", agent: { id: "shared.node" } });
    });
  });

  test("exact session wake without opt-in does not ask for a fork, and refusals keep their code", async () => {
    const runtime = createInMemoryControlRuntime({}, { localNodeId: "node-1" });
    const wakeInputs: Array<{ forkIfLive?: boolean }> = [];
    const router = new BrokerDeliveryRouter({
      runtimeSnapshot: () => runtime.snapshot(),
      nodeId: "node-1",
      isInactiveLocalAgent: () => false,
      wakeExactHarnessSession: async (input) => {
        wakeInputs.push(input);
        return { ok: false, reason: "session_live_unbound", detail: "session is already running" };
      },
    });

    const result = await router.resolveWithImplicitProjectAgent({
      target: { kind: "session_id", sessionId: "4fad8bb9-b4d3-4432-be75-8cfd636e78c0", harness: "claude" },
    }, { requesterId: "operator", reason: "cli ask" });

    expect(wakeInputs[0]?.forkIfLive).toBeUndefined();
    expect(result).toMatchObject({ kind: "unknown", detail: "session is already running", sessionWakeReason: "session_live_unbound" });
  });

  test("the caller's folder reaches wake as a fallback, never as the project the session must match", async () => {
    const runtime = createInMemoryControlRuntime({}, { localNodeId: "node-1" });
    const sessionId = "4fad8bb9-b4d3-4432-be75-8cfd636e78c0";
    const wakeInputs: Array<{ projectPath?: string; fallbackCwd?: string }> = [];
    const router = new BrokerDeliveryRouter({
      runtimeSnapshot: () => runtime.snapshot(),
      nodeId: "node-1",
      isInactiveLocalAgent: () => false,
      wakeExactHarnessSession: async (input) => {
        wakeInputs.push(input);
        return { ok: false, reason: "session_unknown", detail: "not here" };
      },
    });

    await router.resolveWithImplicitProjectAgent({
      target: { kind: "session_id", sessionId, harness: "codex" },
    }, { requesterId: "operator", currentDirectory: "/work/elsewhere", reason: "ask from another folder" });
    expect(wakeInputs[0]?.projectPath).toBeUndefined();
    expect(wakeInputs[0]?.fallbackCwd).toBe("/work/elsewhere");

    await router.resolveWithImplicitProjectAgent({
      target: { kind: "session_id", sessionId, harness: "codex" },
    }, {
      requesterId: "operator",
      currentDirectory: "/work/elsewhere",
      projectPath: "/work/blink",
      reason: "ask that names a project",
    });
    expect(wakeInputs[1]?.projectPath).toBe("/work/blink");
    expect(wakeInputs[1]?.fallbackCwd).toBe("/work/elsewhere");

    // An invocation with no project and no caller folder names neither.
    await router.resolveInvocationTarget({
      target: { kind: "session_id", sessionId, harness: "codex" },
      requesterId: "operator",
    } as Parameters<BrokerDeliveryRouter["resolveInvocationTarget"]>[0]);
    expect(wakeInputs[2]?.projectPath).toBeUndefined();
    expect(wakeInputs[2]?.fallbackCwd).toBeUndefined();
  });

  test("host-scoped native session targets forward host, projectPath, and forkIfLive to wakeExactHarnessSession", async () => {
    const runtime = createInMemoryControlRuntime({}, { localNodeId: "local-box-openscout" });
    await runtime.upsertNode({
      id: "remote-box-openscout",
      meshId: "openscout",
      name: "remote-box",
      advertiseScope: "mesh",
      brokerUrl: "https://remote-box.tailnet.example:43110",
      capabilities: ["broker", "mesh"],
      registeredAt: 1,
      lastSeenAt: 1,
    });
    const sourceId = "5d3b8e14-7c2a-4f69-9b51-0e6a4c7d2f38";
    const forkId = "9b1c2d3e-0000-4000-8000-000000000099";
    const scoutSessionId = `flat-claude-${forkId}`;
    const wakeInputs: unknown[] = [];
    const router = new BrokerDeliveryRouter({
      runtimeSnapshot: () => runtime.snapshot(),
      nodeId: "local-box-openscout",
      isInactiveLocalAgent: () => false,
      wakeExactHarnessSession: async (input) => {
        wakeInputs.push(input);
        await runtime.upsertActor({
          id: scoutSessionId,
          kind: "session",
          displayName: "site:9b1c2d3e",
          handle: scoutSessionId,
          labels: ["cardless-session", "session"],
          metadata: { cardless: true, flatDispatch: true },
        });
        await runtime.upsertEndpoint({
          id: `endpoint.${scoutSessionId}.remote-box-openscout.claude_stream_json`,
          agentId: scoutSessionId,
          nodeId: "remote-box-openscout",
          harness: "claude",
          transport: "claude_stream_json",
          state: "idle",
          cwd: "/Users/dev/site",
          projectRoot: "/Users/dev/site",
          sessionId: scoutSessionId,
          metadata: {
            cardless: true,
            flatDispatch: true,
            externalSessionId: forkId,
            nativeSessionId: forkId,
            forkedFromSessionId: sourceId,
          },
        });
        return { ok: true, forkedSession: { sourceSessionId: sourceId, sessionId: forkId } };
      },
    });

    const result = await router.resolveWithImplicitProjectAgent({
      target: {
        kind: "session_id",
        sessionId: sourceId,
        harness: "claude",
        host: "remote-box-openscout",
        projectPath: "/Users/dev/site",
        forkIfLive: true,
      },
    }, { requesterId: "operator", currentDirectory: "/work/local", reason: "share screenshot" });

    expect(wakeInputs).toEqual([
      {
        nativeSessionId: sourceId,
        harness: "claude",
        host: "remote-box-openscout",
        projectPath: "/Users/dev/site",
        fallbackCwd: "/work/local",
        requesterId: "operator",
        forkIfLive: true,
      },
    ]);
    expect(result.kind).toBe("resolved_session");
    if (result.kind === "resolved_session") {
      expect(result.session.nodeId).toBe("remote-box-openscout");
      expect(result.sessionFork).toEqual({ sourceSessionId: sourceId, sessionId: forkId });
    }
  });

  test("resolves alias and wakes exact sessions passed via targetLabel without bare-alias scope corruption", async () => {
    const runtime = createInMemoryControlRuntime();
    const worker = testAgent({ id: "worker.main", definitionId: "worker" });
    await runtime.upsertAgent(worker);
    const nativeId = "5d3b8e14-7c2a-4f69-9b51-0e6a4c7d2f38";
    const woken: string[] = [];

    const router = new BrokerDeliveryRouter({
      runtimeSnapshot: () => runtime.snapshot(),
      nodeId: "node-1",
      isInactiveLocalAgent: () => false,
      routeAliasService: {
        resolveForDispatch: (target: { alias: string }) =>
          target.alias === "chief"
            ? {
                resolution: { kind: "resolved" as const, agent: worker },
                proof: { alias: "chief", scope: { kind: "project" as const, projectRoot: "/repo" }, revision: 1, bindingId: "b1", target: { kind: "agent" as const, agentId: worker.id, nodeId: "node-1" } },
              }
            : null,
        resolveBareForDispatch: () => {
          throw new Error("ambiguous_alias_scope should not fire for structured targetLabel");
        },
      } as never,
      wakeExactHarnessSession: async (input) => {
        woken.push(input.nativeSessionId);
        await runtime.upsertEndpoint({
          id: "ep.woken",
          agentId: "flat-session",
          nodeId: "node-1",
          harness: "claude",
          transport: "claude_stream_json",
          state: "idle",
          sessionId: "sess.woken1234567890",
          metadata: { cardless: true, externalSessionId: input.nativeSessionId, nativeSessionId: input.nativeSessionId },
        });
        return { ok: true };
      },
    });

    const aliased = await router.resolveWithImplicitProjectAgent(
      { targetLabel: "alias:chief" },
      { requesterId: "operator", reason: "alias via targetLabel" },
    );
    expect(aliased).toMatchObject({ kind: "resolved", agent: worker });

    const missingId = await router.resolveWithImplicitProjectAgent(
      { targetLabel: "id:missing" },
      { requesterId: "operator", reason: "missing id without cwd" },
    );
    expect(missingId).toEqual({ kind: "unknown", label: "id:missing" });

    const awakened = await router.resolveWithImplicitProjectAgent(
      { targetLabel: nativeId },
      { requesterId: "operator", reason: "bare uuid via targetLabel" },
    );
    expect(woken).toEqual([nativeId]);
    expect(awakened.kind).toBe("resolved_session");
  });
});
