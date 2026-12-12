import { z } from "zod";
import {
  A2A_ADMIN_TARGETS_PATH,
  A2A_ADMIN_TEAMS_PATH,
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
  isMeshBridgeCredentialAudience,
  meshBridgeCredentialSource,
  readA2AExposureStore,
  resolveOpenScoutSupportPaths,
  type A2AExposureStoreOptions,
  type MeshBridgeCredential,
  type SandboxFunction,
} from "@openscout/runtime";

export interface AddressCodeServiceDeps {
  env: NodeJS.ProcessEnv;
  storeOptions?: A2AExposureStoreOptions;
  hostCredential?: () => Promise<MeshBridgeCredential | null>;
  fetchImpl?: typeof fetch;
}

const DRY_RUN_PLACEHOLDER_WORKLOAD_ID = "wl_00000000000000000000000000000000";

const addressListInputSchema = z.object({
  remote: z.boolean().optional(),
  controlUrl: z.string().trim().min(1).optional(),
}).strict().optional();

const addressTeamsInputSchema = z.object({
  controlUrl: z.string().trim().min(1).optional(),
}).strict().optional();

const addressPreviewSetInputSchema = z.object({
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

const addressPreviewUnlistInputSchema = z.object({
  target: z.string().trim().min(1),
  localOnly: z.boolean().optional(),
}).strict();

const addressPreviewGrantInputSchema = z.object({
  target: z.string().trim().min(1),
  principal: z.string().trim().min(1),
  actions: z.array(z.enum(A2A_GRANT_ACTIONS)).min(1).optional(),
  expiresAt: z.string().trim().min(1).optional(),
}).strict();

const addressPreviewUngrantInputSchema = z.object({
  target: z.string().trim().min(1),
  principal: z.string().trim().min(1),
}).strict();

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:@=,-]+$/u.test(arg)) return arg;
  return `'${arg.replace(/'/gu, "'\\''")}'`;
}

function buildCliCommand(parts: string[]): string {
  return parts.map(shellQuote).join(" ");
}

function defaultCardVisibilityForScope(scope: AgentExposureScope): AgentCardVisibility {
  return scope === "team" ? "members" : "private";
}

function defaultOfflineQueueForScope(scope: AgentExposureScope): AgentOfflineQueueMode {
  return scope === "machine" ? "reject" : "hub";
}

async function resolveControlPlane(
  deps: AddressCodeServiceDeps,
  explicitOrigin?: string,
): Promise<{ origin: string; token: string }> {
  const credential = deps.hostCredential
    ? await deps.hostCredential()
    : await meshBridgeCredentialSource({
      supportDirectory: deps.storeOptions?.supportDirectory
        ?? resolveOpenScoutSupportPaths().supportDirectory,
    })();
  if (!credential?.token?.trim()) {
    throw new Error("No approved host bridge credential found. Run `scout mesh bridge connect` first.");
  }
  const rawOrigin =
    explicitOrigin?.trim()
    || deps.env.OPENSCOUT_A2A_CONTROL_URL?.trim()
    || credential.relayOrigin;
  let parsedOrigin: URL;
  let parsedRelay: URL;
  try {
    parsedOrigin = new URL(rawOrigin);
    parsedRelay = new URL(credential.relayOrigin);
  } catch {
    throw new Error(`Invalid control origin '${rawOrigin}'.`);
  }
  if (parsedOrigin.pathname !== "/" && parsedOrigin.pathname !== "") {
    throw new Error(`Control origin '${rawOrigin}' must be a canonical origin without a path.`);
  }
  if (!isMeshBridgeCredentialAudience(parsedRelay, parsedOrigin)) {
    throw new Error(
      `Control origin '${parsedOrigin.origin}' is outside your host bridge credential's approved audience ('${parsedRelay.origin}').`,
    );
  }
  return { origin: parsedOrigin.origin, token: credential.token };
}

async function callControlGet<T = Record<string, unknown>>(
  endpoint: { origin: string; token: string },
  path: string,
  fetchImpl: typeof fetch = fetch,
): Promise<T> {
  const response = await fetchImpl(`${endpoint.origin}${path}`, {
    method: "GET",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
    headers: { authorization: `Bearer ${endpoint.token}` },
  });
  let parsed: Record<string, unknown> = {};
  try {
    parsed = (await response.json()) as Record<string, unknown>;
  } catch {
    parsed = {};
  }
  if (!response.ok) {
    const detail = typeof parsed.error === "string"
      ? `${parsed.error}${typeof parsed.detail === "string" ? `: ${parsed.detail}` : ""}`
      : `HTTP ${response.status}`;
    throw new Error(`Edge control API rejected GET ${path}: ${detail}`);
  }
  return parsed as T;
}

function resolveWorkloadTarget(
  target: string,
  storeOptions?: A2AExposureStoreOptions,
): { workloadId: string; agentId?: string } {
  const trimmed = target.trim();
  if (!trimmed) throw new Error("An agent id or wl_... workload id is required.");
  if (isValidWorkloadId(trimmed)) {
    const local = getA2AExposureByWorkloadId(trimmed, storeOptions);
    return { workloadId: trimmed, ...(local ? { agentId: local.agentId } : {}) };
  }
  const local = getA2AExposureRecord(trimmed, storeOptions);
  if (!local) {
    throw new Error(`No local A2A address found for agent '${trimmed}'. Pass a wl_... workload id or list the agent first.`);
  }
  return { workloadId: local.policy.workloadId, agentId: local.agentId };
}

export function createAddressCodeBindings(
  deps: AddressCodeServiceDeps,
): Record<string, SandboxFunction> {
  const fetchImpl = deps.fetchImpl ?? fetch;

  return {
    list: async (rawOpts?: unknown) => {
      const opts = addressListInputSchema.parse(rawOpts);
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
      if (!opts?.remote) return { local };
      const endpoint = await resolveControlPlane(deps, opts.controlUrl);
      const remote = await callControlGet(endpoint, A2A_ADMIN_TARGETS_PATH, fetchImpl);
      return { local, remote };
    },

    teams: async (rawOpts?: unknown) => {
      const opts = addressTeamsInputSchema.parse(rawOpts);
      const endpoint = await resolveControlPlane(deps, opts?.controlUrl);
      return callControlGet(endpoint, A2A_ADMIN_TEAMS_PATH, fetchImpl);
    },

    previewSet: async (rawOpts?: unknown) => {
      const opts = addressPreviewSetInputSchema.parse(rawOpts ?? {});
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

      const cliParts = ["scout", "address", "set", opts.agent, "--scope", policy.scope];
      if (policy.teamId) cliParts.push("--team", policy.teamId);
      if (policy.ownerHandle) cliParts.push("--owner", policy.ownerHandle);
      if (policy.node) cliParts.push("--node", policy.node);
      if (opts.slug) cliParts.push("--slug", opts.slug);
      cliParts.push("--posture", policy.posture);
      if (opts.card) cliParts.push("--card", opts.card);
      if (opts.offlineQueue) cliParts.push("--offline-queue", opts.offlineQueue);
      for (const issuer of opts.issuers ?? []) cliParts.push("--issuer", issuer);
      for (const subject of opts.subjects ?? []) cliParts.push("--subject", subject);
      if (opts.maxTtlSeconds !== undefined) cliParts.push("--max-ttl", String(opts.maxTtlSeconds));
      if (opts.localOnly) cliParts.push("--local-only");

      return {
        dryRun: true,
        agentId: opts.agent,
        policy,
        canonicalUrl: buildScopedA2AUrl(policy),
        workloadUrl: isEdgeRoutableScope(policy.scope)
          ? buildCanonicalWorkloadA2AUrl(policy.workloadId)
          : null,
        edgeSync: opts.localOnly
          ? "skipped"
          : isEdgeRoutableScope(policy.scope) ? "upsert" : "revoke",
        cliCommand: buildCliCommand(cliParts),
      };
    },

    previewUnlist: async (rawOpts?: unknown) => {
      const opts = typeof rawOpts === "string"
        ? { target: rawOpts.trim(), localOnly: false }
        : addressPreviewUnlistInputSchema.parse(rawOpts ?? {});
      const target = resolveWorkloadTarget(opts.target, deps.storeOptions);
      const cliParts = ["scout", "address", "unlist", target.agentId ?? target.workloadId];
      if (opts.localOnly) cliParts.push("--local-only");
      return {
        dryRun: true,
        action: "unlist",
        ...target,
        cliCommand: buildCliCommand(cliParts),
      };
    },

    previewGrant: async (rawOpts?: unknown) => {
      const opts = addressPreviewGrantInputSchema.parse(rawOpts ?? {});
      const target = resolveWorkloadTarget(opts.target, deps.storeOptions);
      const actions: A2AGrantAction[] = opts.actions
        ? opts.actions.filter((action, index, all) => isValidA2AGrantAction(action) && all.indexOf(action) === index)
        : [...A2A_GRANT_ACTIONS];
      const grant: A2AAdminGrantUpsertRequest = {
        principalId: opts.principal,
        allowedActions: actions,
        ...(opts.expiresAt ? { expiresAt: opts.expiresAt } : {}),
      };
      const cliParts = [
        "scout",
        "address",
        "grant",
        target.agentId ?? target.workloadId,
        "--principal",
        grant.principalId,
        "--actions",
        grant.allowedActions.join(","),
      ];
      if (grant.expiresAt) cliParts.push("--expires-at", grant.expiresAt);
      return {
        dryRun: true,
        action: "grant",
        ...target,
        grant,
        cliCommand: buildCliCommand(cliParts),
      };
    },

    previewUngrant: async (rawOpts?: unknown) => {
      const opts = addressPreviewUngrantInputSchema.parse(rawOpts ?? {});
      const target = resolveWorkloadTarget(opts.target, deps.storeOptions);
      return {
        dryRun: true,
        action: "ungrant",
        ...target,
        principalId: opts.principal,
        cliCommand: buildCliCommand([
          "scout",
          "address",
          "ungrant",
          target.agentId ?? target.workloadId,
          "--principal",
          opts.principal,
        ]),
      };
    },
  };
}
