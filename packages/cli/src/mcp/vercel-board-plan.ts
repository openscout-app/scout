import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import type { VercelBoardDispatcherStatus, VercelBoardDispatchRunResponse, VercelBoardPlanRequest, VercelBoardPlanResponse } from "@openscout/protocol";

export type VercelBoardPlanToolDeps = {
  plan: (request: VercelBoardPlanRequest) => Promise<VercelBoardPlanResponse>;
  resolveSender: (senderId: string | undefined, currentDirectory: string | undefined) => Promise<string>;
  /** The web view of the plan's swarm, keyed by planningTaskId. Absent when no web origin is known. */
  resolveSwarmUrl?: (planningTaskId: string) => string | null;
};

function createTextContent(value: unknown): [{ type: "text"; text: string }] {
  return [{ type: "text", text: JSON.stringify(value, null, 2) }];
}

const lineageSchema = z.object({
  originSession: z.string().optional().describe("Copyable sess.<token>@<host> or sess.<token> of the launching session."),
  originConversationId: z.string().optional().describe("Native harness conversation or thread ID."),
  originHarness: z.string().optional().describe("Harness that originated the plan (for example antigravity, codex, claude)."),
  originHost: z.string().optional().describe("Host or mesh node label where the plan originated."),
  originWorkspace: z.string().optional().describe("Workspace or repository path where the plan originated."),
  parentPlanId: z.string().optional().describe("Parent plan or envelope ID when spawned from another swarm or wave."),
  operator: z.string().optional().describe("Operator handle or ID behind the plan."),
});

/** The Board planning tool. It writes planned tasks to a connected Board; ordinary tasks between agents stay in Scout. */
export function registerVercelBoardPlanTool(server: McpServer, deps: VercelBoardPlanToolDeps): void {
  server.registerTool(
    "vercel_board_plan",
    {
      title: "Plan Work on a Vercel Board",
      description:
        "Submit planned tasks as the operator to a connected Vercel Board, with needs between them. This is the only way Scout puts work on a Board; use it for planned work only, never for ordinary tasks between agents (use ask for those). "
        + "OUTWARD-FACING: each task is posted on the team's board as the operator, and Board's own sync can carry it to Slack or GitHub. "
        + "A planned task is open to any worker under the operator's principal from the moment it is written, unless `for` keeps it for one role (scout, builder or reviewer by default). "
        + "The agent swarm is on unless the operator turned it off: in a channel with no dispatch policy of its own, Scout's runtime starts each planned task for a free agent once its needs complete (a role-kept task for an agent that declared the role, an open task for any free agent). Off, a planned task waits for the channel's policy or the operator's claim. The response says which (swarm). "
        + "Name a lead (a Scout agent ID or a concrete session address sess.<token>@<host>) to be told when the plan's tasks complete, fail, or wait on the operator. A session address targets that exact conversation and never spawns a fresh one. The lead coordinates; the operator answers the decisions. "
        + "Pass optional factual lineage (originSession, originConversationId, originHarness, originHost, originWorkspace, parentPlanId, operator) to record where the plan came from without creating a runtime dependency. "
        + "The tool creates Board tasks only. They show in the channel's Scout room (conversationId); none becomes a Scout work item unless the operator promotes it. "
        + "Pass the Scout task you are planning for as planningTaskId (it is written on each task as a label) and a stable requestId: the same requestId returns the original task IDs with the latest known states. The receipt gives the stored planId, current lead (if assigned) and lineage. "
        + "The response's links.swarm (also swarmUrl) is the live swarm board view for the plan; share it with the user as 'Follow the swarm'.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        senderId: z.string().optional(),
        connectionId: z.string().describe("The board connection, as scout integration status vercel-board names it."),
        channel: z.string().describe("A followed Board channel, for example scout/work."),
        planningTaskId: z.string().describe("The Scout task or work item this plan serves."),
        requestId: z.string().describe("Idempotency key for the whole plan."),
        lead: z.string().optional().describe("A Scout agent ID or session address (sess.<token>@<host>) to tell when this plan's tasks complete, fail, or wait on the operator."),
        lineage: lineageSchema.optional().describe("Factual provenance of where this plan originated. Descriptive history, not a runtime dependency."),
        tasks: z.array(z.object({
          key: z.string().optional().describe("A name for this task inside the plan, so later tasks can need it."),
          text: z.string().describe("The task as the board shows it. First line is the title."),
          labels: z.record(z.string(), z.string()).optional(),
          needs: z.array(z.union([z.string(), z.object({ key: z.string() })])).optional().describe("Board task IDs, or { key } of an earlier task in this plan."),
          for: z.string().optional().describe("A role from the connection's role list, such as reviewer. Only that role may claim the task."),
        })).min(1).max(50),
      }),
      outputSchema: z.object({
        senderId: z.string(),
        connectionId: z.string(),
        channel: z.string(),
        conversationId: z.string(),
        planId: z.string().optional(),
        tasks: z.array(z.object({ taskId: z.string(), key: z.string().optional(), state: z.string() })),
        swarm: z.boolean(),
        lead: z.string().optional(),
        lineage: lineageSchema.optional(),
        swarmUrl: z.string().nullable().optional(),
        links: z.object({ swarm: z.string().nullable() }).optional(),
      }),
      annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false, openWorldHint: true },
    },
    async ({ currentDirectory, senderId, connectionId, channel, planningTaskId, requestId, lead, lineage, tasks }) => {
      const resolvedSenderId = await deps.resolveSender(senderId, currentDirectory);
      const result = await deps.plan({
        connectionId,
        channel,
        planningTaskId,
        requestId,
        actorId: resolvedSenderId,
        tasks,
        ...(lead ? { lead } : {}),
        ...(lineage ? { lineage } : {}),
      });
      const swarmUrl = deps.resolveSwarmUrl?.(result.planId ?? planningTaskId) ?? null;
      const structuredContent = { senderId: resolvedSenderId, ...result, ...(swarmUrl ? { swarmUrl, links: { swarm: swarmUrl } } : {}) };
      const content = createTextContent(structuredContent);
      return { content: swarmUrl ? [...content, { type: "text" as const, text: `Follow the swarm: ${swarmUrl}` }] : content, structuredContent };
    },
  );
}

export type VercelBoardDispatcherToolDeps = {
  status: (connectionId: string) => Promise<VercelBoardDispatcherStatus>;
  explain: (connectionId: string, taskId: string) => Promise<VercelBoardDispatchRunResponse>;
};

/**
 * The dispatcher, read-only. An agent may see why a task was or was not
 * claimed; it never changes the policy. The settings decide which board text
 * starts an agent, so only the operator sets them, through the CLI or the API.
 */
export function registerVercelBoardDispatcherTool(server: McpServer, deps: VercelBoardDispatcherToolDeps): void {
  server.registerTool(
    "vercel_board_dispatcher",
    {
      title: "Read the Vercel Board Dispatcher",
      description:
        "Read how Scout's runtime claims ready tasks on a connected Vercel Board: each channel's dispatch policy and its steps, guards an operator relaxed or removed, "
        + "recent decisions, and each held claim's lease and next renewal. Pass taskId to see why one task would or would not be claimed now; that runs the policy without claiming. "
        + "Read-only: the operator changes dispatch settings with scout integration dispatcher vercel-board.",
      inputSchema: z.object({
        connectionId: z.string().describe("The board connection, as scout integration status vercel-board names it."),
        taskId: z.string().optional().describe("A Board task to explain."),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ connectionId, taskId }) => {
      const structuredContent = taskId ? await deps.explain(connectionId, taskId) : await deps.status(connectionId);
      return { content: createTextContent(structuredContent), structuredContent: structuredContent as unknown as Record<string, unknown> };
    },
  );
}
