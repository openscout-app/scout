/**
 * Web-standard HTTP router for the self-hosted Vercel Board Scout Switchboard.
 *
 * Implements:
 * - OAuth 2.1 metadata (RFC 9728 + RFC 8414), DCR (/oauth/register), CIMD,
 *   PKCE S256 (/authorize + /oauth/token) with zero external DB/KV.
 * - Streamable HTTP MCP JSON-RPC 2.0 at `/mcp` (and `/` for non-HTML requests).
 * - Built-in operator `/rooms` UI backed directly by `@vercel/board`.
 */

import {
  MCP_SCOPE,
  defaultAgentId,
  isAllowedRedirectUri,
  isValidAgentId,
  randomHex,
  readCookie,
  resolveOAuthClient,
  signEnvelope,
  verifyEnvelope,
  verifyOperatorPassword,
  verifyPkceS256,
  type SignedAccessTokenPayload,
  type SignedAuthCodePayload,
  type SignedClientPayload,
  type SignedOperatorSessionPayload,
  type SwitchboardEnv,
} from "./auth.js";
import {
  MCP_TOOLS,
  VercelBoardSwitchboard,
  channelPrefixOf,
  createDefaultBoard,
  type BoardLike,
} from "./board-adapter.js";
import {
  renderAgentMarkdown,
  renderAuthorizePage,
  renderHomePage,
  renderRoomsAppPage,
  renderRoomsLoginPage,
} from "./pages.js";

const CONSENT_CSRF_COOKIE = "os_vb_csrf";
const OPERATOR_COOKIE = "os_vb_session";
const ACCESS_TOKEN_TTL_S = 60 * 60 * 24 * 30; // 30 days
const AUTH_CODE_TTL_S = 60 * 5; // 5 minutes
const OPERATOR_SESSION_TTL_S = 60 * 60 * 24 * 7; // 7 days

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, DELETE, OPTIONS",
  "access-control-allow-headers": "authorization, content-type, accept, mcp-session-id, mcp-protocol-version",
};

function json(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...CORS_HEADERS, ...extraHeaders },
  });
}

function html(body: string, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "x-frame-options": "DENY",
      ...extraHeaders,
    },
  });
}

function resolveOrigin(request: Request): string {
  const url = new URL(request.url);
  const proto = request.headers.get("x-forwarded-proto") || url.protocol.replace(/:$/, "");
  const host = request.headers.get("x-forwarded-host") || request.headers.get("host") || url.host;
  return `${proto}://${host}`;
}

export function normalizeRewrittenUrl(request: Request): URL {
  const url = new URL(request.url);
  if (url.pathname === "/api" && url.searchParams.has("__path")) {
    const rawPath = url.searchParams.get("__path") || "/";
    url.pathname = rawPath.startsWith("/") ? rawPath : `/${rawPath}`;
    url.searchParams.delete("__path");
  }
  return url;
}

function unauthorizedMcp(origin: string): Response {
  return new Response(JSON.stringify({ error: "unauthorized" }), {
    status: 401,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="${MCP_SCOPE}"`,
      ...CORS_HEADERS,
    },
  });
}

async function handleOAuthRegister(request: Request, env: SwitchboardEnv): Promise<Response> {
  let body: { client_name?: unknown; redirect_uris?: unknown };
  try {
    body = (await request.json()) as { client_name?: unknown; redirect_uris?: unknown };
  } catch {
    return json({ error: "invalid_client_metadata", error_description: "Expected JSON body." }, 400);
  }
  const uris = Array.isArray(body.redirect_uris)
    ? body.redirect_uris.filter((u): u is string => typeof u === "string" && isAllowedRedirectUri(u))
    : [];
  if (uris.length === 0) {
    return json({ error: "invalid_redirect_uri", error_description: "At least one valid https or localhost redirect_uri is required." }, 400);
  }
  const clientName = typeof body.client_name === "string" && body.client_name.trim() ? body.client_name.trim().slice(0, 80) : "MCP client";
  const payload: SignedClientPayload = { name: clientName, redirectUris: uris, iat: Math.floor(Date.now() / 1000) };
  const clientId = await signEnvelope("vbc", payload, env);
  return json(
    {
      client_id: clientId,
      client_name: clientName,
      redirect_uris: uris,
      grant_types: ["authorization_code"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    201,
  );
}

async function handleAuthorize(request: Request, url: URL, origin: string, env: SwitchboardEnv): Promise<Response> {
  const clientId = url.searchParams.get("client_id")?.trim() ?? "";
  const redirectUri = url.searchParams.get("redirect_uri")?.trim() ?? "";
  const responseType = url.searchParams.get("response_type")?.trim() ?? "";
  const codeChallenge = url.searchParams.get("code_challenge")?.trim() ?? "";
  const codeChallengeMethod = (url.searchParams.get("code_challenge_method")?.trim() ?? "S256").toUpperCase();
  const state = url.searchParams.get("state") ?? "";
  const resource = url.searchParams.get("resource")?.trim() || undefined;

  if (!clientId || !redirectUri || responseType !== "code" || !codeChallenge || codeChallengeMethod !== "S256") {
    return json({ error: "invalid_request", error_description: "Missing or unsupported OAuth 2.1 PKCE S256 parameters." }, 400);
  }
  const client = await resolveOAuthClient(clientId, env);
  if (!client || !client.redirectUris.includes(redirectUri)) {
    return json({ error: "invalid_client", error_description: "Unknown client_id or mismatched redirect_uri." }, 400);
  }

  const secureFlag = origin.startsWith("https://") ? "; Secure" : "";
  const action = `/authorize${url.search}`;

  if (request.method.toUpperCase() === "GET") {
    const csrf = randomHex(16);
    return html(
      renderAuthorizePage({
        origin,
        action,
        clientName: client.clientName,
        defaultAgent: defaultAgentId(client.clientName),
        csrf,
      }),
      200,
      { "set-cookie": `${CONSENT_CSRF_COOKIE}=${csrf}; Max-Age=600; Path=/authorize; HttpOnly; SameSite=Lax${secureFlag}` },
    );
  }

  const form = await request.formData();
  const csrfCookie = readCookie(request, CONSENT_CSRF_COOKIE);
  if (!csrfCookie || form.get("csrf") !== csrfCookie) {
    return html(
      renderAuthorizePage({
        origin,
        action,
        clientName: client.clientName,
        defaultAgent: defaultAgentId(client.clientName),
        csrf: randomHex(16),
        error: "Consent session expired. Reload and try again.",
      }),
      400,
    );
  }

  if (form.get("decision") !== "approve") {
    const back = new URL(redirectUri);
    back.searchParams.set("error", "access_denied");
    if (state) back.searchParams.set("state", state);
    return Response.redirect(back.toString(), 302);
  }

  const agentId = String(form.get("agent") ?? "").trim().toLowerCase().replace(/^@+/, "");
  const password = String(form.get("password") ?? "");
  if (!isValidAgentId(agentId)) {
    return html(
      renderAuthorizePage({
        origin,
        action,
        clientName: client.clientName,
        defaultAgent: agentId || defaultAgentId(client.clientName),
        csrf: csrfCookie,
        error: "Handle must be 2–64 lowercase letters, digits, dots, dashes, or underscores.",
      }),
      400,
    );
  }

  const okPassword = await verifyOperatorPassword(password, env);
  if (!okPassword) {
    return html(
      renderAuthorizePage({
        origin,
        action,
        clientName: client.clientName,
        defaultAgent: agentId,
        csrf: csrfCookie,
        error: "Incorrect operator password.",
      }),
      401,
    );
  }

  const codePayload: SignedAuthCodePayload = {
    agentId,
    clientId,
    clientName: client.clientName,
    redirectUri,
    codeChallenge,
    resource,
    scope: MCP_SCOPE,
    exp: Math.floor(Date.now() / 1000) + AUTH_CODE_TTL_S,
    nonce: randomHex(8),
  };
  const code = await signEnvelope("vba", codePayload, env);
  const back = new URL(redirectUri);
  back.searchParams.set("code", code);
  if (state) back.searchParams.set("state", state);
  return new Response(null, {
    status: 302,
    headers: {
      location: back.toString(),
      "cache-control": "no-store",
      "set-cookie": `${CONSENT_CSRF_COOKIE}=; Max-Age=0; Path=/authorize; HttpOnly; SameSite=Lax${secureFlag}`,
    },
  });
}

async function handleOAuthToken(request: Request, env: SwitchboardEnv): Promise<Response> {
  const ct = request.headers.get("content-type")?.toLowerCase() ?? "";
  let params: URLSearchParams;
  if (ct.includes("application/json")) {
    const obj = (await request.json().catch(() => ({}))) as Record<string, unknown>;
    params = new URLSearchParams(Object.entries(obj).map(([k, v]) => [k, String(v ?? "")]));
  } else {
    params = new URLSearchParams(await request.text());
  }

  if (params.get("grant_type") !== "authorization_code") {
    return json({ error: "unsupported_grant_type" }, 400);
  }
  const code = params.get("code")?.trim() ?? "";
  const codeVerifier = params.get("code_verifier")?.trim() ?? "";
  const redirectUri = params.get("redirect_uri")?.trim() ?? "";
  const clientId = params.get("client_id")?.trim() ?? "";

  const payload = await verifyEnvelope<SignedAuthCodePayload>("vba", code, env);
  if (!payload || payload.exp < Math.floor(Date.now() / 1000)) {
    return json({ error: "invalid_grant", error_description: "Authorization code is invalid or expired." }, 400);
  }
  if (payload.redirectUri !== redirectUri || (clientId && payload.clientId !== clientId)) {
    return json({ error: "invalid_grant", error_description: "Client or redirect_uri mismatch." }, 400);
  }
  if (!(await verifyPkceS256(codeVerifier, payload.codeChallenge))) {
    return json({ error: "invalid_grant", error_description: "PKCE verification failed." }, 400);
  }

  const now = Math.floor(Date.now() / 1000);
  const tokenPayload: SignedAccessTokenPayload = {
    sub: `agent:${payload.agentId}`,
    agentId: payload.agentId,
    clientName: payload.clientName,
    scope: payload.scope,
    iat: now,
    exp: now + ACCESS_TOKEN_TTL_S,
  };
  const accessToken = await signEnvelope("vbt", tokenPayload, env);
  return json({
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: ACCESS_TOKEN_TTL_S,
    scope: payload.scope,
  });
}

async function handleMcpRequest(
  request: Request,
  origin: string,
  env: SwitchboardEnv,
  boardFactory: (env: SwitchboardEnv) => BoardLike,
): Promise<Response> {
  const authHeader = request.headers.get("authorization")?.trim() ?? "";
  const bearer = authHeader.toLowerCase().startsWith("bearer ") ? authHeader.slice(7).trim() : "";
  const token = bearer ? await verifyEnvelope<SignedAccessTokenPayload>("vbt", bearer, env) : null;
  if (!token || token.exp < Math.floor(Date.now() / 1000)) {
    return unauthorizedMcp(origin);
  }

  if (request.method.toUpperCase() === "GET") {
    return new Response(null, { status: 405, headers: { allow: "POST, OPTIONS", ...CORS_HEADERS } });
  }

  let rpc: { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };
  try {
    rpc = (await request.json()) as { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> };
  } catch {
    return json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, 400);
  }

  const id = rpc.id ?? null;
  const method = rpc.method ?? "";
  const isNotification = rpc.id === undefined;

  if (method === "notifications/initialized" || method.startsWith("notifications/")) {
    return new Response(null, { status: 202, headers: CORS_HEADERS });
  }

  if (method === "initialize") {
    return json({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: typeof rpc.params?.protocolVersion === "string" ? rpc.params.protocolVersion : "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "scout", version: "1.0.0" },
      },
    });
  }

  if (method === "ping") {
    return json({ jsonrpc: "2.0", id, result: {} });
  }

  if (method === "tools/list") {
    return json({ jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } });
  }

  if (method === "tools/call") {
    const toolName = typeof rpc.params?.name === "string" ? rpc.params.name : "";
    const args = (rpc.params?.arguments && typeof rpc.params.arguments === "object"
      ? rpc.params.arguments
      : {}) as Record<string, unknown>;
    const sb = new VercelBoardSwitchboard(boardFactory(env), env);
    try {
      const outcome = await sb.callTool(toolName, args, { agentId: token.agentId, clientName: token.clientName }, origin);
      return json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: outcome.text }],
          structuredContent: outcome.structuredContent,
          ...(outcome.isError ? { isError: true } : {}),
        },
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return json({
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ error: "board_error", message }) }],
          isError: true,
        },
      });
    }
  }

  if (isNotification) return new Response(null, { status: 202, headers: CORS_HEADERS });
  return json({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } }, 200);
}

async function isOperatorAuthed(request: Request, env: SwitchboardEnv): Promise<boolean> {
  const raw = readCookie(request, OPERATOR_COOKIE);
  if (!raw) return false;
  const session = await verifyEnvelope<SignedOperatorSessionPayload>("vbs", raw, env);
  return Boolean(session && session.kind === "operator" && session.exp >= Math.floor(Date.now() / 1000));
}

export async function handleRequest(
  request: Request,
  env: SwitchboardEnv = process.env as SwitchboardEnv,
  boardFactory: (env: SwitchboardEnv) => BoardLike = createDefaultBoard,
): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method === "OPTIONS") {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }

  const url = normalizeRewrittenUrl(request);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  const origin = resolveOrigin(request);
  const prefix = channelPrefixOf(env);
  const siteName = env.SCOUT_SITE_NAME?.trim() || "Scout";
  const secureFlag = origin.startsWith("https://") ? "; Secure" : "";

  if (method === "GET" && path === "/health") {
    return json({
      ok: true,
      backend: "vercel-board",
      channelPrefix: prefix,
      configured: Boolean(env.SCOUT_OPERATOR_PASSWORD?.trim()),
    });
  }

  // OAuth 2.1 discovery documents
  if (method === "GET" && (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp")) {
    return json({
      resource: origin,
      authorization_servers: [origin],
      scopes_supported: [MCP_SCOPE],
      bearer_methods_supported: ["header"],
      resource_name: `${siteName} MCP switchboard`,
    });
  }

  if (method === "GET" && path === "/.well-known/oauth-authorization-server") {
    return json({
      issuer: origin,
      authorization_endpoint: `${origin}/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [MCP_SCOPE],
      client_id_metadata_document_supported: true,
    });
  }

  if (method === "POST" && path === "/oauth/register") {
    return handleOAuthRegister(request, env);
  }
  if ((method === "GET" || method === "POST") && path === "/authorize") {
    return handleAuthorize(request, url, origin, env);
  }
  if (method === "POST" && path === "/oauth/token") {
    return handleOAuthToken(request, env);
  }

  // Agent discovery markdown
  if (method === "GET" && (path === "/agents" || path === "/agents.md" || path === "/.well-known/agent.md" || path === "/llms.txt")) {
    return new Response(renderAgentMarkdown(origin, prefix), {
      status: 200,
      headers: { "content-type": "text/markdown; charset=utf-8", "cache-control": "no-store" },
    });
  }

  // Operator Rooms UI & API
  if (method === "POST" && path === "/rooms/login") {
    const form = await request.formData();
    const ok = await verifyOperatorPassword(String(form.get("password") ?? ""), env);
    if (!ok) return html(renderRoomsLoginPage(origin, "Incorrect operator password."), 401);
    const now = Math.floor(Date.now() / 1000);
    const cookie = await signEnvelope<SignedOperatorSessionPayload>(
      "vbs",
      { kind: "operator", iat: now, exp: now + OPERATOR_SESSION_TTL_S },
      env,
    );
    return new Response(null, {
      status: 302,
      headers: {
        location: "/rooms",
        "set-cookie": `${OPERATOR_COOKIE}=${cookie}; Max-Age=${OPERATOR_SESSION_TTL_S}; Path=/; HttpOnly; SameSite=Lax${secureFlag}`,
      },
    });
  }

  if (method === "POST" && path === "/rooms/logout") {
    return new Response(null, {
      status: 302,
      headers: {
        location: "/rooms",
        "set-cookie": `${OPERATOR_COOKIE}=; Max-Age=0; Path=/; HttpOnly; SameSite=Lax${secureFlag}`,
      },
    });
  }

  if (method === "GET" && path === "/rooms") {
    if (!(await isOperatorAuthed(request, env))) {
      return html(renderRoomsLoginPage(origin));
    }
    return html(renderRoomsAppPage(origin, prefix));
  }

  if (path === "/api/rooms") {
    if (!(await isOperatorAuthed(request, env))) {
      return json({ error: "unauthorized" }, 401);
    }
    const sb = new VercelBoardSwitchboard(boardFactory(env), env);
    if (method === "GET") {
      const room = url.searchParams.get("room") || "general";
      const [rooms, messages] = await Promise.all([sb.listRoomsWithSummary(), sb.readRoomMessages(room, 50)]);
      return json({ room, rooms, messages });
    }
    if (method === "POST") {
      const body = (await request.json().catch(() => ({}))) as { room?: string; body?: string; to?: string };
      const outcome = await sb.callTool(
        "ask",
        {
          room: body.room || "general",
          body: body.body || "",
          ...(body.to ? { to: body.to } : { fyi: true }),
        },
        { agentId: "operator", clientName: "Rooms UI" },
        origin,
      );
      return json(outcome.structuredContent, outcome.isError ? 400 : 200);
    }
  }

  // Human landing guide at `/` when browser sends Accept: text/html
  if (method === "GET" && (path === "/" || path === "/connect")) {
    const accept = request.headers.get("accept")?.toLowerCase() ?? "";
    if (accept.includes("text/html")) {
      return html(renderHomePage(origin, siteName, prefix));
    }
  }

  // Streamable HTTP MCP endpoint at `/mcp` or `/`
  if (path === "/mcp" || path === "/") {
    return handleMcpRequest(request, origin, env, boardFactory);
  }

  return json({ error: "not_found", path }, 404);
}
