import { replyReceiptText } from "../../lib/reply-receipt.ts";
import {
  TAIL_EVENT_KIND_VALUES,
  attachmentsInputSchema,
  whoAmISchema,
  messagesInboxResultSchema,
  channelReadFailure,
  messagesChannelResultSchema,
  brokerFeedSchema,
  tailEventsResultSchema,
  completionIdentitySchema,
  currentReplyContextResultSchema,
} from "../schemas.ts";
import {
  resolveMcpSenderId,
  parseScoutReplyContextFromEnv,
  createTextContent,
  createPlainTextContent,
  renderMcpBrokerFeedSummary,
  renderMcpTailEventsSummary,
  resolveToolCurrentDirectory,
} from "../helpers.ts";
import type { McpServerContext } from "../context.ts";
import { createHash, randomUUID } from "node:crypto";
import {
  REPLY_POINTS_CAPABILITY,
  REPLY_POINT_LIMITS,
  REPLY_POINT_STANCES,
  validateTaskReply,
  flightCompletion,
} from "@openscout/protocol";
import { readBrokerDecisions, renderDecisionView } from "../../lib/core/decisions.ts";
import { resolveMcpPromptBody } from "../../lib/core/input-file.ts";
import { readTaskImage } from "../../lib/core/task-image.ts";
import { assertBrokerNodeCapability } from "../../lib/core/broker/broker-capability.ts";
import { SCOUT_DECISION_TOOL_META, SCOUT_RADAR_TOOL_META, SCOUT_ROOMS_TOOL_META } from "../mcp-apps.ts";
import { deferred, lazyCall } from "../lazy.ts";
import { basename, resolve } from "node:path";
import type { DiagnosticOptions } from "@openscout/runtime/setup";
import { CODING_AGENT_DETECTION_HINTS, detectCodingAgentHost } from "@openscout/runtime/coding-agent-host";
import { hostname } from "node:os";
import * as z from "zod/v4";
import type { ScoutBrokerMessageRecord } from "../../lib/core/broker/transport.ts";
import { SCOUT_APP_VERSION } from "../../lib/shared/product.ts";

const meshOverview = deferred(() => import("../../lib/core/mesh/overview.ts"));
const loadScoutMeshOverview = lazyCall(meshOverview, "loadScoutMeshOverview");
const renderScoutMeshOverviewLines = lazyCall(meshOverview, "renderScoutMeshOverviewLines");
const loadCliCrewWhoAmISummary = lazyCall(() => import("../../lib/core/crew.ts"), "loadCliCrewWhoAmISummary");
const describeScoutChannelRead = lazyCall(() => import("../../lib/core/broker/messages.ts"), "describeScoutChannelRead");
const findNearestProjectRoot = lazyCall(() => import("../runtime-tools.ts"), "findNearestProjectRoot");
const reporterHarness = lazyCall(() => import("../runtime-tools.ts"), "reporterHarness");
const detectRexBlockHarness = lazyCall(() => import("../runtime-tools.ts"), "detectRexBlockHarness");

export function registerIdentityAndMessageTools(ctx: McpServerContext): void {
  const whoamiInputSchema = z.object({
    currentDirectory: z.string().optional(),
    senderId: z.string().optional(),
  });
  async function handleWhoami({ currentDirectory, senderId }: z.infer<typeof whoamiInputSchema>) {
    const resolvedCurrentDirectory = resolveToolCurrentDirectory(
      currentDirectory,
      ctx.call().defaultCurrentDirectory,
    );
    const defaultSenderId = await resolveMcpSenderId(
      ctx.deps,
      senderId,
      resolvedCurrentDirectory,
      ctx.call().env,
    );
    if (ctx.remotePrincipal) {
      const structuredContent = { defaultSenderId };
      return { content: createTextContent(structuredContent), structuredContent };
    }
    const crewSummary = await (ctx.deps.loadCrewSummary ?? ((input) => loadCliCrewWhoAmISummary({
      currentDirectory: input.currentDirectory,
      env: input.env,
      loadMeshOverview: ctx.deps.loadMeshOverview,
    })))({
      currentDirectory: resolvedCurrentDirectory,
      env: ctx.call().env,
    });
    const { OPENSCOUT_AGENT: _agent, OPENSCOUT_MANAGED_AGENT: _managed, ...harnessEnv } = ctx.call().env;
    let detectedHost = detectCodingAgentHost(harnessEnv) ?? detectCodingAgentHost(ctx.call().env);
    if ((!detectedHost || detectedHost.harness === "scout") && ctx.call().env.REX_BLOCK?.trim()) {
      const rexHost = await detectRexBlockHarness(ctx.call().env);
      if (rexHost) detectedHost = rexHost;
    }
    const structuredContent = {
      currentDirectory: resolvedCurrentDirectory,
      brokerUrl: ctx.deps.resolveBrokerUrl(),
      defaultSenderId,
      ...(detectedHost ? { harness: detectedHost.harness, harnessSignal: detectedHost.signal } : {}),
      ...(!detectedHost || detectedHost.harness === "scout" ? { harnessHints: [...CODING_AGENT_DETECTION_HINTS] } : {}),
      ...(crewSummary ? { crew: crewSummary } : {}),
    };
    return {
      content: createTextContent(structuredContent),
      structuredContent,
    };
  }

  ctx.registerTool(
    "whoami",
    {
      title: "Scout Whoami",
      description:
        "Inspect the default Scout sender identity and broker URL for a working directory. Use this when host or workspace context is unclear; direct ask calls can route without a whoami preflight.",
      inputSchema: whoamiInputSchema,
      outputSchema: ctx.remotePrincipal ? whoAmISchema.pick({ defaultSenderId: true }) : whoAmISchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    handleWhoami,
  );

  ctx.registerTool(
    "host_list",
    {
      title: "Scout Mesh Hosts",
      description:
        "List the operator's machines, read live: whether each answers, what it is doing, the projects it holds (absolute paths to pass as projectPath), and the ask that starts work there. Use before `ask` with `on` when you need a machine name or a folder on it. A machine that does not answer comes back with the reason, not as idle. Each machine's `build` and `drift` (behind, ahead, different, match, unknown) compare its Scout with this machine's `localBuild`.",
      inputSchema: z.object({
        host: z.string().optional().describe("One machine (name or node id); omit for all."),
      }),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: SCOUT_RADAR_TOOL_META,
    },
    async ({ host }) => {
      const load = ctx.deps.loadMeshOverview ?? ((machine?: string) => loadScoutMeshOverview(machine ? { machine } : {}));
      const overview = await load(host?.trim() || undefined);
      return {
        content: [{ type: "text" as const, text: (await renderScoutMeshOverviewLines(overview, { projectsPerMachine: host ? 64 : 8, roots: true })).join("\n") }],
        structuredContent: overview as unknown as Record<string, unknown>,
      };
    },
  );

  ctx.registerTool(
    "decision_read",
    {
      title: "Operator Decision Cards",
      description:
        "Read operator asks as decision cards: the card (agent, synthesized or permission), the plain ask it came from, and its answer state (open, needs_material, answered, defaulted). Pass id for one ask (question record, message id or task id); omit it for the open asks. An ask with no card has none: show its plain question. Read-only; the operator answers through Scout's surfaces.",
      inputSchema: z.object({
        id: z.string().min(1).optional().describe("One ask; omit for the open asks."),
        all: z.boolean().optional().describe("Include settled asks when listing."),
      }),
      annotations: { readOnlyHint: true, idempotentHint: true, destructiveHint: false, openWorldHint: false },
      _meta: SCOUT_DECISION_TOOL_META,
    },
    async ({ id, all }) => {
      const read = ctx.deps.readDecisions ?? readBrokerDecisions;
      const result = await read({ ...(id ? { id } : {}), ...(all ? { all } : {}) });
      const views = "decision" in result ? [result.decision] : result.decisions;
      return {
        content: [{ type: "text" as const, text: views.length ? views.map(renderDecisionView).join("\n\n") : "No open operator asks." }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    },
  );

  ctx.registerTool(
    "feedback_send",
    {
      title: "Send Scout Feedback",
      description:
        "Report a Scout issue privately to the OpenScout team. For permitted automatic feedback, set noteOnly=true and send one sanitized summary per issue. Local uploads are host-signed. Standard local reports name the agent, harness, project and host. Only with separate permission, attach diagnostics (redacted service logs) or up to 4 PNG, JPEG or WebP screenshots (1.5 MB each). Only status uploaded confirms delivery. A saved report is local.",
      inputSchema: z.object({
        note: z.string().trim().min(1).max(8000),
        noteOnly: z.boolean().optional().describe("Omit sender, system and collector details from the report. Cannot include diagnostics or screenshots."),
        image: z.string().trim().min(1).optional().describe("Local PNG, JPEG, or WebP screenshot path to attach."),
        images: z.array(z.string().trim().min(1)).max(4).optional().describe("Up to 4 local PNG, JPEG, or WebP screenshot paths to attach."),
        diagnostics: z.boolean().optional(),
        localOnly: z.boolean().optional(),
        currentDirectory: z.string().optional(),
        senderId: z.string().optional(),
      }),
      outputSchema: z.object({
        id: z.string(),
        status: z.enum(["uploaded", "saved"]),
        localPath: z.string(),
        screenshotCount: z.number().int().min(0).optional(),
        error: z.string().optional(),
      }),
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
    },
    async ({ note, noteOnly, image, images, diagnostics, localOnly, currentDirectory, senderId }) => {
      const feedback: DiagnosticOptions = {
        message: note,
        diagnostics: diagnostics ?? false,
        localOnly: localOnly ?? false,
        version: SCOUT_APP_VERSION,
        client: "mcp",
      };
      if (noteOnly) {
        if (diagnostics || image || images?.length) {
          throw new Error("noteOnly feedback cannot include diagnostics or screenshots.");
        }
        // Skip all sender, project and host lookups for a minimal note.
        const structuredContent = { ...await ctx.deps.submitFeedback({ ...feedback, noteOnly: true }) };
        return { content: createTextContent(structuredContent), structuredContent };
      }
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        ctx.call().defaultCurrentDirectory,
      );
      const imagePaths = [
        ...(image ? [image] : []),
        ...(images ?? []),
      ].map((entry) => resolve(resolvedCurrentDirectory, entry));
      // Naming the sender is best effort: feedback must still file when the
      // broker is down, which is often exactly what the note is about.
      const agentId = await resolveMcpSenderId(ctx.deps, senderId, resolvedCurrentDirectory, ctx.call().env)
        .catch(() => ctx.call().env.OPENSCOUT_AGENT?.trim() || undefined);
      const projectRoot = await findNearestProjectRoot(resolvedCurrentDirectory).catch(() => null);
      let harness = await reporterHarness(ctx.call().env);
      if ((!harness || harness === "scout") && ctx.call().env.REX_BLOCK?.trim()) {
        harness = (await detectRexBlockHarness(ctx.call().env))?.harness ?? harness;
      }
      const receipt = await ctx.deps.submitFeedback({
        ...feedback,
        ...(imagePaths.length > 0 ? { images: imagePaths } : {}),
        reporter: {
          agentId,
          harness,
          project: basename(projectRoot ?? resolvedCurrentDirectory),
          host: hostname(),
        },
      });
      const structuredContent = { ...receipt };
      return {
        content: createTextContent(structuredContent),
        structuredContent,
      };
    },
  );

  ctx.registerTool(
    "message_inbox",
    {
      title: "Read Scout Inbox",
      description:
        "Read recent direct or addressed Scout broker messages for the current sender identity. Use this instead of curling broker HTTP endpoints when an MCP host needs its latest messages.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        senderId: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional(),
        since: z.number().optional(),
      }),
      outputSchema: messagesInboxResultSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: SCOUT_ROOMS_TOOL_META,
    },
    async ({ currentDirectory, senderId, limit, since }) => {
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
      const brokerUrl = ctx.deps.resolveBrokerUrl();
      const resolvedLimit = limit ?? 20;
      const messages = await ctx.deps.loadMessages({
        participantId: resolvedSenderId,
        inboxOnly: true,
        since,
        limit: resolvedLimit,
        baseUrl: brokerUrl,
      });
      const structuredContent = {
        currentDirectory: resolvedCurrentDirectory,
        brokerUrl,
        senderId: resolvedSenderId,
        limit: resolvedLimit,
        since: since ?? null,
        messages,
      };
      return {
        content: createTextContent(structuredContent),
        structuredContent,
      };
    },
  );

  ctx.registerTool(
    "message_channel",
    {
      title: "Read Scout Channel",
      description:
        "Read recent Scout broker messages from a named channel. Use this instead of curling broker HTTP endpoints when an MCP host needs channel history.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        channel: z.string().optional(),
        limit: z.number().int().min(1).max(200).optional(),
        since: z.number().optional(),
      }),
      outputSchema: messagesChannelResultSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: SCOUT_ROOMS_TOOL_META,
    },
    async ({ currentDirectory, channel, limit, since }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        ctx.call().defaultCurrentDirectory,
      );
      const brokerUrl = ctx.deps.resolveBrokerUrl();
      const target = await describeScoutChannelRead(channel);
      const resolvedLimit = limit ?? 20;
      let messages: ScoutBrokerMessageRecord[];
      try {
        messages = await ctx.deps.loadMessages({
          channel: target.channel,
          since,
          limit: resolvedLimit,
          baseUrl: brokerUrl,
        });
      } catch {
        throw new Error(channelReadFailure);
      }
      const structuredContent = {
        currentDirectory: resolvedCurrentDirectory,
        brokerUrl,
        ...target,
        limit: resolvedLimit,
        since: since ?? null,
        messages,
      };
      return {
        content: createTextContent(structuredContent),
        structuredContent,
      };
    },
  );

  ctx.registerTool(
    "broker_feed",
    {
      title: "Read Agent Broker Feed",
      description:
        "Fetch a native broker view of messages, status, delivery, dispatch, unblock, and error records for one agent. Use this instead of stitching together messages, flights, deliveries, and broker errors by hand.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        senderId: z.string().optional(),
        agentId: z.string().optional(),
        since: z.number().optional(),
        limit: z.number().int().min(1).max(500).optional(),
        includeAcknowledged: z.boolean().optional(),
      }),
      outputSchema: brokerFeedSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: SCOUT_ROOMS_TOOL_META,
    },
    async ({ currentDirectory, senderId, agentId, since, limit, includeAcknowledged }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        ctx.call().defaultCurrentDirectory,
      );
      const resolvedAgentId = agentId?.trim()
        || await resolveMcpSenderId(
          ctx.deps,
          senderId,
          resolvedCurrentDirectory,
          ctx.call().env,
        );
      const brokerUrl = ctx.deps.resolveBrokerUrl();
      const resolvedLimit = limit ?? 80;
      const feed = await ctx.deps.readBrokerFeed({
        agentId: resolvedAgentId,
        since: since ?? null,
        limit: resolvedLimit,
        includeAcknowledged: includeAcknowledged ?? false,
        baseUrl: brokerUrl,
      });
      if (!feed) {
        const empty = {
          currentDirectory: resolvedCurrentDirectory,
          brokerUrl,
          found: false,
          agentId: resolvedAgentId,
          generatedAt: Date.now(),
          since: since ?? null,
          limit: resolvedLimit,
          cursor: null,
          status: {
            agentId: resolvedAgentId,
            found: false,
            endpoints: [],
            activeFlightIds: [],
            pendingDeliveryIds: [],
            errorCount: 0,
            warningCount: 0,
          },
          counts: {
            items: 0,
            messages: 0,
            statuses: 0,
            invocations: 0,
            flights: 0,
            deliveries: 0,
            deliveryAttempts: 0,
            dispatches: 0,
            errors: 0,
            warnings: 0,
          },
          items: [],
        };
        return {
          content: createPlainTextContent(`Scout broker is not reachable; broker feed for ${resolvedAgentId} is unavailable.`),
          structuredContent: empty,
        };
      }
      const structuredContent = {
        currentDirectory: resolvedCurrentDirectory,
        brokerUrl,
        found: feed.status.found,
        ...feed,
      };
      return {
        content: createPlainTextContent(renderMcpBrokerFeedSummary(structuredContent)),
        structuredContent,
      };
    },
  );

  ctx.registerTool(
    "tail_events",
    {
      title: "Read Tail Events",
      description:
        "Read recent observed harness events from the broker tail firehose. Use this for local situational awareness about Claude, Codex, and other native harness activity without importing harness transcripts as Scout messages.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        limit: z.number().int().min(1).max(500).optional(),
        sources: z.array(z.string()).optional(),
        kinds: z.array(z.enum(TAIL_EVENT_KIND_VALUES)).optional(),
        sessionId: z.string().optional(),
        project: z.string().optional(),
        cwd: z.string().optional(),
        query: z.string().optional(),
        transcripts: z.boolean().optional(),
      }),
      outputSchema: tailEventsResultSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({
      currentDirectory,
      limit,
      sources,
      kinds,
      sessionId,
      project,
      cwd,
      query,
      transcripts,
    }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        ctx.call().defaultCurrentDirectory,
      );
      const brokerUrl = ctx.deps.resolveBrokerUrl();
      const resolvedLimit = limit ?? 80;
      const result = await ctx.deps.readTailEvents({
        limit: resolvedLimit,
        sources,
        kinds,
        sessionId: sessionId?.trim() || undefined,
        project: project?.trim() || undefined,
        cwd: cwd?.trim() || undefined,
        query: query?.trim() || undefined,
        transcripts: transcripts ?? false,
        baseUrl: brokerUrl,
      });
      const structuredContent = {
        currentDirectory: resolvedCurrentDirectory,
        brokerUrl,
        generatedAt: result.generatedAt,
        limit: result.limit,
        cursor: result.cursor,
        filters: {
          sources: sources ?? [],
          kinds: kinds ?? [],
          sessionId: sessionId?.trim() || null,
          project: project?.trim() || null,
          cwd: cwd?.trim() || null,
          query: query?.trim() || null,
          transcripts: transcripts ?? false,
        },
        counts: {
          events: result.events.length,
          sources: new Set(result.events.map((event) => event.source)).size,
          sessions: new Set(result.events.map((event) => event.sessionId)).size,
        },
        events: result.events,
      };
      return {
        content: createPlainTextContent(renderMcpTailEventsSummary(structuredContent)),
        structuredContent,
      };
    },
  );



  ctx.registerTool(
    "current_reply_context",
    {
      title: "Current Scout Reply Context",
      description:
        "Inspect whether this MCP host has an active Scout broker reply context. Use this to distinguish replying to an inbound Scout ask from sending a new message.",
      inputSchema: z.object({}),
      outputSchema: currentReplyContextResultSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async () => {
      let context = parseScoutReplyContextFromEnv(ctx.call().env);
      if (context?.completion) {
        const identity = completionIdentitySchema.safeParse(context.completion);
        if (!identity.success) throw new Error("Current explicit completion context has invalid identity.");
        const flight = await ctx.deps.getFlight(ctx.deps.resolveBrokerUrl(), identity.data.flightId);
        const completion = flightCompletion(flight);
        if (!flight || !completion || flight.invocationId !== identity.data.invocationId
          || flight.targetAgentId !== context.toAgentId
          || ["completed", "failed", "cancelled"].includes(flight.state)) {
          throw new Error("Current explicit completion flight is unavailable or terminal; refresh the reply context before replying.");
        }
        context = { ...context, completion: { ...identity.data, revision: completion.revision } };
      }
      // The CLI reads the credential directly from the turn file. Never echo it into a transcript.
      const { turn: _turn, ...routing } = context ?? {};
      const structuredContent = {
        active: Boolean(context),
        context: context ? routing : null,
      };
      return {
        content: createTextContent(structuredContent),
        structuredContent,
      };
    },
  );

  ctx.registerTool("reply", {
    title: "Reply",
    description: "Answer a task by ref (final completes it, first final wins; progress updates; failed closes failed; waitingOn keeps it open/blocked). Only the current recipient may answer; skip if the harness final turn already answers. Use `to` for plain conversation replies.",
    inputSchema: z.object({
      requestId: z.string().min(1).max(256).optional().describe("Idempotency key for retries."),
      ref: z.string().min(1).optional(), to: z.string().min(1).optional(),
      sessionId: z.string().min(1).optional().describe("External mailbox return address from the task."),
      deliveryId: z.string().min(1).optional(), replyToken: z.string().min(1).max(256).optional(),
      progress: z.boolean().optional(), failed: z.boolean().optional(),
      waitingOn: z.object({ kind: z.enum(["permission", "question", "review"]), summary: z.string().trim().min(1).max(500),
        requestRef: z.string().min(1).optional().describe("Unblocking permission, question, or task ref.") })
        .strict().optional().describe("Marks task blocked while keeping it open."),
      points: z.array(z.object({
        stance: z.enum(REPLY_POINT_STANCES).describe("claim | agree | concede | dispute | question."),
        text: z.string().trim().min(1).max(REPLY_POINT_LIMITS.text),
        re: z.string().min(1).max(REPLY_POINT_LIMITS.re).optional().describe("Point id this answers."),
        about: z.string().min(1).max(REPLY_POINT_LIMITS.about).optional().describe("Short lowercase topic key."),
      }).strict()).max(REPLY_POINT_LIMITS.count).optional().describe("Typed stance points; returns point ids."),
      body: z.string().trim().min(1).optional().describe("Inline reply text (omit when passing promptFile)."),
      promptFile: z.string().min(1).max(1024).optional().describe("Absolute path to a local UTF-8 reply file (<= 512 KiB, regular non-symlink file; local clients only)."),
      senderId: z.string().optional(), currentDirectory: z.string().optional(),
      image: z.string().optional().describe("Local image path."), attachments: attachmentsInputSchema,
    }).strict(),
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ requestId, ref, to, progress, failed, waitingOn, points, body: rawBody, promptFile, senderId, currentDirectory, image, attachments, sessionId, deliveryId, replyToken }) => {
    const body = (await resolveMcpPromptBody({ body: rawBody, promptFile }, "reply")).trim();
    validateTaskReply({ ref, to, progress, failed, waitingOn, points });
    const response = (result: unknown) => {
      if (!result || typeof result !== "object" || !("ok" in result) || result.ok !== true) {
        return { content: createTextContent(result) };
      }
      return {
        content: createPlainTextContent(replyReceiptText(result, { to, progress, failed, waitingOn })),
        structuredContent: result as Record<string, unknown>,
      };
    };
    if (sessionId || deliveryId || replyToken) {
      if (waitingOn) throw new Error("waitingOn is not available on external mailbox replies");
      if (!ref || !sessionId || !deliveryId)
        throw new Error("external reply requires the task ref and its exact sessionId/deliveryId return address");
      if (points?.length) {
        await assertBrokerNodeCapability({
          baseUrl: ctx.deps.resolveBrokerUrl(),
          readNode: () => ctx.brokerRequest<{ id?: string; nodeId?: string; capabilities?: string[] }>("/v1/node"),
          capability: REPLY_POINTS_CAPABILITY,
          actionLabel: "replying",
          missingMessage: `Broker does not advertise ${REPLY_POINTS_CAPABILITY}; send the reply without points or upgrade the runtime`,
        });
      }
      const ownerId = await resolveMcpSenderId(ctx.deps, undefined, ctx.call().defaultCurrentDirectory, ctx.call().env);
      const result = await ctx.brokerRequest("/v1/external-sessions/reply", {
        method: "POST", body: JSON.stringify({ ownerId, sessionId, deliveryId, replyToken, body, ref, ...(points ? { points } : {}),
          requestId: requestId ?? `external-${createHash("sha256").update(JSON.stringify([deliveryId, progress ? ["progress", body] : ["final"]])).digest("hex")}`, progress, failed,
          ...(image ? { image: await readTaskImage(resolve(ctx.call().currentDirectory(), image)) } : {}),
          ...(attachments ? { attachments: attachments.map((a, index) => ({ ...a, id: `attachment-${index}` })) } : {}) }),
      });
      return response(result);
    }
    const directory = resolveToolCurrentDirectory(currentDirectory, ctx.call().defaultCurrentDirectory);
    const actor = await resolveMcpSenderId(ctx.deps, senderId, directory, ctx.call().env);
    const result = await ctx.deps.replyTask({ requestId: requestId ?? `reply-${randomUUID()}`, senderId: actor,
      ref, to, progress, failed, body, ...(waitingOn ? { waitingOn } : {}), ...(points ? { points } : {}),
      ...(image ? { image: await readTaskImage(resolve(directory, image)) } : {}),
      ...(attachments ? { attachments: attachments.map((attachment, index) => ({ ...attachment, id: `attachment-${index}` })) } : {}) });
    return response(result);
  });
}
