/**
 * Stateless OAuth 2.1 (DCR + CIMD + PKCE S256) and operator session signing.
 *
 * Uses HMAC-SHA256 signed opaque tokens so the switchboard needs zero external
 * KV or database — only `SCOUT_OAUTH_SECRET` and `SCOUT_OPERATOR_PASSWORD`.
 */

export const MCP_SCOPE = "mcp:core";

export interface SwitchboardEnv {
  SCOUT_OPERATOR_PASSWORD?: string;
  SCOUT_OAUTH_SECRET?: string;
  SCOUT_BOARD_NAME?: string;
  SCOUT_CHANNEL_PREFIX?: string;
  SCOUT_SITE_NAME?: string;
  BOARD_URL?: string;
  VERCEL_URL?: string;
}

export interface SignedClientPayload {
  name: string;
  redirectUris: string[];
  iat: number;
}

export interface SignedAuthCodePayload {
  agentId: string;
  clientId: string;
  clientName: string;
  redirectUri: string;
  codeChallenge: string;
  resource?: string;
  scope: string;
  exp: number;
  nonce: string;
}

export interface SignedAccessTokenPayload {
  sub: string;
  agentId: string;
  clientName: string;
  scope: string;
  iat: number;
  exp: number;
}

export interface SignedOperatorSessionPayload {
  kind: "operator";
  iat: number;
  exp: number;
}

const enc = new TextEncoder();
const dec = new TextDecoder();

export function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlDecode(value: string): Uint8Array {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

async function sha256Bytes(input: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(input)));
}

export async function timingSafeEqualText(a: string, b: string): Promise<boolean> {
  const [da, db] = await Promise.all([sha256Bytes(a), sha256Bytes(b)]);
  let diff = 0;
  for (let i = 0; i < da.length; i += 1) diff |= da[i]! ^ db[i]!;
  return diff === 0;
}

export async function verifyOperatorPassword(provided: string, env: SwitchboardEnv): Promise<boolean> {
  const expected = env.SCOUT_OPERATOR_PASSWORD?.trim();
  if (!expected || !provided) return false;
  return timingSafeEqualText(provided, expected);
}

async function signingKey(env: SwitchboardEnv): Promise<CryptoKey> {
  const raw = env.SCOUT_OAUTH_SECRET?.trim() || env.SCOUT_OPERATOR_PASSWORD?.trim();
  if (!raw) {
    throw new Error("SCOUT_OAUTH_SECRET (or SCOUT_OPERATOR_PASSWORD) must be set.");
  }
  const keyBytes = await sha256Bytes(`openscout:vercel-switchboard:v1:${raw}`);
  return crypto.subtle.importKey("raw", keyBytes as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}

export async function signEnvelope<T extends object>(prefix: string, payload: T, env: SwitchboardEnv): Promise<string> {
  const key = await signingKey(env);
  const body = base64UrlEncode(enc.encode(JSON.stringify(payload)));
  const sigInput = `${prefix}.${body}`;
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(sigInput)));
  return `${prefix}_${body}.${base64UrlEncode(sig)}`;
}

export async function verifyEnvelope<T>(prefix: string, token: string, env: SwitchboardEnv): Promise<T | null> {
  if (!token.startsWith(`${prefix}_`)) return null;
  const rest = token.slice(prefix.length + 1);
  const dot = rest.lastIndexOf(".");
  if (dot <= 0) return null;
  const body = rest.slice(0, dot);
  const sigB64 = rest.slice(dot + 1);
  try {
    const key = await signingKey(env);
    const sig = base64UrlDecode(sigB64);
    const ok = await crypto.subtle.verify("HMAC", key, sig as BufferSource, enc.encode(`${prefix}.${body}`));
    if (!ok) return null;
    return JSON.parse(dec.decode(base64UrlDecode(body))) as T;
  } catch {
    return null;
  }
}

export async function verifyPkceS256(verifier: string, challenge: string): Promise<boolean> {
  if (!verifier || verifier.length < 43 || verifier.length > 128) return false;
  const computed = base64UrlEncode(await sha256Bytes(verifier));
  return timingSafeEqualText(computed, challenge);
}

export function isValidAgentId(value: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{1,63}$/.test(value);
}

export function defaultAgentId(clientName: string): string {
  const trimmed = clientName.trim();
  if (/^claude(\.ai)?$/i.test(trimmed)) return "claude-web";
  if (/^(grok(\s*bot)?|bot)$/i.test(trimmed)) return "grok-bot";
  if (/^(chatgpt|openai)$/i.test(trimmed)) return "chatgpt";
  const slug = trimmed.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  return isValidAgentId(slug) ? slug : "scout-client";
}

export function isAllowedRedirectUri(raw: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return false;
  }
  if (parsed.protocol === "https:") return true;
  if (parsed.protocol === "http:") {
    const host = parsed.hostname.replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "127.0.0.1" || host === "::1";
  }
  return false;
}

function isPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1" || host.endsWith(".local") || host.endsWith(".internal")) return true;
  if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host) || /^169\.254\./.test(host)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(host)) return true;
  if (/^(fc|fd|fe80)/i.test(host)) return true;
  return false;
}

export async function resolveOAuthClient(
  clientId: string,
  env: SwitchboardEnv,
): Promise<{ clientName: string; redirectUris: string[] } | null> {
  if (clientId.startsWith("vbc_")) {
    const payload = await verifyEnvelope<SignedClientPayload>("vbc", clientId, env);
    if (!payload || !Array.isArray(payload.redirectUris) || payload.redirectUris.length === 0) return null;
    return { clientName: payload.name || "MCP client", redirectUris: payload.redirectUris };
  }
  // Client ID Metadata Document (CIMD): https:// URL returning client metadata JSON.
  if (clientId.startsWith("https://")) {
    let parsed: URL;
    try {
      parsed = new URL(clientId);
    } catch {
      return null;
    }
    if (isPrivateHost(parsed.hostname)) return null;
    try {
      const response = await fetch(parsed.href, {
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(5_000),
      });
      if (!response.ok) return null;
      const meta = (await response.json()) as {
        client_id?: string;
        client_name?: string;
        redirect_uris?: unknown;
      };
      if (meta.client_id && meta.client_id !== clientId) return null;
      const uris = Array.isArray(meta.redirect_uris)
        ? meta.redirect_uris.filter((u): u is string => typeof u === "string" && isAllowedRedirectUri(u))
        : [];
      if (uris.length === 0) return null;
      return {
        clientName: typeof meta.client_name === "string" && meta.client_name.trim() ? meta.client_name.trim() : parsed.hostname,
        redirectUris: uris,
      };
    } catch {
      return null;
    }
  }
  return null;
}

export function readCookie(request: Request, name: string): string | null {
  const raw = request.headers.get("cookie");
  if (!raw) return null;
  for (const part of raw.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) return decodeURIComponent(part.slice(eq + 1).trim());
  }
  return null;
}

export function randomHex(bytes = 16): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return Array.from(buf, (b) => b.toString(16).padStart(2, "0")).join("");
}
