import { createHash } from "node:crypto";
import { existsSync, watch as fsWatch, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { readAntigravitySubagentTopology } from "@openscout/agent-sessions/adapters/antigravity/subagent-topology";
import { readClaudeAgentTeamTopology } from "@openscout/agent-sessions/adapters/claude-code/team-topology";
import { readClaudeSubagentTopology, readClaudeSubagentTopologyAsync } from "@openscout/agent-sessions/adapters/claude-code/subagent-topology";
import { readClaudeWorkflowTopology } from "@openscout/agent-sessions/adapters/claude-code/workflow-topology";
import { readCodexSubagentTopology, readCodexSubagentTopologyAsync } from "@openscout/agent-sessions/adapters/codex/topology";
import type { ObservedHarnessTopology } from "@openscout/agent-sessions/protocol/primitives";

import { antigravityBrainDirectories } from "../harness-adapter/runtime-descriptors.js";
import type {
  HarnessTopologyEvent,
  HarnessTopologyObservation,
  HarnessTopologyObserverOptions,
  HarnessTopologySnapshot,
  HarnessTopologySource,
} from "./types.js";

const DEFAULT_POLL_INTERVAL_MS = readPositiveIntEnv("OPENSCOUT_TOPOLOGY_POLL_INTERVAL_MS", 10_000);
const DEFAULT_FS_DEBOUNCE_MS = readPositiveIntEnv("OPENSCOUT_TOPOLOGY_FS_DEBOUNCE_MS", 500);
const DEFAULT_MIN_SCAN_INTERVAL_MS = 15_000;
const EVENT_BUFFER_LIMIT = 500;
const TOPOLOGY_FS_WATCH_ENABLED = process.env.OPENSCOUT_TOPOLOGY_FS_WATCH !== "0";

/**
 * Minimum wall-clock interval between actual topology scans. scanNow() is a
 * fully synchronous readFileSync+JSON.parse walk over transcript files and can
 * block the broker's event loop for seconds, so even forced refreshes are
 * throttled. Set SCOUT_TOPOLOGY_MIN_SCAN_INTERVAL_MS=0 to disable the guard.
 */
function minScanIntervalMs(): number {
  const raw = Number.parseInt(process.env.SCOUT_TOPOLOGY_MIN_SCAN_INTERVAL_MS ?? "", 10);
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_MIN_SCAN_INTERVAL_MS;
}

type Subscriber = (event: HarnessTopologyEvent) => void;

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = Number.parseInt(process.env[name] ?? "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

function stableJson(value: unknown): string {
  if (value == null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableJson).join(",")}]`;
  }
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
    .join(",")}}`;
}

function topologyFingerprint(topology: ObservedHarnessTopology): string {
  const { observedAt: _observedAt, ...stableTopology } = topology;
  return createHash("sha256").update(stableJson(stableTopology)).digest("hex");
}

function summarizeTopology(topology: ObservedHarnessTopology): HarnessTopologyObservation["summary"] {
  return {
    groups: topology.groups.length,
    agents: topology.agents.length,
    tasks: topology.tasks.length,
    relationships: topology.relationships.length,
  };
}

function observationFromTopology(
  topology: ObservedHarnessTopology,
  changedAt: number,
): HarnessTopologyObservation {
  const fingerprint = topologyFingerprint(topology);
  return {
    id: `${topology.source}:${fingerprint.slice(0, 16)}`,
    source: topology.source,
    observedAt: topology.observedAt,
    changedAt,
    fingerprint,
    summary: summarizeTopology(topology),
    topology,
  };
}

function sourceKey(topology: ObservedHarnessTopology): string {
  return topology.source;
}

function normalizeSources(sources: HarnessTopologySource[] | undefined): HarnessTopologySource[] {
  if (!sources || sources.length === 0) return ["claude", "codex", "antigravity"];
  return [...new Set(sources)];
}

export function scanObservedHarnessTopologies(
  options: HarnessTopologyObserverOptions = {},
): ObservedHarnessTopology[] {
  const sources = normalizeSources(options.sources);
  const homeDir = options.homeDir ?? homedir();
  const now = options.now;
  const topologies: ObservedHarnessTopology[] = [];

  if (sources.includes("claude")) {
    const topology = readClaudeAgentTeamTopology({
      homeDir,
      cwd: options.cwd,
      includeUnmatchedTeams: options.includeUnmatchedClaudeTeams ?? true,
      now,
    });
    if (topology) topologies.push(topology);

    const workflowTopology = readClaudeWorkflowTopology({
      homeDir,
      cwd: options.cwd,
      claudeSessionId: options.claudeSessionId,
      includeUnmatchedWorkflows: options.includeUnmatchedClaudeWorkflows ?? true,
      now,
    });
    if (workflowTopology) topologies.push(workflowTopology);

    const subagentTopology = readClaudeSubagentTopology({
      homeDir,
      cwd: options.cwd,
      claudeSessionId: options.claudeSessionId,
      includeUnmatchedSubagents: options.includeUnmatchedClaudeSubagents ?? true,
      now,
    });
    if (subagentTopology) topologies.push(subagentTopology);
  }

  if (sources.includes("codex")) {
    const topology = readCodexSubagentTopology({
      homeDir,
      cwd: options.cwd,
      now,
    });
    if (topology) topologies.push(topology);
  }

  if (sources.includes("antigravity")) {
    const topology = readAntigravitySubagentTopology({
      homeDir,
      cwd: options.cwd,
      now,
    });
    if (topology) topologies.push(topology);
  }

  return topologies;
}

function topologyWatchRoots(options: HarnessTopologyObserverOptions): string[] {
  const sources = normalizeSources(options.sources);
  const homeDir = options.homeDir ?? homedir();
  const candidates: string[] = [];
  if (sources.includes("claude")) {
    candidates.push(
      join(homeDir, ".claude", "teams"),
      join(homeDir, ".claude", "tasks"),
      join(homeDir, ".claude", "projects"),
    );
  }
  if (sources.includes("codex")) {
    candidates.push(join(homeDir, ".codex", "sessions"));
  }
  if (sources.includes("antigravity")) {
    candidates.push(...antigravityBrainDirectories(homeDir));
  }
  return candidates.filter((dir) => existsSync(dir));
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function scanObservedHarnessTopologiesAsync(
  options: HarnessTopologyObserverOptions = {},
): Promise<ObservedHarnessTopology[]> {
  const sources = normalizeSources(options.sources);
  const homeDir = options.homeDir ?? homedir();
  const now = options.now;
  const topologies: ObservedHarnessTopology[] = [];

  if (sources.includes("claude")) {
    const topology = readClaudeAgentTeamTopology({
      homeDir,
      cwd: options.cwd,
      includeUnmatchedTeams: options.includeUnmatchedClaudeTeams ?? true,
      now,
    });
    if (topology) topologies.push(topology);

    await yieldToEventLoop();
    const workflowTopology = readClaudeWorkflowTopology({
      homeDir,
      cwd: options.cwd,
      claudeSessionId: options.claudeSessionId,
      includeUnmatchedWorkflows: options.includeUnmatchedClaudeWorkflows ?? true,
      now,
    });
    if (workflowTopology) topologies.push(workflowTopology);

    await yieldToEventLoop();
    const subagentTopology = await readClaudeSubagentTopologyAsync({
      homeDir,
      cwd: options.cwd,
      claudeSessionId: options.claudeSessionId,
      includeUnmatchedSubagents: options.includeUnmatchedClaudeSubagents ?? true,
      now,
    });
    if (subagentTopology) topologies.push(subagentTopology);
  }

  if (sources.includes("codex")) {
    await yieldToEventLoop();
    const topology = await readCodexSubagentTopologyAsync({
      homeDir,
      cwd: options.cwd,
      now,
    });
    if (topology) topologies.push(topology);
  }

  if (sources.includes("antigravity")) {
    await yieldToEventLoop();
    const topology = readAntigravitySubagentTopology({
      homeDir,
      cwd: options.cwd,
      now,
    });
    if (topology) topologies.push(topology);
  }

  return topologies;
}

export class HarnessTopologyObserver {
  private readonly options: HarnessTopologyObserverOptions;
  private readonly observations = new Map<string, HarnessTopologyObservation>();
  private readonly subscribers = new Set<Subscriber>();
  private readonly eventBuffer: HarnessTopologyEvent[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly fsWatchers: FSWatcher[] = [];
  private fsDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  private scanInFlight: Promise<HarnessTopologySnapshot> | null = null;
  private eventCounter = 0;
  private lastSnapshot: HarnessTopologySnapshot | null = null;
  /** Wall-clock (Date.now) time the last scan completed; independent of the injected `now` clock. */
  private lastScanCompletedAt = 0;

  constructor(options: HarnessTopologyObserverOptions = {}) {
    this.options = options;
  }

  /** Runs a scan unconditionally (coalescing concurrent callers). Prefer getSnapshot(). */
  async scan(): Promise<HarnessTopologySnapshot> {
    if (this.scanInFlight) return this.scanInFlight;
    this.scanInFlight = scanObservedHarnessTopologiesAsync(this.options)
      .then((topologies) => this.applyScannedTopologies(topologies))
      .finally(() => {
        this.scanInFlight = null;
      });
    return this.scanInFlight;
  }

  /**
   * Scan unless one completed within the minimum interval, in which case the
   * cached snapshot is returned. Forced callers (getSnapshot(true), nudges)
   * bypass this and go straight to scan(). See minScanIntervalMs().
   */
  private scanThrottled(): Promise<HarnessTopologySnapshot> {
    if (this.scanInFlight) return this.scanInFlight;
    const interval = minScanIntervalMs();
    if (
      this.lastSnapshot
      && interval > 0
      && Date.now() - this.lastScanCompletedAt < interval
    ) {
      return Promise.resolve(this.lastSnapshot);
    }
    return this.scan();
  }

  async getSnapshot(force = false): Promise<HarnessTopologySnapshot> {
    // A forced call is event-driven ("something just changed, rescan") and
    // rare — it skips the interval throttle, coalescing only with a scan
    // already in flight. The throttle protects the steady-state pollers.
    if (force) {
      return this.scan();
    }
    if (!this.lastSnapshot) {
      return this.scanThrottled();
    }
    return this.lastSnapshot;
  }

  subscribe(handler: Subscriber): () => void {
    this.subscribers.add(handler);
    this.ensureLoopRunning();
    void this.scanThrottled();
    return () => {
      this.subscribers.delete(handler);
      if (this.subscribers.size === 0) {
        this.stopLoop();
      }
    };
  }

  snapshotRecentEvents(limit = EVENT_BUFFER_LIMIT): HarnessTopologyEvent[] {
    return this.eventBuffer.slice(-limit);
  }

  private applyScannedTopologies(topologies: ObservedHarnessTopology[]): HarnessTopologySnapshot {
    const nowMs = (this.options.now ?? (() => new Date()))().getTime();
    const seen = new Set<string>();

    for (const topology of topologies) {
      const key = sourceKey(topology);
      seen.add(key);
      const next = observationFromTopology(topology, nowMs);
      const existing = this.observations.get(key);
      if (existing?.fingerprint === next.fingerprint) {
        this.observations.set(key, {
          ...next,
          changedAt: existing.changedAt,
        });
        continue;
      }
      this.observations.set(key, next);
      this.pushEvent({
        id: this.nextEventId("snapshot", key),
        ts: nowMs,
        kind: "snapshot",
        source: key,
        observation: next,
      });
    }

    for (const key of [...this.observations.keys()]) {
      if (seen.has(key)) continue;
      this.observations.delete(key);
      this.pushEvent({
        id: this.nextEventId("removed", key),
        ts: nowMs,
        kind: "removed",
        source: key,
      });
    }

    this.lastSnapshot = this.buildSnapshot(nowMs);
    this.lastScanCompletedAt = Date.now();
    return this.lastSnapshot;
  }

  private buildSnapshot(generatedAt: number): HarnessTopologySnapshot {
    const observations = [...this.observations.values()]
      .sort((a, b) => a.source.localeCompare(b.source));
    const totals = observations.reduce(
      (acc, observation) => {
        acc.sources += 1;
        acc.groups += observation.summary.groups;
        acc.agents += observation.summary.agents;
        acc.tasks += observation.summary.tasks;
        acc.relationships += observation.summary.relationships;
        return acc;
      },
      {
        sources: 0,
        groups: 0,
        agents: 0,
        tasks: 0,
        relationships: 0,
      },
    );

    return {
      generatedAt,
      observations,
      totals,
    };
  }

  private pushEvent(event: HarnessTopologyEvent): void {
    this.eventBuffer.push(event);
    if (this.eventBuffer.length > EVENT_BUFFER_LIMIT) {
      this.eventBuffer.splice(0, this.eventBuffer.length - EVENT_BUFFER_LIMIT);
    }
    for (const subscriber of [...this.subscribers]) {
      try {
        subscriber(event);
      } catch {
        /* subscriber errors are isolated */
      }
    }
  }

  private nextEventId(kind: HarnessTopologyEvent["kind"], source: string): string {
    this.eventCounter += 1;
    return `topology:${kind}:${source}:${this.eventCounter}`;
  }

  private ensureLoopRunning(): void {
    if (!this.timer) {
      this.timer = setInterval(() => {
        // The poll loop also respects the minimum scan interval; ticks that land
        // inside it are no-ops rather than event-loop-blocking rescans.
        void this.scanThrottled();
      }, this.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    }
    this.attachFsWatchers();
  }

  private scheduleFsScan(): void {
    if (this.fsDebounceTimer || this.subscribers.size === 0) return;
    this.fsDebounceTimer = setTimeout(() => {
      this.fsDebounceTimer = null;
      if (this.subscribers.size === 0) return;
      // An FSEvents trigger means a watched topology file actually changed on disk.
      void this.scan();
    }, DEFAULT_FS_DEBOUNCE_MS);
    this.fsDebounceTimer.unref?.();
  }

  private attachFsWatchers(): void {
    if (!TOPOLOGY_FS_WATCH_ENABLED || this.fsWatchers.length > 0) return;
    for (const root of topologyWatchRoots(this.options)) {
      try {
        const watcher = fsWatch(root, { persistent: false, recursive: true }, () => {
          this.scheduleFsScan();
        });
        watcher.on("error", () => {
          try {
            watcher.close();
          } catch {
            /* ignore close errors */
          }
        });
        this.fsWatchers.push(watcher);
      } catch {
        // Recursive fs.watch may be unsupported on some platforms/filesystems;
        // the poll timer remains active as a safety net.
      }
    }
  }

  private detachFsWatchers(): void {
    if (this.fsDebounceTimer) {
      clearTimeout(this.fsDebounceTimer);
      this.fsDebounceTimer = null;
    }
    while (this.fsWatchers.length > 0) {
      const watcher = this.fsWatchers.pop();
      try {
        watcher?.close();
      } catch {
        /* ignore close errors */
      }
    }
  }

  private stopLoop(): void {
    this.detachFsWatchers();
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = null;
  }
}

const defaultObserver = new HarnessTopologyObserver();

export function getHarnessTopologySnapshot(force = false): Promise<HarnessTopologySnapshot> {
  return defaultObserver.getSnapshot(force);
}

export function subscribeHarnessTopology(handler: Subscriber): () => void {
  return defaultObserver.subscribe(handler);
}

export function snapshotRecentHarnessTopologyEvents(limit = EVENT_BUFFER_LIMIT): HarnessTopologyEvent[] {
  return defaultObserver.snapshotRecentEvents(limit);
}

export function nudgeHarnessTopologyScan(): Promise<HarnessTopologySnapshot> {
  // A nudge is event-driven, so it really rescans — bypassing both the
  // lastSnapshot cache and the minimum-interval guard, coalescing only with
  // a scan already in flight.
  return defaultObserver.getSnapshot(true);
}
