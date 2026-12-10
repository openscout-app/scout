import { beforeEach, describe, expect, test } from "bun:test";

import { ClaudeSource } from "./claude-source.js";
import { CodexSource } from "./codex-source.js";
import {
  joinSessionModels,
  latestTailSessionModel,
  modelFromTailRaw,
  resetSessionModelsForTest,
  withSessionModels,
} from "./session-model.js";
import { parsedEventsToArray, type DiscoveredTranscript, type TailContext } from "./types.js";

beforeEach(() => {
  resetSessionModelsForTest();
});

function context(source: string, sessionId: string): TailContext {
  const transcript: DiscoveredTranscript = {
    source,
    transcriptPath: `/example/${sessionId}.jsonl`,
    sessionId,
    cwd: "/example/project",
    project: "project",
    harness: "unattributed",
    mtimeMs: 0,
    size: 0,
  };
  return {
    process: {
      pid: 1,
      ppid: 0,
      command: source,
      etime: "00:01",
      cwd: "/example/project",
      harness: "unattributed",
      parentChain: [],
      source,
    },
    transcript,
    transcriptPath: transcript.transcriptPath,
    lineOffset: 0,
    state: {},
  };
}

describe("modelFromTailRaw", () => {
  test("reads each harness's own field", () => {
    expect(modelFromTailRaw({ type: "assistant", message: { role: "assistant", model: "claude-opus-5-5" } }))
      .toBe("claude-opus-5-5");
    expect(modelFromTailRaw({ type: "turn_context", payload: { model: "gpt-6.1-sol" } })).toBe("gpt-6.1-sol");
    expect(modelFromTailRaw({ message: { role: "assistant", modelID: "kimi-k3" }, parts: [] })).toBe("kimi-k3");
    expect(modelFromTailRaw({ message: { model: { modelID: "gemini-4-pro" } } })).toBe("gemini-4-pro");
    expect(modelFromTailRaw({ model_id: "grok-4.7" })).toBe("grok-4.7");
    expect(modelFromTailRaw({ model_name: "swe-2-high" })).toBe("swe-2-high");
  });

  test("ignores Claude's synthetic turns and records without a model", () => {
    expect(modelFromTailRaw({ message: { role: "assistant", model: "<synthetic>" } })).toBeNull();
    expect(modelFromTailRaw({ type: "user", message: { role: "user", content: "hi" } })).toBeNull();
    expect(modelFromTailRaw(null)).toBeNull();
  });
});

describe("withSessionModels", () => {
  test("Claude assistant lines carry message.model", () => {
    const source = withSessionModels(ClaudeSource);
    const ctx = context("claude", "claude-session");
    const line = JSON.stringify({
      type: "assistant",
      sessionId: "claude-session",
      timestamp: "2026-12-01T10:00:00.000Z",
      message: { role: "assistant", model: "claude-opus-5-5", content: [{ type: "text", text: "Done." }] },
    });
    const [event] = parsedEventsToArray(source.parseLine(line, ctx));
    expect(event?.kind).toBe("assistant");
    expect(event?.model).toBe("claude-opus-5-5");
    expect(ctx.transcript.model).toBe("claude-opus-5-5");
    expect(latestTailSessionModel("claude", "claude-session")).toBe("claude-opus-5-5");
  });

  test("Codex replies inherit the turn_context model", () => {
    const source = withSessionModels(CodexSource);
    const ctx = context("codex", "codex-session");
    const turn = JSON.stringify({
      type: "turn_context",
      timestamp: "2026-12-01T10:00:00.000Z",
      payload: { model: "gpt-6.1-sol", cwd: "/example/project" },
    });
    const reply = JSON.stringify({
      type: "response_item",
      timestamp: "2026-12-01T10:00:05.000Z",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Fixed." }] },
    });
    const [turnEvent] = parsedEventsToArray(source.parseLine(turn, ctx));
    const [replyEvent] = parsedEventsToArray(source.parseLine(reply, { ...ctx, lineOffset: 1 }));
    expect(turnEvent?.model).toBe("gpt-6.1-sol");
    expect(replyEvent?.kind).toBe("assistant");
    expect(replyEvent?.model).toBe("gpt-6.1-sol");
  });

  test("a later read of the same session inherits the model without the turn line", () => {
    const source = withSessionModels(CodexSource);
    source.parseLine(
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.1-sol" } }),
      context("codex", "codex-session"),
    );
    const reply = JSON.stringify({
      type: "response_item",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Again." }] },
    });
    const [event] = parsedEventsToArray(source.parseLine(reply, context("codex", "codex-session")));
    expect(event?.model).toBe("gpt-6.1-sol");
  });

  test("events stay without a model when the transcript names none", () => {
    const source = withSessionModels(CodexSource);
    const reply = JSON.stringify({
      type: "response_item",
      payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Hi." }] },
    });
    const [event] = parsedEventsToArray(source.parseLine(reply, context("codex", "other-session")));
    expect(event).toBeDefined();
    expect(event?.model).toBeUndefined();
  });

  test("discovered transcripts pick up the latest model of their session", () => {
    const source = withSessionModels(CodexSource);
    source.parseLine(
      JSON.stringify({ type: "turn_context", payload: { model: "gpt-6.1-sol" } }),
      context("codex", "codex-session"),
    );
    const [known, unknown] = joinSessionModels([
      context("codex", "codex-session").transcript,
      context("codex", "quiet-session").transcript,
    ]);
    expect(known?.model).toBe("gpt-6.1-sol");
    expect(unknown?.model).toBeUndefined();
  });
});
