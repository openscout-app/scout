type BriefAction = { kind: string; tool: string; text: string; status: string; count: number; detailed: boolean; at: number | null; target: string };

/** Keep the runtime's chronological order. Group only adjacent repetitions with the same outcome. */
export function briefActionRows(actions: unknown[]): BriefAction[] {
  const rows: BriefAction[] = [];
  const clean = (value: unknown) => typeof value === "string" ? value.trim() : "";
  for (const action of actions) {
    const a = (action && typeof action === "object" ? action : {}) as Record<string, unknown>;
    const kind = clean(a.kind) || "action";
    const tool = clean(a.tool);
    const summary = clean(action) || clean(a.summary);
    const target = clean(a.target);
    const detail = (summary !== tool && summary) || target;
    const text = detail || tool || clean(a.kind);
    if (!text) continue;
    const status = clean(a.status);
    const at = typeof a.at === "number" ? a.at : null;
    const last = rows.at(-1);
    if (last && last.kind === kind && last.tool === tool && last.target === target && last.text === text && last.status === status) {
      last.count++;
      last.at = at;
    } else {
      rows.push({ kind, tool, text, target, at, status, count: 1, detailed: Boolean(detail) });
    }
  }
  return rows;
}
