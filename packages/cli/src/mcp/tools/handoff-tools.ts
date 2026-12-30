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
  type WorkHandoffAction,
  type WorkHandoffConflict,
  type WorkHandoffList,
  type WorkHandoffRequest,
  type WorkHandoffResponse,
  type WorkHandoffView,
} from "@openscout/protocol";
import * as z from "zod/v4";

import { SCOUT_APP_ONLY_TOOL_META, SCOUT_HANDOFF_TOOL_META } from "../mcp-apps.ts";

export type HandoffToolDeps = {
  read: (input: { workId: string; actorId: string; query?: string }) => Promise<WorkHandoffView>;
  list: (actorId: string) => Promise<WorkHandoffList>;
  apply: (request: WorkHandoffRequest) => Promise<WorkHandoffResponse>;
  /** This session's agent, the same one `execute` acts as. */
  resolveSender: (currentDirectory: string | undefined) => Promise<string>;
};

/** What `task_handoff` and the card's snapshot return. */
export type HandoffRead = {
  senderId: string;
  /** Set only when the caller named one, so the card and the calls below keep the same identity. */
  currentDirectory?: string;
  /** Work the caller leads or is offered, when no single item was named. */
  work: WorkHandoffList["work"] | null;
  more: boolean;
  handoff: WorkHandoffView | null;
  /** The exact calls the caller may make now. */
  next: string[];
};

const readInputSchema = z.object({
  workId: z.string().trim().min(1).max(256).optional().describe("The work item. Omit it to list the work you lead or are being offered."),
  query: z.string().trim().max(200).optional().describe("Find an agent by name, project or harness."),
  currentDirectory: z.string().optional(),
});

/** The `execute` call for one step, ready to copy. */
function executeCall(action: WorkHandoffAction, args: Record<string, unknown>, currentDirectory?: string): string {
  return `execute(${JSON.stringify({ op: `handoff.${action}`, args, ...(currentDirectory ? { currentDirectory } : {}) })})`;
}

export function handoffNextSteps(view: WorkHandoffView, currentDirectory?: string): string[] {
  const { may } = view.viewer;
  const named = { workId: view.workId, handoffId: view.offer?.id };
  return [
    ...(may.includes("accept") ? [`Take the lead: ${executeCall("accept", named, currentDirectory)}`] : []),
    ...(may.includes("decline") ? [`Turn it down: ${executeCall("decline", { ...named, reason: "<one line>" }, currentDirectory)}`] : []),
    ...(may.includes("withdraw") ? [`Take the offer back: ${executeCall("withdraw", named, currentDirectory)}`] : []),
    ...(may.includes("offer") && view.candidates.length
      ? [`Offer it, once the user has named who: ${executeCall("offer", { workId: view.workId, to: "<agent id>", contextHash: view.contextHash }, currentDirectory)}. `
        + "Optional args: note, and leaveOut with the IDs of items to keep back."]
      : []),
  ];
}

function offerLines(view: WorkHandoffView): string[] {
  const { offer } = view;
  if (!offer) return ["Nobody has offered it."];
  const to = `${offer.to.name} (${offer.to.id})`;
  const why = offer.reason ? ` ${offer.reason}` : "";
  const reached = offer.delivery.state === "sent" ? "Scout accepted the ask for delivery."
    : offer.delivery.state === "failed" ? `The offer did not reach them: ${offer.delivery.reason ?? "no reason given"}.`
    : "The offer has no delivery result yet.";
  const status = {
    pending: `Offered to ${to}, who has not answered. ${reached}`,
    accepted: `${to} accepted it from ${offer.from.name}.`,
    declined: `${to} declined it.${why}`,
    withdrawn: `The offer to ${to} was withdrawn.${why}`,
    lapsed: `The offer to ${to} lapsed. ${offer.lapsedReason ?? ""}`.trim(),
  }[offer.status];
  return [
    `Offer ${offer.id}: ${status}`,
    offer.delivery.state === "sent" ? "What the offer included:" : "What the offer holds:",
    ...offer.items.map((item) => `- ${item.label}: ${item.detail}`),
    ...(offer.left.length ? [`Not sent: ${offer.left.map((item) => item.label).join(", ")}`] : []),
    ...(offer.status === "pending" && offer.checkpointsSince ? [`Checkpoints since the offer, not sent: ${offer.checkpointsSince}`] : []),
  ];
}

/** The whole read as text, so a host without cards loses nothing. */
export function formatHandoffRead(read: HandoffRead): string {
  const { handoff: view } = read;
  if (!view) {
    if (!read.work?.length) return `${read.senderId} leads no open Scout work, and none is on offer to it.`;
    return [
      `Open work for ${read.senderId}. Call task_handoff with one workId.`,
      ...read.work.map((item) => `- ${item.workId}: ${item.title} (${item.role === "recipient" ? `offered to you by ${item.offered?.name ?? "its lead"}`
        : item.offered ? `you lead it, offered to ${item.offered.name}` : "you lead it"})`),
      ...(read.more ? ["More work is not listed."] : []),
    ].join("\n");
  }
  const canOffer = view.viewer.may.includes("offer");
  return [
    `${view.title} (${view.workId}, ${view.state})`,
    (view.lead ? `${view.lead.name} (${view.lead.id}) has the lead.` : "No current lead.") + ` You are ${view.viewer.id ?? "unknown"}.`,
    ...offerLines(view),
    ...(canOffer ? [
      "An offer made now would send:",
      ...view.context.map((item) => `- [${item.id}${item.required ? ", always sent" : ""}] ${item.label}: ${item.detail}`),
      view.candidates.length ? "Who can take it:" : "No other live agent on this runtime can take it.",
      ...view.candidates.map((candidate) => `- ${candidate.id}: ${[candidate.name, candidate.harness, candidate.project, candidate.state].filter(Boolean).join(", ")}`),
      ...(view.moreCandidates ? ["More agents match. Pass query to find one."] : []),
    ] : view.viewer.cannotOffer ? [view.viewer.cannotOffer] : []),
    ...read.next,
  ].join("\n");
}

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
        to: z.string().min(1).max(512).optional().describe("offer: the agent's ID."),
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
