import type { AgentDefinition, ScoutDispatchUnavailableTarget, VercelBoardAgentRoute } from "@openscout/protocol";

/** What the runtime knows about agents, as the Board adapter needs it. */
export interface VercelBoardAgentRouteDeps {
  /** The agent card with this exact ID. */
  agent(agentId: string): AgentDefinition | undefined;
  /** Resolve a name the way `scout ask --to <name>` does. */
  resolveLabel(label: string):
    | { kind: "resolved"; agent: AgentDefinition }
    | { kind: "ambiguous"; candidates: AgentDefinition[]; detail?: string }
    | { kind: "resolved_session" | "unknown" | "unparseable"; detail?: string };
  /** Why the runtime cannot route to a known agent now, or null when it can (it receives or it can be started). */
  unavailable(agent: AgentDefinition): ScoutDispatchUnavailableTarget | null;
}

/**
 * Whether the runtime can route a Board dispatch to an agent ID now, and the
 * canonical ID it routes to. A dispatch targets an agent card by exact ID, so
 * a short name (a bare session name, a handle) is resolved here to its card.
 */
export function vercelBoardAgentRoute(agentId: string, deps: VercelBoardAgentRouteDeps): VercelBoardAgentRoute {
  const name = agentId.trim();
  let agent = deps.agent(name);
  if (!agent) {
    const resolved = deps.resolveLabel(name);
    if (resolved.kind === "ambiguous") {
      const candidates = resolved.candidates.map(candidate => candidate.id);
      return { agentId: name, state: "ambiguous", candidates, detail: resolved.detail ?? `${name} matches ${candidates.length} agents: ${candidates.join(", ")}. Name one of them.` };
    }
    if (resolved.kind !== "resolved") {
      return { agentId: name, state: "unknown", detail: `no Scout agent card is named ${name}${resolved.detail ? ` (${resolved.detail})` : ""}` };
    }
    agent = resolved.agent;
  }
  const issue = deps.unavailable(agent);
  return issue
    ? { agentId: agent.id, state: "unroutable", detail: issue.detail.replace(/\s+/g, " ").trim() }
    : { agentId: agent.id, state: "routable" };
}
