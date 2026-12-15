import { moments } from "./moments.js";
import { isScoutOwnedTurn } from "./scout-flights.js";
export { scoutTurnDrops } from "./scout-flights.js";
import { execFile } from "node:child_process";
import type { LifecycleAdapter, LifecycleEvent, LifecycleHarness, LifecycleHookMeta, LifecyclePoint } from "./types.js";
export type { LifecycleAdapter, LifecycleEvent, LifecycleHarness, LifecycleHookMeta, LifecyclePoint } from "./types.js";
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
  // A replayed event can be older than one already seen; the last observation never moves back.
  const key = JSON.stringify([event.harness, event.point]);
  lastEvents.set(key, Math.max(lastEvents.get(key) ?? 0, event.at));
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
/** When a process started, from `ps`; with the pid it names one process even after the pid is reused. */
export function processStartedAt(pid: number): Promise<string | undefined> {
  return new Promise(resolve => {
    try {
      execFile("/bin/ps", ["-p", String(pid), "-o", "lstart="], { timeout: 2_000, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } }, (error, stdout) => {
        const text = error ? "" : String(stdout).trim();
        resolve(text || undefined);
      });
    } catch { resolve(undefined); }
  });
}

let startedAt: (pid: number) => Promise<string | undefined> = processStartedAt;
/** Tests only. */
export function setProcessStartedAt(lookup: (pid: number) => Promise<string | undefined>): void { startedAt = lookup; }

export type RawLifecycleInput = {
  adapter: LifecycleAdapter;
  point: LifecyclePoint;
  input: unknown;
  nodeId: string;
  inputError?: unknown;
  /** What the hook said about itself. */
  meta?: LifecycleHookMeta;
  /** Set for spooled events: when the hook wrote the event. */
  replayedAt?: number;
};

/** Adds what the hook reported to the converted event. */
async function withHookMeta(event: LifecycleEvent, raw: RawLifecycleInput): Promise<LifecycleEvent> {
  const { meta, replayedAt } = raw;
  if (replayedAt !== undefined) { event.at = replayedAt; event.replayed = true; }
  if (!meta) return event;
  if (meta.hookVersion !== undefined) event.hookVersion = meta.hookVersion;
  if (meta.agent) event.agent = meta.agent;
  if (meta.pid !== undefined) {
    event.process = { pid: meta.pid };
    // A session's process is named once, when it starts. A replayed pid may already belong to another process.
    if (event.point === "sessionStart" && replayedAt === undefined) {
      try { const at = await startedAt(meta.pid); if (at) event.process.startedAt = at; } catch { /* the pid alone is still useful */ }
    }
  }
  return event;
}

/**
 * Hook event ids already taken. The hook posts an event and, when the post does
 * not come back in time, spools the same event under the same id; this keeps
 * the runtime from recording it twice. Bounded: the oldest ids leave first.
 */
const seenHookEvents = new Set<string>();
const MAX_SEEN_HOOK_EVENTS = 10_000;
function firstSighting(key: string): boolean {
  if (seenHookEvents.has(key)) return false;
  seenHookEvents.add(key);
  if (seenHookEvents.size > MAX_SEEN_HOOK_EVENTS) seenHookEvents.delete(seenHookEvents.values().next().value as string);
  return true;
}

const observers = new Set<(event: LifecycleEvent) => void>();
export function observeLifecycle(observer: (event: LifecycleEvent) => void) {
  observers.add(observer);
  return () => observers.delete(observer);
}

/** All normalized and raw events enter through this dispatcher. */
export async function onLifecycle(input: LifecycleEvent | RawLifecycleInput): Promise<void> {
  try {
    let event: LifecycleEvent;
    if ("adapter" in input) {
      const hookKey = input.meta?.eventId ? `lce-hook-${input.adapter.harness}-${input.meta.eventId}` : undefined;
      if (hookKey && seenHookEvents.has(hookKey)) return;
      try {
        if (input.inputError !== undefined) throw input.inputError;
        const converted = input.adapter.toEvent(input.point, input.input);
        if (!converted) throw new Error("Adapter could not read lifecycle input");
        // Claim the id only once the event is readable: a body that failed to arrive
        // live must still be taken from the spool.
        if (hookKey && !firstSighting(hookKey)) return;
        event = await withHookMeta(converted, input);
        if (hookKey) event.id = hookKey;
      } catch (error) {
        const failed = placeholder(input.adapter.harness, input.point, input.nodeId);
        if (input.replayedAt !== undefined) { failed.at = input.replayedAt; failed.replayed = true; }
        report(retain(failed), "adapter", error);
        return;
      }
    } else event = input;
    // A Scout-launched session's turn is reported once, by the broker's flight.
    try { if (isScoutOwnedTurn(event, event.at)) return; } catch (error) { try { console.error("[lifecycle] dedup failure", error); } catch { /* ignore */ } }
    const entry = retain(event);
    for (const observer of observers) {
      try { observer(entry); } catch (error) { report(entry, "observer", error); }
    }
    try { await moments[event.point](entry); } catch (error) { report(entry, "moment", error); }
  } catch (error) {
    try { console.error("[lifecycle] dispatcher failure", error); } catch { /* never throw into broker */ }
  }
}
export function lifecycleTail(): readonly LifecycleRecord[] { return events.slice(); }
/** Tests only: forget every event, observation and hook id. */
export function resetLifecycleForTests(): void { events.length = 0; lastEvents.clear(); seenHookEvents.clear(); }
export function lifecycleErrors(): LifecycleErrorSummary[] { return [...summaries.values()]; }

/** Last observation is retained even when the bounded event tail rolls over. */
export function lifecycleLastEvent(harness: LifecycleHarness, point: LifecyclePoint): number | null {
  return lastEvents.get(JSON.stringify([harness, point])) ?? null;
}
