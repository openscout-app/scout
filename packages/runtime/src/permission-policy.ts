import {
  formatScoutPermissionProfiles,
  normalizeScoutPermissionProfile,
  type ScoutPermissionProfile,
} from "@openscout/protocol";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";

import { codexPermissionFloor, type ContinuationLevel } from "./continuation/policy.js";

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

/** From asking about most commands to asking about none. */
const CODEX_APPROVAL_POLICIES = ["untrusted", "on-request", "on-failure", "never"] as const;
export type CodexApprovalPolicy = typeof CODEX_APPROVAL_POLICIES[number];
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
 * explicitly requested and the operator's own Codex config sets none (see
 * `readConfiguredCodexPosture`). Workspace-write + on-request;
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

/** What a Codex thread may touch, and when it asks. */
export type CodexThreadPosture = Pick<CodexPermissionPosture, "sandbox" | "approvalPolicy">;

function tomlTable(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** `-c key=value` launch args, and `--profile`, which Codex reads over its config file. */
function codexConfigOverrides(launchArgs: readonly string[]): Record<string, string> {
  const overrides: Record<string, string> = {};
  const set = (entry: string | undefined) => {
    const at = entry?.indexOf("=") ?? -1;
    if (at > 0) overrides[entry!.slice(0, at).trim()] = entry!.slice(at + 1).trim().replace(/^(["'])(.*)\1$/, "$2");
  };
  launchArgs.forEach((arg, index) => {
    const next = launchArgs[index + 1];
    if (arg === "-c" || arg === "--config") set(next);
    else if (arg.startsWith("--config=")) set(arg.slice("--config=".length));
    else if ((arg === "-p" || arg === "--profile") && next) overrides.profile = next;
    else if (arg.startsWith("--profile=")) overrides.profile = arg.slice("--profile=".length);
  });
  return overrides;
}

function readCodexToml(path: string): Record<string, unknown> {
  try {
    return tomlTable(parseToml(readFileSync(path, "utf8"))) ?? {};
  } catch {
    // No file, or one Codex will report itself.
    return {};
  }
}

/**
 * The posture the operator configured for Codex itself: `sandbox_mode` and
 * `approval_policy` from the launch args, then the active profile
 * (`<name>.config.toml`, or the older `[profiles.<name>]`), then the top of
 * `config.toml`. What none of them sets, or what Scout has no name for (a
 * granular approval policy), takes Scout's default. A project's own
 * `.codex/config.toml` is not read: Codex follows it only in a trusted project.
 */
export function readConfiguredCodexPosture(codexHome: string, launchArgs: readonly string[] = []): CodexThreadPosture {
  const config = readCodexToml(join(codexHome, "config.toml"));
  const overrides = codexConfigOverrides(launchArgs);
  const name = overrides.profile ?? config.profile;
  const layers: Array<Record<string, unknown> | undefined> = [
    overrides,
    ...(typeof name === "string" && /^[\w.-]+$/.test(name)
      ? [readCodexToml(join(codexHome, `${name}.config.toml`)), tomlTable(tomlTable(config.profiles)?.[name])] : []),
    config,
  ];
  const configured = (key: string) => layers.find((layer) => layer?.[key] !== undefined)?.[key];
  const fallback = compileCodexPermissionProfile(undefined);
  const sandbox = configured("sandbox_mode");
  const approvalPolicy = CODEX_APPROVAL_POLICIES.find((policy) => policy === configured("approval_policy"));
  return { sandbox: isCodexSandboxMode(sandbox) ? sandbox : fallback.sandbox, approvalPolicy: approvalPolicy ?? fallback.approvalPolicy };
}

/**
 * The posture under a policy ceiling: the stricter sandbox and the stricter
 * approval policy of the two. `silent` and no ceiling change nothing. A thread
 * that only reads and never asks can do nothing more, so it stays as it is.
 */
export function capCodexPosture(posture: CodexThreadPosture, ceiling: ContinuationLevel | undefined): CodexThreadPosture {
  if (!ceiling || ceiling === "silent" || (posture.sandbox === "read-only" && posture.approvalPolicy === "never")) return posture;
  const limit = codexPermissionFloor(ceiling);
  const stricter = <T extends string>(order: readonly T[], left: T, right: T) => order.indexOf(left) <= order.indexOf(right) ? left : right;
  return {
    sandbox: stricter(CODEX_SANDBOX_MODES, posture.sandbox, limit.sandbox),
    approvalPolicy: stricter(CODEX_APPROVAL_POLICIES, posture.approvalPolicy, limit.approvalPolicy),
  };
}

/** Marks Codex metadata whose posture came from the operator's Codex config, not from a Scout profile. */
export const CODEX_CONFIG_PERMISSION_SOURCE = "codex-config";

/**
 * A card with no Scout profile runs under the operator's own Codex posture. The
 * metadata names it, and its source, so a launch reads the config again.
 */
export function configuredCodexPermissionMetadata(posture: CodexThreadPosture): Record<string, unknown> {
  const fallback = compileCodexPermissionProfile(undefined);
  const isDefault = posture.sandbox === fallback.sandbox && posture.approvalPolicy === fallback.approvalPolicy;
  return {
    ...(isDefault ? { permissionProfile: fallback.profile } : {}),
    approvalPolicy: posture.approvalPolicy, sandbox: posture.sandbox,
    permissionEnforcement: "native", permissionSource: CODEX_CONFIG_PERMISSION_SOURCE,
  };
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
  for (const key of ["permissionProfile", "approvalPolicy", "sandbox", "permissionEnforcement", "permissionSource"]) {
    if (base.metadata?.[key] !== undefined) inherited[key] = base.metadata[key];
  }
  return inherited;
}
