import type { LifecycleEvent, LifecyclePoint } from "./types.js";

export type Moment = (event: LifecycleEvent) => Promise<void>;

/** Shared by every adapter. Step 1 intentionally has no behavior. */
export const moments: Record<LifecyclePoint, Moment> = {
  sessionStart: async () => {},
  promptSubmit: async () => {},
  toolBefore: async () => {},
  toolAfter: async () => {},
  turnEnd: async () => {},
  subagentEnd: async () => {},
  compact: async () => {},
  sessionEnd: async () => {},
};
