import { required } from "../../lib/shared/errors.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { createScoutComputerClient, type ComputerRuntimeAnswer, type ScoutComputerClient } from "@openscout/runtime";
import { registerComputerTools } from "./computer-tools.ts";

// Recording through the scua_* tools on the real Scout Computer client, with
// only the runtime's HTTP answers faked: the same code path an agent uses.

const LEASE = "drive_20261210_163023478_f16a1b2a";
const TOKEN = "tok-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const SCREEN = "screen-7";
const METHODS = ["drive.begin", "drive.status", "drive.touch", "drive.release", "windows.list", "screen.open", "screen.close",
  "screen.status", "screen.snapshot", "screen.pip", "screen.place", "screen.record.start", "screen.record.stop"];

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function setup(routes: Record<string, (body: Record<string, unknown>) => ComputerRuntimeAnswer> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "scout-recording-test-"));
  dirs.push(dir);
  const movie = join(dir, "agent-screen.mov");
  let clock = 1_000_000;
  const sent: Array<{ path: string; body: Record<string, unknown> }> = [];
  const client = createScoutComputerClient({
    keepAliveIntervalMs: 0,
    now: () => clock,
    runtimeRequestImpl: async (method, path, body) => {
      const fields = (body ?? {}) as Record<string, unknown>;
      if (path !== "/capabilities") sent.push({ path, body: fields });
      if (path === "/capabilities") return { status: 200, body: { reachable: true, leased: true, methods: METHODS } };
      if (routes[path]) return routes[path](fields);
      switch (path) {
        case "/drive/begin":
          return { status: 200, body: { leaseId: LEASE, driveToken: TOKEN, consent: "active", targets: ["agent-screen"], tiers: ["read", "act"] } };
        case "/screen/open":
          return { status: 200, body: { status: "open", screenId: SCREEN, ...(fields.record ? { recording: movie } : {}), leaseId: LEASE } };
        case "/screen/record/start":
          return { status: 200, body: { status: "recording", screenId: SCREEN, path: movie, leaseId: LEASE } };
        case "/screen/record/stop":
          writeFileSync(movie, "movie-bytes");
          return { status: 200, body: { status: "recorded", screenId: SCREEN, path: movie, leaseId: LEASE } };
        case "/screen/status":
          return { status: 200, body: { status: "open", screenId: SCREEN, leaseId: LEASE } };
        default:
          return { status: 200, body: { status: "ok", leaseId: LEASE } };
      }
    },
  });
  return { client, sent, movie, dir, advance: (ms: number) => { clock += ms; } };
}

async function connect(computer: ScoutComputerClient) {
  const server = new McpServer({ name: "scout-recording-test", version: "0.0.1" });
  registerComputerTools(server, computer);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const mcp = new Client({ name: "test-client", version: "0.0.1" });
  await Promise.all([server.connect(serverTransport), mcp.connect(clientTransport)]);
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await mcp.callTool({ name, arguments: args });
    return { isError: result.isError, receipt: JSON.parse((result.content as Array<{ text: string }>)[0].text) };
  };
  return { call, close: () => mcp.close() };
}

const begin = { task: "Record a clip", targets: ["agent-screen"], tiers: ["read", "act"] };

describe("recording the agent screen through scua_* tools", () => {
  test("layer open with record, then record stop returns the finished .mov, copied to out", async () => {
    const { client, sent, movie, dir } = setup();
    const { call, close } = await connect(client);
    try {
      expect((await call("scua_drive_begin", begin)).isError).toBe(false);
      const opened = await call("scua_layer_open", { record: true });
      expect(opened.isError).toBe(false);
      expect(opened.receipt.data.recordingPath).toBe(movie);
      expect(sent.find((entry) => entry.path === "/screen/open")?.body.record).toBe(true);

      const out = join(dir, "clip.mov");
      const stopped = await call("scua_layer_record", { action: "stop", out });
      expect(stopped.isError).toBe(false);
      expect(stopped.receipt.outputPath).toBe(out);
      expect(stopped.receipt.data.recordingPath).toBe(out);
      expect(stopped.receipt.data.writtenAt).toBe(movie);
      expect(readFileSync(out, "utf8")).toBe("movie-bytes");
      // No recordingId: the screen's own recording is stopped.
      const stop = required(sent.find((entry) => entry.path === "/screen/record/stop"), "sent");
      expect(stop.body.screenId).toBe(SCREEN);
      expect(stop.body.recordingId).toBeUndefined();
    } finally {
      await close();
    }
  });

  test("record start on an open screen, stop without out returns the path the host wrote", async () => {
    const { client, movie } = setup();
    const { call, close } = await connect(client);
    try {
      await call("scua_drive_begin", begin);
      await call("scua_layer_open", {});
      const started = await call("scua_layer_record", { action: "start" });
      expect(started.isError).toBe(false);
      expect(started.receipt.data.recordingPath).toBe(movie);
      expect(started.receipt.data.leaseTime.keptAlive).toBe("recording");
      const stopped = await call("scua_layer_record", { action: "stop" });
      expect(stopped.receipt.outputPath).toBe(movie);
      expect(stopped.receipt.data.leaseTime.keptAlive).toBe("in_use");
    } finally {
      await close();
    }
  });

  test("out on start is refused before anything is sent", async () => {
    const { client, sent } = setup();
    const { call, close } = await connect(client);
    try {
      await call("scua_drive_begin", begin);
      const result = await call("scua_layer_record", { action: "start", out: "/tmp/x.mov" });
      expect(result.isError).toBe(true);
      expect(sent.some((entry) => entry.path === "/screen/record/start")).toBe(false);
    } finally {
      await close();
    }
  });

  test("a recording lease is kept alive past the idle limit; time left is reported", async () => {
    const { client, sent, advance } = setup();
    const { call, close } = await connect(client);
    try {
      await call("scua_drive_begin", begin);
      const opened = await call("scua_layer_open", { record: true });
      expect(opened.receipt.data.leaseTime).toEqual({ idleSecondsLeft: 600, maximumSecondsLeft: 4 * 60 * 60, keptAlive: "recording" });
      // Twelve and a half minutes of recording with no call from the session.
      for (let minute = 0; minute < 25; minute += 1) {
        advance(30_000);
        await required(client.renewLeases, "client")();
      }
      const renewals = sent.filter((entry) => entry.path === "/screen/status");
      expect(renewals.length).toBeGreaterThanOrEqual(2);
      expect(renewals.every((entry) => entry.body.screenId === SCREEN && entry.body.leaseId === LEASE)).toBe(true);
      const status = await call("scua_layer_record", { action: "stop" });
      expect(status.isError).toBe(false);
    } finally {
      await close();
    }
  });

  test("a lease nobody uses or records under is not renewed", async () => {
    const { client, sent, advance } = setup();
    await client.driveBegin(begin as Parameters<ScoutComputerClient["driveBegin"]>[0]);
    advance(11 * 60_000);
    expect(await required(client.renewLeases, "client")()).toEqual([]);
    expect(sent.some((entry) => entry.path === "/screen/status")).toBe(false);
  });

  test("a lease that ends mid-recording says so, with the movie's path", async () => {
    let ended = false;
    const { client, movie, advance } = setup({
      "/screen/status": () => ended
        ? { status: 410, body: { error: "lease_ended", detail: "This lease expired. Begin a new one if the task still needs it.", ended: { status: "expired", summary: "Lease exceeded maximum duration" } } }
        : { status: 200, body: { status: "open", screenId: SCREEN } },
    });
    const { call, close } = await connect(client);
    try {
      await call("scua_drive_begin", begin);
      await call("scua_layer_open", { record: true });
      ended = true;
      advance(6 * 60_000);
      const renewals = await required(client.renewLeases, "client")();
      expect(renewals).toEqual([{ leaseId: LEASE, renewed: false, code: "lease_ended" }]);
      const next = await call("scua_layer_record", { action: "stop" });
      expect(next.isError).toBe(true);
      expect(next.receipt.error).toContain("stopped with it");
      expect(next.receipt.error).toContain(movie);
      expect(next.receipt.data.recording).toEqual({ path: movie, stoppedWithLease: true });
      expect(next.receipt.data.endedAs).toEqual({ status: "expired", summary: "Lease exceeded maximum duration" });
    } finally {
      await close();
    }
  });

  test("fidelity presets resolve codec, fps, and compact canvas size on layer open and record start", async () => {
    const { client, sent } = setup();
    const { call, close } = await connect(client);
    try {
      await call("scua_drive_begin", begin);
      const compact = await call("scua_layer_open", { record: true, fidelity: "compact" });
      expect(compact.isError).toBe(false);
      const openBody = sent.find((entry) => entry.path === "/screen/open")?.body;
      expect(openBody).toMatchObject({ record: true, codec: "hevc", fps: 24, width: 1024, height: 640 });

      await call("scua_layer_record", { action: "stop" });
      const started = await call("scua_layer_record", { action: "start", fidelity: "balanced", fps: 25 });
      expect(started.isError).toBe(false);
      const startBody = sent.find((entry) => entry.path === "/screen/record/start")?.body;
      expect(startBody).toMatchObject({ codec: "hevc", fps: 25 });
    } finally {
      await close();
    }
  });

  test("recording fidelity is refused on stop or on open without record: true", async () => {
    const { client, sent } = setup();
    const { call, close } = await connect(client);
    try {
      await call("scua_drive_begin", begin);
      const openBad = await call("scua_layer_open", { fidelity: "compact" });
      expect(openBad.isError).toBe(true);
      expect(sent.some((entry) => entry.path === "/screen/open")).toBe(false);

      const stopBad = await call("scua_layer_record", { action: "stop", fidelity: "studio" });
      expect(stopBad.isError).toBe(true);
      expect(sent.some((entry) => entry.path === "/screen/record/stop")).toBe(false);
    } finally {
      await close();
    }
  });
});
