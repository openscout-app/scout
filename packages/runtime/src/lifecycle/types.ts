export const lifecyclePoints = [
  "sessionStart", "promptSubmit", "toolBefore", "toolAfter", "turnEnd",
  "subagentEnd", "compact", "sessionEnd",
] as const;

export type LifecyclePoint = typeof lifecyclePoints[number];
export type LifecycleHarness = "claude" | "codex" | "antigravity" | "scout";

export type LifecycleEvent = {
  id: string;
  point: LifecyclePoint;
  at: number;
  harness: LifecycleHarness;
  nodeId: string;
  sessionId: string;
  taskId?: string;
  flightId?: string;
  project?: string;
  payload: Record<string, unknown>;
};

/** Harness-specific conversion; reply handling is deliberately deferred to step 2. */
export type LifecycleAdapter = {
  harness: LifecycleHarness;
  points: Partial<Record<LifecyclePoint, string>>;
  silentSafe: Partial<Record<LifecyclePoint, boolean>>;
  toEvent(point: LifecyclePoint, input: unknown): LifecycleEvent | null;
};
