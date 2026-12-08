import {
  type PrincipalAccessTarget, type ScoutPrincipal, type TurnCredentialClaims, TurnCredentialError,
} from "@openscout/protocol";
import type { OperatorHubStore } from "./operator-hub.js";
import type { RuntimeHttpHeaders, RuntimeHttpRequestLike } from "./portable-types.js";
import { transportPrincipal } from "./transport-principal.js";
import { meshRouteTierFor } from "./mesh-route-matrix.js";

export class PrincipalAccessError extends Error {
  constructor(readonly code: string, readonly status = 403) { super(code); }
}

export function presentedTurn(headers: RuntimeHttpHeaders): string | undefined {
  const explicit = headers["x-openscout-turn-credential"];
  const auth = headers.authorization;
  const values = Array.isArray(auth) ? auth : [auth];
  if (explicit === undefined && !values.some(v => typeof v === "string" && /^\s*(?:bearer\s+)?st1(?:\.|\s|$)/i.test(v))) return undefined;
  if (explicit !== undefined && auth === undefined && typeof explicit === "string" && explicit.startsWith("st1.")) return explicit;
  if (explicit === undefined && typeof auth === "string") {
    const match = /^Bearer (st1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(auth);
    if (match) return match[1];
  }
  throw new PrincipalAccessError("malformed_turn_credential", 401);
}

export type BrokerPolicyOperation = "task-reply" | "reaction" | "proposal" | "repo-read";
function operation(method: string, pathname: string): BrokerPolicyOperation | undefined {
  if (method === "POST" && pathname === "/v1/messages/reply") return "task-reply";
  if (method === "POST" && (pathname === "/v1/message-reactions" || pathname === "/v1/message-reactions/remove")) return "reaction";
  if (method === "POST" && pathname === "/v1/hub/proposals") return "proposal";
  if (method === "GET" && pathname === "/v1/repo-diff/worktree") return "repo-read";
}
/**
 * Routes a policy-managed principal keeps without an explicit rule: the public
 * node card and enrollment handshake, health, and the local Hub (which applies
 * its own local-only and operator checks) so a limited client can still see
 * and propose its policy. Everything else is denied by default.
 */
export function principalOpenRoute(method: string, pathname: string): boolean {
  if (pathname === "/v1/hub" || pathname.startsWith("/v1/hub/")) return true;
  if (method === "GET" && pathname === "/health") return true;
  return meshRouteTierFor(method, pathname) === "public";
}

export function brokerPrincipalAccess(request: RuntimeHttpRequestLike, pathname: string, store?: OperatorHubStore,
  verify?: (token: unknown) => TurnCredentialClaims) {
  const established = transportPrincipal(request.transportContext);
  // The gate may already have verified this bearer in protected-ingress mode.
  // Retain the underlying process cap as well as the turn's narrower identity.
  const transport = request.transportContext?.transport;
  const carrier = established?.kind === "turn" && (transport === "loopback" || transport === "unix-socket")
    ? { kind: "local_process" as const, transport } : established;
  const token = presentedTurn(request.headers);
  const checkTurn = () => {
    if (!verify) throw new PrincipalAccessError("turn_credentials_unavailable", 503);
    try { return verify(token); } catch (error) {
      throw new PrincipalAccessError(error instanceof TurnCredentialError ? error.code : "invalid_turn_credential", 401);
    }
  };
  let claims: TurnCredentialClaims | undefined;
  if (token !== undefined) {
    if (carrier?.kind !== "local_process" || !request.transportContext
      || !["loopback", "unix-socket"].includes(request.transportContext.transport)
      || request.transportContext.operator || request.transportContext.peer || request.transportContext.guest || request.transportContext.scoped
      || request.headers.origin !== undefined || request.headers["x-openscout-forwarded-node-id"] !== undefined) throw new PrincipalAccessError("turn_requires_direct_local_transport");
    claims = checkTurn();
    if (established?.kind === "turn" && established.id !== claims.id) throw new PrincipalAccessError("turn_credential_mismatch");
    const { id, issuerKeyId, nodeId, agentId, invocationId, flightId } = claims;
    request.transportContext = { ...request.transportContext, principal: { kind: "turn", id, issuerKeyId, nodeId, agentId, invocationId, flightId } };
  } else if (established?.kind === "turn") {
    // A turn without its live verifier cannot be replayed by an in-process adapter.
    throw new PrincipalAccessError("turn_credential_required");
  }
  const principal = transportPrincipal(request.transportContext);
  const principals = [carrier, ...(claims ? [principal] : [])].filter((p): p is ScoutPrincipal => !!p);
  const op = operation(request.method ?? "GET", pathname);
  if (claims && (!op || op === "repo-read")) throw new PrincipalAccessError("turn_route_not_allowed");
  // Public bootstrap stays reachable for unidentified callers; only
  // policy-evaluated operations require a verified principal.
  if (!principal && op && store?.policies().length) throw new PrincipalAccessError("verified_principal_required");
  // A principal under an operator policy is limited to what its rules allow.
  // Routes the policy cannot evaluate are denied by default, not left open.
  const managed = () => principals.some(p => store?.managed(p));
  if (!op && managed() && !principalOpenRoute(request.method ?? "GET", pathname))
    throw new PrincipalAccessError("principal_route_not_allowed");
  return {
    principal, claims,
    restricted: () => !!claims || managed(),
    permits(target: PrincipalAccessTarget): boolean {
      // Bodies can arrive slowly. Re-check the flight and latest operator policy
      // after parsing and immediately before the effect, not just at HTTP entry.
      if (claims && !checkTurn().scope.includes(target.action)) return false;
      return principals.every(p => store?.permits(p, target) !== false);
    },
  };
}
