/**
 * Composable Gen-UI view contract (`scout.view/v1`) for Scout's unified `view`
 * MCP tool and `ui://scout/view.html` surface.
 *
 * One read-only verb serves both:
 * - Named presets (`overview`, `board`, `radar`, `inbox`) for direct 1-click views
 * - Declarative block composition (`blocks[]` in `stack` or `split` layout) so
 *   models can assemble tailored cross-domain briefs without minting new tools
 *
 * Every payload projects cleanly into three host renderers:
 * - SEP-1865 MCP App (`ui://scout/view.html`)
 * - A2UI v1.0 Basic Catalog (`_meta["org.a2ui/ui"].messages`)
 * - Bounded Markdown text for text-only / CLI hosts
 */

import {
  A2UI_BASIC_CATALOG_ID,
  A2UI_MAX_SERIALIZED_BYTES,
  A2UI_PROTOCOL_VERSION,
  type A2UIComponent,
} from "./checkpoint-review.js";

export const SCOUT_VIEW_SCHEMA = "scout.view/v1" as const;

export const SCOUT_VIEW_PRESETS = ["overview", "board", "radar", "inbox"] as const;
export type ScoutViewPreset = (typeof SCOUT_VIEW_PRESETS)[number];

export const SCOUT_VIEW_LAYOUTS = ["stack", "split"] as const;
export type ScoutViewLayout = (typeof SCOUT_VIEW_LAYOUTS)[number];

export const SCOUT_VIEW_BLOCK_TYPES = [
  "attention-strip",
  "asks-list",
  "board-list",
  "session-list",
  "decision-card",
  "messages-list",
  "checks-grid",
  "handoff-card",
  "show-list",
] as const;
export type ScoutViewBlockType = (typeof SCOUT_VIEW_BLOCK_TYPES)[number];

export const SCOUT_VIEW_MAX_BLOCKS = 8;

export interface ScoutViewBlockRequest {
  type: ScoutViewBlockType;
  title?: string;
  filter?: "ready" | "blocked" | "claimed";
  boardId?: string;
  host?: string;
  mode?: "local" | "fleet" | "hosts";
  channel?: string;
  workId?: string;
  limit?: number;
}

export interface ScoutViewBlockPayload {
  id: string;
  type: ScoutViewBlockType;
  title: string;
  summary: string;
  data: Record<string, unknown>;
}

export interface ScoutViewPayload {
  schema: typeof SCOUT_VIEW_SCHEMA;
  preset: ScoutViewPreset | null;
  title: string;
  layout: ScoutViewLayout;
  generatedAt: number;
  blocks: ScoutViewBlockPayload[];
}

export interface ScoutViewA2UIDataModelMessage {
  version: typeof A2UI_PROTOCOL_VERSION;
  updateDataModel: {
    surfaceId: string;
    path: "/";
    value: {
      title: string;
      blocks: Record<string, { title: string; summary: string }>;
    };
  };
}

export type ScoutViewA2UIMessage =
  | {
      version: typeof A2UI_PROTOCOL_VERSION;
      createSurface: {
        surfaceId: string;
        catalogId: typeof A2UI_BASIC_CATALOG_ID;
      };
    }
  | {
      version: typeof A2UI_PROTOCOL_VERSION;
      updateComponents: {
        surfaceId: string;
        components: A2UIComponent[];
      };
    }
  | ScoutViewA2UIDataModelMessage;

const PRESET_DEFAULT_BLOCKS: Record<ScoutViewPreset, readonly ScoutViewBlockRequest[]> = {
  overview: [
    { type: "attention-strip" },
    { type: "decision-card" },
    { type: "asks-list", limit: 5 },
    { type: "board-list", limit: 5 },
    { type: "session-list", limit: 5 },
  ],
  board: [{ type: "board-list", limit: 15 }],
  radar: [{ type: "session-list", limit: 15 }],
  inbox: [
    { type: "decision-card" },
    { type: "messages-list", limit: 10 },
  ],
};

const PRESET_TITLES: Record<ScoutViewPreset, string> = {
  overview: "Scout overview",
  board: "Scout board",
  radar: "Scout radar",
  inbox: "Scout inbox",
};

const DEFAULT_BLOCK_TITLES: Record<ScoutViewBlockType, string> = {
  "attention-strip": "Attention",
  "asks-list": "Asks",
  "board-list": "Board",
  "session-list": "Radar",
  "decision-card": "Decisions",
  "messages-list": "Messages",
  "checks-grid": "Checks",
  "handoff-card": "Handoff",
  "show-list": "Shows",
};

export function defaultScoutViewTitle(preset: ScoutViewPreset | null, explicit?: string): string {
  const trimmed = explicit?.trim();
  if (trimmed) return trimmed.slice(0, 120);
  return preset ? PRESET_TITLES[preset] : "Scout brief";
}

export function defaultScoutBlockTitle(type: ScoutViewBlockType, explicit?: string): string {
  const trimmed = explicit?.trim();
  if (trimmed) return trimmed.slice(0, 80);
  return DEFAULT_BLOCK_TITLES[type];
}

export function resolveScoutViewPresetBlocks(
  preset: ScoutViewPreset,
  overrides?: {
    filter?: "ready" | "blocked" | "claimed";
    boardId?: string;
    host?: string;
    mode?: "local" | "fleet" | "hosts";
    channel?: string;
    limit?: number;
  },
): ScoutViewBlockRequest[] {
  return PRESET_DEFAULT_BLOCKS[preset].map((block) => {
    const next: ScoutViewBlockRequest = { ...block };
    if (next.type === "board-list") {
      if (overrides?.filter) next.filter = overrides.filter;
      if (overrides?.boardId) next.boardId = overrides.boardId;
      if (overrides?.limit) next.limit = overrides.limit;
    } else if (next.type === "session-list") {
      if (overrides?.host) next.host = overrides.host;
      if (overrides?.mode) next.mode = overrides.mode;
      if (overrides?.limit) next.limit = overrides.limit;
    } else if (next.type === "messages-list") {
      if (overrides?.channel) next.channel = overrides.channel;
      if (overrides?.limit) next.limit = overrides.limit;
    }
    return next;
  });
}

/** Crisp, bounded Markdown fallback for text-only and CLI hosts. */
export function formatScoutViewMarkdown(payload: ScoutViewPayload): string {
  const lines: string[] = [`# ${payload.title}`];
  for (const block of payload.blocks) {
    lines.push("", `## ${block.title}`, block.summary || "No items.");
  }
  return lines.join("\n").trim();
}

const utf8Encoder = new TextEncoder();

/**
 * Projects a `scout.view/v1` payload into A2UI v1.0 Basic Catalog messages,
 * returning null if the serialized bundle exceeds the 32KB A2UI budget.
 */
export function a2uiMessagesForView(
  payload: ScoutViewPayload,
  surfaceId: string,
): ScoutViewA2UIMessage[] | null {
  const components: A2UIComponent[] = [];
  const blockIds: string[] = [];
  const dataBlocks: Record<string, { title: string; summary: string }> = {};

  for (let i = 0; i < payload.blocks.length; i += 1) {
    const block = payload.blocks[i]!;
    const key = `b${i}`;
    const cardId = `card-${key}`;
    const colId = `col-${key}`;
    const titleId = `title-${key}`;
    const summaryId = `summary-${key}`;
    blockIds.push(cardId);
    dataBlocks[key] = {
      title: block.title.slice(0, 120),
      summary: block.summary.slice(0, 1_200),
    };
    components.push(
      { id: cardId, component: "Card", child: colId },
      { id: colId, component: "Column", children: [titleId, summaryId] },
      { id: titleId, component: "Text", text: { "@path": `/blocks/${key}/title` } },
      { id: summaryId, component: "Text", text: { "@path": `/blocks/${key}/summary` } },
    );
  }

  const rootComponents: A2UIComponent[] = [
    { id: "root", component: "Column", children: ["heading", ...blockIds] },
    { id: "heading", component: "Text", text: { "@path": "/title" } },
    ...components,
  ];

  const messages: ScoutViewA2UIMessage[] = [
    {
      version: A2UI_PROTOCOL_VERSION,
      createSurface: { surfaceId, catalogId: A2UI_BASIC_CATALOG_ID },
    },
    {
      version: A2UI_PROTOCOL_VERSION,
      updateComponents: { surfaceId, components: rootComponents },
    },
    {
      version: A2UI_PROTOCOL_VERSION,
      updateDataModel: {
        surfaceId,
        path: "/",
        value: {
          title: payload.title.slice(0, 120),
          blocks: dataBlocks,
        },
      },
    },
  ];

  if (utf8Encoder.encode(JSON.stringify(messages)).byteLength > A2UI_MAX_SERIALIZED_BYTES) {
    return null;
  }
  return messages;
}
