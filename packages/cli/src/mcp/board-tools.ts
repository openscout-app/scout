/**
 * Scout's own board over MCP: `scout_board_read` reads a board, and
 * `scout_task_claim`, `scout_task_renew` and `scout_task_release` hold a card
 * (a work item) under a lease. Both go to the runtime (`/v1/boards`, `/v1/work/claim`).
 * Nothing here reads an external board.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { SCOUT_BOARD_TOOL_META } from "./mcp-apps.ts";
import {
  DEFAULT_BOARD_ID,
  WORK_CLAIM_MAX_LEASE_MS,
  WORK_CLAIM_MIN_LEASE_MS,
  type BoardListResponse,
  type BoardRead,
  type BoardReadQuery,
  type WorkClaimAction,
  type WorkClaimConflict,
  type WorkClaimRequest,
  type WorkClaimResponse,
} from "@openscout/protocol";

export type BoardToolDeps = {
  readBoard: (boardId: string, query: BoardReadQuery) => Promise<BoardRead & BoardListResponse>;
  claim: (request: WorkClaimRequest) => Promise<WorkClaimResponse>;
  resolveSender: (senderId: string | undefined, currentDirectory: string | undefined) => Promise<string>;
  /** The caller's session, recorded on a claim so work can route back to it. */
  sessionAddress?: () => string | undefined;
  /** The web view of one work item. Absent or null when no web origin is known. */
  resolveWorkUrl?: (workId: string) => string | null;
};

/** A refused claim, as the claim client throws it. */
type ClaimConflictError = Error & { conflict?: WorkClaimConflict };

function createTextContent(value: unknown): [{ type: "text"; text: string }] {
  return [{ type: "text", text: JSON.stringify(value, null, 2) }];
}

const claimSchema = z.object({
  claimantId: z.string(),
  sessionAddress: z.string().optional(),
  leaseGeneration: z.number(),
  claimedAt: z.number(),
  renewedAt: z.number(),
  leaseExpiresAt: z.number(),
});

const cardSchema = z.object({
  workId: z.string(),
  column: z.string(),
  revision: z.number(),
  reviewPending: z.boolean(),
  next: z.array(z.string()),
  title: z.string(),
  summary: z.string().nullable(),
  state: z.string(),
  acceptanceState: z.string(),
  priority: z.string().nullable(),
  ownerId: z.string().nullable(),
  ownerName: z.string().nullable(),
  ownerHarness: z.string().nullable().optional(),
  nextMoveOwnerId: z.string().nullable(),
  nextMoveOwnerName: z.string().nullable(),
  conversationId: z.string().nullable(),
  parentId: z.string().nullable(),
  parentTitle: z.string().nullable(),
  createdAt: z.number(),
  updatedAt: z.number(),
  lastMeaningfulAt: z.number(),
  lastMeaningfulSummary: z.string().nullable(),
  source: z.object({ adapterId: z.string(), instanceId: z.string(), workItemId: z.string(), url: z.string().nullable() }).nullable(),
  activeFlight: z.object({
    id: z.string(), state: z.string(), harness: z.string().nullable(), sessionId: z.string().nullable(), startedAt: z.number().nullable(),
  }).nullable(),
  claim: z.object({
    claimantId: z.string(),
    claimantName: z.string().nullable(),
    claimantHarness: z.string().nullable().optional(),
    leaseGeneration: z.number(),
    leaseExpiresAt: z.number(),
    status: z.enum(["active", "expired"]),
  }).nullable(),
  url: z.string().nullable().describe("The work item in Scout's web view."),
});

export const boardReadOutputSchema = z.object({
  boards: z.array(z.object({ id: z.string(), name: z.string(), version: z.number(), isDefault: z.boolean() })),
  board: z.object({ id: z.string(), name: z.string(), version: z.number(), hash: z.string(), description: z.string().nullable() }),
  columns: z.array(z.object({ id: z.string(), name: z.string(), state: z.string(), purpose: z.string().nullable() })),
  transitions: z.array(z.object({ from: z.string(), to: z.string(), name: z.string().nullable() })),
  cards: z.array(cardSchema),
  page: z.object({
    totalCount: z.number(),
    columnCounts: z.record(z.string(), z.number()),
    nextByColumn: z.record(z.string(), z.string()),
  }).optional(),
});

export const boardReadInputSchema = z.object({
  boardId: z.string().optional().describe("A board id from `boards`. Defaults to the default board."),
  perColumn: z.number().int().positive().optional().describe("Cards to return for each column. Turns on paging: `page.nextByColumn` then holds a cursor for each column with more."),
  column: z.string().optional().describe("Read one column only. Pass it with `cursor` to read that column's next page."),
  cursor: z.string().optional().describe("A cursor from `page.nextByColumn`."),
  closedSince: z.number().optional().describe("Leave out closed items last updated before this time, in milliseconds. Defaults to seven days ago."),
  limit: z.number().int().positive().optional().describe("Most cards to return when not paging. Defaults to 100."),
});

/** The read both `scout_board_read` and the board page's snapshot return. */
export async function readBoardForTool(
  deps: Pick<BoardToolDeps, "readBoard" | "resolveWorkUrl">,
  input: z.infer<typeof boardReadInputSchema>,
): Promise<z.infer<typeof boardReadOutputSchema>> {
  const { boardId, ...query } = input;
  const read = await deps.readBoard(boardId?.trim() || DEFAULT_BOARD_ID, query);
  return {
    boards: read.boards,
    board: read.board,
    columns: read.columns,
    transitions: read.transitions,
    cards: read.cards.map(card => ({ ...card, url: deps.resolveWorkUrl?.(card.workId) ?? null })),
    ...(read.page ? { page: read.page } : {}),
  };
}

export function registerBoardTools(server: McpServer, deps: BoardToolDeps): void {
  server.registerTool(
    "scout_board_read",
    {
      title: "Read the Scout Board",
      description:
        "Read Scout's board: one work lifecycle as columns, with the work items in each column as cards. "
        + "Each card carries its title, owner, who moves next, the columns it can move to (`next`), its active flight, "
        + "and `claim`: who holds the item's lease, until when, and whether the lease has run out. "
        + "`boards` lists every board; pass one of its ids as boardId to read another. "
        + "To take, renew or give back a card, use scout_task_claim, scout_task_renew and scout_task_release. "
        + "Moving a card is a separate work tool. Read-only.",
      inputSchema: boardReadInputSchema,
      outputSchema: boardReadOutputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
      _meta: SCOUT_BOARD_TOOL_META,
    },
    async (input) => {
      const structuredContent = await readBoardForTool(deps, input);
      return { content: createTextContent(structuredContent), structuredContent };
    },
  );

  const claimOutputSchema = z.object({
    senderId: z.string(),
    workId: z.string(),
    action: z.enum(["claim", "renew", "release"]),
    claim: claimSchema.nullable().describe("The claim after the call. null after a release."),
    ownerId: z.string().nullable(),
    renewed: z.boolean(),
  });
  const callerFields = { currentDirectory: z.string().optional(), senderId: z.string().optional() };
  const workIdField = z.string().describe("A card's `workId` from scout_board_read.");
  const leaseMsField = z.number().int().min(WORK_CLAIM_MIN_LEASE_MS).max(WORK_CLAIM_MAX_LEASE_MS).optional()
    .describe("Lease length in milliseconds. Defaults to 15 minutes.");
  const leaseGenerationField = z.number().int().optional()
    .describe("The `leaseGeneration` your claim returned. A card's `claim.leaseGeneration` has it too.");
  const conflictNote = "When someone else holds an active lease, or the generation is old, the call fails and returns a `code`, the holder, `retryAfterMs` and a hint.";
  const writeAnnotations = { readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: false } as const;

  /** Claim, renew and release share one route; only the request differs. */
  const runClaim = async (
    action: WorkClaimAction,
    input: { currentDirectory?: string; senderId?: string; workId: string; leaseMs?: number; leaseGeneration?: number; expectedOwnerId?: string | null },
  ) => {
    const { currentDirectory, senderId, workId, leaseMs, leaseGeneration, expectedOwnerId } = input;
    const resolvedSenderId = await deps.resolveSender(senderId, currentDirectory);
    const sessionAddress = action === "release" ? undefined : deps.sessionAddress?.();
    try {
      const result = await deps.claim({
        workId,
        actorId: resolvedSenderId,
        action,
        ...(leaseMs !== undefined ? { leaseMs } : {}),
        ...(leaseGeneration !== undefined ? { leaseGeneration } : {}),
        ...(expectedOwnerId !== undefined ? { expectedOwnerId } : {}),
        ...(sessionAddress ? { sessionAddress } : {}),
      });
      const structuredContent = {
        senderId: resolvedSenderId,
        workId: result.workId,
        action: result.action,
        claim: result.claim,
        ownerId: result.ownerId ?? null,
        renewed: result.renewed === true,
      };
      return { content: createTextContent(structuredContent), structuredContent };
    } catch (error) {
      const conflict = (error as ClaimConflictError | null)?.conflict;
      if (!conflict || typeof conflict.code !== "string" || !conflict.code.startsWith("work_claim_")) throw error;
      // Text only: a client that has listed the tools checks structured
      // content against the success schema, and rejects a conflict there.
      return { content: createTextContent({ senderId: resolvedSenderId, ...conflict }), isError: true };
    }
  };

  server.registerTool(
    "scout_task_claim",
    {
      title: "Claim a Scout Task",
      description:
        "Take a task (a card on Scout's board) under a lease. One actor holds a task at a time, and the holder becomes its owner. "
        + "Returns `leaseGeneration`: pass it to scout_task_renew and scout_task_release. "
        + "Renew before `leaseExpiresAt`; an expired lease frees the task for the next claim. "
        + conflictNote,
      inputSchema: z.object({
        ...callerFields,
        workId: workIdField,
        leaseMs: leaseMsField,
        expectedOwnerId: z.string().nullable().optional()
          .describe("Claim only if the task's owner is this actor. null means the task must have no owner."),
      }),
      outputSchema: claimOutputSchema,
      annotations: writeAnnotations,
    },
    async input => runClaim("claim", input),
  );

  server.registerTool(
    "scout_task_renew",
    {
      title: "Renew a Scout Task Claim",
      description:
        "Extend your lease on a task you hold, from now. Call it while you are still working and before `leaseExpiresAt`. "
        + conflictNote,
      inputSchema: z.object({ ...callerFields, workId: workIdField, leaseGeneration: leaseGenerationField, leaseMs: leaseMsField }),
      outputSchema: claimOutputSchema,
      annotations: writeAnnotations,
    },
    async input => runClaim("renew", input),
  );

  server.registerTool(
    "scout_task_release",
    {
      title: "Release a Scout Task",
      description:
        "Give a task back when you stop working on it without finishing it. The claim ends and the next claim can take the task. "
        + "Anyone may release a task whose lease has run out. "
        + conflictNote,
      inputSchema: z.object({ ...callerFields, workId: workIdField, leaseGeneration: leaseGenerationField }),
      outputSchema: claimOutputSchema,
      annotations: writeAnnotations,
    },
    async input => runClaim("release", input),
  );
}
