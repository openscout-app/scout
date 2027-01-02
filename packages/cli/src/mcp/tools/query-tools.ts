import * as z from "zod/v4";
import type { McpServerContext } from "../context.ts";
import { deferred } from "../lazy.ts";
import { buildScoutQueryDescription } from "../local-tool-profile.ts";

const SCOUT_QUERY_DESCRIBE_SECTIONS = ["all", "core", "session", "providers", "address", "tools"] as const;
const queryToolHandler = deferred(() => import("./query-tools-handler.ts"));

export function registerQueryTool(serverCtx: McpServerContext): void {
  if (!serverCtx.toolFilter("query")) return;

  serverCtx.registerTool(
    "query",
    {
      title: "Query Scout · read-only brief & QuickJS sandbox",
      description: buildScoutQueryDescription(serverCtx.queryGrantFilter),
      inputSchema: z.object({
        code: z
          .string()
          .optional()
          .describe("Async JS snippet body (auto-wrapped) or ES module (`export default async ({ scout }) => ...`). Omit both `code` and `describe` for a fast zero-arg local brief."),
        describe: z
          .enum(SCOUT_QUERY_DESCRIBE_SECTIONS)
          .optional()
          .describe("Return the TypeScript API declaration for available read-only operations without executing code. Mutually exclusive with `code`."),
        timeoutMs: z
          .number()
          .int()
          .min(50)
          .max(60_000)
          .optional()
          .describe("Wall-clock budget in milliseconds (zero-arg brief: 50..5000ms, default 1500; code mode: clamped to 1000..60000ms, default 15000)."),
      }).strict(),
      annotations: {
        readOnlyHint: true,
        idempotentHint: true,
        destructiveHint: false,
        openWorldHint: false,
      },
    },
    async (args) => (await queryToolHandler()).handleScoutQueryTool(serverCtx, args),
  );
}
