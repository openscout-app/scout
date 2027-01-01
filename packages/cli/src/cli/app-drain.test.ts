import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type ActiveFlight,
  classifyActiveFlights,
  parseDrainTimeout,
  readActiveFlights,
  resolveDrainDbPath,
  waitForIdleFleet,
} from "./app-drain.ts";

function flight(id: string, startedAt: number | null, state = "running"): ActiveFlight {
  return { id, targetAgentId: `agent-${id}`, state, startedAt, summary: null };
}

describe("readActiveFlights", () => {
  test("reads waking and running flights directly from Spine flight table", () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-drain-spine-"));
    try {
      const dbPath = join(dir, "spine.sqlite");
      const db = new Database(dbPath);
      db.exec(`CREATE TABLE flight (
        id TEXT PRIMARY KEY,
        invocation_id TEXT NOT NULL,
        generation INTEGER NOT NULL DEFAULT 1,
        requester_id TEXT NOT NULL,
        target_actor_id TEXT NOT NULL,
        state TEXT NOT NULL,
        started_at INTEGER,
        completed_at INTEGER,
        rev INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        data_json TEXT NOT NULL
      )`);
      const insert = db.prepare(
        "INSERT INTO flight (id, invocation_id, requester_id, target_actor_id, state, started_at, rev, updated_at, data_json) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)",
      );
      insert.run("flt-run", "inv-1", "op", "agent-a", "running", 20, 20, JSON.stringify({ summary: "running task" }));
      insert.run("flt-wake", "inv-2", "op", "agent-b", "waking", 10, 10, JSON.stringify({ summary: "waking agent" }));
      insert.run("flt-queued", "inv-3", "op", "agent-c", "queued", 5, 5, JSON.stringify({ summary: "queued" }));
      insert.run("flt-done", "inv-4", "op", "agent-d", "completed", 1, 2, JSON.stringify({ summary: "done" }));
      db.close();

      expect(readActiveFlights(dbPath)).toEqual([
        { id: "flt-wake", targetAgentId: "agent-b", state: "waking", startedAt: 10, summary: "waking agent" },
        { id: "flt-run", targetAgentId: "agent-a", state: "running", startedAt: 20, summary: "running task" },
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("prefers spine.sqlite over control-plane.sqlite when resolving drain DB path", () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-drain-resolve-"));
    try {
      const controlPath = join(dir, "control-plane.sqlite");
      const spinePath = join(dir, "spine.sqlite");
      expect(resolveDrainDbPath({ OPENSCOUT_CONTROL_HOME: dir })).toBe(controlPath);

      const db = new Database(spinePath);
      db.close();
      expect(resolveDrainDbPath({ OPENSCOUT_CONTROL_HOME: dir })).toBe(spinePath);
      expect(resolveDrainDbPath({ OPENSCOUT_CONTROL_HOME: dir, OPENSCOUT_CONTROL_PLANE_DB: controlPath })).toBe(controlPath);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("falls back to legacy control-plane flights table when Spine flight table is absent", () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-drain-"));
    try {
      const dbPath = join(dir, "control-plane.sqlite");
      const db = new Database(dbPath);
      db.exec(`CREATE TABLE flights (
        id TEXT PRIMARY KEY, invocation_id TEXT, requester_id TEXT, target_agent_id TEXT,
        state TEXT, summary TEXT, started_at INTEGER, completed_at INTEGER)`);
      const insert = db.prepare(
        "INSERT INTO flights (id, target_agent_id, state, started_at) VALUES (?, ?, ?, ?)",
      );
      insert.run("flt-run", "a", "running", 20);
      insert.run("flt-wake", "b", "waking", 10);
      insert.run("flt-queued", "c", "queued", 5);
      insert.run("flt-done", "d", "completed", 1);
      db.close();

      expect(readActiveFlights(dbPath).map((entry) => entry.id)).toEqual(["flt-wake", "flt-run"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a missing database has nothing in flight", () => {
    expect(readActiveFlights("/nonexistent/control-plane.sqlite")).toEqual([]);
  });
});

describe("classifyActiveFlights", () => {
  test("flights running past the stale threshold do not block", () => {
    const state = classifyActiveFlights([flight("fresh", 900), flight("old", 0)], 1_000, 500);
    expect(state.blocking.map((entry) => entry.id)).toEqual(["fresh"]);
    expect(state.stale.map((entry) => entry.id)).toEqual(["old"]);
  });
});

describe("waitForIdleFleet", () => {
  test("waits until the running flight finishes", async () => {
    let clock = 0;
    const polls = [[flight("a", 0)], [flight("a", 0)], []];
    const waiting: string[][] = [];
    const result = await waitForIdleFleet({
      readFlights: () => polls.shift() ?? [],
      timeoutMs: 60_000,
      pollMs: 1_000,
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
      onWaiting: (state) => waiting.push(state.blocking.map((entry) => entry.id)),
    });
    expect(result.idle).toBe(true);
    expect(result.waitedMs).toBe(2_000);
    // Reported once for the unchanged blocking set, not on every poll.
    expect(waiting).toEqual([["a"]]);
  });

  test("gives up at the timeout and names what is still blocking", async () => {
    let clock = 0;
    const result = await waitForIdleFleet({
      readFlights: () => [flight("stuck", 0)],
      timeoutMs: 3_000,
      pollMs: 1_000,
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
    });
    expect(result.idle).toBe(false);
    expect(result.blocking.map((entry) => entry.id)).toEqual(["stuck"]);
    expect(result.waitedMs).toBe(3_000);
  });
});

describe("parseDrainTimeout", () => {
  test("accepts seconds, minutes, hours, and bare minutes", () => {
    expect(parseDrainTimeout("90s")).toBe(90_000);
    expect(parseDrainTimeout("15m")).toBe(900_000);
    expect(parseDrainTimeout("2h")).toBe(7_200_000);
    expect(parseDrainTimeout("10")).toBe(600_000);
    expect(parseDrainTimeout("soon")).toBeNull();
  });
});
