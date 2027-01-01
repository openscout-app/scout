import { required } from "../tests/required.js";
import { describe, expect, test } from "bun:test";

import { can, evaluatePrincipalAccess, parsePolicyPrincipal, parsePrincipalPolicy, parsePrincipalSelector } from "./access-evaluator.js";
import { bytesToBase64Url } from "./turn-credentials.js";
import {
  CANONICAL_MCP_AUDIENCE,
  WORKLOAD_GRANT_JWT_TYPE,
  WorkloadGrantError,
  decodeWorkloadGrant,
  encodeWorkloadGrantSigningInput,
  intersectScopes,
  isValidJwksUri,
  isValidWorkloadId,
  isValidWorkloadIssuerUrl,
  parseScopeList,
  verifyWorkloadGrantWithJwks,
  workloadGrantActorId,
  workloadGrantPrincipalAgent,
  type WorkloadGrantClaims,
  type WorkloadGrantHeader,
  type WorkloadGrantJwks,
} from "./workload-grant.js";

async function signEs256Raw(
  headerObj: Record<string, unknown>,
  claimsObj: Record<string, unknown>,
  kid = "key-2026-12",
): Promise<{ token: string; jwks: WorkloadGrantJwks }> {
  const keyPair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign", "verify"],
  );
  const pubJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  const enc = new TextEncoder();
  const signingInput = `${bytesToBase64Url(enc.encode(JSON.stringify(headerObj)))}.${bytesToBase64Url(enc.encode(JSON.stringify(claimsObj)))}`;
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      { name: "ECDSA", hash: "SHA-256" },
      keyPair.privateKey,
      enc.encode(signingInput),
    ),
  );
  return {
    token: `${signingInput}.${bytesToBase64Url(signature)}`,
    jwks: {
      keys: [{
        kty: "EC",
        crv: "P-256",
        x: required(pubJwk.x),
        y: required(pubJwk.y),
        kid,
        use: "sig",
        alg: "ES256",
      }],
    },
  };
}

async function signEs256Grant(
  header: WorkloadGrantHeader,
  claims: WorkloadGrantClaims,
  options?: { allowLoopbackHttp?: boolean },
): Promise<{ token: string; jwks: WorkloadGrantJwks }> {
  encodeWorkloadGrantSigningInput(header, claims, options);
  return signEs256Raw(header, claims, header.kid);
}

async function signEdDsaGrant(
  header: WorkloadGrantHeader,
  claims: WorkloadGrantClaims,
): Promise<{ token: string; jwks: WorkloadGrantJwks }> {
  const keyPair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const pubJwk = await crypto.subtle.exportKey("jwk", keyPair.publicKey);
  const signingInput = encodeWorkloadGrantSigningInput(header, claims);
  const signature = new Uint8Array(
    await crypto.subtle.sign("Ed25519", keyPair.privateKey, new TextEncoder().encode(signingInput)),
  );
  return {
    token: `${signingInput}.${bytesToBase64Url(signature)}`,
    jwks: {
      keys: [{
        kty: "OKP",
        crv: "Ed25519",
        x: required(pubJwk.x),
        kid: header.kid,
        use: "sig",
        alg: "EdDSA",
      }],
    },
  };
}

describe("workload-grant protocol contract", () => {
  const now = 1_785_271_700;
  const baseClaims: WorkloadGrantClaims = {
    iss: "https://id.openscout.app/m/demo-mesh",
    sub: "wl_01jfd9k2m7n8q3r4s5t6v7w8x9",
    aud: CANONICAL_MCP_AUDIENCE,
    iat: now,
    exp: now + 120,
    jti: "7d0f5a2b-93c8-4f0e-9c33-1b6a0e6d5f10",
    scope: "mcp:core",
    nickname: "builder",
    roles: ["engineering"],
  };

  test("verifies a valid ES256 oauth-wag+jwt offline via JWKS", async () => {
    const header: WorkloadGrantHeader = { typ: WORKLOAD_GRANT_JWT_TYPE, alg: "ES256", kid: "key-2026-12" };
    const { token, jwks } = await signEs256Grant(header, baseClaims);

    const verified = await verifyWorkloadGrantWithJwks(token, jwks, {
      expectedIssuer: baseClaims.iss,
      expectedAudience: CANONICAL_MCP_AUDIENCE,
      nowSeconds: now + 30,
    });
    expect(verified.header).toEqual(header);
    expect(verified.claims).toEqual(baseClaims);
  });

  test("verifies an RFC 7519 aud array containing the expected audience and rejects empty/invalid/non-matching arrays", async () => {
    const header: WorkloadGrantHeader = { typ: WORKLOAD_GRANT_JWT_TYPE, alg: "ES256", kid: "key-2026-12" };
    const arrayClaims: WorkloadGrantClaims = {
      ...baseClaims,
      aud: [CANONICAL_MCP_AUDIENCE, "https://other.example.com"],
    };
    const { token, jwks } = await signEs256Grant(header, arrayClaims);
    const verified = await verifyWorkloadGrantWithJwks(token, jwks, {
      expectedIssuer: baseClaims.iss,
      expectedAudience: CANONICAL_MCP_AUDIENCE,
      nowSeconds: now + 30,
    });
    expect(verified.claims.aud).toEqual([CANONICAL_MCP_AUDIENCE, "https://other.example.com"]);

    await expect(verifyWorkloadGrantWithJwks(token, jwks, {
      expectedIssuer: baseClaims.iss,
      expectedAudience: "https://wrong.example.com",
      nowSeconds: now + 30,
    })).rejects.toThrow(/audience/iu);

    const emptyAud = await signEs256Raw(header, { ...baseClaims, aud: [] });
    await expect(verifyWorkloadGrantWithJwks(emptyAud.token, emptyAud.jwks, {
      expectedIssuer: baseClaims.iss,
      expectedAudience: CANONICAL_MCP_AUDIENCE,
      nowSeconds: now + 30,
    })).rejects.toThrow(/invalid aud/iu);

    const badEntry = await signEs256Raw(header, { ...baseClaims, aud: [CANONICAL_MCP_AUDIENCE, "http://insecure.example.com"] });
    await expect(verifyWorkloadGrantWithJwks(badEntry.token, badEntry.jwks, {
      expectedIssuer: baseClaims.iss,
      expectedAudience: CANONICAL_MCP_AUDIENCE,
      nowSeconds: now + 30,
    })).rejects.toThrow(/invalid aud/iu);
  });

  test("verifies a valid EdDSA oauth-wag+jwt offline via JWKS", async () => {
    const header: WorkloadGrantHeader = { typ: WORKLOAD_GRANT_JWT_TYPE, alg: "EdDSA", kid: "ed-2026-12" };
    const { token, jwks } = await signEdDsaGrant(header, baseClaims);

    const verified = await verifyWorkloadGrantWithJwks(token, jwks, {
      expectedIssuer: baseClaims.iss,
      expectedAudience: CANONICAL_MCP_AUDIENCE,
      nowSeconds: now + 10,
    });
    expect(verified.claims.sub).toBe(baseClaims.sub);

    // A JWK whose key_ops excludes "verify" must not be used for verification.
    const noVerifyJwks: WorkloadGrantJwks = {
      keys: [{ ...jwks.keys[0], key_ops: ["sign"] }],
    };
    await expect(
      verifyWorkloadGrantWithJwks(token, noVerifyJwks, {
        expectedIssuer: baseClaims.iss,
        expectedAudience: CANONICAL_MCP_AUDIENCE,
        nowSeconds: now + 10,
      }),
    ).rejects.toMatchObject({ code: "unknown_key" });
  });

  test("rejects signed unsupported JOSE crit extensions and enforces optional nbf claim", async () => {
    const critSigned = await signEs256Raw(
      { typ: WORKLOAD_GRANT_JWT_TYPE, alg: "ES256", kid: "key-2026-12", crit: ["exp"] },
      baseClaims,
    );
    await expect(
      verifyWorkloadGrantWithJwks(critSigned.token, critSigned.jwks, {
        expectedIssuer: baseClaims.iss,
        expectedAudience: CANONICAL_MCP_AUDIENCE,
        nowSeconds: now + 10,
      }),
    ).rejects.toMatchObject({ code: "malformed_workload_grant" });

    const futureNbfClaims: WorkloadGrantClaims = { ...baseClaims, nbf: now + 60 };
    const nbfSigned = await signEs256Grant(
      { typ: WORKLOAD_GRANT_JWT_TYPE, alg: "ES256", kid: "key-2026-12" },
      futureNbfClaims,
    );
    // At now + 10 (more than 30s before nbf), verification must fail.
    await expect(
      verifyWorkloadGrantWithJwks(nbfSigned.token, nbfSigned.jwks, {
        expectedIssuer: baseClaims.iss,
        expectedAudience: CANONICAL_MCP_AUDIENCE,
        nowSeconds: now + 10,
      }),
    ).rejects.toMatchObject({ code: "workload_grant_expired" });

    // Once time reaches nbf, verification succeeds.
    const verified = await verifyWorkloadGrantWithJwks(nbfSigned.token, nbfSigned.jwks, {
      expectedIssuer: baseClaims.iss,
      expectedAudience: CANONICAL_MCP_AUDIENCE,
      nowSeconds: now + 65,
    });
    expect(verified.claims.nbf).toBe(now + 60);
  });

  test("fails closed on wrong audience, wrong issuer, tampered payload, expiry, and lifetime > 300s", async () => {
    const header: WorkloadGrantHeader = { typ: WORKLOAD_GRANT_JWT_TYPE, alg: "ES256", kid: "key-1" };
    const { token, jwks } = await signEs256Grant(header, baseClaims);

    await expect(
      verifyWorkloadGrantWithJwks(token, jwks, {
        expectedIssuer: baseClaims.iss,
        expectedAudience: "https://mcp.oscout.net",
        nowSeconds: now + 10,
      }),
    ).rejects.toMatchObject({ code: "invalid_audience" });

    await expect(
      verifyWorkloadGrantWithJwks(token, jwks, {
        expectedIssuer: "https://other.example",
        expectedAudience: CANONICAL_MCP_AUDIENCE,
        nowSeconds: now + 10,
      }),
    ).rejects.toMatchObject({ code: "invalid_issuer" });

    await expect(
      verifyWorkloadGrantWithJwks(token, jwks, {
        expectedIssuer: baseClaims.iss,
        expectedAudience: CANONICAL_MCP_AUDIENCE,
        nowSeconds: now + 120,
      }),
    ).rejects.toMatchObject({ code: "workload_grant_expired" });

    const parts = token.split(".");
    const tamperedClaims = { ...baseClaims, sub: "wl_99999999999999999999999999" };
    const tampered = `${parts[0]}.${bytesToBase64Url(new TextEncoder().encode(JSON.stringify(tamperedClaims)))}.${parts[2]}`;
    await expect(
      verifyWorkloadGrantWithJwks(tampered, jwks, {
        expectedIssuer: baseClaims.iss,
        expectedAudience: CANONICAL_MCP_AUDIENCE,
        nowSeconds: now + 10,
      }),
    ).rejects.toMatchObject({ code: "workload_grant_signature" });

    const longClaims = { ...baseClaims, exp: now + 301 };
    const rawLong = `${bytesToBase64Url(new TextEncoder().encode(JSON.stringify(header)))}.${bytesToBase64Url(new TextEncoder().encode(JSON.stringify(longClaims)))}.${parts[2]}`;
    expect(() => decodeWorkloadGrant(rawLong)).toThrow(WorkloadGrantError);
    try {
      decodeWorkloadGrant(rawLong);
    } catch (error) {
      expect((error as WorkloadGrantError).code).toBe("workload_grant_lifetime");
    }
  });

  test("rejects wrong typ, unsupported algorithms, and unpaired Unicode surrogates", async () => {
    const badTyp = `${bytesToBase64Url(new TextEncoder().encode(JSON.stringify({ typ: "JWT", alg: "ES256", kid: "k1" })))}.${bytesToBase64Url(new TextEncoder().encode(JSON.stringify(baseClaims)))}.${bytesToBase64Url(new Uint8Array(64))}`;
    expect(() => decodeWorkloadGrant(badTyp)).toThrow(/oauth-wag\+jwt/);

    const badAlg = `${bytesToBase64Url(new TextEncoder().encode(JSON.stringify({ typ: WORKLOAD_GRANT_JWT_TYPE, alg: "HS256", kid: "k1" })))}.${bytesToBase64Url(new TextEncoder().encode(JSON.stringify(baseClaims)))}.${bytesToBase64Url(new Uint8Array(64))}`;
    try {
      decodeWorkloadGrant(badAlg);
      throw new Error("expected failure");
    } catch (error) {
      expect((error as WorkloadGrantError).code).toBe("unsupported_algorithm");
    }

    await expect(workloadGrantActorId("https://issuer.example", "bad-\uD800-sub")).rejects.toMatchObject({
      code: "malformed_workload_grant",
    });
  });

  test("validates workload IDs, canonical issuer URLs, JWKS SSRF boundaries including IPv4-mapped IPv6, and scope intersection", () => {
    expect(isValidWorkloadId("wl_01jfd9k2m7n8q3r4s5t6v7w8x9")).toBe(true);
    expect(isValidWorkloadId("builder")).toBe(false);
    expect(isValidWorkloadId("wl_short")).toBe(false);

    expect(isValidWorkloadIssuerUrl("https://id.openscout.app/m/abc")).toBe(true);
    expect(isValidWorkloadIssuerUrl("https://id.openscout.app/m/abc/")).toBe(false);
    expect(isValidWorkloadIssuerUrl("https://id.openscout.app/m/abc?")).toBe(false);
    expect(isValidWorkloadIssuerUrl("https://id.openscout.app/m/abc#")).toBe(false);
    expect(isValidWorkloadIssuerUrl("http://127.0.0.1:43110")).toBe(false);
    expect(isValidWorkloadIssuerUrl("http://127.0.0.1:43110", { allowLoopbackHttp: true })).toBe(true);
    expect(isValidWorkloadIssuerUrl("https://id.openscout.app/m/abc?x=1")).toBe(false);

    expect(isValidJwksUri("https://id.openscout.app/.well-known/jwks.json")).toBe(true);
    expect(isValidJwksUri("https://127.0.0.1/.well-known/jwks.json")).toBe(false);
    expect(isValidJwksUri("https://localhost./.well-known/jwks.json")).toBe(false);
    expect(isValidJwksUri("https://service.local./jwks.json")).toBe(false);
    expect(isValidJwksUri("https://service.internal./jwks.json")).toBe(false);
    expect(isValidJwksUri("https://169.254.169.254/latest/meta-data")).toBe(false);
    expect(isValidJwksUri("https://10.0.0.5/jwks.json")).toBe(false);
    expect(isValidJwksUri("https://192.168.1.10/jwks.json")).toBe(false);
    expect(isValidJwksUri("https://service.internal/jwks.json")).toBe(false);
    // Canonical IPv4-mapped IPv6 forms must be rejected.
    expect(isValidJwksUri("https://[::ffff:7f00:1]/jwks.json")).toBe(false);
    expect(isValidJwksUri("https://[::ffff:127.0.0.1]/jwks.json")).toBe(false);
    expect(isValidJwksUri("https://[::ffff:a9fe:a9fe]/latest/meta-data")).toBe(false);
    expect(isValidJwksUri("https://[0:0:0:0:0:ffff:a00:5]/jwks.json")).toBe(false);
    // allowLoopbackHttp exempts loopback ONLY, never RFC 1918 / link-local HTTPS.
    expect(isValidJwksUri("http://127.0.0.1:43110/.well-known/jwks.json", { allowLoopbackHttp: true })).toBe(true);
    expect(isValidJwksUri("https://10.0.0.5/jwks.json", { allowLoopbackHttp: true })).toBe(false);
    expect(isValidJwksUri("https://169.254.169.254/latest/meta-data", { allowLoopbackHttp: true })).toBe(false);

    expect(parseScopeList("mcp:core read:messages mcp:core")).toEqual(["mcp:core", "read:messages"]);
    expect(intersectScopes(["mcp:core", "admin"], ["mcp:core"])).toEqual(["mcp:core"]);
    expect(intersectScopes(undefined, ["mcp:core"])).toEqual(["mcp:core"]);
    expect(intersectScopes([], ["mcp:core"])).toEqual([]);
  });

  test("derives 128-bit actor IDs, preserves grant autonomy, rejects nickname selectors, and requires issuer/id with subject", async () => {
    const idA = await workloadGrantActorId("https://issuer-a.example", "agent/1");
    const idB = await workloadGrantActorId("https://issuer-b.example", "agent/1");
    expect(idA).toMatch(/^wag\.[0-9a-f]{32}$/);
    expect(idA).not.toBe(idB);

    const principal = parsePolicyPrincipal({
      kind: "workload_grant",
      id: "issuer-1",
      issuer: "https://issuer-a.example",
      subject: "agent/1",
      ownerKey: "user:operator",
      node: "default",
      agentId: idA,
    });
    expect(principal.kind).toBe("workload_grant");
    if (principal.kind !== "workload_grant") throw new Error("expected workload_grant");

    // Nickname is display-only and must never enter authorization selectors.
    expect(() => parsePrincipalSelector({ kind: "workload_grant", nickname: "builder" })).toThrow();
    // Subject alone is ambiguous across issuers; require issuer or id.
    expect(() => parsePrincipalSelector({ kind: "workload_grant", subject: "agent/1" })).toThrow();

    const owner = { kind: "person" as const, id: "operator", hostRole: "member" as const };
    const doc = { kind: "content" as const, id: "doc-1", roles: { operator: "viewer" as const } };

    // Turn-only grants (autonomous absent or false) must fail closed without a turn.
    const turnOnlyAbsent = workloadGrantPrincipalAgent(principal, owner, { actions: ["read"] });
    expect(can(turnOnlyAbsent, "read", doc, null)).toEqual({ effect: "never", reason: "turn_required" });

    const turnOnlyFalse = workloadGrantPrincipalAgent(principal, owner, { actions: ["read"], autonomous: false });
    expect(can(turnOnlyFalse, "read", doc, null)).toEqual({ effect: "never", reason: "turn_required" });

    // Explicit autonomous grant works and remains capped by owner.
    const autonomousAgent = workloadGrantPrincipalAgent(principal, owner, { actions: ["read", "write"], autonomous: true });
    expect(can(autonomousAgent, "read", doc, null)).toEqual({ effect: "allow" });
    expect(can(autonomousAgent, "write", doc, null)).toEqual({ effect: "never", reason: "owner_lacks_permission" });
    expect(can(autonomousAgent, "manage", doc, null)).toEqual({ effect: "never", reason: "not_granted" });

    // Principal policy selector can scope down a single (issuer, subject).
    const denySubjectPolicy = parsePrincipalPolicy({
      selector: { kind: "workload_grant", issuer: "https://issuer-a.example", subject: "agent/1" },
      rules: [{ effect: "deny", actions: ["read"] }],
    });
    expect(evaluatePrincipalAccess([denySubjectPolicy], principal, { action: "read" })).toBe("deny");
    expect(
      can(autonomousAgent, "read", doc, null, { principalPolicy: { principal, policies: [denySubjectPolicy] } }),
    ).toEqual({ effect: "never", reason: "principal_policy_denied" });
  });
});
