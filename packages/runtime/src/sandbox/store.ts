/**
 * SQLite store for runtime-owned sandbox leases (`sandbox_leases`).
 *
 * Every mutation on an existing lease checks its monotonic `generation`
 * fencing token so a restarted or stale holder cannot double-capture or
 * destroy a lease owned by a newer generation.
 */

import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type {
  SandboxCapabilities,
  SandboxLease,
  SandboxLeaseState,
  SandboxProviderId,
} from "@openscout/protocol";

export class SandboxLeaseError extends Error {
  constructor(
    readonly code:
      | "lease_not_found"
      | "lease_generation_conflict"
      | "lease_revision_conflict"
      | "lease_already_exists"
      | "lease_not_heartbeatable",
    message: string,
  ) {
    super(message);
    this.name = "SandboxLeaseError";
  }
}

type SandboxLeaseRow = {
  lease_id: string;
  provider: string;
  profile: string;
  owner_node_id: string;
  context: string | null;
  resource_id: string | null;
  network_id: string | null;
  sidecar_resource_id: string | null;
  invocation_id: string | null;
  flight_id: string | null;
  session_id: string | null;
  state: string;
  generation: number;
  revision: number;
  created_at: number;
  last_heartbeat_at: number;
  idle_ttl_ms: number;
  max_lifetime_ms: number;
  expires_at: number;
  declared_json: string;
  image_json: string | null;
  workspace_json: string;
  error: string | null;
};

const ACTIVE_STATES: readonly SandboxLeaseState[] = [
  "requested",
  "provisioning",
  "ready",
  "running",
  "capturing",
];

const HEARTBEATABLE_STATES: readonly SandboxLeaseState[] = [
  "requested",
  "provisioning",
  "ready",
  "running",
];

function rowToLease(row: SandboxLeaseRow): SandboxLease {
  return {
    leaseId: row.lease_id,
    provider: row.provider as SandboxProviderId,
    profile: row.profile,
    ownerNodeId: row.owner_node_id,
    ...(row.context ? { context: row.context } : {}),
    ...(row.resource_id ? { resourceId: row.resource_id } : {}),
    ...(row.network_id ? { networkId: row.network_id } : {}),
    ...(row.sidecar_resource_id ? { sidecarResourceId: row.sidecar_resource_id } : {}),
    ...(row.invocation_id ? { invocationId: row.invocation_id } : {}),
    ...(row.flight_id ? { flightId: row.flight_id } : {}),
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    state: row.state as SandboxLeaseState,
    generation: row.generation,
    revision: row.revision ?? 1,
    createdAt: row.created_at,
    lastHeartbeatAt: row.last_heartbeat_at,
    idleTtlMs: row.idle_ttl_ms,
    maxLifetimeMs: row.max_lifetime_ms,
    expiresAt: row.expires_at,
    declared: JSON.parse(row.declared_json) as SandboxCapabilities,
    ...(row.image_json ? { image: JSON.parse(row.image_json) as { ref: string; digest?: string } } : {}),
    workspace: JSON.parse(row.workspace_json) as SandboxLease["workspace"],
    ...(row.error ? { error: row.error } : {}),
  };
}

export class SandboxLeaseStore {
  private readonly db: Database;
  private readonly ownsDb: boolean;

  constructor(pathOrDb: string | Database) {
    if (typeof pathOrDb === "string") {
      if (pathOrDb !== ":memory:") {
        mkdirSync(dirname(pathOrDb), { recursive: true });
      }
      this.db = new Database(pathOrDb);
      if (pathOrDb !== ":memory:") {
        this.db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
      }
      this.ownsDb = true;
    } else {
      this.db = pathOrDb;
      this.ownsDb = false;
    }
    this.init();
  }

  private init(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sandbox_leases (
        lease_id TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        profile TEXT NOT NULL,
        owner_node_id TEXT NOT NULL,
        context TEXT,
        resource_id TEXT,
        network_id TEXT,
        sidecar_resource_id TEXT,
        invocation_id TEXT,
        flight_id TEXT,
        session_id TEXT,
        state TEXT NOT NULL,
        generation INTEGER NOT NULL DEFAULT 1,
        revision INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        last_heartbeat_at INTEGER NOT NULL,
        idle_ttl_ms INTEGER NOT NULL,
        max_lifetime_ms INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        declared_json TEXT NOT NULL,
        image_json TEXT,
        workspace_json TEXT NOT NULL,
        error TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_sandbox_leases_owner_state
        ON sandbox_leases (owner_node_id, state);
      CREATE INDEX IF NOT EXISTS idx_sandbox_leases_expires
        ON sandbox_leases (expires_at);
    `);

    const cols = this.db.query("PRAGMA table_info(sandbox_leases)").all() as Array<{ name: string }>;
    const colNames = new Set(cols.map((c) => c.name));
    if (!colNames.has("context")) {
      this.db.exec("ALTER TABLE sandbox_leases ADD COLUMN context TEXT;");
    }
    if (!colNames.has("revision")) {
      this.db.exec("ALTER TABLE sandbox_leases ADD COLUMN revision INTEGER NOT NULL DEFAULT 1;");
    }
  }

  create(lease: SandboxLease): SandboxLease {
    const normalized: SandboxLease = {
      ...lease,
      revision: lease.revision ?? 1,
    };
    try {
      this.db.query(`
        INSERT INTO sandbox_leases (
          lease_id, provider, profile, owner_node_id, context,
          resource_id, network_id, sidecar_resource_id,
          invocation_id, flight_id, session_id,
          state, generation, revision, created_at, last_heartbeat_at,
          idle_ttl_ms, max_lifetime_ms, expires_at,
          declared_json, image_json, workspace_json, error
        ) VALUES (
          $leaseId, $provider, $profile, $ownerNodeId, $context,
          $resourceId, $networkId, $sidecarResourceId,
          $invocationId, $flightId, $sessionId,
          $state, $generation, $revision, $createdAt, $lastHeartbeatAt,
          $idleTtlMs, $maxLifetimeMs, $expiresAt,
          $declaredJson, $imageJson, $workspaceJson, $error
        )
      `).run({
        $leaseId: normalized.leaseId,
        $provider: normalized.provider,
        $profile: normalized.profile,
        $ownerNodeId: normalized.ownerNodeId,
        $context: normalized.context ?? null,
        $resourceId: normalized.resourceId ?? null,
        $networkId: normalized.networkId ?? null,
        $sidecarResourceId: normalized.sidecarResourceId ?? null,
        $invocationId: normalized.invocationId ?? null,
        $flightId: normalized.flightId ?? null,
        $sessionId: normalized.sessionId ?? null,
        $state: normalized.state,
        $generation: normalized.generation,
        $revision: normalized.revision ?? 1,
        $createdAt: normalized.createdAt,
        $lastHeartbeatAt: normalized.lastHeartbeatAt,
        $idleTtlMs: normalized.idleTtlMs,
        $maxLifetimeMs: normalized.maxLifetimeMs,
        $expiresAt: normalized.expiresAt,
        $declaredJson: JSON.stringify(normalized.declared),
        $imageJson: normalized.image ? JSON.stringify(normalized.image) : null,
        $workspaceJson: JSON.stringify(normalized.workspace),
        $error: normalized.error ?? null,
      });
      return normalized;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (msg.includes("UNIQUE constraint failed") || msg.includes("PRIMARY KEY")) {
        throw new SandboxLeaseError("lease_already_exists", `Sandbox lease ${lease.leaseId} already exists.`);
      }
      throw error;
    }
  }

  get(leaseId: string): SandboxLease | null {
    const row = this.db
      .query("SELECT * FROM sandbox_leases WHERE lease_id = $leaseId")
      .get({ $leaseId: leaseId }) as SandboxLeaseRow | null;
    return row ? rowToLease(row) : null;
  }

  list(filter: { ownerNodeId?: string; states?: readonly SandboxLeaseState[] } = {}): SandboxLease[] {
    const clauses: string[] = [];
    const params: Record<string, string> = {};
    if (filter.ownerNodeId) {
      clauses.push("owner_node_id = $ownerNodeId");
      params.$ownerNodeId = filter.ownerNodeId;
    }
    if (filter.states && filter.states.length > 0) {
      const placeholders = filter.states.map((_, index) => `$state${index}`);
      filter.states.forEach((state, index) => {
        params[`$state${index}`] = state;
      });
      clauses.push(`state IN (${placeholders.join(", ")})`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = this.db
      .query(`SELECT * FROM sandbox_leases ${where} ORDER BY created_at DESC`)
      .all(params) as SandboxLeaseRow[];
    return rows.map(rowToLease);
  }

  listActive(ownerNodeId?: string): SandboxLease[] {
    return this.list({ ownerNodeId, states: ACTIVE_STATES });
  }

  listExpired(now: number, ownerNodeId?: string): SandboxLease[] {
    return this.listActive(ownerNodeId).filter(
      (lease) => now >= lease.expiresAt || now >= lease.lastHeartbeatAt + lease.idleTtlMs,
    );
  }

  private withImmediateTransaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure when transaction already aborted.
      }
      throw error;
    }
  }

  /**
   * Atomically update a lease only when `expectedGeneration` (and optional
   * `expectedRevision`) matches the stored row. Every write increments `revision`
   * inside an IMMEDIATE transaction so same-generation concurrent writes cannot
   * silently overwrite each other.
   */
  transition(
    leaseId: string,
    expectedGeneration: number,
    patch: {
      state?: SandboxLeaseState;
      bumpGeneration?: boolean;
      expectedRevision?: number;
      context?: string;
      resourceId?: string;
      networkId?: string;
      sidecarResourceId?: string;
      invocationId?: string;
      flightId?: string;
      sessionId?: string;
      lastHeartbeatAt?: number;
      expiresAt?: number;
      image?: { ref: string; digest?: string };
      workspace?: SandboxLease["workspace"];
      error?: string | null;
    },
  ): SandboxLease {
    return this.withImmediateTransaction(() => {
      const current = this.get(leaseId);
      if (!current) {
        throw new SandboxLeaseError("lease_not_found", `Sandbox lease ${leaseId} not found.`);
      }
      if (current.generation !== expectedGeneration) {
        throw new SandboxLeaseError(
          "lease_generation_conflict",
          `Sandbox lease ${leaseId} generation mismatch: expected ${expectedGeneration}, stored ${current.generation}.`,
        );
      }
      const currentRevision = current.revision ?? 1;
      if (patch.expectedRevision !== undefined && currentRevision !== patch.expectedRevision) {
        throw new SandboxLeaseError(
          "lease_revision_conflict",
          `Sandbox lease ${leaseId} revision mismatch: expected ${patch.expectedRevision}, stored ${currentRevision}.`,
        );
      }

      const nextGeneration = patch.bumpGeneration ? current.generation + 1 : current.generation;
      const nextRevision = currentRevision + 1;
      const next: SandboxLease = {
        ...current,
        generation: nextGeneration,
        revision: nextRevision,
        state: patch.state ?? current.state,
        ...(patch.context !== undefined ? { context: patch.context } : {}),
        ...(patch.resourceId !== undefined ? { resourceId: patch.resourceId } : {}),
        ...(patch.networkId !== undefined ? { networkId: patch.networkId } : {}),
        ...(patch.sidecarResourceId !== undefined ? { sidecarResourceId: patch.sidecarResourceId } : {}),
        ...(patch.invocationId !== undefined ? { invocationId: patch.invocationId } : {}),
        ...(patch.flightId !== undefined ? { flightId: patch.flightId } : {}),
        ...(patch.sessionId !== undefined ? { sessionId: patch.sessionId } : {}),
        lastHeartbeatAt: patch.lastHeartbeatAt ?? current.lastHeartbeatAt,
        expiresAt: patch.expiresAt ?? current.expiresAt,
        ...(patch.image !== undefined ? { image: patch.image } : {}),
        workspace: patch.workspace ?? current.workspace,
        ...(patch.error === null ? { error: undefined } : patch.error !== undefined ? { error: patch.error } : {}),
      };

      const result = this.db.query(`
        UPDATE sandbox_leases SET
          context = $context,
          resource_id = $resourceId,
          network_id = $networkId,
          sidecar_resource_id = $sidecarResourceId,
          invocation_id = $invocationId,
          flight_id = $flightId,
          session_id = $sessionId,
          state = $state,
          generation = $generation,
          revision = $revision,
          last_heartbeat_at = $lastHeartbeatAt,
          expires_at = $expiresAt,
          image_json = $imageJson,
          workspace_json = $workspaceJson,
          error = $error
        WHERE lease_id = $leaseId AND generation = $expectedGeneration AND revision = $expectedRevision
      `).run({
        $leaseId: leaseId,
        $expectedGeneration: expectedGeneration,
        $expectedRevision: currentRevision,
        $context: next.context ?? null,
        $resourceId: next.resourceId ?? null,
        $networkId: next.networkId ?? null,
        $sidecarResourceId: next.sidecarResourceId ?? null,
        $invocationId: next.invocationId ?? null,
        $flightId: next.flightId ?? null,
        $sessionId: next.sessionId ?? null,
        $state: next.state,
        $generation: next.generation,
        $revision: nextRevision,
        $lastHeartbeatAt: next.lastHeartbeatAt,
        $expiresAt: next.expiresAt,
        $imageJson: next.image ? JSON.stringify(next.image) : null,
        $workspaceJson: JSON.stringify(next.workspace),
        $error: next.error ?? null,
      });

      if (((result as { changes?: number } | null)?.changes ?? 0) === 0) {
        throw new SandboxLeaseError(
          "lease_revision_conflict",
          `Sandbox lease ${leaseId} was modified concurrently.`,
        );
      }
      return next;
    });
  }

  /**
   * Column-specific atomic heartbeat update. Never overwrites resource/state/workspace
   * columns and refuses heartbeats once a lease is reclaiming, capturing, or terminal.
   */
  heartbeat(leaseId: string, expectedGeneration: number, now = Date.now()): SandboxLease {
    return this.withImmediateTransaction(() => {
      const current = this.get(leaseId);
      if (!current) {
        throw new SandboxLeaseError("lease_not_found", `Sandbox lease ${leaseId} not found.`);
      }
      if (current.generation !== expectedGeneration) {
        throw new SandboxLeaseError(
          "lease_generation_conflict",
          `Sandbox lease ${leaseId} generation mismatch: expected ${expectedGeneration}, stored ${current.generation}.`,
        );
      }
      if (!HEARTBEATABLE_STATES.includes(current.state)) {
        throw new SandboxLeaseError(
          "lease_not_heartbeatable",
          `Sandbox lease ${leaseId} cannot heartbeat in state '${current.state}'.`,
        );
      }
      const maxExpiresAt = current.createdAt + current.maxLifetimeMs;
      const extended = Math.min(maxExpiresAt, now + current.idleTtlMs);
      const nextExpiresAt = Math.max(current.expiresAt, extended);
      const nextLastHeartbeatAt = Math.max(current.lastHeartbeatAt, now);
      const currentRevision = current.revision ?? 1;
      const result = this.db.query(`
        UPDATE sandbox_leases SET
          last_heartbeat_at = $lastHeartbeatAt,
          expires_at = $expiresAt,
          revision = revision + 1
        WHERE lease_id = $leaseId
          AND generation = $expectedGeneration
          AND revision = $expectedRevision
          AND state IN ('requested', 'provisioning', 'ready', 'running')
      `).run({
        $leaseId: leaseId,
        $expectedGeneration: expectedGeneration,
        $expectedRevision: currentRevision,
        $lastHeartbeatAt: nextLastHeartbeatAt,
        $expiresAt: nextExpiresAt,
      });
      if (((result as { changes?: number } | null)?.changes ?? 0) === 0) {
        throw new SandboxLeaseError(
          "lease_revision_conflict",
          `Sandbox lease ${leaseId} was modified concurrently during heartbeat.`,
        );
      }
      return {
        ...current,
        revision: currentRevision + 1,
        lastHeartbeatAt: nextLastHeartbeatAt,
        expiresAt: nextExpiresAt,
      };
    });
  }

  /**
   * Atomically claim a reclaimable lease in the database BEFORE any provider
   * stop/destroy side effects. Re-checks live expiry, state, provider, resourceId,
   * and generation inside an IMMEDIATE transaction, transitions to `reclaiming`,
   * and bumps `generation` so concurrent heartbeats or stale holders fail closed.
   */
  claimForReclaim(input: {
    leaseId: string;
    expectedGeneration: number;
    provider: SandboxProviderId;
    resourceId?: string;
    context?: string;
    now: number;
  }): SandboxLease | null {
    return this.withImmediateTransaction(() => {
      const current = this.get(input.leaseId);
      if (!current) return null;
      if (current.provider !== input.provider) return null;
      if (current.generation !== input.expectedGeneration) return null;
      if (input.resourceId && current.resourceId && current.resourceId !== input.resourceId) {
        return null;
      }
      if (input.context && current.context && current.context !== input.context) {
        return null;
      }
      if (current.state === "orphaned_with_changes") {
        return null;
      }
      const reclaimStaleGraceMs = 60_000;
      const wasDestroying = current.state === "destroying";
      if (current.state === "reclaiming" || wasDestroying) {
        // Only recover a stale cleanup/destroy claim left behind by a crashed daemon/executor.
        if (input.now < current.lastHeartbeatAt + reclaimStaleGraceMs) {
          return null;
        }
      } else {
        const isExpired =
          input.now >= current.expiresAt
          || input.now >= current.lastHeartbeatAt + current.idleTtlMs;
        const isTerminal =
          current.state === "released"
          || current.state === "failed"
          || current.state === "lost";
        if (!isExpired && !isTerminal) {
          return null;
        }
      }
      const nextState: SandboxLeaseState = wasDestroying ? "destroying" : "reclaiming";
      const nextContext = current.context ?? input.context;
      const currentRevision = current.revision ?? 1;
      const nextGeneration = current.generation + 1;
      const nextRevision = currentRevision + 1;
      const result = this.db.query(`
        UPDATE sandbox_leases SET
          state = $nextState,
          context = $nextContext,
          generation = $nextGeneration,
          revision = $nextRevision,
          last_heartbeat_at = $claimedAt
        WHERE lease_id = $leaseId
          AND generation = $expectedGeneration
          AND revision = $expectedRevision
      `).run({
        $leaseId: input.leaseId,
        $nextState: nextState,
        $nextContext: nextContext ?? null,
        $nextGeneration: nextGeneration,
        $nextRevision: nextRevision,
        $claimedAt: input.now,
        $expectedGeneration: input.expectedGeneration,
        $expectedRevision: currentRevision,
      });
      if (((result as { changes?: number } | null)?.changes ?? 0) === 0) {
        return null;
      }
      return {
        ...current,
        ...(nextContext ? { context: nextContext } : {}),
        state: nextState,
        generation: nextGeneration,
        revision: nextRevision,
        lastHeartbeatAt: input.now,
      };
    });
  }

  /**
   * Renew an active `reclaiming` or `destroying` claim's timestamp so a slow,
   * still-live cleanup owner is not mistaken for a crashed daemon by a concurrent reclaimer.
   */
  renewReclaimClaim(leaseId: string, expectedGeneration: number, now = Date.now()): boolean {
    return this.withImmediateTransaction(() => {
      const result = this.db.query(`
        UPDATE sandbox_leases SET
          last_heartbeat_at = $now,
          revision = revision + 1
        WHERE lease_id = $leaseId
          AND generation = $expectedGeneration
          AND state IN ('reclaiming', 'destroying')
      `).run({
        $leaseId: leaseId,
        $expectedGeneration: expectedGeneration,
        $now: now,
      });
      return ((result as { changes?: number } | null)?.changes ?? 0) > 0;
    });
  }

  close(): void {
    if (this.ownsDb) {
      this.db.close();
    }
  }
}
