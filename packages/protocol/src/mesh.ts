import type { AdvertiseScope, MetadataMap, ScoutId } from "./common.js";

export const OPENSCOUT_MESH_PROTOCOL_VERSION = 1;
// mesh/1 requires end-to-end Scout peer proofs; mesh/0 silently lost provenance.
export const OPENSCOUT_IROH_MESH_ALPN = "openscout/mesh/1";
/** The relay a host bridge holds its outbound connection to: the bridge's transport, not a connector URL. */
export const DEFAULT_OPENSCOUT_MESH_RELAY_URL = "https://mcp.oscout.net";
/** The hosted MCP endpoint people add as a connector. The relay origin above still accepts clients as a legacy origin. */
export const OPENSCOUT_HOSTED_MCP_URL = "https://mcp.openscout.app";
export const DEFAULT_OPENSCOUT_MESH_RENDEZVOUS_URL = "https://mesh.oscout.net";
export const DEFAULT_OPENSCOUT_MOBILE_PAIRING_RELAY_URL = "wss://mesh.oscout.net/v1/relay";

export type NodeMeshEntrypoint =
  | IrohMeshEntrypoint
  | CloudflareTunnelMeshEntrypoint
  | HttpMeshEntrypoint
  | MobilePairingMeshEntrypoint;

export interface IrohMeshEntrypoint {
  kind: "iroh";
  endpointId: string;
  endpointAddr: unknown;
  alpn: typeof OPENSCOUT_IROH_MESH_ALPN;
  bridgeProtocolVersion: typeof OPENSCOUT_MESH_PROTOCOL_VERSION;
  lastSeenAt?: number;
  expiresAt?: number;
  metadata?: MetadataMap;
}

export interface CloudflareTunnelMeshEntrypoint {
  kind: "cloudflare_tunnel";
  url: string;
  lastSeenAt?: number;
  expiresAt?: number;
  metadata?: MetadataMap;
}

export interface HttpMeshEntrypoint {
  kind: "http";
  url: string;
  lastSeenAt?: number;
  expiresAt?: number;
  metadata?: MetadataMap;
}

export interface MobilePairingMeshEntrypoint {
  kind: "mobile_pairing";
  relay: string;
  fallbackRelays?: string[];
  room: string;
  publicKey: string;
  expiresAt: number;
  lastSeenAt?: number;
  metadata?: MetadataMap;
}

export type TrustedPeerTier = "observe" | "control";

export type TrustedPeerGrantChannel = "sas" | "github" | "ssh";

/**
 * A trusted key on hold: its node now proves another trusted key, so this one
 * is not used to send or to authenticate. It is kept so the operator can
 * restore it or revoke it.
 */
export interface TrustedPeerHold {
  at: number;
  /** The node's key in use when this one was put on hold. */
  inUseKeyId: string;
  /** The peer presented the other key, or the node was trusted again under it. */
  reason: "presented-other-key" | "re-enrolled";
}

// A peer this node has enrolled into its trust cone (see
// docs/proposals/mesh-trust-cone.md §6). All enrollment channels produce the
// same artifact; revocation is soft via `revokedAt`.
export interface TrustedPeerRecord {
  /** Canonical machine identity: full SHA-256 hex of the DER public key. */
  keyId: string;
  /** Base64 DER spki Ed25519 public key. */
  publicKey: string;
  /** Short `osc1:xxxx-xxxx` form — display-only, never an identity key. */
  fingerprint: string;
  /** Remote node's runtime id, when known. */
  nodeId?: ScoutId;
  label: string;
  tier: TrustedPeerTier;
  grantedVia: TrustedPeerGrantChannel;
  grantedAt: number;
  expiresAt?: number;
  revokedAt?: number;
  lastSeenAt?: number;
  /**
   * §11.2 durable TLS pin: SHA-256 hex of the peer TLS certificate's
   * SubjectPublicKeyInfo DER, copied from the peer's verified signed card at
   * enrollment. Absent for Tailscale-path peers and pre-P1.5 enrollments.
   */
  tlsSpkiFingerprint?: string;
  /** Set while the key is on hold. Revocation is separate (`revokedAt`). */
  hold?: TrustedPeerHold;
  metadata?: MetadataMap;
}

export interface NodeDefinition {
  id: ScoutId;
  meshId: ScoutId;
  name: string;
  hostName?: string;
  advertiseScope: AdvertiseScope;
  brokerUrl?: string;
  webUrl?: string;
  /**
   * The node's named web doorway (e.g. `m1.scout.local`), matching the edge's
   * advertisedHost. `*.scout.local` names resolve to 127.0.0.1 on every LAN
   * machine; the local edge recognizes them as peer doorways and proxies to
   * this node's reachable route, so the name is a stable way to open a peer's
   * Scout regardless of its current address.
   */
  webHost?: string;
  meshEntrypoints?: NodeMeshEntrypoint[];
  tailnetName?: string;
  capabilities?: string[];
  labels?: string[];
  /**
   * The Scout release this node runs, and the commit it was built from. The node
   * states both itself; read them with `readScoutNodeBuild`. Absent from nodes
   * older than these fields, which means unknown.
   */
  version?: string;
  buildSha?: string;
  metadata?: MetadataMap;
  lastSeenAt?: number;
  registeredAt: number;
}

export interface OpenScoutMeshPresence {
  v: typeof OPENSCOUT_MESH_PROTOCOL_VERSION;
  meshId: ScoutId;
  nodeId: ScoutId;
  nodeName: string;
  issuedAt: number;
  expiresAt: number;
  entrypoints: NodeMeshEntrypoint[];
  signature?: {
    algorithm: "ed25519";
    keyId: string;
    value: string;
  };
  metadata?: MetadataMap;
}

export interface OpenScoutMeshPresenceRecord extends OpenScoutMeshPresence {
  observedAt: number;
}

export interface OpenScoutMeshRendezvousList {
  v: typeof OPENSCOUT_MESH_PROTOCOL_VERSION;
  meshId: ScoutId;
  nodes: OpenScoutMeshPresenceRecord[];
}

export function buildUnsignedMeshPresence(input: {
  node: Pick<NodeDefinition, "id" | "meshId" | "name">;
  entrypoints: NodeMeshEntrypoint[];
  issuedAt?: number;
  ttlMs?: number;
  metadata?: MetadataMap;
}): OpenScoutMeshPresence {
  const issuedAt = input.issuedAt ?? Date.now();
  const ttlMs = input.ttlMs ?? 60_000;
  return {
    v: OPENSCOUT_MESH_PROTOCOL_VERSION,
    meshId: input.node.meshId,
    nodeId: input.node.id,
    nodeName: input.node.name,
    issuedAt,
    expiresAt: issuedAt + ttlMs,
    entrypoints: input.entrypoints,
    ...(input.metadata ? { metadata: input.metadata } : {}),
  };
}
