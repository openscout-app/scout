import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "./portable-types.js";
import { json } from "./broker-http-helpers.js";
import type { TelemetrySessionsService, TelemetryTailMode } from "./telemetry-sessions-service.js";

export type TelemetryHttpDeps = {
  service?: TelemetrySessionsService;
};

class TelemetryHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

function assertLocalTransport(request: RuntimeHttpRequestLike): void {
  const transport = request.transportContext;
  if (!transport || transport.transport === "remote" || transport.peer || transport.guest || transport.scoped) {
    throw new TelemetryHttpError(403, "telemetry_forbidden", "route is machine-local");
  }
}

function parseLimit(url: URL, fallback: number): number {
  const raw = url.searchParams.get("limit");
  if (raw === null || raw.trim() === "") return fallback;
  if (!/^\d+$/.test(raw.trim())) {
    throw new TelemetryHttpError(400, "invalid_limit", "limit must be a positive integer between 1 and 500");
  }
  const value = Number.parseInt(raw.trim(), 10);
  if (!Number.isSafeInteger(value) || value < 1 || value > 500) {
    throw new TelemetryHttpError(400, "invalid_limit", "limit must be a positive integer between 1 and 500");
  }
  return value;
}

function parseTailMode(url: URL): TelemetryTailMode {
  const raw = url.searchParams.get("mode");
  if (raw === null || raw.trim() === "") return "structured";
  const normalized = raw.trim().toLowerCase();
  if (normalized === "structured" || normalized === "pty") return normalized;
  throw new TelemetryHttpError(400, "invalid_tail_mode", "mode must be structured or pty");
}

function decodeSessionId(raw: string): string {
  try {
    const decoded = decodeURIComponent(raw).trim();
    if (!decoded) throw new Error("empty");
    return decoded;
  } catch {
    throw new TelemetryHttpError(400, "invalid_session_id", "session id is malformed");
  }
}

/**
 * Delegated broker HTTP handler for the 4 read-only telemetry `/v1/telemetry/*` routes:
 *   - GET /v1/telemetry/agents
 *   - GET /v1/telemetry/sessions
 *   - GET /v1/telemetry/sessions/:id
 *   - GET /v1/telemetry/sessions/:id/tail
 */
export async function handleBrokerTelemetryHttp(
  request: RuntimeHttpRequestLike,
  response: RuntimeHttpResponseLike,
  url: URL,
  deps: TelemetryHttpDeps,
): Promise<boolean> {
  const isAgents = request.method === "GET" && url.pathname === "/v1/telemetry/agents";
  const isSessions = request.method === "GET" && url.pathname === "/v1/telemetry/sessions";
  const sessionTailMatch = request.method === "GET" ? url.pathname.match(/^\/v1\/telemetry\/sessions\/([^/]+)\/tail$/) : null;
  const sessionMatch = request.method === "GET" ? url.pathname.match(/^\/v1\/telemetry\/sessions\/([^/]+)$/) : null;

  if (!isAgents && !isSessions && !sessionTailMatch && !sessionMatch) return false;

  try {
    assertLocalTransport(request);
    if (!deps.service) {
      throw new TelemetryHttpError(503, "telemetry_unavailable", "telemetry sessions service is unavailable");
    }

    if (isAgents) {
      json(response, 200, await deps.service.listAgents());
      return true;
    }

    if (isSessions) {
      const agent = url.searchParams.get("agent")?.trim() || undefined;
      const pipe = url.searchParams.get("pipe")?.trim() || undefined;
      const limit = parseLimit(url, 100);
      json(response, 200, await deps.service.listSessions({ agent, pipe, limit }));
      return true;
    }

    if (sessionTailMatch) {
      const sessionId = decodeSessionId(sessionTailMatch[1]!);
      const mode = parseTailMode(url);
      const limit = parseLimit(url, 100);
      const result = await deps.service.tailSession(sessionId, { mode, limit });
      if (!result) {
        json(response, 404, { ok: false, error: "session_not_found", sessionId });
        return true;
      }
      json(response, 200, result);
      return true;
    }

    if (sessionMatch) {
      const sessionId = decodeSessionId(sessionMatch[1]!);
      const result = await deps.service.getSessionDetail(sessionId);
      if (!result) {
        json(response, 404, { ok: false, error: "session_not_found", sessionId });
        return true;
      }
      json(response, 200, result);
      return true;
    }
  } catch (error) {
    if (error instanceof TelemetryHttpError) {
      json(response, error.status, { ok: false, error: error.code, detail: error.message });
    } else {
      json(response, 500, { ok: false, error: "telemetry_failed" });
    }
  }
  return true;
}
