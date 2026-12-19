import { respondSpineSnapshot } from "../broker/spine-fixture.ts";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { invalidateScoutBrokerContextCache, type ScoutBrokerSnapshot } from "../broker/service.ts";
import { decideMobilePermission, queryPermissionInboxItems } from "./runtime-permissions.ts";

function permissionRecord(id: string, overrides: {
  createdById?: string;
  conversationId?: string;
  state?: string;
  summary?: string;
  createdAt?: number;
  permissionRequest?: Record<string, unknown>;
} = {}) {
  return {
    id,
    kind: "question",
    state: overrides.state ?? "open",
    acceptanceState: "none",
    title: "Permission request",
    summary: overrides.summary ?? "Run a command:\nbun test",
    createdById: overrides.createdById ?? "native:claude:sess-1",
    askedById: overrides.createdById ?? "native:claude:sess-1",
    ownerId: "operator",
    nextMoveOwnerId: "operator",
    ...(overrides.conversationId ? { conversationId: overrides.conversationId } : {}),
    createdAt: overrides.createdAt ?? 1_000,
    updatedAt: overrides.createdAt ?? 1_000,
    metadata: {
      permissionRequest: overrides.permissionRequest ?? {
        sessionId: "sess-1",
        projectRoot: "/workspace/example-project",
        version: "v-1",
        decisions: ["once", "deny"],
        native: {
          harness: "claude",
          tool: "Bash",
          display: { action: "Run a command", command: "bun test", note: "Run the tests" },
        },
      },
    },
  };
}

function snapshot(records: ReturnType<typeof permissionRecord>[], extra: Partial<Record<"agents" | "actors" | "endpoints" | "invocations", Record<string, unknown>>> = {}) {
  return {
    collaborationRecords: Object.fromEntries(records.map((record) => [record.id, record])),
    agents: extra.agents ?? {},
    actors: extra.actors ?? {},
    endpoints: extra.endpoints ?? {},
    invocations: extra.invocations ?? {},
  } as unknown as ScoutBrokerSnapshot;
}

const broker = (records: ReturnType<typeof permissionRecord>[], baseUrl = "http://127.0.0.1:1", extra = {}) =>
  async () => ({ baseUrl, snapshot: snapshot(records, extra) });

describe("queryPermissionInboxItems", () => {
  test("the phone skips automatic decisions but shows a native hold or revoked countdown", async () => {
    const requests = [
      { version: "v", decisions: ["once"], native: { harness: "claude" }, autoApplyAt: 123 },
      { version: "v", decisions: ["once"], invocationId: "managed" },
      { version: "v", decisions: ["once"], native: { harness: "claude" } },
    ].map((permissionRequest, index) => {
      const record = permissionRecord(String(index), { permissionRequest });
      return { ...record, metadata: { ...record.metadata, permissionVerdict: { act: "continue" } } };
    });
    const items = await queryPermissionInboxItems({ loadBroker: broker(requests) });
    expect(items.map(item => item.id)).toEqual(["2"]);
  });

  test("a managed Board permission names the live adapter, file and task, keeping its own answer route", async () => {
    const display = { action: "File access", target: "src/core.test.ts" };
    const record = permissionRecord("request", {
      createdById: "agent", conversationId: "review",
      permissionRequest: { version: "v", sessionId: "relay", invocationId: "inv", decisions: ["once", "deny"],
        harness: "antigravity", harnessSessionId: "actual-session", display },
    });
    const items = await queryPermissionInboxItems({
      loadBroker: broker([record], undefined, {
        endpoints: { stale: { agentId: "agent", harness: "codex" } },
        invocations: { inv: { metadata: { source: "vercel-board" }, task: "Dispatch\n\n> Review the server\n> More details\n\nOther tasks" } },
      }),
    });
    expect(items[0]).toMatchObject({
      id: "request", sessionId: "actual-session", conversationId: null, harness: "antigravity", adapterType: "antigravity",
      title: "File access", context: { text: "Review the server", source: "task" },
      permission: { display, decisions: ["approve", "deny"] },
    });
  });

  test("an older Board request uses only the endpoint for the same session and invocation", async () => {
    const record = permissionRecord("request", {
      createdById: "agent", conversationId: "delivery",
      permissionRequest: { version: "v", sessionId: "relay", invocationId: "inv", decisions: ["once", "deny"] },
    });
    const project = (lastInvocationId: string) => queryPermissionInboxItems({
      loadBroker: broker([record], undefined, {
        endpoints: {
          stale: { agentId: "agent", harness: "codex" },
          live: { agentId: "agent", harness: "antigravity", sessionId: "relay",
            metadata: { externalSessionId: "transcript", lastInvocationId } },
        },
        invocations: { inv: { metadata: { source: "vercel-board" }, task: "delivery" } },
      }),
    });
    expect((await project("inv"))[0]).toMatchObject({ sessionId: "transcript", harness: "antigravity", conversationId: null });
    expect((await project("other"))[0]).toMatchObject({ sessionId: "", harness: null, conversationId: null });
  });

  test("maps a native request: display action as title, the harness as the agent's name", async () => {
    const items = await queryPermissionInboxItems({ loadBroker: broker([permissionRecord("perm-1")]) });

    expect(items).toEqual([{
      id: "perm-1",
      kind: "permission",
      createdAt: 1_000,
      sessionId: "sess-1",
      conversationId: null,
      harness: "claude",
      context: null,
      sessionName: "Claude",
      adapterType: "claude",
      turnId: null,
      blockId: null,
      version: null,
      risk: "medium",
      title: "Run a command",
      description: "Run a command:\nbun test",
      detail: "example-project",
      permission: {
        display: { action: "Run a command", command: "bun test", note: "Run the tests" },
        decisions: ["approve", "deny"],
      },
    }]);
  });

  test("previews only the matching rules offered with a project decision", async () => {
    const request = { version: "v", native: { alwaysRules: ["Bash(bun test:*)", null] } };
    const records = [["once", "deny"], ["once", "project", "deny"]].map((decisions, index) =>
      permissionRecord(String(index), { permissionRequest: { ...request, decisions } })
    );
    const items = await queryPermissionInboxItems({ loadBroker: async () => ({ baseUrl: "http://localhost", snapshot: snapshot(records) }) });
    expect(items.find(item => item.id === "0")?.permission?.rulePreview).toBeUndefined();
    expect(items.find(item => item.id === "1")?.permission?.rulePreview).toEqual(["Bash(bun test:*)"]);
  });

  test("maps a managed request without a display, naming the agent and its harness", async () => {
    const record = permissionRecord("perm-2", {
      createdById: "agent.scout.main",
      conversationId: "conv-9",
      summary: "Allow edits to src/a.ts?",
      permissionRequest: { sessionId: "managed-pane", projectRoot: "/tmp/proj", version: "v-2", decisions: ["once", "project", "deny"] },
    });
    const items = await queryPermissionInboxItems({
      loadBroker: broker([record], undefined, {
        agents: { "agent.scout.main": { displayName: "Scout" } },
        endpoints: { e1: { agentId: "agent.scout.main", harness: "codex" } },
      }),
    });

    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: "perm-2",
      sessionId: "managed-pane",
      conversationId: "conv-9",
      harness: "codex",
      sessionName: "Scout",
      adapterType: "codex",
      title: "Permission request",
      description: "Allow edits to src/a.ts?",
      detail: "proj",
      permission: { decisions: ["approve", "always", "deny"] },
    });
    expect(items[0]!.permission).not.toHaveProperty("display");
  });

  test("never shows a raw actor id, and never uses the request id for the session", async () => {
    const record = permissionRecord("perm-3", {
      createdById: "agent.unknown",
      permissionRequest: { version: "v-3", decisions: ["once", "deny"] },
    });
    const [item] = await queryPermissionInboxItems({ loadBroker: broker([record]) });

    expect(item).toMatchObject({ sessionId: "", conversationId: null, harness: null, sessionName: "Agent", adapterType: "tmux", detail: null });
  });

  test("lists only open permission requests, newest first", async () => {
    const items = await queryPermissionInboxItems({
      loadBroker: broker([
        permissionRecord("old", { createdAt: 1 }),
        permissionRecord("new", { createdAt: 2 }),
        permissionRecord("closed", { state: "closed" }),
        { ...permissionRecord("plain-question"), metadata: {} } as ReturnType<typeof permissionRecord>,
      ]),
    });

    expect(items.map((item) => item.id)).toEqual(["new", "old"]);
  });

  test("returns nothing when the runtime is missing or fails", async () => {
    expect(await queryPermissionInboxItems({ loadBroker: async () => null })).toEqual([]);
    expect(await queryPermissionInboxItems({ loadBroker: async () => { throw new Error("down"); } })).toEqual([]);
  });

  test("returns newly opened permission B on consecutive polls instead of stale cached permission A", async () => {
    const originalFetch = globalThis.fetch;
    const originalBrokerUrl = process.env.OPENSCOUT_BROKER_URL;
    const originalBrokerInternalUrl = process.env.OPENSCOUT_BROKER_INTERNAL_URL;
    const originalSocketPath = process.env.OPENSCOUT_BROKER_SOCKET_PATH;

    const testBrokerUrl = `https://perm-cache-${Date.now()}.test:43110`;
    process.env.OPENSCOUT_BROKER_INTERNAL_URL = testBrokerUrl;
    process.env.OPENSCOUT_BROKER_URL = testBrokerUrl;
    process.env.OPENSCOUT_BROKER_SOCKET_PATH = join(tmpdir(), `missing-perm-cache-${Date.now()}.sock`);

    const permA = permissionRecord("perm-A", {
      createdAt: 1_000,
      summary: "Run command A",
      permissionRequest: {
        sessionId: "sess-A",
        invocationId: "inv-A",
        version: "v-A",
        decisions: ["once", "deny"],
        native: { harness: "claude", display: { action: "Action A" } },
      },
    });
    const permB = permissionRecord("perm-B", {
      createdAt: 2_000,
      summary: "Run command B",
      permissionRequest: {
        sessionId: "sess-B",
        invocationId: "inv-B",
        version: "v-B",
        decisions: ["once", "deny"],
        native: { harness: "codex", display: { action: "Action B" } },
      },
    });

    let activeRecord = permA;
    let snapshotFetches = 0;

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/health") {
        return Response.json({ ok: true, nodeId: "node-1", meshId: "mesh-1" });
      }
      if (url.pathname === "/v1/node") {
        return Response.json({ id: "node-1" });
      }
      if (url.pathname === "/v1/collaboration/records") {
        return Response.json([activeRecord]);
      }
      if (url.pathname === "/v1/head") snapshotFetches++;
      const id = activeRecord.id === "perm-A" ? "inv-A" : "inv-B";
      return respondSpineSnapshot(url, snapshot([activeRecord], {
        invocations: { [id]: { id, conversationId: "test", createdAt: Date.now(), task: activeRecord.id === "perm-A" ? "Task A" : "Task B" } },
      })) ?? Response.json({ error: `unexpected ${url.pathname}` }, { status: 404 });
    }) as typeof fetch;

    try {
      invalidateScoutBrokerContextCache(testBrokerUrl);

      // Poll 1: concurrent inbox readers coalesce onto one fresh snapshot fetch.
      const [poll1a, poll1b] = await Promise.all([
        queryPermissionInboxItems(),
        queryPermissionInboxItems(),
      ]);
      expect(poll1a.map((item) => item.id)).toEqual(["perm-A"]);
      expect(poll1b.map((item) => item.id)).toEqual(["perm-A"]);
      expect(snapshotFetches).toBe(1);

      // Poll 2 (immediately within the 30s cache window): A is closed and B opens.
      activeRecord = permB;
      const poll2 = await queryPermissionInboxItems();
      expect(poll2.map((item) => item.id)).toEqual(["perm-B"]);
      expect(poll2[0]).toMatchObject({
        id: "perm-B",
        title: "Action B",
        harness: "codex",
        context: { text: "Task B", source: "task" },
      });
      expect(snapshotFetches).toBe(2);
    } finally {
      invalidateScoutBrokerContextCache(testBrokerUrl);
      globalThis.fetch = originalFetch;
      if (originalBrokerUrl === undefined) delete process.env.OPENSCOUT_BROKER_URL;
      else process.env.OPENSCOUT_BROKER_URL = originalBrokerUrl;
      if (originalBrokerInternalUrl === undefined) delete process.env.OPENSCOUT_BROKER_INTERNAL_URL;
      else process.env.OPENSCOUT_BROKER_INTERNAL_URL = originalBrokerInternalUrl;
      if (originalSocketPath === undefined) delete process.env.OPENSCOUT_BROKER_SOCKET_PATH;
      else process.env.OPENSCOUT_BROKER_SOCKET_PATH = originalSocketPath;
    }
  });

  test("never unions stale cached permissions when non-exhaustive refresh fails", async () => {
    const originalFetch = globalThis.fetch;
    const originalBrokerUrl = process.env.OPENSCOUT_BROKER_URL;
    const originalBrokerInternalUrl = process.env.OPENSCOUT_BROKER_INTERNAL_URL;
    const originalSocketPath = process.env.OPENSCOUT_BROKER_SOCKET_PATH;

    const testBrokerUrl = `https://perm-nonexhaustive-${Date.now()}.test:43110`;
    process.env.OPENSCOUT_BROKER_INTERNAL_URL = testBrokerUrl;
    process.env.OPENSCOUT_BROKER_URL = testBrokerUrl;
    process.env.OPENSCOUT_BROKER_SOCKET_PATH = join(tmpdir(), `missing-perm-nonex-${Date.now()}.sock`);

    const stalePerm = permissionRecord("perm-stale-A", { createdAt: 1_000 });
    const freshBatch = Array.from({ length: 200 }, (_, index) =>
      permissionRecord(`perm-fresh-${index}`, { createdAt: 2_000 + index }),
    );
    let failSnapshot = false;
    let fastRecords: ReturnType<typeof permissionRecord>[] = [stalePerm];

    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (url.pathname === "/health") {
        return Response.json({ ok: true, nodeId: "node-1", meshId: "mesh-1" });
      }
      if (url.pathname === "/v1/node") {
        return Response.json({ id: "node-1" });
      }
      if (url.pathname === "/v1/collaboration/records") {
        return Response.json(fastRecords);
      }
      if (url.pathname === "/v1/snapshot") {
        if (failSnapshot) {
          return Response.json({ error: "broker busy" }, { status: 503 });
        }
        return Response.json(snapshot([stalePerm]));
      }
      return Response.json({ error: `unexpected ${url.pathname}` }, 404);
    }) as typeof fetch;

    try {
      invalidateScoutBrokerContextCache(testBrokerUrl);

      // Poll 1 warms the cache with perm-stale-A.
      const poll1 = await queryPermissionInboxItems();
      expect(poll1.map((item) => item.id)).toEqual(["perm-stale-A"]);

      // Poll 2 returns a non-exhaustive (>= 200) fresh page while /v1/snapshot fails.
      // Must return only the verified fresh records and never resurrect perm-stale-A.
      fastRecords = freshBatch;
      failSnapshot = true;
      const poll2 = await queryPermissionInboxItems();
      expect(poll2).toHaveLength(200);
      expect(poll2.some((item) => item.id === "perm-stale-A")).toBe(false);
      expect(poll2[0]?.id).toBe("perm-fresh-199");
    } finally {
      invalidateScoutBrokerContextCache(testBrokerUrl);
      globalThis.fetch = originalFetch;
      if (originalBrokerUrl === undefined) delete process.env.OPENSCOUT_BROKER_URL;
      else process.env.OPENSCOUT_BROKER_URL = originalBrokerUrl;
      if (originalBrokerInternalUrl === undefined) delete process.env.OPENSCOUT_BROKER_INTERNAL_URL;
      else process.env.OPENSCOUT_BROKER_INTERNAL_URL = originalBrokerInternalUrl;
      if (originalSocketPath === undefined) delete process.env.OPENSCOUT_BROKER_SOCKET_PATH;
      else process.env.OPENSCOUT_BROKER_SOCKET_PATH = originalSocketPath;
    }
  });
});

describe("decideMobilePermission", () => {
  // A stand-in runtime decide route: replies with the status and body the
  // real route sends for each outcome, and records what it was sent.
  let server: ReturnType<typeof Bun.serve>;
  let reply: { status: number; body: unknown } = { status: 200, body: { ok: true } };
  const received: unknown[] = [];

  beforeAll(() => {
    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(request) {
        const url = new URL(request.url);
        if (request.method !== "POST" || url.pathname !== "/v1/permissions/decide") return new Response("nope", { status: 404 });
        received.push(await request.json());
        return typeof reply.body === "string"
          ? new Response(reply.body, { status: reply.status })
          : Response.json(reply.body, { status: reply.status });
      },
    });
  });
  afterAll(() => server.stop(true));

  const baseUrl = () => `http://127.0.0.1:${server.port}`;

  test.each([
    { decision: "approve" as const, sent: "once" },
    { decision: "always" as const, sent: "project" },
    { decision: "deny" as const, sent: "deny" },
  ])("$decision sends $sent with the request's version", async ({ decision, sent }) => {
    reply = { status: 200, body: { ok: true } };
    received.length = 0;

    const result = await decideMobilePermission(
      { requestId: "perm-1", decision },
      { loadBroker: broker([permissionRecord("perm-1")], baseUrl()) },
    );

    expect(result).toEqual({ ok: true });
    expect(received).toEqual([{ requestId: "perm-1", version: "v-1", decision: sent, via: "ios" }]);
  });

  test.each([
    { status: 410, body: { error: "Permission request is already settled.", outcome: "ended", sessionOpen: false }, code: "ended", message: "The session isn't waiting on this anymore." },
    { status: 409, body: { error: "Permission request changed. Refresh.", outcome: "refused" }, code: "refused", message: "It was answered elsewhere or changed. Refresh and look again." },
    { status: 502, body: { error: "hook did not take it", outcome: "unconfirmed" }, code: "unconfirmed", message: "The decision may not have reached the session. Check it there." },
    { status: 403, body: { error: "forbidden", detail: "route is machine-local" }, code: "refused", message: "It was answered elsewhere or changed. Refresh and look again." },
    { status: 500, body: "boom", code: "unconfirmed", message: "The decision may not have reached the session. Check it there." },
  ])("HTTP $status is $code", async ({ status, body, code, message }) => {
    reply = { status, body };

    const result = await decideMobilePermission(
      { requestId: "perm-1", decision: "approve" },
      { loadBroker: broker([permissionRecord("perm-1")], baseUrl()) },
    );

    expect(result).toEqual({ ok: false, code, message });
  });

  test("a request the runtime no longer holds open is ended, and nothing is sent", async () => {
    received.length = 0;
    const result = await decideMobilePermission(
      { requestId: "perm-1", decision: "approve" },
      { loadBroker: broker([permissionRecord("perm-1", { state: "closed" })], baseUrl()) },
    );

    expect(result).toMatchObject({ ok: false, code: "ended" });
    expect(received).toEqual([]);
  });

  test("an unreachable runtime is unreachable", async () => {
    expect(await decideMobilePermission({ requestId: "perm-1", decision: "deny" }, { loadBroker: async () => null }))
      .toEqual({ ok: false, code: "unreachable", message: "Couldn't reach the runtime." });

    // A runtime that refuses the connection: nothing was sent.
    const closed = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
    const closedUrl = `http://127.0.0.1:${closed.port}`;
    closed.stop(true);
    expect(await decideMobilePermission(
      { requestId: "perm-1", decision: "deny" },
      { loadBroker: broker([permissionRecord("perm-1")], closedUrl) },
    )).toMatchObject({ ok: false, code: "unreachable" });
  });
});

test("native stored context and managed invocation task reach the phone", async () => {
  const native = permissionRecord("native-context");
  (native.metadata.permissionRequest.native as Record<string, unknown>).context = { text: "Creating an isolated worktree.", source: "assistant", at: 123 };
  const managed = permissionRecord("managed-context", { conversationId: "chat", permissionRequest: {
    sessionId: "tmux-pane", invocationId: "inv-one", version: "v1", decisions: ["once", "deny"],
  } });
  const state = { ...snapshot([native, managed]), invocations: { "inv-one": { task: "Earlier paragraph.\n\nRun the focused tests." } } } as unknown as ScoutBrokerSnapshot;
  const items = await queryPermissionInboxItems({ loadBroker: async () => ({ baseUrl: "http://127.0.0.1:1", snapshot: state }) });
  expect(items.find(item => item.id === "native-context")).toMatchObject({ sessionId: "sess-1", harness: "claude", context: { text: "Creating an isolated worktree.", source: "assistant", at: 123 } });
  expect(items.find(item => item.id === "managed-context")).toMatchObject({ sessionId: "tmux-pane", conversationId: "chat", context: { text: "Run the focused tests.", source: "task", at: null } });
});
