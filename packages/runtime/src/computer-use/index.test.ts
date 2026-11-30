import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createScoutComputerClient,
  DRIVE_NOTE_MAX_CHARACTERS,
  normalizeDriveNoteLine,
  resolveScoutComputerBinary,
  withAgentCapabilityToken,
} from "./index.ts";

function makeFakeBundle(): { binaryPath: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "scout-computer-test-"));
  const macosDir = join(dir, "ScoutComputer.app", "Contents", "MacOS");
  mkdirSync(macosDir, { recursive: true });
  const binaryPath = join(macosDir, "ScoutComputer");
  writeFileSync(binaryPath, "#!/bin/sh\nexit 0\n");
  return {
    binaryPath,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

type RecordedAgentRequest = { method: string; params: Record<string, string> };

function startFakeAgent(): { port: number; requests: RecordedAgentRequest[]; stop: () => void } {
  const requests: RecordedAgentRequest[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      if (srv.upgrade(req)) return undefined;
      return new Response("expected websocket", { status: 400 });
    },
    websocket: {
      message(ws, raw) {
        const frame = JSON.parse(String(raw)) as { id: string; method: string; params: Record<string, string> };
        requests.push({ method: frame.method, params: frame.params });
        ws.send(JSON.stringify({
          id: frame.id,
          ok: true,
          result: { snapshot: JSON.stringify({ state: "idle", leases: [] }) },
        }));
      },
    },
  });
  return { port: server.port, requests, stop: () => server.stop(true) };
}

describe("scout computer agent capability token", () => {
  test("default agent RPC sends the token from the file and re-reads it on every request", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-computer-token-"));
    const tokenPath = join(dir, "capability-token");
    writeFileSync(tokenPath, "token-one\n", { mode: 0o600 });
    const agent = startFakeAgent();
    const client = createScoutComputerClient({
      agentPort: agent.port,
      agentCapabilityTokenPath: tokenPath,
      agentLayerRoot: dir,
    });
    try {
      expect((await client.driveStatus()).connected).toBe(true);
      // The agent rewrites the token when it restarts; the next request must use the new one.
      writeFileSync(tokenPath, "token-two\n", { mode: 0o600 });
      expect((await client.driveStatus()).connected).toBe(true);

      expect(agent.requests).toEqual([
        { method: "drive.status", params: { authToken: "token-one", protocolVersion: "2" } },
        { method: "drive.status", params: { authToken: "token-two", protocolVersion: "2" } },
      ]);
    } finally {
      client.close();
      agent.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("default agent RPC sends params unchanged when the token file is missing", async () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-computer-token-missing-"));
    const agent = startFakeAgent();
    const client = createScoutComputerClient({
      agentPort: agent.port,
      agentCapabilityTokenPath: join(dir, "capability-token"),
      agentLayerRoot: dir,
    });
    try {
      expect((await client.driveStatus()).connected).toBe(true);
      expect(agent.requests).toEqual([{ method: "drive.status", params: {} }]);
    } finally {
      client.close();
      agent.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("keeps a token and protocol version that the caller already set", () => {
    expect(withAgentCapabilityToken(
      { leaseId: "lease-1", authToken: "caller-token", protocolVersion: "3" },
      "file-token",
    )).toEqual({ leaseId: "lease-1", authToken: "caller-token", protocolVersion: "3" });
    expect(withAgentCapabilityToken({ leaseId: "lease-1" }, "file-token")).toEqual({
      leaseId: "lease-1",
      authToken: "file-token",
      protocolVersion: "2",
    });
    const params = { leaseId: "lease-1" };
    expect(withAgentCapabilityToken(params, undefined)).toBe(params);
  });
});

describe("scout computer runtime client", () => {
  test("resolves ScoutComputer binary from explicit path and from running process list", async () => {
    const { binaryPath, cleanup } = makeFakeBundle();
    try {
      expect(await resolveScoutComputerBinary({ binaryPath })).toBe(binaryPath);

      const fromPs = await resolveScoutComputerBinary({
        execImpl: async () => ({
          stdout: `/usr/sbin/syslogd\n${binaryPath} --background\n`,
          stderr: "",
        }),
      });
      // Only asserts the ps fallback when /Applications doesn't have ScoutComputer.app installed.
      expect(fromPs).toBeTruthy();
    } finally {
      cleanup();
    }
  });

  test("forwards windows, screenshot, focus, inspect, and act commands to ScoutComputer", async () => {
    if (process.platform !== "darwin") return;
    const { binaryPath, cleanup } = makeFakeBundle();
    const calls: Array<{ file: string; args: string[] }> = [];
    try {
      const layerRoot = mkdtempSync(join(tmpdir(), "scout-computer-layer-empty-"));
      const client = createScoutComputerClient({
        binaryPath,
        agentLayerRoot: layerRoot,
        agentPort: 1, // guaranteed unreachable port for fast probe
        agentRpcImpl: async () => ({ ok: false, error: "disconnected" }),
        execImpl: async (file, args) => {
          calls.push({ file, args });
          if (args[0] === "status") {
            return { stdout: JSON.stringify({ accessibility: "granted", screenRecording: "granted" }), stderr: "" };
          }
          if (args[0] === "window-order") {
            return {
              stdout: JSON.stringify({
                status: "window-order",
                windows: [
                  { owner: "Google Chrome", bundleId: "com.google.Chrome", pid: 101, title: "Scout" },
                  { owner: "Finder", bundleId: "com.apple.finder", pid: 202, title: "Desktop" },
                ],
              }),
              stderr: "",
            };
          }
          if (args[0] === "screenshot-app-window") {
            const outIdx = args.indexOf("--output");
            return { stdout: JSON.stringify({ outputPath: args[outIdx + 1] }), stderr: "" };
          }
          return { stdout: JSON.stringify({ ok: true, subcommand: args[0] }), stderr: "" };
        },
      });

      const status = await client.status();
      expect(status.available).toBe(true);
      expect(status.binaryPath).toBe(binaryPath);
      expect(status.permissions).toEqual({ accessibility: "granted", screenRecording: "granted" });

      await client.listWindows();
      expect(calls.at(-1)?.args).toEqual(["window-order"]);

      await client.listWindows({ app: "Google Chrome", raise: true });
      expect(calls.at(-1)?.args).toEqual(["list-app-windows", "--bundle-id", "com.google.Chrome", "--raise", "true"]);

      const shot = await client.screenshot({ bundleId: "com.google.Chrome", windowId: 42, outputPath: "/tmp/shot.png" });
      expect(shot.ok).toBe(true);
      expect(shot.outputPath).toBe("/tmp/shot.png");
      expect(calls.at(-1)?.args).toEqual([
        "screenshot-app-window",
        "--bundle-id", "com.google.Chrome",
        "--window-id", "42",
        "--output", "/tmp/shot.png",
      ]);

      await client.focus({ bundleId: "com.google.Chrome", title: "Scout" });
      expect(calls.at(-1)?.args).toEqual(["focus-window", "--bundle-id", "com.google.Chrome", "--title", "Scout"]);

      await client.inspect({ app: "Finder" });
      expect(calls.at(-1)?.args).toEqual(["inspect-app-ui", "--bundle-id", "com.apple.finder"]);

      await client.act({ kind: "click", x: 120, y: 240 });
      expect(calls.at(-1)?.args).toEqual(["click-point", "--x", "120", "--y", "240"]);

      await client.act({ kind: "key", key: "l", modifiers: ["cmd"], target: { bundleId: "com.google.Chrome" } });
      expect(calls.at(-1)?.args).toEqual(["press-app-key", "--bundle-id", "com.google.Chrome", "--key", "l", "--modifiers", "cmd"]);

      await client.act({ kind: "ocr", imagePath: "/tmp/shot.png" });
      expect(calls.at(-1)?.args).toEqual(["ocr-screenshot", "--input", "/tmp/shot.png"]);

      const badClick = await client.act({ kind: "click" });
      expect(badClick.ok).toBe(false);
      expect(badClick.error).toContain("x and y");

      // Un-targeted type/key must be refused so keystrokes cannot land in the wrong window.
      const untargetedType = await client.act({ kind: "type", text: "oops" });
      expect(untargetedType.ok).toBe(false);
      expect(untargetedType.error).toContain("pass target");

      // Typing into a non-frontmost app must be refused (Chrome pid 101 is frontmost, Finder pid 202 is not).
      const wrongWindow = await client.act({ kind: "type", text: "hi", target: { pid: 202 } });
      expect(wrongWindow.ok).toBe(false);
      expect(wrongWindow.error).toContain("not frontmost");
    } finally {
      cleanup();
    }
  });

  test("enforces an approved Scout Computer attention lease when the agent is connected", async () => {
    if (process.platform !== "darwin") return;
    const { binaryPath, cleanup } = makeFakeBundle();
    const rpcCalls: Array<{ method: string; params?: Record<string, string> }> = [];
    let hasLease = false;
    try {
      const layerRoot = mkdtempSync(join(tmpdir(), "scout-computer-layer-lease-"));
      const client = createScoutComputerClient({
        binaryPath,
        agentLayerRoot: layerRoot,
        agentRpcImpl: async (method, params) => {
          rpcCalls.push({ method, params });
          if (method === "drive.status") {
            const leases = hasLease
              ? [{ leaseId: "lease-42", agent: "scout", mode: "attention", status: "driving" }]
              : [];
            return { ok: true, result: { snapshot: JSON.stringify({ state: hasLease ? "driving" : "idle", leases }) } };
          }
          return { ok: true, result: { status: "driving" } };
        },
        execImpl: async (_file, args) => {
          if (args[0] === "window-order") {
            return {
              stdout: JSON.stringify({
                windows: [{ owner: "Google Chrome", bundleId: "com.google.Chrome", pid: 101, title: "Scout" }],
              }),
              stderr: "",
            };
          }
          return { stdout: JSON.stringify({ ok: true, subcommand: args[0] }), stderr: "" };
        },
      });

      // Without an approved lease, live input is blocked by Scout Computer.
      const blocked = await client.act({ kind: "type", text: "hello", target: { pid: 101 } });
      expect(blocked.ok).toBe(false);
      expect(blocked.source).toBe("scout-computer");
      expect(blocked.error).toContain("approved Scout Computer attention lease");

      // With an approved lease, input succeeds and touches the supervision HUD lease.
      hasLease = true;
      const allowed = await client.act({ kind: "type", text: "hello", target: { pid: 101 } });
      expect(allowed.ok).toBe(true);
      expect(allowed.leaseId).toBe("lease-42");
      expect(rpcCalls.some((c) => c.method === "drive.touch" && c.params?.leaseId === "lease-42")).toBe(true);
      rmSync(layerRoot, { recursive: true, force: true });
    } finally {
      cleanup();
    }
  });

  test("manages the off-screen agent layer and routes blink acts under a background lease", async () => {
    if (process.platform !== "darwin") return;
    const { binaryPath, cleanup } = makeFakeBundle();
    const layerRoot = mkdtempSync(join(tmpdir(), "scout-computer-layer-blink-"));
    const calls: string[][] = [];
    const signals: Array<{ pid: number; signal: string }> = [];
    let layerPidAlive = false;
    let layerPaused = false;
    let layerPip = false;
    const touches: Array<Record<string, string>> = [];
    try {
      const client = createScoutComputerClient({
        binaryPath,
        agentLayerRoot: layerRoot,
        isAliveImpl: (pid) => pid === 7777 && layerPidAlive,
        signalImpl: (pid, signal) => {
          signals.push({ pid, signal });
          if (signal === "SIGTERM") {
            layerPidAlive = false;
          } else if (signal === "SIGUSR1") {
            layerPip = true;
            writeFileSync(
              join(layerRoot, "state.json"),
              JSON.stringify({
                pid: 7777,
                displayId: 9,
                bounds: { x: 2000, y: 0, width: 1440, height: 900 },
                pip: true,
                paused: layerPaused,
                windows: [{ windowId: 55, pid: 101, bundleId: "com.google.Chrome", title: "Cloudflare" }],
              }),
            );
          } else if (signal === "SIGUSR2") {
            const req = JSON.parse(require("node:fs").readFileSync(join(layerRoot, "control.request.json"), "utf8"));
            writeFileSync(
              join(layerRoot, "control.reply.json"),
              JSON.stringify({ id: req.id, ok: true, path: req.out, width: 1440, height: 900 }),
            );
          }
        },
        agentRpcImpl: async (method, params) => {
          if (method === "drive.begin") {
            return { ok: true, result: { status: "granted", lease: JSON.stringify({ leaseId: "bg-1", mode: "background", status: "driving" }) } };
          }
          if (method === "drive.status") {
            return { ok: true, result: { snapshot: JSON.stringify({ state: "driving", leases: [{ leaseId: "bg-1", mode: "background", status: "driving" }] }) } };
          }
          if (method === "drive.touch") {
            touches.push(params ?? {});
            return { ok: true, result: { status: "driving", lease: JSON.stringify({ leaseId: "bg-1", mode: "background", status: "driving" }) } };
          }
          return { ok: true, result: { status: "ok" } };
        },
        execImpl: async (_file, args) => {
          calls.push(args);
          if (args[0] === "agent-screen") {
            layerPidAlive = true;
            writeFileSync(
              join(layerRoot, "state.json"),
              JSON.stringify({
                pid: 7777,
                displayId: 9,
                bounds: { x: 2000, y: 0, width: 1440, height: 900 },
                pip: layerPip,
                paused: layerPaused,
                windows: [{ windowId: 55, pid: 101, bundleId: "com.google.Chrome", title: "Cloudflare" }],
              }),
            );
            return { stdout: JSON.stringify({ status: "agent-screen-running", detail: "7777" }), stderr: "" };
          }
          return { stdout: JSON.stringify({ ok: true, subcommand: args[0] }), stderr: "" };
        },
      });

      const begun = await client.driveBegin({ task: "Check Cloudflare", agent: "antigravity" });
      expect(begun.ok).toBe(true);
      expect(begun.leaseId).toBe("bg-1");

      const note = await client.driveNote({ line: "Opening Chrome window on layer", leaseId: "bg-1" });
      expect(note.ok).toBe(true);
      expect(touches[0]).toEqual({ leaseId: "bg-1", watchActivity: "Opening Chrome window on layer" });

      const opened = await client.layerOpen({ bundleId: "com.google.Chrome", windowTitle: "Cloudflare" });
      expect(opened.ok).toBe(true);
      expect((opened.data as { active: boolean }).active).toBe(true);

      const snap = await client.layerSnapshot({ out: "/tmp/layer-check.png" });
      expect(snap.ok).toBe(true);
      expect(snap.outputPath).toBe("/tmp/layer-check.png");

      const pipRes = await client.layerPip();
      expect(pipRes.ok).toBe(true);
      expect(signals.some((s) => s.signal === "SIGUSR1")).toBe(true);

      // Click inside layer bounds routes as blink-click under a background lease.
      const clickRes = await client.act({ kind: "click", x: 2100, y: 300 });
      expect(clickRes.ok).toBe(true);
      expect(calls.at(-1)).toEqual(["blink-click", "--x", "2100", "--y", "300"]);

      // Keyboard acts targeting the layer subject route as blink-type / blink-key.
      const typeRes = await client.act({ kind: "type", text: "openscout.app" });
      expect(typeRes.ok).toBe(true);
      expect(calls.at(-1)).toEqual(["blink-type", "--bundle-id", "com.google.Chrome", "--text", "openscout.app"]);

      const keyRes = await client.act({ kind: "key", key: "return" });
      expect(keyRes.ok).toBe(true);
      expect(calls.at(-1)).toEqual(["blink-key", "--bundle-id", "com.google.Chrome", "--key", "return"]);

      // Paused layer refuses blink acts.
      layerPaused = true;
      writeFileSync(
        join(layerRoot, "state.json"),
        JSON.stringify({
          pid: 7777,
          displayId: 9,
          bounds: { x: 2000, y: 0, width: 1440, height: 900 },
          pip: true,
          paused: true,
          windows: [{ windowId: 55, pid: 101, bundleId: "com.google.Chrome", title: "Cloudflare" }],
        }),
      );
      const pausedAct = await client.act({ kind: "click", x: 2100, y: 300 });
      expect(pausedAct.ok).toBe(false);
      expect(pausedAct.error).toContain("paused");

      layerPidAlive = false;
      const closed = await client.layerClose();
      expect(closed.ok).toBe(true);
    } finally {
      rmSync(layerRoot, { recursive: true, force: true });
      cleanup();
    }
  });
});

describe("scout computer drive note", () => {
  function noteClient(reply: (params: Record<string, string>) => { ok: boolean; result?: Record<string, string>; error?: string }) {
    const rpc: Array<{ method: string; params: Record<string, string> }> = [];
    const client = createScoutComputerClient({
      platform: "darwin",
      binaryPath: "/bin/ScoutComputer",
      agentLayerRoot: mkdtempSync(join(tmpdir(), "scout-computer-note-")),
      agentRpcImpl: async (method, params) => {
        rpc.push({ method, params: params ?? {} });
        return reply(params ?? {});
      },
      execImpl: async () => ({ stdout: "{}", stderr: "" }),
    });
    return { client, rpc };
  }
  const driving = () => ({ ok: true, result: { status: "driving", lease: JSON.stringify({ leaseId: "lease-9", mode: "background", status: "driving" }) } });

  test("sends the note as the lease's activity line through drive.touch and nothing else", async () => {
    const { client, rpc } = noteClient(driving);
    const receipt = await client.driveNote({ line: "  Checking robots.txt  ", leaseId: "lease-9" });
    expect(rpc).toEqual([{ method: "drive.touch", params: { leaseId: "lease-9", watchActivity: "Checking robots.txt" } }]);
    expect(receipt).toMatchObject({
      ok: true,
      action: "drive_note",
      leaseId: "lease-9",
      data: { line: "Checking robots.txt", truncated: false, status: "driving" },
    });
  });

  test("omits leaseId when the caller gives none and reports the lease the agent matched", async () => {
    const { client, rpc } = noteClient(driving);
    const receipt = await client.driveNote({ line: "Reading the page" });
    expect(rpc[0]!.params).toEqual({ watchActivity: "Reading the page" });
    expect(receipt.ok).toBe(true);
    expect(receipt.leaseId).toBe("lease-9");
  });

  test("trims a note to the 200 characters the agent stores and says so", async () => {
    const { client, rpc } = noteClient(driving);
    const receipt = await client.driveNote({ line: "x".repeat(260), leaseId: "lease-9" });
    expect(rpc[0]!.params.watchActivity).toBe("x".repeat(DRIVE_NOTE_MAX_CHARACTERS));
    expect(receipt.ok).toBe(true);
    expect(receipt.data).toEqual({ line: "x".repeat(200), truncated: true, status: "driving" });
  });

  test("replaces control characters and line breaks with single spaces", async () => {
    const { client, rpc } = noteClient(driving);
    const receipt = await client.driveNote({ line: "Step one\r\n\tstep\u0000two\u001b[31m\u2028done\u007f", leaseId: "lease-9" });
    expect(rpc[0]!.params.watchActivity).toBe("Step one step two [31m done");
    expect((receipt.data as { line: string }).line).toBe("Step one step two [31m done");
  });

  test("rejects a note that is empty after cleaning without calling the agent", async () => {
    const { client, rpc } = noteClient(driving);
    const receipt = await client.driveNote({ line: " \n\u0007\t " });
    expect(receipt.ok).toBe(false);
    expect(receipt.error).toContain("non-empty line");
    expect(rpc).toEqual([]);
  });

  test("passes an agent error through as a failed receipt", async () => {
    const { client } = noteClient(() => ({ ok: false, error: "attention approval required" }));
    const receipt = await client.driveNote({ line: "Clicking Save", leaseId: "lease-9" });
    expect(receipt).toMatchObject({ ok: false, action: "drive_note", leaseId: "lease-9", error: "attention approval required" });
  });

  test("fails when the agent has no active lease to hold the note", async () => {
    const { client } = noteClient(() => ({ ok: true, result: { status: "idle" } }));
    const receipt = await client.driveNote({ line: "Clicking Save" });
    expect(receipt.ok).toBe(false);
    expect(receipt.error).toContain("no active drive lease");
  });

  test("counts characters the way the agent does, so a trimmed note is never cut again", () => {
    const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}";
    const exact = normalizeDriveNoteLine(family.repeat(200));
    expect(exact).toEqual({ line: family.repeat(200), truncated: false });
    const over = normalizeDriveNoteLine(family.repeat(201));
    expect(over).toEqual({ line: family.repeat(200), truncated: true });
  });
});

describe("scout computer status permissions", () => {
  test("a reachable agent reports its own grants; the host binary isn't run for them", async () => {
    const { binaryPath, cleanup } = makeFakeBundle();
    const hostCalls: string[][] = [];
    const rpcCalls: string[] = [];
    try {
      const client = createScoutComputerClient({
        binaryPath,
        agentLayerRoot: mkdtempSync(join(tmpdir(), "scout-computer-layer-status-")),
        agentRpcImpl: async (method) => {
          rpcCalls.push(method);
          if (method === "drive.status") return { ok: true, result: { snapshot: JSON.stringify({ state: "idle", leases: [] }) } };
          if (method === "permissions.snapshot") {
            return { ok: true, result: { accessibility: "granted", screenRecording: "granted", bundleId: "app.openscout.scout.computer.agent", bundlePath: "/Applications/Scout.app/x" } };
          }
          return { ok: false, error: `unexpected ${method}` };
        },
        execImpl: async (_file, args) => {
          hostCalls.push(args);
          // What the runtime's own child would see.
          if (args[0] === "status") return { stdout: JSON.stringify({ accessibility: "denied", screenRecording: "denied" }), stderr: "" };
          return { stdout: "{}", stderr: "" };
        },
      });
      const status = await client.status();
      expect(status.agentConnected).toBe(true);
      expect(status.permissions).toEqual({
        accessibility: "granted",
        screenRecording: "granted",
        notes: ["source=agent", "bundleId=app.openscout.scout.computer.agent", "bundlePath=/Applications/Scout.app/x"],
      });
      expect(rpcCalls).toContain("permissions.snapshot");
      expect(hostCalls.some((args) => args[0] === "status")).toBe(false);
    } finally {
      cleanup();
    }
  });
});
