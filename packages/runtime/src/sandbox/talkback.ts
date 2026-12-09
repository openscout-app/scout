/**
 * Per-lease Scout talk-back forwarder for sandboxed flights.
 *
 * A sandboxed harness never reaches the host runtime's loopback port directly
 * and never holds a Scout `st1` turn credential. Instead, this forwarder binds
 * a per-lease HTTP listener (or sits inside the egress sidecar), checks an
 * ephemeral lease bearer token, enforces the lease's allowed AccessAction scope
 * (defaulting to `["message", "read-own"]` so a sandboxed agent cannot escape
 * through the agent graph by asking an unsandboxed host agent), and attaches a
 * freshly minted `st1` turn credential to every forwarded upstream request.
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
};

/**
 * Map a talk-back HTTP route to the required AccessAction.
 * Unknown or administrative routes return null and are refused with HTTP 403.
 */
export function classifyTalkbackRoute(method: string, rawPath: string): TalkbackRoutePolicy | null {
  const path = rawPath.split("?")[0] ?? rawPath;
  const upper = method.toUpperCase();

  // Outbound asks / task dispatches require explicit `request` scope (denied by default).
  if (
    upper === "POST"
    && (path === "/v1/invocations" || path === "/v1/deliver" || path === "/v1/asks")
  ) {
    return { action: "request" };
  }

  // Replies, status updates, posts, and shows require `message` scope.
  if (
    upper === "POST"
    && (
      path === "/v1/messages"
      || path === "/v1/posts"
      || path === "/v1/shows"
      || /^\/v1\/invocations\/[^/]+\/reply$/.test(path)
      || /^\/v1\/flights\/[^/]+\/progress$/.test(path)
    )
  ) {
    return { action: "message" };
  }

  // Own-flight and conversation reads require `read-own` scope.
  if (
    upper === "GET"
    && (
      path === "/health"
      || /^\/v1\/invocations\/[^/]+$/.test(path)
      || /^\/v1\/flights\/[^/]+$/.test(path)
      || /^\/v1\/conversations\/[^/]+\/messages$/.test(path)
    )
  ) {
    return { action: "read-own" };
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
    const minted = await this.options.mintCredential({
      leaseId: this.leaseId,
      flightId: this.flightId,
      scope: [...this.scope],
    });
    this.cachedCredential = minted;
    return minted.credential;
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
    this.listeningUrl = `http://${host}:${address.port}`;
    return { url: this.listeningUrl, sessionToken: this.sessionToken, scope: [...this.scope] };
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.listeningUrl = null;
    this.cachedCredential = null;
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

    const method = input.method || "GET";
    const path = input.path || "/";
    const routePolicy = classifyTalkbackRoute(method, path);
    if (!routePolicy) {
      return {
        status: 403,
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify({
          error: "sandbox_talkback_route_denied",
          detail: `Route ${method} ${path} is not permitted from a sandbox lease.`,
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
        path,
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
