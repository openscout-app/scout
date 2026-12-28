import { expect, test } from "bun:test";
import type { AgentEndpoint, FlightRecord } from "@openscout/protocol";

import { DEFAULT_CARDLESS_SESSION_IDLE_TTL_MS } from "./broker-cardless-session-reaper.js";
import { idleStdioWorkers, planIdleWorkerSleeps } from "./broker-stdio-session-reaper.js";
import { createRuntimeRegistrySnapshot } from "./registry.js";

const now = 3_000_000;

function endpoint(id: string, idleMs: number, overrides: Partial<AgentEndpoint> = {}): AgentEndpoint {
  return {
    id, agentId: id, nodeId: "local", transport: "grok_acp", harness: "grok", state: "idle",
    metadata: { cardless: true, placement: "background", startedAt: now - idleMs }, ...overrides,
  };
}

function flight(agentId: string): FlightRecord {
  return { id: "flight", invocationId: "ask", requesterId: "operator", targetAgentId: agentId, state: "running" };
}

function setup(endpoints: AgentEndpoint[], flights: FlightRecord[] = []) {
  const known = createRuntimeRegistrySnapshot({
    endpoints: Object.fromEntries(endpoints.map(record => [record.id, record])),
    flights: Object.fromEntries(flights.map(record => [record.id, record])),
  });
  const slept: string[] = [];
  const collect = () => idleStdioWorkers({
    snapshot: () => known, nodeId: "local", now,
    oneOffTtlMs: DEFAULT_CARDLESS_SESSION_IDLE_TTL_MS, relayTtlMs: 30 * 60_000,
    owner: async (record) => record.id === "not-broker-owned" ? undefined : ({
      key: record.id,
      sleep: async (stillCurrent) => {
        if (!stillCurrent()) return false;
        slept.push(record.id);
        return true;
      },
    }),
  });
  return { known, slept, collect };
}

test("cardless stdio expires at 15 minutes; active flights and unowned processes are excluded", async () => {
  const { known, collect } = setup([
    endpoint("expired", 15 * 60_000),
    endpoint("recent", 15 * 60_000 - 1),
    endpoint("working", 20 * 60_000),
    endpoint("not-broker-owned", 20 * 60_000),
    endpoint("operator", 20 * 60_000, { metadata: { placement: "attached", startedAt: 1_000 } }),
  ], [flight("working")]);
  known.collaborationRecords.work = {
    id: "work", kind: "work_item", ownerId: "expired", title: "Operator acceptance",
    createdById: "operator", state: "waiting", acceptanceState: "accepted", createdAt: now - 2, updatedAt: now - 1,
  };
  const idle = await collect();
  expect(idle.map(worker => worker.key)).toEqual(["expired", "recent"]);
  expect(planIdleWorkerSleeps(idle, 4).map(worker => worker.key)).toEqual(["expired"]);
});

test("cap evicts oldest idle workers, with a fresh flight veto immediately before sleep", async () => {
  const { collect, known, slept } = setup([
    endpoint("newer", 70_000), endpoint("oldest", 100_000), endpoint("second", 80_000), endpoint("newest", 20_000),
  ]);
  const plans = planIdleWorkerSleeps(await collect(), 1);
  expect(plans.map(worker => worker.key)).toEqual(["oldest", "second", "newer"]);
  known.flights.flight = flight("second");
  for (const worker of plans) await worker.sleep();
  expect(slept).toEqual(["oldest", "newer"]);
});

test("expired one-offs free cap space when an older named worker has a longer TTL", async () => {
  const { collect } = setup([
    endpoint("expired", 16 * 60_000),
    endpoint("named", 20 * 60_000, { metadata: { startedAt: now - 20 * 60_000 } }),
  ]);
  expect(planIdleWorkerSleeps(await collect(), 1).map(worker => worker.key)).toEqual(["expired"]);
});

test("onSlept receives bound endpoints right after a worker sleeps", async () => {
  const sleptEndpoints: string[] = [];
  const known = createRuntimeRegistrySnapshot({
    endpoints: {
      ep1: endpoint("ep1", 20 * 60_000),
    },
  });
  const workers = await idleStdioWorkers({
    snapshot: () => known,
    nodeId: "local",
    now,
    oneOffTtlMs: DEFAULT_CARDLESS_SESSION_IDLE_TTL_MS,
    relayTtlMs: 30 * 60_000,
    owner: async (record) => ({
      key: record.id,
      sleep: async (stillCurrent) => stillCurrent(),
    }),
    onSlept: (endpoints) => {
      sleptEndpoints.push(...endpoints.map((ep) => ep.id));
    },
  });
  expect(workers).toHaveLength(1);
  expect(await workers[0]!.sleep()).toBe(true);
  expect(sleptEndpoints).toEqual(["ep1"]);
});
