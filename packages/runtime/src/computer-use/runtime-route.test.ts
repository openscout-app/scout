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

test("only the advertised methods go through the runtime; the rest stay on the older path", async () => {
  const h = harness({
    capabilities: { status: 200, body: { reachable: true, leased: true, methods: ["drive.begin", "pointer.click"] } },
    routes: { "/drive/begin": begun("active") },
    agentLeases: [{ leaseId: LEASE, status: "driving", mode: "attention" }],
  });
  await h.client.driveBegin({ task: "t", targets: ["com.apple.Safari"], tiers: ["act"] });
  await h.client.act({ kind: "click", x: 1, y: 2 });
  await h.client.act({ kind: "scroll", x: 1, y: 2, deltaY: 5, leaseId: LEASE });
  await h.client.inspect({ bundleId: "com.apple.Safari" });
  expect(h.sent().map((entry) => entry.path)).toEqual(["/drive/begin", "/click"]);
  expect(h.spawned.map((args) => args[0])).toEqual(["scroll", "inspect-app-ui"]);
});

test("a begin without targets, and calls that lack what the leased method needs, stay on the older path", async () => {
  const h = harness({ agentLeases: [{ leaseId: "drive_direct_00000001", status: "driving", mode: "attention" }] });
  const begin = await h.client.driveBegin({ task: "t" });
  expect(begin.leaseId).toBe("drive_direct_00000001");
  expect((begin.data as { note?: string }).note).toBeUndefined();
  // No lease id known to this client: the runtime is not asked to act.
  await h.client.act({ kind: "click", x: 1, y: 2 });
  await h.client.inspect({ bundleId: "com.apple.Safari" });
  await h.client.act({ kind: "ocr", imagePath: "/tmp/x.png", leaseId: LEASE });
  await h.client.listWindows({ bundleId: "com.apple.Safari", raise: true, leaseId: LEASE });
  await h.client.screenshot({ region: { x: 0, y: 0, width: 5, height: 5 }, leaseId: LEASE });
  expect(h.sent()).toEqual([]);
  expect(h.direct[0]).toMatchObject({ method: "drive.begin" });
});

test("a lease whose token no longer matches says begin again, and is forgotten", async () => {
  const mismatch: Route = () => ({ status: 403, body: { error: "drive_token_mismatch", detail: "The drive token does not match a lease the runtime holds. If the runtime restarted or the lease ended, begin again." } });
  const mine = harness({ routes: { "/drive/begin": begun("active"), "/click": mismatch } });
  await mine.client.driveBegin({ task: "t", targets: ["com.apple.Safari"], tiers: ["act"] });
  const lost = await mine.client.act({ kind: "click", x: 1, y: 2 });
  expect(lost).toMatchObject({ ok: false, leaseId: LEASE, data: { code: "drive_token_mismatch", status: 403 } });
  expect(lost.error).toContain("begin again");
  expect(mine.spawned).toEqual([]);
  // The ended lease is forgotten, so the next act without a lease id is not sent under it.
  await mine.client.act({ kind: "click", x: 1, y: 2 });
  expect(mine.sent().filter((entry) => entry.path === "/click")).toHaveLength(1);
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
  await h.client.act({ kind: "click", x: 1, y: 2 });
  expect(h.sent().filter((entry) => entry.path === "/click")).toEqual([]);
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
