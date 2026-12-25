/** Harness names that broker HTTP requests may carry, per operation. */

export type HookHarness = "claude" | "antigravity";
export type LoginHarness = "claude" | "codex";

export function isHookHarness(value: unknown): value is HookHarness {
  return value === "claude" || value === "antigravity";
}

export function isLoginHarness(value: unknown): value is LoginHarness {
  return value === "claude" || value === "codex";
}
