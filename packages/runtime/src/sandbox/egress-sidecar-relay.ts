/**
 * Zero-secret OCI egress sidecar container entrypoint.
 *
 * Implements the exact environment contract started by `OciSandboxProvider`:
 * - `OPENSCOUT_SANDBOX_LEASE_ID`: lease identifier
 * - `OPENSCOUT_EGRESS_PORT`: TCP listen port inside the container (default 18080)
 * - `OPENSCOUT_EGRESS_ALLOW`: comma-separated public allowlist hosts (optional in bridge mode)
 * - `OPENSCOUT_SIDECAR_BRIDGE_SOCKET`: mounted host Unix socket (`/run/scout-sidecar/bridge.sock`)
 *
 * Operating modes:
 * 1. **Bridge mode (`OPENSCOUT_SIDECAR_BRIDGE_SOCKET` set):**
 *    Pure raw TCP <-> Unix socket relay to the host's `SandboxEgressSidecar`.
 *    Zero secrets, zero allowlist state, and zero WAG keys ever enter the
 *    sidecar container; all policy, DNS pinning, secret injection, WAG token
 *    exchange, talk-back forwarding, and instant lease revocation live on the host.
 * 2. **Standalone allowlist-only mode (`OPENSCOUT_SIDECAR_BRIDGE_SOCKET` unset):**
 *    Runs `SandboxEgressSidecar` with strict domain allowlisting + DNS SSRF
 *    pinning and zero secrets. Fails closed if `OPENSCOUT_EGRESS_ALLOW` is empty.
 */

import { lstat } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { normalizeSandboxEgressHost } from "@openscout/protocol";
import { SandboxEgressSidecar, type DnsLookupFn } from "./egress-sidecar.js";

export const DEFAULT_EGRESS_RELAY_PORT = 18080;
export const DEFAULT_EGRESS_RELAY_BIND_HOST = "0.0.0.0";
export const DEFAULT_EGRESS_RELAY_MAX_CONNECTIONS = 64;
export const DEFAULT_EGRESS_RELAY_IDLE_TIMEOUT_MS = 60_000;
export const DEFAULT_EGRESS_RELAY_CONNECT_TIMEOUT_MS = 10_000;

const HALF_CLOSE_GRACE_MS = 2_000;
const STOP_TIMEOUT_MS = 2_000;
const SERVICE_UNAVAILABLE_BODY = "{\"error\":\"sidecar_overloaded\"}";
const SERVICE_UNAVAILABLE_RESPONSE =
  `HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(SERVICE_UNAVAILABLE_BODY)}\r\nConnection: close\r\n\r\n${SERVICE_UNAVAILABLE_BODY}`;

export type EgressSidecarRelayConfig =
  | {
      mode: "bridge";
      leaseId: string;
      bindHost: string;
      listenPort: number;
      bridgeSocketPath: string;
      maxConcurrentConnections: number;
      idleTimeoutMs: number;
      connectTimeoutMs: number;
    }
  | {
      mode: "standalone";
      leaseId: string;
      bindHost: string;
      listenPort: number;
      egressAllow: string[];
      maxConcurrentConnections: number;
      idleTimeoutMs: number;
      connectTimeoutMs: number;
    };

export type EgressSidecarRelayHandle = {
  readonly mode: "bridge" | "standalone";
  readonly bindHost: string;
  readonly port: number;
  readonly activeConnections: () => number;
  stop(): Promise<void>;
};

export type StartEgressSidecarRelayOptions = {
  /** Custom DNS lookup for deterministic standalone mode tests. */
  dnsLookup?: DnsLookupFn;
  /** Optional diagnostic callback (never surfaced to the sandbox). */
  onError?: (context: string, error: unknown) => void;
};

function parseBoundedIntEnv(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Invalid ${name}: expected integer in [${min}, ${max}], got '${raw}'.`);
  }
  const value = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`Invalid ${name}: expected integer in [${min}, ${max}], got '${raw}'.`);
  }
  return value;
}

function validateBridgeSocketPath(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed
    || !trimmed.startsWith("/")
    || trimmed.length > 256
    || /[\0\r\n]/.test(trimmed)
    || trimmed.split("/").includes("..")
  ) {
    throw new Error(`Invalid OPENSCOUT_SIDECAR_BRIDGE_SOCKET path: '${raw}'.`);
  }
  return trimmed;
}

function parseAllowlistEnv(raw: string | undefined): string[] {
  if (!raw || !raw.trim()) return [];
  const entries: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(",")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const normalized = normalizeSandboxEgressHost(trimmed);
    if (!normalized) {
      throw new Error(`Invalid OPENSCOUT_EGRESS_ALLOW entry: '${trimmed}'.`);
    }
    const formatted = normalized.port !== undefined
      ? `${normalized.host}:${normalized.port}`
      : normalized.host;
    if (!seen.has(formatted)) {
      seen.add(formatted);
      entries.push(formatted);
    }
  }
  return entries;
}

/**
 * Parse and validate container environment variables for the egress sidecar.
 * Fails closed when neither a valid bridge socket path nor a non-empty valid
 * allowlist is configured.
 */
export function parseEgressSidecarRelayConfig(
  env: NodeJS.ProcessEnv = process.env,
): EgressSidecarRelayConfig {
  const leaseId = env.OPENSCOUT_SANDBOX_LEASE_ID?.trim() ?? "";
  if (!leaseId || leaseId.length > 128 || /[\s\0\r\n]/.test(leaseId)) {
    throw new Error("OPENSCOUT_SANDBOX_LEASE_ID is required and must be a single token.");
  }

  const bindHost = env.OPENSCOUT_EGRESS_BIND_HOST?.trim() || DEFAULT_EGRESS_RELAY_BIND_HOST;
  if (!bindHost || bindHost.length > 128 || /[\s\0\r\n]/.test(bindHost)) {
    throw new Error(`Invalid OPENSCOUT_EGRESS_BIND_HOST: '${bindHost}'.`);
  }

  const listenPort = parseBoundedIntEnv(
    env.OPENSCOUT_EGRESS_PORT,
    DEFAULT_EGRESS_RELAY_PORT,
    1,
    65535,
    "OPENSCOUT_EGRESS_PORT",
  );
  const maxConcurrentConnections = parseBoundedIntEnv(
    env.OPENSCOUT_EGRESS_MAX_CONNECTIONS,
    DEFAULT_EGRESS_RELAY_MAX_CONNECTIONS,
    1,
    1024,
    "OPENSCOUT_EGRESS_MAX_CONNECTIONS",
  );
  const idleTimeoutMs = parseBoundedIntEnv(
    env.OPENSCOUT_EGRESS_IDLE_TIMEOUT_MS,
    DEFAULT_EGRESS_RELAY_IDLE_TIMEOUT_MS,
    1_000,
    600_000,
    "OPENSCOUT_EGRESS_IDLE_TIMEOUT_MS",
  );
  const connectTimeoutMs = parseBoundedIntEnv(
    env.OPENSCOUT_EGRESS_CONNECT_TIMEOUT_MS,
    DEFAULT_EGRESS_RELAY_CONNECT_TIMEOUT_MS,
    500,
    120_000,
    "OPENSCOUT_EGRESS_CONNECT_TIMEOUT_MS",
  );

  const rawBridgeSocket = env.OPENSCOUT_SIDECAR_BRIDGE_SOCKET?.trim();
  if (rawBridgeSocket) {
    const bridgeSocketPath = validateBridgeSocketPath(rawBridgeSocket);
    return {
      mode: "bridge",
      leaseId,
      bindHost,
      listenPort,
      bridgeSocketPath,
      maxConcurrentConnections,
      idleTimeoutMs,
      connectTimeoutMs,
    };
  }

  const egressAllow = parseAllowlistEnv(env.OPENSCOUT_EGRESS_ALLOW);
  if (egressAllow.length === 0) {
    throw new Error(
      "Refusing to start egress sidecar without OPENSCOUT_SIDECAR_BRIDGE_SOCKET or a non-empty OPENSCOUT_EGRESS_ALLOW.",
    );
  }

  return {
    mode: "standalone",
    leaseId,
    bindHost,
    listenPort,
    egressAllow,
    maxConcurrentConnections,
    idleTimeoutMs,
    connectTimeoutMs,
  };
}

type TrackedRelayConnection = {
  client: Socket;
  upstream?: Socket;
  connectTimer?: ReturnType<typeof setTimeout>;
  halfCloseTimer?: ReturnType<typeof setTimeout>;
  closed: boolean;
};

async function startBridgeRelay(
  config: Extract<EgressSidecarRelayConfig, { mode: "bridge" }>,
  options: StartEgressSidecarRelayOptions,
): Promise<EgressSidecarRelayHandle> {
  const st = await lstat(config.bridgeSocketPath).catch((error) => {
    throw new Error(
      `Bridge socket unavailable at ${config.bridgeSocketPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  if (st.isSymbolicLink() || !st.isSocket()) {
    throw new Error(`Refusing non-socket or symlinked bridge path: ${config.bridgeSocketPath}`);
  }

  const active = new Set<TrackedRelayConnection>();
  let stopping = false;
  let stopPromise: Promise<void> | undefined;

  const destroyEntry = (entry: TrackedRelayConnection) => {
    if (entry.closed) return;
    entry.closed = true;
    if (entry.connectTimer) {
      clearTimeout(entry.connectTimer);
      entry.connectTimer = undefined;
    }
    if (entry.halfCloseTimer) {
      clearTimeout(entry.halfCloseTimer);
      entry.halfCloseTimer = undefined;
    }
    active.delete(entry);
    if (!entry.client.destroyed) entry.client.destroy();
    if (entry.upstream && !entry.upstream.destroyed) entry.upstream.destroy();
  };

  const server: Server = createServer({ allowHalfOpen: true }, (client) => {
    if (stopping || active.size >= config.maxConcurrentConnections) {
      client.on("error", () => {});
      client.end(SERVICE_UNAVAILABLE_RESPONSE);
      const rejectTimer = setTimeout(() => {
        if (!client.destroyed) client.destroy();
      }, 500);
      rejectTimer.unref?.();
      client.once("close", () => clearTimeout(rejectTimer));
      return;
    }

    // Pause client until the host bridge Unix socket connects so zero bytes are lost.
    client.pause();
    const entry: TrackedRelayConnection = {
      client,
      closed: false,
    };
    active.add(entry);

    const scheduleHalfCloseGrace = () => {
      if (entry.closed || entry.halfCloseTimer) return;
      entry.halfCloseTimer = setTimeout(() => {
        destroyEntry(entry);
      }, HALF_CLOSE_GRACE_MS);
      entry.halfCloseTimer.unref?.();
    };

    const checkBothClosed = () => {
      if (entry.client.destroyed && (!entry.upstream || entry.upstream.destroyed)) {
        destroyEntry(entry);
      } else {
        scheduleHalfCloseGrace();
      }
    };

    client.on("error", (error) => {
      options.onError?.("bridge_client_error", error);
      destroyEntry(entry);
    });
    client.on("close", () => {
      if (!entry.upstream) {
        destroyEntry(entry);
      } else {
        checkBothClosed();
      }
    });

    const upstream = createConnection({ path: config.bridgeSocketPath });
    entry.upstream = upstream;

    entry.connectTimer = setTimeout(() => {
      options.onError?.("bridge_connect_timeout", new Error("Bridge socket connect timed out"));
      destroyEntry(entry);
    }, config.connectTimeoutMs);
    entry.connectTimer.unref?.();

    upstream.once("connect", () => {
      if (entry.connectTimer) {
        clearTimeout(entry.connectTimer);
        entry.connectTimer = undefined;
      }
      if (entry.closed || stopping) {
        destroyEntry(entry);
        return;
      }

      client.setTimeout(config.idleTimeoutMs, () => {
        options.onError?.("bridge_client_idle_timeout", new Error("Client socket idle timeout"));
        destroyEntry(entry);
      });
      upstream.setTimeout(config.idleTimeoutMs, () => {
        options.onError?.("bridge_upstream_idle_timeout", new Error("Bridge upstream socket idle timeout"));
        destroyEntry(entry);
      });

      client.pipe(upstream);
      upstream.pipe(client);
      client.resume();
    });

    upstream.on("error", (error) => {
      options.onError?.("bridge_upstream_error", error);
      destroyEntry(entry);
    });
    upstream.on("close", () => {
      checkBothClosed();
    });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.off("listening", onListening);
      reject(error);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(config.listenPort, config.bindHost);
  });

  const addr = server.address();
  const boundPort = addr && typeof addr === "object" ? addr.port : config.listenPort;

  return {
    mode: "bridge",
    bindHost: config.bindHost,
    port: boundPort,
    activeConnections: () => active.size,
    stop: async () => {
      if (stopPromise) return stopPromise;
      stopping = true;
      stopPromise = new Promise<void>((resolve) => {
        for (const entry of [...active]) {
          destroyEntry(entry);
        }
        const timer = setTimeout(() => resolve(), STOP_TIMEOUT_MS);
        timer.unref?.();
        server.close(() => {
          clearTimeout(timer);
          resolve();
        });
      });
      return stopPromise;
    },
  };
}

/**
 * Start the OCI egress sidecar in either host-bridge relay mode or standalone
 * allowlist-only mode.
 */
export async function startEgressSidecarRelay(
  config: EgressSidecarRelayConfig,
  options: StartEgressSidecarRelayOptions = {},
): Promise<EgressSidecarRelayHandle> {
  if (!Number.isInteger(config.listenPort) || config.listenPort < 0 || config.listenPort > 65535) {
    throw new Error(`Invalid listenPort: ${String(config.listenPort)}`);
  }
  if (config.mode === "bridge") {
    return startBridgeRelay(config, options);
  }

  if (config.egressAllow.length === 0) {
    throw new Error("Standalone egress sidecar requires at least one allowlisted public host.");
  }

  const sidecar = new SandboxEgressSidecar({
    leaseId: config.leaseId,
    egressAllow: config.egressAllow,
    bindHost: config.bindHost,
    bindPort: config.listenPort,
    maxConcurrentConnections: config.maxConcurrentConnections,
    connectTimeoutMs: config.connectTimeoutMs,
    upstreamTimeoutMs: config.idleTimeoutMs,
    dnsLookup: options.dnsLookup,
    onError: options.onError,
  });

  const started = await sidecar.start();
  let port = config.listenPort;
  try {
    const parsedUrl = new URL(started.url);
    if (parsedUrl.port) {
      port = Number.parseInt(parsedUrl.port, 10);
    }
  } catch {
    // Keep configured listenPort fallback.
  }

  return {
    mode: "standalone",
    bindHost: config.bindHost,
    port,
    activeConnections: () => 0,
    stop: () => sidecar.stop(),
  };
}

async function runCliEntrypoint(): Promise<void> {
  const config = parseEgressSidecarRelayConfig(process.env);
  const handle = await startEgressSidecarRelay(config, {
    onError: (context, error) => {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(
        `${JSON.stringify({ service: "scout-egress-sidecar", event: "error", context, message })}\n`,
      );
    },
  });

  process.stdout.write(
    `${JSON.stringify({
      service: "scout-egress-sidecar",
      event: "listening",
      mode: handle.mode,
      leaseId: config.leaseId,
      bindHost: handle.bindHost,
      port: handle.port,
    })}\n`,
  );

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stderr.write(
      `${JSON.stringify({ service: "scout-egress-sidecar", event: "stopping", signal })}\n`,
    );
    void handle.stop().finally(() => {
      process.exit(0);
    });
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

if (import.meta.main) {
  runCliEntrypoint().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `${JSON.stringify({ service: "scout-egress-sidecar", event: "fatal", message })}\n`,
    );
    process.exit(1);
  });
}
