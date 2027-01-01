import { beforeEach, describe, expect, test } from "bun:test";
import type {
  LiveActivityPushToken,
  LiveActivityTrackedItem,
  MobilePushBroadcastResult,
  ScoutWorkActivityState,
} from "@openscout/runtime/mobile-push";

import { liveActivityQuestions } from "../../../attention/runtime-permissions.ts";
import type { WebFleetAsk } from "../../../../shared/api/web.ts";
import {
  computeLiveActivityState,
  computeLiveActivityView,
  createLiveActivityWatcher,
  liveActivityTokenRegistered,
  projectNameFromWorkspaceRoot,
  trackedItemActivity,
  tracksAsk,
  unaccountedSessions,
  type LiveActivitySession,
  type LiveActivityView,
} from "./live-activity.ts";
import { readLiveActivitySession, resetLiveActivitySessionReadsForTests } from "./live-activity-read.ts";
import type { MobileInboxItem } from "./router.ts";

function run(overrides: Partial<WebFleetAsk> = {}): WebFleetAsk {
  return {
    invocationId: "inv-1",
    flightId: null,
    agentId: "agent-1",
    agentName: "builder",
    conversationId: null,
    collaborationRecordId: null,
    task: "Refactor the router",
    status: "working",
    statusLabel: "Working",
    acknowledgedAt: null,
    attention: "none" as WebFleetAsk["attention"],
    agentState: "working" as WebFleetAsk["agentState"],
    harness: "codex",
    transport: null,
    summary: null,
    startedAt: 1_000,
    completedAt: null,
    updatedAt: 1_500,
    ...overrides,
  };
}

function ask(overrides: Partial<MobileInboxItem> = {}): MobileInboxItem {
  return {
    id: "ask-1",
    kind: "question",
    createdAt: 2_000,
    sessionId: "session-1",
    sessionName: "api",
    adapterType: "claude",
    turnId: null,
    blockId: null,
    version: null,
    risk: "medium",
    title: "Which schema?",
    description: "Pick one",
    detail: null,
    ...overrides,
  };
}

describe("computeLiveActivityState", () => {
  test("nothing working or asking shows nothing", () => {
    expect(computeLiveActivityState({ runs: [run({ status: "completed" })], inbox: [], hostName: "studio", readAt: 9 })).toBeNull();
  });

  test("with no asks, the newest run is the headline and the earliest start is since", () => {
    const state = computeLiveActivityState({
      runs: [
        run({ invocationId: "old", task: "Older task", startedAt: 500 }),
        run({ invocationId: "new", task: "Newer task", agentId: "agent-2", startedAt: 3_000, harness: "claude" }),
        run({ invocationId: "queued", status: "queued", startedAt: 100 }),
      ],
      inbox: [ask({ kind: "failed_turn" })],
      hostName: "studio",
      projectForAgent: (id) => (id === "agent-2" ? "web" : null),
      readAt: 9_000,
    });
    expect(state).toEqual({
      working: 2,
      asking: 0,
      headline: "Newer task",
      detail: "web · studio",
      harness: "claude",
      since: 500,
      readAt: 9_000,
    });
  });

  test("a decision outranks a newer question as the headline", () => {
    const state = computeLiveActivityState({
      runs: [run()],
      inbox: [
        ask({ id: "q", kind: "question", createdAt: 5_000, title: "Newer question" }),
        ask({ id: "p", kind: "permission", createdAt: 1_000, title: "Run rm -rf build?", sessionName: "deploy", adapterType: "" }),
        ask({ id: "h", kind: "native_attention", createdAt: 9_000, title: "Terminal prompt" }),
      ],
      hostName: "studio",
      readAt: 9_000,
    });
    expect(state).toMatchObject({
      working: 1,
      asking: 2,
      headline: "Run rm -rf build?",
      detail: "deploy · studio",
      harness: null,
      since: 1_000,
    });
  });

  test("an ask without a title falls back to its description", () => {
    const state = computeLiveActivityState({ runs: [], inbox: [ask({ title: " " })], hostName: "", readAt: 1 });
    expect(state).toMatchObject({ headline: "Pick one", detail: "api", since: null });
  });

  test("project name is the workspace folder", () => {
    expect(projectNameFromWorkspaceRoot("/work/scout")).toBe("scout");
    expect(projectNameFromWorkspaceRoot(null)).toBeNull();
  });
});

function session(overrides: Partial<LiveActivitySession> = {}): LiveActivitySession {
  return {
    sessionId: "native-1",
    harness: "claude",
    title: "Tidy the release notes",
    project: "docs",
    state: "working",
    waitingFor: null,
    lastActivityAt: 4_000,
    ...overrides,
  };
}

describe("a phone that tracks some of the work", () => {
  const runs = [
    run({ invocationId: "mac", flightId: "flight-mac", conversationId: "dm-mac", task: "Started at the desk", startedAt: 9_000 }),
    run({ invocationId: "phone", flightId: "flight-phone", conversationId: "dm-phone", task: "Sent from the phone", startedAt: 2_000 }),
  ];
  const inbox = [
    ask({ id: "mac-ask", kind: "permission", sessionId: "native-mac", conversationId: "dm-mac", title: "Desk ask", createdAt: 9_000 }),
    ask({ id: "phone-ask", kind: "ask", sessionId: "dm-phone", title: "Phone ask", createdAt: 3_000 }),
  ];
  const view = (tracked: LiveActivityTrackedItem[], sessions: LiveActivitySession[] = [], input = { runs, inbox }) =>
    computeLiveActivityView({ ...input, sessions, tracked, hostName: "studio", readAt: 10_000 });

  test("sees only its own runs and asks, however busy the host is", () => {
    expect(view([{ flightId: "flight-phone", conversationId: "dm-phone" }]).state).toMatchObject({
      working: 1, asking: 1, headline: "Phone ask", since: 2_000,
    });
    expect(view([{ flightId: "flight-phone" }]).state).toMatchObject({ working: 1, asking: 0, headline: "Sent from the phone" });
    expect(view([{ flightId: "flight-gone" }]).state).toBeNull();
    expect(view([]).state).toBeNull();
  });

  test("a followed desk session matches by conversation or by harness session", () => {
    expect(view([{ conversationId: "dm-mac" }]).state).toMatchObject({ working: 1, asking: 1, headline: "Desk ask" });
    const bySession = [run({ flightId: "flight-1", conversationId: "dm-1", sessionId: "native-9" } as Partial<WebFleetAsk>)];
    expect(view([{ sessionId: "native-9" }], [], { runs: bySession, inbox: [] }).state).toMatchObject({ working: 1 });
  });

  test("a queued run counts for the phone that sent it, not for a whole-host summary", () => {
    const queued = [run({ flightId: "flight-1", status: "queued" })];
    expect(view([{ flightId: "flight-1" }], [], { runs: queued, inbox: [] }).state).toMatchObject({ working: 1 });
    expect(computeLiveActivityState({ runs: queued, inbox: [], hostName: "", readAt: 1 })).toBeNull();
  });

  test("a terminal session with no run is working or asking by its own state", () => {
    const none = { runs: [], inbox: [] };
    expect(view([{ sessionId: "native-1" }], [session()], none).state).toEqual({
      working: 1, asking: 0, headline: "Tidy the release notes", detail: "docs · studio", harness: "claude", since: null, readAt: 10_000,
    });
    expect(view([{ sessionId: "native-1" }], [session({ state: "waiting", waitingFor: "Run bun test?" })], none).state)
      .toMatchObject({ working: 0, asking: 1, headline: "Run bun test?" });
    expect(view([{ sessionId: "native-1" }], [session({ state: "idle" })], none)).toMatchObject({ state: null, unknown: false });
    expect(view([{ sessionId: "native-1" }], [session({ state: "unknown" })], none)).toMatchObject({ state: null, unknown: true });
    // Another phone's session is not this one's.
    expect(view([{ sessionId: "native-2" }], [session()], none).state).toBeNull();
  });

  test("what settles is the run, not an ask that was answered on the way", () => {
    expect(view([{ conversationId: "dm-phone" }]).settled).toMatchObject({
      working: 0, asking: 0, headline: "Sent from the phone", since: null,
    });
  });

  test("says which tracked items are live", () => {
    expect(trackedItemActivity({
      runs, inbox, sessions: [session(), session({ sessionId: "native-idle", state: "idle" }), session({ sessionId: "native-lost", state: "unknown" })],
      tracked: [
        { flightId: "flight-phone" }, { flightId: "flight-gone" }, { conversationId: "dm-mac" },
        { sessionId: "native-1" }, { sessionId: "native-idle" }, { sessionId: "native-lost" },
      ],
      hostName: "", readAt: 1,
    })).toEqual([true, false, true, true, false, true]);
  });

  test("only a harness session no run or ask accounts for needs its own read", () => {
    expect(unaccountedSessions([
      { sessionId: "native-mac" }, { sessionId: "native-1", harness: "codex" }, { sessionId: "native-1" },
      { sessionId: "native-2", conversationId: "dm-phone" }, { flightId: "flight-phone" },
    ], runs, inbox)).toEqual([{ sessionId: "native-1", harness: "codex" }]);
  });
});

function state(overrides: Partial<ScoutWorkActivityState> = {}): ScoutWorkActivityState {
  return { working: 1, asking: 0, headline: "Task", detail: "studio", harness: null, since: 1, readAt: 1, ...overrides };
}

const delivered: MobilePushBroadcastResult = {
  attemptedCount: 1,
  deliveredCount: 1,
  skippedCount: 0,
  failedCount: 0,
  configMissing: false,
  failures: [],
};

function phone(overrides: Partial<LiveActivityPushToken> = {}): LiveActivityPushToken {
  return {
    id: "phone-1", deviceId: "phone-1", kind: "update", activityId: "activity-1", appBundleId: "app",
    apnsEnvironment: "development", pushToken: "aa", tracked: [{ flightId: "flight-1" }], shared: false, updatedAt: 1,
    ...overrides,
  };
}

function viewOf(next: ScoutWorkActivityState | null): LiveActivityView {
  return { state: next, settled: next && { ...next, working: 0, asking: 0, since: null }, unknown: false };
}

function harness(initial: ScoutWorkActivityState | null, tokens = [phone()]) {
  let current: LiveActivityView | Error = viewOf(initial);
  let targets = tokens;
  const sent: Array<{ state: ScoutWorkActivityState | null; priority: number; token: string }> = [];
  const watcher = createLiveActivityWatcher({
    read: async () => {
      if (current instanceof Error) throw current;
      const view = current;
      return () => view;
    },
    send: async (next, { priority, token }) => {
      sent.push({ state: next, priority, token: token.pushToken });
      return delivered;
    },
    targets: () => targets,
    debounceMs: 5,
    pollMs: 60_000,
  });
  return {
    watcher,
    sent,
    set(next: ScoutWorkActivityState | null | Error) { current = next instanceof Error ? next : viewOf(next); },
    view(next: LiveActivityView) { current = next; },
    phones(...next: LiveActivityPushToken[]) { targets = next; },
  };
}

describe("createLiveActivityWatcher", () => {
  test("sends the first read, then only real changes", async () => {
    const h = harness(state());
    await h.watcher.flush();
    h.set(state({ readAt: 99 }));
    await h.watcher.flush();
    h.set(state({ working: 2 }));
    await h.watcher.flush();
    h.watcher.stop();
    expect(h.sent.map((entry) => entry.state?.working)).toEqual([1, 2]);
  });

  test("a rise in asks goes at high priority; a fall at routine priority", async () => {
    const h = harness(state());
    await h.watcher.flush();
    h.set(state({ asking: 1 }));
    await h.watcher.flush();
    h.set(state({ asking: 0 }));
    await h.watcher.flush();
    h.watcher.stop();
    expect(h.sent.map((entry) => entry.priority)).toEqual([5, 10, 5]);
  });

  test("reads nothing while no phone has registered a token", async () => {
    let reads = 0;
    const watcher = createLiveActivityWatcher({
      read: async () => {
        reads += 1;
        return () => viewOf(state());
      },
      send: async () => delivered,
      targets: () => [],
      pollMs: 60_000,
    });
    await watcher.flush();
    watcher.stop();
    expect(reads).toBe(0);
  });

  test("a newly registered activity gets the current summary even if unchanged", async () => {
    const h = harness(state());
    await h.watcher.flush();
    // An update token can rotate in place, under the same id.
    h.phones(phone({ pushToken: "bb", updatedAt: 2 }));
    liveActivityTokenRegistered();
    await h.watcher.flush();
    h.watcher.stop();
    expect(h.sent.map((entry) => entry.token)).toEqual(["aa", "bb"]);
  });

  test("one phone registering again does not push to the others", async () => {
    const h = harness(state(), [phone(), phone({ id: "phone-2", pushToken: "cc" })]);
    await h.watcher.flush();
    h.phones(phone({ updatedAt: 2 }), phone({ id: "phone-2", pushToken: "cc" }));
    await h.watcher.flush();
    h.watcher.stop();
    expect(h.sent.map((entry) => entry.token)).toEqual(["aa", "cc", "aa"]);
  });

  test("each phone gets the view of what it tracks", async () => {
    const sent: Array<[string, string | undefined]> = [];
    const watcher = createLiveActivityWatcher({
      read: async () => (tracked) => viewOf(state({ headline: tracked?.[0]?.flightId ?? "whole host" })),
      send: async (next, { token }) => { sent.push([token.id, next?.headline]); return delivered; },
      targets: () => [phone(), phone({ id: "phone-2", tracked: [{ flightId: "flight-2" }] }), phone({ id: "old", tracked: null })],
      pollMs: 60_000,
    });
    await watcher.flush();
    watcher.stop();
    expect(sent).toEqual([["phone-1", "flight-1"], ["phone-2", "flight-2"], ["old", "whole host"]]);
  });

  test("finished work goes out once as settled; an older app just ends", async () => {
    const h = harness(state({ headline: "Ship it" }), [phone(), phone({ id: "old", pushToken: "old", tracked: null })]);
    await h.watcher.flush();
    h.set(null);
    await h.watcher.flush();
    await h.watcher.flush();
    h.watcher.stop();
    expect(h.sent.slice(2)).toEqual([
      { state: { ...state({ headline: "Ship it" }), working: 0, asking: 0, since: null }, priority: 5, token: "aa" },
      { state: null, priority: 5, token: "old" },
    ]);
  });

  test("a new registration waits for its work to show up before it is ended", async () => {
    let clock = 1_000_000;
    let view = viewOf(null);
    const sent: Array<ScoutWorkActivityState | null> = [];
    const watcher = createLiveActivityWatcher({
      read: async () => () => view,
      send: async (next) => { sent.push(next); return delivered; },
      targets: () => [phone({ updatedAt: 1_000_000 })],
      pollMs: 60_000,
      now: () => clock,
    });
    await watcher.flush();
    expect(sent).toEqual([]);
    view = viewOf(state());
    await watcher.flush();
    // Once seen, finishing is news at once.
    view = viewOf(null);
    await watcher.flush();
    watcher.stop();
    expect(sent.map((next) => next?.working)).toEqual([1, 0]);

    sent.length = 0;
    clock += 3 * 60_000;
    const late = createLiveActivityWatcher({
      read: async () => () => viewOf(null),
      send: async (next) => { sent.push(next); return delivered; },
      targets: () => [phone({ updatedAt: 1_000_000 })],
      pollMs: 60_000,
      now: () => clock,
    });
    await late.flush();
    late.stop();
    expect(sent).toEqual([null]);
  });

  test("a session that can't be read is not finished work", async () => {
    const h = harness(state());
    await h.watcher.flush();
    h.view({ state: null, settled: null, unknown: true });
    await h.watcher.flush();
    h.watcher.stop();
    expect(h.sent).toHaveLength(1);
  });

  test("a new activity still gets the unchanged summary after a failed roster read", async () => {
    const h = harness(state());
    await h.watcher.flush();
    h.phones(phone({ pushToken: "bb", updatedAt: 2 }));
    h.set(new Error("unavailable"));
    await h.watcher.flush();
    expect(h.sent).toHaveLength(1);
    h.set(state());
    await h.watcher.flush();
    h.watcher.stop();
    expect(h.sent).toHaveLength(2);
  });

  test("a burst of pokes becomes one read", async () => {
    const h = harness(state());
    await h.watcher.flush();
    h.set(state({ working: 3 }));
    for (let index = 0; index < 20; index += 1) h.watcher.poke();
    await Bun.sleep(30);
    h.watcher.stop();
    expect(h.sent.map((entry) => entry.state?.working)).toEqual([1, 3]);
  });

  test("holds the event subscription only while a device has a token", async () => {
    let targets: LiveActivityPushToken[] = [];
    let attached = 0;
    const watcher = createLiveActivityWatcher({
      read: async () => () => viewOf(state()),
      send: async () => delivered,
      targets: () => targets,
      subscribe: () => {
        attached += 1;
        return () => { attached -= 1; };
      },
      pollMs: 60_000,
    });
    await watcher.flush();
    expect(attached).toBe(0);
    targets = [phone()];
    await watcher.flush();
    await watcher.flush();
    expect(attached).toBe(1);
    targets = [];
    await watcher.flush();
    expect(attached).toBe(0);
    targets = [phone()];
    await watcher.flush();
    watcher.stop();
    expect(attached).toBe(0);
  });
});

test("a suspended phone reads only open questions and the leading label, then ends", async () => {
  const paths: string[] = [];
  const history = Array.from({ length: 20_000 }, (_, id) => ({ id, body: "history" }));
  let active = true;
  const broker = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const url = new URL(request.url);
    paths.push(url.pathname);
    if (url.pathname === "/v1/message") return Response.json({ items: history });
    if (url.pathname === "/v1/actor/builder") return Response.json({ record: { id: "builder", displayName: "Builder" } });
    if (url.pathname !== "/v1/collaboration/records" || url.searchParams.get("state") !== "open"
      || url.searchParams.get("limit") !== "200") return new Response(null, { status: 400 });
    const question = { kind: "question", state: "open", createdById: "builder", createdAt: Date.now() };
    return Response.json(active ? [
      { ...question, id: "need", metadata: { operatorNeedMessageId: "m1" } },
      { ...question, id: "decision", metadata: { permissionRequest: { version: "v1", harness: "codex" } } },
    ] : []);
  } });
  const sent: Array<ScoutWorkActivityState | null> = [];
  const watcher = createLiveActivityWatcher({
    targets: () => [phone({ tracked: null })],
    read: async () => {
      const inbox = await liveActivityQuestions(broker.url.origin);
      return (tracked) => computeLiveActivityView({ runs: active ? [run()] : [], inbox, tracked, hostName: "host", readAt: 42 });
    },
    send: async value => { sent.push(value); return delivered; },
  });
  try {
    await watcher.flush();
    active = false;
    await watcher.flush();
    expect(paths).toEqual(["/v1/collaboration/records", "/v1/actor/builder", "/v1/collaboration/records"]);
    expect(sent).toEqual([{
      working: 1, asking: 2, headline: "Permission request", detail: "Builder · host",
      harness: "codex", since: 1000, readAt: 42,
    }, null]);
  } finally { watcher.stop(); broker.stop(true); }
});

test("each phone's leading ask is labelled, and no other", async () => {
  const actors: string[] = [];
  const broker = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/v1/actor/")) {
      const id = url.pathname.slice("/v1/actor/".length);
      actors.push(id);
      return Response.json({ record: { id, displayName: id.toUpperCase() } });
    }
    const need = (id: string, conversationId: string, age: number) => ({
      id, kind: "question", state: "open", createdById: id, conversationId, title: `${id} asks`,
      createdAt: Date.now() - age, metadata: { operatorNeedMessageId: `m-${id}` },
    });
    return Response.json([need("desk", "dm-desk", 1), need("mine", "dm-mine", 2), need("older", "dm-mine", 3)]);
  } });
  try {
    const items = await liveActivityQuestions(broker.url.origin, [(item) => tracksAsk({ conversationId: "dm-mine" }, item)]);
    expect(items.map((item) => item.title)).toEqual(["", "MINE is asking", ""]);
    expect(actors).toEqual(["mine"]);
  } finally { broker.stop(true); }
});

describe("readLiveActivitySession", () => {
  beforeEach(resetLiveActivitySessionReadsForTests);

  function runtime(respond: () => Response) {
    const paths: string[] = [];
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
      const url = new URL(request.url);
      paths.push(url.pathname + url.search);
      return respond();
    } });
    return { paths, url: server.url.origin, stop: () => server.stop(true) };
  }

  test("maps the runtime's read and reuses it for a burst of events", async () => {
    const host = runtime(() => Response.json({
      title: "Tidy notes", cwd: "/work/docs", activity: { state: "working", lastActivityAt: 7 }, workspace: { repoName: null }, blockers: [],
    }));
    try {
      const target = { sessionId: "native-1", harness: "claude" };
      expect(await readLiveActivitySession(target, host.url, 1_000)).toEqual({
        ...target, title: "Tidy notes", project: "docs", state: "working", waitingFor: null, lastActivityAt: 7,
      });
      await readLiveActivitySession(target, host.url, 2_000);
      expect(host.paths).toEqual(["/v1/observed-sessions/brief?ref=native-1&harness=claude"]);
      await readLiveActivitySession(target, host.url, 60_000);
      expect(host.paths).toHaveLength(2);
    } finally { host.stop(); }
  });

  test("a session the runtime does not know is idle; a failed read is unknown and is tried again", async () => {
    const missing = runtime(() => Response.json({ error: "session_not_observed" }, { status: 404 }));
    const busy = runtime(() => Response.json({ error: "session_brief_busy" }, { status: 503 }));
    try {
      expect(await readLiveActivitySession({ sessionId: "gone", harness: null }, missing.url, 1)).toMatchObject({ state: "idle" });
      expect(await readLiveActivitySession({ sessionId: "busy", harness: null }, busy.url, 1)).toMatchObject({ state: "unknown" });
      await readLiveActivitySession({ sessionId: "busy", harness: null }, busy.url, 2);
      expect(busy.paths).toHaveLength(2);
    } finally { missing.stop(); busy.stop(); }
  });
});
