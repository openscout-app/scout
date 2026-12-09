// Single-owner passphrase authentication, signed HttpOnly session cookies,
// CSRF tokens, and non-colliding default handles for BYO Cloudflare Switchboard.

export const SESSION_COOKIE_NAME = "scout_sb_session";
const SESSION_TTL_MS = 7 * 24 * 60 * 60_000;
const MIN_SECRET_LENGTH = 12;

export function hasConfiguredOperatorSecret(secret: string | undefined): boolean {
  return typeof secret === "string" && secret.trim().length >= MIN_SECRET_LENGTH;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(encoded: string): Uint8Array | null {
  try {
    const padded = encoded.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (encoded.length % 4)) % 4);
    const binary = atob(padded);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

async function hmacSha256(secret: string, purpose: string, data: string): Promise<Uint8Array> {
  const enc = new TextEncoder();
  const baseKey = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: enc.encode("scout-byo-cf-v1"),
      info: enc.encode(purpose),
    },
    baseKey,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(data));
  return new Uint8Array(sig);
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) diff |= a[i]! ^ b[i]!;
  return diff === 0;
}

export async function verifyOperatorPassphrase(candidate: string, configuredSecret: string | undefined): Promise<boolean> {
  if (!hasConfiguredOperatorSecret(configuredSecret)) return false;
  const secret = configuredSecret!.trim();
  const submitted = candidate.trim();
  if (!submitted) return false;
  const [a, b] = await Promise.all([
    hmacSha256(secret, "passphrase-check", submitted),
    hmacSha256(secret, "passphrase-check", secret),
  ]);
  return constantTimeEqual(a, b);
}

export async function mintSessionCookie(secret: string, now = Date.now()): Promise<string> {
  const payload = bytesToBase64Url(new TextEncoder().encode(JSON.stringify({ v: 1, exp: now + SESSION_TTL_MS })));
  const sig = bytesToBase64Url(await hmacSha256(secret.trim(), "session-cookie", payload));
  return `${payload}.${sig}`;
}

export async function verifySessionCookie(cookieHeader: string | null, secret: string | undefined, now = Date.now()): Promise<boolean> {
  if (!cookieHeader || !hasConfiguredOperatorSecret(secret)) return false;
  const raw = readCookie(cookieHeader, SESSION_COOKIE_NAME);
  if (!raw) return false;
  const parts = raw.split(".");
  if (parts.length !== 2) return false;
  const [payload, sigB64] = parts as [string, string];
  const expected = await hmacSha256(secret!.trim(), "session-cookie", payload);
  const actual = base64UrlToBytes(sigB64);
  if (!actual || !constantTimeEqual(expected, actual)) return false;
  const decoded = base64UrlToBytes(payload);
  if (!decoded) return false;
  try {
    const parsed = JSON.parse(new TextDecoder().decode(decoded)) as { v?: number; exp?: number };
    return parsed.v === 1 && typeof parsed.exp === "number" && parsed.exp > now;
  } catch {
    return false;
  }
}

export async function mintCsrfToken(secret: string, context: string): Promise<string> {
  return bytesToBase64Url(await hmacSha256(secret.trim(), "csrf-token", context));
}

export async function verifyCsrfToken(token: string, secret: string, context: string): Promise<boolean> {
  if (!token || !hasConfiguredOperatorSecret(secret)) return false;
  const expected = await hmacSha256(secret.trim(), "csrf-token", context);
  const actual = base64UrlToBytes(token);
  return Boolean(actual && constantTimeEqual(expected, actual));
}

export function readCookie(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}

export function buildSetSessionCookieHeader(value: string, isHttps: boolean): string {
  const flags = [`${SESSION_COOKIE_NAME}=${encodeURIComponent(value)}`, "Path=/", "HttpOnly", "SameSite=Lax", `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`];
  if (isHttps) flags.push("Secure");
  return flags.join("; ");
}

export function buildClearSessionCookieHeader(isHttps: boolean): string {
  const flags = [`${SESSION_COOKIE_NAME}=`, "Path=/", "HttpOnly", "SameSite=Lax", "Max-Age=0"];
  if (isHttps) flags.push("Secure");
  return flags.join("; ");
}

export function isValidAgentHandle(value: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{0,63}$/.test(value);
}

export function defaultAgentId(clientName: string): string {
  const trimmed = clientName.trim();
  if (/^claude(\.ai)?$/i.test(trimmed)) return "claude-web";
  if (/^(grok(\s*bot)?|bot)$/i.test(trimmed)) return "grok-bot";
  if (/^(chatgpt|openai)$/i.test(trimmed)) return "chatgpt";
  const slug = trimmed.toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  return isValidAgentHandle(slug) ? slug : "scout-client";
}

export function isSameOriginPost(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  try {
    return new URL(origin).origin === new URL(request.url).origin;
  } catch {
    return false;
  }
}

export function safeReturnPath(raw: string | null): string {
  if (!raw || !raw.startsWith("/") || raw.startsWith("//") || raw.includes("\r") || raw.includes("\n")) {
    return "/rooms";
  }
  return raw;
}
