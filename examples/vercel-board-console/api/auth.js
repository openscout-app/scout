import { isAuthConfigured, isAuthorized, tokenCookieHeader } from "../lib/auth.mjs";
import { readJsonBody, sendJson } from "../lib/http.mjs";

export default async function handler(req, res) {
  if (req.method === "GET") {
    return sendJson(res, 200, {
      authRequired: isAuthConfigured(),
      authenticated: isAuthorized(req),
    });
  }
  if (req.method === "POST") {
    const body = await readJsonBody(req);
    const token = typeof body?.token === "string" ? body.token.trim() : "";
    const fakeReq = { headers: { authorization: `Bearer ${token}` } };
    if (!token || !isAuthorized(fakeReq)) {
      return sendJson(res, 401, { error: "invalid_token", message: "Invalid access token." });
    }
    const isHttps = req.headers["x-forwarded-proto"] === "https" || Boolean(process.env.VERCEL);
    return sendJson(res, 200, { ok: true }, { "set-cookie": tokenCookieHeader(token, isHttps) });
  }
  return sendJson(res, 405, { error: "method_not_allowed" });
}
