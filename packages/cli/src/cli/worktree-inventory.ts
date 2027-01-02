import { requestScoutBrokerJson, ScoutBrokerHttpError } from "@openscout/runtime/client";
import { resolveBrokerControlUrl } from "@openscout/runtime/config";
import {
  scoutBrokerPaths,
  type WorktreeInventory,
  type WorktreeInventoryEntry,
  type WorktreeRetireReport,
  type WorktreeRetireRequest,
} from "@openscout/protocol";
import { homedir } from "node:os";

import type { ScoutCommandContext } from "./context.ts";
import { ScoutCliError } from "./errors.ts";

const MAX_IGNORED_SHOWN = 10;

const tilde = (path: string): string => {
  const home = homedir();
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
};

function bytes(value: number): string {
  if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(1)} GB`;
  if (value >= 1024 ** 2) return `${Math.round(value / 1024 ** 2)} MB`;
  return `${Math.round(value / 1024)} KB`;
}

function sizeLabel(size: WorktreeInventoryEntry["size"]): string {
  if (!size) return "size unknown";
  if (size.privateBytes !== null) return `frees at least ${bytes(size.privateBytes)}`;
  if (size.approxDuBytes !== null) return `up to ${bytes(size.approxDuBytes)} by du`;
  return size.scanning ? "measuring" : "size unknown";
}

export function renderWorktreeInventory(inventory: WorktreeInventory): string {
  const { worktrees, totalCount, activeCount, reclaimableCount } = inventory;
  if (totalCount === 0) return ["No linked worktrees in the repositories Scout knows.", ...inventory.warnings.map((warning) => `  note: ${warning}`)].join("\n");
  const checking = worktrees.some((entry) => !entry.reclaim);
  const lines = [
    `${totalCount} linked worktree${totalCount === 1 ? "" : "s"}: ${activeCount} in use, ${reclaimableCount} reclaimable`
      + (inventory.reclaimablePrivateBytes > 0 ? ` (frees at least ${bytes(inventory.reclaimablePrivateBytes)})` : "") + ".",
  ];
  let repo = "";
  for (const entry of worktrees) {
    if (entry.canonicalRepoRoot !== repo) {
      repo = entry.canonicalRepoRoot;
      lines.push("", `${entry.repoName}  ${tilde(repo)}`);
    }
    const state = !entry.reclaim ? "checking" : entry.reclaim.reclaimable ? "reclaimable" : entry.activeSessions.length > 0 ? "in use" : "keep";
    lines.push(`  ${state.padEnd(11)}  ${tilde(entry.path)}  [${entry.branch ?? `detached ${entry.head.slice(0, 12)}`}]  ${sizeLabel(entry.size)}`);
    if (entry.reclaim) lines.push(`               ${entry.reclaim.reason}`);
  }
  if (checking || !inventory.sizesReady) lines.push("", "Scout is still checking in the background. Run the command again for the rest.");
  lines.push(...inventory.warnings.map((warning) => `  note: ${warning}`));
  return lines.join("\n");
}

export function renderWorktreeRetire(report: WorktreeRetireReport): string {
  const total = report.worktrees.length;
  const freed = report.privateBytes > 0 ? `, at least ${bytes(report.privateBytes)}` : "";
  const lines = [report.dryRun
    ? `Dry run: would remove ${report.retired} of ${total} worktree${total === 1 ? "" : "s"}${freed}. Nothing was changed.`
    : `Removed ${report.retired} of ${total} worktree${total === 1 ? "" : "s"}${freed}.`];
  for (const entry of report.worktrees) {
    const label = entry.action === "retired" ? "removed" : entry.action === "would_retire" ? "would remove" : "kept";
    lines.push(`  ${label.padEnd(12)}  ${tilde(entry.path)}`, `                ${entry.reason}`);
    if (entry.action === "kept" || entry.ignoredFileCount === 0) continue;
    const shown = entry.ignoredFiles.slice(0, MAX_IGNORED_SHOWN);
    const rest = entry.ignoredFileCount - shown.length;
    lines.push(`                ignored files ${entry.action === "retired" ? "deleted" : "it would delete"}: ${shown.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`);
  }
  return lines.join("\n");
}

async function request<T>(context: ScoutCommandContext, path: string, options: { method?: "POST"; body?: unknown; timeoutMs: number }): Promise<T> {
  const baseUrl = context.env.OPENSCOUT_BROKER_URL?.trim() || resolveBrokerControlUrl();
  try {
    return await requestScoutBrokerJson<T>(baseUrl, path, {
      ...(options.method ? { method: options.method, body: options.body } : {}),
      socketPath: context.env.OPENSCOUT_BROKER_SOCKET_PATH?.trim() || undefined,
      signal: AbortSignal.timeout(options.timeoutMs),
    });
  } catch (error) {
    if (error instanceof ScoutBrokerHttpError && error.status === 404) {
      throw new ScoutCliError("This runtime does not list every worktree yet. Update Scout and restart the runtime (HTTP 404).");
    }
    throw error;
  }
}

function write<T>(context: ScoutCommandContext, value: T, json: boolean, render: (value: T) => string): void {
  context.output.writeText(json || context.output.mode === "json" ? JSON.stringify(value, null, 2) : render(value));
}

/** `projectRoot` adds its repository when the runtime does not know it. */
export async function listWorktreeInventory(context: ScoutCommandContext, input: { projectRoot: string; json: boolean }): Promise<void> {
  const path = `${scoutBrokerPaths.v1.worktrees}?${new URLSearchParams({ project: input.projectRoot })}`;
  write(context, await request<WorktreeInventory>(context, path, { timeoutMs: 30_000 }), input.json, renderWorktreeInventory);
}

export async function retireWorktrees(context: ScoutCommandContext, input: WorktreeRetireRequest & { json: boolean }): Promise<void> {
  const { json, ...body } = input;
  write(context, await request<WorktreeRetireReport>(context, scoutBrokerPaths.v1.worktreesRetire, {
    method: "POST", body, timeoutMs: 30 * 60_000,
  }), json, renderWorktreeRetire);
}
