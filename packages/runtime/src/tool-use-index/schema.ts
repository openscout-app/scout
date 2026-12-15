import { z } from "zod";

export const TOOL_USE_GROUP_BY_VALUES = [
  "tool",
  "harness",
  "day",
  "mcp_server",
  "command_bin",
] as const;

export const ToolUseGroupBySchema = z.enum(TOOL_USE_GROUP_BY_VALUES);
export type ToolUseGroupBy = z.infer<typeof ToolUseGroupBySchema>;

export const ToolCategorySchema = z.enum([
  "mcp",
  "shell",
  "file_read",
  "file_write",
  "search",
  "agent",
  "other",
]);
export type ToolCategoryValue = z.infer<typeof ToolCategorySchema>;

export const ToolCallStatusSchema = z.enum(["ok", "error", "invoked"]);
export type ToolCallStatusValue = z.infer<typeof ToolCallStatusSchema>;

/**
 * Exact pointer back to the original raw JSONL transcript line.
 * Includes both direct file-slice fields (`path`, `line`, `byteOffset`, `byteLength`)
 * and normalized-session span fields (`kind`, `harness`, `nativeSessionId`, `byteStart`, `byteEnd`).
 */
export const ToolCallRawRefSchema = z.object({
  kind: z.literal("jsonl_span"),
  harness: z.string().min(1),
  nativeSessionId: z.string().min(1),
  path: z.string().min(1),
  line: z.number().int().min(0),
  byteOffset: z.number().int().min(0),
  byteLength: z.number().int().min(0),
  byteStart: z.number().int().min(0),
  byteEnd: z.number().int().min(0),
});
export type ToolCallRawRef = z.infer<typeof ToolCallRawRefSchema>;

export const ToolCallRecordSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1),
  harness: z.string().min(1),
  projectRoot: z.string().nullable(),
  model: z.string().nullable(),
  ts: z.number().int(),
  toolName: z.string().min(1),
  toolCategory: ToolCategorySchema,
  mcpServer: z.string().nullable(),
  commandBin: z.string().nullable(),
  status: ToolCallStatusSchema,
  summary: z.string().nullable(),
  rawRef: ToolCallRawRefSchema,
});
export type ToolCallRecord = z.infer<typeof ToolCallRecordSchema>;

export const ToolUseSampleRefSchema = z.object({
  id: z.string().min(1),
  ts: z.number().int(),
  harness: z.string().min(1),
  sessionId: z.string().min(1),
  toolName: z.string().min(1),
  commandBin: z.string().nullable(),
  summary: z.string().nullable(),
  rawRef: ToolCallRawRefSchema,
});
export type ToolUseSampleRef = z.infer<typeof ToolUseSampleRefSchema>;

export const ToolUseGroupBucketSchema = z.object({
  key: z.string(),
  count: z.number().int().min(0),
  distinctSessions: z.number().int().min(0),
  sharePct: z.number().min(0).max(100),
  samples: z.array(ToolUseSampleRefSchema),
});
export type ToolUseGroupBucket = z.infer<typeof ToolUseGroupBucketSchema>;

export const RevealedPreferenceSummarySchema = z.object({
  scoutMcpCalls: z.number().int().min(0),
  scoutMcpSessions: z.number().int().min(0),
  scoutCliCalls: z.number().int().min(0),
  scoutCliSessions: z.number().int().min(0),
  scoutTotalCalls: z.number().int().min(0),
  rawHarnessCliCalls: z.number().int().min(0),
  rawHarnessCliSessions: z.number().int().min(0),
  scoutSharePct: z.number().min(0).max(100).nullable(),
  scoutMcpByTool: z.array(
    z.object({
      toolName: z.string(),
      count: z.number().int().min(0),
      distinctSessions: z.number().int().min(0),
    }),
  ),
  rawHarnessCliByBin: z.array(
    z.object({
      commandBin: z.string(),
      count: z.number().int().min(0),
      distinctSessions: z.number().int().min(0),
    }),
  ),
});
export type RevealedPreferenceSummary = z.infer<typeof RevealedPreferenceSummarySchema>;

export const ToolUseIndexStatsSchema = z.object({
  indexPath: z.string(),
  discoveredFiles: z.number().int().min(0),
  skippedUnchangedFiles: z.number().int().min(0),
  indexedFiles: z.number().int().min(0),
  appendedFiles: z.number().int().min(0),
  reindexedFiles: z.number().int().min(0),
  indexedCalls: z.number().int().min(0),
  malformedLines: z.number().int().min(0),
  indexDurationMs: z.number().min(0),
  queryDurationMs: z.number().min(0),
});
export type ToolUseIndexStats = z.infer<typeof ToolUseIndexStatsSchema>;

export const ToolUseQueryInputSchema = z.object({
  since: z.union([z.string().trim().min(1), z.number().int().min(0)]).optional(),
  until: z.union([z.string().trim().min(1), z.number().int().min(0)]).optional(),
  harness: z.union([z.string().trim().min(1), z.array(z.string().trim().min(1))]).optional(),
  tool: z.string().trim().min(1).max(200).optional(),
  mcpServer: z.string().trim().min(1).max(200).optional(),
  commandBin: z.string().trim().min(1).max(100).optional(),
  sessionId: z.string().trim().min(1).max(200).optional(),
  project: z.string().trim().min(1).max(256).optional(),
  groupBy: ToolUseGroupBySchema.optional(),
  limit: z.number().int().min(1).max(500).optional(),
  samples: z.number().int().min(0).max(20).optional(),
  includeCalls: z.boolean().optional(),
  reindex: z.boolean().optional(),
  noIndex: z.boolean().optional(),
  indexPath: z.string().trim().min(1).optional(),
});
export type ToolUseQueryInput = z.infer<typeof ToolUseQueryInputSchema>;

export const ToolUseQueryResultSchema = z.object({
  schema: z.literal("scout.tool-use-query/v1"),
  window: z.object({
    sinceMs: z.number().int(),
    untilMs: z.number().int(),
    sinceIso: z.string(),
    untilIso: z.string(),
  }),
  filters: z.object({
    harness: z.array(z.string()),
    tool: z.string().nullable(),
    mcpServer: z.string().nullable(),
    commandBin: z.string().nullable(),
    sessionId: z.string().nullable(),
    project: z.string().nullable(),
  }),
  totals: z.object({
    calls: z.number().int().min(0),
    distinctSessions: z.number().int().min(0),
    distinctTools: z.number().int().min(0),
    distinctHarnesses: z.number().int().min(0),
  }),
  groupBy: ToolUseGroupBySchema,
  groups: z.array(ToolUseGroupBucketSchema),
  revealedPreference: RevealedPreferenceSummarySchema,
  calls: z.array(ToolCallRecordSchema),
  index: ToolUseIndexStatsSchema,
});
export type ToolUseQueryResult = z.infer<typeof ToolUseQueryResultSchema>;

export const ToolUseSummaryResultSchema = z.object({
  schema: z.literal("scout.tool-use-summary/v1"),
  window: ToolUseQueryResultSchema.shape.window,
  totals: ToolUseQueryResultSchema.shape.totals,
  topTools: z.array(
    z.object({
      toolName: z.string(),
      count: z.number().int().min(0),
      distinctSessions: z.number().int().min(0),
      sharePct: z.number().min(0).max(100),
    }),
  ),
  byHarness: z.array(
    z.object({
      harness: z.string(),
      count: z.number().int().min(0),
      distinctSessions: z.number().int().min(0),
      sharePct: z.number().min(0).max(100),
    }),
  ),
  revealedPreference: RevealedPreferenceSummarySchema,
  index: ToolUseIndexStatsSchema,
});
export type ToolUseSummaryResult = z.infer<typeof ToolUseSummaryResultSchema>;

export const DEFAULT_TOOL_USE_LOOKBACK_DAYS = 30;
const DURATION_RE = /^(\d+)\s*(m|min|mins|h|hr|hrs|d|day|days|w|wk|wks)$/iu;

const UNIT_MS: Record<string, number> = {
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
  w: 7 * 86_400_000,
  wk: 7 * 86_400_000,
  wks: 7 * 86_400_000,
};

/**
 * Parse a relative lookback (`30d`, `7d`, `24h`, `90m`, `2w`), ISO timestamp,
 * or epoch milliseconds into an integer timestamp in ms.
 */
export function parseTimeBound(
  value: string | number | undefined,
  options: { nowMs?: number; defaultMs: number; label: string },
): number {
  const nowMs = options.nowMs ?? Date.now();
  if (value === undefined) return options.defaultMs;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`Invalid ${options.label}: ${value}`);
    }
    return Math.floor(value);
  }
  const trimmed = value.trim();
  if (!trimmed) return options.defaultMs;

  const duration = DURATION_RE.exec(trimmed);
  if (duration) {
    const amount = Number.parseInt(duration[1]!, 10);
    const unitKey = duration[2]!.toLowerCase();
    const unitMs = UNIT_MS[unitKey];
    if (!Number.isFinite(amount) || amount <= 0 || !unitMs) {
      throw new Error(`Invalid ${options.label} duration: ${value}`);
    }
    return Math.max(0, Math.floor(nowMs - amount * unitMs));
  }

  if (/^\d{10,13}$/u.test(trimmed)) {
    const numeric = Number.parseInt(trimmed, 10);
    return numeric < 1e12 ? numeric * 1000 : numeric;
  }

  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Invalid ${options.label}: "${value}" (expected relative duration like 30d/7d/24h or ISO timestamp)`);
  }
  return Math.floor(parsed);
}
