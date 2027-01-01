import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSessionBriefRead } from "../broker-session-brief-read.js";
import { resetTailThinkingModeCache } from "../user-config.js";
import { ClaudeSource } from "./claude-source.js";
import { CodexSource } from "./codex-source.js";
import { CursorSource } from "./cursor-source.js";
import { DevinSource } from "./devin-source.js";
import { isTailNoiseEvent } from "./display.js";
import { GrokSource } from "./grok-source.js";
import { KimiSource } from "./kimi-source.js";
import { OpenCodeSource } from "./opencode-source.js";
import { PiSource } from "./pi-source.js";
import { __testing as tail } from "./service.js";
import { parsedEventsToArray, type DiscoveredProcess, type DiscoveredTranscript, type TailContext } from "./types.js";

const originalClaudeRoot = process.env.OPENSCOUT_TAIL_CLAUDE_PROJECTS_ROOT;
const originalCodexRoot = process.env.OPENSCOUT_TAIL_CODEX_SESSIONS_ROOT;
const originalCursorRoot = process.env.OPENSCOUT_TAIL_CURSOR_PROCESS_MONITOR_ROOT;
const originalGrokRoot = process.env.OPENSCOUT_TAIL_GROK_SESSIONS_ROOT;
const originalKimiRoot = process.env.OPENSCOUT_TAIL_KIMI_SESSIONS_ROOT;
const originalOpenCodeRoot = process.env.OPENSCOUT_TAIL_OPENCODE_STORAGE_ROOT;
const originalOpenCodeMessages = process.env.OPENSCOUT_TAIL_OPENCODE_MESSAGES_PER_SESSION;
const originalPiRoot = process.env.OPENSCOUT_TAIL_PI_SESSIONS_ROOT;
const originalDevinRoot = process.env.OPENSCOUT_TAIL_DEVIN_TRANSCRIPTS_ROOT;
const originalDevinDb = process.env.OPENSCOUT_TAIL_DEVIN_SESSIONS_DB;
const originalWindow = process.env.OPENSCOUT_TAIL_DISCOVERY_WINDOW_MS;
const originalLimit = process.env.OPENSCOUT_TAIL_DISCOVERY_LIMIT;

let tempRoot = "";

function restoreEnv(): void {
  if (originalClaudeRoot === undefined) delete process.env.OPENSCOUT_TAIL_CLAUDE_PROJECTS_ROOT;
  else process.env.OPENSCOUT_TAIL_CLAUDE_PROJECTS_ROOT = originalClaudeRoot;
  if (originalCodexRoot === undefined) delete process.env.OPENSCOUT_TAIL_CODEX_SESSIONS_ROOT;
  else process.env.OPENSCOUT_TAIL_CODEX_SESSIONS_ROOT = originalCodexRoot;
  if (originalCursorRoot === undefined) delete process.env.OPENSCOUT_TAIL_CURSOR_PROCESS_MONITOR_ROOT;
  else process.env.OPENSCOUT_TAIL_CURSOR_PROCESS_MONITOR_ROOT = originalCursorRoot;
  if (originalGrokRoot === undefined) delete process.env.OPENSCOUT_TAIL_GROK_SESSIONS_ROOT;
  else process.env.OPENSCOUT_TAIL_GROK_SESSIONS_ROOT = originalGrokRoot;
  if (originalKimiRoot === undefined) delete process.env.OPENSCOUT_TAIL_KIMI_SESSIONS_ROOT;
  else process.env.OPENSCOUT_TAIL_KIMI_SESSIONS_ROOT = originalKimiRoot;
  if (originalOpenCodeRoot === undefined) delete process.env.OPENSCOUT_TAIL_OPENCODE_STORAGE_ROOT;
  else process.env.OPENSCOUT_TAIL_OPENCODE_STORAGE_ROOT = originalOpenCodeRoot;
  if (originalOpenCodeMessages === undefined) delete process.env.OPENSCOUT_TAIL_OPENCODE_MESSAGES_PER_SESSION;
  else process.env.OPENSCOUT_TAIL_OPENCODE_MESSAGES_PER_SESSION = originalOpenCodeMessages;
  if (originalPiRoot === undefined) delete process.env.OPENSCOUT_TAIL_PI_SESSIONS_ROOT;
  else process.env.OPENSCOUT_TAIL_PI_SESSIONS_ROOT = originalPiRoot;
  if (originalDevinRoot === undefined) delete process.env.OPENSCOUT_TAIL_DEVIN_TRANSCRIPTS_ROOT;
  else process.env.OPENSCOUT_TAIL_DEVIN_TRANSCRIPTS_ROOT = originalDevinRoot;
  if (originalDevinDb === undefined) delete process.env.OPENSCOUT_TAIL_DEVIN_SESSIONS_DB;
  else process.env.OPENSCOUT_TAIL_DEVIN_SESSIONS_DB = originalDevinDb;
  if (originalWindow === undefined) delete process.env.OPENSCOUT_TAIL_DISCOVERY_WINDOW_MS;
  else process.env.OPENSCOUT_TAIL_DISCOVERY_WINDOW_MS = originalWindow;
  if (originalLimit === undefined) delete process.env.OPENSCOUT_TAIL_DISCOVERY_LIMIT;
  else process.env.OPENSCOUT_TAIL_DISCOVERY_LIMIT = originalLimit;
}

function makeProcess(source: string, cwd: string): DiscoveredProcess {
  return {
    pid: 123,
    ppid: 1,
    command: `${source} app-server`,
    etime: "01:00",
    cwd,
    harness: "scout-managed",
    parentChain: [],
    source,
  };
}

function makeContext(source: string, transcript: DiscoveredTranscript): TailContext {
  return {
    process: makeProcess(source, transcript.cwd ?? "/tmp/project"),
    transcript,
    transcriptPath: transcript.transcriptPath,
    lineOffset: 7,
  };
}

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "openscout-tail-sources-"));
  process.env.OPENSCOUT_TAIL_CLAUDE_PROJECTS_ROOT = join(tempRoot, "claude-projects");
  process.env.OPENSCOUT_TAIL_CODEX_SESSIONS_ROOT = join(tempRoot, "codex-sessions");
  process.env.OPENSCOUT_TAIL_CURSOR_PROCESS_MONITOR_ROOT = join(tempRoot, "cursor-process-monitor");
  process.env.OPENSCOUT_TAIL_GROK_SESSIONS_ROOT = join(tempRoot, "grok-sessions");
  process.env.OPENSCOUT_TAIL_KIMI_SESSIONS_ROOT = join(tempRoot, "kimi-sessions");
  process.env.OPENSCOUT_TAIL_OPENCODE_STORAGE_ROOT = join(tempRoot, "opencode-storage");
  process.env.OPENSCOUT_TAIL_OPENCODE_MESSAGES_PER_SESSION = "10";
  process.env.OPENSCOUT_TAIL_DISCOVERY_WINDOW_MS = String(60 * 60 * 1000);
  process.env.OPENSCOUT_TAIL_DISCOVERY_LIMIT = "20";
  process.env.OPENSCOUT_TAIL_PI_SESSIONS_ROOT = join(tempRoot, "pi-sessions");
  process.env.OPENSCOUT_TAIL_DEVIN_TRANSCRIPTS_ROOT = join(tempRoot, "devin-cli", "transcripts");
  process.env.OPENSCOUT_TAIL_DEVIN_SESSIONS_DB = join(tempRoot, "devin-cli", "sessions.db");
});

afterEach(() => {
  rmSync(tempRoot, { recursive: true, force: true });
  restoreEnv();
});

describe("tail transcript sources", () => {
  test("a saved Claude session stays readable after it ages out of hot discovery", async () => {
    const root = process.env.OPENSCOUT_TAIL_CLAUDE_PROJECTS_ROOT!;
    const previousMirror = process.env.OPENSCOUT_HUB_CLAUDE_MIRROR_ROOT;
    process.env.OPENSCOUT_HUB_CLAUDE_MIRROR_ROOT = join(tempRoot, "absent-mirror");
    const folder = join(root, "-example");
    const path = join(folder, "saved-review.jsonl");
    mkdirSync(folder, { recursive: true });
    writeFileSync(path, JSON.stringify({ type: "user", sessionId: "saved-review", message: { content: "Review the frame" } }) + "\n");
    const refresh = () => tail.refreshDiscovery([{ ...ClaudeSource, discoverProcesses: () => [] }]);
    const peek = createSessionBriefRead({ nodeId: "local" });
    const url = new URL("http://local/v1/observed-sessions/brief?nodeId=local&harness=claude&nativeSessionId=saved-review");
    try {
      await refresh();
      expect((await peek(url)).status).toBe(200);
      utimesSync(path, new Date(0), new Date(0));
      await refresh();
      expect(await peek(url)).toMatchObject({ status: 200, body: { goal: "Review the frame" } });

      rmSync(root, { recursive: true });
      expect((await refresh()).readStatus?.sources[0]?.availability).toBe("available"); // No install.
      writeFileSync(root, "not a directory");
      expect((await refresh()).readStatus?.sources[0]?.availability).toBe("unavailable");
      expect(await peek(url)).toMatchObject({ status: 503, body: { hint: expect.stringContaining("claude: unavailable") } });
    } finally {
      tail.resetDiscovery();
      tail.clearWatchers();
      if (previousMirror === undefined) delete process.env.OPENSCOUT_HUB_CLAUDE_MIRROR_ROOT;
      else process.env.OPENSCOUT_HUB_CLAUDE_MIRROR_ROOT = previousMirror;
    }
  });

  test.each([0, 300_000])("refreshes a header-only Claude transcript with a later cwd (header bytes %i)", async (padding) => {
    const cwd = "/example/worktrees/my-project";
    const projectDir = join(process.env.OPENSCOUT_TAIL_CLAUDE_PROJECTS_ROOT!, cwd.replace(/\//g, "-"));
    mkdirSync(projectDir, { recursive: true });
    const path = join(projectDir, "late-cwd.jsonl");
    writeFileSync(path, JSON.stringify({ type: "last-prompt", lastPrompt: "x".repeat(padding) }) + "\n");
    const early = (await ClaudeSource.discoverTranscripts([]))[0]!;
    expect(early.cwd).toBeNull();

    const record = { type: "user", cwd, sessionId: "late-cwd", timestamp: "2026-04-27T15:00:00Z", message: { content: "hello" } };
    appendFileSync(path, JSON.stringify(record) + "\n");
    // A running watcher learns cwd without waiting for rediscovery.
    const event = ClaudeSource.parseLine(JSON.stringify(record), makeContext("claude", early));
    expect(event?.cwd).toBe(cwd);
    expect(early.cwd).toBe(cwd);
    expect((await ClaudeSource.discoverTranscripts([]))[0]?.cwd).toBe(cwd);
    // Keep learned metadata after it has aged out of both bounded reads.
    appendFileSync(path, JSON.stringify({ type: "last-prompt", lastPrompt: "x".repeat(600_000) }) + "\n");
    expect((await ClaudeSource.discoverTranscripts([]))[0]?.cwd).toBe(cwd);
  });


  test("a Claude session keeps its first recorded folder after the agent changes directory", async () => {
    const cwd = "/example/repo";
    const projectDir = join(process.env.OPENSCOUT_TAIL_CLAUDE_PROJECTS_ROOT!, "-example-repo");
    mkdirSync(projectDir, { recursive: true });
    const path = join(projectDir, "moves.jsonl");
    const record = (dir: string, at: string) =>
      JSON.stringify({ type: "user", cwd: dir, sessionId: "moves", timestamp: at, message: { content: "hello" } });
    writeFileSync(path, record(cwd, "2026-04-27T15:00:00Z") + "\n");
    const transcript = (await ClaudeSource.discoverTranscripts([]))[0]!;
    expect(transcript.cwd).toBe(cwd);

    const later = record(`${cwd}/packages/web`, "2026-04-27T15:00:01Z");
    appendFileSync(path, later + "\n");
    const event = ClaudeSource.parseLine(later, makeContext("claude", transcript));
    expect([event?.cwd, event?.project]).toEqual([cwd, "repo"]);
    expect([transcript.cwd, transcript.project]).toEqual([cwd, "repo"]);
  });

  test("a Claude child agent working in a subfolder keeps its parent session's folder", async () => {
    const projectDir = join(process.env.OPENSCOUT_TAIL_CLAUDE_PROJECTS_ROOT!, "-example-app");
    const subagentsDir = join(projectDir, "parent-session", "subagents");
    mkdirSync(subagentsDir, { recursive: true });
    writeFileSync(join(projectDir, "parent-session.jsonl"), JSON.stringify({
      type: "user", cwd: "/example/app", sessionId: "parent-session",
      timestamp: "2026-04-27T15:00:00Z", message: { content: "hello" },
    }) + "\n");
    const own = JSON.stringify({
      type: "assistant", cwd: "/example/app/apps/macos", agentId: "child1",
      timestamp: "2026-04-27T15:00:02Z", message: { content: [{ type: "text", text: "working" }] },
    });
    writeFileSync(join(subagentsDir, "agent-child1.jsonl"), own + "\n");

    const child = (await ClaudeSource.discoverTranscripts([])).find((entry) => entry.subagentId === "child1")!;
    expect([child.parentSessionId, child.cwd, child.project]).toEqual(["parent-session", "/example/app", "app"]);
    expect(ClaudeSource.parseLine(own, makeContext("claude", child))?.cwd).toBe("/example/app");
  });

  test("discovers and parses Claude transcript files without process discovery", async () => {
    const projectDir = join(process.env.OPENSCOUT_TAIL_CLAUDE_PROJECTS_ROOT!, "-Users-guest-dev-openscout");
    mkdirSync(projectDir, { recursive: true });
    const transcriptPath = join(projectDir, "claude-session.jsonl");
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          type: "system",
          timestamp: "2026-04-27T15:00:00.000Z",
          session_id: "claude-session",
          cwd: "/Users/guest/dev/openscout",
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: "2026-04-27T15:00:01.000Z",
          message: { content: [{ type: "text", text: "hello from claude" }] },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const transcripts = (await ClaudeSource.discoverTranscripts([]));
    expect(transcripts).toHaveLength(1);
    expect(transcripts[0]?.cwd).toBe("/Users/guest/dev/openscout");
    expect(transcripts[0]?.sessionId).toBe("claude-session");
    expect(transcripts[0]?.lastEventAt).toBe(Date.parse("2026-04-27T15:00:01.000Z"));
    expect(transcripts[0]?.mtimeMs).toBeGreaterThan(transcripts[0]?.lastEventAt ?? 0);

    const event = ClaudeSource.parseLine(
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-04-27T15:00:01.000Z",
        message: { id: "msg-1", content: [{ type: "text", text: "hello from claude" }] },
      }),
      makeContext("claude", transcripts[0]!),
    );
    expect(event?.source).toBe("claude");
    expect(event?.sessionId).toBe("claude-session");
    expect(event?.kind).toBe("assistant");
    expect(event?.summary).toBe("hello from claude");
  });

  test("splits a Claude user turn into the operator's words and Claude Code's markup", () => {
    const transcript: DiscoveredTranscript = {
      source: "claude",
      transcriptPath: "/tmp/claude/prompt.jsonl",
      sessionId: "claude-prompt",
      cwd: "/work/project",
      project: "openscout",
      harness: "unattributed",
      mtimeMs: Date.now(),
      size: 100,
    };
    const notice = ClaudeSource.parseLine(
      JSON.stringify({
        type: "user",
        timestamp: "2026-10-20T15:00:00.000Z",
        message: { content: "<task-notification>\n<task-id>b2akh</task-id>\n<status>completed</status>\n<summary>Background command \"Start the studio\" completed (exit code 0)</summary>\n</task-notification>" },
      }),
      makeContext("claude", transcript),
    );
    expect(notice?.kind).toBe("user");
    expect(notice?.summary).toBe('Background command "Start the studio" completed (exit code 0)');
    expect(notice?.prompt?.harnessOnly).toBe(true);
    expect(notice?.prompt?.parts).toEqual([{
      kind: "notice",
      source: "task",
      status: "completed",
      summary: 'Background command "Start the studio" completed (exit code 0)',
      title: "Start the studio",
      refs: { taskId: "b2akh" },
    }]);

    const words = ClaudeSource.parseLine(
      JSON.stringify({
        type: "user",
        timestamp: "2026-10-20T15:00:01.000Z",
        message: { content: [{ type: "text", text: "<system-reminder>be brief</system-reminder>\nMake it full width." }] },
      }),
      makeContext("claude", transcript),
    );
    expect(words?.summary).toBe("Make it full width.");
    expect(words?.prompt?.words).toBe("Make it full width.");
    expect(words?.prompt?.parts.map((part) => part.kind)).toEqual(["context", "words"]);

    const meta = ClaudeSource.parseLine(
      JSON.stringify({
        type: "user",
        isMeta: true,
        timestamp: "2026-10-20T15:00:02.000Z",
        message: { content: [{ type: "text", text: "# /commit - Git Commit and Push" }] },
      }),
      makeContext("claude", transcript),
    );
    expect(meta?.prompt?.harnessOnly).toBe(true);
  });

  test("drops Claude lines without a parseable timestamp during replay", () => {
    const transcript = {
      source: "claude" as const,
      transcriptPath: "/tmp/claude/no-ts.jsonl",
      sessionId: "claude-no-ts",
      cwd: "/Users/guest/dev/openscout",
      project: "openscout",
      harness: "unattributed" as const,
      mtimeMs: Date.now(),
      size: 100,
    };
    const event = ClaudeSource.parseLine(
      JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "ghost" }] } }),
      makeContext("claude", transcript),
    );
    expect(event).toBeNull();
  });

  test("uses transcript mtime to render timestamp-less Claude child-agent records", () => {
    const transcript: DiscoveredTranscript = {
      source: "claude",
      transcriptPath: "/tmp/claude/subagents/agent-worker123.jsonl",
      sessionId: "worker123",
      parentSessionId: "claude-parent",
      subagentId: "worker123",
      cwd: "/Users/guest/dev/openscout",
      project: "openscout",
      harness: "unattributed",
      mtimeMs: 1_700_000_000_000,
      size: 100,
    };

    const event = ClaudeSource.parseLine(
      JSON.stringify({
        type: "assistant",
        agentId: "worker123",
        message: { content: [{ type: "text", text: "I found the component." }] },
      }),
      makeContext("claude", transcript),
    );

    expect(event).toEqual(expect.objectContaining({
      sessionId: "worker123",
      kind: "assistant",
      summary: "I found the component.",
      ts: 1_700_000_000_007,
    }));
  });

  test("discovers active Claude child-agent transcripts separately from their parent session", async () => {
    const projectDir = join(process.env.OPENSCOUT_TAIL_CLAUDE_PROJECTS_ROOT!, "-Users-guest-dev-openscout");
    const subagentsDir = join(projectDir, "claude-session", "subagents");
    const workflowDir = join(subagentsDir, "workflows", "wf_fixture");
    mkdirSync(workflowDir, { recursive: true });
    const transcriptPath = join(projectDir, "claude-session.jsonl");
    writeFileSync(
      transcriptPath,
      JSON.stringify({
        type: "system",
        timestamp: "2026-04-27T15:00:00.000Z",
        session_id: "claude-session",
        cwd: "/Users/guest/dev/openscout",
      }) + "\n",
      "utf8",
    );
    writeFileSync(
      join(workflowDir, "journal.jsonl"),
      [
        JSON.stringify({ type: "started", agentId: "a111" }),
        JSON.stringify({ type: "result", agentId: "a111", result: { ok: true } }),
      ].join("\n") + "\n",
      "utf8",
    );
    writeFileSync(
      join(subagentsDir, "agent-worker123.jsonl"),
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-04-27T15:00:02.000Z",
        agentId: "worker123",
        message: { content: [{ type: "text", text: "working" }] },
      }) + "\n",
      "utf8",
    );

    const transcripts = (await ClaudeSource.discoverTranscripts([]));
    expect(transcripts.map((transcript) => transcript.sessionId).sort()).toEqual(["claude-session", "worker123"]);
    expect(transcripts).toContainEqual(expect.objectContaining({
      sessionId: "worker123",
      parentSessionId: "claude-session",
      subagentId: "worker123",
      cwd: "/Users/guest/dev/openscout",
    }));
    expect(transcripts.some((transcript) => transcript.transcriptPath.endsWith("journal.jsonl"))).toBe(false);
  });

  test("discovers Kimi main and subagent wire logs and parses their activity", () => {
    const sessionId = "session_c77b8954-a27a-46ff-8470-887dbb81066d";
    const sessionDir = join(process.env.OPENSCOUT_TAIL_KIMI_SESSIONS_ROOT!, "wd_openscout_bcafead09134", sessionId);
    const mainDir = join(sessionDir, "agents", "main");
    const subagentDir = join(sessionDir, "agents", "agent-0");
    mkdirSync(mainDir, { recursive: true });
    mkdirSync(subagentDir, { recursive: true });
    writeFileSync(join(sessionDir, "state.json"), JSON.stringify({
      workDir: "/Users/guest/dev/openscout",
      title: "Review the project",
      createdAt: "2026-07-16T12:00:00.000Z",
      updatedAt: "2026-07-16T12:00:05.000Z",
      agents: {
        main: { type: "main", parentAgentId: null },
        "agent-0": { type: "sub", parentAgentId: "main" },
      },
    }), "utf8");

    const mainPath = join(mainDir, "wire.jsonl");
    writeFileSync(mainPath, [
      JSON.stringify({
        type: "turn.prompt",
        input: [{ type: "text", text: "Inspect the tail service" }],
        origin: { kind: "user" },
        time: 1_784_224_000_000,
      }),
      JSON.stringify({
        type: "context.append_loop_event",
        time: 1_784_224_000_100,
        event: {
          type: "content.part",
          uuid: "thought-1",
          part: { type: "think", think: "I should inspect the source registry." },
        },
      }),
      JSON.stringify({
        type: "context.append_loop_event",
        time: 1_784_224_000_200,
        event: {
          type: "tool.call",
          uuid: "tool-call-event-1",
          toolCallId: "tool-1",
          name: "Read",
          args: { path: "/Users/guest/dev/openscout/packages/runtime/src/tail/service.ts" },
        },
      }),
      JSON.stringify({
        type: "context.append_loop_event",
        time: 1_784_224_000_300,
        event: {
          type: "tool.result",
          parentUuid: "tool-call-event-1",
          toolCallId: "tool-1",
          result: { output: "import { KimiSource } from './kimi-source.js';" },
        },
      }),
      JSON.stringify({
        type: "context.append_loop_event",
        time: 1_784_224_000_400,
        event: {
          type: "content.part",
          uuid: "answer-1",
          part: { type: "text", text: "Kimi logs are now in the firehose." },
        },
      }),
    ].join("\n") + "\n", "utf8");

    const subagentPath = join(subagentDir, "wire.jsonl");
    writeFileSync(subagentPath, JSON.stringify({
      type: "turn.prompt",
      input: [{ type: "text", text: "Inspect the parser" }],
      origin: { kind: "user" },
      time: 1_784_224_000_500,
    }) + "\n", "utf8");

    const transcripts = KimiSource.discoverTranscripts([]);
    expect(transcripts).toHaveLength(2);
    const main = transcripts.find((entry) => entry.transcriptPath === mainPath);
    const subagent = transcripts.find((entry) => entry.transcriptPath === subagentPath);
    expect(main).toEqual(expect.objectContaining({
      source: "kimi",
      sessionId,
      cwd: "/Users/guest/dev/openscout",
      project: "openscout",
    }));
    expect(subagent?.sessionId).toBe(`${sessionId}:agent-0`);

    const context = { ...makeContext("kimi", main!), state: {} as Record<string, unknown> };
    const lines = readFileSync(mainPath, "utf8").trim().split("\n");
    const events = lines.map((line, index) => KimiSource.parseLine(line, {
      ...context,
      lineOffset: index,
    }));

    expect(events.map((event) => event?.kind)).toEqual([
      "user",
      "system",
      "tool",
      "tool-result",
      "assistant",
    ]);
    expect(events[0]?.summary).toBe("Inspect the tail service");
    expect(events[1]?.summary).toBe("[thinking] I should inspect the source registry.");
    expect(events[2]?.summary).toBe("Read tail/service.ts");
    expect(events[3]?.summary).toBe("Read tail/service.ts -> res: import { KimiSource } from './kimi-source.js';");
    expect(events[4]?.id).toBe(`kimi:${sessionId}:context.append_loop_event:answer-1`);
    expect(events[4]?.summary).toBe("Kimi logs are now in the firehose.");
  });

  test("reads the working directory from version 2 Kimi state files", () => {
    const sessionId = "session_eafc4bb8-4573-401e-906c-28f1cfc50ff6";
    const sessionDir = join(process.env.OPENSCOUT_TAIL_KIMI_SESSIONS_ROOT!, "wd_openscout_bcafead09134", sessionId);
    mkdirSync(join(sessionDir, "agents", "main"), { recursive: true });
    writeFileSync(join(sessionDir, "state.json"), JSON.stringify({
      id: sessionId,
      version: 2,
      cwd: "/Users/guest/dev/openscout",
      title: "Review the project",
    }), "utf8");
    writeFileSync(join(sessionDir, "agents", "main", "wire.jsonl"), JSON.stringify({
      type: "turn.prompt",
      input: [{ type: "text", text: "Inspect the tail service" }],
      origin: { kind: "user" },
      time: 1_784_224_000_000,
    }) + "\n", "utf8");

    expect(KimiSource.discoverTranscripts([])[0]).toEqual(expect.objectContaining({
      sessionId,
      cwd: "/Users/guest/dev/openscout",
      project: "openscout",
    }));
  });

  test("names the Kimi project from the workspace directory when state.json is unreadable", () => {
    const sessionDir = join(
      process.env.OPENSCOUT_TAIL_KIMI_SESSIONS_ROOT!,
      "wd_openscout_bcafead09134",
      "session_2b022738-81f0-4f8f-9024-9f635ca7a5de",
    );
    mkdirSync(join(sessionDir, "agents", "main"), { recursive: true });
    writeFileSync(join(sessionDir, "agents", "main", "wire.jsonl"), JSON.stringify({
      type: "turn.prompt",
      input: [{ type: "text", text: "Inspect the tail service" }],
      origin: { kind: "user" },
      time: 1_784_224_000_000,
    }) + "\n", "utf8");

    expect(KimiSource.discoverTranscripts([])[0]).toEqual(expect.objectContaining({
      cwd: null,
      project: "openscout",
    }));

    writeFileSync(join(sessionDir, "state.json"), JSON.stringify({
      version: 2,
      cwd: "/Users/guest/dev/openscout",
    }), "utf8");
    expect(KimiSource.discoverTranscripts([])[0]).toEqual(expect.objectContaining({
      cwd: "/Users/guest/dev/openscout",
      project: "openscout",
    }));
  });

  test("maps Kimi permission, plan, compaction, and cancellation records", () => {
    const transcript: DiscoveredTranscript = {
      source: "kimi",
      transcriptPath: "/tmp/kimi/session_1/agents/main/wire.jsonl",
      sessionId: "session_1",
      cwd: "/Users/guest/dev/openscout",
      project: "openscout",
      harness: "unattributed",
      mtimeMs: Date.now(),
      size: 100,
    };
    const records = [
      { type: "permission.record_approval_result", toolName: "Bash", result: { decision: "approved" }, time: 1 },
      { type: "plan_mode.enter", time: 2 },
      { type: "context.apply_compaction", summary: "Earlier work was preserved.", time: 3 },
      { type: "turn.cancel", time: 4 },
    ];
    const events = records.map((record, index) => KimiSource.parseLine(
      JSON.stringify(record),
      { ...makeContext("kimi", transcript), lineOffset: index },
    ));
    expect(events.map((event) => event?.summary)).toEqual([
      "permission approved · Bash",
      "plan mode entered",
      "context compacted · Earlier work was preserved.",
      "turn cancelled",
    ]);
    const input = '<notification category="task" type="task.completed">long private output</notification>';
    const parse = (extra = {}) => KimiSource.parseLine(
      JSON.stringify({ type: "turn.prompt", time: 5, input, ...extra }), makeContext("kimi", transcript),
    );
    expect(parse({ trigger: "notify", origin: { kind: "task", status: "completed" } }))
      .toMatchObject({ kind: "system", summary: "background task completed" });
    expect(parse()).toMatchObject({ kind: "user", summary: input });
  });

  test("ends Kimi turns from turn.ended and ignores the prompt.completed that follows", () => {
    const transcript: DiscoveredTranscript = {
      source: "kimi",
      transcriptPath: "/tmp/kimi/session_1/agents/main/wire.jsonl",
      sessionId: "session_1",
      cwd: "/Users/guest/dev/openscout",
      project: "openscout",
      harness: "unattributed",
      mtimeMs: Date.now(),
      size: 100,
    };
    const T = Date.parse("2026-04-27T15:00:00.000Z");
    const records = [
      { type: "turn.prompt", agentId: "main", turnId: 0, promptId: "p1", input: [{ type: "text", text: "Say hi." }], time: T + 1_000 },
      { type: "step.begin", agentId: "main", turnId: 0, time: T + 1_100 },
      { type: "step.end", agentId: "main", turnId: 0, time: T + 1_900 },
      { type: "turn.ended", agentId: "main", turnId: 0, reason: "completed", durationMs: 1_000, time: T + 2_000 },
      { type: "prompt.completed", agentId: "main", promptId: "p1", reason: "completed", time: T + 2_010 },
      { type: "turn.prompt", agentId: "main", turnId: 1, promptId: "p2", input: [{ type: "text", text: "Again." }], time: T + 3_000 },
      { type: "turn.ended", agentId: "main", turnId: 1, reason: "cancelled", durationMs: 500, time: T + 3_500 },
      { type: "turn.prompt", agentId: "main", turnId: 2, promptId: "p3", input: [{ type: "text", text: "Once more." }], time: T + 4_000 },
      { type: "turn.ended", agentId: "main", turnId: 2, reason: "failed", durationMs: 500, time: T + 4_500 },
      { type: "prompt.completed", agentId: "main", promptId: "p3", reason: "failed", time: T + 4_510 },
    ];
    const events = records.map((record, index) => KimiSource.parseLine(
      JSON.stringify(record),
      { ...makeContext("kimi", transcript), lineOffset: index },
    ));
    expect(events.map((event) => event && [event.kind, event.summary])).toEqual([
      ["user", "Say hi."],
      null,
      null,
      ["system", "turn complete"],
      null,
      ["user", "Again."],
      ["system", "turn cancelled"],
      ["user", "Once more."],
      ["system", "turn failed"],
      null,
    ]);
    expect(events[3]!.ts).toBe(T + 2_000);
    expect(new Set(events.filter(Boolean).map((event) => event!.id)).size).toBe(6);
  });

  test("discovers and parses Codex rollout files without process discovery", () => {
    const sessionDir = join(process.env.OPENSCOUT_TAIL_CODEX_SESSIONS_ROOT!, "2026", "04", "27");
    mkdirSync(sessionDir, { recursive: true });
    const transcriptPath = join(sessionDir, "rollout-2026-04-27T11-15-09-019dcf82-3383-71c1-a23d-49947b6b4b04.jsonl");
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          timestamp: "2026-04-27T15:00:00.000Z",
          type: "session_meta",
          payload: {
            id: "019dcf82-3383-71c1-a23d-49947b6b4b04",
            cwd: "/Users/guest/dev/openscout",
          },
        }),
        JSON.stringify({
          timestamp: "2026-04-27T15:00:01.000Z",
          type: "response_item",
          payload: {
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: "hello from codex" }],
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const transcripts = CodexSource.discoverTranscripts([]);
    expect(transcripts).toHaveLength(1);
    expect(transcripts[0]?.cwd).toBe("/Users/guest/dev/openscout");
    expect(transcripts[0]?.sessionId).toBe("019dcf82-3383-71c1-a23d-49947b6b4b04");

    const event = CodexSource.parseLine(
      JSON.stringify({
        timestamp: "2026-04-27T15:00:01.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "hello from codex" }],
        },
      }),
      makeContext("codex", transcripts[0]!),
    );
    expect(event?.source).toBe("codex");
    expect(event?.kind).toBe("assistant");
    expect(event?.summary).toBe("hello from codex");
  });

  test("splits a Codex user message into the operator's words and Codex's material", () => {
    const transcript: DiscoveredTranscript = {
      source: "codex",
      transcriptPath: "/tmp/codex/rollout-prompt.jsonl",
      sessionId: "codex-prompt",
      cwd: "/work/project",
      project: "openscout",
      harness: "unattributed",
      mtimeMs: Date.now(),
      size: 100,
    };
    const parse = (text: string) => CodexSource.parseLine(
      JSON.stringify({
        timestamp: "2026-10-20T15:00:00.000Z",
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text }] },
      }),
      makeContext("codex", transcript),
    );
    expect(parse("<environment_context>\n  <cwd>/repo</cwd>\n</environment_context>")?.prompt?.harnessOnly).toBe(true);
    const asked = parse("# Files mentioned by the user:\n\n## a.png: /tmp/a.png\n\n## My request for Codex:\nTighten the header.");
    expect(asked?.kind).toBe("user");
    expect(asked?.prompt?.words).toBe("Tighten the header.");
  });

  test("projects voice before clipping Codex summaries and retains the raw record", () => {
    const ctx = makeContext("codex", {
      source: "codex", transcriptPath: "rollout.jsonl", sessionId: "voice", cwd: null,
      project: "sample", harness: "unattributed", mtimeMs: 1, size: 1,
    });
    ctx.state = {};
    const parse = (type: string, payload: object) => CodexSource.parseLine(JSON.stringify({ type, payload }), ctx);
    expect(parse("realtime_item", { type: "frame", id: "a", channels: { voice_transcript: { role: "assistant", text: "Ready" } } }))
      .toMatchObject({ kind: "assistant", summary: "Ready" });
    const input = "<realtime_delegation><input>Start</input></realtime_delegation>";
    expect(parse("response_item", { type: "message", role: "user", content: input })).toMatchObject({ kind: "user", summary: "Start" });
    expect(parse("response_item", { type: "message", role: "assistant", content: "[STATUS] saving" }))
      .toMatchObject({ kind: "system", summary: "saving" });
    parse("realtime_item", { type: "bem_item_promoted", turn_id: "t", item_id: "m", presentation: { type: "inline_markdown" } });
    const text = "[COMPLETE]\n::codex-realtime-inline{}\n**Saved**";
    const item = { type: "AgentMessage", id: "m", content: [{ text }] };
    expect(parse("event_msg", { type: "item_completed", item, turn_id: "t" }))
      .toMatchObject({ kind: "assistant", summary: "**Saved**", raw: { payload: { item } } });
    const mirror = parse("response_item", { type: "message", role: "assistant", id: "m", content: text });
    expect(isTailNoiseEvent(mirror!)).toBe(true);
  });

  test("shows why a Codex task failed", () => {
    const parse = (payload: Record<string, unknown>) => CodexSource.parseLine(
      JSON.stringify({ timestamp: "2026-12-18T15:00:00.000Z", type: "event_msg", payload }),
      makeContext("codex", {
        source: "codex",
        transcriptPath: "/tmp/codex/rollout-failed.jsonl",
        sessionId: "codex-failed",
        cwd: "/work/project",
        project: "project",
        harness: "unattributed",
        mtimeMs: Date.now(),
        size: 100,
      }),
    )?.summary;
    expect(parse({ type: "task_complete", error: { message: "Model is not supported." } })).toBe("task failed · Model is not supported.");
    expect(parse({ type: "task_complete", error: null })).toBe("task complete");
  });

  test("joins Codex tool results to their tool calls by call_id", () => {
    const transcript = {
      source: "codex" as const,
      transcriptPath: "/tmp/codex/rollout-019dcf82-tool-join.jsonl",
      sessionId: "019dcf82-tool-join",
      cwd: "/Users/guest/dev/openscout",
      project: "openscout",
      harness: "unattributed" as const,
      mtimeMs: Date.now(),
      size: 100,
    };
    const ctx = {
      ...makeContext("codex", transcript),
      state: {} as Record<string, unknown>,
    };

    const call = CodexSource.parseLine(
      JSON.stringify({
        timestamp: "2026-04-27T15:00:01.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "exec_command",
          arguments: JSON.stringify({
            cmd: "sed -n '1,70p' crates/scoutd/src/main.rs",
            workdir: "/Users/guest/dev/openscout",
          }),
          call_id: "call-sed-main",
        },
      }),
      ctx,
    );
    const result = CodexSource.parseLine(
      JSON.stringify({
        timestamp: "2026-04-27T15:00:02.000Z",
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "call-sed-main",
          output: [
            "Chunk ID: abc123",
            "Wall time: 0.0100 seconds",
            "Process exited with code 0",
            "Output:",
            "use std::env;",
            "use std::fs;",
            "fn main() {",
            "  println!(\"scoutd\");",
            "}",
          ].join("\n"),
        },
      }),
      { ...ctx, lineOffset: 8 },
    );

    expect(call?.summary).toBe("sed -n '1,70p' crates/scoutd/src/main.rs");
    expect(result?.kind).toBe("tool-result");
    expect(result?.summary).toBe(
      "sed -n '1,70p' crates/scoutd/src/main.rs -> res: use std::env; use std::fs; fn main() { println!(\"scoutd\"); (5 lines)",
    );
  });

  test("uses stable Codex response item ids across repeated transcript offsets", () => {
    const transcript = {
      source: "codex" as const,
      transcriptPath: "/tmp/codex/rollout-019dcf82-stable-id.jsonl",
      sessionId: "019dcf82-stable-id",
      cwd: "/Users/guest/dev/openscout",
      project: "openscout",
      harness: "unattributed" as const,
      mtimeMs: Date.now(),
      size: 100,
    };
    const line = JSON.stringify({
      timestamp: "2026-04-27T15:00:01.000Z",
      type: "response_item",
      payload: {
        type: "message",
        id: "msg_same",
        role: "assistant",
        content: [{ type: "output_text", text: "same visible line" }],
      },
    });

    const first = CodexSource.parseLine(line, {
      ...makeContext("codex", transcript),
      lineOffset: 7,
    });
    const second = CodexSource.parseLine(line, {
      ...makeContext("codex", transcript),
      lineOffset: 42,
    });

    expect(first?.id).toBe("codex:019dcf82-stable-id:response:message:msg_same");
    expect(second?.id).toBe(first?.id);
  });

  test("falls back to a result preview when a Codex output has no matching call in the parsed window", () => {
    const transcript = {
      source: "codex" as const,
      transcriptPath: "/tmp/codex/rollout-019dcf82-tool-miss.jsonl",
      sessionId: "019dcf82-tool-miss",
      cwd: "/Users/guest/dev/openscout",
      project: "openscout",
      harness: "unattributed" as const,
      mtimeMs: Date.now(),
      size: 100,
    };
    const event = CodexSource.parseLine(
      JSON.stringify({
        timestamp: "2026-04-27T15:00:02.000Z",
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "call-missing",
          output: "alpha\nbeta\n",
        },
      }),
      {
        ...makeContext("codex", transcript),
        state: {},
      },
    );

    expect(event?.summary).toBe("res: alpha beta (2 lines)");
  });

  test("Grok discovery lets a queued probe run before reaching the last directory", async () => {
    const root = process.env.OPENSCOUT_TAIL_GROK_SESSIONS_ROOT!;
    const deep = join(root, "d/".repeat(96), "session");
    mkdirSync(deep, { recursive: true });
    const path = join(deep, "events.jsonl");
    const probe = new Promise<void>((resolve) => setImmediate(() => {
      writeFileSync(path, "{}\n");
      resolve();
    }));
    const transcripts = await GrokSource.discoverTranscripts([]);
    await probe;
    expect(transcripts.map((item) => item.transcriptPath)).toEqual([path]);
  });

  test("discovers and parses Grok event logs without process discovery", async () => {
    const projectDir = join(
      process.env.OPENSCOUT_TAIL_GROK_SESSIONS_ROOT!,
      encodeURIComponent("/Users/you/dev/openscout"),
    );
    const sessionDir = join(projectDir, "019edd6b-fc26-7a53-a4a0-dd36c5378515");
    mkdirSync(sessionDir, { recursive: true });
    const transcriptPath = join(sessionDir, "events.jsonl");
    writeFileSync(
      join(sessionDir, "summary.json"),
      JSON.stringify({
        info: {
          id: "019edd6b-fc26-7a53-a4a0-dd36c5378515",
          cwd: "/Users/you/dev/openscout",
        },
        current_model_id: "grok-composer-2.5-fast",
      }),
      "utf8",
    );
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          ts: "2026-04-27T15:00:00.000Z",
          type: "turn_started",
          session_id: "019edd6b-fc26-7a53-a4a0-dd36c5378515",
          turn_number: 0,
          model_id: "grok-composer-2.5-fast",
        }),
        JSON.stringify({
          ts: "2026-04-27T15:00:01.000Z",
          type: "tool_started",
          session_id: "019edd6b-fc26-7a53-a4a0-dd36c5378515",
          tool_name: "Read",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const transcripts = await GrokSource.discoverTranscripts([]);
    expect(transcripts).toHaveLength(1);
    expect(transcripts[0]?.source).toBe("grok");
    expect(transcripts[0]?.cwd).toBe("/Users/you/dev/openscout");
    expect(transcripts[0]?.sessionId).toBe("019edd6b-fc26-7a53-a4a0-dd36c5378515");

    const event = GrokSource.parseLine(
      JSON.stringify({
        ts: "2026-04-27T15:00:02.000Z",
        type: "tool_completed",
        session_id: "019edd6b-fc26-7a53-a4a0-dd36c5378515",
        tool_name: "Read",
        outcome: "success",
      }),
      makeContext("grok", transcripts[0]!),
    );
    expect(event?.source).toBe("grok");
    expect(event?.kind).toBe("tool-result");
    expect(event?.summary).toBe("Read completed · success");

    const phaseEvent = GrokSource.parseLine(
      JSON.stringify({
        ts: "2026-04-27T15:00:03.000Z",
        type: "phase_changed",
        session_id: "019edd6b-fc26-7a53-a4a0-dd36c5378515",
        phase: "tool_execution",
      }),
      makeContext("grok", transcripts[0]!),
    );
    expect(phaseEvent?.kind).toBe("system");
    expect(phaseEvent?.summary).toBe("phase · tool_execution");
  });

  test("emits a reply-only Grok turn's prompt and reply from updates.jsonl", async () => {
    const sessionId = "019edd6b-reply-only";
    const sessionDir = join(
      process.env.OPENSCOUT_TAIL_GROK_SESSIONS_ROOT!,
      encodeURIComponent("/Users/you/dev/openscout"),
      sessionId,
    );
    mkdirSync(sessionDir, { recursive: true });
    writeFileSync(
      join(sessionDir, "summary.json"),
      JSON.stringify({ info: { id: sessionId, cwd: "/Users/you/dev/openscout" } }),
      "utf8",
    );
    const update = (body: Record<string, unknown>) => JSON.stringify({
      timestamp: Date.parse("2026-04-27T15:00:01.000Z") / 1000,
      method: "_x.ai/session/update",
      params: { sessionId, update: body },
    });
    writeFileSync(
      join(sessionDir, "updates.jsonl"),
      [
        update({
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "Reply with exactly: ok" },
          _meta: { promptIndex: 0 },
        }),
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "o" } }),
        update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "k" } }),
        update({ sessionUpdate: "turn_completed", stop_reason: "end_turn" }),
      ].join("\n") + "\n",
      "utf8",
    );
    const lines = [
      { ts: "2026-04-27T15:00:01.000Z", type: "turn_started", session_id: sessionId, turn_number: 0, model_id: "grok-4.7" },
      { ts: "2026-04-27T15:00:01.100Z", type: "loop_started", loop_index: 0 },
      { ts: "2026-04-27T15:00:02.000Z", type: "turn_ended", outcome: "completed" },
    ].map((line) => JSON.stringify(line));
    writeFileSync(join(sessionDir, "events.jsonl"), lines.join("\n") + "\n", "utf8");

    const transcript = (await GrokSource.discoverTranscripts([])).find((entry) => entry.sessionId === sessionId);
    expect(transcript).toBeDefined();
    const ctx = makeContext("grok", transcript!);
    const events = lines.flatMap((line, lineOffset) => parsedEventsToArray(GrokSource.parseLine(line, { ...ctx, lineOffset })));

    expect(events.map((event) => [event.kind, event.summary])).toEqual([
      ["system", "turn 0 · grok-4.7"],
      ["user", "Reply with exactly: ok"],
      ["assistant", "ok"],
      ["system", "turn complete"],
    ]);
    const [reply, ended] = events.slice(2);
    expect(ended!.id).not.toBe(reply!.id);
    expect(ended!.ts).toBe(reply!.ts);

    // The reply streams on: a line cut short, its rest, then another file in its place.
    const updatesPath = join(sessionDir, "updates.jsonl");
    const replyNow = () => lines.flatMap((line, lineOffset) => parsedEventsToArray(GrokSource.parseLine(line, { ...ctx, lineOffset })))
      .find((event) => event.kind === "assistant")?.summary;
    const chunk = (text: string) => update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    appendFileSync(updatesPath, `${chunk("Second message")}\n${chunk(", continued").slice(0, 40)}`);
    expect(replyNow()).toContain("Second message");
    appendFileSync(updatesPath, `${chunk(", continued").slice(40)}\n`);
    expect(replyNow()).toContain("Second message, continued");
    writeFileSync(updatesPath, [
      update({ sessionUpdate: "user_message_chunk", content: { type: "text", text: "Other" }, _meta: { promptIndex: 0 } }),
      chunk(`Replaced ${"x".repeat(2_000)}`),
    ].join("\n") + "\n");
    expect(replyNow()).toStartWith("Replaced");

    const notice = [
      "<system-reminder>",
      'Background task "call-example" completed (exit code: 0).',
      "Description: " + "work".repeat(70),
      'Use fetch_output("call-example") to see the full output.',
      "</system-reminder>",
    ].join("\n");
    const promptNow = (text: string) => {
      writeFileSync(updatesPath, update({ sessionUpdate: "user_message_chunk", content: { type: "text", text }, _meta: { promptIndex: 0 } }) + "\n");
      return lines.flatMap((line, lineOffset) => parsedEventsToArray(GrokSource.parseLine(line, { ...ctx, lineOffset })))
        .find((event) => event.kind === "user");
    };
    expect(promptNow(notice)).toMatchObject({ summary: "Background task completed (exit code 0)", prompt: { harnessOnly: true } });
    expect(promptNow("Explain this:\n" + notice)?.prompt).toBeUndefined();
    expect(promptNow(notice.replace("call-example", "call-other"))?.prompt).toBeUndefined();
  });

  test("ends Grok turns with a turn-complete event for each outcome", () => {
    const transcript: DiscoveredTranscript = {
      source: "grok",
      transcriptPath: "/tmp/grok-turn-end/session-1/events.jsonl",
      sessionId: "session-1",
      cwd: "/Users/guest/dev/openscout",
      project: "openscout",
      harness: "unattributed",
      mtimeMs: Date.now(),
      size: 100,
    };
    const lines = [
      { ts: "2026-04-27T15:00:01.000Z", type: "turn_started", session_id: "session-1", turn_number: 0, model_id: "grok-4.7" },
      { ts: "2026-04-27T15:00:02.000Z", type: "turn_ended", outcome: "completed" },
      { ts: "2026-04-27T15:00:03.000Z", type: "turn_started", session_id: "session-1", turn_number: 1, model_id: "grok-4.7" },
      { ts: "2026-04-27T15:00:04.000Z", type: "turn_ended", outcome: "cancelled", cancellation_category: "mid_turn_abort" },
      { ts: "2026-04-27T15:00:05.000Z", type: "turn_started", session_id: "session-1", turn_number: 2, model_id: "grok-4.7" },
      { ts: "2026-04-27T15:00:06.000Z", type: "turn_ended", outcome: "error" },
    ].map((line) => JSON.stringify(line));
    const ctx = makeContext("grok", transcript);
    const events = lines.flatMap((line, lineOffset) => parsedEventsToArray(GrokSource.parseLine(line, { ...ctx, lineOffset })));

    expect(events.map((event) => [event.kind, event.summary])).toEqual([
      ["system", "turn 0 · grok-4.7"],
      ["system", "turn complete"],
      ["system", "turn 1 · grok-4.7"],
      ["system", "turn cancelled"],
      ["system", "turn 2 · grok-4.7"],
      ["system", "turn failed"],
    ]);
    expect(events[1]!.ts).toBe(Date.parse("2026-04-27T15:00:02.000Z"));
  });

  test("enriches Grok shell tool events with commands from updates.jsonl", async () => {
    const projectDir = join(
      process.env.OPENSCOUT_TAIL_GROK_SESSIONS_ROOT!,
      encodeURIComponent("/Users/you/dev/openscout"),
    );
    const sessionDir = join(projectDir, "019edd6b-shell-enrich");
    mkdirSync(sessionDir, { recursive: true });
    const transcriptPath = join(sessionDir, "events.jsonl");
    const shellCommand = "curl -s http://127.0.0.1:43122/api/session-ref/test";
    writeFileSync(
      join(sessionDir, "summary.json"),
      JSON.stringify({
        info: {
          id: "019edd6b-shell-enrich",
          cwd: "/Users/you/dev/openscout",
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(sessionDir, "updates.jsonl"),
      `${JSON.stringify({
        timestamp: Date.parse("2026-04-27T15:00:01.000Z") / 1000,
        method: "session/update",
        params: {
          sessionId: "019edd6b-shell-enrich",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call-shell-fixture",
            title: "Shell",
            rawInput: { command: shellCommand },
          },
        },
      })}\n`,
      "utf8",
    );
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          ts: "2026-04-27T15:00:01.000Z",
          type: "tool_started",
          session_id: "019edd6b-shell-enrich",
          tool_name: "Shell",
        }),
        JSON.stringify({
          ts: "2026-04-27T15:00:02.000Z",
          type: "tool_completed",
          session_id: "019edd6b-shell-enrich",
          tool_name: "Shell",
          outcome: "success",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const transcripts = await GrokSource.discoverTranscripts([]);
    const transcript = transcripts.find((entry) => entry.sessionId === "019edd6b-shell-enrich");
    expect(transcript).toBeDefined();

    const ctx = makeContext("grok", transcript!);
    const started = GrokSource.parseLine(
      JSON.stringify({
        ts: "2026-04-27T15:00:01.000Z",
        type: "tool_started",
        session_id: "019edd6b-shell-enrich",
        tool_name: "Shell",
      }),
      { ...ctx, lineOffset: 0 },
    );
    const completed = GrokSource.parseLine(
      JSON.stringify({
        ts: "2026-04-27T15:00:02.000Z",
        type: "tool_completed",
        session_id: "019edd6b-shell-enrich",
        tool_name: "Shell",
        outcome: "success",
      }),
      { ...ctx, lineOffset: 1 },
    );

    expect(started?.summary).toBe(`Shell · ${shellCommand}`);
    expect(completed?.summary).toBe(`Shell · ${shellCommand} · success`);
  });

  test("enriches Grok StrReplace tool events with old/new edit previews", async () => {
    const projectDir = join(
      process.env.OPENSCOUT_TAIL_GROK_SESSIONS_ROOT!,
      encodeURIComponent("/Users/you/dev/openscout"),
    );
    const sessionDir = join(projectDir, "019edd6b-strreplace-enrich");
    mkdirSync(sessionDir, { recursive: true });
    const transcriptPath = join(sessionDir, "events.jsonl");
    const filePath = "packages/web/client/lib/tail-display.test.ts";
    writeFileSync(
      join(sessionDir, "summary.json"),
      JSON.stringify({
        info: {
          id: "019edd6b-strreplace-enrich",
          cwd: "/Users/you/dev/openscout",
        },
      }),
      "utf8",
    );
    writeFileSync(
      join(sessionDir, "updates.jsonl"),
      `${JSON.stringify({
        timestamp: Date.parse("2026-04-27T15:00:01.000Z") / 1000,
        method: "session/update",
        params: {
          sessionId: "019edd6b-strreplace-enrich",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call-strreplace-fixture",
            title: "StrReplace",
            rawInput: {
              path: filePath,
              old_string: "const max = 96;",
              new_string: "const max = 120;",
            },
          },
        },
      })}\n`,
      "utf8",
    );
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          ts: "2026-04-27T15:00:01.000Z",
          type: "tool_started",
          session_id: "019edd6b-strreplace-enrich",
          tool_name: "StrReplace",
        }),
        JSON.stringify({
          ts: "2026-04-27T15:00:02.000Z",
          type: "tool_completed",
          session_id: "019edd6b-strreplace-enrich",
          tool_name: "StrReplace",
          outcome: "success",
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const transcripts = await GrokSource.discoverTranscripts([]);
    const transcript = transcripts.find((entry) => entry.sessionId === "019edd6b-strreplace-enrich");
    expect(transcript).toBeDefined();

    const ctx = makeContext("grok", transcript!);
    const started = GrokSource.parseLine(
      JSON.stringify({
        ts: "2026-04-27T15:00:01.000Z",
        type: "tool_started",
        session_id: "019edd6b-strreplace-enrich",
        tool_name: "StrReplace",
      }),
      { ...ctx, lineOffset: 0 },
    );
    const completed = GrokSource.parseLine(
      JSON.stringify({
        ts: "2026-04-27T15:00:02.000Z",
        type: "tool_completed",
        session_id: "019edd6b-strreplace-enrich",
        tool_name: "StrReplace",
        outcome: "success",
      }),
      { ...ctx, lineOffset: 1 },
    );

    expect(started?.summary).toBe(
      "StrReplace · packages/web/client/lib/tail-display.test.ts · edit: -const max = 96; · +const max = 120;",
    );
    expect(completed?.summary).toBe(
      "StrReplace · packages/web/client/lib/tail-display.test.ts · edit: -const max = 96; · +const max = 120; · success",
    );
  });

  test("discovers and parses OpenCode sessions from message and part storage", () => {
    const storageRoot = process.env.OPENSCOUT_TAIL_OPENCODE_STORAGE_ROOT!;
    const sessionPath = join(storageRoot, "session", "global", "ses_fixture.json");
    const messageDir = join(storageRoot, "message", "ses_fixture");
    const userPartDir = join(storageRoot, "part", "msg_user");
    const assistantPartDir = join(storageRoot, "part", "msg_assistant");
    mkdirSync(join(storageRoot, "session", "global"), { recursive: true });
    mkdirSync(messageDir, { recursive: true });
    mkdirSync(userPartDir, { recursive: true });
    mkdirSync(assistantPartDir, { recursive: true });
    writeFileSync(
      sessionPath,
      JSON.stringify({
        id: "ses_fixture",
        directory: "/Users/you/dev/openscout",
        title: "OpenScout fixture",
        time: { created: 1771000000000, updated: 1771000002000 },
      }, null, 2),
      "utf8",
    );
    writeFileSync(
      join(messageDir, "msg_user.json"),
      JSON.stringify({
        id: "msg_user",
        sessionID: "ses_fixture",
        role: "user",
        time: { created: 1771000000000 },
        agent: "build",
      }, null, 2),
      "utf8",
    );
    writeFileSync(
      join(userPartDir, "prt_user.json"),
      JSON.stringify({
        id: "prt_user",
        sessionID: "ses_fixture",
        messageID: "msg_user",
        type: "text",
        text: "Check the repo status",
      }, null, 2),
      "utf8",
    );
    writeFileSync(
      join(messageDir, "msg_assistant.json"),
      JSON.stringify({
        id: "msg_assistant",
        sessionID: "ses_fixture",
        role: "assistant",
        time: { created: 1771000001000, completed: 1771000002000 },
        path: { cwd: "/Users/you/dev/openscout", root: "/Users/you/dev/openscout" },
        modelID: "minimax-m2.5-free",
      }, null, 2),
      "utf8",
    );
    writeFileSync(
      join(assistantPartDir, "prt_assistant.json"),
      JSON.stringify({
        id: "prt_assistant",
        sessionID: "ses_fixture",
        messageID: "msg_assistant",
        type: "text",
        text: "Repo is clean enough to proceed",
      }, null, 2),
      "utf8",
    );

    const transcripts = OpenCodeSource.discoverTranscripts([]);
    expect(transcripts).toHaveLength(1);
    expect(transcripts[0]?.source).toBe("opencode");
    expect(transcripts[0]?.cwd).toBe("/Users/you/dev/openscout");
    expect(transcripts[0]?.sessionId).toBe("ses_fixture");

    const parsed = OpenCodeSource.parseFile?.(
      readFileSync(sessionPath, "utf8"),
      makeContext("opencode", transcripts[0]!),
    );
    const events = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
    expect(events).toHaveLength(2);
    expect(events[0]?.kind).toBe("user");
    expect(events[0]?.summary).toBe("Check the repo status");
    expect(events[1]?.kind).toBe("assistant");
    expect(events[1]?.summary).toBe("Repo is clean enough to proceed");

    const initialFingerprint = transcripts[0]!;
    const followupPart = join(assistantPartDir, "prt_followup.json");
    writeFileSync(
      followupPart,
      JSON.stringify({
        id: "prt_followup",
        sessionID: "ses_fixture",
        messageID: "msg_assistant",
        type: "text",
        text: "A later sibling part",
      }),
      "utf8",
    );
    const dependencyTime = new Date(Date.now() + 1_000);
    utimesSync(followupPart, dependencyTime, dependencyTime);

    const rediscovered = OpenCodeSource.discoverTranscripts([])[0]!;
    expect(rediscovered.mtimeMs).toBeGreaterThan(initialFingerprint.mtimeMs);
    expect(rediscovered.size).toBeGreaterThan(initialFingerprint.size);
  });

  test("discovers and parses Pi transcript files without process discovery", () => {
    const projectDir = join(process.env.OPENSCOUT_TAIL_PI_SESSIONS_ROOT!, "--Users-you-dev-openscout--");
    mkdirSync(projectDir, { recursive: true });
    const transcriptPath = join(
      projectDir,
      "2026-06-28T15-49-50-320Z_019f0eec-3a70-79c9-b643-ae82a445891b.jsonl",
    );
    writeFileSync(
      transcriptPath,
      [
        JSON.stringify({
          type: "session",
          version: 3,
          id: "019f0eec-3a70-79c9-b643-ae82a445891b",
          timestamp: "2026-06-28T15:49:50.320Z",
          cwd: "/Users/you/dev/openscout",
        }),
        JSON.stringify({
          type: "message",
          id: "e5a06ff5",
          timestamp: "2026-06-28T15:50:05.233Z",
          message: {
            role: "user",
            content: [{ type: "text", text: "pi update" }],
          },
        }),
        JSON.stringify({
          type: "message",
          id: "245ffa91",
          timestamp: "2026-06-28T15:50:07.970Z",
          message: {
            role: "assistant",
            content: [
              { type: "text", text: "Running update." },
              {
                type: "toolCall",
                id: "call_019f0eec7e8275a3b72837f7",
                name: "bash",
                arguments: { command: "pi update --self 2>&1" },
              },
            ],
          },
        }),
        JSON.stringify({
          type: "message",
          id: "30b2078e",
          timestamp: "2026-06-28T15:50:11.353Z",
          message: {
            role: "toolResult",
            toolCallId: "call_019f0eec7e8275a3b72837f7",
            toolName: "bash",
            content: [{ type: "text", text: "Updated packages" }],
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const transcripts = PiSource.discoverTranscripts([]);
    expect(transcripts).toHaveLength(1);
    expect(transcripts[0]?.source).toBe("pi");
    expect(transcripts[0]?.sessionId).toBe("019f0eec-3a70-79c9-b643-ae82a445891b");
    expect(transcripts[0]?.cwd).toBe("/Users/you/dev/openscout");
    expect(transcripts[0]?.project).toBe("openscout");

    const userLine = JSON.stringify({
      type: "message",
      id: "e5a06ff5",
      timestamp: "2026-06-28T15:50:05.233Z",
      message: { role: "user", content: [{ type: "text", text: "pi update" }] },
    });
    const userEvent = PiSource.parseLine(userLine, makeContext("pi", transcripts[0]!));
    expect(userEvent?.source).toBe("pi");
    expect(userEvent?.kind).toBe("user");
    expect(userEvent?.summary).toBe("pi update");
    const framed = [
      "<lattices_instructions>Use the <lattices_state> below.</lattices_instructions>",
      "<lattices_state>" + "context".repeat(100) + "</lattices_state>",
      "User request:", "pi update",
    ].join("\n");
    const fromWindow = PiSource.parseLine(JSON.stringify({
      type: "message", message: { role: "user", content: framed },
    }), makeContext("pi", transcripts[0]!));
    expect(fromWindow?.summary).toBe("pi update");
    expect(fromWindow?.prompt?.words).toBe("pi update");

    const toolLine = JSON.stringify({
      type: "message",
      id: "245ffa91",
      timestamp: "2026-06-28T15:50:07.970Z",
      message: {
        role: "assistant",
        content: [{
          type: "toolCall",
          id: "call_019f0eec7e8275a3b72837f7",
          name: "bash",
          arguments: { command: "pi update --self 2>&1" },
        }],
      },
    });
    const toolEvent = PiSource.parseLine(toolLine, makeContext("pi", transcripts[0]!));
    expect(toolEvent?.kind).toBe("tool");
    expect(toolEvent?.summary).toContain("pi update --self");

    const resultLine = JSON.stringify({
      type: "message",
      id: "30b2078e",
      timestamp: "2026-06-28T15:50:11.353Z",
      message: {
        role: "toolResult",
        toolName: "bash",
        content: [{ type: "text", text: "Updated packages" }],
      },
    });
    const resultEvent = PiSource.parseLine(resultLine, makeContext("pi", transcripts[0]!));
    expect(resultEvent?.kind).toBe("tool-result");
    expect(resultEvent?.summary).toContain("Updated packages");
  });

  test("discovers and parses Cursor process-monitor logs without process discovery", () => {
    const root = process.env.OPENSCOUT_TAIL_CURSOR_PROCESS_MONITOR_ROOT!;
    mkdirSync(root, { recursive: true });
    const transcriptPath = join(root, "1781827200000.log");
    const line = JSON.stringify({
      sampleStart: 1781827200000,
      sampleEnd: 1781827200500,
      sessionId: "cursor-session",
      rows: [
        {
          processName: "Cursor Helper (Plugin): extension-host (agent-exec) openscout [2-6]",
        },
        {
          processName: "Cursor Helper (Plugin): extension-host (always-local) vox [1-3]",
        },
      ],
    });
    writeFileSync(transcriptPath, `${line}\n`, "utf8");

    const transcripts = CursorSource.discoverTranscripts([]);
    expect(transcripts).toHaveLength(1);
    expect(transcripts[0]?.source).toBe("cursor");
    expect(transcripts[0]?.sessionId).toBe("cursor-session");
    expect(transcripts[0]?.project).toBe("openscout");

    const event = CursorSource.parseLine(line, makeContext("cursor", transcripts[0]!));
    expect(event?.source).toBe("cursor");
    expect(event?.kind).toBe("system");
    expect(event?.summary).toBe("process sample · openscout, vox");
    expect(event?.raw).toEqual(expect.objectContaining({
      sessionId: "cursor-session",
      rows: expect.arrayContaining([
        expect.objectContaining({ processName: expect.stringContaining("openscout") }),
        expect.objectContaining({ processName: expect.stringContaining("vox") }),
      ]),
    }));
    expect(isTailNoiseEvent(event!)).toBe(true);
  });
});

const DEVIN_TOOL_DEFINITION_LEAK = "TOOL_DEFINITION_SCHEMA_MUST_NOT_LEAK";

function writeDevinTranscript(
  sessionId: string,
  steps: unknown[],
  options: { extra?: Record<string, unknown> } = {},
): string {
  const transcriptsDir = process.env.OPENSCOUT_TAIL_DEVIN_TRANSCRIPTS_ROOT!;
  mkdirSync(transcriptsDir, { recursive: true });
  const path = join(transcriptsDir, `${sessionId}.json`);
  writeFileSync(path, JSON.stringify({
    schema_version: "ATIF-v1.7",
    session_id: sessionId,
    agent: {
      name: "devin",
      version: "3000.10.27",
      model_name: "SWE-2 High",
      tool_definitions: [
        {
          type: "function",
          function: {
            name: "ask_user_question",
            description: DEVIN_TOOL_DEFINITION_LEAK,
          },
        },
      ],
      extra: { backend: "Windsurf", ...(options.extra ?? {}) },
    },
    steps,
    final_metrics: { total_steps: steps.length },
  }), "utf8");
  return path;
}

function writeDevinSessionsDb(rows: Array<{ id: string; cwd: string }>): void {
  mkdirSync(join(tempRoot, "devin-cli"), { recursive: true });
  const db = new Database(process.env.OPENSCOUT_TAIL_DEVIN_SESSIONS_DB!);
  db.run("CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, working_directory TEXT NOT NULL)");
  const insert = db.prepare("INSERT INTO sessions (id, working_directory) VALUES (?, ?)");
  for (const row of rows) insert.run(row.id, row.cwd);
  db.close();
}

function parseDevin(transcript: DiscoveredTranscript, text?: string) {
  const parsed = DevinSource.parseFile?.(
    text ?? readFileSync(transcript.transcriptPath, "utf8"),
    makeContext("devin", transcript),
  );
  return Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
}

describe("Devin ATIF transcript source", () => {
  afterEach(() => {
    delete process.env.OPENSCOUT_TAIL_THINKING;
    resetTailThinkingModeCache();
  });

  const userStep = {
    step_id: 1,
    timestamp: "2026-09-16T20:47:20.603366+00:00",
    source: "user",
    message: "inspect the runtime tail registry",
    extra: { telemetry: { source: "user" } },
  };
  const agentStep = {
    step_id: 2,
    timestamp: "2026-09-16T20:47:21.557406+00:00",
    source: "agent",
    message: "Checking the tail source registry.",
    model_name: "swe-2-high",
    reasoning_content: "Look at the registered sources first.",
    tool_calls: [
      {
        tool_call_id: "exec_176#abc",
        function_name: "exec",
        arguments: { command: "cd /Users/you/dev/openscout && git status" },
      },
    ],
    observation: {
      results: [
        {
          source_call_id: "exec_176#abc",
          content: "On branch herdr-scout-agent-profile\nnothing to commit",
        },
      ],
    },
    extra: { telemetry: { source: "assistant" } },
  };

  test("discovers native Devin identity without process discovery", () => {
    writeDevinTranscript("zealous-noun", [userStep, agentStep]);

    const transcripts = DevinSource.discoverTranscripts([]);
    expect(transcripts).toHaveLength(1);
    expect(transcripts[0]).toEqual(expect.objectContaining({
      source: "devin",
      sessionId: "zealous-noun",
      cwd: null,
      project: "(unknown)",
    }));
    expect(transcripts[0]?.transcriptPath).toMatch(/zealous-noun\.json$/);
  });

  test("uses sessions.db working_directory as proven cwd and leaves missing metadata unknown", () => {
    writeDevinTranscript("zealous-noun", [userStep]);
    writeDevinTranscript("cyan-ornament", [userStep]);
    writeDevinSessionsDb([{ id: "zealous-noun", cwd: "/Users/you/dev/openscout" }]);

    const transcripts = DevinSource.discoverTranscripts([])
      .sort((left, right) => (left.sessionId ?? "").localeCompare(right.sessionId ?? ""));
    expect(transcripts).toHaveLength(2);

    const known = transcripts.find((row) => row.sessionId === "zealous-noun");
    const unknown = transcripts.find((row) => row.sessionId === "cyan-ornament");
    expect(known).toEqual(expect.objectContaining({
      cwd: "/Users/you/dev/openscout",
      project: "openscout",
      source: "devin",
    }));
    expect(unknown).toEqual(expect.objectContaining({
      cwd: null,
      project: "(unknown)",
      source: "devin",
    }));
  });

  test("refreshes session metadata after WAL commits while the writer remains open", () => {
    writeDevinTranscript("zealous-noun", [userStep]);
    writeDevinSessionsDb([]);
    // Prime the main-file cache before WAL mode starts.
    expect(DevinSource.discoverTranscripts([])[0]?.cwd).toBeNull();
    const dbPath = process.env.OPENSCOUT_TAIL_DEVIN_SESSIONS_DB!;
    const db = new Database(dbPath);
    try {
      db.run("PRAGMA journal_mode = WAL");
      db.run("PRAGMA wal_autocheckpoint = 0");
      expect(DevinSource.discoverTranscripts([])[0]?.cwd).toBeNull();
      const before = statSync(dbPath);
      db.prepare("INSERT INTO sessions (id, working_directory) VALUES (?, ?)")
        .run("zealous-noun", "/projects/first");
      expect(statSync(dbPath).mtimeMs).toBe(before.mtimeMs);
      expect(statSync(dbPath).size).toBe(before.size);
      expect(DevinSource.discoverTranscripts([])[0]).toEqual(expect.objectContaining({
        cwd: "/projects/first", project: "first",
      }));
      db.prepare("UPDATE sessions SET working_directory = ? WHERE id = ?")
        .run("/projects/second", "zealous-noun");
      expect(DevinSource.discoverTranscripts([])[0]?.cwd).toBe("/projects/second");
    } finally {
      db.close();
    }
    expect(DevinSource.discoverTranscripts([])[0]?.cwd).toBe("/projects/second");
  });

  test("does not invent thinking events for steps without reasoning in tag mode", () => {
    process.env.OPENSCOUT_TAIL_THINKING = "tag";
    resetTailThinkingModeCache();
    const { reasoning_content: _, ...withoutReasoning } = agentStep;
    writeDevinTranscript("zealous-noun", [userStep, withoutReasoning]);
    const events = parseDevin(DevinSource.discoverTranscripts([])[0]!);
    expect(events.map((event) => event.kind)).toEqual([
      "user", "assistant", "tool", "tool-result",
    ]);
  });

  test("parses user/agent text, correlates tool calls and results, and never emits tool definitions", () => {
    writeDevinTranscript("zealous-noun", [userStep, agentStep]);
    const transcript = DevinSource.discoverTranscripts([])[0]!;
    const events = parseDevin(transcript);

    expect(events.length).toBeGreaterThanOrEqual(4);
    expect(events.every((event) => event.source === "devin")).toBe(true);
    expect(events.every((event) => event.sessionId === "zealous-noun")).toBe(true);
    expect(events.map((event) => event.kind)).toEqual([
      "user",
      "system",
      "assistant",
      "tool",
      "tool-result",
    ]);
    expect(events[0]?.summary).toBe("inspect the runtime tail registry");
    expect(events[1]?.summary).toBe("[thinking] Look at the registered sources first.");
    expect(events[2]?.summary).toBe("Checking the tail source registry.");
    expect(events[3]?.kind).toBe("tool");
    expect(events[3]?.id).toContain("exec_176#abc");
    expect(events[3]?.summary).toContain("git status");
    expect(events[4]?.kind).toBe("tool-result");
    expect(events[4]?.id).toContain("exec_176#abc");
    expect(events[4]?.summary).toContain("nothing to commit");
    expect(events[4]?.summary).toContain("git status");

    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(DEVIN_TOOL_DEFINITION_LEAK);
    expect(serialized).not.toContain("tool_definitions");
    expect(events.every((event) => event.cwd === "")).toBe(true);
    expect(events.every((event) => event.project === "(unknown)")).toBe(true);
  });

  test("does not guess cwd from tool command text", () => {
    writeDevinTranscript("zealous-noun", [agentStep]);
    const transcript = DevinSource.discoverTranscripts([])[0]!;
    const events = parseDevin(transcript);
    expect(transcript.cwd).toBeNull();
    expect(events.every((event) => event.cwd === "")).toBe(true);
    expect(events.some((event) => event.summary.includes("git status"))).toBe(true);
  });

  test("keeps event ids stable across whole-file rewrites and appended steps", () => {
    writeDevinTranscript("zealous-noun", [userStep, agentStep]);
    const transcript = DevinSource.discoverTranscripts([])[0]!;
    const first = parseDevin(transcript);
    const second = parseDevin(transcript);
    expect(second.map((event) => event.id)).toEqual(first.map((event) => event.id));

    const followup = {
      step_id: 3,
      timestamp: "2026-09-16T20:47:30.000Z",
      source: "user",
      message: "keep going",
      extra: {},
    };
    writeDevinTranscript("zealous-noun", [userStep, agentStep, followup]);
    const appended = parseDevin(transcript);
    expect(appended.slice(0, first.length).map((event) => event.id)).toEqual(first.map((event) => event.id));
    expect(appended).toHaveLength(first.length + 1);
    expect(appended.at(-1)?.id).toBe("devin:zealous-noun:step:3:message");
    expect(appended.at(-1)?.summary).toBe("keep going");
  });

  test("recovers from malformed and partial files without throwing", () => {
    const path = writeDevinTranscript("zealous-noun", [userStep]);
    const transcript = DevinSource.discoverTranscripts([])[0]!;
    expect(() => DevinSource.parseFile?.("{", makeContext("devin", transcript))).not.toThrow();

    const recoveredFromTruncation = parseDevin(transcript, '{"schema_version":"ATIF-v1.7"');
    expect(recoveredFromTruncation).toHaveLength(1);
    expect(recoveredFromTruncation[0]?.source).toBe("devin");

    writeFileSync(path, "{", "utf8");
    expect(() => parseDevin(transcript, "{")).not.toThrow();
    expect(parseDevin(transcript, "{")).toEqual([]);
    expect(parseDevin(transcript, '{"schema_version":"ATIF-v1.7","session_id":"zealous-noun","steps":[')).toEqual([]);

    writeDevinTranscript("zealous-noun", [userStep]);
    const recovered = parseDevin(transcript, '{"schema_version":"ATIF-v1.7"');
    expect(recovered).toHaveLength(1);
    expect(recovered[0]?.summary).toBe("inspect the runtime tail registry");
    expect(recovered[0]?.source).toBe("devin");
  });

  test("does not parse ATIF documents as JSONL", () => {
    const stepLine = JSON.stringify(userStep);
    writeDevinTranscript("zealous-noun", [userStep]);
    const transcript = DevinSource.discoverTranscripts([])[0]!;
    expect(DevinSource.parseLine(stepLine, makeContext("devin", transcript))).toBeNull();
  });

  test("honors thinking visibility for empty reasoning and always renders reasoning text", () => {
    const emptyReasoning = {
      ...agentStep,
      message: "Done.",
      reasoning_content: "   ",
      tool_calls: [],
      observation: undefined,
    };
    writeDevinTranscript("zealous-noun", [emptyReasoning]);
    const transcript = DevinSource.discoverTranscripts([])[0]!;

    resetTailThinkingModeCache();
    delete process.env.OPENSCOUT_TAIL_THINKING;
    const hidden = parseDevin(transcript);
    expect(hidden.map((event) => event.kind)).toEqual(["assistant"]);
    expect(hidden[0]?.summary).toBe("Done.");

    process.env.OPENSCOUT_TAIL_THINKING = "tag";
    resetTailThinkingModeCache();
    const tagged = parseDevin(transcript);
    expect(tagged.map((event) => event.kind)).toEqual(["system", "assistant"]);
    expect(tagged[0]?.summary).toBe("[thinking]");

    writeDevinTranscript("zealous-noun", [agentStep]);
    delete process.env.OPENSCOUT_TAIL_THINKING;
    resetTailThinkingModeCache();
    const withText = parseDevin(DevinSource.discoverTranscripts([])[0]!);
    expect(withText.some((event) => event.summary === "[thinking] Look at the registered sources first.")).toBe(true);
  });
});

// --- Textless thinking blocks (the `tail-thinking` setting) -----------------
//
// Claude returns thinking blocks with an EMPTY `thinking` field whenever the
// caller leaves `display` at its default of "omitted", which every current
// model does. The tail must not render `[thinking]` with nothing behind it by
// default, and must still render thinking that DOES carry text.

describe("textless thinking blocks", () => {
  const transcript = {
    source: "claude" as const,
    transcriptPath: "/tmp/claude/thinking.jsonl",
    sessionId: "claude-thinking",
    cwd: "/Users/guest/dev/openscout",
    project: "openscout",
    harness: "unattributed" as const,
    mtimeMs: Date.now(),
    size: 100,
  };

  function parse(content: unknown[], model?: string) {
    return ClaudeSource.parseLine(
      JSON.stringify({
        type: "assistant",
        timestamp: "2026-08-04T12:00:00.000Z",
        message: { id: "msg-thinking", model, content },
      }),
      makeContext("claude", transcript),
    );
  }

  afterEach(() => {
    delete process.env.OPENSCOUT_TAIL_THINKING;
    resetTailThinkingModeCache();
  });

  test("drops the empty beat by default", () => {
    resetTailThinkingModeCache();
    const event = parse([
      { type: "thinking", thinking: "", signature: "CAISuAQK" },
      { type: "text", text: "Done." },
    ]);
    expect(event?.summary).toBe("Done.");
  });

  test("keeps a marker when tail-thinking is tag", () => {
    process.env.OPENSCOUT_TAIL_THINKING = "tag";
    resetTailThinkingModeCache();
    const event = parse([{ type: "thinking", thinking: "", signature: "CAISuAQK" }]);
    expect(event?.summary).toBe("[thinking]");
  });

  test("renders thinking that carries text whatever the setting", () => {
    resetTailThinkingModeCache();
    const event = parse([{ type: "thinking", thinking: "Weigh the two fixes.", signature: "x" }]);
    expect(event?.summary).toBe("[thinking] Weigh the two fixes.");
  });

  test("reads a progress note as a message, from the models that write them as thinking", () => {
    const note = [{ type: "thinking", thinking: "Both checks pass, so I'm committing next.  \n", signature: "x" }];
    expect(parse(note, "claude-opus-5-6")).toMatchObject({ kind: "assistant", summary: "Both checks pass, so I'm committing next." });
    expect(parse(note, "claude-opus-4-8")?.summary).toStartWith("[thinking] ");
  });
});

describe("Harness-native transcript metadata", () => {
  test("captures timestamp-less Claude titles and discovers workflow children of cold parents", async () => {
    const project = join(process.env.OPENSCOUT_TAIL_CLAUDE_PROJECTS_ROOT!, "-tmp-metadata");
    const parent = join(project, "parent.jsonl");
    const workflow = join(project, "parent", "subagents", "workflows", "run-123");
    mkdirSync(workflow, { recursive: true });
    const records = [
      { type: "user", sessionId: "parent", cwd: "/tmp/arrivals", timestamp: new Date().toISOString(), message: { content: "hello" } },
      { type: "ai-title", aiTitle: "AI first" },
      { type: "agent-name", agentName: "Agent first" },
      { type: "custom-title", customTitle: "Custom first" },
      { type: "custom-title", customTitle: "Custom newest" },
      { type: "ai-title", aiTitle: "AI newer but lower priority" },
    ];
    writeFileSync(parent, records.map((r) => JSON.stringify(r)).join("\n") + "\n");
    writeFileSync(join(workflow, "agent-abc123.jsonl"), JSON.stringify({
      type: "assistant", timestamp: new Date().toISOString(), message: { content: "working" },
    }) + "\n");
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    utimesSync(parent, old, old);
    const discovery = await ClaudeSource.discoverTranscripts([], "shallow");
    expect(discovery.find((t) => t.subagentId === "abc123")).toMatchObject({
      parentSessionId: "parent", workflowRunId: "run-123", sessionId: "abc123", cwd: "/tmp/arrivals",
    });
    utimesSync(parent, new Date(), new Date());
    expect((await ClaudeSource.discoverTranscripts([])).find((t) => t.sessionId === "parent")?.title).toBe("Custom newest");
    expect((await ClaudeSource.discoverTranscripts([])).find((t) => t.sessionId === "parent")?.title).toBe("Custom newest");
  });

  test("Claude title falls back from agent name to AI title and refreshes on append", async () => {
    const project = join(process.env.OPENSCOUT_TAIL_CLAUDE_PROJECTS_ROOT!, "-tmp-titles");
    mkdirSync(project, { recursive: true });
    const path = join(project, "titles.jsonl");
    writeFileSync(path, '{"type":"ai-title","aiTitle":"First"}\n');
    expect((await ClaudeSource.discoverTranscripts([]))[0]?.title).toBe("First");
    writeFileSync(path, '{"type":"ai-title","aiTitle":"First"}\n{"type":"agent-name","agentName":"Named"}\n');
    expect((await ClaudeSource.discoverTranscripts([]))[0]?.title).toBe("Named");
  });

  const writeClaudeTitles = (sessionId: string, titles: Record<string, unknown>[]) => {
    const project = join(process.env.OPENSCOUT_TAIL_CLAUDE_PROJECTS_ROOT!, "-tmp-title-parts");
    mkdirSync(project, { recursive: true });
    const records = [
      { type: "user", sessionId, cwd: "/tmp/title-parts", timestamp: new Date().toISOString(), message: { content: "hello" } },
      ...titles,
    ];
    writeFileSync(join(project, `${sessionId}.jsonl`), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
  };
  const discoveredClaude = async (sessionId: string) =>
    (await ClaudeSource.discoverTranscripts([])).find((t) => t.sessionId === sessionId);

  test("Claude discovery reports each title kind beside the merged title", async () => {
    writeClaudeTitles("all-titles", [
      { type: "ai-title", aiTitle: "Old AI summary" },
      { type: "custom-title", customTitle: "Old custom name" },
      { type: "agent-name", agentName: "  Docs helper  " },
      { type: "custom-title", customTitle: " Release prep " },
      { type: "ai-title", aiTitle: "Fix the release checklist" },
    ]);
    expect(await discoveredClaude("all-titles")).toMatchObject({
      title: "Release prep",
      customTitle: "Release prep",
      agentName: "Docs helper",
      aiTitle: "Fix the release checklist",
    });
  });

  test("Claude discovery with only an AI title reports the other kinds as null", async () => {
    writeClaudeTitles("ai-only", [{ type: "ai-title", aiTitle: "Summarize the build logs" }]);
    expect(await discoveredClaude("ai-only")).toMatchObject({
      title: "Summarize the build logs",
      customTitle: null,
      agentName: null,
      aiTitle: "Summarize the build logs",
    });
  });

  test("Claude discovery keeps a relay-made custom title as the merged title and exposes Claude's own", async () => {
    const relayName = "relay-0b9e2f4a-5c1d-4e7f-8a3b-6d2c1e0f9a8b";
    writeClaudeTitles("relay-named", [
      { type: "ai-title", aiTitle: "Review the cache layer" },
      { type: "agent-name", agentName: "Cache reviewer" },
      { type: "custom-title", customTitle: relayName },
    ]);
    expect(await discoveredClaude("relay-named")).toMatchObject({
      title: relayName,
      customTitle: relayName,
      agentName: "Cache reviewer",
      aiTitle: "Review the cache layer",
    });
  });

  test("Claude discovery reads a blank title as null", async () => {
    writeClaudeTitles("blank-custom", [
      { type: "custom-title", customTitle: "   " },
      { type: "ai-title", aiTitle: "Draft the changelog" },
    ]);
    expect(await discoveredClaude("blank-custom")).toMatchObject({
      title: "Draft the changelog",
      customTitle: null,
      agentName: null,
      aiTitle: "Draft the changelog",
    });
  });

  test("Codex index uses the newest entry and tolerates partial lines", async () => {
    const root = process.env.OPENSCOUT_TAIL_CODEX_SESSIONS_ROOT!;
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "rollout.jsonl"), JSON.stringify({
      type: "session_meta", payload: { id: "codex-native", cwd: "/tmp/arrivals" },
    }));
    writeFileSync(join(root, "..", "session_index.jsonl"), [
      '{"id":"codex-native","thread_name":"Old"}',
      '{"id":"codex-native","thread_name":"New title"}',
      '{"id":',
    ].join("\n"));
    const title = async () => (await CodexSource.discoverTranscripts([]))[0]?.title;
    expect(await title()).toBe("New title");
    // The partial entry ends, then the index grows, then another one replaces it.
    const index = join(root, "..", "session_index.jsonl");
    appendFileSync(index, '"codex-native","thread_name":"Finished"}\n');
    expect(await title()).toBe("Finished");
    appendFileSync(index, '{"id":"codex-native","thread_name":"Renamed"}\n');
    expect(await title()).toBe("Renamed");
    writeFileSync(index, `{"id":"another","thread_name":"${"x".repeat(400)}"}\n`);
    expect(await title()).toBeNull();
  });

  test("a grown Codex rollout keeps its header and a replaced one is read again", async () => {
    const root = process.env.OPENSCOUT_TAIL_CODEX_SESSIONS_ROOT!;
    mkdirSync(root, { recursive: true });
    const path = join(root, "rollout.jsonl");
    const meta = (id: string, cwd?: string) => `${JSON.stringify({ type: "session_meta", payload: { id, ...(cwd ? { cwd } : {}) } })}\n`;
    const found = async () => (await CodexSource.discoverTranscripts([]))[0];
    // A header without a folder is not finished: the next line supplies it.
    writeFileSync(path, meta("first"));
    expect(await found()).toMatchObject({ sessionId: "first", cwd: null });
    appendFileSync(path, `${JSON.stringify({ type: "turn_context", payload: { cwd: "/tmp/one" } })}\n`);
    expect(await found()).toMatchObject({ sessionId: "first", cwd: "/tmp/one" });
    appendFileSync(path, `${JSON.stringify({ type: "turn_context", payload: { cwd: "/tmp/two" } })}\n`);
    expect(await found()).toMatchObject({ sessionId: "first", cwd: "/tmp/one", size: statSync(path).size });
    writeFileSync(path, meta("second", "/tmp/three") + "x".repeat(1_000));
    expect(await found()).toMatchObject({ sessionId: "second", cwd: "/tmp/three" });
  });

  test("Codex completed items preserve data and classify messages, commands, MCP and files", () => {
    const ctx = makeContext("codex", { source: "codex", sessionId: "native", transcriptPath: "/tmp/codex.jsonl",
      cwd: "/tmp", project: "tmp", harness: "unattributed", mtimeMs: 1, size: 1 });
    const items = [
      { type: "CommandExecution", command: ["git", "status"], exit_code: 0, duration_ms: 10, aggregated_output: "clean" },
      { type: "AgentMessage", text: "Done", phase: "final" },
      { type: "agent_message", text: "Checking", phase: "commentary" },
      { type: "McpToolCall", server: "scout", tool: "lookup", arguments: { query: "hello" } },
      { type: "FileChange", changes: [{ path: "src/file.ts", kind: "update" }] },
      { type: "Reasoning", text: "reason" }, { type: "SubAgentActivity" },
    ];
    const kinds = ["tool-result", "assistant", "assistant", "tool-result", "tool-result", "system", "system"];
    items.forEach((item, i) => {
      const raw = { type: "event_msg", timestamp: "2026-10-15T12:00:00Z", payload: { type: "item_completed", item } };
      const event = CodexSource.parseLine(JSON.stringify(raw), ctx)!;
      expect(event.kind).toBe(kinds[i]!);
      expect(event.raw).toEqual(raw);
      if (i === 0) expect(event.summary).toContain("git status");
      if (i === 4) expect(event.summary).toContain("src/file.ts");
    });
    expect(CodexSource.parseLine(JSON.stringify({ type: "response_item", payload: {
      type: "message", role: "developer", content: [{ type: "input_text", text: "instructions" }],
    } }), ctx)?.kind).toBe("system");
    for (const type of ["task_complete", "turn_aborted"]) {
      const raw = { type: "event_msg", payload: { type, duration_ms: 123, last_agent_message: "recap", reason: "interrupt" } };
      const event = CodexSource.parseLine(JSON.stringify(raw), ctx)!;
      expect(event.raw).toEqual(raw);
      expect(event.summary).toStartWith(type === "task_complete" ? "task complete" : "turn aborted");
    }
  });

  test("Claude turn end and recap keep raw fields and native child timestamps", () => {
    const ctx = makeContext("claude", { source: "claude", sessionId: "child", subagentId: "child",
      transcriptPath: "/tmp/agent-child.jsonl", cwd: "/tmp", project: "tmp", harness: "unattributed", mtimeMs: Date.now(), size: 1 });
    for (const subtype of ["turn_duration", "away_summary"]) {
      const raw = { type: "system", subtype, durationMs: 2345, summary: "Work recap", timestamp: "2026-10-15T12:00:00Z" };
      const event = ClaudeSource.parseLine(JSON.stringify(raw), ctx)!;
      expect(event.raw).toEqual(raw);
      expect(event.kind).toBe("system");
      expect(event.ts).toBe(Date.parse(raw.timestamp));
      expect(event.summary).toContain(subtype === "turn_duration" ? "2345" : "Work recap");
    }
    expect(ClaudeSource.parseLine(JSON.stringify({ type: "assistant", timestamp: "2026-10-15T12:00:00Z", message: { content: [
      { type: "tool_use", name: "Bash", input: { command: "git status", description: "Check working tree" } },
    ] } }), ctx)?.summary).toBe("Check working tree");
  });
});

test("title metadata reads the bounded tail and retains titles as appends push them out of that tail", async () => {
  const project = join(process.env.OPENSCOUT_TAIL_CLAUDE_PROJECTS_ROOT!, "-tmp-tail-titles");
  mkdirSync(project, { recursive: true });
  const path = join(project, "tail-title.jsonl");
  writeFileSync(path, [
    JSON.stringify({ type: "user", sessionId: "tail-title", cwd: "/tmp", timestamp: "2026-10-15T12:00:00Z" }),
    JSON.stringify({ type: "padding", value: "x".repeat(300_000) }),
    JSON.stringify({ type: "custom-title", customTitle: "From tail" }),
  ].join("\n") + "\n");
  expect((await ClaudeSource.discoverTranscripts([]))[0]?.title).toBe("From tail");
  appendFileSync(path, JSON.stringify({ type: "padding", value: "x".repeat(600_000) }) + "\n");
  expect((await ClaudeSource.discoverTranscripts([]))[0]).toMatchObject({ title: "From tail", customTitle: "From tail", aiTitle: null });
});

test("a growing Claude transcript is discovered from what it gained", async () => {
  const project = join(process.env.OPENSCOUT_TAIL_CLAUDE_PROJECTS_ROOT!, "-tmp-growing");
  mkdirSync(project, { recursive: true });
  const path = join(project, "growing.jsonl");
  const turn = (timestamp: string) => `${JSON.stringify({ type: "user", sessionId: "growing", cwd: "/tmp", timestamp })}\n`;
  const padding = (length: number) => `${JSON.stringify({ type: "padding", value: "x".repeat(length) })}\n`;
  writeFileSync(path, turn("2026-10-15T12:00:00Z") + padding(400_000) + turn("2026-10-15T12:01:00Z"));
  const probe = await open(path, "r");
  const reads = spyOn(Object.getPrototypeOf(probe) as typeof probe, "read");
  await probe.close();
  try {
    const discover = async () => {
      reads.mockClear();
      const [transcript] = await ClaudeSource.discoverTranscripts([]);
      const sizes = await Promise.all(reads.mock.results.map(async (read) => (await read.value as { bytesRead: number }).bytesRead));
      return { transcript, bytes: sizes.reduce((sum, size) => sum + size, 0) };
    };
    expect((await discover()).bytes).toBeGreaterThan(400_000);

    const cut = turn("2026-10-15T12:02:00Z");
    appendFileSync(path, `${JSON.stringify({ type: "custom-title", customTitle: "Named later" })}\n${cut.slice(0, 30)}`);
    let found = await discover();
    expect(found.bytes).toBeLessThan(1_000);
    expect(found.transcript).toMatchObject({ title: "Named later", lastEventAt: Date.parse("2026-10-15T12:01:00Z") });
    appendFileSync(path, cut.slice(30));
    found = await discover();
    expect(found.bytes).toBeLessThan(1_000);
    expect(found.transcript).toMatchObject({ title: "Named later", lastEventAt: Date.parse("2026-10-15T12:02:00Z") });

    // Only the bounded tail dates a transcript, however its turns were first read.
    appendFileSync(path, padding(300_000));
    await discover();
    appendFileSync(path, padding(300_000));
    found = await discover();
    expect(found.bytes).toBeLessThan(310_000);
    expect(found.transcript?.lastEventAt ?? null).toBeNull();
  } finally {
    reads.mockRestore();
  }
});

test("CodexSource projects assistant metadata and automation heartbeats before clipping", () => {
  const transcript: DiscoveredTranscript = {
    source: "codex",
    sessionId: "codex-hb-1",
    transcriptPath: "/tmp/codex-hb-1.jsonl",
    cwd: "/tmp/project",
    project: "project",
    harness: "scout-managed",
    mtimeMs: Date.now(),
    size: 512,
  };
  const ctx = makeContext("codex", transcript);
  const citation = "<oai-mem-citation>\n<citation_entries>\n" + "private".repeat(50) + "\n</citation_entries>\n</oai-mem-citation>";
  for (const record of [
    { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done.\n" + citation }] } },
    { type: "event_msg", payload: { type: "item_completed", item: { type: "AgentMessage", text: "Done.\n" + citation } } },
  ]) {
    const event = CodexSource.parseLine(JSON.stringify(record), ctx);
    expect(event?.summary).toBe("Done.");
    expect(event?.raw).toEqual(record);
  }
  const longMessage =
    "Checked all twelve mesh workers and confirmed zero dropped deliveries, zero orphaned cardless sessions, and healthy SQLite write-ahead log checkpoints across the entire rolling window today.";
  const rawXml = `<heartbeat><automation_id>repo-health-hourly</automation_id><decision>DONT_NOTIFY</decision><message>${longMessage} &amp; clean.</message></heartbeat>`;
  expect(rawXml.length).toBeGreaterThan(220);

  const responseEvent = CodexSource.parseLine(
    JSON.stringify({
      type: "response_item",
      timestamp: "2026-10-15T12:00:00Z",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: rawXml }],
      },
    }),
    ctx,
  );
  expect(responseEvent?.kind).toBe("assistant");
  expect(responseEvent?.summary).toStartWith("Checked all twelve mesh workers");
  expect(responseEvent?.summary).not.toContain("<heartbeat>");
  expect(responseEvent?.summary.length).toBeLessThanOrEqual(200);
  expect(responseEvent?.heartbeat).toEqual({
    automationId: "repo-health-hourly",
    quiet: true,
  });

  // User turns carrying <heartbeat> examples stay verbatim and never set assistant heartbeat metadata.
  const userExampleXml = "<heartbeat><automation_id>example</automation_id><decision>DONT_NOTIFY</decision><message>Example prompt</message></heartbeat>";
  const userEvent = CodexSource.parseLine(
    JSON.stringify({
      type: "response_item",
      timestamp: "2026-10-15T12:01:00Z",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: userExampleXml }],
      },
    }),
    ctx,
  );
  expect(userEvent?.kind).toBe("user");
  expect(userEvent?.summary).toContain("<heartbeat>");
  expect(userEvent?.heartbeat).toBeUndefined();
});
