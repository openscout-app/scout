import { describe, expect, test } from "bun:test";
import {
  capabilitiesFromInputRoute,
  findBlindUserMessageAfterOffset,
  waitForBlindUserMessage,
} from "./session-input-port.js";
import type { SessionInputRoute } from "./session-input-route.js";

describe("capabilitiesFromInputRoute", () => {
  test("projects live_direct routes into harness-neutral capabilities narrowed by static ceiling", () => {
    const codexRuntime: SessionInputRoute = {
      kind: "live_direct",
      via: "runtime",
      location: "scout-runtime",
      provenance: "observed",
      activity: "busy",
      canSteerWhileBusy: true,
      canQueue: false,
      alternatives: [],
      label: "Reply directly",
      reason: "Live transport",
    };
    expect(capabilitiesFromInputRoute("codex", codexRuntime)).toEqual({
      accept: true,
      steering: "inject",
      correlation: "id",
      turn: "busy",
      reason: "Live transport",
      via: "runtime",
    });

    // External Codex daemon uses text correlation even though steering is inject.
    const codexDaemon: SessionInputRoute = { ...codexRuntime, via: "codex-daemon" };
    expect(capabilitiesFromInputRoute("codex", codexDaemon)).toMatchObject({
      accept: true,
      steering: "inject",
      correlation: "text",
      turn: "busy",
      via: "codex-daemon",
    });

    // Claude static stream-json runtime narrows to "queue".
    const claudeRuntime: SessionInputRoute = { ...codexRuntime, via: "runtime" };
    expect(capabilitiesFromInputRoute("claude", claudeRuntime)).toMatchObject({
      accept: true,
      steering: "queue",
      correlation: "id",
      turn: "busy",
    });

    // A live Claude Channel MCP socket supports native mid-turn injection.
    const claudeChannel: SessionInputRoute = { ...codexRuntime, via: "claude-channel" };
    expect(capabilitiesFromInputRoute("claude", claudeChannel)).toMatchObject({
      accept: true,
      steering: "inject",
      correlation: "text",
      turn: "busy",
    });

    // Unknown harness ceiling is "none": never widens past ceiling.
    expect(capabilitiesFromInputRoute("unknown-harness", codexRuntime)).toMatchObject({
      accept: true,
      steering: "none",
      correlation: "id",
    });
  });

  test("maps blocked, stopped, live_host, and handoff_only routes accurately", () => {
    const gate: SessionInputRoute = {
      kind: "answer_gate",
      via: "permission",
      location: "pane-1",
      provenance: "observed",
      activity: "waiting",
      canSteerWhileBusy: false,
      canQueue: false,
      alternatives: [],
      label: "Answer first",
      reason: "Waiting on permission.",
    };
    expect(capabilitiesFromInputRoute("codex", gate)).toEqual({
      accept: false,
      steering: "none",
      correlation: "text",
      turn: "blocked",
      reason: "Waiting on permission.",
      via: "permission",
    });

    const resume: SessionInputRoute = {
      kind: "resume",
      via: "harness",
      location: null,
      provenance: "inferred",
      activity: "unknown",
      canSteerWhileBusy: false,
      canQueue: false,
      alternatives: [],
      label: "Resume",
      reason: "Stopped session.",
    };
    expect(capabilitiesFromInputRoute("codex", resume)).toMatchObject({
      accept: true,
      steering: "none",
      correlation: "text",
      turn: "stopped",
    });

    const handoff: SessionInputRoute = {
      kind: "handoff_only",
      via: null,
      location: null,
      provenance: "unobserved",
      activity: "unknown",
      canSteerWhileBusy: false,
      canQueue: false,
      alternatives: [],
      label: "Hand off",
      reason: "No verified surface.",
    };
    expect(capabilitiesFromInputRoute("codex", handoff)).toEqual({
      accept: false,
      steering: "none",
      correlation: "text",
      turn: "unknown",
      reason: "No verified surface.",
    });
  });
});

describe("blind local transcript matcher", () => {
  test("never matches older prompts before afterByteOffset and matches appended Codex, Claude, and Pi prompts", () => {
    const oldLine = `${JSON.stringify({
      timestamp: "2026-06-02T15:00:00.000Z",
      type: "event_msg",
      payload: { type: "user_message", message: "go" },
    })}\n`;
    const offset = Buffer.byteLength(oldLine, "utf8");

    // No new bytes appended after offset: MUST NOT match older "go".
    expect(findBlindUserMessageAfterOffset({
      transcriptPath: "/Users/guest/.codex/sessions/2026/06/02/rollout-abc.jsonl",
      content: oldLine,
      afterByteOffset: offset,
      expectedBody: "go",
      adapterType: "codex",
    })).toBeNull();

    // Appended Codex prompt with extra whitespace matches after offset.
    const appendedCodex = `${JSON.stringify({
      timestamp: "2026-06-02T15:01:00.000Z",
      type: "response_item",
      payload: { type: "message", role: "user", id: "cx-new", content: [{ type: "input_text", text: "go   now\nplease" }] },
    })}\n`;
    const matchedCodex = findBlindUserMessageAfterOffset({
      transcriptPath: "/Users/guest/.codex/sessions/2026/06/02/rollout-abc.jsonl",
      content: oldLine + appendedCodex,
      afterByteOffset: offset,
      expectedBody: "go now please",
      adapterType: "codex",
    });
    expect(matchedCodex).toMatchObject({ id: "cx-new", text: "go   now\nplease" });

    // Appended Claude prompt with system-reminder wrapper strips wrapper and matches operator words.
    const appendedClaude = `${JSON.stringify({
      type: "user",
      uuid: "cl-new",
      timestamp: "2026-06-02T15:02:00.000Z",
      message: { role: "user", content: "<system-reminder>ignore</system-reminder>\nrun the suite" },
    })}\n`;
    const matchedClaude = findBlindUserMessageAfterOffset({
      transcriptPath: "/Users/guest/.claude/projects/-Users-guest-app/s1.jsonl",
      content: oldLine + appendedClaude,
      afterByteOffset: offset,
      expectedBody: "run the suite",
      adapterType: "claude-code",
    });
    expect(matchedClaude).toMatchObject({ id: "cl-new", text: "run the suite" });
  });

  test("waitForBlindUserMessage polls until appended line appears and returns null on timeout", async () => {
    const header = `${JSON.stringify({ type: "event_msg", payload: { type: "user_message", message: "old" } })}\n`;
    const offset = Buffer.byteLength(header, "utf8");
    const added = `${JSON.stringify({ type: "event_msg", payload: { type: "user_message", id: "m-2", message: "ship it" } })}\n`;

    let reads = 0;
    const found = await waitForBlindUserMessage({
      transcriptPath: "/Users/guest/.codex/sessions/2026/06/02/rollout-poll.jsonl",
      afterByteOffset: offset,
      expectedBody: "ship it",
      adapterType: "codex",
      timeoutMs: 500,
      pollIntervalMs: 10,
      readTranscript: async () => {
        reads += 1;
        return reads >= 2 ? header + added : header;
      },
    });
    expect(found).toMatchObject({ id: "m-2", text: "ship it" });
    expect(reads).toBe(2);

    const timedOut = await waitForBlindUserMessage({
      transcriptPath: "/Users/guest/.codex/sessions/2026/06/02/rollout-poll.jsonl",
      afterByteOffset: offset,
      expectedBody: "never written",
      adapterType: "codex",
      timeoutMs: 30,
      pollIntervalMs: 10,
      readTranscript: async () => header,
    });
    expect(timedOut).toBeNull();
  });
});
