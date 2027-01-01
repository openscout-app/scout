import { agentDirectory, endpointDirectory, isAgentOnActiveField } from "./registry.js";
import { basename, resolve } from "node:path";

import {
  BUILT_IN_AGENT_DEFINITION_IDS,
  formatMinimalAgentIdentity,
  parseRosterAddress,
  type AgentDefinition,
  type AgentEndpoint,
  type AgentIdentityCandidate,
  type AgentRosterTag,
} from "@openscout/protocol";

export type BrokerAgentSearchState =
  | "active"
  | "working"
  | "idle"
  | "waiting"
  | "discovered"
  | "offline";

export interface BrokerAgentSearchCandidate {
  agentId: string;
  label: string;
  defaultLabel: string | null;
  displayName: string;
  handle: string | null;
  selector: string | null;
  defaultSelector: string | null;
  state: BrokerAgentSearchState;
  registrationKind: "broker" | "configured" | "discovered";
  routable: boolean;
  harness: string | null;
  model: string | null;
  workspace: string | null;
  node: string | null;
  projectRoot: string | null;
  transport: string | null;
  sessionId: string | null;
  roster?: AgentRosterTag;
}

export interface BrokerAgentSearchResult {
  query: string;
  totalMatched: number;
  candidates: BrokerAgentSearchCandidate[];
}

export interface SearchBrokerAgentsInput {
  agents: Record<string, AgentDefinition>;
  endpoints: Record<string, AgentEndpoint>;
  rosterTags?: Map<string, AgentRosterTag>;
  query?: string;
  currentDirectory?: string;
  limit?: number;
  /** Apply caller-specific eligibility before ranking and pagination. */
  eligible?: (candidate: BrokerAgentSearchCandidate) => boolean;
  /** Include dormant/inactive agents outside the runtime's active field. Defaults to false. */
  includeInactive?: boolean;
}

function normalizedStringOrNull(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function normalizeSearchValue(value: string | null | undefined): string {
  return (value ?? "").trim().replace(/^@/, "").toLowerCase();
}

function rankState(state: string): number {
  switch (state) {
    case "active":
    case "working":
      return 5;
    case "idle":
      return 4;
    case "waiting":
      return 3;
    case "discovered":
      return 2;
    default:
      return 1;
  }
}

function normalizeSearchableState(value: string | undefined): BrokerAgentSearchState {
  switch (value) {
    case "active":
    case "working":
    case "idle":
    case "waiting":
    case "discovered":
    case "offline":
      return value;
    default:
      return "offline";
  }
}

function isRoutableState(state: BrokerAgentSearchState): boolean {
  return state === "active" || state === "working" || state === "idle" || state === "waiting";
}

function isBuiltInDirectoryAgent(agent: Pick<AgentDefinition, "id" | "definitionId">): boolean {
  const definitionId = (agent.definitionId || agent.id || "").trim().toLowerCase();
  return BUILT_IN_AGENT_DEFINITION_IDS.has(definitionId);
}

function choosePreferredEndpoint(endpoints: AgentEndpoint[]): AgentEndpoint | null {
  let best: AgentEndpoint | null = null;
  let bestRank = -1;
  for (const endpoint of endpoints) {
    const rank = rankState(endpoint.state);
    if (!best || rank > bestRank) {
      best = endpoint;
      bestRank = rank;
    }
  }
  return best;
}

function scoreTextCandidate(value: string | null | undefined, query: string): number {
  const normalizedValue = normalizeSearchValue(value);
  if (!normalizedValue) return -1;
  if (normalizedValue === query) return 900;
  if (normalizedValue.startsWith(query)) return 700;
  if (normalizedValue.split(/[\s._:/-]+/).some((part) => part.startsWith(query))) return 500;
  if (normalizedValue.includes(query)) return 300;
  return -1;
}

function scoreCandidate(candidate: BrokerAgentSearchCandidate, query: string): number {
  const stateBonus = rankState(candidate.state) * 20 + (candidate.routable ? 25 : 0);
  if (!query) return stateBonus;

  const haystacks = [
    candidate.label,
    candidate.defaultLabel,
    candidate.displayName,
    candidate.handle,
    candidate.selector,
    candidate.defaultSelector,
    candidate.agentId,
    candidate.harness,
    candidate.model,
    candidate.workspace,
    candidate.node,
    candidate.projectRoot ? basename(candidate.projectRoot) : null,
  ];
  let best = -1;
  for (const value of haystacks) {
    best = Math.max(best, scoreTextCandidate(value, query));
  }
  if (best < 0) return -1;
  return best + stateBonus;
}

function scoreProjectLocality(
  candidate: BrokerAgentSearchCandidate,
  currentDirectory: string | null,
  query: string,
): number {
  if (!currentDirectory || !candidate.projectRoot) return 0;
  const normalizedCurrent = resolve(currentDirectory);
  const normalizedRoot = resolve(candidate.projectRoot);
  if (normalizedCurrent === normalizedRoot) {
    return query ? 120 : 180;
  }
  if (normalizedCurrent.startsWith(`${normalizedRoot}/`)) {
    return query ? 80 : 120;
  }
  return 0;
}

function buildIdentityCandidate(
  candidate: BrokerAgentSearchCandidate,
  definitionId: string,
): AgentIdentityCandidate {
  const aliases = [candidate.handle, candidate.defaultSelector]
    .filter((value): value is string => Boolean(value))
    .map((value) => value.replace(/^@/, ""));
  return {
    agentId: candidate.agentId,
    definitionId,
    nodeQualifier: candidate.node ?? undefined,
    workspaceQualifier: candidate.workspace ?? undefined,
    harness: candidate.harness ?? undefined,
    model: candidate.model ?? undefined,
    ...(aliases.length > 0 ? { aliases } : {}),
  };
}

function rosterAgentIdFor(
  label: string | undefined,
  tags: Map<string, AgentRosterTag> | undefined,
): string | null {
  if (!tags || tags.size === 0) return null;
  const address = parseRosterAddress(label);
  if (!address) return null;
  for (const [agentId, tag] of tags) {
    if (tag.number !== address.number) continue;
    return !address.projectCode || address.projectCode === tag.projectCode ? agentId : null;
  }
  return null;
}

/**
 * In-memory agent search over `runtime.peek()` without full-snapshot cloning
 * or multi-megabyte wire serialization.
 */
export function searchBrokerAgents(input: SearchBrokerAgentsInput): BrokerAgentSearchResult {
  const rawQuery = input.query?.trim() ?? "";
  const normalizedQuery = normalizeSearchValue(rawQuery);
  const limit = Math.max(1, Math.min(Math.floor(input.limit ?? 10) || 10, 50));
  const currentDirectory = normalizedStringOrNull(input.currentDirectory);
  const rosterTags = input.rosterTags;

  const endpointsByAgent = new Map<string, AgentEndpoint[]>();
  for (const endpoint of Object.values(endpointDirectory(input.endpoints))) {
    if (!endpoint.agentId) continue;
    const list = endpointsByAgent.get(endpoint.agentId);
    if (list) list.push(endpoint);
    else endpointsByAgent.set(endpoint.agentId, [endpoint]);
  }

  const allCandidates: Array<{ candidate: BrokerAgentSearchCandidate; definitionId: string }> = [];
  for (const agent of Object.values(agentDirectory(input.agents))) {
    if (agent.id === "operator") continue;
    if (isBuiltInDirectoryAgent(agent)) continue;
    if (!input.includeInactive && !isAgentOnActiveField(agent)) continue;

    const preferredEndpoint = choosePreferredEndpoint(endpointsByAgent.get(agent.id) ?? []);
    const state = normalizeSearchableState(preferredEndpoint?.state);
    const defaultSelector = normalizedStringOrNull(agent.defaultSelector);
    const defaultLabel = defaultSelector ? `@${defaultSelector}` : null;
    const definitionId = agent.definitionId || agent.id;

    allCandidates.push({
      definitionId,
      candidate: {
        agentId: agent.id,
        label: defaultLabel ?? `@${agent.id}`,
        defaultLabel,
        displayName: agent.displayName || agent.handle || agent.id,
        handle: normalizedStringOrNull(agent.handle),
        selector: normalizedStringOrNull(agent.selector),
        defaultSelector,
        state,
        registrationKind: "broker",
        routable: isRoutableState(state),
        harness: normalizedStringOrNull(preferredEndpoint?.harness),
        model: normalizedStringOrNull(
          typeof preferredEndpoint?.metadata?.model === "string"
            ? preferredEndpoint.metadata.model
            : typeof agent.metadata?.model === "string"
              ? agent.metadata.model
              : null,
        ),
        workspace: normalizedStringOrNull(agent.workspaceQualifier),
        node: normalizedStringOrNull(agent.nodeQualifier),
        projectRoot: normalizedStringOrNull(preferredEndpoint?.projectRoot ?? preferredEndpoint?.cwd),
        transport: normalizedStringOrNull(preferredEndpoint?.transport),
        sessionId: normalizedStringOrNull(preferredEndpoint?.sessionId),
      },
    });
  }

  const decorate = (selected: Array<{ candidate: BrokerAgentSearchCandidate; definitionId: string }>) => {
    if (selected.length === 0) return [];
    const selectedDefs = new Set(selected.map((item) => item.definitionId.toLowerCase()));
    const identityByAgentId = new Map<string, AgentIdentityCandidate>();
    const peersByDef = new Map<string, AgentIdentityCandidate[]>();
    for (const item of allCandidates) {
      const defKey = item.definitionId.toLowerCase();
      if (!selectedDefs.has(defKey)) continue;
      const identity = buildIdentityCandidate(item.candidate, item.definitionId);
      identityByAgentId.set(item.candidate.agentId, identity);
      const bucket = peersByDef.get(defKey);
      if (bucket) bucket.push(identity);
      else peersByDef.set(defKey, [identity]);
    }
    return selected.map((item) => {
      const identity = identityByAgentId.get(item.candidate.agentId)
        ?? buildIdentityCandidate(item.candidate, item.definitionId);
      const peers = peersByDef.get(item.definitionId.toLowerCase()) ?? [identity];
      const roster = rosterTags?.get(item.candidate.agentId);
      return {
        ...item.candidate,
        label: formatMinimalAgentIdentity(identity, peers),
        ...(roster ? { roster } : {}),
      };
    });
  };

  const rosterAgentId = rosterAgentIdFor(rawQuery, rosterTags);
  if (rosterAgentId) {
    const exact = allCandidates.find((item) => item.candidate.agentId === rosterAgentId);
    const decorated = exact && (!input.eligible || input.eligible(exact.candidate)) ? decorate([exact]) : [];
    return {
      query: rawQuery,
      totalMatched: decorated.length,
      candidates: decorated,
    };
  }

  const scored: Array<{
    item: { candidate: BrokerAgentSearchCandidate; definitionId: string };
    score: number;
  }> = [];
  for (const item of allCandidates) {
    if (input.eligible && !input.eligible(item.candidate)) continue;
    const base = scoreCandidate(item.candidate, normalizedQuery);
    if (normalizedQuery.length > 0 && base < 0) continue;
    const locality = scoreProjectLocality(item.candidate, currentDirectory, normalizedQuery);
    scored.push({ item, score: base + locality });
  }

  scored.sort((left, right) => {
    const scoreDelta = right.score - left.score;
    if (scoreDelta !== 0) return scoreDelta;
    const stateDelta = rankState(right.item.candidate.state) - rankState(left.item.candidate.state);
    if (stateDelta !== 0) return stateDelta;
    return left.item.candidate.displayName.localeCompare(right.item.candidate.displayName);
  });

  return {
    query: rawQuery,
    totalMatched: scored.length,
    candidates: decorate(scored.slice(0, limit).map((entry) => entry.item)),
  };
}
