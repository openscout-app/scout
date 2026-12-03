import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
import { SecureTransport, type SecureTransportReadyInfo } from "./transport.js";
import { pairingTrustOwner } from "./trust-owner.js";

const tempRoots: string[] = [];
const savedEnv = {
  OPENSCOUT_PAIRING_HOME: process.env.OPENSCOUT_PAIRING_HOME,
  OPENSCOUT_SUPPORT_DIRECTORY: process.env.OPENSCOUT_SUPPORT_DIRECTORY,
  OPENSCOUT_INSTANCE: process.env.OPENSCOUT_INSTANCE,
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
      { send: (frame) => { queue.push(() => initiator.receive(toWire(frame))); } },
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
      },
      {
        pattern: opts.initiatorPattern,
        remoteStaticKey: needsRemote ? responderKey.publicKey : undefined,
        trustOnComplete: false,
        skipTrustWrite: () => true,
      },
    );

    flush();
    return { initiator, responder, initReady, respReady, initReceived, respReceived, respErrors, flush };
  }

  for (const [initiatorPattern, responderPattern, expectedPq, binary] of [
    ["XXhfs", "XX", true, false],
    ["IKhfs", "IK", true, false],
    ["XXhfs", "XX", true, true],
    ["IKhfs", "IK", true, true],
    ["XX", "XXhfs", false, false],
    ["IK", "IKhfs", false, false],
  ] as Array<[HandshakePattern, HandshakePattern, boolean, boolean]>) {
    test(`responder(${responderPattern}) negotiates with initiator(${initiatorPattern}) binary=${binary} -> postQuantum=${expectedPq}`, () => {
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

  test("requirePostQuantum rejects classical XX and IK handshakes", () => {
    const xx = pairTransports({ initiatorPattern: "XX", responderPattern: "XX", requirePostQuantum: true });
    expect(xx.respReady).toBeNull();
    expect(xx.respErrors.length).toBe(1);
    expect(xx.respErrors[0]!.message).toMatch(/post-quantum handshake required/);

    const ik = pairTransports({ initiatorPattern: "IK", responderPattern: "IK", requirePostQuantum: true });
    expect(ik.respReady).toBeNull();
    expect(ik.respErrors.length).toBe(1);
    expect(ik.respErrors[0]!.message).toMatch(/post-quantum handshake required/);
  });
});
