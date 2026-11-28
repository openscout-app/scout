import { moments } from "./moments.js";
import { isScoutOwnedTurn } from "./scout-flights.js";
export { scoutTurnDrops } from "./scout-flights.js";
import type { LifecycleAdapter, LifecycleEvent, LifecycleHarness, LifecyclePoint } from "./types.js";
export type { LifecycleAdapter, LifecycleEvent, LifecycleHarness, LifecyclePoint } from "./types.js";
export { lifecyclePoints } from "./types.js";
export type LifecycleError = { layer: string; message: string; at: number };
export type LifecycleRecord = LifecycleEvent & { errors: LifecycleError[] };
export type LifecycleErrorSummary = { harness: LifecycleHarness; point: LifecyclePoint; layer: string; count: number; last: LifecycleError };
export type Behavior = { name: string; run: (event: LifecycleEvent) => Promise<void> };
const events: LifecycleRecord[] = [];
const lastEvents = new Map<string, number>();
const summaries = new Map<string, LifecycleErrorSummary>();
const logs = new Map<string, { at: number; suppressed: number }>();
function report(event: LifecycleRecord, layer: string, error: unknown): void {
  const issue = { layer, message: error instanceof Error ? error.message : String(error), at: Date.now() };
  event.errors.push(issue);
  const key = JSON.stringify([event.harness, event.point, layer]);
  const previous = summaries.get(key);
  summaries.set(key, { harness: event.harness, point: event.point, layer, count: (previous?.count ?? 0) + 1, last: issue });
  const logKey = layer.startsWith("behavior:") ? layer : key;
  const last = logs.get(logKey);
  if (last && issue.at - last.at < 60_000) { last.suppressed++; return; }
  logs.set(logKey, { at: issue.at, suppressed: 0 });
  try { console.error("[lifecycle] " + event.harness + " " + event.point + " " + layer + ": " + issue.message + (last?.suppressed ? " (" + last.suppressed + " suppressed)" : "")); } catch { /* logging must not escape */ }
}
function retain(event: LifecycleEvent): LifecycleRecord {
  const entry = { ...event, errors: [] as LifecycleError[] };
  lastEvents.set(JSON.stringify([event.harness, event.point]), event.at);
  events.push(entry);
  if (events.length > 1_000) events.shift();
  return entry;
}
function placeholder(harness: LifecycleHarness, point: LifecyclePoint, nodeId: string): LifecycleEvent {
  return { id: "lce-" + Date.now().toString(36) + "-" + crypto.randomUUID(), harness, point, nodeId, sessionId: "unknown", at: Date.now(), payload: {} };
}
/** Each behavior is independent; timed-out promises remain observed. */
export async function runBehaviors(event: LifecycleRecord, behaviors: Behavior[], timeoutMs = 10_000): Promise<void> {
  for (const behavior of behaviors) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.resolve().then(() => behavior.run(event)),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("Timed out after " + timeoutMs + " ms")), timeoutMs); }),
      ]);
    } catch (error) { report(event, "behavior:" + behavior.name, error); }
    finally { if (timer) clearTimeout(timer); }
  }
}
/** All normalized and raw events enter through this dispatcher. */
export async function onLifecycle(input: LifecycleEvent | { adapter: LifecycleAdapter; point: LifecyclePoint; input: unknown; nodeId: string; inputError?: unknown }): Promise<void> {
  try {
    let event: LifecycleEvent;
    if ("adapter" in input) {
      try {
        if (input.inputError !== undefined) throw input.inputError;
        const converted = input.adapter.toEvent(input.point, input.input);
        if (!converted) throw new Error("Adapter could not read lifecycle input");
        event = converted;
      } catch (error) {
        const failed = retain(placeholder(input.adapter.harness, input.point, input.nodeId));
        report(failed, "adapter", error);
        return;
      }
    } else event = input;
    // A Scout-launched session's turn is reported once, by the broker's flight.
    try { if (isScoutOwnedTurn(event)) return; } catch (error) { try { console.error("[lifecycle] dedup failure", error); } catch { /* ignore */ } }
    const entry = retain(event);
    try { await moments[event.point](entry); } catch (error) { report(entry, "moment", error); }
  } catch (error) {
    try { console.error("[lifecycle] dispatcher failure", error); } catch { /* never throw into broker */ }
  }
}
export function lifecycleTail(): readonly LifecycleRecord[] { return events.slice(); }
export function lifecycleErrors(): LifecycleErrorSummary[] { return [...summaries.values()]; }

/** Last observation is retained even when the bounded event tail rolls over. */
export function lifecycleLastEvent(harness: LifecycleHarness, point: LifecyclePoint): number | null {
  return lastEvents.get(JSON.stringify([harness, point])) ?? null;
}
