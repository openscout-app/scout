export const lifecyclePoints = [
  "sessionStart", "promptSubmit", "toolBefore", "toolAfter", "toolFailed", "turnEnd", "turnFailed",
  "subagentStart", "subagentEnd", "compact", "compactAfter", "sessionEnd",
] as const;

export type LifecyclePoint = typeof lifecyclePoints[number];
export type LifecycleHarness = "claude" | "codex" | "antigravity" | "scout";

/** What the hook reports about itself, beside the harness's own input. */
export type LifecycleHookMeta = {
  /** Version of the hook script that sent the event. */
  hookVersion?: number;
  /** The hook's id for the event, `<epoch seconds>.<hook pid>`; the same on the post and the spooled copy. */
  eventId?: string;
  /** The process that ran the hook: the harness session. */
  pid?: number;
  /** Set only in sessions Scout launched: the Scout agent that owns the session. */
  agent?: string;
};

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
  /** The Scout agent that launched this session, when Scout launched it. */
  agent?: string;
  /** The harness process, with its start time so a reused pid is not mistaken for it. */
  process?: { pid: number; startedAt?: string };
  hookVersion?: number;
  /** True when the event waited in the hook spool while the runtime was down; `at` is when it happened. */
  replayed?: boolean;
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
