import type { HubSessionMeta } from "./session-hub.js";
import type { TurnCredentialClaims } from "./turn-credentials.js";

type GatewayPrincipal<K extends "oauth" | "agent_token"> = {
  kind: K;
  id: string;
  userId?: string;
  ownerKey: string;
  node: string;
  agentId: string;
};

/**
 * Verified Workload Authorization Grant (RFC 7523 `oauth-wag+jwt`) boundary
 * identity. Carries only stable authorization identifiers (registration id,
 * verified issuer, opaque subject, owner/node/actor); mutable display labels
 * such as `nickname` are intentionally excluded so renames never alter policy
 * matching, subscription identity, or quota accounting.
 */
export type WorkloadGrantPrincipal = {
  kind: "workload_grant";
  id: string;
  issuer: string;
  subject: string;
  userId?: string;
  ownerKey: string;
  node: string;
  agentId: string;
};

/** Identity established at a trusted boundary. Never carries proof material. */
export type ScoutPrincipal =
  | GatewayPrincipal<"oauth">
  | GatewayPrincipal<"agent_token">
  | WorkloadGrantPrincipal
  | { kind: "local_process"; transport: "loopback" | "unix-socket"; pid?: number }
  | { kind: "local_operator" }
  | { kind: "mesh_peer"; keyId: string; tier: "observe" | "control" }
  | { kind: "scoped_device"; networkId: string; deviceId: string; principalId: string }
  | { kind: "guest"; keyId: string; grantId: string }
  | ({ kind: "hub_runner" } & Pick<HubSessionMeta, "hostId" | "spaceId" | "ownerId" | "sessionId">)
  | ({ kind: "turn" } & Pick<TurnCredentialClaims, "id" | "issuerKeyId" | "nodeId" | "agentId" | "invocationId" | "flightId">);

/** The public gateway's wire contract; it cannot assert a local identity. */
export type McpEventPrincipal = Extract<ScoutPrincipal, { kind: "oauth" | "agent_token" | "workload_grant" }>;

export interface McpEventDelivery {
  id: string;
  lease: string;
  subscriptionId: string;
  principal: McpEventPrincipal;
  url: string;
  secret: string;
  previousSecret?: string;
  body: string;
}

export const MCP_EVENTS_PROTOCOL = "2026-07-28";
