/**
 * Per-lease sandbox egress, reverse auth proxy, WAG token-exchange client,
 * and container-reachable Scout talk-back bridge.
 *
 * Security model:
 * - Forward HTTP / CONNECT proxy enforces an exact domain allowlist and blocks
 *   all private, loopback, link-local, RFC1918/4193, CGNAT/tailnet (`100.64/10`),
 *   `.local`, and `.internal` addresses both at hostname validation AND after
 *   DNS resolution, connecting directly to the validated IP.
 * - Reverse auth proxy (`/proxy/<routeId>/*`) and WAG token exchange ALSO pin
 *   their HTTPS transport directly to the DNS-validated public IP while
 *   preserving the original hostname for `Host`, TLS SNI, and certificate
 *   validation, never follow 3xx redirects, and strip both static and
 *   `Connection`-nominated hop-by-hop headers plus all sandbox auth headers.
 * - Admission slots are reserved BEFORE request body reads or DNS lookups and
 *   released on every exit path, with explicit upload deadlines.
 * - Talk-back bridge (`/talkback/*`) relays container requests from an
 *   `--internal` network to the host lease's `SandboxTalkbackForwarder` without
 *   exposing host loopback (`127.0.0.1:43110`) to the harness container.
 * - No TLS interception and no custom CA injection.
 */

import { lookup as dnsLookup } from "node:dns/promises";
import { chmod, lstat, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { request as httpsRequest } from "node:https";
import { connect as netConnect, type Socket } from "node:net";
import {
  WORKLOAD_GRANT_TYPE,
  isPrivateOrLocalHostname,
  normalizeSandboxEgressHost,
  type SandboxProxiedRoute,
  type SandboxProxiedWagAuth,
} from "@openscout/protocol";

const DEFAULT_MAX_BODY_BYTES = 10 * 1024 * 1024;
const DEFAULT_MAX_TOKEN_RESPONSE_BYTES = 64 * 1024;
const DEFAULT_BODY_READ_TIMEOUT_MS = 15_000;
const DEFAULT_UPSTREAM_TIMEOUT_MS = 60_000;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_WAG_REFRESH_SKEW_MS = 30_000;
const DEFAULT_MAX_CONCURRENT_CONNECTIONS = 64;
const DEFAULT_STOP_TIMEOUT_MS = 2_000;
const MAX_CACHED_WAG_TOKEN_TTL_SECONDS = 3600;

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string; family: number }>>;

export type SidecarWagAssertionMinter = (input: {
  leaseId: string;
  routeId: string;
  audience: string;
  scope?: string;
}) => Promise<string>;

export type SidecarHostSecretResolver = (envVar: string) => string | undefined | Promise<string | undefined>;

export type SidecarTalkbackDispatcher = (input: {
  method: string;
  path: string;
  headers?: Record<string, string | string[] | undefined>;
  body?: string;
}) => Promise<{ status: number; body: string; contentType: string }>;

export type SidecarDispatchRequest = {
  method: string;
  url: string;
  headers?: Record<string, string | string[] | undefined>;
  body?: string | Uint8Array;
};

export type SidecarDispatchResponse = {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
};

export type SidecarConnectDecision =
  | { allowed: true; host: string; port: number; targetIp: string }
  | { allowed: false; status: number; reason: string };

export type PinnedHttpsRequestInput = {
  url: URL;
  /** DNS-validated public IP address that the TCP/TLS socket MUST connect to. */
  targetIp: string;
  method: string;
  headers: Record<string, string>;
  body?: Buffer;
  maxResponseBytes: number;
  timeoutMs: number;
  signal: AbortSignal;
};

export type PinnedHttpsResponse = {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
};

export type PinnedHttpsTransport = (input: PinnedHttpsRequestInput) => Promise<PinnedHttpsResponse>;

export type SandboxEgressSidecarOptions = {
  leaseId: string;
  /** Public hostnames (or `hostname:port`) allowed through forward HTTP/CONNECT proxy. */
  egressAllow?: readonly string[];
  /** Reverse-proxied upstream routes with host-side header or WAG token injection. */
  proxiedRoutes?: readonly SandboxProxiedRoute[];
  /** Optional host-side `SandboxTalkbackForwarder` base URL bridged at `/talkback/*`. */
  talkbackUpstreamUrl?: string;
  /** Optional in-process `SandboxTalkbackForwarder.dispatch` hook bridged at `/talkback/*`. */
  dispatchTalkback?: SidecarTalkbackDispatcher;
  /** Host-side secret resolver for `mode: "header"` proxied routes. */
  resolveHostSecret?: SidecarHostSecretResolver;
  /** Host-side `oauth-wag+jwt` assertion minter for `mode: "wag"` proxied routes. */
  mintWorkloadGrant?: SidecarWagAssertionMinter;
  /** Bind host (default: "127.0.0.1"). Ignored when `bindSocketPath` is set. */
  bindHost?: string;
  /** Bind port (default: 0 for ephemeral). Ignored when `bindSocketPath` is set. */
  bindPort?: number;
  /** Optional Unix domain socket path for host-to-sidecar bridging (mode 0600). */
  bindSocketPath?: string;
  /** Custom DNS resolver for deterministic testing. */
  dnsLookup?: DnsLookupFn;
  /** Custom pinned HTTPS transport for deterministic testing of IP pinning. */
  pinnedHttpsTransport?: PinnedHttpsTransport;
  /** Custom fetch implementation for host loopback `/talkback/*` forwarding. */
  talkbackFetch?: typeof fetch;
  /** Host-side diagnostic error callback (never surfaced to the sandbox). */
  onError?: (context: string, error: unknown) => void;
  maxBodyBytes?: number;
  bodyReadTimeoutMs?: number;
  upstreamTimeoutMs?: number;
  connectTimeoutMs?: number;
  wagRefreshSkewMs?: number;
  maxConcurrentConnections?: number;
  now?: () => number;
};

type ParsedAllowEntry = {
  host: string;
  port?: number;
};

type CachedWagToken = {
  accessToken: string;
  expiresAt: number;
};

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const STRIPPED_AUTH_AND_FRAMING_HEADERS = new Set([
  ...HOP_BY_HOP_HEADERS,
  "authorization",
  "x-api-key",
  "api-key",
  "cookie",
  "host",
  "content-length",
  "forwarded",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
]);

const defaultDnsLookup: DnsLookupFn = async (hostname) => {
  const results = await dnsLookup(hostname, { all: true, verbatim: true });
  return results.map((entry) => ({ address: entry.address, family: entry.family }));
};

function connectionNominatedHeaders(headers: Record<string, string | string[] | undefined>): Set<string> {
  const nominated = new Set<string>();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== "connection" || !value) continue;
    const raw = Array.isArray(value) ? value.join(",") : value;
    for (const token of raw.split(",")) {
      const cleaned = token.trim().toLowerCase();
      if (cleaned) nominated.add(cleaned);
    }
  }
  return nominated;
}

function sanitizeResponseHeaders(rawHeaders: Record<string, string | string[] | undefined>): Record<string, string> {
  const nominated = connectionNominatedHeaders(rawHeaders);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (lower === "content-length" || HOP_BY_HOP_HEADERS.has(lower) || nominated.has(lower)) continue;
    out[lower] = Array.isArray(value) ? value.join(", ") : value;
  }
  return out;
}

/**
 * Connect directly to the DNS-validated `targetIp` over TLS while preserving
 * `url.hostname` for SNI, certificate hostname verification, and HTTP `Host`.
 * Never follows 3xx redirects.
 */
export const defaultPinnedHttpsTransport: PinnedHttpsTransport = (input) =>
  new Promise<PinnedHttpsResponse>((resolveReq, rejectReq) => {
    if (input.signal.aborted) {
      rejectReq(new Error("pinned_https_aborted"));
      return;
    }
    const port = input.url.port ? Number.parseInt(input.url.port, 10) : 443;
    const body = input.body ?? Buffer.alloc(0);
    const outHeaders: Record<string, string> = {
      ...input.headers,
      host: input.url.host,
    };
    if (body.byteLength > 0) {
      outHeaders["content-length"] = String(body.byteLength);
    } else if (input.method !== "GET" && input.method !== "HEAD") {
      outHeaders["content-length"] = "0";
    }

    let settled = false;
    const finish = (err: Error | null, result?: PinnedHttpsResponse) => {
      if (settled) return;
      settled = true;
      input.signal.removeEventListener("abort", onAbort);
      if (err) rejectReq(err);
      else resolveReq(result!);
    };

    const req = httpsRequest(
      {
        host: input.targetIp,
        port,
        servername: input.url.hostname,
        rejectUnauthorized: true,
        method: input.method,
        path: `${input.url.pathname}${input.url.search}`,
        headers: outHeaders,
        timeout: input.timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.byteLength;
          if (total > input.maxResponseBytes) {
            res.destroy();
            finish(new Error("sidecar_response_too_large"));
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          const buf = Buffer.concat(chunks);
          finish(null, {
            status: res.statusCode ?? 502,
            headers: sanitizeResponseHeaders(res.headers),
            body: buf,
          });
        });
        res.on("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));
      },
    );

    const onAbort = () => {
      req.destroy(new Error("pinned_https_aborted"));
      finish(new Error("pinned_https_aborted"));
    };
    input.signal.addEventListener("abort", onAbort, { once: true });

    req.on("timeout", () => {
      req.destroy(new Error("pinned_https_timeout"));
      finish(new Error("pinned_https_timeout"));
    });
    req.on("error", (err) => finish(err instanceof Error ? err : new Error(String(err))));

    if (body.byteLength > 0) {
      req.write(body);
    }
    req.end();
  });

function sanitizeProxySuffix(rawSuffix: string): string | null {
  if (!rawSuffix.startsWith("/") || /[\0-\x1f\x7f\\]/.test(rawSuffix)) {
    return null;
  }
  const [pathname] = rawSuffix.split("?");
  if (!pathname || pathname.includes("//") || /%(?:2e|2f|5c|00)/i.test(pathname)) {
    return null;
  }
  const segments = pathname.split("/").slice(1);
  if (segments.some((seg) => seg === "." || seg === "..")) {
    return null;
  }
  return rawSuffix;
}

async function readIncomingBody(
  req: IncomingMessage,
  maxBytes: number,
  timeoutMs: number,
): Promise<Buffer> {
  return new Promise<Buffer>((resolveBody, rejectBody) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const cleanup = () => {
      clearTimeout(timer);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      rejectBody(err);
    };
    const timer = setTimeout(() => {
      req.destroy();
      fail(new Error("sidecar_body_read_timeout"));
    }, timeoutMs);
    const onData = (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      total += buf.byteLength;
      if (total > maxBytes) {
        req.pause();
        fail(new Error("sidecar_body_too_large"));
        return;
      }
      chunks.push(buf);
    };
    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolveBody(Buffer.concat(chunks));
    };
    const onError = (err: Error) => fail(err);
    const onAborted = () => fail(new Error("sidecar_body_aborted"));
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
  });
}

async function readBoundedResponseBuffer(response: Response, maxBytes: number): Promise<Buffer> {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error("sidecar_response_too_large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
}

function jsonDispatchResponse(status: number, payload: unknown): SidecarDispatchResponse {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  return {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-length": String(body.byteLength),
      "cache-control": "no-store",
    },
    body,
  };
}

function writeDispatchResponse(res: ServerResponse, out: SidecarDispatchResponse): void {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(out.status, {
    ...out.headers,
    "content-length": String(out.body.byteLength),
  });
  res.end(out.body);
}

function parseAuthority(rawAuthority: string, defaultPort: number): { host: string; port: number } | null {
  const trimmed = rawAuthority.trim();
  if (!trimmed || /[\s\0/@?#]/.test(trimmed)) return null;
  if (trimmed.startsWith("[")) return null;
  const colonIdx = trimmed.lastIndexOf(":");
  let host: string;
  let port = defaultPort;
  if (colonIdx > 0) {
    host = trimmed.slice(0, colonIdx).toLowerCase();
    const portRaw = trimmed.slice(colonIdx + 1);
    if (!/^\d{1,5}$/.test(portRaw)) return null;
    port = Number.parseInt(portRaw, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  } else {
    host = trimmed.toLowerCase();
  }
  const normalized = normalizeSandboxEgressHost(`${host}:${port}`);
  if (!normalized || normalized.port === undefined) return null;
  return { host: normalized.host, port: normalized.port };
}

export class SandboxEgressSidecar {
  readonly leaseId: string;
  private readonly options: SandboxEgressSidecarOptions;
  private readonly allowEntries: ParsedAllowEntry[];
  private readonly routes = new Map<string, SandboxProxiedRoute>();
  private readonly lookup: DnsLookupFn;
  private readonly pinnedHttps: PinnedHttpsTransport;
  private readonly talkbackFetch: typeof fetch;
  private readonly maxBodyBytes: number;
  private readonly bodyReadTimeoutMs: number;
  private readonly upstreamTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly wagRefreshSkewMs: number;
  private readonly maxConcurrentConnections: number;
  private readonly now: () => number;

  private server: Server | null = null;
  private listeningUrl: string | null = null;
  private boundSocketPath: string | null = null;
  private startPromise: Promise<{ url: string; socketPath?: string }> | null = null;
  private stopping = false;
  private leaseAbort = new AbortController();
  private activeConnections = 0;
  private readonly activeSockets = new Set<Socket>();
  private readonly activeAborts = new Set<AbortController>();
  private readonly wagTokenCache = new Map<string, CachedWagToken>();
  private readonly pendingWagExchanges = new Map<string, Promise<string>>();

  constructor(options: SandboxEgressSidecarOptions) {
    this.options = options;
    this.leaseId = options.leaseId;
    this.lookup = options.dnsLookup ?? defaultDnsLookup;
    this.pinnedHttps = options.pinnedHttpsTransport ?? defaultPinnedHttpsTransport;
    this.talkbackFetch = options.talkbackFetch ?? fetch;
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.bodyReadTimeoutMs = options.bodyReadTimeoutMs ?? DEFAULT_BODY_READ_TIMEOUT_MS;
    this.upstreamTimeoutMs = options.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.wagRefreshSkewMs = options.wagRefreshSkewMs ?? DEFAULT_WAG_REFRESH_SKEW_MS;
    this.maxConcurrentConnections = options.maxConcurrentConnections ?? DEFAULT_MAX_CONCURRENT_CONNECTIONS;
    this.now = options.now ?? (() => Date.now());

    this.allowEntries = [];
    for (const raw of options.egressAllow ?? []) {
      const parsed = normalizeSandboxEgressHost(raw);
      if (!parsed) {
        throw new Error(`Invalid sandbox egress allowlist entry: ${raw}`);
      }
      this.allowEntries.push(parsed);
    }

    for (const route of options.proxiedRoutes ?? []) {
      if (this.routes.has(route.id)) {
        throw new Error(`Duplicate sandbox proxied route id: ${route.id}`);
      }
      this.routes.set(route.id, route);
    }

    if (options.talkbackUpstreamUrl !== undefined) {
      let parsedTalkback: URL;
      try {
        parsedTalkback = new URL(options.talkbackUpstreamUrl);
      } catch {
        throw new Error(`Invalid talkbackUpstreamUrl: ${options.talkbackUpstreamUrl}`);
      }
      const host = parsedTalkback.hostname.toLowerCase();
      if (
        (parsedTalkback.protocol !== "http:" && parsedTalkback.protocol !== "https:")
        || parsedTalkback.username
        || parsedTalkback.password
        || (host !== "127.0.0.1" && host !== "localhost" && host !== "[::1]" && host !== "::1")
      ) {
        throw new Error(`talkbackUpstreamUrl must target host loopback: ${options.talkbackUpstreamUrl}`);
      }
    }
  }

  get url(): string {
    if (!this.listeningUrl) {
      throw new Error("SandboxEgressSidecar has not been started.");
    }
    return this.listeningUrl;
  }

  /** Build the environment variables to expose to the harness container for this sidecar. */
  buildHarnessEnv(baseUrl?: string): Record<string, string> {
    const origin = (baseUrl ?? this.url).replace(/\/+$/, "");
    const sidecarHost = new URL(origin).hostname;
    const noProxy = Array.from(new Set([sidecarHost, "localhost", "127.0.0.1"])).join(",");
    const env: Record<string, string> = {
      HTTP_PROXY: origin,
      HTTPS_PROXY: origin,
      http_proxy: origin,
      https_proxy: origin,
      NO_PROXY: noProxy,
      no_proxy: noProxy,
    };
    for (const route of this.routes.values()) {
      if (route.baseUrlEnvVar) {
        env[route.baseUrlEnvVar] = `${origin}/proxy/${route.id}`;
      }
    }
    if (this.options.talkbackUpstreamUrl || this.options.dispatchTalkback) {
      env.OPENSCOUT_TALKBACK_URL = `${origin}/talkback`;
    }
    return env;
  }

  isEgressAllowed(host: string, port: number): boolean {
    const lower = host.toLowerCase().replace(/\.+$/, "");
    if (isPrivateOrLocalHostname(lower)) return false;
    return this.allowEntries.some((entry) =>
      entry.host === lower && (entry.port === undefined || entry.port === port),
    );
  }

  private async resolvePublicIp(hostname: string): Promise<string> {
    const lower = hostname.toLowerCase().replace(/\.+$/, "");
    if (isPrivateOrLocalHostname(lower)) {
      throw new Error(`egress_private_host_blocked:${lower}`);
    }
    const records = await this.lookup(lower);
    if (records.length === 0) {
      throw new Error(`egress_dns_empty:${lower}`);
    }
    for (const rec of records) {
      if (isPrivateOrLocalHostname(rec.address)) {
        throw new Error(`egress_private_ip_blocked:${rec.address}`);
      }
    }
    return records[0]!.address;
  }

  private async resolveSafeUpstream(rawUrl: string): Promise<{ url: URL; targetIp: string }> {
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error("invalid_upstream_url");
    }
    if (parsed.username || parsed.password) {
      throw new Error("upstream_url_userinfo_forbidden");
    }
    if (parsed.protocol !== "https:") {
      throw new Error("upstream_https_required");
    }
    const targetIp = await this.resolvePublicIp(parsed.hostname);
    return { url: parsed, targetIp };
  }

  /** Evaluate whether a `CONNECT host:port` request is permitted by allowlist and DNS/SSRF policy. */
  async evaluateConnect(rawAuthority: string, options: { slotAlreadyReserved?: boolean } = {}): Promise<SidecarConnectDecision> {
    if (this.stopping) {
      return { allowed: false, status: 503, reason: "Service Unavailable" };
    }
    if (!options.slotAlreadyReserved && this.activeConnections >= this.maxConcurrentConnections) {
      return { allowed: false, status: 429, reason: "Too Many Requests" };
    }
    const authority = parseAuthority(rawAuthority, 443);
    if (!authority || !this.isEgressAllowed(authority.host, authority.port)) {
      return { allowed: false, status: 403, reason: "Forbidden" };
    }
    try {
      const targetIp = await this.resolvePublicIp(authority.host);
      return { allowed: true, host: authority.host, port: authority.port, targetIp };
    } catch {
      return { allowed: false, status: 403, reason: "Forbidden" };
    }
  }

  /** Dispatch one HTTP sidecar request (health, `/talkback/*`, `/proxy/<id>/*`, or forward HTTP proxy). */
  async dispatchHttp(
    input: SidecarDispatchRequest,
    options: { slotAlreadyReserved?: boolean } = {},
  ): Promise<SidecarDispatchResponse> {
    if (this.stopping) {
      return jsonDispatchResponse(503, { error: "sidecar_stopping" });
    }
    if (!options.slotAlreadyReserved) {
      if (this.activeConnections >= this.maxConcurrentConnections) {
        return jsonDispatchResponse(429, { error: "too_many_requests" });
      }
      this.activeConnections += 1;
    }

    try {
      const rawUrl = input.url || "/";
      const method = (input.method || "GET").toUpperCase();
      if (rawUrl === "/health" && method === "GET") {
        return jsonDispatchResponse(200, { ok: true, leaseId: this.leaseId });
      }

      const bodyBuf =
        input.body === undefined
          ? Buffer.alloc(0)
          : typeof input.body === "string"
            ? Buffer.from(input.body, "utf8")
            : Buffer.from(input.body.buffer, input.body.byteOffset, input.body.byteLength);
      if (bodyBuf.byteLength > this.maxBodyBytes) {
        return jsonDispatchResponse(413, { error: "request_body_too_large" });
      }

      const normalizedHeaders: Record<string, string | string[] | undefined> = {};
      for (const [key, value] of Object.entries(input.headers ?? {})) {
        normalizedHeaders[key.toLowerCase()] = value;
      }

      if (/^https?:\/\//i.test(rawUrl)) {
        return await this.dispatchForwardHttpProxy(method, rawUrl, normalizedHeaders, bodyBuf);
      }
      if (rawUrl === "/talkback" || rawUrl.startsWith("/talkback/")) {
        return await this.dispatchTalkbackBridge(method, rawUrl, normalizedHeaders, bodyBuf);
      }
      if (rawUrl.startsWith("/proxy/")) {
        return await this.dispatchReverseAuthProxy(method, rawUrl, normalizedHeaders, bodyBuf);
      }
      return jsonDispatchResponse(404, { error: "sidecar_route_not_found" });
    } catch (error) {
      this.options.onError?.("dispatch_http", error);
      return jsonDispatchResponse(502, { error: "sidecar_internal_error" });
    } finally {
      if (!options.slotAlreadyReserved) {
        this.activeConnections = Math.max(0, this.activeConnections - 1);
      }
    }
  }

  private isRevoked(leaseSignal?: AbortSignal): boolean {
    return this.stopping || this.leaseAbort.signal.aborted || Boolean(leaseSignal?.aborted);
  }

  private createLinkedAbort(leaseSignal: AbortSignal, timeoutMs: number, timeoutReason: string): {
    controller: AbortController;
    cleanup: () => void;
  } {
    const controller = new AbortController();
    const onLeaseAbort = () => controller.abort(new Error("sidecar_revoked"));
    if (leaseSignal.aborted) {
      onLeaseAbort();
    } else {
      leaseSignal.addEventListener("abort", onLeaseAbort, { once: true });
    }
    this.activeAborts.add(controller);
    const timer = setTimeout(() => controller.abort(new Error(timeoutReason)), timeoutMs);
    return {
      controller,
      cleanup: () => {
        clearTimeout(timer);
        leaseSignal.removeEventListener("abort", onLeaseAbort);
        this.activeAborts.delete(controller);
      },
    };
  }

  async start(): Promise<{ url: string; socketPath?: string }> {
    this.stopping = false;
    if (this.leaseAbort.signal.aborted) {
      this.leaseAbort = new AbortController();
    }
    if (this.server && this.listeningUrl) {
      return {
        url: this.listeningUrl,
        ...(this.boundSocketPath ? { socketPath: this.boundSocketPath } : {}),
      };
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    this.startPromise = (async () => {
      const server = createServer((req, res) => {
        void this.handleHttpRequest(req, res).catch((err) => {
          this.options.onError?.("http_server_boundary", err);
          writeDispatchResponse(res, jsonDispatchResponse(502, { error: "sidecar_internal_error" }));
        });
      });
      server.on("connect", (req, clientSocket, head) => {
        void this.handleConnect(req, clientSocket as Socket, head).catch((err) => {
          this.options.onError?.("connect_server_boundary", err);
          const sock = clientSocket as Socket;
          if (!sock.destroyed) {
            sock.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
          }
        });
      });

      if (this.options.bindSocketPath) {
        const socketPath = this.options.bindSocketPath;
        // Validate private parent directory ownership and exact 0700 mode BEFORE binding,
        // and refuse to unlink an already-existing path.
        const parentDir = dirname(socketPath);
        const parentSt = await lstat(parentDir);
        if (parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
          throw new Error(`Sidecar socket parent must be a regular directory (no symlinks): ${parentDir}`);
        }
        if (process.platform !== "win32") {
          const expectedUid = typeof process.getuid === "function" ? process.getuid() : undefined;
          if (expectedUid !== undefined && parentSt.uid !== expectedUid) {
            throw new Error(`Sidecar socket parent directory is not owned by current user: ${parentDir}`);
          }
          if ((parentSt.mode & 0o777) !== 0o700) {
            throw new Error(`Sidecar socket parent directory must have exact 0700 permissions: ${parentDir}`);
          }
        }
        let pathExists = false;
        try {
          await lstat(socketPath);
          pathExists = true;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
            throw err;
          }
        }
        if (pathExists) {
          throw new Error(`Refusing to overwrite existing sidecar socket path: ${socketPath}`);
        }

        await new Promise<void>((resolveStart, rejectStart) => {
          server.once("error", rejectStart);
          server.listen(socketPath, () => {
            server.off("error", rejectStart);
            resolveStart();
          });
        });
        try {
          await chmod(socketPath, 0o600);
          const sockSt = await lstat(socketPath);
          if (sockSt.isSymbolicLink() || !sockSt.isSocket()) {
            throw new Error(`Bound path is not a Unix socket: ${socketPath}`);
          }
          if (process.platform !== "win32") {
            const expectedUid = typeof process.getuid === "function" ? process.getuid() : undefined;
            if (expectedUid !== undefined && sockSt.uid !== expectedUid) {
              throw new Error(`Sidecar socket is not owned by current user: ${socketPath}`);
            }
            if ((sockSt.mode & 0o777) !== 0o600) {
              throw new Error(`Sidecar socket does not have exact 0600 permissions: ${socketPath}`);
            }
          }
        } catch (error) {
          server.close();
          await unlink(socketPath).catch(() => undefined);
          throw new Error(
            `Failed to enforce private 0600 socket invariants on ${socketPath}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        if (this.stopping || this.leaseAbort.signal.aborted) {
          server.close();
          await unlink(socketPath).catch(() => undefined);
          throw new Error("SandboxEgressSidecar was stopped while starting.");
        }
        this.server = server;
        this.boundSocketPath = socketPath;
        this.listeningUrl = `unix://${socketPath}`;
        return { url: this.listeningUrl, socketPath };
      }

      const host = this.options.bindHost ?? "127.0.0.1";
      const port = this.options.bindPort ?? 0;

      await new Promise<void>((resolveStart, rejectStart) => {
        server.once("error", rejectStart);
        server.listen(port, host, () => {
          server.off("error", rejectStart);
          resolveStart();
        });
      });

      const address = server.address();
      if (!address || typeof address === "string") {
        server.close();
        throw new Error("Failed to resolve SandboxEgressSidecar TCP address.");
      }
      if (this.stopping || this.leaseAbort.signal.aborted) {
        server.close();
        throw new Error("SandboxEgressSidecar was stopped while starting.");
      }
      this.server = server;
      const hostPart = host.includes(":") ? `[${host}]` : host;
      this.listeningUrl = `http://${hostPart}:${address.port}`;
      return { url: this.listeningUrl };
    })().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  async stop(): Promise<void> {
    this.stopping = true;
    // Immediately invalidate the lease-lifetime signal so no delayed DNS,
    // secret-resolver, or WAG-minter callback can start new credentialed work.
    if (!this.leaseAbort.signal.aborted) {
      this.leaseAbort.abort(new Error("SandboxEgressSidecar stopping."));
    }
    for (const abort of this.activeAborts) {
      abort.abort(new Error("SandboxEgressSidecar stopping."));
    }
    this.activeAborts.clear();
    for (const sock of this.activeSockets) {
      sock.destroy();
    }
    this.activeSockets.clear();
    this.wagTokenCache.clear();
    this.pendingWagExchanges.clear();

    const server = this.server;
    const socketPath = this.boundSocketPath;
    this.server = null;
    this.listeningUrl = null;
    this.boundSocketPath = null;
    if (server) {
      await new Promise<void>((resolveStop) => {
        const timer = setTimeout(() => {
          server.closeAllConnections?.();
          resolveStop();
        }, DEFAULT_STOP_TIMEOUT_MS);
        server.close(() => {
          clearTimeout(timer);
          resolveStop();
        });
        server.closeIdleConnections?.();
      });
    }
    if (socketPath) {
      await unlink(socketPath).catch(() => undefined);
    }
  }

  /** Exposed for direct wire-level testing of CONNECT admission, DNS deadline, and disconnect fencing. */
  async handleConnect(req: Pick<IncomingMessage, "url">, clientSocket: Socket, head: Buffer = Buffer.alloc(0)): Promise<void> {
    this.activeSockets.add(clientSocket);
    clientSocket.once("close", () => this.activeSockets.delete(clientSocket));

    const writeError = (status: number, reason: string) => {
      if (!clientSocket.destroyed) {
        clientSocket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\n\r\n`);
      }
    };

    const leaseSignal = this.leaseAbort.signal;
    if (this.isRevoked(leaseSignal)) {
      writeError(503, "Service Unavailable");
      return;
    }
    if (this.activeConnections >= this.maxConcurrentConnections) {
      writeError(429, "Too Many Requests");
      return;
    }

    // Reserve admission slot, start deadline, and listen for client disconnect
    // BEFORE awaiting DNS so stalled lookups can never leak slots or open late sockets.
    this.activeConnections += 1;
    let released = false;
    let cancelled = false;
    let upstream: Socket | null = null;
    let connectTimer: ReturnType<typeof setTimeout> | null = null;
    const release = () => {
      if (released) return;
      released = true;
      if (connectTimer) {
        clearTimeout(connectTimer);
        connectTimer = null;
      }
      leaseSignal.removeEventListener("abort", onLeaseAbort);
      this.activeConnections = Math.max(0, this.activeConnections - 1);
    };
    const cancelPending = (status?: number, reason?: string) => {
      if (cancelled) return;
      cancelled = true;
      if (upstream && !upstream.destroyed) {
        upstream.destroy();
      }
      if (status !== undefined && reason) {
        writeError(status, reason);
      }
      release();
    };
    const onLeaseAbort = () => cancelPending(503, "Service Unavailable");
    leaseSignal.addEventListener("abort", onLeaseAbort, { once: true });

    clientSocket.once("close", () => cancelPending());
    clientSocket.on("error", () => cancelPending());

    let deadlineResolve!: () => void;
    const deadlinePromise = new Promise<"timeout">((resolveTimeout) => {
      deadlineResolve = () => resolveTimeout("timeout");
    });
    connectTimer = setTimeout(() => {
      cancelPending(504, "Gateway Timeout");
      deadlineResolve();
    }, this.connectTimeoutMs);

    try {
      const outcome = await Promise.race([
        this.evaluateConnect(req.url ?? "", { slotAlreadyReserved: true }).then((decision) => ({ kind: "decision" as const, decision })),
        deadlinePromise.then(() => ({ kind: "timeout" as const })),
      ]);
      if (outcome.kind === "timeout" || cancelled || this.isRevoked(leaseSignal) || clientSocket.destroyed) {
        cancelPending(503, "Service Unavailable");
        return;
      }
      const { decision } = outcome;
      if (!decision.allowed) {
        cancelPending(decision.status, decision.reason);
        return;
      }

      upstream = netConnect({ host: decision.targetIp, port: decision.port });
      this.activeSockets.add(upstream);
      upstream.once("close", () => {
        if (upstream) this.activeSockets.delete(upstream);
        release();
      });
      upstream.once("connect", () => {
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
        if (cancelled || this.isRevoked(leaseSignal) || clientSocket.destroyed) {
          upstream?.destroy();
          release();
          return;
        }
        clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (head.byteLength > 0) {
          upstream?.write(head);
        }
        upstream?.pipe(clientSocket);
        clientSocket.pipe(upstream!);
      });
      upstream.on("error", () => {
        cancelPending(502, "Bad Gateway");
      });
    } catch (error) {
      this.options.onError?.("handle_connect", error);
      cancelPending(502, "Bad Gateway");
    }
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (this.stopping) {
      writeDispatchResponse(res, jsonDispatchResponse(503, { error: "sidecar_stopping" }));
      return;
    }
    if (this.activeConnections >= this.maxConcurrentConnections) {
      writeDispatchResponse(res, jsonDispatchResponse(429, { error: "too_many_requests" }));
      return;
    }

    // Reserve admission slot BEFORE reading request body.
    this.activeConnections += 1;
    try {
      let body: Buffer;
      try {
        body = await readIncomingBody(req, this.maxBodyBytes, this.bodyReadTimeoutMs);
      } catch (error) {
        const msg = error instanceof Error ? error.message : "";
        if (msg === "sidecar_body_read_timeout") {
          writeDispatchResponse(res, jsonDispatchResponse(408, { error: "request_body_timeout" }));
          return;
        }
        writeDispatchResponse(res, jsonDispatchResponse(413, { error: "request_body_too_large" }));
        return;
      }

      const out = await this.dispatchHttp(
        {
          method: req.method ?? "GET",
          url: req.url ?? "/",
          headers: req.headers,
          body,
        },
        { slotAlreadyReserved: true },
      );
      writeDispatchResponse(res, out);
    } finally {
      this.activeConnections = Math.max(0, this.activeConnections - 1);
    }
  }

  private async dispatchForwardHttpProxy(
    method: string,
    rawUrl: string,
    headers: Record<string, string | string[] | undefined>,
    body: Buffer,
  ): Promise<SidecarDispatchResponse> {
    let target: URL;
    try {
      target = new URL(rawUrl);
    } catch {
      return jsonDispatchResponse(400, { error: "invalid_proxy_url" });
    }
    if (target.protocol !== "http:" || target.username || target.password) {
      return jsonDispatchResponse(403, { error: "egress_protocol_forbidden" });
    }
    const port = target.port ? Number.parseInt(target.port, 10) : 80;
    if (!this.isEgressAllowed(target.hostname, port)) {
      return jsonDispatchResponse(403, { error: "egress_host_denied" });
    }

    let targetIp: string;
    try {
      targetIp = await this.resolvePublicIp(target.hostname);
    } catch {
      return jsonDispatchResponse(403, { error: "egress_private_ip_blocked" });
    }

    // Rebuild request framing strictly from the buffered body and strip both static
    // and Connection-nominated hop-by-hop headers.
    const nominated = connectionNominatedHeaders(headers);
    const forwardHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers)) {
      if (value === undefined) continue;
      const lower = key.toLowerCase();
      if (lower === "host" || lower === "content-length" || HOP_BY_HOP_HEADERS.has(lower) || nominated.has(lower)) {
        continue;
      }
      forwardHeaders[lower] = Array.isArray(value) ? value.join(", ") : value;
    }
    forwardHeaders.host = target.host;
    if (body.byteLength > 0) {
      forwardHeaders["content-length"] = String(body.byteLength);
    } else if (method !== "GET" && method !== "HEAD") {
      forwardHeaders["content-length"] = "0";
    }

    return new Promise<SidecarDispatchResponse>((resolveReq) => {
      const upstreamReq = httpRequest(
        {
          host: targetIp,
          port,
          method,
          path: `${target.pathname}${target.search}`,
          headers: forwardHeaders,
          timeout: this.upstreamTimeoutMs,
        },
        (upstreamRes) => {
          const outHeaders = sanitizeResponseHeaders(upstreamRes.headers);
          const chunks: Buffer[] = [];
          let total = 0;
          let overflow = false;
          upstreamRes.on("data", (chunk: Buffer) => {
            if (overflow) return;
            total += chunk.byteLength;
            if (total > this.maxBodyBytes) {
              overflow = true;
              upstreamRes.destroy();
              resolveReq(jsonDispatchResponse(502, { error: "upstream_response_too_large" }));
              return;
            }
            chunks.push(chunk);
          });
          upstreamRes.on("end", () => {
            if (overflow) return;
            const payload = Buffer.concat(chunks);
            resolveReq({
              status: upstreamRes.statusCode ?? 502,
              headers: {
                ...outHeaders,
                "content-length": String(payload.byteLength),
              },
              body: payload,
            });
          });
          upstreamRes.on("error", () => {
            resolveReq(jsonDispatchResponse(502, { error: "upstream_read_failed" }));
          });
        },
      );
      upstreamReq.on("timeout", () => {
        upstreamReq.destroy(new Error("timeout"));
      });
      upstreamReq.on("error", () => {
        resolveReq(jsonDispatchResponse(502, { error: "upstream_connect_failed" }));
      });
      if (body.byteLength > 0) {
        upstreamReq.write(body);
      }
      upstreamReq.end();
    });
  }

  private async dispatchTalkbackBridge(
    method: string,
    rawUrl: string,
    headers: Record<string, string | string[] | undefined>,
    body: Buffer,
  ): Promise<SidecarDispatchResponse> {
    if (!this.options.dispatchTalkback && !this.options.talkbackUpstreamUrl) {
      return jsonDispatchResponse(404, { error: "talkback_not_configured" });
    }
    const suffix = rawUrl === "/talkback" ? "/" : rawUrl.slice("/talkback".length);
    const safeSuffix = sanitizeProxySuffix(suffix);
    if (!safeSuffix) {
      return jsonDispatchResponse(400, { error: "invalid_talkback_path" });
    }

    if (this.options.dispatchTalkback) {
      try {
        const result = await this.options.dispatchTalkback({
          method,
          path: safeSuffix,
          headers,
          body: body.toString("utf8"),
        });
        const outBuf = Buffer.from(result.body, "utf8");
        return {
          status: result.status,
          headers: {
            "content-type": result.contentType,
            "content-length": String(outBuf.byteLength),
          },
          body: outBuf,
        };
      } catch (error) {
        this.options.onError?.("talkback_dispatch", error);
        return jsonDispatchResponse(502, { error: "talkback_bridge_failed" });
      }
    }

    const abort = new AbortController();
    this.activeAborts.add(abort);
    const timer = setTimeout(() => abort.abort(new Error("talkback_timeout")), this.upstreamTimeoutMs);
    try {
      const targetUrl = `${this.options.talkbackUpstreamUrl!.replace(/\/+$/, "")}${safeSuffix}`;
      const outHeaders = new Headers();
      const token = headers["x-scout-talkback-token"];
      if (typeof token === "string") outHeaders.set("x-scout-talkback-token", token);
      const auth = headers.authorization;
      if (typeof auth === "string") outHeaders.set("authorization", auth);
      const ct = headers["content-type"];
      if (typeof ct === "string") outHeaders.set("content-type", ct);

      const upstreamRes = await this.talkbackFetch(targetUrl, {
        method,
        headers: outHeaders,
        ...(method !== "GET" && method !== "HEAD" && body.byteLength > 0 ? { body: new Uint8Array(body) } : {}),
        redirect: "error",
        signal: abort.signal,
      });
      const respBuf = await readBoundedResponseBuffer(upstreamRes, this.maxBodyBytes);
      return {
        status: upstreamRes.status,
        headers: {
          "content-type": upstreamRes.headers.get("content-type") ?? "application/json; charset=utf-8",
          "content-length": String(respBuf.byteLength),
        },
        body: respBuf,
      };
    } catch (error) {
      this.options.onError?.("talkback_fetch", error);
      return jsonDispatchResponse(502, { error: "talkback_bridge_failed" });
    } finally {
      clearTimeout(timer);
      this.activeAborts.delete(abort);
    }
  }

  private async resolveWagAccessToken(
    routeId: string,
    auth: SandboxProxiedWagAuth,
    leaseSignal: AbortSignal,
  ): Promise<string> {
    if (this.isRevoked(leaseSignal)) {
      throw new Error("sidecar_revoked");
    }
    const now = this.now();
    const cached = this.wagTokenCache.get(routeId);
    if (cached && cached.expiresAt - this.wagRefreshSkewMs > now) {
      return cached.accessToken;
    }
    const existing = this.pendingWagExchanges.get(routeId);
    if (existing) {
      return existing;
    }

    const exchangePromise = (async () => {
      if (this.isRevoked(leaseSignal)) {
        throw new Error("sidecar_revoked");
      }
      if (!this.options.mintWorkloadGrant) {
        throw new Error("wag_minter_not_configured");
      }
      const { url: tokenUrl, targetIp } = await this.resolveSafeUpstream(auth.tokenEndpoint);
      if (this.isRevoked(leaseSignal)) {
        throw new Error("sidecar_revoked");
      }

      const assertion = await this.options.mintWorkloadGrant({
        leaseId: this.leaseId,
        routeId,
        audience: auth.audience,
        ...(auth.scope ? { scope: auth.scope } : {}),
      });
      if (this.isRevoked(leaseSignal)) {
        throw new Error("sidecar_revoked");
      }
      if (!assertion || typeof assertion !== "string") {
        throw new Error("wag_assertion_empty");
      }

      const form = new URLSearchParams();
      form.set("grant_type", WORKLOAD_GRANT_TYPE);
      form.set("assertion", assertion);
      if (auth.resource) form.set("resource", auth.resource);
      if (auth.scope) form.set("scope", auth.scope);

      const { controller, cleanup } = this.createLinkedAbort(
        leaseSignal,
        this.upstreamTimeoutMs,
        "wag_exchange_timeout",
      );
      try {
        if (this.isRevoked(leaseSignal)) {
          throw new Error("sidecar_revoked");
        }
        const response = await this.pinnedHttps({
          url: tokenUrl,
          targetIp,
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
          },
          body: Buffer.from(form.toString(), "utf8"),
          maxResponseBytes: DEFAULT_MAX_TOKEN_RESPONSE_BYTES,
          timeoutMs: this.upstreamTimeoutMs,
          signal: controller.signal,
        });
        if (this.isRevoked(leaseSignal)) {
          throw new Error("sidecar_revoked");
        }
        if (response.status < 200 || response.status >= 300) {
          throw new Error(`wag_exchange_http_${response.status}`);
        }
        const parsed = JSON.parse(response.body.toString("utf8")) as {
          access_token?: unknown;
          token_type?: unknown;
          expires_in?: unknown;
        };
        if (
          typeof parsed.access_token !== "string"
          || parsed.access_token.trim().length === 0
          || /[\r\n\0]/.test(parsed.access_token)
        ) {
          throw new Error("wag_invalid_access_token");
        }
        if (typeof parsed.token_type !== "string" || parsed.token_type.toLowerCase() !== "bearer") {
          throw new Error("wag_unsupported_token_type");
        }
        // Distinguish absent expires_in (do not cache) from invalid <= 0 expires_in (reject).
        if (parsed.expires_in !== undefined) {
          if (typeof parsed.expires_in !== "number" || !Number.isFinite(parsed.expires_in) || parsed.expires_in <= 0) {
            throw new Error("wag_invalid_expires_in");
          }
          if (!this.isRevoked(leaseSignal)) {
            const ttlSeconds = Math.max(1, Math.min(Math.floor(parsed.expires_in), MAX_CACHED_WAG_TOKEN_TTL_SECONDS));
            this.wagTokenCache.set(routeId, {
              accessToken: parsed.access_token,
              expiresAt: this.now() + ttlSeconds * 1000,
            });
          }
        }
        return parsed.access_token;
      } finally {
        cleanup();
      }
    })().finally(() => {
      this.pendingWagExchanges.delete(routeId);
    });

    this.pendingWagExchanges.set(routeId, exchangePromise);
    return exchangePromise;
  }

  private async dispatchReverseAuthProxy(
    method: string,
    rawUrl: string,
    headers: Record<string, string | string[] | undefined>,
    body: Buffer,
  ): Promise<SidecarDispatchResponse> {
    const leaseSignal = this.leaseAbort.signal;
    if (this.isRevoked(leaseSignal)) {
      return jsonDispatchResponse(503, { error: "sidecar_stopping" });
    }
    const rest = rawUrl.slice("/proxy/".length);
    const slashIdx = rest.indexOf("/");
    const queryIdx = rest.indexOf("?");
    let routeId: string;
    let suffix: string;
    if (slashIdx >= 0 && (queryIdx < 0 || slashIdx < queryIdx)) {
      routeId = rest.slice(0, slashIdx);
      suffix = rest.slice(slashIdx);
    } else if (queryIdx >= 0) {
      routeId = rest.slice(0, queryIdx);
      suffix = `/${rest.slice(queryIdx)}`;
    } else {
      routeId = rest;
      suffix = "/";
    }

    const route = this.routes.get(routeId);
    if (!route) {
      return jsonDispatchResponse(404, { error: "proxied_route_not_found" });
    }

    const safeSuffix = sanitizeProxySuffix(suffix);
    if (!safeSuffix) {
      return jsonDispatchResponse(400, { error: "invalid_proxied_path" });
    }

    // Resolve upstream target and pin its validated public IP BEFORE injecting any credentials.
    let upstreamTarget: { url: URL; targetIp: string };
    try {
      upstreamTarget = await this.resolveSafeUpstream(`${route.upstreamOrigin}${safeSuffix}`);
    } catch (error) {
      this.options.onError?.("reverse_proxy_ssrf", error);
      return jsonDispatchResponse(403, { error: "upstream_forbidden" });
    }
    if (this.isRevoked(leaseSignal)) {
      return jsonDispatchResponse(503, { error: "sidecar_stopping" });
    }

    const nominated = connectionNominatedHeaders(headers);
    const outboundHeaders: Record<string, string> = {};
    for (const [key, value] of Object.entries(headers)) {
      if (value === undefined) continue;
      const lower = key.toLowerCase();
      if (STRIPPED_AUTH_AND_FRAMING_HEADERS.has(lower) || nominated.has(lower)) continue;
      outboundHeaders[lower] = Array.isArray(value) ? value.join(", ") : value;
    }

    if (route.auth.mode === "header") {
      if (!this.options.resolveHostSecret) {
        return jsonDispatchResponse(503, { error: "proxied_secret_resolver_not_configured" });
      }
      let secretValue: string | undefined;
      try {
        secretValue = await this.options.resolveHostSecret(route.auth.envVar);
      } catch (error) {
        this.options.onError?.("resolve_host_secret", error);
        return jsonDispatchResponse(503, { error: "proxied_credential_unavailable" });
      }
      if (this.isRevoked(leaseSignal)) {
        return jsonDispatchResponse(503, { error: "sidecar_stopping" });
      }
      if (!secretValue || /[\r\n\0]/.test(secretValue)) {
        return jsonDispatchResponse(503, { error: "proxied_credential_unavailable" });
      }
      outboundHeaders[route.auth.headerName.toLowerCase()] = `${route.auth.valuePrefix ?? ""}${secretValue}`;
    } else {
      try {
        const accessToken = await this.resolveWagAccessToken(route.id, route.auth, leaseSignal);
        if (this.isRevoked(leaseSignal)) {
          return jsonDispatchResponse(503, { error: "sidecar_stopping" });
        }
        outboundHeaders.authorization = `Bearer ${accessToken}`;
      } catch (error) {
        if (this.isRevoked(leaseSignal)) {
          return jsonDispatchResponse(503, { error: "sidecar_stopping" });
        }
        this.options.onError?.("wag_token_exchange", error);
        return jsonDispatchResponse(502, { error: "wag_token_exchange_failed" });
      }
    }

    if (this.isRevoked(leaseSignal)) {
      return jsonDispatchResponse(503, { error: "sidecar_stopping" });
    }
    const { controller, cleanup } = this.createLinkedAbort(
      leaseSignal,
      this.upstreamTimeoutMs,
      "upstream_timeout",
    );

    try {
      const upstreamRes = await this.pinnedHttps({
        url: upstreamTarget.url,
        targetIp: upstreamTarget.targetIp,
        method,
        headers: outboundHeaders,
        ...(method !== "GET" && method !== "HEAD" && body.byteLength > 0 ? { body } : {}),
        maxResponseBytes: this.maxBodyBytes,
        timeoutMs: this.upstreamTimeoutMs,
        signal: controller.signal,
      });

      if (upstreamRes.status === 401 && route.auth.mode === "wag") {
        this.wagTokenCache.delete(route.id);
      }

      const responseHeaders = sanitizeResponseHeaders(upstreamRes.headers);
      responseHeaders["content-length"] = String(upstreamRes.body.byteLength);
      return {
        status: upstreamRes.status,
        headers: responseHeaders,
        body: upstreamRes.body,
      };
    } catch (error) {
      if (this.isRevoked(leaseSignal)) {
        return jsonDispatchResponse(503, { error: "sidecar_stopping" });
      }
      this.options.onError?.("proxied_upstream", error);
      return jsonDispatchResponse(502, { error: "proxied_upstream_failed" });
    } finally {
      cleanup();
    }
  }
}
