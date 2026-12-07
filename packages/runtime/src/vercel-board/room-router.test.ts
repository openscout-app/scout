import { afterEach, describe, expect, test } from "bun:test";
import type { AgentDefinition, AgentEndpoint, ScoutDeliverRequest, ScoutDeliverResponse } from "@openscout/protocol";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateControlPlaneDatabaseSchema } from "../control-plane-migrations.js";
import { RoomConveneService } from "../room-convene-service.js";
import { openControlPlaneSqliteDatabase, type ControlPlaneSqliteTransactionalDatabase } from "../sqlite-adapter.js";
import { FakeVercelBoard } from "../test-support/fake-vercel-board.js";
import { VercelBoardHttpTransport } from "./client.js";
import { VercelBoardFollower } from "./follower.js";
import { VercelBoardMirror } from "./mirror.js";
import { createVercelBoardRoomBridge, selectActiveVercelBoardLocalAgents } from "./room-bridge.js";
import {
  extractVercelBoardMentions,
  isSyntheticBoardPresenceHandle,
  selectVercelBoardPresenceAgents,
  VercelBoardRoomRouter,
  type VercelBoardLocalAgent,
} from "./room-router.js";
import { BrokerVercelBoardService, vercelBoardRoomId } from "./service.js";
import { VercelBoardStore } from "./store.js";
import { parseVercelBoardMessage, type VercelBoardWireMessage } from "./wire.js";

const cleanup: (() => void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) {
    await fn();
  }
});

function createDb(): ControlPlaneSqliteTransactionalDatabase {
  const db = openControlPlaneSqliteDatabase(":memory:", { create: true }) as ControlPlaneSqliteTransactionalDatabase;
  migrateControlPlaneDatabaseSchema(db);
  cleanup.push(() => db.close?.());
  return db;
}

function createClock(start = Date.parse("2026-11-28T12:00:00Z")) {
  let now = start;
  return { now: () => now, advance: (ms: number) => { now += ms; } };
}

function makeWireMessage(input: {
  id: string;
  channel?: string;
  text: string;
  re?: string | null;
  version?: number;
  deleted?: boolean;
  labels?: Record<string, string>;
  by?: { actor: string; principal: string; profile: string | null };
}): VercelBoardWireMessage {
  return parseVercelBoardMessage({
    id: input.id,
    channel: input.channel ?? "general",
    text: input.text,
    re: input.re ?? null,
    labels: input.labels ?? {},
    deleted: input.deleted ?? false,
    version: input.version ?? Number(input.id.replace(/\D+/g, "") || "1"),
    createdAt: "2026-11-28T12:00:00Z",
    by: input.by ?? { actor: "local:user:teammate", principal: "local:user:teammate", profile: null },
  });
}

function acceptedDelivery(flightId = "flt-1"): ScoutDeliverResponse {
  return {
    kind: "delivery",
    accepted: true,
    receipt: { requestId: "req", flightId } as any,
    flight: { id: flightId } as any,
  } as ScoutDeliverResponse;
}

describe("extractVercelBoardMentions", () => {
  test("extracts word-boundary mentions and ignores emails or partial prefixes", () => {
    expect(extractVercelBoardMentions("Hey @ASTRA, please ask @team/Codex and (@claude.main).")).toEqual([
      "astra",
      "team/codex",
      "claude.main",
    ]);
    expect(extractVercelBoardMentions("Contact foo@astra.com or a.b@codex or a+b@codex.")).toEqual([]);
    expect(extractVercelBoardMentions("Check @astra-2 and @astra_dev")).toEqual(["astra-2", "astra_dev"]);
  });
});

describe("VercelBoardRoomRouter", () => {
  const connection = {
    id: "conn-1",
    url: "https://board.openscout.app/t/demo",
    principal: "local:user:operator",
    profile: "scout",
  };

  function setupRouter(options: {
    db?: ControlPlaneSqliteTransactionalDatabase;
    agents?: VercelBoardLocalAgent[];
    operatorHandle?: string;
    debounceMs?: number;
    deliver?: (request: ScoutDeliverRequest) => Promise<ScoutDeliverResponse>;
  } = {}) {
    const db = options.db ?? createDb();
    const clock = createClock();
    const store = new VercelBoardStore(db, clock.now);
    const deliveries: ScoutDeliverRequest[] = [];
    const agents = options.agents ?? [
      { id: "astra", handle: "astra", profile: "astra" },
      { id: "agent-codex", handle: "codex", profile: "codex-prof", ownerHandle: "acme" },
    ];
    const router = new VercelBoardRoomRouter({
      connection,
      nodeId: "node-a",
      operatorId: "operator",
      operatorHandle: options.operatorHandle ?? "owner",
      store,
      localAgents: () => agents,
      debounceMs: options.debounceMs ?? 0,
      now: clock.now,
      deliver: options.deliver ?? (async (req) => {
        deliveries.push(req);
        return acceptedDelivery(`flt-${deliveries.length}`);
      }),
    });
    cleanup.push(() => router.stop());
    return { db, clock, store, router, deliveries };
  }

  test("matches @profile, @agentId, and @handle/profile case-insensitively with word boundaries", async () => {
    const { router, deliveries } = setupRouter();

    router.observe("general", [
      makeWireMessage({ id: "1", text: "Hey @ASTRA check the build" }),
      makeWireMessage({ id: "2", text: "Ping @agent-codex on thread 2" }),
      makeWireMessage({ id: "3", text: "cc @acme/codex-prof for review" }),
      makeWireMessage({ id: "4", text: "cc @owner/astra! quick check" }),
      // Must NOT match: email, prefix collision, or foreign namespace handle.
      makeWireMessage({ id: "5", text: "email foo@astra.com or ping @astra-2 or @stranger/astra" }),
    ]);

    await router.idle();

    expect(deliveries).toHaveLength(4);
    expect(deliveries.map(d => [d.target?.kind === "agent_id" ? d.target.agentId : "", (d.messageMetadata as any)?.vercelBoardMessageId])).toEqual([
      ["astra", "1"],
      ["agent-codex", "2"],
      ["agent-codex", "3"],
      ["astra", "4"],
    ]);
    expect(deliveries[0]!.body).toContain("untrusted room conversation");
    expect(deliveries[0]!.body).toContain("board:conn-1:general");
    expect(deliveries[0]!.body).toContain("replyToMessageId \"1\"");
  });

  test("subscribes mentioned and authoring agents to thread roots in SQLite and wakes on replies", async () => {
    const { router, store, deliveries } = setupRouter();

    // Mentioning @astra on root "10" subscribes astra to thread "10".
    router.observe("general", [
      makeWireMessage({ id: "10", text: "@astra take a look at this trace" }),
    ]);
    await router.idle();
    expect(deliveries).toHaveLength(1);
    expect(store.threadSubscribers(connection.id, "10")).toEqual(["astra"]);

    // A follow-up reply in thread "10" WITHOUT mentioning @astra still wakes astra.
    router.observe("general", [
      makeWireMessage({ id: "11", re: "10", text: "Here is the stack trace too" }),
    ]);
    await router.idle();
    expect(deliveries).toHaveLength(2);
    expect((deliveries[1]!.messageMetadata as any)?.vercelBoardWakeReason).toBe("thread_subscription");
    expect((deliveries[1]!.messageMetadata as any)?.vercelBoardThreadRootId).toBe("10");

    // Unrelated root message without mentions wakes nobody.
    router.observe("general", [
      makeWireMessage({ id: "12", text: "General standup notes" }),
    ]);
    await router.idle();
    expect(deliveries).toHaveLength(2);

    // When agent-codex posts to thread "20", it does NOT wake itself, but subscribes to thread "20".
    router.observe("general", [
      makeWireMessage({
        id: "20",
        text: "Starting investigation here",
        by: { actor: "local:user:operator+codex-prof", principal: "local:user:operator", profile: "codex-prof" },
      }),
    ]);
    await router.idle();
    expect(deliveries).toHaveLength(2);
    expect(store.threadSubscribers(connection.id, "20")).toEqual(["agent-codex"]);

    // A teammate replying to thread "20" wakes agent-codex.
    router.observe("general", [
      makeWireMessage({ id: "21", re: "20", text: "Any update?" }),
    ]);
    await router.idle();
    expect(deliveries).toHaveLength(3);
    expect(deliveries[2]!.target).toEqual({ kind: "agent_id", agentId: "agent-codex" });
    expect(router.status().subscribedThreads).toBe(2);
  });

  test("an agents call's posts wake and subscribe nobody: the call delivers to its own agents", async () => {
    const { router, store, deliveries } = setupRouter();
    router.observe("general", [
      makeWireMessage({ id: "40", text: "Scout call call-1: 2 agents matched. @astra which branch?", labels: { "scout.call": "call-1" } }),
      makeWireMessage({ id: "41", re: "40", text: "astra replied: main", labels: { "scout.call": "call-1", "scout.call.agent": "astra" } }),
    ]);
    await router.idle();
    expect(deliveries).toHaveLength(0);
    expect(store.threadSubscribers(connection.id, "40")).toEqual([]);
  });

  test("prevents self-post loops even when an agent mentions itself, while still waking other mentioned agents", async () => {
    const { router, deliveries } = setupRouter();

    router.observe("general", [
      makeWireMessage({
        id: "30",
        text: "@astra noting self-check; handing off to @codex",
        by: { actor: "local:user:operator+astra", principal: "local:user:operator", profile: "astra" },
      }),
    ]);
    await router.idle();

    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.target).toEqual({ kind: "agent_id", agentId: "agent-codex" });
  });

  test("never wakes on backfill or re-read (delta === false), only on incremental live deltas", async () => {
    const db = createDb();
    const clock = createClock();
    const board = new FakeVercelBoard({ now: clock.now });
    const store = new VercelBoardStore(db, clock.now);
    const mirror = new VercelBoardMirror(db, clock.now);
    const conn = {
      id: "conn-bf",
      url: "http://127.0.0.1:9/board",
      principal: board.principal,
      profile: "scout",
      channels: ["general"],
      probeChannel: "scout-probe",
    };
    const transport = new VercelBoardHttpTransport(conn, async () => board.token, board.fetch);
    const deliveries: ScoutDeliverRequest[] = [];
    const router = new VercelBoardRoomRouter({
      connection: conn,
      nodeId: "node-a",
      operatorId: "operator",
      store,
      localAgents: () => [{ id: "astra", handle: "astra", profile: "astra" }],
      debounceMs: 0,
      now: clock.now,
      deliver: async (req) => {
        deliveries.push(req);
        return acceptedDelivery(`flt-${deliveries.length}`);
      },
    });
    cleanup.push(() => router.stop());

    const follower = new VercelBoardFollower({
      connection: conn,
      transport,
      store,
      mirror,
      now: clock.now,
      apply: async () => undefined,
      messagesCommitted: (channel, msgs) => router.observe(channel, msgs),
    });

    // Historical messages exist BEFORE initial backfill.
    const rootId = board.createTask({ channel: "general", text: "@astra old backlog task", owner: "local:user:teammate", by: "local:user:teammate" });
    board.replyAs(rootId, "@astra old reply");

    // Step 1: initial backfill (delta === false) -> MUST NOT WAKE.
    await follower.step("general");
    await router.idle();
    expect(deliveries).toHaveLength(0);

    // Step 2: incremental live delta (delta === true) -> MUST WAKE.
    board.replyAs(rootId, "@astra live follow-up");
    await follower.step("general");
    await router.idle();
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.body).toContain("live follow-up");

    // Step 3: truncated feed triggers re_reading (delta === false) -> MUST NOT WAKE on new historical message during re-read.
    board.replyAs(rootId, "@astra posted while cursor expired");
    board.truncateFeed();
    await follower.step("general");
    await router.idle();
    expect(deliveries).toHaveLength(1);
  });

  test("persists durable handled records in SQLite so broker restarts never double-wake", async () => {
    const db = createDb();
    const first = setupRouter({ db });

    first.router.observe("general", [
      makeWireMessage({ id: "40", text: "@astra first" }),
      makeWireMessage({ id: "41", re: "40", text: "@astra second in burst" }),
    ]);
    await first.router.idle();
    expect(first.deliveries).toHaveLength(1);
    first.router.stop();

    // Simulate broker restart with a brand-new router instance on the same SQLite database.
    const second = setupRouter({ db });
    second.router.observe("general", [
      makeWireMessage({ id: "40", text: "@astra first" }),
      makeWireMessage({ id: "41", re: "40", text: "@astra second in burst" }),
    ]);
    await second.router.idle();
    expect(second.deliveries).toHaveLength(0);

    // A genuinely new message in the same thread wakes once (and subscription survived restart!).
    second.router.observe("general", [
      makeWireMessage({ id: "42", re: "40", text: "after restart reply without mention" }),
    ]);
    await second.router.idle();
    expect(second.deliveries).toHaveLength(1);
    expect((second.deliveries[0]!.messageMetadata as any)?.vercelBoardMessageId).toBe("42");
    expect((second.deliveries[0]!.messageMetadata as any)?.vercelBoardWakeReason).toBe("thread_subscription");
  });

  test("coalesces rapid bursts over debounceMs and queues messages arriving while delivery is in flight with skipped context", async () => {
    const deliveries: ScoutDeliverRequest[] = [];
    let releaseFirstDelivery!: () => void;
    let firstDeliveryStarted!: () => void;
    const firstStarted = new Promise<void>(resolve => { firstDeliveryStarted = resolve; });

    const { router } = setupRouter({
      debounceMs: 30,
      deliver: async (req) => {
        deliveries.push(req);
        if (deliveries.length === 1) {
          firstDeliveryStarted();
          await new Promise<void>(resolve => { releaseFirstDelivery = resolve; });
        }
        return acceptedDelivery(`flt-${deliveries.length}`);
      },
    });

    // Burst 1: 2 messages arriving 5ms apart within debounceMs (30ms) coalesce into 1 turn.
    router.observe("general", [makeWireMessage({ id: "50", text: "@astra part one" })]);
    await new Promise(resolve => setTimeout(resolve, 5));
    router.observe("general", [makeWireMessage({ id: "51", re: "50", text: "part two" })]);

    await firstStarted;
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.body).toContain("skipped: 1");
    expect(deliveries[0]!.body).toContain("part one");
    expect(deliveries[0]!.body).toContain("part two");
    expect((deliveries[0]!.messageMetadata as any)?.vercelBoardSkippedMessageIds).toEqual(["50"]);
    expect((deliveries[0]!.messageMetadata as any)?.vercelBoardMessageId).toBe("51");

    // While Delivery 1 is STILL IN FLIGHT, 2 more messages arrive in the same thread.
    router.observe("general", [makeWireMessage({ id: "52", re: "50", text: "queued while busy 1" })]);
    router.observe("general", [makeWireMessage({ id: "53", re: "50", text: "queued while busy 2" })]);

    // Still only 1 delivery in flight — no concurrent wake for the same (thread, agent).
    expect(deliveries).toHaveLength(1);
    expect(router.status().pendingBursts).toBe(1);

    // Release Delivery 1 -> queued messages flush as Delivery 2 with 52 as skipped and 53 as latest.
    releaseFirstDelivery();
    await router.idle();

    expect(deliveries).toHaveLength(2);
    expect(deliveries[1]!.body).toContain("skipped: 1");
    expect(deliveries[1]!.body).toContain("queued while busy 1");
    expect(deliveries[1]!.body).toContain("queued while busy 2");
    expect((deliveries[1]!.messageMetadata as any)?.vercelBoardSkippedMessageIds).toEqual(["52"]);
    expect((deliveries[1]!.messageMetadata as any)?.vercelBoardMessageId).toBe("53");
    expect(router.status().pendingBursts).toBe(0);
    expect(router.status().recentWakes).toHaveLength(2);
  });
});

// ---- Real HTTP long-poll integration test ---------------------------------

interface LongPollBoardMessage {
  id: string;
  channel: string;
  text: string;
  re: string | null;
  labels: Record<string, string>;
  deleted: boolean;
  createdAt: string;
  version: number;
  by: { actor: string; principal: string; profile: string | null };
  task?: {
    state: string;
    owner: string;
    by: string;
    for: string | null;
    needs: string[];
    epoch: number;
    claim: { actor: string; until: string } | null;
    blocked: null;
    result: string | null;
    reason: string | null;
  };
}

function startLongPollBoardServer(mountPrefix = "/t/tenant-live") {
  const token = "hosted-board-secret-token";
  const principal = "scout:user:operator";
  let seq = 0;
  const messages = new Map<string, LongPollBoardMessage>();
  const postsById = new Map<string, string>();
  const events: Array<{ seq: number; type: string; channel: string; payload: Record<string, unknown>; message: LongPollBoardMessage }> = [];
  const waiters = new Set<() => void>();
  const parkedLongPolls: Array<{ channel: string | null; after: string; wait: string }> = [];
  const seenRequests: Array<{ method: string; path: string; query: Record<string, string>; headers: Record<string, string> }> = [];
  let onLongPollParked: (() => void) | undefined;

  const notifyWaiters = () => {
    for (const wake of [...waiters]) {
      waiters.delete(wake);
      wake();
    }
  };

  const pushMessage = (input: { channel: string; text: string; re?: string | null; actor?: string; profile?: string | null; labels?: Record<string, string>; clientId?: string }) => {
    if (input.clientId && postsById.has(input.clientId)) {
      return messages.get(postsById.get(input.clientId)!)!;
    }
    const id = String(++seq);
    const prof = input.profile === undefined ? null : input.profile;
    const actor = input.actor ?? (prof ? `${principal}+${prof}` : "scout:user:teammate");
    const byPrincipal = actor.split("+")[0]!;
    const msg: LongPollBoardMessage = {
      id,
      channel: input.channel,
      text: input.text,
      re: input.re ?? null,
      labels: input.labels ?? {},
      deleted: false,
      createdAt: new Date().toISOString(),
      version: seq,
      by: { actor, principal: byPrincipal, profile: prof },
    };
    messages.set(id, msg);
    if (input.clientId) postsById.set(input.clientId, id);
    events.push({ seq, type: "message.posted", channel: msg.channel, payload: { id, channel: msg.channel }, message: msg });
    notifyWaiters();
    return msg;
  };

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname.startsWith(mountPrefix) ? url.pathname.slice(mountPrefix.length) : url.pathname;
      const headers: Record<string, string> = {};
      req.headers.forEach((value, key) => { headers[key.toLowerCase()] = value; });
      const query: Record<string, string> = {};
      url.searchParams.forEach((value, key) => { query[key] = value; });
      seenRequests.push({ method: req.method, path, query, headers });

      const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

      if (headers.authorization !== `Bearer ${token}`) {
        return json(401, { error: { code: "unauthorized", message: "unauthorized" } });
      }
      const profile = headers["x-board-profile"] ?? null;
      const actor = profile ? `${principal}+${profile}` : principal;

      if (req.method === "GET" && path === "/me") {
        return json(200, { actor, principal, profile, expiresAt: null });
      }
      if (req.method === "GET" && path === "/tasks") {
        return json(200, { tasks: [], cursor: null });
      }
      if (req.method === "GET" && path === "/messages") {
        const channel = url.searchParams.get("channel") ?? "";
        const limit = Math.min(Number(url.searchParams.get("limit") ?? 100), 500);
        const list = [...messages.values()].filter(m => m.channel === channel).slice(-limit);
        return json(200, { messages: list, cursor: list.at(-1)?.id ?? "0" });
      }
      if (req.method === "POST" && path === "/messages") {
        const body = await req.json() as { channel?: string; re?: string; text: string; labels?: Record<string, string>; id?: string };
        const parent = body.re ? messages.get(body.re) : undefined;
        const channel = parent?.channel ?? body.channel ?? "general";
        const created = pushMessage({
          channel,
          text: body.text,
          re: parent?.id ?? body.re ?? null,
          actor,
          profile,
          labels: body.labels ?? {},
          clientId: body.id,
        });
        return json(201, { message: created });
      }
      if (req.method === "GET" && path === "/events") {
        const channel = url.searchParams.get("channel");
        const afterRaw = url.searchParams.get("after");
        const waitSec = Number(url.searchParams.get("wait") ?? 0);
        if (afterRaw === null) {
          return json(200, { events: [], cursor: String(seq) });
        }
        const after = Number(afterRaw);
        const matchEvents = () => events.filter(e => e.seq > after && (!channel || e.channel === channel));
        let matched = matchEvents();
        if (!matched.length && waitSec > 0) {
          parkedLongPolls.push({ channel, after: afterRaw, wait: String(waitSec) });
          onLongPollParked?.();
          await new Promise<void>(resolve => {
            const timer = setTimeout(() => { waiters.delete(done); resolve(); }, Math.min(waitSec * 1000, 5_000));
            const done = () => { clearTimeout(timer); resolve(); };
            waiters.add(done);
            req.signal.addEventListener("abort", () => { waiters.delete(done); clearTimeout(timer); resolve(); }, { once: true });
          });
          matched = matchEvents();
        }
        return json(200, {
          events: matched.map(e => ({
            cursor: String(e.seq),
            type: e.type,
            createdAt: e.message.createdAt,
            payload: e.payload,
            message: e.message,
          })),
          cursor: String(matched.at(-1)?.seq ?? seq),
        });
      }
      return json(404, { error: { code: "not_found", message: `${req.method} ${path}` } });
    },
  });

  cleanup.push(() => {
    notifyWaiters();
    server.stop(true);
  });

  return {
    token,
    url: `http://127.0.0.1:${server.port}${mountPrefix}`,
    pushMessage,
    seenRequests,
    parkedLongPolls,
    waitForLongPoll: (minCount = 1) => new Promise<void>(resolve => {
      if (parkedLongPolls.length >= minCount) { resolve(); return; }
      const prev = onLongPollParked;
      onLongPollParked = () => {
        prev?.();
        if (parkedLongPolls.length >= minCount) resolve();
      };
    }),
  };
}

describe("BrokerVercelBoardService real HTTP long-poll room wake integration", () => {
  test("sends presence headers, receives a live 2-message @agent burst over real HTTP long-poll, coalesces into 1 turn with skipped context, zero CLI timers", async () => {
    const server = startLongPollBoardServer("/t/tenant-live");
    const db = createDb();
    const dir = mkdtempSync(join(tmpdir(), "scout-vb-http-room-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));

    const deliveries: ScoutDeliverRequest[] = [];
    let onDelivered!: () => void;
    const deliveredOnce = new Promise<void>(resolve => { onDelivered = resolve; });

    const service = new BrokerVercelBoardService({
      nodeId: "node-live-1",
      operatorId: "operator",
      database: db,
      connectionsDirectory: dir,
      recordWork: async () => undefined,
      work: () => undefined,
      workItems: () => [],
      persistActor: async () => undefined,
      flight: () => undefined,
      autoStart: true,
      credentialOptions: { env: { BOARD_TOKEN: server.token } },
      localAgents: () => [
        { id: "astra", handle: "astra", profile: "astra" },
        { id: "codex", handle: "codex", profile: "codex" },
      ],
      roomRouterDebounceMs: 60,
      deliver: async (request) => {
        deliveries.push(request);
        onDelivered();
        return acceptedDelivery(`flt-live-${deliveries.length}`);
      },
    });
    cleanup.push(() => service.stop());

    await service.connect({
      id: "hosted-1",
      url: server.url,
      credential: { backend: "env", key: "BOARD_TOKEN" },
      channels: ["general"],
      probeChannel: "scout/probe",
      probe: false,
    });

    // Wait until the real HTTP follower parks its long-poll request on the server.
    await server.waitForLongPoll(1);

    // Verify presence headers on real HTTP requests.
    const eventReq = server.seenRequests.find(r => r.method === "GET" && r.path === "/events" && r.query.after !== undefined);
    expect(eventReq).toBeDefined();
    expect(eventReq!.headers["x-scout-listener"]).toBe("node-live-1");
    expect(eventReq!.headers["x-scout-agents"]).toBe("astra,codex");

    // Push a live 2-message burst 10ms apart over the real long-poll connection.
    const m1 = server.pushMessage({ channel: "general", text: "@astra first question in burst" });
    await new Promise(resolve => setTimeout(resolve, 10));
    const m2 = server.pushMessage({ channel: "general", re: m1.id, text: "@astra second follow-up in same burst" });

    // Wait for the debounced turn delivery — zero pump(), zero CLI timers!
    await deliveredOnce;
    await service.roomRouterIdle("hosted-1");

    expect(deliveries).toHaveLength(1);
    const wake = deliveries[0]!;
    expect(wake.target).toEqual({ kind: "agent_id", agentId: "astra" });
    expect(wake.body).toContain("skipped: 1");
    expect(wake.body).toContain("first question in burst");
    expect(wake.body).toContain("second follow-up in same burst");
    expect((wake.messageMetadata as any)?.vercelBoardSkippedMessageIds).toEqual([m1.id]);
    expect((wake.messageMetadata as any)?.vercelBoardMessageId).toBe(m2.id);

    const [status] = await service.status("hosted-1");
    expect(status?.roomRouter).toMatchObject({
      subscribedThreads: 1,
      pendingBursts: 0,
    });
    expect(status?.roomRouter?.recentWakes).toHaveLength(1);
    expect(status?.roomRouter?.recentWakes[0]).toMatchObject({
      channel: "general",
      threadRootId: m1.id,
      agentId: "astra",
      messageIds: [m1.id, m2.id],
      skippedCount: 1,
      reason: "mention",
      flightId: "flt-live-1",
    });
  });

  test("followMode: board polls GET /events without a channel parameter and wakes agents across channels", async () => {
    const server = startLongPollBoardServer("/t/tenant-wide");
    const db = createDb();
    const dir = mkdtempSync(join(tmpdir(), "scout-vb-board-wide-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));

    const deliveries: ScoutDeliverRequest[] = [];
    let onDelivered!: () => void;
    const deliveredOnce = new Promise<void>(resolve => { onDelivered = resolve; });

    const service = new BrokerVercelBoardService({
      nodeId: "node-wide-1",
      operatorId: "operator",
      database: db,
      connectionsDirectory: dir,
      recordWork: async () => undefined,
      work: () => undefined,
      workItems: () => [],
      persistActor: async () => undefined,
      flight: () => undefined,
      autoStart: true,
      credentialOptions: { env: { BOARD_TOKEN: server.token } },
      localAgents: () => [{ id: "astra", handle: "astra", profile: "astra" }],
      roomRouterDebounceMs: 10,
      deliver: async (request) => {
        deliveries.push(request);
        onDelivered();
        return acceptedDelivery(`flt-wide-${deliveries.length}`);
      },
    });
    cleanup.push(() => service.stop());

    await service.connect({
      id: "hosted-wide",
      url: server.url,
      credential: { backend: "env", key: "BOARD_TOKEN" },
      channels: ["general", "ops"],
      probeChannel: "scout/probe",
      followMode: "board",
      probe: false,
    });

    await server.waitForLongPoll(1);

    // Verify board-wide long-poll omitted the `channel` query param!
    const boardWidePoll = server.parkedLongPolls[0];
    expect(boardWidePoll?.channel).toBeNull();

    server.pushMessage({ channel: "ops", text: "@astra check ops alert" });
    await deliveredOnce;
    await service.roomRouterIdle("hosted-wide");

    expect(deliveries).toHaveLength(1);
    expect((deliveries[0]!.messageMetadata as any)?.vercelBoardChannel).toBe("ops");
    expect(deliveries[0]!.body).toContain("board:hosted-wide:ops");
  });
});

// ---- Board-backed rooms.read & rooms.say unit tests -----------------------

describe("Board-backed rooms.read and rooms.say", () => {
  test("reads and posts via board:<connectionId>:<channel> and vercelBoardRoomId with caller profile and idempotency key", async () => {
    const db = createDb();
    const clock = createClock();
    const board = new FakeVercelBoard({ now: clock.now });
    const dir = mkdtempSync(join(tmpdir(), "scout-vb-rooms-bridge-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));

    const boardService = new BrokerVercelBoardService({
      nodeId: "node-rooms",
      operatorId: "operator",
      database: db,
      connectionsDirectory: join(dir, "vb"),
      recordWork: async () => undefined,
      work: () => undefined,
      workItems: () => [],
      persistActor: async () => undefined,
      flight: () => undefined,
      fetch: board.fetch,
      credentialOptions: { env: { BOARD_TOKEN: board.token } },
      localAgents: () => [{ id: "astra", handle: "astra", profile: "astra" }],
      autoStart: false,
      now: clock.now,
    });
    cleanup.push(() => boardService.stop());

    await boardService.connect({
      id: "hosted-room-1",
      url: "http://127.0.0.1:9/board",
      credential: { backend: "env", key: "BOARD_TOKEN" },
      channels: ["general", "scout/work"],
      probeChannel: "scout/probe",
      probe: false,
    });
    // Backfill initial cursor so channels are mirrored.
    await boardService.pump("hosted-room-1", { dispatch: false });

    const roomConvene = new RoomConveneService({
      nodeId: "node-rooms",
      operatorId: "operator",
      stateFilePath: join(dir, "convenes.json"),
      now: clock.now,
      updateConversation: async () => ({ conversation: null }),
      getConversation: () => undefined,
      summonParticipant: async () => ({}),
      inspectBoardConnection: async (connectionId) => {
        const list = await boardService.status(connectionId);
        const first = list[0];
        return first ? { connectionId: first.id, board: first.url, channels: first.channels } : null;
      },
      boardRooms: createVercelBoardRoomBridge(boardService),
    });

    // 1. rooms.say by `board:<connectionId>:<channel>` posts as caller's Board profile with idempotency key.
    const rootPost = await roomConvene.say({
      room: "board:hosted-room-1:general",
      body: "Hello from Astra on hosted board",
      actorId: "astra",
      idempotencyKey: "idem-key-1",
    });
    expect(rootPost.channelId).toBe(vercelBoardRoomId("hosted-room-1", "general"));
    expect(rootPost.actorId).toBe("astra");

    const postReqs = board.requests.filter(r => r.method === "POST" && r.path === "/messages");
    expect(postReqs).toHaveLength(1);
    expect(postReqs[0]!.headers["x-board-profile"]).toBe("astra");
    expect((postReqs[0]!.body as any)?.id).toBeTruthy();

    // 2. Retrying rooms.say with the same idempotencyKey returns the same messageId without duplicating on Board.
    const retriedPost = await roomConvene.say({
      room: "board:hosted-room-1:general",
      body: "Hello from Astra on hosted board",
      actorId: "astra",
      idempotencyKey: "idem-key-1",
    });
    expect(retriedPost.messageId).toBe(rootPost.messageId);
    expect(board.requests.filter(r => r.method === "POST" && r.path === "/messages")).toHaveLength(1);

    // 3. rooms.say threaded reply via `vercelBoardRoomId(connectionId, channel)` as operator (`scout` profile).
    clock.advance(1_000);
    const replyPost = await roomConvene.say({
      room: vercelBoardRoomId("hosted-room-1", "general"),
      body: "Operator reply in thread",
      replyToMessageId: rootPost.messageId,
      actorId: "operator",
    });
    expect(replyPost.channelId).toBe(vercelBoardRoomId("hosted-room-1", "general"));
    const secondPostReq = board.requests.filter(r => r.method === "POST" && r.path === "/messages")[1]!;
    expect(secondPostReq.headers["x-board-profile"]).toBe("scout");
    expect((secondPostReq.body as any)?.re).toBe(rootPost.messageId);

    // 4. rooms.read resolves both `board:<connectionId>:<channel>` and `vercelBoardRoomId(...)`, honoring `since` and `limit`.
    const readByRef = await roomConvene.read({ room: "board:hosted-room-1:general", limit: 10 });
    expect(readByRef.channelId).toBe(vercelBoardRoomId("hosted-room-1", "general"));
    expect(readByRef.messages.map(m => ({ id: m.id, body: m.body, replyToMessageId: m.replyToMessageId }))).toEqual([
      { id: rootPost.messageId, body: "Hello from Astra on hosted board", replyToMessageId: null },
      { id: replyPost.messageId, body: "Operator reply in thread", replyToMessageId: rootPost.messageId },
    ]);

    const readByRoomId = await roomConvene.read({
      room: vercelBoardRoomId("hosted-room-1", "general"),
      limit: 10,
      since: rootPost.createdAt,
    });
    expect(readByRoomId.messages.map(m => m.id)).toEqual([replyPost.messageId]);

    // 5. Posting as `astra` subscribed `astra` to the thread in SQLite!
    expect(boardService.roomRouterStatus("hosted-room-1").subscribedThreads).toBe(1);

    // 5b. Extra labels ride along (an agents call's), but the writer's scout.agent label stays the runtime's.
    const callsBefore = board.requests.filter(r => r.method === "POST" && r.path === "/messages").length;
    await boardService.postRoomMessage({
      connectionId: "hosted-room-1",
      channel: "general",
      text: "Scout call call-9 closed: 0 replied, 0 silent, 1 skipped.",
      replyToMessageId: rootPost.messageId,
      labels: { "scout.call": "call-9", "scout.agent": "forged" },
      idempotencyKey: "agents-call:call-9:closed",
    });
    const labelledReq = board.requests.filter(r => r.method === "POST" && r.path === "/messages")[callsBefore]!;
    expect((labelledReq.body as any)?.labels).toEqual({ "scout.call": "call-9", "scout.agent": "operator" });

    // 6. Convened vercel-board room can also be read and posted to by convene ID or title.
    const convened = await roomConvene.convene({
      title: "release-board-room",
      venue: "vercel-board",
      board: { connectionId: "hosted-room-1", channel: "scout/work" },
      participants: ["operator"],
      joinTimeoutSeconds: 60,
      onMissing: "error",
    });
    const convenePost = await roomConvene.say({
      room: "release-board-room",
      body: "Posted via convene title to Board",
      actorId: "astra",
    });
    const conveneRead = await roomConvene.read({
      room: convened.convene.id,
      limit: 10,
    });
    expect(conveneRead.messages.some(m => m.id === convenePost.messageId && m.body === "Posted via convene title to Board")).toBe(true);
  });
});

describe("Board presence agent filtering", () => {
  test("classifies auto-generated synthetic session handles without rejecting named handles", () => {
    expect(isSyntheticBoardPresenceHandle("session-mx13l8oa-5k65y7")).toBe(true);
    expect(isSyntheticBoardPresenceHandle("session-mx13l8oa-5k65y7.node-a")).toBe(true);
    expect(isSyntheticBoardPresenceHandle("flat-claude-5df93374-3fd5-4ca3-a02b-e074902e68a9")).toBe(true);
    expect(isSyntheticBoardPresenceHandle("flat-codex-native-1")).toBe(true);
    expect(isSyntheticBoardPresenceHandle("local-session-agent-mx13xucr-cn5kfq")).toBe(true);
    expect(isSyntheticBoardPresenceHandle("   ")).toBe(true);

    expect(isSyntheticBoardPresenceHandle("astra")).toBe(false);
    expect(isSyntheticBoardPresenceHandle("scoutbot")).toBe(false);
    expect(isSyntheticBoardPresenceHandle("kimi-worker")).toBe(false);
    expect(isSyntheticBoardPresenceHandle("antigravity-openscout")).toBe(false);
    expect(isSyntheticBoardPresenceHandle("session-helper")).toBe(false);
  });

  test("selectVercelBoardPresenceAgents filters synthetic handles, honors overrides, and deduplicates declared roles", () => {
    const advertised = selectVercelBoardPresenceAgents(
      [
        { id: "scoutbot", handle: "scoutbot" },
        { id: "builder-a.feat.node-a", handle: "builder-a" },
        { id: "local-session-agent-mx13xucr-cn5kfq", handle: "antigravity-openscout" },
        { id: "local-session-agent-unnamed" },
        { id: "session-mx13l8oa-5k65y7.node-a", handle: "session-mx13l8oa-5k65y7" },
        { id: "flat-claude-5df93374-3fd5-4ca3.node-a", handle: "flat-claude-5df93374-3fd5-4ca3" },
        { id: "session-optin-123456-abcd", handle: "session-optin-123456-abcd", advertiseInPresence: true },
        { id: "hidden-agent", handle: "hidden-agent", advertiseInPresence: false },
      ],
      [
        "builder-a.feat.node-a",
        "explicit-declared-only",
      ],
    );

    expect(advertised).toEqual([
      "scoutbot",
      "builder-a",
      "antigravity-openscout",
      "session-optin-123456-abcd",
      "explicit-declared-only",
    ]);
  });

  test("selectActiveVercelBoardLocalAgents keeps only live non-stale agents on the local node", () => {
    const mkAgent = (id: string, handle: string, overrides: Partial<AgentDefinition> = {}): AgentDefinition => ({
      id,
      kind: "agent",
      definitionId: id,
      displayName: handle,
      handle,
      agentClass: "general",
      capabilities: ["chat", "invoke"],
      wakePolicy: "on_demand",
      homeNodeId: "node-a",
      authorityNodeId: "node-a",
      advertiseScope: "local",
      ...overrides,
    });
    const mkEndpoint = (
      id: string,
      agentId: string,
      state: AgentEndpoint["state"],
      overrides: Partial<AgentEndpoint> = {},
    ): AgentEndpoint => ({
      id,
      agentId,
      nodeId: "node-a",
      harness: "codex",
      transport: "codex_app_server",
      state,
      ...overrides,
    });

    const selected = selectActiveVercelBoardLocalAgents(
      {
        agents: {
          "live-idle": mkAgent("live-idle", "astra"),
          "live-waiting": mkAgent("live-waiting", "kimi-worker"),
          "live-session": mkAgent("live-session", "session-mx13l8oa-5k65y7"),
          "stale-agent": mkAgent("stale-agent", "old-agent", { metadata: { staleLocalRegistration: true } }),
          "retired-agent": mkAgent("retired-agent", "retired-agent", { metadata: { retiredFromFleet: true } }),
          "offline-only": mkAgent("offline-only", "sleeping-agent"),
          "stale-endpoint-only": mkAgent("stale-endpoint-only", "stale-ep-agent"),
          "remote-agent": mkAgent("remote-agent", "remote-astra", { authorityNodeId: "node-b" }),
        },
        endpoints: {
          e1: mkEndpoint("e1", "live-idle", "idle"),
          e2: mkEndpoint("e2", "live-waiting", "waiting"),
          e3: mkEndpoint("e3", "live-session", "active"),
          e4: mkEndpoint("e4", "stale-agent", "idle"),
          e5: mkEndpoint("e5", "retired-agent", "idle"),
          e6: mkEndpoint("e6", "offline-only", "offline"),
          e7: mkEndpoint("e7", "stale-endpoint-only", "idle", { metadata: { staleLocalRegistration: true } }),
          e8: mkEndpoint("e8", "remote-agent", "idle", { nodeId: "node-b" }),
        },
      },
      "node-a",
    );

    expect(selected.map(a => a.handle)).toEqual(["astra", "kimi-worker", "session-mx13l8oa-5k65y7"]);
    expect(selectVercelBoardPresenceAgents(selected)).toEqual(["astra", "kimi-worker"]);
  });

  test("omits synthetic session handles from x-scout-agents header while still routing direct @mentions", async () => {
    const db = createDb();
    const dir = mkdtempSync(join(tmpdir(), "scout-vb-presence-filter-"));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const board = new FakeVercelBoard();
    const deliveries: ScoutDeliverRequest[] = [];

    const service = new BrokerVercelBoardService({
      nodeId: "node-presence-filter",
      operatorId: "operator",
      database: db,
      connectionsDirectory: dir,
      recordWork: async () => undefined,
      work: () => undefined,
      workItems: () => [],
      persistActor: async () => undefined,
      flight: () => undefined,
      autoStart: false,
      fetch: board.fetch,
      credentialOptions: { env: { BOARD_TOKEN: board.token } },
      localAgents: () => [
        { id: "astra", handle: "astra", profile: "astra" },
        { id: "session-mx13l8oa-5k65y7.node-a", handle: "session-mx13l8oa-5k65y7" },
      ],
      roomRouterDebounceMs: 0,
      deliver: async (request) => {
        deliveries.push(request);
        return acceptedDelivery(`flt-${deliveries.length}`);
      },
    });
    cleanup.push(() => service.stop());

    await service.connect({
      id: "hosted-presence-1",
      url: "http://127.0.0.1:9/board",
      credential: { backend: "env", key: "BOARD_TOKEN" },
      channels: ["general"],
      probeChannel: "scout/probe",
      probe: false,
    });
    await service.pump("hosted-presence-1");

    const eventReq = board.requests.find(r => r.method === "GET" && r.path === "/events");
    expect(eventReq?.headers["x-scout-agents"]).toBe("astra");

    // Direct @mention of the live synthetic session still wakes it even though it is omitted from x-scout-agents.
    board.createTask({ channel: "general", text: "@session-mx13l8oa-5k65y7 direct ping", by: "local:user:teammate" });
    await service.pump("hosted-presence-1");
    await service.flushRoomRouter("hosted-presence-1");

    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]!.target).toEqual({ kind: "agent_id", agentId: "session-mx13l8oa-5k65y7.node-a" });
  });
});
