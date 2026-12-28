import { describe, expect, test } from "bun:test";
import { describeHostMachine, describeHostMachineWork, hostMachineConcerns, type HostMachineState } from "./host-machine.js";

const GIB = 1024 ** 3;
const NOW = 1_800_000_000_000;

function machine(extra: { load?: number; memory?: Partial<HostMachineState["memory"]>; free?: number; total?: number } = {}): HostMachineState {
  return {
    observedAt: NOW,
    cpu: { cores: 10, load: [extra.load ?? 3, 3, 3] },
    memory: { totalBytes: 16 * GIB, pressure: "normal", availablePercent: 60, swapUsedBytes: 0, recent: null, ...extra.memory },
    disk: { freeBytes: (extra.free ?? 100) * GIB, totalBytes: (extra.total ?? 228) * GIB },
  };
}

describe("host machine state", () => {
  test("a machine with room to spare raises nothing, and unknown readings are not reasons", () => {
    expect(hostMachineConcerns(machine())).toEqual([]);
    const unknown = machine({ memory: { pressure: null, availablePercent: null, swapUsedBytes: null } });
    expect(hostMachineConcerns({ ...unknown, cpu: { cores: 10, load: null }, disk: null })).toEqual([]);
    expect(describeHostMachine(machine())).toBe("load 3.0 on 10 cores · memory normal · 100 GB disk free");
  });

  test("memory that reads normal between spikes still reports the recent spike", () => {
    const state = machine({ memory: { recent: { pressure: "critical", lastAt: NOW - 2 * 60_000 } } });
    expect(hostMachineConcerns(state)).toEqual(["memory normal now, critical 2 min ago"]);
    const easing = machine({ memory: { pressure: "warning", recent: { pressure: "critical", lastAt: NOW - 60_000 } } });
    expect(hostMachineConcerns(easing)).toEqual(["memory warning now, critical 1 min ago"]);
  });

  test("load counts above the core count, and low disk scales down for small disks only", () => {
    expect(hostMachineConcerns(machine({ load: 28 }))).toEqual(["load 28.0 on 10 cores"]);
    expect(hostMachineConcerns(machine({ load: 10 }))).toEqual([]);
    expect(hostMachineConcerns(machine({ free: 16 }))).toEqual(["16 GB disk free"]);
    expect(hostMachineConcerns(machine({ free: 100, total: 4_000 }))).toEqual([]);
    expect(hostMachineConcerns(machine({ free: 16, total: 64 }))).toEqual([]);
  });

  test("heavy work names the tool and repo, by CPU or by memory when it is idle", () => {
    const item = { harness: "claude", projectRoot: "/code/web-app", cores: 5.2, memoryBytes: GIB, runningForMs: 1 };
    const state = { ...machine(), work: [{ ...item, tool: "xcodebuild" }, { ...item, tool: "vite", projectRoot: null, cores: 0.1, memoryBytes: 4 * GIB }] };
    expect(describeHostMachineWork(state)).toBe("xcodebuild 5.2 cores (web-app), vite 4.0 GB");
    expect(describeHostMachineWork(state, 1)).toBe("xcodebuild 5.2 cores (web-app) +1");
    expect(describeHostMachineWork({ ...state, work: [] })).toBeNull();
  });
});
