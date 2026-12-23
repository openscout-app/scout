import {
  LOCAL_AGENT_HARNESS_VALUES,
  type SearchableAgentState,
  type SearchRegistrationKind,
  normalizeSearchableAgentState,
  type ScoutMcpAgentCandidate,
  type ScoutMcpResolveResult,
  type InternalAgentDirectoryEntry,
  type ScoutMcpDependencies,
  startSuggestionSchema,
} from "./schemas.ts";
import {
  parseRosterAddress,
  type AgentRosterTag,
  BUILT_IN_AGENT_DEFINITION_IDS,
  diagnoseAgentIdentity,
  formatMinimalAgentIdentity,
  parseAgentIdentity,
  type AgentIdentityCandidate,
  type AgentState,
} from "@openscout/protocol";
import { requestScoutBrokerJson, ScoutBrokerHttpError } from "@openscout/runtime/client";
import {
  requireScoutDirectory,
  listScoutAgents,
  loadScoutRosterTags,
  type ScoutWhoEntry,
} from "../lib/core/broker/directory.ts";
import { resolveScoutBrokerUrl } from "../lib/core/broker/url.ts";
import { basename, resolve } from "node:path";
import { findNearestProjectRoot, loadResolvedRelayAgents } from "@openscout/runtime/setup";
import * as z from "zod/v4";

export function normalizeSearchValue(value: string | null | undefined): string {
  return value?.trim().toLowerCase().replace(/^@+/, "") ?? "";
}

export type ScoutMcpStartSuggestion = z.infer<typeof startSuggestionSchema>;

export function parseStartTargetLabel(
  targetLabel: string | null | undefined,
): {
  agentName: string | null;
  harness: (typeof LOCAL_AGENT_HARNESS_VALUES)[number] | null;
  model: string | null;
} {
  const rawLabel = targetLabel?.trim();
  if (!rawLabel) {
    return { agentName: null, harness: null, model: null };
  }

  const label = rawLabel.replace(/^@+/, "");
  const harnessMatch = label.match(/(?:#|harness:)(claude|codex|cursor|antigravity|devin|grok|kimi|opencode|pi)\b/i);
  const shorthandModelMatch = label.match(/\?([^#\s.]+)/);
  const qualifiedModelMatch = label.match(/(?:^|\.)model:([^#?\s.]+)/i);
  const base = label
    .split("?")[0]
    ?.split("#")[0]
    ?.replace(/\.harness:.*/i, "")
    ?? "";
  const agentName = base.split(".")[0]?.trim() || null;
  const harnessValue = harnessMatch?.[1]?.toLowerCase();
  const harness = LOCAL_AGENT_HARNESS_VALUES.find((value) => value === harnessValue) ?? null;
  const model =
    shorthandModelMatch?.[1]?.trim()
    || qualifiedModelMatch?.[1]?.trim()
    || null;

  return { agentName, harness, model };
}

export async function buildStartSuggestionForTarget(
  targetLabel: string | null | undefined,
  currentDirectory: string,
): Promise<ScoutMcpStartSuggestion | null> {
  const trimmedLabel = targetLabel?.trim();
  if (!trimmedLabel) {
    return null;
  }
  const parsed = parseStartTargetLabel(trimmedLabel);
  const projectPath =
    await findNearestProjectRoot(currentDirectory) ?? currentDirectory;
  return {
    tool: "agent_start",
    targetLabel: trimmedLabel,
    agentName: parsed.agentName,
    harness: parsed.harness,
    model: parsed.model,
    projectPath,
    currentDirectory,
  };
}

export function normalizeModelConstraint(value: string | null | undefined): string {
  return value?.toLowerCase().replace(/[^a-z0-9]+/g, "") ?? "";
}

export function candidateMatchesStartConstraints(
  candidate: ScoutMcpAgentCandidate,
  parsed: ReturnType<typeof parseStartTargetLabel>,
): boolean {
  if (parsed.harness && candidate.harness !== parsed.harness) {
    return false;
  }
  if (parsed.model) {
    const requested = normalizeModelConstraint(parsed.model);
    const candidateModel = normalizeModelConstraint(candidate.model);
    if (!candidateModel || (
      candidateModel !== requested && !candidateModel.includes(requested)
    )) {
      return false;
    }
  }
  return true;
}

export async function diagnosePreciseTargetLabel(input: {
  deps: Pick<ScoutMcpDependencies, "resolveAgent">;
  targetLabel: string | null | undefined;
  currentDirectory: string;
}): Promise<{
  blocked: boolean;
  startSuggestion: ScoutMcpStartSuggestion | null;
  diagnostic: Record<string, unknown> | null;
}> {
  const label = input.targetLabel?.trim();
  if (!label) {
    return { blocked: false, startSuggestion: null, diagnostic: null };
  }
  const parsed = parseStartTargetLabel(label);
  if (!parsed.harness && !parsed.model) {
    return { blocked: false, startSuggestion: null, diagnostic: null };
  }

  const resolution = await input.deps.resolveAgent({
    label,
    currentDirectory: input.currentDirectory,
  });
  const matchingCandidates = [
    resolution.candidate,
    ...resolution.candidates,
  ].filter((candidate): candidate is ScoutMcpAgentCandidate => {
    if (!candidate) return false;
    return candidateMatchesStartConstraints(candidate, parsed);
  });
  if (matchingCandidates.length === 1) {
    return { blocked: false, startSuggestion: null, diagnostic: null };
  }

  return {
    blocked: true,
    startSuggestion: await buildStartSuggestionForTarget(
      label,
      input.currentDirectory,
    ),
    diagnostic: {
      kind: resolution.kind === "resolved"
        ? "target_constraint_mismatch"
        : resolution.kind === "ambiguous"
          ? "target_constraint_ambiguous"
          : "target_unresolved",
      label,
      requested: {
        agentName: parsed.agentName,
        harness: parsed.harness,
        model: parsed.model,
      },
      resolvedCandidate: resolution.candidate
        ? {
            agentId: resolution.candidate.agentId,
            harness: resolution.candidate.harness,
            model: resolution.candidate.model,
          }
        : null,
      matchingCandidateIds: matchingCandidates.map((candidate) => candidate.agentId),
    },
  };
}

export function renderStartSuggestionText(
  startSuggestion: ScoutMcpStartSuggestion | null | undefined,
): string {
  if (!startSuggestion) {
    return "";
  }
  const args = [
    startSuggestion.agentName
      ? `agentName="${startSuggestion.agentName}"`
      : null,
    startSuggestion.harness ? `harness="${startSuggestion.harness}"` : null,
    startSuggestion.model ? `model="${startSuggestion.model}"` : null,
    `projectPath="${startSuggestion.projectPath}"`,
  ].filter(Boolean);
  return ` If this should be a new session, call agent_start with ${args.join(", ")} and then retry using the returned exactTargetAgentId.`;
}

export function renderExactTargetNoStartSuggestionText(
  targetDiagnostic: Record<string, unknown> | null | undefined,
): string {
  const diagnosticKind = typeof targetDiagnostic?.kind === "string"
    ? targetDiagnostic.kind
    : "";
  if (
    diagnosticKind !== "exact_target_id_unresolved" &&
    diagnosticKind !== "exact_target_ids_unresolved"
  ) {
    return "";
  }
  return " Exact targetAgentId paths cannot infer agent_start arguments; use agent_search to pick an existing agent, or call agent_start with a targetLabel/agentName/harness/model and retry with the returned exactTargetAgentId.";
}

export function renderUnroutedTargetSummary(input: {
  kind: "Message" | "Ask";
  target: string;
  targetDiagnostic?: Record<string, unknown> | null;
  startSuggestion?: ScoutMcpStartSuggestion | null;
}): string {
  const diagnosticKind = typeof input.targetDiagnostic?.kind === "string"
    ? input.targetDiagnostic.kind
    : "";
  if (diagnosticKind === "target_constraint_mismatch") {
    return `${input.kind} was not sent; target constraints did not match any resolved agent: ${input.target}.${renderStartSuggestionText(input.startSuggestion)}`;
  }
  if (diagnosticKind === "target_constraint_ambiguous") {
    return `${input.kind} was not sent; target constraints matched multiple agents: ${input.target}.${renderStartSuggestionText(input.startSuggestion)}`;
  }
  return `${input.kind} was not sent; unresolved target: ${input.target}.${renderStartSuggestionText(input.startSuggestion)}${renderExactTargetNoStartSuggestionText(input.targetDiagnostic)}`;
}

export function buildExactTargetIdsDiagnostic(
  targetAgentIds: string[],
): Record<string, unknown> | null {
  const unresolvedTargetIds = [
    ...new Set(targetAgentIds.map((value) => value.trim()).filter(Boolean)),
  ];
  if (unresolvedTargetIds.length === 0) {
    return null;
  }
  return {
    kind: unresolvedTargetIds.length === 1
      ? "exact_target_id_unresolved"
      : "exact_target_ids_unresolved",
    unresolvedTargetIds,
    startSuggestionAvailable: false,
    detail:
      "Exact targetAgentId routing does not include enough label information to infer safe agent_start arguments.",
  };
}

export function isCanonicalOpenScoutProjectRoot(
  projectRoot: string | null | undefined,
): boolean {
  if (!projectRoot) {
    return false;
  }
  return normalizeSearchValue(basename(resolve(projectRoot))) === "openscout";
}

export function isSameProjectRoot(
  left: string | null | undefined,
  right: string | null | undefined,
): boolean {
  if (!left || !right) {
    return false;
  }
  return resolve(left) === resolve(right);
}

export function matchesObviousProjectLocalAlias(
  value: string | null | undefined,
  query: string,
): boolean {
  const normalized = normalizeSearchValue(value);
  if (!normalized || !query) {
    return false;
  }
  return normalized === query
    || normalized.startsWith(`${query}-`)
    || normalized.startsWith(`${query}.`)
    || normalized.startsWith(`${query}_`)
    || normalized.startsWith(`${query} `);
}

export function scoreProjectLocalCandidate(
  candidate: ScoutMcpAgentCandidate,
  currentProjectRoot: string,
  query: string,
): number {
  if (!isSameProjectRoot(candidate.projectRoot, currentProjectRoot)) {
    return -1;
  }

  const values = [
    candidate.defaultLabel,
    candidate.label,
    candidate.handle,
    candidate.selector,
    candidate.defaultSelector,
    candidate.displayName,
    candidate.agentId,
  ];
  const matches = values.filter((value) =>
    matchesObviousProjectLocalAlias(value, query),
  );
  if (matches.length === 0) {
    return -1;
  }

  return 1000 + rankState(candidate.state) * 20 + (candidate.routable ? 50 : 0);
}

export async function findPreferredProjectLocalCandidate(
  candidates: ScoutMcpAgentCandidate[],
  rawLabel: string,
  currentDirectory: string,
): Promise<ScoutMcpAgentCandidate | null> {
  const query = normalizeSearchValue(rawLabel);
  if (!query) {
    return null;
  }

  const currentProjectRoot =
    await findNearestProjectRoot(currentDirectory) ?? currentDirectory;
  const scored = candidates
    .map((candidate) => ({
      candidate,
      score: scoreProjectLocalCandidate(candidate, currentProjectRoot, query),
    }))
    .filter((entry) => entry.score >= 0)
    .sort((left, right) => {
      const scoreDelta = right.score - left.score;
      if (scoreDelta !== 0) return scoreDelta;
      return left.candidate.agentId.localeCompare(right.candidate.agentId);
    });

  if (scored.length === 0) {
    return null;
  }
  if (scored.length > 1 && scored[0]?.score === scored[1]?.score) {
    return null;
  }
  return scored[0]?.candidate ?? null;
}

export function normalizedStringOrNull(
  value: string | null | undefined,
): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

export function metadataStringValue(
  metadata: Record<string, unknown> | undefined,
  key: string,
): string | null {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim().length > 0
    ? value.trim()
    : null;
}

export function isBuiltInDirectoryAgent(agent: {
  id: string;
  definitionId?: string;
  metadata?: Record<string, unknown>;
}): boolean {
  const definitionId =
    agent.definitionId
    || metadataStringValue(agent.metadata, "definitionId")
    || agent.id;
  return BUILT_IN_AGENT_DEFINITION_IDS.has(definitionId);
}

export function rankState(state: SearchableAgentState): number {
  switch (state) {
    case "active":
      return 5;
    case "waiting":
      return 4;
    case "idle":
      return 3;
    case "offline":
      return 2;
    case "discovered":
    default:
      return 1;
  }
}

export function isRoutableState(state: SearchableAgentState): boolean {
  return state === "active" || state === "waiting" || state === "idle";
}

export function preferredWhoEntry(
  entry: ScoutWhoEntry | undefined,
  fallback: SearchableAgentState,
): { state: SearchableAgentState; registrationKind: SearchRegistrationKind } {
  const state = normalizeSearchableAgentState(entry?.state, fallback);
  if (!entry) {
    return {
      state,
      registrationKind: fallback === "discovered" ? "discovered" : "configured",
    };
  }

  return {
    state,
    registrationKind: entry.registrationKind,
  };
}

export function choosePreferredEndpoint(
  endpoints: Array<{
    state?: AgentState;
    harness?: string;
    transport?: string;
    projectRoot?: string;
    cwd?: string;
    sessionId?: string;
    metadata?: Record<string, unknown>;
  }>,
) {
  const orderedStates: AgentState[] = ["active", "waiting", "idle", "offline"];
  for (const state of orderedStates) {
    const match = endpoints.find((endpoint) => endpoint.state === state);
    if (match) {
      return match;
    }
  }
  return endpoints[0] ?? null;
}

export function buildIdentityCandidate(
  entry: InternalAgentDirectoryEntry,
): AgentIdentityCandidate {
  const aliases = [entry.selector, entry.defaultSelector, entry.handle].filter(
    (value): value is string => Boolean(value && value.trim().length > 0),
  );
  if (
    normalizeSearchValue(entry.definitionId) === "openscout"
    || normalizeSearchValue(entry.handle) === "openscout"
    || normalizeSearchValue(entry.defaultSelector) === "openscout"
  ) {
    aliases.push("@scout");
  }

  return {
    agentId: entry.agentId,
    definitionId: entry.definitionId,
    ...(entry.workspace ? { workspaceQualifier: entry.workspace } : {}),
    ...(entry.node ? { nodeQualifier: entry.node } : {}),
    ...(entry.harness ? { harness: entry.harness } : {}),
    ...(entry.model ? { model: entry.model } : {}),
    aliases,
  };
}

export interface AgentCandidateDirectory {
  candidates: ScoutMcpAgentCandidate[];
  identityCandidates: AgentIdentityCandidate[];
  identityByCandidate: Map<ScoutMcpAgentCandidate, AgentIdentityCandidate>;
}

// Minimally-disambiguated display labels cost O(directory size) per candidate
// to compute, and broker snapshots can carry thousands of directory entries —
// eagerly labeling every candidate once took minutes of CPU and starved the
// mesh bridge's event loop. Candidates therefore start with a cheap label and
// tool calls decorate only the candidates they actually return.
export function buildAgentCandidateDirectory(
  entries: InternalAgentDirectoryEntry[],
): AgentCandidateDirectory {
  const identityCandidates = entries.map((entry) => buildIdentityCandidate(entry));
  const identityByCandidate = new Map<ScoutMcpAgentCandidate, AgentIdentityCandidate>();
  const candidates = entries.map((entry, index) => {
    const defaultLabel = entry.defaultSelector
      ? `@${entry.defaultSelector}`
      : null;
    const candidate: ScoutMcpAgentCandidate = {
      agentId: entry.agentId,
      label: defaultLabel ?? `@${entry.agentId}`,
      defaultLabel,
      displayName: entry.displayName,
      handle: entry.handle,
      selector: entry.selector,
      defaultSelector: entry.defaultSelector,
      state: entry.state,
      registrationKind: entry.registrationKind,
      routable: entry.routable,
      harness: entry.harness,
      model: entry.model,
      workspace: entry.workspace,
      node: entry.node,
      projectRoot: entry.projectRoot,
      transport: entry.transport,
      sessionId: entry.sessionId,
    };
    identityByCandidate.set(candidate, identityCandidates[index]);
    return candidate;
  });
  return { candidates, identityCandidates, identityByCandidate };
}

export function withMinimalLabel(
  candidate: ScoutMcpAgentCandidate,
  directory: AgentCandidateDirectory,
): ScoutMcpAgentCandidate {
  const identity = directory.identityByCandidate.get(candidate);
  if (!identity) return candidate;
  return {
    ...candidate,
    label: formatMinimalAgentIdentity(identity, directory.identityCandidates),
  };
}

export const MAX_DECORATED_CANDIDATES = 50;

export function withMinimalLabels(
  candidates: ScoutMcpAgentCandidate[],
  directory: AgentCandidateDirectory,
): ScoutMcpAgentCandidate[] {
  return candidates.map((candidate, index) =>
    index < MAX_DECORATED_CANDIDATES ? withMinimalLabel(candidate, directory) : candidate,
  );
}

export function isOpenScoutNamedCandidate(
  candidate: ScoutMcpAgentCandidate,
): boolean {
  const agentIdHead = normalizeSearchValue(candidate.agentId).split(".")[0] ?? "";
  return [
    candidate.handle,
    candidate.defaultSelector,
    candidate.defaultLabel,
    agentIdHead,
  ].some((value) => normalizeSearchValue(value) === "openscout");
}

export function findPreferredStableScoutCandidate(
  candidates: ScoutMcpAgentCandidate[],
): ScoutMcpAgentCandidate | null {
  const scored = candidates
    .filter((candidate) => (
      isCanonicalOpenScoutProjectRoot(candidate.projectRoot)
      && isOpenScoutNamedCandidate(candidate)
    ))
    .map((candidate) => ({
      candidate,
      score: rankState(candidate.state) * 20 + (candidate.routable ? 50 : 0),
    }))
    .sort((left, right) => {
      const scoreDelta = right.score - left.score;
      if (scoreDelta !== 0) return scoreDelta;
      return left.candidate.agentId.localeCompare(right.candidate.agentId);
    });

  if (scored.length === 0) {
    return null;
  }
  if (scored.length > 1 && scored[0]?.score === scored[1]?.score) {
    return null;
  }
  return scored[0]?.candidate ?? null;
}

export function scoreTextCandidate(
  value: string | null | undefined,
  query: string,
): number {
  const normalizedValue = normalizeSearchValue(value);
  if (!normalizedValue) return -1;

  if (normalizedValue === query) return 900;
  if (normalizedValue.startsWith(query)) return 700;
  if (
    normalizedValue.split(/[\s._:/-]+/).some((part) => part.startsWith(query))
  )
    return 500;
  if (normalizedValue.includes(query)) return 300;
  return -1;
}

export function scoreAgentCandidate(
  candidate: ScoutMcpAgentCandidate,
  query: string,
): number {
  const stateBonus =
    rankState(candidate.state) * 20 + (candidate.routable ? 25 : 0);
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
  if (
    (query === "scout" || query === "openscout")
    && isCanonicalOpenScoutProjectRoot(candidate.projectRoot)
  ) {
    best = Math.max(best, 900);
  }
  if (best < 0) return -1;
  return best + stateBonus;
}

export function exactCandidateMatches(
  candidate: ScoutMcpAgentCandidate,
  query: string,
): boolean {
  const normalizedQuery = normalizeSearchValue(query);
  if (!normalizedQuery) return false;

  return [
    candidate.agentId,
    candidate.label,
    candidate.defaultLabel,
    candidate.handle,
    candidate.selector,
    candidate.defaultSelector,
    candidate.model,
  ].some((value) => normalizeSearchValue(value) === normalizedQuery);
}

export type TtlCacheEntry<T> = { expiresAt: number; promise: Promise<T> };
export const relaySetupCache = new Map<string, TtlCacheEntry<Awaited<ReturnType<typeof loadResolvedRelayAgents>>>>();
export const brokerDirectoryCache = new Map<string, TtlCacheEntry<Awaited<ReturnType<typeof requireScoutDirectory>>>>();
export const rosterTagsCache = new Map<string, TtlCacheEntry<Map<string, AgentRosterTag>>>();

export function cachedWithTtl<T>(
  cache: Map<string, TtlCacheEntry<T>>,
  key: string,
  ttlMs: number,
  loader: () => Promise<T>,
  bypass = false,
): Promise<T> {
  if (bypass) return loader();
  const now = Date.now();
  const existing = cache.get(key);
  if (existing && existing.expiresAt > now) return existing.promise;
  const promise = loader().catch((error) => {
    if (cache.get(key)?.promise === promise) cache.delete(key);
    throw error;
  });
  cache.set(key, { expiresAt: now + ttlMs, promise });
  return promise;
}

export function clearMcpDirectoryReadCaches(): void {
  relaySetupCache.clear();
  brokerDirectoryCache.clear();
  rosterTagsCache.clear();
}

export async function loadScoutAgentDirectoryWithRoster(
  currentDirectory: string,
  brokerUrl?: string,
  options: { includeRoster?: boolean; signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {},
): Promise<{ entries: InternalAgentDirectoryEntry[]; rosterTags: Map<string, AgentRosterTag> }> {
  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error ? options.signal.reason : new Error("Aborted");
  }
  const env = options.env ?? process.env;
  const effectiveBrokerUrl = brokerUrl ?? resolveScoutBrokerUrl(env);
  const includeRoster = options.includeRoster !== false;
  const home = env.HOME?.trim() || "";
  const isTestEnv = env.NODE_ENV === "test" || Boolean(env.BUN_TEST);
  const [broker, setup, rosterTags] = await Promise.all([
    cachedWithTtl(
      brokerDirectoryCache,
      effectiveBrokerUrl,
      3_000,
      () => requireScoutDirectory(effectiveBrokerUrl, options.signal),
      isTestEnv || Boolean(options.signal),
    ),
    cachedWithTtl(
      relaySetupCache,
      `${currentDirectory}::${home}`,
      15_000,
      () => loadResolvedRelayAgents({
        currentDirectory,
        readOnly: true,
        ...(home ? { userLevelHintsHome: home } : {}),
      }),
      isTestEnv,
    ),
    includeRoster
      ? cachedWithTtl(
          rosterTagsCache,
          effectiveBrokerUrl,
          5_000,
          () => loadRosterTagsForMcp(effectiveBrokerUrl, options.signal),
          isTestEnv || Boolean(options.signal),
        )
      : Promise.resolve(new Map<string, AgentRosterTag>()),
  ]);
  if (options.signal?.aborted) {
    throw options.signal.reason instanceof Error ? options.signal.reason : new Error("Aborted");
  }

  const whoEntries = await listScoutAgents({
    currentDirectory,
    brokerUrl: effectiveBrokerUrl,
    broker,
    setup,
    rosterTags: includeRoster ? rosterTags : undefined,
    ...(options.signal ? { signal: options.signal } : {}),
  });

  const whoByAgentId = new Map(
    whoEntries.map((entry) => [entry.agentId, entry]),
  );
  const endpointsByAgent = new Map<string, Array<(typeof broker.snapshot.endpoints)[string]>>();
  for (const endpoint of Object.values(broker.snapshot.endpoints ?? {})) {
    if (!endpoint.agentId) continue;
    const list = endpointsByAgent.get(endpoint.agentId);
    if (list) list.push(endpoint);
    else endpointsByAgent.set(endpoint.agentId, [endpoint]);
  }
  const directory = new Map<string, InternalAgentDirectoryEntry>();

  const upsert = (entry: InternalAgentDirectoryEntry) => {
    const existing = directory.get(entry.agentId);
    if (!existing) {
      directory.set(entry.agentId, entry);
      return;
    }

    directory.set(entry.agentId, {
      ...existing,
      ...entry,
      displayName: entry.displayName || existing.displayName,
      handle: entry.handle ?? existing.handle,
      selector: entry.selector ?? existing.selector,
      defaultSelector: entry.defaultSelector ?? existing.defaultSelector,
      harness: entry.harness ?? existing.harness,
      model: entry.model ?? existing.model,
      workspace: entry.workspace ?? existing.workspace,
      node: entry.node ?? existing.node,
      projectRoot: entry.projectRoot ?? existing.projectRoot,
      transport: entry.transport ?? existing.transport,
      sessionId: entry.sessionId ?? existing.sessionId,
      state:
        rankState(entry.state) >= rankState(existing.state)
          ? entry.state
          : existing.state,
      registrationKind:
        entry.registrationKind === "broker"
          ? entry.registrationKind
          : existing.registrationKind,
      routable: entry.routable || existing.routable,
    });
  };

  for (const discovered of setup.discoveredAgents) {
    const whoEntry = whoByAgentId.get(discovered.agentId);
    const identity = preferredWhoEntry(
      whoEntry,
      discovered.registrationKind === "discovered" ? "discovered" : "offline",
    );
    upsert({
      agentId: discovered.agentId,
      definitionId: discovered.definitionId,
      displayName: discovered.displayName,
      handle:
        discovered.instance.selector ||
        discovered.instance.defaultSelector ||
        null,
      selector: discovered.instance.selector || null,
      defaultSelector: discovered.instance.defaultSelector || null,
      state: identity.state,
      registrationKind: identity.registrationKind,
      routable: isRoutableState(identity.state),
      harness: discovered.runtime.harness ?? discovered.defaultHarness,
      model: null,
      workspace: discovered.instance.workspaceQualifier || null,
      node: discovered.instance.nodeQualifier || null,
      projectRoot: discovered.projectRoot,
      transport: discovered.runtime.transport ?? null,
      sessionId: null,
    });
  }

  for (const agent of Object.values(broker.snapshot.agents ?? {})) {
    if (agent.id === "operator") continue;
    if (isBuiltInDirectoryAgent(agent)) continue;

    const endpoints = endpointsByAgent.get(agent.id) ?? [];
    const preferredEndpoint = choosePreferredEndpoint(endpoints);
    const whoEntry = whoByAgentId.get(agent.id);
    const state = normalizeSearchableAgentState(
      whoEntry?.state ?? preferredEndpoint?.state,
      "offline",
    );

    upsert({
      agentId: agent.id,
      definitionId: agent.definitionId || agent.id,
      displayName: agent.displayName || agent.handle || agent.id,
      handle: normalizedStringOrNull(agent.handle),
      selector: normalizedStringOrNull(agent.selector),
      defaultSelector: normalizedStringOrNull(agent.defaultSelector),
      state,
      registrationKind: whoEntry?.registrationKind ?? "broker",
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
      projectRoot: normalizedStringOrNull(
        preferredEndpoint?.projectRoot ?? preferredEndpoint?.cwd,
      ),
      transport: normalizedStringOrNull(preferredEndpoint?.transport),
      sessionId: normalizedStringOrNull(preferredEndpoint?.sessionId),
    });
  }

  const entries = [...directory.values()].sort((left, right) => {
    const stateDelta = rankState(right.state) - rankState(left.state);
    if (stateDelta !== 0) return stateDelta;
    return left.displayName.localeCompare(right.displayName);
  });
  return { entries, rosterTags };
}

/** Roster tags by agent id; empty when the broker has no roster. */
export async function loadRosterTagsForMcp(brokerUrl?: string, signal?: AbortSignal): Promise<Map<string, AgentRosterTag>> {
  return loadScoutRosterTags(
    brokerUrl ?? resolveScoutBrokerUrl(),
    signal ? { signal } : {},
  ).catch(() => new Map<string, AgentRosterTag>());
}

/** The agent a roster code (`OS-003`, `os003`, `003`) names, or null. Never a guess. */
export function rosterAgentIdFor(label: string | undefined, tags: Map<string, AgentRosterTag>): string | null {
  const address = parseRosterAddress(label);
  if (!address) return null;
  for (const [agentId, tag] of tags) {
    if (tag.number !== address.number) continue;
    return !address.projectCode || address.projectCode === tag.projectCode ? agentId : null;
  }
  return null;
}

export function withRosterTag(candidate: ScoutMcpAgentCandidate, tags: Map<string, AgentRosterTag>): ScoutMcpAgentCandidate {
  const roster = tags.get(candidate.agentId);
  return roster ? { ...candidate, roster } : candidate;
}

// The broker also caps /v1/agents/search at 50, before unified search filters.
export const AGENT_CANDIDATE_LIMIT = 50;

export async function searchScoutAgentsForMcp(input: {
  onTotalMatched?: (total: number) => void;
  query?: string;
  currentDirectory: string;
  limit?: number;
  brokerUrl?: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
}): Promise<ScoutMcpAgentCandidate[]> {
  const env = input.env ?? process.env;
  const debugTiming = env.OPENSCOUT_MCP_DEBUG_TIMING === "1";
  let mark = performance.now();
  const lap = (label: string) => {
    if (!debugTiming) return;
    console.error(`searchScoutAgentsForMcp ${label} ${Math.round(performance.now() - mark)}ms`);
    mark = performance.now();
  };
  const effectiveBrokerUrl = input.brokerUrl ?? resolveScoutBrokerUrl(env);
  const limit = Math.max(1, Math.min(input.limit ?? 10, AGENT_CANDIDATE_LIMIT));
  const params = new URLSearchParams();
  if (input.query?.trim()) params.set("q", input.query.trim());
  params.set("limit", String(limit));
  if (input.currentDirectory?.trim()) params.set("currentDirectory", input.currentDirectory.trim());
  try {
    const fast = await requestScoutBrokerJson<{ candidates?: ScoutMcpAgentCandidate[]; totalMatched?: number }>(
      effectiveBrokerUrl,
      `/v1/agents/search?${params.toString()}`,
      input.signal ? { signal: input.signal } : {},
    );
    if (Array.isArray(fast?.candidates)) {
      if (typeof fast.totalMatched === "number") input.onTotalMatched?.(fast.totalMatched);
      lap("broker-search");
      return fast.candidates;
    }
  } catch (error) {
    if (input.signal?.aborted) throw error;
    const status = error instanceof ScoutBrokerHttpError ? error.status : null;
    if (status !== 404 && status !== 405 && status !== 501) {
      // Fall through to legacy directory path only when the broker does not expose /v1/agents/search
      // or returned an incompatible error payload; rethrow fatal transport errors only if fallback also fails.
    }
  }
  const { entries, rosterTags } = await loadScoutAgentDirectoryWithRoster(
    input.currentDirectory,
    effectiveBrokerUrl,
    { includeRoster: true, ...(input.signal ? { signal: input.signal } : {}), env },
  );
  lap("load");
  const directory = buildAgentCandidateDirectory(entries);
  const candidates = directory.candidates;
  lap("candidates");
  const rosterAgentId = rosterAgentIdFor(input.query, rosterTags);
  if (rosterAgentId) {
    const match = candidates.find((candidate) => candidate.agentId === rosterAgentId);
    return match ? [withRosterTag(withMinimalLabel(match, directory), rosterTags)] : [];
  }
  const normalizedQuery = normalizeSearchValue(input.query);
  const currentProjectRoot =
    await findNearestProjectRoot(input.currentDirectory) ?? input.currentDirectory;
  lap("projectRoot");

  const scored = candidates
    .map((candidate) => ({
      candidate,
      score:
        scoreAgentCandidate(candidate, normalizedQuery)
        + Math.max(
          0,
          scoreProjectLocalCandidate(candidate, currentProjectRoot, normalizedQuery),
        ),
    }))
    .filter((entry) => normalizedQuery.length === 0 || entry.score >= 0)
    .sort((left, right) => {
      const scoreDelta = right.score - left.score;
      if (scoreDelta !== 0) return scoreDelta;
      const stateDelta =
        rankState(right.candidate.state) - rankState(left.candidate.state);
      if (stateDelta !== 0) return stateDelta;
      return left.candidate.displayName.localeCompare(
        right.candidate.displayName,
      );
    });
  input.onTotalMatched?.(scored.length);
  const result = scored
    .slice(0, limit)
    .map((entry) => withRosterTag(withMinimalLabel(entry.candidate, directory), rosterTags));
  lap("score+sort+decorate");
  return result;
}

export async function resolveScoutAgentForMcp(input: {
  label: string;
  currentDirectory: string;
  brokerUrl?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<ScoutMcpResolveResult> {
  const rawLabel = input.label.trim();
  if (!rawLabel) {
    return { kind: "unresolved", candidate: null, candidates: [] };
  }

  const { entries, rosterTags } = await loadScoutAgentDirectoryWithRoster(
    input.currentDirectory,
    input.brokerUrl,
    { includeRoster: Boolean(parseRosterAddress(rawLabel)), env: input.env },
  );
  const directory = buildAgentCandidateDirectory(entries);
  const candidates = directory.candidates;
  const rosterAgentId = rosterAgentIdFor(rawLabel, rosterTags);
  const rosterMatch = rosterAgentId
    ? candidates.find((candidate) => candidate.agentId === rosterAgentId)
    : undefined;
  if (rosterMatch) {
    return {
      kind: "resolved",
      candidate: withRosterTag(withMinimalLabel(rosterMatch, directory), rosterTags),
      candidates: [],
    };
  }
  const exactMatches = candidates.filter((candidate) =>
    exactCandidateMatches(candidate, rawLabel),
  );
  if (["scout", "openscout"].includes(normalizeSearchValue(rawLabel))) {
    const preferredStableScoutCandidate = findPreferredStableScoutCandidate(candidates);
    if (preferredStableScoutCandidate) {
      return {
        kind: "resolved",
        candidate: withMinimalLabel(preferredStableScoutCandidate, directory),
        candidates: [],
      };
    }
  }

  if (exactMatches.length === 1) {
    return {
      kind: "resolved",
      candidate: withMinimalLabel(exactMatches[0], directory),
      candidates: [],
    };
  }
  const preferredProjectLocalCandidate = await findPreferredProjectLocalCandidate(
    candidates,
    rawLabel,
    input.currentDirectory,
  );
  if (preferredProjectLocalCandidate) {
    return {
      kind: "resolved",
      candidate: withMinimalLabel(preferredProjectLocalCandidate, directory),
      candidates: [],
    };
  }
  if (exactMatches.length > 1) {
    return {
      kind: "ambiguous",
      candidate: null,
      candidates: withMinimalLabels(exactMatches, directory),
    };
  }

  const selector = parseAgentIdentity(
    rawLabel.startsWith("@") ? rawLabel : `@${rawLabel}`,
  );
  if (!selector) {
    return { kind: "unresolved", candidate: null, candidates: [] };
  }

  const diagnosis = diagnoseAgentIdentity(selector, directory.identityCandidates);

  if (diagnosis.kind === "resolved") {
    const match =
      candidates.find(
        (candidate) => candidate.agentId === diagnosis.match.agentId,
      ) ?? null;
    return {
      kind: match ? "resolved" : "unresolved",
      candidate: match ? withMinimalLabel(match, directory) : null,
      candidates: [],
    };
  }
  if (diagnosis.kind === "ambiguous") {
    const ambiguous = diagnosis.candidates
      .map((candidate) =>
        candidates.find((entry) => entry.agentId === candidate.agentId),
      )
      .filter((candidate): candidate is ScoutMcpAgentCandidate =>
        Boolean(candidate),
      );
    const preferredAmbiguousCandidate = await findPreferredProjectLocalCandidate(
      ambiguous,
      rawLabel,
      input.currentDirectory,
    );
    if (preferredAmbiguousCandidate) {
      return {
        kind: "resolved",
        candidate: withMinimalLabel(preferredAmbiguousCandidate, directory),
        candidates: [],
      };
    }
    return {
      kind: "ambiguous",
      candidate: null,
      candidates: withMinimalLabels(ambiguous, directory),
    };
  }

  return { kind: "unresolved", candidate: null, candidates: [] };
}
