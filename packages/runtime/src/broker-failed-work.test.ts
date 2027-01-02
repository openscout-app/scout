import { describe, expect, test } from "bun:test";

import {
  DEAD_FLIGHT_CAUSES,
  FAILED_RUN_ACTIONS,
  type AgentDefinition,
  type AgentEndpoint,
  type FailedRunCause,
  type FlightRecord,
  type InvocationRequest,
  type WorkItemRecord,
} from "@openscout/protocol";

import { projectWorkFlight } from "./broker-failed-work.js";
import { BrokerFlightLifecycleService } from "./broker-flight-lifecycle-service.js";
import type { RuntimeSnapshot } from "./scout-dispatcher.js";

const NOW = 10 * 60_000;
const ack = { endpointId: "endpoint-1", nodeId: "node-1", harness: "codex", sessionId: "session-1" };

const work: WorkItemRecord = {
  id: "work-1", kind: "work_item", state: "working", acceptanceState: "none", title: "Ship it",
  createdById: "operator", ownerId: "agent-1", nextMoveOwnerId: "agent-1", createdAt: 1, updatedAt: 1,
};

function runningFlight(input: Partial<FlightRecord> = {}): FlightRecord {
  return { id: "flight-1", invocationId: "invocation-1", requesterId: "operator", targetAgentId: "agent-1",
    state: "running", startedAt: 1_000, metadata: { dispatchAck: { ...ack, acknowledgedAt: 1_000 } }, ...input };
}

function endpoint(input: Partial<AgentEndpoint> = {}): AgentEndpoint {
  return { id: "endpoint-1", agentId: "agent-1", nodeId: "node-1", harness: "codex", transport: "tmux",
    state: "active", metadata: {}, ...input };
}

/** Runs the real supervisor over one open flight and returns what it recorded. */
async function supervise(input: {
  flights?: FlightRecord[];
  endpoint?: AgentEndpoint;
  agent?: Partial<AgentDefinition>;
  deadAfterMs?: number;
}): Promise<FlightRecord> {
  const flights = Object.fromEntries([runningFlight(), ...(input.flights ?? [])].map(flight => [flight.id, flight]));
  const snapshot = {
    nodes: {}, actors: {}, conversations: {}, bindings: {}, messages: {}, readCursors: {}, collaborationRecords: {},
    agents: { "agent-1": { id: "agent-1", displayName: "Agent One", metadata: {}, ...input.agent } },
    endpoints: input.endpoint ? { [input.endpoint.id]: input.endpoint } : {},
    invocations: { "invocation-1": { id: "invocation-1", requesterId: "operator", requesterNodeId: "node-1",
      targetAgentId: "agent-1", action: "consult", task: "Ship it", createdAt: 1_000 } as InvocationRequest },
    flights,
  } as unknown as RuntimeSnapshot;
  const lifecycle = new BrokerFlightLifecycleService({
    runtime: { snapshot: () => snapshot, upsertFlight: async flight => { snapshot.flights[flight.id] = flight; } },
    journal: { visitDeliveries: async () => {} },
    durableStore: {
      runWrite: async write => await write(),
      commitEntries: async (entries, apply) => {
        const list = Array.isArray(entries) ? entries : [entries];
        await apply(list);
        return list;
      },
      applyProjectedEntries: async () => {},
    },
    invocationFor: id => snapshot.invocations[id],
    updateDeliveryStatus: async () => {},
    updateDeliveryStatusIf: async () => false,
    promoteInvocationFlightToWork: async () => {},
    maybeForwardFlightToAuthority: async () => {},
    isInvocationActive: () => false,
    localNodeId: () => "node-1",
    now: () => NOW,
    ...(input.deadAfterMs ? { deadlines: { deadAfterMs: input.deadAfterMs } } : {}),
  });
  await lifecycle.superviseFlights();
  return snapshot.flights["flight-1"]!;
}

describe("a dead flight's work card names its cause", () => {
  test.each([
    ["session_moved_on", "superseded", false, {
      endpoint: endpoint(),
      flights: [runningFlight({ id: "newer", invocationId: "invocation-2", state: "completed", startedAt: 2_000, completedAt: 3_000,
        output: "Done", metadata: { dispatchAck: { ...ack, acknowledgedAt: 2_000 } } })],
    }],
    ["session_gone", "endpoint_lost", true, {}],
    ["agent_retired", "endpoint_lost", true, { endpoint: endpoint(), agent: { metadata: { retiredFromFleet: true } } }],
    ["no_progress", "harness_error", false, { endpoint: endpoint(), deadAfterMs: 60_000 }],
  ] satisfies Array<[string, FailedRunCause, boolean, Parameters<typeof supervise>[0]]>)(
    "the supervisor closing a run as %s projects %s",
    async (deathCause, cause, retryable, input) => {
      const dead = await supervise(input);
      expect(dead).toMatchObject({ state: "failed", metadata: { outcome: "dead", deathCause, failureCause: cause } });
      expect(projectWorkFlight(work, dead, NOW)).toMatchObject({ state: "cancelled", metadata: { failedRun: {
        kind: "failed_run", flightId: "flight-1", cause, retryable, label: `${cause}: ${FAILED_RUN_ACTIONS[cause]}`,
      } } });
    },
  );

  // Flights closed before the supervisor wrote `failureCause`, and the causes
  // only another node's record can carry today.
  test("a stored dead flight with only a death cause projects the same way", () => {
    const projected = Object.fromEntries(DEAD_FLIGHT_CAUSES.map(deathCause => {
      const flight = runningFlight({ state: "failed", completedAt: NOW, metadata: { outcome: "dead", deathCause } });
      const { cause, retryable } = projectWorkFlight(work, flight, NOW).metadata!.failedRun as { cause: string; retryable: boolean };
      return [deathCause, [cause, retryable]];
    }));
    expect(projected).toEqual({
      session_gone: ["endpoint_lost", true],
      session_moved_on: ["superseded", false],
      agent_retired: ["endpoint_lost", true],
      no_progress: ["harness_error", false],
      handoff_unconfirmed: ["endpoint_lost", true],
      owner_unreachable: ["endpoint_lost", true],
      legacy_reconciled: ["unknown", false],
    });
  });
});
