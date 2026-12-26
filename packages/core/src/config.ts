// @openscout/core — One-way manifest loader (declarative config -> SQLite, reconciles deletions).
// Core NEVER writes back to user config files.

import { readFileSync } from "node:fs";
import type { ScoutStore } from "./store.js";
import type { RuntimeConfig, SessionPolicy } from "./types.js";

export interface AgentManifestEntry {
  readonly id: string;
  readonly name: string;
  readonly harness: string;
  readonly projectDir: string;
  readonly aliases?: readonly string[];
  readonly runtime?: RuntimeConfig;
  readonly policy?: SessionPolicy;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface ManifestSyncReport {
  readonly upsertedAgents: number;
  readonly removedAgents: number;
  readonly upsertedAliases: number;
  readonly removedAliases: number;
}

export function syncAgentsFromManifest(store: ScoutStore, entries: readonly AgentManifestEntry[]): ManifestSyncReport {
  const desiredAgentIds = new Set<string>();
  const desiredGlobalAliases = new Set<string>();
  let upsertedAgents = 0;
  let upsertedAliases = 0;

  for (const entry of entries) {
    desiredAgentIds.add(entry.id);
    store.upsertAgent({
      id: entry.id,
      name: entry.name,
      harness: entry.harness,
      projectDir: entry.projectDir,
      runtime: entry.runtime,
      policy: entry.policy,
      metadata: { ...(entry.metadata ?? {}), managedBy: "manifest" },
    });
    upsertedAgents += 1;

    for (const alias of entry.aliases ?? []) {
      const trimmed = alias.trim();
      if (!trimmed) continue;
      desiredGlobalAliases.add(trimmed);
      store.upsertRoute({
        fromId: "global",
        alias: trimmed,
        targetKind: "agent",
        targetId: entry.id,
        priority: 50,
      });
      upsertedAliases += 1;
    }
  }

  // Reconcile removals for manifest-managed agents and global aliases.
  let removedAgents = 0;
  for (const existing of store.listAgents(500)) {
    if (existing.metadata.managedBy === "manifest" && !desiredAgentIds.has(existing.id)) {
      if (store.deleteAgent(existing.id)) removedAgents += 1;
    }
  }

  let removedAliases = 0;
  for (const route of store.listRoutes("global", 500)) {
    if (route.targetKind === "agent" && !desiredGlobalAliases.has(route.alias)) {
      const targetAgent = store.getAgent(route.targetId);
      if (!targetAgent || targetAgent.metadata.managedBy === "manifest") {
        if (store.deleteRoute("global", route.alias)) removedAliases += 1;
      }
    }
  }

  return { upsertedAgents, removedAgents, upsertedAliases, removedAliases };
}

export function loadManifestFile(filePath: string): AgentManifestEntry[] {
  const raw = readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== "object") {
    throw new Error(`Invalid manifest file "${filePath}": expected JSON object or array`);
  }
  const items = Array.isArray(parsed)
    ? parsed
    : Array.isArray((parsed as Record<string, unknown>).agents)
      ? ((parsed as Record<string, unknown>).agents as unknown[])
      : null;
  if (!items) {
    throw new Error(`Invalid manifest file "${filePath}": missing agents array`);
  }
  return items.map((item, idx) => {
    if (!item || typeof item !== "object") {
      throw new Error(`Invalid manifest entry at index ${idx}`);
    }
    const obj = item as Record<string, unknown>;
    if (typeof obj.id !== "string" || typeof obj.harness !== "string" || typeof obj.projectDir !== "string") {
      throw new Error(`Manifest entry at index ${idx} requires string id, harness, and projectDir`);
    }
    return {
      id: obj.id,
      name: typeof obj.name === "string" ? obj.name : obj.id,
      harness: obj.harness,
      projectDir: obj.projectDir,
      aliases: Array.isArray(obj.aliases) ? obj.aliases.filter((a): a is string => typeof a === "string") : undefined,
      runtime: obj.runtime && typeof obj.runtime === "object" ? (obj.runtime as RuntimeConfig) : undefined,
      policy: obj.policy && typeof obj.policy === "object" ? (obj.policy as SessionPolicy) : undefined,
      metadata: obj.metadata && typeof obj.metadata === "object" ? (obj.metadata as Record<string, unknown>) : undefined,
    };
  });
}
