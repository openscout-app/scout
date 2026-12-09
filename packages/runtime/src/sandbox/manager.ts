/**
 * SandboxManager: provider registry, profile resolution, fail-closed requirement
 * checking, tighten-only precedence, and safe orphan reclamation.
 */

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  isSandboxProviderId,
  matchSandboxRequirements,
  SANDBOX_DEFAULTS,
  type SandboxCapabilities,
  type SandboxLease,
  type SandboxProfileConfig,
  type SandboxProvider,
  type SandboxProviderHealth,
  type SandboxProviderId,
  type SandboxRequest,
  type SandboxRequirement,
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
      | "sandbox_opt_out_refused",
    message: string,
    readonly unmetFields: string[] = [],
  ) {
    super(message);
    this.name = "SandboxPolicyError";
  }
}

export type SandboxReclaimCandidate = {
  action: "mark_lost" | "destroy_clean" | "preserve_dirty";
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
) => Promise<boolean>;

export type SandboxManagerOptions = {
  ownerNodeId: string;
  store?: SandboxLeaseStore;
  providers?: readonly SandboxProvider[];
  profiles?: Record<string, SandboxProfileConfig>;
  inspectDirty?: DirtyResourceInspector;
  now?: () => number;
};

/**
 * Load host-level sandbox profiles from `~/.openscout/config.json` (under `sandbox.profiles`)
 * and optional project/agent `bindings.local.json` (under `sandboxProfiles`).
 */
export function loadSandboxProfiles(options: {
  configPath?: string;
  bindingsPath?: string;
} = {}): Record<string, SandboxProfileConfig> {
  const result: Record<string, SandboxProfileConfig> = {};
  const homeDir = process.env.OPENSCOUT_HOME?.trim() || join(homedir(), ".openscout");
  const configPath = options.configPath ?? join(homeDir, "config.json");

  const readJson = (filePath: string): Record<string, unknown> | null => {
    if (!existsSync(filePath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(filePath, "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };

  const mergeProfiles = (raw: unknown): void => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    for (const [name, entry] of Object.entries(raw as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
      const obj = entry as Record<string, unknown>;
      if (!isSandboxProviderId(obj.provider)) continue;
      result[name] = obj as unknown as SandboxProfileConfig;
    }
  };

  const hostConfig = readJson(configPath);
  if (hostConfig?.sandbox && typeof hostConfig.sandbox === "object") {
    mergeProfiles((hostConfig.sandbox as Record<string, unknown>).profiles);
  }

  if (options.bindingsPath) {
    const bindings = readJson(options.bindingsPath);
    mergeProfiles(bindings?.sandboxProfiles);
  }

  return result;
}

function mergeRequirements(
  base?: SandboxRequirement,
  override?: SandboxRequirement,
): SandboxRequirement | undefined {
  if (!base && !override) return undefined;
  const merged: SandboxRequirement = { ...(base ?? {}) };
  if (!override) return merged;

  if (override.boundary && override.boundary.length > 0) {
    merged.boundary = merged.boundary
      ? merged.boundary.filter((item) => override.boundary!.includes(item))
      : [...override.boundary];
  }
  if (override.sharedKernelWithHost === false) merged.sharedKernelWithHost = false;
  if (override.filesystem !== undefined) merged.filesystem = override.filesystem;
  if (override.network !== undefined) merged.network = override.network;
  if (override.hostLoopbackReachable === false) merged.hostLoopbackReachable = false;
  if (override.lanReachable === false) merged.lanReachable = false;
  if (override.tailnetReachable === false) merged.tailnetReachable = false;
  if (override.credentials && override.credentials.length > 0) {
    merged.credentials = merged.credentials
      ? merged.credentials.filter((item) => override.credentials!.includes(item))
      : [...override.credentials];
  }
  if (override.gui !== undefined) merged.gui = override.gui;
  if (override.ports === true) merged.ports = true;
  return merged;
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
    this.profiles = { ...(options.profiles ?? {}) };
    this.inspectDirty = options.inspectDirty ?? (async () => false);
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

  /**
   * Resolve effective sandbox selection and enforce tighten-only precedence and
   * fail-closed checks before creating a lease or starting a session.
   */
  async resolveAndValidate(input: {
    askSandbox?: SandboxRequest;
    agentSandbox?: SandboxRequest;
    verifiedOperator?: boolean;
  }): Promise<
    | { mode: "host" }
    | {
        mode: "sandboxed";
        profile: string;
        config: SandboxProfileConfig;
        provider: SandboxProvider;
        capabilities: SandboxCapabilities;
      }
  > {
    const agentRequiresSandbox = Boolean(
      input.agentSandbox?.profile && input.agentSandbox.profile !== "none",
    );

    // Tighten-only rule: opting out of an agent-required sandbox requires verified operator proof.
    if (input.askSandbox?.profile === "none") {
      if (agentRequiresSandbox && !input.verifiedOperator) {
        throw new SandboxPolicyError(
          "sandbox_opt_out_refused",
          "Cannot disable sandbox (--sandbox none) on an agent that requires a sandbox without verified operator attribution.",
        );
      }
      return { mode: "host" };
    }

    const effectiveProfile = input.askSandbox?.profile ?? input.agentSandbox?.profile;
    if (!effectiveProfile) {
      return { mode: "host" };
    }

    const config = this.profiles[effectiveProfile];
    if (!config) {
      throw new SandboxPolicyError(
        "sandbox_profile_unknown",
        `Sandbox profile '${effectiveProfile}' is not configured on this host. Local execution refused.`,
      );
    }

    const provider = this.providers.get(config.provider);
    if (!provider) {
      throw new SandboxPolicyError(
        "sandbox_provider_unknown",
        `Sandbox provider '${config.provider}' is not registered on this host. Local execution refused.`,
      );
    }

    const health = await provider.health();
    if (!health.available) {
      throw new SandboxPolicyError(
        "sandbox_unavailable",
        `Sandbox provider '${provider.id}' is unavailable (${health.reason ?? "engine not ready"}). Local execution refused.`,
      );
    }

    const capabilities = await provider.describe({
      leaseId: "validate-preview",
      ownerNodeId: this.ownerNodeId,
      generation: 1,
      profile: effectiveProfile,
      config,
    });

    const effectiveRequire = mergeRequirements(
      input.agentSandbox?.require,
      input.askSandbox?.require,
    );
    const match = matchSandboxRequirements(capabilities, effectiveRequire);
    if (!match.ok) {
      throw new SandboxPolicyError(
        "sandbox_requirement_unmet",
        `sandbox_requirement_unmet: ${match.unmet.join(", ")}`,
        match.unmet,
      );
    }

    return {
      mode: "sandboxed",
      profile: effectiveProfile,
      config,
      provider,
      capabilities,
    };
  }

  /**
   * Reconcile provider resources labelled for this node against `sandbox_leases`.
   * Never deletes a resource containing uncaptured commits (`orphaned_with_changes`).
   */
  async reclaim(options: { dryRun?: boolean } = {}): Promise<SandboxReclaimReport> {
    const dryRun = options.dryRun === true;
    const now = this.now();
    const candidates: SandboxReclaimCandidate[] = [];
    let applied = 0;

    const leases = this.store ? this.store.list({ ownerNodeId: this.ownerNodeId }) : [];
    const leaseById = new Map<string, SandboxLease>(leases.map((lease) => [lease.leaseId, lease]));
    const liveResourceIds = new Set<string>();

    for (const provider of this.providers.values()) {
      if (provider.id === "host") continue;
      const health = await provider.health();
      if (!health.available) continue;
      const resources = await provider.list({ ownerNodeId: this.ownerNodeId });

      for (const resource of resources) {
        liveResourceIds.add(`${provider.id}:${resource.resourceId}`);
        const lease = resource.leaseId ? leaseById.get(resource.leaseId) : undefined;
        const isExpired =
          lease !== undefined
          && (now >= lease.expiresAt || now >= lease.lastHeartbeatAt + lease.idleTtlMs);
        const isTerminal =
          lease !== undefined
          && (lease.state === "released" || lease.state === "failed" || lease.state === "lost");
        const isOrphan = !lease || isExpired || isTerminal;
        if (!isOrphan) continue;

        const dirty = await this.inspectDirty(provider, resource);
        const reason = !lease
          ? "labelled resource has no matching lease"
          : isExpired
            ? "lease exceeded idle TTL or max lifetime"
            : `lease is in terminal state '${lease.state}'`;

        if (dirty) {
          candidates.push({
            action: "preserve_dirty",
            provider: provider.id,
            leaseId: resource.leaseId,
            resourceId: resource.resourceId,
            reason: `${reason}; uncaptured commits detected, keeping volume`,
          });
          if (!dryRun) {
            await provider.stop(
              {
                leaseId: resource.leaseId ?? resource.resourceId,
                provider: provider.id,
                resourceId: resource.resourceId,
                declared: lease?.declared ?? (await provider.describe({
                  leaseId: resource.leaseId ?? resource.resourceId,
                  ownerNodeId: this.ownerNodeId,
                  generation: resource.generation ?? 1,
                  profile: resource.profile ?? "unknown",
                  config: { provider: provider.id },
                })),
              },
              "reclaim_dirty",
            );
            if (lease && this.store) {
              this.store.transition(lease.leaseId, lease.generation, {
                state: "orphaned_with_changes",
                bumpGeneration: true,
                error: "Orphaned sandbox has uncaptured commits; volume preserved for operator review.",
              });
            }
            applied += 1;
          }
        } else {
          candidates.push({
            action: "destroy_clean",
            provider: provider.id,
            leaseId: resource.leaseId,
            resourceId: resource.resourceId,
            reason: `${reason}; clean workspace`,
          });
          if (!dryRun) {
            const handle = {
              leaseId: resource.leaseId ?? resource.resourceId,
              provider: provider.id,
              resourceId: resource.resourceId,
              declared: lease?.declared ?? (await provider.describe({
                leaseId: resource.leaseId ?? resource.resourceId,
                ownerNodeId: this.ownerNodeId,
                generation: resource.generation ?? 1,
                profile: resource.profile ?? "unknown",
                config: { provider: provider.id },
              })),
            };
            await provider.stop(handle, "reclaim_clean").catch(() => undefined);
            await provider.destroy(handle, { keepVolumes: false });
            if (lease && this.store && lease.state !== "released") {
              this.store.transition(lease.leaseId, lease.generation, {
                state: "released",
                bumpGeneration: true,
              });
            }
            applied += 1;
          }
        }
      }
    }

    // Any active DB lease whose backing resource is gone becomes `lost`.
    if (this.store) {
      for (const lease of this.store.listActive(this.ownerNodeId)) {
        if (lease.provider === "host") continue;
        if (!lease.resourceId) continue;
        const key = `${lease.provider}:${lease.resourceId}`;
        if (liveResourceIds.has(key)) continue;
        candidates.push({
          action: "mark_lost",
          provider: lease.provider,
          leaseId: lease.leaseId,
          resourceId: lease.resourceId,
          reason: "active lease has no backing provider resource",
        });
        if (!dryRun) {
          this.store.transition(lease.leaseId, lease.generation, {
            state: "lost",
            bumpGeneration: true,
            error: "Backing sandbox resource disappeared before release.",
          });
          applied += 1;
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
    state: "requested",
    generation: 1,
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
