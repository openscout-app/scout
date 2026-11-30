import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";

import { createBrokerHttpRouter, type BrokerHttpRouterDeps } from "./broker-http-router.js";
import { focusHostAgentTerminal, readHostAgentTerminals, type HostAgentTerminalsDeps } from "./broker-host-agent-terminals.js";
import type { HostAgentFocusResult, HostAgentTerminalsResult } from "./in-place/computer-agent-composer.js";
import { meshRouteMatrixEntries } from "./mesh-route-matrix.js";

const listPath = "/v1/host-agent/terminals", focusPath = "/v1/host-agent/terminals/focus";
const terminal = { app: "com.apple.Terminal", tty: "ttys003", windowTitle: "win", tabTitle: "tab", windowIndex: 1, isFrontTab: true, pid: 501 };
const focused = { bundleId: "com.apple.Terminal", tty: "ttys003", windowTitle: "win", tabTitle: "tab", isFrontTab: true, pid: 501 };
const listOk: HostAgentTerminalsResult = { kind: "ok", terminals: [terminal], count: 1, truncated: false };
const focusOk: HostAgentFocusResult = { kind: "ok", focused };
const local = { transport: "loopback" };

class Reply extends EventEmitter {
  status = 0; body = ""; writableEnded = false;
  writeHead(status: number) { this.status = status; }
  end(body = "") { this.body += body; this.writableEnded = true; }
}

function harness(results: { list?: HostAgentTerminalsResult; focus?: HostAgentFocusResult } = {}) {
  const calls: Array<{ op: "list" } | { op: "focus"; tty: string }> = [];
  const hostAgentTerminals: HostAgentTerminalsDeps = {
    list: async () => { calls.push({ op: "list" }); return results.list ?? listOk; },
    focus: async (tty) => { calls.push({ op: "focus", tty }); return results.focus ?? focusOk; },
  };
  const route = createBrokerHttpRouter({ brokerService: {}, host: "local", port: 1, nodeId: "node-test", runtime: {}, hostAgentTerminals,
    webControl: new Proxy({}, { get() { throw new Error("no private web"); } }),
  } as unknown as BrokerHttpRouterDeps);
  async function send(method: string, url: string, options: { body?: string; headers?: Record<string, string>; transportContext?: unknown } = {}) {
    const request = new EventEmitter() as EventEmitter & Record<string, unknown>;
    Object.assign(request, { method, url, headers: options.headers ?? {}, resume() {}, destroy() {},
      ...("transportContext" in options ? { transportContext: options.transportContext } : {}) });
    const reply = new Reply();
    const done = route(request as never, reply as never);
    queueMicrotask(() => { if (options.body !== undefined) request.emit("data", Buffer.from(options.body)); request.emit("end"); });
    await done;
    return { status: reply.status, body: reply.body ? JSON.parse(reply.body) : null };
  }
  return { calls, send };
}

test("GET lists the terminals the agent reports", async () => {
  const h = harness();
  expect(await h.send("GET", listPath, { transportContext: local })).toEqual({ status: 200, body: { terminals: [terminal], count: 1, truncated: false } });
  expect(await h.send("GET", listPath, { transportContext: { transport: "unix-socket" } })).toMatchObject({ status: 200 });
  expect(h.calls).toEqual([{ op: "list" }, { op: "list" }]);
});

test("GET maps each agent failure to its own error", async () => {
  expect(await harness({ list: { kind: "unreachable" } }).send("GET", listPath, { transportContext: local }))
    .toMatchObject({ status: 503, body: { error: "host_agent_unavailable" } });
  expect(await harness({ list: { kind: "unsupported", method: "terminals.list" } }).send("GET", listPath, { transportContext: local }))
    .toEqual({ status: 503, body: { error: "host_agent_unsupported", detail: "This Scout Computer predates terminals.list; update it." } });
  expect(await harness({ list: { kind: "agent_error", message: "refused" } }).send("GET", listPath, { transportContext: local }))
    .toEqual({ status: 502, body: { error: "host_agent_error", detail: "refused" } });
});

test("POST focuses the tab for the tty in the body and nothing else in it", async () => {
  const h = harness();
  expect(await h.send("POST", focusPath, { transportContext: local, body: JSON.stringify({ tty: "ttys003", bundleId: "com.apple.finder", title: "x" }) }))
    .toEqual({ status: 200, body: { focused } });
  expect(h.calls).toEqual([{ op: "focus", tty: "ttys003" }]);
});

test("POST never answers 200 for a focus that did not happen", async () => {
  const body = JSON.stringify({ tty: "ttys003" });
  const cases: Array<[HostAgentFocusResult, number, string]> = [
    [{ kind: "invalid_tty" }, 400, "invalid_tty"],
    [{ kind: "not_found", message: "No Terminal or iTerm2 tab owns /dev/ttys003." }, 404, "terminal_not_found"],
    [{ kind: "unreachable" }, 503, "host_agent_unavailable"],
    [{ kind: "unsupported", method: "window.focus" }, 503, "host_agent_unsupported"],
    [{ kind: "agent_error", message: "refused" }, 502, "host_agent_error"],
  ];
  for (const [focus, status, error] of cases) {
    const answer = await harness({ focus }).send("POST", focusPath, { transportContext: local, body });
    expect(answer.status).toBe(status); expect(answer.body.error).toBe(error); expect(answer.body.focused).toBeUndefined();
  }
});

test("POST refuses a body without a string tty before asking the agent", async () => {
  const h = harness();
  for (const body of [undefined, "{}", "[]", "null", "\"ttys003\"", JSON.stringify({ tty: 3 }), JSON.stringify({ tty: null }), JSON.stringify({ bundleId: "com.apple.Terminal", title: "x" })]) {
    expect(await h.send("POST", focusPath, { transportContext: local, body })).toMatchObject({ status: 400, body: { error: "invalid_tty" } });
  }
  expect((await h.send("POST", focusPath, { transportContext: local, body: "{not json" })).status).toBe(400);
  expect((await h.send("POST", focusPath, { transportContext: local, body: JSON.stringify({ tty: "ttys003", pad: "x".repeat(2048) }) })).status).toBe(413);
  expect(h.calls).toEqual([]);
});

test("the default focus validates the tty in core, so a bad one needs no agent", async () => {
  for (const tty of ["", "pts/3", "ttys003;id", "com.apple.Terminal"]) {
    expect(await focusHostAgentTerminal({}, { tty })).toMatchObject({ status: 400, body: { error: "invalid_tty" } });
  }
  expect(await readHostAgentTerminals({ list: async () => listOk })).toMatchObject({ status: 200 });
});

test("both routes answer only an identified local caller", async () => {
  const h = harness();
  const refused: Array<{ headers?: Record<string, string>; transportContext?: unknown }> = [
    {}, // never crossed the gate: no context cannot authorize a desktop action
    { transportContext: undefined },
    { transportContext: { transport: "remote" } },
    { transportContext: { transport: "remote", peer: { nodeId: "peer" } } },
    { transportContext: { transport: "loopback", guest: {} } },
    { transportContext: { transport: "loopback", scoped: {} } },
    { transportContext: { transport: "unix-socket", guest: {} } },
    { transportContext: local, headers: { origin: "https://example.invalid" } },
    { transportContext: local, headers: { origin: "http://127.0.0.1:3000" } },
    { transportContext: local, headers: { "x-openscout-forwarded-node-id": "remote" } },
  ];
  for (const options of refused) {
    expect((await h.send("GET", listPath, options)).status).toBe(403);
    expect((await h.send("POST", focusPath, { ...options, body: JSON.stringify({ tty: "ttys003" }) })).status).toBe(403);
  }
  expect(await h.send("GET", listPath, { transportContext: { transport: "remote" } })).toEqual({ status: 403, body: { error: "local_only" } });
  expect(await h.send("POST", focusPath, { transportContext: { transport: "remote" }, body: "{}" })).toEqual({ status: 403, body: { error: "local_only" } });
  expect(h.calls).toEqual([]);
  expect(meshRouteMatrixEntries()[`GET ${listPath}`]).toBe("local");
  expect(meshRouteMatrixEntries()[`POST ${focusPath}`]).toBe("local");
});
