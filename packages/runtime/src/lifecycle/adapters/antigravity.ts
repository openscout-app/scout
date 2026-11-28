import type { LifecycleAdapter } from "../types.js";
import { event, record, string } from "./common.js";

const tools = new Set(["ask_question", "run_command", "write_file", "edit_file", "read_file"]);
export function antigravityAdapter(nodeId: string): LifecycleAdapter {
  return {
    harness: "antigravity",
    points: { toolBefore: "PreToolUse", toolAfter: "PostToolUse", turnEnd: "Stop" },
    toEvent(point, input) {
      const raw = record(input);
      if (!raw || ((point === "toolBefore" || point === "toolAfter") && !tools.has(string(raw.tool_name) ?? ""))) return null;
      return event("antigravity", point, raw, nodeId);
    },
  };
}
