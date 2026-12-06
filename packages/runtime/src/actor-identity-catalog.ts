/**
 * Provider-agnostic builder for `ActorIdentityCatalog` from Scout's live
 * runtime registry (agents, endpoints, nodes, and roster tags).
 *
 * Keeps zero knowledge of any external integration (Vercel Board, Slack, etc.).
 */

import { basename } from "node:path";
import type {
  ActorIdentityCatalog,
  ActorIdentityCatalogEntry,
  AgentDefinition,
  AgentEndpoint,
  AgentRosterTag,
  NodeDefinition,
  ScoutId,
} from "@openscout/protocol";

export interface BuildActorIdentityCatalogInput {
  agents?: Record<string, AgentDefinition & { roster?: AgentRosterTag }> | readonly (AgentDefinition & { roster?: AgentRosterTag })[];
  endpoints?: Record<string, AgentEndpoint> | readonly AgentEndpoint[];
  nodes?: Record<string, NodeDefinition> | readonly NodeDefinition[];
  rosterTags?: ReadonlyMap<string, AgentRosterTag> | Readonly<Record<string, AgentRosterTag>>;
  localNodeId?: ScoutId | null;
  operatorId?: ScoutId;
  operatorLabel?: string;
  custodianLabel?: string;
  externalNames?: Readonly<Record<string, string>>;
}

function asArray<T>(collection: Record<string, T> | readonly T[] | undefined): readonly T[] {
  if (!collection) return [];
  return Array.isArray(collection) ? collection : Object.values(collection);
}

function metadataString(metadata: Record<string, unknown> | undefined, key: string): string | undefined {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function projectFromPath(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const trimmed = value.replace(/\/+$/, "");
  if (!trimmed) return undefined;
  const base = basename(trimmed);
  return base && base !== "/" && base !== "." ? base : undefined;
}

function rosterFor(
  agentId: string,
  attached: AgentRosterTag | undefined,
  rosterTags: BuildActorIdentityCatalogInput["rosterTags"],
): AgentRosterTag | undefined {
  if (attached) return attached;
  if (!rosterTags) return undefined;
  if (rosterTags instanceof Map) return rosterTags.get(agentId);
  return (rosterTags as Record<string, AgentRosterTag>)[agentId];
}

function pickPreferredEndpoint(existing: AgentEndpoint | undefined, incoming: AgentEndpoint): AgentEndpoint {
  if (!existing) return incoming;
  const rank = (state: string | undefined) => (state === "active" ? 3 : state === "idle" ? 2 : state === "waiting" ? 1 : 0);
  return rank(incoming.state) >= rank(existing.state) ? incoming : existing;
}

/**
 * Build a provider-agnostic `ActorIdentityCatalog` from Scout's agents,
 * endpoints, nodes, and roster tags.
 */
export function buildActorIdentityCatalog(input: BuildActorIdentityCatalogInput): ActorIdentityCatalog {
  const nodeNameById = new Map<string, string>();
  for (const node of asArray(input.nodes)) {
    if (node?.id && node.name?.trim()) nodeNameById.set(node.id, node.name.trim());
  }

  const endpointByAgentId = new Map<string, AgentEndpoint>();
  const aliasesByAgentId = new Map<string, Set<string>>();
  for (const endpoint of asArray(input.endpoints)) {
    if (!endpoint?.agentId) continue;
    endpointByAgentId.set(endpoint.agentId, pickPreferredEndpoint(endpointByAgentId.get(endpoint.agentId), endpoint));
    const aliases = aliasesByAgentId.get(endpoint.agentId) ?? new Set<string>();
    if (endpoint.sessionId?.trim()) aliases.add(endpoint.sessionId.trim());
    const externalSessionId = metadataString(endpoint.metadata, "externalSessionId");
    if (externalSessionId) aliases.add(externalSessionId);
    const nativeSessionId = metadataString(endpoint.metadata, "nativeSessionId");
    if (nativeSessionId) aliases.add(nativeSessionId);
    aliasesByAgentId.set(endpoint.agentId, aliases);
  }

  const entries: ActorIdentityCatalogEntry[] = [];
  const seenAgentIds = new Set<string>();

  for (const agent of asArray(input.agents)) {
    if (!agent?.id) continue;
    seenAgentIds.add(agent.id);
    const endpoint = endpointByAgentId.get(agent.id);
    const aliases = new Set<string>(aliasesByAgentId.get(agent.id) ?? []);
    if (agent.handle?.trim()) aliases.add(agent.handle.trim());
    if (agent.definitionId?.trim()) aliases.add(agent.definitionId.trim());
    if (agent.selector?.trim()) aliases.add(agent.selector.trim());
    if (agent.defaultSelector?.trim()) aliases.add(agent.defaultSelector.trim());
    const metaSession = metadataString(agent.metadata, "sessionId") ?? metadataString(agent.metadata, "externalSessionId");
    if (metaSession) aliases.add(metaSession);
    const metaProfile = metadataString(agent.metadata, "profile");
    if (metaProfile) aliases.add(metaProfile);

    const nodeId = agent.authorityNodeId || agent.homeNodeId || endpoint?.nodeId || undefined;
    const host = (nodeId ? nodeNameById.get(nodeId) : undefined)
      ?? agent.nodeQualifier?.trim()
      ?? (nodeId ? nodeId.replace(/-openscout$/i, "") : undefined);

    const project = metadataString(agent.metadata, "project")
      ?? projectFromPath(endpoint?.projectRoot ?? endpoint?.cwd ?? metadataString(agent.metadata, "projectRoot"));

    const harness = endpoint?.harness
      ?? metadataString(endpoint?.metadata, "harness")
      ?? metadataString(agent.metadata, "harness");

    const model = metadataString(endpoint?.metadata, "model")
      ?? metadataString(agent.metadata, "model");

    const sessionId = endpoint?.sessionId?.trim() || metaSession;
    const roster = rosterFor(agent.id, agent.roster, input.rosterTags);

    entries.push({
      agentId: agent.id,
      displayName: agent.displayName,
      handle: agent.handle,
      definitionId: agent.definitionId,
      ...(sessionId ? { sessionId } : {}),
      ...(aliases.size ? { aliases: [...aliases] } : {}),
      ...(roster ? { roster } : {}),
      ...(harness ? { harness } : {}),
      ...(model ? { model } : {}),
      ...(project ? { project } : {}),
      ...(nodeId ? { nodeId } : {}),
      ...(host ? { host } : {}),
      ...(agent.ownerId ? { ownerId: agent.ownerId } : {}),
    });
  }

  // Also include endpoint-only sessions that have no AgentDefinition row yet.
  for (const [agentId, endpoint] of endpointByAgentId) {
    if (seenAgentIds.has(agentId)) continue;
    const aliases = aliasesByAgentId.get(agentId);
    const nodeId = endpoint.nodeId || undefined;
    const host = (nodeId ? nodeNameById.get(nodeId) : undefined)
      ?? (nodeId ? nodeId.replace(/-openscout$/i, "") : undefined);
    const project = projectFromPath(endpoint.projectRoot ?? endpoint.cwd);
    const roster = rosterFor(agentId, undefined, input.rosterTags);
    const model = metadataString(endpoint.metadata, "model");
    entries.push({
      agentId,
      ...(endpoint.sessionId?.trim() ? { sessionId: endpoint.sessionId.trim() } : {}),
      ...(aliases?.size ? { aliases: [...aliases] } : {}),
      ...(roster ? { roster } : {}),
      ...(endpoint.harness ? { harness: endpoint.harness } : {}),
      ...(model ? { model } : {}),
      ...(project ? { project } : {}),
      ...(nodeId ? { nodeId } : {}),
      ...(host ? { host } : {}),
    });
  }

  return {
    ...(input.operatorId ? { operatorId: input.operatorId } : {}),
    ...(input.operatorLabel ? { operatorLabel: input.operatorLabel } : {}),
    ...(input.localNodeId ? { localNodeId: input.localNodeId } : {}),
    ...(input.custodianLabel ? { custodianLabel: input.custodianLabel } : {}),
    agents: entries,
    ...(input.externalNames ? { externalNames: input.externalNames } : {}),
  };
}
