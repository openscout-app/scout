import { normalizeAgentSelectorSegment } from "@openscout/protocol";
import { z } from "zod";

import { ExecuteOperationError, type ExecuteOperation } from "./execute-operations.js";
import {
  loadUserConfigFresh,
  saveUserConfig,
  type OpenScoutUserConfig,
  type RuntimePresetConfig,
} from "./user-config.js";
import { normalizeRuntimePresetInput } from "./user-config-fields.js";

/**
 * Launch profiles a person or agent adds without a core change. They are
 * stored as the user's `runtimePresets` (the same list `scout config set
 * runtime-presets` edits) and resolve after the reserved profiles, so
 * `ask({ profile: "<id>" })` runs them.
 */

const profileAddInput = z.object({
  id: z.string().trim().min(1).max(64).describe("Profile name, such as review-bot. Reserved profile, harness and effort words are refused."),
  runtime: z.string().trim().min(1).max(200).describe("<harness>[/<model>[/<effort>]], such as claude/opus/high."),
  label: z.string().trim().min(1).max(80).optional().describe("Display name. Defaults to the id."),
  replace: z.boolean().optional().describe("Replace an existing profile with the same id instead of refusing."),
}).strict();

const profileRemoveInput = z.object({
  id: z.string().trim().min(1).max(64).describe("Profile name to remove."),
}).strict();

type ProfileAddInput = z.infer<typeof profileAddInput>;
type ProfileRemoveInput = z.infer<typeof profileRemoveInput>;

export interface ProfileChange {
  action: "add" | "replace" | "remove";
  id: string;
  before: RuntimePresetConfig | null;
  after: RuntimePresetConfig | null;
}

export interface ProfileOperationsDeps {
  load?: () => OpenScoutUserConfig;
  save?: (config: OpenScoutUserConfig) => void;
}

function planAdd(config: OpenScoutUserConfig, input: ProfileAddInput): { change: ProfileChange; presets: RuntimePresetConfig[] } {
  let preset: RuntimePresetConfig;
  try {
    preset = normalizeRuntimePresetInput({ id: input.id, runtime: input.runtime, ...(input.label ? { label: input.label } : {}) });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new ExecuteOperationError("invalid_args", `profiles.add: ${message}`, { field: /runtime spec/u.test(message) ? "runtime" : "id" });
  }
  const presets = [...(config.runtimePresets ?? [])];
  const index = presets.findIndex((entry) => entry.id === preset.id);
  const before = index >= 0 ? presets[index]! : null;
  if (before && !input.replace) {
    throw new ExecuteOperationError("conflict", `profile "${preset.id}" already exists (${before.runtime}); pass replace: true to change it`, { field: "id" });
  }
  if (index >= 0) presets[index] = preset;
  else presets.push(preset);
  return { change: { action: before ? "replace" : "add", id: preset.id, before, after: preset }, presets };
}

function planRemove(config: OpenScoutUserConfig, input: ProfileRemoveInput): { change: ProfileChange; presets: RuntimePresetConfig[] } {
  const id = normalizeAgentSelectorSegment(input.id);
  const presets = [...(config.runtimePresets ?? [])];
  const index = presets.findIndex((entry) => entry.id === id);
  if (!id || index < 0) {
    throw new ExecuteOperationError("not_found", `no user profile named "${input.id}"`, { field: "id" });
  }
  const [before] = presets.splice(index, 1);
  return { change: { action: "remove", id, before: before!, after: null }, presets };
}

function apply(deps: Required<ProfileOperationsDeps>, config: OpenScoutUserConfig, presets: RuntimePresetConfig[]): void {
  const next: OpenScoutUserConfig = { ...config };
  if (presets.length) next.runtimePresets = presets;
  else delete next.runtimePresets;
  deps.save(next);
}

export function createProfileExecuteOperations(deps: ProfileOperationsDeps = {}): ExecuteOperation<any, any, any>[] {
  const resolved: Required<ProfileOperationsDeps> = {
    load: deps.load ?? loadUserConfigFresh,
    save: deps.save ?? saveUserConfig,
  };
  const add: ExecuteOperation<ProfileAddInput, ProfileChange, ProfileChange> = {
    id: "profiles.add",
    summary: "Add a launch profile (a named harness/model/effort) that ask can target by profile.",
    access: "agent",
    inputSchema: profileAddInput,
    preview: (input) => planAdd(resolved.load(), input).change,
    execute: (input) => {
      const config = resolved.load();
      const { change, presets } = planAdd(config, input);
      apply(resolved, config, presets);
      return change;
    },
  };
  const remove: ExecuteOperation<ProfileRemoveInput, ProfileChange, ProfileChange> = {
    id: "profiles.remove",
    summary: "Remove a user launch profile. Reserved profiles cannot be removed.",
    access: "agent",
    inputSchema: profileRemoveInput,
    preview: (input) => planRemove(resolved.load(), input).change,
    execute: (input) => {
      const config = resolved.load();
      const { change, presets } = planRemove(config, input);
      apply(resolved, config, presets);
      return change;
    },
  };
  return [add, remove];
}
