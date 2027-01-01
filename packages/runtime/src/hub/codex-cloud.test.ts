import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CodexCloudSource } from "../tail/codex-cloud-source.js";
import {
  attachCodexCloudSession,
  checkCodexCloudAuth,
  CodexCloudPuller,
  findCodexCloudMirrorFiles,
  parseCodexCloudExecOutput,
  parseCodexCloudListOutput,
  readCodexCloudDiff,
  readCodexCloudSessionMeta,
  resetCodexCloudStartIdempotencyCache,
  saveCodexCloudConfig,
  startCodexCloudTask,
  steerCodexCloudSession,
  type CodexCloudExecFn,
} from "./codex-cloud.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env.OPENSCOUT_HUB_CODEX_CLOUD_MIRROR_ROOT;
  resetCodexCloudStartIdempotencyCache();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Codex Cloud connector", () => {
  test("parses task list JSON and exec output URLs cleanly", () => {
    const tasks = parseCodexCloudListOutput(JSON.stringify({
      tasks: [
        {
          id: "task_abc123",
          title: "Fix cloud parser",
          status: "ready",
          url: "https://chatgpt.com/codex/tasks/task_abc123",
          environment_id: "asenvcfg_123",
          environment_label: "openscout-app",
          branch: "main",
          summary: "Fixed parser edge case.",
          files_changed: 2,
          lines_added: 14,
          lines_removed: 3,
          updated_at: "2026-12-26T20:00:00.000Z",
        },
      ],
      cursor: null,
    }));
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      id: "task_abc123",
      title: "Fix cloud parser",
      status: "ready",
      environmentId: "asenvcfg_123",
      environmentLabel: "openscout-app",
      filesChanged: 2,
    });
    expect(parseCodexCloudExecOutput("Created https://chatgpt.com/codex/tasks/task_xyz789\n", "")).toEqual({
      taskId: "task_xyz789",
      url: "https://chatgpt.com/codex/tasks/task_xyz789",
    });
  });

  test("pulls tasks, caches ready diff, and exposes transcript via CodexCloudSource", async () => {
    const home = makeTempDir("scout-codex-cloud-home-");
    const mirrorRoot = join(home, "codex-cloud");
    process.env.OPENSCOUT_HUB_CODEX_CLOUD_MIRROR_ROOT = mirrorRoot;

    saveCodexCloudConfig({ v: 1, label: "openai", defaultEnvId: "asenvcfg_demo", createdAt: new Date().toISOString() }, home);

    const updatedAt = new Date().toISOString();
    const execCommand: CodexCloudExecFn = async (_bin, args) => {
      if (args[0] === "--version") return { stdout: "codex-cli 0.162.1\n", stderr: "", exitCode: 0 };
      if (args[0] === "login") return { stdout: "Logged in using ChatGPT\n", stderr: "", exitCode: 0 };
      if (args[1] === "list") {
        return {
          stdout: JSON.stringify({
            tasks: [{
              id: "task_ready01",
              title: "Add health check",
              status: "ready",
              url: "https://chatgpt.com/codex/tasks/task_ready01",
              environment_id: "asenvcfg_demo",
              environment_label: "scout-platform",
              branch: "main",
              summary: "Added /healthz endpoint.\n<oai-mem-citation>\n<citation_entries>prior</citation_entries>\n</oai-mem-citation>",
              files_changed: 1,
              lines_added: 8,
              lines_removed: 0,
              updated_at: updatedAt,
            }],
            cursor: null,
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[1] === "diff") {
        return {
          stdout: "diff --git a/health.ts b/health.ts\n--- a/health.ts\n+++ b/health.ts\n@@ -1 +1,2 @@\n+export const ok = true;\n",
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: "", stderr: "unexpected command", exitCode: 1 };
    };

    const auth = await checkCodexCloudAuth({ home, execCommand });
    expect(auth.loggedIn).toBe(true);

    const puller = new CodexCloudPuller({ home, mirrorRoot, execCommand });
    const summary = await puller.pullOnce();
    expect(summary.error).toBeUndefined();
    expect(summary.listed).toBe(1);
    expect(summary.changed).toBe(1);
    expect(summary.appended).toBe(3);

    // Second pull with identical task produces zero duplicate events.
    const second = await puller.pullOnce();
    expect(second.changed).toBe(0);
    expect(second.appended).toBe(0);

    const files = findCodexCloudMirrorFiles("task_ready01", { mirrorRoot });
    expect(files).not.toBeNull();
    const meta = readCodexCloudSessionMeta(files!.metaPath);
    expect(meta?.title).toBe("Add health check");
    expect(meta?.environmentLabel).toBe("scout-platform");

    const diff = await readCodexCloudDiff("task_ready01", { home, mirrorRoot, execCommand });
    expect(diff.ok).toBe(true);
    if (diff.ok) {
      expect(diff.cached).toBe(true);
      expect(diff.diff).toContain("export const ok = true;");
    }

    const discovered = await CodexCloudSource.discoverTranscripts([], "shallow");
    expect(discovered).toHaveLength(1);
    expect(discovered[0]).toMatchObject({
      source: "codex-cloud",
      sessionId: "task_ready01",
      project: "scout-platform",
      title: "Add health check",
      status: "idle",
    });

    const lines = readFileSync(files!.eventsPath, "utf8").trim().split("\n");
    const parsed = lines
      .map((line) => CodexCloudSource.parseLine(line, {
        process: { pid: -1, ppid: 0, command: "codex-cloud transcript", etime: "0", cwd: null, harness: "unattributed", parentChain: [], source: "codex-cloud" },
        transcript: discovered[0]!,
      }))
      .filter(Boolean);
    expect(parsed.map((event) => event!.kind)).toEqual(["prompt", "assistant", "tool_result"]);
    expect(parsed[1]?.summary).toBe("Added /healthz endpoint.");
  });

  test("starts a Codex Cloud task via codex cloud exec and immediately mirrors initial prompt", async () => {
    const home = makeTempDir("scout-codex-cloud-start-");
    const mirrorRoot = join(home, "codex-cloud");
    saveCodexCloudConfig({ v: 1, label: "openai", defaultEnvId: "asenvcfg_main", createdAt: new Date().toISOString() }, home);

    const seenArgs: string[][] = [];
    const execCommand: CodexCloudExecFn = async (_bin, args) => {
      if (args[0] === "--version") return { stdout: "codex-cli 0.162.1\n", stderr: "", exitCode: 0 };
      seenArgs.push(args);
      return {
        stdout: "Submitted task https://chatgpt.com/codex/tasks/task_live99\n",
        stderr: "",
        exitCode: 0,
      };
    };

    const result = await startCodexCloudTask({
      prompt: "Audit rate limiting middleware",
      branch: "feat/audit",
      home,
      mirrorRoot,
      execCommand,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.taskId).toBe("task_live99");
      expect(result.envId).toBe("asenvcfg_main");
    }
    expect(seenArgs[0]).toEqual(["cloud", "exec", "--env", "asenvcfg_main", "--branch", "feat/audit", "Audit rate limiting middleware"]);
    const mirror = findCodexCloudMirrorFiles("task_live99", { mirrorRoot });
    expect(mirror).not.toBeNull();
    expect(readCodexCloudSessionMeta(mirror!.metaPath)?.status).toBe("in_progress");
  });

  test("starts and steers live multi-turn Codex Cloud threads on codex 0.180+ without requiring --env", async () => {
    const home = makeTempDir("scout-codex-cloud-180-");
    const mirrorRoot = join(home, "codex-cloud");
    const seenArgs: string[][] = [];
    const execCommand: CodexCloudExecFn = async (_bin, args) => {
      if (args[0] === "--version") return { stdout: "codex-cli 0.180.0\n", stderr: "", exitCode: 0 };
      seenArgs.push(args);
      if (args[0] === "exec" && args[1] === "--cloud") {
        return {
          stdout: [
            JSON.stringify({ type: "thread.started", thread_id: "6b3083a6-5bc8-83e9-89ab-c57191a880e3" }),
            JSON.stringify({ type: "turn.started" }),
            JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: "CODEX-CLOUD-OK" } }),
            JSON.stringify({ type: "turn.completed" }),
          ].join("\n") + "\n",
          stderr: "",
          exitCode: 0,
        };
      }
      if (args[0] === "exec" && args[1] === "resume") {
        return {
          stdout: [
            JSON.stringify({ type: "thread.started", thread_id: "6b3083a6-5bc8-83e9-89ab-c57191a880e3" }),
            JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: "CODEX-CLOUD-FOLLOWUP-OK" } }),
            JSON.stringify({ type: "turn.completed" }),
          ].join("\n") + "\n",
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: "", stderr: "unexpected", exitCode: 1 };
    };

    const created = await startCodexCloudTask({
      prompt: "Reply with CODEX-CLOUD-OK",
      home,
      mirrorRoot,
      execCommand,
    });
    expect(created.ok).toBe(true);
    if (created.ok) {
      expect(created.taskId).toBe("6b3083a6-5bc8-83e9-89ab-c57191a880e3");
      expect(created.reply).toBe("CODEX-CLOUD-OK");
    }
    expect(seenArgs[0]).toEqual(["exec", "--cloud", "--skip-git-repo-check", "--json", "Reply with CODEX-CLOUD-OK"]);

    const steered = await steerCodexCloudSession("6b3083a6-5bc8-83e9-89ab-c57191a880e3", "Follow up now", {
      home,
      mirrorRoot,
      execCommand,
    });
    expect(steered.ok).toBe(true);
    if (steered.ok) expect(steered.reply).toBe("CODEX-CLOUD-FOLLOWUP-OK");
    expect(seenArgs[1]).toEqual(["exec", "resume", "--cloud", "6b3083a6-5bc8-83e9-89ab-c57191a880e3", "--skip-git-repo-check", "--json", "Follow up now"]);
  });

  test("deduplicates slow in-flight and post-completion cloud start retries by idempotencyKey without duplicate launches", async () => {
    const home = makeTempDir("scout-codex-cloud-idem-");
    const mirrorRoot = join(home, "codex-cloud");
    let launchInvocations = 0;
    let releaseFirstStart!: () => void;
    const slowStartGate = new Promise<void>((resolve) => {
      releaseFirstStart = resolve;
    });
    let failLaunch = false;

    const execCommand: CodexCloudExecFn = async (_bin, args) => {
      if (args[0] === "--version") return { stdout: "codex-cli 0.180.0\n", stderr: "", exitCode: 0 };
      if (args[0] === "exec" && args[1] === "--cloud") {
        launchInvocations += 1;
        const callNumber = launchInvocations;
        if (callNumber === 1) {
          await slowStartGate;
        }
        if (failLaunch) {
          return { stdout: "", stderr: "temporary network failure", exitCode: 1 };
        }
        return {
          stdout: [
            JSON.stringify({ type: "thread.started", thread_id: `thread_cloud_${callNumber}` }),
            JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text: `STARTED-${callNumber}` } }),
            JSON.stringify({ type: "turn.completed" }),
          ].join("\n") + "\n",
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: "", stderr: "unexpected", exitCode: 1 };
    };

    // 1) Slow in-flight retry with matching idempotencyKey / requestId shares the single cloud start
    const first = startCodexCloudTask({
      prompt: "Investigate flaky stream test",
      idempotencyKey: "cloud_start_1",
      home,
      mirrorRoot,
      execCommand,
    });
    await Bun.sleep(5);
    const retryStartedIds: string[] = [];
    const inFlightRetry = startCodexCloudTask({
      onSessionStarted: (threadId) => { retryStartedIds.push(threadId); },
      prompt: "Investigate flaky stream test",
      requestId: "cloud_start_1",
      home,
      mirrorRoot,
      execCommand,
    });
    const inFlightConflict = await startCodexCloudTask({
      prompt: "Different prompt reusing key",
      idempotencyKey: "cloud_start_1",
      home,
      mirrorRoot,
      execCommand,
    });
    expect(inFlightConflict).toMatchObject({ ok: false, code: "idempotency_key_conflict", httpStatus: 409 });

    releaseFirstStart();
    const [firstRes, retryRes] = await Promise.all([first, inFlightRetry]);
    expect(firstRes).toMatchObject({ ok: true, taskId: "thread_cloud_1", reply: "STARTED-1" });
    expect(retryRes).toEqual(firstRes);
    expect(retryStartedIds).toEqual(["thread_cloud_1"]);
    expect(launchInvocations).toBe(1);

    // 2) Post-completion retry returns existing cloud session without spawning a second CLI run
    const postRetry = await startCodexCloudTask({
      prompt: "Investigate flaky stream test",
      idempotencyKey: "cloud_start_1",
      home,
      mirrorRoot,
      execCommand,
    });
    expect(postRetry).toEqual(firstRes);
    expect(launchInvocations).toBe(1);

    // 3) Invalid idempotency key fails closed without spawning
    const badKey = await startCodexCloudTask({
      prompt: "Investigate flaky stream test",
      idempotencyKey: "invalid key\nnewline",
      home,
      mirrorRoot,
      execCommand,
    });
    expect(badKey).toMatchObject({ ok: false, code: "invalid_idempotency_key", httpStatus: 400 });
    expect(launchInvocations).toBe(1);

    // 4) Distinct idempotencyKey launches a new cloud session normally
    const distinct = await startCodexCloudTask({
      prompt: "Run second independent cloud task",
      idempotencyKey: "cloud_start_2",
      home,
      mirrorRoot,
      execCommand,
    });
    expect(distinct).toMatchObject({ ok: true, taskId: "thread_cloud_2", reply: "STARTED-2" });
    expect(launchInvocations).toBe(2);

    // 5) Failed start is not cached permanently, allowing retry with the same key to recover
    failLaunch = true;
    const failed = await startCodexCloudTask({
      prompt: "Recoverable cloud task",
      idempotencyKey: "cloud_start_3",
      home,
      mirrorRoot,
      execCommand,
    });
    expect(failed).toMatchObject({ ok: false, code: "exec_failed", httpStatus: 502 });
    expect(launchInvocations).toBe(3);

    failLaunch = false;
    const recovered = await startCodexCloudTask({
      prompt: "Recoverable cloud task",
      idempotencyKey: "cloud_start_3",
      home,
      mirrorRoot,
      execCommand,
    });
    expect(recovered).toMatchObject({ ok: true, taskId: "thread_cloud_4", reply: "STARTED-4" });
    expect(launchInvocations).toBe(4);
  });

  test("returnOnThreadStarted resolves immediately on thread.started and mirrors Turn 1 completion without duplicating prompt", async () => {
    const root = makeTempDir("codex-cloud-stream-");
    const home = join(root, "home-stream");
    const mirrorRoot = join(root, "mirror-stream");
    let finishTurn!: () => void;
    const turnGate = new Promise<void>((resolve) => { finishTurn = resolve; });

    const execCommand: CodexCloudExecFn = async (_bin, args, opts) => {
      if (args[0] === "--version") return { stdout: "codex-cli 0.180.0\n", stderr: "", exitCode: 0 };
      const startedLine = JSON.stringify({ type: "thread.started", thread_id: "7c4094b7-6cd9-83e9-89ab-c57191a880f4" });
      opts?.onStdoutLine?.(startedLine);
      await turnGate;
      return {
        stdout: [
          startedLine,
          JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "agent_message", text: "STREAMED-REPLY-OK" } }),
          JSON.stringify({ type: "turn.completed" }),
        ].join("\n") + "\n",
        stderr: "",
        exitCode: 0,
      };
    };

    const created = await startCodexCloudTask({
      prompt: "Run fast redirect test",
      model: "gpt-5.3-codex",
      home,
      mirrorRoot,
      execCommand,
      returnOnThreadStarted: true,
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.taskId).toBe("7c4094b7-6cd9-83e9-89ab-c57191a880f4");

    const mirrorEarly = findCodexCloudMirrorFiles(created.taskId, { mirrorRoot });
    expect(mirrorEarly).not.toBeNull();
    const metaEarly = readCodexCloudSessionMeta(mirrorEarly!.metaPath);
    expect(metaEarly?.status).toBe("running");
    expect(metaEarly?.origin).toBe("scout");
    expect(metaEarly?.model).toBe("gpt-5.3-codex");

    finishTurn();
    await new Promise((resolve) => setTimeout(resolve, 25));

    const metaFinal = readCodexCloudSessionMeta(mirrorEarly!.metaPath);
    expect(metaFinal?.status).toBe("idle");
    expect(metaFinal?.summary).toBe("STREAMED-REPLY-OK");
    const lines = readFileSync(mirrorEarly!.eventsPath, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { type?: string });
    expect(lines.filter((line) => line.type === "user.message")).toHaveLength(1);
    expect(lines.some((line) => line.type === "item.completed")).toBe(true);
  });

  test("attachCodexCloudSession mirrors external UUID/URL as external and preserves scout origin if already mirrored", async () => {
    const root = makeTempDir("codex-cloud-attach-");
    const home = join(root, "home-attach");
    const mirrorRoot = join(root, "mirror-attach");

    const attached = attachCodexCloudSession("https://chatgpt.com/codex/tasks/8d5105c8-7de0-83e9-89ab-c57191a880a5", {
      home,
      mirrorRoot,
    });
    expect(attached.ok).toBe(true);
    if (attached.ok) {
      expect(attached.sessionId).toBe("8d5105c8-7de0-83e9-89ab-c57191a880a5");
      expect(attached.sessionRef).toBe("session:codex-cloud:8d5105c8-7de0-83e9-89ab-c57191a880a5");
      expect(attached.origin).toBe("external");
      expect(attached.alreadyAttached).toBe(false);
    }
    const mirror = findCodexCloudMirrorFiles("8d5105c8-7de0-83e9-89ab-c57191a880a5", { mirrorRoot });
    expect(mirror).not.toBeNull();
    expect(readCodexCloudSessionMeta(mirror!.metaPath)?.origin).toBe("external");

    const repeat = attachCodexCloudSession("session:codex-cloud:8d5105c8-7de0-83e9-89ab-c57191a880a5", {
      home,
      mirrorRoot,
    });
    expect(repeat.ok).toBe(true);
    if (repeat.ok) expect(repeat.alreadyAttached).toBe(true);

    const invalid = attachCodexCloudSession("not a valid id!!", { home, mirrorRoot });
    expect(invalid.ok).toBe(false);

    for (const bad of ["hello", "sesn_123", "session:managed-agents:sesn_bad", "session:claude:abc"]) {
      const rejected = attachCodexCloudSession(bad, { home, mirrorRoot });
      expect(rejected.ok).toBe(false);
      if (!rejected.ok) expect(rejected.httpStatus).toBe(400);
    }

    const badLabel = attachCodexCloudSession("9e6216d9-8ef1-83e9-89ab-c57191a880b6", {
      home,
      mirrorRoot,
      label: "../escape",
    });
    expect(badLabel.ok).toBe(false);
    expect(findCodexCloudMirrorFiles("9e6216d9-8ef1-83e9-89ab-c57191a880b6", { mirrorRoot })).toBeNull();
  });
});
