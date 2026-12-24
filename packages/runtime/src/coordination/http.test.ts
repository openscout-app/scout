import { afterEach, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { WorkItemRecord } from "@openscout/protocol";
import { SQLiteControlPlaneStore } from "../sqlite-store.js";
import { openSpineKernel } from "../spine/index.js";
import { SpinePeerMirror } from "../spine/peer-mirror.js";
import { CoordinationReads } from "./http.js";

const cleanups: (() => void)[] = [];
afterEach(() => { for (const fn of cleanups.splice(0)) fn(); });

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "coordination-"));
  const store = new SQLiteControlPlaneStore(join(dir, "aux.sqlite"), { auxOnly: true });
  const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "local" });
  cleanups.push(() => { kernel.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });
  const mirror = new SpinePeerMirror(kernel.writer);
  let now = 1000;
  const reads = new CoordinationReads({ reader: kernel.reader, mirror, store, db: store.writerDb,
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
  return { get, work, store, mirror, reads, writer: kernel.writer, advance: (ms: number) => { now += ms; } };
}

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
  work("parent", { title: "changed" });
  const next = "work?lens=map&before=" + first.next;
  expect(get(next).body).toMatchObject({ resume: first.resume, items: [{ item: { title: "parent" } }] });
  expect(get(next, undefined, false).status).toBe(409);
  expect(get(next + "&source=scout").status).toBe(409);
  expect(get("work?scope=everything").status).toBe(400);
  expect(get("work?limit=1&limit=2").status).toBe(400);
  advance(60_000);
  expect(get(next).status).toBe(410);
  expect(get("work").body.items[0].title).toBe("changed");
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

test("the projection refuses browser, forwarded, remote and restricted principals", () => {
  const { reads } = setup();
  const url = new URL("http://localhost/v1/coordination/work");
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
