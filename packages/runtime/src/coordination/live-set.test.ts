/**
 * The live set is a cache of what the stores say. After any run of writes, a
 * process that followed them must answer exactly as one that just started.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CollaborationRecord, WorkItemRecord } from "@openscout/protocol";

import { SQLiteControlPlaneStore } from "../sqlite-store.js";
import { openSpineKernel } from "../spine/index.js";
import { SpinePeerMirror } from "../spine/peer-mirror.js";
import type { SpineCommand } from "../spine/types.js";
import { WorkCommitError } from "../spine/work-codec.js";
import { applyWorkMigrationPreflight, executeWorkCommit } from "../spine/work-commit.js";
import { CoordinationReads } from "./http.js";

const cleanups: (() => void)[] = [];
afterAll(() => { for (const fn of cleanups.splice(0)) fn(); });

const ITEM = "a".repeat(64);
const show = (n: number) => `0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f${n}`;

function open(phase: "aux" | "spine") {
  const dir = mkdtempSync(join(tmpdir(), "live-set-"));
  const store = new SQLiteControlPlaneStore(join(dir, "aux.sqlite"), { auxOnly: true });
  const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "local" });
  cleanups.push(() => { kernel.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const { writer, reader } = kernel;
  const mirror = new SpinePeerMirror(writer);
  let now = 1_000_000, serial = 0;
  const peers = new Set(["peer"]);
  const input = { reader, mirror, db: store.writerDb, peers: () => peers, approvals: () => [], operator: "operator" };
  if (phase === "spine") {
    applyWorkMigrationPreflight(writer.db);
    writer.db.exec("UPDATE work_migration SET phase='spine_authoritative' WHERE singleton=1");
  }
  const put = (op: string, record: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    writer.commit({ op, idem: "op" + ++serial, record, ...extra } as SpineCommand);
  const record = (value: CollaborationRecord) => {
    if (value.kind === "question" || phase === "aux") return store.recordCollaborationRecord(value);
    const rev = writer.db.query<{ rev: number }>("SELECT rev FROM work WHERE id = ?1").get(value.id)?.rev ?? 0;
    try {
      executeWorkCommit(writer.db, { requesterId: "operator", idem: "work" + ++serial, intent: "write",
        allowPhase: ["spine_authoritative"], changes: [{ record: value, expectedRev: rev }] });
    } catch (error) {
      // Spine refuses a graph that aux would store, such as a parent loop. That write did not happen.
      if (!(error instanceof WorkCommitError)) throw error;
    }
  };
  const work = (id: string, extra: Partial<WorkItemRecord> = {}) => record({ id, kind: "work_item", title: id, createdById: "operator",
    requestedById: "operator", nextMoveOwnerId: "worker", acceptanceState: "none", state: "working", createdAt: 10, updatedAt: ++now, ...extra });
  const ask = (id: string, extra: Record<string, unknown> = {}) => put("invocation.create", { id, requesterId: "operator",
    requesterNodeId: "local", targetActorId: "worker", action: "execute", task: "Task " + id, createdAt: ++now, ...extra }, { allowExistingId: true });
  const flight = (id: string, invocationId: string, state: string, extra: Record<string, unknown> = {}) => put("flight.put", { id, generation: 1,
    requesterId: "operator", targetActorId: "worker", invocationId, state, startedAt: now, updatedAt: ++now,
    ...(["completed", "failed", "cancelled"].includes(state) ? { completedAt: now } : {}), ...extra });
  // The peer shares work live, after an empty first snapshot.
  const remote = { storeId: "remote", storeEpoch: 1 };
  const enrollmentToken = mirror.enrollmentToken("peer");
  const fence = { enrollmentToken, syncGen: mirror.beginSnapshot("peer", remote, { enrollmentToken, previous: null })! };
  mirror.finishSnapshot("peer", remote, 0, fence);
  let shared = 0;
  const share = (id: string, status?: string) => {
    const seq = ++shared;
    mirror.applyEntries("peer", remote, [{ id, seq, rev: seq, ts: ++now, coll: "work", ...(status
      ? { op: "put", record: { id, authorityNodeId: "peer", shareMode: "shared", title: id, status, updatedAt: now } } : { op: "del" }) }] as never,
    { ...fence, cursorSeq: seq });
  };
  const start = () => new CoordinationReads(input, () => now);
  return { store, writer, mirror, peers, put, record, work, ask, flight, share, start, tick: (ms = 1) => now += ms, now: () => now };
}
type Context = ReturnType<typeof open>;

const PATHS = ["inbox?limit=100", "work?limit=100", "work?lens=map&limit=100", "work?lens=map&limit=3", "work?lens=flights&limit=100",
  "work?lens=map&limit=5&conversationId=c1", "work?limit=5&missionId=m1", "inbox?missionId=m1", "work?reach=outside", "work?reach=my_hosts"];

/** Everything a reader sees except what names the reading process. */
function answer(reads: Pick<CoordinationReads, "handle">, path: string) {
  let status = 0, raw = "";
  const response = Object.assign(new EventEmitter(), { writeHead(code: number) { status = code; }, end(chunk?: string) { raw += chunk ?? ""; } });
  reads.handle({ transportContext: { transport: "loopback", operator: true }, headers: {} } as never, response as never,
    new URL("/v1/coordination/" + path, "http://localhost"));
  const { items, counts, total, partial, sources, error } = JSON.parse(raw);
  // An unchanged head keeps its page, so only the time of that read may differ.
  for (const source of sources ?? []) delete source.observedAt;
  return { path, status, items, counts, total, partial, sources, error };
}
const answers = (reads: Pick<CoordinationReads, "handle">) => PATHS.map(path => answer(reads, path));

/** A repeatable stream of choices. */
function choices(seed: number) {
  let state = seed;
  const next = (n: number) => { state = (Math.imul(state, 1103515245) + 12345) >>> 0; return (state >>> 8) % n; };
  const pick = <T>(values: readonly T[]) => values[next(values.length)]!;
  const some = <T>(values: readonly T[]) => values.filter(() => next(4) === 0);
  return { next, pick, some, maybe: () => next(3) === 0 };
}

/** One write of any kind the live set reads, over few enough ids that they collide. */
function write(ctx: Context, { next, pick, some, maybe }: ReturnType<typeof choices>) {
  const items = Array.from({ length: 12 }, (_, i) => "w" + i), asks = Array.from({ length: 16 }, (_, i) => "a" + i);
  const messages = ["m0", "m1", "m2"], questions = ["q0", "q1", "q2", "q3"];
  const mission = () => maybe() ? { missionId: pick(["m1", "m2"]) } : {};
  const subject = () => maybe() ? { subject: { kind: "show", itemId: ITEM, showId: show(next(3)) } } : {};
  switch (next(13)) {
    case 0: case 1: case 2: {
      const id = pick(items);
      return ctx.work(id, { state: pick(["open", "working", "waiting", "review", "done", "done", "cancelled"] as const),
        acceptanceState: pick(["none", "none", "pending", "accepted"] as const), nextMoveOwnerId: pick(["operator", "worker", undefined]),
        ...(maybe() ? { parentId: pick([...items, "gone"]) } : {}), ...(maybe() ? { conversationId: pick(["c1", "c2"]) } : {}),
        metadata: { ...mission(), ...subject(), ...(maybe() ? { lastInvocationId: pick(asks) } : {}),
          ...(next(2) ? { workSwarmNode: { rootWorkId: pick(["w0", "w1"]), needs: some(items), feedsBackTo: maybe() ? [pick(items)] : [] } } : {}),
          ...(id === "w0" && next(2) ? { workSwarm: { version: 1, taskWorkIds: some(items) } } : {}) } });
    }
    case 3: case 4: return ctx.ask(pick(asks), { ...(next(3) ? { collaborationRecordId: pick([...items, "gone"]) } : {}),
      ...(maybe() ? { messageId: pick(messages) } : {}), ...(maybe() ? { conversationId: pick(["c1", "c2"]) } : {}),
      metadata: { ...mission(), ...subject(), ...(next(6) ? {} : { a2aEdgeTaskId: "edge" }) } });
    case 5: case 6: case 7: {
      const i = next(20), state = pick(["queued", "running", "waiting", "completed", "completed", "failed", "cancelled"]);
      return ctx.flight("f" + i, "a" + i % 16, state, { generation: 1 + next(3), metadata: {
        ...(state === "completed" && next(3) ? { ready: { state: pick(["ready", "ready", "done"]), at: ctx.now(), summary: "Look", nodeId: pick(["local", "local", "peer"]),
          ...(maybe() ? { heldAt: ctx.now() } : {}) } } : {}),
        ...(maybe() ? { operatorOutcome: "proceeded_with_default" } : {}) } });
    }
    case 8: return ctx.put("delivery.put", { id: "d" + next(6), invocationId: pick(asks), targetId: "worker", transport: "local_socket",
      status: "completed", ...(next(2) ? { metadata: { peerSubmission: { status: "unknown" } } } : {}) });
    case 9: return ctx.record({ id: pick(questions), kind: "question", title: "Question", createdById: "worker", acceptanceState: "none",
      nextMoveOwnerId: pick(["operator", "operator", "worker"]), createdAt: 10, updatedAt: ctx.tick(), state: pick(["open", "open", "answered"]),
      metadata: { ...mission(), ...(next(2) ? { operatorNeedMessageId: pick(messages) } : { permissionRequest: { version: "v1",
        decisions: ["once", "deny"], ...(maybe() ? { expiresAt: ctx.now() + 20 } : {}) } }) } } as CollaborationRecord);
    case 10: {
      const id = pick([...messages, show(0), show(1), show(2)]);
      if (id.length > 2) return ctx.put("show.put", { id, conversationId: "c1", actorId: "worker", title: "Show", kind: "page", createdAt: 10, updatedAt: ctx.tick() });
      if (ctx.writer.db.query("SELECT 1 FROM message WHERE id = ?1").get(id)) return;
      return ctx.put("message.post", { id, conversationId: "c1", actorId: "worker", originNodeId: "local", class: "agent", body: "Need",
        visibility: "private", policy: "durable", createdAt: ctx.tick(), metadata: { operatorSignal: { kind: "need", blocking: next(4) > 0 } } });
    }
    case 11: return ctx.share("p" + next(4), pick(["working", "waiting", "done", "cancelled", "review", undefined]));
    default: return void ctx.tick(15);
  }
}

function seeded(phase: "aux" | "spine") {
  const ctx = open(phase);
  for (const id of ["c1", "c2"]) ctx.put("conversation.put", { id, title: id, kind: "direct", visibility: "private", shareMode: "local", authorityNodeId: "local" });
  // Enough plain asks that the newest 64 turn over as more arrive.
  for (let i = 0; i < 70; i++) ctx.ask("old" + i);
  return ctx;
}

describe.each(["aux", "spine"] as const)("with work in %s", (phase) => {
  test.each((process.env.LIVE_SET_SEEDS ?? "1,2").split(",").map(Number))("following random writes answers like a fresh start (seed %i)", (seed) => {
    const ctx = seeded(phase), choose = choices(seed);
    const followed = ctx.start();
    answers(followed);
    for (let step = 0; step < 80; step++) {
      for (let burst = 1 + choose.next(3); burst > 0; burst--) write(ctx, choose);
      if (choose.next(8) === 0) for (let i = 0; i < 9; i++) ctx.ask(`new${step}-${i}`);
      const kept = answers(followed), fresh = answers(ctx.start());
      if (JSON.stringify(kept) !== JSON.stringify(fresh)) expect({ seed, step, answers: kept }).toEqual({ seed, step, answers: fresh });
    }
    // The mirrored counts are kept by triggers. They must match the rows.
    expect(ctx.writer.db.query("SELECT work_group, n FROM peer_mirror_work_count WHERE n <> 0 ORDER BY 1").all()).toEqual(
      ctx.writer.db.query(`SELECT CASE json_extract(data_json,'$.status') WHEN 'done' THEN 'done' WHEN 'cancelled' THEN 'done'
        WHEN 'waiting' THEN 'blocked' ELSE 'working' END AS work_group, COUNT(*) AS n
        FROM peer_mirror WHERE coll = 'work' AND deleted = 0 GROUP BY 1 ORDER BY 1`).all());
  }, 30_000);

  test("a change reaches the items that only read the changed record", () => {
    const ctx = seeded(phase);
    const followed = ctx.start();
    const group = (id: string) => answer(followed, "work?limit=100").items.find((item: { workId?: string }) => item.workId === id).group;
    const member = (id: string, needs: string[], extra: Partial<WorkItemRecord> = {}) =>
      ctx.work(id, { parentId: "root", metadata: { workSwarmNode: { rootWorkId: "root", needs, feedsBackTo: [] } }, ...extra });
    ctx.work("root");
    // a needs b, b needs c, c needs a: the loop lets a start.
    member("c", []); member("b", ["c"]); member("a", ["b"]); member("c", ["a"]);
    const blocked = () => answer(followed, "work?limit=100").counts.blocked;
    expect([group("a"), blocked()]).toEqual(["working", 2]);
    // c leaves the loop. Only b names c, yet a now waits for b.
    member("c", []);
    expect([group("a"), blocked()]).toEqual(["blocked", 2]);
    // b is done, so a waits for nothing.
    member("b", ["c"], { state: "done" });
    expect([group("a"), blocked()]).toEqual(["working", 0]);

    // A result names a show before that show arrives.
    ctx.ask("shown", { metadata: { subject: { kind: "show", itemId: ITEM, showId: show(1) } } });
    ctx.flight("run", "shown", "completed", { metadata: { ready: { state: "ready", at: ctx.now(), summary: "Look", nodeId: "local" } } });
    expect(answer(followed, "inbox").items).toMatchObject([{ kind: "ready", showRefs: [] }]);
    ctx.put("show.put", { id: show(1), conversationId: "c1", actorId: "worker", title: "Show", kind: "page", createdAt: 10, updatedAt: ctx.tick() });
    expect(answer(followed, "inbox").items[0].showRefs).toHaveLength(1);
    expect(answers(followed)).toEqual(answers(ctx.start()));
  });

  test("changes the journals no longer name load the set again", () => {
    const ctx = seeded(phase);
    ctx.work("w1");
    ctx.ask("a1", { collaborationRecordId: "w1" });
    ctx.flight("f1", "a1", "running");
    const followed = ctx.start();
    const settled = () => expect(answers(followed)).toEqual(answers(ctx.start()));
    settled();
    // The Spine log is compacted past the last read: only the newest change is still named.
    ctx.flight("f1", "a1", "waiting");
    ctx.ask("a2");
    ctx.writer.compactLog(ctx.writer.db.query<{ seq: number }>("SELECT MAX(seq) AS seq FROM log").get()!.seq);
    settled();
    // The aux journal is trimmed past it.
    for (const id of ["q1", "q2"]) ctx.record({ id, kind: "question", title: "Question", createdById: "worker", acceptanceState: "none",
      nextMoveOwnerId: "operator", createdAt: 10, updatedAt: ctx.tick(), state: "open" } as CollaborationRecord);
    ctx.store.writerDb.exec("DELETE FROM coord_change WHERE aux_seq < (SELECT MAX(aux_seq) FROM coord_change)");
    settled();
    // One read finds more changes than are worth following.
    ctx.flight("f1", "a1", "completed");
    for (let batch = 0; batch < 5; batch++) ctx.writer.commitBatch(Array.from({ length: 500 }, (_, i) => ({ op: "message.post", idem: `burst${batch}-${i}`,
      record: { id: `burst${batch}-${i}`, conversationId: "c1", actorId: "worker", originNodeId: "local", class: "agent", body: "Text",
        visibility: "private", policy: "durable", createdAt: ctx.tick() } })) as SpineCommand[]);
    settled();
    // The peer is no longer trusted, so its work is no longer counted.
    ctx.share("p1", "working");
    settled();
    ctx.peers.clear();
    settled();
  }, 60_000);
});
