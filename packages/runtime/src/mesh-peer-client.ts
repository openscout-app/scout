import type { NodeDefinition, TrustedPeerRecord } from "@openscout/protocol";
import { httpMeshUrlsForNode } from "./mesh-dial-order.js";
import {
  PeerNotPostQuantumError,
  allowClassical,
  recordPostQuantumRefusal,
} from "./post-quantum-policy.js";
import {
  loadOrCreateNodeIdentity,
  nodeCardPostQuantumRefusal,
  verifySignedNodeCard,
  type NodeIdentity,
  type SignedNodeCard,
} from "./node-identity.js";
import {
  encodePeerNodeCardHeader,
  PEER_AUTH_PQ_HEADERS,
  PEER_PQ_KEY_UNKNOWN,
  signPeerRequestHybrid,
} from "./mesh-peer-auth.js";
import { injectTraceHeaders, withTraceSpan } from "./trace-context.js";
import {
  PeerTlsPinError,
  PeerTransportError,
  PeerTimeoutError,
  createPinnedHttpsClient,
  type PinnedHttpsClient,
} from "./mesh-pinned-https-client.js";

/**
 * Mesh trust cone (docs/proposals/mesh-trust-cone.md): the broker's own mesh
 * senders must authenticate with signed requests before the ingress gate can
 * be enforced. This is the shared outbound client for broker→broker HTTP.
 *
 * For each peer base URL it fetches the peer's signed node card from the
 * public `GET /v1/node` endpoint, verifies it, caches the peer key ID with a
 * short TTL, and signs requests destined to that key ID. Peers that present
 * no card (older builds still returning a bare NodeDefinition or 404) are sent
 * unsigned requests — today's behavior — so mixed-version meshes keep working during rollout. A card-shaped payload
 * that fails verification is treated as a potential MITM and refused.
 *
 * P1.5 (§11.4) adds the trust-resolution seam. Callers supply what they expect
 * of a base URL — `expectedPeerKeyId` (from `trusted_peers`, or an mDNS TXT
 * `kid` hint) and `expectedPeerTlsPin` (the durable
 * `trusted_peers.tls_spki_fingerprint`) — and this client enforces it:
 *
 * 1. **Enrolled + pinned** — the card probe *and* the signed request go over
 *    the pinned TLS connector. A `http:` base URL for a pinned peer, or a card
 *    that stops advertising TLS, is a downgrade and is refused.
 * 2. **Card-advertised TLS** — an `https:` peer with no durable pin is pinned
 *    against its own verified card's `tls.spkiFingerprint`, and a later
 *    tls-absent card from that base URL is refused.
 * 3. **Never enrolled, no card TLS** — plain HTTP, today's behavior. §11.8 is
 *    explicit that there is no downgrade defense for a peer never seen over
 *    TLS; the SAS handshake is the mitigation at enrollment.
 *
 * An expected peer never takes the legacy unsigned path, redirects are never
 * followed, and no pin is ever adopted from the wire.
 */

export const MESH_PEER_CARD_PATH = "/v1/node";
export const PEER_CARD_CACHE_TTL_MS = 5 * 60 * 1_000;
export const PEER_CARD_MISS_CACHE_TTL_MS = 60 * 1_000;
export const PEER_CARD_FETCH_TIMEOUT_MS = 12_500;
export const PEER_CARD_STALE_MAX_AGE_MS = 15 * 60_000;

/** The peer presented a node card but it failed verification; refuse to send. */
export class PeerCardVerificationError extends Error {
  override readonly name = "PeerCardVerificationError";
  constructor(
    message: string,
    readonly baseUrl: string,
  ) {
    super(message);
  }
}

/** A card could not be reached; no request was submitted to that candidate. */
export class PeerCardUnavailableError extends PeerTransportError {
  override readonly name = "PeerCardUnavailableError";
  constructor(readonly baseUrl: string, cause: unknown) {
    super(`peer ${baseUrl} node card could not be fetched: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
  }
}

/**
 * §11.4/§11.8: a peer that has presented TLS must never be accepted on plain
 * HTTP, or with a card that has stopped attesting a TLS key, again.
 */
export class PeerTlsDowngradeError extends Error {
  override readonly name = "PeerTlsDowngradeError";
  constructor(
    message: string,
    readonly baseUrl: string,
  ) {
    super(message);
  }
}

export { PeerTlsPinError, PeerTransportError, PeerTimeoutError, PeerNotPostQuantumError };

export function isMeshPeerTrustError(error: unknown): boolean {
  return error instanceof PeerCardVerificationError
    || error instanceof PeerNotPostQuantumError
    || error instanceof PeerTlsDowngradeError
    || error instanceof PeerTlsPinError;
}

/** A trusted key for a base URL, and its TLS pin when it was enrolled over TLS. */
export type MeshPeerTrust = Pick<TrustedPeerRecord, "keyId" | "tlsSpkiFingerprint">
  & Partial<Pick<TrustedPeerRecord, "nodeId" | "label">>;

function conflictingIdentitiesError(normalized: string): PeerCardVerificationError {
  return new PeerCardVerificationError(`peer URL ${normalized} belongs to conflicting trusted identities; refusing to send`, normalized);
}

function distinctTrust<T extends MeshPeerTrust>(peers: Iterable<T>): T[] {
  const seen = new Set<string>();
  return Array.from(peers).filter((peer) => {
    const key = `${peer.keyId}\n${peer.tlsSpkiFingerprint ?? ""}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The trusted keys a send to this URL may prove: every record whose node
 * claims the URL as its broker URL or an HTTP alias. Several keys of one
 * machine are its current key beside old ones, and the peer's own card picks
 * among them when it is dialed (`createMeshPeerFetch`). Keys of different
 * machines that claim one URL are refused: the card says which machine
 * answers, but not which one the caller meant to reach.
 */
export function trustedMeshPeersForBrokerUrl(
  baseUrl: string,
  nodes: Iterable<NodeDefinition>,
  peers: Iterable<TrustedPeerRecord>,
): TrustedPeerRecord[] {
  const normalized = normalizeBaseUrl(baseUrl);
  const nodeIds = new Set(Array.from(nodes)
    .filter((node) => httpMeshUrlsForNode(node).some((url) => normalizeBaseUrl(url) === normalized))
    .map((node) => node.id));
  const matches = distinctTrust(Array.from(peers).filter((peer) => peer.nodeId && nodeIds.has(peer.nodeId)));
  if (new Set(matches.map((peer) => peer.nodeId)).size > 1) {
    throw conflictingIdentitiesError(normalized);
  }
  return matches;
}

/** The one trusted key for this URL. Refuses when several keys claim it. */
export function trustedMeshPeerForBrokerUrl(
  baseUrl: string,
  nodes: Iterable<NodeDefinition>,
  peers: Iterable<TrustedPeerRecord>,
): TrustedPeerRecord | undefined {
  const matches = trustedMeshPeersForBrokerUrl(baseUrl, nodes, peers);
  if (matches.length > 1) {
    throw conflictingIdentitiesError(normalizeBaseUrl(baseUrl));
  }
  return matches[0];
}

/**
 * `createMeshPeerFetch` trust from the trusted-peer records. When a machine
 * proves one of several keys on file for it, the others are stale: `revoke`
 * drops them and one line is logged. A caller that only reads omits `revoke`;
 * the runtime drops the stale key on its own next send.
 */
export function meshPeerTrustFromRecords(source: {
  nodes: () => Iterable<NodeDefinition>;
  peers: () => Iterable<TrustedPeerRecord>;
  revoke?: (keyId: string) => boolean;
  log?: (message: string) => void;
}): Pick<MeshPeerClientDeps, "trustedPeers" | "onStaleTrustedPeers"> {
  return {
    trustedPeers: (baseUrl) => trustedMeshPeersForBrokerUrl(baseUrl, source.nodes(), source.peers()),
    onStaleTrustedPeers: source.revoke
      ? (baseUrl, presented, stale) => {
        const revoked = stale.filter((peer) => source.revoke!(peer.keyId));
        if (revoked.length === 0) return;
        const short = (keyId: string) => keyId.slice(0, 12);
        source.log?.(`mesh: ${presented.label || presented.nodeId || baseUrl} presents key ${short(presented.keyId)} at ${baseUrl}; revoked its old key ${revoked.map((peer) => short(peer.keyId)).join(", ")}`);
      }
      : undefined,
  };
}

export type MeshPeerFetch = (
  baseUrl: string,
  path: string,
  init?: RequestInit,
) => Promise<Response>;

export type MeshPeerClientDeps = {
  /** defaults to loadOrCreateNodeIdentity on the standard support path, lazily */
  loadIdentity?: () => NodeIdentity;
  fetchImpl?: typeof fetch;
  now?: () => number;
  cardCacheTtlMs?: number;
  cardMissCacheTtlMs?: number;
  cardFetchTimeoutMs?: number;
  log?: (message: string) => void;
  /**
   * §11.4 trust resolution: the identity keyId this base URL must prove before
   * anything is sent. Supplied by the resolver that owns the `trusted_peers`
   * lookup (or the mDNS TXT `kid`, which is a hint to verify, never identity).
   */
  expectedPeerKeyId?: (baseUrl: string) => string | undefined;
  /**
   * §11.2 durable TLS pin (`trusted_peers.tls_spki_fingerprint`) for this base
   * URL. Sibling of `expectedPeerKeyId`; the same resolver owns both, and it
   * is the only writer of pins.
   */
  expectedPeerTlsPin?: (baseUrl: string) => string | undefined;
  /**
   * Every trusted key for this base URL. When given, it takes the place of
   * `expectedPeerKeyId` and `expectedPeerTlsPin`. With more than one (a
   * machine's current key beside an old one), the key the peer presents picks
   * the record: its card's keyId, and its TLS key when that record is pinned.
   * A peer that proves none of them is refused.
   */
  trustedPeers?: (baseUrl: string) => readonly MeshPeerTrust[];
  /**
   * Called after the peer proved `presented` out of several trusted keys for
   * its URL. `stale` are the others; the owner of the records drops them.
   */
  onStaleTrustedPeers?: (baseUrl: string, presented: MeshPeerTrust, stale: readonly MeshPeerTrust[]) => void;
  /** injectable pinned connector, stubbed in tests exactly as `fetchImpl` is */
  pinnedClient?: PinnedHttpsClient;
  /**
   * Called with every card that passed verification (hybrid Ed25519 +
   * ML-DSA-65 from Scout 0.7.2) and matched the expected key. The broker uses
   * it to learn the ML-DSA-65 key of a peer enrolled before 0.7.2.
   */
  onVerifiedPeerCard?: (card: SignedNodeCard, baseUrl: string) => void;
  /**
   * Optional supplier of this machine's own hybrid SignedNodeCard. Attached
   * once on a `401 peer_pq_key_unknown` retry so a peer enrolled before 0.7.2
   * can learn our ML-DSA-65 key without needing to dial us back.
   */
  localNodeCard?: () => SignedNodeCard | null | undefined;
};

type PeerCardCacheEntry =
  | { kind: "card"; keyId: string; tlsSpkiFingerprint?: string; expiresAt: number;
      verifiedAt: number; signedExpiresAt: number; expectedKeyId?: string; durablePin?: string }
  | { kind: "legacy"; expiresAt: number };

/** What the resolver expects of one base URL for the duration of one call. */
type PeerExpectation = {
  baseUrl: string;
  expectedKeyId?: string;
  durablePin?: string;
  isHttps: boolean;
};

/** The resolved outcome: whom we are talking to, and over which pinned key. */
type PeerResolution = {
  keyId?: string;
  pin?: string;
};

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/$/, "");
}

/**
 * §11.9 correction 1: the router answers `/v1/node` with
 * `{ ...node, card, gateMode }`, so the card lives one level down. Older
 * builds (and the P1 tests) returned the card at the top level. Accept both,
 * otherwise every real peer is misclassified as legacy and sent unsigned.
 */
function unwrapCardEnvelope(body: unknown): unknown {
  if (body && typeof body === "object" && "card" in body) {
    const inner = (body as { card?: unknown }).card;
    if (inner !== undefined && inner !== null) {
      return inner;
    }
  }
  return body;
}

/** A verified SignedNodeCard has these fields; a legacy NodeDefinition does not. */
function isCardShaped(value: unknown): value is SignedNodeCard {
  if (!value || typeof value !== "object") {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return typeof candidate.publicKey === "string"
    && typeof candidate.keyId === "string"
    && typeof candidate.fingerprint === "string"
    && typeof candidate.signature === "string";
}

function combineSignals(signals: Array<AbortSignal | undefined>): AbortSignal | undefined {
  const present = signals.filter((signal): signal is AbortSignal => Boolean(signal));
  if (present.length === 0) {
    return undefined;
  }
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any(present);
  }
  return present[0];
}

export function createMeshPeerFetch(deps: MeshPeerClientDeps = {}): MeshPeerFetch {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? (() => Date.now());
  const cardCacheTtlMs = deps.cardCacheTtlMs ?? PEER_CARD_CACHE_TTL_MS;
  const cardMissCacheTtlMs = deps.cardMissCacheTtlMs ?? PEER_CARD_MISS_CACHE_TTL_MS;
  const cardFetchTimeoutMs = deps.cardFetchTimeoutMs ?? PEER_CARD_FETCH_TIMEOUT_MS;
  const log = deps.log ?? ((message: string) => console.debug(`[openscout-runtime] ${message}`));

  const pinned = deps.pinnedClient ?? createPinnedHttpsClient({ now });

  const cardCache = new Map<string, PeerCardCacheEntry>();
  /**
   * §11.4 rule 2: a base URL that has advertised TLS may not go back to a
   * tls-absent card. The spec scopes this "for the cache TTL", but a card is
   * only ever re-fetched *after* its cache entry expires — so a memory with
   * the same TTL is always already expired at exactly the moment a refreshed
   * card could drop `tls`, and the guard would never fire. It is therefore
   * held for the life of the client: strictly stronger, and what §11.4 rule 1
   * means by "a peer that once presented TLS must never silently revert".
   * Legitimately dropping TLS is a re-enrollment event, not a card refresh.
   */
  const tlsAdvertised = new Map<string, string>();
  const legacyLogged = new Set<string>();
  let identity: NodeIdentity | undefined;

  function localIdentity(): NodeIdentity {
    identity ??= (deps.loadIdentity ?? loadOrCreateNodeIdentity)();
    return identity;
  }

  function noteLegacyPeer(baseUrl: string): void {
    if (legacyLogged.has(baseUrl)) {
      return;
    }
    legacyLogged.add(baseUrl);
    log(`peer ${baseUrl} presents no signed node card; sending unsigned requests (pre-trust-cone build)`);
  }

  function refusePeer(error: PeerNotPostQuantumError): PeerNotPostQuantumError {
    recordPostQuantumRefusal(error, now());
    return error;
  }

  /** What the resolver trusts for a base URL now: one key (or none), or several to choose from. */
  function trustFor(baseUrl: string): { keyId?: string; pin?: string } | { choices: readonly MeshPeerTrust[] } {
    if (!deps.trustedPeers) {
      return { keyId: deps.expectedPeerKeyId?.(baseUrl), pin: deps.expectedPeerTlsPin?.(baseUrl) };
    }
    const choices = distinctTrust(deps.trustedPeers(baseUrl));
    if (choices.length > 1) return { choices };
    return { keyId: choices[0]?.keyId, pin: choices[0]?.tlsSpkiFingerprint };
  }

  /** Whether the resolver still trusts this key and pin for the base URL. */
  function stillTrusted(baseUrl: string, keyId: string | undefined, pin: string | undefined): boolean {
    const trust = trustFor(baseUrl);
    if ("choices" in trust) {
      return trust.choices.some((choice) => choice.keyId === keyId && choice.tlsSpkiFingerprint === pin);
    }
    return trust.keyId === keyId && trust.pin === pin;
  }

  /** Reads and verifies the card a peer presents, before we know which trusted key it holds. */
  async function readPresentedCard(baseUrl: string, isHttps: boolean, choices: number, signal?: AbortSignal): Promise<SignedNodeCard> {
    let response: Response;
    try {
      response = await fetchCard({ baseUrl, isHttps }, undefined, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (isMeshPeerTrustError(error) || error instanceof PeerTimeoutError || (error instanceof Error && error.name === "TimeoutError")) {
        throw error;
      }
      throw new PeerCardUnavailableError(baseUrl, error);
    }
    const refuse = (why: string) => new PeerCardVerificationError(
      `peer ${baseUrl} is expected to prove one of ${choices} trusted keys but ${why}; refusing the legacy unsigned path`,
      baseUrl,
    );
    if (!response.ok) throw refuse(`its node card endpoint answered ${response.status}`);
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw refuse("its node card was not JSON");
    }
    const card = unwrapCardEnvelope(body);
    if (!isCardShaped(card)) throw refuse("it returned a legacy (non-card) node payload");
    if (!verifySignedNodeCard(card, now(), { requirePostQuantum: false })) {
      throw new PeerCardVerificationError(
        `peer ${baseUrl} presented a node card that failed verification; refusing to send`,
        baseUrl,
      );
    }
    return card;
  }

  /**
   * Several trusted keys claim this base URL: one machine's current key beside
   * old ones. The key the peer presents picks the record: its card's keyId,
   * and its TLS key when the record is pinned. `resolvePeer` then probes again
   * over that pin, so the TLS key on the wire is checked before anything is
   * sent.
   */
  async function presentedChoice(
    baseUrl: string,
    isHttps: boolean,
    choices: readonly MeshPeerTrust[],
    signal?: AbortSignal,
  ): Promise<MeshPeerTrust> {
    const cached = cardCache.get(baseUrl);
    const presented = cached?.kind === "card" && cached.expiresAt > now()
      ? { keyId: cached.keyId, tls: cached.tlsSpkiFingerprint }
      : await readPresentedCard(baseUrl, isHttps, choices.length, signal)
        .then((card) => ({ keyId: card.keyId, tls: card.tls?.spkiFingerprint }));
    const match = choices.find((choice) => choice.keyId === presented.keyId
      && (!choice.tlsSpkiFingerprint || choice.tlsSpkiFingerprint === presented.tls));
    if (!match) {
      cardCache.delete(baseUrl);
      throw new PeerCardVerificationError(
        `peer ${baseUrl} presents key ${presented.keyId}, which matches none of the ${choices.length} keys trusted for it; refusing to send`,
        baseUrl,
      );
    }
    return match;
  }

  /**
   * The legacy unsigned/plaintext path is only for never-seen, pre-trust-cone
   * peers (§11.4 rule 3). An expected peer that presents no card is refused.
   */
  function fallBackToLegacy(expectation: PeerExpectation, why: string): PeerResolution {
    const { baseUrl, expectedKeyId, durablePin } = expectation;
    if (durablePin || tlsAdvertised.has(baseUrl)) {
      // A peer we hold a pin for must never resolve to the unpinned path, not
      // even transiently: an unreachable card probe is a failure, not a
      // discovery that the peer is a pre-trust-cone build.
      cardCache.delete(baseUrl);
      throw new PeerTlsDowngradeError(
        `peer ${baseUrl} is pinned to a TLS key but ${why}; refusing the unpinned path`,
        baseUrl,
      );
    }
    if (expectedKeyId) {
      cardCache.delete(baseUrl);
      throw new PeerCardVerificationError(
        `peer ${baseUrl} is expected to prove key ${expectedKeyId} but ${why}; refusing the legacy unsigned path`,
        baseUrl,
      );
    }
    if (!allowClassical("mesh-signature")) {
      // A peer with no signed node card predates the trust cone, so it can
      // neither verify nor send hybrid signatures.
      throw refusePeer(new PeerNotPostQuantumError({
        channel: "mesh-signature",
        peer: baseUrl,
        reason: `${why}, so it predates signed mesh requests`,
      }));
    }
    cardCache.set(baseUrl, { kind: "legacy", expiresAt: now() + cardMissCacheTtlMs });
    noteLegacyPeer(baseUrl);
    return {};
  }

  /**
   * Card probe. A peer we already hold a pin for is probed over the pinned
   * channel. A peer we hold no pin for is probed over an unauthenticated TLS
   * connection when its base URL is `https:` — every mesh certificate is
   * self-signed, so no chain can validate, and the card is authenticated by
   * its signature and keyId rather than by the channel. Whatever pin that card
   * attests then governs every request that follows.
   */
  async function fetchCard(
    expectation: PeerExpectation,
    pin: string | undefined,
    callerSignal?: AbortSignal,
  ): Promise<Response> {
    const url = `${expectation.baseUrl}${MESH_PEER_CARD_PATH}`;
    const init: RequestInit = {
      headers: { accept: "application/json" },
      redirect: "error",
      signal: combineSignals([callerSignal, AbortSignal.timeout(cardFetchTimeoutMs)]),
    };
    if (!expectation.isHttps) {
      return fetchImpl(url, init);
    }
    if (pin) {
      return pinned.fetch(url, { spkiFingerprint: pin, expectedKeyId: expectation.expectedKeyId }, init);
    }
    return pinned.probeFetch(url, init);
  }

  async function resolvePeer(
    expectation: PeerExpectation,
    callerSignal?: AbortSignal,
  ): Promise<PeerResolution> {
    const { baseUrl, expectedKeyId, durablePin } = expectation;
    let cached = cardCache.get(baseUrl);
    if (cached?.kind === "card" && (cached.expectedKeyId !== expectedKeyId || cached.durablePin !== durablePin)) {
      cardCache.delete(baseUrl);
      pinned.invalidate(new URL(baseUrl).origin);
      cached = undefined;
    }
    callerSignal?.throwIfAborted();
    if (cached && cached.expiresAt > now()) {
      if (cached.kind === "legacy") {
        return fallBackToLegacy(expectation, "it presents no signed node card");
      }
      if (expectedKeyId && cached.keyId !== expectedKeyId) {
        cardCache.delete(baseUrl);
        throw new PeerCardVerificationError(
          `peer ${baseUrl} presented a card for key ${cached.keyId} but ${expectedKeyId} was expected; refusing to send`,
          baseUrl,
        );
      }
      return { keyId: cached.keyId, pin: durablePin ?? cached.tlsSpkiFingerprint };
    }

    let response: Response;
    try {
      response = await fetchCard(expectation, durablePin, callerSignal);
    } catch (error) {
      callerSignal?.throwIfAborted();
      const timedOut = error instanceof PeerTimeoutError || (error instanceof Error && error.name === "TimeoutError");
      // Refresh timeout is not new identity evidence. Reuse only a card verified
      // under this same still-current enrollment, and never extend its lifetime.
      const age = cached?.kind === "card" ? now() - cached.verifiedAt : -1;
      if (timedOut && cached?.kind === "card" && expectedKeyId && durablePin
        && cached.keyId === expectedKeyId && cached.tlsSpkiFingerprint === durablePin
        && age >= 0 && age <= PEER_CARD_STALE_MAX_AGE_MS && cached.signedExpiresAt > now()
        && stillTrusted(baseUrl, expectedKeyId, durablePin)) {
        return { keyId: cached.keyId, pin: durablePin };
      }
      // A pinned probe that fails the pin is a refusal, never a legacy peer.
      if (isMeshPeerTrustError(error)) {
        cardCache.delete(baseUrl);
        throw error;
      }
      if (timedOut) throw error;
      // A failed dial proves neither a legacy peer nor an invalid identity.
      // Let routing try another authenticated alias without ever submitting
      // an unsigned request to this unreachable candidate.
      throw new PeerCardUnavailableError(baseUrl, error);
    }

    if (!response.ok) {
      return fallBackToLegacy(expectation, `its node card endpoint answered ${response.status}`);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return fallBackToLegacy(expectation, "its node card was not JSON");
    }

    const card = unwrapCardEnvelope(body);
    if (!isCardShaped(card)) {
      return fallBackToLegacy(expectation, "it returned a legacy (non-card) node payload");
    }

    if (!verifySignedNodeCard(card, now(), { requirePostQuantum: false })) {
      cardCache.delete(baseUrl);
      throw new PeerCardVerificationError(
        `peer ${baseUrl} presented a node card that failed verification; refusing to send`,
        baseUrl,
      );
    }

    // §11.4: the card's keyId must equal what we expect before anything is sent.
    if (expectedKeyId && card.keyId !== expectedKeyId) {
      cardCache.delete(baseUrl);
      throw new PeerCardVerificationError(
        `peer ${baseUrl} presented a card for key ${card.keyId} but ${expectedKeyId} was expected; refusing to send`,
        baseUrl,
      );
    }

    // Scout 0.7.2: a genuine card from a classical-only Scout is refused with
    // what to upgrade, not as a forgery. Its version is signed into the card.
    const refusal = nodeCardPostQuantumRefusal(card);
    if (refusal) {
      cardCache.delete(baseUrl);
      throw refusePeer(refusal);
    }
    if (!allowClassical("node-card")) {
      if (!verifySignedNodeCard(card, now())) {
        cardCache.delete(baseUrl);
        throw new PeerCardVerificationError(
          `peer ${baseUrl} presented a node card whose ML-DSA-65 signature failed verification; refusing to send`,
          baseUrl,
        );
      }
    }
    deps.onVerifiedPeerCard?.(card, baseUrl);

    const cardPin = card.tls?.spkiFingerprint;
    const previouslyAdvertised = tlsAdvertised.get(baseUrl);
    if (durablePin) {
      // §11.2/§11.4: a durable pin is never cleared or silently replaced.
      if (!cardPin) {
        cardCache.delete(baseUrl);
        throw new PeerTlsDowngradeError(
          `peer ${baseUrl} holds a durable TLS pin but its card no longer attests a TLS key; refusing to send`,
          baseUrl,
        );
      }
      if (cardPin !== durablePin) {
        cardCache.delete(baseUrl);
        throw new PeerTlsPinError(
          `peer ${baseUrl} attests TLS key ${cardPin} but ${durablePin} is pinned; a TLS-key change is a deliberate re-enrollment event — revoke and re-enroll this peer`,
          baseUrl,
          durablePin,
          cardPin,
        );
      }
    } else if (!cardPin && previouslyAdvertised) {
      cardCache.delete(baseUrl);
      throw new PeerTlsDowngradeError(
        `peer ${baseUrl} advertised TLS key ${previouslyAdvertised} and now presents a card without one; refusing to send`,
        baseUrl,
      );
    }

    if (cardPin) {
      tlsAdvertised.set(baseUrl, cardPin);
    }

    const expiresAt = Math.min(now() + cardCacheTtlMs, card.expiresAt);
    cardCache.set(baseUrl, {
      kind: "card",
      verifiedAt: now(), signedExpiresAt: card.expiresAt, expectedKeyId, durablePin,
      keyId: card.keyId,
      tlsSpkiFingerprint: cardPin,
      expiresAt,
    });
    return { keyId: card.keyId, pin: durablePin ?? cardPin };
  }

  return async (baseUrl, path, init = {}) => {
    const normalized = normalizeBaseUrl(baseUrl);
    const url = `${normalized}${path}`;
    const method = (init.method ?? "GET").toUpperCase();
    const parsed = new URL(url);
    const signingPath = parsed.pathname + parsed.search;
    const isHttps = parsed.protocol === "https:";
    const trust = trustFor(normalized);
    let presented: { choice: MeshPeerTrust; stale: MeshPeerTrust[] } | undefined;
    let expectation: PeerExpectation;
    if ("choices" in trust) {
      if (!isHttps && trust.choices.every((choice) => choice.tlsSpkiFingerprint)) {
        throw new PeerTlsDowngradeError(
          `peer ${normalized} holds a durable TLS pin; refusing to send over ${parsed.protocol}//`,
          normalized,
        );
      }
      const choice = await presentedChoice(normalized, isHttps, trust.choices, init.signal ?? undefined);
      presented = { choice, stale: trust.choices.filter((other) => other !== choice) };
      expectation = { baseUrl: normalized, expectedKeyId: choice.keyId, durablePin: choice.tlsSpkiFingerprint, isHttps };
    } else {
      expectation = { baseUrl: normalized, expectedKeyId: trust.keyId, durablePin: trust.pin, isHttps };
    }

    // §11.4 rule 1: a pinned peer is never reachable over plaintext again.
    if (expectation.durablePin && !expectation.isHttps) {
      throw new PeerTlsDowngradeError(
        `peer ${normalized} holds a durable TLS pin; refusing to send over ${parsed.protocol}//`,
        normalized,
      );
    }

    const send = async (resolution: PeerResolution, extraHeaders?: Record<string, string>): Promise<Response> => {
      init.signal?.throwIfAborted();
      if (!stillTrusted(normalized, expectation.expectedKeyId, expectation.durablePin)) {
        cardCache.delete(normalized); pinned.invalidate(new URL(normalized).origin);
        throw new PeerCardVerificationError("peer trust changed during request; refusing to send", normalized);
      }
      // Redirects must never move a pinned, keyId-bound request to another origin.
      return withTraceSpan({
        name: `mesh.http ${method} ${parsed.pathname}`,
        kind: "CLIENT",
        attributes: {
          "http.request.method": method,
          "url.path": parsed.pathname,
          "peer.base_url": normalized,
        },
      }, async (span) => {
        const headers = new Headers(init.headers);
        injectTraceHeaders(headers, span.context);
        const requestInit: RequestInit = { ...init, headers, redirect: init.redirect ?? "error" };
        let response: Response;
        if (!resolution.keyId) {
          response = await fetchImpl(url, requestInit);
        } else {
          const body = typeof init.body === "string" || Buffer.isBuffer(init.body)
            ? init.body
            : undefined;
          const authHeaders = signPeerRequestHybrid(localIdentity(), {
            method,
            path: signingPath,
            body,
            destinationKeyId: resolution.keyId,
          });
          for (const [name, value] of Object.entries(authHeaders)) {
            headers.set(name, value);
          }
          if (extraHeaders) {
            for (const [name, value] of Object.entries(extraHeaders)) {
              headers.set(name, value);
            }
          }
          const signed: RequestInit = { ...requestInit, headers };
          response = resolution.pin && expectation.isHttps
            ? await pinned.fetch(
              url,
              { spkiFingerprint: resolution.pin, expectedKeyId: resolution.keyId },
              signed,
            )
            : await fetchImpl(url, signed);
        }
        span.setAttribute("http.response.status_code", response.status);
        if (response.status >= 500) span.setStatus("ERROR", `HTTP ${response.status}`);
        return response;
      });
    };

    const sendWithPqCardRetry = async (resolution: PeerResolution): Promise<Response> => {
      const response = await send(resolution);
      if (response.status !== 401 || !resolution.keyId || !deps.localNodeCard) {
        return response;
      }
      const reasonText = await response.clone().text().catch(() => "");
      if (!reasonText.includes(PEER_PQ_KEY_UNKNOWN)) {
        return response;
      }
      const card = deps.localNodeCard();
      if (!card?.pqSigning || card.pqSigning.algorithm !== "ml-dsa-65") {
        return response;
      }
      return send(resolution, {
        [PEER_AUTH_PQ_HEADERS.nodeCard]: encodePeerNodeCardHeader(card),
      });
    };

    const resolution = await resolvePeer(expectation, init.signal ?? undefined);
    if (presented && presented.stale.length > 0) {
      // The peer proved this key over its card and, when pinned, its TLS key.
      // The other keys on file for its URL are stale; a failure to drop them
      // must not stop this send.
      try {
        deps.onStaleTrustedPeers?.(normalized, presented.choice, presented.stale);
      } catch (error) {
        log(`could not drop stale trusted keys for ${normalized}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    try {
      return await sendWithPqCardRetry(resolution);
    } catch (error) {
      if (!(error instanceof PeerTlsPinError) || !resolution.pin) {
        throw error;
      }
      // §11.4 pin-mismatch recovery: drop the cached card and session, re-fetch
      // the card once over the pinned path, retry once, then fail closed. A
      // genuine mismatch means the TLS *key* changed, which routine renewal
      // never does — so it is handled as a deliberate re-enrollment event and
      // never as a silent pin update from the wire.
      cardCache.delete(normalized);
      pinned.invalidate(new URL(normalized).origin);
      try {
        const recovered = await resolvePeer(expectation, init.signal ?? undefined);
        return await sendWithPqCardRetry(recovered);
      } catch (retryError) {
        // Once the send observed a real pin failure, an unavailable recovery
        // probe cannot turn it into mere unreachability and authorize fallback.
        throw new PeerTlsPinError(
          `peer ${normalized} still does not prove the pinned TLS key after one re-fetch and retry (${retryError instanceof Error ? retryError.message : String(retryError)}); refusing to send — revoke and re-enroll this peer deliberately`,
          normalized,
          resolution.pin,
          error.observedFingerprint,
        );
      }
    }
  };
}

/** Shared default client: this node's on-disk identity, global fetch. */
export const meshPeerFetch: MeshPeerFetch = createMeshPeerFetch();
