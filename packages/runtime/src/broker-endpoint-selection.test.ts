import { describe, expect, test } from "bun:test";

import type {
  AgentDefinition,
  AgentEndpoint,
} from "@openscout/protocol";

import {
  compareLocalEndpointPreference,
  endpointAvailabilityScore,
  endpointCandidateState,
  endpointMatchesTargetSession,
  endpointSessionAliasValues,
  endpointSessionIdentityValues,
  endpointStronglyMatchesSession,
  harnessSessionIdFromMetadata,
  homeEndpointForAgent,
  isInactiveLocalAgent,
  isStaleLocalEndpoint,
  latestEndpointForAgent,
  localEndpointPreferenceRank,
} from "./broker-endpoint-selection.js";
import { createRuntimeRegistrySnapshot } from "./registry.js";
import { runtimeSessionHandleForEndpoint } from "./runtime-session-handle.js";

function agent(input: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id: "agent-1",
    kind: "agent",
    definitionId: "agent-1",
    displayName: "Agent One",
    handle: "agent-one",
    labels: ["agent"],
    metadata: {},
    selector: "@agent-one",
    defaultSelector: "@agent-one",
    agentClass: "general",
    capabilities: ["chat", "invoke", "deliver"],
    wakePolicy: "on_demand",
    homeNodeId: "node-1",
    authorityNodeId: "node-1",
    advertiseScope: "local",
    ...input,
  };
}

function endpoint(input: Partial<AgentEndpoint> = {}): AgentEndpoint {
  return {
    id: "endpoint-1",
    agentId: "agent-1",
    nodeId: "node-1",
    harness: "codex",
    transport: "codex_app_server",
    state: "idle",
    sessionId: "session-1",
    metadata: {},
    ...input,
  };
}

describe("broker endpoint selection", () => {
  test("classifies endpoint candidate states and availability scores", () => {
    expect(endpointCandidateState("active")).toBe("online");
    expect(endpointCandidateState("idle")).toBe("online");
    expect(endpointCandidateState("waiting")).toBe("online");
    expect(endpointCandidateState("offline")).toBe("offline");
    expect(endpointCandidateState(undefined)).toBe("unknown");
    expect(endpointAvailabilityScore(endpoint({ state: "active" }))).toBeGreaterThan(
      endpointAvailabilityScore(endpoint({ state: "idle" })),
    );
    expect(endpointAvailabilityScore(endpoint({ state: "idle" }))).toBeGreaterThan(
      endpointAvailabilityScore(endpoint({ state: "waiting" })),
    );
    expect(endpointAvailabilityScore(endpoint({ state: "waiting" }))).toBeGreaterThan(
      endpointAvailabilityScore(endpoint({ state: "offline" })),
    );
  });

  test("shares session aliases across route resolution and execution selection", () => {
    const target = endpoint({
      id: "endpoint-codex",
      sessionId: "session-direct",
      metadata: {
        externalSessionId: "external-1",
        threadId: "thread-1",
        runtimeSessionId: "runtime-1",
        runtimeInstanceId: "instance-1",
        tmuxSession: "tmux-1",
        pairingSessionId: "pairing-1",
      },
    });

    const handle = runtimeSessionHandleForEndpoint(target);
    expect(handle).toMatch(/^sess\.[a-f0-9]{20}$/);
    expect(endpointSessionAliasValues(target)).toEqual([
      handle,
      "endpoint-codex",
      "session-direct",
      "external-1",
      "thread-1",
      "runtime-1",
      "instance-1",
      "tmux-1",
      "pairing-1",
    ]);
    expect(endpointMatchesTargetSession(target, "thread-1")).toBe(true);
    expect(endpointMatchesTargetSession(target, handle!)).toBe(true);
    expect(endpointMatchesTargetSession(target, " missing ")).toBe(false);
    expect(endpointMatchesTargetSession(target, "   ")).toBe(false);
  });

  test("an observed id proves identity but does not route, and a transport name routes but proves nothing", () => {
    const relayCopy = endpoint({
      agentId: "agent-relay",
      harness: "claude",
      transport: "tmux",
      sessionId: "scout-session",
      metadata: { observedSessionId: " native-1 ", tmuxSession: "work" },
    });

    expect(endpointSessionIdentityValues(relayCopy)).toEqual(["scout-session", "agent-relay", "native-1"]);
    expect(endpointStronglyMatchesSession(relayCopy, "native-1")).toBe(true);
    expect(endpointStronglyMatchesSession(relayCopy, "native-1", "codex")).toBe(false);
    expect(endpointMatchesTargetSession(relayCopy, "native-1")).toBe(false);

    expect(endpointMatchesTargetSession(relayCopy, "work")).toBe(true);
    expect(endpointStronglyMatchesSession(relayCopy, "work")).toBe(false);
    expect(endpointStronglyMatchesSession(relayCopy, " ")).toBe(false);

    // Every bound provider id does both.
    for (const key of ["externalSessionId", "threadId", "nativeSessionId"]) {
      const bound = endpoint({ metadata: { [key]: "native-2" } });
      expect(endpointMatchesTargetSession(bound, "native-2")).toBe(true);
      expect(endpointStronglyMatchesSession(bound, "native-2")).toBe(true);
    }
  });

  test("reads the bound harness id before the observed one", () => {
    expect(harnessSessionIdFromMetadata({ externalSessionId: "bound", observedSessionId: "observed" })).toBe("bound");
    expect(harnessSessionIdFromMetadata({ externalSessionId: null, observedSessionId: "observed", nativeSessionId: "native" })).toBe("observed");
    expect(harnessSessionIdFromMetadata({ nativeSessionId: "native" })).toBe("native");
    expect(harnessSessionIdFromMetadata(undefined)).toBeNull();
  });

  test("gives projections of one native context the same opaque handle", () => {
    const first = endpoint({
      id: "endpoint-first",
      agentId: "legacy-session-agent-first",
      transport: "codex_app_server",
      metadata: { nativeSessionId: "native-context-1" },
    });
    const second = endpoint({
      id: "endpoint-second",
      agentId: "legacy-session-agent-second",
      transport: "tmux",
      metadata: { nativeSessionId: "native-context-1" },
    });

    expect(runtimeSessionHandleForEndpoint(first)).toBe(runtimeSessionHandleForEndpoint(second));
  });

  test("selects home and latest endpoints while excluding stale registrations", () => {
    const snapshot = createRuntimeRegistrySnapshot({
      agents: {
        "agent-1": agent(),
        stale: agent({ id: "stale", metadata: { staleLocalRegistration: true } }),
      },
      endpoints: {
        active: endpoint({ id: "active", state: "active", metadata: { lastStartedAt: 5_000 } }),
        idle: endpoint({ id: "idle", state: "idle", metadata: { lastStartedAt: 10_000 } }),
        stale: endpoint({
          id: "stale",
          agentId: "agent-1",
          state: "active",
          metadata: { staleLocalRegistration: true, replacedByAgentId: "agent-2", lastStartedAt: 20_000 },
        }),
        "stale-agent-endpoint": endpoint({ id: "stale-agent-endpoint", agentId: "stale" }),
      },
    });

    expect(homeEndpointForAgent(snapshot, "agent-1")?.id).toBe("active");
    expect(latestEndpointForAgent(snapshot, "agent-1")?.id).toBe("stale");
    expect(isInactiveLocalAgent(snapshot.agents.stale)).toBe(true);
    expect(isStaleLocalEndpoint(snapshot, snapshot.endpoints["stale-agent-endpoint"])).toBe(true);
  });

  test("keeps local execution preference separate from display availability", () => {
    const tmux = endpoint({ id: "tmux", transport: "tmux" });
    const codexOld = endpoint({
      id: "codex-old",
      transport: "codex_app_server",
      metadata: { lastStartedAt: 1_000 },
    });
    const codexNew = endpoint({
      id: "codex-new",
      transport: "codex_app_server",
      metadata: { lastStartedAt: 2_000 },
    });
    const claude = endpoint({ id: "claude", transport: "claude_stream_json" });

    expect(localEndpointPreferenceRank(tmux)).toBeLessThan(localEndpointPreferenceRank(codexOld));
    expect(localEndpointPreferenceRank(claude)).toBeGreaterThan(localEndpointPreferenceRank(codexOld));
    expect([claude, codexOld, codexNew, tmux].sort(compareLocalEndpointPreference).map((candidate) => candidate.id))
      .toEqual(["tmux", "codex-new", "codex-old", "claude"]);
  });
});
