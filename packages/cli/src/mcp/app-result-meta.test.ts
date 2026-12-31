import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  SCOUT_BUILD_META_KEY,
  SCOUT_CARD_AT_META_KEY,
  SCOUT_RUNTIME_META_KEY,
  SCOUT_WEB_META_KEY,
  installScoutMcpAppResultMeta,
  isRuntimeDownError,
  resolveScoutBuildChannel,
} from "./app-result-meta.ts";

function server(): McpServer {
  const s = new McpServer({ name: "t", version: "1" });
  s.registerTool("card_tool", { inputSchema: z.object({ fail: z.string().optional() }), _meta: { ui: { resourceUri: "ui://scout/radar.html" } } }, async ({ fail }) =>
    fail ? { isError: true, content: [{ type: "text" as const, text: fail }] } : { content: [{ type: "text" as const, text: "ok" }], _meta: { own: 1 } });
  s.registerTool("app_only_tool", { inputSchema: z.object({}), _meta: { ui: { visibility: ["app"] } } }, async () => ({ content: [{ type: "text" as const, text: "ok" }] }));
  s.registerTool("plain_tool", { inputSchema: z.object({}) }, async () => ({ content: [{ type: "text" as const, text: "ok" }] }));
  return s;
}

async function call(s: McpServer, name: string, args: Record<string, unknown> = {}) {
  const client = new Client({ name: "c", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([s.connect(a), client.connect(b)]);
  try { return await client.callTool({ name, arguments: args }); } finally { await client.close(); await s.close(); }
}

describe("installScoutMcpAppResultMeta", () => {
  test("labels card results with the build and the instance's web origin, keeping their own meta", async () => {
    const s = server();
    installScoutMcpAppResultMeta(s, { channel: () => "dev", version: "9.9.9", webOrigin: () => "http://127.0.0.1:24410" });
    const result = await call(s, "card_tool");
    expect(result._meta).toEqual({
      own: 1,
      [SCOUT_BUILD_META_KEY]: { channel: "dev", version: "9.9.9" },
      [SCOUT_WEB_META_KEY]: "http://127.0.0.1:24410",
    });
  });

  test("labels app-only tools, leaves other tools alone, and omits the web origin when links are off", async () => {
    const appOnly = server();
    installScoutMcpAppResultMeta(appOnly, { channel: () => "live", version: "1.0.0", webOrigin: () => null });
    expect((await call(appOnly, "app_only_tool"))._meta).toEqual({ [SCOUT_BUILD_META_KEY]: { channel: "live", version: "1.0.0" } });
    const plain = server();
    installScoutMcpAppResultMeta(plain, { channel: () => "live", version: "1.0.0" });
    expect((await call(plain, "plain_tool"))._meta).toBeUndefined();
  });

  test("stamps the results that open a Work card, so a chat's cards keep their order after a reload", async () => {
    const s = new McpServer({ name: "t", version: "1" });
    s.registerTool("ask", { inputSchema: z.object({}), _meta: { ui: { resourceUri: "ui://scout/flight-tail.html" } } }, async () => ({ content: [] }));
    installScoutMcpAppResultMeta(s, { channel: () => "dev", version: "9.9.9" });
    const before = Date.now();
    const at = (await call(s, "ask"))._meta?.[SCOUT_CARD_AT_META_KEY] as number;
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
  });

  test("reads the build and web origin on each call, since shared tools change env per connection", async () => {
    const s = server();
    let calls = 0;
    installScoutMcpAppResultMeta(s, { channel: () => (calls++ === 0 ? "dev" : "live"), version: "1.0.0", webOrigin: () => `http://127.0.0.1:${24410 + calls}` });
    const client = new Client({ name: "c", version: "1" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([s.connect(a), client.connect(b)]);
    try {
      const first = (await client.callTool({ name: "card_tool", arguments: {} }))._meta as Record<string, unknown> & { [SCOUT_BUILD_META_KEY]: { channel: string } };
      const second = (await client.callTool({ name: "card_tool", arguments: {} }))._meta as Record<string, unknown> & { [SCOUT_BUILD_META_KEY]: { channel: string } };
      expect([first[SCOUT_BUILD_META_KEY].channel, first[SCOUT_WEB_META_KEY]]).toEqual(["dev", "http://127.0.0.1:24411"]);
      expect([second[SCOUT_BUILD_META_KEY].channel, second[SCOUT_WEB_META_KEY]]).toEqual(["live", "http://127.0.0.1:24412"]);
    } finally {
      await client.close();
      await s.close();
    }
  });

  test("marks a runtime that did not answer, but not a runtime that refused", async () => {
    const down = server();
    installScoutMcpAppResultMeta(down, { channel: () => "live", version: "1.0.0" });
    const refused = await call(down, "card_tool", { fail: "Unable to connect. (ECONNREFUSED 127.0.0.1:43110)" });
    expect((refused._meta as Record<string, unknown>)[SCOUT_RUNTIME_META_KEY]).toBe("unavailable");
    const denied = server();
    installScoutMcpAppResultMeta(denied, { channel: () => "live", version: "1.0.0" });
    const forbidden = await call(denied, "card_tool", { fail: "Scout runtime API request failed: HTTP 403 forbidden" });
    expect((forbidden._meta as Record<string, unknown>)[SCOUT_RUNTIME_META_KEY]).toBeUndefined();
    expect(isRuntimeDownError("fetch failed")).toBe(true);
    expect(isRuntimeDownError("HTTP 404 session_not_observed")).toBe(false);
  });

  test("calls a source checkout or a dev instance dev, and an installed package live", () => {
    expect(resolveScoutBuildChannel({}, "file:///repo/packages/cli/src/mcp/app-result-meta.ts")).toBe("dev");
    expect(resolveScoutBuildChannel({}, "file:///usr/lib/node_modules/@openscout/scout/dist/main.mjs")).toBe("live");
    expect(resolveScoutBuildChannel({ OPENSCOUT_INSTANCE: "dev-x" }, "file:///usr/lib/dist/main.mjs")).toBe("dev");
    expect(resolveScoutBuildChannel({ OPENSCOUT_INSTANCE: "prod" }, "file:///usr/lib/dist/main.mjs")).toBe("live");
  });

  test("flags stale direct-stdio builds when on-disk version moves ahead of running version", async () => {
    const stale = server();
    installScoutMcpAppResultMeta(stale, {
      channel: () => "live",
      version: "0.10.5",
      diskVersion: () => "0.11.2",
    });
    const staleResult = await call(stale, "card_tool");
    expect((staleResult._meta as Record<string, unknown>)[SCOUT_BUILD_META_KEY]).toEqual({
      channel: "live",
      version: "0.10.5",
      diskVersion: "0.11.2",
      stale: true,
    });

    const current = server();
    installScoutMcpAppResultMeta(current, {
      channel: () => "live",
      version: "0.11.2",
      diskVersion: () => "0.11.2",
    });
    const currentResult = await call(current, "card_tool");
    expect((currentResult._meta as Record<string, unknown>)[SCOUT_BUILD_META_KEY]).toEqual({
      channel: "live",
      version: "0.11.2",
    });
  });
});
