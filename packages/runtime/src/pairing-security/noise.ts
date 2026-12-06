// Noise Protocol Framework implementation for Pairing.
//
// Implements the core Noise machinery (CipherState, SymmetricState,
// HandshakeState) with classical and hybrid post-quantum (HFS) patterns:
//
//   XX     — mutual authentication, both sides anonymous at first (legacy QR pairing)
//   IK     — initiator knows responder's key (legacy trusted reconnect)
//   XXhfs  — XX + ephemeral ML-KEM-768 hybrid forward secrecy (PQ QR pairing)
//   IKhfs  — IK + ephemeral ML-KEM-768 hybrid forward secrecy (PQ trusted reconnect)
//
// Cipher suites:
//   Classical: Noise_{XX,IK}_25519_AESGCM_SHA256
//   Hybrid PQ: Noise_{XXhfs,IKhfs}_25519+MLKEM768_AESGCM_SHA256
//
// Built on @noble/* libraries (audited, zero-dep, pure JS):
//   - @noble/curves: X25519 key agreement
//   - @noble/post-quantum: FIPS 203 ML-KEM-768 key encapsulation
//   - @noble/ciphers: AES-256-GCM
//   - @noble/hashes: SHA-256, HKDF

import { x25519 } from "@noble/curves/ed25519.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { gcm } from "@noble/ciphers/aes.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { hkdf } from "@noble/hashes/hkdf.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface KeyPair {
  publicKey: Uint8Array;   // 32 bytes
  privateKey: Uint8Array;  // 32 bytes
}

export interface KemKeyPair {
  publicKey: Uint8Array;   // 1184 bytes (FIPS 203 ML-KEM-768)
  secretKey: Uint8Array;   // 2400 bytes (FIPS 203 ML-KEM-768)
}

export type Role = "initiator" | "responder";

export type HandshakePattern = "XX" | "IK" | "XXhfs" | "IKhfs";

/** The result of a completed handshake. */
export interface NoiseSession {
  /** Encrypt outgoing messages. */
  encrypt(plaintext: Uint8Array): Uint8Array;
  /** Decrypt incoming messages. */
  decrypt(ciphertext: Uint8Array): Uint8Array;
  /** The remote peer's static public key (authenticated during handshake). */
  remoteStaticKey: Uint8Array;
  /** The handshake hash — unique channel binding value. */
  handshakeHash: Uint8Array;
  /** True when the session completed a hybrid post-quantum (ML-KEM-768 + X25519) handshake. */
  postQuantum: boolean;
  /** 32-byte session-bound key material for v2 sealed push notifications (derived from Noise ck + h). */
  pushSecret: Uint8Array;
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

const DHLEN = 32;
const HASHLEN = 32;
const TAGLEN = 16;
export const MLKEM768_PUBLIC_KEY_BYTES = 1184;
export const MLKEM768_SECRET_KEY_BYTES = 2400;
export const MLKEM768_CIPHERTEXT_BYTES = 1088;

// Max nonce before rekey is needed (2^64 - 1 in practice, but we use Number).
const MAX_NONCE = Number.MAX_SAFE_INTEGER;

// ---------------------------------------------------------------------------
// Pattern helpers
// ---------------------------------------------------------------------------

export function isHybridPattern(pattern: HandshakePattern): boolean {
  return pattern === "XXhfs" || pattern === "IKhfs";
}

export function toHybridPattern(pattern: HandshakePattern): "XXhfs" | "IKhfs" {
  return pattern === "IK" || pattern === "IKhfs" ? "IKhfs" : "XXhfs";
}

export function toClassicalPattern(pattern: HandshakePattern): "XX" | "IK" {
  return pattern === "IK" || pattern === "IKhfs" ? "IK" : "XX";
}

export function noiseProtocolName(pattern: HandshakePattern): string {
  return isHybridPattern(pattern)
    ? `Noise_${pattern}_25519+MLKEM768_AESGCM_SHA256`
    : `Noise_${pattern}_25519_AESGCM_SHA256`;
}

// ---------------------------------------------------------------------------
// Key generation
// ---------------------------------------------------------------------------

export function generateKeyPair(): KeyPair {
  const privateKey = x25519.utils.randomSecretKey();
  const publicKey = x25519.getPublicKey(privateKey);
  return { publicKey, privateKey };
}

export function generateKemKeyPair(): KemKeyPair {
  const { publicKey, secretKey } = ml_kem768.keygen();
  return { publicKey, secretKey };
}

export function dh(privateKey: Uint8Array, publicKey: Uint8Array): Uint8Array {
  return x25519.getSharedSecret(privateKey, publicKey);
}

// ---------------------------------------------------------------------------
// CipherState — symmetric encryption with nonce counter
// ---------------------------------------------------------------------------

class CipherState {
  private key: Uint8Array | null;
  private nonce: number;

  constructor(key: Uint8Array | null = null) {
    this.key = key;
    this.nonce = 0;
  }

  hasKey(): boolean {
    return this.key !== null;
  }

  destroy(): void {
    this.key?.fill(0);
    this.key = null;
  }

  encryptWithAd(ad: Uint8Array, plaintext: Uint8Array): Uint8Array {
    if (!this.key) return plaintext;
    if (this.nonce >= MAX_NONCE) throw new Error("Noise: nonce exhausted");

    const nonce = this.nonceBytes();
    const cipher = gcm(this.key, nonce, ad);
    const ciphertext = cipher.encrypt(plaintext);
    this.nonce++;
    return ciphertext;
  }

  decryptWithAd(ad: Uint8Array, ciphertext: Uint8Array): Uint8Array {
    if (!this.key) return ciphertext;
    if (this.nonce >= MAX_NONCE) throw new Error("Noise: nonce exhausted");

    const nonce = this.nonceBytes();
    const cipher = gcm(this.key, nonce, ad);
    const plaintext = cipher.decrypt(ciphertext);
    this.nonce++;
    return plaintext;
  }

  // Noise spec: 4 zero bytes + 8-byte little-endian nonce = 12-byte AES-GCM nonce.
  private nonceBytes(): Uint8Array {
    const buf = new Uint8Array(12);
    const view = new DataView(buf.buffer);
    // Little-endian uint64 at offset 4.  Number is safe up to 2^53.
    view.setUint32(4, this.nonce & 0xffffffff, true);
    view.setUint32(8, Math.floor(this.nonce / 0x100000000), true);
    return buf;
  }
}

// ---------------------------------------------------------------------------
// SymmetricState — handshake hash and chaining key
// ---------------------------------------------------------------------------

class SymmetricState {
  private ck: Uint8Array;   // chaining key
  private h: Uint8Array;    // handshake hash
  private cipher: CipherState;

  constructor(protocolName: string) {
    const nameBytes = new TextEncoder().encode(protocolName);
    if (nameBytes.length <= HASHLEN) {
      // Pad with zeros to HASHLEN.
      this.h = new Uint8Array(HASHLEN);
      this.h.set(nameBytes);
    } else {
      this.h = sha256(nameBytes);
    }
    this.ck = new Uint8Array(this.h);
    this.cipher = new CipherState();
  }

  getHandshakeHash(): Uint8Array {
    return new Uint8Array(this.h);
  }

  mixKey(inputKeyMaterial: Uint8Array): void {
    const output = hkdf(sha256, inputKeyMaterial, this.ck, undefined, 64);
    this.ck = output.slice(0, 32);
    const tempK = output.slice(32, 64);
    this.cipher = new CipherState(tempK);
  }

  mixHash(data: Uint8Array): void {
    this.h = sha256(concat(this.h, data));
  }

  encryptAndHash(plaintext: Uint8Array): Uint8Array {
    const ciphertext = this.cipher.encryptWithAd(this.h, plaintext);
    this.mixHash(ciphertext);
    return ciphertext;
  }

  decryptAndHash(ciphertext: Uint8Array): Uint8Array {
    const plaintext = this.cipher.decryptWithAd(this.h, ciphertext);
    this.mixHash(ciphertext);
    return plaintext;
  }

  split(): [CipherState, CipherState] {
    const output = hkdf(sha256, new Uint8Array(0), this.ck, undefined, 64);
    const k1 = output.slice(0, 32);
    const k2 = output.slice(32, 64);
    return [new CipherState(k1), new CipherState(k2)];
  }

  deriveSessionSecret(label: string): Uint8Array {
    return hkdf(sha256, this.ck, new TextEncoder().encode(label), this.h, 32);
  }

  destroy(): void {
    this.ck.fill(0);
    this.h.fill(0);
    this.cipher.destroy();
  }
}

// ---------------------------------------------------------------------------
// HandshakeState — executes a Noise handshake pattern
// ---------------------------------------------------------------------------

// Pattern definitions.
// Each message is an array of tokens processed in order.
// "e" = ephemeral X25519 key, "s" = static X25519 key,
// "ee"/"es"/"se"/"ss" = X25519 DH operations,
// "e1" = ephemeral ML-KEM-768 encapsulation key (Noise HFS),
// "ekem1" = ML-KEM-768 encapsulation/decapsulation ciphertext + mixKey (Noise HFS).

const PATTERNS: Record<HandshakePattern, { pre: string[][]; messages: string[][] }> = {
  XX: {
    pre: [],
    messages: [
      ["e"],                     // → e
      ["e", "ee", "s", "es"],   // ← e, ee, s, es
      ["s", "se"],              // → s, se
    ],
  },
  IK: {
    // Pre-message: initiator knows responder's static key.
    pre: [[], ["s"]],
    messages: [
      ["e", "es", "s", "ss"],   // → e, es, s, ss
      ["e", "ee", "se"],        // ← e, ee, se
    ],
  },
  XXhfs: {
    pre: [],
    messages: [
      ["e", "e1"],                        // → e, e1
      ["e", "ee", "ekem1", "s", "es"],   // ← e, ee, ekem1, s, es
      ["s", "se"],                        // → s, se
    ],
  },
  IKhfs: {
    // Pre-message: initiator knows responder's existing static X25519 key.
    pre: [[], ["s"]],
    messages: [
      ["e", "es", "e1", "s", "ss"],      // → e, es, e1, s, ss
      ["e", "ee", "ekem1", "se"],        // ← e, ee, ekem1, se
    ],
  },
};

export class NoiseHandshake {
  private ss: SymmetricState;
  private s: KeyPair;                          // local static
  private e: KeyPair | null = null;            // local ephemeral X25519
  private e1: KemKeyPair | null = null;        // local ephemeral ML-KEM-768
  private rs: Uint8Array | null = null;        // remote static public
  private re: Uint8Array | null = null;        // remote ephemeral X25519 public
  private re1: Uint8Array | null = null;       // remote ephemeral ML-KEM-768 public
  private role: Role;
  private patternName: HandshakePattern;
  private pattern: string[][];
  private messageIndex = 0;

  /**
   * @param pattern   XX, IK, XXhfs, or IKhfs
   * @param role      initiator or responder
   * @param staticKey local static key pair
   * @param remoteStaticKey  remote static public key (required for IK/IKhfs initiator)
   */
  constructor(
    pattern: HandshakePattern,
    role: Role,
    staticKey: KeyPair,
    remoteStaticKey?: Uint8Array,
  ) {
    const protocolName = noiseProtocolName(pattern);
    this.ss = new SymmetricState(protocolName);
    this.s = staticKey;
    this.role = role;
    this.patternName = pattern;
    this.pattern = PATTERNS[pattern].messages;

    // Process pre-messages — mix known static keys into the hash.
    const pre = PATTERNS[pattern].pre;
    if (pre.length > 0) {
      // pre[0] = initiator pre-message tokens, pre[1] = responder pre-message tokens
      for (const token of pre[0] ?? []) {
        if (token === "s") {
          const key = role === "initiator" ? staticKey.publicKey : remoteStaticKey;
          if (!key) throw new Error("Noise: missing initiator static key for pre-message");
          this.ss.mixHash(key);
          if (role === "responder") this.rs = key;
        }
      }
      for (const token of pre[1] ?? []) {
        if (token === "s") {
          const key = role === "responder" ? staticKey.publicKey : remoteStaticKey;
          if (!key) throw new Error("Noise: missing responder static key for pre-message (IK requires it)");
          this.ss.mixHash(key);
          if (role === "initiator") this.rs = key;
        }
      }
    }

    if (remoteStaticKey && !this.rs) {
      this.rs = remoteStaticKey;
    }
  }

  /** True when it's our turn to send the next message. */
  isMySend(): boolean {
    // Message 0 is initiator's send, message 1 is responder's send, etc.
    const senderIsInitiator = this.messageIndex % 2 === 0;
    return (this.role === "initiator") === senderIsInitiator;
  }

  /** True when the handshake is complete (all messages exchanged). */
  isComplete(): boolean {
    return this.messageIndex >= this.pattern.length;
  }

  /** True when the handshake uses a hybrid post-quantum pattern (XXhfs / IKhfs). */
  isPostQuantum(): boolean {
    return isHybridPattern(this.patternName);
  }

  /** Active handshake pattern name. */
  getPattern(): HandshakePattern {
    return this.patternName;
  }

  /**
   * Write the next handshake message (our turn to send).
   * Returns the message bytes to transmit.
   * Optionally include a payload in the last message.
   */
  writeMessage(payload: Uint8Array = new Uint8Array(0)): Uint8Array {
    if (!this.isMySend()) throw new Error("Noise: not our turn to send");
    if (this.isComplete()) throw new Error("Noise: handshake already complete");

    const tokens = this.pattern[this.messageIndex]!;
    const parts: Uint8Array[] = [];

    for (const token of tokens) {
      switch (token) {
        case "e": {
          this.e = generateKeyPair();
          parts.push(this.e.publicKey);
          this.ss.mixHash(this.e.publicKey);
          break;
        }
        case "e1": {
          this.e1 = generateKemKeyPair();
          parts.push(this.ss.encryptAndHash(this.e1.publicKey));
          break;
        }
        case "ekem1": {
          if (!this.re1 || this.re1.length !== MLKEM768_PUBLIC_KEY_BYTES) {
            throw new Error("Noise: missing remote ML-KEM-768 ephemeral key for ekem1");
          }
          const { cipherText, sharedSecret } = ml_kem768.encapsulate(this.re1);
          parts.push(this.ss.encryptAndHash(cipherText));
          try {
            this.ss.mixKey(sharedSecret);
          } finally {
            sharedSecret.fill(0);
          }
          break;
        }
        case "s": {
          const encrypted = this.ss.encryptAndHash(this.s.publicKey);
          parts.push(encrypted);
          break;
        }
        default:
          // DH tokens: ee, es, se, ss
          this.performDH(token);
          break;
      }
    }

    // Encrypt and append payload (possibly empty).
    parts.push(this.ss.encryptAndHash(payload));

    this.messageIndex++;
    return concat(...parts);
  }

  /**
   * Read an incoming handshake message (their turn to send).
   * Returns any decrypted payload.
   */
  readMessage(message: Uint8Array): Uint8Array {
    if (this.isMySend()) throw new Error("Noise: not our turn to receive");
    if (this.isComplete()) throw new Error("Noise: handshake already complete");

    const tokens = this.pattern[this.messageIndex]!;
    let offset = 0;

    for (const token of tokens) {
      switch (token) {
        case "e": {
          if (offset + DHLEN > message.length) throw new Error("Noise: message too short");
          this.re = message.slice(offset, offset + DHLEN);
          offset += DHLEN;
          this.ss.mixHash(this.re);
          break;
        }
        case "e1": {
          const len = this.ss["cipher"].hasKey()
            ? MLKEM768_PUBLIC_KEY_BYTES + TAGLEN
            : MLKEM768_PUBLIC_KEY_BYTES;
          if (offset + len > message.length) throw new Error("Noise: message too short for e1");
          const temp = message.slice(offset, offset + len);
          offset += len;
          const ek = this.ss.decryptAndHash(temp);
          if (ek.length !== MLKEM768_PUBLIC_KEY_BYTES) {
            throw new Error("Noise: invalid ML-KEM-768 ephemeral key length");
          }
          this.re1 = ek;
          break;
        }
        case "ekem1": {
          if (!this.e1) throw new Error("Noise: missing local ML-KEM-768 ephemeral key for ekem1");
          const len = this.ss["cipher"].hasKey()
            ? MLKEM768_CIPHERTEXT_BYTES + TAGLEN
            : MLKEM768_CIPHERTEXT_BYTES;
          if (offset + len > message.length) throw new Error("Noise: message too short for ekem1");
          const temp = message.slice(offset, offset + len);
          offset += len;
          const cipherText = this.ss.decryptAndHash(temp);
          if (cipherText.length !== MLKEM768_CIPHERTEXT_BYTES) {
            throw new Error("Noise: invalid ML-KEM-768 ciphertext length");
          }
          const localKem = this.e1;
          this.e1 = null; // Destroy ephemeral secret key immediately after decapsulation
          let sharedSecret: Uint8Array | undefined;
          try {
            sharedSecret = ml_kem768.decapsulate(cipherText, localKem.secretKey);
            this.ss.mixKey(sharedSecret);
          } finally {
            localKem.secretKey.fill(0);
            sharedSecret?.fill(0);
          }
          break;
        }
        case "s": {
          // If the cipher has a key, the static key is encrypted (+ 16 byte tag).
          const len = this.ss["cipher"].hasKey() ? DHLEN + TAGLEN : DHLEN;
          if (offset + len > message.length) throw new Error("Noise: message too short");
          const temp = message.slice(offset, offset + len);
          offset += len;
          this.rs = this.ss.decryptAndHash(temp);
          break;
        }
        default:
          this.performDH(token);
          break;
      }
    }

    // Remaining bytes are the encrypted payload.
    const payload = this.ss.decryptAndHash(message.slice(offset));

    this.messageIndex++;
    return payload;
  }

  /**
   * After the handshake is complete, split into transport cipher states.
   */
  finalize(): NoiseSession {
    if (!this.isComplete()) throw new Error("Noise: handshake not complete");
    if (!this.rs) throw new Error("Noise: remote static key not established");

    const [c1, c2] = this.ss.split();
    const handshakeHash = this.ss.getHandshakeHash();
    const postQuantum = isHybridPattern(this.patternName);
    const pushSecret = this.ss.deriveSessionSecret("openscout.push.v2");

    // Zeroize ephemeral handshake key material and chaining state once transport
    // cipher states and session-bound secrets have been derived.
    this.e?.privateKey.fill(0);
    this.e = null;
    this.e1?.secretKey.fill(0);
    this.e1 = null;
    this.ss.destroy();

    // c1 is initiator→responder, c2 is responder→initiator.
    const [sendCipher, recvCipher] =
      this.role === "initiator" ? [c1, c2] : [c2, c1];

    return {
      encrypt(plaintext: Uint8Array): Uint8Array {
        return sendCipher.encryptWithAd(new Uint8Array(0), plaintext);
      },
      decrypt(ciphertext: Uint8Array): Uint8Array {
        return recvCipher.decryptWithAd(new Uint8Array(0), ciphertext);
      },
      remoteStaticKey: new Uint8Array(this.rs),
      handshakeHash,
      postQuantum,
      pushSecret,
    };
  }

  // ---------------------------------------------------------------------------
  // DH token processing
  // ---------------------------------------------------------------------------

  private performDH(token: string): void {
    // Token letters: first = initiator's key type, second = responder's key type.
    // Each side uses its own private key + the remote public key of the matching type.
    const [initiatorKeyType, responderKeyType] = token.split("") as ["e" | "s", "e" | "s"];
    const isInitiator = this.role === "initiator";

    const myType = isInitiator ? initiatorKeyType : responderKeyType;
    const theirType = isInitiator ? responderKeyType : initiatorKeyType;

    const myPrivate = myType === "e" ? this.e?.privateKey : this.s.privateKey;
    const theirPublic = theirType === "e" ? this.re : this.rs;

    if (!myPrivate) throw new Error(`Noise: missing local ${myType} key for DH(${token})`);
    if (!theirPublic) throw new Error(`Noise: missing remote ${theirType} key for DH(${token})`);

    const shared = dh(myPrivate, theirPublic);
    try {
      this.ss.mixKey(shared);
    } finally {
      shared.fill(0);
    }
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function concat(...arrays: Uint8Array[]): Uint8Array {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const result = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) {
    result.set(a, offset);
    offset += a.length;
  }
  return result;
}
