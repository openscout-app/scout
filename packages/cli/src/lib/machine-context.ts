import type { HostMachineReading, HostMachineState, WorkPlanMachine } from "@openscout/protocol";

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
  return `${shown.join(", ")}${work.length > limit ? ` +${work.length - limit} more` : ""}`;
}

/** What an ask receipt says about the machine the work landed on, when there is something to say. */
export type AskMachineNote = {
  host: string;
  /** Plain reasons to think before adding more work there. */
  concerns: string[];
  /** Heavy commands agents already run there. */
  running?: string;
};

/** Absent on a machine with room to spare, so an ordinary receipt stays short. */
export function askMachineNote(reading: HostMachineReading | undefined): AskMachineNote | undefined {
  if (!reading?.state) return undefined;
  const concerns = hostMachineConcerns(reading.state);
  if (concerns.length === 0) return undefined;
  const running = describeHostMachineWork(reading.state);
  return { host: reading.host, concerns, ...(running ? { running } : {}) };
}

export function formatAskMachineNote(note: AskMachineNote): string {
  return `${note.host} is busy: ${note.concerns.join(", ")}.${note.running ? ` Running ${note.running}.` : ""}`
    + ` See \`scout hosts ${note.host}\` before you start more there.`;
}

/** One line per machine a plan uses, whether or not it is busy: this is where placement is decided. */
export function formatPlanMachines(machines: readonly WorkPlanMachine[] | undefined): string[] {
  return (machines ?? []).map((machine) => {
    const head = `${machine.host} (${machine.members} member${machine.members === 1 ? "" : "s"})`;
    if (!machine.state) return `${head}: state unknown, ${machine.unavailable ?? "no reading"}`;
    const running = describeHostMachineWork(machine.state);
    return `${head}: ${describeHostMachine(machine.state)}${running ? ` · running ${running}` : ""}`;
  });
}
