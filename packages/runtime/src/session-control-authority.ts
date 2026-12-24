import type { ScoutAttribution, ScoutPrincipal } from "@openscout/protocol";
import type { RuntimeHttpRequestLike, RuntimeRequestTransportContext } from "./portable-types.js";
import { brokerAttributionFor, brokerAttributionRequiresOperator } from "./broker-attribution.js";
import { transportPrincipal } from "./transport-principal.js";

/**
 * Three-tier authority model for universal session control:
 * - `guest`: bounded collaborator, remote non-operator, scoped device, or
 *   lower-scoped local agent (`st1` turn credential or managed operator policy).
 * - `local_operator`: trusted-local dev fleet parity (verified local operator
 *   or an unrestricted live local dev session on the same host).
 * - `superuser`: explicit elevated cryptographic proof backed by a non-agent-
 *   readable root (macOS Keychain ACL, Secure Enclave, or signed-binary XPC
 *   audit token — never a plaintext file readable by same-UID shells).
 */
export type SessionControlAuthorityTier = "guest" | "local_operator" | "superuser";

export type SuperuserProofKind = "keychain_acl" | "xpc_audit_token" | "secure_enclave";

export interface SuperuserProof {
  kind: SuperuserProofKind;
  token: string;
  issuedAt?: number;
  expiresAt?: number;
  subject?: string;
}

export type SuperuserProofVerification =
  | { valid: true; subject: string; kind: SuperuserProofKind; expiresAt?: number }
  | { valid: false; reason: string };

export type SuperuserProofVerifier = (
  proof: SuperuserProof,
  context: RuntimeRequestTransportContext,
) => Promise<SuperuserProofVerification> | SuperuserProofVerification;

export interface SessionControlAuthorityDecision {
  allowed: boolean;
  tier: SessionControlAuthorityTier;
  principal?: ScoutPrincipal;
  attribution?: ScoutAttribution;
  requesterSessionId?: string;
  /** Whether leased live-desktop GUI fallbacks may run for this request. */
  allowUiFallback: boolean;
  /** Whether elevated trust/policy mutations are permitted by this proof. */
  allowPolicyMutation: boolean;
  /** True when the caller is a verified control-tier remote mesh peer. */
  remoteControlPeer: boolean;
  denialCode?: "forbidden" | "superuser_required" | "invalid_superuser_proof" | "person_actor_spoof";
  denialDetail?: string;
}

export interface ResolveSessionControlAuthorityInput {
  request: RuntimeHttpRequestLike;
  operatorActorId: string;
  personActorIds?: ReadonlySet<string>;
  restricted: boolean;
  mesh: boolean;
  forwardedNodeId?: string;
  /** Optional explicit caller session identity (e.g. local agent invoking control). */
  callerSessionId?: string;
  /** Optional claimed agent actor id (never allowed to spoof person actors). */
  claimedActorId?: string;
  /** Verifies that a local callerSessionId corresponds to a live unrestricted local session. */
  isVerifiedLocalSession?: (sessionId: string) => boolean;
  /** Optional cryptographic verifier for Tier 3 superuser proofs. */
  verifySuperuserProof?: SuperuserProofVerifier;
}

function headerValue(headers: RuntimeHttpRequestLike["headers"], name: string): string | undefined {
  const raw = headers[name.toLowerCase()];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Parse an optional structured Tier 3 superuser proof from request headers.
 * Rejects plaintext-file or unknown proof kinds fail-closed.
 */
export function parseSuperuserProofHeader(headers: RuntimeHttpRequestLike["headers"]): SuperuserProof | null {
  const rawKind = headerValue(headers, "x-openscout-superuser-proof-kind");
  const token = headerValue(headers, "x-openscout-superuser-proof");
  if (!rawKind && !token) return null;
  if (!token) return null;
  if (rawKind !== "keychain_acl" && rawKind !== "xpc_audit_token" && rawKind !== "secure_enclave") {
    return null;
  }
  return { kind: rawKind, token };
}

/**
 * Evaluate the 3-tier authority model against verified transport provenance and
 * existing broker principal access state.
 */
export async function resolveSessionControlAuthority(
  input: ResolveSessionControlAuthorityInput,
): Promise<SessionControlAuthorityDecision> {
  const ctx = input.request.transportContext;
  const principal = transportPrincipal(ctx);
  const deny = (
    denialCode: SessionControlAuthorityDecision["denialCode"],
    denialDetail: string,
    tier: SessionControlAuthorityTier = "guest",
  ): SessionControlAuthorityDecision => ({
    allowed: false,
    tier,
    principal,
    allowUiFallback: false,
    allowPolicyMutation: false,
    remoteControlPeer: false,
    denialCode,
    denialDetail,
  });

  if (!ctx || ctx.guest || ctx.scoped || input.request.headers.origin !== undefined || input.restricted) {
    return deny("forbidden", "Caller principal is guest, scoped, browser-origin, or policy-restricted.");
  }

  if (input.mesh) {
    if (ctx.peer?.tier !== "control" || !ctx.peer.keyId) {
      return deny("forbidden", "Mesh session control requires a verified control-tier peer.");
    }
    const attribution = brokerAttributionFor({ context: ctx, unverifiedPeer: true });
    return {
      allowed: true,
      tier: "guest",
      principal,
      attribution,
      allowUiFallback: false,
      allowPolicyMutation: false,
      remoteControlPeer: true,
    };
  }

  // Local routes must arrive directly over loopback or unix-socket without peer or forwarding hops.
  if (!["loopback", "unix-socket"].includes(ctx.transport) || ctx.peer || input.forwardedNodeId) {
    return deny("forbidden", "Local session control requires a direct local transport.");
  }

  const headerProof = parseSuperuserProofHeader(input.request.headers);
  const hasAnySuperuserHeader = Boolean(
    headerValue(input.request.headers, "x-openscout-superuser-proof")
    || headerValue(input.request.headers, "x-openscout-superuser-proof-kind"),
  );
  if (hasAnySuperuserHeader) {
    if (!headerProof || !input.verifySuperuserProof) {
      return deny("invalid_superuser_proof", "Superuser proof could not be verified on this host.");
    }
    const verified = await input.verifySuperuserProof(headerProof, ctx);
    if (!verified.valid) {
      return deny("invalid_superuser_proof", `Superuser proof rejected: ${verified.reason}`);
    }
    return {
      allowed: true,
      tier: "superuser",
      principal,
      attribution: {
        actorId: input.operatorActorId,
        rootActorId: input.operatorActorId,
        source: "local-admin",
      },
      allowUiFallback: true,
      allowPolicyMutation: true,
      remoteControlPeer: false,
    };
  }

  // Verified local operator surface (signed operator header / local admin).
  if (brokerAttributionRequiresOperator(ctx)) {
    const callerSessionId = input.callerSessionId?.trim()
      || headerValue(input.request.headers, "x-openscout-caller-session-id");
    return {
      allowed: true,
      tier: "local_operator",
      principal,
      attribution: {
        actorId: input.operatorActorId,
        rootActorId: input.operatorActorId,
        source: "local-admin",
      },
      ...(callerSessionId ? { requesterSessionId: callerSessionId } : {}),
      allowUiFallback: true,
      allowPolicyMutation: false,
      remoteControlPeer: false,
    };
  }

  // Tier 2 local dev fleet parity: an unrestricted live local session may control
  // sibling local sessions when it presents a verified live caller session ID
  // and does not spoof a human operator/person actor.
  const callerSessionId = input.callerSessionId?.trim()
    || headerValue(input.request.headers, "x-openscout-caller-session-id");
  if (callerSessionId && input.isVerifiedLocalSession?.(callerSessionId)) {
    const claimed = input.claimedActorId?.trim() || callerSessionId;
    const isPerson = claimed === "operator"
      || claimed === input.operatorActorId
      || Boolean(input.personActorIds?.has(claimed));
    if (isPerson) {
      return deny("person_actor_spoof", "Local sessions cannot spoof person or operator actor IDs.");
    }
    return {
      allowed: true,
      tier: "local_operator",
      principal,
      attribution: {
        actorId: claimed,
        rootActorId: claimed,
        claimedActorId: claimed,
        source: "unverified",
      },
      requesterSessionId: callerSessionId,
      allowUiFallback: true,
      allowPolicyMutation: false,
      remoteControlPeer: false,
    };
  }

  return deny("forbidden", "Session control requires verified local operator or live local session credentials.");
}

/**
 * Prevent direct self-targeting and A -> B -> A control cycles across both
 * actor identities and native session IDs.
 */
export function isSelfTargetedControl(input: {
  targetSessionId: string;
  targetAgentId?: string;
  requesterSessionId?: string;
  actorId?: string;
  rootActorId?: string;
  knownTargetSessionIds?: readonly string[];
}): boolean {
  const targetSessions = new Set<string>(
    [input.targetSessionId, ...(input.knownTargetSessionIds ?? [])]
      .map((s) => s.trim())
      .filter(Boolean),
  );
  const reqSession = input.requesterSessionId?.trim();
  if (reqSession && targetSessions.has(reqSession)) return true;

  const actor = input.actorId?.trim();
  if (actor && targetSessions.has(actor)) return true;

  const targetAgent = input.targetAgentId?.trim();
  if (targetAgent && actor && actor === targetAgent && actor !== "operator") return true;
  if (targetAgent && input.rootActorId?.trim() === targetAgent && targetAgent !== "operator") return true;
  if (reqSession && targetAgent && reqSession === targetAgent) return true;

  return false;
}
