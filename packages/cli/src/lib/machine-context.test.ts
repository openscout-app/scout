import { describe, expect, test } from "bun:test";
import type { HostMachineReading, HostMachineState } from "@openscout/protocol";
import { renderScoutAskReceipt } from "../cli/commands/ask.ts";
import { renderMcpAskPrimitiveSummary } from "../mcp/helpers.ts";
import { askReceiptSchema } from "../mcp/schemas.ts";
import { buildScoutAskReceipt } from "./core/broker/ask.ts";
import { describeHostMachine, describeHostMachineWork, formatPlanMachines, hostMachineConcerns } from "./machine-context.ts";

const state = (load: number): HostMachineState => ({
  observedAt: 1, cpu: { cores: 8, load: [load, load, load] },
  memory: { totalBytes: 1, pressure: "normal", availablePercent: 50, swapUsedBytes: 0, recent: null },
  disk: null, work: [{ tool: "vite", harness: "claude", projectRoot: null, cores: 2, memoryBytes: 1, runningForMs: 1 }],
});

function receipt(machine?: HostMachineReading) {
  return buildScoutAskReceipt({
    target: { target: { kind: "agent_label", label: "builder" }, display: "builder" }, currentDirectory: "/code",
    result: { usedBroker: true, accepted: true, targetAgentId: "builder", messageId: "msg-1", ...(machine ? { machine } : {}) },
  });
}

describe("machine context for dispatch", () => {
  test("an ask that lands on a busy machine says so in the receipt, the CLI and MCP", () => {
    const busy = receipt({ host: "desk", nodeId: "n", local: true, state: state(20) });
    const line = "desk is busy: load 20.0 on 8 cores. Running vite 2.0 cores. See `scout hosts desk` before you start more there.";
    expect(busy.machine).toEqual({ host: "desk", concerns: ["load 20.0 on 8 cores"], running: "vite 2.0 cores" });
    expect(askReceiptSchema.parse(busy).machine).toEqual(busy.machine);
    expect(renderScoutAskReceipt({ receipt: busy, replyMode: "none" })).toContain(line);
    expect(renderMcpAskPrimitiveSummary(busy)).toContain(line);
  });

  test("an ask that lands on a calm or unread machine keeps its short receipt", () => {
    expect(receipt({ host: "desk", nodeId: "n", local: true, state: state(2) })).toEqual(receipt());
    expect(receipt({ host: "desk", nodeId: "n", local: false, unavailable: "no answer in time" })).toEqual(receipt());
  });

  test("a plan lists every machine it uses, calm or not, and says when one could not be read", () => {
    expect(formatPlanMachines([
      { host: "desk", nodeId: "n", local: true, members: 7, state: state(2) },
      { host: "builder", nodeId: "b", local: false, members: 1, unavailable: "no answer in time" },
    ])).toEqual([
      "desk (7 members): load 2.0 on 8 cores · memory normal · running vite 2.0 cores",
      "builder (1 member): state unknown, no answer in time",
    ]);
  });
});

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
    expect(describeHostMachineWork(state, 1)).toBe("xcodebuild 5.2 cores (web-app) +1 more");
    expect(describeHostMachineWork({ ...state, work: [] })).toBeNull();
  });
});
