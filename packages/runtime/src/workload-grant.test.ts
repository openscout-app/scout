import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  CANONICAL_MCP_AUDIENCE,
  isValidWorkloadId,
  verifyWorkloadGrantWithJwks,
} from "@openscout/protocol";

import {
  WorkloadGrantReplayCache,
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
      scope: ["mcp:core"],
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
    expect(verified.claims.scope).toBe("mcp:core");
  });

  test("key rotation keeps both active and previous keys verifiable by kid", async () => {
    const dir = makeTempDir();
    const initial = loadOrCreateWorkloadSigningKeySet({ directory: dir, now: 1_700_000_000_000 });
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
    expect(rotated.active.kid).not.toBe(initial.active.kid);
    expect(rotated.previous).toHaveLength(1);
    expect(rotated.previous[0]?.kid).toBe(initial.active.kid);

    const afterRotation = issueWorkloadAuthorizationGrant({
      keySet: rotated,
      issuer,
      subject: generateWorkloadId(),
      audience: CANONICAL_MCP_AUDIENCE,
      nowSeconds,
    });

    const jwks = workloadSigningJwks(rotated);
    expect(jwks.keys).toHaveLength(2);

    const verifiedOld = await verifyWorkloadGrantWithJwks(beforeRotation.assertion, jwks, {
      expectedIssuer: issuer,
      expectedAudience: CANONICAL_MCP_AUDIENCE,
      nowSeconds: nowSeconds + 10,
    });
    const verifiedNew = await verifyWorkloadGrantWithJwks(afterRotation.assertion, jwks, {
      expectedIssuer: issuer,
      expectedAudience: CANONICAL_MCP_AUDIENCE,
      nowSeconds: nowSeconds + 10,
    });
    expect(verifiedOld.header.kid).toBe(initial.active.kid);
    expect(verifiedNew.header.kid).toBe(rotated.active.kid);
  });

  test("enforces single-use jti replay protection and per-subject revocation", async () => {
    const dir = makeTempDir();
    const keySet = loadOrCreateWorkloadSigningKeySet({ directory: dir });
    const jwks = workloadSigningJwks(keySet);
    const replayCache = new WorkloadGrantReplayCache();
    const issuer = "http://127.0.0.1:43110";
    const subject = generateWorkloadId();
    const nowSeconds = 1_785_271_700;

    const issued = issueWorkloadAuthorizationGrant({
      keySet,
      issuer,
      subject,
      audience: "http://127.0.0.1:43200",
      nowSeconds,
      allowLoopbackHttp: true,
    });

    const first = await verifyWorkloadAuthorizationGrant(issued.assertion, {
      jwks,
      expectedIssuer: issuer,
      expectedAudience: "http://127.0.0.1:43200",
      replayCache,
      nowSeconds: nowSeconds + 5,
      allowLoopbackHttp: true,
    });
    expect(first.claims.sub).toBe(subject);

    // Replaying the exact same assertion fails closed.
    await expect(
      verifyWorkloadAuthorizationGrant(issued.assertion, {
        jwks,
        expectedIssuer: issuer,
        expectedAudience: "http://127.0.0.1:43200",
        replayCache,
        nowSeconds: nowSeconds + 6,
        allowLoopbackHttp: true,
      }),
    ).rejects.toMatchObject({ code: "workload_grant_replayed" });

    // A fresh assertion for a revoked subject fails closed.
    const second = issueWorkloadAuthorizationGrant({
      keySet,
      issuer,
      subject,
      audience: "http://127.0.0.1:43200",
      nowSeconds: nowSeconds + 10,
      allowLoopbackHttp: true,
    });
    await expect(
      verifyWorkloadAuthorizationGrant(second.assertion, {
        jwks,
        expectedIssuer: issuer,
        expectedAudience: "http://127.0.0.1:43200",
        replayCache,
        isRevoked: (_iss, sub) => sub === subject,
        nowSeconds: nowSeconds + 15,
        allowLoopbackHttp: true,
      }),
    ).rejects.toMatchObject({ code: "workload_grant_revoked" });
  });

  test("builds RFC 8414 issuer metadata with jwks_uri", () => {
    expect(workloadIssuerMetadata("https://id.openscout.app/m/demo/")).toEqual({
      issuer: "https://id.openscout.app/m/demo",
      jwks_uri: "https://id.openscout.app/m/demo/.well-known/jwks.json",
      workload_grant_signing_alg_values_supported: ["ES256"],
    });
  });
});
