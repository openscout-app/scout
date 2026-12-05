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
  type FacetedIssue,
  type FacetedMemory,
  type FacetedPullRequest,
  type FacetedSession,
  type FacetedShow,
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

export function computeBoundaryStateHash(slice: RoleStageLiveSlice): string {
  const entries: Array<[string, string]> = [];
  for (const s of slice.sessions) entries.push([s.id, s.fingerprint]);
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
    prs: matchedPrs.length,
    issues: matchedIssues.length,
    approvals: matchedApprovals.length,
    shows: matchedShows.length,
    memories: matchedMemories.length,
  };

  const cap = options?.limitPerKind;
  const clip = <T>(arr: readonly T[]): readonly T[] => (cap && arr.length > cap ? arr.slice(0, cap) : arr);
  const sessions = clip(matchedSessions);
  const prs = clip(matchedPrs);
  const issues = clip(matchedIssues);
  const approvals = clip(matchedApprovals);
  const shows = clip(matchedShows);
  const memories = clip(matchedMemories);
  const truncated =
    sessions.length < counts.sessions ||
    prs.length < counts.prs ||
    issues.length < counts.issues ||
    approvals.length < counts.approvals ||
    shows.length < counts.shows ||
    memories.length < counts.memories;

  const live: RoleStageLiveSlice = {
    sessions,
    prs,
    issues,
    approvals,
    shows,
    memories,
    counts,
    truncated,
  };
  const itemFingerprints = new Map<string, string>();
  for (const item of [...matchedSessions, ...matchedPrs, ...matchedIssues, ...matchedApprovals, ...matchedShows, ...matchedMemories]) {
    itemFingerprints.set(item.id, item.fingerprint);
  }

  return {
    normalizedScope: parsed.normalized,
    live,
    itemFingerprints,
    stateHash: computeBoundaryStateHash({
      sessions: matchedSessions,
      prs: matchedPrs,
      issues: matchedIssues,
      approvals: matchedApprovals,
      shows: matchedShows,
      memories: matchedMemories,
    }),
  };
}
