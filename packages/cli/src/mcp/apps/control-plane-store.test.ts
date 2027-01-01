import { describe, expect, test } from "bun:test";
import type { CallToolParams, CallToolResult } from "./host-bridge.ts";
import { ControlPlaneStore, radarSessions, sessionRef } from "./control-plane-store.ts";

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe("ControlPlaneStore", () => {
  test("hydrates overview, computes tab badges, and lazily switches tabs over app-only tools", async () => {
    const calls: CallToolParams[] = [];
    let renders = 0;
    const store = new ControlPlaneStore({
      canTools: () => true,
      onChange: () => { renders += 1; },
      now: () => 1_700_000_000_000,
      callTool: async (params) => {
        calls.push(params);
        if (params.name === "scout_board_snapshot") {
          return {
            content: [{ type: "text", text: "2 cards" }],
            structuredContent: {
              filter: params.arguments?.filter ?? "ready",
              filterCounts: { ready: 4, blocked: 1, claimed: 2 },
              board: { id: "local", name: "Local" },
              boards: [{ id: "local", name: "Local" }, { id: "worktrees", name: "Worktrees" }],
              cards: [{ workId: "w-1", title: "Ship control plane", column: "ready" }],
            },
          };
        }
        if (params.name === "scout_radar_snapshot") {
          return {
            content: [{ type: "text", text: "1 session" }],
            structuredContent: {
              mode: params.arguments?.mode ?? "local",
              sessions: [{ identity: { nativeSessionId: "sess-1", harness: "claude" }, title: "Opus designer", activity: { state: "working" } }],
            },
          };
        }
        if (params.name === "scout_session_peek") {
          return {
            content: [{ type: "text", text: "brief" }],
            structuredContent: {
              ref: params.arguments?.ref,
              brief: { goal: "Design Scout Control Plane", blockers: [] },
            },
          };
        }
        return { content: [], structuredContent: {} };
      },
    });

    store.hydrateInitialResult({
      content: [{ type: "text", text: "Scout: 1 needs you" }],
      structuredContent: {
        generatedAt: 1_700_000_000_000,
        attention: { needsYou: 1, working: 3, decisions: 2 },
        boardSummary: { boardId: "local", boardName: "Local", boardCount: 2, ready: 3, blocked: 0, claimed: 1 },
        counts: { shows: 2, flights: 5, activeFlights: 1 },
        shows: [],
        flights: [],
      },
    });

    expect(store.state.activeTab).toBe("overview");
    expect(store.tabBadges()).toEqual({
      board: { count: 3 },
      radar: { count: 1, attention: true },
      decisions: { count: 2, attention: true },
    });

    await store.selectTab("board");
    expect(store.state.activeTab).toBe("board");
    expect(calls[0]).toEqual({
      name: "scout_board_snapshot",
      arguments: { filter: "ready", perColumn: 12, boardId: "local" },
    });
    expect(store.state.board.data?.cards).toHaveLength(1);
    expect(store.tabBadges().board).toEqual({ count: 1, attention: true });

    // Switching back to board does not refetch when already cached.
    await store.selectTab("overview");
    await store.selectTab("board");
    expect(calls).toHaveLength(1);

    // Radar + inline zero-token session peek.
    await store.selectTab("radar");
    expect(calls[1]).toEqual({ name: "scout_radar_snapshot", arguments: { mode: "local", limit: 25 } });
    await store.peekSession("sess-1");
    expect(calls[2]).toEqual({ name: "scout_session_peek", arguments: { ref: "sess-1" } });
    expect(store.state.radar.peek.data?.brief?.goal).toBe("Design Scout Control Plane");
    expect(renders).toBeGreaterThan(4);
  });

  test("monotonic request guards prevent stale board filter responses from overwriting newer selections", async () => {
    const first = makeDeferred<CallToolResult>();
    const second = makeDeferred<CallToolResult>();
    let count = 0;

    const store = new ControlPlaneStore({
      canTools: () => true,
      onChange: () => {},
      callTool: () => {
        count += 1;
        return count === 1 ? first.promise : second.promise;
      },
    });

    const p1 = store.setBoardFilter("ready");
    const p2 = store.setBoardFilter("blocked");

    second.resolve({
      content: [],
      structuredContent: { filter: "blocked", cards: [{ workId: "w-blocked", title: "Blocked card" }] },
    });
    await p2;
    expect(store.state.board.data?.cards?.[0]?.workId).toBe("w-blocked");

    // First response arrives late and must be ignored.
    first.resolve({
      content: [],
      structuredContent: { filter: "ready", cards: [{ workId: "w-stale-ready", title: "Stale card" }] },
    });
    await p1;
    expect(store.state.board.data?.cards?.[0]?.workId).toBe("w-blocked");
  });

  test("respects initialTab in artifact_view result and automatically loads that tab", async () => {
    const calls: CallToolParams[] = [];
    const store = new ControlPlaneStore({
      canTools: () => true,
      onChange: () => {},
      callTool: async (params) => {
        calls.push(params);
        return { content: [], structuredContent: { decisions: [] } };
      },
    });

    store.hydrateInitialResult({
      content: [],
      structuredContent: { initialTab: "decisions", attention: { needsYou: 0, working: 0, decisions: 0 } },
    });
    await Promise.resolve();
    expect(store.state.activeTab).toBe("decisions");
    expect(calls[0]?.name).toBe("scout_decisions_snapshot");
  });

  test("a filter, mode or session seen before draws at once while it is read again", async () => {
    let held: ReturnType<typeof makeDeferred<CallToolResult>> | null = null;
    const answer = (params: CallToolParams): CallToolResult => {
      const args = params.arguments ?? {};
      if (params.name === "scout_session_peek") return { content: [], structuredContent: { goal: `goal of ${args.ref}` } };
      return {
        content: [],
        structuredContent: {
          filter: args.filter,
          boards: [{ id: "local" }],
          board: { id: "local" },
          filterCounts: { ready: 1, blocked: 1, claimed: 0 },
          cards: [{ workId: `w-${args.filter}` }],
        },
      };
    };
    const store = new ControlPlaneStore({
      canTools: () => true,
      onChange: () => {},
      callTool: async (params) => held ? held.promise : answer(params),
    });
    await store.setBoardFilter("ready");

    // A first look at Blocked keeps the counts on screen and never shows Ready's cards under it.
    held = makeDeferred<CallToolResult>();
    const first = store.setBoardFilter("blocked");
    expect(store.state.board.data?.cards).toBeUndefined();
    expect(store.state.board.data?.filterCounts?.blocked).toBe(1);
    held.resolve(answer({ name: "scout_board_snapshot", arguments: { filter: "blocked" } }));
    await first;

    // Ready was read already, so it is there before the new answer.
    held = makeDeferred<CallToolResult>();
    const second = store.setBoardFilter("ready");
    expect(store.state.board.data?.cards?.[0]?.workId).toBe("w-ready");
    held.resolve(answer({ name: "scout_board_snapshot", arguments: { filter: "ready" } }));
    await second;
    held = null;

    // Another session's brief never stands in for the one just opened.
    await store.peekSession("a");
    held = makeDeferred<CallToolResult>();
    const peek = store.peekSession("b");
    expect(store.state.radar.selectedRef).toBe("b");
    expect(store.state.radar.peek.data).toBeNull();
    held.resolve(answer({ name: "scout_session_peek", arguments: { ref: "b" } }));
    await peek;
    expect(store.state.radar.peek.data?.goal).toBe("goal of b");
    await store.peekSession("b");
    expect(store.state.radar.selectedRef).toBeNull();
  });

  test("a tab older than a minute refreshes when it is opened, and a refused read is an error", async () => {
    let time = 1_700_000_000_000;
    let calls = 0;
    let ok = true;
    const store = new ControlPlaneStore({
      canTools: () => true,
      onChange: () => {},
      now: () => time,
      callTool: async () => {
        calls += 1;
        return { content: [{ type: "text", text: "Radar" }], structuredContent: ok ? { sessions: [] } : { ok: false, detail: "Radar snapshot unavailable." } };
      },
    });
    await store.selectTab("radar");
    await store.selectTab("radar");
    expect(calls).toBe(1);
    time += 61_000;
    ok = false;
    await store.selectTab("radar");
    expect(calls).toBe(2);
    expect(store.state.radar.error).toEqual({ text: "Radar snapshot unavailable.", down: false });
    // The last good answer stays on screen.
    expect(store.state.radar.data).toEqual({ sessions: [] });
  });

  test("an old result replayed by a reopened chat is read again at once", () => {
    const calls: string[] = [];
    const store = new ControlPlaneStore({
      canTools: () => true,
      onChange: () => {},
      now: () => 1_700_000_000_000,
      callTool: async (params) => { calls.push(params.name); return { content: [], structuredContent: {} }; },
    });
    store.hydrateInitialResult({ content: [], structuredContent: { generatedAt: 1_700_000_000_000 - 30_000 } });
    expect(calls).toEqual([]);
    store.hydrateInitialResult({ content: [], structuredContent: { generatedAt: 1_700_000_000_000 - 3_600_000 } });
    expect(calls).toEqual(["artifact_view"]);
  });

  test("reads the live fleet shape and the exact session ref", () => {
    const row = (id: string) => ({ identity: { nodeId: "node-a", harness: "codex", nativeSessionId: id } });
    expect(radarSessions({ waitingOnOperator: [row("1")], workingNow: [row("2")], recentlyFinished: [{ session: null }, { session: row("3") }] })
      .map((s) => s.identity?.nativeSessionId)).toEqual(["1", "2", "3"]);
    expect(sessionRef(row("1"))).toBe("node-a/codex/1");
    expect(sessionRef({ identity: { harness: "codex", nativeSessionId: "1" } }, "node-b")).toBe("node-b/codex/1");
    expect(sessionRef({ identity: { nativeSessionId: "1" } })).toBe("1");
    expect(sessionRef({})).toBeNull();
  });
});
