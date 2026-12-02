/**
 * Vercel Board adapter implementation of Scout's provider-agnostic
 * `ActorAttributionAdapter` contract.
 *
 * All Vercel Board-specific identity rules live here and nowhere in core:
 * - `vercel:user:<id>+<profile>` splitting
 * - `+scout` (or configured connection profile) custodian detection
 * - `scout.agent` message labels and `handoff.scout.agentId`
 * - `vercelBoardAgentProfile(...)` profile-slug aliasing back to Scout agents
 */

import {
  resolveAdapterActor,
  VERCEL_BOARD_ADAPTER_ID,
  VERCEL_BOARD_DEFAULT_ROLES,
  VERCEL_BOARD_LABELS,
  vercelBoardAgentProfile,
  type ActorAttributionAdapter,
  type ActorIdentityCatalog,
  type ExternalActorClaim,
  type ResolvedActorIdentity,
  type VercelBoardActorRef,
  type VercelBoardHandoff,
  type VercelBoardMirroredMessage,
} from "@openscout/protocol";

export interface VercelBoardAttributionContext {
  operatorPrincipal: string;
  custodianProfile?: string;
  reservedRoles?: readonly string[];
  operatorId?: string;
}

export interface VercelBoardMessageActorInput {
  actor: VercelBoardActorRef | null | undefined;
  labels?: Readonly<Record<string, string>>;
  /** True when the actor performed custodian/system plumbing (e.g. a hand-off claim/release). */
  custodianAction?: boolean;
  /** Explicit Scout agent ID carried by custody/handoff metadata, when present. */
  scoutAgentId?: string | null;
  scoutOwnerId?: string | null;
}

export interface VercelBoardTargetActorInput {
  target: string | null | undefined;
  scoutAgentId?: string | null;
  scoutOwnerId?: string | null;
}

function splitVercelBoardActor(actorId: string): { principal: string; profile: string | null } {
  const plus = actorId.indexOf("+");
  if (plus < 0) return { principal: actorId, profile: null };
  return {
    principal: actorId.slice(0, plus),
    profile: actorId.slice(plus + 1) || null,
  };
}

/**
 * Adapter-owned attribution extractor for Vercel Board `VercelBoardActorRef`
 * records (message authors and hand-off actors).
 */
export const vercelBoardActorRefAdapter: ActorAttributionAdapter<
  VercelBoardMessageActorInput,
  VercelBoardAttributionContext
> = {
  adapterId: VERCEL_BOARD_ADAPTER_ID,
  extractClaim(input, context): ExternalActorClaim | null {
    const actor = input.actor;
    const custodianProfile = context.custodianProfile ?? "scout";
    const operatorId = context.operatorId ?? "operator";
    const labelAgent = input.labels?.[VERCEL_BOARD_LABELS.agent]?.trim() || undefined;
    const explicitScoutAgent = input.scoutAgentId?.trim()
      || (actor?.scoutActorId && actor.scoutActorId !== operatorId ? actor.scoutActorId : undefined)
      || (labelAgent && labelAgent !== operatorId ? labelAgent : undefined);

    if (!actor) {
      if (!explicitScoutAgent) return null;
      return {
        adapter: VERCEL_BOARD_ADAPTER_ID,
        externalActorId: explicitScoutAgent,
        scoutActorId: explicitScoutAgent,
        ...(input.scoutOwnerId ? { scoutOwnerId: input.scoutOwnerId } : {}),
        actingForOperator: true,
      };
    }

    const actingForOperator = Boolean(
      context.operatorPrincipal && actor.principal === context.operatorPrincipal,
    );
    const isCustodianProfile = actor.profile === custodianProfile;
    const labelSaysOperator = labelAgent === operatorId || actor.scoutActorId === operatorId;

    // A custodian write (e.g. automated claim/release/probe as `+scout`) is attributed
    // to Scout unless the message was explicitly authored by the operator or a named agent.
    const isCustodian = Boolean(
      isCustodianProfile && !explicitScoutAgent && (input.custodianAction || !labelSaysOperator),
    );

    const scoutActorId = explicitScoutAgent
      ?? (labelSaysOperator && !isCustodian ? operatorId : undefined);

    return {
      adapter: VERCEL_BOARD_ADAPTER_ID,
      externalActorId: actor.actor,
      externalOwnerId: actor.principal,
      externalProfile: actor.profile,
      ...(scoutActorId ? { scoutActorId } : {}),
      ...(input.scoutOwnerId || actor.scoutOwnerId ? { scoutOwnerId: input.scoutOwnerId ?? actor.scoutOwnerId } : {}),
      actingForOperator,
      isCustodian,
    };
  },
};

/**
 * Adapter-owned attribution extractor for Vercel Board target actor strings
 * (`task.claim.actor`, `task.for`, `handoff.to`).
 */
export const vercelBoardTargetActorAdapter: ActorAttributionAdapter<
  VercelBoardTargetActorInput,
  VercelBoardAttributionContext
> = {
  adapterId: VERCEL_BOARD_ADAPTER_ID,
  extractClaim(input, context): ExternalActorClaim | null {
    const target = input.target?.trim();
    const explicitScoutAgent = input.scoutAgentId?.trim() || undefined;
    if (!target && !explicitScoutAgent) return null;

    const custodianProfile = context.custodianProfile ?? "scout";
    const parsed = target ? splitVercelBoardActor(target) : null;
    const actingForOperator = Boolean(
      parsed && context.operatorPrincipal && parsed.principal === context.operatorPrincipal,
    );
    const isCustodian = Boolean(
      parsed?.profile === custodianProfile && !explicitScoutAgent,
    );

    return {
      adapter: VERCEL_BOARD_ADAPTER_ID,
      externalActorId: target || explicitScoutAgent!,
      ...(parsed ? { externalOwnerId: parsed.principal, externalProfile: parsed.profile } : {}),
      ...(explicitScoutAgent ? { scoutActorId: explicitScoutAgent } : {}),
      ...(input.scoutOwnerId ? { scoutOwnerId: input.scoutOwnerId } : {}),
      actingForOperator,
      isCustodian,
    };
  },
};

/**
 * Enrich a provider-agnostic catalog with Vercel Board's FNV-1a profile slugs
 * (`vercelBoardAgentProfile`) as lookup aliases, keeping Vercel profile syntax
 * strictly inside the Vercel Board adapter.
 */
export function withVercelBoardProfileAliases(
  catalog: ActorIdentityCatalog,
  reservedRoles: readonly string[] = VERCEL_BOARD_DEFAULT_ROLES,
): ActorIdentityCatalog {
  return {
    ...catalog,
    agents: catalog.agents.map((entry) => {
      const aliases = new Set<string>(entry.aliases ?? []);
      aliases.add(vercelBoardAgentProfile(entry.agentId, reservedRoles));
      if (entry.sessionId) aliases.add(vercelBoardAgentProfile(entry.sessionId, reservedRoles));
      if (entry.handle) aliases.add(vercelBoardAgentProfile(entry.handle.replace(/^@+/, ""), reservedRoles));
      return { ...entry, aliases: [...aliases] };
    }),
  };
}

/**
 * Resolve all actor references present in a Vercel Board channel's messages
 * and hand-offs into a map keyed by raw actor/target/scout ID.
 */
export function resolveVercelBoardActors(
  input: {
    messages?: readonly VercelBoardMirroredMessage[];
    handoffs?: readonly VercelBoardHandoff[];
  },
  context: VercelBoardAttributionContext,
  baseCatalog: ActorIdentityCatalog,
): Record<string, ResolvedActorIdentity> {
  const catalog = withVercelBoardProfileAliases(baseCatalog, context.reservedRoles);
  const resolved: Record<string, ResolvedActorIdentity> = {};

  const record = (key: string | null | undefined, identity: ResolvedActorIdentity | null) => {
    const clean = key?.trim();
    if (!clean || !identity) return;
    // Prefer a concrete local agent resolution over a generic fallback when both touch the same raw key.
    const existing = resolved[clean];
    if (!existing || (existing.kind !== "agent" && identity.kind === "agent") || (!existing.roster && identity.roster)) {
      resolved[clean] = identity;
    }
  };

  const custodianProfile = context.custodianProfile ?? "scout";
  const operatorId = context.operatorId ?? "operator";
  for (const message of input.messages ?? []) {
    const labelAgent = message.labels?.[VERCEL_BOARD_LABELS.agent]?.trim();
    const hasDistinctLabelAgent = Boolean(labelAgent && labelAgent !== operatorId);
    const author = resolveAdapterActor(
      vercelBoardActorRefAdapter,
      { actor: message.by, labels: message.labels },
      context,
      catalog,
    );
    // Never let an agent-labeled message overwrite the shared custodian (`+scout`) actor key,
    // otherwise every operator message written via `+scout` inherits that agent's identity.
    if (message.by?.actor && !(message.by.profile === custodianProfile && hasDistinctLabelAgent)) {
      record(message.by.actor, author);
    }
    if (hasDistinctLabelAgent) record(labelAgent, author);
    if (message.by?.scoutActorId && message.by.scoutActorId !== operatorId) record(message.by.scoutActorId, author);

    if (message.task?.claim?.actor) {
      record(
        message.task.claim.actor,
        resolveAdapterActor(vercelBoardTargetActorAdapter, { target: message.task.claim.actor }, context, catalog),
      );
    }
    if (message.task?.for) {
      record(
        message.task.for,
        resolveAdapterActor(vercelBoardTargetActorAdapter, { target: message.task.for }, context, catalog),
      );
    }
  }

  for (const handoff of input.handoffs ?? []) {
    const isCustodianAction = handoff.kind === "claimed" || handoff.kind === "released" || handoff.kind === "assigned";
    if (handoff.actor) {
      const actorResolved = resolveAdapterActor(
        vercelBoardActorRefAdapter,
        { actor: handoff.actor, custodianAction: isCustodianAction },
        context,
        catalog,
      );
      record(handoff.actor.actor, actorResolved);
      if (handoff.actor.scoutActorId) record(handoff.actor.scoutActorId, actorResolved);
    }
    if (handoff.to || handoff.scout?.agentId) {
      const targetResolved = resolveAdapterActor(
        vercelBoardTargetActorAdapter,
        {
          target: handoff.to,
          scoutAgentId: handoff.scout?.agentId,
          scoutOwnerId: handoff.scout?.ownerId,
        },
        context,
        catalog,
      );
      if (handoff.to) record(handoff.to, targetResolved);
      if (handoff.scout?.agentId) record(handoff.scout.agentId, targetResolved);
    }
  }

  return resolved;
}
