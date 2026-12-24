import {
  formatScoutPermissionProfiles,
  normalizeScoutPermissionProfile,
  type ScoutPermissionProfile,
} from "@openscout/protocol";

const CODEX_SANDBOX_MODES = ["read-only", "workspace-write", "danger-full-access"] as const;
export type CodexSandboxMode = typeof CODEX_SANDBOX_MODES[number];

/** Codex cards store their CLI permission mode in the same field as Scout sandbox requests. */
export function isCodexSandboxMode(value: unknown): value is CodexSandboxMode {
  return CODEX_SANDBOX_MODES.some(mode => mode === value);
}

/** Only known native Codex modes permit host input. Unknown policies fail closed. */
export function blocksHostSessionReuse(harness: string, metadata?: Record<string, unknown>): boolean {
  const profile = metadata?.permissionProfile;
  if (typeof profile === "string" && normalizeScoutPermissionProfile(profile) === "external_sandbox") return true;
  return metadata?.sandbox !== undefined && !(harness === "codex" && isCodexSandboxMode(metadata.sandbox));
}

export type CodexApprovalPolicy = "untrusted" | "on-request" | "on-failure" | "never";
export type PermissionEnforcementLevel = "native" | "advisory" | "unsupported";

export type CodexPermissionPosture = {
  profile: ScoutPermissionProfile;
  sandbox: CodexSandboxMode;
  approvalPolicy: CodexApprovalPolicy;
  enforcement: PermissionEnforcementLevel;
  note?: string;
};

export function parseScoutPermissionProfile(
  value: string | null | undefined,
): ScoutPermissionProfile | undefined {
  const profile = normalizeScoutPermissionProfile(value);
  if (value && !profile) {
    throw new Error(`Unknown permission profile "${value}". Expected one of: ${formatScoutPermissionProfiles()}.`);
  }
  return profile;
}

const PLACEMENT_REFUSAL = "external_sandbox requires verified external placement; no external executor is configured. Local execution refused.";

/** No local executor currently attests external placement. Refuse before wake or delivery. */
export function assertLocalPlacement(...profiles: unknown[]): void {
  if (profiles.some(profile => typeof profile === "string" && normalizeScoutPermissionProfile(profile) === "external_sandbox")) {
    throw new Error(PLACEMENT_REFUSAL);
  }
}

/**
 * Default permission posture for managed Codex sessions when no profile is
 * explicitly requested. Matches least-privilege workspace-write + on-request;
 * `trusted_local` (danger-full-access + never) remains an explicit opt-in.
 */
export const DEFAULT_CODEX_PERMISSION_PROFILE: ScoutPermissionProfile = "workspace_write";

export function compileCodexPermissionProfile(
  profileInput: ScoutPermissionProfile | string | null | undefined,
): CodexPermissionPosture {
  const profile = profileInput
    ? parseScoutPermissionProfile(profileInput) ?? DEFAULT_CODEX_PERMISSION_PROFILE
    : DEFAULT_CODEX_PERMISSION_PROFILE;

  switch (profile) {
    case "observe":
    case "review":
      return {
        profile,
        sandbox: "read-only",
        approvalPolicy: "on-request",
        enforcement: "native",
      };
    case "workspace_write":
      return {
        profile,
        sandbox: "workspace-write",
        approvalPolicy: "on-request",
        enforcement: "native",
      };
    case "sandboxed_write":
      return {
        profile,
        sandbox: "workspace-write",
        approvalPolicy: "on-request",
        enforcement: "advisory",
        note: "External sandbox placement is not wired yet; Codex receives its native workspace-write sandbox.",
      };
    case "external_sandbox":
      throw new Error(PLACEMENT_REFUSAL);
    case "trusted_local":
      return {
        profile,
        sandbox: "danger-full-access",
        approvalPolicy: "never",
        enforcement: "native",
      };
  }
}

/** A fresh isolated session must retain its card's permission boundary. */
export function isolatedCodexPermissionMetadata(
  harness: string,
  base: { harness?: string; metadata?: Record<string, unknown> } | null,
  requested?: ScoutPermissionProfile,
): Record<string, unknown> {
  assertLocalPlacement(requested, base?.metadata?.permissionProfile);
  if (harness !== "codex") return {};
  if (requested) {
    const posture = compileCodexPermissionProfile(requested);
    return { permissionProfile: posture.profile, approvalPolicy: posture.approvalPolicy,
      sandbox: posture.sandbox, permissionEnforcement: posture.enforcement };
  }
  if (base?.harness !== "codex") return {};
  const inherited: Record<string, unknown> = {};
  for (const key of ["permissionProfile", "approvalPolicy", "sandbox", "permissionEnforcement"]) {
    if (base.metadata?.[key] !== undefined) inherited[key] = base.metadata[key];
  }
  return inherited;
}
