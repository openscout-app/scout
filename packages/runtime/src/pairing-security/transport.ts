// Encrypted transport — wraps a WebSocket connection with Noise encryption.
//
// Usage from the bridge side:
//   1. Client connects via WebSocket
//   2. Bridge creates a SecureTransport with its static key
//   3. Handshake messages exchange automatically
//   4. Once complete, all subsequent messages are encrypted/decrypted transparently
//
// Wire format:
//   Binary frames with a 1-byte tag prefix:
//     0x01 + payload → handshake message
//     0x02 + payload → transport (encrypted application data)
//
//   Legacy JSON format is still accepted on receive for backward compat:
//     { phase: "handshake", payload: "<base64>" }
//     { phase: "transport", payload: "<base64>" }

import {
  PeerNotPostQuantumError,
  allowClassical,
  recordPostQuantumRefusal,
} from "../post-quantum-policy.js";
import {
  NoiseHandshake,
  isHybridPattern,
  noiseProtocolName,
  toClassicalPattern,
  toHybridPattern,
  MLKEM768_PUBLIC_KEY_BYTES,
  type KeyPair,
  type NoiseSession,
  type HandshakePattern,
  type Role,
} from "./noise.js";
import { saveTrustedPeer, refreshTrustedPeer, loadTrustedPeers, bytesToHex } from "./identity.js";
import { savePushSecret } from "./push-secrets.js";
import { persistPostQuantumRefusal } from "../post-quantum-refusal-log.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

// Binary wire tags
const TAG_HANDSHAKE = 0x01;
const TAG_TRANSPORT = 0x02;

// Minimum Msg 0 byte sizes for hybrid PQ Noise HFS handshakes (empty payload):
//   XXhfs: e (32) + e1 (1184) = 1216
//   IKhfs: e (32) + enc(e1) (1200) + enc(s) (48) + enc(payload) (16) = 1296
const XXHFS_MIN_MSG0_BYTES = 32 + MLKEM768_PUBLIC_KEY_BYTES;
const IKHFS_MIN_MSG0_BYTES = 32 + (MLKEM768_PUBLIC_KEY_BYTES + 16) + (32 + 16) + 16;

// Wire format (JSON envelopes; binary frames also accepted on receive)
interface WireMessage {
  phase: "handshake" | "transport" | "error";
  /** Present on `error` frames: a refusal code and a message for the operator. */
  code?: string;
  message?: string;
  payload: string; // base64
  /** Optional handshake pattern hint sent on Msg 0 for hybrid PQ negotiation (XXhfs / IKhfs). */
  pattern?: HandshakePattern;
}

export interface SecureTransportEvents {
  /** Handshake complete — transport is ready for encrypted messages. */
  onReady?: (remotePublicKey: Uint8Array, info: SecureTransportReadyInfo) => void;
  /** Decrypted application message received. */
  onMessage?: (message: string) => void;
  /** Error during handshake or transport. */
  onError?: (error: Error) => void;
  /** Connection closed. */
  onClose?: () => void;
}

export interface SecureTransportReadyInfo {
  remotePublicKeyHex: string;
  /** True only when this peer was already in the trust store before this handshake. */
  wasTrustedPeer: boolean;
  /** True when this handshake left the peer trusted, either pre-existing or newly paired. */
  trustedPeer: boolean;
  /** True when this transport was allowed to persist a new trust record. */
  trustedOnComplete: boolean;
  /** True when the session completed a hybrid post-quantum (ML-KEM-768 + X25519) handshake. */
  postQuantum: boolean;
}

// Minimal WebSocket interface — works with both Bun.serve sockets and client WebSockets.
export interface SocketLike {
  send(data: string | Uint8Array): void;
  /** Optional: close the underlying socket (used to refuse a classical peer at once). */
  close?(code: number, reason: string): void;
}

/** WebSocket close code sent to a peer refused for a classical-only handshake. */
export const PAIRING_CLOSE_NOT_POST_QUANTUM = 4008;

/** Upgrade advice for the phone or client on the other end of a pairing socket. */
export const PAIRING_POST_QUANTUM_UPGRADE =
  "update the Scout app on the phone (or the Scout client on that machine)";

// ---------------------------------------------------------------------------
// SecureTransport
// ---------------------------------------------------------------------------

export class SecureTransport {
  private handshake: NoiseHandshake;
  private session: NoiseSession | null = null;
  private socket: SocketLike;
  private events: SecureTransportEvents;
  private role: Role;
  private staticKey: KeyPair;
  private remoteStaticKey?: Uint8Array;
  private configuredPattern: HandshakePattern;
  private requirePostQuantum: boolean;
  private receivedFirstHandshake = false;
  private sentFirstHandshake = false;
  private trustOnComplete: boolean;
  private skipTrustWrite: (remotePublicKeyHex: string) => boolean;
  private ready = false;

  constructor(
    socket: SocketLike,
    role: Role,
    staticKey: KeyPair,
    events: SecureTransportEvents,
    options?: {
      pattern?: HandshakePattern;
      remoteStaticKey?: Uint8Array;
      trustOnComplete?: boolean;
      /** Reject classical-only XX/IK handshakes and require hybrid PQ (XXhfs/IKhfs). */
      requirePostQuantum?: boolean;
      /** Leave the trust store untouched for this peer, not even lastSeen. */
      skipTrustWrite?: (remotePublicKeyHex: string) => boolean;
    },
  ) {
    this.socket = socket;
    this.events = events;
    this.role = role;
    this.staticKey = staticKey;
    this.remoteStaticKey = options?.remoteStaticKey;
    this.trustOnComplete = options?.trustOnComplete ?? true;
    // Scout 0.7.2+: classical XX/IK is refused unless the logged emergency
    // switch OPENSCOUT_ALLOW_CLASSICAL_CRYPTO=1 is set.
    this.requirePostQuantum = options?.requirePostQuantum ?? !allowClassical("pairing");
    this.skipTrustWrite = options?.skipTrustWrite ?? (() => false);

    const pattern = options?.pattern ?? "XXhfs";
    if (role === "initiator" && this.requirePostQuantum && !isHybridPattern(pattern)) {
      throw new Error(`SecureTransport: post-quantum handshake required, refusing to initiate classical ${pattern}`);
    }
    this.configuredPattern = pattern;
    this.handshake = new NoiseHandshake(pattern, role, staticKey, options?.remoteStaticKey);

    // If it's our turn to send first, kick off the handshake.
    if (this.handshake.isMySend()) {
      this.sendHandshakeMessage();
    }
  }

  /** Feed an incoming WebSocket message into the transport. */
  receive(raw: string | Uint8Array): void {
    try {
      // Binary frame: 1-byte tag + payload
      if (typeof raw !== "string") {
        const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayBuffer);
        if (bytes.length < 2) return;
        const tag = bytes[0];
        const payload = bytes.subarray(1);
        if (tag === TAG_HANDSHAKE) {
          this.handleHandshakeMessage(payload);
        } else if (tag === TAG_TRANSPORT) {
          this.handleTransportMessage(payload);
        }
        return;
      }

      // JSON envelope format
      const wire: WireMessage = JSON.parse(raw);
      if (wire.phase === "handshake") {
        this.handleHandshakeMessage(base64ToBytes(wire.payload), wire.pattern);
      } else if (wire.phase === "transport") {
        this.handleTransportMessage(base64ToBytes(wire.payload));
      } else if (wire.phase === "error") {
        // The responder refused this handshake in the clear (for example a
        // classical-only initiator). Surface its reason as-is.
        this.events.onError?.(new Error(typeof wire.message === "string" ? wire.message : "pairing peer refused the handshake"));
      }
    } catch (err: any) {
      if (err instanceof PeerNotPostQuantumError) {
        this.refuseClassicalPeer(err);
        return;
      }
      this.events.onError?.(err);
    }
  }

  /**
   * Tell a classical-only peer why it is refused, in the clear (no session
   * exists yet), then close. Newer apps show the message; older ones see the
   * close code and reason.
   */
  private refuseClassicalPeer(error: PeerNotPostQuantumError): void {
    // Pairing runs outside the runtime: keep the refusal where the runtime's
    // status (scout doctor, scout hosts) reads it too.
    persistPostQuantumRefusal(recordPostQuantumRefusal(error));
    try {
      this.socket.send(JSON.stringify({ phase: "error", code: error.code, message: error.message }));
    } catch {
      // The socket may already be gone.
    }
    try {
      this.socket.close?.(PAIRING_CLOSE_NOT_POST_QUANTUM, `${error.code}: update the Scout app`);
    } catch {
      // best effort
    }
    this.events.onError?.(error);
  }

  /** Encrypt and send an application message. */
  send(message: string): void {
    if (!this.ready || !this.session) {
      throw new Error("SecureTransport: not ready (handshake incomplete)");
    }

    const plaintext = new TextEncoder().encode(message);
    const ciphertext = this.session.encrypt(plaintext);
    const wire: WireMessage = {
      phase: "transport",
      payload: bytesToBase64(ciphertext),
    };
    this.socket.send(JSON.stringify(wire));
  }

  /** True if the handshake is complete and messages can be sent. */
  isReady(): boolean {
    return this.ready;
  }

  /** True if the established session used hybrid post-quantum ML-KEM-768 + X25519. */
  isPostQuantum(): boolean {
    return this.session?.postQuantum ?? false;
  }

  // ---------------------------------------------------------------------------
  // Handshake
  // ---------------------------------------------------------------------------

  private sendHandshakeMessage(): void {
    const payload = this.handshake.writeMessage();
    const isInitial = !this.sentFirstHandshake;
    this.sentFirstHandshake = true;
    const wire: WireMessage = {
      phase: "handshake",
      payload: bytesToBase64(payload),
      ...(isInitial && this.role === "initiator" && this.handshake.isPostQuantum()
        ? { pattern: this.handshake.getPattern() }
        : {}),
    };
    this.socket.send(JSON.stringify(wire));

    if (this.handshake.isComplete()) {
      this.completeHandshake();
    }
  }

  private resolveResponderPattern(message: Uint8Array, advertised?: HandshakePattern): HandshakePattern {
    const base = toClassicalPattern(this.configuredPattern);
    const hybrid = toHybridPattern(this.configuredPattern);

    let incoming: HandshakePattern;
    if (advertised === base || advertised === hybrid) {
      incoming = advertised;
    } else if (advertised === "XXhfs" || advertised === "IKhfs" || advertised === "XX" || advertised === "IK") {
      // Allow explicit pattern match only within the configured XX/IK family.
      if (toClassicalPattern(advertised) !== base) {
        throw new Error(`SecureTransport: unexpected handshake pattern ${advertised} for ${this.configuredPattern} responder`);
      }
      incoming = advertised;
    } else {
      const minHybridBytes = base === "IK" ? IKHFS_MIN_MSG0_BYTES : XXHFS_MIN_MSG0_BYTES;
      incoming = message.length >= minHybridBytes ? hybrid : base;
    }

    if (this.requirePostQuantum && !isHybridPattern(incoming)) {
      throw new PeerNotPostQuantumError({
        channel: "pairing",
        peer: "the pairing peer",
        reason: `it opened a classical ${noiseProtocolName(incoming)} handshake without ML-KEM-768`,
        upgrade: PAIRING_POST_QUANTUM_UPGRADE,
        requirement: "a Scout app that pairs with hybrid ML-KEM-768 Noise (XXhfs/IKhfs)",
      });
    }
    return incoming;
  }

  private handleHandshakeMessage(message: Uint8Array, advertisedPattern?: HandshakePattern): void {
    if (!this.receivedFirstHandshake) {
      this.receivedFirstHandshake = true;
      if (this.role === "responder") {
        const negotiated = this.resolveResponderPattern(message, advertisedPattern);
        if (negotiated !== this.handshake.getPattern()) {
          this.handshake = new NoiseHandshake(negotiated, "responder", this.staticKey, this.remoteStaticKey);
        }
      }
    }

    this.handshake.readMessage(message);

    if (this.handshake.isComplete()) {
      this.completeHandshake();
      return;
    }

    // Our turn to respond.
    if (this.handshake.isMySend()) {
      this.sendHandshakeMessage();
    }
  }

  private completeHandshake(): void {
    const session = this.handshake.finalize();
    const remotePublicKeyHex = bytesToHex(session.remoteStaticKey);
    const trustedPeers = loadTrustedPeers();
    const existingPeer = trustedPeers.get(remotePublicKeyHex);
    const wasTrustedPeer = Boolean(existingPeer);
    const trustedPeer = wasTrustedPeer || this.trustOnComplete;

    if (trustedPeer && !this.skipTrustWrite(remotePublicKeyHex)) {
      const now = new Date().toISOString();
      if (wasTrustedPeer) refreshTrustedPeer(remotePublicKeyHex, now);
      else saveTrustedPeer({ publicKey: remotePublicKeyHex, pairedAt: now, lastSeen: now });
      // Keep this session's post-quantum push secret, so the runtime can seal
      // rich (Envelope v2) pushes for the phone after the session ends.
      if (session.postQuantum) {
        try {
          savePushSecret(remotePublicKeyHex, session.pushSecret);
        } catch (error) {
          console.warn(`[pairing] could not keep the push secret for ${remotePublicKeyHex.slice(0, 8)}…: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }

    // Authority failure must leave no usable session, even if the caller only
    // logs onError. Crypto completion alone cannot admit application traffic.
    this.session = session;
    this.ready = true;
    this.events.onReady?.(session.remoteStaticKey, {
      remotePublicKeyHex,
      wasTrustedPeer,
      trustedPeer,
      trustedOnComplete: this.trustOnComplete,
      postQuantum: session.postQuantum,
    });
  }

  // ---------------------------------------------------------------------------
  // Transport
  // ---------------------------------------------------------------------------

  private handleTransportMessage(ciphertext: Uint8Array): void {
    if (!this.ready || !this.session) {
      this.events.onError?.(new Error("SecureTransport: received transport message before handshake"));
      return;
    }

    try {
      const plaintext = this.session.decrypt(ciphertext);
      const message = new TextDecoder().decode(plaintext);
      this.events.onMessage?.(message);
    } catch (err: any) {
      // Decrypt failure = stale session (peer using old keys after restart).
      // Signal error + close so the peer reconnects with a fresh handshake.
      this.events.onError?.(err);
      this.events.onClose?.();
    }
  }
}

// ---------------------------------------------------------------------------
// Base64 helpers (using built-in btoa/atob)
// ---------------------------------------------------------------------------

function bytesToBase64(bytes: Uint8Array): string {
  // Chunked to avoid stack overflow on large payloads.
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += 8192) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 8192)));
  }
  return btoa(chunks.join(""));
}

function base64ToBytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}
