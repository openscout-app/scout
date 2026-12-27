import { describe, expect, test } from "bun:test";
import type { CallToolParams, CallToolResult } from "./host-bridge.ts";
import { ControlPlaneStore } from "./control-plane-store.ts";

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
});
