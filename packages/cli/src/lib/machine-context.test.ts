import { describe, expect, test } from "bun:test";
import type { HostMachineReading, HostMachineState } from "@openscout/protocol";
import { renderScoutAskReceipt } from "../cli/commands/ask.ts";
import { renderMcpAskPrimitiveSummary } from "../mcp/helpers.ts";
import { askReceiptSchema } from "../mcp/schemas.ts";
import { buildScoutAskReceipt } from "./core/broker/ask.ts";
import { formatPlanMachines } from "./machine-context.ts";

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
