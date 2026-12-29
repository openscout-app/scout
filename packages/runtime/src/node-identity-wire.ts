import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify } from "node:crypto";
import { ml_dsa65 } from "@noble/post-quantum/ml-dsa.js";
import { PeerNotPostQuantumError, allowClassical } from "./post-quantum-policy.js";

/**
 * Signed-card capability of a Scout (0.7.2+) that signs every mesh request
 * with the hybrid Ed25519 + ML-DSA-65 signature.
 */
export const MESH_PQ_REQUESTS_CAPABILITY = "mesh-pq-requests";

export const NODE_FINGERPRINT_PREFIX = "osc1";
export const NODE_CARD_TTL_MS = 24 * 60 * 60 * 1_000;
export const MLDSA65_PUBLIC_KEY_BYTES = 1952;
export const MLDSA65_SECRET_KEY_BYTES = 4032;
export const MLDSA65_SIGNATURE_BYTES = 3309;

export type NodeSignatureAlgorithm = "ed25519" | "ed25519+ml-dsa-65";

export type NodePqSigningKeyPair = {
  algorithm: "ml-dsa-65";
  /** base64 raw FIPS 204 ML-DSA-65 public key (1952 bytes) */
  publicKey: string;
  /** base64 raw FIPS 204 ML-DSA-65 secret key (4032 bytes) — never leaves this machine */
  secretKey: string;
};

export type NodePqPublicKey = {
  algorithm: "ml-dsa-65";
  /** base64 raw FIPS 204 ML-DSA-65 public key (1952 bytes) */
  publicKey: string;
};

export type NodePqSignature = {
  algorithm: "ml-dsa-65";
  /** base64 raw FIPS 204 ML-DSA-65 signature (3309 bytes) */
  signature: string;
};

export { canonicalMeshNodeId, stripBonjourCollisionSuffix } from "./bonjour-hostname.js";


export type NodeIdentity = {
  version: 1;
  /** base64 DER (spki) Ed25519 public key */
  publicKey: string;
  /** base64 DER (pkcs8) Ed25519 private key — never leaves this machine */
  privateKey: string;
  createdAt: number;
  /**
   * Stable, human-readable machine qualifier used by broker and agent ids.
   * Persisting it prevents DHCP/mDNS hostname collision suffixes from changing
   * local authority across broker restarts.
   */
  nodeQualifier?: string;
  /**
   * Optional FIPS 204 ML-DSA-65 signing key pair for hybrid post-quantum
   * (`ed25519+ml-dsa-65`) node card and peer request authentication.
   */
  pqSigning?: NodePqSigningKeyPair;
  /**
   * How this file came to exist on this host: `new` when the key was minted
   * here (peers that trusted an earlier key must re-approve it), `adopted`
   * when an existing key was copied into the identity home from a legacy
   * store. Absent on files written before the identity home existed.
   */
  origin?: NodeIdentityOrigin;
};

export type NodeIdentityOrigin = {
  reason: "new" | "adopted";
  /** ms epoch when this file was written for that reason */
  at: number;
  /** For `adopted`: the legacy file the key was copied from. */
  from?: string;
};

/** §11.2: additive TLS attestation on the signed node card (P1.5). */
export type NodeCardTls = {
  /** SHA-256 hex (64 lowercase) of the TLS certificate's SubjectPublicKeyInfo DER */
  spkiFingerprint: string;
};

export type SignedNodeCard = {
  nodeId: string;
  label: string;
  publicKey: string;
  /** full SHA-256 hex of the public key — canonical machine identity */
  keyId: string;
  /** display-only human anchor */
  fingerprint: string;
  version: string;
  capabilities: string[];
  endpoints: string[];
  issuedAt: number;
  expiresAt: number;
  nonce: string;
  /**
   * Optional §11.2 TLS attestation. Included in the signed canonical-JSON
   * payload when present, so P1 verifiers accept it (hashed like every other
   * field) and P1.5 verifiers accept its absence.
   */
  tls?: NodeCardTls;
  /**
   * Optional additive post-quantum signing public key (ML-DSA-65). Bound by
   * both the classical Ed25519 `signature` and `pqSignature`.
   */
  pqSigning?: NodePqPublicKey;
  /** base64 Ed25519 signature over canonicalJson of every field above */
  signature: string;
  /** Optional FIPS 204 ML-DSA-65 co-signature over the same canonicalJson payload. */
  pqSignature?: NodePqSignature;
};

/** Canonical machine identity: full SHA-256 hex of the DER public key. */
export function nodeKeyId(publicKeyBase64: string): string {
  return createHash("sha256").update(Buffer.from(publicKeyBase64, "base64")).digest("hex");
}

/** Display-only human anchor: `osc1:7f3k-9q2x`. Not used for authz or lookup. */
export function nodeFingerprint(publicKeyBase64: string): string {
  const digest = createHash("sha256").update(Buffer.from(publicKeyBase64, "base64")).digest();
  const encoded = base32Encode(digest.subarray(0, 10)).toLowerCase();
  return `${NODE_FINGERPRINT_PREFIX}:${encoded.slice(0, 4)}-${encoded.slice(4, 8)}`;
}

export function generateNodePqSigningKeyPair(): NodePqSigningKeyPair {
  const { publicKey, secretKey } = ml_dsa65.keygen();
  return {
    algorithm: "ml-dsa-65",
    publicKey: Buffer.from(publicKey).toString("base64"),
    secretKey: Buffer.from(secretKey).toString("base64"),
  };
}

export function signNodePayload(identity: NodeIdentity, payload: Buffer | string): string {
  const key = importPrivateKey(identity.privateKey);
  return sign(null, typeof payload === "string" ? Buffer.from(payload, "utf8") : payload, key).toString("base64");
}

export function signNodePayloadPq(identity: NodeIdentity, payload: Buffer | string): NodePqSignature | null {
  if (!identity.pqSigning || identity.pqSigning.algorithm !== "ml-dsa-65") return null;
  const secretKey = Uint8Array.from(Buffer.from(identity.pqSigning.secretKey, "base64"));
  if (secretKey.length !== MLDSA65_SECRET_KEY_BYTES) {
    throw new Error(`Invalid ML-DSA-65 secret key length: expected ${MLDSA65_SECRET_KEY_BYTES} bytes`);
  }
  const msg = typeof payload === "string" ? new TextEncoder().encode(payload) : new Uint8Array(payload);
  const sig = ml_dsa65.sign(msg, secretKey);
  return {
    algorithm: "ml-dsa-65",
    signature: Buffer.from(sig).toString("base64"),
  };
}

export function verifyNodeSignature(
  publicKeyBase64: string,
  payload: Buffer | string,
  signatureBase64: string,
): boolean {
  try {
    const key = importPublicKey(publicKeyBase64);
    return verify(
      null,
      typeof payload === "string" ? Buffer.from(payload, "utf8") : payload,
      key,
      Buffer.from(signatureBase64, "base64"),
    );
  } catch {
    return false;
  }
}

/** DER header of a SubjectPublicKeyInfo that holds a raw ML-DSA-65 public key (OID 2.16.840.1.101.3.4.3.18). */
const MLDSA65_SPKI_HEADER = Buffer.from("308207b2300b0609608648016503040312038207a100", "hex");
let nativeMlDsa65: boolean | undefined;

function importMlDsa65PublicKey(rawPublicKey: Uint8Array) {
  return createPublicKey({ key: Buffer.concat([MLDSA65_SPKI_HEADER, rawPublicKey]), format: "der", type: "spki" });
}

/**
 * Whether this runtime's own crypto verifies ML-DSA-65 (Bun 1.4 and Node 24.7
 * or newer do). Asked once, with a fixed key: what a peer sends must never
 * decide which verifier the process uses.
 */
export function nativeMlDsa65Available(): boolean {
  if (nativeMlDsa65 === undefined) {
    try {
      nativeMlDsa65 = String(importMlDsa65PublicKey(new Uint8Array(MLDSA65_PUBLIC_KEY_BYTES)).asymmetricKeyType) === "ml-dsa-65";
    } catch {
      nativeMlDsa65 = false;
    }
  }
  return nativeMlDsa65;
}

/**
 * Verify an ML-DSA-65 signature. The native verifier and the JavaScript one
 * check the same FIPS 204 signature with an empty context; the native one
 * takes about 0.04 ms instead of 1.8 ms. Any error is a refusal. A native
 * refusal is final and is never tried again in JavaScript.
 */
export function verifyNodeSignaturePq(
  pqPublicKeyBase64: string,
  payload: Buffer | string,
  pqSignatureBase64: string,
  options: { native?: boolean } = {},
): boolean {
  try {
    const publicKey = Uint8Array.from(Buffer.from(pqPublicKeyBase64, "base64"));
    const signature = Uint8Array.from(Buffer.from(pqSignatureBase64, "base64"));
    if (publicKey.length !== MLDSA65_PUBLIC_KEY_BYTES || signature.length !== MLDSA65_SIGNATURE_BYTES) {
      return false;
    }
    const msg = typeof payload === "string" ? new TextEncoder().encode(payload) : new Uint8Array(payload);
    if (options.native ?? nativeMlDsa65Available()) {
      return verify(null, msg, importMlDsa65PublicKey(publicKey), signature);
    }
    return ml_dsa65.verify(signature, msg, publicKey);
  } catch {
    return false;
  }
}

/**
 * Canonical JSON, cross-language: object keys sorted (by UTF-16 code unit,
 * matching JSON.stringify ordering on sorted keys), no insignificant
 * whitespace, applied recursively. Swift and other clients must reproduce
 * this byte-for-byte; covered by golden-vector tests.
 */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

export function buildSignedNodeCard(
  identity: NodeIdentity,
  fields: {
    nodeId: string;
    label: string;
    version: string;
    capabilities: string[];
    endpoints: string[];
    /**
     * §11.2 attestation wired from the node's TLS identity when it has one
     * (`{ spkiFingerprint: tlsIdentity.spkiFingerprint }`). Omitted entirely
     * on nodes without a TLS identity — the field's optionality is the
     * versioning, so P1 cards stay valid.
     */
    tls?: NodeCardTls;
  },
  now: number = Date.now(),
): SignedNodeCard {
  const baseUnsigned = {
    nodeId: fields.nodeId,
    label: fields.label,
    publicKey: identity.publicKey,
    keyId: nodeKeyId(identity.publicKey),
    fingerprint: nodeFingerprint(identity.publicKey),
    version: fields.version,
    // Scout 0.7.2: a node with ML-DSA-65 keys signs every mesh request hybrid
    // and says so in its signed card. 0.7.1 cards carry ML-DSA-65 but not this.
    capabilities: [...new Set([
      ...fields.capabilities,
      ...(identity.pqSigning ? [MESH_PQ_REQUESTS_CAPABILITY] : []),
    ])].sort(),
    endpoints: [...fields.endpoints].sort(),
    issuedAt: now,
    expiresAt: now + NODE_CARD_TTL_MS,
    nonce: randomBytes(16).toString("base64"),
    ...(fields.tls ? { tls: { spkiFingerprint: fields.tls.spkiFingerprint } } : {}),
    ...(identity.pqSigning
      ? { pqSigning: { algorithm: identity.pqSigning.algorithm, publicKey: identity.pqSigning.publicKey } }
      : {}),
  };
  // Sign ML-DSA-65 first over `baseUnsigned`, then include `pqSignature` in the
  // Ed25519 signing payload so legacy P1 verifiers (which strip only `signature`
  // and hash all remaining fields) still verify hybrid cards without changes.
  const pqSignature = signNodePayloadPq(identity, canonicalJson(baseUnsigned));
  const ed25519Unsigned = pqSignature ? { ...baseUnsigned, pqSignature } : baseUnsigned;
  return {
    ...ed25519Unsigned,
    signature: signNodePayload(identity, canonicalJson(ed25519Unsigned)),
  };
}

/**
 * Why a card is not post-quantum, or null when it carries a hybrid
 * Ed25519 + ML-DSA-65 signature. Does not check that the signatures verify.
 */
export function nodeCardPostQuantumGap(card: Pick<SignedNodeCard, "pqSigning" | "pqSignature">): string | null {
  if (!card.pqSigning || card.pqSigning.algorithm !== "ml-dsa-65") return "its node card has no ML-DSA-65 key";
  if (!card.pqSignature || card.pqSignature.algorithm !== "ml-dsa-65") return "its node card has no ML-DSA-65 signature";
  return null;
}

/**
 * The refusal for a genuine card from a Scout that is not post-quantum: one
 * without ML-DSA-65, or one without the `mesh-pq-requests` capability (0.7.1
 * cards carry ML-DSA-65, but 0.7.1 signs mesh requests with Ed25519 only).
 * Null when the card is post-quantum or the emergency switch is on. Call it
 * on a card whose signature already verified, so its fields are genuine.
 */
export function nodeCardPostQuantumRefusal(
  card: Pick<SignedNodeCard, "pqSigning" | "pqSignature" | "version" | "label" | "nodeId" | "capabilities">,
): PeerNotPostQuantumError | null {
  const declaresPqRequests = Boolean(card.capabilities?.includes(MESH_PQ_REQUESTS_CAPABILITY));
  const gap = nodeCardPostQuantumGap(card)
    ?? (declaresPqRequests ? null : "it signs mesh requests with Ed25519 only");
  if (!gap || allowClassical("node-card")) return null;
  return new PeerNotPostQuantumError({
    channel: "node-card",
    peer: card.label ? `${card.label} (${card.nodeId})` : card.nodeId,
    peerVersion: card.version,
    ...(declaresPqRequests ? { postQuantumCapable: true } : {}),
    reason: gap,
  });
}

/**
 * Verify a signed node card. From Scout 0.7.2 a card must carry the hybrid
 * Ed25519 + ML-DSA-65 signature; an Ed25519-only card is refused unless
 * `requirePostQuantum: false` is passed or the logged emergency switch
 * OPENSCOUT_ALLOW_CLASSICAL_CRYPTO=1 is set.
 */
export function verifySignedNodeCard(
  card: SignedNodeCard,
  now: number = Date.now(),
  options: { requirePostQuantum?: boolean } = {},
): boolean {
  const requirePostQuantum = options.requirePostQuantum ?? !allowClassical("node-card");
  if (requirePostQuantum && nodeCardPostQuantumGap(card)) {
    return false;
  }
  if (nodeKeyId(card.publicKey) !== card.keyId) {
    return false;
  }
  if (nodeFingerprint(card.publicKey) !== card.fingerprint) {
    return false;
  }
  if (!Number.isFinite(card.expiresAt) || card.expiresAt <= now) {
    return false;
  }
  // §11.2 hardening: a present tls field must be well-formed — a pin is only
  // ever stored from a signature-valid card carrying exactly 64 lowercase hex.
  if (card.tls !== undefined) {
    if (
      typeof card.tls !== "object"
      || card.tls === null
      || typeof card.tls.spkiFingerprint !== "string"
      || !/^[0-9a-f]{64}$/.test(card.tls.spkiFingerprint)
    ) {
      return false;
    }
  }
  const { signature, ...ed25519Unsigned } = card;
  if (!verifyNodeSignature(card.publicKey, canonicalJson(ed25519Unsigned), signature)) {
    return false;
  }
  // Hybrid PQ verification: if the card advertises an ML-DSA-65 public key (or
  // attaches a pqSignature), both must be present, well-formed, and valid over
  // the base card fields (without `signature` and `pqSignature`).
  const { pqSignature, ...baseUnsigned } = ed25519Unsigned;
  if (card.pqSigning !== undefined || pqSignature !== undefined) {
    if (
      !card.pqSigning
      || !pqSignature
      || card.pqSigning.algorithm !== "ml-dsa-65"
      || pqSignature.algorithm !== "ml-dsa-65"
      || typeof card.pqSigning.publicKey !== "string"
      || typeof pqSignature.signature !== "string"
    ) {
      return false;
    }
    if (!verifyNodeSignaturePq(card.pqSigning.publicKey, canonicalJson(baseUnsigned), pqSignature.signature)) {
      return false;
    }
  }
  return true;
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

function base32Encode(input: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of input) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

function importPrivateKey(privateKeyBase64: string) {
  return createPrivateKey({ key: Buffer.from(privateKeyBase64, "base64"), format: "der", type: "pkcs8" });
}

function importPublicKey(publicKeyBase64: string) {
  return createPublicKey({ key: Buffer.from(publicKeyBase64, "base64"), format: "der", type: "spki" });
}
