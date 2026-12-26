import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { connect as netConnect, createServer as netCreateServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SandboxEgressSidecar } from "./egress-sidecar.js";
import {
  parseEgressSidecarRelayConfig,
  resolveLeaseBindHost,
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

  test("standalone mode with bindAlias binds strictly to the lease interface IP and fails closed on unresolved/ambiguous aliases", async () => {
    const relay = await startEgressSidecarRelay(
      {
        mode: "standalone",
        leaseId: "lease-alias-1",
        bindHost: "0.0.0.0",
        bindAlias: "scout-egress",
        listenPort: 0,
        egressAllow: ["api.anthropic.com"],
        maxConcurrentConnections: 8,
        idleTimeoutMs: 10_000,
        connectTimeoutMs: 5_000,
      },
      {
        dnsLookup: async (host) => {
          if (host === "scout-egress") {
            return [{ address: "127.0.0.1", family: 4 }];
          }
          return [{ address: "198.51.100.20", family: 4 }];
        },
        networkInterfaces: () => ({
          eth0: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "127.0.0.1/8" }],
          eth1: [{ address: "192.0.2.50", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:01", internal: false, cidr: "192.0.2.50/24" }],
        }),
      },
    );
    handlesToStop.push(relay);

    // Must bind strictly to the lease-facing IP, never 0.0.0.0 or the outbound NIC.
    expect(relay.bindHost).toBe("127.0.0.1");
    const healthRes = await fetch(`http://127.0.0.1:${relay.port}/health`);
    expect(healthRes.status).toBe(200);

    // Unrelated alias IP not owned by a local interface MUST fail closed (no 0.0.0.0 fallback).
    await expect(
      resolveLeaseBindHost(
        { bindHost: "0.0.0.0", bindAlias: "scout-egress" },
        {
          dnsLookup: async () => [{ address: "198.51.100.99", family: 4 }],
          networkInterfaces: () => ({
            eth0: [{ address: "172.20.0.2", netmask: "255.255.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "172.20.0.2/16" }],
          }),
        },
      ),
    ).rejects.toThrow(/must resolve to exactly one local interface address/);

    // Ambiguous alias matching two local interfaces MUST also fail closed.
    await expect(
      resolveLeaseBindHost(
        { bindHost: "0.0.0.0", bindAlias: "scout-egress" },
        {
          dnsLookup: async () => [
            { address: "172.20.0.2", family: 4 },
            { address: "172.17.0.2", family: 4 },
          ],
          networkInterfaces: () => ({
            eth0: [{ address: "172.20.0.2", netmask: "255.255.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "172.20.0.2/16" }],
            eth1: [{ address: "172.17.0.2", netmask: "255.255.0.0", family: "IPv4", mac: "00:00:00:00:00:01", internal: false, cidr: "172.17.0.2/16" }],
          }),
        },
      ),
    ).rejects.toThrow(/must resolve to exactly one local interface address/);

    // Explicit non-wildcard bindHost MUST NOT bypass bindAlias resolution or conflict with the resolved lease IP.
    await expect(
      resolveLeaseBindHost(
        { bindHost: "192.0.2.2", bindAlias: "scout-egress" },
        {
          dnsLookup: async () => {
            throw new Error("ENOTFOUND");
          },
          networkInterfaces: () => ({
            eth0: [{ address: "172.20.0.2", netmask: "255.255.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "172.20.0.2/16" }],
          }),
        },
      ),
    ).rejects.toThrow(/Failed to resolve OPENSCOUT_EGRESS_BIND_ALIAS/);

    await expect(
      resolveLeaseBindHost(
        { bindHost: "192.0.2.2", bindAlias: "scout-egress" },
        {
          dnsLookup: async () => [{ address: "172.20.0.2", family: 4 }],
          networkInterfaces: () => ({
            eth0: [{ address: "172.20.0.2", netmask: "255.255.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "172.20.0.2/16" }],
            eth1: [{ address: "192.0.2.2", netmask: "255.255.255.0", family: "IPv4", mac: "00:00:00:00:00:01", internal: false, cidr: "192.0.2.2/24" }],
          }),
        },
      ),
    ).rejects.toThrow(/Conflicting OPENSCOUT_EGRESS_BIND_HOST/);

    // Explicit bindHost matching the resolved lease IP is permitted.
    await expect(
      resolveLeaseBindHost(
        { bindHost: "172.20.0.2", bindAlias: "scout-egress" },
        {
          dnsLookup: async () => [{ address: "172.20.0.2", family: 4 }],
          networkInterfaces: () => ({
            eth0: [{ address: "172.20.0.2", netmask: "255.255.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: "172.20.0.2/16" }],
          }),
        },
      ),
    ).resolves.toBe("172.20.0.2");
  });

  test("bridge mode probes Unix socket connectivity before reporting ready (fails fast on EACCES/unconnectable socket)", async () => {
    const dir = await makeTempDir("scout-relay-probe-");
    const sockPath = join(dir, "unreadable.sock");
    const unixServer = netCreateServer((s) => s.end());
    await new Promise<void>((resolve) => unixServer.listen(sockPath, resolve));
    handlesToStop.push({
      stop: () => new Promise<void>((resolve) => unixServer.close(() => resolve())),
    });

    if (process.platform !== "win32") {
      await chmod(sockPath, 0o000);
      try {
        await expect(startEgressSidecarRelay({
          mode: "bridge",
          leaseId: "lease-eacces",
          bindHost: "127.0.0.1",
          listenPort: 0,
          bridgeSocketPath: sockPath,
          maxConcurrentConnections: 4,
          idleTimeoutMs: 10_000,
          connectTimeoutMs: 2_000,
        })).rejects.toThrow(/rejected connection/i);
      } finally {
        await chmod(sockPath, 0o600).catch(() => {});
      }
    }
  });

  test("bridge mode preserves symmetric half-close in both FIN orders and drains slow readers cleanly", async () => {
    const dir = await makeTempDir("scout-relay-halfclose-");
    const sockPath = join(dir, "echo.sock");

    const receivedAfterUpstreamFin: string[] = [];
    const payloadSize = 256 * 1024;
    const largePayload = Buffer.alloc(payloadSize, 0x61); // 'a' * 256KB

    const unixServer = netCreateServer({ allowHalfOpen: true }, (sock) => {
      let modeHeader = "";
      let mode: "upstream_fin_first" | "client_fin_first" | "slow_reader" | null = null;
      let rest = "";

      sock.on("data", (chunk) => {
        const text = chunk.toString("utf8");
        if (!mode) {
          modeHeader += text;
          const nl = modeHeader.indexOf("\n");
          if (nl < 0) return;
          const cmd = modeHeader.slice(0, nl).trim();
          rest = modeHeader.slice(nl + 1);
          if (cmd === "UPSTREAM_FIN_FIRST") {
            mode = "upstream_fin_first";
            // Upstream immediately writes its response and sends FIN while continuing to read client bytes.
            sock.end("UPSTREAM_DONE\n");
          } else if (cmd === "CLIENT_FIN_FIRST") {
            mode = "client_fin_first";
          } else if (cmd === "SLOW_READER") {
            mode = "slow_reader";
            sock.end(largePayload);
          }
        } else if (mode === "upstream_fin_first") {
          rest += text;
        } else if (mode === "client_fin_first") {
          rest += text;
        }
      });

      sock.on("end", () => {
        if (mode === null && modeHeader === "") {
          // The readiness probe connects and sends no data. With allowHalfOpen,
          // the fixture must finish its side too or server.close() waits forever.
          sock.end();
        } else if (mode === "upstream_fin_first") {
          receivedAfterUpstreamFin.push(rest);
        } else if (mode === "client_fin_first") {
          sock.end(`ECHO:${rest}`);
        } else if (!mode) {
          // The relay's startup probe connects and closes without sending a mode.
          sock.end();
        }
      });
    });

    await new Promise<void>((resolve) => unixServer.listen(sockPath, resolve));
    handlesToStop.push({
      stop: () => new Promise<void>((resolve) => unixServer.close(() => resolve())),
    });

    const relay = await startEgressSidecarRelay({
      mode: "bridge",
      leaseId: "lease-halfclose",
      bindHost: "127.0.0.1",
      listenPort: 0,
      bridgeSocketPath: sockPath,
      maxConcurrentConnections: 8,
      idleTimeoutMs: 10_000,
      connectTimeoutMs: 5_000,
    });
    handlesToStop.push(relay);

    // 1. Upstream FIN first, client sends data AFTER receiving upstream FIN.
    const upFirstData = await new Promise<string>((resolve, reject) => {
      const client = netConnect({ host: "127.0.0.1", port: relay.port, allowHalfOpen: true });
      let received = "";
      client.once("connect", () => {
        client.write("UPSTREAM_FIN_FIRST\n");
      });
      client.on("data", (chunk) => {
        received += chunk.toString("utf8");
      });
      client.on("end", () => {
        // Upstream sent FIN; client now sends trailing bytes and then closes its write side.
        client.write("CLIENT_AFTER_UPSTREAM_FIN");
        client.end();
      });
      client.on("close", () => resolve(received));
      client.on("error", reject);
    });
    expect(upFirstData).toBe("UPSTREAM_DONE\n");
    await new Promise((r) => setTimeout(r, 30));
    expect(receivedAfterUpstreamFin).toEqual(["CLIENT_AFTER_UPSTREAM_FIN"]);

    // 2. Client FIN first, upstream responds after client half-close.
    const clientFirstData = await new Promise<string>((resolve, reject) => {
      const client = netConnect({ host: "127.0.0.1", port: relay.port, allowHalfOpen: true });
      let received = "";
      client.once("connect", () => {
        client.write("CLIENT_FIN_FIRST\nhello-half-open");
        client.end();
      });
      client.on("data", (chunk) => {
        received += chunk.toString("utf8");
      });
      client.on("close", () => resolve(received));
      client.on("error", reject);
    });
    expect(clientFirstData).toBe("ECHO:hello-half-open");

    // 3. Slow reader drains 256KB payload cleanly after upstream FIN.
    const slowBytes = await new Promise<number>((resolve, reject) => {
      const client = netConnect({ host: "127.0.0.1", port: relay.port, allowHalfOpen: true });
      let total = 0;
      client.once("connect", () => {
        client.pause();
        client.write("SLOW_READER\n");
        client.end();
        setTimeout(() => {
          client.on("data", (chunk) => {
            total += chunk.byteLength;
          });
          client.resume();
        }, 150);
      });
      client.on("close", () => resolve(total));
      client.on("error", reject);
    });
    expect(slowBytes).toBe(payloadSize);

    await new Promise((r) => setTimeout(r, 30));
    expect(relay.activeConnections()).toBe(0);
  });
});
