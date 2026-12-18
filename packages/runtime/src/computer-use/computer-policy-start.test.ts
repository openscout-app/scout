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
import { HeldComputerAgentConnection, type HeldAgentReply } from "./agent-connection.js";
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
      upsertRule: { agent: "blocked-agent", effect: "deny", capabilities: ["agent_screen"] },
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
    expect(deniedStart).toMatchObject({ status: 403, body: { error: "computer_policy_denied", retryable: false, capability: "agent_screen", agent: "blocked-agent" } });
    expect(launchCalls).toBe(0);

    // 2. Unverified local agent claiming "live-operator-agent" CANNOT borrow its exact-agent live_desktop allow.
    const spoofedLive = await service.handle("POST /v1/host-agent/computer/drive/begin", {
      task: "click desktop",
      agent: "live-operator-agent",
      targets: ["com.apple.Safari"],
      tiers: ["read"],
      screen: "live",
    }, { agent: "live-operator-agent", local: true, identityVerified: false });
    expect(spoofedLive).toMatchObject({
      status: 403,
      body: { error: "computer_policy_denied", retryable: false, capability: "live_desktop", identityVerified: false },
    });
    expect(String((spoofedLive.body as { next?: string }).next)).not.toContain("--propose");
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

    // 4. Broker-verified agent explicitly allowed live_desktop succeeds on screen: "live".
    const allowedLive = await service.handle("POST /v1/host-agent/computer/drive/begin", {
      task: "assist operator",
      agent: "live-operator-agent",
      targets: ["com.apple.Safari"],
      tiers: ["read"],
      screen: "live",
    }, { agent: "live-operator-agent", local: true, identityVerified: true });
    expect(allowedLive.status).toBe(200);
    expect(launchCalls).toBe(1);
  });

  test("HeldComputerAgentConnection reports the Unix socket path when Unix-only connection fails", async () => {
    const conn = new HeldComputerAgentConnection({
      socketPath: "/tmp/nonexistent-scout-computer-test.sock",
      connectTimeoutMs: 100,
    });
    const reply = await conn.call("ping");
    expect(reply.ok).toBe(false);
    expect(reply.failure).toBe("unreachable");
    expect(reply.error).toContain("/tmp/nonexistent-scout-computer-test.sock");
    expect(reply.error).not.toContain("4319");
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
    expect(slowWindows).toMatchObject({ ok: false, data: { code: "runtime_timeout", retryable: true } });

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
      expect(reloaded.evaluateComputer({ agent: "claude", local: true, identityVerified: true }, "live_desktop").effect).toBe("allow");
      expect(reloaded.evaluateComputer({ agent: "claude", local: true, identityVerified: false }, "live_desktop").effect).toBe("deny");
      expect(reloaded.evaluateComputer({ agent: "other", local: true, identityVerified: true }, "live_desktop").effect).toBe("deny");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("permission-shaped drive errors never offer setup without an operation", async () => {
    const opened: string[] = [];
    const service = createHostAgentComputer({
      openSetupUrl: (url) => { opened.push(url); },
      call: async (method) => method === "ping"
        ? { ok: true, result: { methods: "drive.begin,drive.status,input.text" } }
        : { ok: false, error: "[accessibility_denied] Access denied" },
    });
    for (const route of ["POST /v1/host-agent/computer/drive/begin", "GET /v1/host-agent/computer/drive/status"]) {
      const answer = await service.handle(route, { task: "Type", targets: ["com.example.Editor"], tiers: ["act"] });
      expect(answer).toMatchObject({ status: 403, body: { error: "accessibility_denied" } });
      expect(answer.body).not.toHaveProperty("setupUrl");
    }
    expect(opened).toEqual([]);
  });

  test("only an active operation denial opens setup; lease upgrades and refusals stay independent", async () => {
    const opened: string[] = [];
    const leases: { leaseId: string; status: string; consent: string }[] = [];
    let snapshots = 0;
    let statusAvailable = true;
    let error = "[screen_recording_denied] Pixels unavailable";
    const service = createHostAgentComputer({
      openSetupUrl: (url) => { opened.push(url); },
      call: async (method): Promise<HeldAgentReply> => {
        if (method === "ping") return { ok: true, result: { methods: "drive.begin,drive.status,permissions.snapshot,screen.status,windows.list,capture.screenshotAppWindow,input.text" } };
        if (method === "permissions.snapshot") {
          snapshots++;
          return { ok: true, result: { accessibility: "denied", screenRecording: "denied" } };
        }
        if (method === "drive.begin") {
          const lease = { leaseId: "lease-" + leases.length, status: "pending", consent: "pending" };
          leases.push(lease);
          return { ok: true, result: { consent: lease.consent, leaseSecret: SECRET, lease: JSON.stringify(lease) } };
        }
        if (method === "drive.status") return statusAvailable
          ? { ok: true, result: { snapshot: JSON.stringify({ leases }) } }
          : { ok: false, failure: "timeout" };
        if (method === "windows.list") return { ok: true, result: { windows: "[]" } };
        if (method === "input.text") return { ok: false, error: "[accessibility_denied] Cannot type" };
        if (error === "offline") return { ok: false, failure: "unreachable" };
        return { ok: false, error };
      },
    });
    const post = (path: string, input: object) => service.handle("POST /v1/host-agent/computer/" + path, input);
    const bundleId = "com.example.Editor";
    async function begin(agent: string, tiers: string[]) {
      const answer = await post("drive/begin", { task: "Read document", targets: [bundleId], agent, tiers });
      expect(answer.body).toMatchObject({ consent: "pending" });
      expect(answer.body).not.toHaveProperty("setupUrl");
      const { leaseId, driveToken } = answer.body as { leaseId: string; driveToken: string };
      return { leaseId, driveToken, bundleId };
    }
    const read = await begin("reader", ["read"]);
    const upgrade = await begin("reader", ["read", "act"]);
    const other = await begin("another", ["read"]);
    expect(new Set([read.driveToken, upgrade.driveToken, other.driveToken]).size).toBe(3);
    expect(snapshots).toBe(0);
    expect((await post("screenshot", read)).body).not.toHaveProperty("setupUrl");
    for (const consent of [undefined, "pending", "denied"]) {
      Object.assign(leases[0]!, { status: "driving", consent });
      expect((await post("screenshot", read)).body).not.toHaveProperty("setupUrl");
    }
    Object.assign(leases[0]!, { status: "driving", consent: "active" });
    expect((await post("windows/list", read)).status).toBe(200);
    expect((await post("screen/status", { ...read, screenId: "screen-1" })).body).not.toHaveProperty("setupUrl");
    statusAvailable = false;
    expect((await post("screenshot", read)).body).not.toHaveProperty("setupUrl");
    statusAvailable = true;
    Object.assign(leases[2]!, { status: "stopped", consent: "active" });
    expect((await post("screenshot", other)).body).not.toHaveProperty("setupUrl");
    expect((await post("text", { ...upgrade, text: "x" })).body).not.toHaveProperty("setupUrl");
    Object.assign(leases[2]!, { status: "stopped", consent: "refused" });
    expect((await post("screenshot", other)).body).not.toHaveProperty("setupUrl");
    error = "[lease_refused] No";
    expect((await post("screenshot", other)).body).toMatchObject({ error: "lease_refused" });
    expect(service.heldLeaseIds()).toEqual([read.leaseId, upgrade.leaseId]);
    for (const [message, code] of [["offline", "host_agent_unavailable"], ["[future_code] Unknown", "future_code"]] as const) {
      error = message;
      expect((await post("screenshot", read)).body).toMatchObject({ error: code });
    }
    expect(opened).toEqual([]);
    error = "[screen_recording_denied] Pixels unavailable";
    expect(await post("screenshot", read)).toMatchObject({
      status: 403, body: { error: "screen_recording_denied", missingPermissions: ["screen_recording"], setupPrompted: true },
    });
    Object.assign(leases[1]!, { status: "driving", consent: "active" });
    expect((await post("screenshot", upgrade)).body).toMatchObject({ setupPrompted: false, missingPermissions: ["screen_recording"] });
    expect((await post("text", { ...upgrade, text: "x" })).body).toMatchObject({ setupPrompted: true, missingPermissions: ["accessibility"] });
    expect(snapshots).toBe(0);
    expect(opened).toEqual(["scout-computer://setup?need=screen_recording", "scout-computer://setup?need=accessibility"]);
  });

  test("untagged failures offer only a snapshot-backed hint for the same active drive", async () => {
    const opened: string[] = [];
    const calls: string[] = [];
    const lease = { leaseId: "lease-old", status: "driving", consent: "active" };
    const permissions = { accessibility: "denied", screenRecording: "denied" };
    let disconnect!: () => void;
    let closeOnStatus = false;
    let snapshotAvailable = true;
    let error = "Operation failed";
    const service = createHostAgentComputer({
      onAgentClose: listener => { disconnect = listener; },
      openSetupUrl: url => { opened.push(url); },
      call: async (method): Promise<HeldAgentReply> => {
        calls.push(method);
        if (method === "ping") return { ok: true, result: { methods: "drive.begin,drive.status,permissions.snapshot,windows.list,capture.screenshotAppWindow,input.text" } };
        if (method === "drive.begin") return { ok: true, result: { consent: lease.consent, leaseSecret: SECRET, lease: JSON.stringify(lease) } };
        if (method === "permissions.snapshot") return snapshotAvailable
          ? { ok: true, result: permissions } : { ok: false, failure: "timeout" };
        if (method === "drive.status") {
          if (closeOnStatus) disconnect();
          return { ok: true, result: { snapshot: JSON.stringify({ leases: [lease] }) } };
        }
        return { ok: false, error };
      },
    });
    const post = (path: string, input: object) => service.handle("POST /v1/host-agent/computer/" + path, input);
    const bundleId = "com.example.Editor";
    const begun = await post("drive/begin", { task: "Edit", targets: [bundleId], tiers: ["read", "act"] });
    const input = { leaseId: lease.leaseId, driveToken: (begun.body as { driveToken: string }).driveToken, bundleId };
    expect((await post("windows/list", input)).body).not.toHaveProperty("setupUrl");
    expect(calls).not.toContain("permissions.snapshot");
    expect(await post("screenshot", input)).toMatchObject({
      status: 502, body: { error: "host_agent_error", detail: error, missingPermissions: ["screen_recording"],
        setupUrl: "scout-computer://setup?need=screen_recording", setupPrompted: false },
    });
    expect(calls.slice(-3)).toEqual(["capture.screenshotAppWindow", "permissions.snapshot", "drive.status"]);
    expect((await post("text", { ...input, text: "x" })).body).toMatchObject({
      missingPermissions: ["accessibility"], setupUrl: "scout-computer://setup?need=accessibility", setupPrompted: false,
    });
    error = "Screen recording denied";
    for (const state of ["unknown", "pending", "granted"]) {
      permissions.screenRecording = state;
      expect((await post("screenshot", input)).body).not.toHaveProperty("setupUrl");
    }
    permissions.screenRecording = "denied";
    snapshotAvailable = false;
    expect((await post("screenshot", input)).body).not.toHaveProperty("setupUrl");
    snapshotAvailable = true;
    for (const consent of ["pending", "denied"]) {
      lease.consent = consent;
      expect((await post("screenshot", input)).body).not.toHaveProperty("setupUrl");
    }
    lease.consent = "active";
    closeOnStatus = true;
    expect((await post("screenshot", input)).body).not.toHaveProperty("setupUrl");
    expect(service.heldLeaseIds()).toEqual([]);
    expect(opened).toEqual([]);
  });

  test("a failed launch can retry and concurrent permission denials share one setup launch", async () => {
    const opened: string[] = [];
    let shouldFailOpen = true;
    const service = createHostAgentComputer({
      openSetupUrl: async (url) => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        if (shouldFailOpen) throw new Error("open failed");
        opened.push(url);
      },
      setupPromptCooldownMs: 60_000,
      call: async (method) => {
        if (method === "ping") return { ok: true, result: { methods: "drive.begin,drive.status,input.text,input.key,windows.order" } };
        if (method === "drive.status") return { ok: true, result: { snapshot: JSON.stringify({ leases: [{ leaseId: "lease-setup-1", status: "driving" }] }) } };
        if (method === "drive.begin") {
          return {
            ok: true,
            result: {
              consent: "active",
              leaseSecret: "secret-setup",
              targets: "com.anthropic.claudefordesktop",
              tiers: "read,act",
              screen: "agent",
              lease: JSON.stringify({ leaseId: "lease-setup-1" }),
            },
          };
        }
        if (method === "input.text") {
          return { ok: false, error: "[accessibility_denied] Accessibility permission is denied." };
        }
        if (method === "input.key") {
          return { ok: false, error: "[helper_failed] accessibility denied in free-form prose" };
        }
        return { ok: true, result: {} };
      },
    });

    const begun = await service.handle("POST /v1/host-agent/computer/drive/begin", {
      task: "Type into Claude Desktop",
      targets: ["com.anthropic.claudefordesktop"],
      tiers: ["read", "act"],
      screen: "agent",
    });
    expect(begun.status).toBe(200);
    expect(begun.body).not.toHaveProperty("setupUrl");
    const driveToken = (begun.body as { driveToken: string }).driveToken;
    const type = () => service.handle("POST /v1/host-agent/computer/text", {
      leaseId: "lease-setup-1", driveToken, bundleId: "com.anthropic.claudefordesktop", text: "hello",
    });
    expect(await type()).toMatchObject({
      status: 403, body: { missingPermissions: ["accessibility"], setupPrompted: false, setupUrl: "scout-computer://setup?need=accessibility" },
    });
    expect(opened).toHaveLength(0);
    shouldFailOpen = false;
    const concurrent = await Promise.all(Array.from({ length: 4 }, type));
    expect(opened).toHaveLength(1);
    expect(concurrent.filter((res) => (res.body as { setupPrompted?: boolean }).setupPrompted === true)).toHaveLength(1);
    expect(concurrent.every((res) => (res.body as { error?: string }).error === "accessibility_denied")).toBe(true);

    // Free-form prose with a non-permission bracket code must NEVER trigger setupUrl.
    const proseOnly = await service.handle("POST /v1/host-agent/computer/key", {
      leaseId: "lease-setup-1",
      driveToken,
      bundleId: "com.anthropic.claudefordesktop",
      key: "return",
    });
    expect(proseOnly.body).toMatchObject({ error: "helper_failed" });
    expect((proseOnly.body as { setupUrl?: string }).setupUrl).toBeUndefined();
  });

  test("status only reads snapshots and offers a passive link only for explicit denial", async () => {
    const calls: string[] = [];
    let accessibility = "unknown";
    const client = createScoutComputerClient({
      runtimeRequestImpl: async (method, path) => {
        if (method === "GET" && path === "/capabilities") return { status: 200, body: { reachable: true, leased: true, methods: ["drive.begin"] } };
        if (method === "GET" && path === "/drive/status") return { status: 200, body: { connected: true, state: "idle", leases: [] } };
        return null;
      },
      agentCallImpl: async (method) => {
        calls.push(method);
        return { ok: true, result: { accessibility, screenRecording: "granted" } };
      },
    });
    for (accessibility of ["unknown", "pending"]) {
      const { permissions } = await client.status();
      expect(permissions?.accessibility).toBe(accessibility);
      expect(permissions).not.toHaveProperty("setupUrl");
    }
    accessibility = "denied";
    const status = await client.status();
    expect(calls).toEqual(Array(3).fill("permissions.snapshot"));
    expect(status.permissions).toMatchObject({
      accessibility: "denied",
      screenRecording: "granted",
      missing: ["accessibility"],
      setupUrl: "scout-computer://setup?need=accessibility",
    });
  });
});
