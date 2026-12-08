import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import type { HubHookHarness } from "@openscout/protocol";

export const SESSION_HUB_CLAUDE_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "SubagentStop",
  "Stop",
  "SessionEnd",
] as const;

export const SESSION_HUB_CODEX_HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "Stop",
  "SessionEnd",
] as const;

export type HubHookInstallTarget = HubHookHarness | "all";

export interface InstallSessionHubHooksOptions {
  harness?: HubHookInstallTarget;
  projectDir?: string;
  homeDir?: string;
  scoutCommand?: string;
  dryRun?: boolean;
}

export interface SessionHubHookInstallEntry {
  harness: HubHookHarness;
  path: string;
  action: "create" | "update" | "unchanged";
  changed: boolean;
  events: string[];
  command: string;
  preview: string;
}

export interface InstallSessionHubHooksResult {
  dryRun: boolean;
  results: SessionHubHookInstallEntry[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isHubIngestCommand(command: unknown, harness: HubHookHarness): boolean {
  if (typeof command !== "string") return false;
  return /\bhook\s+ingest\b/.test(command) && command.includes(`--harness ${harness}`);
}

export function formatSessionHubScoutCommand(scoutCommand: string): string {
  const trimmed = scoutCommand.trim() || "scout";
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
    || (trimmed.startsWith('"') && trimmed.endsWith('"'))
    || /^[A-Za-z0-9_./:-]+$/.test(trimmed)
  ) {
    return trimmed;
  }
  return `'${trimmed.replace(/'/g, "'\\''")}'`;
}

function mergeHookGroups(
  existingGroups: unknown,
  command: string,
  harness: HubHookHarness,
): { groups: unknown[]; changed: boolean } {
  const list = Array.isArray(existingGroups) ? [...existingGroups] : [];
  let foundExact = false;
  let changed = false;

  const updated: unknown[] = [];
  for (const group of list) {
    if (!isRecord(group) || !Array.isArray(group.hooks)) {
      updated.push(group);
      continue;
    }

    const keptEntries: unknown[] = [];
    for (const entry of group.hooks) {
      if (isRecord(entry) && isHubIngestCommand(entry.command, harness)) {
        if (entry.command === command && !foundExact) {
          foundExact = true;
          keptEntries.push(entry);
        } else {
          // Drop duplicate or stale hub ingest command for this harness.
          changed = true;
        }
      } else {
        keptEntries.push(entry);
      }
    }

    if (keptEntries.length > 0) {
      updated.push(keptEntries.length === group.hooks.length ? group : { ...group, hooks: keptEntries });
    } else if (group.hooks.length === 0) {
      updated.push(group);
    }
  }

  if (!foundExact) {
    updated.push({
      hooks: [{ type: "command", command, timeout: 5 }],
    });
    changed = true;
  }

  return { groups: updated, changed };
}

export function mergeSessionHubClaudeSettings(
  current: Record<string, unknown>,
  command: string,
): { next: Record<string, unknown>; changed: boolean } {
  const existingHooks = isRecord(current.hooks) ? { ...current.hooks } : {};
  let anyChanged = false;

  for (const eventName of SESSION_HUB_CLAUDE_HOOK_EVENTS) {
    const merged = mergeHookGroups(existingHooks[eventName], command, "claude");
    if (merged.changed) {
      existingHooks[eventName] = merged.groups;
      anyChanged = true;
    }
  }

  if (!anyChanged) return { next: current, changed: false };
  return {
    next: { ...current, hooks: existingHooks },
    changed: true,
  };
}

export function mergeSessionHubCodexHooks(
  current: Record<string, unknown>,
  command: string,
): { next: Record<string, unknown>; changed: boolean } {
  const existingHooks = isRecord(current.hooks) ? { ...current.hooks } : {};
  let anyChanged = false;

  for (const eventName of SESSION_HUB_CODEX_HOOK_EVENTS) {
    const merged = mergeHookGroups(existingHooks[eventName], command, "codex");
    if (merged.changed) {
      existingHooks[eventName] = merged.groups;
      anyChanged = true;
    }
  }

  if (!anyChanged) return { next: current, changed: false };
  return {
    next: { ...current, hooks: existingHooks },
    changed: true,
  };
}

function readJsonObject(path: string): { exists: boolean; value: Record<string, unknown> } {
  if (!existsSync(path)) {
    return { exists: false, value: {} };
  }
  const raw = readFileSync(path, "utf8").trim();
  if (!raw) {
    return { exists: true, value: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error(`${path} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`${path} must hold a JSON object.`);
  }
  return { exists: true, value: parsed };
}

function writeJsonAtomic(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const tempPath = join(dirname(path), `.${basename(path)}.scout-hub-${process.pid}-${Date.now()}.tmp`);
  writeFileSync(tempPath, content, { encoding: "utf8", mode: 0o644 });
  renameSync(tempPath, path);
}

export function resolveSessionHubHookTargetPath(
  harness: HubHookHarness,
  options: { projectDir?: string; homeDir?: string } = {},
): string {
  const base = options.projectDir?.trim()
    || options.homeDir?.trim()
    || process.env.HOME?.trim()
    || homedir();
  return harness === "claude"
    ? join(base, ".claude", "settings.json")
    : join(base, ".codex", "hooks.json");
}

export function installSessionHubHooks(
  options: InstallSessionHubHooksOptions = {},
): InstallSessionHubHooksResult {
  const target: HubHookInstallTarget = options.harness ?? "all";
  const harnesses: HubHookHarness[] = target === "all" ? ["claude", "codex"] : [target];
  const scoutCommand = formatSessionHubScoutCommand(options.scoutCommand ?? "scout");
  const dryRun = options.dryRun === true;

  const results: SessionHubHookInstallEntry[] = [];

  for (const harness of harnesses) {
    const filePath = resolveSessionHubHookTargetPath(harness, {
      projectDir: options.projectDir,
      homeDir: options.homeDir,
    });
    const command = `${scoutCommand} hook ingest --harness ${harness}`;
    const events = harness === "claude"
      ? [...SESSION_HUB_CLAUDE_HOOK_EVENTS]
      : [...SESSION_HUB_CODEX_HOOK_EVENTS];

    const current = readJsonObject(filePath);
    const merged = harness === "claude"
      ? mergeSessionHubClaudeSettings(current.value, command)
      : mergeSessionHubCodexHooks(current.value, command);

    const serialized = `${JSON.stringify(merged.next, null, 2)}\n`;
    const action: SessionHubHookInstallEntry["action"] = !merged.changed
      ? "unchanged"
      : current.exists
        ? "update"
        : "create";

    if (!dryRun && merged.changed) {
      writeJsonAtomic(filePath, serialized);
    }

    results.push({
      harness,
      path: filePath,
      action,
      changed: merged.changed,
      events,
      command,
      preview: serialized,
    });
  }

  return { dryRun, results };
}
