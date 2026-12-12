import { z } from "zod";
import {
  A2A_GRANT_ACTIONS,
  buildCanonicalWorkloadA2AUrl,
  buildScopedA2AUrl,
  isEdgeRoutableScope,
  isValidA2AGrantAction,
  isValidWorkloadId,
  validateAgentExposurePolicy,
  type A2AAdminGrantUpsertRequest,
  type A2AGrantAction,
  type AgentCardVisibility,
  type AgentExecutionPosture,
  type AgentExposurePolicy,
  type AgentExposureScope,
  type AgentOfflineQueueMode,
} from "@openscout/protocol";
import {
  getA2AExposureByWorkloadId,
  getA2AExposureRecord,
  readA2AExposureStore,
  type A2AExposureStoreOptions,
} from "@openscout/runtime";

export interface AddressQueryServiceDeps {
  storeOptions?: A2AExposureStoreOptions;
}

export interface AddressDiffChange {
  field: string;
  before: unknown;
  after: unknown;
}

const DRY_RUN_PLACEHOLDER_WORKLOAD_ID = "wl_00000000000000000000000000000000";

export const addressListQueryInputSchema = z.object({}).strict().optional();

export const addressPreviewSetQueryInputSchema = z.object({
  agent: z.string().trim().min(1),
  scope: z.enum(["machine", "owner", "team", "global"]).optional(),
  team: z.string().trim().min(1).optional(),
  owner: z.string().trim().min(1).optional(),
  node: z.string().trim().min(1).optional(),
  slug: z.string().trim().min(1).optional(),
  posture: z.enum(["read-only", "sandboxed", "approve-on-effect", "auto"]).optional(),
  card: z.enum(["private", "members", "public"]).optional(),
  offlineQueue: z.enum(["hub", "reject"]).optional(),
  issuers: z.array(z.string().trim().min(1)).optional(),
  subjects: z.array(z.string().trim().min(1)).optional(),
  maxTtlSeconds: z.number().int().positive().optional(),
  localOnly: z.boolean().optional(),
}).strict();

export const addressPreviewUnlistQueryInputSchema = z.object({
  target: z.string().trim().min(1),
  localOnly: z.boolean().optional(),
}).strict();

export const addressPreviewGrantQueryInputSchema = z.object({
  target: z.string().trim().min(1),
  principal: z.string().trim().min(1),
  actions: z.array(z.enum(A2A_GRANT_ACTIONS)).min(1),
  expiresAt: z.string().trim().min(1).optional(),
}).strict();

export const addressPreviewUngrantQueryInputSchema = z.object({
  target: z.string().trim().min(1),
  principal: z.string().trim().min(1),
}).strict();

function defaultCardVisibilityForScope(scope: AgentExposureScope): AgentCardVisibility {
  return scope === "team" ? "members" : "private";
}

function defaultOfflineQueueForScope(scope: AgentExposureScope): AgentOfflineQueueMode {
  return scope === "machine" ? "reject" : "hub";
}

function diffPolicyFields(
  before: AgentExposurePolicy | null,
  after: AgentExposurePolicy | null,
): AddressDiffChange[] {
  const keys = new Set<string>([
    ...Object.keys(before ?? {}),
    ...Object.keys(after ?? {}),
  ]);
  const changes: AddressDiffChange[] = [];
  for (const field of [...keys].sort()) {
    const prev = before ? (before as unknown as Record<string, unknown>)[field] : undefined;
    const next = after ? (after as unknown as Record<string, unknown>)[field] : undefined;
    if (JSON.stringify(prev) !== JSON.stringify(next)) {
      changes.push({
        field,
        before: prev ?? null,
        after: next ?? null,
      });
    }
  }
  return changes;
}

function resolveWorkloadTarget(
  target: string,
  storeOptions?: A2AExposureStoreOptions,
): { workloadId: string; agentId?: string; existingPolicy: AgentExposurePolicy | null } {
  const trimmed = target.trim();
  if (!trimmed) throw new Error("An agent id or wl_... workload id is required.");
  if (isValidWorkloadId(trimmed)) {
    const local = getA2AExposureByWorkloadId(trimmed, storeOptions);
    return {
      workloadId: trimmed,
      ...(local ? { agentId: local.agentId } : {}),
      existingPolicy: local?.policy ?? null,
    };
  }
  const local = getA2AExposureRecord(trimmed, storeOptions);
  if (!local) {
    throw new Error(`No local A2A address found for agent '${trimmed}'. Pass a wl_... workload id or list the agent first.`);
  }
  return {
    workloadId: local.policy.workloadId,
    agentId: local.agentId,
    existingPolicy: local.policy,
  };
}

export function createAddressQueryService(deps: AddressQueryServiceDeps = {}) {
  return {
    list: async () => {
      const local = Object.values(readA2AExposureStore(deps.storeOptions)).map((record) => ({
        agentId: record.agentId,
        workloadId: record.policy.workloadId,
        scope: record.policy.scope,
        posture: record.policy.posture,
        cardVisibility: record.policy.cardVisibility,
        offlineQueue: record.policy.offlineQueue,
        canonicalUrl: buildScopedA2AUrl(record.policy),
        workloadUrl: isEdgeRoutableScope(record.policy.scope)
          ? buildCanonicalWorkloadA2AUrl(record.policy.workloadId)
          : null,
        updatedAt: record.updatedAt,
      }));
      return { local };
    },

    previewSet: async (opts: z.infer<typeof addressPreviewSetQueryInputSchema>) => {
      const existing = getA2AExposureRecord(opts.agent, deps.storeOptions);
      const scope = (opts.scope ?? existing?.policy.scope) as AgentExposureScope | undefined;
      if (!scope) {
        throw new Error("scope is required (machine | owner | team | global).");
      }

      const policy: AgentExposurePolicy = {
        workloadId: existing?.policy.workloadId ?? DRY_RUN_PLACEHOLDER_WORKLOAD_ID,
        scope,
        ...(opts.team !== undefined ? { teamId: opts.team } : existing?.policy.teamId && scope === "team" ? { teamId: existing.policy.teamId } : {}),
        ...(opts.owner !== undefined ? { ownerHandle: opts.owner } : existing?.policy.ownerHandle ? { ownerHandle: existing.policy.ownerHandle } : {}),
        ...(opts.node !== undefined ? { node: opts.node } : existing?.policy.node ? { node: existing.policy.node } : {}),
        slug: opts.slug || existing?.policy.slug || opts.agent.toLowerCase().replace(/[^a-z0-9._-]+/gu, "-"),
        cardVisibility: (opts.card as AgentCardVisibility | undefined)
          ?? (opts.scope ? defaultCardVisibilityForScope(scope) : existing?.policy.cardVisibility)
          ?? defaultCardVisibilityForScope(scope),
        posture: (opts.posture as AgentExecutionPosture | undefined)
          ?? existing?.policy.posture
          ?? "read-only",
        offlineQueue: (opts.offlineQueue as AgentOfflineQueueMode | undefined)
          ?? (opts.scope ? defaultOfflineQueueForScope(scope) : existing?.policy.offlineQueue)
          ?? defaultOfflineQueueForScope(scope),
        ...(opts.issuers && opts.issuers.length > 0
          ? { allowedIssuers: opts.issuers }
          : existing?.policy.allowedIssuers ? { allowedIssuers: existing.policy.allowedIssuers } : {}),
        ...(opts.subjects && opts.subjects.length > 0
          ? { allowedSubjects: opts.subjects }
          : existing?.policy.allowedSubjects ? { allowedSubjects: existing.policy.allowedSubjects } : {}),
        ...(opts.maxTtlSeconds !== undefined
          ? { maxTaskTtlSeconds: opts.maxTtlSeconds }
          : existing?.policy.maxTaskTtlSeconds !== undefined ? { maxTaskTtlSeconds: existing.policy.maxTaskTtlSeconds } : {}),
      };

      const validation = validateAgentExposurePolicy(policy);
      if (!validation.valid) {
        throw new Error(`Invalid exposure policy: ${validation.errors.join("; ")}`);
      }
      if (isEdgeRoutableScope(policy.scope) && policy.posture === "approve-on-effect") {
        throw new Error(
          "Posture 'approve-on-effect' is not yet enforced by local brokers; choose 'read-only', 'sandboxed', or explicit 'auto'.",
        );
      }

      const before = existing?.policy ?? null;
      return {
        dryRun: true as const,
        requiresApproval: true as const,
        action: "set" as const,
        agentId: opts.agent,
        workloadId: policy.workloadId,
        before,
        after: policy,
        changes: diffPolicyFields(before, policy),
        canonicalUrl: buildScopedA2AUrl(policy),
        workloadUrl: isEdgeRoutableScope(policy.scope)
          ? buildCanonicalWorkloadA2AUrl(policy.workloadId)
          : null,
        edgeSync: opts.localOnly
          ? ("skipped" as const)
          : isEdgeRoutableScope(policy.scope) ? ("upsert" as const) : ("revoke" as const),
      };
    },

    previewUnlist: async (opts: z.infer<typeof addressPreviewUnlistQueryInputSchema>) => {
      const target = resolveWorkloadTarget(opts.target, deps.storeOptions);
      return {
        dryRun: true as const,
        requiresApproval: true as const,
        action: "unlist" as const,
        workloadId: target.workloadId,
        ...(target.agentId ? { agentId: target.agentId } : {}),
        before: target.existingPolicy,
        after: null,
        changes: diffPolicyFields(target.existingPolicy, null),
        edgeSync: opts.localOnly ? ("skipped" as const) : ("revoke" as const),
      };
    },

    previewGrant: async (opts: z.infer<typeof addressPreviewGrantQueryInputSchema>) => {
      const target = resolveWorkloadTarget(opts.target, deps.storeOptions);
      const actions: A2AGrantAction[] = opts.actions.filter(
        (action, index, all) => isValidA2AGrantAction(action) && all.indexOf(action) === index,
      );
      const grant: A2AAdminGrantUpsertRequest = {
        principalId: opts.principal,
        allowedActions: actions,
        ...(opts.expiresAt ? { expiresAt: opts.expiresAt } : {}),
      };
      return {
        dryRun: true as const,
        requiresApproval: true as const,
        action: "grant" as const,
        workloadId: target.workloadId,
        ...(target.agentId ? { agentId: target.agentId } : {}),
        before: null,
        after: grant,
        changes: [
          { field: "principalId", before: null, after: grant.principalId },
          { field: "allowedActions", before: null, after: grant.allowedActions },
          ...(grant.expiresAt ? [{ field: "expiresAt", before: null, after: grant.expiresAt }] : []),
        ],
      };
    },

    previewUngrant: async (opts: z.infer<typeof addressPreviewUngrantQueryInputSchema>) => {
      const target = resolveWorkloadTarget(opts.target, deps.storeOptions);
      return {
        dryRun: true as const,
        requiresApproval: true as const,
        action: "ungrant" as const,
        workloadId: target.workloadId,
        ...(target.agentId ? { agentId: target.agentId } : {}),
        before: null,
        after: null,
        intendedRevoke: { principalId: opts.principal },
        changes: [] as AddressDiffChange[],
        note: "Remote grant presence is not queried in local dry-run mode.",
      };
    },
  };
}
