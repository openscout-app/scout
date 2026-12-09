import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CANONICAL_MCP_AUDIENCE, verifyWorkloadGrantWithJwks } from "@openscout/protocol";

import { loadOrCreateWorkloadSigningKeySet, workloadSigningJwks } from "./workload-grant.js";
import {
  createWorkloadGrantMinter,
  isCanonicalHostedWagIssuerUrl,
  isValidHostedWagAudienceUrl,
  loadHostedWagConfig,
  readAgentWorkloadIds,
  requestHostedWorkloadGrant,
  resolveOrCreateAgentWorkloadId,
  resolveWorkloadIdsPath,
} from "./workload-grant-client.js";

const HOSTED_ISSUER = "https://id.openscout.app/m/m_0123456789abcdef01234567";
const VALID_SUB = "wl_0123456789abcdef0123456789abcdef";
const VALID_TOKEN = "oswid_0123456789abcdef0123456789abcdef0123456789abcdef";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("workload-grant-client", () => {
  test("validates canonical hosted issuer and public HTTPS audiences strictly", () => {
    expect(isCanonicalHostedWagIssuerUrl(HOSTED_ISSUER)).toBe(true);
    expect(isCanonicalHostedWagIssuerUrl("https://id.openscout.app/m/m_0123456789abcdef01234567/")).toBe(false);
    expect(isCanonicalHostedWagIssuerUrl("http://id.openscout.app/m/m_0123456789abcdef01234567")).toBe(false);
    expect(isCanonicalHostedWagIssuerUrl("https://evil.example.com/m/m_0123456789abcdef01234567")).toBe(false);

    expect(isValidHostedWagAudienceUrl(CANONICAL_MCP_AUDIENCE)).toBe(true);
    expect(isValidHostedWagAudienceUrl("https://mcp.example.com/org-1")).toBe(true);
    for (const bad of [
      "https://mcp.oscout.net",
      "https://mcp.tail1234.ts.net",
      "https://mcp.local",
      "https://mcp.openscout.app:443",
      "https://mcp.openscout.app:8443",
      "https://intranet",
      "https://127.0.0.1",
      "http://mcp.openscout.app",
    ]) {
      expect(isValidHostedWagAudienceUrl(bad)).toBe(false);
    }
  });

  test("loadHostedWagConfig reads config + env, refuses inline secrets and invalid tokens", () => {
    const dir = makeTempDir("scout-wag-cfg-");
    const cfgPath = join(dir, "config.json");

    writeFileSync(
      cfgPath,
      JSON.stringify({
        wag: {
          hostedIssuer: HOSTED_ISSUER,
          delegationTokenEnv: "CUSTOM_WAG_TOKEN",
        },
      }),
    );
    const loaded = loadHostedWagConfig({
      configPath: cfgPath,
      env: { CUSTOM_WAG_TOKEN: VALID_TOKEN },
    });
    expect(loaded.error).toBeUndefined();
    expect(loaded.hostedIssuer).toBe(HOSTED_ISSUER);
    expect(loaded.delegationToken).toBe(VALID_TOKEN);

    // Inline secret in config.json is refused.
    writeFileSync(cfgPath, JSON.stringify({ wag: { hostedIssuer: HOSTED_ISSUER, delegationToken: VALID_TOKEN } }));
    expect(loadHostedWagConfig({ configPath: cfgPath, env: {} }).error).toContain("inline secrets");

    // Non-oswid_ token in env is refused.
    writeFileSync(cfgPath, JSON.stringify({ wag: { hostedIssuer: HOSTED_ISSUER } }));
    expect(
      loadHostedWagConfig({ configPath: cfgPath, env: { OPENSCOUT_WAG_DELEGATION_TOKEN: "osbr_legacy" } }).error,
    ).toContain("oswid_");
  });

  test("persists immutable agent workload IDs with 0600 permissions and rejects unsafe modes or symlinks", () => {
    const dir = makeTempDir("scout-wag-ids-");
    const location = { directory: dir };

    const first = resolveOrCreateAgentWorkloadId("reviewer", location);
    expect(first.created).toBe(true);
    expect(first.workloadId).toMatch(/^wl_[a-f0-9]{32}$/);

    const second = resolveOrCreateAgentWorkloadId("reviewer", location);
    expect(second.created).toBe(false);
    expect(second.workloadId).toBe(first.workloadId);

    // Inherited Object.prototype property names like "constructor" or "toString" get real wl_... IDs.
    const ctor = resolveOrCreateAgentWorkloadId("constructor", location);
    expect(ctor.created).toBe(true);
    expect(ctor.workloadId).toMatch(/^wl_[a-f0-9]{32}$/);
    expect(resolveOrCreateAgentWorkloadId("constructor", location).workloadId).toBe(ctor.workloadId);

    const idsPath = resolveWorkloadIdsPath(location);
    expect(existsSync(idsPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(statSync(idsPath).mode & 0o777).toBe(0o600);
      chmodSync(idsPath, 0o644);
      expect(() => readAgentWorkloadIds(location)).toThrow("insecure workload IDs file");
      chmodSync(idsPath, 0o600);
    }

    const symlinkDir = makeTempDir("scout-wag-sym-");
    const realFile = join(symlinkDir, "real.json");
    writeFileSync(realFile, JSON.stringify({ version: 1, agents: {} }));
    symlinkSync(realFile, join(symlinkDir, "workload-ids.json"));
    expect(() => readAgentWorkloadIds({ directory: symlinkDir })).toThrow("non-regular");
  });

  test("requestHostedWorkloadGrant enforces canonical URLs, redirect:error, bounded reads, and never leaks tokens", async () => {
    let seenUrl = "";
    let seenAuth = "";
    let seenRedirect = "";
    const fakeAssertion = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ3bF8xIn0.c2ln";

    const res = await requestHostedWorkloadGrant({
      issuerUrl: HOSTED_ISSUER,
      delegationToken: VALID_TOKEN,
      sub: VALID_SUB,
      aud: CANONICAL_MCP_AUDIENCE,
      scope: "mcp:core",
      ttlSeconds: 120,
      fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
        seenUrl = String(input);
        seenAuth = new Headers(init?.headers).get("authorization") ?? "";
        seenRedirect = init?.redirect ?? "";
        return Response.json({
          assertion: fakeAssertion,
          issuer: HOSTED_ISSUER,
          jwks_uri: `${HOSTED_ISSUER}/.well-known/jwks.json`,
          kid: "hk-0123456789abcdef",
          sub: VALID_SUB,
          aud: CANONICAL_MCP_AUDIENCE,
          iat: 1000,
          exp: 1120,
          jti: "jti-1",
          scope: "mcp:core",
        });
      }) as typeof fetch,
    });
    expect(seenUrl).toBe(`${HOSTED_ISSUER}/v1/assertions`);
    expect(seenAuth).toBe(`Bearer ${VALID_TOKEN}`);
    expect(seenRedirect).toBe("error");
    expect(res.assertion).toBe(fakeAssertion);
    expect(res.kid).toBe("hk-0123456789abcdef");

    // Refuses HTTP 401 without echoing delegation token or arbitrary remote error strings.
    const err401 = await requestHostedWorkloadGrant({
      issuerUrl: HOSTED_ISSUER,
      delegationToken: VALID_TOKEN,
      sub: VALID_SUB,
      aud: CANONICAL_MCP_AUDIENCE,
      fetchImpl: (async () => Response.json({ error: "oswid_review_canary" }, { status: 401 })) as typeof fetch,
    }).catch((e: Error) => e);
    expect(err401).toBeInstanceOf(Error);
    expect((err401 as Error).message).toContain("HTTP 401: refused");
    expect((err401 as Error).message).not.toContain("oswid_review_canary");

    // Refuses transport errors without echoing arbitrary transport messages.
    const errTransport = await requestHostedWorkloadGrant({
      issuerUrl: HOSTED_ISSUER,
      delegationToken: VALID_TOKEN,
      sub: VALID_SUB,
      aud: CANONICAL_MCP_AUDIENCE,
      fetchImpl: (async () => {
        throw new Error("socket failed with Bearer oswid_transport_canary");
      }) as typeof fetch,
    }).catch((e: Error) => e);
    expect(errTransport).toBeInstanceOf(Error);
    expect((errTransport as Error).message).toBe("hosted WAG assertion transport error");
    expect((errTransport as Error).message).not.toContain("oswid_transport_canary");

    // Refuses mismatched issuer in response.
    await expect(
      requestHostedWorkloadGrant({
        issuerUrl: HOSTED_ISSUER,
        delegationToken: VALID_TOKEN,
        sub: VALID_SUB,
        aud: CANONICAL_MCP_AUDIENCE,
        fetchImpl: (async () =>
          Response.json({
            assertion: fakeAssertion,
            issuer: "https://id.openscout.app/m/m_ffffffffffffffffffffffff",
            kid: "hk-1",
            jti: "jti-2",
            iat: 1000,
            exp: 1120,
          })) as typeof fetch,
      }),
    ).rejects.toThrow("issuer mismatch");

    // Refuses oversized response body.
    await expect(
      requestHostedWorkloadGrant({
        issuerUrl: HOSTED_ISSUER,
        delegationToken: VALID_TOKEN,
        sub: VALID_SUB,
        aud: CANONICAL_MCP_AUDIENCE,
        fetchImpl: (async () => new Response("x".repeat(40_000), { status: 200 })) as typeof fetch,
      }),
    ).rejects.toThrow("size limit");
  });

  test("createWorkloadGrantMinter routes auto mode between hosted SaaS audiences and local loopback audiences", async () => {
    const dir = makeTempDir("scout-wag-minter-");
    const location = { directory: dir };
    let hostedCalls = 0;

    const minter = createWorkloadGrantMinter({
      subject: VALID_SUB,
      mode: "auto",
      localIssuerUrl: "http://127.0.0.1:43110",
      hostedIssuerUrl: HOSTED_ISSUER,
      hostedDelegationToken: VALID_TOKEN,
      identityLocation: location,
      fetchImpl: (async () => {
        hostedCalls += 1;
        return Response.json({
          assertion: "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ3bF8xIn0.aG9zdGVk",
          issuer: HOSTED_ISSUER,
          kid: "hk-0123456789abcdef",
          jti: "jti-hosted",
          iat: 1000,
          exp: 1120,
        });
      }) as typeof fetch,
    });

    // Public HTTPS SaaS audience uses hosted issuer.
    const hostedJwt = await minter({ audience: CANONICAL_MCP_AUDIENCE, scope: "mcp:core" });
    expect(hostedCalls).toBe(1);
    expect(hostedJwt).toBe("eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ3bF8xIn0.aG9zdGVk");

    // Local loopback AND private tailnet MagicDNS audiences stay local (never sent off-host).
    const localJwt = await minter({ audience: "http://127.0.0.1:43199", scope: "mcp:core" });
    expect(hostedCalls).toBe(1);
    const tailnetJwt = await minter({ audience: "https://mcp.tail1234.ts.net", scope: "mcp:core" });
    expect(hostedCalls).toBe(1);
    const keySet = loadOrCreateWorkloadSigningKeySet(location);
    const verified = await verifyWorkloadGrantWithJwks(localJwt, workloadSigningJwks(keySet), {
      expectedIssuer: "http://127.0.0.1:43110",
      expectedAudience: "http://127.0.0.1:43199",
      allowLoopbackHttp: true,
    });
    expect(verified.claims.sub).toBe(VALID_SUB);
    expect(verified.claims.scope).toBe("mcp:core");
    const verifiedTailnet = await verifyWorkloadGrantWithJwks(tailnetJwt, workloadSigningJwks(keySet), {
      expectedIssuer: "http://127.0.0.1:43110",
      expectedAudience: "https://mcp.tail1234.ts.net",
      allowLoopbackHttp: true,
    });
    expect(verifiedTailnet.claims.sub).toBe(VALID_SUB);
  });
});
