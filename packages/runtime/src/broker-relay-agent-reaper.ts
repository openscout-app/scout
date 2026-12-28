import { activeFlightForAgent, agentAwaitsAnswer, endpointActivity, lastAgentFlightActivity, matchesReaperAgentId } from "./broker-cardless-session-reaper.js";
import { planIdleWorkerSleeps, type IdleWorker } from "./broker-stdio-session-reaper.js";
import type { WorkerTurn } from "./harness-adapter/worker-turn.js";
import type { RuntimeRegistrySnapshot } from "./registry.js";

/**
 * Relay-agent tmux session reaper.
 *
 * Registered relay agents run inside detached tmux sessions whose server is
 * parented to launchd, so a relay that nobody stops explicitly lives forever.
 * The wake path (`ensureLocalAgentBindingOnline`) already treats a missing
 * tmux session as a sleeping agent and recreates it on demand, which makes
 * "kill the tmux session" a safe, reversible sleep — this reaper supplies the
 * sleep trigger that was never built.
 *
 * Reaping is attribution-first: a tmux session is only ever a candidate when
 * Scout launched it (the `@openscout-launched` tmux tag) and the relay
 * registry (or a process lease) positively claims it. Operator tmux sessions,
 * including ones Scout attached to or registered, are untouchable. Note this reaps
 * relay *processes*, never their registrations — registration GC is a
 * separate, eligibility-constrained problem.
 */

export const DEFAULT_RELAY_AGENT_SESSION_IDLE_TTL_MS = 30 * 60_000;

export type RelayAgentTmuxSession = {
  name: string;
  /** Number of attached tmux clients; attached sessions are never reaped. */
  attached: number;
  createdAtMs: number | null;
  activityAtMs: number | null;
  /**
   * Scout created this tmux session itself (it carries the
   * `@openscout-launched` tag). Sessions the operator started, and later let
   * Scout attach to or register, are theirs to end, never the reaper's.
   */
  launchedByScout?: boolean;
};

/** tmux session name -> relay agent id that owns it. */
export type RelayAgentSessionOwnership = ReadonlyMap<string, string>;

export type RelayAgentSessionExpiryCandidate = {
  session: RelayAgentTmuxSession;
  agentId: string;
  idleMs: number;
};

function lastBrokerActivity(snapshot: RuntimeRegistrySnapshot, agentId: string, sessionName: string): number {
  let latest = lastAgentFlightActivity(snapshot, agentId);
  for (const endpoint of Object.values(snapshot.endpoints)) {
    if (endpoint.transport !== "tmux" || !matchesReaperAgentId(endpoint.agentId, agentId)) continue;
    const name = endpoint.metadata?.tmuxSession ?? endpoint.sessionId;
    if (!name || name === sessionName) latest = Math.max(latest, endpointActivity(endpoint));
  }
  return latest;
}

export function idleRelayAgentSessionCandidates(input: {
  sessions: RelayAgentTmuxSession[];
  owners: RelayAgentSessionOwnership;
  snapshot: RuntimeRegistrySnapshot;
  now?: number;
  idleTtlMs?: number;
  ttlForSession?: (sessionName: string) => number;
}): RelayAgentSessionExpiryCandidate[] {
  const now = input.now ?? Date.now();
  const defaultTtl = input.idleTtlMs ?? DEFAULT_RELAY_AGENT_SESSION_IDLE_TTL_MS;
  const candidates: RelayAgentSessionExpiryCandidate[] = [];

  for (const session of input.sessions) {
    // Positive attribution is the reap license; unknown sessions are not ours.
    const agentId = input.owners.get(session.name);
    if (!agentId) continue;

    // Only sessions Scout launched; the operator's own are never put to sleep.
    if (session.launchedByScout !== true) continue;

    // A human attached to the pane is using it, whatever the broker thinks.
    if (session.attached > 0) continue;

    if (Object.values(input.snapshot.flights).some((flight) => activeFlightForAgent(flight, agentId))) continue;

    // An answer to its own question is still due.
    if (agentAwaitsAnswer(input.snapshot, agentId)) continue;

    // A lower bound only. A harness that reports its own turn decides whether
    // it is idle, and since when (`readTurn` in the sweep).
    const lastActivity = Math.max(
      session.activityAtMs ?? 0,
      session.createdAtMs ?? 0,
      lastBrokerActivity(input.snapshot, agentId, session.name),
    );
    if (lastActivity <= 0 || lastActivity + (input.ttlForSession?.(session.name) ?? defaultTtl) > now) {
      continue;
    }

    candidates.push({ session, agentId, idleMs: now - lastActivity });
  }

  return candidates;
}

export type RelayAgentSessionReaperOptions = {
  snapshot: () => RuntimeRegistrySnapshot;
  listTmuxSessions: () => Promise<RelayAgentTmuxSession[]>;
  listSessionOwners: () => Promise<RelayAgentSessionOwnership>;
  killSession: (sessionName: string) => Promise<void>;
  /**
   * What the harness in the session says about its own turn, or null when that
   * harness makes no such report and the tmux clock has to do.
   */
  readTurn?: (sessionName: string) => Promise<WorkerTurn | null>;
  /** Close running flights whose session ended its turn at `idleSince` and never replied. */
  closeSilentTurns?: (input: { agentId: string; idleSince: number }) => Promise<void>;
  listStdioWorkers?: () => Promise<IdleWorker[]>;
  maxIdleWorkers?: number;
  ttlForSession?: (sessionName: string) => number;
  reconcileLeases?: (input: {
    liveSessionNames: ReadonlySet<string>;
    owners: RelayAgentSessionOwnership;
  }) => void;
  idleTtlMs?: number;
  now?: () => number;
  log?: (message: string) => void;
  warn?: (message: string) => void;
};

export class RelayAgentSessionReaper {
  private sweeping: Promise<number> | undefined;

  constructor(private readonly options: RelayAgentSessionReaperOptions) {}

  sweep(reason: "startup" | "periodic" | "pressure"): Promise<number> {
    return this.sweeping ??= this.runSweep(reason).finally(() => { this.sweeping = undefined; });
  }

  /**
   * One pass: enumerate live tmux sessions, put expired relays to sleep, and
   * reconcile ownership leases with what is actually alive. Run at startup
   * (previous-run orphans carry a stale tmux activity clock, so the same pass
   * reaps them) and on an interval.
   */
  private async runSweep(reason: "startup" | "periodic" | "pressure"): Promise<number> {
    const [sessions, owners] = await Promise.all([
      this.options.listTmuxSessions().catch(() => null),
      this.options.listSessionOwners().catch(() => null),
    ]);

    const now = this.now();
    const defaultTtl = this.options.idleTtlMs ?? DEFAULT_RELAY_AGENT_SESSION_IDLE_TTL_MS;
    const workers = await this.options.listStdioWorkers?.() ?? [];
    const reapedNames = new Set<string>();
    const turns = await this.readTurns(sessions ?? [], owners ?? new Map());
    for (const initial of idleRelayAgentSessionCandidates({
      sessions: sessions ?? [], owners: owners ?? new Map(), snapshot: this.options.snapshot(), now, idleTtlMs: 0,
    })) {
      const turn = turns.get(initial.session.name) ?? null;
      if (turn && turn.state !== "idle") continue;
      workers.push({
        key: `tmux:${initial.session.name}`,
        idleMs: turn ? Math.min(initial.idleMs, Math.max(0, now - turn.since)) : initial.idleMs,
        ttlMs: this.options.ttlForSession?.(initial.session.name) ?? defaultTtl,
        sleep: async () => {
          // Re-probe attached clients and never use stale ownership/activity
          // evidence to kill a session after dispatch or operator activity.
          const live = (await this.options.listTmuxSessions()).find((session) => session.name === initial.session.name);
          if (!live || live.createdAtMs !== initial.session.createdAtMs || live.activityAtMs !== initial.session.activityAtMs) return false;
          const current = idleRelayAgentSessionCandidates({
            sessions: [live], owners: owners ?? new Map(), snapshot: this.options.snapshot(), now, idleTtlMs: 0,
          })[0];
          if (!current || current.idleMs < initial.idleMs) return false;
          if (turn) {
            const latest = await this.options.readTurn?.(live.name);
            if (latest?.state !== "idle" || latest.since !== turn.since) return false;
          }
          await this.options.killSession(live.name);
          reapedNames.add(live.name);
          return true;
        },
      });
    }

    let reaped = 0;
    const cap = reason === "pressure" ? 0 : this.options.maxIdleWorkers ?? Infinity;
    for (const worker of planIdleWorkerSleeps(workers, cap)) {
      try {
        if (!await worker.sleep()) continue;
        reaped++;
        this.options.log?.(`[openscout-runtime] put idle worker ${worker.key} to sleep (idle ${Math.round(worker.idleMs / 60_000)}m, ${reason} sweep)`);
      } catch (error) {
        this.options.warn?.(`[openscout-runtime] failed to put idle worker ${worker.key} to sleep: ${error instanceof Error ? error.message : error}`);
      }
    }

    try {
      if (sessions && owners) this.options.reconcileLeases?.({
        liveSessionNames: new Set(
          sessions.map((session) => session.name).filter((name) => !reapedNames.has(name)),
        ),
        owners,
      });
    } catch (error) {
      this.options.warn?.(
        `[openscout-runtime] relay-agent lease reconcile failed: ${error instanceof Error ? error.message : error}`,
      );
    }

    return reaped;
  }

  /** Reads each worker Scout could stop, and settles tasks whose turn ended in silence. */
  private async readTurns(
    sessions: RelayAgentTmuxSession[],
    owners: RelayAgentSessionOwnership,
  ): Promise<Map<string, WorkerTurn | null>> {
    const turns = new Map<string, WorkerTurn | null>();
    if (!this.options.readTurn) return turns;
    for (const session of sessions) {
      const agentId = owners.get(session.name);
      if (!agentId || session.launchedByScout !== true || session.attached > 0) continue;
      const turn = await this.options.readTurn(session.name).catch((): WorkerTurn => ({ state: "unknown" }));
      turns.set(session.name, turn);
      if (turn?.state !== "idle" || agentAwaitsAnswer(this.options.snapshot(), agentId)) continue;
      await this.options.closeSilentTurns?.({ agentId, idleSince: turn.since }).catch((error) => {
        this.options.warn?.(`[openscout-runtime] failed to close silent turns of ${session.name}: ${error instanceof Error ? error.message : error}`);
      });
    }
    return turns;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }
}
