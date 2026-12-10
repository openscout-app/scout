/**
 * SandboxManager: provider registry, profile resolution, fail-closed requirement
 * checking, tighten-only precedence, and safe generation-fenced orphan reclamation.
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  inferAgentRunSource,
  inferExecutionMode,
  isExecutionMode,
  matchSandboxRequirements,
  SANDBOX_DEFAULTS,
  validateSandboxProfileConfig,
  validateSandboxProfileName,
  validateWorkloadSlug,
  type ExecutionMode,
  type InvocationRequest,
  type SandboxCapabilities,
  type SandboxHandle,
  type SandboxLease,
  type SandboxProfileConfig,
  type SandboxProvider,
  type SandboxProviderHealth,
  type SandboxProviderId,
  type SandboxRequest,
  type SandboxResourceRecord,
  type SandboxSpec,
} from "@openscout/protocol";
import { SandboxLeaseStore } from "./store.js";
import { HostSandboxProvider } from "./providers/host.js";
import { OciSandboxProvider } from "./providers/oci.js";
import { AppleContainerSandboxProvider } from "./providers/apple-container.js";

export class SandboxPolicyError extends Error {
  constructor(
    readonly code:
      | "sandbox_profile_unknown"
      | "sandbox_provider_unknown"
      | "sandbox_unavailable"
      | "sandbox_requirement_unmet"
      | "sandbox_opt_out_refused"
      | "sandbox_execution_mode_violation"
      | "workload_credentials_required",
    message: string,
    readonly unmetFields: string[] = [],
  ) {
    super(message);
    this.name = "SandboxPolicyError";
  }
}

export type HostWorkloadPolicy = {
  /**
   * When true, `executionMode="workload"` runs fail closed if they would run on
   * `host_ambient` personal credentials instead of isolated/API workload credentials.
   * Defaults to false (flags a warning on flight metadata / receipt instead of blocking).
   */
  requireApiCredentials: boolean;
  error?: string;
};

/**
 * Load host workload credential policy from `~/.openscout/config.json` (under
 * `workloads.requireApiCredentials`) or `OPENSCOUT_WORKLOADS_REQUIRE_API_CREDENTIALS=1`.
 * Fails closed (`requireApiCredentials: true`) if the host config file exists
 * but is malformed so a broken policy file cannot silently weaken enforcement.
 */
export function loadHostWorkloadPolicy(options: {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
} = {}): HostWorkloadPolicy {
  const env = options.env ?? process.env;
  const envRaw = env.OPENSCOUT_WORKLOADS_REQUIRE_API_CREDENTIALS?.trim().toLowerCase();
  if (envRaw === "1" || envRaw === "true" || envRaw === "yes") {
    return { requireApiCredentials: true };
  }
  const homeDir = env.OPENSCOUT_HOME?.trim() || join(homedir(), ".openscout");
  const configPath = options.configPath ?? join(homeDir, "config.json");
  let raw: string;
  try {
    raw = readFileSync(configPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { requireApiCredentials: false };
    }
    return {
      requireApiCredentials: true,
      error: `Failed to read ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { requireApiCredentials: true, error: `Config file ${configPath} must contain a JSON object.` };
    }
    const workloads = (parsed as Record<string, unknown>).workloads;
    if (workloads === undefined) {
      return { requireApiCredentials: false };
    }
    if (!workloads || typeof workloads !== "object" || Array.isArray(workloads)) {
      return { requireApiCredentials: true, error: "Host config 'workloads' section must be an object." };
    }
    const requireApiCredentials = (workloads as Record<string, unknown>).requireApiCredentials;
    if (requireApiCredentials !== undefined && typeof requireApiCredentials !== "boolean") {
      return {
        requireApiCredentials: true,
        error: "Host config 'workloads.requireApiCredentials' must be a boolean.",
      };
    }
    return { requireApiCredentials: requireApiCredentials === true };
  } catch (error) {
    return {
      requireApiCredentials: true,
      error: `Invalid JSON in ${configPath}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

export type NonSandboxWorkloadDispatchDecision =
  | {
      allow: true;
      executionMode: ExecutionMode;
      workload?: string;
      warning?: string;
    }
  | {
      allow: false;
      executionMode: ExecutionMode;
      workload?: string;
      error: SandboxPolicyError;
    };

/**
 * Evaluate work vs. workload admission for non-sandboxed dispatchers (host,
 * external sessions, T3) whose endpoint credential provenance is not verified
 * as an isolated API/WAG workload bridge.
 */
export function evaluateNonSandboxWorkloadDispatch(
  invocation: InvocationRequest,
  policy?: HostWorkloadPolicy,
  surfaceLabel = "non-sandboxed endpoint",
): NonSandboxWorkloadDispatchDecision {
  const runSource = inferAgentRunSource(invocation);
  const rawExplicit = invocation.execution?.executionMode
    ?? (isExecutionMode(invocation.metadata?.executionMode) ? invocation.metadata.executionMode : undefined);
  const rawWorkload =
    typeof invocation.execution?.workload === "string" && invocation.execution.workload.trim()
      ? invocation.execution.workload.trim()
      : typeof invocation.metadata?.workload === "string" && invocation.metadata.workload.trim()
        ? invocation.metadata.workload.trim()
        : undefined;
  const executionMode = inferExecutionMode({
    explicit: rawExplicit,
    workload: rawWorkload,
    source: runSource,
  });

  if (rawWorkload !== undefined && !validateWorkloadSlug(rawWorkload)) {
    return {
      allow: false,
      executionMode,
      workload: rawWorkload,
      error: new SandboxPolicyError("sandbox_execution_mode_violation", `Invalid workload slug '${rawWorkload}'.`),
    };
  }
  if (rawExplicit === "work" && rawWorkload) {
    return {
      allow: false,
      executionMode: "work",
      workload: rawWorkload,
      error: new SandboxPolicyError("sandbox_execution_mode_violation", "executionMode='work' cannot specify a workload slug."),
    };
  }
  if (executionMode === "workload") {
    if (policy?.requireApiCredentials) {
      const detail = policy.error ? ` (${policy.error})` : "";
      return {
        allow: false,
        executionMode,
        ...(rawWorkload ? { workload: rawWorkload } : {}),
        error: new SandboxPolicyError(
          "workload_credentials_required",
          `executionMode='workload' cannot dispatch to ${surfaceLabel} without verified API/WAG workload credentials when workloads.requireApiCredentials is enabled${detail}.`,
        ),
      };
    }
    return {
      allow: true,
      executionMode,
      ...(rawWorkload ? { workload: rawWorkload } : {}),
      warning: `Systematic workload${rawWorkload ? ` '${rawWorkload}'` : ""} is dispatching to ${surfaceLabel} without verified isolated API/WAG credentials.`,
    };
  }
  return { allow: true, executionMode };
}

export type DirtyResourceStatus = "clean" | "dirty" | "unknown";

export type SandboxReclaimCandidate = {
  action:
    | "mark_lost"
    | "destroy_clean"
    | "preserve_dirty"
    | "preserve_unknown"
    | "cleanup_failed";
  provider: SandboxProviderId;
  leaseId?: string;
  resourceId?: string;
  reason: string;
};

export type SandboxReclaimReport = {
  dryRun: boolean;
  ownerNodeId: string;
  candidates: SandboxReclaimCandidate[];
  applied: number;
};

export type DirtyResourceInspector = (
  provider: SandboxProvider,
  resource: SandboxResourceRecord,
  lease?: SandboxLease,
) => Promise<DirtyResourceStatus>;

export type SandboxManagerOptions = {
  ownerNodeId: string;
  store?: SandboxLeaseStore;
  providers?: readonly SandboxProvider[];
  profiles?: Record<string, SandboxProfileConfig>;
  inspectDirty?: DirtyResourceInspector;
  now?: () => number;
};

/**
 * Load sandbox profiles from optional project `bindings.local.json` and host
 * `~/.openscout/config.json`. Every profile is validated before loading, and
 * host config is overlaid last so project data can never override host policy.
 */
export function loadSandboxProfiles(options: {
  configPath?: string;
  bindingsPath?: string;
  onInvalidHostProfile?: (name: string, error: string) => void;
} = {}): Record<string, SandboxProfileConfig> {
  const result: Record<string, SandboxProfileConfig> = {};
  const homeDir = process.env.OPENSCOUT_HOME?.trim() || join(homedir(), ".openscout");
  const configPath = options.configPath ?? join(homeDir, "config.json");

  const readJsonResult = (
    filePath: string,
  ): { status: "missing" } | { status: "ok"; data: Record<string, unknown> } | { status: "invalid"; error: string } => {
    let raw: string;
    try {
      raw = readFileSync(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { status: "missing" };
      }
      return {
        status: "invalid",
        error: `Failed to read ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { status: "invalid", error: `Config file ${filePath} must contain a JSON object.` };
      }
      return { status: "ok", data: parsed as Record<string, unknown> };
    } catch (error) {
      return {
        status: "invalid",
        error: `Invalid JSON in ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  };

  // Read host config FIRST. If the host policy file exists but is unreadable,
  // malformed JSON, or structurally invalid, FAIL CLOSED (never fall back to
  // project bindings.local.json).
  const hostResult = readJsonResult(configPath);
  if (hostResult.status === "invalid") {
    options.onInvalidHostProfile?.("*", hostResult.error);
    return {};
  }

  let rawHostProfiles: Record<string, unknown> = {};
  if (hostResult.status === "ok" && hostResult.data.sandbox !== undefined) {
    if (
      !hostResult.data.sandbox
      || typeof hostResult.data.sandbox !== "object"
      || Array.isArray(hostResult.data.sandbox)
    ) {
      options.onInvalidHostProfile?.("*", "Host config sandbox field must be an object.");
      return {};
    }
    const sandboxSection = hostResult.data.sandbox as Record<string, unknown>;
    if (sandboxSection.profiles !== undefined) {
      if (
        !sandboxSection.profiles
        || typeof sandboxSection.profiles !== "object"
        || Array.isArray(sandboxSection.profiles)
      ) {
        options.onInvalidHostProfile?.("*", "Host config sandbox.profiles field must be an object.");
        return {};
      }
      rawHostProfiles = sandboxSection.profiles as Record<string, unknown>;
    }
  }
  const hostDeclaredNames = new Set<string>(Object.keys(rawHostProfiles));

  if (options.bindingsPath) {
    const bindingsResult = readJsonResult(options.bindingsPath);
    const rawBindings = bindingsResult.status === "ok" ? bindingsResult.data.sandboxProfiles : undefined;
    if (rawBindings && typeof rawBindings === "object" && !Array.isArray(rawBindings)) {
      for (const [name, entry] of Object.entries(rawBindings as Record<string, unknown>)) {
        if (!validateSandboxProfileName(name)) continue;
        if (hostDeclaredNames.has(name)) continue;
        // Reject host-only credential fields on repository bindings BEFORE parsing.
        if (entry && typeof entry === "object" && !Array.isArray(entry)) {
          const obj = entry as Record<string, unknown>;
          if (obj.credentialMode === "proxied" || obj.proxiedRoutes !== undefined) {
            continue;
          }
        }
        const validated = validateSandboxProfileConfig(entry);
        if (!validated.ok) continue;
        result[name] = validated.config;
      }
    }
  }

  for (const [name, entry] of Object.entries(rawHostProfiles)) {
    if (!validateSandboxProfileName(name)) {
      options.onInvalidHostProfile?.(name, `Invalid sandbox profile name: ${name}`);
      continue;
    }
    const validated = validateSandboxProfileConfig(entry);
    if (!validated.ok) {
      options.onInvalidHostProfile?.(name, validated.error);
      continue;
    }
    result[name] = validated.config;
  }

  return result;
}

export class SandboxManager {
  readonly ownerNodeId: string;
  private readonly providers = new Map<SandboxProviderId, SandboxProvider>();
  private readonly profiles: Record<string, SandboxProfileConfig>;
  private readonly store?: SandboxLeaseStore;
  private readonly inspectDirty: DirtyResourceInspector;
  private readonly now: () => number;

  constructor(options: SandboxManagerOptions) {
    this.ownerNodeId = options.ownerNodeId;
    this.store = options.store;
    this.profiles = {};
    for (const [name, config] of Object.entries(options.profiles ?? {})) {
      const validated = validateSandboxProfileConfig(config);
      if (validated.ok) {
        this.profiles[name] = validated.config;
      }
    }
    // Fail-closed default: unknown cleanliness always preserves the resource.
    this.inspectDirty = options.inspectDirty ?? (async () => "unknown");
    this.now = options.now ?? (() => Date.now());

    const defaultProviders: readonly SandboxProvider[] = options.providers ?? [
      new HostSandboxProvider(),
      new OciSandboxProvider(),
      new AppleContainerSandboxProvider(),
    ];
    for (const provider of defaultProviders) {
      this.providers.set(provider.id, provider);
    }
  }

  getProvider(id: SandboxProviderId): SandboxProvider | undefined {
    return this.providers.get(id);
  }

  listProfiles(): Record<string, SandboxProfileConfig> {
    return { ...this.profiles };
  }

  async doctor(): Promise<SandboxProviderHealth[]> {
    const entries = [...this.providers.values()];
    return Promise.all(entries.map((provider) => provider.health()));
  }

  async describeProfile(
    profileName: string,
    overrides: Partial<Pick<SandboxSpec, "harnessHomeHostDir" | "exposures">> = {},
  ): Promise<{ profile: string; config: SandboxProfileConfig; capabilities: SandboxCapabilities }> {
    const config = this.profiles[profileName];
    if (!config) {
      throw new SandboxPolicyError(
        "sandbox_profile_unknown",
        `Unknown sandbox profile '${profileName}'. Configure it in ~/.openscout/config.json or bindings.local.json.`,
      );
    }
    const provider = this.providers.get(config.provider);
    if (!provider) {
      throw new SandboxPolicyError(
        "sandbox_provider_unknown",
        `Sandbox provider '${config.provider}' for profile '${profileName}' is not registered.`,
      );
    }
    const capabilities = await provider.describe({
      leaseId: "describe-preview",
      ownerNodeId: this.ownerNodeId,
      generation: 1,
      profile: profileName,
      config,
      ...overrides,
    });
    return { profile: profileName, config, capabilities };
  }

  private async describeHostCapabilities(): Promise<SandboxCapabilities> {
    const hostProvider = this.providers.get("host") ?? new HostSandboxProvider();
    return hostProvider.describe({
      leaseId: "host-validate-preview",
      ownerNodeId: this.ownerNodeId,
      generation: 1,
      profile: "host",
      config: { provider: "host" },
    });
  }

  private assertRequirementsSatisfied(
    capabilities: SandboxCapabilities,
    agentRequire: SandboxRequest["require"] | undefined,
    askRequire: SandboxRequest["require"] | undefined,
  ): void {
    const unmet = new Set<string>();
    const agentMatch = matchSandboxRequirements(capabilities, agentRequire);
    if (!agentMatch.ok) {
      for (const field of agentMatch.unmet) unmet.add(field);
    }
    const askMatch = matchSandboxRequirements(capabilities, askRequire);
    if (!askMatch.ok) {
      for (const field of askMatch.unmet) unmet.add(field);
    }
    if (unmet.size > 0) {
      const list = [...unmet];
      throw new SandboxPolicyError(
        "sandbox_requirement_unmet",
        `sandbox_requirement_unmet: ${list.join(", ")}`,
        list,
      );
    }
  }

  /**
   * Resolve effective sandbox selection and enforce tighten-only precedence and
   * fail-closed checks before creating a lease or starting a session.
   *
   * Agent and ask requirements are evaluated independently against the selected
   * provider (including when the candidate is `host`) so an ask can never weaken
   * or empty-intersect away an agent's isolation policy.
   */
  async resolveAndValidate(input: {
    askSandbox?: SandboxRequest;
    agentSandbox?: SandboxRequest;
    verifiedOperator?: boolean;
    executionMode?: ExecutionMode;
    workload?: string;
  }): Promise<
    | { mode: "host"; executionMode?: ExecutionMode; workload?: string }
    | {
        mode: "sandboxed";
        profile: string;
        config: SandboxProfileConfig;
        provider: SandboxProvider;
        capabilities: SandboxCapabilities;
        executionMode: ExecutionMode;
        workload?: string;
      }
  > {
    if (input.executionMode === "work" && input.workload) {
      throw new SandboxPolicyError(
        "sandbox_execution_mode_violation",
        "executionMode='work' cannot specify a workload slug.",
      );
    }

    const agentProfile = input.agentSandbox?.profile && input.agentSandbox.profile !== "none"
      ? input.agentSandbox.profile
      : undefined;
    const agentRequiresSandbox = Boolean(agentProfile || input.agentSandbox?.require);

    // Explicit opt-out (`--sandbox none`): requires verified operator proof whenever
    // the agent declared a sandbox profile or sandbox requirements.
    if (input.askSandbox?.profile === "none") {
      if (agentRequiresSandbox && !input.verifiedOperator) {
        throw new SandboxPolicyError(
          "sandbox_opt_out_refused",
          "Cannot disable sandbox (--sandbox none) on an agent that requires a sandbox without verified operator attribution.",
        );
      }
      const hostCapabilities = await this.describeHostCapabilities();
      this.assertRequirementsSatisfied(
        hostCapabilities,
        input.verifiedOperator ? undefined : input.agentSandbox?.require,
        input.askSandbox?.require,
      );
      return {
        mode: "host",
        ...(input.executionMode ? { executionMode: input.executionMode } : {}),
        ...(input.workload ? { workload: input.workload } : {}),
      };
    }

    const effectiveProfile = input.askSandbox?.profile ?? agentProfile;
    if (!effectiveProfile) {
      // No profile selected -> candidate is host execution. Still validate any requirements.
      if (input.agentSandbox?.require || input.askSandbox?.require) {
        const hostCapabilities = await this.describeHostCapabilities();
        this.assertRequirementsSatisfied(
          hostCapabilities,
          input.agentSandbox?.require,
          input.askSandbox?.require,
        );
      }
      return {
        mode: "host",
        ...(input.executionMode ? { executionMode: input.executionMode } : {}),
        ...(input.workload ? { workload: input.workload } : {}),
      };
    }

    const config = this.profiles[effectiveProfile];
    if (!config) {
      throw new SandboxPolicyError(
        "sandbox_profile_unknown",
        `Sandbox profile '${effectiveProfile}' is not configured on this host. Local execution refused.`,
      );
    }

    const profileHasWag = (config.proxiedRoutes ?? []).some((route) => route.auth.mode === "wag");
    const profileMode: ExecutionMode | undefined =
      config.executionMode ?? (profileHasWag || config.workload ? "workload" : undefined);
    if (profileHasWag && input.executionMode === "work") {
      throw new SandboxPolicyError(
        "sandbox_execution_mode_violation",
        `Sandbox profile '${effectiveProfile}' uses WAG routes and cannot run under executionMode='work'. Pass executionMode='workload' (or --workload <slug>) for systematic workloads.`,
      );
    }
    if (profileMode && input.executionMode && profileMode !== input.executionMode) {
      throw new SandboxPolicyError(
        "sandbox_execution_mode_violation",
        `Sandbox profile '${effectiveProfile}' is restricted to executionMode='${profileMode}', not '${input.executionMode}'.`,
      );
    }
    // Host-pinned profile workload slug is authoritative; callers cannot override it.
    if (config.workload && input.workload && input.workload !== config.workload) {
      throw new SandboxPolicyError(
        "sandbox_execution_mode_violation",
        `Sandbox profile '${effectiveProfile}' is pinned to workload '${config.workload}' and cannot be overridden with '${input.workload}'.`,
      );
    }
    // On an unpinned WAG profile, unverified callers cannot select an arbitrary WAG workload slug.
    if (profileHasWag && !config.workload && input.workload && !input.verifiedOperator) {
      throw new SandboxPolicyError(
        "sandbox_execution_mode_violation",
        `Unverified caller cannot select arbitrary WAG workload '${input.workload}' on unpinned profile '${effectiveProfile}'; pin 'workload' in host config or invoke as a verified operator.`,
      );
    }
    const effectiveExecutionMode: ExecutionMode = input.executionMode ?? profileMode ?? (input.workload ? "workload" : "work");
    const effectiveWorkload = config.workload ?? input.workload;

    const provider = this.providers.get(config.provider);
    if (!provider) {
      throw new SandboxPolicyError(
        "sandbox_provider_unknown",
        `Sandbox provider '${config.provider}' is not registered on this host. Local execution refused.`,
      );
    }

    const capabilities = await provider.describe({
      leaseId: "validate-preview",
      ownerNodeId: this.ownerNodeId,
      generation: 1,
      profile: effectiveProfile,
      executionMode: effectiveExecutionMode,
      ...(effectiveWorkload ? { workload: effectiveWorkload } : {}),
      config,
    });

    // Tighten-only profile pinning: an unverified caller cannot substitute another
    // profile for an agent's configured sandbox profile (even on the same provider,
    // because network mode, credential volumes, and workspaceInclude can differ).
    if (agentProfile && input.askSandbox?.profile && input.askSandbox.profile !== agentProfile && !input.verifiedOperator) {
      throw new SandboxPolicyError(
        "sandbox_opt_out_refused",
        `Cannot override agent sandbox profile '${agentProfile}' with '${effectiveProfile}' without verified operator attribution.`,
      );
    }

    const health = await provider.health(config.context);
    if (!health.available) {
      throw new SandboxPolicyError(
        "sandbox_unavailable",
        `Sandbox provider '${provider.id}' is unavailable (${health.reason ?? "engine not ready"}). Local execution refused.`,
      );
    }

    this.assertRequirementsSatisfied(
      capabilities,
      input.agentSandbox?.require,
      input.askSandbox?.require,
    );

    // A non-isolating `host` profile never qualifies as `mode: "sandboxed"`.
    if (config.provider === "host" || capabilities.boundary.value === "none") {
      return {
        mode: "host",
        ...(input.executionMode || profileMode ? { executionMode: effectiveExecutionMode } : {}),
        ...(effectiveWorkload ? { workload: effectiveWorkload } : {}),
      };
    }

    return {
      mode: "sandboxed",
      profile: effectiveProfile,
      config,
      provider,
      capabilities,
      executionMode: effectiveExecutionMode,
      ...(effectiveWorkload ? { workload: effectiveWorkload } : {}),
    };
  }

  /**
   * Reconcile provider resources labelled for this node against `sandbox_leases`.
   *
   * Safety invariants:
   * - Never destroys a resource when the lease store is unavailable.
   * - Never destroys a resource whose cleanliness is `"dirty"` or `"unknown"`.
   * - Atomically fences (`claimForReclaim`) in SQLite BEFORE any provider stop/destroy.
   * - Marks active leases `lost` ONLY for provider/context pairs that were
   *   successfully enumerated in this pass.
   */
  async reclaim(options: { dryRun?: boolean } = {}): Promise<SandboxReclaimReport> {
    const dryRun = options.dryRun === true;
    const now = this.now();
    const candidates: SandboxReclaimCandidate[] = [];
    let applied = 0;

    const leases = this.store ? this.store.list({ ownerNodeId: this.ownerNodeId }) : [];
    const activeLeasesBeforeEnum = this.store ? this.store.listActive(this.ownerNodeId) : [];
    const destroyingLeasesBeforeEnum = this.store
      ? this.store.list({ ownerNodeId: this.ownerNodeId, states: ["destroying"] })
      : [];
    const reclaimingLeasesBeforeEnum = this.store
      ? this.store.list({ ownerNodeId: this.ownerNodeId, states: ["reclaiming"] })
      : [];
    const leaseById = new Map<string, SandboxLease>(leases.map((lease) => [lease.leaseId, lease]));
    const liveResourceIds = new Set<string>();
    const liveResourceLeaseIds = new Set<string>();
    const enumeratedContexts = new Set<string>();
    const enumeratedContextEntries: Array<{ provider: SandboxProvider; pinnedContext: string; ctxKey: string }> = [];
    const defaultPinnedContextByProvider = new Map<SandboxProviderId, string>();

    const leaseEffectiveContext = (lease: SandboxLease): string | undefined => {
      if (lease.context) return lease.context;
      // Never infer an OCI lease's creation context from today's mutable default or profile.
      if (lease.provider === "oci") return undefined;
      return defaultPinnedContextByProvider.get(lease.provider);
    };

    const leaseMatchesContext = (
      lease: SandboxLease,
      providerId: SandboxProviderId,
      pinnedContext: string,
    ): boolean => {
      if (lease.provider !== providerId || lease.ownerNodeId !== this.ownerNodeId) {
        return false;
      }
      const effective = leaseEffectiveContext(lease);
      return effective !== undefined && effective === pinnedContext;
    };

    const containerMatchesLeaseContext = (
      lease: SandboxLease,
      providerId: SandboxProviderId,
      pinnedContext: string,
      resourceId: string,
    ): boolean => {
      if (lease.provider !== providerId || lease.ownerNodeId !== this.ownerNodeId) {
        return false;
      }
      const effective = leaseEffectiveContext(lease);
      if (effective !== undefined) {
        return effective === pinnedContext;
      }
      // For legacy contextless OCI leases, only allow positive recovery when the
      // exact recorded container ID is directly observed in this inventory.
      return providerId === "oci" && Boolean(lease.resourceId) && lease.resourceId === resourceId;
    };

    const buildHandle = async (
      provider: SandboxProvider,
      resource: SandboxResourceRecord,
      lease: SandboxLease | undefined,
      pinnedContext: string,
    ): Promise<SandboxHandle> => ({
      leaseId: lease?.leaseId ?? resource.leaseId ?? resource.resourceId,
      provider: provider.id,
      resourceId: resource.resourceId,
      context: pinnedContext,
      ...(lease?.networkId ? { networkId: lease.networkId } : {}),
      ...(lease?.sidecarResourceId ? { sidecarResourceId: lease.sidecarResourceId } : {}),
      declared: lease?.declared ?? (await provider.describe({
        leaseId: resource.leaseId ?? resource.resourceId,
        ownerNodeId: this.ownerNodeId,
        generation: resource.generation ?? 1,
        profile: resource.profile ?? "unknown",
        config: { provider: provider.id, context: pinnedContext },
      })),
    });

    for (const provider of this.providers.values()) {
      if (provider.id === "host") continue;

      // Enumerate default context plus any non-default contexts recorded on profiles or leases for this provider.
      const contexts = new Set<string | undefined>([undefined]);
      for (const profile of Object.values(this.profiles)) {
        if (profile.provider === provider.id && profile.context) {
          contexts.add(profile.context);
        }
      }
      for (const lease of leases) {
        if (lease.provider === provider.id && lease.context) {
          contexts.add(lease.context);
        }
      }

      for (const queryContext of contexts) {
        const health = await provider.health(queryContext).catch(() => ({
          id: provider.id,
          available: false,
          checkedAt: now,
        }));
        if (!health.available) continue;
        // Resolve and pin the explicit engine context ONCE per query. If the provider
        // cannot pin an implicit default context, skip destructive recovery for that query.
        const pinnedContext = queryContext ?? ("engine" in health ? health.engine?.context?.trim() : undefined);
        if (!pinnedContext) continue;
        if (queryContext === undefined) {
          defaultPinnedContextByProvider.set(provider.id, pinnedContext);
        }
        const ctxKey = `${provider.id}:${pinnedContext}`;
        if (enumeratedContexts.has(ctxKey)) continue;

        let resources: SandboxResourceRecord[];
        try {
          resources = await provider.list({
            ownerNodeId: this.ownerNodeId,
            context: pinnedContext,
          });
        } catch {
          // Inventory failed — do NOT mark leases lost for this provider/context.
          continue;
        }
        enumeratedContexts.add(ctxKey);
        enumeratedContextEntries.push({ provider, pinnedContext, ctxKey });

        for (const resource of resources) {
          liveResourceIds.add(`${ctxKey}:${resource.resourceId}`);
          if (resource.leaseId) {
            liveResourceLeaseIds.add(`${ctxKey}:${resource.leaseId}`);
          }

          // Without an authoritative lease store, refuse all destructive reclamation.
          if (!this.store) {
            candidates.push({
              action: "preserve_unknown",
              provider: provider.id,
              leaseId: resource.leaseId,
              resourceId: resource.resourceId,
              reason: "lease store unavailable; refusing destructive reclamation",
            });
            continue;
          }

          // Re-read live lease state if absent from the pre-enumeration snapshot so a
          // sandbox created concurrently during `provider.list()` is never mistaken for an orphan.
          const lease = resource.leaseId
            ? (leaseById.get(resource.leaseId) ?? this.store.get(resource.leaseId) ?? undefined)
            : undefined;
          // Require matching provider, owner, and pinned context before inspecting or claiming.
          if (lease && !containerMatchesLeaseContext(lease, provider.id, pinnedContext, resource.resourceId)) {
            continue;
          }
          if (lease && lease.state === "orphaned_with_changes") {
            continue;
          }
          const isInProgressCleanup = lease?.state === "reclaiming" || lease?.state === "destroying";
          const isStaleReclaimClaim =
            isInProgressCleanup && now >= lease.lastHeartbeatAt + 60_000;
          if (lease && isInProgressCleanup && !isStaleReclaimClaim) {
            continue;
          }
          if (lease && lease.resourceId && lease.resourceId !== resource.resourceId) {
            candidates.push({
              action: "preserve_unknown",
              provider: provider.id,
              leaseId: resource.leaseId,
              resourceId: resource.resourceId,
              reason: "labelled resource ID does not match recorded lease resource; preserving",
            });
            continue;
          }
          if (lease && resource.generation !== undefined && resource.generation > lease.generation) {
            candidates.push({
              action: "preserve_unknown",
              provider: provider.id,
              leaseId: resource.leaseId,
              resourceId: resource.resourceId,
              reason: "resource generation is newer than recorded lease; preserving",
            });
            continue;
          }

          // Without a matching lease record, custody cannot be claimed atomically; preserve safely.
          if (!lease) {
            candidates.push({
              action: "preserve_unknown",
              provider: provider.id,
              leaseId: resource.leaseId,
              resourceId: resource.resourceId,
              reason: "labelled resource has no matching lease record; preserving without stopping",
            });
            continue;
          }

          const isExpired =
            now >= lease.expiresAt || now >= lease.lastHeartbeatAt + lease.idleTtlMs;
          const isTerminal =
            lease.state === "released" || lease.state === "failed" || lease.state === "lost";
          if (!isExpired && !isTerminal && !isStaleReclaimClaim) continue;

          const reason = isStaleReclaimClaim
            ? "stale reclaiming lease recovered after crash"
            : isExpired
              ? "lease exceeded idle TTL or max lifetime"
              : `lease is in terminal state '${lease.state}'`;

          // In dry-run mode, inspect without fencing or mutating provider state.
          if (dryRun) {
            if (lease.state === "destroying") {
              candidates.push({
                action: "destroy_clean",
                provider: provider.id,
                leaseId: resource.leaseId,
                resourceId: resource.resourceId,
                reason: "reconciling stale in-progress destruction",
              });
              continue;
            }
            const cleanliness = await this.inspectDirty(provider, resource, { ...lease, context: pinnedContext }).catch(() => "unknown" as const);
            if (cleanliness === "dirty") {
              candidates.push({
                action: "preserve_dirty",
                provider: provider.id,
                leaseId: resource.leaseId,
                resourceId: resource.resourceId,
                reason: `${reason}; uncaptured commits detected, keeping volume`,
              });
            } else if (cleanliness === "unknown") {
              candidates.push({
                action: "preserve_unknown",
                provider: provider.id,
                leaseId: resource.leaseId,
                resourceId: resource.resourceId,
                reason: `${reason}; workspace cleanliness unknown, preserving resource`,
              });
            } else {
              candidates.push({
                action: "destroy_clean",
                provider: provider.id,
                leaseId: resource.leaseId,
                resourceId: resource.resourceId,
                reason: `${reason}; verified clean workspace`,
              });
            }
            continue;
          }

          // Mutating pass: require an atomic DB claim BEFORE touching the provider,
          // persisting the positively observed engine context if not yet recorded.
          const claimedLease = this.store.claimForReclaim({
            leaseId: lease.leaseId,
            expectedGeneration: lease.generation,
            provider: provider.id,
            resourceId: resource.resourceId,
            context: pinnedContext,
            now: this.now(),
          });
          if (!claimedLease) {
            // Lease was rescued by a heartbeat or mutated concurrently; abort safely.
            continue;
          }

          const handle = await buildHandle(provider, resource, claimedLease, pinnedContext);
          let activeGeneration = claimedLease.generation;
          // Renew reclaiming/destroying claim across BOTH stop, inspect, destroy, AND final persistence
          // so a slow live reclaimer is never mistaken for a crashed daemon.
          const reclaimRenewTimer = setInterval(() => {
            this.store?.renewReclaimClaim(claimedLease.leaseId, activeGeneration, this.now());
          }, 10_000);

          try {
            // If we took over a stale `destroying` lease (destruction was already committed),
            // reconcile destruction directly — never declare an in-progress deletion as preserved.
            if (claimedLease.state === "destroying") {
              try {
                await provider.stop(handle, "reconcile_destroy").catch(() => undefined);
                await provider.destroy(handle, { keepVolumes: false });
                candidates.push({
                  action: "destroy_clean",
                  provider: provider.id,
                  leaseId: resource.leaseId,
                  resourceId: resource.resourceId,
                  reason: `${reason}; reconciled stale destruction`,
                });
                this.store.transition(claimedLease.leaseId, activeGeneration, {
                  state: "released",
                  bumpGeneration: true,
                  error: null,
                });
                applied += 1;
              } catch (error) {
                const detail = error instanceof Error ? error.message : String(error);
                candidates.push({
                  action: "cleanup_failed",
                  provider: provider.id,
                  leaseId: resource.leaseId,
                  resourceId: resource.resourceId,
                  reason: `${reason}; destroy reconciliation failed: ${detail}`,
                });
                try {
                  this.store.transition(claimedLease.leaseId, activeGeneration, {
                    state: "failed",
                    bumpGeneration: true,
                    error: `Reclaim destroy reconciliation failed (retryable): ${detail}`,
                  });
                } catch {
                  // Claim superseded concurrently.
                }
              }
              continue;
            }

            // Quiesce the resource before inspecting cleanliness; a failed stop must NEVER proceed to destroy.
            try {
              await provider.stop(handle, "reclaim_quiesce");
            } catch (error) {
              const detail = error instanceof Error ? error.message : String(error);
              candidates.push({
                action: "cleanup_failed",
                provider: provider.id,
                leaseId: resource.leaseId,
                resourceId: resource.resourceId,
                reason: `${reason}; quiesce stop failed, skipping destruction: ${detail}`,
              });
              try {
                this.store.transition(claimedLease.leaseId, activeGeneration, {
                  state: "failed",
                  bumpGeneration: true,
                  error: `Reclaim stop/quiesce failed (retryable): ${detail}`,
                });
              } catch {
                // Claim was superseded concurrently; abort safely.
              }
              continue;
            }

            const cleanliness = await this.inspectDirty(provider, resource, { ...claimedLease, context: pinnedContext })
              .catch(() => "unknown" as const);

            if (cleanliness === "dirty" || cleanliness === "unknown") {
              const isDirty = cleanliness === "dirty";
              candidates.push({
                action: isDirty ? "preserve_dirty" : "preserve_unknown",
                provider: provider.id,
                leaseId: resource.leaseId,
                resourceId: resource.resourceId,
                reason: isDirty
                  ? `${reason}; uncaptured commits detected, keeping volume`
                  : `${reason}; workspace cleanliness unknown, preserving resource`,
              });
              try {
                this.store.transition(claimedLease.leaseId, activeGeneration, {
                  state: "orphaned_with_changes",
                  bumpGeneration: true,
                  error: isDirty
                    ? "Orphaned sandbox has uncaptured commits; volume preserved for operator review."
                    : "Orphaned sandbox cleanliness could not be verified; resource preserved.",
                });
                applied += 1;
              } catch {
                // Claim was superseded concurrently.
              }
              continue;
            }

            // Re-fence exclusive ownership and mark `destroying` immediately before provider.destroy()
            // so a delayed reclaimer cannot destroy a resource taken over by a newer generation,
            // while renewal continues across provider.destroy() and final persistence.
            let fencedForDestroy: SandboxLease;
            try {
              fencedForDestroy = this.store.transition(claimedLease.leaseId, activeGeneration, {
                state: "destroying",
                bumpGeneration: true,
                lastHeartbeatAt: this.now(),
              });
              activeGeneration = fencedForDestroy.generation;
            } catch {
              continue;
            }

            try {
              await provider.destroy(handle, { keepVolumes: false });
              candidates.push({
                action: "destroy_clean",
                provider: provider.id,
                leaseId: resource.leaseId,
                resourceId: resource.resourceId,
                reason: `${reason}; verified clean workspace`,
              });
              this.store.transition(fencedForDestroy.leaseId, activeGeneration, {
                state: "released",
                bumpGeneration: true,
                error: null,
              });
              applied += 1;
            } catch (error) {
              const detail = error instanceof Error ? error.message : String(error);
              candidates.push({
                action: "cleanup_failed",
                provider: provider.id,
                leaseId: resource.leaseId,
                resourceId: resource.resourceId,
                reason: `${reason}; destroy failed: ${detail}`,
              });
              try {
                this.store.transition(fencedForDestroy.leaseId, activeGeneration, {
                  state: "failed",
                  bumpGeneration: true,
                  error: `Reclaim destroy failed (retryable): ${detail}`,
                });
              } catch {
                // Claim was superseded concurrently.
              }
            }
          } finally {
            clearInterval(reclaimRenewTimer);
          }
        }
      }
    }

    // Mark active DB leases `lost` ONLY from the pre-enumeration snapshot, only for
    // provider/context pairs that were successfully enumerated, and only when the
    // lease's revision and generation are unchanged since before enumeration.
    if (this.store) {
      for (const lease of activeLeasesBeforeEnum) {
        if (lease.provider === "host") continue;
        if (!lease.resourceId) continue;
        const leaseCtx = leaseEffectiveContext(lease);
        if (!leaseCtx) continue;
        const ctxKey = `${lease.provider}:${leaseCtx}`;
        if (!enumeratedContexts.has(ctxKey)) continue;
        const resKey = `${ctxKey}:${lease.resourceId}`;
        if (liveResourceIds.has(resKey)) continue;

        candidates.push({
          action: "mark_lost",
          provider: lease.provider,
          leaseId: lease.leaseId,
          resourceId: lease.resourceId,
          reason: "active lease has no backing provider resource",
        });
        if (!dryRun) {
          try {
            this.store.transition(lease.leaseId, lease.generation, {
              expectedRevision: lease.revision,
              state: "lost",
              bumpGeneration: true,
              error: "Backing sandbox resource disappeared before release.",
            });
            applied += 1;
          } catch {
            // Generation or revision changed concurrently; skip safely.
          }
        }
      }

      // Reconcile stale `destroying` leases whose backing resource is already gone
      // (e.g. daemon crashed after provider deletion and before persisting `released`).
      for (const lease of destroyingLeasesBeforeEnum) {
        if (lease.provider === "host") continue;
        if (!lease.resourceId) continue;
        const leaseCtx = leaseEffectiveContext(lease);
        if (!leaseCtx) continue;
        const ctxKey = `${lease.provider}:${leaseCtx}`;
        if (!enumeratedContexts.has(ctxKey)) continue;
        const resKey = `${ctxKey}:${lease.resourceId}`;
        if (liveResourceIds.has(resKey)) continue;
        if (now < lease.lastHeartbeatAt + 60_000) continue;

        candidates.push({
          action: "destroy_clean",
          provider: lease.provider,
          leaseId: lease.leaseId,
          resourceId: lease.resourceId,
          reason: "stale destroying lease has no remaining backing resource; finalizing release",
        });
        if (!dryRun) {
          // Atomically claim the stale `destroying` lease BEFORE any auxiliary deletion.
          const claimedDestroy = this.store.claimForReclaim({
            leaseId: lease.leaseId,
            expectedGeneration: lease.generation,
            provider: lease.provider,
            resourceId: lease.resourceId,
            context: leaseCtx,
            now: this.now(),
          });
          if (!claimedDestroy) {
            continue;
          }
          const provider = this.providers.get(lease.provider);
          if (provider && (lease.networkId || lease.sidecarResourceId)) {
            const handle: SandboxHandle = {
              leaseId: lease.leaseId,
              provider: lease.provider,
              resourceId: lease.resourceId,
              context: leaseCtx,
              ...(lease.networkId ? { networkId: lease.networkId } : {}),
              ...(lease.sidecarResourceId ? { sidecarResourceId: lease.sidecarResourceId } : {}),
              declared: lease.declared,
            };
            try {
              await provider.destroy(handle, { keepVolumes: false });
            } catch (error) {
              const detail = error instanceof Error ? error.message : String(error);
              candidates[candidates.length - 1] = {
                action: "cleanup_failed",
                provider: lease.provider,
                leaseId: lease.leaseId,
                resourceId: lease.resourceId,
                reason: `stale destroying lease auxiliary cleanup failed: ${detail}`,
              };
              // Retain `destroying` state on transient auxiliary failure so a subsequent
              // reclaim pass retries cleanup and transitions to `released`.
              try {
                this.store.transition(claimedDestroy.leaseId, claimedDestroy.generation, {
                  state: "destroying",
                  bumpGeneration: true,
                  error: `Destroy finalization failed (retryable): ${detail}`,
                });
              } catch {
                // Concurrent update; skip safely.
              }
              continue;
            }
          }
          try {
            this.store.transition(claimedDestroy.leaseId, claimedDestroy.generation, {
              state: "released",
              bumpGeneration: true,
              error: null,
            });
            applied += 1;
          } catch {
            // Generation or revision changed concurrently; skip safely.
          }
        }
      }
    }

    // Reconcile generation-labelled orphaned networks (for example after a crash
    // between `network create --internal` and persisting `networkId` on the lease),
    // strictly reusing the pinned `(provider, pinnedContext)` pairs enumerated above.
    const enumeratedNetworkContexts = new Set<string>();
    const liveNetworkIds = new Set<string>();
    const liveNetworkLeaseIds = new Set<string>();
    if (this.store) {
      for (const { provider, pinnedContext, ctxKey } of enumeratedContextEntries) {
        if (!provider.listNetworks || !provider.destroyNetwork) continue;
        let networks;
        try {
          networks = await provider.listNetworks({
            ownerNodeId: this.ownerNodeId,
            context: pinnedContext,
          });
        } catch {
          continue;
        }
        enumeratedNetworkContexts.add(ctxKey);
        for (const net of networks) {
          liveNetworkIds.add(`${ctxKey}:${net.networkId}`);
          if (net.leaseId) {
            liveNetworkLeaseIds.add(`${ctxKey}:${net.leaseId}`);
          }
          // Require complete matching ownership labels before considering any network.
          if (
            net.ownerNodeId !== this.ownerNodeId
            || !net.leaseId
            || typeof net.generation !== "number"
            || !Number.isInteger(net.generation)
            || net.generation < 1
          ) {
            continue;
          }
          // Refuse removal unless the provider verified zero attached endpoints and
          // container enumeration found no live container for this lease in this context.
          if (net.attachedEndpoints !== 0) {
            continue;
          }
          if (liveResourceLeaseIds.has(`${ctxKey}:${net.leaseId}`)) {
            continue;
          }

          const liveLease = this.store.get(net.leaseId) ?? undefined;
          const preEnumLease = leaseById.get(net.leaseId);

          // If a lease record exists, require matching provider, owner, and pinned context.
          // Ambiguous cross-context matches are preserved untouched.
          if (liveLease && !leaseMatchesContext(liveLease, provider.id, pinnedContext)) {
            continue;
          }

          const isTerminalLease =
            Boolean(liveLease)
            && (liveLease!.state === "released" || liveLease!.state === "failed" || liveLease!.state === "lost");

          // Recover an expired `provisioning` (or stale network-only `reclaiming`) lease that
          // crashed after `network create` and before completing creation or finalization.
          const isRecoverableProvisioningCrash =
            Boolean(liveLease)
            && Boolean(preEnumLease)
            && !liveLease!.resourceId
            && !preEnumLease!.resourceId
            && liveLease!.generation === preEnumLease!.generation
            && liveLease!.revision === preEnumLease!.revision
            && (
              (
                liveLease!.state === "provisioning"
                && preEnumLease!.state === "provisioning"
                && !liveLease!.networkId
                && !preEnumLease!.networkId
                && net.generation === liveLease!.generation
                && now >= Math.max(liveLease!.expiresAt, liveLease!.lastHeartbeatAt + 60_000)
              )
              || (
                liveLease!.state === "reclaiming"
                && preEnumLease!.state === "reclaiming"
                && (!liveLease!.networkId || liveLease!.networkId === net.networkId)
                && net.generation <= liveLease!.generation
                && now >= liveLease!.lastHeartbeatAt + 60_000
              )
            );

          // Always preserve a network explicitly recorded on any other nonterminal lease.
          if (liveLease && !isTerminalLease && !isRecoverableProvisioningCrash && liveLease.networkId === net.networkId) {
            continue;
          }

          if (liveLease && !isTerminalLease && !isRecoverableProvisioningCrash) {
            continue;
          }

          const candidate: SandboxReclaimCandidate = {
            action: "destroy_clean",
            provider: provider.id,
            leaseId: net.leaseId,
            resourceId: net.networkId,
            reason: isRecoverableProvisioningCrash
              ? `expired ${liveLease!.state} lease has orphaned sandbox network and no live containers`
              : liveLease
                ? `orphaned sandbox network for terminal lease (${liveLease.state})`
                : "orphaned sandbox network with no matching lease record",
          };
          candidates.push(candidate);
          if (!dryRun) {
            let claimedLease: SandboxLease | undefined;
            if (isRecoverableProvisioningCrash && liveLease) {
              try {
                claimedLease = this.store.transition(liveLease.leaseId, liveLease.generation, {
                  expectedRevision: liveLease.revision,
                  state: "reclaiming",
                  bumpGeneration: true,
                  lastHeartbeatAt: this.now(),
                  networkId: net.networkId,
                  context: pinnedContext,
                  error: "Reclaiming orphaned network from expired provisioning lease.",
                });
              } catch {
                // Provisioner concurrently advanced or updated the lease; skip safely.
                candidates.pop();
                continue;
              }
            }
            try {
              await provider.destroyNetwork(net.networkId, pinnedContext);
              if (claimedLease) {
                try {
                  this.store.transition(claimedLease.leaseId, claimedLease.generation, {
                    state: "failed",
                    bumpGeneration: true,
                    error: "Provisioning expired before sandbox creation completed; orphaned network removed.",
                  });
                } catch {
                  // Generation changed concurrently; network is already gone.
                }
              }
              applied += 1;
            } catch (error) {
              candidate.action = "cleanup_failed";
              candidate.reason = `orphaned sandbox network removal failed: ${error instanceof Error ? error.message : String(error)}`;
            }
          }
        }
      }

      // Finalize stale network-only `reclaiming` leases whose backing network is already
      // verified absent in the matching pinned provider/context (for example after a crash
      // immediately after `destroyNetwork` and before persisting `failed`).
      for (const lease of reclaimingLeasesBeforeEnum) {
        if (lease.provider === "host" || lease.resourceId) continue;
        if (now < lease.lastHeartbeatAt + 60_000) continue;

        const leaseCtx = leaseEffectiveContext(lease);
        if (!leaseCtx) continue;
        const ctxKey = `${lease.provider}:${leaseCtx}`;
        if (!enumeratedContexts.has(ctxKey) || !enumeratedNetworkContexts.has(ctxKey)) continue;
        if (liveResourceLeaseIds.has(`${ctxKey}:${lease.leaseId}`)) continue;
        if (lease.networkId && liveNetworkIds.has(`${ctxKey}:${lease.networkId}`)) continue;
        if (!lease.networkId && liveNetworkLeaseIds.has(`${ctxKey}:${lease.leaseId}`)) continue;

        const current = this.store.get(lease.leaseId);
        if (
          !current
          || current.state !== "reclaiming"
          || current.resourceId
          || current.generation !== lease.generation
          || current.revision !== lease.revision
        ) {
          continue;
        }

        candidates.push({
          action: "destroy_clean",
          provider: lease.provider,
          leaseId: lease.leaseId,
          resourceId: lease.networkId ?? lease.leaseId,
          reason: "stale reclaiming lease has no remaining backing network; finalizing failed state",
        });
        if (!dryRun) {
          try {
            this.store.transition(lease.leaseId, lease.generation, {
              expectedRevision: lease.revision,
              state: "failed",
              bumpGeneration: true,
              error: "Provisioning expired before sandbox creation completed; orphaned network removed.",
            });
            applied += 1;
          } catch {
            // Generation or revision changed concurrently; skip safely.
          }
        }
      }
    }

    return {
      dryRun,
      ownerNodeId: this.ownerNodeId,
      candidates,
      applied,
    };
  }
}

export function defaultSandboxLeaseDbPath(supportDir?: string): string {
  const base = supportDir ?? join(process.env.OPENSCOUT_HOME?.trim() || join(homedir(), ".openscout"), "state");
  return join(base, "sandbox-leases.sqlite");
}

export function createDefaultSandboxLease(input: {
  leaseId: string;
  provider: SandboxProviderId;
  profile: string;
  ownerNodeId: string;
  declared: SandboxCapabilities;
  baseCommit: string;
  branch: string;
  config?: SandboxProfileConfig;
  now?: number;
}): SandboxLease {
  const now = input.now ?? Date.now();
  const idleTtlMs = input.config?.idleTtlMs ?? SANDBOX_DEFAULTS.idleTtlMs;
  const maxLifetimeMs = input.config?.maxLifetimeMs ?? SANDBOX_DEFAULTS.maxLifetimeMs;
  return {
    leaseId: input.leaseId,
    provider: input.provider,
    profile: input.profile,
    ownerNodeId: input.ownerNodeId,
    ...(input.config?.context ? { context: input.config.context } : {}),
    state: "requested",
    generation: 1,
    revision: 1,
    createdAt: now,
    lastHeartbeatAt: now,
    idleTtlMs,
    maxLifetimeMs,
    expiresAt: now + Math.min(idleTtlMs, maxLifetimeMs),
    declared: input.declared,
    workspace: {
      mode: "copy_in",
      baseCommit: input.baseCommit,
      branch: input.branch,
    },
  };
}
