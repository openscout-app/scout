import { describe, expect, test } from "bun:test";
import { resolveCallerSessionEnv, resolveExplicitSessionId } from "./session-env.ts";

describe("resolveCallerSessionEnv", () => {
  test("honors OPENSCOUT_HARNESS and ignores leaked foreign harness session ids", () => {
    expect(resolveCallerSessionEnv({
      OPENSCOUT_HARNESS: "claude",
      CODEX_THREAD_ID: "leaked-codex-thread",
      CODEX_SESSION_ID: "leaked-codex-session",
      CLAUDE_CODE_SESSION_ID: "claude-session-1",
    })).toEqual({
      sessionId: "claude-session-1",
      harness: "claude",
    });

    // Even when Claude did not export CLAUDE_CODE_SESSION_ID into the subshell,
    // never misattribute a Claude turn to an inherited CODEX_THREAD_ID.
    expect(resolveCallerSessionEnv({
      OPENSCOUT_HARNESS: "claude",
      CODEX_THREAD_ID: "leaked-codex-thread",
      CODEX_SESSION_ID: "leaked-codex-session",
    })).toEqual({
      harness: "claude",
    });
    expect(resolveExplicitSessionId({
      OPENSCOUT_HARNESS: "claude",
      CODEX_THREAD_ID: "leaked-codex-thread",
    })).toBeNull();
  });

  test("honors active runtime flags like CLAUDECODE=1 when an outer shell leaked CODEX_THREAD_ID", () => {
    expect(resolveCallerSessionEnv({
      CLAUDECODE: "1",
      CLAUDE_CODE_SESSION_ID: "claude-inner",
      CODEX_THREAD_ID: "codex-outer",
    })).toEqual({
      sessionId: "claude-inner",
      harness: "claude",
    });

    expect(resolveCallerSessionEnv({
      ANTIGRAVITY_AGENT: "1",
      ANTIGRAVITY_CONVERSATION_ID: "agy-conv",
      CODEX_THREAD_ID: "codex-outer",
    })).toEqual({
      sessionId: "agy-conv",
      harness: "antigravity",
    });
  });

  test("preserves OPENSCOUT_SESSION_ID and single-harness env extraction", () => {
    expect(resolveCallerSessionEnv({
      OPENSCOUT_SESSION_ID: "scout-explicit",
      OPENSCOUT_HARNESS: "claude-code",
      CODEX_THREAD_ID: "leaked-codex",
    })).toEqual({
      sessionId: "scout-explicit",
      harness: "claude",
    });

    expect(resolveCallerSessionEnv({ CODEX_THREAD_ID: "codex-1" })).toEqual({
      sessionId: "codex-1",
      harness: "codex",
    });
    expect(resolveCallerSessionEnv({ CODEX_SESSION_ID: "codex-2" })).toEqual({
      sessionId: "codex-2",
      harness: "codex",
    });
    expect(resolveCallerSessionEnv({ CLAUDE_CODE_SESSION_ID: "claude-1" })).toEqual({
      sessionId: "claude-1",
      harness: "claude",
    });
    expect(resolveCallerSessionEnv({})).toEqual({});
  });
});
