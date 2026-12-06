import { updateChannelPolicy } from "../lib/control-plane.mjs";
import { readJsonBody, requireAuth, sendJson } from "../lib/http.mjs";

export default async function handler(req, res) {
  if (!requireAuth(req, res)) return;
  if (req.method !== "POST") return sendJson(res, 405, { error: "method_not_allowed" });
  try {
    const body = await readJsonBody(req);
    if (!body) return sendJson(res, 400, { error: "invalid_json" });
    const result = await updateChannelPolicy(body);
    return sendJson(res, 200, result);
  } catch (error) {
    return sendJson(res, error?.status || 500, {
      error: error?.code || "channel_update_failed",
      message: error?.message || "Could not update channel policy.",
    });
  }
}
