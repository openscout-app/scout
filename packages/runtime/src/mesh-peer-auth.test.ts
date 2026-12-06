import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, test } from "bun:test";

import {
  PEER_AUTH_PQ_HEADERS,
  PeerNonceCache,
  peerRequestSigningPayload,
  signPeerRequest,
  signPeerRequestHybrid,
  verifyPeerRequest,
  type PeerAuthLookup,
} from "./mesh-peer-auth.js";
import { loadOrCreateNodeIdentity, nodeKeyId, type NodeIdentity } from "./node-identity.js";
import { ALLOW_CLASSICAL_CRYPTO_ENV, resetPostQuantumState } from "./post-quantum-policy.js";

function freshIdentity() {
  return loadOrCreateNodeIdentity(mkdtempSync(join(tmpdir(), "openscout-peer-auth-test-")));
}

const DEST = "a".repeat(64);

function lookupFor(identity: NodeIdentity, tier: "observe" | "control" = "observe"): PeerAuthLookup {
  return () => ({ publicKey: identity.publicKey, pqPublicKey: identity.pqSigning!.publicKey, tier });
}

function headerValues(headers: Record<string, string>) {
  return {
    peer: headers["x-openscout-peer"],
    ts: headers["x-openscout-ts"],
    nonce: headers["x-openscout-nonce"],
    signature: headers["x-openscout-signature"],
    pqSignature: headers[PEER_AUTH_PQ_HEADERS.pqSignature],
    signatureAlgorithm: headers[PEER_AUTH_PQ_HEADERS.signatureAlgorithm],
  };
}

describe("peer request signing", () => {
  test("round-trips a signed request", () => {
    const identity = freshIdentity();
    const headers = signPeerRequestHybrid(identity, {
      method: "post",
      path: "/v1/messages?limit=10",
      body: '{"hello":"mesh"}',
      destinationKeyId: DEST,
    });
    const result = verifyPeerRequest({
      method: "POST",
      path: "/v1/messages?limit=10",
      body: '{"hello":"mesh"}',
      headers: headerValues(headers),
      destinationKeyId: DEST,
      lookupPeer: lookupFor(identity, "control"),
      nonceClaim: new PeerNonceCache(),
      bootedAt: Date.now() - 60_000,
    });
    expect(result).toEqual({
      ok: true,
      principal: { keyId: nodeKeyId(identity.publicKey), tier: "control", algorithm: "ed25519+ml-dsa-65" },
    });
  });

  test("rejects missing headers, unknown peers, tampered bodies, wrong destination", () => {
    const identity = freshIdentity();
    const headers = signPeerRequestHybrid(identity, {
      method: "POST",
      path: "/v1/messages",
      body: "abc",
      destinationKeyId: DEST,
    });
    const base = {
      method: "POST",
      path: "/v1/messages",
      body: "abc",
      headers: headerValues(headers),
      destinationKeyId: DEST,
      lookupPeer: lookupFor(identity),
      nonceClaim: new PeerNonceCache(),
      bootedAt: Date.now() - 60_000,
    };

    const missing = verifyPeerRequest({ ...base, headers: {} });
    expect(missing.ok).toBe(false);

    const unknownPeer = verifyPeerRequest({ ...base, lookupPeer: () => undefined });
    expect(unknownPeer.ok).toBe(false);
    if (!unknownPeer.ok) expect(unknownPeer.reason).toMatch(/not enrolled/);

    const tamperedBody = verifyPeerRequest({ ...base, body: "abc!" });
    expect(tamperedBody.ok).toBe(false);

    const wrongDestination = verifyPeerRequest({
      ...base,
      destinationKeyId: "b".repeat(64),
    });
    expect(wrongDestination.ok).toBe(false);
    if (!wrongDestination.ok) expect(wrongDestination.reason).toMatch(/invalid signature/);
  });

  test("rejects replayed nonces and stale or pre-boot timestamps", () => {
    const identity = freshIdentity();
    const now = Date.now();
    const headers = signPeerRequestHybrid(identity, {
      method: "GET",
      path: "/v1/sessions",
      destinationKeyId: DEST,
      ts: now,
    });
    const cache = new PeerNonceCache();
    const base = {
      method: "GET",
      path: "/v1/sessions",
      headers: headerValues(headers),
      destinationKeyId: DEST,
      lookupPeer: lookupFor(identity),
      nonceClaim: cache,
      bootedAt: now - 60_000,
      now,
    };

    expect(verifyPeerRequest(base).ok).toBe(true);
    const replay = verifyPeerRequest(base);
    expect(replay.ok).toBe(false);
    if (!replay.ok) expect(replay.reason).toMatch(/replay/);

    const stale = signPeerRequestHybrid(identity, {
      method: "GET",
      path: "/v1/sessions",
      destinationKeyId: DEST,
      ts: now - 10 * 60_000,
    });
    expect(verifyPeerRequest({ ...base, headers: headerValues(stale) }).ok).toBe(false);

    const preBoot = signPeerRequestHybrid(identity, {
      method: "GET",
      path: "/v1/sessions",
      destinationKeyId: DEST,
      ts: now - 4 * 60_000,
    });
    const preBootResult = verifyPeerRequest({
      ...base,
      headers: headerValues(preBoot),
      bootedAt: now - 60_000, // signed 4m ago, broker booted 1m ago
    });
    expect(preBootResult.ok).toBe(false);
    if (!preBootResult.ok) expect(preBootResult.reason).toMatch(/predates broker boot/);
  });

  test("signing payload rejects newline smuggling", () => {
    expect(() => peerRequestSigningPayload({
      method: "GET",
      path: "/v1/x\ninjected: y",
      bodySha256Hex: "00",
      destinationKeyId: DEST,
      ts: 1,
      nonce: "n",
    })).toThrow(/newlines/);
  });

  test("query string is part of the signature", () => {
    const identity = freshIdentity();
    const headers = signPeerRequestHybrid(identity, {
      method: "GET",
      path: "/v1/messages?limit=10",
      destinationKeyId: DEST,
    });
    const result = verifyPeerRequest({
      method: "GET",
      path: "/v1/messages?limit=9999",
      headers: headerValues(headers),
      destinationKeyId: DEST,
      lookupPeer: lookupFor(identity),
      nonceClaim: new PeerNonceCache(),
      bootedAt: Date.now() - 60_000,
    });
    expect(result.ok).toBe(false);
  });

  test("hybrid ed25519+ml-dsa-65 requests verify and reject missing or forged PQ co-signatures", () => {
    const identity = freshIdentity();
    const pqPublicKey = identity.pqSigning!.publicKey;
    const headers = signPeerRequestHybrid(identity, {
      method: "POST",
      path: "/v1/mesh/messages",
      body: '{"hello":"pq"}',
      destinationKeyId: DEST,
    });
    expect(headers[PEER_AUTH_PQ_HEADERS.signatureAlgorithm]).toBe("ed25519+ml-dsa-65");
    expect(headers[PEER_AUTH_PQ_HEADERS.pqSignature]).toBeTruthy();

    const pqLookup: PeerAuthLookup = () => ({ publicKey: identity.publicKey, pqPublicKey, tier: "control" });
    const ok = verifyPeerRequest({
      method: "POST",
      path: "/v1/mesh/messages",
      body: '{"hello":"pq"}',
      headers: headerValues(headers),
      destinationKeyId: DEST,
      lookupPeer: pqLookup,
      nonceClaim: new PeerNonceCache(),
      bootedAt: Date.now() - 60_000,
      requirePostQuantum: true,
    });
    expect(ok).toEqual({
      ok: true,
      principal: { keyId: nodeKeyId(identity.publicKey), tier: "control", algorithm: "ed25519+ml-dsa-65" },
    });

    // Missing PQ signature fails when peer has enrolled ML-DSA-65 key
    const classicalHeaders = signPeerRequest(identity, {
      method: "POST",
      path: "/v1/mesh/messages",
      body: '{"hello":"pq"}',
      destinationKeyId: DEST,
    });
    const missingPq = verifyPeerRequest({
      method: "POST",
      path: "/v1/mesh/messages",
      body: '{"hello":"pq"}',
      headers: headerValues(classicalHeaders),
      destinationKeyId: DEST,
      lookupPeer: pqLookup,
      nonceClaim: new PeerNonceCache(),
      bootedAt: Date.now() - 60_000,
    });
    expect(missingPq.ok).toBe(false);
    if (!missingPq.ok) expect(missingPq.reason).toMatch(/^peer_not_post_quantum: .*Ed25519 only.*scout update/);

    // Tampered PQ signature fails even if Ed25519 signature is valid
    const badPq = verifyPeerRequest({
      method: "POST",
      path: "/v1/mesh/messages",
      body: '{"hello":"pq"}',
      headers: { ...headerValues(headers), pqSignature: Buffer.alloc(3309, 3).toString("base64") },
      destinationKeyId: DEST,
      lookupPeer: pqLookup,
      nonceClaim: new PeerNonceCache(),
      bootedAt: Date.now() - 60_000,
    });
    expect(badPq.ok).toBe(false);
    if (!badPq.ok) expect(badPq.reason).toMatch(/invalid post-quantum signature/);
  });

  describe("Scout 0.7.2 post-quantum policy", () => {
    const classicalRequest = (identity: NodeIdentity, lookup: PeerAuthLookup) => {
      const headers = signPeerRequest(identity, { method: "GET", path: "/v1/node", destinationKeyId: DEST });
      return verifyPeerRequest({
        method: "GET", path: "/v1/node", headers: headerValues(headers), destinationKeyId: DEST,
        lookupPeer: lookup, nonceClaim: new PeerNonceCache(), bootedAt: Date.now() - 60_000,
      });
    };

    test("an Ed25519-only request from a peer enrolled before 0.7.2 is refused with the upgrade", () => {
      const identity = freshIdentity();
      const result = classicalRequest(identity, () => ({ publicKey: identity.publicKey, tier: "control", label: "old-mac" }));
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.reason).toStartWith("peer_not_post_quantum: old-mac (");
        expect(result.reason).toContain("Scout 0.7.2 or newer: run `scout update` on that machine");
      }
    });

    test("a hybrid request from a peer whose ML-DSA-65 key is not on file yet names the gap", () => {
      const identity = freshIdentity();
      const headers = signPeerRequestHybrid(identity, { method: "GET", path: "/v1/node", destinationKeyId: DEST });
      const result = verifyPeerRequest({
        method: "GET", path: "/v1/node", headers: headerValues(headers), destinationKeyId: DEST,
        lookupPeer: () => ({ publicKey: identity.publicKey, tier: "control" }),
        nonceClaim: new PeerNonceCache(), bootedAt: Date.now() - 60_000,
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.reason).toStartWith("peer_pq_key_unknown:");
    });

    test("the emergency switch accepts Ed25519-only requests again", () => {
      const previous = process.env[ALLOW_CLASSICAL_CRYPTO_ENV];
      process.env[ALLOW_CLASSICAL_CRYPTO_ENV] = "1";
      try {
        resetPostQuantumState();
        const identity = freshIdentity();
        const result = classicalRequest(identity, () => ({ publicKey: identity.publicKey, tier: "observe" }));
        expect(result).toEqual({ ok: true, principal: { keyId: nodeKeyId(identity.publicKey), tier: "observe" } });
      } finally {
        if (previous === undefined) delete process.env[ALLOW_CLASSICAL_CRYPTO_ENV];
        else process.env[ALLOW_CLASSICAL_CRYPTO_ENV] = previous;
        resetPostQuantumState();
      }
    });
  });
});
