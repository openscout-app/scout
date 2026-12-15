import { readFile } from "node:fs/promises";
import { APP_RESOURCE, buildTools } from "@openscout/board-app/tools";
import { conventionsHint } from "@openscout/board-app/conventions";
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
  throw new Error("The optional Vercel Board MCP App is not bundled in core Scout. Run from a Scout checkout with packages/board-app built, or install @openscout/board-app.");
}

/**
 * The Vercel Board's line in the Scout MCP instructions: the channel conventions an
 * agent should follow, and the demo board for a first look. Mirrors the mode
 * choice in board-app's resolveMode without loading the Board SDK.
 */
export function boardInstructions(env: NodeJS.ProcessEnv): string {
  const mode = String(env.VB_MODE || "").toLowerCase()
    || (env.VB_MEMORY === "1" ? "memory" : env.BOARD_URL ? "url" : env.VERCEL_TEAM || env.VERCEL_TOKEN ? "team" : "serve");
  const hint = conventionsHint(mode, env);
  return [
    "- Vercel Board (an integration, not Scout's board): `show_board_inline` shows it in the chat, `view_board` in the side pane, `vb_task_*` work its tasks.",
    hint,
    env.VB_DEMO_BOARD === "off" ? "" : "With no board running, or when asked for the demo, pass board: \"demo\" for an in-memory sample board.",
  ].filter(Boolean).join(" ");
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
          const code = (error as NodeJS.ErrnoException)?.code;
          if (code === "ERR_MODULE_NOT_FOUND" || code === "ENOENT") {
            throw new Error("The optional Vercel Board backend is not bundled in core Scout. Use Scout's native board (`scout board`) or run from a checkout with packages/board-app.");
          }
          throw error;
        });
      const instance = await app;
      if (closed) throw new Error("Board MCP session has closed.");
      return instance.callTool(name, args);
    });
  }
}
