import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import * as z from "zod/v4";
import { createScoutWindowManager, matchWindows, WINDOW_SLOTS, WindowManagerError, type ScoutWindowManager } from "@openscout/runtime/computer-use/window-manager";
import { SCOUT_VIEWPORT_TOOL_META } from "../mcp-apps.ts";

export { createScoutWindowManager };
export type WindowToolManager = Pick<ScoutWindowManager, "desktop" | "arrange" | "stage" | "place" | "distribute" | "undo">;

const NAMED = "A window is named by its number, app name or bundle id. Titles are not read.";
const query = z.string().min(1).max(256);
const slot = z.string().min(1).max(40);
const SLOT = `${WINDOW_SLOTS.join(", ")}, or cells of a grid: 3x2:3 (cell 3, counted left to right then down), 3x2:1-5 (the block from cell 1 to 5), 3x2:r1c3 (row 1, slot 3).`;
const display = z.number().int().min(0).max(31);

async function answer(run: () => Promise<unknown>, includeStructured = false) {
  try {
    const data = await run();
    const structuredContent = includeStructured && data && typeof data === "object" && !Array.isArray(data)
      ? { kind: "windows", ...(data as Record<string, unknown>) }
      : undefined;
    return {
      content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
      ...(structuredContent ? { structuredContent } : {}),
    };
  } catch (error) {
    if (!(error instanceof WindowManagerError)) throw error;
    return { content: [{ type: "text" as const, text: JSON.stringify({ ok: false, error: error.message, code: error.code }, null, 2) }], isError: true };
  }
}

/** Register the window tools (`scua_wm_*`). They need no lease and ask the operator nothing. */
export function registerWindowTools(server: McpServer, manager: WindowToolManager): void {
  server.registerTool("scua_wm_windows", {
    title: "Scout · Windows",
    description: "List the windows on this host's displays, front to back: number, app, bundle id, display and frame. No titles and no content. Pass query to keep the matching ones. Needs no lease.",
    inputSchema: z.strictObject({ query: query.optional() }),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true },
    _meta: SCOUT_VIEWPORT_TOOL_META,
  }, (args) => answer(async () => {
    const desktop = await manager.desktop();
    return args.query === undefined ? desktop : { ...desktop, windows: matchWindows(desktop.windows, args.query) };
  }, true));

  server.registerTool("scua_wm_place", {
    title: "Scout · Place Window",
    description: "Move one window into a slot of its display: the front window that matches query, or the front window of all without one. " + NAMED +
      " Nothing is raised or focused. Needs no lease. scua_wm_undo puts it back.",
    inputSchema: z.strictObject({ query: query.optional(), slot: slot.describe(SLOT), display: display.optional() }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, (args) => answer(() => manager.place(args.query, args.slot, args.display)));

  server.registerTool("scua_wm_stage", {
    title: "Scout · Set A Stage",
    description: "Put several windows in place in one call and bring them forward. Each has a slot, or fills the grid's next free cell. " +
      "With no grid and no slots, the first takes half and the rest stack beside it. " +
      "Example: grid 3x2, Claude at 1-5, Scout at r1c3, Notes with no slot (takes cell 6). " + NAMED +
      " An app named twice gives its next window. Windows in the same slot share it. The active app keeps the keyboard; covering lists windows still in the way. " +
      "Needs no lease. scua_wm_undo puts them all back where they were.",
    inputSchema: z.strictObject({
      grid: z.string().regex(/^\d{1,2}x\d{1,2}$/).optional().describe("columns x rows, such as 3x2"),
      windows: z.array(z.strictObject({ window: query, slot: slot.optional().describe(SLOT + " With grid set, the cells alone: 3, 1-5, r1c3.") })).min(1).max(16),
      display: display.optional(),
      raise: z.boolean().optional().describe("false leaves the order of windows alone"),
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  }, ({ windows, ...options }) => answer(() => manager.stage(windows.map((each) => ({ window: each.window, at: each.slot })), options)));

  server.registerTool("scua_wm_distribute", {
    title: "Scout · Distribute Windows",
    description: "Lay windows out side by side, so that each shows in full: windowIds in the order given, or every window that matches query, or every window. " +
      "region keeps them to part of the display. Each display keeps its own windows unless display is given. At most 16. " + NAMED +
      " Nothing is raised or focused. Needs no lease. scua_wm_undo puts them all back.",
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

  server.registerTool("scua_wm_undo", {
    title: "Scout · Undo Window Move",
    description: "Put the last arrangement's windows back, whoever asked for it. A window that closed, or that was moved since, is left alone. Needs no lease.",
    inputSchema: z.strictObject({}),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false },
  }, () => answer(() => manager.undo()));
}
