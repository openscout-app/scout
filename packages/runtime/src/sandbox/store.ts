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
      | "lease_already_exists",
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
  resource_id: string | null;
  network_id: string | null;
  sidecar_resource_id: string | null;
  invocation_id: string | null;
  flight_id: string | null;
  session_id: string | null;
  state: string;
  generation: number;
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

function rowToLease(row: SandboxLeaseRow): SandboxLease {
  return {
    leaseId: row.lease_id,
    provider: row.provider as SandboxProviderId,
    profile: row.profile,
    ownerNodeId: row.owner_node_id,
    ...(row.resource_id ? { resourceId: row.resource_id } : {}),
    ...(row.network_id ? { networkId: row.network_id } : {}),
    ...(row.sidecar_resource_id ? { sidecarResourceId: row.sidecar_resource_id } : {}),
    ...(row.invocation_id ? { invocationId: row.invocation_id } : {}),
    ...(row.flight_id ? { flightId: row.flight_id } : {}),
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    state: row.state as SandboxLeaseState,
    generation: row.generation,
    createdAt: row.created_at,
    lastHeartbeatAt: row.last_heartbeat_at,
    idleTtlMs: row.idle_ttl_ms,
    maxLifetimeMs: row.max_lifetime_ms,
    expiresAt: row.expires_at,
    declared: JSON.parse(row.declared_json) as SandboxCapabilities,
    ...(row.image_json ? { image: JSON.parse(row.image_json) as { ref: string; digest: string } } : {}),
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
        resource_id TEXT,
        network_id TEXT,
        sidecar_resource_id TEXT,
        invocation_id TEXT,
        flight_id TEXT,
        session_id TEXT,
        state TEXT NOT NULL,
        generation INTEGER NOT NULL DEFAULT 1,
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
  }

  create(lease: SandboxLease): SandboxLease {
    const existing = this.get(lease.leaseId);
    if (existing) {
      throw new SandboxLeaseError("lease_already_exists", `Sandbox lease ${lease.leaseId} already exists.`);
    }
    this.db.query(`
      INSERT INTO sandbox_leases (
        lease_id, provider, profile, owner_node_id,
        resource_id, network_id, sidecar_resource_id,
        invocation_id, flight_id, session_id,
        state, generation, created_at, last_heartbeat_at,
        idle_ttl_ms, max_lifetime_ms, expires_at,
        declared_json, image_json, workspace_json, error
      ) VALUES (
        $leaseId, $provider, $profile, $ownerNodeId,
        $resourceId, $networkId, $sidecarResourceId,
        $invocationId, $flightId, $sessionId,
        $state, $generation, $createdAt, $lastHeartbeatAt,
        $idleTtlMs, $maxLifetimeMs, $expiresAt,
        $declaredJson, $imageJson, $workspaceJson, $error
      )
    `).run({
      $leaseId: lease.leaseId,
      $provider: lease.provider,
      $profile: lease.profile,
      $ownerNodeId: lease.ownerNodeId,
      $resourceId: lease.resourceId ?? null,
      $networkId: lease.networkId ?? null,
      $sidecarResourceId: lease.sidecarResourceId ?? null,
      $invocationId: lease.invocationId ?? null,
      $flightId: lease.flightId ?? null,
      $sessionId: lease.sessionId ?? null,
      $state: lease.state,
      $generation: lease.generation,
      $createdAt: lease.createdAt,
      $lastHeartbeatAt: lease.lastHeartbeatAt,
      $idleTtlMs: lease.idleTtlMs,
      $maxLifetimeMs: lease.maxLifetimeMs,
      $expiresAt: lease.expiresAt,
      $declaredJson: JSON.stringify(lease.declared),
      $imageJson: lease.image ? JSON.stringify(lease.image) : null,
      $workspaceJson: JSON.stringify(lease.workspace),
      $error: lease.error ?? null,
    });
    return lease;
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

  /**
   * Atomically update a lease only when `expectedGeneration` matches the stored
   * `generation`. Optionally bumps `generation` for fencing-sensitive transitions.
   */
  transition(
    leaseId: string,
    expectedGeneration: number,
    patch: {
      state?: SandboxLeaseState;
      bumpGeneration?: boolean;
      resourceId?: string;
      networkId?: string;
      sidecarResourceId?: string;
      invocationId?: string;
      flightId?: string;
      sessionId?: string;
      lastHeartbeatAt?: number;
      expiresAt?: number;
      image?: { ref: string; digest: string };
      workspace?: SandboxLease["workspace"];
      error?: string | null;
    },
  ): SandboxLease {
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

    const nextGeneration = patch.bumpGeneration ? current.generation + 1 : current.generation;
    const next: SandboxLease = {
      ...current,
      generation: nextGeneration,
      state: patch.state ?? current.state,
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
        resource_id = $resourceId,
        network_id = $networkId,
        sidecar_resource_id = $sidecarResourceId,
        invocation_id = $invocationId,
        flight_id = $flightId,
        session_id = $sessionId,
        state = $state,
        generation = $generation,
        last_heartbeat_at = $lastHeartbeatAt,
        expires_at = $expiresAt,
        image_json = $imageJson,
        workspace_json = $workspaceJson,
        error = $error
      WHERE lease_id = $leaseId AND generation = $expectedGeneration
    `).run({
      $leaseId: leaseId,
      $expectedGeneration: expectedGeneration,
      $resourceId: next.resourceId ?? null,
      $networkId: next.networkId ?? null,
      $sidecarResourceId: next.sidecarResourceId ?? null,
      $invocationId: next.invocationId ?? null,
      $flightId: next.flightId ?? null,
      $sessionId: next.sessionId ?? null,
      $state: next.state,
      $generation: next.generation,
      $lastHeartbeatAt: next.lastHeartbeatAt,
      $expiresAt: next.expiresAt,
      $imageJson: next.image ? JSON.stringify(next.image) : null,
      $workspaceJson: JSON.stringify(next.workspace),
      $error: next.error ?? null,
    });

    if (((result as { changes?: number } | null)?.changes ?? 0) === 0) {
      throw new SandboxLeaseError(
        "lease_generation_conflict",
        `Sandbox lease ${leaseId} was modified concurrently.`,
      );
    }
    return next;
  }

  heartbeat(leaseId: string, expectedGeneration: number, now = Date.now()): SandboxLease {
    const current = this.get(leaseId);
    if (!current) {
      throw new SandboxLeaseError("lease_not_found", `Sandbox lease ${leaseId} not found.`);
    }
    const maxExpiresAt = current.createdAt + current.maxLifetimeMs;
    const extended = Math.min(maxExpiresAt, now + current.idleTtlMs);
    return this.transition(leaseId, expectedGeneration, {
      lastHeartbeatAt: now,
      expiresAt: Math.max(current.expiresAt, extended),
    });
  }

  close(): void {
    if (this.ownsDb) {
      this.db.close();
    }
  }
}
