import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createScoutComputerClient, DRIVE_CONSENT_PENDING_NEXT } from "./index.ts";
import { readComputerRuntimeCapabilities, type ComputerRuntimeAnswer } from "./runtime-route.ts";

const dir = mkdtempSync(join(tmpdir(), "scout-computer-runtime-route-"));
const macos = join(dir, "ScoutComputer.app", "Contents", "MacOS");
mkdirSync(macos, { recursive: true });
const binaryPath = join(macos, "ScoutComputer");
writeFileSync(binaryPath, "#!/bin/sh\nexit 0\n");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const LEASE = "drive_20261130_ab12cd34";
const TOKEN = "tok-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const SCREEN = ["screen.open", "screen.close", "screen.status", "screen.snapshot", "screen.pip", "screen.place"];
const LEASED = ["drive.begin", "drive.status", "drive.touch", "drive.release", "windows.order", "windows.list", "ui.inspect", "capture.screenshotAppWindow", "app.activate",
  "pointer.click", "pointer.scroll", "pointer.drag", "input.key", "input.text", "ui.press", "ui.setValue", "app.launch"];

type Route = (body: Record<string, unknown>) => ComputerRuntimeAnswer | null;

/** A client whose three ways out are all recorded: the runtime, the agent directly, and the spawned binary. */
function harness(options: { capabilities?: ComputerRuntimeAnswer | null; routes?: Record<string, Route>; agentLeases?: unknown[]; runtimeLeases?: unknown[] } = {}) {
  const runtime: Array<{ method: string; path: string; body?: unknown }> = [];
  const direct: Array<{ method: string; params: Record<string, string> }> = [];
  const spawned: string[][] = [];
  const capabilities = "capabilities" in options ? options.capabilities : { status: 200, body: { reachable: true, leased: true, methods: LEASED } };
  const client = createScoutComputerClient({
    binaryPath,
    agentLayerRoot: join(dir, "layer"),
    runtimeRequestImpl: async (method, path, body) => {
      runtime.push({ method, path, ...(body !== undefined ? { body } : {}) });
      if (path === "/capabilities") return capabilities ?? null;
      if (path === "/drive/status" && !options.routes?.[path]) return { status: 200, body: { connected: true, state: "driving", leases: options.runtimeLeases ?? [] } };
      const route = options.routes?.[path];
      return route ? route((body ?? {}) as Record<string, unknown>) : { status: 200, body: { status: "ok" } };
    },
    agentRpcImpl: async (method, params = {}) => {
      direct.push({ method, params });
      if (method === "drive.status") return { ok: true, result: { snapshot: JSON.stringify({ state: "driving", leases: options.agentLeases ?? [] }) } };
      if (method === "drive.begin") return { ok: true, result: { status: "driving", lease: JSON.stringify({ leaseId: "drive_direct_00000001", status: "driving" }) } };
      if (method === "drive.touch") return { ok: true, result: { status: "driving", lease: JSON.stringify({ leaseId: "drive_direct_00000001" }) } };
      return { ok: true, result: { status: "released" } };
    },
    execImpl: async (_file, args) => { spawned.push(args); return { stdout: JSON.stringify({ windows: [] }), stderr: "" }; },
  });
  const sent = () => runtime.filter((entry) => entry.path !== "/capabilities" && entry.path !== "/drive/status");
  return { client, runtime, direct, spawned, sent };
}

const begun = (consent: "pending" | "active"): Route => (body) =>
  ({ status: 200, body: { leaseId: LEASE, driveToken: TOKEN, consent, targets: body.targets, tiers: body.tiers, screen: body.screen, lease: { leaseId: LEASE } } });

test("capabilities are read only from a runtime that reaches an agent", async () => {
  expect(await readComputerRuntimeCapabilities(async () => null)).toBeNull();
  expect(await readComputerRuntimeCapabilities(async () => { throw new Error("offline"); })).toBeNull();
  expect(await readComputerRuntimeCapabilities(async () => ({ status: 404, body: { error: "not_found" } }))).toBeNull();
  expect(await readComputerRuntimeCapabilities(async () => ({ status: 200, body: { reachable: false, leased: false, methods: [] } }))).toBeNull();
  expect(await readComputerRuntimeCapabilities(async () => ({ status: 200, body: "ok" }))).toBeNull();
  const have = await readComputerRuntimeCapabilities(async () => ({ status: 200, body: { reachable: true, leased: true, methods: ["pointer.click", 4] } }));
  expect(have?.leased).toBe(true);
  expect([...have!.methods]).toEqual(["pointer.click"]);
});

test("drive begin with targets goes through the runtime and reports consent with the next step", async () => {
  const h = harness({ routes: { "/drive/begin": begun("pending") } });
  const receipt = await h.client.driveBegin({ task: " Read the page ", agent: "tester", targets: ["com.apple.Safari", "agent-screen"], tiers: ["read", "act"], screen: "live", attentionApproval: "approved", pointerControl: true });
  expect(receipt).toMatchObject({ ok: true, action: "drive_begin", leaseId: LEASE, data: { consent: "pending", next: DRIVE_CONSENT_PENDING_NEXT, via: "runtime" } });
  expect(h.sent()).toEqual([{ method: "POST", path: "/drive/begin", body: { task: "Read the page", agent: "tester", targets: ["com.apple.Safari", "agent-screen"], tiers: ["read", "act"], screen: "live" } }]);
  expect(h.direct).toEqual([]);
  expect(JSON.stringify(receipt)).not.toContain("leaseSecret");
  // The drive token stays in this process: it is in no receipt unless the caller asked for it (the CLI does).
  expect(JSON.stringify(receipt)).not.toContain(TOKEN);
  expect(JSON.stringify(receipt)).not.toContain("driveToken");
  const forCli = harness({ routes: { "/drive/begin": begun("active") } });
  expect((await forCli.client.driveBegin({ task: "t", targets: ["com.apple.Safari"], revealDriveToken: true })).data).toMatchObject({ driveToken: TOKEN });

  const active = harness({ routes: { "/drive/begin": begun("active") } });
  const now = await active.client.driveBegin({ task: "t", targets: ["com.apple.Safari"] });
  expect(now.data).toMatchObject({ consent: "active", next: "The lease is active. Pass leaseId with each call." });
  // Read is the default tier and the agent's own screen is the default screen.
  expect(active.sent()[0]!.body).toMatchObject({ tiers: ["read"], screen: "agent" });
});

test("acts after a runtime begin carry the lease id to the runtime, and a pending answer says to retry", async () => {
  const h = harness({ routes: {
    "/drive/begin": begun("pending"),
    "/click": () => ({ status: 409, body: { error: "lease_pending", detail: "The operator has not accepted this lease yet." } }),
    "/key": () => ({ status: 403, body: { error: "target_not_covered", detail: "This lease does not cover com.apple.finder." } }),
  } });
  await h.client.driveBegin({ task: "t", targets: ["com.apple.Safari"], tiers: ["act"] });
  const click = await h.client.act({ kind: "click", x: 10, y: 20 });
  expect(click).toMatchObject({ ok: false, action: "click", leaseId: LEASE, error: `${DRIVE_CONSENT_PENDING_NEXT} (lease_pending)`, data: { code: "lease_pending", status: 409, consent: "pending" } });
  const key = await h.client.act({ kind: "key", key: "return", modifiers: ["cmd"], target: { bundleId: "com.apple.finder" } });
  expect(key).toMatchObject({ ok: false, error: "This lease does not cover com.apple.finder. (target_not_covered)" });
  await h.client.act({ kind: "type", text: "hello", target: { pid: 501 } });
  await h.client.act({ kind: "scroll", x: 1, y: 2, deltaY: -3 });
  await h.client.act({ kind: "drag", x: 1, y: 2, toX: 3, toY: 4 });
  await h.client.act({ kind: "ax_press", title: "Reload", role: "AXButton", target: { bundleId: "com.apple.Safari" } });
  await h.client.act({ kind: "ax_set", title: "Address", value: "", target: { bundleId: "com.apple.Safari" } });
  await h.client.inspect({ bundleId: "com.apple.Safari" });
  await h.client.listWindows({ bundleId: "com.apple.Safari" });
  await h.client.listWindows();
  await h.client.focus({ bundleId: "com.apple.Safari", launch: true });
  await h.client.focus({ pid: 501 });
  await h.client.act({ kind: "ax_press", title: "OK", target: { pid: 501 } });
  await h.client.driveNote({ line: "reading" });
  expect(h.sent().slice(1)).toEqual([
    { method: "POST", path: "/click", body: { x: 10, y: 20, leaseId: LEASE, driveToken: TOKEN } },
    { method: "POST", path: "/key", body: { bundleId: "com.apple.finder", key: "return", modifiers: ["cmd"], leaseId: LEASE, driveToken: TOKEN } },
    { method: "POST", path: "/text", body: { pid: 501, text: "hello", leaseId: LEASE, driveToken: TOKEN } },
    { method: "POST", path: "/scroll", body: { x: 1, y: 2, deltaY: -3, leaseId: LEASE, driveToken: TOKEN } },
    { method: "POST", path: "/drag", body: { fromX: 1, fromY: 2, toX: 3, toY: 4, leaseId: LEASE, driveToken: TOKEN } },
    { method: "POST", path: "/press", body: { bundleId: "com.apple.Safari", label: "Reload", role: "AXButton", leaseId: LEASE, driveToken: TOKEN } },
    { method: "POST", path: "/set-value", body: { bundleId: "com.apple.Safari", label: "Address", value: "", leaseId: LEASE, driveToken: TOKEN } },
    { method: "POST", path: "/inspect", body: { bundleId: "com.apple.Safari", leaseId: LEASE, driveToken: TOKEN } },
    { method: "POST", path: "/windows/list", body: { bundleId: "com.apple.Safari", leaseId: LEASE, driveToken: TOKEN } },
    { method: "POST", path: "/windows/order", body: {} },
    { method: "POST", path: "/launch", body: { bundleId: "com.apple.Safari", leaseId: LEASE, driveToken: TOKEN } },
    { method: "POST", path: "/activate", body: { pid: 501, leaseId: LEASE, driveToken: TOKEN } },
    { method: "POST", path: "/press", body: { pid: 501, label: "OK", leaseId: LEASE, driveToken: TOKEN } },
    { method: "POST", path: "/drive/touch", body: { note: "reading", leaseId: LEASE, driveToken: TOKEN } },
  ]);
  // No later receipt carries the token either.
  for (const later of [click, key]) expect(JSON.stringify(later)).not.toContain(TOKEN);
  // Nothing was spawned and the agent was never called directly.
  expect(h.spawned).toEqual([]);
  expect(h.direct).toEqual([]);
  // One capability read covers the burst.
  expect(h.runtime.filter((entry) => entry.path === "/capabilities")).toHaveLength(1);
});

test("a method the agent does not advertise takes the older path, unchanged", async () => {
  const old = { status: 200, body: { reachable: true, leased: false, methods: ["drive.begin", "drive.status", "drive.touch", "drive.release", "app.launch", "capture.screenshotAppWindow"] } };
  for (const capabilities of [old, null, { status: 404, body: { error: "not_found" } }, { status: 503, body: { error: "host_agent_unavailable" } }]) {
    const h = harness({ capabilities, agentLeases: [{ leaseId: "drive_direct_00000001", status: "driving", mode: "attention" }] });
    const begin = await h.client.driveBegin({ task: "t", targets: ["com.apple.Safari"], tiers: ["act"] });
    expect(begin).toMatchObject({ ok: true, leaseId: "drive_direct_00000001" });
    expect((begin.data as { note?: string }).note).toContain("targets, tiers and screen were not applied");
    expect((begin.data as { consent?: string }).consent).toBeUndefined();
    await h.client.act({ kind: "click", x: 1, y: 2, leaseId: "drive_direct_00000001" });
    await h.client.listWindows();
    await h.client.inspect({ bundleId: "com.apple.Safari", leaseId: "drive_direct_00000001" });
    await h.client.screenshot({ bundleId: "com.apple.Safari", outputPath: join(dir, "old.png") });
    await h.client.focus({ bundleId: "com.apple.Safari", launch: true });
    await h.client.driveNote({ line: "n", leaseId: "drive_direct_00000001" });
    await h.client.driveRelease({ leaseId: "drive_direct_00000001" });
    expect((await h.client.driveStatus()).connected).toBe(true);
    expect(h.sent()).toEqual([]);
    const begunDirect = h.direct.find((call) => call.method === "drive.begin")!;
    // The older path never sends a scope: a scoped lease's secret would have nowhere safe to live.
    expect(Object.keys(begunDirect.params).sort()).toEqual(["agent", "mode", "showSupervisionLabel", "task"]);
    expect(h.direct.map((call) => call.method)).toEqual(expect.arrayContaining(["drive.begin", "drive.touch", "drive.release", "drive.status"]));
    expect(h.spawned.map((args) => args[0])).toEqual(["click-point", "window-order", "inspect-app-ui", "screenshot-app-window", "launch-app"]);
  }
});

test("under a runtime lease a method the agent does not serve is refused, not run on the older path", async () => {
  const h = harness({
    capabilities: { status: 200, body: { reachable: true, leased: true, methods: ["drive.begin", "pointer.click"] } },
    routes: { "/drive/begin": begun("active") },
    agentLeases: [{ leaseId: LEASE, status: "driving", mode: "attention" }],
  });
  await h.client.driveBegin({ task: "t", targets: ["com.apple.Safari"], tiers: ["act"] });
  expect(await h.client.act({ kind: "click", x: 1, y: 2 })).toMatchObject({ ok: true });
  const scroll = await h.client.act({ kind: "scroll", x: 1, y: 2, deltaY: 5, leaseId: LEASE });
  const inspect = await h.client.inspect({ bundleId: "com.apple.Safari" });
  for (const receipt of [scroll, inspect]) {
    expect(receipt).toMatchObject({ ok: false, leaseId: LEASE, data: { code: "host_agent_unsupported" } });
    expect(receipt.error).toContain("Nothing was run");
  }
  expect(h.sent().map((entry) => entry.path)).toEqual(["/drive/begin", "/click"]);
  expect(h.spawned).toEqual([]);
});

test("a begin without targets stays on the older path, and so do calls with no lease in play", async () => {
  const h = harness({ agentLeases: [{ leaseId: "drive_direct_00000001", status: "driving", mode: "attention" }] });
  const begin = await h.client.driveBegin({ task: "t" });
  expect(begin.leaseId).toBe("drive_direct_00000001");
  expect((begin.data as { note?: string }).note).toBeUndefined();
  // No runtime lease known to this client: the runtime is not asked to act, and captures keep the older path.
  await h.client.act({ kind: "click", x: 1, y: 2 });
  await h.client.inspect({ bundleId: "com.apple.Safari" });
  await h.client.listWindows({ bundleId: "com.apple.Safari", raise: true });
  await h.client.screenshot({ region: { x: 0, y: 0, width: 5, height: 5 } });
  await h.client.screenshot({});
  expect(h.sent()).toEqual([]);
  expect(h.direct[0]).toMatchObject({ method: "drive.begin" });
  expect(h.spawned.map((args) => args[0])).toEqual(["click-point", "inspect-app-ui", "list-app-windows", "screenshot-region", "screenshot-screen"]);
});

test("under a runtime lease a call that lacks what the leased method needs is refused and says what to pass", async () => {
  for (const named of [false, true]) {
    const h = harness({ routes: { "/drive/begin": begun("active") }, agentLeases: [{ leaseId: "drive_direct_00000001", status: "driving", mode: "attention", pointerControl: true }] });
    await h.client.driveBegin({ task: "t", targets: ["com.apple.Safari"], tiers: ["read", "act"], screen: "live" });
    const lease = named ? { leaseId: LEASE } : {};
    const calls: Array<[string, string, () => Promise<{ ok: boolean; error?: string; data?: unknown }>]> = [
      ["type with no target", "bundleId", () => h.client.act({ kind: "type", text: "hello", ...lease })],
      ["key with no target", "bundleId", () => h.client.act({ kind: "key", key: "return", ...lease })],
      ["click with no point", "x and y", () => h.client.act({ kind: "click", ...lease })],
      ["scroll with no point", "x and y", () => h.client.act({ kind: "scroll", deltaY: 5, ...lease })],
      ["drag with no end", "toX and toY", () => h.client.act({ kind: "drag", x: 1, y: 2, ...lease })],
      ["press with no target", "bundleId", () => h.client.act({ kind: "ax_press", title: "OK", ...lease })],
      ["focus with a title", "Leave title out", () => h.client.focus({ bundleId: "com.apple.Safari", title: "Inbox", ...lease })],
      ["windows with raise", "without raise", () => h.client.listWindows({ bundleId: "com.apple.Safari", raise: true, ...lease })],
      ["region screenshot", "bundleId, app or pid", () => h.client.screenshot({ region: { x: 0, y: 0, width: 5, height: 5 }, ...lease })],
      ["whole-screen screenshot", "bundleId, app or pid", () => h.client.screenshot({ ...lease })],
    ];
    for (const [name, says, run] of calls) {
      const receipt = await run();
      expect(receipt.ok, name).toBe(false);
      expect(receipt.error, name).toContain(says);
      expect(receipt.error, name).toContain("Nothing was run");
      expect(receipt.data, name).toMatchObject({ code: "invalid_params", via: "runtime" });
    }
    // Only the begin reached the runtime; the binary never ran and the agent was not asked directly.
    expect(h.sent().map((entry) => entry.path)).toEqual(["/drive/begin"]);
    expect(h.spawned).toEqual([]);
    expect(h.direct).toEqual([]);
    // Reading an image file the caller names touches no app: it is not a leased call.
    await h.client.act({ kind: "ocr", imagePath: "/tmp/x.png", ...lease });
    expect(h.spawned.map((args) => args[0])).toEqual(["ocr-screenshot"]);
  }
});

for (const [pressed, code, detail] of [
  ["Stop", "lease_stopped", "The operator stopped this run."],
  ["No", "lease_refused", "The operator did not allow this run."],
  ["nothing, and the lease ran out", "lease_ended", "The lease ended."],
  ["nothing, and the agent no longer knows the lease", "lease_unknown", "No such lease on this connection."],
] as const) {
  test(`the operator pressed ${pressed}: every retry gets that answer again, and none takes the older path`, async () => {
    const over: Route = () => ({ status: code === "lease_refused" ? 403 : 410, body: { error: code, detail } });
    // Another agent holds an approved attention lease of the older kind. It must not carry this agent's retry.
    const h = harness({
      routes: { "/drive/begin": begun("active"), "/click": over },
      agentLeases: [{ leaseId: "drive_direct_00000001", status: "driving", mode: "attention", pointerControl: true }],
    });
    await h.client.driveBegin({ task: "t", targets: ["com.apple.Safari"], tiers: ["read", "act"], screen: "live" });
    const first = await h.client.act({ kind: "click", x: 1, y: 2 });
    expect(first).toMatchObject({ ok: false, leaseId: LEASE, data: { code } });

    const retries: Array<[string, () => Promise<{ ok: boolean; error?: string; data?: unknown }>]> = [
      ["click, same lease id", () => h.client.act({ kind: "click", x: 1, y: 2, leaseId: LEASE })],
      ["click, no lease id", () => h.client.act({ kind: "click", x: 1, y: 2 })],
      ["type, no lease id", () => h.client.act({ kind: "type", text: "x", target: { bundleId: "com.apple.Safari" } })],
      ["key with no target", () => h.client.act({ kind: "key", key: "return" })],
      ["inspect", () => h.client.inspect({ bundleId: "com.apple.Safari" })],
      ["screenshot of the app", () => h.client.screenshot({ bundleId: "com.apple.Safari", leaseId: LEASE })],
      ["screenshot of the screen", () => h.client.screenshot({})],
      ["windows", () => h.client.listWindows({ bundleId: "com.apple.Safari" })],
      ["focus", () => h.client.focus({ bundleId: "com.apple.Safari" })],
      ["launch", () => h.client.focus({ bundleId: "com.apple.Safari", launch: true })],
      ["a passed token does not revive it", () => h.client.act({ kind: "click", x: 1, y: 2, leaseId: LEASE, driveToken: TOKEN })],
    ];
    for (const [name, run] of retries) {
      const receipt = await run();
      expect(receipt.ok, name).toBe(false);
      expect(receipt.error, name).toContain(detail);
      expect(receipt.error, name).toContain("nothing runs in its place");
      expect(receipt.data, name).toMatchObject({ code, ended: true });
    }
    // One click reached the runtime. Nothing was spawned, and the agent was not asked directly.
    expect(h.sent().map((entry) => entry.path)).toEqual(["/drive/begin", "/click"]);
    expect(h.spawned).toEqual([]);
    expect(h.direct).toEqual([]);

  });
}

test("after a stop, a new begin is the way on, and the stopped lease id still gets its answer", async () => {
  let n = 0;
  const leases = [LEASE, "drive_20261130_ffff0000"];
  let stopped = true;
  const h = harness({
    routes: {
      "/drive/begin": (body) => ({ status: 200, body: { leaseId: leases[n++], driveToken: `${TOKEN.slice(0, 42)}${n}`, consent: "active", targets: body.targets } }),
      "/click": (body) => stopped && body.leaseId === LEASE ? { status: 410, body: { error: "lease_stopped", detail: "The operator stopped this run." } } : { status: 200, body: { status: "ok" } },
    },
  });
  await h.client.driveBegin({ task: "t", targets: ["com.apple.Safari"], tiers: ["act"] });
  await h.client.act({ kind: "click", x: 1, y: 2 });
  expect(await h.client.act({ kind: "click", x: 1, y: 2 })).toMatchObject({ ok: false, data: { code: "lease_stopped", ended: true } });
  expect(await h.client.driveBegin({ task: "t", targets: ["com.apple.Safari"], tiers: ["act"] })).toMatchObject({ ok: true, leaseId: leases[1] });
  expect(await h.client.act({ kind: "click", x: 3, y: 4 })).toMatchObject({ ok: true, leaseId: leases[1] });
  expect(await h.client.act({ kind: "click", x: 1, y: 2, leaseId: LEASE })).toMatchObject({ ok: false, data: { code: "lease_stopped", ended: true } });
  expect(h.sent().filter((entry) => entry.path === "/click")).toHaveLength(2);
  expect(h.spawned).toEqual([]);
});

test("a second process cannot ride another agent's active scoped lease, on either path", async () => {
  // The first agent's lease: scoped, accepted, driving, held by the runtime. This process began nothing.
  const scoped = { leaseId: LEASE, status: "driving", mode: "attention", pointerControl: true, consent: "active", targets: ["com.apple.Safari"], tiers: ["read", "act"], screen: "live" };
  for (const agentView of [scoped, { ...scoped, targets: "com.apple.Safari" }, { ...scoped, targets: undefined }, { ...scoped, consent: undefined }]) {
    const h = harness({ runtimeLeases: [{ ...scoped, held: true }], agentLeases: [agentView] });
    // No lease id: the older path's gate looks for an approved lease, and must not take this one.
    for (const act of [
      () => h.client.act({ kind: "click", x: 1, y: 2 }),
      () => h.client.act({ kind: "type", text: "x", target: { bundleId: "com.apple.Safari" } }),
      () => h.client.act({ kind: "key", key: "return", target: { bundleId: "com.apple.Safari" } }),
    ]) {
      const receipt = await act();
      expect(receipt.ok).toBe(false);
      expect(receipt.error).toContain("blocked");
    }
    // Naming the lease id does not help: the runtime holds it and this process has no token.
    expect(await h.client.act({ kind: "click", x: 1, y: 2, leaseId: LEASE })).toMatchObject({ ok: false, data: { code: "drive_token_required" } });
    expect(h.sent()).toEqual([]);
    expect(h.spawned).toEqual([]);
    expect(h.direct.every((call) => call.method === "drive.status")).toBe(true);
  }
});

test("a lease id this process never began is used on the older path only if it is an active lease of the older kind", async () => {
  const refusedFor = async (runtimeLeases: unknown[] | null) => {
    const h = harness({
      ...(runtimeLeases ? { runtimeLeases } : { routes: { "/drive/status": () => null } }),
      agentLeases: [{ leaseId: LEASE, status: "driving", mode: "attention", pointerControl: true }],
    });
    const receipts = [
      await h.client.act({ kind: "click", x: 1, y: 2, leaseId: LEASE }),
      await h.client.inspect({ bundleId: "com.apple.Safari", leaseId: LEASE }),
      await h.client.screenshot({ leaseId: LEASE }),
      await h.client.driveNote({ line: "n", leaseId: LEASE }),
      await h.client.driveRelease({ leaseId: LEASE }),
    ];
    expect(h.sent()).toEqual([]);
    expect(h.spawned).toEqual([]);
    expect(h.direct).toEqual([]);
    for (const receipt of receipts) expect(receipt.ok).toBe(false);
    return (receipts[0]!.data as { code?: string }).code;
  };
  expect(await refusedFor([])).toBe("lease_not_usable"); // not listed
  expect(await refusedFor([{ leaseId: LEASE, status: "released", held: false }])).toBe("lease_not_usable");
  expect(await refusedFor([{ leaseId: LEASE, status: "pending", held: false }])).toBe("lease_not_usable");
  expect(await refusedFor([{ leaseId: LEASE, status: "driving", held: false, targets: ["com.apple.Safari"] }])).toBe("lease_not_usable");
  expect(await refusedFor([{ leaseId: LEASE, status: "driving", held: false, consent: "active" }])).toBe("lease_not_usable");
  expect(await refusedFor(null)).toBe("lease_unverified"); // the runtime did not say
});

test("a lease whose token no longer matches says begin again, and stays over", async () => {
  const mismatch: Route = () => ({ status: 403, body: { error: "drive_token_mismatch", detail: "The drive token does not match a lease the runtime holds. If the runtime restarted or the lease ended, begin again." } });
  const mine = harness({ routes: { "/drive/begin": begun("active"), "/click": mismatch } });
  await mine.client.driveBegin({ task: "t", targets: ["com.apple.Safari"], tiers: ["act"] });
  const lost = await mine.client.act({ kind: "click", x: 1, y: 2 });
  expect(lost).toMatchObject({ ok: false, leaseId: LEASE, data: { code: "drive_token_mismatch", status: 403 } });
  expect(lost.error).toContain("begin again");
  expect(mine.spawned).toEqual([]);
  // The next act is not sent under it, and is not run another way either.
  expect(await mine.client.act({ kind: "click", x: 1, y: 2 })).toMatchObject({ ok: false, data: { code: "drive_token_mismatch", ended: true } });
  expect(mine.sent().filter((entry) => entry.path === "/click")).toHaveLength(1);
  expect(mine.spawned).toEqual([]);
});

test("another client without the token cannot use a runtime lease, and is told what to pass", async () => {
  // This client did not begin the lease. The runtime holds it for someone else.
  const other = harness({ runtimeLeases: [{ leaseId: LEASE, status: "driving", held: true }], agentLeases: [{ leaseId: LEASE, status: "driving", mode: "attention" }] });
  const calls: Array<[string, () => Promise<{ ok: boolean; error?: string; data?: unknown }>]> = [
    ["click", () => other.client.act({ kind: "click", x: 1, y: 2, leaseId: LEASE })],
    ["key", () => other.client.act({ kind: "key", key: "return", target: { pid: 5 }, leaseId: LEASE })],
    ["inspect", () => other.client.inspect({ bundleId: "com.apple.Safari", leaseId: LEASE })],
    ["screenshot", () => other.client.screenshot({ bundleId: "com.apple.Safari", leaseId: LEASE })],
    ["note", () => other.client.driveNote({ line: "n", leaseId: LEASE })],
    ["release", () => other.client.driveRelease({ leaseId: LEASE })],
  ];
  for (const [name, run] of calls) {
    const receipt = await run();
    expect(receipt.ok, name).toBe(false);
    expect(receipt.error, name).toContain("--drive-token <token>");
    expect(receipt.error, name).toContain("SCOUT_DRIVE_TOKEN");
    expect(receipt.data, name).toMatchObject({ code: "drive_token_required" });
  }
  // Nothing was sent under the lease, nothing was spawned in its place, and the agent was not asked directly.
  expect(other.sent()).toEqual([]);
  expect(other.spawned).toEqual([]);
  expect(other.direct).toEqual([]);

  // With the token (the CLI's --drive-token), the same client can use it.
  await other.client.act({ kind: "click", x: 1, y: 2, leaseId: LEASE, driveToken: TOKEN });
  expect(other.sent()).toEqual([{ method: "POST", path: "/click", body: { x: 1, y: 2, leaseId: LEASE, driveToken: TOKEN } }]);
});

test("a lease the runtime does not hold was begun on the older path, and stays there", async () => {
  const theirs = harness({ runtimeLeases: [{ leaseId: "drive_direct_00000001", status: "driving", held: false }], agentLeases: [{ leaseId: "drive_direct_00000001", status: "driving", mode: "attention" }] });
  await theirs.client.act({ kind: "click", x: 1, y: 2, leaseId: "drive_direct_00000001" });
  expect(theirs.spawned.map((args) => args[0])).toEqual(["click-point"]);
  expect(await theirs.client.driveNote({ line: "n", leaseId: "drive_direct_00000001" })).toMatchObject({ ok: true });
  expect(await theirs.client.driveRelease({ leaseId: "drive_direct_00000001", outcome: "done" })).toMatchObject({ ok: true });
  expect(theirs.direct.map((call) => call.method)).toEqual(expect.arrayContaining(["drive.touch", "drive.release"]));
  expect(theirs.sent()).toEqual([]);
});

test("a runtime that stops answering mid-run is an unknown outcome, never a second attempt elsewhere", async () => {
  const h = harness({ routes: { "/drive/begin": begun("active"), "/click": () => null } });
  await h.client.driveBegin({ task: "t", targets: ["com.apple.Safari"], tiers: ["act"] });
  const receipt = await h.client.act({ kind: "click", x: 1, y: 2 });
  expect(receipt.ok).toBe(false);
  expect(receipt.error).toContain("unknown");
  expect(h.spawned).toEqual([]);
});

test("a screenshot through the runtime lands at the path the caller asked for by a local copy", async () => {
  const made = join(dir, "runtime-made.png"), wanted = join(dir, "wanted.png");
  writeFileSync(made, "png-bytes");
  const h = harness({ routes: { "/screenshot": () => ({ status: 200, body: { status: "screenshot", outputPath: made } }) } });
  // No lease, no runtime call: a capture needs a lease, and the agent is never asked without one.
  await h.client.screenshot({ bundleId: "com.apple.Safari" });
  expect(h.sent()).toEqual([]);
  expect(h.spawned.map((args) => args[0])).toEqual(["screenshot-app-window"]);
  const receipt = await h.client.screenshot({ bundleId: "com.apple.Safari", windowId: 7, outputPath: wanted, leaseId: LEASE, driveToken: TOKEN });
  expect(receipt).toMatchObject({ ok: true, outputPath: wanted });
  expect(readFileSync(wanted, "utf8")).toBe("png-bytes");
  // The caller's path never reaches the runtime.
  expect(h.sent()).toEqual([{ method: "POST", path: "/screenshot", body: { bundleId: "com.apple.Safari", windowId: 7, leaseId: LEASE, driveToken: TOKEN } }]);
});

test("release and note through the runtime end with the lease forgotten or a plain refusal", async () => {
  const h = harness({ routes: { "/drive/begin": begun("pending"), "/drive/touch": () => ({ status: 200, body: { leaseId: LEASE, status: "idle", line: "n" } }) } });
  await h.client.driveBegin({ task: "t", targets: ["com.apple.Safari"] });
  const note = await h.client.driveNote({ line: "n" });
  expect(note).toMatchObject({ ok: false, leaseId: LEASE });
  expect(note.error).toContain("waiting for the operator");
  expect(await h.client.driveRelease({ leaseId: LEASE, outcome: "done", summary: "finished" })).toMatchObject({ ok: true, leaseId: LEASE });
  expect(h.sent().at(-1)).toEqual({ method: "POST", path: "/drive/release", body: { outcome: "done", summary: "finished", leaseId: LEASE, driveToken: TOKEN } });
  // Released by its own caller: the id is over, and with no lease in play a capture may take the older path.
  expect(await h.client.act({ kind: "click", x: 1, y: 2, leaseId: LEASE })).toMatchObject({ ok: false, data: { code: "lease_released", ended: true } });
  expect(h.sent().filter((entry) => entry.path === "/click")).toEqual([]);
  expect(h.spawned).toEqual([]);
  await h.client.screenshot({ bundleId: "com.apple.Safari" });
  expect(h.spawned.map((args) => args[0])).toEqual(["screenshot-app-window"]);
});

test("with the agent, the binary or the agent port chosen by the caller and no runtime request, the runtime is never asked", async () => {
  const direct: string[] = [];
  const client = createScoutComputerClient({
    binaryPath, agentLayerRoot: join(dir, "layer"),
    agentRpcImpl: async (method) => { direct.push(method); return { ok: true, result: { status: "driving", lease: JSON.stringify({ leaseId: "drive_direct_00000001" }) } }; },
  });
  expect(await client.driveBegin({ task: "t", targets: ["com.apple.Safari"] })).toMatchObject({ ok: true, leaseId: "drive_direct_00000001" });
  expect(direct).toEqual(["drive.begin"]);
});

const withScreen = { status: 200, body: { reachable: true, leased: true, methods: [...LEASED, ...SCREEN] } };

test("under a runtime lease each agent screen tool goes to its screen route with the lease and token", async () => {
  const shot = join(dir, "agent-own", "snap.png");
  mkdirSync(join(dir, "agent-own"), { recursive: true });
  writeFileSync(shot, "png");
  const h = harness({
    capabilities: withScreen,
    routes: {
      "/drive/begin": begun("active"),
      "/screen/open": () => ({ status: 200, body: { status: "open", screenId: "screen-1", displayId: "42", leaseId: LEASE } }),
      "/screen/status": () => ({ status: 200, body: { status: "open", screenId: "screen-1", leaseId: LEASE } }),
      "/screen/snapshot": () => ({ status: 200, body: { status: "ok", screenId: "screen-1", path: shot, leaseId: LEASE } }),
    },
  });
  await h.client.driveBegin({ task: "t", targets: ["agent-screen"], tiers: ["read", "act"] });
  // Nothing opened yet in this process: status says so without a call, the others say what to do.
  expect(await h.client.layerStatus()).toMatchObject({ active: false });
  for (const early of [await h.client.layerPip(), await h.client.layerClose()]) {
    expect(early).toMatchObject({ ok: false, data: { code: "invalid_params" } });
    expect(early.error).toContain("layer open");
  }
  expect(h.sent().map((entry) => entry.path)).toEqual(["/drive/begin"]);

  expect(await h.client.layerOpen({ width: 1440, height: 900, pip: false, apps: ["com.apple.mail"], bundleId: "com.apple.Safari" })).toMatchObject({ ok: true, leaseId: LEASE, data: { screenId: "screen-1" } });
  expect(await h.client.layerPlace({ apps: [" com.apple.Notes "] })).toMatchObject({ ok: true, leaseId: LEASE });
  expect(await h.client.layerStatus()).toMatchObject({ active: true, handoff: { screenId: "screen-1", via: "runtime" } });
  const wanted = join(dir, "wanted-snap.png");
  const snap = await h.client.layerSnapshot({ windowId: 7, full: true, out: wanted });
  expect(snap).toMatchObject({ ok: true, outputPath: wanted });
  expect(readFileSync(wanted, "utf8")).toBe("png");
  expect(await h.client.layerPip({ leaseId: LEASE })).toMatchObject({ ok: true });
  expect(await h.client.layerClose()).toMatchObject({ ok: true });
  const lease = { leaseId: LEASE, driveToken: TOKEN };
  expect(h.sent().slice(1)).toEqual([
    { method: "POST", path: "/screen/open", body: { width: 1440, height: 900, pip: false, apps: ["com.apple.mail", "com.apple.Safari"], ...lease } },
    { method: "POST", path: "/screen/place", body: { apps: ["com.apple.Notes"], screenId: "screen-1", ...lease } },
    { method: "POST", path: "/screen/status", body: { screenId: "screen-1", ...lease } },
    { method: "POST", path: "/screen/snapshot", body: { screenId: "screen-1", windowId: 7, full: true, ...lease } },
    { method: "POST", path: "/screen/pip", body: { screenId: "screen-1", ...lease } },
    { method: "POST", path: "/screen/close", body: { screenId: "screen-1", ...lease } },
  ]);
  // Closed: the screen is forgotten here.
  expect(await h.client.layerPip()).toMatchObject({ ok: false, data: { code: "invalid_params" } });
  // The binary never ran and the agent was not asked directly; no receipt carries the token.
  expect(h.spawned).toEqual([]);
  expect(h.direct).toEqual([]);
  expect(JSON.stringify(snap)).not.toContain(TOKEN);
});

test("under a runtime lease an agent screen call the host cannot carry is refused and says what to pass", async () => {
  const h = harness({ capabilities: withScreen, routes: { "/drive/begin": begun("active") } });
  await h.client.driveBegin({ task: "t", targets: ["agent-screen"] });
  const calls: Array<[string, string, () => Promise<{ ok: boolean; error?: string; data?: unknown }>]> = [
    ["open with a pid", "leave pid, windowId and windowTitle out", () => h.client.layerOpen({ pid: 9, leaseId: LEASE })],
    ["open with a window title", "leave pid, windowId and windowTitle out", () => h.client.layerOpen({ bundleId: "com.apple.Safari", windowTitle: "Inbox" })],
    ["open with a window id", "leave pid, windowId and windowTitle out", () => h.client.layerOpen({ windowId: 4 })],
    ["open with five apps", "at most 4 apps", () => h.client.layerOpen({ apps: ["a.a", "b.b", "c.c", "d.d", "e.e"] })],
    ["place with no apps", "1 to 4 bundle ids", () => h.client.layerPlace({ apps: [] })],
    ["place with five apps", "1 to 4 bundle ids", () => h.client.layerPlace({ apps: ["a.a", "b.b", "c.c", "d.d", "e.e"], leaseId: LEASE })],
    ["open with one side", "width and height together", () => h.client.layerOpen({ width: 800 })],
  ];
  for (const [name, says, run] of calls) {
    const receipt = await run();
    expect(receipt.ok, name).toBe(false);
    expect(receipt.error, name).toContain(says);
    expect(receipt.data, name).toMatchObject({ code: "invalid_params", via: "runtime" });
  }
  expect(h.sent().map((entry) => entry.path)).toEqual(["/drive/begin"]);
  expect(h.spawned).toEqual([]);

  // An agent without the screen methods: refused, not run on the older path.
  const old = harness({ routes: { "/drive/begin": begun("active") } });
  await old.client.driveBegin({ task: "t", targets: ["agent-screen"] });
  expect(await old.client.layerOpen({})).toMatchObject({ ok: false, data: { code: "host_agent_unsupported" } });
  expect(await old.client.layerSnapshot({ screenId: "screen-1" })).toMatchObject({ ok: false, data: { code: "host_agent_unsupported" } });
  expect(await old.client.layerPlace({ apps: ["com.apple.Safari"] })).toMatchObject({ ok: false, data: { code: "host_agent_unsupported" } });
  expect(await old.client.layerStatus({ screenId: "screen-1" })).toMatchObject({ active: false, handoff: { code: "host_agent_unsupported" } });
  expect(old.sent().map((entry) => entry.path)).toEqual(["/drive/begin"]);
  expect(old.spawned).toEqual([]);
});

test("agent screen tools: another process needs the token and the screen id; a stopped lease answers its reason; no lease keeps today's path", async () => {
  // Another process's lease, no token here.
  const other = harness({ capabilities: withScreen, runtimeLeases: [{ leaseId: LEASE, status: "driving", held: true, consent: "active", targets: ["agent-screen"] }] });
  for (const receipt of [await other.client.layerOpen({ leaseId: LEASE }), await other.client.layerPlace({ apps: ["com.apple.Safari"], leaseId: LEASE }), await other.client.layerSnapshot({ leaseId: LEASE }), await other.client.layerPip({ leaseId: LEASE }), await other.client.layerClose({ leaseId: LEASE })]) {
    expect(receipt).toMatchObject({ ok: false, data: { code: "drive_token_required" } });
  }
  expect(await other.client.layerStatus({ leaseId: LEASE })).toMatchObject({ active: false, handoff: { code: "drive_token_required" } });
  expect(other.sent()).toEqual([]);
  // With the token (the CLI): pip, status and close need the screen id, since this process opened nothing. A snapshot and a place do not.
  expect((await other.client.layerPip({ leaseId: LEASE, driveToken: TOKEN })).error).toContain("screenId");
  expect(await other.client.layerSnapshot({ leaseId: LEASE, driveToken: TOKEN })).toMatchObject({ ok: true });
  expect(await other.client.layerPlace({ apps: ["com.apple.Safari"], leaseId: LEASE })).toMatchObject({ ok: true });
  expect(await other.client.layerPip({ leaseId: LEASE, screenId: "screen-1" })).toMatchObject({ ok: true });
  expect(other.sent()).toEqual([
    { method: "POST", path: "/screen/snapshot", body: { leaseId: LEASE, driveToken: TOKEN } },
    { method: "POST", path: "/screen/place", body: { apps: ["com.apple.Safari"], leaseId: LEASE, driveToken: TOKEN } },
    { method: "POST", path: "/screen/pip", body: { screenId: "screen-1", leaseId: LEASE, driveToken: TOKEN } },
  ]);
  expect(other.spawned).toEqual([]);

  // Stopped by the operator.
  const stopped = harness({
    capabilities: withScreen,
    routes: { "/drive/begin": begun("active"), "/screen/open": () => ({ status: 410, body: { error: "lease_stopped", detail: "The operator stopped this run." } }) },
  });
  await stopped.client.driveBegin({ task: "t", targets: ["agent-screen"] });
  await stopped.client.layerOpen({});
  for (const receipt of [await stopped.client.layerOpen({}), await stopped.client.layerPlace({ apps: ["com.apple.Safari"] }), await stopped.client.layerSnapshot(), await stopped.client.layerPip(), await stopped.client.layerClose({ leaseId: LEASE })]) {
    expect(receipt).toMatchObject({ ok: false, data: { code: "lease_stopped", ended: true } });
  }
  expect(await stopped.client.layerStatus()).toMatchObject({ active: false, handoff: { code: "lease_stopped" } });
  expect(stopped.sent().map((entry) => entry.path)).toEqual(["/drive/begin", "/screen/open"]);
  expect(stopped.spawned).toEqual([]);

  // No runtime lease in play: today's path, and the runtime is not asked.
  const plain = harness({ capabilities: withScreen });
  expect(await plain.client.layerStatus()).toMatchObject({ active: false });
  expect(await plain.client.layerSnapshot()).toMatchObject({ ok: false, error: "No agent layer is up." });
  expect(await plain.client.layerPip()).toMatchObject({ ok: false, error: "No agent layer is up." });
  expect(await plain.client.layerClose()).toMatchObject({ ok: true });
  const place = await plain.client.layerPlace({ apps: ["com.apple.Safari"] });
  expect(place.ok).toBe(false);
  expect(place.error).toContain("only under a scoped lease");
  expect(plain.sent()).toEqual([]);
});

const withSharing = { status: 200, body: { reachable: true, leased: true, methods: [...LEASED, ...SCREEN, "screen.share"] } };
const JOINED = "screen-9";

test("layer open takes a sharing level and layer share changes it, both through the runtime with the lease and token", async () => {
  const members = [{ name: "tester", role: "opener" }];
  const h = harness({
    capabilities: withSharing,
    routes: {
      "/drive/begin": begun("active"),
      "/screen/open": (body) => ({ status: 200, body: { status: "open", screenId: "screen-1", sharing: body.sharing ?? "private", members, leaseId: LEASE } }),
      "/screen/share": (body) => ({ status: 200, body: { status: "shared", screenId: "screen-1", sharing: body.sharing, members, leaseId: LEASE } }),
    },
  });
  await h.client.driveBegin({ task: "t", targets: ["agent-screen"], tiers: ["read", "act"] });
  expect(await h.client.layerOpen({ sharing: "watch" })).toMatchObject({ ok: true, leaseId: LEASE, data: { screenId: "screen-1", sharing: "watch", members } });
  expect(await h.client.layerShare({ sharing: "act" })).toMatchObject({ ok: true, action: "layer_share", leaseId: LEASE, data: { status: "shared", sharing: "act", members } });
  expect(await h.client.layerShare({ sharing: "private", screenId: " screen-7 ", leaseId: LEASE })).toMatchObject({ ok: true, data: { sharing: "private" } });
  const lease = { leaseId: LEASE, driveToken: TOKEN };
  expect(h.sent().slice(1)).toEqual([
    { method: "POST", path: "/screen/open", body: { sharing: "watch", ...lease } },
    { method: "POST", path: "/screen/share", body: { sharing: "act", screenId: "screen-1", ...lease } },
    { method: "POST", path: "/screen/share", body: { sharing: "private", screenId: "screen-7", ...lease } },
  ]);
  // A level outside the three words is refused here, before the runtime is asked.
  const before = h.sent().length;
  for (const receipt of [await h.client.layerShare({ sharing: "everyone" as never }), await h.client.layerShare({} as never), await h.client.layerOpen({ sharing: "public" as never })]) {
    expect(receipt).toMatchObject({ ok: false, leaseId: LEASE, data: { code: "invalid_params", via: "runtime" } });
    expect(receipt.error).toContain("private, watch or act");
  }
  expect(h.sent()).toHaveLength(before);
  expect(h.spawned).toEqual([]);
  expect(h.direct).toEqual([]);
});

test("a join at drive begin goes through the runtime, and the joined screen is remembered for the lease once the join is active", async () => {
  const h = harness({
    capabilities: withSharing,
    routes: { "/drive/begin": (body) => ({ ...begun("active")(body)!, body: { ...(begun("active")(body)!.body as object), screenId: JOINED, joinRole: body.joinRole } }) },
  });
  const receipt = await h.client.driveBegin({ task: "Watch", agent: "second", targets: ["agent-screen"], tiers: ["read"], joinScreen: ` ${JOINED} `, joinRole: "watch" });
  expect(receipt).toMatchObject({ ok: true, leaseId: LEASE, data: { consent: "active", screenId: JOINED, joinRole: "watch" } });
  expect(JSON.stringify(receipt)).not.toContain(TOKEN);
  expect(h.sent()[0]).toEqual({ method: "POST", path: "/drive/begin", body: { task: "Watch", agent: "second", targets: ["agent-screen"], tiers: ["read"], screen: "agent", joinScreen: JOINED, joinRole: "watch" } });
  // The layer tools use the joined screen without being told its id, as they do for a screen opened here.
  expect(await h.client.layerStatus()).toMatchObject({ active: true, handoff: { via: "runtime" } });
  expect(await h.client.layerSnapshot()).toMatchObject({ ok: true });
  expect(await h.client.layerPip()).toMatchObject({ ok: true });
  const lease = { leaseId: LEASE, driveToken: TOKEN };
  expect(h.sent().slice(1)).toEqual([
    { method: "POST", path: "/screen/status", body: { screenId: JOINED, ...lease } },
    { method: "POST", path: "/screen/snapshot", body: { screenId: JOINED, ...lease } },
    { method: "POST", path: "/screen/pip", body: { screenId: JOINED, ...lease } },
  ]);
  // What the host refuses a member, it refuses: the answer is passed on and nothing else is tried.
  const refusing = harness({
    capabilities: withSharing,
    routes: {
      "/drive/begin": (body) => ({ status: 200, body: { ...(begun("active")(body)!.body as object), screenId: JOINED, joinRole: "watch" } }),
      "/screen/close": () => ({ status: 403, body: { error: "not_opener", detail: "Only the lease that opened the screen may close it." } }),
      "/screen/share": () => ({ status: 403, body: { error: "not_opener", detail: "Only the lease that opened the screen may share it." } }),
    },
  });
  await refusing.client.driveBegin({ task: "Watch", targets: ["agent-screen"], joinScreen: JOINED, joinRole: "watch" });
  for (const refused of [await refusing.client.layerClose(), await refusing.client.layerShare({ sharing: "act" })]) {
    expect(refused).toMatchObject({ ok: false, leaseId: LEASE, data: { code: "not_opener", status: 403, via: "runtime" } });
  }
  // Still a member: the refusal did not make this process forget the screen.
  expect(await refusing.client.layerPip()).toMatchObject({ ok: true });
  expect([...h.spawned, ...refusing.spawned]).toEqual([]);
  expect([...h.direct, ...refusing.direct]).toEqual([]);
});

test("a pending join remembers no screen until drive status shows the join active", async () => {
  let accepted = false;
  const h = harness({
    capabilities: withSharing,
    routes: {
      // Even if a pending answer named a screen, it is not used until the join is active.
      "/drive/begin": (body) => ({ status: 200, body: { ...(begun("pending")(body)!.body as object), screenId: JOINED, joinRole: "act" } }),
      "/drive/status": () => ({ status: 200, body: { connected: true, state: "driving", leases: [
        { leaseId: "drive_other_00000001", status: "driving", held: false, screenId: "screen-other", joinRole: "watch" },
        accepted ? { leaseId: LEASE, status: "driving", consent: "active", held: true, screenId: JOINED, joinRole: "act" } : { leaseId: LEASE, status: "pending", consent: "pending", held: true },
      ] } }),
    },
  });
  const receipt = await h.client.driveBegin({ task: "Help", targets: ["agent-screen", "com.apple.Safari"], tiers: ["read", "act"], joinScreen: JOINED, joinRole: "act" });
  expect(receipt).toMatchObject({ ok: true, data: { consent: "pending", next: DRIVE_CONSENT_PENDING_NEXT } });
  // Still pending: a call that needs the screen id asks drive status, finds no join, and is refused here.
  const early = await h.client.layerPip();
  expect(early).toMatchObject({ ok: false, data: { code: "invalid_params" } });
  expect(h.sent().map((entry) => entry.path)).toEqual(["/drive/begin"]);
  // The operator accepts. Drive status shows it, and the screen is remembered from then on.
  accepted = true;
  expect((await h.client.driveStatus()).leases).toHaveLength(2);
  const statusCalls = h.runtime.filter((entry) => entry.path === "/drive/status").length;
  expect(await h.client.layerPip()).toMatchObject({ ok: true });
  expect(await h.client.layerPlace({ apps: ["com.apple.Safari"] })).toMatchObject({ ok: true });
  // Settled: no more status reads are made for it.
  expect(h.runtime.filter((entry) => entry.path === "/drive/status")).toHaveLength(statusCalls);
  const lease = { leaseId: LEASE, driveToken: TOKEN };
  expect(h.sent().slice(1)).toEqual([
    { method: "POST", path: "/screen/pip", body: { screenId: JOINED, ...lease } },
    { method: "POST", path: "/screen/place", body: { apps: ["com.apple.Safari"], screenId: JOINED, ...lease } },
  ]);

  // Without an explicit drive status, the first call that needs the screen id finds the accepted join itself.
  let later = false;
  const quiet = harness({
    capabilities: withSharing,
    routes: {
      "/drive/begin": begun("pending"),
      "/drive/status": () => ({ status: 200, body: { connected: true, state: "driving", leases: later ? [{ leaseId: LEASE, status: "driving", consent: "active", held: true, screenId: JOINED, joinRole: "watch" }] : [] } }),
    },
  });
  await quiet.client.driveBegin({ task: "Watch", targets: ["agent-screen"], joinScreen: JOINED, joinRole: "watch" });
  later = true;
  expect(await quiet.client.layerStatus()).toMatchObject({ active: true });
  expect(quiet.sent().at(-1)).toEqual({ method: "POST", path: "/screen/status", body: { screenId: JOINED, ...lease } });
});

test("a join that is not whole is refused before anything is asked, and no lease is begun", async () => {
  const h = harness({ capabilities: withSharing, routes: { "/drive/begin": begun("active") } });
  const base = { task: "t", targets: ["agent-screen"], tiers: ["read" as const] };
  for (const receipt of [
    await h.client.driveBegin({ ...base, joinScreen: JOINED }),
    await h.client.driveBegin({ ...base, joinRole: "watch" }),
    await h.client.driveBegin({ ...base, joinScreen: "  ", joinRole: "act" }),
    await h.client.driveBegin({ ...base, joinScreen: JOINED, joinRole: "opener" as never }),
  ]) {
    expect(receipt).toMatchObject({ ok: false, action: "drive_begin", data: { code: "invalid_params" } });
    expect(receipt.error).toContain("together");
    expect(receipt.leaseId).toBeUndefined();
  }
  expect(h.runtime).toEqual([]);
  expect(h.direct).toEqual([]);
  expect(h.spawned).toEqual([]);
});

test("a host that does not serve screen.share: a join, a share and a shared open are refused under the lease, never run another way", async () => {
  const h = harness({ capabilities: withScreen, routes: { "/drive/begin": begun("active") } });
  const join = await h.client.driveBegin({ task: "t", targets: ["agent-screen"], tiers: ["read"], joinScreen: JOINED, joinRole: "watch" });
  expect(join).toMatchObject({ ok: false, action: "drive_begin", data: { code: "host_agent_unsupported" } });
  expect(join.error).toContain("No lease was begun");
  expect(h.sent()).toEqual([]);

  await h.client.driveBegin({ task: "t", targets: ["agent-screen"], tiers: ["read", "act"] });
  for (const receipt of [await h.client.layerShare({ sharing: "watch" }), await h.client.layerOpen({ sharing: "watch" }), await h.client.layerOpen({ sharing: "act", apps: ["com.apple.Safari"] })]) {
    expect(receipt).toMatchObject({ ok: false, leaseId: LEASE, data: { code: "host_agent_unsupported", via: "runtime" } });
    expect(receipt.error).toContain("Nothing was run");
  }
  expect(h.sent().map((entry) => entry.path)).toEqual(["/drive/begin"]);
  // Private is what such a host opens anyway.
  expect(await h.client.layerOpen({ sharing: "private" })).toMatchObject({ ok: true });
  expect(h.sent().at(-1)).toEqual({ method: "POST", path: "/screen/open", body: { sharing: "private", leaseId: LEASE, driveToken: TOKEN } });
  expect(h.spawned).toEqual([]);
  expect(h.direct).toEqual([]);
});

test("with no runtime lease, sharing, layer share and a join are refused: they need a scoped lease", async () => {
  // A host with shared screens, but nothing begun here: the older path, where there is nothing to share.
  const plain = harness({ capabilities: withSharing });
  const share = await plain.client.layerShare({ sharing: "watch" });
  const open = await plain.client.layerOpen({ sharing: "watch", bundleId: "com.apple.Safari" });
  const privately = await plain.client.layerOpen({ sharing: "private" });
  // A begin with no targets is the older kind of lease; a join is never begun that way.
  const unscoped = await plain.client.driveBegin({ task: "t", joinScreen: JOINED, joinRole: "watch" });
  for (const receipt of [share, open, privately, unscoped]) {
    expect(receipt.ok).toBe(false);
    expect(receipt.error).toContain("only under a scoped lease");
  }
  expect(unscoped).toMatchObject({ action: "drive_begin", data: { code: "scoped_lease_required" } });
  expect(plain.sent()).toEqual([]);
  expect(plain.direct).toEqual([]);
  expect(plain.spawned).toEqual([]);

  // After an older-path begin the same holds: that lease is not a scoped one.
  await plain.client.driveBegin({ task: "t" });
  expect((await plain.client.layerShare({ sharing: "act" })).error).toContain("only under a scoped lease");
  expect((await plain.client.layerOpen({ sharing: "act" })).error).toContain("only under a scoped lease");
  expect(plain.sent()).toEqual([]);
  expect(plain.spawned).toEqual([]);

  // No runtime, or a host with no scoped leases at all: a join is refused the same way, and the agent is not asked directly.
  for (const capabilities of [null, { status: 200, body: { reachable: true, leased: false, methods: ["drive.begin"] } }]) {
    const old = harness({ capabilities });
    const refused = await old.client.driveBegin({ task: "t", targets: ["agent-screen"], joinScreen: JOINED, joinRole: "act" });
    expect(refused).toMatchObject({ ok: false, data: { code: "scoped_lease_required" } });
    expect(old.direct).toEqual([]);
    expect(old.sent()).toEqual([]);
  }
});
