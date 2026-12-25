import { describe, expect, test } from "bun:test";
import type { MobilePushBroadcastResult, ScoutWorkActivityState } from "@openscout/runtime/mobile-push";

import { liveActivityQuestions } from "../../../attention/runtime-permissions.ts";
import type { WebFleetAsk } from "../../../../shared/api/web.ts";
import {
  computeLiveActivityState,
  createLiveActivityWatcher,
  liveActivityTokenRegistered,
  projectNameFromWorkspaceRoot,
} from "./live-activity.ts";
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

function harness(initial: ScoutWorkActivityState | null, tokens = 1) {
  let current: ScoutWorkActivityState | null | Error = initial;
  let tokenCount = tokens;
  const sent: Array<{ state: ScoutWorkActivityState | null; priority: number }> = [];
  const watcher = createLiveActivityWatcher({
    read: async () => {
      if (current instanceof Error) throw current;
      return current;
    },
    send: async (next, priority) => {
      sent.push({ state: next, priority });
      return delivered;
    },
    targetCount: () => tokenCount,
    debounceMs: 5,
    pollMs: 60_000,
  });
  return {
    watcher,
    sent,
    set(next: ScoutWorkActivityState | null | Error) { current = next; },
    tokens(next: number) { tokenCount = next; },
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
        return state();
      },
      send: async () => delivered,
      targetCount: () => 0,
      pollMs: 60_000,
    });
    await watcher.flush();
    watcher.stop();
    expect(reads).toBe(0);
  });

  test("a newly registered activity gets the current summary even if unchanged", async () => {
    const h = harness(state());
    await h.watcher.flush();
    // An update token can rotate in place without increasing the count.
    liveActivityTokenRegistered();
    await h.watcher.flush();
    h.watcher.stop();
    expect(h.sent).toHaveLength(2);
  });

  test("a new activity still gets the unchanged summary after a failed roster read", async () => {
    const h = harness(state());
    await h.watcher.flush();
    h.tokens(2);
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
    let tokenCount = 0;
    let attached = 0;
    const watcher = createLiveActivityWatcher({
      read: async () => state(),
      send: async () => delivered,
      targetCount: () => tokenCount,
      subscribe: () => {
        attached += 1;
        return () => { attached -= 1; };
      },
      pollMs: 60_000,
    });
    await watcher.flush();
    expect(attached).toBe(0);
    tokenCount = 1;
    await watcher.flush();
    await watcher.flush();
    expect(attached).toBe(1);
    tokenCount = 0;
    await watcher.flush();
    expect(attached).toBe(0);
    tokenCount = 1;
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
    targetCount: () => 1,
    read: async () => computeLiveActivityState({
      runs: active ? [run()] : [], inbox: await liveActivityQuestions(broker.url.origin), hostName: "host", readAt: 42,
    }),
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
