/**
 * Host daemon wiring for the per-lease OCI sandbox egress/auth/WAG sidecar.
 *
 * Bridges `OciSandboxProvider`'s `egressSidecar.prepareAuthBridge` hook to a
 * live per-lease `SandboxEgressSidecar` bound to a private `0600` Unix domain
 * socket under `<supportDir>/sandbox-bridges/<leaseId>/auth.sock` (mode `0700`
 * parent directory, outside any sandbox-visible harness-home directory).
 */

import { existsSync, readFileSync } from "node:fs";
import { chmod, lstat, mkdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

import type { SandboxSpec } from "@openscout/protocol";

import type { WorkloadSigningKeyStoreOptions } from "../workload-grant.js";
import {
  createWorkloadGrantMinter,
  defaultOpenScoutConfigPath,
  loadHostedWagConfig,
  resolveOrCreateAgentWorkloadId,
  resolveOrCreateWorkloadSubjectId,
  type HostedWagConfig,
} from "../workload-grant-client.js";
import { SandboxEgressSidecar, type SandboxEgressSidecarOptions } from "./egress-sidecar.js";
import {
  validateOciEgressSidecarImageRef,
  type OciEgressAuthBridge,
  type OciEgressSidecarConfig,
} from "./providers/oci.js";

const DEFAULT_SIDECAR_LISTEN_PORT = 18080;

/**
 * Host env var names and prefixes that MUST NEVER be injected into proxied
 * upstream HTTP headers even if a profile's `proxiedRoutes` names them.
 */
const DENIED_PROXIED_ENV_PREFIXES = [
  "OPENSCOUT_",
  "SCOUT_",
  "AWS_",
  "SSH_",
  "GPG_",
] as const;

const DENIED_PROXIED_ENV_EXACT = new Set([
  "HOME",
  "USER",
  "PATH",
  "SHELL",
  "TMPDIR",
  "NODE_OPTIONS",
  "BUN_OPTIONS",
  "LD_PRELOAD",
  "DYLD_INSERT_LIBRARIES",
]);

export type DaemonSandboxSidecarSettings = {
  image: string;
  listenPort: number;
};

export type CreateDaemonOciEgressSidecarOptions = {
  /** OCI image ref for the egress sidecar container (digest-pinned recommended). */
  image: string;
  /** Container-internal proxy listen port (default: 18080). */
  listenPort?: number;
  /**
   * Host directory where per-lease `0700` bridge socket directories are created.
   * Must NEVER be inside any sandbox-visible `harnessHomeHostDir`.
   */
  bridgeRootDir: string;
  /** Local runtime WAG issuer URL (e.g. `http://127.0.0.1:43110`) for local/tailnet MCP targets. */
  localWagIssuerUrl?: string;
  /** Host config file path for reading `wag` hosted issuer settings. */
  configPath?: string;
  /** Host env vars used strictly for explicitly declared `proxiedRoutes` header secrets & hosted WAG delegation token. */
  env?: NodeJS.ProcessEnv;
  /** Optional location options for local WAG signing key set & agent workload IDs. */
  identityLocation?: WorkloadSigningKeyStoreOptions;
  /** Optional map from `spec.leaseId` -> agent identifier (defaults to `spec.profile`). */
  resolveAgentId?: (spec: SandboxSpec) => string;
  /** Injectable fetch for hosted WAG assertion requests (tests). */
  fetchImpl?: typeof fetch;
  /** Injectable DNS lookup for `SandboxEgressSidecar` (tests). */
  dnsLookup?: SandboxEgressSidecarOptions["dnsLookup"];
};

export function validateSandboxSidecarImageRef(raw: unknown): string | undefined {
  return validateOciEgressSidecarImageRef(raw);
}

export function isAllowedProxiedHostEnvVar(
  envVar: string,
  options: { extraDenied?: Iterable<string> } = {},
): boolean {
  const trimmed = envVar.trim();
  if (!/^[A-Z_][A-Z0-9_]{0,127}$/.test(trimmed)) return false;
  if (DENIED_PROXIED_ENV_EXACT.has(trimmed)) return false;
  if (options.extraDenied) {
    for (const denied of options.extraDenied) {
      if (trimmed === denied.trim()) return false;
    }
  }
  for (const prefix of DENIED_PROXIED_ENV_PREFIXES) {
    if (trimmed.startsWith(prefix)) return false;
  }
  return true;
}

/**
 * Resolve a host env var for a `mode: "header"` proxied route. Fails closed
 * whenever host WAG config failed validation or the variable matches the
 * configured delegation token env name or static denylist.
 */
export function resolveDaemonProxiedHostSecret(
  envVar: string,
  env: NodeJS.ProcessEnv,
  hostedWag: HostedWagConfig,
): string | undefined {
  if (hostedWag.error) {
    return undefined;
  }
  if (!isAllowedProxiedHostEnvVar(envVar, { extraDenied: [hostedWag.delegationTokenEnv] })) {
    return undefined;
  }
  const value = env[envVar];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * Load optional egress sidecar image configuration from the trusted host config
 * (`~/.openscout/config.json` under `sandbox.egressSidecarImage`) or
 * `OPENSCOUT_SANDBOX_SIDECAR_IMAGE`. Returns `undefined` when unconfigured so
 * OCI sandboxes fail closed on `egress_allowlist` / `proxied` profiles.
 */
export function loadDaemonSandboxSidecarSettings(options: {
  configPath?: string;
  env?: NodeJS.ProcessEnv;
} = {}): DaemonSandboxSidecarSettings | undefined {
  const env = options.env ?? process.env;
  const configPath = options.configPath ?? defaultOpenScoutConfigPath(env);
  let image = validateSandboxSidecarImageRef(env.OPENSCOUT_SANDBOX_SIDECAR_IMAGE);
  let listenPort = DEFAULT_SIDECAR_LISTEN_PORT;

  if (existsSync(configPath)) {
    try {
      const parsed = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const sandbox = (parsed as Record<string, unknown>).sandbox;
        if (sandbox && typeof sandbox === "object" && !Array.isArray(sandbox)) {
          const rec = sandbox as Record<string, unknown>;
          if (!image) {
            image = validateSandboxSidecarImageRef(rec.egressSidecarImage);
          }
          if (
            typeof rec.egressSidecarListenPort === "number"
            && Number.isInteger(rec.egressSidecarListenPort)
            && rec.egressSidecarListenPort >= 1024
            && rec.egressSidecarListenPort <= 65535
          ) {
            listenPort = rec.egressSidecarListenPort;
          }
        }
      }
    } catch {
      // Fail closed on unreadable/malformed host config.
      return undefined;
    }
  }

  if (!image) return undefined;
  return { image, listenPort };
}

function sanitizeLeaseDirToken(leaseId: string): string {
  const cleaned = leaseId.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
  if (!cleaned || cleaned === "." || cleaned === "..") {
    throw new Error(`Invalid sandbox leaseId for bridge directory: ${leaseId}`);
  }
  return cleaned;
}

/**
 * Build an `OciEgressSidecarConfig` suitable for `new OciSandboxProvider(...)`
 * that starts a real host-side `SandboxEgressSidecar` per lease, wired to:
 * - domain allowlist enforcement (`spec.config.egress`),
 * - host header secret injection (`spec.config.proxiedRoutes` mode `"header"`),
 * - local or hosted `id.openscout.app` WAG assertion minting (`mode: "wag"`),
 * - immediate credential revocation + socket directory cleanup on `stop()`.
 */
export function createDaemonOciEgressSidecar(
  options: CreateDaemonOciEgressSidecarOptions,
): OciEgressSidecarConfig {
  const image = validateSandboxSidecarImageRef(options.image);
  if (!image) {
    throw new Error(`Invalid sandbox egress sidecar image ref: ${options.image}`);
  }
  const listenPort = options.listenPort ?? DEFAULT_SIDECAR_LISTEN_PORT;
  if (!Number.isInteger(listenPort) || listenPort < 1024 || listenPort > 65535) {
    throw new Error(`Invalid sandbox egress sidecar listen port: ${listenPort}`);
  }
  const env = options.env ?? process.env;
  const bridgeRoot = resolve(options.bridgeRootDir);

  return {
    image,
    listenPort,
    prepareAuthBridge: async (spec: SandboxSpec): Promise<OciEgressAuthBridge> => {
      // Validate bridge root BEFORE mutating permissions; refuse symlinks, non-directories, or foreign UIDs.
      const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
      if (existsSync(bridgeRoot)) {
        const rootStat = await lstat(bridgeRoot);
        if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
          throw new Error(`Refusing non-directory or symlinked sandbox bridge root: ${bridgeRoot}`);
        }
        if (currentUid !== undefined && rootStat.uid !== currentUid) {
          throw new Error(`Refusing sandbox bridge root owned by another UID: ${bridgeRoot}`);
        }
      } else {
        await mkdir(bridgeRoot, { recursive: true, mode: 0o700 });
        const rootStat = await lstat(bridgeRoot);
        if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
          throw new Error(`Refusing non-directory or symlinked sandbox bridge root: ${bridgeRoot}`);
        }
      }
      if (process.platform !== "win32") {
        await chmod(bridgeRoot, 0o700);
      }

      const hostedWag = loadHostedWagConfig({ configPath: options.configPath, env });
      const hasWagRoute = (spec.config.proxiedRoutes ?? []).some((route) => route.auth.mode === "wag");
      let mintWorkloadGrant: SandboxEgressSidecarOptions["mintWorkloadGrant"];
      if (hasWagRoute) {
        if (spec.executionMode !== "workload") {
          throw new Error(
            `Refusing WAG proxied sandbox route for lease ${spec.leaseId}: executionMode must be 'workload' (got '${spec.executionMode ?? "undefined"}').`,
          );
        }
        if (hostedWag.error) {
          throw new Error(`Invalid host WAG configuration: ${hostedWag.error}`);
        }
        const pinnedWorkload = spec.config.workload?.trim() || undefined;
        const requestedWorkload = spec.workload?.trim() || undefined;
        if (pinnedWorkload && requestedWorkload && pinnedWorkload !== requestedWorkload) {
          throw new Error(
            `Refusing WAG proxied sandbox route for lease ${spec.leaseId}: spec workload '${requestedWorkload}' conflicts with profile workload '${pinnedWorkload}'.`,
          );
        }
        const effectiveWorkload = pinnedWorkload ?? requestedWorkload;
        let workloadId: string;
        let subjectNickname: string;
        if (effectiveWorkload) {
          workloadId = resolveOrCreateWorkloadSubjectId(effectiveWorkload, options.identityLocation).workloadId;
          subjectNickname = effectiveWorkload;
        } else {
          const trustedAgentId = (options.resolveAgentId?.(spec) ?? spec.agentId ?? "").trim();
          if (!trustedAgentId) {
            throw new Error(
              `Refusing WAG proxied sandbox route for lease ${spec.leaseId}: workload slug or trusted agentId is required to derive a wl_... subject.`,
            );
          }
          workloadId = resolveOrCreateAgentWorkloadId(trustedAgentId, options.identityLocation).workloadId;
          subjectNickname = trustedAgentId;
        }
        mintWorkloadGrant = createWorkloadGrantMinter({
          subject: workloadId,
          mode: "auto",
          localIssuerUrl: options.localWagIssuerUrl,
          hostedIssuerUrl: hostedWag.hostedIssuer,
          hostedDelegationToken: hostedWag.delegationToken,
          identityLocation: options.identityLocation,
          nickname: subjectNickname,
          fetchImpl: options.fetchImpl,
        });
      }

      // Create the per-lease bridge directory EXCLUSIVELY so a duplicate/racing preparation
      // or planted symlink fails closed without modifying or deleting an existing live bridge.
      const leaseDir = join(bridgeRoot, `${sanitizeLeaseDirToken(spec.leaseId)}-g${spec.generation}`);
      let createdLeaseDir = false;
      await mkdir(leaseDir, { recursive: false, mode: 0o700 });
      createdLeaseDir = true;

      try {
        if (process.platform !== "win32") {
          await chmod(leaseDir, 0o700);
          const st = await lstat(leaseDir);
          if (
            st.isSymbolicLink()
            || !st.isDirectory()
            || (st.mode & 0o777) !== 0o700
            || (currentUid !== undefined && st.uid !== currentUid)
          ) {
            throw new Error(`Unsafe sandbox bridge socket directory: ${leaseDir}`);
          }
        }

        const hostSocketPath = join(leaseDir, "auth.sock");
        const sidecar = new SandboxEgressSidecar({
          leaseId: spec.leaseId,
          egressAllow: spec.config.egress ?? [],
          proxiedRoutes: spec.config.proxiedRoutes ?? [],
          ...(spec.talkbackUrl ? { talkbackUpstreamUrl: spec.talkbackUrl } : {}),
          bindSocketPath: hostSocketPath,
          resolveHostSecret: (envVar) => resolveDaemonProxiedHostSecret(envVar, env, hostedWag),
          mintWorkloadGrant,
          dnsLookup: options.dnsLookup,
        });

        try {
          await sidecar.start();
        } catch (error) {
          await sidecar.stop().catch(() => {});
          throw error;
        }

        // One-shot cleanup: calling an old bridge's cleanup a second time MUST NOT
        // remove a replacement bridge created later for the same lease/generation.
        let cleanupPromise: Promise<void> | undefined;
        const cleanup = (): Promise<void> => {
          if (cleanupPromise) return cleanupPromise;
          const shouldRemoveDir = createdLeaseDir;
          createdLeaseDir = false;
          cleanupPromise = (async () => {
            try {
              await sidecar.stop();
            } finally {
              if (shouldRemoveDir) {
                await rm(leaseDir, { recursive: true, force: true }).catch(() => {});
              }
            }
          })();
          return cleanupPromise;
        };

        return {
          hostSocketPath,
          cleanup,
        };
      } catch (error) {
        if (createdLeaseDir) {
          await rm(leaseDir, { recursive: true, force: true }).catch(() => {});
        }
        throw error;
      }
    },
  };
}
