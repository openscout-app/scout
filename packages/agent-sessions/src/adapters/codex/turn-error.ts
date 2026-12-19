/**
 * Codex reports a turn that could not run (an unsupported model, a rejected
 * request) as `task_complete` with an `error`. Returns its message, or null
 * when the turn really completed.
 */
export function codexTaskCompleteError(payload: Record<string, unknown>): string | null {
  const error = payload.error;
  if (error === undefined || error === null || error === false) return null;
  if (typeof error === "string") return error.trim() || null;
  if (typeof error === "object" && !Array.isArray(error)) {
    const fields = error as Record<string, unknown>;
    for (const value of [fields.message, fields.codex_error_info]) {
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  return "Codex ended the turn with an error.";
}
