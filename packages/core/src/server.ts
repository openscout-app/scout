// @openscout/core — Hardened local HTTP / Unix-socket switchboard server.
// Zero hardcoded mesh or harness routes — plugins attach extra HTTP handlers via registry or options.

import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { connect as netConnect } from "node:net";
import type { CoreEvent } from "./events.js";
import type { RoutingPipeline } from "./pipeline.js";
import type { ControlRequest, DeliveryRequest, FyiRequest, GateAnswer, HttpRouteHandler, SessionTarget } from "./types.js";

const MAX_BODY_BYTES = 1024 * 1024; // 1 MiB
const SSE_HEARTBEAT_MS = 15_000;

export interface ServerOptions {
  readonly pipeline: RoutingPipeline;
  readonly port?: number;
  readonly hostname?: string;
  readonly unixSocketPath?: string;
  readonly extraHandlers?: readonly HttpRouteHandler[];
  readonly allowOrigins?: readonly string[];
}

export interface RunningServer {
  readonly url: string;
  readonly port: number | null;
  readonly unixSocketPath: string | null;
  stop(): Promise<void>;
}

export interface CoreFetchHandlerOptions {
  readonly pipeline: RoutingPipeline;
  readonly hostname?: string;
  readonly skipHostCheck?: boolean;
  readonly extraHandlers?: readonly HttpRouteHandler[];
  readonly allowOrigins?: readonly string[];
  /** Optional operator attribution check for POST /v2/gates/:id/answer when mounted on a multi-principal broker. */
  readonly authorizeGateAnswer?: (
    req: Request,
    requestedSenderId: string | undefined,
  ) =>
    | { readonly ok: true; readonly senderId: string }
    | { readonly ok: false; readonly status: number; readonly error: string; readonly message?: string };
}

export function createCoreFetchHandler(
  options: CoreFetchHandlerOptions,
): (req: Request, setIdleTimeout?: (seconds: number) => void) => Promise<Response> {
  const { pipeline } = options;
  const hostname = options.hostname ?? "127.0.0.1";
  const allowOrigins = new Set(options.allowOrigins ?? []);
  const allExtraHandlers: readonly HttpRouteHandler[] = [
    ...pipeline.registry.getHttpHandlers(),
    ...(options.extraHandlers ?? []),
  ];

  return async (req: Request, setIdleTimeout?: (seconds: number) => void): Promise<Response> => {
    const url = new URL(req.url);
    const pathname = url.pathname;
    const method = req.method.toUpperCase();

    // Enforce local CSRF / Host / Content-Type guards BEFORE routing to ANY handler (including extraHandlers!).
    const origin = req.headers.get("origin");
    if (origin && !isAllowedOrigin(origin, allowOrigins)) {
      return jsonResponse({ ok: false, error: { code: "policy_denied", message: "Foreign Origin rejected." } }, 403);
    }
    if (!options.skipHostCheck) {
      const host = req.headers.get("host");
      if (host && !isAllowedHost(host, hostname)) {
        return jsonResponse({ ok: false, error: { code: "policy_denied", message: "Invalid Host header." } }, 403);
      }
    }
    if (method === "POST" || method === "PUT" || method === "PATCH") {
      const ct = req.headers.get("content-type") ?? "";
      if (!ct.toLowerCase().includes("application/json")) {
        return jsonResponse(
          { ok: false, error: { code: "invalid_request", message: "Content-Type must be application/json." } },
          415,
        );
      }
    }

    // Let registered extension handlers (e.g., outside-core compat shims) claim their routes after security checks.
    for (const handler of allExtraHandlers) {
      const handled = await handler({ req, url, method, pathname });
      if (handled) return handled;
    }

    try {
      // GET /v2/health
      if (method === "GET" && pathname === "/v2/health") {
        const counts = pipeline.store.getCounts();
        return jsonResponse({
          ok: true,
          nodeId: pipeline.localNodeId,
          epoch: pipeline.store.epoch,
          ownerEpoch: pipeline.ownerEpoch,
          counts,
          harnesses: pipeline.registry.getAllProviders().map((p) => p.harness),
          adapters: pipeline.registry.getAllAdapters().map((a) => ({
            id: a.id,
            harness: a.harness,
            surfaceTier: a.surfaceTier,
          })),
        });
      }

      // POST /v2/dispatch
      if (method === "POST" && pathname === "/v2/dispatch") {
        const body = await readJsonBody<DeliveryRequest>(req);
        if (!body.ok) return body.response;
        const result = await pipeline.dispatch(body.value);
        return jsonResponse(result, result.ok ? 200 : httpStatusForError(result.error.code));
      }

      // POST /v2/inspect
      if (method === "POST" && pathname === "/v2/inspect") {
        const body = await readJsonBody<{ readonly target: SessionTarget }>(req);
        if (!body.ok) return body.response;
        if (!body.value?.target) {
          return jsonResponse({ ok: false, error: { code: "invalid_request", message: "Missing target." } }, 400);
        }
        const result = await pipeline.inspect(body.value.target);
        return jsonResponse(result, result.ok ? 200 : 404);
      }

      // POST /v2/control
      if (method === "POST" && pathname === "/v2/control") {
        const body = await readJsonBody<ControlRequest>(req);
        if (!body.ok) return body.response;
        const result = await pipeline.control(body.value);
        return jsonResponse(result, result.ok ? 200 : httpStatusForError(result.error?.code ?? "internal_error"));
      }

      // POST /v2/fyi
      if (method === "POST" && pathname === "/v2/fyi") {
        const body = await readJsonBody<FyiRequest>(req);
        if (!body.ok) return body.response;
        const result = pipeline.sendFyi(body.value);
        return jsonResponse(result, 200);
      }

      // GET /v2/sessions
      if (method === "GET" && pathname === "/v2/sessions") {
        const limit = parseIntParam(url.searchParams.get("limit"), 100);
        const sessions = pipeline.store.listSessions({
          harness: url.searchParams.get("harness") ?? undefined,
          agentId: url.searchParams.get("agentId") ?? undefined,
          projectDir: url.searchParams.get("projectDir") ?? undefined,
          limit,
        });
        return jsonResponse({ ok: true, sessions });
      }

      // GET /v2/sessions/:id
      if (method === "GET" && pathname.startsWith("/v2/sessions/")) {
        const id = decodeURIComponent(pathname.slice("/v2/sessions/".length));
        const session = pipeline.store.getSession(id);
        if (!session) return jsonResponse({ ok: false, error: { code: "session_not_found" } }, 404);
        return jsonResponse({ ok: true, session });
      }

      // GET /v2/flights (supports ?requestId=&senderId= or ?sessionId=&state=)
      if (method === "GET" && pathname === "/v2/flights") {
        const reqId = url.searchParams.get("requestId");
        const senderId = url.searchParams.get("senderId");
        if (reqId && senderId) {
          const flight = pipeline.store.findFlightByRequestId(senderId, reqId);
          return jsonResponse({ ok: true, flight });
        }
        const flights = pipeline.store.listFlights({
          sessionId: url.searchParams.get("sessionId") ?? undefined,
          limit: parseIntParam(url.searchParams.get("limit"), 100),
        });
        return jsonResponse({ ok: true, flights });
      }

      // GET /v2/flights/:id/wait?timeoutMs=
      if (method === "GET" && pathname.startsWith("/v2/flights/") && pathname.endsWith("/wait")) {
        const id = decodeURIComponent(pathname.slice("/v2/flights/".length, -"/wait".length));
        const timeoutMs = parseIntParam(url.searchParams.get("timeoutMs"), 30_000);
        setIdleTimeout?.(Math.ceil(timeoutMs / 1000) + 5);
        const flight = await pipeline.waitForFlight(id, timeoutMs);
        if (!flight) return jsonResponse({ ok: false, error: { code: "session_not_found", message: "Flight not found." } }, 404);
        return jsonResponse({ ok: true, flight });
      }

      // GET /v2/flights/:id
      if (method === "GET" && pathname.startsWith("/v2/flights/")) {
        const id = decodeURIComponent(pathname.slice("/v2/flights/".length));
        const flight = pipeline.store.getFlight(id);
        if (!flight) return jsonResponse({ ok: false, error: { code: "session_not_found", message: "Flight not found." } }, 404);
        return jsonResponse({ ok: true, flight });
      }

      // GET /v2/conversations/:id/messages
      if (method === "GET" && pathname.startsWith("/v2/conversations/") && pathname.endsWith("/messages")) {
        const convId = decodeURIComponent(pathname.slice("/v2/conversations/".length, -"/messages".length));
        const limit = parseIntParam(url.searchParams.get("limit"), 100);
        const messages = pipeline.store.listConversationMessages(convId, limit);
        return jsonResponse({ ok: true, messages });
      }

      // GET /v2/gates
      if (method === "GET" && pathname === "/v2/gates") {
        const sessionId = url.searchParams.get("sessionId") ?? undefined;
        const gates = pipeline.store.listOpenGates(sessionId, parseIntParam(url.searchParams.get("limit"), 100));
        return jsonResponse({ ok: true, gates });
      }

      // POST /v2/gates/:id/answer
      if (method === "POST" && pathname.startsWith("/v2/gates/") && pathname.endsWith("/answer")) {
        const gateId = decodeURIComponent(pathname.slice("/v2/gates/".length, -"/answer".length));
        const body = await readJsonBody<{ readonly senderId?: string; readonly answer: GateAnswer }>(req);
        if (!body.ok) return body.response;
        let senderId = typeof body.value.senderId === "string" ? body.value.senderId.trim() : "";
        if (options.authorizeGateAnswer) {
          const auth = options.authorizeGateAnswer(req, senderId || undefined);
          if (!auth.ok) {
            return jsonResponse({ ok: false, error: auth.error, ...(auth.message ? { message: auth.message } : {}) }, auth.status);
          }
          senderId = auth.senderId;
        } else if (!senderId) {
          senderId = "operator";
        }
        const result = await pipeline.control({
          target: { kind: "session", id: "" },
          action: "answer",
          senderId,
          gateId,
          answer: body.value.answer,
        });
        return jsonResponse(result, result.ok ? 200 : httpStatusForError(result.error?.code ?? "internal_error"));
      }

      // GET /v2/changes?since=&limit=
      if (method === "GET" && pathname === "/v2/changes") {
        const since = parseIntParam(url.searchParams.get("since"), 0);
        const limit = parseIntParam(url.searchParams.get("limit"), 200);
        const changes = pipeline.store.listChangesSince(since, limit);
        return jsonResponse({
          ok: true,
          epoch: pipeline.store.epoch,
          latestSeq: pipeline.store.latestChangeSeq(),
          changes,
        });
      }

      // GET /v2/agents
      if (method === "GET" && pathname === "/v2/agents") {
        return jsonResponse({ ok: true, agents: pipeline.store.listAgents(200) });
      }

      // GET /v2/peers (returns public metadata ONLY — never secrets)
      if (method === "GET" && pathname === "/v2/peers") {
        const peers = pipeline.store.listPeers(200).map((p) => ({
          nodeId: p.nodeId,
          label: p.label,
          baseUrl: p.baseUrl,
          keyId: p.keyId,
          trustState: p.trustState,
          lastSeenAt: p.lastSeenAt,
        }));
        return jsonResponse({ ok: true, peers });
      }

      // GET /v2/events (SSE with id:<seq>, gap-free paginated Last-Event-ID replay, and 15s heartbeat)
      if (method === "GET" && pathname === "/v2/events") {
        setIdleTimeout?.(0);
        const lastIdHeader = req.headers.get("last-event-id") ?? url.searchParams.get("since");
        const sinceSeq = lastIdHeader ? Math.max(0, Number.parseInt(lastIdHeader, 10) || 0) : null;

        let cleanup: (() => void) | null = null;
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            const encoder = new TextEncoder();
            const write = (chunk: string) => {
              try {
                controller.enqueue(encoder.encode(chunk));
              } catch {
                cleanup?.();
              }
            };

            write(`: connected epoch=${pipeline.store.epoch}\n\n`);

            let lastSentSeq = sinceSeq ?? 0;
            const bufferedLive: CoreEvent[] = [];
            let replaying = sinceSeq !== null;

            // Subscribe BEFORE draining missed changes so no live change is ever skipped between replay and live!
            const unsub = pipeline.events.subscribe((event: CoreEvent) => {
              if (replaying) {
                bufferedLive.push(event);
                return;
              }
              if (event.type === "change") {
                if (event.change.seq <= lastSentSeq) return;
                lastSentSeq = event.change.seq;
                write(`id: ${event.change.seq}\nevent: change\ndata: ${JSON.stringify(event.change)}\n\n`);
              } else {
                write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
              }
            });

            if (sinceSeq !== null) {
              const currentLatest = pipeline.store.latestChangeSeq();
              if (sinceSeq > currentLatest) {
                // Client holds a Last-Event-ID from a newer/different DB (e.g. store reset or recreated):
                // emit an explicit reset frame instead of silently yielding 0 events.
                write(
                  `id: ${currentLatest}\nevent: reset\ndata: ${JSON.stringify({
                    epoch: pipeline.store.epoch,
                    latestSeq: currentLatest,
                    requestedSince: sinceSeq,
                  })}\n\n`,
                );
                lastSentSeq = currentLatest;
              } else {
                // Drain ALL missed changes in bounded pages (never silently drop gaps past 500!).
                let cursor = sinceSeq;
                while (true) {
                  const page = pipeline.store.listChangesSince(cursor, 500);
                  if (page.length === 0) break;
                  for (const ch of page) {
                    write(`id: ${ch.seq}\nevent: change\ndata: ${JSON.stringify(ch)}\n\n`);
                    cursor = ch.seq;
                    lastSentSeq = ch.seq;
                  }
                  if (page.length < 500) break;
                }
              }
              replaying = false;
              for (const ev of bufferedLive) {
                if (ev.type === "change") {
                  if (ev.change.seq <= lastSentSeq) continue;
                  lastSentSeq = ev.change.seq;
                  write(`id: ${ev.change.seq}\nevent: change\ndata: ${JSON.stringify(ev.change)}\n\n`);
                } else {
                  write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
                }
              }
              bufferedLive.length = 0;
            }

            const heartbeat = setInterval(() => {
              write(`: heartbeat ${Date.now()}\n\n`);
            }, SSE_HEARTBEAT_MS);

            cleanup = () => {
              clearInterval(heartbeat);
              unsub();
            };
            req.signal.addEventListener("abort", () => cleanup?.());
          },
          cancel() {
            cleanup?.();
          },
        });

        return new Response(stream, {
          status: 200,
          headers: {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-transform",
            connection: "keep-alive",
          },
        });
      }

      return jsonResponse({ ok: false, error: { code: "invalid_request", message: `Unknown route ${method} ${pathname}` } }, 404);
    } catch (err) {
      return jsonResponse(
        { ok: false, error: { code: "internal_error", message: err instanceof Error ? err.message : String(err) } },
        500,
      );
    }
  };
}

export async function startServer(options: ServerOptions): Promise<RunningServer> {
  const hostname = options.hostname ?? "127.0.0.1";

  if (options.unixSocketPath) {
    await prepareUnixSocketPath(options.unixSocketPath);
  }

  const coreFetch = createCoreFetchHandler({
    pipeline: options.pipeline,
    hostname,
    skipHostCheck: Boolean(options.unixSocketPath),
    extraHandlers: options.extraHandlers,
    allowOrigins: options.allowOrigins,
  });

  const handleRequest = (req: Request, server: ReturnType<typeof Bun.serve>): Promise<Response> =>
    coreFetch(req, (seconds) => server.timeout(req, seconds));

  const server = options.unixSocketPath
    ? Bun.serve({ unix: options.unixSocketPath, fetch: handleRequest })
    : Bun.serve({ hostname, port: options.port ?? 0, fetch: handleRequest });

  if (options.unixSocketPath) {
    try {
      chmodSync(options.unixSocketPath, 0o600);
    } catch {
      // Non-fatal on platforms without chmod support.
    }
  }

  return {
    url: options.unixSocketPath ? `unix://${options.unixSocketPath}` : `http://${hostname}:${server.port}`,
    port: options.unixSocketPath ? null : (server.port ?? null),
    unixSocketPath: options.unixSocketPath ?? null,
    async stop(): Promise<void> {
      server.stop(true);
      if (options.unixSocketPath && existsSync(options.unixSocketPath)) {
        try {
          unlinkSync(options.unixSocketPath);
        } catch {
          // Ignore cleanup race.
        }
      }
    },
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function prepareUnixSocketPath(socketPath: string): Promise<void> {
  if (!existsSync(socketPath)) return;
  const alive = await new Promise<boolean>((resolve) => {
    const sock = netConnect(socketPath);
    const done = (result: boolean) => {
      sock.destroy();
      resolve(result);
    };
    sock.once("connect", () => done(true));
    sock.once("error", () => done(false));
    setTimeout(() => done(false), 300);
  });
  if (alive) {
    throw new Error(`Unix socket "${socketPath}" is already served by a live process`);
  }
  unlinkSync(socketPath);
}

async function readJsonBody<T>(req: Request): Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly response: Response }> {
  const contentLength = req.headers.get("content-length");
  if (contentLength && Number.parseInt(contentLength, 10) > MAX_BODY_BYTES) {
    return {
      ok: false,
      response: jsonResponse({ ok: false, error: { code: "invalid_request", message: "Request body exceeds 1 MiB limit." } }, 413),
    };
  }
  const buf = await req.arrayBuffer();
  if (buf.byteLength > MAX_BODY_BYTES) {
    return {
      ok: false,
      response: jsonResponse({ ok: false, error: { code: "invalid_request", message: "Request body exceeds 1 MiB limit." } }, 413),
    };
  }
  try {
    const text = new TextDecoder().decode(buf);
    return { ok: true, value: JSON.parse(text) as T };
  } catch {
    return {
      ok: false,
      response: jsonResponse({ ok: false, error: { code: "invalid_request", message: "Malformed JSON body." } }, 400),
    };
  }
}

function isAllowedOrigin(origin: string, allowOrigins: ReadonlySet<string>): boolean {
  if (allowOrigins.has(origin)) return true;
  try {
    const u = new URL(origin);
    return u.hostname === "127.0.0.1" || u.hostname === "localhost" || u.hostname === "::1";
  } catch {
    return false;
  }
}

function isAllowedHost(host: string, boundHost: string): boolean {
  const bare = host.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
  return bare === "127.0.0.1" || bare === "localhost" || bare === "::1" || bare === boundHost;
}

function parseIntParam(raw: string | null, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function httpStatusForError(code: string): number {
  switch (code) {
    case "invalid_request":
    case "harness_required":
    case "harness_mismatch":
      return 400;
    case "policy_denied":
      return 403;
    case "session_not_found":
    case "gate_not_found":
      return 404;
    case "ambiguous_session":
    case "ambiguous_harness":
    case "multiple_surfaces":
    case "live_session_not_attachable":
    case "session_busy":
    case "session_waiting":
    case "activity_unknown":
    case "gate_already_resolved":
      return 409;
    case "remote_unavailable":
    case "surface_unavailable":
      return 503;
    default:
      return 500;
  }
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}
