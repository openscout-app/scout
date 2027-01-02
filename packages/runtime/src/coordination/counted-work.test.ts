/**
 * The O(limit) gate. Each hot read runs against a store of 40 and one of 400,
 * with the same page size, and must ask SQLite for the same work. The store is
 * all live: open work, running and Ready flights, open questions and moved
 * chats, so a read that loads "every active row" fails here. The history tests
 * in `http.test` cannot see that, because their active set never grows.
 */
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CollaborationRecord, WorkItemRecord } from "@openscout/protocol";

import { FEED_WORK_SQL, queryFeedWorkFromSpine } from "../feed-work.js";
import { readScheduleFlights, SpineBrokerStore } from "../spine-broker-store.js";
import { WorkRunStore } from "../work-evidence.js";
import type { ControlPlaneSqliteTransactionalDatabase } from "../sqlite-adapter.js";
import { assertAction, type Verdict } from "../sql-gate.js";
import { SQLiteControlPlaneStore, spineWorkRecords } from "../sqlite-store.js";
import { BrokerWorkLifecycleService, type BrokerWorkLifecycleServiceOptions } from "../broker-work-lifecycles.js";
import { openSpineKernel } from "../spine/index.js";
import { MIRROR_COORDINATION_SQL, SpinePeerMirror } from "../spine/peer-mirror.js";
import type { SpineCommand } from "../spine/types.js";
import { applyWorkMigrationPreflight, executeWorkCommit } from "../spine/work-commit.js";
import { countWork, heaviest, planRefusals, type Work } from "../test-helpers/counted-work.js";
import { readAgentRoster } from "./agent-roster.js";
import { ChatSummaries } from "./chat-summary.js";
import { CoordinationReads } from "./http.js";

const SMALL = 40, LARGE = 400, LIMIT = 20;
/** Ten times the store may cost at most this much more. Index depth and page alignment move it a little. */
const FLAT = 1.25;
const START = 1_000_000;

const cleanups: (() => void)[] = [];
afterAll(() => { for (const fn of cleanups.splice(0)) fn(); });

type Phase = "aux" | "spine";

function open(phase: Phase, n: number) {
  const dir = mkdtempSync(join(tmpdir(), "counted-work-store-"));
  const store = new SQLiteControlPlaneStore(join(dir, "aux.sqlite"), { auxOnly: true });
  const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "local" });
  cleanups.push(() => { kernel.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const { writer, reader } = kernel;
  const mirror = new SpinePeerMirror(writer);
  let clock = START, serial = 0;
  const tick = () => ++clock;

  const commands: SpineCommand[] = [];
  const put = (command: Record<string, unknown>) => commands.push({ idem: "seed-" + commands.length, ...command } as SpineCommand);
  const records: CollaborationRecord[] = [];
  const item = (id: string, extra: Partial<WorkItemRecord>): WorkItemRecord => ({ id, kind: "work_item", title: "Work " + id,
    createdById: "operator", requestedById: "operator", ownerId: "worker", nextMoveOwnerId: "worker", acceptanceState: "none",
    state: "working", createdAt: START, updatedAt: tick(), ...extra });
  const ask = (id: string, extra: Record<string, unknown>) => put({ op: "invocation.create", record: { id, requesterId: "operator",
    requesterNodeId: "local", targetActorId: "worker", action: "execute", task: "Task " + id, createdAt: tick(), ...extra } });
  const flight = (id: string, invocationId: string, state: string, metadata?: Record<string, unknown>) => put({ op: "flight.put",
    record: { id, generation: 1, requesterId: "operator", targetActorId: "worker", invocationId, state,
      startedAt: clock, updatedAt: tick(), ...(state === "completed" ? { completedAt: clock } : {}), ...(metadata ? { metadata } : {}) } });

  put({ op: "actor.put", record: { id: "worker", kind: "agent", displayName: "Worker" } });
  for (let i = 0; i < n; i++) {
    store.recordScoutDispatch({ id: "d" + i, kind: "unknown", askedLabel: "worker",
      detail: "not visible", candidates: [], dispatchedAt: START + i, dispatcherNodeId: "local" });
    put({ op: "conversation.put", record: { id: "c" + i, title: "Chat " + i, kind: "direct", visibility: "private",
      shareMode: "local", authorityNodeId: "local", createdAt: tick() } });
    put({ op: "member.put", record: { conversationId: "c" + i, actorId: "operator", readSeq: 0, lastReadAt: 0 } });
    // Finished work: one in four has a result the operator has not reviewed.
    const lane = i === 0 ? { workSwarm: { version: 1, taskWorkIds: ["done1", "done2"] } }
      : i < 3 ? { workSwarmNode: { rootWorkId: "done0", lane: "code" } } : undefined;
    records.push(item("done" + i, { state: "done", conversationId: "c" + i, metadata: lane }));
    ask("done-ask" + i, { conversationId: "c" + i, collaborationRecordId: "done" + i });
    flight("done-run" + i, "done-ask" + i, "completed", i % 4 ? undefined
      : { ready: { state: "ready", at: clock, summary: "Review " + i, nodeId: "local" } });
    // Open work with a running flight, and one in four waiting for acceptance.
    records.push(item("w" + i, { conversationId: "c" + i, metadata: { lastInvocationId: "ask" + i }, ...(i % 4 === 1 ? { state: "waiting" }
      : i % 4 === 2 ? { state: "review", acceptanceState: "pending", nextMoveOwnerId: "operator" } : {}) }));
    ask("ask" + i, { conversationId: "c" + i, collaborationRecordId: "w" + i });
    flight("run" + i, "ask" + i, "running");
    put({ op: "delivery.put", record: { id: "d" + i, invocationId: "ask" + i, targetId: "worker", transport: "local_socket", status: "completed" } });
    // An ask with no work item.
    ask("solo" + i, { conversationId: "c" + i, origin: { sessionAddress: "session:local:test" + i } });
    flight("solo-run" + i, "solo" + i, "running");
    records.push({ id: "q" + i, kind: "question", title: "Question " + i, createdById: "worker", acceptanceState: "none",
      nextMoveOwnerId: "operator", createdAt: START, updatedAt: tick(), state: "open",
      metadata: { permissionRequest: { version: "v1", decisions: ["once", "deny"] } } } as CollaborationRecord);
  }
  for (let i = 0; i < commands.length; i += 500) writer.commitBatch(commands.slice(i, i + 500));
  const work = (record: WorkItemRecord) => {
    if (phase === "aux") return store.recordCollaborationRecord(record);
    executeWorkCommit(writer.db, { requesterId: "operator", idem: "work-" + serial++, intent: "write",
      allowPhase: [null, "spine_authoritative"], changes: [{ record, expectedRev: revOf(record.id) }] });
  };
  const revOf = (id: string) => writer.db.query<{ rev: number }>("SELECT rev FROM work WHERE id = ?1").get(id)?.rev ?? 0;
  for (const record of records) if (record.kind === "work_item") work(record); else store.recordCollaborationRecord(record);
  if (phase === "spine") {
    applyWorkMigrationPreflight(writer.db);
    writer.db.exec("UPDATE work_migration SET phase='spine_authoritative' WHERE singleton=1");
  }

  // One trusted peer shares as many chats and work items again.
  const remote = { storeId: "remote", storeEpoch: 1 };
  const enrollmentToken = mirror.enrollmentToken("peer");
  const fence = { enrollmentToken, syncGen: mirror.beginSnapshot("peer", remote, { enrollmentToken, previous: null })! };
  let seq = 0;
  const shared = (coll: "conversation" | "work", record: Record<string, unknown>) => ({ id: String(record.id), seq: ++seq, rev: 1,
    op: "put" as const, ts: START, coll, record: { authorityNodeId: "peer", shareMode: "shared", ...record } });
  mirror.applyEntries("peer", remote, Array.from({ length: n }, (_, i) => [
    shared("conversation", { id: "pc" + i, title: "Peer chat", createdAt: tick() }),
    shared("work", { id: "pw" + i, title: "Peer work", status: i % 2 ? "working" : "done", updatedAt: tick() }),
  ]).flat() as never, { ...fence, snapshot: true });
  mirror.finishSnapshot("peer", remote, seq, fence);

  const reads = new CoordinationReads({ reader, mirror, db: store.writerDb, peers: () => new Set(["peer"]),
    approvals: () => [], operator: "operator", subscribe: changed => writer.subscribeHead(changed) }, () => clock);
  const get = (path: string) => {
    let status = 0, raw = "";
    const response = Object.assign(new EventEmitter(), { writeHead(code: number) { status = code; }, end(chunk?: string) { raw += chunk ?? ""; } });
    reads.handle({ transportContext: { transport: "loopback", operator: true }, headers: {} } as never, response as never,
      new URL("/v1/coordination/" + path, "http://localhost"));
    return { status, body: JSON.parse(raw) };
  };
  /** One unit of ordinary traffic: an item, its flight and its chat move, so every surface has a new head. */
  const touch = () => {
    const i = serial++ % n;
    work(item("w" + i, { conversationId: "c" + i, title: "Touched " + serial, metadata: { lastInvocationId: "ask" + i } }));
    writer.commitBatch([
      { op: "flight.put", idem: "touch-run" + serial, record: { id: "run" + i, generation: 1, requesterId: "operator", targetActorId: "worker",
        invocationId: "ask" + i, state: "running", startedAt: clock, updatedAt: tick() } },
      { op: "message.post", idem: "touch-message" + serial, record: { id: "touch-message" + serial, conversationId: "c" + i, actorId: "worker",
        originNodeId: "local", class: "agent", body: "Progress", visibility: "private", policy: "durable", createdAt: tick() } },
    ] as SpineCommand[]);
  };
  return { n, store, kernel, get, touch, tick, now: () => clock, reads, advance: (ms: number) => { clock += ms; } };
}

type Sample = Work & { ms: number };
const report: Record<string, string | number | null>[] = [];

/** Run one read at both sizes and hold the larger to the smaller. */
function compare(name: string, run: (n: number) => Sample, budget: { statements: number }) {
  const small = run(SMALL), large = run(LARGE);
  const ratio = (key: "statements" | "rows" | "steps") => small[key] === null ? null : +(large[key]! / Math.max(1, small[key]!)).toFixed(2);
  report.push({ read: name, statements: `${small.statements} -> ${large.statements}`, rows: `${small.rows} -> ${large.rows}`,
    steps: `${small.steps} -> ${large.steps}`, growth: ratio("steps"), ms: `${small.ms.toFixed(2)} -> ${large.ms.toFixed(2)}` });
  if (process.env.COUNTED_WORK_REPORT === "statements") console.log([name, ...heaviest(large, 8)].join("\n  "));
  // Fixed statements, whatever the store holds. Then rows, then the rows SQLite walked to find them.
  expect({ name, statements: large.statements }).toEqual({ name, statements: small.statements });
  expect(large.statements).toBeLessThanOrEqual(budget.statements);
  expect({ name, rows: ratio("rows")! <= FLAT }).toEqual({ name, rows: true });
  if (small.steps !== null) expect({ name, growth: ratio("steps"), flat: ratio("steps")! <= FLAT }).toEqual({ name, growth: ratio("steps"), flat: true });
}

afterAll(() => { if (process.env.COUNTED_WORK_REPORT) console.table(report); });

function sampled(read: () => unknown): Sample {
  const { work } = countWork(read);
  return { ...work, ms: 0 };
}

/** The middle of several timed runs: counting replays statements, so time is measured apart from it. */
function median(run: () => void) {
  const times = Array.from({ length: 7 }, () => { const start = performance.now(); run(); return performance.now() - start; });
  return times.sort((a, b) => a - b)[3]!;
}

/**
 * What the plan gate refuses but cannot grow: reads of a one-row table or of
 * a sequence head, and mirrored rows that share the last millisecond of a page.
 */
function allowed(sql: string): Verdict[] {
  if (/FROM sqlite_sequence WHERE name='peer_mirror_log'/.test(sql)) return ["scan", "unbounded"];
  if (/WHERE singleton = 1$/.test(sql) || sql === "SELECT COALESCE(MAX(aux_seq),0) AS n FROM coord_change") return ["unbounded"];
  return sql === MIRROR_COORDINATION_SQL.work.ties || sql === MIRROR_COORDINATION_SQL.conversation.ties ? ["sort"] : [];
}

const COORDINATION: [name: string, path: string, statements: number][] = [
  ["work list", "work?lens=list&limit=20", 50],
  ["work map", "work?lens=map&limit=20", 60],
  ["work flights", "work?lens=flights&limit=20", 42],
  ["chats", "chats?limit=20", 15],
  ["inbox", "inbox?limit=20", 28],
];

describe.each(["aux", "spine"] as const)("coordination reads with work in %s", (phase) => {
  const stores = new Map<number, ReturnType<typeof open>>();
  const at = (n: number) => {
    if (!stores.has(n)) stores.set(n, open(phase, n));
    return stores.get(n)!;
  };

  test("two auxiliary readers share one bounded observation per 15 seconds", () => {
    compare(`auxiliary heads (${phase})`, n => {
      const { reads, advance } = at(n);
      const timers = spyOn(globalThis, "setInterval");
      const clients = [0, 1].map(() => Object.assign(new EventEmitter(), {
        writeHead() {}, write() { return true; }, end() {},
      }));
      try {
        for (const client of clients) reads.handle({ transportContext: { transport: "loopback", operator: true },
          headers: {} } as never, client as never, new URL("http://localhost/v1/coordination/head?live=auxiliary"));
        expect(timers).toHaveBeenCalledTimes(1);
        const [sample, ms] = timers.mock.calls[0]!;
        expect(ms).toBe(15_000);
        const idle = sampled(() => {
          for (let sec = 15; sec <= 121; sec += 15) { advance(15_000); sample(); }
        });
        expect(idle.statements).toBeGreaterThanOrEqual(8);
        expect(idle.rows).toBeLessThanOrEqual(8 * 4);
        return idle;
      } finally {
        timers.mockRestore();
        for (const client of clients) client.emit("close");
      }
    }, { statements: 8 * (phase === "spine" ? 4 : 2) });
  }, 120_000);

  test("two idle readers cost less than one polling the head over 121 seconds", () => {
    compare(`live heads (${phase})`, n => {
      const { reads, get, advance } = at(n);
      const full = sampled(() => get("head"));
      const timers = spyOn(globalThis, "setInterval");
      const clients = [0, 1].map(() => Object.assign(new EventEmitter(), {
        writeHead() {}, write() { return true; }, end() {},
      }));
      try {
        for (const client of clients) reads.handle({ transportContext: { transport: "loopback", operator: true },
          headers: {} } as never, client as never, new URL("http://localhost/v1/coordination/head?live=1"));
        expect(timers).toHaveBeenCalledTimes(1);
        const [sample, ms] = timers.mock.calls[0]!;
        expect(ms).toBe(5_000);
        const idle = sampled(() => {
          for (let sec = 5; sec <= 121; sec += 5) { advance(5_000); sample(); }
        });
        expect(idle.statements).toBeGreaterThan(0);
        expect(idle.statements).toBeLessThan(full.statements * 24);
        expect(idle.rows).toBeLessThan(full.rows * 24);
        if (process.env.COUNTED_WORK_REPORT) console.log("head polling vs live", { n, reads: full.statements * 24,
          observed: idle.statements, rows: full.rows * 24, observedRows: idle.rows });
        return idle;
      } finally {
        timers.mockRestore();
        for (const client of clients) client.emit("close");
      }
    // Each observation reads the auxiliary head, one peer cursor and the
    // mirror head. Every third checks store metadata, log head, visibility
    // and, once that table exists, work migration.
    }, { statements: 24 * 3 + 8 * (phase === "spine" ? 4 : 3) });
  }, 120_000);

  if (phase === "spine") test("registry totals and point faults stay flat as history grows", () => {
    compare("registry", n => {
      const store = new SpineBrokerStore({ kernel: at(n).kernel, aux: null });
      const sample = sampled(() => {
        expect(store.getRegistryCounts().conversations).toBe(n);
        expect(store.getAgent("worker")?.id).toBe("worker");
        expect(store.getConversation("c1")?.id).toBe("c1");
      });
      expect(planRefusals(sample, allowed)).toEqual([]);
      return sample;
    }, { statements: 7 });
  }, 120_000);

  if (phase === "spine") test("session history seeks only the requested origin", () => {
    compare("session history", n => {
      const store = new SpineBrokerStore({ kernel: at(n).kernel, aux: null });
      const sample = sampled(() => {
        const rows = [...store.invocationsForRef("session:test1")];
        expect(rows.map(inv => store.pageFlight(inv)?.id)).toEqual(["solo-run1"]);
      });
      expect(planRefusals(sample, allowed)).toEqual([]);
      return sample;
    }, { statements: 3 });
  }, 120_000);

  if (phase === "spine") test("selected work schedules read one indexed page and its latest flights", () => {
    compare("work schedules", n => {
      const { kernel, store } = at(n);
      const runs = new WorkRunStore(store.writerDb as ControlPlaneSqliteTransactionalDatabase);
      for (let i = 0; i < n; i++) {
        runs.createRun({ id: "plan" + i, rootWorkId: "w" + i, lifecycleId: "test", lifecycleHash: "v1",
          lifecycleVersion: 1, params: { kind: "work_plan", version: 1, workers: [{ flightId: "run" + i }] } });
      }
      const ids = Array.from({ length: LIMIT }, (_, i) => "plan" + i);
      const flights = Array.from({ length: LIMIT }, (_, i) => "run" + i);
      const schedulePage = () => runs.scheduleRows([...ids, "missing", ids[0]!]);
      const flightPage = () => kernel.reader.readInternal(db => readScheduleFlights(db, flights));
      assertAction(store.writerDb, schedulePage, { statements: 1, rows: LIMIT, bytes: 8192 });
      assertAction(kernel.writer.db, () => readScheduleFlights(kernel.writer.db, flights), { statements: 1, rows: LIMIT, bytes: 8192 });
      const sample = sampled(() => {
        expect(schedulePage()).toHaveLength(LIMIT);
        expect(flightPage().size).toBe(LIMIT);
      });
      expect(planRefusals(sample, allowed)).toEqual([]);
      return sample;
    }, { statements: 2 });
  }, 120_000);

  test("a batch of work items by id costs the same at 40 and at 400", () => {
    compare(`work items (${phase})`, n => {
      const { kernel, store: aux } = at(n);
      const store = new SpineBrokerStore({ kernel, aux });
      const ids = Array.from({ length: LIMIT }, (_, i) => (i % 2 ? "w" : "done") + i);
      const sample = sampled(() => expect(store.getWorkItems([...ids, "missing"]).map(item => item.id).sort()).toEqual([...ids].sort()));
      expect(planRefusals(sample, allowed)).toEqual([]);
      return sample;
    }, { statements: 3 });
  }, 120_000);

  test("verification reads only the requested task, its plan and the scoped sibling batch", () => {
    const review = (durableWorkItems: (ids: readonly string[]) => WorkItemRecord[]) =>
      new BrokerWorkLifecycleService({ durableWorkItems } as BrokerWorkLifecycleServiceOptions).verification("done1");
    compare(`verification (${phase})`, n => {
      const { kernel, store: aux } = at(n);
      const store = new SpineBrokerStore({ kernel, aux });
      if (phase === "spine") {
        const db = kernel.writer.db;
        assertAction(db, () => review(ids => spineWorkRecords(db, ids)), { statements: 6, rows: 6, bytes: 8192 });
      }
      const sample = sampled(() => expect(review(ids => store.getWorkItems(ids)).workId).toBe("done1"));
      expect(planRefusals(sample, allowed)).toEqual([]);
      return sample;
    }, { statements: 9 });
  }, 120_000);

  test.each(COORDINATION)("%s costs the same at 40 and at 400", (name, path, statements) => {
    compare(`${name} (${phase})`, (n) => {
      const ctx = at(n);
      const before = ctx.get(path).body.head.seq;
      ctx.touch();
      const sample = sampled(() => {
        const { items, head } = ctx.get(path).body;
        expect(items).toHaveLength(LIMIT);
        // A page served from the last head would cost the same at any size.
        expect(head.seq).toBeGreaterThan(before);
      });
      expect(planRefusals(sample, allowed)).toEqual([]);
      sample.ms = median(() => { ctx.touch(); ctx.get(path); });
      return sample;
    }, { statements });
  }, 120_000);
});

test("global messages and empty polls cost the same at 40 and 400 chats", () => {
  compare("global messages", n => {
    const dir = mkdtempSync(join(tmpdir(), "counted-messages-"));
    const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "local" });
    cleanups.push(() => { kernel.close(); rmSync(dir, { recursive: true, force: true }); });
    const store = new SpineBrokerStore({ kernel, aux: null });
    const commands: SpineCommand[] = [];
    for (let i = 0; i < n; i++) {
      const id = "c" + i;
      commands.push({ op: "conversation.put", idem: id, record: { id, title: id, kind: "direct",
        visibility: "private", shareMode: "local", authorityNodeId: "local", createdAt: START + i } });
      for (let k = 0; k < 2; k++) {
        const message = "m" + (2 * i + k);
        commands.push({ op: "message.post", idem: message, record: { id: message, conversationId: id, actorId: "worker",
          originNodeId: "local", class: "agent", body: "Progress", visibility: "private", policy: "durable",
          createdAt: START + 2 * i + k } });
      }
    }
    for (let i = 0; i < commands.length; i += 500) kernel.writer.commitBatch(commands.slice(i, i + 500));
    const read = () => store.listMessages({ limit: LIMIT });
    const sample = sampled(() => {
      expect(read().map(m => m.id)).toEqual(Array.from({ length: LIMIT }, (_, i) => "m" + (2 * n - LIMIT + i)));
      expect(store.listMessages({ limit: LIMIT, since: START + 2 * n })).toEqual([]);
    });
    expect(planRefusals(sample)).toEqual([]);
    expect(sample.rows).toBeLessThanOrEqual(LIMIT + 1);
    sample.ms = median(read);
    return sample;
  }, { statements: 2 });
}, 120_000);

describe("chat summaries", () => {
  const DAY = 24 * 3_600_000, NOW = 1_800_000_000_000;
  /**
   * `n` chats that moved today and `n` that did not. Each has a history of
   * `n` messages from before the window, and a member and an endpoint for
   * every reader and agent. Asks and flights are there to be left alone.
   */
  function open(n: number, moved = n) {
    const dir = mkdtempSync(join(tmpdir(), "counted-summary-"));
    const store = new SQLiteControlPlaneStore(join(dir, "aux.sqlite"), { auxOnly: true });
    const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "local" });
    cleanups.push(() => { kernel.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
    const commands: SpineCommand[] = [];
    const put = (op: string, record: Record<string, unknown>) => commands.push({ op, idem: "seed-" + commands.length, record } as unknown as SpineCommand);
    const message = (id: string, conversationId: string, createdAt: number) => ({ id, conversationId, actorId: conversationId.replace("c", "a"),
      originNodeId: "local", class: "agent", body: "Text " + id, visibility: "private", policy: "durable", createdAt });
    for (let i = 0; i < 2 * n; i++) {
      put("actor.put", { id: "a" + i, kind: "agent", displayName: "Agent " + i });
      put("endpoint.put", { id: "e" + i, actorId: "a" + i, nodeId: "local", transport: "codex_app_server", state: "idle", cwd: "/repo" });
      put("conversation.put", { id: "c" + i, title: "Chat " + i, kind: i % 2 ? "direct" : "channel", visibility: "private", shareMode: "local",
        authorityNodeId: "local", participantIds: ["operator", "a" + i] });
      put("member.put", { conversationId: "c" + i, actorId: "operator", readSeq: 0, lastReadAt: 1 });
      put("invocation.create", { id: "i" + i, requesterId: "operator", requesterNodeId: "local", targetActorId: "a" + i, action: "consult",
        task: "Ask", conversationId: "c" + i, createdAt: NOW - 1 });
      for (let k = 0; k < n / 20; k++) put("message.post", message(`old${i}-${k}`, "c" + i, NOW - 2 * DAY + k));
      if (i < moved) put("message.post", message("new" + i, "c" + i, NOW - 1_000 - i));
    }
    for (let i = 0; i < commands.length; i += 500) kernel.writer.commitBatch(commands.slice(i, i + 500));
    const summaries = new ChatSummaries(kernel.reader);
    let serial = 0;
    return {
      read: (kind?: "direct") => summaries.page({ now: NOW, limit: LIMIT, kind, readers: ["operator", "me"] }),
      touch: () => kernel.writer.commit({ op: "message.post", idem: "touch" + ++serial, record: message("touch" + serial, "c1", NOW + serial) } as SpineCommand),
    };
  }

  test.each([
    ["chat summaries, all moved", undefined, undefined, 10], ["chat summaries, one kind", undefined, "direct", 10],
    ["chat summaries, mostly quiet", 5, undefined, 14],
  ] as const)("%s cost the same at 40 and at 400", (name, moved, kind, statements) => {
    compare(name, (n) => {
      const ctx = open(n, moved);
      ctx.read();
      ctx.touch();
      const sample = sampled(() => {
        const page = ctx.read(kind);
        expect(page.items).toHaveLength(LIMIT);
        expect(page.items[0]).toMatchObject({ id: "c1", messageCount: 2, unreadCount: 2, last: { preview: "Text touch1" } });
        expect(page.items.every(item => !kind || item.kind === kind)).toBe(true);
        expect(page.actors).toHaveLength(LIMIT);
        expect(page.endpoints).toHaveLength(page.items.filter(item => item.kind === "direct").length);
      });
      // Only the records the page names, and none of the asks, flights or older messages.
      expect(sample.runs.filter(run => /\b(invocation|flight|delivery)\b/.test(run.sql))).toEqual([]);
      expect(sample.rows).toBeLessThanOrEqual(9 * LIMIT);
      expect(planRefusals(sample, allowed)).toEqual([]);
      sample.ms = median(() => { ctx.touch(); ctx.read(kind); });
      return sample;
    }, { statements });
  }, 120_000);
});

describe("agent roster", () => {
  const DAY = 24 * 3_600_000, NOW = 1_800_000_000_000;
  /** `n` agents, each with a chat, a message and a flight today, and a history of `n` older messages and closed chats among them. */
  function open(n: number) {
    const dir = mkdtempSync(join(tmpdir(), "counted-roster-"));
    const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "local" });
    cleanups.push(() => { kernel.close(); rmSync(dir, { recursive: true, force: true }); });
    const commands: SpineCommand[] = [];
    const put = (op: string, record: Record<string, unknown>) => commands.push({ op, idem: "seed-" + commands.length, record } as unknown as SpineCommand);
    const say = (id: string, conversationId: string, actorId: string, createdAt: number) => put("message.post", { id, conversationId, actorId,
      originNodeId: "local", class: "agent", body: "Text", visibility: "private", policy: "durable", createdAt });
    // More recent flights than fit on one page.
    for (let i = 0; i < 600; i++) put("flight.put", { id: "f" + i, generation: 1, requesterId: "operator", targetActorId: "x" + i, invocationId: "i" + i,
      state: "completed", startedAt: NOW - 2_000, completedAt: NOW - 1_000, updatedAt: NOW - 1_000 });
    for (let i = 0; i < n; i++) {
      // Ids of one length keep the page the same agents at both sizes.
      const id = "a" + String(i).padStart(4, "0");
      put("actor.put", { id, kind: "agent", displayName: "Agent " + i });
      put("endpoint.put", { id: "e" + id, actorId: id, nodeId: "local", transport: "codex_app_server", state: "idle", cwd: "/repo" });
      for (const chat of ["one", "two"]) {
        put("conversation.put", { id: chat + id, title: "Chat", kind: "direct", visibility: "private", shareMode: "local", authorityNodeId: "local",
          participantIds: ["peer", id] });
        put("member.put", { conversationId: chat + id, actorId: id, readSeq: 0, lastReadAt: 0 });
      }
      for (let k = 0; k < n / 10; k++) say(`old${id}-${k}`, "two" + id, id, NOW - 2 * DAY + k);
      say("new" + id, "one" + id, id, NOW - 1_000);
      put("flight.put", { id: "live" + id, generation: 1, requesterId: "operator", targetActorId: id, invocationId: "live" + id, state: "running",
        startedAt: NOW - 500, updatedAt: NOW - 500, output: "Long ".repeat(200) });
    }
    for (let i = 0; i < commands.length; i += 500) kernel.writer.commitBatch(commands.slice(i, i + 500));
    return kernel.reader;
  }

  test("one page costs the same at 40 and at 400", () => {
    compare("agent roster", (n) => {
      const reader = open(n);
      readAgentRoster(reader, { now: NOW, limit: LIMIT }); // Build the chat index before counting hot reads.
      const sample = sampled(() => {
        const page = readAgentRoster(reader, { now: NOW, limit: LIMIT });
        expect(page.items).toHaveLength(LIMIT);
        expect(page.next).not.toBeNull();
        for (const { agent, ...item } of page.items) {
          expect(item).toMatchObject({ working: true, lastFlightAt: NOW - 500, lastMessageAt: NOW - 1_000, conversationId: "one" + agent.id });
        }
      });
      expect(planRefusals(sample, allowed)).toEqual([]);
      sample.ms = median(() => { readAgentRoster(reader, { now: NOW, limit: LIMIT }); });
      return sample;
    }, { statements: 10 });
  }, 120_000);
});

/** Merging the moved chats' pages, and two per-key `LIMIT 1` lookups, sort only the rows they matched. */
const FEED_SORTS = new Set<string>([FEED_WORK_SQL.changedInConversations, FEED_WORK_SQL.askedFrom, FEED_WORK_SQL.latestEndpoints]);

describe("feed reads", () => {
  /** Finished turns, then a mark, then one message in each of their chats. */
  function feed(n: number, chats: (i: number) => string) {
    const dir = mkdtempSync(join(tmpdir(), "counted-feed-"));
    const store = new SQLiteControlPlaneStore(join(dir, "aux.sqlite"), { auxOnly: true });
    const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "local" });
    cleanups.push(() => { kernel.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
    const commands: SpineCommand[] = [];
    const put = (command: Record<string, unknown>) => commands.push({ idem: "seed-" + commands.length, ...command } as SpineCommand);
    const say = (id: string, conversationId: string, actorId: string, createdAt: number, extra: Record<string, unknown> = {}) =>
      put({ op: "message.post", record: { id, conversationId, actorId, originNodeId: "local", class: "agent", body: "Text " + id,
        visibility: "private", policy: "durable", createdAt, ...extra } });
    put({ op: "actor.put", record: { id: "worker", kind: "agent", displayName: "Worker" } });
    put({ op: "endpoint.put", record: { id: "e", actorId: "worker", nodeId: "local", transport: "codex_app_server", state: "idle", harness: "codex", cwd: "/repo" } });
    const names = [...new Set(Array.from({ length: n }, (_, i) => chats(i)))];
    for (const id of names) put({ op: "conversation.put", record: { id, title: id, kind: "direct", visibility: "private",
      shareMode: "local", authorityNodeId: "local", createdAt: 1 } });
    const turn = 600_000;
    for (let i = 0; i < n; i++) {
      const at = START + i * turn, c = chats(i);
      say("ask" + i, c, "operator", at, { metadata: { collaborationRecordId: "w" + i, senderContext: { cwd: "/caller" } } });
      put({ op: "invocation.create", record: { id: "inv" + i, requesterId: "operator", requesterNodeId: "local", targetActorId: "worker",
        action: "consult", task: "Ask", collaborationRecordId: "w" + i, conversationId: c, messageId: "ask" + i, createdAt: at } });
      put({ op: "flight.put", record: { id: "f" + i, generation: 1, requesterId: "operator", targetActorId: "worker", invocationId: "inv" + i,
        state: "completed", startedAt: at, completedAt: at + 1_000, updatedAt: at + 1_000 } });
      say("reply" + i, c, "worker", at + 1_000, { replyToMessageId: "ask" + i });
      say("thanks" + i, c, "operator", at + 3_000);
      store.recordCollaborationRecord({ id: "w" + i, kind: "work_item", title: "Work " + i, state: "done", acceptanceState: "none",
        createdById: "operator", requestedById: "operator", ownerId: "worker", nextMoveOwnerId: "operator", conversationId: c,
        createdAt: at, updatedAt: at + 2_000, metadata: { lastInvocationId: "inv" + i } } as WorkItemRecord);
    }
    const mark = START + n * turn;
    names.forEach((id, i) => say("late" + i, id, "operator", mark + 1 + i));
    for (let i = 0; i < commands.length; i += 500) kernel.writer.commitBatch(commands.slice(i, i + 500));
    return { mark, read: (q: Parameters<typeof queryFeedWorkFromSpine>[2]) => queryFeedWorkFromSpine(store.readerDb, kernel.reader, q, ["operator"]) };
  }

  const own = (i: number) => "c" + i, one = () => "c";
  test.each([
    ["feed window", own, false], ["feed window, one chat", one, false],
    ["feed changed, every chat moved", own, true], ["feed changed, one chat", one, true],
  ] as const)("%s costs the same at 40 and at 400", (name, chats, changed) => {
    compare(name, (n) => {
      const ctx = feed(n, chats);
      const query = changed ? { mode: "changed", mark: ctx.mark, since: 0, limit: LIMIT } as const : { mode: "window", since: 0, limit: LIMIT } as const;
      const sample = sampled(() => {
        const page = ctx.read(query);
        expect(page.tasks.map(task => task.id)).toEqual(Array.from({ length: LIMIT }, (_, i) => "w" + (n - 1 - i)));
        expect(page.tasks.every(task => task.reply && task.operator && task.askedFrom)).toBe(true);
      });
      expect(planRefusals(sample, sql => FEED_SORTS.has(sql) ? ["sort"] : [])).toEqual([]);
      sample.ms = median(() => { ctx.read(query); });
      return sample;
    }, { statements: 12 });
  }, 120_000);
});
