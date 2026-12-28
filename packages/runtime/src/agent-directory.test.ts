import { describe, expect, test } from "bun:test";

import type { AgentDefinition, AgentEndpoint, InvocationRequest, MessageRecord, NodeDefinition } from "@openscout/protocol";

import { summarizeAgentDirectory, type AgentDirectorySource } from "./agent-directory.js";

const at = (seconds: number) => (1_800_000_000 + seconds) * 1_000;
const seconds = (value: number) => 1_800_000_000 + value;

const agent = (id: string, extra: Partial<AgentDefinition> = {}) =>
  ({ id, kind: "agent", definitionId: id, displayName: id, ...extra }) as AgentDefinition;
const endpoint = (id: string, agentId: string, extra: Partial<AgentEndpoint> = {}) =>
  ({ id, agentId, nodeId: "node-1", harness: "codex", state: "idle", ...extra }) as AgentEndpoint;
const message = (id: string, actorId: string, createdAt: number) =>
  ({ id, actorId, createdAt }) as MessageRecord;
const ask = (id: string, targetAgentId: string, extra: Partial<InvocationRequest> = {}) =>
  ({ id, targetAgentId, task: id, action: "consult", createdAt: at(1), ...extra }) as InvocationRequest;

function source(value: Partial<AgentDirectorySource>): AgentDirectorySource {
  return {
    nodes: { "node-1": { id: "node-1", name: "one" } as NodeDefinition },
    agents: {}, endpoints: {}, messages: {}, invocations: {}, collaborationRecords: {},
    ...value,
  };
}
const byId = <T extends { id: string }>(...records: T[]) => Object.fromEntries(records.map((record) => [record.id, record]));

describe("summarizeAgentDirectory", () => {
  test("reduces an agent's endpoints, messages and asks to one row", () => {
    const summary = summarizeAgentDirectory(source({
      agents: byId(agent("mason", { homeNodeId: "node-2", metadata: { projectRoot: "/work/mason" } })),
      endpoints: byId(
        endpoint("ep-1", "mason", { state: "offline", metadata: { lastCompletedAt: at(50) } }),
        endpoint("ep-2", "mason", { state: "active", metadata: { startedAt: at(20) } }),
      ),
      messages: byId(message("m-1", "mason", at(10)), message("m-2", "mason", at(90))),
      invocations: byId(
        ask("Start the work", "mason", { collaborationRecordId: "work-1", createdAt: at(1) }),
        ask("**Steer** it", "mason", { collaborationRecordId: "work-2", createdAt: at(2) }),
        ask("wake", "mason", { action: "wake", createdAt: at(3) }),
      ),
      collaborationRecords: { "work-2": { title: "Second work" } },
    }), "node-1");

    expect(summary).toEqual({
      nodeId: "node-1",
      nodes: [{ id: "node-1", name: "one" } as NodeDefinition],
      agents: [{
        agentId: "mason", nodeId: "node-2", projectRoot: "/work/mason",
        state: "active", messages: 2, lastSeen: seconds(90),
        workItemId: "work-2", workItemTitle: "Second work", currentTask: "Steer it",
      }],
      hiddenAgentIds: [],
    });
  });

  test("lists an agent known only by an endpoint or a message, placed by its latest endpoint", () => {
    const { agents } = summarizeAgentDirectory(source({
      endpoints: byId(
        endpoint("ep-old", "endpoint-only", { nodeId: "node-old", projectRoot: "/old", metadata: { startedAt: at(1) } }),
        endpoint("ep-new", "endpoint-only", { nodeId: "node-new", projectRoot: "/new", metadata: { startedAt: at(2) } }),
      ),
      messages: byId(message("m-1", "sender-only", at(5))),
    }), "node-1");

    expect(agents).toMatchObject([
      { agentId: "endpoint-only", nodeId: "node-new", projectRoot: "/new", state: "idle", messages: 0, lastSeen: seconds(2) },
      { agentId: "sender-only", nodeId: null, projectRoot: null, state: null, messages: 1, lastSeen: seconds(5) },
    ]);
  });

  test("hides retired, superseded, built-in and operator records, and names the hidden registrations", () => {
    const { agents, hiddenAgentIds } = summarizeAgentDirectory(source({
      agents: byId(
        agent("kept"),
        agent("retired", { metadata: { retiredFromFleet: true } }),
        agent("superseded", { metadata: { staleLocalRegistration: true } }),
        agent("scout.main.node", { definitionId: "scout" }),
        agent("operator"),
      ),
      endpoints: byId(endpoint("ep-1", "retired", { state: "active" }), endpoint("ep-2", "scout")),
      messages: byId(message("m-1", "superseded", at(1)), message("m-2", "operator", at(1)), message("m-3", "scout", at(1))),
    }), "node-1");

    expect(agents.map((row) => row.agentId)).toEqual(["kept"]);
    expect(hiddenAgentIds.sort()).toEqual(["operator", "retired", "scout.main.node", "superseded"]);
  });

  test("excludes dormant inactiveAt agents from the active agent directory", () => {
    const { agents, hiddenAgentIds } = summarizeAgentDirectory({
      nodes: {},
      agents: {
        active: { id: "active", kind: "agent", definitionId: "active", displayName: "Active", handle: "active", labels: [], metadata: {}, agentClass: "general", capabilities: [], wakePolicy: "on_demand", homeNodeId: "n1", authorityNodeId: "n1", advertiseScope: "local" },
        dormant: { id: "dormant", kind: "agent", definitionId: "dormant", displayName: "Dormant", handle: "dormant", labels: [], metadata: { inactiveAt: 1_000 }, agentClass: "general", capabilities: [], wakePolicy: "on_demand", homeNodeId: "n1", authorityNodeId: "n1", advertiseScope: "local" },
      },
      endpoints: {},
      messages: {},
      invocations: {},
      collaborationRecords: {},
    }, "n1");
    expect(agents.map((row) => row.agentId)).toEqual(["active"]);
    expect(hiddenAgentIds).toEqual(["dormant"]);
  });
});
