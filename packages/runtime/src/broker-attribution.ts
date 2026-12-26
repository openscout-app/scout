import { actorDirectory } from "./registry.js";
import { transportPrincipal } from "./transport-principal.js";
import type { AgentEndpoint, MetadataMap, ScoutAttribution, ScoutAttributionVia } from "@openscout/protocol";
import type { RuntimeSnapshot } from "./scout-dispatcher.js";
import type { RuntimeRequestTransportContext } from "./portable-types.js";

/**
 * Reserved id of old records whose sender was not proven. The runtime no
 * longer records it; readers of history still see it.
 */
export const UNAUTHENTICATED_LOCAL_ACTOR_ID = "local-unverified";

export const SENDER_UNVERIFIED_DETAIL =
  "Send a named agent sender (for example your agent id), or run from the operator's terminal so the request is signed.";

/** A request whose sender cannot be proven or named. Routes answer 403 sender_unverified. */
export class SenderUnverifiedError extends Error {
  readonly status = 403;
  readonly code = "sender_unverified";
  readonly detail = SENDER_UNVERIFIED_DETAIL;
  constructor(readonly claimedActorId?: string) {
    super(`sender_unverified: ${SENDER_UNVERIFIED_DETAIL}`);
    this.name = "SenderUnverifiedError";
  }
}

function normalizeAttributionVia(raw: unknown): ScoutAttributionVia | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const v = raw as Record<string, unknown>;
  const out: ScoutAttributionVia = {};
  if (typeof v.shareId === "string" && v.shareId.trim()) out.shareId = v.shareId.trim();
  if (typeof v.shareRevision === "number" && Number.isInteger(v.shareRevision) && v.shareRevision > 0) {
    out.shareRevision = v.shareRevision;
  }
  if (typeof v.grantId === "string" && v.grantId.trim()) out.grantId = v.grantId.trim();
  if (typeof v.grantIssuerId === "string" && v.grantIssuerId.trim()) out.grantIssuerId = v.grantIssuerId.trim();
  if (typeof v.deviceId === "string" && v.deviceId.trim()) out.deviceId = v.deviceId.trim();
  return Object.keys(out).length > 0 ? out : undefined;
}

export function brokerAttributionFor(input: {
  claimedActorId?: string;
  context?: RuntimeRequestTransportContext;
  personActorIds?: ReadonlySet<string>;
  parent?: ScoutAttribution;
  unverifiedPeer?: boolean;
  via?: ScoutAttributionVia;
}): ScoutAttribution {
  const claimed = input.claimedActorId?.trim() || undefined;
  if (claimed === UNAUTHENTICATED_LOCAL_ACTOR_ID) throw new SenderUnverifiedError(claimed);
  const person = claimed === "operator" || Boolean(claimed && input.personActorIds?.has(claimed));
  const principal = transportPrincipal(input.context);
  const operator = !input.unverifiedPeer && principal?.kind === "local_operator" && brokerAttributionRequiresOperator(input.context);
  const source = operator ? "local-admin" : principal?.kind === "scoped_device" ? "scoped" : principal?.kind === "turn" ? "turn" : "unverified";
  const peerKeyId = principal?.kind === "mesh_peer" ? principal.keyId : undefined;
  // A mesh signature authenticates a machine, not the actor name it carries.
  // Keep the forwarded name as unverified attribution; never default it to a person.
  let actorId: string;
  if (principal?.kind === "scoped_device") actorId = principal.principalId;
  else if (principal?.kind === "guest") actorId = principal.keyId;
  else if (principal?.kind === "hub_runner") actorId = principal.hostId;
  else if (principal && "agentId" in principal) actorId = principal.agentId;
  else if (operator) {
    if (person && claimed !== "operator") throw new SenderUnverifiedError(claimed);
    actorId = claimed ?? "operator";
  } else if (peerKeyId || input.unverifiedPeer) {
    const named = claimed ?? peerKeyId;
    if (!named) throw new SenderUnverifiedError();
    actorId = named;
  } else {
    if (person || !claimed) throw new SenderUnverifiedError(claimed);
    actorId = claimed;
  }
  const rootPeerKeyId = input.parent?.rootPeerKeyId ?? peerKeyId;
  const via = normalizeAttributionVia(input.via) ?? normalizeAttributionVia(input.parent?.via);
  return {
    actorId,
    rootActorId: input.parent?.rootActorId ?? actorId,
    source,
    ...(claimed && claimed !== actorId ? { claimedActorId: claimed } : {}),
    ...(peerKeyId ? { peerKeyId } : {}),
    ...(rootPeerKeyId ? { rootPeerKeyId } : {}),
    ...(via ? { via } : {}),
  };
}

export function brokerAttributionFromMetadata(metadata: MetadataMap | undefined): ScoutAttribution | undefined {
  const value = metadata?.attribution as Partial<ScoutAttribution> | undefined;
  if (!value || typeof value.actorId !== "string" || !value.actorId.trim()
    || typeof value.rootActorId !== "string" || !value.rootActorId.trim()
    || !["local-admin", "scoped", "system", "unverified", "turn"].includes(value.source ?? "")) return undefined;
  const via = normalizeAttributionVia(value.via);
  return {
    actorId: value.actorId,
    rootActorId: value.rootActorId,
    source: value.source as ScoutAttribution["source"],
    ...(typeof value.claimedActorId === "string" && value.claimedActorId.trim() ? { claimedActorId: value.claimedActorId } : {}),
    ...(typeof value.peerKeyId === "string" && value.peerKeyId.trim() ? { peerKeyId: value.peerKeyId } : {}),
    ...(typeof value.rootPeerKeyId === "string" && value.rootPeerKeyId.trim() ? { rootPeerKeyId: value.rootPeerKeyId } : {}),
    ...(via ? { via } : {}),
  };
}

/** Endpoint metadata: verified mesh keys whose requests started, woke or reached this session. */
export const MESH_PEER_KEYS_METADATA_KEY = "meshPeerKeyIds";

export function endpointMeshPeerKeyIds(endpoint: Pick<AgentEndpoint, "metadata"> | undefined): string[] {
  const value = endpoint?.metadata?.[MESH_PEER_KEYS_METADATA_KEY];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0) : [];
}

/** Add keys to an endpoint; returns the same object when there is nothing to add. */
export function withMeshPeerKeyIds(endpoint: AgentEndpoint, keyIds: ReadonlyArray<string | undefined>): AgentEndpoint {
  const known = endpointMeshPeerKeyIds(endpoint);
  const next = [...new Set([...known, ...keyIds.filter((keyId): keyId is string => Boolean(keyId))])].sort();
  if (next.length === known.length) return endpoint;
  return { ...endpoint, metadata: { ...endpoint.metadata, [MESH_PEER_KEYS_METADATA_KEY]: next } };
}

export function brokerPersonActorIds(snapshot: RuntimeSnapshot): ReadonlySet<string> {
  return new Set(Object.values(actorDirectory(snapshot.actors ?? {})).filter(actor => actor.kind === "person").map(actor => actor.id));
}

export function brokerAttributionRequiresOperator(context: RuntimeRequestTransportContext | undefined): boolean {
  return !!context && (context.transport === "loopback" || context.transport === "unix-socket")
    && transportPrincipal(context)?.kind === "local_operator";
}

export function brokerAttributionParentForRef(snapshot: RuntimeSnapshot, raw: string): ScoutAttribution | undefined {
  const ref = raw.replace(/^ref:/, "");
  const direct = snapshot.invocations?.[ref];
  if (direct) return brokerAttributionFromMetadata(direct.metadata);
  const directFlight = snapshot.flights?.[ref];
  if (directFlight) return brokerAttributionFromMetadata(snapshot.invocations?.[directFlight.invocationId]?.metadata);
  const binding = Object.values(snapshot.bindings ?? {}).find(item => item.externalThreadId === ref || item.id === ref);
  const bindingInvocationId = binding?.metadata?.invocationId;
  if (typeof bindingInvocationId === "string") return brokerAttributionFromMetadata(snapshot.invocations?.[bindingInvocationId]?.metadata);
  const candidates = Object.values(snapshot.flights ?? {}).filter(item => item.id === ref
    || (ref.length >= 8 && item.id.endsWith(ref)) || item.invocationId === ref
    || item.metadata?.bindingRef === ref || (binding && item.invocationId === binding.metadata?.invocationId));
  if (candidates.length === 1) return brokerAttributionFromMetadata(snapshot.invocations?.[candidates[0]!.invocationId]?.metadata);
  const message = snapshot.messages?.[ref];
  if (message) {
    const invocation = Object.values(snapshot.invocations ?? {}).find(item => item.messageId === message.id);
    return brokerAttributionFromMetadata(invocation?.metadata ?? message.metadata);
  }
  const record = snapshot.collaborationRecords?.[ref];
  if (record) return brokerAttributionFromMetadata(record.metadata);
  if (ref.startsWith("msg-request-")) return brokerAttributionParentForRef(snapshot, ref.replace(/^msg-request-/, "inv-request-"));
  return undefined;
}
