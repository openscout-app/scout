import { resolveScoutdCommand } from "./broker-process-manager.js";
import { execSystemFile } from "./system-probes/exec.js";

/** Null when neither number could be read. */
export type WorktreeMeasurement = { privateBytes: number | null; approxDuBytes: number | null } | null;

// A large dependency tree on a busy disk can take minutes.
const SCAN_TIMEOUT_MS = 10 * 60_000;

const byteCount = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

/**
 * Measure a worktree without the other worktrees inside it. `scoutd` reports
 * the bytes no other file shares. Where it is missing, or too old to know the
 * command, `du` gives the approximate size alone.
 */
export async function measureWorktree(
  path: string,
  nested: readonly string[],
  scoutd: string | null = resolveScoutdCommand()?.path ?? null,
): Promise<WorktreeMeasurement> {
  // Run from `/` so that a scan never reads as a process working in the worktree.
  const options = { cwd: "/", timeoutMs: SCAN_TIMEOUT_MS };
  if (scoutd) {
    try {
      const { stdout } = await execSystemFile(scoutd, ["tree-size", path, ...nested.flatMap((folder) => ["--exclude", folder])], options);
      const size = JSON.parse(stdout) as { privateBytes?: unknown; allocatedBytes?: unknown };
      return { privateBytes: byteCount(size.privateBytes), approxDuBytes: byteCount(size.allocatedBytes) };
    } catch {
      // An older scoutd: fall through to du.
    }
  }
  try {
    const { stdout } = await execSystemFile("du", ["-skx", path], options);
    const bytes = byteCount(Number(stdout.trim().split(/\s+/)[0]) * 1024);
    return bytes === null ? null : { privateBytes: null, approxDuBytes: bytes };
  } catch {
    return null;
  }
}
