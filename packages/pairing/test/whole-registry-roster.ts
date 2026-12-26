/**
 * The mobile roster as it was built before the roster read: every rule applied
 * per agent over a whole registry snapshot. It is the reference the bounded
 * read is held to, so keep it independent of the code in `mobile/service.ts`.
 */
import {
  channelNaturalKeyFromMetadata, directChannelNaturalKey, epochMs,
  type AgentDefinition, type AgentEndpoint, type FlightRecord,
} from "@openscout/protocol";
import type { ScoutBrokerSnapshot } from "../src/core/broker/service.ts";
import type { AgentAttentionEntry } from "../src/core/attention/agent-attention.ts";
import { readMobileRepositoryRoot, type ScoutMobileAgentSummary } from "../src/core/mobile/service.ts";

const flagged = (record: { metadata?: Record<string, unknown> }) =>
  record.metadata?.retiredFromFleet === true || record.metadata?.staleLocalRegistration === true;
const latest = (values: (number | null | undefined)[]) => {
  const times = values.filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  return times.length ? Math.max(...times) : null;
};
const endpointAt = (endpoint: AgentEndpoint) => latest(
  ["lastSeenAt", "lastEnsuredAt", "lastStartedAt", "lastCompletedAt", "lastFailedAt", "startedAt"].map((key) => epochMs(endpoint.metadata?.[key])));
const stateRank = (state: string) => ({ active: 0, idle: 1, waiting: 2, offline: 4 })[state] ?? 3;

function conversationFor(snapshot: ScoutBrokerSnapshot, agentId: string): string | null {
  if (snapshot.conversations[agentId]) return agentId;
  const conversations = Object.values(snapshot.conversations);
  const key = directChannelNaturalKey(["operator", agentId]);
  const direct = conversations.find((conversation) => channelNaturalKeyFromMetadata(conversation.metadata) === key);
  if (direct) return direct.id;
  const movedAt = (id: string) => Object.values(snapshot.messages).reduce((at, message) =>
    message.conversationId === id ? Math.max(at, epochMs(message.createdAt) ?? 0) : at, 0);
  return conversations.filter((conversation) => conversation.kind !== "channel" && conversation.participantIds?.includes(agentId))
    .map((conversation) => ({ id: conversation.id, at: movedAt(conversation.id) }))
    .sort((a, b) => b.at - a.at)[0]?.id ?? null;
}

async function row(snapshot: ScoutBrokerSnapshot, agent: AgentDefinition, attention: ReadonlyMap<string, AgentAttentionEntry>): Promise<ScoutMobileAgentSummary> {
  const endpoints = Object.values(snapshot.endpoints).filter((endpoint) => endpoint.agentId === agent.id && !flagged(endpoint))
    .sort((a, b) => Number(b.preferred === true) - Number(a.preferred === true) || stateRank(a.state) - stateRank(b.state)
      || (endpointAt(b) ?? 0) - (endpointAt(a) ?? 0) || a.id.localeCompare(b.id));
  const endpoint = endpoints[0];
  const flights = Object.values(snapshot.flights as Record<string, FlightRecord>).filter((flight) => flight.targetAgentId === agent.id);
  const state = flights.some((flight) => ["running", "waiting", "queued", "waking"].includes(flight.state)) ? "working"
    : endpoints.some((candidate) => candidate.state !== "offline") || agent.wakePolicy !== "manual" ? "available" : "offline";
  const workspaceRoot = endpoint?.projectRoot ?? endpoint?.cwd ?? null;
  const harnessSessionId = endpoint?.metadata?.externalSessionId;
  const entry = attention.get(agent.id);
  return {
    id: agent.id, title: agent.displayName, selector: agent.selector ?? null, defaultSelector: agent.defaultSelector ?? null,
    workspaceRoot, repositoryRoot: workspaceRoot ? await readMobileRepositoryRoot(workspaceRoot) : null,
    harness: endpoint?.harness ?? null, transport: endpoint?.transport ?? null, state,
    statusLabel: { working: "Working", available: "Available", offline: "Offline" }[state],
    sessionId: endpoint?.sessionId ?? null,
    harnessSessionId: typeof harnessSessionId === "string" && harnessSessionId.trim() ? harnessSessionId.trim() : null,
    conversationId: conversationFor(snapshot, agent.id),
    lastActiveAt: latest([
      ...Object.values(snapshot.messages).filter((message) => message.actorId === agent.id).map((message) => epochMs(message.createdAt)),
      ...endpoints.map(endpointAt),
      ...flights.flatMap((flight) => [epochMs(flight.completedAt), epochMs(flight.startedAt)]),
    ]),
    needsAttention: Boolean(entry), pendingAsk: entry?.ask ?? null,
    ...(entry?.permissionRequestId ? { pendingAskDetail: { kind: "permission" as const, permissionRequestId: entry.permissionRequestId } } : {}),
  };
}

export async function wholeRegistryRoster(
  snapshot: ScoutBrokerSnapshot,
  attention: ReadonlyMap<string, AgentAttentionEntry> = new Map(),
): Promise<ScoutMobileAgentSummary[]> {
  const visible = Object.values(snapshot.agents).filter((agent) => {
    if (flagged(agent)) return false;
    const endpoints = Object.values(snapshot.endpoints).filter((endpoint) => endpoint.agentId === agent.id);
    return !endpoints.length || endpoints.some((endpoint) => !flagged(endpoint));
  });
  return (await Promise.all(visible.map((agent) => row(snapshot, agent, attention))))
    .sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0) || a.title.localeCompare(b.title));
}
