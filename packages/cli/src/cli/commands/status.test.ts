import { afterAll, expect, test } from "bun:test";
import { createRuntimeRegistrySnapshot } from "@openscout/runtime/routing";
import { buildWorkStatuses, parseStatusCommandOptions, runStatusCommand, selectWorkStatuses } from "./status.ts";
import { resolveScoutWaitReference } from "../../lib/core/broker/flights.ts";
import { shouldEnsureBrokerUptodateForCommand } from "../uptodate.ts";
import { createScoutCommandContext } from "../context.ts";

const originalBrokerUrl = process.env.OPENSCOUT_BROKER_URL;
const originalSocketPath = process.env.OPENSCOUT_BROKER_SOCKET_PATH;
const originalFetch = globalThis.fetch;

afterAll(() => {
  if (originalBrokerUrl === undefined) delete process.env.OPENSCOUT_BROKER_URL;
  else process.env.OPENSCOUT_BROKER_URL = originalBrokerUrl;
  if (originalSocketPath === undefined) delete process.env.OPENSCOUT_BROKER_SOCKET_PATH;
  else process.env.OPENSCOUT_BROKER_SOCKET_PATH = originalSocketPath;
  globalThis.fetch = originalFetch;
});

test("status cannot restart the broker and rejects ambiguous filter syntax", () => {
  expect(shouldEnsureBrokerUptodateForCommand("status")).toBe(false);
  expect(() => parseStatusCommandOptions(["--blocked"])).toThrow("require --all");
  expect(() => parseStatusCommandOptions(["--all", "--blocked", "--failed"])).toThrow("choose only one");
  expect(() => parseStatusCommandOptions(["--all", "flt-1"])).toThrow("not both");
  expect(() => parseStatusCommandOptions(["--all", "--next-actor"])).toThrow("requires");
});

test("blocked is explicit, old questions survive, failed and quiet work are distinct", () => {
  const snapshot = createRuntimeRegistrySnapshot({
    flights: {
      waiting: { id: "waiting", invocationId: "inv-1", requesterId: "parent", targetAgentId: "child", state: "waiting", summary: "Dependency unavailable" },
      running: { id: "running", invocationId: "inv-2", requesterId: "parent", targetAgentId: "child", state: "running", summary: "Previously blocked; now working" },
      failed: { id: "failed", invocationId: "inv-3", requesterId: "parent", targetAgentId: "child", state: "failed", error: "Failed check" },
    },
    collaborationRecords: {
      question: { id: "question", kind: "question", title: "Which target?", state: "open", acceptanceState: "none", createdById: "child", nextMoveOwnerId: "operator", createdAt: 1, updatedAt: 1 },
      answered: { id: "answered", kind: "question", title: "Which branch?", state: "answered", acceptanceState: "none", createdById: "child", createdAt: 1, updatedAt: 2 },
    },
  });
  const rows = buildWorkStatuses(snapshot);
  expect(selectWorkStatuses(rows, parseStatusCommandOptions(["--all", "--blocked"])).map(row => row.id).sort()).toEqual(["question", "waiting"]);
  expect(selectWorkStatuses(rows, parseStatusCommandOptions(["--all", "--failed"])).map(row => row.id)).toEqual(["failed"]);
  expect(selectWorkStatuses(rows, parseStatusCommandOptions(["--all", "--blocked", "--next-actor", "operator"])).map(row => row.id)).toEqual(["question"]);
  expect(rows.find(row => row.id === "waiting")?.nextActor).toBeNull();
});

test("exact and reference handles resolve and ambiguous bindings fail closed", () => {
  const snapshot = createRuntimeRegistrySnapshot({
    invocations: { inv: { id: "inv", requesterId: "parent", requesterNodeId: "node", targetAgentId: "child", action: "execute", task: "Build", messageId: "msg", ensureAwake: false, stream: false, createdAt: 1 } },
    flights: { flt: { id: "flt", invocationId: "inv", requesterId: "parent", targetAgentId: "child", state: "running", metadata: { bindingRef: "binding" } } },
  });
  const rows = buildWorkStatuses(snapshot);
  for (const ref of ["flt", "inv", "msg", "ref:binding"]) {
    expect(selectWorkStatuses(rows, parseStatusCommandOptions([ref]))[0]?.id).toBe("flt");
  }
  expect(() => selectWorkStatuses(rows, parseStatusCommandOptions(["missing"]))).toThrow("no work found");
  // A miss says where a handle comes from and how to list what is known.
  expect(() => selectWorkStatuses(rows, parseStatusCommandOptions(["missing"]))).toThrow("scout status --all");
  expect(() => selectWorkStatuses([...rows, { ...rows[0]!, id: "another" }], parseStatusCommandOptions(["ref:binding"]))).toThrow("ambiguous");
});

test("a Spine read failure reports the failure and unknown work status", async () => {
  process.env.OPENSCOUT_BROKER_URL = "https://broker.test";
  process.env.OPENSCOUT_BROKER_SOCKET_PATH = "/nonexistent/openscout-status-test.sock";
  const requested: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    requested.push(`${request.method} ${url.pathname}`);
    if (url.pathname === "/v1/spine/head") {
      return new Response(JSON.stringify({ error: "spine exploded" }), {
        status: 500,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ error: "not found" }), {
      status: 404,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  const context = createScoutCommandContext({
    cwd: "/tmp/openscout-test",
    env: {},
    stdout: () => undefined,
    stderr: () => undefined,
    isTty: false,
  });

  await expect(runStatusCommand(context, ["--all"]))
    .rejects
    .toThrow("Spine read failed");
  await expect(runStatusCommand(context, ["--all"]))
    .rejects
    .toThrow("work status is unknown");
  expect(requested).toContain("GET /v1/spine/head");
  expect(requested).not.toContain("GET /v1/snapshot");
});

test("operator question resolves only on an exact operator reply, never an unrelated message", () => {
  const snapshot = createRuntimeRegistrySnapshot();
  snapshot.messages.question = { id: "question", conversationId: "dm", actorId: "child", originNodeId: "node", class: "agent", body: "Which target should I use?", visibility: "private", policy: "durable", createdAt: 1, metadata: { operatorSignal: { kind: "need", question: "Which target should I use?" } } };
  snapshot.messages.reply = { ...snapshot.messages.question, id: "reply", metadata: {}, actorId: "operator", body: "Other topic", createdAt: 2 };
  expect(buildWorkStatuses(snapshot)[0]?.blocked).toBe(true);
  snapshot.messages.reply.replyToMessageId = "question";
  expect(buildWorkStatuses(snapshot)[0]?.state).toBe("answered");
  snapshot.messages.reply.actorId = "another-agent";
  expect(buildWorkStatuses(snapshot)[0]?.blocked).toBe(true);
});

test("plain status provides orientation without reading the broker", async () => {
  const savedFetch = globalThis.fetch;
  globalThis.fetch = (() => { throw new Error("orientation must not read broker"); }) as unknown as typeof fetch;
  try {
    const lines: string[] = [];
    await runStatusCommand(createScoutCommandContext({ stdout: line => lines.push(line) }), []);
    expect(lines.join("\n")).toContain("Health has not been checked");
    expect(lines.join("\n")).toContain("Sessions: scout radar");
    expect(lines.join("\n")).toContain("scout status <handle>");
    expect(parseStatusCommandOptions([]).overview).toBe(true);
    expect(parseStatusCommandOptions(["--help"]).help).toBe(true);
  } finally { globalThis.fetch = savedFetch; }
});

test("flight status exposes observed assignee and broker-captured final answer", () => {
  const snapshot = createRuntimeRegistrySnapshot({
    endpoints: { ep: { id: "ep", agentId: "child", nodeId: "node", harness: "codex", transport: "local_socket", state: "idle",
      cwd: "/work/project", sessionId: "native", metadata: { model: "gpt-test", pid: 123 } } },
    flights: { flt: { id: "flt", invocationId: "inv", requesterId: "parent", targetAgentId: "child", state: "completed",
      output: "Done: https://github.com/openscout-app/scout/pull/123" } },
  });
  const row = buildWorkStatuses(snapshot)[0]!;
  expect(row.assignee).toEqual({ harness: "codex", model: "gpt-test", cwd: "/work/project", pid: 123, sessionId: "native" });
  expect(row.answer).toContain("/pull/123");
});

test("a session handle resolves to the task that session is running, else its last one", () => {
  const invocation = (id: string, createdAt: number) => ({ id, requesterId: "parent", requesterNodeId: "node", targetAgentId: "session-abc", action: "execute" as const, task: id, messageId: `msg-${id}`, ensureAwake: false, stream: false, createdAt });
  const flight = (id: string, invocationId: string, state: "running" | "completed", startedAt: number) => ({ id, invocationId, requesterId: "parent", targetAgentId: "session-abc", state, startedAt });
  const running = buildWorkStatuses(createRuntimeRegistrySnapshot({
    invocations: { old: invocation("old", 1), now: invocation("now", 2) },
    flights: { "flt-old": flight("flt-old", "old", "completed", 10), "flt-now": flight("flt-now", "now", "running", 5) },
  }));
  expect(selectWorkStatuses(running, parseStatusCommandOptions(["session-abc"]))[0]?.id).toBe("flt-now");
  const finished = buildWorkStatuses(createRuntimeRegistrySnapshot({
    invocations: { old: invocation("old", 1), now: invocation("now", 2) },
    flights: { "flt-old": flight("flt-old", "old", "completed", 10), "flt-now": flight("flt-now", "now", "completed", 20) },
  }));
  expect(selectWorkStatuses(finished, parseStatusCommandOptions(["session-abc"]))[0]?.id).toBe("flt-now");
  expect(() => selectWorkStatuses(finished, parseStatusCommandOptions(["session-other"]))).toThrow("no work found");
});

test("single-handle status and wait resolution use targeted Spine lookups instead of full snapshot scans", async () => {
  process.env.OPENSCOUT_BROKER_URL = "https://broker.test";
  process.env.OPENSCOUT_BROKER_SOCKET_PATH = "/nonexistent/openscout-status-targeted-test.sock";
  const requested: string[] = [];
  const spineHeaders = { "content-type": "application/json", "scout-seq": "42", "scout-store": "store-1" };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    requested.push(`${request.method} ${url.pathname}${url.search}`);
    if (url.pathname === "/v1/spine/flight/flt-target-1") {
      return new Response(JSON.stringify({
        record: {
          id: "flt-target-1",
          invocationId: "inv-target-1",
          requesterId: "parent",
          targetAgentId: "session-target-1",
          state: "failed",
          error: "Timed out after 60000ms waiting for Codex app-server startup (during thread/start).",
          startedAt: 100,
          completedAt: 200,
          metadata: { bindingRef: "ref-target" },
        },
      }), { status: 200, headers: spineHeaders });
    }
    if (url.pathname === "/v1/spine/invocation/inv-target-1") {
      return new Response(JSON.stringify({
        record: {
          id: "inv-target-1",
          requesterId: "parent",
          requesterNodeId: "node-1",
          targetAgentId: "session-target-1",
          action: "consult",
          task: "Review CLI",
          messageId: "msg-target-1",
          conversationId: "conv-1",
          ensureAwake: true,
          stream: true,
          createdAt: 90,
        },
      }), { status: 200, headers: spineHeaders });
    }
    if (url.pathname === "/v1/spine/flight" && url.searchParams.get("invocationId") === "inv-target-1") {
      return new Response(JSON.stringify({
        items: [{
          id: "flt-target-1",
          invocationId: "inv-target-1",
          requesterId: "parent",
          targetAgentId: "session-target-1",
          state: "failed",
          error: "Timed out after 60000ms waiting for Codex app-server startup (during thread/start).",
          startedAt: 100,
          completedAt: 200,
          metadata: { bindingRef: "ref-target" },
        }],
        hasMore: false,
      }), { status: 200, headers: spineHeaders });
    }
    if (url.pathname === "/v1/spine/endpoint" && url.searchParams.get("actorId") === "session-target-1") {
      return new Response(JSON.stringify({
        items: [{
          id: "ep-1",
          agentId: "session-target-1",
          nodeId: "node-1",
          harness: "codex",
          transport: "codex_app_server",
          state: "idle",
          cwd: "/repo",
          sessionId: "session-target-1",
          metadata: { model: "gpt-6.3-astra" },
        }],
        hasMore: false,
      }), { status: 200, headers: spineHeaders });
    }
    return new Response(JSON.stringify({ error: "not found" }), { status: 404, headers: spineHeaders });
  }) as unknown as typeof fetch;

  const lines: string[] = [];
  const context = createScoutCommandContext({
    cwd: "/tmp/openscout-test",
    env: {},
    outputMode: "json",
    stdout: (line) => lines.push(line),
    stderr: () => undefined,
    isTty: false,
  });

  await runStatusCommand(context, ["flt-target-1"]);
  const parsed = JSON.parse(lines.join("\n")) as { work: Array<{ id: string; state: string; assignee?: { harness: string; model: string | null } }> };
  expect(parsed.work).toHaveLength(1);
  expect(parsed.work[0]).toMatchObject({
    id: "flt-target-1",
    state: "failed",
    assignee: { harness: "codex", model: "gpt-6.3-astra" },
  });
  expect(requested).toContain("GET /v1/spine/flight/flt-target-1");
  expect(requested).toContain("GET /v1/spine/invocation/inv-target-1");
  expect(requested.some((entry) => entry.startsWith("GET /v1/spine/endpoint?actorId=session-target-1"))).toBe(true);
  expect(requested).not.toContain("GET /v1/spine/head");
  expect(requested.some((entry) => entry.startsWith("GET /v1/spine/conversation"))).toBe(false);
  expect(requested.some((entry) => entry.startsWith("GET /v1/spine/actor"))).toBe(false);

  requested.length = 0;
  lines.length = 0;
  await runStatusCommand(context, ["inv-target-1"]);
  const invParsed = JSON.parse(lines.join("\n")) as { work: Array<{ id: string }> };
  expect(invParsed.work[0]?.id).toBe("flt-target-1");
  expect(requested).toContain("GET /v1/spine/invocation/inv-target-1");
  expect(requested.some((entry) => entry.startsWith("GET /v1/spine/flight?invocationId=inv-target-1"))).toBe(true);
  expect(requested).not.toContain("GET /v1/spine/head");

  requested.length = 0;
  const resolvedFlight = await resolveScoutWaitReference("https://broker.test", "flt-target-1");
  expect(resolvedFlight).toMatchObject({
    found: true,
    kind: "flight",
    flightId: "flt-target-1",
    invocationId: "inv-target-1",
    messageId: "msg-target-1",
    bindingRef: "ref-target",
  });
  expect(requested).not.toContain("GET /v1/head");

  requested.length = 0;
  const resolvedInv = await resolveScoutWaitReference("https://broker.test", "inv-target-1");
  expect(resolvedInv).toMatchObject({
    found: true,
    kind: "invocation",
    flightId: "flt-target-1",
    invocationId: "inv-target-1",
  });
  expect(requested).not.toContain("GET /v1/head");
});

test("single-handle status fails closed when a targeted Spine read returns 500", async () => {
  process.env.OPENSCOUT_BROKER_URL = "https://broker.test";
  process.env.OPENSCOUT_BROKER_SOCKET_PATH = "/nonexistent/openscout-status-targeted-500.sock";
  const requested: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    requested.push(`${request.method} ${url.pathname}`);
    return new Response(JSON.stringify({ error: "spine exploded" }), {
      status: 500,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;

  const context = createScoutCommandContext({
    cwd: "/tmp/openscout-test",
    env: {},
    stdout: () => undefined,
    stderr: () => undefined,
    isTty: false,
  });

  await expect(runStatusCommand(context, ["flt-target-500"]))
    .rejects
    .toThrow("Spine read failed");
  expect(requested).toEqual(["GET /v1/spine/flight/flt-target-500"]);
});

test("session handles preserve indirect targetSessionId resolution via full snapshot lookup", async () => {
  process.env.OPENSCOUT_BROKER_URL = "https://broker.test";
  process.env.OPENSCOUT_BROKER_SOCKET_PATH = "/nonexistent/openscout-status-session-indirect.sock";
  const requested: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(input, init);
    const url = new URL(request.url);
    requested.push(`${request.method} ${url.pathname}`);
    if (url.pathname === "/v1/spine/head") {
      return Response.json({ seq: 10, nodeId: "node-1" });
    }
    if (url.pathname === "/v1/spine/nodes") {
      return Response.json({ id: "node-1", name: "local", capabilities: ["spine/1"] });
    }
    if (url.pathname === "/v1/spine/flight") {
      return Response.json({
        items: [
          {
            id: "flt-old-direct",
            invocationId: "inv-old-direct",
            requesterId: "operator",
            targetAgentId: "session-target-99",
            state: "completed",
            summary: "Older completed direct flight",
            startedAt: 100,
            completedAt: 200,
          },
          {
            id: "flt-active-indirect",
            invocationId: "inv-active-indirect",
            requesterId: "operator",
            targetAgentId: "relay-agent",
            state: "running",
            summary: "Active indirect flight on session-target-99",
            startedAt: 300,
            metadata: { targetSessionId: "session-target-99" },
          },
        ],
        nextCursor: null,
      });
    }
    if (url.pathname === "/v1/spine/invocation") {
      return Response.json({
        items: [
          {
            id: "inv-old-direct",
            requesterId: "operator",
            targetAgentId: "session-target-99",
            task: "Old task",
            createdAt: 90,
          },
          {
            id: "inv-active-indirect",
            requesterId: "operator",
            targetAgentId: "relay-agent",
            task: "Active indirect task",
            createdAt: 290,
            execution: { targetSessionId: "session-target-99" },
          },
        ],
        nextCursor: null,
      });
    }
    return Response.json({ items: [], nextCursor: null });
  }) as unknown as typeof fetch;

  const resolved = await resolveScoutWaitReference("https://broker.test", "session-target-99");
  expect(resolved).toMatchObject({
    found: true,
    kind: "session",
    flightId: "flt-active-indirect",
    invocationId: "inv-active-indirect",
  });
  expect(requested).toContain("GET /v1/spine/head");
});

test("a handle for an ask that moved shows its current flight, and the old flight says where it went", async () => {
  process.env.OPENSCOUT_BROKER_URL = "https://broker.test";
  process.env.OPENSCOUT_BROKER_SOCKET_PATH = "/nonexistent/openscout-status-moved.sock";
  const base = { invocationId: "inv-moved", requesterId: "parent", targetAgentId: "worker" };
  const placeholder = { ...base, id: "flt-placeholder", state: "cancelled", metadata: { supersededByFlightId: "flt-worker" } };
  const worker = { ...base, id: "flt-worker", state: "running" };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname === "/v1/spine/invocation/inv-moved") {
      return Response.json({ record: { id: "inv-moved", requesterId: "parent", targetAgentId: "worker", task: "Review", createdAt: 1 } });
    }
    if (url.pathname === "/v1/spine/flight/flt-placeholder") return Response.json({ record: placeholder });
    if (url.pathname === "/v1/spine/flight") return Response.json({ items: [placeholder, worker], hasMore: false });
    if (url.pathname === "/v1/invocations/inv-moved") return Response.json({ invocationId: "inv-moved", flight: worker });
    return Response.json({ items: [], hasMore: false });
  }) as unknown as typeof fetch;
  const status = async (handle: string) => {
    const lines: string[] = [];
    await runStatusCommand(createScoutCommandContext({
      cwd: "/tmp", env: {}, outputMode: "json", stdout: (line) => lines.push(line), stderr: () => undefined, isTty: false,
    }), [handle]);
    return JSON.parse(lines.join("\n")).work;
  };

  expect(await status("inv-moved")).toMatchObject([{ id: "flt-worker", state: "running", reason: null }]);
  const [moved] = await status("flt-placeholder");
  expect(moved).toMatchObject({ id: "flt-placeholder", state: "cancelled", reason: "Replaced by flt-worker for the same ask." });
  expect(moved.nextAction).toContain("scout wait flt-placeholder");
});
