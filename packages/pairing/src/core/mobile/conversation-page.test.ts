/** The Comms list against a real Spine store, served over the wire the bridge uses. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveOperatorName } from "@openscout/runtime/config";

import { CoordinationReads } from "../../../../runtime/src/coordination/http.ts";
import { createSpineHttpHandler } from "../../../../runtime/src/spine/http.ts";
import { openSpineKernel } from "../../../../runtime/src/spine/index.ts";
import { SpinePeerMirror } from "../../../../runtime/src/spine/peer-mirror.ts";
import type { SpineCommand } from "../../../../runtime/src/spine/types.ts";
import { SQLiteControlPlaneStore } from "../../../../runtime/src/sqlite-store.ts";
import { invalidateScoutBrokerContextCache } from "../broker/service.ts";
import { getScoutMobileConversations } from "./service.ts";

const HOUR = 3_600_000;
const NOTICE = { source: "broker-channel-attention", brokerGenerated: true, attentionKind: "channel_pointer" };
const UPDATE = { vercelBoardPlanId: "plan", vercelBoardEvents: [{ kind: "completed", title: "Review" }] };
const environment = ["OPENSCOUT_BROKER_URL", "OPENSCOUT_BROKER_INTERNAL_URL", "OPENSCOUT_BROKER_SOCKET_PATH"] as const;
const saved = environment.map((key) => process.env[key]);

function open() {
  const dir = mkdtempSync(join(tmpdir(), "scout-mobile-conversations-"));
  const store = new SQLiteControlPlaneStore(join(dir, "aux.sqlite"), { auxOnly: true });
  const kernel = openSpineKernel({ dbPath: join(dir, "spine.sqlite"), nodeId: "local" });
  const reads = new CoordinationReads({ reader: kernel.reader, mirror: new SpinePeerMirror(kernel.writer),
    db: store.writerDb, peers: () => new Set(), approvals: () => [], operator: "operator" });
  const spine = createSpineHttpHandler({ reader: kernel.reader, writer: kernel.writer });
  const requests: string[] = [];
  const state = { summaries: true, failure: 0 };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    const url = new URL(request.url);
    requests.push(url.pathname);
    if (state.failure) return new Response("unavailable", { status: state.failure });
    if (!url.pathname.startsWith("/v1/coordination/")) return spine(request);
    // What a runtime without this view answers.
    if (!state.summaries) return Response.json({ error: "invalid_filter" }, { status: 400 });
    let status = 0, body = "";
    reads.handle({ headers: {}, transportContext: { transport: "loopback", operator: true } } as never,
      { writeHead(code: number) { status = code; }, end(text: string) { body = text; } } as never, url);
    return new Response(body, { status });
  } });
  process.env.OPENSCOUT_BROKER_URL = process.env.OPENSCOUT_BROKER_INTERNAL_URL = server.url.origin;
  // The configured socket wins over the URL, so name one that does not exist.
  process.env.OPENSCOUT_BROKER_SOCKET_PATH = join(dir, "absent.sock");

  let serial = 0;
  const commit = (op: string, record: Record<string, unknown>) =>
    kernel.writer.commit({ op, idem: `c${serial++}`, record, ...(op === "message.post" ? { allowExistingId: true } : {}) } as unknown as SpineCommand);
  const forget = () => invalidateScoutBrokerContextCache(server.url.origin);
  return {
    requests, state,
    actor: (id: string, extra = {}) => commit("actor.put", { id, kind: "agent", displayName: id.toUpperCase(), ...extra }),
    endpoint: (id: string, actorId: string, extra = {}) => commit("endpoint.put",
      { id, actorId, agentId: actorId, nodeId: "local", transport: "codex_app_server", state: "idle", harness: "codex", ...extra }),
    chat: (id: string, kind: string, participantIds: string[], extra = {}) => commit("conversation.put",
      { id, kind, title: `Title ${id}`, visibility: "private", shareMode: "local", authorityNodeId: "local", participantIds, ...extra }),
    read: (conversationId: string, actorId: string, extra = {}) => commit("member.put", { conversationId, actorId, ...extra }),
    say: (id: string, conversationId: string, actorId: string, createdAt: number, extra = {}) => commit("message.post",
      { id, conversationId, actorId, originNodeId: "local", class: "agent", body: `Body ${id}`, visibility: "private", policy: "durable", createdAt, ...extra }),
    /** The list as an older runtime makes the bridge build it: from every record. */
    async fromWholeRegistry(filters?: Parameters<typeof getScoutMobileConversations>[0]) {
      forget();
      state.summaries = false;
      try { return await getScoutMobileConversations(filters); } finally { state.summaries = true; }
    },
    close() {
      forget();
      server.stop(true);
      kernel.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

let host: ReturnType<typeof open>;
beforeEach(() => { host = open(); });
afterEach(() => {
  host.close();
  environment.forEach((key, i) => { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; });
});

/** Every rule of the list at least once: rooms, titles, labels, windows, cursors and coordination traffic. */
function seed(now: number) {
  const me = resolveOperatorName().trim();
  host.actor("ann");
  host.actor("bob", { metadata: { retiredFromFleet: true } });
  host.actor("cat", { kind: "person", displayName: "Cat" });
  host.endpoint("ann-old", "ann", { state: "offline", cwd: "/work/old-place" });
  host.endpoint("ann-live", "ann", { state: "active", projectRoot: "/work/blue-whale" });
  host.endpoint("ann-stale", "ann", { state: "active", preferred: true, cwd: "/work/nowhere", metadata: { staleLocalRegistration: true } });
  host.endpoint("bob-live", "bob", { state: "active", cwd: "/work/retired" });

  host.chat("quiet", "channel", ["operator", "ann"], { topic: "Nothing today" });
  host.say("quiet-1", "quiet", "ann", now - 30 * HOUR);
  host.chat("room", "channel", ["operator", "ann", "cat", "ghost"], { topic: "Launch" });
  host.read("room", "operator", { lastReadAt: now - 5 * HOUR, readSeq: 1 });
  host.say("room-1", "room", "ann", now - 6 * HOUR);
  host.say("room-2", "room", "cat", now - 4 * HOUR);
  host.say("room-3", "room", me, now - 3 * HOUR);
  host.say("room-4", "room", "ann", now - 2 * HOUR, { body: `  first\n\n line ${"long ".repeat(60)}` });
  host.say("room-5", "room", "ann", now - HOUR, { metadata: NOTICE });
  host.chat("dm", "direct", ["operator", "ann"]);
  host.read("dm", "operator", { lastReadAt: 0, readSeq: 0 });
  host.read("dm", "ann", { lastReadAt: now, readSeq: 9 });
  host.say("dm-1", "dm", "ann", now - 90 * 60_000);
  // Late arrival: the newest message is the newest by time, not by arrival.
  host.say("dm-2", "dm", "ann", now - 100 * 60_000);
  host.chat("dm-retired", "direct", ["bob", me]);
  host.say("dm-retired-1", "dm-retired", "operator", now - 7 * HOUR);
  host.chat("dm-notices", "direct", ["operator", "cat"]);
  host.say("dm-notices-1", "dm-notices", "cat", now - 1_000, { metadata: NOTICE });
  host.chat("board", "channel", ["operator", "ann"], { metadata: { source: "vercel-board" } });
  host.say("board-1", "board", "ann", now - 8 * HOUR);
  host.say("board-2", "board", "ann", now - 2_000, { metadata: UPDATE });
  // The same record outside a board's room is a chat message.
  host.chat("group", "group_direct", ["operator", "ann", "bob"]);
  host.read("group", "operator", { lastReadAt: 0, readSeq: 0 });
  host.say("group-1", "group", "bob", now - 3_000, { metadata: UPDATE });
  host.chat("thread", "thread", ["ann"]);
  host.say("thread-1", "thread", "ghost", now - 4_000);
  host.chat("never", "direct", ["operator", "cat"]);
  host.chat("system", "system", ["operator"]);
  host.say("system-1", "system", "ann", now - 500);
}

test("one bounded read gives the rows the whole registry gave", async () => {
  const now = Date.now();
  seed(now);
  host.requests.length = 0;
  const rows = await getScoutMobileConversations();
  expect(host.requests).toEqual(["/v1/coordination/chats"]);

  expect(rows.map((row) => row.id)).toEqual(["group", "thread", "dm", "room", "dm-retired", "board", "quiet", "never"]);
  const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
  expect(byId.room).toEqual({ id: "room", kind: "channel", title: "Title room", participants: ["ANN", "Cat", "ghost"], topic: "Launch",
    lastMessagePreview: `first line ${"long ".repeat(60)}`.slice(0, 140), lastMessageAuthor: "ANN", lastMessageAt: now - 2 * HOUR,
    messageCount: 4, unreadCount: 2 });
  expect(byId.dm).toMatchObject({ kind: "direct", title: "Blue Whale", lastMessagePreview: "Body dm-1", messageCount: 2, unreadCount: 2 });
  expect(byId["dm-retired"]).toMatchObject({ title: "BOB", lastMessageAuthor: "You", unreadCount: 0 });
  expect(byId.group).toMatchObject({ kind: "group", lastMessagePreview: "Body group-1", unreadCount: 1 });
  expect(byId.board).toMatchObject({ lastMessagePreview: "Body board-1", messageCount: 1 });
  expect(byId.quiet).toMatchObject({ topic: "Nothing today", lastMessagePreview: null, lastMessageAt: null, messageCount: 0 });

  for (const filters of [undefined, { limit: 3 }, { limit: 7 }, { kind: "channel", limit: 2 }, { kind: "direct" }, { kind: "group" },
    { kind: "thread" }, { kind: "system" }, { kind: "other" }]) {
    expect({ filters, rows: await getScoutMobileConversations(filters) }).toEqual({ filters, rows: await host.fromWholeRegistry(filters) });
  }

  // A long body is stored apart from its record. It still has a preview.
  host.say("thread-2", "thread", "ann", now, { body: "long ".repeat(20_000) });
  expect((await getScoutMobileConversations({ limit: 1 }))[0]).toMatchObject({ id: "thread", lastMessagePreview: "long ".repeat(28) });
});

test("later reads follow new, edited and hidden messages, room changes and the read cursor", async () => {
  const now = Date.now();
  seed(now);
  const agree = async () => {
    const rows = await getScoutMobileConversations();
    expect(rows).toEqual(await host.fromWholeRegistry());
    return Object.fromEntries(rows.map((row, at) => [row.id, { ...row, at }]));
  };
  await agree();
  host.say("dm-notices-2", "dm-notices", "cat", now, { metadata: undefined });
  host.say("room-4", "room", "ann", now - 2 * HOUR, { body: "Edited" });
  let rows = await agree();
  expect(rows["dm-notices"]).toMatchObject({ at: 0, messageCount: 1 });
  expect(rows.room).toMatchObject({ lastMessagePreview: "Edited", messageCount: 4 });

  host.say("dm-notices-2", "dm-notices", "cat", now, { metadata: NOTICE });
  host.chat("group", "group_direct", ["operator", "ann"], { title: "Renamed", metadata: { source: "vercel-board" } });
  host.read("room", "operator", { lastReadAt: now, readSeq: 99 });
  host.say("quiet-2", "quiet", "ann", now);
  rows = await agree();
  expect(rows["dm-notices"]).toBeUndefined();
  expect(rows.group).toMatchObject({ title: "Renamed", participants: ["ANN"], messageCount: 0 });
  expect(rows.room!.unreadCount).toBe(0);
  expect(rows.quiet).toMatchObject({ at: 0, messageCount: 1 });
});

test("an empty host is an empty list, and a failing runtime is an error with no second read", async () => {
  expect(await getScoutMobileConversations()).toEqual([]);
  for (const status of [400, 401, 403, 408, 413, 429, 503]) {
    host.state.failure = status;
    host.requests.length = 0;
    for (const filters of [undefined, { kind: "other" }]) {
      await expect(getScoutMobileConversations(filters)).rejects.toThrow("Conversations are unavailable");
    }
    expect({ status, paths: host.requests }).toEqual({ status, paths: ["/v1/coordination/chats", "/v1/coordination/chats"] });
  }
});
