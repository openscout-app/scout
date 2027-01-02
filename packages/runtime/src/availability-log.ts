import { appendSharedLog, logText, resolveSharedLogPath } from "./shared-log.js";

export const AVAILABILITY_LOG_ENV = "OPENSCOUT_AVAILABILITY_LOG_PATH";
export const AVAILABILITY_LOG_FILENAME = "availability-transitions.jsonl";
export const AVAILABILITY_LOG_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB

export type AvailabilitySource = "scoutd" | "broker" | "menu" | "web" | (string & {});

export type AvailabilityComponent =
  | "supervisor"
  | "base"
  | "probes"
  | "broker"
  | "web"
  | "legacy_migration"
  | "relay"
  | "disk"
  | (string & {});

export type AvailabilityState =
  | "starting"
  | "available"
  | "unavailable"
  | "degraded"
  | "migrating"
  | "restarting"
  | "stopped"
  | "unknown";

export type AvailabilityTransitionRecord = {
  ts: number;
  iso: string;
  source: AvailabilitySource;
  component: AvailabilityComponent;
  from: AvailabilityState | null;
  to: AvailabilityState;
  reason: string;
  pid: number | null;
  detail: string;
};

export type RecordAvailabilityTransitionInput = {
  source: AvailabilitySource;
  component: AvailabilityComponent;
  from: AvailabilityState | null;
  to: AvailabilityState;
  reason: string;
  pid?: number | null;
  detail?: string;
  ts?: number;
  logPath?: string;
  maxBytes?: number;
  env?: Record<string, string | undefined>;
};

export type AvailabilityTrackerOptions = {
  source: AvailabilitySource;
  logPath?: string;
  maxBytes?: number;
  env?: Record<string, string | undefined>;
  now?: () => number;
};

export type AvailabilityTransitionMeta = {
  pid?: number | null;
  detail?: string;
  /** Emit even if `from === to` (for discrete lifecycle events like restart or failed retry). */
  force?: boolean;
  ts?: number;
};

export function resolveAvailabilityLogPath(
  env: Record<string, string | undefined> = process.env,
): string | null {
  return resolveSharedLogPath(AVAILABILITY_LOG_FILENAME, env[AVAILABILITY_LOG_ENV], env);
}

/**
 * Append a single availability state transition line to the shared JSONL log.
 * Best-effort: rotates to `.1` above `maxBytes`, writes atomically with `O_APPEND`,
 * and never throws or blocks startup/shutdown.
 */
export function recordAvailabilityTransition(
  input: RecordAvailabilityTransitionInput,
): AvailabilityTransitionRecord | null {
  const ts = typeof input.ts === "number" && Number.isFinite(input.ts)
    ? Math.trunc(input.ts)
    : Date.now();
  const record: AvailabilityTransitionRecord = {
    ts,
    iso: new Date(ts).toISOString(),
    source: input.source,
    component: input.component,
    from: input.from ?? null,
    to: input.to,
    reason: input.reason,
    pid: typeof input.pid === "number" && Number.isInteger(input.pid) && input.pid > 0
      ? input.pid
      : null,
    detail: logText(input.detail),
  };

  const logPath = input.logPath ?? resolveAvailabilityLogPath(input.env);
  if (!logPath) {
    return null;
  }

  const maxBytes = typeof input.maxBytes === "number" && Number.isFinite(input.maxBytes) && input.maxBytes > 0
    ? Math.floor(input.maxBytes)
    : AVAILABILITY_LOG_MAX_BYTES;

  return appendSharedLog(logPath, record, maxBytes) ? record : null;
}

/**
 * Tracks last-known availability state per component and only emits on actual
 * state transitions (unless `meta.force` is set for discrete lifecycle events).
 */
export class AvailabilityTracker {
  private readonly states = new Map<string, AvailabilityState>();
  private readonly now: () => number;

  constructor(private readonly options: AvailabilityTrackerOptions) {
    this.now = options.now ?? Date.now;
  }

  current(component: AvailabilityComponent): AvailabilityState | null {
    return this.states.get(component) ?? null;
  }

  transition(
    component: AvailabilityComponent,
    to: AvailabilityState,
    reason: string,
    meta: AvailabilityTransitionMeta = {},
  ): AvailabilityTransitionRecord | null {
    const from = this.states.get(component) ?? null;
    if (from === to && !meta.force) {
      return null;
    }
    this.states.set(component, to);
    return recordAvailabilityTransition({
      source: this.options.source,
      component,
      from,
      to,
      reason,
      pid: meta.pid ?? null,
      detail: meta.detail ?? "",
      ts: meta.ts ?? this.now(),
      logPath: this.options.logPath,
      maxBytes: this.options.maxBytes,
      env: this.options.env,
    });
  }
}
