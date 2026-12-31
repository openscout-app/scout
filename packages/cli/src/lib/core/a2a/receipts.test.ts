import { required } from "../../shared/errors.ts";
import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createScoutCommandContext } from "../../../cli/context.ts";
import { runAddressCommand } from "../../../cli/commands/address.ts";
import { runAskCommand } from "../../../cli/commands/ask.ts";
import { runStatusCommand } from "../../../cli/commands/status.ts";
import { runWaitCommand } from "../../../cli/commands/wait.ts";
import { saveRemoteTask } from "./receipts.ts";

function respondFakeSpineBroker(
  url: URL,
  data: {
    flights?: Record<string, Record<string, unknown>>;
    invocations?: Record<string, Record<string, unknown>>;
  } = {},
): Response | null {
  const head = {
    nodeId: "local-node",
    storeId: "store-test",
    storeEpoch: 1,
    seq: 1,
    minSeq: 1,
    schemaVersion: 1,
  };
  const headers = {
    "Content-Type": "application/json; charset=utf-8",
    "Scout-Seq": String(head.seq),
    "Scout-Store": `${head.storeId}:${head.storeEpoch}`,
  };
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers });
  const flights = Object.values(data.flights ?? {});
  const invocations = Object.values(data.invocations ?? {});

  if (url.pathname === "/v1/spine/head") return json(head);
  if (url.pathname === "/v1/spine/nodes") {
    return json({
      collection: "node",
      items: [{ id: head.nodeId, meshId: "mesh-test", name: "local", advertiseScope: "local", registeredAt: 1 }],
      nextCursor: null,
      hasMore: false,
      head,
    });
  }
  if (url.pathname === "/v1/spine/flight") {
    const state = url.searchParams.get("state");
    const items = state ? flights.filter((item) => item.state === state) : flights;
    return json({ collection: "flight", items, nextCursor: null, hasMore: false, head });
  }
  if (url.pathname.startsWith("/v1/spine/flight/")) {
    const id = decodeURIComponent(url.pathname.slice("/v1/spine/flight/".length));
    const record = data.flights?.[id];
    return record
      ? json({ collection: "flight", id, record, head })
      : json({ error: "not_found", message: `flight/${id} not found.` }, 404);
  }
  if (url.pathname === "/v1/spine/invocation") {
    return json({ collection: "invocation", items: invocations, nextCursor: null, hasMore: false, head });
  }
  if (url.pathname.startsWith("/v1/spine/invocation/")) {
    const id = decodeURIComponent(url.pathname.slice("/v1/spine/invocation/".length));
    const record = data.invocations?.[id];
    return record
      ? json({ collection: "invocation", id, record, head })
      : json({ error: "not_found", message: `invocation/${id} not found.` }, 404);
  }
  const emptyCollections = new Set(["/v1/spine/actor", "/v1/spine/endpoint", "/v1/spine/conversation", "/v1/spine/member", "/v1/spine/message"]);
  if (emptyCollections.has(url.pathname)) {
    const collection = url.pathname.slice("/v1/spine/".length);
    return json({ collection, items: [], nextCursor: null, hasMore: false, head });
  }
  if (url.pathname === "/v1/collaboration/records") {
    return Response.json([]);
  }
  return null;
}

test("remote ask → status → wait uses one send and an instance-local credential-free receipt", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scout-remote-receipts-"));
  const path = join(dir, "a2a-remote-tasks.json");
  const calls: string[] = [];
  const token = "osa2a_test_secret";
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== "Bearer " + token) return new Response(null, { status: 401 });
      const rpc = await request.json() as { method: string; params: { id?: string } };
      calls.push(rpc.method);
      if (rpc.method === "GetTask" && rpc.params.id !== "task-42") return new Response(null, { status: 400 });
      const state = calls.length === 3 ? "TASK_STATE_COMPLETED" : "TASK_STATE_WORKING";
      const task = { id: "task-42", contextId: "ctx", status: { state },
        artifacts: [{ parts: [{ text: "private output" }] }] };
      return Response.json({ result: rpc.method === "SendMessage" ? { task } : task });
    },
  });
  const emptyBroker = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const spine = respondFakeSpineBroker(url);
      if (spine) return spine;
      return new Response("not found", { status: 404 });
    },
  });
  const previousBrokerUrl = process.env.OPENSCOUT_BROKER_URL;
  process.env.OPENSCOUT_BROKER_URL = emptyBroker.url.origin;
  try {
    const env: NodeJS.ProcessEnv = { OPENSCOUT_STATE_DIR: dir, OPENSCOUT_AGENT: "test-peer", OPENSCOUT_BROKER_URL: emptyBroker.url.origin };
    const lines: string[] = [];
    const context = (outputMode: "plain" | "json") => createScoutCommandContext({ env, outputMode, stdout: line => lines.push(line) });
    await runAskCommand(context("json"), [server.url.href, "--a2a-token", token, "private question"]);
    expect(JSON.parse(required(lines.pop(), "lines"))).toMatchObject({ transport: "a2a", taskId: "task-42", timedOut: false,
      outputText: "private output", nextAction: "scout wait a2a:task-42" });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(path, "utf8")).not.toMatch(/private|osa2a_/);
    env.OPENSCOUT_A2A_TOKEN = token;
    await expect(runWaitCommand(context("json"), ["a2a:task-42"])).rejects.toThrow(/OPENSCOUT_A2A_TOKEN_ORIGIN/);
    env.OPENSCOUT_A2A_TOKEN_ORIGIN = server.url.origin;
    await runStatusCommand(context("plain"), ["a2a:task-42"]);
    expect(lines.pop()).toMatch(/task-42.*state=TASK_STATE_WORKING\nprivate output\nNext: scout wait a2a:task-42/);
    await runWaitCommand(context("json"), ["task-42"]);
    expect(JSON.parse(required(lines.pop(), "lines"))).toMatchObject({ state: "TASK_STATE_COMPLETED", nextAction: null });
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject([{ state: "TASK_STATE_COMPLETED" }]);
    expect(calls).toEqual(["SendMessage", "GetTask", "GetTask"]);
  } finally {
    if (previousBrokerUrl === undefined) delete process.env.OPENSCOUT_BROKER_URL;
    else process.env.OPENSCOUT_BROKER_URL = previousBrokerUrl;
    emptyBroker.stop(true);
    server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("saveRemoteTask rejects whitespace-padded or effective bearer tokens and recovers stale pending locks", () => {
  const dir = mkdtempSync(join(tmpdir(), "scout-remote-receipt-guard-"));
  const ledgerPath = join(dir, "a2a-remote-tasks.json");
  const pendingPath = `${ledgerPath}.pending`;
  try {
    const baseResult = {
      ok: true,
      targetUrl: "https://a2a.openscout.app/@alice/reviewer",
      taskId: "opaque_secret_reflected",
      contextId: null,
      state: "TASK_STATE_WORKING" as const,
      outputText: null,
      timedOut: false,
    };

    // Whitespace-padded env token reflected in taskId must fail closed.
    expect(() => saveRemoteTask(
      { OPENSCOUT_STATE_DIR: dir, OPENSCOUT_A2A_TOKEN: "  opaque_secret_reflected  " },
      baseResult,
      "peer",
    )).toThrow(/Unsafe remote receipt identifiers/);
    expect(existsSync(ledgerPath)).toBe(false);

    // Effective exchanged bearer token passed via secretTokens must fail closed.
    expect(() => saveRemoteTask(
      { OPENSCOUT_STATE_DIR: dir },
      { ...baseResult, taskId: "task-safe", contextId: "wag_exchanged_opaque_123456" },
      "peer",
      ["wag_exchanged_opaque_123456"],
    )).toThrow(/Unsafe remote receipt identifiers/);
    expect(existsSync(ledgerPath)).toBe(false);

    // Stale .pending lock from a crashed writer is automatically recovered.
    writeFileSync(pendingPath, "", { mode: 0o600 });
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(pendingPath, oldTime, oldTime);
    saveRemoteTask(
      { OPENSCOUT_STATE_DIR: dir },
      { ...baseResult, taskId: "task-recovered" },
      "peer",
    );
    expect(JSON.parse(readFileSync(ledgerPath, "utf8"))).toMatchObject([{ taskId: "task-recovered" }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("local broker handles take priority over bare remote task IDs while a2a: routes explicitly and sets exitCode on failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scout-remote-precedence-"));
  const token = "osa2a_precedence_secret";
  const remoteCalls: string[] = [];
  const brokerCalls: string[] = [];
  const remoteServer = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== "Bearer " + token) return new Response(null, { status: 401 });
      const rpc = await request.json() as { method: string; params: { id?: string } };
      remoteCalls.push(rpc.method);
      const task = {
        id: "shared-42",
        contextId: "ctx-remote",
        status: { state: rpc.method === "GetTask" ? "TASK_STATE_FAILED" : "TASK_STATE_WORKING" },
        artifacts: [{ parts: [{ text: "remote failed reason" }] }],
      };
      return Response.json({ result: rpc.method === "SendMessage" ? { task } : task });
    },
  });
  const localFlight = {
    id: "shared-42",
    invocationId: "inv-local-42",
    requesterId: "operator",
    targetAgentId: "local-agent",
    state: "completed",
    summary: "local flight wins",
    startedAt: 1000,
    completedAt: 2000,
  };
  const localInvocation = {
    id: "inv-local-42",
    requesterId: "operator",
    requesterNodeId: "local-node",
    targetAgentId: "local-agent",
    action: "consult",
    task: "local task",
    ensureAwake: true,
    stream: false,
    createdAt: 1000,
  };
  const fakeBroker = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      brokerCalls.push(url.pathname);
      const spine = respondFakeSpineBroker(url, {
        flights: { "shared-42": localFlight },
        invocations: { "inv-local-42": localInvocation },
      });
      if (spine) return spine;
      if (url.pathname === "/v1/invocations/inv-local-42") {
        return Response.json({
          invocation: localInvocation,
          flight: { ...localFlight, summary: "local wait wins" },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });

  const previousBrokerUrl = process.env.OPENSCOUT_BROKER_URL;
  const previousExitCode = process.exitCode;
  process.env.OPENSCOUT_BROKER_URL = fakeBroker.url.origin;
  try {
    const env: NodeJS.ProcessEnv = {
      OPENSCOUT_STATE_DIR: dir,
      OPENSCOUT_AGENT: "test-peer",
      OPENSCOUT_A2A_TOKEN: token,
      OPENSCOUT_A2A_TOKEN_ORIGIN: remoteServer.url.origin,
      OPENSCOUT_BROKER_URL: fakeBroker.url.origin,
    };
    const lines: string[] = [];
    const context = (outputMode: "plain" | "json") => createScoutCommandContext({ env, outputMode, stdout: line => lines.push(line) });

    // Record a remote receipt whose taskId collides with the local flight ID "shared-42".
    await runAskCommand(context("json"), [remoteServer.url.href, "--a2a-token", token, "collision test"]);
    lines.pop();
    expect(remoteCalls).toEqual(["SendMessage"]);

    // Bare `scout status shared-42` MUST resolve the local broker handle, never shadowed by remote.
    await runStatusCommand(context("json"), ["shared-42"]);
    const localStatus = JSON.parse(required(lines.pop(), "lines"));
    expect(localStatus.scope).toBe("broker_snapshot");
    expect(localStatus.work[0]?.id).toBe("shared-42");
    expect(remoteCalls).toEqual(["SendMessage"]);

    // Local filter flags on a2a: handle must fail closed.
    await expect(runStatusCommand(context("json"), ["a2a:shared-42", "--failed"])).rejects.toThrow(/do not support local snapshot filters/);

    // Explicit `scout status a2a:shared-42` routes to remote and sets process.exitCode = 1 on TASK_STATE_FAILED.
    process.exitCode = 0;
    await runStatusCommand(context("json"), ["a2a:shared-42"]);
    const remoteStatus = JSON.parse(required(lines.pop(), "lines"));
    expect(remoteStatus).toMatchObject({ transport: "a2a", taskId: "shared-42", state: "TASK_STATE_FAILED", ok: false });
    expect(process.exitCode).toBe(1);
    expect(remoteCalls).toEqual(["SendMessage", "GetTask"]);

    // Bare `scout wait shared-42` MUST resolve the local broker handle first.
    await runWaitCommand(context("json"), ["shared-42"]);
    const localWait = JSON.parse(required(lines.pop(), "lines"));
    expect(localWait.found).toBe(true);
    expect(localWait.invocationId).toBe("inv-local-42");
    expect(remoteCalls).toEqual(["SendMessage", "GetTask"]);
    expect(brokerCalls).toContain("/v1/spine/flight/shared-42");
    expect(brokerCalls).not.toContain("/v1/snapshot");

    // When the local broker is unavailable, bare refs MUST fail closed rather than falling back to remote.
    fakeBroker.stop(true);
    await expect(runStatusCommand(context("json"), ["shared-42"])).rejects.toThrow(/broker state unavailable/);
    await expect(runWaitCommand(context("json"), ["shared-42"])).rejects.toThrow();
    expect(remoteCalls).toEqual(["SendMessage", "GetTask"]);

    // Explicit `a2a:` still resolves directly without requiring the local broker.
    process.exitCode = 0;
    await runStatusCommand(context("json"), ["a2a:shared-42"]);
    expect(JSON.parse(required(lines.pop(), "lines"))).toMatchObject({ transport: "a2a", taskId: "shared-42" });
    expect(remoteCalls).toEqual(["SendMessage", "GetTask", "GetTask"]);
  } finally {
    process.exitCode = previousExitCode ?? 0;
    if (previousBrokerUrl === undefined) delete process.env.OPENSCOUT_BROKER_URL;
    else process.env.OPENSCOUT_BROKER_URL = previousBrokerUrl;
    remoteServer.stop(true);
    fakeBroker.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("local A2A approval requests refuse HTTP 307 redirects to another origin", async () => {
  let secondServerHits = 0;
  const secondServer = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch() {
      secondServerHits += 1;
      return Response.json({ approval: { approvalId: "apr_1", status: "approved" } });
    },
  });
  const redirectServer = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      const target = new URL(new URL(request.url).pathname, secondServer.url.origin);
      return new Response(null, { status: 307, headers: { location: target.toString() } });
    },
  });
  try {
    const ctx = createScoutCommandContext({
      env: { OPENSCOUT_BROKER_URL: redirectServer.url.origin },
      outputMode: "json",
      stdout: () => {},
    });
    await expect(runAddressCommand(ctx, ["approvals"])).rejects.toThrow();
    await expect(runAddressCommand(ctx, ["approve", "apr_1", "--note", "secret-note"])).rejects.toThrow();
    expect(secondServerHits).toBe(0);
  } finally {
    redirectServer.stop(true);
    secondServer.stop(true);
  }
});

test("bare scout wait fails closed on non-404 /v1/work/runs errors without falling back to remote", async () => {
  const dir = mkdtempSync(join(tmpdir(), "scout-wait-503-"));
  const token = "osa2a_wait_503_secret";
  const remoteCalls: string[] = [];
  const remoteServer = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (request.headers.get("authorization") !== "Bearer " + token) return new Response(null, { status: 401 });
      const rpc = await request.json() as { method: string };
      remoteCalls.push(rpc.method);
      const task = { id: "work-42", contextId: "ctx", status: { state: rpc.method === "GetTask" ? "TASK_STATE_COMPLETED" : "TASK_STATE_WORKING" } };
      return Response.json({ result: rpc.method === "SendMessage" ? { task } : task });
    },
  });
  let workRunResponseMode: "503" | "malformed-200" = "503";
  const degradedBroker = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const spine = respondFakeSpineBroker(url);
      if (spine) return spine;
      if (url.pathname === "/v1/work/runs/work-42") {
        return workRunResponseMode === "503"
          ? new Response("service unavailable", { status: 503 })
          : new Response("not-json", { status: 200 });
      }
      return new Response("not found", { status: 404 });
    },
  });
  const previousBrokerUrl = process.env.OPENSCOUT_BROKER_URL;
  process.env.OPENSCOUT_BROKER_URL = degradedBroker.url.origin;
  try {
    const env: NodeJS.ProcessEnv = {
      OPENSCOUT_STATE_DIR: dir,
      OPENSCOUT_AGENT: "test-peer",
      OPENSCOUT_A2A_TOKEN: token,
      OPENSCOUT_A2A_TOKEN_ORIGIN: remoteServer.url.origin,
      OPENSCOUT_BROKER_URL: degradedBroker.url.origin,
    };
    const lines: string[] = [];
    const ctx = createScoutCommandContext({ env, outputMode: "json", stdout: line => lines.push(line) });
    await runAskCommand(ctx, [remoteServer.url.href, "--a2a-token", token, "work-run 503 test"]);
    lines.pop();
    expect(remoteCalls).toEqual(["SendMessage"]);

    // Bare wait must propagate 503 and NOT fall back to remote.
    await expect(runWaitCommand(ctx, ["work-42"])).rejects.toThrow(/503/);
    expect(remoteCalls).toEqual(["SendMessage"]);

    // Malformed HTTP 200 from /v1/work/runs must also fail closed without falling back to remote.
    workRunResponseMode = "malformed-200";
    await expect(runWaitCommand(ctx, ["work-42"])).rejects.toThrow(/malformed work-run response/);
    expect(remoteCalls).toEqual(["SendMessage"]);

    // Explicit a2a: still routes directly to remote.
    await runWaitCommand(ctx, ["a2a:work-42"]);
    expect(JSON.parse(required(lines.pop(), "lines"))).toMatchObject({ transport: "a2a", taskId: "work-42", state: "TASK_STATE_COMPLETED" });
    expect(remoteCalls).toEqual(["SendMessage", "GetTask"]);
  } finally {
    if (previousBrokerUrl === undefined) delete process.env.OPENSCOUT_BROKER_URL;
    else process.env.OPENSCOUT_BROKER_URL = previousBrokerUrl;
    degradedBroker.stop(true);
    remoteServer.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
});
