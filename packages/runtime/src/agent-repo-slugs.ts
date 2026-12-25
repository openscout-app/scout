import { basename } from "node:path";
import type { RuntimeRegistrySnapshot } from "./registry.js";

type RepoSlugSnapshot = Pick<RuntimeRegistrySnapshot, "endpoints" | "agents">;

/**
 * Resolves an agent to its repository name: the first of its endpoints with a
 * project root or cwd, else the agent's workspace qualifier. The endpoint
 * index is built once, on the first lookup, so resolving every work item,
 * flight and conversation scans the endpoints one time, not once per record.
 */
export function createAgentRepoSlugResolver(
  snapshot: Partial<RepoSlugSnapshot>,
): (agentId: string | null | undefined) => string | null {
  let slugByAgentId: Map<string, string> | null = null;
  const index = (): Map<string, string> => {
    const slugs = new Map<string, string>();
    for (const endpoint of Object.values(snapshot.endpoints ?? {})) {
      if (slugs.has(endpoint.agentId)) continue;
      const root = endpoint.projectRoot || endpoint.cwd;
      if (typeof root === "string" && root.trim()) slugs.set(endpoint.agentId, basename(root.trim()));
    }
    return slugs;
  };
  return (agentId) => {
    if (!agentId) return null;
    slugByAgentId ??= index();
    return slugByAgentId.get(agentId) ?? (snapshot.agents?.[agentId]?.workspaceQualifier?.trim() || null);
  };
}
