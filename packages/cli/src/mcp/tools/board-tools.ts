/** Scout's native board, swarm plans, task leases and checkpoints. Only the runtime writes work items. */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import type { WorkLeaseHint } from "../../lib/core/broker/work-sender.ts";
import type { WorkCheckpointOutcome } from "../../lib/core/broker/board.ts";
import { boardReadInputSchema, SCOUT_BOARD_TOOL_META, SCOUT_FLIGHT_TAIL_TOOL_META } from "../mcp-apps.ts";
import {
  BOARD_FILTERS,
  CHECKPOINT_SCHEMA,
  validateCheckpoint,
  DEFAULT_BOARD_ID,
  isSafeCheckpointAssetPath,
  scoutNodeMatchesSessionHost,
  scoutSessionHostForNode,
  WORK_SWARM_LIMITS,
  WORK_CLAIM_MAX_LEASE_MS,
  WORK_CLAIM_MIN_LEASE_MS,
  type BoardListResponse,
  type BoardRead,
  type BoardReadQuery,
  type ScoutSessionHostNode,
  type WorkClaimAction,
  type WorkClaimConflict,
  type WorkClaimRequest,
  type WorkClaimResponse,
  type WorkSwarmPlanRequest,
  type WorkSwarmPlanResponse,
  type WorkTaskCheckpointRequest,
} from "@openscout/protocol";

export type BoardToolDeps = {
  readBoard: (boardId: string, query: BoardReadQuery) => Promise<BoardRead & BoardListResponse>;
  planWorkSwarm: (request: WorkSwarmPlanRequest) => Promise<WorkSwarmPlanResponse>;
  checkpointWorkItem: (request: WorkTaskCheckpointRequest) => Promise<WorkCheckpointOutcome>;
  claim: (request: WorkClaimRequest) => Promise<WorkClaimResponse>;
  resolveSender: (senderId: string | undefined, currentDirectory: string | undefined, lease?: WorkLeaseHint) => Promise<string>;
  /** The caller's session, recorded on a claim so work can route back to it. */
  sessionAddress?: () => string | undefined;
  /** The web view of one work item. Absent or null when no web origin is known. */
  resolveWorkUrl?: (workId: string) => string | null;
  /** The hosts this runtime knows, and which of them it runs on. Lets a plan say that a lane is a host. */
  readHosts?: () => Promise<{ localId: string | null; nodes: ScoutSessionHostNode[] }>;
  /** The Codex profile registers no card for a plan. */
  codex?: boolean;
  /** Whether task claim/lease tools (`task_claim`, `task_renew`, `task_release`) are exposed. */
  hasClaimTools?: boolean;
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

const workStateSchema = z.enum(["open", "working", "waiting", "review", "done", "cancelled"]);
const checkpointStatusSchema = z.enum(["progress", "handoff", "review", "done", "failed"]);
const checkpointSchema = z.object({
  id: z.string(),
  parentCheckpointId: z.string().nullable(),
  workId: z.string(),
  leaseGeneration: z.number(),
  actorId: z.string(),
  createdAt: z.number(),
  status: checkpointStatusSchema,
  summary: z.string(),
  branch: z.string().nullable(),
  headCommit: z.string().nullable(),
  contentSha256: z.string(),
  contextPaths: z.array(z.string()),
  artifacts: z.array(z.object({ path: z.string(), sha256: z.string().nullable(), byteSize: z.number().optional() })),
  verification: z.object({
    schema: z.literal(CHECKPOINT_SCHEMA),
    createdAt: z.number(),
    subject: z.unknown(),
    checks: z.array(z.unknown()),
    assets: z.array(z.unknown()),
    source: z.unknown(),
    note: z.string().nullable(),
    missing: z.array(z.string()),
  }).nullable().optional(),
  requestId: z.string().optional(),
  requestSha256: z.string().optional(),
});

const swarmTaskFields = {
  key: z.string(),
  lane: z.string().nullable(),
  stage: z.string().nullable(),
  needs: z.array(z.string()),
  feedsBackTo: z.array(z.string()),
  unmetNeeds: z.array(z.string()),
  readiness: z.enum(["ready", "waiting", "claimed", "review", "completed", "failed"]),
  contextPaths: z.array(z.string()),
};

const cardSwarmSchema = z.object({
  ...swarmTaskFields,
  rootWorkId: z.string(),
  loopTargets: z.array(z.string()),
  preferredHarness: z.string().nullable(),
  preferredModel: z.string().nullable(),
  upstreamContext: z.array(z.object({
    workId: z.string(),
    title: z.string(),
    state: workStateSchema,
    summary: z.string().nullable(),
    checkpointId: z.string().nullable(),
    branch: z.string().nullable(),
    headCommit: z.string().nullable(),
    contentSha256: z.string().nullable(),
    contextPaths: z.array(z.string()),
  })),
  latestCheckpoint: checkpointSchema.nullable(),
  laneHeadCommit: z.string().nullable(),
  attempts: z.array(z.object({
    leaseGeneration: z.number(),
    actorId: z.string(),
    sessionAddress: z.string().optional(),
    startedAt: z.number(),
    endedAt: z.number().optional(),
    outcome: z.enum(["active", "released", "expired", "completed", "review", "failed"]),
    summary: z.string().nullable().optional(),
    checkpointId: z.string().nullable().optional(),
  })),
});

const cardSchema = z.object({
  filters: z.array(z.enum(BOARD_FILTERS)).optional(),
  waitingOn: z.string().optional(),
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
  swarm: cardSwarmSchema.nullable().optional(),
  url: z.string().nullable().describe("The work item in Scout's web view."),
});

export const boardReadOutputSchema = z.object({
  filter: z.enum(BOARD_FILTERS).optional(),
  filterCounts: z.record(z.enum(BOARD_FILTERS), z.number()).optional(),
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

/** The read both `board_read` and the board page's snapshot return. */
export async function readBoardForTool(
  deps: Pick<BoardToolDeps, "readBoard" | "resolveWorkUrl">,
  input: z.infer<typeof boardReadInputSchema>,
): Promise<z.infer<typeof boardReadOutputSchema>> {
  const { boardId, ...query } = input;
  if (query.filter && !query.limit) query.perColumn ??= 10;
  const read = await deps.readBoard(boardId?.trim() || DEFAULT_BOARD_ID, query);
  if (query.filter && read.filter !== query.filter) {
    throw new Error("The Scout runtime did not apply this board filter. Update the runtime before filtering.");
  }
  return {
    ...(read.filter && { filter: read.filter }),
    ...(read.filterCounts && { filterCounts: read.filterCounts }),
    boards: read.boards,
    board: read.board,
    columns: read.columns,
    transitions: read.transitions,
    cards: read.cards.map(card => ({ ...card, url: deps.resolveWorkUrl?.(card.workId) ?? null })),
    ...(read.page ? { page: read.page } : {}),
  };
}

function formatReadiness(task: Pick<WorkSwarmPlanResponse["tasks"][number], "readiness" | "unmetNeeds">): string {
  return `readiness=${task.readiness}` + (task.unmetNeeds.length ? ` unmetNeeds=${task.unmetNeeds.join(",")}` : "");
}

function formatBoardRead(read: z.infer<typeof boardReadOutputSchema>) {
  const markers = read.cards.flatMap(({ workId, swarm }) => swarm
    ? [`${workId}: ${formatReadiness(swarm)} laneHeadCommit=${swarm.laneHeadCommit ?? "null"}`]
    : []);
  // Keep the full read available to text-only hosts too.
  const content = createTextContent(read);
  return markers.length ? [{ type: "text" as const, text: markers.join("\n") }, ...content] : content;
}

function formatConflict(senderId: string, conflict: WorkClaimConflict) {
  // Keep claim errors JSON-readable, including unmetNeeds and a possibly null currentHeadCommit.
  return createTextContent({ senderId, ...conflict });
}

const HOST_LOOKUP_MS = 1_500;
const summaryField = z.string().min(1).max(WORK_SWARM_LIMITS.maxSummaryCharacters);
const pathField = z.string().trim().refine(isSafeCheckpointAssetPath, "Expected a safe repository-relative path.");
const contextPathsField = z.array(pathField).max(WORK_SWARM_LIMITS.maxContextPaths).optional();
const requestIdField = z.string().min(1).optional().describe("Stable idempotency key for retries of this write.");

/**
 * What the plan's card draws and the runtime's answer leaves out: who does each task, its scope, and the host it is for.
 * A lane is free text, so it counts as a host only when it names one that the runtime knows.
 */
async function describePlan(request: WorkSwarmPlanRequest, result: WorkSwarmPlanResponse, readHosts: BoardToolDeps["readHosts"]) {
  const asked = new Map(request.tasks.map(task => [task.key, task]));
  // The plan is already saved. A lookup that fails or stalls must not cost its receipt.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const hosts = readHosts && result.tasks.some(task => task.lane)
    ? await Promise.race([
      readHosts().catch(() => null),
      new Promise<null>(resolve => { timer = setTimeout(resolve, HOST_LOOKUP_MS, null); }),
    ])
    : null;
  clearTimeout(timer);
  const hostOf = (lane: string | null) => {
    const node = lane ? hosts?.nodes.find(entry => scoutNodeMatchesSessionHost(entry, lane)) : undefined;
    return node ? scoutSessionHostForNode(node) : null;
  };
  const local = hosts?.nodes.find(node => node.id === hosts.localId);
  return {
    ...result,
    summary: request.summary ?? null,
    localHost: local ? scoutSessionHostForNode(local) : null,
    tasks: result.tasks.map(task => {
      const { harness = null, model = null, summary = null } = asked.get(task.key) ?? {};
      return { ...task, harness, model, summary, host: hostOf(task.lane) };
    }),
  };
}

export function registerBoardTools(server: McpServer, deps: BoardToolDeps): void {
  server.registerTool(
    "board_read",
    {
      title: "Read the Scout Board",
      description:
        "Read Scout's board: one work lifecycle as columns, with the work items in each column as cards. "
        + "Filter by blocked, ready to pick up, or claimed. Omit filter for the overview. "
        + "Each card carries its title, owner, who moves next, the columns it can move to (`next`), its active flight, "
        + "and `claim`: who holds the item's lease, until when, and whether the lease has run out. "
        + "Swarm cards include readiness, unmet needs, upstream context, attempts and the lane head for checkpoints. "
        + "`boards` lists every board; pass one of its ids as boardId to read another. "
        + (deps.hasClaimTools !== false
          ? "To take, renew or give back a card, use task_claim, task_renew and task_release. "
          : "")
        + "Moving a card is a separate work tool. Read-only.",
      inputSchema: boardReadInputSchema,
      outputSchema: boardReadOutputSchema,
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
      _meta: SCOUT_BOARD_TOOL_META,
    },
    async (input) => {
      const structuredContent = await readBoardForTool(deps, input);
      return { content: formatBoardRead(structuredContent), structuredContent };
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
  const workIdField = z.string().describe("A card's `workId` from board_read.");
  const leaseMsField = z.number().int().min(WORK_CLAIM_MIN_LEASE_MS).max(WORK_CLAIM_MAX_LEASE_MS).optional()
    .describe("Lease length in milliseconds. Defaults to 15 minutes.");
  const leaseGenerationField = z.number().int().optional()
    .describe("The `leaseGeneration` your claim returned. A card's `claim.leaseGeneration` has it too.");
  const conflictNote = "When someone else holds an active lease, or the generation is old, the call fails and returns a `code`, the holder, `retryAfterMs` and a hint.";
  const writeAnnotations = { readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: false } as const;

  const resolveCaller = async (senderId?: string, currentDirectory?: string, lease?: WorkLeaseHint, includeSession = true) => {
    const actorId = await deps.resolveSender(senderId, currentDirectory, lease);
    const sessionAddress = includeSession ? deps.sessionAddress?.() : undefined;
    return { actorId, ...(sessionAddress ? { sessionAddress } : {}) };
  };

  server.registerTool(
    "board_plan",
    {
      title: "Plan a Scout Board Swarm",
      description:
        "Atomically create a root and its tasks on Scout's own board. Use needs for prerequisites and feedsBackTo for feedback loops. "
        + "Returns work IDs for each key and the tasks ready to claim. Draws the plan inline on hosts that render MCP Apps.",
      inputSchema: z.object({
        ...callerFields,
        title: z.string().min(1),
        summary: summaryField.optional(),
        parentId: z.string().optional().describe("Existing work item to nest the swarm under."),
        lifecycleId: z.string().optional(),
        conversationId: z.string().optional(),
        deputizeLead: z.boolean().optional(),
        requestId: requestIdField,
        tasks: z.array(z.object({
          key: z.string().min(1).describe("Unique task key within this plan."),
          title: z.string().min(1),
          summary: summaryField.optional(),
          lane: z.string().optional(),
          stage: z.string().optional(),
          priority: z.enum(["low", "normal", "high", "urgent"]).optional(),
          ownerId: z.string().optional(),
          harness: z.string().optional(),
          model: z.string().optional(),
          needs: z.array(z.string()).optional().describe("Prerequisite keys in this plan or existing work IDs."),
          feedsBackTo: z.array(z.string()).optional().describe("Keys or work IDs to reopen for another pass on handoff or review."),
          contextPaths: contextPathsField,
        })).min(1).max(WORK_SWARM_LIMITS.maxPlanTasks),
      }),
      outputSchema: z.object({
        senderId: z.string(),
        rootWorkId: z.string(),
        parentWorkId: z.string().nullable(),
        title: z.string(),
        summary: z.string().nullable(),
        deputizeLead: z.boolean(),
        /** The host that answered, when it is known. */
        localHost: z.string().nullable(),
        tasks: z.array(z.object({
          ...swarmTaskFields,
          workId: z.string(),
          title: z.string(),
          summary: z.string().nullable(),
          harness: z.string().nullable(),
          model: z.string().nullable(),
          /** Set when the lane names a host that this runtime knows. */
          host: z.string().nullable(),
        })),
        readyWorkIds: z.array(z.string()),
        backEdges: z.array(z.string()),
        idempotentReplay: z.boolean().optional(),
      }),
      annotations: writeAnnotations,
      _meta: deps.codex ? undefined : SCOUT_FLIGHT_TAIL_TOOL_META,
    },
    async ({ currentDirectory, senderId, ...request }) => {
      const caller = await resolveCaller(senderId, currentDirectory);
      const result = await describePlan(request, await deps.planWorkSwarm({ ...request, ...caller }), deps.readHosts);
      const text = [
        `${result.title} (${result.rootWorkId}) — ${result.tasks.length} tasks, ${result.readyWorkIds.length} ready`,
        ...result.tasks.map(task => `- ${task.key} (${task.workId}): ${task.title} — ${formatReadiness(task)}`
          + (task.feedsBackTo.length ? ` feedsBackTo=${task.feedsBackTo.join(",")}` : "")),
      ].join("\n");
      return { content: [{ type: "text", text }], structuredContent: { senderId: caller.actorId, ...result } };
    },
  );

  server.registerTool(
    "task_checkpoint",
    {
      title: "Publish a Scout Task Checkpoint",
      description:
        "Publish progress, handoff, review, completion or failure on a claimed task. Pass the active leaseGeneration. "
        + "Use expectedHeadCommit from the board to avoid overwriting a newer lane head. Returns newly ready and reopened work IDs.",
      inputSchema: z.object({
        ...callerFields,
        workId: workIdField,
        requestId: requestIdField,
        leaseGeneration: leaseGenerationField,
        force: z.boolean().optional().describe("Request an operator override of the lease check."),
        verification: z.record(z.string(), z.unknown()).optional().describe("JSON from scout checkpoint --check … --out -. Publish its full headCommit and inspect with checkpoint_review(workId)."),
        status: checkpointStatusSchema.optional(),
        summary: summaryField,
        branch: z.string().nullable().optional(),
        headCommit: z.string().nullable().optional(),
        expectedHeadCommit: z.string().nullable().optional()
          .describe("Require this laneHeadCommit. null requires no published head; omit to skip the comparison."),
        contentSha256: z.string().nullable().optional(),
        contextPaths: contextPathsField,
        artifacts: z.array(z.object({
          path: pathField,
          sha256: z.string().nullable().optional(),
          byteSize: z.number().int().nonnegative().optional(),
        })).max(WORK_SWARM_LIMITS.maxArtifacts).optional(),
        reopenFeedbackTargets: z.boolean().optional().describe("Reopen completed feedback targets on handoff or review."),
      }),
      // MCP clients also validate structured tool errors. Both outcomes share senderId and workId.
      outputSchema: z.object({
        senderId: z.string(),
        workId: z.string(),
        state: workStateSchema.optional(),
        checkpoint: checkpointSchema.optional(),
        claimReleased: z.boolean().optional(),
        newlyReadyWorkIds: z.array(z.string()).optional(),
        reopenedFeedbackWorkIds: z.array(z.string()).optional(),
        idempotentReplay: z.boolean().optional(),
        code: z.string().optional(),
        error: z.string().optional(),
        hint: z.string().optional(),
        holder: claimSchema.optional(),
        ownerId: z.string().optional(),
        retryAfterMs: z.number().optional(),
        unmetNeeds: z.array(z.string()).optional(),
        currentHeadCommit: z.string().nullable().optional(),
      }),
      annotations: writeAnnotations,
    },
    async ({ currentDirectory, senderId, verification, ...request }) => {
      const checked = verification === undefined ? undefined : validateCheckpoint(verification);
      if (checked && !checked.ok) throw new Error(checked.errors.join("; "));
      const caller = await resolveCaller(senderId, currentDirectory, request);
      const outcome = await deps.checkpointWorkItem({ ...request, ...caller, ...(checked ? { verification: checked.checkpoint } : {}) });
      if (!outcome.ok) {
        return {
          isError: true,
          content: formatConflict(caller.actorId, outcome.conflict),
          structuredContent: { senderId: caller.actorId, ...outcome.conflict },
        };
      }
      const structuredContent = { senderId: caller.actorId, ...outcome.result };
      return { content: createTextContent(structuredContent), structuredContent };
    },
  );

  /** Claim, renew and release share one route; only the request differs. */
  const runClaim = async (
    action: WorkClaimAction,
    input: Omit<WorkClaimRequest, "action" | "actorId" | "sessionAddress"> & { currentDirectory?: string; senderId?: string },
  ) => {
    const { currentDirectory, senderId, ...request } = input;
    const caller = await resolveCaller(senderId, currentDirectory, request, action !== "release");
    try {
      const result = await deps.claim({ ...request, ...caller, action });
      const structuredContent = {
        senderId: caller.actorId,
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
      return { content: formatConflict(caller.actorId, conflict), isError: true };
    }
  };

  server.registerTool(
    "task_claim",
    {
      title: "Claim a Scout Task",
      description:
        "Take a task (a card on Scout's board) under a lease. One actor holds a task at a time, and the holder becomes its owner. "
        + "Returns `leaseGeneration`: pass it to task_checkpoint, task_renew and task_release. "
        + "Renew before `leaseExpiresAt`; an expired lease frees the task for the next claim. "
        + conflictNote,
      inputSchema: z.object({
        ...callerFields,
        workId: workIdField,
        leaseMs: leaseMsField,
        force: z.boolean().optional().describe("Claim early despite unmet prerequisites. Does not displace another holder."),
        expectedOwnerId: z.string().nullable().optional()
          .describe("Claim only if the task's owner is this actor. null means the task must have no owner."),
      }),
      outputSchema: claimOutputSchema,
      annotations: writeAnnotations,
    },
    async input => runClaim("claim", input),
  );

  server.registerTool(
    "task_renew",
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
    "task_release",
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
