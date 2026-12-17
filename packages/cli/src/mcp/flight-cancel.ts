import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import type { CancelScoutFlightResult } from "../lib/core/broker/service.ts";

export function registerFlightCancelTool(server: McpServer, cancel: (flightId: string) => Promise<CancelScoutFlightResult>): void {
  server.registerTool("flight_cancel", {
    title: "Cancel a Flight",
    description: "Cancel a queued, running, or remote-forwarded broker flight through the broker lifecycle guard. Terminal flights return their actual state. Never stops the native app or archives its thread.",
    inputSchema: z.object({ flightId: z.string().trim().min(1).max(200) }),
    annotations: { readOnlyHint: false, idempotentHint: true, destructiveHint: false, openWorldHint: false },
  }, async ({ flightId }) => {
    const result = await cancel(flightId);
    return { content: [{ type: "text" as const, text: result.ok ? `Flight ${flightId}: ${result.state}` : result.detail }], structuredContent: result, ...(result.ok ? {} : { isError: true }) };
  });
}
