import type { ChildProcess } from "node:child_process";

// POSIX detached children start a new session and lead their own process group.
// Windows does not support signaling a negative PID.
export const isolateStdioProcessGroup = process.platform !== "win32";

export function ownedStdioProcessGroupCount(): number { return activeCleanups.size; }

const activeCleanups = new Set<() => Promise<void>>();
let draining = false;

/** The broker calls this before exit; detached children don't die with it. */
export async function closeOwnedStdioProcessGroups(): Promise<void> {
  draining = true;
  const results = await Promise.allSettled([...activeCleanups].map((stop) => stop()));
  const failure = results.find((result) => result.status === "rejected");
  if (failure) throw failure.reason;
}

/** Install immediately after spawning with detached: isolateStdioProcessGroup. */
export function ownedStdioProcessCleanup(child: ChildProcess): () => Promise<void> {
  const pid = child.pid;
  let cleanup: Promise<void> | undefined;
  const signal = (value: NodeJS.Signals): boolean => {
    try {
      if (isolateStdioProcessGroup && pid && pid > 1) return process.kill(-pid, value);
      return child.exitCode === null && child.signalCode === null && child.kill(value);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
      throw error;
    }
  };
  const stop = () => cleanup ??= (async () => {
    if (!signal("SIGTERM")) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 250));
    // The leader may have exited in response to TERM while an MCP child
    // ignored it. Signal the group again, not the leader's liveness flag.
    signal("SIGKILL");
  })().finally(() => { activeCleanups.delete(stop); });
  const stopQuietly = () => { void stop().catch(() => undefined); };
  activeCleanups.add(stop);
  child.once("exit", stopQuietly);
  child.once("error", stopQuietly);
  if (draining) stopQuietly();
  return stop;
}
