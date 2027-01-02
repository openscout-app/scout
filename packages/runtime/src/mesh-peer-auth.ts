import { createHash, randomBytes } from "node:crypto";

import {
  canonicalJson,
  nodeKeyId,
  signNodePayload,
  signNodePayloadPq,
  verifyNodeSignature,
  verifyNodeSignaturePq,
  type NodeIdentity,
  type NodeSignatureAlgorithm,
  type SignedNodeCard,
} from "./node-identity-wire.js";
import type { AccessDelegation } from "./mesh-access.js";
import { allowClassical, peerNotPostQuantumMessage } from "./post-quantum-policy.js";

/**
 * Reason prefix when an enrolled peer signs with ML-DSA-65 but this machine
 * has no ML-DSA-65 key on file for it yet (enrolled before 0.7.2). The key is
 * learned from the peer's verified signed node card on the next contact, or
 * by enrolling again.
 */
export const PEER_PQ_KEY_UNKNOWN = "peer_pq_key_unknown";

/** Where a trusted peer's ML-DSA-65 public key is kept in its record metadata. */
export const TRUSTED_PEER_PQ_KEY_METADATA = "pqSigningPublicKey";

export function trustedPeerPqSigningKey(metadata: Record<string, unknown> | undefined | null): string | undefined {
  const value = metadata?.[TRUSTED_PEER_PQ_KEY_METADATA];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Record metadata that carries a verified card's ML-DSA-65 key, or nothing. */
export function trustedPeerPqMetadataFromCard(
  card: { pqSigning?: { algorithm: string; publicKey: string } },
  metadata?: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (!card.pqSigning || card.pqSigning.algorithm !== "ml-dsa-65") return metadata;
  return { ...(metadata ?? {}), [TRUSTED_PEER_PQ_KEY_METADATA]: card.pqSigning.publicKey };
}

/**
 * Mesh trust cone (docs/proposals/mesh-trust-cone.md section 4): every
 * non-public peer→broker request carries an Ed25519 signature over the request
 * plus a timestamp and nonce, and optionally an additive ML-DSA-65 co-signature
 * (`ed25519+ml-dsa-65`) for hybrid post-quantum authentication. No shared
 * secrets; enrollment state is the only trust root.
 */

export const PEER_AUTH_HEADERS = {
  peer: "x-openscout-peer",
  ts: "x-openscout-ts",
  nonce: "x-openscout-nonce",
  signature: "x-openscout-signature",
} as const;

export const PEER_AUTH_PQ_HEADERS = {
  pqSignature: "x-openscout-signature-pq",
  signatureAlgorithm: "x-openscout-signature-alg",
  /** Optional base64url-encoded SignedNodeCard attached once on 401 peer_pq_key_unknown retry. */
  nodeCard: "x-openscout-node-card",
} as const;

const MAX_PEER_NODE_CARD_HEADER_CHARS = 16 * 1024;

export function encodePeerNodeCardHeader(card: SignedNodeCard): string {
  return Buffer.from(JSON.stringify(card), "utf8").toString("base64url");
}

export function decodePeerNodeCardHeader(raw: string | undefined): SignedNodeCard | null {
  if (!raw || raw.length === 0 || raw.length > MAX_PEER_NODE_CARD_HEADER_CHARS) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8")) as Partial<SignedNodeCard>;
    if (!parsed || typeof parsed !== "object" || typeof parsed.publicKey !== "string" || typeof parsed.keyId !== "string") {
      return null;
    }
    return parsed as SignedNodeCard;
  } catch {
    return null;
  }
}

export type MeshPeerTier = "observe" | "control";

export const PEER_AUTH_MAX_SKEW_MS = 5 * 60 * 1_000;

/** Grace below broker boot time for peer clocks running slightly behind. */
export const PRE_BOOT_GRACE_MS = 15 * 1_000;

export type PeerAuthPrincipal = {
  /** full SHA-256 key ID of the enrolled peer */
  keyId: string;
  tier: MeshPeerTier;
  /** Algorithm verified for this request (`ed25519` or hybrid `ed25519+ml-dsa-65`). */
  algorithm?: NodeSignatureAlgorithm;
};

export type PeerAuthLookup = (keyId: string) =>
  | { publicKey: string; tier: MeshPeerTier; pqPublicKey?: string; label?: string }
  | undefined;

/** Durable-or-memory atomic nonce claim (SQLite in the broker, map in tests). */
export type PeerNonceClaim = {
  claim: (keyId: string, nonce: string, now: number) => boolean;
};

export type PeerRequestHeaders = {
  peer?: string | undefined;
  ts?: string | undefined;
  nonce?: string | undefined;
  signature?: string | undefined;
  pqSignature?: string | undefined;
  signatureAlgorithm?: string | undefined;
  nodeCard?: string | undefined;
};

export type VerifyPeerRequestResult =
  | { ok: true; principal: PeerAuthPrincipal }
  | { ok: false; reason: string };

const SIGNING_PAYLOAD_VERSION = "v1";

function assertNoNewlines(component: string, name: string): void {
  if (component.includes("\n") || component.includes("\r")) {
    throw new Error(`peer request ${name} must not contain newlines`);
  }
}

/**
 * Canonical signing payload. Binds the destination node key ID so a
 * request signed for node A cannot be replayed against node B, and every
 * component is newline-checked so the `\n` framing cannot be smuggled across
 * field boundaries.
 */
export function peerRequestSigningPayload(input: {
  method: string;
  /** pathname + query, exactly as sent/received */
  path: string;
  bodySha256Hex: string;
  destinationKeyId: string;
  ts: number;
  nonce: string;
}): string {
  const method = input.method.toUpperCase();
  assertNoNewlines(method, "method");
  assertNoNewlines(input.path, "path");
  assertNoNewlines(input.bodySha256Hex, "body hash");
  assertNoNewlines(input.destinationKeyId, "destination key ID");
  assertNoNewlines(input.nonce, "nonce");
  return [
    SIGNING_PAYLOAD_VERSION,
    method,
    input.path,
    input.bodySha256Hex,
    input.destinationKeyId,
    String(input.ts),
    input.nonce,
  ].join("\n");
}

export function sha256Hex(body: Buffer | string): string {
  return createHash("sha256").update(body).digest("hex");
}

/** Sign an outgoing peer request; returns the headers to attach. */
export function signPeerRequest(
  identity: NodeIdentity,
  input: {
    method: string;
    path: string;
    body?: Buffer | string;
    /** key ID of the node this request is addressed to */
    destinationKeyId: string;
    ts?: number;
    nonce?: string;
  },
): Record<typeof PEER_AUTH_HEADERS[keyof typeof PEER_AUTH_HEADERS], string> {
  const ts = input.ts ?? Date.now();
  const nonce = input.nonce ?? randomBytes(16).toString("base64");
  const payload = peerRequestSigningPayload({
    method: input.method,
    path: input.path,
    bodySha256Hex: sha256Hex(input.body ?? ""),
    destinationKeyId: input.destinationKeyId,
    ts,
    nonce,
  });
  return {
    [PEER_AUTH_HEADERS.peer]: nodeKeyId(identity.publicKey),
    [PEER_AUTH_HEADERS.ts]: String(ts),
    [PEER_AUTH_HEADERS.nonce]: nonce,
    [PEER_AUTH_HEADERS.signature]: signNodePayload(identity, payload),
  };
}

/**
 * Sign an outgoing peer request with hybrid `ed25519+ml-dsa-65` headers when
 * `identity.pqSigning` is present, falling back to classical Ed25519 headers otherwise.
 */
export function signPeerRequestHybrid(
  identity: NodeIdentity,
  input: Parameters<typeof signPeerRequest>[1],
): Record<string, string> {
  const ts = input.ts ?? Date.now();
  const nonce = input.nonce ?? randomBytes(16).toString("base64");
  const payload = peerRequestSigningPayload({
    method: input.method,
    path: input.path,
    bodySha256Hex: sha256Hex(input.body ?? ""),
    destinationKeyId: input.destinationKeyId,
    ts,
    nonce,
  });
  const pq = signNodePayloadPq(identity, payload);
  return {
    [PEER_AUTH_HEADERS.peer]: nodeKeyId(identity.publicKey),
    [PEER_AUTH_HEADERS.ts]: String(ts),
    [PEER_AUTH_HEADERS.nonce]: nonce,
    [PEER_AUTH_HEADERS.signature]: signNodePayload(identity, payload),
    ...(pq ? {
      [PEER_AUTH_PQ_HEADERS.signatureAlgorithm]: "ed25519+ml-dsa-65",
      [PEER_AUTH_PQ_HEADERS.pqSignature]: pq.signature,
    } : {}),
  };
}

/**
 * In-memory replay guard: nonces are remembered per key ID for the skew
 * window, then swept. The cache dies with the process, so verifiers must also
 * pass `bootedAt` — timestamps predating boot are rejected before the cache is
 * consulted, closing the restart replay hole.
 */
export class PeerNonceCache implements PeerNonceClaim {
  private readonly seen = new Map<string, Map<string, number>>();

  constructor(
    private readonly maxSkewMs: number = PEER_AUTH_MAX_SKEW_MS,
    private readonly maxEntriesPerPeer = 10_000,
  ) {}

  /** Returns true when the nonce is fresh (and records it); false on replay. */
  claim(keyId: string, nonce: string, now: number = Date.now()): boolean {
    this.sweep(now);
    let forPeer = this.seen.get(keyId);
    if (!forPeer) {
      forPeer = new Map();
      this.seen.set(keyId, forPeer);
    }
    if (forPeer.has(nonce)) {
      return false;
    }
    if (forPeer.size >= this.maxEntriesPerPeer) {
      return false;
    }
    forPeer.set(nonce, now + this.maxSkewMs);
    return true;
  }

  private sweep(now: number): void {
    for (const [keyId, nonces] of this.seen) {
      // Oldest first, so a claim costs what has expired and not what is held.
      for (const [nonce, expiresAt] of nonces) {
        if (expiresAt > now) break;
        nonces.delete(nonce);
      }
      if (nonces.size === 0) {
        this.seen.delete(keyId);
      }
    }
  }
}

export type VerifyPeerRequestInput = {
  method: string;
  /** pathname including query string, exactly as received */
  path: string;
  body?: Buffer | string;
  headers: PeerRequestHeaders;
  /** this node's key ID; a request signed for another node is rejected */
  destinationKeyId: string;
  lookupPeer: PeerAuthLookup;
  nonceClaim: PeerNonceClaim;
  /**
   * Process boot time. Timestamps before boot are rejected (small grace for
   * clock skew), closing the in-window replay hole left by the nonce cache
   * being in-memory only. Requests genuinely in flight across a restart are
   * retried by the caller.
   */
  bootedAt: number;
  now?: number;
  maxSkewMs?: number;
  /**
   * Reject requests that do not verify a hybrid ML-DSA-65 co-signature.
   * Defaults to true from Scout 0.7.2 (false only under the logged emergency
   * switch OPENSCOUT_ALLOW_CLASSICAL_CRYPTO=1). Guest and scoped-device
   * requests are held to the same rule.
   */
  requirePostQuantum?: boolean;
  /**
   * How this kind of credential is upgraded, for the refusal message.
   * Defaults to a Scout peer: upgrade to Scout 0.7.2 with `scout update`.
   */
  postQuantumUpgrade?: {
    /** e.g. "guest", "scoped device" */
    kind: string;
    requirement: string;
    upgrade: string;
    /** what to do when the credential carries no ML-DSA-65 key */
    missingKey: string;
  };
};

export function verifyPeerRequest(input: VerifyPeerRequestInput): VerifyPeerRequestResult {
  return verifySignedPeerRequest(input, peerRequestSigningPayload);
}

function verifySignedPeerRequest(input: VerifyPeerRequestInput, buildPayload: typeof peerRequestSigningPayload): VerifyPeerRequestResult {
  const now = input.now ?? Date.now();
  const maxSkewMs = input.maxSkewMs ?? PEER_AUTH_MAX_SKEW_MS;
  const { peer, ts, nonce, signature, pqSignature, signatureAlgorithm } = input.headers;

  if (!peer || !ts || !nonce || !signature) {
    return { ok: false, reason: "missing peer auth headers" };
  }
  const timestamp = Number(ts);
  if (!Number.isFinite(timestamp) || Math.abs(now - timestamp) > maxSkewMs) {
    return { ok: false, reason: "timestamp outside acceptable skew" };
  }
  if (timestamp < input.bootedAt - PRE_BOOT_GRACE_MS) {
    return { ok: false, reason: "timestamp predates broker boot" };
  }
  const enrolled = input.lookupPeer(peer);
  if (!enrolled) {
    return { ok: false, reason: `peer ${peer} is not enrolled` };
  }
  let payload: string;
  try {
    payload = buildPayload({
      method: input.method,
      path: input.path,
      bodySha256Hex: sha256Hex(input.body ?? ""),
      destinationKeyId: input.destinationKeyId,
      ts: timestamp,
      nonce,
    });
  } catch {
    return { ok: false, reason: "malformed signing components" };
  }
  if (!verifyNodeSignature(enrolled.publicKey, payload, signature)) {
    return { ok: false, reason: "invalid signature" };
  }
  let verifiedAlgorithm: NodeSignatureAlgorithm = "ed25519";
  const requirePostQuantum = input.requirePostQuantum ?? !allowClassical("mesh-signature");
  if (enrolled.pqPublicKey || requirePostQuantum) {
    const kind = input.postQuantumUpgrade?.kind ?? "peer";
    const peerName = enrolled.label ? `${enrolled.label} (${peer.slice(0, 12)})` : `${kind} ${peer.slice(0, 12)}`;
    if (!pqSignature) {
      return {
        ok: false,
        reason: peerNotPostQuantumMessage({
          channel: "mesh-signature",
          peer: peerName,
          reason: "it signed this request with Ed25519 only",
          ...(input.postQuantumUpgrade
            ? { requirement: input.postQuantumUpgrade.requirement, upgrade: input.postQuantumUpgrade.upgrade }
            : {}),
        }),
      };
    }
    if (!enrolled.pqPublicKey) {
      return {
        ok: false,
        reason: `${PEER_PQ_KEY_UNKNOWN}: this machine has no ML-DSA-65 key on file for ${peerName} yet; `
          + (input.postQuantumUpgrade?.missingKey
            ?? "it is learned from that peer's signed node card on the next contact, or enroll it again (scout mesh enroll)"),
      };
    }
    if (signatureAlgorithm && signatureAlgorithm !== "ed25519+ml-dsa-65") {
      return { ok: false, reason: `unsupported signature algorithm ${signatureAlgorithm}` };
    }
    if (!verifyNodeSignaturePq(enrolled.pqPublicKey, payload, pqSignature)) {
      return { ok: false, reason: "invalid post-quantum signature" };
    }
    verifiedAlgorithm = "ed25519+ml-dsa-65";
  }
  if (!input.nonceClaim.claim(peer, nonce, now)) {
    return { ok: false, reason: "nonce replay" };
  }
  return {
    ok: true,
    principal: verifiedAlgorithm === "ed25519+ml-dsa-65"
      ? { keyId: peer, tier: enrolled.tier, algorithm: verifiedAlgorithm }
      : { keyId: peer, tier: enrolled.tier },
  };
}

export const SCOPED_DEVICE_POST_QUANTUM_UPGRADE = {
  kind: "scoped device",
  requirement: "a hybrid device key (Ed25519 + ML-DSA-65)",
  upgrade: "create a new device with `scout mesh access device create` and have its principal sign a new delegation that carries devicePqPublicKey",
  missingKey: "its delegation carries no devicePqPublicKey; create a new device with `scout mesh access device create` and sign a new delegation for it",
};

export const GUEST_POST_QUANTUM_UPGRADE = {
  kind: "guest",
  requirement: "scout-tailscale 0.4.0 or newer (Ed25519 + ML-DSA-65)",
  upgrade: "upgrade scout-tailscale on the guest machine and pair again",
  missingKey: "its guest grant carries no ML-DSA-65 key; upgrade scout-tailscale on the guest machine and pair again so the new grant includes it",
};

/** Scoped signatures use an explicit domain separate from legacy machine access.
 * The delegation hash includes its signature, binding the exact certificate.
 */
export function scopedPeerRequestSigningPayload(input: Parameters<typeof peerRequestSigningPayload>[0] & {
  networkId: string;
  principalId: string;
  delegationHash: string;
}): string {
  for (const value of [input.networkId, input.principalId, input.delegationHash]) {
    if (!/^[0-9a-f]{64}$/.test(value)) throw new Error("invalid scoped signing context");
  }
  return [
    "v2-scoped",
    ...peerRequestSigningPayload(input).split("\n").slice(1),
    input.networkId,
    input.principalId,
    input.delegationHash,
  ].join("\n");
}

function scopedContext(delegation: AccessDelegation) {
  return { networkId: delegation.networkId, principalId: delegation.principalId, delegationHash: sha256Hex(canonicalJson(delegation)) };
}

/** Signs with Ed25519, plus ML-DSA-65 when the device identity has it (Scout 0.7.2 devices do). */
export function signScopedPeerRequest(identity: NodeIdentity, input: Parameters<typeof signPeerRequest>[1] & {
  delegation: AccessDelegation;
}): Record<string, string> {
  const ts = input.ts ?? Date.now();
  const nonce = input.nonce ?? randomBytes(16).toString("base64");
  const payload = scopedPeerRequestSigningPayload({
    method: input.method, path: input.path, bodySha256Hex: sha256Hex(input.body ?? ""),
    destinationKeyId: input.destinationKeyId, ts, nonce, ...scopedContext(input.delegation),
  });
  const pq = signNodePayloadPq(identity, payload);
  return {
    [PEER_AUTH_HEADERS.peer]: nodeKeyId(identity.publicKey),
    [PEER_AUTH_HEADERS.ts]: String(ts),
    [PEER_AUTH_HEADERS.nonce]: nonce,
    [PEER_AUTH_HEADERS.signature]: signNodePayload(identity, payload),
    ...(pq ? {
      [PEER_AUTH_PQ_HEADERS.signatureAlgorithm]: "ed25519+ml-dsa-65",
      [PEER_AUTH_PQ_HEADERS.pqSignature]: pq.signature,
    } : {}),
  };
}

/** Caller validates the body delegation and supplies that expected context.
 * No unsigned context headers are accepted. The caller owns nonce namespacing.
 */
export function verifyScopedPeerRequest(input: VerifyPeerRequestInput & {
  delegation: AccessDelegation;
}): VerifyPeerRequestResult {
  // Scout 0.7.2: the device's ML-DSA-65 key is bound into the delegation its
  // principal signed (`devicePqPublicKey`), and the request must carry the
  // hybrid signature, strict by default like every mesh request.
  return verifySignedPeerRequest({
    ...input,
    postQuantumUpgrade: input.postQuantumUpgrade ?? SCOPED_DEVICE_POST_QUANTUM_UPGRADE,
  }, (components) => scopedPeerRequestSigningPayload({
    ...components, ...scopedContext(input.delegation),
  }));
}
