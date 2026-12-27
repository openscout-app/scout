import { describe, expect, test } from "bun:test";
import type { AgentDefinition, AgentEndpoint } from "@openscout/protocol";

import { evaluateBrokerAvailability } from "./broker-endpoint-selection.js";
import { isDirectLocalAgentTransport } from "./local-agent-transports.js";

function makeAgent(id: string): AgentDefinition {
  return {
    id,
    kind: "agent",
    definitionId: id,
    nodeQualifier: "mini",
    workspaceQualifier: "main",
    selector: `@${id}`,
    defaultSelector: `@${id}`,
    displayName: id,
    handle: id,
    labels: ["relay", "local-agent"],
    agentClass: "general",
    capabilities: ["chat", "invoke", "deliver"],
    wakePolicy: "on_demand",
    homeNodeId: "node-1",
    authorityNodeId: "node-1",
    advertiseScope: "local",
    metadata: { source: "relay-agent-registry", projectRoot: "/tmp/proj" },
  };
}

function makeEndpoint(overrides: Partial<AgentEndpoint>): AgentEndpoint {
  return {
    id: "ep-1",
    agentId: "luna.mini",
    nodeId: "node-1",
    harness: "codex",
    transport: "codex_app_server",
    state: "idle",
    sessionId: "relay-luna-mini-codex",
    projectRoot: "/tmp/proj",
    cwd: "/tmp/proj",
    ...overrides,
  };
}

describe("on-demand direct local transport first-turn availability", () => {
  test("allows cold idle codex_app_server and claude_stream_json endpoints to wake on exact sessionId", () => {
    for (const [harness, transport, sessionId] of [
      ["codex", "codex_app_server", "relay-luna-mini-codex"],
      ["claude", "claude_stream_json", "relay-haiku-mini-claude"],
    ] as const) {
      expect(isDirectLocalAgentTransport(transport)).toBe(true);
      const endpoint = makeEndpoint({ harness, transport, sessionId, state: "idle" });
      const availability = evaluateBrokerAvailability({
        agent: makeAgent(endpoint.agentId),
        endpoint,
        authority: "node-1",
        authorityAvailable: true,
        alive: false,
        checkedAt: Date.now(),
        targetSessionId: sessionId,
        launchRoute: {
          projectRoot: "/tmp/proj",
          harness,
          resumesSessionId: endpoint.sessionId,
        },
      });
      expect(availability.state).toBe("can_start");
      expect(availability.reason).toBe("verified_session_resume");
    }
  });

  test("still refuses offline endpoints and mismatched targetSessionId with session_reference_not_attachable", () => {
    const idleEndpoint = makeEndpoint({
      harness: "codex",
      transport: "codex_app_server",
      state: "idle",
      sessionId: "relay-luna-mini-codex",
    });
    const mismatched = evaluateBrokerAvailability({
      agent: makeAgent(idleEndpoint.agentId),
      endpoint: idleEndpoint,
      authority: "node-1",
      authorityAvailable: true,
      alive: false,
      checkedAt: Date.now(),
      targetSessionId: "some-other-thread-999",
      launchRoute: {
        projectRoot: "/tmp/proj",
        harness: "codex",
        resumesSessionId: idleEndpoint.sessionId,
      },
    });
    expect(mismatched.state).toBe("gone");
    expect(mismatched.reason).toBe("session_reference_not_attachable");

    const offlineEndpoint = makeEndpoint({
      harness: "codex",
      transport: "codex_app_server",
      state: "offline",
      sessionId: "relay-luna-mini-codex",
    });
    const offline = evaluateBrokerAvailability({
      agent: makeAgent(offlineEndpoint.agentId),
      endpoint: offlineEndpoint,
      authority: "node-1",
      authorityAvailable: true,
      alive: false,
      checkedAt: Date.now(),
      targetSessionId: offlineEndpoint.sessionId,
      launchRoute: {
        projectRoot: "/tmp/proj",
        harness: "codex",
      },
    });
    expect(offline.state).toBe("gone");
    expect(offline.reason).toBe("session_reference_not_attachable");
  });
});
