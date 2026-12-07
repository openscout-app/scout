import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createScoutMcpServer } from "../scout-mcp.ts";

test("the local board profile serves the view and executes tasks on the same board", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scout-board-app-"));
  const server = createScoutMcpServer({
    defaultCurrentDirectory: dir,
    env: { OPENSCOUT_MCP_PROFILE: "board", VB_MEMORY: "1", VB_CLAIMS_FILE: join(dir, "claims.json") },
  });
  const client = new Client({ name: "board-app-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const { tools } = await client.listTools();
    const find = (name: string) => tools.find(tool => tool.name === name);
    const uri = "ui://vb/board";
    expect(find("show_board_inline")?._meta?.ui).toMatchObject({ resourceUri: uri });
    expect(find("view_board")?._meta?.ui).toMatchObject({ resourceUri: uri });
    expect(find("vb_feed")?._meta?.ui).toMatchObject({ visibility: ["app"] });
    expect(find("vb_task_create")?.inputSchema).toMatchObject({ type: "object", required: ["channel", "title"] });

    const page = await client.readResource({ uri });
    const resource = page.contents[0];
    expect(resource).toMatchObject({ uri, mimeType: "text/html;profile=mcp-app" });
    if (!resource || !("text" in resource)) throw new Error("Expected a text resource");
    expect(resource.text).toContain("<script type=\"module\">");
    expect(resource.text).not.toContain("/*__APP_JS__*/");

    const invalid = await client.callTool({ name: "vb_task_create", arguments: {} });
    expect(invalid.isError).toBe(true);

    const create = await client.callTool({
      name: "vb_task_create",
      arguments: { channel: "general", title: "Check the MCP App" },
    });
    expect(create.isError).not.toBe(true);
    const view = await client.callTool({ name: "view_board", arguments: { channel: "general", lens: "tasks" } });
    expect(view.structuredContent).toMatchObject({ tasks: { counts: { open: 1 } } });
  } finally {
    await client.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
