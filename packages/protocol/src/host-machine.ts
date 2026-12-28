/**
 * What one machine has left to give, read when someone is about to put work on
 * it. A lead agent sees pull requests and worktrees before it hands out work;
 * this is the same view of the host they all share.
 *
 * It is a report, never a gate. The runtime states the facts, and the caller
 * decides how many agents to start and where.
 */

export type HostMemoryPressure = "normal" | "warning" | "critical";

/** One command an agent is running that uses a large share of the machine. */
export interface HostMachineWork {
  /** The tool at the top of the command, e.g. `xcodebuild`. Never its arguments. */
  tool: string;
  /** Harness that started it, e.g. `claude`. */
  harness: string;
  /** Repo root of the agent that started it, when this node knows that repo. */
  projectRoot: string | null;
  /** CPU of the whole process tree, in cores. */
  cores: number;
  /** Resident memory of the whole process tree. Shared pages count once per process. */
  memoryBytes: number;
  runningForMs: number | null;
}

export interface HostMachineState {
  observedAt: number;
  cpu: {
    cores: number;
    /** Load averages over 1, 5 and 15 minutes. Null where the host has none. */
    load: [number, number, number] | null;
  };
  memory: {
    totalBytes: number;
    /** Null when the host does not report pressure, which is not "normal". */
    pressure: HostMemoryPressure | null;
    availablePercent: number | null;
    swapUsedBytes: number | null;
    /**
     * The worst pressure recorded lately. One reading can fall between two
     * spikes, so a normal reading alone does not show that memory is fine.
     */
    recent: { pressure: Exclude<HostMemoryPressure, "normal">; lastAt: number } | null;
  };
  disk: { freeBytes: number; totalBytes: number } | null;
  /** Heavy commands started by agents, largest first. Absent when not read, never empty instead. */
  work?: HostMachineWork[];
}

/** A machine named by a dispatch, and what it looked like then. */
export interface HostMachineReading {
  /** The name `--on` accepts. */
  host: string;
  nodeId: string;
  local: boolean;
  /** Absent when the machine did not say; `unavailable` holds the reason. */
  state?: HostMachineState;
  unavailable?: string;
}
