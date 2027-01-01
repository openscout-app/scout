import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { TranscriptTailer } from "./transcript-tailer.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("TranscriptTailer", () => {
  test("incrementally tails Claude Code JSONL with byte offsets and buffers partial lines", async () => {
    const dir = makeTempDir("scout-tailer-claude-");
    const transcript = join(dir, "session.jsonl");

    const line1 = JSON.stringify({
      type: "assistant",
      uuid: "u-1",
      timestamp: "2026-12-01T12:00:00.000Z",
      message: {
        id: "msg_1",
        role: "assistant",
        content: [
          { type: "text", text: "Let me write the summary." },
          { type: "tool_use", id: "tu_1", name: "Write", input: { file_path: "docs/summary.md" } },
        ],
      },
    });
    const line2 = JSON.stringify({
      type: "user",
      uuid: "u-2",
      timestamp: "2026-12-01T12:00:02.000Z",
      message: {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "tu_1", content: "Saved docs/summary.md", is_error: false },
        ],
      },
    });

    // Write first full line plus half of second line (incomplete write).
    const splitAt = Math.floor(line2.length / 2);
    writeFileSync(transcript, `${line1}\n${line2.slice(0, splitAt)}`, "utf8");

    const tailer = new TranscriptTailer();
    const pass1 = await tailer.tail(transcript, {
      sessionId: "sess_1",
      harness: "claude",
      projectRoot: dir,
    });

    expect(pass1.events.map((e) => e.kind)).toEqual(["turn.assistant", "tool.start"]);
    expect(pass1.candidatePaths).toEqual([join(dir, "docs/summary.md")]);
    expect(pass1.bytesRead).toBeGreaterThan(0);

    // Re-tailing with no new bytes produces zero events.
    const passNoop = await tailer.tail(transcript, {
      sessionId: "sess_1",
      harness: "claude",
      projectRoot: dir,
    });
    expect(passNoop.events).toHaveLength(0);
    expect(passNoop.bytesRead).toBe(0);

    // Finish writing second line + a third assistant message.
    const line3 = JSON.stringify({
      type: "assistant",
      uuid: "u-3",
      timestamp: "2026-12-01T12:00:04.000Z",
      message: {
        id: "msg_2",
        role: "assistant",
        content: [{ type: "text", text: "Summary is ready." }],
      },
    });
    appendFileSync(transcript, `${line2.slice(splitAt)}\n${line3}\n`, "utf8");

    const pass2 = await tailer.tail(transcript, {
      sessionId: "sess_1",
      harness: "claude",
      projectRoot: dir,
    });
    expect(pass2.events.map((e) => e.kind)).toEqual(["tool.end", "turn.assistant"]);
    expect(pass2.events[0]?.payload.toolUseId).toBe("tu_1");
    expect(pass2.events[1]?.payload.text).toBe("Summary is ready.");
  });

  test("tails Codex JSONL rollout format without duplicating events", async () => {
    const dir = makeTempDir("scout-tailer-codex-");
    const transcript = join(dir, "rollout.jsonl");

    const lines = [
      JSON.stringify({
        timestamp: "2026-12-01T12:05:00.000Z",
        type: "response_item",
        payload: {
          type: "message",
          role: "assistant",
          content: [{ type: "output_text", text: "Building chart." }],
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-01T12:05:01.000Z",
        type: "response_item",
        payload: {
          type: "function_call",
          name: "write_file",
          call_id: "call_1",
          arguments: JSON.stringify({ path: "charts/perf.png" }),
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-01T12:05:02.000Z",
        type: "response_item",
        payload: {
          type: "function_call_output",
          call_id: "call_1",
          output: "ok",
        },
      }),
      JSON.stringify({
        timestamp: "2026-12-01T12:05:03.000Z",
        type: "event_msg",
        payload: { type: "task_complete" },
      }),
    ];
    writeFileSync(transcript, `${lines.join("\n")}\n`, "utf8");

    const tailer = new TranscriptTailer();
    const result = await tailer.tail(transcript, {
      sessionId: "sess_codex_1",
      harness: "codex",
      projectRoot: dir,
    });

    expect(result.events.map((e) => e.kind)).toEqual([
      "turn.assistant",
      "tool.start",
      "tool.end",
      "turn.done",
    ]);
    expect(result.candidatePaths).toEqual([join(dir, "charts/perf.png")]);

    // Truncating and rewriting the exact same first line should still dedupe by eventId.
    writeFileSync(transcript, `${lines[0]}\n`, "utf8");
    const afterTruncate = await tailer.tail(transcript, {
      sessionId: "sess_codex_1",
      harness: "codex",
      projectRoot: dir,
    });
    expect(afterTruncate.events).toHaveLength(0);
  });

  test("shared Codex replies exclude host metadata before clipping but keep operator examples", async () => {
    const dir = makeTempDir("codex-citations-");
    const transcript = join(dir, "rollout.jsonl");
    const citation = "<oai-mem-citation>\n<citation_entries>\n" + "private".repeat(1500) + "\n</citation_entries>\n</oai-mem-citation>";
    const records = [
      { type: "event_msg", payload: { type: "user_message", message: "What is <oai-mem-citation>?" } },
      { type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done.\n" + citation }] } },
      { type: "event_msg", payload: { type: "agent_message", message: "Another answer.\n" + citation } },
      { type: "event_msg", payload: { type: "agent_message", message: citation } },
      { type: "event_msg", payload: { type: "task_complete" } },
    ];
    writeFileSync(transcript, records.map(record => JSON.stringify(record)).join("\n") + "\n");
    const { events } = await new TranscriptTailer().tail(transcript, { sessionId: "shared", harness: "codex", projectRoot: dir });
    expect(events.map(event => [event.kind, event.payload.text])).toEqual([
      ["turn.user", "What is <oai-mem-citation>?"], ["turn.assistant", "Done."], ["turn.assistant", "Another answer."], ["turn.done", undefined],
    ]);
  });

  test("deduplicates Codex response_item/event_msg user pairs and skips harness-only environment_context", async () => {
    const dir = makeTempDir("codex-dedupe-");
    const transcript = join(dir, "codex-users.jsonl");
    const lines = [
      JSON.stringify({ timestamp: "2026-06-02T15:00:00.000Z", type: "event_msg", payload: { type: "task_started", turn_id: "t1" } }),
      JSON.stringify({ timestamp: "2026-06-02T15:00:00.100Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context><cwd>/tmp</cwd></environment_context>" }] } }),
      JSON.stringify({ timestamp: "2026-06-02T15:00:01.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Ship the lock fix" }] } }),
      JSON.stringify({ timestamp: "2026-06-02T15:00:01.050Z", type: "event_msg", payload: { type: "user_message", message: "Ship the lock fix" } }),
      JSON.stringify({ timestamp: "2026-06-02T15:00:02.000Z", type: "event_msg", payload: { type: "agent_message", message: "Checking deliver.ts" } }),
      JSON.stringify({ timestamp: "2026-06-02T15:00:03.000Z", type: "event_msg", payload: { type: "user_message", message: "Keep tests green" } }),
    ];
    writeFileSync(transcript, `${lines.join("\n")}\n`, "utf8");

    const tailer = new TranscriptTailer();
    const result = await tailer.tail(transcript, {
      sessionId: "sess_codex_dedupe",
      harness: "codex",
      projectRoot: dir,
    });

    const userEvents = result.events.filter((e) => e.kind === "turn.user");
    expect(userEvents.map((e) => e.payload.text)).toEqual([
      "Ship the lock fix",
      "Keep tests green",
    ]);
  });

  test("emits turn.done for Claude end_turn text replies without closing early on split thinking blocks", async () => {
    const dir = makeTempDir("scout-tailer-claude-done-");
    const transcript = join(dir, "claude-done.jsonl");
    const lines = [
      JSON.stringify({
        type: "user",
        uuid: "u-prompt",
        timestamp: "2026-12-01T12:10:00.000Z",
        message: { role: "user", content: "Inspect README.md and summarize." },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "u-think",
        timestamp: "2026-12-01T12:10:01.000Z",
        message: {
          id: "msg_final",
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "thinking", thinking: "Reading and formatting." }],
        },
      }),
      JSON.stringify({
        type: "assistant",
        uuid: "u-answer",
        timestamp: "2026-12-01T12:10:02.000Z",
        message: {
          id: "msg_final",
          role: "assistant",
          stop_reason: "end_turn",
          content: [{ type: "text", text: "**Ready**\n\n- Bullet one\n- Bullet two" }],
        },
      }),
      JSON.stringify({
        type: "system",
        uuid: "u-stop-hook",
        subtype: "stop_hook_summary",
        timestamp: "2026-12-01T12:10:03.000Z",
      }),
    ];
    writeFileSync(transcript, `${lines.join("\n")}\n`, "utf8");

    const tailer = new TranscriptTailer();
    const result = await tailer.tail(transcript, {
      sessionId: "sess_claude_done",
      harness: "claude",
      projectRoot: dir,
    });

    expect(result.events.map((e) => e.kind)).toEqual([
      "turn.user",
      "turn.assistant",
      "turn.done",
      "turn.done",
    ]);
    expect(result.events[0]?.payload.text).toBe("Inspect README.md and summarize.");
    expect(result.events[1]?.payload.text).toContain("Bullet two");
    expect(result.events[2]?.payload.reason).toBe("end_turn");
    expect(result.events[3]?.payload.reason).toBe("stop_hook_summary");
  });

  test("an unpinned Claude tail drops host wrappers and keeps the operator's words", async () => {
    const dir = makeTempDir("scout-tailer-claude-markup-");
    const transcript = join(dir, "session.jsonl");
    const lines = [
      JSON.stringify({
        type: "user",
        uuid: "u-reminder",
        timestamp: "2026-12-01T12:20:00.000Z",
        message: { role: "user", content: "<system-reminder>private</system-reminder>\nInspect README.md and summarize." },
      }),
      JSON.stringify({
        type: "user",
        uuid: "u-only",
        timestamp: "2026-12-01T12:20:01.000Z",
        message: { role: "user", content: "<system-reminder>private</system-reminder>" },
      }),
    ];
    writeFileSync(transcript, `${lines.join("\n")}\n`, "utf8");

    const result = await new TranscriptTailer().tail(transcript, {
      sessionId: "sess_claude_markup",
      harness: "claude",
      projectRoot: dir,
    });

    expect(result.events.map((event) => event.payload.text)).toEqual(["Inspect README.md and summarize."]);
    expect(JSON.stringify(result.events)).not.toContain("system-reminder");
    expect(JSON.stringify(result.events)).not.toContain("private");
  });
});
