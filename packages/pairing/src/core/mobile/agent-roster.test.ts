/** The agent roster against a real Spine store, served over the wire the bridge uses. */
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { directChannelNaturalKey } from "@openscout/protocol";
import type { SpineCommand } from "../../../../runtime/src/spine/types.ts";
import type { AgentAttentionEntry } from "../attention/agent-attention.ts";

const attention = new Map<string, AgentAttentionEntry>();
mock.module("../attention/build-agent-attention-index.ts", () => ({ createAgentAttentionIndexReader: () => async () => attention }));

const { openSpineHost } = await import("../../../test/spine-host.ts");
const { wholeRegistryRoster } = await import("../../../test/whole-registry-roster.ts");
const { loadScoutBrokerContext } = await import("../broker/service.ts");
const { getScoutMobileAgents, getScoutMobileHome } = await import("./service.ts");

const ROSTER = "/v1/coordination/agents";
const HOUR = 3_600_000;
let host: ReturnType<typeof openSpineHost>;
let serial = 0;
let restoreClock = () => {};
beforeEach(() => { host = openSpineHost(); attention.clear(); });
afterEach(() => { restoreClock(); restoreClock = () => {}; host.close(); });

function commit(op: string, record: Record<string, unknown>) {
  host.kernel.writer.commit({ op, idem: `c${serial++}`, record, ...(op === "message.post" ? { allowExistingId: true } : {}) } as unknown as SpineCommand);
}
const agent = (id: string, extra = {}) => commit("actor.put", { id, kind: "agent", displayName: id.toUpperCase(), ...extra });
const endpoint = (id: string, agentId: string, extra = {}) => commit("endpoint.put",
  { id, actorId: agentId, agentId, nodeId: "local", transport: "codex_app_server", state: "idle", harness: "codex", ...extra });
function chat(id: string, kind: string, participantIds: string[], extra = {}) {
  commit("conversation.put", { id, kind, title: id, visibility: "private", shareMode: "local", authorityNodeId: "local", participantIds, ...extra });
  for (const actorId of participantIds) commit("member.put", { conversationId: id, actorId, readSeq: 0, lastReadAt: 0 });
}
const say = (id: string, conversationId: string, actorId: string, createdAt: number, extra = {}) => commit("message.post",
  { id, conversationId, actorId, originNodeId: "local", class: "agent", body: "Text", visibility: "private", policy: "durable", createdAt, ...extra });
const flight = (id: string, agentId: string, state: string, times: Record<string, number>) => commit("flight.put",
  { id, invocationId: `i-${id}`, requesterId: "operator", targetActorId: agentId, targetAgentId: agentId, state, ...times });
const ids = (rows: { id: string }[]) => rows.map((row) => row.id);

async function reference() {
  host.forget();
  const broker = await loadScoutBrokerContext();
  return wholeRegistryRoster(broker!.snapshot, attention);
}

/** Every rule of a row at least once. */
function seed(now: number) {
  // Endpoint choice: preferred, then state, then freshness. A stale one never counts.
  agent("ann", { selector: "@ann", defaultSelector: "@ann.default", wakePolicy: "manual" });
  endpoint("ann-old", "ann", { state: "offline", cwd: "/work/old", metadata: { lastSeenAt: now - 1 } });
  endpoint("ann-live", "ann", { state: "active", projectRoot: "/work/blue", cwd: "/work/blue/src", sessionId: "s1", harness: "claude",
    transport: "claude_session", metadata: { lastSeenAt: now - 5 * HOUR, externalSessionId: " thread-1 " } });
  endpoint("ann-stale", "ann", { state: "active", preferred: true, cwd: "/work/none", metadata: { staleLocalRegistration: true, lastSeenAt: now } });
  agent("pat");
  endpoint("pat-1", "pat", { state: "offline", preferred: true, cwd: "/work/preferred", metadata: { lastSeenAt: Math.floor((now - 9 * HOUR) / 1_000) } });
  endpoint("pat-2", "pat", { state: "active", cwd: "/work/other" });
  // Hidden: retired, or registered only by retired endpoints. Not agents: people.
  agent("retired", { metadata: { retiredFromFleet: true } });
  agent("ghost");
  endpoint("ghost-1", "ghost", { metadata: { retiredFromFleet: true } });
  commit("actor.put", { id: "cat", kind: "person", displayName: "Cat" });
  // Work: each live state, a finished flight, and one that waited for two days.
  for (const [i, state] of ["queued", "waking", "running", "waiting", "completed", "failed"].entries()) {
    agent(`w-${state}`, { wakePolicy: "manual" });
    flight(`f-${state}`, `w-${state}`, state, { startedAt: now - (10 + i) * HOUR, updatedAt: now - i * HOUR,
      ...(i > 3 ? { completedAt: now - i * HOUR } : {}) });
  }
  agent("w-parked", { wakePolicy: "manual" });
  flight("f-parked", "w-parked", "waiting", { startedAt: now - 50 * HOUR, updatedAt: now - 48 * HOUR });
  // Messages count for a day, in seconds or milliseconds, whatever they carry.
  agent("m-today");
  agent("m-seconds");
  agent("m-before");
  chat("room", "channel", ["operator", "m-today", "m-seconds", "m-before"]);
  say("today-2", "room", "m-today", now - HOUR);
  say("today-1", "room", "m-today", now - 3 * HOUR);
  say("seconds", "room", "m-seconds", Math.floor((now - 2 * HOUR) / 1_000));
  say("long", "room", "m-seconds", now - 4 * HOUR, { body: "long ".repeat(20_000) });
  say("before", "room", "m-before", now - 30 * HOUR);
  // Chats: the agent's own id, the operator's direct chat, the newest one it takes part in, or none.
  agent("c-own");
  chat("c-own", "direct", ["operator", "c-own"]);
  chat("c-own-direct", "direct", ["operator", "c-own"], { metadata: { naturalKey: directChannelNaturalKey(["operator", "c-own"]) } });
  agent("c-direct");
  chat("dm-old", "direct", ["operator", "c-direct"], { metadata: { naturalKey: directChannelNaturalKey(["operator", "c-direct"]) } });
  chat("dm-new", "direct", ["operator", "c-direct"], { metadata: { naturalKey: ` ${directChannelNaturalKey(["operator", "c-direct"])} ` } });
  chat("busier", "group_direct", ["operator", "c-direct", "c-joined"]);
  say("dm-old-1", "dm-old", "operator", now - 6 * HOUR);
  say("dm-new-1", "dm-new", "operator", now - 7 * HOUR);
  agent("c-joined");
  chat("thread", "thread", ["c-joined"]);
  say("thread-1", "thread", "operator", now - HOUR);
  // Arrives later, but was written earlier.
  say("busier-1", "busier", "operator", now - 2 * HOUR);
  agent("c-quiet");
  for (const id of ["quiet-b", "quiet-c", "quiet-a"]) chat(id, "direct", ["cat", "c-quiet"]);
  say("quiet-1", "quiet-b", "cat", now - 40 * HOUR);
  chat("left", "direct", ["operator"]);
  commit("member.put", { conversationId: "left", actorId: "m-today", readSeq: 0, lastReadAt: 0 });
  // The same moment and no moment at all: by title.
  for (const id of ["tie-b", "tie-a"]) agent(id, { displayName: id === "tie-a" ? "same" : "Same" });
  attention.set("ann", { ask: "Run it?", updatedAt: 1, permissionRequestId: "request-1" });
  attention.set("pat", { ask: "Which one?", updatedAt: 1 });
  attention.set("ghost", { ask: "Hidden", updatedAt: 1 });
}

test("the roster read gives the rows the whole registry gave", async () => {
  const now = Date.now();
  seed(now);
  host.seen.paths.length = 0;
  const rows = await getScoutMobileAgents();
  expect(host.seen.paths).toEqual([ROSTER]);
  expect(rows).toEqual(await reference());

  const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
  expect(byId.ann).toEqual({ id: "ann", title: "ANN", selector: "@ann", defaultSelector: "@ann.default", workspaceRoot: "/work/blue",
    repositoryRoot: null, harness: "claude", transport: "claude_session", state: "available", statusLabel: "Available", sessionId: "s1",
    harnessSessionId: "thread-1", conversationId: null, lastActiveAt: now - 1, needsAttention: true, pendingAsk: "Run it?",
    pendingAskDetail: { kind: "permission", permissionRequestId: "request-1" } });
  expect(byId.pat).toMatchObject({ workspaceRoot: "/work/preferred", pendingAsk: "Which one?" });
  for (const hidden of ["retired", "ghost", "cat"]) expect(byId).not.toHaveProperty(hidden);
  for (const id of ["w-queued", "w-waking", "w-running", "w-waiting", "w-parked"]) expect(byId[id]!.state).toBe("working");
  expect(byId["w-completed"]).toMatchObject({ state: "offline", lastActiveAt: now - 4 * HOUR });
  expect(byId["m-today"]!.lastActiveAt).toBe(now - HOUR);
  expect(byId["m-before"]!.lastActiveAt).toBeNull();
  expect([byId["c-own"], byId["c-direct"], byId["c-joined"], byId["m-today"]].map((row) => row!.conversationId))
    .toEqual(["c-own", "dm-new", "thread", null]);

  // An older runtime has no roster read. Home always reads the whole registry.
  host.forget();
  host.withoutRoster();
  expect(await getScoutMobileAgents()).toEqual(rows);
  const home = await getScoutMobileHome({ currentDirectory: tmpdir(), agentLimit: 3 });
  expect(home).toMatchObject({ agents: rows.slice(0, 3), totals: { agents: rows.length } });
}, 30_000);

test("the query filters the whole roster before the limit cuts it", async () => {
  const now = Date.now();
  // More agents than one page holds, with the newest at the end of the last page.
  for (let i = 0; i < 230; i++) {
    const id = `a-${String(i).padStart(3, "0")}`;
    agent(id, { selector: i % 50 ? undefined : "@needle" });
    // Two registrations are still one agent.
    for (const n of [1, 2]) endpoint(`${id}-${n}`, id, { cwd: `/work/${i % 3}`, sessionId: `${id}-${n}`, metadata: { lastSeenAt: now - (230 - i) * 1_000 - n } });
  }
  host.seen.paths.length = 0;
  const rows = await getScoutMobileAgents();
  expect(host.seen.paths).toEqual([ROSTER, ROSTER]);
  expect(rows).toEqual(await reference());
  expect(new Set(ids(rows)).size).toBe(230);
  expect(ids(await getScoutMobileAgents({ limit: 2 }))).toEqual(["a-229", "a-228"]);
  expect(ids(await getScoutMobileAgents({ query: " NEEDLE ", limit: 2 }))).toEqual(["a-200", "a-150"]);
  expect(ids(await getScoutMobileAgents({ query: "needle" }))).toHaveLength(5);
  expect(await getScoutMobileAgents({ query: "/work/1", limit: 500 })).toEqual(rows.filter((row) => row.workspaceRoot === "/work/1"));
  expect(await getScoutMobileAgents({ query: "nobody" })).toEqual([]);
}, 30_000);

test("only returned rows look for a repository", async () => {
  const root = join(tmpdir(), `scout-roster-repo-${process.pid}`);
  mkdirSync(join(root, ".git"), { recursive: true });
  agent("here");
  endpoint("here-1", "here", { cwd: root });
  expect(await getScoutMobileAgents()).toMatchObject([{ id: "here", repositoryRoot: root }]);
});

test("a failure is never a shorter roster, and an empty host is an empty one", async () => {
  expect(await getScoutMobileAgents()).toEqual([]);
  for (let i = 0; i < 230; i++) agent(`a-${i}`);

  const failures: [string, () => Response][] = [
    ...[400, 401, 403, 408, 413, 429, 500, 503].map((status): [string, () => Response] => [`${status}`, () => Response.json({ error: "refused" }, { status })]),
    ["not a roster", () => Response.json({ items: [] })],
    ["not JSON", () => new Response("<html>")],
    ["a cursor that does not move", () => Response.json({ schema: "scout.agent-roster/v1", nodeId: "local", items: [], next: "same" })],
  ];
  for (const [name, respond] of failures) {
    for (const page of ["first", "second"]) {
      host.forget();
      host.seen.paths.length = 0;
      host.state.intercept = (url) => page === "first" || url.searchParams.has("after") ? respond() : undefined;
      await expect(getScoutMobileAgents(), `${name}, ${page} page`).rejects.toThrow("unavailable");
      // No second read of everything: that would make an overloaded runtime worse.
      expect(new Set(host.seen.paths)).toEqual(new Set([ROSTER]));
    }
  }

  // The runtime cannot page one enormous agent. The whole registry still holds it.
  host.forget();
  host.state.intercept = (url) => url.pathname === ROSTER ? Response.json({ error: "narrow_filters" }, { status: 413 }) : undefined;
  expect(await getScoutMobileAgents()).toHaveLength(230);
}, 30_000);

test("the last good roster outlives a short outage and no longer one", async () => {
  agent("ann");
  const good = await getScoutMobileAgents();
  host.seen.paths.length = 0;
  expect(await getScoutMobileAgents()).toEqual(good);
  expect(host.seen.paths).toEqual([]);

  const realNow = Date.now, start = realNow();
  restoreClock = () => { Date.now = realNow; };
  agent("bob");
  host.state.intercept = () => new Response("down", { status: 503 });
  Date.now = () => start + 45_000;
  expect(await getScoutMobileAgents()).toEqual(good);
  Date.now = () => start + 89_000;
  expect(await getScoutMobileAgents()).toEqual(good);
  Date.now = () => start + 95_000;
  await expect(getScoutMobileAgents()).rejects.toThrow("unavailable");

  host.state.intercept = undefined;
  host.forget();
  expect(ids(await getScoutMobileAgents())).toEqual(["ann", "bob"]);
});

test("the roster follows the operator's direct chat and participants without relying on member rows", async () => {
  for (const id of ["a", "b"]) agent(id);
  chat("prior", "direct", ["a", "b"]);
  expect((await getScoutMobileAgents()).map(a => a.conversationId)).toEqual(["prior", "prior"]);
  // Historical stores can have a natural key or participants and no matching member.
  const put = (id: string, actorId: string, metadata: object) => commit("conversation.put", {
    id, kind: "direct", title: id, visibility: "private", shareMode: "local", authorityNodeId: "local",
    participantIds: ["operator", actorId], metadata,
  });
  put("target", "a", { naturalKey: directChannelNaturalKey(["operator", "a"]) });
  put("newer", "b", {});
  say("latest", "newer", "b", Date.now());
  host.forget();
  const got = await getScoutMobileAgents();
  expect(got).toEqual(await reference());
  expect(got.find(row => row.id === "a")?.conversationId).toBe("target");
  expect(got.find(row => row.id === "b")?.conversationId).toBe("newer");
});

test("old activity ends with the first whole flight page past the window, including a byte-limited split", async () => {
  const now = Date.now();
  agent("current");
  agent("quiet");
  for (let i = 0; i < 70; i++) {
    const t = now - 30 * HOUR;
    commit("flight.put", { id: "prior-" + i.toString().padStart(2, "0"), invocationId: "old-" + i, requesterId: "operator",
      targetActorId: i === 0 ? "quiet" : "current", targetAgentId: i === 0 ? "quiet" : "current",
      state: "waiting", startedAt: t, updatedAt: t, output: "字".repeat(2000) });
  }
  const expected = await reference();
  expect(expected.find(row => row.id === "quiet")?.lastActiveAt).toBeNull();
  expect(await getScoutMobileAgents()).toEqual(expected);
});

test("no page can swap hosts, repeat an agent, or attach another agent's endpoint", async () => {
  for (let i = 0; i < 201; i++) agent("p" + i);
  const page = { schema: "scout.agent-roster/v1", nodeId: "local", next: null };
  const item = { agent: { id: "p0", displayName: "P0" }, endpoints: [], lastFlightAt: null, lastMessageAt: null, working: false, conversationId: null };
  for (const second of [
    { ...page, nodeId: "other", items: [] },
    { ...page, items: [{ agent: { id: "missing-fields" }, endpoints: [] }] },
    { ...page, items: [item] },
    { ...page, items: [{ ...item, agent: { id: "zz", displayName: "ZZ" }, endpoints: [{ id: "e", agentId: "p1" }] }] },
  ]) {
    host.forget();
    host.state.intercept = url => url.searchParams.has("after") ? Response.json(second) : undefined;
    await expect(getScoutMobileAgents()).rejects.toThrow("unavailable");
  }
});
