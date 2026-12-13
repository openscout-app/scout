import { readObservedProviderBudgetObservations } from "./budget-common.js";
import type {
  AdapterBudgetObservationInput,
  AdapterBudgetObservations,
} from "../protocol/budget-observations.js";
import { readClaudeCodeBudgetObservations } from "./claude-code/usage.js";
import { readCodexBudgetObservations } from "./codex/usage.js";

function emptyObservations(): AdapterBudgetObservations {
  return {
    usage: [],
    quotaWindows: [],
  };
}

function adapterHint(input: AdapterBudgetObservationInput): string {
  return [
    input.harness,
    input.transport,
    input.adapterType,
  ].filter(Boolean).join(" ").toLowerCase();
}

export function readAdapterBudgetObservations(
  input: AdapterBudgetObservationInput,
  now = Date.now(),
): AdapterBudgetObservations {
  const hint = adapterHint(input);
  if (hint.includes("codex")) {
    return readCodexBudgetObservations(input, now);
  }
  if (hint.includes("claude")) {
    return readClaudeCodeBudgetObservations(input, now);
  }
  if (!/(?:^|[ _-])(pi|opencode|antigravity|gemini|grok|kimi|cursor|devin|openclaw|acp|openai)(?:$|[ _-])/.test(hint)) {
    return emptyObservations();
  }
  const harness = input.harness ?? input.adapterType ?? input.transport ?? "unknown";
  return readObservedProviderBudgetObservations(input, {
    provider: harness,
    usageMetadataSource: `${harness}.providerMeta.usage`,
    includeQuotaWindows: true,
  }, now);
}
