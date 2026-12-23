import { basename } from "node:path";
import {
  BUILT_IN_AGENT_DEFINITION_IDS,
  EMPTY_SESSION_TASK_LINK,
  agentRosterTag,
  epochMs,
  resolveSessionTaskLink,
  type AgentRosterListResult,
  type AgentRosterTag,
  type AgentState,
  type InvocationRequest,
  type RouteAliasBinding,
  type SessionTaskLink,
} from "@openscout/protocol";
import {
  loadResolvedRelayAgents,
  readRelayAgentOverrides,
  type ResolvedRelayAgentConfig,
} from "@openscout/runtime/setup";

import { resolveScoutMachines } from "../mesh/machine-selector.ts";
import {
  brokerReadJson,
  loadScoutBrokerContextResult,
  type ScoutBrokerContext,
  type ScoutBrokerEndpointRecord,
  type ScoutBrokerSnapshot,
} from "./transport.ts";
import { resolveScoutBrokerUrl } from "./url.ts";

const OPERATOR_ID = "operator";

export type ScoutWhoRegistrationKind = "broker" | "configured" | "discovered";

export type ScoutWhoEntry = {
  agentId: string;
  nodeId: string | null;
  nodeName: string | null;
  projectRoot: string | null;
  state: AgentState | "discovered";
  messages: number;
  lastSeen: number | null;
  registrationKind: ScoutWhoRegistrationKind;
  /** The agent's roster code (`OS-003`), when it holds a roster number. */
  roster?: AgentRosterTag;
  /** Route pointers targeting this agent; never separate roster entries. */
  aliases?: Array<Pick<RouteAliasBinding, "id" | "alias" | "revision" | "state" | "scopeProjectKey" | "scopeProjectRoot" | "scopeNodeId" | "target">>;
  /** Work item of the ask that started or last steered this agent; null without one. */
  workItemId?: string | null;
  /** That work item's title. */
  workItemTitle?: string | null;
  /** First line of that ask's task, as plain text. */
  currentTask?: string | null;
};

function normalizeUnixTimestamp(value: unknown): number | null {
  const ms = epochMs(value);
  return ms === null ? null : Math.floor(ms / 1000);
}

function maxDefined(values: Array<number | null | undefined>): number | null {
  let maxValue: number | null = null;
  for (const value of values) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      continue;
    }
    maxValue = maxValue === null ? value : Math.max(maxValue, value);
  }
  return maxValue;
}

function metadataString(
  metadata: Record<string, unknown> | undefined,
  key: string,
): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : undefined;
}

function metadataBoolean(
  metadata: Record<string, unknown> | undefined,
  key: string,
): boolean {
  return metadata?.[key] === true;
}

function isSupersededBrokerAgent(
  snapshot: ScoutBrokerSnapshot,
  agentId: string,
): boolean {
  const agent = snapshot.agents[agentId];
  if (!agent) {
    return false;
  }
  return metadataBoolean(agent.metadata, "retiredFromFleet")
    || metadataBoolean(agent.metadata, "staleLocalRegistration");
}

function isBuiltInBrokerAgent(
  snapshot: ScoutBrokerSnapshot,
  agentId: string,
): boolean {
  const agent = snapshot.agents[agentId];
  const definitionId = agent?.definitionId
    ?? metadataString(agent?.metadata, "definitionId")
    ?? agentId;
  return BUILT_IN_AGENT_DEFINITION_IDS.has(definitionId);
}

/** The latest ask to each agent, reduced to its work item and task line. */
export function scoutWhoTaskLinks(
  snapshot: Pick<ScoutBrokerSnapshot, "invocations" | "collaborationRecords">,
): Map<string, SessionTaskLink> {
  const byAgent = new Map<string, InvocationRequest[]>();
  for (const invocation of Object.values(snapshot.invocations ?? {})) {
    if (!invocation?.targetAgentId) continue;
    const entries = byAgent.get(invocation.targetAgentId) ?? [];
    entries.push(invocation);
    byAgent.set(invocation.targetAgentId, entries);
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
      (workItemId) => snapshot.collaborationRecords?.[workItemId]?.title,
    );
    if (link.workItemId || link.currentTask) links.set(agentId, link);
  }
  return links;
}

export function whoStateRank(state: AgentState | "discovered"): number {
  switch (state) {
    case "active":
      return 5;
    case "waiting":
      return 4;
    case "idle":
      return 2;
    case "offline":
      return 1;
    case "discovered":
    default:
      return 0;
  }
}

function whoEndpointActivity(
  endpoint: ScoutBrokerEndpointRecord,
): number | null {
  return maxDefined([
    normalizeUnixTimestamp(endpoint.metadata?.lastCompletedAt),
    normalizeUnixTimestamp(endpoint.metadata?.lastStartedAt),
    normalizeUnixTimestamp(endpoint.metadata?.lastFailedAt),
    normalizeUnixTimestamp(endpoint.metadata?.startedAt),
  ]);
}

export function whoEntryState(
  endpoints: ScoutBrokerEndpointRecord[],
  registrationKind: ScoutWhoRegistrationKind,
): AgentState | "discovered" {
  if (endpoints.length === 0)
    return registrationKind === "discovered" ? "discovered" : "offline";
  return endpoints.reduce<AgentState>((bestState, endpoint) => {
    const nextState = endpoint.state ?? "offline";
    return whoStateRank(nextState) > whoStateRank(bestState)
      ? nextState
      : bestState;
  }, "offline");
}

async function loadConfiguredAgentMap(): Promise<Map<string, { projectRoot: string }>> {
  try {
    const overrides = await readRelayAgentOverrides();
    return new Map(
      Object.entries(overrides)
        .filter(([agentId, record]) => {
          const defId = record.definitionId ?? agentId;
          return !BUILT_IN_AGENT_DEFINITION_IDS.has(defId);
        }),
    );
  } catch {
    return new Map();
  }
}

async function loadDiscoveredAgentMap(
  currentDirectory: string,
): Promise<Map<string, ResolvedRelayAgentConfig>> {
  try {
    const setup = await loadResolvedRelayAgents({ currentDirectory });
    return new Map(setup.discoveredAgents.map((agent) => [agent.agentId, agent]));
  } catch {
    return new Map();
  }
}

/** Roster tags by agent id; empty when the broker has no roster (older runtimes). */
export async function loadScoutRosterTags(
  baseUrl: string,
  options: { signal?: AbortSignal } = {},
): Promise<Map<string, AgentRosterTag>> {
  const roster = await brokerReadJson<AgentRosterListResult>(baseUrl, "/v1/roster", options.signal).catch((error) => {
    if (options.signal?.aborted) throw error;
    return null;
  });
  const tags = new Map<string, AgentRosterTag>();
  for (const entry of roster?.agents ?? []) {
    if (entry.goneAt) continue;
    tags.set(entry.agentId, agentRosterTag(entry));
  }
  return tags;
}

/** Directory reads must not depend on message hydration or flight backfills. */
export async function requireScoutDirectory(baseUrl = resolveScoutBrokerUrl(), signal?: AbortSignal) {
  const result = await loadScoutBrokerContextResult(baseUrl, { scope: "directory", signal });
  if (!result.ok) {
    signal?.throwIfAborted();
    throw new Error(`Scout directory read failed (${result.reason}): ${result.detail}`);
  }
  return result.context;
}

// CLI who also shows historical senders, counts and task links. Give that
// enrichment a short budget; MCP passes an already scoped directory instead.
async function loadWhoContext(baseUrl?: string, signal?: AbortSignal) {
  const budget = AbortSignal.timeout(1_000);
  const history = await loadScoutBrokerContextResult(baseUrl, {
    signal: signal ? AbortSignal.any([signal, budget]) : budget,
  });
  if (history.ok) return history.context;
  signal?.throwIfAborted();
  return requireScoutDirectory(baseUrl, signal);
}

export async function listScoutAgents(
  options: {
    currentDirectory?: string;
    machine?: string;
    brokerUrl?: string;
    broker?: ScoutBrokerContext;
    setup?: { discoveredAgents: ResolvedRelayAgentConfig[] };
    rosterTags?: Map<string, AgentRosterTag>;
    signal?: AbortSignal;
  } = {},
): Promise<ScoutWhoEntry[]> {
  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error ? options.signal.reason : new Error("Aborted");
  }
  const broker = options.broker ?? await loadWhoContext(options.brokerUrl, options.signal);
  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error ? options.signal.reason : new Error("Aborted");
  }
  const nodes = { ...broker.snapshot.nodes, [broker.node.id]: broker.node };
  const selectedNodeIds = options.machine
    ? new Set(resolveScoutMachines(Object.values(nodes), options.machine).map((node) => node.id))
    : null;
  const currentDirectory = options.currentDirectory ?? process.cwd();
  const aliasParams = new URLSearchParams({ currentDirectory });
  const [configuredAgents, discoveredAgents, aliasResult, rosterByAgent] = await Promise.all([
    loadConfiguredAgentMap(),
    options.setup
      ? Promise.resolve(new Map(options.setup.discoveredAgents.map((agent) => [agent.agentId, agent])))
      : loadDiscoveredAgentMap(currentDirectory),
    brokerReadJson<{ bindings: RouteAliasBinding[] }>(
      broker.baseUrl,
      `/v1/aliases?${aliasParams}`,
      options.signal,
    ).catch((error) => {
      if (options.signal?.aborted) throw error;
      return { bindings: [] };
    }),
    options.rosterTags
      ? Promise.resolve(options.rosterTags)
      : loadScoutRosterTags(broker.baseUrl, options.signal ? { signal: options.signal } : {}),
  ]);
  const taskLinks = scoutWhoTaskLinks(broker.snapshot);
  const aliasesByAgent = new Map<string, RouteAliasBinding[]>();
  for (const binding of aliasResult.bindings) {
    if (binding.state !== "active") continue;
    const entries = aliasesByAgent.get(binding.target.agentId) ?? [];
    entries.push(binding);
    aliasesByAgent.set(binding.target.agentId, entries);
  }
  const endpointsByAgent = new Map<string, ScoutBrokerEndpointRecord[]>();
  const messageStats = new Map<
    string,
    { messages: number; lastSeen: number | null }
  >();

  for (const endpoint of Object.values(broker.snapshot.endpoints ?? {})) {
    if (!endpoint.agentId || endpoint.agentId === OPERATOR_ID) continue;
    if (isBuiltInBrokerAgent(broker.snapshot, endpoint.agentId)) continue;
    if (isSupersededBrokerAgent(broker.snapshot, endpoint.agentId)) continue;
    const existing = endpointsByAgent.get(endpoint.agentId) ?? [];
    existing.push(endpoint);
    endpointsByAgent.set(endpoint.agentId, existing);
  }
  for (const message of Object.values(broker.snapshot.messages ?? {})) {
    if (!message.actorId || message.actorId === OPERATOR_ID) continue;
    if (isBuiltInBrokerAgent(broker.snapshot, message.actorId)) continue;
    if (isSupersededBrokerAgent(broker.snapshot, message.actorId)) continue;
    const current = messageStats.get(message.actorId) ?? {
      messages: 0,
      lastSeen: null,
    };
    current.messages += 1;
    current.lastSeen = maxDefined([
      current.lastSeen,
      normalizeUnixTimestamp(message.createdAt),
    ]);
    messageStats.set(message.actorId, current);
  }

  return [
    ...new Set([
      ...Object.keys(broker.snapshot.agents ?? {}),
      ...Array.from(endpointsByAgent.keys()),
      ...Array.from(messageStats.keys()),
      ...Array.from(configuredAgents.keys()),
      ...Array.from(discoveredAgents.keys()),
    ]),
  ]
    .filter((agentId) => agentId && agentId !== OPERATOR_ID)
    .filter((agentId) => !isBuiltInBrokerAgent(broker.snapshot, agentId))
    .filter((agentId) => !isSupersededBrokerAgent(broker.snapshot, agentId))
    .map((agentId): ScoutWhoEntry => {
      const endpoints = endpointsByAgent.get(agentId) ?? [];
      const brokerMessages = messageStats.get(agentId);
      const registrationKind: ScoutWhoRegistrationKind =
        discoveredAgents.get(agentId)?.registrationKind
        ?? (configuredAgents.has(agentId) ? "configured" : "broker");
      const state = whoEntryState(endpoints, registrationKind);
      const lastSeen = maxDefined([
        brokerMessages?.lastSeen,
        ...endpoints.map((endpoint) => whoEndpointActivity(endpoint)),
      ]);
      const messages = brokerMessages?.messages ?? 0;
      const aliases = aliasesByAgent.get(agentId);
      const agent = broker.snapshot.agents?.[agentId];
      const discovered = discoveredAgents.get(agentId);
      const endpoint = [...endpoints].sort((a, b) =>
        (whoEndpointActivity(b) ?? 0) - (whoEndpointActivity(a) ?? 0))[0];
      const nodeId = agent?.homeNodeId ?? agent?.authorityNodeId ?? endpoint?.nodeId
        ?? (discovered || configuredAgents.has(agentId) ? broker.node.id : null);
      const nodeName = nodeId ? nodes[nodeId]?.name ?? null : null;
      const projectRoot = metadataString(agent?.metadata, "projectRoot")
        ?? endpoint?.projectRoot ?? discovered?.projectRoot ?? configuredAgents.get(agentId)?.projectRoot ?? null;
      const roster = rosterByAgent.get(agentId);
      return {
        agentId, nodeId, nodeName, projectRoot, state, messages, lastSeen, registrationKind,
        ...(roster ? { roster } : {}),
        ...(aliases?.length ? { aliases } : {}),
        ...(taskLinks.get(agentId) ?? EMPTY_SESSION_TASK_LINK),
      };
    })
    .filter((entry) => !selectedNodeIds || (entry.nodeId !== null && selectedNodeIds.has(entry.nodeId)))
    .sort((lhs, rhs) => {
      const stateDelta = whoStateRank(rhs.state) - whoStateRank(lhs.state);
      if (stateDelta !== 0) return stateDelta;
      const lastSeenDelta = (rhs.lastSeen ?? -1) - (lhs.lastSeen ?? -1);
      if (lastSeenDelta !== 0) return lastSeenDelta;
      return lhs.agentId.localeCompare(rhs.agentId);
    });
}

export function defaultScoutAgentNameForPath(projectPath: string): string {
  return basename(projectPath);
}
