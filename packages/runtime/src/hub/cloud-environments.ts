/**
 * Where this host can start a cloud session. Placement (`host: "cloud"`) and a
 * client that offers Cloud ask the same question here, so a client never offers
 * a provider that placement then refuses.
 */

import type { ScoutOwnedRuntimeCatalog, ScoutRuntimeModelOption } from "@openscout/protocol";
import { scoutRuntimeModelCatalog } from "@openscout/protocol";

import {
  CLOUD_AGENT_PROVIDERS,
  cloudProviderRunsModel,
  DEFAULT_MANAGED_CLOUD_MODEL,
  type CloudAgentProvider,
} from "../harness-adapter/runtime-descriptors.js";
import {
  checkCodexCloudAuth,
  loadCodexCloudConfig,
  resolveCodexCloudBin,
  type CodexCloudConfig,
  type CodexCloudExecFn,
} from "./codex-cloud.js";
import { resolveManagedAgentsApiConfig } from "./managed-agents.js";
import { resolveHubHome } from "./state.js";

export type CloudEnvironmentOptions = {
  home?: string;
  env?: NodeJS.ProcessEnv;
  execCommand?: CodexCloudExecFn;
};

export type CloudEnvironment = {
  provider: CloudAgentProvider;
  label: string;
  /** The harness to ask for, and the one its models are listed under. */
  harness: string;
  available: boolean;
  /** The model a session gets when none is picked. Null when the provider decides. */
  defaultModel: string | null;
  /** The provider's environment a session gets when none is named. Null when the provider decides. */
  defaultEnvironmentId: string | null;
};

/** Codex Cloud runs the CLI several times to find a usable, signed-in one. */
export async function isCloudProviderAvailable(
  provider: CloudAgentProvider,
  options: CloudEnvironmentOptions = {},
): Promise<boolean> {
  const env = options.env ?? process.env;
  const home = options.home ?? resolveHubHome(env);
  if (provider === "managed-agents") return resolveManagedAgentsApiConfig({ home, env }) !== null;
  const config = readCodexCloudConfig(home);
  if (config === "unreadable") return false;
  const { execCommand } = options;
  const bin = await resolveCodexCloudBin({ config, env, execCommand });
  return bin.supportsExecCloud && (await checkCodexCloudAuth({ home, env, execCommand })).loggedIn;
}

/** A start reads the same file, so one that does not parse means no start. */
function readCodexCloudConfig(home: string): CodexCloudConfig | null | "unreadable" {
  try { return loadCodexCloudConfig(home); } catch { return "unreadable"; }
}

function defaultCodexCloudEnvironment(home: string, env: NodeJS.ProcessEnv): string | null {
  const config = readCodexCloudConfig(home);
  const configured = config === "unreadable" ? null : config?.defaultEnvId;
  return configured?.trim() || env.OPENSCOUT_CODEX_CLOUD_ENV_ID?.trim() || null;
}

export async function readCloudEnvironments(options: CloudEnvironmentOptions = {}): Promise<CloudEnvironment[]> {
  const env = options.env ?? process.env;
  const home = options.home ?? resolveHubHome(env);
  const providers = Object.keys(CLOUD_AGENT_PROVIDERS) as CloudAgentProvider[];
  return Promise.all(providers.map(async (provider) => ({
    provider,
    ...CLOUD_AGENT_PROVIDERS[provider],
    available: await isCloudProviderAvailable(provider, { ...options, env, home }),
    defaultModel: provider === "managed-agents"
      ? env.OPENSCOUT_MANAGED_AGENTS_MODEL?.trim() || DEFAULT_MANAGED_CLOUD_MODEL
      : null,
    defaultEnvironmentId: provider === "codex-cloud" ? defaultCodexCloudEnvironment(home, env) : null,
  })));
}

/** The models one environment offers, named as the runtime catalog names them. */
export function cloudEnvironmentModels(
  environment: CloudEnvironment,
  catalog: ScoutOwnedRuntimeCatalog,
): ScoutRuntimeModelOption[] {
  const harness = environment.harness as ScoutRuntimeModelOption["harnesses"][number];
  const models = scoutRuntimeModelCatalog(catalog)
    .filter((model) => model.harnesses.includes(harness) && cloudProviderRunsModel(environment.provider, model.id))
    .map(({ isDefault: _localDefault, ...model }): ScoutRuntimeModelOption => ({
      ...model,
      harnesses: [harness],
      ...(model.id === environment.defaultModel ? { isDefault: true } : {}),
    }));
  const { defaultModel } = environment;
  return defaultModel && !models.some((model) => model.id === defaultModel)
    ? [{ id: defaultModel, label: defaultModel, harnesses: [harness], source: "configured", isDefault: true }, ...models]
    : models;
}
