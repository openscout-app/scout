// @openscout/adapters — Thin OUTSIDE-CORE compatibility HTTP shim for side-by-side testing
// with existing Scout Web ("Continue" -> /api/sessions/reply) and CLI (/v1/deliver) clients.
// Lives strictly outside @openscout/core so the trunk remains zero-legacy and clean.

import type {
  DeliveryMode,
  DeliveryRequest,
  HttpRouteContext,
  HttpRouteHandler,
  RoutingPipeline,
  SessionTarget,
} from "@openscout/core";

interface LegacySessionReplyBody {
  readonly sessionId?: string;
  readonly nativeId?: string;
  readonly harness?: string;
  readonly body?: string;
  readonly prompt?: string;
  readonly text?: string;
  readonly mode?: DeliveryMode;
  readonly senderId?: string;
  readonly requestId?: string;
  readonly conversationId?: string;
  readonly wait?: boolean;
  readonly timeoutMs?: number;
}

interface LegacyDeliverBody {
  readonly target?: SessionTarget;
  readonly sessionId?: string;
  readonly agentId?: string;
  readonly projectDir?: string;
  readonly harness?: string;
  readonly body?: string;
  readonly text?: string;
  readonly mode?: DeliveryMode;
  readonly senderId?: string;
  readonly requestId?: string;
  readonly wait?: boolean;
  readonly timeoutMs?: number;
}

/**
 * Mounts legacy-compatible routes (`/health`, `/api/sessions/reply`, `/v1/deliver`)
 * onto a v2 server via `extraHandlers`, translating straight into `pipeline.dispatch()`.
 */
export function createCompatShimHandler(pipeline: RoutingPipeline): HttpRouteHandler {
  return async (ctx: HttpRouteContext): Promise<Response | null> => {
    // GET /health -> compat health check showing v2 node + counts without touching legacy runtime.
    if (ctx.method === "GET" && ctx.pathname === "/health") {
      const counts = pipeline.store.getCounts();
      return json({
        ok: true,
        runtime: "v2",
        nodeId: pipeline.localNodeId,
        epoch: pipeline.store.epoch,
        counts,
      });
    }

    // POST /api/sessions/reply -> Scout Web "Continue" button compatibility shim.
    if (ctx.method === "POST" && ctx.pathname === "/api/sessions/reply") {
      const parsed = await parseJson<LegacySessionReplyBody>(ctx.req);
      if (!parsed.ok) return parsed.response;
      const b = parsed.value;
      const text = (b.body ?? b.prompt ?? b.text ?? "").trim();
      if (!text) {
        return json({ ok: false, error: { code: "invalid_request", message: "Message text is required." } }, 400);
      }

      const target: SessionTarget | null = b.sessionId
        ? { kind: "session", id: b.sessionId }
        : b.nativeId
          ? { kind: "native", id: b.nativeId, harness: b.harness }
          : null;
      if (!target) {
        return json(
          { ok: false, error: { code: "invalid_request", message: "Either sessionId or nativeId is required." } },
          400,
        );
      }

      const req: DeliveryRequest = {
        target,
        body: text,
        mode: b.mode ?? "submit",
        senderId: b.senderId ?? "operator",
        requestId: b.requestId,
        conversationId: b.conversationId,
        harness: b.harness,
      };

      const res = await pipeline.dispatch(req);
      if (!res.ok) {
        return json(
          {
            ok: false,
            sent: !res.error.nothingSent,
            error: res.error,
            message: res.error.message,
            trace: res.trace,
          },
          res.error.code === "session_not_found" ? 404 : 409,
        );
      }

      const finalFlight = b.wait ? await pipeline.waitForFlight(res.flight.id, b.timeoutMs ?? 30_000) : res.flight;
      return json({
        ok: true,
        sent: true,
        sessionId: res.session.id,
        flightId: res.flight.id,
        adapterId: res.adapterId,
        replayed: res.replayed,
        flight: finalFlight ?? res.flight,
        session: res.session,
        trace: res.trace,
      });
    }

    // POST /v1/deliver -> legacy CLI / bridge delivery shim.
    if (ctx.method === "POST" && ctx.pathname === "/v1/deliver") {
      const parsed = await parseJson<LegacyDeliverBody>(ctx.req);
      if (!parsed.ok) return parsed.response;
      const b = parsed.value;
      const text = (b.body ?? b.text ?? "").trim();
      if (!text) {
        return json({ ok: false, error: { code: "invalid_request", message: "Message body is required." } }, 400);
      }

      const target: SessionTarget | null =
        b.target
        ?? (b.sessionId
          ? { kind: "session", id: b.sessionId }
          : b.agentId
            ? { kind: "agent", id: b.agentId }
            : b.projectDir
              ? { kind: "project", dir: b.projectDir, harness: b.harness }
              : null);

      if (!target) {
        return json(
          { ok: false, error: { code: "invalid_request", message: "target, sessionId, agentId, or projectDir required." } },
          400,
        );
      }

      const res = await pipeline.dispatch({
        target,
        body: text,
        mode: b.mode ?? "submit",
        senderId: b.senderId ?? "cli",
        requestId: b.requestId,
        harness: b.harness,
      });
      if (!res.ok) {
        return json({ ok: false, error: res.error, trace: res.trace }, res.error.code === "session_not_found" ? 404 : 409);
      }

      const finalFlight = b.wait ? await pipeline.waitForFlight(res.flight.id, b.timeoutMs ?? 30_000) : res.flight;
      return json({
        ok: true,
        flight: finalFlight ?? res.flight,
        session: res.session,
        adapterId: res.adapterId,
        replayed: res.replayed,
        trace: res.trace,
      });
    }

    return null;
  };
}

async function parseJson<T>(
  req: Request,
): Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly response: Response }> {
  try {
    return { ok: true, value: (await req.json()) as T };
  } catch {
    return {
      ok: false,
      response: json({ ok: false, error: { code: "invalid_request", message: "Malformed JSON body." } }, 400),
    };
  }
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}
