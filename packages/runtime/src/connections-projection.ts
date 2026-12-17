import {
  CONNECTIONS_PROTOCOL_VERSION,
  type ConnectionAssistantAccess,
  type ConnectionAssistantReadiness,
  type ConnectionMachine,
  type ConnectionOperatorScope,
  type ConnectionsSnapshot,
  type ConnectionTransportMode,
  type HubProposal,
  type NodeDefinition,
} from "@openscout/protocol";

import { guestGrantStatus, type GuestGrantRecord } from "./guest-access.js";
import type { MeshBindState } from "./mesh-bind-controller.js";
import { visibleMeshNodes } from "./mesh-peer-filter.js";
import { nodeFingerprint, type SignedNodeCard } from "./node-identity.js";
import { classicalCryptoAllowed } from "./post-quantum-policy.js";

export type ConnectionPeerRecord = {
  keyId: string;
  label?: string | null;
  nodeId?: string | null;
  tier?: string | null;
  lastSeenAt?: number | null;
};

const CONNECTION_PROPOSAL_KINDS = new Set([
  "guest-revoke",
  "host-enroll",
  "host-revoke",
  "access-rule",
  "principal-policy",
]);

function isTransportReadyFromCard(endpoints: readonly string[], tlsSpkiFingerprint: string | null): boolean {
  if (!tlsSpkiFingerprint || !/^[a-f0-9]{64}$/.test(tlsSpkiFingerprint)) return false;
  return endpoints.some((endpoint) => endpoint.startsWith("https://"));
}

export function projectAssistantReadiness(
  grant: GuestGrantRecord,
  transportReady: boolean,
  now: number,
  requirePostQuantum = !classicalCryptoAllowed(process.env, now),
): ConnectionAssistantReadiness {
  const status = guestGrantStatus(grant, now);
  if (status === "revoked") return "revoked";
  if (status === "expired") return "expired";
  if (requirePostQuantum && !grant.pqPublicKey) return "requires_reapproval";
  if (!transportReady) return "waiting_for_transport";
  return grant.lastUsedAt !== null ? "connected" : "ready";
}

export type ConnectionsProjectionInput = {
  now?: number;
  requirePostQuantum?: boolean;
  localNode: NodeDefinition;
  nodes: readonly NodeDefinition[];
  bindState?: Partial<MeshBindState> | null;
  nodeCard?: SignedNodeCard | null;
  gateMode?: string | null;
  trustedPeers?: readonly ConnectionPeerRecord[];
  pendingEnrollments?: number;
  guestGrants?: readonly GuestGrantRecord[];
  proposals?: readonly HubProposal[];
};

export function projectConnectionsSnapshot(input: ConnectionsProjectionInput): ConnectionsSnapshot {
  const now = input.now ?? Date.now();
  const bind = input.bindState ?? null;
  const card = input.nodeCard ?? null;

  const endpoints = card?.endpoints?.length
    ? [...card.endpoints]
    : bind?.endpoints?.length
      ? [...bind.endpoints]
      : input.localNode.brokerUrl
        ? [input.localNode.brokerUrl]
        : [];

  const tlsSpkiFingerprint = card?.tls?.spkiFingerprint ?? bind?.tlsSpkiFingerprint ?? null;
  const transportReady = isTransportReadyFromCard(endpoints, tlsSpkiFingerprint);

  const operatorScope: ConnectionOperatorScope = bind?.scope === "mesh"
    ? "mesh"
    : bind?.scope === "local"
      ? "local"
      : input.localNode.advertiseScope === "mesh"
        ? "mesh"
        : "local";

  const transportMode: ConnectionTransportMode = bind?.transportMode
    ?? (operatorScope === "mesh"
      ? "mesh"
      : transportReady
        ? "guest"
        : "local");

  const guestTransportActive = Boolean(bind?.guestTransportActive ?? (transportMode === "guest"));
  const mdnsAdvertising = Boolean(bind?.mdnsAdvertising ?? false);
  const keyId = card?.keyId ?? null;
  const fingerprint = card?.publicKey ? nodeFingerprint(card.publicKey) : null;

  const thisMachine = {
    nodeId: input.localNode.id,
    label: input.localNode.name || input.localNode.hostName || input.localNode.id,
    keyId,
    fingerprint,
    operatorScope,
    transportMode,
    guestTransportActive,
    transportReady,
    endpoints,
    tlsSpkiFingerprint,
    mdnsAdvertising,
    gateMode: input.gateMode ?? null,
  };

  const peers = input.trustedPeers ?? [];
  const peerByNodeId = new Map<string, ConnectionPeerRecord>();
  for (const peer of peers) {
    if (peer.nodeId) peerByNodeId.set(peer.nodeId, peer);
  }

  const seenNodeIds = new Set<string>();
  const machines: ConnectionMachine[] = [];

  // Always place this machine first so callers never guess which entry is local.
  seenNodeIds.add(input.localNode.id);
  machines.push({
    id: input.localNode.id,
    label: thisMachine.label,
    local: true,
    status: "online",
    brokerUrl: input.localNode.brokerUrl ?? endpoints[0] ?? null,
    keyId,
    tier: "local",
    lastSeenAt: input.localNode.lastSeenAt ?? now,
  });

  const visibleNodes = Object.values(visibleMeshNodes(
    Object.fromEntries(input.nodes.filter((node) => Boolean(node?.id)).map((node) => [node.id, node])),
    { localNodeId: input.localNode.id, now },
  ));
  const remoteMachines: ConnectionMachine[] = [];
  for (const node of visibleNodes) {
    if (!node?.id || seenNodeIds.has(node.id)) continue;
    seenNodeIds.add(node.id);
    const peer = peerByNodeId.get(node.id);
    remoteMachines.push({
      id: node.id,
      label: node.name || node.hostName || node.id,
      local: false,
      status: node.lastSeenAt ? "known" : "unknown",
      brokerUrl: node.brokerUrl ?? null,
      keyId: peer?.keyId ?? null,
      tier: peer?.tier ?? null,
      lastSeenAt: node.lastSeenAt ?? null,
    });
  }
  for (const peer of peers) {
    const id = peer.nodeId || peer.keyId;
    if (!id || seenNodeIds.has(id)) continue;
    seenNodeIds.add(id);
    remoteMachines.push({
      id,
      label: peer.label || peer.nodeId || peer.keyId.slice(0, 12),
      local: false,
      status: "trusted",
      brokerUrl: null,
      keyId: peer.keyId,
      tier: peer.tier ?? null,
      lastSeenAt: peer.lastSeenAt ?? null,
    });
  }
  remoteMachines.sort((left, right) => left.label.localeCompare(right.label) || left.id.localeCompare(right.id));
  machines.push(...remoteMachines);

  const requirePostQuantum = input.requirePostQuantum ?? !classicalCryptoAllowed(process.env, now);
  const assistants: ConnectionAssistantAccess[] = (input.guestGrants ?? []).map((grant) => {
    const status = guestGrantStatus(grant, now);
    const readiness = projectAssistantReadiness(grant, transportReady, now, requirePostQuantum);
    return {
      id: grant.id,
      requestId: grant.requestId,
      label: grant.label,
      actorId: grant.actorId,
      keyId: grant.keyId,
      mode: "direct",
      status,
      readiness,
      allowedTargets: [...grant.allowedTargets],
      postQuantum: Boolean(grant.pqPublicKey),
      ownerHandle: grant.ownerHandle,
      createdAt: grant.createdAt,
      expiresAt: grant.expiresAt,
      lastUsedAt: grant.lastUsedAt,
      revokedAt: grant.revokedAt,
    };
  });

  const pendingProposals = (input.proposals ?? [])
    .filter((proposal) => proposal.state === "pending" && CONNECTION_PROPOSAL_KINDS.has(proposal.change.kind))
    .map((proposal) => ({
      id: proposal.id,
      kind: proposal.change.kind,
      rationale: proposal.rationale,
      state: proposal.state,
    }));

  const activeAssistants = assistants.filter((assistant) => assistant.status === "active");

  return {
    protocol: CONNECTIONS_PROTOCOL_VERSION,
    projectedAt: now,
    thisMachine,
    machines,
    assistants,
    access: {
      activeAssistantCount: activeAssistants.length,
      requiresReapprovalCount: activeAssistants.filter((a) => a.readiness === "requires_reapproval").length,
      waitingForTransportCount: activeAssistants.filter((a) => a.readiness === "waiting_for_transport").length,
      readyAssistantCount: activeAssistants.filter((a) => a.readiness === "ready").length,
      connectedAssistantCount: activeAssistants.filter((a) => a.readiness === "connected").length,
      expiredAssistantCount: assistants.filter((a) => a.status === "expired").length,
      revokedAssistantCount: assistants.filter((a) => a.status === "revoked").length,
      pendingProposalCount: pendingProposals.length,
      pendingProposals,
    },
    advancedNetworking: {
      directNetworkingOptedIn: operatorScope === "mesh",
      mdnsAdvertising,
      trustedPeerCount: peers.length,
      pendingEnrollmentCount: input.pendingEnrollments ?? 0,
    },
  };
}
