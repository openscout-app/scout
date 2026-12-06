import { getConsoleState } from "../lib/control-plane.mjs";
import { requireAuth, sendJson } from "../lib/http.mjs";

export default async function handler(req, res) {
  if (!requireAuth(req, res)) return;
  if (req.method !== "GET") return sendJson(res, 405, { error: "method_not_allowed" });
  try {
    const state = await getConsoleState();
    return sendJson(res, 200, state);
  } catch (error) {
    return sendJson(res, error?.status || 502, {
      error: error?.code || "boards_unavailable",
      message: error?.message || "Could not load boards.",
    });
  }
}
