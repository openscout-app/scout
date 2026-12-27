import {
  normalizeAgentSelectorSegment,
  normalizeReservedRuntimeProfileId,
  normalizeRuntimeProfileReasoningEffort,
  normalizeScoutRuntimeModel,
  parseScoutRuntimeSpec,
  type InvocationExecutionPreference,
  type ScoutOwnedRuntimeCatalog,
} from "@openscout/protocol";

import {
  BROKER_RUNTIME_PROFILES,
  type BrokerRuntimeProfile,
} from "./harness-adapter/catalog-descriptors.js";
import { loadUserConfig, type RuntimePresetConfig } from "./user-config.js";

export type { BrokerRuntimeProfile };

/** Test seam: replaces the user presets the resolver reads. */
let userPresetSource: () => readonly RuntimePresetConfig[] = () => loadUserConfig().runtimePresets ?? [];

export function setBrokerRuntimeProfilePresetSource(source?: () => readonly RuntimePresetConfig[]): void {
  userPresetSource = source ?? (() => loadUserConfig().runtimePresets ?? []);
}

/**
 * A user launch profile (`runtimePresets`, added with `execute profiles.add`).
 * Reserved profiles always win: a preset id may not take a reserved name.
 */
function resolveUserRuntimeProfile(profileId: string): BrokerRuntimeProfile | null {
  const id = normalizeAgentSelectorSegment(profileId);
  if (!id) return null;
  let presets: readonly RuntimePresetConfig[];
  try {
    presets = userPresetSource();
  } catch {
    return null;
  }
  const preset = presets.find((entry) => entry?.id === id);
  if (!preset) return null;
  const parsed = parseScoutRuntimeSpec(preset.runtime ?? "");
  if (!parsed.ok) return null;
  return {
    id,
    displayName: preset.label?.trim() || id,
    supportsReasoningEffort: true,
    source: "user",
    execution: {
      harness: parsed.value.harness,
      ...(parsed.value.model ? { model: parsed.value.model } : {}),
      ...(parsed.value.reasoningEffort ? { reasoningEffort: parsed.value.reasoningEffort } : {}),
      session: "new",
    },
  };
}

export function resolveBrokerRuntimeProfile(
  profileId: string,
): BrokerRuntimeProfile | null {
  const normalized = normalizeReservedRuntimeProfileId(profileId);
  if (normalized) return BROKER_RUNTIME_PROFILES[normalized];
  return resolveUserRuntimeProfile(profileId);
}

export function executionForBrokerRuntimeProfile(input: {
  profileId: string;
  reasoningEffort?: string;
}): InvocationExecutionPreference | null {
  const profile = resolveBrokerRuntimeProfile(input.profileId);
  if (!profile) {
    return null;
  }
  const reasoningEffort = input.reasoningEffort
    ? normalizeRuntimeProfileReasoningEffort(input.reasoningEffort)
    : null;
  if (input.reasoningEffort && !reasoningEffort) {
    return null;
  }
  if (reasoningEffort && !profile.supportsReasoningEffort) {
    return null;
  }
  return {
    ...profile.execution,
    ...(reasoningEffort ? { reasoningEffort } : {}),
  };
}

/**
 * What a launch target runs, resolved as delivery resolves it: the profile's
 * harness and model, then the catalog's id for an alias. For display only.
 */
export function resolveLaunchRuntime(
  target: { profile?: string | null; harness?: string | null; model?: string | null },
  catalog?: ScoutOwnedRuntimeCatalog,
): { harness: string | null; model: string | null } {
  const execution = target.profile ? resolveBrokerRuntimeProfile(target.profile)?.execution : undefined;
  const harness = execution?.harness ?? target.harness ?? null;
  const model = target.model ?? execution?.model ?? null;
  if (!harness || !model) return { harness, model };
  const normalized = normalizeScoutRuntimeModel(harness, model, catalog);
  return { harness, model: normalized.ok ? normalized.resolved : model };
}
