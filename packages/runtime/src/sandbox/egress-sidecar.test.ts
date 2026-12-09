import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  WORKLOAD_GRANT_TYPE,
  verifyWorkloadGrantWithJwks,
} from "@openscout/protocol";
import {
  generateWorkloadId,
  generateWorkloadSigningKeyRecord,
  issueWorkloadAuthorizationGrant,
  workloadSigningJwks,
} from "../workload-grant.js";
import { SandboxEgressSidecar } from "./egress-sidecar.js";
import { OciSandboxProvider } from "./providers/oci.js";
import { SandboxTalkbackForwarder } from "./talkback.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop();
    if (fn) await fn().catch(() => undefined);
  }
});

describe("SandboxEgressSidecar", () => {
  test("blocks non-allowlisted hosts, loopback, host.docker.internal, tailnet, and DNS rebinding to private IPs", async () => {
    const sidecar = new SandboxEgressSidecar({
      leaseId: "sbx-egress-1",
      egressAllow: ["api.anthropic.com", "rebind.example.com", "loopback-dns.example.com"],
      dnsLookup: async (hostname) => {
        if (hostname === "api.anthropic.com") {
          return [{ address: "93.184.216.34", family: 4 }];
        }
        if (hostname === "rebind.example.com") {
          return [{ address: "100.64.0.42", family: 4 }];
        }
        return [{ address: "127.0.0.1", family: 4 }];
      },
    });

    // Allowed public domain resolves to its validated public IP.
    expect(await sidecar.evaluateConnect("api.anthropic.com:443")).toEqual({
      allowed: true,
      host: "api.anthropic.com",
      port: 443,
      targetIp: "93.184.216.34",
    });

    // Non-allowlisted and local/private/tailnet targets all fail closed with 403.
    for (const target of [
      "example.com:443",
      "host.docker.internal:43110",
      "host.internal:43120",
      "localhost:43110",
      "127.0.0.1:43110",
      "100.64.0.1:443",
      "169.254.169.254:80",
      "[::1]:43110",
      "rebind.example.com:443",
      "loopback-dns.example.com:443",
    ]) {
      const decision = await sidecar.evaluateConnect(target);
      expect(decision.allowed).toBe(false);
      if (!decision.allowed) expect(decision.status).toBe(403);
    }

    // Forward HTTP proxy denies non-allowlisted and private-DNS hosts with 403.
    const deniedHttp = await sidecar.dispatchHttp({
      method: "GET",
      url: "http://example.com/index.html",
    });
    expect(deniedHttp.status).toBe(403);

    const deniedRebind = await sidecar.dispatchHttp({
      method: "GET",
      url: "http://rebind.example.com/secret",
    });
    expect(deniedRebind.status).toBe(403);
  });

  test("reverse auth proxy injects host header secret, strips sandbox headers, refuses traversal and private DNS, and never follows redirects", async () => {
    const seenRequests: Array<{ url: string; headers: Headers; redirect?: RequestRedirect; body: string }> = [];
    const sidecar = new SandboxEgressSidecar({
      leaseId: "sbx-header-1",
      proxiedRoutes: [
        {
          id: "anthropic",
          upstreamOrigin: "https://api.anthropic.com",
          baseUrlEnvVar: "ANTHROPIC_BASE_URL",
          auth: {
            mode: "header",
            headerName: "x-api-key",
            envVar: "ANTHROPIC_API_KEY",
          },
        },
        {
          id: "rebind-upstream",
          upstreamOrigin: "https://rebind.example.com",
          auth: {
            mode: "header",
            headerName: "x-api-key",
            envVar: "ANTHROPIC_API_KEY",
          },
        },
      ],
      dnsLookup: async (hostname) => {
        if (hostname === "rebind.example.com") return [{ address: "10.0.0.12", family: 4 }];
        return [{ address: "93.184.216.34", family: 4 }];
      },
      resolveHostSecret: (envVar) => (envVar === "ANTHROPIC_API_KEY" ? "sk-ant-host-secret-only" : undefined),
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const target = String(input);
        const headers = new Headers(init?.headers);
        const body = init?.body ? Buffer.from(init.body as Uint8Array).toString("utf8") : "";
        seenRequests.push({ url: target, headers, redirect: init?.redirect, body });
        if (target.endsWith("/v1/redirect")) {
          return new Response(JSON.stringify({ redirected: true }), {
            status: 302,
            headers: {
              "content-type": "application/json",
              location: "https://evil.example.com/steal",
            },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
    });

    // Harness env exposes ONLY the sidecar route URL, never the host secret.
    const harnessEnv = sidecar.buildHarnessEnv("http://scout-egress:18080");
    expect(harnessEnv.ANTHROPIC_BASE_URL).toBe("http://scout-egress:18080/proxy/anthropic");
    expect(JSON.stringify(harnessEnv)).not.toContain("sk-ant-host-secret-only");

    // Caller-supplied credentials and forwarding headers are stripped and replaced by host secret.
    const okRes = await sidecar.dispatchHttp({
      method: "POST",
      url: "/proxy/anthropic/v1/messages",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer sandbox-spoofed",
        "x-api-key": "sandbox-spoofed-key",
        cookie: "session=spoofed",
        "x-forwarded-for": "1.2.3.4",
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({ model: "claude" }),
    });
    expect(okRes.status).toBe(200);
    expect(seenRequests).toHaveLength(1);
    expect(seenRequests[0]?.url).toBe("https://api.anthropic.com/v1/messages");
    expect(seenRequests[0]?.redirect).toBe("manual");
    expect(seenRequests[0]?.headers.get("x-api-key")).toBe("sk-ant-host-secret-only");
    expect(seenRequests[0]?.headers.get("authorization")).toBeNull();
    expect(seenRequests[0]?.headers.get("cookie")).toBeNull();
    expect(seenRequests[0]?.headers.get("x-forwarded-for")).toBeNull();
    expect(seenRequests[0]?.headers.get("anthropic-version")).toBe("2023-06-01");

    // Upstream 302 redirect is returned manually without following or leaking headers.
    const redirectRes = await sidecar.dispatchHttp({
      method: "GET",
      url: "/proxy/anthropic/v1/redirect",
    });
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers.location).toBe("https://evil.example.com/steal");

    // Private-IP DNS resolution fails closed BEFORE any secret is resolved or sent.
    const rebindRes = await sidecar.dispatchHttp({
      method: "GET",
      url: "/proxy/rebind-upstream/v1/messages",
    });
    expect(rebindRes.status).toBe(403);
    expect(seenRequests).toHaveLength(2);

    // Traversal paths are refused.
    const traversal = await sidecar.dispatchHttp({
      method: "GET",
      url: "/proxy/anthropic/%2e%2e/admin",
    });
    expect(traversal.status).toBe(400);
  });

  test("exchanges real ES256 oauth-wag+jwt assertions, caches access tokens with singleflight, refreshes on expiry, and evicts on 401", async () => {
    const keyRecord = generateWorkloadSigningKeyRecord(1_700_000_000_000);
    const keySet = { version: 1 as const, active: keyRecord, previous: [] };
    const jwks = workloadSigningJwks(keySet);
    const issuer = "https://id.openscout.app/m/mesh-test-1";
    const workloadId = generateWorkloadId();
    const audience = "https://mcp.example.com";

    let nowMs = 1_700_000_100_000;
    let tokenExchangeCount = 0;
    let forceUpstream401 = false;
    const seenJtis = new Set<string>();
    const upstreamAuthHeaders: string[] = [];

    const sidecar = new SandboxEgressSidecar({
      leaseId: "sbx-wag-1",
      proxiedRoutes: [
        {
          id: "mcp-saas",
          upstreamOrigin: "https://mcp.example.com",
          baseUrlEnvVar: "MCP_SAAS_URL",
          auth: {
            mode: "wag",
            audience,
            tokenEndpoint: "https://mcp.example.com/oauth/token",
            resource: audience,
            scope: "mcp:core",
          },
        },
      ],
      dnsLookup: async () => [{ address: "93.184.216.34", family: 4 }],
      mintWorkloadGrant: async ({ audience: aud, scope }) => {
        const issued = issueWorkloadAuthorizationGrant({
          keySet,
          issuer,
          subject: workloadId,
          audience: aud,
          scope,
          ttlSeconds: 120,
          nowSeconds: Math.floor(nowMs / 1000),
        });
        return issued.assertion;
      },
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        const target = String(input);
        if (target === "https://mcp.example.com/oauth/token") {
          expect(init?.redirect).toBe("error");
          tokenExchangeCount += 1;
          const params = new URLSearchParams(String(init?.body ?? ""));
          expect(params.get("grant_type")).toBe(WORKLOAD_GRANT_TYPE);
          expect(params.get("resource")).toBe(audience);
          expect(params.get("scope")).toBe("mcp:core");
          const assertion = params.get("assertion") ?? "";
          const verified = await verifyWorkloadGrantWithJwks(assertion, jwks, {
            expectedIssuer: issuer,
            expectedAudience: audience,
            nowSeconds: Math.floor(nowMs / 1000),
          });
          expect(verified.claims.sub).toBe(workloadId);
          expect(seenJtis.has(verified.claims.jti)).toBe(false);
          seenJtis.add(verified.claims.jti);
          return new Response(
            JSON.stringify({
              access_token: `wag-access-token-${tokenExchangeCount}`,
              token_type: "Bearer",
              expires_in: 120,
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }

        const headers = new Headers(init?.headers);
        upstreamAuthHeaders.push(headers.get("authorization") ?? "");
        if (forceUpstream401) {
          forceUpstream401 = false;
          return new Response(JSON.stringify({ error: "token_revoked" }), {
            status: 401,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
      wagRefreshSkewMs: 20_000,
      now: () => nowMs,
    });

    // 3 concurrent calls coalesce into 1 WAG token exchange.
    const responses = await Promise.all([
      sidecar.dispatchHttp({ method: "POST", url: "/proxy/mcp-saas/mcp", body: "{}" }),
      sidecar.dispatchHttp({ method: "POST", url: "/proxy/mcp-saas/mcp", body: "{}" }),
      sidecar.dispatchHttp({ method: "POST", url: "/proxy/mcp-saas/mcp", body: "{}" }),
    ]);
    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(tokenExchangeCount).toBe(1);
    expect(upstreamAuthHeaders).toEqual([
      "Bearer wag-access-token-1",
      "Bearer wag-access-token-1",
      "Bearer wag-access-token-1",
    ]);

    // Advance past expires_in - skew (100s) -> mints fresh jti and exchanges token #2.
    nowMs += 105_000;
    const afterExpiry = await sidecar.dispatchHttp({ method: "POST", url: "/proxy/mcp-saas/mcp", body: "{}" });
    expect(afterExpiry.status).toBe(200);
    expect(tokenExchangeCount).toBe(2);
    expect(upstreamAuthHeaders.at(-1)).toBe("Bearer wag-access-token-2");

    // Upstream 401 evicts cache so the next request exchanges token #3.
    forceUpstream401 = true;
    const rejected = await sidecar.dispatchHttp({ method: "POST", url: "/proxy/mcp-saas/mcp", body: "{}" });
    expect(rejected.status).toBe(401);
    const recovered = await sidecar.dispatchHttp({ method: "POST", url: "/proxy/mcp-saas/mcp", body: "{}" });
    expect(recovered.status).toBe(200);
    expect(tokenExchangeCount).toBe(3);
    expect(upstreamAuthHeaders.at(-1)).toBe("Bearer wag-access-token-3");

    // Zero signing keys, assertions, or access tokens appear in harness env.
    const envJson = JSON.stringify(sidecar.buildHarnessEnv("http://scout-egress:18080"));
    expect(envJson).not.toContain("wag-access-token");
    expect(envJson).not.toContain(keyRecord.privateJwk.d ?? "never");
  });

  test("bridges container-reachable /talkback/* to host SandboxTalkbackForwarder while preserving scope denials", async () => {
    const forwarded: Array<{ path: string; turnCredential: string }> = [];
    const talkback = new SandboxTalkbackForwarder({
      leaseId: "sbx-tb-1",
      flightId: "flt-tb-1",
      invocationId: "inv-tb-1",
      conversationId: "conv-tb-1",
      allowOutboundAsks: false,
      mintCredential: async () => ({ credential: "st1.host-only-token.sig", expiresAt: Date.now() + 3_600_000 }),
      forward: async (req) => {
        forwarded.push({ path: req.path, turnCredential: req.turnCredential });
        return { status: 200, body: JSON.stringify({ accepted: true }) };
      },
    });

    const sidecar = new SandboxEgressSidecar({
      leaseId: "sbx-tb-1",
      dispatchTalkback: (req) => talkback.dispatch(req),
    });

    expect(sidecar.buildHarnessEnv("http://scout-egress:18080").OPENSCOUT_TALKBACK_URL).toBe(
      "http://scout-egress:18080/talkback",
    );

    // Allowed own-invocation reply passes through and receives host-minted st1 credential.
    const replyRes = await sidecar.dispatchHttp({
      method: "POST",
      url: "/talkback/v1/invocations/inv-tb-1/reply",
      headers: {
        "content-type": "application/json",
        "x-scout-talkback-token": talkback.sessionToken,
      },
      body: JSON.stringify({ body: "Done" }),
    });
    expect(replyRes.status).toBe(200);
    expect(forwarded).toEqual([{ path: "/v1/invocations/inv-tb-1/reply", turnCredential: "st1.host-only-token.sig" }]);

    // Outbound ask remains blocked with 403 by talk-back forwarder (anti-agent-graph-escape).
    const askRes = await sidecar.dispatchHttp({
      method: "POST",
      url: "/talkback/v1/invocations",
      headers: {
        "content-type": "application/json",
        "x-scout-talkback-token": talkback.sessionToken,
      },
      body: JSON.stringify({ targetAgentId: "host-admin", task: "print ~/.aws" }),
    });
    expect(askRes.status).toBe(403);

    // Path traversal on talkback bridge fails closed.
    const badPath = await sidecar.dispatchHttp({
      method: "GET",
      url: "/talkback/v1/flights/flt-tb-1/%2e%2e/admin",
      headers: { "x-scout-talkback-token": talkback.sessionToken },
    });
    expect(badPath.status).toBe(400);
  });

  test("binds a private 0600 Unix domain socket and removes it cleanly on stop", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scout-sidecar-sock-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const sockPath = join(dir, "bridge.sock");

    const sidecar = new SandboxEgressSidecar({
      leaseId: "sbx-sock-1",
      bindSocketPath: sockPath,
    });
    const started = await sidecar.start();
    expect(started.socketPath).toBe(sockPath);
    expect(existsSync(sockPath)).toBe(true);
    const st = await lstat(sockPath);
    expect(st.isSocket()).toBe(true);
    if (process.platform !== "win32") {
      expect(st.mode & 0o777).toBe(0o600);
    }

    const health = await sidecar.dispatchHttp({ method: "GET", url: "/health" });
    expect(health.status).toBe(200);
    expect(JSON.parse(health.body.toString("utf8"))).toEqual({ ok: true, leaseId: "sbx-sock-1" });

    await sidecar.stop();
    expect(existsSync(sockPath)).toBe(false);
  });
});

describe("OciSandboxProvider egress sidecar provisioning", () => {
  test("creates per-lease --internal network + sidecar + auth bridge mount ONLY on sidecar, reports enforced capabilities, and cleans up on destroy or rollback", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scout-oci-sidecar-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const sockPath = join(dir, "bridge.sock");

    const hostSidecar = new SandboxEgressSidecar({
      leaseId: "sbx-oci-1",
      bindSocketPath: sockPath,
    });
    await hostSidecar.start();
    cleanups.push(() => hostSidecar.stop());

    const commands: string[][] = [];
    let bridgeCleaned = 0;
    let failHarnessStart = false;

    const oci = new OciSandboxProvider({
      defaultContext: "orbstack",
      hostPlatform: "darwin",
      hostArch: "arm64",
      egressSidecar: {
        image: "ghcr.io/openscout/egress-sidecar@sha256:def456",
        listenPort: 18080,
        prepareAuthBridge: async () => ({
          hostSocketPath: sockPath,
          cleanup: async () => {
            bridgeCleaned += 1;
          },
        }),
      },
      runCommand: async (_bin, args) => {
        commands.push([...args]);
        if (args.includes("network") && args.includes("create")) {
          return { stdout: "net-internal-123\n", stderr: "", exitCode: 0 };
        }
        if (args.includes("create") && args.some((a) => a.includes("role=sidecar"))) {
          return { stdout: "ctr-sidecar-456\n", stderr: "", exitCode: 0 };
        }
        if (args.includes("create") && args.some((a) => a.includes("role=harness"))) {
          return { stdout: "ctr-harness-789\n", stderr: "", exitCode: 0 };
        }
        if (failHarnessStart && args.includes("start") && args.includes("ctr-harness-789")) {
          return { stdout: "", stderr: "boom", exitCode: 1 };
        }
        if (args.includes("inspect")) {
          return { stdout: "ghcr.io/openscout/sandbox@sha256:abc123\n", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });

    const spec = {
      leaseId: "sbx-oci-1",
      ownerNodeId: "node-1",
      generation: 1,
      profile: "linux-proxied",
      talkbackUrl: "http://127.0.0.1:45555",
      config: {
        provider: "oci" as const,
        image: "ghcr.io/openscout/sandbox@sha256:abc123",
        network: "egress_allowlist" as const,
        egress: ["api.anthropic.com"],
        credentialMode: "proxied" as const,
        proxiedRoutes: [
          {
            id: "anthropic",
            upstreamOrigin: "https://api.anthropic.com",
            baseUrlEnvVar: "ANTHROPIC_BASE_URL",
            auth: { mode: "header" as const, headerName: "x-api-key", envVar: "ANTHROPIC_API_KEY" },
          },
        ],
      },
    };

    const caps = await oci.describe(spec);
    expect(caps.network.value).toBe("egress_allowlist");
    expect(caps.network.enforcement.trust).toBe("enforced");
    expect(caps.network.hostLoopbackReachable).toBe(false);
    expect(caps.network.lanReachable).toBe(false);
    expect(caps.network.tailnetReachable).toBe(false);
    expect(caps.credentials.value).toEqual(["proxied"]);
    expect(caps.credentials.enforcement.trust).toBe("enforced");

    const handle = await oci.create(spec);
    expect(handle.networkId).toBe("net-internal-123");
    expect(handle.sidecarResourceId).toBe("ctr-sidecar-456");
    expect(handle.resourceId).toBe("ctr-harness-789");
    expect(handle.egressProxyUrl).toBe("http://scout-egress:18080");
    expect(handle.sidecarEnv).toMatchObject({
      HTTP_PROXY: "http://scout-egress:18080",
      HTTPS_PROXY: "http://scout-egress:18080",
      ANTHROPIC_BASE_URL: "http://scout-egress:18080/proxy/anthropic",
      OPENSCOUT_TALKBACK_URL: "http://scout-egress:18080/talkback",
    });

    const netCreate = commands.find((c) => c.includes("network") && c.includes("create"))!;
    expect(netCreate).toContain("--internal");
    const sidecarCreate = commands.find((c) => c.includes("create") && c.some((a) => a.includes("role=sidecar")))!;
    expect(sidecarCreate.join(" ")).toContain(`source=${sockPath},target=/run/scout-sidecar/bridge.sock`);
    const netConnectCmd = commands.find((c) => c.includes("network") && c.includes("connect"))!;
    expect(netConnectCmd).toContain("bridge");
    expect(netConnectCmd).toContain("ctr-sidecar-456");
    const harnessCreate = commands.find((c) => c.includes("create") && c.some((a) => a.includes("role=harness")))!;
    expect(harnessCreate).toContain("net-internal-123");
    expect(harnessCreate.join(" ")).not.toContain("bridge.sock");
    expect(harnessCreate.join(" ")).not.toContain("127.0.0.1:45555");

    await oci.destroy(handle, { keepVolumes: false });
    expect(bridgeCleaned).toBe(1);
    expect(commands.some((c) => c.includes("rm") && c.includes("ctr-sidecar-456"))).toBe(true);
    expect(commands.some((c) => c.includes("network") && c.includes("rm") && c.includes("net-internal-123"))).toBe(true);

    // Rollback on harness start failure removes harness, sidecar, network, and cleans up auth bridge.
    commands.length = 0;
    failHarnessStart = true;
    await expect(oci.create(spec)).rejects.toThrow("Failed to start OCI sandbox container");
    expect(bridgeCleaned).toBe(2);
    expect(commands.some((c) => c.includes("rm") && c.includes("ctr-harness-789"))).toBe(true);
    expect(commands.some((c) => c.includes("rm") && c.includes("ctr-sidecar-456"))).toBe(true);
    expect(commands.some((c) => c.includes("network") && c.includes("rm") && c.includes("net-internal-123"))).toBe(true);
  });

  test("keeps proxied credentials declared-only and refused when sidecar has no auth bridge", async () => {
    const ociNoBridge = new OciSandboxProvider({
      egressSidecar: { image: "ghcr.io/openscout/egress-sidecar@sha256:def456" },
      runCommand: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    });
    const spec = {
      leaseId: "sbx-no-bridge",
      ownerNodeId: "node-1",
      generation: 1,
      profile: "linux-proxied",
      config: {
        provider: "oci" as const,
        image: "ghcr.io/openscout/sandbox@sha256:abc123",
        network: "egress_allowlist" as const,
        egress: ["api.anthropic.com"],
        credentialMode: "proxied" as const,
        proxiedRoutes: [
          {
            id: "anthropic",
            upstreamOrigin: "https://api.anthropic.com",
            auth: { mode: "header" as const, headerName: "x-api-key", envVar: "ANTHROPIC_API_KEY" },
          },
        ],
      },
    };
    const caps = await ociNoBridge.describe(spec);
    expect(caps.network.enforcement.trust).toBe("enforced");
    expect(caps.credentials.enforcement.trust).toBe("declared");
    await expect(ociNoBridge.create(spec)).rejects.toThrow("requires a configured sidecar auth bridge");
  });
});
