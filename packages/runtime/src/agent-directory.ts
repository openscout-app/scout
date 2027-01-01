import {
  BUILT_IN_AGENT_DEFINITION_IDS,
  EMPTY_SESSION_TASK_LINK,
  resolveSessionTaskLink,
  type AgentDefinition,
  type AgentEndpoint,
  type AgentState,
  type InvocationRequest,
  type MessageRecord,
  type NodeDefinition,
  type SessionTaskLink,
} from "@openscout/protocol";

import {
  SCOUT_BROKER_OPERATOR_ID,
  brokerMetadataString,
  normalizeUnixTimestamp,
  whoEndpointActivity,
  whoEntryState,
  whoStateRank,
} from "./broker-client-records.js";

/** What the runtime knows about one agent, reduced to a directory row. */
export type AgentDirectoryRow = SessionTaskLink & {
  agentId: string;
  /** Null when neither the agent nor an endpoint names a machine. */
  nodeId: string | null;
  projectRoot: string | null;
  /** The best state of the agent's endpoints; null without an endpoint. */
  state: AgentState | null;
  /** Messages the agent sent, and its last message or endpoint activity in unix seconds. */
  messages: number;
  lastSeen: number | null;
};

export type AgentDirectorySummary = {
  nodeId: string;
  nodes: NodeDefinition[];
  agents: AgentDirectoryRow[];
  /** Registrations a directory must not show, even when a local project has the same id. */
  hiddenAgentIds: string[];
};

export type AgentDirectorySource = {
  nodes: Readonly<Record<string, NodeDefinition>>;
  agents: Readonly<Record<string, AgentDefinition>>;
  endpoints: Readonly<Record<string, AgentEndpoint>>;
  messages: Readonly<Record<string, Pick<MessageRecord, "actorId" | "createdAt">>>;
  invocations: Readonly<Record<string, Pick<
    InvocationRequest,
    "targetAgentId" | "task" | "collaborationRecordId" | "action" | "createdAt"
  >>>;
  collaborationRecords: Readonly<Record<string, { title?: string }>>;
};

function later(left: number | null, right: number | null): number | null {
  if (left === null) return right;
  return right === null ? left : Math.max(left, right);
}

type EndpointSummary = {
  state: AgentState;
  lastSeen: number | null;
  /** The endpoint with the latest activity places an agent that names no machine or project. */
  latest: AgentEndpoint;
  latestActivity: number;
};

/** The latest ask to each agent, reduced to its work item and task line. */
export function agentTaskLinks(
  source: Pick<AgentDirectorySource, "invocations" | "collaborationRecords">,
): Map<string, SessionTaskLink> {
  const byAgent = new Map<string, Array<AgentDirectorySource["invocations"][string]>>();
  for (const invocation of Object.values(source.invocations)) {
    if (!invocation?.targetAgentId) continue;
    const entries = byAgent.get(invocation.targetAgentId);
    if (entries) entries.push(invocation);
    else byAgent.set(invocation.targetAgentId, [invocation]);
  }
  const links = new Map<string, SessionTaskLink>();
  for (const [agentId, invocations] of byAgent) {
    const link = resolveSessionTaskLink(
      invocations.map((invocation) => ({
        task: invocation.task,
        collaborationRecordId: invocation.collaborationRecordId,
        action: invocation.action,
        createdAt: normalizeUnixTimestamp(invocation.createdAt),
      })),
      (workItemId) => source.collaborationRecords[workItemId]?.title,
    );
    if (link.workItemId || link.currentTask) links.set(agentId, link);
  }
  return links;
}

/**
 * Reduces registry records to one row per agent, in one pass over each
 * collection. The runtime serves it at `/v1/agent-directory`, and a client
 * that already holds the records calls it directly, so both read alike.
 */
export function summarizeAgentDirectory(
  source: AgentDirectorySource,
  nodeId: string,
  directory: Readonly<Record<string, Pick<AgentDefinition, "definitionId" | "metadata" | "homeNodeId" | "authorityNodeId">>> = source.agents,
  endpoints: Iterable<AgentEndpoint> = Object.values(source.endpoints),
): AgentDirectorySummary {
  const hidden = new Set<string>();
  for (const [agentId, agent] of Object.entries(directory)) {
    const definitionId = agent.definitionId ?? brokerMetadataString(agent.metadata, "definitionId") ?? agentId;
    if (
      agentId === SCOUT_BROKER_OPERATOR_ID
      || BUILT_IN_AGENT_DEFINITION_IDS.has(definitionId)
      || agent.metadata?.retiredFromFleet === true
      || agent.metadata?.staleLocalRegistration === true
      || typeof agent.metadata?.inactiveAt === "number"
      || typeof agent.metadata?.archivedAt === "number"
    ) hidden.add(agentId);
  }
  const listed = (agentId: string | undefined): agentId is string => Boolean(agentId)
    && agentId !== SCOUT_BROKER_OPERATOR_ID
    && !hidden.has(agentId!)
    && (Object.hasOwn(source.agents, agentId!) || !BUILT_IN_AGENT_DEFINITION_IDS.has(agentId!));

  const endpointsByAgent = new Map<string, EndpointSummary>();
  for (const endpoint of endpoints) {
    if (!listed(endpoint.agentId)) continue;
    const state = whoEntryState([endpoint], "broker") as AgentState;
    const activity = whoEndpointActivity(endpoint);
    const current = endpointsByAgent.get(endpoint.agentId);
    if (!current) {
      endpointsByAgent.set(endpoint.agentId, {
        state, lastSeen: activity, latest: endpoint, latestActivity: activity ?? 0,
      });
      continue;
    }
    if (whoStateRank(state) > whoStateRank(current.state)) current.state = state;
    current.lastSeen = later(current.lastSeen, activity);
    if ((activity ?? 0) > current.latestActivity) {
      current.latest = endpoint;
      current.latestActivity = activity ?? 0;
    }
  }

  const messagesByAgent = new Map<string, { messages: number; lastSeen: number | null }>();
  for (const message of Object.values(source.messages)) {
    const sentAt = normalizeUnixTimestamp(message.createdAt);
    const current = messagesByAgent.get(message.actorId);
    if (current) {
      current.messages += 1;
      current.lastSeen = later(current.lastSeen, sentAt);
    } else if (listed(message.actorId)) {
      messagesByAgent.set(message.actorId, { messages: 1, lastSeen: sentAt });
    }
  }

  const taskLinks = agentTaskLinks(source);
  const agents: AgentDirectoryRow[] = [];
  for (const agentId of new Set([
    ...Object.keys(source.agents),
    ...endpointsByAgent.keys(),
    ...messagesByAgent.keys(),
  ])) {
    if (!listed(agentId)) continue;
    const agent = directory[agentId];
    const endpoint = endpointsByAgent.get(agentId);
    const sent = messagesByAgent.get(agentId);
    agents.push({
      agentId,
      nodeId: agent?.homeNodeId ?? agent?.authorityNodeId ?? endpoint?.latest.nodeId ?? null,
      projectRoot: brokerMetadataString(agent?.metadata, "projectRoot") ?? endpoint?.latest.projectRoot ?? null,
      state: endpoint?.state ?? null,
      messages: sent?.messages ?? 0,
      lastSeen: later(sent?.lastSeen ?? null, endpoint?.lastSeen ?? null),
      ...(taskLinks.get(agentId) ?? EMPTY_SESSION_TASK_LINK),
    });
  }

  return {
    nodeId,
    nodes: Object.values(source.nodes),
    agents,
    hiddenAgentIds: [...hidden],
  };
}
