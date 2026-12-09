import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CANONICAL_MCP_AUDIENCE,
  intersectScopes,
  isValidWorkloadId,
  parseScopeList,
  verifyWorkloadGrantWithJwks,
} from "@openscout/protocol";

import { grantSatisfiesRouteTier, meshRouteTierFor } from "./mesh-route-matrix.js";
import {
  WorkloadGrantReplayCache,
  createWorkloadSigningJwksReader,
  generateWorkloadId,
  issueWorkloadAuthorizationGrant,
  loadOrCreateWorkloadSigningKeySet,
  resolveWorkloadSigningKeyPath,
  rotateWorkloadSigningKeySet,
  verifyWorkloadAuthorizationGrant,
  workloadIssuerMetadata,
  workloadSigningJwks,
} from "./workload-grant.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "openscout-wag-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("runtime workload-grant issuer and verifier", () => {
  test("generates opaque immutable wl_ workload IDs", () => {
    const a = generateWorkloadId();
    const b = generateWorkloadId();
    expect(isValidWorkloadId(a)).toBe(true);
    expect(isValidWorkloadId(b)).toBe(true);
    expect(a).not.toBe(b);
  });

  test("persists ES256 key set with 0600 permissions, mints oauth-wag+jwt, and verifies via JWKS", async () => {
    const dir = makeTempDir();
    const keySet = loadOrCreateWorkloadSigningKeySet({ directory: dir, now: 1_700_000_000_000 });
    const reloaded = loadOrCreateWorkloadSigningKeySet({ directory: dir });
    expect(reloaded.active.kid).toBe(keySet.active.kid);

    const filePath = resolveWorkloadSigningKeyPath({ directory: dir });
    const mode = statSync(filePath).mode & 0o777;
    expect(mode).toBe(0o600);

    const jwks = workloadSigningJwks(keySet);
    expect(jwks.keys).toHaveLength(1);
    expect("d" in (jwks.keys[0] as Record<string, unknown>)).toBe(false);

    const nowSeconds = 1_785_271_700;
    const subject = generateWorkloadId();
    const issuer = "https://id.openscout.app/m/demo";
    const issued = issueWorkloadAuthorizationGrant({
      keySet,
      issuer,
      subject,
      audience: CANONICAL_MCP_AUDIENCE,
      scope: ["mcp:core", "extra:scope"],
      nickname: "builder",
      nowSeconds,
    });

    const verified = await verifyWorkloadGrantWithJwks(issued.assertion, jwks, {
      expectedIssuer: issuer,
      expectedAudience: CANONICAL_MCP_AUDIENCE,
      nowSeconds: nowSeconds + 20,
    });
    expect(verified.claims.sub).toBe(subject);
    expect(verified.claims.nickname).toBe("builder");
    expect(intersectScopes(parseScopeList(verified.claims.scope), ["mcp:core"])).toEqual(["mcp:core"]);
  });

  test("rejects explicitly empty scope and oversized assertions at issuance", () => {
    const dir = makeTempDir();
    const keySet = loadOrCreateWorkloadSigningKeySet({ directory: dir });
    const issuer = "https://id.openscout.app/m/demo";

    for (const emptyScope of ["", "   ", [] as string[], ["  "]]) {
      expect(() => issueWorkloadAuthorizationGrant({
        keySet,
        issuer,
        subject: generateWorkloadId(),
        audience: CANONICAL_MCP_AUDIENCE,
        scope: emptyScope,
      })).toThrow(/empty scope/);
    }

    // Large combined scope + roles exceeding 8192-byte wire limit fails at issuance.
    const manyRoles = Array.from({ length: 32 }, (_, i) => `${"r".repeat(120)}-${i}`);
    const bigScope = Array.from({ length: 24 }, (_, i) => `s${"x".repeat(80)}${i}`).join(" ");
    expect(() => issueWorkloadAuthorizationGrant({
      keySet,
      issuer,
      subject: generateWorkloadId(),
      audience: CANONICAL_MCP_AUDIENCE,
      scope: bigScope,
      roles: manyRoles,
      nickname: "n".repeat(250),
    })).toThrow(/exceeds 8192 bytes/);
  });

  test("strips extra fields from JWKS, rejects unsafe file modes, and rejects mismatched public/private keys", () => {
    const dir = makeTempDir();
    const keySet = loadOrCreateWorkloadSigningKeySet({ directory: dir });
    const poisoned = {
      ...keySet,
      active: {
        ...keySet.active,
        publicJwk: { ...keySet.active.publicJwk, d: "LEAKED" } as never,
      },
    };
    const sanitized = workloadSigningJwks(poisoned);
    expect(Object.keys(sanitized.keys[0]!).sort()).toEqual(["alg", "crv", "kid", "kty", "use", "x", "y"]);

    // Unsafe file permissions must be refused on load.
    const filePath = resolveWorkloadSigningKeyPath({ directory: dir });
    chmodSync(filePath, 0o644);
    expect(() => loadOrCreateWorkloadSigningKeySet({ directory: dir })).toThrow(/unsafe permissions/);
    chmodSync(filePath, 0o600);

    // Mismatched public/private key material must be refused on load.
    const raw = JSON.parse(readFileSync(filePath, "utf8"));
    const other = loadOrCreateWorkloadSigningKeySet({ directory: makeTempDir() });
    raw.active.publicJwk.x = other.active.publicJwk.x;
    raw.active.publicJwk.y = other.active.publicJwk.y;
    writeFileSync(filePath, JSON.stringify(raw), { mode: 0o600 });
    expect(() => loadOrCreateWorkloadSigningKeySet({ directory: dir })).toThrow(/Corrupt or mismatched/);
  });

  test("key rotation updates live JWKS reader without restart and keeps both active and previous keys verifiable", async () => {
    const dir = makeTempDir();
    const readJwks = createWorkloadSigningJwksReader({ directory: dir, now: 1_700_000_000_000 });
    const initial = loadOrCreateWorkloadSigningKeySet({ directory: dir });
    expect(readJwks().keys.map((k) => k.kid)).toEqual([initial.active.kid]);

    const issuer = "https://id.openscout.app/m/demo";
    const nowSeconds = 1_785_271_700;
    const beforeRotation = issueWorkloadAuthorizationGrant({
      keySet: initial,
      issuer,
      subject: generateWorkloadId(),
      audience: CANONICAL_MCP_AUDIENCE,
      nowSeconds,
    });

    const rotated = rotateWorkloadSigningKeySet({ directory: dir, now: 1_700_000_060_000 });
    const liveJwks = readJwks();
    expect(liveJwks.keys.map((k) => k.kid)).toEqual([rotated.active.kid, initial.active.kid]);

    const afterRotation = issueWorkloadAuthorizationGrant({
      keySet: rotated,
      issuer,
      subject: generateWorkloadId(),
      audience: CANONICAL_MCP_AUDIENCE,
      nowSeconds,
    });

    const verifiedOld = await verifyWorkloadGrantWithJwks(beforeRotation.assertion, liveJwks, {
      expectedIssuer: issuer,
      expectedAudience: CANONICAL_MCP_AUDIENCE,
      nowSeconds: nowSeconds + 10,
    });
    const verifiedNew = await verifyWorkloadGrantWithJwks(afterRotation.assertion, liveJwks, {
      expectedIssuer: issuer,
      expectedAudience: CANONICAL_MCP_AUDIENCE,
      nowSeconds: nowSeconds + 10,
    });
    expect(verifiedOld.header.kid).toBe(initial.active.kid);
    expect(verifiedNew.header.kid).toBe(rotated.active.kid);

    // Loosening file permissions or removing the key file must fail discovery closed (not keep serving cached keys).
    const filePath = resolveWorkloadSigningKeyPath({ directory: dir });
    chmodSync(filePath, 0o644);
    expect(() => readJwks()).toThrow(/unsafe permissions/);
    chmodSync(filePath, 0o600);
    expect(readJwks().keys).toHaveLength(2);
    rmSync(filePath);
    expect(() => readJwks()).toThrow();
  });

  test("enforces single-use jti replay protection, refuses eviction on capacity exhaustion, and checks revocation", async () => {
    const dir = makeTempDir();
    const keySet = loadOrCreateWorkloadSigningKeySet({ directory: dir });
    const jwks = workloadSigningJwks(keySet);
    const replayGuard = new WorkloadGrantReplayCache(1);
    const issuer = "http://127.0.0.1:43110";
    const subject = generateWorkloadId();
    const nowSeconds = 1_785_271_700;

    const firstAssertion = issueWorkloadAuthorizationGrant({
      keySet,
      issuer,
      subject,
      audience: "http://127.0.0.1:43200",
      nowSeconds,
      allowLoopbackHttp: true,
    });

    const first = await verifyWorkloadAuthorizationGrant(firstAssertion.assertion, {
      jwks,
      expectedIssuer: issuer,
      expectedAudience: "http://127.0.0.1:43200",
      replayGuard,
      nowSeconds: nowSeconds + 5,
      allowLoopbackHttp: true,
    });
    expect(first.claims.sub).toBe(subject);

    // Replaying the exact same assertion fails closed.
    await expect(
      verifyWorkloadAuthorizationGrant(firstAssertion.assertion, {
        jwks,
        expectedIssuer: issuer,
        expectedAudience: "http://127.0.0.1:43200",
        replayGuard,
        nowSeconds: nowSeconds + 6,
        allowLoopbackHttp: true,
      }),
    ).rejects.toMatchObject({ code: "workload_grant_replayed" });

    // A second distinct assertion while the cache (capacity 1) holds a live entry
    // must be rejected rather than evicting the live entry.
    const secondAssertion = issueWorkloadAuthorizationGrant({
      keySet,
      issuer,
      subject: generateWorkloadId(),
      audience: "http://127.0.0.1:43200",
      nowSeconds: nowSeconds + 7,
      allowLoopbackHttp: true,
    });
    await expect(
      verifyWorkloadAuthorizationGrant(secondAssertion.assertion, {
        jwks,
        expectedIssuer: issuer,
        expectedAudience: "http://127.0.0.1:43200",
        replayGuard,
        nowSeconds: nowSeconds + 8,
        allowLoopbackHttp: true,
      }),
    ).rejects.toMatchObject({ code: "workload_grant_replayed" });

    // After the first entry expires, pruning frees capacity and revocation still blocks revoked subjects.
    const thirdAssertion = issueWorkloadAuthorizationGrant({
      keySet,
      issuer,
      subject,
      audience: "http://127.0.0.1:43200",
      nowSeconds: nowSeconds + 130,
      allowLoopbackHttp: true,
    });
    await expect(
      verifyWorkloadAuthorizationGrant(thirdAssertion.assertion, {
        jwks,
        expectedIssuer: issuer,
        expectedAudience: "http://127.0.0.1:43200",
        replayGuard,
        isRevoked: (_iss, sub) => sub === subject,
        nowSeconds: nowSeconds + 135,
        allowLoopbackHttp: true,
      }),
    ).rejects.toMatchObject({ code: "workload_grant_revoked" });
  });

  test("validates issuer metadata verbatim and keeps discovery routes local-only in mesh route matrix", () => {
    expect(workloadIssuerMetadata("https://id.openscout.app/m/demo")).toEqual({
      issuer: "https://id.openscout.app/m/demo",
      jwks_uri: "https://id.openscout.app/m/demo/.well-known/jwks.json",
      workload_grant_signing_alg_values_supported: ["ES256"],
    });
    expect(() => workloadIssuerMetadata("https://id.openscout.app/m/demo/")).toThrow(/trailing slash/);

    expect(meshRouteTierFor("GET", "/.well-known/jwks.json")).toBe("local");
    expect(meshRouteTierFor("GET", "/.well-known/oauth-authorization-server")).toBe("local");
    expect(grantSatisfiesRouteTier("observe", "local")).toBe(false);
    expect(grantSatisfiesRouteTier("control", "local")).toBe(false);
  });
});
