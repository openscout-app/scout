/**
 * Per-lease Scout talk-back forwarder for sandboxed flights.
 *
 * A sandboxed harness never reaches the host runtime's loopback port directly
 * and never holds a Scout `st1` turn credential. Instead, this forwarder binds
 * a per-lease HTTP listener (or sits inside the egress sidecar), authenticates
 * headers BEFORE reading any body, strictly validates and scopes route paths
 * and JSON body destinations (failing closed whenever a binding ID is absent
 * or mismatched), enforces the lease's allowed AccessAction scope (defaulting
 * to `["message", "read-own"]`), caps concurrency and payload sizes, and
 * attaches a freshly minted `st1` turn credential to forwarded requests.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import {
  defaultSandboxTalkbackScope,
  type AccessAction,
} from "@openscout/protocol";

const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const DEFAULT_MAX_IN_FLIGHT = 8;
const DEFAULT_FORWARD_TIMEOUT_MS = 30_000;
const DEFAULT_STOP_TIMEOUT_MS = 2_000;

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
  signal?: AbortSignal;
}) => Promise<{ status: number; body: string; contentType?: string }>;

export type SandboxTalkbackForwarderOptions = {
  leaseId: string;
  flightId: string;
  /** Invocation ID bound to this lease; invocation read/reply routes fail closed if omitted. */
  invocationId?: string;
  /** Conversation ID bound to this lease; conversation reads and body conversationId fail closed if omitted. */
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
  /** Max request/response body bytes (default: 1 MiB). */
  maxBodyBytes?: number;
  /** Max concurrent in-flight requests per lease (default: 8). */
  maxInFlight?: number;
  /** Per-request upstream deadline in ms (default: 30s). */
  forwardTimeoutMs?: number;
  now?: () => number;
};

export type TalkbackRoutePolicy = {
  action: "message" | "read-own" | "request";
  normalizedPath: string;
  flightIdParam?: string;
  invocationIdParam?: string;
  conversationIdParam?: string;
  requiresBoundConversationInBody?: boolean;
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
      return {
        action: "message",
        normalizedPath: path,
        requiresBoundConversationInBody: path === "/v1/messages",
      };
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

async function readBody(req: IncomingMessage, maxBytes: number): Promise<string> {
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

function jsonResponse(status: number, payload: unknown): { status: number; body: string; contentType: string } {
  return {
    status,
    contentType: "application/json; charset=utf-8",
    body: JSON.stringify(payload),
  };
}

function sendResult(res: ServerResponse, result: { status: number; body: string; contentType: string }): void {
  res.writeHead(result.status, {
    "content-type": result.contentType,
    "content-length": Buffer.byteLength(result.body),
  });
  res.end(result.body);
}

export class SandboxTalkbackForwarder {
  readonly leaseId: string;
  readonly flightId: string;
  readonly scope: AccessAction[];
  readonly sessionToken: string;
  private readonly options: SandboxTalkbackForwarderOptions;
  private readonly refreshSkewMs: number;
  private readonly maxBodyBytes: number;
  private readonly maxInFlight: number;
  private readonly forwardTimeoutMs: number;
  private readonly now: () => number;
  private server: Server | null = null;
  private listeningUrl: string | null = null;
  private startPromise: Promise<{ url: string; sessionToken: string; scope: AccessAction[] }> | null = null;
  private stopping = false;
  private cachedCredential: { credential: string; expiresAt: number } | null = null;
  private pendingMint: Promise<string> | null = null;
  private inFlight = 0;
  private readonly activeAborts = new Set<AbortController>();

  constructor(options: SandboxTalkbackForwarderOptions) {
    this.options = options;
    this.leaseId = options.leaseId;
    this.flightId = options.flightId;
    this.scope = defaultSandboxTalkbackScope(options.allowOutboundAsks === true);
    this.sessionToken = `stb_${randomBytes(24).toString("hex")}`;
    this.refreshSkewMs = options.refreshSkewMs ?? 5 * 60_000;
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.maxInFlight = options.maxInFlight ?? DEFAULT_MAX_IN_FLIGHT;
    this.forwardTimeoutMs = options.forwardTimeoutMs ?? DEFAULT_FORWARD_TIMEOUT_MS;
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
    this.stopping = false;
    if (this.server && this.listeningUrl) {
      return { url: this.listeningUrl, sessionToken: this.sessionToken, scope: [...this.scope] };
    }
    if (this.startPromise) {
      return this.startPromise;
    }
    this.startPromise = (async () => {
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
      if (this.stopping) {
        server.close();
        throw new Error("SandboxTalkbackForwarder was stopped while starting.");
      }
      this.server = server;
      const formattedHost = host.includes(":") ? `[${host}]` : host;
      this.listeningUrl = `http://${formattedHost}:${address.port}`;
      return { url: this.listeningUrl, sessionToken: this.sessionToken, scope: [...this.scope] };
    })();

    try {
      return await this.startPromise;
    } finally {
      this.startPromise = null;
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.startPromise) {
      await this.startPromise.catch(() => undefined);
    }
    for (const controller of this.activeAborts) {
      controller.abort(new Error("Talkback forwarder stopping."));
    }
    this.activeAborts.clear();
    const server = this.server;
    this.server = null;
    this.listeningUrl = null;
    this.cachedCredential = null;
    this.pendingMint = null;
    if (!server) return;
    await Promise.race([
      new Promise<void>((resolveStop) => {
        server.close(() => resolveStop());
        (server as Server & { closeAllConnections?: () => void }).closeAllConnections?.();
      }),
      new Promise<void>((resolveTimeout) => setTimeout(resolveTimeout, DEFAULT_STOP_TIMEOUT_MS)),
    ]);
  }

  /**
   * Authenticate token and authorize method/path/ownership BEFORE reading any request body.
   */
  private authorizeRequestHead(input: {
    method: string;
    path: string;
    headers?: Record<string, string | string[] | undefined>;
  }): { ok: true; method: string; policy: TalkbackRoutePolicy } | { ok: false; response: { status: number; body: string; contentType: string } } {
    const tokenHeader =
      input.headers?.["x-scout-talkback-token"]
      ?? input.headers?.["X-Scout-Talkback-Token"];
    const receivedToken = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
    if (!receivedToken || !constantTimeTokenMatch(this.sessionToken, receivedToken)) {
      return {
        ok: false,
        response: jsonResponse(401, {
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
        ok: false,
        response: jsonResponse(403, {
          error: "sandbox_talkback_route_denied",
          detail: `Route ${method} ${rawPath} is not permitted from a sandbox lease.`,
        }),
      };
    }

    // Fail closed on bound route families whenever the expected binding ID is absent or mismatched.
    if (routePolicy.flightIdParam && routePolicy.flightIdParam !== this.flightId) {
      return {
        ok: false,
        response: jsonResponse(403, {
          error: "sandbox_talkback_cross_flight_denied",
          detail: `Sandbox lease ${this.leaseId} may only access its own flight ${this.flightId}.`,
        }),
      };
    }
    if (routePolicy.invocationIdParam) {
      if (!this.options.invocationId || routePolicy.invocationIdParam !== this.options.invocationId) {
        return {
          ok: false,
          response: jsonResponse(403, {
            error: "sandbox_talkback_cross_invocation_denied",
            detail: `Sandbox lease ${this.leaseId} may only access its bound invocation.`,
          }),
        };
      }
    }
    if (routePolicy.conversationIdParam) {
      if (!this.options.conversationId || routePolicy.conversationIdParam !== this.options.conversationId) {
        return {
          ok: false,
          response: jsonResponse(403, {
            error: "sandbox_talkback_cross_conversation_denied",
            detail: `Sandbox lease ${this.leaseId} may only read its bound conversation.`,
          }),
        };
      }
    }
    if (routePolicy.requiresBoundConversationInBody && !this.options.conversationId) {
      return {
        ok: false,
        response: jsonResponse(403, {
          error: "sandbox_talkback_cross_conversation_denied",
          detail: "Message posting requires a bound conversation on this sandbox lease.",
        }),
      };
    }

    if (!this.scope.includes(routePolicy.action)) {
      return {
        ok: false,
        response: jsonResponse(403, {
          error: routePolicy.action === "request"
            ? "sandbox_outbound_ask_denied"
            : "sandbox_talkback_scope_denied",
          detail: `Sandbox lease ${this.leaseId} scope [${this.scope.join(", ")}] does not grant '${routePolicy.action}'.`,
          scope: this.scope,
        }),
      };
    }

    return { ok: true, method, policy: routePolicy };
  }

  /**
   * Validate JSON body destinations on mutating message/post/show routes so a
   * sandbox cannot target another conversation, flight, or invocation via body fields.
   */
  private validatePostBodyOwnership(
    policy: TalkbackRoutePolicy,
    body: string,
  ): { ok: true } | { ok: false; response: { status: number; body: string; contentType: string } } {
    if (policy.action !== "message") return { ok: true };
    if (!body.trim()) {
      if (policy.requiresBoundConversationInBody) {
        return {
          ok: false,
          response: jsonResponse(400, {
            error: "sandbox_talkback_invalid_json",
            detail: "POST /v1/messages requires a non-empty JSON object body.",
          }),
        };
      }
      return { ok: true };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      return {
        ok: false,
        response: jsonResponse(400, {
          error: "sandbox_talkback_invalid_json",
          detail: "Talk-back message routes require a valid JSON object body.",
        }),
      };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {
        ok: false,
        response: jsonResponse(400, {
          error: "sandbox_talkback_invalid_json",
          detail: "Talk-back message body must be a JSON object.",
        }),
      };
    }
    const obj = parsed as Record<string, unknown>;

    if (obj.flightId !== undefined && obj.flightId !== this.flightId) {
      return {
        ok: false,
        response: jsonResponse(403, {
          error: "sandbox_talkback_cross_flight_denied",
          detail: "Body flightId does not match this sandbox lease's flight.",
        }),
      };
    }
    if (obj.invocationId !== undefined) {
      if (!this.options.invocationId || obj.invocationId !== this.options.invocationId) {
        return {
          ok: false,
          response: jsonResponse(403, {
            error: "sandbox_talkback_cross_invocation_denied",
            detail: "Body invocationId does not match this sandbox lease's bound invocation.",
          }),
        };
      }
    }
    // Categorically deny alternate destination fields on message/post/show routes.
    if (
      obj.channel !== undefined
      || obj.to !== undefined
      || obj.targetAgentId !== undefined
      || obj.recipient !== undefined
    ) {
      return {
        ok: false,
        response: jsonResponse(403, {
          error: "sandbox_talkback_cross_conversation_denied",
          detail: "Cannot specify arbitrary channel/recipient destination from a sandbox lease.",
        }),
      };
    }
    if (policy.requiresBoundConversationInBody && !this.options.conversationId) {
      return {
        ok: false,
        response: jsonResponse(403, {
          error: "sandbox_talkback_cross_conversation_denied",
          detail: "Message posting requires a bound conversation on this sandbox lease.",
        }),
      };
    }
    if (obj.conversationId !== undefined) {
      if (!this.options.conversationId || obj.conversationId !== this.options.conversationId) {
        return {
          ok: false,
          response: jsonResponse(403, {
            error: "sandbox_talkback_cross_conversation_denied",
            detail: "Body conversationId does not match this sandbox lease's bound conversation.",
          }),
        };
      }
    }
    return { ok: true };
  }

  private async executeAuthorizedDispatch(input: {
    method: string;
    policy: TalkbackRoutePolicy;
    headers?: Record<string, string | string[] | undefined>;
    body: string;
  }): Promise<{ status: number; body: string; contentType: string }> {
    const contentTypeHeader = input.headers?.["content-type"] ?? input.headers?.["Content-Type"];
    const contentType = Array.isArray(contentTypeHeader) ? contentTypeHeader[0] : contentTypeHeader;

    const reqAbort = new AbortController();
    this.activeAborts.add(reqAbort);
    let timer: ReturnType<typeof setTimeout> | null = null;
    const deadlinePromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        const err = new Error(`Talk-back request exceeded timeout (${this.forwardTimeoutMs}ms).`);
        reqAbort.abort(err);
        reject(err);
      }, this.forwardTimeoutMs);
    });

    try {
      const upstream = await Promise.race([
        (async () => {
          const turnCredential = await this.currentCredential();
          if (reqAbort.signal.aborted) {
            throw reqAbort.signal.reason ?? new Error("Talk-back request aborted.");
          }
          return this.options.forward({
            method: input.method,
            path: input.policy.normalizedPath,
            body: input.body,
            contentType,
            turnCredential,
            scope: [...this.scope],
            leaseId: this.leaseId,
            flightId: this.flightId,
            signal: reqAbort.signal,
          });
        })(),
        deadlinePromise,
      ]);
      if (Buffer.byteLength(upstream.body, "utf8") > this.maxBodyBytes) {
        return jsonResponse(502, {
          error: "sandbox_talkback_response_too_large",
          detail: "Upstream talk-back response exceeded maximum size.",
        });
      }
      return {
        status: upstream.status,
        contentType: upstream.contentType ?? "application/json; charset=utf-8",
        body: upstream.body,
      };
    } catch (error) {
      return jsonResponse(502, {
        error: "sandbox_talkback_upstream_error",
        detail: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (timer) clearTimeout(timer);
      this.activeAborts.delete(reqAbort);
    }
  }

  async dispatch(input: {
    method: string;
    path: string;
    headers?: Record<string, string | string[] | undefined>;
    body?: string;
  }): Promise<{ status: number; body: string; contentType: string }> {
    const auth = this.authorizeRequestHead(input);
    if (!auth.ok) return auth.response;

    const body = input.body ?? "";
    if (Buffer.byteLength(body, "utf8") > this.maxBodyBytes) {
      return jsonResponse(413, {
        error: "sandbox_talkback_body_too_large",
        detail: `Talk-back request body exceeds ${this.maxBodyBytes} bytes.`,
      });
    }

    const bodyCheck = this.validatePostBodyOwnership(auth.policy, body);
    if (!bodyCheck.ok) return bodyCheck.response;

    if (this.inFlight >= this.maxInFlight) {
      return jsonResponse(429, {
        error: "sandbox_talkback_too_many_requests",
        detail: `Sandbox lease ${this.leaseId} exceeded max concurrent talk-back requests (${this.maxInFlight}).`,
      });
    }

    this.inFlight += 1;
    try {
      return await this.executeAuthorizedDispatch({
        method: auth.method,
        policy: auth.policy,
        headers: input.headers,
        body,
      });
    } finally {
      this.inFlight = Math.max(0, this.inFlight - 1);
    }
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    // Authenticate and authorize headers BEFORE buffering any request body.
    const headAuth = this.authorizeRequestHead({
      method: req.method ?? "GET",
      path: req.url ?? "/",
      headers: req.headers,
    });
    if (!headAuth.ok) {
      req.resume();
      sendResult(res, headAuth.response);
      return;
    }

    // Reserve an in-flight slot BEFORE buffering request body so concurrent uploads cannot exceed maxInFlight.
    if (this.inFlight >= this.maxInFlight) {
      req.resume();
      sendResult(
        res,
        jsonResponse(429, {
          error: "sandbox_talkback_too_many_requests",
          detail: `Sandbox lease ${this.leaseId} exceeded max concurrent talk-back requests (${this.maxInFlight}).`,
        }),
      );
      return;
    }

    this.inFlight += 1;
    try {
      let body = "";
      try {
        body = await readBody(req, this.maxBodyBytes);
      } catch (error) {
        sendResult(
          res,
          jsonResponse(413, {
            error: "sandbox_talkback_body_too_large",
            detail: error instanceof Error ? error.message : String(error),
          }),
        );
        return;
      }

      const bodyCheck = this.validatePostBodyOwnership(headAuth.policy, body);
      if (!bodyCheck.ok) {
        sendResult(res, bodyCheck.response);
        return;
      }

      const result = await this.executeAuthorizedDispatch({
        method: headAuth.method,
        policy: headAuth.policy,
        headers: req.headers,
        body,
      });
      sendResult(res, result);
    } finally {
      this.inFlight = Math.max(0, this.inFlight - 1);
    }
  }
}
