import { closeSync, constants, mkdirSync, openSync, renameSync, statSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";

import { isProdOpenScoutInstance, resolveOpenScoutInstanceName } from "./instance.js";
import {
  isTestRunnerProcess,
  resolveOpenScoutStateDirectory,
  resolveOpenScoutSupportPaths,
} from "./support-paths.js";

export const AVAILABILITY_LOG_ENV = "OPENSCOUT_AVAILABILITY_LOG_PATH";
export const AVAILABILITY_LOG_FILENAME = "availability-transitions.jsonl";
export const AVAILABILITY_LOG_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB

const MAX_DETAIL_CHARS = 512;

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

function hasIsolatedAvailabilitySupportDir(env: Record<string, string | undefined>): boolean {
  if (
    env.OPENSCOUT_SUPPORT_DIRECTORY?.trim()
    || env.OPENSCOUT_STATE_DIR?.trim()
    || env.OPENSCOUT_HOME?.trim()
    || env.SCOUT_HOME?.trim()
  ) {
    return true;
  }
  return !isProdOpenScoutInstance(resolveOpenScoutInstanceName(env));
}

function sanitizeDetail(raw: string | undefined): string {
  if (!raw) {
    return "";
  }
  const collapsed = raw.replace(/[\r\n\t]+/g, " ").trim();
  if (collapsed.length <= MAX_DETAIL_CHARS) {
    return collapsed;
  }
  return `${collapsed.slice(0, MAX_DETAIL_CHARS)}...`;
}

export function resolveAvailabilityLogPath(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const override = env[AVAILABILITY_LOG_ENV]?.trim();
  if (override) {
    return override;
  }
  if (isTestRunnerProcess() && !hasIsolatedAvailabilitySupportDir(env)) {
    return null;
  }
  const logsDirectory = env === process.env
    ? resolveOpenScoutSupportPaths().logsDirectory
    : join(resolveOpenScoutStateDirectory(env), "logs");
  return join(logsDirectory, AVAILABILITY_LOG_FILENAME);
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
    detail: sanitizeDetail(input.detail),
  };

  const logPath = input.logPath ?? resolveAvailabilityLogPath(input.env);
  if (!logPath) {
    return null;
  }

  const maxBytes = typeof input.maxBytes === "number" && Number.isFinite(input.maxBytes) && input.maxBytes > 0
    ? Math.floor(input.maxBytes)
    : AVAILABILITY_LOG_MAX_BYTES;

  try {
    const parent = dirname(logPath);
    if (parent) {
      mkdirSync(parent, { recursive: true });
    }
    try {
      const stat = statSync(logPath);
      if (stat.isFile() && stat.size > maxBytes) {
        renameSync(logPath, `${logPath}.1`);
      }
    } catch {
      // File may not exist yet or another writer may have just rotated it.
    }

    const line = `${JSON.stringify(record)}\n`;
    const fd = openSync(logPath, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND, 0o644);
    try {
      writeSync(fd, line, undefined, "utf8");
    } finally {
      closeSync(fd);
    }
    return record;
  } catch {
    return null;
  }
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
