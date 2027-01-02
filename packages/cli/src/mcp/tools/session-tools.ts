import { currentSessionAttachResultSchema } from "../schemas.ts";
import {
  resolveMcpSenderId,
  createPlainTextContent,
  resolveCurrentCodexThreadId,
  resolveToolCurrentDirectory,
} from "../helpers.ts";
import type { McpServerContext } from "../context.ts";
import { SCOUT_RADAR_TOOL_META } from "../mcp-apps.ts";
import { resolve } from "node:path";
import { OBSERVED_SESSION_BRIEF_SCHEMA, OBSERVED_SESSION_FLEET_RADAR_SCHEMA, OBSERVED_SESSION_RADAR_SCHEMA } from "@openscout/protocol";
import * as z from "zod/v4";
import { deferred, lazyCall } from "../lazy.ts";
import { parseRadarSinceSeconds, resolveRadarProjectFilter } from "../../lib/core/radar-filters.ts";

const runtimeRead = deferred(() => import("../../lib/core/runtime-read.ts"));
const readObservedSessionBrief = lazyCall(runtimeRead, "readObservedSessionBrief");
const readObservedSessionFleetRadar = lazyCall(runtimeRead, "readObservedSessionFleetRadar");
const readObservedSessionRadar = lazyCall(runtimeRead, "readObservedSessionRadar");
const renderObservedSessionBrief = lazyCall(() => import("../../lib/ui/terminal/peek.ts"), "renderObservedSessionBrief");
const renderObservedSessionFleetRadar = lazyCall(() => import("../../lib/ui/terminal/radar.ts"), "renderObservedSessionFleetRadar");
const renderSessionRadarText = lazyCall(() => import("../radar-text.ts"), "renderSessionRadarText");

export function registerExternalSessionTools(ctx: McpServerContext): void {
  const EXTERNAL_SESSION_TOOL_TITLES = {
    attach: "Attach External Session",
    get: "Get External Session",
    poll: "Poll External Session",
    ack: "Acknowledge External Session Item",
  } as const;

  // The hosted bridge pins resolveSenderId to the authenticated OAuth identity.
  // Never accept ownerId, API credentials, provider URLs or agentId from this tool.
  for (const operation of ["attach", "get", "poll", "ack"] as const) {
    ctx.registerTool(`session_${operation}`, {
      title: EXTERNAL_SESSION_TOOL_TITLES[operation],
      description: operation === "attach"
        ? "Attach your existing conversation to an isolated MCP mailbox (default, no extra credentials). Returns sessionId for exact asks and replyToSessionId. Optional connectionId selects an operator-configured provider API instead. Native identity is caller-asserted for polling; this never starts or wakes a host."
        : operation === "poll" ? "Read this session mailbox with bounded pagination. Polling does not execute work or wake a host. Work remains listed until replied; never re-execute acknowledged work. Restart pagination without a cursor on each polling cycle."
        : operation === "ack" ? "Acknowledge receipt of a mailbox item. This does not complete work; use reply with the task ref for the final answer. Acknowledged result notifications leave the mailbox."
        : "Inspect your attached external session and return transport.",
      inputSchema: z.object(operation === "attach"
        ? { connectionId: z.string().min(1).optional(), nativeSessionId: z.string().min(1).max(512) }
        : operation === "get" ? { sessionId: z.string().min(1) }
        : operation === "poll" ? { sessionId: z.string().min(1), cursor: z.string().max(256).optional(), limit: z.number().int().min(1).max(50).optional() }
        : operation === "ack" ? { sessionId: z.string().min(1), deliveryId: z.string().min(1) }
        : { sessionId: z.string().min(1), deliveryId: z.string().min(1), replyToken: z.string().min(1).max(256).optional(), body: z.string().min(1).max(100_000) }),
      annotations: { readOnlyHint: operation === "get" || operation === "poll", idempotentHint: true, destructiveHint: false, openWorldHint: operation === "attach" },
    }, async (input) => {
      const ownerId = await resolveMcpSenderId(ctx.deps, undefined, ctx.call().defaultCurrentDirectory, ctx.call().env);
      const result = await ctx.brokerRequest(`/v1/external-sessions/${operation}`, { method: "POST", body: JSON.stringify({ ...input, ownerId }) });
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }] };
    });
  }
}

export function registerSessionAttachCurrentTool(ctx: McpServerContext): void {
  ctx.registerTool(
    "session_attach_current",
    {
      title: "Attach Current Session",
      description:
        "Attach the live harness session (Codex, Antigravity, or tmux/Ghostty TUI) to a Scout address so incoming asks land in this session without spawning a replacement.",
      inputSchema: z.object({
        currentDirectory: z.string().optional(),
        projectPath: z.string().optional(),
        conversationId: z.string().optional().describe("Antigravity conversation ID (optional if ANTIGRAVITY_CONVERSATION_ID is set)."),
        agentId: z.string().optional(),
        alias: z.string().optional(),
        displayName: z.string().optional(),
      }),
      outputSchema: currentSessionAttachResultSchema,
      annotations: {
        readOnlyHint: false,
        idempotentHint: false,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async ({ currentDirectory, projectPath, conversationId, agentId, alias, displayName }) => {
      const resolvedCurrentDirectory = resolveToolCurrentDirectory(
        currentDirectory,
        ctx.call().defaultCurrentDirectory,
      );
      const common = {
        currentDirectory: resolvedCurrentDirectory,
        projectRoot: projectPath?.trim() ? resolve(projectPath.trim()) : undefined,
        agentId: agentId?.trim() || undefined,
        alias: alias?.trim() || undefined,
        displayName: displayName?.trim() || undefined,
      };
      if (ctx.call().env.CODEX_THREAD_ID?.trim()) {
        const externalSessionId = resolveCurrentCodexThreadId(ctx.call().env);
        const attached = await ctx.deps.attachCurrentLocalSession({
          ...common,
          externalSessionId,
          transport: "codex_app_server",
        });
        const structuredContent = {
          currentDirectory: resolvedCurrentDirectory,
          externalSessionId,
          transport: "codex_app_server" as const,
          agentId: attached.agentId,
          selector: attached.selector ?? null,
          endpointId: attached.endpointId,
          sessionId: attached.sessionId,
        };
        return {
          content: createPlainTextContent(
            `Current Codex session attached as ${attached.selector ?? attached.agentId}.`,
          ),
          structuredContent,
        };
      }

      const antigravityConversationId = conversationId?.trim() || ctx.call().env.ANTIGRAVITY_CONVERSATION_ID?.trim();
      if (antigravityConversationId) {
        const attached = await ctx.deps.attachCurrentLocalSession({
          ...common,
          externalSessionId: antigravityConversationId,
          transport: "antigravity_acp",
        });
        const structuredContent = {
          currentDirectory: resolvedCurrentDirectory,
          externalSessionId: antigravityConversationId,
          transport: "antigravity_acp" as const,
          harness: "antigravity",
          agentId: attached.agentId,
          selector: attached.selector ?? null,
          endpointId: attached.endpointId,
          sessionId: attached.sessionId,
        };
        return {
          content: createPlainTextContent(
            `Current Antigravity session attached as ${attached.selector ?? attached.agentId}.`,
          ),
          structuredContent,
        };
      }

      const detection = await ctx.deps.detectCurrentLiveTerminalSession();
      if (!detection.ok) {
        throw new Error(
          `This session cannot be attached: ${detection.detail}`
            + (detection.reason === "no_surface"
              ? " Run the harness inside tmux, Ghostty, or Rex to make it reachable in place."
              : ""),
        );
      }
      const live = detection.session;
      const surfaceLabel = live.surface.backend === "tmux"
        ? `tmux pane ${live.surface.pane} (${live.surface.session})`
        : live.surface.backend === "rex"
          ? `Rex block ${live.surface.blockId} (${live.surface.sessionId})`
          : `Ghostty terminal ${live.surface.terminalId}`;
      const attached = await ctx.deps.attachCurrentLocalSession({
        ...common,
        externalSessionId: live.nativeSessionId ?? "",
        transport: live.surface.backend,
        liveTerminal: live,
      });
      const structuredContent = {
        currentDirectory: resolvedCurrentDirectory,
        externalSessionId: live.nativeSessionId ?? "",
        transport: live.surface.backend,
        harness: live.harness,
        surface: surfaceLabel,
        agentId: attached.agentId,
        selector: attached.selector ?? null,
        endpointId: attached.endpointId,
        sessionId: attached.sessionId,
      };
      return {
        content: createPlainTextContent(
          `Current ${live.harness} session attached as ${attached.selector ?? attached.agentId}; `
            + `asks are typed into ${surfaceLabel}.`,
        ),
        structuredContent,
      };
    },
  );
}

export function registerSessionRadarTools(ctx: McpServerContext): void {
  const observedSessionIdentitySchema = z.object({
    nodeId: z.string(),
    harness: z.string(),
    nativeSessionId: z.string(),
  });

  const observedSessionLinkSchema = z.object({
    kind: z.enum(["agent", "conversation", "terminal"]),
    id: z.string(),
  });

  const observedSessionActivitySchema = z.object({
    state: z.enum(["working", "waiting_for_approval", "idle", "errored", "unknown"]),
    lastActivityAt: z.number().nullable(),
    ageSeconds: z.number().nullable(),
    activeTool: z.string().nullable(),
  });

  const observedSessionSourceSchema = z.object({
    harness: z.string(),
    availability: z.enum(["not_scanned", "available", "unavailable", "unknown"]),
    processes: z.enum(["not_scanned", "available", "unavailable", "unknown"]),
  });

  const radarDeliverySchema = z.object({
    via: z.enum(["claude-channel", "claude-attach"]).nullable(),
    state: z.enum(["idle", "busy", "blocked", "unknown", "conflict", "unavailable"]),
  }).optional();

  const observedSessionFleetSessionSchema = z.object({
    delivery: radarDeliverySchema,
    host: z.string(),
    local: z.boolean(),
    identity: observedSessionIdentitySchema,
    links: z.array(observedSessionLinkSchema),
    handle: z.string(),
    title: z.string().nullable(),
    cwd: z.string().nullable(),
    repoName: z.string().nullable(),
    branch: z.string().nullable(),
    activity: observedSessionActivitySchema,
    goal: z.string().nullable(),
    headline: z.string().nullable(),
    files: z.array(z.string()),
    changedFileCount: z.number(),
    hasBlocker: z.boolean(),
    blockers: z.array(z.string()),
    approval: z.string().nullable(),
    parentSessionId: z.string().nullable(),
    subagentId: z.string().nullable(),
    agentNickname: z.string().nullable(),
    model: z.string().nullable().optional(),
  });

  const observedSessionFleetParentRefSchema = z.object({
    host: z.string(),
    local: z.boolean(),
    nodeId: z.string(),
    harness: z.string(),
    nativeSessionId: z.string(),
    handle: z.string(),
    state: z.enum(["working", "waiting_for_approval", "idle", "errored", "unknown", "unseen"]),
    title: z.string().nullable(),
    repoName: z.string().nullable(),
    branch: z.string().nullable(),
  });

  const observedSessionFleetFinishedGroupSchema = z.object({
    session: observedSessionFleetSessionSchema.nullable(),
    parent: observedSessionFleetParentRefSchema.nullable(),
    subagents: z.array(observedSessionFleetSessionSchema),
  });

  const observedSessionFleetCantSeeSchema = z.object({
    host: z.string(),
    nodeId: z.string(),
    local: z.boolean(),
    kind: z.enum(["unreachable", "refused", "partial", "not_scanned", "unavailable", "truncated"]),
    why: z.string(),
    missing: z.array(z.string()).optional(),
    fix: z.string(),
    fixOn: z.enum(["this machine", "that machine"]),
    then: z.string().optional(),
  });

  const observedSessionFleetMachineSummarySchema = z.object({
    host: z.string(),
    nodeId: z.string(),
    local: z.boolean(),
    status: z.enum(["ok", "partial", "unavailable"]),
    availability: z.enum(["not_scanned", "available", "unavailable", "unknown", "partial"]).nullable(),
    scannedAt: z.number().nullable(),
    returned: z.number(),
    totalMatched: z.number(),
    truncated: z.boolean(),
  });

  const observedSessionRadarSchema = z.object({
    schema: z.enum([OBSERVED_SESSION_RADAR_SCHEMA, OBSERVED_SESSION_FLEET_RADAR_SCHEMA]),
    scannedAt: z.number().nullable(),
    // Single-machine radar fields (`scout.session-radar/v1`)
    nodeId: z.string().optional(),
    availability: z.enum(["not_scanned", "available", "unavailable", "unknown", "partial"]).optional(),
    sources: z.array(observedSessionSourceSchema).optional(),
    totalMatched: z.number().optional(),
    truncated: z.boolean().optional(),
    sessions: z.array(
      z.object({
        identity: observedSessionIdentitySchema,
        links: z.array(observedSessionLinkSchema),
        title: z.string().nullable(),
        cwd: z.string().nullable(),
        repoName: z.string().nullable(),
        branch: z.string().nullable(),
        activity: observedSessionActivitySchema,
        headline: z.string().nullable(),
        delivery: radarDeliverySchema,
        changedFileCount: z.number(),
        hasBlocker: z.boolean(),
        goal: z.string().nullable().optional(),
        blockers: z.array(z.string()).optional(),
        files: z.array(z.string()).optional(),
        parentSessionId: z.string().nullable().optional(),
        subagentId: z.string().nullable().optional(),
        agentNickname: z.string().nullable().optional(),
        model: z.string().nullable().optional(),
      }),
    ).optional(),
    // Cross-machine fleet radar fields (`scout.session-fleet-radar/v1`, when `allHosts: true`)
    perMachineLimit: z.number().optional(),
    machines: z.array(observedSessionFleetMachineSummarySchema).optional(),
    waitingOnOperator: z.array(observedSessionFleetSessionSchema).optional(),
    workingNow: z.array(observedSessionFleetSessionSchema).optional(),
    recentlyFinished: z.array(observedSessionFleetFinishedGroupSchema).optional(),
    cantSee: z.array(observedSessionFleetCantSeeSchema).optional(),
  });

  const observedSessionBriefSchema = z.object({
    schema: z.literal(OBSERVED_SESSION_BRIEF_SCHEMA),
    identity: observedSessionIdentitySchema,
    links: z.array(observedSessionLinkSchema),
    title: z.string().nullable(),
    cwd: z.string().nullable(),
    model: z.string().nullable().optional(),
    activity: observedSessionActivitySchema,
    workspace: z.object({
      available: z.boolean(),
      repoRoot: z.string().nullable(),
      repoName: z.string().nullable(),
      branch: z.string().nullable(),
      headCommit: z.string().nullable(),
      dirtyFiles: z.array(z.string()),
      changedCount: z.number(),
      ahead: z.number().nullable(),
      behind: z.number().nullable(),
    }),
    goal: z.string().nullable(),
    latestIntent: z.string().nullable(),
    recentActions: z.array(
      z.object({
        kind: z.enum(["command", "file_change", "tool_call", "subagent", "other"]),
        tool: z.string(),
        target: z.string().nullable(),
        status: z.enum(["running", "completed", "failed"]),
        at: z.number().nullable(),
      }),
    ),
    touchedFiles: z.array(
      z.object({
        path: z.string(),
        state: z.enum(["read", "modified"]),
        touches: z.number(),
        lastTouchedAt: z.number().nullable(),
      }),
    ),
    blockers: z.array(z.string()),
    coverage: z.object({
      transcriptBytes: z.number(),
      headTailTruncated: z.boolean(),
      gitAvailable: z.boolean(),
      redacted: z.literal(true),
      scannedAt: z.number(),
    }),
  });

  ctx.registerTool(
    "session_radar",
    {
      title: "Read Live Session Radar",
      description:
        "Non-interrupting live radar of observed harness sessions on this host, another mesh host (`on`), or all hosts (`allHosts: true`): answers \"what is going on with X?\" / \"catch me up on project Y\" and renders the interactive Scout Radar card inline on MCP Apps hosts (keep text beside the card to one short sentence instead of repeating the table). Default window: active + last 2h. Pass any returned session id to `session_peek`; continue one via ask with targetSessionId. For older conversation content, run `scout search query \"<topic>\"`.",
      inputSchema: z.object({
        on: z.string().trim().min(1).max(256).optional().describe("Mesh host name/node id (mutually exclusive with allHosts)."),
        allHosts: z.boolean().optional().describe("Scan all visible mesh hosts live (mutually exclusive with on)."),
        project: z.string().trim().min(1).max(4096).optional().describe("Repo path, basename, or cross-repo touched worktree filter."),
        query: z.string().trim().min(1).max(300).optional().describe("Filter and rank by topic, file path, turn milestone, or agent/subagent attribution."),
        model: z.string().trim().min(1).max(96).optional().describe("Filter by recorded model substring (e.g. 'astra', 'opus')."),
        activeOnly: z.boolean().optional().describe("Only active or blocked sessions."),
        since: z.string().trim().min(2).max(32).optional().describe("Recency window, e.g. '30m', '2h' (default), '24h', '7d'."),
        all: z.boolean().optional().describe("Disable recency window (return historical up to limit)."),
        limit: z.number().int().min(1).max(100).optional().describe("Max sessions per host (default 25; 8 with allHosts)."),
      }),
      outputSchema: observedSessionRadarSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: SCOUT_RADAR_TOOL_META,
    },
    async ({ on, allHosts, project, query, model, activeOnly, since, all, limit }) => {
      if (allHosts && on !== undefined) {
        throw new Error("allHosts cannot be combined with on");
      }
      if (all && since !== undefined) {
        throw new Error("all cannot be combined with since");
      }
      const maxAgeSeconds = since !== undefined ? parseRadarSinceSeconds(since) : undefined;
      const resolvedProject = project
        ? (on || allHosts ? project.trim() : resolveRadarProjectFilter(project, ctx.call().defaultCurrentDirectory))
        : undefined;
      if (allHosts) {
        const fleet = await (ctx.deps.readSessionFleetRadar ?? ((input) => readObservedSessionFleetRadar({ env: ctx.call().env }, input)))({
          ...(resolvedProject !== undefined ? { project: resolvedProject } : {}),
          ...(query !== undefined ? { query } : {}),
          ...(model !== undefined ? { model } : {}),
          ...(activeOnly !== undefined ? { activeOnly } : {}),
          ...(all ? { all: true } : {}),
          ...(maxAgeSeconds !== undefined ? { maxAgeSeconds } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        return {
          content: createPlainTextContent(await renderObservedSessionFleetRadar(fleet)),
          structuredContent: fleet,
        };
      }
      const radar = await (ctx.deps.readSessionRadar ?? ((input) => readObservedSessionRadar({ env: ctx.call().env }, input)))({
        ...(on !== undefined ? { on } : {}),
        ...(resolvedProject !== undefined ? { project: resolvedProject } : {}),
        ...(query !== undefined ? { query } : {}),
        ...(model !== undefined ? { model } : {}),
        ...(activeOnly !== undefined ? { activeOnly } : {}),
        ...(all ? { all: true } : {}),
        ...(maxAgeSeconds !== undefined ? { maxAgeSeconds } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
      return {
        content: createPlainTextContent(await renderSessionRadarText(radar)),
        structuredContent: radar,
      };
    },
  );

  ctx.registerTool(
    "session_peek",
    {
      title: "Peek Live Session Brief",
      description:
        "Read a one-time, bounded, redacted brief without interrupting the session (state, git footprint, goal, recent actions, blockers). Each call creates a new result. Use on demand. For ongoing tasks, wait in the background instead of polling Peek. Use a radar or search hit to answer \"what happened in that session?\"; continue the session via ask with targetSessionId. Pass `ref` or exact (`nodeId`, `harness`, `nativeSessionId`).",
      inputSchema: z.object({
        on: z.string().trim().min(1).max(256).optional().describe("Mesh host name/node id (canonical refs auto-route)."),
        ref: z.string().trim().min(1).max(1024).optional().describe("Observed session id, linked agent id, or <nodeId>/<harness>/<nativeSessionId>."),
        nodeId: z.string().trim().min(1).max(1024).optional().describe("Node id for exact tuple or narrowing ref."),
        harness: z.string().trim().min(1).max(1024).optional().describe("Harness name (claude, codex, pi, etc.)."),
        nativeSessionId: z.string().min(1).max(1024).optional().describe("Exact native session id (requires nodeId + harness; exclusive with ref)."),
      }),
      outputSchema: observedSessionBriefSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: SCOUT_RADAR_TOOL_META,
    },
    async ({ on, ref, nodeId, harness, nativeSessionId }) => {
      const brief = await (ctx.deps.readSessionBrief ?? ((input) => readObservedSessionBrief({ env: ctx.call().env }, input)))({
        ...(on !== undefined ? { on } : {}),
        ...(ref !== undefined ? { ref } : {}),
        ...(nodeId !== undefined ? { nodeId } : {}),
        ...(harness !== undefined ? { harness } : {}),
        ...(nativeSessionId !== undefined ? { nativeSessionId } : {}),
      });
      return {
        content: createPlainTextContent(await renderObservedSessionBrief(brief)),
        structuredContent: brief,
      };
    },
  );
}
