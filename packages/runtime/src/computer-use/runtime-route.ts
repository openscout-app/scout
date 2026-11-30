import { requestScoutBrokerJson, ScoutBrokerHttpError } from "../broker-api.js";
import { resolveBrokerControlUrl } from "../local-config.js";

// The client's side of /v1/host-agent/computer/*: one request to the runtime
// on this machine. The runtime holds the connection to the Scout Computer
// agent and each lease's secret; nothing here ever sees a secret.

export type ComputerRuntimeAnswer = { status: number; body: unknown };

/**
 * `path` is the part after /v1/host-agent/computer, such as "/click". Resolves
 * to null when the runtime gave no HTTP answer (not running, not reachable,
 * timed out). Never throws.
 */
export type ComputerRuntimeRequest = (
  method: "GET" | "POST",
  path: string,
  body?: unknown,
) => Promise<ComputerRuntimeAnswer | null>;

export const COMPUTER_RUNTIME_ROUTE_PREFIX = "/v1/host-agent/computer";

export const requestComputerRuntime: ComputerRuntimeRequest = async (method, path, body) => {
  const route = `${COMPUTER_RUNTIME_ROUTE_PREFIX}${path}`;
  try {
    const baseUrl = process.env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl();
    const value = await requestScoutBrokerJson<unknown>(baseUrl, route, {
      method,
      ...(method === "POST" ? { body: body ?? {} } : {}),
      socketPath: process.env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || undefined,
      signal: AbortSignal.timeout(method === "GET" ? 5_000 : 40_000),
    });
    return { status: 200, body: value };
  } catch (error) {
    if (!(error instanceof ScoutBrokerHttpError)) return null;
    let parsed: unknown = null;
    try { parsed = JSON.parse(error.body); } catch { parsed = null; }
    return { status: error.status, body: parsed };
  }
};

export type ComputerRuntimeCapabilities = { leased: boolean; methods: ReadonlySet<string> };

/**
 * What the runtime says the agent can do, or null when this path cannot be
 * used: no runtime, a runtime that predates these routes, or no agent.
 */
export async function readComputerRuntimeCapabilities(request: ComputerRuntimeRequest): Promise<ComputerRuntimeCapabilities | null> {
  const answer = await request("GET", "/capabilities").catch(() => null);
  if (!answer || answer.status !== 200 || !answer.body || typeof answer.body !== "object") return null;
  const body = answer.body as { reachable?: unknown; leased?: unknown; methods?: unknown };
  if (body.reachable !== true || !Array.isArray(body.methods)) return null;
  return { leased: body.leased === true, methods: new Set(body.methods.filter((name): name is string => typeof name === "string")) };
}
