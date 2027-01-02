import { isAbsolute } from "node:path";
import { z } from "zod";
import type { RuntimeHttpRequestLike, RuntimeHttpResponseLike } from "./portable-types.js";
import { json, readRequestBody } from "./broker-http-helpers.js";
import type { WorktreeRetirementService } from "./agent-workspace-retirement.js";
import type { WorktreeInventoryService } from "./worktree-inventory.js";

const sweepSchema = z.object({
  dryRun: z.boolean().optional(),
  projectRoots: z.array(z.string().min(1).max(4096)).max(64).optional(),
}).strict();

const absolutePath = z.string().max(4096).refine((path) => isAbsolute(path) && !path.includes("\0"));
const projectsSchema = z.array(absolutePath).max(64);
const retireSchema = z.object({
  paths: z.array(absolutePath).min(1).max(256),
  dryRun: z.boolean().optional(),
}).strict();

export type WorktreeRetirementHttpDeps = { service?: WorktreeRetirementService; inventory?: WorktreeInventoryService };

/**
 * The sweep of worktrees Scout made: `GET /v1/worktrees/retirement` (settings
 * and the last sweep) and `POST /v1/worktrees/retirement/sweep` (run one now,
 * or a dry run).
 *
 * Every linked worktree: `GET /v1/worktrees` (`project=<folder>`, repeatable,
 * adds a repository the runtime does not know) and `POST /v1/worktrees/retire`
 * (remove exact folders, or a dry run).
 *
 * Local callers only: these read and remove folders on this host.
 */
export async function handleWorktreeRetirementRoute(
  request: RuntimeHttpRequestLike,
  response: RuntimeHttpResponseLike,
  url: URL,
  deps: WorktreeRetirementHttpDeps,
): Promise<boolean> {
  const method = request.method ?? "GET";
  const status = method === "GET" && url.pathname === "/v1/worktrees/retirement";
  const sweep = method === "POST" && url.pathname === "/v1/worktrees/retirement/sweep";
  const list = method === "GET" && url.pathname === "/v1/worktrees";
  const retire = method === "POST" && url.pathname === "/v1/worktrees/retire";
  if (!status && !sweep && !list && !retire) return false;
  const transport = request.transportContext;
  if (!transport || transport.transport === "remote" || transport.peer || transport.guest || transport.scoped || (method === "POST" && request.headers.origin)) {
    json(response, 403, { error: "worktree_retirement_forbidden" });
    return true;
  }
  const { service, inventory } = deps;
  if (list || retire ? !inventory : !service) {
    json(response, 503, { error: "worktree_retirement_unavailable" });
    return true;
  }
  if (status) {
    json(response, 200, service!.status());
    return true;
  }
  const invalid = (): true => {
    json(response, 400, { error: "invalid_worktree_retirement_request" });
    return true;
  };
  try {
    if (list) {
      const projects = projectsSchema.safeParse(url.searchParams.getAll("project"));
      if (!projects.success) return invalid();
      json(response, 200, await inventory!.list(projects.data));
      return true;
    }
    const body = await readRequestBody(request, { maxBytes: retire ? 2 * 1024 * 1024 : 65_536, requireJsonContentType: true }).catch(() => null);
    if (retire) {
      const parsed = retireSchema.safeParse(body);
      if (!parsed.success) return invalid();
      json(response, 200, await inventory!.retire(parsed.data));
      return true;
    }
    const parsed = sweepSchema.safeParse(body);
    if (!parsed.success) return invalid();
    json(response, 200, await service!.sweep({ trigger: "manual", dryRun: parsed.data.dryRun, projectRoots: parsed.data.projectRoots }));
  } catch (error) {
    json(response, 500, { error: "worktree_retirement_failed", detail: error instanceof Error ? error.message : String(error) });
  }
  return true;
}
