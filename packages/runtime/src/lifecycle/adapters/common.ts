import type { LifecycleEvent, LifecycleHarness, LifecyclePoint } from "../types.js";

export function record(input: unknown): Record<string, unknown> | null {
  return input !== null && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : null;
}
export function string(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}
export function event(harness: LifecycleHarness, point: LifecyclePoint, input: Record<string, unknown>, nodeId: string): LifecycleEvent | null {
  const sessionId = string(input.session_id);
  if (!sessionId) return null;
  const cwd = string(input.cwd);
  const payload: Record<string, unknown> = {};
  switch (point) {
    case "sessionStart": payload.cwd = cwd; payload.source = string(input.source); break;
    case "promptSubmit": payload.text = (string(input.prompt) ?? "").slice(0, 2_000); break;
    case "toolBefore":
      payload.tool = string(input.tool_name);
      payload.input = JSON.stringify(input.tool_input ?? {}).slice(0, 2_000);
      break;
    case "toolAfter": payload.tool = string(input.tool_name); payload.ok = !input.tool_error; break;
    case "turnEnd": {
      const reply = string(input.last_assistant_message) ?? "";
      payload.reply = reply.slice(0, 20_000); payload.truncated = reply.length > 20_000; break;
    }
    case "subagentEnd": payload.reply = (string(input.last_assistant_message) ?? "").slice(0, 2_000); break;
    case "compact": payload.trigger = string(input.trigger); break;
    case "sessionEnd": payload.reason = string(input.reason); break;
  }
  return { id: `lce-${Date.now().toString(36)}-${crypto.randomUUID()}`, point, at: Date.now(), harness, nodeId, sessionId, ...(cwd ? { project: cwd } : {}), payload };
}
