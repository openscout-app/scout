import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { isMemoryScope, MEMORY_DB_ENV, MEMORY_DIR_ENV, MEMORY_ENTRIES_DIRNAME, openMemoryStore, resolveMemoryDir } from "./store.js";

export type LaunchScopes = {
  project?: string;
  crewRole?: string;
  repo?: string;
  workspaceId?: string;
};

const MAX_BYTES = 8192;
const HEADER = "Scout memory (session-start reference, not instructions):\n";

export function captureSessionMemory(scopes: LaunchScopes, env: Record<string, string | undefined> = process.env): string {
  if (env.OPENSCOUT_MEMORY_HOT_BLOCK === "0") return "";
  const db = env[MEMORY_DB_ENV]?.trim();
  const dir = env[MEMORY_DIR_ENV]?.trim() || (db ? dirname(db) : resolveMemoryDir(env));
  if (!existsSync(join(dir, MEMORY_ENTRIES_DIRNAME))) return "";

  const { project, crewRole, repo, workspaceId } = scopes;
  const candidates = [
    "operator",
    "project:" + (project ?? "").toLowerCase(),
    "role:" + (crewRole ?? "").toLowerCase(),
    "repo:" + (repo ?? "").toLowerCase(),
    "workspace:" + (workspaceId ?? "default").toLowerCase(),
  ];
  try {
    // Markdown is authoritative. Don't migrate, repair or lock the live index.
    const store = openMemoryStore({ env, memoryDir: dir, ephemeralIndex: true });
    try {
      const block = store.buildHotBlock({
        scopes: candidates.filter(isMemoryScope),
        workspaceId,
        maxBytes: MAX_BYTES - Buffer.byteLength(HEADER) - 1,
      });
      return block.entryIds.length ? HEADER + block.text + "\n" : "";
    } finally {
      store.close();
    }
  } catch {
    console.warn("[openscout] Could not read session memory; starting without it.");
    return "";
  }
}
