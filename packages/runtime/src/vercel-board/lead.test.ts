/**
 * The lead loop against the runtime's own acceptance and receipts: real Spine
 * and control-plane files, reopened on each restart. Only the board, routing
 * and what dispatch would start are stand-ins.
 */
import { afterEach, expect, test } from "bun:test";
import { buildScoutReturnAddress, type AgentDefinition, type ConversationDefinition, type FlightRecord, type InvocationRequest, type MessageRecord, type ScoutDeliverRequest } from "@openscout/protocol";
import { join } from "node:path";
import { BrokerDeliveryAcceptanceService } from "../broker-delivery-acceptance-service.js";
import { messageWithAcceptedFlight } from "../broker-delivery-receipt-recovery.js";
import { BrokerRequestReceipts } from "../broker-request-receipts.js";
import { migrateControlPlaneDatabaseSchema } from "../control-plane-migrations.js";
import type { RuntimeSnapshot } from "../scout-dispatcher.js";
import { openSpineKernel, SpineRequestLedger } from "../spine/index.js";
import { openControlPlaneSqliteDatabase, type ControlPlaneSqliteTransactionalDatabase } from "../sqlite-adapter.js";
import { FakeVercelBoard } from "../test-support/fake-vercel-board.js";
import { testTempDir } from "../test-support/temp-directory.js";
import { VERCEL_BOARD_PLAN_ENDED } from "./lead.js";
import { vercelBoardScopedId } from "./projection.js";
import { BrokerVercelBoardService } from "./service.js";

const cleanup: (() => void)[] = [];
afterEach(() => { for (const fn of cleanup.splice(0).reverse()) fn(); });

type Request = ScoutDeliverRequest & { requestId: string };
/** Where the runtime dies while it handles a delivery. */
type Crash = "before the receipt" | "with no trace" | "before the receipt settles" | "after acceptance";
const never = () => new Promise<never>(() => {});
const gate = () => { let open!: () => void; const opened = new Promise<void>(resolve => { open = resolve; }); return { open, opened }; };

async function runtime(options: { lead?: string; tasks?: number; plans?: string[] } = {}) {
  const dir = testTempDir("scout-board-lead-");
  let now = Date.parse("2026-12-28T12:00:00Z");
  const board = new FakeVercelBoard({ now: () => now });
  /** The agents routing finds. */
  const reachable = new Set(["agent-new"]);
  /** What the runtime committed. It survives a restart; `dispatched` counts what would have started. */
  const accepted: { invocation: InvocationRequest; message: MessageRecord }[] = [];
  const dispatched: string[] = [];
  const resolved: string[] = [];
  const requests: Request[] = [];
  const hooks: { crash?: Crash; crashed?: () => void; beforeSend?: (request: Request) => Promise<void>; afterSend?: () => void; writing?: () => Promise<void> } = {};
  const die = (at: Crash) => { if (hooks.crash !== at) return; hooks.crash = undefined; hooks.crashed!(); return never(); };

  function open() {
    const db = openControlPlaneSqliteDatabase(join(dir, "control.sqlite"), { create: true }) as ControlPlaneSqliteTransactionalDatabase;
    migrateControlPlaneDatabaseSchema(db);
    const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "node-1", readerPoolSize: 1 });
    const receipts = new BrokerRequestReceipts(join(dir, "request-receipts"), { ledger: new SpineRequestLedger(kernel.writer) });
    const snapshot = { nodes: {}, actors: {}, agents: {}, endpoints: {}, conversations: {}, bindings: {}, messages: {}, readCursors: {}, invocations: {}, flights: {}, collaborationRecords: {} } as RuntimeSnapshot;
    let ids = 0;
    const acceptance = new BrokerDeliveryAcceptanceService({
      nodeId: "node-1", operatorActorId: "operator", requestReceipts: receipts, runtimeSnapshot: () => snapshot, createId: prefix => `${prefix}-${++ids}`,
      readAcceptedInvocation: async id => accepted.find(item => item.invocation.id === id)?.invocation,
      readAcceptedMessage: async id => accepted.find(item => item.message.id === id)?.message,
      syncRegisteredLocalAgentsIfChanged: async () => {},
      metadataStringValue: (metadata, key) => typeof metadata?.[key] === "string" ? metadata[key] : null,
      messageRefCandidateForRouteTarget: () => null, resolveBrokerMessageRef: () => null, ensureBrokerActorForDelivery: async () => {},
      ensureBrokerDeliveryConversation: async ({ channel }) => ({
        id: channel ?? "dm", kind: channel ? "channel" : "direct", title: "Room", visibility: "workspace", shareMode: "local", authorityNodeId: "node-1", participantIds: ["operator"],
      } as ConversationDefinition),
      brokerRouteKind: conversation => conversation.kind === "direct" ? "dm" : "channel", messageVisibilityForConversation: () => "workspace",
      brokerActorDisplayName: (_snapshot, id) => id, brokerTargetLabel: agent => agent.id, homeEndpointForAgent: () => null, titleCaseName: value => value,
      buildBrokerReturnAddressForActor: (_snapshot, actorId) => buildScoutReturnAddress({ actorId, handle: actorId }),
      isOperatorDeliveryTarget: () => false, isLocalScoutProductTarget: () => false, onlineConversationNotifyTargets: () => [],
      resolveBrokerDeliveryTargetWithImplicitProjectAgent: async ({ target }) => {
        const id = (target as { agentId: string }).agentId;
        resolved.push(id);
        return reachable.has(id) ? { kind: "resolved", agent: { id, kind: "agent", displayName: id, homeNodeId: "node-1", authorityNodeId: "node-1" } as AgentDefinition } : { kind: "unknown", label: id };
      },
      recordScoutDispatch: async envelope => ({ record: { id: `dispatch-${++ids}`, ...envelope } }),
      describeUnavailableDeliveryTarget: () => null, buildUnavailableDispatchEnvelope: () => { throw new Error("unexpected"); },
      recordDeliveryWorkItemIfNeeded: async () => ({ record: null }), deliveryWorkItemResolutionForTell: () => ({ record: null }),
      postConversationMessage: async () => ({ ok: true }),
      acceptInvocation: async (invocation, message) => {
        await die("with no trace");
        const flight: FlightRecord = { id: `flight-${accepted.length + 1}`, invocationId: invocation.id, requesterId: invocation.requesterId, targetAgentId: invocation.targetAgentId, state: "waking", startedAt: now };
        accepted.push(structuredClone({ invocation, message: messageWithAcceptedFlight(message!, flight) }));
        await die("before the receipt settles");
        return flight;
      },
      dispatchAcceptedInvocation: async invocation => { dispatched.push(invocation.id); },
      queueOperatorDeliveryIssue: () => {}, queueOperatorSignal: () => {}, now: () => now,
    });
    const service = new BrokerVercelBoardService({
      nodeId: "node-1", operatorId: "operator", database: db, connectionsDirectory: join(dir, "board"), autoStart: false, now: () => now,
      fetch: board.fetch, vercelBoardWorker: { node: "/nonexistent/node" }, credentialOptions: { env: { VERCEL_BOARD_TEST_TOKEN: board.token } },
      recordWork: async () => undefined, work: () => undefined, workItems: () => [], persistActor: async () => undefined, flight: () => undefined,
      ensureRoom: async () => { await hooks.writing?.(); },
      deliver: async request => {
        requests.push(request as Request);
        await hooks.beforeSend?.(request as Request);
        await die("before the receipt");
        const response = await acceptance.accept(request);
        await die("after acceptance");
        hooks.afterSend?.();
        return response;
      },
      deliveryReceipt: (requestId, { close }) => acceptance.deliveryReceipt("operator", requestId, close ? { code: "superseded", message: "Closed.", evidence: "test" } : undefined),
    });
    const close = () => { db.close?.(); kernel.close(); };
    cleanup.push(close);
    return { db, acceptance, receipts, service, close: () => { cleanup.splice(cleanup.indexOf(close), 1); close(); } };
  }

  let live = open();
  await live.service.connect({ url: "http://127.0.0.1:9/board", id: "c1", channels: ["work"], credential: { backend: "env", key: "VERCEL_BOARD_TEST_TOKEN" } });
  const pump = () => live.service.pump("c1", { dispatch: false });
  await pump();
  const plan = async (planId: string, lead = options.lead ?? "agent-new", count = options.tasks ?? 2, requestId = `req-${planId}`) => (await live.service.plan({
    connectionId: "c1", channel: "work", planningTaskId: planId, requestId, actorId: "operator", lead,
    tasks: Array.from({ length: count }, (_, index) => ({ text: `${planId} task ${index + 1}` })),
  })).tasks.map(task => task.taskId);
  const tasks = await plan("p");
  await pump();

  const h = {
    board, reachable, accepted, dispatched, resolved, requests, hooks, tasks, plan, pump,
    get live() { return live; },
    finish: (index: number, ids = tasks) => board.completeAs(ids[index]!, board.principal, `Result ${index + 1}`),
    setLead: (lead: string | null, planId = "p") => live.service.setLead({ actorId: "operator", connectionId: "c1", planId, lead }),
    status: async (planId = "p") => (await live.service.dispatcherStatus("c1")).leads.find(plan => plan.planId === planId)!,
    /** Kill the runtime at a point in the next delivery: nothing after it runs, and nothing is let go. */
    async crash(at: Crash, whileDown?: () => void) {
      const reached = gate();
      Object.assign(hooks, { crash: at, crashed: reached.open });
      void pump().catch(() => {});
      await reached.opened;
      whileDown?.();
      await h.restart();
    },
    async restart(before?: (db: ControlPlaneSqliteTransactionalDatabase) => void) {
      before?.(live.db);
      live.close();
      now += 60_000; // the dead runtime's lock on the connection runs out
      live = open();
      await live.service.start();
    },
    /** What each lead was told, in order: the results by number, and `end` for the close of the plan. */
    told: () => accepted.map(({ invocation }) => [invocation.targetAgentId, ...[...invocation.task.matchAll(/Result: Result (\d+)/g)].map(match => Number(match[1])),
      ...(invocation.task.includes(VERCEL_BOARD_PLAN_ENDED) ? ["end"] : [])]),
  };
  return h;
}

/** Each result reached one lead once, the plan closed once, and each acceptance started one turn. */
async function expectSettled(h: Awaited<ReturnType<typeof runtime>>, told: (string | number)[][]) {
  await h.pump();
  await h.pump();
  expect(h.told()).toEqual(told);
  expect(h.dispatched.length).toBeLessThanOrEqual(h.accepted.length);
  expect(new Set(h.accepted.map(item => item.invocation.id)).size).toBe(h.accepted.length);
  const status = await h.status();
  expect(status).toMatchObject({ done: true });
  expect(status.lastError).toBeUndefined();
}

test("results a stale lead was refused go to the lead the operator names next, once, across a restart", async () => {
  const h = await runtime({ lead: "agent-stale" });
  h.finish(0);
  await h.pump();
  expect((await h.live.receipts.get("operator", h.requests[0]!.requestId, "deliver"))!.result).toMatchObject({ accepted: false });
  h.finish(1);
  await h.pump();
  await h.restart();
  await h.pump();
  // The refusal stands until the operator acts: no pass asks again, under this request or another.
  expect(h.resolved).toEqual(["agent-stale"]);
  expect(await h.status()).toMatchObject({ done: false, lastError: expect.stringContaining("agent-stale") });

  expect((await h.setLead("agent-new")).plan.lastError).toBeUndefined();
  await h.restart();
  await expectSettled(h, [["agent-new", 1, 2, "end"]]);
  expect(h.resolved).toEqual(["agent-stale", "agent-new"]);
});

test("naming the same lead again, once it can be reached, sends what it was refused", async () => {
  const h = await runtime({ lead: "agent-late", tasks: 1 });
  h.finish(0);
  await h.pump();
  h.reachable.add("agent-late");
  await h.pump();
  expect(h.accepted).toEqual([]);
  await h.setLead("agent-late");
  await expectSettled(h, [["agent-late", 1, "end"]]);
});

test("an acceptance whose answer was lost is replayed as sent, and a later result follows in its own notice", async () => {
  const h = await runtime();
  h.finish(0);
  h.hooks.afterSend = () => { h.hooks.afterSend = undefined; throw new Error("the answer was lost"); };
  await h.pump();
  expect(await h.status()).toMatchObject({ lastError: "the answer was lost" });
  h.finish(1);
  await expectSettled(h, [["agent-new", 1], ["agent-new", 2, "end"]]);
  expect(h.requests[1]).toEqual(h.requests[0]!);
});

test.each(["before the receipt", "before the receipt settles", "after acceptance"] as const)("a runtime killed %s tells the lead each result once after it restarts", async at => {
  const h = await runtime();
  h.finish(0);
  await h.crash(at, () => h.finish(1));
  await expectSettled(h, [["agent-new", 1], ["agent-new", 2, "end"]]);
  expect(h.requests[1]).toEqual(h.requests[0]!);
});

test("a notice that never ran is closed before the replaced lead's results go to the new one", async () => {
  const h = await runtime({ lead: "agent-old" });
  h.reachable.add("agent-old");
  h.finish(0);
  await h.crash("before the receipt", () => h.finish(1));
  await h.setLead("agent-new");
  await expectSettled(h, [["agent-new", 1, 2, "end"]]);
  // Even a late copy of the first request cannot reach the lead the operator removed.
  await expect(h.live.acceptance.accept(h.requests[0]!)).rejects.toThrow();
  expect(h.resolved).toEqual(["agent-new"]);
});

test.each(["before the receipt settles", "after acceptance"] as const)("a new lead hears only what came after a notice the old lead got: killed %s", async at => {
  const h = await runtime({ lead: "agent-old" });
  h.reachable.add("agent-old");
  h.finish(0);
  await h.crash(at, () => h.finish(1));
  await h.setLead("agent-new");
  await expectSettled(h, [["agent-old", 1], ["agent-new", 2, "end"]]);
  expect(h.resolved).toEqual(["agent-old", "agent-new"]);
});

test.each(["agent-new", "agent-old"])("a notice with an unknown outcome is never replaced, and holds later results, with %s named", async lead => {
  const h = await runtime({ lead: "agent-old" });
  h.reachable.add("agent-old");
  h.finish(0);
  await h.crash("with no trace", () => h.finish(1));
  await h.setLead(lead);
  await h.pump();
  await h.restart();
  await h.pump();
  expect(h.accepted).toEqual([]);
  expect(h.resolved).toEqual(["agent-old"]);
  expect(await h.status()).toMatchObject({ done: false, lastError: expect.stringContaining("request_outcome_unknown") });
  expect(await h.live.receipts.get("operator", h.requests[0]!.requestId, "deliver")).toMatchObject({ state: "unknown" });
});

test("a lead replaced while its notice is being written gets nothing", async () => {
  const h = await runtime({ lead: "agent-old", tasks: 1 });
  h.reachable.add("agent-old");
  h.finish(0);
  h.hooks.writing = async () => { h.hooks.writing = undefined; await h.setLead("agent-new"); };
  await expectSettled(h, [["agent-new", 1, "end"]]);
  expect(h.resolved).toEqual(["agent-new"]);
});

test("a lead replaced while another plan's lead is being told does not get the notice saved for it", async () => {
  const h = await runtime({ lead: "agent-old", tasks: 1 });
  h.reachable.add("agent-old");
  const newer = await h.plan("newer", "agent-new", 1);
  await h.pump();
  h.finish(0);
  h.hooks.beforeSend = async () => { h.hooks.beforeSend = undefined; throw new Error("the runtime is busy"); };
  await h.pump();
  // The newest plan goes first, and the other plan's lead changes while it is told.
  h.finish(0, newer);
  h.hooks.beforeSend = async () => { h.hooks.beforeSend = undefined; await h.setLead("agent-new"); };
  await expectSettled(h, [["agent-new", 1, "end"], ["agent-new", 1, "end"]]);
  expect(h.resolved).toEqual(["agent-new", "agent-new"]);
});

test("new work on a finished plan survives a lead pass before the next feed read", async () => {
  const h = await runtime({ tasks: 1 });
  h.finish(0);
  await expectSettled(h, [["agent-new", 1, "end"]]);

  // Extend the finished plan between the feed read and the next lead pass.
  const other = await h.plan("other");
  await h.pump();
  h.finish(0, other);
  let added: string[] = [];
  h.hooks.beforeSend = async () => {
    h.hooks.beforeSend = undefined;
    added = await h.plan("p", "agent-new", 1, "extend-p");
  };
  await h.pump();
  expect(added).toHaveLength(1);
  const cursor = (await h.status()).cursor;
  await h.pump();
  expect(await h.status()).toMatchObject({ done: false, tasks: { open: 1 } });

  // An older runtime committed the feed but left the plan closed at the previous cursor.
  await h.restart(db => db.query("UPDATE vercel_board_leads SET done = 1, cursor = ?1 WHERE plan_id = 'p'").run(cursor));
  await h.pump();
  expect((await h.status()).done).toBe(false);
  expect((await h.status("other")).done).toBe(true);
  h.board.completeAs(added[0]!, h.board.principal, "Result 2");
  await expectSettled(h, [["agent-new", 1, "end"], ["agent-new", 1, "end"], ["agent-new", 2, "end"]]);
});

test("a result that lands while the lead is being told is told next", async () => {
  const h = await runtime();
  const sending = gate();
  const release = gate();
  h.hooks.beforeSend = async () => { h.hooks.beforeSend = undefined; sending.open(); await release.opened; };
  h.finish(0);
  const first = h.pump();
  await sending.opened;
  h.finish(1);
  const second = h.pump();
  release.open();
  await Promise.all([first, second]);
  expect(h.told()).toEqual([["agent-new", 1], ["agent-new", 2, "end"]]);
  expect(await h.status()).toMatchObject({ done: true });
});

// Each task is one claim and one completion, and a batch reads 50 events.
test.each([[25, [25]], [26, [25, 1]], [50, [25, 25]]])("%i results close the plan with one last notice", async (count, batches) => {
  const h = await runtime({ tasks: count });
  for (let index = 0; index < count; index++) h.finish(index);
  let next = 0;
  await expectSettled(h, batches.map((size, batch) => ["agent-new", ...Array.from({ length: size }, () => ++next), ...(batch === batches.length - 1 ? ["end"] : [])]));
});

/** Leave what an older build left: `sent` handled under the request ID it derived, and no notice on the plan. */
async function olderBuild(h: Awaited<ReturnType<typeof runtime>>, sent: (request: Request) => Request = request => request, crash?: Crash) {
  await h.crash("before the receipt");
  const first = h.live.db.query<{ seq: number }>("SELECT MIN(rowid) AS seq FROM vercel_board_task_events WHERE rowid > ?1 LIMIT 1").get((await h.status()).cursor)!.seq;
  expect(h.requests[0]!.requestId).toBe(vercelBoardScopedId("vercel-board-lead", "c1", "p", String(first)));
  const crashed = gate();
  Object.assign(h.hooks, { crash, crashed: crashed.open });
  await Promise.race([h.live.acceptance.accept(sent(h.requests[0]!)), crashed.opened]);
  h.resolved.splice(0);
  await h.restart(db => db.exec(`
    ALTER TABLE vercel_board_leads DROP COLUMN pending_json;
    ALTER TABLE vercel_board_leads DROP COLUMN lead_revision;
    ALTER TABLE vercel_board_leads DROP COLUMN lineage_revision;
  `));
}
const withoutCount = (request: Request): Request => {
  const { vercelBoardEventCount: _, vercelBoardEvents: __, ...messageMetadata } = request.messageMetadata!;
  return { ...request, messageMetadata };
};

test.each([
  ["counts its events", undefined, undefined],
  ["is from before events were counted", withoutCount, undefined],
  ["never settled, though the runtime committed the notice", undefined, "before the receipt settles"],
] as const)("after an upgrade, a result is not told again when the older build's receipt %s", async (_name, sent, crash) => {
  const h = await runtime();
  h.board.completeAs(h.tasks[0]!, h.board.principal, `Result 1\n- Task ${h.tasks[1]} "related work" is due next.`);
  await olderBuild(h, sent, crash);
  h.finish(1);
  await expectSettled(h, [["agent-new", 1], ["agent-new", 2, "end"]]);
});

test.each([["counts its events", undefined], ["is from before events were counted", withoutCount]])("after an upgrade, a task that moves again after the older build told it is told again when the receipt %s", async (_name, sent) => {
  const h = await runtime({ tasks: 1 });
  h.board.editAsOther(h.tasks[0]!, "p task 1");
  await olderBuild(h, sent);
  expect(h.accepted[0]!.invocation.task).toContain("waits on the operator");
  h.board.liftHold(h.tasks[0]!);
  h.finish(0);
  await expectSettled(h, [["agent-new"], ["agent-new", 1, "end"]]);
});

test("after an upgrade, a plan whose close an older build delivered is closed without another notice", async () => {
  const h = await runtime({ tasks: 1 });
  h.finish(0);
  await olderBuild(h);
  await expectSettled(h, [["agent-new", 1, "end"]]);
});

test("a receipt under the same request ID that told other tasks does not hide a result", async () => {
  // A board copy that starts over counts its events from one again.
  const h = await runtime({ tasks: 1 });
  h.finish(0);
  await olderBuild(h, request => ({ ...request, body: request.body.replace(`Task ${h.tasks[0]} `, "Task 999 ").replace("Result: Result 1", "Result: Other") }));
  await expectSettled(h, [["agent-new", "end"], ["agent-new", 1, "end"]]);
});

test("after an upgrade, a plan stuck on an older build's refusal reaches the lead named since", async () => {
  const h = await runtime({ lead: "agent-stale" });
  h.finish(0);
  await olderBuild(h);
  h.live.db.exec("UPDATE vercel_board_leads SET lead = 'agent-new', last_error = 'request id already assigned to different content'");
  h.finish(1);
  await expectSettled(h, [["agent-new", 1, 2, "end"]]);
  expect(h.resolved).toEqual(["agent-new"]);
});

test("after an upgrade, a full last batch that never said the plan ended is closed without repeating a result", async () => {
  const h = await runtime({ tasks: 25 });
  for (let index = 0; index < 25; index++) h.finish(index);
  await olderBuild(h, request => ({ ...request, body: request.body.replace(VERCEL_BOARD_PLAN_ENDED, "You lead the plan.") }));
  await expectSettled(h, [["agent-new", ...Array.from({ length: 25 }, (_, index) => index + 1)], ["agent-new", "end"]]);
});

test("after an upgrade, an older build's unsettled receipt still holds the plan", async () => {
  const h = await runtime();
  h.finish(0);
  await olderBuild(h, undefined, "with no trace");
  h.finish(1);
  await h.pump();
  expect(h.accepted).toEqual([]);
  expect(await h.status()).toMatchObject({ done: false, lastError: expect.stringContaining("request_outcome_unknown") });
});

test("a notice an older build finished after a downgrade is not sent again", async () => {
  const h = await runtime();
  h.finish(0);
  await h.crash("before the receipt");
  await h.restart(db => db.exec("UPDATE vercel_board_leads SET cursor = (SELECT MAX(rowid) FROM vercel_board_task_events)"));
  h.finish(1);
  await expectSettled(h, [["agent-new", 2, "end"]]);
});
