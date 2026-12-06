import { timingSafeEqual } from "node:crypto";

/**
 * Optional self-hosted access gate (`CONSOLE_ACCESS_TOKEN`).
 *
 * When deployed on Vercel with Vercel Deployment Protection (GitHub / Vercel
 * team login at the edge), leave CONSOLE_ACCESS_TOKEN unset. When deploying
 * publicly or self-hosting without edge auth, set CONSOLE_ACCESS_TOKEN and pass
 * it via `Authorization: Bearer <token>` or the `scout_console_token` cookie.
 */

const COOKIE_NAME = "scout_console_token";

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a));
  const bufB = Buffer.from(String(b));
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function readCookie(cookieHeader, name) {
  for (const part of String(cookieHeader || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return "";
}

export function isAuthConfigured(env = process.env) {
  return Boolean(env.CONSOLE_ACCESS_TOKEN?.trim());
}

export function isAuthorized(req, env = process.env) {
  const expected = env.CONSOLE_ACCESS_TOKEN?.trim();
  if (!expected) return true;
  const authHeader = String(req.headers?.authorization || "");
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token && safeEqual(token, expected)) return true;
  }
  const cookieToken = readCookie(req.headers?.cookie, COOKIE_NAME);
  if (cookieToken && safeEqual(cookieToken, expected)) return true;
  return false;
}

export function tokenCookieHeader(token, secure = true) {
  return `${COOKIE_NAME}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}; Max-Age=2592000`;
}
