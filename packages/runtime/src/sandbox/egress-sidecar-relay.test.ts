import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SandboxEgressSidecar } from "./egress-sidecar.js";
import {
  parseEgressSidecarRelayConfig,
  startEgressSidecarRelay,
  type EgressSidecarRelayHandle,
} from "./egress-sidecar-relay.js";

const tempDirs: string[] = [];
const handlesToStop: Array<{ stop: () => Promise<void> }> = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (handlesToStop.length > 0) {
    const handle = handlesToStop.pop();
    if (handle) {
      await handle.stop().catch(() => {});
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }
});

describe("parseEgressSidecarRelayConfig", () => {
  test("parses bridge mode even when OPENSCOUT_EGRESS_ALLOW is empty", () => {
    const config = parseEgressSidecarRelayConfig({
      OPENSCOUT_SANDBOX_LEASE_ID: "lease-bridge-1",
      OPENSCOUT_EGRESS_PORT: "18080",
      OPENSCOUT_EGRESS_ALLOW: "",
      OPENSCOUT_SIDECAR_BRIDGE_SOCKET: "/run/scout-sidecar/bridge.sock",
    });

    expect(config).toEqual({
      mode: "bridge",
      leaseId: "lease-bridge-1",
      bindHost: "0.0.0.0",
      listenPort: 18080,
      bridgeSocketPath: "/run/scout-sidecar/bridge.sock",
      maxConcurrentConnections: 64,
      idleTimeoutMs: 60_000,
      connectTimeoutMs: 10_000,
    });
  });

  test("parses standalone allowlist-only mode with normalized deduplicated hosts", () => {
    const config = parseEgressSidecarRelayConfig({
      OPENSCOUT_SANDBOX_LEASE_ID: "lease-standalone-1",
      OPENSCOUT_EGRESS_BIND_HOST: "127.0.0.1",
      OPENSCOUT_EGRESS_PORT: "18181",
      OPENSCOUT_EGRESS_ALLOW: "API.ANTHROPIC.COM, registry.npmjs.org:443, api.anthropic.com",
      OPENSCOUT_EGRESS_MAX_CONNECTIONS: "16",
    });

    expect(config).toEqual({
      mode: "standalone",
      leaseId: "lease-standalone-1",
      bindHost: "127.0.0.1",
      listenPort: 18181,
      egressAllow: ["api.anthropic.com", "registry.npmjs.org:443"],
      maxConcurrentConnections: 16,
      idleTimeoutMs: 60_000,
      connectTimeoutMs: 10_000,
    });
  });

  test("fails closed on missing bridge socket and empty allowlist or unsafe inputs", () => {
    expect(() => parseEgressSidecarRelayConfig({
      OPENSCOUT_SANDBOX_LEASE_ID: "lease-1",
    })).toThrow(/without OPENSCOUT_SIDECAR_BRIDGE_SOCKET/i);

    expect(() => parseEgressSidecarRelayConfig({
      OPENSCOUT_EGRESS_ALLOW: "api.anthropic.com",
    })).toThrow(/OPENSCOUT_SANDBOX_LEASE_ID/i);

    expect(() => parseEgressSidecarRelayConfig({
      OPENSCOUT_SANDBOX_LEASE_ID: "lease-1",
      OPENSCOUT_EGRESS_PORT: "0",
      OPENSCOUT_EGRESS_ALLOW: "api.anthropic.com",
    })).toThrow(/OPENSCOUT_EGRESS_PORT/i);

    expect(() => parseEgressSidecarRelayConfig({
      OPENSCOUT_SANDBOX_LEASE_ID: "lease-1",
      OPENSCOUT_SIDECAR_BRIDGE_SOCKET: "relative/bridge.sock",
    })).toThrow(/OPENSCOUT_SIDECAR_BRIDGE_SOCKET/i);

    expect(() => parseEgressSidecarRelayConfig({
      OPENSCOUT_SANDBOX_LEASE_ID: "lease-1",
      OPENSCOUT_SIDECAR_BRIDGE_SOCKET: "/run/../etc/passwd",
    })).toThrow(/OPENSCOUT_SIDECAR_BRIDGE_SOCKET/i);

    expect(() => parseEgressSidecarRelayConfig({
      OPENSCOUT_SANDBOX_LEASE_ID: "lease-1",
      OPENSCOUT_EGRESS_ALLOW: "127.0.0.1",
    })).toThrow(/OPENSCOUT_EGRESS_ALLOW/i);

    expect(() => parseEgressSidecarRelayConfig({
      OPENSCOUT_SANDBOX_LEASE_ID: "lease-1",
      OPENSCOUT_EGRESS_ALLOW: "*.anthropic.com",
    })).toThrow(/OPENSCOUT_EGRESS_ALLOW/i);
  });
});

describe("startEgressSidecarRelay", () => {
  test("bridge mode relays proxied auth routes and talkback over the host Unix socket", async () => {
    const dir = await makeTempDir("scout-relay-bridge-");
    const sockDir = join(dir, "sock");
    await mkdir(sockDir, { mode: 0o700 });
    await chmod(sockDir, 0o700);
    const sockPath = join(sockDir, "auth.sock");

    const capturedHeaders: Array<Record<string, string>> = [];
    const hostSidecar = new SandboxEgressSidecar({
      leaseId: "lease-relay-1",
      egressAllow: ["api.anthropic.com"],
      proxiedRoutes: [
        {
          id: "llm",
          upstreamOrigin: "https://api.anthropic.com",
          baseUrlEnvVar: "ANTHROPIC_BASE_URL",
          auth: {
            mode: "header",
            headerName: "x-api-key",
            envVar: "ANTHROPIC_API_KEY",
          },
        },
      ],
      resolveHostSecret: (name) => (name === "ANTHROPIC_API_KEY" ? "sk-host-only-secret" : undefined),
      dispatchTalkback: async (req) => ({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({ ok: true, method: req.method, path: req.path }),
      }),
      dnsLookup: async () => [{ address: "198.51.100.10", family: 4 }],
      pinnedHttpsTransport: async (input) => {
        capturedHeaders.push(input.headers);
        return {
          status: 200,
          headers: { "content-type": "application/json" },
          body: Buffer.from(JSON.stringify({ proxied: true, targetIp: input.targetIp })),
        };
      },
      bindSocketPath: sockPath,
    });
    handlesToStop.push(hostSidecar);
    await hostSidecar.start();

    const relay: EgressSidecarRelayHandle = await startEgressSidecarRelay({
      mode: "bridge",
      leaseId: "lease-relay-1",
      bindHost: "127.0.0.1",
      listenPort: 0,
      bridgeSocketPath: sockPath,
      maxConcurrentConnections: 4,
      idleTimeoutMs: 10_000,
      connectTimeoutMs: 5_000,
    });
    handlesToStop.push(relay);

    // 1. Proxied route injects host secret and strips sandbox-supplied auth headers.
    const proxyRes = await fetch(`http://127.0.0.1:${relay.port}/proxy/llm/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer forged-sandbox-token",
        "x-api-key": "forged-sandbox-key",
      },
      body: JSON.stringify({ hello: "world" }),
    });
    expect(proxyRes.status).toBe(200);
    const proxyJson = await proxyRes.json() as { proxied: boolean; targetIp: string };
    expect(proxyJson).toEqual({ proxied: true, targetIp: "198.51.100.10" });
    expect(capturedHeaders).toHaveLength(1);
    expect(capturedHeaders[0]?.["x-api-key"]).toBe("sk-host-only-secret");
    expect(capturedHeaders[0]?.authorization).toBeUndefined();

    // 2. Talkback route is bridged through the Unix socket.
    const tbRes = await fetch(`http://127.0.0.1:${relay.port}/talkback/status`);
    expect(tbRes.status).toBe(200);
    const tbJson = await tbRes.json() as { ok: boolean; method: string; path: string };
    expect(tbJson).toEqual({ ok: true, method: "GET", path: "/status" });

    // 3. Stopping the relay closes cleanly.
    await relay.stop();
    expect(relay.activeConnections()).toBe(0);
  });

  test("bridge mode refuses symlinked or regular-file bridge paths", async () => {
    const dir = await makeTempDir("scout-relay-bad-sock-");
    const regularFile = join(dir, "not-a-socket");
    await writeFile(regularFile, "nope");
    const sym = join(dir, "link.sock");
    await symlink(regularFile, sym);

    await expect(startEgressSidecarRelay({
      mode: "bridge",
      leaseId: "lease-bad-1",
      bindHost: "127.0.0.1",
      listenPort: 0,
      bridgeSocketPath: regularFile,
      maxConcurrentConnections: 4,
      idleTimeoutMs: 10_000,
      connectTimeoutMs: 5_000,
    })).rejects.toThrow(/non-socket|symlink/i);

    await expect(startEgressSidecarRelay({
      mode: "bridge",
      leaseId: "lease-bad-2",
      bindHost: "127.0.0.1",
      listenPort: 0,
      bridgeSocketPath: sym,
      maxConcurrentConnections: 4,
      idleTimeoutMs: 10_000,
      connectTimeoutMs: 5_000,
    })).rejects.toThrow(/non-socket|symlink/i);
  });

  test("bridge mode enforces maxConcurrentConnections admission cap with 503", async () => {
    const dir = await makeTempDir("scout-relay-cap-");
    const sockDir = join(dir, "sock");
    await mkdir(sockDir, { mode: 0o700 });
    await chmod(sockDir, 0o700);
    const sockPath = join(sockDir, "auth.sock");

    const hostSidecar = new SandboxEgressSidecar({
      leaseId: "lease-cap-1",
      egressAllow: ["api.anthropic.com"],
      bindSocketPath: sockPath,
    });
    handlesToStop.push(hostSidecar);
    await hostSidecar.start();

    const relay = await startEgressSidecarRelay({
      mode: "bridge",
      leaseId: "lease-cap-1",
      bindHost: "127.0.0.1",
      listenPort: 0,
      bridgeSocketPath: sockPath,
      maxConcurrentConnections: 1,
      idleTimeoutMs: 10_000,
      connectTimeoutMs: 5_000,
    });
    handlesToStop.push(relay);

    // Hold the single allowed connection open.
    const held = netConnect({ host: "127.0.0.1", port: relay.port });
    await new Promise<void>((resolve, reject) => {
      held.once("connect", () => resolve());
      held.once("error", reject);
    });
    // Wait briefly so the server accepts and tracks the first socket.
    await new Promise((r) => setTimeout(r, 30));
    expect(relay.activeConnections()).toBe(1);

    // Second concurrent connection must be rejected with 503.
    const secondRes = await fetch(`http://127.0.0.1:${relay.port}/talkback/status`);
    expect(secondRes.status).toBe(503);

    held.destroy();
    await relay.stop();
  });

  test("standalone mode enforces allowlist and exposes zero proxied or talkback routes", async () => {
    const relay = await startEgressSidecarRelay(
      {
        mode: "standalone",
        leaseId: "lease-standalone-1",
        bindHost: "127.0.0.1",
        listenPort: 0,
        egressAllow: ["api.anthropic.com"],
        maxConcurrentConnections: 8,
        idleTimeoutMs: 10_000,
        connectTimeoutMs: 5_000,
      },
      {
        dnsLookup: async () => [{ address: "198.51.100.20", family: 4 }],
      },
    );
    handlesToStop.push(relay);

    // Non-allowlisted forward proxy request is denied (403).
    const denied = await new Promise<string>((resolve, reject) => {
      const sock = netConnect({ host: "127.0.0.1", port: relay.port }, () => {
        sock.write("CONNECT evil.example.com:443 HTTP/1.1\r\nHost: evil.example.com:443\r\n\r\n");
      });
      let data = "";
      sock.on("data", (chunk) => {
        data += chunk.toString("utf8");
      });
      sock.on("end", () => resolve(data));
      sock.on("close", () => resolve(data));
      sock.on("error", reject);
    });
    expect(denied).toContain("403");

    // No proxied routes or talkback are configured in standalone mode.
    const proxyRes = await fetch(`http://127.0.0.1:${relay.port}/proxy/llm/v1/messages`);
    expect(proxyRes.status).toBe(404);
    const tbRes = await fetch(`http://127.0.0.1:${relay.port}/talkback/status`);
    expect(tbRes.status).toBe(404);
  });
});
