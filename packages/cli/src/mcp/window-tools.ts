import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { createScoutWindowManager, matchWindows, WINDOW_SLOTS, WindowManagerError, type ScoutWindowManager } from "@openscout/runtime";

const NAMED = "A window is named by its number, app name or bundle id. Titles are not read.";
const query = z.string().min(1).max(256);
const display = z.number().int().min(0).max(31);

async function answer(run: () => Promise<unknown>) {
  try {
    return { content: [{ type: "text" as const, text: JSON.stringify(await run(), null, 2) }] };
  } catch (error) {
    if (!(error instanceof WindowManagerError)) throw error;
    return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: error.message, code: error.code }, null, 2) }], isError: true };
  }
}

/** Register the window tools (`scout_wm_*`). They need no lease and ask the operator nothing. */
export function registerWindowTools(server: McpServer, manager: ScoutWindowManager = createScoutWindowManager()): void {
  server.registerTool("scout_wm_windows", {
    title: "Scout · Windows",
    description: "List the windows on this host's displays, front to back: number, app, bundle id, display and frame. No titles and no content. Pass query to keep the matching ones. Needs no lease.",
    inputSchema: z.strictObject({ query: query.optional() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
  }, (args) => answer(async () => {
    const desktop = await manager.desktop();
    return args.query === undefined ? desktop : { ...desktop, windows: matchWindows(desktop.windows, args.query) };
  }));

  server.registerTool("scout_wm_place", {
    title: "Scout · Place Window",
    description: "Move one window into a slot of its display: the front window that matches query, or the front window of all without one. " + NAMED +
      " Nothing is raised or focused. Needs no lease. scout_wm_undo puts it back.",
    inputSchema: z.strictObject({ query: query.optional(), slot: z.enum(WINDOW_SLOTS), display: display.optional() }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, (args) => answer(() => manager.place(args.query, args.slot, args.display)));

  server.registerTool("scout_wm_distribute", {
    title: "Scout · Distribute Windows",
    description: "Lay windows out side by side, so that each shows in full: windowIds in the order given, or every window that matches query, or every window. " +
      "region keeps them to part of the display. Each display keeps its own windows unless display is given. At most 16. " + NAMED +
      " Nothing is raised or focused. Needs no lease. scout_wm_undo puts them all back.",
    inputSchema: z.strictObject({
      windowIds: z.array(z.number().int().min(1)).min(1).max(16).optional(),
      query: query.optional(),
      region: z.enum(WINDOW_SLOTS).optional(),
      display: display.optional(),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, (args) => answer(() => {
    if (args.windowIds && args.query !== undefined) throw new WindowManagerError("Pass windowIds or query, not both.", "invalid_params");
    const options = { ...(args.region ? { region: args.region } : {}), ...(args.display === undefined ? {} : { display: args.display }) };
    return args.windowIds ? manager.arrange(args.windowIds, options) : manager.distribute(args.query, options);
  }));

  server.registerTool("scout_wm_undo", {
    title: "Scout · Undo Window Move",
    description: "Put the last arrangement's windows back, whoever asked for it. A window that closed, or that was moved since, is left alone. Needs no lease.",
    inputSchema: z.strictObject({}),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  }, () => answer(() => manager.undo()));
}
