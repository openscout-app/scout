import { respondSpineSnapshot } from "../broker/spine-fixture.ts";
import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// These unit fixtures must not read the operator's account gauges or terminals.
mock.module("../../service-budgets.ts", () => ({ loadServiceBudgets: async () => ({ gauges: [] }) }));
mock.module("../../db/terminal-sessions.ts", () => ({ queryTerminalSessions: () => [] }));
mock.module("../attention/build-agent-attention-index.ts", () => ({
  createAgentAttentionIndexReader: () => async () => new Map(),
}));
// The mobile SQLite reads run in a worker thread, where the mocks above do not
// apply. Point its control home at an empty directory before it starts.
const originalControlHome = process.env.OPENSCOUT_CONTROL_HOME;
const emptyControlHome = mkdtempSync(join(tmpdir(), "scout-mobile-snapshot-control-"));
process.env.OPENSCOUT_CONTROL_HOME = emptyControlHome;
afterAll(() => {
  if (originalControlHome === undefined) delete process.env.OPENSCOUT_CONTROL_HOME;
  else process.env.OPENSCOUT_CONTROL_HOME = originalControlHome;
  rmSync(emptyControlHome, { recursive: true, force: true });
});

const {
  getScoutMobileAgents,
  getScoutMobileSessions,
  getScoutMobileRuntimeCapabilities,
  getScoutMobileActivity,
  getScoutMobileConversations,
  getScoutMobileConversationMessages,
  getScoutMobileServiceBudgets,
  getScoutMobileSessionSnapshot,
  getScoutMobileTerminals,
  rehomeScoutMobileWorkspacePath,
} = await import("./service.ts");

import { invalidateScoutBrokerContextCache } from "../broker/service.ts";
import { mobileReadWorker } from "../../db/mobile-read.ts";
import { SQLiteControlPlaneStore } from "../../../../runtime/src/sqlite-store.ts";

let broker: ReturnType<typeof Bun.serve> | undefined;
let requests: string[] = [];
const originalPublicUrl = process.env.OPENSCOUT_BROKER_URL;
const originalBrokerUrl = process.env.OPENSCOUT_BROKER_INTERNAL_URL;
const originalSocketPath = process.env.OPENSCOUT_BROKER_SOCKET_PATH;
let fixtureRoot = "";
beforeEach(() => {
  fixtureRoot = mkdtempSync(join(tmpdir(), "scout-mobile-snapshot-"));
  // INTERNAL_URL alone still selects the configured Unix socket first. Force
  // that attempt to an absent fixture socket, then HTTP may reach only our stub.
  process.env.OPENSCOUT_BROKER_SOCKET_PATH = join(fixtureRoot, "absent.sock");
});
afterEach(() => {
  const usedBroker = Boolean(broker);
  if (broker) {
    // Evict while the injected endpoint/socket still select this fixture key.
    invalidateScoutBrokerContextCache(broker.url.origin);
    broker.stop(true);
    broker = undefined;
  }
  if (originalPublicUrl === undefined) delete process.env.OPENSCOUT_BROKER_URL;
  else process.env.OPENSCOUT_BROKER_URL = originalPublicUrl;
  if (originalBrokerUrl === undefined) delete process.env.OPENSCOUT_BROKER_INTERNAL_URL;
  else process.env.OPENSCOUT_BROKER_INTERNAL_URL = originalBrokerUrl;
  if (originalSocketPath === undefined) delete process.env.OPENSCOUT_BROKER_SOCKET_PATH;
  else process.env.OPENSCOUT_BROKER_SOCKET_PATH = originalSocketPath;
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
  if (usedBroker) expect(requests).not.toHaveLength(0);
});

test("empty provider and terminal registry fixtures retain empty mobile shapes", async () => {
  // Terminal records are read in a worker thread, which module mocks do not
  // reach and which copies the environment when it starts. Give it an empty
  // fixture registry, and start it after the environment points there.
  const originalControlHome = process.env.OPENSCOUT_CONTROL_HOME;
  process.env.OPENSCOUT_CONTROL_HOME = fixtureRoot;
  const store = new SQLiteControlPlaneStore(join(fixtureRoot, "control-plane.sqlite"));
  mobileReadWorker.close();
  try {
    expect(await getScoutMobileServiceBudgets()).toEqual({ budgets: [] });
    expect(await getScoutMobileTerminals()).toEqual({ terminals: [] });
  } finally {
    mobileReadWorker.close();
    store.close();
    if (originalControlHome === undefined) delete process.env.OPENSCOUT_CONTROL_HOME;
    else process.env.OPENSCOUT_CONTROL_HOME = originalControlHome;
  }
});

test("mobile runtime capabilities hide the duplicate Grok harness", async () => {
  const catalog = await getScoutMobileRuntimeCapabilities(undefined, async () => null);
  expect(catalog.harnesses.map((harness) => harness.id)).not.toContain("grok");
  expect(catalog.harnesses.map((harness) => harness.id)).toContain("grok-acp");
});

test("mobile agent and session lists report an unavailable runtime", async () => {
  installBrokerSnapshot(null);
  await expect(getScoutMobileAgents()).rejects.toThrow("unavailable");
  await expect(getScoutMobileSessions()).rejects.toThrow("unavailable");
});

test("mobile agent and session lists accept a successful empty snapshot", async () => {
  installBrokerSnapshot({ agents: {}, conversations: {}, messages: {} });
  expect(await getScoutMobileAgents()).toEqual([]);
  expect(await getScoutMobileSessions()).toEqual([]);
});

test("mobile Comms reports a failed runtime read instead of clearing saved rows", async () => {
  installBrokerSnapshot(null);
  await expect(getScoutMobileConversations()).rejects.toThrow("unavailable");
  await expect(getScoutMobileConversationMessages("empty")).rejects.toThrow("unavailable");
});

test("mobile Comms accepts an empty directory and history from a successful read", async () => {
  installBrokerSnapshot({ conversations: {}, messages: {} });
  expect(await getScoutMobileConversations()).toEqual([]);
  expect(await getScoutMobileConversationMessages("empty")).toEqual([]);
});

describe("getScoutMobileSessionSnapshot", () => {
  test("rebases stale macOS account paths onto the current Scout home", () => {
    expect(rehomeScoutMobileWorkspacePath("/Users/previous/dev/dewey", "/Users/current"))
      .toBe("/Users/current/dev/dewey");
    expect(rehomeScoutMobileWorkspacePath("/opt/projects/dewey", "/Users/current"))
      .toBe(null);
  });

  test("does not render queued delivery flights as assistant thinking turns", async () => {
    installBrokerSnapshot(
      brokerSnapshotWithFlight({
        id: "flight-queued",
        state: "queued",
        summary: "Message stored for Scout. Will deliver when online.",
      }),
    );

    const snapshot = await getScoutMobileSessionSnapshot("dm.operator.scoutbot");

    expect(snapshot.turns.map((turn) => turn.id)).toEqual(["msg-user"]);
    expect(snapshot.currentTurnId).toBe(null);
  });

  test("shows what a start held for host memory waits for, without a current turn", async () => {
    installBrokerSnapshot(
      brokerSnapshotWithFlight({
        id: "flight-held",
        state: "queued",
        summary: "Waiting to start a local worker: host memory pressure.",
        metadata: { dispatchOutcome: { status: "not_submitted", reason: "host_launch_admission", checkedAt: 1 } },
      }),
    );

    const snapshot = await getScoutMobileSessionSnapshot("dm.operator.scoutbot");

    expect(snapshot.turns.map((turn) => turn.id)).toEqual(["msg-user", "flight:flight-held"]);
    expect(snapshot.turns.at(-1)?.blocks[0]?.block.text).toBe("Waiting to start a local worker: host memory pressure.");
    expect(snapshot.currentTurnId).toBe(null);
  });

  test("renders running flights as assistant working turns", async () => {
    installBrokerSnapshot(
      brokerSnapshotWithFlight({
        id: "flight-running",
        state: "running",
        summary: "Working on it.",
      }),
    );

    const snapshot = await getScoutMobileSessionSnapshot("dm.operator.scoutbot");

    expect(snapshot.turns.map((turn) => turn.id)).toEqual([
      "msg-user",
      "flight:flight-running",
    ]);
    expect(snapshot.currentTurnId).toBe("flight:flight-running");
    expect(snapshot.turns.at(-1)?.blocks[0]?.block.text).toBe("Working on it.");
  });

  test("hides requester wait timeout statuses from mobile message pages", async () => {
    const brokerSnapshot = brokerSnapshotWithFlight({
      id: "flight-requester-timeout",
      state: "waiting",
      summary: "Scout is still working; Scout stopped waiting for a synchronous result after 300000ms.",
      metadata: {
        requesterTimedOut: true,
        timeoutScope: "requester_wait",
      },
    });
    (brokerSnapshot.messages as Record<string, unknown>)["msg-timeout-status"] = {
      id: "msg-timeout-status",
      conversationId: "dm.operator.scoutbot",
      actorId: "scout",
      class: "status",
      body: "Scout is still working; Scout stopped waiting for a synchronous result after 300000ms.",
      visibility: "private",
      policy: "durable",
      createdAt: Date.now() - 1_500,
      metadata: {
        source: "broker",
        invocationId: "inv-flight-requester-timeout",
        flightId: "flight-requester-timeout",
      },
    };
    installBrokerSnapshot(brokerSnapshot);

    const snapshot = await getScoutMobileSessionSnapshot("dm.operator.scoutbot");

    expect(snapshot.turns.map((turn) => turn.id)).toEqual(["msg-user"]);
    expect(snapshot.currentTurnId).toBe(null);
  });

  test("reads the same for one page however much this host has recorded", async () => {
    const day = brokerSnapshotWithFlight({ id: "flight-running", state: "running", summary: "Working on it." });
    installBrokerSnapshot(day);
    const read = async () => {
      requests = [];
      expect((await getScoutMobileSessionSnapshot("dm.operator.scoutbot")).turns).toHaveLength(25);
      return requests.map((path) => path.replace(/since=\d+/, "since=day")).sort();
    };
    const record = (count: number) => {
      for (let i = 0; i < count; i += 1) {
        addMessage(day, `mine-${i}`, { at: i });
        addMessage(day, `other-${i}`, { at: i, conversationId: `chat-${i}` });
      }
    };
    record(40);
    const few = await read();
    record(400);
    expect(await read()).toEqual(few);
    expect(few).toEqual([
      "/v1/actor/scoutbot",
      "/v1/conversation/dm.operator.scoutbot",
      "/v1/endpoint?limit=250&maxBytes=262144&actorId=scoutbot",
      ...["queued", "running", "waiting"].map((state) =>
        `/v1/flight?limit=250&maxBytes=262144&targetActorId=scoutbot&state=${state}`),
      "/v1/messages?conversationId=dm.operator.scoutbot&since=day&limit=25",
    ]);
  });

  test("fills a page past messages it does not show", async () => {
    const day = brokerSnapshotWithFlight({ id: "flight-queued", state: "queued", summary: "Stored." });
    for (let i = 0; i < 24; i += 1) addMessage(day, `shown-${i}`, { at: i });
    for (let i = 24; i < 60; i += 1) addMessage(day, `hidden-${i}`, { at: i,
      metadata: { source: "broker-channel-attention", brokerGenerated: true, attentionKind: "channel_pointer" } });
    installBrokerSnapshot(day);

    const snapshot = await getScoutMobileSessionSnapshot("dm.operator.scoutbot", { limit: 20 });

    expect(snapshot.turns.map((turn) => turn.id)).toEqual(
      [...Array.from({ length: 19 }, (_, i) => `shown-${i + 5}`), "msg-user"]);
    expect(snapshot.history.hasOlder).toBe(true);
  });

  test("keeps the rest of the day, and the newest answer, on a page longer than one read", async () => {
    const day = brokerSnapshotWithFlight({ id: "flight-queued", state: "queued", summary: "Stored." });
    for (let i = 0; i < 600; i += 1) addMessage(day, `m-${i}`, { at: i });
    installBrokerSnapshot(day);
    expect(await getScoutMobileConversationMessages("dm.operator.scoutbot", 1_000)).toHaveLength(601);

    addMessage(day, "answer", { at: 0, createdAt: Date.now() });
    const rows = await getScoutMobileConversationMessages("dm.operator.scoutbot", 1_000);

    expect([rows.length, rows[0]?.id, rows.at(-1)?.id]).toEqual([602, "m-0", "answer"]);
    const older = await getScoutMobileSessionSnapshot("dm.operator.scoutbot", { beforeTurnId: "m-50", limit: 2 });
    expect(older.turns.map((turn) => turn.id)).toEqual(["m-48", "m-49"]);
  });

  test("opens an agent's chat by the agent's id, as it is now", async () => {
    const day = brokerSnapshotWithFlight({ id: "flight-queued", state: "queued", summary: "Stored." });
    installBrokerSnapshot(day);
    expect((await getScoutMobileSessionSnapshot("scoutbot")).session.id).toBe("dm.operator.scoutbot");

    addMessage(day, "answer", { at: 0, createdAt: Date.now() });

    expect((await getScoutMobileSessionSnapshot("scoutbot")).turns.map((turn) => turn.id)).toEqual(["msg-user", "answer"]);
  });

  test("falls back when a resolved conversation has no title", async () => {
    const brokerSnapshot = brokerSnapshotWithFlight({
      id: "flight-running",
      state: "running",
      summary: "Working on it.",
    });
    delete (brokerSnapshot.conversations["dm.operator.scoutbot"] as { title?: string }).title;
    installBrokerSnapshot(brokerSnapshot);

    const snapshot = await getScoutMobileSessionSnapshot("dm.operator.scoutbot");

    expect(snapshot.session.name).toBe("Scout");
  });

  test("falls back when a comms conversation has no title", async () => {
    const brokerSnapshot = brokerSnapshotWithFlight({
      id: "flight-running",
      state: "running",
      summary: "Working on it.",
    });
    delete (brokerSnapshot.conversations["dm.operator.scoutbot"] as { title?: string }).title;
    installBrokerSnapshot(brokerSnapshot);

    const conversations = await getScoutMobileConversations();

    expect(conversations.find((conversation) => conversation.id === "dm.operator.scoutbot")?.title).toBe("Scout");
  });

  test("builds Home activity from broker-mediated conversation messages", async () => {
    const brokerSnapshot = brokerSnapshotWithFlight({
      id: "flight-running",
      state: "running",
      summary: "Working on it.",
    });
    (brokerSnapshot.messages as Record<string, unknown>)["msg-agent"] = {
      id: "msg-agent",
      conversationId: "dm.operator.scoutbot",
      actorId: "scoutbot",
      class: "agent",
      body: "Finished the requested change.",
      visibility: "private",
      policy: "durable",
      createdAt: Date.now() - 2_000,
    };
    installBrokerSnapshot(brokerSnapshot);

    const activity = await getScoutMobileActivity({ limit: 2 });

    expect(activity.map((row) => row.id)).toEqual(["msg-agent", "msg-user"]);
    expect(activity[0]).toMatchObject({
      kind: "message",
      actorId: "scoutbot",
      actorName: "Scout",
      detail: "Finished the requested change.",
      conversationId: "dm.operator.scoutbot",
    });
  });

  test("orders agents by endpoint freshness and keeps wakeable cold agents available", async () => {
    const brokerSnapshot = brokerSnapshotWithFlight({
      id: "flight-queued",
      state: "queued",
      summary: "Queued",
    }) as ReturnType<typeof brokerSnapshotWithFlight> & {
      agents: Record<string, Record<string, unknown>>;
      endpoints: Record<string, Record<string, unknown>>;
      messages: Record<string, Record<string, unknown>>;
      flights: Record<string, Record<string, unknown>>;
    };
    brokerSnapshot.flights = {};
    brokerSnapshot.endpoints["endpoint-scoutbot"] = {
      ...brokerSnapshot.endpoints["endpoint-scoutbot"],
      state: "offline",
      metadata: { source: "scoutbot", lastCompletedAt: 10_000 } as { source: string } & Record<string, unknown>,
    };
    brokerSnapshot.agents.old = {
      id: "old",
      kind: "agent",
      definitionId: "old",
      displayName: "Old",
      handle: "old",
      wakePolicy: "manual",
    };
    brokerSnapshot.endpoints["endpoint-old"] = {
      id: "endpoint-old",
      agentId: "old",
      nodeId: "node-1",
      harness: "codex",
      transport: "codex_app_server",
      state: "active",
      metadata: { lastSeenAt: 5_000 },
    };
    brokerSnapshot.messages["msg-old"] = {
      id: "msg-old",
      conversationId: "dm.operator.scoutbot",
      actorId: "old",
      class: "agent",
      body: "older activity",
      visibility: "private",
      policy: "durable",
      createdAt: 9_000,
    };
    installBrokerSnapshot(brokerSnapshot);

    const agents = await getScoutMobileAgents({ limit: 2 });

    expect(agents.map((agent) => agent.id)).toEqual(["scoutbot", "old"]);
    expect(agents[0]?.state).toBe("available");
    expect(agents[0]?.lastActiveAt).toBe(10_000_000);
  });

  test("uses the live endpoint and newest activity when an agent has stale registrations", async () => {
    const brokerSnapshot = brokerSnapshotWithFlight({
      id: "flight-queued",
      state: "queued",
      summary: "Queued",
    }) as ReturnType<typeof brokerSnapshotWithFlight> & {
      endpoints: Record<string, Record<string, unknown>>;
      flights: Record<string, Record<string, unknown>>;
    };
    brokerSnapshot.flights = {};
    brokerSnapshot.endpoints["endpoint-scoutbot"] = {
      ...brokerSnapshot.endpoints["endpoint-scoutbot"],
      harness: "codex",
      state: "idle",
      metadata: { source: "scoutbot", lastSeenAt: 1_000 } as { source: string } & Record<string, unknown>,
    };
    brokerSnapshot.endpoints["endpoint-scoutbot-live"] = {
      id: "endpoint-scoutbot-live",
      agentId: "scoutbot",
      nodeId: "node-1",
      harness: "claude",
      transport: "claude_session",
      state: "active",
      projectRoot: "/Users/current/dev/openscout",
      metadata: { lastSeenAt: 20_000 },
    };
    installBrokerSnapshot(brokerSnapshot);

    const [agent] = await getScoutMobileAgents({ limit: 1 });

    expect(agent?.harness).toBe("claude");
    expect(agent?.workspaceRoot).toBe("/Users/current/dev/openscout");
    expect(agent?.state).toBe("available");
    expect(agent?.lastActiveAt).toBe(20_000_000);
  });
});

function brokerSnapshotWithFlight(flight: {
  id: string;
  state: "queued" | "running" | "waiting";
  summary: string;
  metadata?: Record<string, unknown>;
}) {
  return {
    actors: {},
    agents: {
      scoutbot: {
        id: "scoutbot",
        kind: "agent",
        definitionId: "scoutbot",
        displayName: "Scout",
        handle: "scoutbot",
      },
    },
    endpoints: {
      "endpoint-scoutbot": {
        id: "endpoint-scoutbot",
        agentId: "scoutbot",
        nodeId: "node-1",
        harness: "codex",
        transport: "codex_app_server",
        state: "active",
        metadata: { source: "scoutbot" },
      },
    },
    conversations: {
      "dm.operator.scoutbot": {
        id: "dm.operator.scoutbot",
        kind: "direct",
        title: "Scout",
        visibility: "private",
        shareMode: "local",
        participantIds: ["operator", "scoutbot"],
      },
    },
    messages: {
      "msg-user": {
        id: "msg-user",
        conversationId: "dm.operator.scoutbot",
        actorId: "operator",
        class: "agent",
        body: "/recent",
        visibility: "private",
        policy: "durable",
        createdAt: Date.now() - 3_000,
      },
    },
    flights: {
      [flight.id]: {
        id: flight.id,
        invocationId: `inv-${flight.id}`,
        requesterId: "operator",
        targetAgentId: "scoutbot",
        state: flight.state,
        summary: flight.summary,
        startedAt: Date.now() - 2_000,
        metadata: flight.metadata,
      },
    },
    nodes: {
      "node-1": { id: "node-1", name: "Test Mac" },
    },
  };
}

/** One more message in the agent's chat, in order of `at` and an hour old. */
function addMessage(
  snapshot: ReturnType<typeof brokerSnapshotWithFlight>,
  id: string,
  { at, ...rest }: { at: number; conversationId?: string; createdAt?: number; metadata?: Record<string, unknown> },
) {
  (snapshot.messages as Record<string, unknown>)[id] = {
    id,
    conversationId: "dm.operator.scoutbot",
    actorId: "scoutbot",
    class: "agent",
    body: id,
    visibility: "private",
    policy: "durable",
    createdAt: Date.now() - 3_600_000 + at * 1_000,
    ...rest,
  };
}

function installBrokerSnapshot(snapshot: unknown) {
  requests = [];
  // The core client uses the HTTP broker wire, not the legacy in-process registry.
  // Pair the control endpoint with the isolated absent Unix socket above.
  const service = {
    readHealth: async () => ({
      ok: true,
      nodeId: "node-1",
      meshId: "mesh-1",
      counts: null,
    }),
    readNode: async () => ({ id: "node-1", name: "Test Mac" }) as never,
    readSnapshot: async () => snapshot as never,
  };
  broker = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      requests.push(url.pathname + url.search);
      if (snapshot === null) return new Response("unavailable", { status: 503 });
      switch (url.pathname) {
        case "/health": return Response.json(await service.readHealth());
        case "/v1/node": return Response.json(await service.readNode());
      }
      return respondSpineSnapshot(url, await service.readSnapshot(), await service.readNode())
        ?? new Response("unexpected broker route", { status: 404 });
    },
  });
  process.env.OPENSCOUT_BROKER_URL = process.env.OPENSCOUT_BROKER_INTERNAL_URL = broker.url.origin;
}
