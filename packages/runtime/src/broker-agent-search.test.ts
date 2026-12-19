import { describe, expect, test } from "bun:test";
import type { AgentDefinition, AgentEndpoint, AgentRosterTag } from "@openscout/protocol";

import { searchBrokerAgents } from "./broker-agent-search.js";

function makeAgent(id: string, overrides: Partial<AgentDefinition> = {}): AgentDefinition {
  return {
    id,
    kind: "agent",
    definitionId: overrides.definitionId ?? id.split(".")[0] ?? id,
    displayName: overrides.displayName ?? id,
    handle: overrides.handle ?? id,
    selector: overrides.selector ?? `@${id}`,
    defaultSelector: overrides.defaultSelector ?? id.split(".")[0] ?? id,
    agentClass: "general",
    capabilities: ["chat", "invoke"],
    wakePolicy: "on_demand",
    homeNodeId: "node-1",
    authorityNodeId: "node-1",
    advertiseScope: "local",
    ...overrides,
  };
}

function makeEndpoint(id: string, agentId: string, overrides: Partial<AgentEndpoint> = {}): AgentEndpoint {
  return {
    id,
    agentId,
    nodeId: "node-1",
    harness: "codex",
    transport: "codex_app_server",
    state: "idle",
    ...overrides,
  };
}

describe("searchBrokerAgents", () => {
  test("scores query matches, locality, state, and roster codes in memory", () => {
    const agents: Record<string, AgentDefinition> = {
      operator: makeAgent("operator", { displayName: "Operator" }),
      "alpha.main.node-1": makeAgent("alpha.main.node-1", {
        definitionId: "alpha",
        displayName: "Alpha",
        handle: "alpha",
        defaultSelector: "alpha",
        workspaceQualifier: "main",
        nodeQualifier: "node-1",
      }),
      "beta.main.node-1": makeAgent("beta.main.node-1", {
        definitionId: "beta",
        displayName: "Beta",
        handle: "beta",
        defaultSelector: "beta",
        workspaceQualifier: "main",
        nodeQualifier: "node-1",
      }),
    };
    const endpoints: Record<string, AgentEndpoint> = {
      "ep-alpha": makeEndpoint("ep-alpha", "alpha.main.node-1", {
        state: "active",
        projectRoot: "/tmp/repo-alpha",
      }),
      "ep-beta": makeEndpoint("ep-beta", "beta.main.node-1", {
        state: "offline",
        projectRoot: "/tmp/repo-beta",
      }),
    };
    const rosterTags = new Map<string, AgentRosterTag>([
      ["beta.main.node-1", { address: "BE-002", projectCode: "BE", number: 2 }],
    ]);

    const byQuery = searchBrokerAgents({
      agents,
      endpoints,
      rosterTags,
      query: "alpha",
      currentDirectory: "/tmp/repo-alpha",
      limit: 5,
    });
    expect(byQuery.totalMatched).toBe(1);
    expect(byQuery.candidates).toHaveLength(1);
    expect(byQuery.candidates[0]).toMatchObject({
      agentId: "alpha.main.node-1",
      label: "@alpha",
      state: "active",
      routable: true,
    });

    const byRoster = searchBrokerAgents({
      agents,
      endpoints,
      rosterTags,
      query: "BE-002",
      limit: 5,
    });
    expect(byRoster.candidates).toHaveLength(1);
    expect(byRoster.candidates[0]?.agentId).toBe("beta.main.node-1");
    expect(byRoster.candidates[0]?.roster?.address).toBe("BE-002");

    const unfiltered = searchBrokerAgents({
      agents,
      endpoints,
      rosterTags,
      limit: 10,
    });
    expect(unfiltered.candidates.map((c) => c.agentId)).toEqual([
      "alpha.main.node-1",
      "beta.main.node-1",
    ]);
  });
});
