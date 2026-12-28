import {
  describeHostMachine,
  describeHostMachineWork,
  hostMachineConcerns,
  type HostMachineReading,
  type WorkPlanMachine,
} from "@openscout/protocol";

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
