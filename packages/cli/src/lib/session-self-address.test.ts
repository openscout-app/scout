import { describe, expect, test } from "bun:test";
import { resolveSelfSessionIdentity, type HarnessAncestry } from "./session-self-address.ts";

const RECOGNIZED = ["claude", "grok", "codex", "pi", "kimi", "opencode"];
const above = (nearest: string | null | undefined): HarnessAncestry => ({ recognized: RECOGNIZED, nearest: () => nearest });
const unread: HarnessAncestry = {
  recognized: RECOGNIZED,
  nearest: () => { throw new Error("one harness needs no process evidence"); },
};

const CLAUDE = { CLAUDECODE: "1", CLAUDE_CODE_SESSION_ID: "claude-1" };
const CODEX = { CODEX_THREAD_ID: "codex-1" };
const MANAGED_CLAUDE = { ...CLAUDE, OPENSCOUT_HARNESS: "claude", OPENSCOUT_AGENT: "worker" };

describe("resolveSelfSessionIdentity", () => {
  test("one harness settles identity without reading the process tree", () => {
    expect(resolveSelfSessionIdentity(CODEX, undefined, unread))
      .toEqual({ kind: "identified", identity: { harness: "codex", sessionId: "codex-1" } });
    expect(resolveSelfSessionIdentity(MANAGED_CLAUDE, "worker", unread))
      .toEqual({ kind: "identified", identity: { harness: "claude", sessionId: "claude-1", agentId: "worker" } });
    expect(resolveSelfSessionIdentity({ OPENSCOUT_HARNESS: "claude" }, "worker", unread))
      .toEqual({ kind: "identified", identity: { harness: "claude", agentId: "worker" } });
    expect(resolveSelfSessionIdentity({ ...CLAUDE, ...CODEX, OPENSCOUT_SESSION_ID: "chosen" }, "worker", unread))
      .toEqual({ kind: "identified", identity: { sessionId: "chosen" } });
  });

  test("the nearest harness decides between a session and the one it runs in", () => {
    // The two directions export the same variables.
    const env = { ...CLAUDE, ...CODEX };
    expect(resolveSelfSessionIdentity(env, undefined, above("codex")))
      .toEqual({ kind: "identified", identity: { harness: "codex", sessionId: "codex-1" } });
    expect(resolveSelfSessionIdentity(env, undefined, above("claude")))
      .toEqual({ kind: "identified", identity: { harness: "claude", sessionId: "claude-1" } });
  });

  test("a harness inside a managed worker does not take the worker's agent id", () => {
    expect(resolveSelfSessionIdentity({ ...MANAGED_CLAUDE, ...CODEX }, "worker", above("codex")))
      .toEqual({ kind: "identified", identity: { harness: "codex", sessionId: "codex-1" } });
    expect(resolveSelfSessionIdentity({ ...MANAGED_CLAUDE, ...CODEX }, "worker", above("claude")))
      .toEqual({ kind: "identified", identity: { harness: "claude", sessionId: "claude-1", agentId: "worker" } });
  });

  test("an inner session of the same harness cannot borrow its parent's unconfirmed worker registration", () => {
    const nested = { ...above("claude"), nestedInSameHarness: (name: string) => name === "claude" };
    expect(resolveSelfSessionIdentity(MANAGED_CLAUDE, "worker", nested))
      .toEqual({ kind: "identified", identity: { harness: "claude", sessionId: "claude-1" } });
    expect(resolveSelfSessionIdentity({ OPENSCOUT_HARNESS: "claude" }, "worker", nested))
      .toEqual({ kind: "unidentified" });
  });

  test("several harnesses stay ambiguous without decisive process evidence", () => {
    const both = { ...CLAUDE, ...CODEX };
    expect(resolveSelfSessionIdentity(both, undefined, above(undefined)).kind).toBe("ambiguous");
    expect(resolveSelfSessionIdentity(both, undefined, above(null)).kind).toBe("ambiguous");
    expect(resolveSelfSessionIdentity(both, undefined, above("grok")).kind).toBe("ambiguous");
    // A sandbox that hides the process tree must not fall back to the parent's pin.
    expect(resolveSelfSessionIdentity({ ...MANAGED_CLAUDE, ...CODEX }, "worker", above(undefined)).kind).toBe("ambiguous");
    // Antigravity is invisible to the walk, so the Codex above it may be its parent.
    expect(resolveSelfSessionIdentity({ ...CODEX, ANTIGRAVITY_CONVERSATION_ID: "agy-1" }, undefined, above("codex")).kind)
      .toBe("ambiguous");
  });

  test("a pinned harness stands when the walk finds no harness at all", () => {
    expect(resolveSelfSessionIdentity(
      { OPENSCOUT_HARNESS: "antigravity", ANTIGRAVITY_CONVERSATION_ID: "agy-1", ...CLAUDE }, "worker", above(null),
    )).toEqual({ kind: "identified", identity: { harness: "antigravity", sessionId: "agy-1", agentId: "worker" } });
  });

  test("an environment without a session or agent id is unidentified", () => {
    expect(resolveSelfSessionIdentity({}, undefined, unread)).toEqual({ kind: "unidentified" });
    expect(resolveSelfSessionIdentity({ CLAUDECODE: "1" }, undefined, unread)).toEqual({ kind: "unidentified" });
  });
});
