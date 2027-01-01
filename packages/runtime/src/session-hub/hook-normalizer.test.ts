import { afterEach, describe, expect, test } from "bun:test";
import { registerSecretValue, resetSecretRegistryForTests } from "@openscout/agent-sessions/secret-redaction";

import { normalizeHookPayload } from "./hook-normalizer.js";

afterEach(() => {
  resetSecretRegistryForTests();
});

function deterministicIds() {
  let seq = 0;
  return () => `ev_${++seq}`;
}

describe("hook-normalizer", () => {
  test("normalizes all Claude Code hook lifecycle events", () => {
    const createEventId = deterministicIds();
    const base = {
      session_id: "sess_claude_1",
      cwd: "/workspace/demo-app",
      transcript_path: "/workspace/.claude/sess_claude_1.jsonl",
    };

    const start = normalizeHookPayload(
      {
        harness: "claude",
        receivedAt: 1_700_000_000_000,
        payload: { ...base, hook_event_name: "SessionStart", model: "claude-sonnet-4" },
      },
      { createEventId },
    );
    expect(start.sessionId).toBe("sess_claude_1");
    expect(start.projectName).toBe("demo-app");
    expect(start.transcriptPath).toBe("/workspace/.claude/sess_claude_1.jsonl");
    expect(start.events.map((e) => e.kind)).toEqual(["session.upsert", "session.status"]);
    expect(start.events[0]?.payload.model).toBe("claude-sonnet-4");

    const prompt = normalizeHookPayload(
      {
        harness: "claude",
        receivedAt: 1_700_000_001_000,
        payload: { ...base, hook_event_name: "UserPromptSubmit", prompt: "Generate architecture diagram" },
      },
      { createEventId },
    );
    expect(prompt.events.map((e) => e.kind)).toEqual(["turn.user", "session.status"]);
    expect(prompt.events[0]?.payload.text).toBe("Generate architecture diagram");

    const wrapped = normalizeHookPayload(
      {
        harness: "claude",
        receivedAt: 1_700_000_001_100,
        payload: { ...base, hook_event_name: "UserPromptSubmit", prompt: "<system-reminder>private</system-reminder>\nGenerate architecture diagram" },
      },
      { createEventId },
    );
    expect(wrapped.events[0]?.payload.text).toBe("Generate architecture diagram");

    const preTool = normalizeHookPayload(
      {
        harness: "claude",
        receivedAt: 1_700_000_002_000,
        payload: {
          ...base,
          hook_event_name: "PreToolUse",
          tool_name: "Write",
          tool_use_id: "tu_1",
          tool_input: { file_path: "docs/diagram.arc.json", api_key: "sk-secret-value" },
        },
      },
      { createEventId },
    );
    expect(preTool.events.map((e) => e.kind)).toEqual(["tool.start"]);
    expect(preTool.candidatePaths).toEqual(["/workspace/demo-app/docs/diagram.arc.json"]);
    expect((preTool.events[0]?.payload.toolInput as Record<string, unknown>).api_key).toBe("[redacted]");

    const perm = normalizeHookPayload(
      {
        harness: "claude",
        receivedAt: 1_700_000_003_000,
        payload: {
          ...base,
          hook_event_name: "PermissionRequest",
          request_id: "perm_1",
          tool_name: "Bash",
          tool_input: { command: "rm -rf dist" },
        },
      },
      { createEventId },
    );
    expect(perm.events.map((e) => e.kind)).toEqual(["permission.requested", "session.status"]);
    expect(perm.events[0]?.payload.requestId).toBe("perm_1");
    expect(perm.events[1]?.payload.status).toBe("waiting_permission");

    const postTool = normalizeHookPayload(
      {
        harness: "claude",
        receivedAt: 1_700_000_004_000,
        payload: {
          ...base,
          hook_event_name: "PostToolUse",
          tool_name: "Write",
          tool_use_id: "tu_1",
          tool_input: { file_path: "docs/diagram.arc.json" },
          tool_response: { createdFiles: ["screenshots/preview.png"], output: "Wrote 2 files" },
        },
      },
      { createEventId },
    );
    expect(postTool.events.map((e) => e.kind)).toEqual(["tool.end"]);
    expect(postTool.candidatePaths).toEqual([
      "/workspace/demo-app/docs/diagram.arc.json",
      "/workspace/demo-app/screenshots/preview.png",
    ]);

    const subStop = normalizeHookPayload(
      {
        harness: "claude",
        receivedAt: 1_700_000_005_000,
        payload: { ...base, hook_event_name: "SubagentStop", agent_id: "sub_1", agent_type: "research" },
      },
      { createEventId },
    );
    expect(subStop.events.map((e) => e.kind)).toEqual(["turn.done"]);
    expect(subStop.events[0]?.payload.subagent).toBe(true);

    const stop = normalizeHookPayload(
      {
        harness: "claude",
        receivedAt: 1_700_000_006_000,
        payload: {
          ...base,
          hook_event_name: "Stop",
          last_assistant_message: "Finished creating the diagram.",
        },
      },
      { createEventId },
    );
    expect(stop.events.map((e) => e.kind)).toEqual(["turn.assistant", "turn.done", "session.status"]);
    expect(stop.events[2]?.payload.status).toBe("idle");

    const end = normalizeHookPayload(
      {
        harness: "claude",
        receivedAt: 1_700_000_007_000,
        payload: { ...base, hook_event_name: "SessionEnd", reason: "user_exit" },
      },
      { createEventId },
    );
    expect(end.events.map((e) => e.kind)).toEqual(["session.status"]);
    expect(end.events[0]?.payload.status).toBe("completed");
  });

  test("normalizes Codex CLI notify and hook payloads including patch file paths", () => {
    const createEventId = deterministicIds();

    const notify = normalizeHookPayload(
      {
        harness: "codex",
        receivedAt: 1_700_000_010_000,
        payload: {
          type: "agent-turn-complete",
          "thread-id": "thr_codex_9",
          "turn-id": "turn_42",
          cwd: "/workspace/service",
          "input-messages": ["Render a summary PDF"],
          "last-assistant-message": "Rendered reports/summary.pdf.\n<oai-mem-citation>\n<citation_entries>prior</citation_entries>\n</oai-mem-citation>",
        },
      },
      { createEventId },
    );
    expect(notify.sessionId).toBe("thr_codex_9");
    expect(notify.projectName).toBe("service");
    expect(notify.events.map((e) => e.kind)).toEqual([
      "turn.user",
      "turn.assistant",
      "turn.done",
      "session.status",
    ]);
    expect(notify.events[0]?.turnId).toBe("turn_42");
    expect(notify.events[1]?.payload.text).toBe("Rendered reports/summary.pdf.");

    const postPatch = normalizeHookPayload(
      {
        harness: "codex",
        receivedAt: 1_700_000_011_000,
        payload: {
          hook_event_name: "PostToolUse",
          session_id: "thr_codex_9",
          cwd: "/workspace/service",
          tool_name: "apply_patch",
          call_id: "call_7",
          input: "*** Begin Patch\n*** Add File: docs/report.md\n+# Report\n*** End Patch",
          output: "Success",
        },
      },
      { createEventId },
    );
    expect(postPatch.events.map((e) => e.kind)).toEqual(["tool.end"]);
    expect(postPatch.candidatePaths).toEqual(["/workspace/service/docs/report.md"]);
  });

  test("redacts registered secrets and credential patterns in free-form tool output before truncation", () => {
    const createEventId = deterministicIds();
    const customSecret = "my-custom-registered-secret-value-99";
    registerSecretValue(customSecret, "test");

    const hubToken = "oshub_live_abcdef1234567890abcd";
    const bridgeToken = "osbr_live_9876543210fedcba9876";
    const turnCred = "st1.payloadSegment123456.signatureSegment123456";
    const ghToken = "ghp_1234567890abcdefghij1234567890abcdef";
    const bearer = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.parttwo.partthree";
    const envSecret = "super_secret_env_value_42";

    const rawOutput = [
      `Hub: ${hubToken}`,
      `Bridge: ${bridgeToken}`,
      `Turn: ${turnCred}`,
      `GitHub: ${ghToken}`,
      `Header: Authorization: Bearer ${bearer}`,
      `URL: https://deploy:s3cr3tpass@example.com/hook`,
      `OPENSCOUT_API_KEY=${envSecret}`,
      `Registered: ${customSecret}`,
      "x".repeat(2_020),
      // Secret placed across the 2048-char truncation boundary must still be scrubbed before clipping.
      `sk-ant-boundarysecret1234567890abcdef`,
    ].join("\n");

    const res = normalizeHookPayload(
      {
        harness: "claude",
        receivedAt: 1_700_000_020_000,
        payload: {
          session_id: "sess_redact_1",
          cwd: "/workspace/demo-app",
          hook_event_name: "PostToolUse",
          tool_name: "Bash",
          tool_use_id: "tu_redact",
          tool_input: { command: `curl -H "Authorization: Bearer ${bearer}" https://api.example.com` },
          tool_response: { stdout: rawOutput },
        },
      },
      { createEventId },
    );

    const payload = res.events[0]?.payload as {
      outputSummary?: string;
      toolInput?: { command?: string };
    };
    const serialized = JSON.stringify(payload);
    for (const secret of [
      customSecret,
      hubToken,
      bridgeToken,
      turnCred,
      ghToken,
      bearer,
      "s3cr3tpass",
      envSecret,
      "boundarysecret1234567890abcdef",
    ]) {
      expect(serialized).not.toContain(secret);
    }
    expect(payload.outputSummary).toContain("[redacted]");

    const preRes = normalizeHookPayload(
      {
        harness: "claude",
        receivedAt: 1_700_000_021_000,
        payload: {
          session_id: "sess_redact_1",
          cwd: "/workspace/demo-app",
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_use_id: "tu_redact_pre",
          tool_input: { command: `curl -H "Authorization: Bearer ${bearer}" https://api.example.com` },
        },
      },
      { createEventId },
    );
    const prePayload = preRes.events[0]?.payload as { toolInput?: { command?: string } };
    expect(prePayload.toolInput?.command).toContain("Bearer [REDACTED:bearer-token]");
    expect(prePayload.toolInput?.command).not.toContain(bearer);
  });
});
