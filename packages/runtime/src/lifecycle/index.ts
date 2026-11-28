import { moments } from "./moments.js";
import type { LifecycleEvent } from "./types.js";

export type { LifecycleAdapter, LifecycleEvent, LifecycleHarness, LifecyclePoint } from "./types.js";
export { lifecyclePoints } from "./types.js";

const capacity = 1_000;
const events: LifecycleEvent[] = [];

/** Dispatch a normalized event and retain the most recent events in memory. */
export async function onLifecycle(event: LifecycleEvent): Promise<void> {
  events.push(event);
  if (events.length > capacity) events.shift();
  await moments[event.point](event);
}

/** Return a snapshot rather than exposing the mutable buffer. */
export function lifecycleTail(): readonly LifecycleEvent[] {
  return events.slice();
}
