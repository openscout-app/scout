import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { POST_QUANTUM_REFUSALS_FILE, postQuantumStatusWithPairing, readPersistedPostQuantumRefusals } from "../post-quantum-refusal-log.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadOrCreateNodeIdentity } from "../node-identity.js";
import {
  generateKeyPair,
  isHybridPattern,
  MLKEM768_CIPHERTEXT_BYTES,
  MLKEM768_PUBLIC_KEY_BYTES,
  NoiseHandshake,
  noiseProtocolName,
  type HandshakePattern,
} from "./noise.js";
import { PAIRING_CLOSE_NOT_POST_QUANTUM, SecureTransport, type SecureTransportReadyInfo } from "./transport.js";
import {
  ALLOW_CLASSICAL_CRYPTO_ENV,
  PeerNotPostQuantumError,
  listPostQuantumRefusals,
  resetPostQuantumState,
} from "../post-quantum-policy.js";
import { pairingTrustOwner } from "./trust-owner.js";

const tempRoots: string[] = [];
const savedEnv = {
  OPENSCOUT_PAIRING_HOME: process.env.OPENSCOUT_PAIRING_HOME,
  OPENSCOUT_SUPPORT_DIRECTORY: process.env.OPENSCOUT_SUPPORT_DIRECTORY,
  OPENSCOUT_INSTANCE: process.env.OPENSCOUT_INSTANCE,
  OPENSCOUT_ALLOW_CLASSICAL_CRYPTO: process.env.OPENSCOUT_ALLOW_CLASSICAL_CRYPTO,
};

function isolatePairingEnv(): void {
  const root = mkdtempSync(join(tmpdir(), "openscout-noise-test-"));
  tempRoots.push(root);
  const store = join(root, "pairing");
  const support = join(root, "support");
  mkdirSync(store, { mode: 0o700 });
  mkdirSync(support, { mode: 0o700 });
  process.env.OPENSCOUT_PAIRING_HOME = store;
  process.env.OPENSCOUT_SUPPORT_DIRECTORY = support;
  process.env.OPENSCOUT_INSTANCE = "noise-pq-test";
  loadOrCreateNodeIdentity(support);
  pairingTrustOwner().pairingAuthorityStamp();
}

afterEach(() => {
  for (const [key, val] of Object.entries(savedEnv)) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function runHandshake(pattern: HandshakePattern) {
  const initiatorKey = generateKeyPair();
  const responderKey = generateKeyPair();
  const needsRemote = pattern === "IK" || pattern === "IKhfs";
  const initiator = new NoiseHandshake(pattern, "initiator", initiatorKey, needsRemote ? responderKey.publicKey : undefined);
  const responder = new NoiseHandshake(pattern, "responder", responderKey);

  while (!initiator.isComplete() || !responder.isComplete()) {
    if (initiator.isMySend()) {
      const msg = initiator.writeMessage();
      responder.readMessage(msg);
    } else {
      const msg = responder.writeMessage();
      initiator.readMessage(msg);
    }
  }

  return {
    initiatorKey,
    responderKey,
    initiatorSession: initiator.finalize(),
    responderSession: responder.finalize(),
  };
}

describe("NoiseHandshake classical and hybrid PQ (ML-KEM-768)", () => {
  for (const pattern of ["XX", "IK", "XXhfs", "IKhfs"] as const) {
    test(`${pattern} completes handshake and exchanges encrypted messages`, () => {
      const { initiatorKey, responderKey, initiatorSession, responderSession } = runHandshake(pattern);
      expect(Buffer.from(initiatorSession.remoteStaticKey)).toEqual(Buffer.from(responderKey.publicKey));
      expect(Buffer.from(responderSession.remoteStaticKey)).toEqual(Buffer.from(initiatorKey.publicKey));
      expect(Buffer.from(initiatorSession.handshakeHash)).toEqual(Buffer.from(responderSession.handshakeHash));
      expect(initiatorSession.postQuantum).toBe(isHybridPattern(pattern));
      expect(responderSession.postQuantum).toBe(isHybridPattern(pattern));

      const msg1 = new TextEncoder().encode(`hello from initiator via ${pattern}`);
      const ct1 = initiatorSession.encrypt(msg1);
      expect(new TextDecoder().decode(responderSession.decrypt(ct1))).toBe(`hello from initiator via ${pattern}`);

      const msg2 = new TextEncoder().encode(`hello from responder via ${pattern}`);
      const ct2 = responderSession.encrypt(msg2);
      expect(new TextDecoder().decode(initiatorSession.decrypt(ct2))).toBe(`hello from responder via ${pattern}`);
    });
  }

  test("protocol names match classical and HFS specs", () => {
    expect(noiseProtocolName("XX")).toBe("Noise_XX_25519_AESGCM_SHA256");
    expect(noiseProtocolName("IK")).toBe("Noise_IK_25519_AESGCM_SHA256");
    expect(noiseProtocolName("XXhfs")).toBe("Noise_XXhfs_25519+MLKEM768_AESGCM_SHA256");
    expect(noiseProtocolName("IKhfs")).toBe("Noise_IKhfs_25519+MLKEM768_AESGCM_SHA256");
  });

  test("XXhfs and IKhfs reject tampered ML-KEM-768 public keys and ciphertexts", () => {
    for (const pattern of ["XXhfs", "IKhfs"] as const) {
      const initiatorKey = generateKeyPair();
      const responderKey = generateKeyPair();
      const initiator = new NoiseHandshake(pattern, "initiator", initiatorKey, pattern === "IKhfs" ? responderKey.publicKey : undefined);
      const responder = new NoiseHandshake(pattern, "responder", responderKey);

      const m1 = initiator.writeMessage();
      expect(m1.length).toBeGreaterThanOrEqual(32 + MLKEM768_PUBLIC_KEY_BYTES);
      responder.readMessage(m1);

      const m2 = responder.writeMessage();
      expect(m2.length).toBeGreaterThanOrEqual(32 + MLKEM768_CIPHERTEXT_BYTES);
      const tampered = new Uint8Array(m2);
      tampered[40] ^= 0xff; // flip byte inside encrypted ML-KEM-768 ciphertext
      expect(() => initiator.readMessage(tampered)).toThrow();
    }
  });

  test("IKhfs rejects mismatched responder static key", () => {
    const initiatorKey = generateKeyPair();
    const expectedResponder = generateKeyPair();
    const wrongResponder = generateKeyPair();
    const initiator = new NoiseHandshake("IKhfs", "initiator", initiatorKey, expectedResponder.publicKey);
    const responder = new NoiseHandshake("IKhfs", "responder", wrongResponder);
    const m1 = initiator.writeMessage();
    expect(() => responder.readMessage(m1)).toThrow();
  });
});

describe("SecureTransport hybrid PQ auto-negotiation", () => {
  beforeEach(() => isolatePairingEnv());

  function pairTransports(opts: {
    initiatorPattern: HandshakePattern;
    responderPattern: HandshakePattern;
    requirePostQuantum?: boolean;
    /** Lets a test stand in for a pre-0.7.2 app that initiates classically. */
    initiatorRequirePostQuantum?: boolean;
    binary?: boolean;
  }) {
    const initiatorKey = generateKeyPair();
    const responderKey = generateKeyPair();
    const needsRemote = opts.initiatorPattern === "IK" || opts.initiatorPattern === "IKhfs";

    let initiator!: SecureTransport;
    let responder!: SecureTransport;
    let initReady: SecureTransportReadyInfo | null = null;
    let respReady: SecureTransportReadyInfo | null = null;
    const initReceived: string[] = [];
    const respReceived: string[] = [];
    const respErrors: Error[] = [];
    const initErrors: Error[] = [];
    const respCloses: Array<{ code: number; reason: string }> = [];
    const respFrames: string[] = [];

    const toWire = (frame: string | Uint8Array): string | Uint8Array => {
      if (!opts.binary || typeof frame !== "string") return frame;
      const parsed = JSON.parse(frame) as { phase: string; payload: string };
      const raw = Buffer.from(parsed.payload, "base64");
      const out = new Uint8Array(1 + raw.length);
      out[0] = parsed.phase === "handshake" ? 0x01 : 0x02;
      out.set(raw, 1);
      return out;
    };

    const queue: Array<() => void> = [];
    const flush = () => {
      while (queue.length > 0) queue.shift()!();
    };

    responder = new SecureTransport(
      {
        send: (frame) => {
          if (typeof frame === "string") respFrames.push(frame);
          queue.push(() => initiator.receive(toWire(frame)));
        },
        close: (code, reason) => { respCloses.push({ code, reason }); },
      },
      "responder",
      responderKey,
      {
        onReady: (_k, info) => { respReady = info; },
        onMessage: (msg) => { respReceived.push(msg); },
        onError: (err) => { respErrors.push(err); },
      },
      {
        pattern: opts.responderPattern,
        trustOnComplete: false,
        skipTrustWrite: () => true,
        requirePostQuantum: opts.requirePostQuantum,
      },
    );

    initiator = new SecureTransport(
      { send: (frame) => { queue.push(() => responder.receive(toWire(frame))); } },
      "initiator",
      initiatorKey,
      {
        onReady: (_k, info) => { initReady = info; },
        onMessage: (msg) => { initReceived.push(msg); },
        onError: (err) => { initErrors.push(err); },
      },
      {
        pattern: opts.initiatorPattern,
        requirePostQuantum: opts.initiatorRequirePostQuantum,
        remoteStaticKey: needsRemote ? responderKey.publicKey : undefined,
        trustOnComplete: false,
        skipTrustWrite: () => true,
      },
    );

    flush();
    return { initiator, responder, initReady, respReady, initReceived, respReceived, respErrors, initErrors, respCloses, respFrames, flush };
  }

  for (const [initiatorPattern, responderPattern, expectedPq, binary] of [
    ["XXhfs", "XX", true, false],
    ["IKhfs", "IK", true, false],
    ["XXhfs", "XX", true, true],
    ["IKhfs", "IK", true, true],
    ["XX", "XXhfs", false, false],
    ["IK", "IKhfs", false, false],
  ] as Array<[HandshakePattern, HandshakePattern, boolean, boolean]>) {
    const name = `responder(${responderPattern}) negotiates with initiator(${initiatorPattern}) binary=${binary} -> postQuantum=${expectedPq}`;
    // Scout 0.7.2 refuses classical pairing; the classical rows run under the emergency switch.
    test(expectedPq ? name : `emergency switch: ${name}`, () => {
      if (!expectedPq) process.env[ALLOW_CLASSICAL_CRYPTO_ENV] = "1";
      const ctx = pairTransports({ initiatorPattern, responderPattern, binary });
      expect(ctx.respErrors).toEqual([]);
      expect(ctx.initReady?.postQuantum).toBe(expectedPq);
      expect(ctx.respReady?.postQuantum).toBe(expectedPq);
      expect(ctx.initiator.isPostQuantum()).toBe(expectedPq);
      expect(ctx.responder.isPostQuantum()).toBe(expectedPq);

      ctx.initiator.send("ping");
      ctx.flush();
      expect(ctx.respReceived).toEqual(["ping"]);

      ctx.responder.send("pong");
      ctx.flush();
      expect(ctx.initReceived).toEqual(["pong"]);
    });
  }

  test("by default the responder refuses classical XX and IK, tells the peer why, and closes with 4008", () => {
    for (const pattern of ["XX", "IK"] as const) {
      resetPostQuantumState();
      const ctx = pairTransports({ initiatorPattern: pattern, responderPattern: pattern, initiatorRequirePostQuantum: false });
      expect(ctx.respReady).toBeNull();
      expect(ctx.initReady).toBeNull();
      expect(ctx.respErrors).toHaveLength(1);
      expect(ctx.respErrors[0]).toBeInstanceOf(PeerNotPostQuantumError);
      expect(ctx.respErrors[0]!.message).toStartWith("peer_not_post_quantum: the pairing peer is not post-quantum");
      expect(ctx.respErrors[0]!.message).toContain("update the Scout app");
      expect(ctx.respCloses).toEqual([{ code: PAIRING_CLOSE_NOT_POST_QUANTUM, reason: "peer_not_post_quantum: update the Scout app" }]);
      const frame = JSON.parse(ctx.respFrames.at(-1)!);
      expect(frame).toMatchObject({ phase: "error", code: "peer_not_post_quantum" });
      // The initiator surfaces the responder's reason.
      expect(ctx.initErrors.map((error) => error.message)).toEqual([ctx.respErrors[0]!.message]);
      expect(listPostQuantumRefusals()[0]).toMatchObject({ channel: "pairing" });
      // The pairing bridge is its own process: the refusal is also kept where
      // the runtime's status (scout doctor, scout hosts) reads it.
      const pairingHome = process.env.OPENSCOUT_PAIRING_HOME!;
      expect(readPersistedPostQuantumRefusals(pairingHome)[0]).toMatchObject({ code: "peer_not_post_quantum", channel: "pairing" });
      expect(statSync(join(pairingHome, POST_QUANTUM_REFUSALS_FILE)).mode & 0o777).toBe(0o600);
      resetPostQuantumState();
      expect(postQuantumStatusWithPairing({}, pairingHome).refusals).toMatchObject([{ channel: "pairing", count: 1 }]);
    }
    resetPostQuantumState();
  });

  test("an initiator refuses to start a classical handshake by default", () => {
    expect(() => pairTransports({ initiatorPattern: "XX", responderPattern: "XXhfs" })).toThrow(/post-quantum handshake required/);
  });

  test("the default pattern is hybrid on both sides", () => {
    const initiatorKey = generateKeyPair();
    const responderKey = generateKeyPair();
    let initiator!: SecureTransport;
    let responder!: SecureTransport;
    const ready: boolean[] = [];
    const queue: Array<() => void> = [];
    responder = new SecureTransport({ send: (f) => { queue.push(() => initiator.receive(f)); } }, "responder", responderKey,
      { onReady: (_k, info) => { ready.push(info.postQuantum); } }, { trustOnComplete: false, skipTrustWrite: () => true });
    initiator = new SecureTransport({ send: (f) => { queue.push(() => responder.receive(f)); } }, "initiator", initiatorKey,
      { onReady: (_k, info) => { ready.push(info.postQuantum); } }, { trustOnComplete: false, skipTrustWrite: () => true });
    while (queue.length > 0) queue.shift()!();
    expect(ready).toEqual([true, true]);
  });
});
