import { describe, expect, test } from "bun:test";
import type { HostMachineState, NodeDefinition, WorkPlanResolvedWorker } from "@openscout/protocol";
import type { MeshHostResolution } from "./broker-session-wake.js";
import { createHostMachineDispatch } from "./host-machine-dispatch.js";

const node = (name: string) => ({ id: `${name}-node`, meshId: "m", name, brokerUrl: `http://${name}:1` }) as NodeDefinition;
const nodes = { desk: node("desk"), builder: node("builder"), old: node("old") };
const state = (load: number) => ({ observedAt: 1, cpu: { cores: 8, load: [load, load, load] } }) as HostMachineState;
const worker = (extra: Partial<WorkPlanResolvedWorker> = {}) => extra as WorkPlanResolvedWorker;

function dispatch(peer: (baseUrl: string) => Promise<Response>) {
  const reads: string[] = [];
  const waits: Array<boolean | undefined> = [];
  return {
    reads, waits,
    machines: createHostMachineDispatch({
      nodeId: nodes.desk.id,
      node: (id) => Object.values(nodes).find((candidate) => candidate.id === id),
      readLocal: async (options) => { waits.push(options?.waitForWork); return state(2); },
      peerFetch: async (baseUrl) => { reads.push(baseUrl); return peer(baseUrl); },
      resolveHost: (host): MeshHostResolution => host === "desk" ? { kind: "local" }
        : host in nodes ? { kind: "peer", node: nodes[host as keyof typeof nodes] } : { kind: "unknown", knownHosts: [] },
      nodeForAgent: (target) => target === "@remote-reviewer" ? nodes.builder.id : undefined,
    }),
  };
}

const answer = (baseUrl: string) => Promise.resolve(Response.json(baseUrl.includes("builder")
  ? { nodeId: nodes.builder.id, machine: state(9) } : { nodeId: nodes.old.id }));

describe("machines a dispatch lands on", () => {
  test("counts a plan's members per machine, and says why a machine has no reading", async () => {
    const h = dispatch(answer);
    const rows = await h.machines.forPlan({
      workers: [worker(), worker({ host: "desk" }), worker({ host: "builder" }), worker({ agentTarget: "@remote-reviewer" }),
        worker({ agentTarget: "@nobody" }), worker({ host: "old" }), worker({ host: "typo" })],
      synthesizer: worker(),
    });
    expect(rows).toEqual([
      { host: "desk", nodeId: "desk-node", local: true, members: 3, state: state(2) },
      { host: "builder", nodeId: "builder-node", local: false, members: 2, state: state(9) },
      { host: "old", nodeId: "old-node", local: false, members: 1, unavailable: "that machine runs an older Scout" },
      { host: "typo", nodeId: "", local: false, members: 1, unavailable: "unknown machine" },
    ]);
    expect(h.waits).toEqual([true]);
  });

  test("an ask reads its own machine without waiting for a scan, and a peer once for several asks", async () => {
    const h = dispatch(answer);
    expect(await h.machines.forNode("desk-node")).toMatchObject({ host: "desk", local: true, state: state(2) });
    expect(h.waits).toEqual([false]);
    await h.machines.forNode("builder-node");
    expect(await h.machines.forNode("builder-node")).toMatchObject({ host: "builder", state: state(9) });
    expect(h.reads).toHaveLength(1);
  });

  test("a peer that fails, or answers as another node, adds nothing to an ask", async () => {
    expect(await dispatch(async () => { throw new Error("timeout"); }).machines.forNode("builder-node")).toBeNull();
    expect(await dispatch(async () => Response.json({ nodeId: "someone-else", machine: state(1) })).machines.forNode("builder-node")).toBeNull();
    expect(await dispatch(answer).machines.forNode("gone-node")).toBeNull();
  });
});
