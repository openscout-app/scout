import {
  DEFAULT_LIFECYCLE_INACTIVITY_HOURS,
  DEFAULT_LIFECYCLE_RETENTION_DAYS,
  DEFAULT_LIFECYCLE_REVIEW_STALE_DAYS,
  parseLifecycleInactivityHours,
  parseLifecycleRetentionDays,
  parseLifecycleReviewStaleDays,
  type StoredRuntimeLifecycleSettings,
} from "./runtime-lifecycle.js";
import {
  USER_CONFIG_FIELDS,
  type UserConfigFieldDefinition,
  type UserConfigFieldKind,
} from "./user-config-fields.js";

/**
 * The settings catalog: every setting Scout lets the operator, an agent, or
 * Scoutbot read and change through one controlled entry point.
 *
 * Profile settings are not redefined here. Each `core` entry wraps a field of
 * {@link USER_CONFIG_FIELDS}, which stays the one source of truth for the key,
 * kind, allowed values, parsing and storage. This module adds only what the
 * field registry does not know: scope, owner, risk, and a description an agent
 * can act on.
 */

/**
 * Where a setting applies.
 * - `core`: the Scout runtime on this machine reads it.
 * - `shared-app`: the Scout apps read it and share it between devices.
 * - `device`: one device or app install reads it.
 *
 * Only `core` entries exist now. The other scopes are reserved for the app
 * settings that later steps bring into the catalog.
 */
export type SettingScope = "core" | "shared-app" | "device";

/**
 * What a caller may do with a setting through this entry point.
 * - `apply`: any caller may change it.
 * - `confirm`: the operator must approve the change. An operator caller
 *   approves by making the change; any other caller gets "needs approval".
 * - `never`: no caller may change it through this entry point.
 */
export type SettingRisk = "apply" | "confirm" | "never";

export type SettingKind = UserConfigFieldKind;

/** Where a setting's value lives. */
export type SettingOwner = {
  /** `user-config` is `user.json`; `global-settings` is `~/.openscout/settings.json`. */
  store: "user-config" | "global-settings";
  /** Display path of the store. */
  path: string;
  /** Key inside the store. */
  key: string;
};

export type SettingCatalogEntry = {
  id: string;
  scope: SettingScope;
  owner: SettingOwner;
  kind: SettingKind;
  /** Allowed values for an `enum` setting. */
  enumValues?: readonly string[];
  label: string;
  /** Plain-words description: what the setting does and what values mean. */
  description: string;
  risk: SettingRisk;
  aliases?: readonly string[];
};

type SettingPolicy = {
  risk: SettingRisk;
  description: string;
};

const USER_CONFIG_STORE_PATH = "~/.openscout/user.json";
const GLOBAL_SETTINGS_STORE_PATH = "~/.openscout/settings.json";

export type GlobalSettingsFieldKey = keyof StoredRuntimeLifecycleSettings;

export type GlobalSettingsFieldDefinition = {
  id: string;
  key: `lifecycle.${GlobalSettingsFieldKey}`;
  lifecycleField: GlobalSettingsFieldKey;
  kind: "number";
  label: string;
  defaultDisplay: string;
  parseValue: (raw: unknown) => number;
  formatValue: (value: number) => string;
};

export const GLOBAL_SETTINGS_FIELDS: readonly GlobalSettingsFieldDefinition[] = [
  {
    id: "lifecycle.inactivity-hours",
    key: "lifecycle.inactivityHours",
    lifecycleField: "inactivityHours",
    kind: "number",
    label: "Active field inactivity window (hours)",
    defaultDisplay: `${DEFAULT_LIFECYCLE_INACTIVITY_HOURS} (default)`,
    parseValue: parseLifecycleInactivityHours,
    formatValue: (value) => String(value),
  },
  {
    id: "lifecycle.review-stale-days",
    key: "lifecycle.reviewStaleDays",
    lifecycleField: "reviewStaleDays",
    kind: "number",
    label: "Stale review dormancy window (days)",
    defaultDisplay: `${DEFAULT_LIFECYCLE_REVIEW_STALE_DAYS} (default)`,
    parseValue: parseLifecycleReviewStaleDays,
    formatValue: (value) => String(value),
  },
  {
    id: "lifecycle.retention-days",
    key: "lifecycle.retentionDays",
    lifecycleField: "retentionDays",
    kind: "number",
    label: "Inactive registry retention (days)",
    defaultDisplay: `${DEFAULT_LIFECYCLE_RETENTION_DAYS} (default)`,
    parseValue: parseLifecycleRetentionDays,
    formatValue: (value) => String(value),
  },
] as const;

const GLOBAL_SETTINGS_POLICY: Record<string, SettingPolicy> = {
  "lifecycle.inactivity-hours": {
    risk: "confirm",
    description: "Hours of inactivity before agents, sessions, and abandoned executions move off the active field into trace history. Default is 24 (range 1-720).",
  },
  "lifecycle.review-stale-days": {
    risk: "confirm",
    description: "Days untouched human-facing reviews and open questions stay on the active board before ageing into the stale triage view. Default is 7; 0 disables.",
  },
  "lifecycle.retention-days": {
    risk: "confirm",
    description: "Days before already-inactive, unreferenced registrations and dormant uncustomized manual entries are purged. Default is 7; 0 disables.",
  },
};

/**
 * Risk and description for each profile field, keyed by field id.
 *
 * Identity fields (`name`, `handle`, `pronouns`, `bio`) are `confirm`: other
 * agents and people see them, and `handle` is the operator's routing address.
 * `interrupt-threshold` and `channel` are `confirm` too: they decide whether
 * and where the operator hears from agents, so an agent must not be able to
 * quiet the operator's own alerts. `agent-names-file` is `confirm` because it
 * points the runtime at a file on disk. Everything else is a preference and
 * is `apply`.
 */
const USER_CONFIG_SETTING_POLICY: Record<string, SettingPolicy> = {
  "name": {
    risk: "confirm",
    description: "The operator's display name. Agents and apps show it. Unset it to fall back to the account or system name.",
  },
  "handle": {
    risk: "confirm",
    description: "The operator's @mention handle. Agents address the operator by it, so a change moves the operator's address.",
  },
  "pronouns": {
    risk: "confirm",
    description: "The operator's pronouns, as free text. Agents use them when they refer to the operator.",
  },
  "hue": {
    risk: "apply",
    description: "The operator's identity color, as a hue in degrees, such as 195 (the default).",
  },
  "bio": {
    risk: "confirm",
    description: "A short description of the operator that agents can read for context.",
  },
  "timezone": {
    risk: "apply",
    description: "The operator's IANA timezone, such as Europe/Paris. Unset it to use this machine's timezone.",
  },
  "working-hours": {
    risk: "apply",
    description: "The hours the operator works, in the operator's timezone, as text such as 08:00-18:00 (the default).",
  },
  "interrupt-threshold": {
    risk: "confirm",
    description: "When agents may interrupt the operator: always, blocking-only (only when work is blocked), batched (in batches), or never.",
  },
  "tail-thinking": {
    risk: "apply",
    description: "How the tail shows a thinking step that has no text: hide drops it, tag shows a marker.",
  },
  "batch-window": {
    risk: "apply",
    description: "How many minutes to collect non-urgent notices before they go to the operator as one batch. The default is 15.",
  },
  "channel": {
    risk: "confirm",
    description: "Where Scout reaches the operator: here (this machine), mobile (the paired phone), or here+mobile.",
  },
  "verbosity": {
    risk: "apply",
    description: "How much detail agents put in messages to the operator: terse, normal, or detailed.",
  },
  "tone": {
    risk: "apply",
    description: "The tone agents use with the operator: direct, warm, or formal.",
  },
  "quiet-hours": {
    risk: "apply",
    description: "Hours when agents should not disturb the operator, as text such as 22:00-07:00 (the default).",
  },
  "agent-names": {
    risk: "apply",
    description: "Names Scout gives to one-off agents, in rotation. Give a list; unset it to use Scout's built-in names.",
  },
  "agent-names-mode": {
    risk: "apply",
    description: "How agent-names combines with Scout's built-in names: replace uses only the operator's list, extend uses it first and then the built-in names.",
  },
  "agent-names-file": {
    risk: "confirm",
    description: "Path to a JSON file that overrides the agent name pool. Advanced; prefer agent-names.",
  },
  "runtime-shortlist": {
    risk: "apply",
    description: "Models to show first in runtime pickers, as <harness>[/<model>] specs such as claude/opus.",
  },
  "runtime-presets": {
    risk: "apply",
    description: "Named runtime choices, as id[:Label]=<harness>[/<model>[/<effort>]] items. An id cannot reuse a harness, profile, or effort name.",
  },
  "terminal-theme": {
    risk: "apply",
    description: "The colors the Scout apps draw terminals with: auto (the default) follows light or dark mode with each app's own colors; hudson-graphite, hudson-paper, midnight-bloom, ember-glow, jade-night, paper-lantern or blueprint picks one theme everywhere.",
  },
  "rex-handoff": {
    risk: "confirm",
    description: "Whether Scout offers Open in Rex on paired phones and iPads for this host's Rex server: off (the default) or on. Scout never starts Rex or changes its settings. Rex decides who can attach: with its built-in Tailscale on, any device signed in to the tailnet as the operator can attach and act as them, and Rex has no per-device revoke.",
  },
  "worktree-retire": {
    risk: "apply",
    description: "Whether the runtime removes agent worktrees under .scout-worktrees once they are idle, clean, and merged: on (the default) or off. It never removes a worktree with uncommitted or unmerged work.",
  },
  "worktree-retire-idle-hours": {
    risk: "apply",
    description: "How many hours an agent worktree must sit idle before the runtime may retire it. The default is 24; the minimum is 1.",
  },
};

function catalogEntryFromUserConfigField(field: UserConfigFieldDefinition): SettingCatalogEntry {
  const policy = USER_CONFIG_SETTING_POLICY[field.id];
  if (!policy) {
    throw new Error(`settings catalog: user config field "${field.id}" has no risk or description`);
  }
  return {
    id: field.id,
    scope: "core",
    owner: { store: "user-config", path: USER_CONFIG_STORE_PATH, key: String(field.key) },
    kind: field.kind,
    ...(field.enumValues ? { enumValues: field.enumValues } : {}),
    label: field.label,
    description: policy.description,
    risk: policy.risk,
    ...(field.aliases?.length ? { aliases: field.aliases } : {}),
  };
}

function catalogEntryFromGlobalSettingsField(field: GlobalSettingsFieldDefinition): SettingCatalogEntry {
  const policy = GLOBAL_SETTINGS_POLICY[field.id];
  if (!policy) {
    throw new Error(`settings catalog: global settings field "${field.id}" has no risk or description`);
  }
  return {
    id: field.id,
    scope: "core",
    owner: { store: "global-settings", path: GLOBAL_SETTINGS_STORE_PATH, key: field.key },
    kind: field.kind,
    label: field.label,
    description: policy.description,
    risk: policy.risk,
  };
}

export const SETTINGS_CATALOG: readonly SettingCatalogEntry[] = [
  ...USER_CONFIG_FIELDS.map(catalogEntryFromUserConfigField),
  ...GLOBAL_SETTINGS_FIELDS.map(catalogEntryFromGlobalSettingsField),
];

/** A catalog entry and the field definition that stores it. */
export type ResolvedSetting =
  | {
      entry: SettingCatalogEntry;
      store: "user-config";
      field: UserConfigFieldDefinition;
    }
  | {
      entry: SettingCatalogEntry;
      store: "global-settings";
      globalField: GlobalSettingsFieldDefinition;
    };

/**
 * A settings catalog the service reads. The default catalog is
 * {@link SETTINGS_CATALOG}; tests pass their own to cover risks no shipped
 * entry uses.
 */
export type SettingsCatalog = {
  entries: readonly SettingCatalogEntry[];
  resolve: (id: string) => ResolvedSetting | undefined;
};

export function createSettingsCatalog(
  entries: readonly SettingCatalogEntry[],
  findField: (key: string) => UserConfigFieldDefinition | undefined = (key) =>
    USER_CONFIG_FIELDS.find((field) => String(field.key) === key),
  findGlobalField: (key: string) => GlobalSettingsFieldDefinition | undefined = (key) =>
    GLOBAL_SETTINGS_FIELDS.find((field) => field.key === key),
): SettingsCatalog {
  const index = new Map<string, ResolvedSetting>();
  for (const entry of entries) {
    let resolved: ResolvedSetting;
    if (entry.owner.store === "global-settings") {
      const globalField = findGlobalField(entry.owner.key);
      if (!globalField) {
        throw new Error(`settings catalog: entry "${entry.id}" has no global settings field for key "${entry.owner.key}"`);
      }
      resolved = { entry, store: "global-settings", globalField };
    } else {
      const field = findField(entry.owner.key);
      if (!field) {
        throw new Error(`settings catalog: entry "${entry.id}" has no field for key "${entry.owner.key}"`);
      }
      resolved = { entry, store: "user-config", field };
    }
    for (const name of [entry.id, ...(entry.aliases ?? [])]) {
      if (index.has(name)) throw new Error(`settings catalog: duplicate id "${name}"`);
      index.set(name, resolved);
    }
  }
  return {
    entries,
    resolve: (id) => index.get(id.trim()),
  };
}

export const DEFAULT_SETTINGS_CATALOG: SettingsCatalog = createSettingsCatalog(SETTINGS_CATALOG);

export function findSettingCatalogEntry(id: string): SettingCatalogEntry | undefined {
  return DEFAULT_SETTINGS_CATALOG.resolve(id)?.entry;
}

export function listSettingIds(catalog: SettingsCatalog = DEFAULT_SETTINGS_CATALOG): string[] {
  return catalog.entries.map((entry) => entry.id);
}
