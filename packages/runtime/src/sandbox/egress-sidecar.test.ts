import { afterEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import type { Socket } from "node:net";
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
import { SandboxEgressSidecar, type PinnedHttpsRequestInput } from "./egress-sidecar.js";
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

    expect(await sidecar.evaluateConnect("api.anthropic.com:443")).toEqual({
      allowed: true,
      host: "api.anthropic.com",
      port: 443,
      targetIp: "93.184.216.34",
    });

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

  test("reverse auth proxy pins connector to validated IP, injects host header secret, strips Connection-nominated hop-by-hop headers, refuses traversal, and never follows redirects", async () => {
    const seenRequests: PinnedHttpsRequestInput[] = [];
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
        return [{ address: "198.51.100.25", family: 4 }];
      },
      resolveHostSecret: (envVar) => (envVar === "ANTHROPIC_API_KEY" ? "sk-ant-host-secret-only" : undefined),
      pinnedHttpsTransport: async (input) => {
        seenRequests.push(input);
        if (input.url.pathname === "/v1/redirect") {
          return {
            status: 302,
            headers: {
              "content-type": "application/json",
              location: "https://evil.example.com/steal",
            },
            body: Buffer.from(JSON.stringify({ redirected: true }), "utf8"),
          };
        }
        return {
          status: 200,
          headers: {
            "content-type": "application/json",
            connection: "x-upstream-hop",
            "x-upstream-hop": "should-be-stripped",
            "x-keep": "yes",
          },
          body: Buffer.from(JSON.stringify({ ok: true }), "utf8"),
        };
      },
    });

    const harnessEnv = sidecar.buildHarnessEnv("http://scout-egress:18080");
    expect(harnessEnv.ANTHROPIC_BASE_URL).toBe("http://scout-egress:18080/proxy/anthropic");
    expect(JSON.stringify(harnessEnv)).not.toContain("sk-ant-host-secret-only");

    const okRes = await sidecar.dispatchHttp({
      method: "POST",
      url: "/proxy/anthropic/v1/messages",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer sandbox-spoofed",
        "x-api-key": "sandbox-spoofed-key",
        cookie: "session=spoofed",
        "x-forwarded-for": "1.2.3.4",
        connection: "x-client-hop, keep-alive",
        "x-client-hop": "smuggled",
        "transfer-encoding": "chunked",
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({ model: "claude" }),
    });
    expect(okRes.status).toBe(200);
    expect(seenRequests).toHaveLength(1);
    // Verify the connector was pinned directly to the DNS-validated IP while retaining hostname.
    expect(seenRequests[0]?.url.href).toBe("https://api.anthropic.com/v1/messages");
    expect(seenRequests[0]?.targetIp).toBe("198.51.100.25");
    expect(seenRequests[0]?.headers["x-api-key"]).toBe("sk-ant-host-secret-only");
    expect(seenRequests[0]?.headers.authorization).toBeUndefined();
    expect(seenRequests[0]?.headers.cookie).toBeUndefined();
    expect(seenRequests[0]?.headers["x-forwarded-for"]).toBeUndefined();
    expect(seenRequests[0]?.headers["x-client-hop"]).toBeUndefined();
    expect(seenRequests[0]?.headers["transfer-encoding"]).toBeUndefined();
    expect(seenRequests[0]?.headers["anthropic-version"]).toBe("2023-06-01");
    // Response Connection-nominated hop-by-hop headers are stripped too.
    expect(okRes.headers["x-upstream-hop"]).toBeUndefined();
    expect(okRes.headers["x-keep"]).toBe("yes");

    // Upstream 302 redirect is returned directly without following.
    const redirectRes = await sidecar.dispatchHttp({
      method: "GET",
      url: "/proxy/anthropic/v1/redirect",
    });
    expect(redirectRes.status).toBe(302);
    expect(redirectRes.headers.location).toBe("https://evil.example.com/steal");

    // Private-IP DNS resolution fails closed BEFORE connector is invoked.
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

  test("pins WAG token exchange and MCP fetches to validated IPs, handles singleflight, expiry, 401 eviction, invalid/missing expires_in, and redacts host errors", async () => {
    const keyRecord = generateWorkloadSigningKeyRecord(1_700_000_000_000);
    const keySet = { version: 1 as const, active: keyRecord, previous: [] };
    const jwks = workloadSigningJwks(keySet);
    const issuer = "https://id.openscout.app/m/mesh-test-1";
    const workloadId = generateWorkloadId();
    const audience = "https://mcp.example.com";

    let nowMs = 1_700_000_100_000;
    let tokenExchangeCount = 0;
    let forceUpstream401 = false;
    let nextExpiresIn: number | undefined | "omit" = 120;
    let failMintWithSecretMsg = false;
    const seenJtis = new Set<string>();
    const pinnedConnections: Array<{ host: string; targetIp: string; path: string }> = [];
    const upstreamAuthHeaders: string[] = [];
    const hostErrors: Array<{ ctx: string; err: unknown }> = [];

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
            tokenEndpoint: "https://auth.example.com/oauth/token",
            resource: audience,
            scope: "mcp:core",
          },
        },
      ],
      dnsLookup: async (hostname) => {
        if (hostname === "auth.example.com") return [{ address: "203.0.113.10", family: 4 }];
        return [{ address: "198.51.100.77", family: 4 }];
      },
      mintWorkloadGrant: async ({ audience: aud, scope }) => {
        if (failMintWithSecretMsg) {
          throw new Error("internal host key path /private/host/secret.json failed");
        }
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
      pinnedHttpsTransport: async (input) => {
        pinnedConnections.push({ host: input.url.hostname, targetIp: input.targetIp, path: input.url.pathname });
        if (input.url.hostname === "auth.example.com") {
          tokenExchangeCount += 1;
          const params = new URLSearchParams(input.body?.toString("utf8") ?? "");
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
          const payload: Record<string, unknown> = {
            access_token: `wag-access-token-${tokenExchangeCount}`,
            token_type: "Bearer",
          };
          if (nextExpiresIn !== "omit") {
            payload.expires_in = nextExpiresIn;
          }
          return {
            status: 200,
            headers: { "content-type": "application/json" },
            body: Buffer.from(JSON.stringify(payload), "utf8"),
          };
        }

        upstreamAuthHeaders.push(input.headers.authorization ?? "");
        if (forceUpstream401) {
          forceUpstream401 = false;
          return {
            status: 401,
            headers: { "content-type": "application/json" },
            body: Buffer.from(JSON.stringify({ error: "token_revoked" }), "utf8"),
          };
        }
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(JSON.stringify({ ok: true }), "utf8"),
        };
      },
      onError: (ctx, err) => hostErrors.push({ ctx, err }),
      wagRefreshSkewMs: 20_000,
      now: () => nowMs,
    });

    // 3 concurrent calls coalesce into 1 WAG exchange, and BOTH token & resource fetches pin their exact validated IPs.
    const responses = await Promise.all([
      sidecar.dispatchHttp({ method: "POST", url: "/proxy/mcp-saas/mcp", body: "{}" }),
      sidecar.dispatchHttp({ method: "POST", url: "/proxy/mcp-saas/mcp", body: "{}" }),
      sidecar.dispatchHttp({ method: "POST", url: "/proxy/mcp-saas/mcp", body: "{}" }),
    ]);
    expect(responses.every((r) => r.status === 200)).toBe(true);
    expect(tokenExchangeCount).toBe(1);
    expect(pinnedConnections[0]).toEqual({ host: "auth.example.com", targetIp: "203.0.113.10", path: "/oauth/token" });
    expect(pinnedConnections[1]).toEqual({ host: "mcp.example.com", targetIp: "198.51.100.77", path: "/mcp" });

    // Advance past expires_in - skew -> mints fresh jti and exchanges token #2.
    nowMs += 105_000;
    expect((await sidecar.dispatchHttp({ method: "POST", url: "/proxy/mcp-saas/mcp", body: "{}" })).status).toBe(200);
    expect(tokenExchangeCount).toBe(2);

    // Upstream 401 evicts cache -> exchanges token #3.
    forceUpstream401 = true;
    expect((await sidecar.dispatchHttp({ method: "POST", url: "/proxy/mcp-saas/mcp", body: "{}" })).status).toBe(401);

    // Explicit zero/negative expires_in is rejected instead of cached for 300s.
    nextExpiresIn = 0;
    const zeroTtlRes = await sidecar.dispatchHttp({ method: "POST", url: "/proxy/mcp-saas/mcp", body: "{}" });
    expect(zeroTtlRes.status).toBe(502);
    expect(JSON.parse(zeroTtlRes.body.toString("utf8"))).toEqual({ error: "wag_token_exchange_failed" });

    // Omitted expires_in succeeds for a single request without caching.
    nextExpiresIn = "omit";
    expect((await sidecar.dispatchHttp({ method: "POST", url: "/proxy/mcp-saas/mcp", body: "{}" })).status).toBe(200);
    const countAfterOmit1 = tokenExchangeCount;
    expect((await sidecar.dispatchHttp({ method: "POST", url: "/proxy/mcp-saas/mcp", body: "{}" })).status).toBe(200);
    expect(tokenExchangeCount).toBe(countAfterOmit1 + 1);

    // Host minter exception details are NEVER echoed to the sandbox, only recorded host-side.
    failMintWithSecretMsg = true;
    const minterErrRes = await sidecar.dispatchHttp({ method: "POST", url: "/proxy/mcp-saas/mcp", body: "{}" });
    expect(minterErrRes.status).toBe(502);
    expect(minterErrRes.body.toString("utf8")).not.toContain("/private/host/secret.json");
    expect(hostErrors.some((e) => e.ctx === "wag_token_exchange")).toBe(true);
  });

  test("enforces maxConcurrentConnections admission limit before upstream work", async () => {
    let releaseFirst!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let unblockFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      unblockFirst = resolve;
    });

    const sidecar = new SandboxEgressSidecar({
      leaseId: "sbx-cap-1",
      maxConcurrentConnections: 1,
      proxiedRoutes: [
        {
          id: "slow",
          upstreamOrigin: "https://api.example.com",
          auth: { mode: "header", headerName: "x-api-key", envVar: "KEY" },
        },
      ],
      dnsLookup: async () => [{ address: "198.51.100.1", family: 4 }],
      resolveHostSecret: () => "secret",
      pinnedHttpsTransport: async () => {
        releaseFirst();
        await gate;
        return { status: 200, headers: {}, body: Buffer.from("ok") };
      },
    });

    const firstPromise = sidecar.dispatchHttp({ method: "GET", url: "/proxy/slow/work" });
    await firstEntered;

    // Second concurrent call is immediately rejected with 429 before hitting transport.
    const secondRes = await sidecar.dispatchHttp({ method: "GET", url: "/proxy/slow/work" });
    expect(secondRes.status).toBe(429);

    unblockFirst();
    expect((await firstPromise).status).toBe(200);

    // Slot is released cleanly after completion.
    const thirdRes = await sidecar.dispatchHttp({ method: "GET", url: "/health" });
    expect(thirdRes.status).toBe(200);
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
    await chmod(dir, 0o700);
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

    // Refuses to overwrite an existing path (unrelated file or live listener).
    const existingFile = join(dir, "existing.sock");
    await writeFile(existingFile, "keep-me");
    const overwriteAttempt = new SandboxEgressSidecar({
      leaseId: "sbx-sock-2",
      bindSocketPath: existingFile,
    });
    await expect(overwriteAttempt.start()).rejects.toThrow("Refusing to overwrite existing sidecar socket path");
    expect(existsSync(existingFile)).toBe(true);

    await sidecar.stop();
    expect(existsSync(sockPath)).toBe(false);
  });

  test("revocation on stop() cancels in-flight delayed secret resolver and WAG minter with zero transport calls", async () => {
    let transportCalls = 0;
    let releaseSecret!: (val: string) => void;
    const secretPending = new Promise<string>((resolve) => {
      releaseSecret = resolve;
    });
    let releaseWag!: (val: string) => void;
    const wagPending = new Promise<string>((resolve) => {
      releaseWag = resolve;
    });

    const sidecar = new SandboxEgressSidecar({
      leaseId: "sbx-revoke-1",
      proxiedRoutes: [
        {
          id: "header-route",
          upstreamOrigin: "https://api.anthropic.com",
          auth: { mode: "header", headerName: "x-api-key", envVar: "ANTHROPIC_API_KEY" },
        },
        {
          id: "wag-route",
          upstreamOrigin: "https://mcp.example.com",
          auth: {
            mode: "wag",
            audience: "https://mcp.example.com",
            tokenEndpoint: "https://auth.example.com/oauth/token",
          },
        },
      ],
      dnsLookup: async () => [{ address: "198.51.100.10", family: 4 }],
      resolveHostSecret: () => secretPending,
      mintWorkloadGrant: () => wagPending,
      pinnedHttpsTransport: async () => {
        transportCalls += 1;
        return { status: 200, headers: {}, body: Buffer.from("ok") };
      },
    });

    const headerReq = sidecar.dispatchHttp({ method: "POST", url: "/proxy/header-route/v1/messages", body: "{}" });
    const wagReq = sidecar.dispatchHttp({ method: "POST", url: "/proxy/wag-route/mcp", body: "{}" });

    // Give both requests a tick to enter their async resolver/minter awaits, then revoke the lease.
    await new Promise((r) => setTimeout(r, 15));
    await sidecar.stop();

    // Even when both host callbacks later settle with real credentials, ZERO transport calls occur.
    releaseSecret("sk-ant-late-secret");
    releaseWag("late.wag.jwt");

    const [headerRes, wagRes] = await Promise.all([headerReq, wagReq]);
    expect(headerRes.status).toBe(503);
    expect(wagRes.status).toBe(503);
    expect(transportCalls).toBe(0);
  });

  test("CONNECT wire handler enforces DNS deadline and client-disconnect cancellation without leaking admission slots", async () => {
    let releaseDns!: (records: Array<{ address: string; family: number }>) => void;
    const stalledDns = new Promise<Array<{ address: string; family: number }>>((resolve) => {
      releaseDns = resolve;
    });

    const sidecar = new SandboxEgressSidecar({
      leaseId: "sbx-connect-wire-1",
      egressAllow: ["slow.example.com"],
      maxConcurrentConnections: 1,
      connectTimeoutMs: 40,
      dnsLookup: () => stalledDns,
    });

    const written: string[] = [];
    const fakeSock = Object.assign(new EventEmitter(), {
      destroyed: false,
      end(chunk?: string) {
        if (chunk) written.push(chunk);
        this.destroyed = true;
        this.emit("close");
      },
      write(chunk: string) {
        written.push(chunk);
        return true;
      },
      destroy() {
        this.destroyed = true;
        this.emit("close");
      },
    }) as unknown as Socket;

    const connectDone = sidecar.handleConnect({ url: "slow.example.com:443" }, fakeSock);

    // While stalled in DNS, the single admission slot is occupied (second call gets 429).
    expect((await sidecar.dispatchHttp({ method: "GET", url: "/health" })).status).toBe(429);

    // After the 40ms connect deadline expires during DNS, 504 is written and the slot is released!
    await connectDone;
    expect(written.join("")).toContain("504 Gateway Timeout");
    expect((await sidecar.dispatchHttp({ method: "GET", url: "/health" })).status).toBe(200);

    // Late DNS completion after timeout must not crash or open sockets.
    releaseDns([{ address: "198.51.100.99", family: 4 }]);
    await new Promise((r) => setTimeout(r, 10));

    // Early client disconnect BEFORE the timeout must settle handleConnect immediately
    // while DNS is still blocked, releasing the admission slot with zero leaked waits.
    let releaseDns2!: (records: Array<{ address: string; family: number }>) => void;
    const stalledDns2 = new Promise<Array<{ address: string; family: number }>>((resolve) => {
      releaseDns2 = resolve;
    });
    const sidecar2 = new SandboxEgressSidecar({
      leaseId: "sbx-connect-wire-2",
      egressAllow: ["slow.example.com"],
      maxConcurrentConnections: 1,
      connectTimeoutMs: 5_000,
      dnsLookup: () => stalledDns2,
    });
    const earlySock = Object.assign(new EventEmitter(), {
      destroyed: false,
      end() {
        this.destroyed = true;
        this.emit("close");
      },
      write() {
        return true;
      },
      destroy() {
        this.destroyed = true;
        this.emit("close");
      },
    }) as unknown as Socket;

    const earlyConnectDone = sidecar2.handleConnect({ url: "slow.example.com:443" }, earlySock);
    expect((await sidecar2.dispatchHttp({ method: "GET", url: "/health" })).status).toBe(429);

    // Client disconnects while DNS is still pending; handler MUST resolve immediately without waiting for timeout or DNS.
    earlySock.destroy();
    const settled = await Promise.race([
      earlyConnectDone.then(() => "settled" as const),
      new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 100)),
    ]);
    expect(settled).toBe("settled");
    expect((await sidecar2.dispatchHttp({ method: "GET", url: "/health" })).status).toBe(200);

    releaseDns2([{ address: "198.51.100.100", family: 4 }]);
    await new Promise((r) => setTimeout(r, 10));
  });
});

describe("OciSandboxProvider egress sidecar provisioning", () => {
  test("creates --internal network + sidecar + private socket mount ONLY on sidecar, revokes bridge immediately on stop() even when workspace is retained, and rolls back on failure", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scout-oci-sidecar-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await chmod(dir, 0o700);
    const sockPath = join(dir, "bridge.sock");

    let activeSidecar: SandboxEgressSidecar | null = null;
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
        prepareAuthBridge: async (spec) => {
          activeSidecar = new SandboxEgressSidecar({
            leaseId: spec.leaseId,
            bindSocketPath: sockPath,
          });
          await activeSidecar.start();
          return {
            hostSocketPath: sockPath,
            cleanup: async () => {
              bridgeCleaned += 1;
              await activeSidecar?.stop();
            },
          };
        },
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
        if (args.includes("inspect") && args.includes("ctr-sidecar-456")) {
          return { stdout: "true|0|running\n", stderr: "", exitCode: 0 };
        }
        if (args.includes("exec") && args.includes("ctr-sidecar-456")) {
          return { stdout: `${JSON.stringify({ ok: true, leaseId: "sbx-oci-1" })}\n__SCOUT_HTTP_STATUS__:200`, stderr: "", exitCode: 0 };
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
    expect(caps.credentials.value).toEqual(["proxied"]);
    expect(caps.credentials.enforcement.trust).toBe("enforced");

    const handle = await oci.create(spec);
    expect(existsSync(sockPath)).toBe(true);
    expect(handle.networkId).toBe("net-internal-123");
    expect(handle.sidecarResourceId).toBe("ctr-sidecar-456");
    // Bridge-mode sidecar MUST NOT attach to the shared outbound network (Unix socket is its sole upstream).
    expect(commands.some((c) => c.includes("network") && c.includes("connect"))).toBe(false);
    expect(handle.sidecarEnv).toMatchObject({
      HTTP_PROXY: "http://scout-egress:18080",
      HTTPS_PROXY: "http://scout-egress:18080",
      ANTHROPIC_BASE_URL: "http://scout-egress:18080/proxy/anthropic",
      OPENSCOUT_TALKBACK_URL: "http://scout-egress:18080/talkback",
    });

    // Preserving a dirty workspace (stop WITHOUT destroy) MUST still revoke & close the host Unix socket listener!
    await oci.stop(handle, "capture_failed");
    expect(bridgeCleaned).toBe(1);
    expect(existsSync(sockPath)).toBe(false);

    // Subsequent destroy is idempotent on bridge cleanup and removes sidecar + network.
    await oci.destroy(handle, { keepVolumes: true });
    expect(bridgeCleaned).toBe(1);
    expect(commands.some((c) => c.includes("rm") && c.includes("ctr-sidecar-456"))).toBe(true);
    expect(commands.some((c) => c.includes("network") && c.includes("rm") && c.includes("net-internal-123"))).toBe(true);

    // Rollback on harness start failure removes harness, sidecar, network, and stops the Unix listener.
    commands.length = 0;
    failHarnessStart = true;
    await expect(oci.create(spec)).rejects.toThrow("Failed to start OCI sandbox container");
    expect(bridgeCleaned).toBe(2);
    expect(existsSync(sockPath)).toBe(false);
    expect(commands.some((c) => c.includes("rm") && c.includes("ctr-harness-789"))).toBe(true);
    expect(commands.some((c) => c.includes("rm") && c.includes("ctr-sidecar-456"))).toBe(true);
    expect(commands.some((c) => c.includes("network") && c.includes("rm") && c.includes("net-internal-123"))).toBe(true);
  });

  test("refuses bridge socket inside harnessHomeHostDir, refuses talkback without auth bridge, and keeps proxied declared-only without bridge", async () => {
    const dir = await mkdtemp(join(tmpdir(), "scout-oci-guard-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const harnessHome = join(dir, "harness-home");
    await mkdir(harnessHome, { mode: 0o700 });
    const badSockPath = join(harnessHome, "bridge.sock");

    const hostSidecar = new SandboxEgressSidecar({
      leaseId: "sbx-bad-sock",
      bindSocketPath: badSockPath,
    });
    await hostSidecar.start();
    cleanups.push(() => hostSidecar.stop());

    const ociBadSock = new OciSandboxProvider({
      defaultContext: "orbstack",
      egressSidecar: {
        image: "ghcr.io/openscout/egress-sidecar@sha256:def456",
        prepareAuthBridge: async () => ({
          hostSocketPath: badSockPath,
          cleanup: async () => {},
        }),
      },
      runCommand: async () => ({ stdout: "id-1\n", stderr: "", exitCode: 0 }),
    });

    // Bridge factory omitting revocation cleanup callback fails closed before allocating OCI resources.
    let allocatedOnMissingCleanup = false;
    const ociMissingCleanup = new OciSandboxProvider({
      defaultContext: "orbstack",
      egressSidecar: {
        image: "ghcr.io/openscout/egress-sidecar@sha256:def456",
        prepareAuthBridge: async () => ({ hostSocketPath: badSockPath } as unknown as { hostSocketPath: string; cleanup: () => Promise<void> }),
      },
      runCommand: async () => {
        allocatedOnMissingCleanup = true;
        return { stdout: "id-1\n", stderr: "", exitCode: 0 };
      },
    });
    await expect(
      ociMissingCleanup.create({
        leaseId: "sbx-missing-cleanup",
        ownerNodeId: "node-1",
        generation: 1,
        profile: "linux-proxied",
        config: {
          provider: "oci",
          image: "ghcr.io/openscout/sandbox@sha256:abc123",
          network: "egress_allowlist",
          egress: ["api.anthropic.com"],
          credentialMode: "proxied",
          proxiedRoutes: [
            {
              id: "anthropic",
              upstreamOrigin: "https://api.anthropic.com",
              auth: { mode: "header", headerName: "x-api-key", envVar: "ANTHROPIC_API_KEY" },
            },
          ],
        },
      }),
    ).rejects.toThrow("must return a revocation cleanup callback");
    expect(allocatedOnMissingCleanup).toBe(false);

    await expect(
      ociBadSock.create({
        leaseId: "sbx-bad-sock",
        ownerNodeId: "node-1",
        generation: 1,
        profile: "linux-proxied",
        harnessHomeHostDir: harnessHome,
        config: {
          provider: "oci",
          image: "ghcr.io/openscout/sandbox@sha256:abc123",
          network: "egress_allowlist",
          egress: ["api.anthropic.com"],
          credentialMode: "proxied",
          proxiedRoutes: [
            {
              id: "anthropic",
              upstreamOrigin: "https://api.anthropic.com",
              auth: { mode: "header", headerName: "x-api-key", envVar: "ANTHROPIC_API_KEY" },
            },
          ],
        },
      }),
    ).rejects.toThrow("must not reside inside harnessHomeHostDir");

    const ociNoBridge = new OciSandboxProvider({
      egressSidecar: { image: "ghcr.io/openscout/egress-sidecar@sha256:def456" },
      runCommand: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
    });
    const proxiedSpec = {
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
    expect((await ociNoBridge.describe(proxiedSpec)).credentials.enforcement.trust).toBe("declared");
    await expect(ociNoBridge.create(proxiedSpec)).rejects.toThrow("requires a configured sidecar auth bridge");

    // Talk-back on allowlisted internal network without auth bridge also fails closed instead of handing out host loopback.
    await expect(
      ociNoBridge.create({
        leaseId: "sbx-no-tb-bridge",
        ownerNodeId: "node-1",
        generation: 1,
        profile: "linux-allowlist",
        talkbackUrl: "http://127.0.0.1:45555",
        config: {
          provider: "oci",
          image: "ghcr.io/openscout/sandbox@sha256:abc123",
          network: "egress_allowlist",
          egress: ["api.anthropic.com"],
          credentialMode: "sandbox_signin",
        },
      }),
    ).rejects.toThrow("without a configured sidecar auth bridge");
  });

  test("standalone allowlist sidecar pins OPENSCOUT_EGRESS_BIND_ALIAS and Linux bridge mode handles rootful, rootless, and userns-remap engines", async () => {
    // 1. Standalone allowlist-only mode connects outbound network AND passes OPENSCOUT_EGRESS_BIND_ALIAS=scout-egress.
    const standaloneCmds: string[][] = [];
    const ociStandalone = new OciSandboxProvider({
      defaultContext: "orbstack",
      hostPlatform: "darwin",
      hostArch: "arm64",
      egressSidecar: {
        image: "ghcr.io/openscout/egress-sidecar@sha256:def456",
        listenPort: 18080,
      },
      runCommand: async (_bin, args) => {
        standaloneCmds.push([...args]);
        if (args.includes("network") && args.includes("create")) return { stdout: "net-int-1\n", stderr: "", exitCode: 0 };
        if (args.includes("create") && args.some((a) => a.includes("role=sidecar"))) return { stdout: "ctr-sc-1\n", stderr: "", exitCode: 0 };
        if (args.includes("create") && args.some((a) => a.includes("role=harness"))) return { stdout: "ctr-h-1\n", stderr: "", exitCode: 0 };
        if (args.includes("inspect") && args.includes("ctr-sc-1")) return { stdout: "true|0|running\n", stderr: "", exitCode: 0 };
        if (args.includes("exec") && args.includes("ctr-sc-1")) {
          return { stdout: `${JSON.stringify({ ok: true, leaseId: "sbx-standalone-1" })}\n__SCOUT_HTTP_STATUS__:200`, stderr: "", exitCode: 0 };
        }
        return { stdout: "ok\n", stderr: "", exitCode: 0 };
      },
    });
    await ociStandalone.create({
      leaseId: "sbx-standalone-1",
      ownerNodeId: "node-1",
      generation: 1,
      profile: "linux-allowlist",
      config: {
        provider: "oci",
        image: "ghcr.io/openscout/sandbox@sha256:abc123",
        network: "egress_allowlist",
        egress: ["api.anthropic.com"],
        credentialMode: "none",
      },
    });
    const scCreate = standaloneCmds.find((c) => c.includes("create") && c.some((a) => a.includes("role=sidecar")));
    expect(scCreate).toBeDefined();
    expect(scCreate).toContain("OPENSCOUT_EGRESS_BIND_ALIAS=scout-egress");
    expect(standaloneCmds.some((c) => c.includes("network") && c.includes("connect") && c.includes("bridge"))).toBe(true);

    // 2. Linux bridge UID mapping across rootful, rootless, and userns-remap engines.
    const dir = await mkdtemp(join(tmpdir(), "scout-oci-linux-uid-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await chmod(dir, 0o700);
    const sockPath = join(dir, "bridge.sock");
    const hostSidecar = new SandboxEgressSidecar({
      leaseId: "sbx-linux-uid",
      bindSocketPath: sockPath,
    });
    await hostSidecar.start();
    cleanups.push(() => hostSidecar.stop());

    const makeLinuxOci = (securityOptions: string[], captured: string[][]) =>
      new OciSandboxProvider({
        defaultContext: "default",
        hostPlatform: "linux",
        hostArch: "x64",
        egressSidecar: {
          image: "ghcr.io/openscout/egress-sidecar@sha256:def456",
          prepareAuthBridge: async () => ({
            hostSocketPath: sockPath,
            cleanup: async () => {},
          }),
        },
        runCommand: async (_bin, args) => {
          captured.push([...args]);
          if (args.includes("info")) return { stdout: JSON.stringify(securityOptions), stderr: "", exitCode: 0 };
          if (args.includes("network") && args.includes("create")) return { stdout: "net-linux-1\n", stderr: "", exitCode: 0 };
          if (args.includes("create") && args.some((a) => a.includes("role=sidecar"))) return { stdout: "ctr-sc-linux\n", stderr: "", exitCode: 0 };
          if (args.includes("create") && args.some((a) => a.includes("role=harness"))) return { stdout: "ctr-h-linux\n", stderr: "", exitCode: 0 };
          if (args.includes("inspect") && args.includes("ctr-sc-linux")) return { stdout: "true|0|running\n", stderr: "", exitCode: 0 };
          if (args.includes("exec") && args.includes("ctr-sc-linux")) {
            return { stdout: `${JSON.stringify({ ok: true, leaseId: "sbx-linux-uid" })}\n__SCOUT_HTTP_STATUS__:200`, stderr: "", exitCode: 0 };
          }
          return { stdout: "ok\n", stderr: "", exitCode: 0 };
        },
      });

    const linuxSpec = {
      leaseId: "sbx-linux-uid",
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

    // Rootless Docker -> container UID 0:0 maps to host user owning 0600 socket.
    const rootlessCmds: string[][] = [];
    await makeLinuxOci(["name=seccomp,profile=builtin", "name=rootless"], rootlessCmds).create(linuxSpec);
    const rootlessSc = rootlessCmds.find((c) => c.includes("create") && c.some((a) => a.includes("role=sidecar")))!;
    const rootlessUserIdx = rootlessSc.indexOf("--user");
    expect(rootlessUserIdx).toBeGreaterThan(-1);
    expect(rootlessSc[rootlessUserIdx + 1]).toBe("0:0");
    expect(rootlessCmds.some((c) => c.includes("network") && c.includes("connect"))).toBe(false);

    // Rootful Linux Docker -> host uid:gid.
    const rootfulCmds: string[][] = [];
    await makeLinuxOci(["name=seccomp,profile=builtin"], rootfulCmds).create(linuxSpec);
    const rootfulSc = rootfulCmds.find((c) => c.includes("create") && c.some((a) => a.includes("role=sidecar")))!;
    const rootfulUserIdx = rootfulSc.indexOf("--user");
    expect(rootfulUserIdx).toBeGreaterThan(-1);
    expect(rootfulSc[rootfulUserIdx + 1]).toBe(`${process.getuid!()}:${process.getgid!()}`);

    // Rootful userns-remap -> fails closed before creating sidecar container.
    const usernsCmds: string[][] = [];
    await expect(
      makeLinuxOci(["name=seccomp,profile=builtin", "name=userns"], usernsCmds).create(linuxSpec),
    ).rejects.toThrow(/userns-remap/);
    expect(usernsCmds.some((c) => c.includes("create") && c.some((a) => a.includes("role=sidecar")))).toBe(false);

    // 3. Detached `docker start` returns 0, but sidecar entrypoint exits before listening
    // (e.g. Unix bridge EACCES) -> create() detects early exit, surfaces diagnostic, and rolls back.
    const crashCmds: string[][] = [];
    let crashBridgeCleaned = 0;
    const ociCrash = new OciSandboxProvider({
      defaultContext: "orbstack",
      hostPlatform: "darwin",
      hostArch: "arm64",
      sidecarReadyTimeoutMs: 500,
      sidecarReadyPollMs: 10,
      egressSidecar: {
        image: "ghcr.io/openscout/egress-sidecar@sha256:def456",
        prepareAuthBridge: async () => ({
          hostSocketPath: sockPath,
          cleanup: async () => {
            crashBridgeCleaned += 1;
          },
        }),
      },
      runCommand: async (_bin, args) => {
        crashCmds.push([...args]);
        if (args.includes("network") && args.includes("create")) return { stdout: "net-crash-1\n", stderr: "", exitCode: 0 };
        if (args.includes("create") && args.some((a) => a.includes("role=sidecar"))) return { stdout: "ctr-sc-crash\n", stderr: "", exitCode: 0 };
        if (args.includes("start") && args.includes("ctr-sc-crash")) return { stdout: "ctr-sc-crash\n", stderr: "", exitCode: 0 };
        if (args.includes("inspect") && args.includes("ctr-sc-crash")) return { stdout: "false|1|exited\n", stderr: "", exitCode: 0 };
        if (args.includes("logs") && args.includes("ctr-sc-crash")) {
          return {
            stdout: "",
            stderr: `${JSON.stringify({ service: "scout-egress-sidecar", event: "fatal", message: "Bridge socket at /run/scout-sidecar/bridge.sock rejected connection: EACCES" })}\n`,
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });
    await expect(ociCrash.create(linuxSpec)).rejects.toThrow(/exited before listening.*rejected connection: EACCES/);
    expect(crashBridgeCleaned).toBe(1);
    expect(crashCmds.some((c) => c.includes("rm") && c.includes("ctr-sc-crash"))).toBe(true);
    expect(crashCmds.some((c) => c.includes("network") && c.includes("rm") && c.includes("net-crash-1"))).toBe(true);
    expect(crashCmds.some((c) => c.includes("create") && c.some((a) => a.includes("role=harness")))).toBe(false);

    // 4. Healthy sidecar with Docker `none` logging driver (empty `docker logs`) succeeds via `/health` probe.
    const noLogCmds: string[][] = [];
    const ociNoLogs = new OciSandboxProvider({
      defaultContext: "orbstack",
      hostPlatform: "darwin",
      hostArch: "arm64",
      sidecarReadyTimeoutMs: 500,
      sidecarReadyPollMs: 10,
      egressSidecar: {
        image: "ghcr.io/openscout/egress-sidecar@sha256:def456",
        listenPort: 18080,
        prepareAuthBridge: async () => ({
          hostSocketPath: sockPath,
          cleanup: async () => {},
        }),
      },
      runCommand: async (_bin, args) => {
        noLogCmds.push([...args]);
        if (args.includes("network") && args.includes("create")) return { stdout: "net-nolog-1\n", stderr: "", exitCode: 0 };
        if (args.includes("create") && args.some((a) => a.includes("role=sidecar"))) return { stdout: "ctr-sc-nolog\n", stderr: "", exitCode: 0 };
        if (args.includes("create") && args.some((a) => a.includes("role=harness"))) return { stdout: "ctr-h-nolog\n", stderr: "", exitCode: 0 };
        if (args.includes("inspect") && args.includes("ctr-sc-nolog")) return { stdout: "true|0|running\n", stderr: "", exitCode: 0 };
        if (args.includes("logs") && args.includes("ctr-sc-nolog")) return { stdout: "", stderr: "", exitCode: 0 };
        if (args.includes("exec") && args.includes("ctr-sc-nolog")) {
          expect(args).toContain("http://scout-egress:18080/health");
          return { stdout: `${JSON.stringify({ ok: true, leaseId: "sbx-linux-uid" })}\n__SCOUT_HTTP_STATUS__:200`, stderr: "", exitCode: 0 };
        }
        return { stdout: "ok\n", stderr: "", exitCode: 0 };
      },
    });
    const noLogHandle = await ociNoLogs.create(linuxSpec);
    expect(noLogHandle.sidecarResourceId).toBe("ctr-sc-nolog");
    expect(noLogCmds.some((c) => c.includes("exec") && c.includes("http://scout-egress:18080/health"))).toBe(true);
    expect(noLogCmds.some((c) => c.includes("logs"))).toBe(false);

    // 4b. Mismatched top-level `leaseId` in `/health` JSON MUST be rejected even with HTTP 200.
    const mismatchCmds: string[][] = [];
    let mismatchBridgeCleaned = 0;
    let mismatchClock = 1_000;
    const ociMismatch = new OciSandboxProvider({
      defaultContext: "orbstack",
      hostPlatform: "darwin",
      hostArch: "arm64",
      sidecarReadyTimeoutMs: 200,
      sidecarReadyPollMs: 50,
      now: () => mismatchClock,
      sleep: async (ms) => {
        mismatchClock += ms;
      },
      egressSidecar: {
        image: "ghcr.io/openscout/egress-sidecar@sha256:def456",
        listenPort: 18080,
        prepareAuthBridge: async () => ({
          hostSocketPath: sockPath,
          cleanup: async () => {
            mismatchBridgeCleaned += 1;
          },
        }),
      },
      runCommand: async (_bin, args) => {
        mismatchCmds.push([...args]);
        if (args.includes("network") && args.includes("create")) return { stdout: "net-mis-1\n", stderr: "", exitCode: 0 };
        if (args.includes("create") && args.some((a) => a.includes("role=sidecar"))) return { stdout: "ctr-sc-mis\n", stderr: "", exitCode: 0 };
        if (args.includes("inspect") && args.includes("ctr-sc-mis")) return { stdout: "true|0|running||null\n", stderr: "", exitCode: 0 };
        if (args.includes("exec") && args.includes("ctr-sc-mis")) {
          return {
            stdout: `${JSON.stringify({ ok: true, leaseId: "lease-other", previous: "sbx-linux-uid" })}\n__SCOUT_HTTP_STATUS__:200`,
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });
    await expect(ociMismatch.create(linuxSpec)).rejects.toThrow(/did not match expected leaseId/);
    expect(mismatchBridgeCleaned).toBe(1);
    expect(mismatchCmds.some((c) => c.includes("rm") && c.includes("ctr-sc-mis"))).toBe(true);

    // 4c. Same valid JSON body with HTTP 202 Accepted MUST be rejected (strict HTTP 200 across curl/wget/bun/node).
    let status202Clock = 1_000;
    const ociStatus202 = new OciSandboxProvider({
      defaultContext: "orbstack",
      hostPlatform: "darwin",
      hostArch: "arm64",
      sidecarReadyTimeoutMs: 200,
      sidecarReadyPollMs: 50,
      now: () => status202Clock,
      sleep: async (ms) => {
        status202Clock += ms;
      },
      egressSidecar: {
        image: "ghcr.io/openscout/egress-sidecar@sha256:def456",
        listenPort: 18080,
        prepareAuthBridge: async () => ({
          hostSocketPath: sockPath,
          cleanup: async () => {},
        }),
      },
      runCommand: async (_bin, args) => {
        if (args.includes("network") && args.includes("create")) return { stdout: "net-202-1\n", stderr: "", exitCode: 0 };
        if (args.includes("create") && args.some((a) => a.includes("role=sidecar"))) return { stdout: "ctr-sc-202\n", stderr: "", exitCode: 0 };
        if (args.includes("inspect") && args.includes("ctr-sc-202")) return { stdout: "true|0|running||null\n", stderr: "", exitCode: 0 };
        if (args.includes("exec") && args.includes("ctr-sc-202")) {
          return {
            stdout: `${JSON.stringify({ ok: true, leaseId: "sbx-linux-uid" })}\n__SCOUT_HTTP_STATUS__:202`,
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });
    await expect(ociStatus202.create(linuxSpec)).rejects.toThrow(/returned HTTP 202 \(expected 200\)/);

    // 4d. `wget -S` response format (explicit `__SCOUT_HTTP_PROBE__:wget` suffix + anchored status line on stderr)
    // succeeds on 200 and rejects 202 even when a subsequent header value mentions `HTTP/1.1 200`.
    const ociWget200 = new OciSandboxProvider({
      defaultContext: "orbstack",
      hostPlatform: "darwin",
      hostArch: "arm64",
      egressSidecar: {
        image: "ghcr.io/openscout/egress-sidecar@sha256:def456",
        listenPort: 18080,
        prepareAuthBridge: async () => ({ hostSocketPath: sockPath, cleanup: async () => {} }),
      },
      runCommand: async (_bin, args) => {
        if (args.includes("network") && args.includes("create")) return { stdout: "net-w200\n", stderr: "", exitCode: 0 };
        if (args.includes("create") && args.some((a) => a.includes("role=sidecar"))) return { stdout: "ctr-sc-w200\n", stderr: "", exitCode: 0 };
        if (args.includes("create") && args.some((a) => a.includes("role=harness"))) return { stdout: "ctr-h-w200\n", stderr: "", exitCode: 0 };
        if (args.includes("inspect") && args.includes("ctr-sc-w200")) return { stdout: "true|0|running||null\n", stderr: "", exitCode: 0 };
        if (args.includes("exec") && args.includes("ctr-sc-w200")) {
          return {
            stdout: `${JSON.stringify({ ok: true, leaseId: "sbx-linux-uid" })}\n__SCOUT_HTTP_PROBE__:wget`,
            stderr: "  HTTP/1.1 200 OK\n  Content-Type: application/json\n",
            exitCode: 0,
          };
        }
        return { stdout: "ok\n", stderr: "", exitCode: 0 };
      },
    });
    expect((await ociWget200.create(linuxSpec)).sidecarResourceId).toBe("ctr-sc-w200");

    let wget202Clock = 1_000;
    const ociWget202Spoofed = new OciSandboxProvider({
      defaultContext: "orbstack",
      hostPlatform: "darwin",
      hostArch: "arm64",
      sidecarReadyTimeoutMs: 200,
      sidecarReadyPollMs: 50,
      now: () => wget202Clock,
      sleep: async (ms) => {
        wget202Clock += ms;
      },
      egressSidecar: {
        image: "ghcr.io/openscout/egress-sidecar@sha256:def456",
        listenPort: 18080,
        prepareAuthBridge: async () => ({ hostSocketPath: sockPath, cleanup: async () => {} }),
      },
      runCommand: async (_bin, args) => {
        if (args.includes("network") && args.includes("create")) return { stdout: "net-w202\n", stderr: "", exitCode: 0 };
        if (args.includes("create") && args.some((a) => a.includes("role=sidecar"))) return { stdout: "ctr-sc-w202\n", stderr: "", exitCode: 0 };
        if (args.includes("inspect") && args.includes("ctr-sc-w202")) return { stdout: "true|0|running||null\n", stderr: "", exitCode: 0 };
        if (args.includes("exec") && args.includes("ctr-sc-w202")) {
          return {
            stdout: `${JSON.stringify({ ok: true, leaseId: "sbx-linux-uid" })}\n__SCOUT_HTTP_PROBE__:wget`,
            stderr: "  HTTP/1.1 202 Accepted\n  X-Upstream-Note: HTTP/1.1 200 OK\n",
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });
    await expect(ociWget202Spoofed.create(linuxSpec)).rejects.toThrow(/returned HTTP 202 \(expected 200\)/);

    // 5. Distroless non-Bun sidecar with custom 45s Docker HEALTHCHECK (`Interval: 45000000000` JSON ns,
    // `StartPeriod: 0`, ignored `StartInterval: 1000000000`) and disabled logs waits past 35s until healthy at t=46s.
    const distrolessCmds: string[][] = [];
    let simClock = 10_000;
    const ociDistroless = new OciSandboxProvider({
      defaultContext: "orbstack",
      hostPlatform: "darwin",
      hostArch: "arm64",
      sidecarReadyTimeoutMs: 10_000,
      sidecarReadyPollMs: 1_000,
      now: () => simClock,
      sleep: async (ms) => {
        simClock += ms;
      },
      egressSidecar: {
        image: "ghcr.io/example/distroless-proxy@sha256:cafe01",
        listenPort: 18080,
        prepareAuthBridge: async () => ({
          hostSocketPath: sockPath,
          cleanup: async () => {},
        }),
      },
      runCommand: async (_bin, args) => {
        distrolessCmds.push([...args]);
        if (args.includes("network") && args.includes("create")) return { stdout: "net-distro-1\n", stderr: "", exitCode: 0 };
        if (args.includes("create") && args.some((a) => a.includes("role=sidecar"))) return { stdout: "ctr-sc-distro\n", stderr: "", exitCode: 0 };
        if (args.includes("create") && args.some((a) => a.includes("role=harness"))) return { stdout: "ctr-h-distro\n", stderr: "", exitCode: 0 };
        if (args.includes("inspect") && args.includes("ctr-sc-distro")) {
          // 45s Interval in Go JSON nanoseconds; StartPeriod is 0 so StartInterval must be ignored.
          const hcJson = JSON.stringify({ Interval: 45_000_000_000, StartPeriod: 0, StartInterval: 1_000_000_000 });
          const elapsed = simClock - 10_000;
          return {
            stdout: elapsed >= 46_000 ? `true|0|running|healthy|${hcJson}\n` : `true|0|running|starting|${hcJson}\n`,
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "ok\n", stderr: "", exitCode: 0 };
      },
    });
    const distrolessHandle = await ociDistroless.create(linuxSpec);
    expect(distrolessHandle.sidecarResourceId).toBe("ctr-sc-distro");
    expect(simClock - 10_000).toBe(46_000);
    expect(distrolessCmds.some((c) => c.includes("exec"))).toBe(false);
    expect(distrolessCmds.some((c) => c.includes("logs"))).toBe(false);

    // 6. Custom non-Bun image supplying `readyProbeCommand` with disabled logs succeeds using its configured probe.
    const customProbeCmds: string[][] = [];
    const ociCustomProbe = new OciSandboxProvider({
      defaultContext: "orbstack",
      hostPlatform: "darwin",
      hostArch: "arm64",
      sidecarReadyTimeoutMs: 500,
      sidecarReadyPollMs: 5,
      egressSidecar: {
        image: "ghcr.io/example/custom-proxy@sha256:cafe02",
        listenPort: 18080,
        readyProbeCommand: ["/usr/local/bin/proxy-health"],
        prepareAuthBridge: async () => ({
          hostSocketPath: sockPath,
          cleanup: async () => {},
        }),
      },
      runCommand: async (_bin, args) => {
        customProbeCmds.push([...args]);
        if (args.includes("network") && args.includes("create")) return { stdout: "net-custom-1\n", stderr: "", exitCode: 0 };
        if (args.includes("create") && args.some((a) => a.includes("role=sidecar"))) return { stdout: "ctr-sc-custom\n", stderr: "", exitCode: 0 };
        if (args.includes("create") && args.some((a) => a.includes("role=harness"))) return { stdout: "ctr-h-custom\n", stderr: "", exitCode: 0 };
        if (args.includes("inspect") && args.includes("ctr-sc-custom")) return { stdout: "true|0|running|\n", stderr: "", exitCode: 0 };
        if (args.includes("exec") && args.includes("ctr-sc-custom")) {
          expect(args).toContain("/usr/local/bin/proxy-health");
          expect(args).toContain("OPENSCOUT_EGRESS_HEALTH_URL=http://scout-egress:18080/health");
          expect(args).toContain("OPENSCOUT_SANDBOX_LEASE_ID=sbx-linux-uid");
          expect(args).not.toContain("bun");
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        return { stdout: "ok\n", stderr: "", exitCode: 0 };
      },
    });
    const customProbeHandle = await ociCustomProbe.create(linuxSpec);
    expect(customProbeHandle.sidecarResourceId).toBe("ctr-sc-custom");
    expect(customProbeCmds.some((c) => c.includes("logs"))).toBe(false);
  });
});
