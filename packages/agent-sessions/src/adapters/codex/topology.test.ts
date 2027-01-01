import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CodexRolloutWindow, CodexObservedTopologyTracker, readCodexSubagentTopology, readCodexSubagentTopologyAsync } from "./topology.ts";

const tempPaths = new Set<string>();

afterEach(() => {
  for (const path of tempPaths) {
    rmSync(path, { recursive: true, force: true });
  }
  tempPaths.clear();
});

function makeTempDir(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix));
  tempPaths.add(path);
  return path;
}

describe("CodexObservedTopologyTracker", () => {
  test("reads project and user Codex custom agent definitions", () => {
    const cwd = makeTempDir("openscout-codex-topology-project-");
    const home = makeTempDir("openscout-codex-topology-home-");
    mkdirSync(join(cwd, ".codex", "agents"), { recursive: true });
    mkdirSync(join(home, ".codex", "agents"), { recursive: true });

    writeFileSync(join(cwd, ".codex", "config.toml"), `
[agents]
max_threads = 6
max_depth = 1
`, "utf8");
    writeFileSync(join(cwd, ".codex", "agents", "reviewer.toml"), `
name = "reviewer"
description = "PR reviewer focused on correctness."
model = "gpt-5.4"
model_reasoning_effort = "high"
sandbox_mode = "read-only"
`, "utf8");
    writeFileSync(join(home, ".codex", "agents", "explorer.toml"), `
name = "explorer"
description = "Read-only explorer."
model = "gpt-5.4-mini"
`, "utf8");

    const tracker = new CodexObservedTopologyTracker({
      cwd,
      homeDir: home,
      threadId: "thread-main",
      sessionName: "Codex Main",
      now: () => new Date("2026-05-05T13:00:00.000Z"),
    });
    const topology = tracker.toTopology();

    expect(topology).toMatchObject({
      schemaVersion: "openscout.observed-harness-topology.v1",
      ownership: "harness_observed",
      source: "codex-subagents",
      observedAt: "2026-05-05T13:00:00.000Z",
    });
    expect(topology?.groups).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: "thread", name: "Codex Main" }),
      expect.objectContaining({
        kind: "agent_config",
        providerMeta: expect.objectContaining({ maxThreads: 6, maxDepth: 1 }),
      }),
    ]));
    expect(topology?.agents).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "codex-agent-definition:project:reviewer", role: "definition", model: "gpt-5.4" }),
      expect.objectContaining({ id: "codex-agent-definition:user:explorer", role: "definition", model: "gpt-5.4-mini" }),
    ]));
  });

  test("normalizes live Codex collaboration and subagent items", () => {
    const cwd = makeTempDir("openscout-codex-topology-live-");
    const tracker = new CodexObservedTopologyTracker({
      cwd,
      homeDir: cwd,
      threadId: "thread-parent",
      sessionName: "Codex Parent",
      now: () => new Date("2026-05-05T13:30:00.000Z"),
    });

    tracker.observeItem({
      type: "collabToolCall",
      id: "collab-1",
      tool: "spawn_agent",
      senderThreadId: "thread-parent",
      receiverThreadId: "thread-child",
      prompt: "Review test coverage.",
      agentStatus: "inProgress",
    }, "started");
    tracker.observeItem({
      type: "subagent",
      id: "subagent-1",
      agentId: "worker-1",
      agentName: "Worker",
      prompt: "Implement isolated patch.",
      status: "running",
    }, "completed");

    const topology = tracker.toTopology();

    expect(topology?.agents).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "codex-thread-agent:thread-parent", role: "lead" }),
      expect.objectContaining({ id: "codex-thread-agent:thread-child", role: "subagent" }),
      expect.objectContaining({ id: "codex-subagent:worker-1", name: "Worker", status: "completed" }),
    ]));
    expect(topology?.tasks).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: "codex-task:collab-1",
        title: "Review test coverage.",
        assigneeId: "codex-thread-agent:thread-child",
      }),
      expect.objectContaining({
        id: "codex-task:subagent-1",
        title: "Implement isolated patch.",
        state: "completed",
        assigneeId: "codex-subagent:worker-1",
      }),
    ]));
    expect(topology?.relationships).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: "spawned",
        fromId: "codex-thread-agent:thread-parent",
        toId: "codex-thread-agent:thread-child",
      }),
      expect.objectContaining({
        kind: "assigned_to",
        fromId: "codex-task:subagent-1",
        toId: "codex-subagent:worker-1",
      }),
    ]));
  });

  test("scans on-disk Codex session rollouts for spawn_agent trees while skipping Guardian reviews", () => {
    const home = makeTempDir("openscout-codex-rollout-home-");
    const dayDir = join(home, ".codex", "sessions", "2026", "12", "13");
    mkdirSync(dayDir, { recursive: true });

    const parentThreadId = "11111111-aaaa-bbbb-cccc-000000000001";
    const childThreadA = "22222222-aaaa-bbbb-cccc-000000000002";
    const childThreadB = "33333333-aaaa-bbbb-cccc-000000000003";
    const guardianThread = "44444444-aaaa-bbbb-cccc-000000000004";

    writeFileSync(
      join(dayDir, `rollout-2026-12-13T18-00-00-${parentThreadId}.jsonl`),
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: parentThreadId, cwd: "/work/repo", model: "gpt-5.4" },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "function_call",
            name: "spawn_agent",
            call_id: "call-a",
            arguments: JSON.stringify({
              agent_type: "explorer",
              name: "Astra Explorer",
              message: "Trace board lease renewals\nCheck epoch monotonic guard",
            }),
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call-a",
            output: JSON.stringify({ agent_id: childThreadA }),
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "function_call",
            name: "spawn_agent",
            call_id: "call-b",
            arguments: JSON.stringify({
              agent_type: "worker",
              name: "Astra Builder",
              message: "Add regression tests",
            }),
          },
        }),
      ].join("\n"),
      "utf8",
    );

    writeFileSync(
      join(dayDir, `rollout-2026-12-13T18-01-00-${childThreadA}.jsonl`),
      JSON.stringify({
        type: "session_meta",
        payload: {
          id: childThreadA,
          cwd: "/work/repo",
          model: "gpt-5.4-mini",
          source: { subagent: { thread_spawn: { parent_thread_id: parentThreadId, agent_nickname: "Astra Explorer" } } },
        },
      }) + "\n" + JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }),
      "utf8",
    );

    writeFileSync(
      join(dayDir, `rollout-2026-12-13T18-02-00-${childThreadB}.jsonl`),
      JSON.stringify({
        type: "session_meta",
        payload: {
          id: childThreadB,
          cwd: "/work/repo",
          model: "gpt-5.4",
          parent_thread_id: parentThreadId,
          agent_nickname: "Astra Verifier",
        },
      }) + "\n" + JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } }),
      "utf8",
    );

    writeFileSync(
      join(dayDir, `rollout-2026-12-13T18-03-00-${guardianThread}.jsonl`),
      JSON.stringify({
        type: "session_meta",
        payload: {
          id: guardianThread,
          thread_source: "guardian_review",
          parent_thread_id: parentThreadId,
        },
      }),
      "utf8",
    );

    const topology = readCodexSubagentTopology({
      homeDir: home,
      now: () => new Date("2026-12-13T19:00:00.000Z"),
    });

    expect(topology).not.toBeNull();
    expect(topology?.source).toBe("codex-subagents");
    expect(topology?.groups).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: `codex-subagents:${parentThreadId}`,
          kind: "subagents",
          providerMeta: expect.objectContaining({
            harness: "codex",
            parentSessionId: parentThreadId,
            subagentCount: 3,
          }),
        }),
      ]),
    );
    expect(topology?.agents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "lead", externalSessionId: parentThreadId }),
        expect.objectContaining({ role: "subagent", name: "Astra Explorer", status: "running", externalSessionId: childThreadA, model: "gpt-5.4-mini" }),
        expect.objectContaining({ role: "subagent", name: "Astra Builder", status: "running" }),
        expect.objectContaining({ role: "subagent", name: "Astra Verifier", status: "completed", externalSessionId: childThreadB }),
      ]),
    );
    for (const [child, state] of [[childThreadA, "running"], [childThreadB, "completed"]]) {
      const agent = topology?.agents.find(a => a.externalSessionId === child);
      expect(topology?.tasks.find(task => task.assigneeId === agent?.id)?.state).toBe(state);
    }
    expect(topology?.agents.some((agent) => agent.externalSessionId === guardianThread)).toBe(false);
  });

  test("async scan yields repeatedly within one rollout and matches the sync scan", async () => {
    const homeDir = makeTempDir("openscout-codex-yield-");
    const options = { homeDir, sessionsRoot: homeDir, now: () => new Date(0) };
    writeFileSync(join(homeDir, "rollout.jsonl"), [
      JSON.stringify({ type: "session_meta", payload: { id: "parent" } }),
      JSON.stringify({ type: "compacted", payload: "x".repeat(800_000) }),
      JSON.stringify({ type: "subagent", id: "worker", prompt: "After the large line" }),
    ].join("\n"));

    // Force each checkpoint to exhaust its budget, independent of machine speed.
    let time = 0;
    const clock = spyOn(performance, "now").mockImplementation(() => time += 4);
    let turns = 0;
    const tick = () => {
      turns++;
      if (turns < 3) setImmediate(tick);
    };
    setImmediate(tick);
    try {
      const result = await readCodexSubagentTopologyAsync(options);
      expect(turns).toBe(3); // More than directory discovery and a single file boundary.
      expect(result?.tasks[0]?.title).toBe("After the large line");
      expect(result).toEqual(readCodexSubagentTopology(options));
    } finally {
      clock.mockRestore();
    }
  });

  test("streams rollouts with oversized noise lines, preserves repeat-call parity, and invalidates cache on update", () => {
    const home = makeTempDir("openscout-codex-rollout-stream-");
    const dayDir = join(home, ".codex", "sessions", "2026", "12", "14");
    mkdirSync(dayDir, { recursive: true });

    const parentThreadId = "aaaaaaaa-1111-2222-3333-000000000001";
    const childThreadId = "bbbbbbbb-1111-2222-3333-000000000002";
    const hugeBlob = "Z".repeat(700 * 1024);

    const parentPath = join(dayDir, `rollout-2026-12-14T10-00-00-${parentThreadId}.jsonl`);
    writeFileSync(
      parentPath,
      [
        JSON.stringify({
          type: "session_meta",
          payload: { id: parentThreadId, cwd: "/work/stream-repo", model: "gpt-5.4" },
        }),
        JSON.stringify({
          type: "compacted",
          payload: { message: hugeBlob },
        }),
        JSON.stringify({
          type: "response_item",
          payload: { type: "reasoning", encrypted_content: hugeBlob },
        }),
        JSON.stringify({
          type: "response_item",
          payload: { type: "function_call", name: "exec_command", call_id: "call-shell", arguments: "{\"cmd\":\"ls\"}" },
        }),
        JSON.stringify({
          type: "response_item",
          payload: { type: "function_call_output", call_id: "call-shell", output: hugeBlob },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "function_call",
            name: "spawn_agent",
            call_id: "call-spawn-1",
            arguments: JSON.stringify({
              agent_type: "worker",
              name: "Stream Worker",
              message: "Verify chunked rollout scanner",
            }),
          },
        }),
        JSON.stringify({
          type: "response_item",
          payload: {
            type: "function_call_output",
            call_id: "call-spawn-1",
            output: JSON.stringify({ agent_id: childThreadId }),
          },
        }),
      ].join("\n"),
      "utf8",
    );

    const childPath = join(dayDir, `rollout-2026-12-14T10-01-00-${childThreadId}.jsonl`);
    const childBaseLines = [
      JSON.stringify({
        type: "session_meta",
        payload: {
          id: childThreadId,
          cwd: "/work/stream-repo",
          model: "gpt-5.4-mini",
          source: { subagent: { thread_spawn: { parent_thread_id: parentThreadId, agent_nickname: "Stream Worker" } } },
        },
      }),
      JSON.stringify({ type: "event_msg", payload: { type: "task_started" } }),
    ];
    writeFileSync(childPath, childBaseLines.join("\n"), "utf8");

    const fixedNow = () => new Date("2026-12-14T10:05:00.000Z");
    const first = readCodexSubagentTopology({ homeDir: home, now: fixedNow });
    const second = readCodexSubagentTopology({ homeDir: home, now: fixedNow });

    // Cached repeat call must be identical and never mutate or duplicate spawns.
    expect(second).toEqual(first);
    expect(first?.groups).toHaveLength(1);
    expect(first?.agents.find((a) => a.externalSessionId === childThreadId)?.status).toBe("running");

    // Update child rollout on disk -> cache invalidates and reflects completed status.
    writeFileSync(
      childPath,
      [
        ...childBaseLines,
        JSON.stringify({ type: "event_msg", payload: { type: "task_complete" } }),
      ].join("\n"),
      "utf8",
    );

    const third = readCodexSubagentTopology({ homeDir: home, now: fixedNow });
    expect(third?.agents.find((a) => a.externalSessionId === childThreadId)?.status).toBe("completed");
    expect(third?.agents.find((a) => a.externalSessionId === parentThreadId)?.status).toBe("completed");
  });
});

test("reuse the selected transcript window on writes and rediscover on replacement or an older timestamp", async () => {
  const homeDir = makeTempDir("openscout-codex-window-");
  const sessionsRoot = join(homeDir, ".codex", "sessions");
  mkdirSync(sessionsRoot, { recursive: true });
  const file = (n: string) => join(sessionsRoot, n + ".jsonl");
  const write = (n: string, time: number) => {
    writeFileSync(file(n), "");
    utimesSync(file(n), time, time);
  };
  write("old", 10);
  write("left", 20);
  write("right", 30);
  const rolloutWindow = new CodexRolloutWindow();
  async function page() {
    const selected: string[] = [];
    await readCodexSubagentTopologyAsync({
      homeDir, sessionsRoot, rolloutWindow, maxRolloutFiles: 2,
      onTranscript: path => { selected.push(path); },
    });
    return selected;
  }
  expect(await page()).toEqual([file("right"), file("left")]);
  write("left", 40);
  expect(await page()).toEqual([file("left"), file("right")]);
  write("right", 5);
  expect(await page()).toEqual([file("left"), file("old")]);
  rmSync(file("old"));
  expect(await page()).toEqual([file("left"), file("right")]);
});
