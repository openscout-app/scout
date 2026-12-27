import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { registerSecretValue, resetSecretRegistryForTests } from "@openscout/agent-sessions/secret-redaction";
import { AntigravitySource } from "./antigravity-source.js";
import { brokerRouter } from "../broker-trpc-router.js";
import { __testing, readTailEventsForSession, readTailSessionUsage } from "./service.js";
import type { DiscoveredProcess, DiscoveredTranscript, DiscoverySnapshot, TailEvent } from "./types.js";

test("Antigravity discovery and history preserve native identity across conversations in one workspace", async () => {
  const root = mkdtempSync(join(tmpdir(), "scout-agy-"));
  const previous = process.env.OPENSCOUT_TAIL_ANTIGRAVITY_ROOT;
  process.env.OPENSCOUT_TAIL_ANTIGRAVITY_ROOT = root;
  const first = "11111111-1111-4111-8111-111111111111", second = "22222222-2222-4222-8222-222222222222";
  const empty = "33333333-3333-4333-8333-333333333333";
  const cwd = join(root, "a project");
  const logPath = (id: string) => join(root, "brain", id, ".system_generated", "logs");
  try {
    const index = new Database(join(root, "conversation_summaries.db"));
    try {
      index.exec("CREATE TABLE conversation_summaries (conversation_id, title, workspace_uris, status, last_modified_time)");
      for (const id of [first, second, empty]) {
        index.query("INSERT INTO conversation_summaries VALUES (?,?,?,?,?)").run(id, "Native title",
          JSON.stringify([pathToFileURL(cwd).href]), "CASCADE_RUN_STATUS_IDLE", new Date().toISOString());
        mkdirSync(logPath(id), { recursive: true });
      }
    } finally { index.close(); }

    const steps = [
      { type: "USER_INPUT", source: "USER_EXPLICIT", content: "<USER_REQUEST>Question</USER_REQUEST><ADDITIONAL_METADATA>private</ADDITIONAL_METADATA>" },
      { type: "PLANNER_RESPONSE", thinking: "private", tool_calls: [{ name: "list_files", args: { token: "private" } }] },
      { type: "PLANNER_RESPONSE", thinking: "private", content: "Answer" },
      { type: "PLANNER_RESPONSE", thinking: "private" },
      { type: "GENERIC", content: "private" },
      { type: "USER_INPUT", source: "USER_EXPLICIT", content: "Question" },
    ].map((step, step_index) => JSON.stringify({ ...step, step_index, created_at: "2025-01-01T00:00:00Z" })).join("\n");
    for (const id of [first, second]) writeFileSync(join(logPath(id), "transcript.jsonl"), steps + "\n");

    const processes: DiscoveredProcess[] = [{ pid: 7, ppid: 1, command: "agy", etime: "01:00", cwd,
      parentChain: [], source: "antigravity", harness: "unattributed", nativeSessionId: first }];
    const transcripts = await AntigravitySource.discoverTranscripts(processes, "hot");
    expect(transcripts.map(row => row.sessionId).sort()).toEqual([first, second]);
    expect(transcripts[0]).toMatchObject({ cwd, project: "a project", title: "Native title", status: "idle" });
    const discovery: DiscoverySnapshot = { processes, transcripts, generatedAt: Date.now(),
      totals: { total: 1, scoutManaged: 0, hudsonManaged: 0, unattributed: 1, transcripts: 2 } };
    const a = await readTailEventsForSession(first, { discovery });
    const b = await readTailEventsForSession(second, { discovery });
    expect(a?.events.map(e => [e.kind, e.summary, e.pid])).toEqual([
      ["user", "Question", 7], ["tool", "list_files", 7], ["assistant", "Answer", 7], ["user", "Question", 7],
    ]);
    expect(b?.events[0].pid).toBeLessThan(0);
    const resumed = { ...discovery, processes: [{ ...processes[0]!, pid: 9, nativeSessionId: second }] };
    expect((await readTailEventsForSession(second, { discovery: resumed }))?.events[0]?.pid).toBe(9);
    expect((await readTailEventsForSession(first, { discovery: resumed }))?.events[0]?.pid).toBeLessThan(0);
    expect(JSON.stringify(a?.events)).not.toContain("private");
    expect(await readTailEventsForSession("transcript", { discovery })).toBeNull();
    expect((await readTailEventsForSession(join(logPath(second), "transcript.jsonl"), { discovery }))?.transcript.sessionId).toBe(second);

    // Exercise the same recent query that scout tail uses, with another harness
    // occupying the newest slot and a file-backed conversation outside discovery.
    const caller = brokerRouter.createCaller({});
    const removeSubscriber = __testing.addPublicSubscriberWithoutLoop(() => {});
    try {
      await __testing.refreshDiscovery([{ ...AntigravitySource, discoverProcesses: () => processes }]);
      const history = await caller.tail.recent({ sources: ["antigravity"], transcripts: true, limit: 20 });
      const repeats = history.events.filter(e => e.sessionId === first && e.summary === "Question");
      expect(repeats.map(e => e.id).sort()).toEqual([`antigravity:${first}:0`, `antigravity:${first}:5`]);
    } finally {
      removeSubscriber();
      __testing.clearWatchers();
    }
    await __testing.refreshDiscovery([{ ...AntigravitySource, discoverProcesses: () => processes }]);
    const reply = a!.events.at(-1)!;
    __testing.pushEvent({ ...reply, id: "hidden", ts: reply.ts + 1, source: "codex", kind: "tool" });
    expect((await caller.tail.recent({ plain: true, limit: 1 })).events).toEqual([]);
    const visible = await caller.tail.recent({ plain: true, limit: 1, transcripts: true });
    expect(visible.events).toHaveLength(1);
    expect(visible.events[0]?.source).toBe("antigravity");
    __testing.pushEvent(reply);
    __testing.pushEvent({ ...reply, id: "newer", source: "codex", ts: reply.ts + 1 });
    const filter = { limit: 1, sources: ["antigravity"] };
    expect((await caller.tail.recent(filter)).events.map(event => event.id)).toEqual([reply.id]);
    expect((await caller.tail.recent({ ...filter, transcripts: true })).events).toHaveLength(1);
    const old = new Date(0);
    utimesSync(join(logPath(first), "transcript.jsonl"), old, old);
    expect((await AntigravitySource.discoverTranscripts([], "hot")).map(t => t.sessionId)).toEqual([second]);
    __testing.resetTailEventBuffers();
    await __testing.refreshDiscovery([{ ...AntigravitySource, discoverProcesses: () => processes }]);
    const exact = { ...filter, transcripts: true, sessionId: first };
    expect((await caller.tail.recent(exact)).events[0]?.sessionId).toBe(first);
    expect((await caller.tail.recent({ ...exact, sources: ["other"] })).events).toEqual([]);
    expect(AntigravitySource.findTranscript?.("../" + first)).toBeNull();
  } finally {
    __testing.clearWatchers();
    __testing.resetDiscovery();
    __testing.resetTailEventBuffers();
    if (previous === undefined) delete process.env.OPENSCOUT_TAIL_ANTIGRAVITY_ROOT;
    else process.env.OPENSCOUT_TAIL_ANTIGRAVITY_ROOT = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("Antigravity emits structured tool events, diffs, multi-tool batches, failed exit codes, and usage", async () => {
  const root = mkdtempSync(join(tmpdir(), "scout-agy-tools-"));
  const previous = process.env.OPENSCOUT_TAIL_ANTIGRAVITY_ROOT;
  process.env.OPENSCOUT_TAIL_ANTIGRAVITY_ROOT = root;
  const sessionId = "44444444-4444-4444-8444-444444444444";
  const cwd = join(root, "workspace");
  const logDir = join(root, "brain", sessionId, ".system_generated", "logs");
  try {
    mkdirSync(logDir, { recursive: true });
    const index = new Database(join(root, "conversation_summaries.db"));
    try {
      index.exec("CREATE TABLE conversation_summaries (conversation_id, title, workspace_uris, status, last_modified_time)");
      index.query("INSERT INTO conversation_summaries VALUES (?,?,?,?,?)").run(
        sessionId,
        "Rich tool trace",
        JSON.stringify([pathToFileURL(cwd).href]),
        "CASCADE_RUN_STATUS_BUSY",
        new Date().toISOString(),
      );
    } finally {
      index.close();
    }

    const steps = [
      {
        type: "USER_INPUT",
        source: "USER_EXPLICIT",
        content: "<USER_REQUEST>Update the session header and run tests</USER_REQUEST>",
      },
      {
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        model: "gemini-4-carbon-high",
        input_tokens: 1200,
        cache_read_tokens: 4000,
        output_tokens: 320,
        content: "Reading the header and updating the checklist.",
        tool_calls: [
          {
            name: "update_steps",
            args: {
              steps: JSON.stringify([
                { title: "Audit header", status: "done" },
                { title: "Patch header", status: "in_progress" },
              ]),
            },
          },
          {
            name: "read_file",
            args: {
              Path: JSON.stringify("/workspace/src/Header.tsx"),
              StartLine: JSON.stringify(1),
              EndLine: JSON.stringify(60),
            },
          },
          {
            name: "edit_file",
            args: {
              Path: JSON.stringify("/workspace/src/Header.tsx"),
              Target: JSON.stringify("const tint = null;\nreturn <div />;"),
              Replacement: JSON.stringify("const tint = \"#4285f4\";\nconst size = 14;\nreturn <div />;"),
            },
          },
        ],
      },
      { type: "GENERIC", source: "MODEL", content: "OK" },
      { type: "GENERIC", source: "MODEL", content: "Showing lines 1-60" },
      { type: "GENERIC", source: "MODEL", content: "Made 1 replacement" },
      {
        type: "PLANNER_RESPONSE",
        source: "MODEL",
        model: "gemini-4-carbon-high",
        input_tokens: 800,
        cache_read_tokens: 5200,
        output_tokens: 140,
        tool_calls: [
          {
            name: "run_command",
            args: {
              CommandLine: JSON.stringify("bun test src/Header.test.tsx"),
              toolSummary: JSON.stringify("Run header unit tests"),
            },
          },
        ],
      },
      {
        type: "GENERIC",
        source: "MODEL",
        content: "Created At: 2026-11-24T20:00:01Z\nCommand exited with code 2.\n\nCommand output:\n1 fail",
      },
    ].map((step, step_index) => JSON.stringify({
      ...step,
      step_index,
      created_at: `2026-11-24T20:00:0${step_index}Z`,
    })).join("\n");
    writeFileSync(join(logDir, "transcript.jsonl"), `${steps}\n`);

    const transcripts = await AntigravitySource.discoverTranscripts([], "hot");
    expect(transcripts[0]?.status).toBe("busy");
    const discovery: DiscoverySnapshot = {
      processes: [],
      transcripts,
      generatedAt: Date.now(),
      totals: { total: 0, scoutManaged: 0, hudsonManaged: 0, unattributed: 0, transcripts: transcripts.length },
    };

    const replay = await readTailEventsForSession(sessionId, { discovery });
    expect(replay?.events.map((event) => [event.kind, event.summary])).toEqual([
      ["user", "Update the session header and run tests"],
      ["assistant", "Reading the header and updating the checklist."],
      ["tool", "update_steps"],
      ["tool", "read_file · /workspace/src/Header.tsx:1-60"],
      ["tool", "edit_file · /workspace/src/Header.tsx"],
      ["tool", "run_command · bun test src/Header.test.tsx"],
      ["tool-result", "run_command → exit 2 · 1 output line"],
    ]);

    const editEvent = replay?.events.find((event) => event.summary === "edit_file · /workspace/src/Header.tsx");
    expect(editEvent?.raw).toMatchObject({
      tool: "Edit",
      toolName: "edit_file",
      path: "/workspace/src/Header.tsx",
      diff: { add: 2, del: 1 },
    });

    await __testing.refreshDiscovery([AntigravitySource]);
    const usage = await readTailSessionUsage([sessionId]);
    expect(usage.sessions[0]).toMatchObject({
      sessionId,
      source: "antigravity",
      model: "gemini-4-carbon-high",
      tokens: {
        input: 2000,
        cacheRead: 9200,
        output: 460,
        cacheWrite: 0,
      },
    });
  } finally {
    __testing.clearWatchers();
    __testing.resetDiscovery();
    __testing.resetTailEventBuffers();
    if (previous === undefined) delete process.env.OPENSCOUT_TAIL_ANTIGRAVITY_ROOT;
    else process.env.OPENSCOUT_TAIL_ANTIGRAVITY_ROOT = previous;
    rmSync(root, { recursive: true, force: true });
  }
});

test("live Tail and history pair parallel Antigravity calls across a watcher restart", async () => {
  const root = mkdtempSync(join(tmpdir(), "scout-agy-tools-"));
  const sessionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const logs = join(root, "brain", sessionId, ".system_generated", "logs");
  const path = join(logs, "transcript.jsonl");
  mkdirSync(logs, { recursive: true });
  const line = (index: number, step: object) => JSON.stringify({
    step_index: index + 9, created_at: "2025-01-01T12:00:00Z", source: "MODEL", ...step,
  }) + "\n";
  const planner = {
    type: "PLANNER_RESPONSE", content: "Checking the changes", thinking: "private",
    tool_calls: [
      { name: "run_command", args: { CommandLine: "git diff --stat", extra: "private" } },
      { name: "read_file", args: { Path: "src/main.ts", StartLine: 2, EndLine: 5 } },
    ],
  };
  const result = (output: string, status = "DONE") => ({
    type: "GENERIC", status, content: "Created At: 2025-01-01T12:00:00Z\nCompleted At: 2025-01-01T12:00:01Z\n" + output,
  });
  const output = "Command exited with code 0.\n\nCommand output:\n2 files changed";
  const process: DiscoveredProcess = { pid: 7, ppid: 1, command: "agy", etime: "01:00", cwd: root,
    parentChain: [], source: "antigravity", harness: "unattributed", nativeSessionId: sessionId };
  const transcript: DiscoveredTranscript = { source: "antigravity", cwd: root, project: "demo", harness: "unattributed",
    sessionId, transcriptPath: path, mtimeMs: Date.now(), size: 0 };
  const discovery: DiscoverySnapshot = { processes: [process], transcripts: [transcript], generatedAt: Date.now(),
    totals: { total: 1, scoutManaged: 0, hudsonManaged: 0, unattributed: 1, transcripts: 1 } };
  const live: TailEvent[] = [];
  const unsubscribe = __testing.addPublicSubscriberWithoutLoop(event => live.push(event));
  try {
    writeFileSync(path, line(0, planner));
    const watcher = await __testing.installWatcher({ source: AntigravitySource, process, transcript });
    appendFileSync(path, line(1, result(output)) + line(2, { ...result("Read failed", "ERROR"), error: "Missing file" })
      + line(3, planner) + line(5, result("Reading", "RUNNING"))
      + line(6, result("Unattributed output")) + line(7, { type: "GENERIC", content: "private" })
      + line(8, { type: "PLANNER_RESPONSE", tool_calls: [planner.tool_calls[1]] })
      + line(9, result("Showing lines 2-5 of 10\nAPI_TOKEN=fixture-unregistered-secret\nfile body")));
    await __testing.pumpWatcher(watcher);
    const history = (await readTailEventsForSession(sessionId, { discovery }))!.events;
    const [message, command, file, finished, failed] = history;
    expect(history.map(e => e.kind)).toEqual(["assistant", "tool", "tool", "tool-result", "tool-result",
      "assistant", "tool", "tool", "tool-result", "tool-result", "tool", "tool-result"]);
    expect(new Set(history.map(e => e.id)).size).toBe(history.length);
    expect(message?.id).toBe(`antigravity:${sessionId}:9`);
    expect(command).toMatchObject({ summary: "run_command · git diff --stat", raw: { input: { CommandLine: "git diff --stat" } } });
    expect(file?.summary).toBe("read_file · src/main.ts:2-5");
    expect(finished).toMatchObject({ summary: "run_command → exit 0 · 2 files changed",
      raw: { tool_use_id: command?.id, tool_name: "run_command", status: "DONE", output } });
    expect(failed).toMatchObject({ summary: "read_file → error · Missing file",
      raw: { tool_use_id: file?.id, error: "Missing file" } });
    expect(history[8]).toMatchObject({ summary: "read_file → running", raw: { tool_use_id: history[7]?.id } });
    expect(history[9]?.summary).toBe("tool → done");
    expect(JSON.stringify(history)).not.toContain("fixture-unregistered-secret");
    expect(history[11]?.summary).toBe("read_file → read lines 2–5");
    expect(history[11]?.raw).toMatchObject({ output: "Showing lines 2-5 of 10\nAPI_TOKEN=[REDACTED]\nfile body" });
    expect(history[9]?.raw).not.toHaveProperty("tool_use_id");
    expect(live.map(e => [e.id, e.summary])).toEqual(history.slice(3).map(e => [e.id, e.summary]));
    expect(JSON.stringify(history)).not.toContain("private");
    __testing.pushEvent(message!);
    __testing.pushEvent(command!);
    __testing.pushEvent(file!);
    const recent = await brokerRouter.createCaller({}).tail.recent({ sources: ["antigravity"], limit: 20 });
    expect(recent.events.map(e => e.id)).toEqual(history.map(e => e.id));
  } finally {
    unsubscribe();
    __testing.clearWatchers();
    __testing.resetTailEventBuffers();
    rmSync(root, { recursive: true, force: true });
  }
});

test("long Antigravity assistant replies preserve full raw.content instead of truncating at 1000 chars", async () => {
  const root = mkdtempSync(join(tmpdir(), "scout-agy-long-reply-"));
  const sessionId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const logs = join(root, "brain", sessionId, ".system_generated", "logs");
  const path = join(logs, "transcript.jsonl");
  mkdirSync(logs, { recursive: true });
  const longReply = `${"A".repeat(1500)} MIDDLE_MARKER ${"B".repeat(1500)} END_MARKER`;
  const longToolOut = `${"X".repeat(1500)} TOOL_TAIL`;
  const lines = [
    JSON.stringify({
      step_index: 1,
      created_at: "2025-01-01T12:00:00Z",
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      content: longReply,
      tool_calls: [{ name: "run_command", args: { CommandLine: "echo hi" } }],
    }),
    JSON.stringify({
      step_index: 2,
      created_at: "2025-01-01T12:00:01Z",
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      content: `Created At: 2025-01-01T12:00:00Z\nCompleted At: 2025-01-01T12:00:01Z\nCommand exited with code 0.\n\nCommand output:\n${longToolOut}`,
    }),
  ].join("\n") + "\n";
  const transcript: DiscoveredTranscript = {
    source: "antigravity",
    cwd: root,
    project: "demo",
    harness: "unattributed",
    sessionId,
    transcriptPath: path,
    mtimeMs: Date.now(),
    size: lines.length,
  };
  const discovery: DiscoverySnapshot = {
    processes: [],
    transcripts: [transcript],
    generatedAt: Date.now(),
    totals: { total: 0, scoutManaged: 0, hudsonManaged: 0, unattributed: 0, transcripts: 1 },
  };
  try {
    writeFileSync(path, lines);
    const history = (await readTailEventsForSession(sessionId, { discovery }))!.events;
    const reply = history.find((e) => e.kind === "assistant");
    const toolResult = history.find((e) => e.kind === "tool-result");
    const replyContent = (reply?.raw as { content?: string } | undefined)?.content ?? "";
    const toolOutput = (toolResult?.raw as { output?: string } | undefined)?.output ?? "";
    expect(replyContent).toBe(longReply);
    expect(replyContent).not.toContain("[truncated ");
    expect(toolOutput).toContain("[truncated ");
  } finally {
    __testing.resetTailEventBuffers();
    rmSync(root, { recursive: true, force: true });
  }
});

test("expands Antigravity @[Quote] pills from Picked element accessible name metadata cleanly", async () => {
  const root = mkdtempSync(join(tmpdir(), "scout-agy-quote-"));
  const sessionId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
  const logs = join(root, "brain", sessionId, ".system_generated", "logs");
  const path = join(logs, "transcript.jsonl");
  mkdirSync(logs, { recursive: true });
  const longQuote = `Header ${"word ".repeat(80)}tail`;
  const lines = [
    JSON.stringify({
      step_index: 0,
      created_at: "2025-01-01T12:00:00Z",
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      content: [
        "<USER_REQUEST>@[Quote]\nCan you explain why this failed?</USER_REQUEST>",
        "<ADDITIONAL_METADATA>",
        "Picked <div> element at (10, 20)",
        "  role: region",
        "  accessible name: TypeError: cannot read properties of undefined (reading 'sessions')",
        "  private_internal_token: do-not-leak",
        "</ADDITIONAL_METADATA>",
      ].join("\n"),
    }),
    JSON.stringify({
      step_index: 1,
      created_at: "2025-01-01T12:00:05Z",
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      content: [
        "<USER_REQUEST>Please summarize @[Quote]</USER_REQUEST>",
        "<ADDITIONAL_METADATA>",
        `Picked <p> element\n  accessible name: "${longQuote}"`,
        "</ADDITIONAL_METADATA>",
      ].join("\n"),
    }),
    JSON.stringify({
      step_index: 2,
      created_at: "2025-01-01T12:00:10Z",
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      content: "<USER_REQUEST>No quote here</USER_REQUEST><ADDITIONAL_METADATA>Picked <span> element\naccessible name: secret-unquoted</ADDITIONAL_METADATA>",
    }),
  ].join("\n") + "\n";
  const transcript: DiscoveredTranscript = {
    source: "antigravity",
    cwd: root,
    project: "demo",
    harness: "unattributed",
    sessionId,
    transcriptPath: path,
    mtimeMs: Date.now(),
    size: lines.length,
  };
  const discovery: DiscoverySnapshot = {
    processes: [],
    transcripts: [transcript],
    generatedAt: Date.now(),
    totals: { total: 0, scoutManaged: 0, hudsonManaged: 0, unattributed: 0, transcripts: 1 },
  };
  try {
    writeFileSync(path, lines);
    const history = (await readTailEventsForSession(sessionId, { discovery }))!.events;
    expect(history).toHaveLength(3);
    expect(history[0]?.summary).toBe(
      "> TypeError: cannot read properties of undefined (reading 'sessions')\nCan you explain why this failed?",
    );
    expect((history[0]?.raw as { content?: string })?.content).toBe(
      "> TypeError: cannot read properties of undefined (reading 'sessions')\nCan you explain why this failed?",
    );
    expect(JSON.stringify(history[0])).not.toContain("@[Quote]");
    expect(JSON.stringify(history[0])).not.toContain("do-not-leak");

    const secondContent = (history[1]?.raw as { content?: string })?.content ?? "";
    expect(secondContent.startsWith("Please summarize > Header ")).toBe(true);
    expect(secondContent).toContain("…");
    expect(secondContent.length).toBeLessThanOrEqual("Please summarize > ".length + 240);

    expect(history[2]?.summary).toBe("No quote here");
    expect(JSON.stringify(history[2])).not.toContain("secret-unquoted");
  } finally {
    __testing.resetTailEventBuffers();
    rmSync(root, { recursive: true, force: true });
  }
});

test("hardens Antigravity @[Quote] expansion against empty names, positional holes, surplus placeholders, and text amplification", async () => {
  const root = mkdtempSync(join(tmpdir(), "scout-agy-quote-hardened-"));
  const sessionId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const logs = join(root, "brain", sessionId, ".system_generated", "logs");
  const path = join(logs, "transcript.jsonl");
  mkdirSync(logs, { recursive: true });

  const tenBlocks = Array.from({ length: 10 }, (_, idx) =>
    `Picked <div> element\n  accessible name: Quote #${idx + 1}`,
  ).join("\n");
  const tenPlaceholders = Array.from({ length: 10 }, () => "@[Quote]").join(" | ");

  const longQuoteBlocks = Array.from({ length: 8 }, (_, idx) =>
    `Picked <p> element\n  accessible name: Item${idx + 1}-${"q".repeat(210)}`,
  ).join("\n");
  const eightPlaceholders = Array.from({ length: 8 }, () => "@[Quote]").join("\n");

  const lines = [
    // Empty accessible name must not swallow next line; positional hole must not shift block 1; surplus placeholder must stay intact.
    JSON.stringify({
      step_index: 0,
      created_at: "2025-01-01T12:00:00Z",
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      content: [
        "<USER_REQUEST>First: @[Quote]\nSecond: @[Quote]\nSurplus: @[Quote]</USER_REQUEST>",
        "<ADDITIONAL_METADATA>",
        "Picked <div> element",
        "  accessible name:   ",
        "  private_next_line: do-not-swallow-secret",
        "Picked <span> element",
        "  accessible name: Visible second quote",
        "</ADDITIONAL_METADATA>",
      ].join("\n"),
    }),
    // Max 8 quotes expanded even when 10 blocks + 10 placeholders exist.
    JSON.stringify({
      step_index: 1,
      created_at: "2025-01-01T12:00:05Z",
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      content: `<USER_REQUEST>${tenPlaceholders}</USER_REQUEST><ADDITIONAL_METADATA>${tenBlocks}</ADDITIONAL_METADATA>`,
    }),
    // Total expanded quote chars capped at 1,200 even with 8 valid long quotes.
    JSON.stringify({
      step_index: 2,
      created_at: "2025-01-01T12:00:10Z",
      source: "USER_EXPLICIT",
      type: "USER_INPUT",
      content: `<USER_REQUEST>${eightPlaceholders}</USER_REQUEST><ADDITIONAL_METADATA>${longQuoteBlocks}</ADDITIONAL_METADATA>`,
    }),
  ].join("\n") + "\n";

  const transcript: DiscoveredTranscript = {
    source: "antigravity",
    cwd: root,
    project: "demo",
    harness: "unattributed",
    sessionId,
    transcriptPath: path,
    mtimeMs: Date.now(),
    size: lines.length,
  };
  const discovery: DiscoverySnapshot = {
    processes: [],
    transcripts: [transcript],
    generatedAt: Date.now(),
    totals: { total: 0, scoutManaged: 0, hudsonManaged: 0, unattributed: 0, transcripts: 1 },
  };

  try {
    writeFileSync(path, lines);
    const history = (await readTailEventsForSession(sessionId, { discovery }))!.events;
    expect(history).toHaveLength(3);

    const firstContent = (history[0]?.raw as { content?: string })?.content ?? "";
    expect(firstContent).toBe("First: @[Quote]\nSecond: > Visible second quote\nSurplus: @[Quote]");
    expect(JSON.stringify(history[0])).not.toContain("do-not-swallow-secret");

    const secondContent = (history[1]?.raw as { content?: string })?.content ?? "";
    expect(secondContent).toContain("> Quote #1");
    expect(secondContent).toContain("> Quote #8");
    expect(secondContent).not.toContain("> Quote #9");
    expect(secondContent).not.toContain("> Quote #10");
    expect(secondContent.match(/@\[Quote\]/gu)?.length).toBe(2);

    const thirdContent = (history[2]?.raw as { content?: string })?.content ?? "";
    const expandedLines = thirdContent.split("\n").filter((line) => line.startsWith("> "));
    const unexpandedLines = thirdContent.split("\n").filter((line) => line === "@[Quote]");
    expect(expandedLines.length).toBe(5);
    expect(unexpandedLines.length).toBe(3);
    const totalExpandedQuoteChars = expandedLines.reduce((sum, line) => sum + line.slice(2).length, 0);
    expect(totalExpandedQuoteChars).toBeLessThanOrEqual(1_200);
  } finally {
    __testing.resetTailEventBuffers();
    rmSync(root, { recursive: true, force: true });
  }
});

test("redacts registered secrets spanning 64,000-char and 1,000-char truncation boundaries without leaking prefixes", async () => {
  const root = mkdtempSync(join(tmpdir(), "scout-agy-redact-boundary-"));
  const sessionId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
  const logs = join(root, "brain", sessionId, ".system_generated", "logs");
  const path = join(logs, "transcript.jsonl");
  mkdirSync(logs, { recursive: true });

  const boundarySecret64k = "SECRET_BOUNDARY_64K_PREFIX_1234567890_SUFFIX_END";
  const boundarySecret1k = "SECRET_BOUNDARY_1K_PREFIX_ABCDEFGHIJ_SUFFIX_END";
  registerSecretValue(boundarySecret64k, "boundary-test-64k");
  registerSecretValue(boundarySecret1k, "boundary-test-1k");

  // Place secrets so they span offset 63,975..64,023 (across 64,000) and offset 980..1,027 (across 1,000).
  const longMessage = `${"A".repeat(63_975)}${boundarySecret64k}${"Z".repeat(500)}`;
  const longToolOutput = `${"B".repeat(980)}${boundarySecret1k}${"Y".repeat(200)}`;

  const lines = [
    JSON.stringify({
      step_index: 0,
      created_at: "2025-01-01T12:00:00Z",
      source: "MODEL",
      type: "PLANNER_RESPONSE",
      content: longMessage,
    }),
    JSON.stringify({
      step_index: 1,
      created_at: "2025-01-01T12:00:01Z",
      source: "MODEL",
      type: "GENERIC",
      status: "DONE",
      content: `Created At: 2025-01-01T12:00:00Z\nCompleted At: 2025-01-01T12:00:01Z\n${longToolOutput}`,
    }),
  ].join("\n") + "\n";

  const transcript: DiscoveredTranscript = {
    source: "antigravity",
    cwd: root,
    project: "demo",
    harness: "unattributed",
    sessionId,
    transcriptPath: path,
    mtimeMs: Date.now(),
    size: lines.length,
  };
  const discovery: DiscoverySnapshot = {
    processes: [],
    transcripts: [transcript],
    generatedAt: Date.now(),
    totals: { total: 0, scoutManaged: 0, hudsonManaged: 0, unattributed: 0, transcripts: 1 },
  };

  try {
    writeFileSync(path, lines);
    const history = (await readTailEventsForSession(sessionId, { discovery }))!.events;
    expect(history).toHaveLength(2);

    const assistantContent = (history[0]?.raw as { content?: string })?.content ?? "";
    expect(assistantContent).toContain("[redacted]");
    expect(assistantContent).toContain("[truncated ");
    expect(assistantContent).not.toContain("SECRET_BOUNDARY_64K");
    expect(assistantContent).not.toContain(boundarySecret64k.slice(0, 12));

    // Also test compactEvent directly via pushEvent for a raw field spanning 1,000 chars that wasn't pre-scrubbed.
    const live: TailEvent[] = [];
    const unsub = __testing.addPublicSubscriberWithoutLoop((ev) => live.push(ev));
    try {
      __testing.pushEvent({
        id: `boundary-1k:${sessionId}`,
        ts: Date.now(),
        sessionId,
        source: "antigravity",
        kind: "tool-result",
        summary: "boundary test",
        raw: { output: longToolOutput },
        pid: 1,
        parentPid: null,
        cwd: root,
        project: "demo",
        harness: "unattributed",
      });
    } finally {
      unsub();
    }
    const pushedOutput = (live[0]?.raw as { output?: string })?.output ?? "";
    expect(pushedOutput).toContain("[redacted]");
    expect(pushedOutput).toContain("[truncated ");
    expect(pushedOutput).not.toContain("SECRET_BOUNDARY_1K");
    expect(pushedOutput).not.toContain(boundarySecret1k.slice(0, 12));
  } finally {
    resetSecretRegistryForTests();
    __testing.resetTailEventBuffers();
    rmSync(root, { recursive: true, force: true });
  }
});

test("AC-1 pure disk projection covers pre-transcript DB-only tabs, >48h history in scope=all, workspace-less tabs, subagent nesting, multi-lock processes, and ghost filtering", async () => {
  const root = mkdtempSync(join(tmpdir(), "scout-agy-ac1-"));
  const previous = process.env.OPENSCOUT_TAIL_ANTIGRAVITY_ROOT;
  process.env.OPENSCOUT_TAIL_ANTIGRAVITY_ROOT = root;

  const preTranscriptId = "10000000-0000-4000-8000-000000000001";
  const oldIdleId = "10000000-0000-4000-8000-000000000002";
  const workspaceLessId = "10000000-0000-4000-8000-000000000003";
  const parentBusyId = "10000000-0000-4000-8000-000000000004";
  const childSubagentId = "10000000-0000-4000-8000-000000000005";
  const waitingParentId = "10000000-0000-4000-8000-000000000006";
  const deletedGhostId = "10000000-0000-4000-8000-000000000007";

  const cwd = join(root, "repo");
  mkdirSync(join(root, "conversations"), { recursive: true });

  try {
    const db = new Database(join(root, "conversation_summaries.db"));
    try {
      db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT,
          workspace_uris TEXT,
          status TEXT,
          updated_at TEXT,
          parent_conversation_id TEXT,
          not_fully_idle INTEGER,
          has_waiting_steps INTEGER,
          killed INTEGER
        );
      `);
      const nowIso = new Date().toISOString();
      const fiveDaysAgoIso = new Date(Date.now() - 5 * 24 * 60 * 60_000).toISOString();
      const wsJson = JSON.stringify([pathToFileURL(cwd).href]);

      // 1. Brand-new <5s pre-transcript conversation (only conversations/<id>.db exists)
      db.query("INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?)").run(
        preTranscriptId, "Brand New Tab", wsJson, "CASCADE_RUN_STATUS_RUNNING", nowIso, "", 0, 0, 0,
      );
      writeFileSync(join(root, "conversations", `${preTranscriptId}.db`), "sqlite-bytes");

      // 2. >48h (5-day-old) idle conversation
      db.query("INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?)").run(
        oldIdleId, "Last Week Research", wsJson, "CASCADE_RUN_STATUS_IDLE", fiveDaysAgoIso, "", 0, 0, 0,
      );
      const oldLogs = join(root, "brain", oldIdleId, ".system_generated", "logs");
      mkdirSync(oldLogs, { recursive: true });
      const oldJsonl = join(oldLogs, "transcript.jsonl");
      writeFileSync(
        oldJsonl,
        `${JSON.stringify({ step_index: 0, created_at: fiveDaysAgoIso, type: "USER_INPUT", source: "USER_EXPLICIT", content: "Old ask" })}\n`,
      );
      const fiveDaysAgoDate = new Date(Date.now() - 5 * 24 * 60 * 60_000);
      utimesSync(oldJsonl, fiveDaysAgoDate, fiveDaysAgoDate);

      // 3. Workspace-less open conversation
      db.query("INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?)").run(
        workspaceLessId, "Scratchpad No Workspace", "[]", "CASCADE_RUN_STATUS_IDLE", fiveDaysAgoIso, "", 0, 0, 0,
      );
      writeFileSync(join(root, "conversations", `${workspaceLessId}.db`), "sqlite-bytes");
      utimesSync(join(root, "conversations", `${workspaceLessId}.db`), fiveDaysAgoDate, fiveDaysAgoDate);

      // 4 & 5. Parent marked IDLE in status but `not_fully_idle = 1` with an active child subagent
      db.query("INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?)").run(
        parentBusyId, "Parent With Subagent", wsJson, "CASCADE_RUN_STATUS_IDLE", nowIso, "", 1, 0, 0,
      );
      writeFileSync(join(root, "conversations", `${parentBusyId}.db`), "sqlite-bytes");

      db.query("INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?)").run(
        childSubagentId, "Child Explorer", wsJson, "CASCADE_RUN_STATUS_RUNNING", nowIso, parentBusyId, 0, 0, 0,
      );
      writeFileSync(join(root, "conversations", `${childSubagentId}.db`), "sqlite-bytes");

      // 6. Waiting parent (`has_waiting_steps = 1`)
      db.query("INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?)").run(
        waitingParentId, "Waiting Approval", wsJson, "CASCADE_RUN_STATUS_IDLE", fiveDaysAgoIso, "", 0, 1, 0,
      );
      writeFileSync(join(root, "conversations", `${waitingParentId}.db`), "sqlite-bytes");
      utimesSync(join(root, "conversations", `${waitingParentId}.db`), fiveDaysAgoDate, fiveDaysAgoDate);

      // 7. Deleted-on-disk idle summary ghost (no conversations/<id>.db, no brain/<id>) -> must be excluded
      db.query("INSERT INTO conversation_summaries VALUES (?,?,?,?,?,?,?,?,?)").run(
        deletedGhostId, "Deleted Ghost", wsJson, "CASCADE_RUN_STATUS_IDLE", nowIso, "", 0, 0, 0,
      );
    } finally {
      db.close();
    }

    // Multi-lock language_server holding both preTranscriptId and 5-day-old workspaceLessId
    const processes: DiscoveredProcess[] = [
      {
        pid: 4242,
        ppid: 1,
        command: "/Applications/Antigravity.app/Contents/MacOS/language_server",
        etime: "20:00",
        cwd: "/",
        parentChain: [],
        source: "antigravity",
        harness: "unattributed",
        nativeSessionId: preTranscriptId,
        nativeSessionIds: [preTranscriptId, workspaceLessId],
      },
    ];

    // Hot discovery includes live/open/waiting sessions even if 5 days old, while omitting closed 5-day-old idle tab
    const hot = await AntigravitySource.discoverTranscripts(processes, "hot");
    const hotIds = new Set(hot.map((row) => row.sessionId));
    expect(hotIds.has(preTranscriptId)).toBe(true);
    expect(hotIds.has(workspaceLessId)).toBe(true); // exempt because isOpen === true via multi-lock!
    expect(hotIds.has(waitingParentId)).toBe(true); // exempt because status === 'waiting'!
    expect(hotIds.has(parentBusyId)).toBe(true);
    expect(hotIds.has(childSubagentId)).toBe(true);
    expect(hotIds.has(oldIdleId)).toBe(false);
    expect(hotIds.has(deletedGhostId)).toBe(false);

    // Full inventory (`scope = "all"`) includes the 5-day-old closed idle tab with zero 24h/48h cliff
    const all = await AntigravitySource.discoverTranscripts(processes, "all");
    const byId = new Map(all.map((row) => [row.sessionId, row]));
    expect(byId.has(oldIdleId)).toBe(true);
    expect(byId.has(deletedGhostId)).toBe(false);

    expect(byId.get(preTranscriptId)).toMatchObject({
      transcriptPending: true,
      status: "busy",
      isOpen: true,
    });
    expect(byId.get(workspaceLessId)).toMatchObject({
      cwd: null,
      project: "",
      isOpen: true,
      status: "idle",
    });
    expect(byId.get(parentBusyId)?.status).toBe("busy");
    expect(byId.get(childSubagentId)?.parentSessionId).toBe(parentBusyId);
    expect(byId.get(waitingParentId)?.status).toBe("waiting");
  } finally {
    if (previous === undefined) delete process.env.OPENSCOUT_TAIL_ANTIGRAVITY_ROOT;
    else process.env.OPENSCOUT_TAIL_ANTIGRAVITY_ROOT = previous;
    rmSync(root, { recursive: true, force: true });
  }
});
