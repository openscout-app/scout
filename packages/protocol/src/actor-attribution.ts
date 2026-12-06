/**
 * Provider-agnostic actor attribution contract.
 *
 * Scout core defines the interfaces, resolved identity shape, and pure
 * resolution against Scout's local agent/session/roster catalog. Individual
 * integrations (built-in or user-defined, outside npm releases of this
 * package) bring their own `ActorAttributionAdapter` implementation to extract
 * an `ExternalActorClaim` from their native wire shape.
 *
 * Invariant (see `actors.ts`): work an agent does is the agent's, done on
 * behalf of its owner — never collapsed into the owner's own identity.
 */

import type { AgentRosterTag } from "./agent-roster.js";
import type { ScoutId } from "./common.js";

/** Who an attributed actor is across any surface or adapter. */
export type ResolvedActorKind = "operator" | "agent" | "person" | "system";

/**
 * Provider-neutral claim extracted by an adapter from one external message,
 * event, or hand-off. Adapters map their own wire identity formats into this
 * shape without requiring core protocol changes.
 */
export interface ExternalActorClaim {
  /** Open adapter identifier (e.g. `"vercel-board"`, `"slack"`, or a custom adapter). */
  adapter: string;
  /** Raw actor identifier on the external system (used as fallback detail/key). */
  externalActorId: string;
  /** External principal or account that owns the credential/actor, when distinct from `externalActorId`. */
  externalOwnerId?: string | null;
  /** Adapter sub-identity / profile under `externalOwnerId`, when applicable. */
  externalProfile?: string | null;
  /** Human-readable name reported by the external system, if any. */
  externalName?: string | null;
  /** Explicit Scout actor/agent/session ID when known (e.g. from label, custody, or hand-off). */
  scoutActorId?: ScoutId | null;
  /** Explicit Scout owner ID when known. */
  scoutOwnerId?: ScoutId | null;
  /** True when `externalOwnerId` belongs to the local operator's account on the external system. */
  actingForOperator?: boolean;
  /** True when the write was made by Scout's own bridge/custodian plumbing rather than directly by the operator. */
  isCustodian?: boolean;
  /** Optional adapter-level role hint (e.g. `"builder"`, `"reviewer"`) when no concrete Scout agent matched. */
  role?: string | null;
}

/**
 * Canonical resolved actor identity served by Scout core and consumed by
 * every shell (full web/desktop app, thin standalone shells, CLI, MCP).
 */
export interface ResolvedActorIdentity {
  /** Stable key for lanes, grouping, and deduplication. */
  key: string;
  kind: ResolvedActorKind;
  /** Human-readable primary name (local codename/display name, `"You"`, `"Scout"`, or external person name). */
  label: string;
  /** Full provenance string for tooltips and diagnostics. */
  detail: string;
  /** Local Scout roster tag (e.g. `OS-371` / `OS 371`), tied back to the local agent when known. */
  roster?: AgentRosterTag;
  /** Canonical Scout agent ID, when backed by a local or mesh agent. */
  agentId?: ScoutId;
  /** Harness session ID, when backed by an observed or managed session. */
  sessionId?: string;
  /** Execution harness (e.g. `"codex"`, `"claude"`, `"antigravity"`). */
  harness?: string;
  /** Active model identifier, when known. */
  model?: string;
  /** Project basename or name associated with the agent. */
  project?: string;
  /** Short machine/node label (e.g. `"workstation"`, `"build-host"`). */
  host?: string;
  /** True when the agent lives on a remote mesh node rather than the local host. */
  isRemote?: boolean;
  /** Who the agent acts for (never collapsed into `label`). */
  ownerId?: ScoutId;
  /** Human label for `ownerId`. */
  ownerLabel?: string;
  /** Adapter that produced the underlying claim, when resolved from an external surface. */
  adapter?: string;
}

/** One Scout agent/session entry inside an `ActorIdentityCatalog`. */
export interface ActorIdentityCatalogEntry {
  agentId: ScoutId;
  displayName?: string | null;
  handle?: string | null;
  definitionId?: ScoutId | null;
  sessionId?: string | null;
  /** Additional lookup keys (e.g. adapter profile slugs, prior handles, external IDs). */
  aliases?: readonly string[];
  roster?: AgentRosterTag | null;
  harness?: string | null;
  model?: string | null;
  project?: string | null;
  nodeId?: ScoutId | null;
  host?: string | null;
  ownerId?: ScoutId | null;
}

/**
 * Provider-agnostic catalog of local/mesh Scout identities used to resolve
 * `ExternalActorClaim` values. Built once by the runtime (or a caller with a
 * snapshot) and reused across all adapters.
 */
export interface ActorIdentityCatalog {
  operatorId?: ScoutId;
  operatorLabel?: string;
  localNodeId?: ScoutId | null;
  custodianLabel?: string;
  agents: readonly ActorIdentityCatalogEntry[];
  /** Optional external actor ID → display name map supplied by the external service. */
  externalNames?: Readonly<Record<string, string>>;
}

/**
 * Open contract implemented by each integration adapter (built-in or user-defined).
 * Adapters bring their own wire parsing and produce `ExternalActorClaim`; Scout
 * core handles matching against local agents, roster codes, harnesses, and hosts.
 */
export interface ActorAttributionAdapter<TRaw = unknown, TContext = unknown> {
  readonly adapterId: string;
  extractClaim(raw: TRaw, context: TContext): ExternalActorClaim | null;
}

const NODE_SUFFIX = /\.[a-z0-9-]+$/i;
const OPAQUE_SESSION_PREFIX = /^session[:-]([0-9a-z]{8,})/i;
const FLAT_HARNESS_SESSION = /^flat-([a-z0-9_-]+)-([0-9a-f]{8})(?:-[0-9a-f-]{4,})?$/i;

function nonEmpty(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function stripNodeSuffix(id: string): string {
  const parts = id.split(".");
  return parts.length > 1 ? id.replace(NODE_SUFFIX, "") : id;
}

function stripLeadingAt(value: string): string {
  return value.replace(/^@+/, "");
}

function normalizeLookup(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? stripLeadingAt(trimmed).toLowerCase() : null;
}

function isGenericSessionDisplayName(name: string): boolean {
  return /^(?:session[\s:-]+[0-9a-z]{6,}(?:[\s:-]+[0-9a-z-]{4,})*|flat-[a-z0-9-]+-[0-9a-f]{6,}[0-9a-f-]*)$/i.test(name.trim());
}

/** Best human-readable label for a catalog agent entry. */
export function actorCatalogLabel(entry: ActorIdentityCatalogEntry): string {
  const handle = nonEmpty(entry.handle) ? stripLeadingAt(entry.handle!) : undefined;
  const displayName = nonEmpty(entry.displayName);
  const definitionId = nonEmpty(entry.definitionId);
  if (displayName && !isGenericSessionDisplayName(displayName)) return displayName;
  if (handle && !isGenericSessionDisplayName(handle)) return handle;
  if (definitionId && !isGenericSessionDisplayName(definitionId)) return definitionId;
  return displayName || handle || stripNodeSuffix(entry.agentId);
}

/** Shorten an unresolved raw session/agent identifier into a readable fallback. */
export function fallbackAgentLabel(rawId: string): string {
  const stripped = stripNodeSuffix(stripLeadingAt(rawId.trim()));
  const flat = stripped.match(FLAT_HARNESS_SESSION);
  if (flat) return `${flat[1]}:${flat[2]}`;
  const sessionUuid = stripped.match(/^session:([0-9a-f]{8})-[0-9a-f-]{8,}$/i);
  if (sessionUuid) return `session:${sessionUuid[1]}`;
  return stripped;
}

/** Strip common platform prefixes (`vercel:user:`, `slack:user:`, etc.) for fallback external display. */
function fallbackExternalPrincipalLabel(externalId: string): string {
  return externalId.replace(/^[a-z][a-z0-9_-]*:(?:user|actor|principal):/i, "");
}

function exactKeysForEntry(entry: ActorIdentityCatalogEntry): Set<string> {
  const keys = new Set<string>();
  const add = (value: string | null | undefined) => {
    const key = normalizeLookup(value);
    if (!key) return;
    keys.add(key);
    const noNode = normalizeLookup(stripNodeSuffix(key));
    if (noNode) keys.add(noNode);
  };
  add(entry.agentId);
  add(entry.sessionId);
  add(entry.handle);
  add(entry.definitionId);
  for (const alias of entry.aliases ?? []) add(alias);
  return keys;
}

function prefixTokensForCandidate(candidate: string): string[] {
  const norm = normalizeLookup(candidate);
  if (!norm) return [];
  const tokens = [norm];
  // Match `session-mx3n3m14-hqd1c7` against `session-mx3n3m14` and `mx3n3m14`.
  const sessionMatch = norm.match(OPAQUE_SESSION_PREFIX);
  if (sessionMatch?.[1]) {
    tokens.push(`session-${sessionMatch[1]}`);
    tokens.push(sessionMatch[1]);
  }
  // Match `flat-antigravity-d205d76c-...` against `d205d76c` prefix.
  const flatMatch = norm.match(FLAT_HARNESS_SESSION);
  if (flatMatch?.[2]) {
    tokens.push(flatMatch[2]);
  }
  return [...new Set(tokens)];
}

/**
 * Find a matching Scout catalog entry for one or more candidate identifiers.
 * Exact matches always win; unambiguous prefix matches (such as a truncated
 * profile slug like `session-a4adec70` or `session-mx3n3m14-hqd1c7`) are used
 * only when they identify a single agent in the catalog.
 */
export function matchCatalogAgent(
  candidates: readonly (string | null | undefined)[],
  catalog: ActorIdentityCatalog,
): ActorIdentityCatalogEntry | null {
  const lookupList = candidates.map(normalizeLookup).filter((value): value is string => Boolean(value));
  if (!lookupList.length || !catalog.agents.length) return null;

  const indexed = catalog.agents.map((entry) => ({ entry, keys: exactKeysForEntry(entry) }));

  // Pass 1: exact match on agentId, stripped agentId, sessionId, handle, definitionId, or aliases.
  for (const candidate of lookupList) {
    const hits = indexed.filter((item) => item.keys.has(candidate));
    if (hits.length === 1) return hits[0]!.entry;
    if (hits.length > 1) {
      const exactAgent = hits.find((item) => normalizeLookup(item.entry.agentId) === candidate);
      if (exactAgent) return exactAgent.entry;
      return hits[0]!.entry;
    }
  }

  // Pass 2: unambiguous prefix match for hashed/truncated adapter profile slugs.
  for (const candidate of lookupList) {
    const tokens = prefixTokensForCandidate(candidate);
    for (const token of tokens) {
      if (token.length < 8) continue;
      const hits = indexed.filter((item) => {
        for (const key of item.keys) {
          if (key.startsWith(token) || token.startsWith(key) && key.length >= 8) return true;
        }
        return false;
      });
      if (hits.length === 1) return hits[0]!.entry;
    }
  }

  return null;
}

function resolvedFromCatalogEntry(
  entry: ActorIdentityCatalogEntry,
  claim: ExternalActorClaim,
  catalog: ActorIdentityCatalog,
): ResolvedActorIdentity {
  const operatorId = catalog.operatorId ?? "operator";
  const operatorLabel = catalog.operatorLabel ?? "You";
  const ownerId = claim.scoutOwnerId ?? entry.ownerId ?? (claim.actingForOperator ? operatorId : undefined);
  const ownerLabel = ownerId === operatorId ? operatorLabel : undefined;
  const host = nonEmpty(entry.host) ?? (entry.nodeId ? entry.nodeId.replace(/-openscout$/i, "") : undefined);
  const isRemote = Boolean(
    catalog.localNodeId && entry.nodeId && entry.nodeId !== catalog.localNodeId,
  );
  const detailParts = [entry.agentId, entry.roster?.code, entry.harness, host, claim.externalActorId]
    .filter((part): part is string => Boolean(part));

  return {
    key: `agent:${entry.agentId}`,
    kind: "agent",
    label: actorCatalogLabel(entry),
    detail: [...new Set(detailParts)].join(" · "),
    ...(entry.roster ? { roster: entry.roster } : {}),
    agentId: entry.agentId,
    ...(nonEmpty(entry.sessionId) ? { sessionId: nonEmpty(entry.sessionId) } : {}),
    ...(nonEmpty(entry.harness) ? { harness: nonEmpty(entry.harness) } : {}),
    ...(nonEmpty(entry.model) ? { model: nonEmpty(entry.model) } : {}),
    ...(nonEmpty(entry.project) ? { project: nonEmpty(entry.project) } : {}),
    ...(host ? { host } : {}),
    ...(isRemote ? { isRemote } : {}),
    ...(ownerId ? { ownerId } : {}),
    ...(ownerLabel ? { ownerLabel } : {}),
    adapter: claim.adapter,
  };
}

/**
 * Resolve one provider-neutral `ExternalActorClaim` against Scout's local/mesh
 * identity catalog.
 */
export function resolveActorIdentity(
  claim: ExternalActorClaim | null | undefined,
  catalog: ActorIdentityCatalog,
): ResolvedActorIdentity | null {
  if (!claim) return null;
  const operatorId = catalog.operatorId ?? "operator";
  const operatorLabel = catalog.operatorLabel ?? "You";
  const custodianLabel = catalog.custodianLabel ?? "Scout";
  const externalActorId = claim.externalActorId.trim();
  const externalOwnerId = nonEmpty(claim.externalOwnerId) ?? externalActorId;
  const externalProfile = nonEmpty(claim.externalProfile);
  const scoutActorId = nonEmpty(claim.scoutActorId);

  // 1. Explicit operator attribution (only when not marked as custodian plumbing).
  if (scoutActorId === operatorId && !claim.isCustodian) {
    return {
      key: "operator",
      kind: "operator",
      label: operatorLabel,
      detail: externalActorId,
      adapter: claim.adapter,
    };
  }

  // 2. Match against Scout's local/mesh agent catalog using explicit scoutActorId or non-custodian profile.
  const candidates: (string | undefined)[] = [];
  if (scoutActorId && scoutActorId !== operatorId) candidates.push(scoutActorId);
  if (externalProfile && !claim.isCustodian) candidates.push(externalProfile);
  const matched = matchCatalogAgent(candidates, catalog);
  if (matched) {
    return resolvedFromCatalogEntry(matched, claim, catalog);
  }

  // 3. Explicit Scout agent ID not currently in the live catalog: keep it as an agent, never collapse to "You".
  if (scoutActorId && scoutActorId !== operatorId) {
    const ownerId = claim.scoutOwnerId ?? (claim.actingForOperator ? operatorId : undefined);
    const ownerLabel = ownerId === operatorId ? operatorLabel : undefined;
    return {
      key: `agent:${scoutActorId}`,
      kind: "agent",
      label: fallbackAgentLabel(scoutActorId),
      detail: `${scoutActorId} · ${externalActorId}`,
      agentId: scoutActorId,
      ...(ownerId ? { ownerId } : {}),
      ...(ownerLabel ? { ownerLabel } : {}),
      adapter: claim.adapter,
    };
  }

  // 4. Scout custodian / bridge plumbing (e.g. automated claim/release/probe): attribute to Scout, not "You".
  if (claim.isCustodian) {
    return {
      key: `system:${claim.adapter}:custodian`,
      kind: "system",
      label: custodianLabel,
      detail: externalActorId,
      ...(claim.actingForOperator ? { ownerId: operatorId, ownerLabel: operatorLabel } : {}),
      adapter: claim.adapter,
    };
  }

  // 5. Non-custodian profile acting under the operator's external account (e.g. `+session-a4adec70`, `+reviewer`).
  if (claim.actingForOperator && externalProfile) {
    const mappedName = nonEmpty(claim.externalName) ?? nonEmpty(catalog.externalNames?.[externalActorId]);
    const label = mappedName ?? fallbackAgentLabel(externalProfile);
    return {
      key: `agent:${externalActorId}`,
      kind: "agent",
      label,
      detail: externalActorId,
      ownerId: operatorId,
      ownerLabel: operatorLabel,
      adapter: claim.adapter,
    };
  }

  // 6. Operator directly (no agent, no custodian, no non-custodian profile).
  if (claim.actingForOperator) {
    return {
      key: "operator",
      kind: "operator",
      label: operatorLabel,
      detail: externalActorId,
      adapter: claim.adapter,
    };
  }

  // 7. External person (or an external person's profiled agent/bot).
  const ownerName = nonEmpty(catalog.externalNames?.[externalOwnerId]) ?? fallbackExternalPrincipalLabel(externalOwnerId);
  const actorName = nonEmpty(claim.externalName) ?? nonEmpty(catalog.externalNames?.[externalActorId]);
  if (externalProfile) {
    const profileLabel = actorName ?? fallbackAgentLabel(externalProfile);
    return {
      key: `person:${externalActorId}`,
      kind: "person",
      label: `${profileLabel} via ${ownerName}`,
      detail: externalActorId,
      ownerLabel: ownerName,
      adapter: claim.adapter,
    };
  }
  return {
    key: `person:${externalOwnerId}`,
    kind: "person",
    label: actorName ?? ownerName,
    detail: externalActorId,
    adapter: claim.adapter,
  };
}

/** Convenience helper: run an adapter's `extractClaim` and resolve against Scout's catalog. */
export function resolveAdapterActor<TRaw, TContext>(
  adapter: ActorAttributionAdapter<TRaw, TContext>,
  raw: TRaw,
  context: TContext,
  catalog: ActorIdentityCatalog,
): ResolvedActorIdentity | null {
  const claim = adapter.extractClaim(raw, context);
  return resolveActorIdentity(claim, catalog);
}
