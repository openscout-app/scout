import { afterEach, beforeEach, expect, test } from "bun:test";
import { EventEmitter } from "node:events";

import {
  applyComputerPolicyChange,
  cloneDefaultComputerPolicy,
  type ComputerPolicy,
} from "@openscout/protocol";

import { createBrokerHttpRouter, type BrokerHttpRouterDeps } from "./broker-http-router.js";
import {
  BROWSER_LEASE_DEFAULTS,
  createHostAgentComputer,
  HOST_AGENT_COMPUTER_LIMITS,
  HOST_AGENT_COMPUTER_ROUTES,
  HOSTS_COMPUTER_RPC_PATH,
  LEASED_COMPUTER_METHODS,
  MESH_COMPUTER_RPC_ALLOWED_ROUTES,
  MESH_COMPUTER_RPC_PATH,
  type BrowserLeaseLifecycleConfig,
} from "./broker-host-agent-computer.js";
import type { HeldAgentReply } from "./computer-use/agent-connection.js";
import { PeerTimeoutError } from "./mesh-peer-client.js";
import { meshRouteMatrixEntries } from "./mesh-route-matrix.js";

const P = "/v1/host-agent/computer";
const SECRET = "s3cr3t-lease-value-9f1c7a";
const LEASE = "drive_20261130_ab12cd34";
const local = { transport: "loopback" };
const ALL_METHODS = [...LEASED_COMPUTER_METHODS, "ping", "drive.begin", "drive.status", "drive.touch", "drive.release", "app.launch", "app.activate", "window.getFrame", "window.setFrame", "capture.screenshotAppWindow"];
const OLD_METHODS = ["ping", "drive.begin", "drive.status", "drive.touch", "drive.release", "app.launch", "capture.screenshotAppWindow", "terminals.list"];

type Answer = HeldAgentReply | ((params: Record<string, string>) => HeldAgentReply);

class Reply extends EventEmitter {
  status = 0; body = ""; writableEnded = false;
  writeHead(status: number) { this.status = status; }
  end(body = "") { this.body += body; this.writableEnded = true; }
}

// Everything the process prints while a test runs, so a test can prove a secret was never logged.
let printed = "";
const originals = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug,
  out: process.stdout.write.bind(process.stdout), err: process.stderr.write.bind(process.stderr) };
beforeEach(() => {
  printed = "";
  const keep = (...args: unknown[]) => { printed += `${args.map((arg) => typeof arg === "string" ? arg : JSON.stringify(arg)).join(" ")}\n`; };
  console.log = keep; console.info = keep; console.warn = keep; console.error = keep; console.debug = keep;
  process.stdout.write = ((chunk: unknown, ...rest: unknown[]) => { printed += String(chunk); return (originals.out as (...a: unknown[]) => boolean)(chunk, ...rest); }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: unknown, ...rest: unknown[]) => { printed += String(chunk); return (originals.err as (...a: unknown[]) => boolean)(chunk, ...rest); }) as typeof process.stderr.write;
});
afterEach(() => {
  console.log = originals.log; console.info = originals.info; console.warn = originals.warn; console.error = originals.error; console.debug = originals.debug;
  process.stdout.write = originals.out as typeof process.stdout.write; process.stderr.write = originals.err as typeof process.stderr.write;
});

function harness(options: { methods?: string[] | null; answers?: Record<string, Answer>; browserLease?: BrowserLeaseLifecycleConfig } = {}) {
  const calls: Array<{ method: string; params: Record<string, string> }> = [];
  const responses: string[] = [];
  const beginResponses: string[] = [];
  let closed: (() => void) | undefined;
  const begun = (params: Record<string, string>): HeldAgentReply => ({
    ok: true,
    result: {
      status: "driving", consent: "active", leaseSecret: SECRET, targets: params.targets ?? "", tiers: params.tiers ?? "", screen: params.screen ?? "",
      next: "The lease is active. Pass leaseId and leaseSecret with each request.",
      lease: JSON.stringify({ leaseId: LEASE, agent: params.agent, task: params.task, mode: "background", status: "driving", stopFile: "/private/agent/stop", leaseSecret: SECRET }),
    },
  });
  const computer = createHostAgentComputer({
    onAgentClose: (listener) => { closed = listener; },
    newOutputPath: () => "/runtime-chosen/shot.png",
    browserLease: options.browserLease,
    call: async (method, params = {}) => {
      calls.push({ method, params });
      if (method === "ping") {
        return options.methods === null ? { ok: false, failure: "unreachable", error: "no agent" } : { ok: true, result: { methods: (options.methods ?? ALL_METHODS).join(",") } };
      }
      const answer = options.answers?.[method] ?? (method === "drive.begin" ? begun : { ok: true, result: { status: "ok" } });
      return typeof answer === "function" ? answer(params) : answer;
    },
  });
  const route = createBrokerHttpRouter({ brokerService: {}, host: "local", port: 1, nodeId: "node-test", runtime: {}, hostAgentComputer: computer,
    webControl: new Proxy({}, { get() { throw new Error("no private web"); } }),
  } as unknown as BrokerHttpRouterDeps);
  let token: string | undefined;
  /** A body that names the lease gets the token this harness was given at begin, unless it sets its own. */
  const withToken = (body: unknown) => token && body && typeof body === "object" && !Array.isArray(body) && (body as { leaseId?: unknown }).leaseId === LEASE && !("driveToken" in body)
    ? { ...body, driveToken: token } : body;
  async function send(method: string, path: string, input?: unknown, extra: { headers?: Record<string, string>; transportContext?: unknown; raw?: string } = {}) {
    const body = withToken(input);
    const request = new EventEmitter() as EventEmitter & Record<string, unknown>;
    Object.assign(request, { method, url: `${P}${path}`, headers: extra.headers ?? {}, resume() {}, destroy() {},
      transportContext: "transportContext" in extra ? extra.transportContext : local });
    const reply = new Reply();
    const done = route(request as never, reply as never);
    const text = extra.raw ?? (body === undefined ? undefined : JSON.stringify(body));
    queueMicrotask(() => { if (text !== undefined) request.emit("data", Buffer.from(text)); request.emit("end"); });
    await done;
    if (path !== "/drive/begin") responses.push(reply.body);
    return { status: reply.status, body: reply.body ? JSON.parse(reply.body) : null };
  }
  const begin = async () => {
    const answer = await send("POST", "/drive/begin", { task: "Check the build", agent: "tester", targets: ["com.apple.Safari"], tiers: ["read", "act"], screen: "agent" });
    if (typeof answer.body?.driveToken === "string") token = answer.body.driveToken;
    beginResponses.push(JSON.stringify(answer.body));
    return answer;
  };
  const agentCalls = () => calls.filter((call) => call.method !== "ping");
  /**
   * True when the agent's secret left the runtime toward a caller or a log, or
   * the drive token did anywhere but the begin answer, or the token reached the agent.
   */
  const leaked = () => [...responses, ...beginResponses, printed].some((text) => text.includes(SECRET))
    || Boolean(token && ([...responses, printed].some((text) => text.includes(token!)) || JSON.stringify(calls).includes(token)));
  return { calls, agentCalls, send, begin, computer, close: () => closed?.(), leaked, token: () => token };
}

test("the route list, the mesh matrix and the router agree, and every route is local tier", () => {
  const matrix = meshRouteMatrixEntries();
  const inMatrix = Object.keys(matrix).filter((route) => route.includes(`${P}/`)).sort();
  expect(inMatrix).toEqual([...HOST_AGENT_COMPUTER_ROUTES].sort());
  expect(HOST_AGENT_COMPUTER_ROUTES).toHaveLength(45);
  for (const route of HOST_AGENT_COMPUTER_ROUTES) expect(matrix[route]).toBe("local");
});

test("every route answers only an identified local caller, before any agent call", async () => {
  const h = harness();
  const refused: Array<{ headers?: Record<string, string>; transportContext?: unknown }> = [
    { transportContext: undefined },
    { transportContext: { transport: "remote" } },
    { transportContext: { transport: "remote", peer: { nodeId: "peer" } } },
    { transportContext: { transport: "loopback", peer: { keyId: "k", tier: "control" } } },
    { transportContext: { transport: "loopback", guest: {} } },
    { transportContext: { transport: "loopback", scoped: {} } },
    { transportContext: { transport: "unix-socket", guest: {} } },
    { transportContext: local, headers: { origin: "https://example.invalid" } },
    { transportContext: local, headers: { origin: "http://127.0.0.1:3000" } },
    { transportContext: local, headers: { "x-openscout-forwarded-node-id": "remote" } },
  ];
  for (const route of HOST_AGENT_COMPUTER_ROUTES) {
    const [method, path] = route.split(" ") as [string, string];
    for (const options of refused) {
      const answer = await h.send(method, path.slice(P.length), method === "POST" ? {} : undefined, options);
      expect(answer.status, `${route} ${JSON.stringify(options)}`).toBe(403);
    }
  }
  expect(await h.send("POST", "/click", { x: 1, y: 2, leaseId: LEASE }, { transportContext: { transport: "remote" } })).toEqual({ status: 403, body: { error: "local_only" } });
  expect(h.calls).toEqual([]);
  // The runtime's own socket is local too.
  expect((await h.send("GET", "/capabilities", undefined, { transportContext: { transport: "unix-socket" } })).status).toBe(200);
});

test("capabilities says what the agent has, and nothing is leased on an agent that predates the methods", async () => {
  const leased = await harness().send("GET", "/capabilities");
  expect(leased.status).toBe(200);
  expect(leased.body).toMatchObject({ reachable: true, leased: true });
  expect(leased.body.methods).toEqual(expect.arrayContaining(["drive.begin", "pointer.click", "screen.open", "capture.screenshotAppWindow"]));
  expect(leased.body.methods).not.toContain("ping");
  expect((await harness({ methods: OLD_METHODS }).send("GET", "/capabilities")).body).toMatchObject({ reachable: true, leased: false });
  expect(await harness({ methods: null }).send("GET", "/capabilities")).toMatchObject({
    status: 200,
    body: { reachable: false, leased: false, methods: [], reason: "host_agent_unavailable" },
  });
});

test("an agent that predates leased computer use is unsupported on every route, and no agent is unavailable", async () => {
  const bodies: Record<string, unknown> = {
    "/drive/begin": { task: "t", targets: ["com.apple.Safari"], tiers: ["read"] }, "/drive/touch": { leaseId: LEASE, note: "n" }, "/drive/release": { leaseId: LEASE },
    "/windows/order": {}, "/windows/list": { leaseId: LEASE, bundleId: "com.apple.Safari" }, "/inspect": { leaseId: LEASE, pid: 10 },
    "/ocr": { leaseId: LEASE, pid: 10 }, "/screenshot": { leaseId: LEASE, bundleId: "com.apple.Safari" },
    "/wm/arrange": { windowIds: [7] }, "/wm/undo": {}, "/wm/stage": { placements: [{ windowId: 7, x: 0, y: 0, w: 1, h: 1 }] },
    "/allowances/remove": { id: "allowance-1" }, "/allowances/remove-all": {}, "/allowances/show": {}, "/click": { leaseId: LEASE, x: 1, y: 2 },
    "/scroll": { leaseId: LEASE, x: 1, y: 2 }, "/drag": { leaseId: LEASE, fromX: 1, fromY: 2, toX: 3, toY: 4 },
    "/key": { leaseId: LEASE, pid: 10, key: "return" }, "/text": { leaseId: LEASE, pid: 10, text: "hi" },
    "/press": { leaseId: LEASE, bundleId: "com.apple.Safari", label: "OK" }, "/set-value": { leaseId: LEASE, bundleId: "com.apple.Safari", label: "Name", value: "v" },
    "/launch": { leaseId: LEASE, bundleId: "com.apple.Safari" }, "/screen/open": { leaseId: LEASE },
    "/activate": { leaseId: LEASE, pid: 10 }, "/window/frame": { leaseId: LEASE, pid: 10 }, "/window/set-frame": { leaseId: LEASE, pid: 10, x: 0, y: 0, width: 10, height: 10 },
  };
  for (const name of ["close", "status", "snapshot", "pip", "record/start", "record/stop"]) bodies[`/screen/${name}`] = { leaseId: LEASE, screenId: "screen-1" };
  bodies["/screen/place"] = { leaseId: LEASE, apps: ["com.apple.Safari"] };
  bodies["/screen/focus"] = { leaseId: LEASE, bundleId: "com.apple.Safari", windowId: 7 };
  bodies["/screen/share"] = { leaseId: LEASE, sharing: "watch" };
  bodies["/record/stop"] = { leaseId: LEASE, recordingId: "rec-1" };
  bodies["/browser-lease/acquire"] = { driverId: "scout-cli", note: "Browsing example.com" };
  const old = harness({ methods: OLD_METHODS }), none = harness({ methods: null });
  for (const route of HOST_AGENT_COMPUTER_ROUTES) {
    const [method, full] = route.split(" ") as [string, string];
    const path = full.slice(P.length);
    if (
      path === "/capabilities"
      || path === "/start"
      || path === "/browser-lease/status"
      || path === "/browser-lease/note"
      || path === "/browser-lease/release"
    ) continue;
    const body = method === "POST" ? bodies[path] : undefined;
    if (method === "POST") expect(body, path).toBeDefined();
    if (body && (body as { leaseId?: unknown }).leaseId) {
      // No lease can be held against such an agent, so the token gate answers first and the agent is not even pinged.
      const before = old.calls.length + none.calls.length;
      expect(await old.send(method, path, body), route).toMatchObject({ status: 403, body: { error: "drive_token_required" } });
      expect(await none.send(method, path, { ...(body as object), driveToken: "x".repeat(43) }), route).toMatchObject({ status: 403, body: { error: "drive_token_mismatch" } });
      expect(old.calls.length + none.calls.length, route).toBe(before);
      continue;
    }
    expect(await old.send(method, path, body), route).toMatchObject({ status: 503, body: { error: "host_agent_unsupported" } });
    expect(await none.send(method, path, body), route).toMatchObject({ status: 503, body: { error: "host_agent_unavailable" } });
  }
  expect(old.agentCalls()).toEqual([]);
});

test("drive begin keeps the secret in the runtime and never returns or logs it", async () => {
  const h = harness();
  const answer = await h.begin();
  expect(answer).toEqual({
    status: 200,
    body: {
      leaseId: LEASE, driveToken: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/), consent: "active", targets: ["com.apple.Safari"], tiers: ["read", "act"], screen: "agent", status: "driving",
      lease: { leaseId: LEASE, agent: "tester", task: "Check the build", mode: "background", status: "driving" },
    },
  });
  expect(h.agentCalls()).toEqual([{ method: "drive.begin", params: { task: "Check the build", agent: "tester", targets: "com.apple.Safari", tiers: "read,act", screen: "agent" } }]);
  expect(h.computer.heldLeaseIds()).toEqual([LEASE]);

  // The act carries the secret to the agent; the caller sent only the lease id.
  expect(await h.send("POST", "/click", { leaseId: LEASE, x: 10, y: 20.5, leaseSecret: "from-caller", authToken: "x" })).toEqual({ status: 200, body: { status: "ok", leaseId: LEASE } });
  // Both the id and the secret, or neither: never one alone.
  for (const call of h.agentCalls()) expect("leaseId" in call.params, call.method).toBe("leaseSecret" in call.params);
  expect(h.agentCalls()[1]).toEqual({ method: "pointer.click", params: { x: "10", y: "20.5", leaseId: LEASE, leaseSecret: SECRET } });
  await h.send("GET", "/drive/status");
  await h.send("POST", "/drive/touch", { leaseId: LEASE, note: "working" });
  await h.send("POST", "/drive/release", { leaseId: LEASE, outcome: "done" });
  expect(h.leaked()).toBe(false);
});

test("a pending lease is reported as pending, and the act answers 409 until the operator decides", async () => {
  const h = harness({ answers: {
    "drive.begin": { ok: true, result: { status: "pending", consent: "pending", leaseSecret: SECRET, targets: "any-app", tiers: "act", screen: "live", lease: JSON.stringify({ leaseId: LEASE }) } },
    "pointer.click": { ok: false, error: "[lease_pending] The operator has not accepted this lease yet." },
  } });
  const pending = await h.send("POST", "/drive/begin", { task: "t", targets: "any-app", tiers: "act", screen: "live" });
  expect(pending.body).toMatchObject({ consent: "pending", targets: ["any-app"], screen: "live" });
  expect(await h.send("POST", "/click", { leaseId: LEASE, x: 1, y: 1, driveToken: pending.body.driveToken })).toEqual({ status: 409, body: { error: "lease_pending", detail: "The operator has not accepted this lease yet." } });
  // Pending is not an ending: the secret is kept for the retry.
  expect(h.computer.heldLeaseIds()).toEqual([LEASE]);
});

test("each bracket code maps to its status by the code alone", async () => {
  const cases: Array<[string, number, string]> = [
    ["[lease_unknown] gone", 410, "lease_unknown"], ["[lease_pending] wait", 409, "lease_pending"], ["[lease_refused] no", 403, "lease_refused"],
    ["[lease_ended] over", 410, "lease_ended"], ["[lease_stopped] stopped", 410, "lease_stopped"], ["[secret_mismatch] wrong", 403, "secret_mismatch"],
    ["[tier_not_granted] act", 403, "tier_not_granted"], ["[target_not_covered] com.apple.finder", 403, "target_not_covered"],
    ["[target_protected] com.apple.systempreferences", 403, "target_protected"], ["[secure_input] secure field", 403, "secure_input"],
    ["[target_not_found] no such app", 404, "target_not_found"], ["[invalid_params] x", 400, "invalid_params"],
    ["[nobody_present] nobody is at the host", 503, "nobody_present"], ["[prompt_limit] too many", 429, "prompt_limit"],
    ["[unsupported] ocr helper not built", 503, "host_agent_unsupported"],
    ["[helper_limit] too many helpers", 429, "helper_limit"], ["[helper_failed] helper exited", 502, "helper_failed"],
    ["[screen_exists] one screen per lease", 409, "screen_exists"], ["[screen_not_open] no screen", 409, "screen_not_open"], ["[screen_busy] recording", 409, "screen_busy"],
    ["[not_opener] only the opener may", 403, "not_opener"], ["[role_not_allowed] the screen is private", 403, "role_not_allowed"], ["[member_limit] four members", 409, "member_limit"],
    // A code newer than this list is still a 502, and is passed on so it can be read.
    ["[made_up_code] something", 502, "made_up_code"], ["[Not_A_Code] x", 502, "host_agent_error"], [`[${"a".repeat(41)}] too long`, 502, "host_agent_error"],
    // Prose that reads like a code maps to nothing: only the leading bracket counts.
    ["The lease ended [lease_ended]", 502, "host_agent_error"], ["lease_pending", 502, "host_agent_error"],
    ["", 502, "host_agent_error"],
  ];
  for (const [error, status, code] of cases) {
    const h = harness({ answers: { "pointer.click": { ok: false, error } } });
    await h.begin();
    const answer = await h.send("POST", "/click", { leaseId: LEASE, x: 1, y: 1 });
    expect(answer.status, error).toBe(status);
    expect(answer.body.error, error).toBe(code);
    // Even untagged failures must not probe an unadvertised capability.
    expect(h.agentCalls().some(call => call.method === "permissions.snapshot")).toBe(false);
    expect(answer.body.status).toBeUndefined();
  }
});

test("no answer from the agent is unavailable, busy or a timeout with the outcome unknown", async () => {
  const cases: Array<[HeldAgentReply["failure"], number, string]> = [
    ["unreachable", 503, "host_agent_unavailable"], ["closed", 503, "host_agent_unavailable"], ["busy", 503, "host_agent_busy"], ["timeout", 502, "host_agent_timeout"],
  ];
  for (const [failure, status, code] of cases) {
    const h = harness({ answers: { "pointer.click": { ok: false, failure, error: "[lease_ended] not read when there was no answer" } } });
    await h.begin();
    expect(await h.send("POST", "/click", { leaseId: LEASE, x: 1, y: 1 })).toMatchObject({ status, body: { error: code } });
    expect(h.computer.heldLeaseIds()).toEqual([LEASE]);
  }
});

test("the secret is dropped on release, on an ending answer and when the connection closes", async () => {
  const released = harness();
  await released.begin();
  expect(await released.send("POST", "/drive/release", { leaseId: LEASE, outcome: "done", summary: "ok" })).toEqual({ status: 200, body: { leaseId: LEASE, status: "ok" } });
  expect(released.agentCalls().at(-1)).toEqual({ method: "drive.release", params: { leaseId: LEASE, outcome: "done", summary: "ok", leaseSecret: SECRET } });
  expect(released.computer.heldLeaseIds()).toEqual([]);
  const after = released.agentCalls().length;
  const again = await released.send("POST", "/click", { leaseId: LEASE, x: 1, y: 1 });
  expect(again).toMatchObject({ status: 403, body: { error: "drive_token_mismatch" } });
  expect(again.body.detail).toContain("begin again");
  expect(released.agentCalls()).toHaveLength(after);

  for (const code of ["lease_unknown", "lease_refused", "lease_ended", "lease_stopped", "secret_mismatch"]) {
    const h = harness({ answers: { "input.key": { ok: false, error: `[${code}] over` } } });
    await h.begin();
    await h.send("POST", "/key", { leaseId: LEASE, bundleId: "com.apple.Safari", key: "return" });
    expect(h.computer.heldLeaseIds(), code).toEqual([]);
  }
  for (const code of ["lease_pending", "target_not_covered", "tier_not_granted", "target_protected", "nobody_present"]) {
    const h = harness({ answers: { "input.key": { ok: false, error: `[${code}] still a lease` } } });
    await h.begin();
    await h.send("POST", "/key", { leaseId: LEASE, bundleId: "com.apple.Safari", key: "return" });
    expect(h.computer.heldLeaseIds(), code).toEqual([LEASE]);
  }

  const closed = harness();
  await closed.begin();
  closed.close();
  expect(closed.computer.heldLeaseIds()).toEqual([]);
  const pings = () => closed.calls.filter((call) => call.method === "ping").length;
  expect(pings()).toBe(1);
  expect(await closed.send("POST", "/drive/touch", { leaseId: LEASE, note: "still here?" })).toMatchObject({ status: 403, body: { error: "drive_token_mismatch" } });
  // The methods are asked again after a reconnect: the agent may have been replaced.
  await closed.send("POST", "/windows/order", {});
  expect(pings()).toBe(2);

  const status = harness({ answers: { "drive.status": { ok: true, result: { snapshot: JSON.stringify({ state: "idle", leases: [{ leaseId: LEASE, status: "released", releasedAt: "2026-11-30T10:00:00Z" }] }) } } } });
  await status.begin();
  expect((await status.send("GET", "/drive/status")).body).toEqual({ connected: true, state: "idle", leases: [{ leaseId: LEASE, status: "released", releasedAt: "2026-11-30T10:00:00Z", held: false }] });
  expect(status.computer.heldLeaseIds()).toEqual([]);

  const live = harness({
    answers: {
      "drive.status": {
        ok: true,
        result: {
          snapshot: JSON.stringify({ state: "driving", leases: [] }),
          liveScreen: JSON.stringify({
            active: true,
            screenId: "screen-live-1",
            agent: "scout-browser",
            displayId: 6,
            width: 1440,
            height: 900,
            originX: 3440,
            originY: 1440,
            pip: true,
            videoPort: 54321,
            videoToken: "secret-video-token",
          }),
        },
      },
    },
  });
  const liveRes = await live.send("GET", "/drive/status");
  expect(liveRes.status).toBe(200);
  expect(liveRes.body).toEqual({
    connected: true,
    state: "driving",
    leases: [],
    liveScreen: {
      active: true,
      screenId: "screen-live-1",
      agent: "scout-browser",
      displayId: 6,
      width: 1440,
      height: 900,
      originX: 3440,
      originY: 1440,
      pip: true,
      videoAvailable: true,
    },
  });
  expect(JSON.stringify(liveRes.body)).not.toContain("secret-video-token");
  expect(JSON.stringify(liveRes.body)).not.toContain("54321");
});

test("a lease id is not enough: every leased route needs the drive token that begin returned", async () => {
  const h = harness({ answers: { "pointer.click": { ok: true, result: { status: "clicked" } } } });
  const token = (await h.begin()).body.driveToken as string;
  const before = h.calls.length;
  const leasedRoutes: Array<[string, Record<string, unknown>]> = [
    ["/click", { x: 1, y: 1 }], ["/scroll", { x: 1, y: 1 }], ["/drag", { fromX: 1, fromY: 1, toX: 2, toY: 2 }], ["/key", { pid: 1, key: "a" }], ["/text", { pid: 1, text: "t" }],
    ["/press", { pid: 1, label: "OK" }], ["/set-value", { pid: 1, label: "N", value: "v" }], ["/launch", { bundleId: "com.apple.Safari" }], ["/activate", { pid: 1 }],
    ["/windows/list", { pid: 1 }], ["/inspect", { pid: 1 }], ["/ocr", { pid: 1 }], ["/screenshot", { pid: 1 }], ["/window/frame", { pid: 1 }],
    ["/window/set-frame", { pid: 1, x: 0, y: 0, width: 5, height: 5 }], ["/screen/open", {}], ["/screen/close", { screenId: "s" }], ["/screen/status", { screenId: "s" }],
    ["/screen/snapshot", { screenId: "s" }], ["/screen/pip", { screenId: "s" }], ["/screen/record/start", { screenId: "s" }], ["/screen/record/stop", { screenId: "s" }],
    ["/screen/place", { apps: ["com.apple.Safari"] }], ["/record/stop", { recordingId: "rec-1" }], ["/screen/share", { sharing: "watch" }],
    ["/drive/touch", { note: "n" }], ["/drive/release", {}],
  ];
  const flipped = `${token.slice(0, -1)}${token.endsWith("A") ? "B" : "A"}`;
  for (const [path, body] of leasedRoutes) {
    // Missing, wrong, malformed, or right for a lease that does not exist: refused, and the last two read the same.
    for (const empty of [undefined, null, ""]) {
      expect(await h.send("POST", path, { ...body, leaseId: LEASE, driveToken: empty }), path).toMatchObject({ status: 403, body: { error: "drive_token_required" } });
    }
    const wrong = await h.send("POST", path, { ...body, leaseId: LEASE, driveToken: flipped });
    expect(wrong, path).toMatchObject({ status: 403, body: { error: "drive_token_mismatch" } });
    for (const bad of ["short", 7, { a: 1 }, SECRET, LEASE, "x".repeat(43)]) {
      expect(await h.send("POST", path, { ...body, leaseId: LEASE, driveToken: bad }), path).toEqual(wrong);
    }
    expect(await h.send("POST", path, { ...body, leaseId: "drive_nobody_00000000", driveToken: token }), path).toEqual(wrong);
    expect(await h.send("POST", path, { ...body, leaseId: "drive_nobody_00000000", driveToken: flipped }), path).toEqual(wrong);
  }
  // Not one of those reached the agent, and the lease is untouched.
  expect(h.calls).toHaveLength(before);
  expect(h.computer.heldLeaseIds()).toEqual([LEASE]);
  // The secret is not a token, in either direction.
  expect(await h.send("POST", "/click", { leaseId: LEASE, x: 1, y: 1, driveToken: token })).toEqual({ status: 200, body: { status: "clicked", leaseId: LEASE } });
  expect(h.agentCalls().at(-1)!.params).toEqual({ x: "1", y: "1", leaseId: LEASE, leaseSecret: SECRET });
  expect(h.leaked()).toBe(false);

  // A second lease has its own token; one does not open the other.
  const two = harness();
  const first = (await two.begin()).body.driveToken as string;
  const second = (await two.begin()).body.driveToken as string;
  expect(second).not.toBe(first);
  expect((await two.send("POST", "/click", { leaseId: LEASE, x: 1, y: 1, driveToken: first })).status).toBe(403);
  expect((await two.send("POST", "/click", { leaseId: LEASE, x: 1, y: 1, driveToken: second })).status).toBe(200);
});

test("release needs the token, and a token echoed by the agent is removed", async () => {
  const h = harness({ answers: { "pointer.click": (params) => ({ ok: false, error: `[target_not_found] nothing for ${JSON.stringify(params)}` }) } });
  const token = (await h.begin()).body.driveToken as string;
  expect(await h.send("POST", "/drive/release", { leaseId: LEASE, driveToken: undefined })).toMatchObject({ status: 403, body: { error: "drive_token_required" } });
  expect(h.computer.heldLeaseIds()).toEqual([LEASE]);
  expect(h.agentCalls().map((call) => call.method)).toEqual(["drive.begin"]);
  // The token is not sent to the agent, so the agent cannot echo it; if anything did, it would be cut.
  const viaAgent = createHostAgentComputer({ call: async (method) => method === "ping"
    ? { ok: true, result: { methods: ALL_METHODS.join(",") } }
    : method === "drive.begin" ? { ok: true, result: { consent: "active", leaseSecret: SECRET, lease: JSON.stringify({ leaseId: LEASE }) } }
    : { ok: true, result: { status: `echo ${heldToken}` } } });
  let heldToken = "";
  heldToken = ((await viaAgent.handle(`POST ${P}/drive/begin`, { task: "t", targets: ["com.apple.Safari"], tiers: ["act"] })).body as { driveToken: string }).driveToken;
  expect(await viaAgent.handle(`POST ${P}/click`, { leaseId: LEASE, x: 1, y: 1, driveToken: heldToken })).toEqual({ status: 200, body: { status: "echo [redacted]", leaseId: LEASE } });
  expect(await h.send("POST", "/drive/release", { leaseId: LEASE, driveToken: token, outcome: "done" })).toMatchObject({ status: 200 });
  expect(h.computer.heldLeaseIds()).toEqual([]);
  // After release the same token opens nothing.
  expect(await h.send("POST", "/click", { leaseId: LEASE, x: 1, y: 1, driveToken: token })).toMatchObject({ status: 403, body: { error: "drive_token_mismatch" } });
  expect(h.leaked()).toBe(false);
});

test("a secret the agent echoes anywhere is removed before the answer leaves", async () => {
  const h = harness({ answers: {
    "pointer.click": { ok: false, error: `[target_not_covered] lease ${LEASE} secret ${SECRET} does not cover it` },
    "ui.inspect": { ok: true, result: { nodes: JSON.stringify([{ role: "AXTextField", value: SECRET }]) } },
    "drive.status": { ok: true, result: { snapshot: JSON.stringify({ state: "driving", leases: [{ leaseId: LEASE, task: `t ${SECRET}`, leaseSecret: SECRET, stopFile: "/x" }] }) } },
  } });
  await h.begin();
  expect((await h.send("POST", "/click", { leaseId: LEASE, x: 1, y: 1 })).body.detail).toBe(`lease ${LEASE} secret [redacted] does not cover it`);
  expect((await h.send("POST", "/inspect", { leaseId: LEASE, bundleId: "com.apple.Safari" })).body.nodes).toEqual([{ role: "AXTextField", value: "[redacted]" }]);
  expect((await h.send("GET", "/drive/status")).body.leases).toEqual([{ leaseId: LEASE, task: "t [redacted]", held: true }]);
  expect(h.leaked()).toBe(false);
});

test("a lease begun without an id, a secret or a consent state is released and refused", async () => {
  const h = harness({ answers: { "drive.begin": { ok: true, result: { status: "driving", lease: JSON.stringify({ leaseId: LEASE }) } } } });
  expect(await h.begin()).toMatchObject({ status: 502, body: { error: "host_agent_error" } });
  expect(h.agentCalls().at(-1)).toEqual({ method: "drive.release", params: { leaseId: LEASE, outcome: "cancelled" } });
  expect(h.computer.heldLeaseIds()).toEqual([]);
  const refused = harness({ answers: { "drive.begin": { ok: false, error: "[prompt_limit] Too many prompts today." } } });
  expect(await refused.begin()).toEqual({ status: 429, body: { error: "prompt_limit", detail: "Too many prompts today." } });
});

test("each method group sends only validated params and passes back the agent's string fields, bounded", async () => {
  const windows = JSON.stringify([{ windowId: 7, pid: 10, bundleId: "com.apple.Safari", layer: 0, bounds: { x: 0, y: 0, width: 10, height: 10 } }]);
  const lease = { leaseId: LEASE, leaseSecret: SECRET };
  const cases: Array<{ path: string; body: Record<string, unknown>; method: string; params: Record<string, string>; result?: Record<string, string>; expect: Record<string, unknown> }> = [
    { path: "/windows/order", body: { bounds: { x: 0, y: 0, width: 100, height: 50 }, junk: 1 }, method: "windows.order", params: { bounds: "0,0,100,50" },
      result: { status: "window-order", windows, count: "1", truncated: "false", leaseSecret: "never copied", authToken: "never copied", "odd key": "never copied" },
      expect: { status: "window-order", windows: JSON.parse(windows), count: "1", truncated: "false" } },
    { path: "/windows/list", body: { leaseId: LEASE, bundleId: "com.apple.Safari" }, method: "windows.list", params: { bundleId: "com.apple.Safari", ...lease },
      result: { windows: JSON.stringify([{ windowId: 7, title: "Inbox" }]) }, expect: { windows: [{ windowId: 7, title: "Inbox" }], leaseId: LEASE } },
    { path: "/inspect", body: { leaseId: LEASE, pid: 501, windowId: 134, maxDepth: 4, maxNodes: 200 }, method: "ui.inspect", params: { pid: "501", windowId: "134", maxDepth: "4", maxNodes: "200", ...lease },
      result: { nodes: JSON.stringify([{ role: "AXButton", title: "OK" }]) }, expect: { nodes: [{ role: "AXButton", title: "OK" }], leaseId: LEASE } },
    { path: "/ocr", body: { leaseId: LEASE, bundleId: "com.apple.Safari", windowId: 7 }, method: "capture.ocr", params: { bundleId: "com.apple.Safari", windowId: "7", ...lease },
      result: { text: "hello", blocks: JSON.stringify([{ text: "hello" }]) }, expect: { text: "hello", blocks: [{ text: "hello" }], leaseId: LEASE } },
    { path: "/screenshot", body: { leaseId: LEASE, bundleId: "com.apple.Safari", windowId: 7, output: "/etc/passwd", outputPath: "/etc/passwd" }, method: "capture.screenshotAppWindow",
      params: { bundleId: "com.apple.Safari", windowID: "7", output: "/runtime-chosen/shot.png", ...lease },
      result: { status: "screenshot", outputPath: "/runtime-chosen/shot.png", bundleId: "com.apple.Safari" }, expect: { status: "screenshot", outputPath: "/runtime-chosen/shot.png", bundleId: "com.apple.Safari", leaseId: LEASE } },
    { path: "/click", body: { leaseId: LEASE, x: 5, y: 6, button: "center", clickCount: 3, holdMs: 50, delivery: "direct" }, method: "pointer.click",
      params: { x: "5", y: "6", button: "center", clickCount: "3", holdMs: "50", delivery: "direct", ...lease },
      result: { status: "clicked", target: "com.apple.Safari", screen: "live", delivery: "direct" }, expect: { status: "clicked", target: "com.apple.Safari", screen: "live", delivery: "direct", leaseId: LEASE } },
    { path: "/scroll", body: { leaseId: LEASE, x: 5, y: 6, deltaY: -120 }, method: "pointer.scroll", params: { x: "5", y: "6", deltaY: "-120", ...lease }, result: { status: "scrolled", target: "agent-screen" }, expect: { status: "scrolled", target: "agent-screen", leaseId: LEASE } },
    { path: "/drag", body: { leaseId: LEASE, fromX: 1, fromY: 2, toX: 3, toY: 4, durationMs: 300 }, method: "pointer.drag", params: { fromX: "1", fromY: "2", toX: "3", toY: "4", durationMs: "300", ...lease }, result: { status: "dragged", target: "a.b", toTarget: "c.d", screen: "agent" }, expect: { status: "dragged", target: "a.b", toTarget: "c.d", screen: "agent", leaseId: LEASE } },
    { path: "/key", body: { leaseId: LEASE, bundleId: "com.apple.Safari", key: "l", modifiers: ["Cmd", "shift"] }, method: "input.key", params: { bundleId: "com.apple.Safari", key: "l", modifiers: "cmd,shift", ...lease }, result: { status: "pressed" }, expect: { status: "pressed", leaseId: LEASE } },
    { path: "/text", body: { leaseId: LEASE, pid: 501, text: "line one\nline two" }, method: "input.text", params: { pid: "501", text: "line one\nline two", ...lease }, result: { status: "typed", characters: "17" }, expect: { status: "typed", characters: "17", leaseId: LEASE } },
    { path: "/press", body: { leaseId: LEASE, pid: 9, windowId: 134, label: "Reload", role: "AXButton" }, method: "ui.press", params: { pid: "9", windowId: "134", label: "Reload", role: "AXButton", ...lease },
      result: { status: "pressed", element: JSON.stringify({ role: "AXButton" }) }, expect: { status: "pressed", element: { role: "AXButton" }, leaseId: LEASE } },
    { path: "/set-value", body: { leaseId: LEASE, bundleId: "com.apple.Safari", label: "Address", value: "" }, method: "ui.setValue", params: { bundleId: "com.apple.Safari", label: "Address", value: "", ...lease }, result: { status: "set" }, expect: { status: "set", leaseId: LEASE } },
    { path: "/launch", body: { leaseId: LEASE, bundleId: "com.apple.Safari" }, method: "app.launch", params: { bundleId: "com.apple.Safari", ...lease }, result: { status: "launched", pid: "777" }, expect: { status: "launched", pid: "777", leaseId: LEASE } },
    { path: "/screen/open", body: { leaseId: LEASE, width: 1440, height: 900, record: true }, method: "screen.open", params: { width: "1440", height: "900", record: "true", ...lease },
      result: { status: "open", screenId: "screen-1", displayId: "42" }, expect: { status: "open", screenId: "screen-1", displayId: "42", leaseId: LEASE } },
    ...(["close", "status", "snapshot", "pip", "record/start", "record/stop"] as const).map((name) => ({
      path: `/screen/${name}`, body: { leaseId: LEASE, screenId: "screen-1" }, method: `screen.${name.replace("/", ".")}`, params: { screenId: "screen-1", ...lease },
      result: { status: "ok", screenId: "screen-1", path: "/agent/own/folder/file.png" }, expect: { status: "ok", screenId: "screen-1", path: "/agent/own/folder/file.png", leaseId: LEASE },
    })),
    { path: "/screen/snapshot", body: { leaseId: LEASE, screenId: "screen-1", windowId: 77, full: true }, method: "screen.snapshot", params: { screenId: "screen-1", windowId: "77", full: "true", ...lease },
      result: { status: "ok", screenId: "screen-1" }, expect: { status: "ok", screenId: "screen-1", leaseId: LEASE } },
    { path: "/screen/open", body: { leaseId: LEASE, pip: false, apps: ["com.apple.Safari", " com.apple.mail ", "com.apple.Safari"] }, method: "screen.open", params: { pip: "off", apps: "com.apple.Safari,com.apple.mail", ...lease },
      result: { status: "open", screenId: "screen-1", displayId: "42", width: "1440", height: "900", pip: "off", count: "2",
        apps: JSON.stringify([{ bundleId: "com.apple.Safari", onScreen: true, pid: 100, windows: 1, extra: "dropped" }, { bundleId: "com.apple.mail", onScreen: "yes", pid: -1, windows: 2 }, "junk", { bundleId: "../x" }]) },
      expect: { status: "open", screenId: "screen-1", displayId: "42", width: "1440", height: "900", pip: "off", count: "2", leaseId: LEASE,
        apps: [{ bundleId: "com.apple.Safari", onScreen: true, pid: 100, windows: 1 }, { bundleId: "com.apple.mail", windows: 2 }] } },
    { path: "/screen/open", body: { leaseId: LEASE, pip: true }, method: "screen.open", params: { pip: "on", ...lease }, result: { status: "open" }, expect: { status: "open", leaseId: LEASE } },
    { path: "/screen/place", body: { leaseId: LEASE, apps: "com.apple.Safari,com.apple.mail", screenId: "screen-1" }, method: "screen.place", params: { apps: "com.apple.Safari,com.apple.mail", screenId: "screen-1", ...lease },
      result: { status: "placed", screenId: "screen-1", count: "1", apps: JSON.stringify(Array.from({ length: 9 }, (_, n) => ({ bundleId: `com.example.app${n}`, onScreen: false, pid: 10 + n, windows: 0 }))) },
      expect: { status: "placed", screenId: "screen-1", count: "1", leaseId: LEASE, apps: Array.from({ length: 4 }, (_, n) => ({ bundleId: `com.example.app${n}`, onScreen: false, pid: 10 + n, windows: 0 })) } },
    { path: "/screen/place", body: { leaseId: LEASE, apps: ["com.google.Chrome"], pids: [5613, 5613] }, method: "screen.place", params: { apps: "com.google.Chrome", pids: "5613", ...lease },
      result: { status: "placed" }, expect: { status: "placed", leaseId: LEASE } },
    { path: "/screen/open", body: { leaseId: LEASE, apps: ["com.google.Chrome"], pids: [5613] }, method: "screen.open", params: { apps: "com.google.Chrome", pids: "5613", ...lease },
      result: { status: "open" }, expect: { status: "open", leaseId: LEASE } },
    { path: "/screen/place", body: { leaseId: LEASE, apps: ["com.apple.Safari"] }, method: "screen.place", params: { apps: "com.apple.Safari", ...lease },
      result: { status: "placed", apps: "not json" }, expect: { status: "placed", appsUnreadable: "true", leaseId: LEASE } },
    { path: "/screen/snapshot", body: { leaseId: LEASE }, method: "screen.snapshot", params: { ...lease },
      result: { status: "captured", screenId: "screen-1", path: "/agent/own/snap.png", width: "1440", height: "900", unchangedMs: "1200" },
      expect: { status: "captured", screenId: "screen-1", path: "/agent/own/snap.png", width: "1440", height: "900", unchangedMs: "1200", leaseId: LEASE } },
    { path: "/record/stop", body: { leaseId: LEASE, recordingId: "helper-1a2b" }, method: "capture.recordStop", params: { recordingId: "helper-1a2b", ...lease },
      result: { status: "recorded", recordingId: "helper-1a2b", outputPath: "/agent/own/out/movie.mov" }, expect: { status: "recorded", recordingId: "helper-1a2b", outputPath: "/agent/own/out/movie.mov", leaseId: LEASE } },
    { path: "/screen/open", body: { leaseId: LEASE, width: 640, height: 400 }, method: "screen.open", params: { width: "640", height: "400", ...lease }, result: { status: "open" }, expect: { status: "open", leaseId: LEASE } },
    { path: "/screen/open", body: { leaseId: LEASE, width: 3840, height: 2160 }, method: "screen.open", params: { width: "3840", height: "2160", ...lease }, result: { status: "open" }, expect: { status: "open", leaseId: LEASE } },
    { path: "/activate", body: { leaseId: LEASE, bundleId: "com.apple.Safari", windowId: 134 }, method: "app.activate", params: { bundleId: "com.apple.Safari", windowId: "134", ...lease }, result: { status: "activated", pid: "9", windowId: "134" }, expect: { status: "activated", pid: "9", windowId: "134", leaseId: LEASE } },
    { path: "/window/frame", body: { leaseId: LEASE, pid: 9 }, method: "window.getFrame", params: { pid: "9", ...lease },
      result: { status: "window-frame", x: "0", y: "25", width: "800", height: "600" }, expect: { status: "window-frame", x: "0", y: "25", width: "800", height: "600", leaseId: LEASE } },
    { path: "/window/set-frame", body: { leaseId: LEASE, pid: 9, x: 0, y: 25, width: 800, height: 600 }, method: "window.setFrame", params: { pid: "9", x: "0", y: "25", width: "800", height: "600", ...lease },
      result: { status: "window-framed" }, expect: { status: "window-framed", leaseId: LEASE } },
  ];
  for (const item of cases) {
    const h = harness({ answers: { [item.method]: { ok: true, result: item.result ?? {} } } });
    await h.begin();
    expect(await h.send("POST", item.path, item.body), item.path).toEqual({ status: 200, body: item.expect });
    expect(h.agentCalls().at(-1), item.path).toEqual({ method: item.method, params: item.params });
    expect(h.leaked(), item.path).toBe(false);
  }
  // No more than the field limit comes back, however many the agent sends.
  const wide = harness({ answers: { "pointer.click": { ok: true, result: Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`field${i}`, "v"])) } } });
  await wide.begin();
  expect(Object.keys((await wide.send("POST", "/click", { leaseId: LEASE, x: 1, y: 1 })).body)).toHaveLength(HOST_AGENT_COMPUTER_LIMITS.resultFields + 1);
});

test("windows are listed, arranged and put back without a lease", async () => {
  const listed = [{ windowId: 7, pid: 10, bundleId: "com.apple.Safari", app: "Safari", display: 0, bounds: { x: 0, y: 0, width: 1, height: 1 } }];
  const h = harness({ methods: [...OLD_METHODS, "wm.list", "wm.arrange", "wm.restore"], answers: {
    "wm.list": { ok: true, result: { status: "windows", windows: JSON.stringify(listed), displays: "[]" } },
    "wm.arrange": { ok: true, result: { status: "arranged", moved: "2", windows: "[]" } },
    "wm.restore": { ok: true, result: { status: "undone", moved: "2", windows: "[]" } },
  } });
  expect(await h.send("GET", "/wm/windows")).toEqual({ status: 200, body: { status: "windows", windows: listed, displays: [] } });
  expect(await h.send("POST", "/wm/arrange", { windowIds: [7, 8], region: "left", display: 1, raise: true })).toEqual({ status: 200, body: { status: "arranged", moved: "2", windows: [] } });
  expect(await h.send("POST", "/wm/undo", {})).toMatchObject({ status: 200, body: { status: "undone" } });
  expect(h.calls.filter((call) => call.method.startsWith("wm."))).toEqual([
    { method: "wm.list", params: {} }, { method: "wm.arrange", params: { windowIds: "7,8", region: "left", display: "1" } }, { method: "wm.restore", params: {} },
  ]);
  for (const body of [{}, { windowIds: [] }, { windowIds: ["7"] }, { windowIds: [7, 7] }, { windowIds: [1.5] }, { windowIds: [7], region: "middle" },
    { windowIds: [7], display: -1 }, { windowIds: Array.from({ length: 17 }, (_, at) => at + 1) }]) {
    expect((await h.send("POST", "/wm/arrange", body)).status).toBe(400);
  }
  expect(h.calls.filter((call) => call.method === "wm.arrange")).toHaveLength(1);
});

test("a stage sends each window's part of the display, and refuses one that leaves it", async () => {
  const h = harness({ methods: [...OLD_METHODS, "wm.stage"], answers: {
    "wm.stage": { ok: true, result: { status: "staged", moved: "2", windows: "[]", covering: "[]" } },
  } });
  const third = 1 / 3;
  expect(await h.send("POST", "/wm/stage", { raise: false, display: 0, placements: [{ windowId: 7, x: third * 2, y: 0, w: third, h: 0.5, title: "x" }, { windowId: 8, x: 0, y: 0, w: 1, h: 1 }] }))
    .toEqual({ status: 200, body: { status: "staged", moved: "2", windows: [], covering: [] } });
  expect(h.calls.filter((call) => call.method === "wm.stage")).toEqual([
    { method: "wm.stage", params: { placements: "7:0.666667,0,0.333333,0.5;8:0,0,1,1", display: "0", raise: "false" } },
  ]);
  const one = { windowId: 7, x: 0, y: 0, w: 1, h: 1 };
  for (const placements of [undefined, [], [one, one], [{ ...one, x: 0.5 }], [{ ...one, w: 0.01 }], [{ ...one, h: "1" }], ["7"], [null]]) {
    expect((await h.send("POST", "/wm/stage", { placements })).status).toBe(400);
  }
});

test("the allowance list can be read, shown and shortened, and nothing can add to it", async () => {
  const list = [{ id: "allowance-1", asker: "tester", bundleId: "com.apple.safari", tier: "act", screen: "agent" }];
  const h = harness({ methods: [...OLD_METHODS, "allowances.list", "allowances.remove", "allowances.removeAll"], answers: {
    "allowances.list": { ok: true, result: { status: "allowances", allowances: JSON.stringify(list), count: "1", persistence: "memory", unanswered: "[]" } },
    "allowances.remove": (params) => ({ ok: true, result: { status: params.id === "allowance-1" ? "removed" : "not-found", removed: params.id === "allowance-1" ? "1" : "0" } }),
    "allowances.removeAll": { ok: true, result: { status: "removed", removed: "1" } },
  } });
  // These need the token only, so an agent with them and without the leased acts still answers.
  expect(await h.send("GET", "/allowances")).toEqual({ status: 200, body: { status: "allowances", count: "1", persistence: "memory", allowances: list, unanswered: [] } });
  expect(await h.send("POST", "/allowances/remove", { id: "allowance-1", bundleId: "com.apple.finder" })).toEqual({ status: 200, body: { status: "removed", removed: "1" } });
  expect(await h.send("POST", "/allowances/remove-all", { anything: true })).toEqual({ status: 200, body: { status: "removed", removed: "1" } });
  expect(h.agentCalls()).toEqual([
    { method: "allowances.list", params: {} }, { method: "allowances.remove", params: { id: "allowance-1" } }, { method: "allowances.removeAll", params: {} },
  ]);
  // This agent has no allowances.show, so that route says so instead of guessing.
  expect(await h.send("POST", "/allowances/show", {})).toMatchObject({ status: 503, body: { error: "host_agent_unsupported" } });
  for (const path of ["/allowances/add", "/allowances", "/allowances/allow", "/allowances/set"]) {
    expect((await h.send("POST", path, { asker: "tester", bundleId: "com.apple.Safari", tier: "act", screen: "live" })).status, path).not.toBe(200);
  }
  expect(HOST_AGENT_COMPUTER_ROUTES.filter((route) => route.includes("/allowances")).sort()).toEqual([
    `GET ${P}/allowances`, `POST ${P}/allowances/remove`, `POST ${P}/allowances/remove-all`, `POST ${P}/allowances/show`,
  ]);
  expect(h.agentCalls()).toHaveLength(3);
});

test("drive touch stores a cleaned note and drive status lists leases without private fields", async () => {
  const h = harness({ answers: {
    "drive.touch": { ok: true, result: { status: "driving", lease: JSON.stringify({ leaseId: LEASE, stopFile: "/x" }) } },
    "drive.status": { ok: true, result: { snapshot: JSON.stringify({ state: "driving", leases: [
      { leaseId: LEASE, agent: "tester", task: "t", mode: "background", status: "driving", consent: "active", targets: ["com.apple.safari"], tiers: ["read"], stopFile: "/private/stop", sessionId: "s" },
      { leaseId: "drive_other_00000000", status: "driving" }, { leaseId: "bad id" }, "junk",
    ] }) } },
  } });
  await h.begin();
  expect(await h.send("POST", "/drive/touch", { leaseId: LEASE, note: `  Reading\nthe page ${"x".repeat(300)}` })).toMatchObject({ status: 200, body: { leaseId: LEASE, status: "driving", truncated: true } });
  const touch = h.agentCalls().at(-1)!;
  expect(touch.params).toMatchObject({ leaseId: LEASE, leaseSecret: SECRET });
  expect(touch.params.watchActivity).toStartWith("Reading the page xxx");
  expect(Object.keys(touch.params).sort()).toEqual(["leaseId", "leaseSecret", "watchActivity"]);
  expect(JSON.stringify(await h.send("GET", "/drive/status"))).not.toContain(h.token()!);
  expect(JSON.stringify(await h.send("GET", "/capabilities"))).not.toContain(h.token()!);
  expect((await h.send("GET", "/drive/status")).body).toEqual({ connected: true, state: "driving", leases: [
    { leaseId: LEASE, agent: "tester", task: "t", mode: "background", status: "driving", consent: "active", targets: ["com.apple.safari"], tiers: ["read"], held: true },
    { leaseId: "drive_other_00000000", status: "driving", held: false },
  ] });
  expect(await harness({ answers: { "drive.status": { ok: true, result: { snapshot: "not json" } } } }).send("GET", "/drive/status")).toMatchObject({ status: 502, body: { error: "host_agent_error" } });
});

test("an invalid body is refused with 400 before the agent is asked anything", async () => {
  const h = harness();
  await h.begin();
  const before = h.calls.length;
  const big = HOST_AGENT_COMPUTER_LIMITS.coordinate + 1;
  const bad: Array<[string, unknown]> = [
    ["/drive/begin", { targets: ["com.apple.Safari"], tiers: ["read"] }],
    ["/drive/begin", { task: "t", tiers: ["read"] }],
    ["/drive/begin", { task: "t", targets: [], tiers: ["read"] }],
    ["/drive/begin", { task: "t", targets: ["Safari"], tiers: ["read"] }],
    ["/drive/begin", { task: "t", targets: ["com.apple.Safari; rm -rf"], tiers: ["read"] }],
    ["/drive/begin", { task: "t", targets: ["*"], tiers: ["read"] }],
    ["/drive/begin", { task: "t", targets: ["com.apple.Safari"] }],
    ["/drive/begin", { task: "t", targets: ["com.apple.Safari"], tiers: ["admin"] }],
    ["/drive/begin", { task: "t", targets: ["com.apple.Safari"], tiers: ["read"], screen: "all" }],
    ["/drive/begin", { task: "t", targets: ["com.apple.Safari"], tiers: ["read"], mode: "root" }],
    ["/drive/begin", { task: "x".repeat(501), targets: ["com.apple.Safari"], tiers: ["read"] }],
    ["/drive/begin", { task: "t\nforged line", targets: ["com.apple.Safari"], tiers: ["read"] }],
    ["/drive/begin", { task: "t", targets: Array.from({ length: 33 }, (_, i) => `com.example.app${i}`), tiers: ["read"] }],
    ["/drive/touch", { leaseId: LEASE }], ["/drive/touch", { leaseId: LEASE, note: "   " }], ["/drive/touch", { note: "n" }],
    ["/drive/release", {}], ["/drive/release", { leaseId: LEASE, outcome: "won" }], ["/drive/release", { leaseId: "bad id" }],
    ["/windows/order", { bounds: "0,0,1,1" }], ["/windows/order", { bounds: { x: 0, y: 0, width: 0, height: 5 } }],
    ["/windows/list", { leaseId: LEASE }], ["/windows/list", { bundleId: "com.apple.Safari" }], ["/windows/list", { leaseId: LEASE, pid: 0 }], ["/windows/list", { leaseId: LEASE, pid: "501" }],
    ["/inspect", { leaseId: LEASE, pid: 1, maxDepth: 0 }], ["/inspect", { leaseId: LEASE, pid: 1, maxNodes: 501 }], ["/inspect", { leaseId: LEASE, pid: 1, maxDepth: 13 }], ["/inspect", { leaseId: LEASE, bundleId: "a b" }],
    ["/ocr", { leaseId: LEASE, pid: 1, windowId: -1 }], ["/screenshot", { leaseId: LEASE }], ["/screenshot", { leaseId: LEASE, bundleId: "../x" }], ["/screenshot", { bundleId: "com.apple.Safari" }],
    ["/allowances/remove", {}], ["/allowances/remove", { id: "" }], ["/allowances/remove", { id: "a b" }], ["/allowances/remove", { id: 3 }],
    ["/click", { leaseId: LEASE, x: 1 }], ["/click", { leaseId: LEASE, x: "1", y: 2 }], ["/click", { leaseId: LEASE, x: big, y: 2 }],
    ["/click", { leaseId: LEASE, x: null, y: 2 }], ["/click", { x: 1, y: 2 }], ["/click", { leaseId: LEASE, x: 1, y: 2, button: "middle" }],
    ["/click", { leaseId: LEASE, x: 1, y: 2, clickCount: 4 }], ["/click", { leaseId: LEASE, x: 1, y: 2, clickCount: 1.5 }], ["/click", { leaseId: LEASE, x: 1, y: 2, holdMs: 5_001 }], ["/click", { leaseId: LEASE, x: 1, y: 2, delivery: "hid" }], ["/click", { leaseId: LEASE, x: 1, y: 2, holdMs: 1.5 }],
    ["/scroll", { leaseId: LEASE, x: 1, y: 2, deltaY: big }], ["/scroll", { leaseId: LEASE, deltaY: 3 }],
    ["/drag", { leaseId: LEASE, fromX: 1, fromY: 2, toX: 3 }], ["/drag", { leaseId: LEASE, fromX: 1, fromY: 2, toX: 3, toY: 4, durationMs: 5_001 }],
    ["/key", { leaseId: LEASE, key: "return" }], ["/key", { leaseId: LEASE, pid: 1, key: "return; say hi" }], ["/key", { leaseId: LEASE, pid: 1, key: "a", modifiers: ["hyper"] }], ["/key", { leaseId: LEASE, pid: 1 }],
    ["/text", { leaseId: LEASE, pid: 1 }], ["/text", { leaseId: LEASE, pid: 1, text: "" }], ["/text", { leaseId: LEASE, pid: 1, text: "bell\u0007" }],
    ["/text", { leaseId: LEASE, pid: 1, text: "x".repeat(HOST_AGENT_COMPUTER_LIMITS.textCharacters + 1) }], ["/text", { leaseId: LEASE, text: "no target" }],
    ["/press", { leaseId: LEASE, label: "OK" }], ["/press", { leaseId: LEASE, bundleId: "com.apple.Safari" }], ["/press", { leaseId: LEASE, bundleId: "com.apple.Safari", label: "x".repeat(201) }],
    ["/activate", { leaseId: LEASE }], ["/window/frame", { pid: 3 }], ["/window/set-frame", { leaseId: LEASE, pid: 3, x: 0, y: 0, width: 0, height: 10 }], ["/window/set-frame", { leaseId: LEASE, pid: 3, x: 0, y: 0 }],
    ["/set-value", { leaseId: LEASE, bundleId: "com.apple.Safari", label: "Name" }], ["/set-value", { leaseId: LEASE, bundleId: "com.apple.Safari", label: "Name", value: 4 }],
    ["/launch", { leaseId: LEASE, pid: 4 }], ["/launch", { leaseId: LEASE, bundleId: "/Applications/Safari.app" }],
    ["/screen/open", { leaseId: LEASE, width: 800 }], ["/screen/open", { leaseId: LEASE, width: 10, height: 10 }], ["/screen/open", { leaseId: LEASE, pip: "off" }], ["/screen/open", { leaseId: LEASE, apps: ["any-app"] }],
    ["/screen/open", { leaseId: LEASE, apps: ["a.b", "c.d", "e.f", "g.h", "i.j"] }], ["/screen/open", { leaseId: LEASE, apps: ["com.apple.Safari; rm -rf"] }], ["/screen/open", { leaseId: LEASE, apps: [7] }],
    ["/screen/place", { leaseId: LEASE }], ["/screen/place", { leaseId: LEASE, apps: [] }], ["/screen/place", { leaseId: LEASE, apps: ["agent-screen"] }], ["/screen/place", { leaseId: LEASE, apps: ["any-app"] }],
    ["/screen/place", { leaseId: LEASE, apps: ["com.google.Chrome"], pids: [] }], ["/screen/place", { leaseId: LEASE, apps: ["com.google.Chrome"], pids: ["5613"] }],
    ["/screen/place", { leaseId: LEASE, apps: ["com.google.Chrome"], pids: [0] }], ["/screen/place", { leaseId: LEASE, apps: ["com.google.Chrome"], pids: [1.5] }],
    ["/screen/place", { leaseId: LEASE, apps: ["com.google.Chrome"], pids: [1, 2, 3, 4, 5] }],
    ["/screen/place", { leaseId: LEASE, apps: "a.b,c.d,e.f,g.h,i.j" }], ["/screen/place", { leaseId: LEASE, apps: ["com.apple.Safari"], screenId: "../x" }],
    ["/record/stop", { leaseId: LEASE, recordingId: "../../etc/passwd" }], ["/record/stop", { leaseId: LEASE, recordingId: "a b" }], ["/screen/open", { leaseId: LEASE, width: 639, height: 400 }], ["/screen/open", { leaseId: LEASE, width: 640, height: 399 }],
    ["/screen/open", { leaseId: LEASE, width: 3841, height: 2160 }], ["/screen/open", { leaseId: LEASE, width: 3840, height: 2161 }], ["/screen/snapshot", { leaseId: LEASE, screenId: "screen-1", windowId: 0 }], ["/screen/snapshot", { leaseId: LEASE, screenId: "screen-1", full: "yes" }], ["/screen/open", { leaseId: LEASE, record: "yes" }],
    ["/screen/close", { leaseId: LEASE }], ["/screen/snapshot", { leaseId: LEASE, screenId: "../../etc" }], ["/screen/status", { screenId: "screen-1" }],
    ["/click", []], ["/click", "x"], ["/click", null], ["/click", 4],
  ];
  for (const [path, body] of bad) {
    const answer = await h.send("POST", path, body);
    expect(answer.status, `${path} ${JSON.stringify(body)?.slice(0, 80)}`).toBe(400);
    expect(answer.body.error).toBe("invalid_params");
  }
  expect((await h.send("POST", "/click", undefined, { raw: "{not json" })).status).toBe(400);
  expect(h.calls).toHaveLength(before);
  expect(h.computer.heldLeaseIds()).toEqual([LEASE]);
});

test("bodies are capped per route", async () => {
  const h = harness();
  await h.begin();
  const before = h.calls.length;
  const pad = "x".repeat(HOST_AGENT_COMPUTER_LIMITS.bodyBytes);
  for (const path of ["/click", "/drive/begin", "/drive/touch", "/key", "/screen/open", "/windows/order"]) {
    expect((await h.send("POST", path, { leaseId: LEASE, x: 1, y: 2, pad })).status, path).toBe(413);
  }
  // Text and set-value carry more, up to their own cap.
  expect((await h.send("POST", "/text", { leaseId: LEASE, pid: 1, text: "y".repeat(4_000), pad: "x".repeat(8_000) })).status).toBe(200);
  expect((await h.send("POST", "/text", { leaseId: LEASE, pid: 1, text: "y", pad: "x".repeat(HOST_AGENT_COMPUTER_LIMITS.textBodyBytes) })).status).toBe(413);
  expect(h.calls).toHaveLength(before + 1);
});

test("an oversized or unreadable agent answer is an error, and a long list is cut", async () => {
  const huge = harness({ answers: { "windows.order": { ok: true, result: { windows: `[${"1,".repeat(HOST_AGENT_COMPUTER_LIMITS.resultPayload / 2)}1]` } } } });
  expect(await huge.send("POST", "/windows/order", {})).toMatchObject({ status: 502, body: { error: "host_agent_error" } });
  const junk = harness({ answers: { "windows.order": { ok: true, result: { windows: "{not json" } } } });
  expect(await junk.send("POST", "/windows/order", {})).toMatchObject({ status: 502, body: { error: "host_agent_error" } });
  const many = harness({ answers: { "windows.order": { ok: true, result: { windows: JSON.stringify(Array.from({ length: HOST_AGENT_COMPUTER_LIMITS.resultEntries + 5 }, (_, i) => i)) } } } });
  const cut = await many.send("POST", "/windows/order", {});
  expect(cut.body.windows).toHaveLength(HOST_AGENT_COMPUTER_LIMITS.resultEntries);
  expect(cut.body.truncated).toBe("true");
  const long = harness({ answers: { "pointer.click": { ok: true, result: { status: "s".repeat(5_000) } } } });
  await long.begin();
  expect((await long.send("POST", "/click", { leaseId: LEASE, x: 1, y: 1 })).body.status).toHaveLength(HOST_AGENT_COMPUTER_LIMITS.resultString);
});

test("a path outside the family, or a wrong verb, is not served here", async () => {
  const h = harness();
  expect((await h.send("GET", "/click")).status).not.toBe(200);
  expect((await h.send("POST", "/capabilities", {})).status).not.toBe(200);
  expect((await h.send("POST", "/allowances/add", { bundleId: "com.apple.Safari" })).status).not.toBe(200);
  expect(h.calls).toEqual([]);
});

const SCREEN_ID = "screen-1";
const NO_SHARING = ALL_METHODS.filter((method) => method !== "screen.share");

test("screen open takes a sharing level and screen share changes it: only the three words go to the agent, and only shaped fields come back", async () => {
  const members = [{ name: "opener-agent", role: "opener" }, { name: "second", role: "act" }, { name: "third", role: "watch" }];
  const h = harness({ answers: {
    "screen.open": (params) => ({ ok: true, result: { status: "open", screenId: SCREEN_ID, sharing: params.sharing ?? "private", members: JSON.stringify([members[0]]) } }),
    "screen.share": (params) => ({ ok: true, result: { status: "shared", screenId: SCREEN_ID, sharing: params.sharing!, members: JSON.stringify(members) } }),
    "screen.status": { ok: true, result: { status: "open", screenId: SCREEN_ID, sharing: "everyone", members: JSON.stringify(members.map((member) => ({ ...member, leaseId: "drive_x", leaseSecret: SECRET, extra: 1 }))) } },
  } });
  await h.begin();
  const lease = { leaseId: LEASE, leaseSecret: SECRET };
  // Left out, nothing about sharing is sent and the agent opens the screen private.
  expect(await h.send("POST", "/screen/open", { leaseId: LEASE })).toEqual({ status: 200, body: { status: "open", screenId: SCREEN_ID, sharing: "private", members: [members[0]], leaseId: LEASE } });
  expect(h.agentCalls().at(-1)).toEqual({ method: "screen.open", params: lease });
  for (const sharing of ["private", "watch", "act"]) {
    expect((await h.send("POST", "/screen/open", { leaseId: LEASE, sharing })).body).toMatchObject({ sharing });
    expect(h.agentCalls().at(-1)).toEqual({ method: "screen.open", params: { sharing, ...lease } });
    expect(await h.send("POST", "/screen/share", { leaseId: LEASE, sharing, screenId: SCREEN_ID })).toEqual({ status: 200, body: { status: "shared", screenId: SCREEN_ID, sharing, members, leaseId: LEASE } });
    expect(h.agentCalls().at(-1)).toEqual({ method: "screen.share", params: { sharing, screenId: SCREEN_ID, ...lease } });
  }
  // The screen id may be left out: the agent resolves the lease's own screen.
  await h.send("POST", "/screen/share", { leaseId: LEASE, sharing: "watch", members: "x", joinRole: "act", role: "opener" });
  expect(h.agentCalls().at(-1)).toEqual({ method: "screen.share", params: { sharing: "watch", ...lease } });
  // A level that is not one of the three is not copied; a member keeps only its name and role.
  expect(await h.send("POST", "/screen/status", { leaseId: LEASE, screenId: SCREEN_ID })).toEqual({ status: 200, body: { status: "open", screenId: SCREEN_ID, members, leaseId: LEASE } });

  const before = h.calls.length;
  const bad: Array<[string, Record<string, unknown>]> = [
    ["/screen/open", { sharing: "public" }], ["/screen/open", { sharing: "" }], ["/screen/open", { sharing: ["watch"] }], ["/screen/open", { sharing: "Watch" }], ["/screen/open", { sharing: true }],
    ["/screen/share", {}], ["/screen/share", { sharing: "everyone" }], ["/screen/share", { sharing: "opener" }], ["/screen/share", { sharing: "watch,act" }], ["/screen/share", { sharing: 1 }],
    ["/screen/share", { sharing: "watch", screenId: "../x" }], ["/screen/share", { sharing: "watch", screenId: "a b" }],
  ];
  for (const [path, body] of bad) {
    expect(await h.send("POST", path, { leaseId: LEASE, ...body }), `${path} ${JSON.stringify(body)}`).toMatchObject({ status: 400, body: { error: "invalid_params" } });
  }
  expect(h.calls).toHaveLength(before);
  expect(h.leaked()).toBe(false);
});

test("a member list that cannot be read whole is marked unreadable, never given in part", async () => {
  const ok = [{ name: "a", role: "opener" }];
  const unreadable: unknown[] = [
    "not json", { name: "a", role: "opener" }, Array.from({ length: 5 }, (_, n) => ({ name: `agent-${n}`, role: "watch" })),
    [...ok, { name: "b", role: "owner" }], [...ok, { name: "", role: "watch" }], [...ok, { name: 7, role: "watch" }], [...ok, { role: "watch" }], [...ok, "b"], [...ok, null],
    [...ok, { name: "line\nbreak", role: "act" }], [{ name: "x".repeat(9_000), role: "opener" }],
  ];
  for (const value of unreadable) {
    const h = harness({ answers: { "screen.status": { ok: true, result: { status: "open", sharing: "watch", members: typeof value === "string" ? value : JSON.stringify(value) } } } });
    await h.begin();
    const answer = await h.send("POST", "/screen/status", { leaseId: LEASE, screenId: SCREEN_ID });
    expect(answer, JSON.stringify(value).slice(0, 80)).toEqual({ status: 200, body: { status: "open", sharing: "watch", membersUnreadable: "true", leaseId: LEASE } });
  }
  // Four members is the cap, a long name is cut, and an empty list is a list.
  const full = [{ name: "n".repeat(300), role: "opener" }, { name: "b", role: "act" }, { name: "c", role: "watch" }, { name: "d", role: "watch" }];
  for (const [sent, shown] of [[full, [{ name: "n".repeat(128), role: "opener" }, ...full.slice(1)]], [[], []]] as const) {
    const h = harness({ answers: { "screen.status": { ok: true, result: { status: "open", members: JSON.stringify(sent) } } } });
    await h.begin();
    expect((await h.send("POST", "/screen/status", { leaseId: LEASE, screenId: SCREEN_ID })).body).toEqual({ status: "open", members: shown, leaseId: LEASE });
  }
});

test("a join at drive begin sends the screen and the role together, and the answer names the screen only once the join is active", async () => {
  const joinedLease = (consent: "active" | "pending", extra: Record<string, string> = {}) => (params: Record<string, string>): HeldAgentReply => ({
    ok: true,
    result: { status: consent === "active" ? "driving" : "pending", consent, leaseSecret: SECRET, targets: params.targets!, tiers: params.tiers!, screen: "agent", lease: JSON.stringify({ leaseId: LEASE, status: "driving" }), ...extra },
  });
  const watch = { task: "Watch the build", agent: "second", targets: ["agent-screen"], tiers: ["read"], joinScreen: SCREEN_ID, joinRole: "watch" };
  const act = { task: "Help", agent: "second", targets: ["agent-screen", "com.apple.Safari"], tiers: ["read", "act"], joinScreen: SCREEN_ID, joinRole: "act" };

  const active = harness({ answers: { "drive.begin": joinedLease("active", { screenId: SCREEN_ID, joinRole: "watch" }) } });
  const answer = await active.send("POST", "/drive/begin", watch);
  const joinerToken = answer.body.driveToken as string;
  expect(joinerToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(answer.body).toMatchObject({ leaseId: LEASE, consent: "active", screenId: SCREEN_ID, joinRole: "watch" });
  expect(active.agentCalls()).toEqual([{ method: "drive.begin", params: { task: "Watch the build", agent: "second", targets: "agent-screen", tiers: "read", screen: "agent", joinScreen: SCREEN_ID, joinRole: "watch" } }]);
  // The joiner's lease has its own token: it is not the opener's, and nothing but this begin returned it.
  expect(active.computer.heldLeaseIds()).toEqual([LEASE]);
  expect(JSON.stringify(active.calls)).not.toContain(joinerToken);

  const acting = harness({ answers: { "drive.begin": joinedLease("active", { screenId: SCREEN_ID, joinRole: "act" }) } });
  expect((await acting.send("POST", "/drive/begin", act)).body).toMatchObject({ screenId: SCREEN_ID, joinRole: "act" });
  expect(acting.agentCalls()[0]!.params).toMatchObject({ joinScreen: SCREEN_ID, joinRole: "act", targets: "agent-screen,com.apple.Safari", tiers: "read,act" });

  // Pending: the screen is not named until the operator accepts; drive status names it then.
  const pending = harness({ answers: {
    "drive.begin": joinedLease("pending", { screenId: SCREEN_ID, joinRole: "watch" }),
    "drive.status": { ok: true, result: { snapshot: JSON.stringify({ state: "driving", leases: [
      { leaseId: LEASE, status: "driving", consent: "active", screenId: SCREEN_ID, joinRole: "watch" },
      { leaseId: "drive_other_00000001", status: "driving", screenId: "../x", joinRole: "watch" },
      { leaseId: "drive_other_00000002", status: "driving", screenId: SCREEN_ID, joinRole: "opener" },
      { leaseId: "drive_other_00000003", status: "driving", screenId: SCREEN_ID },
    ] }) } },
  } });
  const waiting = (await pending.send("POST", "/drive/begin", watch)).body;
  expect(waiting).toMatchObject({ consent: "pending" });
  expect(waiting.screenId).toBeUndefined();
  expect(waiting.joinRole).toBeUndefined();
  expect((await pending.send("GET", "/drive/status")).body.leases).toEqual([
    { leaseId: LEASE, status: "driving", consent: "active", screenId: SCREEN_ID, joinRole: "watch", held: true },
    { leaseId: "drive_other_00000001", status: "driving", held: false },
    { leaseId: "drive_other_00000002", status: "driving", held: false },
    { leaseId: "drive_other_00000003", status: "driving", held: false },
  ]);

  // An answer that names a screen or a role the route would not accept names neither.
  for (const extra of [{ screenId: "a b", joinRole: "watch" }, { screenId: SCREEN_ID, joinRole: "opener" }, { screenId: SCREEN_ID }, { joinRole: "act" }]) {
    const odd = (await harness({ answers: { "drive.begin": joinedLease("active", extra as Record<string, string>) } }).send("POST", "/drive/begin", act)).body;
    expect(odd.screenId, JSON.stringify(extra)).toBeUndefined();
    expect(odd.joinRole, JSON.stringify(extra)).toBeUndefined();
  }

  // The agent's refusals for a join map by their code.
  for (const [error, status, code] of [["[screen_not_open] no such screen", 409, "screen_not_open"], ["[role_not_allowed] the screen is private", 403, "role_not_allowed"],
    ["[member_limit] the screen has four members", 409, "member_limit"], ["[screen_exists] this lease opened a screen", 409, "screen_exists"]] as const) {
    const refused = harness({ answers: { "drive.begin": { ok: false, error } } });
    expect(await refused.send("POST", "/drive/begin", watch), error).toMatchObject({ status, body: { error: code } });
    expect(refused.computer.heldLeaseIds()).toEqual([]);
  }
});

test("a join that is not whole or not in form is refused with 400 before the agent is asked anything", async () => {
  const h = harness();
  const base = { task: "t", targets: ["agent-screen", "com.apple.Safari"], tiers: ["read", "act"] };
  const bad: Array<Record<string, unknown>> = [
    { joinScreen: SCREEN_ID }, { joinRole: "watch" }, { joinScreen: SCREEN_ID, joinRole: null }, { joinScreen: "", joinRole: "watch" },
    { joinScreen: SCREEN_ID, joinRole: "opener" }, { joinScreen: SCREEN_ID, joinRole: "private" }, { joinScreen: SCREEN_ID, joinRole: "watch,act" }, { joinScreen: SCREEN_ID, joinRole: ["act"] },
    { joinScreen: "../screen", joinRole: "watch" }, { joinScreen: "screen 1", joinRole: "watch" }, { joinScreen: "s".repeat(129), joinRole: "watch" }, { joinScreen: 7, joinRole: "watch" },
    { joinScreen: [SCREEN_ID], joinRole: "watch" }, { joinScreen: "screen-1\n", joinRole: "act" },
    // The joiner's own lease must name the screen, with the tier its role needs.
    { joinScreen: SCREEN_ID, joinRole: "watch", targets: ["com.apple.Safari"] }, { joinScreen: SCREEN_ID, joinRole: "watch", targets: ["any-app"] },
    { joinScreen: SCREEN_ID, joinRole: "act", tiers: ["read"] },
    // A joiner acts only in apps the run names, so a join never has any-app.
    { joinScreen: SCREEN_ID, joinRole: "watch", targets: ["agent-screen", "any-app"] }, { joinScreen: SCREEN_ID, joinRole: "act", targets: "any-app,agent-screen,com.apple.Safari" },
  ];
  for (const body of bad) {
    expect(await h.send("POST", "/drive/begin", { ...base, ...body }), JSON.stringify(body)).toMatchObject({ status: 400, body: { error: "invalid_params" } });
  }
  const anyApp = await h.send("POST", "/drive/begin", { ...base, targets: ["agent-screen", "any-app"], joinScreen: SCREEN_ID, joinRole: "act" });
  expect(anyApp.body.detail).toContain("a joiner acts only in apps the run names");
  expect((await h.send("POST", "/drive/begin", { ...base, tiers: ["read"], joinScreen: SCREEN_ID, joinRole: "act" })).body.detail).toContain("act in tiers");
  expect(h.calls).toEqual([]);
  expect(h.computer.heldLeaseIds()).toEqual([]);

  // Act covers read: a watch join is whole with read, with act, or with both. An act join needs act.
  const whole: Array<[string, string[]]> = [["watch", ["read"]], ["watch", ["act"]], ["watch", ["read", "act"]], ["act", ["act"]], ["act", ["read", "act"]]];
  for (const [joinRole, tiers] of whole) {
    const ok = harness();
    expect((await ok.send("POST", "/drive/begin", { ...base, tiers, joinScreen: SCREEN_ID, joinRole })).status, `${joinRole} ${tiers}`).toBe(200);
    expect(ok.agentCalls()[0]!.params).toMatchObject({ joinScreen: SCREEN_ID, joinRole, tiers: tiers.join(","), targets: "agent-screen,com.apple.Safari" });
  }
  // any-app is refused only with a join: a begin without one is unchanged.
  expect((await harness().send("POST", "/drive/begin", { task: "t", targets: ["agent-screen", "any-app"], tiers: ["act"] })).status).toBe(200);
});

test("an agent that does not list screen.share: a join, a share and a shared open are refused, and nothing runs in their place", async () => {
  const h = harness({ methods: NO_SHARING });
  await h.begin();
  const before = h.agentCalls().length;
  expect(await h.send("POST", "/drive/begin", { task: "t", targets: ["agent-screen"], tiers: ["read"], joinScreen: SCREEN_ID, joinRole: "watch" })).toMatchObject({ status: 503, body: { error: "host_agent_unsupported" } });
  expect(await h.send("POST", "/screen/share", { leaseId: LEASE, sharing: "watch" })).toMatchObject({ status: 503, body: { error: "host_agent_unsupported" } });
  for (const sharing of ["watch", "act"]) {
    expect(await h.send("POST", "/screen/open", { leaseId: LEASE, sharing }), sharing).toMatchObject({ status: 503, body: { error: "host_agent_unsupported" } });
  }
  // No lease was begun for the join, and no screen was opened as something else.
  expect(h.agentCalls()).toHaveLength(before);
  expect(h.computer.heldLeaseIds()).toEqual([LEASE]);
  // Private is what such an agent opens anyway, and a begin with no join is unchanged.
  expect((await h.send("POST", "/screen/open", { leaseId: LEASE, sharing: "private" })).status).toBe(200);
  expect((await h.send("POST", "/screen/open", { leaseId: LEASE })).status).toBe(200);
  expect((await h.send("GET", "/capabilities")).body.methods).not.toContain("screen.share");
  expect((await harness().send("GET", "/capabilities")).body.methods).toContain("screen.share");
});

test("a screen recording starts and stops without a screen id or a recording id", async () => {
  const h = harness({ answers: {
    "screen.record.start": { ok: true, result: { status: "recording", screenId: "screen-1", path: "/agent/out/screen.mov" } },
    "screen.record.stop": { ok: true, result: { status: "recorded", screenId: "screen-1", path: "/agent/out/screen.mov" } },
  } });
  await h.begin();
  const started = await h.send("POST", "/screen/record/start", { leaseId: LEASE });
  expect(started.status).toBe(200);
  expect(started.body).toMatchObject({ status: "recording", path: "/agent/out/screen.mov", leaseId: LEASE });
  expect(h.agentCalls().at(-1)?.method).toBe("screen.record.start");
  expect(h.agentCalls().at(-1)?.params.screenId).toBeUndefined();
  // POST /record/stop with no recordingId stops the screen's recording: the caller was never given an id.
  const stopped = await h.send("POST", "/record/stop", { leaseId: LEASE });
  expect(stopped.status).toBe(200);
  expect(stopped.body).toMatchObject({ status: "recorded", path: "/agent/out/screen.mov", leaseId: LEASE });
  expect(h.agentCalls().at(-1)?.method).toBe("screen.record.stop");
  // With a recordingId it is still the window or region recording's stop.
  await h.send("POST", "/record/stop", { leaseId: LEASE, recordingId: "helper-1a2b" });
  expect(h.agentCalls().at(-1)?.method).toBe("capture.recordStop");
  expect(h.leaked()).toBe(false);
});

test("screen open and record start validate and forward recording fidelity, codec, and fps", async () => {
  const h = harness({ answers: {
    "screen.open": { ok: true, result: { status: "open", screenId: "screen-1", recording: "/agent/out/compact.mov", recordingCodec: "hevc", recordingFps: "24" } },
    "screen.record.start": { ok: true, result: { status: "recording", screenId: "screen-1", path: "/agent/out/balanced.mov", codec: "hevc", fps: "30" } },
  } });
  await h.begin();
  const opened = await h.send("POST", "/screen/open", { leaseId: LEASE, record: true, fidelity: "compact" });
  expect(opened.status).toBe(200);
  expect(h.agentCalls().at(-1)?.params).toMatchObject({ record: "true", codec: "hevc", fps: "24", width: "1024", height: "640" });

  const started = await h.send("POST", "/screen/record/start", { leaseId: LEASE, fidelity: "balanced" });
  expect(started.status).toBe(200);
  expect(h.agentCalls().at(-1)?.params).toMatchObject({ codec: "hevc", fps: "30" });

  expect((await h.send("POST", "/screen/open", { leaseId: LEASE, fidelity: "compact" })).status).toBe(400);
  expect((await h.send("POST", "/screen/record/start", { leaseId: LEASE, codec: "vp9" })).status).toBe(400);
  expect((await h.send("POST", "/screen/record/start", { leaseId: LEASE, fps: 12 })).status).toBe(400);
  expect(h.leaked()).toBe(false);
});

test("a lease the agent no longer knows is answered with what the runtime saw of it", async () => {
  let ended = false;
  const h = harness({ answers: {
    "screen.status": () => ({ ok: false, error: "[lease_unknown] No drive lease exists; it may have ended." }),
    "drive.status": () => ({ ok: true, result: { snapshot: JSON.stringify({ state: "idle", leases: ended ? [{ leaseId: LEASE, status: "expired", outcome: "expired", summary: "Lease expired after idle silence", releasedAt: "2026-12-10T16:42:53Z" }] : [] }) } }),
  } });
  await h.begin();
  ended = true;
  await h.send("GET", "/drive/status");
  // drive status dropped the secret, so this is the runtime's own answer. It is only for the caller with the token.
  expect(h.computer.heldLeaseIds()).toEqual([]);
  expect(await h.send("POST", "/screen/status", { leaseId: LEASE, screenId: "screen-1" })).toMatchObject({
    status: 410, body: { error: "lease_ended", retryable: false, ended: { status: "expired", summary: "Lease expired after idle silence" } },
  });
  expect((await h.send("POST", "/screen/status", { leaseId: LEASE, screenId: "screen-1", driveToken: "A".repeat(43) })).body.error).toBe("drive_token_mismatch");

  const h2 = harness({ answers: { "screen.status": () => ({ ok: false, error: "[lease_unknown] No drive lease exists; it may have ended." }) } });
  await h2.begin();
  const unknown = await h2.send("POST", "/screen/status", { leaseId: LEASE, screenId: "screen-1" });
  expect(unknown.status).toBe(410);
  expect(unknown.body.error).toBe("lease_unknown");
  expect(typeof unknown.body.begunSecondsAgo).toBe("number");
  expect(unknown.body.hint).toContain("forgets an ended lease");
  expect(h2.computer.heldLeaseIds()).toEqual([]);
});

test("capabilities reports ping build provenance, coalesces concurrent pings, and drops stale pings after close", async () => {
  let resolvePing!: (reply: { ok: boolean; result?: Record<string, string> }) => void;
  let closeListener: (() => void) | undefined;
  let pingCount = 0;
  const computer = createHostAgentComputer({
    call: async (method) => {
      if (method === "ping") {
        pingCount += 1;
        if (pingCount === 1) {
          return new Promise((resolve) => { resolvePing = resolve; });
        }
        return {
          ok: true,
          result: {
            methods: "drive.begin,drive.status,screen.open,screen.focus,pointer.click",
            bundlePath: "/Applications/Scout.app/Contents/Library/LoginItems/ScoutComputer.app",
            binaryMtimeMs: "1796000000000",
            pid: "4321",
            version: "0.8.4",
          },
        };
      }
      return { ok: true, result: {} };
    },
    onAgentClose: (listener) => { closeListener = listener; },
  });

  // Two concurrent cold /capabilities calls coalesce onto one ping.
  const first = computer.handle("GET /v1/host-agent/computer/capabilities", undefined);
  const second = computer.handle("GET /v1/host-agent/computer/capabilities", undefined);
  expect(pingCount).toBe(1);
  // Socket closes while the first ping is still in flight; its result must NOT poison the cache.
  closeListener?.();
  resolvePing({ ok: true, result: { methods: "drive.begin" } });
  await Promise.all([first, second]);

  // Next call must re-ping fresh (not use the stale pre-close method list) and expose agentBuild.
  const fresh = await computer.handle("GET /v1/host-agent/computer/capabilities", undefined);
  expect(pingCount).toBe(2);
  expect(fresh.status).toBe(200);
  expect(fresh.body).toMatchObject({
    reachable: true,
    leased: true,
    agentBuild: {
      bundlePath: "/Applications/Scout.app/Contents/Library/LoginItems/ScoutComputer.app",
      binaryMtimeMs: 1796000000000,
      pid: 4321,
      version: "0.8.4",
    },
  });
});

test("/screen/focus, windowLocal /click, and structured frame/crop on screenResult validate and forward cleanly", async () => {
  const h = harness({
    answers: {
      "screen.focus": () => ({ ok: true, result: { status: "focused", screenId: "screen-1", windowId: "7" } }),
      "screen.snapshot": () => ({
        ok: true,
        result: {
          status: "captured",
          path: "/agent/out/snap.png",
          frame: JSON.stringify({ x: 7304, y: 2443, width: 1392, height: 828 }),
          crop: JSON.stringify({ x: 24, y: 48, width: 1392, height: 828 }),
          scale: "2",
        },
      }),
      "pointer.click": () => ({ ok: true, result: { status: "clicked", delivery: "blink" } }),
      "pointer.scroll": () => ({ ok: true, result: { status: "scrolled" } }),
    },
  });
  await h.begin();

  const focused = await h.send("POST", "/screen/focus", { leaseId: LEASE, screenId: "screen-1", bundleId: "com.apple.Safari", windowId: 7 });
  expect(focused.status).toBe(200);
  expect(h.agentCalls().at(-1)).toMatchObject({ method: "screen.focus", params: { screenId: "screen-1", bundleId: "com.apple.Safari", windowId: "7" } });

  const snap = await h.send("POST", "/screen/snapshot", { leaseId: LEASE, screenId: "screen-1", windowId: 7 });
  expect(snap.status).toBe(200);
  expect(snap.body).toMatchObject({
    frame: { x: 7304, y: 2443, width: 1392, height: 828 },
    crop: { x: 24, y: 48, width: 1392, height: 828 },
    scale: "2",
  });

  const missingWindow = await h.send("POST", "/click", { leaseId: LEASE, x: 10, y: 20, coordinateSpace: "windowLocal" });
  expect(missingWindow.status).toBe(400);
  expect(missingWindow.body.error).toBe("invalid_params");

  const localClick = await h.send("POST", "/click", { leaseId: LEASE, clickCount: 2, button: "right", x: 10, y: 20, coordinateSpace: "windowLocal", windowId: 7 });
  expect(localClick.status).toBe(200);
  expect(h.agentCalls().at(-1)).toMatchObject({ method: "pointer.click", params: { clickCount: "2", button: "right", x: "10", y: "20", coordinateSpace: "windowLocal", windowId: "7" } });

  const missingScrollWindow = await h.send("POST", "/scroll", { leaseId: LEASE, x: 10, y: 20, deltaY: 120, coordinateSpace: "windowLocal" });
  expect(missingScrollWindow.status).toBe(400);
  expect(missingScrollWindow.body.error).toBe("invalid_params");

  const localScroll = await h.send("POST", "/scroll", { leaseId: LEASE, x: 10, y: 20, deltaY: 120, coordinateSpace: "windowLocal", windowId: 7 });
  expect(localScroll.status).toBe(200);
  expect(h.agentCalls().at(-1)).toMatchObject({ method: "pointer.scroll", params: { x: "10", y: "20", deltaY: "120", coordinateSpace: "windowLocal", windowId: "7" } });
});

test("runtime browser supervision leases reuse one lease per (driverId, profile), enforce 10m max + idle TTL + parallel cap, and roll back on screen.open failure", async () => {
  expect(BROWSER_LEASE_DEFAULTS).toEqual({ idleMs: 90_000, maxMs: 600_000, maxConcurrent: 4 });

  let clock = 1_000_000;
  let seq = 0;
  const h = harness({
    browserLease: { idleMs: 60_000, maxMs: 600_000, maxConcurrent: 2, now: () => clock },
    answers: {
      "drive.begin": (params) => {
        seq += 1;
        const leaseId = `drive_20261210_0000000${seq}`;
        return {
          ok: true,
          result: {
            status: "driving",
            consent: "active",
            leaseSecret: `${SECRET}-${seq}`,
            targets: params.targets ?? "",
            tiers: params.tiers ?? "",
            screen: "agent",
            lease: JSON.stringify({ leaseId, status: "driving" }),
          },
        };
      },
      "drive.touch": () => ({ ok: true, result: { status: "driving" } }),
      "screen.open": (params) => ({
        ok: true,
        result: { status: "open", screenId: `screen-${params.leaseId?.slice(-1)}`, originX: "2560", originY: "0", width: "1440", height: "900", pip: "on" },
      }),
      "screen.close": () => ({ ok: true, result: { status: "closed" } }),
      "drive.release": () => ({ ok: true, result: { status: "released" } }),
    },
  });

  // First acquire starts one lease + one screen.
  const first = await h.send("POST", "/browser-lease/acquire", {
    driverId: "scout-cli",
    profile: "agent-browser",
    targetBundleId: "com.google.Chrome",
    note: "Browsing 127.0.0.1:43122",
    pip: true,
  });
  expect(first.status).toBe(200);
  expect(first.body).toMatchObject({
    ok: true,
    reused: false,
    leaseId: "drive_20261210_00000001",
    screenId: "screen-1",
    windowBounds: { x: 2560, y: 0, width: 1440, height: 900 },
  });

  // Subsequent CLI calls for the same (driverId, profile) reuse the exact same lease & screen via drive.touch.
  clock += 10_000;
  const second = await h.send("POST", "/browser-lease/acquire", {
    driverId: "scout-cli",
    profile: "agent-browser",
    targetBundleId: "com.google.Chrome",
    note: "Capturing page screenshot",
  });
  expect(second.status).toBe(200);
  expect(second.body).toMatchObject({
    ok: true,
    reused: true,
    leaseId: "drive_20261210_00000001",
    screenId: "screen-1",
  });
  expect(h.agentCalls().filter((c) => c.method === "drive.begin")).toHaveLength(1);
  expect(h.agentCalls().filter((c) => c.method === "screen.open")).toHaveLength(1);
  expect(h.agentCalls().filter((c) => c.method === "drive.touch")).toHaveLength(1);

  // Distinct driverId gets slot 2/2; 3rd concurrent driver hits 429 browser_lease_limit.
  const other = await h.send("POST", "/browser-lease/acquire", {
    driverId: "scout-mcp",
    note: "Browsing docs",
  });
  expect(other.status).toBe(200);
  expect(other.body.leaseId).toBe("drive_20261210_00000002");

  const third = await h.send("POST", "/browser-lease/acquire", {
    driverId: "agent-three",
    note: "Blocked by cap",
  });
  expect(third.status).toBe(429);
  expect(third.body).toMatchObject({ error: "browser_lease_limit", limit: 2 });

  // Idle timeout sweeps scout-mcp (untouched for >= 60s), while keeping scout-cli alive if refreshed.
  clock += 30_000;
  await h.send("POST", "/browser-lease/note", { driverId: "scout-cli", profile: "agent-browser", note: "Still active" });
  clock += 35_000; // scout-mcp idle for 65s >= 60s; scout-cli idle for 35s < 60s
  const status = await h.send("GET", "/browser-lease/status");
  expect(status.status).toBe(200);
  expect(status.body.activeCount).toBe(1);
  expect((status.body.leases as Array<{ leaseId: string }>)[0]?.leaseId).toBe("drive_20261210_00000001");

  // Hard 10-minute max TTL expires scout-cli even if it was kept busy along the way.
  clock = 1_000_000 + 600_001;
  const afterMax = await h.send("GET", "/browser-lease/status");
  expect(afterMax.status).toBe(200);
  expect(afterMax.body.activeCount).toBe(0);
  expect(h.computer.heldLeaseIds()).toEqual([]);

  // Rollback when screen.open fails: drive.release is called immediately and no zombie lease remains.
  const failing = harness({
    browserLease: { idleMs: 60_000, maxMs: 600_000, maxConcurrent: 2 },
    answers: {
      "screen.open": () => ({ ok: false, error: "[helper_failed] No display slot available." }),
      "drive.release": () => ({ ok: true, result: { status: "released" } }),
    },
  });
  const failed = await failing.send("POST", "/browser-lease/acquire", {
    driverId: "scout-cli",
    note: "Browsing example.com",
  });
  expect(failed.status).toBe(502);
  expect(failing.agentCalls().some((c) => c.method === "drive.release" && c.params.summary === "screen_open_failed")).toBe(true);
  expect(failing.computer.heldLeaseIds()).toEqual([]);
});

test("an idle browser lease stays open while the operator has the screen, and never past its maximum", async () => {
  let clock = 1_000_000;
  let screen: HeldAgentReply = { ok: true, result: { status: "open", paused: "true" } };
  let statusDelay = 0;
  const h = harness({
    browserLease: { idleMs: 60_000, maxMs: 600_000, maxConcurrent: 2, now: () => clock },
    answers: {
      "drive.touch": () => ({ ok: true, result: { status: "driving" } }),
      "screen.open": () => ({ ok: true, result: { status: "open", screenId: "screen-1" } }),
      "screen.status": () => { clock += statusDelay; return screen; },
    },
  });
  const acquire = () => h.send("POST", "/browser-lease/acquire", { driverId: "scout-cli", note: "Browsing docs" });
  const active = async () => (await h.send("GET", "/browser-lease/status")).body.activeCount;
  const released = () => h.agentCalls().filter((c) => c.method === "drive.release").map((c) => c.params.summary);

  await acquire();
  for (let turn = 0; turn < 3; turn += 1) {
    clock += 61_000;
    expect(await active()).toBe(1);
  }
  // Handing back leaves the agent a whole idle window to resume.
  screen = { ok: true, result: { status: "open", paused: "false" } };
  clock += 59_000;
  expect(await active()).toBe(1);
  clock += 1_000;
  expect(await active()).toBe(0);
  expect(released()).toEqual(["idle_timeout"]);

  // A host that cannot answer is treated as idle, as before.
  await acquire();
  screen = { ok: false, error: "[lease_unknown] No drive lease exists; it may have ended." };
  clock += 61_000;
  expect(await active()).toBe(0);

  // An already expired lease must not issue another status request.
  screen = { ok: true, result: { status: "open", paused: "true" } };
  await acquire();
  const requests = () => h.agentCalls().filter(c => c.method === "screen.status").length;
  const beforeExpiry = requests();
  clock += 600_000;
  expect(await active()).toBe(0);
  expect(requests()).toBe(beforeExpiry);

  // Nor may a paused reply extend a lease past the deadline while we wait.
  await acquire();
  clock += 599_000;
  statusDelay = 1_000;
  expect(await active()).toBe(0);
  expect(released()).toEqual(["idle_timeout", "idle_timeout", "max_ttl_reached", "max_ttl_reached"]);
});

test("the idle timer itself asks before it closes a screen the operator has", async () => {
  let paused = "true";
  const h = harness({
    browserLease: { idleMs: 20, maxMs: 60_000, maxConcurrent: 2 },
    answers: {
      "screen.open": () => ({ ok: true, result: { status: "open", screenId: "screen-1" } }),
      "screen.status": () => ({ ok: true, result: { status: "open", paused } }),
    },
  });
  const count = (method: string) => h.agentCalls().filter((c) => c.method === method).length;
  const until = async (ready: () => boolean) => {
    const deadline = Date.now() + 2_000;
    while (!ready() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  };
  await h.send("POST", "/browser-lease/acquire", { driverId: "scout-cli", note: "Browsing docs" });
  await until(() => count("screen.status") >= 2);
  expect(count("screen.status")).toBeGreaterThanOrEqual(2);
  expect(count("drive.release")).toBe(0);
  paused = "false";
  await until(() => count("drive.release") === 1);
  expect(h.agentCalls().at(-1)).toMatchObject({ method: "drive.release", params: { summary: "idle_timeout" } });
});

test("reusing a browser lease honors operator pause and never re-acquires after operator stop", async () => {
  let seq = 0;
  let paused = "false";
  let touchReply: HeldAgentReply = { ok: true, result: { status: "driving" } };
  let driveStatusLeases: Array<Record<string, unknown>> = [];
  const h = harness({
    browserLease: { idleMs: 60_000, maxMs: 600_000, maxConcurrent: 2 },
    answers: {
      "drive.begin": (params) => {
        seq += 1;
        const leaseId = `drive_20261210_0000001${seq}`;
        return {
          ok: true,
          result: {
            status: "driving",
            consent: "active",
            leaseSecret: `${SECRET}-${seq}`,
            targets: params.targets ?? "",
            tiers: params.tiers ?? "",
            screen: "agent",
            lease: JSON.stringify({ leaseId, status: "driving" }),
          },
        };
      },
      "drive.touch": () => touchReply,
      "drive.status": () => ({ ok: true, result: { snapshot: JSON.stringify({ leases: driveStatusLeases }) } }),
      "screen.open": () => ({ ok: true, result: { status: "open", screenId: `screen-${seq}` } }),
      "screen.status": () => ({ ok: true, result: { status: "open", paused } }),
    },
  });

  const first = await h.send("POST", "/browser-lease/acquire", { driverId: "scout-cli", note: "Open page" });
  expect(first.status).toBe(200);
  expect(first.body.leaseId).toBe("drive_20261210_00000011");

  // Operator pauses the screen: reuse must refuse with screen_paused instead of acting.
  paused = "true";
  const whilePaused = await h.send("POST", "/browser-lease/acquire", { driverId: "scout-cli", note: "Click button" });
  expect(whilePaused.status).toBe(409);
  expect(whilePaused.body).toMatchObject({ error: "screen_paused", retryable: true, leaseId: "drive_20261210_00000011" });
  expect(h.agentCalls().filter((c) => c.method === "drive.begin")).toHaveLength(1);

  // Operator hands screen back: reuse works again.
  paused = "false";
  const resumed = await h.send("POST", "/browser-lease/acquire", { driverId: "scout-cli", note: "Click button" });
  expect(resumed.status).toBe(200);
  expect(resumed.body).toMatchObject({ ok: true, reused: true, leaseId: "drive_20261210_00000011" });

  // Operator stops the lease: drive.touch fails with generic error, drive.status reports operator_stop.
  // Acquire must drop the lease and return lease_stopped without calling drive.begin again.
  touchReply = { ok: false, error: "[lease_not_active] Lease is not active." };
  driveStatusLeases = [{ leaseId: "drive_20261210_00000011", status: "stopped", consent: "active", endReason: "operator_stop" }];
  const afterStop = await h.send("POST", "/browser-lease/acquire", { driverId: "scout-cli", note: "Click after stop" });
  expect(afterStop.status).toBe(403);
  expect(afterStop.body).toMatchObject({
    error: "lease_stopped",
    retryable: false,
    leaseId: "drive_20261210_00000011",
    ended: { endReason: "operator_stop" },
  });
  expect(h.agentCalls().filter((c) => c.method === "drive.begin")).toHaveLength(1);

  // By contrast, a non-operator ending like idle timeout still allows re-acquisition.
  touchReply = { ok: true, result: { status: "driving" } };
  const fresh = await h.send("POST", "/browser-lease/acquire", { driverId: "scout-cli", note: "Start again later" });
  expect(fresh.status).toBe(200);
  expect(fresh.body.leaseId).toBe("drive_20261210_00000012");
  touchReply = { ok: false, error: "[lease_not_active] Lease is not active." };
  driveStatusLeases = [{ leaseId: "drive_20261210_00000012", status: "ended", consent: "active", endReason: "idle" }];
  const afterIdle = await h.send("POST", "/browser-lease/acquire", { driverId: "scout-cli", note: "Resume after idle" });
  expect(afterIdle.status).toBe(200);
  expect(afterIdle.body).toMatchObject({ ok: true, reused: false, leaseId: "drive_20261210_00000013" });
});

test("operator stop survives intermediate note, drive status, idle sweep, and cap reconciliation before next acquire", async () => {
  let seq = 0;
  let clock = 1_000_000;
  let touchReply: HeldAgentReply = { ok: true, result: { status: "driving" } };
  let driveStatusLeases: Array<Record<string, unknown>> = [];
  const h = harness({
    browserLease: { idleMs: 60_000, maxMs: 600_000, maxConcurrent: 1, now: () => clock },
    answers: {
      "drive.begin": (params) => {
        seq += 1;
        const leaseId = `drive_20261210_0000002${seq}`;
        return {
          ok: true,
          result: {
            status: "driving",
            consent: "active",
            leaseSecret: `${SECRET}-${seq}`,
            targets: params.targets ?? "",
            tiers: params.tiers ?? "",
            screen: "agent",
            lease: JSON.stringify({ leaseId, status: "driving" }),
          },
        };
      },
      "drive.touch": () => touchReply,
      "drive.status": () => ({ ok: true, result: { snapshot: JSON.stringify({ leases: driveStatusLeases }) } }),
      "screen.open": () => ({ ok: true, result: { status: "open", screenId: `screen-${seq}` } }),
      "screen.status": () => ({ ok: true, result: { status: "open", paused: "false" } }),
    },
  });

  // 1) browserLeaseNote sees a failed touch after operator_stop -> next acquire still returns lease_stopped.
  const a1 = await h.send("POST", "/browser-lease/acquire", { driverId: "driver-note", note: "Open" });
  expect(a1.status).toBe(200);
  touchReply = { ok: false, error: "[lease_not_active] Lease is not active." };
  driveStatusLeases = [{ leaseId: a1.body.leaseId, status: "stopped", consent: "active", endReason: "operator_stop" }];
  const noteFail = await h.send("POST", "/browser-lease/note", { driverId: "driver-note", note: "Update note" });
  expect(noteFail.status).toBe(502);
  const afterNote = await h.send("POST", "/browser-lease/acquire", { driverId: "driver-note", note: "Next action" });
  expect(afterNote.status).toBe(403);
  expect(afterNote.body).toMatchObject({ error: "lease_stopped", retryable: false, leaseId: a1.body.leaseId });
  expect(h.agentCalls().filter((c) => c.method === "drive.begin")).toHaveLength(1);

  // 2) GET /drive/status observes operator_stop and clears held -> sweep drops lease -> next acquire returns lease_stopped.
  touchReply = { ok: true, result: { status: "driving" } };
  driveStatusLeases = [];
  const a2 = await h.send("POST", "/browser-lease/acquire", { driverId: "driver-status", note: "Open" });
  expect(a2.status).toBe(200);
  driveStatusLeases = [{ leaseId: a2.body.leaseId, status: "stopped", consent: "active", endReason: "operator_stop" }];
  const statusRes = await h.send("GET", "/drive/status");
  expect(statusRes.status).toBe(200);
  const afterStatus = await h.send("POST", "/browser-lease/acquire", { driverId: "driver-status", note: "Next action" });
  expect(afterStatus.status).toBe(403);
  expect(afterStatus.body).toMatchObject({ error: "lease_stopped", retryable: false, leaseId: a2.body.leaseId });
  expect(h.agentCalls().filter((c) => c.method === "drive.begin")).toHaveLength(2);

  // 3) Idle sweep sees operator_stop -> does not call drive.release(idle_timeout) and next acquire returns lease_stopped.
  driveStatusLeases = [];
  const a3 = await h.send("POST", "/browser-lease/acquire", { driverId: "driver-idle", note: "Open" });
  expect(a3.status).toBe(200);
  driveStatusLeases = [{ leaseId: a3.body.leaseId, status: "stopped", consent: "active", endReason: "operator_stop" }];
  const releasesBefore = h.agentCalls().filter((c) => c.method === "drive.release").length;
  clock += 61_000;
  const afterIdleSweep = await h.send("POST", "/browser-lease/acquire", { driverId: "driver-idle", note: "Next action" });
  expect(afterIdleSweep.status).toBe(403);
  expect(afterIdleSweep.body).toMatchObject({ error: "lease_stopped", retryable: false, leaseId: a3.body.leaseId });
  expect(h.agentCalls().filter((c) => c.method === "drive.release")).toHaveLength(releasesBefore);
  expect(h.agentCalls().filter((c) => c.method === "drive.begin")).toHaveLength(3);

  // 4) Lease-cap reconciliation drops another driver's stopped lease -> that driver's next acquire returns lease_stopped.
  driveStatusLeases = [];
  const a4 = await h.send("POST", "/browser-lease/acquire", { driverId: "driver-cap", note: "Open" });
  expect(a4.status).toBe(200);
  driveStatusLeases = [{ leaseId: a4.body.leaseId, status: "stopped", consent: "active", endReason: "operator_stop" }];
  const other = await h.send("POST", "/browser-lease/acquire", { driverId: "driver-other", note: "Other session" });
  expect(other.status).toBe(200);
  await h.send("POST", "/browser-lease/release", { driverId: "driver-other" });
  const afterCap = await h.send("POST", "/browser-lease/acquire", { driverId: "driver-cap", note: "Next action" });
  expect(afterCap.status).toBe(403);
  expect(afterCap.body).toMatchObject({ error: "lease_stopped", retryable: false, leaseId: a4.body.leaseId });
  expect(h.agentCalls().filter((c) => c.method === "drive.begin")).toHaveLength(5);

  // 5) After the 8s status retention window (driveStatusLeases is empty), touch errors and unlisted leases still refuse once.
  driveStatusLeases = [];
  const a5 = await h.send("POST", "/browser-lease/acquire", { driverId: "driver-forgotten", note: "Open" });
  expect(a5.status).toBe(200);
  touchReply = { ok: false, error: "[lease_stopped] Stopped by operator." };
  const afterStoppedCode = await h.send("POST", "/browser-lease/acquire", { driverId: "driver-forgotten", note: "Click after 10s" });
  expect(afterStoppedCode.status).toBe(403);
  expect(afterStoppedCode.body).toMatchObject({ error: "lease_stopped", retryable: false, leaseId: a5.body.leaseId });
  expect(h.agentCalls().filter((c) => c.method === "drive.begin")).toHaveLength(6);

  touchReply = { ok: true, result: { status: "driving" } };
  const a6 = await h.send("POST", "/browser-lease/acquire", { driverId: "driver-unknown", note: "Open" });
  expect(a6.status).toBe(200);
  touchReply = { ok: false, error: "[lease_unknown] Lease is no longer known." };
  const afterUnknown = await h.send("POST", "/browser-lease/acquire", { driverId: "driver-unknown", note: "Click after 10s" });
  expect(afterUnknown.status).toBe(403);
  expect(afterUnknown.body).toMatchObject({ error: "lease_ended", retryable: false, leaseId: a6.body.leaseId });
  expect(h.agentCalls().filter((c) => c.method === "drive.begin")).toHaveLength(7);

  // 6) Note fails with [lease_stopped] when status list is empty -> next acquire refuses with lease_stopped.
  touchReply = { ok: true, result: { status: "driving" } };
  const a7 = await h.send("POST", "/browser-lease/acquire", { driverId: "driver-note-empty", note: "Open" });
  expect(a7.status).toBe(200);
  touchReply = { ok: false, error: "[lease_stopped] Stopped by operator." };
  const noteStopped = await h.send("POST", "/browser-lease/note", { driverId: "driver-note-empty", note: "Update note" });
  expect(noteStopped.status).toBe(410);
  const afterNoteEmpty = await h.send("POST", "/browser-lease/acquire", { driverId: "driver-note-empty", note: "Click" });
  expect(afterNoteEmpty.status).toBe(403);
  expect(afterNoteEmpty.body).toMatchObject({ error: "lease_stopped", retryable: false, leaseId: a7.body.leaseId });
  expect(h.agentCalls().filter((c) => c.method === "drive.begin")).toHaveLength(8);

  // 7) Idle sweep after 8s retention window (driveStatusLeases is empty) still records an unknown ending and refuses once.
  touchReply = { ok: true, result: { status: "driving" } };
  driveStatusLeases = [];
  const a8 = await h.send("POST", "/browser-lease/acquire", { driverId: "driver-idle-empty", note: "Open" });
  expect(a8.status).toBe(200);
  clock += 61_000;
  const afterIdleEmpty = await h.send("POST", "/browser-lease/acquire", { driverId: "driver-idle-empty", note: "Click after 90s" });
  expect(afterIdleEmpty.status).toBe(403);
  expect(afterIdleEmpty.body).toMatchObject({ error: "lease_ended", retryable: false, leaseId: a8.body.leaseId });
  expect(h.agentCalls().filter((c) => c.method === "drive.begin")).toHaveLength(9);
});

test("concurrent browser-lease acquire re-acquires fresh lease if prior lease ended with a reacquirable reason", async () => {
  let seq = 0;
  let releaseBegin!: () => void;
  let beginCalls = 0;
  let touchReply: HeldAgentReply = { ok: false, error: "[lease_not_active] Lease is not active." };
  let driveStatusLeases: Array<Record<string, unknown>> = [];
  const h = harness({
    browserLease: { idleMs: 60_000, maxMs: 600_000, maxConcurrent: 2 },
    answers: {
      "drive.begin": async (params) => {
        seq += 1;
        beginCalls += 1;
        if (beginCalls === 1) {
          await new Promise<void>((resolve) => { releaseBegin = resolve; });
        }
        const leaseId = `drive_20261210_0000003${seq}`;
        return {
          ok: true,
          result: {
            status: "driving",
            consent: "active",
            leaseSecret: `${SECRET}-${seq}`,
            targets: params.targets ?? "",
            tiers: params.tiers ?? "",
            screen: "agent",
            lease: JSON.stringify({ leaseId, status: "driving" }),
          },
        };
      },
      "drive.touch": () => touchReply,
      "drive.status": () => ({ ok: true, result: { snapshot: JSON.stringify({ leases: driveStatusLeases }) } }),
      "screen.open": () => ({ ok: true, result: { status: "open", screenId: `screen-${seq}` } }),
      "screen.status": () => ({ ok: true, result: { status: "open", paused: "false" } }),
    },
  });

  const firstPromise = h.send("POST", "/browser-lease/acquire", { driverId: "driver-race", note: "First" });
  const secondPromise = h.send("POST", "/browser-lease/acquire", { driverId: "driver-race", note: "Second" });
  // Let the first acquire reach drive.begin, then report the first lease ended with a reacquirable reason.
  while (!releaseBegin) await new Promise((resolve) => setTimeout(resolve, 0));
  driveStatusLeases = [{ leaseId: "drive_20261210_00000031", status: "ended", consent: "active", endReason: "presence_unavailable" }];
  releaseBegin();
  const [first, second] = await Promise.all([firstPromise, secondPromise]);
  expect(first.status).toBe(200);
  expect(first.body.leaseId).toBe("drive_20261210_00000031");
  expect(second.status).toBe(200);
  expect(second.body).toMatchObject({ ok: true, reused: false, leaseId: "drive_20261210_00000032" });
  expect(beginCalls).toBe(2);
});

test("mesh computer RPC allowlist exposes the 41 remoteable routes and excludes all /allowances routes", () => {
  expect(MESH_COMPUTER_RPC_ALLOWED_ROUTES.size).toBe(41);
  for (const forbidden of [
    "GET /allowances",
    "POST /allowances/remove",
    "POST /allowances/remove-all",
    "POST /allowances/show",
  ]) {
    expect(MESH_COMPUTER_RPC_ALLOWED_ROUTES.has(forbidden), forbidden).toBe(false);
  }
  const allowedFullRoutes = [...MESH_COMPUTER_RPC_ALLOWED_ROUTES].map((route) => route.replace(" ", ` ${P}`));
  for (const fullRoute of allowedFullRoutes) {
    expect(HOST_AGENT_COMPUTER_ROUTES, fullRoute).toContain(fullRoute);
  }
});

test("POST /v1/mesh/computer/rpc enforces control-tier peer auth, allowlist, computerPolicy, and driveToken isolation", async () => {
  const calls: Array<{ method: string; params: Record<string, string> }> = [];
  let policy: ComputerPolicy = cloneDefaultComputerPolicy();
  const computer = createHostAgentComputer({
    policy: () => policy,
    call: async (method, params = {}) => {
      calls.push({ method, params });
      if (method === "ping") {
        return { ok: true, result: { methods: ALL_METHODS.join(",") } };
      }
      if (method === "drive.begin") {
        return {
          ok: true,
          result: {
            status: "driving",
            consent: "active",
            leaseSecret: SECRET,
            targets: params.targets ?? "",
            tiers: params.tiers ?? "",
            screen: params.screen ?? "",
            lease: JSON.stringify({ leaseId: LEASE, agent: params.agent, task: params.task, status: "driving" }),
          },
        };
      }
      return { ok: true, result: { status: "ok" } };
    },
  });

  const makeRouter = (service: typeof computer) => createBrokerHttpRouter({
    brokerService: {},
    host: "127.0.0.1",
    port: 1,
    nodeId: "node-local",
    meshId: "mesh-test",
    runtime: {},
    hostAgentComputer: service,
    attachments: {
      nodeId: "node-local",
      peerNode: (keyId: string) => (keyId === "key-peer-1" ? "node-peer-1" : keyId === "key-peer-blocked" ? "node-peer-blocked" : undefined),
    },
    webControl: new Proxy({}, { get() { throw new Error("no private web"); } }),
  } as unknown as BrokerHttpRouterDeps);

  const router = makeRouter(computer);
  async function sendRpc(
    body: unknown,
    extra: { headers?: Record<string, string>; transportContext?: unknown } = {},
    handle = router,
  ) {
    const request = new EventEmitter() as EventEmitter & Record<string, unknown>;
    Object.assign(request, {
      method: "POST",
      url: MESH_COMPUTER_RPC_PATH,
      headers: extra.headers ?? {},
      resume() {},
      destroy() {},
      transportContext: "transportContext" in extra
        ? extra.transportContext
        : { transport: "remote", peer: { keyId: "key-peer-1", tier: "control" } },
    });
    const reply = new Reply();
    const done = handle(request as never, reply as never);
    queueMicrotask(() => {
      request.emit("data", Buffer.from(JSON.stringify(body)));
      request.emit("end");
    });
    await done;
    return { status: reply.status, body: reply.body ? JSON.parse(reply.body) : null };
  }

  // 1. Refuse non-peer, unverified, observe-tier, guest, scoped, and browser-origin requests before touching the agent.
  for (const rejected of [
    { transportContext: undefined },
    { transportContext: local },
    { transportContext: { transport: "remote" } },
    { transportContext: { transport: "remote", peer: { keyId: "key-peer-1", tier: "observe" } } },
    { transportContext: { transport: "remote", peer: { keyId: "", tier: "control" } } },
    { transportContext: { transport: "remote", peer: { keyId: "key-peer-1", tier: "control" }, guest: { keyId: "g", grantId: "gr" } } },
    { transportContext: { transport: "remote", peer: { keyId: "key-peer-1", tier: "control" } }, headers: { origin: "https://example.invalid" } },
  ]) {
    const res = await sendRpc({ route: "GET /capabilities" }, rejected);
    expect(res, JSON.stringify(rejected)).toMatchObject({ status: 403, body: { error: "mesh_peer_required" } });
  }
  const scopedRejected = await sendRpc(
    { route: "GET /capabilities" },
    { transportContext: { transport: "remote", peer: { keyId: "key-peer-1", tier: "control" }, scoped: {} } },
  );
  expect(scopedRejected.status).toBe(403);

  // 2. Refuse all allowance routes, unknown routes, and path traversal with 403 route_not_allowed.
  for (const badRoute of [
    "GET /allowances",
    "POST /allowances/remove",
    "POST /allowances/remove-all",
    "POST /allowances/show",
    "POST /../allowances/show",
    "POST /v1/host-agent/computer/click",
    "POST /click?x=1",
    "POST /unknown",
    "DELETE /click",
  ]) {
    const res = await sendRpc({ route: badRoute, body: {} });
    expect(res, badRoute).toMatchObject({ status: 403, body: { error: "route_not_allowed" } });
  }
  expect(calls).toEqual([]);

  for (const policy of [undefined, () => { throw new Error("policy unavailable"); }]) {
    const unavailable = createHostAgentComputer({
      policy,
      call: async (method) => { calls.push({ method, params: {} }); return null; },
    });
    const denied = await sendRpc({ route: "GET /capabilities" }, {}, makeRouter(unavailable));
    expect(denied).toMatchObject({ status: 403, body: { error: "policy_denied" } });
    expect(calls).toEqual([]);
  }

  // 3. Default policy allows agent_screen for verified control-tier peer and ignores spoofed body.agent.
  const caps = await sendRpc({ route: "GET /capabilities" });
  expect(caps).toMatchObject({ status: 200, body: { status: 200, body: { reachable: true, leased: true } } });

  const begun = await sendRpc({
    route: "POST /drive/begin",
    body: { task: "Verify remote window", agent: "spoofed-local-agent", targets: ["agent-screen"], tiers: ["read", "act"], screen: "agent" },
  });
  expect(begun.status).toBe(200);
  expect(begun.body.status).toBe(200);
  const driveToken = begun.body.body.driveToken as string;
  expect(driveToken).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(JSON.stringify(begun.body)).not.toContain(SECRET);
  const beginCall = calls.find((c) => c.method === "drive.begin");
  expect(beginCall?.params.agent).toBe("peer:node-peer-1");

  // 4. Default policy denies live_desktop for remote peers.
  const deniedLive = await sendRpc({
    route: "POST /drive/begin",
    body: { task: "Touch live screen", targets: ["com.apple.Safari"], tiers: ["read"], screen: "live" },
  });
  expect(deniedLive.status).toBe(200);
  expect(deniedLive.body).toMatchObject({
    status: 403,
    body: { error: "computer_policy_denied", agent: "peer:node-peer-1", capability: "live_desktop", identityVerified: true },
  });

  // 5. driveToken isolation works identically over mesh RPC.
  const missingToken = await sendRpc({ route: "POST /click", body: { leaseId: LEASE, x: 10, y: 20 } });
  expect(missingToken).toMatchObject({ status: 200, body: { status: 403, body: { error: "drive_token_required" } } });
  const wrongToken = await sendRpc({ route: "POST /click", body: { leaseId: LEASE, driveToken: "x".repeat(43), x: 10, y: 20 } });
  expect(wrongToken).toMatchObject({ status: 200, body: { status: 403, body: { error: "drive_token_mismatch" } } });
  const okClick = await sendRpc({ route: "POST /click", body: { leaseId: LEASE, driveToken, x: 10, y: 20 } });
  expect(okClick).toMatchObject({ status: 200, body: { status: 200, body: { status: "ok", leaseId: LEASE } } });
  expect(JSON.stringify(okClick.body)).not.toContain(SECRET);
  expect(JSON.stringify(okClick.body)).not.toContain(driveToken);

  // 6. Explicit allow and deny rules in computerPolicy govern peer:<nodeId>.
  policy = applyComputerPolicyChange(policy, {
    upsertRule: { agent: "peer:node-peer-1", effect: "allow", capabilities: ["live_desktop"] },
  });
  policy = applyComputerPolicyChange(policy, {
    upsertRule: { agent: "peer:node-peer-blocked", effect: "deny", capabilities: ["agent_screen", "live_desktop"] },
  });

  const allowedLive = await sendRpc({
    route: "POST /drive/begin",
    body: { task: "Allowed live screen", targets: ["com.apple.Safari"], tiers: ["read"], screen: "live" },
  });
  expect(allowedLive).toMatchObject({ status: 200, body: { status: 200, body: { leaseId: LEASE, screen: "live" } } });

  const blockedPeer = await sendRpc(
    { route: "GET /capabilities" },
    { transportContext: { transport: "remote", peer: { keyId: "key-peer-blocked", tier: "control" } } },
  );
  expect(blockedPeer).toMatchObject({
    status: 200,
    body: { status: 403, body: { error: "computer_policy_denied", agent: "peer:node-peer-blocked", capability: "agent_screen" } },
  });

  // 7. Unmapped peer keyId falls back to peer:<keyId> identity cleanly.
  policy = applyComputerPolicyChange(policy, {
    upsertRule: { agent: "peer:key-unmapped", effect: "deny", capabilities: ["agent_screen"] },
  });
  const unmappedPeer = await sendRpc(
    { route: "GET /capabilities" },
    { transportContext: { transport: "remote", peer: { keyId: "key-unmapped", tier: "control" } } },
  );
  expect(unmappedPeer).toMatchObject({
    status: 200,
    body: { status: 403, body: { error: "computer_policy_denied", agent: "peer:key-unmapped" } },
  });
});

test("POST /v1/hosts/computer/rpc resolves local and remote mesh peers and maps resolution/forwarding failures", async () => {
  const forwardedCalls: Array<{ brokerUrl: string; payload: { route: string; body?: Record<string, unknown> }; timeoutMs: number }> = [];
  let forwardImpl: (
    brokerUrl: string,
    payload: { route: string; body?: Record<string, unknown> },
    options: { timeoutMs: number },
  ) => Promise<{ status: number; body: unknown }> = async (brokerUrl, payload, options) => {
    forwardedCalls.push({ brokerUrl, payload, timeoutMs: options.timeoutMs });
    return { status: 200, body: { reachable: true, leased: true, methods: ["windows.order"] } };
  };

  const localNode = { id: "node-local", meshId: "mesh-test", name: "local-host", hostName: "local-host.local", endpoints: [], lastSeenAt: 1 };
  const trustedPeerNode = { id: "node-peer-1", meshId: "mesh-test", name: "remote-mac", hostName: "remote-mac.local", brokerUrl: "https://peer-1.example:43110", endpoints: [], lastSeenAt: 1 };
  const untrustedNode = { id: "node-untrusted", meshId: "mesh-test", name: "untrusted-mac", hostName: "untrusted-mac.local", brokerUrl: "https://untrusted.example:43110", endpoints: [], lastSeenAt: 1 };
  const offlinePeerNode = { id: "node-offline", meshId: "mesh-test", name: "offline-mac", hostName: "offline-mac.local", endpoints: [], lastSeenAt: 1 };
  const dupA = { id: "node-dup-a", meshId: "mesh-test", name: "shared-name", hostName: "dup-a.local", brokerUrl: "https://dup-a.example:43110", endpoints: [], lastSeenAt: 1 };
  const dupB = { id: "node-dup-b", meshId: "mesh-test", name: "shared-name", hostName: "dup-b.local", brokerUrl: "https://dup-b.example:43110", endpoints: [], lastSeenAt: 1 };

  const computer = createHostAgentComputer({
    call: async (method) => method === "ping"
      ? { ok: true, result: { methods: ALL_METHODS.join(",") } }
      : { ok: true, result: { status: "ok", windows: "[]" } },
  });

  const router = createBrokerHttpRouter({
    brokerService: {},
    host: "127.0.0.1",
    port: 1,
    nodeId: "node-local",
    meshId: "mesh-test",
    runtime: {
      snapshot: () => ({
        nodes: {
          [localNode.id]: localNode,
          [trustedPeerNode.id]: trustedPeerNode,
          [untrustedNode.id]: untrustedNode,
          [offlinePeerNode.id]: offlinePeerNode,
          [dupA.id]: dupA,
          [dupB.id]: dupB,
        },
      }),
    },
    meshTrust: {
      peers: {
        listTrustedPeers: () => [
          { keyId: "k1", nodeId: "node-peer-1", tier: "control" },
          { keyId: "k2", nodeId: "node-offline", tier: "control" },
          { keyId: "k3", nodeId: "node-dup-a", tier: "control" },
          { keyId: "k4", nodeId: "node-dup-b", tier: "control" },
        ],
        trustedPeer: () => undefined,
      },
    },
    hostAgentComputer: computer,
    hostComputerProxy: {
      forwardPeerRpc: (brokerUrl, payload, options) => forwardImpl(brokerUrl, payload, options),
    },
    webControl: new Proxy({}, { get() { throw new Error("no private web"); } }),
  } as unknown as BrokerHttpRouterDeps);

  async function sendHostRpc(
    body: unknown,
    extra: { headers?: Record<string, string>; transportContext?: unknown } = {},
  ) {
    const request = new EventEmitter() as EventEmitter & Record<string, unknown>;
    Object.assign(request, {
      method: "POST",
      url: HOSTS_COMPUTER_RPC_PATH,
      headers: extra.headers ?? {},
      resume() {},
      destroy() {},
      transportContext: "transportContext" in extra ? extra.transportContext : local,
    });
    const reply = new Reply();
    const done = router(request as never, reply as never);
    queueMicrotask(() => {
      request.emit("data", Buffer.from(JSON.stringify(body)));
      request.emit("end");
    });
    await done;
    return { status: reply.status, body: reply.body ? JSON.parse(reply.body) : null };
  }

  // 1. Strictly local-only transport gate.
  for (const refused of [
    { transportContext: { transport: "remote", peer: { keyId: "k1", tier: "control" } } },
    { transportContext: { transport: "loopback", guest: { keyId: "g", grantId: "gr" } } },
    { transportContext: local, headers: { origin: "https://example.invalid" } },
  ]) {
    expect(await sendHostRpc({ host: "local-host", route: "GET /capabilities" }, refused)).toEqual({ status: 403, body: { error: "local_only" } });
  }

  // 2. Disallowed routes are refused before host resolution.
  expect(await sendHostRpc({ host: "remote-mac", route: "GET /allowances" })).toMatchObject({
    status: 403,
    body: { error: "route_not_allowed" },
  });

  // 3. Local host resolves symmetrically and executes against local HostAgentComputer.
  const localCaps = await sendHostRpc({ host: "local-host", route: "GET /capabilities" });
  expect(localCaps).toMatchObject({ status: 200, body: { status: 200, body: { reachable: true, leased: true } } });
  expect(forwardedCalls).toHaveLength(0);

  // 4. Trusted reachable peer forwards to /v1/mesh/computer/rpc with clamped timeoutMs.
  const peerCaps = await sendHostRpc({ host: "remote-mac", route: "GET /capabilities", timeoutMs: 120_000 });
  expect(peerCaps).toEqual({ status: 200, body: { status: 200, body: { reachable: true, leased: true, methods: ["windows.order"] } } });
  expect(forwardedCalls.at(-1)).toEqual({
    brokerUrl: "https://peer-1.example:43110",
    payload: { route: "GET /capabilities" },
    timeoutMs: 60_000,
  });

  const peerClick = await sendHostRpc({ host: "remote-mac", route: "POST /windows/order", body: {}, timeoutMs: 250 });
  expect(peerClick.status).toBe(200);
  expect(forwardedCalls.at(-1)).toEqual({
    brokerUrl: "https://peer-1.example:43110",
    payload: { route: "POST /windows/order", body: {} },
    timeoutMs: 1_000,
  });

  // 5. Resolution failure mappings: unknown (400), ambiguous (400), not_trusted (403), unreachable (503).
  expect(await sendHostRpc({ host: "no-such-host", route: "GET /capabilities" })).toMatchObject({ status: 400, body: { error: "host_unknown" } });
  expect(await sendHostRpc({ host: "shared-name", route: "GET /capabilities" })).toMatchObject({ status: 400, body: { error: "host_ambiguous" } });
  expect(await sendHostRpc({ host: "untrusted-mac", route: "GET /capabilities" })).toMatchObject({ status: 403, body: { error: "host_not_trusted" } });
  expect(await sendHostRpc({ host: "offline-mac", route: "GET /capabilities" })).toMatchObject({ status: 503, body: { error: "host_unreachable" } });

  // 6. Forwarding error mappings: timeout (504), rejected (403), unsupported (503), unreachable (503).
  forwardImpl = async () => { throw new PeerTimeoutError("timed out", "https://peer-1.example:43110"); };
  expect(await sendHostRpc({ host: "remote-mac", route: "GET /capabilities" })).toMatchObject({ status: 504, body: { error: "peer_timeout", retryable: true } });

  forwardImpl = async () => { throw new Error("/v1/mesh/computer/rpc returned 403: forbidden"); };
  expect(await sendHostRpc({ host: "remote-mac", route: "GET /capabilities" })).toMatchObject({ status: 403, body: { error: "peer_rejected" } });

  forwardImpl = async () => { throw new Error("/v1/mesh/computer/rpc returned 404: not found"); };
  expect(await sendHostRpc({ host: "remote-mac", route: "GET /capabilities" })).toMatchObject({ status: 503, body: { error: "peer_computer_rpc_unsupported" } });

  forwardImpl = async () => { throw new Error("connect ECONNREFUSED"); };
  expect(await sendHostRpc({ host: "remote-mac", route: "GET /capabilities" })).toMatchObject({ status: 503, body: { error: "peer_unreachable", retryable: true } });
});

const endedRow = (leaseId: string, status: string, consent: string, endReason: string) =>
  ({ leaseId, status, consent, endReason, outcome: status, releasedAt: "2026-12-30T10:00:00Z" });
const snapshotOf = (leases: unknown[]): HeldAgentReply => ({ ok: true, result: { snapshot: JSON.stringify({ state: "driving", leases }) } });

test("a quiet live lease behind 64 newer ended ones is still listed, and a cut list says so", async () => {
  // The host sorts by activity: the live lease is last.
  const newer = Array.from({ length: 64 }, (_, index) => endedRow(`drive_other_${String(index).padStart(8, "0")}`, "done", "active", "released"));
  const h = harness({ answers: { "drive.status": snapshotOf([...newer, { leaseId: LEASE, status: "driving", consent: "active" }]) } });
  await h.begin();
  const { body } = await h.send("GET", "/drive/status");
  expect(body.leases).toHaveLength(HOST_AGENT_COMPUTER_LIMITS.leases);
  expect(body.leases.at(-1)).toMatchObject({ leaseId: LEASE, status: "driving", held: true });
  expect(body).toMatchObject({ incomplete: true, omitted: 1 });

  const whole = harness({ answers: { "drive.status": snapshotOf(newer) } });
  const all = (await whole.send("GET", "/drive/status")).body;
  expect(all.leases).toHaveLength(64);
  expect(all).not.toHaveProperty("incomplete");
});

test("the reason a lease ended outlives the host's own record, for the caller that began it", async () => {
  let rows: unknown[] = [endedRow(LEASE, "cancelled", "active", "operator_stop")];
  const h = harness({ answers: { "drive.status": () => snapshotOf(rows) } });
  await h.begin();
  expect((await h.send("GET", "/drive/status")).body.leases[0]).toMatchObject({ status: "cancelled", endReason: "operator_stop", held: false });
  rows = [];
  expect((await h.send("GET", "/drive/status")).body).toMatchObject({ leases: [], recentlyEnded: [{ leaseId: LEASE, endReason: "operator_stop" }] });
  const act = await h.send("POST", "/click", { leaseId: LEASE, x: 1, y: 1 });
  expect(act).toMatchObject({ status: 410, body: { error: "lease_stopped", retryable: false } });
  expect(JSON.stringify(act.body)).not.toMatch(/begin a/i);

  // The host's own wording after Stop offers a new lease. The runtime does not pass that on.
  const stopped = harness({ answers: { "pointer.click": { ok: false, error: "[lease_stopped] The operator stopped this lease. Begin a new one if the task still needs it." } } });
  await stopped.begin();
  for (let turn = 0; turn < 2; turn += 1) {
    const answer = await stopped.send("POST", "/click", { leaseId: LEASE, x: 1, y: 1 });
    expect(answer).toMatchObject({ status: 410, body: { error: "lease_stopped", retryable: false } });
    expect(JSON.stringify(answer.body)).not.toMatch(/begin a/i);
  }
});

for (const [name, row, error] of [
  ["refused", endedRow(LEASE, "cancelled", "refused", "consent_refused"), "consent_denied"],
  ["stopped before an answer", endedRow(LEASE, "cancelled", "refused", "operator_stop"), "consent_denied"],
  ["left unanswered until it expired", endedRow(LEASE, "expired", "expired", "consent_expired"), "lease_ended"],
  ["approved and then stopped", endedRow(LEASE, "cancelled", "active", "operator_stop"), "consent_denied"],
] as const) {
  test(`a browser lease the operator ${name} opens no screen and says what happened`, async () => {
    const h = harness({ answers: {
      "drive.begin": { ok: true, result: { status: "pending", consent: "pending", leaseSecret: SECRET, lease: JSON.stringify({ leaseId: LEASE, status: "pending" }) } },
      "drive.status": snapshotOf([row]),
    } });
    const answer = await h.send("POST", "/browser-lease/acquire", { driverId: "scout-cli", note: "Browsing docs", consentWaitMs: 5_000 });
    expect(answer).toMatchObject({ status: 403, body: { error, retryable: false, ended: { endReason: row.endReason } } });
    expect(h.agentCalls().some((call) => call.method === "screen.open")).toBe(false);
    expect(h.computer.heldLeaseIds()).toEqual([]);
  });
}
