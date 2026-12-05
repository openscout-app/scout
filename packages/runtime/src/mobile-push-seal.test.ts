import { describe, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  findTrustedPhoneKeyForDevice,
  loadPushSealingKeys,
  openPushContent,
  SEALED_PUSH_VERSION,
  SEALED_PUSH_VERSION_PQ,
  sealAgentNotificationForDevice,
  sealPushContent,
} from "./mobile-push-seal.js";
import { generateKeyPair, NoiseHandshake } from "./pairing-security/noise.js";
import { ALLOW_CLASSICAL_CRYPTO_ENV, PeerNotPostQuantumError } from "./post-quantum-policy.js";

function rawKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("x25519");
  const pub = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
  const priv = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
  return { publicKey: Uint8Array.from(pub), privateKey: Uint8Array.from(priv) };
}

function withClassicalCrypto<T>(run: () => T): T {
  const previous = process.env[ALLOW_CLASSICAL_CRYPTO_ENV];
  process.env[ALLOW_CLASSICAL_CRYPTO_ENV] = "1";
  try {
    return run();
  } finally {
    if (previous === undefined) delete process.env[ALLOW_CLASSICAL_CRYPTO_ENV];
    else process.env[ALLOW_CLASSICAL_CRYPTO_ENV] = previous;
  }
}

describe("sealed push content", () => {
  const mac = rawKeyPair();
  const phone = rawKeyPair();
  const keys = { macPublicKey: mac.publicKey, macPrivateKey: mac.privateKey };
  const plaintext = JSON.stringify({ v: 1, view: "ask", note: "I need you" });
  // Stands in for the session push secret both sides derive from an XXhfs/IKhfs pairing.
  const pushSecret = randomBytes(32);

  test("Scout 0.7.2 seals only v2: without a session push secret sealing is refused, and v1 is not opened", () => {
    expect(() => sealPushContent({ plaintext, itemId: "item-1", keys, phonePublicKey: phone.publicKey }))
      .toThrow(PeerNotPostQuantumError);
    const legacy = withClassicalCrypto(() => sealPushContent({ plaintext, itemId: "item-1", keys, phonePublicKey: phone.publicKey }));
    expect(Buffer.from(legacy, "base64url")[0]).toBe(SEALED_PUSH_VERSION);
    expect(() => openPushContent({ sealed: legacy, itemId: "item-1", phonePrivateKey: phone.privateKey, phonePublicKey: phone.publicKey }))
      .toThrow(/peer_not_post_quantum/);
  });

  test("the paired phone opens what the Mac sealed (v2 hybrid PQ-seeded; v1 only under the emergency switch)", () => {
    const sealed = withClassicalCrypto(() => sealPushContent({ plaintext, itemId: "item-1", keys, phonePublicKey: phone.publicKey }));
    expect(Buffer.from(sealed, "base64url")[0]).toBe(SEALED_PUSH_VERSION);
    expect(sealed).not.toContain("I need you");
    expect(withClassicalCrypto(() => openPushContent({
      sealed,
      itemId: "item-1",
      phonePrivateKey: phone.privateKey,
      phonePublicKey: phone.publicKey,
      expectedMacPublicKey: mac.publicKey,
    }))).toBe(plaintext);

    // v2 hybrid PQ-seeded push sealing using pushSecret derived from a real XXhfs handshake
    const macNoise = generateKeyPair();
    const phoneNoise = generateKeyPair();
    const init = new NoiseHandshake("XXhfs", "initiator", phoneNoise);
    const resp = new NoiseHandshake("XXhfs", "responder", macNoise);
    resp.readMessage(init.writeMessage());
    init.readMessage(resp.writeMessage());
    resp.readMessage(init.writeMessage());
    const phoneSession = init.finalize();
    const macSession = resp.finalize();
    expect(Buffer.from(phoneSession.pushSecret)).toEqual(Buffer.from(macSession.pushSecret));

    const sealedV2 = sealPushContent({
      plaintext,
      itemId: "item-pq-1",
      keys: { macPublicKey: macNoise.publicKey, macPrivateKey: macNoise.privateKey },
      phonePublicKey: phoneNoise.publicKey,
      pqPushSecret: macSession.pushSecret,
    });
    expect(Buffer.from(sealedV2, "base64url")[0]).toBe(SEALED_PUSH_VERSION_PQ);
    expect(openPushContent({
      sealed: sealedV2,
      itemId: "item-pq-1",
      phonePrivateKey: phoneNoise.privateKey,
      phonePublicKey: phoneNoise.publicKey,
      expectedMacPublicKey: macNoise.publicKey,
      pqPushSecret: phoneSession.pushSecret,
    })).toBe(plaintext);

    // Wrong or missing pqPushSecret fails authentication
    expect(() => openPushContent({
      sealed: sealedV2,
      itemId: "item-pq-1",
      phonePrivateKey: phoneNoise.privateKey,
      phonePublicKey: phoneNoise.publicKey,
    })).toThrow(/pqPushSecret/);
    expect(() => openPushContent({
      sealed: sealedV2,
      itemId: "item-pq-1",
      phonePrivateKey: phoneNoise.privateKey,
      phonePublicKey: phoneNoise.publicKey,
      pqPushSecret: randomBytes(32),
    })).toThrow();
  });

  test("another phone, another item id, or another Mac can't open it", () => {
    const sealed = sealPushContent({ plaintext, itemId: "item-1", keys, phonePublicKey: phone.publicKey, pqPushSecret: pushSecret });
    const stranger = rawKeyPair();
    expect(openPushContent({ sealed, itemId: "item-1", phonePrivateKey: phone.privateKey, phonePublicKey: phone.publicKey, pqPushSecret: pushSecret })).toBe(plaintext);
    expect(() => openPushContent({ sealed, itemId: "item-1", phonePrivateKey: stranger.privateKey, phonePublicKey: stranger.publicKey, pqPushSecret: pushSecret })).toThrow();
    expect(() => openPushContent({ sealed, itemId: "item-2", phonePrivateKey: phone.privateKey, phonePublicKey: phone.publicKey, pqPushSecret: pushSecret })).toThrow();
    expect(() => openPushContent({
      sealed,
      itemId: "item-1",
      phonePrivateKey: phone.privateKey,
      phonePublicKey: phone.publicKey,
      expectedMacPublicKey: stranger.publicKey,
      pqPushSecret: pushSecret,
    })).toThrow("unexpected Mac");
  });

  test("cross-language Envelope v2 golden vector matches iOS ScoutNotificationService CryptoKit path", () => {
    const macPublicKey = Uint8Array.from(Buffer.from("7b4e909bbe7ffe44c465a220037d608ee35897d31ef972f07f74892cb0f73f13", "hex"));
    const phonePrivateKey = Uint8Array.from(Buffer.from("2222222222222222222222222222222222222222222222222222222222222222", "hex"));
    const phonePublicKey = Uint8Array.from(Buffer.from("0faa684ed28867b97f4a6a2dee5df8ce974e76b7018e3f22a1c4cf2678570f20", "hex"));
    const pqPushSecret = Uint8Array.from(Buffer.from("3333333333333333333333333333333333333333333333333333333333333333", "hex"));
    const itemId = "item-pq-golden-v2-001";
    const expectedPlaintext = JSON.stringify({
      v: 1,
      itemId,
      view: "text",
      title: "Scout PQ Golden Vector",
      body: "ML-KEM-768 + X25519 cross-runtime verified",
      sender: "builder",
      project: "scout",
      host: "studio",
      level: "info",
      createdAt: 1733340000000,
    });
    const sealed = "AntOkJu-f_5ExGWiIAN9YI7jWJfTHvly8H90iSyw9z8TLZEejFtVEXo6zf3ItktrwrJmFoDHu7MHTsowghMAEJ4vvPbmmk0oMftzE-BVY5MvKnrxrzUdalGjAbuuDhFXjrc84FboK_7ONmRuU4kiAMScQvGqSkBgVvs7BIi1AAwfY2emvzzVPq9yGjZb9hRVLpgeN1kVwu1LtsNDsZEsfBpNfjZgoMigEX-waWLZIpDKpZfBvv7gppUZwOmTJhGHU2BSJbcll-nXHYR5xjtHD9F5-RF7Z2w_zvVFZhcobwEFnlkX2GIebYLZzTsJmdkb-QgglGj_bbYbdsbjHVxz4vv2jdiGaJ_GpuJsb7_sNWSqJEwuE76qvTZfnQlkZ7mqwCr7px4AqO0m3210Pd_YAUGNDB-M8w";
    expect(openPushContent({
      sealed,
      itemId,
      phonePrivateKey,
      phonePublicKey,
      expectedMacPublicKey: macPublicKey,
      pqPushSecret,
    })).toBe(expectedPlaintext);
  });

  test("a registration's deviceId finds its trusted phone by key prefix", () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-push-seal-"));
    const phoneHex = Buffer.from(phone.publicKey).toString("hex");
    writeFileSync(join(dir, "identity.json"), JSON.stringify({
      publicKey: Buffer.from(mac.publicKey).toString("hex"),
      privateKey: Buffer.from(mac.privateKey).toString("hex"),
    }));
    writeFileSync(join(dir, "trusted-peers.json"), JSON.stringify([{ publicKey: phoneHex, pairedAt: "2026-09-24" }]));

    expect(loadPushSealingKeys(dir)?.macPublicKey).toEqual(mac.publicKey);
    expect(findTrustedPhoneKeyForDevice(phoneHex.slice(0, 16), dir)).toEqual(phone.publicKey);
    expect(findTrustedPhoneKeyForDevice("0000000000000000", dir)).toBeNull();
    expect(findTrustedPhoneKeyForDevice("not-a-device", dir)).toBeNull();
  });

  test("an agent notification seals for a trusted device and falls back to text when too large", () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-push-seal-"));
    const phoneHex = Buffer.from(phone.publicKey).toString("hex");
    writeFileSync(join(dir, "trusted-peers.json"), JSON.stringify([{ publicKey: phoneHex, pairedAt: "2026-09-24" }]));
    const base = { v: 1 as const, itemId: "item-9", sender: { name: "fab" }, level: "time-sensitive" as const, createdAt: 1 };
    const open = (sealed: string) => JSON.parse(openPushContent({
      sealed, itemId: "item-9", phonePrivateKey: phone.privateKey, phonePublicKey: phone.publicKey, pqPushSecret: pushSecret,
    }));
    const sealing = { keys, pairingDir: dir, pqPushSecret: pushSecret };

    // Scout 0.7.2: without the session push secret the Mac sends generic text, never classical v1.
    expect(sealAgentNotificationForDevice({ ...base, view: "ask", note: "I need you" }, phoneHex.slice(0, 16), { keys, pairingDir: dir })).toBeNull();

    const small = sealAgentNotificationForDevice({ ...base, view: "ask", note: "I need you" }, phoneHex.slice(0, 16), sealing);
    expect(open(small!)).toMatchObject({
      view: "ask",
      note: "I need you",
      urgent: true,
      lockScreen: { title: "Scout", subtitle: "", body: "fab\nReply needed\nI need you", category: "scout.question", threadId: "scout.agent.fab", level: "time-sensitive" },
    });

    const big = sealAgentNotificationForDevice({
      ...base,
      view: "turn.approve.edit",
      risk: "medium",
      files: Array.from({ length: 8 }, (_, i) => ({ path: `${"深い/".repeat(60)}file-${i}.ts`, added: 1, removed: 1 })),
      summary: "要約".repeat(150),
    }, phoneHex.slice(0, 16), sealing);
    expect(big!.length).toBeLessThanOrEqual(2800);
    const fallback = open(big!);
    expect(fallback).toMatchObject({ view: "text", title: "Edit 8 files?" });
    expect(fallback.lockScreen.body).toBe(`fab\nEdit 8 files?\n${fallback.body}`);

    // A long multibyte question repeats in the text record and its preview.
    // The final fallback must still fit with the original tap destination.
    const route = {
      open: "inbox" as const, sessionId: "s".repeat(90), turnId: "t".repeat(90),
      blockId: "b".repeat(90), requestId: "r".repeat(90),
      messageId: "m".repeat(90), conversationId: "c".repeat(90),
    };
    const question = sealAgentNotificationForDevice({
      ...base, view: "turn.question.open", question: "問".repeat(400), project: "星".repeat(80), route,
    }, phoneHex.slice(0, 16), sealing);
    expect(question).not.toBeNull();
    expect(question!.length).toBeLessThanOrEqual(2800);
    expect(open(question!)).toMatchObject({
      view: "text", title: "Open in Scout", route, lockScreen: { title: "Scout", subtitle: "" },
    });

    expect(sealAgentNotificationForDevice({ ...base, view: "ask", note: "x" }, "0000000000000000", { keys, pairingDir: dir })).toBeNull();
    expect(sealAgentNotificationForDevice({ ...base, view: "ask", note: "x" }, phoneHex.slice(0, 16), { keys: null, pairingDir: dir })).toBeNull();
  });
});
