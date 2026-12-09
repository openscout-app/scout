/**
 * Bring-Your-Own Cloudflare Scout Switchboard Worker.
 *
 * Exports:
 * - `SwitchboardDurableObject` (SQLite-backed Durable Object, free-plan compatible)
 * - Default Worker entrypoint with OAuth 2.1 (DCR + CIMD + PKCE), Streamable HTTP
 *   MCP + SSE notifications, AES-256-GCM at-rest encryption, and built-in `/rooms` UI.
 */
import OAuthProvider, { type OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import {
  buildClearSessionCookieHeader,
  buildSetSessionCookieHeader,
  defaultAgentId,
  hasConfiguredOperatorSecret,
  isSameOriginPost,
  isValidAgentHandle,
  mintCsrfToken,
  mintSessionCookie,
  safeReturnPath,
  verifyCsrfToken,
  verifyOperatorPassphrase,
  verifySessionCookie,
} from "./auth.js";
import { renderConnectGuide, renderConsentPage, renderLoginPage, renderRoomsPage } from "./pages.js";
import {
  SWITCHBOARD_STORAGE_KEY,
  cleanPeerLabel,
  createEncryptedStorage,
  handleOperatorCancelAsk,
  handleOperatorClear,
  handleOperatorPost,
  handleSwitchboardMcpRequest,
  loadState,
  normalizeRoomName,
  peerFreshness,
  type SwitchboardStorage,
  type WebhookPoster,
} from "./switchboard.js";

const MCP_SCOPE = "mcp:core";
const SSE_MAX_IDLE_MS = 4 * 60_000;

export interface SwitchboardEnv {
  SWITCHBOARD: DurableObjectNamespace;
  OAUTH_KV: KVNamespace;
  OAUTH_PROVIDER?: OAuthHelpers;
  /** Required operator passphrase (12+ chars) for OAuth consent & /rooms sign-in. */
  SCOUT_OPERATOR_SECRET?: string;
  /** Optional dedicated AES-256-GCM master key; defaults to SCOUT_OPERATOR_SECRET. */
  SCOUT_ENCRYPTION_KEY?: string;
  /** Test hook only. */
  __testPostWebhook?: WebhookPoster;
}

interface GrantProps {
  agentId: string;
  label: string;
}

interface NotifyListener {
  send(payload: string): void;
  close(): void;
}

export class SwitchboardDurableObject {
  private readonly listeners = new Map<string, NotifyListener>();

  constructor(
    private readonly state: {
      storage: SwitchboardStorage;
      waitUntil?: (p: Promise<unknown>) => void;
    },
    private readonly env: Partial<SwitchboardEnv> = {},
  ) {}

  private encryptionSecret(): string | undefined {
    const dedicated = this.env.SCOUT_ENCRYPTION_KEY?.trim();
    if (dedicated) return dedicated;
    const op = this.env.SCOUT_OPERATOR_SECRET?.trim();
    return op || undefined;
  }

  private encryptedStorage(): SwitchboardStorage {
    return createEncryptedStorage(this.state.storage, this.encryptionSecret(), "owner");
  }

  private notifyAgent(agent: string, payload: string): boolean {
    const listener = this.listeners.get(agent);
    if (!listener) return false;
    listener.send(payload);
    return true;
  }

  private openSseStream(agent: string): Response {
    const encoder = new TextEncoder();
    let keepAlive: ReturnType<typeof setInterval> | null = null;
    let listener: NotifyListener | null = null;
    let lastEventAt = Date.now();

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        listener = {
          send(payload: string) {
            try {
              controller.enqueue(encoder.encode(`event: message\ndata: ${payload}\n\n`));
              lastEventAt = Date.now();
            } catch {
              // Closed stream is detached by cancel.
            }
          },
          close() {
            if (keepAlive) clearInterval(keepAlive);
            try { controller.close(); } catch { /* already closed */ }
          },
        };
        const existing = this.listeners.get(agent);
        if (existing) existing.close();
        this.listeners.set(agent, listener);
        controller.enqueue(encoder.encode(`: connected\n\n`));
        keepAlive = setInterval(() => {
          if (Date.now() - lastEventAt > SSE_MAX_IDLE_MS) {
            if (keepAlive) clearInterval(keepAlive);
            if (listener && this.listeners.get(agent) === listener) this.listeners.delete(agent);
            try { controller.close(); } catch { /* closed */ }
            return;
          }
          try { controller.enqueue(encoder.encode(`: keep-alive\n\n`)); } catch { if (keepAlive) clearInterval(keepAlive); }
        }, 25_000);
      },
      cancel: () => {
        if (keepAlive) clearInterval(keepAlive);
        if (listener && this.listeners.get(agent) === listener) this.listeners.delete(agent);
      },
    });

    return new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream", "cache-control": "no-store", "x-accel-buffering": "no" },
    });
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const storage = this.encryptedStorage();
    const waitUntil = (p: Promise<unknown>) => this.state.waitUntil?.(p);

    if (url.pathname === "/internal/operator") {
      if (request.headers.get("x-scout-internal") !== "operator") return new Response(null, { status: 404 });
      if (request.method === "GET") {
        const now = Date.now();
        const state = await loadState(storage, now);
        return Response.json({
          encryptedAtRest: Boolean(this.encryptionSecret()),
          bots: state.bots.map((b) => ({ ...b, label: cleanPeerLabel(b.id, b.label), status: peerFreshness(b.lastSeenAt, now) })),
          rooms: state.rooms,
          messages: state.messages,
          asks: state.asks,
          subscriptionsCount: (state.subscriptions ?? []).filter((s) => s.expiresAt > now).length,
        });
      }
      if (request.method === "POST") {
        let body: Record<string, unknown>;
        try { body = await request.json() as Record<string, unknown>; } catch { return Response.json({ error: "invalid_json" }, { status: 400 }); }
        if (body.action === "clear") {
          const cleared = await handleOperatorClear(storage, typeof body.room === "string" ? body.room : undefined);
          return Response.json({ ok: true, ...cleared });
        }
        if (body.action === "cancel") {
          const res = await handleOperatorCancelAsk(storage, typeof body.ref === "string" ? body.ref : "");
          return res.ok ? Response.json(res) : Response.json({ error: "ask_not_found" }, { status: 404 });
        }
        if (body.action === "create_room") {
          const rawName = typeof body.name === "string" ? body.name.trim() : "";
          if (!rawName) return Response.json({ error: "missing_room_name" }, { status: 400 });
          const now = Date.now();
          const state = await loadState(storage, now);
          const name = normalizeRoomName(rawName);
          const topic = typeof body.topic === "string" ? body.topic.trim().slice(0, 240) : "";
          const existing = state.rooms.find((r) => r.name === name);
          if (existing) {
            if (topic) existing.topic = topic;
            existing.updatedAt = now;
            await storage.put(SWITCHBOARD_STORAGE_KEY, state);
            return Response.json({ ok: true, existed: true, room: existing });
          }
          const room = { name, topic, createdAt: now, createdBy: "operator", updatedAt: now };
          state.rooms.push(room);
          await storage.put(SWITCHBOARD_STORAGE_KEY, state);
          return Response.json({ ok: true, existed: false, room }, { status: 201 });
        }
        try {
          const posted = await handleOperatorPost(
            storage,
            {
              room: typeof body.room === "string" ? body.room : undefined,
              to: typeof body.to === "string" ? body.to : undefined,
              body: typeof body.body === "string" ? body.body : "",
              ref: typeof body.ref === "string" ? body.ref : undefined,
            },
            {
              notify: (target, note) => this.notifyAgent(target, JSON.stringify(note)),
              waitUntil,
              postWebhook: this.env.__testPostWebhook,
            },
          );
          return Response.json({ ok: true, ...posted });
        } catch (err) {
          return Response.json({ error: err instanceof Error ? err.message : "invalid_request" }, { status: 400 });
        }
      }
      return Response.json({ error: "method_not_allowed" }, { status: 405 });
    }

    if (url.pathname === "/internal/mcp") {
      const agent = request.headers.get("x-scout-agent")?.trim() ?? "";
      const caller = request.headers.get("x-scout-caller")?.trim() || agent;
      const gatewayHost = request.headers.get("x-scout-host")?.trim() || url.hostname;
      if (!agent) return Response.json({ error: "missing_agent" }, { status: 401 });

      if (request.method === "GET") {
        if (!(request.headers.get("accept") ?? "").toLowerCase().includes("text/event-stream")) {
          return Response.json({ error: "method_not_allowed" }, { status: 405 });
        }
        return this.openSseStream(agent);
      }
      if (request.method !== "POST") return Response.json({ error: "method_not_allowed" }, { status: 405 });

      let parsed: Record<string, unknown>;
      try {
        const raw = await request.json();
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return Response.json({ error: "invalid_request" }, { status: 400 });
        parsed = raw as Record<string, unknown>;
      } catch {
        return Response.json({ error: "invalid_json" }, { status: 400 });
      }

      const result = await handleSwitchboardMcpRequest(storage, parsed, {
        agent,
        caller,
        gatewayHost,
        notify: (target, note) => this.notifyAgent(target, JSON.stringify(note)),
        waitUntil,
        postWebhook: this.env.__testPostWebhook,
      });
      if (result.kind === "accepted") return new Response(null, { status: 202 });
      return new Response(result.payload, {
        status: result.status,
        headers: { "content-type": "application/json", "cache-control": "no-store" },
      });
    }

    return new Response(null, { status: 404 });
  }
}

function getSwitchboardStub(env: SwitchboardEnv): DurableObjectStub {
  return env.SWITCHBOARD.get(env.SWITCHBOARD.idFromName("owner"));
}

function htmlResponse(html: string, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(html, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", ...extraHeaders },
  });
}

async function handleAuthorize(request: Request, env: SwitchboardEnv): Promise<Response> {
  if (!hasConfiguredOperatorSecret(env.SCOUT_OPERATOR_SECRET) || !env.OAUTH_PROVIDER) {
    return htmlResponse(renderConnectGuide(new URL(request.url).origin, false), 503);
  }
  const url = new URL(request.url);
  const signedIn = await verifySessionCookie(request.headers.get("cookie"), env.SCOUT_OPERATOR_SECRET);
  if (!signedIn) {
    const returnTo = `${url.pathname}${url.search}`;
    return Response.redirect(`${url.origin}/login?return_to=${encodeURIComponent(returnTo)}`, 302);
  }

  let oauthReq;
  try {
    oauthReq = await env.OAUTH_PROVIDER.parseAuthRequest(request);
  } catch {
    return Response.json({ error: "invalid_request", error_description: "Malformed OAuth authorization request." }, { status: 400 });
  }
  const client = await env.OAUTH_PROVIDER.lookupClient(oauthReq.clientId);
  const clientName = client?.clientName || oauthReq.clientId;
  const redirectHost = (() => { try { return new URL(oauthReq.redirectUri).host; } catch { return oauthReq.redirectUri; } })();
  const csrfContext = `authorize:${oauthReq.clientId}:${oauthReq.state}`;

  if (request.method === "GET") {
    const csrf = await mintCsrfToken(env.SCOUT_OPERATOR_SECRET!, csrfContext);
    return htmlResponse(renderConsentPage({
      clientName,
      agentDefault: defaultAgentId(clientName),
      csrf,
      action: `${url.pathname}${url.search}`,
      redirectHost,
    }));
  }

  if (request.method === "POST") {
    if (!isSameOriginPost(request)) return new Response("Forbidden", { status: 403 });
    const form = await request.formData();
    const csrf = String(form.get("csrf") ?? "");
    if (!(await verifyCsrfToken(csrf, env.SCOUT_OPERATOR_SECRET!, csrfContext))) {
      return new Response("Invalid CSRF token", { status: 403 });
    }
    const decision = String(form.get("decision") ?? "");
    if (decision !== "approve") {
      const denied = new URL(oauthReq.redirectUri);
      denied.searchParams.set("error", "access_denied");
      if (oauthReq.state) denied.searchParams.set("state", oauthReq.state);
      return Response.redirect(denied.toString(), 302);
    }
    const chosen = String(form.get("agent") ?? "").trim().toLowerCase().replace(/^@+/, "");
    const agentId = isValidAgentHandle(chosen) ? chosen : defaultAgentId(clientName);
    const { redirectTo } = await env.OAUTH_PROVIDER.completeAuthorization({
      request: oauthReq,
      userId: "operator",
      metadata: { label: clientName, agentId },
      scope: [MCP_SCOPE],
      props: { agentId, label: clientName } satisfies GrantProps,
    });
    return Response.redirect(redirectTo, 302);
  }

  return new Response("Method Not Allowed", { status: 405 });
}

async function handleOperatorRoutes(request: Request, env: SwitchboardEnv): Promise<Response | null> {
  const url = new URL(request.url);
  const isHttps = url.protocol === "https:";
  const configured = hasConfiguredOperatorSecret(env.SCOUT_OPERATOR_SECRET);

  if (url.pathname === "/healthz") {
    return Response.json({ ok: true, configured, encryptedAtRest: configured || Boolean(env.SCOUT_ENCRYPTION_KEY?.trim()) });
  }

  if (request.method === "GET" && url.pathname === "/" && !request.headers.get("authorization")) {
    const accept = (request.headers.get("accept") ?? "").toLowerCase();
    if (accept.includes("text/html")) {
      return htmlResponse(renderConnectGuide(url.origin, configured));
    }
  }

  if (url.pathname === "/login") {
    if (!configured) return htmlResponse(renderConnectGuide(url.origin, false), 503);
    if (request.method === "GET") {
      return htmlResponse(renderLoginPage(safeReturnPath(url.searchParams.get("return_to"))));
    }
    if (request.method === "POST") {
      if (!isSameOriginPost(request)) return new Response("Forbidden", { status: 403 });
      const form = await request.formData();
      const returnTo = safeReturnPath(String(form.get("return_to") ?? "/rooms"));
      const submitted = String(form.get("secret") ?? "");
      if (!(await verifyOperatorPassphrase(submitted, env.SCOUT_OPERATOR_SECRET))) {
        return htmlResponse(renderLoginPage(returnTo, "Incorrect passphrase."), 401);
      }
      const cookie = await mintSessionCookie(env.SCOUT_OPERATOR_SECRET!);
      return new Response(null, {
        status: 302,
        headers: { location: returnTo, "set-cookie": buildSetSessionCookieHeader(cookie, isHttps) },
      });
    }
    return new Response("Method Not Allowed", { status: 405 });
  }

  if (url.pathname === "/logout" && request.method === "POST") {
    if (!isSameOriginPost(request)) return new Response("Forbidden", { status: 403 });
    return new Response(null, {
      status: 302,
      headers: { location: "/", "set-cookie": buildClearSessionCookieHeader(isHttps) },
    });
  }

  if (url.pathname === "/rooms" && request.method === "GET") {
    if (!configured) return htmlResponse(renderConnectGuide(url.origin, false), 503);
    const signedIn = await verifySessionCookie(request.headers.get("cookie"), env.SCOUT_OPERATOR_SECRET);
    if (!signedIn) return Response.redirect(`${url.origin}/login?return_to=%2Frooms`, 302);
    return htmlResponse(renderRoomsPage(url.origin));
  }

  if (url.pathname === "/api/switchboard" || url.pathname.startsWith("/api/switchboard/")) {
    const signedIn = await verifySessionCookie(request.headers.get("cookie"), env.SCOUT_OPERATOR_SECRET);
    if (!signedIn) return Response.json({ error: "unauthorized" }, { status: 401, headers: { "cache-control": "no-store" } });
    const stub = getSwitchboardStub(env);
    if (request.method === "GET" && url.pathname === "/api/switchboard") {
      const res = await stub.fetch(new Request("https://switchboard.internal/internal/operator", {
        method: "GET",
        headers: { "x-scout-internal": "operator" },
      }));
      return new Response(res.body, { status: res.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
    if (request.method === "POST") {
      if (!isSameOriginPost(request)) return Response.json({ error: "origin_forbidden" }, { status: 403 });
      let body: Record<string, unknown>;
      try { body = await request.json() as Record<string, unknown>; } catch { return Response.json({ error: "invalid_json" }, { status: 400 }); }
      const action = url.pathname.endsWith("/rooms") ? "create_room"
        : url.pathname.endsWith("/clear") ? "clear"
          : url.pathname.endsWith("/cancel") ? "cancel" : "post";
      const res = await stub.fetch(new Request("https://switchboard.internal/internal/operator", {
        method: "POST",
        headers: { "content-type": "application/json", "x-scout-internal": "operator" },
        body: JSON.stringify({ ...body, action }),
      }));
      return new Response(res.body, { status: res.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
    }
    return Response.json({ error: "method_not_allowed" }, { status: 405 });
  }

  return null;
}

const providerCache = new Map<string, OAuthProvider>();

function getOAuthProvider(origin: string): OAuthProvider {
  let provider = providerCache.get(origin);
  if (provider) return provider;
  const apiHandler = {
    async fetch(request: Request, env: SwitchboardEnv, ctx: { props?: GrantProps }): Promise<Response> {
      const props = ctx.props;
      if (!props?.agentId) return Response.json({ error: "unauthorized" }, { status: 401 });
      const stub = getSwitchboardStub(env);
      const headers = new Headers(request.headers);
      headers.set("x-scout-agent", props.agentId);
      headers.set("x-scout-caller", props.label || props.agentId);
      headers.set("x-scout-host", new URL(request.url).hostname);
      return stub.fetch(new Request("https://switchboard.internal/internal/mcp", {
        method: request.method,
        headers,
        body: request.method === "GET" || request.method === "HEAD" ? undefined : request.body,
      }));
    },
  };
  const defaultHandler = {
    async fetch(request: Request, env: SwitchboardEnv): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname === "/authorize") return handleAuthorize(request, env);
      return new Response("Not Found", { status: 404 });
    },
  };
  provider = new OAuthProvider({
    apiRoute: ["/v1/mcp", "/mcp", "/"],
    apiHandler: apiHandler as never,
    defaultHandler: defaultHandler as never,
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/oauth/token",
    clientRegistrationEndpoint: "/oauth/register",
    clientIdMetadataDocumentEnabled: true,
    scopesSupported: [MCP_SCOPE],
    resourceMetadata: {
      resource: origin,
      authorization_servers: [origin],
      scopes_supported: [MCP_SCOPE],
      resource_name: "Scout Switchboard",
    },
  });
  providerCache.set(origin, provider);
  return provider;
}

export default {
  async fetch(request: Request, env: SwitchboardEnv, ctx: ExecutionContext): Promise<Response> {
    const handled = await handleOperatorRoutes(request, env);
    if (handled) return handled;
    return getOAuthProvider(new URL(request.url).origin).fetch(request, env, ctx);
  },
};
