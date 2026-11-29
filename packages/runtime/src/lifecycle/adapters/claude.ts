import type { LifecycleAdapter } from "../types.js";
import { event, record } from "./common.js";

export function claudeAdapter(nodeId: string): LifecycleAdapter {
  return {
    harness: "claude",
    points: { sessionStart: "SessionStart", promptSubmit: "UserPromptSubmit", toolBefore: "PreToolUse", toolAfter: "PostToolUse", turnEnd: "Stop", subagentEnd: "SubagentStop", compact: "PreCompact", sessionEnd: "SessionEnd" },
    install: "wrapper",
    silentSafe: { sessionStart: true, promptSubmit: true, toolBefore: true, toolAfter: true, turnEnd: true, subagentEnd: true, compact: true, sessionEnd: true },
    toEvent(point, input) { const raw = record(input); return raw ? event("claude", point, raw, nodeId) : null; },
  };
}
