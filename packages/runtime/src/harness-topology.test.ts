import { afterEach, describe, expect, test } from "bun:test";
import { closeSync, mkdirSync, mkdtempSync, openSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { HarnessTopologyObserver } from "./harness-topology/service.js";
import type { HarnessTopologyEvent } from "./harness-topology/types.js";

const tempPaths = new Set<string>();

afterEach(() => {
  for (const path of tempPaths) {
    rmSync(path, { recursive: true, force: true });
  }
  tempPaths.clear();
});

function makeTempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "openscout-harness-topology-"));
  tempPaths.add(root);
  return root;
}

function writeClaudeTeam(home: string, memberCount = 1): void {
  const teamDir = join(home, ".claude", "teams", "review-team");
  const taskDir = join(home, ".claude", "tasks", "review-team", "pending");
  mkdirSync(teamDir, { recursive: true });
  mkdirSync(taskDir, { recursive: true });

  writeFileSync(join(teamDir, "config.json"), teamConfig(memberCount), "utf8");

  writeFileSync(join(taskDir, "task.json"), JSON.stringify({
    id: "review-task",
    title: "Review the patch",
    status: "pending",
    assigneeId: "reviewer-1",
  }), "utf8");
}

function teamConfig(memberCount: number): string {
  const members = Array.from({ length: memberCount }, (_, index) => ({
    name: `Reviewer ${index + 1}`,
    agentId: `reviewer-${index + 1}`,
    agentType: "reviewer",
    sessionId: `reviewer-session-${index + 1}`,
    status: "running",
  }));

  return JSON.stringify({ name: "review-team", cwd: "/tmp/project", members });
}

function writeCodexConfig(home: string, cwd: string): void {
  const userAgentsDir = join(home, ".codex", "agents");
  const projectCodexDir = join(cwd, ".codex");
  mkdirSync(userAgentsDir, { recursive: true });
  mkdirSync(projectCodexDir, { recursive: true });

  writeFileSync(join(userAgentsDir, "researcher.toml"), [
    'name = "researcher"',
    'description = "Researches focused questions"',
    'model = "gpt-5.4"',
  ].join("\n"), "utf8");

  writeFileSync(join(projectCodexDir, "config.toml"), [
    "max_threads = 4",
    "max_depth = 2",
  ].join("\n"), "utf8");
}

describe("HarnessTopologyObserver", () => {
  test("scans Claude teams and Codex agent definitions into one snapshot", async () => {
    const root = makeTempRoot();
    const home = join(root, "home");
    const cwd = join(root, "project");
    mkdirSync(cwd, { recursive: true });
    writeClaudeTeam(home);
    writeCodexConfig(home, cwd);

    const observer = new HarnessTopologyObserver({
      homeDir: home,
      cwd,
      now: () => new Date("2026-05-05T12:00:00.000Z"),
    });

    const snapshot = await observer.scan();

    expect(snapshot.totals.sources).toBe(2);
    expect(snapshot.totals.groups).toBeGreaterThanOrEqual(2);
    expect(snapshot.totals.agents).toBeGreaterThanOrEqual(2);
    expect(snapshot.observations.map((entry) => entry.source).sort()).toEqual([
      "claude-code-agent-teams",
      "codex-subagents",
    ]);
  });

  test("emits changed and removed events without treating observedAt as a change", async () => {
    const root = makeTempRoot();
    const home = join(root, "home");
    writeClaudeTeam(home);

    let observedAt = "2026-05-05T12:00:00.000Z";
    const observer = new HarnessTopologyObserver({
      homeDir: home,
      sources: ["claude"],
      pollIntervalMs: 60_000,
      now: () => new Date(observedAt),
    });
    const events: HarnessTopologyEvent[] = [];
    const unsubscribe = observer.subscribe((event) => events.push(event));

    try {
      await observer.scan();
      expect(events).toHaveLength(1);
      expect(events[0]?.kind).toBe("snapshot");

      observedAt = "2026-05-05T12:00:05.000Z";
      await observer.scan();
      expect(events).toHaveLength(1);

      writeClaudeTeam(home, 2);
      await observer.scan();
      expect(events).toHaveLength(2);
      expect(events[1]?.kind).toBe("snapshot");

      rmSync(join(home, ".claude", "teams", "review-team"), { recursive: true, force: true });
      await observer.scan();
      expect(events).toHaveLength(3);
      expect(events[2]).toMatchObject({
        kind: "removed",
        source: "claude-code-agent-teams",
      });
    } finally {
      unsubscribe();
    }
  });

  test("a revision identifies a committed projection and is stable through identical scans", async () => {
    const root = makeTempRoot();
    const home = join(root, "home");
    writeClaudeTeam(home);
    const observer = new HarnessTopologyObserver({ homeDir: home, sources: ["claude"] });
    const frames: (string | null)[] = [];
    const ready = Promise.withResolvers<void>();
    const stop = observer.watchProjection(value => {
      frames.push(value);
      if (value) ready.resolve();
    });
    try {
      await ready.promise;
      const first = observer.committed()!;
      expect(first.revision).toBe(frames[0]!);
      expect(first.snapshot.totals.groups).toBeGreaterThan(0);
      await observer.scan();
      expect(frames).toEqual([first.revision]);
      writeClaudeTeam(home, 2);
      await observer.scan();
      expect(frames).toHaveLength(2);
      expect(observer.committed()!.revision).toBe(frames[1]!);
      expect(observer.committed()!.revision).not.toBe(first.revision);
      stop();
      writeClaudeTeam(home, 3);
      await observer.scan();
      expect(frames).toHaveLength(2);
      const reconnect = Promise.withResolvers<string>();
      const release = observer.watchProjection(value => { if (value) reconnect.resolve(value); });
      try { expect(await reconnect.promise).not.toBe(frames[1]!); } finally { release(); }
    } finally { stop(); }
  });
});

test("a reader joining a preexisting scan must see the confirmed page, including a newly created root", async () => {
  const home = makeTempRoot();
  const observer = new HarnessTopologyObserver({ homeDir: home, sources: ["codex"] });
  const cold = observer.getSnapshot();
  const ready = Promise.withResolvers<string>();
  const notifications: string[] = [];
  const release = observer.watchProjection(r => {
    if (!r) return;
    notifications.push(r);
    ready.resolve(r);
  });
  try {
    expect((await cold).totals.sources).toBe(0);
    expect(observer.committed()).toBeNull();
    expect(notifications).toEqual([]);
    writeCodexConfig(home, join(home, "project"));
    expect(await ready.promise).toBe(observer.committed()!.revision);
    expect(observer.committed()!.snapshot.totals.sources).toBe(1);
    expect(notifications).toHaveLength(1);
  } finally { release(); }
});

test("an uncovered empty page can discover a newly installed harness on demand", async () => {
  const home = makeTempRoot();
  const observer = new HarnessTopologyObserver({ homeDir: home, sources: ["claude"] });
  const state = observer as unknown as { lastScanCompletedAt: number; scanInFlight: Promise<unknown> | null };
  const first = await observer.getSnapshot();
  expect(first.totals.sources).toBe(0);
  writeClaudeTeam(home);
  state.lastScanCompletedAt = 0;
  expect(await observer.getSnapshot()).toBe(first);
  expect(state.scanInFlight).not.toBeNull();
  await state.scanInFlight;
  expect(observer.committed()!.snapshot.totals.sources).toBe(1);
});

test("team edits and removal advance the projection without scanning other harnesses", async () => {
  const root = makeTempRoot();
  const home = join(root, "home");
  const cwd = join(root, "project");
  writeClaudeTeam(home);
  writeCodexConfig(home, cwd);
  const observer = new HarnessTopologyObserver({ homeDir: home, cwd, sources: ["claude", "codex"] });
  const state = observer as unknown as {
    files?: { healthy(): boolean }; scanInFlight: Promise<unknown> | null; lastScanCompletedAt: number;
  };
  const ready = Promise.withResolvers<void>();
  const joined = Promise.withResolvers<void>();
  const removed = Promise.withResolvers<void>();
  const release = observer.watchProjection(revision => {
    if (!revision) return;
    const team = observer.committed()!.snapshot.observations.find(row => row.source === "claude-code-agent-teams");
    if (!team) removed.resolve();
    else if (team.summary.agents === 2) joined.resolve();
    else ready.resolve();
  });
  try {
    await ready.promise;
    await state.scanInFlight;
    if (!state.files?.healthy()) return;
    const initial = observer.committed()!;
    const scanned = state.lastScanCompletedAt;
    const codex = initial.snapshot.observations.find(row => row.source === "codex-subagents");
    expect(codex).toBeDefined();
    // Edit immediately after the snapshot and leave the writer open.
    // No task edit or close event can accidentally deliver this change.
    const fd = openSync(join(home, ".claude", "teams", "review-team", "config.json"), "w");
    try {
      writeFileSync(fd, teamConfig(2));
      await joined.promise;
    } finally { closeSync(fd); }
    const changed = observer.committed()!;
    expect(changed.revision).not.toBe(initial.revision);
    expect(changed.snapshot.observations.find(row => row.source === "codex-subagents")).toBe(codex);
    expect(state.lastScanCompletedAt).toBe(scanned);
    rmSync(join(home, ".claude", "teams", "review-team"), { recursive: true, force: true });
    await removed.promise;
    const last = observer.committed()!;
    expect(last.revision).not.toBe(changed.revision);
    expect(last.snapshot.observations).toHaveLength(1);
    expect(last.snapshot.observations[0]).toBe(codex);
    expect(state.lastScanCompletedAt).toBe(scanned);
  } finally { release(); }
});

test("two observers share discovery and retire it with the last reader", async () => {
  const home = makeTempRoot();
  const observer = new HarnessTopologyObserver({ homeDir: home, sources: ["codex"] });
  const ready = Promise.withResolvers<string>();
  const release = observer.watchProjection(r => { if (r) ready.resolve(r); });
  const release2 = observer.subscribe(() => {});
  const state = observer as unknown as {
    files?: { healthy(): boolean }; timer: unknown; scanInFlight: Promise<unknown> | null;
  };
  try {
    const revision = await ready.promise;
    await state.scanInFlight;
    const initial = state.files;
    const page = observer.committed()!.snapshot;
    for (let i = 0; i < 40; i++) {
      expect(await observer.getSnapshot()).toBe(page);
      expect(observer.committed()?.revision).toBe(revision);
    }
    expect(state.scanInFlight).toBeNull();
    if (initial?.healthy()) {
      expect(state.timer).toBeNull();
    } else {
      expect(state.timer).not.toBeNull();
    }
    release();
    expect(state.files).toBe(initial);
    release2();
    expect(state.timer).toBeNull();
    expect(state.files).toBeUndefined();
    expect(initial?.healthy() ?? false).toBe(false);
  } finally { release(); release2(); }
});

test("a transcript hint during a scan schedules a single follow-up and teardown cancels it", async () => {
  const { reportTranscriptChange } = await import("./tail/transcript-files.js");
  const home = makeTempRoot();
  const observer = new HarnessTopologyObserver({ homeDir: home, sources: ["codex"] });
  const ready = Promise.withResolvers<string>();
  const release = observer.watchProjection(r => { if (r) ready.resolve(r); });
  const state = observer as unknown as {
    files?: { healthy(): boolean }; timer: unknown; scanInFlight: Promise<unknown> | null; dirty: boolean;
  };
  try {
    await ready.promise;
    await state.scanInFlight;
    if (!state.files?.healthy()) {
      expect(state.timer).not.toBeNull();
      return;
    }
    reportTranscriptChange(join(home, "other", "session.jsonl"));
    expect(state.timer).toBeNull();
    const path = join(home, ".codex", "sessions", "resumed.jsonl");
    const current = observer.scan();
    for (let i = 0; i < 4; i++) reportTranscriptChange(path);
    expect(state.dirty).toBe(true);
    expect(state.timer).toBeNull();
    await current;
    const timer = state.timer;
    expect(timer).not.toBeNull();
    reportTranscriptChange(path);
    expect(state.timer).toBe(timer);
    release();
    reportTranscriptChange(path);
    expect(state.timer).toBeNull();
  } finally { release(); }
});
