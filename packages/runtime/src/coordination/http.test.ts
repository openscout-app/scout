import { afterEach, expect, spyOn, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { Database } from "bun:sqlite";
import { assertAction } from "../sql-gate.js";
import { AUXILIARY_HEAD_SQL, type AuxiliaryHead } from "./auxiliary-head.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CollaborationRecord, WorkItemRecord } from "@openscout/protocol";
import { OPEN_WORK_REFERENCE, SPINE_WORK_COUNT, SQLiteControlPlaneStore } from "../sqlite-store.js";
import { createRegistryRetentionEvaluator } from "../broker-registry-retention.js";
import { createRuntimeRegistrySnapshot } from "../registry.js";
import { SpineBrokerStore } from "../spine-broker-store.js";
import { applyWorkMigrationPreflight, executeWorkCommit } from "../spine/work-commit.js";
import { openSpineKernel } from "../spine/index.js";
import { WORK_EDGES_BATCH_SQL, WORK_ROWS_SQL } from "../spine/work-codec.js";
import { MIRROR_COORDINATION_SQL, SpinePeerMirror } from "../spine/peer-mirror.js";
import type { SpineCommand } from "../spine/types.js";
import { AGENT_ROSTER_SQL, AgentRosterTooLarge, readAgentRoster } from "./agent-roster.js";
import { CHAT_SUMMARY_SQL } from "./chat-summary.js";
import { CoordinationReads } from "./http.js";
import { LiveSet } from "./live-set.js";
import { chatSurface, inboxSurface, workSurface } from "./projection.js";
import { SQL, Sources } from "./sources.js";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const fn of cleanups.splice(0)) fn(); });

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "coordination-"));
  const store = new SQLiteControlPlaneStore(join(dir, "aux.sqlite"), { auxOnly: true });
  const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "local" });
  cleanups.push(() => { kernel.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const mirror = new SpinePeerMirror(kernel.writer);
  let now = 1000;
  const reads = new CoordinationReads({ reader: kernel.reader, mirror, db: store.writerDb,
    peers: () => new Set(["peer"]), approvals: () => [], operator: "operator" }, () => now);
  function get(path: string, last?: string, operator = true) {
    let status = 0, raw = "";
    const response = Object.assign(new EventEmitter(), {
      writeHead(code: number) { status = code; },
      write(chunk: string) { raw += chunk; return true; },
      end(chunk?: string) { raw += chunk ?? ""; },
    });
    const url = new URL("/v1/coordination/" + path, "http://localhost");
    reads.handle({ transportContext: { transport: "loopback", operator: operator || undefined },
      headers: { "last-event-id": last } } as never, response, url);
    response.emit("close");
    return { status, raw, body: raw.startsWith("{") ? JSON.parse(raw) : null, id: raw.match(/^id: (.+)$/m)?.[1] };
  }
  function work(id: string, extra: Partial<WorkItemRecord> = {}) {
    store.recordCollaborationRecord({ id, kind: "work_item", createdAt: 10, updatedAt: now++, title: id,
      createdById: "operator", nextMoveOwnerId: "worker", acceptanceState: "none", state: "working", ...extra });
  }
  return { get, work, store, mirror, reads, kernel, writer: kernel.writer, advance: (ms: number) => { now += ms; } };
}

test("only the canonical authority phase switches work, preserving questions and fencing aux writes", () => {
  const { kernel, store, mirror, work, get } = setup();
  const broker = new SpineBrokerStore({ kernel, aux: store });
  const db = kernel.writer.db;
  work("legacy");
  store.recordCollaborationRecord({ kind: "question", id: "q", title: "Question", createdById: "operator",
    createdAt: 10, updatedAt: 10, state: "open", acceptanceState: "none" });
  const event = { id: "created", recordKind: "work_item", recordId: "live", kind: "created", actorId: "operator", at: 50 } as const;
  const live: WorkItemRecord = { kind: "work_item", id: "live", title: "Live", createdById: "creator",
    createdAt: 30, updatedAt: 50, state: "working", acceptanceState: "none", ownerId: "owner",
    requestedById: "requester", nextMoveOwnerId: "next", waitingOn: { kind: "actor", targetId: "target", label: "reply" } };
  // Seeds Spine before the preflight, as a store with no work_migration row: the fence needs it named.
  executeWorkCommit(db, { requesterId: "operator", idem: "seed", intent: "seed", allowPhase: [null], changes: [
    { record: live, expectedRev: 0, events: [event] },
    { record: { ...live, id: "finished", state: "done", parentId: "live" }, expectedRev: 0 },
  ] });
  expect(get("work").body.items.map((r: WorkItemRecord) => r.title)).toEqual(["legacy"]);
  applyWorkMigrationPreflight(db);
  expect(broker.readDurableCounts().collaborationRecords).toBe(2);
  expect(broker.getCollaborationRecord("live")).toBeUndefined();
  const stale = createRuntimeRegistrySnapshot();
  stale.actors.owner = { id: "owner", kind: "agent", displayName: "Owner", createdAt: 1 };
  const guard = createRegistryRetentionEvaluator({ nodeId: "local", cutoff: 100,
    durableActorReferenced: id => store.actorReferenceCount(id) > 0 });
  expect(guard.actorEligible(stale, "owner").ok).toBe(true);
  work("legacy");
  expect(get("work").body.items).toHaveLength(1);
  db.exec("UPDATE work_migration SET phase='spine_authoritative' WHERE singleton=1");
  expect(broker.readDurableCounts().collaborationRecords).toBe(3);
  expect(guard.actorEligible(stale, "owner")).toEqual({ ok: false, reason: "sqlite-reference" });
  expect(Object.keys(broker.hydrateWorkingSnapshot().collaborationRecords).sort()).toEqual(["finished", "live", "q"]);
  expect(broker.getCollaborationRecord("legacy")).toBeUndefined();
  expect(broker.getCollaborationRecord("live")).toMatchObject(live);
  expect(broker.listCollaborationEvents({ recordId: "live" })).toEqual([event]);
  expect(broker.latestCollaborationEvents(["live"]).get("live")).toEqual(event);
  const src = new Sources(kernel.reader, store.readerDb, mirror);
  expect(src.workCount()).toBe(2);
  expect(src.workEvents("live", 1)).toEqual([event]);
  expect(src.children(["live"]).map(w => w.id)).toEqual(["finished"]);
  expect(get("work").body.items.map((r: { workId: string }) => r.workId).sort()).toEqual(["finished", "live"]);
  for (const id of ["creator", "owner", "requester", "next", "target"]) expect(store.actorReferenceCount(id)).toBeGreaterThan(0);
  expect(() => work("stale")).toThrow("work.commit");
  expect(() => store.recordCollaborationEvent(event)).toThrow("work.commit");
  store.recordCollaborationRecord(live, "reverse-mirror");
  store.recordCollaborationEvent(event, "rollback");
  expect(broker.listCollaborationEvents()).toEqual([event]);
  expect(broker.readDurableCounts().collaborationRecords).toBe(3);
});

test("joins durable aux work to all flight generations, preserves unlinked asks and reduces the Inbox", () => {
  const { writer, get, work, store } = setup();
  writer.commit({ op: "conversation.put", idem: "chat", record: { id: "chat", title: "Chat", kind: "direct",
    visibility: "private", shareMode: "local", authorityNodeId: "local" } });
  writer.commit({ op: "member.put", idem: "read", record: { conversationId: "chat", actorId: "operator", readSeq: 0, lastReadAt: 0 } });
  expect(get("chats").body.items).toMatchObject([{ conversationId: "chat", readSeq: 0, unread: 0 }]);
  work("root", { metadata: { secret: "not-public" } });
  work("child", { parentId: "root", state: "waiting", metadata: { workSwarmNode: { rootWorkId: "root", needs: ["root"] } } });
  for (const id of ["linked", "solo"]) writer.commit({ op: "invocation.create", idem: id, record: {
    id, requesterId: "operator", requesterNodeId: "local", targetActorId: "worker", action: "execute", task: id, createdAt: 100,
    ...(id === "linked" ? { collaborationRecordId: "root" } : { metadata: {
      workloadId: "wl_abcdefghijklmnop", compartmentId: "team", maxFanOut: 2, maxPostRate: 1, allowedEgress: ["docs"] } }),
  } });
  for (const generation of [1, 2]) writer.commit({ op: "flight.put", idem: "f" + generation, record: {
    id: "f" + generation, generation, requesterId: "operator", targetActorId: "worker",
    invocationId: "linked", state: "completed", startedAt: generation, completedAt: 5 - generation, output: "not-public",
    metadata: { ready: { state: "ready", at: generation, summary: "Review", nodeId: "local" } },
  } });
  const result = get("work?lens=map");
  expect(result.raw).not.toContain("not-public");
  expect(result.body.counts).toEqual({ yours: 1, working: 1, blocked: 1, done: 0 });
  const [child, root, solo] = result.body.items;
  expect(root.item).toMatchObject({ workId: "root", invocationId: "linked", rollup: { childCount: 1, blockedCount: 1 } });
  expect(child.item.unmetNeeds).toEqual([root.item.ref]);
  expect(solo.item).toMatchObject({ state: null, executionMode: "workload", workload: { maxFanOut: 2, allowedEgress: ["docs"] } });
  const flights = get("work?lens=flights").body;
  expect(flights.items).toHaveLength(2);
  expect(flights.items.find((f: { generation: number }) => f.generation === 2).ref).toBe(root.item.flightRef);
  expect(flights.counts).toEqual(result.body.counts);
  for (const kind of ["permission", "consult", "notify"]) store.recordCollaborationRecord({
    id: kind, kind: "question", state: "open", acceptanceState: "none", title: kind, nextMoveOwnerId: "operator",
    createdById: "worker", createdAt: 1, updatedAt: 100,
    metadata: kind === "permission" ? { permissionRequest: { version: "v1", decisions: ["once","deny"], native: "not-public" },
      clusterKey: "same", policyKey: "policy" } : { operatorSignal: { kind, blocking: false } },
  });
  const inbox = get("inbox?limit=1");
  expect(inbox.raw).not.toContain("not-public");
  writer.commit({ op: "flight.put", idem: "held", record: { id: "f2", requesterId: "operator", targetActorId: "worker",
    invocationId: "linked", state: "completed", startedAt: 2, completedAt: 3,
    metadata: { ready: { state: "ready", at: 2, summary: "Review", nodeId: "local", heldAt: 4 } } } });
  expect(get("inbox").body.total).toBe(1);
  expect(get("work").body.counts.blocked).toBe(2);
  expect(inbox.body).toMatchObject({ total: 2, items: [{ kind: "permission", permitted: ["once","deny"], clusterKey: "same", policyKey: "policy" }] });
});

test("pages pin the cursor, filters, principal and cross-page edges; expire after 60 seconds", () => {
  const { work, get, advance } = setup();
  work("parent");
  work("child", { parentId: "parent" });
  const first = get("work?limit=1&lens=map").body;
  expect(first.items[0].edges[0].boundary).toBe(true);
  const next = "work?lens=map&before=" + first.next;
  expect(get(next).body).toMatchObject({ resume: first.resume, items: [{ item: { title: "parent" } }] });
  expect(get(next, undefined, false).status).toBe(409);
  expect(get(next + "&source=scout").status).toBe(409);
  expect(get("work?scope=everything").status).toBe(400);
  expect(get("work?limit=1&limit=2").status).toBe(400);
  work("parent", { title: "changed" });
  expect(get("work").body.items[0].title).toBe("changed");
  expect(get(next)).toMatchObject({ status: 409, body: { error: "head_drift" } });
  advance(60_000);
  expect(get(next).status).toBe(410);
});

test("a timestamp tie larger than a chunk uses bounded keysets and delivers every item once", () => {
  const { kernel, store, mirror, work, get } = setup();
  const ids = Array.from({ length: 53 }, (_, n) => "same-" + n);
  for (const id of ids) work(id, { updatedAt: 100, state: "done" });
  const src = new Sources(kernel.reader, store.readerDb, mirror);
  const first = src.recentWork(2 ** 53, 7);
  expect(first.rows).toHaveLength(7);
  expect(src.recentWork(first.at, 7).rows.map(w => w.id)).toEqual([...ids].sort().reverse().slice(7, 14));
  const seen: string[] = [];
  let next = "";
  do {
    const page = get("work?limit=7" + (next ? "&before=" + next : "")).body;
    for (const row of page.items) seen.push(row.workId);
    next = page.next;
  } while (next);
  expect(seen.sort()).toEqual(ids.sort());
});

test("fingerprints and page continuations share the bounded surface cache", () => {
  const { work, get } = setup();
  work("a");
  work("b");
  const next = get("work?limit=1").body.next;
  // Each scoped head builds three models without creating a page entry.
  for (let i = 0; i < 22; i++) expect(get("head?missionId=m" + i).status).toBe(200);
  expect(get("work?before=" + next)).toMatchObject({ status: 410, body: { error: "page_expired" } });
  expect(get("work").body.items).toHaveLength(2);
});

test("scoped replay advances filtered windows, invalidates on leaving scope and handles mirror resets independently", () => {
  const { get, work, mirror, writer } = setup();
  const scope = "missionId=m&conversationId=c&compartmentId=p&reach=this_host";
  const start = get("head?" + scope).body;
  expect(get("stream").raw).toContain("event: reset");
  expect(get("stream?after=" + start.resume).status).toBe(409);
  expect(get("stream?after=1").status).toBe(400);
  work("other", { conversationId: "c", metadata: { missionId: "m", compartmentId: "other" } });
  const skip = get("stream?" + scope + "&after=invalid", start.resume);
  expect(skip.raw).toContain("event: cursor");
  expect(skip.raw).not.toContain("other");
  work("included", { conversationId: "c", metadata: { missionId: "m", compartmentId: "p" } });
  const hit = get("changes/stream?" + scope, skip.id);
  expect(hit.raw).toContain("event: invalidate");
  work("included", { conversationId: "elsewhere" });
  expect(get("stream?" + scope, hit.id).raw).toContain("event: invalidate");
  const before = get("head").body;
  mirror.forgetPeer("peer");
  work("following");
  const reset = get("stream", before.resume);
  expect(reset.raw).toContain("event: origin_reset");
  expect(reset.raw).toContain('"originNodeId":"peer","reloadOrigin":true');
  expect(reset.raw).toContain('"auxSeq":' + before.head.auxSeq);
  expect(get("stream", reset.id).raw).toContain("event: invalidate");
  writer.db.exec("DELETE FROM peer_mirror_log");
  expect(get("stream", before.resume).status).toBe(410);
});

test("auxiliary heads distinguish dispatches, events and records without reading the pages", () => {
  const { get, work, store, kernel, mirror } = setup();
  const read = (): AuxiliaryHead => {
    const { status, raw } = get("head?live=auxiliary");
    expect(status).toBe(200);
    expect(raw.startsWith("data: ")).toBe(true);
    return JSON.parse(raw.slice(6)).head;
  };
  const db = store.writerDb as unknown as Database;
  const first = assertAction(db, read, { statements: 1, rows: 1, bytes: 128 });
  expect(Object.keys(first).sort()).toEqual(["collaboration", "dispatches"]);
  expect(read()).toEqual(first);
  expect(get("head?live=auxiliary&limit=1").status).toBe(400);
  expect(get("head?live=auxiliary&live=1").status).toBe(400);
  const dispatch = { id: "one", kind: "unknown", askedLabel: "worker", detail: "private",
    candidates: [], dispatchedAt: 12, dispatcherNodeId: "local" } as const;
  const insert = () => store.recordScoutDispatch({ ...dispatch, candidates: [] });
  expect(() => store.writerDb.transaction(() => {
    insert();
    throw new Error("rollback");
  })()).toThrow("rollback");
  expect(read()).toEqual(first);
  insert();
  const second = read();
  expect(second.dispatches).not.toBe(first.dispatches);
  expect(second.collaboration).toBe(first.collaboration);
  insert();
  expect(read()).toEqual(second);
  work("new");
  const third = read();
  expect(third.dispatches).toBe(second.dispatches);
  expect(third.collaboration).not.toBe(second.collaboration);
  store.recordCollaborationEvent({ id: "event", recordKind: "work_item", recordId: "new",
    kind: "created", actorId: "operator", at: 50 });
  const fourth = read();
  expect(fourth.collaboration).not.toBe(third.collaboration);
  expect(fourth.dispatches).toBe(third.dispatches);
  store.writerDb.exec("INSERT INTO coord_change(topic,subject_ref,op) VALUES ('bindings','separate','UPDATE')");
  expect(read()).toEqual(fourth);
  // A complete new process baseline invalidates the old marks even with
  // matching counters. No ids or display data are carried on this stream.
  const replacement = new CoordinationReads({ reader: kernel.reader, mirror, db: store.writerDb,
    peers: () => new Set(), approvals: () => [], operator: "operator" });
  let raw = "";
  const res = Object.assign(new EventEmitter(), {
    writeHead() {}, end() {}, write(chunk: string) { raw += chunk; return true; },
  });
  replacement.handle({ transportContext: { transport: "loopback", operator: true }, headers: {} } as never,
    res as never, new URL("http://localhost/v1/coordination/head?live=auxiliary"));
  res.emit("close");
  const fresh = JSON.parse(raw.slice(6)).head;
  expect(fresh.collaboration).not.toBe(fourth.collaboration);
  expect(fresh.dispatches).not.toBe(fourth.dispatches);
});

test("a change of work authority invalidates only collaboration and follows the primary writer", () => {
  const { kernel, get } = setup();
  const mark = (): AuxiliaryHead => JSON.parse(get("head?live=auxiliary").raw.slice(6)).head;
  const before = mark();
  applyWorkMigrationPreflight(kernel.writer.db);
  kernel.writer.db.exec("UPDATE work_migration SET phase='spine_authoritative' WHERE singleton=1");
  const after = mark();
  expect(after.collaboration).not.toBe(before.collaboration);
  expect(after.dispatches).toBe(before.dispatches);
  expect(mark()).toEqual(after);
  executeWorkCommit(kernel.writer.db, { requesterId: "operator", idem: "new", intent: "seed",
    allowPhase: ["spine_authoritative"], changes: [{ expectedRev: 0, record: {
      id: "w", kind: "work_item", createdAt: 10, updatedAt: 10, title: "live",
      createdById: "operator", nextMoveOwnerId: "worker", acceptanceState: "none", state: "working",
    } }] });
  expect(mark().collaboration).not.toBe(after.collaboration);
});

test("a live head wakes on commits, detects silent changes, repairs missed writes and drops revoked readers", async () => {
  const { kernel, store, mirror, work, get } = setup();
  let clock = 0;
  const wakes = new Set<() => void>();
  const reads = new CoordinationReads({ reader: kernel.reader, mirror, db: store.writerDb,
    peers: () => new Set(["peer"]), approvals: () => [], operator: "operator",
    subscribe: fn => { wakes.add(fn); return () => { wakes.delete(fn); }; } }, () => clock);
  expect(get("head?live=1&missionId=m").status).toBe(400);
  expect(get("head?live=1&live=1").status).toBe(400);
  // A plain local process is a supported reader. Scoped and remote
  // transports are refused in the boundary test below.
  expect(get("head?live=1", undefined, false).status).toBe(200);
  const connect = () => {
    const seen: { seq: number; auxSeq: number; viewEpoch: string }[] = [];
    const socket = Object.assign(new EventEmitter(), {
      revoked: false, ended: false, status: 0,
      writeHead(status: number) { socket.status = status; },
      write(chunk: string) { seen.push(JSON.parse(chunk.slice(6)).head); return true; },
      end() { socket.ended = true; },
    });
    reads.handle({ transportContext: { transport: "loopback", operator: true }, headers: {} } as never,
      socket as never, new URL("http://localhost/v1/coordination/head?live=1"), () => socket.revoked);
    expect(socket.status).toBe(200);
    return { socket, seen };
  };
  const put = (id: string) => kernel.writer.commit({ op: "actor.put", idem: id,
    record: { id, kind: "agent", displayName: id } } as SpineCommand);
  const timers = spyOn(globalThis, "setInterval");
  const a = connect(), b = connect();
  const [tick, interval] = timers.mock.calls[0]!;
  timers.mockRestore();
  try {
    expect(interval).toBe(5_000);
    expect(wakes.size).toBe(1);
    const first = b.seen[0]!;
    put("change");
    for (let i = 0; i < 100; i++) for (const wake of wakes) wake();
    for (let i = 0; i < 50 && b.seen.length < 2; i++) await Bun.sleep(15);
    expect(b.seen).toHaveLength(2);
    expect(b.seen[1]!.seq).toBeGreaterThan(first.seq);
    expect(a.seen.at(-1)).toEqual(b.seen.at(-1));
    work("silent");
    a.socket.revoked = true;
    clock += 5000;
    tick();
    expect(b.seen.at(-1)!.auxSeq).toBeGreaterThan(first.auxSeq);
    expect(a.socket.ended).toBe(true);
    const seq = b.seen.at(-1)!.seq;
    put("lost");
    clock += 15_000;
    tick();
    expect(b.seen.at(-1)!.seq).toBeGreaterThan(seq);
    const c = connect();
    expect(c.seen[0]).toEqual(b.seen.at(-1)!);
    c.socket.emit("close");
    expect(wakes.size).toBe(1);
  } finally {
    a.socket.emit("close");
    b.socket.emit("close");
  }
  expect(wakes.size).toBe(0);
  const before = b.seen.length;
  tick();
  expect(b.seen).toHaveLength(before);
});

test("open streams share one timer, one head read and one frame per scope; a failing one leaves alone", async () => {
  const { kernel, store, mirror, work } = setup();
  let heads = 0;
  const reads = new CoordinationReads({ reader: kernel.reader, mirror, db: store.writerDb,
    peers: () => { heads++; return new Set(["peer"]); }, approvals: () => [], operator: "operator" });
  const ask = (path: string) => {
    const response = Object.assign(new EventEmitter(), {
      raw: "", full: false, writableEnded: false, destroyed: false,
      writeHead() {},
      write(chunk: string) { response.raw += chunk; return !response.full; },
      end(chunk?: string) { response.raw += chunk ?? ""; response.writableEnded = true; },
    });
    reads.handle({ transportContext: { transport: "loopback", operator: true }, headers: {} } as never,
      response as never, new URL("/v1/coordination/" + path, "http://localhost"));
    return response;
  };
  const resume = (scope: string) => JSON.parse(ask("head?" + scope).raw).resume;
  const [all, scoped] = [resume(""), resume("missionId=m")];
  const timers = spyOn(globalThis, "setInterval");
  const streams = Array.from({ length: 10 }, () => ask("stream?after=" + all));
  const other = ask("stream?missionId=m&after=" + scoped);
  const broken = ask("stream?after=" + all), slow = ask("stream?after=" + all);
  expect(timers).toHaveBeenCalledTimes(1);
  timers.mockRestore();
  broken.write = () => { throw new Error("EPIPE"); };
  slow.full = true;

  work("unrelated");
  heads = 0;
  // The pulse can yield after the scoped stream but before servicing the last two sockets.
  for (let i = 0; i < 100; i++) {
    if (slow.writableEnded && broken.writableEnded && [...streams, other].every(stream => stream.raw.includes("event: "))) break;
    await Bun.sleep(50);
  }
  // One head and the scoped view's three models. A slow pass may read the head again for its next slice.
  expect(heads).toBeLessThan(streams.length);
  const frame = streams[0]!.raw.slice(": connected\n\n".length);
  expect(frame).toMatch(/^id: \S+\nevent: invalidate\ndata: \{"topics":\["inbox","chats","work"\],"refs":\[\],"head":\{.+\}\}\n\n$/);
  for (const stream of streams) expect(stream.raw).toBe(": connected\n\n" + frame);
  // The scoped view did not change, so it only learns the new cursor, under its own token.
  expect(other.raw).toContain("event: cursor");
  expect(other.raw.match(/^id: (.+)$/m)![1]).not.toBe(frame.match(/^id: (.+)$/m)![1]);
  // The frame a full socket accepted is whole, and that stream is over.
  expect(slow.raw).toBe(": connected\n\n" + frame);
  expect([slow.writableEnded, broken.writableEnded]).toEqual([true, true]);

  for (const stream of [...streams, other]) stream.emit("close");
  heads = 0;
  await Bun.sleep(600);
  expect(heads).toBe(0);
});

test("mirror resets do not acknowledge a preceding change and public reads reload survivors", () => {
  const { get, mirror } = setup();
  const store = { storeId: "remote", storeEpoch: 1 };
  const replace = (ids: string[]) => {
    const enrollmentToken = mirror.enrollmentToken("peer");
    const syncGen = mirror.beginSnapshot("peer", store, { enrollmentToken, previous: mirror.readCursor("peer") })!;
    const fence = { syncGen, enrollmentToken };
    mirror.applyEntries("peer", store, ids.map((id, seq) => ({
      id, seq: seq + 1, rev: 1, op: "put", ts: 1, coll: "conversation",
      record: { id, title: id, authorityNodeId: "peer", shareMode: "shared" },
    })), { ...fence, snapshot: true });
    mirror.finishSnapshot("peer", store, ids.length, fence);
  };
  replace(["one","two"]);
  const local = get("head?reach=this_host").body;
  const before = get("chats?reach=my_hosts").body;
  expect(before.items).toHaveLength(2);
  replace(["one"]);
  expect(get("stream?reach=this_host", local.resume).raw).toContain("event: cursor");
  const prefix = get("stream?reach=my_hosts", before.resume);
  expect(prefix.raw).toContain("event: invalidate");
  expect(get("stream?reach=my_hosts", prefix.id).raw).toContain("event: origin_reset");
  expect(get("chats?reach=my_hosts").body.items).toMatchObject([{ conversationId: "one", authority: "observe" }]);
});

test.each(["work", "head?live=1", "head?live=auxiliary"])("%s refuses browser, forwarded, remote and restricted principals", (path) => {
  const { reads } = setup();
  const url = new URL("http://localhost/v1/coordination/" + path);
  for (const context of [{ transport: "remote" }, { transport: "loopback", scoped: {} },
    { transport: "loopback", guest: {} }, { transport: "loopback", peer: {} }, { transport: "loopback", principal: { kind: "turn" } }]) {
    let code = 0;
    reads.handle({ headers: {}, transportContext: context } as never,
      { writeHead(status: number) { code = status; }, end() {} } as never, url);
    expect(code).toBe(403);
  }
  for (const name of ["origin","x-openscout-forwarded-node-id"]) {
    let code = 0;
    reads.handle({ headers: { [name]: "other" }, transportContext: { transport: "loopback" } } as never,
      { writeHead(status: number) { code = status; }, end() {} } as never, url);
    expect(code).toBe(403);
  }
});

test("the chat summary view keeps the local boundary and refuses what it does not know", () => {
  const { get } = setup();
  expect(get("chats?view=summary&kind=direct&limit=1000").body).toMatchObject({ schema: "scout.chat-summary/v1", items: [] });
  for (const bad of ["kind=system", "limit=0", "limit=1001", "limit=1&limit=2", "readers=operator", "readers=[1]", "reach=my_hosts"]) {
    expect([bad, get("chats?view=summary&" + bad).status]).toEqual([bad, 400]);
  }
  // Without the view, `chats` answers as before, and it still knows no other.
  expect(get("chats").body.schema).toBe("scout.coordination/v1");
  expect(get("chats?view=other").status).toBe(400);
});

// History is mostly finished work. Reads must cost the same at 500 or 50,000 rows.
const ROWS = 5_000;
const OPEN = 25;
const RUNNING = 10;
const READY = 2;
const UNLINKED = 20;
const QUESTIONS = 5;

function seed({ writer, store }: ReturnType<typeof setup>, ROWS = 5_000) {
  const commands: SpineCommand[] = [];
  for (let i = 0; i < ROWS; i++) {
    commands.push({ op: "conversation.put", idem: "c" + i, record: { id: "c" + i, title: "Chat " + i, kind: "direct",
      visibility: "private", shareMode: "local", authorityNodeId: "local", createdAt: 10_000 + i * 10 } });
    commands.push({ op: "member.put", idem: "m" + i, record: { conversationId: "c" + i, actorId: "operator", readSeq: 0, lastReadAt: 0 } });
    const linked = i >= UNLINKED;
    commands.push({ op: "invocation.create", idem: "i" + i, record: { id: "i" + i, requesterId: "operator", requesterNodeId: "local",
      targetActorId: "worker", action: "execute", task: "ask " + i, createdAt: 20_000 + i * 10, conversationId: "c" + i,
      ...(linked ? { collaborationRecordId: "w" + i } : {}) } });
    const running = i >= ROWS - RUNNING;
    // Ready sits on finished work: it must still reach the operator from deep history.
    const ready = i >= ROWS - OPEN - READY && i < ROWS - OPEN;
    commands.push({ op: "flight.put", idem: "f" + i, record: { id: "f" + i, generation: 1, requesterId: "operator",
      targetActorId: "worker", invocationId: "i" + i, state: running ? "running" : "completed",
      startedAt: 20_000 + i * 10, updatedAt: 20_001 + i * 10, ...(running ? {} : { completedAt: 20_001 + i * 10 }),
      ...(ready ? { metadata: { ready: { state: "ready", at: 20_001 + i * 10, summary: "Review " + i, nodeId: "local" } } } : {}) } });
  }
  for (let i = 0; i < commands.length; i += 500) writer.commitBatch(commands.slice(i, i + 500));
  const records: CollaborationRecord[] = [];
  for (let i = 0; i < ROWS; i++) {
    const open = i >= ROWS - OPEN;
    records.push({ id: "w" + i, kind: "work_item", title: "Work " + i, createdById: "operator", acceptanceState: "none",
      nextMoveOwnerId: "worker", conversationId: "c" + i, createdAt: 10, updatedAt: 20_002 + i * 10,
      state: open ? (i % 2 ? "working" : "waiting") : i % 7 ? "done" : "cancelled" });
  }
  for (let i = 0; i < 100 + QUESTIONS; i++) {
    const open = i < QUESTIONS;
    records.push({ id: "q" + i, kind: "question", title: "Question " + i, createdById: "worker", acceptanceState: "none",
      nextMoveOwnerId: "operator", createdAt: 1, updatedAt: 30_000 + i, state: open ? "open" : "answered",
      metadata: { permissionRequest: { version: "v1", decisions: ["once", "deny"] } } } as CollaborationRecord);
  }
  (store.writerDb as unknown as { transaction(fn: () => void): () => void }).transaction(() => {
    for (const record of records) store.recordCollaborationRecord(record);
  })();
}

function timed<T>(fn: () => T): [number, T] {
  const start = performance.now();
  const value = fn();
  return [performance.now() - start, value];
}

test("every coordination read uses an index, never a table scan", () => {
  const { kernel, store } = setup();
  const spine = kernel.writer.db, aux = store.writerDb;
  const ids = ["a", "b", "c"], m = "?1,?2,?3";
  // A partial index holds only the rows its predicate admits: reading it whole is bounded by that predicate.
  // A json_each list is bounded by the ids the caller passes.
  const bounded = /USING (COVERING )?INDEX (idx_flight_ready|idx_invocation_unlinked|idx_peer_mirror_work_activity)\b|^SCAN (json_each|page|p) VIRTUAL TABLE\b|^SCAN \(subquery-\d+\)/;
  const plans: [string, unknown[], typeof spine][] = [
    [AUXILIARY_HEAD_SQL, [], aux],
    [SQL.spineChildren, ["a", 100, "b", 21], spine], [SQL.spinePending, ["pending", 100, "b", 21], spine],
    [SQL.spineOpen, ["open", 100, "b", 21], spine],
    [SQL.spineRecent.page, [100, 21], spine], [SQL.spineRecent.next, [5, "b", 21], spine],
    [SQL.spineEvents, ["a", 21], spine], [SQL.auxEvents, ["a", 21], aux],
    [WORK_ROWS_SQL, ['["a","b"]'], spine], [WORK_EDGES_BATCH_SQL, ['["a","b"]'], spine],
    [SPINE_WORK_COUNT, [], spine], [OPEN_WORK_REFERENCE, ["a"], spine],
    [SQL.conversations.page, [2 ** 53, 21], spine], [SQL.conversations.next, [5, "b", 21], spine],
    [SQL.conversationsById(m), ids, spine], [SQL.readSeqs(m), ["operator", ...ids], spine],
    [SQL.messages(m), ids, spine], [SQL.shows(m), ids, spine], [SQL.invocations(m), ids, spine],
    [SQL.invocationsByWork(m), ids, spine], [SQL.invocationsByMessage(m), ids, spine],
    [SQL.invocationsRecent.page, [2 ** 53, 21], spine], [SQL.invocationsRecent.next, [5, "b", 21], spine],
    [SQL.unlinkedCount, [], spine], [SQL.flightsByInvocation(m), ids, spine], [SQL.flightsActive, [], spine],
    [SQL.flightsReady, [], spine], [SQL.flightsRecent.page, [2 ** 53, 21], spine], [SQL.flightsRecent.next, [5, "b", 21], spine],
    [SQL.deliveries(m), ids, spine], [SQL.attempts(m), ids, aux], [SQL.records(m), ids, aux], [SQL.children(m), ids, aux],
    [SQL.openWork, [], aux], [SQL.pendingAcceptance, [], aux], [SQL.recentWork.page, [2 ** 53, 21], aux],
    [SQL.recentWork.next, [5, "b", 21], aux], [SQL.workCount, [], aux], [SQL.openQuestions, ["operator"], aux],
    [MIRROR_COORDINATION_SQL.conversation.page, [2 ** 53, 21], spine], [MIRROR_COORDINATION_SQL.conversation.ties, [5], spine],
    [MIRROR_COORDINATION_SQL.work.page, [2 ** 53, 21], spine], [MIRROR_COORDINATION_SQL.work.ties, [5], spine],
    [MIRROR_COORDINATION_SQL.byId, ["a", "work"], spine], [MIRROR_COORDINATION_SQL.workCounts, ['["peer"]'], spine],
    [SQL.spineChanges, [5, 21], spine], [SQL.auxChanges, [5, 21], aux], [SQL.auxFloor, [], aux], [SQL.recentAsks, [64], spine],
    [CHAT_SUMMARY_SQL.window, [5, 2 ** 53, "", 21], spine], [CHAT_SUMMARY_SQL.changes, [5, 21], spine],
    [CHAT_SUMMARY_SQL.messages, ['["a"]'], spine], [CHAT_SUMMARY_SQL.rooms, ['["a"]'], spine], [CHAT_SUMMARY_SQL.quiet, ["direct", 21], spine],
    [CHAT_SUMMARY_SQL.conversations, ['["a"]'], spine], [CHAT_SUMMARY_SQL.cursors, ['["a"]', '["operator"]'], spine],
    [CHAT_SUMMARY_SQL.bodies, ['["a"]'], spine], [CHAT_SUMMARY_SQL.actors, ['["a"]'], spine], [CHAT_SUMMARY_SQL.endpoints, ['["a"]', 21], spine],
    [AGENT_ROSTER_SQL.flightSizes, [2 ** 53, "", 501], spine], [AGENT_ROSTER_SQL.chats, ["", 500], spine],
    [AGENT_ROSTER_SQL.changes, [5, 21], spine], [AGENT_ROSTER_SQL.changedChats, ['["a"]'], spine],
    [AGENT_ROSTER_SQL.recency, ['["a"]'], spine],
    [AGENT_ROSTER_SQL.agents, ["", 21], spine], [AGENT_ROSTER_SQL.endpoints, ['["a"]', 21], spine],
    [AGENT_ROSTER_SQL.flights, ['["a"]', 5, ""], spine], [AGENT_ROSTER_SQL.named, ['["a"]'], spine],
    [AGENT_ROSTER_SQL.authored, ['["a"]', 5], spine], [AGENT_ROSTER_SQL.moved, ['["a"]', 5], spine],
    [SQL.flightAsks, ['["a","b"]'], spine], [SQL.deliveryAsks, ['["a","b"]'], spine],
  ];
  for (const [sql, params, db] of plans) {
    const plan = db.query<{ detail: string }>("EXPLAIN QUERY PLAN " + sql).all(...params as never[]).map(r => r.detail);
    const scans = plan.filter(detail => /\bSCAN\b/.test(detail) && !bounded.test(detail));
    expect({ sql, scans }).toEqual({ sql, scans: [] });
    expect(plan.some(detail => /\bSEARCH\b|USING (COVERING )?INDEX/.test(detail))).toBe(true);
  }
});

test("reads stay constant-time at 5,000 rows: head, cold and warm pages, and deep pagination", () => {
  const ctx = setup();
  seed(ctx);
  const { get } = ctx;
  const paths = ["inbox?limit=20", "chats?limit=20", "work?lens=list&limit=20", "work?lens=map&limit=20", "work?lens=flights&limit=20"];
  const [head] = timed(() => get("head"));
  expect(head).toBeLessThan(10);
  const cold: Record<string, number> = {}, warm: Record<string, number> = {};
  for (const path of paths) {
    const [ms, result] = timed(() => get(path));
    expect(result.status).toBe(200);
    cold[path] = ms;
    expect(ms).toBeLessThan(100);
  }
  for (const path of paths) {
    const [ms, result] = timed(() => get(path));
    expect(result.status).toBe(200);
    warm[path] = ms;
    expect(ms).toBeLessThan(5);
  }
  console.log(JSON.stringify({ rows: ROWS, headMs: +head.toFixed(2),
    coldMs: Object.fromEntries(Object.entries(cold).map(([k, v]) => [k, +v.toFixed(2)])),
    warmMs: Object.fromEntries(Object.entries(warm).map(([k, v]) => [k, +v.toFixed(2)])) }));

  const inbox = get("inbox?limit=20").body;
  expect(inbox.total).toBe(QUESTIONS + READY);
  expect(inbox.items.filter((d: { kind: string }) => d.kind === "ready")).toHaveLength(READY);
  const list = get("work?lens=list&limit=20").body;
  let working = 0;
  for (let i = ROWS - OPEN; i < ROWS; i++) working += i % 2;
  expect(list.counts).toEqual({ yours: READY, working, blocked: OPEN - working, done: ROWS - OPEN - READY + UNLINKED });
  expect(get("work?lens=flights&limit=20").body.counts).toEqual(list.counts);
  expect(list.items[0]).toMatchObject({ workId: "w" + (ROWS - 1), state: "working" });

  // `before` walks the whole history in order, with no row twice.
  for (const [path, total] of [["chats", ROWS], ["work?lens=flights", ROWS], ["work?lens=list", ROWS + UNLINKED]] as const) {
    const seen = new Set<string>();
    let last = Infinity, page = get(path + (path.includes("?") ? "&" : "?") + "limit=100").body;
    for (;;) {
      for (const row of page.items) {
        expect(row.updatedAt).toBeLessThanOrEqual(last);
        last = row.updatedAt;
        seen.add(row.ref);
      }
      if (!page.next) break;
      page = get(path + (path.includes("?") ? "&" : "?") + "limit=100&before=" + page.next).body;
    }
    expect(seen.size).toBe(total);
  }
}, 60_000);

test("a cold read reads the same rows at 500 and at 5,000 rows of history", () => {
  const read = (rows: number) => {
    const ctx = setup();
    seed(ctx, rows);
    const input = { reader: ctx.kernel.reader, mirror: ctx.mirror, db: ctx.store.writerDb,
      peers: () => new Set(["peer"]), approvals: () => [], operator: "operator" };
    const live = new LiveSet(input);
    live.refresh(ctx.get("head").body.head, 1000);
    const surfaces = {
      inbox: inboxSurface(input, 1000, {}, live), chats: chatSurface(input, 1000, {}, 21),
      list: workSurface(input, 1000, { lens: "list" }, 21, live), map: workSurface(input, 1000, { lens: "map" }, 21, live),
      flights: workSurface(input, 1000, { lens: "flights" }, 21, live),
    };
    return Object.fromEntries(Object.entries(surfaces).map(([name, s]) => [name, s.lazy.ensure(21).model.src.rows]));
  };
  const small = read(500), large = read(ROWS);
  console.log(JSON.stringify({ rowsRead: { 500: small, [ROWS]: large } }));
  expect(large).toEqual(small);
}, 60_000);

test("the unlinked-ask count follows every insert, link, unlink and delete without counting the index", () => {
  const { kernel } = setup();
  const db = kernel.writer.db;
  const count = () => db.query<{ n: number }>(SQL.unlinkedCount).get()!.n;
  const exact = () => db.query<{ n: number }>("SELECT COUNT(*) AS n FROM invocation WHERE work_id IS NULL").get()!.n;
  const put = db.query(`INSERT INTO invocation (id, requester_id, requester_node_id, target_actor_id, action, created_at, rev, data_json)
    VALUES (?1, 'operator', 'local', 'agent', 'consult', 1, 1, ?2)
    ON CONFLICT(id) DO UPDATE SET data_json = excluded.data_json, rev = invocation.rev + 1`);
  const before = count();
  expect(before).toBe(exact());
  put.run("ask-1", JSON.stringify({ id: "ask-1" }));
  put.run("ask-2", JSON.stringify({ id: "ask-2", collaborationRecordId: "w1" }));
  expect(count()).toBe(before + 1);
  put.run("ask-1", JSON.stringify({ id: "ask-1", metadata: { workId: "w2" } }));
  expect(count()).toBe(before);
  put.run("ask-2", JSON.stringify({ id: "ask-2", collaborationRecordId: " " }));
  expect(count()).toBe(before + 1);
  db.query("DELETE FROM invocation WHERE id = 'ask-2'").run();
  expect([count(), exact()]).toEqual([before, before]);
  const plan = db.query<{ detail: string }>("EXPLAIN QUERY PLAN " + SQL.unlinkedCount).all().map(r => r.detail);
  expect(plan.join(" | ")).not.toContain("idx_invocation_unlinked");
});

test("agent roster pages join into every agent once, at whatever size", () => {
  const { kernel, get } = setup();
  let serial = 0;
  const put = (op: string, record: Record<string, unknown>) =>
    kernel.writer.commit({ op, idem: "roster" + serial++, record } as unknown as SpineCommand);
  expect(get("agents").body).toEqual({ schema: "scout.agent-roster/v1", nodeId: "local", items: [], next: null });
  put("actor.put", { id: "person", kind: "person", displayName: "Person" });
  for (const id of ["a", "b", "c", "d", "e"]) {
    put("actor.put", { id, kind: "agent", displayName: id.toUpperCase(), wakePolicy: "manual", metadata: { secret: "not-public", retiredFromFleet: id === "e" } });
    for (const n of [1, 2]) put("endpoint.put", { id: `${id}-${n}`, actorId: id, agentId: id, nodeId: "local", transport: "codex_app_server",
      state: "idle", harness: "codex", metadata: { lastSeenAt: n, externalSessionId: "thread", secret: "not-public" } });
  }
  const whole = get("agents");
  expect(whole.raw).not.toContain("not-public");
  expect(whole.body.next).toBeNull();
  expect(whole.body.items.map((item: { agent: { id: string } }) => item.agent.id)).toEqual(["a", "b", "c", "d", "e"]);
  expect(whole.body.items[4]).toEqual({
    agent: { id: "e", displayName: "E", selector: null, defaultSelector: null, wakePolicy: "manual", metadata: { retiredFromFleet: true } },
    endpoints: [1, 2].map(n => ({ id: "e-" + n, agentId: "e", state: "idle", harness: "codex", transport: "codex_app_server", sessionId: null,
      projectRoot: null, cwd: null, metadata: { lastSeenAt: n, externalSessionId: "thread" } })),
    working: false, lastFlightAt: null, lastMessageAt: null, conversationId: null,
  });

  const paged = [];
  let path = "agents?limit=2", pages = 0;
  for (;; pages++) {
    const { body } = get(path);
    paged.push(...body.items);
    if (!body.next) break;
    path = "agents?limit=2&after=" + body.next;
  }
  expect({ pages, paged }).toEqual({ pages: 2, paged: whole.body.items });

  // A page that would read too many registrations ends early instead of leaving some out.
  const items = [];
  let cursor: string | undefined;
  do {
    const page = readAgentRoster(kernel.reader, { now: 1_000, limit: 100, cursor, maxRelated: 5 });
    expect(page.items.length).toBeLessThanOrEqual(2);
    items.push(...page.items);
    cursor = page.next ?? undefined;
  } while (cursor);
  expect(items).toEqual(whole.body.items);
  expect(() => readAgentRoster(kernel.reader, { now: 1_000, limit: 100, maxRelated: 1 })).toThrow(AgentRosterTooLarge);
});

test("the agent roster refuses what it cannot answer", () => {
  const { kernel, get } = setup();
  for (const query of ["limit=0", "limit=201", "limit=1&limit=2", "query=a", "after=!", "after=" + Buffer.from("[1,2,3]").toString("base64url")]) {
    expect({ query, status: get("agents?" + query).status }).toEqual({ query, status: 400 });
  }
  kernel.close();
  expect(get("agents").status).toBe(503);
});
