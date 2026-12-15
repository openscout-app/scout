import {
  normalizeReservedRuntimeProfileId,
  normalizeRuntimeProfileReasoningEffort,
  type InvocationExecutionPreference,
} from "@openscout/protocol";

import {
  BROKER_RUNTIME_PROFILES,
  type BrokerRuntimeProfile,
} from "./harness-adapter/catalog-descriptors.js";

export type { BrokerRuntimeProfile };

export function resolveBrokerRuntimeProfile(
  profileId: string,
): BrokerRuntimeProfile | null {
  const normalized = normalizeReservedRuntimeProfileId(profileId);
  return normalized ? BROKER_RUNTIME_PROFILES[normalized] : null;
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
