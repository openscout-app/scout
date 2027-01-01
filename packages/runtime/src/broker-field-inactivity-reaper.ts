import type { AgentDefinition, AgentEndpoint } from "@openscout/protocol";

import { activeFlightForAgent, isOneOffReaperEndpoint, lastAgentFlightActivity } from "./broker-cardless-session-reaper.js";
import {
  actorDirectory,
  agentDirectory,
  endpointDirectory,
  isAgentOnActiveField,
  isEndpointOnActiveField,
  registryValues,
  trueMetadataActivityAt,
  type RuntimeRegistrySnapshot,
} from "./registry.js";
import {
  lifecycleInactivityMs,
  resolveRuntimeLifecycleConfig,
  type RuntimeLifecycleConfig,
} from "./runtime-lifecycle.js";

/**
 * Runtime Active Field Inactivity Reaper.
 *
 * Moves quiet local agents and cardless sessions off the active field once
 * their genuine activity ages past `lifecycle.inactivityHours` (default 24h),
 * without deleting their trace history or breaking respawn on demand:
 *
 * - Persistent local agents (`relay-agent-registry` / `scout-managed`) get
 *   `metadata.inactiveAt = now`, their local endpoints move to `offline` with
 *   `inactiveAt`, and `relay-agents.json` records `inactiveAt` so sync never
 *   resurrects them until woken.
 * - One-time local agent cards (`cardLifecycle.kind === "one_time"`) are
 *   retired (`retiredFromFleet: true`) and pruned from `relay-agents.json`.
 * - Cardless/isolated session endpoints transition to `state: "stopped"` +
 *   `metadata.inactiveAt = now`, unlocking 7d retention GC while keeping
 *   native transcripts resumable via `wakeLocalHarnessSession`.
 *
 * Every mutation revalidates live state inside the write hook so a concurrent
 * `ask` or wake always wins.
 */

export const DEFAULT_FIELD_INACTIVITY_SWEEP_INTERVAL_MS = 5 * 60_000;

export type FieldInactivityPlan = {
  inactivityMs: number;
  cutoff: number;
  dormantAgentIds: string[];
  expiredOneTimeAgentIds: string[];
  inactiveCardlessEndpointIds: string[];
};

export type FieldInactivityPlanOptions = {
  nodeId: string;
  now?: number;
  inactivityMs?: number;
  exemptAgentIds?: ReadonlySet<string>;
  attachedTmuxSessions?: ReadonlySet<string>;
  actorCreatedAtById?: ReadonlyMap<string, number>;
  /** True only when an endpoint is genuinely busy/interactive and must not leave the field. */
  isEndpointLive?: (endpoint: AgentEndpoint) => boolean;
};

export type FieldInactivitySweepResult = {
  dormantAgents: number;
  expiredOneTimeAgents: number;
  inactiveCardlessEndpoints: number;
  prunedMissingCwdOverrides: number;
  prunedRetentionOverrides: number;
  skipped: number;
  failures: number;
};

function isOneTimeCardAgent(agent: AgentDefinition): boolean {
  const lifecycle = agent.metadata?.cardLifecycle;
  return Boolean(lifecycle && typeof lifecycle === "object" && (lifecycle as Record<string, unknown>).kind === "one_time");
}

function isLocalOwnedAgent(agent: AgentDefinition, nodeId: string): boolean {
  return agent.homeNodeId === nodeId || agent.authorityNodeId === nodeId;
}

function endpointSessionName(endpoint: AgentEndpoint): string | null {
  const raw = typeof endpoint.metadata?.tmuxSession === "string"
    ? endpoint.metadata.tmuxSession
    : endpoint.sessionId;
  return raw?.trim() || null;
}

function agentGenuineActivityAt(
  snapshot: Readonly<RuntimeRegistrySnapshot>,
  agent: AgentDefinition,
  endpoints: readonly AgentEndpoint[],
  actorCreatedAt: number,
  now: number,
): number {
  let latest = Math.max(
    trueMetadataActivityAt(agent.metadata, { now }),
    lastAgentFlightActivity(snapshot as RuntimeRegistrySnapshot, agent.id),
  );
  for (const endpoint of endpoints) {
    latest = Math.max(latest, trueMetadataActivityAt(endpoint.metadata, { now }));
  }
  if (latest <= 0 && actorCreatedAt > 0 && actorCreatedAt <= now + 5 * 60_000) {
    latest = Math.min(actorCreatedAt, now);
  }
  return latest;
}

function cardlessEndpointGenuineActivityAt(
  snapshot: Readonly<RuntimeRegistrySnapshot>,
  endpoint: AgentEndpoint,
  actorCreatedAt: number,
  now: number,
): number {
  let latest = Math.max(
    trueMetadataActivityAt(endpoint.metadata, { now }),
    lastAgentFlightActivity(snapshot as RuntimeRegistrySnapshot, endpoint.agentId),
  );
  if (latest <= 0 && actorCreatedAt > 0 && actorCreatedAt <= now + 5 * 60_000) {
    latest = Math.min(actorCreatedAt, now);
  }
  return latest;
}

export function planFieldInactivity(
  snapshot: Readonly<RuntimeRegistrySnapshot>,
  options: FieldInactivityPlanOptions,
): FieldInactivityPlan {
  const now = options.now ?? Date.now();
  const inactivityMs = Math.max(60 * 60_000, options.inactivityMs ?? lifecycleInactivityMs(resolveRuntimeLifecycleConfig({ now })));
  const cutoff = now - inactivityMs;
  const exempt = options.exemptAgentIds ?? new Set<string>();
  const attachedTmux = options.attachedTmuxSessions ?? new Set<string>();

  const actors = actorDirectory(snapshot.actors);
  const agents = agentDirectory(snapshot.agents);
  const endpointsByAgent = new Map<string, AgentEndpoint[]>();
  const allEndpoints = [...registryValues(snapshot.endpoints)];
  for (const endpoint of allEndpoints) {
    const list = endpointsByAgent.get(endpoint.agentId) ?? [];
    list.push(endpoint);
    endpointsByAgent.set(endpoint.agentId, list);
  }

  const flights = Object.values(snapshot.flights);
  const hasActiveFlight = (agentId: string): boolean =>
    flights.some((flight) => activeFlightForAgent(flight, agentId));

  const actorCreatedAt = (id: string): number =>
    actors[id]?.createdAt ?? options.actorCreatedAtById?.get(id) ?? 0;

  const dormantAgentIds: string[] = [];
  const expiredOneTimeAgentIds: string[] = [];

  for (const agent of registryValues(snapshot.agents)) {
    if (!isLocalOwnedAgent(agent, options.nodeId)) continue;
    if (!isAgentOnActiveField(agent)) continue;
    if (agent.agentClass === "operator" || agent.wakePolicy === "keep_warm") continue;
    if (exempt.has(agent.id) || (agent.definitionId && exempt.has(agent.definitionId))) continue;
    if (hasActiveFlight(agent.id)) continue;

    const agentEndpoints = endpointsByAgent.get(agent.id) ?? [];
    if (agentEndpoints.some((endpoint) => {
      const sessionName = endpointSessionName(endpoint);
      return (sessionName !== null && attachedTmux.has(sessionName))
        || Boolean(options.isEndpointLive?.(endpoint));
    })) {
      continue;
    }

    const lastActivity = agentGenuineActivityAt(snapshot, agent, agentEndpoints, actorCreatedAt(agent.id), now);
    if (lastActivity <= 0 || lastActivity > cutoff) continue;

    if (isOneTimeCardAgent(agent)) {
      expiredOneTimeAgentIds.push(agent.id);
    } else {
      dormantAgentIds.push(agent.id);
    }
  }

  const inactiveCardlessEndpointIds: string[] = [];
  for (const endpoint of allEndpoints) {
    if (endpoint.nodeId !== options.nodeId) continue;
    if (!isOneOffReaperEndpoint(endpoint)) continue;
    if (!isEndpointOnActiveField(endpoint)) continue;
    if (agents[endpoint.agentId]) continue;
    if (exempt.has(endpoint.agentId)) continue;
    if (hasActiveFlight(endpoint.agentId)) continue;
    const sessionName = endpointSessionName(endpoint);
    if (sessionName !== null && attachedTmux.has(sessionName)) continue;
    if (options.isEndpointLive?.(endpoint)) continue;

    const lastActivity = cardlessEndpointGenuineActivityAt(snapshot, endpoint, actorCreatedAt(endpoint.agentId), now);
    if (lastActivity <= 0 || lastActivity > cutoff) continue;

    inactiveCardlessEndpointIds.push(endpoint.id);
  }

  return {
    inactivityMs,
    cutoff,
    dormantAgentIds: dormantAgentIds.sort(),
    expiredOneTimeAgentIds: expiredOneTimeAgentIds.sort(),
    inactiveCardlessEndpointIds: inactiveCardlessEndpointIds.sort(),
  };
}

export type FieldInactivityReaperOptions = {
  nodeId: string;
  snapshot: () => Readonly<RuntimeRegistrySnapshot>;
  resolveConfig?: () => RuntimeLifecycleConfig;
  exemptAgentIds?: () => ReadonlySet<string>;
  attachedTmuxSessions?: () => Promise<ReadonlySet<string>>;
  actorCreatedAtById?: () => ReadonlyMap<string, number> | undefined;
  isEndpointLive?: (endpoint: AgentEndpoint) => boolean;
  /** Write-time revalidated mutations. Return false when a concurrent wake vetoed the transition. */
  markAgentDormant: (agentId: string, inactiveAt: number, cutoff: number) => Promise<boolean>;
  retireOneTimeAgent: (agentId: string, retiredAt: number, cutoff: number) => Promise<boolean>;
  stopCardlessEndpoint: (endpointId: string, inactiveAt: number, cutoff: number) => Promise<boolean>;
  markRelayOverridesInactive?: (agentIds: readonly string[], inactiveAt: number) => Promise<number>;
  pruneOneTimeCards?: (input: { now: number; maxAgeMs: number; excludeAgentIds: ReadonlySet<string> }) => Promise<void>;
  pruneDormantOverrides?: (input: {
    now: number;
    retentionDays: number;
    coreAgentIds: ReadonlySet<string>;
    excludeAgentIds: ReadonlySet<string>;
  }) => Promise<{ prunedMissingCwd: string[]; prunedRetention: string[] }>;
  onMutated?: (reason: "startup" | "periodic") => void;
  batchSize?: number;
  yieldTurn?: () => Promise<void>;
  now?: () => number;
  log?: (message: string) => void;
  warn?: (message: string) => void;
};

export class FieldInactivityReaper {
  private sweeping: Promise<FieldInactivitySweepResult> | undefined;

  constructor(private readonly options: FieldInactivityReaperOptions) {}

  sweep(reason: "startup" | "periodic"): Promise<FieldInactivitySweepResult> {
    return this.sweeping ??= this.runSweep(reason).finally(() => {
      this.sweeping = undefined;
    });
  }

  private async runSweep(reason: "startup" | "periodic"): Promise<FieldInactivitySweepResult> {
    const now = (this.options.now ?? Date.now)();
    const config = (this.options.resolveConfig ?? (() => resolveRuntimeLifecycleConfig({ now })))();
    const inactivityMs = lifecycleInactivityMs(config);
    const exempt = this.options.exemptAgentIds?.() ?? new Set<string>();
    const attachedTmux = await this.options.attachedTmuxSessions?.().catch(() => new Set<string>()) ?? new Set<string>();
    const actorCreatedAtById = this.options.actorCreatedAtById?.();

    const plan = planFieldInactivity(this.options.snapshot(), {
      nodeId: this.options.nodeId,
      now,
      inactivityMs,
      exemptAgentIds: exempt,
      attachedTmuxSessions: attachedTmux,
      actorCreatedAtById,
      isEndpointLive: this.options.isEndpointLive,
    });

    const result: FieldInactivitySweepResult = {
      dormantAgents: 0,
      expiredOneTimeAgents: 0,
      inactiveCardlessEndpoints: 0,
      prunedMissingCwdOverrides: 0,
      prunedRetentionOverrides: 0,
      skipped: 0,
      failures: 0,
    };

    const batchSize = Math.max(1, this.options.batchSize ?? 50);
    const yieldTurn = this.options.yieldTurn ?? (() => new Promise<void>((resolve) => setImmediate(resolve)));
    const dormantApplied: string[] = [];

    const runBatches = async (
      ids: readonly string[],
      applyOne: (id: string) => Promise<boolean>,
      onApplied: (id: string) => void,
    ): Promise<void> => {
      for (let offset = 0; offset < ids.length; offset += batchSize) {
        const batch = ids.slice(offset, offset + batchSize);
        for (const id of batch) {
          try {
            if (await applyOne(id)) onApplied(id);
            else result.skipped += 1;
          } catch (error) {
            result.failures += 1;
            this.options.warn?.(
              `[openscout-runtime] field inactivity transition failed for ${id}: ${error instanceof Error ? error.message : error}`,
            );
          }
        }
        if (offset + batchSize < ids.length) await yieldTurn();
      }
    };

    await runBatches(
      plan.inactiveCardlessEndpointIds,
      (id) => this.options.stopCardlessEndpoint(id, now, plan.cutoff),
      () => { result.inactiveCardlessEndpoints += 1; },
    );

    await runBatches(
      plan.dormantAgentIds,
      (id) => this.options.markAgentDormant(id, now, plan.cutoff),
      (id) => {
        result.dormantAgents += 1;
        dormantApplied.push(id);
      },
    );

    await runBatches(
      plan.expiredOneTimeAgentIds,
      (id) => this.options.retireOneTimeAgent(id, now, plan.cutoff),
      () => { result.expiredOneTimeAgents += 1; },
    );

    if (dormantApplied.length > 0 && this.options.markRelayOverridesInactive) {
      try {
        await this.options.markRelayOverridesInactive(dormantApplied, now);
      } catch (error) {
        result.failures += 1;
        this.options.warn?.(
          `[openscout-runtime] failed to persist dormant relay overrides: ${error instanceof Error ? error.message : error}`,
        );
      }
    }

    const activeFlightTargets = new Set<string>(
      Object.values(this.options.snapshot().flights)
        .filter((flight) => !["completed", "failed", "cancelled"].includes(flight.state))
        .map((flight) => flight.targetAgentId),
    );

    if (this.options.pruneOneTimeCards) {
      try {
        await this.options.pruneOneTimeCards({
          now,
          maxAgeMs: inactivityMs,
          excludeAgentIds: activeFlightTargets,
        });
      } catch (error) {
        result.failures += 1;
        this.options.warn?.(
          `[openscout-runtime] one-time agent card prune failed: ${error instanceof Error ? error.message : error}`,
        );
      }
    }

    if (this.options.pruneDormantOverrides) {
      try {
        const pruned = await this.options.pruneDormantOverrides({
          now,
          retentionDays: config.retentionDays,
          coreAgentIds: exempt,
          excludeAgentIds: activeFlightTargets,
        });
        result.prunedMissingCwdOverrides = pruned.prunedMissingCwd.length;
        result.prunedRetentionOverrides = pruned.prunedRetention.length;
      } catch (error) {
        result.failures += 1;
        this.options.warn?.(
          `[openscout-runtime] dormant relay override prune failed: ${error instanceof Error ? error.message : error}`,
        );
      }
    }

    const totalChanged = result.dormantAgents
      + result.expiredOneTimeAgents
      + result.inactiveCardlessEndpoints
      + result.prunedMissingCwdOverrides
      + result.prunedRetentionOverrides;
    if (totalChanged > 0) {
      this.options.log?.(
        `[openscout-runtime] field inactivity (${reason}, >${config.inactivityHours}h): `
        + `${result.dormantAgents} agent(s) dormant, ${result.expiredOneTimeAgents} one-time card(s) retired, `
        + `${result.inactiveCardlessEndpoints} cardless session(s) stopped, `
        + `${result.prunedMissingCwdOverrides + result.prunedRetentionOverrides} stale override(s) pruned`,
      );
      this.options.onMutated?.(reason);
    }

    return result;
  }
}
