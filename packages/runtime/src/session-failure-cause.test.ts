import { describe, expect, test } from "bun:test";

import { classifySessionFailure } from "./session-failure-cause.js";

describe("session failure causes", () => {
  test("a rejected Claude login names the cause and both ways back in", () => {
    const cause = classifySessionFailure("Failed to authenticate. API Error: 401 OAuth access token is invalid.", "claude-code");
    expect(cause).toMatchObject({ id: "auth_expired", title: "Claude login expired" });
    expect(cause?.fix).toContain("claude /login");
    expect(cause?.fix).toContain("claude setup-token");
  });

  test("every Claude and Codex adapter gets its own harness's fix", () => {
    expect(classifySessionFailure("Not logged in", "claude-code", "worker")?.fix).toContain("scout providers login claude --on worker");
    expect(classifySessionFailure("Not logged in · Please run /login", "claude_stream_json")?.title).toBe("Claude login expired");
    expect(classifySessionFailure("401 Unauthorized: invalid access token", "codex_app_server")).toMatchObject({
      title: "Codex login expired",
      fix: "Run `codex login` on this host.",
    });
  });

  test("an unknown harness still gets a plain fix", () => {
    expect(classifySessionFailure("authentication_error: token expired", "pi")).toMatchObject({
      id: "auth_expired",
      title: "The harness login expired",
    });
  });

  test("other errors have no cause, so a person reads them", () => {
    expect(classifySessionFailure("Tool runtime crashed", "claude-code")).toBeNull();
    expect(classifySessionFailure("API Error: 529 Overloaded", "claude-code")).toBeNull();
    expect(classifySessionFailure("Wrote 401 lines to report.md", "claude-code")).toBeNull();
    expect(classifySessionFailure("", "claude-code")).toBeNull();
    expect(classifySessionFailure(null, "claude-code")).toBeNull();
  });
});
