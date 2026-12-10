import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ControlPlaneSqliteTransactionalDatabase } from "./sqlite-adapter.js";

export const HOST_RESOURCE_LEASES_SQLITE_SCHEMA = `
CREATE TABLE IF NOT EXISTS host_resource_leases (
  resource TEXT NOT NULL,
  slot TEXT NOT NULL,
  owner_run_id TEXT NOT NULL,
  owner_step_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  token_hash TEXT NOT NULL,
  owner_pgid INTEGER,
  pid_start_token TEXT,
  boot_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'released')),
  acquired_at INTEGER NOT NULL,
  lease_expires_at INTEGER NOT NULL,
  released_at INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (resource, slot)
);
CREATE INDEX IF NOT EXISTS idx_host_resource_leases_state_expiry
  ON host_resource_leases (state, lease_expires_at);
CREATE INDEX IF NOT EXISTS idx_host_resource_leases_run
  ON host_resource_leases (owner_run_id, state);
`;

export interface HostResourceSlotRef {
  /** Resource namespace, e.g. `port:devserver`, `capture:screen`, `repo:<root>:integrate`, `harness:opus`. */
  resource: string;
  /** Concrete slot within the resource, e.g. `43122`, `default`, `slot-1`. */
  slot: string;
}

export interface HostResourceGrant extends HostResourceSlotRef {
  ownerRunId: string;
  ownerStepId: string;
  generation: number;
  token: string;
  bootId: string;
  expiresAt: number;
}

export interface HostResourceObservation extends HostResourceSlotRef {
  ownerRunId: string;
  ownerStepId: string;
  generation: number;
  ownerPgid: number | null;
  pidStartToken: string | null;
  bootId: string;
  state: "active" | "released" | "expired";
  acquiredAt: number;
  expiresAt: number;
  releasedAt: number | null;
  updatedAt: number;
}

export interface HostResourceAcquireOptions {
  ownerRunId: string;
  ownerStepId: string;
  ttlMs?: number;
  ownerPgid?: number | null;
  pidStartToken?: string | null;
}

export interface HostProcessInspector {
  /**
   * Returns true if `pgid` is still alive AND belongs to the same process that
   * carried `pidStartToken` (prevents PID-reuse collisions).
   */
  isProcessGroupAlive(pgid: number, pidStartToken: string | null): boolean;
  /**
   * Attempts to terminate the detached process group only when its start token
   * still matches. Returns true when the process group is confirmed gone.
   */
  terminateProcessGroup(pgid: number, pidStartToken: string | null): boolean;
}

export interface HostResourceLeaseManagerOptions {
  /** Unique identifier for the current runtime boot (defaults to random UUID). */
  bootId?: string;
  now?: () => number;
  /**
   * Monotonic clock that pauses during host suspend/sleep (defaults to
   * `Math.round(process.uptime() * 1_000)`). Sleep is detected only when
   * wall-clock delta exceeds monotonic delta by `sleepGapThresholdMs`.
   */
  monotonicNow?: () => number;
  /** Wall-clock vs monotonic-clock drift threshold treated as host sleep. Default: 30s. */
  sleepGapThresholdMs?: number;
  processInspector?: HostProcessInspector;
}

export interface ReclaimExpiredResult {
  reclaimed: HostResourceSlotRef[];
  blockedByLiveProcess: Array<HostResourceSlotRef & { ownerPgid: number }>;
  extendedForSleepMs: number;
}

export class HostResourceLeaseError extends Error {
  constructor(
    readonly code: "resource_busy" | "process_still_alive" | "lease_lost" | "invalid_ttl" | "invalid_resource",
    message: string,
  ) {
    super(message);
    this.name = "HostResourceLeaseError";
  }
}

interface LeaseRow {
  resource: string;
  slot: string;
  owner_run_id: string;
  owner_step_id: string;
  generation: number;
  token_hash: string;
  owner_pgid: number | null;
  pid_start_token: string | null;
  boot_id: string;
  state: "active" | "released";
  acquired_at: number;
  lease_expires_at: number;
  released_at: number | null;
  updated_at: number;
}

const DEFAULT_TTL_MS = 60_000;
const MIN_TTL_MS = 1_000;
const MAX_TTL_MS = 3_600_000;
const DEFAULT_SLEEP_GAP_THRESHOLD_MS = 30_000;

const RESOURCE_PREFIX_ORDER: readonly string[] = [
  "port:",
  "capture:",
  "repo:",
  "harness:",
];

function resourceOrderRank(resource: string): number {
  const index = RESOURCE_PREFIX_ORDER.findIndex((prefix) => resource.startsWith(prefix));
  return index === -1 ? RESOURCE_PREFIX_ORDER.length : index;
}

/**
 * Deterministic total order across physical host resources:
 * `port:*` → `capture:*` → `repo:*` → `harness:*` → other, then resource, then slot.
 * Acquiring multi-resource sets in this order eliminates cross-worker deadlocks.
 */
export function compareHostResourceSlots(left: HostResourceSlotRef, right: HostResourceSlotRef): number {
  const rankDiff = resourceOrderRank(left.resource) - resourceOrderRank(right.resource);
  if (rankDiff !== 0) return rankDiff;
  if (left.resource !== right.resource) return left.resource < right.resource ? -1 : 1;
  if (left.slot !== right.slot) return left.slot < right.slot ? -1 : 1;
  return 0;
}

export function canonicalizeHostResourceSlots(slots: readonly HostResourceSlotRef[]): HostResourceSlotRef[] {
  const deduped = new Map<string, HostResourceSlotRef>();
  for (const raw of slots) {
    const resource = raw.resource.trim();
    const slot = raw.slot.trim();
    if (!resource || !slot) {
      throw new HostResourceLeaseError("invalid_resource", "Host resource and slot must both be non-empty.");
    }
    deduped.set(`${resource}\0${slot}`, { resource, slot });
  }
  return [...deduped.values()].sort(compareHostResourceSlots);
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function readLinuxProcStartToken(pgid: number): string | null {
  try {
    const stat = readFileSync(`/proc/${pgid}/stat`, "utf8");
    const closeParen = stat.lastIndexOf(")");
    if (closeParen < 0) return null;
    const fields = stat.slice(closeParen + 2).trim().split(/\s+/);
    const startTimeTicks = fields[19];
    return startTimeTicks ? `proc:${pgid}:${startTimeTicks}` : null;
  } catch {
    return null;
  }
}

function defaultProcessInspector(): HostProcessInspector {
  return {
    isProcessGroupAlive(pgid: number, pidStartToken: string | null): boolean {
      if (!Number.isInteger(pgid) || pgid <= 0) return false;
      try {
        process.kill(-pgid, 0);
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
      }
      // On Linux with /proc, a mismatched kernel starttime proves PID reuse (original exited).
      if (pidStartToken) {
        const linuxToken = readLinuxProcStartToken(pgid);
        if (linuxToken !== null && linuxToken !== pidStartToken) {
          return false;
        }
      }
      return true;
    },
    terminateProcessGroup(pgid: number, pidStartToken: string | null): boolean {
      if (!Number.isInteger(pgid) || pgid <= 0) return true;
      try {
        process.kill(-pgid, 0);
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ESRCH";
      }
      // Fail closed: never signal a process group unless ownership is verified.
      if (!pidStartToken) {
        return false;
      }
      const linuxToken = readLinuxProcStartToken(pgid);
      if (linuxToken === null) {
        // Without /proc (e.g. macOS) or a custom verified inspector, refuse to signal blindly.
        return false;
      }
      if (linuxToken !== pidStartToken) {
        // Kernel starttime differs: the original process exited and the PID was recycled.
        return true;
      }
      try {
        process.kill(-pgid, "SIGTERM");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
        return false;
      }
      try {
        process.kill(-pgid, 0);
        return false;
      } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ESRCH";
      }
    },
  };
}

/**
 * Fenced physical-host resource lease manager backed by `control-plane.sqlite`.
 *
 * Unlike Board task claims (which fence a database record), local host
 * resources (dev-server ports, single macOS capture display, repo integration
 * slot, harness concurrency slots) also guard OS processes and files. Every
 * grant carries a monotonic `generation` + SHA-256-hashed secret `token`,
 * multi-resource acquisition sorts into canonical order inside one SQLite
 * transaction, sleep gaps extend live leases before expiry sweeps, and expired
 * leases verify the prior detached process group is gone before reuse.
 */
export class HostResourceLeaseManager {
  readonly bootId: string;
  private readonly now: () => number;
  private readonly monotonicNow: () => number;
  private readonly sleepGapThresholdMs: number;
  private readonly processInspector: HostProcessInspector;
  private lastWallAt: number;
  private lastMonotonicAt: number;

  constructor(
    private readonly database: ControlPlaneSqliteTransactionalDatabase,
    options: HostResourceLeaseManagerOptions = {},
  ) {
    this.bootId = options.bootId?.trim() || `boot-${randomUUID()}`;
    this.now = options.now ?? Date.now;
    this.monotonicNow = options.monotonicNow ?? (() => Math.round(process.uptime() * 1_000));
    this.sleepGapThresholdMs = options.sleepGapThresholdMs ?? DEFAULT_SLEEP_GAP_THRESHOLD_MS;
    this.processInspector = options.processInspector ?? defaultProcessInspector();
    this.lastWallAt = this.now();
    this.lastMonotonicAt = this.monotonicNow();
  }

  private readRow(resource: string, slot: string): LeaseRow | null {
    return this.database.query<LeaseRow>(
      "SELECT * FROM host_resource_leases WHERE resource = ?1 AND slot = ?2",
    ).get(resource, slot);
  }

  private validateTtl(ttlMs: number): void {
    if (!Number.isSafeInteger(ttlMs) || ttlMs < MIN_TTL_MS || ttlMs > MAX_TTL_MS) {
      throw new HostResourceLeaseError("invalid_ttl", `Host resource lease TTL must be between ${MIN_TTL_MS}ms and ${MAX_TTL_MS}ms.`);
    }
  }

  private verifyGrantMatchesRow(row: LeaseRow | null, grant: Pick<HostResourceGrant, "generation" | "token">, now: number, allowExpired = false): void {
    if (
      !row
      || row.state !== "active"
      || row.generation !== grant.generation
      || (!allowExpired && row.lease_expires_at <= now)
      || typeof grant.token !== "string"
      || grant.token.length > 256
      || !timingSafeEqual(Buffer.from(row.token_hash, "hex"), Buffer.from(hashToken(grant.token), "hex"))
    ) {
      throw new HostResourceLeaseError("lease_lost", "Host resource lease is expired, released, or superseded.");
    }
  }

  /**
   * Detects a real host sleep/suspend interval by comparing wall-clock delta
   * against monotonic-clock delta, and extends ONLY leases owned by this boot
   * that were still live when the suspend interval began. An idle manager
   * without host suspend never resurrects expired leases.
   */
  extendActiveLeasesIfSlept(): number {
    const now = this.now();
    const mono = this.monotonicNow();
    const wallDelta = now - this.lastWallAt;
    const monoDelta = Math.max(0, mono - this.lastMonotonicAt);
    const sleepDelta = wallDelta - monoDelta;
    this.lastWallAt = now;
    this.lastMonotonicAt = mono;
    if (sleepDelta <= this.sleepGapThresholdMs) return 0;
    const sleepStartedAt = now - sleepDelta;
    this.database.transaction(() => {
      this.database.query(`
        UPDATE host_resource_leases
        SET lease_expires_at = lease_expires_at + ?1, updated_at = ?2
        WHERE state = 'active' AND boot_id = ?3 AND lease_expires_at > ?4
      `).run(sleepDelta, now, this.bootId, sleepStartedAt);
    })();
    return sleepDelta;
  }

  observe(ref: HostResourceSlotRef): HostResourceObservation | null {
    const row = this.readRow(ref.resource.trim(), ref.slot.trim());
    if (!row) return null;
    const now = this.now();
    return {
      resource: row.resource,
      slot: row.slot,
      ownerRunId: row.owner_run_id,
      ownerStepId: row.owner_step_id,
      generation: row.generation,
      ownerPgid: row.owner_pgid,
      pidStartToken: row.pid_start_token,
      bootId: row.boot_id,
      state: row.state === "released" ? "released" : row.lease_expires_at <= now ? "expired" : "active",
      acquiredAt: row.acquired_at,
      expiresAt: row.lease_expires_at,
      releasedAt: row.released_at,
      updatedAt: row.updated_at,
    };
  }

  acquire(ref: HostResourceSlotRef, options: HostResourceAcquireOptions): HostResourceGrant {
    return this.acquireMany([ref], options)[0]!;
  }

  /**
   * Atomically acquires all requested resource slots in canonical order inside
   * one SQLite transaction. Either every slot is granted or none are modified.
   */
  acquireMany(refs: readonly HostResourceSlotRef[], options: HostResourceAcquireOptions): HostResourceGrant[] {
    const ordered = canonicalizeHostResourceSlots(refs);
    if (ordered.length === 0) return [];
    const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
    this.validateTtl(ttlMs);
    const ownerRunId = options.ownerRunId.trim();
    const ownerStepId = options.ownerStepId.trim();
    if (!ownerRunId || !ownerStepId) {
      throw new HostResourceLeaseError("invalid_resource", "ownerRunId and ownerStepId are required.");
    }
    const ownerPgid = options.ownerPgid ?? null;
    const pidStartToken = options.pidStartToken?.trim() || null;

    this.extendActiveLeasesIfSlept();

    return this.database.transaction(() => {
      const now = this.now();
      const grants: HostResourceGrant[] = [];

      for (const target of ordered) {
        const prior = this.readRow(target.resource, target.slot);
        if (prior && prior.state === "active") {
          const stillUnexpired = prior.lease_expires_at > now;
          if (stillUnexpired) {
            throw new HostResourceLeaseError(
              "resource_busy",
              `Host resource ${target.resource}/${target.slot} is held by ${prior.owner_step_id} until ${prior.lease_expires_at}.`,
            );
          }
          // Lease expired: verify any recorded process group is actually gone before reuse.
          if (prior.owner_pgid !== null && this.processInspector.isProcessGroupAlive(prior.owner_pgid, prior.pid_start_token)) {
            const terminated = this.processInspector.terminateProcessGroup(prior.owner_pgid, prior.pid_start_token);
            if (!terminated || this.processInspector.isProcessGroupAlive(prior.owner_pgid, prior.pid_start_token)) {
              throw new HostResourceLeaseError(
                "process_still_alive",
                `Expired host resource ${target.resource}/${target.slot} still has live process group ${prior.owner_pgid}.`,
              );
            }
          }
        }

        const generation = (prior?.generation ?? 0) + 1;
        const token = randomUUID();
        const expiresAt = now + ttlMs;
        this.database.query(`
          INSERT INTO host_resource_leases (
            resource, slot, owner_run_id, owner_step_id, generation, token_hash,
            owner_pgid, pid_start_token, boot_id, state, acquired_at, lease_expires_at,
            released_at, updated_at
          ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 'active', ?10, ?11, NULL, ?10)
          ON CONFLICT(resource, slot) DO UPDATE SET
            owner_run_id = excluded.owner_run_id,
            owner_step_id = excluded.owner_step_id,
            generation = excluded.generation,
            token_hash = excluded.token_hash,
            owner_pgid = excluded.owner_pgid,
            pid_start_token = excluded.pid_start_token,
            boot_id = excluded.boot_id,
            state = 'active',
            acquired_at = excluded.acquired_at,
            lease_expires_at = excluded.lease_expires_at,
            released_at = NULL,
            updated_at = excluded.updated_at
        `).run(
          target.resource,
          target.slot,
          ownerRunId,
          ownerStepId,
          generation,
          hashToken(token),
          ownerPgid,
          pidStartToken,
          this.bootId,
          now,
          expiresAt,
        );

        grants.push({
          resource: target.resource,
          slot: target.slot,
          ownerRunId,
          ownerStepId,
          generation,
          token,
          bootId: this.bootId,
          expiresAt,
        });
      }

      return grants;
    })();
  }

  /** Asserts the caller still holds a live, matching fenced grant before performing a side effect. */
  authorize(grant: Pick<HostResourceGrant, "resource" | "slot" | "generation" | "token">): void {
    const now = this.now();
    const row = this.readRow(grant.resource, grant.slot);
    this.verifyGrantMatchesRow(row, grant, now);
  }

  /** Records the detached child process group + start token on an already-held grant. */
  attachProcess(
    grant: Pick<HostResourceGrant, "resource" | "slot" | "generation" | "token">,
    processInfo: { ownerPgid: number | null; pidStartToken?: string | null },
  ): void {
    this.database.transaction(() => {
      const now = this.now();
      const row = this.readRow(grant.resource, grant.slot);
      this.verifyGrantMatchesRow(row, grant, now);
      this.database.query(`
        UPDATE host_resource_leases
        SET owner_pgid = ?1, pid_start_token = ?2, updated_at = ?3
        WHERE resource = ?4 AND slot = ?5 AND generation = ?6 AND token_hash = ?7 AND state = 'active'
      `).run(
        processInfo.ownerPgid,
        processInfo.pidStartToken?.trim() || null,
        now,
        grant.resource,
        grant.slot,
        grant.generation,
        hashToken(grant.token),
      );
    })();
  }

  renew(grant: HostResourceGrant, ttlMs = DEFAULT_TTL_MS): HostResourceGrant {
    this.validateTtl(ttlMs);
    return this.database.transaction(() => {
      const now = this.now();
      const row = this.readRow(grant.resource, grant.slot);
      this.verifyGrantMatchesRow(row, grant, now);
      const expiresAt = now + ttlMs;
      this.database.query(`
        UPDATE host_resource_leases
        SET lease_expires_at = ?1, updated_at = ?2
        WHERE resource = ?3 AND slot = ?4 AND generation = ?5 AND token_hash = ?6 AND state = 'active'
      `).run(expiresAt, now, grant.resource, grant.slot, grant.generation, hashToken(grant.token));
      return { ...grant, expiresAt };
    })();
  }

  /**
   * Fenced release: only releases the slot if `generation` and `token_hash`
   * still match. A stale waking worker calling `finally { release(oldGrant) }`
   * returns `false` and never disturbs a newer holder's lease.
   */
  release(grant: Pick<HostResourceGrant, "resource" | "slot" | "generation" | "token">): boolean {
    const now = this.now();
    const result = this.database.query(`
      UPDATE host_resource_leases
      SET state = 'released', released_at = ?1, updated_at = ?1
      WHERE resource = ?2 AND slot = ?3 AND generation = ?4 AND token_hash = ?5 AND state = 'active'
    `).run(now, grant.resource, grant.slot, grant.generation, hashToken(grant.token)) as { changes?: number } | undefined;
    return (result?.changes ?? 0) > 0;
  }

  releaseMany(grants: readonly Pick<HostResourceGrant, "resource" | "slot" | "generation" | "token">[]): number {
    return this.database.transaction(() => {
      let released = 0;
      for (const grant of [...grants].reverse()) {
        if (this.release(grant)) released += 1;
      }
      return released;
    })();
  }

  /**
   * Sweeps expired leases after applying sleep-gap adjustment. Only marks a
   * slot released once any recorded process group is confirmed dead/terminated.
   */
  reclaimExpired(): ReclaimExpiredResult {
    const extendedForSleepMs = this.extendActiveLeasesIfSlept();
    const reclaimed: HostResourceSlotRef[] = [];
    const blockedByLiveProcess: Array<HostResourceSlotRef & { ownerPgid: number }> = [];

    this.database.transaction(() => {
      const now = this.now();
      const expired = this.database.query<LeaseRow>(
        "SELECT * FROM host_resource_leases WHERE state = 'active' AND lease_expires_at <= ?1",
      ).all(now);

      for (const row of expired) {
        if (row.owner_pgid !== null && this.processInspector.isProcessGroupAlive(row.owner_pgid, row.pid_start_token)) {
          const terminated = this.processInspector.terminateProcessGroup(row.owner_pgid, row.pid_start_token);
          if (!terminated || this.processInspector.isProcessGroupAlive(row.owner_pgid, row.pid_start_token)) {
            blockedByLiveProcess.push({ resource: row.resource, slot: row.slot, ownerPgid: row.owner_pgid });
            continue;
          }
        }
        this.database.query(`
          UPDATE host_resource_leases
          SET state = 'released', released_at = ?1, updated_at = ?1
          WHERE resource = ?2 AND slot = ?3 AND generation = ?4 AND state = 'active'
        `).run(now, row.resource, row.slot, row.generation);
        reclaimed.push({ resource: row.resource, slot: row.slot });
      }
    })();

    return { reclaimed, blockedByLiveProcess, extendedForSleepMs };
  }

  listActive(filter: { resource?: string; ownerRunId?: string } = {}): HostResourceObservation[] {
    const now = this.now();
    const clauses = ["state = 'active'", "lease_expires_at > ?1"];
    const values: unknown[] = [now];
    if (filter.resource !== undefined) {
      values.push(filter.resource);
      clauses.push(`resource = ?${values.length}`);
    }
    if (filter.ownerRunId !== undefined) {
      values.push(filter.ownerRunId);
      clauses.push(`owner_run_id = ?${values.length}`);
    }
    const rows = this.database.query<LeaseRow>(
      `SELECT * FROM host_resource_leases WHERE ${clauses.join(" AND ")} ORDER BY resource ASC, slot ASC`,
    ).all(...values);
    return rows.map((row) => ({
      resource: row.resource,
      slot: row.slot,
      ownerRunId: row.owner_run_id,
      ownerStepId: row.owner_step_id,
      generation: row.generation,
      ownerPgid: row.owner_pgid,
      pidStartToken: row.pid_start_token,
      bootId: row.boot_id,
      state: "active",
      acquiredAt: row.acquired_at,
      expiresAt: row.lease_expires_at,
      releasedAt: row.released_at,
      updatedAt: row.updated_at,
    }));
  }
}
