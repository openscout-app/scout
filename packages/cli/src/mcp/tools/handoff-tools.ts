/**
 * Handing a work item to another agent.
 *
 * `task_handoff` reads and opens the card. Changes go through `execute`
 * (`handoff.offer`, `accept`, `decline`, `withdraw`), which every profile has.
 * The card's own two tools refresh it and carry its buttons. They act as this
 * session's agent, and they cannot accept: the recipient does that for itself.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  WORK_HANDOFF_LIMITS,
  type WorkHandoffConflict,
  type WorkHandoffList,
  type WorkHandoffRequest,
  type WorkHandoffResponse,
  type WorkHandoffView,
} from "@openscout/protocol";
import * as z from "zod/v4";

import type { HandoffRead } from "../handoff-text.ts";
import { deferred } from "../lazy.ts";
import { SCOUT_APP_ONLY_TOOL_META, SCOUT_HANDOFF_TOOL_META } from "../mcp-apps.ts";

export type HandoffToolDeps = {
  read: (input: { workId: string; actorId: string; query?: string }) => Promise<WorkHandoffView>;
  list: (actorId: string) => Promise<WorkHandoffList>;
  apply: (request: WorkHandoffRequest) => Promise<WorkHandoffResponse>;
  /** This session's agent, the same one `execute` acts as. */
  resolveSender: (currentDirectory: string | undefined) => Promise<string>;
};

const handoffText = deferred(() => import("../handoff-text.ts"));

const readInputSchema = z.object({
  workId: z.string().trim().min(1).max(256).optional().describe("The work item. Omit it to list the work you lead or are being offered."),
  query: z.string().trim().max(200).optional().describe("Find a local agent or live session by name, ID, session address, project or harness."),
  currentDirectory: z.string().optional(),
});

export async function readHandoffForTool(deps: HandoffToolDeps, input: z.infer<typeof readInputSchema>): Promise<HandoffRead> {
  const { currentDirectory, query } = input;
  const senderId = await deps.resolveSender(currentDirectory);
  const base = { senderId, ...(currentDirectory ? { currentDirectory } : {}) };
  let { workId } = input;
  if (!workId) {
    const { work, more } = await deps.list(senderId);
    // One item needs no list.
    if (work.length !== 1 || more) return { ...base, work, more, handoff: null, next: [] };
    workId = work[0]!.workId;
  }
  const handoff = await deps.read({ workId, actorId: senderId, ...(query ? { query } : {}) });
  const { handoffNextSteps } = await handoffText();
  return { ...base, work: null, more: false, handoff, next: handoffNextSteps(handoff, currentDirectory) };
}

const conflictOf = (error: unknown): WorkHandoffConflict | undefined =>
  error instanceof Error ? (error as Error & { conflict?: WorkHandoffConflict }).conflict : undefined;

export function registerHandoffTools(server: McpServer, deps: HandoffToolDeps): void {
  const readOnly = { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false } as const;

  server.registerTool(
    "task_handoff",
    {
      title: "Hand Over a Scout Task",
      description:
        "Show who leads a Scout work item, any offer to hand it over, what would be sent, and which agents can take it. "
        + "MCP Apps hosts show a card where the user picks an agent and offers the work. Without workId, lists the work you lead or are being offered. "
        + "Read-only: it sends nothing. To act without the card, use the `next` calls it returns (execute handoff.offer, accept, decline or withdraw). "
        + "The lead changes only when the other agent accepts.",
      inputSchema: readInputSchema,
      annotations: readOnly,
      _meta: SCOUT_HANDOFF_TOOL_META,
    },
    async (input) => {
      const { formatHandoffRead } = await handoffText();
      const structuredContent = await readHandoffForTool(deps, input);
      return { content: [{ type: "text" as const, text: formatHandoffRead(structuredContent) }], structuredContent };
    },
  );

  server.registerTool(
    "scout_handoff_snapshot",
    {
      title: "Scout Handoff Snapshot (App)",
      description: "App-only read of one handoff for Scout MCP Apps. Sends nothing.",
      inputSchema: readInputSchema,
      annotations: readOnly,
      _meta: SCOUT_APP_ONLY_TOOL_META,
    },
    async (input) => ({
      content: [{ type: "text" as const, text: "Handoff read." }],
      structuredContent: await readHandoffForTool(deps, input),
    }),
  );

  server.registerTool(
    "scout_handoff_act",
    {
      title: "Offer or Take Back a Handoff (App)",
      description: "App-only. Offers a Scout work item this session leads to one agent, or takes that offer back. The recipient accepts for itself.",
      // One flat object: MCP requires an object schema at the top.
      inputSchema: z.object({
        action: z.enum(["offer", "withdraw"]),
        workId: z.string().min(1).max(256),
        handoffId: z.string().min(1).max(256).optional().describe("withdraw: the offer to take back."),
        to: z.string().min(1).max(512).optional().describe("offer: the recipient’s agent or session actor ID."),
        leaveOut: z.array(z.string().min(1).max(256)).max(20).optional(),
        note: z.string().max(WORK_HANDOFF_LIMITS.noteCharacters).optional(),
        contextHash: z.string().min(1).max(128).optional().describe("offer: what the user saw. Work that changed since refuses the offer."),
        requestId: z.string().min(1).max(200).optional().describe("offer: the same for every retry of one click."),
        currentDirectory: z.string().optional(),
      }),
      annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false, openWorldHint: false },
      _meta: SCOUT_APP_ONLY_TOOL_META,
    },
    async ({ currentDirectory, ...request }) => {
      if (request.action === "offer" && !(request.contextHash && request.requestId)) {
        throw new Error("An offer from the card needs contextHash and requestId, so nothing goes out unseen or twice.");
      }
      const actorId = await deps.resolveSender(currentDirectory);
      const { handoffNextSteps } = await handoffText();
      const read = (handoff: WorkHandoffView): HandoffRead => ({
        senderId: actorId, ...(currentDirectory ? { currentDirectory } : {}), work: null, more: false, handoff, next: handoffNextSteps(handoff, currentDirectory),
      });
      try {
        const { view, handoffId } = await deps.apply({ ...request, actorId });
        return { content: [{ type: "text" as const, text: `Handoff ${handoffId}: ${view.offer?.status ?? "none"}.` }], structuredContent: read(view) };
      } catch (error) {
        const conflict = conflictOf(error);
        if (!conflict) throw error;
        // Show what stands now next to the reason, so the card never keeps an old state.
        const now = await deps.read({ workId: request.workId, actorId }).catch(() => null);
        return {
          isError: true,
          content: [{ type: "text" as const, text: conflict.error }],
          structuredContent: { conflict: conflict.code, ...(now ? read(now) : {}) },
        };
      }
    },
  );
}
