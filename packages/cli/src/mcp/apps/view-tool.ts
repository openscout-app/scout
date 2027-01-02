/**
 * Unified `view` MCP tool (`scout.view/v1`) + app-only `scout_view_snapshot`.
 *
 * Serves both named presets (`overview`, `board`, `radar`, `inbox`) and
 * composable Gen-UI `blocks[]` (`stack` or `split` layout) from one read-only
 * tool, projecting cleanly to SEP-1865 MCP Apps, A2UI v1.0 Basic Catalog, and
 * bounded Markdown text.
 */
import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  A2UI_MCP_META_KEY,
  BOARD_FILTERS,
  a2uiOffersBasicCatalog,
} from "@openscout/protocol";
import {
  SCOUT_VIEW_BLOCK_TYPES,
  SCOUT_VIEW_LAYOUTS,
  SCOUT_VIEW_MAX_BLOCKS,
  SCOUT_VIEW_PRESETS,
  SCOUT_VIEW_SCHEMA,
  a2uiMessagesForView,
  defaultScoutBlockTitle,
  defaultScoutViewTitle,
  formatScoutViewMarkdown,
  resolveScoutViewPresetBlocks,
  type ScoutViewBlockPayload,
  type ScoutViewBlockRequest,
  type ScoutViewPayload,
} from "@openscout/protocol/view-spec";
import * as z from "zod/v4";
import { deriveFlightLifecycle, type ScoutMcpAppsDependencies } from "../mcp-apps.ts";
import { deferred } from "../lazy.ts";

const checkpointReview = deferred(() => import("../checkpoint-review.ts"));
const verificationText = deferred(() => import("../verification.ts"));

const viewBlockInputSchema = z.object({
  type: z.enum(SCOUT_VIEW_BLOCK_TYPES).describe(
    "Block type: attention-strip | asks-list | board-list | session-list | decision-card | messages-list | checks-grid | handoff-card | show-list",
  ),
  title: z.string().trim().max(80).optional(),
  filter: z.enum(BOARD_FILTERS).optional().describe("board-list filter: ready | blocked | claimed"),
  boardId: z.string().trim().max(120).optional(),
  host: z.string().trim().max(120).optional().describe("session-list host name, or 'all' for every mesh host"),
  mode: z.enum(["local", "fleet", "hosts"]).optional(),
  channel: z.string().trim().max(120).optional(),
  workId: z.string().trim().max(200).optional(),
  limit: z.number().int().min(1).max(50).optional(),
});

export const viewInputSchema = z.object({
  preset: z.enum(SCOUT_VIEW_PRESETS).optional().describe(
    "Named preset view: overview (default) | board | radar | inbox. Omit when passing custom blocks.",
  ),
  title: z.string().trim().max(120).optional().describe("Heading for a composed brief."),
  layout: z.enum(SCOUT_VIEW_LAYOUTS).optional().describe("stack (default) or split (two columns on wide frames)."),
  blocks: z.array(viewBlockInputSchema).min(1).max(SCOUT_VIEW_MAX_BLOCKS).optional().describe(
    "Composable Gen-UI blocks (`scout.view/v1`). Supply 1–8 blocks to assemble a tailored cross-domain brief in one call.",
  ),
  filter: z.enum(BOARD_FILTERS).optional().describe("Board filter when preset is 'board' or 'overview'."),
  boardId: z.string().trim().max(120).optional().describe("Board id when preset is 'board'."),
  host: z.string().trim().max(120).optional().describe("Host filter or 'all' when preset is 'radar'."),
  mode: z.enum(["local", "fleet", "hosts"]).optional().describe("Radar mode when preset is 'radar'."),
  channel: z.string().trim().max(120).optional().describe("Channel filter when preset is 'inbox'."),
  limit: z.number().int().min(1).max(50).optional().describe("Maximum rows per list block."),
});

export type ViewToolInput = z.infer<typeof viewInputSchema>;

function asArray<T = Record<string, unknown>>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : [];
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

async function resolveBlock(
  deps: ScoutMcpAppsDependencies,
  spec: ScoutViewBlockRequest,
  index: number,
): Promise<ScoutViewBlockPayload> {
  const id = `b${index}`;
  const title = defaultScoutBlockTitle(spec.type, spec.title);
  const limit = spec.limit ?? 8;

  if (spec.type === "attention-strip") {
    const attention = deps.readAttention
      ? await deps.readAttention().catch(() => ({ needsYou: null, working: null, decisions: null }))
      : { needsYou: null, working: null, decisions: null };
    const parts = [
      typeof attention.needsYou === "number" ? `${attention.needsYou} waiting` : null,
      typeof attention.working === "number" ? `${attention.working} working` : null,
      typeof attention.decisions === "number" ? `${attention.decisions} open decision${attention.decisions === 1 ? "" : "s"}` : null,
    ].filter(Boolean);
    return {
      id,
      type: spec.type,
      title,
      summary: parts.length ? parts.join(" · ") : "Live attention counts unavailable.",
      data: { ...attention },
    };
  }

  if (spec.type === "asks-list") {
    const rawFlights = await deps.listRecentFlights(limit).catch(() => []);
    const flights = rawFlights.map((f) => {
      const life = deriveFlightLifecycle(f);
      return {
        id: f.id,
        workId: f.workId ?? null,
        title: f.title ?? null,
        prompt: f.prompt ?? null,
        summary: f.summary ?? null,
        targetAgentId: f.targetAgentId ?? null,
        startedAt: f.startedAt ?? null,
        completedAt: f.completedAt ?? null,
        workUrl: f.workUrl ?? null,
        followUrl: f.followUrl ?? null,
        phase: life.phase,
        terminal: life.terminal,
        canCancel: life.canCancel,
        harness: life.harness,
        host: life.host,
        durationMs: life.durationMs,
      };
    }).sort((a, b) => {
      const aRank = (a.terminal ? 0 : 1e15) + (a.completedAt ?? a.startedAt ?? 0);
      const bRank = (b.terminal ? 0 : 1e15) + (b.completedAt ?? b.startedAt ?? 0);
      return bRank - aRank;
    });
    const lines = flights.slice(0, Math.min(limit, 8)).map((f) => {
      const label = text(f.title) ?? text(f.prompt) ?? f.id;
      const phase = text(f.phase) ?? (f.terminal ? "done" : "running");
      return `- [${phase}] ${label}${f.targetAgentId ? ` (${f.targetAgentId})` : ""}`;
    });
    return {
      id,
      type: spec.type,
      title,
      summary: lines.length ? lines.join("\n") : "No recent asks.",
      data: { flights },
    };
  }

  if (spec.type === "board-list") {
    if (!deps.readBoard) {
      return { id, type: spec.type, title, summary: "Board is unavailable on this server.", data: { cards: [] } };
    }
    const board = await deps.readBoard({
      ...(spec.filter ? { filter: spec.filter } : {}),
      ...(spec.boardId ? { boardId: spec.boardId } : {}),
      limit,
    }).catch(() => null);
    if (!board) {
      return { id, type: spec.type, title, summary: "Could not read Scout board.", data: { cards: [] } };
    }
    const cards = asArray<Record<string, unknown>>(board.cards);
    const lines = cards.slice(0, Math.min(limit, 10)).map((c) => {
      const col = text(c.column) ?? "open";
      const label = text(c.title) ?? text(c.workId) ?? "task";
      const owner = text(asRecord(c.claim).claimantName) ?? text(c.ownerName);
      return `- [${col}] ${label}${owner ? ` (${owner})` : ""}`;
    });
    return {
      id,
      type: spec.type,
      title,
      summary: lines.length ? lines.join("\n") : "No matching board cards.",
      data: board,
    };
  }

  if (spec.type === "session-list") {
    if (!deps.readRadar) {
      return { id, type: spec.type, title, summary: "Radar is unavailable on this server.", data: { sessions: [] } };
    }
    const host = spec.host?.trim();
    const mode = host === "all" ? "fleet" : (spec.mode ?? "local");
    const on = host && host !== "all" ? host : undefined;
    const radar = await deps.readRadar({ mode, on, limit }).catch(() => null);
    if (!radar) {
      return { id, type: spec.type, title, summary: "Could not read live sessions.", data: { sessions: [] } };
    }
    const rawSessions = Array.isArray(radar.sessions)
      ? asArray<Record<string, unknown>>(radar.sessions)
      : [
          ...asArray<Record<string, unknown>>(radar.waitingOnOperator),
          ...asArray<Record<string, unknown>>(radar.workingNow),
          ...asArray<Record<string, unknown>>(radar.recentlyFinished)
            .map((entry) => asRecord(entry.session))
            .filter((sess) => Object.keys(sess).length > 0),
        ];
    const lines = rawSessions.slice(0, Math.min(limit, 10)).map((sess) => {
      const identity = asRecord(sess.identity);
      const activity = asRecord(sess.activity);
      const name = text(sess.title) ?? text(sess.headline) ?? text(identity.nativeSessionId) ?? "session";
      const harness = text(identity.harness) ?? text(sess.harness) ?? "agent";
      const state = text(activity.state) ?? text(sess.state) ?? "idle";
      return `- ${name} (${harness}, ${state.replaceAll("_", " ")})`;
    });
    return {
      id,
      type: spec.type,
      title,
      summary: lines.length ? lines.join("\n") : "No active sessions.",
      data: { ...radar, sessions: rawSessions },
    };
  }

  if (spec.type === "decision-card") {
    const res = deps.readDecisions ? await deps.readDecisions({}).catch(() => null) : null;
    const decisions = asArray<Record<string, unknown>>(res?.decisions);
    const lines = decisions.slice(0, 5).map((d) => {
      const plain = asRecord(d.plain);
      const card = asRecord(d.card);
      const q = text(plain.question) ?? text(card.question) ?? text(d.summary) ?? "Open decision";
      const by = text(d.askedBy);
      return `- ${q}${by ? ` (${by})` : ""}`;
    });
    return {
      id,
      type: spec.type,
      title,
      summary: lines.length ? lines.join("\n") : "No open operator decisions.",
      data: res ?? { decisions: [] },
    };
  }

  if (spec.type === "messages-list") {
    const res = deps.readRooms
      ? await deps.readRooms({
          view: spec.channel ? "channel" : "inbox",
          channel: spec.channel,
          limit,
        }).catch(() => null)
      : null;
    const messages = asArray<Record<string, unknown>>(res?.messages ?? res?.items);
    const lines = messages.slice(0, Math.min(limit, 8)).map((m) => {
      const sender = text(m.actorId) ?? text(m.senderId) ?? "agent";
      const body = (text(m.body) ?? text(m.summary) ?? "").slice(0, 140);
      return `- ${sender}: ${body}`;
    });
    return {
      id,
      type: spec.type,
      title,
      summary: lines.length ? lines.join("\n") : "No recent messages.",
      data: res ?? { messages: [] },
    };
  }

  if (spec.type === "checks-grid") {
    if (spec.workId && deps.readWorkVerification) {
      const verified = await deps.readWorkVerification({ workId: spec.workId }).catch(() => null);
      if (verified) {
        const { verificationText: formatChecks } = await verificationText();
        return {
          id,
          type: spec.type,
          title,
          summary: formatChecks(verified),
          data: { ...verified },
        };
      }
    }
    return {
      id,
      type: spec.type,
      title,
      summary: spec.workId ? `No recorded checks for ${spec.workId}.` : "Pass workId to inspect recorded checks.",
      data: { workId: spec.workId ?? null },
    };
  }

  if (spec.type === "show-list") {
    const shows = await deps.listShows(limit).catch(() => []);
    const lines = shows.slice(0, Math.min(limit, 8)).map((item) =>
      `- ${item.title ?? item.id}${item.url ? ` (${item.url})` : ""}`,
    );
    return {
      id,
      type: spec.type,
      title,
      summary: lines.length ? lines.join("\n") : "No recent shows.",
      data: { shows },
    };
  }

  // handoff-card
  return {
    id,
    type: spec.type,
    title,
    summary: spec.workId
      ? `Handoff summary for ${spec.workId}.`
      : "Pass workId to inspect lead ownership and handoff readiness.",
    data: { workId: spec.workId ?? null },
  };
}

export async function buildScoutViewPayload(
  deps: ScoutMcpAppsDependencies,
  input: ViewToolInput,
): Promise<ScoutViewPayload> {
  const hasCustomBlocks = Array.isArray(input.blocks) && input.blocks.length > 0;
  const preset = hasCustomBlocks ? null : (input.preset ?? "overview");
  const layout = input.layout ?? (preset === "overview" ? "split" : "stack");
  const title = defaultScoutViewTitle(preset, input.title);
  const blockSpecs: ScoutViewBlockRequest[] = hasCustomBlocks
    ? input.blocks!
    : resolveScoutViewPresetBlocks(preset!, {
        filter: input.filter,
        boardId: input.boardId,
        host: input.host,
        mode: input.mode,
        channel: input.channel,
        limit: input.limit,
      });

  const blocks = await Promise.all(blockSpecs.map((spec, index) => resolveBlock(deps, spec, index)));

  return {
    schema: SCOUT_VIEW_SCHEMA,
    preset,
    title,
    layout,
    generatedAt: Date.now(),
    blocks,
  };
}

export function registerScoutViewTools(
  server: McpServer,
  deps: ScoutMcpAppsDependencies,
  viewToolMeta: Record<string, unknown>,
  appOnlyMeta: Record<string, unknown>,
): void {
  server.registerTool(
    "view",
    {
      title: "Scout View",
      description:
        "Show a live interactive Scout view inline (or compose a tailored Gen-UI brief). "
        + "Use a preset (`overview`, `board`, `radar`, `inbox`) for single-focus operator questions "
        + "(\"what's on my board\", \"what's running\", \"who's waiting on me\", \"catch me up\"), "
        + "or pass `blocks` (1–8 typed Scout blocks in `stack` or `split` layout) when a question crosses domains. "
        + "Keep prose beside the rendered card to one short sentence. Read-only.",
      inputSchema: viewInputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: viewToolMeta,
    },
    async (input, extra) => {
      const payload = await buildScoutViewPayload(deps, input);
      const textBody = formatScoutViewMarkdown(payload);
      let a2uiMeta: Record<string, unknown> | undefined;
      try {
        const { readClientA2UIOffer } = await checkpointReview();
        const readOffer = deps.readA2UIClientOffer ?? readClientA2UIOffer;
        const offer = await readOffer(server.server.getClientCapabilities(), extra._meta);
        if (a2uiOffersBasicCatalog(offer)) {
          const messages = a2uiMessagesForView(payload, `urn:uuid:${randomUUID()}`);
          if (messages) a2uiMeta = { [A2UI_MCP_META_KEY]: { messages } };
        }
      } catch {
        // Optional progressive A2UI projection; never fail the view.
      }
      return {
        content: [{ type: "text" as const, text: textBody }],
        structuredContent: payload as unknown as Record<string, unknown>,
        ...(a2uiMeta ? { _meta: a2uiMeta } : {}),
      };
    },
  );

  server.registerTool(
    "scout_view_snapshot",
    {
      title: "Scout View Snapshot (App)",
      description: "App-only live refresh and preset switching for the unified Scout View MCP App.",
      inputSchema: viewInputSchema,
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
      _meta: appOnlyMeta,
    },
    async (input) => {
      const payload = await buildScoutViewPayload(deps, input);
      return {
        content: [{ type: "text" as const, text: `${payload.title}: ${payload.blocks.length} blocks` }],
        structuredContent: payload as unknown as Record<string, unknown>,
      };
    },
  );
}
