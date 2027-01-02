import {
  labelBriefSchema,
  labelFeedSchema,
  workItemUpdateSchema,
  workUpdateResultSchema,
} from "../schemas.ts";
import {
  resolveMcpSenderId,
  resolveMcpWorkSenderId,
  createTextContent,
  createPlainTextContent,
  workUrlFor,
  resolveScoutWebOrigin,
  buildScoutSwarmUrl,
  renderMcpLabelBriefSummary,
  renderMcpLabelFeedSummary,
  resolveToolCurrentDirectory,
} from "../helpers.ts";
import type { McpServerContext } from "../context.ts";
import type { WorkLeaseHint } from "../../lib/core/broker/work-sender.ts";
import { claimedSessionId } from "../../lib/core/broker/sender.js";
import { createHash } from "node:crypto";
import { registerVercelBoardDispatcherTool, registerVercelBoardPlanTool } from "../vercel-board-plan.ts";
import { registerBoardTools } from "./board-tools.ts";
import { registerHandoffTools } from "./handoff-tools.ts";
import * as z from "zod/v4";
import { deferred, lazyCall } from "../lazy.ts";
import type { ScoutAskReceipt } from "../../lib/core/broker/ask-types.ts";
import { scoutBrokerPaths } from "../../lib/core/broker/paths.ts";
import type { ScoutSessionHostNode } from "@openscout/protocol";

const board = deferred(() => import("../../lib/core/broker/board.ts"));
const moveScoutWorkItem = lazyCall(board, "moveScoutWorkItem");
const claimScoutWorkItem = lazyCall(board, "claimScoutWorkItem");
const planScoutWorkSwarm = lazyCall(board, "planScoutWorkSwarm");
const checkpointScoutWorkItem = lazyCall(board, "checkpointScoutWorkItem");
const retryScoutWorkItem = lazyCall(board, "retryScoutWorkItem");
const planScoutBoardTasks = lazyCall(board, "planScoutBoardTasks");
const readScoutBoardDispatcher = lazyCall(board, "readScoutBoardDispatcher");
const explainScoutBoardDispatch = lazyCall(board, "explainScoutBoardDispatch");
const reviewScoutWorkMove = lazyCall(board, "reviewScoutWorkMove");
const readScoutWorkLifecycles = lazyCall(board, "readScoutWorkLifecycles");
const readScoutDerivedRecord = lazyCall(board, "readScoutDerivedRecord");
const writeScoutDerivedRecord = lazyCall(board, "writeScoutDerivedRecord");
const readScoutDerivedPending = lazyCall(board, "readScoutDerivedPending");
const handoffs = deferred(() => import("../../lib/core/broker/handoff.ts"));
const readScoutWorkHandoff = lazyCall(handoffs, "readScoutWorkHandoff");
const listScoutWorkHandoffs = lazyCall(handoffs, "listScoutWorkHandoffs");
const applyScoutWorkHandoff = lazyCall(handoffs, "applyScoutWorkHandoff");
const readScoutLabelCancelTargets = lazyCall(() => import("../../lib/core/broker/labels.ts"), "readScoutLabelCancelTargets");

export function registerWorkAndLabelTools(ctx: McpServerContext): void {
  ctx.registerTool(
    "label_brief",
    {
      title: "Brief Scout Label",
      description:
        "Fetch a compact, non-chatty brief for records sharing a Scout label. Labels are lightweight coordination metadata: they can mean a goal, release, milestone, incident, or any local convention without creating a lifecycle.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        label: z.string().min(1),
      }),
      outputSchema: labelBriefSchema.extend({
        currentDirectory: z.string(),
        found: z.boolean(),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({ currentDirectory, label }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        ctx.call().defaultCurrentDirectory,
      );
      const trimmedLabel = label.trim();
      const brief = await ctx.deps.readLabelBrief(trimmedLabel, ctx.deps.resolveBrokerUrl());
      if (!brief) {
        const empty = {
          currentDirectory: resolvedCurrentDirectory,
          found: false,
          label: trimmedLabel,
          generatedAt: Date.now(),
          lastActivityAt: null,
          participants: [],
          counts: {
            flights: 0,
            activeFlights: 0,
            workItems: 0,
          },
          flightsByState: {},
          activeFlights: [],
          recentFlights: [],
          workItems: [],
        };
        return {
          content: createPlainTextContent("Scout broker is not reachable; label brief is unavailable."),
          structuredContent: empty,
        };
      }
      const structuredContent = {
        currentDirectory: resolvedCurrentDirectory,
        found: true,
        ...brief,
      };
      return {
        content: createPlainTextContent(renderMcpLabelBriefSummary(structuredContent)),
        structuredContent,
      };
    },
  );

  ctx.registerTool(
    "label_feed",
    {
      title: "Read Scout Label Feed",
      description:
        "Fetch a normalized firehose-style event backlog for records sharing a Scout label. Use this to see whether label-scoped work is moving without parsing harness-native session files.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        label: z.string().min(1),
        since: z.number().optional(),
        limit: z.number().int().min(1).max(1000).optional(),
      }),
      outputSchema: labelFeedSchema.extend({
        currentDirectory: z.string(),
        found: z.boolean(),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({ currentDirectory, label, since, limit }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        ctx.call().defaultCurrentDirectory,
      );
      const trimmedLabel = label.trim();
      const feed = await ctx.deps.readLabelFeed(trimmedLabel, ctx.deps.resolveBrokerUrl(), {
        since: since ?? null,
        limit: limit ?? 80,
      });
      if (!feed) {
        const empty = {
          currentDirectory: resolvedCurrentDirectory,
          found: false,
          label: trimmedLabel,
          generatedAt: Date.now(),
          cursor: null,
          since: since ?? null,
          counts: {
            events: 0,
            messages: 0,
            invocations: 0,
            flights: 0,
            workEvents: 0,
          },
          events: [],
        };
        return {
          content: createPlainTextContent("Scout broker is not reachable; label feed is unavailable."),
          structuredContent: empty,
        };
      }
      const structuredContent = {
        currentDirectory: resolvedCurrentDirectory,
        found: true,
        ...feed,
      };
      return {
        content: createPlainTextContent(renderMcpLabelFeedSummary(structuredContent)),
        structuredContent,
      };
    },
  );

  ctx.registerTool(
    "label_cancel",
    {
      title: "Cancel Scout Work by Label",
      description:
        "Cancel every unfinished task you asked for that carries a label, running or not. Each one is cancelled as ask with ref and cancel would: the worker is interrupted and the task ends cancelled. Tasks other agents asked for are left alone, even with the same label. Use labels on ask to group work you may want to stop together.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        senderId: z.string().optional(),
        label: z.string().trim().min(1).max(200),
        because: z.string().trim().min(1).max(2000).optional().describe("Why the work is stopped; each worker's task records it."),
      }),
      outputSchema: z.object({
        label: z.string(),
        found: z.boolean(),
        counts: z.object({ matched: z.number(), cancelled: z.number(), failed: z.number() }),
        results: z.array(z.object({
          invocationId: z.string(),
          flightId: z.string(),
          targetAgentId: z.string(),
          ok: z.boolean(),
          workerInterrupted: z.boolean().optional(),
          error: z.string().optional(),
        })),
      }),
      annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: true, openWorldHint: false },
    },
    async ({ currentDirectory, senderId, label, because }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(currentDirectory, ctx.call().defaultCurrentDirectory);
      const resolvedSenderId = await resolveMcpSenderId(ctx.deps, senderId, resolvedCurrentDirectory, ctx.call().env);
      const brokerUrl = ctx.deps.resolveBrokerUrl();
      const targets = await (ctx.deps.readLabelCancelTargets ?? readScoutLabelCancelTargets)(label, resolvedSenderId, brokerUrl);
      if (!targets) {
        return {
          content: createPlainTextContent("Scout broker is not reachable; nothing was cancelled."),
          structuredContent: { label, found: false, counts: { matched: 0, cancelled: 0, failed: 0 }, results: [] },
          isError: true,
        };
      }
      const body = because ?? `Cancelled with everything labelled ${label}.`;
      // One request id per task and reason, so a retried call is the same cancel.
      const requestKey = createHash("sha256").update(`${label}\n${body}`).digest("hex").slice(0, 12);
      const results = [];
      for (const target of targets) {
        const receipt = await ctx.deps.scoutAskHandler({
          requestId: `cancel-label-${requestKey}-${target.invocationId}`,
          task: { version: 1, ref: target.invocationId, cancel: true },
          senderId: resolvedSenderId,
          to: "",
          body,
        }, brokerUrl).catch((error: unknown): ScoutAskReceipt => ({ ok: false, state: "failed", ids: {},
          error: { code: "task_followup_not_sent", message: error instanceof Error ? error.message : String(error) } }));
        results.push({
          invocationId: target.invocationId, flightId: target.flightId, targetAgentId: target.targetAgentId, ok: receipt.ok,
          ...(receipt.workerInterrupted !== undefined ? { workerInterrupted: receipt.workerInterrupted } : {}),
          ...(!receipt.ok ? { error: receipt.error?.message ?? "Cancel was not confirmed." } : {}),
        });
      }
      const cancelled = results.filter(result => result.ok).length;
      const failed = results.length - cancelled;
      const lines = results.length === 0
        ? [`No unfinished tasks you asked for carry the label ${label}.`]
        : [`Label ${label}: cancelled ${cancelled} of ${results.length} tasks.`,
          ...results.map(result => `- ${result.invocationId} (${result.targetAgentId}): ${result.ok ? "cancelled" : `not cancelled: ${result.error}`}`)];
      return {
        content: createPlainTextContent(lines.join("\n")),
        structuredContent: { label, found: true, counts: { matched: results.length, cancelled, failed }, results },
        ...(failed > 0 ? { isError: true } : {}),
      };
    },
  );

  ctx.registerTool(
    "work_update",
    {
      title: "Update Scout Work",
      description:
        "Update a durable Scout work item and append a matching collaboration event. Use this for progress, waiting, review, and done transitions instead of sending a second ad hoc status message.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        senderId: z.string().optional(),
        work: workItemUpdateSchema,
      }),
      outputSchema: workUpdateResultSchema,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({ currentDirectory, senderId, work }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        ctx.call().defaultCurrentDirectory,
      );
      const resolvedSenderId = await resolveMcpSenderId(
        ctx.deps,
        senderId,
        resolvedCurrentDirectory,
        ctx.call().env,
      );
      const sessionAddress = claimedSessionId(ctx.call().env);
      const workItem = await ctx.deps.updateWorkItem({
        ...work,
        actorId: resolvedSenderId,
        source: "scout-mcp",
        ...(sessionAddress ? { sessionAddress } : {}),
      });
      const structuredContent = {
        currentDirectory: resolvedCurrentDirectory,
        senderId: resolvedSenderId,
        usedBroker: workItem !== null,
        workItem,
        workId: workItem?.id ?? null,
        workUrl: workUrlFor(workItem, ctx.call().env),
      };
      return {
        content: createTextContent(structuredContent),
        structuredContent,
      };
    },
  );

  ctx.registerTool("work_retry", {
    title: "Retry Failed Scout Work",
    description: "Send the original ask again to the same target in a fresh session, whatever the failure cause; the item's retryable flag is only a hint. Omit attempt for the next one. Reuse an attempt to recover its receipt after an uncertain result. Never retries automatically.",
    inputSchema: z.object({ workId: z.string(), attempt: z.number().int().positive().optional() }),
    outputSchema: z.object({ workId: z.string(), attempt: z.number(), requestId: z.string(), invocationId: z.string(), flightId: z.string() }),
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false, openWorldHint: false },
  }, async input => {
    const structuredContent = { ...await (ctx.deps.retryWorkItem ?? retryScoutWorkItem)(input) };
    return { content: createTextContent(structuredContent), structuredContent };
  });

  const workMoveResultSchema = z.object({
    senderId: z.string(),
    applied: z.boolean(),
    verdict: z.enum(["allow", "deny", "hold", "consult"]),
    from: z.string(),
    to: z.string(),
    state: z.string(),
    review: z.string(),
    reasons: z.array(z.string()),
    moveId: z.string().nullable(),
    revision: z.number().nullable(),
  });

  ctx.registerTool(
    "work_move",
    {
      title: "Move Scout Work",
      description:
        "Move a work item to another station of its lifecycle. The runtime runs the lifecycle's checks: allow applies the move, hold and consult record it without moving, deny explains why. Moves into stations with review criteria are applied and marked for review. Use work_lifecycle first to see the stations open to the item. Use dryRun to check without recording.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        senderId: z.string().optional(),
        workId: z.string(),
        to: z.string().describe("Target station id, for example doing, waiting, review, done, dropped."),
        note: z.string().optional().describe("Why. Required by some stations, for example dropping work."),
        waitingOn: z.object({
          label: z.string(),
          kind: z.enum(["actor", "work_item", "approval", "artifact", "condition"]).optional(),
          targetId: z.string().optional(),
        }).optional().describe("What the item waits on. Required for waiting stations."),
        evidence: z.array(z.object({ kind: z.string(), ref: z.string() })).optional().describe("Links that back the move, for example a PR or a test run."),
        claim: z.boolean().optional().describe("Claim the item before the checks run: you become the owner under a lease. Fails with a conflict naming the holder when someone else holds an active claim."),
        dryRun: z.boolean().optional(),
      }),
      outputSchema: workMoveResultSchema,
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ currentDirectory, senderId, workId, to, note, waitingOn, evidence, claim, dryRun }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(currentDirectory, ctx.call().defaultCurrentDirectory);
      const resolvedSenderId = await resolveMcpSenderId(ctx.deps, senderId, resolvedCurrentDirectory, ctx.call().env);
      const sessionAddress = claim ? claimedSessionId(ctx.call().env) : undefined;
      const result = await (ctx.deps.moveWorkItem ?? moveScoutWorkItem)({
        workId, to, note, waitingOn, evidence, claim, dryRun, actorId: resolvedSenderId,
        ...(sessionAddress ? { sessionAddress } : {}),
      });
      const structuredContent = {
        senderId: resolvedSenderId,
        applied: result.applied,
        verdict: result.decision.verdict,
        from: result.decision.from,
        to: result.decision.to,
        state: result.decision.toState,
        review: result.decision.review,
        reasons: result.decision.reasons
          .filter((reason) => reason.outcome === "fail")
          .map((reason) => `${reason.shadow ? "shadow " : ""}${reason.effect}: ${reason.message}`),
        moveId: result.move?.id ?? null,
        revision: result.move?.revision ?? null,
      };
      return { content: createTextContent(structuredContent), structuredContent };
    },
  );

  registerVercelBoardPlanTool(ctx.server, {
    plan: ctx.deps.planBoardTasks ?? planScoutBoardTasks,
    resolveSwarmUrl: planningTaskId => buildScoutSwarmUrl(resolveScoutWebOrigin(ctx.call().env), planningTaskId),
    resolveSender: async (senderId, currentDirectory) => resolveMcpSenderId(ctx.deps, senderId, resolveToolCurrentDirectory(currentDirectory, ctx.call().defaultCurrentDirectory), ctx.call().env),
  });
  registerVercelBoardDispatcherTool(ctx.server, { status: readScoutBoardDispatcher, explain: explainScoutBoardDispatch });

  const resolveWorkSender = (senderId?: string, currentDirectory?: string, lease?: WorkLeaseHint) => {
    const call = ctx.call();
    const cwd = call.currentDirectory(currentDirectory);
    return ctx.remotePrincipal
      ? resolveMcpSenderId(ctx.deps, senderId, cwd, call.env)
      : resolveMcpWorkSenderId(ctx.deps, senderId, cwd, call.env, lease);
  };
  registerBoardTools(ctx.server, {
    ...ctx.boardReadDeps,
    claim: request => (ctx.deps.claimWorkItem ?? claimScoutWorkItem)(request, ctx.deps.resolveBrokerUrl()),
    planWorkSwarm: request => (ctx.deps.planWorkSwarm ?? planScoutWorkSwarm)(ctx.deps.resolveBrokerUrl(), request),
    checkpointWorkItem: request => (ctx.deps.checkpointWorkItem ?? checkpointScoutWorkItem)(ctx.deps.resolveBrokerUrl(), request),
    resolveSender: resolveWorkSender,
    sessionAddress: () => claimedSessionId(ctx.call().env),
    codex: ctx.codex,
    hasClaimTools: ctx.toolFilter("task_claim"),
    // A guest learns nothing about the owner's other hosts.
    readHosts: ctx.remotePrincipal ? undefined : async () => {
      const [local, nodes] = await Promise.all([
        ctx.deps.getLocalNode?.(ctx.deps.resolveBrokerUrl()),
        ctx.brokerRequest<Record<string, ScoutSessionHostNode>>(scoutBrokerPaths.v1.meshNodes),
      ]);
      return { localId: local?.id ?? null, nodes: Object.values(nodes) };
    },
  });

  // A guest cannot lead work on this runtime, or put it in front of its agents.
  if (!ctx.remotePrincipal) registerHandoffTools(ctx.server, {
    read: input => (ctx.deps.readWorkHandoff ?? readScoutWorkHandoff)(input, ctx.deps.resolveBrokerUrl()),
    list: actorId => (ctx.deps.listWorkHandoffs ?? listScoutWorkHandoffs)(actorId, ctx.deps.resolveBrokerUrl()),
    apply: request => (ctx.deps.applyWorkHandoff ?? applyScoutWorkHandoff)(request, ctx.deps.resolveBrokerUrl()),
    resolveSender: currentDirectory => resolveWorkSender(undefined, currentDirectory),
  });

  ctx.registerTool(
    "work_review",
    {
      title: "Review Scout Work Move",
      description:
        "Settle a move that is pending review: confirm it, reopen it (the item goes back to where it came from), or consult (ask a person). Pass the revision you judged; if the item moved since, the review is recorded as stale and changes nothing.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        senderId: z.string().optional(),
        workId: z.string(),
        moveId: z.string(),
        revision: z.number().int(),
        verdict: z.enum(["confirm", "reopen", "consult"]),
        note: z.string().optional(),
      }),
      outputSchema: z.object({ senderId: z.string(), status: z.string(), station: z.string().nullable() }),
      annotations: { readOnlyHint: false, idempotentHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ currentDirectory, senderId, workId, moveId, revision, verdict, note }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(currentDirectory, ctx.call().defaultCurrentDirectory);
      const resolvedSenderId = await resolveMcpSenderId(ctx.deps, senderId, resolvedCurrentDirectory, ctx.call().env);
      const result = await (ctx.deps.reviewWorkMove ?? reviewScoutWorkMove)({ workId, moveId, revision, verdict, note, actorId: resolvedSenderId });
      const structuredContent = { senderId: resolvedSenderId, status: result.status, station: result.station ?? null };
      return { content: createTextContent(structuredContent), structuredContent };
    },
  );

  ctx.registerTool(
    "derived_read",
    {
      title: "Read Scout Derived Record",
      description:
        "Read a derived record on a work item: something made from it, such as a presentation. status is current, stale (the item changed since) or missing. currentVersion is the version to pass to derived_write.",
      inputSchema: z.object({ workId: z.string(), kind: z.string() }),
      outputSchema: z.object({ status: z.string(), currentVersion: z.string(), record: z.record(z.string(), z.unknown()).nullable() }),
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ workId, kind }) => {
      const result = await (ctx.deps.readDerivedRecord ?? readScoutDerivedRecord)({ workId, kind });
      const structuredContent = { status: result.status, currentVersion: result.currentVersion, record: (result.record ?? null) as Record<string, unknown> | null };
      return { content: createTextContent(structuredContent), structuredContent };
    },
  );

  ctx.registerTool(
    "derived_write",
    {
      title: "Write Scout Derived Record",
      description:
        "Write a derived record on a work item. Pass the sourceVersion you read; if the item changed since, nothing is written and the answer is stale with the current version. It never changes the item itself.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        senderId: z.string().optional(),
        workId: z.string(),
        kind: z.string(),
        sourceVersion: z.string(),
        body: z.unknown(),
        producerVersion: z.string().optional(),
      }),
      outputSchema: z.object({ senderId: z.string(), status: z.string(), currentVersion: z.string().nullable() }),
      annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ currentDirectory, senderId, workId, kind, sourceVersion, body, producerVersion }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(currentDirectory, ctx.call().defaultCurrentDirectory);
      const resolvedSenderId = await resolveMcpSenderId(ctx.deps, senderId, resolvedCurrentDirectory, ctx.call().env);
      const result = await (ctx.deps.writeDerivedRecord ?? writeScoutDerivedRecord)({
        workId, kind, sourceVersion, body, producerId: resolvedSenderId, producerKind: "agent",
        ...(producerVersion ? { producerVersion } : {}),
      });
      const structuredContent = { senderId: resolvedSenderId, status: result.status, currentVersion: result.status === "stale" ? result.currentVersion : null };
      return { content: createTextContent(structuredContent), structuredContent };
    },
  );

  ctx.registerTool(
    "derived_pending",
    {
      title: "List Pending Scout Derived Records",
      description:
        "List open work items whose lifecycle station names a derived record they have no current version of. A producer that pulls work reads this, then calls derived_write.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(1000).optional() }),
      outputSchema: z.object({ pending: z.array(z.record(z.string(), z.unknown())) }),
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ limit }) => {
      const pending = await (ctx.deps.readDerivedPending ?? readScoutDerivedPending)(limit);
      const structuredContent = { pending: pending as unknown as Record<string, unknown>[] };
      return { content: createTextContent(structuredContent), structuredContent };
    },
  );

  ctx.registerTool(
    "work_lifecycle",
    {
      title: "Read Scout Work Lifecycle",
      description:
        "Read work lifecycles: their stations, the moves between them, and each station's rules and review criteria. With workId, also returns where that item sits, the stations it can move to, and its recent moves.",
      inputSchema: z.object({ workId: z.string().optional() }),
      outputSchema: z.object({
        lifecycles: z.array(z.object({
          id: z.string(), name: z.string(), version: z.number(),
          stations: z.array(z.object({ id: z.string(), name: z.string(), state: z.string(), rules: z.array(z.string()), judges: z.array(z.string()) })),
        })),
        position: z.object({
          workId: z.string(), lifecycleId: z.string(), station: z.string(), stationName: z.string(), state: z.string(),
          reviewPending: z.boolean(), revision: z.number(), next: z.array(z.object({ station: z.string(), name: z.string(), state: z.string() })),
        }).nullable(),
        moves: z.array(z.object({
          id: z.string(), from: z.string(), to: z.string(), moverId: z.string(), verdict: z.string(), review: z.string(),
          revision: z.number().nullable(), note: z.string().nullable(), at: z.number(),
        })),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
    },
    async ({ workId }) => {
      const result = await (ctx.deps.readWorkLifecycles ?? readScoutWorkLifecycles)(workId?.trim() || undefined);
      const structuredContent = {
        lifecycles: result.lifecycles.map(({ lifecycle }) => ({
          id: lifecycle.id, name: lifecycle.name, version: lifecycle.version,
          stations: lifecycle.stations.map((station) => ({
            id: station.id, name: station.name, state: station.state,
            rules: (station.rules ?? []).map((rule) => `${rule.effect}: ${rule.message}`),
            judges: (station.judges ?? []).map((judge) => judge.criterion),
          })),
        })),
        position: result.position
          ? {
              workId: result.position.workId, lifecycleId: result.position.lifecycleId, station: result.position.station,
              stationName: result.position.stationName, state: result.position.state, reviewPending: result.position.reviewPending,
              revision: result.position.revision, next: result.position.next,
            }
          : null,
        moves: (result.moves ?? []).map((move) => ({
          id: move.id, from: move.from, to: move.to, moverId: move.moverId, verdict: move.verdict, review: move.review,
          revision: move.revision ?? null, note: move.note ?? null, at: move.createdAt,
        })),
      };
      return { content: createTextContent(structuredContent), structuredContent };
    },
  );
}
