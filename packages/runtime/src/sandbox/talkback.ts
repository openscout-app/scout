/**
 * Per-lease Scout talk-back forwarder for sandboxed flights.
 *
 * A sandboxed harness never reaches the host runtime's loopback port directly
 * and never holds a Scout `st1` turn credential. Instead, this forwarder binds
 * a per-lease HTTP listener (or sits inside the egress sidecar), checks an
 * ephemeral lease bearer token, strictly validates and scopes the route path
 * (preventing path traversal and cross-flight reads), enforces the lease's
 * allowed AccessAction scope (defaulting to `["message", "read-own"]` so a
 * sandboxed agent cannot escape through the agent graph by asking an
 * unsandboxed host agent), and attaches a freshly minted `st1` turn credential
 * to every forwarded upstream request.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  defaultSandboxTalkbackScope,
  type AccessAction,
} from "@openscout/protocol";

export type TalkbackMintCredential = (input: {
  leaseId: string;
  flightId: string;
  scope: AccessAction[];
}) => Promise<{ credential: string; expiresAt: number }>;

export type TalkbackUpstreamForwarder = (input: {
  method: string;
  path: string;
  body: string;
  contentType?: string;
  turnCredential: string;
  scope: AccessAction[];
  leaseId: string;
  flightId: string;
}) => Promise<{ status: number; body: string; contentType?: string }>;

export type SandboxTalkbackForwarderOptions = {
  leaseId: string;
  flightId: string;
  /** Optional invocation ID bound to this lease; restricts invocation read/reply routes to this ID. */
  invocationId?: string;
  /** Optional conversation ID bound to this lease; restricts conversation message reads to this ID. */
  conversationId?: string;
  /** When false (default), outbound asks (`request` scope) are denied with HTTP 403. */
  allowOutboundAsks?: boolean;
  /** Host address to bind (default: "127.0.0.1"). */
  bindHost?: string;
  /** Port to bind (default: 0 for ephemeral). */
  bindPort?: number;
  /** Mint a fresh `st1` turn credential on demand and before expiry. */
  mintCredential: TalkbackMintCredential;
  /** Forward an authorized request upstream to the local runtime. */
  forward: TalkbackUpstreamForwarder;
  /** Refresh window before credential expiry (default: 5 min). */
  refreshSkewMs?: number;
  now?: () => number;
};

export type TalkbackRoutePolicy = {
  action: "message" | "read-own" | "request";
  normalizedPath: string;
  flightIdParam?: string;
  invocationIdParam?: string;
  conversationIdParam?: string;
};

const SAFE_SEGMENT = "[A-Za-z0-9._-]+";
const INVOCATION_REPLY_RE = new RegExp(`^/v1/invocations/(${SAFE_SEGMENT})/reply$`);
const FLIGHT_PROGRESS_RE = new RegExp(`^/v1/flights/(${SAFE_SEGMENT})/progress$`);
const INVOCATION_GET_RE = new RegExp(`^/v1/invocations/(${SAFE_SEGMENT})$`);
const FLIGHT_GET_RE = new RegExp(`^/v1/flights/(${SAFE_SEGMENT})$`);
const CONVERSATION_MESSAGES_RE = new RegExp(`^/v1/conversations/(${SAFE_SEGMENT})/messages$`);

/**
 * Normalize and validate a talk-back request path, rejecting dot segments,
 * percent-encoded slashes/dots/nulls, backslashes, double slashes, and control characters.
 */
function sanitizeTalkbackPath(rawPath: string): string | null {
  if (!rawPath || !rawPath.startsWith("/") || /[\0-\x1f\x7f\\]/.test(rawPath)) {
    return null;
  }
  const [pathname] = rawPath.split("?");
  if (!pathname || pathname.includes("//") || /%(?:2e|2f|5c|00)/i.test(pathname)) {
    return null;
  }
  const segments = pathname.split("/").slice(1);
  if (segments.some((seg) => seg === "." || seg === "..")) {
    return null;
  }
  return pathname;
}

/**
 * Map a talk-back HTTP route to the required AccessAction.
 * Unknown, malformed, traversal, or administrative routes return null and are refused with HTTP 403.
 */
export function classifyTalkbackRoute(method: string, rawPath: string): TalkbackRoutePolicy | null {
  const path = sanitizeTalkbackPath(rawPath);
  if (!path) return null;
  const upper = method.toUpperCase();

  // Outbound asks / task dispatches require explicit `request` scope (denied by default).
  if (
    upper === "POST"
    && (path === "/v1/invocations" || path === "/v1/deliver" || path === "/v1/asks")
  ) {
    return { action: "request", normalizedPath: path };
  }

  // Replies, status updates, posts, and shows require `message` scope.
  if (upper === "POST") {
    if (path === "/v1/messages" || path === "/v1/posts" || path === "/v1/shows") {
      return { action: "message", normalizedPath: path };
    }
    const invReply = INVOCATION_REPLY_RE.exec(path);
    if (invReply) {
      return { action: "message", normalizedPath: path, invocationIdParam: invReply[1] };
    }
    const flightProgress = FLIGHT_PROGRESS_RE.exec(path);
    if (flightProgress) {
      return { action: "message", normalizedPath: path, flightIdParam: flightProgress[1] };
    }
  }

  // Own-flight and conversation reads require `read-own` scope.
  if (upper === "GET") {
    if (path === "/health") {
      return { action: "read-own", normalizedPath: path };
    }
    const invGet = INVOCATION_GET_RE.exec(path);
    if (invGet) {
      return { action: "read-own", normalizedPath: path, invocationIdParam: invGet[1] };
    }
    const flightGet = FLIGHT_GET_RE.exec(path);
    if (flightGet) {
      return { action: "read-own", normalizedPath: path, flightIdParam: flightGet[1] };
    }
    const convGet = CONVERSATION_MESSAGES_RE.exec(path);
    if (convGet) {
      return { action: "read-own", normalizedPath: path, conversationIdParam: convGet[1] };
    }
  }

  return null;
}

function constantTimeTokenMatch(expected: string, received: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(received, "utf8");
  if (a.byteLength !== b.byteLength) return false;
  return timingSafeEqual(a, b);
}

async function readBody(req: IncomingMessage, maxBytes = 1024 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new Error("talkback_body_too_large");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
  });
  res.end(body);
}

export class SandboxTalkbackForwarder {
  readonly leaseId: string;
  readonly flightId: string;
  readonly scope: AccessAction[];
  readonly sessionToken: string;
  private readonly options: SandboxTalkbackForwarderOptions;
  private readonly refreshSkewMs: number;
  private readonly now: () => number;
  private server: Server | null = null;
  private listeningUrl: string | null = null;
  private cachedCredential: { credential: string; expiresAt: number } | null = null;
  private pendingMint: Promise<string> | null = null;

  constructor(options: SandboxTalkbackForwarderOptions) {
    this.options = options;
    this.leaseId = options.leaseId;
    this.flightId = options.flightId;
    this.scope = defaultSandboxTalkbackScope(options.allowOutboundAsks === true);
    this.sessionToken = `stb_${randomBytes(24).toString("hex")}`;
    this.refreshSkewMs = options.refreshSkewMs ?? 5 * 60_000;
    this.now = options.now ?? (() => Date.now());
  }

  get url(): string {
    if (!this.listeningUrl) {
      throw new Error("SandboxTalkbackForwarder has not been started.");
    }
    return this.listeningUrl;
  }

  private async currentCredential(): Promise<string> {
    const now = this.now();
    if (
      this.cachedCredential
      && this.cachedCredential.expiresAt - this.refreshSkewMs > now
    ) {
      return this.cachedCredential.credential;
    }
    if (!this.pendingMint) {
      this.pendingMint = this.options
        .mintCredential({
          leaseId: this.leaseId,
          flightId: this.flightId,
          scope: [...this.scope],
        })
        .then((minted) => {
          this.cachedCredential = minted;
          return minted.credential;
        })
        .finally(() => {
          this.pendingMint = null;
        });
    }
    return this.pendingMint;
  }

  async start(): Promise<{ url: string; sessionToken: string; scope: AccessAction[] }> {
    if (this.server) {
      return { url: this.url, sessionToken: this.sessionToken, scope: [...this.scope] };
    }
    const host = this.options.bindHost ?? "127.0.0.1";
    const port = this.options.bindPort ?? 0;

    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });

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
      throw new Error("Failed to resolve SandboxTalkbackForwarder TCP address.");
    }
    this.server = server;
    const formattedHost = host.includes(":") ? `[${host}]` : host;
    this.listeningUrl = `http://${formattedHost}:${address.port}`;
    return { url: this.listeningUrl, sessionToken: this.sessionToken, scope: [...this.scope] };
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.listeningUrl = null;
    this.cachedCredential = null;
    this.pendingMint = null;
    if (!server) return;
    await new Promise<void>((resolveStop) => {
      server.close(() => resolveStop());
    });
  }

  async dispatch(input: {
    method: string;
    path: string;
    headers?: Record<string, string | string[] | undefined>;
    body?: string;
  }): Promise<{ status: number; body: string; contentType: string }> {
    const tokenHeader =
      input.headers?.["x-scout-talkback-token"]
      ?? input.headers?.["X-Scout-Talkback-Token"];
    const receivedToken = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
    if (!receivedToken || !constantTimeTokenMatch(this.sessionToken, receivedToken)) {
      return {
        status: 401,
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify({
          error: "sandbox_talkback_unauthorized",
          detail: "Missing or invalid per-lease talk-back token.",
        }),
      };
    }

    const method = (input.method || "GET").toUpperCase();
    const rawPath = input.path || "/";
    const routePolicy = classifyTalkbackRoute(method, rawPath);
    if (!routePolicy) {
      return {
        status: 403,
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify({
          error: "sandbox_talkback_route_denied",
          detail: `Route ${method} ${rawPath} is not permitted from a sandbox lease.`,
        }),
      };
    }

    // Enforce own-flight / own-invocation / own-conversation binding so a sandbox
    // cannot read or mutate another flight's records through the talk-back channel.
    if (routePolicy.flightIdParam && routePolicy.flightIdParam !== this.flightId) {
      return {
        status: 403,
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify({
          error: "sandbox_talkback_cross_flight_denied",
          detail: `Sandbox lease ${this.leaseId} may only access its own flight ${this.flightId}.`,
        }),
      };
    }
    if (
      routePolicy.invocationIdParam
      && this.options.invocationId
      && routePolicy.invocationIdParam !== this.options.invocationId
    ) {
      return {
        status: 403,
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify({
          error: "sandbox_talkback_cross_invocation_denied",
          detail: `Sandbox lease ${this.leaseId} may only access its own invocation ${this.options.invocationId}.`,
        }),
      };
    }
    if (
      routePolicy.conversationIdParam
      && this.options.conversationId
      && routePolicy.conversationIdParam !== this.options.conversationId
    ) {
      return {
        status: 403,
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify({
          error: "sandbox_talkback_cross_conversation_denied",
          detail: `Sandbox lease ${this.leaseId} may only read its own conversation.`,
        }),
      };
    }

    if (!this.scope.includes(routePolicy.action)) {
      return {
        status: 403,
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify({
          error: routePolicy.action === "request"
            ? "sandbox_outbound_ask_denied"
            : "sandbox_talkback_scope_denied",
          detail: `Sandbox lease ${this.leaseId} scope [${this.scope.join(", ")}] does not grant '${routePolicy.action}'.`,
          scope: this.scope,
        }),
      };
    }

    const contentTypeHeader = input.headers?.["content-type"] ?? input.headers?.["Content-Type"];
    const contentType = Array.isArray(contentTypeHeader) ? contentTypeHeader[0] : contentTypeHeader;

    try {
      const turnCredential = await this.currentCredential();
      const upstream = await this.options.forward({
        method,
        path: routePolicy.normalizedPath,
        body: input.body ?? "",
        contentType,
        turnCredential,
        scope: [...this.scope],
        leaseId: this.leaseId,
        flightId: this.flightId,
      });
      return {
        status: upstream.status,
        contentType: upstream.contentType ?? "application/json; charset=utf-8",
        body: upstream.body,
      };
    } catch (error) {
      return {
        status: 502,
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify({
          error: "sandbox_talkback_upstream_error",
          detail: error instanceof Error ? error.message : String(error),
        }),
      };
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    let body = "";
    try {
      body = await readBody(req);
    } catch (error) {
      sendJson(res, 413, {
        error: "sandbox_talkback_body_too_large",
        detail: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    const result = await this.dispatch({
      method: req.method ?? "GET",
      path: req.url ?? "/",
      headers: req.headers,
      body,
    });
    res.writeHead(result.status, {
      "content-type": result.contentType,
      "content-length": Buffer.byteLength(result.body),
    });
    res.end(result.body);
  }
}
