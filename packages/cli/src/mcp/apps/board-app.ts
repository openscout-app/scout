import { readFile } from "node:fs/promises";
import { APP_RESOURCE, buildTools } from "@openscout/board-app/tools";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

const tools = buildTools();
const schemas = new Map<string, z.ZodType>();

async function readBoardHtml(): Promise<string> {
  for (const path of ["./board-view.html", "../../../../board-app/dist/board-view.html"]) {
    try {
      return await readFile(new URL(path, import.meta.url), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  throw new Error("Board MCP App HTML is missing. In a source checkout, run bun run --cwd packages/board-app build.");
}

export function registerBoardApp(
  server: McpServer,
  env: NodeJS.ProcessEnv,
  includes: (name: string) => boolean,
): void {
  const enabled = tools.filter(tool => includes(tool.name));
  if (enabled.length === 0) return;

  const { uri, name, ...metadata } = APP_RESOURCE;
  server.registerResource(name, uri, metadata, async () => ({
    contents: [{ uri, mimeType: metadata.mimeType, text: await readBoardHtml(), _meta: metadata._meta }],
  }));

  // Listing tools and opening the resource do not load the Board SDK, contact
  // a board, read claims, or start a heartbeat.
  type App = Awaited<ReturnType<typeof import("@openscout/board-app/app-server").createConfiguredAppServer>>;
  let app: Promise<App> | undefined;
  const backend = import.meta.url.endsWith("/board-app.ts")
    ? "@openscout/board-app/app-server"
    : new URL("./board-app.mjs", import.meta.url).href;
  let closed = false;
  const onClose = server.server.onclose;
  server.server.onclose = () => {
    closed = true;
    void app?.then(instance => instance.close(), () => {});
    onClose?.();
  };

  for (const { name, inputSchema, ...metadata } of enabled) {
    let schema = schemas.get(name);
    if (!schema) {
      schema = z.fromJSONSchema(inputSchema);
      schemas.set(name, schema);
    }
    server.registerTool(name, { ...metadata, inputSchema: schema }, async args => {
      app ??= (import(backend) as Promise<typeof import("@openscout/board-app/app-server")>)
        .then(module => module.createConfiguredAppServer(env))
        .catch(error => {
          app = undefined;
          throw error;
        });
      const instance = await app;
      if (closed) throw new Error("Board MCP session has closed.");
      return instance.callTool(name, args);
    });
  }
}
