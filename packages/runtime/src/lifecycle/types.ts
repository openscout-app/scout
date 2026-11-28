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
  /**
   * How events reach Scout: Scout's lifecycle wrapper in the harness settings,
   * an existing Scout hook that forwards its input, or the broker's own records.
   */
  install: "wrapper" | "permission-entry" | "broker";
  silentSafe: Partial<Record<LifecyclePoint, boolean>>;
  toEvent(point: LifecyclePoint, input: unknown): LifecycleEvent | null;
};
