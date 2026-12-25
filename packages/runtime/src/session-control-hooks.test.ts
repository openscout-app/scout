import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  codexHookStateEventName,
  formatHookControlResponse,
  hasControlSignalMarker,
  inspectCodexHooksTrust,
  isSubagentHookPayload,
  syncControlSignalMarker,
} from "./session-control-hooks.js";

describe("Phase 2: session-control-hooks", () => {
  test("syncControlSignalMarker creates and clears sanitized markers safely", () => {
    const dir = mkdtempSync(join(tmpdir(), "scout-signals-"));
    try {
      expect(hasControlSignalMarker("sess-1", dir)).toBe(false);
      syncControlSignalMarker("sess-1", true, dir);
      expect(hasControlSignalMarker("sess-1", dir)).toBe(true);
      syncControlSignalMarker("sess-1", false, dir);
      expect(hasControlSignalMarker("sess-1", dir)).toBe(false);

      // Path traversal session IDs are rejected silently.
      syncControlSignalMarker("../escape", true, dir);
      expect(hasControlSignalMarker("../escape", dir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("isSubagentHookPayload filters subagent tool calls across Claude and Codex payload shapes", () => {
    expect(isSubagentHookPayload({ session_id: "s1", tool_name: "Bash" })).toBe(false);
    expect(isSubagentHookPayload({ session_id: "s1", agent_id: "sub-1" })).toBe(true);
    expect(isSubagentHookPayload({ session_id: "s1", parent_tool_use_id: "toolu_123" })).toBe(true);
    expect(isSubagentHookPayload({ session_id: "s1", subagentId: "child-9" })).toBe(true);
  });

  test("formatHookControlResponse produces valid PostToolUse additionalContext and stopReason payloads", () => {
    expect(formatHookControlResponse({ action: "none" })).toBeNull();
    expect(formatHookControlResponse({
      action: "inject_context",
      operationId: "ctl-1",
      text: "Check the iPad viewport bug next",
    })).toEqual({
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: "Check the iPad viewport bug next",
      },
    });
    expect(formatHookControlResponse({
      action: "stop_turn",
      operationId: "ctl-2",
      stopReason: "Operator requested stop",
    })).toEqual({
      continue: false,
      stopReason: "Operator requested stop",
    });
  });

  test("inspectCodexHooksTrust audits trusted_hash entries and flags long-timeout Stop hooks", () => {
    const dir = mkdtempSync(join(tmpdir(), "codex-hooks-trust-"));
    try {
      const hooksPath = join(dir, "hooks.json");
      const configPath = join(dir, "config.toml");
      writeFileSync(hooksPath, JSON.stringify({
        hooks: {
          PostToolUse: [
            {
              matcher: ".*",
              hooks: [
                { type: "command", command: "scout hook ingest --harness codex", timeout: 5 },
                { type: "mcp_tool", server: "scout", tool: "hook_control_check", timeout: 5 },
              ],
            },
          ],
          Stop: [
            {
              hooks: [
                { type: "command", command: "plannotator-stop", timeout: 345600 },
              ],
            },
          ],
        },
      }));
      writeFileSync(configPath, [
        `[hooks.state."${hooksPath}:posttooluse:0:0"]`,
        `trusted_hash = "sha256:0123456789abcdef"`,
        "",
      ].join("\n"));

      const report = inspectCodexHooksTrust(dir);
      expect(report.hooksPresent).toBe(true);
      expect(report.entries).toHaveLength(3);
      expect(report.entries[0]?.trustedHashPresent).toBe(true);
      expect(report.untrustedScoutHooks).toHaveLength(1);
      expect(report.untrustedScoutHooks[0]?.type).toBe("mcp_tool");
      expect(report.longTimeoutStopHooks).toHaveLength(1);
      expect(report.warnings).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("inspectCodexHooksTrust matches Codex snake_case hooks.state keys", () => {
    expect(codexHookStateEventName("PostToolUse")).toBe("post_tool_use");
    expect(codexHookStateEventName("SessionStart")).toBe("session_start");
    expect(codexHookStateEventName("UserPromptSubmit")).toBe("user_prompt_submit");
    expect(codexHookStateEventName("SessionEnd")).toBe("session_end");
    expect(codexHookStateEventName("Stop")).toBe("stop");

    const dir = mkdtempSync(join(tmpdir(), "codex-hooks-snake-"));
    try {
      const hooksPath = join(dir, "hooks.json");
      const configPath = join(dir, "config.toml");
      writeFileSync(hooksPath, JSON.stringify({
        hooks: {
          PostToolUse: [
            { hooks: [{ type: "command", command: "other-hook", timeout: 5 }] },
            { hooks: [{ type: "command", command: "scout hook ingest --harness codex", timeout: 5 }] },
          ],
          SessionStart: [
            { hooks: [{ type: "command", command: "scout hook ingest --harness codex", timeout: 5 }] },
          ],
          SessionEnd: [
            { hooks: [{ type: "command", command: "scout hook ingest --harness codex", timeout: 5 }] },
          ],
        },
      }));
      writeFileSync(configPath, [
        `[hooks.state."${hooksPath}:post_tool_use:1:0"]`,
        `trusted_hash = "sha256:aaaaaaaaaaaaaaaa"`,
        "",
        `[hooks.state."${hooksPath}:session_start:0:0"]`,
        `trusted_hash = "sha256:bbbbbbbbbbbbbbbb"`,
        "",
      ].join("\n"));

      const report = inspectCodexHooksTrust(dir);
      expect(report.entries.find((e) => e.event === "PostToolUse" && e.groupIndex === 1)?.stateKey)
        .toBe(`${hooksPath}:post_tool_use:1:0`);
      expect(report.entries.find((e) => e.event === "PostToolUse" && e.groupIndex === 1)?.trustedHashPresent).toBe(true);
      expect(report.entries.find((e) => e.event === "SessionStart")?.trustedHashPresent).toBe(true);
      // SessionEnd has no trusted_hash entry, so it is still flagged.
      expect(report.untrustedScoutHooks).toHaveLength(1);
      expect(report.untrustedScoutHooks[0]?.stateKey).toBe(`${hooksPath}:session_end:0:0`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
