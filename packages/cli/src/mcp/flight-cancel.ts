import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import type { CancelScoutFlightResult } from "../lib/core/broker/service.ts";

export function registerFlightCancelTool(
  server: McpServer,
  cancel: (flightId: string, options?: { reason?: string; force?: boolean }) => Promise<CancelScoutFlightResult>,
): void {
  server.registerTool("flight_cancel", {
    title: "Cancel a Flight",
    description: "Cancel or interrupt a queued, running, or remote-forwarded broker flight through the broker lifecycle guard. Terminal flights return their actual state. Never stops the native app or archives its thread.",
    inputSchema: z.object({
      flightId: z.string().trim().min(1).max(200),
      reason: z.string().trim().min(1).max(500).optional(),
      force: z.boolean().optional(),
    }),
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ flightId, reason, force }) => {
    const result = await cancel(
      flightId,
      (reason || force) ? { ...(reason ? { reason } : {}), ...(force ? { force: true } : {}) } : undefined,
    );
    const via = result.ok && result.method ? ` via ${result.method}` : "";
    return { content: [{ type: "text" as const, text: result.ok ? `Flight ${flightId}: ${result.state}${via}` : result.detail }], structuredContent: result, ...(result.ok ? {} : { isError: true }) };
  });
}
