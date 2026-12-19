import { requestScoutBrokerJson, ScoutBrokerHttpError } from "../broker-api.js";
import { resolveBrokerControlUrl } from "../local-config.js";

// The client's side of /v1/host-agent/computer/*: one request to the runtime
// on this machine. The runtime holds the connection to the Scout Computer
// agent and each lease's secret; nothing here ever sees a secret.

export type ComputerRuntimeAnswer = { status: number; body: unknown };

/**
 * `path` is the part after /v1/host-agent/computer, such as "/click". Resolves
 * to null when the runtime gave no HTTP answer (not running, not reachable).
 * Timeouts resolve to a synthetic 504 `runtime_timeout` answer so callers can
 * distinguish a slow runtime from a missing Scout Computer helper. Never throws.
 */
export type ComputerRuntimeRequest = (
  method: "GET" | "POST",
  path: string,
  body?: unknown,
) => Promise<ComputerRuntimeAnswer | null>;

export const COMPUTER_RUNTIME_ROUTE_PREFIX = "/v1/host-agent/computer";
export const HOSTS_COMPUTER_RPC_ROUTE = "/v1/hosts/computer/rpc";

export type ComputerRuntimeRequestOptions = {
  /** Mesh host name or node id. When set, routes through local POST /v1/hosts/computer/rpc. */
  host?: string;
  /** Optional broker base URL override. */
  brokerUrl?: string;
  /** Optional broker Unix socket path override. */
  socketPath?: string;
  /** Optional request timeout in milliseconds. */
  timeoutMs?: number;
  /** Optional JSON requester override for tests. */
  requestJson?: typeof requestScoutBrokerJson;
};

function isTimeoutError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const name = (error as { name?: unknown }).name;
  const code = (error as { code?: unknown }).code;
  if (name === "TimeoutError" || name === "AbortError") return true;
  if (code === "ETIMEDOUT" || code === "ABORT_ERR") return true;
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" && /timed?\s*out|aborted/i.test(message);
}

export function createComputerRuntimeRequest(options: ComputerRuntimeRequestOptions = {}): ComputerRuntimeRequest {
  const host = options.host?.trim() || undefined;
  const requestJson = options.requestJson ?? requestScoutBrokerJson;
  return async (method, path, body) => {
    const agentHeader = process.env.OPENSCOUT_AGENT?.trim();
    const baseUrl = options.brokerUrl?.trim() || process.env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl();
    const socketPath = options.socketPath?.trim() || process.env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || undefined;
    const defaultTimeoutMs = method === "GET"
      ? (host ? 15_000 : 5_000)
      : (host ? 45_000 : 40_000);
    const timeoutMs = options.timeoutMs ?? defaultTimeoutMs;
    try {
      if (host) {
        const rpcTimeoutMs = Math.min(Math.max(timeoutMs - 2_000, 1_000), 60_000);
        const envelope = await requestJson<{ status?: unknown; body?: unknown }>(
          baseUrl,
          HOSTS_COMPUTER_RPC_ROUTE,
          {
            method: "POST",
            body: {
              host,
              route: `${method} ${path}`,
              ...(method === "POST" ? { body: body ?? {} } : {}),
              timeoutMs: rpcTimeoutMs,
            },
            ...(agentHeader ? { headers: { "x-openscout-agent": agentHeader } } : {}),
            socketPath,
            signal: AbortSignal.timeout(timeoutMs),
          },
        );
        if (envelope && typeof envelope === "object" && typeof envelope.status === "number") {
          return { status: envelope.status, body: envelope.body ?? null };
        }
        return {
          status: 502,
          body: {
            error: "invalid_peer_response",
            detail: `The Scout runtime returned an unreadable computer RPC envelope for host "${host}".`,
          },
        };
      }
      const route = `${COMPUTER_RUNTIME_ROUTE_PREFIX}${path}`;
      const value = await requestJson<unknown>(baseUrl, route, {
        method,
        ...(method === "POST" ? { body: body ?? {} } : {}),
        ...(agentHeader ? { headers: { "x-openscout-agent": agentHeader } } : {}),
        socketPath,
        signal: AbortSignal.timeout(timeoutMs),
      });
      return { status: 200, body: value };
    } catch (error) {
      if (error instanceof ScoutBrokerHttpError) {
        let parsed: unknown = null;
        try { parsed = JSON.parse(error.body); } catch { parsed = null; }
        return { status: error.status, body: parsed };
      }
      if (isTimeoutError(error)) {
        return {
          status: 504,
          body: {
            error: "runtime_timeout",
            retryable: true,
            detail: host
              ? `The Scout runtime did not answer in time for host "${host}" — Scout Computer may still be running. Retry shortly.`
              : "The Scout runtime did not answer in time — Scout Computer may still be running. Retry shortly.",
            next: "Retry the call shortly; do not relaunch Scout Computer.",
          },
        };
      }
      return null;
    }
  };
}

export const requestComputerRuntime: ComputerRuntimeRequest = createComputerRuntimeRequest();

export type ComputerRuntimeAgentBuild = {
  bundlePath?: string;
  binaryMtimeMs?: number;
  pid?: number;
  version?: string;
};

export type ComputerRuntimeCapabilities = {
  leased: boolean;
  methods: ReadonlySet<string>;
  agentBuild?: ComputerRuntimeAgentBuild;
};

export type ComputerRuntimeCapabilitiesResult =
  | { ok: true; capabilities: ComputerRuntimeCapabilities }
  | { ok: false; code: string; detail: string; runtimeReached: boolean; retryable?: boolean; next?: string };

const DEFAULT_NO_HOST_DETAIL = "The Scout runtime did not report a reachable Scout Computer on this host.";

function parseAgentBuild(raw: unknown): ComputerRuntimeAgentBuild | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const build: ComputerRuntimeAgentBuild = {};
  if (typeof obj.bundlePath === "string" && obj.bundlePath.trim()) build.bundlePath = obj.bundlePath.trim();
  if (typeof obj.binaryMtimeMs === "number" && Number.isFinite(obj.binaryMtimeMs) && obj.binaryMtimeMs > 0) build.binaryMtimeMs = obj.binaryMtimeMs;
  if (typeof obj.pid === "number" && Number.isInteger(obj.pid) && obj.pid > 0) build.pid = obj.pid;
  if (typeof obj.version === "string" && obj.version.trim()) build.version = obj.version.trim();
  return Object.keys(build).length > 0 ? build : undefined;
}

export async function readComputerRuntimeCapabilitiesDetailed(
  request: ComputerRuntimeRequest,
): Promise<ComputerRuntimeCapabilitiesResult> {
  const answer = await request("GET", "/capabilities").catch(() => null);
  if (!answer) {
    return { ok: false, code: "host_agent_unavailable", detail: DEFAULT_NO_HOST_DETAIL, runtimeReached: false, retryable: true };
  }
  const body = answer.body && typeof answer.body === "object" && !Array.isArray(answer.body)
    ? answer.body as Record<string, unknown>
    : {};
  const retryable = typeof body.retryable === "boolean" ? body.retryable : undefined;
  const next = typeof body.next === "string" && body.next ? body.next : undefined;
  if (answer.status !== 200) {
    const code = typeof body.error === "string" && body.error ? body.error : `http_${answer.status}`;
    const detail = typeof body.detail === "string" && body.detail ? body.detail : DEFAULT_NO_HOST_DETAIL;
    return { ok: false, code, detail, runtimeReached: false, ...(retryable !== undefined ? { retryable } : {}), ...(next ? { next } : {}) };
  }
  if (body.reachable !== true || !Array.isArray(body.methods)) {
    const code = typeof body.reason === "string" && body.reason ? body.reason : "host_agent_unavailable";
    const detail = typeof body.detail === "string" && body.detail ? body.detail : DEFAULT_NO_HOST_DETAIL;
    return { ok: false, code, detail, runtimeReached: true, ...(retryable !== undefined ? { retryable } : {}), ...(next ? { next } : {}) };
  }
  const agentBuild = parseAgentBuild(body.agentBuild);
  return {
    ok: true,
    capabilities: {
      leased: body.leased === true,
      methods: new Set(body.methods.filter((name): name is string => typeof name === "string")),
      ...(agentBuild ? { agentBuild } : {}),
    },
  };
}

/**
 * What the runtime says the agent can do, or null when this path cannot be
 * used: no runtime, a runtime that predates these routes, or no agent.
 */
export async function readComputerRuntimeCapabilities(request: ComputerRuntimeRequest): Promise<ComputerRuntimeCapabilities | null> {
  const detailed = await readComputerRuntimeCapabilitiesDetailed(request);
  return detailed.ok ? detailed.capabilities : null;
}
