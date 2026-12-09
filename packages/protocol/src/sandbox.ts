/**
 * Sandbox provider protocol contracts: provider IDs, honest capability claims,
 * leases, receipts, profile definitions, requirement matching, and review flags.
 *
 * Scout is not a sandbox. Scout routes work to sandboxes; each provider states
 * its own isolation boundary and enforcement level.
 */

import type { ScoutCapabilityEnforcement } from "./capability-matrix.js";
import type { ScoutId } from "./common.js";

export const SANDBOX_PROVIDER_IDS = [
  "host",
  "oci",
  "apple-container",
  "lima",
  "tart",
  "remote",
] as const;

export type SandboxProviderId = (typeof SANDBOX_PROVIDER_IDS)[number];

export const SANDBOX_LABEL_KEYS = Object.freeze({
  lease: "app.openscout.lease",
  node: "app.openscout.node",
  generation: "app.openscout.gen",
  profile: "app.openscout.profile",
  role: "app.openscout.role",
});

export const SANDBOX_DEFAULTS = Object.freeze({
  idleTtlMs: 30 * 60_000,
  maxLifetimeMs: 6 * 60 * 60_000,
  maxBundleBytes: 64 * 1024 * 1024,
  maxBundleObjects: 50_000,
  maxHarnessHomeFileBytes: 16 * 1024 * 1024,
});

export type SandboxClaim<T> = {
  value: T;
  enforcement: ScoutCapabilityEnforcement;
};

export type SandboxBoundary = "none" | "process" | "container" | "vm" | "remote_vm";
export type SandboxFilesystem = "host_shared" | "readonly_bind" | "copy_in";
export type SandboxNetwork = "open" | "egress_allowlist" | "none";
export type SandboxCredentialMode =
  | "host_ambient"
  | "proxied"
  | "sandbox_signin"
  | "injected_bearer"
  | "none";
export type SandboxGui = "none" | "virtual_display" | "macos_desktop";
export type SandboxPersistence = "ephemeral" | "profile_volume" | "persistent_machine";
export type SandboxPlatform = "linux/arm64" | "linux/amd64" | "darwin/arm64";
export type SandboxStartupTier = "subsecond" | "seconds" | "tens_of_seconds";

export type SandboxCapabilities = {
  boundary: SandboxClaim<SandboxBoundary>;
  /** True for host runs and Linux-host containers where a kernel bug crosses the boundary. */
  sharedKernelWithHost: boolean;
  filesystem: SandboxClaim<SandboxFilesystem> & {
    hostPathsVisible: string[];
  };
  network: SandboxClaim<SandboxNetwork> & {
    hostLoopbackReachable: boolean;
    lanReachable: boolean;
    tailnetReachable: boolean;
    egressAllow?: string[];
  };
  credentials: SandboxClaim<SandboxCredentialMode[]> & {
    /** Named credentials that entered the sandbox. Names only, never values. */
    exposures: string[];
  };
  gui: SandboxGui;
  persistence: SandboxPersistence;
  platforms: SandboxPlatform[];
  ports: boolean;
  snapshots: boolean;
  maxConcurrent?: number;
  startup: SandboxStartupTier;
};

export type SandboxProviderHealth = {
  id: SandboxProviderId;
  available: boolean;
  reason?: string;
  engine?: {
    name: string;
    version: string;
    context?: string;
  };
  checkedAt: number;
};

export type SandboxRequirement = {
  boundary?: readonly SandboxBoundary[];
  sharedKernelWithHost?: false;
  filesystem?: SandboxFilesystem;
  network?: SandboxNetwork;
  hostLoopbackReachable?: false;
  lanReachable?: false;
  tailnetReachable?: false;
  credentials?: readonly SandboxCredentialMode[];
  gui?: SandboxGui;
  ports?: boolean;
};

export type SandboxRequest = {
  /** Logical profile name (resolved via bindings.local.json or ~/.openscout/config.json), or "none" to opt out. */
  profile?: string;
  /** Minimum enforced capability requirements. Matched strictly against enforcement.trust === "enforced". */
  require?: SandboxRequirement;
};

export type SandboxProfileConfig = {
  provider: SandboxProviderId;
  /** Engine-specific context (e.g. "orbstack", "default", "colima"). */
  context?: string;
  /** Pinned OCI image or VM image ref (digest preferred). */
  image?: string;
  cpus?: number;
  memoryMb?: number;
  network?: SandboxNetwork;
  /** Outbound hostnames allowed when network === "egress_allowlist". */
  egress?: string[];
  credentialMode?: SandboxCredentialMode;
  /** Explicit allowlist of ignored workspace paths to copy into the sandbox (recorded as exposures). */
  workspaceInclude?: string[];
  /** Optional named profile volume for sandbox_signin persistence. */
  profileVolume?: string;
  /** Allow outbound Scout `ask` (`request` scope) over the talk-back forwarder. Defaults to false. */
  allowOutboundAsks?: boolean;
  idleTtlMs?: number;
  maxLifetimeMs?: number;
};

export type SandboxSpec = {
  leaseId: string;
  ownerNodeId: ScoutId;
  generation: number;
  profile: string;
  config: SandboxProfileConfig;
  /** Optional host path where sandboxed harness transcripts are observed (untrusted output). */
  harnessHomeHostDir?: string;
  /** Optional host-side or sidecar talk-back endpoint URL. */
  talkbackUrl?: string;
  /** Named credentials explicitly allowed into this lease (names only for receipt tracking). */
  exposures?: string[];
};

export type SandboxHandle = {
  leaseId: string;
  provider: SandboxProviderId;
  resourceId: string;
  networkId?: string;
  sidecarResourceId?: string;
  image?: { ref: string; digest: string };
  declared: SandboxCapabilities;
};

export type SandboxExecInput = {
  command: string[];
  cwd?: string;
  env?: Record<string, string>;
  tty?: boolean;
  stdin?: "pipe" | "ignore";
};

export type SandboxWritableStream = {
  write(chunk: string | Uint8Array): boolean | void;
  end(): void;
};

export type SandboxReadableStream = {
  on(event: "data", listener: (chunk: Uint8Array | string) => void): unknown;
  on(event: "end" | "close", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
};

export type SandboxProcess = {
  pid?: number;
  stdin: SandboxWritableStream | null;
  stdout: SandboxReadableStream | null;
  stderr: SandboxReadableStream | null;
  exitCode: Promise<number>;
  kill(signal?: string): void;
};

export type SandboxCopyReceipt = {
  ok: boolean;
  bytes: number;
  path: string;
  error?: string;
};

export type SandboxResourceRecord = {
  provider: SandboxProviderId;
  resourceId: string;
  leaseId?: string;
  ownerNodeId?: string;
  generation?: number;
  profile?: string;
  role?: "harness" | "sidecar";
  running: boolean;
  createdAt?: number;
  volumes?: string[];
};

export interface SandboxProvider {
  readonly id: SandboxProviderId;
  health(): Promise<SandboxProviderHealth>;
  describe(spec: SandboxSpec): Promise<SandboxCapabilities>;
  create(spec: SandboxSpec): Promise<SandboxHandle>;
  exec(handle: SandboxHandle, input: SandboxExecInput): Promise<SandboxProcess>;
  copyIn(handle: SandboxHandle, input: { tarPath: string; to: string }): Promise<void>;
  copyOut(handle: SandboxHandle, input: { from: string; toHostPath: string; maxBytes: number }): Promise<SandboxCopyReceipt>;
  publishPort?(handle: SandboxHandle, port: number): Promise<{ hostUrl: string }>;
  stop(handle: SandboxHandle, reason: string): Promise<void>;
  destroy(handle: SandboxHandle, opts: { keepVolumes: boolean }): Promise<void>;
  list(filter: { ownerNodeId: string }): Promise<SandboxResourceRecord[]>;
}

export type SandboxLeaseState =
  | "requested"
  | "provisioning"
  | "ready"
  | "running"
  | "capturing"
  | "released"
  | "failed"
  | "lost"
  | "orphaned_with_changes";

export type SandboxLease = {
  leaseId: string;
  provider: SandboxProviderId;
  profile: string;
  ownerNodeId: ScoutId;
  resourceId?: string;
  networkId?: string;
  sidecarResourceId?: string;
  invocationId?: ScoutId;
  flightId?: ScoutId;
  sessionId?: ScoutId;
  state: SandboxLeaseState;
  generation: number;
  createdAt: number;
  lastHeartbeatAt: number;
  idleTtlMs: number;
  maxLifetimeMs: number;
  expiresAt: number;
  declared: SandboxCapabilities;
  image?: { ref: string; digest: string };
  workspace: {
    mode: "copy_in";
    baseCommit: string;
    branch: string;
    resultCommit?: string;
  };
  error?: string;
};

export type SandboxReceiptOutcome =
  | "captured"
  | "no_changes"
  | "kept_for_review"
  | "failed";

export type SandboxReceipt = Pick<
  SandboxLease,
  "leaseId" | "provider" | "profile" | "declared" | "image" | "workspace"
> & {
  outcome: SandboxReceiptOutcome;
  exposures: string[];
  flaggedPaths?: string[];
};

export type SandboxRequirementMatchResult =
  | { ok: true; unmet: [] }
  | { ok: false; unmet: string[] };

export function isSandboxProviderId(value: unknown): value is SandboxProviderId {
  return typeof value === "string" && (SANDBOX_PROVIDER_IDS as readonly string[]).includes(value);
}

/**
 * Compare required isolation guarantees against a provider's declared capabilities.
 * Counts only claims whose enforcement.trust === "enforced" so declared or advisory
 * claims never satisfy a hard requirement.
 */
export function matchSandboxRequirements(
  capabilities: SandboxCapabilities,
  require?: SandboxRequirement,
): SandboxRequirementMatchResult {
  if (!require) return { ok: true, unmet: [] };
  const unmet: string[] = [];

  if (require.boundary && require.boundary.length > 0) {
    if (
      capabilities.boundary.enforcement.trust !== "enforced"
      || !require.boundary.includes(capabilities.boundary.value)
    ) {
      unmet.push("boundary");
    }
  }

  if (require.sharedKernelWithHost === false && capabilities.sharedKernelWithHost) {
    unmet.push("sharedKernelWithHost");
  }

  if (require.filesystem !== undefined) {
    if (
      capabilities.filesystem.enforcement.trust !== "enforced"
      || capabilities.filesystem.value !== require.filesystem
    ) {
      unmet.push("filesystem");
    }
  }

  if (require.network !== undefined) {
    if (
      capabilities.network.enforcement.trust !== "enforced"
      || capabilities.network.value !== require.network
    ) {
      unmet.push("network");
    }
  }

  if (require.hostLoopbackReachable === false) {
    if (
      capabilities.network.enforcement.trust !== "enforced"
      || capabilities.network.hostLoopbackReachable
    ) {
      unmet.push("hostLoopbackReachable");
    }
  }

  if (require.lanReachable === false) {
    if (
      capabilities.network.enforcement.trust !== "enforced"
      || capabilities.network.lanReachable
    ) {
      unmet.push("lanReachable");
    }
  }

  if (require.tailnetReachable === false) {
    if (
      capabilities.network.enforcement.trust !== "enforced"
      || capabilities.network.tailnetReachable
    ) {
      unmet.push("tailnetReachable");
    }
  }

  if (require.credentials && require.credentials.length > 0) {
    const allowed = new Set(require.credentials);
    const modes = capabilities.credentials.value;
    if (
      capabilities.credentials.enforcement.trust !== "enforced"
      || modes.length === 0
      || !modes.every((mode) => allowed.has(mode))
    ) {
      unmet.push("credentials");
    }
  }

  if (require.gui !== undefined && capabilities.gui !== require.gui) {
    unmet.push("gui");
  }

  if (require.ports === true && !capabilities.ports) {
    unmet.push("ports");
  }

  return unmet.length === 0 ? { ok: true, unmet: [] } : { ok: false, unmet };
}

const SENSITIVE_SANDBOX_PATH_PATTERNS: readonly RegExp[] = [
  /^\.husky(\/|$)/,
  /^\.githooks(\/|$)/,
  /^\.gitmodules$/,
  /^\.gitattributes$/,
  /^package\.json$/,
  /\/package\.json$/,
  /^Makefile$/,
  /\/Makefile$/,
  /^justfile$/i,
  /^\.envrc$/,
  /^\.vscode\/tasks\.json$/,
  /^\.github\/workflows\//,
];

/**
 * Identify paths modified inside a sandbox commit that execute automatically when
 * an operator later runs Git, installs packages, or opens the branch locally.
 */
export function flagSensitiveSandboxPaths(paths: readonly string[]): string[] {
  const flagged = new Set<string>();
  for (const raw of paths) {
    const normalized = raw.replace(/^\/+/, "").trim();
    if (!normalized) continue;
    if (SENSITIVE_SANDBOX_PATH_PATTERNS.some((pattern) => pattern.test(normalized))) {
      flagged.add(normalized);
    }
  }
  return [...flagged].sort();
}

export function validateSandboxProfileName(name: string): boolean {
  return /^[a-z0-9][a-z0-9._-]{0,63}$/.test(name);
}

/**
 * Return the default turn-credential scope for a sandboxed flight's talk-back forwarder.
 * Omits `"request"` by default so a sandboxed agent cannot ask an unsandboxed host agent
 * to act on its behalf.
 */
export function defaultSandboxTalkbackScope(allowOutboundAsks = false): Array<"message" | "read-own" | "request"> {
  return allowOutboundAsks ? ["message", "read-own", "request"] : ["message", "read-own"];
}
