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
    expect(find("vb_task_create")?.inputSchema).toMatchObject({ type: "object", required: ["title"] });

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

    // Conventions: a task with no channel goes to #work, and agents read the same names.
    const queued = await client.callTool({ name: "vb_task_create", arguments: { title: "Lands in the task queue" } });
    expect(queued.isError).not.toBe(true);
    const work = await client.callTool({ name: "view_board", arguments: { channel: "work", lens: "tasks" } });
    expect(work.structuredContent).toMatchObject({ channel: "work", tasks: { counts: { open: 1 } } });
    const instructions = client.getInstructions() ?? "";
    expect(instructions).toContain("#work (the task queue)");
    expect(instructions).toContain('board: "demo"');
  } finally {
    await client.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("with no board answering, the inline card falls back to the demo board", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scout-board-app-"));
  const server = createScoutMcpServer({
    defaultCurrentDirectory: dir,
    // Nothing listens on port 9: the board is unreachable.
    env: { OPENSCOUT_MCP_PROFILE: "board", BOARD_URL: "http://127.0.0.1:9/api/board", VB_CLAIMS_FILE: join(dir, "claims.json") },
  });
  const client = new Client({ name: "board-app-test", version: "1" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const shown = await client.callTool({ name: "show_board_inline", arguments: {} });
    expect(shown.isError).not.toBe(true);
    expect(shown.structuredContent).toMatchObject({ source: { label: "Demo board" }, board: { name: "demo" } });

    const named = await client.callTool({ name: "show_board_inline", arguments: { board: "demo", channel: "general" } });
    expect(named.structuredContent).toMatchObject({ board: { name: "demo" }, channel: "general" });
  } finally {
    await client.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
