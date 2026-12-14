import {
  visibleMeshNodes,
  httpMeshUrlsForNode,
  orderMeshDialUrls,
  joinBrokerMesh,
  leaveBrokerMesh,
  type TailscalePeerCandidate,
} from "@openscout/runtime/mesh";
import type { NodeDefinition, TrustedPeerRecord } from "@openscout/protocol";
import { meshPeerFetch, type SignedNodeCard } from "@openscout/runtime";
import { requestScoutBrokerJson } from "@openscout/runtime/client";
import { resolveBrokerSocketPathForBaseUrl } from "@openscout/runtime/daemon";
import { readServiceDefinitionEnvironment } from "@openscout/runtime/extensions";
import {
  checkTailscaleBinaryPath,
  execSystemFile,
  readTailscaleStatusDiagnosticLocal,
  tailscaleStatusProbe,
  type TailscaleProbeState,
} from "@openscout/runtime/setup";

import {
  readScoutBrokerHealth,
  loadScoutBrokerContext,
  resolveScoutBrokerUrl,
  type ScoutBrokerHealthState,
  type ScoutBrokerNodeRecord,
} from "../broker/service.ts";
import {
  createCliSpineClient,
  isSpineRouteNotFoundError,
  loadSpineScopedContext,
  resolveCliSpineMode,
} from "../broker/spine-client.ts";
import {
  listMeshEnrollmentSessions,
  readMeshTrustedPeers,
  type MeshPostQuantumStatus,
  readMeshNodeTrust,
} from "./trust-service.ts";

/* ── Types ── */

export type MeshStatusReport = {
  brokerUrl: string;
  health: ScoutBrokerHealthState;
  localNode: ScoutBrokerNodeRecord | null;
  meshId: string | null;
  nodes: Record<string, NodeDefinition>;
  tailscale: TailscaleStatus;
  trust: MeshTrustSection;
  warnings: string[];
};

export type MeshPeerFingerprintMismatch = {
  peerLabel: string;
  peerNodeId: string | null;
  matchedBy: "nodeId" | "name";
  remoteNodeId: string;
  remoteName: string;
  remoteUrl: string | null;
  recordedKeyId: string;
  recordedFingerprint: string;
  presentedKeyId: string | null;
  presentedFingerprint: string;
};

/** Trust-cone summary for `scout mesh status` (docs/proposals/mesh-trust-cone.md §7). */
export type MeshTrustSection = {
  available: boolean;
  keyId: string | null;
  fingerprint: string | null;
  gateMode: string | null;
  peerCount: number;
  pendingEnrollments: number;
  fingerprintMismatches?: MeshPeerFingerprintMismatch[];
  /** Scout 0.7.2 post-quantum posture; null when the runtime does not report it. */
  postQuantum?: MeshTrustPostQuantum | null;
  error: string | null;
};

export type MeshTrustPostQuantum = MeshPostQuantumStatus & {
  /** Active peers with no ML-DSA-65 key on file (enrolled before 0.7.2). */
  peersWithoutPqKey: string[];
};

export type MeshDoctorReport = MeshStatusReport & {
  envVars: MeshEnvVars;
};

export type MeshDiscoverReport = {
  brokerUrl: string;
  discovered: NodeDefinition[];
  probes: string[];
  tailscalePeers: TailscalePeerCandidate[];
};

export type MeshPingReport = {
  target: string;
  url: string;
  reachable: boolean;
  latencyMs: number;
  node: NodeDefinition | null;
  meshIdMatch: boolean;
  localMeshId: string | null;
  error: string | null;
};

export type TailscaleStatus = {
  available: boolean;
  running: boolean;
  backendState: string | null;
  health: string[];
  peers: TailscalePeerCandidate[];
  onlineCount: number;
  probeState?: TailscaleProbeState;
  binPath?: string | null;
  error?: string | null;
  serviceBinWarning?: string | null;
};

export type MeshJoinReport = MeshStatusReport & {
  discovery: {
    discoveredCount: number;
    probes: string[];
    error: string | null;
  };
};

export type MeshEnvVars = {
  meshId: string | null;
  meshSeeds: string | null;
  brokerHost: string | null;
  brokerPort: string | null;
  brokerUrl: string | null;
  advertiseScope: string | null;
  nodeId: string | null;
  nodeName: string | null;
  discoveryIntervalMs: string | null;
  tailscaleBin?: string | null;
  serviceTailscaleBin?: string | null;
};

/* ── Helpers ── */

function isLoopbackBrokerUrl(url: string): boolean {
  try {
    const hostname = new URL(url).hostname;
    return hostname === "127.0.0.1" || hostname === "::1" || hostname === "localhost";
  } catch {
    return false;
  }
}

function normalizePeerMatchName(value: string | undefined | null): string | null {
  const normalized = value?.trim().toLowerCase().replace(/\.$/, "");
  if (!normalized) return null;
  return normalized.endsWith(".local") ? normalized.slice(0, -".local".length) : normalized;
}

function readMeshEnvVars(env: NodeJS.ProcessEnv = process.env): MeshEnvVars {
  const serviceEnv = readServiceDefinitionEnvironment({ env });
  const serviceTailscaleBin = serviceEnv?.values.OPENSCOUT_TAILSCALE_BIN?.trim() || null;
  return {
    meshId: env.OPENSCOUT_MESH_ID ?? null,
    meshSeeds: env.OPENSCOUT_MESH_SEEDS ?? null,
    brokerHost: env.OPENSCOUT_BROKER_HOST ?? null,
    brokerPort: env.OPENSCOUT_BROKER_PORT ?? null,
    brokerUrl: env.OPENSCOUT_BROKER_URL ?? null,
    advertiseScope: env.OPENSCOUT_ADVERTISE_SCOPE ?? null,
    nodeId: env.OPENSCOUT_NODE_ID ?? null,
    nodeName: env.OPENSCOUT_NODE_NAME ?? null,
    discoveryIntervalMs: env.OPENSCOUT_MESH_DISCOVERY_INTERVAL_MS ?? null,
    tailscaleBin: env.OPENSCOUT_TAILSCALE_BIN?.trim() || null,
    serviceTailscaleBin,
  };
}

export async function readMeshTailscaleStatus(options: {
  env?: NodeJS.ProcessEnv;
  serviceEnv?: { values: Record<string, string>; source: string } | null;
  exists?: (path: string) => boolean;
} = {}): Promise<TailscaleStatus> {
  const env = options.env ?? process.env;
  const serviceEnv = options.serviceEnv !== undefined
    ? options.serviceEnv
    : readServiceDefinitionEnvironment({ env });
  const serviceTailscaleBin = serviceEnv?.values.OPENSCOUT_TAILSCALE_BIN?.trim() || null;
  const serviceBinCheck = serviceTailscaleBin
    ? checkTailscaleBinaryPath({
        env,
        binOverride: serviceTailscaleBin,
        sourceLabel: serviceEnv?.source ?? "service definition",
        exists: options.exists,
      })
    : null;
  const serviceBinWarning = serviceBinCheck?.missing ? serviceBinCheck.error : null;

  const envBinCheck = checkTailscaleBinaryPath({ env, exists: options.exists });
  if (envBinCheck.missing) {
    return {
      available: false,
      running: false,
      backendState: null,
      health: [],
      peers: [],
      onlineCount: 0,
      probeState: "missing_binary",
      binPath: envBinCheck.binPath,
      error: envBinCheck.error,
      serviceBinWarning,
    };
  }

  const usesProcessEnv = options.env === undefined;
  const summary = usesProcessEnv ? tailscaleStatusProbe.read().value : null;
  if (summary !== null) {
    const peers = summary.peers ?? [];
    return {
      available: true,
      running: summary.running,
      backendState: summary.backendState,
      health: summary.health,
      peers,
      onlineCount: peers.filter((p) => p.online).length,
      probeState: "ok",
      binPath: envBinCheck.binPath,
      error: null,
      serviceBinWarning,
    };
  }

  const diagnostic = await readTailscaleStatusDiagnosticLocal(
    {
      probeId: "tailscale.status",
      timeoutMs: 1_500,
      startedAt: Date.now(),
      signal: AbortSignal.timeout(1_500),
    },
    { env, exists: options.exists },
  );
  if (diagnostic.summary !== null) {
    const peers = diagnostic.summary.peers ?? [];
    return {
      available: true,
      running: diagnostic.summary.running,
      backendState: diagnostic.summary.backendState,
      health: diagnostic.summary.health,
      peers,
      onlineCount: peers.filter((p) => p.online).length,
      probeState: "ok",
      binPath: diagnostic.binPath,
      error: null,
      serviceBinWarning,
    };
  }

  return {
    available: false,
    running: false,
    backendState: null,
    health: [],
    peers: [],
    onlineCount: 0,
    probeState: diagnostic.probeState,
    binPath: diagnostic.binPath,
    error: diagnostic.error,
    serviceBinWarning,
  };
}

async function readTailscaleStatus(): Promise<TailscaleStatus> {
  return readMeshTailscaleStatus();
}

export type PresentedPeerCard = {
  keyId?: string | null;
  fingerprint: string;
  url?: string | null;
};

function readNodeMetadataCard(node: NodeDefinition): PresentedPeerCard | null {
  const metadata = node.metadata;
  if (!metadata || typeof metadata !== "object") return null;
  const nestedCard = metadata.card && typeof metadata.card === "object"
    ? metadata.card as Record<string, unknown>
    : null;
  const fingerprint = typeof metadata.fingerprint === "string"
    ? metadata.fingerprint.trim()
    : typeof nestedCard?.fingerprint === "string"
      ? nestedCard.fingerprint.trim()
      : "";
  if (!fingerprint) return null;
  const keyId = typeof metadata.keyId === "string"
    ? metadata.keyId.trim()
    : typeof nestedCard?.keyId === "string"
      ? nestedCard.keyId.trim()
      : null;
  return { fingerprint, keyId, url: node.brokerUrl ?? null };
}

function matchTrustedPeerToNode(
  peer: TrustedPeerRecord,
  node: NodeDefinition,
): "nodeId" | "name" | null {
  if (peer.nodeId && peer.nodeId === node.id) {
    return "nodeId";
  }
  const peerLabel = normalizePeerMatchName(peer.label);
  if (!peerLabel) return null;
  const nodeNames = [node.name, node.hostName, node.id]
    .map((candidate) => normalizePeerMatchName(candidate))
    .filter((value): value is string => Boolean(value));
  return nodeNames.includes(peerLabel) ? "name" : null;
}

/**
 * Compare active trusted peers against discovered remote nodes' presented cards
 * (from /v1/node probes or node metadata) and surface any peer sharing a nodeId
 * or name whose presented fingerprint differs from the recorded trust grant.
 */
export function detectMeshPeerFingerprintMismatches(input: {
  trustedPeers: TrustedPeerRecord[];
  remoteNodes: NodeDefinition[];
  presentedCards?: ReadonlyMap<string, PresentedPeerCard>;
}): MeshPeerFingerprintMismatch[] {
  const activePeers = input.trustedPeers.filter((peer) => !peer.revokedAt);
  if (activePeers.length === 0 || input.remoteNodes.length === 0) return [];

  const mismatches: MeshPeerFingerprintMismatch[] = [];
  const seen = new Set<string>();

  for (const peer of activePeers) {
    for (const node of input.remoteNodes) {
      const matchedBy = matchTrustedPeerToNode(peer, node);
      if (!matchedBy) continue;
      const presented = input.presentedCards?.get(node.id) ?? readNodeMetadataCard(node);
      if (!presented?.fingerprint) continue;

      const fingerprintDiffers = presented.fingerprint !== peer.fingerprint;
      const keyIdDiffers = Boolean(presented.keyId && presented.keyId !== peer.keyId);
      if (!fingerprintDiffers && !keyIdDiffers) continue;

      const dedupeKey = `${peer.keyId}:${node.id}:${presented.fingerprint}`;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);

      mismatches.push({
        peerLabel: peer.label,
        peerNodeId: peer.nodeId ?? null,
        matchedBy,
        remoteNodeId: node.id,
        remoteName: node.name || node.hostName || node.id,
        remoteUrl: presented.url ?? node.brokerUrl ?? null,
        recordedKeyId: peer.keyId,
        recordedFingerprint: peer.fingerprint,
        presentedKeyId: presented.keyId ?? null,
        presentedFingerprint: presented.fingerprint,
      });
    }
  }

  return mismatches;
}

async function probeRemoteNodeCards(
  trustedPeers: TrustedPeerRecord[],
  remoteNodes: NodeDefinition[],
): Promise<Map<string, PresentedPeerCard>> {
  const activePeers = trustedPeers.filter((peer) => !peer.revokedAt);
  const candidateNodes = remoteNodes.filter((node) => {
    if (readNodeMetadataCard(node)) return false;
    return activePeers.some((peer) => matchTrustedPeerToNode(peer, node) !== null);
  });

  const cards = new Map<string, PresentedPeerCard>();
  if (candidateNodes.length === 0) return cards;

  await Promise.all(candidateNodes.map(async (node) => {
    const urls = orderMeshDialUrls(httpMeshUrlsForNode(node));
    for (const url of urls) {
      try {
        const response = await meshPeerFetch(url, "/v1/node", {
          signal: AbortSignal.timeout(2_000),
          headers: { accept: "application/json" },
        });
        if (!response.ok) continue;
        const payload = await response.json() as { card?: SignedNodeCard };
        if (payload?.card?.fingerprint) {
          cards.set(node.id, {
            keyId: payload.card.keyId ?? null,
            fingerprint: payload.card.fingerprint,
            url,
          });
          return;
        }
      } catch {
        // Best-effort probe; try next address or leave unprobed.
      }
    }
  }));

  return cards;
}

export function computeMeshWarnings(
  health: ScoutBrokerHealthState,
  localNode: ScoutBrokerNodeRecord | null,
  nodes: Record<string, NodeDefinition>,
  tailscale: TailscaleStatus,
  trust?: MeshTrustSection,
): string[] {
  const warnings: string[] = [];

  if (!health.reachable) {
    warnings.push("Broker is not reachable. Run `scout setup` to start it.");
    return warnings;
  }

  if (localNode?.advertiseScope === "local") {
    warnings.push(
      "Node advertise scope is `local` — peers will not discover this broker. " +
      "Run `scout mesh join` to announce, discover peers, and sync their agents.",
    );
  } else if (localNode?.advertiseScope === "mesh" && localNode.brokerUrl && isLoopbackBrokerUrl(localNode.brokerUrl)) {
    warnings.push(
      "Broker advertises mesh scope but is bound to loopback — peers cannot reach it. " +
      "Unset OPENSCOUT_BROKER_HOST (mesh default is 0.0.0.0) or use your Tailscale IP.",
    );
  }

  if (tailscale.serviceBinWarning) {
    warnings.push(tailscale.serviceBinWarning);
  }

  if (tailscale.available && !tailscale.running) {
    warnings.push(
      "Tailscale is installed but currently stopped on this machine. " +
      "Cached peers may appear, but the broker cannot reach them until Tailscale is running.",
    );
  }

  const remoteNodes = Object.values(nodes).filter((n) => n.id !== localNode?.id);

  if (!tailscale.available) {
    if (tailscale.probeState === "missing_binary" || tailscale.probeState === "probe_failed") {
      warnings.push(
        `Tailscale probe failed: ${tailscale.error ?? `could not run ${tailscale.binPath ?? "tailscale"}`}.`,
      );
    } else if (remoteNodes.length === 0) {
      warnings.push(
        "Tailscale CLI unavailable and no mesh seeds configured. " +
        "Install Tailscale, fix OPENSCOUT_TAILSCALE_BIN, or set OPENSCOUT_MESH_SEEDS.",
      );
    }
  } else if (tailscale.peers.length === 0 && remoteNodes.length === 0) {
    warnings.push(
      "Tailscale probe succeeded with 0 peers and no mesh seeds configured. " +
      "Join another machine to the tailnet or set OPENSCOUT_MESH_SEEDS.",
    );
  }

  for (const mismatch of trust?.fingerprintMismatches ?? []) {
    warnings.push(
      `Peer trust fingerprint mismatch for "${mismatch.peerLabel}" (remote node "${mismatch.remoteName}"): ` +
      `recorded ${mismatch.recordedFingerprint}, presented ${mismatch.presentedFingerprint}. ` +
      "Verify the peer's identity before revoking or re-enrolling.",
    );
  }

  warnings.push(...postQuantumWarnings(trust?.postQuantum));

  return warnings;
}

/**
 * Scout 0.7.2 post-quantum warnings: the emergency switch, each refused
 * classical-only peer with its upgrade, and peers whose ML-DSA-65 key this
 * machine has not seen yet.
 */
export function postQuantumWarnings(postQuantum: MeshTrustPostQuantum | null | undefined): string[] {
  if (!postQuantum) return [];
  const warnings: string[] = [];
  if (!postQuantum.strict) {
    warnings.push(
      `Post-quantum enforcement is OFF (${postQuantum.classicalAllowedBy ?? "classical crypto allowed"}). ` +
      `Classical-only peers are accepted. Unset it once every peer runs Scout ${postQuantum.minimumPeerVersion} or newer.`,
    );
  }
  for (const refusal of postQuantum.refusals) {
    warnings.push(`${refusal.message} (refused ${refusal.count}x on ${refusal.channel})`);
  }
  if (postQuantum.peersWithoutPqKey.length > 0) {
    warnings.push(
      `No ML-DSA-65 key on file yet for ${postQuantum.peersWithoutPqKey.map((label) => `"${label}"`).join(", ")}: ` +
      "requests from them are refused until this machine reads their signed card (it does on the next contact). " +
      `If one runs Scout older than ${postQuantum.minimumPeerVersion}, run \`scout update\` on that machine.`,
    );
  }
  return warnings;
}

/* ── Public API ── */

async function loadMeshTrustSection(
  brokerUrl: string,
  brokerReachable: boolean,
  remoteNodes: NodeDefinition[] = [],
): Promise<MeshTrustSection> {
  const unavailable = (error: string | null): MeshTrustSection => ({
    available: false,
    keyId: null,
    fingerprint: null,
    gateMode: null,
    peerCount: 0,
    pendingEnrollments: 0,
    fingerprintMismatches: [],
    error,
  });
  if (!brokerReachable) {
    return unavailable("broker is not reachable");
  }
  try {
    const [nodeTrust, listing, sessions] = await Promise.all([
      readMeshNodeTrust(brokerUrl),
      readMeshTrustedPeers(brokerUrl),
      listMeshEnrollmentSessions(brokerUrl),
    ]);
    const peers = listing.peers;
    const postQuantum: MeshTrustPostQuantum | null = listing.postQuantum
      ? {
        ...listing.postQuantum,
        peersWithoutPqKey: peers
          .filter((peer) => !peer.revokedAt && peer.postQuantum === false)
          .map((peer) => peer.label),
      }
      : null;
    const presentedCards = await probeRemoteNodeCards(peers, remoteNodes);
    const fingerprintMismatches = detectMeshPeerFingerprintMismatches({
      trustedPeers: peers,
      remoteNodes,
      presentedCards,
    });
    return {
      available: true,
      keyId: nodeTrust.card?.keyId ?? null,
      fingerprint: nodeTrust.card?.fingerprint ?? null,
      gateMode: nodeTrust.gateMode,
      peerCount: peers.length,
      pendingEnrollments: sessions.filter(
        (session) => session.state === "pending" || session.state === "ready",
      ).length,
      fingerprintMismatches,
      postQuantum,
      error: null,
    };
  } catch (error) {
    return unavailable(error instanceof Error ? error.message : String(error));
  }
}

async function loadBrokerNodeAndMeshNodes(brokerUrl: string): Promise<{
  node: NodeDefinition | null;
  nodes: Record<string, NodeDefinition>;
}> {
  const spineMode = resolveCliSpineMode();
  if (spineMode !== "off") {
    try {
      const client = createCliSpineClient(brokerUrl, { mode: spineMode });
      const spineContext = await loadSpineScopedContext(client, "identity", {
        baseUrl: brokerUrl,
        signal: AbortSignal.timeout(5_000),
      });
      return { node: spineContext.node, nodes: spineContext.snapshot.nodes };
    } catch (error) {
      if (!isSpineRouteNotFoundError(error)) {
        return { node: null, nodes: {} };
      }
    }
  }

  const socketPath = resolveBrokerSocketPathForBaseUrl(brokerUrl);
  const [node, rawNodes] = await Promise.all([
    requestScoutBrokerJson<NodeDefinition>(brokerUrl, "/v1/node", {
      socketPath,
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    }).catch(() => null),
    requestScoutBrokerJson<Record<string, NodeDefinition>>(brokerUrl, "/v1/mesh/nodes", {
      socketPath,
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(5_000),
    }).catch(async () => {
      const identity = await requestScoutBrokerJson<{ nodes?: Record<string, NodeDefinition> }>(
        brokerUrl,
        "/v1/snapshot?scope=identity",
        {
          socketPath,
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(5_000),
        },
      ).catch(() => null);
      return identity?.nodes ?? null;
    }),
  ]);
  const nodes: Record<string, NodeDefinition> = rawNodes && typeof rawNodes === "object" ? { ...rawNodes } : {};
  if (node && !(node.id in nodes)) {
    nodes[node.id] = node;
  }
  return { node, nodes };
}

export async function loadMeshStatus(options: { all?: boolean } = {}): Promise<MeshStatusReport> {
  const brokerUrl = resolveScoutBrokerUrl();
  const [health, meshInfo, tailscale] = await Promise.all([
    readScoutBrokerHealth(brokerUrl),
    loadBrokerNodeAndMeshNodes(brokerUrl),
    readTailscaleStatus(),
  ]);

  const localNode = meshInfo.node;
  const nodes = visibleMeshNodes(meshInfo.nodes, { ...options, localNodeId: localNode?.id });
  const remoteNodes = Object.values(nodes).filter((node) => node.id !== localNode?.id);
  const meshId = health.meshId ?? localNode?.meshId ?? null;
  const trust = await loadMeshTrustSection(brokerUrl, health.reachable, remoteNodes);
  const warnings = computeMeshWarnings(health, localNode, nodes, tailscale, trust);

  return { brokerUrl, health, localNode, meshId, nodes, tailscale, trust, warnings };
}

export async function loadMeshDoctorReport(options: { all?: boolean } = {}): Promise<MeshDoctorReport> {
  const status = await loadMeshStatus(options);
  return { ...status, envVars: readMeshEnvVars() };
}

export async function runMeshDiscover(): Promise<MeshDiscoverReport> {
  const brokerUrl = resolveScoutBrokerUrl();
  const tailscalePeers = tailscaleStatusProbe.read().value?.peers ?? [];

  const result = await requestScoutBrokerJson<{ discovered: NodeDefinition[]; probes?: string[] }>(
    brokerUrl,
    "/v1/mesh/discover",
    {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: {},
      signal: AbortSignal.timeout(60_000),
    },
  );

  return {
    brokerUrl,
    discovered: result.discovered ?? [],
    probes: result.probes ?? [],
    tailscalePeers,
  };
}

async function waitForTailscaleRunning(timeoutMs = 12_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const status = await readTailscaleStatus();
    if (status.running) return true;
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    tailscaleStatusProbe.invalidate("mesh.join");
  }
  return false;
}

type TailscaleOpenExec = (
  file: string,
  args: readonly string[],
  options: { timeoutMs: number },
) => Promise<unknown>;

export async function openTailscaleApp(exec: TailscaleOpenExec = execSystemFile): Promise<void> {
  if (process.platform !== "darwin") return;
  await exec("open", ["-a", "Tailscale"], { timeoutMs: 1_500 });
  tailscaleStatusProbe.invalidate("tailscale.start");
}

export async function runMeshJoin(): Promise<MeshJoinReport> {
  const brokerUrl = resolveScoutBrokerUrl();
  const tailscale = await readTailscaleStatus();
  if (tailscale.available && !tailscale.running) {
    try {
      await openTailscaleApp();
      await waitForTailscaleRunning();
    } catch {
      // Tailscale is a discovery path, not a prerequisite for an explicit
      // seed or LAN mesh. The status report below keeps its stopped warning.
    }
  }

  const discovery = await joinBrokerMesh(brokerUrl);
  const status = await loadMeshStatus();
  return {
    ...status,
    discovery: {
      discoveredCount: discovery.discovered.length,
      probes: discovery.probes,
      error: discovery.error,
    },
  };
}

export async function runMeshLeave(): Promise<MeshStatusReport> {
  const brokerUrl = resolveScoutBrokerUrl();
  await leaveBrokerMesh(brokerUrl);
  return loadMeshStatus();
}

export async function runMeshPing(target: string): Promise<MeshPingReport> {
  const brokerUrl = resolveScoutBrokerUrl();
  const meshInfo = await loadBrokerNodeAndMeshNodes(brokerUrl);
  const localMeshId = meshInfo.node?.meshId ?? null;

  // Resolve the target: URL, node id/name, or hostname. Try LAN before Tailscale.
  const probeUrls = resolveMeshPingUrls(target, meshInfo.nodes);
  const start = performance.now();
  let lastError: string | null = null;
  let lastUrl = probeUrls[0] ?? `http://${target}:43110`;

  for (const probeUrl of probeUrls) {
    lastUrl = probeUrl;
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);
      const response = await meshPeerFetch(probeUrl, "/v1/node", {
        signal: controller.signal,
        headers: { accept: "application/json" },
      });
      clearTimeout(timeout);
      const latencyMs = Math.round(performance.now() - start);

      if (!response.ok) {
        lastError = `HTTP ${response.status}`;
        continue;
      }

      const node = await response.json() as NodeDefinition;
      return {
        target,
        url: probeUrl,
        reachable: true,
        latencyMs,
        node,
        meshIdMatch: localMeshId !== null && node.meshId === localMeshId,
        localMeshId,
        error: null,
      };
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
  }

  return {
    target,
    url: lastUrl,
    reachable: false,
    latencyMs: Math.round(performance.now() - start),
    node: null,
    meshIdMatch: false,
    localMeshId,
    error: lastError,
  };
}

function resolveMeshPingUrls(target: string, nodes: Record<string, NodeDefinition>): string[] {
  if (target.startsWith("http://") || target.startsWith("https://")) {
    return [target];
  }
  const matchedNode = Object.values(nodes).find(
    (n) => n.id === target || n.name === target || n.hostName === target,
  );
  if (matchedNode) {
    const urls = httpMeshUrlsForNode(matchedNode);
    if (urls.length > 0) return urls;
  }
  return orderMeshDialUrls([
    `https://${target}:43110`,
    `http://${target}:43110`,
  ]);
}

export async function loadMeshNodes(options: { all?: boolean } = {}): Promise<{
  brokerUrl: string;
  localNodeId: string | null;
  nodes: Record<string, NodeDefinition>;
}> {
  const brokerUrl = resolveScoutBrokerUrl();
  const meshInfo = await loadBrokerNodeAndMeshNodes(brokerUrl);
  return {
    brokerUrl,
    localNodeId: meshInfo.node?.id ?? null,
    nodes: visibleMeshNodes(meshInfo.nodes, { ...options, localNodeId: meshInfo.node?.id }),
  };
}
