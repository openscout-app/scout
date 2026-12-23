import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  DEFINED_OPERATIONS,
  ROOMS_CONVENE_OPERATION,
  ROOMS_CONVENE_STATUS_OPERATION,
} from "@openscout/runtime/operations";
import { parseOperationCliArgs, renderOperationHelp } from "./operation-cli.ts";
import { registerOperationTools } from "../mcp/tools/operation-tools.ts";

describe("operation CLI & MCP projections", () => {
  test("parses positional, repeatable, alias, and JSON CLI flags from the operation schema", async () => {
    const parsed = await parseOperationCliArgs(ROOMS_CONVENE_OPERATION, [
      "sync-room",
      "-v",
      "vercel-board",
      "-p",
      "operator",
      "--participant",
      "host:peer-a:/repo/app:claude",
      "--timeout",
      "120",
      "--board",
      '{"team":"acme","board":"sync","channel":"scout/work"}',
      "-m",
      "Meet here",
    ]);

    expect(parsed.help).toBe(false);
    expect(parsed.input).toEqual({
      title: "sync-room",
      venue: "vercel-board",
      participants: ["operator", "host:peer-a:/repo/app:claude"],
      joinTimeoutSeconds: 120,
      board: { team: "acme", board: "sync", channel: "scout/work" },
      message: "Meet here",
    });

    const validated = ROOMS_CONVENE_OPERATION.input.parse(parsed.input);
    expect(validated.onMissing).toBe("scoutbot");
  });

  test("generates CLI help text directly from the operation definition", () => {
    const help = renderOperationHelp(ROOMS_CONVENE_OPERATION);
    expect(help).toContain("Convene Room");
    expect(help).toContain("scout room convene <title> [options]");
    expect(help).toContain("--join-timeout-seconds");
    expect(help).toContain("API: POST /v1/rooms/convene");
    expect(help).toContain("MCP: room_convene");
    expect(help).toContain("convene.operatorUrl");
  });

  test("projects DEFINED_OPERATIONS into MCP tools and calls the broker HTTP endpoints", async () => {
    const calls: Array<{ path: string; method: string; body?: string }> = [];
    const server = new McpServer({ name: "op-test", version: "1.0.0" });
    registerOperationTools(server, DEFINED_OPERATIONS, async (path, init) => {
      calls.push({ path, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : undefined });
      return { ok: true, path };
    });

    const client = new Client({ name: "op-client", version: "1.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    try {
      await Promise.all([server.connect(b), client.connect(a)]);
      const { tools } = await client.listTools();
      const names = tools.map((t) => t.name).sort();
      expect(names).toEqual(["room_convene", "room_convene_status", "room_read", "room_say"]);
      for (const name of ["room_convene", "room_convene_status"]) {
        const description = tools.find((tool) => tool.name === name)?.description;
        expect(description).toContain("convene.operatorUrl");
        expect(description).toContain("convene.roomUrl");
      }

      await client.callTool({
        name: "room_convene",
        arguments: { title: "demo", participants: ["operator"] },
      });
      await client.callTool({
        name: "room_convene_status",
        arguments: { id: "cnv-123", reconcile: true },
      });
      await client.callTool({
        name: "room_read",
        arguments: { room: "demo", limit: 10 },
      });
      await client.callTool({
        name: "room_say",
        arguments: { room: "demo", body: "hi there" },
      });

      expect(calls[0]?.method).toBe("POST");
      expect(calls[0]?.path).toBe("/v1/rooms/convene");
      expect(calls[1]?.method).toBe("GET");
      expect(calls[1]?.path).toBe("/v1/rooms/convene?id=cnv-123&reconcile=true&limit=20");
      expect(calls[2]?.method).toBe("GET");
      expect(calls[2]?.path).toBe("/v1/rooms/messages?room=demo&limit=10");
      expect(calls[3]?.method).toBe("POST");
      expect(calls[3]?.path).toBe("/v1/rooms/messages");
    } finally {
      await client.close();
      await server.close();
    }
  });

  test("supports --input-file merged with CLI flag overrides", async () => {
    const parsed = await parseOperationCliArgs(
      ROOMS_CONVENE_STATUS_OPERATION,
      ["--input-file", "/virtual/status.json", "--limit", "5"],
      {
        readTextFile: async () => JSON.stringify({ reconcile: false, limit: 50 }),
      },
    );
    expect(parsed.input).toEqual({ reconcile: false, limit: 5 });
  });
});
