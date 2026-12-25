import {
  BUILT_IN_AGENT_DEFINITION_IDS,
  EMPTY_SESSION_TASK_LINK,
  agentRosterTag,
  type AgentRosterListResult,
  type AgentRosterTag,
  type AgentState,
  type RouteAliasBinding,
  type SessionTaskLink,
} from "@openscout/protocol";
import {
  loadResolvedRelayAgents,
  readRelayAgentOverrides,
  type ResolvedRelayAgentConfig,
} from "@openscout/runtime/setup";

import { resolveScoutMachines } from "../mesh/machine-selector.ts";
import { scoutBrokerPaths } from "./paths.ts";
import {
  brokerReadJson,
  loadScoutAgentHistory,
  loadScoutBrokerContextResult,
  type ScoutBrokerContext,
  type ScoutBrokerSnapshot,
} from "./transport.ts";
import { resolveScoutBrokerUrl } from "./url.ts";
import {
  SCOUT_BROKER_OPERATOR_ID as OPERATOR_ID,
  type AgentDirectorySummary,
  type ScoutWhoRegistrationKind,
  agentTaskLinks,
  summarizeAgentDirectory,
  whoEntryState,
  whoStateRank,
} from "@openscout/runtime/client";
export {
  type ScoutWhoRegistrationKind,
  defaultScoutAgentNameForPath,
  whoEntryState,
  whoStateRank,
} from "@openscout/runtime/client";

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

/** The latest ask to each agent, reduced to its work item and task line. */
export function scoutWhoTaskLinks(
  snapshot: Pick<ScoutBrokerSnapshot, "invocations" | "collaborationRecords">,
): Map<string, SessionTaskLink> {
  return agentTaskLinks({
    invocations: snapshot.invocations ?? {},
    collaborationRecords: snapshot.collaborationRecords ?? {},
  });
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
    const setup = await loadResolvedRelayAgents({ currentDirectory, includeProjectInventory: false });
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

function summarizeSnapshot(snapshot: ScoutBrokerSnapshot, node: ScoutBrokerContext["node"]): AgentDirectorySummary {
  return summarizeAgentDirectory({
    nodes: { ...snapshot.nodes, [node.id]: node },
    agents: snapshot.agents ?? {},
    endpoints: snapshot.endpoints ?? {},
    messages: snapshot.messages ?? {},
    invocations: snapshot.invocations ?? {},
    collaborationRecords: snapshot.collaborationRecords ?? {},
  }, node.id);
}

/** Senders, counts and task links are enrichment: they get this long, then the directory answers alone. */
const WHO_HISTORY_BUDGET_MS = 1_000;

// Runtimes before `/v1/agent-directory` serve the records only as Spine pages.
// Read the directory and its history side by side, so a history that misses its
// budget costs nothing the directory has already read.
async function readAgentDirectoryFromSpine(baseUrl: string, signal?: AbortSignal): Promise<AgentDirectorySummary> {
  const budget = AbortSignal.timeout(WHO_HISTORY_BUDGET_MS);
  const [context, history] = await Promise.all([
    requireScoutDirectory(baseUrl, signal),
    loadScoutAgentHistory(baseUrl, signal ? AbortSignal.any([signal, budget]) : budget),
  ]);
  signal?.throwIfAborted();
  return summarizeSnapshot({ ...context.snapshot, ...(history ?? {}) }, context.node);
}

async function readAgentDirectory(baseUrl: string, signal?: AbortSignal): Promise<AgentDirectorySummary> {
  try {
    return await brokerReadJson<AgentDirectorySummary>(baseUrl, scoutBrokerPaths.v1.agentDirectory, signal);
  } catch {
    signal?.throwIfAborted();
    // An older runtime has no such route. An unreachable one fails again here,
    // with the directory error that callers already report.
    return readAgentDirectoryFromSpine(baseUrl, signal);
  }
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
  const baseUrl = options.broker?.baseUrl ?? options.brokerUrl ?? resolveScoutBrokerUrl();
  const currentDirectory = options.currentDirectory ?? process.cwd();
  const aliasParams = new URLSearchParams({ currentDirectory });
  const [directory, configuredAgents, discoveredAgents, aliasResult, rosterByAgent] = await Promise.all([
    options.broker
      ? summarizeSnapshot(options.broker.snapshot, options.broker.node)
      : readAgentDirectory(baseUrl, options.signal),
    loadConfiguredAgentMap(),
    options.setup
      ? new Map(options.setup.discoveredAgents.map((agent) => [agent.agentId, agent]))
      : loadDiscoveredAgentMap(currentDirectory),
    brokerReadJson<{ bindings: RouteAliasBinding[] }>(
      baseUrl,
      `/v1/aliases?${aliasParams}`,
      options.signal,
    ).catch((error) => {
      if (options.signal?.aborted) throw error;
      return { bindings: [] };
    }),
    options.rosterTags ?? loadScoutRosterTags(baseUrl, options.signal ? { signal: options.signal } : {}),
  ]);
  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error ? options.signal.reason : new Error("Aborted");
  }
  const nodes = new Map(directory.nodes.map((node) => [node.id, node]));
  const selectedNodeIds = options.machine
    ? new Set(resolveScoutMachines(directory.nodes, options.machine).map((node) => node.id))
    : null;
  const aliasesByAgent = new Map<string, RouteAliasBinding[]>();
  for (const binding of aliasResult.bindings) {
    if (binding.state !== "active") continue;
    const entries = aliasesByAgent.get(binding.target.agentId) ?? [];
    entries.push(binding);
    aliasesByAgent.set(binding.target.agentId, entries);
  }

  const rows = new Map(directory.agents.map((row) => [row.agentId, row]));
  const hidden = new Set(directory.hiddenAgentIds);
  for (const agentId of [...configuredAgents.keys(), ...discoveredAgents.keys()]) {
    if (!agentId || rows.has(agentId) || hidden.has(agentId)) continue;
    if (agentId === OPERATOR_ID || BUILT_IN_AGENT_DEFINITION_IDS.has(agentId)) continue;
    rows.set(agentId, {
      agentId, nodeId: null, projectRoot: null, state: null, messages: 0, lastSeen: null,
      ...EMPTY_SESSION_TASK_LINK,
    });
  }

  return [...rows.values()]
    .map((row): ScoutWhoEntry => {
      const { agentId } = row;
      const discovered = discoveredAgents.get(agentId);
      const configured = configuredAgents.get(agentId);
      const registrationKind: ScoutWhoRegistrationKind = discovered?.registrationKind
        ?? (configured ? "configured" : "broker");
      const nodeId = row.nodeId ?? (discovered || configured ? directory.nodeId : null);
      const roster = rosterByAgent.get(agentId);
      const aliases = aliasesByAgent.get(agentId);
      return {
        agentId,
        nodeId,
        nodeName: nodeId ? nodes.get(nodeId)?.name ?? null : null,
        projectRoot: row.projectRoot ?? discovered?.projectRoot ?? configured?.projectRoot ?? null,
        state: row.state ?? whoEntryState([], registrationKind),
        messages: row.messages,
        lastSeen: row.lastSeen,
        registrationKind,
        ...(roster ? { roster } : {}),
        ...(aliases?.length ? { aliases } : {}),
        workItemId: row.workItemId,
        workItemTitle: row.workItemTitle,
        currentTask: row.currentTask,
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
