/**
 * Unified Connections projection contract (`scout-connections/1`).
 *
 * Projected directly from existing authoritative runtime records (local node,
 * mesh bind controller, guest grants, known nodes/peers, and operator hub
 * proposals) — never backed by a separate state store.
 */

export const CONNECTIONS_PROTOCOL_VERSION = "scout-connections/1" as const;

export type ConnectionTransportMode = "local" | "guest" | "mesh";

export type ConnectionOperatorScope = "local" | "mesh";

/**
 * Distinguishes operator approval from cryptographic compatibility, transport
 * readiness, and verified traffic:
 * - `requires_reapproval`: approved with a classical-only key refused by strict PQ policy
 * - `waiting_for_transport`: approved locally, waiting for Tailscale TLS to bind
 * - `ready`: approved and reachable over TLS, no authenticated request seen yet
 * - `connected`: approved, reachable, and verified by an authenticated request
 * - `expired`: grant lifetime elapsed
 * - `revoked`: explicitly revoked by the owner
 */
export type ConnectionAssistantReadiness =
  | "requires_reapproval"
  | "waiting_for_transport"
  | "ready"
  | "connected"
  | "expired"
  | "revoked";

export type ConnectionThisMachine = {
  nodeId: string;
  label: string;
  keyId: string | null;
  fingerprint: string | null;
  operatorScope: ConnectionOperatorScope;
  transportMode: ConnectionTransportMode;
  guestTransportActive: boolean;
  /** True when the signed node card already carries a reachable HTTPS endpoint and 64-hex TLS SPKI pin. */
  transportReady: boolean;
  endpoints: string[];
  tlsSpkiFingerprint: string | null;
  mdnsAdvertising: boolean;
  gateMode: string | null;
};

export type ConnectionMachine = {
  id: string;
  label: string;
  local: boolean;
  status: string;
  brokerUrl: string | null;
  keyId: string | null;
  tier: string | null;
  lastSeenAt: number | null;
};

export type ConnectionAssistantAccess = {
  id: string;
  requestId: string;
  label: string;
  actorId: string;
  keyId: string;
  mode: "direct";
  status: "active" | "expired" | "revoked";
  readiness: ConnectionAssistantReadiness;
  allowedTargets: string[];
  postQuantum: boolean;
  ownerHandle: string | null;
  createdAt: number;
  expiresAt: number;
  lastUsedAt: number | null;
  revokedAt: number | null;
};

export type ConnectionPendingProposalSummary = {
  id: string;
  kind: string;
  rationale: string;
  state: string;
};

export type ConnectionAccessSummary = {
  activeAssistantCount: number;
  requiresReapprovalCount: number;
  waitingForTransportCount: number;
  readyAssistantCount: number;
  connectedAssistantCount: number;
  expiredAssistantCount: number;
  revokedAssistantCount: number;
  pendingProposalCount: number;
  pendingProposals: ConnectionPendingProposalSummary[];
};

export type ConnectionAdvancedNetworking = {
  directNetworkingOptedIn: boolean;
  mdnsAdvertising: boolean;
  trustedPeerCount: number;
  pendingEnrollmentCount: number;
};

export type ConnectionsSnapshot = {
  protocol: typeof CONNECTIONS_PROTOCOL_VERSION;
  projectedAt: number;
  thisMachine: ConnectionThisMachine;
  machines: ConnectionMachine[];
  assistants: ConnectionAssistantAccess[];
  access: ConnectionAccessSummary;
  advancedNetworking: ConnectionAdvancedNetworking;
};
