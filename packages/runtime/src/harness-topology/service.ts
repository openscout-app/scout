import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { readAntigravitySubagentTopology } from "@openscout/agent-sessions/adapters/antigravity/subagent-topology";
import { CLAUDE_TOPOLOGY_SOURCE, readClaudeAgentTeamTopology } from "@openscout/agent-sessions/adapters/claude-code/team-topology";
import { readClaudeSubagentTopology, readClaudeSubagentTopologyAsync } from "@openscout/agent-sessions/adapters/claude-code/subagent-topology";
import { readClaudeWorkflowTopology } from "@openscout/agent-sessions/adapters/claude-code/workflow-topology";
import { CodexRolloutWindow, readCodexSubagentTopology, readCodexSubagentTopologyAsync } from "@openscout/agent-sessions/adapters/codex/topology";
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
// The scan floor already coalesces writes. Additional batching is opt-in.
const FS_BATCH_MS = readPositiveIntEnv("OPENSCOUT_TOPOLOGY_FS_DEBOUNCE_MS", 0);
const DEFAULT_MIN_SCAN_INTERVAL_MS = 15_000;
const EVENT_BUFFER_LIMIT = 500;
const TOPOLOGY_FS_WATCH_ENABLED = process.env.OPENSCOUT_TOPOLOGY_FS_WATCH !== "0";

/**
 * Existing budget for scans of transcript directories. Directory discovery
 * can still visit historical files, so event bursts pay at most one scan per
 * budget period. An explicit force request bypasses this limit.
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

function readTeams(options: HarnessTopologyObserverOptions) {
  return readClaudeAgentTeamTopology({
    homeDir: options.homeDir ?? homedir(),
    cwd: options.cwd,
    includeUnmatchedTeams: options.includeUnmatchedClaudeTeams ?? true,
    now: options.now,
  });
}

export function scanObservedHarnessTopologies(
  options: HarnessTopologyObserverOptions = {},
): ObservedHarnessTopology[] {
  const sources = normalizeSources(options.sources);
  const homeDir = options.homeDir ?? homedir();
  const now = options.now;
  const topologies: ObservedHarnessTopology[] = [];

  if (sources.includes("claude")) {
    const topology = readTeams(options);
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

function topologyWatchRoots(options: HarnessTopologyObserverOptions) {
  const sources = normalizeSources(options.sources);
  const home = options.homeDir ?? homedir();
  const roots: Array<{ base: string; path: string; teams?: boolean }> = [];
  if (sources.includes("claude")) {
    for (const name of ["teams", "tasks"]) roots.push({ base: home, path: join(home, ".claude", name), teams: true });
    roots.push({ base: home, path: join(home, ".claude", "projects") });
  }
  if (sources.includes("codex")) {
    for (const name of ["sessions", "agents"]) roots.push({ base: home, path: join(home, ".codex", name) });
    if (options.cwd) roots.push({ base: options.cwd, path: join(options.cwd, ".codex") });
  }
  if (sources.includes("antigravity")) {
    const brain = process.env.OPENSCOUT_ANTIGRAVITY_BRAIN_DIR?.trim();
    const parent = process.env.OPENSCOUT_TAIL_ANTIGRAVITY_ROOT?.trim();
    if (brain) roots.push({ base: dirname(brain), path: brain });
    else if (parent) roots.push({ base: parent, path: join(parent, "brain") });
    else for (const path of antigravityBrainDirectories(home)) roots.push({ base: home, path });
  }
  return roots;
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

async function scanObservedHarnessTopologiesAsync(
  options: HarnessTopologyObserverOptions = {},
  onTranscript?: (path: string) => void,
  rolloutWindow?: CodexRolloutWindow,
): Promise<ObservedHarnessTopology[]> {
  const sources = normalizeSources(options.sources);
  const homeDir = options.homeDir ?? homedir();
  const now = options.now;
  const topologies: ObservedHarnessTopology[] = [];

  if (sources.includes("claude")) {
    const topology = readTeams(options);
    if (topology) topologies.push(topology);

    await yieldToEventLoop();
    const workflowTopology = readClaudeWorkflowTopology({
      homeDir, onTranscript,
      cwd: options.cwd,
      claudeSessionId: options.claudeSessionId,
      includeUnmatchedWorkflows: options.includeUnmatchedClaudeWorkflows ?? true,
      now,
    });
    if (workflowTopology) topologies.push(workflowTopology);

    await yieldToEventLoop();
    const subagentTopology = await readClaudeSubagentTopologyAsync({
      homeDir, onTranscript,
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
      homeDir, onTranscript, rolloutWindow,
      cwd: options.cwd,
      now,
    });
    if (topology) topologies.push(topology);
  }

  if (sources.includes("antigravity")) {
    await yieldToEventLoop();
    const topology = readAntigravitySubagentTopology({
      homeDir, onTranscript,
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
  private readonly revisionEpoch = randomUUID();
  private readonly projections = new Set<(revision: string | null) => void>();
  private revision: string | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private files?: ReturnType<typeof import("./changes.js").observeTopology>;
  private rolloutWindow?: CodexRolloutWindow;
  private activity = 0;
  private dueAt = Infinity;
  private dirty = false;
  private teamsDirty = false;
  private scanInFlight: Promise<HarnessTopologySnapshot> | null = null;
  private eventCounter = 0;
  private lastSnapshot: HarnessTopologySnapshot | null = null;
  /** Wall-clock (Date.now) time the last scan completed; independent of the injected `now` clock. */
  private lastScanCompletedAt = 0;

  constructor(options: HarnessTopologyObserverOptions = {}) {
    this.options = options;
  }

  private async readSources() {
    const scope = this.activity;
    if (this.observed() && TOPOLOGY_FS_WATCH_ENABLED && !this.files?.healthy()) {
      const { observeTopology } = await import("./changes.js");
      if (this.observed() && this.activity === scope) {
        this.files?.stop();
        this.rolloutWindow = undefined;
        this.files = observeTopology(topologyWatchRoots(this.options), kind => {
          if (kind === "teams") {
            if (!this.teamsDirty) {
              this.teamsDirty = true;
              // Drain a batch of directory notifications before reading the
              // matching team and task files together.
              setImmediate(() => this.refreshTeams());
            }
            return;
          }
          if (kind !== "selected") this.rolloutWindow = undefined;
          this.scheduleFsScan();
        });
      }
    }
    const inputs = new Set<string>();
    const next = await scanObservedHarnessTopologiesAsync(this.options,
      this.files ? path => { inputs.add(path); } : undefined,
      this.files?.healthy() && this.activity === scope ? this.rolloutWindow ??= new CodexRolloutWindow() : undefined);
    if (this.activity === scope) await this.files?.select(inputs);
    // A scan started before (re)attachment predates the new watches.
    // Its page may be used by the requester but cannot certify the stream.
    return this.applyScannedTopologies(next, scope === this.activity);
  }

  /** Team and task writes do not require opening historical transcripts.
   * A write during a scan must win over the older team result it captured. */
  private refreshTeams() {
    if (!this.teamsDirty || this.scanInFlight || !this.observed()) return;
    this.teamsDirty = false;
    if (!this.revision) {
      this.scheduleFsScan();
      return;
    }
    try {
      const team = readTeams(this.options);
      this.applyScannedTopologies(team ? [team] : [], true, CLAUDE_TOPOLOGY_SOURCE);
    } catch {
      this.publish(null);
      this.scheduleFsScan();
    }
  }

  /** Runs a scan unconditionally (coalescing concurrent callers). Prefer getSnapshot(). */
  async scan(fromObservation = false): Promise<HarnessTopologySnapshot> {
    if (!fromObservation) this.rolloutWindow = undefined;
    if (this.scanInFlight) {
      if (!fromObservation && this.observed()) this.dirty = true;
      return this.scanInFlight;
    }
    this.cancelWake();
    this.dirty = false;
    this.scanInFlight = this.readSources()
      .catch(error => {
        this.publish(null);
        throw error;
      })
      .finally(() => {
        this.scanInFlight = null;
        this.refreshTeams();
        this.arm();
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
    if (force) return this.scan();
    if (!this.lastSnapshot) return this.scanThrottled();
    // No listeners own the files while idle. Return the projection now,
    // then repair on demand so a previously empty home can gain sources.
    if (!this.observed()) void this.scanThrottled().catch(() => {});
    return this.lastSnapshot;
  }

  /** Synchronous pair. Never attach a newer token to an older snapshot. */
  committed() {
    return this.lastSnapshot && this.revision ? { snapshot: this.lastSnapshot, revision: this.revision } : null;
  }

  private observed() { return this.subscribers.size > 0 || this.projections.size > 0; }

  private publish(revision: string | null) {
    if (this.revision === revision) return;
    this.revision = revision;
    for (const notify of this.projections) {
      try { notify(revision); } catch { this.projections.delete(notify); }
    }
    if (!this.observed() && this.files) this.stopLoop();
  }

  /** Listen before refreshing. A reader joining after an idle period must
   * confirm the files again before reusing the last committed snapshot. */
  watchProjection(send: (revision: string | null) => void) {
    const first = !this.observed();
    this.projections.add(send);
    if (first) this.start();
    else {
      try { send(this.revision); } catch { this.projections.delete(send); }
    }
    return () => {
      if (this.projections.delete(send) && !this.observed()) this.stopLoop();
    };
  }

  subscribe(handler: Subscriber): () => void {
    const first = !this.observed();
    this.subscribers.add(handler);
    if (first) this.start();
    return () => {
      if (this.subscribers.delete(handler) && !this.observed()) this.stopLoop();
    };
  }

  snapshotRecentEvents(limit = EVENT_BUFFER_LIMIT): HarnessTopologyEvent[] {
    return this.eventBuffer.slice(-limit);
  }

  private applyScannedTopologies(topologies: ObservedHarnessTopology[], current: boolean, only?: string): HarnessTopologySnapshot {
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
      if (seen.has(key) || (only && key !== only)) continue;
      this.observations.delete(key);
      this.pushEvent({
        id: this.nextEventId("removed", key),
        ts: nowMs,
        kind: "removed",
        source: key,
      });
    }

    if (current) this.files?.watchTeams(this.observations.get(CLAUDE_TOPOLOGY_SOURCE)?.topology);
    this.lastSnapshot = this.buildSnapshot(nowMs);
    if (!only) this.lastScanCompletedAt = Date.now();
    // Incremented by changed and removed events, never by observedAt.
    this.publish(current ? this.revisionEpoch + "." + this.eventCounter : null);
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

  private start() {
    this.activity++;
    this.publish(null);
    if (!this.observed()) return;
    if (this.scanInFlight) this.dirty = true;
    else void this.scan().catch(() => {});
  }

  private cancelWake() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.dueAt = Infinity;
  }

  private arm() {
    if (!this.observed() || this.scanInFlight) return;
    // No recurring scan when the native directory and open writer
    // observers are healthy. Retain the old effective sampling cadence
    // for missing coverage and failed reads. A write during an active
    // scan always earns one trailing pass.
    if (!this.dirty && this.revision && this.files?.healthy()) {
      this.cancelWake();
      return;
    }
    const now = Date.now();
    const requested = this.options.pollIntervalMs;
    const tick = requested && Number.isFinite(requested) && requested > 0 ? requested : DEFAULT_POLL_INTERVAL_MS;
    const minimum = minScanIntervalMs();
    const cadence = Math.max(1, Math.ceil(minimum / tick)) * tick;
    const due = this.dirty
      ? Math.max(now + FS_BATCH_MS, this.lastScanCompletedAt + (this.revision ? minimum : 0))
      : now + cadence;
    if (this.dueAt <= due) return;
    this.cancelWake();
    this.dueAt = due;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.dueAt = Infinity;
      if (this.observed()) void this.scan(true).catch(() => {});
    }, due - now);
    this.timer.unref?.();
  }

  private scheduleFsScan(): void {
    if (!this.observed()) return;
    this.dirty = true;
    this.arm();
  }

  private stopLoop() {
    this.activity++;
    this.files?.stop();
    this.files = undefined;
    this.rolloutWindow = undefined;
    this.cancelWake();
    this.dirty = false;
    this.teamsDirty = false;
  }
}

const defaultObserver = new HarnessTopologyObserver();

export function getHarnessTopologySnapshot(force = false): Promise<HarnessTopologySnapshot> {
  return defaultObserver.getSnapshot(force);
}

export function topologyProjection() { return defaultObserver; }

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
