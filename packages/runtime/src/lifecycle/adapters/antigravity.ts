import type { LifecycleAdapter } from "../types.js";
import { event, record, string } from "./common.js";

const tools = new Set(["ask_question", "run_command", "write_file", "edit_file", "read_file"]);
export function antigravityAdapter(nodeId: string): LifecycleAdapter {
  return {
    harness: "antigravity",
    points: { toolBefore: "PreToolUse", toolAfter: "PostToolUse", turnEnd: "Stop" },
    // Docs specify JSON output for both points; silence has not been established safe.
    silentSafe: { toolBefore: false, toolAfter: false, turnEnd: false },
    toEvent(point, input) {
      const raw = record(input);
      if (!raw) return null;
      const call = record(raw.toolCall);
      const toolName = string(call?.name)?.trim().toLowerCase();
      if ((point === "toolBefore" || point === "toolAfter") && (!toolName || !tools.has(toolName))) return null;
      return event("antigravity", point, {
        session_id: raw.conversationId,
        cwd: raw.cwd,
        tool_name: toolName,
        tool_input: call?.args,
        tool_error: raw.error ?? call?.error,
        last_assistant_message: raw.lastAssistantMessage,
      }, nodeId);
    },
  };
}
