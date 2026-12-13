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

  test("local_default_deny on live screen auto-queues one idempotent Hub proposal only for verified callers with valid requests", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sc-hub-auto-"));
    const hubPath = join(dir, "hub.json");
    try {
      const store = new OperatorHubStore(hubPath);
      const service = createHostAgentComputer({
        policy: () => store.computerPolicy(),
        call: async (method) => {
          if (method === "ping") return { ok: true, result: { methods: "drive.begin,windows.order" } };
          return { ok: true, result: { consent: "active", leaseSecret: "secret-auto", lease: JSON.stringify({ leaseId: "lease-auto-1" }) } };
        },
      });

      const proposeLiveDesktop = ({ agent, identityVerified, task }: { agent: string; identityVerified: boolean; task?: string }) =>
        identityVerified
          ? store.queueComputerPolicyProposal({
              agent,
              capabilities: ["live_desktop"],
              rationale: task ? `Allow live desktop: ${task}` : "Allow live desktop",
              proposedBy: { kind: "local_process", transport: "loopback" },
            })
          : null;

      // 1. Unverified caller MUST NOT auto-propose wildcard "*".
      const unverified = await service.handle("POST /v1/host-agent/computer/drive/begin", {
        task: "Type next prompt into Claude Desktop",
        targets: ["com.anthropic.claudefordesktop"],
        tiers: ["read", "act"],
        screen: "live",
      }, { agent: "scout", local: true, identityVerified: false, proposeLiveDesktop });
      expect(unverified.status).toBe(403);
      expect((unverified.body as { proposalId?: string }).proposalId).toBeUndefined();
      expect(store.read().proposals).toHaveLength(0);

      // 2. Malformed live request from a verified caller MUST NOT queue a proposal.
      const malformed = await service.handle("POST /v1/host-agent/computer/drive/begin", {
        task: "",
        targets: [],
        tiers: ["read"],
        screen: "live",
      }, { agent: "builder", local: true, identityVerified: true, proposeLiveDesktop });
      expect(malformed.status).toBe(403);
      expect((malformed.body as { proposalId?: string }).proposalId).toBeUndefined();
      expect(store.read().proposals).toHaveLength(0);

      // 3. Verified caller with a valid request queues ONE exact-agent pending proposal.
      const first = await service.handle("POST /v1/host-agent/computer/drive/begin", {
        task: "Type next prompt into Claude Desktop",
        targets: ["com.anthropic.claudefordesktop"],
        tiers: ["read", "act"],
        screen: "live",
      }, { agent: "builder", local: true, identityVerified: true, proposeLiveDesktop });
      expect(first.status).toBe(403);
      const firstId = (first.body as { proposalId?: string }).proposalId;
      expect(typeof firstId).toBe("string");
      expect((first.body as { proposalState?: string }).proposalState).toBe("pending");
      expect(store.read().proposals).toHaveLength(1);
      expect(store.read().proposals[0]?.change).toEqual({
        kind: "computer-policy",
        upsertRule: { agent: "builder", effect: "allow", capabilities: ["live_desktop"] },
      });

      // Retrying with different task wording reuses the pending proposal and refreshes stale previews.
      const policyUpdate = store.read();
      policyUpdate.computerPolicy = applyComputerPolicyChange(policyUpdate.computerPolicy, {
        upsertRule: { agent: "other", effect: "allow", capabilities: ["live_desktop"] },
      });
      store.write(policyUpdate);
      const second = await service.handle("POST /v1/host-agent/computer/drive/begin", {
        task: "Second attempt with different task wording",
        targets: ["com.anthropic.claudefordesktop"],
        tiers: ["read", "act"],
        screen: "live",
      }, { agent: "builder", local: true, identityVerified: true, proposeLiveDesktop });
      expect((second.body as { proposalId?: string }).proposalId).toBe(firstId);
      expect(store.read().proposals).toHaveLength(1);
      expect((store.read().proposals[0]?.preview as { before: { rules: unknown[] } }).before.rules).toHaveLength(1);

      // 4. Declined proposal suppresses immediate re-proposal.
      const declinedState = store.read();
      declinedState.proposals[0]!.state = "declined";
      store.write(declinedState);
      const afterDecline = await service.handle("POST /v1/host-agent/computer/drive/begin", {
        task: "Retry after decline",
        targets: ["com.anthropic.claudefordesktop"],
        tiers: ["read"],
        screen: "live",
      }, { agent: "builder", local: true, identityVerified: true, proposeLiveDesktop });
      expect(afterDecline.status).toBe(403);
      expect((afterDecline.body as { proposalId?: string }).proposalId).toBeUndefined();
      expect(store.read().proposals).toHaveLength(1);

      // 5. Explicit deny rule must NEVER auto-propose.
      const state = store.read();
      state.proposals = [];
      state.computerPolicy = applyComputerPolicyChange(state.computerPolicy, {
        upsertRule: { agent: "builder", effect: "deny", capabilities: ["live_desktop"] },
      });
      store.write(state);

      const explicitDeny = await service.handle("POST /v1/host-agent/computer/drive/begin", {
        task: "Should not queue a proposal",
        targets: ["com.anthropic.claudefordesktop"],
        tiers: ["read"],
        screen: "live",
      }, { agent: "builder", local: true, identityVerified: true, proposeLiveDesktop });
      expect(explicitDeny.status).toBe(403);
      expect((explicitDeny.body as { proposalId?: string }).proposalId).toBeUndefined();
      expect(store.read().proposals).toHaveLength(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("drive/begin and permission codes surface scout-computer://setup, ignore free-form prose, and handle launch failure", async () => {
    const opened: string[] = [];
    let shouldFailOpen = true;
    const service = createHostAgentComputer({
      openSetupUrl: async (url) => {
        if (shouldFailOpen) throw new Error("open failed");
        opened.push(url);
      },
      setupPromptCooldownMs: 60_000,
      call: async (method) => {
        if (method === "ping") return { ok: true, result: { methods: "drive.begin,permissions.snapshot,input.text,input.key,windows.order" } };
        if (method === "permissions.snapshot") return { ok: true, result: { accessibility: "denied", screenRecording: "granted" } };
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

    // First attempt fails to launch open(): reports setupPrompted: false and does NOT burn cooldown.
    const begun = await service.handle("POST /v1/host-agent/computer/drive/begin", {
      task: "Type into Claude Desktop",
      targets: ["com.anthropic.claudefordesktop"],
      tiers: ["read", "act"],
      screen: "agent",
    });
    expect(begun.status).toBe(200);
    expect(begun.body).toMatchObject({
      missingPermissions: ["accessibility"],
      setupPrompted: false,
    });
    expect(String((begun.body as { setupUrl?: string }).setupUrl)).toContain("scout-computer://setup?need=accessibility");
    expect(opened).toHaveLength(0);

    // Once open() succeeds, explicit [accessibility_denied] opens once and engages cooldown.
    shouldFailOpen = false;
    const driveToken = (begun.body as { driveToken: string }).driveToken;
    const failedAct = await service.handle("POST /v1/host-agent/computer/text", {
      leaseId: "lease-setup-1",
      driveToken,
      bundleId: "com.anthropic.claudefordesktop",
      text: "hello",
    });
    expect(failedAct.body).toMatchObject({
      error: "accessibility_denied",
      missingPermissions: ["accessibility"],
      setupPrompted: true,
    });
    expect(opened).toHaveLength(1);

    // Repeat within cooldown does not re-open.
    const repeatAct = await service.handle("POST /v1/host-agent/computer/text", {
      leaseId: "lease-setup-1",
      driveToken,
      bundleId: "com.anthropic.claudefordesktop",
      text: "hello again",
    });
    expect(repeatAct.body).toMatchObject({
      error: "accessibility_denied",
      setupPrompted: false,
    });
    expect(opened).toHaveLength(1);

    // Free-form prose with a non-permission bracket code must NEVER trigger setupUrl.
    const proseOnly = await service.handle("POST /v1/host-agent/computer/key", {
      leaseId: "lease-setup-1",
      driveToken,
      bundleId: "com.anthropic.claudefordesktop",
      key: "return",
    });
    expect(proseOnly.body).toMatchObject({ error: "helper_failed" });
    expect((proseOnly.body as { setupUrl?: string }).setupUrl).toBeUndefined();

    // Client status() also surfaces missing permissions + setupUrl when denied.
    const client = createScoutComputerClient({
      runtimeRequestImpl: async (method, path) => {
        if (method === "GET" && path === "/capabilities") return { status: 200, body: { reachable: true, leased: true, methods: ["drive.begin"] } };
        if (method === "GET" && path === "/drive/status") return { status: 200, body: { connected: true, state: "idle", leases: [] } };
        return null;
      },
      agentCallImpl: async () => ({ ok: true, result: { accessibility: "denied", screenRecording: "granted" } }),
    });
    const status = await client.status();
    expect(status.permissions).toMatchObject({
      accessibility: "denied",
      screenRecording: "granted",
      missing: ["accessibility"],
      setupUrl: "scout-computer://setup?need=accessibility",
    });
  });
});
