import { required } from "../../lib/shared/errors.ts";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ScoutComputerClient } from "@openscout/runtime";
import { registerComputerTools } from "./computer-tools.ts";
import { ARTIFACT_PREVIEW_IMAGE_CAP } from "../mcp-apps.ts";
import { noisyPng } from "../test-helpers/noisy-png.ts";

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
    async layerRecord(opts) {
      return { source: "scout-computer", ok: true, action: `layer_record_${opts.action}`, outputPath: opts.out ?? "/tmp/screen.mov", data: { recordingPath: opts.out ?? "/tmp/screen.mov" }, at: 1000 };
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

describe("MCP scua_* tools", () => {
  test("registers and executes all 19 scua_* tools", async () => {
    const server = new McpServer({ name: "scout-computer-test", version: "0.0.1" });
    registerComputerTools(server, fakeComputerClient());
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "scua_act",
        "scua_drive_begin",
        "scua_drive_note",
        "scua_drive_release",
        "scua_drive_status",
        "scua_drive_wait",
        "scua_focus",
        "scua_inspect",
        "scua_layer_close",
        "scua_layer_open",
        "scua_layer_pip",
        "scua_layer_place",
        "scua_layer_record",
        "scua_layer_share",
        "scua_layer_snapshot",
        "scua_layer_status",
        "scua_screenshot",
        "scua_status",
        "scua_windows",
      ]);

      for (const tool of tools) {
        expect(tool.name.startsWith("scua_")).toBe(true);
        expect(tool.title?.startsWith("Scout Computer · ")).toBe(true);
      }

      const statusRes = await client.callTool({ name: "scua_status", arguments: {} });
      expect(statusRes.isError).toBe(false);
      const statusPayload = JSON.parse((statusRes.content as Array<{ text: string }>)[0].text);
      expect(statusPayload.agentConnected).toBe(true);
      expect(statusPayload.startHint).toBeUndefined();

      const driveRes = await client.callTool({
        name: "scua_drive_begin",
        arguments: { task: "Verify settings", targets: ["com.google.Chrome"] },
      });
      expect(driveRes.isError).toBe(false);
      expect(JSON.parse((driveRes.content as Array<{ text: string }>)[0].text).leaseId).toBe("lease-1");

      const noteRes = await client.callTool({
        name: "scua_drive_note",
        arguments: { line: "Checking robots.txt", leaseId: "lease-1" },
      });
      expect(noteRes.isError).toBe(false);
      expect(JSON.parse((noteRes.content as Array<{ text: string }>)[0].text).data.line).toBe("Checking robots.txt");

      const layerOpenRes = await client.callTool({
        name: "scua_layer_open",
        arguments: { bundleId: "com.google.Chrome", leaseId: "lease-1" },
      });
      expect(layerOpenRes.isError).toBe(false);
      expect(JSON.parse((layerOpenRes.content as Array<{ text: string }>)[0].text).action).toBe("layer_open");
      expect((await client.callTool({ name: "scua_layer_status", arguments: {} })).isError).toBe(false);

      const layerSnapRes = await client.callTool({
        name: "scua_layer_snapshot",
        arguments: { out: "/tmp/layer-snap.png" },
      });
      expect(layerSnapRes.isError).toBe(false);
      expect(JSON.parse((layerSnapRes.content as Array<{ text: string }>)[0].text).outputPath).toBe("/tmp/layer-snap.png");

      const actRes = await client.callTool({
        name: "scua_act",
        arguments: { kind: "click", x: 10, y: 20, clickCount: 3, button: "center" },
      });
      expect(actRes.isError).toBe(false);
      expect(JSON.parse((actRes.content as Array<{ text: string }>)[0].text)).toMatchObject({
        action: "click", data: { clickCount: 3, button: "center" },
      });
      for (const invalid of [{ clickCount: 0 }, { clickCount: 2.5 }, { clickCount: 4 }, { button: "middle" }]) {
        expect((await client.callTool({ name: "scua_act", arguments: { kind: "click", x: 10, y: 20, ...invalid } })).isError).toBe(true);
      }
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  test("scua_layer_snapshot and scua_screenshot carry the capture as an MCP image block, downscaled when over the cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-capture-inline-test-"));
    const server = new McpServer({ name: "scout-computer-test", version: "0.0.1" });
    registerComputerTools(server, fakeComputerClient());
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    type Block = { type: string; text?: string; data?: string; mimeType?: string };
    type Structured = { preview?: { kind?: string; dataUri?: string; downscaled?: boolean; sourceWidth?: number; sourceHeight?: number } };

    try {
      const big = join(dir, "layer.png");
      const bigPng = noisyPng(800, 400);
      expect(bigPng.length).toBeGreaterThan(ARTIFACT_PREVIEW_IMAGE_CAP);
      writeFileSync(big, bigPng);
      const snap = await client.callTool({ name: "scua_layer_snapshot", arguments: { out: big } });
      expect(snap.isError).toBe(false);
      const snapContent = snap.content as Block[];
      expect(snapContent).toHaveLength(2);
      expect(JSON.parse(required(snapContent[0].text, "snapContent")).outputPath).toBe(big);
      expect(snapContent[1]).toMatchObject({ type: "image", mimeType: "image/jpeg" });
      expect(Buffer.from(required(snapContent[1].data, "snapContent"), "base64").length).toBeLessThanOrEqual(ARTIFACT_PREVIEW_IMAGE_CAP);
      const snapPreview = (snap.structuredContent as Structured).preview;
      expect(snapPreview).toMatchObject({ kind: "image", downscaled: true, sourceWidth: 800, sourceHeight: 400 });
      expect(snapPreview?.dataUri).toBe(`data:image/jpeg;base64,${snapContent[1].data}`);
      expect(readFileSync(big).equals(bigPng)).toBe(true);

      const small = join(dir, "shot.png");
      writeFileSync(small, noisyPng(64, 64));
      const shot = await client.callTool({ name: "scua_screenshot", arguments: { outputPath: small } });
      expect(shot.isError).toBe(false);
      const shotContent = shot.content as Block[];
      expect(shotContent).toHaveLength(2);
      expect(shotContent[1]).toMatchObject({ type: "image", mimeType: "image/png", data: readFileSync(small).toString("base64") });

      // No file at the path: the receipt alone.
      const missing = await client.callTool({ name: "scua_screenshot", arguments: { outputPath: join(dir, "missing.png") } });
      expect(missing.content as Block[]).toHaveLength(1);
    } finally {
      await Promise.all([client.close(), server.close()]);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("remote captures and failed local receipts never inline a matching local file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-capture-guard-"));
    const path = join(dir, "local.png");
    writeFileSync(path, noisyPng(32, 32));
    const computer = { ...fakeComputerClient(), remoteHost: "peer" as string | undefined };
    const server = new McpServer({ name: "scout-computer-test", version: "0.0.1" });
    registerComputerTools(server, computer);
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.1" });
    try {
      await Promise.all([server.connect(st), client.connect(ct)]);
      const shot = () => client.callTool({ name: "scua_screenshot", arguments: { outputPath: path } });
      const remote = await shot();
      expect(remote.isError).toBe(false);
      expect(remote.content).toHaveLength(1);
      expect((remote.structuredContent as { preview?: unknown }).preview).toBeUndefined();
      computer.remoteHost = undefined;
      computer.screenshot = async () => ({ ok: false, action: "screenshot", outputPath: path, at: 1000 });
      const failed = await shot();
      expect(failed.isError).toBe(true);
      expect(failed.content).toHaveLength(1);
      expect((failed.structuredContent as { preview?: unknown }).preview).toBeUndefined();
    } finally {
      await Promise.all([client.close(), server.close()]);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("scua_drive_note describes the activity line and returns a failed receipt as an error", async () => {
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
      const description = tools.find((tool) => tool.name === "scua_drive_note")?.description ?? "";
      expect(description).toContain("current activity line");
      expect(description).toContain("data.truncated");

      const failed = await client.callTool({ name: "scua_drive_note", arguments: { line: "fail" } });
      expect(failed.isError).toBe(true);
      const failedReceipt = JSON.parse((failed.content as Array<{ text: string }>)[0].text);
      expect(failedReceipt).toMatchObject({ ok: false, action: "drive_note", error: "Unsupported method drive.touch" });

      const trimmed = await client.callTool({ name: "scua_drive_note", arguments: { line: "x".repeat(260) } });
      expect(trimmed.isError).toBe(false);
      expect(JSON.parse((trimmed.content as Array<{ text: string }>)[0].text).data).toEqual({ line: "x".repeat(200), truncated: true, status: "driving" });
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  test("scua_drive_begin takes targets, tiers and screen and says what consent means", async () => {
    const server = new McpServer({ name: "scout-computer-scope-test", version: "0.0.1" });
    registerComputerTools(server, fakeComputerClient());
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const { tools } = await client.listTools();
      const begin = required(tools.find((tool) => tool.name === "scua_drive_begin"), "tools");
      expect(Object.keys(begin.inputSchema.properties ?? {})).toEqual(expect.arrayContaining(["targets", "tiers", "screen"]));
      for (const phrase of ["agent-screen", "tiers is read", "act (pointer, keys, text)", "live", "data.consent", "pending until they decide", "scoped_lease_required", "host_agent_unsupported"]) {
        expect(begin.description, phrase).toContain(phrase);
      }
      for (const tool of tools) expect(tool.description ?? "", tool.name).not.toMatch(/broker/i);
      for (const name of ["open", "place", "share", "close", "status", "snapshot", "pip"]) {
        const layer = required(tools.find((tool) => tool.name === `scua_layer_${name}`), "tools");
        expect(Object.keys(layer.inputSchema.properties ?? {}), name).toContain("leaseId");
        expect(layer.description, name).toContain("Without a lease the call is refused (scoped_lease_required)");
      }
      // Moving an app's windows is said plainly, with where they go and that they come back.
      for (const name of ["open", "place"]) {
        const layer = required(tools.find((tool) => tool.name === `scua_layer_${name}`), "tools");
        expect(Object.keys(layer.inputSchema.properties ?? {}), name).toContain("apps");
        for (const phrase of ["open windows", "move to the agent's own screen", "go back when the run ends"]) expect(layer.description, `${name}: ${phrase}`).toContain(phrase);
      }
      const placed = await client.callTool({ name: "scua_layer_place", arguments: { apps: ["com.apple.mail"], leaseId: "lease-1" } });
      expect(JSON.parse((placed.content as Array<{ text: string }>)[0].text).data).toEqual({ apps: ["com.apple.mail"], leaseId: "lease-1" });
      const byProfile = await client.callTool({ name: "scua_layer_place", arguments: { profile: "agent-browser" } });
      expect(JSON.parse((byProfile.content as Array<{ text: string }>)[0].text).data).toEqual({ profile: "agent-browser" });
      for (const bad of [{}, { apps: [] }, { apps: ["a", "b", "c", "d", "e"] }, { apps: "com.apple.mail" }, { profile: "" }]) {
        expect((await client.callTool({ name: "scua_layer_place", arguments: bad })).isError, JSON.stringify(bad)).toBe(true);
      }
      // The drive token never passes through MCP: no tool takes one, and begin does not ask for it back.
      for (const tool of tools) expect(JSON.stringify(tool.inputSchema), tool.name).not.toMatch(/driveToken|revealDriveToken/);

      const scoped = await client.callTool({ name: "scua_drive_begin", arguments: { task: "Read mail", targets: ["com.apple.mail"], tiers: ["read", "act"], screen: "agent" } });
      expect(JSON.parse((scoped.content as Array<{ text: string }>)[0].text).data).toEqual({ task: "Read mail", targets: ["com.apple.mail"], tiers: ["read", "act"], screen: "agent" });
      // targets is required: a begin that names none is refused before the client is asked.
      expect(begin.inputSchema.required).toEqual(expect.arrayContaining(["task", "targets"]));
      for (const bad of [{ targets: undefined }, { targets: [] }, { tiers: ["admin"] }, { screen: "both" }, { targets: "com.apple.mail" }]) {
        const refused = await client.callTool({ name: "scua_drive_begin", arguments: { task: "t", targets: ["com.apple.mail"], ...bad } });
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
    const data = (result: Awaited<ReturnType<typeof client.callTool>>) => JSON.parse((result.content as Array<{ text: string }>)[0].text).data;
    try {
      const { tools } = await client.listTools();
      const tool = (name: string) => required(tools.find((entry) => entry.name === name), "tools");
      const properties = (name: string) => (tool(name).inputSchema.properties ?? {}) as Record<string, { enum?: string[] }>;
      expect(properties("scua_drive_begin").joinRole?.enum).toEqual(["watch", "act"]);
      expect(Object.keys(properties("scua_drive_begin"))).toContain("joinScreen");
      expect(properties("scua_layer_open").sharing?.enum).toEqual(["private", "watch", "act"]);
      expect(properties("scua_layer_share").sharing?.enum).toEqual(["private", "watch", "act"]);
      expect(tool("scua_layer_share").inputSchema.required).toEqual(["sharing"]);
      expect(Object.keys(properties("scua_layer_share")).sort()).toEqual(["leaseId", "screenId", "sharing"]);
      for (const phrase of ["joinScreen", "joinRole", "A watcher sees everything on the screen", "Joining gives no app", "A join cannot have any-app in targets", "no lease is begun", OPENER_SEES]) {
        expect(tool("scua_drive_begin").description, phrase).toContain(phrase);
      }
      for (const phrase of ["Only the lease that opened the screen", "the windows they placed go back first", "Raising it adds nobody", "scoped lease", OPENER_SEES]) {
        expect(tool("scua_layer_share").description, phrase).toContain(phrase);
      }
      expect(tool("scua_layer_open").description).toContain("private (the default)");
      for (const entry of tools) expect(`${entry.title} ${entry.description}`, entry.name).not.toMatch(/broker|\bMac\b|pilot|coming soon|Needs you/i);

      const join = { task: "Watch", targets: ["agent-screen"], tiers: ["read"], joinScreen: "screen-9", joinRole: "watch" };
      expect(data(await client.callTool({ name: "scua_drive_begin", arguments: join }))).toEqual(join);
      expect(data(await client.callTool({ name: "scua_layer_open", arguments: { leaseId: "lease-1", sharing: "act" } })).subject).toEqual({ leaseId: "lease-1", sharing: "act" });
      expect(data(await client.callTool({ name: "scua_layer_share", arguments: { sharing: "watch", leaseId: "lease-1", screenId: "screen-1" } }))).toEqual({ sharing: "watch", leaseId: "lease-1", screenId: "screen-1" });
      const refused: Array<[string, Record<string, unknown>]> = [
        ["scua_drive_begin", { task: "t", targets: ["agent-screen"], joinScreen: "screen-9", joinRole: "opener" }], ["scua_drive_begin", { task: "t", targets: ["agent-screen"], joinScreen: "", joinRole: "watch" }],
        ["scua_drive_begin", { task: "t", targets: ["agent-screen"], joinScreen: "s".repeat(129), joinRole: "watch" }], ["scua_drive_begin", { task: "t", targets: ["agent-screen"], joinScreen: 7, joinRole: "watch" }],
        ["scua_layer_open", { sharing: "public" }], ["scua_layer_open", { sharing: ["watch"] }],
        ["scua_layer_share", {}], ["scua_layer_share", { sharing: "everyone" }], ["scua_layer_share", { sharing: "opener" }],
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
      const keys = (name: string) => Object.keys(required(tools.find((tool) => tool.name === name), "tools").inputSchema.properties ?? {}).sort();
      expect(keys("scua_screenshot")).toEqual(["bundleId", "leaseId", "outputPath", "pid", "windowId"]);
      expect(keys("scua_windows")).toEqual(["bundleId", "leaseId", "pid"]);
      expect(keys("scua_focus")).toEqual(["bundleId", "launch", "leaseId", "pid", "windowId"]);
      expect(keys("scua_inspect")).toEqual(["bundleId", "leaseId", "pid", "windowId"]);
      expect(keys("scua_act")).toContain("windowId");
      expect(keys("scua_layer_open")).toEqual(["apps", "bundleId", "codec", "fidelity", "fps", "height", "leaseId", "pip", "profile", "record", "sharing", "width"]);
      expect(keys("scua_layer_record")).toEqual(["action", "codec", "fidelity", "fps", "leaseId", "out", "screenId"]);
      expect(keys("scua_layer_place")).toEqual(["apps", "leaseId", "profile", "screenId"]);
      for (const gone of ["imagePath", "app"]) expect(keys("scua_act")).not.toContain(gone);
      for (const gone of ["pointerControl", "showSupervisionLabel", "attentionApproval"]) expect(keys("scua_drive_begin")).not.toContain(gone);
      for (const tool of tools) expect(`${tool.title} ${tool.description}`, tool.name).not.toMatch(/older|blink|another way|fall ?back|attention lease|app name/i);
      // A refusal from the client is an error to the caller, with the client's sentence.
      const act = await client.callTool({ name: "scua_act", arguments: { kind: "ocr", bundleId: "com.apple.mail" } });
      expect(act.isError).toBe(true);
      expect(JSON.parse((act.content as Array<{ text: string }>)[0].text).error).toBe(refusal);
      const status = await client.callTool({ name: "scua_layer_status", arguments: {} });
      expect(status.isError).toBe(true);
      expect(JSON.parse((status.content as Array<{ text: string }>)[0].text).handoff.code).toBe("scoped_lease_required");
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  test("an input a tool once took is refused by name before the client is asked, and never dropped", async () => {
    const server = new McpServer({ name: "test", version: "0.0.1" });
    const asked: string[] = [];
    const fake = fakeComputerClient();
    const recording = Object.fromEntries(Object.entries(fake).map(([name, method]) =>
      [name, (...args: unknown[]) => { asked.push(name); return (method as (...all: unknown[]) => unknown).apply(fake, args); }])) as unknown as ScoutComputerClient;
    registerComputerTools(server, recording);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const APP = "app is not taken: an app is named by its bundle id, not its display name. Pass bundleId; scua_windows with no arguments lists the bundle ids.";
    const LAYER = "is not taken: name apps by bundle id with apps (or bundleId), and all their open windows move.";
    const lease = { leaseId: "lease-1" };
    const safari = { bundleId: "com.apple.Safari" };
    const removed: Array<[string, Record<string, unknown>, string]> = [
      ["scua_drive_begin", { task: "t", targets: ["com.apple.Safari"], pointerControl: true }, "pointerControl is not taken: name what the run may do with targets and tiers."],
      ["scua_drive_begin", { task: "t", targets: ["com.apple.Safari"], showSupervisionLabel: false }, "showSupervisionLabel is not taken: the supervision HUD always names the run."],
      ["scua_drive_begin", { task: "t", targets: ["com.apple.Safari"], attentionApproval: "approved" }, "attentionApproval is not taken: the operator is asked at the host."],
      ["scua_layer_open", { ...lease, pid: 42 }, `pid ${LAYER}`],
      ["scua_layer_open", { ...lease, ...safari, windowId: 7 }, `windowId ${LAYER}`],
      ["scua_layer_open", { ...lease, ...safari, windowTitle: "Inbox" }, `windowTitle ${LAYER}`],
      ["scua_windows", { ...lease, ...safari, raise: true }, "raise is not taken: list windows without it, and bring an app forward with scua_focus."],
      ["scua_windows", { app: "Safari" }, APP],
      ["scua_screenshot", { ...lease, ...safari, region: { x: 0, y: 0, width: 5, height: 5 } }, "region is not taken: a screenshot is of one app's window, and no lease covers a region of the screen."],
      ["scua_screenshot", { ...lease, app: "Safari" }, APP],
      ["scua_focus", { ...lease, ...safari, title: "Inbox" }, "title is not taken: focus brings an app forward, not one window by title."],
      ["scua_focus", { ...lease, app: "Safari" }, APP],
      ["scua_inspect", { ...lease, app: "Safari" }, APP],
      ["scua_inspect", { ...lease, ...safari, app: "Safari" }, APP],
      ["scua_act", { ...lease, kind: "ocr", imagePath: "/tmp/x.png" }, "imagePath is not taken: ocr reads an app's window, so name the app with bundleId or pid."],
      ["scua_act", { ...lease, kind: "type", text: "hello", app: "Safari" }, APP],
    ];
    try {
      for (const [name, args, said] of removed) {
        const result = await client.callTool({ name, arguments: args });
        const text = (result.content as Array<{ text: string }>)[0].text;
        expect(result.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
        expect(text, `${name} ${JSON.stringify(args)}`).toContain(`${said} Nothing was run. (invalid_params)`);
      }
      // Any other key a tool does not take is refused the same way, on every tool.
      const { tools } = await client.listTools();
      for (const tool of tools) {
        const result = await client.callTool({ name: tool.name, arguments: { notAnInput: 1 } });
        expect(result.isError, tool.name).toBe(true);
        expect((result.content as Array<{ text: string }>)[0].text, tool.name).toContain("notAnInput is not an input of this tool. Nothing was run. (invalid_params)");
      }
      expect(asked).toEqual([]);
      // title is still the label of the element for ax_press and ax_set.
      expect((await client.callTool({ name: "scua_act", arguments: { ...lease, kind: "ax_press", title: "Send", ...safari } })).isError).toBe(false);
      expect(asked).toEqual(["act"]);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  test("scua_status includes startHint when Scout Computer host agent is offline", async () => {
    const server = new McpServer({ name: "scout-computer-offline-test", version: "0.0.1" });
    registerComputerTools(server, {
      ...fakeComputerClient(),
      async status() {
        return { source: "scout-computer", available: false, agentConnected: false, reason: "offline" };
      },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const res = await client.callTool({ name: "scua_status", arguments: {} });
      expect(res.isError).toBe(true);
      const payload = JSON.parse((res.content as Array<{ text: string }>)[0].text);
      expect(payload.agentConnected).toBe(false);
      expect(payload.startHint).toContain("scout computer start");
      expect(payload.startHint).toContain("direct=true");
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  test("scua_drive_wait forwards bounded wait options and SKILL.md documents scua_drive_note { line }", async () => {
    const calls: Array<{ leaseId?: string; timeoutMs?: number }> = [];
    const server = new McpServer({ name: "scout-computer-wait-test", version: "0.0.1" });
    registerComputerTools(server, {
      ...fakeComputerClient(),
      async driveWait(opts = {}) {
        calls.push({ leaseId: opts.leaseId, timeoutMs: opts.timeoutMs });
        return { source: "scout-computer", ok: true, action: "drive_wait", leaseId: opts.leaseId ?? "drive-1", data: { consent: "active" }, at: 1 };
      },
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "test-client", version: "0.0.1" });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      const res = await client.callTool({ name: "scua_drive_wait", arguments: { leaseId: "drive-1", timeoutMs: 15_000 } });
      expect(res.isError).toBe(false);
      expect(calls).toEqual([{ leaseId: "drive-1", timeoutMs: 15_000 }]);
      const skillText = await Bun.file(new URL("../../../../../docs/skills/scout-computer/SKILL.md", import.meta.url)).text();
      expect(skillText).toContain("scua_drive_note { line }");
      expect(skillText).not.toContain("scua_drive_note { note }");
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});
