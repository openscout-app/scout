import { randomBytes } from "node:crypto";

import type {
  NodeDefinition,
  TrustedPeerRecord,
  TrustedPeerTier,
} from "@openscout/protocol";
import {
  TrustEnrollmentService,
  createEnrollmentCommitment,
  enrollViaSsh,
  formatSas,
  grantFromVerifiedCard,
  nodeCardPostQuantumRefusal,
  verifySignedNodeCard,
  type EnrollmentSessionSummary,
  type SignedNodeCard,
  type SshExec,
  type SshEnrollResult,
  type TrustedPeerGrant,
} from "@openscout/runtime";
import { httpMeshUrlsForNode, orderMeshDialUrls } from "@openscout/runtime/mesh";
import type { PinnedHttpsClient } from "@openscout/runtime/mesh/pinned-https-client";
import {
  createCliSpineClient,
  isSpineRouteNotFoundError,
  loadSpineScopedContext,
  resolveCliSpineMode,
} from "../broker/spine-client.ts";

/**
 * Mesh trust cone CLI service (docs/proposals/mesh-trust-cone.md §7): thin
 * HTTP client for the broker's trust operator routes plus the initiator side
 * of the SAS enrollment handshake. All broker calls hit loopback-only local
 * routes; the only remote calls are the peer's public enrollment routes.
 *
 * Every function takes an injectable fetch so tests can stub the wire.
 */

export type MeshTrustFetch = typeof fetch;

type RequestOptions = {
  method?: "GET" | "POST";
  body?: unknown;
};

class MeshRequestTransportError extends Error {
  override readonly name = "MeshRequestTransportError";
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

async function requestJson(
  fetchImpl: MeshTrustFetch,
  url: string,
  options: RequestOptions = {},
): Promise<unknown> {
  let response: Awaited<ReturnType<MeshTrustFetch>>;
  try {
    response = await fetchImpl(url, {
      method: options.method ?? "GET",
      headers: { "content-type": "application/json", accept: "application/json" },
      ...(options.body !== undefined ? { body: JSON.stringify(options.body) } : {}),
    });
  } catch (error) {
    if (error instanceof Error && error.name === "PeerTlsPinError") {
      throw error;
    }
    throw new MeshRequestTransportError(
      `could not reach ${url}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  const text = await response.text();
  let payload: unknown = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  if (!response.ok) {
    const detail = payload && typeof payload === "object" && "detail" in payload
      ? String((payload as { detail: unknown }).detail)
      : payload && typeof payload === "object" && "error" in payload
        ? String((payload as { error: unknown }).error)
        : text || `HTTP ${response.status}`;
    throw new Error(`${options.method ?? "GET"} ${url} failed: ${detail}`);
  }
  return payload;
}

function brokerUrlFor(brokerUrl: string, path: string): string {
  return new URL(path, brokerUrl).toString();
}

function peerUrlFor(peerUrl: string, path: string): string {
  const base = /^\w+:\/\//.test(peerUrl) ? peerUrl : `http://${peerUrl}`;
  return new URL(path, base.endsWith("/") ? base : `${base}/`).toString();
}

function normalizeNodeLookupName(value: string): string {
  return value.trim().toLowerCase().replace(/\.$/, "");
}

function stripLocalSuffix(value: string): string {
  return value.endsWith(".local") ? value.slice(0, -".local".length) : value;
}

function hasExplicitPort(target: string): boolean {
  if (target.startsWith("[")) {
    return /\]:\d+$/.test(target);
  }
  const firstColon = target.indexOf(":");
  return firstColon !== -1 && target.indexOf(":", firstColon + 1) === -1 && /:\d+$/.test(target);
}

/**
 * Resolve an enrollment target (explicit URL, discovered mesh node ID/name/host,
 * or bare host[:port]) into ordered candidate peer base URLs.
 */
export async function resolveMeshEnrollPeerUrls(
  brokerUrl: string,
  target: string,
  fetchImpl: MeshTrustFetch = fetch,
  localNodeId?: string,
): Promise<string[]> {
  const trimmed = target.trim();
  if (!trimmed) {
    throw new Error("missing peer URL or host name");
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return [trimmed];
  }

  const wanted = normalizeNodeLookupName(trimmed);
  let nodes: NodeDefinition[] = [];
  let useLegacyLookup = true;
  const spineMode = resolveCliSpineMode();
  if (spineMode !== "off") {
    try {
      const client = createCliSpineClient(brokerUrl, {
        mode: spineMode,
        fetch: (input, init) => fetchImpl(input, init),
        socketPath: fetchImpl === fetch ? undefined : null,
      });
      const spineContext = await loadSpineScopedContext(client, "identity", {
        baseUrl: brokerUrl,
      });
      nodes = Object.values(spineContext.snapshot.nodes).filter(
        (node) => !localNodeId || node.id !== localNodeId,
      );
      useLegacyLookup = false;
    } catch (error) {
      if (!isSpineRouteNotFoundError(error)) {
        // Spine is mounted but failed/unreachable; match best-effort contract without calling /v1/snapshot.
        useLegacyLookup = false;
      }
    }
  }

  if (useLegacyLookup) {
    try {
      const rawNodes = await requestJson(fetchImpl, brokerUrlFor(brokerUrl, "/v1/mesh/nodes")) as Record<string, NodeDefinition> | null;
      nodes = Object.values(rawNodes ?? {}).filter((node) => !localNodeId || node.id !== localNodeId);
    } catch {
      try {
        const snapshot = await requestJson(fetchImpl, brokerUrlFor(brokerUrl, "/v1/snapshot?scope=identity")) as {
          nodes?: Record<string, NodeDefinition>;
        };
        nodes = Object.values(snapshot?.nodes ?? {}).filter((node) => !localNodeId || node.id !== localNodeId);
      } catch {
        // Node lookup is best-effort; callers without a mesh nodes route still dial directly.
      }
    }
  }

  const exactMatches = nodes.filter((node) => {
    const candidates = [node.id, node.name, node.hostName]
      .filter((value): value is string => Boolean(value))
      .map(normalizeNodeLookupName);
    return candidates.includes(wanted);
  });
  const matches = exactMatches.length > 0
    ? exactMatches
    : nodes.filter((node) => {
      const candidates = [node.name, node.hostName]
        .filter((value): value is string => Boolean(value))
        .map((value) => stripLocalSuffix(normalizeNodeLookupName(value)));
      return candidates.includes(stripLocalSuffix(wanted));
    });

  if (matches.length > 1) {
    const ids = matches.map((node) => node.id).join(", ");
    throw new Error(`peer "${trimmed}" matches multiple mesh nodes (${ids}); pass the node ID or full URL`);
  }
  if (matches.length === 1) {
    const urls = httpMeshUrlsForNode(matches[0]!);
    if (urls.length > 0) {
      return urls;
    }
  }

  const withPort = hasExplicitPort(trimmed) ? trimmed : `${trimmed}:43110`;
  return orderMeshDialUrls([`https://${withPort}`, `http://${withPort}`]);
}

/* ── Operator routes (local broker) ── */

export async function listMeshTrustedPeers(
  brokerUrl: string,
  fetchImpl: MeshTrustFetch = fetch,
): Promise<TrustedPeerRecord[]> {
  return (await readMeshTrustedPeers(brokerUrl, fetchImpl)).peers;
}

/** The runtime's post-quantum posture, as `/v1/trust/peers` reports it (Scout 0.7.2+). */
export type MeshPostQuantumStatus = {
  strict: boolean;
  minimumPeerVersion: string;
  meshTlsGroups?: string;
  classicalAllowedBy?: string;
  refusals: Array<{ channel: string; peer: string; peerVersion: string | null; message: string; lastAt: number; count: number }>;
};

export type MeshTrustedPeerListing = {
  peers: Array<TrustedPeerRecord & { postQuantum?: boolean }>;
  /** Absent when the runtime predates Scout 0.7.2. */
  postQuantum: MeshPostQuantumStatus | null;
};

export async function readMeshTrustedPeers(
  brokerUrl: string,
  fetchImpl: MeshTrustFetch = fetch,
): Promise<MeshTrustedPeerListing> {
  const payload = await requestJson(fetchImpl, brokerUrlFor(brokerUrl, "/v1/trust/peers")) as {
    peers: Array<TrustedPeerRecord & { postQuantum?: boolean }>;
    postQuantum?: MeshPostQuantumStatus;
  };
  return { peers: payload.peers, postQuantum: payload.postQuantum ?? null };
}

export async function revokeMeshTrustedPeer(
  brokerUrl: string,
  keyId: string,
  fetchImpl: MeshTrustFetch = fetch,
): Promise<void> {
  await requestJson(fetchImpl, brokerUrlFor(brokerUrl, "/v1/trust/revoke"), {
    method: "POST",
    body: { keyId },
  });
}

/** Adjust an existing peer's tier (and optionally label) — `scout mesh grant`. */
export async function grantMeshTrustedPeer(
  brokerUrl: string,
  input: { keyId: string; tier: TrustedPeerTier; label?: string },
  fetchImpl: MeshTrustFetch = fetch,
): Promise<TrustedPeerRecord> {
  const payload = await requestJson(fetchImpl, brokerUrlFor(brokerUrl, "/v1/trust/grant"), {
    method: "POST",
    body: input,
  }) as { peer: TrustedPeerRecord };
  return payload.peer;
}

/** This node's trust identity + gate rollout mode, from the public node route. */
export async function readMeshNodeTrust(
  brokerUrl: string,
  fetchImpl: MeshTrustFetch = fetch,
): Promise<{ card: SignedNodeCard | null; gateMode: string | null }> {
  const payload = await requestJson(fetchImpl, brokerUrlFor(brokerUrl, "/v1/node")) as {
    card?: SignedNodeCard;
    gateMode?: string;
  };
  return { card: payload.card ?? null, gateMode: payload.gateMode ?? null };
}

/**
 * Install a grant from a verified signed node card (SSH install-grant / local
 * half of mutual SSH enroll). Verifies the card, then POSTs the direct-grant
 * shape to the loopback-only broker route with grantedVia + optional TLS pin.
 */
export async function installMeshGrantFromCard(
  brokerUrl: string,
  card: SignedNodeCard,
  tier: TrustedPeerTier,
  fetchImpl: MeshTrustFetch = fetch,
  now: number = Date.now(),
): Promise<TrustedPeerRecord> {
  const refusal = verifySignedNodeCard(card, now, { requirePostQuantum: false })
    ? nodeCardPostQuantumRefusal(card)
    : null;
  if (refusal) throw refusal;
  if (!verifySignedNodeCard(card, now)) {
    throw new Error("node card failed verification; refusing to install grant");
  }
  const grant = grantFromVerifiedCard(card, { tier, grantedAt: now });
  const payload = await requestJson(fetchImpl, brokerUrlFor(brokerUrl, "/v1/trust/grant"), {
    method: "POST",
    body: {
      keyId: grant.keyId,
      publicKey: grant.publicKey,
      fingerprint: grant.fingerprint,
      ...(grant.nodeId ? { nodeId: grant.nodeId } : {}),
      label: grant.label,
      tier: grant.tier,
      grantedVia: grant.grantedVia,
      ...(grant.tlsSpkiFingerprint ? { tlsSpkiFingerprint: grant.tlsSpkiFingerprint } : {}),
      ...(card.pqSigning?.algorithm === "ml-dsa-65" ? { pqSigningPublicKey: card.pqSigning.publicKey } : {}),
    },
  }) as { peer: TrustedPeerRecord };
  return payload.peer;
}

/**
 * Mutual SSH enrollment (§3c): exchange cards over ssh, install remote grant
 * on the peer first, then install the local grant for the peer.
 */
export async function enrollMeshViaSsh(input: {
  brokerUrl: string;
  target: string;
  tier: TrustedPeerTier;
  fetchImpl?: MeshTrustFetch;
  exec?: SshExec;
  timeoutMs?: number;
}): Promise<{ result: SshEnrollResult; peer: TrustedPeerRecord }> {
  const fetchImpl = input.fetchImpl ?? fetch;
  const localTrust = await readMeshNodeTrust(input.brokerUrl, fetchImpl);
  if (!localTrust.card) {
    throw new Error(
      "the local broker does not publish a signed node card; restart it on a build with mesh trust support",
    );
  }

  const result = await enrollViaSsh({
    target: input.target,
    localCard: localTrust.card,
    tier: input.tier,
    exec: input.exec,
    timeoutMs: input.timeoutMs,
  });

  // Local grant only after remote accepted (enrollViaSsh ordering).
  const peer = await installMeshGrantFromCard(
    input.brokerUrl,
    result.remoteCard,
    input.tier,
    fetchImpl,
  );
  return { result, peer };
}

/* ── Responder-side enrollment (this node was begun by a peer) ── */

export async function listMeshEnrollmentSessions(
  brokerUrl: string,
  fetchImpl: MeshTrustFetch = fetch,
): Promise<EnrollmentSessionSummary[]> {
  const payload = await requestJson(
    fetchImpl,
    brokerUrlFor(brokerUrl, "/v1/trust/enroll/sessions"),
  ) as { sessions: EnrollmentSessionSummary[] };
  return payload.sessions;
}

export async function approveMeshEnrollment(
  brokerUrl: string,
  enrollmentId: string,
  tier: TrustedPeerTier,
  fetchImpl: MeshTrustFetch = fetch,
): Promise<TrustedPeerGrant> {
  const payload = await requestJson(
    fetchImpl,
    brokerUrlFor(brokerUrl, "/v1/trust/enroll/approve"),
    { method: "POST", body: { enrollmentId, tier } },
  ) as { grant: TrustedPeerGrant };
  return payload.grant;
}

/* ── Initiator-side enrollment handshake ── */

/**
 * Everything the initiator learns from a completed begin/reveal handshake.
 * Persisted between the `scout mesh enroll <url>` and `--confirm-sas`
 * invocations so the operator can compare words before granting.
 */
export type MeshEnrollmentHandshake = {
  version: 1;
  peerUrl: string;
  enrollmentId: string;
  tier: TrustedPeerTier;
  /** locally computed SAS — the words the operator compares with the peer's screen */
  words: string[];
  local: { keyId: string; fingerprint: string; label: string };
  remote: { keyId: string; fingerprint: string; label: string; nodeId: string };
  /** body for the local direct-grant route on confirmation (minus tier) */
  grant: {
    keyId: string;
    publicKey: string;
    fingerprint: string;
    nodeId?: string;
    label: string;
    tlsSpkiFingerprint?: string;
    /** The responder's ML-DSA-65 key from its verified card (Scout 0.7.2). */
    pqSigningPublicKey?: string;
  };
  createdAt: number;
};

export async function beginMeshEnrollment(input: {
  brokerUrl: string;
  peerUrl: string;
  tier: TrustedPeerTier;
  fetchImpl?: MeshTrustFetch;
  /** Optional HTTPS transport for self-signed peer brokers (defaults to pinnedHttpsClient for https:// peers). */
  pinnedHttpsClient?: PinnedHttpsClient;
  /** injectable for tests */
  nonce?: Buffer;
}): Promise<MeshEnrollmentHandshake> {
  const brokerFetch = input.fetchImpl ?? fetch;

  const localTrust = await readMeshNodeTrust(input.brokerUrl, brokerFetch);
  if (!localTrust.card) {
    throw new Error(
      "the local broker does not publish a signed node card; restart it on a build with mesh trust support",
    );
  }
  const localCard = localTrust.card;

  const candidatePeerUrls = await resolveMeshEnrollPeerUrls(
    input.brokerUrl,
    input.peerUrl,
    brokerFetch,
    localCard.nodeId,
  );
  const nonce = input.nonce ?? randomBytes(32);

  const owned: { client?: PinnedHttpsClient } = {};
  const getPinnedClient = async (): Promise<PinnedHttpsClient> => {
    if (input.pinnedHttpsClient) {
      return input.pinnedHttpsClient;
    }
    if (!owned.client) {
      const { createPinnedHttpsClient } = await import("@openscout/runtime/mesh/pinned-https-client");
      owned.client = createPinnedHttpsClient();
    }
    return owned.client;
  };

  try {
    let resolvedPeerUrl: string | undefined;
    let begun: { enrollmentId: string; responderNonce: string; card: SignedNodeCard } | undefined;
    let usePinnedHttps = false;
    let lastTransportError: unknown;

    for (const candidateUrl of candidatePeerUrls) {
      const beginUrl = peerUrlFor(candidateUrl, "/v1/trust/enroll/begin");
      const candidateUsesPinned = new URL(beginUrl).protocol === "https:"
        && (input.pinnedHttpsClient !== undefined || input.fetchImpl === undefined);
      const beginFetch: MeshTrustFetch = candidateUsesPinned
        ? (async (url, init) => (await getPinnedClient()).probeFetch(String(url), init)) as MeshTrustFetch
        : brokerFetch;
      try {
        begun = await requestJson(
          beginFetch,
          beginUrl,
          {
            method: "POST",
            body: {
              card: localCard,
              commitment: createEnrollmentCommitment(nonce, localCard.signature),
            },
          },
        ) as { enrollmentId: string; responderNonce: string; card: SignedNodeCard };
        resolvedPeerUrl = candidateUrl;
        usePinnedHttps = candidateUsesPinned;
        break;
      } catch (error) {
        if (error instanceof MeshRequestTransportError && candidateUrl !== candidatePeerUrls[candidatePeerUrls.length - 1]) {
          lastTransportError = error;
          continue;
        }
        throw error;
      }
    }

    if (!begun || !resolvedPeerUrl) {
      throw lastTransportError instanceof Error
        ? lastTransportError
        : new Error(`could not reach peer ${input.peerUrl}`);
    }

    const responderCard = begun.card;
    const refusal = responderCard && verifySignedNodeCard(responderCard, Date.now(), { requirePostQuantum: false })
      ? nodeCardPostQuantumRefusal(responderCard)
      : null;
    if (refusal) throw refusal;
    if (!responderCard || !verifySignedNodeCard(responderCard)) {
      throw new Error("the peer returned an invalid node card; aborting enrollment");
    }

    const revealUrl = peerUrlFor(resolvedPeerUrl, "/v1/trust/enroll/reveal");
    const revealFetch: MeshTrustFetch = usePinnedHttps
      ? (async (url, init) => {
        const pinned = await getPinnedClient();
        // When the peer's verified card advertises a TLS SPKI pin, strictly pin
        // /reveal against that key before computing or showing SAS words.
        if (responderCard.tls?.spkiFingerprint) {
          return pinned.fetch(
            String(url),
            { spkiFingerprint: responderCard.tls.spkiFingerprint, expectedKeyId: responderCard.keyId },
            init,
          );
        }
        return pinned.probeFetch(String(url), init);
      }) as MeshTrustFetch
      : brokerFetch;

    const revealed = await requestJson(
      revealFetch,
      revealUrl,
      {
        method: "POST",
        body: { enrollmentId: begun.enrollmentId, nonce: nonce.toString("base64") },
      },
    ) as { sasWords: string[] };

    // The SAS is computed locally from the same transcript — never trust the
    // peer to tell us the words.
    const words = TrustEnrollmentService.initiatorSas({
      challengeId: begun.enrollmentId,
      ownCard: localCard,
      ownNonce: nonce,
      responderCard,
      responderNonce: Buffer.from(begun.responderNonce, "base64"),
    });
    if (formatSas(words) !== formatSas(revealed.sasWords ?? [])) {
      throw new Error("the peer computed different SAS words; aborting enrollment");
    }

    return {
      version: 1,
      peerUrl: resolvedPeerUrl,
      enrollmentId: begun.enrollmentId,
      tier: input.tier,
      words,
      local: {
        keyId: localCard.keyId,
        fingerprint: localCard.fingerprint,
        label: localCard.label,
      },
      remote: {
        keyId: responderCard.keyId,
        fingerprint: responderCard.fingerprint,
        label: responderCard.label,
        nodeId: responderCard.nodeId,
      },
      grant: {
        keyId: responderCard.keyId,
        publicKey: responderCard.publicKey,
        fingerprint: responderCard.fingerprint,
        nodeId: responderCard.nodeId,
        label: responderCard.label,
        ...(responderCard.tls
          ? { tlsSpkiFingerprint: responderCard.tls.spkiFingerprint }
          : {}),
        ...(responderCard.pqSigning?.algorithm === "ml-dsa-65"
          ? { pqSigningPublicKey: responderCard.pqSigning.publicKey }
          : {}),
      },
      createdAt: Date.now(),
    };
  } finally {
    owned.client?.close();
  }
}

/** Normalize operator-typed SAS words for comparison (any spacing/dashes/case). */
export function normalizeSasWords(value: string): string[] {
  // EFF v1 has one hyphenated word. Preserve it before treating other dashes
  // as separators, including when the entire six-word SAS is dash-joined.
  return value.trim().toLowerCase().match(/yo-yo(?=$|[\s-])|[^\s-]+/g) ?? [];
}

/**
 * Confirmation step: verifies the operator-typed words against the locally
 * computed SAS, then installs the grant on the local broker via the
 * loopback-only direct-grant route.
 */
export async function confirmMeshEnrollment(
  brokerUrl: string,
  handshake: MeshEnrollmentHandshake,
  confirmedWords?: string,
  fetchImpl: MeshTrustFetch = fetch,
): Promise<TrustedPeerRecord> {
  if (confirmedWords !== undefined) {
    const typed = normalizeSasWords(confirmedWords);
    if (typed.join(" ") !== handshake.words.join(" ")) {
      throw new Error(
        "the words you entered do not match this enrollment; do not approve — start over with `scout mesh enroll`",
      );
    }
  }
  const payload = await requestJson(fetchImpl, brokerUrlFor(brokerUrl, "/v1/trust/grant"), {
    method: "POST",
    body: { ...handshake.grant, tier: handshake.tier },
  }) as { peer: TrustedPeerRecord };
  return payload.peer;
}
