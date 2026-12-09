import type { LifecycleAdapter } from "../types.js";
import { event, record } from "./common.js";

export function claudeAdapter(nodeId: string): LifecycleAdapter {
  return {
    harness: "claude",
    points: {
      sessionStart: "SessionStart", promptSubmit: "UserPromptSubmit",
      toolBefore: "PreToolUse", toolAfter: "PostToolUse", toolFailed: "PostToolUseFailure",
      turnEnd: "Stop", turnFailed: "StopFailure",
      subagentStart: "SubagentStart", subagentEnd: "SubagentStop",
      compact: "PreCompact", compactAfter: "PostCompact", sessionEnd: "SessionEnd",
    },
    install: "wrapper",
    silentSafe: {
      sessionStart: true, promptSubmit: true, toolBefore: true, toolAfter: true, toolFailed: true,
      turnEnd: true, turnFailed: true, subagentStart: true, subagentEnd: true,
      compact: true, compactAfter: true, sessionEnd: true,
    },
    toEvent(point, input) { const raw = record(input); return raw ? event("claude", point, raw, nodeId) : null; },
  };
}
