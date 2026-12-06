/**
 * Deterministic system facet tagger, Tier 1 scope slicer, and boundary-only
 * stateHash calculator.
 *
 * Pure & portable: runs identically locally or on a central server.
 */

import { createHash } from "node:crypto";
import {
  DEFAULT_SCOPE_TAXONOMY,
  deriveFacets,
  matchScope,
  parseScope,
  type FacetedApproval,
  type FacetedConversation,
  type FacetedConversationMessage,
  type FacetedFlight,
  type FacetedIssue,
  type FacetedMemory,
  type FacetedPullRequest,
  type FacetedSession,
  type FacetedShow,
  type FacetedWorkItem,
  type ObservedSessionRadarRow,
  type RoleStageLiveSlice,
  type ScopeTaxonomy,
} from "@openscout/protocol";
import type { GitHubMirrorIssue, GitHubMirrorPullRequest } from "./github-mirror.js";
import { effectiveMemoryFacets, type MemoryEntry } from "./memory/store.js";

function sha256Short(input: string): string {
  return createHash("sha256").update(input).digest("hex").slice(0, 16);
}

export function toFacetedSession(
  row: ObservedSessionRadarRow,
  taxonomy: ScopeTaxonomy = DEFAULT_SCOPE_TAXONOMY,
  extra?: { repoSlug?: string | null; touchedPaths?: readonly string[] },
): FacetedSession {
  const { nodeId, harness, nativeSessionId } = row.identity;
  const id = `session:${nodeId}:${harness}:${nativeSessionId}`;
  const repoSlug = extra?.repoSlug ?? row.repoName ?? null;
  const branchKind = row.branch?.toLowerCase().startsWith("fix/") ? ["kind.bug"] : [];
  const primaryState = row.hasBlocker
    ? "blocked"
    : row.activity.state === "waiting_for_approval"
      ? "waiting"
      : row.activity.state;
  const linkedAgent =
    row.agentNickname ??
    row.links.find((l) => l.kind === "agent")?.id ??
    harness;
  const touchedPaths = extra?.touchedPaths ?? row.files ?? [];
  const facets = deriveFacets(
    {
      repoSlug,
      paths: touchedPaths,
      hostId: nodeId,
      agentSlug: linkedAgent,
      state: primaryState,
      kind: "session",
      extraFacets: branchKind,
    },
    taxonomy,
  );
  // Boundary-only fingerprint: excludes volatile headline/latestIntent and polling timestamps
  // so active turns do not thrash onScopeChange materializations on every tool call.
  const fingerprint = sha256Short(
    JSON.stringify([primaryState, row.hasBlocker, row.branch ?? null, repoSlug]),
  );
  return {
    id,
    kind: "session",
    title: row.title ?? row.headline ?? nativeSessionId,
    url: null,
    repoSlug,
    facets,
    fingerprint,
    updatedAt: row.activity.lastActivityAt ?? 0,
    nodeId,
    harness,
    nativeSessionId,
    activityState: row.activity.state,
    branch: row.branch,
    changedCount: row.changedFileCount,
    hasBlocker: row.hasBlocker,
    headline: row.headline,
  };
}

export function toFacetedPullRequest(
  pr: GitHubMirrorPullRequest,
  taxonomy: ScopeTaxonomy = DEFAULT_SCOPE_TAXONOMY,
): FacetedPullRequest {
  const id = `pr:${pr.repoSlug}#${pr.number}`;
  const branchFacets = pr.headBranch?.toLowerCase().startsWith("fix/") ? ["kind.bug"] : [];
  const stateFacet = pr.isDraft ? "working" : pr.state.toUpperCase() === "OPEN" ? "ready" : "idle";
  const facets = deriveFacets(
    {
      repoSlug: pr.repoSlug,
      paths: pr.changedPaths,
      labels: pr.labels,
      kind: "pr",
      state: stateFacet,
      extraFacets: branchFacets,
    },
    taxonomy,
  );
  const fingerprint = sha256Short(
    JSON.stringify([pr.state, pr.isDraft, pr.title, [...pr.labels].sort(), [...pr.changedPaths].sort()]),
  );
  return {
    id,
    kind: "pr",
    title: pr.title,
    url: pr.url,
    repoSlug: pr.repoSlug,
    facets,
    fingerprint,
    updatedAt: pr.updatedAt,
    number: pr.number,
    state: pr.state,
    isDraft: pr.isDraft,
    author: pr.author,
    headBranch: pr.headBranch,
    baseBranch: pr.baseBranch,
    labels: pr.labels,
    changedPaths: pr.changedPaths,
  };
}

export function toFacetedIssue(
  issue: GitHubMirrorIssue,
  taxonomy: ScopeTaxonomy = DEFAULT_SCOPE_TAXONOMY,
): FacetedIssue {
  const id = `issue:${issue.repoSlug}#${issue.number}`;
  const stateFacet = issue.state.toUpperCase() === "OPEN" ? "waiting" : "idle";
  const facets = deriveFacets(
    {
      repoSlug: issue.repoSlug,
      paths: issue.linkedPaths,
      labels: issue.labels,
      kind: "issue",
      state: stateFacet,
    },
    taxonomy,
  );
  const fingerprint = sha256Short(
    JSON.stringify([issue.state, issue.title, [...issue.labels].sort(), [...issue.linkedPaths].sort()]),
  );
  return {
    id,
    kind: "issue",
    title: issue.title,
    url: issue.url,
    repoSlug: issue.repoSlug,
    facets,
    fingerprint,
    updatedAt: issue.updatedAt,
    number: issue.number,
    state: issue.state,
    author: issue.author,
    labels: issue.labels,
    linkedPaths: issue.linkedPaths,
  };
}

export function toFacetedMemory(
  entry: MemoryEntry,
  taxonomy: ScopeTaxonomy = DEFAULT_SCOPE_TAXONOMY,
): FacetedMemory {
  const facets = deriveFacets(
    {
      extraFacets: effectiveMemoryFacets(entry),
    },
    taxonomy,
  );
  const fingerprint = sha256Short(
    JSON.stringify([entry.title, entry.body, entry.pinned, entry.trust, [...facets].sort()]),
  );
  return {
    id: `memory:${entry.id}`,
    kind: "memory",
    title: entry.title,
    url: null,
    repoSlug: entry.scope.startsWith("project:") ? entry.scope.slice("project:".length) : null,
    facets,
    fingerprint,
    updatedAt: entry.updatedAt,
    scope: entry.scope,
    pinned: entry.pinned,
    trust: entry.trust,
    body: entry.body,
  };
}

export type RawApprovalForFacets = {
  id: string;
  title: string;
  agentId?: string | null;
  conversationId?: string | null;
  repoSlug?: string | null;
  paths?: readonly string[];
  status: string;
  risk?: "one_way" | "two_way" | null;
  summary?: string | null;
  hostId?: string | null;
  updatedAt: number;
};

export function toFacetedApproval(
  item: RawApprovalForFacets,
  taxonomy: ScopeTaxonomy = DEFAULT_SCOPE_TAXONOMY,
): FacetedApproval {
  const id = `approval:${item.id}`;
  const facets = deriveFacets(
    {
      repoSlug: item.repoSlug,
      paths: item.paths ?? [],
      hostId: item.hostId,
      agentSlug: item.agentId,
      kind: "approval",
      state: item.status.toLowerCase() === "open" ? "waiting" : "ready",
    },
    taxonomy,
  );
  const fingerprint = sha256Short(JSON.stringify([item.status, item.title, item.risk ?? null]));
  return {
    id,
    kind: "approval",
    title: item.title,
    url: null,
    repoSlug: item.repoSlug ?? null,
    facets,
    fingerprint,
    updatedAt: item.updatedAt,
    requestId: item.id,
    agentId: item.agentId ?? null,
    conversationId: item.conversationId ?? null,
    status: item.status,
    risk: item.risk ?? null,
    summary: item.summary ?? null,
  };
}

export type RawShowForFacets = {
  id: string;
  title: string;
  url?: string | null;
  agentId?: string | null;
  repoSlug?: string | null;
  hostId?: string | null;
  paths?: readonly string[];
  mediaType?: string | null;
  caption?: string | null;
  packetId?: string | null;
  sha256?: string | null;
  createdAt: number;
};

export function toFacetedShow(
  item: RawShowForFacets,
  taxonomy: ScopeTaxonomy = DEFAULT_SCOPE_TAXONOMY,
): FacetedShow {
  const id = `show:${item.id}`;
  const facets = deriveFacets(
    {
      repoSlug: item.repoSlug,
      paths: item.paths ?? [],
      hostId: item.hostId,
      agentSlug: item.agentId,
      kind: "show",
      state: "ready",
    },
    taxonomy,
  );
  const fingerprint = sha256Short(JSON.stringify([item.sha256 ?? item.id, item.title, item.caption ?? ""]));
  return {
    id,
    kind: "show",
    title: item.title,
    url: item.url ?? null,
    repoSlug: item.repoSlug ?? null,
    facets,
    fingerprint,
    updatedAt: item.createdAt,
    showId: item.id,
    agentId: item.agentId ?? null,
    mediaType: item.mediaType ?? null,
    caption: item.caption ?? null,
    packetId: item.packetId ?? null,
  };
}

export type RawWorkItemForFacets = {
  id: string;
  title: string;
  state: string;
  acceptanceState?: string | null;
  ownerId?: string | null;
  requestedById?: string | null;
  parentId?: string | null;
  conversationId?: string | null;
  summary?: string | null;
  waitingOn?: string | null;
  progressLabel?: string | null;
  sourceAdapter?: string | null;
  boardTitle?: string | null;
  url?: string | null;
  repoSlug?: string | null;
  hostId?: string | null;
  paths?: readonly string[];
  labels?: readonly string[];
  extraFacets?: readonly string[];
  updatedAt: number;
};

function normalizeWorkItemStateFacet(state: string, waitingOn: string | null): string {
  const s = state.trim().toLowerCase();
  if (waitingOn && s !== "done" && s !== "cancelled") return "blocked";
  if (s === "blocked") return "blocked";
  if (s === "review" || s === "waiting" || s === "queued") return "waiting";
  if (s === "working" || s === "in_progress" || s === "open" || s === "active") return "working";
  if (s === "done" || s === "completed") return "ready";
  if (s === "cancelled" || s === "canceled") return "idle";
  return "unknown";
}

export function toFacetedWorkItem(
  item: RawWorkItemForFacets,
  taxonomy: ScopeTaxonomy = DEFAULT_SCOPE_TAXONOMY,
): FacetedWorkItem {
  const id = `work_item:${item.id}`;
  const stateFacet = normalizeWorkItemStateFacet(item.state, item.waitingOn ?? null);
  const facets = deriveFacets(
    {
      repoSlug: item.repoSlug,
      paths: item.paths ?? [],
      labels: item.labels ?? [],
      hostId: item.hostId,
      agentSlug: item.ownerId,
      kind: "work_item",
      state: stateFacet,
      extraFacets: item.extraFacets ?? [],
    },
    taxonomy,
  );
  const fingerprint = sha256Short(
    JSON.stringify([
      item.state,
      item.acceptanceState ?? null,
      item.ownerId ?? null,
      item.title,
      item.waitingOn ?? null,
      item.progressLabel ?? null,
      item.parentId ?? null,
    ]),
  );
  return {
    id,
    kind: "work_item",
    title: item.title,
    url: item.url ?? null,
    repoSlug: item.repoSlug ?? null,
    facets,
    fingerprint,
    updatedAt: item.updatedAt,
    workItemId: item.id,
    state: item.state,
    acceptanceState: item.acceptanceState ?? null,
    ownerId: item.ownerId ?? null,
    requestedById: item.requestedById ?? null,
    parentId: item.parentId ?? null,
    conversationId: item.conversationId ?? null,
    summary: item.summary ?? null,
    waitingOn: item.waitingOn ?? null,
    progressLabel: item.progressLabel ?? null,
    sourceAdapter: item.sourceAdapter ?? null,
    boardTitle: item.boardTitle ?? null,
  };
}

export type RawFlightForFacets = {
  id: string;
  invocationId: string;
  requesterId: string;
  targetAgentId: string;
  state: string;
  summary?: string | null;
  waitingOn?: string | null;
  error?: string | null;
  sessionId?: string | null;
  repoSlug?: string | null;
  hostId?: string | null;
  labels?: readonly string[];
  startedAt?: number | null;
  completedAt?: number | null;
  updatedAt: number;
};

function normalizeFlightStateFacet(state: string, waitingOn: string | null, error: string | null): string {
  const s = state.trim().toLowerCase();
  if (error || s === "failed") return "errored";
  if (waitingOn || s === "waiting") return "blocked";
  if (s === "running" || s === "waking") return "working";
  if (s === "queued") return "waiting";
  if (s === "completed") return "ready";
  if (s === "cancelled" || s === "canceled") return "idle";
  return "unknown";
}

export function toFacetedFlight(
  item: RawFlightForFacets,
  taxonomy: ScopeTaxonomy = DEFAULT_SCOPE_TAXONOMY,
): FacetedFlight {
  const id = `flight:${item.id}`;
  const stateFacet = normalizeFlightStateFacet(item.state, item.waitingOn ?? null, item.error ?? null);
  const facets = deriveFacets(
    {
      repoSlug: item.repoSlug,
      labels: item.labels ?? [],
      hostId: item.hostId,
      agentSlug: item.targetAgentId,
      kind: "flight",
      state: stateFacet,
    },
    taxonomy,
  );
  const title = item.summary?.trim() || `${item.requesterId} -> ${item.targetAgentId}`;
  const fingerprint = sha256Short(
    JSON.stringify([
      item.state,
      item.targetAgentId,
      item.waitingOn ?? null,
      Boolean(item.error),
      title.slice(0, 120),
    ]),
  );
  return {
    id,
    kind: "flight",
    title,
    url: null,
    repoSlug: item.repoSlug ?? null,
    facets,
    fingerprint,
    updatedAt: item.updatedAt,
    flightId: item.id,
    invocationId: item.invocationId,
    requesterId: item.requesterId,
    targetAgentId: item.targetAgentId,
    state: item.state,
    summary: item.summary ?? null,
    waitingOn: item.waitingOn ?? null,
    error: item.error ?? null,
    sessionId: item.sessionId ?? null,
    startedAt: item.startedAt ?? null,
    completedAt: item.completedAt ?? null,
  };
}

export type RawConversationForFacets = {
  id: string;
  title: string;
  conversationKind: string;
  sourceAdapter?: string | null;
  participants: readonly string[];
  messageCount: number;
  lastSpeakerId?: string | null;
  lastMessageId?: string | null;
  lastMessagePreview?: string | null;
  recentMessages?: readonly FacetedConversationMessage[];
  url?: string | null;
  repoSlug?: string | null;
  hostId?: string | null;
  extraFacets?: readonly string[];
  updatedAt: number;
};

export function toFacetedConversation(
  item: RawConversationForFacets,
  taxonomy: ScopeTaxonomy = DEFAULT_SCOPE_TAXONOMY,
): FacetedConversation {
  const id = `conversation:${item.id}`;
  const agentParticipant = item.participants.find((p) => p !== "operator" && p !== "user") ?? item.lastSpeakerId ?? null;
  const facets = deriveFacets(
    {
      repoSlug: item.repoSlug,
      hostId: item.hostId,
      agentSlug: agentParticipant,
      kind: "conversation",
      state: item.messageCount > 0 ? "working" : "idle",
      extraFacets: item.extraFacets ?? [],
    },
    taxonomy,
  );
  const sortedParticipants = [...item.participants].sort();
  const fingerprint = sha256Short(
    JSON.stringify([
      item.conversationKind,
      sortedParticipants,
      item.lastMessageId ?? null,
      item.messageCount,
    ]),
  );
  return {
    id,
    kind: "conversation",
    title: item.title,
    url: item.url ?? null,
    repoSlug: item.repoSlug ?? null,
    facets,
    fingerprint,
    updatedAt: item.updatedAt,
    conversationId: item.id,
    conversationKind: item.conversationKind,
    sourceAdapter: item.sourceAdapter ?? null,
    participants: item.participants,
    messageCount: item.messageCount,
    lastSpeakerId: item.lastSpeakerId ?? null,
    lastMessagePreview: item.lastMessagePreview ?? null,
    recentMessages: item.recentMessages ?? [],
  };
}

export function computeBoundaryStateHash(slice: RoleStageLiveSlice): string {
  const entries: Array<[string, string]> = [];
  for (const s of slice.sessions) entries.push([s.id, s.fingerprint]);
  for (const w of slice.workItems ?? []) entries.push([w.id, w.fingerprint]);
  for (const f of slice.flights ?? []) entries.push([f.id, f.fingerprint]);
  for (const c of slice.conversations ?? []) entries.push([c.id, c.fingerprint]);
  for (const pr of slice.prs) entries.push([pr.id, pr.fingerprint]);
  for (const issue of slice.issues) entries.push([issue.id, issue.fingerprint]);
  for (const approval of slice.approvals) entries.push([approval.id, approval.fingerprint]);
  for (const show of slice.shows) entries.push([show.id, show.fingerprint]);
  // Only canonical explicit/receipt memories enter boundary stateHash (inferred notes never thrash materializations).
  for (const mem of slice.memories) {
    if (mem.trust !== "inferred") entries.push([mem.id, mem.fingerprint]);
  }
  entries.sort((a, b) => a[0].localeCompare(b[0]));
  return sha256Short(JSON.stringify(entries));
}

export type ScopeSliceResult = {
  normalizedScope: string;
  live: RoleStageLiveSlice;
  itemFingerprints: ReadonlyMap<string, string>;
  stateHash: string;
};

export function sliceLiveByScope(
  scopeExpr: string,
  all: RoleStageLiveSlice,
  options?: { roleSlug?: string; taxonomy?: ScopeTaxonomy; limitPerKind?: number },
): ScopeSliceResult {
  const taxonomy = options?.taxonomy ?? DEFAULT_SCOPE_TAXONOMY;
  const parsed = parseScope(scopeExpr, taxonomy);
  if (!parsed.ok) {
    const first = parsed.errors[0]!;
    const hint = first.suggestion ? ` Did you mean "${first.suggestion}"?` : "";
    throw new Error(`Invalid scope expression "${scopeExpr}": ${first.message}${hint}`);
  }

  const roleScope = options?.roleSlug ? `role:${options.roleSlug.trim().toLowerCase()}` : null;
  const matchedSessions = all.sessions
    .filter((item) => matchScope(parsed.ast, item.facets, taxonomy))
    .sort((a, b) => Number(b.hasBlocker) - Number(a.hasBlocker) || b.updatedAt - a.updatedAt);
  const workItemPriority = (item: FacetedWorkItem): number => {
    if (item.waitingOn || item.state === "blocked") return 0;
    if (item.state === "working" || item.state === "open" || item.state === "in_progress") return 1;
    if (item.state === "review" || item.state === "waiting") return 2;
    return 3;
  };
  const matchedWorkItems = (all.workItems ?? [])
    .filter((item) => matchScope(parsed.ast, item.facets, taxonomy))
    .sort((a, b) => workItemPriority(a) - workItemPriority(b) || b.updatedAt - a.updatedAt);

  const flightPriority = (item: FacetedFlight): number => {
    if (item.waitingOn || item.state === "waiting") return 0;
    if (item.error || item.state === "failed") return 1;
    if (item.state === "running" || item.state === "waking") return 2;
    if (item.state === "queued") return 3;
    return 4;
  };
  const matchedFlights = (all.flights ?? [])
    .filter((item) => matchScope(parsed.ast, item.facets, taxonomy))
    .sort((a, b) => flightPriority(a) - flightPriority(b) || b.updatedAt - a.updatedAt);

  const matchedConversations = (all.conversations ?? [])
    .filter((item) => matchScope(parsed.ast, item.facets, taxonomy))
    .sort((a, b) => b.updatedAt - a.updatedAt);

  const matchedPrs = all.prs
    .filter((item) => matchScope(parsed.ast, item.facets, taxonomy))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const matchedIssues = all.issues
    .filter((item) => matchScope(parsed.ast, item.facets, taxonomy))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  // Approvals sort oldest-first (longest waiting first)
  const matchedApprovals = all.approvals
    .filter((item) => matchScope(parsed.ast, item.facets, taxonomy))
    .sort((a, b) => a.updatedAt - b.updatedAt);
  const matchedShows = all.shows
    .filter((item) => matchScope(parsed.ast, item.facets, taxonomy))
    .sort((a, b) => b.updatedAt - a.updatedAt);
  const matchedMemories = all.memories
    .filter(
      (item) => (roleScope !== null && item.scope === roleScope) || matchScope(parsed.ast, item.facets, taxonomy),
    )
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt);

  const counts = {
    sessions: matchedSessions.length,
    workItems: matchedWorkItems.length,
    flights: matchedFlights.length,
    conversations: matchedConversations.length,
    prs: matchedPrs.length,
    issues: matchedIssues.length,
    approvals: matchedApprovals.length,
    shows: matchedShows.length,
    memories: matchedMemories.length,
  };

  const cap = options?.limitPerKind;
  const clip = <T>(arr: readonly T[]): readonly T[] => (cap && arr.length > cap ? arr.slice(0, cap) : arr);
  const sessions = clip(matchedSessions);
  const workItems = clip(matchedWorkItems);
  const flights = clip(matchedFlights);
  const conversations = clip(matchedConversations);
  const prs = clip(matchedPrs);
  const issues = clip(matchedIssues);
  const approvals = clip(matchedApprovals);
  const shows = clip(matchedShows);
  const memories = clip(matchedMemories);
  const truncated =
    sessions.length < counts.sessions ||
    workItems.length < counts.workItems ||
    flights.length < counts.flights ||
    conversations.length < counts.conversations ||
    prs.length < counts.prs ||
    issues.length < counts.issues ||
    approvals.length < counts.approvals ||
    shows.length < counts.shows ||
    memories.length < counts.memories;

  const live: RoleStageLiveSlice = {
    sessions,
    workItems,
    flights,
    conversations,
    prs,
    issues,
    approvals,
    shows,
    memories,
    counts,
    truncated,
  };
  const itemFingerprints = new Map<string, string>();
  for (const item of [
    ...matchedSessions,
    ...matchedWorkItems,
    ...matchedFlights,
    ...matchedConversations,
    ...matchedPrs,
    ...matchedIssues,
    ...matchedApprovals,
    ...matchedShows,
    ...matchedMemories,
  ]) {
    itemFingerprints.set(item.id, item.fingerprint);
  }

  return {
    normalizedScope: parsed.normalized,
    live,
    itemFingerprints,
    stateHash: computeBoundaryStateHash({
      sessions: matchedSessions,
      workItems: matchedWorkItems,
      flights: matchedFlights,
      conversations: matchedConversations,
      prs: matchedPrs,
      issues: matchedIssues,
      approvals: matchedApprovals,
      shows: matchedShows,
      memories: matchedMemories,
    }),
  };
}
