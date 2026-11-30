import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ScoutComputerClient } from "@openscout/runtime";
import { registerComputerTools } from "./computer-tools.ts";

function fakeComputerClient(): ScoutComputerClient {
  return {
    async status() {
      return {
        source: "scout-computer",
        available: true,
        agentConnected: true,
        driveState: "idle",
        activeLeaseId: null,
        permissions: { accessibility: "granted", screenRecording: "granted" },
      };
    },
    async driveStatus() {
      return { connected: true, state: "idle", leases: [] };
    },
    async driveBegin(opts) {
      return { source: "scout-computer", ok: true, action: "drive_begin", leaseId: "lease-1", data: opts, at: 1000 };
    },
    async driveRelease(opts) {
      return { source: "scout-computer", ok: true, action: "drive_release", leaseId: opts.leaseId, at: 1000 };
    },
    async driveNote(opts) {
      return { source: "scout-computer", ok: true, action: "drive_note", leaseId: opts.leaseId, data: { line: opts.line }, at: 1000 };
    },
    async layerStatus() {
      return { active: true, owner: "detached", handoff: { via: "runtime", screenId: "screen-1" } };
    },
    async layerOpen(opts) {
      return { source: "scout-computer", ok: true, action: "layer_open", data: { active: true, subject: opts }, at: 1000 };
    },
    async layerClose() {
      return { source: "scout-computer", ok: true, action: "layer_close", data: { active: false }, at: 1000 };
    },
    async layerSnapshot(opts) {
      return { source: "scout-computer", ok: true, action: "layer_snapshot", outputPath: opts?.out ?? "/tmp/layer.png", at: 1000 };
    },
    async layerPip() {
      return { source: "scout-computer", ok: true, action: "layer_pip", data: { active: true }, at: 1000 };
    },
    async layerPlace(opts) {
      return { source: "scout-computer", ok: true, action: "layer_place", data: opts, at: 1000 };
    },
    async layerShare(opts) {
      return { source: "scout-computer", ok: true, action: "layer_share", data: opts, at: 1000 };
    },
    async listWindows(opts) {
      return { source: "scout-computer", ok: true, action: "windows", data: { query: opts ?? {}, windows: [{ id: 1, title: "Scout" }] }, at: 1000 };
    },
    async screenshot(opts) {
      return { source: "scout-computer", ok: true, action: "screenshot", outputPath: opts?.outputPath ?? "/tmp/test.png", at: 1000 };
    },
    async focus(opts) {
      return { source: "scout-computer", ok: true, action: "focus", data: opts, at: 1000 };
    },
    async inspect(opts) {
      return { source: "scout-computer", ok: true, action: "inspect", data: { target: opts, elements: [] }, at: 1000 };
    },
    async act(opts) {
      return { source: "scout-computer", ok: true, action: opts.kind, data: opts, at: 1000 };
    },
  };
}

const OPENER_SEES = "The screen's opener will see what an acting joiner puts there, in its snapshots and recordings; it still cannot act in or read an app its own lease does not name.";

describe("MCP scout_computer_* tools", () => {
  test("registers and executes all 17 scout_computer_* tools", async () => {
    const server = new McpServer({ name: "scout-computer-test", version: "0.0.1" });
    registerComputerTools(server, fakeComputerClient());
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "scout_computer_act",
        "scout_computer_drive_begin",
        "scout_computer_drive_note",
        "scout_computer_drive_release",
        "scout_computer_drive_status",
        "scout_computer_focus",
        "scout_computer_inspect",
        "scout_computer_layer_close",
        "scout_computer_layer_open",
        "scout_computer_layer_pip",
        "scout_computer_layer_place",
        "scout_computer_layer_share",
        "scout_computer_layer_snapshot",
        "scout_computer_layer_status",
        "scout_computer_screenshot",
        "scout_computer_status",
        "scout_computer_windows",
      ]);

      for (const tool of tools) {
        expect(tool.name.startsWith("scout_computer_")).toBe(true);
        expect(tool.title?.startsWith("Scout Computer · ")).toBe(true);
      }

      const statusRes = await client.callTool({ name: "scout_computer_status", arguments: {} });
      expect(statusRes.isError).toBe(false);
      expect(JSON.parse((statusRes.content as Array<{ text: string }>)[0]!.text).agentConnected).toBe(true);

      const driveRes = await client.callTool({
        name: "scout_computer_drive_begin",
        arguments: { task: "Verify settings", targets: ["com.google.Chrome"] },
      });
      expect(driveRes.isError).toBe(false);
      expect(JSON.parse((driveRes.content as Array<{ text: string }>)[0]!.text).leaseId).toBe("lease-1");

      const noteRes = await client.callTool({
        name: "scout_computer_drive_note",
        arguments: { line: "Checking robots.txt", leaseId: "lease-1" },
      });
      expect(noteRes.isError).toBe(false);
      expect(JSON.parse((noteRes.content as Array<{ text: string }>)[0]!.text).data.line).toBe("Checking robots.txt");

      const layerOpenRes = await client.callTool({
        name: "scout_computer_layer_open",
        arguments: { bundleId: "com.google.Chrome", leaseId: "lease-1" },
      });
      expect(layerOpenRes.isError).toBe(false);
      expect(JSON.parse((layerOpenRes.content as Array<{ text: string }>)[0]!.text).action).toBe("layer_open");
      expect((await client.callTool({ name: "scout_computer_layer_status", arguments: {} })).isError).toBe(false);

      const layerSnapRes = await client.callTool({
        name: "scout_computer_layer_snapshot",
        arguments: { out: "/tmp/layer-snap.png" },
      });
      expect(layerSnapRes.isError).toBe(false);
      expect(JSON.parse((layerSnapRes.content as Array<{ text: string }>)[0]!.text).outputPath).toBe("/tmp/layer-snap.png");

      const actRes = await client.callTool({
        name: "scout_computer_act",
        arguments: { kind: "click", x: 10, y: 20 },
      });
      expect(actRes.isError).toBe(false);
      expect(JSON.parse((actRes.content as Array<{ text: string }>)[0]!.text).action).toBe("click");
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  test("scout_computer_drive_note describes the activity line and returns a failed receipt as an error", async () => {
    const server = new McpServer({ name: "scout-computer-note-test", version: "0.0.1" });
    registerComputerTools(server, {
      ...fakeComputerClient(),
      async driveNote(opts) {
        if (opts.line === "fail") {
          return { source: "scout-computer", ok: false, action: "drive_note", error: "Unsupported method drive.touch", at: 1000 };
        }
        return { source: "scout-computer", ok: true, action: "drive_note", leaseId: "lease-1", data: { line: "x".repeat(200), truncated: true, status: "driving" }, at: 1000 };
      },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const { tools } = await client.listTools();
      const description = tools.find((tool) => tool.name === "scout_computer_drive_note")?.description ?? "";
      expect(description).toContain("current activity line");
      expect(description).toContain("data.truncated");

      const failed = await client.callTool({ name: "scout_computer_drive_note", arguments: { line: "fail" } });
      expect(failed.isError).toBe(true);
      const failedReceipt = JSON.parse((failed.content as Array<{ text: string }>)[0]!.text);
      expect(failedReceipt).toMatchObject({ ok: false, action: "drive_note", error: "Unsupported method drive.touch" });

      const trimmed = await client.callTool({ name: "scout_computer_drive_note", arguments: { line: "x".repeat(260) } });
      expect(trimmed.isError).toBe(false);
      expect(JSON.parse((trimmed.content as Array<{ text: string }>)[0]!.text).data).toEqual({ line: "x".repeat(200), truncated: true, status: "driving" });
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  test("scout_computer_drive_begin takes targets, tiers and screen and says what consent means", async () => {
    const server = new McpServer({ name: "scout-computer-scope-test", version: "0.0.1" });
    registerComputerTools(server, fakeComputerClient());
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const { tools } = await client.listTools();
      const begin = tools.find((tool) => tool.name === "scout_computer_drive_begin")!;
      expect(Object.keys(begin.inputSchema.properties ?? {})).toEqual(expect.arrayContaining(["targets", "tiers", "screen"]));
      for (const phrase of ["agent-screen", "tiers is read", "act (pointer, keys, text)", "live", "data.consent", "pending until they decide", "scoped_lease_required", "host_agent_unsupported"]) {
        expect(begin.description, phrase).toContain(phrase);
      }
      for (const tool of tools) expect(tool.description ?? "", tool.name).not.toMatch(/broker/i);
      for (const name of ["open", "place", "share", "close", "status", "snapshot", "pip"]) {
        const layer = tools.find((tool) => tool.name === `scout_computer_layer_${name}`)!;
        expect(Object.keys(layer.inputSchema.properties ?? {}), name).toContain("leaseId");
        expect(layer.description, name).toContain("Without a lease the call is refused (scoped_lease_required)");
      }
      // Moving an app's windows is said plainly, with where they go and that they come back.
      for (const name of ["open", "place"]) {
        const layer = tools.find((tool) => tool.name === `scout_computer_layer_${name}`)!;
        expect(Object.keys(layer.inputSchema.properties ?? {}), name).toContain("apps");
        for (const phrase of ["open windows", "move to the agent's own screen", "go back when the run ends"]) expect(layer.description, `${name}: ${phrase}`).toContain(phrase);
      }
      const placed = await client.callTool({ name: "scout_computer_layer_place", arguments: { apps: ["com.apple.mail"], leaseId: "lease-1" } });
      expect(JSON.parse((placed.content as Array<{ text: string }>)[0]!.text).data).toEqual({ apps: ["com.apple.mail"], leaseId: "lease-1" });
      for (const bad of [{}, { apps: [] }, { apps: ["a", "b", "c", "d", "e"] }, { apps: "com.apple.mail" }]) {
        expect((await client.callTool({ name: "scout_computer_layer_place", arguments: bad })).isError, JSON.stringify(bad)).toBe(true);
      }
      // The drive token never passes through MCP: no tool takes one, and begin does not ask for it back.
      for (const tool of tools) expect(JSON.stringify(tool.inputSchema), tool.name).not.toMatch(/driveToken|revealDriveToken/);

      const scoped = await client.callTool({ name: "scout_computer_drive_begin", arguments: { task: "Read mail", targets: ["com.apple.mail"], tiers: ["read", "act"], screen: "agent" } });
      expect(JSON.parse((scoped.content as Array<{ text: string }>)[0]!.text).data).toEqual({ task: "Read mail", targets: ["com.apple.mail"], tiers: ["read", "act"], screen: "agent" });
      // targets is required: a begin that names none is refused before the client is asked.
      expect(begin.inputSchema.required).toEqual(expect.arrayContaining(["task", "targets"]));
      for (const bad of [{ targets: undefined }, { targets: [] }, { tiers: ["admin"] }, { screen: "both" }, { targets: "com.apple.mail" }]) {
        const refused = await client.callTool({ name: "scout_computer_drive_begin", arguments: { task: "t", targets: ["com.apple.mail"], ...bad } });
        expect(refused.isError, JSON.stringify(bad)).toBe(true);
      }
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  test("sharing and joining: closed word lists on the existing tools, and one new tool to change the level", async () => {
    const server = new McpServer({ name: "test", version: "0.0.1" });
    registerComputerTools(server, fakeComputerClient());
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const data = (result: Awaited<ReturnType<typeof client.callTool>>) => JSON.parse((result.content as Array<{ text: string }>)[0]!.text).data;
    try {
      const { tools } = await client.listTools();
      const tool = (name: string) => tools.find((entry) => entry.name === name)!;
      const properties = (name: string) => (tool(name).inputSchema.properties ?? {}) as Record<string, { enum?: string[] }>;
      expect(properties("scout_computer_drive_begin").joinRole?.enum).toEqual(["watch", "act"]);
      expect(Object.keys(properties("scout_computer_drive_begin"))).toContain("joinScreen");
      expect(properties("scout_computer_layer_open").sharing?.enum).toEqual(["private", "watch", "act"]);
      expect(properties("scout_computer_layer_share").sharing?.enum).toEqual(["private", "watch", "act"]);
      expect(tool("scout_computer_layer_share").inputSchema.required).toEqual(["sharing"]);
      expect(Object.keys(properties("scout_computer_layer_share")).sort()).toEqual(["leaseId", "screenId", "sharing"]);
      for (const phrase of ["joinScreen", "joinRole", "A watcher sees everything on the screen", "Joining gives no app", "A join cannot have any-app in targets", "no lease is begun", OPENER_SEES]) {
        expect(tool("scout_computer_drive_begin").description, phrase).toContain(phrase);
      }
      for (const phrase of ["Only the lease that opened the screen", "the windows they placed go back first", "Raising it adds nobody", "scoped lease", OPENER_SEES]) {
        expect(tool("scout_computer_layer_share").description, phrase).toContain(phrase);
      }
      expect(tool("scout_computer_layer_open").description).toContain("private (the default)");
      for (const entry of tools) expect(`${entry.title} ${entry.description}`, entry.name).not.toMatch(/broker|\bMac\b|pilot|coming soon|Needs you/i);

      const join = { task: "Watch", targets: ["agent-screen"], tiers: ["read"], joinScreen: "screen-9", joinRole: "watch" };
      expect(data(await client.callTool({ name: "scout_computer_drive_begin", arguments: join }))).toEqual(join);
      expect(data(await client.callTool({ name: "scout_computer_layer_open", arguments: { leaseId: "lease-1", sharing: "act" } })).subject).toEqual({ leaseId: "lease-1", sharing: "act" });
      expect(data(await client.callTool({ name: "scout_computer_layer_share", arguments: { sharing: "watch", leaseId: "lease-1", screenId: "screen-1" } }))).toEqual({ sharing: "watch", leaseId: "lease-1", screenId: "screen-1" });
      const refused: Array<[string, Record<string, unknown>]> = [
        ["scout_computer_drive_begin", { task: "t", targets: ["agent-screen"], joinScreen: "screen-9", joinRole: "opener" }], ["scout_computer_drive_begin", { task: "t", targets: ["agent-screen"], joinScreen: "", joinRole: "watch" }],
        ["scout_computer_drive_begin", { task: "t", targets: ["agent-screen"], joinScreen: "s".repeat(129), joinRole: "watch" }], ["scout_computer_drive_begin", { task: "t", targets: ["agent-screen"], joinScreen: 7, joinRole: "watch" }],
        ["scout_computer_layer_open", { sharing: "public" }], ["scout_computer_layer_open", { sharing: ["watch"] }],
        ["scout_computer_layer_share", {}], ["scout_computer_layer_share", { sharing: "everyone" }], ["scout_computer_layer_share", { sharing: "opener" }],
      ];
      for (const [name, bad] of refused) expect((await client.callTool({ name, arguments: bad })).isError, `${name} ${JSON.stringify(bad)}`).toBe(true);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  test("inputs the runtime cannot carry are gone from the schemas, and no description names another way", async () => {
    const server = new McpServer({ name: "test", version: "0.0.1" });
    const refusal = "Scout Computer reads and acts on an app only under a scoped lease. Nothing was run. (scoped_lease_required)";
    registerComputerTools(server, {
      ...fakeComputerClient(),
      async layerStatus() { return { active: false, handoff: { via: "runtime", error: refusal, code: "scoped_lease_required" } }; },
      async act(opts) { return { source: "scout-computer", ok: false, action: opts.kind, error: refusal, data: { code: "scoped_lease_required", via: "runtime", sent: opts }, at: 1000 }; },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const { tools } = await client.listTools();
      const keys = (name: string) => Object.keys(tools.find((tool) => tool.name === name)!.inputSchema.properties ?? {}).sort();
      expect(keys("scout_computer_screenshot")).toEqual(["app", "bundleId", "leaseId", "outputPath", "pid", "windowId"]);
      expect(keys("scout_computer_windows")).toEqual(["app", "bundleId", "leaseId", "pid"]);
      expect(keys("scout_computer_focus")).toEqual(["app", "bundleId", "launch", "leaseId", "pid"]);
      expect(keys("scout_computer_layer_open")).toEqual(["apps", "bundleId", "height", "leaseId", "pip", "sharing", "width"]);
      expect(keys("scout_computer_act")).not.toContain("imagePath");
      for (const gone of ["pointerControl", "showSupervisionLabel", "attentionApproval"]) expect(keys("scout_computer_drive_begin")).not.toContain(gone);
      for (const tool of tools) expect(`${tool.title} ${tool.description}`, tool.name).not.toMatch(/older|blink|another way|fall ?back|attention lease/i);
      // A refusal is an error to the caller, with the client's sentence; a removed input never reaches the client.
      const act = await client.callTool({ name: "scout_computer_act", arguments: { kind: "ocr", imagePath: "/tmp/x.png" } });
      expect(act.isError).toBe(true);
      const receipt = JSON.parse((act.content as Array<{ text: string }>)[0]!.text);
      expect(receipt.error).toBe(refusal);
      expect(JSON.stringify(receipt.data.sent)).not.toContain("imagePath");
      const status = await client.callTool({ name: "scout_computer_layer_status", arguments: {} });
      expect(status.isError).toBe(true);
      expect(JSON.parse((status.content as Array<{ text: string }>)[0]!.text).handoff.code).toBe("scoped_lease_required");
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});
