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

const GIB = 1024 ** 3;
/** Free space below which one large build can fill the disk. */
const LOW_DISK_BYTES = 20 * GIB;
const LOW_DISK_SHARE = 0.1;

function age(ms: number): string {
  const minutes = Math.round(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "just now";
  return minutes < 60 ? `${minutes} min ago` : `${Math.round(minutes / 60)} h ago`;
}

function gib(bytes: number): string {
  const value = bytes / GIB;
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} GB`;
}

function memoryText(state: HostMachineState): string | null {
  const { pressure, recent } = state.memory;
  if (pressure === "critical" || (pressure === "warning" && recent?.pressure !== "critical")) return `memory ${pressure}`;
  if (recent) return `memory ${pressure ?? "unknown"} now, ${recent.pressure} ${age(state.observedAt - recent.lastAt)}`;
  return pressure ? `memory ${pressure}` : null;
}

function loadText(state: HostMachineState): string | null {
  const load = state.cpu.load?.[0];
  return load === undefined ? null : `load ${load.toFixed(1)} on ${state.cpu.cores} cores`;
}

function diskText(state: HostMachineState): string | null {
  return state.disk ? `${gib(state.disk.freeBytes)} disk free` : null;
}

/**
 * Reasons to think before adding work here, in plain words. Empty when the
 * readings show none; a reading the host could not give is not a reason.
 */
export function hostMachineConcerns(state: HostMachineState): string[] {
  const { cpu, memory, disk } = state;
  const strained = memory.recent !== null || memory.pressure === "warning" || memory.pressure === "critical";
  return [
    cpu.load && cpu.load[0] > cpu.cores ? loadText(state) : null,
    strained ? memoryText(state) : null,
    disk && disk.freeBytes < Math.min(LOW_DISK_BYTES, disk.totalBytes * LOW_DISK_SHARE) ? diskText(state) : null,
  ].filter((text): text is string => text !== null);
}

/** `load 28.0 on 10 cores · memory normal now, critical 2 min ago · 16 GB disk free` */
export function describeHostMachine(state: HostMachineState): string {
  return [loadText(state), memoryText(state), diskText(state)].filter(Boolean).join(" · ");
}

/** `xcodebuild 5.2 cores (web-app), vite 1.1 cores (site)`, or null when nothing heavy runs. */
export function describeHostMachineWork(state: HostMachineState, limit = 4): string | null {
  const work = state.work ?? [];
  if (work.length === 0) return null;
  const shown = work.slice(0, limit).map((item) => {
    const size = item.cores >= 0.5 ? `${item.cores.toFixed(1)} cores` : gib(item.memoryBytes);
    const project = item.projectRoot?.split("/").filter(Boolean).pop();
    return `${item.tool} ${size}${project ? ` (${project})` : ""}`;
  });
  return `${shown.join(", ")}${work.length > limit ? ` +${work.length - limit}` : ""}`;
}
