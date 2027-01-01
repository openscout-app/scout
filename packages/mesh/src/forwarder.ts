// @openscout/mesh — Authenticated async mesh forwarder, loop-guarded HTTP handler, and RuntimePlugin.

import {
  makeError,
  parseHostQualifiedId,
  type ControlRequest,
  type ControlResult,
  type DeliveryRequest,
  type DispatchResult,
  type DispatchTrace,
  type Flight,
  type HttpRouteContext,
  type HttpRouteHandler,
  type InspectResult,
  type NormalizedDeliveryRequest,
  type Peer,
  type RegistryRegistrar,
  type RemoteForwarder,
  type RoutingPipeline,
  type RuntimePlugin,
  type ScoutStore,
  type SessionTarget,
} from "@openscout/core";
import { MeshSessionResolver } from "./resolver.js";
import { NonceReplayGuard, signMeshRequest, verifyMeshRequest, type MeshIdentity } from "./signing.js";

const MAX_MESH_BODY_BYTES = 1024 * 1024; // 1 MiB
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const MAX_MESH_HOPS = 1;

export interface MeshForwarderOptions {
  readonly identity: MeshIdentity;
  readonly connectTimeoutMs?: number;
}

export class MeshForwarder implements RemoteForwarder {
  private readonly identity: MeshIdentity;
  private readonly connectTimeoutMs: number;

  constructor(options: MeshForwarderOptions) {
    this.identity = options.identity;
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  }

  async forwardDispatch(
    peer: Peer,
    req: NormalizedDeliveryRequest,
    trace: DispatchTrace,
  ): Promise<DispatchResult> {
    if (peer.trustState !== "trusted") {
      return {
        ok: false,
        error: makeError("policy_denied", { message: `Peer "${peer.nodeId}" is not trusted.` }),
        trace,
      };
    }

    const strippedReq: DeliveryRequest = {
      target: stripTargetHost(req.target),
      body: req.body,
      mode: req.mode,
      senderId: req.senderId,
      requestId: req.requestId ?? undefined,
      conversationId: req.conversationId ?? undefined,
      harness: req.harness ?? undefined,
      surface: req.surface ?? undefined,
      policy: req.policy,
      runtime: req.runtime,
      metadata: { ...req.metadata, forwardedFrom: this.identity.nodeId },
      timeoutMs: req.timeoutMs ?? undefined,
    };

    const res = await this.signedPost<DispatchResult>(peer, "/v2/mesh/dispatch", strippedReq);
    if (!res.ok) {
      return {
        ok: false,
        error: makeError(res.status === 403 || res.status === 401 ? "remote_rejected" : "remote_unavailable", {
          message: res.message,
          nothingSent: !res.wireCrossed,
          uncertain: res.wireCrossed,
          retryable: !res.wireCrossed && res.status !== 403 && res.status !== 401,
        }),
        trace,
      };
    }

    const remote = res.data;
    const mergedTrace: DispatchTrace = {
      ...trace,
      steps: [...trace.steps, ...(remote.trace?.steps ?? [])],
    };
    return { ...remote, trace: mergedTrace };
  }

  async forwardInspect(peer: Peer, target: SessionTarget): Promise<InspectResult> {
    const emptyTrace: DispatchTrace = { traceId: "mesh_inspect", startedAt: Date.now(), steps: [] };
    if (peer.trustState !== "trusted") {
      return {
        ok: false,
        probes: [],
        openGates: [],
        error: makeError("policy_denied", { message: `Peer "${peer.nodeId}" is not trusted.` }),
        trace: emptyTrace,
      };
    }

    const res = await this.signedPost<InspectResult>(peer, "/v2/mesh/inspect", {
      target: stripTargetHost(target),
    });
    if (!res.ok) {
      return {
        ok: false,
        probes: [],
        openGates: [],
        error: makeError(res.status === 403 || res.status === 401 ? "remote_rejected" : "remote_unavailable", {
          message: res.message,
        }),
        trace: emptyTrace,
      };
    }
    return res.data;
  }

  async forwardControl(peer: Peer, req: ControlRequest): Promise<ControlResult> {
    const emptyTrace: DispatchTrace = { traceId: "mesh_control", startedAt: Date.now(), steps: [] };
    if (peer.trustState !== "trusted") {
      return {
        ok: false,
        error: makeError("policy_denied", { message: `Peer "${peer.nodeId}" is not trusted.` }),
        trace: emptyTrace,
      };
    }

    const res = await this.signedPost<ControlResult>(peer, "/v2/mesh/control", {
      ...req,
      target: stripTargetHost(req.target),
    });
    if (!res.ok) {
      return {
        ok: false,
        error: makeError(res.status === 403 || res.status === 401 ? "remote_rejected" : "remote_unavailable", {
          message: res.message,
        }),
        trace: emptyTrace,
      };
    }
    return res.data;
  }

  async forwardWait(peer: Peer, flightId: string, timeoutMs: number): Promise<Flight | null> {
    if (peer.trustState !== "trusted") return null;
    const res = await this.signedPost<{ readonly ok: boolean; readonly flight?: Flight | null }>(
      peer,
      "/v2/mesh/wait",
      { flightId, timeoutMs },
      Math.max(this.connectTimeoutMs, timeoutMs + 5_000),
    );
    if (!res.ok) return null;
    return res.data.flight ?? null;
  }

  private async signedPost<T>(
    peer: Peer,
    path: string,
    payload: unknown,
    overrideTimeoutMs?: number,
  ): Promise<
    | { readonly ok: true; readonly data: T }
    | { readonly ok: false; readonly message: string; readonly status?: number; readonly wireCrossed: boolean }
  > {
    const body = JSON.stringify(payload);
    const url = `${peer.baseUrl.replace(/\/+$/, "")}${path}`;
    const sigHeaders = signMeshRequest({
      identity: this.identity,
      destinationNodeId: peer.nodeId,
      method: "POST",
      path,
      query: "",
      body,
    });

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), overrideTimeoutMs ?? this.connectTimeoutMs);
    let wireCrossed = false;
    try {
      wireCrossed = true;
      const response = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-scout-mesh-hop": "1",
          "x-scout-mesh-visited": this.identity.nodeId,
          ...sigHeaders,
        },
        body,
        signal: controller.signal,
      });

      const text = await response.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return {
          ok: false,
          status: response.status,
          message: `Peer "${peer.nodeId}" returned non-JSON response (HTTP ${response.status})`,
          wireCrossed: response.status >= 500,
        };
      }

      if (response.status === 401 || response.status === 403) {
        const reason =
          parsed && typeof parsed === "object" && "error" in parsed
            ? JSON.stringify((parsed as Record<string, unknown>).error)
            : `HTTP ${response.status}`;
        return {
          ok: false,
          status: response.status,
          message: `Peer "${peer.nodeId}" rejected mesh auth: ${reason}`,
          wireCrossed: false,
        };
      }

      return { ok: true, data: parsed as T };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        ok: false,
        message: `Mesh request to "${peer.nodeId}" failed: ${msg}`,
        wireCrossed,
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

// ---------------------------------------------------------------------------
// Inbound mesh HTTP route handler (verify BEFORE parsing JSON; hop-loop guarded)
// ---------------------------------------------------------------------------

export interface MeshHandlerOptions {
  readonly pipeline: RoutingPipeline;
  readonly identity: MeshIdentity;
  readonly replayGuard?: NonceReplayGuard;
  readonly lookupPreviousKey?: (nodeId: string, keyId: string) => string | null;
}

export function createMeshHttpHandler(options: MeshHandlerOptions): HttpRouteHandler {
  const { pipeline, identity } = options;
  const replayGuard = options.replayGuard ?? new NonceReplayGuard();

  return async (ctx: HttpRouteContext): Promise<Response | null> => {
    if (!ctx.pathname.startsWith("/v2/mesh/")) return null;
    if (ctx.method !== "POST") {
      return json({ ok: false, error: { code: "invalid_request", message: "Mesh routes require POST." } }, 405);
    }

    // 1. Hop & cycle guard BEFORE reading body.
    const hop = Number.parseInt(ctx.req.headers.get("x-scout-mesh-hop") ?? "0", 10);
    if (!Number.isFinite(hop) || hop > MAX_MESH_HOPS) {
      return json({ ok: false, error: { code: "policy_denied", message: "Mesh hop limit exceeded." } }, 403);
    }
    const visited = (ctx.req.headers.get("x-scout-mesh-visited") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (visited.includes(identity.nodeId)) {
      return json({ ok: false, error: { code: "policy_denied", message: "Mesh routing loop detected." } }, 403);
    }

    // 2. Enforce body cap BEFORE buffering.
    const cl = ctx.req.headers.get("content-length");
    if (cl && Number.parseInt(cl, 10) > MAX_MESH_BODY_BYTES) {
      return json({ ok: false, error: { code: "invalid_request", message: "Mesh payload exceeds 1 MiB." } }, 413);
    }
    const buf = await ctx.req.arrayBuffer();
    if (buf.byteLength > MAX_MESH_BODY_BYTES) {
      return json({ ok: false, error: { code: "invalid_request", message: "Mesh payload exceeds 1 MiB." } }, 413);
    }
    const rawBody = new TextDecoder().decode(buf);

    // 3. Verify Ed25519 signature + destination + query + replay window BEFORE JSON.parse.
    const auth = verifyMeshRequest({
      headers: ctx.req.headers,
      expectedDestinationNodeId: identity.nodeId,
      method: ctx.method,
      path: ctx.pathname,
      query: ctx.url.search,
      body: rawBody,
      replayGuard,
      lookupPeerKey: (nodeId, keyId) => {
        const peer = pipeline.store.getPeer(nodeId);
        if (!peer) return null;
        if (peer.keyId === keyId) {
          return { publicKey: peer.publicKey, trusted: peer.trustState === "trusted" };
        }
        const prev = options.lookupPreviousKey?.(nodeId, keyId);
        if (prev) {
          return { publicKey: prev, trusted: peer.trustState === "trusted" };
        }
        return null;
      },
    });

    if (!auth.ok || !auth.peerNodeId) {
      return json({ ok: false, error: { code: "remote_rejected", message: auth.reason ?? "mesh_auth_failed" } }, 403);
    }

    // 4. Parse JSON safely after auth succeeds.
    let body: unknown;
    try {
      body = JSON.parse(rawBody);
    } catch {
      return json({ ok: false, error: { code: "invalid_request", message: "Malformed mesh JSON body." } }, 400);
    }

    const verifiedPeer = auth.peerNodeId;

    if (ctx.pathname === "/v2/mesh/dispatch") {
      const req = body as DeliveryRequest;
      // Qualify senderId with verified peer nodeId so remote peers cannot impersonate local operator.
      const qualifiedReq: DeliveryRequest = {
        ...req,
        target: stripTargetHost(req.target),
        senderId: `mesh:${verifiedPeer}:${req.senderId || "remote"}`,
      };
      const result = await pipeline.dispatch(qualifiedReq);
      return json(result, result.ok ? 200 : 409);
    }

    if (ctx.pathname === "/v2/mesh/inspect") {
      const parsed = body as { readonly target?: SessionTarget };
      if (!parsed?.target) {
        return json({ ok: false, error: { code: "invalid_request", message: "Missing target." } }, 400);
      }
      const result = await pipeline.inspect(stripTargetHost(parsed.target));
      return json(result, result.ok ? 200 : 404);
    }

    if (ctx.pathname === "/v2/mesh/control") {
      const req = body as ControlRequest;
      const result = await pipeline.control({
        ...req,
        target: stripTargetHost(req.target),
        senderId: `mesh:${verifiedPeer}:${req.senderId || "remote"}`,
      });
      return json(result, result.ok ? 200 : 409);
    }

    if (ctx.pathname === "/v2/mesh/wait") {
      const parsed = body as { readonly flightId?: string; readonly timeoutMs?: number };
      if (!parsed?.flightId) {
        return json({ ok: false, error: { code: "invalid_request", message: "Missing flightId." } }, 400);
      }
      const timeoutMs =
        typeof parsed.timeoutMs === "number" && Number.isFinite(parsed.timeoutMs) && parsed.timeoutMs > 0
          ? Math.min(parsed.timeoutMs, 120_000)
          : 30_000;
      const flight = await pipeline.waitForFlight(parsed.flightId, timeoutMs);
      return json({ ok: true, flight }, flight ? 200 : 404);
    }

    return json({ ok: false, error: { code: "invalid_request", message: `Unknown mesh route ${ctx.pathname}` } }, 404);
  };
}

/** Standalone mesh listener (keeps non-loopback mesh surface isolated from local control endpoints). */
export function startMeshServer(options: MeshHandlerOptions & { readonly port?: number; readonly hostname?: string }): {
  readonly url: string;
  readonly port: number;
  stop(): Promise<void>;
} {
  const handler = createMeshHttpHandler(options);
  const hostname = options.hostname ?? "127.0.0.1";
  const server = Bun.serve({
    hostname,
    port: options.port ?? 0,
    async fetch(req: Request): Promise<Response> {
      const url = new URL(req.url);
      const handled = await handler({
        req,
        url,
        method: req.method.toUpperCase(),
        pathname: url.pathname,
      });
      return handled ?? json({ ok: false, error: { code: "invalid_request", message: "Not found." } }, 404);
    },
  });
  return {
    url: `http://${hostname}:${server.port}`,
    port: server.port ?? 0,
    async stop() {
      server.stop(true);
    },
  };
}

/** Pi-style plugin wiring MeshSessionResolver cleanly into core Registry. */
export function meshPlugin(store: ScoutStore): RuntimePlugin {
  return {
    id: "openscout.mesh",
    register(registry: RegistryRegistrar): void {
      registry.registerResolver(new MeshSessionResolver(store));
    },
  };
}

export function stripTargetHost(target: SessionTarget): SessionTarget {
  switch (target.kind) {
    case "session":
      return { kind: "session", id: parseHostQualifiedId(target.id).baseId };
    case "native":
      return { kind: "native", id: parseHostQualifiedId(target.id).baseId, harness: target.harness };
    case "agent":
      return { kind: "agent", id: parseHostQualifiedId(target.id).baseId, session: target.session };
    case "project":
      return { kind: "project", dir: target.dir, harness: target.harness };
  }
}

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}
