/**
 * Scout Hub chunk sealing. A reporter inside a vendor sandbox seals each chunk
 * of transcript bytes to the runtime's public key; the inbox stores the sealed
 * bytes and cannot read them; the runtime opens them.
 *
 * From Scout 0.7.2 only Envelope v2 is sealed or opened. v1 needs the logged
 * emergency switch OPENSCOUT_ALLOW_CLASSICAL_CRYPTO=1.
 *
 * Envelope v1 (classical X25519, legacy fallback for Node < 24.7):
 *   0x01 ‖ ephemeralPublicKey (32) ‖ nonce (12) ‖ AES-256-GCM ciphertext ‖ tag (16)
 * key = HKDF-SHA256(X25519(ephemeral, recipient), salt "openscout.hub.v1",
 *                   info ephemeralPublicKey ‖ recipientPublicKey, 32 bytes)
 * AAD = "openscout.hub.v1"
 *
 * Envelope v2 (hybrid post-quantum ML-KEM-768 + X25519):
 *   0x02 ‖ ephemeralX25519PublicKey (32) ‖ mlKem768Ciphertext (1088) ‖ nonce (12)
 *        ‖ AES-256-GCM ciphertext ‖ tag (16)
 * ikm  = ss_mlkem768 (32) ‖ ss_x25519 (32)
 * info = ephemeralX25519Public (32) ‖ recipientX25519Public (32)
 *        ‖ SHA-256(mlKem768Ciphertext ‖ recipientMlKem768Public) (32)
 * key  = HKDF-SHA256(ikm, salt "openscout.hub.v2", info, 32 bytes)
 * AAD  = "openscout.hub.v2"
 *
 * Plaintext: u32be headerLength ‖ header JSON (UTF-8) ‖ data.
 *
 * Sealing gives confidentiality only. The recipient key is public (it sits in
 * the repo next to the reporter), so a chunk proves nothing about who sent it:
 * the collector validates every header before it writes anything.
 *
 * The reporter (reporter-source.ts) carries its own copy of this code, because
 * it must run as one dependency-free file. Tests check the two agree.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
} from "node:crypto";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { PeerNotPostQuantumError, allowClassical } from "../post-quantum-policy.js";

export const HUB_ENVELOPE_VERSION = 1;
export const HUB_ENVELOPE_VERSION_PQ = 2;
export const HUB_MLKEM768_PUBLIC_KEY_BYTES = 1184;
export const HUB_MLKEM768_SECRET_KEY_BYTES = 2400;
export const HUB_MLKEM768_CIPHERTEXT_BYTES = 1088;

const LABEL_V1 = Buffer.from("openscout.hub.v1", "utf8");
const LABEL_V2 = Buffer.from("openscout.hub.v2", "utf8");
const PKCS8_X25519_PREFIX = Buffer.from("302e020100300506032b656e04220420", "hex");
const SPKI_X25519_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const V1_HEADER_BYTES = 1 + 32 + NONCE_BYTES;
const V2_HEADER_BYTES = 1 + 32 + HUB_MLKEM768_CIPHERTEXT_BYTES + NONCE_BYTES;

export type HubKeyPair = {
  publicKey: Uint8Array;
  privateKey: Uint8Array;
  /** FIPS 203 ML-KEM-768 encapsulation key (1184 bytes) for Envelope v2 hybrid PQ sealing. */
  pqPublicKey?: Uint8Array;
  /** FIPS 203 ML-KEM-768 decapsulation key (2400 bytes) for Envelope v2 hybrid PQ opening. */
  pqSecretKey?: Uint8Array;
};

export type HubPqKeyPair = {
  pqPublicKey: Uint8Array;
  pqSecretKey: Uint8Array;
};

export type HubChunkHeader = {
  v: 1;
  kind: "claude-code.transcript";
  /** Claude's session id (the transcript's file name). */
  sessionId: string;
  /** CLAUDE_CODE_REMOTE_SESSION_ID when the sandbox sets it. */
  remoteSessionId: string | null;
  /** Folder name the mirror files this session under, usually the repo name. */
  label: string;
  /** Path relative to the project folder: `<session>.jsonl` or `<session>/subagents/…/agent-<id>.jsonl`. */
  file: string;
  /** Byte offset in the source file where `data` starts. */
  offset: number;
  /** Per-file sequence number, from 0. */
  seq: number;
  cwd: string | null;
  sentAt: string;
};

export type OpenedHubChunk = { header: HubChunkHeader; data: Buffer };

export function generateHubPqKeyPair(): HubPqKeyPair {
  const { publicKey, secretKey } = ml_kem768.keygen();
  return {
    pqPublicKey: Uint8Array.from(publicKey),
    pqSecretKey: Uint8Array.from(secretKey),
  };
}

export function generateHubKeyPair(): HubKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
  const pq = generateHubPqKeyPair();
  return {
    publicKey: Uint8Array.from(spki.subarray(spki.length - 32)),
    privateKey: Uint8Array.from(pkcs8.subarray(pkcs8.length - 32)),
    pqPublicKey: pq.pqPublicKey,
    pqSecretKey: pq.pqSecretKey,
  };
}

function generateEphemeralX25519KeyPair(): { publicKey: Uint8Array; privateKey: Uint8Array } {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const spki = publicKey.export({ format: "der", type: "spki" });
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" });
  return {
    publicKey: Uint8Array.from(spki.subarray(spki.length - 32)),
    privateKey: Uint8Array.from(pkcs8.subarray(pkcs8.length - 32)),
  };
}

export function publicKeyFromPrivate(privateKey: Uint8Array): Uint8Array {
  const key = createPublicKey(createPrivateKey({ key: Buffer.concat([PKCS8_X25519_PREFIX, privateKey]), format: "der", type: "pkcs8" }));
  const spki = key.export({ format: "der", type: "spki" });
  return Uint8Array.from(spki.subarray(spki.length - 32));
}

function x25519(privateKey: Uint8Array, publicKey: Uint8Array): Buffer {
  if (privateKey.length !== 32 || publicKey.length !== 32) throw new Error("X25519 keys must be 32 bytes");
  return diffieHellman({
    privateKey: createPrivateKey({ key: Buffer.concat([PKCS8_X25519_PREFIX, privateKey]), format: "der", type: "pkcs8" }),
    publicKey: createPublicKey({ key: Buffer.concat([SPKI_X25519_PREFIX, publicKey]), format: "der", type: "spki" }),
  });
}

function deriveKeyV1(shared: Buffer, ephemeralPublicKey: Uint8Array, recipientPublicKey: Uint8Array): Buffer {
  return Buffer.from(hkdfSync("sha256", shared, LABEL_V1, Buffer.concat([ephemeralPublicKey, recipientPublicKey]), 32));
}

function deriveKeyV2(
  pqSharedSecret: Uint8Array,
  x25519SharedSecret: Buffer,
  ephemeralPublicKey: Uint8Array,
  recipientPublicKey: Uint8Array,
  pqCiphertext: Uint8Array,
  recipientPqPublicKey: Uint8Array,
): Buffer {
  const ikm = Buffer.concat([pqSharedSecret, x25519SharedSecret]);
  try {
    const pqTranscriptHash = createHash("sha256").update(pqCiphertext).update(recipientPqPublicKey).digest();
    const info = Buffer.concat([ephemeralPublicKey, recipientPublicKey, pqTranscriptHash]);
    return Buffer.from(hkdfSync("sha256", ikm, LABEL_V2, info, 32));
  } finally {
    ikm.fill(0);
  }
}

export function frameChunk(header: HubChunkHeader, data: Uint8Array): Buffer {
  const head = Buffer.from(JSON.stringify(header), "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(head.length);
  return Buffer.concat([length, head, data]);
}

function parseOpenedPlaintext(plain: Buffer): OpenedHubChunk {
  if (plain.length < 4) throw new Error("Scout Hub chunk is too short");
  const headerLength = plain.readUInt32BE(0);
  if (headerLength > 64 * 1024 || 4 + headerLength > plain.length) throw new Error("Scout Hub chunk header is malformed");
  const header = JSON.parse(plain.subarray(4, 4 + headerLength).toString("utf8")) as HubChunkHeader;
  return { header, data: plain.subarray(4 + headerLength) };
}

/**
 * Seal a chunk for the runtime with hybrid post-quantum Envelope v2
 * (ML-KEM-768 + X25519). Without `recipientPqPublicKey` this throws, unless
 * the classical emergency switch allows Envelope v1.
 */
export function sealHubChunk(
  header: HubChunkHeader,
  data: Uint8Array,
  recipientPublicKey: Uint8Array,
  recipientPqPublicKey?: Uint8Array,
): Buffer {
  const ephemeral = generateEphemeralX25519KeyPair();
  const x25519Shared = x25519(ephemeral.privateKey, recipientPublicKey);
  ephemeral.privateKey.fill(0);
  const nonce = randomBytes(NONCE_BYTES);

  try {
    if (recipientPqPublicKey) {
      if (recipientPqPublicKey.length !== HUB_MLKEM768_PUBLIC_KEY_BYTES) {
        throw new Error(`ML-KEM-768 public key must be ${HUB_MLKEM768_PUBLIC_KEY_BYTES} bytes`);
      }
      const { cipherText: pqCiphertext, sharedSecret: pqShared } = ml_kem768.encapsulate(recipientPqPublicKey);
      let key: Buffer | undefined;
      try {
        key = deriveKeyV2(pqShared, x25519Shared, ephemeral.publicKey, recipientPublicKey, pqCiphertext, recipientPqPublicKey);
        const cipher = createCipheriv("aes-256-gcm", key, nonce);
        cipher.setAAD(LABEL_V2);
        const ciphertext = Buffer.concat([cipher.update(frameChunk(header, data)), cipher.final()]);
        return Buffer.concat([
          Buffer.from([HUB_ENVELOPE_VERSION_PQ]),
          ephemeral.publicKey,
          pqCiphertext,
          nonce,
          ciphertext,
          cipher.getAuthTag(),
        ]);
      } finally {
        pqShared.fill(0);
        key?.fill(0);
      }
    }

    if (!allowClassical("hub")) {
      throw new PeerNotPostQuantumError({
        channel: "hub",
        peer: "this Scout Hub runtime key",
        reason: "no ML-KEM-768 recipient key to seal Envelope v2",
        upgrade: "run `scout hub connect claude-code <repo>` again",
      });
    }
    const key = deriveKeyV1(x25519Shared, ephemeral.publicKey, recipientPublicKey);
    try {
      const cipher = createCipheriv("aes-256-gcm", key, nonce);
      cipher.setAAD(LABEL_V1);
      const ciphertext = Buffer.concat([cipher.update(frameChunk(header, data)), cipher.final()]);
      return Buffer.concat([Buffer.from([HUB_ENVELOPE_VERSION]), ephemeral.publicKey, nonce, ciphertext, cipher.getAuthTag()]);
    } finally {
      key.fill(0);
    }
  } finally {
    x25519Shared.fill(0);
  }
}

/** Open a sealed v1 or v2 chunk. Throws when the envelope is malformed or fails authentication. */
export function openHubChunk(sealed: Uint8Array, keys: HubKeyPair): OpenedHubChunk {
  const bytes = Buffer.from(sealed);
  const version = bytes[0];

  if (version === HUB_ENVELOPE_VERSION) {
    if (!allowClassical("hub")) {
      throw new PeerNotPostQuantumError({
        channel: "hub",
        peer: "a Scout Hub reporter",
        reason: "it sealed this chunk with classical Envelope v1",
        upgrade: "run `scout hub connect claude-code <repo>` again with Scout "
          + "0.7.2 or newer, commit and push, and run the sandbox on Node 24.7 or newer",
      });
    }
    if (bytes.length < V1_HEADER_BYTES + TAG_BYTES) {
      throw new Error("Unsupported Scout Hub envelope");
    }
    const ephemeralPublicKey = bytes.subarray(1, 33);
    const nonce = bytes.subarray(33, V1_HEADER_BYTES);
    const tag = bytes.subarray(bytes.length - TAG_BYTES);
    const ciphertext = bytes.subarray(V1_HEADER_BYTES, bytes.length - TAG_BYTES);
    const key = deriveKeyV1(x25519(keys.privateKey, ephemeralPublicKey), ephemeralPublicKey, keys.publicKey);
    const decipher = createDecipheriv("aes-256-gcm", key, nonce);
    decipher.setAAD(LABEL_V1);
    decipher.setAuthTag(tag);
    return parseOpenedPlaintext(Buffer.concat([decipher.update(ciphertext), decipher.final()]));
  }

  if (version === HUB_ENVELOPE_VERSION_PQ) {
    if (bytes.length < V2_HEADER_BYTES + TAG_BYTES) {
      throw new Error("Unsupported Scout Hub envelope");
    }
    if (!keys.pqSecretKey || !keys.pqPublicKey) {
      throw new Error("Scout Hub runtime identity has no ML-KEM-768 key to open a v2 envelope");
    }
    if (keys.pqSecretKey.length !== HUB_MLKEM768_SECRET_KEY_BYTES || keys.pqPublicKey.length !== HUB_MLKEM768_PUBLIC_KEY_BYTES) {
      throw new Error("Scout Hub ML-KEM-768 key pair has invalid length");
    }
    const ephemeralPublicKey = bytes.subarray(1, 33);
    const pqCiphertext = bytes.subarray(33, 33 + HUB_MLKEM768_CIPHERTEXT_BYTES);
    const nonce = bytes.subarray(33 + HUB_MLKEM768_CIPHERTEXT_BYTES, V2_HEADER_BYTES);
    const tag = bytes.subarray(bytes.length - TAG_BYTES);
    const ciphertext = bytes.subarray(V2_HEADER_BYTES, bytes.length - TAG_BYTES);
    const pqShared = ml_kem768.decapsulate(pqCiphertext, keys.pqSecretKey);
    const x25519Shared = x25519(keys.privateKey, ephemeralPublicKey);
    let key: Buffer | undefined;
    try {
      key = deriveKeyV2(pqShared, x25519Shared, ephemeralPublicKey, keys.publicKey, pqCiphertext, keys.pqPublicKey);
      const decipher = createDecipheriv("aes-256-gcm", key, nonce);
      decipher.setAAD(LABEL_V2);
      decipher.setAuthTag(tag);
      return parseOpenedPlaintext(Buffer.concat([decipher.update(ciphertext), decipher.final()]));
    } finally {
      pqShared.fill(0);
      x25519Shared.fill(0);
      key?.fill(0);
    }
  }

  throw new Error("Unsupported Scout Hub envelope");
}
