import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { waitForStdioServerClosure } from "./transport/stdio-server-lifecycle.ts";
import { scheduleDeferredModules } from "./lazy.ts";
import { registerBoardApp } from "./apps/board-app.ts";
import { createServerCore } from "./server-core.ts";
export * from "./server-core.ts";

// Keep the synchronous public factory. Shared HTTP imports the core directly,
// so only the dynamically loaded standalone entry pays for the Board SDK.
export function createScoutMcpServer(options: Parameters<typeof createServerCore>[0]) {
  return createServerCore(options, registerBoardApp);
}

/** Serve one session over stdio in this process. */
export async function serveScoutMcpStdio(options: Parameters<typeof createScoutMcpServer>[0]): Promise<void> {
  const server = createScoutMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  scheduleDeferredModules();
  await waitForStdioServerClosure({ server, transport });
}
