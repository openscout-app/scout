import { expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createScoutWindowManager } from "@openscout/runtime";
import { registerWindowTools } from "./window-tools.ts";

test("the window tools list, place, distribute and undo", async () => {
  const sent: unknown[] = [];
  const window = { windowId: 7, pid: 1, app: "Safari", bundleId: "com.apple.Safari", display: 0, bounds: { x: 0, y: 0, width: 1, height: 1 } };
  const server = new McpServer({ name: "t", version: "1" });
  registerWindowTools(server, createScoutWindowManager(async (_method, path, body) => {
    if (path === "/wm/windows") return { status: 200, body: { windows: [window], displays: [] } };
    sent.push([path, body]);
    return { status: 200, body: { status: "arranged", moved: "1", windows: [] } };
  }));
  const client = new Client({ name: "c", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args });
  try {
    const listed = await call("scout_wm_windows", { query: "safari" }) as { content: Array<{ text: string }> };
    expect(JSON.parse(listed.content[0]!.text).windows).toEqual([window]);
    await call("scout_wm_place", { query: "safari", slot: "left" });
    await call("scout_wm_distribute", { windowIds: [9, 7], region: "right" });
    await call("scout_wm_undo", {});
    expect(sent).toEqual([
      ["/wm/arrange", { windowIds: [7], region: "left" }], ["/wm/arrange", { windowIds: [9, 7], region: "right" }], ["/wm/undo", {}],
    ]);
    expect((await call("scout_wm_place", { query: "ghost", slot: "left" })).isError).toBe(true);
    expect((await call("scout_wm_place", { query: "safari", slot: "left", raise: true })).isError).toBe(true);
    expect((await call("scout_wm_distribute", { query: "safari", windowIds: [7] })).isError).toBe(true);
    await call("scout_wm_stage", { grid: "3x2", windows: [{ window: "safari", slot: "r1c3" }] });
    expect(sent[3]).toMatchObject(["/wm/stage", { placements: [{ windowId: 7, y: 0, h: 0.5 }] }]);
    expect((await call("scout_wm_stage", { windows: [{ window: "safari", slot: "9" }] })).isError).toBe(true);
    expect(sent).toHaveLength(4);
  } finally { await client.close(); await server.close(); }
});
