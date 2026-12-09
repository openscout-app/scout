import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  applyComputerPolicyChange,
  cloneDefaultComputerPolicy,
  type ComputerPolicy,
} from "@openscout/protocol";

import { createHostAgentComputer } from "../broker-host-agent-computer.js";
import { OperatorHubStore } from "../operator-hub.js";
import { HeldComputerAgentConnection } from "./agent-connection.js";
import { createScoutComputerClient } from "./index.js";
import { createScoutComputerLauncher } from "./launcher.js";
import { readComputerRuntimeCapabilitiesDetailed } from "./runtime-route.js";

const LEASE = "lease-policy-1";
const SECRET = "secret-policy-1";

describe("Scout Computer Unix NDJSON transport, on-demand launcher, and policy", () => {
  test("HeldComputerAgentConnection speaks NDJSON over a real Unix stream socket", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-unix-"));
    const socketPath = join(dir, "computer.sock");
    const seen: Array<{ id: string; method: string; params?: Record<string, string> }> = [];
    const server = createServer((conn) => {
      let buf = "";
      conn.setEncoding("utf8");
      conn.on("data", (chunk: string) => {
        buf += chunk;
        let idx = buf.indexOf("\n");
        while (idx >= 0) {
          const line = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          if (line.trim()) {
            const req = JSON.parse(line) as { id: string; method: string; params?: Record<string, string> };
            seen.push(req);
            conn.write(JSON.stringify({ id: req.id, ok: true, result: { methods: "ping,drive.begin,windows.order" } }) + "\n");
          }
          idx = buf.indexOf("\n");
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    const conn = new HeldComputerAgentConnection({
      socketPath,
      readToken: async () => "tok-123",
    });

    try {
      const reply = await conn.call("ping");
      expect(reply.ok).toBe(true);
      expect(reply.result?.methods).toBe("ping,drive.begin,windows.order");
      expect(seen).toHaveLength(1);
      expect(seen[0]?.method).toBe("ping");
      expect(seen[0]?.params?.authToken).toBe("tok-123");
      expect(conn.connected).toBe(true);
    } finally {
      conn.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("auto-starts Scout Computer for authorized local agents and enforces computer policy", async () => {
    let agentRunning = false;
    let launchCalls = 0;

    let currentPolicy: ComputerPolicy = cloneDefaultComputerPolicy();
    currentPolicy = applyComputerPolicyChange(currentPolicy, {
      upsertRule: { agent: "blocked-agent", effect: "deny", capabilities: ["start", "observe", "agent_screen"] },
    });
    currentPolicy = applyComputerPolicyChange(currentPolicy, {
      upsertRule: { agent: "live-operator-agent", effect: "allow", capabilities: ["live_desktop"] },
    });

    const launcher = createScoutComputerLauncher({
      platform: "darwin",
      uid: 501,
      tryLaunchdKickstart: async () => false,
      isDirectory: async (p) => p.includes("ScoutComputer.app"),
      isExecutable: async (p) => p.includes("ScoutComputer"),
      findBundlesByIdentifier: async () => [],
      launchBundle: async () => {
        launchCalls += 1;
        agentRunning = true;
      },
      probeReady: async () => agentRunning,
      sleep: async () => {},
    });

    const service = createHostAgentComputer({
      launcher,
      policy: () => currentPolicy,
      call: async (method, params = {}) => {
        if (!agentRunning) return { ok: false, failure: "unreachable", error: "down" };
        if (method === "ping") {
          return { ok: true, result: { methods: "ping,drive.begin,drive.status,drive.release,windows.order,pointer.click" } };
        }
        if (method === "drive.begin") {
          return {
            ok: true,
            result: {
              consent: "active",
              leaseSecret: SECRET,
              targets: params.targets ?? "agent-screen",
              tiers: params.tiers ?? "read",
              screen: params.screen ?? "agent",
              lease: JSON.stringify({ leaseId: LEASE }),
            },
          };
        }
        if (method === "windows.order") {
          return { ok: true, result: { windows: JSON.stringify([]) } };
        }
        return { ok: true, result: {} };
      },
    });

    // 1. Blocked agent is refused BEFORE Scout Computer is ever launched.
    const deniedStart = await service.handle("POST /v1/host-agent/computer/start", {}, { agent: "blocked-agent", local: true });
    expect(deniedStart).toMatchObject({ status: 403, body: { error: "computer_policy_denied", capability: "start", agent: "blocked-agent" } });
    expect(launchCalls).toBe(0);

    // 2. Default local agent is denied live_desktop without explicit allow (and still doesn't launch).
    const deniedLive = await service.handle("POST /v1/host-agent/computer/drive/begin", {
      task: "click desktop",
      agent: "claude",
      targets: ["com.apple.Safari"],
      tiers: ["read"],
      screen: "live",
    }, { agent: "claude", local: true });
    expect(deniedLive).toMatchObject({ status: 403, body: { error: "computer_policy_denied", capability: "live_desktop", agent: "claude" } });
    expect(launchCalls).toBe(0);

    // 3. Default local agent calling drive/begin on agent-screen auto-starts Scout Computer and succeeds!
    const allowedAgentScreen = await service.handle("POST /v1/host-agent/computer/drive/begin", {
      task: "inspect web app",
      agent: "claude",
      targets: ["agent-screen"],
      tiers: ["read"],
      screen: "agent",
    }, { agent: "claude", local: true });
    expect(allowedAgentScreen.status).toBe(200);
    expect(launchCalls).toBe(1);
    expect(agentRunning).toBe(true);

    // 4. Agent explicitly allowed live_desktop succeeds on screen: "live".
    const allowedLive = await service.handle("POST /v1/host-agent/computer/drive/begin", {
      task: "assist operator",
      agent: "live-operator-agent",
      targets: ["com.apple.Safari"],
      tiers: ["read"],
      screen: "live",
    }, { agent: "live-operator-agent", local: true });
    expect(allowedLive.status).toBe(200);
    expect(launchCalls).toBe(1);
  });

  test("splits runtime_timeout, host_agent_starting, and computer_policy_denied instead of collapsing to host_agent_unavailable", async () => {
    const slowClient = createScoutComputerClient({
      runtimeRequestImpl: async () => ({
        status: 504,
        body: { error: "runtime_timeout", detail: "The Scout runtime did not answer in time — Scout Computer may still be running." },
      }),
    });
    const slowStatus = await slowClient.status();
    expect(slowStatus.available).toBe(false);
    expect(slowStatus.reason).toContain("runtime_timeout");

    const slowWindows = await slowClient.listWindows();
    expect(slowWindows).toMatchObject({ ok: false, data: { code: "runtime_timeout" } });

    const startingDetail = await readComputerRuntimeCapabilitiesDetailed(async () => ({
      status: 200,
      body: { reachable: false, leased: false, methods: [], reason: "host_agent_starting", detail: "Scout Computer is starting on demand." },
    }));
    expect(startingDetail).toMatchObject({ ok: false, code: "host_agent_starting", runtimeReached: true });

    // Auto-start round-trip from client: first capabilities says unreachable, POST /start succeeds, second capabilities succeeds!
    let started = false;
    const autoClient = createScoutComputerClient({
      runtimeRequestImpl: async (method, path) => {
        if (method === "GET" && path === "/capabilities") {
          return started
            ? { status: 200, body: { reachable: true, leased: true, methods: ["windows.order", "drive.begin"] } }
            : { status: 200, body: { reachable: false, leased: false, methods: [], reason: "host_agent_unavailable", detail: "down" } };
        }
        if (method === "POST" && path === "/start") {
          started = true;
          return { status: 200, body: { ok: true, started: true, reachable: true, state: "ready" } };
        }
        if (method === "POST" && path === "/windows/order") {
          return { status: 200, body: { windows: [] } };
        }
        return null;
      },
    });
    const order = await autoClient.listWindows();
    expect(order.ok).toBe(true);
    expect(started).toBe(true);
  });

  test("OperatorHubStore persists computerPolicy cleanly alongside prefs and proposals", () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-hub-"));
    const hubPath = join(dir, "hub.json");
    try {
      const store = new OperatorHubStore(hubPath);
      expect(store.computerPolicy()).toEqual(cloneDefaultComputerPolicy());

      const state = store.read();
      state.computerPolicy = applyComputerPolicyChange(state.computerPolicy, {
        upsertRule: { agent: "claude", effect: "allow", capabilities: ["live_desktop"] },
      });
      store.write(state);

      const reloaded = new OperatorHubStore(hubPath);
      expect(reloaded.evaluateComputer({ agent: "claude", local: true }, "live_desktop").effect).toBe("allow");
      expect(reloaded.evaluateComputer({ agent: "other", local: true }, "live_desktop").effect).toBe("deny");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
