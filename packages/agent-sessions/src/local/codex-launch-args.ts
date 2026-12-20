import {
  normalizeCodexAppServerLaunchArgs,
  type CodexAppServerApprovalPolicy,
  type CodexAppServerSandboxMode,
} from "./transports/codex-app-server.js";

export function buildLocalCodexLaunchArgs(options: {
  model?: string;
  reasoningEffort?: string;
}): string[] {
  const model = options.model?.trim();
  const reasoningEffort = options.reasoningEffort?.trim();
  return normalizeCodexAppServerLaunchArgs([
    ...(model ? ["--model", model] : []),
    ...(reasoningEffort ? ["--reasoning-effort", reasoningEffort] : []),
  ]);
}

/**
 * What a caller may set on a local Codex session through `adapterOptions`:
 * `sandbox` and `approvalPolicy` (the app-server's own values) and
 * `launchArgs`, extra `codex app-server` arguments such as `-c` overrides.
 * Unset keeps the app-server defaults.
 */
export function codexAdapterOptions(adapterOptions: Record<string, unknown> | undefined): {
  sandbox?: CodexAppServerSandboxMode;
  approvalPolicy?: CodexAppServerApprovalPolicy;
  launchArgs?: string[];
  ephemeral?: boolean;
  noMcp?: boolean;
} {
  const sandbox = adapterOptions?.["sandbox"];
  const approvalPolicy = adapterOptions?.["approvalPolicy"];
  const launchArgs = adapterOptions?.["launchArgs"];
  return {
    ...(sandbox === "read-only" || sandbox === "workspace-write" || sandbox === "danger-full-access" ? { sandbox } : {}),
    ...(approvalPolicy === "untrusted" || approvalPolicy === "on-request" || approvalPolicy === "on-failure" || approvalPolicy === "never"
      ? { approvalPolicy } : {}),
    ...(Array.isArray(launchArgs) ? { launchArgs: launchArgs.filter((arg): arg is string => typeof arg === "string" && arg.length > 0) } : {}),
    ...(adapterOptions?.["noMcp"] === true ? { noMcp: true } : {}),
    ...(adapterOptions?.["ephemeral"] === true ? { ephemeral: true } : {}),
  };
}
