import { describe, expect, test } from "bun:test";
import type { BrowserActionRequest, BrowserReceipt, ComputerReceipt } from "@openscout/protocol";
import type { ScoutComputerClient } from "../computer-use/index.js";
import { BrowserRouter, type BrowserAdapter } from "./adapter.js";
import {
  createComputerBrowserSupervision,
  extractAgentScreenBounds,
  formatBrowserSupervisionNote,
  resolveBrowserScreenSpace,
} from "./supervision.js";

function makeFakeComputerClient(options: {
  consent?: "active" | "pending";
  available?: boolean;
  approveAfterPolls?: number;
} = {}) {
  const calls: Array<{ method: string; args: unknown }> = [];
  const available = options.available ?? true;
  const consent = options.consent ?? "active";
  let statusPolls = 0;

  const client: ScoutComputerClient = {
    async status() {
      return { source: "scout-computer", available, agentConnected: available };
    },
    async driveStatus() {
      statusPolls += 1;
      const leaseStatus =
        options.approveAfterPolls !== undefined && statusPolls >= options.approveAfterPolls
          ? "driving"
          : consent === "pending"
            ? "pending"
            : "driving";
      return {
        connected: available,
        state: leaseStatus,
        leases: [
          {
            leaseId: "lease-browser-1",
            agent: "agent-1",
            task: "Browsing openscout.app",
            mode: "background",
            status: leaseStatus,
            startedAt: "2026-12-02T00:00:00Z",
            lastActAt: "2026-12-02T00:00:00Z",
          },
        ],
      };
    },
    async driveBegin(args): Promise<ComputerReceipt> {
      calls.push({ method: "driveBegin", args });
      if (!available) {
        return { source: "scout-computer", ok: false, action: "drive.begin", error: "Host offline", at: 1 };
      }
      return {
        source: "scout-computer",
        ok: true,
        action: "drive.begin",
        leaseId: "lease-browser-1",
        data: { consent },
        at: 1,
      };
    },
    async driveNote(args): Promise<ComputerReceipt> {
      calls.push({ method: "driveNote", args });
      return { source: "scout-computer", ok: true, action: "drive.note", leaseId: args.leaseId, at: 1 };
    },
    async driveRelease(args): Promise<ComputerReceipt> {
      calls.push({ method: "driveRelease", args });
      return { source: "scout-computer", ok: true, action: "drive.release", leaseId: args.leaseId, at: 1 };
    },
    async layerOpen(args): Promise<ComputerReceipt> {
      calls.push({ method: "layerOpen", args });
      return {
        source: "scout-computer",
        ok: true,
        action: "layer.open",
        leaseId: args.leaseId,
        data: {
          status: "open",
          screenId: "screen-browser-1",
          originX: "2560",
          originY: "0",
          width: "1440",
          height: "900",
          pip: args.pip === false ? "off" : "on",
        },
        at: 1,
      };
    },
    async layerClose(args): Promise<ComputerReceipt> {
      calls.push({ method: "layerClose", args });
      return { source: "scout-computer", ok: true, action: "layer.close", leaseId: args.leaseId, at: 1 };
    },
    async layerStatus() { return { active: true }; },
    async layerShare() { throw new Error("unused"); },
    async layerPlace() { throw new Error("unused"); },
    async layerSnapshot() { throw new Error("unused"); },
    async layerPip() { throw new Error("unused"); },
    async listWindows() { throw new Error("unused"); },
    async screenshot() { throw new Error("unused"); },
    async focus() { throw new Error("unused"); },
    async inspect() { throw new Error("unused"); },
    async act() { throw new Error("unused"); },
  };
  return { client, calls };
}

function makeRecordingAdapter(id: "scout-native" | "scout-companion"): {
  adapter: BrowserAdapter;
  requests: BrowserActionRequest[];
} {
  const requests: BrowserActionRequest[] = [];
  return {
    requests,
    adapter: {
      id,
      async health() {
        return { id, available: true, mode: id === "scout-native" ? "managed" : "companion" };
      },
      async execute(request): Promise<BrowserReceipt> {
        requests.push(request);
        return {
          ok: true,
          action: request.action,
          adapter: id,
          mode: id === "scout-native" ? "managed" : "companion",
          url: request.url,
          controlAvailable: true,
          at: 1,
        };
      },
    },
  };
}

describe("Browser Use virtual agent space & supervision", () => {
  test("defaults managed Chrome to agent space, honors SCOUT_BROWSER_SCREEN, and keeps companion/regular on live", () => {
    expect(resolveBrowserScreenSpace({ action: "open", driverId: "a" }, "scout-native", {})).toBe("agent");
    expect(resolveBrowserScreenSpace({ action: "open", driverId: "a", screen: "live" }, "scout-native", {})).toBe("live");
    expect(resolveBrowserScreenSpace({ action: "open", driverId: "a", mode: "regular" }, "scout-native", {})).toBe("live");
    expect(resolveBrowserScreenSpace({ action: "open", driverId: "a", profileScope: "scout-scoped" }, "scout-native", {})).toBe("live");
    expect(resolveBrowserScreenSpace({ action: "open", driverId: "a", profileScope: "personal" }, "scout-native", {})).toBe("live");
    expect(resolveBrowserScreenSpace({ action: "open", driverId: "a" }, "scout-companion", {})).toBe("live");
    expect(resolveBrowserScreenSpace({ action: "open", driverId: "a" }, "scout-native", { SCOUT_BROWSER_SCREEN: "live" })).toBe("live");
    expect(resolveBrowserScreenSpace({ action: "open", driverId: "a" }, "scout-native", { SCOUT_BROWSER_SCREEN: "direct" })).toBe("live");
    expect(resolveBrowserScreenSpace({ action: "open", driverId: "a", screen: "agent" }, "scout-native", { SCOUT_BROWSER_SCREEN: "live" })).toBe("agent");
  });

  test("extracts virtual display bounds and formats concise HUD notes", () => {
    expect(extractAgentScreenBounds({ originX: "2560", originY: "0", width: "1440", height: "900" })).toEqual({
      x: 2560,
      y: 0,
      width: 1440,
      height: 900,
    });
    expect(formatBrowserSupervisionNote({ action: "open", driverId: "a", url: "https://openscout.app/docs" })).toBe(
      "Browsing openscout.app",
    );
    expect(formatBrowserSupervisionNote({ action: "click", driverId: "a", label: "Sign in" })).toBe(
      'Clicking "Sign in"',
    );
  });

  test("opens virtual agent screen with PiP, passes display bounds, updates HUD notes, and closes cleanly", async () => {
    const { client, calls } = makeFakeComputerClient();
    const { adapter, requests } = makeRecordingAdapter("scout-native");
    const router = new BrowserRouter([adapter], {
      supervision: createComputerBrowserSupervision({ client }),
    });

    const openReceipt = await router.execute({
      action: "open",
      driverId: "agent-1",
      url: "https://openscout.app",
    });

    expect(openReceipt.ok).toBe(true);
    expect(openReceipt.screen).toBe("agent");
    expect(openReceipt.supervision).toMatchObject({
      screen: "agent",
      active: true,
      leaseId: "lease-browser-1",
      screenId: "screen-browser-1",
      pip: true,
      windowBounds: { x: 2560, y: 0, width: 1440, height: 900 },
    });
    expect(requests[0]?.windowBounds).toEqual({ x: 2560, y: 0, width: 1440, height: 900 });
    expect(calls.map((c) => c.method)).toEqual(["driveBegin", "layerOpen", "driveNote"]);
    expect(calls[0]?.args).toMatchObject({
      targets: ["com.google.Chrome", "agent-screen"],
      tiers: ["read", "act"],
      screen: "agent",
    });

    await router.execute({ action: "click", driverId: "agent-1", label: "Get started" });
    expect(calls.filter((c) => c.method === "driveBegin")).toHaveLength(1);
    expect(calls.filter((c) => c.method === "layerOpen")).toHaveLength(1);

    await router.execute({ action: "close", driverId: "agent-1", scope: "browser" });
    expect(calls.map((c) => c.method)).toContain("layerClose");
    expect(calls.map((c) => c.method)).toContain("driveRelease");
  });

  test("honors explicit screen='live' without opening virtual agent screen", async () => {
    const { client, calls } = makeFakeComputerClient();
    const { adapter, requests } = makeRecordingAdapter("scout-native");
    const router = new BrowserRouter([adapter], {
      supervision: createComputerBrowserSupervision({ client }),
    });

    const receipt = await router.execute({
      action: "open",
      driverId: "agent-1",
      url: "https://openscout.app",
      screen: "live",
    });

    expect(receipt.ok).toBe(true);
    expect(receipt.screen).toBe("live");
    expect(requests[0]?.windowBounds).toBeUndefined();
    expect(calls).toEqual([]);
  });

  test("optional supervision runs directly when Scout Computer is offline, and says so", async () => {
    const { client } = makeFakeComputerClient({ available: false });
    const { adapter, requests } = makeRecordingAdapter("scout-native");
    const router = new BrowserRouter([adapter], {
      supervision: createComputerBrowserSupervision({ client }),
    });

    const receipt = await router.execute({
      action: "open",
      driverId: "agent-1",
      url: "https://openscout.app",
    });
    expect(receipt.ok).toBe(true);
    expect(receipt.screen).toBe("live");
    expect(receipt.supervision).toMatchObject({ active: false, screen: "live", requestedScreen: "agent", delivery: "direct" });
    // Losing optional supervision is no reason to take the operator's focus.
    expect(requests).toMatchObject([{ screen: "live", background: true }]);
    expect(receipt.supervision?.reason).toContain("scout computer start");
    expect(receipt.supervision?.reason).toContain("direct=true");
  });

  test("waits for pending operator approval before opening virtual agent screen", async () => {
    const { client, calls } = makeFakeComputerClient({ consent: "pending", approveAfterPolls: 2 });
    const { adapter, requests } = makeRecordingAdapter("scout-native");
    const router = new BrowserRouter([adapter], {
      supervision: createComputerBrowserSupervision({
        client,
        consentWaitMs: 500,
        consentPollMs: 5,
      }),
    });

    const receipt = await router.execute({
      action: "open",
      driverId: "agent-1",
      url: "https://openscout.app",
    });

    expect(receipt.ok).toBe(true);
    expect(receipt.supervision?.active).toBe(true);
    expect(requests[0]?.windowBounds).toEqual({ x: 2560, y: 0, width: 1440, height: 900 });
    expect(calls.map((c) => c.method)).toEqual(["driveBegin", "layerOpen", "driveNote"]);
  });

  test("backs off repeated driveBegin calls while Scout Computer is unavailable and retries after cooldown", async () => {
    let clock = 10_000;
    const { client, calls } = makeFakeComputerClient({ available: false });
    const { adapter } = makeRecordingAdapter("scout-native");
    const router = new BrowserRouter([adapter], {
      supervision: createComputerBrowserSupervision({
        client,
        unavailableBackoffMs: 20_000,
        now: () => clock,
      }),
    });

    await router.execute({ action: "open", driverId: "agent-1", url: "https://openscout.app" });
    await router.execute({ action: "click", driverId: "agent-1", label: "Docs" });
    await router.execute({ action: "screenshot", driverId: "agent-1" });
    expect(calls.filter((c) => c.method === "driveBegin")).toHaveLength(1);

    clock += 20_001;
    await router.execute({ action: "screenshot", driverId: "agent-1" });
    expect(calls.filter((c) => c.method === "driveBegin")).toHaveLength(2);
  });

  test("shares one runtime-owned browser lease across separate CLI supervision instances", async () => {
    const acquiredKeys = new Map<string, string>();
    const notes: string[] = [];
    const released: string[] = [];
    let nextLease = 0;

    const makeRuntimeBackedClient = (): ScoutComputerClient => {
      const { client } = makeFakeComputerClient();
      return {
        ...client,
        async browserLeaseAcquire(opts) {
          const key = `${opts.driverId}::${opts.profile ?? "default"}`;
          const existing = acquiredKeys.get(key);
          if (existing) {
            notes.push(opts.note);
            return {
              ok: true,
              reused: true,
              leaseId: existing,
              screenId: "screen-shared-1",
              pip: opts.pip ?? true,
              windowBounds: { x: 2560, y: 0, width: 1440, height: 900 },
            };
          }
          nextLease += 1;
          const leaseId = `lease-runtime-${nextLease}`;
          acquiredKeys.set(key, leaseId);
          return {
            ok: true,
            reused: false,
            leaseId,
            screenId: "screen-shared-1",
            pip: opts.pip ?? true,
            windowBounds: { x: 2560, y: 0, width: 1440, height: 900 },
          };
        },
        async browserLeaseNote(opts) {
          notes.push(opts.note);
          return { ok: true };
        },
        async browserLeaseRelease(opts) {
          const key = `${opts.driverId}::${opts.profile ?? "default"}`;
          acquiredKeys.delete(key);
          released.push(key);
          return { ok: true };
        },
      };
    };

    // Simulate three separate short-lived `scout browser` CLI processes.
    const { adapter } = makeRecordingAdapter("scout-native");
    const cli1 = new BrowserRouter([adapter], {
      supervision: createComputerBrowserSupervision({ client: makeRuntimeBackedClient() }),
    });
    const cli2 = new BrowserRouter([adapter], {
      supervision: createComputerBrowserSupervision({ client: makeRuntimeBackedClient() }),
    });
    const cli3 = new BrowserRouter([adapter], {
      supervision: createComputerBrowserSupervision({ client: makeRuntimeBackedClient() }),
    });

    const r1 = await cli1.execute({ action: "open", driverId: "scout-cli", profile: "agent-browser", url: "https://openscout.app" });
    const r2 = await cli2.execute({ action: "screenshot", driverId: "scout-cli", profile: "agent-browser" });
    const r3 = await cli3.execute({ action: "close", driverId: "scout-cli", profile: "agent-browser", scope: "browser" });

    expect(nextLease).toBe(1);
    expect(r1.supervision?.leaseId).toBe("lease-runtime-1");
    expect(r2.supervision?.leaseId).toBe("lease-runtime-1");
    expect(r3.ok).toBe(true);
    expect(released).toEqual(["scout-cli::agent-browser"]);
    expect(notes.length).toBeGreaterThanOrEqual(2);
  });

  test("keeps an idle fallback lease while the operator has the screen", async () => {
    let clock = 1_000_000;
    let paused = "true";
    let statusDelay = 0;
    const { client, calls } = makeFakeComputerClient();
    const supervision = createComputerBrowserSupervision({
      client: { ...client, layerStatus: async () => {
        clock += statusDelay;
        return { active: true, handoff: { paused } };
      } },
      idleMs: 60_000,
      now: () => clock,
    });
    const open = (driverId: string) =>
      supervision.prepare({ action: "open", url: "http://127.0.0.1:43122", driverId, screen: "agent" }, "scout-native");
    const released = () => calls.filter((c) => c.method === "driveRelease").length;

    await open("first");
    clock += 61_000;
    await open("second");
    expect(released()).toBe(0);
    paused = "false";
    clock += 61_000;
    await open("second");
    expect(released()).toBe(2);
    paused = "true";
    clock += 599_000;
    statusDelay = 1_000;
    await open("second");
    expect(released()).toBe(3);
    expect(calls.filter(c => c.method === "driveRelease").at(-1)?.args).toMatchObject({ summary: "max_ttl_reached" });
  });

  test("an idle status reply cannot release a fallback lease used while it was in flight", async () => {
    let clock = 1_000_000;
    const { client, calls } = makeFakeComputerClient();
    const checking = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const supervision = createComputerBrowserSupervision({
      client: { ...client, layerStatus: async () => {
        checking.resolve();
        await resume.promise;
        return { active: true, handoff: { paused: "false" } };
      } },
      idleMs: 60_000,
      now: () => clock,
    });
    const open = (driverId: string, screen: "live" | "agent") =>
      supervision.prepare({ action: "open", url: "http://127.0.0.1:43122", driverId, screen }, "scout-native");
    await open("first", "agent");
    clock += 61_000;
    const sweep = open("second", "agent");
    await checking.promise;
    const renewed = await open("first", "live");
    resume.resolve();
    await sweep;
    expect(renewed.supervision.active).toBe(true);
    expect(calls.some(c => c.method === "driveRelease")).toBe(false);
  });

  test("rolls back fallback driveBegin when layerOpen fails instead of leaking a lease", async () => {
    const { client, calls } = makeFakeComputerClient();
    client.layerOpen = async (args) => {
      calls.push({ method: "layerOpen", args });
      return { source: "scout-computer", ok: false, action: "layer.open", error: "No display slots left", at: 1 };
    };
    const { adapter } = makeRecordingAdapter("scout-native");
    const router = new BrowserRouter([adapter], {
      supervision: createComputerBrowserSupervision({ client }),
    });

    const receipt = await router.execute({ action: "open", driverId: "agent-1", url: "https://openscout.app" });
    expect(receipt.ok).toBe(true);
    expect(receipt.supervision?.active).toBe(false);
    expect(calls.map((c) => c.method)).toEqual(["driveBegin", "layerOpen", "driveRelease"]);
  });
});

type Acquired = Awaited<ReturnType<NonNullable<ScoutComputerClient["browserLeaseAcquire"]>>>;
const BOUNDS = { x: 2560, y: 0, width: 1440, height: 900 };

/** A router over a spy adapter, with the runtime's answer to the agent-screen request injected. */
function routerAnswering(acquired: Acquired | (() => Acquired), placement: "agent_screen" | "elsewhere" = "agent_screen", options: { unavailableBackoffMs?: number } = {}) {
  const { client, calls } = makeFakeComputerClient();
  let asked = 0;
  client.browserLeaseAcquire = async () => { asked += 1; return typeof acquired === "function" ? acquired() : acquired; };
  client.browserLeaseNote = async () => ({ ok: true });
  client.browserLeaseRelease = async (args) => { calls.push({ method: "browserLeaseRelease", args }); return { ok: true }; };
  const { adapter, requests } = makeRecordingAdapter("scout-native");
  const placing: BrowserAdapter = {
    ...adapter,
    async execute(request) {
      const receipt = await adapter.execute(request);
      return request.windowBounds ? { ...receipt, windowPlacement: placement } : receipt;
    },
  };
  const companion = makeRecordingAdapter("scout-companion");
  // The macOS default sends an unnamed browser to normal Chrome, which is where a silent swap would land.
  const router = new BrowserRouter([companion.adapter, placing], { supervision: createComputerBrowserSupervision({ client, ...options }), defaultToScoutProfile: true });
  return { router, calls, asked: () => asked, ran: () => [...requests, ...companion.requests] };
}

const MANAGED = { driverId: "agent-1", mode: "managed" as const };
const URL_ = "https://openscout.app";

describe("the operator's answer decides whether a browser action runs", () => {
  const answered: Array<[string, Acquired, string]> = [
    ["the operator refused", { ok: false, code: "consent_denied", consent: "denied", error: "The operator refused this lease." }, "agent_screen_refused"],
    ["the operator stopped the lease", { ok: false, code: "lease_stopped", error: "The operator stopped this lease." }, "agent_screen_refused"],
    ["policy refused", { ok: false, code: "computer_policy_denied", error: "Not allowed by policy." }, "agent_screen_refused"],
    ["the refusal is one this version does not know", { ok: false, code: "made_up_code", error: "Scout Computer is offline for you." }, "agent_screen_refused"],
    ["the operator has not answered", { ok: false, code: "consent_pending", consent: "pending", error: "No answer yet." }, "agent_screen_pending"],
    ["it is not known whether they were asked", { ok: false, code: "runtime_timeout", error: "No answer in time." }, "agent_screen_pending"],
    ["the operator has the screen", { ok: false, code: "screen_paused", error: "The operator paused this screen." }, "agent_screen_paused"],
  ];
  for (const [name, acquired, code] of answered) {
    test(`when ${name}, nothing runs, with or without screen='agent'`, async () => {
      for (const screen of ["agent", undefined] as const) {
        const { router, ran } = routerAnswering(acquired);
        for (const request of [
          { ...MANAGED, action: "open" as const, url: URL_, screen },
          { ...MANAGED, action: "click" as const, label: "Pay" },
          { ...MANAGED, action: "fill" as const, label: "Card", text: "1" },
        ]) {
          const receipt = await router.execute(request);
          expect(receipt).toMatchObject({ ok: false, controlAvailable: false, data: { code, cause: acquired.code }, supervision: { active: false, delivery: "none" } });
          expect((receipt.data as { next: string }).next).not.toMatch(/direct=true|screen='live'/);
        }
        expect(ran()).toEqual([]);
      }
    });
  }

  const unavailable: Array<[string, Acquired]> = [
    ["the host is unavailable", { ok: false, code: "host_agent_unavailable", error: "Scout Computer is not running." }],
    ["every agent screen is in use", { ok: false, code: "browser_lease_limit", error: "At the limit." }],
    ["the screen has no bounds", { ok: true, leaseId: "lease-1", screenId: "screen-1", pip: true }],
  ];
  for (const [name, acquired] of unavailable) {
    test(`when ${name}, a required agent screen stops the action and optional supervision reports running directly`, async () => {
      const required = routerAnswering(acquired);
      for (const request of [
        { driverId: "agent-1", action: "open" as const, url: URL_, screen: "agent" as const },
        // Neither names a screen or a browser. They must not drift to normal Chrome either.
        { driverId: "agent-1", action: "click" as const, label: "Pay" },
        { driverId: "agent-1", action: "snapshot" as const },
      ]) {
        expect(await required.router.execute(request)).toMatchObject({ ok: false, data: { code: "agent_screen_unavailable", retryable: true }, supervision: { delivery: "none" } });
      }
      expect(required.ran()).toEqual([]);

      const optional = routerAnswering(acquired);
      const receipt = await optional.router.execute({ ...MANAGED, action: "open", url: URL_ });
      expect(receipt).toMatchObject({ ok: true, screen: "live", supervision: { screen: "live", requestedScreen: "agent", delivery: "direct" } });
      expect(receipt.supervision?.reason).toContain("ran directly");
      expect(optional.ran()).toHaveLength(1);
      expect(optional.ran()[0]).not.toHaveProperty("windowBounds");
    });
  }

  test("a screen with no bounds is given back when it was required", async () => {
    const { router, calls } = routerAnswering({ ok: true, leaseId: "lease-1", screenId: "screen-1" });
    await router.execute({ ...MANAGED, action: "open", url: URL_, screen: "agent" });
    expect(calls).toContainEqual({ method: "browserLeaseRelease", args: { driverId: "agent-1", outcome: "failed" } });
  });

  test("a remembered outage never answers for a required agent screen", async () => {
    let up = false;
    const { router, asked, ran } = routerAnswering(() => up
      ? { ok: true, leaseId: "lease-1", screenId: "screen-1", windowBounds: BOUNDS }
      : { ok: false, code: "host_agent_unavailable", error: "Scout Computer is not running." }, "agent_screen", { unavailableBackoffMs: 20_000 });
    await router.execute({ ...MANAGED, action: "open", url: URL_ });
    await router.execute({ ...MANAGED, action: "click", label: "Docs" });
    expect(asked()).toBe(1);
    up = true;
    const receipt = await router.execute({ ...MANAGED, action: "open", url: URL_, screen: "agent" });
    expect(asked()).toBe(2);
    expect(receipt).toMatchObject({ ok: true, screen: "agent", supervision: { delivery: "agent_screen" } });
    expect(ran().at(-1)).toMatchObject({ windowBounds: BOUNDS, requireAgentScreen: true });
  });

  test("the receipt reports where the window was found, not where it was asked to be", async () => {
    const acquired: Acquired = { ok: true, leaseId: "lease-1", screenId: "screen-1", windowBounds: BOUNDS };
    const placed = await routerAnswering(acquired).router.execute({ ...MANAGED, action: "open", url: URL_ });
    expect(placed).toMatchObject({ screen: "agent", supervision: { delivery: "agent_screen" } });
    expect(placed).not.toHaveProperty("windowPlacement");
    const missed = await routerAnswering(acquired, "elsewhere").router.execute({ ...MANAGED, action: "open", url: URL_ });
    expect(missed).toMatchObject({ screen: "live", supervision: { requestedScreen: "agent", delivery: "direct" } });
  });

  test("direct browsing chosen on purpose keeps working whatever the agent screen would answer", async () => {
    const { router, asked, ran } = routerAnswering({ ok: false, code: "consent_denied", error: "The operator refused this lease." });
    expect(await router.execute({ ...MANAGED, action: "open", url: URL_, screen: "live" })).toMatchObject({ ok: true, screen: "live", supervision: { delivery: "direct" } });
    // Later actions on that browser follow the choice.
    expect(await router.execute({ ...MANAGED, action: "click", label: "Docs" })).toMatchObject({ ok: true, screen: "live" });
    // Normal Chrome is chosen by name, or by default.
    expect((await router.execute({ driverId: "agent-2", action: "open", url: URL_, mode: "regular" })).ok).toBe(true);
    expect((await router.execute({ driverId: "agent-3", action: "open", url: URL_ })).ok).toBe(true);
    expect(asked()).toBe(0);
    expect(ran()).toHaveLength(4);
  });

  test("opening another browser on purpose replaces an earlier agent-screen choice", async () => {
    const { router } = routerAnswering({ ok: false, code: "host_agent_unavailable", error: "Scout Computer is not running." });
    await router.execute({ driverId: "agent-1", action: "open", url: URL_, screen: "agent" });
    expect((await router.execute({ driverId: "agent-1", action: "click", label: "Docs" })).ok).toBe(false);
    await router.execute({ driverId: "agent-1", action: "open", url: URL_, mode: "regular" });
    expect((await router.execute({ driverId: "agent-1", action: "click", label: "Docs" })).ok).toBe(true);
  });

  test("a browser that cannot be put on the agent screen refuses it, and one can always be closed", async () => {
    const { router, asked, ran } = routerAnswering({ ok: false, code: "consent_denied", error: "The operator refused this lease." });
    for (const request of [
      { driverId: "a", action: "open" as const, url: URL_, screen: "agent" as const, mode: "regular" as const },
      { driverId: "b", action: "open" as const, url: URL_, screen: "agent" as const, adapter: "scout-companion" as const },
    ]) {
      expect(await router.execute(request)).toMatchObject({ ok: false, data: { code: "agent_screen_unsupported" } });
    }
    expect(ran()).toEqual([]);
    expect((await router.execute({ ...MANAGED, action: "close", scope: "browser" })).ok).toBe(true);
    expect(asked()).toBe(0);

    const { adapter, requests } = makeRecordingAdapter("scout-native");
    expect(await new BrowserRouter([adapter]).execute({ ...MANAGED, action: "open", url: URL_, screen: "agent" })).toMatchObject({ ok: false, data: { code: "agent_screen_unsupported" } });
    expect(requests).toEqual([]);
  });

  test("the in-process path stops on the same answers", async () => {
    for (const [status, consent, endReason, code] of [
      ["cancelled", "refused", "consent_refused", "agent_screen_refused"],
      ["cancelled", "active", "operator_stop", "agent_screen_refused"],
      ["pending", "pending", undefined, "agent_screen_pending"],
    ] as const) {
      const { client, calls } = makeFakeComputerClient({ consent: "pending" });
      client.driveStatus = async () => ({ connected: true, state: "idle", leases: [{ leaseId: "lease-browser-1", status, consent, endReason }] });
      const { adapter, requests } = makeRecordingAdapter("scout-native");
      const router = new BrowserRouter([adapter], { supervision: createComputerBrowserSupervision({ client, consentWaitMs: 30, consentPollMs: 5 }) });
      expect(await router.execute({ ...MANAGED, action: "open", url: URL_ })).toMatchObject({ ok: false, data: { code } });
      expect(requests).toEqual([]);
      expect(calls.some((call) => call.method === "layerOpen")).toBe(false);
    }
  });
});
