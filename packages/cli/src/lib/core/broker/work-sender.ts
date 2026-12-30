import {
  isLoopbackProofOrigin, requestScoutBrokerJson, resolveBrokerSocketPathForBaseUrl, ScoutBrokerHttpError,
} from "@openscout/runtime/client";
import { callerHarnessClaims } from "../../session-env.ts";
import { parseScoutReplyContextFromEnv } from "../reply-context.ts";
import { scoutBrokerPaths } from "./paths.ts";
import { isOperatorSenderId, resolveHerdrAgentName } from "./sender.ts";

export type WorkLeaseHint = { workId: string; leaseGeneration?: number };

/** Supply the active work actor to the normal sender resolver before it
 * infers one from the folder. Never cache it across shared MCP calls. */
export async function workSenderHint(
  baseUrl: string, env: NodeJS.ProcessEnv, explicit?: string | null, lease?: WorkLeaseHint,
): Promise<string | undefined> {
  const named = explicit?.trim() || parseScoutReplyContextFromEnv(env)?.toAgentId?.trim();
  if (named) return named;
  if (env.OPENSCOUT_AGENT?.trim() || resolveHerdrAgentName(env)) return;
  const { claims, explicitSessionId } = callerHarnessClaims(env);
  const caller = claims.length === 1 ? claims[0] : undefined;
  if (!caller?.sessionId || (explicitSessionId && explicitSessionId !== caller.sessionId)) return;
  const origin = URL.canParse(baseUrl) ? new URL(baseUrl) : null;
  if (!origin || !isLoopbackProofOrigin(origin) || origin.pathname !== "/" || origin.search || origin.hash) return;

  const query = new URLSearchParams({ harness: caller.harness, sessionId: caller.sessionId });
  if (lease?.leaseGeneration !== undefined) {
    query.set("workId", lease.workId);
    query.set("leaseGeneration", String(lease.leaseGeneration));
  }
  try {
    const { actorId } = await requestScoutBrokerJson<{ actorId: string | null }>(baseUrl,
      scoutBrokerPaths.v1.workSessionActor + "?" + query, {
        socketPath: resolveBrokerSocketPathForBaseUrl(baseUrl), signal: AbortSignal.timeout(5_000),
      });
    if (actorId && !isOperatorSenderId(actorId)) return actorId;
  } catch (error) {
    // A runtime predating this lookup still uses its ordinary sender defaults.
    if (error instanceof ScoutBrokerHttpError && [404, 405, 501].includes(error.status)) return;
    if (error instanceof ScoutBrokerHttpError && error.status === 409) {
      throw new Error("Several agents match this session. Specify the work sender explicitly.");
    }
    // Keep the native session id in the request URL out of tool errors.
    throw new Error("Scout could not confirm the sender for this work.", { cause: error });
  }
}
