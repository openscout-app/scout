import { isAuthConfigured } from "../lib/auth.mjs";
import { detectMode } from "../lib/control-plane.mjs";
import { sendJson } from "../lib/http.mjs";

export default async function handler(req, res) {
  if (req.method !== "GET") return sendJson(res, 405, { error: "method_not_allowed" });
  return sendJson(res, 200, {
    ok: true,
    mode: detectMode(),
    authRequired: isAuthConfigured(),
    team: process.env.VERCEL_TEAM?.trim() || null,
  });
}
