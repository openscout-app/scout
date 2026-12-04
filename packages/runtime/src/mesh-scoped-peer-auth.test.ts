import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { canonicalJson, nodeKeyId, type NodeIdentity } from "./node-identity.js";
import {
  PeerNonceCache, scopedPeerRequestSigningPayload, sha256Hex,
  signPeerRequest, signScopedPeerRequest, verifyPeerRequest, verifyScopedPeerRequest,
  type VerifyPeerRequestInput,
} from "./mesh-peer-auth.js";
import { ACCESS_PROTOCOL, signAccessArtifact, type AccessDelegation } from "./mesh-access.js";
import { testNodeIdentity } from "./test-helpers/pq-node-identity.js";

function identity(): NodeIdentity {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  return { version: 1, createdAt: 1, publicKey: publicKey.export({ format: "der", type: "spki" }).toString("base64"), privateKey: privateKey.export({ format: "der", type: "pkcs8" }).toString("base64") };
}
const now = 2_000_000;
function fixture(options: { classicalDevice?: boolean; bindPqKey?: boolean } = {}) {
  const person = identity(), device = testNodeIdentity({ classical: options.classicalDevice });
  const bindPqKey = (options.bindPqKey ?? true) && device.pqSigning;
  const delegation = signAccessArtifact<AccessDelegation>(person, {
    protocol: ACCESS_PROTOCOL, kind: "delegation", id: "delegation-1", networkId: nodeKeyId(person.publicKey),
    principalId: nodeKeyId(person.publicKey), devicePublicKey: device.publicKey,
    ...(bindPqKey ? { devicePqPublicKey: device.pqSigning!.publicKey } : {}), audience: "a".repeat(64),
    issuedAt: now - 1000, expiresAt: now + 1000, scope: { all: false, agentIds: ["agent:one"], projectIds: [] }, actions: ["discover"],
  });
  const request = { method: "POST", path: "/v1/access/rpc", body: JSON.stringify({ delegation, operation: "discover" }), destinationKeyId: delegation.audience, ts: now, nonce: "test-nonce" };
  const headers = (signed: Record<string, string>) => ({ peer: signed["x-openscout-peer"], ts: signed["x-openscout-ts"], nonce: signed["x-openscout-nonce"], signature: signed["x-openscout-signature"],
    pqSignature: signed["x-openscout-signature-pq"], signatureAlgorithm: signed["x-openscout-signature-alg"] });
  const input: VerifyPeerRequestInput & { delegation: AccessDelegation } = {
    ...request, delegation, headers: headers(signScopedPeerRequest(device, { ...request, delegation })),
    lookupPeer: (id) => id === nodeKeyId(device.publicKey)
      ? { publicKey: device.publicKey, ...(delegation.devicePqPublicKey ? { pqPublicKey: delegation.devicePqPublicKey } : {}), tier: "observe" }
      : undefined,
    nonceClaim: new PeerNonceCache(), now, bootedAt: now - 10_000,
  };
  return { person, device, delegation, request, headers, input };
}

describe("scoped request signature v2", () => {
  test("canonical payload explicitly binds scoped domain, network, principal and exact delegation", () => {
    const f = fixture();
    const hash = sha256Hex(canonicalJson(f.delegation));
    expect(scopedPeerRequestSigningPayload({ ...f.request, bodySha256Hex: sha256Hex(f.request.body), networkId: f.delegation.networkId, principalId: f.delegation.principalId, delegationHash: hash }).split("\n")).toEqual([
      "v2-scoped", "POST", "/v1/access/rpc", sha256Hex(f.request.body), f.delegation.audience, String(now), "test-nonce", f.delegation.networkId, f.delegation.principalId, hash,
    ]);
    expect(verifyScopedPeerRequest(f.input).ok).toBe(true);
    expect(verifyScopedPeerRequest(f.input)).toEqual({ ok: false, reason: "nonce replay" });
  });
  test("v1 and scoped v2 signatures cannot cross authentication domains", () => {
    const f = fixture();
    expect(verifyScopedPeerRequest({ ...f.input, headers: f.headers(signPeerRequest(f.device, f.request)) })).toEqual({ ok: false, reason: "invalid signature" });
    expect(verifyPeerRequest(f.input)).toEqual({ ok: false, reason: "invalid signature" });
    expect(verifyScopedPeerRequest(f.input).ok).toBe(true);
  });
  test("delegation substitution, network/principal, audience, body, method, and path tampering fail", () => {
    const f = fixture();
    const variants = [
      { delegation: { ...f.delegation, id: "another-certificate" } },
      { delegation: { ...f.delegation, networkId: "b".repeat(64) } },
      { delegation: { ...f.delegation, principalId: "b".repeat(64) } },
      { delegation: { ...f.delegation, signature: "changed" } },
      { destinationKeyId: "b".repeat(64) }, { body: f.request.body + " " }, { method: "GET" }, { path: "/v1/access/admin" },
    ];
    for (const variant of variants) expect(verifyScopedPeerRequest({ ...f.input, ...variant })).toEqual({ ok: false, reason: "invalid signature" });
    expect(verifyScopedPeerRequest(f.input).ok).toBe(true);
  });
  test("timestamp bounds, boot cutoff, missing headers and malformed context fail without claiming a nonce", () => {
    const f = fixture();
    let claims = 0;
    const input = { ...f.input, nonceClaim: { claim: () => { claims++; return true; } } };
    expect(verifyScopedPeerRequest({ ...input, now: now + 400_000 }).ok).toBe(false);
    expect(verifyScopedPeerRequest({ ...input, bootedAt: now + 20_000 }).ok).toBe(false);
    expect(verifyScopedPeerRequest({ ...input, headers: {} }).ok).toBe(false);
    expect(verifyScopedPeerRequest({ ...input, delegation: { ...f.delegation, networkId: "bad\ncontext" } })).toEqual({ ok: false, reason: "malformed signing components" });
    expect(claims).toBe(0);
  });
  test("Scout 0.7.2: a scoped device signs hybrid, verified against the ML-DSA-65 key its delegation binds", () => {
    const f = fixture();
    expect(f.input.headers.signatureAlgorithm).toBe("ed25519+ml-dsa-65");
    expect(verifyScopedPeerRequest(f.input)).toMatchObject({ ok: true, principal: { algorithm: "ed25519+ml-dsa-65" } });
    const forged = fixture();
    const other = testNodeIdentity();
    const swapped = { ...forged.input, lookupPeer: () => ({ publicKey: forged.device.publicKey, pqPublicKey: other.pqSigning!.publicKey, tier: "observe" as const }) };
    expect(verifyScopedPeerRequest(swapped)).toEqual({ ok: false, reason: "invalid post-quantum signature" });
  });
  test("an Ed25519-only device is refused with the upgrade path, unless the emergency switch is on", () => {
    const f = fixture({ classicalDevice: true });
    const refused = verifyScopedPeerRequest(f.input);
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.reason).toStartWith("peer_not_post_quantum: scoped device ");
    expect(!refused.ok && refused.reason).toContain("scout mesh access device create");
    const previous = process.env.OPENSCOUT_ALLOW_CLASSICAL_CRYPTO;
    process.env.OPENSCOUT_ALLOW_CLASSICAL_CRYPTO = "1";
    try {
      expect(verifyScopedPeerRequest(fixture({ classicalDevice: true }).input).ok).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.OPENSCOUT_ALLOW_CLASSICAL_CRYPTO;
      else process.env.OPENSCOUT_ALLOW_CLASSICAL_CRYPTO = previous;
    }
  });
  test("a delegation that does not bind the device's ML-DSA-65 key is refused", () => {
    const f = fixture({ bindPqKey: false });
    const refused = verifyScopedPeerRequest(f.input);
    expect(!refused.ok && refused.reason).toStartWith("peer_pq_key_unknown: ");
    expect(!refused.ok && refused.reason).toContain("its delegation carries no devicePqPublicKey");
  });
});
