import { randomUUID } from "node:crypto";
import {
  evaluateShareAccess,
  hasEnforcedShareSandbox,
  isShareCapability,
  isShareResourceKind,
  type ShareAccessReadiness,
  type ShareCapability,
  type ShareCreateInput,
  type ShareEvaluationDecision,
  type ShareRecord,
  type ShareSandboxRequirement,
  type ShareSponsorConfig,
  type ShareTargetResource,
  type ShareUpdateInput,
} from "@openscout/protocol";
import type { ControlPlaneSqliteTransactionalDatabase } from "../sqlite-adapter.js";
import type { MeshAccessStore } from "../mesh-access-store.js";

const SHARE_STORE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS shares (
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL UNIQUE,
  revision INTEGER NOT NULL DEFAULT 1,
  auth_generation INTEGER NOT NULL,
  host_node_id TEXT NOT NULL,
  network_id TEXT NOT NULL,
  resource_kind TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  subject_principal TEXT NOT NULL,
  access_grant_ref TEXT NOT NULL,
  board_channel TEXT,
  capabilities_json TEXT NOT NULL,
  unsandboxed INTEGER NOT NULL DEFAULT 0,
  sandbox_require_json TEXT,
  sponsor_json TEXT,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER,
  revoked_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_shares_subject ON shares (subject_principal, network_id);
CREATE INDEX IF NOT EXISTS idx_shares_resource ON shares (resource_kind, resource_id);

CREATE TABLE IF NOT EXISTS share_auth_generations (
  scope_key TEXT PRIMARY KEY,
  generation INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS share_local_denials (
  network_id TEXT NOT NULL,
  grant_ref TEXT NOT NULL,
  reason TEXT NOT NULL,
  denied_at INTEGER NOT NULL,
  PRIMARY KEY (network_id, grant_ref)
);
`;

type ShareRow = {
  id: string;
  request_id: string;
  revision: number;
  auth_generation: number;
  host_node_id: string;
  network_id: string;
  resource_kind: string;
  resource_id: string;
  subject_principal: string;
  access_grant_ref: string;
  board_channel: string | null;
  capabilities_json: string;
  unsandboxed: number;
  sandbox_require_json: string | null;
  sponsor_json: string | null;
  issued_at: number;
  expires_at: number | null;
  revoked_at: number | null;
};

export interface ShareAuthChangeEvent {
  generation: number;
  reason: "created" | "updated" | "revoked" | "local_grant_denied" | "mesh_access_changed";
  shareId?: string;
  grantRef?: string;
}

export class ShareCustodyError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ShareCustodyError";
  }
}

export interface ShareCustodyServiceOptions {
  hostNodeId: string;
  database: ControlPlaneSqliteTransactionalDatabase;
  meshAccessStore?: Pick<MeshAccessStore, "bindGrantToShare" | "unbindGrantFromShare" | "onGenerationChange" | "grantRefusal">;
  /** Reports whether protected ingress (OPENSCOUT_LOCAL_ADMIN_KEY_FILE) is active. */
  isProtectedIngressEnforced?: () => boolean;
  now?: () => number;
}

function rowToShare(row: ShareRow): ShareRecord {
  return {
    id: row.id,
    requestId: row.request_id,
    revision: row.revision,
    authGeneration: row.auth_generation,
    hostNodeId: row.host_node_id,
    networkId: row.network_id,
    resource: {
      kind: row.resource_kind as ShareRecord["resource"]["kind"],
      id: row.resource_id,
    },
    subjectPrincipalId: row.subject_principal,
    accessGrantRef: row.access_grant_ref,
    ...(row.board_channel ? { boardChannel: row.board_channel } : {}),
    can: JSON.parse(row.capabilities_json) as ShareCapability[],
    unsandboxed: row.unsandboxed !== 0,
    ...(row.sandbox_require_json ? { sandboxRequire: JSON.parse(row.sandbox_require_json) as ShareSandboxRequirement } : {}),
    sponsor: row.sponsor_json ? (JSON.parse(row.sponsor_json) as ShareSponsorConfig) : null,
    issuedAt: row.issued_at,
    ...(row.expires_at !== null ? { expiresAt: row.expires_at } : {}),
    ...(row.revoked_at !== null ? { revokedAt: row.revoked_at } : {}),
  };
}

function normalizeCapabilities(raw: readonly unknown[]): ShareCapability[] {
  const unique: ShareCapability[] = [];
  for (const item of raw) {
    if (!isShareCapability(item)) {
      throw new ShareCustodyError(400, "invalid_capability", `Unknown Share capability: ${String(item)}`);
    }
    if (!unique.includes(item)) unique.push(item);
  }
  if (unique.length === 0) {
    throw new ShareCustodyError(400, "empty_capabilities", "A Share must grant at least one capability.");
  }
  return unique;
}

/**
 * Host-local Share custody store and serialized `authGeneration` authority.
 *
 * Guarantees:
 * - Protected ingress readiness gate before external Share issuance.
 * - Share-bound grants registered with `MeshAccessStore` so legacy unscoped
 *   `message`/`request` RPC refuses them.
 * - Enforced `SandboxRequest.require` for non-unsandboxed `prompt` Shares.
 * - Event-driven monotonic `authGeneration` incremented on revoke, update,
 *   local grant denial, or underlying `MeshAccessStore` changes.
 * - Local denial of grants issued elsewhere (closing signer-only revocation gap).
 * - A Share allows nothing once the signed grant behind it is revoked, expired,
 *   or missing from `MeshAccessStore`.
 */
export class ShareCustodyService {
  private readonly now: () => number;
  private readonly authListeners = new Set<(event: ShareAuthChangeEvent) => void>();
  private readonly unsubscribeMesh?: () => void;

  constructor(private readonly options: ShareCustodyServiceOptions) {
    this.now = options.now ?? Date.now;
    this.options.database.exec(SHARE_STORE_SCHEMA_SQL);
    this.options.database
      .query("INSERT OR IGNORE INTO share_auth_generations (scope_key, generation) VALUES ('global', 1)")
      .run();
    if (options.meshAccessStore) {
      this.unsubscribeMesh = options.meshAccessStore.onGenerationChange(() => {
        const generation = this.bumpGlobalGeneration();
        this.emit({ generation, reason: "mesh_access_changed" });
      });
    }
  }

  dispose(): void {
    this.unsubscribeMesh?.();
  }

  onAuthChange(listener: (event: ShareAuthChangeEvent) => void): () => void {
    this.authListeners.add(listener);
    return () => {
      this.authListeners.delete(listener);
    };
  }

  private emit(event: ShareAuthChangeEvent): void {
    for (const listener of [...this.authListeners]) {
      try {
        listener(event);
      } catch {
        // Listener errors must never block revocation or authority transitions.
      }
    }
  }

  currentAuthGeneration(): number {
    const row = this.options.database
      .query<{ generation: number }>("SELECT generation FROM share_auth_generations WHERE scope_key = 'global'")
      .get();
    return row?.generation ?? 1;
  }

  private bumpGlobalGeneration(): number {
    const next = this.currentAuthGeneration() + 1;
    this.options.database
      .query("INSERT INTO share_auth_generations (scope_key, generation) VALUES ('global', ?) ON CONFLICT(scope_key) DO UPDATE SET generation = excluded.generation")
      .run(next);
    return next;
  }

  readiness(): ShareAccessReadiness {
    const protectedIngressEnforced = this.options.isProtectedIngressEnforced?.() ?? false;
    return {
      ready: protectedIngressEnforced,
      protectedIngressEnforced,
      authGeneration: this.currentAuthGeneration(),
      ...(protectedIngressEnforced
        ? {}
        : {
            reason: "Configure protected ingress (OPENSCOUT_LOCAL_ADMIN_KEY_FILE) before activating external scoped Shares.",
          }),
    };
  }

  listShares(filter?: { networkId?: string; subjectPrincipalId?: string; includeRevoked?: boolean }): ShareRecord[] {
    const rows = this.options.database.query<ShareRow>("SELECT * FROM shares ORDER BY issued_at DESC").all();
    return rows
      .map(rowToShare)
      .filter((s) => (!filter?.networkId || s.networkId === filter.networkId))
      .filter((s) => (!filter?.subjectPrincipalId || s.subjectPrincipalId === filter.subjectPrincipalId))
      .filter((s) => (filter?.includeRevoked ? true : s.revokedAt === undefined));
  }

  getShare(id: string): ShareRecord | null {
    const row = this.options.database.query<ShareRow>("SELECT * FROM shares WHERE id = ?").get(id);
    return row ? rowToShare(row) : null;
  }

  isGrantLocallyDenied(networkId: string, grantRef: string): boolean {
    return Boolean(
      this.options.database
        .query("SELECT 1 FROM share_local_denials WHERE network_id = ? AND grant_ref = ? LIMIT 1")
        .get(networkId, grantRef),
    );
  }

  /** Local host denial of any grant (including grants issued by another signer). */
  denyGrantLocally(networkId: string, grantRef: string, reason = "operator_local_deny"): { authGeneration: number } {
    if (!networkId.trim() || !grantRef.trim()) {
      throw new ShareCustodyError(400, "invalid_grant_ref", "networkId and grantRef are required.");
    }
    const generation = this.options.database.transaction(() => {
      this.options.database
        .query("INSERT OR REPLACE INTO share_local_denials (network_id, grant_ref, reason, denied_at) VALUES (?, ?, ?, ?)")
        .run(networkId.trim(), grantRef.trim(), reason, this.now());
      return this.bumpGlobalGeneration();
    })();
    this.emit({ generation, reason: "local_grant_denied", grantRef: grantRef.trim() });
    return { authGeneration: generation };
  }

  createShare(input: ShareCreateInput): ShareRecord {
    const readiness = this.readiness();
    if (!readiness.ready) {
      throw new ShareCustodyError(409, "protected_ingress_required", readiness.reason ?? "Protected ingress is required.");
    }
    if (!input.networkId?.trim()) throw new ShareCustodyError(400, "invalid_network", "networkId is required.");
    if (!input.subjectPrincipalId?.trim()) throw new ShareCustodyError(400, "invalid_subject", "subjectPrincipalId is required.");
    if (!input.accessGrantRef?.trim()) throw new ShareCustodyError(400, "invalid_grant", "accessGrantRef is required.");
    if (!input.resource || !isShareResourceKind(input.resource.kind) || !input.resource.id?.trim()) {
      throw new ShareCustodyError(400, "invalid_resource", "Valid resource { kind, id } is required.");
    }
    if (input.resource.id.includes("/") && input.resource.kind === "project") {
      throw new ShareCustodyError(400, "raw_path_forbidden", "Project Share resource.id must be a canonical project ID, never a raw filesystem path.");
    }

    const capabilities = normalizeCapabilities(input.can);
    const unsandboxed = Boolean(input.unsandboxed);
    if (capabilities.includes("prompt") && !unsandboxed && !hasEnforcedShareSandbox(input.sandboxRequire)) {
      throw new ShareCustodyError(
        400,
        "sandbox_requirement_required",
        "Prompt capability requires an enforced sandboxRequire boundary unless unsandboxed: true is explicitly opted in.",
      );
    }

    const requestId = input.requestId?.trim() || `share-req-${randomUUID()}`;
    const existing = this.options.database
      .query<ShareRow>("SELECT * FROM shares WHERE request_id = ?")
      .get(requestId);
    if (existing) return rowToShare(existing);

    const shareId = `share_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const created = this.options.database.transaction(() => {
      const generation = this.bumpGlobalGeneration();
      const issuedAt = this.now();
      this.options.database
        .query(
          `INSERT INTO shares
            (id, request_id, revision, auth_generation, host_node_id, network_id, resource_kind, resource_id, subject_principal, access_grant_ref, board_channel, capabilities_json, unsandboxed, sandbox_require_json, sponsor_json, issued_at, expires_at, revoked_at)
           VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
        )
        .run(
          shareId,
          requestId,
          generation,
          this.options.hostNodeId,
          input.networkId.trim(),
          input.resource.kind,
          input.resource.id.trim(),
          input.subjectPrincipalId.trim(),
          input.accessGrantRef.trim(),
          input.boardChannel?.trim() || null,
          JSON.stringify(capabilities),
          unsandboxed ? 1 : 0,
          input.sandboxRequire ? JSON.stringify(input.sandboxRequire) : null,
          input.sponsor ? JSON.stringify(input.sponsor) : null,
          issuedAt,
          input.expiresAt ?? null,
        );
      return { record: this.getShare(shareId)!, generation };
    })();

    this.options.meshAccessStore?.bindGrantToShare(created.record.networkId, created.record.accessGrantRef, created.record.id);
    this.emit({ generation: created.generation, reason: "created", shareId: created.record.id, grantRef: created.record.accessGrantRef });
    return created.record;
  }

  updateShare(shareId: string, patch: ShareUpdateInput): ShareRecord {
    const current = this.getShare(shareId);
    if (!current) throw new ShareCustodyError(404, "share_not_found", `Share ${shareId} not found.`);
    if (current.revokedAt !== undefined) throw new ShareCustodyError(409, "share_revoked", `Share ${shareId} is already revoked.`);

    const nextCan = patch.can ? normalizeCapabilities(patch.can) : current.can;
    const nextUnsandboxed = patch.unsandboxed !== undefined ? Boolean(patch.unsandboxed) : current.unsandboxed;
    const nextSandbox = patch.sandboxRequire === null ? undefined : (patch.sandboxRequire ?? current.sandboxRequire);
    if (nextCan.includes("prompt") && !nextUnsandboxed && !hasEnforcedShareSandbox(nextSandbox)) {
      throw new ShareCustodyError(
        400,
        "sandbox_requirement_required",
        "Prompt capability requires an enforced sandboxRequire boundary unless unsandboxed: true is explicitly opted in.",
      );
    }
    const nextSponsor = patch.sponsor === null ? null : (patch.sponsor ?? current.sponsor);
    const nextExpires = patch.expiresAt === null ? undefined : (patch.expiresAt ?? current.expiresAt);

    const updated = this.options.database.transaction(() => {
      const generation = this.bumpGlobalGeneration();
      this.options.database
        .query(
          `UPDATE shares
             SET revision = revision + 1,
                 auth_generation = ?,
                 capabilities_json = ?,
                 unsandboxed = ?,
                 sandbox_require_json = ?,
                 sponsor_json = ?,
                 expires_at = ?
           WHERE id = ?`,
        )
        .run(
          generation,
          JSON.stringify(nextCan),
          nextUnsandboxed ? 1 : 0,
          nextSandbox ? JSON.stringify(nextSandbox) : null,
          nextSponsor ? JSON.stringify(nextSponsor) : null,
          nextExpires ?? null,
          shareId,
        );
      return { record: this.getShare(shareId)!, generation };
    })();

    this.emit({ generation: updated.generation, reason: "updated", shareId, grantRef: updated.record.accessGrantRef });
    return updated.record;
  }

  revokeShare(shareId: string, options?: { denyGrantLocally?: boolean }): ShareRecord {
    const current = this.getShare(shareId);
    if (!current) throw new ShareCustodyError(404, "share_not_found", `Share ${shareId} not found.`);
    if (current.revokedAt !== undefined) return current;

    const revoked = this.options.database.transaction(() => {
      const generation = this.bumpGlobalGeneration();
      const revokedAt = this.now();
      this.options.database
        .query("UPDATE shares SET revoked_at = ?, auth_generation = ? WHERE id = ?")
        .run(revokedAt, generation, shareId);
      if (options?.denyGrantLocally) {
        this.options.database
          .query("INSERT OR REPLACE INTO share_local_denials (network_id, grant_ref, reason, denied_at) VALUES (?, ?, ?, ?)")
          .run(current.networkId, current.accessGrantRef, `share_revoked:${shareId}`, revokedAt);
      }
      return { record: this.getShare(shareId)!, generation };
    })();

    this.emit({ generation: revoked.generation, reason: "revoked", shareId, grantRef: revoked.record.accessGrantRef });
    return revoked.record;
  }

  evaluate(input: {
    shareId: string;
    principalId: string;
    capability: ShareCapability;
    target: ShareTargetResource;
    resolvedSandboxEnforced?: boolean;
  }): ShareEvaluationDecision {
    const share = this.getShare(input.shareId);
    const generation = this.currentAuthGeneration();
    if (!share) {
      return { allowed: false, reason: "share_not_found", authGeneration: generation };
    }
    if (this.isGrantLocallyDenied(share.networkId, share.accessGrantRef)) {
      return { allowed: false, reason: "grant_locally_denied", authGeneration: generation };
    }
    // The host clock governs both the Share and its grant, even for replayed requests.
    const now = this.now();
    const decision = evaluateShareAccess({
      share,
      principalId: input.principalId,
      capability: input.capability,
      target: input.target,
      resolvedSandboxEnforced: input.resolvedSandboxEnforced,
      now,
    });
    if (!decision.allowed) return decision;
    const { meshAccessStore } = this.options;
    if (!meshAccessStore) return { allowed: false, reason: "grant_unknown", authGeneration: generation };
    const refusal = meshAccessStore.grantRefusal(share.networkId, share.accessGrantRef, share.subjectPrincipalId, now);
    return refusal ? { allowed: false, reason: refusal, authGeneration: generation } : decision;
  }
}
