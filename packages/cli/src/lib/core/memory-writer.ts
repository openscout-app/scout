import type { TurnCredentialClaims } from "@openscout/protocol";
import { parseScoutReplyContextFromEnv } from "./reply-context.ts";
import { resolveScoutBrokerUrl } from "./broker/url.ts";

/** MCP and non-terminal CLI calls never derive authority from claims in the environment.
 * Only the local broker can bind a live flight. Don't forward credentials over the network. */
export async function memoryAgentWriter(env: NodeJS.ProcessEnv) {
  const agent = { kind: "agent" } as const;
  if (!env.OPENSCOUT_REPLY_CONTEXT_FILE && !env.OPENSCOUT_REPLY_CONTEXT) return agent;
  try {
    const credential = parseScoutReplyContextFromEnv(env)?.turn?.credential;
    if (typeof credential !== "string" || !credential) return agent;
    const { requestScoutBrokerJson, resolveLocalBrokerSocketPathForBaseUrl } = await import("@openscout/runtime/client");
    const url = resolveScoutBrokerUrl(env);
    const socketPath = resolveLocalBrokerSocketPathForBaseUrl(url, env);
    if (!socketPath) return agent;
    const { live, claims } = await requestScoutBrokerJson<{ live: boolean; claims: TurnCredentialClaims }>(
      url, "/v1/access/turn", {
        method: "POST", body: { credential }, env, socketPath, signal: AbortSignal.timeout(1500),
      },
    );
    if (live === true && claims.agentId && claims.flightId) {
      return { kind: "flight" as const, agentId: claims.agentId, flightId: claims.flightId };
    }
  } catch {
    // Offline or expired turns retain agent restrictions, without an unverified reference.
  }
  return agent;
}
